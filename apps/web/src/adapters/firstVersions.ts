import type { RecordingSession, TranscriptSegment } from "@voicelog/core";
import { openDB } from "idb";

/** What was written live, kept on this device when the final transcript replaces it. */
export interface FirstVersion {
  sessionId: string;
  lines: TranscriptSegment[];
  speakerMap?: RecordingSession["speakerMap"];
}

const STORE = "versions";
const db = () =>
  openDB("fennec_first_versions_v1", 1, {
    upgrade: (d) => void d.createObjectStore(STORE, { keyPath: "sessionId" }),
  });

/** Keeps the oldest version: writing a meeting again must not overwrite what was heard live. */
export async function keepFirstVersion(version: FirstVersion): Promise<void> {
  const d = await db();
  if (!(await d.get(STORE, version.sessionId))) await d.put(STORE, version);
}

export async function getFirstVersion(sessionId: string): Promise<FirstVersion | undefined> {
  return (await db()).get(STORE, sessionId) as Promise<FirstVersion | undefined>;
}

export async function dropFirstVersion(sessionId: string): Promise<void> {
  await (await db()).delete(STORE, sessionId);
}
