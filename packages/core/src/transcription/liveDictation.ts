import type { TranscriptionResult } from "../types.js";
import { firstGood } from "./dictationText.js";
import { geminiKeyPool } from "./geminiKeyPool.js";
import { GEMINI_TRANSCRIBE_LIVE_MODEL } from "./geminiTranscribeLive.js";
import { normalizeTranscriptText } from "./prompts.js";
import type { TranscriptionRouter } from "./router.js";
import { SpeechBreaks } from "./speechBreaks.js";
import { deterministicRomanizeIndic } from "./transliterate.js";

const LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** Ends the wait for more words once the last ones have settled. */
const SETTLE_MS = 90;
const FINAL_WAIT_MS = 1_800;
/** If the live connection has not delivered by then, the recording itself is transcribed as well. */
const BACKUP_AFTER_MS = 800;

const LANGUAGE_HINT =
  "The speaker is Indian and switches freely between Telugu, Hindi and English, even from one sentence to the next. Decide the language of every sentence on its own.";

export interface LiveDictationOptions {
  router: TranscriptionRouter;
  geminiApiKey: string;
  vocabulary?: string[];
  /** Called with everything heard so far, in Latin letters. */
  onPreview?: (text: string) => void;
  webSocketImpl?: typeof WebSocket;
}

/**
 * One dictation. Speech is transcribed while it is being spoken, so when the key is released the text
 * is nearly ready. The complete recording is kept as a backup for a bad connection.
 */
export class LiveDictation {
  private socket: WebSocket | null = null;
  private ready = false;
  private failed = false;
  private closed = false;
  private attempts = 0;
  /** Everything recorded, in 100 ms pieces, with the places where a sentence break was marked. */
  private frames: string[] = [];
  private breaksAfter = new Map<number, "pause" | "gap">();
  private lastBreak: "pause" | "gap" = "pause";
  /** Sentences tidied while the user is still speaking, so only the last ones are left at the end. */
  private tidied: Array<Promise<string>> = [];
  private tidiedFinals = 0;
  private readonly breaks = new SpeechBreaks();
  private sent = 0;
  /** Pieces before this one have been turned into final text. */
  private confirmed = 0;
  private connectionStart = 0;
  private finals: string[] = [];
  private interim = "";
  private endedAt = 0;
  /** The service has heard speech that it has not turned into final text yet. */
  private midSentence = false;
  private finalAfterEnd = false;
  private settle: ReturnType<typeof setTimeout> | undefined;
  private onText: (() => void) | null = null;
  private onFailure: (() => void) | null = null;

  constructor(private readonly opts: LiveDictationOptions) {
    this.connect();
  }

  /** Adds 100 ms of 16 kHz sound. Everything spoken before the connection is up is sent afterwards. */
  push(pcm16Base64: string): void {
    if (this.closed || this.failed) return;
    this.frames.push(pcm16Base64);
    const mark = this.breaks.push(Uint8Array.from(atob(pcm16Base64), (c) => c.charCodeAt(0)));
    if (mark) this.breaksAfter.set(this.frames.length, mark);
    this.sendNew();
  }

  private sendNew(): void {
    while (this.ready && this.sent < this.frames.length) {
      this.send(this.frames[this.sent++]);
      const mark = this.breaksAfter.get(this.sent);
      if (mark) {
        this.lastBreak = mark;
        this.sendEnd();
      }
    }
  }

  cancel(): void {
    this.closed = true;
    this.close();
  }

