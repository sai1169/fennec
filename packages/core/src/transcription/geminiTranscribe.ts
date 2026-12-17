import type {
  DiarizedTurn,
  MeetingChunkTranscriptionResult,
  ScriptMode,
  SpeakerChannel,
  SpeakerRosterEntry,
  TranscriptionResult,
  WordTiming,
} from "../types.js";
import { uint8ArrayToBase64 } from "./base64.js";
import { ProviderUnavailableError, RateLimitError, TranscriptionError } from "./errors.js";
import { geminiKeyPool } from "./geminiKeyPool.js";
import { normalizeTranscriptText } from "./prompts.js";

const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";

/**
 * Empirically verified BCP-47 hint list for Indian multilingual speech (English + Hindi + Telugu).
 * Passing all three prevents `gemini-transcribe-1` from locking onto a single dominant language
 * and dropping utterances in the other languages during code-switched conversations.
 */
export const DEFAULT_TRANSCRIBE_LANGUAGE_CODES = ["en-IN", "hi-IN", "te-IN"] as const;

export function isGeminiTranscribeBatchModel(model: string | undefined | null): boolean {
  const m = (model ?? "").toLowerCase().trim();
  return m.includes("transcribe") && !m.includes("live");
}

export interface InteractionsWordAnnotation {
  text?: string;
  start_offset?: string | number;
  end_offset?: string | number;
  speaker?: string;
  type?: string;
}

export interface InteractionsResponse {
  id?: string;
  status?: string;
  model?: string;
  steps?: Array<{
    content?: Array<{
      text?: string;
      annotations?: InteractionsWordAnnotation[];
    }>;
  }>;
  usage?: {
    total_tokens?: number;
    total_input_tokens?: number;
    total_output_tokens?: number;
  };
}

function normalizeInteractionsAudioMime(mimeType: string): string {
  const base = mimeType.split(";")[0].trim().toLowerCase();
  if (
    base === "audio/wav" ||
    base === "audio/webm" ||
    base === "audio/ogg" ||
    base === "audio/mp4" ||
    base === "audio/mpeg" ||
    base === "audio/mp3" ||
    base === "audio/flac" ||
    base === "audio/aac"
  ) {
    return base;
  }
  return "audio/wav";
}

export function parseOffsetSeconds(raw?: string | number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(0, raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().replace(/s$/i, "");
    const parsed = Number.parseFloat(trimmed);
    if (Number.isFinite(parsed)) {
      return Math.max(0, parsed);
    }
  }
  return 0;
}

/**
 * Calls Google AI Studio `/v1beta/interactions` with automatic multi-key pool rotation,
 * per-(key, model) quota buckets, global 403/401 dead-key auto-skip, and fast 503 failover.
 */
