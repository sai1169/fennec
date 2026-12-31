import type { CloudAudioChunkDoc, RecordingSession, TranscriptSegment } from "../types.js";
import type { CloudSyncReport, VoiceLogRepository } from "../firebase/repository.js";
import type { LocalVoiceLogRepository } from "./localRepository.js";
import type { OutboxEntry } from "./localStore.js";

export type CloudWrite =
  | { op: "put"; kind: "session"; data: RecordingSession }
  | { op: "put"; kind: "segment"; data: TranscriptSegment }
  | { op: "delete"; kind: "session" | "segment"; id: string };

export interface CloudChanges {
  sessions: RecordingSession[];
  segments: TranscriptSegment[];
  removedSessionIds: string[];
  removedSegmentIds: string[];
}

/** What the synced repository needs from a cloud backend (Firestore in the app, a fake in tests). */
export interface CloudBackend {
  readonly maxBatch: number;
  /** Applies all writes or rejects. */
  commitWrites(writes: CloudWrite[]): Promise<void>;
  listSessions(): Promise<RecordingSession[]>;
  listAllSegments(): Promise<TranscriptSegment[]>;
  /** `sinceMs` limits the live feed to recent transcript lines so a restart stays cheap. */
  subscribeChanges(
    onChange: (c: CloudChanges) => void,
    onError?: (e: Error) => void,
    sinceMs?: number
  ): () => void;
  upsertAudioChunk(chunk: CloudAudioChunkDoc): Promise<void>;
  listSessionAudioChunks(sessionId: string): Promise<CloudAudioChunkDoc[]>;
  deleteSessionAudioChunks(sessionId: string): Promise<void>;
}

export interface SyncedRepositoryOptions {
  uid: string;
  isOnline?: () => boolean;
  flushDelayMs?: number;
  commitTimeoutMs?: number;
  onSyncState?: (state: { status: "syncing" | "synced" | "error"; pending: number; error?: string }) => void;
  onRemoteSessionDeleted?: (sessionId: string) => void;
}

const RECONCILED_UID = "reconciledUid";
const RECONCILED_AT = "reconciledAt";
const WEEK_MS = 7 * 24 * 3600 * 1000;

