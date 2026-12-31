import type { AudioChunkPayload, AudioLevels } from "@voicelog/core";

function pickSupportedMimeType(): string {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ];
  for (const mime of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return "audio/webm";
}

/**
 * Browser / Android PWA continuous audio chunker with lightweight RMS Voice Activity Detection.
 * Rolls over every `chunkDurationSec` seconds cleanly into standalone playable/transcribable blobs
 * and drops silent windows so zero quota/storage is wasted during silence.
 */
export class WebContinuousRecorder {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private recorder: MediaRecorder | null = null;
  private levelTimer: number | null = null;
  private chunkTimer: number | null = null;

  private sessionId = "";
  private sessionStartMs = 0;
  private initialOffsetSec = 0;
  private chunkIndex = 0;
  private emittedInRun = 0;
  private targetDurationSec = 12;
  private chunkStartMs = 0;
  private speechFramesInChunk = 0;
  private consecutiveSilenceFrames = 0;
  private totalFramesInChunk = 0;
  private isRunning = false;
  private mimeType = "audio/webm";

  private onChunkReady: (chunk: AudioChunkPayload) => Promise<void>;
  private onLevel: (levels: AudioLevels) => void;

  constructor(opts: {
    onChunkReady: (chunk: AudioChunkPayload) => Promise<void>;
    onLevel: (levels: AudioLevels) => void;
  }) {
    this.onChunkReady = opts.onChunkReady;
    this.onLevel = opts.onLevel;
  }

  async start(opts: {
    sessionId: string;
    chunkDurationSec: number;
    initialOffsetSec?: number;
    initialChunkIndex?: number;
  }): Promise<void> {
    if (this.isRunning) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    this.sessionId = opts.sessionId;
    this.sessionStartMs = Date.now();
    this.initialOffsetSec = Math.max(0, opts.initialOffsetSec ?? 0);
    this.chunkIndex = Math.max(0, Math.floor(opts.initialChunkIndex ?? 0));
    this.emittedInRun = 0;
    this.targetDurationSec = Math.max(8, Math.min(300, opts.chunkDurationSec || 12));
    this.isRunning = true;
    this.mimeType = pickSupportedMimeType();

    // Lightweight local VAD + natural-pause chunk boundary snapper (runs every 100ms, <1% CPU)
    this.audioCtx = new AudioContext();
    const source = this.audioCtx.createMediaStreamSource(this.stream);
    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 512;
    source.connect(this.analyser);

    const dataArray = new Float32Array(this.analyser.fftSize);
    this.levelTimer = window.setInterval(() => {
      if (!this.analyser || !this.isRunning) return;
      this.analyser.getFloatTimeDomainData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) {
        sum += dataArray[i] * dataArray[i];
      }
      const rms = Math.sqrt(sum / dataArray.length);
      this.totalFramesInChunk += 1;
      if (rms > 0.012) {
        this.speechFramesInChunk += 1;
        this.consecutiveSilenceFrames = 0;
      } else {
        this.consecutiveSilenceFrames += 1;
      }
      this.onLevel({ me: Math.min(1, rms * 8), others: 0 });

      // Natural pause-snapping so Web gets snappy 3–10s speaker-differentiated turns!
      const elapsedChunkSec = (Date.now() - this.chunkStartMs) / 1000;
      const minSnapSec = this.emittedInRun === 0 ? 3.5 : Math.max(5, this.targetDurationSec - 5);
      const pauseSnap =
        this.speechFramesInChunk >= 4 &&
        elapsedChunkSec >= minSnapSec &&
        this.consecutiveSilenceFrames >= 6; // 600ms natural pause
      const longSilenceFlush =
        this.speechFramesInChunk >= 3 &&
        // Very short chunks hold too little of each voice to tell speakers apart and waste free
        // requests, so wait for 10s of audio or 4s of silence.
        ((elapsedChunkSec >= Math.min(10, this.targetDurationSec / 2) && this.consecutiveSilenceFrames >= 15) ||
          this.consecutiveSilenceFrames >= 40);
      const hitHardCap = elapsedChunkSec >= this.targetDurationSec + 3;

      if (pauseSnap || longSilenceFlush || hitHardCap) {
        this.rotateSegment();
      }
    }, 100);

