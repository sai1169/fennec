import { describe, expect, it, vi } from "vitest";
import {
  firstAnswer,
  geminiKeyPool,
  LocalVoiceLogRepository,
  looksComplete,
  MemoryStoreBackend,
  nameFits,
  readTranscript,
  writeFinalTranscript,
  type MeetingAudio,
  type TranscriptSegment,
} from "../src/index.js";

const line = (n: number, text: string, speakerLabel = `Speaker ${n + 1}`, extra: Partial<TranscriptSegment> = {}): TranscriptSegment => ({
  id: `seg-s1-and-${n}-t0`,
  sessionId: "s1",
  chunkIndex: n,
  recordedAt: 1_766_000_000_000,
  startOffsetSec: n * 20 + 1,
  endOffsetSec: n * 20 + 11,
  speaker: "mixed",
  speakerLabel,
  text,
  provider: "gemini",
  scriptMode: "romanized",
  createdAt: 1_766_000_000_000,
  ...extra,
});
const audio = (n: number, id = `s1-and-${n}`): MeetingAudio => ({
  id,
  startOffsetSec: n * 20,
  endOffsetSec: n * 20 + 20,
  mimeType: "audio/mp4",
  audioBytes: new Uint8Array([1, 2, 3]),
});
const clock = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
/** Pretends to be Gemini. `answer` gets the question and gives the transcript, or a status code. */
function gemini(answer: (question: string) => string | number) {
  geminiKeyPool.reset();
  return vi.fn(async (_url: unknown, init?: RequestInit) => {
    const parts = JSON.parse(String(init?.body)).contents[0].parts as Array<{ text?: string }>;
    const reply = answer(parts.map((p) => p.text ?? "").join("\n"));
    if (typeof reply === "number") return new Response("{}", { status: reply });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: reply }] } }] }));
  }) as unknown as typeof fetch;
}
const base = {
  apiKey: "test-gemini",
  session: { id: "s1", startedAt: 1_766_000_000_000, title: "t" },
  currentNames: () => undefined,
  romanized: true,
};

