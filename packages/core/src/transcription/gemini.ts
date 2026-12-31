import type {
  DiarizedTurn,
  MeetingChunkTranscriptionResult,
  ScriptMode,
  SpeakerChannel,
  SpeakerRosterEntry,
  TranscriptionResult,
} from "../types.js";
import { uint8ArrayToBase64 } from "./base64.js";
import { ProviderUnavailableError, RateLimitError, TranscriptionError } from "./errors.js";
import { extractGeminiApiKeys, geminiKeyPool } from "./geminiKeyPool.js";
import {
  buildDictationCleanupPrompt,
  buildTranscriptionPrompt,
  normalizeTranscriptText,
} from "./prompts.js";

export interface GeminiClientOptions {
  apiKey: string;
  model?: string;
  fetchImpl?: typeof fetch;
}

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";

function buildThinkingConfigCandidates(model: string): Array<Record<string, unknown> | null> {
  const m = model.toLowerCase().trim();
  // Dedicated transcription & TTS models reject thinkingConfig completely
  if (m.includes("transcribe") || m.includes("-tts")) return [null];
  // Gemini 3.1/3.5 flash-lite models default to thoughts=0 with no thinkingConfig (fastest!)
  if (/gemini-3\.\d+-flash-lite|gemini-flash-lite-latest/.test(m)) {
    return [null];
  }
  // Gemini 3.6/3.7/3.8 flash & gemini-flash-latest reject MINIMAL (HTTP 400) and default to
  // slow high thinking (~60s) if omitted — thinkingLevel: "LOW" gives thoughts=0 in ~4–6s.
  if (/gemini-(3\.[6-9]|4)|gemini-flash-latest/.test(m)) {
    return [{ thinkingLevel: "LOW" }, { thinkingLevel: "MINIMAL" }, null];
  }
  // Other Gemini 3.x models (e.g. gemini-3-flash-preview, gemini-3.5-flash): try MINIMAL → LOW → none
  if (/gemini-(3|4)(\.|-|$)/.test(m)) {
    return [{ thinkingLevel: "MINIMAL" }, { thinkingLevel: "LOW" }, null];
  }
  // Legacy Gemini 2.5 family uses thinkingBudget: 0
  if (m.includes("gemini-2.5") || m.includes("2.5-flash") || m.includes("2.5-pro")) {
    return [{ thinkingBudget: 0 }, null];
  }
  return [null];
}

