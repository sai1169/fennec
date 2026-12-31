import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  Copy,
  Download,
  FileText,
  FolderOpen,
  Package,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  Volume2,
  WifiOff,
  X,
} from "lucide-react";
import { TRANSCRIPT_BLOCK_SIZE, TranscriptBlock } from "./TranscriptBlock";
import {
  containsIndicScript,
  formatSessionMarkdown,
  type AudioLevels,
  type RecordingSession,
  type SummaryDetailLevel,
  type TranscriptSegment,
  type WordTiming,
} from "@voicelog/core";
import {
  buildMeetingChunksZip,
  buildUnifiedPlayableMeetingAudio,
  getAudioStorageStats,
  listMeetingAudioChunks,
  originalSecToPlaybackSec,
  playbackSecToOriginalSec,
  type AudioPlaybackTrack,
  type AudioStorageStats,
  type StitchedMeetingAudio,
} from "../adapters/meetingAudioStore";
import { getFirstVersion } from "../adapters/firstVersions";
import { fileSlug, saveFile, type SavedFile } from "../adapters/saveFile";
import { desktopBridge } from "../adapters/desktopBridge";
import {
  HoldToConfirmButton,
  LiquidHeartButton,
  ProgressActionButton,
  SkeletonHandoff,
  SlidingTabIndicator,
} from "./CraftMotion";

type MeetingTab = "thoughts" | "transcript" | "summary";

interface TimelineViewProps {
  session: RecordingSession | null;
  allSessions?: RecordingSession[];
  segments: TranscriptSegment[];
  searchQuery: string;
  isDesktop: boolean;
  isOnline?: boolean;
  cloudConnected?: boolean;
  isRecordingThisSession?: boolean;
  isPausedThisSession?: boolean;
  isRecordingAny?: boolean;
  liveInterimText?: string;
  elapsedSec?: number;
  levels?: AudioLevels;
  pendingChunks?: number;
  sessionPendingChunks?: number;
  queueProgressPct?: number;
  queueEtaSec?: number;
  transcribeStepLabel?: string | null;
  transcribeError?: string | null;
  scriptMode: string;
  chunkDurationSec: number;
  /** Changes whenever an audio upload finishes, so the saved/cloud counts stay current. */
  audioUploadsPending?: number;
  /** Rewrites lines saved in another script. Absent when the user chose to keep original scripts. */
  onRomanizeLines?: (lines: TranscriptSegment[]) => Promise<void>;
  onEnsureSessionAudio?: (sessionId: string) => Promise<number>;
  onSelectSession?: (sessionId: string) => void;
  onBackToHome?: () => void;
  onOpenSessionsList?: () => void;
  onResumeSession?: (session: RecordingSession) => void;
  onRunMeetingAction?: (
    session: RecordingSession,
    segments: TranscriptSegment[],
    instruction: string
  ) => Promise<string>;
  onRetryQueue?: () => void;
  onUpdateSession: (session: RecordingSession) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onUpdateSegment: (segment: TranscriptSegment) => Promise<void>;
  onDeleteSegment: (sessionId: string, segmentId: string) => Promise<void>;
  onSummarizeSession: (
    session: RecordingSession,
    segments: TranscriptSegment[],
    detailLevel?: SummaryDetailLevel
  ) => Promise<void>;
  isSummarizingId: string | null;
  /** How much of the final transcript is done, 0 to 1. Null when it is not running. */
  checkShare: number | null;
  onCheckMeeting: (sessionId: string) => void;
  onRestoreLive: (sessionId: string) => void;
  summarizingMode?: SummaryDetailLevel | null;
}

const QUICK_ACTIONS = [
  {
    id: "email",
    label: "Write a follow-up email",
    prompt:
      "Write a crisp, natural follow-up email summarizing what we discussed, key decisions, and clear next steps with owners. Ready to send.",
  },
  {
    id: "actions",
    label: "List action items",
    prompt:
      "List every concrete action item and commitment from this meeting with who owns each item and any mentioned deadline.",
  },
  {
    id: "recap",
    label: "WhatsApp / Slack recap",
    prompt:
      "Write a short, friendly bullet-point recap message suitable to paste directly into WhatsApp or Slack.",
  },
  {
    id: "decisions",
    label: "Key decisions",
    prompt:
      "List the key decisions agreed upon and any open questions still unresolved from this meeting.",
  },
] as const;

function dayKey(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

function formatRelativeDay(epochMs: number): string {
  const target = new Date(epochMs);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return target.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(target.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

function formatMmSs(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

/**
 * Formats an epoch millisecond timestamp in the device's system default timezone
 * (e.g. Indian Standard Time `1:44:12 AM` on IST devices, or local system time anywhere).
 */
function formatWallClock(epochMs: number, withSeconds = true): string {
  try {
    return new Date(epochMs).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
      ...(withSeconds ? { second: "2-digit" } : {}),
    });
  } catch {
    return formatMmSs(0);
  }
}

function parseTimestampToSec(ts: string): number | null {
  const m = ts.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  if (m[3] !== undefined) {
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.max(1, Math.round(bytes / 1000))} KB`;
}

function getBaseSpeakerLabel(seg: TranscriptSegment): string {
  if (seg.speakerLabel?.trim()) return seg.speakerLabel.trim();
  if (seg.speaker === "me") return "Me";
  return "Speaker 1";
}

// Distinct, warm editorial speaker colors (amber, sage, steel blue, lavender, coral)
const SPEAKER_COLORS = [
  "text-[#D99B52]", // Speaker 1 -> warm amber
  "text-[#79B487]", // Speaker 2 -> calm sage green
  "text-[#7AA7E5]", // Speaker 3 -> steel blue
  "text-[#C98DE0]", // Speaker 4 -> soft lavender
  "text-[#E07A7A]", // Speaker 5 -> muted coral
];

function speakerColorClass(label: string): string {
  const low = label.trim().toLowerCase();
  if (low === "me" || low === "you") return "text-[#E6C79C]";
  const numMatch = low.match(/speaker\s*(\d+)/);
  if (numMatch) {
    const idx = Math.max(0, Number.parseInt(numMatch[1], 10) - 1);
    return SPEAKER_COLORS[idx % SPEAKER_COLORS.length];
  }
  let hash = 0;
  for (let i = 0; i < low.length; i++) hash = (hash * 31 + low.charCodeAt(i)) >>> 0;
  return SPEAKER_COLORS[hash % SPEAKER_COLORS.length];
}

/**
 * Returns word-level timestamps for a segment: uses exact `gemini-transcribe-1` word timings
 * when available, or smoothly distributes proportional character-weighted timings across
 * `[startOffsetSec, endOffsetSec]` so EVERY turn supports live word highlighting & click-to-seek.
 */
function resolveSegmentWords(seg: TranscriptSegment): WordTiming[] {
  if (seg.words && seg.words.length > 0) {
    return seg.words;
  }
  const tokens = seg.text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const start = Math.max(0, seg.startOffsetSec);
  const dur = Math.max(0.4, seg.endOffsetSec - start);
  const totalWeight = tokens.reduce((acc, t) => acc + Math.max(1, t.length), 0);
  let cursor = start;
  return tokens.map((tok) => {
    const share = (Math.max(1, tok.length) / Math.max(1, totalWeight)) * dur;
    const wStart = cursor;
    cursor += share;
    return { w: tok, s: wStart, e: cursor };
  });
}

// LRU cache for decoded/mixed meeting audio so switching tabs or reopening a meeting is 0ms
const AUDIO_MIX_CACHE = new Map<string, StitchedMeetingAudio>();
function getCachedAudioMix(key: string): StitchedMeetingAudio | undefined {
  const hit = AUDIO_MIX_CACHE.get(key);
  if (!hit) return undefined;
  AUDIO_MIX_CACHE.delete(key);
  AUDIO_MIX_CACHE.set(key, hit);
  return hit;
}
function setCachedAudioMix(key: string, value: StitchedMeetingAudio): void {
  if (AUDIO_MIX_CACHE.has(key)) AUDIO_MIX_CACHE.delete(key);
  AUDIO_MIX_CACHE.set(key, value);
  if (AUDIO_MIX_CACHE.size > 4) {
    const oldest = AUDIO_MIX_CACHE.keys().next().value;
    if (oldest) AUDIO_MIX_CACHE.delete(oldest);
  }
}

interface TranscriptBubbleRowProps {
  seg: TranscriptSegment;
  sessionStartedAt: number;
  baseSpeaker: string;
  displaySpeaker: string;
  hasAudio: boolean;
  isActiveBubble: boolean;
  /** Live original meeting second ONLY when isActiveBubble is true; -1 for all inactive bubbles (zero re-renders!). */
  activeTimeSec: number;
  isEditing: boolean;
  segDraft: string;
  isCopied: boolean;
  words: WordTiming[];
  onRegisterRef: (id: string, node: HTMLDivElement | null) => void;
  onStartRenameSpeaker: (baseSpeaker: string, displaySpeaker: string) => void;
  onPlayVoice: (offsetSec: number, speaker: TranscriptSegment["speaker"], segId?: string) => void;
  onCopyLine: (id: string, text: string) => void;
  onStartEdit: (id: string, text: string) => void;
  onDraftChange: (val: string) => void;
  onSaveEdit: (seg: TranscriptSegment) => void;
  onCancelEdit: () => void;
  onDeleteLine: (sessionId: string, segId: string) => void;
}

const TranscriptBubbleRow = memo(function TranscriptBubbleRow({
  seg,
  sessionStartedAt,
  baseSpeaker,
  displaySpeaker,
  hasAudio,
  isActiveBubble,
  activeTimeSec,
  isEditing,
  segDraft,
  isCopied,
  words,
  onRegisterRef,
  onStartRenameSpeaker,
  onPlayVoice,
  onCopyLine,
  onStartEdit,
  onDraftChange,
  onSaveEdit,
  onCancelEdit,
  onDeleteLine,
}: TranscriptBubbleRowProps) {
  let activeWordIdx = -1;
  if (isActiveBubble && activeTimeSec >= 0 && words.length > 0) {
    for (let i = 0; i < words.length; i++) {
      if (activeTimeSec >= words[i].s - 0.03 && activeTimeSec <= words[i].e + 0.04) {
        activeWordIdx = i;
      }
    }
    if (activeWordIdx === -1) {
      let bestDist = 0.25;
      for (let i = 0; i < words.length; i++) {
        const mid = (words[i].s + words[i].e) / 2;
        const d = Math.abs(activeTimeSec - mid);
        if (d < bestDist) {
          bestDist = d;
          activeWordIdx = i;
        }
      }
    }
  }

  const wallTime = formatWallClock(sessionStartedAt + seg.startOffsetSec * 1000);

  return (
    <div
      ref={(node) => onRegisterRef(seg.id, node)}
      className="group"
    >
      {/* Speaker Label + Channel Tag + Fitts's-Law Play Button + Local Clock Time */}
      <div className="mb-1 flex items-center justify-between gap-2 px-1">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onStartRenameSpeaker(baseSpeaker, displaySpeaker)}
            className={`text-[12.5px] font-medium transition hover:underline ${speakerColorClass(
              displaySpeaker
            )}`}
            title="Click to rename speaker"
          >
            {displaySpeaker}
          </button>

          {hasAudio && (
            <button
              type="button"
              onClick={() => onPlayVoice(seg.startOffsetSec, seg.speaker, seg.id)}
              className={`btn-tactile inline-flex h-7 w-7 items-center justify-center rounded-full ${
                isActiveBubble
                  ? "bg-[var(--accent-brass)]/25 text-[var(--accent-brass)] ring-1 ring-[var(--accent-brass)]/40"
                  : "text-[var(--ink-muted)] hover:bg-white/[0.09] hover:text-[var(--ink-primary)]"
              }`}
              title={
                isActiveBubble
                  ? "Pause voice playback"
                  : `Play ${displaySpeaker}'s voice (${wallTime})`
              }
              aria-label={isActiveBubble ? "Pause" : `Play ${displaySpeaker}`}
            >
              {isActiveBubble ? (
                <Pause className="h-3 w-3 fill-current" />
              ) : (
                <Play className="ml-0.5 h-3 w-3" />
              )}
            </button>
          )}

          <span
            className={`font-mono-tech text-[10.5px] transition-opacity ${
              isActiveBubble
                ? "text-[var(--accent-brass)] opacity-100"
                : "text-[var(--ink-muted)] opacity-60 group-hover:opacity-100"
            }`}
          >
            {wallTime}
          </span>
        </div>

        {/* Quiet Hover Actions */}
        {!isEditing && (
          <div className="flex items-center gap-1 text-[11px] text-[var(--ink-muted)] pointer-events-none opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
            <button
              type="button"
              onClick={() => onCopyLine(seg.id, seg.text)}
              className="btn-tactile rounded-md p-1.5 hover:bg-white/[0.07] hover:text-[var(--ink-primary)]"
              title="Copy line"
            >
              {isCopied ? (
                <Check className="animate-check-pop h-3 w-3 text-[#79B487]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
            <button
              type="button"
              onClick={() => onStartEdit(seg.id, seg.text)}
              className="rounded-md px-2 py-1 hover:bg-white/[0.07] hover:text-[var(--ink-primary)]"
            >
              Edit
            </button>
            <button
              type="button"
              onClick={() => onDeleteLine(seg.sessionId, seg.id)}
              className="rounded-md px-1.5 py-1 hover:bg-white/[0.07] hover:text-[var(--accent-record)]"
              title="Delete line"
              aria-label="Delete line"
            >
              ×
            </button>
          </div>
        )}
      </div>

      {/* Soft Chat Bubble with Razor-Sharp Single-Word Highlight + Click-Any-Word Audio Seek */}
      {isEditing ? (
        <div className="max-w-[640px] space-y-2 rounded-2xl border border-[var(--hairline-strong)] bg-[#141311] p-3">
          <textarea
            autoFocus
            rows={3}
            value={segDraft}
            onChange={(e) => onDraftChange(e.target.value)}
            className="w-full bg-transparent text-[14.5px] leading-[1.65] text-[var(--ink-primary)] outline-none"
          />
          <div className="flex items-center gap-3 text-[12px]">
            <button
              type="button"
              onClick={() => onSaveEdit(seg)}
              className="font-medium text-[var(--accent-brass)] hover:underline"
            >
              Save
            </button>
            <button
              type="button"
              onClick={onCancelEdit}
              className="text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div
          onDoubleClick={() => onStartEdit(seg.id, seg.text)}
          className={`-mx-2 max-w-[660px] rounded-xl px-3 py-1 text-[15px] leading-[1.65] transition-colors ${
            isActiveBubble ? "bg-white/[0.07] text-[var(--ink-primary)]" : "text-[var(--ink-body)]"
          }`}
          title={
            hasAudio
              ? "Click any word to play from that exact moment · Double-click to edit"
              : "Double-click to edit"
          }
        >
          {words.length > 0 && hasAudio ? (
            <span>
              {words.map((wt, wi) => {
                const isSpokenNow = isActiveBubble && wi === activeWordIdx;
                return (
                  <span key={wi}>
                    <span
                      onClick={(e) => {
                        e.stopPropagation();
                        onPlayVoice(wt.s, seg.speaker);
                      }}
                      className={`cursor-pointer rounded-[4px] transition-colors ${
                        isSpokenNow
                          ? "bg-[#7AA7E5]/40 px-0.5 text-white"
                          : "hover:bg-white/[0.08]"
                      }`}
                    >
                      {wt.w}
                    </span>
                    {wi < words.length - 1 ? " " : ""}
                  </span>
                );
              })}
            </span>
          ) : (
            <span className="whitespace-pre-wrap">{seg.text}</span>
          )}
        </div>
      )}
    </div>
  );
});

