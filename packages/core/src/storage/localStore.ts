import type { RecordingSession, TranscriptSegment } from "../types.js";

export type OutboxKind = "session" | "segment";

/** One local change that still has to reach the cloud. */
export interface OutboxEntry {
  key: string;
  kind: OutboxKind;
  op: "put" | "delete";
  id: string;
  /** Changes on every edit, so an upload that finishes late never clears a newer change. */
  rev: number;
}

export interface LocalSnapshot {
  sessions: RecordingSession[];
  segments: TranscriptSegment[];
  outbox: OutboxEntry[];
  meta: Record<string, string>;
}

export interface LocalWriteBatch {
  putSessions?: RecordingSession[];
  putSegments?: TranscriptSegment[];
  deleteSessionIds?: string[];
  deleteSegmentIds?: string[];
  putOutbox?: OutboxEntry[];
  deleteOutboxKeys?: string[];
  putMeta?: Record<string, string>;
}

/** Durable storage behind the local repository. A write either fully lands or rejects. */
export interface LocalStoreBackend {
  load(): Promise<LocalSnapshot>;
  write(batch: LocalWriteBatch): Promise<void>;
}

export function outboxKey(kind: OutboxKind, id: string): string {
  return `${kind}:${id}`;
}

/** Non-durable backend for tests and environments without IndexedDB. */
export class MemoryStoreBackend implements LocalStoreBackend {
  readonly sessions = new Map<string, RecordingSession>();
  readonly segments = new Map<string, TranscriptSegment>();
  readonly outbox = new Map<string, OutboxEntry>();
  readonly meta = new Map<string, string>();
  /** Set in tests to simulate a full disk. */
  failWrites: Error | null = null;

  async load(): Promise<LocalSnapshot> {
    return {
      sessions: [...this.sessions.values()],
      segments: [...this.segments.values()],
      outbox: [...this.outbox.values()],
      meta: Object.fromEntries(this.meta),
    };
  }

  async write(batch: LocalWriteBatch): Promise<void> {
    if (this.failWrites) throw this.failWrites;
    for (const s of batch.putSessions ?? []) this.sessions.set(s.id, s);
    for (const s of batch.putSegments ?? []) this.segments.set(s.id, s);
    for (const id of batch.deleteSessionIds ?? []) this.sessions.delete(id);
    for (const id of batch.deleteSegmentIds ?? []) this.segments.delete(id);
    for (const e of batch.putOutbox ?? []) this.outbox.set(e.key, e);
    for (const k of batch.deleteOutboxKeys ?? []) this.outbox.delete(k);
    for (const [k, v] of Object.entries(batch.putMeta ?? {})) this.meta.set(k, v);
  }
}

const STORES = ["sessions", "segments", "outbox", "meta"] as const;

/**
 * IndexedDB backend. Each transcript line is its own record, so saving one line costs the same
 * at hour 8 as at minute 1, and capacity is bounded by disk instead of localStorage's few MB.
 */
export class IndexedDbStoreBackend implements LocalStoreBackend {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly dbName = "fennec_transcripts_v1") {}

  private open(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(this.dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          db.createObjectStore("sessions", { keyPath: "id" });
          db.createObjectStore("segments", { keyPath: "id" });
          db.createObjectStore("outbox", { keyPath: "key" });
          db.createObjectStore("meta");
        };
        req.onsuccess = () => {
          const db = req.result;
          // Reopen on the next call if the browser closes this connection.
          db.onclose = () => (this.dbPromise = null);
          db.onversionchange = () => {
            db.close();
            this.dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => reject(req.error ?? new Error("Could not open local storage."));
      }).catch((err) => {
        this.dbPromise = null;
        throw err;
      });
    }
    return this.dbPromise;
  }

  async load(): Promise<LocalSnapshot> {
    const db = await this.open();
    const tx = db.transaction([...STORES], "readonly");
    const all = <T>(name: string) =>
      new Promise<T[]>((resolve, reject) => {
        const req = tx.objectStore(name).getAll();
        req.onsuccess = () => resolve(req.result as T[]);
        req.onerror = () => reject(req.error);
      });
    const metaKeys = new Promise<string[]>((resolve, reject) => {
      const req = tx.objectStore("meta").getAllKeys();
      req.onsuccess = () => resolve(req.result as string[]);
      req.onerror = () => reject(req.error);
    });
    const [sessions, segments, outbox, metaVals, keys] = await Promise.all([
      all<RecordingSession>("sessions"),
      all<TranscriptSegment>("segments"),
      all<OutboxEntry>("outbox"),
      all<string>("meta"),
      metaKeys,
    ]);
    return { sessions, segments, outbox, meta: Object.fromEntries(keys.map((k, i) => [k, metaVals[i]])) };
  }

  async write(batch: LocalWriteBatch): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([...STORES], "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("Local save was aborted."));
      tx.onerror = () => reject(tx.error ?? new Error("Local save failed."));
      const sessions = tx.objectStore("sessions");
      const segments = tx.objectStore("segments");
      const outbox = tx.objectStore("outbox");
      const meta = tx.objectStore("meta");
      for (const s of batch.putSessions ?? []) sessions.put(s);
      for (const s of batch.putSegments ?? []) segments.put(s);
      for (const id of batch.deleteSessionIds ?? []) sessions.delete(id);
      for (const id of batch.deleteSegmentIds ?? []) segments.delete(id);
      for (const e of batch.putOutbox ?? []) outbox.put(e);
      for (const k of batch.deleteOutboxKeys ?? []) outbox.delete(k);
      for (const [k, v] of Object.entries(batch.putMeta ?? {})) meta.put(v, k);
    });
  }
}