  async finish(recording: {
    audioBytes: Uint8Array | null;
    mimeType: string;
    heardSpeech: boolean;
    activeApp?: string;
  }): Promise<TranscriptionResult> {
    const started = Date.now();
    this.endedAt = started;
    if (this.ready) this.sendEnd();

    type Heard = { rest: string; tidied: Array<Promise<string>>; provider: "gemini" | "groq" };
    const live = async (): Promise<Heard> => {
      const complete = await this.waitForText();
      if (!this.text()) throw new Error("Live transcription returned nothing.");
      if (!complete) throw new Error("The last words did not arrive.");
      return { rest: this.text(this.tidiedFinals), tidied: this.tidied, provider: "gemini" };
    };
    const backup = async (): Promise<Heard> => {
      if (!recording.audioBytes || !recording.heardSpeech) throw new Error("No speech.");
      const res = await this.opts.router.transcribeWholeDictation(recording.audioBytes, recording.mimeType);
      if (res.isSilence || !res.text.trim()) throw new Error("No speech.");
      return { rest: res.text, tidied: [], provider: res.provider === "groq" ? "groq" : "gemini" };
    };

    let heard: Heard | null = null;
    let problem: unknown = null;
    try {
      // The live service is sometimes overloaded and stays silent. Nothing heard so far means it is not
      // worth waiting for.
      const healthy = this.finals.length > 0 || this.interim !== "";
      heard = await firstGood([live, backup], healthy ? BACKUP_AFTER_MS : 0);
    } catch (err) {
      problem = err;
      // A sentence without its last words is still better than nothing
      if (this.text()) heard = { rest: this.text(this.tidiedFinals), tidied: this.tidied, provider: "gemini" };
    } finally {
      this.closed = true;
      this.close();
    }

    const speechMs = Date.now() - started;
    const scriptMode = this.opts.router.scriptMode;
    if (!heard) {
      // Silence is a normal outcome. A real failure with speech in the recording is not.
      if (recording.heardSpeech && problem instanceof Error && !/No speech|returned nothing/.test(problem.message)) {
        throw problem;
      }
      return { text: "", isSilence: true, provider: "gemini", scriptMode, latencyMs: speechMs };
    }

    const [edited, ...before] = await Promise.all([
      this.opts.router.polishDictationText({ rawText: heard.rest, activeApp: recording.activeApp }),
      ...heard.tidied,
    ]);
    const text = [...before, edited.text].filter((t) => t.trim()).join(" ");
    const totalAfterStopMs = Date.now() - started;
    return {
      text,
      isSilence: !text,
      provider: heard.provider,
      scriptMode,
      latencyMs: totalAfterStopMs,
      timing: {
        chunksTranscribedWhileSpeaking: this.finals.length,
        tailAudioSec: 0,
        stopCaptureMs: 0,
        tailSttMs: speechMs,
        polishMs: edited.latencyMs,
        injectMs: 0,
        totalAfterStopMs,
        sttProvider: heard.provider,
        polishProvider: edited.polishProvider,
        activeApp: recording.activeApp,
      },
    };
  }

