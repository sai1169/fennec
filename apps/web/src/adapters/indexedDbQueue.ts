import type { AudioChunkPayload, ChunkQueueStatus, PendingAudioChunk } from "@voicelog/core";

const DB_NAME = "voicelog_offline_chunks_db";
const DB_VERSION = 1;
const STORE_NAME = "chunks";

interface StoredChunkRecord extends PendingAudioChunk {
  audioBuffer: ArrayBuffer;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("recordedAt", "recordedAt", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function enqueueWebAudioChunk(chunk: AudioChunkPayload): Promise<PendingAudioChunk> {
  const db = await openDb();
  const buffer = chunk.audioBytes.buffer.slice(
    chunk.audioBytes.byteOffset,
    chunk.audioBytes.byteOffset + chunk.audioBytes.byteLength
  ) as ArrayBuffer;

  const record: StoredChunkRecord = {
    id: chunk.id,
    sessionId: chunk.sessionId,
    chunkIndex: chunk.chunkIndex,
    speaker: chunk.speaker,
    recordedAt: chunk.recordedAt,
    startOffsetSec: chunk.startOffsetSec,
    endOffsetSec: chunk.endOffsetSec,
    durationSec: Math.max(1, Math.round(chunk.endOffsetSec - chunk.startOffsetSec)),
    mimeType: chunk.mimeType,
    sizeBytes: chunk.audioBytes.byteLength,
    status: "pending",
    retryCount: 0,
    audioBuffer: buffer,
  };

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  const { audioBuffer: _omit, ...meta } = record;
  return meta;
}

export async function listPendingWebChunks(): Promise<PendingAudioChunk[]> {
  const db = await openDb();
  const records = await new Promise<StoredChunkRecord[]>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => resolve((req.result as StoredChunkRecord[]) ?? []);
    req.onerror = () => reject(req.error);
  });

  return records
    .filter((r) => r.status !== "completed")
    .sort((a, b) => a.recordedAt - b.recordedAt)
    .map(({ audioBuffer: _omit, ...meta }) => meta);
}

export async function readWebChunkPayload(chunkId: string): Promise<AudioChunkPayload | null> {
  const db = await openDb();
  const rec = await new Promise<StoredChunkRecord | undefined>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(chunkId);
    req.onsuccess = () => resolve(req.result as StoredChunkRecord | undefined);
    req.onerror = () => reject(req.error);
  });

  if (!rec) return null;
  return {
    id: rec.id,
    sessionId: rec.sessionId,
    chunkIndex: rec.chunkIndex,
    speaker: rec.speaker,
    recordedAt: rec.recordedAt,
    startOffsetSec: rec.startOffsetSec,
    endOffsetSec: rec.endOffsetSec,
    mimeType: rec.mimeType,
    audioBytes: new Uint8Array(rec.audioBuffer),
  };
}

export async function updateWebChunkStatus(
  chunkId: string,
  status: ChunkQueueStatus,
  lastError?: string
): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const getReq = store.get(chunkId);
    getReq.onsuccess = () => {
      const rec = getReq.result as StoredChunkRecord | undefined;
      if (!rec) return;
      rec.status = status;
      if (status === "failed") {
        rec.retryCount += 1;
        rec.lastError = lastError;
      }
      store.put(rec);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Deletes the raw audio blob from IndexedDB immediately after successful transcription.
 */
export async function deleteWebChunk(chunkId: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(chunkId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