export async function callGeminiGenerateContent(opts: {
  apiKey: string;
  model: string;
  parts: Array<Record<string, unknown>>;
  responseMimeType?: string;
  responseSchema?: Record<string, unknown>;
  temperature?: number;
  disableThinking?: boolean;
  /** How long the model may think. Left out, it decides itself. */
  thinkingLevel?: "LOW" | "MEDIUM" | "HIGH";
  maxOutputTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const keyOrder = geminiKeyPool.getOrderedKeys(opts.apiKey, opts.model);
  if (keyOrder.length === 0) {
    throw new ProviderUnavailableError("gemini", "Gemini API key is not configured.", false);
  }
  const timeoutMs = opts.timeoutMs ?? 28_000;

  const candidates: Array<Record<string, unknown> | null> = opts.disableThinking
    ? buildThinkingConfigCandidates(opts.model)
    : opts.thinkingLevel
      ? [{ thinkingLevel: opts.thinkingLevel }, null]
      : [null];

  const makeBody = (thinkingCfg: Record<string, unknown> | null): Record<string, unknown> => {
    const generationConfig: Record<string, unknown> = {
      temperature: opts.temperature ?? 0.1,
      ...(opts.responseMimeType ? { responseMimeType: opts.responseMimeType } : {}),
      ...(opts.responseSchema ? { responseSchema: opts.responseSchema } : {}),
      ...(opts.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens } : {}),
      ...(thinkingCfg ? { thinkingConfig: thinkingCfg } : {}),
    };

    return {
      contents: [{ role: "user", parts: opts.parts }],
      generationConfig,
    };
  };

  let lastError: TranscriptionError | null = null;
  let consecutiveModel503 = 0;

  for (let keyIdx = 0; keyIdx < keyOrder.length; keyIdx++) {
    const activeKey = keyOrder[keyIdx];
    const hasMoreKeys = keyIdx < keyOrder.length - 1;
    const url = `${GEMINI_BASE_URL}/${encodeURIComponent(
      opts.model
    )}:generateContent?key=${encodeURIComponent(activeKey)}`;

    const sendRequest = async (thinkingCfg: Record<string, unknown> | null): Promise<Response> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await fetchFn(url, {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(makeBody(thinkingCfg)),
        });
      } catch (err) {
        const isAbort =
          err instanceof Error && (err.name === "AbortError" || /abort|timed?\s*out/i.test(err.message));
        if (isAbort) {
          throw new TranscriptionError(
            `Gemini API request timed out after ${Math.round(timeoutMs / 1000)}s (${opts.model}).`,
            "gemini",
            true,
            408
          );
        }
        throw new ProviderUnavailableError(
          "gemini",
          `Network error reaching Gemini API: ${err instanceof Error ? err.message : String(err)}`,
          true
        );
      } finally {
        clearTimeout(timer);
      }
    };

    let response: Response | null = null;
    let timedOut = false;
    for (let i = 0; i < candidates.length; i++) {
      try {
        response = await sendRequest(candidates[i]);
      } catch (err) {
        if (err instanceof TranscriptionError && err.statusCode === 408) {
          geminiKeyPool.markFailure(activeKey, 408, 15, opts.model);
          lastError = err;
          timedOut = true;
          break;
        }
        throw err;
      }
      if (response.status === 400 && i < candidates.length - 1) {
        const errText = await response.text().catch(() => "");
        if (/thinking/i.test(errText)) {
          continue;
        }
        throw new TranscriptionError(
          `Gemini API error (400): ${errText.slice(0, 300)}`,
          "gemini",
          false,
          400
        );
      }
      break;
    }

    if (timedOut) {
      if (hasMoreKeys) continue;
      throw lastError ?? new TranscriptionError("Gemini API request timed out.", "gemini", true, 408);
    }

    if (!response) {
      throw new ProviderUnavailableError("gemini", "No response from Gemini API.", true);
    }

    if (response.status === 429) {
      const retryAfterHeader = response.headers.get("retry-after");
      const retryAfterSec = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : 60;
      const safeRetry = Number.isFinite(retryAfterSec) ? retryAfterSec : 60;
      const errorBody = await response.text().catch(() => "");
      geminiKeyPool.markFailure(activeKey, 429, safeRetry, opts.model);
      lastError = new RateLimitError(
        "gemini",
        `Gemini free-tier rate limit hit (429): ${errorBody.slice(0, 200)}`,
        safeRetry
      );
      if (hasMoreKeys) continue;
      throw lastError;
    }

    if (response.status === 403 || response.status === 401) {
      const errorBody = await response.text().catch(() => "");
      geminiKeyPool.markFailure(activeKey, response.status, 1800, opts.model);
      lastError = new TranscriptionError(
        `Gemini API auth/project error (${response.status}): ${errorBody.slice(0, 240)}`,
        "gemini",
        false,
        response.status
      );
      if (hasMoreKeys) continue;
      throw lastError;
    }

    if (response.status === 503 || response.status === 500 || response.status === 408) {
      const errorBody = await response.text().catch(() => "");
      geminiKeyPool.markFailure(activeKey, response.status, response.status === 503 ? 30 : 15, opts.model);
      lastError = new TranscriptionError(
        `Gemini API transient error (${response.status}): ${errorBody.slice(0, 240)}`,
        "gemini",
        true,
        response.status
      );
      if (response.status === 503) {
        consecutiveModel503 += 1;
        if (consecutiveModel503 >= 2) {
          for (const k of keyOrder) {
            geminiKeyPool.markFailure(k, 503, 30, opts.model);
          }
          throw lastError;
        }
      }
      if (hasMoreKeys) continue;
      throw lastError;
    }

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      const retryable = response.status >= 500 || response.status === 408;
      throw new TranscriptionError(
        `Gemini API error (${response.status}): ${errorBody.slice(0, 300)}`,
        "gemini",
        retryable,
        response.status
      );
    }

    geminiKeyPool.markSuccess(activeKey, opts.model);

    const json = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
      }>;
    };

    const text =
      json.candidates?.[0]?.content?.parts
        ?.filter((part) => !part.thought)
        .map((part) => part.text ?? "")
        .join("")
        .trim() ?? "";

    return text;
  }

  throw lastError ?? new ProviderUnavailableError("gemini", "All Gemini keys failed.", true);
}

