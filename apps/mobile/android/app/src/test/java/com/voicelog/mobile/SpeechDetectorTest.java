package com.voicelog.mobile;

import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class SpeechDetectorTest {
    /** Share of frames reported as speech for syllable-like sound: 160 ms loud, 80 ms quiet. */
    private static double keptShare(SpeechDetector d, double speechRms, double roomRms, int frames) {
        int kept = 0;
        for (int i = 0; i < frames; i++) {
            if (d.isSpeech(i % 12 < 8 ? speechRms : roomRms)) kept++;
        }
        return (double) kept / frames;
    }

    @Test
    public void hearsQuietVoicesFromTheFirstSecondOn() {
        SpeechDetector d = new SpeechDetector();
        for (int i = 0; i < 25; i++) d.isSpeech(20);
        assertTrue(keptShare(d, 70, 20, 50) > 0.9);
        // Ten minutes of the same voice must not teach it that the voice is background noise
        assertTrue(keptShare(d, 70, 20, 30_000) > 0.95);
    }

    @Test
    public void ignoresSteadyNoiseAndAdaptsWhenTheRoomGetsLouder() {
        SpeechDetector d = new SpeechDetector();
        for (int i = 0; i < 500; i++) assertTrue(!d.isSpeech(40 + i % 5));
        for (int i = 0; i < 600; i++) d.isSpeech(200); // a fan switches on
        assertTrue(!d.isSpeech(200));
    }
}
