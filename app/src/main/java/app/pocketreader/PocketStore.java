package app.pocketreader;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * The Pocket TTS files, kept in the app's own storage:
 *
 *   pocket/model.safetensors   the checkpoint (kyutai/pocket-tts, the one with voice cloning)
 *   pocket/tokenizer.json      its tokenizer
 *   pocket/voices/NAME.safetensors   voices: Kyutai's (alba, anna, ...), exported ones and clones
 *
 * The user brings these files (the weights are gated on Hugging Face); any mix of them, or a zip
 * of them, can be imported in one go. Each file is told apart by what it holds, not by its name.
 */
/** From Redub (app.redub.PocketStore), unchanged apart from reading Redub's backup zips. */
final class PocketStore {
    interface Progress {
        void at(String file, double fraction);
    }

    private PocketStore() {}

    static File dir(Context context) {
        return new File(context.getFilesDir(), "pocket");
    }

    static File voiceDir(Context context) {
        return new File(dir(context), "voices");
    }

    static File model(Context context) {
        return new File(dir(context), "model.safetensors");
    }

    static File tokenizer(Context context) {
        return new File(dir(context), "tokenizer.json");
    }

    /** {"model": bool, "tokenizer": bool, "voices": [{"name", "file", "cloned"}]}. */
    static JSONObject status(Context context) throws JSONException {
        JSONObject o = new JSONObject();
        o.put("model", model(context).isFile());
        o.put("tokenizer", tokenizer(context).isFile());
        JSONArray voices = new JSONArray();
        File[] files = voiceDir(context).listFiles();
        if (files != null) {
            Arrays.sort(files);
            for (File f : files) {
                String n = f.getName();
                if (!n.endsWith(".safetensors")) continue;
                JSONObject v = new JSONObject();
                v.put("name", n.substring(0, n.length() - ".safetensors".length()));
                v.put("file", n);
                voices.put(v);
            }
        }
        o.put("voices", voices);
        return o;
    }

    /** Stores one picked file (or every Pocket file inside a zip). Returns what it was, for the message. */
    static String importFile(Context context, InputStream in, String name, long size, Progress progress) throws IOException {
        String lower = name.toLowerCase(java.util.Locale.ROOT);
        if (lower.endsWith(".zip")) {
            StringBuilder found = new StringBuilder();
            try (ZipInputStream zip = new ZipInputStream(in)) {
                ZipEntry e;
                while ((e = zip.getNextEntry()) != null) {
                    if (e.isDirectory()) continue;
                    // A Redub models backup holds other engines' files too (Phonon's own tokenizer
                    // would pass for this one's): from those, only what is under pocket/.
                    String top = e.getName().contains("/") ? e.getName().substring(0, e.getName().indexOf('/')) : "";
                    if (java.util.Arrays.asList("phonon", "voices-custom", "whisper-web", "whisper", "separation").contains(top)) continue;
                    String inner = e.getName().substring(e.getName().lastIndexOf('/') + 1);
                    String l = inner.toLowerCase(java.util.Locale.ROOT);
                    if (inner.startsWith(".") || !(l.endsWith(".safetensors") || l.endsWith(".json"))) continue;
                    try {
                        String what = importFile(context, new NoClose(zip), inner, e.getSize(), progress);
                        found.append(found.length() > 0 ? ", " : "").append(what);
                    } catch (IOException skipped) {
                        // Other files in the zip (a config, a README) are not ours.
                    }
                }
            }
            if (found.length() == 0) throw new IOException("There are no Pocket TTS files in that zip.");
            return found.toString();
        }
        if (lower.endsWith(".json")) {
            byte[] bytes = readAll(in, 64L << 20);
            String text = new String(bytes, 0, Math.min(bytes.length, 4096), StandardCharsets.UTF_8);
            if (!text.trim().startsWith("{") || !(text.contains("\"model\"") || text.contains("\"added_tokens\""))) {
                throw new IOException(name + " is not a tokenizer.json.");
            }
            write(new ByteArrayInputStream(bytes), tokenizer(context), bytes.length, name, progress, null);
            return "the tokenizer";
        }
        if (!lower.endsWith(".safetensors")) {
            throw new IOException(name + " is not a Pocket TTS file. Pick model.safetensors, tokenizer.json or voice .safetensors files.");
        }
        // The header says what the file is: the checkpoint has flow_lm.* tensors; a voice is
        // either a saved model state (transformer.layers.*) or an embedding (emb / audio_prompt).
        byte[] first = readExactly(in, 8);
        long n = 0;
        for (int i = 7; i >= 0; i--) n = (n << 8) | (first[i] & 0xff);
        if (n <= 0 || n > (64L << 20)) throw new IOException(name + " is not a safetensors file.");
        byte[] header = readExactly(in, (int) n);
        String keys = new String(header, StandardCharsets.UTF_8);
        byte[] head = new byte[8 + header.length];
        System.arraycopy(first, 0, head, 0, 8);
        System.arraycopy(header, 0, head, 8, header.length);
        if (keys.contains("\"flow_lm.")) {
            if (!keys.contains("\"mimi.decoder")) throw new IOException(name + " is a Pocket TTS checkpoint without its audio decoder.");
            write(in, model(context), size, name, progress, head);
            return keys.contains("\"mimi.encoder.") ? "the model (with voice cloning)" : "the model (without voice cloning)";
        }
        boolean state = keys.contains("\"transformer.layers.");
        boolean emb = keys.contains("\"emb\"") || keys.contains("\"audio_prompt\"") || keys.contains("\"speaker_wavs\"");
        if (!state && !emb) throw new IOException(name + " is neither a Pocket TTS model nor a Pocket TTS voice.");
        String voice = cleanName(name.substring(0, name.length() - ".safetensors".length()));
        if (voice.isEmpty()) voice = "voice";
        File dir = voiceDir(context);
        dir.mkdirs();
        write(in, new File(dir, voice + ".safetensors"), size, name, progress, head);
        return "the voice " + voice;
    }

