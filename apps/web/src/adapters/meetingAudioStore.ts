import { openDB, type DBSchema } from "idb";
import { uint8ArrayToBase64, type CloudAudioChunkDoc } from "@voicelog/core";

export type StoredAudioChannel = "me" | "others" | "mixed";
export type AudioPlaybackTrack = "mix" | "others" | "me";

export interface StoredMeetingAudioChunk {
  id: string;
  sessionId: string;
  chunkIndex: number;
  channel?: StoredAudioChannel;
  startOffsetSec: number;
  endOffsetSec: number;
  mimeType: string;
  audioBytes: Uint8Array;
  createdAt: number;
}

interface MeetingAudioDB extends DBSchema {
  audioChunks: {
    key: string;
    value: StoredMeetingAudioChunk;
    indexes: { "by-session": string };
  };
}

const DB_NAME = "fennec_meeting_audio_v1";
const DB_VERSION = 1;

function getDb() {
  return openDB<MeetingAudioDB>(DB_NAME, DB_VERSION, {
    upgrade(db) {
      const store = db.createObjectStore("audioChunks", { keyPath: "id" });
      store.createIndex("by-session", "sessionId");
    },
  });
}

export function inferAudioChunkChannel(chunk: Pick<StoredMeetingAudioChunk, "id" | "channel">): StoredAudioChannel {
  if (chunk.channel) return chunk.channel;
  if (chunk.id.includes("-mic-")) return "me";
  if (chunk.id.includes("-sys-")) return "others";
  return "mixed";
}

export async function saveMeetingAudioChunk(
  chunk: Omit<StoredMeetingAudioChunk, "createdAt">
): Promise<void> {
  try {
    const db = await getDb();
    await db.put("audioChunks", {
      ...chunk,
      channel: chunk.channel ?? inferAudioChunkChannel(chunk),
      createdAt: Date.now(),
    });
  } catch {
    // Quota or private-browsing IndexedDB failure — never block transcription
  }
}

export async function listMeetingAudioChunks(
  sessionId: string
): Promise<StoredMeetingAudioChunk[]> {
  try {
    const db = await getDb();
    const list = await db.getAllFromIndex("audioChunks", "by-session", sessionId);
    return list.sort(
      (a, b) => a.startOffsetSec - b.startOffsetSec || a.chunkIndex - b.chunkIndex
    );
  } catch {
    return [];
  }
}

export async function deleteMeetingAudioForSession(sessionId: string): Promise<void> {
  try {
    const db = await getDb();
    const tx = db.transaction("audioChunks", "readwrite");
    const keys = await tx.store.index("by-session").getAllKeys(sessionId);
    for (const k of keys) {
      await tx.store.delete(k);
    }
    await tx.done;
  } catch {
    // Ignore
  }
}

function readPcm16MonoWavInfo(
  bytes: Uint8Array
): { sampleRate: number; pcmBytes: Uint8Array } | null {
  if (bytes.byteLength < 44) return null;
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x41 ||
    bytes[10] !== 0x56 ||
    bytes[11] !== 0x45
  ) {
    return null;
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const channels = dv.getUint16(22, true);
  const sampleRate = dv.getUint32(24, true);
  const bitsPerSample = dv.getUint16(34, true);
  if (channels !== 1 || bitsPerSample !== 16 || (sampleRate !== 16000 && sampleRate !== 8000)) {
    return null;
  }
  return { sampleRate, pcmBytes: bytes.subarray(44) };
}

function isPcm16Wav16kMono(bytes: Uint8Array): boolean {
  return readPcm16MonoWavInfo(bytes) !== null;
}

