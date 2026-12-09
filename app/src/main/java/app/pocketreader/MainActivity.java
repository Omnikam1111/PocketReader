package app.pocketreader;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Pocket Reader: the whole screen is a WebView showing assets/www (the bookshelf, the reader and
 * Pocket TTS, which runs there as WebAssembly, as in Redub). This class does what a web page
 * cannot: pick files, keep books and pictures in the app's storage, decode a recording to clone
 * a voice from, and keep reading aloud going in the background.
 *
 * The page calls Java through window.Android and hears back through window.__native(event, payload).
 */
public class MainActivity extends Activity implements ReadAloudService.Listener {
    private static final String TAG = "PocketReader";
    /** The page is served from this made-up https address, so the WebView treats it as secure. */
    private static final String HOST = "appassets.androidplatform.net";
    private static final int PICK_BOOKS = 1;
    private static final int PICK_IMAGE = 2;
    private static final int PICK_POCKET = 3;
    private static final int PICK_CLONE = 4;
    private static final int PICK_VIDEO_PICTURE = 5;
    private static final int SAVE_BACKUP = 6;
    private static final int PICK_BACKUP = 7;

    private WebView web;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private volatile String imageFor = "";      // "bookId|cover" or "bookId|spine"
    private volatile String videoFor = "";
    private volatile String backupJson = null;   // the shelf, waiting for the user to say where the backup goes
    private BookExport export;
    private final ExecutorService exportWorker = Executors.newSingleThreadExecutor();
    private final ExecutorService downloadWorker = Executors.newSingleThreadExecutor();
    private final ExecutorService netWorker = Executors.newFixedThreadPool(4);
    private final ExecutorService shelfWriter = Executors.newSingleThreadExecutor();
    /** The only sites the cover search may ask: Google Books and Open Library (and where their pictures are kept). */
    private static final String[] NET_HOSTS = {"www.googleapis.com", "books.google.com", "books.googleusercontent.com",
            "openlibrary.org", "covers.openlibrary.org", "archive.org"};
    private volatile PocketDownload pocketDownload = null;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        dir("books").mkdirs();
        dir("covers").mkdirs();
        workDir().mkdirs();

