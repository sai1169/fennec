import type { RecordingSession, TranscriptSegment, WordTiming } from "../types.js";
import { uint8ArrayToBase64 } from "../transcription/base64.js";
import { callGeminiGenerateContent } from "../transcription/gemini.js";
import { containsIndicScript } from "../transcription/transliterate.js";

/**
 * The final transcript of a finished meeting.
 *
 * While recording, words are written from 20-second pieces, and a model that hears 20 seconds does
 * not know what the talk is about. On real meetings in English, Hindi and Telugu that got 55-77% of
 * the words that the best models agree on. One request with the whole recording gets 87-89%, finds
 * the same people from start to end, and learns their names. So once a meeting is over it is written
 * again from the whole recording, and that replaces the live version.
 */

export interface MeetingAudio {
  id: string;
  startOffsetSec: number;
  endOffsetSec: number;
  mimeType: string;
  audioBytes: Uint8Array;
}

export interface FinalTranscript {
  lines: TranscriptSegment[];
  /** Live lines that the new ones stand in for. */
  replaced: string[];
  speakerMap: Record<string, string>;
  people: number;
}

interface Turn {
  at: number;
  who: string;
  text: string;
}
interface Person {
  name: string;
  evidence: string;
}

/**
 * Longer meetings are written in stretches, because busy free models often give up on more. This is
 * audio sent, so a call saved as two tracks gets half the time.
 */
const STRETCH_SEC = 40 * 60;
/** A request may hold 20 MB, and audio grows by a third when it is sent. */
const STRETCH_BYTES = 13_000_000;
/** Stretches share this much, which shows that "Speaker 2" of one is "Speaker 1" of the next. */
const OVERLAP_SEC = 120;
const REWRITTEN_SEC = 15;
const ANSWER_WITHIN_MS = 300_000;
/** Best first. The small "lite" models write no better than the live transcript. */
const MODELS = ["gemini-4-helium", "gemini-4-hydrogen", "gemini-helium", "gemini-3.8-flash"];

const isMine = (l: TranscriptSegment) => l.speaker === "me";
const plainWords = (t: string): string[] => t.toLowerCase().normalize("NFC").match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** How a word sounds, so that "aithe" and "aite" or "nahi" and "nahin" count as the same. */
function soundOf(word: string): string {
  return word
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "")
    .replace(/ch+/g, "c")
    .replace(/ph/g, "f")
    .replace(/([bcdgjkpst])h/g, "$1")
    .replace(/w/g, "v")
    .replace(/z/g, "j")
    .replace(/ee|y/g, "i")
    .replace(/oo/g, "u")
    .replace(/(.)\1+/g, "$1")
    .replace(/n$/, "");
}

const clock = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * Free models are often overloaded and then answer slowly or not at all. The next one is asked as
 * soon as one fails or takes long, the first good answer wins, and the others are cancelled.
 */
export async function firstAnswer<T>(
  tries: Array<(fetchImpl: typeof fetch) => Promise<T>>,
  fetchImpl: typeof fetch,
  nextAfterMs: number,
  giveUpMs: number
): Promise<T> {
  const stop = new AbortController();
  const cancellable: typeof fetch = async (url, init) => {
    if (stop.signal.aborted) throw new Error("No longer needed.");
    const own = new AbortController();
    const abort = () => own.abort();
    stop.signal.addEventListener("abort", abort);
    init?.signal?.addEventListener("abort", abort);
    try {
      return await fetchImpl(url, { ...init, signal: own.signal });
    } finally {
      stop.signal.removeEventListener("abort", abort);
    }
  };
  try {
    return await new Promise<T>((resolve, reject) => {
      let started = 0;
      let failed = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const giveUp = setTimeout(() => reject(new Error("Nobody answered in time.")), giveUpMs);
      const settle = (finish: () => void) => {
        clearTimeout(timer);
        clearTimeout(giveUp);
        finish();
      };
      const startNext = () => {
        clearTimeout(timer);
        const attempt = tries[started];
        if (!attempt) return;
        started += 1;
        timer = setTimeout(startNext, nextAfterMs);
        attempt(cancellable).then(
          (value) => settle(() => resolve(value)),
          (err) => {
            failed += 1;
            if (failed === tries.length) settle(() => reject(err));
            else startNext();
          }
        );
      };
      startNext();
    });
  } finally {
    stop.abort();
  }
}

