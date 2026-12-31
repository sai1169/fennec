import type { RecordingSession, SpeakerRosterEntry, TranscriptSegment } from "../types.js";
import {
  IndexedDbStoreBackend,
  MemoryStoreBackend,
  outboxKey,
  type LocalStoreBackend,
  type LocalWriteBatch,
  type OutboxEntry,
  type OutboxKind,
} from "./localStore.js";

type RepoData = { sessions: RecordingSession[]; segments: TranscriptSegment[] };

const LEGACY_SESSIONS_KEY = "voicelog_sessions_v1";
const LEGACY_SEGMENTS_KEY = "voicelog_segments_v1";

function readLegacyArray<T>(key: string): T[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** Voiceprints never leave the device, so a cloud copy of a session arrives without them. */
function keepLocalVoiceprints(
  incoming: RecordingSession,
  local: RecordingSession | undefined
): RecordingSession {
  const localRoster = local?.speakerRoster;
  if (!incoming.speakerRoster || !localRoster?.some((r) => r.voice)) return incoming;
  const byLabel = new Map<string, SpeakerRosterEntry>(localRoster.map((r) => [r.label, r]));
  return {
    ...incoming,
    speakerRoster: incoming.speakerRoster.map((r) => {
      const known = byLabel.get(r.label);
      return known?.voice && !r.voice ? { ...r, voice: known.voice, voiceSec: known.voiceSec } : r;
    }),
  };
}

/**
 * The on-device source of truth. Reads come from memory; every write is awaited to disk and
 * rejects if it did not land, so callers can keep the audio queued instead of losing the line.
 */
export class LocalVoiceLogRepository {
  readonly mode = "local" as const;
  /** True while signed in. Edits are also tracked while signed out once this device has synced. */
  trackChanges = false;

  private readonly backend: LocalStoreBackend;
  private readonly sessions = new Map<string, RecordingSession>();
  private readonly segments = new Map<string, TranscriptSegment>();
  private readonly outbox = new Map<string, OutboxEntry>();
  private meta: Record<string, string> = {};
  private readonly listeners = new Set<(data: RepoData) => void>();
  private readyPromise: Promise<void> | null = null;
  private revCounter = Date.now();
  private sortedSessions: RecordingSession[] | null = null;
  private sortedSegments: TranscriptSegment[] | null = null;

  constructor(backend?: LocalStoreBackend) {
    this.backend =
      backend ??
      (typeof indexedDB !== "undefined" ? new IndexedDbStoreBackend() : new MemoryStoreBackend());
  }

  ready(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.loadAndMigrate().catch((err) => {
        this.readyPromise = null;
        throw err;
      });
    }
    return this.readyPromise;
  }

  private async loadAndMigrate(): Promise<void> {
    const snap = await this.backend.load();
    for (const s of snap.sessions) this.sessions.set(s.id, s);
    for (const s of snap.segments) this.segments.set(s.id, s);
    for (const e of snap.outbox) {
      this.outbox.set(e.key, e);
      this.revCounter = Math.max(this.revCounter, e.rev);
    }
    this.meta = snap.meta;

    // One-time move out of localStorage. The old copy is removed only after a verified read-back.
    const legacySessions = readLegacyArray<RecordingSession>(LEGACY_SESSIONS_KEY).filter((s) => s?.id);
    const legacySegments = readLegacyArray<TranscriptSegment>(LEGACY_SEGMENTS_KEY).filter((s) => s?.id);
    if (legacySessions.length === 0 && legacySegments.length === 0) return;
    const putSessions = legacySessions.filter((s) => !this.sessions.has(s.id));
    const putSegments = legacySegments.filter((s) => !this.segments.has(s.id));
    await this.backend.write({ putSessions, putSegments });
    const check = await this.backend.load();
    const sessIds = new Set(check.sessions.map((s) => s.id));
    const segIds = new Set(check.segments.map((s) => s.id));
    for (const s of putSessions) this.sessions.set(s.id, s);
    for (const s of putSegments) this.segments.set(s.id, s);
    if (
      legacySessions.every((s) => sessIds.has(s.id)) &&
      legacySegments.every((s) => segIds.has(s.id))
    ) {
      localStorage.removeItem(LEGACY_SESSIONS_KEY);
      localStorage.removeItem(LEGACY_SEGMENTS_KEY);
    }
  }

  private changed(): void {
    this.sortedSessions = null;
    this.sortedSegments = null;
    if (this.listeners.size === 0) return;
    const data = this.current();
    for (const l of this.listeners) l(data);
  }

  private current(): RepoData {
    this.sortedSessions ??= [...this.sessions.values()].sort((a, b) => b.startedAt - a.startedAt);
    this.sortedSegments ??= [...this.segments.values()].sort((a, b) => a.recordedAt - b.recordedAt);
    return { sessions: this.sortedSessions, segments: this.sortedSegments };
  }

  private get tracking(): boolean {
    return this.trackChanges || Boolean(this.meta.reconciledUid);
  }

  private entry(kind: OutboxKind, op: OutboxEntry["op"], id: string): OutboxEntry {
    this.revCounter += 1;
    return { key: outboxKey(kind, id), kind, op, id, rev: this.revCounter };
  }

  /** Persists first, then updates memory, so the UI never shows a line that was not saved. */
  private async commit(batch: LocalWriteBatch): Promise<void> {
    await this.backend.write(batch);
    for (const s of batch.putSessions ?? []) this.sessions.set(s.id, s);
    for (const s of batch.putSegments ?? []) this.segments.set(s.id, s);
    for (const id of batch.deleteSessionIds ?? []) this.sessions.delete(id);
    for (const id of batch.deleteSegmentIds ?? []) this.segments.delete(id);
    for (const e of batch.putOutbox ?? []) this.outbox.set(e.key, e);
    for (const k of batch.deleteOutboxKeys ?? []) this.outbox.delete(k);
    Object.assign(this.meta, batch.putMeta ?? {});
    if (
      batch.putSessions?.length ||
      batch.putSegments?.length ||
      batch.deleteSessionIds?.length ||
      batch.deleteSegmentIds?.length
    ) {
      this.changed();
    }
  }

  async listSessions(): Promise<RecordingSession[]> {
    await this.ready();
    return this.current().sessions;
  }

  async listAllSegments(): Promise<TranscriptSegment[]> {
    await this.ready();
    return this.current().segments;
  }

  getSession(id: string): RecordingSession | undefined {
    return this.sessions.get(id);
  }

  getSegment(id: string): TranscriptSegment | undefined {
    return this.segments.get(id);
  }

  async upsertSession(session: RecordingSession): Promise<void> {
    await this.ready();
    await this.commit({
      putSessions: [session],
      putOutbox: this.tracking ? [this.entry("session", "put", session.id)] : [],
    });
  }

  async upsertSegment(segment: TranscriptSegment): Promise<void> {
    await this.ready();
    // createdAt is immutable in the cloud rules, so re-transcribing a chunk must not change it.
    const prev = this.segments.get(segment.id);
    const next = prev ? { ...segment, createdAt: prev.createdAt } : segment;
    await this.commit({
      putSegments: [next],
      putOutbox: this.tracking ? [this.entry("segment", "put", segment.id)] : [],
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.ready();
    const segIds = [...this.segments.values()].filter((s) => s.sessionId === sessionId).map((s) => s.id);
    await this.commit({
      deleteSessionIds: [sessionId],
      deleteSegmentIds: segIds,
      putOutbox: [
        this.entry("session", "delete", sessionId),
        ...segIds.map((id) => this.entry("segment", "delete", id)),
      ],
    });
  }

  async deleteSegment(_sessionId: string, segmentId: string): Promise<void> {
    await this.ready();
    await this.commit({
      deleteSegmentIds: [segmentId],
      putOutbox: [this.entry("segment", "delete", segmentId)],
    });
  }

  /** Swaps lines of one meeting in a single step, so there is never half of the old and half of the new. */
  async replaceLines(sessionId: string, remove: string[], add: TranscriptSegment[], patch: Partial<RecordingSession>): Promise<void> {
    await this.ready();
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const gone = remove.filter((id) => this.segments.has(id));
    await this.commit({
      putSessions: [{ ...session, ...patch, updatedAt: Date.now() }],
      putSegments: add,
      deleteSegmentIds: gone,
      putOutbox: [
        ...(this.tracking
          ? [this.entry("session", "put", sessionId), ...add.map((l) => this.entry("segment", "put", l.id))]
          : []),
        ...gone.map((id) => this.entry("segment", "delete", id)),
      ],
    });
  }

  subscribe(onUpdate: (data: RepoData) => void, onError?: (err: Error) => void): () => void {
    this.listeners.add(onUpdate);
    this.ready()
      .then(() => {
        if (this.listeners.has(onUpdate)) onUpdate(this.current());
      })
      .catch((err) => onError?.(err instanceof Error ? err : new Error(String(err))));
    return () => {
      this.listeners.delete(onUpdate);
    };
  }

  // ---- Cloud sync support -------------------------------------------------------------------

  listOutbox(): OutboxEntry[] {
    return [...this.outbox.values()].sort((a, b) => a.rev - b.rev);
  }

  /** Clears uploaded entries, keeping any that were edited again while the upload ran. */
  async clearOutbox(done: OutboxEntry[]): Promise<void> {
    const keys = done.filter((e) => this.outbox.get(e.key)?.rev === e.rev).map((e) => e.key);
    if (keys.length > 0) await this.commit({ deleteOutboxKeys: keys });
  }

  async markForUpload(items: Array<{ kind: OutboxKind; id: string }>): Promise<void> {
    if (items.length === 0) return;
    await this.commit({ putOutbox: items.map((i) => this.entry(i.kind, "put", i.id)) });
  }

  async adoptCreatedAt(items: Array<{ id: string; createdAt: number }>): Promise<void> {
    const putSegments = items.flatMap((i) => {
      const seg = this.segments.get(i.id);
      return seg ? [{ ...seg, createdAt: i.createdAt }] : [];
    });
    if (putSegments.length > 0) await this.commit({ putSegments });
  }

  getMeta(key: string): string | undefined {
    return this.meta[key];
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.commit({ putMeta: { [key]: value } });
  }

  /** Applies cloud copies, never overriding a local edit or delete that has not uploaded yet. */
  async mergeFromCloud(
    cloudSessions: RecordingSession[],
    cloudSegments: TranscriptSegment[]
  ): Promise<void> {
    await this.ready();
    const putSessions: RecordingSession[] = [];
    for (const s of cloudSessions) {
      if (this.outbox.has(outboxKey("session", s.id))) continue;
      const local = this.sessions.get(s.id);
      const localIsNewer = Boolean(local && s.updatedAt < local.updatedAt);
      if (localIsNewer && (!s.summary || local?.summary)) continue;
      const next =
        localIsNewer && local
          ? { ...local, summary: s.summary }
          : keepLocalVoiceprints(s, local);
      if (!local || JSON.stringify(local) !== JSON.stringify(next)) putSessions.push(next);
    }
    const putSegments: TranscriptSegment[] = [];
    for (const s of cloudSegments) {
      if (this.outbox.has(outboxKey("segment", s.id))) continue;
      const local = this.segments.get(s.id);
      if (
        local &&
        local.text === s.text &&
        local.speakerLabel === s.speakerLabel &&
        local.startOffsetSec === s.startOffsetSec
      ) {
        continue;
      }
      putSegments.push(s);
    }
    if (putSessions.length || putSegments.length) await this.commit({ putSessions, putSegments });
  }

  /**
   * Removes records another device deleted, without queueing another cloud delete.
   * A bulk removal (someone clearing the cloud database to free space) never wipes this device.
   */
  async applyCloudDeletes(sessionIds: string[], segmentIds: string[]): Promise<string[]> {
    await this.ready();
    const goneSessions =
      sessionIds.length > 10
        ? []
        : sessionIds.filter((id) => this.sessions.has(id) && !this.outbox.has(outboxKey("session", id)));
    const goneSet = new Set(goneSessions);
    const goneSegments = [...this.segments.values()]
      .filter((s) => goneSet.has(s.sessionId))
      .map((s) => s.id);
    if (segmentIds.length <= 50) {
      goneSegments.push(
        ...segmentIds.filter(
          (id) => this.segments.has(id) && !this.outbox.has(outboxKey("segment", id))
        )
      );
    }
    if (goneSessions.length || goneSegments.length) {
      await this.commit({ deleteSessionIds: goneSessions, deleteSegmentIds: goneSegments });
    }
    return goneSessions;
  }
}
