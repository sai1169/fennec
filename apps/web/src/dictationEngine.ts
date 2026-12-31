import { TranscriptionRouter, type LiveDictation } from "@voicelog/core";
import { loadProviderKeys, loadUserPreferences } from "./adapters/settingsStore";

/**
 * Voice typing for the phone's floating button. It runs in a hidden page of the same app, so it uses
 * the same keys, dictionary and settings, and writes exactly like voice typing on the Mac.
 * The microphone, the button and typing into other apps are native (VoiceTypingService.java).
 */

/** Given to this page by the phone. `id` tells one dictation from the next. */
interface Phone {
  ready(): void;
  preview(id: number, text: string): void;
  done(id: number, json: string): void;
  failed(id: number, message: string): void;
}

declare global {
  interface Window {
    FennecPhone?: Phone;
    fennec?: typeof engine;
  }
}

let current: { id: number; live: LiveDictation } | null = null;

const engine = {
  start(id: number): void {
    current?.live.cancel();
    // Read every time, so a key or word added in the app counts at once
    const router = new TranscriptionRouter({ keys: loadProviderKeys(), preferences: loadUserPreferences() });
    current = { id, live: router.startLiveDictation((text) => window.FennecPhone?.preview(id, text)) };
  },

  /** 100 ms of 16 kHz sound. */
  push(id: number, pcmBase64: string): void {
    if (current?.id === id) current.live.push(pcmBase64);
  },

  async finish(id: number, wavBase64: string, heardSpeech: boolean, activeApp: string): Promise<void> {
    const dictation = current;
    if (dictation?.id !== id) return;
    current = null;
    try {
      const result = await dictation.live.finish({
        audioBytes: Uint8Array.from(atob(wavBase64), (c) => c.charCodeAt(0)),
        mimeType: "audio/wav",
        heardSpeech,
        activeApp: activeApp || undefined,
      });
      window.FennecPhone?.done(
        id,
        JSON.stringify({
          text: result.isSilence ? "" : result.text.trim(),
          provider: result.provider,
          scriptMode: result.scriptMode,
          polishedByGroq: result.timing?.polishProvider === "groq_llm",
        })
      );
    } catch (err) {
      window.FennecPhone?.failed(id, err instanceof Error ? err.message : String(err));
    }
  },

  cancel(id: number): void {
    if (current?.id !== id) return;
    current.live.cancel();
    current = null;
  },
};

window.fennec = engine;
window.FennecPhone?.ready();
