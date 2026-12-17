import { memo, useMemo, useState } from "react";
import {
  ArrowRight,
  Bluetooth,
  ClipboardPaste,
  Cloud,
  Headphones,
  HelpCircle,
  Loader2,
  Mic,
  Pause,
  PhoneCall,
  Play,
  Radio,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Volume2,
} from "lucide-react";
import {
  type DailyUsageSnapshot,
  type DictationProfile,
  type MeetingTranscriptionMode,
  type RecordingSession,
  type TranscriptSegment,
  type UserPreferences,
} from "@voicelog/core";
import type { MobileAudioDeviceStatus, MobileMicRoutingMode } from "../adapters/mobileBridge";
import { formatShortcutLabel } from "../utils/shortcuts";
import { SquashToggle, useMagnetic, useVelocityTilt } from "./CraftMotion";

export interface HomeQueueProgress {
  totalRemaining: number;
  completedInBatch: number;
  totalInBatch: number;
  etaSec: number;
  stageText: string;
}

interface HomeViewProps {
  isDesktop: boolean;
  isMobileNative: boolean;
  isRecording: boolean;
  isPaused?: boolean;
  isDictating: boolean;
  preferences: UserPreferences;
  usage: DailyUsageSnapshot;
  sessions: RecordingSession[];
  segments: TranscriptSegment[];
  pendingChunks: number;
  queueProgress?: HomeQueueProgress | null;
  detectedMeetingApp: string | null;
  mobileAudioStatus: MobileAudioDeviceStatus | null;
  mobileMicMode: MobileMicRoutingMode;
  mobileSpeakerphoneOn?: boolean;
  hasApiKeys: boolean;
  geminiKeyCount: number;
  firebaseConfigured?: boolean;
  cloudUserEmail: string | null;
  cloudSyncing?: boolean;
  cloudSyncError?: string | null;
  macNeedsAccessibility?: boolean;
  shortcutWarning?: string | null;
  onRequestAccessibility?: () => void;
  onQuickPasteKey: () => void;
  onOpenCloudSync: () => void;
  onQuickGoogleSignIn?: () => Promise<void>;
  onSyncCloudNow?: () => void;
  onOpenInsights: () => void;
  onOpenCommandPalette: () => void;
  onChangeMobileMicMode: (mode: MobileMicRoutingMode) => void;
  onToggleSpeakerphone?: () => void;
  onStartMeeting: (titleOverride?: string) => void;
  onPauseResume?: () => void;
  onStartCallRecording?: (callTitle?: string) => void;
  onStartLifelog: () => void;
  onToggleDictation: () => void;
  onToggleAutoRecordMeetings: (val: boolean) => void;
  onChangeDictationProfile: (profile: DictationProfile) => void;
  onChangeMeetingTranscriptionMode?: (mode: MeetingTranscriptionMode) => void;
  onDismissDetectedMeeting: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenDictations: () => void;
  onOpenAsk: () => void;
  onOpenSettings: (tab?: "providers" | "firebase" | "desktop") => void;
}

function greeting(): string {
  const h = new Date().getHours();
  if (h < 12) return "Good morning.";
  if (h < 17) return "Good afternoon.";
  return "Good evening.";
}

function prettyShortcut(shortcut: string): string {
  return formatShortcutLabel(shortcut, false);
}

function formatEta(sec: number): string {
  if (sec <= 10) return "a few seconds";
  if (sec < 60) return `~${Math.ceil(sec / 5) * 5}s`;
  const mins = Math.max(1, Math.round(sec / 60));
  return `~${mins} min`;
}

/**
 * Simple, meeting-first Home screen.
 * Meetings & Calls take center stage; Voice Typing (dictation) sits quietly as a compact helper bar.
 * Every control uses clear plain English so a first-time user understands it immediately.
 */
