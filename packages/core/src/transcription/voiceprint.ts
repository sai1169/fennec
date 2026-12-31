/**
 * On-device voiceprints for keeping "Speaker 1" the same person across a whole meeting.
 *
 * The transcription model labels speakers from scratch in every chunk, so its `spk:0` can be a
 * different person each time. A voiceprint summarises how a voice sounds (spectral shape and
 * pitch) and lets each chunk's speakers be matched to the people already heard.
 */

const RATE = 16000;
const FRAME = 400;
const HOP = 160;
const FFT = 512;
const MELS = 26;
const CEPS = 18;
const FLOOR_BELOW_PEAK = 3e-3;
/** The average of each cepstral coefficient, then log-pitch. */
export const VOICEPRINT_SIZE = CEPS + 1;

let tables: { window: Float32Array; mel: Array<{ from: number; w: number[] }>; dct: Float32Array[] } | null =
  null;

function getTables() {
  if (tables) return tables;
  const window = new Float32Array(FRAME);
  for (let i = 0; i < FRAME; i++) window[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FRAME - 1));
  const toMel = (hz: number) => 2595 * Math.log10(1 + hz / 700);
  const toHz = (mel: number) => 700 * (10 ** (mel / 2595) - 1);
  // 120 Hz to 7 kHz: drops mains hum and the band low-bitrate AAC removes.
  const lo = toMel(120);
  const hi = toMel(7000);
  const edges = Array.from({ length: MELS + 2 }, (_, i) => (toHz(lo + ((hi - lo) * i) / (MELS + 1)) * FFT) / RATE);
  const mel = Array.from({ length: MELS }, (_, m) => {
    const [a, b, c] = [edges[m], edges[m + 1], edges[m + 2]];
    const from = Math.max(1, Math.ceil(a));
    const w: number[] = [];
    for (let k = from; k <= Math.min(FFT / 2, Math.floor(c)); k++) {
      w.push(k <= b ? (k - a) / (b - a) : (c - k) / (c - b));
    }
    return { from, w };
  });
  const dct = Array.from({ length: CEPS }, (_, c) => {
    const row = new Float32Array(MELS);
    for (let m = 0; m < MELS; m++) row[m] = Math.cos((Math.PI * (c + 1) * (m + 0.5)) / MELS);
    return row;
  });
  tables = { window, mel, dct };
  return tables;
}

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

/** Autocorrelation pitch in Hz, or 0 for unvoiced frames. */
function framePitch(pcm: Float32Array, at: number): number {
  const N = 640;
  if (at + N + 230 > pcm.length) return 0;
  let e0 = 0;
  for (let i = 0; i < N; i += 2) e0 += pcm[at + i] * pcm[at + i];
  if (e0 < 1e-6) return 0;
  let best = 0;
  let bestLag = 0;
  const scores = new Float32Array(231);
  for (let lag = 40; lag <= 230; lag++) {
    let c = 0;
    let e = 0;
    for (let i = 0; i < N; i += 2) {
      const y = pcm[at + i + lag];
      c += pcm[at + i] * y;
      e += y * y;
    }
    scores[lag] = c / Math.sqrt(e0 * e + 1e-12);
    if (scores[lag] > best) {
      best = scores[lag];
      bestLag = lag;
    }
  }
  if (best < 0.55) return 0;
  // Prefer the shortest period that is nearly as strong, which avoids octave-down errors.
  for (let lag = 40; lag < bestLag; lag++) {
    if (scores[lag] > best * 0.92 && scores[lag] >= scores[lag - 1] && scores[lag] >= (scores[lag + 1] ?? 0)) {
      return RATE / lag;
    }
  }
  return RATE / bestLag;
}

export interface Voiceprint {
  voice: number[];
  /** Seconds of actual speech measured. */
  sec: number;
}

function melPowers(pcm: Float32Array, at: number, re: Float64Array, im: Float64Array, out: Float64Array): void {
  const { window, mel } = getTables();
  re.fill(0);
  im.fill(0);
  for (let i = 0; i < FRAME; i++) re[i] = (pcm[at + i] - 0.97 * pcm[at + i - 1]) * window[i];
  fft(re, im);
  for (let m = 0; m < MELS; m++) {
    let e = 0;
    const { from, w } = mel[m];
    for (let k = 0; k < w.length; k++) e += w[k] * (re[from + k] ** 2 + im[from + k] ** 2);
    out[m] = e;
  }
}

/** Average spectrum of the quietest moments, so room and line noise can be subtracted. */
function noiseFloor(pcm: Float32Array, re: Float64Array, im: Float64Array): Float64Array {
  const floor = new Float64Array(MELS);
  const frames: Array<{ at: number; e: number }> = [];
  for (let at = 1; at + FRAME < pcm.length; at += FRAME) {
    let e = 0;
    for (let i = 0; i < FRAME; i += 2) e += pcm[at + i] * pcm[at + i];
    // Pure digital silence says nothing about the noise under the speech.
    if (e > 1e-9) frames.push({ at, e });
  }
  frames.sort((a, b) => a.e - b.e);
  const quiet = frames.slice(0, Math.min(40, Math.floor(frames.length * 0.08)));
  if (quiet.length === 0) return floor;
  const one = new Float64Array(MELS);
  for (const f of quiet) {
    melPowers(pcm, f.at, re, im, one);
    for (let m = 0; m < MELS; m++) floor[m] += one[m] / quiet.length;
  }
  return floor;
}

