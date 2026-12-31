import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalVoiceLogRepository,
  MemoryStoreBackend,
  SyncedVoiceLogRepository,
  type CloudAudioChunkDoc,
  type CloudBackend,
  type CloudChanges,
  type CloudWrite,
  type RecordingSession,
  type TranscriptSegment,
} from "../src/index.js";

const sess = (id: string, over: Partial<RecordingSession> = {}): RecordingSession => ({
  id,
  title: `Meeting ${id}`,
  mode: "meeting",
  device: "macos",
  status: "completed",
  startedAt: 1_766_000_000_000,
  endedAt: null,
  durationSec: 60,
  segmentCount: 1,
  tags: [],
  updatedAt: 1000,
  ...over,
});
const seg = (id: string, over: Partial<TranscriptSegment> = {}): TranscriptSegment => ({
  id,
  sessionId: "s1",
  chunkIndex: 0,
  recordedAt: 1_766_000_000_000,
  startOffsetSec: 0,
  endOffsetSec: 5,
  speaker: "me",
  speakerLabel: "Me",
  text: "hello there",
  provider: "gemini",
  scriptMode: "romanized",
  createdAt: 1000,
  ...over,
});

class FakeCloud implements CloudBackend {
  maxBatch = 3;
  sessions = new Map<string, RecordingSession>();
  segments = new Map<string, TranscriptSegment>();
  fullReads = 0;
  commits = 0;
  mode: "ok" | "hang" | "quota" = "ok";
  poison = new Set<string>();
  audioDeletedFor: string[] = [];
  emit: (c: CloudChanges) => void = () => {};

  async commitWrites(writes: CloudWrite[]): Promise<void> {
    if (this.mode === "hang") return new Promise(() => {});
    if (this.mode === "quota") throw Object.assign(new Error("Quota exceeded."), { code: "resource-exhausted" });
    if (writes.some((w) => this.poison.has(w.op === "put" ? w.data.id : w.id))) {
      throw Object.assign(new Error("Missing or insufficient permissions."), { code: "permission-denied" });
    }
    this.commits += 1;
    for (const w of writes) {
      if (w.op === "delete") (w.kind === "session" ? this.sessions : this.segments).delete(w.id);
      else if (w.kind === "session") this.sessions.set(w.data.id, w.data);
      else this.segments.set(w.data.id, w.data);
    }
  }
  async listSessions() {
    this.fullReads += 1;
    return [...this.sessions.values()];
  }
  async listAllSegments() {
    this.fullReads += 1;
    return [...this.segments.values()];
  }
  subscribeChanges(cb: (c: CloudChanges) => void) {
    this.emit = cb;
    return () => {};
  }
  async upsertAudioChunk(_c: CloudAudioChunkDoc) {}
  async listSessionAudioChunks() {
    return [];
  }
  async deleteSessionAudioChunks(id: string) {
    this.audioDeletedFor.push(id);
  }
}

function setup(opts: { backend?: MemoryStoreBackend; online?: () => boolean } = {}) {
  const backend = opts.backend ?? new MemoryStoreBackend();
  const local = new LocalVoiceLogRepository(backend);
  const cloud = new FakeCloud();
  const states: string[] = [];
  const repo = new SyncedVoiceLogRepository(local, cloud, {
    uid: "u1",
    isOnline: opts.online,
    commitTimeoutMs: 40,
    flushDelayMs: 100_000,
    onSyncState: (s) => states.push(s.status),
  });
  return { backend, local, cloud, repo, states };
}

afterEach(() => vi.unstubAllGlobals());

