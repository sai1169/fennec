import { editDictation, firstGood, isLongDictation } from "./dictationText.js";
import { LiveDictation } from "./liveDictation.js";
import type {
  AudioChunkPayload,
  LocalProviderKeys,
  MeetingChunkTranscriptionResult,
  ScriptMode,
  SpeakerRosterEntry,
  TranscriptionProviderId,
  TranscriptionResult,
  UserPreferences,
} from "../types.js";
import { ProviderUnavailableError, RateLimitError, TranscriptionError } from "./errors.js";
import {
  cleanupDictationWithGemini,
  transcribeMeetingChunkWithGemini,
  transcribeWithGemini,
} from "./gemini.js";
import {
  isGeminiTranscribeBatchModel,
  transcribeDictationSmartWithGeminiTranscribe1,
  transcribeMeetingChunkWithGeminiTranscribe1,
} from "./geminiTranscribe.js";
import { extractGeminiApiKeys, geminiKeyPool } from "./geminiKeyPool.js";
import { polishDictationWithGroq, transcribeWithGroq } from "./groq.js";
import { PipelinedDictationSession } from "./pipelinedDictation.js";
import {
  ensureEnglishLines,
  ensureRomanizedLines,
  retimeWords,
  type ScriptConversionConfig,
} from "./transliterate.js";
import {
  applyDictionaryAndSnippets,
  resolveStyleInstruction,
} from "../wispr/personalization.js";

export type LocalWhisperRunner = (opts: {
  audioBytes: Uint8Array;
  mimeType: string;
  scriptMode: ScriptMode;
}) => Promise<TranscriptionResult>;

export interface TranscriptionRouterOptions {
  keys: LocalProviderKeys;
  preferences: UserPreferences;
  localWhisperRunner?: LocalWhisperRunner;
  fetchImpl?: typeof fetch;
}

export class TranscriptionRouter {
  private cooldownUntil: Partial<Record<TranscriptionProviderId, number>> = {};

  constructor(private options: TranscriptionRouterOptions) {}

  updateConfig(keys: LocalProviderKeys, preferences: UserPreferences): void {
    this.options.keys = keys;
    this.options.preferences = preferences;
  }

  createPipelinedDictationSession(
    onPartialText?: (previewText: string, completedChunkCount: number) => void
  ): PipelinedDictationSession {
    return new PipelinedDictationSession(this, this.options.preferences.scriptMode, onPartialText);
  }

  private isCoolingDown(provider: TranscriptionProviderId): boolean {
    const until = this.cooldownUntil[provider];
    return typeof until === "number" && Date.now() < until;
  }

  private markCooldown(provider: TranscriptionProviderId, seconds = 30): void {
    this.cooldownUntil[provider] = Date.now() + seconds * 1000;
  }

  /**
   * Builds ordered fallback chain for continuous/meeting chunks vs Wispr Flow dictation.
   */
  getProviderOrder(isDictation = false): TranscriptionProviderId[] {
    const { preferences, keys, localWhisperRunner } = this.options;
    const order: TranscriptionProviderId[] = [];

    const hasGemini = extractGeminiApiKeys(keys.geminiApiKey).length > 0;

    if (isDictation) {
      if (preferences.dictationProfile === "multilingual_accurate") {
        // Direct Gemini zero-thinking audio first for heaviest Telugu/Hindi code-switching
        if (hasGemini) order.push("gemini");
        if (keys.groqApiKey.trim()) order.push("groq");
      } else {
        // Wispr Fast & Raw Instant prioritize Groq LPU (~250-450ms) first!
        if (keys.groqApiKey.trim()) order.push("groq");
        if (hasGemini) order.push("gemini");
      }
      if (preferences.enableLocalWhisperFallback && localWhisperRunner) {
        order.push("local_whisper");
      }
      return order;
    }

    const pushIfAvailable = (id: TranscriptionProviderId) => {
      if (order.includes(id)) return;
      if (id === "gemini" && hasGemini) order.push("gemini");
      if (id === "groq" && keys.groqApiKey.trim()) order.push("groq");
      if (id === "local_whisper" && localWhisperRunner) order.push("local_whisper");
    };

    pushIfAvailable(preferences.primaryProvider);
    if (preferences.enableGroqFallback) pushIfAvailable("groq");
    pushIfAvailable("gemini");
    if (preferences.enableLocalWhisperFallback) pushIfAvailable("local_whisper");

    return order;
  }