export const HomeView = memo(function HomeView({
  isDesktop,
  isMobileNative,
  isRecording,
  isPaused = false,
  isDictating,
  preferences,
  sessions,
  segments,
  pendingChunks,
  queueProgress = null,
  detectedMeetingApp,
  mobileAudioStatus,
  mobileMicMode,
  mobileSpeakerphoneOn = false,
  hasApiKeys,
  firebaseConfigured = false,
  cloudUserEmail,
  cloudSyncing = false,
  cloudSyncError = null,
  macNeedsAccessibility = false,
  shortcutWarning = null,
  onRequestAccessibility,
  onQuickPasteKey,
  onOpenCloudSync,
  onQuickGoogleSignIn,
  onSyncCloudNow,
  onOpenCommandPalette,
  onChangeMobileMicMode,
  onToggleSpeakerphone,
  onStartMeeting,
  onPauseResume,
  onStartCallRecording,
  onToggleDictation,
  onToggleAutoRecordMeetings,
  onChangeMeetingTranscriptionMode,
  onDismissDetectedMeeting,
  onOpenSession,
  onOpenSettings,
}: HomeViewProps) {
  const recentMeetings = useMemo(
    () => sessions.filter((s) => s.mode !== "dictation").slice(0, 6),
    [sessions]
  );
  const segmentCountsBySession = useMemo(() => {
    const counts = new Map<string, number>();
    for (const seg of segments) {
      counts.set(seg.sessionId, (counts.get(seg.sessionId) ?? 0) + 1);
    }
    return counts;
  }, [segments]);
  const [showHowItWorks, setShowHowItWorks] = useState(recentMeetings.length < 2);
  const heroTilt = useVelocityTilt<HTMLDivElement>(1.2);
  const startMagnetic = useMagnetic<HTMLButtonElement>(0.15, 3.5);
  const modKey =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)
      ? "⌘"
      : "Ctrl+";

  const pct =
    queueProgress && queueProgress.totalInBatch > 0
      ? Math.min(
          98,
          Math.max(
            6,
            Math.round((queueProgress.completedInBatch / queueProgress.totalInBatch) * 100)
          )
        )
      : 15;

  return (
    <div className="h-full overflow-y-auto px-5 pt-7 pb-32 sm:px-10 sm:pt-9">
      <div className="mx-auto max-w-[780px]">
        {/* Quiet Greeting Header */}
        <div className="animate-stagger-1 flex items-center justify-between gap-3">
          <div>
            <h1 className="font-editorial text-[30px] font-normal leading-tight tracking-[-0.02em] text-[var(--ink-primary)] sm:text-[36px]">
              {greeting()}
            </h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
              <span
                className={`h-2 w-2 rounded-full ${
                  isRecording
                    ? "animate-rec-led bg-[var(--accent-record)]"
                    : isPaused
                      ? "bg-[var(--accent-brass)]"
                      : pendingChunks > 0
                        ? "bg-[var(--accent-brass)]"
                        : hasApiKeys
                          ? "bg-[#79B487]"
                          : "bg-[var(--accent-brass)]"
                }`}
              />
              <span>
                {isRecording
                  ? "Recording live now"
                  : isPaused
                    ? "Meeting paused"
                    : pendingChunks > 0
                      ? `Writing text for ${pendingChunks} saved ${pendingChunks === 1 ? "part" : "parts"}`
                      : hasApiKeys
                        ? "Ready to record"
                        : "Add a free API key to start"}
              </span>

              <span aria-hidden="true" className="text-[var(--ink-muted)]">
                ·
              </span>

              {cloudUserEmail ? (
                <button
                  type="button"
                  onClick={() =>
                    onSyncCloudNow && !cloudSyncing ? onSyncCloudNow() : onOpenCloudSync()
                  }
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] transition ${
                    cloudSyncError
                      ? "border-[var(--accent-record)]/45 text-[var(--accent-record)] hover:bg-white/[0.04]"
                      : "border-[#79B487]/35 bg-[#79B487]/10 text-[#79B487] hover:bg-[#79B487]/20"
                  }`}
                  title={cloudSyncError || `Synced with ${cloudUserEmail} — tap to sync now`}
                >
                  {cloudSyncing ? (
                    <RefreshCw className="h-2.5 w-2.5 animate-spin" />
                  ) : (
                    <Cloud className="h-2.5 w-2.5" />
                  )}
                  <span className="max-w-[165px] truncate">
                    {cloudSyncing
                      ? "Syncing…"
                      : cloudSyncError
                        ? "Sync paused — tap to retry"
                        : "Synced"}
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onOpenCloudSync}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] transition ${
                    firebaseConfigured
                      ? "border-[var(--accent-brass)]/50 bg-[var(--accent-brass-soft)] text-[var(--accent-brass)] hover:brightness-110"
                      : "border-[var(--hairline-strong)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  <Cloud className="h-2.5 w-2.5" />
                  <span>{firebaseConfigured ? "Sign in to sync" : "This device only"}</span>
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowHowItWorks((v) => !v)}
              className="flex items-center gap-1.5 rounded-lg border border-[var(--hairline)] px-2.5 py-1.5 text-[12px] text-[var(--ink-secondary)] transition hover:border-[var(--hairline-strong)] hover:text-[var(--ink-primary)]"
              title="See how Fennec works"
            >
              <HelpCircle className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">How it works</span>
            </button>
            {isDesktop && (
              <button
                type="button"
                onClick={onOpenCommandPalette}
                className="flex items-center gap-2 rounded-lg border border-[var(--hairline-strong)] bg-white/[0.02] px-3 py-1.5 text-[12px] text-[var(--ink-secondary)] transition hover:bg-white/[0.06] hover:text-[var(--ink-primary)]"
                title={`Search meetings & tools (${modKey}K)`}
              >
                <Search className="h-3.5 w-3.5 opacity-70" />
                <span className="hidden sm:inline">Search</span>
                <kbd className="font-mono-tech text-[10px] text-[var(--ink-muted)]">{modKey}K</kbd>
              </button>
            )}
            <button
              type="button"
              onClick={() => onOpenSettings("providers")}
              className="hidden items-center gap-1.5 rounded-lg border border-[var(--hairline)] px-2.5 py-1.5 text-[12px] text-[var(--ink-secondary)] transition hover:border-[var(--hairline-strong)] hover:text-[var(--ink-primary)] md:flex"
              title={`Settings (${modKey},)`}
            >
              <Settings className="h-3.5 w-3.5" />
              <span>Settings</span>
            </button>
          </div>
        </div>

        {/* Friendly 3-step How It Works explainer for new users */}
        {showHowItWorks && (
          <div className="mt-5 rounded-xl border border-[var(--hairline-strong)] bg-white/[0.025] p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[12.5px] font-medium text-[var(--ink-primary)]">
                How Fennec works
              </div>
              <button
                type="button"
                onClick={() => setShowHowItWorks(false)}
                className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                Hide
              </button>
            </div>
            <div className="mt-3 grid grid-cols-1 gap-3 text-[12px] text-[var(--ink-secondary)] sm:grid-cols-3">
              <div className="rounded-lg bg-black/25 p-3">
                <div className="font-medium text-[var(--ink-primary)]">1. Hit Start &amp; talk</div>
                <p className="mt-1 leading-relaxed text-[var(--ink-secondary)]">
                  Record laptop calls, in-person rooms, or Phone / WhatsApp / Discord / Meet calls. Works even offline or with screen locked.
                </p>
              </div>
              <div className="rounded-lg bg-black/25 p-3">
                <div className="font-medium text-[var(--ink-primary)]">2. Watch it write</div>
                <p className="mt-1 leading-relaxed text-[var(--ink-secondary)]">
                  Fennec writes down who said what in English, Hindi, or Telugu and creates a short summary when you stop.
                </p>
              </div>
              <div className="rounded-lg bg-black/25 p-3">
                <div className="font-medium text-[var(--ink-primary)]">3. Synced everywhere</div>
                <p className="mt-1 leading-relaxed text-[var(--ink-secondary)]">
                  Sign in with Google once and both your notes and audio recordings appear on your phone and laptop.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* First-Run Setup Banner */}
        {!hasApiKeys && (
          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--accent-brass)]/40 bg-[var(--accent-brass-soft)] px-4 py-3">
            <div>
              <div className="text-[13px] font-medium text-[var(--ink-primary)]">
                Step 1: Add a free transcription key
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--ink-secondary)]">
                Fennec is 100% free — paste your free Google Gemini key to turn speech into text.
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onQuickPasteKey}
                className="flex items-center gap-1.5 rounded-lg bg-[var(--accent-brass)] px-3 py-1.5 text-[12px] font-semibold text-[#0D0C0B] transition hover:brightness-110"
              >
                <ClipboardPaste className="h-3.5 w-3.5" />
                Paste Key
              </button>
              <button
                type="button"
                onClick={() => onOpenSettings("providers")}
                className="rounded-lg border border-[var(--hairline-strong)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] hover:bg-white/[0.06]"
              >
                Guide
              </button>
            </div>
          </div>
        )}

        {/* One-Tap Cloud Sign-In Prompt */}
        {firebaseConfigured && !cloudUserEmail && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--accent-brass)]/45 bg-[var(--accent-brass-soft)] px-4 py-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--ink-primary)]">
                Sign in to sync phone &amp; laptop
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--ink-secondary)]">
                Your recordings stay safe on this device — sign in with Google once to see notes and play audio on all your devices.
              </div>
            </div>
            <div className="flex items-center gap-2">
              {onQuickGoogleSignIn && (
                <button
                  type="button"
                  onClick={() => {
                    onQuickGoogleSignIn().catch(() => onOpenCloudSync());
                  }}
                  className="rounded-lg bg-[var(--accent-brass)] px-3.5 py-1.5 text-[12px] font-semibold text-[#0D0C0B] transition hover:brightness-110"
                >
                  Sign in with Google
                </button>
              )}
              <button
                type="button"
                onClick={onOpenCloudSync}
                className="rounded-lg border border-[var(--hairline-strong)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] hover:bg-white/[0.06]"
              >
                Options
              </button>
            </div>
          </div>
        )}

        {/* Live Background Catch-Up Progress Card (Never leave the user wondering!) */}
        {!isRecording && pendingChunks > 0 && (
          <div className="mt-4 rounded-xl border border-[var(--accent-brass)]/40 bg-[var(--accent-brass-soft)] p-3.5">
            <div className="flex items-center justify-between gap-2 text-[12.5px] font-medium text-[var(--ink-primary)]">
              <span className="flex items-center gap-2">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-brass)]" />
                <span>
                  {queueProgress?.stageText ||
                    `Turning your saved recordings into text (${pendingChunks} ${
                      pendingChunks === 1 ? "part" : "parts"
                    } left)`}
                </span>
              </span>
              {queueProgress && queueProgress.etaSec > 0 && (
                <span className="font-mono-tech text-[11px] text-[var(--accent-brass)]">
                  {formatEta(queueProgress.etaSec)} left
                </span>
              )}
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-black/40">
              <div
                className="h-full rounded-full bg-[var(--accent-brass)] transition-all duration-300"
                style={{ width: `${pct}%` }}
              />
            </div>
            <div className="mt-1.5 text-[11px] text-[var(--ink-secondary)]">
              Your audio is safely stored on this device. Your newest meeting is always written first.
            </div>
          </div>
        )}

        {/* Live Detected Call Banner (Works on BOTH Laptop AND Phone!) */}
        {detectedMeetingApp && !isRecording && (
          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--accent-record)]/45 bg-[var(--accent-record-soft)] px-4 py-3">
            <div className="flex items-center gap-2.5">
              <span className="animate-rec-led h-2 w-2 rounded-full bg-[var(--accent-record)]" />
              <div>
                <div className="text-[13px] font-semibold text-[var(--ink-primary)]">
                  {detectedMeetingApp} detected
                </div>
                <div className="text-[11.5px] text-[var(--ink-secondary)]">
                  {isMobileNative
                    ? "Tap Record Call and turn on Speakerphone so Fennec hears both sides clearly."
                    : "Tap Record Call to capture both your mic and everyone on the call."}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  if (isMobileNative && onStartCallRecording) {
                    onStartCallRecording(detectedMeetingApp);
                  } else {
                    onStartMeeting(`${detectedMeetingApp} Call`);
                  }
                }}
                className="rounded-lg bg-[var(--accent-record)] px-3.5 py-1.5 text-[12px] font-semibold text-white hover:brightness-110"
              >
                Record Call
              </button>
              <button
                type="button"
                onClick={onDismissDetectedMeeting}
                className="px-2 py-1 text-[12px] text-[var(--ink-secondary)] hover:text-white"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* PRIMARY HERO CARD: Meeting & Call Recorder (Velocity tilt + machined 3D staging!) */}
        <div
          ref={heroTilt.ref}
          onPointerMove={heroTilt.onPointerMove}
          onPointerLeave={heroTilt.onPointerLeave}
          className="animate-stagger-2 surface-card mt-6 rounded-2xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)]/95 p-5 will-change-transform sm:p-6"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 font-mono-tech text-[10.5px] tracking-[0.12em] text-[var(--accent-record)]">
              <Radio className="h-3.5 w-3.5" />
              MEETING &amp; CALL RECORDER
            </span>
            {isDesktop && (
              <span className="font-mono-tech text-[10.5px] text-[var(--ink-muted)]">
                Shortcut: {prettyShortcut(preferences.recordShortcut)}
              </span>
            )}
          </div>

          <h2 className="mt-2.5 text-[21px] font-medium tracking-[-0.015em] text-[var(--ink-primary)] sm:text-[23px]">
            {isDesktop
              ? "Record an online call or room meeting"
              : isMobileNative
                ? "Record an in-person meeting or phone call"
                : "Record a meeting"}
          </h2>
          <p className="mt-1 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
            {isDesktop
              ? "Captures both your microphone and computer audio (Discord, Google Meet, WhatsApp, Zoom), saves the audio, and writes a short summary when you stop."
              : isMobileNative
                ? "Picks up people sitting close or across the table, keeps recording with your screen off, and syncs notes & audio to your laptop."
                : "Records from your microphone, saves audio safely even offline, and writes a short summary when you stop."}
          </p>

          {/* Plain-English Recording Style Picker */}
          {onChangeMeetingTranscriptionMode && (
            <div className="mt-4">
              <div className="mb-1.5 text-[11px] font-medium text-[var(--ink-secondary)]">
                Choose how you want text written:
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  disabled={isRecording}
                  onClick={() => onChangeMeetingTranscriptionMode("diarized")}
                  className={`rounded-xl border px-3.5 py-2.5 text-left transition ${
                    preferences.meetingTranscriptionMode !== "live_stream"
                      ? "border-[var(--accent-brass)]/55 bg-white/[0.08] text-[var(--ink-primary)]"
                      : "border-[var(--hairline)] bg-black/20 text-[var(--ink-secondary)] hover:bg-white/[0.04]"
                  } ${isRecording ? "cursor-not-allowed opacity-60" : ""}`}
                >
                  <div className="flex items-center justify-between text-[12.5px] font-medium">
                    <span>Label Each Speaker</span>
                    <span className="rounded bg-white/[0.08] px-1.5 py-0.5 text-[10px] text-[var(--ink-secondary)]">
                      Best for meetings
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--ink-secondary)]">
                    Separates Speaker 1, Speaker 2… · Saves audio · Works offline
                  </div>
                </button>

                <button
                  type="button"
                  disabled={isRecording}
                  onClick={() => onChangeMeetingTranscriptionMode("live_stream")}
                  className={`rounded-xl border px-3.5 py-2.5 text-left transition ${
                    preferences.meetingTranscriptionMode === "live_stream"
                      ? "border-[var(--accent-brass)]/60 bg-[var(--accent-brass)]/14 text-[var(--ink-primary)]"
                      : "border-[var(--hairline)] bg-black/20 text-[var(--ink-secondary)] hover:bg-white/[0.04]"
                  } ${isRecording ? "cursor-not-allowed opacity-60" : ""}`}
                >
                  <div className="flex items-center justify-between text-[12.5px] font-medium">
                    <span>Instant Live Words</span>
                    <span className="rounded bg-[var(--accent-brass)]/20 px-1.5 py-0.5 text-[10px] text-[var(--accent-brass)]">
                      All-day mode
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--ink-secondary)]">
                    Words appear live as people talk · Great for long 7–8 hr days
                  </div>
                </button>
              </div>
            </div>
          )}

          {/* Android Audio Source Selector — Includes Phone, WhatsApp, Discord & Google Meet Calls! */}
          {isMobileNative && (
            <div className="mt-4">
              <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--ink-secondary)]">
                <span className="font-medium">What are you recording?</span>
                <span className="flex items-center gap-1 text-[var(--ink-muted)]">
                  <Bluetooth className="h-3 w-3 text-[var(--accent-brass)]" />
                  {mobileAudioStatus?.activeInputName || "Phone Mics"}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    {
                      id: "auto_bluetooth_and_room" as const,
                      label: "Auto",
                      sub: "Headset / Room",
                      icon: Headphones,
                    },
                    {
                      id: "room_all_mics" as const,
                      label: "Room",
                      sub: "In-person table",
                      icon: Mic,
                    },
                    {
                      id: "call_speaker" as const,
                      label: "Phone / Call",
                      sub: "WhatsApp·Meet·Discord",
                      icon: PhoneCall,
                    },
                  ] as const
                ).map((opt) => {
                  const active = mobileMicMode === opt.id;
                  const Icon = opt.icon;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={isRecording}
                      onClick={() => onChangeMobileMicMode(opt.id)}
                      className={`rounded-xl border px-2.5 py-2 text-left transition ${
                        active
                          ? "border-[var(--accent-brass)]/60 bg-[var(--accent-brass-soft)] text-[var(--ink-primary)]"
                          : "border-[var(--hairline)] bg-black/20 text-[var(--ink-secondary)] hover:bg-white/[0.04]"
                      } ${isRecording ? "opacity-60" : ""}`}
                    >
                      <div className="flex items-center gap-1.5 text-[12px] font-medium">
                        <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--accent-brass)]" />
                        <span className="truncate">{opt.label}</span>
                      </div>
                      <div className="mt-0.5 truncate text-[10px] text-[var(--ink-secondary)]">
                        {opt.sub}
                      </div>
                    </button>
                  );
                })}
              </div>

              {mobileMicMode === "call_speaker" && (
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--hairline-strong)] bg-black/30 px-3 py-2 text-[11.5px] text-[var(--ink-secondary)]">
                  <span>
                    For Phone, WhatsApp, Discord &amp; Google Meet calls, turn on{" "}
                    <strong className="text-[var(--ink-primary)]">Speakerphone</strong> so Fennec hears both you and the caller clearly.
                  </span>
                  {onToggleSpeakerphone && (
                    <button
                      type="button"
                      onClick={onToggleSpeakerphone}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                        mobileSpeakerphoneOn
                          ? "border-[#79B487]/50 bg-[#79B487]/15 text-[#79B487]"
                          : "border-[var(--hairline-strong)] text-[var(--ink-primary)] hover:bg-white/[0.08]"
                      }`}
                    >
                      <Volume2 className="h-3 w-3" />
                      {mobileSpeakerphoneOn ? "Speakerphone ON" : "Turn on Speakerphone"}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Primary Action Button(s) — generous Fitts's-law hit targets + tactile spring press */}
          <div className="mt-5 flex flex-col gap-2.5 sm:flex-row sm:items-center">
            {(isRecording || isPaused) && onPauseResume && (
              <button
                type="button"
                onClick={onPauseResume}
                className={`btn-tactile flex min-h-[46px] items-center justify-center gap-2 rounded-xl border px-4 py-3 text-[13.5px] font-semibold ${
                  isPaused
                    ? "border-[#79B487]/55 bg-[#79B487]/18 text-[#A6E6B5] hover:bg-[#79B487]/28"
                    : "border-[var(--hairline-strong)] bg-white/[0.06] text-[var(--ink-primary)] hover:bg-white/[0.11]"
                }`}
              >
                {isPaused ? (
                  <>
                    <Play className="h-4 w-4 fill-current" />
                    <span>Resume Meeting</span>
                  </>
                ) : (
                  <>
                    <Pause className="h-4 w-4" />
                    <span>Pause</span>
                  </>
                )}
              </button>
            )}

            <button
              ref={startMagnetic.ref}
              onPointerMove={startMagnetic.onPointerMove}
              onPointerLeave={startMagnetic.onPointerLeave}
              type="button"
              onClick={() => onStartMeeting()}
              className={`btn-tactile flex min-h-[46px] flex-1 items-center justify-center gap-2.5 rounded-xl px-5 py-3 text-[14px] font-semibold ${
                isRecording || isPaused
                  ? "bg-[var(--accent-record)] text-white shadow-[0_8px_24px_rgba(224,79,51,0.35)]"
                  : "bg-[var(--ink-primary)] text-[#0D0C0B] hover:opacity-92 shadow-[0_6px_20px_rgba(0,0,0,0.45)]"
              }`}
            >
              <span
                className={`h-2.5 w-2.5 rounded-full ${
                  isRecording
                    ? "animate-rec-led bg-white"
                    : isPaused
                      ? "bg-white/80"
                      : "bg-[var(--accent-record)]"
                }`}
              />
              {isRecording || isPaused
                ? "Stop & Write Summary"
                : isMobileNative && mobileMicMode === "call_speaker"
                  ? "Start Recording Call"
                  : "Start Recording Meeting"}
            </button>

            {isDesktop && !isRecording && !isPaused && (
              <div className="flex min-h-[46px] shrink-0 items-center rounded-xl border border-[var(--hairline)] px-3.5 py-2 transition-colors hover:border-[var(--hairline-strong)]">
                <SquashToggle
                  checked={preferences.autoRecordDetectedMeetings}
                  onChange={onToggleAutoRecordMeetings}
                  label="Auto-record calls"
                />
              </div>
            )}
          </div>
        </div>

        {/* SMALL SECONDARY FEATURE: Quick Voice Typing (Quiet compact strip + 1-click Mac Auto-Paste unlock!) */}
        <div className="animate-stagger-2 mt-3.5 rounded-xl border border-[var(--hairline)] bg-white/[0.025] px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-brass-soft)] text-[var(--accent-brass)]">
                <Mic className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-[var(--ink-primary)]">
                  Quick Voice Typing
                  {isDesktop && (
                    <span className="ml-2 rounded bg-white/[0.06] px-1.5 py-0.5 font-mono-tech text-[10px] font-normal text-[var(--ink-secondary)]">
                      {prettyShortcut(preferences.dictationShortcut)}
                    </span>
                  )}
                </div>
                <div className="truncate text-[11.5px] text-[var(--ink-secondary)]">
                  {shortcutWarning
                    ? shortcutWarning
                    : "Side tool — press hotkey anywhere to type at your cursor."}
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {isDesktop && macNeedsAccessibility && onRequestAccessibility && (
                <button
                  type="button"
                  onClick={onRequestAccessibility}
                  className="btn-tactile inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-[var(--accent-brass)]/55 bg-[var(--accent-brass-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-brass)] hover:brightness-110"
                  title="Grant macOS Accessibility once so Fennec can auto-paste at your cursor"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Enable Auto-Paste
                </button>
              )}
              <button
                type="button"
                onClick={onToggleDictation}
                className={`btn-tactile min-h-[36px] rounded-lg border px-3.5 py-1.5 text-[12px] font-medium ${
                  isDictating
                    ? "border-[var(--accent-brass)] bg-[var(--accent-brass)] text-[#0D0C0B]"
                    : "border-[var(--hairline-strong)] bg-white/[0.05] text-[var(--ink-primary)] hover:bg-white/[0.1]"
                }`}
              >
                {isDictating ? "Finish Typing" : "Speak"}
              </button>
            </div>
          </div>
        </div>

        {/* Recent Meetings List */}
        <div className="animate-stagger-3 mt-8">
          <div className="mb-3 flex items-center justify-between">
            <span className="font-mono-tech text-[10.5px] tracking-[0.14em] text-[var(--ink-muted)]">
              RECENT MEETINGS
            </span>
            {recentMeetings.length > 0 && (
              <span className="text-[11px] text-[var(--ink-muted)]">
                Right-click any meeting in the left bar to rename or delete
              </span>
            )}
          </div>

          {recentMeetings.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-5 py-8 text-center">
              <p className="text-[13.5px] text-[var(--ink-secondary)]">
                No meetings yet. Tap{" "}
                <strong className="text-[var(--ink-primary)]">Start Recording Meeting</strong> above
                to capture your first conversation.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-[var(--hairline)] rounded-2xl border border-[var(--hairline)] bg-[var(--bg-rail)]/55">
              {recentMeetings.map((sess) => {
                const segCount = segmentCountsBySession.get(sess.id) ?? 0;
                const mins = Math.max(1, Math.round(sess.durationSec / 60));
                const dateLabel = new Date(sess.startedAt).toLocaleDateString([], {
                  month: "short",
                  day: "numeric",
                });
                const timeLabel = new Date(sess.startedAt).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                });
                return (
                  <button
                    key={sess.id}
                    type="button"
                    onClick={() => onOpenSession(sess.id)}
                    className="group flex w-full items-center justify-between gap-4 px-4 py-3.5 text-left transition hover:bg-white/[0.03]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[14px] font-medium text-[var(--ink-primary)]">
                          {sess.title}
                        </span>
                        {sess.status === "recording" && (
                          <span className="rounded-full bg-[var(--accent-record)]/20 px-2 py-0.5 font-mono-tech text-[9.5px] text-[var(--accent-record)]">
                            LIVE
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate text-[12px] text-[var(--ink-secondary)]">
                        {sess.summary?.overview ||
                          `${segCount > 0 ? `${segCount} lines written` : "Waiting to write text"} · ${mins} min · ${dateLabel}, ${timeLabel}`}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2.5 text-[11px] text-[var(--ink-muted)]">
                      <span className="hidden sm:inline">
                        {sess.device === "android"
                          ? "Phone"
                          : sess.device === "macos"
                            ? "Mac"
                            : sess.device === "windows"
                              ? "Windows"
                              : "Web"}
                      </span>
                      <ArrowRight className="h-3.5 w-3.5 opacity-60 transition group-hover:translate-x-0.5 group-hover:opacity-100" />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
