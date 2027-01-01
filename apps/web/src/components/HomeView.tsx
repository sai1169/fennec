import { memo, useMemo } from "react";
import { ArrowRight, Loader2, Mic, X } from "lucide-react";
import type { RecordingSession, UserPreferences } from "@voicelog/core";
import type { MobileMicRoutingMode } from "../adapters/mobileBridge";
import { SquashToggle } from "./CraftMotion";
import { formatShortcutLabel } from "../utils/shortcuts";

interface HomeViewProps {
  isDesktop: boolean;
  isMobileNative: boolean;
  /** False until saved meetings have been read from this device. */
  isDataReady: boolean;
  isRecording: boolean;
  isPaused: boolean;
  isStarting: boolean;
  isDictating: boolean;
  preferences: UserPreferences;
  sessions: RecordingSession[];
  hasApiKeys: boolean;
  detectedMeetingApp: string | null;
  macNeedsAccessibility: boolean;
  mobileMicMode: MobileMicRoutingMode;
  mobileSpeakerphoneOn: boolean;
  /** Shown on phones. Computers have the button in the sidebar. */
  updateReady: string | null;
  onUpdate: () => void;
  onRequestAccessibility: () => void;
  onQuickPasteKey: () => void;
  onOpenSettings: () => void;
  onChangeMobileMicMode: (mode: MobileMicRoutingMode) => void;
  onToggleSpeakerphone: () => void;
  onStartMeeting: (title?: string) => void;
  onStartSolo: () => void;
  onStartCallRecording: (title?: string) => void;
  onToggleDictation: () => void;
  /** Talking instead of typing in other apps. Null where there is no such thing, as on the web. */
  voiceTypingOn: boolean | null;
  onSwitchVoiceTyping: (on: boolean) => void;
  onDismissDetectedMeeting: () => void;
  onOpenSession: (sessionId: string) => void;
}