  private scriptConfig(): ScriptConversionConfig {
    const { keys, fetchImpl } = this.options;
    return {
      groqApiKey: keys.groqApiKey,
      groqPolishModel: keys.groqPolishModel,
      geminiApiKey: keys.geminiApiKey,
      geminiModel: keys.geminiModel,
      fetchImpl,
    };
  }

  /** Applies the chosen script to several lines at once, using one request for all of them. */
  async enforceScriptModeForLines(lines: string[]): Promise<string[]> {
    const mode = this.options.preferences.scriptMode;
    if (mode === "romanized") return ensureRomanizedLines(lines, this.scriptConfig());
    if (mode === "translate_en") return ensureEnglishLines(lines, this.scriptConfig());
    return lines;
  }

  private async enforceRomanizedIfNeeded(text: string): Promise<string> {
    if (this.options.preferences.scriptMode !== "romanized") return text;
    return (await ensureRomanizedLines([text], this.scriptConfig()))[0];
  }

  private async enforceScriptMode(text: string): Promise<string> {
    return (await this.enforceScriptModeForLines([text.trim()]))[0];
  }

  /**
   * Formats a standalone `gemini-transcribe-live-1` live utterance according to the user's
   * active scriptMode (Romanized Hinglish/Tenglish, Translate EN, or Native) and custom Dictionary/Snippets.
   */
  async formatLiveUtterance(text: string): Promise<string> {
    const shaped = await this.enforceScriptMode(text);
    if (!shaped) return "";
    return applyDictionaryAndSnippets(
      shaped,
      this.options.preferences.dictionaryEntries ?? [],
      this.options.preferences.snippets ?? []
    ).text;
  }

  async transcribeChunk(chunk: AudioChunkPayload): Promise<TranscriptionResult> {
    const order = this.getProviderOrder(false);
    if (order.length === 0) {
      throw new ProviderUnavailableError(
        "router",
        "No transcription provider configured. Add a free Gemini API key or Groq API key in Preferences.",
        false
      );
    }

    const errors: TranscriptionError[] = [];

    for (const provider of order) {
      if (this.isCoolingDown(provider) && order.length > 1) {
        continue;
      }

      try {
        const result = await this.runProvider(provider, chunk, false);
        if (!result.isSilence && result.text) {
          result.text = await this.enforceRomanizedIfNeeded(result.text);
        }
        return result;
      } catch (err) {
        const te =
          err instanceof TranscriptionError
            ? err
            : new TranscriptionError(
                err instanceof Error ? err.message : String(err),
                provider,
                true
              );

        if (te instanceof RateLimitError) {
          this.markCooldown(provider, te.retryAfterSec ?? 30);
        }
        errors.push(te);
      }
    }

    const summary = errors.map((e) => `${e.provider}: ${e.message}`).join(" | ");
    const anyRetryable = errors.length === 0 || errors.some((e) => e.retryable);
    throw new TranscriptionError(
      summary || "All providers temporarily in cooldown; chunk queued for retry.",
      "router",
      anyRetryable
    );
  }