    this.startSegmentCapture();
  }

  private startSegmentCapture(): void {
    if (!this.stream) return;
    const chunks: Blob[] = [];
    this.chunkStartMs = Date.now();
    this.speechFramesInChunk = 0;
    this.consecutiveSilenceFrames = 0;
    this.totalFramesInChunk = 0;

    const currentIdx = this.chunkIndex;
    const startMs = this.chunkStartMs;
    const baseOffset = this.initialOffsetSec;
    const sessStart = this.sessionStartMs;

    const recorder = new MediaRecorder(this.stream, {
      mimeType: this.mimeType,
      audioBitsPerSecond: 32000, // Compact 32 kbps Opus (~240 KB/minute!)
    });

    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) chunks.push(ev.data);
    };

    recorder.onstop = async () => {
      const hadSpeech = this.speechFramesInChunk >= 3 || this.totalFramesInChunk < 15;
      const blob = new Blob(chunks, { type: this.mimeType });
      if (!hadSpeech || blob.size < 1200) {
        // Silent chunk skipped by local VAD
        return;
      }
      this.emittedInRun += 1;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const endMs = Date.now();
      const startOffsetSec = baseOffset + Math.max(0, (startMs - sessStart) / 1000);
      const endOffsetSec = Math.max(startOffsetSec + 0.5, baseOffset + Math.max(0, (endMs - sessStart) / 1000));
      await this.onChunkReady({
        id: `${this.sessionId}-web-${currentIdx}-${startMs}`,
        sessionId: this.sessionId,
        chunkIndex: currentIdx,
        speaker: "me",
        recordedAt: startMs,
        startOffsetSec,
        endOffsetSec,
        mimeType: this.mimeType,
        audioBytes: bytes,
      });
    };

    this.recorder = recorder;
    recorder.start();
  }

  private rotateSegment(): void {
    const prev = this.recorder;
    this.chunkIndex += 1;
    if (prev && prev.state === "recording") {
      prev.stop();
    }
    if (this.isRunning) {
      this.startSegmentCapture();
    }
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.isRunning = false;

    if (this.chunkTimer !== null) {
      clearInterval(this.chunkTimer);
      this.chunkTimer = null;
    }
    if (this.levelTimer !== null) {
      clearInterval(this.levelTimer);
      this.levelTimer = null;
    }

    if (this.recorder && this.recorder.state === "recording") {
      const stopped = new Promise<void>((resolve) => {
        const origOnStop = this.recorder!.onstop;
        this.recorder!.onstop = async (ev) => {
          if (origOnStop) await (origOnStop as (e: Event) => unknown).call(this.recorder!, ev);
          resolve();
        };
      });
      this.recorder.stop();
      await stopped;
    }

    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    await this.audioCtx?.close().catch(() => {});
    this.audioCtx = null;
    this.analyser = null;
    this.onLevel({ me: 0, others: 0 });
  }
}

/**
 * Quick single-shot browser microphone recorder for Web Quick Dictation.
 */
export class WebDictationRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private mimeType = "audio/webm";

  async start(): Promise<void> {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.mimeType = pickSupportedMimeType();
    this.chunks = [];
    this.recorder = new MediaRecorder(this.stream, {
      mimeType: this.mimeType,
      audioBitsPerSecond: 32000,
    });
    this.recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) this.chunks.push(ev.data);
    };
    this.recorder.start();
  }

  async stop(): Promise<{ audioBytes: Uint8Array; mimeType: string } | null> {
    if (!this.recorder || this.recorder.state !== "recording") return null;
    const blob = await new Promise<Blob>((resolve) => {
      this.recorder!.onstop = () => resolve(new Blob(this.chunks, { type: this.mimeType }));
      this.recorder!.stop();
    });
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.recorder = null;
    if (blob.size < 800) return null;
    return {
      audioBytes: new Uint8Array(await blob.arrayBuffer()),
      mimeType: this.mimeType,
    };
  }
}

/**
 * Browser 16kHz mono Int16 PCM live streamer for standalone `gemini-transcribe-live-1` WebSocket mode.
 * Applies lightweight RMS speech gating + 400ms pre-roll + 2.6s trailing silence so dead air uses zero TPM.
 */
export class WebLivePcmStreamer {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;
  private startedAtMs = 0;
  private initialOffsetSec = 0;
  private isRunning = false;
  private pending: number[] = [];
  private preRoll: Int16Array[] = [];
  private inSpeech = false;
  private silentFrames = 0;

