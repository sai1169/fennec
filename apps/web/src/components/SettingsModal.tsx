import { useEffect, useRef, useState } from "react";
import { Check, ClipboardPaste, Cloud, Copy, ExternalLink, Keyboard, Plus, RefreshCw, X } from "lucide-react";
import {
  encodeSyncSetupCode,
  extractGeminiApiKeys,
  parseFirebaseConfigInput,
  testGeminiConnection,
  testGroqConnection,
  type CloudSyncReport,
  type DictationProfile,
  type FirebaseWebConfig,
  type LocalProviderKeys,
  type MeetingTranscriptionMode,
  type ScriptMode,
  type TranscriptionProviderId,
  type UserPreferences,
} from "@voicelog/core";
import { desktopBridge, type DesktopPermissionsStatus } from "../adapters/desktopBridge";
import {
  ACCENT_THEMES,
  type AccentThemeId,
  type OptionalToolId,
  type UiCustomizationPrefs,
} from "../adapters/uiPrefsStore";
import {
  captureShortcutFromKeyEvent,
  formatShortcutLabel,
  isSingleKeyHoldTrigger,
} from "../utils/shortcuts";
import { SquashToggle } from "./CraftMotion";

export type SettingsTabId = "providers" | "firebase" | "desktop";

const OPTIONAL_TOOLS_META: Array<{ id: OptionalToolId; label: string }> = [
  { id: "dictionary", label: "Dictionary" },
  { id: "snippets", label: "Snippets" },
  { id: "style", label: "Style" },
  { id: "transform", label: "Transform" },
  { id: "scratchpad", label: "Scratchpad" },
  { id: "dictations", label: "Dictation Lab" },
];

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTabId;
  onClose: () => void;
  isDesktop: boolean;
  keys: LocalProviderKeys;
  preferences: UserPreferences;
  uiPrefs: UiCustomizationPrefs;
  firebaseConfig: FirebaseWebConfig | null;
  firebaseUserEmail: string | null;
  firebaseUid?: string | null;
  localSessionCount?: number;
  cloudSyncStatus?: "idle" | "syncing" | "synced" | "error";
  cloudSyncError?: string | null;
  cloudLastSyncedAt?: number;
  cloudSessionCount?: number;
  onSaveKeys: (keys: LocalProviderKeys) => void;
  onSavePreferences: (prefs: UserPreferences) => void;
  onChangeUiPrefs: (next: UiCustomizationPrefs) => void;
  onResetUiPrefs: () => void;
  onRerunSetupGuide?: () => void;
  onConnectFirebase: (config: FirebaseWebConfig) => Promise<void>;
  onDisconnectFirebase: () => void;
  onGoogleSignIn: () => Promise<void>;
  onEmailAuth: (email: string, password: string, mode: "signin" | "signup") => Promise<void>;
  onSignOut: () => Promise<void>;
  onMigrateLocalToCloud: () => Promise<CloudSyncReport | number>;
}

const DICTATION_TRIGGER_PRESETS: Array<{ value: string; label: string; badge?: string }> = [
  { value: "Alt+Space", label: "⌥ / Alt + Space (Recommended)", badge: "HOLD OR TAP" },
  { value: "CommandOrControl+Shift+D", label: "⌘ / Ctrl + ⇧ + D", badge: "HOLD OR TAP" },
  { value: "Alt+D", label: "⌥ / Alt + D", badge: "HOLD OR TAP" },
  { value: "F5", label: "F5", badge: "SINGLE KEY" },
  { value: "RightOption", label: "Right ⌥ / Alt", badge: "SINGLE KEY" },
  { value: "Backquote", label: "₹ / ` (below Esc)", badge: "SINGLE KEY" },
];