export async function callGeminiInteractions(opts: {
  apiKey: string;
  model: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<InteractionsResponse> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const keyOrder = geminiKeyPool.getOrderedKeys(opts.apiKey, opts.model);
  if (keyOrder.length === 0) {
    throw new ProviderUnavailableError("gemini", "Gemini API key is not configured.", false);
  }

  const timeoutMs = opts.timeoutMs ?? 25_000;
  let lastError: TranscriptionError | null = null;
  let consecutiveModel503 = 0;

  for (let keyIdx = 0; keyIdx < keyOrder.length; keyIdx++) {
    const activeKey = keyOrder[keyIdx];
    const hasMoreKeys = keyIdx < keyOrder.length - 1;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetchFn(GEMINI_INTERACTIONS_URL, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": activeKey,
        },
        body: JSON.stringify({
          model: opts.model,
          ...opts.payload,
        }),
      });
    } catch (err) {
      clearTimeout(timer);
      const isAbort =
        err instanceof Error && (err.name === "AbortError" || /abort|timed?\s*out/i.test(err.message));
      if (isAbort) {
        geminiKeyPool.markFailure(activeKey, 408, 15, opts.model);
        lastError = new TranscriptionError(
          `Gemini Transcribe request timed out after ${Math.round(timeoutMs / 1000)}s (${opts.model}).`,
          "gemini",
          true,
          408
        );
        if (hasMoreKeys) continue;
        throw lastError;
      }
      throw new ProviderUnavailableError(
        "gemini",
        `Network error reaching Gemini Transcribe API: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 429) {
      const retryAfterHeader = response.headers.get("retry-after");
      const retryAfterSec = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : 60;
      const safeRetry = Number.isFinite(retryAfterSec) ? retryAfterSec : 60;
      const errorBody = await response.text().catch(() => "");
      geminiKeyPool.markFailure(activeKey, 429, safeRetry, opts.model);
      lastError = new RateLimitError(
        "gemini",
        `Gemini Transcribe rate limit hit (429): ${errorBody.slice(0, 200)}`,
        safeRetry
      );
      if (hasMoreKeys) continue;
      throw lastError;
    }

    if (response.status === 403 || response.status === 401) {
      const errorBody = await response.text().catch(() => "");
      geminiKeyPool.markFailure(activeKey, response.status, 1800, opts.model);
      lastError = new TranscriptionError(
        `Gemini Transcribe auth/project error (${response.status}): ${errorBody.slice(0, 240)}`,
        "gemini",
        false,
        response.status
      );
      if (hasMoreKeys) continue;
      throw lastError;
    }

    if (response.status === 503 || response.status === 500 || response.status === 408) {
      const errorBody = await response.text().catch(() => "");
      geminiKeyPool.markFailure(activeKey, response.status, response.status === 503 ? 35 : 15, opts.model);
      lastError = new TranscriptionError(
        `Gemini Transcribe transient error (${response.status}): ${errorBody.slice(0, 240)}`,
        "gemini",
        true,
        response.status
      );
      if (response.status === 503) {
        consecutiveModel503 += 1;
        // 503 ("high demand") is a model-wide spike — cool down remaining keys for this model after 2 hits
        // so the router immediately cascades to gemini-3.6-flash / flash-lite instead of wasting 35s!
        if (consecutiveModel503 >= 2) {
          for (const k of keyOrder) {
            geminiKeyPool.markFailure(k, 503, 35, opts.model);
          }
          throw lastError;
        }
      }
      if (hasMoreKeys) continue;
      throw lastError;
    }

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new TranscriptionError(
        `Gemini Transcribe API error (${response.status}): ${errorBody.slice(0, 300)}`,
        "gemini",
        response.status >= 500,
        response.status
      );
    }

    const parsed = (await response.json()) as InteractionsResponse;
    if (!Array.isArray(parsed?.steps)) {
      throw new TranscriptionError(
        `Gemini Transcribe API returned unexpected payload without steps (${opts.model}).`,
        "gemini",
        true,
        502
      );
    }
    geminiKeyPool.markSuccess(activeKey, opts.model);
    return parsed;
  }

  throw lastError ?? new ProviderUnavailableError("gemini", "All Gemini keys failed.", true);
}

function joinTokensCleanly(words: string[]): string {
  let out = "";
  for (const raw of words) {
    const w = raw.trim();
    if (!w) continue;
    if (!out) {
      out = w;
    } else if (/^[,.;:!?।॥)\]}]+$/.test(w)) {
      out += w;
    } else {
      out += ` ${w}`;
    }
  }
  return out.trim();
}

function mapRawSpeakerLabel(
  rawSpeaker: string | undefined,
  speakerIdToLabel: Map<string, string>,
  forceMe: boolean
): string {
  if (forceMe) return "Me";
  const key = (rawSpeaker || "spk:0").trim().toLowerCase();
  const existing = speakerIdToLabel.get(key);
  if (existing) return existing;

  const numMatch = key.match(/(\d+)$/);
  const label = numMatch
    ? `Speaker ${Number.parseInt(numMatch[1], 10) + 1}`
    : `Speaker ${speakerIdToLabel.size + 1}`;
  speakerIdToLabel.set(key, label);
  return label;
}

/**
 * Converts `gemini-transcribe-1` word-level annotations (`spk:0`, `spk:1`, `start_offset`, `end_offset`)
 * into clean speaker-diarized `DiarizedTurn[]` entries with exact timestamps.
 */
export function buildDiarizedTurnsFromInteractions(opts: {
  response: InteractionsResponse;
  speakerChannel: SpeakerChannel;
  chunkStartOffsetSec: number;
  chunkDurationSec: number;
  speakerRoster?: SpeakerRosterEntry[];
}): { turns: DiarizedTurn[]; speakerRoster: SpeakerRosterEntry[] } {
  const forceMe = opts.speakerChannel === "me";
  const maxDur = Math.max(1, opts.chunkDurationSec || 20);
  const remoteRoster: SpeakerRosterEntry[] = forceMe
    ? []
    : (opts.speakerRoster ?? [])
        .filter((r) => r.label.trim().toLowerCase() !== "me")
        .map((r) => ({ ...r }));

  const blocks = (opts.response.steps ?? []).flatMap((s) => s.content ?? []);
  const wordAnns = blocks
    .flatMap((b) => b.annotations ?? [])
    .filter((a) => (!a.type || a.type === "word_info") && Boolean(a.text?.trim()));

  const speakerIdToLabel = new Map<string, string>();
  const turns: DiarizedTurn[] = [];

  if (wordAnns.length > 0) {
    let curLabel = "";
    let curStart = 0;
    let curEnd = 0;
    let curWords: string[] = [];
    let curTimings: WordTiming[] = [];

    const flushTurn = () => {
      const joined = joinTokensCleanly(curWords);
      const norm = normalizeTranscriptText(joined);
      if (!norm.isSilence && norm.text) {
        const clampedStart = Math.max(0, Math.min(maxDur, curStart));
        const clampedEnd = Math.max(clampedStart + 0.3, Math.min(maxDur + 5, curEnd));
        turns.push({
          startOffsetSec: Math.round((opts.chunkStartOffsetSec + clampedStart) * 10) / 10,
          endOffsetSec: Math.round((opts.chunkStartOffsetSec + clampedEnd) * 10) / 10,
          speakerLabel: curLabel || (forceMe ? "Me" : "Speaker 1"),
          text: norm.text,
          words: curTimings.length > 0 ? curTimings.slice(0, 350) : undefined,
        });
      }
      curWords = [];
      curTimings = [];
    };

    for (const w of wordAnns) {
      const label = mapRawSpeakerLabel(w.speaker, speakerIdToLabel, forceMe);
      const wStart = parseOffsetSeconds(w.start_offset);
      const wEnd = Math.max(wStart + 0.05, parseOffsetSeconds(w.end_offset));
      const longPauseGap = curWords.length > 0 && wStart - curEnd >= 2.2;

      if (curWords.length > 0 && (label !== curLabel || longPauseGap)) {
        flushTurn();
      }

      if (curWords.length === 0) {
        curLabel = label;
        curStart = wStart;
        curEnd = wEnd;
      } else {
        curEnd = Math.max(curEnd, wEnd);
      }
      const token = w.text!.trim();
      curWords.push(token);
      curTimings.push({
        w: token,
        s: Math.round((opts.chunkStartOffsetSec + Math.max(0, Math.min(maxDur, wStart))) * 100) / 100,
        e: Math.round((opts.chunkStartOffsetSec + Math.max(0.05, Math.min(maxDur + 5, wEnd))) * 100) / 100,
      });
    }
    if (curWords.length > 0) {
      flushTurn();
    }
  } else {
    // Fallback if model returned plain text without word annotations
    const combinedText = blocks
      .map((b) => b.text?.trim() ?? "")
      .filter(Boolean)
      .join(" ")
      .trim();
    const norm = normalizeTranscriptText(combinedText);
    if (!norm.isSilence && norm.text) {
      turns.push({
        startOffsetSec: Math.round(opts.chunkStartOffsetSec * 10) / 10,
        endOffsetSec: Math.round((opts.chunkStartOffsetSec + maxDur) * 10) / 10,
        speakerLabel: forceMe ? "Me" : "Speaker 1",
        text: norm.text,
      });
    }
  }

  if (!forceMe) {
    for (const t of turns) {
      if (!remoteRoster.some((r) => r.label.toLowerCase() === t.speakerLabel.toLowerCase())) {
        remoteRoster.push({ label: t.speakerLabel });
      }
    }
  }

  return { turns, speakerRoster: remoteRoster };
}

/**
 * Dedicated ASR meeting chunk transcriber powered by Google's `gemini-transcribe-1`
 * via `/v1beta/interactions` (word-level timestamps, speaker diarization up to 8 speakers,
 * custom vocabulary biasing up to 1,000 terms, and simultaneous En + Hi + Te code-switching).
 */
export async function transcribeMeetingChunkWithGeminiTranscribe1(opts: {
  apiKey: string;
  model?: string;
  audioBytes: Uint8Array;
  mimeType: string;
  speakerChannel: SpeakerChannel;
  chunkStartOffsetSec: number;
  chunkDurationSec: number;
  scriptMode: ScriptMode;
  customVocabulary?: string[];
  speakerRoster?: SpeakerRosterEntry[];
  languageCodes?: string[];
  fetchImpl?: typeof fetch;
}): Promise<MeetingChunkTranscriptionResult> {
  const started = Date.now();
  const model = opts.model?.trim() || "gemini-transcribe-1";
  const forceMe = opts.speakerChannel === "me";
  const base64Audio = uint8ArrayToBase64(opts.audioBytes);

  const modeConfig: Record<string, unknown> = {
    type: "verbatim",
    timestamp_granularities: ["word"],
    ...(forceMe ? {} : { diarization_mode: "speaker" }),
  };

  const transcriptionConfig: Record<string, unknown> = {
    language_codes:
      opts.languageCodes && opts.languageCodes.length > 0
        ? opts.languageCodes
        : [...DEFAULT_TRANSCRIBE_LANGUAGE_CODES],
    mode: modeConfig,
    ...(opts.customVocabulary && opts.customVocabulary.length > 0
      ? { custom_vocabulary: opts.customVocabulary.slice(0, 1000) }
      : {}),
  };

  const response = await callGeminiInteractions({
    apiKey: opts.apiKey,
    model,
    timeoutMs: 45_000,
    fetchImpl: opts.fetchImpl,
    payload: {
      input: [
        {
          type: "audio",
          data: base64Audio,
          mime_type: normalizeInteractionsAudioMime(opts.mimeType),
        },
      ],
      generation_config: {
        transcription_config: transcriptionConfig,
      },
    },
  });

  const { turns, speakerRoster } = buildDiarizedTurnsFromInteractions({
    response,
    speakerChannel: opts.speakerChannel,
    chunkStartOffsetSec: opts.chunkStartOffsetSec,
    chunkDurationSec: opts.chunkDurationSec,
    speakerRoster: opts.speakerRoster,
  });

  return {
    turns,
    speakerRoster,
    provider: "gemini",
    scriptMode: opts.scriptMode,
    latencyMs: Date.now() - started,
    modelUsed: model,
    isSilence: turns.length === 0,
  };
}

/**
 * Smart dictation via `gemini-transcribe-1` (`mode: { type: "smart" }`), natively removing
 * filler words and applying spoken self-corrections (e.g. "10pm, no, 9am" -> "9:00 AM")
 * across English, Hindi, and Telugu in a single pass.
 */
export async function transcribeDictationSmartWithGeminiTranscribe1(opts: {
  apiKey: string;
  model?: string;
  audioBytes: Uint8Array;
  mimeType: string;
  scriptMode: ScriptMode;
  customVocabulary?: string[];
  languageCodes?: string[];
  fetchImpl?: typeof fetch;
}): Promise<TranscriptionResult> {
  const started = Date.now();
  const model = opts.model?.trim() || "gemini-transcribe-1";
  const base64Audio = uint8ArrayToBase64(opts.audioBytes);

  const response = await callGeminiInteractions({
    apiKey: opts.apiKey,
    model,
    timeoutMs: 30_000,
    fetchImpl: opts.fetchImpl,
    payload: {
      input: [
        {
          type: "audio",
          data: base64Audio,
          mime_type: normalizeInteractionsAudioMime(opts.mimeType),
        },
      ],
      generation_config: {
        transcription_config: {
          language_codes:
            opts.languageCodes && opts.languageCodes.length > 0
              ? opts.languageCodes
              : [...DEFAULT_TRANSCRIBE_LANGUAGE_CODES],
          mode: { type: "smart" },
          ...(opts.customVocabulary && opts.customVocabulary.length > 0
            ? { custom_vocabulary: opts.customVocabulary.slice(0, 1000) }
            : {}),
        },
      },
    },
  });

  const rawText = (response.steps ?? [])
    .flatMap((s) => s.content ?? [])
    .map((c) => c.text?.trim() ?? "")
    .filter(Boolean)
    .join(" ")
    .trim();

  const normalized = normalizeTranscriptText(rawText);
  return {
    text: normalized.text,
    isSilence: normalized.isSilence,
    provider: "gemini",
    scriptMode: opts.scriptMode,
    latencyMs: Date.now() - started,
  };
}
