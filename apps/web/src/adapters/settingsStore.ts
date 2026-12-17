import {
  DEFAULT_PROVIDER_KEYS,
  DEFAULT_USER_PREFERENCES,
  type FirebaseWebConfig,
  type LocalProviderKeys,
  type ScratchpadNote,
  type UserPreferences,
} from "@voicelog/core";

const KEYS_STORAGE = "voicelog_local_keys_v1";
const PREFS_STORAGE = "voicelog_prefs_v1";
const FIREBASE_CONFIG_STORAGE = "voicelog_firebase_config_v1";
const SCRATCHPAD_STORAGE = "voicelog_scratchpad_v1";
const MIGRATED_ALTSPACE_KEY = "voicelog_migrated_altspace_v2";
const MIGRATED_CHUNK60_KEY = "voicelog_migrated_chunk60_v2";
const MIGRATED_CHUNK20_KEY = "voicelog_migrated_chunk20_v4";
const MIGRATED_MEETING_MODEL_KEY = "voicelog_migrated_meeting_v3";
const MIGRATED_TRANSCRIBE1_KEY = "voicelog_migrated_transcribe1_v5";

export function loadProviderKeys(): LocalProviderKeys {
  try {
    const raw = localStorage.getItem(KEYS_STORAGE);
    if (!raw) return { ...DEFAULT_PROVIDER_KEYS };
    const merged = { ...DEFAULT_PROVIDER_KEYS, ...(JSON.parse(raw) as Partial<LocalProviderKeys>) };
    let dirty = false;
    // Auto-migrate deprecated Groq llama-3.1-8b-instant -> live qwen/qwen3.8-27b
    if (merged.groqPolishModel === "llama-3.1-8b-instant") {
      merged.groqPolishModel = DEFAULT_PROVIDER_KEYS.groqPolishModel;
      dirty = true;
    }
    // Auto-migrate deprecated Gemini 2.5 models (HTTP 404 on new AI Studio accounts) -> live gemini-3.1-flash-lite
    if (
      merged.geminiModel === "gemini-2.5-flash" ||
      merged.geminiModel === "gemini-2.5-flash-lite" ||
      merged.geminiModel === "gemini-4-hydrogen"
    ) {
      merged.geminiModel = DEFAULT_PROVIDER_KEYS.geminiModel;
      dirty = true;
    }
    if (!merged.meetingGeminiModel) {
      merged.meetingGeminiModel = DEFAULT_PROVIDER_KEYS.meetingGeminiModel;
      dirty = true;
    } else if (
      (merged.meetingGeminiModel === "gemini-3.5-flash-lite" ||
        merged.meetingGeminiModel === "gemini-3.6-flash") &&
      !localStorage.getItem(MIGRATED_TRANSCRIBE1_KEY)
    ) {
      // One-time upgrade to dedicated gemini-transcribe-1 (/v1beta/interactions: exact 3-speaker diarization + En/Hi/Te)
      merged.meetingGeminiModel = DEFAULT_PROVIDER_KEYS.meetingGeminiModel;
      localStorage.setItem(MIGRATED_TRANSCRIBE1_KEY, "1");
      localStorage.setItem(MIGRATED_MEETING_MODEL_KEY, "1");
      dirty = true;
    }
    if (!merged.summaryGeminiModel) {
      merged.summaryGeminiModel = DEFAULT_PROVIDER_KEYS.summaryGeminiModel;
      dirty = true;
    }
    if (dirty) {
      localStorage.setItem(KEYS_STORAGE, JSON.stringify(merged));
    }
    return merged;
  } catch {
    return { ...DEFAULT_PROVIDER_KEYS };
  }
}

export function saveProviderKeys(keys: LocalProviderKeys): void {
  localStorage.setItem(KEYS_STORAGE, JSON.stringify(keys));
}

export function loadUserPreferences(): UserPreferences {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE);
    if (!raw) return { ...DEFAULT_USER_PREFERENCES };
    const merged = { ...DEFAULT_USER_PREFERENCES, ...(JSON.parse(raw) as Partial<UserPreferences>) };
    let prefsDirty = false;
    // One-time upgrade from legacy Backquote (which required Accessibility) -> reliable global Alt+Space (⌥ Space)
    if (merged.dictationShortcut === "Backquote" && !localStorage.getItem(MIGRATED_ALTSPACE_KEY)) {
      merged.dictationShortcut = "Alt+Space";
      localStorage.setItem(MIGRATED_ALTSPACE_KEY, "1");
      prefsDirty = true;
    }
    // One-time upgrade from legacy 60s/120s -> snappy 20s live chunks (cuts live wait 3-4x)
    if (
      (merged.chunkDurationSec === 120 || merged.chunkDurationSec === 60 || merged.chunkDurationSec === 30) &&
      !localStorage.getItem(MIGRATED_CHUNK20_KEY)
    ) {
      merged.chunkDurationSec = 20;
      localStorage.setItem(MIGRATED_CHUNK20_KEY, "1");
      localStorage.setItem(MIGRATED_CHUNK60_KEY, "1");
      prefsDirty = true;
    }
    if (prefsDirty) {
      localStorage.setItem(PREFS_STORAGE, JSON.stringify(merged));
    }
    return merged;
  } catch {
    return { ...DEFAULT_USER_PREFERENCES };
  }
}

export function saveUserPreferences(prefs: UserPreferences): void {
  localStorage.setItem(PREFS_STORAGE, JSON.stringify(prefs));
}

/**
 * Loads the user's own Firebase web config if configured.
 * Defaults to `null` (100% private local-only storage) so every person who installs Fennec
 * connects their own free Firebase project or stays completely local with zero shared accounts.
 */
export function loadFirebaseConfig(): FirebaseWebConfig | null {
  try {
    const raw = localStorage.getItem(FIREBASE_CONFIG_STORAGE);
    if (!raw || raw === "disabled") return null;
    const parsed = JSON.parse(raw) as Partial<FirebaseWebConfig>;
    if (!parsed.apiKey || !parsed.projectId || !parsed.appId || !parsed.authDomain) {
      return null;
    }
    return parsed as FirebaseWebConfig;
  } catch {
    return null;
  }
}

export function saveFirebaseConfig(config: FirebaseWebConfig | null): void {
  if (!config) {
    localStorage.setItem(FIREBASE_CONFIG_STORAGE, "disabled");
    return;
  }
  localStorage.setItem(FIREBASE_CONFIG_STORAGE, JSON.stringify(config));
}

export function loadScratchpadNotes(): ScratchpadNote[] {
  try {
    const raw = localStorage.getItem(SCRATCHPAD_STORAGE);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ScratchpadNote[]) : [];
  } catch {
    return [];
  }
}

export function saveScratchpadNotes(notes: ScratchpadNote[]): void {
  localStorage.setItem(SCRATCHPAD_STORAGE, JSON.stringify(notes));
}