export async function transcribeWithGemini(opts: {
  apiKey: string;
  model: string;
  audioBytes: Uint8Array;
  mimeType: string;
  speaker: SpeakerChannel;
  scriptMode: ScriptMode;
  customVocabulary?: string[];
  previousContext?: string;
  isDictation?: boolean;
  activeApp?: string;
  styleInstruction?: string;
  fetchImpl?: typeof fetch;
}): Promise<TranscriptionResult> {
  const started = Date.now();
  let prompt = buildTranscriptionPrompt({
    scriptMode: opts.scriptMode,
    speaker: opts.speaker,
    customVocabulary: opts.customVocabulary,
    isDictation: opts.isDictation,
    activeApp: opts.activeApp,
    styleInstruction: opts.styleInstruction,
  });

  if (opts.previousContext?.trim()) {
    prompt += `\nPrevious sentence context (continue naturally without repeating it): "${opts.previousContext.slice(-180)}"`;
  }

  const base64Audio = uint8ArrayToBase64(opts.audioBytes);

  const rawText = await callGeminiGenerateContent({
    apiKey: opts.apiKey,
    model: opts.model,
    temperature: 0.0,
    disableThinking: true,
    maxOutputTokens: opts.isDictation ? 1024 : 4096,
    timeoutMs: opts.isDictation ? 14_000 : 28_000,
    fetchImpl: opts.fetchImpl,
    parts: [
      { text: prompt },
      {
        inline_data: {
          mime_type: normalizeAudioMimeType(opts.mimeType),
          data: base64Audio,
        },
      },
    ],
  });

  const normalized = normalizeTranscriptText(rawText);
  return {
    text: normalized.text,
    isSilence: normalized.isSilence,
    provider: "gemini",
    scriptMode: opts.scriptMode,
    latencyMs: Date.now() - started,
  };
}

const MEETING_DIARIZATION_SCHEMA: Record<string, unknown> = {
  type: "OBJECT",
  properties: {
    speakers: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          label: { type: "STRING" },
          voice_profile: { type: "STRING" },
          notes: { type: "STRING" },
        },
        required: ["label", "voice_profile"],
      },
    },
    turns: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          start_sec: { type: "NUMBER" },
          end_sec: { type: "NUMBER" },
          speaker: { type: "STRING" },
          lang: { type: "STRING" },
          text: { type: "STRING" },
        },
        required: ["start_sec", "end_sec", "speaker", "text"],
      },
    },
  },
  required: ["speakers", "turns"],
};

/**
 * Accuracy-first multilingual meeting transcription + speaker diarization engine.
 * Uses Gemini `responseSchema` structured JSON (`speakers[]` + `turns[]`) with persistent
 * acoustic `voice_profile` fingerprints so Speaker 1 / Speaker 2 / Speaker 3 stay consistent
 * across multi-hour meetings.
 */