describe("final transcript", () => {
  it("replaces a broken live transcript with the right words, people and times", async () => {
    const live = [line(0, "Ravi in pain send the male"), line(1, "sure I will send"), line(2, "ok Ravi bye")];
    live[0].words = live[0].text.split(" ").map((w, i) => ({ w, s: 2 + i, e: 2.8 + i }));
    const res = await writeFinalTranscript({
      ...base,
      live,
      audio: [0, 1, 2].map((n) => audio(n)),
      fetchImpl: gemini(() =>
        [
          "@Speaker 1 | - |",
          "@Speaker 2 | Ravi | Ravi, enni bhai",
          "[00:02] Speaker 1: Ravi enni bhai send the mail",
          "[00:21] Speaker 2: Sure, I will send.",
          "[00:41] Speaker 1: Ok Ravi, bye.",
        ].join("\n")
      ),
    });
    expect(res.lines.map((l) => [l.speakerLabel, l.text])).toEqual([
      ["Speaker 1", "Ravi enni bhai send the mail"],
      ["Speaker 2", "Sure, I will send."],
      ["Speaker 1", "Ok Ravi, bye."],
    ]);
    expect(res.speakerMap).toEqual({ "Speaker 2": "Ravi" });
    expect(res.replaced).toHaveLength(3);
    // "send" was said at second 5 of the live words, so playback still jumps to the right place
    expect(res.lines[0].words!.find((w) => w.w === "send")!.s).toBe(5);
    expect(new Set(res.lines.map((l) => l.id)).size).toBe(3);
  });

  it("knows which person is the user on a call, and never gives the user's name to somebody else", async () => {
    const live = [
      line(0, "Avnish did you see the plan", "Me", { id: "seg-s1-mic-0-t0", speaker: "me" }),
      line(1, "yes Ramakanth I saw it", "Speaker 4", { id: "seg-s1-sys-1-t0", speaker: "others" }),
      line(2, "Avnish tell me what you think", "Me", { id: "seg-s1-mic-2-t0", speaker: "me" }),
      line(3, "it is good Ramakanth", "Speaker 9", { id: "seg-s1-sys-3-t0", speaker: "others" }),
    ];
    const res = await writeFinalTranscript({
      ...base,
      live,
      audio: [audio(0, "s1-mic-0"), audio(1, "s1-sys-1"), audio(2, "s1-mic-2"), audio(3, "s1-sys-3")],
      fetchImpl: gemini(
        () =>
          "@Speaker 1 | Ramakanth | yes Ramakanth\n@Speaker 2 | Avnish | Avnish tell me\n@Speaker 3 | Ramakant | good Ramakanth\n" +
          live.map((l, i) => `[${clock(i * 20 + 1)}] Speaker ${i === 0 ? 3 : (i % 2) + 1}: ${l.text}`).join("\n")
      ),
    });
    expect(res.lines.map((l) => l.speakerLabel)).toEqual(["Me", "Speaker 1", "Me", "Speaker 1"]);
    expect(res.lines.map((l) => l.speaker)).toEqual(["me", "others", "me", "others"]);
    expect(res.speakerMap).toEqual({ "Speaker 1": "Avnish" });
  });

  it("writes a very long meeting in stretches without losing or doubling a line", async () => {
    const live = Array.from({ length: 300 }, (_, i) => line(i, `this is sentence number ${i} of the talk`));
    let stretches = 0;
    let skipped = 0;
    const res = await writeFinalTranscript({
      ...base,
      live,
      audio: live.map((_, i) => audio(i)),
      fetchImpl: gemini((q) => {
        stretches += 1;
        const times = [...q.matchAll(/^\[(\d+):(\d+)\]$/gm)].map((m) => Number(m[1]) * 60 + Number(m[2]));
        // Like the real model, leave out what is already written
        const go = /Continue from \[(\d+):(\d+)\]/.exec(q);
        if (go) skipped += 1;
        const start = go ? Number(go[1]) * 60 + Number(go[2]) - 1 : -1;
        return times.filter((t) => t + 1 >= start).map((t) => `[${clock(t + 1)}] Speaker ${(t / 20) % 2 ? 2 : 1}: this is sentence number ${t / 20} of the talk`).join("\n");
      }),
    });
    expect(stretches).toBeGreaterThan(2);
    expect(skipped).toBe(stretches - 1);
    expect(res.lines.map((l) => l.text)).toEqual(live.map((l) => l.text));
    expect(res.people).toBe(2);
  });

  it("asks only for the missing stretch when trying again", async () => {
    const live = Array.from({ length: 150 }, (_, i) => line(i, `this is sentence number ${i} of the talk`));
    const finished = new Map();
    let busy = true;
    let answered = 0;
    const fetchImpl = gemini((q) => {
      if (busy && q.includes("The meeting began earlier")) return 503;
      answered += 1;
      const times = [...q.matchAll(/^\[(\d+):(\d+)\]$/gm)].map((m) => Number(m[1]) * 60 + Number(m[2]));
      return times.map((t) => `[${clock(t + 1)}] Speaker 1: this is sentence number ${t / 20} of the talk`).join("\n");
    });
    const opts = { ...base, live, audio: live.map((_, i) => audio(i)), finished, fetchImpl };
    await expect(writeFinalTranscript(opts)).rejects.toThrow();
    busy = false;
    geminiKeyPool.reset();
    expect((await writeFinalTranscript(opts)).lines).toHaveLength(150);
    expect(answered).toBe(2);
  });

  it("refuses an answer that stops early or repeats itself, and then changes nothing", async () => {
    const live = Array.from({ length: 60 }, (_, i) => line(i, "many different words are said in this part of the talk today"));
    const short = gemini(() => "[00:01] Speaker 1: many different words are said in this part");
    await expect(writeFinalTranscript({ ...base, live, audio: live.map((_, i) => audio(i)), fetchImpl: short })).rejects.toThrow();
    const loop = Array.from({ length: 9 }, (_, i) => ({ at: i * 20, who: "Speaker 1", text: "the same long line again and again" }));
    expect(looksComplete(loop, [], 0, 180)).toBe(false);
  });

  it("tells the model what the user corrected by hand, and keeps lines without saved audio", async () => {
    let asked = "";
    const live = [line(0, "we meet on Sunday"), line(1, "fine"), line(50, "said after the audio ended")];
    const res = await writeFinalTranscript({
      ...base,
      live,
      corrected: [live[0]],
      audio: [audio(0), audio(1)],
      fetchImpl: gemini((q) => {
        asked = q;
        return "[00:01] Speaker 1: We meet on Sunday.\n[00:21] Speaker 2: Fine.";
      }),
    });
    expect(asked).toContain("[00:01] we meet on Sunday");
    expect(res.replaced).toEqual([live[0].id, live[1].id]);
  });

  it("keeps a name the user typed with the right person", async () => {
    const live = [line(0, "good morning everyone", "Speaker 7"), line(1, "good morning", "Speaker 9")];
    const res = await writeFinalTranscript({
      ...base,
      live,
      currentNames: () => ({ "Speaker 9": "Priya" }),
      audio: [audio(0), audio(1)],
      fetchImpl: gemini(() => "[00:01] Speaker 1: Good morning everyone.\n[00:21] Speaker 2: Good morning."),
    });
    expect(res.speakerMap).toEqual({ "Speaker 2": "Priya" });
  });

  it("reads names only when the talk shows them", () => {
    const said = (...t: Array<[string, string]>) => t.map(([who, text], at) => ({ at, who, text }));
    expect(nameFits("Priya", "A", said(["A", "hi, my name is Priya"]))).toBe(true);
    expect(nameFits("Kiran", "A", said(["B", "Kiran said so"], ["A", "ok"]))).toBe(false);
    expect(nameFits("Speaker 1", "A", said(["B", "Speaker 1"], ["B", "Speaker 1"]))).toBe(false);
    expect(readTranscript("**[1:02:03] Speaker 1:** hello").turns).toEqual([]);
    expect(readTranscript("[1:02:03] Speaker 1: hello").turns).toEqual([{ at: 3723, who: "Speaker 1", text: "hello" }]);
  });

  it("asks someone else when the first is slow, and cancels the slow one", async () => {
    let cancelled = false;
    const hang = ((_u: unknown, init?: RequestInit) =>
      new Promise((_r, reject) =>
        init!.signal!.addEventListener("abort", () => {
          cancelled = true;
          reject(new Error("aborted"));
        })
      )) as typeof fetch;
    expect(await firstAnswer([(f) => f("x").then(() => "slow"), async () => "quick"], hang, 10, 1000)).toBe("quick");
    expect(cancelled).toBe(true);
  });

  it("swaps the lines in one step", async () => {
    const repo = new LocalVoiceLogRepository(new MemoryStoreBackend());
    await repo.upsertSession({
      id: "s1", title: "t", mode: "meeting", device: "android", status: "completed", startedAt: 1_766_000_000_000,
      endedAt: null, durationSec: 1, segmentCount: 1, tags: [], updatedAt: 1,
    });
    await repo.upsertSegment(line(0, "old"));
    let shown: string[][] = [];
    repo.subscribe((d) => shown.push(d.segments.map((s) => s.text)));
    await new Promise((r) => setTimeout(r, 5));
    shown = [];
    await repo.replaceLines("s1", [line(0, "").id], [line(1, "new")], { speakerMap: { "Speaker 1": "Ravi" } });
    expect(shown).toEqual([["new"]]);
    expect(repo.getSession("s1")!.speakerMap).toEqual({ "Speaker 1": "Ravi" });
  });
});