  private connect(): void {
    const WS = this.opts.webSocketImpl ?? globalThis.WebSocket;
    const keys = geminiKeyPool.getOrderedKeys(this.opts.geminiApiKey, GEMINI_TRANSCRIBE_LIVE_MODEL);
    if (!WS || keys.length === 0 || this.attempts >= 3) {
      this.fail();
      return;
    }
    this.attempts += 1;
    const key = keys[0];
    let ws: WebSocket;
    try {
      ws = new WS(`${LIVE_URL}?key=${encodeURIComponent(key)}`);
    } catch {
      this.fail();
      return;
    }
    this.socket = ws;
    ws.onopen = () => {
      const names = this.opts.vocabulary?.slice(0, 120).join(", ");
      const hint = names ? `${LANGUAGE_HINT} Names and terms: ${names}.` : LANGUAGE_HINT;
      const setup = {
        model: `models/${GEMINI_TRANSCRIBE_LIVE_MODEL}`,
        generationConfig: { responseModalities: ["TEXT"] },
        systemInstruction: { parts: [{ text: hint }] },
      };
      ws.send(JSON.stringify({ setup }));
    };
    ws.onmessage = (ev: MessageEvent) => void this.receive(ws, key, ev.data);
    ws.onerror = () => {};
    ws.onclose = (ev: CloseEvent) => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.ready = false;
      if (this.closed) return;
      const refused = ev.code === 1008 || /free tier|api key|permission/i.test(ev.reason || "");
      geminiKeyPool.markFailure(key, refused ? 403 : 503, refused ? 1800 : 15, GEMINI_TRANSCRIBE_LIVE_MODEL);
      // Go on with another key, starting from the last sentence that was confirmed
      this.interim = "";
      this.connect();
    };
  }

  private async receive(ws: WebSocket, key: string, data: unknown): Promise<void> {
    let msg: {
      setupComplete?: unknown;
      serverContent?: { inputTranscription?: { text?: string }; interimInputTranscription?: { text?: string } };
      voiceActivity?: { type?: string; audioOffset?: string };
    };
    try {
      const raw =
        typeof data === "string"
          ? data
          : data instanceof ArrayBuffer
            ? new TextDecoder().decode(data)
            : await (data as Blob).text();
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (this.socket !== ws) return;
    if (msg.setupComplete) {
      geminiKeyPool.markSuccess(key, GEMINI_TRANSCRIBE_LIVE_MODEL);
      this.ready = true;
      this.connectionStart = this.sent = this.confirmed;
      this.sendNew();
      if (this.endedAt) this.sendEnd();
      return;
    }
    if (msg.voiceActivity?.type === "ACTIVITY_START") this.midSentence = true;
    if (msg.voiceActivity?.type === "ACTIVITY_END") {
      this.midSentence = false;
      const seconds = Number.parseFloat(msg.voiceActivity.audioOffset ?? "");
      if (seconds > 0) this.confirmed = Math.min(this.sent, this.connectionStart + Math.floor(seconds * 10));
    }
    const final = msg.serverContent?.inputTranscription?.text?.trim();
    const interim = msg.serverContent?.interimInputTranscription?.text?.trim();
    if (final) {
      this.finals.push(final);
      this.interim = "";
      if (!this.endedAt && this.lastBreak === "pause") this.tidyFinished();
    } else if (interim) {
      this.interim = interim;
    } else {
      return;
    }
    if (!this.endedAt) this.opts.onPreview?.(deterministicRomanizeIndic(this.text()));
    if (this.endedAt && final) {
      this.finalAfterEnd = true;
      clearTimeout(this.settle);
      this.settle = setTimeout(() => this.onText?.(), SETTLE_MS);
    }
  }

  private text(fromFinal = 0): string {
    return normalizeTranscriptText([...this.finals.slice(fromFinal), this.interim].filter(Boolean).join(" ")).text;
  }

  private tidyFinished(): void {
    const rawText = this.text(this.tidiedFinals);
    if (rawText.split(/\s+/).length < 25) return;
    this.tidiedFinals = this.finals.length;
    this.tidied.push(this.opts.router.polishDictationText({ rawText }).then((r) => r.text));
  }

  /** Waits for the last words. False if they never came. */
  private waitForText(): Promise<boolean> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(limit);
        clearTimeout(this.settle);
        this.onText = this.onFailure = null;
        resolve(!this.failed && (this.finalAfterEnd || allSaid));
      };
      // The user had already gone quiet, and everything before that is final
      const allSaid = this.finals.length > 0 && !this.midSentence && !this.interim;
      const limit = setTimeout(done, allSaid ? 250 : FINAL_WAIT_MS);
      this.onText = done;
      this.onFailure = done;
      if (this.failed) done();
    });
  }

  private fail(): void {
    this.failed = true;
    this.onFailure?.();
  }

  private send(data: string): void {
    try {
      this.socket?.send(JSON.stringify({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data } } }));
    } catch {
      // onclose reports the problem
    }
  }

  private sendEnd(): void {
    try {
      this.socket?.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    } catch {
      // onclose reports the problem
    }
  }

  private close(): void {
    const ws = this.socket;
    this.socket = null;
    this.ready = false;
    try {
      ws?.close(1000);
    } catch {
      // already closed
    }
  }
}
