import type { TranscriptSegment } from "../types.js";

function normalizeWords(text: string): string[] {
  return text.toLowerCase().normalize("NFC").match(/[\p{L}\p{M}\p{N}]{2,}/gu) ?? [];
}

/** Length of the longest run of shared words that keeps their order. */
function sharedInOrder(a: string[], b: string[]): number {
  let prev = new Array<number>(b.length + 1).fill(0);
  for (const w of a) {
    const cur = [0];
    for (let j = 0; j < b.length; j++) {
      cur.push(w === b[j] ? prev[j] + 1 : Math.max(prev[j + 1], cur[j]));
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Detects a `me` line that is really the other side of the call, played by the laptop speakers and
 * picked up by the microphone.
 *
 * An echo repeats the same words, in the same order, at almost the same moment. All three are
 * required: people constantly reuse each other's words when replying, and those lines are real.
 */
export function isAcousticEchoBleed(opts: {
  candidateText: string;
  candidateStartSec: number;
  candidateEndSec: number;
  existingSegments: TranscriptSegment[];
  windowSec?: number;
}): boolean {
  const cand = normalizeWords(opts.candidateText);
  if (cand.length < 2) return false;
  const windowSec = opts.windowSec ?? 4;
  const others = opts.existingSegments
    .filter(
      (s) =>
        s.speaker !== "me" &&
        s.endOffsetSec >= opts.candidateStartSec - windowSec &&
        s.startOffsetSec <= opts.candidateEndSec + windowSec
    )
    .sort((a, b) => a.startOffsetSec - b.startOffsetSec)
    // Word timings narrow a long line down to what was being said at that moment.
    .flatMap((s) =>
      s.words?.length
        ? normalizeWords(
            s.words
              .filter((w) => w.e >= opts.candidateStartSec - windowSec && w.s <= opts.candidateEndSec + windowSec)
              .map((w) => w.w)
              .join(" ")
          )
        : normalizeWords(s.text)
    );
  if (others.length === 0) return false;
  // Short lines match by chance easily, so they must match completely.
  const needed = cand.length <= 3 ? 1 : cand.length <= 6 ? 0.8 : 0.65;
  return sharedInOrder(cand, others) / cand.length >= needed;
}