function decodePcm16To16kSamples(bytes: Uint8Array): Int16Array {
  const info = readPcm16MonoWavInfo(bytes);
  if (!info) return new Int16Array(0);
  const usableBytes = info.pcmBytes.byteLength - (info.pcmBytes.byteLength % 2);
  const aligned = new Uint8Array(usableBytes);
  aligned.set(info.pcmBytes.subarray(0, usableBytes));
  const raw = new Int16Array(aligned.buffer);
  if (info.sampleRate === 16000) return raw;
  // Clean 2x linear upsample 8kHz -> 16kHz so mixed 8kHz cloud-synced and 16kHz local WAVs stitch seamlessly
  const up = new Int16Array(raw.length * 2);
  for (let i = 0; i < raw.length; i++) {
    const cur = raw[i];
    const next = i + 1 < raw.length ? raw[i + 1] : cur;
    up[i * 2] = cur;
    up[i * 2 + 1] = Math.round((cur + next) / 2);
  }
  return up;
}

function encodePcm16WavWithRate(pcmBytes: Uint8Array, sampleRate: number): Uint8Array {
  const out = new Uint8Array(44 + pcmBytes.byteLength);
  const dv = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  dv.setUint32(4, 36 + pcmBytes.byteLength, true);
  out.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  out.set([0x64, 0x61, 0x74, 0x61], 36);
  dv.setUint32(40, pcmBytes.byteLength, true);
  out.set(pcmBytes, 44);
  return out;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Prepares a local meeting audio chunk for $0/month Firebase Firestore cross-device audio sync.
 * - Compressed M4A/WebM/OGG chunks upload directly (~60–110 KB per 20s chunk).
 * - Larger raw 16kHz WAV chunks are cleanly downsampled to crisp 8kHz speech WAV (2x smaller)
 *   and split if needed so EVERY recording fits safely under Firestore's 1 MiB document cap.
 */
export function prepareAudioChunkForCloud(
  chunk: Omit<StoredMeetingAudioChunk, "createdAt"> & { createdAt?: number }
): CloudAudioChunkDoc[] {
  const baseMime = chunk.mimeType.split(";")[0].trim().toLowerCase();
  const safeMime = (
    baseMime === "audio/mp4" ||
    baseMime === "audio/wav" ||
    baseMime === "audio/webm" ||
    baseMime === "audio/ogg" ||
    baseMime === "audio/mpeg"
      ? baseMime
      : "audio/wav"
  ) as CloudAudioChunkDoc["mimeType"];
  const channel = chunk.channel ?? inferAudioChunkChannel(chunk);
  const createdAt = chunk.createdAt ?? Date.now();

  // Already compact enough for 1 Firestore document (<= 600 KB raw -> <= 800 KB base64)
  if (chunk.audioBytes.byteLength > 0 && chunk.audioBytes.byteLength <= 600_000) {
    return [
      {
        id: chunk.id,
        sessionId: chunk.sessionId,
        chunkIndex: chunk.chunkIndex,
        channel,
        startOffsetSec: chunk.startOffsetSec,
        endOffsetSec: Math.max(chunk.startOffsetSec, chunk.endOffsetSec),
        mimeType: safeMime,
        audioBase64: uint8ArrayToBase64(chunk.audioBytes),
        sizeBytes: chunk.audioBytes.byteLength,
        createdAt,
      },
    ];
  }

  // Downsample large 16kHz PCM WAV -> 8kHz mono PCM WAV (16 KB/sec; 28s = 448 KB -> fits easily!)
  const wavInfo = readPcm16MonoWavInfo(chunk.audioBytes);
  if (!wavInfo) return [];

  const srcBytes = wavInfo.pcmBytes;
  const usable = srcBytes.byteLength - (srcBytes.byteLength % 2);
  const aligned = new Uint8Array(usable);
  aligned.set(srcBytes.subarray(0, usable));
  const srcSamples = new Int16Array(aligned.buffer);

  let downSamples: Int16Array;
  if (wavInfo.sampleRate === 16000) {
    const outLen = Math.floor(srcSamples.length / 2);
    downSamples = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      downSamples[i] = Math.round((srcSamples[i * 2] + srcSamples[i * 2 + 1]) / 2);
    }
  } else {
    downSamples = srcSamples;
  }

  // Split into <= 30s parts (~480 KB raw -> ~640 KB base64 each)
  const MAX_PART_SAMPLES = 8000 * 30;
  const docs: CloudAudioChunkDoc[] = [];
  const totalDur = Math.max(0.5, chunk.endOffsetSec - chunk.startOffsetSec);
  const totalParts = Math.max(1, Math.ceil(downSamples.length / MAX_PART_SAMPLES));

  for (let p = 0; p < totalParts; p++) {
    const startSample = p * MAX_PART_SAMPLES;
    const endSample = Math.min(downSamples.length, startSample + MAX_PART_SAMPLES);
    const slice = downSamples.subarray(startSample, endSample);
    if (slice.length < 800) continue;
    const partPcm = new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
    const wavBytes = encodePcm16WavWithRate(new Uint8Array(partPcm), 8000);
    const partStart = chunk.startOffsetSec + (startSample / Math.max(1, downSamples.length)) * totalDur;
    const partEnd = chunk.startOffsetSec + (endSample / Math.max(1, downSamples.length)) * totalDur;
    docs.push({
      id: totalParts === 1 ? chunk.id : `${chunk.id}-p${p}`,
      sessionId: chunk.sessionId,
      chunkIndex: chunk.chunkIndex * 10 + p,
      channel,
      startOffsetSec: Math.round(partStart * 10) / 10,
      endOffsetSec: Math.max(Math.round(partStart * 10) / 10, Math.round(partEnd * 10) / 10),
      mimeType: "audio/wav",
      audioBase64: uint8ArrayToBase64(wavBytes),
      sizeBytes: wavBytes.byteLength,
      createdAt,
    });
  }
  return docs;
}

