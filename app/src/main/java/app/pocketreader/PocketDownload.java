package app.pocketreader;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Downloads the Pocket TTS zip from a public Google Drive file, with nothing for the user to do.
 *
 * Google Drive answers a big file's download link with a page ("can't scan this file for viruses")
 * instead of the file; that page's form is read and sent, which gives the file. A download that
 * is cut off (the phone loses its signal) carries on from where it stopped next time. Plain Java
 * (no Android), so it can be tried on a computer.
 */
final class PocketDownload {
    /** The zip of the Pocket TTS files (model, tokenizer, voices) on Google Drive. */
    static final String DRIVE_ID = "15flF1OpQdVH6IN9fgInP6-3cevNXS4zu";
    static final String DRIVE_HOST = "https://drive.usercontent.google.com";

    interface Progress { void at(long done, long total); }

    private final String host;
    private final String id;
    volatile boolean cancelled;

    PocketDownload(String host, String id) { this.host = host; this.id = id; }

    /** Downloads into `target` (through `target.part`, kept if cut off so the next try resumes). */
    void download(File target, Progress progress) throws IOException {
        File part = new File(target.getPath() + ".part");
        String url = host + "/download?id=" + enc(id) + "&export=download&confirm=t";
        for (int attempt = 0; attempt < 4; attempt++) {
            long have = part.isFile() ? part.length() : 0;
            HttpURLConnection c = open(url, have);
            int code = c.getResponseCode();
            String type = String.valueOf(c.getContentType()).toLowerCase();
            if (code == 416 && have > 0) {            // the part is already whole (or the file changed): start again
                c.disconnect();
                part.delete();
                continue;
            }
            if (code >= 400) {
                c.disconnect();
                if (code == 403 || code == 429) throw new IOException(quotaMessage());
                if (code == 404) throw new IOException("The Pocket TTS download is no longer on Google Drive.");
                throw new IOException("Google Drive answered " + code + ". Try again later, or import the files instead.");
            }
            if (type.contains("text/html")) {
                // a page, not the file: Google's warning (with a form that gives the file), or a refusal
                String page = readText(c.getInputStream(), 2 << 20);
                c.disconnect();
                String next = formUrl(page);
                if (next == null) {
                    if (page.contains("accounts.google.com") || page.contains("ServiceLogin")) {
                        throw new IOException("The Pocket TTS file on Google Drive isn't shared publicly.");
                    }
                    if (page.toLowerCase().contains("quota") || page.contains("Too many users")) throw new IOException(quotaMessage());
                    throw new IOException("Google Drive sent a page instead of the file. Try again later, or import the files instead.");
                }
                url = next;
                continue;
            }
            boolean resumed = code == 206 && have > 0;
            long total = contentTotal(c, resumed ? have : 0);
            try (InputStream in = c.getInputStream();
                 OutputStream out = new FileOutputStream(part, resumed)) {
                long done = resumed ? have : 0, last = 0;
                byte[] buf = new byte[1 << 16];
                int r;
                while ((r = in.read(buf)) > 0) {
                    if (cancelled) throw new IOException("The download was stopped.");
                    out.write(buf, 0, r);
                    done += r;
                    if (progress != null && done - last > (512 << 10)) { last = done; progress.at(done, total); }
                }
                if (progress != null) progress.at(done, total);
                if (total > 0 && done < total) throw new IOException("The download was cut off. Try again: it carries on from where it stopped.");
            } finally {
                c.disconnect();
            }
            if (!looksLikeZip(part)) {
                part.delete();
                throw new IOException("What Google Drive sent isn't the Pocket TTS zip.");
            }
            if (target.exists()) target.delete();
            if (!part.renameTo(target)) throw new IOException("Could not keep the download.");
            return;
        }
        throw new IOException("Google Drive kept sending pages instead of the file. Try again later, or import the files instead.");
    }

    private static String quotaMessage() {
        return "Google Drive isn't handing the file out right now (it limits how often a shared file is downloaded each day). Try again later, or import the files instead.";
    }

    private static HttpURLConnection open(String url, long from) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setInstanceFollowRedirects(true);
        c.setConnectTimeout(30000);
        c.setReadTimeout(60000);
        c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android) PocketReader");
        c.setRequestProperty("Accept-Encoding", "identity");
        if (from > 0) c.setRequestProperty("Range", "bytes=" + from + "-");
        return c;
    }

    /** The whole file's size, from Content-Range when resuming, else Content-Length (-1 if unknown). */
    private static long contentTotal(HttpURLConnection c, long offset) {
        String range = c.getHeaderField("Content-Range");
        if (range != null) {
            int slash = range.lastIndexOf('/');
            if (slash > 0) try { return Long.parseLong(range.substring(slash + 1).trim()); } catch (NumberFormatException ignored) { }
        }
        long len = c.getContentLengthLong();
        return len > 0 ? len + offset : -1;
    }

    /** The URL that Google's "download anyway" form (or an older confirm link) leads to, or null. */
    static String formUrl(String page) {
        Matcher form = Pattern.compile("<form[^>]*id=\"download-form\"[^>]*>(.*?)</form>", Pattern.DOTALL | Pattern.CASE_INSENSITIVE).matcher(page);
        if (form.find()) {
            Matcher action = Pattern.compile("action=\"([^\"]+)\"").matcher(form.group(0));
            if (!action.find()) return null;
            Map<String, String> fields = new LinkedHashMap<>();
            Matcher input = Pattern.compile("<input[^>]*>", Pattern.CASE_INSENSITIVE).matcher(form.group(1));
            while (input.find()) {
                String tag = input.group();
                String name = attr(tag, "name"), value = attr(tag, "value");
                if (name != null && tag.toLowerCase().contains("hidden")) fields.put(name, value == null ? "" : value);
            }
            StringBuilder u = new StringBuilder(unescape(action.group(1)));
            u.append(u.indexOf("?") >= 0 ? '&' : '?');
            boolean first = true;
            for (Map.Entry<String, String> f : fields.entrySet()) {
                if (!first) u.append('&');
                first = false;
                u.append(enc(unescape(f.getKey()))).append('=').append(enc(unescape(f.getValue())));
            }
            return u.toString();
        }
        Matcher old = Pattern.compile("href=\"(/uc\\?export=download[^\"]*confirm=[^\"]+)\"").matcher(page);
        if (old.find()) return "https://drive.google.com" + unescape(old.group(1));
        return null;
    }

    private static String attr(String tag, String name) {
        Matcher m = Pattern.compile("\\b" + name + "=\"([^\"]*)\"").matcher(tag);
        return m.find() ? m.group(1) : null;
    }

    private static String unescape(String s) {
        return s.replace("&amp;", "&").replace("&#39;", "'").replace("&quot;", "\"").replace("&lt;", "<").replace("&gt;", ">");
    }

    private static String enc(String s) {
        try { return URLEncoder.encode(s, "UTF-8"); } catch (java.io.UnsupportedEncodingException e) { return s; }
    }

    private static String readText(InputStream in, int limit) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int r;
        while ((r = in.read(buf)) > 0 && out.size() < limit) out.write(buf, 0, r);
        in.close();
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static boolean looksLikeZip(File f) throws IOException {
        try (RandomAccessFile r = new RandomAccessFile(f, "r")) {
            return r.length() > 4 && r.read() == 'P' && r.read() == 'K';
        }
    }
}
