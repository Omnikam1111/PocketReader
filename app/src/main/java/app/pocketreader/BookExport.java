package app.pocketreader;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.ColorMatrix;
import android.graphics.ColorMatrixColorFilter;
import android.graphics.Paint;
import android.graphics.Rect;
import android.media.Image;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.net.Uri;
import android.provider.MediaStore;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;

/**
 * Audiobooks and YouTube videos of a book, made on the phone.
 *
 * The page makes the speech (Pocket TTS) and hands it over chapter by chapter as 16-bit PCM; each
 * chapter is encoded to AAC in its own file as it comes (files/export/<book>/ch<N>.m4a), so a long
 * book can stop and carry on later. Then the chapters are joined into one .m4a in Music/Pocket Reader,
 * and a video can be made from it and a picture (H.264, 1920×1080, the picture held still), saved in
 * Movies/Pocket Reader, with YouTube chapter times in Download/Pocket Reader.
 */
final class BookExport {
    static final int RATE = 24000;
    private static final int AAC_BITRATE = 64000;
    private static final long TIMEOUT = 10000;

    interface Progress {
        void on(double fraction);
    }

    private final Context context;
    // the chapter being written
    private MediaCodec enc;
    private MediaMuxer mux;
    private int track = -1;
    private long samples;
    private File part;
    private File done;

    BookExport(Context context) {
        this.context = context;
    }

    static File dir(Context c, String bookId) {
        return new File(new File(c.getFilesDir(), "export"), bookId);
    }

    /** The chapters already made: {"done": [0, 1, 2], "image": true}. */
    static JSONObject status(Context c, String bookId) throws JSONException {
        JSONArray done = new JSONArray();
        File d = dir(c, bookId);
        File[] files = d.listFiles();
        if (files != null) {
            for (File f : files) {
                String n = f.getName();
                if (n.startsWith("ch") && n.endsWith(".m4a")) {
                    try {
                        done.put(Integer.parseInt(n.substring(2, n.length() - 4)));
                    } catch (NumberFormatException ignored) { }
                }
            }
        }
        JSONObject o = new JSONObject();
        o.put("done", done);
        o.put("image", new File(d, "picture.jpg").isFile());
        return o;
    }

    static void clear(Context c, String bookId) {
        File[] files = dir(c, bookId).listFiles();
        if (files != null) for (File f : files) f.delete();
        dir(c, bookId).delete();
    }

    // ---- one chapter --------------------------------------------------------------------------