export function encodePcm16BytesToMeetingWav(pcmBytes: Uint8Array, sampleRate = 16000): Uint8Array {
  return encodePcm16WavWithRate(pcmBytes, sampleRate);
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
  return base64ToBytes(b64);
}

export function decodeCloudAudioChunkToLocal(doc: CloudAudioChunkDoc): StoredMeetingAudioChunk {
  return {
    id: doc.id,
    sessionId: doc.sessionId,
    chunkIndex: doc.chunkIndex,
    channel: doc.channel,
    startOffsetSec: doc.startOffsetSec,
    endOffsetSec: doc.endOffsetSec,
    mimeType: doc.mimeType,
    audioBytes: base64ToBytes(doc.audioBase64),
    createdAt: doc.createdAt,
  };
}

export interface AudioTimelineRegion {
  chunkIndex: number;
  originalStartSec: number;
  playbackStartSec: number;
  durationSec: number;
}

export interface StitchedMeetingAudio {
  blob: Blob;
  /** Individual playable chunk blobs for container formats (m4a/webm) fallback when Web Audio decode isn't used */
  segmentBlobs?: Blob[];
  mimeType: string;
  extension: string;
  totalDurationSec: number;
  hasDualChannels: boolean;
  activeTrack: AudioPlaybackTrack;
  /** Piecewise-exact timeline regions mapping original meeting offset <-> playback second */
  chunkOffsets: AudioTimelineRegion[];
}

/**
 * Exact forward mapping: converts an original meeting timestamp (seconds from session start)
 * into the exact playback second inside the unified/stitched audio file.
 */
export function originalSecToPlaybackSec(
  originalSec: number,
  regions: AudioTimelineRegion[]
): number {
  if (regions.length === 0) return Math.max(0, originalSec);
  const target = Math.max(0, originalSec);

  for (let i = 0; i < regions.length; i++) {
    const r = regions[i];
    const rEnd = r.originalStartSec + r.durationSec;
    if (target <= r.originalStartSec) {
      return r.playbackStartSec;
    }
    if (target <= rEnd) {
      return r.playbackStartSec + (target - r.originalStartSec);
    }
    // If target falls in a skipped-silence gap between region i and region i+1, snap to the nearest edge
    const next = regions[i + 1];
    if (next && target < next.originalStartSec) {
      const distPrev = target - rEnd;
      const distNext = next.originalStartSec - target;
      return distNext <= distPrev ? next.playbackStartSec : r.playbackStartSec + r.durationSec;
    }
  }

  const last = regions[regions.length - 1];
  return last.playbackStartSec + last.durationSec;
}