function greeting(): string {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

function whenLabel(epochMs: number): string {
  const d = new Date(epochMs);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const startOfToday = new Date().setHours(0, 0, 0, 0);
  if (epochMs >= startOfToday) return time;
  if (epochMs >= startOfToday - 86_400_000) return "Yesterday";
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function Key({ children }: { children: string }) {
  return (
    <kbd className="mx-0.5 inline-block rounded-md border border-[var(--hairline-strong)] bg-white/[0.06] px-1.5 py-px font-sans text-[12px] font-medium text-[var(--ink-primary)]">
      {children}
    </kbd>
  );
}

/** One thing that needs the user's attention, with one button that solves it. */
function Prompt({ text, action, onAction, onDismiss }: { text: string; action: string; onAction: () => void; onDismiss?: () => void }) {
  return (
    <div className="mb-8 flex items-center gap-3 rounded-2xl bg-[var(--accent-brass-soft)] py-3 pr-3 pl-5">
      <p className="flex-1 text-[14px] text-[var(--ink-primary)]">{text}</p>
      <button
        type="button"
        onClick={onAction}
        className="shrink-0 rounded-full bg-[var(--accent-brass)] px-4 py-2 text-[13px] font-semibold text-[#0D0C0B] hover:brightness-110"
      >
        {action}
      </button>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="shrink-0 rounded-full p-1.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}

/** Start a recording, see how voice typing works, reopen a recent meeting. Nothing else. */
export const HomeView = memo(function HomeView(p: HomeViewProps) {
  const recent = useMemo(() => p.sessions.filter((s) => s.mode !== "dictation").slice(0, 5), [p.sessions]);
  const busy = p.isRecording || p.isPaused || p.isStarting;
  const recordingCall = p.isMobileNative && p.mobileMicMode === "call_speaker";

  return (
    <div className="h-full overflow-y-auto px-6 pt-10 pb-32 sm:px-10 md:pt-[12vh] md:pb-16">
      <div className="mx-auto max-w-[560px]">
        {!p.hasApiKeys ? (
          <Prompt text="Add a free Gemini key to turn speech into text." action="Paste key" onAction={p.onQuickPasteKey} />
        ) : p.macNeedsAccessibility ? (
          <Prompt
            text="Let Fennec type for you. macOS asks for this once."
            action="Allow"
            onAction={p.onRequestAccessibility}
          />
        ) : p.detectedMeetingApp && !busy ? (
          <Prompt
            text={`You're on a ${p.detectedMeetingApp} call.`}
            action="Record it"
            onAction={() =>
              p.isMobileNative
                ? p.onStartCallRecording(p.detectedMeetingApp ?? undefined)
                : p.onStartMeeting(`${p.detectedMeetingApp} call`)
            }
            onDismiss={p.onDismissDetectedMeeting}
          />
        ) : p.updateReady && !busy ? (
          <Prompt text="A new version of Fennec is ready." action="Update" onAction={p.onUpdate} />
        ) : null}

        <h1 className="font-editorial text-[34px] leading-tight tracking-[-0.02em] text-[var(--ink-primary)] sm:text-[40px]">
          {greeting()}
        </h1>

        <button
          type="button"
          disabled={busy}
          onClick={() => (recordingCall ? p.onStartCallRecording() : p.onStartMeeting())}
          className="mt-8 flex h-14 w-full items-center justify-center gap-3 rounded-full bg-[#F5F2EC] text-[16px] font-semibold text-[#12110F] transition hover:bg-white active:scale-[0.99] disabled:opacity-60"
        >
          {p.isStarting ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <span className="h-3 w-3 rounded-full bg-[var(--accent-record)]" />
          )}
          {p.isStarting ? "Starting…" : p.isRecording ? "Recording" : p.isPaused ? "Paused" : recordingCall ? "Record call" : "Record meeting"}
        </button>

        <div className="mt-3 flex min-h-[20px] items-center justify-center text-[13px] text-[var(--ink-muted)]">
          {p.isMobileNative ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => p.onChangeMobileMicMode(recordingCall ? "auto_bluetooth_and_room" : "call_speaker")}
              className="underline-offset-4 hover:underline"
            >
              {recordingCall ? "Record people in the room instead" : "Record a phone call instead"}
            </button>
          ) : (
            <span>
              {p.isDesktop ? "Records you and everyone on the call. " : ""}
              <button
                type="button"
                disabled={busy}
                onClick={p.onStartSolo}
                className="underline underline-offset-4 decoration-white/20 hover:text-[var(--ink-primary)]"
              >
                {p.isDesktop ? "Only my microphone" : "Personal note"}
              </button>
            </span>
          )}
        </div>
        {recordingCall && (
          <button
            type="button"
            onClick={p.onToggleSpeakerphone}
            className="mt-4 w-full rounded-2xl bg-white/[0.04] px-5 py-3 text-left text-[13px] text-[var(--ink-secondary)]"
          >
            {p.mobileSpeakerphoneOn
              ? "Speakerphone is on, so both sides are heard."
              : "Turn on speakerphone, so both sides are heard."}
          </button>
        )}

        {p.voiceTypingOn !== null && (
          <div className="mt-10 flex items-center justify-between gap-4 pr-4 pl-5">
            <span className="text-[14px] text-[var(--ink-primary)]">Voice typing in any app</span>
            <SquashToggle checked={p.voiceTypingOn} onChange={p.onSwitchVoiceTyping} ariaLabel="Voice typing in any app" />
          </div>
        )}
        <button
          type="button"
          disabled={p.isDesktop && p.voiceTypingOn === false}
          onClick={p.onToggleDictation}
          className={`${p.voiceTypingOn === null ? "mt-10" : "mt-3"} flex w-full items-center gap-4 rounded-2xl bg-white/[0.035] px-5 py-4 text-left transition enabled:hover:bg-white/[0.06]`}
        >
          <Mic className={`h-5 w-5 shrink-0 ${p.isDictating ? "text-[var(--accent-record)]" : "text-[var(--ink-secondary)]"}`} />
          <span className="text-[14px] leading-relaxed text-[var(--ink-secondary)]">
            {p.isDictating ? (
              "Listening. Click to finish."
            ) : p.isDesktop && p.voiceTypingOn === false ? (
              "Voice typing is off."
            ) : p.isDesktop ? (
              <>
                Hold <Key>{formatShortcutLabel(p.preferences.dictationShortcut, true)}</Key> and talk to type in any app.
                Double-tap to keep going hands-free.
              </>
            ) : p.voiceTypingOn ? (
              "In any app, tap the microphone above your keyboard and talk. Or tap here."
            ) : (
              "Tap to talk. The text is copied for you to paste."
            )}
          </span>
        </button>

        {recent.length > 0 && (
          <section className="mt-12">
            <h2 className="text-[13px] text-[var(--ink-muted)]">Recent</h2>
            <ul className="mt-2">
              {recent.map((s) => (
                <li key={s.id}>
                  <button
                    type="button"
                    onClick={() => p.onOpenSession(s.id)}
                    className="group flex w-full items-center gap-4 border-b border-[var(--hairline)] py-3.5 text-left last:border-0"
                  >
                    <span className="min-w-0 flex-1 truncate text-[15px] text-[var(--ink-primary)]">{s.title}</span>
                    <span className="shrink-0 text-[13px] text-[var(--ink-muted)]">{whenLabel(s.startedAt)}</span>
                    <ArrowRight className="hidden h-4 w-4 shrink-0 text-[var(--ink-muted)] opacity-0 transition group-hover:opacity-100 md:block" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {p.isDataReady && recent.length === 0 && (
          <p className="mt-12 text-center text-[14px] text-[var(--ink-muted)]">Your meetings will appear here.</p>
        )}
      </div>
    </div>
  );
});
