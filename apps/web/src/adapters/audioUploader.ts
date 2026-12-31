import type { CloudAudioChunkDoc, VoiceLogRepository } from "@voicelog/core";
import {
  getMeetingAudioChunk,
  listAudioUploads,
  prepareAudioChunkForCloudAsync,
  setAudioUploadStatus,
} from "./meetingAudioStore";

export interface AudioUploadProgress {
  pending: number;
  error: string | null;
}

/**
 * Uploads every saved audio chunk that the cloud does not have yet, one at a time.
 * Status is stored per chunk, so uploads resume after a restart, an offline day or a full quota.
 */
export class MeetingAudioUploader {
  private repo: VoiceLogRepository | null = null;
  private running = false;
  private again = false;
  private failures = 0;
  private timer: number | null = null;

  constructor(private readonly onProgress: (p: AudioUploadProgress) => void) {}

  setRepository(repo: VoiceLogRepository | null): void {
    this.repo = repo;
    this.failures = 0;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    if (repo) this.kick();
  }

  /** Starts uploading if idle. Safe to call after every saved chunk. */
  kick(force = false): void {
    if (this.running) {
      this.again = true;
      return;
    }
    // While backing off after an error, only a manual sync or the timer may retry.
    if (this.timer !== null && !force) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    void this.run();
  }

  private async run(): Promise<void> {
    const repo = this.repo;
    if (!repo?.upsertAudioChunk || !navigator.onLine) return;
    this.running = true;
    let pending = 0;
    let skipped = 0;
    try {
      await this.checkUntracked(repo);
      const queue = await listAudioUploads("pending");
      pending = queue.length;
      if (pending > 0) this.onProgress({ pending, error: null });
      for (const item of queue) {
        if (this.repo !== repo) return;
        const chunk = await getMeetingAudioChunk(item.id);
        const docs: CloudAudioChunkDoc[] = chunk ? await prepareAudioChunkForCloudAsync(chunk) : [];
        if (chunk && docs.length === 0) {
          skipped += 1;
          continue;
        }
        try {
          for (const d of docs) await repo.upsertAudioChunk(d);
        } catch (err) {
          // A single refused chunk must not stop the others; anything else is a real outage.
          if (!/permission|invalid/i.test((err as { code?: string }).code ?? "")) throw err;
          skipped += 1;
          if (skipped >= 5 && pending === queue.length) throw err;
          continue;
        }
        await setAudioUploadStatus([item.id], "uploaded");
        pending -= 1;
        this.onProgress({ pending, error: null });
      }
      this.failures = 0;
      this.onProgress({
        pending,
        error: skipped > 0 ? `${skipped} audio part(s) could not be uploaded. They are saved on this device.` : null,
      });
    } catch (err) {
      this.failures += 1;
      this.onProgress({ pending, error: err instanceof Error ? err.message : String(err) });
      this.timer = window.setTimeout(() => {
        this.timer = null;
        void this.run();
      }, Math.min(600_000, 10_000 * 2 ** Math.min(6, this.failures)));
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        if (this.timer === null) this.kick();
      }
    }
  }

  /** Audio saved by older versions has no upload record, so compare it with the cloud once. */
  private async checkUntracked(repo: VoiceLogRepository): Promise<void> {
    const rows = await listAudioUploads("unknown");
    if (rows.length === 0 || !repo.listSessionAudioChunks) return;
    for (const sessionId of new Set(rows.map((r) => r.sessionId))) {
      const cloud = new Set(
        (await repo.listSessionAudioChunks(sessionId)).map((c) => c.id.replace(/-p\d+$/, ""))
      );
      const ids = rows.filter((r) => r.sessionId === sessionId).map((r) => r.id);
      await setAudioUploadStatus(ids.filter((id) => cloud.has(id)), "uploaded");
      await setAudioUploadStatus(ids.filter((id) => !cloud.has(id)), "pending");
    }
  }
}