/** Measures a voice from 16 kHz mono audio limited to `spans` (seconds). Null if there is too little. */
export function computeVoiceprint(
  pcm: Float32Array,
  spans: Array<{ start: number; end: number }>
): Voiceprint | null {
  const { dct } = getTables();
  const starts: number[] = [];
  const energies: number[] = [];
  for (const s of spans) {
    const end = Math.min(pcm.length, Math.round(s.end * RATE)) - FRAME;
    for (let at = Math.max(1, Math.round(s.start * RATE)); at < end; at += HOP) {
      let e = 0;
      for (let i = 0; i < FRAME; i += 2) e += pcm[at + i] * pcm[at + i];
      starts.push(at);
      energies.push(e);
    }
  }
  if (starts.length < 40) return null;
  const loud = [...energies].sort((a, b) => a - b)[Math.floor(energies.length * 0.9)];
  const floor = Math.max(1e-6, loud * 0.02);

  const sum = new Float64Array(CEPS);
  const re = new Float64Array(FFT);
  const im = new Float64Array(FFT);
  const logMel = new Float64Array(MELS);
  const noise = noiseFloor(pcm, re, im);
  const pitches: number[] = [];
  let used = 0;
  for (let f = 0; f < starts.length; f++) {
    if (energies[f] < floor) continue;
    const at = starts[f];
    melPowers(pcm, at, re, im, logMel);
    let peak = 1e-9;
    for (let m = 0; m < MELS; m++) {
      logMel[m] = Math.max(0, logMel[m] - noise[m]);
      if (logMel[m] > peak) peak = logMel[m];
    }
    // Bands far below the loudest one are mostly noise and codec loss, so they are levelled off.
    for (let m = 0; m < MELS; m++) logMel[m] = Math.log(logMel[m] + peak * FLOOR_BELOW_PEAK);
    for (let c = 0; c < CEPS; c++) {
      let v = 0;
      for (let m = 0; m < MELS; m++) v += logMel[m] * dct[c][m];
      sum[c] += v;
    }
    used += 1;
    if (used % 4 === 0) {
      const hz = framePitch(pcm, at);
      if (hz > 0) pitches.push(hz);
    }
  }
  if (used < 40) return null;
  const voice: number[] = [];
  for (let c = 0; c < CEPS; c++) voice.push(sum[c] / used);
  pitches.sort((a, b) => a - b);
  voice.push(pitches.length >= 5 ? Math.log(pitches[pitches.length >> 1]) : 0);
  return { voice: voice.map((v) => Math.round(v * 1000) / 1000), sec: (used * HOP) / RATE };
}

/** Typical variation of each value within one person, measured from clean to noisy speech. */
const SPREAD = [
  5.54, 2.17, 2.36, 1.53, 1.24, 1.19, 0.95, 0.95, 0.98, 0.82, 0.75, 0.85, 0.74, 0.6, 0.59, 0.65, 0.56, 0.53,
  // Real people move their pitch far more than the synthetic voices this was measured on.
  0.1,
];
/** At or below this distance two voiceprints are treated as the same person. */
export const SAME_VOICE_DISTANCE = 1.7;
/**
 * Only a voice this different from everyone heard so far counts as somebody new. In real meetings
 * one person varies by up to 2.5 from part to part, and a wrong newcomer is never taken back: with
 * a single limit of 1.55, a talk between two people ended with 12 speakers.
 */
const NEW_VOICE_DISTANCE = 2.6;
/** Less speech than this is too little to declare that somebody new has joined. */
const MIN_NEW_SPEAKER_SEC = 3;
const MAX_PROFILE_SEC = 60;

export function voiceDistance(a: number[], b: number[]): number {
  if (a.length !== VOICEPRINT_SIZE || b.length !== VOICEPRINT_SIZE) return Infinity;
  let sum = 0;
  let n = 0;
  for (let i = 0; i < VOICEPRINT_SIZE; i++) {
    // A pitch of 0 means it could not be measured.
    if (i === VOICEPRINT_SIZE - 1 && (a[i] === 0 || b[i] === 0)) continue;
    // Capping one value keeps a single odd measurement from deciding the match.
    sum += Math.min(36, ((a[i] - b[i]) / SPREAD[i]) ** 2);
    n += 1;
  }
  return Math.sqrt(sum / n);
}

interface RosterVoice {
  label: string;
  notes?: string;
  voice?: number[];
  voiceSec?: number;
}

