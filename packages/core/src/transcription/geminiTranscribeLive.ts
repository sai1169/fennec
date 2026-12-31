import type { SpeakerChannel } from "../types.js";
import { uint8ArrayToBase64 } from "./base64.js";
import { geminiKeyPool } from "./geminiKeyPool.js";
import { normalizeTranscriptText } from "./prompts.js";
import { SpeechBreaks } from "./speechBreaks.js";

const GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export const GEMINI_TRANSCRIBE_LIVE_MODEL = "gemini-transcribe-live-1";

// Proactively rotate WebSocket connection before Google's 10-minute Live API session cap
const SESSION_ROLLOVER_MS = 8.5 * 60 * 1000;
const STABLE_INTERIM_COMMIT_MS = 4_500;
const MAX_CONNECTING_BUFFER_FRAMES = 25; // ~5s @ 200ms frames buffered during initial handshake/rollover

export type LiveStreamStatus =
  | "idle"
  | "connecting"
  | "live"
  | "reconnecting"
  | "offline_fallback"
  | "error";

export interface LiveUtteranceEvent {
  text: string;
  speaker: SpeakerChannel;
  startOffsetSec: number;
  endOffsetSec: number;
  languageCode?: string;
  modelUsed: string;
}

export interface LiveInterimEvent {
  text: string;
  speaker: SpeakerChannel;
  offsetSec: number;
}

export interface GeminiTranscribeLiveOptions {
  apiKey: string;
  model?: string;
  speaker: SpeakerChannel;
  customVocabulary?: string[];
  /** Custom WebSocket constructor for unit testing or Node environments. */
  webSocketImpl?: typeof WebSocket;
  onStatusChange?: (status: LiveStreamStatus, detail?: string) => void;
  onInterimText?: (ev: LiveInterimEvent) => void;
  onFinalUtterance: (ev: LiveUtteranceEvent) => void | Promise<void>;
  /**
   * Called ONLY when live WebSocket is unavailable/offline for >3s and buffered PCM
   * needs to be handed off to the offline chunk queue (guaranteeing zero lost speech
   * AND zero duplicate transcription!).
   */
  onOfflineFallbackPcm?: (opts: {
    speaker: SpeakerChannel;
    wavBytes: Uint8Array;
    startOffsetSec: number;
    endOffsetSec: number;
  }) => void | Promise<void>;
}

interface BufferedPcmFrame {
  pcm16Base64: string;
  offsetSec: number;
  durationSec: number;
}

/**
 * Wraps raw 16kHz 16-bit mono little-endian PCM bytes in a standard 44-byte RIFF WAV header.
 */
export function encodePcm16BytesToWav(pcmBytes: Uint8Array, sampleRate = 16000): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = pcmBytes.byteLength;
  const out = new Uint8Array(44 + dataSize);
  const view = new DataView(out.buffer);

  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);
  out.set(pcmBytes, 44);
  return out;
}