  private readonly onPcmFrame: (frame: {
    pcmBytes: Uint8Array;
    offsetSec: number;
    durationSec: number;
  }) => void;
  private readonly onLevel: (levels: AudioLevels) => void;

  constructor(opts: {
    onPcmFrame: (frame: { pcmBytes: Uint8Array; offsetSec: number; durationSec: number }) => void;
    onLevel: (levels: AudioLevels) => void;
  }) {
    this.onPcmFrame = opts.onPcmFrame;
    this.onLevel = opts.onLevel;
  }

  async start(opts?: { initialOffsetSec?: number }): Promise<void> {
    if (this.isRunning) return;
    this.initialOffsetSec = Math.max(0, opts?.initialOffsetSec ?? 0);
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.audioCtx = new AudioContext();
    const srcRate = this.audioCtx.sampleRate;
    const source = this.audioCtx.createMediaStreamSource(this.stream);
    const processor = this.audioCtx.createScriptProcessor(4096, 1, 1);
    const silentGain = this.audioCtx.createGain();
    silentGain.gain.value = 0;

    this.startedAtMs = Date.now();
    this.isRunning = true;
    this.pending = [];
    this.preRoll = [];
    this.inSpeech = false;
    this.silentFrames = 0;

    const ratio = srcRate / 16000;
    const FRAME_SAMPLES = 3200; // 200ms @ 16kHz

    processor.onaudioprocess = (ev) => {
      if (!this.isRunning) return;
      const input = ev.inputBuffer.getChannelData(0);
      let sumSq = 0;
      for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
      const rms = Math.sqrt(sumSq / Math.max(1, input.length));
      this.onLevel({ me: Math.min(1, rms * 8), others: 0 });

      // Linear downsample to 16kHz Int16
      const outLen = Math.floor(input.length / ratio);
      for (let i = 0; i < outLen; i++) {
        const idx = i * ratio;
        const lo = Math.floor(idx);
        const hi = Math.min(input.length - 1, lo + 1);
        const frac = idx - lo;
        const sample = input[lo] + (input[hi] - input[lo]) * frac;
        const clamped = Math.max(-1, Math.min(1, sample));
        this.pending.push(Math.round(clamped * 32767));
      }

      while (this.pending.length >= FRAME_SAMPLES) {
        const frame = new Int16Array(this.pending.splice(0, FRAME_SAMPLES));
        let fSq = 0;
        for (let i = 0; i < frame.length; i++) {
          const n = frame[i] / 32768;
          fSq += n * n;
        }
        const fRms = Math.sqrt(fSq / frame.length);
        const isSpeech = fRms >= 0.008;

        if (isSpeech) {
          if (!this.inSpeech) {
            this.inSpeech = true;
            for (const pre of this.preRoll) {
              this.emitInt16(pre);
            }
            this.preRoll = [];
          }
          this.silentFrames = 0;
          this.emitInt16(frame);
        } else if (this.inSpeech) {
          this.silentFrames += 1;
          this.emitInt16(frame);
          if (this.silentFrames >= 13) {
            this.inSpeech = false;
            this.silentFrames = 0;
          }
        } else {
          if (this.preRoll.length >= 2) this.preRoll.shift();
          this.preRoll.push(frame);
        }
      }
    };

    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(this.audioCtx.destination);
    this.processor = processor;
    this.silentGain = silentGain;
  }

  private emitInt16(samples: Int16Array): void {
    const durationSec = samples.length / 16000;
    const elapsedSec = Math.max(durationSec, (Date.now() - this.startedAtMs) / 1000);
    const offsetSec = this.initialOffsetSec + Math.max(0, elapsedSec - durationSec);
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    this.onPcmFrame({ pcmBytes: new Uint8Array(bytes), offsetSec, durationSec });
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.isRunning = false;
    if (this.inSpeech && this.pending.length >= 320) {
      this.emitInt16(new Int16Array(this.pending));
    }
    this.pending = [];
    this.preRoll = [];
    this.processor?.disconnect();
    this.silentGain?.disconnect();
    this.processor = null;
    this.silentGain = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    await this.audioCtx?.close().catch(() => {});
    this.audioCtx = null;
    this.onLevel({ me: 0, others: 0 });
  }
}
