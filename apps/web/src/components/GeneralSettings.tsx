import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { UserPreferences } from "@voicelog/core";
import { ACCENT_THEMES, type AccentThemeId, type UiCustomizationPrefs } from "../adapters/uiPrefsStore";
import { APP_VERSION, type AppUpdate } from "../adapters/useAppUpdate";
import { formatShortcutLabel } from "../utils/shortcuts";
import type { ActiveNavTab } from "./SidebarRail";
import { SquashToggle } from "./CraftMotion";

const VOICE_KEYS = ["Fn", "RightOption", "RightCommand", "Alt+Space"];

const MORE: Array<{ id: ActiveNavTab; label: string }> = [
  { id: "dictionary", label: "Names and terms" },
  { id: "snippets", label: "Voice shortcuts" },
  { id: "style", label: "Writing tone per app" },
  { id: "transform", label: "Rewrite text" },
  { id: "dictations", label: "Typed by voice" },
  { id: "insights", label: "Usage" },
];

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 py-3.5">
      <div className="min-w-0">
        <div className="text-[14px] text-[var(--ink-primary)]">{label}</div>
        {hint && <div className="mt-0.5 text-[12.5px] leading-snug text-[var(--ink-muted)]">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function Choice<T extends string>(p: { label: string; value: T; options: Array<[T, string]>; onChange: (v: T) => void }) {
  return (
    <select
      aria-label={p.label}
      value={p.value}
      onChange={(e) => p.onChange(e.target.value as T)}
      className="max-w-[230px] rounded-lg border border-[var(--hairline-strong)] bg-[#1B1A18] px-3 py-2 text-[13.5px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-secondary)]"
    >
      {p.options.map(([value, text]) => (
        <option key={value} value={value}>
          {text}
        </option>
      ))}
    </select>
  );
}

/** The settings people actually change. Every change is saved at once. */
export function GeneralSettings(p: {
  isDesktop: boolean;
  isMac: boolean;
  preferences: UserPreferences;
  uiPrefs: UiCustomizationPrefs;
  canType: boolean;
  capturing: "dictation" | "record" | null;
  onCapture: (field: "dictation" | "record" | null) => void;
  onChange: (patch: Partial<UserPreferences>) => void;
  onChangeUiPrefs: (next: UiCustomizationPrefs) => void;
  onAllowTyping: () => void;
  onOpenPage: (tab: ActiveNavTab) => void;
  update: AppUpdate;
  /** Talking instead of typing in other apps. Null on the web. */
  voiceTypingOn: boolean | null;
  onSwitchVoiceTyping: (on: boolean) => void;
  onRerunSetupGuide?: () => void;
}) {
  const [updateNote, setUpdateNote] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const { preferences: prefs } = p;
  const voiceKeys = (p.isMac ? VOICE_KEYS : VOICE_KEYS.slice(3)).concat(
    VOICE_KEYS.includes(prefs.dictationShortcut) ? [] : [prefs.dictationShortcut]
  );

  return (
    <div className="divide-y divide-[var(--hairline)]">
      {p.voiceTypingOn !== null && (
        <Row label="Voice typing in any app" hint={
            p.isDesktop
              ? "Off means the voice typing key does nothing."
              : "A small button above your keyboard. Tap it to talk, or hold it while you talk. Drag it to move it."
          }
        >
          <SquashToggle checked={p.voiceTypingOn} onChange={p.onSwitchVoiceTyping} />
        </Row>
      )}
      {p.isDesktop && (
        <>
          <Row label="Voice typing key" hint="Hold it and talk. Double-tap to keep going hands-free.">
            <Choice
              label="Voice typing key"
              value={p.capturing === "dictation" ? "other" : prefs.dictationShortcut}
              options={[
                ...voiceKeys.map((k): [string, string] => [k, formatShortcutLabel(k, true)]),
                ["other", p.capturing === "dictation" ? "Press a key…" : "Another key…"],
              ]}
              onChange={(v) => (v === "other" ? p.onCapture("dictation") : p.onChange({ dictationShortcut: v }))}
            />
          </Row>
          {p.isMac && (
            <Row label="Type for me" hint={p.canType ? "Text appears where your cursor is." : "Until this is allowed, text is only copied."}>
              {p.canType ? (
                <span className="text-[13.5px] text-[#79B487]">On</span>
              ) : (
                <button
                  type="button"
                  onClick={p.onAllowTyping}
                  className="rounded-full bg-[var(--accent-brass)] px-4 py-2 text-[13px] font-semibold text-[#0D0C0B]"
                >
                  Allow
                </button>
              )}
            </Row>
          )}
        </>
      )}
      <Row label="Write Hindi and Telugu in">
        <Choice
          label="Write Hindi and Telugu in"
          value={prefs.scriptMode}
          options={[
            ["romanized", "English letters"],
            ["native", "Their own script"],
            ["translate_en", "English translation"],
          ]}
          onChange={(scriptMode) => p.onChange({ scriptMode })}
        />
      </Row>
      <Row label="Meeting transcript">
        <Choice
          label="Meeting transcript"
          value={prefs.meetingTranscriptionMode}
          options={[
            ["diarized", "With speaker names"],
            ["live_stream", "Live, without speaker names"],
          ]}
          onChange={(meetingTranscriptionMode) => p.onChange({ meetingTranscriptionMode })}
        />
      </Row>
      <Row label="Meeting summary">
        <Choice
          label="Meeting summary"
          value={prefs.summaryStyle}
          options={[
            ["auto", "Automatic"],
            ["deep", "Always full notes"],
            ["quick", "Always short"],
          ]}
          onChange={(summaryStyle) => p.onChange({ summaryStyle })}
        />
      </Row>
      {p.isDesktop && (
        <>
          <Row label="Record calls automatically" hint="Starts when a Meet, Zoom, WhatsApp or Discord call begins.">
            <SquashToggle
              checked={prefs.autoRecordDetectedMeetings}
              onChange={(autoRecordDetectedMeetings) => p.onChange({ autoRecordDetectedMeetings })}
            />
          </Row>
          <Row label="Start or stop recording">
            <button
              type="button"
              onClick={() => p.onCapture(p.capturing === "record" ? null : "record")}
              className="rounded-lg border border-[var(--hairline-strong)] px-3 py-2 text-[13.5px] text-[var(--ink-primary)] hover:bg-white/[0.05]"
            >
              {p.capturing === "record" ? "Press keys…" : formatShortcutLabel(prefs.recordShortcut, true)}
            </button>
          </Row>
        </>
      )}
      <Row label="Accent color">
        <div className="flex gap-2.5">
          {(Object.keys(ACCENT_THEMES) as AccentThemeId[]).map((id) => (
            <button
              key={id}
              type="button"
              aria-label={ACCENT_THEMES[id].label}
              aria-pressed={p.uiPrefs.accentTheme === id}
              onClick={() => p.onChangeUiPrefs({ ...p.uiPrefs, accentTheme: id })}
              style={{ backgroundColor: ACCENT_THEMES[id].hex }}
              className={`h-6 w-6 rounded-full transition ${
                p.uiPrefs.accentTheme === id ? "ring-2 ring-[var(--ink-primary)] ring-offset-2 ring-offset-[#141311]" : "opacity-60 hover:opacity-100"
              }`}
            />
          ))}
        </div>
      </Row>
      {p.isDesktop && (
        <div className="py-3.5">
          <label htmlFor="notes-folder" className="text-[14px] text-[var(--ink-primary)]">
            Also save transcripts to a folder
          </label>
          <input
            id="notes-folder"
            type="text"
            defaultValue={prefs.autoExportMarkdownDir}
            onBlur={(e) => p.onChange({ autoExportMarkdownDir: e.target.value.trim() })}
            placeholder="Folder path, for example your Obsidian vault"
            className="mt-2 w-full rounded-lg border border-[var(--hairline-strong)] bg-[#1B1A18] px-3 py-2 text-[13.5px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none focus:border-[var(--ink-secondary)]"
          />
        </div>
      )}
      <Row label={`Version ${APP_VERSION}`} hint={updateNote ?? "Fennec updates itself."}>
        <button
          type="button"
          disabled={checking || p.update.installing}
          onClick={async () => {
            if (p.update.ready) return void p.update.install();
            setChecking(true);
            setUpdateNote(await p.update.check());
            setChecking(false);
          }}
          className="rounded-lg border border-[var(--hairline-strong)] px-3 py-2 text-[13.5px] text-[var(--ink-primary)] hover:bg-white/[0.05] disabled:opacity-50"
        >
          {p.update.installing ? "Updating…" : p.update.ready ? "Update now" : checking ? "Checking…" : "Check now"}
        </button>
      </Row>
      <div className="pt-3">
        {MORE.map((m) => (
          <button
            key={m.id}
            type="button"
            onClick={() => p.onOpenPage(m.id)}
            className="-mx-2 flex w-[calc(100%+1rem)] items-center justify-between rounded-lg px-2 py-2.5 text-left text-[14px] text-[var(--ink-primary)] hover:bg-white/[0.04]"
          >
            {m.label}
            <ChevronRight className="h-4 w-4 text-[var(--ink-muted)]" />
          </button>
        ))}
        {p.onRerunSetupGuide && (
          <button
            type="button"
            onClick={p.onRerunSetupGuide}
            className="-mx-2 flex w-[calc(100%+1rem)] items-center justify-between rounded-lg px-2 py-2.5 text-left text-[14px] text-[var(--ink-primary)] hover:bg-white/[0.04]"
          >
            Setup guide
            <ChevronRight className="h-4 w-4 text-[var(--ink-muted)]" />
          </button>
        )}
      </div>
    </div>
  );
}
