package com.voicelog.mobile;

import android.annotation.SuppressLint;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Handler;
import android.os.Looper;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/** Records one dictation: 16 kHz, one channel, handed over every 100 ms while it is being spoken. */
final class DictationMic {
    interface Listener {
        /** On the main thread. `level` is 0 to 1. */
        void onSound(byte[] pcm, float level);
    }

    static final int RATE = 16000;
    private static final int FRAME = RATE / 50;
    private static final int FRAMES_PER_PIECE = 5;
    /** 160 ms of speech. Less is a click or a breath. */
    private static final int MIN_SPEECH_FRAMES = 8;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Listener listener;
    private final ByteArrayOutputStream all = new ByteArrayOutputStream();
    private final SpeechDetector detector = new SpeechDetector();
    private AudioRecord record;
    private Thread thread;
    private volatile boolean running;
    private volatile int speechFrames;
    private volatile boolean heardAnything;

    DictationMic(Listener listener) {
        this.listener = listener;
    }

    /** Throws if the microphone cannot be opened. The permission is checked by the caller. */
    @SuppressLint("MissingPermission")
    void start() {
        int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord r = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT, Math.max(min, RATE));
        if (r.getState() != AudioRecord.STATE_INITIALIZED) {
            r.release();
            throw new IllegalStateException("The microphone is not available right now.");
        }
        r.startRecording();
        if (r.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
            r.release();
            throw new IllegalStateException("The microphone is being used by another app.");
        }
        record = r;
        running = true;
        thread = new Thread(this::listen, "fennec-dictation");
        thread.start();
    }

    private void listen() {
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO);
        byte[] piece = new byte[FRAME * FRAMES_PER_PIECE * 2];
        while (running) {
            int got = 0;
            while (got < piece.length) {
                int n = record.read(piece, got, piece.length - got);
                if (n <= 0) {
                    running = false;
                    break;
                }
                got += n;
            }
            if (got == 0) break;
            byte[] pcm = java.util.Arrays.copyOf(piece, got);
            float level = measure(pcm);
            synchronized (all) {
                all.write(pcm, 0, pcm.length);
            }
            main.post(() -> listener.onSound(pcm, level));
        }
    }

    private float measure(byte[] pcm) {
        java.nio.ShortBuffer samples = ByteBuffer.wrap(pcm).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer();
        double loudest = 0;
        for (int from = 0; from + FRAME <= samples.limit(); from += FRAME) {
            double sum = 0;
            for (int i = from; i < from + FRAME; i++) sum += (double) samples.get(i) * samples.get(i);
            double rms = Math.sqrt(sum / FRAME);
            if (rms > 0) heardAnything = true;
            if (detector.isSpeech(rms)) speechFrames++;
            loudest = Math.max(loudest, rms);
        }
        return (float) Math.min(1, Math.sqrt(loudest / 6000));
    }

    /** Stops after the piece being recorded, so the last word is not cut off. */
    void stop() {
        running = false;
        try {
            if (thread != null) thread.join(400);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        if (record != null) {
            try {
                record.stop();
            } catch (IllegalStateException ignored) {
                // Already stopped
            }
            record.release();
            record = null;
        }
    }

    boolean heardSpeech() {
        return speechFrames >= MIN_SPEECH_FRAMES;
    }

    /** Android delivers pure silence instead of an error when it withholds the microphone. */
    boolean wasBlocked() {
        return !heardAnything;
    }

    byte[] wav() {
        synchronized (all) {
            return toWav(all.toByteArray());
        }
    }

    static byte[] toWav(byte[] pcm) {
        ByteBuffer b = ByteBuffer.allocate(44 + pcm.length).order(ByteOrder.LITTLE_ENDIAN);
        b.put("RIFF".getBytes()).putInt(36 + pcm.length).put("WAVEfmt ".getBytes()).putInt(16);
        b.putShort((short) 1).putShort((short) 1).putInt(RATE).putInt(RATE * 2).putShort((short) 2).putShort((short) 16);
        b.put("data".getBytes()).putInt(pcm.length).put(pcm);
        return b.array();
    }
}