/** Reads "[12:34] Speaker 1: text" lines and the "@Speaker 1 | name | evidence" list above them. */
export function readTranscript(raw: string): { turns: Turn[]; people: Map<string, Person> } {
  const turns: Turn[] = [];
  const people = new Map<string, Person>();
  for (const row of raw.split("\n")) {
    const person = /^\s*@\s*([^|]+)\|([^|]*)\|?(.*)$/.exec(row);
    if (person) {
      const name = person[2].trim();
      people.set(person[1].trim(), { name: /^[-–—]?$/.test(name) ? "" : name, evidence: person[3].trim() });
      continue;
    }
    const m = /^\s*\[(?:(\d+):)?(\d+):(\d+)(?:\.\d+)?[^\]]*\]\s*\**([^:*\n]{1,60})\**\s*:\s*\**\s*(.+)$/.exec(row);
    if (!m) continue;
    turns.push({ at: Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]), who: m[4].trim(), text: m[5].trim() });
  }
  return { turns, people };
}

/** "I'm Ravi", "mera naam Ravi hai", "naa peru Ravi" */
const INTRODUCTION = /\b(i am|i'm|im|this is|myself|my name|mera naam|main|naa? peru|nenu)\b/i;

/**
 * Whether the talk itself shows that `name` belongs to `who`. Models mix up the person who is called
 * with the one who calls, or with somebody who is only mentioned, and a wrong name is worse than
 * "Speaker 1". So others must say it at least twice, or the person introduces themselves.
 */
export function nameFits(name: string, who: string, turns: Turn[]): boolean {
  const parts = plainWords(name).filter((w) => w.length > 2);
  if (parts.length === 0 || name.length > 40) return false;
  if (/^(speaker|person|unknown|user|sir|madam|ma'?am|bro|anna|bhai|boss|client|host)\b/i.test(name)) return false;
  const mentions = turns.filter((t) => plainWords(t.text).some((w) => parts.includes(w)));
  const own = mentions.filter((t) => t.who === who);
  if (own.some((t) => INTRODUCTION.test(t.text))) return true;
  const others = mentions.length - own.length;
  return others >= 2 && own.length < others;
}

/** Whether the reply covers the whole recording. Models sometimes stop early, skip or repeat themselves. */
export function looksComplete(turns: Turn[], live: Array<{ at: number; words: number }>, from: number, to: number): boolean {
  if (turns.length === 0) return false;
  let same = 0;
  for (let i = 1; i < turns.length; i++) {
    same = turns[i].text === turns[i - 1].text && turns[i].text.length > 12 ? same + 1 : 0;
    if (same >= 4) return false;
  }
  const BIN = 180;
  const bins = Math.max(1, Math.ceil((to - from) / BIN));
  const before = new Array<number>(bins).fill(0);
  const after = new Array<number>(bins).fill(0);
  const bin = (at: number) => Math.min(bins - 1, Math.max(0, Math.floor((at - from) / BIN)));
  for (const l of live) before[bin(l.at)] += l.words;
  for (const t of turns) after[bin(t.at)] += plainWords(t.text).length;
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  if (sum(after) < sum(before) * 0.6) return false;
  // Live lines may repeat what both microphones heard, so only a stretch that is nearly gone counts
  return before.every((n, i) => n < 90 || after[i] + (after[i - 1] ?? 0) * 0.3 + (after[i + 1] ?? 0) * 0.3 >= n * 0.2);
}

interface TimedWord {
  sound: string;
  s: number;
  e: number;
  mine: boolean;
}

function timedWords(lines: TranscriptSegment[]): TimedWord[] {
  return lines
    .flatMap((l) => {
      const said = l.text.split(/\s+/).filter(Boolean);
      const step = Math.max(0.05, (l.endOffsetSec - l.startOffsetSec) / Math.max(1, said.length));
      const words =
        l.words && l.words.length > 0
          ? l.words
          : said.map((w, i) => ({ w, s: l.startOffsetSec + i * step, e: l.startOffsetSec + (i + 1) * step }));
      return words.map((w) => ({ sound: soundOf(w.w), s: w.s, e: w.e, mine: isMine(l) }));
    })
    .filter((w) => w.sound)
    .sort((a, b) => a.s - b.s);
}

/**
 * Gives every new word a time, taken from the live words around it. The live transcript has many
 * wrong words but exact times; the final one has the right words but only whole seconds.
 */
function timeTurns(turns: Turn[], live: TimedWord[], end: number) {
  let from = 0;
  let previous = 0;
  return turns.map((t, n) => {
    const words = t.text.split(/\s+/).filter(Boolean);
    const next = turns.slice(n + 1).find((x) => x.at > t.at)?.at ?? end;
    const until = Math.max(t.at + 1, Math.min(next, t.at + words.length * 0.9 + 2));
    while (from < live.length && live[from].s < t.at - 4) from += 1;
    const near: TimedWord[] = [];
    for (let i = from; i < live.length && live[i].s <= until + 4; i++) near.push(live[i]);

    // The longest run of words both versions share, in order
    const sounds = words.map(soundOf);
    const table = Array.from({ length: sounds.length + 1 }, () => new Uint16Array(near.length + 1));
    for (let i = sounds.length - 1; i >= 0; i--) {
      for (let j = near.length - 1; j >= 0; j--) {
        table[i][j] =
          sounds[i] && sounds[i] === near[j].sound ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    const at = new Array<TimedWord | undefined>(words.length);
    let mine = 0;
    let shared = 0;
    for (let i = 0, j = 0; i < sounds.length && j < near.length; ) {
      if (sounds[i] && sounds[i] === near[j].sound) {
        at[i] = near[j];
        shared += 1;
        if (near[j].mine) mine += 1;
        i += 1;
        j += 1;
      } else if (table[i + 1][j] >= table[i][j + 1]) i += 1;
      else j += 1;
    }

    const known = at.flatMap((w, i) => (w ? [i] : []));
    const first = known.length > 0 ? Math.max(t.at - 3, at[known[0]]!.s - known[0] * 0.35) : t.at;
    const last = known.length > 0 ? at[known[known.length - 1]]!.e + (words.length - 1 - known[known.length - 1]) * 0.35 : until;
    const timed: WordTiming[] = [];
    for (let i = 0; i < words.length; i++) {
      const hit = at[i];
      if (hit) {
        timed.push({ w: words[i], s: hit.s, e: hit.e });
        continue;
      }
      const before = known.filter((k) => k < i).pop();
      const after = known.find((k) => k > i);
      const a = before === undefined ? { i: -1, t: first } : { i: before, t: at[before]!.e };
      const b = after === undefined ? { i: words.length, t: Math.max(last, a.t) } : { i: after, t: Math.max(a.t, at[after]!.s) };
      const step = (b.t - a.t) / (b.i - a.i);
      timed.push({ w: words[i], s: a.t + (i - a.i - 0.5) * step, e: a.t + (i - a.i + 0.5) * step });
    }
    // Turns stay in the order the model gave them
    let clockNow = Math.max(previous, Math.min(first, t.at + 5));
    for (const w of timed) {
      w.s = Math.round(Math.max(clockNow, w.s) * 100) / 100;
      w.e = Math.round(Math.max(w.s, w.e) * 100) / 100;
      clockNow = w.s;
    }
    previous = timed[0]?.s ?? previous;
    return { ...t, words: timed, shared, mine };
  });
}

/**
 * Writes the final transcript. Throws if no good one could be made, and then nothing should change.
 * `live` must hold every line of the meeting.
 */
export async function writeFinalTranscript(opts: {
  apiKey: string;
  session: Pick<RecordingSession, "id" | "startedAt" | "title" | "notes">;
  live: TranscriptSegment[];
  audio: MeetingAudio[];
  /** When audio really exists, if `audio` was joined from pieces with holes between them. */
  recorded?: Array<Pick<MeetingAudio, "startOffsetSec" | "endOffsetSec">>;
  currentNames: () => RecordingSession["speakerMap"];
  /** Lines the user corrected by hand. */
  corrected?: TranscriptSegment[];
  /** Names and terms the user saved. */
  vocabulary?: string[];
  romanized: boolean;
  /** Finished stretches. Pass the same one when trying again, and only the missing ones are asked for. */
  finished?: Map<string, ReturnType<typeof readTranscript>>;
  onProgress?: (share: number) => void;
  fetchImpl?: typeof fetch;
}): Promise<FinalTranscript> {
  const audio = opts.audio.filter((a) => a.audioBytes.byteLength > 0).sort((a, b) => a.startOffsetSec - b.startOffsetSec);
  if (audio.length === 0) throw new Error("There is no saved audio to write from.");
  const live = [...opts.live].sort((a, b) => a.startOffsetSec - b.startOffsetSec);
  const micOf = (a: MeetingAudio) => (/-mic-\d+/.test(a.id) ? "user" : /-sys-\d+/.test(a.id) ? "call" : "");
  const twoTracks = audio.some((a) => micOf(a) === "user") && audio.some((a) => micOf(a) === "call");

  const stretches: MeetingAudio[][] = [];
  for (let i = 0; i < audio.length; ) {
    let sec = 0;
    let bytes = 0;
    let j = i;
    while (j < audio.length) {
      sec += audio[j].endOffsetSec - audio[j].startOffsetSec;
      bytes += audio[j].audioBytes.byteLength;
      if (sec > STRETCH_SEC || bytes > STRETCH_BYTES) break;
      j += 1;
    }
    j = Math.max(j, i + 1);
    stretches.push(audio.slice(i, j));
    if (j >= audio.length) break;
    const back = audio.findIndex((a, k) => k > i && a.endOffsetSec > audio[j].startOffsetSec - OVERLAP_SEC);
    i = back > i && back < j ? back : j;
  }

  const turns: Turn[] = [];
  const people = new Map<string, Person>();
  for (const [n, stretch] of stretches.entries()) {
    const from = stretch[0].startOffsetSec;
    const to = Math.max(...stretch.map((a) => a.endOffsetSec));
    // The last sentences before a stretch ends may be cut off, so the next one writes them again
    const cut = n === 0 ? 0 : Math.max(...stretches[n - 1].map((a) => a.endOffsetSec)) - REWRITTEN_SEC;
    turns.splice(0, turns.length, ...turns.filter((t) => n === 0 || t.at < cut));
    const inside = live.filter((l) => l.startOffsetSec >= Math.max(cut, from - 1) && l.startOffsetSec <= to + 1);
    const recent = turns.filter((t) => t.at >= from - 60);
    const written = [...people.keys()];
    const notes = opts.session.notes?.trim().slice(0, 2000);
    const fixed = (opts.corrected ?? []).filter((l) => l.startOffsetSec >= from && l.startOffsetSec <= to);
    const content: Array<Record<string, unknown>> = [
      {
        text: [
          "This is one real conversation. People mix English, Hindi and Telugu, often in one sentence. It was saved in short pieces, given below in order with the time each one starts. Listen to them as one continuous recording: sentences run on from one piece into the next, and the same people speak throughout.",
          ...(twoTracks
            ? ["Pieces marked 'user' come from the user's own microphone, pieces marked 'call' carry the other people. The microphone may also pick up the others softly. Write such words only once, for the person who really said them."]
            : []),
        ].join("\n"),
      },
      ...stretch.flatMap((a) => [
        { text: `[${clock(a.startOffsetSec)}]${twoTracks && micOf(a) ? ` ${micOf(a)}` : ""}` },
        { inlineData: { mimeType: a.mimeType.split(";")[0], data: uint8ArrayToBase64(a.audioBytes) } },
      ]),
      {
        text: [
          n === 0
            ? "Write the complete transcript, every sentence, from the first to the last second."
            : "Write the complete transcript of the rest, every sentence, to the last second.",
          opts.romanized
            ? "Write all languages in Latin letters (romanized), exactly the words that were said, with no translation and no summary."
            : "Write each language in its usual script, exactly the words that were said, with no translation and no summary.",
          "Use the meaning of the conversation to decide what an unclear word was: every sentence should make sense in this talk. Leave out noise and anything you cannot make out at all. Do not invent words.",
          "Give every person one label for the whole recording: Speaker 1, Speaker 2 and so on. Tell people apart by their voices, and do not merge people who only say a little.",
          ...(opts.vocabulary?.length ? [`Correct spellings of names and terms: ${opts.vocabulary.slice(0, 200).join(", ")}`] : []),
          ...(notes ? [`The user's own notes about this meeting, for context only: ${notes}`] : []),
          ...(fixed.length > 0
            ? ["The user corrected these lines by hand, so use their words:", ...fixed.slice(0, 60).map((l) => `[${clock(l.startOffsetSec)}] ${l.text}`)]
            : []),
          ...(n > 0
            ? [
                `The meeting began earlier. So far these people spoke: ${written.map((w) => (people.get(w)?.name ? `${w} (${people.get(w)!.name})` : w)).join(", ")}. Keep the same labels for the same voices, and use new numbers for new people. The beginning of the recording above is already written:`,
                ...recent.map((t) => `[${clock(t.at)}] ${t.who}: ${t.text}`),
                `Do not write that part again. Continue from [${clock(cut)}] to the end.`,
              ]
            : []),
          "First list the people, one per line: @Speaker 1 | their real name if somebody clearly calls them by it or they introduce themselves, otherwise - | the exact words that show the name",
          "Then the transcript, one turn per line, with times counted from the start of the whole recording: [mm:ss] Speaker 1: text",
          "Start a new line whenever the speaker changes, and at least every 30 seconds. Write nothing else.",
        ].join("\n"),
      },
    ];
    const key = [stretch[0].id, stretch.length, fixed.map((l) => l.text).join("|"), opts.romanized].join("·");
    const reply = opts.finished?.get(key) ?? await firstAnswer(
      MODELS.map((model) => async (fetchImpl: typeof fetch) => {
        const read = readTranscript(
          await callGeminiGenerateContent({
            apiKey: opts.apiKey,
            model,
            parts: content,
            temperature: 0.1,
            thinkingLevel: "MEDIUM",
            maxOutputTokens: 64_000,
            timeoutMs: ANSWER_WITHIN_MS,
            fetchImpl,
          })
        );
        const counted = inside.map((l) => ({ at: l.startOffsetSec, words: plainWords(l.text).length }));
        if (!looksComplete(read.turns.filter((t) => t.at >= cut), counted, Math.max(cut, from), to)) throw new Error("The transcript came back incomplete.");
        if (opts.romanized && read.turns.filter((t) => containsIndicScript(t.text)).length > read.turns.length * 0.05) {
          throw new Error("The transcript came back in another script.");
        }
        return read;
      }),
      opts.fetchImpl ?? ((...args) => globalThis.fetch(...args)),
      90_000,
      ANSWER_WITHIN_MS + 60_000
    );
    opts.finished?.set(key, reply);
    turns.push(...reply.turns.filter((t) => t.at >= cut && t.at <= to + 5));
    for (const [who, p] of reply.people) if (!people.get(who)?.name) people.set(who, p);
    opts.onProgress?.((n + 1) / stretches.length);
  }
  turns.sort((a, b) => a.at - b.at);
  return buildLines({ ...opts, live, audio, turns, people });
}

function buildLines(o: {
  session: Pick<RecordingSession, "id" | "startedAt">;
  live: TranscriptSegment[];
  audio: MeetingAudio[];
  recorded?: Array<Pick<MeetingAudio, "startOffsetSec" | "endOffsetSec">>;
  turns: Turn[];
  people: Map<string, Person>;
  currentNames: () => RecordingSession["speakerMap"];
  romanized: boolean;
}): FinalTranscript {
  const end = Math.max(...o.audio.map((a) => a.endOffsetSec));
  const timed = timeTurns(o.turns, timedWords(o.live), end);

  // On a call the user is whoever the user's own microphone heard best
  const heard = new Map<string, { mine: number; shared: number }>();
  for (const t of timed) {
    const h = heard.get(t.who) ?? { mine: 0, shared: 0 };
    h.mine += t.mine;
    h.shared += t.shared;
    heard.set(t.who, h);
  }
  const isCall = o.live.some(isMine) && o.live.some((l) => !isMine(l));
  const onlyMe = o.live.length > 0 && o.live.every(isMine);
  const me = [...heard]
    .filter(([, h]) => h.mine > 0 && (onlyMe || h.mine >= h.shared * 0.5))
    .sort((a, b) => b[1].mine - a[1].mine)[0]?.[0];

  // The same name for two voices is one person whose voice was not recognised once
  const byName = new Map<string, string>();
  for (const who of [...(me ? [me] : []), ...heard.keys()]) {
    const name = soundOf(o.people.get(who)?.name ?? "");
    if (!name) continue;
    const known = byName.get(name);
    if (known === undefined) byName.set(name, who);
    else if (known !== who) for (const t of [...timed, ...o.turns]) if (t.who === who) t.who = known;
  }

  const label = new Map<string, string>();
  for (const t of timed) {
    if (label.has(t.who)) continue;
    const others = [...label.values()].filter((l) => l !== "Me").length;
    label.set(t.who, t.who === me ? "Me" : `Speaker ${others + 1}`);
  }

  const shared = { sessionId: o.session.id, provider: "gemini" as const, createdAt: Date.now() };
  const lines: TranscriptSegment[] = timed.map((t, i) => {
    const start = t.words[0]?.s ?? t.at;
    const finish = Math.max(start + 0.2, t.words[t.words.length - 1]?.e ?? start);
    return {
      ...shared,
      id: `seg-${o.session.id}-final-${shared.createdAt.toString(36)}-${i}`,
      chunkIndex: i,
      recordedAt: Math.round(o.session.startedAt + start * 1000),
      startOffsetSec: start,
      endOffsetSec: finish,
      speaker: t.who === me ? "me" : isCall ? "others" : "mixed",
      speakerLabel: label.get(t.who)!,
      text: t.text,
      words: t.words.slice(0, 400),
      scriptMode: o.romanized ? "romanized" : "native",
    };
  });

  // Where no audio was saved, the live lines are all there is
  const covered = (l: TranscriptSegment) => {
    const middle = (l.startOffsetSec + l.endOffsetSec) / 2;
    return (o.recorded ?? o.audio).some((a) => middle >= a.startOffsetSec - 1.5 && middle <= a.endOffsetSec + 1.5);
  };
  const replaced = o.live.filter(covered);

  // Names the user typed win over names that were heard, and follow the person to the new number
  const speakerMap: Record<string, string> = {};
  const taken = new Set<string>();
  const give = (to: string, name: string) => {
    if (speakerMap[to] || taken.has(name.toLowerCase())) return;
    speakerMap[to] = name;
    taken.add(name.toLowerCase());
  };
  for (const [old, name] of Object.entries(o.currentNames() ?? {})) {
    if (!name.trim()) continue;
    const share = new Map<string, number>();
    for (const l of o.live) {
      if ((l.speakerLabel?.trim() || "Speaker 1") !== old) continue;
      for (const n of lines) {
        const both = Math.min(n.endOffsetSec, l.endOffsetSec) - Math.max(n.startOffsetSec, l.startOffsetSec);
        if (both > 0) share.set(n.speakerLabel!, (share.get(n.speakerLabel!) ?? 0) + both);
      }
    }
    const top = [...share].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (top && (top !== "Me" || old === "Me")) give(top, name.trim());
  }
  // The user's own name must not go to somebody else
  const mine = me ? soundOf(o.people.get(me)?.name ?? "") : "";
  for (const [who, p] of o.people) {
    const to = label.get(who);
    if (!to || to === "Me" || !p.name || soundOf(p.name) === mine || !nameFits(p.name, who, o.turns)) continue;
    // On a call, a name that only the others say is most likely the user's own
    if (isCall && !o.turns.some((t) => t.who === me && plainWords(t.text).some((w) => plainWords(p.name).includes(w)))) continue;
    give(to, p.name);
  }
  return { lines, replaced: replaced.map((l) => l.id), speakerMap, people: label.size };
}