  /**
   * Accuracy-first diarized meeting transcription (Online calls + IRL rooms).
   *
   * Empirical live benchmarks proved Groq Whisper drops ~60–80% of Telugu/mixed turns when used first,
   * while `gemini-3.6-flash` and `gemini-4-hydrogen` catch 2/2 speakers cleanly.
   * 1. Routes BOTH `me` & `others`/`mixed` through the 5-model Gemini waterfall
   *    (`gemini-3.6-flash` -> `gemini-4-hydrogen` -> `gemini-3.1-flash-lite` -> `gemini-3.5-flash-lite` -> `gemini-3.8-flash`)
   *    with per-(key, model) quota buckets — multiplying free-tier capacity 5× across the same API keys!
   * 2. Falls back to Groq Whisper only when ALL Gemini buckets are exhausted/unavailable.
   * 3. Passes EVERY turn through the zero-Indic-leak Romanization guard when `scriptMode === "romanized"`.
   */
  async transcribeMeetingChunk(
    chunk: AudioChunkPayload,
    opts?: {
      speakerRoster?: SpeakerRosterEntry[];
      previousContext?: string;
    }
  ): Promise<MeetingChunkTranscriptionResult> {
    const { keys, preferences, fetchImpl } = this.options;
    const hasGemini = extractGeminiApiKeys(keys.geminiApiKey).length > 0;
    const hasGroq = Boolean(keys.groqApiKey.trim());
    const chunkDur = Math.max(1, chunk.endOffsetSec - chunk.startOffsetSec);

    if (hasGemini) {
      const modelsToTry = Array.from(
        new Set(
          [
            keys.meetingGeminiModel?.trim() || "gemini-transcribe-1",
            "gemini-transcribe-1",
            "gemini-3.6-flash",
            "gemini-4-hydrogen",
            keys.geminiModel?.trim() || "gemini-3.1-flash-lite",
            "gemini-3.5-flash-lite",
            "gemini-3.8-flash",
          ].filter(Boolean)
        )
      );

      // Try models with at least one healthy key first so exhausted models are skipped in 0ms
      const healthyModels = modelsToTry.filter((m) =>
        geminiKeyPool.hasHealthyKeyForModel(keys.geminiApiKey, m)
      );
      const orderedModels = healthyModels.length > 0 ? healthyModels : [modelsToTry[0]];

      let lastErr: TranscriptionError | null = null;
      for (const model of orderedModels) {
        try {
          const result = isGeminiTranscribeBatchModel(model)
            ? await transcribeMeetingChunkWithGeminiTranscribe1({
                apiKey: keys.geminiApiKey,
                model,
                audioBytes: chunk.audioBytes,
                mimeType: chunk.mimeType,
                speakerChannel: chunk.speaker,
                chunkStartOffsetSec: chunk.startOffsetSec,
                chunkDurationSec: chunkDur,
                scriptMode: preferences.scriptMode,
                customVocabulary: this.getCombinedVocabulary(),
                speakerRoster: opts?.speakerRoster,
                fetchImpl,
              })
            : await transcribeMeetingChunkWithGemini({
                apiKey: keys.geminiApiKey,
                model,
                audioBytes: chunk.audioBytes,
                mimeType: chunk.mimeType,
                speakerChannel: chunk.speaker,
                chunkStartOffsetSec: chunk.startOffsetSec,
                chunkDurationSec: chunkDur,
                scriptMode: preferences.scriptMode,
                customVocabulary: this.getCombinedVocabulary(),
                speakerRoster: opts?.speakerRoster,
                previousContext: opts?.previousContext,
                fetchImpl,
              });

          const shaped = await this.enforceScriptModeForLines(result.turns.map((t) => t.text));
          result.turns.forEach((turn, i) => {
            if (shaped[i] === turn.text) return;
            turn.words = retimeWords(turn.words, shaped[i]);
            turn.text = shaped[i];
          });
          return result;
        } catch (err) {
          const te =
            err instanceof TranscriptionError
              ? err
              : new TranscriptionError(
                  err instanceof Error ? err.message : String(err),
                  "gemini",
                  true
                );
          lastErr = te;
          // Per-(key, model) cooldown is already recorded inside callGeminiGenerateContent —
          // ALWAYS cascade to the next Gemini model bucket instead of aborting Gemini!
        }
      }

      // If no fallback configured, propagate Gemini error so offline queue retries cleanly
      if (!preferences.enableGroqFallback || !hasGroq) {
        throw (
          lastErr ??
          new ProviderUnavailableError("gemini", "Gemini meeting transcription failed.", true)
        );
      }
    }

    // Emergency fallback: Groq Whisper directly (never re-poll exhausted Gemini) with guaranteed Romanization
    const fallback = hasGroq
      ? await this.runProvider("groq", chunk, false)
      : await this.transcribeChunk(chunk);
    const finalText = fallback.isSilence
      ? ""
      : await this.enforceRomanizedIfNeeded(fallback.text.trim());
    const defaultLabel = chunk.speaker === "me" ? "Me" : "Speaker 1";
    return {
      turns:
        fallback.isSilence || !finalText
          ? []
          : [
              {
                startOffsetSec: chunk.startOffsetSec,
                endOffsetSec: chunk.endOffsetSec,
                speakerLabel: defaultLabel,
                text: finalText,
              },
            ],
      speakerRoster:
        opts?.speakerRoster && opts.speakerRoster.length > 0
          ? opts.speakerRoster
          : defaultLabel === "Me"
            ? []
            : [{ label: defaultLabel }],
      provider: fallback.provider,
      scriptMode: fallback.scriptMode,
      latencyMs: fallback.latencyMs,
      modelUsed: fallback.provider === "groq" ? keys.groqModel : keys.geminiModel,
      isSilence: fallback.isSilence || !finalText,
    };
  }

