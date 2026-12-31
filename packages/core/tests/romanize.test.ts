import { describe, expect, it, vi } from "vitest";
import {
  containsIndicScript,
  DEFAULT_PROVIDER_KEYS,
  DEFAULT_USER_PREFERENCES,
  deterministicRomanizeIndic as rom,
  ensureRomanizedLines,
  isAcousticEchoBleed,
  resetGeminiKeyPoolCooldowns,
  retimeWords,
  TranscriptionRouter,
  type TranscriptSegment,
} from "../src/index.js";

describe("built-in romanizer", () => {
  it.each([
    ["करना", "karna"], ["बोलना", "bolna"], ["समझना", "samajhna"], ["मतलब", "matlab"], ["सरकार", "sarkar"],
    ["हमारा", "hamara"], ["आपका", "aapka"], ["दूर", "door"], ["भाई", "bhai"], ["कंपनी", "company"], ["ज्ञान", "gyaan"],
    ["लड़का", "ladka"], ["बताया", "bataya"], ["अगर", "agar"], ["कई", "kayi"],
    ["मैं कल मीटिंग में नहीं आऊँगा।", "main kal meeting mein nahi aaunga."],
    ["అండి", "andi"], ["వచ్చింది", "vacchindi"], ["పని", "pani"], ["సమయం", "samayam"], ["మాట", "maata"],
    ["రేపు చేద్దాం", "repu cheddam"], ["కంపెనీ", "company"], ["रिलीज़", "release"], ["संबंध", "sambandh"],
  ])("%s -> %s", (src, want) => expect(rom(src)).toBe(want));

  it("leaves nothing outside Latin letters for any supported script", () => {
    const samples = ["আমি ভালো আছি", "ਮੈਂ ਠੀਕ ਹਾਂ", "હું સારો છું", "ମୁଁ ଭଲ ଅଛି", "நான் நலமாக இருக்கிறேன்",
      "ನಾನು ಚೆನ್ನಾಗಿದ್ದೇನೆ", "ഞാൻ സുഖമാണ്", "میں ٹھیک ہوں ۲۰۲۶", "कलమీటింగ్ at 5"];
    for (const s of samples) {
      expect(containsIndicScript(s), s).toBe(true);
      const out = rom(s);
      expect(out.length, s).toBeGreaterThan(3);
      expect(out, s).toMatch(/^[\x20-\x7e]+$/);
    }
  });
});

const groqReply = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });

describe("one romanization request per chunk", () => {
  it("batches lines, skips English, and repairs only what the model missed", async () => {
    const f = vi.fn(async () => groqReply("1| haan theek hai\n3| repu cheddam"));
    const out = await ensureRomanizedLines(["हाँ ठीक है", "Ship it", "करना", "రేపు చేద్దాం"], {
      groqApiKey: "gsk_x",
      fetchImpl: f as unknown as typeof fetch,
    });
    expect(f).toHaveBeenCalledTimes(1);
    expect(out).toEqual(["haan theek hai", "Ship it", "karna", "repu cheddam"]);
  });

  it("rejects a reply that was cut short or padded", async () => {
    const f = vi.fn(async () => groqReply("ok"));
    const out = await ensureRomanizedLines(["हम कल सुबह काम करते हैं"], {
      groqApiKey: "gsk_x",
      fetchImpl: f as unknown as typeof fetch,
    });
    expect(out[0]).toBe("hum kal subah kaam karte hain");
  });

  it("keeps word timings on romanized meeting turns", async () => {
    resetGeminiKeyPoolCooldowns();
    let chat = 0;
    const f = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("groq")) {
        chat += 1;
        return groqReply("1| haan theek hai\n2| kal karte hain");
      }
      const word = (text: string, s: number, speaker: string) => ({
        text, start_offset: `${s}s`, end_offset: `${s + 0.4}s`, speaker, type: "word_info",
      });
      return new Response(JSON.stringify({ steps: [{ content: [{ annotations: [
        word("हाँ", 1, "spk:0"), word("ठीक", 1.5, "spk:0"), word("है", 2, "spk:0"),
        word("कल", 3, "spk:1"), word("करते", 3.5, "spk:1"), word("हैं", 4, "spk:1"),
      ] }] }] }), { status: 200 });
    });
    const router = new TranscriptionRouter({
      keys: { ...DEFAULT_PROVIDER_KEYS, geminiApiKey: `AIza${"t".repeat(35)}`, groqApiKey: "gsk_x" },
      preferences: DEFAULT_USER_PREFERENCES,
      fetchImpl: f as unknown as typeof fetch,
    });
    const res = await router.transcribeMeetingChunk({
      id: "c", sessionId: "s", chunkIndex: 0, speaker: "others", recordedAt: 1, startOffsetSec: 100,
      endOffsetSec: 110, mimeType: "audio/wav", audioBytes: new Uint8Array(64),
    });
    expect(chat).toBe(1);
    expect(res.turns.map((t) => t.text)).toEqual(["haan theek hai", "kal karte hain"]);
    expect(res.turns[1].words).toEqual([
      { w: "kal", s: 103, e: 103.4 }, { w: "karte", s: 103.5, e: 103.9 }, { w: "hain", s: 104, e: 104.4 },
    ]);
  });

  it("interpolates timings when the word count changes", () => {
    const out = retimeWords([{ w: "a", s: 0, e: 1 }, { w: "b", s: 1, e: 2 }], "w x y z")!;
    expect(out.map((w) => w.s)).toEqual([0, 0.5, 1, 1.5]);
  });
});

describe("echo filter", () => {
  const other = (text: string, s: number, e: number): TranscriptSegment => ({
    id: "o", sessionId: "s", chunkIndex: 0, recordedAt: 1, startOffsetSec: s, endOffsetSec: e, speaker: "others",
    speakerLabel: "Speaker 1", text, provider: "gemini", scriptMode: "romanized", createdAt: 1,
  });
  const check = (text: string, s: number, e: number, existing: TranscriptSegment[]) =>
    isAcousticEchoBleed({ candidateText: text, candidateStartSec: s, candidateEndSec: e, existingSegments: existing });

  it("keeps a real answer that reuses the question's words", () => {
    const q = other("Can you finish the login page and the payment page before Friday this week?", 10, 15);
    expect(check("Payment page yes before Friday, login page I can finish this week", 16, 20, [q])).toBe(false);
  });
  it("keeps the same words said well after the other person", () => {
    const q = other("we will ship the release on Monday morning", 10, 13);
    expect(check("we will ship the release on Monday morning", 25, 28, [q])).toBe(false);
  });
  it("still drops a true echo with a few misheard words", () => {
    const q = other("we will ship the new release on Monday morning after testing", 10, 14);
    expect(check("we will ship a new release Monday morning after testing", 10.4, 14.2, [q])).toBe(true);
  });
  it("compares lines in any script", () => {
    const q = other("हम कल सुबह रिलीज़ करेंगे और फिर देखेंगे", 10, 13);
    expect(check("हम कल सुबह रिलीज़ करेंगे और फिर देखेंगे", 10.3, 13.2, [q])).toBe(true);
  });
});
