import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PROVIDER_KEYS,
  DEFAULT_USER_PREFERENCES,
  editDictation,
  firstGood,
  keepsTheWords,
  LiveDictation,
  madeOfWhatWasSaid,
  needsEditing,
  resetGeminiKeyPoolCooldowns,
  SpeechBreaks,
  TranscriptionRouter,
} from "../src/index.js";

const KEY = `AIza${"d".repeat(35)}`;
const groqSays = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });

describe("text that reaches the cursor", () => {
  const edit = (raw: string, reply: string | Error) =>
    editDictation({
      raw,
      groqApiKey: "gsk_x",
      fetchImpl: (async () => {
        if (reply instanceof Error) throw reply;
        return groqSays(reply);
      }) as unknown as typeof fetch,
    });

  it("writes mixed Hindi, Telugu and English in Latin letters", async () => {
    const out = await edit("मैंने कल रात को डिप्लॉयमेंट टेस्ट किया था। सर्वर ठीक है", "Maine kal raat ko deployment test kiya tha. Server theek hai.");
    expect(out.text).toBe("Maine kal raat ko deployment test kiya tha. Server theek hai.");
  });

  it("refuses a translation and falls back to what was said", async () => {
    const out = await edit("मैंने कल रात को डिप्लॉयमेंट टेस्ट किया था। सर्वर ठीक है", "I ran a deployment test last night. The server is fine.");
    expect(out.text).toMatch(/^Mai?nne kal raat ko|^Maine kal raat ko/);
    expect(out.text).not.toMatch(/last night/);
  });

  it("refuses an answer to the dictated question", () => {
    expect(keepsTheWords("Can you send me the project report by Friday", "Sure! I will gladly help you with that request, please share more details about it.")).toBe(false);
  });

  it("never lets another script through, even with no internet", async () => {
    const out = await edit("నేను ఈరోజు ఆ bug ని fix చేస్తాను, कल मिलते हैं", new Error("offline"));
    expect(out.text).toMatch(/^[\x20-\x7e]+$/);
    expect(out.text.toLowerCase()).toContain("nenu");
  });

  it("keeps a spoken correction and skips the edit for clean English", () => {
    expect(keepsTheWords("Set up a meeting with the client at 10, no wait, 9 in the morning", "Set up a meeting with the client at 9 in the morning.")).toBe(true);
    expect(needsEditing("Please send the report by Friday.")).toBe(false);
    expect(needsEditing("Meet at ten, no wait, nine")).toBe(true);
  });

  it("gives readable text quickly when every service stalls", async () => {
    const t0 = Date.now();
    const out = await editDictation({
      raw: "कल मिलते हैं",
      groqApiKey: "gsk_x",
      giveUpAfterMs: 60,
      fetchImpl: (() => new Promise(() => {})) as unknown as typeof fetch,
    });
    expect(out.text).toBe("Kal milte hain");
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("asks a second service when the first is slow", async () => {
    const t0 = Date.now();
    const v = await firstGood([() => new Promise<string>((r) => setTimeout(() => r("slow"), 2000)), async () => "quick"], 40);
    expect(v).toBe("quick");
    expect(Date.now() - t0).toBeLessThan(1000);
    await expect(firstGood([async () => Promise.reject(new Error("a")), async () => Promise.reject(new Error("b"))], 10)).rejects.toThrow("b");
  });
});

describe("long, rambling speech", () => {
  const ramble =
    "So um I was thinking the login page is really slow, it takes five or six seconds and that is annoying. And also, you know, the colors, the colors do not match the logo. And then Ravi said the client wants the demo on Thursday, no no, on Friday, so we have to finish the payment part before that.";
  const tidy =
    "The login page is really slow, it takes five or six seconds and that is annoying. The colors do not match the logo.\n\nRavi said the client wants the demo on Friday, so we have to finish the payment part before that.";
  const mixed = `${"నేను ఈ రోజు app test చేస్తున్నాను, login బాగానే ఉంది కానీ upload పని చేయట్లేదు. ".repeat(4)}रेपु meeting कि रानु.`;

  const ask = async (raw: string, replies: { groq?: string; gemini?: string }) => {
    const asked: string[] = [];
    const bodies: string[] = [];
    const out = await editDictation({
      raw,
      groqApiKey: "gsk_x",
      geminiApiKey: KEY,
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        const who = String(url).includes("groq") ? "groq" : "gemini";
        asked.push(who);
        bodies.push(String(init?.body));
        const text = replies[who] ?? "";
        return who === "groq"
          ? groqSays(text)
          : new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    return { out, asked, bodies };
  };

  it("is always rewritten, as a whole, and keeps its paragraphs", async () => {
    expect(needsEditing(ramble.replace(/um |no no, /g, ""))).toBe(true);
    const { out, bodies } = await ask(ramble, { groq: tidy });
    expect(out.text).toBe(tidy);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("Ravi said");
    expect(bodies[0]).toContain("one per line");
  });

  it("follows the chosen script", async () => {
    const said = "मैं कल office नहीं आऊंगा। ".repeat(12);
    const out = await editDictation({
      raw: said,
      scriptMode: "native",
      groqApiKey: "gsk_x",
      fetchImpl: (async () => groqSays("मैं कल office नहीं आऊंगा। ".repeat(4))) as unknown as typeof fetch,
    });
    expect(out.provider).toBe("groq_llm");
    expect(out.text).toContain("नहीं");
  });

  it("may lose the rambling, but not gain anything that was not said", () => {
    expect(madeOfWhatWasSaid(ramble, tidy)).toBe(true);
    expect(madeOfWhatWasSaid(ramble, "Sure! Here are several suggestions for improving your website performance: compress images, enable caching and minify scripts.")).toBe(false);
    expect(madeOfWhatWasSaid(ramble, "Login slow.")).toBe(false);
  });

  it("asks Gemini first for Telugu and refuses it in Hindi", async () => {
    const telugu = "Nenu ee roju app test chestunnanu.\n\nLogin bagane undi kani upload pani cheyatledu.";
    const good = await ask(mixed, { groq: telugu, gemini: telugu });
    expect(good.asked[0]).toBe("gemini");
    expect(good.out.text).toBe(telugu);
    const wrong = "Main aaj subah se app test kar raha hoon. Login theek chal raha hai, lekin upload nahi ho raha hai.";
    expect(madeOfWhatWasSaid(mixed, wrong)).toBe(false);
    // English around it must not hide a translation
    const english = "The login page is slow and Ravi wants the demo on Friday, so please finish the payment part before that. ".repeat(3);
    expect(madeOfWhatWasSaid(english + mixed, `${english}Today the login page works but the demo part is slow.`)).toBe(false);
  });
});

/** Stands in for the live service: answers `finals` once the end of the sound arrives. */
function fakeSocket(behaviour: { finals?: string[]; interim?: string; setupDelay?: number; closeCode?: number; dropMidway?: boolean }) {
  const sockets: Array<{ url: string; frames: string[]; ended: boolean }> = [];
  class Fake {
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    log: (typeof sockets)[number];
    constructor(url: string) {
      this.log = { url, frames: [], ended: false };
      sockets.push(this.log);
      setTimeout(() => this.onopen?.(), 1);
    }
    say(m: unknown) {
      this.onmessage?.({ data: JSON.stringify(m) });
    }
    send(raw: string) {
      const m = JSON.parse(raw);
      if (m.setup) {
        if (behaviour.closeCode) return void setTimeout(() => this.onclose?.({ code: behaviour.closeCode!, reason: "refused" }), 1);
        return void setTimeout(() => this.say({ setupComplete: {} }), behaviour.setupDelay ?? 2);
      }
      if (m.realtimeInput?.audio) {
        this.log.frames.push(m.realtimeInput.audio.data);
        if (behaviour.interim) this.say({ serverContent: { interimInputTranscription: { text: behaviour.interim } } });
        if (behaviour.dropMidway && sockets.length === 1 && this.log.frames.length === 2) this.onclose?.({ code: 1006, reason: "" });
      }
      if (m.realtimeInput?.audioStreamEnd) {
        this.log.ended = true;
        (behaviour.finals ?? []).forEach((text, i) =>
          setTimeout(() => this.say({ serverContent: { inputTranscription: { text } } }), 10 + i * 20)
        );
      }
    }
    close() {}
  }
  return { sockets, impl: Fake as unknown as typeof WebSocket };
}

describe("dictation while speaking", () => {
  beforeEach(() => resetGeminiKeyPoolCooldowns());
  const wav = new Uint8Array(64);
  const setup = (behaviour: Parameters<typeof fakeSocket>[0], backupText = "backup text") => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) =>
      // Transcribing a whole recording takes a while, as it does for real
      (await new Promise((r) => setTimeout(r, 400))) ?? String(url).includes("generateContent")
        ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: backupText }] } }] }), { status: 200 })
        : groqSays("Kal milte hain.")
    );
    const router = new TranscriptionRouter({
      keys: { ...DEFAULT_PROVIDER_KEYS, geminiApiKey: KEY },
      preferences: DEFAULT_USER_PREFERENCES,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const { sockets, impl } = fakeSocket(behaviour);
    const previews: string[] = [];
    const live = new LiveDictation({ router, geminiApiKey: KEY, webSocketImpl: impl, onPreview: (t) => previews.push(t) });
    return { live, sockets, previews, fetchImpl };
  };
  const done = { audioBytes: wav, mimeType: "audio/wav", heardSpeech: true };

  it("sends sound spoken before the connection was up and joins every sentence", async () => {
    const { live, sockets } = setup({ finals: ["Please send the report.", "Thanks a lot."], setupDelay: 40 });
    ["YQ==", "Yg==", "Yw=="].forEach((f) => live.push(f));
    const res = await live.finish(done);
    expect(sockets[0].frames).toEqual(["YQ==", "Yg==", "Yw=="]);
    expect(res.text).toBe("Please send the report. Thanks a lot.");
    expect(res.latencyMs).toBeLessThan(600);
  });

  it("previews Hindi in Latin letters while speaking", async () => {
    const { live, previews } = setup({ finals: ["Okay done."], interim: "कल मिलते हैं" });
    await new Promise((r) => setTimeout(r, 15));
    live.push("YQ==");
    await new Promise((r) => setTimeout(r, 5));
    expect(previews.at(-1)).toBe("kal milte hain");
    live.cancel();
  });

  it("reconnects after a drop and sends the unconfirmed sound again", async () => {
    const { live, sockets } = setup({ dropMidway: true, finals: ["Everything arrived."] });
    await new Promise((r) => setTimeout(r, 15));
    live.push("YQ==");
    live.push("Yg==");
    live.push("Yw==");
    await new Promise((r) => setTimeout(r, 5));
    const res = await live.finish(done);
    expect(sockets.length).toBeGreaterThan(1);
    expect(res.text.length).toBeGreaterThan(0);
  });

  it("marks a break in long speech without a pause, before the service gives up", () => {
    const breaks = new SpeechBreaks();
    const loud = new Uint8Array(new Int16Array(1600).map((_, i) => 3000 * Math.sin(i / 5)).buffer);
    const marks: number[] = [];
    for (let i = 0; i < 400; i++) if (breaks.push(loud)) marks.push(i / 10);
    expect(marks.length).toBeGreaterThanOrEqual(3);
    expect(marks[0]).toBeLessThan(13);
  });

  it("prefers a pause for the break", () => {
    const breaks = new SpeechBreaks();
    const at = (amp: number) => new Uint8Array(new Int16Array(1600).map((_, i) => amp * Math.sin(i / 5)).buffer);
    let mark = -1;
    for (let i = 0; i < 120 && mark < 0; i++) if (breaks.push(at(i >= 70 && i < 74 ? 20 : 3000))) mark = i;
    expect(mark).toBe(71);
  });

  it("uses the recording when the live service keeps failing", async () => {
    const { live } = setup({ closeCode: 1011 }, "Sentence from the recording");
    await new Promise((r) => setTimeout(r, 15));
    live.push("YQ==");
    live.push("Yg==");
    const res = await live.finish(done);
    expect(res.text).toBe("Sentence from the recording");
  });

  it("uses the recording when no key may use the live service", async () => {
    const { live } = setup({ closeCode: 1008 }, "Sentence from the recording");
    live.push("YQ==");
    const res = await live.finish(done);
    expect(res.text).toBe("Sentence from the recording");
  });

  it("prefers the recording over a sentence whose last words never came", async () => {
    const { live } = setup({ interim: "Please send the" }, "Please send the report today");
    await new Promise((r) => setTimeout(r, 15));
    live.push("YQ==");
    const res = await live.finish(done);
    expect(res.text).toBe("Please send the report today");
  });

  it("treats a silent press as silence, not as an error", async () => {
    const { live, fetchImpl } = setup({});
    live.push("YQ==");
    const res = await live.finish({ ...done, heardSpeech: false });
    expect(res.isSilence).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  }, 8000);
});