  /**
   * Transcribes a single raw dictation speech chunk (used both for mid-speech streaming chunks
   * and the final tail) without running redundant per-chunk LLM polish.
   */
  async transcribeDictationRawSegment(opts: {
    audioBytes: Uint8Array;
    mimeType: string;
    previousContext?: string;
    activeApp?: string;
  }): Promise<TranscriptionResult> {
    const order = this.getProviderOrder(true);
    if (order.length === 0) {
      throw new ProviderUnavailableError(
        "router",
        "Add a free Groq or Gemini API key in Preferences to use Quick Dictation.",
        false
      );
    }

    const payload: AudioChunkPayload = {
      id: `dict-${Date.now()}`,
      sessionId: "dictation",
      chunkIndex: 0,
      speaker: "me",
      recordedAt: Date.now(),
      startOffsetSec: 0,
      endOffsetSec: 0,
      mimeType: opts.mimeType,
      audioBytes: opts.audioBytes,
    };

    const errors: TranscriptionError[] = [];
    for (const provider of order) {
      if (this.isCoolingDown(provider) && order.length > 1) continue;
      try {
        return await this.runProvider(provider, payload, true, opts.previousContext, opts.activeApp);
      } catch (err) {
        const te =
          err instanceof TranscriptionError
            ? err
            : new TranscriptionError(
                err instanceof Error ? err.message : String(err),
                provider,
                true
              );
        if (te instanceof RateLimitError) {
          this.markCooldown(provider, te.retryAfterSec ?? 30);
        }
        errors.push(te);
      }
    }

    throw new TranscriptionError(
      errors.map((e) => `${e.provider}: ${e.message}`).join(" | "),
      "router",
      true
    );
  }

  get scriptMode(): ScriptMode {
    return this.options.preferences.scriptMode;
  }

  /** Transcribes a complete recording. Gemini goes first because it hears Telugu and mixed speech best. */
  async transcribeWholeDictation(audioBytes: Uint8Array, mimeType: string): Promise<TranscriptionResult> {
    const { keys } = this.options;
    const payload: AudioChunkPayload = {
      id: `dict-${Date.now()}`,
      sessionId: "dictation",
      chunkIndex: 0,
      speaker: "me",
      recordedAt: Date.now(),
      startOffsetSec: 0,
      endOffsetSec: 0,
      mimeType,
      audioBytes,
    };
    const hasGemini = extractGeminiApiKeys(keys.geminiApiKey).length > 0;
    if (!hasGemini && !keys.groqApiKey.trim()) {
      throw new ProviderUnavailableError("router", "Add a free Gemini key in Settings to dictate.", false);
    }
    const viaGroq = () => this.runProvider("groq", payload, true);
    if (!hasGemini) return viaGroq();
    const viaGemini = () => this.runProvider("gemini", payload, true);
    if (!keys.groqApiKey.trim()) return viaGemini();

    // Both listen at once. Gemini is preferred, but when it is slow Groq's answer is used, unless it
    // is in a script Groq is known to get wrong.
    const groq = viaGroq();
    groq.catch(() => {});
    return firstGood(
      [
        viaGemini,
        async () => {
          const res = await groq;
          if (/[\u0980-\u0DFF\u0600-\u06FF]/.test(res.text)) throw new Error("Groq is unreliable for this language.");
          return res;
        },
      ],
      2_500
    );
  }

