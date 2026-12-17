import type { ScriptMode, TranscriptionResult } from "../types.js";
import { ProviderUnavailableError, RateLimitError, TranscriptionError } from "./errors.js";
import { normalizeTranscriptText } from "./prompts.js";

const GROQ_TRANSCRIBE_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const GROQ_TRANSLATE_URL = "https://api.groq.com/openai/v1/audio/translations";
const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";

function extensionForMime(mimeType: string): string {
  const base = mimeType.split(";")[0].trim().toLowerCase();
  switch (base) {
    case "audio/webm":
      return "webm";
    case "audio/ogg":
      return "ogg";
    case "audio/mp4":
    case "audio/m4a":
      return "m4a";
    case "audio/mpeg":
      return "mp3";
    case "audio/flac":
      return "flac";
    default:
      return "wav";
  }
}

export async function transcribeWithGroq(opts: {
  apiKey: string;
  model: string;
  audioBytes: Uint8Array;
  mimeType: string;
  scriptMode: ScriptMode;
  customVocabulary?: string[];
  previousContext?: string;
  fetchImpl?: typeof fetch;
}): Promise<TranscriptionResult> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (!opts.apiKey.trim()) {
    throw new ProviderUnavailableError("groq", "Groq API key is not configured.", false);
  }

  const started = Date.now();
  const ext = extensionForMime(opts.mimeType);
  const bytesCopy = new Uint8Array(opts.audioBytes);
  const blob = new Blob([bytesCopy], { type: opts.mimeType.split(";")[0] || "audio/wav" });

  const form = new FormData();
  form.append("file", blob, `chunk.${ext}`);
  const useTranslationEndpoint = opts.scriptMode === "translate_en";
  form.append(
    "model",
    useTranslationEndpoint && opts.model.includes("turbo") ? "whisper-large-v3" : opts.model
  );
  form.append("response_format", "verbose_json");
  form.append("temperature", "0");

  const promptHints: string[] = [];
  if (opts.previousContext?.trim()) {
    promptHints.push(opts.previousContext.trim().slice(-120));
  }
  // Keep Whisper's prompt strictly clean (custom terms only — never prose/examples, which
  // cause Whisper to hallucinate prompt words or drop Telugu/Hindi segments!).
  // Romanized transliteration is handled cleanly downstream by our ~300ms LLM polish pass.
  if (opts.customVocabulary && opts.customVocabulary.length > 0) {
    promptHints.push(opts.customVocabulary.join(", "));
  }
  if (promptHints.length > 0) {
    form.append("prompt", promptHints.join(" ").slice(0, 240));
  }

  const endpoint = useTranslationEndpoint ? GROQ_TRANSLATE_URL : GROQ_TRANSCRIBE_URL;

  let response: Response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14_000);
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${opts.apiKey.trim()}`,
      },
      body: form,
    });
  } catch (err) {
    const isAbort =
      err instanceof Error && (err.name === "AbortError" || /abort|timed?\s*out/i.test(err.message));
    if (isAbort) {
      throw new TranscriptionError("Groq Whisper request timed out after 25s.", "groq", true, 408);
    }
    throw new ProviderUnavailableError(
      "groq",
      `Network error reaching Groq API: ${err instanceof Error ? err.message : String(err)}`,
      true
    );
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 429) {
    const retryAfterHeader = response.headers.get("retry-after");
    const retryAfterSec = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : 30;
    const errorBody = await response.text().catch(() => "");
    throw new RateLimitError(
      "groq",
      `Groq Whisper rate limit hit (429): ${errorBody.slice(0, 200)}`,
      Number.isFinite(retryAfterSec) ? retryAfterSec : 30
    );
  }

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    const retryable = response.status >= 500 || response.status === 408;
    throw new TranscriptionError(
      `Groq API error (${response.status}): ${errorBody.slice(0, 300)}`,
      "groq",
      retryable,
      response.status
    );
  }

  const json = (await response.json()) as {
    text?: string;
    segments?: Array<{ no_speech_prob?: number; text?: string }>;
  };

  if (
    json.segments &&
    json.segments.length > 0 &&
    json.segments.every((seg) => (seg.no_speech_prob ?? 0) > 0.85)
  ) {
    return {
      text: "",
      isSilence: true,
      provider: "groq",
      scriptMode: opts.scriptMode,
      latencyMs: Date.now() - started,
    };
  }

  const normalized = normalizeTranscriptText(json.text ?? "");
  return {
    text: normalized.text,
    isSilence: normalized.isSilence,
    provider: "groq",
    scriptMode: opts.scriptMode,
    latencyMs: Date.now() - started,
  };
}

/**
 * Ultra-low-latency (~120-220ms) Wispr Flow-style dictation cleanup powered by Groq LPU
 * (`llama-3.1-8b-instant`, free tier 14,400 req/day). Strips fillers ("um", "uh"), resolves
 * mid-sentence self-corrections, respects active destination app tone, and normalizes
 * English + Hindi/Telugu code-switching cleanly.
 */
export async function polishDictationWithGroq(opts: {
  apiKey: string;
  model: string;
  rawText: string;
  scriptMode: ScriptMode;
  customVocabulary?: string[];
  activeApp?: string;
  styleInstruction?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ text: string; latencyMs: number }> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (!opts.rawText.trim() || !opts.apiKey.trim()) {
    return { text: opts.rawText.trim(), latencyMs: 0 };
  }

  const started = Date.now();

  const scriptRule =
    opts.scriptMode === "romanized"
      ? "Keep English words in English. Transliterate EVERY Hindi (Devanagari) and Telugu word completely and phonetically into clean, natural Roman/Latin letters — NEVER translate Hindi/Telugu into English, NEVER drop any sentence, and NEVER leave any Devanagari or Telugu Unicode characters in the output."
      : opts.scriptMode === "translate_en"
        ? "Translate any Hindi/Telugu/non-English words cleanly into natural English."
        : "Keep English in English, Hindi in clean Devanagari script, and Telugu in clean Telugu script. Fix obvious phonetic ASR spelling mistakes (e.g. broken Hindi/Telugu vowel marks) without changing meaning or translating between languages.";

  const appHint = opts.activeApp?.trim()
    ? `Target app: ${opts.activeApp}. ${opts.styleInstruction || "Format punctuation & capitalization to fit naturally."}`
    : opts.styleInstruction
      ? `Writing style: ${opts.styleInstruction}`
      : "";

  const vocabHint =
    opts.customVocabulary && opts.customVocabulary.length > 0
      ? `Preferred spellings: ${opts.customVocabulary.join(", ")}.`
      : "";

  const systemPrompt = [
    "You are an ultra-fast voice dictation editor & formatter (like Wispr Flow).",
    "Transform raw speech-to-text into clean, organized text ready to paste directly at the user's cursor:",
    "- SELF-CORRECTIONS: Whenever the speaker changes their mind mid-sentence (e.g., 'Set up a meeting at 10pm... no, 9am' -> 'Set up a meeting at 9am'; 'tell Rahul, sorry Priya' -> 'tell Priya'; 'repu 5pm ki... ledu 9am ki' -> 'repu 9am ki'; 'kal shaam... nahi subah 10 baje' -> 'kal subah 10 baje'; 'wait no', 'actually', 'scratch that'), completely drop the discarded words and output ONLY the corrected intent.",
    "- FILLERS & FALSE STARTS: Remove filler words (um, uh, ah, like, you know), stutters, and abandoned starts while keeping the user's meaning intact.",
    "- CLEAN ORGANIZATION: Convert spoken enumerations ('first..., second..., third...', 'number one..., number two...', 'three things: ...') into crisp numbered or bulleted lists. Split long multi-topic thoughts into clean paragraphs. Format greetings and sign-offs neatly when writing emails.",
    `- ${scriptRule}`,
    appHint ? `- ${appHint}` : "",
    vocabHint ? `- ${vocabHint}` : "",
    "- NEVER add your own greetings, explanations, code fences, or quotes. Output ONLY the final polished text.",
  ]
    .filter(Boolean)
    .join("\n");

  const requestedModel =
    !opts.model || opts.model === "llama-3.1-8b-instant" ? "qwen/qwen3.8-27b" : opts.model;
  const candidateModels = Array.from(
    new Set([requestedModel, "qwen/qwen3.8-27b", "openai/gpt-oss-20b", "llama-3.3-70b-versatile"])
  );

  let lastStatus = 0;
  for (const candidate of candidateModels) {
    const payload: Record<string, unknown> = {
      model: candidate,
      temperature: 0,
      max_tokens: 1024,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: opts.rawText },
      ],
    };
    if (/qwen/i.test(candidate)) {
      payload.reasoning_effort = "none";
    } else if (/gpt-oss/i.test(candidate)) {
      payload.reasoning_effort = "low";
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_500);
    let res: Response;
    try {
      res = await fetchFn(GROQ_CHAT_URL, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.apiKey.trim()}`,
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      clearTimeout(timer);
      throw new TranscriptionError(
        `Groq polish request failed: ${err instanceof Error ? err.message : String(err)}`,
        "groq",
        true,
        408
      );
    } finally {
      clearTimeout(timer);
    }

    if (res.ok) {
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const out = (json.choices?.[0]?.message?.content ?? "")
        .replace(/<think>[\s\S]*?<\/think>/gi, "")
        .trim();
      return {
        text: out || opts.rawText.trim(),
        latencyMs: Date.now() - started,
      };
    }

    lastStatus = res.status;
    if (res.status !== 404 && res.status !== 400) {
      throw new TranscriptionError(`Groq polish failed (${res.status})`, "groq", true, res.status);
    }
  }

  throw new TranscriptionError(`Groq polish failed (${lastStatus})`, "groq", true, lastStatus);
}

export async function testGroqConnection(opts: {
  apiKey: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; message: string }> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (!opts.apiKey.trim()) {
    return { ok: false, message: "Groq API key is empty." };
  }
  const t0 = Date.now();
  try {
    const res = await fetchFn("https://api.groq.com/openai/v1/models", {
      headers: { Authorization: `Bearer ${opts.apiKey.trim()}` },
    });
    if (!res.ok) {
      return { ok: false, message: `Groq auth failed (${res.status})` };
    }
    return { ok: true, message: `Connected to Groq LPU (${Date.now() - t0}ms)` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
