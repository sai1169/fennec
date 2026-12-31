import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import { uint8ArrayToBase64, type CloudAudioChunkDoc } from "@voicelog/core";
import { compactAudio } from "./compactAudio";
import { buildZip } from "./zip";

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

/** `unknown` marks audio saved before upload tracking existed; it is checked against the cloud once. */
export type AudioUploadStatus = "pending" | "uploaded" | "unknown";

export interface AudioUploadState {
  id: string;
  sessionId: string;
  status: AudioUploadStatus;
  sizeBytes: number;
}

interface MeetingAudioDB extends DBSchema {
  audioChunks: {
    key: string;
    value: StoredMeetingAudioChunk;
    indexes: { "by-session": string };
  };
  uploads: {
    key: string;
    value: AudioUploadState;
    indexes: { "by-session": string; "by-status": AudioUploadStatus };
  };
}

const DB_NAME = "fennec_meeting_audio_v1";
const DB_VERSION = 2;

let dbPromise: Promise<IDBPDatabase<MeetingAudioDB>> | null = null;

function getDb(): Promise<IDBPDatabase<MeetingAudioDB>> {
  if (!dbPromise) {
    dbPromise = openDB<MeetingAudioDB>(DB_NAME, DB_VERSION, {
      async upgrade(db, oldVersion, _newVersion, tx) {
        if (oldVersion < 1) {
          const store = db.createObjectStore("audioChunks", { keyPath: "id" });
          store.createIndex("by-session", "sessionId");
        }
        const uploads = db.createObjectStore("uploads", { keyPath: "id" });
        uploads.createIndex("by-session", "sessionId");
        uploads.createIndex("by-status", "status");
        if (oldVersion >= 1) {
          let cursor = await tx.objectStore("audioChunks").openCursor();
          while (cursor) {
            const c = cursor.value;
            void tx.objectStore("uploads").put({
              id: c.id,
              sessionId: c.sessionId,
              status: "unknown",
              sizeBytes: c.audioBytes?.byteLength ?? 0,
            });
            cursor = await cursor.continue();
          }
        }
      },
      terminated() {
        dbPromise = null;
      },
    }).catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

export function inferAudioChunkChannel(chunk: Pick<StoredMeetingAudioChunk, "id" | "channel">): StoredAudioChannel {
  if (chunk.channel) return chunk.channel;
  if (chunk.id.includes("-mic-")) return "me";
  if (chunk.id.includes("-sys-")) return "others";
  return "mixed";
}

/** Rejects when the audio could not be saved, so the caller can keep its queued copy. */
export async function saveMeetingAudioChunk(
  chunk: Omit<StoredMeetingAudioChunk, "createdAt"> & { createdAt?: number },
  uploadStatus: AudioUploadStatus = "pending"
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(["audioChunks", "uploads"], "readwrite");
  const existing = await tx.objectStore("audioChunks").get(chunk.id);
  await tx.objectStore("audioChunks").put({
    ...chunk,
    channel: chunk.channel ?? inferAudioChunkChannel(chunk),
    // createdAt is immutable in the cloud rules, so saving a chunk again must not change it.
    createdAt: existing?.createdAt ?? chunk.createdAt ?? Date.now(),
  });
  if (!existing || uploadStatus === "uploaded") {
    await tx.objectStore("uploads").put({
      id: chunk.id,
      sessionId: chunk.sessionId,
      status: uploadStatus,
      sizeBytes: chunk.audioBytes.byteLength,
    });
  }
  await tx.done;
}

export async function listAudioUploads(status: AudioUploadStatus): Promise<AudioUploadState[]> {
  return (await getDb()).getAllFromIndex("uploads", "by-status", status);
}

export async function getMeetingAudioChunk(id: string): Promise<StoredMeetingAudioChunk | undefined> {
  return (await getDb()).get("audioChunks", id);
}

export async function setAudioUploadStatus(ids: string[], status: AudioUploadStatus): Promise<void> {
  const db = await getDb();
  const tx = db.transaction("uploads", "readwrite");
  for (const id of ids) {
    const cur = await tx.store.get(id);
    if (cur) await tx.store.put({ ...cur, status });
  }
  await tx.done;
}

export interface AudioStorageStats {
  chunks: number;
  uploaded: number;
  bytes: number;
}

/** Totals for one meeting, or for everything on this device when no session is given. */
export async function getAudioStorageStats(sessionId?: string): Promise<AudioStorageStats> {
  const db = await getDb();
  const rows = sessionId
    ? await db.getAllFromIndex("uploads", "by-session", sessionId)
    : await db.getAll("uploads");
  return {
    chunks: rows.length,
    uploaded: rows.filter((r) => r.status === "uploaded").length,
    bytes: rows.reduce((sum, r) => sum + r.sizeBytes, 0),
  };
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
    const tx = db.transaction(["audioChunks", "uploads"], "readwrite");
    for (const name of ["audioChunks", "uploads"] as const) {
      const store = tx.objectStore(name);
      for (const k of await store.index("by-session").getAllKeys(sessionId)) await store.delete(k);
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
  const baseMime = chunk.mimeType.split(";")[0].trim().toLowerCase().replace(/^audio\/(x-)?m4a$/, "audio/mp4");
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

/**
 * Like `prepareAudioChunkForCloud`, but also handles compressed chunks above the per-document
 * limit by decoding and splitting them, so no part of a meeting is silently left out.
 */
export async function prepareAudioChunkForCloudAsync(
  chunk: StoredMeetingAudioChunk
): Promise<CloudAudioChunkDoc[]> {
  chunk = await compactAudio(chunk);
  const direct = prepareAudioChunkForCloud(chunk);
  if (direct.length > 0 || chunk.audioBytes.byteLength === 0) return direct;
  const pcm = await decodeChunkTo16k(chunk);
  if (!pcm) return [];
  return prepareAudioChunkForCloud({
    ...chunk,
    mimeType: "audio/wav",
    audioBytes: encodePcm16WavWithRate(floatToPcm16Bytes(pcm), 16000),
  });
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

function floatToPcm16Bytes(samples: Float32Array): Uint8Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    out[i] = Math.round(v < 0 ? v * 32768 : v * 32767);
  }
  return new Uint8Array(out.buffer);
}

let sharedDecoder: BaseAudioContext | null = null;

/** Decodes any stored chunk (m4a, webm, ogg, wav) to 16 kHz mono, or null if it is unreadable. */
export async function decodeChunkTo16k(
  chunk: Pick<StoredMeetingAudioChunk, "audioBytes">
): Promise<Float32Array | null> {
  if (isPcm16Wav16kMono(chunk.audioBytes)) {
    const i16 = decodePcm16To16kSamples(chunk.audioBytes);
    const out = new Float32Array(i16.length);
    for (let i = 0; i < i16.length; i++) out[i] = i16[i] / 32768;
    return out.length > 0 ? out : null;
  }
  if (typeof OfflineAudioContext === "undefined" || chunk.audioBytes.byteLength <= 128) return null;
  // A 16 kHz context makes the browser resample properly while it decodes.
  sharedDecoder ??= new OfflineAudioContext(1, 1, 16000);
  try {
    const copy = chunk.audioBytes.slice().buffer as ArrayBuffer;
    return resampleFloatTo16kMono(await sharedDecoder.decodeAudioData(copy));
  } catch {
    return null;
  }
}

const MERGE_GAP_SEC = 1.5;
const PAUSE_BETWEEN_REGIONS_SEC = 0.35;
const DECODE_AHEAD = 6;
/** Beyond this, in-app playback uses 8 kHz speech quality to keep memory low. Downloads never do. */
const COMPACT_PLAYBACK_AFTER_SEC = 2 * 3600;

/**
 * Builds one real-time WAV for a meeting of any length and format, single or dual channel.
 *
 * Chunks are decoded a few at a time and finished audio is written out as it goes, so memory
 * stays flat for an all-day meeting. Every chunk's true decoded length is measured, `me` and
 * `others` are mixed on one timeline, long silences are shortened, and `chunkOffsets` maps
 * playback seconds to meeting seconds exactly.
 */
export async function buildUnifiedPlayableMeetingAudio(
  chunks: StoredMeetingAudioChunk[],
  requestedTrack: AudioPlaybackTrack = "mix",
  opts: { fullQuality?: boolean; onProgress?: (fraction: number) => void } = {}
): Promise<StitchedMeetingAudio | null> {
  if (chunks.length === 0) return null;
  const hasDualChannels =
    chunks.some((c) => inferAudioChunkChannel(c) === "me") &&
    chunks.some((c) => inferAudioChunkChannel(c) === "others");
  const items = chunks
    .filter((c) => !hasDualChannels || requestedTrack === "mix" || inferAudioChunkChannel(c) === requestedTrack)
    .sort((a, b) => a.startOffsetSec - b.startOffsetSec || a.chunkIndex - b.chunkIndex);

  const speechSec = items.reduce((sum, c) => sum + Math.max(0, c.endOffsetSec - c.startOffsetSec), 0);
  const step = !opts.fullQuality && speechSec > COMPACT_PLAYBACK_AFTER_SEC ? 2 : 1;
  const outRate = 16000 / step;

  const regions: AudioTimelineRegion[] = [];
  const blobParts: Blob[] = [];
  let totalOutSamples = 0;
  // Mix buffer covering playback samples [bufStart, bufStart + bufLen)
  let buf = new Float32Array(16000 * 60);
  let bufStart = 0;
  let bufLen = 0;

  const ensure = (len: number) => {
    if (len > buf.length) {
      const grown = new Float32Array(Math.max(len, buf.length * 2));
      grown.set(buf.subarray(0, bufLen));
      buf = grown;
    }
    bufLen = Math.max(bufLen, len);
  };
  const flushUntil = (absSample: number) => {
    const count = Math.floor(Math.min(bufLen, absSample - bufStart) / step) * step;
    if (count <= 0) return;
    let done = buf.subarray(0, count);
    if (step === 2) {
      const half = new Float32Array(count / 2);
      for (let i = 0; i < half.length; i++) half[i] = (done[i * 2] + done[i * 2 + 1]) / 2;
      done = half;
    }
    const bytes = floatToPcm16Bytes(done);
    blobParts.push(new Blob([bytes as Uint8Array<ArrayBuffer>]));
    totalOutSamples += done.length;
    buf.copyWithin(0, count, bufLen);
    buf.fill(0, bufLen - count, bufLen);
    bufStart += count;
    bufLen -= count;
  };

  const decoding = new Map<number, Promise<Float32Array | null>>();
  let region: AudioTimelineRegion | null = null;
  for (let i = 0; i < items.length; i++) {
    for (let k = i; k < Math.min(items.length, i + DECODE_AHEAD); k++) {
      if (!decoding.has(k)) decoding.set(k, decodeChunkTo16k(items[k]));
    }
    const pcm = await decoding.get(i)!;
    decoding.delete(i);
    if (pcm && pcm.length >= 160) {
      const start = Math.max(0, items[i].startOffsetSec);
      const end = start + pcm.length / 16000;
      if (region && start <= region.originalStartSec + region.durationSec + MERGE_GAP_SEC) {
        region.durationSec = Math.max(region.durationSec, end - region.originalStartSec);
      } else {
        region = {
          chunkIndex: items[i].chunkIndex,
          originalStartSec: start,
          playbackStartSec: region
            ? region.playbackStartSec + region.durationSec + PAUSE_BETWEEN_REGIONS_SEC
            : 0,
          durationSec: end - start,
        };
        regions.push(region);
      }
      const at = Math.round((region.playbackStartSec + start - region.originalStartSec) * 16000);
      const rel = at - bufStart;
      ensure(rel + pcm.length);
      const weight =
        hasDualChannels && requestedTrack === "mix"
          ? inferAudioChunkChannel(items[i]) === "me"
            ? 0.72
            : 0.88
          : 1;
      for (let n = Math.max(0, -rel); n < pcm.length; n++) buf[rel + n] += pcm[n] * weight;
    }
    // Later chunks start no earlier than the next one, so everything before it is final.
    if (region && i + 1 < items.length) {
      const nextStart = Math.max(0, items[i + 1].startOffsetSec);
      const regionEnd = region.originalStartSec + region.durationSec;
      const safeOriginal = Math.min(nextStart, regionEnd) - region.originalStartSec;
      flushUntil(Math.floor((region.playbackStartSec + Math.max(0, safeOriginal)) * 16000));
    }
    opts.onProgress?.((i + 1) / items.length);
  }
  flushUntil(Number.MAX_SAFE_INTEGER);

  if (regions.length === 0) return buildContainerPlayback(items, hasDualChannels, requestedTrack);

  const header = encodePcm16WavWithRate(new Uint8Array(0), outRate);
  const dv = new DataView(header.buffer);
  dv.setUint32(4, 36 + totalOutSamples * 2, true);
  dv.setUint32(40, totalOutSamples * 2, true);
  return {
    blob: new Blob([header as Uint8Array<ArrayBuffer>, ...blobParts], { type: "audio/wav" }),
    mimeType: "audio/wav",
    extension: "wav",
    totalDurationSec: totalOutSamples / outRate,
    hasDualChannels,
    activeTrack: requestedTrack,
    chunkOffsets: regions,
  };
}

/** Plays the stored files one after another when this browser cannot decode them for mixing. */
function buildContainerPlayback(
  items: StoredMeetingAudioChunk[],
  hasDualChannels: boolean,
  requestedTrack: AudioPlaybackTrack
): StitchedMeetingAudio {
  const track: AudioPlaybackTrack = hasDualChannels && requestedTrack === "mix" ? "others" : requestedTrack;
  const active = hasDualChannels ? items.filter((c) => inferAudioChunkChannel(c) === track) : items;
  const segmentBlobs = active.map(
    (c) => new Blob([c.audioBytes as Uint8Array<ArrayBuffer>], { type: c.mimeType })
  );
  let total = 0;
  const chunkOffsets = active.map((c) => {
    const durationSec = Math.max(1, c.endOffsetSec - c.startOffsetSec);
    const entry = {
      chunkIndex: c.chunkIndex,
      originalStartSec: c.startOffsetSec,
      playbackStartSec: total,
      durationSec,
    };
    total += durationSec;
    return entry;
  });
  return {
    blob: segmentBlobs[0],
    segmentBlobs,
    mimeType: active[0].mimeType,
    extension: audioFileExtension(active[0].mimeType),
    totalDurationSec: total,
    hasDualChannels,
    activeTrack: track,
    chunkOffsets,
  };
}

export function audioFileExtension(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes("mp4") || m.includes("m4a")) return "m4a";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("mpeg")) return "mp3";
  if (m.includes("wav")) return "wav";
  return "webm";
}

/** Zips the original compact chunks, named so they sort in meeting order. */
export function buildMeetingChunksZip(
  chunks: StoredMeetingAudioChunk[],
  sessionStartedAt: number
): Blob {
  const stamp = (sec: number) => {
    const t = Math.max(0, Math.floor(sec));
    return [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60]
      .map((n) => String(n).padStart(2, "0"))
      .join("-");
  };
  const who = { me: "me", others: "call", mixed: "room" } as const;
  const ordered = [...chunks].sort(
    (a, b) => a.startOffsetSec - b.startOffsetSec || a.chunkIndex - b.chunkIndex
  );
  return buildZip(
    ordered.map((c, i) => ({
      name: `${String(i + 1).padStart(4, "0")}_${stamp(c.startOffsetSec)}_${who[inferAudioChunkChannel(c)]}.${audioFileExtension(c.mimeType)}`,
      bytes: c.audioBytes,
      modifiedAt: sessionStartedAt + c.startOffsetSec * 1000,
    }))
  );
}
