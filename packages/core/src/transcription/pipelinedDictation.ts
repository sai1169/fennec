import type {
  DictationTimingBreakdown,
  ScriptMode,
  TranscriptionProviderId,
  TranscriptionResult,
} from "../types.js";
import type { TranscriptionRouter } from "./router.js";

interface InFlightChunk {
  index: number;
  durationSec: number;
  promise: Promise<TranscriptionResult>;
}

/**
 * Wispr Flow-style pipelined speculative dictation session.
 *
 * While the user is speaking, pause-detected 2–4s speech chunks are dispatched immediately
 * in the background so prior sentences finish transcribing BEFORE the user presses Stop.
 * On finalize(), only the small final tail (typically 1–3s) needs STT, followed by a single
 * sub-200ms LLM polish pass across the joined draft.
 */
export class PipelinedDictationSession {
  private chunks: InFlightChunk[] = [];
  private completedTexts = new Map<number, string>();
  private lastProvider: TranscriptionProviderId = "groq";

  constructor(
    private readonly router: TranscriptionRouter,
    private readonly scriptMode: ScriptMode,
    private readonly onPartialText?: (previewText: string, completedChunkCount: number) => void
  ) {}

  private buildOrderedPreview(): string {
    return Array.from(this.completedTexts.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, text]) => text.trim())
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Immediately launches background STT for a chunk emitted while the user is still speaking.
   */
  pushStreamingChunk(opts: {
    index: number;
    audioBytes: Uint8Array;
    mimeType: string;
    durationSec: number;
  }): void {
    const previousContext = this.buildOrderedPreview();
    const promise = this.router
      .transcribeDictationRawSegment({
        audioBytes: opts.audioBytes,
        mimeType: opts.mimeType,
        previousContext,
      })
      .then((res) => {
        this.lastProvider = res.provider;
        if (!res.isSilence && res.text.trim()) {
          this.completedTexts.set(opts.index, res.text.trim());
          this.onPartialText?.(this.buildOrderedPreview(), this.completedTexts.size);
        }
        return res;
      });

    this.chunks.push({
      index: opts.index,
      durationSec: opts.durationSec,
      promise,
    });
  }

  /**
   * Finalizes dictation once the user stops speaking:
   * - Transcribes only the small final tail audio (if present)
   * - Awaits any still-in-flight background chunks in strict chronological order
   * - Runs one ultra-fast polish pass (Groq llama-3.1-8b-instant ~150ms or zero-thinking Gemini)
   * - Returns exact end-to-end timing breakdown for every stage!
   */
  async finalize(opts: {
    tailAudioBytes: Uint8Array | null;
    mimeType: string;
    tailDurationSec: number;
    stopCaptureMs?: number;
    activeApp?: string;
  }): Promise<TranscriptionResult> {
    const postStopStart = Date.now();
    const chunksPreDispatched = this.chunks.length;
    let tailSttMs = 0;

    // 1. Transcribe only the final tail while any remaining background chunks finish in parallel
    const tailIndex =
      this.chunks.length > 0 ? Math.max(...this.chunks.map((c) => c.index)) + 1 : 0;

    let tailPromise: Promise<TranscriptionResult | null> = Promise.resolve(null);
    if (opts.tailAudioBytes && opts.tailAudioBytes.length > 44) {
      const tailStart = Date.now();
      const previousContext = this.buildOrderedPreview();
      tailPromise = this.router
        .transcribeDictationRawSegment({
          audioBytes: opts.tailAudioBytes,
          mimeType: opts.mimeType,
          previousContext,
          activeApp: opts.activeApp,
        })
        .then((res) => {
          tailSttMs = Date.now() - tailStart;
          this.lastProvider = res.provider;
          if (!res.isSilence && res.text.trim()) {
            this.completedTexts.set(tailIndex, res.text.trim());
          }
          return res;
        });
    }

    // Await all streaming chunks + final tail concurrently
    const [tailRes] = await Promise.all([
      tailPromise,
      ...this.chunks.map((c) => c.promise.catch(() => null)),
    ]);

    const joinedRaw = this.buildOrderedPreview();
    if (!joinedRaw) {
      const totalAfterStopMs = (opts.stopCaptureMs ?? 0) + (Date.now() - postStopStart);
      return {
        text: "",
        isSilence: true,
        provider: tailRes?.provider ?? this.lastProvider,
        scriptMode: this.scriptMode,
        latencyMs: totalAfterStopMs,
        timing: {
          chunksTranscribedWhileSpeaking: chunksPreDispatched,
          tailAudioSec: opts.tailDurationSec,
          stopCaptureMs: opts.stopCaptureMs ?? 0,
          tailSttMs,
          polishMs: 0,
          injectMs: 0,
          totalAfterStopMs,
          sttProvider: tailRes?.provider ?? this.lastProvider,
          polishProvider: "none",
          activeApp: opts.activeApp,
        },
      };
    }

    // 2. Single ultra-fast Wispr Flow polish pass over the complete joined dictation.
    //    Speedup: When Gemini transcribed the entire dictation in 1 single pass (chunksPreDispatched === 0),
    //    it ALREADY applied filler removal, self-corrections, active-app tone, and Romanization inline —
    //    skip the redundant 2nd LLM round-trip (cuts Gemini dictation time in half!) and only run local Dictionary/Snippets.
    const effectiveProvider = tailRes?.provider ?? this.lastProvider;
    const alreadyCleanedByGemini =
      chunksPreDispatched === 0 && effectiveProvider === "gemini";

    const polished = await this.router.polishDictationText({
      rawText: joinedRaw,
      activeApp: opts.activeApp,
      alreadyCleanedByGemini,
    });

    const totalAfterStopMs = (opts.stopCaptureMs ?? 0) + (Date.now() - postStopStart);
    const timing: DictationTimingBreakdown = {
      chunksTranscribedWhileSpeaking: chunksPreDispatched,
      tailAudioSec: opts.tailDurationSec,
      stopCaptureMs: opts.stopCaptureMs ?? 0,
      tailSttMs,
      polishMs: polished.latencyMs,
      injectMs: 0,
      totalAfterStopMs,
      sttProvider: tailRes?.provider ?? this.lastProvider,
      polishProvider: polished.polishProvider,
      activeApp: opts.activeApp,
    };

    return {
      text: polished.text,
      isSilence: false,
      provider: tailRes?.provider ?? this.lastProvider,
      scriptMode: this.scriptMode,
      latencyMs: totalAfterStopMs,
      timing,
    };
  }
}