/** Errors about one bad document, where retrying the same batch can never succeed. */
function isRejectedDocument(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code ?? "";
  return /permission-denied|invalid-argument/.test(code);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Cloud did not respond; will retry.")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

/**
 * Local-first repository with background cloud sync.
 *
 * Every write returns once it is safe on this device. Uploads run from a persisted outbox, so a
 * slow network or an exhausted free-tier quota never blocks transcription, and only records that
 * changed are uploaded instead of re-reading the whole cloud database on every window focus.
 */
export class SyncedVoiceLogRepository implements VoiceLogRepository {
  readonly mode = "firebase" as const;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<number> | null = null;
  private failures = 0;
  private closed = false;

  constructor(
    readonly local: LocalVoiceLogRepository,
    readonly cloud: CloudBackend,
    private readonly opts: SyncedRepositoryOptions
  ) {
    local.trackChanges = true;
  }

  /** Re-enables a closed repository. Pair with `close` in effect cleanups. */
  open(): void {
    this.closed = false;
    this.local.trackChanges = true;
    this.scheduleFlush();
  }

  close(): void {
    this.closed = true;
    this.local.trackChanges = false;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  private online(): boolean {
    return this.opts.isOnline ? this.opts.isOnline() : true;
  }

  private scheduleFlush(delay = this.opts.flushDelayMs ?? 1500): void {
    if (this.closed || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush().catch(() => {});
    }, delay);
  }

  async upsertSession(session: RecordingSession): Promise<void> {
    await this.local.upsertSession(session);
    this.scheduleFlush();
  }

  async upsertSegment(segment: TranscriptSegment): Promise<void> {
    await this.local.upsertSegment(segment);
    this.scheduleFlush();
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.local.deleteSession(sessionId);
    this.scheduleFlush();
  }

  async replaceLines(...args: Parameters<LocalVoiceLogRepository["replaceLines"]>): Promise<void> {
    await this.local.replaceLines(...args);
    this.scheduleFlush();
  }

  async deleteSegment(sessionId: string, segmentId: string): Promise<void> {
    await this.local.deleteSegment(sessionId, segmentId);
    this.scheduleFlush();
  }

  listSessions(): Promise<RecordingSession[]> {
    return this.local.listSessions();
  }

  listAllSegments(): Promise<TranscriptSegment[]> {
    return this.local.listAllSegments();
  }

  upsertAudioChunk(chunk: CloudAudioChunkDoc): Promise<void> {
    return withTimeout(this.cloud.upsertAudioChunk(chunk), this.opts.commitTimeoutMs ?? 30_000);
  }

  listSessionAudioChunks(sessionId: string): Promise<CloudAudioChunkDoc[]> {
    return this.cloud.listSessionAudioChunks(sessionId);
  }

  deleteSessionAudioChunks(sessionId: string): Promise<void> {
    return this.cloud.deleteSessionAudioChunks(sessionId);
  }

  private toWrite(e: OutboxEntry): CloudWrite | null {
    if (e.op === "delete") return { op: "delete", kind: e.kind, id: e.id };
    if (e.kind === "session") {
      const data = this.local.getSession(e.id);
      return data ? { op: "put", kind: "session", data } : null;
    }
    const data = this.local.getSegment(e.id);
    return data ? { op: "put", kind: "segment", data } : null;
  }

  /** Uploads everything waiting in the outbox. Resolves to the number of records uploaded. */
  flush(): Promise<number> {
    if (!this.flushing) {
      this.flushing = this.runFlush().finally(() => {
        this.flushing = null;
      });
    }
    return this.flushing;
  }

  private async runFlush(): Promise<number> {
    await this.local.ready();
    if (!this.online() || this.closed) return 0;
    let uploaded = 0;
    const rejected: string[] = [];
    const timeout = this.opts.commitTimeoutMs ?? 30_000;
    try {
      while (!this.closed) {
        const batch = this.local
          .listOutbox()
          .filter((e) => !rejected.includes(e.key))
          .slice(0, this.cloud.maxBatch);
        if (batch.length === 0) break;
        this.opts.onSyncState?.({ status: "syncing", pending: this.local.listOutbox().length });

        const pairs = batch.map((e) => ({ e, w: this.toWrite(e) }));
        const writes = pairs.flatMap((p) => (p.w ? [p.w] : []));
        for (const { e } of pairs) {
          if (e.op !== "delete" || e.kind !== "session") continue;
          try {
            await withTimeout(this.cloud.deleteSessionAudioChunks(e.id), timeout);
          } catch (err) {
            if (!isRejectedDocument(err)) throw err;
          }
        }
        try {
          if (writes.length > 0) await withTimeout(this.cloud.commitWrites(writes), timeout);
          await this.local.clearOutbox(batch);
          uploaded += writes.length;
        } catch (err) {
          if (!isRejectedDocument(err)) throw err;
          // One invalid record must not hold back the rest: retry them one at a time.
          for (const { e, w } of pairs) {
            try {
              if (w) await withTimeout(this.cloud.commitWrites([w]), timeout);
              await this.local.clearOutbox([e]);
              uploaded += 1;
            } catch (one) {
              if (!isRejectedDocument(one)) throw one;
              rejected.push(e.key);
              // Every document refused means the rules or sign-in are wrong, not the data.
              if (rejected.length >= 5 && uploaded === 0) throw one;
            }
          }
        }
      }
      this.failures = 0;
      this.opts.onSyncState?.(
        rejected.length > 0
          ? {
              status: "error",
              pending: rejected.length,
              error: `${rejected.length} record(s) were refused by your Firestore rules. They are safe on this device.`,
            }
          : { status: "synced", pending: 0 }
      );
      return uploaded;
    } catch (err) {
      this.failures += 1;
      const message = err instanceof Error ? err.message : String(err);
      this.opts.onSyncState?.({ status: "error", pending: this.local.listOutbox().length, error: message });
      this.scheduleFlush(Math.min(300_000, 5_000 * 2 ** Math.min(6, this.failures)));
      throw err;
    }
  }

  /**
   * Compares this device with the cloud once and queues whatever the cloud is missing.
   * Runs on first sign-in and on a manual "Sync now"; live changes arrive via `subscribe`.
   */
  async reconcile(): Promise<CloudSyncReport> {
    await this.local.ready();
    // Pending deletes go first, or the comparison below would bring those records back.
    await this.flush();
    const [cloudSessions, cloudSegments] = await Promise.all([
      this.cloud.listSessions(),
      this.cloud.listAllSegments(),
    ]);
    await this.local.mergeFromCloud(cloudSessions, cloudSegments);

    const sessMap = new Map(cloudSessions.map((s) => [s.id, s]));
    const segMap = new Map(cloudSegments.map((s) => [s.id, s]));
    const localSessions = await this.local.listSessions();
    const localSegments = await this.local.listAllSegments();
    const sessionsToPush = localSessions.filter((s) => {
      const c = sessMap.get(s.id);
      return !c || s.updatedAt > c.updatedAt || (Boolean(s.summary) && !c.summary);
    });
    const segmentsToPush = localSegments.filter((s) => {
      const c = segMap.get(s.id);
      return !c || (s.text !== c.text && s.text.length <= 20_000) || (s.speakerLabel ?? "") !== (c.speakerLabel ?? "");
    });
    // These fields are immutable in the cloud, so take its value where the two differ.
    for (const s of sessionsToPush) {
      const c = sessMap.get(s.id);
      if (c && c.startedAt !== s.startedAt) {
        await this.local.upsertSession({ ...s, startedAt: c.startedAt });
      }
    }
    await this.local.adoptCreatedAt(
      segmentsToPush.flatMap((s) => {
        const c = segMap.get(s.id);
        return c && c.createdAt !== s.createdAt ? [{ id: s.id, createdAt: c.createdAt }] : [];
      })
    );
    await this.local.markForUpload([
      ...sessionsToPush.map((s) => ({ kind: "session" as const, id: s.id })),
      ...segmentsToPush.map((s) => ({ kind: "segment" as const, id: s.id })),
    ]);
    await this.flush();
    await this.local.setMeta(RECONCILED_UID, this.opts.uid);
    await this.local.setMeta(RECONCILED_AT, String(Date.now()));
    return {
      uploadedSessions: sessionsToPush.length,
      uploadedSegments: segmentsToPush.length,
      cloudSessionCount: new Set([...sessMap.keys(), ...localSessions.map((s) => s.id)]).size,
      cloudSegmentCount: new Set([...segMap.keys(), ...localSegments.map((s) => s.id)]).size,
    };
  }

  /** Compares everything on first sign-in and then weekly; otherwise uploads only changes. */
  async sync(opts?: { full?: boolean }): Promise<CloudSyncReport> {
    await this.local.ready();
    const lastFull = Number(this.local.getMeta(RECONCILED_AT) ?? 0);
    const sameUser = this.local.getMeta(RECONCILED_UID) === this.opts.uid;
    if (opts?.full || !sameUser || Date.now() - lastFull > WEEK_MS) return this.reconcile();
    const uploaded = await this.flush();
    const [sessions, segments] = await Promise.all([this.listSessions(), this.listAllSegments()]);
    return {
      uploadedSessions: 0,
      uploadedSegments: uploaded,
      cloudSessionCount: sessions.length,
      cloudSegmentCount: segments.length,
    };
  }

  subscribe(
    onUpdate: (data: { sessions: RecordingSession[]; segments: TranscriptSegment[] }) => void,
    onError?: (err: Error) => void
  ): () => void {
    const unsubLocal = this.local.subscribe(onUpdate, onError);
    let stopped = false;
    let unsubCloud: (() => void) | null = null;
    const apply = async (c: CloudChanges) => {
      try {
        await this.local.mergeFromCloud(c.sessions, c.segments);
        const gone = await this.local.applyCloudDeletes(c.removedSessionIds, c.removedSegmentIds);
        for (const id of gone) this.opts.onRemoteSessionDeleted?.(id);
      } catch (err) {
        onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    };
    this.local
      .ready()
      .then(() => {
        if (stopped) return;
        // Reaches a week further back than the last full comparison, which covers anything older.
        const lastFull = Number(this.local.getMeta(RECONCILED_AT) ?? Date.now());
        unsubCloud = this.cloud.subscribeChanges((c) => void apply(c), onError, lastFull - WEEK_MS);
      })
      .catch(() => {});
    return () => {
      stopped = true;
      unsubLocal();
      unsubCloud?.();
    };
  }
}
