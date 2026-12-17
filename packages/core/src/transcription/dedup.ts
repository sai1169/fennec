import type { TranscriptSegment } from "../types.js";

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

/**
 * Detects whether a `me` microphone turn is actually acoustic echo / speaker bleed
 * from a remote caller already captured on the clean `others` system audio channel.
 *
 * When recording on laptop speakers (without headphones), the mic hears remote voices
 * and would otherwise duplicate them as "Me". If >= 60% of the candidate `me` words
 * overlap with an `others` turn within ±18 seconds, we treat it as speaker bleed.
 */
export function isAcousticEchoBleed(opts: {
  candidateText: string;
  candidateStartSec: number;
  candidateEndSec: number;
  existingSegments: TranscriptSegment[];
  windowSec?: number;
}): boolean {
  const candWords = normalizeWords(opts.candidateText);
  if (candWords.length < 2) {
    return false;
  }

  // Short 2-word echoes (e.g. "okay sure" bleeding from laptop speakers) require a tight ±6s window & 100% match
  const windowSec = candWords.length === 2 ? Math.min(opts.windowSec ?? 18, 6) : (opts.windowSec ?? 18);
  const nearbyOthers = opts.existingSegments.filter(
    (s) =>
      s.speaker !== "me" &&
      s.endOffsetSec >= opts.candidateStartSec - windowSec &&
      s.startOffsetSec <= opts.candidateEndSec + windowSec
  );

  if (nearbyOthers.length === 0) return false;

  const othersWordSet = new Set<string>();
  for (const seg of nearbyOthers) {
    for (const w of normalizeWords(seg.text)) {
      othersWordSet.add(w);
    }
  }

  let matched = 0;
  for (const w of candWords) {
    if (othersWordSet.has(w)) matched++;
  }

  const containment = matched / candWords.length;
  return candWords.length === 2 ? containment >= 1.0 : containment >= 0.6;
}