/**
 * Maps one chunk's speaker labels onto the people already heard in this meeting.
 * Two labels in the same chunk stay two people. This is a good guess while recording; the transcript written after
 * the meeting (ai/finalTranscript.ts) listens to everything again and has the last word.
 */
export function matchSpeakersToRoster(
  speakers: Array<{ label: string; print: Voiceprint | null }>,
  roster: RosterVoice[]
): { labels: Map<string, string>; roster: RosterVoice[] } {
  const next = roster.map((r) => ({ ...r }));
  const labels = new Map<string, string>();
  const taken = new Set<string>();
  const accept = (label: string, entry: RosterVoice, print: Voiceprint | null) => {
    labels.set(label, entry.label);
    taken.add(entry.label);
    if (!print) return;
    const had = entry.voice ? Math.min(MAX_PROFILE_SEC, entry.voiceSec ?? 0) : 0;
    const total = had + print.sec;
    const noPitch = print.voice[VOICEPRINT_SIZE - 1] === 0;
    entry.voice = print.voice.map((v, i) => {
      const old = entry.voice?.[i];
      if (old === undefined || had === 0) return v;
      if (i === VOICEPRINT_SIZE - 1 && (noPitch || old === 0)) return old || v;
      return Math.round(((old * had + v * print.sec) / total) * 1000) / 1000;
    });
    entry.voiceSec = Math.round(Math.min(MAX_PROFILE_SEC, total) * 10) / 10;
  };

  const pairs = speakers
    .flatMap((s) =>
      next.flatMap((r) =>
        s.print && r.voice ? [{ s, r, d: voiceDistance(s.print.voice, r.voice) }] : []
      )
    )
    .sort((a, b) => a.d - b.d);
  for (const { s, r, d } of pairs) {
    if (d > SAME_VOICE_DISTANCE) break;
    if (!labels.has(s.label) && !taken.has(r.label)) accept(s.label, r, s.print);
  }

  for (const s of speakers) {
    if (labels.has(s.label)) continue;
    // A meeting recorded before voiceprints existed: adopt the matching label once.
    const legacy = next.find((r) => !r.voice && !taken.has(r.label) && r.label === s.label);
    if (legacy) {
      accept(s.label, legacy, s.print);
      continue;
    }
    const closest = pairs.find((p) => p.s === s && !taken.has(p.r.label));
    // Two people in one part are the best evidence there is that the second one is real
    const second = next.length === 1 && taken.size === 1;
    const isNew = s.print && s.print.sec >= MIN_NEW_SPEAKER_SEC && (second || !closest || closest.d > NEW_VOICE_DISTANCE);
    if (!isNew) {
      const nearest =
        closest?.r ??
        // Prefer someone who is not in this part yet, then whoever has talked the most
        [...next].sort(
          (a, b) => Number(taken.has(a.label)) - Number(taken.has(b.label)) || (b.voiceSec ?? 0) - (a.voiceSec ?? 0)
        )[0];
      if (nearest) {
        // Too short to be sure, so it must not change what we know about that person's voice.
        accept(s.label, nearest, null);
        continue;
      }
    }
    const highest = next.reduce((m, r) => Math.max(m, Number(/^speaker (\d+)$/i.exec(r.label)?.[1] ?? 0)), 0);
    const entry: RosterVoice = { label: `Speaker ${highest + 1}` };
    next.push(entry);
    accept(s.label, entry, s.print);
  }
  return { labels, roster: next };
}

/** Rewrites the speaker labels of one transcribed chunk so they stay stable across the meeting. */
export function stabilizeTurnSpeakers<
  T extends { speakerLabel: string; startOffsetSec: number; endOffsetSec: number },
>(opts: {
  turns: T[];
  pcm16k: Float32Array;
  chunkStartOffsetSec: number;
  roster: RosterVoice[];
}): { turns: T[]; roster: RosterVoice[] } {
  const isMe = (label: string) => label.trim().toLowerCase() === "me";
  const spans = new Map<string, Array<{ start: number; end: number }>>();
  for (const t of opts.turns) {
    if (isMe(t.speakerLabel)) continue;
    const list = spans.get(t.speakerLabel) ?? [];
    list.push({
      start: Math.max(0, t.startOffsetSec - opts.chunkStartOffsetSec),
      end: Math.max(0, t.endOffsetSec - opts.chunkStartOffsetSec),
    });
    spans.set(t.speakerLabel, list);
  }
  if (spans.size === 0) return { turns: opts.turns, roster: opts.roster };
  const length = (label: string) => spans.get(label)!.reduce((sum, s) => sum + s.end - s.start, 0);
  const speakers = [...spans.keys()]
    .sort((a, b) => length(b) - length(a))
    .map((label) => ({ label, print: computeVoiceprint(opts.pcm16k, spans.get(label)!) }));
  const { labels, roster } = matchSpeakersToRoster(speakers, opts.roster);
  return {
    turns: opts.turns.map((t) => ({ ...t, speakerLabel: labels.get(t.speakerLabel) ?? t.speakerLabel })),
    roster,
  };
}
