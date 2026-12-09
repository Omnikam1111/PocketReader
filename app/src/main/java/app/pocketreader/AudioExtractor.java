package app.pocketreader;

import android.content.Context;
import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.net.Uri;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.channels.FileChannel;

/**
 * Decodes a video's sound to what Whisper wants: one channel, 16 kHz, 32-bit floats
 * (little endian), written to a file the page then reads.
 */
final class AudioExtractor {
    static final int TARGET_RATE = 16000;

    interface Progress {
        void at(double fraction);
    }

    private AudioExtractor() {}

    /** Returns how many samples were written; 0 means the file has no sound track. */
    static long extract(Context context, Uri source, File out, Progress progress) throws IOException {
        return extract(context, source, out, TARGET_RATE, 0, -1, null, progress);
    }

    /**
     * As above at any rate, and only `seconds` of sound from `startSec` on (all of it when
     * `seconds` is negative). A rate of 0 keeps the file's own rate, untouched, for the page to
     * resample properly (a voice to clone); the rate used goes into rateOut[0].
     */
    static long extract(Context context, Uri source, File out, int requestedRate, double startSec, double seconds,
                        int[] rateOut, Progress progress) throws IOException {
        MediaExtractor extractor = new MediaExtractor();
        MediaCodec decoder = null;
        FileOutputStream stream = null;
        try {
            extractor.setDataSource(context, source, null);
            int track = -1;
            MediaFormat format = null;
            for (int i = 0; i < extractor.getTrackCount(); i++) {
                MediaFormat f = extractor.getTrackFormat(i);
                String mime = f.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) {
                    track = i;
                    format = f;
                    break;
                }
            }
            stream = new FileOutputStream(out);
            if (track < 0) return 0;
            extractor.selectTrack(track);
            long durationUs = format.containsKey(MediaFormat.KEY_DURATION) ? format.getLong(MediaFormat.KEY_DURATION) : 0;
            long startUs = (long) (Math.max(0, startSec) * 1e6);
            if (startUs > 0) extractor.seekTo(startUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);

            decoder = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME));
            decoder.configure(format, null, null, 0);
            decoder.start();

            int rate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
            int channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            boolean floats = false;
            final int targetRate = requestedRate > 0 ? requestedRate : rate;
            if (rateOut != null) rateOut[0] = targetRate;
            Resampler resampler = new Resampler(rate, targetRate, stream.getChannel(),
                    Math.round(Math.max(0, startSec) * targetRate), seconds < 0 ? -1 : Math.round(seconds * targetRate));

            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean inputDone = false;
            boolean outputDone = false;
            boolean started = false;
            int lastPercent = -1;
            while (!outputDone && !resampler.full()) {
                if (!inputDone) {
                    int in = decoder.dequeueInputBuffer(10000);
                    if (in >= 0) {
                        ByteBuffer buffer = decoder.getInputBuffer(in);
                        int size = extractor.readSampleData(buffer, 0);
                        if (size < 0) {
                            decoder.queueInputBuffer(in, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            inputDone = true;
                        } else {
                            decoder.queueInputBuffer(in, 0, size, extractor.getSampleTime(), 0);
                            extractor.advance();
                        }
                    }
                }
                int o = decoder.dequeueOutputBuffer(info, 10000);
                if (o == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat real = decoder.getOutputFormat();
                    rate = real.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    channels = real.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                    floats = real.containsKey(MediaFormat.KEY_PCM_ENCODING)
                            && real.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT;
                    resampler.setSourceRate(rate);
                } else if (o >= 0) {
                    if (info.size > 0) {
                        if (!started) {
                            // A sound track that begins a little after the picture: keep that
                            // offset, so transcript times are times in the video.
                            started = true;
                            if (info.presentationTimeUs > 0) {
                                resampler.silence(info.presentationTimeUs * targetRate / 1000000L);
                            }
                        }
                        ByteBuffer pcm = decoder.getOutputBuffer(o);
                        pcm.position(info.offset);
                        pcm.limit(info.offset + info.size);
                        pcm.order(ByteOrder.nativeOrder());
                        resampler.feed(pcm, channels, floats);
                        long spanUs = seconds < 0 ? durationUs - startUs : (long) (seconds * 1e6);
                        if (spanUs > 0) {
                            int percent = (int) Math.max(0, Math.min(100, (info.presentationTimeUs - startUs) * 100 / spanUs));
                            if (percent != lastPercent) {
                                lastPercent = percent;
                                progress.at(percent / 100.0);
                            }
                        }
                    }
                    decoder.releaseOutputBuffer(o, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) outputDone = true;
                }
            }
            resampler.flush();
            return resampler.written;
        } finally {
            if (decoder != null) {
                try { decoder.stop(); } catch (RuntimeException ignored) { }
                decoder.release();
            }
            extractor.release();
            if (stream != null) stream.close();
        }
    }

    /**
     * Decodes the sound to 44.1 kHz stereo, 16-bit little-endian, interleaved: what the voice /
     * background separators work on. A mono track is copied to both channels. Returns the number
     * of frames written; 0 when there is no sound track.
     */
    static long extractStereo(Context context, Uri source, File out, Progress progress) throws IOException {
        MediaExtractor extractor = new MediaExtractor();
        MediaCodec decoder = null;
        try (FileOutputStream stream = new FileOutputStream(out)) {
            extractor.setDataSource(context, source, null);
            MediaFormat format = null;
            for (int i = 0; i < extractor.getTrackCount(); i++) {
                MediaFormat f = extractor.getTrackFormat(i);
                String mime = f.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) {
                    extractor.selectTrack(i);
                    format = f;
                    break;
                }
            }
            if (format == null) return 0;
            long durationUs = format.containsKey(MediaFormat.KEY_DURATION) ? format.getLong(MediaFormat.KEY_DURATION) : 0;
            decoder = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME));
            decoder.configure(format, null, null, 0);
            decoder.start();

            StereoResampler resampler = new StereoResampler(format.getInteger(MediaFormat.KEY_SAMPLE_RATE), stream.getChannel());
            int channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            boolean floats = false;
            boolean started = false;
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean inputDone = false, outputDone = false;
            int lastPercent = -1;
            while (!outputDone) {
                if (!inputDone) {
                    int in = decoder.dequeueInputBuffer(10000);
                    if (in >= 0) {
                        ByteBuffer buffer = decoder.getInputBuffer(in);
                        int size = extractor.readSampleData(buffer, 0);
                        if (size < 0) {
                            decoder.queueInputBuffer(in, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            inputDone = true;
                        } else {
                            decoder.queueInputBuffer(in, 0, size, extractor.getSampleTime(), 0);
                            extractor.advance();
                        }
                    }
                }
                int o = decoder.dequeueOutputBuffer(info, 10000);
                if (o == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat real = decoder.getOutputFormat();
                    resampler.setSourceRate(real.getInteger(MediaFormat.KEY_SAMPLE_RATE));
                    channels = real.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                    floats = real.containsKey(MediaFormat.KEY_PCM_ENCODING)
                            && real.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT;
                } else if (o >= 0) {
                    if (info.size > 0) {
                        if (!started) {
                            started = true;   // keep a late-starting sound track in step with the picture
                            if (info.presentationTimeUs > 0) resampler.silence(info.presentationTimeUs * 44100L / 1000000L);
                        }
                        ByteBuffer pcm = decoder.getOutputBuffer(o);
                        pcm.position(info.offset);
                        pcm.limit(info.offset + info.size);
                        pcm.order(ByteOrder.nativeOrder());
                        resampler.feed(pcm, channels, floats);
                        if (durationUs > 0) {
                            int percent = (int) Math.min(100, info.presentationTimeUs * 100 / durationUs);
                            if (percent != lastPercent) {
                                lastPercent = percent;
                                progress.at(percent / 100.0);
                            }
                        }
                    }
                    decoder.releaseOutputBuffer(o, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) outputDone = true;
                }
            }
            resampler.flush();
            return resampler.written;
        } finally {
            if (decoder != null) {
                try { decoder.stop(); } catch (RuntimeException ignored) { }
                decoder.release();
            }
            extractor.release();
        }
    }

    /** Takes any rate and channel count to 44.1 kHz stereo, by straight-line interpolation. */
    static final class StereoResampler {
        private final FileChannel out;
        private final ByteBuffer bytes = ByteBuffer.allocate(64 * 1024).order(ByteOrder.LITTLE_ENDIAN);
        private double step;               // source frames per output frame
        private double position;           // where the next output frame falls, past the previous source frame
        private float prevL, prevR;
        private boolean first = true;
        long written;

        StereoResampler(int sourceRate, FileChannel out) {
            this.out = out;
            setSourceRate(sourceRate);
        }

        void setSourceRate(int sourceRate) {
            step = sourceRate / 44100.0;
        }

        void silence(long frames) throws IOException {
            for (long i = 0; i < frames; i++) put(0, 0);
        }

        void feed(ByteBuffer pcm, int channels, boolean floats) throws IOException {
            int frame = channels * (floats ? 4 : 2);
            while (pcm.remaining() >= frame) {
                float l = floats ? pcm.getFloat() : pcm.getShort() / 32768f;
                float r = channels > 1 ? (floats ? pcm.getFloat() : pcm.getShort() / 32768f) : l;
                for (int c = 2; c < channels; c++) {      // anything past the first two channels is left out
                    if (floats) pcm.getFloat(); else pcm.getShort();
                }
                if (first) {
                    prevL = l;
                    prevR = r;
                    first = false;
                    continue;
                }
                // output frames between the previous source frame and this one
                while (position < 1) {
                    put(prevL + (l - prevL) * (float) position, prevR + (r - prevR) * (float) position);
                    position += step;
                }
                position -= 1;
                prevL = l;
                prevR = r;
            }
        }

        private void put(float l, float r) throws IOException {
            if (bytes.remaining() < 4) flush();
            bytes.putShort(toShort(l));
            bytes.putShort(toShort(r));
            written++;
        }

        private static short toShort(float v) {
            float c = Math.max(-1f, Math.min(1f, v));
            return (short) (c < 0 ? c * 32768 : c * 32767);
        }

        void flush() throws IOException {
            bytes.flip();
            while (bytes.hasRemaining()) out.write(bytes);
            bytes.clear();
        }
    }

    /** Mixes to mono and changes the sample rate, a block at a time. */
    private static final class Resampler {
        private final FileChannel out;
        private final ByteBuffer bytes = ByteBuffer.allocate(64 * 1024).order(ByteOrder.LITTLE_ENDIAN);
        private double step;      // source samples per output sample
        private double position;  // source samples since the last output sample
        private double sum;
        private int count;
        private float previous;
        private final int targetRate;
        private long skip;         // output samples still to drop (before the start)
        private final long limit;  // output samples to keep, or -1 for all
        long written;

        Resampler(int sourceRate, int targetRate, FileChannel out, long skip, long limit) {
            this.out = out;
            this.targetRate = targetRate;
            this.skip = skip;
            this.limit = limit;
            setSourceRate(sourceRate);
        }

        void setSourceRate(int sourceRate) {
            step = sourceRate / (double) targetRate;
        }

        boolean full() {
            return limit >= 0 && written >= limit;
        }

        void feed(ByteBuffer pcm, int channels, boolean floats) throws IOException {
            int frame = channels * (floats ? 4 : 2);
            while (pcm.remaining() >= frame) {
                float mono = 0;
                for (int c = 0; c < channels; c++) {
                    mono += floats ? pcm.getFloat() : pcm.getShort() / 32768f;
                }
                mono /= channels;
                if (step >= 1) {
                    // Going down in rate: average the source samples each output sample covers,
                    // which also removes what 16 kHz cannot carry.
                    sum += mono;
                    count++;
                    position += 1;
                    if (position >= step) {
                        put((float) (sum / count));
                        position -= step;
                        sum = 0;
                        count = 0;
                    }
                } else {
                    // Going up in rate: draw a straight line between neighbours.
                    while (position < 1) {
                        put((float) (previous + (mono - previous) * position));
                        position += step;
                    }
                    position -= 1;
                    previous = mono;
                }
            }
        }

        void silence(long samples) throws IOException {
            for (long i = 0; i < samples; i++) put(0f);
        }

        private void put(float value) throws IOException {
            if (skip > 0) {
                skip--;
                return;
            }
            if (full()) return;
            if (bytes.remaining() < 4) flush();
            bytes.putFloat(value);
            written++;
        }

        void flush() throws IOException {
            bytes.flip();
            while (bytes.hasRemaining()) out.write(bytes);
            bytes.clear();
        }
    }
}