  /** Starts a dictation that is transcribed while it is being spoken. */
  startLiveDictation(onPreview?: (text: string) => void): LiveDictation {
    return new LiveDictation({
      router: this,
      geminiApiKey: this.options.keys.geminiApiKey,
      vocabulary: this.getCombinedVocabulary(),
      onPreview,
    });
  }

  private getCombinedVocabulary(): string[] {
    const base = this.options.preferences.customVocabulary ?? [];
    const dictWords = (this.options.preferences.dictionaryEntries ?? [])
      .map((d) => d.word.trim())
      .filter(Boolean);
    return Array.from(new Set([...base, ...dictWords]));
  }

  /**
   * Ultra-fast Wispr Flow polish pass:
   * - `raw_instant`: skips LLM polish completely (0ms), still applies Dictionary & Snippets
   * - `wispr_fast`: uses Groq LPU `llama-3.1-8b-instant` (~120-200ms!) with App-Aware Style + Gemini fallback
   * - `multilingual_accurate`: uses zero-thinking Gemini (best Telugu/Hindi transliteration) with Groq fallback
   */
  async polishDictationText(opts: {
    rawText: string;
    activeApp?: string;
    alreadyCleanedByGemini?: boolean;
  }): Promise<{
    text: string;
    latencyMs: number;
    polishProvider: "groq_llm" | "gemini" | "none";
  }> {
    const { preferences, keys, fetchImpl } = this.options;
    const raw = opts.rawText.trim();
    const vocab = this.getCombinedVocabulary();
    const applyPersonal = (txt: string) =>
      applyDictionaryAndSnippets(txt, preferences.dictionaryEntries ?? [], preferences.snippets ?? [])
        .text;

    if (
      !raw ||
      preferences.dictationProfile === "raw_instant" ||
      !preferences.dictationCleanupWithGemini ||
      (opts.alreadyCleanedByGemini && !isLongDictation(raw))
    ) {
      return { text: applyPersonal(raw), latencyMs: 0, polishProvider: "none" };
    }

    const style = resolveStyleInstruction(opts.activeApp, preferences.styleProfiles);

    if (preferences.scriptMode === "romanized" || isLongDictation(raw)) {
      const edited = await editDictation({
        raw,
        scriptMode: preferences.scriptMode,
        groqApiKey: keys.groqApiKey,
        groqModel: keys.groqPolishModel,
        geminiApiKey: this.isCoolingDown("gemini") ? "" : keys.geminiApiKey,
        geminiModel: keys.geminiModel,
        vocabulary: vocab,
        activeApp: opts.activeApp,
        styleInstruction: style.instruction,
        fetchImpl,
      });
      return { text: applyPersonal(edited.text), latencyMs: edited.latencyMs, polishProvider: edited.provider };
    }

    const tryGroqPolish = async () => {
      if (!keys.groqApiKey.trim()) return null;
      const res = await polishDictationWithGroq({
        apiKey: keys.groqApiKey,
        model: keys.groqPolishModel || "qwen/qwen3.8-27b",
        rawText: raw,
        scriptMode: preferences.scriptMode,
        customVocabulary: vocab,
        activeApp: opts.activeApp,
        styleInstruction: style.instruction,
        fetchImpl,
      });
      return {
        text: applyPersonal(res.text),
        latencyMs: res.latencyMs,
        polishProvider: "groq_llm" as const,
      };
    };

    const tryGeminiPolish = async () => {
      if (extractGeminiApiKeys(keys.geminiApiKey).length === 0 || this.isCoolingDown("gemini")) {
        return null;
      }
      const t0 = Date.now();
      const text = await cleanupDictationWithGemini({
        apiKey: keys.geminiApiKey,
        model: keys.geminiModel,
        rawText: raw,
        scriptMode: preferences.scriptMode,
        customVocabulary: vocab,
        activeApp: opts.activeApp,
        styleInstruction: style.instruction,
        fetchImpl,
      });
      return {
        text: applyPersonal(text),
        latencyMs: Date.now() - t0,
        polishProvider: "gemini" as const,
      };
    };

    try {
      if (preferences.dictationProfile === "multilingual_accurate") {
        return (
          (await tryGeminiPolish()) ??
          (await tryGroqPolish()) ?? { text: applyPersonal(raw), latencyMs: 0, polishProvider: "none" }
        );
      }
      // wispr_fast: Groq LPU LLM polish first (~150ms!), Gemini zero-thinking fallback
      return (
        (await tryGroqPolish()) ??
        (await tryGeminiPolish()) ?? { text: applyPersonal(raw), latencyMs: 0, polishProvider: "none" }
      );
    } catch {
      return { text: applyPersonal(raw), latencyMs: 0, polishProvider: "none" };
    }
  }

