package app.pocketreader;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.zip.Deflater;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipOutputStream;

/**
 * The whole library in one zip, and back.
 *
 *   pocketreader-library.json   the shelf: every book's details and place, the sections, the settings
 *                               (written by the page; always the first entry)
 *   books/ID.epub ...           the book files
 *   covers/ID-cover-....jpg     cover and spine pictures
 *   voices/NAME.safetensors     Pocket TTS voices, clones included (not the model: that is big
 *                               and comes from Kyutai again)
 *
 * Everything is deflated at the strongest level. Plain Java only (no Android), so it can be tried
 * on a computer.
 */
final class LibraryBackup {
    static final String MANIFEST = "pocketreader-library.json";
    private static final String[] FOLDERS = {"books", "covers", "voices"};

    interface Progress { void at(double fraction, String what); }

    private LibraryBackup() {}

    /** Writes the backup. `dirs` are the books, covers and voices folders, in that order. Returns how many files went in. */
    static int write(OutputStream to, String libraryJson, File[] dirs, Progress progress) throws IOException {
        List<File> files = new ArrayList<>();
        long total = 0, done = 0;
        List<String> names = new ArrayList<>();
        for (int d = 0; d < FOLDERS.length; d++) {
            File[] list = dirs[d] == null ? null : dirs[d].listFiles();
            if (list == null) continue;
            Arrays.sort(list);
            for (File f : list) {
                if (!f.isFile() || f.getName().endsWith(".part")) continue;
                files.add(f);
                names.add(FOLDERS[d] + "/" + f.getName());
                total += f.length();
            }
        }
        ZipOutputStream zip = new ZipOutputStream(new BufferedOutputStream(to, 1 << 16));
        zip.setLevel(Deflater.BEST_COMPRESSION);
        zip.setComment("Pocket Reader library");
        zip.putNextEntry(new ZipEntry(MANIFEST));
        zip.write(libraryJson.getBytes(StandardCharsets.UTF_8));
        zip.closeEntry();
        byte[] buf = new byte[1 << 16];
        for (int i = 0; i < files.size(); i++) {
            File f = files.get(i);
            ZipEntry e = new ZipEntry(names.get(i));
            e.setTime(f.lastModified());
            zip.putNextEntry(e);
            try (InputStream in = new FileInputStream(f)) {
                int r;
                long last = 0;
                while ((r = in.read(buf)) > 0) {
                    zip.write(buf, 0, r);
                    done += r;
                    if (progress != null && done - last > (1 << 20)) { last = done; progress.at(total > 0 ? done / (double) total : 1, f.getName()); }
                }
            }
            zip.closeEntry();
            if (progress != null) progress.at(total > 0 ? done / (double) total : 1, f.getName());
        }
        zip.finish();
        zip.flush();
        return files.size();
    }

    /**
     * Reads a backup back: the files go into their folders and the shelf's JSON is returned for
     * the page to add to the shelf. Nothing already here is replaced (a friend's backup only adds):
     * a file with a name already taken is left out. `added` (if given) counts the files put in per
     * folder: books, covers, voices. `size` is the zip's size if known (for the progress), or -1.
     */
    static String read(InputStream from, File[] dirs, long size, Progress progress) throws IOException {
        return read(from, dirs, size, progress, null);
    }

    static String read(InputStream from, File[] dirs, long size, Progress progress, int[] added) throws IOException {
        CountingStream counted = new CountingStream(from);
        ZipInputStream zip = new ZipInputStream(counted);
        String manifest = null;
        byte[] buf = new byte[1 << 16];
        ZipEntry e;
        while ((e = zip.getNextEntry()) != null) {
            String name = e.getName().replace('\\', '/');
            if (e.isDirectory()) continue;
            if (name.equals(MANIFEST) || name.endsWith("/" + MANIFEST)) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                int r;
                while ((r = zip.read(buf)) > 0) {
                    out.write(buf, 0, r);
                    if (out.size() > (200 << 20)) throw new IOException("The library list in this backup is too big.");
                }
                manifest = out.toString("UTF-8");
                continue;
            }
            if (manifest == null) {
                throw new IOException("This isn't a Pocket Reader library backup.");
            }
            // only plain names inside the three known folders: nothing can be written anywhere else
            int slash = name.lastIndexOf('/');
            if (slash < 0) continue;
            String folder = name.substring(0, slash);
            if (folder.contains("/")) folder = folder.substring(folder.lastIndexOf('/') + 1);
            String file = name.substring(slash + 1);
            int d = Arrays.asList(FOLDERS).indexOf(folder);
            if (d < 0 || dirs[d] == null || file.isEmpty() || file.startsWith(".") || !file.matches("[A-Za-z0-9._ ()'+,-]+")) continue;
            dirs[d].mkdirs();
            File target = new File(dirs[d], file);
            if (target.exists()) continue;           // yours stays as it is
            File part = new File(dirs[d], file + ".part");
            try (OutputStream out = new FileOutputStream(part)) {
                int r;
                while ((r = zip.read(buf)) > 0) out.write(buf, 0, r);
            } catch (IOException x) {
                part.delete();
                throw x;
            }
            if (!part.renameTo(target)) { part.delete(); throw new IOException("Could not put back " + file + "."); }
            if (added != null) added[d]++;
            if (progress != null) progress.at(size > 0 ? Math.min(1, counted.count / (double) size) : -1, file);
        }
        if (manifest == null) throw new IOException("This isn't a Pocket Reader library backup.");
        return manifest;
    }

    private static final class CountingStream extends java.io.FilterInputStream {
        long count;
        CountingStream(InputStream in) { super(in); }
        @Override public int read() throws IOException { int r = super.read(); if (r >= 0) count++; return r; }
        @Override public int read(byte[] b, int off, int len) throws IOException { int r = super.read(b, off, len); if (r > 0) count += r; return r; }
        @Override public long skip(long n) throws IOException { long r = super.skip(n); count += r; return r; }
    }
}