export function SettingsModal({
  open,
  initialTab = "providers",
  onClose,
  isDesktop,
  keys,
  preferences,
  uiPrefs,
  firebaseConfig,
  firebaseUserEmail,
  firebaseUid = null,
  localSessionCount = 0,
  cloudSyncStatus = "idle",
  cloudSyncError = null,
  cloudLastSyncedAt,
  cloudSessionCount,
  onSaveKeys,
  onSavePreferences,
  onChangeUiPrefs,
  onResetUiPrefs,
  onRerunSetupGuide,
  onConnectFirebase,
  onDisconnectFirebase,
  onGoogleSignIn,
  onEmailAuth,
  onSignOut,
  onMigrateLocalToCloud,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTabId>(initialTab);
  const [authBusy, setAuthBusy] = useState(false);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState<LocalProviderKeys>(keys);
  const [prefDraft, setPrefDraft] = useState<UserPreferences>(preferences);
  const [vocabText, setVocabText] = useState(preferences.customVocabulary.join(", "));
  const [geminiTest, setGeminiTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [groqTest, setGroqTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [testing, setTesting] = useState<"gemini" | "groq" | null>(null);
  const [showAddKeyBox, setShowAddKeyBox] = useState(false);
  const [addKeyInput, setAddKeyInput] = useState("");

  const [fbJsonText, setFbJsonText] = useState(
    firebaseConfig ? JSON.stringify(firebaseConfig, null, 2) : ""
  );
  const [fbStatus, setFbStatus] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [perms, setPerms] = useState<DesktopPermissionsStatus | null>(null);
  const [capturingField, setCapturingField] = useState<"dictation" | "record" | null>(null);

  useEffect(() => {
    if (!capturingField) {
      if (isDesktop) desktopBridge.setHotkeyCapturePaused(false).catch(() => {});
      return;
    }
    if (isDesktop) desktopBridge.setHotkeyCapturePaused(true).catch(() => {});

    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setCapturingField(null);
        return;
      }
      const bound = captureShortcutFromKeyEvent(e, capturingField === "dictation");
      if (bound) {
        if (capturingField === "dictation") {
          setPrefDraft((prev) => ({ ...prev, dictationShortcut: bound }));
        } else {
          setPrefDraft((prev) => ({ ...prev, recordShortcut: bound }));
        }
        setCapturingField(null);
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (isDesktop) desktopBridge.setHotkeyCapturePaused(false).catch(() => {});
    };
  }, [capturingField, isDesktop]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Reset drafts ONLY when the modal transitions to open (never wipe user's tab or edits on parent re-render!)
  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setKeyDraft(keys);
    setPrefDraft(preferences);
    setVocabText(preferences.customVocabulary.join(", "));
    setFbJsonText(firebaseConfig ? JSON.stringify(firebaseConfig, null, 2) : "");
    setGeminiTest(null);
    setGroqTest(null);
    setPasteNotice(null);
    setFbStatus(null);
    setShowAddKeyBox(false);
    setAddKeyInput("");
    if (isDesktop) {
      desktopBridge.checkPermissions().then(setPerms).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !capturingField) onCloseRef.current();
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [open, capturingField]);

  const handleSmartPasteKey = async () => {
    setPasteNotice(null);
    try {
      const raw = (
        isDesktop ? await desktopBridge.readClipboardText() : await navigator.clipboard.readText()
      ).trim();
      if (!raw) {
        setPasteNotice("Clipboard is empty — copy a Groq (gsk_…) or Gemini (AIza…) key first.");
        return;
      }
      const extractedGemini = extractGeminiApiKeys(raw);
      const hasGroq = raw.includes("gsk_");
      if (hasGroq && extractedGemini.length === 0) {
        const groqMatch = raw.match(/gsk_[A-Za-z0-9_-]{20,}/)?.[0] ?? raw;
        const next = { ...keyDraft, groqApiKey: groqMatch };
        setKeyDraft(next);
        onSaveKeys(next);
        setTesting("groq");
        const res = await testGroqConnection({ apiKey: groqMatch });
        setGroqTest(res);
        setTesting(null);
        setPasteNotice(res.ok ? "Groq key detected, tested, and saved!" : res.message);
      } else if (extractedGemini.length > 0 && (/AIza|AQ\./.test(raw) || extractedGemini.length >= 2)) {
        const mergedKeys = Array.from(
          new Set([...extractGeminiApiKeys(keyDraft.geminiApiKey), ...extractedGemini])
        ).join("\n");
        const next = { ...keyDraft, geminiApiKey: mergedKeys };
        setKeyDraft(next);
        onSaveKeys(next);
        setTesting("gemini");
        const res = await testGeminiConnection({
          apiKey: mergedKeys,
          model: next.meetingGeminiModel || next.geminiModel,
        });
        setGeminiTest(res);
        setTesting(null);
        setPasteNotice(
          res.ok
            ? `${extractedGemini.length} Gemini key${
                extractedGemini.length > 1 ? "s" : ""
              } extracted & saved (${res.message})`
            : res.message
        );
      } else {
        setPasteNotice(
          "Didn't recognize Groq (gsk_…) or Gemini (AIza… / AQ.…) keys in clipboard."
        );
      }
    } catch {
      setPasteNotice("Couldn't read clipboard automatically — paste directly into the field below.");
    }
  };

  if (!open) return null;

  const savedGeminiKeys = extractGeminiApiKeys(keyDraft.geminiApiKey);

  const handleAppendGeminiKeys = async (rawText: string) => {
    const incoming = extractGeminiApiKeys(rawText);
    if (incoming.length === 0) {
      setPasteNotice("No Gemini key found (expected AIza… or AQ.…).");
      return;
    }
    const merged = Array.from(new Set([...savedGeminiKeys, ...incoming]));
    const next = { ...keyDraft, geminiApiKey: merged.join("\n") };
    setKeyDraft(next);
    onSaveKeys(next);
    setAddKeyInput("");
    setShowAddKeyBox(false);
    setTesting("gemini");
    const res = await testGeminiConnection({
      apiKey: next.geminiApiKey,
      model: next.meetingGeminiModel || next.geminiModel,
    });
    setGeminiTest(res);
    setTesting(null);
    setPasteNotice(
      `Added ${incoming.length} key${incoming.length === 1 ? "" : "s"} (${merged.length} total in pool).`
    );
  };

  const handleRemoveGeminiKey = (keyToRemove: string) => {
    const remaining = savedGeminiKeys.filter((k) => k !== keyToRemove);
    const next = { ...keyDraft, geminiApiKey: remaining.join("\n") };
    setKeyDraft(next);
    onSaveKeys(next);
  };

  const handleSaveAll = () => {
    // Normalize multi-key Gemini paste cleanly if real keys are present
    const extracted = extractGeminiApiKeys(keyDraft.geminiApiKey);
    const cleanedKeys: LocalProviderKeys = {
      ...keyDraft,
      geminiApiKey:
        extracted.length > 0 && /AIza|AQ\./.test(keyDraft.geminiApiKey)
          ? extracted.join("\n")
          : keyDraft.geminiApiKey.trim(),
    };
    onSaveKeys(cleanedKeys);
    const vocab = vocabText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const nextPrefs = { ...prefDraft, customVocabulary: vocab };
    onSavePreferences(nextPrefs);
    if (isDesktop) {
      desktopBridge
        .updateShortcuts(nextPrefs.recordShortcut, nextPrefs.dictationShortcut)
        .then((status) => {
          if (
            status.registered &&
            status.activeDictationShortcut &&
            status.activeDictationShortcut !== nextPrefs.dictationShortcut
          ) {
            onSavePreferences({
              ...nextPrefs,
              dictationShortcut: status.activeDictationShortcut,
            });
          }
        })
        .catch(() => {});
    }
    onClose();
  };

  const handleTestGemini = async () => {
    setTesting("gemini");
    const res = await testGeminiConnection({
      apiKey: keyDraft.geminiApiKey,
      model: keyDraft.meetingGeminiModel || keyDraft.geminiModel,
    });
    setGeminiTest(res);
    setTesting(null);
  };

  const handleTestGroq = async () => {
    setTesting("groq");
    const res = await testGroqConnection({ apiKey: keyDraft.groqApiKey });
    setGroqTest(res);
    setTesting(null);
  };

  const handleSaveFirebase = async () => {
    setFbStatus(null);
    try {
      const parsed = parseFirebaseConfigInput(fbJsonText);
      await onConnectFirebase(parsed);
      setFbStatus("Firebase connected. Sign in below to enable cross-device sync.");
    } catch (err) {
      setFbStatus(`Invalid config: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCopyPairingCode = async () => {
    if (!firebaseConfig) return;
    const code = encodeSyncSetupCode(firebaseConfig);
    try {
      if (isDesktop) {
        await desktopBridge.writeClipboardText(code);
      } else {
        await navigator.clipboard.writeText(code);
      }
      setFbStatus("Copied Fennec Sync Setup Code — paste it in Settings → Sync on your phone or second laptop, then sign into the same Google account.");
    } catch (err) {
      setFbStatus(`Could not copy code automatically: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div
      className="animate-backdrop-in fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Preferences"
        onClick={(e) => e.stopPropagation()}
        className="animate-dialog-in flex max-h-[86vh] w-full max-w-[760px] flex-col overflow-hidden rounded-xl border border-[var(--hairline-strong)] bg-[#141311] shadow-[0_32px_90px_rgba(0,0,0,0.85)]"
      >
        {/* Header */}
        <div className="flex h-[54px] shrink-0 items-center justify-between border-b border-[var(--hairline)] px-6">
          <div className="flex items-baseline gap-3">
            <h2 className="font-editorial text-[20px] font-normal text-[var(--ink-primary)]">
              Preferences
            </h2>
            <span className="font-mono-tech text-[10px] tracking-[0.1em] text-[var(--ink-muted)]">
              ⌘, · KEYS STAY LOCAL ON DEVICE
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Two-column macOS Preferences body */}
        <div className="grid min-h-0 flex-1 grid-cols-1 sm:grid-cols-[190px_1fr]">
          <nav className="flex flex-row gap-1 border-b border-[var(--hairline)] bg-[#100F0E] p-3 sm:flex-col sm:border-r sm:border-b-0">
            {[
              { id: "providers", label: "Keys" },
              { id: "firebase", label: "Sync" },
              { id: "desktop", label: "Customize" },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id as typeof tab)}
                className={`rounded-md px-3 py-1.5 text-left text-[12.5px] transition ${
                  tab === item.id
                    ? "bg-white/[0.08] font-medium text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:bg-white/[0.03] hover:text-[var(--ink-primary)]"
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div key={tab} className="animate-disclosure-in overflow-y-auto p-6 space-y-6 text-[13px]">
            {tab === "providers" && (
              <>
                {/* 1-Click Smart Key Paste Strip */}
                <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#D99B52]/30 bg-[#D99B52]/10 px-4 py-3">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-[#F5DFB8]">
                      Quick 1-Click Key Setup
                    </div>
                    <div className="text-[11.5px] text-[var(--ink-secondary)]">
                      Copy 1 or multiple free Gemini (`AIza…` / `AQ.…`) or Groq (`gsk_…`) keys (even a full file with labels), then tap Smart Paste.
                    </div>
                    {pasteNotice && (
                      <div className="mt-1 font-mono-tech text-[11px] text-[#79B487]">
                        {pasteNotice}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={handleSmartPasteKey}
                    className="flex shrink-0 items-center gap-1.5 rounded-lg bg-[#D99B52] px-3 py-1.5 text-[12px] font-medium text-[#0D0C0B] transition hover:brightness-110"
                  >
                    <ClipboardPaste className="h-3.5 w-3.5" />
                    Smart Paste Key
                  </button>
                </section>

                {/* Gemini Multi-Key Pool with clean '+' Add Key flow */}
                <section className="space-y-3 border-b border-[var(--hairline)] pb-6">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <label className="font-medium text-[var(--ink-primary)]">
                        Gemini API Key Pool
                      </label>
                      {savedGeminiKeys.length > 0 && (
                        <span className="rounded-full border border-[#79B487]/35 bg-[#79B487]/10 px-2 py-0.5 font-mono-tech text-[9.5px] text-[#79B487]">
                          {savedGeminiKeys.length}{" "}
                          {savedGeminiKeys.length === 1 ? "KEY" : "KEYS · AUTO-ROTATING"}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <a
                        href="https://aistudio.google.com/apikey"
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center gap-1 font-mono-tech text-[10px] text-[var(--accent-brass)] hover:underline"
                      >
                        GET FREE KEY <ExternalLink className="h-2.5 w-2.5" />
                      </a>
                      <button
                        type="button"
                        onClick={() => setShowAddKeyBox((v) => !v)}
                        className="flex items-center gap-1 rounded-md bg-[#D99B52] px-2.5 py-1 font-mono-tech text-[10.5px] font-medium text-[#0D0C0B] transition hover:brightness-110"
                        title="Add one or multiple Gemini API keys"
                      >
                        <Plus className="h-3.5 w-3.5 stroke-[2.5]" />
                        ADD KEY
                      </button>
                      {savedGeminiKeys.length > 0 && (
                        <button
                          type="button"
                          onClick={handleTestGemini}
                          disabled={testing === "gemini"}
                          className="rounded-md border border-[var(--hairline-strong)] px-2.5 py-1 font-mono-tech text-[10.5px] text-[var(--ink-primary)] hover:bg-white/[0.06]"
                        >
                          {testing === "gemini" ? "…" : "TEST ALL"}
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="text-[12px] text-[var(--ink-secondary)]">
                    Powers accurate Telugu/Hindi/English meetings &amp; summaries. Tap{" "}
                    <strong className="text-[var(--ink-primary)]">+ ADD KEY</strong> anytime to
                    paste 1 or multiple free keys (`AIza…` or `AQ.…`) — rotates automatically on
                    rate limits.
                  </p>

                  {/* Masked Chips for Saved Keys */}
                  {savedGeminiKeys.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {savedGeminiKeys.map((k, idx) => (
                        <div
                          key={k}
                          className="flex items-center gap-1.5 rounded-lg border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2.5 py-1 font-mono-tech text-[11px] text-[var(--ink-primary)]"
                        >
                          <span className="text-[var(--accent-brass)]">#{idx + 1}</span>
                          <span>
                            {k.slice(0, 5)}•••{k.slice(-3)}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleRemoveGeminiKey(k)}
                            className="ml-0.5 text-[var(--ink-muted)] hover:text-[var(--accent-record)]"
                            title="Remove this key"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setShowAddKeyBox(true)}
                      className="flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-[var(--hairline-strong)] bg-[#0D0C0B]/60 py-3 font-mono-tech text-[11px] text-[var(--ink-secondary)] hover:border-[#D99B52]/50 hover:text-[var(--ink-primary)]"
                    >
                      <Plus className="h-3.5 w-3.5 text-[#D99B52]" />
                      Click + to paste your free Gemini API key(s)
                    </button>
                  )}

                  {/* Inline '+' Add Key Drawer */}
                  {showAddKeyBox && (
                    <div className="space-y-2 rounded-lg border border-[#D99B52]/35 bg-[#0D0C0B] p-3">
                      <textarea
                        autoFocus
                        rows={3}
                        value={addKeyInput}
                        onChange={(e) => setAddKeyInput(e.target.value)}
                        placeholder="Paste 1 key or a whole list of Gemini keys (AIza… or AQ.…) — extra labels like 'key 1' are stripped automatically"
                        className="w-full rounded-md border border-[var(--hairline-strong)] bg-[#141311] px-3 py-2 font-mono-tech text-[11.5px] text-[var(--ink-primary)] outline-none focus:border-[#D99B52]"
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={!addKeyInput.trim()}
                          onClick={() => handleAppendGeminiKeys(addKeyInput)}
                          className="flex items-center gap-1 rounded-md bg-[#D99B52] px-3 py-1.5 text-[12px] font-medium text-[#0D0C0B] disabled:opacity-40"
                        >
                          <Plus className="h-3.5 w-3.5" /> Add to Pool
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              const clip = isDesktop
                                ? await desktopBridge.readClipboardText()
                                : await navigator.clipboard.readText();
                              await handleAppendGeminiKeys(clip);
                            } catch {
                              setPasteNotice("Paste directly into the box above.");
                            }
                          }}
                          className="flex items-center gap-1.5 rounded-md border border-[var(--hairline-strong)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] hover:bg-white/[0.06]"
                        >
                          <ClipboardPaste className="h-3.5 w-3.5" /> Paste Clipboard &amp; Add
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setShowAddKeyBox(false);
                            setAddKeyInput("");
                          }}
                          className="px-2 py-1 text-[11.5px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {geminiTest && (
                    <p
                      className={`font-mono-tech text-[11px] ${
                        geminiTest.ok ? "text-[#79B487]" : "text-[var(--accent-record)]"
                      }`}
                    >
                      {geminiTest.ok ? "✓ " : "× "}
                      {geminiTest.message}
                    </p>
                  )}
                </section>

                {/* Groq */}
                <section className="space-y-2.5 border-b border-[var(--hairline)] pb-6">
                  <div className="flex items-baseline justify-between">
                    <label className="font-medium text-[var(--ink-primary)]">
                      Groq Key (Fast Dictation)
                    </label>
                    <a
                      href="https://console.groq.com/keys"
                      target="_blank"
                      rel="noreferrer"
                      className="flex items-center gap-1 font-mono-tech text-[10px] text-[var(--accent-brass)] hover:underline"
                    >
                      GET FREE KEY <ExternalLink className="h-2.5 w-2.5" />
                    </a>
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      value={keyDraft.groqApiKey}
                      onChange={(e) => setKeyDraft({ ...keyDraft, groqApiKey: e.target.value })}
                      placeholder="gsk_…"
                      className="min-w-0 flex-1 rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-3 py-1.5 font-mono-tech text-[12px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-secondary)]"
                    />
                    <button
                      type="button"
                      onClick={handleTestGroq}
                      disabled={testing === "groq"}
                      className="rounded-md border border-[var(--hairline-strong)] px-3 py-1.5 font-mono-tech text-[11px] text-[var(--ink-primary)] hover:bg-white/[0.06]"
                    >
                      {testing === "groq" ? "…" : "TEST"}
                    </button>
                  </div>
                  {groqTest && (
                    <p
                      className={`font-mono-tech text-[11px] ${
                        groqTest.ok ? "text-[#79B487]" : "text-[var(--accent-record)]"
                      }`}
                    >
                      {groqTest.ok ? "✓ " : "× "}
                      {groqTest.message}
                    </p>
                  )}
                </section>

                {/* Simple Language Output Selector */}
                <section className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
                      LANGUAGE OUTPUT
                    </label>
                    <select
                      value={prefDraft.scriptMode}
                      onChange={(e) =>
                        setPrefDraft({ ...prefDraft, scriptMode: e.target.value as ScriptMode })
                      }
                      className="mt-1.5 w-full rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2.5 py-1.5 text-[12.5px] text-[var(--ink-primary)] outline-none"
                    >
                      <option value="romanized">Romanized (English + Hinglish / Tenglish)</option>
                      <option value="translate_en">Translate everything to English</option>
                      <option value="native">Native script (Telugu / Devanagari + English)</option>
                    </select>
                  </div>

                  <div>
                    <label className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
                      DICTATION STYLE
                    </label>
                    <select
                      value={prefDraft.dictationProfile}
                      onChange={(e) =>
                        setPrefDraft({
                          ...prefDraft,
                          dictationProfile: e.target.value as DictationProfile,
                        })
                      }
                      className="mt-1.5 w-full rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2.5 py-1.5 text-[12.5px] text-[var(--ink-primary)] outline-none"
                    >
                      <option value="wispr_fast">Fast + Self-Correcting (Groq · ~1s)</option>
                      <option value="multilingual_accurate">Multilingual Max (Gemini · best TE/HI)</option>
                      <option value="raw_instant">Raw Instant (no polish · ~0.4s)</option>
                    </select>
                  </div>
                </section>

                {/* Progressive Disclosure: All Power-User Model, Chunk & Toggle Controls */}
                <details className="rounded-xl border border-[var(--hairline)] bg-white/[0.015] px-4 py-3">
                  <summary className="cursor-pointer font-mono-tech text-[10.5px] tracking-[0.1em] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]">
                    ADVANCED MODELS, CHUNKS &amp; AUDIO BEHAVIOR
                  </summary>

                  <div className="mt-4 space-y-5">
                    <div className="grid gap-3 sm:grid-cols-3">
                      <div>
                        <label className="font-mono-tech text-[9.5px] tracking-[0.1em] text-[var(--ink-muted)]">
                          MEETING DIARIZATION
                        </label>
                        <input
                          type="text"
                          value={keyDraft.meetingGeminiModel}
                          onChange={(e) =>
                            setKeyDraft({ ...keyDraft, meetingGeminiModel: e.target.value })
                          }
                          className="mt-1 w-full rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2.5 py-1.5 font-mono-tech text-[11px] text-[var(--ink-primary)] outline-none"
                        />
                        <div className="mt-1 flex flex-wrap gap-1.5 font-mono-tech text-[9px] text-[var(--ink-muted)]">
                          {[
                            "gemini-transcribe-1",
                            "gemini-3.6-flash",
                            "gemini-3.5-flash-lite",
                            "gemini-3.1-flash-lite",
                          ].map((m) => (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setKeyDraft({ ...keyDraft, meetingGeminiModel: m })}
                              className={`hover:text-[var(--ink-primary)] ${
                                keyDraft.meetingGeminiModel === m ? "text-[var(--accent-brass)]" : ""
                              }`}
                            >
                              {m.replace("gemini-", "")}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <label className="font-mono-tech text-[9.5px] tracking-[0.1em] text-[var(--ink-muted)]">
                          SUMMARY &amp; ACTIONS
                        </label>
                        <input
                          type="text"
                          value={keyDraft.summaryGeminiModel}
                          onChange={(e) =>
                            setKeyDraft({ ...keyDraft, summaryGeminiModel: e.target.value })
                          }
                          className="mt-1 w-full rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2.5 py-1.5 font-mono-tech text-[11px] text-[var(--ink-primary)] outline-none"
                        />
                        <div className="mt-1 flex flex-wrap gap-1.5 font-mono-tech text-[9px] text-[var(--ink-muted)]">
                          {["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite"].map(
                            (m) => (
                              <button
                                key={m}
                                type="button"
                                onClick={() => setKeyDraft({ ...keyDraft, summaryGeminiModel: m })}
                                className={`hover:text-[var(--ink-primary)] ${
                                  keyDraft.summaryGeminiModel === m ? "text-[var(--accent-brass)]" : ""
                                }`}
                              >
                                {m.replace("gemini-", "")}
                              </button>
                            )
                          )}
                        </div>
                      </div>

                      <div>
                        <label className="font-mono-tech text-[9.5px] tracking-[0.1em] text-[var(--ink-muted)]">
                          GEMINI DICTATION
                        </label>
                        <input
                          type="text"
                          value={keyDraft.geminiModel}
                          onChange={(e) => setKeyDraft({ ...keyDraft, geminiModel: e.target.value })}
                          className="mt-1 w-full rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2.5 py-1.5 font-mono-tech text-[11px] text-[var(--ink-secondary)] outline-none"
                        />
                        <div className="mt-1 flex flex-wrap gap-1.5 font-mono-tech text-[9px] text-[var(--ink-muted)]">
                          {["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"].map((m) => (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setKeyDraft({ ...keyDraft, geminiModel: m })}
                              className={`hover:text-[var(--ink-primary)] ${
                                keyDraft.geminiModel === m ? "text-[var(--accent-brass)]" : ""
                              }`}
                            >
                              {m.replace("gemini-", "")}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <label className="font-mono-tech text-[9.5px] tracking-[0.1em] text-[var(--ink-muted)]">
                          GROQ STT &amp; POLISH MODELS
                        </label>
                        <div className="mt-1 grid grid-cols-2 gap-1.5">
                          <input
                            type="text"
                            value={keyDraft.groqModel}
                            onChange={(e) => setKeyDraft({ ...keyDraft, groqModel: e.target.value })}
                            className="rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2 py-1.5 font-mono-tech text-[11px] text-[var(--ink-secondary)] outline-none"
                          />
                          <input
                            type="text"
                            value={keyDraft.groqPolishModel}
                            onChange={(e) =>
                              setKeyDraft({ ...keyDraft, groqPolishModel: e.target.value })
                            }
                            className="rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2 py-1.5 font-mono-tech text-[11px] text-[var(--ink-secondary)] outline-none"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="font-mono-tech text-[9.5px] tracking-[0.1em] text-[var(--ink-muted)]">
                          MEETING WRITING STYLE
                        </label>
                        <select
                          value={prefDraft.meetingTranscriptionMode}
                          onChange={(e) =>
                            setPrefDraft({
                              ...prefDraft,
                              meetingTranscriptionMode: e.target.value as MeetingTranscriptionMode,
                            })
                          }
                          className="mt-1 w-full rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2.5 py-1.5 text-[12px] text-[var(--ink-primary)] outline-none"
                        >
                          <option value="diarized">
                            Label Each Speaker (Best for meetings · works offline)
                          </option>
                          <option value="live_stream">
                            Instant Live Words (Words appear live · great for all-day use)
                          </option>
                        </select>
                      </div>

                      <div>
                        <label className="font-mono-tech text-[9.5px] tracking-[0.1em] text-[var(--ink-muted)]">
                          MEETING CHUNK WINDOW
                        </label>
                        <select
                          value={prefDraft.chunkDurationSec}
                          onChange={(e) =>
                            setPrefDraft({
                              ...prefDraft,
                              chunkDurationSec: Number(e.target.value),
                            })
                          }
                          className="mt-1 w-full rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2.5 py-1.5 text-[12px] text-[var(--ink-primary)] outline-none"
                        >
                          <option value={15}>15s (fastest live text)</option>
                          <option value={20}>20s (fast + balanced · recommended)</option>
                          <option value={30}>30s (smooth diarization)</option>
                          <option value={60}>60s (quota saver)</option>
                          <option value={120}>120s (2 min · lowest API calls)</option>
                        </select>
                      </div>

                      <div>
                        <label className="font-mono-tech text-[9.5px] tracking-[0.1em] text-[var(--ink-muted)]">
                          PRIMARY FALLBACK ENGINE
                        </label>
                        <select
                          value={prefDraft.primaryProvider}
                          onChange={(e) =>
                            setPrefDraft({
                              ...prefDraft,
                              primaryProvider: e.target.value as TranscriptionProviderId,
                            })
                          }
                          className="mt-1 w-full rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2.5 py-1.5 text-[12px] text-[var(--ink-primary)] outline-none"
                        >
                          <option value="gemini">Gemini Pool (Multilingual)</option>
                          <option value="groq">Groq Whisper (Fastest)</option>
                        </select>
                      </div>

                      <div>
                        <label className="font-mono-tech text-[9.5px] tracking-[0.1em] text-[var(--ink-muted)]">
                          CUSTOM VOCABULARY
                        </label>
                        <input
                          type="text"
                          value={vocabText}
                          onChange={(e) => setVocabText(e.target.value)}
                          placeholder="Names, brands, terms…"
                          className="mt-1 w-full rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2.5 py-1.5 text-[12px] text-[var(--ink-primary)] outline-none"
                        />
                      </div>
                    </div>

                    <div className="space-y-2 border-t border-[var(--hairline)] pt-3">
                      {[
                        {
                          checked: prefDraft.keepMeetingAudio,
                          onChange: (v: boolean) =>
                            setPrefDraft({ ...prefDraft, keepMeetingAudio: v }),
                          label: "Store meeting audio locally for playback & export",
                        },
                        {
                          checked: prefDraft.autoSummarizeMeetings,
                          onChange: (v: boolean) =>
                            setPrefDraft({ ...prefDraft, autoSummarizeMeetings: v }),
                          label: "Auto-summarize meetings & extract action items on Stop",
                        },
                        {
                          checked: prefDraft.enableGroqFallback,
                          onChange: (v: boolean) =>
                            setPrefDraft({ ...prefDraft, enableGroqFallback: v }),
                          label: "Failover to Groq Whisper if all Gemini keys hit 429",
                        },
                        {
                          checked: prefDraft.autoDeleteAudioAfterTranscribe,
                          onChange: (v: boolean) =>
                            setPrefDraft({ ...prefDraft, autoDeleteAudioAfterTranscribe: v }),
                          label: "Clean transient queue buffers immediately after transcription",
                        },
                        {
                          checked: prefDraft.dictationCleanupWithGemini,
                          onChange: (v: boolean) =>
                            setPrefDraft({ ...prefDraft, dictationCleanupWithGemini: v }),
                          label: "Enable AI dictation polish (self-corrections & clean formatting)",
                        },
                      ].map((toggle) => (
                        <label
                          key={toggle.label}
                          className="flex cursor-pointer items-start gap-2.5 text-[12px] text-[var(--ink-body)]"
                        >
                          <button
                            type="button"
                            onClick={() => toggle.onChange(!toggle.checked)}
                            className={`mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border transition ${
                              toggle.checked
                                ? "border-[var(--ink-primary)] bg-[var(--ink-primary)] text-[#0D0C0B]"
                                : "border-[var(--hairline-strong)]"
                            }`}
                          >
                            {toggle.checked && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                          </button>
                          <span>{toggle.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                </details>
              </>
            )}

            {tab === "firebase" && (
              <div className="space-y-5">
                {/* Own-Firebase Cloud Sync Card (100% private per user!) */}
                <div className="rounded-xl border border-[var(--hairline-strong)] bg-[#0D0C0B] p-5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-mono-tech text-[10.5px] tracking-[0.12em] text-[#D99B52]">
                      <Cloud className="h-3.5 w-3.5" />
                      YOUR OWN FIREBASE CLOUD SYNC (OPTIONAL · $0/MO)
                    </div>
                    <span className="font-mono-tech text-[10px] text-[#79B487]">
                      {firebaseConfig ? `CONNECTED · ${firebaseConfig.projectId}` : "LOCAL ONLY"}
                    </span>
                  </div>

                  <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                    Fennec always works <strong className="text-[var(--ink-primary)]">100% offline &amp; locally</strong> on this device. To sync transcripts privately between your Mac and Android phone, connect your own free Firebase Spark project below — your data stays strictly inside your own Google account.
                  </p>

                  {firebaseConfig && firebaseUserEmail ? (
                    <div className="mt-4 space-y-3 border-t border-[var(--hairline)] pt-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-mono-tech text-[10px] text-[var(--ink-muted)]">
                            SYNCED ACCOUNT · PROJECT {firebaseConfig.projectId}
                          </div>
                          <div className="mt-0.5 text-[13.5px] font-medium text-[#79B487]">
                            {firebaseUserEmail}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-2 font-mono-tech text-[10px] text-[var(--ink-muted)]">
                            {firebaseUid && <span>UID: {firebaseUid.slice(0, 10)}…</span>}
                            <span>·</span>
                            <span>{localSessionCount} local</span>
                            {typeof cloudSessionCount === "number" && (
                              <>
                                <span>·</span>
                                <span className="text-[#79B487]">{cloudSessionCount} in cloud</span>
                              </>
                            )}
                            {cloudLastSyncedAt && (
                              <>
                                <span>·</span>
                                <span>
                                  Synced {new Date(cloudLastSyncedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[12px]">
                          <button
                            type="button"
                            disabled={authBusy || cloudSyncStatus === "syncing"}
                            onClick={async () => {
                              setAuthBusy(true);
                              setFbStatus("Syncing with Cloud Firestore…");
                              try {
                                const res = await onMigrateLocalToCloud();
                                if (typeof res === "number") {
                                  setFbStatus(`Synced ${res} local notes to Cloud.`);
                                } else if (res.uploadedSessions > 0 || res.uploadedSegments > 0) {
                                  setFbStatus(
                                    `Uploaded ${res.uploadedSessions} note(s) and ${res.uploadedSegments} transcript segment(s). Cloud total: ${res.cloudSessionCount} notes.`
                                  );
                                } else {
                                  setFbStatus(`All ${res.cloudSessionCount} notes are already matched & synced with Cloud.`);
                                }
                              } catch (err) {
                                setFbStatus(`Sync failed: ${err instanceof Error ? err.message : String(err)}`);
                              } finally {
                                setAuthBusy(false);
                              }
                            }}
                            className="flex items-center gap-1.5 rounded-md border border-[var(--hairline-strong)] px-3 py-1.5 text-[var(--ink-body)] hover:bg-white/[0.06] disabled:opacity-50"
                          >
                            <RefreshCw className={`h-3 w-3 ${cloudSyncStatus === "syncing" ? "animate-spin" : ""}`} />
                            {cloudSyncStatus === "syncing" ? "Syncing…" : "Sync Now"}
                          </button>
                          <button
                            type="button"
                            onClick={handleCopyPairingCode}
                            className="flex items-center gap-1 rounded-md border border-[var(--hairline-strong)] px-2.5 py-1.5 text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]"
                            title="Copy project link code to pair phone or second computer"
                          >
                            <Copy className="h-3 w-3" />
                            Copy Pair Code
                          </button>
                          <button
                            type="button"
                            onClick={onSignOut}
                            className="px-2 py-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                          >
                            Sign out
                          </button>
                        </div>
                      </div>
                      {cloudSyncError && (
                        <div className="rounded-lg border border-[var(--accent-record)]/40 bg-[var(--accent-record)]/10 px-3 py-2 font-mono-tech text-[11px] text-[var(--accent-record)]">
                          Firestore error: {cloudSyncError}
                        </div>
                      )}
                    </div>
                  ) : firebaseConfig ? (
                    <div className="mt-4 space-y-3.5 border-t border-[var(--hairline)] pt-4">
                      <div className="rounded-lg border border-[var(--accent-brass)]/35 bg-[var(--accent-brass-soft)] px-3 py-2 text-[12px] text-[var(--ink-primary)]">
                        Project <strong>{firebaseConfig.projectId}</strong> is connected, but you are <strong>not signed in</strong> on this device yet. Sign in with the exact same Google account or email across laptop &amp; phone to match recordings.
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={authBusy}
                          onClick={async () => {
                            setAuthBusy(true);
                            setFbStatus("Continue sign-in in your browser, then return to Fennec…");
                            try {
                              await onGoogleSignIn();
                              setFbStatus("Signed in with Google! Syncing notes across devices…");
                            } catch (err) {
                              setFbStatus(err instanceof Error ? err.message : String(err));
                            } finally {
                              setAuthBusy(false);
                            }
                          }}
                          className="flex-1 rounded-lg border border-[var(--hairline-strong)] bg-white/[0.08] py-2.5 px-4 text-[13px] font-medium text-[var(--ink-primary)] transition hover:bg-white/[0.13] disabled:opacity-50"
                        >
                          {authBusy ? "Waiting for Google Sign-In…" : "Continue with Google"}
                        </button>
                        <button
                          type="button"
                          onClick={handleCopyPairingCode}
                          className="flex items-center gap-1.5 rounded-lg border border-[var(--hairline-strong)] px-3 py-2.5 text-[12px] text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]"
                          title="Copy Firebase project setup code to paste on phone"
                        >
                          <Copy className="h-3.5 w-3.5" />
                          Copy Pair Code
                        </button>
                      </div>

                      <div className="flex items-center gap-3 text-[10.5px] font-mono-tech text-[var(--ink-muted)]">
                        <span className="h-px flex-1 bg-[var(--hairline)]" />
                        OR EMAIL &amp; PASSWORD (MAC + ANDROID)
                        <span className="h-px flex-1 bg-[var(--hairline)]" />
                      </div>

                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <input
                          type="email"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          placeholder="you@gmail.com"
                          className="rounded-lg border border-[var(--hairline-strong)] bg-[#141311] px-3 py-2 text-[12.5px] text-[var(--ink-primary)] outline-none focus:border-[#D99B52]"
                        />
                        <input
                          type="password"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder="Password (6+ chars)"
                          className="rounded-lg border border-[var(--hairline-strong)] bg-[#141311] px-3 py-2 text-[12.5px] text-[var(--ink-primary)] outline-none focus:border-[#D99B52]"
                        />
                      </div>

                      <div className="flex flex-wrap items-center gap-2.5">
                        <button
                          type="button"
                          disabled={authBusy || !email.trim() || password.length < 6}
                          onClick={async () => {
                            setAuthBusy(true);
                            setFbStatus(null);
                            try {
                              await onEmailAuth(email.trim(), password, "signin");
                            } catch (e) {
                              setFbStatus(e instanceof Error ? e.message : String(e));
                            } finally {
                              setAuthBusy(false);
                            }
                          }}
                          className="rounded-lg bg-[#D99B52] px-4 py-2 text-[12.5px] font-medium text-[#0D0C0B] hover:brightness-110 disabled:opacity-40"
                        >
                          Sign In
                        </button>
                        <button
                          type="button"
                          disabled={authBusy || !email.trim() || password.length < 6}
                          onClick={async () => {
                            setAuthBusy(true);
                            setFbStatus(null);
                            try {
                              await onEmailAuth(email.trim(), password, "signup");
                            } catch (e) {
                              setFbStatus(e instanceof Error ? e.message : String(e));
                            } finally {
                              setAuthBusy(false);
                            }
                          }}
                          className="rounded-lg border border-[var(--hairline-strong)] px-4 py-2 text-[12.5px] text-[var(--ink-body)] hover:bg-white/[0.06] disabled:opacity-40"
                        >
                          Create Account
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {fbStatus && (
                    <p className="mt-3 font-mono-tech text-[11px] leading-relaxed text-[var(--accent-brass)]">
                      {fbStatus}
                    </p>
                  )}
                </div>

                {/* Connect / Switch Own Firebase Project (Always Visible & Easy for Friends) */}
                <div className="rounded-xl border border-[var(--hairline-strong)] bg-white/[0.015] p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-tech text-[10.5px] tracking-[0.1em] text-[var(--ink-primary)]">
                      {firebaseConfig ? "CHANGE OR DISCONNECT FIREBASE PROJECT" : "CONNECT YOUR OWN FREE FIREBASE PROJECT"}
                    </span>
                    <a
                      href="https://console.firebase.google.com/"
                      target="_blank"
                      rel="noreferrer"
                      className="flex items-center gap-1 font-mono-tech text-[10px] text-[var(--accent-brass)] hover:underline"
                    >
                      FIREBASE CONSOLE <ExternalLink className="h-2.5 w-2.5" />
                    </a>
                  </div>

                  <ol className="space-y-1 text-[12px] text-[var(--ink-secondary)] list-decimal pl-4">
                    <li>Create a free <strong>Spark</strong> project at Firebase Console.</li>
                    <li>Enable <strong>Authentication</strong> (Email/Password and/or Google) and create a <strong>Cloud Firestore</strong> database.</li>
                    <li>In Project Settings → Add Web App → copy the <code>firebaseConfig</code> JSON and paste it below.</li>
                  </ol>

                  <textarea
                    rows={5}
                    value={fbJsonText}
                    onChange={(e) => setFbJsonText(e.target.value)}
                    placeholder={`Paste Firebase Console config JSON / snippet or fennec-sync:// code:\n{\n  "apiKey": "AIza...",\n  "authDomain": "your-app.firebaseapp.com",\n  "projectId": "your-app",\n  "appId": "1:...:web:..."\n}`}
                    className="w-full rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] p-3 font-mono-tech text-[11px] text-[var(--ink-body)] outline-none focus:border-[#D99B52]"
                  />
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      onClick={async () => {
                        setFbStatus(null);
                        try {
                          const clip = isDesktop
                            ? await desktopBridge.readClipboardText()
                            : await navigator.clipboard.readText();
                          if (!clip?.trim()) {
                            setFbStatus("Clipboard is empty — copy your Firebase config or Pair Code first.");
                            return;
                          }
                          setFbJsonText(clip.trim());
                          const parsed = parseFirebaseConfigInput(clip.trim());
                          await onConnectFirebase(parsed);
                          setFbStatus("Connected from clipboard! Sign in with Google below.");
                        } catch (err) {
                          setFbStatus(`Clipboard paste failed: ${err instanceof Error ? err.message : String(err)}`);
                        }
                      }}
                      className="flex items-center gap-1.5 rounded-md border border-[var(--accent-brass)]/50 bg-[var(--accent-brass-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--ink-primary)] hover:brightness-110"
                    >
                      <ClipboardPaste className="h-3.5 w-3.5 text-[var(--accent-brass)]" />
                      Paste Pair Code / Config
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveFirebase}
                      className="rounded-md bg-[#D99B52] px-3.5 py-1.5 text-[12px] font-medium text-[#0D0C0B] hover:brightness-110"
                    >
                      Connect Firebase Config
                    </button>
                    {firebaseConfig && (
                      <button
                        type="button"
                        onClick={() => {
                          onDisconnectFirebase();
                          setFbJsonText("");
                          setFbStatus("Switched to local-only storage.");
                        }}
                        className="text-[11.5px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      >
                        Switch to Local Only
                      </button>
                    )}
                  </div>

                  <div className="rounded-lg border border-[var(--hairline)] bg-[#0D0C0B]/80 p-3 text-[11.5px] leading-relaxed text-[var(--ink-secondary)]">
                    <strong className="text-[var(--ink-primary)]">Power-off &amp; offline safety:</strong>{" "}
                    While recording on phone or laptop, speech is flushed to on-device disk every 5 seconds and stored in a crash-safe SQLite queue. If your phone battery dies or internet drops, your audio recovers and transcribes automatically on next launch.
                  </div>
                </div>
              </div>
            )}

            {tab === "desktop" && (
              <div className="space-y-6">
                {/* Appearance & Workspace Customization (Works on Mac, Windows, Android & Web!) */}
                <div className="space-y-4 rounded-xl border border-[var(--hairline-strong)] bg-[#0D0C0B] p-4">
                  <div className="flex items-center justify-between">
                    <span className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--accent-brass)]">
                      APPEARANCE &amp; WORKSPACE
                    </span>
                    <div className="flex items-center gap-3">
                      {onRerunSetupGuide && (
                        <button
                          type="button"
                          onClick={onRerunSetupGuide}
                          className="font-mono-tech text-[10px] text-[var(--accent-brass)] hover:underline"
                        >
                          RUN SETUP GUIDE
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={onResetUiPrefs}
                        className="font-mono-tech text-[10px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      >
                        RESET DEFAULTS
                      </button>
                    </div>
                  </div>

                  {/* Accent Color Swatches */}
                  <div>
                    <div className="text-[12px] text-[var(--ink-secondary)]">Accent color</div>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {(Object.keys(ACCENT_THEMES) as AccentThemeId[]).map((id) => {
                        const th = ACCENT_THEMES[id];
                        const active = uiPrefs.accentTheme === id;
                        return (
                          <button
                            key={id}
                            type="button"
                            onClick={() => onChangeUiPrefs({ ...uiPrefs, accentTheme: id })}
                            className={`flex items-center gap-2 rounded-full border px-3 py-1 text-[11.5px] transition ${
                              active
                                ? "border-[var(--ink-primary)] bg-white/[0.08] text-[var(--ink-primary)]"
                                : "border-[var(--hairline)] text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)]"
                            }`}
                          >
                            <span
                              className="h-2.5 w-2.5 rounded-full"
                              style={{ backgroundColor: th.hex }}
                            />
                            {th.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Layout Density */}
                  <div className="flex items-center justify-between border-t border-[var(--hairline)] pt-3">
                    <div>
                      <div className="text-[12px] text-[var(--ink-secondary)]">Layout density</div>
                      <div className="text-[11px] text-[var(--ink-muted)]">
                        Choose spacious calm or tighter information density
                      </div>
                    </div>
                    <div className="flex rounded-lg border border-[var(--hairline-strong)] bg-[#141311] p-0.5 font-mono-tech text-[10.5px]">
                      {(["comfortable", "compact"] as const).map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => onChangeUiPrefs({ ...uiPrefs, density: d })}
                          className={`rounded-md px-2.5 py-1 capitalize transition ${
                            uiPrefs.density === d
                              ? "bg-white/[0.1] text-[var(--ink-primary)]"
                              : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                          }`}
                        >
                          {d}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Pin Optional Tools to Main Sidebar */}
                  <div className="border-t border-[var(--hairline)] pt-3">
                    <div className="text-[12px] text-[var(--ink-secondary)]">
                      Pin tools to sidebar{" "}
                      <span className="text-[11px] text-[var(--ink-muted)]">
                        (unpinned tools stay tucked under More Tools &amp; ⌘K)
                      </span>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {OPTIONAL_TOOLS_META.map((tool) => {
                        const pinned = uiPrefs.pinnedTools.includes(tool.id);
                        return (
                          <button
                            key={tool.id}
                            type="button"
                            onClick={() => {
                              const next = pinned
                                ? uiPrefs.pinnedTools.filter((t) => t !== tool.id)
                                : [...uiPrefs.pinnedTools, tool.id];
                              onChangeUiPrefs({ ...uiPrefs, pinnedTools: next });
                            }}
                            className={`rounded-md border px-2.5 py-1 font-mono-tech text-[10.5px] transition ${
                              pinned
                                ? "border-[var(--accent-brass)] bg-[var(--accent-brass-soft)] text-[var(--ink-primary)]"
                                : "border-[var(--hairline)] bg-white/[0.02] text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                            }`}
                          >
                            {pinned ? "✓ " : "+ "}
                            {tool.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* Desktop-only Hotkeys & Markdown Auto-Export */}
                {isDesktop && (
                  <>
                {/* Interactive Dictation Trigger Binder (Hold + Double-Tap Hands-Free!) */}
                <div className="space-y-3 rounded-xl border border-[var(--hairline-strong)] bg-[#0D0C0B] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-mono-tech text-[10px] tracking-[0.12em] text-[#D99B52]">
                        DICTATION TRIGGER KEY
                      </div>
                      <p className="mt-1 text-[12px] text-[var(--ink-secondary)]">
                        {isSingleKeyHoldTrigger(prefDraft.dictationShortcut)
                          ? "Hold to continuously dictate · Double-tap to lock hands-free · Tap again (or ✓) to insert · Esc to cancel. (Requires macOS Accessibility.)"
                          : "Hold to dictate & release, or quick-tap for hands-free (tap again or ✓ to insert). Works globally without needing Accessibility!"}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() =>
                        setCapturingField(capturingField === "dictation" ? null : "dictation")
                      }
                      className={`flex flex-1 items-center justify-between rounded-lg border px-3.5 py-2.5 text-left transition ${
                        capturingField === "dictation"
                          ? "border-[#D99B52] bg-[#D99B52]/15 text-[#F5DFB8]"
                          : "border-[var(--hairline-strong)] bg-[#141311] text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
                      }`}
                    >
                      <span className="flex items-center gap-2 font-mono-tech text-[12.5px]">
                        <Keyboard className="h-3.5 w-3.5 text-[#D99B52]" />
                        {capturingField === "dictation"
                          ? "Press ANY key or modifier now… (Esc to cancel)"
                          : formatShortcutLabel(prefDraft.dictationShortcut)}
                      </span>
                      <span className="font-mono-tech text-[10px] text-[var(--ink-muted)]">
                        {capturingField === "dictation" ? "LISTENING" : "CLICK TO CHANGE"}
                      </span>
                    </button>
                  </div>

                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {DICTATION_TRIGGER_PRESETS.map((preset) => {
                      const active =
                        prefDraft.dictationShortcut.toLowerCase() === preset.value.toLowerCase();
                      return (
                        <button
                          key={preset.value}
                          type="button"
                          onClick={() =>
                            setPrefDraft({ ...prefDraft, dictationShortcut: preset.value })
                          }
                          className={`rounded-md border px-2.5 py-1 font-mono-tech text-[10.5px] transition ${
                            active
                              ? "border-[#D99B52] bg-[#D99B52]/15 text-[#F5DFB8]"
                              : "border-[var(--hairline)] bg-white/[0.02] text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)] hover:text-white"
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>

                  <p className="text-[11px] text-[var(--ink-muted)]">
                    Tip: With <span className="font-mono-tech text-[var(--ink-secondary)]">₹ / `</span>{" "}
                    bound, <span className="font-mono-tech">⌘ + `</span> (switch windows) and{" "}
                    <span className="font-mono-tech">⇧ / ⌥ + `</span> still pass through normally.
                  </p>
                </div>

                {/* Meeting Recording Shortcut Binder + Auto-Detect */}
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
                      MEETING RECORD HOTKEY
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        setCapturingField(capturingField === "record" ? null : "record")
                      }
                      className={`mt-1.5 flex w-full items-center justify-between rounded-md border px-3 py-2 font-mono-tech text-[12px] transition ${
                        capturingField === "record"
                          ? "border-[#D99B52] bg-[#D99B52]/15 text-[#F5DFB8]"
                          : "border-[var(--hairline-strong)] bg-[#0D0C0B] text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
                      }`}
                    >
                      <span>
                        {capturingField === "record"
                          ? "Press combo… (e.g. ⌘⇧R)"
                          : formatShortcutLabel(prefDraft.recordShortcut)}
                      </span>
                      <span className="text-[10px] text-[var(--ink-muted)]">CHANGE</span>
                    </button>
                  </div>

                  <div className="flex flex-col justify-end">
                    <div className="flex items-center justify-between rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-3 py-2 text-[12px] text-[var(--ink-body)]">
                      <span>Auto-record detected calls</span>
                      <SquashToggle
                        checked={prefDraft.autoRecordDetectedMeetings}
                        onChange={(checked) =>
                          setPrefDraft({
                            ...prefDraft,
                            autoRecordDetectedMeetings: checked,
                          })
                        }
                      />
                    </div>
                  </div>
                </div>

                <div>
                  <label className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
                    LIVE DAILY MARKDOWN FOLDER (OBSIDIAN / LOCAL AI)
                  </label>
                  <input
                    type="text"
                    value={prefDraft.autoExportMarkdownDir}
                    onChange={(e) =>
                      setPrefDraft({ ...prefDraft, autoExportMarkdownDir: e.target.value })
                    }
                    placeholder="/Users/yourname/Documents/Fennec"
                    className="mt-1.5 w-full rounded-md border border-[var(--hairline-strong)] bg-[#0D0C0B] px-3 py-1.5 font-mono-tech text-[12px] text-[var(--ink-primary)] outline-none"
                  />
                  <p className="mt-1.5 text-[11.5px] text-[var(--ink-muted)]">
                    When set on Desktop, finalized segments append live to YYYY-MM-DD.md.
                  </p>
                </div>

                {isDesktop && perms && (
                  <div className="space-y-2 border-t border-[var(--hairline)] pt-5">
                    <div className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
                      DESKTOP HARDWARE PERMISSIONS
                    </div>
                    <div className="divide-y divide-[var(--hairline)] font-mono-tech text-[11.5px]">
                      <div className="flex items-center justify-between py-2">
                        <span className="text-[var(--ink-secondary)]">Microphone (Me)</span>
                        <span className="text-[#79B487]">{perms.microphone.toUpperCase()}</span>
                      </div>
                      <div className="flex items-center justify-between py-2">
                        <span className="text-[var(--ink-secondary)]">System Audio (Others)</span>
                        <span className="text-[#79B487]">{perms.systemAudio.toUpperCase()}</span>
                      </div>
                      <div className="flex items-center justify-between gap-2 py-2">
                        <span className="text-[var(--ink-secondary)]">Accessibility / Input (Auto-Paste)</span>
                        {perms.accessibility === "granted" ? (
                          <span className="text-[#79B487]">GRANTED</span>
                        ) : (
                          <button
                            type="button"
                            onClick={async () => {
                              await desktopBridge.requestAccessibilityPermission().catch(() => {});
                              setTimeout(() => {
                                desktopBridge.checkPermissions().then(setPerms).catch(() => {});
                              }, 1200);
                            }}
                            className="btn-tactile rounded-md bg-[var(--accent-brass)] px-2.5 py-1 text-[10.5px] font-semibold text-[#0D0C0B] hover:brightness-110"
                          >
                            GRANT ACCESS
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex h-[52px] shrink-0 items-center justify-end gap-4 border-t border-[var(--hairline)] bg-[#100F0E] px-6">
          <button
            type="button"
            onClick={onClose}
            className="text-[12.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSaveAll}
            className="rounded-md bg-[var(--ink-primary)] px-4 py-1.5 text-[12.5px] font-medium text-[#0D0C0B] transition hover:opacity-90"
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