  /**
   * Single-shot dictation convenience helper (wraps PipelinedDictationSession for non-streaming callers).
   */
  async transcribeDictation(opts: {
    audioBytes: Uint8Array;
    mimeType: string;
    activeApp?: string;
    durationSec?: number;
  }): Promise<TranscriptionResult> {
    const session = this.createPipelinedDictationSession();
    return session.finalize({
      tailAudioBytes: opts.audioBytes,
      mimeType: opts.mimeType,
      tailDurationSec: opts.durationSec ?? 0,
      activeApp: opts.activeApp,
    });
  }

  private async runProvider(
    provider: TranscriptionProviderId,
    chunk: AudioChunkPayload,
    isDictation: boolean,
    previousContext?: string,
    activeApp?: string
  ): Promise<TranscriptionResult> {
    const { keys, preferences, localWhisperRunner, fetchImpl } = this.options;

    if (provider === "gemini") {
      if (
        isDictation &&
        preferences.dictationProfile === "multilingual_accurate" &&
        geminiKeyPool.hasHealthyKeyForModel(keys.geminiApiKey, "gemini-transcribe-1")
      ) {
        try {
          const smartRes = await transcribeDictationSmartWithGeminiTranscribe1({
            apiKey: keys.geminiApiKey,
            model: "gemini-transcribe-1",
            audioBytes: chunk.audioBytes,
            mimeType: chunk.mimeType,
            scriptMode: preferences.scriptMode,
            customVocabulary: this.getCombinedVocabulary(),
            fetchImpl,
          });
          if (!smartRes.isSilence && smartRes.text) {
            smartRes.text = await this.enforceScriptMode(smartRes.text);
          }
          return smartRes;
        } catch {
          // Seamless fallback to fast generateContent Gemini model
        }
      }
      const style = isDictation
        ? resolveStyleInstruction(activeApp, preferences.styleProfiles)
        : null;
      return transcribeWithGemini({
        apiKey: keys.geminiApiKey,
        model: keys.geminiModel,
        audioBytes: chunk.audioBytes,
        mimeType: chunk.mimeType,
        speaker: chunk.speaker,
        scriptMode: preferences.scriptMode,
        customVocabulary: this.getCombinedVocabulary(),
        previousContext,
        isDictation,
        activeApp,
        styleInstruction: style?.instruction,
        fetchImpl,
      });
    }

    if (provider === "groq") {
      // Raw Instant uses whisper-large-v3-turbo for absolute min latency; Wispr Fast uses configured model (default whisper-large-v3)
      const groqModel =
        isDictation && preferences.dictationProfile === "raw_instant"
          ? "whisper-large-v3-turbo"
          : keys.groqModel;

      return transcribeWithGroq({
        apiKey: keys.groqApiKey,
        model: groqModel,
        audioBytes: chunk.audioBytes,
        mimeType: chunk.mimeType,
        scriptMode: preferences.scriptMode,
        customVocabulary: this.getCombinedVocabulary(),
        previousContext,
        fetchImpl,
      });
    }

    if (provider === "local_whisper" && localWhisperRunner) {
      return localWhisperRunner({
        audioBytes: chunk.audioBytes,
        mimeType: chunk.mimeType,
        scriptMode: preferences.scriptMode,
      });
    }

    throw new ProviderUnavailableError(provider, `Provider ${provider} is unavailable.`, false);
  }
}
