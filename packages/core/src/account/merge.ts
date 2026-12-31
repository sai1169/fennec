import { extractGeminiApiKeys } from "../transcription/geminiKeyPool.js";
import type { ScratchpadNote, UserPreferences } from "../types.js";

export interface AccountKeys {
  geminiApiKey: string;
  groqApiKey: string;
}

/**
 * Combines the keys on this device with those in the account. `base` is what both had after the last
 * sync, so a key added or removed on either side is carried over, and a first sync loses nothing.
 */
export function mergeKeys(local: AccountKeys, cloud: AccountKeys, base: AccountKeys | null): AccountKeys {
  const mine = extractGeminiApiKeys(local.geminiApiKey);
  const theirs = extractGeminiApiKeys(cloud.geminiApiKey);
  const before = new Set(base ? extractGeminiApiKeys(base.geminiApiKey) : []);
  const inBoth = new Set(mine.filter((k) => theirs.includes(k)));
  const merged = [...new Set([...mine, ...theirs])].filter((k) => inBoth.has(k) || !before.has(k));
  // Keep the text as it is on this device when it holds the same keys
  const same = merged.length === mine.length && merged.every((k) => mine.includes(k));

  const l = local.groqApiKey.trim();
  const c = cloud.groqApiKey.trim();
  const b = base?.groqApiKey.trim() ?? "";
  return {
    geminiApiKey: same ? local.geminiApiKey : merged.join("\n"),
    groqApiKey: l === b ? c : c === b ? l : c || l,
  };
}

export function sameKeys(a: AccountKeys, b: AccountKeys): boolean {
  const x = extractGeminiApiKeys(a.geminiApiKey);
  const y = extractGeminiApiKeys(b.geminiApiKey);
  return x.length === y.length && x.every((k) => y.includes(k)) && a.groqApiKey.trim() === b.groqApiKey.trim();
}

export function hasAnyKey(k: AccountKeys): boolean {
  return extractGeminiApiKeys(k.geminiApiKey).length > 0 || Boolean(k.groqApiKey.trim());
}

/** A note in the account. Deleted notes stay as empty markers, so other devices delete theirs too. */
export interface AccountNote extends ScratchpadNote {
  deleted: boolean;
}

/** The newest version of every note wins. `removed` maps notes deleted on this device to when. */
export function mergeNotes(
  local: ScratchpadNote[],
  removed: Record<string, number>,
  cloud: AccountNote[]
): { notes: ScratchpadNote[]; upload: AccountNote[] } {
  const remote = new Map(cloud.map((n) => [n.id, n]));
  const notes: ScratchpadNote[] = [];
  const upload: AccountNote[] = [];
  const seen = new Set<string>();

  for (const mine of local) {
    seen.add(mine.id);
    const theirs = remote.get(mine.id);
    if (theirs && theirs.updatedAt >= mine.updatedAt) {
      if (!theirs.deleted) notes.push(theirs.updatedAt === mine.updatedAt ? mine : plain(theirs));
    } else {
      notes.push(mine);
      upload.push({ ...mine, deleted: false });
    }
  }
  for (const theirs of cloud) {
    if (seen.has(theirs.id) || theirs.deleted) continue;
    const deletedAt = removed[theirs.id] ?? 0;
    if (deletedAt >= theirs.updatedAt) upload.push({ ...theirs, title: "", content: "", updatedAt: deletedAt, deleted: true });
    else notes.push(plain(theirs));
  }
  return { notes: notes.sort((a, b) => b.createdAt - a.createdAt), upload };
}

function plain({ id, title, content, createdAt, updatedAt }: AccountNote): ScratchpadNote {
  return { id, title, content, createdAt, updatedAt };
}

const SETUP_FIELDS = [
  "scriptMode",
  "chunkDurationSec",
  "meetingTranscriptionMode",
  "summaryStyle",
  "autoSummarizeMeetings",
  "keepMeetingAudio",
  "customVocabulary",
  "dictionaryEntries",
  "snippets",
  "styleProfiles",
] as const satisfies ReadonlyArray<keyof UserPreferences>;

/** The part of the settings that makes sense on every device. Shortcuts and folders do not. */
export function portableSetup(prefs: UserPreferences): string {
  return JSON.stringify(Object.fromEntries(SETUP_FIELDS.map((k) => [k, prefs[k]])));
}

/** Applies a saved setup to a fresh install. Anything unreadable is ignored. */
export function applySetup(prefs: UserPreferences, saved: string): UserPreferences {
  try {
    const data = JSON.parse(saved) as Record<string, unknown>;
    const known = SETUP_FIELDS.filter((k) => data[k] !== undefined && data[k] !== null && typeof data[k] === typeof prefs[k]);
    return { ...prefs, ...Object.fromEntries(known.map((k) => [k, data[k]])) };
  } catch {
    return prefs;
  }
}