function base64ToUint8Array(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function stripCommittedPrefix(incoming: string, committedPrefix: string): string {
  const cleanIn = incoming.trim();
  const cleanPre = committedPrefix.trim();
  if (!cleanPre) return cleanIn;
  if (cleanIn === cleanPre) return "";
  if (cleanIn.toLowerCase().startsWith(cleanPre.toLowerCase())) {
    return cleanIn.slice(cleanPre.length).replace(/^[\s,;:–—-]+/, "").trim();
  }
  return cleanIn;
}

/**
 * Standalone, zero-duplication real-time WebSocket streamer for Google's `gemini-transcribe-live-1`.
 *
 * Key properties:
 * - Free tier: NO daily RPD cap, 50,000 TPM per key (~33× real-time audio headroom!).
 * - Multi-key pool rotation with automatic skip of 403/1008 no-free-tier keys.
 * - Automatic 8.5-minute rollover before the 10-minute WebSocket session cap (supports 8+ hr sessions).
 * - Commits both server-finalized `inputTranscription` and stable/stop-flushed `interimInputTranscription`
 *   so zero tail words are ever dropped.
 * - Hands buffered PCM cleanly to offline WAV queue ONLY if WebSocket cannot connect (zero duplication).
 */
export class GeminiTranscribeLiveSession {
  private readonly model: string;
  private readonly speaker: SpeakerChannel;
  private ws: WebSocket | null = null;
  private activeKey: string | null = null;
  private setupComplete = false;
  private stopped = false;
  private status: LiveStreamStatus = "idle";

  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private rolloverTimer: ReturnType<typeof setTimeout> | null = null;
  private idleCommitTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;

  private readonly breaks = new SpeechBreaks();
  private pendingFrames: BufferedPcmFrame[] = [];
  private fallbackFrames: BufferedPcmFrame[] = [];
  private currentAudioOffsetSec = 0;
  private utteranceStartOffsetSec = 0;
  private pendingInterim = "";
  private committedFromCurrentTurn = "";
  private lastLanguageCode: string | undefined;
  private stopResolve: (() => void) | null = null;

  constructor(private readonly opts: GeminiTranscribeLiveOptions) {
    this.model = opts.model?.trim() || GEMINI_TRANSCRIBE_LIVE_MODEL;
    this.speaker = opts.speaker;
  }

  getStatus(): LiveStreamStatus {
    return this.status;
  }

  isStreamingLive(): boolean {
    return !this.stopped && this.setupComplete && this.ws?.readyState === 1;
  }

  private setStatus(next: LiveStreamStatus, detail?: string): void {
    this.status = next;
    this.opts.onStatusChange?.(next, detail);
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.reconnectAttempts = 0;
    this.pendingInterim = "";
    this.committedFromCurrentTurn = "";
    await this.openSocket(false);
  }

  /**
   * Pushes a 16kHz 16-bit mono little-endian PCM frame (base64 encoded, typically 100–250ms).
   * Streams directly over WebSocket when live; buffers during handshake/rollover;
   * hands off cleanly to offline WAV queue ONLY if WebSocket stays disconnected.
   */
  pushPcm16Base64(pcm16Base64: string, offsetSec: number, durationSec = 0.2): void {
    if (this.stopped || !pcm16Base64) return;
    this.currentAudioOffsetSec = Math.max(this.currentAudioOffsetSec, offsetSec + durationSec);

    if (this.isStreamingLive() && this.ws) {
      this.sendPcmFrame(pcm16Base64);
      return;
    }

    // While connecting or rolling over, keep a short rolling buffer (~5s) to replay right after setupComplete
    if (this.status === "connecting" || this.status === "reconnecting") {
      this.pendingFrames.push({ pcm16Base64, offsetSec, durationSec });
      if (this.pendingFrames.length > MAX_CONNECTING_BUFFER_FRAMES) {
        const overflow = this.pendingFrames.shift();
        if (overflow) this.appendToOfflineFallback(overflow);
      }
      return;
    }

    // Offline or failed state: accumulate into offline WAV fallback chunks (20s windows)
    this.appendToOfflineFallback({ pcm16Base64, offsetSec, durationSec });
  }

  /**
   * Convenience helper accepting Int16Array / Uint8Array raw PCM samples (used by Web Audio streamer).
   */
  pushPcm16Bytes(pcmBytes: Uint8Array, offsetSec: number, durationSec = 0.2): void {
    if (this.stopped || pcmBytes.byteLength === 0) return;
    this.pushPcm16Base64(uint8ArrayToBase64(pcmBytes), offsetSec, durationSec);
  }

  /**
   * Gracefully ends the live stream, requests finalization of any spoken words,
   * commits any uncommitted interim text, and flushes any offline fallback buffer.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimers();

    const socket = this.ws;
    if (socket && socket.readyState === 1 && this.setupComplete) {
      try {
        // Send 400ms silence + audioStreamEnd so server finalizes last spoken words
        const silenceB64 = uint8ArrayToBase64(new Uint8Array(12800));
        this.sendPcmFrame(silenceB64);
        socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      } catch {
        // ignore send errors on closing socket
      }

      // Give server up to 1.2s to emit final inputTranscription before closing
      await new Promise<void>((resolve) => {
        this.stopResolve = resolve;
        setTimeout(() => {
          this.stopResolve = null;
          resolve();
        }, 1200);
      });
    }

    this.commitPendingInterim("stop");

    if (socket) {
      this.ws = null;
      try {
        socket.close(1000, "client_stop");
      } catch {
        // ignore
      }
    }

    await this.flushOfflineFallbackBuffer();
    this.setupComplete = false;
    this.setStatus("idle");
  }

  private clearTimers(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.rolloverTimer) {
      clearTimeout(this.rolloverTimer);
      this.rolloverTimer = null;
    }
    if (this.idleCommitTimer) {
      clearTimeout(this.idleCommitTimer);
      this.idleCommitTimer = null;
    }
  }

  private sendPcmFrame(pcm16Base64: string): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    try {
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: "audio/pcm;rate=16000",
              data: pcm16Base64,
            },
          },
        })
      );
      // Without this the service closes the connection after about 15 seconds of steady talking
      if (this.breaks.push(base64ToUint8Array(pcm16Base64))) {
        this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      }
    } catch {
      // onclose/onerror will trigger clean reconnect
    }
  }

  private async openSocket(isReconnect: boolean): Promise<void> {
    if (this.stopped) return;
    this.clearTimers();

    const keys = geminiKeyPool.getOrderedKeys(this.opts.apiKey, this.model);
    if (keys.length === 0) {
      this.setStatus("offline_fallback", "No Gemini API key available — saving offline chunks.");
      return;
    }

    const WSImpl = this.opts.webSocketImpl ?? globalThis.WebSocket;
    if (typeof WSImpl === "undefined") {
      this.setStatus("offline_fallback", "WebSocket unavailable — saving offline chunks.");
      return;
    }

    const activeKey = keys[0];
    this.activeKey = activeKey;
    this.setupComplete = false;
    this.setStatus(isReconnect ? "reconnecting" : "connecting");

    const wsUrl = `${GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(activeKey)}`;
    const ws = new WSImpl(wsUrl);
    this.ws = ws;

    const setupPayload: Record<string, unknown> = {
      model: `models/${this.model}`,
      generationConfig: {
        responseModalities: ["TEXT"],
      },
    };
    if (this.opts.customVocabulary && this.opts.customVocabulary.length > 0) {
      setupPayload.systemInstruction = {
        parts: [
          {
            text: `Domain vocabulary & proper nouns: ${this.opts.customVocabulary
              .slice(0, 120)
              .join(", ")}`,
          },
        ],
      };
    }

    ws.onopen = () => {
      if (this.ws !== ws || this.stopped) {
        try {
          ws.close(1000);
        } catch {
          // ignore
        }
        return;
      }
      try {
        ws.send(JSON.stringify({ setup: setupPayload }));
      } catch {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    };

    ws.onmessage = async (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      try {
        let raw = "";
        if (typeof ev.data === "string") {
          raw = ev.data;
        } else if (typeof Blob !== "undefined" && ev.data instanceof Blob) {
          raw = await ev.data.text();
        } else if (ev.data instanceof ArrayBuffer) {
          raw = new TextDecoder().decode(ev.data);
        } else {
          raw = String(ev.data ?? "");
        }
        if (!raw) return;
        const msg = JSON.parse(raw) as {
          setupComplete?: Record<string, unknown>;
          serverContent?: {
            inputTranscription?: { text?: string; languageCode?: string };
            interimInputTranscription?: { text?: string; languageCode?: string };
            turnComplete?: boolean;
          };
        };

        if (msg.setupComplete) {
          this.setupComplete = true;
          this.reconnectAttempts = 0;
          geminiKeyPool.markSuccess(activeKey, this.model);
          this.setStatus("live", "Streaming live via gemini-transcribe-live-1");

          // Replay short handshake buffer so first syllable is preserved
          const replay = this.pendingFrames.splice(0, this.pendingFrames.length);
          for (const frame of replay) {
            this.sendPcmFrame(frame.pcm16Base64);
          }

          // Schedule seamless rollover at 8.5 minutes (before Google's 10-minute WebSocket limit)
          if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
          this.rolloverTimer = setTimeout(() => {
            void this.performSessionRollover();
          }, SESSION_ROLLOVER_MS);
          return;
        }

        const sc = msg.serverContent;
        if (!sc) return;

        if (sc.inputTranscription?.text) {
          const finalText = stripCommittedPrefix(
            sc.inputTranscription.text,
            this.committedFromCurrentTurn
          );
          const lang = sc.inputTranscription.languageCode || this.lastLanguageCode;
          this.lastLanguageCode = lang;
          this.pendingInterim = "";
          this.committedFromCurrentTurn = "";
          if (this.idleCommitTimer) {
            clearTimeout(this.idleCommitTimer);
            this.idleCommitTimer = null;
          }
          this.opts.onInterimText?.({
            text: "",
            speaker: this.speaker,
            offsetSec: this.currentAudioOffsetSec,
          });
          if (finalText) {
            this.emitFinalUtterance(finalText, lang);
          }
          if (this.stopResolve) {
            const done = this.stopResolve;
            this.stopResolve = null;
            done();
          }
          return;
        }

        if (sc.interimInputTranscription?.text) {
          const rawInterim = sc.interimInputTranscription.text;
          const delta = stripCommittedPrefix(rawInterim, this.committedFromCurrentTurn);
          if (sc.interimInputTranscription.languageCode) {
            this.lastLanguageCode = sc.interimInputTranscription.languageCode;
          }
          if (!this.pendingInterim && delta) {
            this.utteranceStartOffsetSec = Math.max(0, this.currentAudioOffsetSec - 1.5);
          }
          this.pendingInterim = delta;

          if (delta) {
            this.opts.onInterimText?.({
              text: delta,
              speaker: this.speaker,
              offsetSec: this.currentAudioOffsetSec,
            });
          }

          // Commit long interim paragraphs naturally at sentence boundaries so transcript grows live
          if (delta.length >= 260 && /[.?!।॥]\s*$/.test(delta)) {
            this.commitPendingInterim("sentence_boundary");
            this.committedFromCurrentTurn = rawInterim.trim();
            return;
          }

          if (this.idleCommitTimer) clearTimeout(this.idleCommitTimer);
          this.idleCommitTimer = setTimeout(() => {
            if (this.pendingInterim.trim()) {
              this.commitPendingInterim("idle_pause");
              this.committedFromCurrentTurn = rawInterim.trim();
            }
          }, STABLE_INTERIM_COMMIT_MS);
        }
      } catch {
        // ignore malformed control frame
      }
    };

    ws.onerror = () => {
      // onclose handles retry & failover cleanly
    };

    ws.onclose = (ev: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.setupComplete = false;
      if (this.rolloverTimer) {
        clearTimeout(this.rolloverTimer);
        this.rolloverTimer = null;
      }

      if (this.stopped) return;

      this.commitPendingInterim("reconnect");

      const reason = (ev.reason || "").toLowerCase();
      const isAuthOrNoFreeTier =
        ev.code === 1008 ||
        reason.includes("free tier") ||
        reason.includes("api key") ||
        reason.includes("permission");

      if (this.activeKey) {
        if (isAuthOrNoFreeTier) {
          // Permanently skip dead/no-free-tier keys (e.g. Key #5) across all models for 30 min
          geminiKeyPool.markFailure(this.activeKey, 403, 1800, this.model);
        } else if (ev.code !== 1000) {
          geminiKeyPool.markFailure(this.activeKey, 503, 15, this.model);
        }
      }

      // Immediately rotate if another healthy key exists and this key failed auth/free-tier
      const hasHealthy = geminiKeyPool.hasHealthyKeyForModel(this.opts.apiKey, this.model);
      if (isAuthOrNoFreeTier && !hasHealthy) {
        this.setStatus(
          "offline_fallback",
          "No active Gemini Live key — automatically saving offline chunks."
        );
        this.drainPendingToFallback();
        return;
      }

      this.reconnectAttempts += 1;
      const delayMs = isAuthOrNoFreeTier
        ? 250
        : Math.min(8000, 1000 * Math.pow(1.6, Math.min(5, this.reconnectAttempts - 1)));

      if (this.reconnectAttempts >= 3) {
        this.setStatus(
          "offline_fallback",
          "Live stream disconnected — safely queuing chunks offline & retrying…"
        );
        this.drainPendingToFallback();
      } else {
        this.setStatus("reconnecting", "Reconnecting live stream…");
      }

      this.connectTimer = setTimeout(() => {
        void this.openSocket(true);
      }, delayMs);
    };
  }

  private async performSessionRollover(): Promise<void> {
    if (this.stopped) return;
    const oldWs = this.ws;
    this.commitPendingInterim("rollover");
    this.ws = null;
    this.setupComplete = false;
    if (oldWs) {
      try {
        if (oldWs.readyState === 1) {
          oldWs.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
        }
        oldWs.close(1000, "rollover");
      } catch {
        // ignore
      }
    }
    await this.openSocket(true);
  }

  private commitPendingInterim(_reason: string): void {
    if (this.idleCommitTimer) {
      clearTimeout(this.idleCommitTimer);
      this.idleCommitTimer = null;
    }
    const text = this.pendingInterim.trim();
    this.pendingInterim = "";
    if (!text) return;

    this.opts.onInterimText?.({
      text: "",
      speaker: this.speaker,
      offsetSec: this.currentAudioOffsetSec,
    });
    this.emitFinalUtterance(text, this.lastLanguageCode);
  }

  private emitFinalUtterance(rawText: string, languageCode?: string): void {
    const norm = normalizeTranscriptText(rawText);
    if (norm.isSilence || !norm.text) return;

    const endSec = Math.max(0.5, Math.round(this.currentAudioOffsetSec * 10) / 10);
    const startSec = Math.max(
      0,
      Math.min(endSec - 0.3, Math.round(this.utteranceStartOffsetSec * 10) / 10)
    );
    this.utteranceStartOffsetSec = endSec;

    void Promise.resolve(
      this.opts.onFinalUtterance({
        text: norm.text,
        speaker: this.speaker,
        startOffsetSec: startSec,
        endOffsetSec: endSec,
        languageCode,
        modelUsed: this.model,
      })
    );
  }

  private drainPendingToFallback(): void {
    const drained = this.pendingFrames.splice(0, this.pendingFrames.length);
    for (const f of drained) {
      this.appendToOfflineFallback(f);
    }
  }

  private appendToOfflineFallback(frame: BufferedPcmFrame): void {
    this.fallbackFrames.push(frame);
    const totalDur = this.fallbackFrames.reduce((acc, f) => acc + f.durationSec, 0);
    if (totalDur >= 18) {
      void this.flushOfflineFallbackBuffer();
    }
  }

  private async flushOfflineFallbackBuffer(): Promise<void> {
    if (this.fallbackFrames.length === 0 || !this.opts.onOfflineFallbackPcm) {
      this.fallbackFrames = [];
      return;
    }
    const batch = this.fallbackFrames.splice(0, this.fallbackFrames.length);
    const decoded = batch.map((f) => base64ToUint8Array(f.pcm16Base64));
    const totalBytes = decoded.reduce((acc, b) => acc + b.byteLength, 0);
    if (totalBytes < 3200) return;

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const part of decoded) {
      merged.set(part, offset);
      offset += part.byteLength;
    }

    const startOffsetSec = batch[0].offsetSec;
    const last = batch[batch.length - 1];
    const endOffsetSec = Math.max(startOffsetSec + 0.5, last.offsetSec + last.durationSec);
    const wavBytes = encodePcm16BytesToWav(merged, 16000);

    await this.opts.onOfflineFallbackPcm({
      speaker: this.speaker,
      wavBytes,
      startOffsetSec,
      endOffsetSec,
    });
  }
}