export async function transcribeMeetingChunkWithGemini(opts: {
  apiKey: string;
  model: string;
  audioBytes: Uint8Array;
  mimeType: string;
  speakerChannel: SpeakerChannel;
  chunkStartOffsetSec: number;
  chunkDurationSec: number;
  scriptMode: ScriptMode;
  customVocabulary?: string[];
  speakerRoster?: SpeakerRosterEntry[];
  previousContext?: string;
  fetchImpl?: typeof fetch;
}): Promise<MeetingChunkTranscriptionResult> {
  const started = Date.now();
  const forceMe = opts.speakerChannel === "me";
  // Never let "Me" pollute remote/room speaker numbering (Speaker 1, Speaker 2, ...)
  const remoteRoster = forceMe
    ? []
    : (opts.speakerRoster ?? []).filter((r) => r.label.trim().toLowerCase() !== "me");

  const nextSpeakerNum = remoteRoster.length + 1;

  const scriptRule =
    opts.scriptMode === "romanized"
      ? '2. SCRIPT RULE (STRICT ASCII LATIN ONLY): Output ONLY standard ASCII Latin letters (A-Z, a-z, 0-9, punctuation). NEVER output ANY Devanagari (अ-ह) or Telugu (అ-హ) Unicode characters — not even a single word. Write Hindi phonetically in natural Hinglish (e.g., "Haan bilkul, kal subah 10 baje milte hain") and Telugu in natural Tenglish (e.g., "So basically ee Telugu community ni build cheddam"). Keep English in English.'
      : opts.scriptMode === "translate_en"
      ? "2. SCRIPT RULE: Translate all Telugu and Hindi utterances cleanly into natural, faithful English while preserving proper nouns, Indian terms, and exact numbers."
      : "2. SCRIPT RULE: Keep English in Latin script, Hindi in Devanagari script, and Telugu in Telugu script accurately without mixing scripts inside a word.";

  const diarizationRule = forceMe
    ? '3. SPEAKER RULE: This audio channel is the user\'s own dedicated microphone. Label every turn as speaker "Me" and include a brief voice_profile.'
    : [
        opts.speakerChannel === "others"
          ? '3. SPEAKER DIARIZATION (REMOTE CALLERS ONLY): This system audio contains ONLY remote participants (never the local user "Me"). Distinguish every distinct voice carefully by acoustic timbre, gender, pitch, accent, and speaking cadence. Split turns immediately whenever a different voice speaks.'
          : "3. SPEAKER DIARIZATION: Distinguish every distinct voice in the room carefully by acoustic timbre, gender, pitch, accent, and speaking cadence. Split turns immediately whenever a different voice speaks.",
        remoteRoster.length > 0
          ? `4. PERSISTENT SPEAKER ROSTER FROM EARLIER CHUNKS: ${JSON.stringify(
              remoteRoster
            )}. ALWAYS match voices against these existing voice_profile descriptions FIRST and reuse their exact label (Speaker 1, Speaker 2, etc.) whenever a voice matches. Do NOT invent new speaker numbers for slight volume/tone changes. Only introduce Speaker ${nextSpeakerNum}+ if an unmistakably new person speaks.`
          : '4. Label distinct voices consistently starting from "Speaker 1", "Speaker 2", etc. For EVERY speaker in speakers[], write a concrete acoustic voice_profile (e.g., "deep male, steady pace, English+Hindi" or "higher-pitched female, fast cadence, Telugu+English") so later chunks can reliably re-identify the exact same person.',
      ].join("\n");

  const vocabLine =
    opts.customVocabulary && opts.customVocabulary.length > 0
      ? `Domain names & vocabulary to spell accurately: ${opts.customVocabulary.slice(0, 80).join(", ")}.`
      : "";

  const prompt = [
    "You are an ultra-accurate multilingual meeting transcriber and speaker diarizer for English, Telugu, and Hindi/Hinglish.",
    "1. Transcribe EVERY spoken utterance VERBATIM — do NOT summarize, paraphrase, or omit any speech. If the clip contains only silence or noise with zero intelligible speech, return empty turns: [].",
    scriptRule,
    diarizationRule,
    "5. Timestamps start_sec and end_sec must be RELATIVE to the start of THIS audio clip (0 up to clip duration).",
    vocabLine,
    opts.previousContext?.trim()
      ? `Previous chunk ended with (do NOT repeat): "${opts.previousContext.slice(-220)}"`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  const base64Audio = uint8ArrayToBase64(opts.audioBytes);

  const rawJson = await callGeminiGenerateContent({
    apiKey: opts.apiKey,
    model: opts.model,
    temperature: 0.1,
    disableThinking: true,
    responseMimeType: "application/json",
    responseSchema: MEETING_DIARIZATION_SCHEMA,
    maxOutputTokens: 8192,
    timeoutMs: 40_000,
    fetchImpl: opts.fetchImpl,
    parts: [
      {
        inline_data: {
          mime_type: normalizeAudioMimeType(opts.mimeType),
          data: base64Audio,
        },
      },
      { text: prompt },
    ],
  });

  const parsed = safeParseMeetingJson(rawJson);
  const mergedRoster: SpeakerRosterEntry[] = remoteRoster.map((r) => ({ ...r }));
  if (!forceMe) {
    for (const entry of parsed.speakers) {
      let lbl = entry.label?.trim() || "Speaker 1";
      if (opts.speakerChannel === "others" && lbl.toLowerCase() === "me") {
        lbl = "Speaker 1";
      }
      const profileParts = [entry.voice_profile?.trim(), entry.notes?.trim()].filter(Boolean);
      const combinedNotes = profileParts.join(" — ").slice(0, 180) || undefined;
      const existing = mergedRoster.find((r) => r.label.toLowerCase() === lbl.toLowerCase());
      if (!existing) {
        mergedRoster.push({ label: lbl, notes: combinedNotes });
      } else if (combinedNotes && (!existing.notes || combinedNotes.length > existing.notes.length)) {
        existing.notes = combinedNotes;
      }
    }
  }

  const maxDur = Math.max(1, opts.chunkDurationSec || 120);
  const turns: DiarizedTurn[] = [];
  for (const t of parsed.turns) {
    const norm = normalizeTranscriptText(t.text ?? "");
    if (norm.isSilence || !norm.text) continue;
    const relStart = Math.max(0, Math.min(maxDur, Number(t.start_sec) || 0));
    const relEnd = Math.max(relStart + 0.5, Math.min(maxDur + 5, Number(t.end_sec) || relStart + 2));
    let speakerLabel = forceMe ? "Me" : (t.speaker?.trim() || "Speaker 1").slice(0, 60);
    if (opts.speakerChannel === "others" && speakerLabel.toLowerCase() === "me") {
      speakerLabel = "Speaker 1";
    }
    turns.push({
      startOffsetSec: Math.round((opts.chunkStartOffsetSec + relStart) * 10) / 10,
      endOffsetSec: Math.round((opts.chunkStartOffsetSec + relEnd) * 10) / 10,
      speakerLabel,
      text: norm.text,
      language: t.lang?.trim() || undefined,
    });
  }

  return {
    turns,
    speakerRoster: mergedRoster,
    provider: "gemini",
    scriptMode: opts.scriptMode,
    latencyMs: Date.now() - started,
    modelUsed: opts.model,
    isSilence: turns.length === 0,
  };
}

function safeParseMeetingJson(raw: string): {
  speakers: Array<{ label?: string; voice_profile?: string; notes?: string }>;
  turns: Array<{
    start_sec?: number;
    end_sec?: number;
    speaker?: string;
    lang?: string;
    text?: string;
  }>;
} {
  const cleaned = raw.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
  try {
    const obj = JSON.parse(cleaned) as {
      speakers?: Array<{ label?: string; voice_profile?: string; notes?: string }>;
      turns?: Array<{
        start_sec?: number;
        end_sec?: number;
        speaker?: string;
        lang?: string;
        text?: string;
      }>;
    };
    return {
      speakers: Array.isArray(obj.speakers) ? obj.speakers : [],
      turns: Array.isArray(obj.turns) ? obj.turns : [],
    };
  } catch {
    // Graceful fallback if raw text came back non-JSON
    const norm = normalizeTranscriptText(cleaned);
    if (norm.isSilence || !norm.text) return { speakers: [], turns: [] };
    return {
      speakers: [{ label: "Speaker 1", voice_profile: "Unparsed fallback" }],
      turns: [{ start_sec: 0, end_sec: 10, speaker: "Speaker 1", text: norm.text }],
    };
  }
}

export async function cleanupDictationWithGemini(opts: {
  apiKey: string;
  model: string;
  rawText: string;
  scriptMode: ScriptMode;
  customVocabulary?: string[];
  activeApp?: string;
  styleInstruction?: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  if (!opts.rawText.trim()) return "";
  const prompt = buildDictationCleanupPrompt({
    rawText: opts.rawText,
    scriptMode: opts.scriptMode,
    customVocabulary: opts.customVocabulary,
    activeApp: opts.activeApp,
    styleInstruction: opts.styleInstruction,
  });

  const cleaned = await callGeminiGenerateContent({
    apiKey: opts.apiKey,
    model: opts.model,
    temperature: 0.0,
    disableThinking: true,
    maxOutputTokens: 2048,
    fetchImpl: opts.fetchImpl,
    parts: [{ text: prompt }],
  });

  return cleaned.trim() || opts.rawText.trim();
}

/**
 * Tests all Gemini API keys in a single-key or multi-key string in parallel,
 * reporting how many keys are active and auto-cooling any 403/429 keys.
 */
export async function testGeminiConnection(opts: {
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; message: string; activeKeys?: number; totalKeys?: number }> {
  const keys = extractGeminiApiKeys(opts.apiKey);
  if (keys.length === 0) {
    return { ok: false, message: "No Gemini API key detected (AIza… or AQ.…)." };
  }

  // Dedicated audio-only transcribe/TTS models reject text-only generateContent pings;
  // verify key/project health with fast text-capable gemini-3.1-flash-lite.
  const pingModel =
    opts.model.toLowerCase().includes("transcribe") || opts.model.toLowerCase().includes("-tts")
      ? "gemini-3.1-flash-lite"
      : opts.model;

  const t0 = Date.now();
  if (keys.length === 1) {
    try {
      const reply = await callGeminiGenerateContent({
        apiKey: keys[0],
        model: pingModel,
        disableThinking: true,
        maxOutputTokens: 16,
        parts: [{ text: "Reply with only: OK" }],
        fetchImpl: opts.fetchImpl,
      });
      return {
        ok: true,
        activeKeys: 1,
        totalKeys: 1,
        message: `Connected (${opts.model}, ${Date.now() - t0}ms): ${reply.slice(0, 30)}`,
      };
    } catch (err) {
      return {
        ok: false,
        activeKeys: 0,
        totalKeys: 1,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Multi-key pool verification in parallel
  const results = await Promise.all(
    keys.map(async (k) => {
      try {
        await callGeminiGenerateContent({
          apiKey: k,
          model: pingModel,
          disableThinking: true,
          maxOutputTokens: 8,
          parts: [{ text: "Reply OK" }],
          fetchImpl: opts.fetchImpl,
        });
        return { ok: true, err: "" };
      } catch (e) {
        return { ok: false, err: e instanceof Error ? e.message : String(e) };
      }
    })
  );

  const active = results.filter((r) => r.ok).length;
  const skipped = results.length - active;
  if (active > 0) {
    return {
      ok: true,
      activeKeys: active,
      totalKeys: keys.length,
      message: `Connected: ${active}/${keys.length} Gemini keys active (${opts.model}, ${
        Date.now() - t0
      }ms)${skipped > 0 ? ` · ${skipped} auto-skipped (no free tier / 403)` : ""}`,
    };
  }
  return {
    ok: false,
    activeKeys: 0,
    totalKeys: keys.length,
    message: `0/${keys.length} Gemini keys succeeded: ${results[0]?.err || "Unknown error"}`,
  };
}

function normalizeAudioMimeType(mimeType: string): string {
  const base = mimeType.split(";")[0].trim().toLowerCase();
  if (
    base === "audio/webm" ||
    base === "audio/ogg" ||
    base === "audio/wav" ||
    base === "audio/mp4" ||
    base === "audio/mpeg" ||
    base === "audio/flac" ||
    base === "audio/aac"
  ) {
    return base;
  }
  return "audio/wav";
}