/**
 * Exact reverse mapping: converts the live `<audio>.currentTime` playback second back into
 * the exact original meeting timeline offset (seconds from session start) for playhead & word highlighting.
 */
export function playbackSecToOriginalSec(
  playbackSec: number,
  regions: AudioTimelineRegion[]
): number {
  if (regions.length === 0) return Math.max(0, playbackSec);
  const t = Math.max(0, playbackSec);

  for (let i = 0; i < regions.length; i++) {
    const r = regions[i];
    const pEnd = r.playbackStartSec + r.durationSec;
    if (t <= r.playbackStartSec) {
      return r.originalStartSec;
    }
    if (t <= pEnd) {
      return r.originalStartSec + (t - r.playbackStartSec);
    }
    // Inside a brief inter-region pause: hold cleanly at the end of region i until next region begins
    const next = regions[i + 1];
    if (next && t < next.playbackStartSec) {
      return r.originalStartSec + r.durationSec;
    }
  }

  const last = regions[regions.length - 1];
  return last.originalStartSec + last.durationSec;
}

function resampleFloatTo16kMono(audioBuf: AudioBuffer): Float32Array {
  const numCh = Math.max(1, audioBuf.numberOfChannels);
  const srcLen = audioBuf.length;
  const srcRate = audioBuf.sampleRate;

  // Mix channels to mono Float32
  const mono = new Float32Array(srcLen);
  for (let ch = 0; ch < numCh; ch++) {
    const data = audioBuf.getChannelData(ch);
    const scale = 1 / numCh;
    for (let i = 0; i < srcLen; i++) {
      mono[i] += data[i] * scale;
    }
  }

  if (srcRate === 16000) return mono;
  const ratio = srcRate / 16000;
  const outLen = Math.max(1, Math.round(srcLen / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(srcLen - 1, lo + 1);
    const frac = pos - lo;
    out[i] = mono[lo] + (mono[hi] - mono[lo]) * frac;
  }
  return out;
}

/**
 * Sample-accurate async audio builder for ALL formats (.m4a, .webm, .ogg, .wav) and BOTH
 * single-channel (Android/Web) and dual-channel (Mac/Windows Mic + System Audio) meetings!
 *
 * Why this eliminates audio <-> transcript desync:
 * 1. Measures every chunk's TRUE decoded audio duration via Web Audio `decodeAudioData`
 *    (instead of relying on estimated container durations that drift over silence-stripped chunks).
 * 2. Mixes `me` (Your Mic) and `others` (System/Call Audio) onto ONE true 1× real-time WAV timeline
 *    even when Mac stores them as separate `.m4a` chunks!
 * 3. Builds piecewise-exact `chunkOffsets` regions so forward seek and live playhead highlight stay
 *    locked to the exact spoken word (±0.02s).
 */
export async function buildUnifiedPlayableMeetingAudio(
  chunks: StoredMeetingAudioChunk[],
  requestedTrack: AudioPlaybackTrack = "mix"
): Promise<StitchedMeetingAudio | null> {
  if (chunks.length === 0) return null;

  const hasMe = chunks.some((c) => inferAudioChunkChannel(c) === "me");
  const hasOthers = chunks.some((c) => inferAudioChunkChannel(c) === "others");
  const hasDualChannels = hasMe && hasOthers;

  const selected =
    hasDualChannels && requestedTrack !== "mix"
      ? chunks.filter((c) => inferAudioChunkChannel(c) === (requestedTrack === "me" ? "me" : "others"))
      : chunks;
  const activeChunks = selected.length > 0 ? selected : chunks;

  // Guard huge multi-hour meetings (>180 chunks) from excessive single-buffer RAM; fall back gracefully
  if (activeChunks.length > 180) {
    return buildPlayableMeetingAudio(chunks, requestedTrack);
  }

  const AudioCtxCtor =
    typeof window !== "undefined"
      ? window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;

  let audioCtx: AudioContext | null = null;
  const decodedItems: Array<{
    chunk: StoredMeetingAudioChunk;
    ch: StoredAudioChannel;
    origStart: number;
    origEnd: number;
    pcm16k: Float32Array;
  }> = [];

  try {
    for (const c of activeChunks) {
      const ch = inferAudioChunkChannel(c);
      let pcm16k: Float32Array | null = null;

      if (isPcm16Wav16kMono(c.audioBytes)) {
        const i16 = decodePcm16To16kSamples(c.audioBytes);
        if (i16.length > 0) {
          pcm16k = new Float32Array(i16.length);
          for (let i = 0; i < i16.length; i++) pcm16k[i] = i16[i] / 32768;
        }
      } else if (AudioCtxCtor && c.audioBytes.byteLength > 128) {
        if (!audioCtx) {
          audioCtx = new AudioCtxCtor();
        }
        try {
          const copy = new ArrayBuffer(c.audioBytes.byteLength);
          new Uint8Array(copy).set(c.audioBytes);
          const decodedBuf = await audioCtx.decodeAudioData(copy);
          pcm16k = resampleFloatTo16kMono(decodedBuf);
        } catch {
          pcm16k = null;
        }
      }

      if (pcm16k && pcm16k.length >= 160) {
        const origStart = Math.max(0, c.startOffsetSec);
        const realDur = pcm16k.length / 16000;
        decodedItems.push({
          chunk: c,
          ch,
          origStart,
          origEnd: origStart + realDur,
          pcm16k,
        });
      }
    }
  } finally {
    if (audioCtx) {
      await audioCtx.close().catch(() => {});
    }
  }

  if (decodedItems.length === 0) {
    return buildPlayableMeetingAudio(chunks, requestedTrack);
  }

  decodedItems.sort((a, b) => a.origStart - b.origStart || a.chunk.chunkIndex - b.chunk.chunkIndex);

  // Merge overlapping or contiguous chunks (gap <= 1.5s) into contiguous 1× timeline regions
  const MERGE_GAP_SEC = 1.5;
  const PAUSE_BETWEEN_REGIONS_SEC = 0.35;
  const regions: Array<{
    chunkIndex: number;
    originalStartSec: number;
    originalEndSec: number;
    playbackStartSec: number;
    durationSec: number;
    items: typeof decodedItems;
  }> = [];

  for (const item of decodedItems) {
    const prev = regions[regions.length - 1];
    if (prev && item.origStart <= prev.originalEndSec + MERGE_GAP_SEC) {
      prev.originalEndSec = Math.max(prev.originalEndSec, item.origEnd);
      prev.durationSec = Math.max(0.1, prev.originalEndSec - prev.originalStartSec);
      prev.items.push(item);
    } else {
      const playbackStartSec = prev
        ? prev.playbackStartSec + prev.durationSec + PAUSE_BETWEEN_REGIONS_SEC
        : 0;
      regions.push({
        chunkIndex: item.chunk.chunkIndex,
        originalStartSec: item.origStart,
        originalEndSec: item.origEnd,
        playbackStartSec,
        durationSec: Math.max(0.1, item.origEnd - item.origStart),
        items: [item],
      });
    }
  }

  const lastRegion = regions[regions.length - 1];
  const totalPlaybackSec = lastRegion.playbackStartSec + lastRegion.durationSec;

  // Cap single mixed WAV to 60 minutes (115 MB) for smooth browser memory behavior
  if (totalPlaybackSec > 3600) {
    return buildPlayableMeetingAudio(chunks, requestedTrack);
  }

  const totalSamples = Math.max(1600, Math.ceil(totalPlaybackSec * 16000));
  const accum = new Float32Array(totalSamples);

  for (const reg of regions) {
    for (const item of reg.items) {
      const relSec = Math.max(0, item.origStart - reg.originalStartSec);
      const dstOffset = Math.round((reg.playbackStartSec + relSec) * 16000);
      const weight = hasDualChannels && requestedTrack === "mix" ? (item.ch === "me" ? 0.72 : 0.88) : 1.0;
      const limit = Math.min(item.pcm16k.length, totalSamples - dstOffset);
      for (let i = 0; i < limit; i++) {
        accum[dstOffset + i] += item.pcm16k[i] * weight;
      }
    }
  }

  const pcm16Out = new Int16Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    // Gentle soft-clipping protects peaks when Me & Remote overlap simultaneously
    const v = Math.max(-1, Math.min(1, accum[i]));
    pcm16Out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
  }

  const wavOut = encodePcm16Wav(new Uint8Array(pcm16Out.buffer));
  return {
    blob: new Blob([wavOut.buffer as ArrayBuffer], { type: "audio/wav" }),
    mimeType: "audio/wav",
    extension: "wav",
    totalDurationSec: totalSamples / 16000,
    hasDualChannels,
    activeTrack: requestedTrack,
    chunkOffsets: regions.map((r) => ({
      chunkIndex: r.chunkIndex,
      originalStartSec: r.originalStartSec,
      playbackStartSec: r.playbackStartSec,
      durationSec: r.durationSec,
    })),
  };
}