/**
 * Calm, Wispr-Flow-inspired Meeting Sheet:
 * - Clean editorial title + relative date / tag pills
 * - Minimal 3-tab underline bar: My thoughts | Transcript | Summary
 * - Per-speaker chat bubbles with inline ▷ exact-voice play & live word-by-word highlight
 * - Persistent bottom floating bar with ◉ Resume / ⏸ Pause / ■ Stop + Ask anything & quick actions
 */
export const TimelineView = memo(function TimelineView({
  session,
  allSessions = [],
  segments,
  searchQuery,
  isDesktop,
  isOnline = true,
  cloudConnected = false,
  isRecordingThisSession = false,
  isPausedThisSession = false,
  isRecordingAny = false,
  liveInterimText = "",
  elapsedSec = 0,
  pendingChunks = 0,
  sessionPendingChunks = 0,
  queueProgressPct = 0,
  queueEtaSec = 0,
  transcribeStepLabel = null,
  transcribeError = null,
  audioUploadsPending = 0,
  onRomanizeLines,
  onEnsureSessionAudio,
  onSelectSession,
  onBackToHome,
  onOpenSessionsList,
  onResumeSession,
  onRunMeetingAction,
  onRetryQueue,
  onUpdateSession,
  onDeleteSession,
  onUpdateSegment,
  onDeleteSegment,
  onSummarizeSession,
  isSummarizingId,
  checkShare,
  onCheckMeeting,
  onRestoreLive,
  summarizingMode = null,
}: TimelineViewProps) {
  const [activeTab, setActiveTab] = useState<MeetingTab>("transcript");
  const [speakerFilter, setSpeakerFilter] = useState<string>("all");
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [addingTag, setAddingTag] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [editingSegId, setEditingSegId] = useState<string | null>(null);
  const [segDraft, setSegDraft] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [renamingSpeaker, setRenamingSpeaker] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const tabStripRef = useRef<HTMLDivElement | null>(null);

  // "My thoughts" personal notes tied to this meeting (debounced auto-save)
  const [notesDraft, setNotesDraft] = useState("");
  const [notesSaveState, setNotesSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const notesTimerRef = useRef<number | null>(null);

  // New inline Action Item in Summary tab
  const [newActionText, setNewActionText] = useState("");
  const [addingAction, setAddingAction] = useState(false);

  // Bottom bar Ask Anything + Quick Skills state
  const [askInput, setAskInput] = useState("");
  const [askFocused, setAskFocused] = useState(false);
  const [actionRunningLabel, setActionRunningLabel] = useState<string | null>(null);
  const [actionResult, setActionResult] = useState<{ title: string; text: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Stored meeting audio playback state (with live word-level tracking!)
  const [stitchedAudio, setStitchedAudio] = useState<StitchedMeetingAudio | null>(null);
  const [audioTrack, setAudioTrack] = useState<AudioPlaybackTrack>("mix");
  const [audioUrls, setAudioUrls] = useState<string[]>([]);
  const [activeAudioIdx, setActiveAudioIdx] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [showAudioDeck, setShowAudioDeck] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<1 | 1.5 | 2>(1);
  const [audioTime, setAudioTime] = useState(0);
  const [audioDuration, setAudioDuration] = useState(0);
  const [downloadingCloudAudio, setDownloadingCloudAudio] = useState(false);
  const [audioLoadError, setAudioLoadError] = useState<string | null>(null);
  const [downloadMenuOpen, setDownloadMenuOpen] = useState(false);
  const [downloadLabel, setDownloadLabel] = useState<string | null>(null);
  const [downloadNote, setDownloadNote] = useState<{ ok: boolean; text: string; file?: SavedFile } | null>(null);
  const [audioStats, setAudioStats] = useState<AudioStorageStats | null>(null);
  const downloadMenuRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingSeekSecRef = useRef<number | null>(null);
  const pendingOriginalSeekRef = useRef<number | null>(null);
  const bubbleRefsMap = useRef<Map<string, HTMLDivElement>>(new Map());
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const lastManualScrollRef = useRef(0);
  const [isRomanizing, setIsRomanizing] = useState(false);
  const audioUrl = audioUrls[activeAudioIdx] ?? null;

  // Reset per-meeting local UI state when switching meetings
  useEffect(() => {
    setSpeakerFilter("all");
    setRenamingSpeaker(null);
    setPickerOpen(false);
    setAddingTag(false);
    setActionResult(null);
    setActionError(null);
    setAskInput("");
    setShowAudioDeck(false);
    setDownloadMenuOpen(false);
    setDownloadNote(null);
    setNotesDraft(session?.notes ?? "");
    setNotesSaveState("idle");
    if (isRecordingThisSession) {
      setActiveTab("transcript");
    }
  }, [session?.id]);

  // How much of this meeting's audio is on this device, and how much has reached the cloud
  useEffect(() => {
    if (!session?.id) {
      setAudioStats(null);
      return;
    }
    let cancelled = false;
    getAudioStorageStats(session.id)
      .then((st) => !cancelled && setAudioStats(st))
      .catch(() => !cancelled && setAudioStats(null));
    return () => {
      cancelled = true;
    };
  }, [session?.id, session?.segmentCount, stitchedAudio, audioUploadsPending, downloadMenuOpen]);

  useEffect(() => {
    if (!downloadMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!downloadMenuRef.current?.contains(e.target as Node)) setDownloadMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setDownloadMenuOpen(false);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [downloadMenuOpen]);

  // Keep notes synced if updated from another device while idle
  useEffect(() => {
    if (notesSaveState === "idle") {
      setNotesDraft(session?.notes ?? "");
    }
  }, [session?.notes, notesSaveState]);

  // Load local or cloud-synced meeting audio chunks (cached by session + chunk fingerprint,
  // and skipped while actively recording so live transcription NEVER causes main-thread audio decode freezes!)
  useEffect(() => {
    setIsPlaying(false);
    setAudioTime(0);
    setAudioDuration(0);
    setActiveAudioIdx(0);

    if (!session?.id || isRecordingThisSession) {
      setStitchedAudio(null);
      setAudioUrls([]);
      setDownloadingCloudAudio(false);
      return;
    }

    let cancelled = false;
    let createdUrls: string[] = [];

    const loadAudio = async () => {
      setAudioLoadError(null);
      let chunks = await listMeetingAudioChunks(session.id);
      if (cancelled) return;

      if (chunks.length === 0 && cloudConnected && isOnline && onEnsureSessionAudio) {
        setDownloadingCloudAudio(true);
        try {
          const downloaded = await onEnsureSessionAudio(session.id);
          if (!cancelled && downloaded > 0) {
            chunks = await listMeetingAudioChunks(session.id);
          }
        } catch (err) {
          if (!cancelled) {
            setAudioLoadError(
              `Could not get this recording from the cloud: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        } finally {
          if (!cancelled) setDownloadingCloudAudio(false);
        }
      } else {
        setDownloadingCloudAudio(false);
      }

      if (cancelled) return;
      const cacheKey = `${session.id}:${audioTrack}:${chunks.length}:${chunks[chunks.length - 1]?.id ?? ""}`;
      let stitched = chunks.length > 0 ? getCachedAudioMix(cacheKey) ?? null : null;
      if (!stitched && chunks.length > 0) {
        stitched = await buildUnifiedPlayableMeetingAudio(chunks, audioTrack);
        if (stitched) {
          setCachedAudioMix(cacheKey, stitched);
        }
      }
      if (cancelled) return;
      setStitchedAudio(stitched);
      if (stitched) {
        const blobs = stitched.segmentBlobs?.length ? stitched.segmentBlobs : [stitched.blob];
        createdUrls = blobs.map((b) => URL.createObjectURL(b));
        setAudioUrls(createdUrls);
        setActiveAudioIdx(0);
        setAudioDuration(stitched.totalDurationSec);

        // If user clicked ▷ on a different track, seek immediately to the exact word/turn second!
        if (pendingOriginalSeekRef.current !== null) {
          const targetOriginal = pendingOriginalSeekRef.current;
          pendingOriginalSeekRef.current = null;
          const offs = stitched.chunkOffsets;
          if (stitched.segmentBlobs && stitched.segmentBlobs.length > 1 && offs.length > 0) {
            const idx = offs.findIndex(
              (c) =>
                targetOriginal >= c.originalStartSec - 0.5 &&
                targetOriginal <= c.originalStartSec + c.durationSec + 1.5
            );
            const targetIdx = idx >= 0 ? idx : Math.max(0, offs.length - 1);
            const match = offs[targetIdx];
            pendingSeekSecRef.current = Math.max(
              0,
              Math.min(match.durationSec, targetOriginal - match.originalStartSec)
            );
            setActiveAudioIdx(targetIdx);
          } else {
            const targetPlayback = originalSecToPlaybackSec(targetOriginal, offs);
            pendingSeekSecRef.current = targetPlayback;
            setAudioTime(targetPlayback);
          }
        }
      } else {
        setAudioUrls([]);
      }
    };

    loadAudio().catch((err) => {
      if (!cancelled) {
        setAudioLoadError(`Could not open the audio: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    return () => {
      cancelled = true;
      for (const u of createdUrls) URL.revokeObjectURL(u);
    };
  }, [
    session?.id,
    session?.status,
    session?.audioStored,
    isRecordingThisSession,
    audioTrack,
    cloudConnected,
    isOnline,
    onEnsureSessionAudio,
  ]);

  // Throttled ~16Hz requestAnimationFrame audio clock so playhead & word highlights stay crisp with <1% CPU
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    let lastEmitMs = 0;
    const tick = (now: number) => {
      if (now - lastEmitMs >= 60) {
        lastEmitMs = now;
        const el = audioRef.current;
        if (el && stitchedAudio) {
          const baseOffset =
            audioUrls.length > 1
              ? stitchedAudio.chunkOffsets[activeAudioIdx]?.playbackStartSec ?? 0
              : 0;
          setAudioTime(baseOffset + el.currentTime);
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, stitchedAudio, audioUrls.length, activeAudioIdx]);

  // Apply playback speed changes live
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate, audioUrl]);

  // Smoothly keep newest live bubbles visible while actively recording
  useEffect(() => {
    if (isRecordingThisSession && activeTab === "transcript") {
      transcriptEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [segments.length, liveInterimText, isRecordingThisSession, activeTab]);

  const currentOriginalTimeSec = useMemo(
    () => (stitchedAudio ? playbackSecToOriginalSec(audioTime, stitchedAudio.chunkOffsets) : audioTime),
    [audioTime, stitchedAudio]
  );

  const audioEndOriginalSec = useMemo(() => {
    if (!stitchedAudio || stitchedAudio.chunkOffsets.length === 0) {
      return Math.max(audioDuration, session?.durationSec ?? 0);
    }
    const last = stitchedAudio.chunkOffsets[stitchedAudio.chunkOffsets.length - 1];
    return last.originalStartSec + last.durationSec;
  }, [stitchedAudio, audioDuration, session?.durationSec]);

  const resolveDisplaySpeaker = (seg: TranscriptSegment): string => {
    const base = getBaseSpeakerLabel(seg);
    return session?.speakerMap?.[base]?.trim() || base;
  };

  const isFinal = segments.some((l) => l.id.includes("-final-"));
  const [hasFirstVersion, setHasFirstVersion] = useState(false);
  useEffect(() => {
    let current = true;
    setHasFirstVersion(false);
    if (session?.id && isFinal) {
      void getFirstVersion(session.id)
        .then((v) => current && setHasFirstVersion(Boolean(v)))
        .catch(() => {});
    }
    return () => {
      current = false;
    };
  }, [session?.id, isFinal]);

  const uniqueSpeakers = useMemo(() => {
    const seen = new Map<string, string>();
    for (const seg of segments) {
      const base = getBaseSpeakerLabel(seg);
      if (!seen.has(base)) {
        seen.set(base, session?.speakerMap?.[base]?.trim() || base);
      }
    }
    return Array.from(seen.entries());
  }, [segments, session?.speakerMap]);

  const visibleSegments = useMemo(() => {
    const ordered = [...segments].sort(
      (a, b) => a.startOffsetSec - b.startOffsetSec || a.recordedAt - b.recordedAt
    );
    const q = searchQuery.trim().toLowerCase();
    return ordered.filter((seg) => {
      const base = getBaseSpeakerLabel(seg);
      const display = session?.speakerMap?.[base]?.trim() || base;
      if (speakerFilter !== "all" && base !== speakerFilter) return false;
      if (
        q &&
        !seg.text.toLowerCase().includes(q) &&
        !display.toLowerCase().includes(q) &&
        !session?.title.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [segments, speakerFilter, searchQuery, session]);

  // Pre-compute word timestamps ONCE per visibleSegments change (zero string splitting during playback!)
  const resolvedWordsMap = useMemo(() => {
    const map = new Map<string, WordTiming[]>();
    for (const seg of visibleSegments) {
      map.set(seg.id, resolveSegmentWords(seg));
    }
    return map;
  }, [visibleSegments]);

  const unromanizedLines = useMemo(
    () => (onRomanizeLines ? segments.filter((seg) => containsIndicScript(seg.text)) : []),
    [segments, onRomanizeLines]
  );

  const transcriptBlocks = useMemo(() => {
    const blocks: TranscriptSegment[][] = [];
    for (let i = 0; i < visibleSegments.length; i += TRANSCRIPT_BLOCK_SIZE) {
      blocks.push(visibleSegments.slice(i, i + TRANSCRIPT_BLOCK_SIZE));
    }
    return blocks;
  }, [visibleSegments]);

  const registerBubbleRef = useCallback((id: string, node: HTMLDivElement | null) => {
    if (node) bubbleRefsMap.current.set(id, node);
    else bubbleRefsMap.current.delete(id);
  }, []);

  const handleStartRenameSpeaker = useCallback((base: string, display: string) => {
    setRenamingSpeaker(base);
    setRenameDraft(display);
  }, []);

  const handleStartEditSeg = useCallback((id: string, text: string) => {
    setEditingSegId(id);
    setSegDraft(text);
  }, []);

  const handleCancelEditSeg = useCallback(() => {
    setEditingSegId(null);
  }, []);

  const activePlayingSegmentId = useMemo(() => {
    if (!isPlaying || !stitchedAudio) return null;
    const track = stitchedAudio.activeTrack;
    let bestSeg: TranscriptSegment | null = null;
    for (const seg of visibleSegments) {
      // Respect solo channel track when user explicitly soloed Mic ("me") or Call ("others")
      if (stitchedAudio.hasDualChannels && track === "me" && seg.speaker !== "me") continue;
      if (stitchedAudio.hasDualChannels && track === "others" && seg.speaker === "me") continue;

      const sStart = seg.startOffsetSec;
      const sEnd = Math.max(sStart + 0.45, seg.endOffsetSec);
      if (currentOriginalTimeSec >= sStart - 0.1 && currentOriginalTimeSec <= sEnd + 0.18) {
        // When two turns slightly overlap (e.g. Speaker 2 jumps in), prefer the turn that started most recently!
        if (!bestSeg || sStart >= bestSeg.startOffsetSec) {
          bestSeg = seg;
        }
      }
    }
    return bestSeg?.id ?? null;
  }, [isPlaying, stitchedAudio, visibleSegments, currentOriginalTimeSec]);

  // Gently keep the currently spoken bubble inside the viewport while listening
  useEffect(() => {
    if (!isPlaying || !activePlayingSegmentId || activeTab !== "transcript") return;
    const el = bubbleRefsMap.current.get(activePlayingSegmentId);
    if (!el) return;
    // Let someone who just scrolled away read in peace for a few seconds
    if (Date.now() - lastManualScrollRef.current < 6000) return;
    const rect = el.getBoundingClientRect();
    if (rect.top < 110 || rect.bottom > window.innerHeight - 160) {
      const far = Math.abs(rect.top) > window.innerHeight * 2;
      el.scrollIntoView({ behavior: far ? "auto" : "smooth", block: "center" });
    }
  }, [activePlayingSegmentId, isPlaying, activeTab]);

  const handleCopy = useCallback((id: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1400);
  }, []);

  const handleSaveEditSeg = useCallback(
    async (seg: TranscriptSegment) => {
      await onUpdateSegment({
        ...seg,
        text: segDraft.trim(),
        words: undefined,
      });
      setEditingSegId(null);
    },
    [onUpdateSegment, segDraft]
  );

  const handleTogglePlay = () => {
    const el = audioRef.current;
    if (!el) return;
    setShowAudioDeck(true);
    if (el.paused) {
      el.playbackRate = playbackRate;
      el.play().catch(() => {});
    } else {
      el.pause();
    }
  };

  /**
   * Plays exact voice from any segment (or exact clicked word inside that segment!).
   * On dual-channel container recordings (e.g. macOS .m4a), automatically routes to the exact
   * speaker channel (`me` vs `others`) so clicking ▷ on ANY bubble plays that exact voice.
   */
  const handlePlayExactVoice = useCallback(
    (originalOffsetSec: number, speakerChannel?: TranscriptSegment["speaker"], segmentId?: string) => {
      if (!stitchedAudio) return;

      // Clicking ❚❚ on the currently playing bubble pauses playback cleanly
      if (segmentId && isPlaying && activePlayingSegmentId === segmentId && audioRef.current) {
        audioRef.current.pause();
        return;
      }

      setShowAudioDeck(true);

      // If dual-channel audio is currently soloed onto the OTHER channel, switch tracks cleanly!
      if (stitchedAudio.hasDualChannels && speakerChannel && speakerChannel !== "mixed") {
        const desiredTrack: AudioPlaybackTrack = speakerChannel === "me" ? "me" : "others";
        if (stitchedAudio.segmentBlobs && stitchedAudio.activeTrack !== desiredTrack) {
          pendingOriginalSeekRef.current = originalOffsetSec;
          setAudioTrack(desiredTrack);
          return;
        }
        if (
          !stitchedAudio.segmentBlobs &&
          stitchedAudio.activeTrack !== "mix" &&
          stitchedAudio.activeTrack !== desiredTrack
        ) {
          pendingOriginalSeekRef.current = originalOffsetSec;
          setAudioTrack("mix");
          return;
        }
      }

      const el = audioRef.current;
      if (!el) return;
      const chunks = stitchedAudio.chunkOffsets;

      if (stitchedAudio.segmentBlobs && stitchedAudio.segmentBlobs.length > 1 && chunks.length > 0) {
        const idx = chunks.findIndex(
          (c) =>
            originalOffsetSec >= c.originalStartSec - 0.5 &&
            originalOffsetSec <= c.originalStartSec + c.durationSec + 1.5
        );
        const targetIdx = idx >= 0 ? idx : Math.max(0, chunks.length - 1);
        const match = chunks[targetIdx];
        const delta = Math.max(0, Math.min(match.durationSec, originalOffsetSec - match.originalStartSec));
        if (targetIdx !== activeAudioIdx) {
          pendingSeekSecRef.current = delta;
          setActiveAudioIdx(targetIdx);
          return;
        }
        el.currentTime = delta;
        el.playbackRate = playbackRate;
        el.play().catch(() => {});
        return;
      }

      // Single unified mixed WAV file: exact piecewise forward mapping originalSec -> playbackSec!
      const targetSec = Math.max(
        0,
        Math.min(
          el.duration || stitchedAudio.totalDurationSec,
          originalSecToPlaybackSec(originalOffsetSec, chunks)
        )
      );
      el.currentTime = targetSec;
      setAudioTime(targetSec);
      el.playbackRate = playbackRate;
      el.play().catch(() => {});
    },
    [stitchedAudio, isPlaying, activePlayingSegmentId, activeAudioIdx, playbackRate]
  );

  const handleNotesChange = (val: string) => {
    setNotesDraft(val);
    if (!session) return;
    setNotesSaveState("saving");
    if (notesTimerRef.current) window.clearTimeout(notesTimerRef.current);
    notesTimerRef.current = window.setTimeout(async () => {
      try {
        await onUpdateSession({
          ...session,
          notes: val,
          updatedAt: Date.now(),
        });
        setNotesSaveState("saved");
        window.setTimeout(() => setNotesSaveState("idle"), 1500);
      } catch {
        setNotesSaveState("idle");
      }
    }, 550);
  };

  const handleRenameSpeaker = async (baseLabel: string, newName: string) => {
    if (!session) return;
    const trimmed = newName.trim();
    const nextMap: Record<string, string> = { ...(session.speakerMap ?? {}) };
    if (!trimmed || trimmed === baseLabel) {
      delete nextMap[baseLabel];
    } else {
      nextMap[baseLabel] = trimmed.slice(0, 60);
    }
    await onUpdateSession({
      ...session,
      speakerMap: nextMap,
      updatedAt: Date.now(),
    });
    setRenamingSpeaker(null);
  };

  const handleToggleActionItem = async (actionId: string) => {
    if (!session?.summary) return;
    const nextItems = session.summary.actionItems.map((item) =>
      item.id === actionId ? { ...item, done: !item.done } : item
    );
    await onUpdateSession({
      ...session,
      summary: { ...session.summary, actionItems: nextItems },
      updatedAt: Date.now(),
    });
  };

  const handleAddCustomActionItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session || !newActionText.trim()) return;
    const newItem = {
      id: `act-${Date.now()}`,
      owner: "Me",
      task: newActionText.trim(),
      done: false,
      priority: "medium" as const,
    };
    const nextSummary = session.summary
      ? { ...session.summary, actionItems: [...session.summary.actionItems, newItem] }
      : {
          overview: "",
          keyPoints: [],
          actionItems: [newItem],
          generatedAt: Date.now(),
        };
    await onUpdateSession({
      ...session,
      summary: nextSummary,
      updatedAt: Date.now(),
    });
    setNewActionText("");
    setAddingAction(false);
  };

  const handleAddTag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session) return;
    const clean = tagDraft.trim().toLowerCase().replace(/^#/, "").slice(0, 30);
    if (clean && !session.tags.includes(clean)) {
      await onUpdateSession({
        ...session,
        tags: [...session.tags, clean].slice(0, 12),
        updatedAt: Date.now(),
      });
    }
    setTagDraft("");
    setAddingTag(false);
  };

  const handleRemoveTag = async (tag: string) => {
    if (!session) return;
    await onUpdateSession({
      ...session,
      tags: session.tags.filter((t) => t !== tag),
      updatedAt: Date.now(),
    });
  };

  const handleTriggerAction = async (label: string, instruction: string) => {
    if (!session || !onRunMeetingAction || !instruction.trim()) return;
    setActionError(null);
    setActionRunningLabel(label);
    setAskFocused(false);
    try {
      const answer = await onRunMeetingAction(session, segments, instruction);
      setActionResult({ title: label, text: answer });
      setAskInput("");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionRunningLabel(null);
    }
  };

  const fileBase = session
    ? `${dayKey(session.startedAt)}-${fileSlug(session.title, session.id)}`
    : "meeting";

  const runDownload = async (
    label: string,
    build: (progress: (fraction: number) => void) => Promise<{ name: string; blob: Blob }>
  ) => {
    if (downloadLabel) return;
    setDownloadMenuOpen(false);
    setDownloadNote(null);
    setDownloadLabel(label);
    try {
      const { name, blob } = await build((f) => setDownloadLabel(`${label} ${Math.round(f * 100)}%`));
      setDownloadLabel("Saving file…");
      const file = await saveFile(name, blob);
      const saved = file.path?.split(/[\\/]/).pop() ?? file.name ?? name;
      setDownloadNote({ ok: true, text: `Saved to ${file.where}: ${saved}`, file });
    } catch (err) {
      setDownloadNote({
        ok: false,
        text: `Download failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setDownloadLabel(null);
    }
  };

  const loadChunksForDownload = async () => {
    let chunks = await listMeetingAudioChunks(session!.id);
    if (chunks.length === 0 && cloudConnected && isOnline && onEnsureSessionAudio) {
      await onEnsureSessionAudio(session!.id);
      chunks = await listMeetingAudioChunks(session!.id);
    }
    if (chunks.length === 0) throw new Error("no audio is saved for this meeting.");
    return chunks;
  };

  const handleExportSession = () => {
    if (!session) return;
    void runDownload("Saving notes…", async () => ({
      name: `${fileBase}.md`,
      blob: new Blob([formatSessionMarkdown(session, segments)], { type: "text/markdown;charset=utf-8" }),
    }));
  };

  /** One continuous file with every part of the meeting and both sides of the call. */
  const handleDownloadAudio = () => {
    if (!session) return;
    void runDownload("Preparing audio…", async (progress) => {
      const audio = await buildUnifiedPlayableMeetingAudio(await loadChunksForDownload(), "mix", {
        fullQuality: true,
        onProgress: progress,
      });
      if (!audio || audio.segmentBlobs) {
        throw new Error("this browser can't join the audio. Use “Audio parts” instead.");
      }
      return { name: `${fileBase}.${audio.extension}`, blob: audio.blob };
    });
  };

  const handleDownloadChunks = () => {
    if (!session) return;
    void runDownload("Packing audio parts…", async () => ({
      name: `${fileBase}-audio-parts.zip`,
      blob: buildMeetingChunksZip(await loadChunksForDownload(), session.startedAt),
    }));
  };

  if (!session) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 pb-28 text-center">
        <div className="max-w-md">
          <h1 className="font-editorial text-[34px] font-normal leading-[1.15] tracking-[-0.02em] text-[var(--ink-primary)]">
            No meeting selected yet.
          </h1>
          <p className="mt-3 text-[14px] leading-relaxed text-[var(--ink-secondary)]">
            Pick a meeting from the left bar, or head Home to start recording{" "}
            {isDesktop
              ? "a laptop call or room conversation."
              : "an in-person meeting or phone call."}
          </p>
          {onBackToHome && (
            <button
              type="button"
              onClick={onBackToHome}
              className="mt-6 rounded-full bg-[var(--ink-primary)] px-5 py-2.5 text-[13px] font-semibold text-[#0D0C0B] transition hover:opacity-90"
            >
              Go to Home
            </button>
          )}
        </div>
      </div>
    );
  }

  const hasSavedAudio = Boolean(audioStats?.chunks) || (Boolean(session.audioStored) && cloudConnected);

  const displayDurationMin =
    isRecordingThisSession || isPausedThisSession
      ? null
      : session.durationSec > 0
        ? Math.max(1, Math.round(session.durationSec / 60))
        : null;

  return (
    <div className="relative flex h-full flex-col">
      {/* Hidden / Managed Audio Element (Always ready for instant per-bubble exact-voice playback!) */}
      {audioUrl && stitchedAudio && (
        <audio
          ref={audioRef}
          src={audioUrl}
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          onEnded={() => {
            if (audioUrls.length > 1 && activeAudioIdx < audioUrls.length - 1) {
              pendingSeekSecRef.current = 0;
              setActiveAudioIdx((idx) => idx + 1);
            } else {
              setIsPlaying(false);
            }
          }}
          onTimeUpdate={(e) => {
            const baseOffset =
              audioUrls.length > 1
                ? stitchedAudio.chunkOffsets[activeAudioIdx]?.playbackStartSec ?? 0
                : 0;
            setAudioTime(baseOffset + e.currentTarget.currentTime);
          }}
          onLoadedMetadata={(e) => {
            if (audioUrls.length === 1 && Number.isFinite(e.currentTarget.duration)) {
              setAudioDuration(e.currentTarget.duration);
            }
            e.currentTarget.playbackRate = playbackRate;
            if (pendingSeekSecRef.current !== null) {
              e.currentTarget.currentTime = Math.max(0, pendingSeekSecRef.current);
              pendingSeekSecRef.current = null;
              e.currentTarget.play().catch(() => {});
            }
          }}
        />
      )}

      {/* Calm Minimal Top Bar */}
      <div className="relative flex h-[52px] shrink-0 items-center justify-between gap-1.5 px-3 sm:gap-2 sm:px-8">
        <div className="flex items-center gap-2">
          {onBackToHome && (
            <button
              type="button"
              onClick={onBackToHome}
              className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--ink-secondary)] transition hover:bg-white/[0.06] hover:text-[var(--ink-primary)] md:hidden"
              title="Back to Home"
              aria-label="Back to Home"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
          )}
          {allSessions.length > 1 && (
            <button
              type="button"
              onClick={() => {
                if (onSelectSession) setPickerOpen((v) => !v);
                else onOpenSessionsList?.();
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--hairline)] bg-white/[0.03] px-2.5 py-1 text-[11.5px] font-medium whitespace-nowrap text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)] md:hidden"
            >
              <span>All ({allSessions.length})</span>
              <ChevronDown className="h-3 w-3" />
            </button>
          )}
        </div>

        {/* Quiet Right Utilities */}
        <div className="flex items-center gap-1.5">
          {audioUrl && stitchedAudio && (
            <button
              type="button"
              onClick={() => setShowAudioDeck((v) => !v)}
              className={`inline-flex h-9 items-center gap-2 rounded-lg px-2.5 text-[13px] transition hover:bg-white/[0.06] hover:text-[var(--ink-primary)] ${
                isPlaying || showAudioDeck ? "text-[var(--ink-primary)]" : "text-[var(--ink-secondary)]"
              }`}
              title="Show / hide meeting audio player"
            >
              <Volume2 className="h-4 w-4" />
              <span className="hidden sm:inline">
                {isPlaying
                  ? formatWallClock(session.startedAt + currentOriginalTimeSec * 1000)
                  : "Listen"}
              </span>
            </button>
          )}

          <LiquidHeartButton
            liked={session.tags.includes("starred")}
            onToggle={() => {
              const hasStar = session.tags.includes("starred");
              const nextTags = hasStar
                ? session.tags.filter((t) => t !== "starred")
                : [...session.tags, "starred"];
              void onUpdateSession({ ...session, tags: nextTags, updatedAt: Date.now() });
            }}
          />

          <div ref={downloadMenuRef} className="relative flex">
            <button
              type="button"
              disabled={Boolean(downloadLabel)}
              onClick={hasSavedAudio ? handleDownloadAudio : handleExportSession}
              className="inline-flex h-9 items-center gap-2 rounded-l-lg pr-1.5 pl-2.5 text-[13px] text-[var(--ink-secondary)] transition hover:bg-white/[0.06] hover:text-[var(--ink-primary)] disabled:opacity-70"
              title={hasSavedAudio ? "Download the full recording" : "Download notes and transcript"}
              aria-label={hasSavedAudio ? "Download audio" : "Download notes"}
            >
              {downloadLabel ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-brass)]" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              <span className="hidden sm:inline">
                {downloadLabel ?? (hasSavedAudio ? "Download audio" : "Download notes")}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setDownloadMenuOpen((v) => !v)}
              aria-label="More download options"
              aria-expanded={downloadMenuOpen}
              aria-haspopup="menu"
              className="inline-flex h-9 w-6 items-center justify-center rounded-r-lg text-[var(--ink-muted)] transition hover:bg-white/[0.06] hover:text-[var(--ink-primary)]"
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
            {downloadMenuOpen && (
              <div
                role="menu"
                className="absolute top-full right-0 z-40 mt-1.5 w-[290px] max-w-[calc(100vw-32px)] rounded-xl border border-[var(--hairline-strong)] bg-[#171614] p-1.5 shadow-[0_18px_50px_rgba(0,0,0,0.85)]"
              >
                {(
                  [
                    {
                      key: "full",
                      icon: Volume2,
                      title: "Full recording",
                      hint: "One file with everyone's voice",
                      run: handleDownloadAudio,
                      off: !hasSavedAudio,
                    },
                    {
                      key: "parts",
                      icon: Package,
                      title: "Audio parts",
                      hint: audioStats?.chunks
                        ? `${audioStats.chunks} small files in a zip · ${formatBytes(audioStats.bytes)}`
                        : "The original small files, zipped",
                      run: handleDownloadChunks,
                      off: !hasSavedAudio,
                    },
                    {
                      key: "notes",
                      icon: FileText,
                      title: "Notes and transcript",
                      hint: "Markdown text file",
                      run: handleExportSession,
                      off: false,
                    },
                  ] as const
                ).map((o) => (
                  <button
                    key={o.key}
                    type="button"
                    role="menuitem"
                    disabled={o.off || Boolean(downloadLabel)}
                    onClick={o.run}
                    className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition hover:bg-white/[0.06] disabled:pointer-events-none disabled:opacity-40"
                  >
                    <o.icon className="h-4 w-4 shrink-0 text-[var(--accent-brass)]" />
                    <span className="min-w-0">
                      <span className="block text-[13px] text-[var(--ink-primary)]">{o.title}</span>
                      <span className="block text-[11.5px] text-[var(--ink-muted)]">{o.hint}</span>
                    </span>
                  </button>
                ))}
                {isDesktop && hasSavedAudio && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setDownloadMenuOpen(false);
                      desktopBridge.revealInFolder({ sessionId: session.id }).catch((err) =>
                        setDownloadNote({ ok: false, text: String(err) })
                      );
                    }}
                    className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-[13px] text-[var(--ink-primary)] transition hover:bg-white/[0.06]"
                  >
                    <FolderOpen className="h-4 w-4 shrink-0 text-[var(--accent-brass)]" />
                    Show saved audio files
                  </button>
                )}
                <div className="mt-1 border-t border-[var(--hairline)] px-2.5 pt-2 pb-1 text-[11.5px] leading-snug text-[var(--ink-muted)]">
                  {!audioStats || audioStats.chunks === 0
                    ? hasSavedAudio
                      ? "Audio is in the cloud, not on this device yet."
                      : "No audio saved for this meeting."
                    : !cloudConnected
                      ? "Audio saved on this device. Sign in under Settings to back it up."
                      : audioStats.uploaded >= audioStats.chunks
                        ? "Audio saved on this device and in the cloud."
                        : `Audio saved on this device. ${audioStats.uploaded} of ${audioStats.chunks} parts in the cloud so far.`}
                </div>
              </div>
            )}
          </div>

          <HoldToConfirmButton
            holdMs={650}
            idleLabel=""
            holdingLabel="Keep holding"
            icon={<Trash2 className="h-4 w-4" />}
            onConfirm={() => onDeleteSession(session.id)}
            title="Delete this meeting"
            className="inline-flex h-9 items-center gap-1 rounded-lg px-2.5 text-[13px] text-[var(--ink-muted)] hover:bg-white/[0.06] hover:text-[var(--accent-record)]"
          />
        </div>

        {/* Mobile Quick Meetings Switcher Dropdown */}
        {pickerOpen && allSessions.length > 0 && onSelectSession && (
          <div className="absolute top-full right-3 left-3 z-30 mt-1 max-h-[55vh] overflow-y-auto rounded-xl border border-[var(--hairline-strong)] bg-[#171614] p-2 shadow-[0_18px_50px_rgba(0,0,0,0.85)] md:hidden">
            <div className="px-2 py-1 text-[11px] font-medium text-[var(--ink-muted)]">
              All meetings ({allSessions.length})
            </div>
            <div className="mt-1 space-y-0.5">
              {allSessions.map((s) => {
                const active = s.id === session.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      onSelectSession(s.id);
                      setPickerOpen(false);
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition ${
                      active
                        ? "bg-white/[0.1] text-[var(--ink-primary)]"
                        : "text-[var(--ink-secondary)] hover:bg-white/[0.04]"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium text-[var(--ink-primary)]">
                        {s.title}
                      </div>
                      <div className="text-[11px] text-[var(--ink-muted)]">
                        {formatRelativeDay(s.startedAt)}
                        {s.durationSec > 0 ? ` · ${Math.max(1, Math.round(s.durationSec / 60))}m` : ""}
                      </div>
                    </div>
                    {active && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-brass)]" />}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Main Calm Scrollable Document Sheet */}
      <div
        className="flex-1 overflow-y-auto px-5 pt-2 pb-44 sm:px-10 md:pb-32"
        onWheel={() => (lastManualScrollRef.current = Date.now())}
        onTouchMove={() => (lastManualScrollRef.current = Date.now())}
      >
        <article className="mx-auto max-w-[700px]">
          {/* Editorial Serif Title (Click to Rename) */}
          {editingTitle ? (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (titleDraft.trim()) {
                  await onUpdateSession({
                    ...session,
                    title: titleDraft.trim(),
                    updatedAt: Date.now(),
                  });
                }
                setEditingTitle(false);
              }}
            >
              <input
                autoFocus
                value={titleDraft}
                onBlur={async () => {
                  if (titleDraft.trim() && titleDraft.trim() !== session.title) {
                    await onUpdateSession({
                      ...session,
                      title: titleDraft.trim(),
                      updatedAt: Date.now(),
                    });
                  }
                  setEditingTitle(false);
                }}
                onChange={(e) => setTitleDraft(e.target.value)}
                className="font-editorial w-full border-b border-[var(--hairline-strong)] bg-transparent pb-1 text-[30px] font-normal leading-tight tracking-[-0.02em] text-[var(--ink-primary)] outline-none sm:text-[34px]"
              />
            </form>
          ) : (
            <h1
              onClick={() => {
                setTitleDraft(session.title);
                setEditingTitle(true);
              }}
              className="font-editorial cursor-text text-[30px] font-normal leading-[1.16] tracking-[-0.02em] text-[var(--ink-primary)] transition hover:opacity-85 sm:text-[34px]"
              title="Click to rename"
            >
              {session.title}
            </h1>
          )}

          {/* Clean Wispr-Flow Pill Badges Row (Yesterday · 14m · + Add tag) */}
          <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-[var(--ink-muted)]">
            <span>
              {formatRelativeDay(session.startedAt)}
            </span>

            {isRecordingThisSession ? (
              <span className="inline-flex items-center gap-1.5 text-[var(--accent-record)]">
                <span className="animate-rec-led h-1.5 w-1.5 rounded-full bg-[var(--accent-record)]" />
                Recording · {formatMmSs(elapsedSec)}
              </span>
            ) : isPausedThisSession ? (
              <span className="inline-flex items-center gap-1.5 text-[var(--accent-brass)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-brass)]" />
                Paused · {formatMmSs(elapsedSec)}
              </span>
            ) : displayDurationMin ? (
              <span>
                {displayDurationMin} min
              </span>
            ) : null}

            {session.tags.filter((tag) => tag !== "starred").map((tag) => (
              <span
                key={tag}
                className="group inline-flex items-center gap-1"
              >
                <span>#{tag}</span>
                <button
                  type="button"
                  onClick={() => handleRemoveTag(tag)}
                  className="opacity-0 transition group-hover:opacity-100 hover:text-[var(--ink-primary)] focus:opacity-100"
                  aria-label={`Remove tag ${tag}`}
                >
                  ×
                </button>
              </span>
            ))}

            {addingTag ? (
              <form onSubmit={handleAddTag} className="inline-flex items-center gap-1">
                <input
                  autoFocus
                  value={tagDraft}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onBlur={() => setAddingTag(false)}
                  placeholder="tag name…"
                  className="w-24 rounded-lg border border-[var(--hairline-strong)] bg-black/40 px-2 py-0.5 text-[12px] text-[var(--ink-primary)] outline-none"
                />
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setAddingTag(true)}
                className="transition hover:text-[var(--ink-primary)]"
              >
                Add tag
              </button>
            )}
          </div>

          {/* Clean 3-Tab Strip with Spring-Gliding Underline (Tab Pill Glide!) */}
          <div
            ref={tabStripRef}
            className="relative mt-6 flex items-center gap-6 border-b border-[var(--hairline)] text-[14.5px]"
          >
            <SlidingTabIndicator
              containerRef={tabStripRef}
              activeSelector='[data-active="true"]'
              depKey={`${activeTab}-${Boolean(session.summary)}`}
              variant="underline"
            />
            {(
              [
                {
                  id: "thoughts" as const,
                  label: "Notes",
                  dot: Boolean(session.notes?.trim()),
                },
                {
                  id: "transcript" as const,
                  label: "Transcript",
                  dot: false,
                },
                {
                  id: "summary" as const,
                  label: "Summary",
                  dot: Boolean(session.summary),
                },
              ] as const
            ).map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-active={active ? "true" : "false"}
                  onClick={() => {
                    setActiveTab(tab.id);
                    if (
                      tab.id === "summary" &&
                      !session.summary &&
                      segments.length > 0 &&
                      isSummarizingId !== session.id
                    ) {
                      onSummarizeSession(session, segments);
                    }
                  }}
                  className={`relative pb-2.5 transition-colors ${
                    active
                      ? "font-medium text-[var(--ink-primary)]"
                      : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5">
                    {tab.id === "summary" && isSummarizingId === session.id && (
                      <Loader2 className="h-3 w-3 animate-spin text-[var(--accent-brass)]" />
                    )}
                    <span>{tab.label}</span>
                    {tab.dot && !active && (
                      <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-brass)]/70" />
                    )}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Quiet Slim Progress Strip (ONLY while transcribing / offline / error — never overwhelming!) */}
          {!isRecordingThisSession && (sessionPendingChunks > 0 || isSummarizingId === session.id || checkShare !== null) && (
            <div className="mt-4 rounded-xl border border-[var(--accent-brass)]/30 bg-[var(--accent-brass-soft)] px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-2 text-[12px] text-[var(--ink-primary)]">
                <div className="flex items-center gap-2">
                  {!isOnline && pendingChunks > 0 ? (
                    <WifiOff className="h-3.5 w-3.5 shrink-0 text-[var(--accent-brass)]" />
                  ) : (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-brass)]" />
                  )}
                  <span>
                    {!isOnline
                      ? `Offline — ${sessionPendingChunks} saved part(s) will transcribe automatically once online.`
                      : isSummarizingId === session.id
                        ? summarizingMode === "deep"
                          ? "Writing full meeting notes…"
                          : "Writing a crisp summary…"
                        : checkShare !== null
                          ? "Writing the final transcript from the whole recording…"
                        : transcribeStepLabel ||
                          `Writing transcript (${sessionPendingChunks} part${
                            sessionPendingChunks === 1 ? "" : "s"
                          } left)…`}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {isOnline && sessionPendingChunks > 0 && queueEtaSec > 0 && (
                    <span className="font-mono-tech text-[11px] text-[var(--accent-brass)]">
                      ~{queueEtaSec < 60 ? `${Math.max(3, queueEtaSec)}s` : `${Math.round(queueEtaSec / 60)}m`}
                    </span>
                  )}
                  {onRetryQueue && isOnline && sessionPendingChunks > 0 && (
                    <button
                      type="button"
                      onClick={onRetryQueue}
                      className="text-[11px] text-[var(--ink-secondary)] underline hover:text-[var(--ink-primary)]"
                    >
                      Retry
                    </button>
                  )}
                </div>
              </div>
              {isOnline && (
                <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-black/35">
                  <div
                    className="h-full rounded-full bg-[var(--accent-brass)] transition-all duration-300"
                    style={{
                      width: `${
                        isSummarizingId === session.id
                          ? 88
                          : checkShare !== null
                            ? Math.round(8 + checkShare * 80)
                          : Math.min(95, Math.max(14, queueProgressPct))
                      }%`,
                    }}
                  />
                </div>
              )}
            </div>
          )}

          {transcribeError && (
            <div className="mt-4 flex items-center justify-between gap-2 rounded-xl border border-[var(--accent-record)]/40 bg-[var(--accent-record)]/10 px-3.5 py-2.5 text-[12px] text-[var(--ink-primary)]">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--accent-record)]" />
                <span>{transcribeError}</span>
              </div>
              {onRetryQueue && (
                <button
                  type="button"
                  onClick={onRetryQueue}
                  className="shrink-0 rounded-md bg-[var(--accent-record)] px-2.5 py-1 text-[11px] font-medium text-white"
                >
                  Retry
                </button>
              )}
            </div>
          )}

          {/* Slim Compact Audio Player Deck (Shown cleanly when playing or toggled via Audio button) */}
          {downloadingCloudAudio && !audioUrl && (
            <div className="mt-4 flex items-center gap-2 rounded-xl border border-[var(--hairline)] bg-white/[0.02] px-3.5 py-2 text-[12px] text-[var(--ink-secondary)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-brass)]" />
              <span>Syncing audio recording from your other device…</span>
            </div>
          )}

          {(downloadNote || audioLoadError) && (
            <div
              role="status"
              className={`mt-4 flex items-center gap-2 rounded-xl border px-3.5 py-2 text-[12px] ${
                downloadNote?.ok
                  ? "border-[var(--hairline)] bg-white/[0.02] text-[var(--ink-secondary)]"
                  : "border-[var(--accent-record)]/40 bg-[var(--accent-record)]/10 text-[var(--ink-primary)]"
              }`}
            >
              {downloadNote?.ok ? (
                <Check className="h-3.5 w-3.5 shrink-0 text-[#79B487]" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--accent-record)]" />
              )}
              <span className="min-w-0 flex-1 break-words">{downloadNote?.text ?? audioLoadError}</span>
              {downloadNote?.file?.path && (
                <button
                  type="button"
                  onClick={() =>
                    desktopBridge.revealInFolder({ path: downloadNote.file?.path }).catch(() => {})
                  }
                  className="shrink-0 text-[var(--accent-brass)] hover:underline"
                >
                  Show in folder
                </button>
              )}
              <button
                type="button"
                aria-label="Dismiss"
                onClick={() => {
                  setDownloadNote(null);
                  setAudioLoadError(null);
                }}
                className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {showAudioDeck && audioUrl && stitchedAudio && (
            <div className="animate-disclosure-in mt-4 flex flex-wrap items-center gap-2.5 rounded-xl border border-[var(--hairline-strong)] bg-[#141311] px-3.5 py-2">
              <button
                type="button"
                onClick={handleTogglePlay}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--ink-primary)] text-[#0D0C0B] transition hover:opacity-90"
                aria-label={isPlaying ? "Pause audio" : "Play audio"}
              >
                {isPlaying ? <Pause className="h-3 w-3" /> : <Play className="ml-0.5 h-3 w-3 fill-current" />}
              </button>

              <div className="flex min-w-[160px] flex-1 items-center gap-2">
                <span
                  className="font-mono-tech shrink-0 text-[10.5px] text-[var(--ink-secondary)]"
                  title="Local clock time at current playhead"
                >
                  {formatWallClock(session.startedAt + currentOriginalTimeSec * 1000)}
                </span>
                <input
                  type="range"
                  min={0}
                  max={Math.max(1, audioDuration)}
                  step={0.05}
                  value={Math.min(audioTime, Math.max(1, audioDuration))}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (audioUrls.length > 1 && stitchedAudio.chunkOffsets.length > 0) {
                      const idx = stitchedAudio.chunkOffsets.findIndex(
                        (c) => val >= c.playbackStartSec && val <= c.playbackStartSec + c.durationSec
                      );
                      const targetIdx = idx >= 0 ? idx : stitchedAudio.chunkOffsets.length - 1;
                      const delta = Math.max(0, val - stitchedAudio.chunkOffsets[targetIdx].playbackStartSec);
                      if (targetIdx !== activeAudioIdx) {
                        pendingSeekSecRef.current = delta;
                        setActiveAudioIdx(targetIdx);
                      } else if (audioRef.current) {
                        audioRef.current.currentTime = delta;
                      }
                    } else if (audioRef.current) {
                      audioRef.current.currentTime = val;
                    }
                    setAudioTime(val);
                  }}
                  className="h-1 flex-1 cursor-pointer accent-[#D99B52]"
                />
                <span
                  className="font-mono-tech shrink-0 text-[10.5px] text-[var(--ink-muted)]"
                  title="Local clock end time"
                >
                  {formatWallClock(session.startedAt + audioEndOriginalSec * 1000)}
                </span>
              </div>

              {/* Speed toggle: 1x -> 1.5x -> 2x */}
              <button
                type="button"
                onClick={() =>
                  setPlaybackRate((r) => (r === 1 ? 1.5 : r === 1.5 ? 2 : 1))
                }
                className="rounded-md border border-[var(--hairline)] px-1.5 py-0.5 font-mono-tech text-[10px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                title="Playback speed"
              >
                {playbackRate}×
              </button>

              {stitchedAudio.hasDualChannels && (
                <div
                  className="flex items-center gap-0.5 rounded-md border border-[var(--hairline)] p-0.5 font-mono-tech text-[9.5px]"
                  title="Switch between Both (Mic + System), System Call audio only, or Your Mic only"
                >
                  {(
                    [
                      ...(!stitchedAudio.segmentBlobs ? [{ id: "mix", label: "Both" }] : []),
                      { id: "others", label: "Call" },
                      { id: "me", label: "Me" },
                    ] as Array<{ id: AudioPlaybackTrack; label: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setAudioTrack(opt.id)}
                      className={`rounded px-1.5 py-0.5 transition ${
                        stitchedAudio.activeTrack === opt.id
                          ? "bg-white/[0.14] text-[var(--ink-primary)]"
                          : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ==================== TAB 1: MY THOUGHTS ==================== */}
          {activeTab === "thoughts" && (
            <section className="animate-view-enter mt-6">
              <div className="flex items-center justify-between text-[12px] text-[var(--ink-muted)]">
                <span>Jot down your own ideas, reminders, or follow-ups for this meeting.</span>
                <span className="text-[11px] text-[var(--ink-secondary)]">
                  {notesSaveState === "saving"
                    ? "Saving…"
                    : notesSaveState === "saved"
                      ? "Saved"
                      : ""}
                </span>
              </div>
              <textarea
                value={notesDraft}
                onChange={(e) => handleNotesChange(e.target.value)}
                rows={12}
                placeholder="Write anything. Fennec uses it in the summary too."
                className="mt-3 w-full resize-y rounded-2xl border border-[var(--hairline)] bg-white/[0.025] p-4 text-[15px] leading-[1.7] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] outline-none focus:border-[var(--hairline-strong)]"
              />
            </section>
          )}

          {/* ==================== TAB 2: TRANSCRIPT (WISPR FLOW CHAT BUBBLES!) ==================== */}
          {activeTab === "transcript" && (
            <section className="animate-view-enter mt-5">
              {/* Quiet Speaker Filter Bar (only shown if 2+ speakers exist) */}
              {uniqueSpeakers.length > 1 && (
                <div className="mb-4 flex flex-wrap items-center gap-1.5 text-[12px]">
                  <button
                    type="button"
                    onClick={() => setSpeakerFilter("all")}
                    className={`rounded-full px-2.5 py-0.5 transition ${
                      speakerFilter === "all"
                        ? "bg-white/[0.11] font-medium text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                    }`}
                  >
                    All speakers
                  </button>
                  {uniqueSpeakers.map(([base, display]) => (
                    <button
                      key={base}
                      type="button"
                      onClick={() => setSpeakerFilter(base)}
                      className={`rounded-full px-2.5 py-0.5 transition ${
                        speakerFilter === base
                          ? `bg-white/[0.1] font-medium ${speakerColorClass(display)}`
                          : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                      }`}
                    >
                      {display}
                    </button>
                  ))}
                </div>
              )}

              {!isRecordingThisSession && checkShare === null && sessionPendingChunks === 0 && segments.length > 0 && (
                <div className="mb-4 flex items-center gap-4 text-[12.5px]">
                  <button
                    type="button"
                    onClick={() => onCheckMeeting(session.id)}
                    title="Listens to the whole recording again and writes it from there"
                    className={
                      isFinal
                        ? "text-[var(--ink-muted)] transition hover:text-[var(--ink-secondary)]"
                        : "rounded-full border border-[var(--hairline-strong)] px-3 py-1 text-[var(--ink-primary)] transition hover:bg-white/[0.05]"
                    }
                  >
                    {isFinal ? "Write again" : "Improve transcript"}
                  </button>
                  {isFinal && hasFirstVersion && (
                    <button
                      type="button"
                      onClick={() => onRestoreLive(session.id)}
                      className="text-[var(--ink-muted)] transition hover:text-[var(--ink-secondary)]"
                    >
                      Go back to the live version
                    </button>
                  )}
                </div>
              )}

              {/* Inline Speaker Rename Bar */}
              {renamingSpeaker && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleRenameSpeaker(renamingSpeaker, renameDraft);
                  }}
                  className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-[#D99B52]/35 bg-[#D99B52]/10 px-3 py-2 text-[12px]"
                >
                  <span className="text-[11.5px] font-medium text-[#F5DFB8]">
                    Rename {renamingSpeaker}:
                  </span>
                  <input
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    placeholder="e.g. Me, Rahul, Priya…"
                    className="min-w-[140px] flex-1 rounded-lg border border-[var(--hairline-strong)] bg-[#0D0C0B] px-2.5 py-1 text-[12px] text-[var(--ink-primary)] outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => handleRenameSpeaker(renamingSpeaker, "Me")}
                    className="rounded-lg border border-[var(--hairline-strong)] px-2 py-1 text-[11px] text-[var(--ink-primary)] hover:bg-white/[0.08]"
                  >
                    That&apos;s Me
                  </button>
                  <button
                    type="submit"
                    className="rounded-lg bg-[#D99B52] px-2.5 py-1 text-[11px] font-semibold text-[#0D0C0B]"
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => setRenamingSpeaker(null)}
                    className="px-1.5 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  >
                    Cancel
                  </button>
                </form>
              )}

              {onRomanizeLines && unromanizedLines.length > 0 && !isRecordingThisSession && (
                <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--hairline-strong)] bg-white/[0.03] px-4 py-3 text-[13px] text-[var(--ink-secondary)]">
                  <span>
                    {unromanizedLines.length} {unromanizedLines.length === 1 ? "line is" : "lines are"} not in
                    English letters.
                  </span>
                  <button
                    type="button"
                    disabled={isRomanizing}
                    onClick={async () => {
                      setIsRomanizing(true);
                      try {
                        await onRomanizeLines(unromanizedLines);
                      } finally {
                        setIsRomanizing(false);
                      }
                    }}
                    className="rounded-lg bg-[#D99B52] px-3 py-1.5 text-[12px] font-semibold text-[#0D0C0B] disabled:opacity-60"
                  >
                    {isRomanizing ? "Converting…" : "Convert"}
                  </button>
                </div>
              )}

              {/* Wispr-Flow Clean Speaker Bubbles */}
              <div className="space-y-4">
                {visibleSegments.length === 0 && !liveInterimText ? (
                  <div className="py-16 text-center text-[14px] text-[var(--ink-secondary)]">
                    {isRecordingThisSession
                      ? "Listening. Words appear here as people talk."
                      : isPausedThisSession
                        ? "Paused."
                        : sessionPendingChunks > 0
                          ? "Writing the transcript…"
                          : "Nothing was said yet."}
                  </div>
                ) : (
                  transcriptBlocks.map((lines, blockIdx) => (
                    <TranscriptBlock
                      key={blockIdx}
                      lineCount={lines.length}
                      initiallyVisible={blockIdx === 0}
                      pinned={lines.some((l) => l.id === activePlayingSegmentId || l.id === editingSegId)}
                      render={() =>
                        lines.map((seg) => {
                          const baseSpeaker = getBaseSpeakerLabel(seg);
                          const displaySpeaker = resolveDisplaySpeaker(seg);
                          const isEditing = editingSegId === seg.id;
                          const isActiveBubble = activePlayingSegmentId === seg.id;
                          const words = resolvedWordsMap.get(seg.id) ?? [];

                          return (
                            <TranscriptBubbleRow
                              key={seg.id}
                              seg={seg}
                              sessionStartedAt={session.startedAt}
                              baseSpeaker={baseSpeaker}
                              displaySpeaker={displaySpeaker}
                              hasAudio={Boolean(stitchedAudio)}
                              isActiveBubble={isActiveBubble}
                              activeTimeSec={isActiveBubble ? currentOriginalTimeSec : -1}
                              isEditing={isEditing}
                              segDraft={isEditing ? segDraft : ""}
                              isCopied={copiedId === seg.id}
                              words={words}
                              onRegisterRef={registerBubbleRef}
                              onStartRenameSpeaker={handleStartRenameSpeaker}
                              onPlayVoice={handlePlayExactVoice}
                              onCopyLine={handleCopy}
                              onStartEdit={handleStartEditSeg}
                              onDraftChange={setSegDraft}
                              onSaveEdit={handleSaveEditSeg}
                              onCancelEdit={handleCancelEditSeg}
                              onDeleteLine={onDeleteSegment}
                            />
                          );
                        })
                      }
                    />
                  ))
                )}

                {/* Live Interim Bubble (flows smoothly at the end of the transcript!) */}
                {isRecordingThisSession && liveInterimText && (
                  <p className="max-w-[650px] px-1 text-[15px] leading-[1.7] whitespace-pre-line text-[var(--ink-muted)]">
                    {liveInterimText}
                  </p>
                )}

                <div ref={transcriptEndRef} />
              </div>
            </section>
          )}

          {/* ==================== TAB 3: SUMMARY & ACTIONS ==================== */}
          {activeTab === "summary" && (
            <section className="animate-view-enter mt-6 space-y-6">
              {isSummarizingId === session.id && !session.summary ? (
                <div className="flex items-center gap-3 rounded-2xl border border-[var(--hairline)] bg-white/[0.025] p-6 text-[13.5px] text-[var(--ink-secondary)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-brass)]" />
                  <span>Writing a clear summary and extracting action items…</span>
                </div>
              ) : session.summary ? (
                <>
                  {/* Executive Summary Card */}
                  <div className="rounded-2xl border border-[var(--hairline)] bg-white/[0.025] p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[12px] font-medium text-[var(--accent-brass)]">
                        Overview
                      </span>
                      <div className="flex items-center gap-2">
                        {!(
                          (session.summary.topics && session.summary.topics.length > 0) ||
                          (session.summary.decisions && session.summary.decisions.length > 0)
                        ) && (
                          <button
                            type="button"
                            disabled={isSummarizingId === session.id}
                            onClick={() => onSummarizeSession(session, segments, "deep")}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-brass)]/40 bg-[var(--accent-brass-soft)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--ink-primary)] hover:brightness-110 disabled:opacity-40"
                          >
                            <Sparkles className="h-3 w-3 text-[var(--accent-brass)]" />
                            Expand Full Notes
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isSummarizingId === session.id}
                          onClick={() =>
                            onSummarizeSession(
                              session,
                              segments,
                              session.summary?.topics?.length ? "deep" : "quick"
                            )
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--hairline)] px-2 py-1 text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                        >
                          <RefreshCw
                            className={`h-3 w-3 ${isSummarizingId === session.id ? "animate-spin" : ""}`}
                          />
                          Refresh
                        </button>
                      </div>
                    </div>

                    <p className="mt-2.5 text-[15px] leading-[1.7] text-[var(--ink-primary)]">
                      {session.summary.overview}
                    </p>
                  </div>

                  {/* Interactive Action Items */}
                  <div className="rounded-2xl border border-[var(--hairline)] bg-white/[0.025] p-5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] font-medium text-[var(--accent-brass)]">
                        Action Items ({session.summary.actionItems.filter((a) => !a.done).length} open)
                      </span>
                      <div className="flex items-center gap-2">
                        {session.summary.actionItems.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              const lines = session.summary!.actionItems
                                .map((a) => `${a.done ? "[x]" : "[ ]"} ${a.owner}: ${a.task}`)
                                .join("\n");
                              handleCopy("all-actions", lines);
                            }}
                            className="inline-flex items-center gap-1 text-[11.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                          >
                            {copiedId === "all-actions" ? (
                              <>
                                <Check className="h-3 w-3 text-[#79B487]" />
                                Copied
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                Copy all
                              </>
                            )}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setAddingAction((v) => !v)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--hairline)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                        >
                          <Plus className="h-3 w-3" />
                          Add
                        </button>
                      </div>
                    </div>

                    {addingAction && (
                      <form onSubmit={handleAddCustomActionItem} className="mt-3 flex gap-2">
                        <input
                          autoFocus
                          value={newActionText}
                          onChange={(e) => setNewActionText(e.target.value)}
                          placeholder="Add a follow-up task…"
                          className="flex-1 rounded-lg border border-[var(--hairline-strong)] bg-black/35 px-3 py-1.5 text-[13px] text-[var(--ink-primary)] outline-none"
                        />
                        <button
                          type="submit"
                          className="rounded-lg bg-[var(--ink-primary)] px-3 py-1.5 text-[12px] font-semibold text-[#0D0C0B]"
                        >
                          Add
                        </button>
                      </form>
                    )}

                    {session.summary.actionItems.length === 0 ? (
                      <p className="mt-2.5 text-[13px] text-[var(--ink-muted)]">
                        No action items extracted yet. Click Add above or ask Fennec below.
                      </p>
                    ) : (
                      <div className="mt-3 space-y-2.5">
                        {session.summary.actionItems.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => handleToggleActionItem(item.id)}
                            className="group flex w-full items-start gap-2.5 text-left text-[14px] leading-relaxed"
                          >
                            <span
                              className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border transition ${
                                item.done
                                  ? "border-[#79B487] bg-[#79B487] text-[#0D0C0B]"
                                  : "border-[var(--hairline-strong)] group-hover:border-[var(--ink-secondary)]"
                              }`}
                            >
                              {item.done && <Check className="h-3 w-3 stroke-[3]" />}
                            </span>
                            <span
                              className={
                                item.done
                                  ? "text-[var(--ink-muted)] line-through"
                                  : "text-[var(--ink-primary)]"
                              }
                            >
                              <span
                                className={`mr-1.5 text-[12px] font-medium ${speakerColorClass(
                                  item.owner
                                )}`}
                              >
                                {item.owner}
                              </span>
                              {item.task}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Key Takeaways */}
                  {session.summary.keyPoints.length > 0 && (
                    <div>
                      <div className="text-[12px] font-medium text-[var(--ink-secondary)]">
                        Key Takeaways
                      </div>
                      <ul className="mt-2.5 space-y-2 text-[14px] leading-relaxed text-[var(--ink-body)]">
                        {session.summary.keyPoints.map((kp, i) => (
                          <li key={i} className="flex gap-2.5">
                            <span className="select-none text-[var(--accent-brass)]">•</span>
                            <span>{kp}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Decisions */}
                  {session.summary.decisions && session.summary.decisions.length > 0 && (
                    <div>
                      <div className="text-[12px] font-medium text-[#79B487]">Decisions</div>
                      <ul className="mt-2.5 space-y-1.5 text-[14px] leading-relaxed text-[var(--ink-body)]">
                        {session.summary.decisions.map((dec, i) => (
                          <li key={i} className="flex gap-2">
                            <span className="select-none text-[#79B487]">✓</span>
                            <span>{dec}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Clickable Discussion Chapters (Jump Straight to Transcript + Exact Audio!) */}
                  {session.summary.topics && session.summary.topics.length > 0 && (
                    <div>
                      <div className="text-[12px] font-medium text-[var(--ink-secondary)]">
                        Chapters
                      </div>
                      <div className="mt-2.5 space-y-2.5">
                        {session.summary.topics.map((topic, idx) => {
                          const sec = parseTimestampToSec(topic.timestamp);
                          return (
                            <div
                              key={idx}
                              className="rounded-xl border border-[var(--hairline)] bg-white/[0.02] p-3.5"
                            >
                              <div className="flex items-center gap-2 text-[13.5px] font-medium text-[var(--ink-primary)]">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setActiveTab("transcript");
                                    if (sec !== null && stitchedAudio) {
                                      handlePlayExactVoice(sec);
                                    }
                                  }}
                                  className="rounded bg-[var(--accent-brass-soft)] px-1.5 py-0.5 font-mono-tech text-[10.5px] text-[var(--accent-brass)] hover:brightness-110"
                                  title="Jump to this moment in audio"
                                >
                                  {sec !== null
                                    ? formatWallClock(session.startedAt + sec * 1000, false)
                                    : topic.timestamp}
                                </button>
                                <span>{topic.heading}</span>
                              </div>
                              <ul className="mt-2 space-y-1 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                                {topic.bullets.map((b, bi) => (
                                  <li key={bi} className="flex gap-2">
                                    <span className="select-none opacity-50">·</span>
                                    <span>{b}</span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* One-Click Actions Strip */}
                  {onRunMeetingAction && segments.length > 0 && (
                    <div className="pt-2">
                      <div className="text-[12px] font-medium text-[var(--ink-secondary)]">
                        Take action on this meeting
                      </div>
                      <div className="mt-2.5 flex flex-wrap gap-2">
                        {QUICK_ACTIONS.map((act) => (
                          <button
                            key={act.id}
                            type="button"
                            disabled={Boolean(actionRunningLabel)}
                            onClick={() => handleTriggerAction(act.label, act.prompt)}
                            className="rounded-full border border-[var(--hairline-strong)] bg-white/[0.03] px-3.5 py-1.5 text-[12.5px] text-[var(--ink-primary)] transition hover:border-[var(--accent-brass)]/50 hover:bg-[var(--accent-brass-soft)] disabled:opacity-40"
                          >
                            {act.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              ) : isSummarizingId === session.id ? (
                <div className="rounded-2xl border border-[var(--hairline-strong)] bg-white/[0.025] p-6">
                  <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--accent-brass)]">
                    <Sparkles className="h-3.5 w-3.5 animate-pulse" />
                    <span>
                      {summarizingMode === "deep"
                        ? "Building chapters, decisions & action items…"
                        : "Drafting crisp summary & next steps…"}
                    </span>
                  </div>
                  <SkeletonHandoff rows={5} />
                </div>
              ) : (
                <div className="rounded-2xl border border-[var(--hairline)] bg-white/[0.025] p-6 text-center">
                  <div className="text-[15px] font-medium text-[var(--ink-primary)]">
                    No summary yet
                  </div>
                  <p className="mt-1 text-[13px] text-[var(--ink-secondary)]">
                    Generate a crisp overview with action items in seconds.
                  </p>
                  <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
                    <ProgressActionButton
                      busy={isSummarizingId === session.id && summarizingMode !== "deep"}
                      disabled={segments.length === 0 || isSummarizingId === session.id}
                      onClick={() => onSummarizeSession(session, segments, "quick")}
                      idleLabel="Write Summary"
                      busyLabel="Writing…"
                      icon={<Sparkles className="h-3.5 w-3.5" />}
                      className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full bg-[var(--ink-primary)] px-4 py-2 text-[12.5px] font-semibold text-[#0D0C0B] hover:opacity-90 disabled:opacity-40"
                    />
                    <ProgressActionButton
                      busy={isSummarizingId === session.id && summarizingMode === "deep"}
                      disabled={segments.length === 0 || isSummarizingId === session.id}
                      onClick={() => onSummarizeSession(session, segments, "deep")}
                      idleLabel="Full Notes & Chapters"
                      busyLabel="Building notes…"
                      className="min-h-[38px] rounded-full border border-[var(--hairline-strong)] px-4 py-2 text-[12.5px] text-[var(--ink-primary)] hover:bg-white/[0.06] disabled:opacity-40"
                    />
                  </div>
                </div>
              )}
            </section>
          )}
        </article>
      </div>

      {/* ==================== PERSISTENT WISPR-FLOW FLOATING BOTTOM BAR ==================== */}
      <div className="pointer-events-none fixed right-0 bottom-[74px] left-0 z-20 px-3 sm:px-6 md:bottom-4 md:left-[272px]">
        <div className="pointer-events-auto mx-auto max-w-[700px]">
          {/* Inline AI Action Output Card (Follow-up email / Q&A answer — ready to copy or save!) */}
          {(actionRunningLabel || actionResult || actionError) && (
            <div className="animate-disclosure-in mb-2.5 max-h-[42vh] overflow-y-auto rounded-2xl border border-[var(--hairline-strong)] bg-[#161513] p-4 shadow-[inset_0_1px_0_rgba(255,250,240,0.08),0_18px_48px_rgba(0,0,0,0.78)]">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-[12px] font-medium text-[var(--accent-brass)]">
                  {actionRunningLabel ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>{actionRunningLabel}…</span>
                    </>
                  ) : actionError ? (
                    <span className="text-[var(--accent-record)]">Couldn&apos;t complete action</span>
                  ) : (
                    <>
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>{actionResult?.title}</span>
                    </>
                  )}
                </span>

                <div className="flex items-center gap-1.5">
                  {actionResult && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleCopy("action-result", actionResult.text)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--hairline-strong)] px-2 py-1 text-[11px] text-[var(--ink-primary)] hover:bg-white/[0.08]"
                      >
                        {copiedId === "action-result" ? (
                          <>
                            <Check className="h-3 w-3 text-[#79B487]" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            Copy
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          const combined = [
                            notesDraft.trim(),
                            `${actionResult.title}:\n${actionResult.text}`,
                          ]
                            .filter(Boolean)
                            .join("\n\n");
                          setNotesDraft(combined);
                          await onUpdateSession({
                            ...session,
                            notes: combined,
                            updatedAt: Date.now(),
                          });
                          setActiveTab("thoughts");
                          setActionResult(null);
                        }}
                        className="rounded-lg border border-[var(--hairline)] px-2 py-1 text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                      >
                        Save to Notes
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setActionResult(null);
                      setActionError(null);
                    }}
                    className="rounded-lg p-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                    aria-label="Close result"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {actionError && (
                <p className="mt-2 text-[12.5px] text-[var(--accent-record)]">{actionError}</p>
              )}
              {actionResult && (
                <div className="mt-2.5 whitespace-pre-wrap text-[13.5px] leading-[1.65] text-[var(--ink-primary)]">
                  {actionResult.text}
                </div>
              )}
            </div>
          )}

          {/* Quick Skills Chips Strip (opens cleanly when Ask input is focused) */}
          {askFocused && !actionRunningLabel && segments.length > 0 && onRunMeetingAction && (
            <div className="animate-disclosure-in mb-2 flex flex-wrap gap-1.5 px-1">
              {QUICK_ACTIONS.map((act) => (
                <button
                  key={act.id}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleTriggerAction(act.label, act.prompt)}
                  className="rounded-full border border-[var(--hairline-strong)] bg-[#161513]/95 px-3 py-1 text-[11.5px] text-[var(--ink-secondary)] shadow-md transition hover:border-[var(--accent-brass)]/50 hover:text-[var(--ink-primary)]"
                >
                  {act.label}
                </button>
              ))}
            </div>
          )}

          {/* Bottom Floating Bar: [◉ Resume / ⏸ Pause / ■ Stop] + [Ask anything… | Write a follow-up email] */}
          <div className="flex items-center gap-2">
            {/* Left Pause / Resume / Stop Pill(s) */}
            {isRecordingThisSession || isPausedThisSession ? null : (
              onResumeSession && (
                <button
                  type="button"
                  disabled={isRecordingAny}
                  onClick={() => onResumeSession(session)}
                  className="inline-flex h-12 shrink-0 items-center gap-2.5 rounded-full bg-[#24221F] px-5 text-[14px] font-medium text-[var(--ink-primary)] shadow-[0_8px_28px_rgba(0,0,0,0.6)] transition hover:bg-[#2D2A26] disabled:opacity-45"
                  title="Resume recording and append to this meeting"
                >
                  <span className="h-2.5 w-2.5 rounded-full bg-[var(--accent-record)]" />
                  <span>Continue</span>
                </button>
              )
            )}

            {/* Right Ask Anything + 1-Click Action Pill (EXACT Wispr Flow Bar!) */}
            {onRunMeetingAction && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (askInput.trim()) {
                    handleTriggerAction(askInput.trim(), askInput.trim());
                  }
                }}
                className="flex h-12 min-w-0 flex-1 items-center gap-1.5 rounded-full bg-[#24221F] pr-2 pl-5 shadow-[0_8px_28px_rgba(0,0,0,0.6)]"
              >
                <input
                  value={askInput}
                  onFocus={() => setAskFocused(true)}
                  onBlur={() => setTimeout(() => setAskFocused(false), 180)}
                  onChange={(e) => setAskInput(e.target.value)}
                  placeholder="Ask about this meeting"
                  className="min-w-0 flex-1 bg-transparent text-[14px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] outline-none"
                />

                {askInput.trim() ? (
                  <button
                    type="submit"
                    disabled={Boolean(actionRunningLabel)}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--ink-primary)] text-[#0D0C0B] transition hover:opacity-90 disabled:opacity-40"
                    aria-label="Ask meeting assistant"
                  >
                    {actionRunningLabel ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Send className="h-3.5 w-3.5" />
                    )}
                  </button>
                ) : null}
              </form>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