describe("local transcript storage", () => {
  it("rejects when a line could not be saved, instead of dropping it silently", async () => {
    const backend = new MemoryStoreBackend();
    const repo = new LocalVoiceLogRepository(backend);
    await repo.upsertSegment(seg("a"));
    backend.failWrites = new Error("QuotaExceededError");
    await expect(repo.upsertSegment(seg("b"))).rejects.toThrow("Quota");
    expect((await repo.listAllSegments()).map((s) => s.id)).toEqual(["a"]);
  });

  it("survives a restart and writes only the changed line for an all-day meeting", async () => {
    const backend = new MemoryStoreBackend();
    const repo = new LocalVoiceLogRepository(backend);
    await repo.upsertSession(sess("s1"));
    for (let i = 0; i < 3000; i++) await repo.upsertSegment(seg(`g${i}`, { recordedAt: i + 1 }));
    const write = vi.spyOn(backend, "write");
    await repo.upsertSegment(seg("last", { recordedAt: 9999 }));
    expect(write.mock.calls[0][0].putSegments).toHaveLength(1);
    const reopened = new LocalVoiceLogRepository(backend);
    expect(await reopened.listAllSegments()).toHaveLength(3001);
  });

  it("moves existing localStorage data once, and keeps the old copy if the move fails", async () => {
    const store = new Map<string, string>([
      ["voicelog_sessions_v1", JSON.stringify([sess("old")])],
      ["voicelog_segments_v1", JSON.stringify([seg("oldseg", { sessionId: "old" })])],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    const backend = new MemoryStoreBackend();
    backend.failWrites = new Error("disk full");
    await expect(new LocalVoiceLogRepository(backend).listSessions()).rejects.toThrow("disk full");
    expect(store.size).toBe(2);
    backend.failWrites = null;
    const repo = new LocalVoiceLogRepository(backend);
    expect((await repo.listSessions())[0].id).toBe("old");
    expect((await repo.listAllSegments())[0].id).toBe("oldseg");
    expect(store.size).toBe(0);
  });
});

describe("cloud sync outbox", () => {
  it("saves locally at once when the cloud hangs, then uploads after it recovers", async () => {
    const { repo, cloud, local } = setup();
    cloud.mode = "hang";
    await repo.upsertSession(sess("s1"));
    await repo.upsertSegment(seg("a"));
    await expect(repo.flush()).rejects.toThrow("did not respond");
    expect(await repo.listAllSegments()).toHaveLength(1);
    expect(local.listOutbox()).toHaveLength(2);
    cloud.mode = "ok";
    expect(await repo.flush()).toBe(2);
    expect(cloud.segments.has("a")).toBe(true);
    expect(local.listOutbox()).toHaveLength(0);
    repo.close();
  });

  it("keeps the outbox across a restart when the free quota runs out", async () => {
    const { repo, cloud, backend, states } = setup();
    cloud.mode = "quota";
    await repo.upsertSegment(seg("a"));
    await expect(repo.flush()).rejects.toThrow("Quota");
    expect(states.at(-1)).toBe("error");
    repo.close();
    const next = setup({ backend });
    await next.repo.flush();
    expect(next.cloud.segments.has("a")).toBe(true);
    next.repo.close();
  });

  it("uploads the other records when one document is refused", async () => {
    const { repo, cloud, states } = setup();
    cloud.poison.add("bad");
    for (const id of ["a", "bad", "b", "c", "d"]) await repo.upsertSegment(seg(id));
    await repo.flush();
    expect([...cloud.segments.keys()].sort()).toEqual(["a", "b", "c", "d"]);
    expect(states.at(-1)).toBe("error");
    repo.close();
  });

  it("does not re-read the cloud database on every sync, only on the first", async () => {
    const { repo, cloud } = setup();
    await repo.upsertSession(sess("s1"));
    await repo.sync();
    const afterFirst = cloud.fullReads;
    expect(afterFirst).toBe(2);
    for (let i = 0; i < 10; i++) await repo.sync();
    expect(cloud.fullReads).toBe(afterFirst);
    repo.close();
  });

  it("does not resurrect a deleted meeting from the cloud copy", async () => {
    const { repo, cloud } = setup();
    await repo.upsertSession(sess("s1"));
    await repo.upsertSegment(seg("a"));
    await repo.flush();
    const cloudCopy = [...cloud.sessions.values()];
    await repo.deleteSession("s1");
    await repo.local.mergeFromCloud(cloudCopy, [...cloud.segments.values()]);
    expect(await repo.listSessions()).toHaveLength(0);
    await repo.reconcile();
    expect(await repo.listSessions()).toHaveLength(0);
    expect(cloud.sessions.size).toBe(0);
    expect(cloud.segments.size).toBe(0);
    expect(cloud.audioDeletedFor).toEqual(["s1"]);
    repo.close();
  });

  it("applies deletes and edits from another device but never over an unsent local edit", async () => {
    const { repo, cloud } = setup();
    const unsub = repo.subscribe(() => {});
    await repo.upsertSession(sess("s1"));
    await repo.upsertSession(sess("s2"));
    await repo.flush();
    await repo.upsertSession(sess("s2", { title: "Edited here", updatedAt: 5000 }));
    cloud.emit({
      sessions: [sess("s2", { title: "Edited there", updatedAt: 9000 }), sess("s3")],
      segments: [],
      removedSessionIds: ["s1"],
      removedSegmentIds: [],
    });
    await vi.waitFor(async () => {
      const list = await repo.listSessions();
      expect(list.map((s) => s.id).sort()).toEqual(["s2", "s3"]);
      expect(list.find((s) => s.id === "s2")?.title).toBe("Edited here");
    });
    unsub();
    repo.close();
  });

  it("does nothing offline and keeps createdAt stable when a chunk is transcribed again", async () => {
    let online = false;
    const { repo, cloud } = setup({ online: () => online });
    await repo.upsertSegment(seg("a", { createdAt: 1 }));
    expect(await repo.flush()).toBe(0);
    online = true;
    await repo.upsertSegment(seg("a", { createdAt: 2, text: "better text" }));
    await repo.flush();
    expect(cloud.segments.get("a")).toMatchObject({ createdAt: 1, text: "better text" });
    repo.close();
  });
});