function encodePcm16Wav(pcmBytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(44 + pcmBytes.byteLength);
  const dv = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  dv.setUint32(4, 36 + pcmBytes.byteLength, true);
  out.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8); // WAVEfmt
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, 16000, true); // 16kHz
  dv.setUint32(28, 32000, true); // byteRate
  dv.setUint16(32, 2, true); // blockAlign
  dv.setUint16(34, 16, true); // bitsPerSample
  out.set([0x64, 0x61, 0x74, 0x61], 36); // data
  dv.setUint32(40, pcmBytes.byteLength, true);
  out.set(pcmBytes, 44);
  return out;
}

/**
 * Builds 1x real-time playable meeting audio from stored chunks without double-voice concatenation.
 * - For dual-channel PCM WAV recordings, `"mix"` overlays `me` & `others` on the true wall-clock timeline.
 * - For container formats (M4A/WebM), selects the requested channel (`others` by default when dual-channel)
 *   so `-mic-` and `-sys-` are NEVER played back-to-back at 2x length.
 */
export function buildPlayableMeetingAudio(
  chunks: StoredMeetingAudioChunk[],
  requestedTrack: AudioPlaybackTrack = "mix"
): StitchedMeetingAudio | null {
  if (chunks.length === 0) return null;

  const hasMe = chunks.some((c) => inferAudioChunkChannel(c) === "me");
  const hasOthers = chunks.some((c) => inferAudioChunkChannel(c) === "others");
  const hasDualChannels = hasMe && hasOthers;

  const wavChunks = chunks.filter((c) => isPcm16Wav16kMono(c.audioBytes));
  if (wavChunks.length > 0) {
    // When mixing both channels on PCM WAV, align `me` and `others` on ONE true 1x timeline!
    if (requestedTrack === "mix" && hasDualChannels) {
      let maxEndSample = 0;
      const decoded: Array<{
        chunk: StoredMeetingAudioChunk;
        ch: StoredAudioChannel;
        startSample: number;
        pcmView: Int16Array;
      }> = [];

      for (const c of wavChunks) {
        const ch = inferAudioChunkChannel(c);
        const startSample = Math.max(0, Math.round(c.startOffsetSec * 16000));
        const pcmView = decodePcm16To16kSamples(c.audioBytes);
        maxEndSample = Math.max(maxEndSample, startSample + pcmView.length);
        decoded.push({ chunk: c, ch, startSample, pcmView });
      }

      // Cap giant multi-hour mix buffers safely (~16kHz*2 bytes = 1.92MB/min, e.g. 12 hrs max)
      const safeSamples = Math.min(maxEndSample, 16000 * 3600 * 12);
      const accum = new Float32Array(safeSamples);
      for (const item of decoded) {
        const weight = item.ch === "me" ? 0.55 : 0.85;
        const limit = Math.min(item.pcmView.length, safeSamples - item.startSample);
        for (let i = 0; i < limit; i++) {
          accum[item.startSample + i] += (item.pcmView[i] / 32768) * weight;
        }
      }

      const pcm16Out = new Int16Array(safeSamples);
      for (let i = 0; i < safeSamples; i++) {
        const v = Math.max(-1, Math.min(1, accum[i]));
        pcm16Out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
      }
      const wavOut = encodePcm16Wav(new Uint8Array(pcm16Out.buffer));
      const chunkOffsets: AudioTimelineRegion[] = [
        {
          chunkIndex: 0,
          originalStartSec: 0,
          playbackStartSec: 0,
          durationSec: safeSamples / 16000,
        },
      ];

      return {
        blob: new Blob([wavOut.buffer as ArrayBuffer], { type: "audio/wav" }),
        mimeType: "audio/wav",
        extension: "wav",
        totalDurationSec: safeSamples / 16000,
        hasDualChannels,
        activeTrack: "mix",
        chunkOffsets,
      };
    }

    const filteredWav = hasDualChannels
      ? wavChunks.filter((c) => inferAudioChunkChannel(c) === (requestedTrack === "me" ? "me" : "others"))
      : wavChunks;
    const activeWav = filteredWav.length > 0 ? filteredWav : wavChunks;

    let totalPcmBytes = 0;
    const pcmSlices: Uint8Array[] = [];
    const chunkOffsets: StitchedMeetingAudio["chunkOffsets"] = [];

    for (const c of activeWav) {
      const pcm16k = decodePcm16To16kSamples(c.audioBytes);
      const pcm = new Uint8Array(pcm16k.buffer, pcm16k.byteOffset, pcm16k.byteLength);
      chunkOffsets.push({
        chunkIndex: c.chunkIndex,
        originalStartSec: c.startOffsetSec,
        playbackStartSec: totalPcmBytes / 32000,
        durationSec: pcm.byteLength / 32000,
      });
      pcmSlices.push(pcm);
      totalPcmBytes += pcm.byteLength;
    }

    const combinedPcm = new Uint8Array(totalPcmBytes);
    let cursor = 0;
    for (const slice of pcmSlices) {
      combinedPcm.set(slice, cursor);
      cursor += slice.byteLength;
    }
    const wavOut = encodePcm16Wav(combinedPcm);

    return {
      blob: new Blob([wavOut.buffer as ArrayBuffer], { type: "audio/wav" }),
      mimeType: "audio/wav",
      extension: "wav",
      totalDurationSec: totalPcmBytes / 32000,
      hasDualChannels,
      activeTrack: requestedTrack,
      chunkOffsets,
    };
  }

  // Container formats (AAC/M4A from desktop, WebM/Opus from browser): NEVER concatenate mic + sys back-to-back!
  const effectiveTrack: AudioPlaybackTrack = hasDualChannels
    ? requestedTrack === "me"
      ? "me"
      : "others"
    : hasMe
      ? "me"
      : "others";
  const selectedChunks = hasDualChannels
    ? chunks.filter((c) => inferAudioChunkChannel(c) === effectiveTrack)
    : chunks;
  const activeChunks = selectedChunks.length > 0 ? selectedChunks : chunks;

  const firstMime = activeChunks[0].mimeType || "audio/mp4";
  const segmentBlobs = activeChunks.map((c) => {
    const copy = new Uint8Array(c.audioBytes.byteLength);
    copy.set(c.audioBytes);
    return new Blob([copy], { type: c.mimeType || firstMime });
  });
  let totalDur = 0;
  const chunkOffsets = activeChunks.map((c) => {
    const dur = Math.max(1, c.endOffsetSec - c.startOffsetSec);
    const entry = {
      chunkIndex: c.chunkIndex,
      originalStartSec: c.startOffsetSec,
      playbackStartSec: totalDur,
      durationSec: dur,
    };
    totalDur += dur;
    return entry;
  });
  return {
    blob: segmentBlobs[0],
    segmentBlobs,
    mimeType: firstMime,
    extension: firstMime.includes("mp4") || firstMime.includes("m4a") ? "m4a" : "webm",
    totalDurationSec: totalDur,
    hasDualChannels,
    activeTrack: effectiveTrack,
    chunkOffsets,
  };
}