        export = new BookExport(this);
        web = new WebView(this);
        web.setBackgroundColor(0xFF1B1410);
        setContentView(web);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setTextZoom(100);
        // Reading aloud carries on when the app is in the background: keep the page's process
        // important even when it can't be seen (the service keeps the app itself alive).
        if (Build.VERSION.SDK_INT >= 26) web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        web.addJavascriptInterface(new Bridge(), "Android");
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onConsoleMessage(ConsoleMessage m) {
                Log.d(TAG, m.message() + " (" + m.sourceId() + ":" + m.lineNumber() + ")");
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (!HOST.equals(url.getHost())) return null;
                return serve(url);
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (HOST.equals(url.getHost())) return false;
                if ("https".equals(url.getScheme()) || "http".equals(url.getScheme())) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, url));
                    } catch (RuntimeException ignored) { }
                }
                return true;
            }
        });
        ReadAloudService.listener = this;
        web.loadUrl("https://" + HOST + "/index.html");
    }

    @Override
    public void onBackPressed() {
        // The page closes what is open (a menu, the book); at the shelf, the app goes to the back.
        web.evaluateJavascript("window.onBack ? String(window.onBack()) : 'false'", value -> {
            if (!"\"true\"".equals(value) && !"true".equals(value)) moveTaskToBack(true);
        });
    }

    @Override
    protected void onPause() {
        super.onPause();
        // Saves the reading position at once (the page also saves as you read).
        web.evaluateJavascript("window.onAppHidden && window.onAppHidden()", null);
    }

    @Override
    protected void onDestroy() {
        if (ReadAloudService.listener == this) ReadAloudService.listener = null;
        ReadAloudService.hide(this);
        worker.shutdownNow();
        exportWorker.shutdownNow();
        if (pocketDownload != null) pocketDownload.cancelled = true;
        downloadWorker.shutdownNow();
        netWorker.shutdownNow();
        shelfWriter.shutdown();
        export.abortChapter();
        web.destroy();
        super.onDestroy();
    }

    @Override public void onMediaButton(String action) {
        emit("media", "action", action);
    }

    private File dir(String name) {
        return new File(getFilesDir(), name);
    }

    private static byte[] httpGet(String url, int limit) throws IOException {
        java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(30000);
        c.setInstanceFollowRedirects(true);
        c.setRequestProperty("User-Agent", "PocketReader/1.0 (Android ebook reader; cover search)");
        try {
            int code = c.getResponseCode();
            if (code == 404) throw new IOException("Not found.");
            if (code >= 400) throw new IOException("The site answered " + code + ".");
            try (InputStream in = c.getInputStream()) {
                java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int r;
                while ((r = in.read(buf)) > 0) {
                    out.write(buf, 0, r);
                    if (out.size() > limit) throw new IOException("Too big.");
                }
                return out.toByteArray();
            }
        } catch (java.net.UnknownHostException e) {
            throw new IOException("No internet connection.");
        } finally {
            c.disconnect();
        }
    }

    /** "image/jpeg" and so on, from a picture's first bytes; null if it isn't one. */
    private static String imageType(byte[] b) {
        if (b.length > 3 && (b[0] & 0xff) == 0xff && (b[1] & 0xff) == 0xd8) return "image/jpeg";
        if (b.length > 8 && (b[0] & 0xff) == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 'G') return "image/png";
        if (b.length > 6 && b[0] == 'G' && b[1] == 'I' && b[2] == 'F') return "image/gif";
        if (b.length > 12 && b[0] == 'R' && b[1] == 'I' && b[2] == 'F' && b[3] == 'F' && b[8] == 'W' && b[9] == 'E' && b[10] == 'B' && b[11] == 'P') return "image/webp";
        return null;
    }

    /** The folders a library backup holds: books, covers, voices. */
    private File[] backupDirs() {
        return new File[] {dir("books"), dir("covers"), PocketStore.voiceDir(this)};
    }

    private File workDir() {
        return new File(getCacheDir(), "work");
    }

    // ---- serving the page and the app's files to the WebView --------------------------------

    private WebResourceResponse serve(Uri url) {
        String path = url.getPath();
        try {
            if (path == null || path.contains("..")) return notFound();
            // Pocket TTS files the user imported; the voice cloner reads byte ranges of the model.
            if (path.startsWith("/pocket-files/")) return serveSlice(new File(PocketStore.dir(this), Uri.decode(path.substring(14))), url);
            if (path.startsWith("/books/")) return serveFile(new File(dir("books"), Uri.decode(path.substring(7))));
            if (path.startsWith("/covers/")) return serveFile(new File(dir("covers"), Uri.decode(path.substring(8))));
            if (path.startsWith("/book-part/")) return serveSlice(new File(dir("books"), safeName(Uri.decode(path.substring(11)))), url);
            if (path.startsWith("/pictures/")) {
                String[] parts = Uri.decode(path.substring(10)).split("/");
                if (parts.length == 2) return serveFile(new File(new File(dir("pictures"), safe(parts[0])), safeName(parts[1])));
            }
            if (path.startsWith("/work/")) return serveFile(new File(workDir(), path.substring(6)));
            String asset = "www" + (path.equals("/") ? "/index.html" : path);
            return respond(mime(asset), 200, "OK", -1, getAssets().open(asset));
        } catch (IOException e) {
            return notFound();
        }
    }

    private WebResourceResponse serveSlice(File file, Uri url) throws IOException {
        if (!file.isFile()) return notFound();
        long size = file.length();
        long from = 0, to = size;
        try {
            if (url.getQueryParameter("from") != null) from = Long.parseLong(url.getQueryParameter("from"));
            if (url.getQueryParameter("to") != null) to = Long.parseLong(url.getQueryParameter("to"));
        } catch (NumberFormatException e) {
            return notFound();
        }
        from = Math.max(0, Math.min(from, size));
        to = Math.max(from, Math.min(to, size));
        final java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r");
        raf.seek(from);
        final long[] left = {to - from};
        InputStream body = new InputStream() {
            @Override public int read() throws IOException {
                if (left[0] <= 0) return -1;
                left[0]--;
                return raf.read();
            }
            @Override public int read(byte[] b, int off, int len) throws IOException {
                if (left[0] <= 0) return -1;
                int n = raf.read(b, off, (int) Math.min(len, left[0]));
                if (n > 0) left[0] -= n;
                return n;
            }
            @Override public void close() throws IOException { raf.close(); }
        };
        return respond("application/octet-stream", 200, "OK", to - from, body);
    }

    private WebResourceResponse serveFile(File file) throws IOException {
        if (!file.isFile()) return notFound();
        return respond(mime(file.getName()), 200, "OK", file.length(), new FileInputStream(file));
    }

    private WebResourceResponse respond(String type, int status, String reason, long length, InputStream body) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Cache-Control", "no-store");
        // These let Pocket TTS use several threads on WebViews that support it (as in Redub).
        headers.put("Cross-Origin-Opener-Policy", "same-origin");
        headers.put("Cross-Origin-Embedder-Policy", "require-corp");
        headers.put("Cross-Origin-Resource-Policy", "cross-origin");
        if (length >= 0) headers.put("Content-Length", String.valueOf(length));
        boolean text = type.startsWith("text/") || type.equals("application/json");
        return new WebResourceResponse(type, text ? "utf-8" : null, status, reason, headers, body);
    }

    private WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", new HashMap<String, String>(),
                new ByteArrayInputStream(new byte[0]));
    }

    private static String mime(String name) {
        String n = name.toLowerCase();
        if (n.endsWith(".html")) return "text/html";
        if (n.endsWith(".js") || n.endsWith(".mjs")) return "text/javascript";
        if (n.endsWith(".css")) return "text/css";
        if (n.endsWith(".wasm")) return "application/wasm";
        if (n.endsWith(".json")) return "application/json";
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".svg")) return "image/svg+xml";
        if (n.endsWith(".txt")) return "text/plain";
        if (n.endsWith(".pdf")) return "application/pdf";
        return "application/octet-stream";
    }

    // ---- talking to the page ----------------------------------------------------------------

    private void emit(final String event, final Object payload) {
        runOnUiThread(() -> web.evaluateJavascript(
                "window.__native && window.__native(" + JSONObject.quote(event) + "," + payload + ")", null));
    }

    private void emit(String event, String key, Object value) {
        JSONObject o = new JSONObject();
        try {
            o.put(key, value);
        } catch (JSONException ignored) { }
        emit(event, o);
    }

    private void fail(String event, Throwable error) {
        Log.e(TAG, event + " failed", error);
        String message = error.getMessage();
        emit(event + "Error", "message", message != null ? message : error.toString());
    }

    private void toast(final String text) {
        runOnUiThread(() -> Toast.makeText(this, text, Toast.LENGTH_LONG).show());
    }

    private void pick(int request, String type, String[] types, boolean many) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(type);
        if (types != null) intent.putExtra(Intent.EXTRA_MIME_TYPES, types);
        if (many) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        startActivityForResult(intent, request);
    }

    /** What the page can call. Every method here runs off the main thread. */
    private final class Bridge {
        // ---- books ---------------------------------------------------------------------------

        /** Lets the user pick books (EPUB, PDF or text); they are copied into the app. Answers "books". */
        @JavascriptInterface public void importBooks() {
            pick(PICK_BOOKS, "*/*", null, true);
        }

        /** A book file's size, for reading a PDF by parts (its pictures are drawn from it). */
        @JavascriptInterface public long bookSize(String file) {
            File f = new File(dir("books"), safeName(file));
            return f.isFile() ? f.length() : 0;
        }

        @JavascriptInterface public void deleteBook(String id) {
            String clean = safe(id);
            if (clean.isEmpty()) return;
            File pics = new File(dir("pictures"), clean);       // pictures kept by an earlier version
            File[] inside = pics.listFiles();
            if (inside != null) for (File f : inside) f.delete();
            pics.delete();
            for (String d : new String[] {"books", "covers"}) {
                File[] files = dir(d).listFiles();
                if (files == null) continue;
                for (File f : files) if (f.getName().startsWith(clean + ".") || f.getName().startsWith(clean + "-")) f.delete();
            }
        }

        /** Lets the user pick a picture for a book's cover or spine. Answers "image" with its URL. */
        @JavascriptInterface public void pickImage(String bookId, String kind) {
            imageFor = safe(bookId) + "|" + ("spine".equals(kind) ? "spine" : "cover");
            pick(PICK_IMAGE, "image/*", null, false);
        }

        /** Keeps a picture the page found itself (an EPUB's own cover). Returns its URL, or "". */
        @JavascriptInterface public String saveImage(String bookId, String kind, String base64) {
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                return storeImage(safe(bookId), "spine".equals(kind) ? "spine" : "cover", new ByteArrayInputStream(bytes));
            } catch (Exception e) {
                Log.e(TAG, "saveImage", e);
                return "";
            }
        }

        @JavascriptInterface public void removeImage(String bookId, String kind) {
            File[] files = dir("covers").listFiles();
            String prefix = safe(bookId) + "-" + ("spine".equals(kind) ? "spine" : "cover") + "-";
            if (files != null) for (File f : files) if (f.getName().startsWith(prefix)) f.delete();
        }

        // ---- reading aloud in the background ------------------------------------------------

        /** Shows (or updates) the reading-aloud notification; keeps the app going in the background. */
        @JavascriptInterface public void readingAloud(String title, String text, boolean playing) {
            if (Build.VERSION.SDK_INT >= 33 && playing
                    && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                runOnUiThread(() -> requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, 9));
            }
            ReadAloudService.show(MainActivity.this, title, text, playing);
        }

        @JavascriptInterface public void stopReadingAloud() {
            ReadAloudService.hide(MainActivity.this);
        }

        @JavascriptInterface public void keepScreenOn(final boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        // ---- Pocket TTS (as in Redub) -------------------------------------------------------

        /** What Pocket TTS files are here: {"model", "tokenizer", "voices": [...]}. */
        @JavascriptInterface public String pocketStatus() {
            try {
                return PocketStore.status(MainActivity.this).toString();
            } catch (JSONException e) {
                return "{}";
            }
        }

        /** Lets the user pick Pocket TTS files: the model, the tokenizer, voices, or a zip of them. */
        @JavascriptInterface public void importPocket() {
            pick(PICK_POCKET, "*/*", null, true);
        }

        /**
         * Downloads the Pocket TTS files (a zip on Google Drive) and puts them in, with nothing to pick.
         * Answers "pocketDownload" ({imported}), with "pocketDownloadProgress" ({phase, done, total, fraction}).
         * A cut-off download carries on from where it stopped the next time.
         */
        @JavascriptInterface public void downloadPocket() {
            if (pocketDownload != null) return;          // already on its way: its events keep coming
            final PocketDownload d = pocketDownload = new PocketDownload(PocketDownload.DRIVE_HOST, PocketDownload.DRIVE_ID);
            downloadWorker.execute(() -> {
                File zip = new File(getCacheDir(), "pocket-tts-download.zip");
                try {
                    d.download(zip, (done, total) -> {
                        JSONObject o = new JSONObject();
                        try {
                            o.put("phase", "download");
                            o.put("done", done);
                            o.put("total", total);
                            o.put("fraction", total > 0 ? done / (double) total : -1);
                        } catch (JSONException ignored) { }
                        emit("pocketDownloadProgress", o);
                    });
                    String what;
                    try (InputStream in = new java.io.BufferedInputStream(new FileInputStream(zip), 1 << 20)) {
                        what = PocketStore.importFile(MainActivity.this, in, "PocketTTS.zip", zip.length(), (file, fraction) -> {
                            JSONObject o = new JSONObject();
                            try {
                                o.put("phase", "install");
                                o.put("file", file);
                                o.put("fraction", fraction);
                            } catch (JSONException ignored) { }
                            emit("pocketDownloadProgress", o);
                        });
                    } finally {
                        zip.delete();
                    }
                    emit("pocketDownload", "imported", what);
                } catch (Exception e) {
                    fail("pocketDownload", e);
                } finally {
                    pocketDownload = null;
                }
            });
        }

        /** Stops a Pocket TTS download (what came so far is kept, to carry on from later). */
        @JavascriptInterface public void cancelPocketDownload() {
            PocketDownload d = pocketDownload;
            if (d != null) d.cancelled = true;
        }

        @JavascriptInterface public boolean pocketDownloading() {
            return pocketDownload != null;
        }

        /**
         * Fetches from Google Books or Open Library for the cover search (no other site). `mode`:
         * "text" answers {text}; "thumb" answers {data} (the picture as a data: URL, for the choices);
         * "cover" or "spine" keeps the picture as that book's cover or spine and answers {url}.
         * Answers on the event "net" + `req` (or "net" + `req` + "Error").
         */
        @JavascriptInterface public void netGet(String req, String url, String mode, String bookId) {
            final String event = "net" + req;
            netWorker.execute(() -> {
                try {
                    Uri u = Uri.parse(url);
                    boolean allowed = "https".equals(u.getScheme()) && u.getHost() != null;
                    if (allowed) {
                        allowed = false;
                        for (String h : NET_HOSTS) if (u.getHost().equals(h) || u.getHost().endsWith("." + h)) allowed = true;
                    }
                    if (!allowed) throw new IOException("Only Google Books and Open Library are searched.");
                    byte[] body = httpGet(url, "text".equals(mode) ? (4 << 20) : (12 << 20));
                    JSONObject o = new JSONObject();
                    if ("text".equals(mode)) {
                        o.put("text", new String(body, "UTF-8"));
                    } else {
                        String type = imageType(body);
                        if (type == null) throw new IOException("That isn't a picture.");
                        if ("thumb".equals(mode)) {
                            o.put("data", "data:" + type + ";base64," + android.util.Base64.encodeToString(body, android.util.Base64.NO_WRAP));
                        } else {
                            o.put("url", storeImage(safe(bookId), "spine".equals(mode) ? "spine" : "cover", new ByteArrayInputStream(body)));
                        }
                    }
                    emit(event, o);
                } catch (Exception e) {
                    fail(event, e);
                }
            });
        }

        // ---- the shelf's safe copy ----------------------------------------------------------------
        // The page keeps its shelf in the web view's storage, which Android may clear; this copy
        // lives in the app's own folder (only uninstalling removes it). See shelfsafe.js.

        /** Keeps the shelf's copy: written whole to a new file, then put in place (the last one kept as a spare). */
        @JavascriptInterface public void saveShelf(final String json) {
            if (json == null || json.isEmpty()) return;
            shelfWriter.execute(() -> {
                File dir = getFilesDir();
                File now = new File(dir, "shelf.json"), spare = new File(dir, "shelf.prev.json"), part = new File(dir, "shelf.json.part");
                try (OutputStream out = new FileOutputStream(part)) {
                    out.write(json.getBytes("UTF-8"));
                    out.flush();
                    if (out instanceof FileOutputStream) ((FileOutputStream) out).getFD().sync();
                } catch (IOException e) {
                    part.delete();
                    return;
                }
                if (now.exists()) { spare.delete(); now.renameTo(spare); }
                if (!part.renameTo(now)) part.delete();
            });
        }

        /** The shelf's copy ("" if there is none): the newest that reads as a whole, or the spare. */
        @JavascriptInterface public String loadShelf() {
            File dir = getFilesDir();
            for (String name : new String[] {"shelf.json", "shelf.prev.json"}) {
                File f = new File(dir, name);
                if (!f.isFile()) continue;
                try (InputStream in = new FileInputStream(f)) {
                    java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
                    byte[] buf = new byte[65536];
                    int r;
                    while ((r = in.read(buf)) > 0) out.write(buf, 0, r);
                    String text = out.toString("UTF-8");
                    new JSONObject(text);                 // whole and readable
                    return text;
                } catch (Exception ignored) { /* try the spare */ }
            }
            return "";
        }

        // ---- the whole library, backed up and put back -----------------------------------------

        /**
         * Asks where to save a backup of the library (the phone, Google Drive, any cloud app that offers
         * a place to save) and writes it there: `json` is the shelf from the page; the book files,
         * pictures and voices are added here. Answers "backup" ({files, bytes}), with "backupProgress".
         */
        @JavascriptInterface public void backupLibrary(String json, String fileName) {
            backupJson = json;
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("application/zip");
            intent.putExtra(Intent.EXTRA_TITLE, fileName);
            startActivityForResult(intent, SAVE_BACKUP);
        }

        /** Lets the user pick a backup (from the phone, Google Drive...) and puts its files back. Answers "restore" ({library}), with "restoreProgress". */
        @JavascriptInterface public void restoreLibrary() {
            pick(PICK_BACKUP, "*/*", new String[] {"application/zip", "application/x-zip-compressed", "application/octet-stream", "multipart/x-zip"}, false);
        }

        /** The book files that are here: the page checks a restored book's file came with it. */
        @JavascriptInterface public String bookFiles() {
            JSONArray a = new JSONArray();
            String[] names = dir("books").list();
            if (names != null) for (String n : names) if (!n.endsWith(".part")) a.put(n);
            return a.toString();
        }

        /** Lets the user pick a recording (any sound or video file) of the voice to clone. */
        @JavascriptInterface public void pickCloneAudio() {
            pick(PICK_CLONE, "*/*", new String[] {"audio/*", "video/*"}, false);
        }

        @JavascriptInterface public void savePocketVoice(final String name, final String base64) {
            worker.execute(() -> {
                try {
                    File f = PocketStore.saveVoice(MainActivity.this, name, Base64.decode(base64, Base64.DEFAULT));
                    emit("pocketVoice", "file", f.getName());
                } catch (Exception e) {
                    fail("pocketVoice", e);
                }
            });
        }

        @JavascriptInterface public boolean deletePocketVoice(String name) {
            return PocketStore.deleteVoice(MainActivity.this, name);
        }

        @JavascriptInterface public void toast(String text) {
            MainActivity.this.toast(text);
        }

        // ---- audiobooks and YouTube videos ---------------------------------------------------

        /** {"done": [chapters already made], "image": picture chosen}. */
        @JavascriptInterface public String exportStatus(String bookId) {
            try {
                return BookExport.status(MainActivity.this, safe(bookId)).toString();
            } catch (JSONException e) {
                return "{}";
            }
        }

        @JavascriptInterface public String exportStart(String bookId, int chapter) {
            try {
                export.startChapter(safe(bookId), chapter);
                return "";
            } catch (Exception e) {
                Log.e(TAG, "exportStart", e);
                return String.valueOf(e.getMessage());
            }
        }

        /** 16-bit PCM at 24 kHz, base64. Returns "" or what went wrong. */
        @JavascriptInterface public String exportWrite(String base64) {
            try {
                export.write(Base64.decode(base64, Base64.DEFAULT));
                return "";
            } catch (Exception e) {
                Log.e(TAG, "exportWrite", e);
                return String.valueOf(e.getMessage());
            }
        }

        @JavascriptInterface public String exportEnd() {
            try {
                export.endChapter();
                return "";
            } catch (Exception e) {
                Log.e(TAG, "exportEnd", e);
                return String.valueOf(e.getMessage());
            }
        }

        @JavascriptInterface public void exportAbort() {
            export.abortChapter();
        }

        @JavascriptInterface public void exportClear(String bookId) {
            BookExport.clear(MainActivity.this, safe(bookId));
        }

        /** Joins the chapters into one audiobook in Music/Pocket Reader. Answers "assembled". */
        @JavascriptInterface public void exportAssemble(final String bookId, final String title, final String chapterTitles) {
            exportWorker.execute(() -> {
                try {
                    emit("assembled", export.assemble(safe(bookId), title, new JSONArray(chapterTitles),
                            f -> emit("assembleProgress", "fraction", f)));
                } catch (Exception e) {
                    fail("assembled", e);
                }
            });
        }

        /** Lets the user pick the picture for the video. Answers "videoPicture". */
        @JavascriptInterface public void pickVideoPicture(String bookId) {
            videoFor = safe(bookId);
            pick(PICK_VIDEO_PICTURE, "image/*", null, false);
        }

        /** Makes the video in Movies/Pocket Reader. Answers "video" with where it is. */
        @JavascriptInterface public void makeVideo(final String bookId, final String title) {
            exportWorker.execute(() -> {
                try {
                    String where = export.makeVideo(safe(bookId), title, f -> emit("videoProgress", "fraction", f));
                    emit("video", "name", where);
                } catch (Exception e) {
                    fail("video", e);
                }
            });
        }
    }

    private static String safe(String id) {
        return id == null ? "" : id.replaceAll("[^A-Za-z0-9_-]", "");
    }

    /** A file name with nothing that could lead out of its folder. */
    private static String safeName(String name) {
        String n = name == null ? "" : name.replaceAll("[^A-Za-z0-9_.-]", "");
        return n.startsWith(".") ? "" : n;
    }

    // ---- files ------------------------------------------------------------------------------

    /** Copies a picked book into the app; returns {"id", "file", "name", "size"}. */
    private JSONObject storeBook(Uri uri) throws IOException, JSONException {
        String name = displayName(uri, "book");
        String lower = name.toLowerCase(java.util.Locale.ROOT);
        String ext = lower.endsWith(".epub") ? "epub" : lower.endsWith(".pdf") ? "pdf" : lower.endsWith(".lit") ? "lit" : lower.endsWith(".txt") || lower.endsWith(".text") ? "txt"
                : lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".xhtml") ? "html"
                : lower.endsWith(".md") ? "txt" : "";
        if (ext.isEmpty()) {
            // Recognise an EPUB (a zip), a PDF or a Microsoft Reader book without its extension; anything else is read as text.
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                byte[] head = new byte[1024];
                int got = 0, n;
                while (in != null && got < head.length && (n = in.read(head, got, head.length - got)) > 0) got += n;
                String start = new String(head, 0, got, "ISO-8859-1");
                ext = got >= 4 && head[0] == 'P' && head[1] == 'K' ? "epub" : start.contains("%PDF-") ? "pdf" : start.startsWith("ITOLITLS") ? "lit" : "txt";
            }
        }
        String id = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
        File out = new File(dir("books"), id + "." + ext);
        long size = 0;
        try (InputStream in = getContentResolver().openInputStream(uri); OutputStream os = new FileOutputStream(out)) {
            if (in == null) throw new IOException("Could not open " + name + ".");
            byte[] buf = new byte[256 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                os.write(buf, 0, n);
                size += n;
            }
        }
        JSONObject o = new JSONObject();
        o.put("id", id);
        o.put("file", out.getName());
        o.put("name", name);
        o.put("size", size);
        o.put("type", ext);
        return o;
    }

    /**
     * Stores a picture for a book, made small enough for the shelf (covers up to 1400 px tall;
     * pictures are only decoded at the size they're shown). Returns its URL for the page.
     */
    private String storeImage(String bookId, String kind, InputStream source) throws IOException {
        byte[] bytes = readAll(source);
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
        if (bounds.outWidth <= 0) throw new IOException("That isn't a picture.");
        int limit = 1400;
        int sample = 1;
        while (Math.max(bounds.outWidth, bounds.outHeight) / (sample * 2) >= limit) sample *= 2;
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = sample;
        Bitmap bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
        if (bmp == null) throw new IOException("That picture could not be read.");
        int w = bmp.getWidth(), h = bmp.getHeight();
        float scale = Math.min(1f, limit / (float) Math.max(w, h));
        if (scale < 1f) {
            Bitmap s = Bitmap.createScaledBitmap(bmp, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)), true);
            bmp.recycle();
            bmp = s;
        }
        // Old pictures of this kind go; a new name each time so the page shows the new one.
        File[] old = dir("covers").listFiles();
        String prefix = bookId + "-" + kind + "-";
        if (old != null) for (File f : old) if (f.getName().startsWith(prefix)) f.delete();
        File out = new File(dir("covers"), prefix + System.currentTimeMillis() + ".jpg");
        try (OutputStream os = new FileOutputStream(out)) {
            bmp.compress(Bitmap.CompressFormat.JPEG, 88, os);
        } finally {
            bmp.recycle();
        }
        return "/covers/" + out.getName();
    }

    private static byte[] readAll(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[64 * 1024];
        int r;
        while ((r = in.read(buffer)) > 0) {
            out.write(buffer, 0, r);
            if (out.size() > (60 << 20)) throw new IOException("That picture is too big.");
        }
        return out.toByteArray();
    }

    private String displayName(Uri uri, String fallback) {
        try (Cursor c = getContentResolver().query(uri, new String[] {OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getString(0);
        } catch (RuntimeException ignored) { }
        String last = uri.getLastPathSegment();
        return last != null ? last : fallback;
    }

    private long size(Uri uri) {
        try (Cursor c = getContentResolver().query(uri, new String[] {OpenableColumns.SIZE}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getLong(0);
        } catch (RuntimeException ignored) { }
        return -1;
    }

    private void cloneAudio(Uri uri) throws IOException {
        File out = new File(workDir(), "clone.f32");
        workDir().mkdirs();
        int[] rate = new int[1];
        long samples = AudioExtractor.extract(MainActivity.this, uri, out, 0, 0, 90, rate,
                fraction -> emit("cloneProgress", "fraction", fraction));
        if (samples == 0) throw new IOException("That file has no sound.");
        JSONObject o = new JSONObject();
        try {
            o.put("samples", samples);
            o.put("rate", rate[0]);
        } catch (JSONException ignored) { }
        emit("cloneAudio", o);
    }

    // ---- file pickers ----------------------------------------------------------------------

    private static List<Uri> uris(int result, Intent data) {
        List<Uri> list = new ArrayList<>();
        if (result != RESULT_OK || data == null) return list;
        if (data.getClipData() != null) {
            for (int i = 0; i < data.getClipData().getItemCount(); i++) list.add(data.getClipData().getItemAt(i).getUri());
        } else if (data.getData() != null) {
            list.add(data.getData());
        }
        return list;
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        final List<Uri> picked = uris(result, data);
        if (request == PICK_BOOKS) {
            if (picked.isEmpty()) {
                emit("booksError", "message", "No book was chosen.");
                return;
            }
            worker.execute(() -> {
                JSONArray books = new JSONArray();
                StringBuilder problems = new StringBuilder();
                int i = 0;
                for (Uri u : picked) {
                    try {
                        books.put(storeBook(u));
                    } catch (Exception e) {
                        Log.e(TAG, "storeBook", e);
                        problems.append(displayName(u, "a file")).append(": ").append(e.getMessage()).append(". ");
                    }
                    emit("booksProgress", "fraction", ++i / (double) picked.size());
                }
                JSONObject o = new JSONObject();
                try {
                    o.put("books", books);
                    o.put("problems", problems.toString());
                } catch (JSONException ignored) { }
                emit("books", o);
            });
        } else if (request == SAVE_BACKUP) {
            final String json = backupJson;
            backupJson = null;
            final Uri where = data != null && result == RESULT_OK ? data.getData() : null;
            if (where == null || json == null) {
                emit("backupError", "message", "The backup was not saved.");
                return;
            }
            worker.execute(() -> {
                try (OutputStream os = getContentResolver().openOutputStream(where, "w")) {
                    if (os == null) throw new IOException("Could not write there.");
                    int n = LibraryBackup.write(os, json, backupDirs(), (fraction, what) -> emit("backupProgress", "fraction", fraction));
                    JSONObject o = new JSONObject();
                    o.put("files", n);
                    o.put("bytes", size(where));
                    o.put("name", displayName(where, "the backup"));
                    emit("backup", o);
                } catch (Exception e) {
                    try { android.provider.DocumentsContract.deleteDocument(getContentResolver(), where); } catch (Exception ignored) { }
                    fail("backup", e);
                }
            });
        } else if (request == PICK_BACKUP) {
            if (picked.isEmpty()) {
                emit("restoreError", "message", "No backup was chosen.");
                return;
            }
            worker.execute(() -> {
                Uri u = picked.get(0);
                try (InputStream in = getContentResolver().openInputStream(u)) {
                    if (in == null) throw new IOException("Could not open the backup.");
                    int[] added = new int[3];
                    String json = LibraryBackup.read(new java.io.BufferedInputStream(in, 1 << 20), backupDirs(), size(u),
                            (fraction, what) -> emit("restoreProgress", "fraction", fraction), added);
                    JSONObject o = new JSONObject();
                    o.put("library", new JSONObject(json));
                    o.put("voicesAdded", added[2]);
                    emit("restore", o);
                } catch (JSONException e) {
                    fail("restore", new IOException("The library list in this backup is damaged."));
                } catch (Exception e) {
                    fail("restore", e);
                }
            });
        } else if (request == PICK_IMAGE) {
            final String[] target = imageFor.split("\\|");
            if (picked.isEmpty() || target.length != 2) {
                emit("imageError", "message", "No picture was chosen.");
                return;
            }
            worker.execute(() -> {
                try (InputStream in = getContentResolver().openInputStream(picked.get(0))) {
                    if (in == null) throw new IOException("Could not open the picture.");
                    emit("image", "url", storeImage(target[0], target[1], in));
                } catch (Exception e) {
                    fail("image", e);
                }
            });
        } else if (request == PICK_POCKET) {
            if (picked.isEmpty()) {
                emit("pocketError", "message", "No file was chosen.");
                return;
            }
            worker.execute(() -> {
                StringBuilder done = new StringBuilder();
                StringBuilder problems = new StringBuilder();
                for (Uri u : picked) {
                    String name = displayName(u, "file");
                    try (InputStream in = getContentResolver().openInputStream(u)) {
                        if (in == null) throw new IOException("Could not open " + name + ".");
                        String what = PocketStore.importFile(MainActivity.this, new java.io.BufferedInputStream(in, 1 << 20), name, size(u),
                                (file, fraction) -> {
                                    JSONObject o = new JSONObject();
                                    try {
                                        o.put("file", file);
                                        o.put("fraction", fraction);
                                    } catch (JSONException ignored) { }
                                    emit("pocketProgress", o);
                                });
                        done.append(done.length() > 0 ? ", " : "").append(what);
                    } catch (Exception e) {
                        problems.append(e.getMessage()).append(' ');
                    }
                }
                if (done.length() == 0) {
                    emit("pocketError", "message", problems.length() > 0 ? problems.toString().trim() : "Nothing was imported.");
                    return;
                }
                JSONObject o = new JSONObject();
                try {
                    o.put("imported", done.toString());
                    o.put("problems", problems.toString().trim());
                } catch (JSONException ignored) { }
                emit("pocket", o);
            });
        } else if (request == PICK_VIDEO_PICTURE) {
            if (picked.isEmpty()) {
                emit("videoPictureError", "message", "No picture was chosen.");
                return;
            }
            final String id = videoFor;
            worker.execute(() -> {
                try (InputStream in = getContentResolver().openInputStream(picked.get(0))) {
                    if (in == null) throw new IOException("Could not open the picture.");
                    export.keepPicture(id, in);
                    emit("videoPicture", "ok", true);
                } catch (Exception e) {
                    fail("videoPicture", e);
                }
            });
        } else if (request == PICK_CLONE) {
            if (picked.isEmpty()) {
                emit("cloneAudioError", "message", "No recording was chosen.");
                return;
            }
            worker.execute(() -> {
                try {
                    cloneAudio(picked.get(0));
                } catch (Exception e) {
                    fail("cloneAudio", e);
                }
            });
        }
    }
}
