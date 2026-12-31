import { describe, expect, it } from "vitest";
import { matchSpeakersToRoster, sanitizeSessionForFirestore, stabilizeTurnSpeakers } from "../src/index.js";

/** A buzzy synthetic voice: `pitch` sets the note and `formants` the vocal tract shape. */
function voice(sec: number, pitch: number, formants: number[], seed = 1): Float32Array {
  const out = new Float32Array(Math.round(sec * 16000));
  for (let h = 1; h * pitch < 6500; h++) {
    const hz = h * pitch;
    const amp = formants.reduce((s, f) => s + 1 / (1 + ((hz - f) / 160) ** 2), 0.01) / Math.sqrt(h);
    // Whole-number pitches repeat every second, so one second is enough to build
    for (let i = 0; i < Math.min(16000, out.length); i++) {
      out[i] += amp * Math.sin((2 * Math.PI * hz * i) / 16000 + h * seed);
    }
  }
  for (let i = 16000; i < out.length; i++) out[i] = out[i - 16000];
  for (let i = 0; i < out.length; i++) out[i] *= 0.06 * (0.6 + 0.4 * Math.sin(i / 1800));
  return out;
}
const RAVI = { pitch: 110, formants: [500, 1100, 2400] };
const PRIYA = { pitch: 215, formants: [750, 1900, 3100] };
type V = typeof RAVI;

function chunk(...people: Array<[V, number]>) {
  const parts = people.map(([v, sec], i) => voice(sec, v.pitch, v.formants, i + 1));
  const pcm = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  const turns = parts.map((p, i) => {
    pcm.set(p, at);
    const t = { speakerLabel: `Speaker ${i + 1}`, startOffsetSec: 60 + at / 16000, endOffsetSec: 60 + (at + p.length) / 16000 };
    at += p.length;
    return t;
  });
  return { turns, pcm16k: pcm, chunkStartOffsetSec: 60 };
}

// Checks results, not speed: building the fake voices is slow on a busy computer
describe("stable speakers across chunks", { timeout: 60_000 }, () => {
  it("follows each person when the model numbers them differently every time", () => {
    const a = stabilizeTurnSpeakers({ ...chunk([RAVI, 4], [PRIYA, 4]), roster: [] });
    expect(a.turns.map((t) => t.speakerLabel)).toEqual(["Speaker 1", "Speaker 2"]);
    const b = stabilizeTurnSpeakers({ ...chunk([PRIYA, 4], [RAVI, 4]), roster: a.roster });
    expect(b.turns.map((t) => t.speakerLabel)).toEqual(["Speaker 2", "Speaker 1"]);
    const c = stabilizeTurnSpeakers({ ...chunk([PRIYA, 3]), roster: b.roster });
    expect(c.turns[0].speakerLabel).toBe("Speaker 2");
    expect(c.roster).toHaveLength(2);
  });

  it("does not invent a new person from a one-word reply", () => {
    const a = stabilizeTurnSpeakers({ ...chunk([RAVI, 4]), roster: [] });
    const b = stabilizeTurnSpeakers({ ...chunk([PRIYA, 0.5]), roster: a.roster });
    expect(b.roster).toHaveLength(1);
  });

  it("does not add people when one voice drifts, as it does in a long meeting", () => {
    // Every value moves by up to 1.6 times its normal spread from part to part, like real recordings
    const base = [-20, 3, -4, 2, 1, -2, 1, 0, 1, -1, 0, 1, 0, 0, 1, 0, 0, 0, 4.8];
    const spread = [5.54, 2.17, 2.36, 1.53, 1.24, 1.19, 0.95, 0.95, 0.98, 0.82, 0.75, 0.85, 0.74, 0.6, 0.59, 0.65, 0.56, 0.53, 0.1];
    let roster: Parameters<typeof matchSpeakersToRoster>[1] = [];
    for (let part = 0; part < 200; part++) {
      const voice = base.map((v, i) => v + spread[i] * 1.6 * Math.sin(part * 1.7 + i * 2.3));
      roster = matchSpeakersToRoster([{ label: "Speaker 1", print: { voice, sec: 10 } }], roster).roster;
    }
    expect(roster).toHaveLength(1);
  });

  it("keeps the labels of a meeting recorded before voiceprints", () => {
    const res = stabilizeTurnSpeakers({ ...chunk([RAVI, 4]), roster: [{ label: "Speaker 1" }, { label: "Speaker 2" }] });
    expect(res.turns[0].speakerLabel).toBe("Speaker 1");
    expect(res.roster[0].voice).toBeDefined();
  });

  it("never merges two people from the same chunk", () => {
    const print = { voice: new Array(19).fill(1), sec: 5 };
    const { labels } = matchSpeakersToRoster([{ label: "Speaker 1", print }, { label: "Speaker 2", print }], [
      { label: "Speaker 1", voice: print.voice, voiceSec: 20 },
    ]);
    expect(new Set(labels.values()).size).toBe(2);
  });

  it("never sends voiceprints to the cloud", () => {
    const clean = sanitizeSessionForFirestore({
      id: "s", title: "t", mode: "meeting", device: "macos", status: "completed", startedAt: 1_766_000_000_000, endedAt: null,
      durationSec: 1, segmentCount: 1, tags: [], updatedAt: 1_766_000_000_000,
      speakerRoster: [{ label: "Speaker 1", voice: [1, 2], voiceSec: 3 }],
    });
    expect(clean.speakerRoster).toEqual([{ label: "Speaker 1" }]);
  });
});
