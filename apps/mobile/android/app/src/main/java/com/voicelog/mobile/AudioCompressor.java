package com.voicelog.mobile;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import java.io.BufferedInputStream;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/** Turns a long recording into a compact .m4a, a little at a time so memory use stays small. */
final class AudioCompressor {
    private static final int WAV_HEADER_BYTES = 44;

    private AudioCompressor() {}

    /** Expects the 16-bit mono WAV files the app itself writes. */
    static void wavToM4a(File wav, File m4a, int bitRate) throws IOException {
        MediaCodec codec = null;
        MediaMuxer muxer = null;
        boolean muxing = false;
        try (DataInputStream in = new DataInputStream(new BufferedInputStream(new FileInputStream(wav), 1 << 16))) {
            byte[] header = new byte[WAV_HEADER_BYTES];
            in.readFully(header);
            int sampleRate = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN).getInt(24);

            MediaFormat format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, sampleRate, 1);
            format.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
            format.setInteger(MediaFormat.KEY_BIT_RATE, sampleRate >= 16_000 ? bitRate : bitRate / 2);
            format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16_384);
            codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            codec.start();
            muxer = new MediaMuxer(m4a.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);

            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            byte[] pcm = new byte[16_384];
            long samplesIn = 0;
            int track = -1;
            boolean inputDone = false;
            long lastProgressMs = System.currentTimeMillis();
            boolean outputDone = false;
            while (!outputDone) {
                boolean progressed = false;
                // Hand over as much sound as the encoder accepts, then collect everything it finished.
                // Waiting is only useful when neither side moved.
                for (int slot; !inputDone && (slot = codec.dequeueInputBuffer(0)) >= 0; ) {
                    ByteBuffer buf = codec.getInputBuffer(slot);
                    buf.clear();
                    int want = Math.min(pcm.length, buf.capacity()) & ~1;
                    int got = 0;
                    while (got < want) {
                        int n = in.read(pcm, got, want - got);
                        if (n < 0) break;
                        got += n;
                    }
                    got &= ~1;
                    buf.put(pcm, 0, got);
                    inputDone = got < want;
                    codec.queueInputBuffer(
                        slot, 0, got, samplesIn * 1_000_000L / sampleRate,
                        inputDone ? MediaCodec.BUFFER_FLAG_END_OF_STREAM : 0
                    );
                    samplesIn += got / 2;
                    progressed = true;
                }
                while (!outputDone) {
                    int out = codec.dequeueOutputBuffer(info, progressed ? 0 : 5_000);
                    if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        track = muxer.addTrack(codec.getOutputFormat());
                        muxer.start();
                        muxing = true;
                    } else if (out >= 0) {
                        ByteBuffer buf = codec.getOutputBuffer(out);
                        boolean config = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
                        if (!config && info.size > 0 && muxing) {
                            buf.position(info.offset);
                            buf.limit(info.offset + info.size);
                            muxer.writeSampleData(track, buf, info);
                        }
                        codec.releaseOutputBuffer(out, false);
                        outputDone = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                    } else {
                        break;
                    }
                    progressed = true;
                }
                if (progressed) lastProgressMs = System.currentTimeMillis();
                else if (System.currentTimeMillis() - lastProgressMs > 15_000) throw new IOException("Encoder stopped responding");
            }
            if (!muxing) throw new IOException("Encoder produced no audio");
            muxer.stop();
            muxing = false;
        } catch (IllegalStateException e) {
            throw new IOException("Could not compress the recording", e);
        } finally {
            if (codec != null) codec.release();
            if (muxer != null) {
                try {
                    muxer.release();
                } catch (IllegalStateException ignored) {
                }
            }
        }
    }
}