    synchronized void startChapter(String bookId, int chapter) throws IOException {
        abortChapter();
        File d = dir(context, bookId);
        d.mkdirs();
        done = new File(d, "ch" + chapter + ".m4a");
        part = new File(d, "ch" + chapter + ".part");
        part.delete();
        MediaFormat f = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, RATE, 1);
        f.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
        f.setInteger(MediaFormat.KEY_BIT_RATE, AAC_BITRATE);
        f.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 1 << 16);
        enc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
        enc.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        enc.start();
        mux = new MediaMuxer(part.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
        track = -1;
        samples = 0;
    }

    /** 16-bit little-endian mono PCM at 24 kHz. */
    synchronized void write(byte[] pcm) {
        if (enc == null) throw new IllegalStateException("No chapter is being written.");
        int off = 0;
        while (off < pcm.length) {
            int in = enc.dequeueInputBuffer(TIMEOUT);
            if (in >= 0) {
                ByteBuffer b = enc.getInputBuffer(in);
                b.clear();
                int n = Math.min(b.remaining(), pcm.length - off);
                n -= n % 2;
                b.put(pcm, off, n);
                enc.queueInputBuffer(in, 0, n, samples * 1000000L / RATE, 0);
                samples += n / 2;
                off += n;
            }
            drainAudio(false);
        }
    }

    synchronized void endChapter() throws IOException {
        if (enc == null) return;
        int in;
        while ((in = enc.dequeueInputBuffer(TIMEOUT)) < 0) drainAudio(false);
        enc.queueInputBuffer(in, 0, 0, samples * 1000000L / RATE, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
        drainAudio(true);
        enc.stop();
        enc.release();
        enc = null;
        if (track >= 0) mux.stop();
        mux.release();
        mux = null;
        if (!part.renameTo(done)) throw new IOException("Could not keep the chapter.");
    }

    synchronized void abortChapter() {
        try {
            if (enc != null) { enc.stop(); enc.release(); }
        } catch (RuntimeException ignored) { }
        try {
            if (mux != null) mux.release();
        } catch (RuntimeException ignored) { }
        enc = null;
        mux = null;
        if (part != null) part.delete();
    }

    private void drainAudio(boolean toEnd) {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        while (true) {
            int out = enc.dequeueOutputBuffer(info, toEnd ? TIMEOUT : 0);
            if (out == MediaCodec.INFO_TRY_AGAIN_LATER) {
                if (!toEnd) return;
                continue;
            }
            if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                track = mux.addTrack(enc.getOutputFormat());
                mux.start();
                continue;
            }
            if (out < 0) continue;
            ByteBuffer b = enc.getOutputBuffer(out);
            if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) info.size = 0;
            if (info.size > 0 && track >= 0) {
                b.position(info.offset);
                b.limit(info.offset + info.size);
                mux.writeSampleData(track, b, info);
            }
            enc.releaseOutputBuffer(out, false);
            if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) return;
        }
    }

    // ---- the whole book --------------------------------------------------------------------------

    /**
     * Joins the chapters into files/export/<book>/book.m4a, copies it to Music/Pocket Reader and
     * writes the chapter times. Returns {"name", "seconds", "chapters": "0:00 Title\n..."}.
     */
    JSONObject assemble(String bookId, String title, JSONArray chapterTitles, Progress progress) throws IOException, JSONException {
        File d = dir(context, bookId);
        File book = new File(d, "book.m4a");
        File tmp = new File(d, "book.part");
        tmp.delete();
        MediaMuxer m = new MediaMuxer(tmp.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
        int t = -1;
        long offset = 0;
        StringBuilder times = new StringBuilder();
        ByteBuffer buf = ByteBuffer.allocate(1 << 16);
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        int n = chapterTitles.length();
        try {
            for (int i = 0; i < n; i++) {
                File f = new File(d, "ch" + i + ".m4a");
                if (!f.isFile()) continue;
                MediaExtractor x = new MediaExtractor();
                x.setDataSource(f.getAbsolutePath());
                x.selectTrack(0);
                if (t < 0) {
                    t = m.addTrack(x.getTrackFormat(0));
                    m.start();
                }
                times.append(clock(offset / 1000000L)).append(' ').append(chapterTitles.optString(i, "Chapter " + (i + 1))).append('\n');
                long last = 0;
                while (true) {
                    int size = x.readSampleData(buf, 0);
                    if (size < 0) break;
                    last = x.getSampleTime();
                    info.set(0, size, offset + last, x.getSampleFlags() & MediaCodec.BUFFER_FLAG_KEY_FRAME);
                    m.writeSampleData(t, buf, info);
                    x.advance();
                }
                x.release();
                offset += last + 1024L * 1000000L / RATE;
                if (progress != null) progress.on((i + 1) / (double) n);
            }
            if (t < 0) throw new IOException("No chapters have been made yet.");
            m.stop();
        } finally {
            m.release();
        }
        book.delete();
        if (!tmp.renameTo(book)) throw new IOException("Could not keep the audiobook.");
        String name = safeName(title);
        save(book, name + ".m4a", "audio/mp4", MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), "Music/Pocket Reader");
        saveText(name + " - chapters.txt", title + "\n\n" + times);
        JSONObject o = new JSONObject();
        o.put("name", "Music/Pocket Reader/" + name + ".m4a");
        o.put("seconds", offset / 1000000.0);
        o.put("chapters", times.toString());
        return o;
    }

    // ---- the video ----------------------------------------------------------------------------

    /** Keeps the picture for the video (made 1920×1080 now: the whole picture on a blurred copy of itself). */
    void keepPicture(String bookId, InputStream in) throws IOException {
        byte[] bytes = readAll(in);
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, o);
        if (o.outWidth <= 0) throw new IOException("That isn't a picture.");
        int sample = 1;
        while (Math.max(o.outWidth, o.outHeight) / (sample * 2) >= 2200) sample *= 2;
        BitmapFactory.Options o2 = new BitmapFactory.Options();
        o2.inSampleSize = sample;
        Bitmap src = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, o2);
        if (src == null) throw new IOException("That picture could not be read.");
        Bitmap frame = Bitmap.createBitmap(1920, 1080, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(frame);
        // behind: the picture filling the frame, blurred (shrunk right down and stretched back) and darker
        float cover = Math.max(1920f / src.getWidth(), 1080f / src.getHeight());
        Bitmap small = Bitmap.createScaledBitmap(src, Math.max(1, Math.round(src.getWidth() * cover / 40)), Math.max(1, Math.round(src.getHeight() * cover / 40)), true);
        Paint dim = new Paint(Paint.FILTER_BITMAP_FLAG);
        ColorMatrix cm = new ColorMatrix();
        cm.setScale(0.5f, 0.5f, 0.5f, 1f);
        dim.setColorFilter(new ColorMatrixColorFilter(cm));
        int bw = Math.round(src.getWidth() * cover), bh = Math.round(src.getHeight() * cover);
        c.drawBitmap(small, null, new Rect((1920 - bw) / 2, (1080 - bh) / 2, (1920 + bw) / 2, (1080 + bh) / 2), dim);
        small.recycle();
        // in front: the whole picture
        float fit = Math.min(1920f / src.getWidth(), 1080f / src.getHeight());
        int w = Math.round(src.getWidth() * fit), h = Math.round(src.getHeight() * fit);
        c.drawBitmap(src, null, new Rect((1920 - w) / 2, (1080 - h) / 2, (1920 + w) / 2, (1080 + h) / 2), new Paint(Paint.FILTER_BITMAP_FLAG));
        src.recycle();
        File d = dir(context, bookId);
        d.mkdirs();
        try (OutputStream os = new java.io.FileOutputStream(new File(d, "picture.jpg"))) {
            frame.compress(Bitmap.CompressFormat.JPEG, 92, os);
        }
        frame.recycle();
    }

    /**
     * Makes the video from book.m4a and picture.jpg: the picture once a second (it never changes,
     * so this is small and quick), the audiobook's sound copied as it is. Saved to Movies/Pocket Reader.
     */
    String makeVideo(String bookId, String title, Progress progress) throws IOException {
        File d = dir(context, bookId);
        File audio = new File(d, "book.m4a");
        File pic = new File(d, "picture.jpg");
        if (!audio.isFile()) throw new IOException("Make the audiobook first.");
        if (!pic.isFile()) throw new IOException("Choose a picture first.");
        final int W = 1920, H = 1080;
        Bitmap still = BitmapFactory.decodeFile(pic.getAbsolutePath());
        if (still == null) throw new IOException("The picture could not be read.");
        byte[][] yuv = toYuv420(still, W, H);
        still.recycle();

        MediaExtractor ax = new MediaExtractor();
        ax.setDataSource(audio.getAbsolutePath());
        ax.selectTrack(0);
        MediaFormat af = ax.getTrackFormat(0);
        long durationUs = af.containsKey(MediaFormat.KEY_DURATION) ? af.getLong(MediaFormat.KEY_DURATION) : 0;
        if (durationUs <= 0) throw new IOException("The audiobook has no length.");

        MediaFormat vf = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, W, H);
        vf.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible);
        vf.setInteger(MediaFormat.KEY_BIT_RATE, 2_000_000);
        vf.setInteger(MediaFormat.KEY_FRAME_RATE, 30);
        vf.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2);
        MediaCodec venc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        venc.configure(vf, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        venc.start();

        File tmp = new File(d, "video.part");
        tmp.delete();
        MediaMuxer m = new MediaMuxer(tmp.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
        int aTrack = m.addTrack(af);
        int vTrack = -1;
        boolean started = false;
        ByteBuffer abuf = ByteBuffer.allocate(1 << 16);
        MediaCodec.BufferInfo ainfo = new MediaCodec.BufferInfo();
        MediaCodec.BufferInfo vinfo = new MediaCodec.BufferInfo();
        long frames = durationUs / 1000000L + 1;
        long frame = 0;
        boolean inputDone = false, outputDone = false, audioDone = false;
        try {
            while (!outputDone) {
                if (!inputDone) {
                    int in = venc.dequeueInputBuffer(TIMEOUT);
                    if (in >= 0) {
                        long pts = frame * 1000000L;
                        if (frame >= frames) {
                            venc.queueInputBuffer(in, 0, 0, pts, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            inputDone = true;
                        } else {
                            Image img = venc.getInputImage(in);
                            fill(img, yuv, W, H);
                            venc.queueInputBuffer(in, 0, W * H * 3 / 2, pts, 0);
                            frame++;
                            if (progress != null && frame % 30 == 0) progress.on(frame / (double) frames);
                        }
                    }
                }
                int out = venc.dequeueOutputBuffer(vinfo, inputDone ? TIMEOUT : 0);
                if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    vTrack = m.addTrack(venc.getOutputFormat());
                    m.start();
                    started = true;
                } else if (out >= 0) {
                    ByteBuffer b = venc.getOutputBuffer(out);
                    if ((vinfo.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) vinfo.size = 0;
                    if (vinfo.size > 0 && started) {
                        b.position(vinfo.offset);
                        b.limit(vinfo.offset + vinfo.size);
                        m.writeSampleData(vTrack, b, vinfo);
                        // the sound up to this picture's time, so the two stay interleaved
                        while (!audioDone && ax.getSampleTime() <= vinfo.presentationTimeUs) {
                            int size = ax.readSampleData(abuf, 0);
                            if (size < 0) { audioDone = true; break; }
                            ainfo.set(0, size, ax.getSampleTime(), ax.getSampleFlags() & MediaCodec.BUFFER_FLAG_KEY_FRAME);
                            m.writeSampleData(aTrack, abuf, ainfo);
                            ax.advance();
                        }
                    }
                    venc.releaseOutputBuffer(out, false);
                    if ((vinfo.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) outputDone = true;
                }
            }
            while (started && !audioDone) {
                int size = ax.readSampleData(abuf, 0);
                if (size < 0) break;
                ainfo.set(0, size, ax.getSampleTime(), ax.getSampleFlags() & MediaCodec.BUFFER_FLAG_KEY_FRAME);
                m.writeSampleData(aTrack, abuf, ainfo);
                ax.advance();
            }
            if (started) m.stop();
        } finally {
            try { venc.stop(); } catch (RuntimeException ignored) { }
            venc.release();
            ax.release();
            m.release();
        }
        if (!started) throw new IOException("The video encoder did not start.");
        String name = safeName(title) + ".mp4";
        save(tmp, name, "video/mp4", MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), "Movies/Pocket Reader");
        tmp.delete();
        return "Movies/Pocket Reader/" + name;
    }

    /** RGB to the encoder's YUV 4:2:0 (BT.601, limited range), once. */
    private static byte[][] toYuv420(Bitmap bmp, int w, int h) {
        int[] px = new int[w * h];
        Bitmap s = bmp.getWidth() == w && bmp.getHeight() == h ? bmp : Bitmap.createScaledBitmap(bmp, w, h, true);
        s.getPixels(px, 0, w, 0, 0, w, h);
        byte[] y = new byte[w * h], u = new byte[w * h / 4], v = new byte[w * h / 4];
        for (int j = 0; j < h; j++) {
            for (int i = 0; i < w; i++) {
                int c = px[j * w + i];
                int r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255;
                y[j * w + i] = (byte) Math.max(16, Math.min(235, ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16));
                if ((j & 1) == 0 && (i & 1) == 0) {
                    int k = (j / 2) * (w / 2) + i / 2;
                    u[k] = (byte) Math.max(16, Math.min(240, ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128));
                    v[k] = (byte) Math.max(16, Math.min(240, ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128));
                }
            }
        }
        return new byte[][] {y, u, v};
    }

    /** Copies the frame into the encoder's own picture, whatever its row and pixel layout. */
    private static void fill(Image img, byte[][] yuv, int w, int h) {
        Image.Plane[] planes = img.getPlanes();
        for (int p = 0; p < 3; p++) {
            ByteBuffer buf = planes[p].getBuffer();
            int rowStride = planes[p].getRowStride(), pixStride = planes[p].getPixelStride();
            int pw = p == 0 ? w : w / 2, ph = p == 0 ? h : h / 2;
            byte[] src = yuv[p];
            if (pixStride == 1 && rowStride == pw) {
                buf.position(0);
                buf.put(src, 0, pw * ph);
                continue;
            }
            for (int row = 0; row < ph; row++) {
                int base = row * rowStride;
                if (pixStride == 1) {
                    buf.position(base);
                    buf.put(src, row * pw, pw);
                } else {
                    for (int col = 0; col < pw; col++) {
                        int at = base + col * pixStride;
                        if (at < buf.limit()) buf.put(at, src[row * pw + col]);
                    }
                }
            }
        }
    }

    // ---- saving to the phone's shared folders --------------------------------------------------

    private void save(File file, String name, String mime, Uri collection, String folder) throws IOException {
        ContentResolver cr = context.getContentResolver();
        ContentValues v = new ContentValues();
        v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        v.put(MediaStore.MediaColumns.RELATIVE_PATH, folder);
        v.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri uri = cr.insert(collection, v);
        if (uri == null) throw new IOException("Could not save to " + folder + ".");
        try (InputStream in = new FileInputStream(file); OutputStream out = cr.openOutputStream(uri)) {
            if (out == null) throw new IOException("Could not save to " + folder + ".");
            byte[] b = new byte[1 << 16];
            int r;
            while ((r = in.read(b)) > 0) out.write(b, 0, r);
        } catch (IOException e) {
            cr.delete(uri, null, null);
            throw e;
        }
        v.clear();
        v.put(MediaStore.MediaColumns.IS_PENDING, 0);
        cr.update(uri, v, null, null);
    }

    private void saveText(String name, String text) {
        try {
            ContentResolver cr = context.getContentResolver();
            ContentValues v = new ContentValues();
            v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            v.put(MediaStore.MediaColumns.MIME_TYPE, "text/plain");
            v.put(MediaStore.MediaColumns.RELATIVE_PATH, "Download/Pocket Reader");
            Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (uri == null) return;
            try (OutputStream out = cr.openOutputStream(uri)) {
                if (out != null) out.write(text.getBytes("UTF-8"));
            }
        } catch (Exception ignored) { }
    }

    private static String clock(long s) {
        long h = s / 3600, m = (s / 60) % 60, sec = s % 60;
        return h > 0 ? String.format(java.util.Locale.ROOT, "%d:%02d:%02d", h, m, sec) : String.format(java.util.Locale.ROOT, "%d:%02d", m, sec);
    }

    private static String safeName(String title) {
        String s = title == null ? "" : title.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", " ").replaceAll("\\s+", " ").trim();
        if (s.length() > 80) s = s.substring(0, 80).trim();
        return s.isEmpty() ? "Audiobook" : s;
    }

    private static byte[] readAll(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] b = new byte[1 << 16];
        int r;
        while ((r = in.read(b)) > 0) out.write(b, 0, r);
        return out.toByteArray();
    }
}
