import { beforeEach, describe, expect, it } from "vitest";
import {
  chooseSummaryDetail,
  generateSessionSummary,
  mergeActionItems,
  resetGeminiKeyPoolCooldowns,
  type RecordingSession,
  type TranscriptSegment,
} from "../src/index.js";

const session: RecordingSession = {
  id: "s", title: "Meeting · 10:00", mode: "meeting", device: "macos", status: "completed", startedAt: 1_766_000_000_000,
  endedAt: null, durationSec: 0, segmentCount: 0, tags: [], updatedAt: 1, notes: "Ask Priya about the vendor contract",
};
const segs = (n: number, words = 40): TranscriptSegment[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `g${i}`, sessionId: "s", chunkIndex: i, recordedAt: 1 + i, startOffsetSec: i * 30, endOffsetSec: i * 30 + 25,
    speaker: "others", speakerLabel: `Speaker ${1 + (i % 2)}`, text: `marker${i} ${"kaam ".repeat(words)}`,
    provider: "gemini", scriptMode: "romanized", createdAt: 1,
  }));

function fakeGemini(reply: (prompt: string, model: string, call: number) => string) {
  const calls: Array<{ model: string; prompt: string; maxTokens: number }> = [];
  const f = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const model = /models\/([^:]+):/.exec(String(url))?.[1] ?? "groq";
    const body = JSON.parse(String(init?.body));
    const prompt = body.contents[0].parts[0].text as string;
    calls.push({ model, prompt, maxTokens: body.generationConfig.maxOutputTokens });
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: reply(prompt, model, calls.length) }] } }] }),
      { status: 200 }
    );
  }) as unknown as typeof fetch;
  return { calls, f };
}
const good = JSON.stringify({
  suggestedTitle: "Vendor plan", overview: "Agreed the plan.", keyPoints: ["a"], tags: ["x"],
  actionItems: [{ owner: "", task: "Send the vendor contract to Priya" }],
});
const base = { apiKey: `AIza${"s".repeat(35)}`, model: "gemini-4-hydrogen", session };

describe("meeting summaries", () => {
  beforeEach(() => resetGeminiKeyPoolCooldowns());

  it("uses full notes for real meetings and a short brief for quick recordings", () => {
    expect(chooseSummaryDetail(segs(3))).toBe("quick");
    expect(chooseSummaryDetail(segs(30))).toBe("deep");
    expect(chooseSummaryDetail(segs(30), "quick")).toBe("quick");
  });

  it("moves to the next model when a reply is cut off mid-JSON", async () => {
    const { calls, f } = fakeGemini((_p, _m, n) => (n === 1 ? good.slice(0, 60) : good));
    const res = await generateSessionSummary({ ...base, segments: segs(4), fetchImpl: f });
    expect(calls).toHaveLength(2);
    expect(res.summary.overview).toBe("Agreed the plan.");
    expect(res.summary.actionItems[0].owner).toBe("Unassigned");
  });

  it("includes the user's notes and saved spellings", async () => {
    const { calls, f } = fakeGemini(() => good);
    await generateSessionSummary({ ...base, segments: segs(4), vocabulary: ["Fennec"], fetchImpl: f });
    expect(calls[0].prompt).toContain("Ask Priya about the vendor contract");
    expect(calls[0].prompt).toContain("Fennec");
  });

  it("reads an all-day meeting in parts without dropping any line, and shows hours in timestamps", async () => {
    const { calls, f } = fakeGemini(() => good);
    const all = segs(960); // 8 hours
    await generateSessionSummary({ ...base, segments: all, fetchImpl: f });
    expect(calls.length).toBeGreaterThan(3);
    const partPrompts = calls.slice(0, -1).map((c) => c.prompt).join("\n");
    for (let i = 0; i < 960; i++) expect(partPrompts).toContain(`marker${i} `);
    expect(partPrompts).toContain("[7:30:00]");
    expect(calls.at(-1)!.prompt).toContain("Part 1 of");
    expect(Math.max(...calls.map((c) => c.prompt.length))).toBeLessThan(75_000);
  });

  it("keeps ticks and typed-in tasks when a summary is written again", () => {
    const old = [
      { id: "act-1700000000000-0", owner: "Me", task: "Send vendor contract to Priya", done: true },
      { id: "act-1700000000000-1", owner: "Me", task: "Something the new summary dropped", done: false },
      { id: "act-1700000000999", owner: "Me", task: "Book flights", done: false },
    ];
    const next = [
      { id: "act-1800000000000-0", owner: "Me", task: "Send the vendor contract to Priya", done: false },
      { id: "act-1800000000000-1", owner: "Me", task: "Review budget", done: false },
    ];
    const out = mergeActionItems(old, next);
    expect(out.map((x) => [x.task, x.done])).toEqual([
      ["Send the vendor contract to Priya", true], ["Review budget", false], ["Book flights", false],
    ]);
  });
});