    /** Keeps a voice cloned on the phone. */
    static File saveVoice(Context context, String name, byte[] bytes) throws IOException {
        String voice = cleanName(name);
        if (voice.isEmpty()) throw new IOException("The voice needs a name.");
        File dir = voiceDir(context);
        dir.mkdirs();
        File out = new File(dir, voice + ".safetensors");
        write(new ByteArrayInputStream(bytes), out, bytes.length, voice, (f, x) -> { }, null);
        return out;
    }

    static boolean deleteVoice(Context context, String name) {
        return new File(voiceDir(context), cleanName(name) + ".safetensors").delete();
    }

    static String cleanName(String name) {
        return name == null ? "" : name.replaceAll("[\\\\/:*?\"<>|]", " ").replace("..", " ").trim();
    }

    /** Writes to a temporary file first, so a half-copied file never stands in for a whole one. */
    private static void write(InputStream in, File target, long size, String label, Progress progress, byte[] head)
            throws IOException {
        target.getParentFile().mkdirs();
        File part = new File(target.getPath() + ".part");
        long done = 0, reported = 0;
        try (OutputStream out = new FileOutputStream(part)) {
            if (head != null) {
                out.write(head);
                done = head.length;
            }
            byte[] buffer = new byte[256 * 1024];
            int r;
            while ((r = in.read(buffer)) > 0) {
                out.write(buffer, 0, r);
                done += r;
                if (size > 0 && done - reported > (4 << 20)) {
                    reported = done;
                    progress.at(label, Math.min(1, done / (double) size));
                }
            }
        } catch (IOException e) {
            part.delete();
            throw e;
        }
        if (size > 0 && done != size) {
            part.delete();
            throw new IOException(label + " was cut short.");
        }
        if (target.exists() && !target.delete()) {
            part.delete();
            throw new IOException("Could not replace " + target.getName() + ".");
        }
        if (!part.renameTo(target)) throw new IOException("Could not store " + target.getName() + ".");
        progress.at(label, 1);
    }

    private static byte[] readExactly(InputStream in, int n) throws IOException {
        byte[] b = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(b, off, n - off);
            if (r < 0) throw new IOException("The file ended too soon.");
            off += r;
        }
        return b;
    }

    private static byte[] readAll(InputStream in, long limit) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[64 * 1024];
        int r;
        while ((r = in.read(buffer)) > 0) {
            out.write(buffer, 0, r);
            if (out.size() > limit) throw new IOException("That file is too big.");
        }
        return out.toByteArray();
    }

    /** A zip entry's stream that the copy may close without closing the zip. */
    private static final class NoClose extends java.io.FilterInputStream {
        NoClose(InputStream in) {
            super(in);
        }

        @Override public void close() { }
    }
}
