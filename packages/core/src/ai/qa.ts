import type {
  QAAnswer,
  QACitation,
  RecordingSession,
  TranscriptSegment,
} from "../types.js";
import { callGeminiGenerateContent } from "../transcription/gemini.js";

export interface SearchableSegment {
  session: RecordingSession;
  segment: TranscriptSegment;
  score: number;
}

const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "is", "are", "was", "were", "be", "been",
  "in", "on", "at", "to", "for", "of", "with", "about", "what", "when", "where",
  "who", "how", "did", "do", "does", "we", "i", "you", "they", "he", "she", "it",
  "this", "that", "my", "our", "me", "say", "said", "talk", "talked", "meeting",
]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

/**
 * Pure client-side BM25 + recency hybrid retrieval across all synced transcripts.
 * Requires $0 paid vector DB infrastructure while scaling cleanly to tens of thousands of segments.
 */
export function retrieveRelevantSegments(opts: {
  query: string;
  sessions: RecordingSession[];
  segments: TranscriptSegment[];
  limit?: number;
  fromTimeMs?: number;
  toTimeMs?: number;
}): SearchableSegment[] {
  const { query, sessions, segments, limit = 16, fromTimeMs, toTimeMs } = opts;
  const sessionMap = new Map(sessions.map((s) => [s.id, s]));

  const filtered = segments.filter((seg) => {
    if (fromTimeMs !== undefined && seg.recordedAt < fromTimeMs) return false;
    if (toTimeMs !== undefined && seg.recordedAt > toTimeMs) return false;
    return sessionMap.has(seg.sessionId) && seg.text.trim().length > 0;
  });

  if (filtered.length === 0) return [];

  const queryTerms = tokenize(query);
  if (queryTerms.length === 0) {
    // Fallback to most recent segments when query has only stop words (e.g. "what did we talk about?")
    return [...filtered]
      .sort((a, b) => b.recordedAt - a.recordedAt)
      .slice(0, limit)
      .map((segment) => ({
        session: sessionMap.get(segment.sessionId)!,
        segment,
        score: 1,
      }));
  }

  const docs = filtered.map((segment) => {
    const session = sessionMap.get(segment.sessionId)!;
    const tokens = tokenize(`${session.title} ${session.tags.join(" ")} ${segment.text}`);
    const freq = new Map<string, number>();
    for (const t of tokens) {
      freq.set(t, (freq.get(t) ?? 0) + 1);
    }
    return { segment, session, tokens, freq };
  });

  const N = docs.length;
  const avgDocLen = docs.reduce((acc, d) => acc + d.tokens.length, 0) / Math.max(1, N);
  const docFreq = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const d of docs) {
      if (d.freq.has(term) || d.tokens.some((tok) => tok.startsWith(term))) {
        count++;
      }
    }
    docFreq.set(term, count);
  }

  const k1 = 1.5;
  const b = 0.75;
  const newestTime = Math.max(...docs.map((d) => d.segment.recordedAt));

  const scored: SearchableSegment[] = docs.map((d) => {
    let bm25 = 0;
    const dl = d.tokens.length || 1;
    for (const term of queryTerms) {
      const df = docFreq.get(term) ?? 0;
      if (df === 0) continue;
      let tf = d.freq.get(term) ?? 0;
      if (tf === 0) {
        // Light prefix match boost for romanized Hindi/Telugu inflections
        for (const [tok, c] of d.freq.entries()) {
          if (tok.startsWith(term)) {
            tf += c * 0.6;
          }
        }
      }
      if (tf === 0) continue;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      bm25 += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgDocLen))));
    }

    // Gentle recency tie-breaker (up to +0.15 for very recent segments)
    const ageDays = Math.max(0, (newestTime - d.segment.recordedAt) / (1000 * 60 * 60 * 24));
    const recencyBoost = 0.15 / (1 + ageDays / 7);
    const score = bm25 > 0 ? bm25 + recencyBoost : 0;

    return { session: d.session, segment: d.segment, score };
  });

  const nonZero = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score);
  if (nonZero.length > 0) {
    return nonZero.slice(0, limit);
  }

  // If no exact lexical hits (e.g., translated/conceptual query), supply the latest segments
  return [...scored]
    .sort((a, b) => b.segment.recordedAt - a.segment.recordedAt)
    .slice(0, limit);
}

export async function askRecordings(opts: {
  apiKey: string;
  model: string;
  question: string;
  sessions: RecordingSession[];
  segments: TranscriptSegment[];
  fromTimeMs?: number;
  toTimeMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<QAAnswer> {
  const retrieved = retrieveRelevantSegments({
    query: opts.question,
    sessions: opts.sessions,
    segments: opts.segments,
    fromTimeMs: opts.fromTimeMs,
    toTimeMs: opts.toTimeMs,
    limit: 18,
  });

  if (retrieved.length === 0) {
    return {
      answer: "I couldn't find any transcript recordings yet. Start recording a session first!",
      citations: [],
    };
  }

  const contextLines = retrieved.map((item, idx) => {
    const dt = new Date(item.segment.recordedAt).toLocaleString();
    const baseSpk =
      item.segment.speakerLabel?.trim() ||
      (item.segment.speaker === "me"
        ? "Me"
        : item.segment.speaker === "others"
        ? "Others"
        : "Speaker");
    const spk = item.session.speakerMap?.[baseSpk]?.trim() || baseSpk;
    return `[#${idx + 1}] (${dt} | Session: "${item.session.title}" | ${spk}): ${item.segment.text}`;
  });

  const prompt = [
    "You are a personal memory assistant answering questions strictly from the user's recorded lifelog and meeting transcripts.",
    "Transcripts may include Romanized Hindi/Telugu mixed with English—understand them naturally and reply clearly in English.",
    "Cite sources inline using [#1], [#2], etc. matching the snippet numbers below.",
    "If the answer is not present in the provided transcripts, say so honestly without inventing facts.",
    "Return JSON: { \"answer\": string, \"citedIndices\": number[] }",
    "",
    `User question: ${opts.question}`,
    "",
    "Transcript snippets:",
    ...contextLines,
  ].join("\n");

  const raw = await callGeminiGenerateContent({
    apiKey: opts.apiKey,
    model: opts.model,
    responseMimeType: "application/json",
    temperature: 0.2,
    disableThinking: true,
    parts: [{ text: prompt }],
    fetchImpl: opts.fetchImpl,
  });

  const parsed = JSON.parse(raw) as { answer?: string; citedIndices?: number[] };
  const citedSet = new Set((parsed.citedIndices ?? []).filter((n) => n >= 1 && n <= retrieved.length));

  const citations: QACitation[] = Array.from(citedSet).map((oneBased) => {
    const item = retrieved[oneBased - 1];
    return {
      sessionId: item.session.id,
      sessionTitle: item.session.title,
      segmentId: item.segment.id,
      recordedAt: item.segment.recordedAt,
      speaker: item.segment.speaker,
      excerpt: item.segment.text.slice(0, 180),
    };
  });

  return {
    answer: parsed.answer?.trim() || "No answer could be generated.",
    citations,
  };
}
