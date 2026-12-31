import type { AccountKeys, FirebaseWebConfig, ScratchpadNote } from "@voicelog/core";

/** Where the apps learn how to sign in. The file is written when the website is published. */
const LOGIN_URL = "https://fennec-beta-sync-1213.web.app/login.json";
const SYNCED_KEYS = "fennec_account_keys_v1";
const REMOVED_NOTES = "fennec_removed_notes_v1";

export interface LoginInfo {
  config: FirebaseWebConfig;
  /** Only invited accounts can sign in. */
  inviteOnly: boolean;
}

export async function fetchLogin(): Promise<LoginInfo> {
  let info: LoginInfo;
  try {
    const res = await fetch(LOGIN_URL, { signal: AbortSignal.timeout(12_000) });
    if (!res.ok) throw new Error(String(res.status));
    info = (await res.json()) as LoginInfo;
  } catch {
    throw new Error("Could not reach the sign-in service. Check your internet connection.");
  }
  if (!info.config?.apiKey || !info.config.projectId) throw new Error("Sign-in is not available right now.");
  return info;
}

export function loadSyncedKeys(uid: string): AccountKeys | null {
  try {
    const saved = JSON.parse(localStorage.getItem(SYNCED_KEYS) ?? "null") as (AccountKeys & { uid: string }) | null;
    return saved?.uid === uid ? { geminiApiKey: saved.geminiApiKey, groqApiKey: saved.groqApiKey } : null;
  } catch {
    return null;
  }
}

export function saveSyncedKeys(uid: string, keys: AccountKeys): void {
  localStorage.setItem(SYNCED_KEYS, JSON.stringify({ uid, geminiApiKey: keys.geminiApiKey, groqApiKey: keys.groqApiKey }));
}

/** Notes deleted here, so the account can delete them on the other devices too. */
export function loadRemovedNotes(): Record<string, number> {
  try {
    return (JSON.parse(localStorage.getItem(REMOVED_NOTES) ?? "{}") as Record<string, number>) ?? {};
  } catch {
    return {};
  }
}

export function rememberRemovedNotes(before: ScratchpadNote[], after: ScratchpadNote[]): void {
  const kept = new Set(after.map((n) => n.id));
  const gone = before.filter((n) => !kept.has(n.id));
  if (gone.length === 0) return;
  const removed = loadRemovedNotes();
  for (const n of gone) removed[n.id] = Math.max(Date.now(), n.updatedAt + 1);
  localStorage.setItem(REMOVED_NOTES, JSON.stringify(removed));
}
