package com.voicelog.mobile;

/**
 * Decides, for each 20 ms of sound, whether someone is speaking.
 *
 * The room's background level is the quietest moment of the last few seconds. People pause between
 * words, so this stays at the true background even while someone far from the phone is talking.
 */
final class SpeechDetector {
    private static final int SMOOTH_FRAMES = 3; // 60 ms, shorter than the gaps between words
    private static final int WINDOW_FRAMES = 50; // 1 s
    private static final int WINDOWS = 10;
    /** Quieter than this is microphone hiss, whatever the room is like. */
    private static final double QUIETEST_SPEECH_RMS = 24.0;
    private static final double START_RATIO = 2.4;
    /** Lower than the start ratio, so soft word endings are kept. */
    private static final double KEEP_RATIO = 1.7;
    private static final int HOLD_FRAMES = 10; // 200 ms

    private final double[] recent = new double[SMOOTH_FRAMES];
    private int recentCount = 0;
    private final double[] windowMin = new double[WINDOWS];
    private int windowsFilled = 0;
    private int windowIndex = 0;
    private int framesInWindow = 0;
    private double currentMin = Double.MAX_VALUE;
    private int hold = 0;

    boolean isSpeech(double frameRms) {
        recent[recentCount++ % SMOOTH_FRAMES] = frameRms;
        double smooth = 0;
        int n = Math.min(recentCount, SMOOTH_FRAMES);
        for (int i = 0; i < n; i++) smooth += recent[i];
        smooth /= n;

        currentMin = Math.min(currentMin, smooth);
        if (++framesInWindow >= WINDOW_FRAMES) {
            windowMin[windowIndex] = currentMin;
            windowIndex = (windowIndex + 1) % WINDOWS;
            windowsFilled = Math.min(WINDOWS, windowsFilled + 1);
            framesInWindow = 0;
            currentMin = Double.MAX_VALUE;
        }

        double background = background();
        if (frameRms >= Math.max(QUIETEST_SPEECH_RMS, background * START_RATIO)) {
            hold = HOLD_FRAMES;
            return true;
        }
        if (hold > 0) {
            if (frameRms < Math.max(QUIETEST_SPEECH_RMS * 0.7, background * KEEP_RATIO)) hold--;
            return true;
        }
        return false;
    }

    double background() {
        double min = currentMin;
        for (int i = 0; i < windowsFilled; i++) min = Math.min(min, windowMin[i]);
        return min == Double.MAX_VALUE ? 0 : min;
    }
}
