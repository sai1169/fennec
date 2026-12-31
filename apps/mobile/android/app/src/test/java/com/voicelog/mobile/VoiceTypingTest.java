package com.voicelog.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.text.InputType;
import org.junit.Test;

public class VoiceTypingTest {
    @Test
    public void addsTheSpaceAPersonWouldType() {
        assertEquals(" how are you", TextPlacer.spaced("Hello", "how are you"));
        assertEquals("how are you", TextPlacer.spaced("Hello ", "how are you"));
        assertEquals("Hello", TextPlacer.spaced("", "Hello"));
        assertEquals("Hello", TextPlacer.spaced("(", "Hello"));
        assertEquals(", ok", TextPlacer.spaced("Hello", ", ok"));
        assertEquals(" Fine", TextPlacer.spaced("done.", "Fine"));
    }

    @Test
    public void staysAwayFromPasswords() {
        assertTrue(TextPlacer.isSecretType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD));
        assertTrue(TextPlacer.isSecretType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD));
        assertTrue(TextPlacer.isSecretType(InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_VARIATION_PASSWORD));
        assertFalse(TextPlacer.isSecretType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_SHORT_MESSAGE));
        assertFalse(TextPlacer.isSecretType(InputType.TYPE_CLASS_NUMBER));
    }

    @Test
    public void keepsTheButtonOnScreenAndAboveTheKeyboard() {
        assertEquals(1500 - 100 - 30, VoiceBar.clampLift(1500, 30, 100, 20, 80));
        assertEquals(1500 - 100 - 20, VoiceBar.clampLift(1500, -400, 100, 20, 80));
        assertEquals(80, VoiceBar.clampLift(1500, 5000, 100, 20, 80));
    }

    @Test
    public void leavesTheTextBoxAndTheSendButtonFree() {
        // A chat: the box sits on the keyboard
        assertEquals(1290, VoiceBar.floorAbove(1430, 1290, 1400, 2340));
        // Four lines typed
        assertEquals(1130, VoiceBar.floorAbove(1430, 1130, 1400, 2340));
        // A note that fills the screen
        assertEquals(1430, VoiceBar.floorAbove(1430, 300, 1430, 2340));
        // A search box at the top
        assertEquals(1430, VoiceBar.floorAbove(1430, 150, 260, 2340));
        // A box hidden behind the keyboard
        assertEquals(1430, VoiceBar.floorAbove(1430, 1600, 1700, 2340));
    }

    @Test
    public void writesAProperWavHeader() {
        byte[] wav = DictationMic.toWav(new byte[320]);
        assertEquals(364, wav.length);
        assertEquals("RIFF", new String(wav, 0, 4));
        assertEquals("data", new String(wav, 36, 4));
        assertEquals(320 & 0xff, wav[40] & 0xff);
        assertEquals("text/javascript", DictationEngine.typeOf("/assets/x.js"));
    }
}
