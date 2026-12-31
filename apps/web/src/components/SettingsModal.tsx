import { useEffect, useRef, useState } from "react";
import { Check, ClipboardPaste, ExternalLink, Plus, X } from "lucide-react";
import {
  extractGeminiApiKeys,
  testGeminiConnection,
  testGroqConnection,
  type LocalProviderKeys,
  type MeetingTranscriptionMode,
  type TranscriptionProviderId,
  type UserPreferences,
} from "@voicelog/core";
import { desktopBridge, type DesktopPermissionsStatus } from "../adapters/desktopBridge";
import {
  type UiCustomizationPrefs,
} from "../adapters/uiPrefsStore";
import {
  captureShortcutFromKeyEvent,
} from "../utils/shortcuts";
import { AccountSettings, type AccountSettingsProps } from "./AccountSettings";
import type { AppUpdate } from "../adapters/useAppUpdate";
import { GeneralSettings } from "./GeneralSettings";
import type { ActiveNavTab } from "./SidebarRail";

export type SettingsTabId = "providers" | "firebase" | "desktop";

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTabId;
  onClose: () => void;
  isDesktop: boolean;
  keys: LocalProviderKeys;
  preferences: UserPreferences;
  account: AccountSettingsProps;
  update: AppUpdate;
  voiceTypingOn: boolean | null;
  onSwitchVoiceTyping: (on: boolean) => void;
  uiPrefs: UiCustomizationPrefs;
  onSaveKeys: (keys: LocalProviderKeys) => void;
  onSavePreferences: (prefs: UserPreferences) => void;
  onChangeUiPrefs: (next: UiCustomizationPrefs) => void;
  onOpenPage: (tab: ActiveNavTab) => void;
  onRerunSetupGuide?: () => void;
}

export function SettingsModal({
  open,
  initialTab = "providers",
  onClose,
  isDesktop,
  keys,
  preferences,
  account,
  update,
  voiceTypingOn,
  onSwitchVoiceTyping,
  uiPrefs,
  onSaveKeys,
  onSavePreferences,
  onChangeUiPrefs,
  onOpenPage,
  onRerunSetupGuide,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTabId>(initialTab);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState<LocalProviderKeys>(keys);
  const [prefDraft, setPrefDraft] = useState<UserPreferences>(preferences);
  const [vocabText, setVocabText] = useState(preferences.customVocabulary.join(", "));
  const [geminiTest, setGeminiTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [groqTest, setGroqTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [testing, setTesting] = useState<"gemini" | "groq" | null>(null);
  const [showAddKeyBox, setShowAddKeyBox] = useState(false);
  const [addKeyInput, setAddKeyInput] = useState("");

  const [perms, setPerms] = useState<DesktopPermissionsStatus | null>(null);
  const [capturingField, setCapturingField] = useState<"dictation" | "record" | null>(null);
  const applyRef = useRef<((patch: Partial<UserPreferences>) => void) | null>(null);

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
        applyRef.current?.(capturingField === "dictation" ? { dictationShortcut: bound } : { recordShortcut: bound });
        setCapturingField(null);
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (isDesktop) desktopBridge.setHotkeyCapturePaused(false).catch(() => {});
    };
  }, [capturingField, isDesktop]);

  useEffect(() => {
    if (!open || !isDesktop || perms?.accessibility === "granted") return;
    const timer = window.setInterval(() => desktopBridge.checkPermissions().then(setPerms).catch(() => {}), 1500);
    return () => window.clearInterval(timer);
  }, [open, isDesktop, perms?.accessibility]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Reset drafts ONLY when the modal transitions to open (never wipe user's tab or edits on parent re-render!)
  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setKeyDraft(keys);
    setPrefDraft(preferences);
    setVocabText(preferences.customVocabulary.join(", "));
    setGeminiTest(null);
    setGroqTest(null);
    setPasteNotice(null);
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

  /** General settings apply at once, without the Save button. */
  const applyPreferences = (patch: Partial<UserPreferences>) => {
    const next = { ...prefDraft, ...patch };
    setPrefDraft(next);
    onSavePreferences(next);
    if (isDesktop && (patch.dictationShortcut || patch.recordShortcut)) {
      desktopBridge.updateShortcuts(next.recordShortcut, next.dictationShortcut).catch(() => {});
    }
  };
  applyRef.current = applyPreferences;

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
              Settings
            </h2>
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
              { id: "desktop", label: "General" },
              { id: "firebase", label: "Account" },
              { id: "providers", label: "Keys" },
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

                {/* Progressive Disclosure: All Power-User Model, Chunk & Toggle Controls */}
                <details className="rounded-xl border border-[var(--hairline)] bg-white/[0.015] px-4 py-3">
                  <summary className="cursor-pointer font-mono-tech text-[10.5px] tracking-[0.1em] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]">
                    Advanced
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
                          {![15, 20, 30, 60, 120].includes(prefDraft.chunkDurationSec) && (
                            <option value={prefDraft.chunkDurationSec}>{prefDraft.chunkDurationSec}s (current)</option>
                          )}
                          <option value={20}>20s (fast + balanced)</option>
                          <option value={30}>30s (best speaker labels · recommended)</option>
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

            {tab === "firebase" && <AccountSettings {...account} />}

            {tab === "desktop" && (
              <GeneralSettings
                isDesktop={isDesktop}
                isMac={perms?.platform === "macos"}
                preferences={prefDraft}
                uiPrefs={uiPrefs}
                canType={perms?.accessibility === "granted"}
                capturing={capturingField}
                onCapture={setCapturingField}
                onChange={applyPreferences}
                onChangeUiPrefs={onChangeUiPrefs}
                onAllowTyping={() => {
                  desktopBridge.requestAccessibilityPermission().catch(() => {});
                }}
                onOpenPage={(page) => {
                  onClose();
                  onOpenPage(page);
                }}
                update={update}
                voiceTypingOn={voiceTypingOn}
                onSwitchVoiceTyping={onSwitchVoiceTyping}
                onRerunSetupGuide={onRerunSetupGuide}
              />
            )}
          </div>
        </div>

        {/* Keys and advanced options are drafts until saved */}
        {tab === "providers" && (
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
        )}
      </div>
    </div>
  );
}
