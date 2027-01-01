import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FileText,
  Home,
  Loader2,
  Menu,
  NotebookPen,
  Pause,
  Play,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import {
  chooseSummaryDetail,
  containsIndicScript,
  countGeminiApiKeys,
  extractGeminiApiKeys,
  formatSingleSegmentMarkdownLine,
  GEMINI_TRANSCRIBE_LIVE_MODEL,
  GeminiTranscribeLiveSession,
  generateSessionSummary,
  initFirebaseClient,
  isAcousticEchoBleed,
  loadDailyUsage,
  mergeActionItems,
  LocalVoiceLogRepository,
  FirestoreCloudBackend,
  recordUsageEvent,
  resetDailyUsage,
  retimeWords,
  runMeetingAction,
  signInWithEmail,
  signInWithGoogleCredentialTokens,
  signInWithGooglePopup,
  signOutFirebase,
  signUpWithEmail,
  stabilizeTurnSpeakers,
  SyncedVoiceLogRepository,
  TranscriptionRouter,
  watchAuthUser,
  type AudioChunkPayload,
  type CloudSyncReport,
  type DailyUsageSnapshot,
  type FirebaseHandles,
  type FirebaseWebConfig,
  type LocalProviderKeys,
  type PipelinedDictationSession,
  type RecordingMode,
  type RecordingSession,
  type ScratchpadNote,
  type SpeakerChannel,
  type SpeakerRosterEntry,
  type SummaryDetailLevel,
  type TranscriptSegment,
  type UserPreferences,
  type VoiceLogRepository,
  type LiveDictation,
  type TranscriptionResult,
  AccountSync,
  writeFinalTranscript,
  applySetup,
  mayUseProject,
  portableSetup,
  type User,
} from "@voicelog/core";
import {
  audioFileExtension,
  decodeBase64ToBytes,
  decodeChunkTo16k,
  decodeCloudAudioChunkToLocal,
  deleteMeetingAudioForSession,
  encodePcm16BytesToMeetingWav,
  listMeetingAudioChunks,
  saveMeetingAudioChunk,
} from "./adapters/meetingAudioStore";
import { compactAudio } from "./adapters/compactAudio";
import { callEnded, isQuiet, onQuietCall, quietCall } from "./adapters/quietCalls";
import { mixCall } from "./adapters/mixCall";
import { dropFirstVersion, getFirstVersion, keepFirstVersion } from "./adapters/firstVersions";
import { checkDone, checkLater, checkStarted, editedLines, nextCheckDue, rememberEditedLine } from "./adapters/finalChecks";
import { useAppUpdate } from "./adapters/useAppUpdate";
import { fetchLogin, loadRemovedNotes, loadSyncedKeys, rememberRemovedNotes, saveSyncedKeys } from "./adapters/account";
import { isDictationOn, setDictationOn } from "./adapters/dictationSwitch";
import { ViewBoundary } from "./components/ViewBoundary";
import { MeetingPreview } from "./adapters/meetingPreview";
import { formatShortcutLabel } from "./utils/shortcuts";
import { MeetingAudioUploader } from "./adapters/audioUploader";
import { detectDevicePlatform, isTauriDesktop } from "./adapters/platform";
import {
  loadFirebaseConfig,
  loadProviderKeys,
  loadScratchpadNotes,
  loadUserPreferences,
  saveFirebaseConfig,
  saveProviderKeys,
  saveScratchpadNotes,
  saveUserPreferences,
} from "./adapters/settingsStore";
import {
  applyUiPrefsToDocument,
  loadUiPrefs,
  saveUiPrefs,
  type UiCustomizationPrefs,
} from "./adapters/uiPrefsStore";
import { publishAudioLevels } from "./adapters/audioLevelsBus";
import { desktopBridge } from "./adapters/desktopBridge";
import {
  mobileBridge,
  type NativeCompletedChunkResult,
  type MobileMicRoutingMode,
  type PhoneDictation,
} from "./adapters/mobileBridge";
import {
  deleteWebChunk,
  enqueueWebAudioChunk,
  listPendingWebChunks,
  readWebChunkPayload,
  updateWebChunkStatus,
} from "./adapters/indexedDbQueue";
import { WebContinuousRecorder, WebDictationRecorder, WebLivePcmStreamer } from "./adapters/webRecorder";
import { SidebarRail, type ActiveNavTab } from "./components/SidebarRail";
import { HomeView } from "./components/HomeView";
import { TimelineView } from "./components/TimelineView";
import { QAChatView } from "./components/QAChatView";
import { DictationsView } from "./components/DictationsView";
import { InsightsView } from "./components/InsightsView";
import { DictionaryView } from "./components/DictionaryView";
import { SnippetsView } from "./components/SnippetsView";
import { StyleView } from "./components/StyleView";
import { TransformView } from "./components/TransformView";
import { ScratchpadView } from "./components/ScratchpadView";
import { SettingsModal, type SettingsTabId } from "./components/SettingsModal";
import { CommandPalette } from "./components/CommandPalette";
import {
  isOnboardingCompleted,
  markOnboardingCompleted,
  OnboardingWizard,
  resetOnboardingCompleted,
} from "./components/OnboardingWizard";

function todayDateString(epochMs = Date.now()): string {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function humanizeTranscriptionError(raw: string): string {
  const low = raw.toLowerCase();
  if (low.includes("429") || low.includes("rate limit") || low.includes("resource_exhausted")) {
    return "Free transcription limit hit for a moment — switching keys and retrying automatically.";
  }
  if (low.includes("503") || low.includes("high demand") || low.includes("service_unavailable")) {
    return "Transcription server is busy right now — automatically switching to backup model.";
  }
  if (low.includes("403") || low.includes("401") || low.includes("free tier")) {
    return "One of your API keys isn't active on the free plan — automatically skipping it.";
  }
  if (low.includes("network") || low.includes("failed to fetch") || low.includes("offline")) {
    return "No internet connection — your recording is safely saved on this device and will catch up automatically.";
  }
  if (low.includes("timed out") || low.includes("408") || low.includes("abort")) {
    return "Connection was slow on this part — retrying automatically.";
  }
  return raw.slice(0, 140);
}

interface QueueProgress {
  totalRemaining: number;
  completedInBatch: number;
  totalInBatch: number;
  etaSec: number;
  stageText: string;
}

/** A summary with the right names is worth a short wait, but not a long one. */
const SUMMARY_WAITS_MS = 240_000;

export function App() {
  const isDesktop = useMemo(() => isTauriDesktop(), []);
  const isMobileNative = useMemo(() => mobileBridge.isAvailable(), []);
  const devicePlatform = useMemo(() => {
    if (isMobileNative) return "android";
    return detectDevicePlatform();
  }, [isMobileNative]);

  const [activeTab, setActiveTab] = useState<ActiveNavTab>("home");
  const [mobileRailOpen, setMobileRailOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTabId>("providers");
  const [cmdPaletteOpen, setCmdPaletteOpen] = useState(false);
  const [uiPrefs, setUiPrefs] = useState<UiCustomizationPrefs>(() => loadUiPrefs());
  const [micProblem, setMicProblem] = useState<"" | "busy" | "muted">("");
  const [isDataReady, setIsDataReady] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [showOnboarding, setShowOnboarding] = useState<boolean>(() => {
    const initialKeys = loadProviderKeys();
    if (initialKeys.geminiApiKey.trim() || initialKeys.groqApiKey.trim()) {
      markOnboardingCompleted();
      return false;
    }
    return !isOnboardingCompleted();
  });

  useEffect(() => {
    applyUiPrefsToDocument(uiPrefs);
  }, [uiPrefs]);

  const openSettings = useCallback((tab: SettingsTabId = "providers") => {
    setSettingsInitialTab(tab);
    setSettingsOpen(true);
  }, []);

  // Search & filter
  const [searchQuery, setSearchQuery] = useState("");

  // Local configuration & daily free-tier quota telemetry
  const [keys, setKeys] = useState<LocalProviderKeys>(() => loadProviderKeys());
  const [scratchpadNotes, setScratchpadNotes] = useState<ScratchpadNote[]>(() =>
    loadScratchpadNotes()
  );
  const [preferences, setPreferences] = useState<UserPreferences>(() => loadUserPreferences());
  const [usage, setUsage] = useState<DailyUsageSnapshot>(() => loadDailyUsage());
  const [firebaseConfig, setFirebaseConfig] = useState<FirebaseWebConfig | null>(() =>
    loadFirebaseConfig()
  );
  const [fbHandles, setFbHandles] = useState<FirebaseHandles | null>(null);
  const [fbUserEmail, setFbUserEmail] = useState<string | null>(null);
  const [fbUid, setFbUid] = useState<string | null>(null);
  const [cloudSyncStatus, setCloudSyncStatus] = useState<"idle" | "syncing" | "synced" | "error">("idle");
  const [cloudSyncError, setCloudSyncError] = useState<string | null>(null);
  const [cloudLastSyncedAt, setCloudLastSyncedAt] = useState<number | undefined>(undefined);

  // Storage repository
  const localRepo = useMemo(() => new LocalVoiceLogRepository(), []);
  const [audioUpload, setAudioUpload] = useState<{ pending: number; error: string | null }>({
    pending: 0,
    error: null,
  });
  const repo: VoiceLogRepository = useMemo(() => {
    if (fbHandles && fbUid) {
      return new SyncedVoiceLogRepository(localRepo, new FirestoreCloudBackend(fbHandles.db, fbUid), {
        uid: fbUid,
        isOnline: () => navigator.onLine,
        onSyncState: (s) => {
          setCloudSyncStatus(s.status);
          setCloudSyncError(
            s.error ? `${s.error} (${s.pending} change${s.pending === 1 ? "" : "s"} waiting on this device)` : null
          );
          if (s.status === "synced") setCloudLastSyncedAt(Date.now());
        },
        onRemoteSessionDeleted: (id) => {
          void deleteMeetingAudioForSession(id);
          if (isTauriDesktop()) desktopBridge.deleteMeetingAudioFiles(id).catch(() => {});
        },
      });
    }
    return localRepo;
  }, [fbHandles, fbUid, localRepo]);

  const audioUploader = useMemo(() => new MeetingAudioUploader(setAudioUpload), []);
  useEffect(() => {
    if (!(repo instanceof SyncedVoiceLogRepository)) return;
    repo.open();
    audioUploader.setRepository(repo);
    return () => {
      audioUploader.setRepository(null);
      repo.close();
    };
  }, [repo, audioUploader]);

  // Ask the browser not to clear saved meetings when the disk gets low.
  useEffect(() => {
    navigator.storage?.persist?.().catch(() => {});
  }, []);

  // Domain state
  const [sessions, setSessions] = useState<RecordingSession[]>([]);
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  // Recorder, Pause/Resume, Meeting Auto-Detect & Mobile Bluetooth/Multi-Mic state
  const [mode, setMode] = useState<RecordingMode>("meeting");
  const [isRecording, setIsRecording] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [pausedSessionId, setPausedSessionId] = useState<string | null>(null);
  const [isDictating, setIsDictating] = useState(false);
  const isDictatingRef = useRef(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [recordStartedAt, setRecordStartedAt] = useState<number | null>(null);
  const accumulatedElapsedSecRef = useRef<number>(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [macNeedsAccessibility, setMacNeedsAccessibility] = useState(false);
  const dictationStartPromiseRef = useRef<Promise<void> | null>(null);
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [pendingChunks, setPendingChunks] = useState(0);
  const [isSummarizingId, setIsSummarizingId] = useState<string | null>(null);
  const [summarizingMode, setSummarizingMode] = useState<SummaryDetailLevel | null>(null);
  const [transcribeStepLabel, setTranscribeStepLabel] = useState<string | null>(null);
  const [transcribeError, setTranscribeError] = useState<string | null>(null);
  const [dictationPhase, setDictationPhase] = useState<
    "idle" | "listening" | "transcribing" | "polishing" | "done" | "error"
  >("idle");
  const [dictationBannerText, setDictationBannerText] = useState<string>("");
  const [lastDictatedText, setLastDictatedText] = useState<string>("");
  const dictationBannerTimerRef = useRef<number | null>(null);
  const lastFocusSyncMsRef = useRef<number>(0);
  const healedStaleSessionsRef = useRef<boolean>(false);
  const [liveDictationPreview, setLiveDictationPreview] = useState("");
  const [detectedMeetingApp, setDetectedMeetingApp] = useState<string | null>(null);
  const [mobileMicMode, setMobileMicMode] =
    useState<MobileMicRoutingMode>("auto_bluetooth_and_room");
  const [mobileSpeakerphoneOn, setMobileSpeakerphoneOn] = useState(false);
  const [pendingBySession, setPendingBySession] = useState<Record<string, number>>({});
  const [queueProgress, setQueueProgress] = useState<QueueProgress | null>(null);
  const [liveInterimText, setLiveInterimText] = useState("");

  // Stable refs
  const routerRef = useRef<TranscriptionRouter>(new TranscriptionRouter({ keys, preferences }));
  const repoRef = useRef<VoiceLogRepository>(repo);
  const keysRef = useRef<LocalProviderKeys>(keys);
  const prefsRef = useRef<UserPreferences>(preferences);
  const autoSummarizeQueueRef = useRef<Set<string>>(new Set());
  const forceRefreshSummaryRef = useRef<Set<string>>(new Set());
  const suppressAndroidStopRef = useRef<string | null>(null);
  const sessionsRef = useRef<RecordingSession[]>(sessions);
  const segmentsRef = useRef<TranscriptSegment[]>(segments);
  const isRecordingRef = useRef<boolean>(isRecording);
  const isPausedRef = useRef<boolean>(isPaused);
  const pausedSessionIdRef = useRef<string | null>(pausedSessionId);
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  const selectedSessionIdRef = useRef<string | null>(selectedSessionId);
  const mobileMicModeRef = useRef<MobileMicRoutingMode>(mobileMicMode);
  const isFlushingRef = useRef(false);
  const rerunFlushRef = useRef(false);
  const sessionRostersRef = useRef<Map<string, SpeakerRosterEntry[]>>(new Map());
  const sessionContextsRef = useRef<Map<string, string>>(new Map());
  const webRecorderRef = useRef<WebContinuousRecorder | null>(null);
  const webLiveStreamerRef = useRef<WebLivePcmStreamer | null>(null);
  const webDictationRef = useRef<WebDictationRecorder | null>(null);
  const meetingPreviewRef = useRef<MeetingPreview | null>(null);
  /** Set while talking into a note: the text goes there instead of to the cursor. */
  const dictationInsertRef = useRef<((text: string) => void) | null>(null);
  const liveDictationRef = useRef<LiveDictation | null>(null);
  const dictationSessionRef = useRef<PipelinedDictationSession | null>(null);
  const liveSessionsRef = useRef<Partial<Record<SpeakerChannel, GeminiTranscribeLiveSession>>>({});
  const liveUnlistenRef = useRef<(() => void) | null>(null);
  const liveAckTimerRef = useRef<number | null>(null);
  const liveSegSeqRef = useRef<number>(0);
  const liveAudioChunkSeqRef = useRef<number>(0);
  const liveAudioBufRef = useRef<
    Map<
      SpeakerChannel,
      {
        sessionId: string;
        parts: Uint8Array[];
        totalBytes: number;
        startOffsetSec: number;
        endOffsetSec: number;
      }
    >
  >(new Map());
  const liveInterimByChannelRef = useRef<Partial<Record<SpeakerChannel, string>>>({});
  const activeRecordingLiveStreamRef = useRef<boolean>(false);

  useEffect(() => {
    routerRef.current.updateConfig(keys, preferences);
    keysRef.current = keys;
    prefsRef.current = preferences;
  }, [keys, preferences]);

  useEffect(() => {
    repoRef.current = repo;
  }, [repo]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    segmentsRef.current = segments;
  }, [segments]);

  useEffect(() => {
    isRecordingRef.current = isRecording;
  }, [isRecording]);

  useEffect(() => {
    isPausedRef.current = isPaused;
  }, [isPaused]);

  useEffect(() => {
    pausedSessionIdRef.current = pausedSessionId;
  }, [pausedSessionId]);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId]);

  useEffect(() => {
    mobileMicModeRef.current = mobileMicMode;
  }, [mobileMicMode]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 3400);
  }, []);

  // The repository is local-first in both modes, so what it emits is already the full picture.
  useEffect(() => {
    return repo.subscribe(
      ({ sessions: nextSessions, segments: nextSegments }) => {
        // Updated here, not in an effect, so queue workers never read a stale list.
        sessionsRef.current = nextSessions;
        segmentsRef.current = nextSegments;
        meetingPreviewRef.current?.transcriptGrew(
          nextSegments.filter((seg) => seg.sessionId === activeSessionIdRef.current)
        );
        setSessions(nextSessions);
        setSegments(nextSegments);
        setIsDataReady(true);
        setSelectedSessionId((curr) => {
          if (curr && nextSessions.some((s) => s.id === curr)) return curr;
          return nextSessions[0]?.id ?? null;
        });
      },
      (err) => {
        const msg = err?.message || String(err);
        setCloudSyncStatus("error");
        setCloudSyncError(msg);
        showToast(`Storage problem: ${msg}`);
      }
    );
  }, [repo, showToast]);

  /** Applies a change to the newest saved copy, so slow work never overwrites newer edits. */
  const patchSession = useCallback(
    async (
      sessionId: string,
      patch: (latest: RecordingSession) => Partial<RecordingSession>,
      fallback?: RecordingSession
    ): Promise<RecordingSession | null> => {
      const latest = localRepo.getSession(sessionId) ?? fallback;
      if (!latest) return null;
      const next = { ...latest, ...patch(latest), updatedAt: Date.now() };
      await repoRef.current.upsertSession(next);
      return next;
    },
    [localRepo]
  );

  const deletedSessionsRef = useRef<Set<string>>(new Set());
  const deleteSessionEverywhere = useCallback(
    async (sessionId: string): Promise<boolean> => {
      if (isRecordingRef.current && activeSessionIdRef.current === sessionId) {
        showToast("Stop the recording first, then delete this meeting.");
        return false;
      }
      void dropFirstVersion(sessionId).catch(() => {});
      deletedSessionsRef.current.add(sessionId);
      // Drop audio still waiting to be transcribed, or it would bring the meeting back.
      const pending = isDesktop
        ? await desktopBridge.listPendingChunks().catch(() => [])
        : isMobileNative
          ? await mobileBridge.listPendingChunks().catch(() => [])
          : await listPendingWebChunks().catch(() => []);
      for (const p of pending.filter((c) => c.sessionId === sessionId)) {
        if (isDesktop) await desktopBridge.completeChunk(p.id, true).catch(() => {});
        else if (isMobileNative) await mobileBridge.completeChunk(p.id, true).catch(() => {});
        else await deleteWebChunk(p.id).catch(() => {});
      }
      await repoRef.current.deleteSession(sessionId);
      await deleteMeetingAudioForSession(sessionId);
      if (isDesktop) await desktopBridge.deleteMeetingAudioFiles(sessionId).catch(() => {});
      showToast("Meeting deleted.");
      return true;
    },
    [isDesktop, isMobileNative, showToast]
  );

  const ensureSessionAudioFromCloud = useCallback(async (sessionId: string): Promise<number> => {
    const activeRepo = repoRef.current;
    if (activeRepo.mode !== "firebase" || !activeRepo.listSessionAudioChunks) return 0;
    const cloudDocs = await activeRepo.listSessionAudioChunks(sessionId);
    if (cloudDocs.length === 0) return 0;
    const localIds = new Set((await listMeetingAudioChunks(sessionId)).map((c) => c.id));
    for (const docItem of cloudDocs) {
      // Large chunks are stored in the cloud as `<id>-p0`, `<id>-p1`; skip parts we hold whole.
      if (localIds.has(docItem.id) || localIds.has(docItem.id.replace(/-p\d+$/, ""))) continue;
      await saveMeetingAudioChunk(decodeCloudAudioChunkToLocal(docItem), "uploaded");
    }
    return cloudDocs.length;
  }, []);

  const syncLocalAndCloud = useCallback(
    async (silent = false): Promise<CloudSyncReport> => {
      if (!(repo instanceof SyncedVoiceLogRepository)) {
        return {
          uploadedSessions: 0,
          uploadedSegments: 0,
          cloudSessionCount: sessionsRef.current.length,
          cloudSegmentCount: segmentsRef.current.length,
        };
      }
      setCloudSyncStatus("syncing");
      setCloudSyncError(null);
      try {
        const report = await repo.sync({ full: !silent });
        setCloudLastSyncedAt(Date.now());
        setCloudSyncStatus("synced");
        audioUploader.kick(!silent);
        if (!silent) {
          showToast(
            report.uploadedSessions > 0 || report.uploadedSegments > 0
              ? `Synced ${report.uploadedSessions} meeting(s) & notes across your devices.`
              : `All ${report.cloudSessionCount} meetings are synced.`
          );
        }
        return report;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setCloudSyncStatus("error");
        setCloudSyncError(msg);
        if (!silent) showToast(`Sync paused: ${msg}`);
        throw err;
      }
    },
    [repo, audioUploader, showToast]
  );

  /** Signs in with Google. Without a Firebase of the user's own, the built-in sign-in is used. */
  const performGoogleSignIn = useCallback(async () => {
    const builtIn = !firebaseConfig;
    const login = builtIn ? await fetchLogin() : null;
    const config = firebaseConfig ?? login!.config;
    const handles = fbHandles ?? initFirebaseClient(config);
    if (builtIn) {
      saveFirebaseConfig(config);
      setFirebaseConfig(config);
    }
    let user: User;
    try {
      user = isDesktop
        ? await signInWithGoogleCredentialTokens(handles.auth, await desktopBridge.startGoogleAuthLoopback(config))
        : isMobileNative
          ? await signInWithGoogleCredentialTokens(handles.auth, await mobileBridge.signInWithGoogleViaBrowser(config))
          : await signInWithGooglePopup(handles.auth);
    } catch (err) {
      const code = (err as { code?: string }).code ?? "";
      if (/popup-closed|cancelled-popup/.test(code)) throw new Error("Sign-in was closed before it finished.");
      throw err;
    }
    // Being offline here is fine: the account loads later
    const allowed = await mayUseProject(handles.db, user.uid).catch(() => true);
    if (!allowed) {
      await signOutFirebase(handles.auth);
      if (builtIn) {
        saveFirebaseConfig(null);
        setFirebaseConfig(null);
      }
      throw new Error(
        login?.inviteOnly
          ? "Sign-in is by invitation for now. Fennec works without an account too."
          : "This account cannot use the connected Firebase."
      );
    }
  }, [fbHandles, firebaseConfig, isDesktop, isMobileNative]);

  // API keys, notes and setup live in the account, so a new device has them after signing in
  const accountSyncRef = useRef<AccountSync | null>(null);
  const [accountLoaded, setAccountLoaded] = useState(false);
  const [keysInAccount, setKeysInAccount] = useState<boolean | undefined>(undefined);
  const [accountProblem, setAccountProblem] = useState<string | null>(null);
  const notesRef = useRef(scratchpadNotes);
  const showOnboardingRef = useRef(showOnboarding);
  showOnboardingRef.current = showOnboarding;

  const changeNotes = useCallback((next: ScratchpadNote[]) => {
    rememberRemovedNotes(notesRef.current, next);
    notesRef.current = next;
    setScratchpadNotes(next);
    saveScratchpadNotes(next);
  }, []);

  useEffect(() => {
    setAccountLoaded(false);
    setKeysInAccount(undefined);
    setAccountProblem(null);
    if (!fbHandles || !fbUid) return;
    const sync = new AccountSync(
      fbHandles.db,
      fbUid,
      {
        getKeys: () => keysRef.current,
        setKeys: (k) => {
          const next = { ...keysRef.current, geminiApiKey: k.geminiApiKey, groqApiKey: k.groqApiKey };
          keysRef.current = next;
          setKeys(next);
          saveProviderKeys(next);
        },
        getSyncedKeys: loadSyncedKeys,
        setSyncedKeys: saveSyncedKeys,
        getNotes: () => notesRef.current,
        setNotes: (notes) => {
          notesRef.current = notes;
          setScratchpadNotes(notes);
          saveScratchpadNotes(notes);
        },
        getRemovedNotes: loadRemovedNotes,
        getSetup: () => portableSetup(prefsRef.current),
        offerSetup: (saved) => {
          // Only a fresh install takes over the saved setup. Devices in use keep their own settings.
          if (!showOnboardingRef.current) return;
          const next = applySetup(prefsRef.current, saved);
          prefsRef.current = next;
          setPreferences(next);
          saveUserPreferences(next);
        },
      },
      setKeysInAccount,
      setAccountProblem
    );
    accountSyncRef.current = sync;
    let current = true;
    void sync.ready().then(() => current && setAccountLoaded(true));
    return () => {
      current = false;
      accountSyncRef.current = null;
      sync.stop();
    };
  }, [fbHandles, fbUid]);

  useEffect(() => accountSyncRef.current?.keysChanged(), [keys]);
  useEffect(() => {
    const timer = window.setTimeout(() => accountSyncRef.current?.notesChanged(), 1200);
    return () => window.clearTimeout(timer);
  }, [scratchpadNotes]);
  const firstSetupRef = useRef(true);
  useEffect(() => {
    if (firstSetupRef.current) {
      firstSetupRef.current = false;
      return;
    }
    const timer = window.setTimeout(() => accountSyncRef.current?.setupChanged(), 1500);
    return () => window.clearTimeout(timer);
  }, [preferences]);

  // Auto-reconcile local notes up & cloud notes down whenever signed in (Mac <-> Android <-> Web)
  const syncedUidRef = useRef<string | null>(null);
  useEffect(() => {
    if (repo.mode !== "firebase" || !fbUid || syncedUidRef.current === fbUid) return;
    syncedUidRef.current = fbUid;
    syncLocalAndCloud(true).catch(() => {
      // Offline or rules error is surfaced cleanly via cloudSyncError
    });
  }, [repo, fbUid, syncLocalAndCloud]);

  // Continuous background auto-sync on tab focus / app resume (throttled to 15s) so Mac & Phone stay matched effortlessly
  useEffect(() => {
    if (repo.mode !== "firebase" || !fbUid) return;
    const maybeSync = () => {
      if (document.visibilityState === "hidden") return;
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      const now = Date.now();
      if (now - lastFocusSyncMsRef.current < 15_000) return;
      lastFocusSyncMsRef.current = now;
      syncLocalAndCloud(true).catch(() => {});
    };
    window.addEventListener("focus", maybeSync);
    document.addEventListener("visibilitychange", maybeSync);
    return () => {
      window.removeEventListener("focus", maybeSync);
      document.removeEventListener("visibilitychange", maybeSync);
    };
  }, [repo, fbUid, syncLocalAndCloud]);

  // Android resilient Google OAuth return listener (handles deep-link fallback even if OS killed WebView while Chrome was open)
  useEffect(() => {
    if (!isMobileNative || !fbHandles) return;
    let cancelled = false;
    let unsub: (() => void) | null = null;

    const completeTokens = async (tokens: { idToken?: string | null; accessToken?: string | null; email?: string | null }) => {
      if (cancelled || (!tokens.idToken && !tokens.accessToken)) return;
      try {
        await signInWithGoogleCredentialTokens(fbHandles.auth, tokens);
        showToast(`Signed in as ${tokens.email || "Google account"} — syncing notes.`);
      } catch (err) {
        showToast(`Google sign-in finish error: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    mobileBridge.consumePendingGoogleAuth().then((t) => {
      if (t) void completeTokens(t);
    });
    mobileBridge.onGoogleAuthCallback((t) => {
      void completeTokens(t);
    }).then((fn) => {
      if (cancelled) fn();
      else unsub = fn;
    });

    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [isMobileNative, fbHandles, showToast]);

  const handleQuickSmartPasteKey = useCallback(async () => {
    try {
      const raw = (
        isDesktop ? await desktopBridge.readClipboardText() : await navigator.clipboard.readText()
      ).trim();
      const extractedGemini = extractGeminiApiKeys(raw);
      if (raw.includes("gsk_") && extractedGemini.length === 0) {
        const groqMatch = raw.match(/gsk_[A-Za-z0-9_-]{20,}/)?.[0] ?? raw;
        const next = { ...keys, groqApiKey: groqMatch };
        setKeys(next);
        saveProviderKeys(next);
        showToast("Groq API key detected & saved!");
        flushOfflineQueue();
        return;
      }
      if (extractedGemini.length > 0 && /AIza|AQ\./.test(raw)) {
        const merged = Array.from(
          new Set([...extractGeminiApiKeys(keys.geminiApiKey), ...extractedGemini])
        ).join("\n");
        const next = { ...keys, geminiApiKey: merged };
        setKeys(next);
        saveProviderKeys(next);
        showToast(
          `${extractedGemini.length} Gemini key${
            extractedGemini.length === 1 ? "" : "s"
          } extracted & saved (auto-rotating pool)!`
        );
        flushOfflineQueue();
        return;
      }
      openSettings("providers");
      showToast(
        "Copy Groq (gsk_…) or Gemini (AIza… / AQ.…) keys first, or paste them in Preferences."
      );
    } catch {
      openSettings("providers");
    }
  }, [isDesktop, keys, openSettings, showToast]);

  // One-time local bootstrap importer (imports local-only keys/Firebase on user's own device, then auto-deletes)
  useEffect(() => {
    if (!isDesktop && !isMobileNative) return;
    (async () => {
      const raw = isDesktop
        ? await desktopBridge.consumeBootstrapConfig()
        : await mobileBridge.consumeBootstrapConfig();
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw) as {
          geminiApiKey?: string;
          groqApiKey?: string;
          firebaseConfig?: FirebaseWebConfig;
        };
        const current = loadProviderKeys();
        let keysChanged = false;
        const nextKeys = { ...current };
        if (parsed.geminiApiKey?.trim()) {
          const merged = Array.from(
            new Set([
              ...extractGeminiApiKeys(current.geminiApiKey),
              ...extractGeminiApiKeys(parsed.geminiApiKey),
            ])
          ).join("\n");
          if (merged && merged !== current.geminiApiKey) {
            nextKeys.geminiApiKey = merged;
            keysChanged = true;
          }
        }
        if (parsed.groqApiKey?.trim() && !current.groqApiKey.trim()) {
          nextKeys.groqApiKey = parsed.groqApiKey.trim();
          keysChanged = true;
        }
        if (keysChanged) {
          saveProviderKeys(nextKeys);
          setKeys(nextKeys);
          markOnboardingCompleted();
          setShowOnboarding(false);
        }
        if (parsed.firebaseConfig?.projectId && !loadFirebaseConfig()) {
          saveFirebaseConfig(parsed.firebaseConfig);
          setFirebaseConfig(parsed.firebaseConfig);
        }
        if (keysChanged || parsed.firebaseConfig?.projectId) {
          showToast(
            `Imported ${countGeminiApiKeys(nextKeys.geminiApiKey)} Gemini key(s) & settings locally.`
          );
        }
      } catch {
        // Ignore malformed bootstrap JSON
      }
    })();
  }, [isDesktop, isMobileNative, showToast]);

  // Initialize Firebase
  useEffect(() => {
    if (!firebaseConfig) {
      setFbHandles(null);
      setFbUid(null);
      setFbUserEmail(null);
      return;
    }
    try {
      const handles = initFirebaseClient(firebaseConfig);
      setFbHandles(handles);
      const unsub = watchAuthUser(handles.auth, (user) => {
        setFbUid(user?.uid ?? null);
        setFbUserEmail(user?.email ?? null);
      });
      return unsub;
    } catch (err) {
      showToast(`Firebase error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [firebaseConfig, showToast]);

  // Recording elapsed timer + Pause freeze + sync floating corner orb
  useEffect(() => {
    if (isPaused && !isRecording) {
      setElapsedSec(Math.max(0, Math.floor(accumulatedElapsedSecRef.current)));
      if (isDesktop) {
        desktopBridge.syncOrbRecordingState(false, Math.floor(accumulatedElapsedSecRef.current)).catch(() => {});
      }
      return;
    }
    if (!isRecording || !recordStartedAt) {
      setElapsedSec(0);
      if (isDesktop) {
        desktopBridge.syncOrbRecordingState(false, 0).catch(() => {});
      }
      return;
    }
    const tick = () => {
      const sec = Math.max(
        0,
        Math.floor(accumulatedElapsedSecRef.current + (Date.now() - recordStartedAt) / 1000)
      );
      setElapsedSec(sec);
      if (isDesktop) {
        desktopBridge.syncOrbRecordingState(true, sec).catch(() => {});
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [isRecording, isPaused, recordStartedAt, isDesktop]);

  const refreshPendingCount = useCallback(async () => {
    try {
      const list = isDesktop
        ? await desktopBridge.listPendingChunks()
        : isMobileNative
          ? await mobileBridge.listPendingChunks()
          : await listPendingWebChunks();
      setPendingChunks(list.length);
      const counts: Record<string, number> = {};
      for (const item of list) {
        counts[item.sessionId] = (counts[item.sessionId] ?? 0) + 1;
      }
      setPendingBySession(counts);
      if (list.length === 0) {
        setQueueProgress(null);
      }
    } catch {
      // ignore
    }
  }, [isDesktop, isMobileNative]);

  // Keep Android native screen-off background cloud sync config & Firebase refresh token up to date (device-local only)
  useEffect(() => {
    if (!isMobileNative) return;
    let cancelled = false;
    const pushConfig = async () => {
      let fbPayload: {
        projectId: string;
        apiKey: string;
        uid: string;
        idToken: string;
        refreshToken: string;
        idTokenFetchedAt: number;
      } | null = null;
      const user = fbHandles?.auth?.currentUser ?? null;
      if (user && firebaseConfig?.projectId && firebaseConfig?.apiKey && fbUid) {
        try {
          const idToken = await user.getIdToken();
          fbPayload = {
            projectId: firebaseConfig.projectId,
            apiKey: firebaseConfig.apiKey,
            uid: fbUid,
            idToken,
            refreshToken: user.refreshToken || "",
            idTokenFetchedAt: Date.now(),
          };
        } catch {
          fbPayload = null;
        }
      }
      if (cancelled) return;
      const vocab = Array.from(
        new Set([
          ...(preferences.customVocabulary ?? []),
          ...(preferences.dictionaryEntries ?? []).map((d) => d.word.trim()).filter(Boolean),
        ])
      ).slice(0, 1000);
      await mobileBridge.syncBackgroundConfig({
        geminiApiKey: keys.geminiApiKey,
        meetingGeminiModel: keys.meetingGeminiModel || "gemini-transcribe-1",
        geminiModel: keys.geminiModel || "gemini-3.1-flash-lite",
        groqApiKey: keys.groqApiKey,
        groqModel: keys.groqModel || "whisper-large-v3",
        scriptMode: preferences.scriptMode,
        customVocabulary: vocab,
        keepMeetingAudio: preferences.keepMeetingAudio,
        firebase: fbPayload,
      });
    };
    void pushConfig();
    return () => {
      cancelled = true;
    };
  }, [isMobileNative, keys, preferences, firebaseConfig, fbHandles, fbUid]);

  /** Relabels turns with the meeting's known speakers. Null if this audio could not be decoded. */
  const stabilizeSpeakers = useCallback(
    async <T extends { speakerLabel: string; startOffsetSec: number; endOffsetSec: number }>(
      sessionId: string,
      audioBytes: Uint8Array,
      chunkStartOffsetSec: number,
      turns: T[]
    ): Promise<T[] | null> => {
      const pcm16k = await decodeChunkTo16k({ audioBytes });
      if (!pcm16k) return null;
      // No awaits from here on, so two chunks finishing together cannot both claim "Speaker 1".
      const roster = (
        sessionRostersRef.current.get(sessionId) ??
        localRepo.getSession(sessionId)?.speakerRoster ??
        []
      ).filter((r) => r.label.trim().toLowerCase() !== "me");
      const res = stabilizeTurnSpeakers({ turns, pcm16k, chunkStartOffsetSec, roster });
      sessionRostersRef.current.set(sessionId, res.roster.slice(0, 40));
      return res.turns;
    },
    [localRepo]
  );

  // Ingest any chunks finished natively in the background (while phone screen was off or live!)
  const ingestingRef = useRef(false);
  const ingestRetryAtRef = useRef(0);
  const ingestNativeCompletedResults = useCallback(async () => {
    if (!isMobileNative || ingestingRef.current || Date.now() < ingestRetryAtRef.current) return;
    ingestingRef.current = true;
    const touchedSessions = new Set<string>();
    /** Stores one finished part. Throws if anything could not be saved, so the phone keeps its copy. */
    const ingestOne = async (item: NativeCompletedChunkResult) => {
      if (deletedSessionsRef.current.has(item.sessionId)) return;
      touchedSessions.add(item.sessionId);

      // Save compact .m4a audio locally into IndexedDB for instant exact-voice playback
      if (item.audioBase64 && prefsRef.current.keepMeetingAudio) {
        const bytes = decodeBase64ToBytes(item.audioBase64);
        if (bytes.byteLength > 0) {
          const localChunk = {
            id: item.chunkId,
            sessionId: item.sessionId,
            chunkIndex: item.chunkIndex,
            channel: item.channel,
            startOffsetSec: Math.max(0, item.startOffsetSec),
            endOffsetSec: Math.max(item.startOffsetSec, item.endOffsetSec),
            mimeType: item.mimeType || "audio/mp4",
            audioBytes: bytes,
          };
          await saveMeetingAudioChunk(localChunk, item.cloudUploaded ? "uploaded" : "pending");
          audioUploader.kick();
        }
      }

      // Ingest transcribed speaker segments into local cache (and cloud if native ran offline/local-only)
      let parsedSegs: TranscriptSegment[] = [];
      try {
        parsedSegs = JSON.parse(item.segmentsJson) as TranscriptSegment[];
      } catch {
        parsedSegs = [];
      }

      parsedSegs = parsedSegs.filter((seg) => seg?.id && seg.text?.trim());
      const asTranscribed = new Map(parsedSegs.map((seg) => [seg.id, seg]));

      // The background service labels speakers per chunk and may leave other scripts in place,
      // so apply the same speaker matching and script rules as the rest of the app.
      if (item.channel !== "me" && item.audioBase64) {
        const stable = await stabilizeSpeakers(
          item.sessionId,
          decodeBase64ToBytes(item.audioBase64),
          item.startOffsetSec,
          parsedSegs.map((seg) => ({ ...seg, speakerLabel: seg.speakerLabel ?? "Speaker 1" }))
        ).catch(() => null);
        if (stable) parsedSegs = stable;
      }
      if (parsedSegs.some((seg) => containsIndicScript(seg.text))) {
        const texts = await routerRef.current.enforceScriptModeForLines(parsedSegs.map((seg) => seg.text));
        parsedSegs = parsedSegs.map((seg, i) =>
          texts[i] === seg.text ? seg : { ...seg, text: texts[i], words: retimeWords(seg.words, texts[i]) }
        );
      }

      for (const seg of parsedSegs) {
        const before = asTranscribed.get(seg.id);
        const changed = before?.text !== seg.text || before?.speakerLabel !== seg.speakerLabel;
        if (item.cloudUploaded && !changed) await localRepo.mergeFromCloud([], [seg]);
        else await repoRef.current.upsertSegment(seg);
      }

      await patchSession(item.sessionId, (latest) => ({
        audioStored: latest.audioStored || Boolean(item.audioBase64),
        segmentCount: segmentsRef.current.filter((x) => x.sessionId === item.sessionId).length,
        durationSec: Math.max(latest.durationSec, Math.round(item.endOffsetSec)),
        speakerRoster: sessionRostersRef.current.get(item.sessionId) ?? latest.speakerRoster,
      }));
    };

    try {
      for (;;) {
        const batch = await mobileBridge.listCompletedResults();
        if (batch.length === 0) break;
        for (const item of batch) {
          await ingestOne(item);
          await mobileBridge.ackCompletedResult(item.chunkId);
        }
      }
      if (touchedSessions.size === 0 && autoSummarizeQueueRef.current.size === 0) return;

      await refreshPendingCount();

      // Auto-summarize completed meetings once native background sync finishes their last chunk
      const remaining = await mobileBridge.listPendingChunks().catch(() => []);
      // A part that keeps failing must not hold back the summary of everything else
      const pendingSet = new Set(remaining.filter((r) => r.retryCount < 6).map((r) => r.sessionId));
      for (const sid of Array.from(autoSummarizeQueueRef.current)) {
        if (pendingSet.has(sid)) continue;
        autoSummarizeQueueRef.current.delete(sid);
        const sess =
          sessionsRef.current.find((s) => s.id === sid) ??
          (await localRepo.listSessions().catch(() => [])).find((s) => s.id === sid);
        const segs = (await localRepo.listAllSegments().catch(() => [])).filter(
          (seg) => seg.sessionId === sid
        );
        const shouldRefresh = forceRefreshSummaryRef.current.has(sid);
        if (sess && segs.length > 0 && (!sess.summary || shouldRefresh)) {
          forceRefreshSummaryRef.current.delete(sid);
          void finishMeetingRef.current(sess, segs);
        }
      }
      if (touchedSessions.size > 0 && repoRef.current.mode === "firebase") {
        syncLocalAndCloud(true).catch(() => {});
      }
    } catch (err) {
      // Nothing is lost: unconfirmed parts stay on the phone and are read again
      ingestRetryAtRef.current = Date.now() + 60_000;
      showToast(`Could not save a meeting part yet, trying again soon: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      ingestingRef.current = false;
    }
  }, [isMobileNative, localRepo, refreshPendingCount, audioUploader, patchSession, stabilizeSpeakers, syncLocalAndCloud, showToast]);

  /** Chunks that failed recently wait longer each time, so one bad file never blocks the rest. */
  const chunkBackoffRef = useRef<Map<string, { fails: number; nextAt: number }>>(new Map());

  const flushOfflineQueue = useCallback(async () => {
    // On Android Native with Gemini keys configured, let our screen-off native 2-parallel-key
    // VoiceLogSyncService drain pending chunks so WebView & native NEVER duplicate API calls!
    if (isMobileNative && extractGeminiApiKeys(keysRef.current.geminiApiKey).length > 0) {
      await ingestNativeCompletedResults();
      const st = await mobileBridge.triggerBackgroundSync();
      await refreshPendingCount();
      if (st.nativeActive) {
        if (st.pendingCount > 0) {
          setTranscribeStepLabel(
            `Finishing ${st.pendingCount} part${st.pendingCount === 1 ? "" : "s"} in background (2 parallel keys)…`
          );
        } else {
          setTranscribeStepLabel(null);
        }
        return;
      }
    }

    if (isFlushingRef.current) {
      // Never drop a chunk-ready signal while a flush is already running — immediately re-drain when done!
      rerunFlushRef.current = true;
      return;
    }
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      await refreshPendingCount();
      return;
    }

    const activeOrder = routerRef.current.getProviderOrder(false);
    if (activeOrder.length === 0) {
      await refreshPendingCount();
      return;
    }

    isFlushingRef.current = true;
    rerunFlushRef.current = false;

    try {
      const pending = isDesktop
        ? await desktopBridge.listPendingChunks()
        : isMobileNative
          ? await mobileBridge.listPendingChunks()
          : await listPendingWebChunks();
      setPendingChunks(pending.length);
      const sessionCounts: Record<string, number> = {};
      const sessionLatestTs = new Map<string, number>();
      for (const p of pending) {
        sessionCounts[p.sessionId] = (sessionCounts[p.sessionId] ?? 0) + 1;
        sessionLatestTs.set(p.sessionId, Math.max(sessionLatestTs.get(p.sessionId) ?? 0, p.recordedAt));
      }
      setPendingBySession(sessionCounts);

      // Prioritize the currently opened / active meeting FIRST, then newest meetings first,
      // keeping chunks in chronological order within each meeting!
      const focusedSid = selectedSessionIdRef.current ?? activeSessionId;
      const nowMs = Date.now();
      const due = pending.filter((p) => (chunkBackoffRef.current.get(p.id)?.nextAt ?? 0) <= nowMs);
      const prioritizedPending = due.sort((a, b) => {
        const aFocus = a.sessionId === focusedSid || a.sessionId === activeSessionId ? 1 : 0;
        const bFocus = b.sessionId === focusedSid || b.sessionId === activeSessionId ? 1 : 0;
        if (aFocus !== bFocus) return bFocus - aFocus;
        const aTs = sessionLatestTs.get(a.sessionId) ?? 0;
        const bTs = sessionLatestTs.get(b.sessionId) ?? 0;
        if (aTs !== bTs) return bTs - aTs;
        return a.chunkIndex - b.chunkIndex || a.recordedAt - b.recordedAt;
      });

      const batchTotal = prioritizedPending.length;
      let batchDone = 0;
      let totalChunkLatencyMs = 0;
      const activeKeyCount = Math.max(1, extractGeminiApiKeys(keysRef.current.geminiApiKey).length);
      // Run 2 parallel API keys at a time (rotating round-robin across all 8 keys) for fast, steady throughput
      const maxWorkers = Math.min(2, activeKeyCount);

      const updateLiveProgress = () => {
        const remaining = Math.max(0, batchTotal - batchDone);
        const avgPerChunkSec =
          batchDone > 0 ? Math.max(2, totalChunkLatencyMs / batchDone / 1000) : 7;
        const etaSec = Math.round((remaining * avgPerChunkSec) / Math.max(1, Math.min(maxWorkers, remaining || 1)));
        const stageText =
          remaining > 0
            ? `Turning your recording into text · ${batchDone} of ${batchTotal} parts done (${remaining} left)`
            : "Finishing transcript…";
        setQueueProgress({
          totalRemaining: remaining,
          completedInBatch: batchDone,
          totalInBatch: batchTotal,
          etaSec,
          stageText,
        });
        setTranscribeStepLabel(stageText);
      };

      if (batchTotal > 0) {
        updateLiveProgress();
      }

      const batchCounts = new Map<string, number>();
      const batchOthersSegments = new Map<string, TranscriptSegment[]>();
      const batchMeSegments = new Map<string, TranscriptSegment[]>();
      const sessionRosters = sessionRostersRef.current;
      const sessionContexts = sessionContextsRef.current;

      const processChunkItem = async (item: (typeof pending)[number]): Promise<boolean> => {
        if (typeof navigator !== "undefined" && !navigator.onLine) return false;

        const failItem = async (err: unknown): Promise<false> => {
          const message = err instanceof Error ? err.message : String(err);
          const fails = (chunkBackoffRef.current.get(item.id)?.fails ?? 0) + 1;
          chunkBackoffRef.current.set(item.id, {
            fails,
            nextAt: Date.now() + Math.min(300_000, 4_000 * 2 ** Math.min(7, fails - 1)),
          });
          setTranscribeError(humanizeTranscriptionError(message));
          if (isDesktop) await desktopBridge.failChunk(item.id, message).catch(() => {});
          else if (isMobileNative) await mobileBridge.failChunk(item.id, message).catch(() => {});
          else await updateWebChunkStatus(item.id, "failed", message).catch(() => {});
          return false;
        };

        let payload: AudioChunkPayload | null = null;
        try {
          if (isDesktop || isMobileNative) {
            const bridge = isDesktop ? desktopBridge : mobileBridge;
            payload = {
              id: item.id,
              sessionId: item.sessionId,
              chunkIndex: item.chunkIndex,
              speaker: item.speaker,
              recordedAt: item.recordedAt,
              startOffsetSec: item.startOffsetSec,
              endOffsetSec: item.endOffsetSec,
              mimeType: item.mimeType,
              audioBytes: await bridge.readChunkAudioBytes(item.id),
            };
          } else {
            await updateWebChunkStatus(item.id, "transcribing");
            payload = await readWebChunkPayload(item.id);
          }
        } catch (err) {
          return failItem(err);
        }

        if (!payload || deletedSessionsRef.current.has(item.sessionId)) {
          if (isDesktop) await desktopBridge.completeChunk(item.id, true).catch(() => {});
          else if (isMobileNative) await mobileBridge.completeChunk(item.id, true).catch(() => {});
          else await deleteWebChunk(item.id).catch(() => {});
          return true;
        }

        try {
          let parent = sessionsRef.current.find((s) => s.id === payload.sessionId);
          // Power-off / crash orphan protection: recreate session container if audio recovered before session metadata saved
          if (!parent) {
            const recClock = new Date(payload.recordedAt).toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
            });
            parent = {
              id: payload.sessionId,
              title: `Recovered Meeting · ${recClock}`,
              mode: "meeting",
              device: devicePlatform,
              status: isRecordingRef.current && activeSessionId === payload.sessionId ? "recording" : "completed",
              startedAt: payload.recordedAt,
              endedAt: isRecordingRef.current && activeSessionId === payload.sessionId ? null : Date.now(),
              durationSec: Math.max(1, Math.round(payload.endOffsetSec)),
              segmentCount: 0,
              tags: ["recovered"],
              updatedAt: Date.now(),
            };
            await repoRef.current.upsertSession(parent);
          }
          const isMeetingLike = !parent || parent.mode === "meeting" || parent.mode === "lifelog";
          const chunkDur = Math.max(1, payload.endOffsetSec - payload.startOffsetSec);
          setTranscribeError(null);
          const chunkStartPerf = Date.now();

          // Persist meeting audio locally for playback AND upload compact audio to Cloud Firestore for phone <-> PC sync!
          let storedAudio = false;
          if (prefsRef.current.keepMeetingAudio && isMeetingLike) {
            const localAudioItem = {
              id: payload.id,
              sessionId: payload.sessionId,
              chunkIndex: payload.chunkIndex,
              channel: payload.speaker,
              startOffsetSec: Math.max(0, payload.startOffsetSec),
              endOffsetSec: Math.max(payload.startOffsetSec, payload.endOffsetSec),
              mimeType: payload.mimeType,
              audioBytes: payload.audioBytes,
            };
            await saveMeetingAudioChunk(localAudioItem);
            storedAudio = true;
            audioUploader.kick();
          }

          // For Meetings (online dual-channel OR IRL room mic), run accuracy-first diarized transcription
          const useDiarizedMeeting =
            (!parent || parent.mode === "meeting") &&
            (extractGeminiApiKeys(keysRef.current.geminiApiKey).length > 0 ||
              Boolean(keysRef.current.groqApiKey.trim()));

          if (useDiarizedMeeting) {
            // On Android IRL or single-mic Web meetings, room mic hears ALL speakers -> pass "mixed" to diarize Speaker 1 / 2 / 3
            const effectiveSpeaker =
              !isDesktop && payload.speaker === "me" ? "mixed" : payload.speaker;
            // Keep remote/room speaker roster completely separate from "Me" so Speaker 1 / 2 never shift!
            const rawRoster =
              sessionRosters.get(payload.sessionId) ?? parent?.speakerRoster ?? [];
            const prevRemoteRoster = rawRoster.filter(
              (r) => r.label.trim().toLowerCase() !== "me"
            );
            const prevCtx = sessionContexts.get(payload.sessionId) ?? "";

            const meetingRes = await routerRef.current.transcribeMeetingChunk(
              { ...payload, speaker: effectiveSpeaker },
              { speakerRoster: prevRemoteRoster, previousContext: prevCtx }
            );

            if (deletedSessionsRef.current.has(payload.sessionId)) return true;

            // The model numbers speakers from scratch in every chunk, so match voices to the people
            // already heard in this meeting before anything is saved.
            if (effectiveSpeaker !== "me" && meetingRes.turns.length > 0) {
              const stable = await stabilizeSpeakers(
                payload.sessionId,
                payload.audioBytes,
                payload.startOffsetSec,
                meetingRes.turns
              );
              if (stable) meetingRes.turns = stable;
            }

            const totalTurnWords = meetingRes.turns.reduce(
              (acc, t) => acc + countWords(t.text),
              0
            );
            setUsage(
              recordUsageEvent({
                provider: meetingRes.provider,
                model: meetingRes.modelUsed,
                audioSec: chunkDur,
                words: meetingRes.isSilence ? 0 : totalTurnWords,
              })
            );

            if (!meetingRes.isSilence && meetingRes.turns.length > 0) {
              const parentStartMs = parent?.startedAt ?? payload.recordedAt;
              let addedNow = 0;
              const existingSessionSegs = [
                ...segmentsRef.current.filter((s) => s.sessionId === payload.sessionId),
                ...(batchOthersSegments.get(payload.sessionId) ?? []),
              ];
              const newlySavedOthers: TranscriptSegment[] = [];

              for (let ti = 0; ti < meetingRes.turns.length; ti++) {
                const turn = meetingRes.turns[ti];
                if (!turn.text.trim()) continue;
                const turnSpeakerChannel =
                  turn.speakerLabel.toLowerCase() === "me"
                    ? "me"
                    : effectiveSpeaker === "others"
                      ? "others"
                      : "mixed";

                // Drop laptop-speaker echo bleeding into the local `me` microphone
                if (
                  isDesktop &&
                  turnSpeakerChannel === "me" &&
                  isAcousticEchoBleed({
                    candidateText: turn.text,
                    candidateStartSec: Math.max(0, turn.startOffsetSec),
                    candidateEndSec: Math.max(turn.startOffsetSec, turn.endOffsetSec),
                    existingSegments: existingSessionSegs,
                  })
                ) {
                  continue;
                }

                const segment: TranscriptSegment = {
                  id: `seg-${payload.id}-t${ti}`,
                  sessionId: payload.sessionId,
                  chunkIndex: Math.min(99999, Math.max(0, payload.chunkIndex)),
                  recordedAt: Math.max(
                    1,
                    parentStartMs + Math.round(Math.max(0, turn.startOffsetSec) * 1000)
                  ),
                  startOffsetSec: Math.max(0, turn.startOffsetSec),
                  endOffsetSec: Math.max(turn.startOffsetSec, turn.endOffsetSec),
                  speaker: turnSpeakerChannel,
                  speakerLabel: turn.speakerLabel,
                  text: turn.text,
                  ...(turn.words && turn.words.length > 0 ? { words: turn.words } : {}),
                  provider: meetingRes.provider,
                  scriptMode: meetingRes.scriptMode,
                  createdAt: Date.now(),
                };
                await repoRef.current.upsertSegment(segment);
                addedNow += 1;

                if (turnSpeakerChannel === "others") {
                  newlySavedOthers.push(segment);
                  const arr = batchOthersSegments.get(payload.sessionId) ?? [];
                  arr.push(segment);
                  batchOthersSegments.set(payload.sessionId, arr);
                } else if (turnSpeakerChannel === "me") {
                  const arr = batchMeSegments.get(payload.sessionId) ?? [];
                  arr.push(segment);
                  batchMeSegments.set(payload.sessionId, arr);
                }

                if (isDesktop && prefsRef.current.autoExportMarkdownDir.trim()) {
                  desktopBridge
                    .appendMarkdownLine(
                      prefsRef.current.autoExportMarkdownDir.trim(),
                      todayDateString(segment.recordedAt),
                      formatSingleSegmentMarkdownLine(segment, parent?.speakerMap)
                    )
                    .catch(() => {});
                }
              }

              // Retroactive echo-bleed cleanup: if fast `me` lane finished 3 seconds BEFORE `others`
              // for the same time window, remove any echoed `"Me"` duplicate now that clean `others` arrived!
              if (isDesktop && newlySavedOthers.length > 0) {
                const candidateMeSegs = [
                  ...segmentsRef.current.filter(
                    (s) => s.sessionId === payload.sessionId && s.speaker === "me"
                  ),
                  ...(batchMeSegments.get(payload.sessionId) ?? []),
                ];
                const dedupedIds = new Set<string>();
                for (const meSeg of candidateMeSegs) {
                  if (dedupedIds.has(meSeg.id)) continue;
                  if (
                    isAcousticEchoBleed({
                      candidateText: meSeg.text,
                      candidateStartSec: meSeg.startOffsetSec,
                      candidateEndSec: meSeg.endOffsetSec,
                      existingSegments: newlySavedOthers,
                    })
                  ) {
                    dedupedIds.add(meSeg.id);
                    await repoRef.current.deleteSegment(payload.sessionId, meSeg.id).catch(() => {});
                  }
                }
              }

              if (effectiveSpeaker !== "me") {
                sessionContexts.set(
                  payload.sessionId,
                  meetingRes.turns
                    .slice(-2)
                    .map((t) => `${t.speakerLabel}: ${t.text}`)
                    .join(" ")
                );
              }

              const addedSoFar = (batchCounts.get(payload.sessionId) ?? 0) + addedNow;
              batchCounts.set(payload.sessionId, addedSoFar);

              const latestParent =
                sessionsRef.current.find((s) => s.id === payload.sessionId) ?? parent;
              if (latestParent) {
                const baseCount = segmentsRef.current.filter(
                  (s) => s.sessionId === payload.sessionId
                ).length;
                const persistedRoster =
                  sessionRosters.get(payload.sessionId) ?? latestParent.speakerRoster ?? [];
                await repoRef.current.upsertSession({
                  ...latestParent,
                  speakerRoster: persistedRoster.slice(0, 40),
                  audioStored: latestParent.audioStored || storedAudio,
                  segmentCount: Math.max(latestParent.segmentCount + addedNow, baseCount + addedSoFar),
                  durationSec: Math.max(latestParent.durationSec, Math.round(payload.endOffsetSec)),
                  updatedAt: Date.now(),
                });
              }
            } else if (parent && storedAudio && !parent.audioStored) {
              await repoRef.current.upsertSession({
                ...parent,
                audioStored: true,
                updatedAt: Date.now(),
              });
            }
          } else {
            const result = await routerRef.current.transcribeChunk(payload);

            setUsage(
              recordUsageEvent({
                provider: result.provider,
                audioSec: chunkDur,
                words: result.isSilence ? 0 : countWords(result.text),
              })
            );

            if (!result.isSilence && result.text.trim()) {
              const segment: TranscriptSegment = {
                id: `seg-${payload.id}`,
                sessionId: payload.sessionId,
                chunkIndex: Math.min(99999, Math.max(0, payload.chunkIndex)),
                recordedAt: payload.recordedAt,
                startOffsetSec: Math.max(0, payload.startOffsetSec),
                endOffsetSec: Math.max(payload.startOffsetSec, payload.endOffsetSec),
                speaker: payload.speaker,
                speakerLabel: payload.speaker === "me" ? "Me" : "Speaker 1",
                text: result.text,
                provider: result.provider,
                scriptMode: result.scriptMode,
                createdAt: Date.now(),
              };

              await repoRef.current.upsertSegment(segment);

              const addedSoFar = (batchCounts.get(payload.sessionId) ?? 0) + 1;
              batchCounts.set(payload.sessionId, addedSoFar);
              if (parent) {
                const baseCount = segmentsRef.current.filter(
                  (s) => s.sessionId === payload.sessionId
                ).length;
                await repoRef.current.upsertSession({
                  ...parent,
                  audioStored: parent.audioStored || storedAudio,
                  segmentCount: Math.max(parent.segmentCount + 1, baseCount + addedSoFar),
                  durationSec: Math.max(parent.durationSec, Math.round(payload.endOffsetSec)),
                  updatedAt: Date.now(),
                });
              }

              if (isDesktop && prefsRef.current.autoExportMarkdownDir.trim()) {
                desktopBridge
                  .appendMarkdownLine(
                    prefsRef.current.autoExportMarkdownDir.trim(),
                    todayDateString(segment.recordedAt),
                    formatSingleSegmentMarkdownLine(segment, parent?.speakerMap)
                  )
                  .catch(() => {});
              }
            }
          }

          if (isDesktop) {
            await desktopBridge.completeChunk(
              item.id,
              prefsRef.current.autoDeleteAudioAfterTranscribe,
              storedAudio
            );
          } else if (isMobileNative) {
            await mobileBridge.completeChunk(
              item.id,
              prefsRef.current.autoDeleteAudioAfterTranscribe
            );
          } else {
            await deleteWebChunk(item.id);
          }
          chunkBackoffRef.current.delete(item.id);
          batchDone += 1;
          totalChunkLatencyMs += Math.max(800, Date.now() - chunkStartPerf);
          setPendingChunks((prev) => Math.max(0, prev - 1));
          setPendingBySession((prev) => {
            const next = { ...prev };
            const rem = Math.max(0, (next[item.sessionId] ?? 1) - 1);
            if (rem === 0) delete next[item.sessionId];
            else next[item.sessionId] = rem;
            return next;
          });
          updateLiveProgress();
          return true;
        } catch (err) {
          return failItem(err);
        }
      };

      const drainLane = async (items: typeof prioritizedPending, concurrency: number) => {
        if (items.length === 0) return;
        let consecutiveErrors = 0;
        let cursor = 0;

        // Fire up to `concurrency` (2 parallel API keys) immediately from Chunk #0 onward!
        const workerCount = Math.max(1, Math.min(concurrency, items.length));
        const runWorker = async () => {
          while (cursor < items.length) {
            if (typeof navigator !== "undefined" && !navigator.onLine) break;
            if (consecutiveErrors >= 3) break;
            const nextIdx = cursor++;
            const ok = await processChunkItem(items[nextIdx]);
            if (ok) {
              consecutiveErrors = 0;
            } else {
              consecutiveErrors += 1;
            }
          }
        };

        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      };

      // 2 parallel API keys at a time across Mac, Windows, Android, and Web!
      if (isDesktop) {
        const meLane = prioritizedPending.filter((p) => p.speaker === "me");
        const othersLane = prioritizedPending.filter((p) => p.speaker !== "me");
        if (meLane.length > 0 && othersLane.length > 0) {
          await Promise.all([drainLane(meLane, 1), drainLane(othersLane, 1)]);
        } else {
          await drainLane(prioritizedPending, maxWorkers);
        }
      } else {
        await drainLane(prioritizedPending, maxWorkers);
      }
    } finally {
      isFlushingRef.current = false;
      setTranscribeStepLabel(null);
      await refreshPendingCount();

      // Auto-summarize completed meetings once their final chunk finishes draining (low-token Quick Summary!)
      const hasAnySummaryKey =
        extractGeminiApiKeys(keysRef.current.geminiApiKey).length > 0 ||
        Boolean(keysRef.current.groqApiKey.trim());
      if (
        prefsRef.current.autoSummarizeMeetings &&
        autoSummarizeQueueRef.current.size > 0 &&
        hasAnySummaryKey
      ) {
        const remaining = isDesktop
          ? await desktopBridge.listPendingChunks().catch(() => [])
          : isMobileNative
            ? await mobileBridge.listPendingChunks().catch(() => [])
            : await listPendingWebChunks().catch(() => []);
        // A chunk that keeps failing must not hold back the summary of everything else.
        const pendingSessIds = new Set(
          remaining
            .filter((r) => (chunkBackoffRef.current.get(r.id)?.fails ?? 0) < 6)
            .map((r) => r.sessionId)
        );

        for (const sid of Array.from(autoSummarizeQueueRef.current)) {
          if (pendingSessIds.has(sid)) continue;
          autoSummarizeQueueRef.current.delete(sid);
          const sessSegs = segmentsRef.current.filter((s) => s.sessionId === sid);
          const fallbackSegs =
            sessSegs.length > 0
              ? sessSegs
              : (await localRepo.listAllSegments().catch(() => [])).filter((s) => s.sessionId === sid);
          const targetSess =
            sessionsRef.current.find((s) => s.id === sid) ??
            (await localRepo.listSessions().catch(() => [])).find((s) => s.id === sid);
          const shouldRefresh = forceRefreshSummaryRef.current.has(sid);
          if (targetSess && fallbackSegs.length > 0 && (!targetSess.summary || shouldRefresh)) {
            forceRefreshSummaryRef.current.delete(sid);
            void finishMeetingRef.current(targetSess, fallbackSegs);
          }
        }
      }

      if (rerunFlushRef.current) {
        rerunFlushRef.current = false;
        window.setTimeout(() => {
          flushOfflineQueue();
        }, 50);
      }
    }
  }, [
    isDesktop,
    isMobileNative,
    devicePlatform,
    activeSessionId,
    localRepo,
    refreshPendingCount,
    ingestNativeCompletedResults,
  ]);

  // Network listeners + snappy 2s queue retry poll
  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      showToast("Back online — transcribing queued audio.");
      flushOfflineQueue();
      if (repoRef.current.mode === "firebase") {
        syncLocalAndCloud(true).catch(() => {});
      }
    };
    const handleOffline = () => {
      setIsOnline(false);
      showToast("Offline — audio chunks are queuing safely on device.");
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    flushOfflineQueue();
    const timer = window.setInterval(() => {
      flushOfflineQueue();
    }, 2000);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      clearInterval(timer);
    };
  }, [flushOfflineQueue, syncLocalAndCloud, showToast]);

  // Startup Power-Off / Crash Recovery: heal stale `status: "recording"` sessions & recover interrupted Android audio journal
  useEffect(() => {
    if (healedStaleSessionsRef.current || sessions.length === 0) return;
    healedStaleSessionsRef.current = true;

    (async () => {
      try {
        let nativeActive = false;
        let recoveredCount = 0;
        if (isMobileNative) {
          const st = await mobileBridge.isRecordingActive();
          nativeActive = st.active;
          recoveredCount = await mobileBridge.checkRecoveredChunks();
        } else if (isDesktop) {
          nativeActive = await desktopBridge.isRecordingActive();
        }

        if (recoveredCount > 0) {
          showToast(
            `Recovered ${recoveredCount} interrupted audio chunk${recoveredCount === 1 ? "" : "s"} — transcribing now.`
          );
          flushOfflineQueue();
        }

        if (nativeActive || isRecordingRef.current) return;

        // The app may have been closed before a meeting's last parts were written. Pick its summary
        // up again; the queue below waits until nothing from that meeting is pending.
        const unsummarized = sessions.filter(
          (s) =>
            s.mode === "meeting" &&
            s.status === "completed" &&
            s.device === devicePlatform &&
            !s.summary &&
            Date.now() - (s.endedAt ?? s.updatedAt) < 24 * 3600 * 1000
        );
        if (prefsRef.current.autoSummarizeMeetings) {
          for (const s of unsummarized) autoSummarizeQueueRef.current.add(s.id);
        }

        const staleRecording = sessions.filter((s) => s.status === "recording");
        for (const s of staleRecording) {
          const segs = segmentsRef.current.filter((seg) => seg.sessionId === s.id);
          const maxEndOffset = segs.reduce((m, seg) => Math.max(m, seg.endOffsetSec), 0);
          const measuredSec = Math.max(s.durationSec, Math.round(maxEndOffset));
          const computedDur =
            measuredSec > 0
              ? measuredSec
              : Math.max(1, Math.min(28800, Math.round((s.updatedAt - s.startedAt) / 1000)));
          const healed: RecordingSession = {
            ...s,
            status: "completed",
            endedAt: s.endedAt ?? s.updatedAt ?? Date.now(),
            durationSec: computedDur,
            segmentCount: Math.max(s.segmentCount, segs.length),
            updatedAt: Date.now(),
          };
          await repoRef.current.upsertSession(healed).catch(() => {});
          if (prefsRef.current.autoSummarizeMeetings && healed.mode === "meeting" && !healed.summary) {
            if (segs.length > 0) {
              autoSummarizeQueueRef.current.add(healed.id);
            }
          }
        }
        if (staleRecording.length > 0 || autoSummarizeQueueRef.current.size > 0) {
          flushOfflineQueue();
        }
      } catch {
        // non-fatal recovery check
      }
    })();
  }, [sessions, isMobileNative, isDesktop, devicePlatform, localRepo, flushOfflineQueue, showToast]);

  // Persist compact speech WAV chunks locally + cloud during Instant Live Words mode so exact-voice playback ALWAYS works
  const flushLiveAudioChannel = useCallback(
    async (channel: SpeakerChannel) => {
      const buf = liveAudioBufRef.current.get(channel);
      if (!buf || buf.totalBytes < 3200) {
        liveAudioBufRef.current.delete(channel);
        return;
      }
      liveAudioBufRef.current.delete(channel);
      const merged = new Uint8Array(buf.totalBytes);
      let cursor = 0;
      for (const p of buf.parts) {
        merged.set(p, cursor);
        cursor += p.byteLength;
      }
      const wavBytes = encodePcm16BytesToMeetingWav(merged, 16000);
      const cIdx = liveAudioChunkSeqRef.current++;
      const audioChunk = await compactAudio({
        id: `${buf.sessionId}-liveaudio-${channel}-${cIdx}-${Date.now()}`,
        sessionId: buf.sessionId,
        chunkIndex: cIdx,
        channel,
        startOffsetSec: Math.max(0, buf.startOffsetSec),
        endOffsetSec: Math.max(buf.startOffsetSec + 0.5, buf.endOffsetSec),
        mimeType: "audio/wav",
        audioBytes: wavBytes,
      });
      try {
        await saveMeetingAudioChunk(audioChunk);
        audioUploader.kick();
        if (isDesktop) {
          await desktopBridge
            .keepMeetingAudioFile(
              buf.sessionId,
              `${audioChunk.id}.${audioFileExtension(audioChunk.mimeType)}`,
              audioChunk.audioBytes
            )
            .catch(() => {});
        }
      } catch (err) {
        showToast(`Could not save meeting audio: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      const parent = sessionsRef.current.find((s) => s.id === buf.sessionId);
      if (parent && !parent.audioStored) {
        const updated = { ...parent, audioStored: true, updatedAt: Date.now() };
        await repoRef.current.upsertSession(updated).catch(() => {});
      }
    },
    [isDesktop, audioUploader, showToast]
  );

  const flushAllLiveAudioBuffers = useCallback(async () => {
    const channels = Array.from(liveAudioBufRef.current.keys());
    await Promise.all(channels.map((ch) => flushLiveAudioChannel(ch)));
  }, [flushLiveAudioChannel]);

  const appendLiveAudioFrame = useCallback(
    (sessionId: string, channel: SpeakerChannel, pcmBytes: Uint8Array, offsetSec: number, durationSec: number) => {
      if (!prefsRef.current.keepMeetingAudio || pcmBytes.byteLength === 0) return;
      const existing = liveAudioBufRef.current.get(channel);
      // Live frames pause while nobody speaks or the phone screen is off. Joining audio from before
      // and after a longer break would save it at the wrong time, so start a new part instead.
      const gapSec = existing ? offsetSec - existing.endOffsetSec : 0;
      if (existing && (existing.sessionId !== sessionId || gapSec > 3 || gapSec < -1)) {
        void flushLiveAudioChannel(channel);
      } else if (existing && gapSec > 0.05) {
        const silence = new Uint8Array(Math.round(gapSec * 16000) * 2);
        existing.parts.push(silence);
        existing.totalBytes += silence.byteLength;
      }
      if (!existing || !liveAudioBufRef.current.has(channel)) {
        liveAudioBufRef.current.set(channel, {
          sessionId,
          parts: [pcmBytes],
          totalBytes: pcmBytes.byteLength,
          startOffsetSec: Math.max(0, offsetSec),
          endOffsetSec: Math.max(offsetSec, offsetSec + durationSec),
        });
        return;
      }
      existing.parts.push(pcmBytes);
      existing.totalBytes += pcmBytes.byteLength;
      existing.endOffsetSec = Math.max(existing.endOffsetSec, offsetSec + durationSec);
      // Flush compact 12-second speech WAV chunk (384 KB @ 16kHz PCM) for crisp playback & cloud sync
      if (existing.totalBytes >= 384_000) {
        void flushLiveAudioChannel(channel);
      }
    },
    [flushLiveAudioChannel]
  );

  // Core capture starter shared by New Recording AND Resume (mid-meeting Pause OR completed meeting!)
  const isStartingRef = useRef(false);
  const [isStarting, setIsStarting] = useState(false);
  const beginCaptureForSession = useCallback(
    async (opts: {
      session: RecordingSession;
      initialOffsetSec: number;
      initialChunkIndex: number;
    }): Promise<boolean> => {
      const { session, initialOffsetSec, initialChunkIndex } = opts;
      const sessionId = session.id;
      const targetMode = session.mode;
      const captureStartedMs = Date.now();
      const permissionHint = window.setTimeout(() => {
        if (isDesktop) showToast("Waiting for the microphone. If macOS asks, click Allow.");
      }, 2000);
      const baseOffset = Math.max(0, initialOffsetSec);
      const baseChunkIdx = Math.max(0, Math.floor(initialChunkIndex));

      const wantsLiveStream = prefsRef.current.meetingTranscriptionMode === "live_stream";
      const hasGeminiKeys = countGeminiApiKeys(keysRef.current.geminiApiKey) > 0;
      const onlineNow = typeof navigator === "undefined" ? true : navigator.onLine;
      const useLiveStream = wantsLiveStream && hasGeminiKeys && onlineNow;

      if (wantsLiveStream && !useLiveStream) {
        showToast(
          !onlineNow
            ? "Offline — recording safe local chunks; will transcribe automatically when back online."
            : "Add a free Gemini API key to use Instant Live Words (recording in speaker-label mode)."
        );
      }

      const tearDownLiveStreams = async () => {
        meetingPreviewRef.current?.stop();
        meetingPreviewRef.current = null;
        if (liveAckTimerRef.current) {
          window.clearInterval(liveAckTimerRef.current);
          liveAckTimerRef.current = null;
        }
        if (liveUnlistenRef.current) {
          liveUnlistenRef.current();
          liveUnlistenRef.current = null;
        }
        const activeList = Object.values(liveSessionsRef.current);
        liveSessionsRef.current = {};
        liveInterimByChannelRef.current = {};
        await Promise.all(activeList.map((s) => s?.stop().catch(() => {})));
        await flushAllLiveAudioBuffers();
        setLiveInterimText("");
        activeRecordingLiveStreamRef.current = false;
      };

      const createLiveChannel = (channel: SpeakerChannel): GeminiTranscribeLiveSession => {
        const vocab = Array.from(
          new Set([
            ...(prefsRef.current.customVocabulary ?? []),
            ...(prefsRef.current.dictionaryEntries ?? []).map((d) => d.word.trim()).filter(Boolean),
          ])
        );
        return new GeminiTranscribeLiveSession({
          apiKey: keysRef.current.geminiApiKey,
          model: GEMINI_TRANSCRIBE_LIVE_MODEL,
          speaker: channel,
          customVocabulary: vocab,
          onStatusChange: (st) => {
            if (st === "live") {
              setTranscribeError(null);
              setTranscribeStepLabel("Writing words live as you speak");
            } else if (st === "connecting" || st === "reconnecting") {
              setTranscribeStepLabel("Connecting live speech writer…");
            } else if (st === "offline_fallback") {
              setTranscribeStepLabel("Offline — saving audio safely on this device");
            }
          },
          onInterimText: (ev) => {
            if (ev.text.trim()) {
              liveInterimByChannelRef.current[ev.speaker] = ev.text.trim();
            } else {
              delete liveInterimByChannelRef.current[ev.speaker];
            }
            const combined = Object.entries(liveInterimByChannelRef.current)
              .map(([spk, txt]) =>
                isDesktop && targetMode === "meeting"
                  ? `${spk === "me" ? "Me" : "Speaker 1"}: ${txt}`
                  : txt
              )
              .filter(Boolean)
              .join(" · ");
            setLiveInterimText(combined);
          },
          onFinalUtterance: async (ev) => {
            const formatted = await routerRef.current.formatLiveUtterance(ev.text);
            if (!formatted) return;
            const speakerLabel = ev.speaker === "me" ? "Me" : "Speaker 1";
            if (
              isDesktop &&
              ev.speaker === "me" &&
              isAcousticEchoBleed({
                candidateText: formatted,
                candidateStartSec: ev.startOffsetSec,
                candidateEndSec: ev.endOffsetSec,
                existingSegments: segmentsRef.current.filter(
                  (s) => s.sessionId === sessionId && s.speaker === "others"
                ),
              })
            ) {
              return;
            }
            const seq = liveSegSeqRef.current++;
            const seg: TranscriptSegment = {
              id: `seg-${sessionId}-live-${seq}-${Date.now()}`,
              sessionId,
              chunkIndex: seq,
              recordedAt: Math.max(
                1,
                captureStartedMs + Math.round(Math.max(0, ev.startOffsetSec - baseOffset) * 1000)
              ),
              startOffsetSec: Math.max(baseOffset, ev.startOffsetSec),
              endOffsetSec: Math.max(Math.max(baseOffset, ev.startOffsetSec) + 0.3, ev.endOffsetSec),
              speaker: ev.speaker,
              speakerLabel,
              text: formatted,
              provider: "gemini",
              scriptMode: prefsRef.current.scriptMode,
              createdAt: Date.now(),
            };
            await repoRef.current.upsertSegment(seg);
            const parent = sessionsRef.current.find((s) => s.id === sessionId);
            if (parent) {
              const updatedParent: RecordingSession = {
                ...parent,
                segmentCount: parent.segmentCount + 1,
                durationSec: Math.max(parent.durationSec, Math.round(seg.endOffsetSec)),
                updatedAt: Date.now(),
              };
              await repoRef.current.upsertSession(updatedParent);
            }
            setUsage(
              recordUsageEvent({
                provider: "gemini",
                model: ev.modelUsed,
                audioSec: Math.max(1, ev.endOffsetSec - ev.startOffsetSec),
                words: countWords(formatted),
              })
            );
            if (isDesktop && prefsRef.current.autoExportMarkdownDir.trim()) {
              desktopBridge
                .appendMarkdownLine(
                  prefsRef.current.autoExportMarkdownDir.trim(),
                  todayDateString(seg.recordedAt),
                  formatSingleSegmentMarkdownLine(seg, parent?.speakerMap)
                )
                .catch(() => {});
            }
          },
          onOfflineFallbackPcm: async ({ speaker, wavBytes, startOffsetSec, endOffsetSec }) => {
            const fbIdx = liveSegSeqRef.current++;
            await enqueueWebAudioChunk({
              id: `${sessionId}-livefb-${fbIdx}-${Date.now()}`,
              sessionId,
              chunkIndex: fbIdx,
              speaker,
              recordedAt: Math.max(
                1,
                captureStartedMs + Math.round(Math.max(0, startOffsetSec - baseOffset) * 1000)
              ),
              startOffsetSec: Math.max(baseOffset, startOffsetSec),
              endOffsetSec: Math.max(Math.max(baseOffset, startOffsetSec) + 0.5, endOffsetSec),
              mimeType: "audio/wav",
              audioBytes: wavBytes,
            });
            await refreshPendingCount();
            flushOfflineQueue();
          },
        });
      };

      try {
        await repoRef.current.upsertSession(session);
        if (isMobileNative) {
          await mobileBridge.registerSessionMeta({
            sessionId: session.id,
            title: session.title,
            mode: session.mode,
            startedAt: session.startedAt,
            tags: session.tags,
            status: "recording",
            endedAt: 0,
            durationSec: session.durationSec,
          });
        }

        if (useLiveStream) {
          liveSegSeqRef.current = baseChunkIdx;
          liveAudioChunkSeqRef.current = baseChunkIdx;
          liveAudioBufRef.current.clear();
          liveInterimByChannelRef.current = {};
          setLiveInterimText("");
          activeRecordingLiveStreamRef.current = true;

          if (isDesktop) {
            const meLive = createLiveChannel("me");
            liveSessionsRef.current.me = meLive;
            void meLive.start();
            if (targetMode === "meeting") {
              const othersLive = createLiveChannel("others");
              liveSessionsRef.current.others = othersLive;
              void othersLive.start();
            }
            liveUnlistenRef.current = await desktopBridge.onLivePcmFrame((frame) => {
              const target =
                liveSessionsRef.current[frame.speaker] ?? liveSessionsRef.current.me;
              target?.pushPcm16Base64(frame.pcm16Base64, frame.offsetSec, frame.durationSec);
              appendLiveAudioFrame(
                sessionId,
                frame.speaker,
                decodeBase64ToBytes(frame.pcm16Base64),
                frame.offsetSec,
                frame.durationSec
              );
            });
            await desktopBridge.startRecording({
              sessionId,
              captureSystemAudio: targetMode === "meeting",
              chunkDurationSec: prefsRef.current.chunkDurationSec,
              liveStream: true,
              initialOffsetSec: baseOffset,
              initialChunkIndex: baseChunkIdx,
            });
          } else if (isMobileNative) {
            const roomLive = createLiveChannel("mixed");
            liveSessionsRef.current.mixed = roomLive;
            void roomLive.start();
            liveUnlistenRef.current = await mobileBridge.onLivePcmFrame((frame) => {
              liveSessionsRef.current.mixed?.pushPcm16Base64(
                frame.pcm16Base64,
                frame.offsetSec,
                frame.durationSec
              );
              appendLiveAudioFrame(
                sessionId,
                frame.speaker,
                decodeBase64ToBytes(frame.pcm16Base64),
                frame.offsetSec,
                frame.durationSec
              );
            });
            await mobileBridge.ackLiveStream();
            liveAckTimerRef.current = window.setInterval(() => {
              mobileBridge.ackLiveStream().catch(() => {});
            }, 3000);
            await mobileBridge.startRecording({
              sessionId,
              chunkDurationSec: prefsRef.current.chunkDurationSec,
              routingMode: mobileMicModeRef.current,
              liveStream: true,
              initialOffsetSec: baseOffset,
              initialChunkIndex: baseChunkIdx,
            });
          } else {
            const webLive = createLiveChannel("me");
            liveSessionsRef.current.me = webLive;
            void webLive.start();
            webLiveStreamerRef.current = new WebLivePcmStreamer({
              onPcmFrame: ({ pcmBytes, offsetSec, durationSec }) => {
                liveSessionsRef.current.me?.pushPcm16Bytes(pcmBytes, offsetSec, durationSec);
                appendLiveAudioFrame(sessionId, "me", pcmBytes, offsetSec, durationSec);
              },
              onLevel: (lv) => publishAudioLevels(lv),
            });
            await webLiveStreamerRef.current.start({ initialOffsetSec: baseOffset });
          }
        } else if (isDesktop) {
          const preview = hasGeminiKeys && onlineNow;
          if (preview) {
            meetingPreviewRef.current = new MeetingPreview({
              apiKey: keysRef.current.geminiApiKey,
              vocabulary: (prefsRef.current.dictionaryEntries ?? []).map((d) => d.word.trim()).filter(Boolean),
              scriptMode: prefsRef.current.scriptMode,
              channels: targetMode === "meeting" ? ["me", "others"] : ["me"],
              onText: setLiveInterimText,
            });
            liveUnlistenRef.current = await desktopBridge.onLivePcmFrame((f) => meetingPreviewRef.current?.push(f));
          }
          await desktopBridge.startRecording({
            sessionId,
            captureSystemAudio: targetMode === "meeting",
            chunkDurationSec: prefsRef.current.chunkDurationSec,
            livePreview: preview,
            initialOffsetSec: baseOffset,
            initialChunkIndex: baseChunkIdx,
          });
        } else if (isMobileNative) {
          await mobileBridge.startRecording({
            sessionId,
            chunkDurationSec: prefsRef.current.chunkDurationSec,
            routingMode: mobileMicModeRef.current,
            liveStream: false,
            initialOffsetSec: baseOffset,
            initialChunkIndex: baseChunkIdx,
          });
        } else {
          if (!webRecorderRef.current) {
            webRecorderRef.current = new WebContinuousRecorder({
              onChunkReady: async (chunk) => {
                await enqueueWebAudioChunk(chunk);
                await refreshPendingCount();
                flushOfflineQueue();
              },
              onLevel: (lv) => publishAudioLevels(lv),
            });
          }
          await webRecorderRef.current.start({
            sessionId,
            chunkDurationSec: prefsRef.current.chunkDurationSec,
            initialOffsetSec: baseOffset,
            initialChunkIndex: baseChunkIdx,
          });
        }

        accumulatedElapsedSecRef.current = baseOffset;
        setMode(targetMode);
        setDetectedMeetingApp(null);
        setSelectedSessionId(sessionId);
        setActiveSessionId(sessionId);
        setIsPaused(false);
        setPausedSessionId(null);
        // Time spent answering a permission prompt is not recording time
        setRecordStartedAt(useLiveStream ? captureStartedMs : Date.now());
        setIsRecording(true);
        setActiveTab("timeline");
        return true;
      } catch (err) {
        await tearDownLiveStreams();
        // Nothing was recorded, so do not leave a meeting behind that claims to be live
        if (initialOffsetSec === 0 && initialChunkIndex === 0) {
          await repoRef.current.deleteSession(sessionId).catch(() => {});
        } else {
          await patchSession(sessionId, () => ({ status: "completed", endedAt: Date.now() })).catch(() => {});
        }
        showToast(`Could not start recording: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      } finally {
        window.clearTimeout(permissionHint);
      }
    },
    [
      isDesktop,
      isMobileNative,
      localRepo,
      flushOfflineQueue,
      refreshPendingCount,
      appendLiveAudioFrame,
      flushAllLiveAudioBuffers,
      patchSession,
      showToast,
    ]
  );

  const tearDownActiveCapture = useCallback(async () => {
    const wasLiveStream = activeRecordingLiveStreamRef.current;
    try {
      if (isDesktop) {
        await desktopBridge.stopRecording();
      } else if (isMobileNative) {
        await mobileBridge.stopRecording();
      } else if (wasLiveStream) {
        await webLiveStreamerRef.current?.stop();
        webLiveStreamerRef.current = null;
      } else {
        await webRecorderRef.current?.stop();
      }
    } catch (err) {
      showToast(`Stop warning: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (meetingPreviewRef.current) {
      meetingPreviewRef.current.stop();
      meetingPreviewRef.current = null;
      liveUnlistenRef.current?.();
      liveUnlistenRef.current = null;
    }
    if (wasLiveStream) {
      if (liveAckTimerRef.current) {
        window.clearInterval(liveAckTimerRef.current);
        liveAckTimerRef.current = null;
      }
      if (liveUnlistenRef.current) {
        liveUnlistenRef.current();
        liveUnlistenRef.current = null;
      }
      const activeSockets = Object.values(liveSessionsRef.current);
      liveSessionsRef.current = {};
      liveInterimByChannelRef.current = {};
      await Promise.all(activeSockets.map((s) => s?.stop().catch(() => {})));
      await flushAllLiveAudioBuffers();
      setLiveInterimText("");
      activeRecordingLiveStreamRef.current = false;
    }
    return wasLiveStream;
  }, [isDesktop, isMobileNative, flushAllLiveAudioBuffers, showToast]);

  // Start a brand-new continuous recording
  const startRecordingSession = useCallback(
    async (targetMode: RecordingMode, titleOverride?: string) => {
      if (isRecordingRef.current || isStartingRef.current) return;

      // If another session was paused, finalize it cleanly before starting a brand-new one
      if (isPausedRef.current && pausedSessionIdRef.current) {
        const prevPaused = sessionsRef.current.find((s) => s.id === pausedSessionIdRef.current);
        if (prevPaused) {
          const completedPrev: RecordingSession = {
            ...prevPaused,
            status: "completed",
            endedAt: Date.now(),
            durationSec: Math.max(prevPaused.durationSec, Math.round(accumulatedElapsedSecRef.current)),
            updatedAt: Date.now(),
          };
          await repoRef.current.upsertSession(completedPrev).catch(() => {});
        }
        setIsPaused(false);
        setPausedSessionId(null);
      }

      const now = Date.now();
      const sessionId = `sess-${now}-${Math.random().toString(36).slice(2, 7)}`;
      const clock = new Date(now).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const defaultTitle =
        titleOverride ||
        (targetMode === "meeting" ? `Meeting · ${clock}` : `Field Note · ${clock}`);

      const newSession: RecordingSession = {
        id: sessionId,
        title: defaultTitle,
        mode: targetMode,
        device: devicePlatform,
        status: "recording",
        startedAt: now,
        endedAt: null,
        durationSec: 0,
        segmentCount: 0,
        tags: titleOverride ? [titleOverride.toLowerCase().replace(/\s+/g, "-")] : [],
        updatedAt: now,
      };

      // Starting can take a few seconds. Pressing Record again meanwhile must not start a second one.
      isStartingRef.current = true;
      setIsStarting(true);
      try {
        await beginCaptureForSession({
          session: newSession,
          initialOffsetSec: 0,
          initialChunkIndex: 0,
        });
      } finally {
        isStartingRef.current = false;
        setIsStarting(false);
      }
    },
    [devicePlatform, localRepo, beginCaptureForSession]
  );

  // Pause an active recording WITHOUT ending or summarizing the meeting (can Resume seamlessly anytime!)
  const pauseRecordingSession = useCallback(async () => {
    if (!isRecordingRef.current) return;
    const currentSid = activeSessionIdRef.current;
    suppressAndroidStopRef.current = currentSid;
    const totalSec = recordStartedAt
      ? accumulatedElapsedSecRef.current + (Date.now() - recordStartedAt) / 1000
      : accumulatedElapsedSecRef.current;
    accumulatedElapsedSecRef.current = Math.max(0, totalSec);

    await tearDownActiveCapture();

    if (currentSid) {
      const existing = sessionsRef.current.find((s) => s.id === currentSid);
      if (existing) {
        const pausedUpdate: RecordingSession = {
          ...existing,
          durationSec: Math.max(existing.durationSec, Math.round(accumulatedElapsedSecRef.current)),
          updatedAt: Date.now(),
        };
        await repoRef.current.upsertSession(pausedUpdate).catch(() => {});
      }
    }

    setIsRecording(false);
    setIsPaused(true);
    setPausedSessionId(currentSid);
    setRecordStartedAt(null);
    publishAudioLevels({ me: 0, others: 0 });
    showToast("Meeting paused — press Resume anytime to continue.");
    void flushOfflineQueue();
  }, [recordStartedAt, tearDownActiveCapture, localRepo, flushOfflineQueue, showToast]);

  // Stop & finalize either an active OR paused meeting and trigger its summary
  const stopRecordingSession = useCallback(async () => {
    if (!isRecordingRef.current && !isPausedRef.current) return;
    const stoppedSessionId = activeSessionIdRef.current ?? pausedSessionIdRef.current;
    const wasActive = isRecordingRef.current;

    let wasLiveStream = false;
    if (wasActive) {
      const totalSec = recordStartedAt
        ? accumulatedElapsedSecRef.current + (Date.now() - recordStartedAt) / 1000
        : accumulatedElapsedSecRef.current;
      accumulatedElapsedSecRef.current = Math.max(0, totalSec);
      wasLiveStream = await tearDownActiveCapture();
    }

    if (stoppedSessionId) {
      const existing = sessionsRef.current.find((s) => s.id === stoppedSessionId);
      if (existing) {
        const completed: RecordingSession = {
          ...existing,
          status: "completed",
          endedAt: Date.now(),
          durationSec: Math.max(
            1,
            existing.durationSec,
            Math.round(accumulatedElapsedSecRef.current)
          ),
          updatedAt: Date.now(),
        };
        await repoRef.current.upsertSession(completed);
        if (isMobileNative) {
          await mobileBridge.registerSessionMeta({
            sessionId: completed.id,
            title: completed.title,
            mode: completed.mode,
            startedAt: completed.startedAt,
            tags: completed.tags,
            status: "completed",
            endedAt: completed.endedAt ?? Date.now(),
            durationSec: completed.durationSec,
          });
        }
        if (prefsRef.current.autoSummarizeMeetings && existing.mode === "meeting") {
          autoSummarizeQueueRef.current.add(stoppedSessionId);
        }
      }
    }

    accumulatedElapsedSecRef.current = 0;
    setIsRecording(false);
    setIsPaused(false);
    setPausedSessionId(null);
    setActiveSessionId(null);
    setRecordStartedAt(null);
    publishAudioLevels({ me: 0, others: 0 });
    if (wasActive) {
      setTranscribeStepLabel(
        wasLiveStream ? "Writing a short summary…" : "Finishing the last spoken part…"
      );
    }
    await flushOfflineQueue();
    if (repoRef.current.mode === "firebase") {
      syncLocalAndCloud(true).catch(() => {});
    }
  }, [recordStartedAt, tearDownActiveCapture, localRepo, flushOfflineQueue, syncLocalAndCloud]);

  // Resume EITHER a paused meeting OR any previously completed meeting (Wispr Flow style "Resume" button!)
  const resumeRecordingSession = useCallback(
    async (targetSession?: RecordingSession) => {
      if (isStartingRef.current) return;
      const sess =
        targetSession ??
        sessionsRef.current.find((s) => s.id === pausedSessionIdRef.current) ??
        sessionsRef.current.find((s) => s.id === selectedSessionIdRef.current);
      if (!sess) {
        await startRecordingSession(mode);
        return;
      }
      if (isRecordingRef.current && activeSessionIdRef.current === sess.id) {
        return;
      }
      if (isRecordingRef.current) {
        await stopRecordingSession();
      }

      const existingSegs = segmentsRef.current.filter((s) => s.sessionId === sess.id);
      const existingAudio = await listMeetingAudioChunks(sess.id).catch(() => []);
      const maxSegEnd = existingSegs.reduce((m, s) => Math.max(m, s.endOffsetSec), 0);
      const maxAudioEnd = existingAudio.reduce((m, c) => Math.max(m, c.endOffsetSec), 0);
      const pausedCarry =
        isPausedRef.current && pausedSessionIdRef.current === sess.id
          ? accumulatedElapsedSecRef.current
          : 0;
      const baseOffsetSec = Math.max(sess.durationSec || 0, maxSegEnd, maxAudioEnd, pausedCarry);
      const maxSegIdx = existingSegs.reduce((m, s) => Math.max(m, s.chunkIndex), -1);
      const maxAudioIdx = existingAudio.reduce((m, c) => Math.max(m, c.chunkIndex), -1);
      const nextChunkIndex = Math.max(maxSegIdx, maxAudioIdx) + 1;

      if (sess.summary) {
        forceRefreshSummaryRef.current.add(sess.id);
      }

      const reopened: RecordingSession = {
        ...sess,
        status: "recording",
        endedAt: null,
        updatedAt: Date.now(),
      };

      isStartingRef.current = true;
      setIsStarting(true);
      try {
        const started = await beginCaptureForSession({
          session: reopened,
          initialOffsetSec: baseOffsetSec,
          initialChunkIndex: nextChunkIndex,
        });
        if (started) showToast(`Resumed "${sess.title}"`);
      } finally {
        isStartingRef.current = false;
        setIsStarting(false);
      }
    },
    [mode, startRecordingSession, stopRecordingSession, beginCaptureForSession, showToast]
  );

  const handlePauseResume = useCallback(async () => {
    if (isRecordingRef.current) {
      await pauseRecordingSession();
    } else if (isPausedRef.current) {
      await resumeRecordingSession();
    }
  }, [pauseRecordingSession, resumeRecordingSession]);

  const handleStartStop = useCallback(async () => {
    if (isRecordingRef.current || isPausedRef.current) {
      await stopRecordingSession();
    } else {
      await startRecordingSession(mode);
    }
  }, [mode, startRecordingSession, stopRecordingSession]);

  const handleRunMeetingAction = useCallback(
    async (
      session: RecordingSession,
      sessionSegments: TranscriptSegment[],
      instruction: string
    ): Promise<string> => {
      const hasGemini = extractGeminiApiKeys(keysRef.current.geminiApiKey).length > 0;
      const hasGroq = Boolean(keysRef.current.groqApiKey.trim());
      if (!hasGemini && !hasGroq) {
        openSettings("providers");
        throw new Error("Add a free Gemini or Groq API key in Settings first.");
      }
      const res = await runMeetingAction({
        apiKey: keysRef.current.geminiApiKey,
        model: keysRef.current.geminiModel || "gemini-3.1-flash-lite",
        groqApiKey: keysRef.current.groqApiKey,
        groqModel: keysRef.current.groqPolishModel,
        session,
        segments: sessionSegments,
        instruction,
      });
      setUsage(
        recordUsageEvent({
          provider: res.modelUsed.includes("gemini") ? "gemini" : "groq",
          model: res.modelUsed,
          audioSec: 0,
          kind: "summary",
        })
      );
      return res.text;
    },
    [openSettings]
  );

  // Wispr Flow Pipelined Quick Dictation — split into start / finish / cancel with live step-by-step feedback
  const clearDictationBannerLater = useCallback((ms = 7000) => {
    if (dictationBannerTimerRef.current) window.clearTimeout(dictationBannerTimerRef.current);
    dictationBannerTimerRef.current = window.setTimeout(() => {
      setDictationPhase((curr) => (curr === "done" || curr === "error" ? "idle" : curr));
    }, ms);
  }, []);

  /** `fromKey`: the voice key already started the microphone and the bar. */
  const startDictationCapture = useCallback(async (fromKey = false) => {
    if (isDictatingRef.current) return;
    isDictatingRef.current = true;
    if (dictationBannerTimerRef.current) window.clearTimeout(dictationBannerTimerRef.current);
    setLastDictatedText("");
    setDictationPhase("listening");
    setLiveDictationPreview("");
    setIsDictating(true);

    const run = async () => {
      if (isDesktop) {
        liveDictationRef.current = routerRef.current.startLiveDictation((text) => {
          setLiveDictationPreview(text);
          desktopBridge.setDictationPreview(text).catch(() => {});
        });
        if (!fromKey) await desktopBridge.startDictation(true);
      } else {
        dictationSessionRef.current = routerRef.current.createPipelinedDictationSession(setLiveDictationPreview);
        webDictationRef.current ??= new WebDictationRecorder();
        await webDictationRef.current.start();
      }
    };
    const started = run();
    dictationStartPromiseRef.current = started;
    try {
      await started;
    } catch (err) {
      isDictatingRef.current = false;
      setIsDictating(false);
      liveDictationRef.current?.cancel();
      liveDictationRef.current = null;
      dictationSessionRef.current = null;
      const msg = err instanceof Error ? err.message : String(err);
      setDictationPhase("error");
      setDictationBannerText(msg);
      clearDictationBannerLater(6000);
      if (isDesktop) desktopBridge.showDictationMessage(msg).catch(() => {});
      showToast(msg);
    } finally {
      if (dictationStartPromiseRef.current === started) dictationStartPromiseRef.current = null;
    }
  }, [isDesktop, clearDictationBannerLater, showToast]);

  /** Counts a dictation and adds it to the day's list. */
  const saveDictation = useCallback(
    async (d: PhoneDictation) => {
      setUsage(
        recordUsageEvent({
          provider: d.provider,
          model: d.provider === "groq" ? keysRef.current.groqModel : keysRef.current.geminiModel,
          audioSec: Math.max(2, d.seconds),
          words: countWords(d.text),
          isDictation: true,
          usedGroqPolish: d.polishedByGroq,
          groqPolishModel: keysRef.current.groqPolishModel,
        })
      );
      const day = todayDateString(d.at);
      const sessionId = `dict-${day}`;
      const earlier = segmentsRef.current.filter((s) => s.sessionId === sessionId).length;
      if (!localRepo.getSession(sessionId)) {
        await repoRef.current.upsertSession({
          id: sessionId,
          title: `Quick Dictations · ${day}`,
          mode: "dictation",
          device: devicePlatform,
          status: "completed",
          startedAt: d.at,
          endedAt: d.at,
          durationSec: 0,
          segmentCount: 1,
          tags: ["dictation"],
          updatedAt: Date.now(),
        });
      }
      await repoRef.current.upsertSegment({
        id: `dseg-${d.at}`,
        sessionId,
        chunkIndex: Math.min(99999, earlier),
        recordedAt: d.at,
        startOffsetSec: 0,
        endOffsetSec: Math.max(1, Math.round(d.seconds)),
        speaker: "me",
        text: d.text,
        provider: d.provider,
        scriptMode: d.scriptMode,
        createdAt: d.at,
      });
    },
    [localRepo, devicePlatform]
  );

  // The question about a call can be closed here or in the floating bar
  useEffect(() => onQuietCall(() => setDetectedMeetingApp(null)), []);

  const [voiceTypingOn, setVoiceTypingOn] = useState<boolean | null>(isDesktop ? isDictationOn() : null);
  // Voice typing in other apps runs without this page, so look whenever Fennec is opened
  useEffect(() => {
    if (!isMobileNative || !isDataReady) return;
    let collecting = false;
    const look = async () => {
      if (document.visibilityState !== "visible" || collecting) return;
      collecting = true;
      try {
        setVoiceTypingOn(await mobileBridge.voiceTypingOn());
        for (const d of await mobileBridge.listDictations()) {
          await saveDictation(d);
          await mobileBridge.ackDictations(d.at);
        }
      } catch {
        // They stay on the phone's list until the next time
      } finally {
        collecting = false;
      }
    };
    void look();
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, [isMobileNative, isDataReady, saveDictation]);

  const switchVoiceTyping = useCallback(
    async (on: boolean) => {
      try {
        if (isDesktop) {
          setDictationOn(on);
          setVoiceTypingOn(on);
          if (!on && isDictatingRef.current) await cancelDictationRef.current();
          const prefs = prefsRef.current;
          await desktopBridge.updateShortcuts(prefs.recordShortcut, prefs.dictationShortcut);
        } else if (on) await mobileBridge.turnOnVoiceTyping();
        else {
          await mobileBridge.turnOffVoiceTyping();
          setVoiceTypingOn(false);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [isDesktop, showToast]
  );

  const finishDictationCapture = useCallback(async () => {
    // The key can be released before the microphone has finished opening
    await dictationStartPromiseRef.current?.catch(() => {});
    if (!isDictatingRef.current) return;
    isDictatingRef.current = false;
    setIsDictating(false);
    setDictationPhase("transcribing");
    const live = liveDictationRef.current;
    liveDictationRef.current = null;
    const pipe = dictationSessionRef.current;
    dictationSessionRef.current = null;

    const fail = (msg: string) => {
      setLiveDictationPreview("");
      setDictationPhase("error");
      setDictationBannerText(msg);
      clearDictationBannerLater(5000);
      if (isDesktop) desktopBridge.showDictationMessage(msg).catch(() => {});
      else showToast(msg);
    };

    try {
      let result: TranscriptionResult;
      let durationSec = 0;
      if (isDesktop) {
        const captured = await desktopBridge.stopDictation();
        if (!captured || !live) {
          live?.cancel();
          setDictationPhase("idle");
          return;
        }
        durationSec = captured.durationSec;
        const audioBytes = captured.base64Wav
          ? Uint8Array.from(atob(captured.base64Wav), (c) => c.charCodeAt(0))
          : null;
        result = await live.finish({
          audioBytes,
          mimeType: captured.mimeType,
          heardSpeech: captured.heardSpeech,
          activeApp: captured.activeApp ?? undefined,
        });
      } else {
        const captured = await webDictationRef.current?.stop();
        result = await (pipe ?? routerRef.current.createPipelinedDictationSession()).finalize({
          tailAudioBytes: captured?.audioBytes ?? null,
          mimeType: captured?.mimeType ?? "audio/wav",
          tailDurationSec: 0,
        });
      }
      setLiveDictationPreview("");
      if (result.isSilence || !result.text.trim()) {
        dictationInsertRef.current = null;
        fail("Didn't catch that. Try again.");
        return;
      }

      const insert = dictationInsertRef.current;
      dictationInsertRef.current = null;
      if (insert) {
        insert(result.text);
        if (isDesktop) desktopBridge.updateDictationPill("idle").catch(() => {});
        setDictationBannerText("Added to your note");
      } else if (isDesktop) {
        const placed = await desktopBridge.injectDictatedText(result.text);
        setMacNeedsAccessibility(Boolean(placed.needsAccessibility));
        setDictationBannerText(placed.inserted ? "Typed at your cursor" : "Copied");
      } else {
        await navigator.clipboard?.writeText(result.text).catch(() => {});
        setDictationBannerText("Copied");
        showToast("Copied");
      }
      setLastDictatedText(result.text);
      setDictationPhase("done");
      clearDictationBannerLater(6000);

      // Bookkeeping comes last, so it never delays the text
      await saveDictation({
        text: result.text,
        at: Date.now(),
        seconds: durationSec,
        provider: result.provider === "groq" ? "groq" : "gemini",
        scriptMode: result.scriptMode,
        polishedByGroq: result.timing?.polishProvider === "groq_llm",
      });
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }, [isDesktop, saveDictation, clearDictationBannerLater, showToast]);

  const handleToggleDictation = useCallback(async () => {
    if (!isDictatingRef.current) {
      await startDictationCapture();
    } else {
      await finishDictationCapture();
    }
  }, [startDictationCapture, finishDictationCapture]);

  /** `fromKey`: the voice key already stopped the microphone and hid the bar. */
  const handleCancelDictation = useCallback(async (fromKey = false) => {
    dictationInsertRef.current = null;
    isDictatingRef.current = false;
    setIsDictating(false);
    setDictationPhase("idle");
    setLiveDictationPreview("");
    liveDictationRef.current?.cancel();
    liveDictationRef.current = null;
    dictationSessionRef.current = null;
    if (isDesktop) {
      if (!fromKey) await desktopBridge.cancelDictation().catch(() => {});
    } else if (webDictationRef.current) {
      await webDictationRef.current.stop().catch(() => {});
      webDictationRef.current = null;
    }
  }, [isDesktop]);

  // Global Cmd+, (Preferences) and Cmd+K (Command Palette) shortcuts inside the app window
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setSettingsOpen((prev) => !prev);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Native Desktop Event Listeners (Levels, Chunks, Hotkeys, Floating Corner Orb, Auto-Meeting Detection)
  const startStopRef = useRef(handleStartStop);
  const startMeetingRef = useRef(startRecordingSession);
  const dictationRef = useRef(handleToggleDictation);
  const startDictRef = useRef(startDictationCapture);
  const finishDictRef = useRef(finishDictationCapture);
  const cancelDictationRef = useRef(handleCancelDictation);
  useEffect(() => {
    startStopRef.current = handleStartStop;
    startMeetingRef.current = startRecordingSession;
    dictationRef.current = handleToggleDictation;
    startDictRef.current = startDictationCapture;
    finishDictRef.current = finishDictationCapture;
    cancelDictationRef.current = handleCancelDictation;
  }, [
    handleStartStop,
    startRecordingSession,
    handleToggleDictation,
    startDictationCapture,
    finishDictationCapture,
    handleCancelDictation,
  ]);

  useEffect(() => {
    if (!isDesktop) return;
    const unsubs: Array<() => void> = [];
    let cancelled = false;

    // Sync user's saved custom trigger key & surface any shortcut conflict or Accessibility need clearly
    const syncDesktopShortcuts = () => {
      desktopBridge
        .updateShortcuts(prefsRef.current.recordShortcut, prefsRef.current.dictationShortcut)
        .then((status) => {
          setMacNeedsAccessibility(status.needsAccessibility);
          if (
            status.registered &&
            status.activeDictationShortcut &&
            status.activeDictationShortcut !== prefsRef.current.dictationShortcut
          ) {
            const next = { ...prefsRef.current, dictationShortcut: status.activeDictationShortcut };
            setPreferences(next);
            saveUserPreferences(next);
          }
          if (status.warning) {
            showToast(status.warning);
          }
        })
        .catch(() => {});
    };
    syncDesktopShortcuts();

    // Re-check Accessibility trust cleanly whenever the user returns from macOS System Settings
    let waitingForPermission = true;
    const onDesktopFocus = () => {
      desktopBridge
        .checkPermissions()
        .then((p) => {
          const needsAx = p.platform === "macos" && p.accessibility !== "granted";
          waitingForPermission = needsAx;
          setMacNeedsAccessibility((prev) => {
            if (prev && !needsAx) {
              syncDesktopShortcuts();
              showToast("All set. Hold fn and talk.");
            }
            return needsAx;
          });
        })
        .catch(() => {});
    };
    window.addEventListener("focus", onDesktopFocus);
    // Notice the permission as soon as it is switched on, while System Settings is still in front
    const permissionTimer = window.setInterval(() => {
      if (waitingForPermission) onDesktopFocus();
    }, 2500);

    Promise.all([
      desktopBridge.onAudioLevels((lv) => publishAudioLevels(lv)),
      desktopBridge.onChunkReady(() => {
        refreshPendingCount();
        flushOfflineQueue();
      }),
      desktopBridge.onOpenSettingsRequested(() => {
        setSettingsOpen(true);
      }),
      desktopBridge.onToggleRecordingRequested(() => {
        startStopRef.current();
      }),
      desktopBridge.onStartMeetingRequested((appName) => {
        if (!isRecordingRef.current) {
          startMeetingRef.current("meeting", appName ? `${appName} Call` : undefined);
        }
      }),
      desktopBridge.onMeetingDetected((ev) => {
        if (isRecordingRef.current) return;
        if (prefsRef.current.autoRecordDetectedMeetings) {
          showToast(`${ev.appName} detected — auto-recording started.`);
          startMeetingRef.current("meeting", `${ev.appName} Call`);
        } else if (!isQuiet(ev.appName)) {
          setDetectedMeetingApp(ev.appName);
        }
      }),
      desktopBridge.onMeetingEnded((ev) => {
        callEnded(ev.appName);
        setDetectedMeetingApp(null);
      }),
      desktopBridge.onToggleDictationRequested(() => {
        if (isDictationOn() || isDictatingRef.current) dictationRef.current();
      }),
      desktopBridge.onCancelDictationRequested(() => {
        cancelDictationRef.current();
      }),
      desktopBridge.onDictationHotkeyAction((action) => {
        // On Windows the key only sends these events, so the app starts the microphone there
        const nativeStart = /Mac/i.test(navigator.platform || navigator.userAgent);
        if (action === "start_hold" || action === "lock_hands_free") void startDictRef.current(nativeStart);
        else if (action === "stop") void finishDictRef.current();
        else if (action === "cancel") void cancelDictationRef.current(nativeStart);
      }),
      desktopBridge.onDictationPcm((frame) => liveDictationRef.current?.push(frame)),
    ])
      .then((fns) => {
        if (cancelled) fns.forEach((f) => f());
        else unsubs.push(...fns);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      window.removeEventListener("focus", onDesktopFocus);
      window.clearInterval(permissionTimer);
      unsubs.forEach((f) => f());
    };
  }, [isDesktop, flushOfflineQueue, refreshPendingCount, showToast]);

  // Native Android Mobile Capacitor Event Listeners (Bluetooth / Multi-Mic / VAD Chunks)
  useEffect(() => {
    if (!isMobileNative) return;
    const unsubs: Array<() => void> = [];
    let cancelled = false;

    mobileBridge
      .getActiveCallStatus()
      .then((st) => {
        if (st.active && !isRecordingRef.current && !isQuiet(st.appName || "Phone Call")) {
          setDetectedMeetingApp(st.appName || "Phone Call");
        }
      })
      .catch(() => {});

    Promise.all([
      mobileBridge.onAudioLevels((lv) => publishAudioLevels(lv)),
      mobileBridge.onChunkReady(() => {
        refreshPendingCount();
        flushOfflineQueue();
      }),
      mobileBridge.onNativeChunkProcessed(async (ev) => {
        await ingestNativeCompletedResults();
        if (ev.remaining > 0) {
          setTranscribeStepLabel(
            `Finishing ${ev.remaining} part${ev.remaining === 1 ? "" : "s"} in background (2 parallel keys)…`
          );
        } else {
          setTranscribeStepLabel(null);
        }
      }),
      mobileBridge.onCallDetected((ev) => {
        if (ev.active && !isRecordingRef.current && !isQuiet(ev.appName || "Phone Call")) {
          setDetectedMeetingApp(ev.appName || "Phone Call");
        } else if (!ev.active) {
          setDetectedMeetingApp(null);
        }
      }),
      mobileBridge.onMicProblem(setMicProblem),
      mobileBridge.onRecordingStopped(async (endedSid) => {
        if (
          suppressAndroidStopRef.current === endedSid ||
          (isPausedRef.current && pausedSessionIdRef.current === endedSid)
        ) {
          if (suppressAndroidStopRef.current === endedSid) {
            suppressAndroidStopRef.current = null;
          }
          flushOfflineQueue();
          return;
        }
        if (isRecordingRef.current) {
          setIsRecording(false);
          setActiveSessionId(null);
          setRecordStartedAt(null);
          publishAudioLevels({ me: 0, others: 0 });
        }
        const existing = sessionsRef.current.find((s) => s.id === endedSid);
        if (existing && existing.status === "recording") {
          const completed: RecordingSession = {
            ...existing,
            status: "completed",
            endedAt: Date.now(),
            durationSec: Math.max(1, Math.round((Date.now() - existing.startedAt) / 1000)),
            updatedAt: Date.now(),
          };
          await repoRef.current.upsertSession(completed).catch(() => {});
          if (prefsRef.current.autoSummarizeMeetings && existing.mode === "meeting") {
            autoSummarizeQueueRef.current.add(endedSid);
          }
        }
        flushOfflineQueue();
      }),
    ])
      .then((fns) => {
        if (cancelled) fns.forEach((f) => f());
        else unsubs.push(...fns);
      })
      .catch(() => {});

    void ingestNativeCompletedResults();
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void ingestNativeCompletedResults();
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      unsubs.forEach((f) => f());
    };
  }, [isMobileNative, flushOfflineQueue, ingestNativeCompletedResults, refreshPendingCount, showToast]);

  // AI Summary Synthesis — low-token Quick Summary by default + optional Deep Insights
  const handleSummarizeSession = async (
    session: RecordingSession,
    sessionSegments: TranscriptSegment[],
    requestedLevel?: SummaryDetailLevel
  ) => {
    const detailLevel = requestedLevel ?? chooseSummaryDetail(sessionSegments, prefsRef.current.summaryStyle);
    const hasGemini = extractGeminiApiKeys(keysRef.current.geminiApiKey).length > 0;
    const hasGroq = Boolean(keysRef.current.groqApiKey.trim());
    if (!hasGemini && !hasGroq) {
      openSettings("providers");
      showToast("Add a free Gemini or Groq API key in Settings to summarize meetings.");
      return;
    }
    setIsSummarizingId(session.id);
    setSummarizingMode(detailLevel);
    try {
      const summaryModel =
        detailLevel === "quick"
          ? keysRef.current.geminiModel || "gemini-3.1-flash-lite"
          : keysRef.current.summaryGeminiModel || "gemini-4-hydrogen";
      const fallbackModel = keysRef.current.meetingGeminiModel || "gemini-3.5-flash-lite";
      const generated = await generateSessionSummary({
        apiKey: keysRef.current.geminiApiKey,
        model: summaryModel,
        fallbackModel,
        groqApiKey: keysRef.current.groqApiKey,
        groqModel: keysRef.current.groqPolishModel,
        detailLevel,
        session: localRepo.getSession(session.id) ?? session,
        segments: sessionSegments,
        vocabulary: [
          ...(prefsRef.current.customVocabulary ?? []),
          ...(prefsRef.current.dictionaryEntries ?? []).map((d) => d.word.trim()).filter(Boolean),
        ],
      });
      setUsage(
        recordUsageEvent({
          provider: generated.modelUsed.includes("gemini") ? "gemini" : "groq",
          model: generated.modelUsed,
          audioSec: 0,
          kind: "summary",
        })
      );
      await patchSession(
        session.id,
        (latest) => ({
          title: /^(Meeting|Field Note|Recovered Meeting) ·/.test(latest.title)
            ? generated.suggestedTitle
            : latest.title,
          tags: Array.from(new Set([...latest.tags, ...generated.tags])),
          summary: {
            ...generated.summary,
            actionItems: mergeActionItems(latest.summary?.actionItems ?? [], generated.summary.actionItems),
          },
        }),
        session
      );
      showToast(detailLevel === "deep" ? "Full meeting notes are ready." : "Summary is ready.");
    } catch (err) {
      showToast(`Could not write the summary: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsSummarizingId(null);
      setSummarizingMode(null);
    }
  };
  const romanizeSavedLines = useCallback(
    async (lines: TranscriptSegment[]) => {
      try {
        // One request covers many lines, so even a long meeting costs only a few
        for (let i = 0; i < lines.length; i += 25) {
          const batch = lines.slice(i, i + 25);
          const texts = await routerRef.current.enforceScriptModeForLines(batch.map((l) => l.text));
          for (const [k, line] of batch.entries()) {
            const latest = localRepo.getSegment(line.id);
            // Skip lines edited or deleted while the request was running
            if (!latest || latest.text !== line.text) continue;
            await repoRef.current.upsertSegment({
              ...latest,
              text: texts[k],
              words: retimeWords(latest.words, texts[k]),
              scriptMode: "romanized",
            });
          }
        }
      } catch (err) {
        showToast(`Could not convert every line: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [localRepo, showToast]
  );

  const summarizeRef = useRef(handleSummarizeSession);
  summarizeRef.current = handleSummarizeSession;

  const [checking, setChecking] = useState<{ id: string; share: number } | null>(null);
  const checkingRef = useRef<Map<string, Promise<boolean>>>(new Map());
  const finishedPartsRef = useRef<Map<string, NonNullable<Parameters<typeof writeFinalTranscript>[0]["finished"]>>>(new Map());
  /** Writes a finished meeting again from its whole recording. False if that was not possible yet. */
  const checkMeeting = useCallback(
    (sessionId: string, byHand = false): Promise<boolean> => {
      const running = checkingRef.current.get(sessionId);
      if (running) return running;
      const linesOf = async () => (await localRepo.listAllSegments()).filter((l) => l.sessionId === sessionId);
      const run = async (): Promise<boolean> => {
        if (extractGeminiApiKeys(keysRef.current.geminiApiKey).length === 0) {
          if (byHand) showToast("Add a free Gemini key in Settings first.");
          checkDone(sessionId);
          return false;
        }
        // Still on the list if the app is closed before this is done
        checkStarted(sessionId);
        setChecking({ id: sessionId, share: 0 });
        try {
          let saved = await listMeetingAudioChunks(sessionId);
          if (saved.length === 0) {
            await ensureSessionAudioFromCloud(sessionId);
            saved = await listMeetingAudioChunks(sessionId);
          }
          const live = await linesOf();
          if (saved.length === 0 || live.length === 0) {
            checkDone(sessionId);
            if (byHand) showToast("The audio of this meeting was not saved, so it can't be written again.");
            return false;
          }
          const audio = [];
          for (const part of await mixCall(saved)) audio.push(await compactAudio(part));
          const byHandIds = editedLines();
          const session = localRepo.getSession(sessionId);
          if (!session) return false;
          const finished = finishedPartsRef.current.get(sessionId) ?? new Map();
          finishedPartsRef.current.set(sessionId, finished);
          const result = await writeFinalTranscript({
            apiKey: keysRef.current.geminiApiKey,
            finished,
            session,
            live,
            audio,
            recorded: saved,
            currentNames: () => localRepo.getSession(sessionId)?.speakerMap,
            corrected: live.filter((l) => byHandIds.has(l.id)),
            vocabulary: [
              ...(prefsRef.current.customVocabulary ?? []),
              ...(prefsRef.current.dictionaryEntries ?? []).map((d) => d.word.trim()).filter(Boolean),
            ],
            romanized: prefsRef.current.scriptMode !== "native",
            onProgress: (share) => setChecking({ id: sessionId, share }),
          });
          if (deletedSessionsRef.current.has(sessionId)) return false;
          const texts = new Map(live.map((l) => [l.id, l.text]));
          if ((await linesOf()).some((l) => texts.has(l.id) && texts.get(l.id) !== l.text)) {
            throw new Error("A line was corrected in the meantime.");
          }
          finishedPartsRef.current.delete(sessionId);
          await keepFirstVersion({ sessionId, lines: live, speakerMap: session.speakerMap });
          // The voices heard live belong to the old numbers
          sessionRostersRef.current.delete(sessionId);
          const labels = [...new Set(result.lines.map((l) => l.speakerLabel ?? "Speaker 1"))].filter((l) => l !== "Me");
          await repoRef.current.replaceLines(sessionId, result.replaced, result.lines, {
            speakerMap: result.speakerMap,
            speakerRoster: labels.map((label) => ({ label })),
            segmentCount: live.length - result.replaced.length + result.lines.length,
          });
          checkDone(sessionId);
          showToast(`Final transcript is ready: ${result.people} ${result.people === 1 ? "speaker" : "speakers"}.`);
          return true;
        } catch (err) {
          checkLater(sessionId);
          if (byHand) showToast("Google is busy right now. Fennec will try this meeting again by itself.");
          console.warn("Final transcript postponed:", err instanceof Error ? err.message : String(err));
          return false;
        } finally {
          setChecking((c) => (c?.id === sessionId ? null : c));
        }
      };
      const promise = run().finally(() => checkingRef.current.delete(sessionId));
      checkingRef.current.set(sessionId, promise);
      return promise;
    },
    [localRepo, ensureSessionAudioFromCloud, showToast]
  );

  /** Puts back what was written live. */
  const restoreLive = useCallback(
    async (sessionId: string) => {
      const first = await getFirstVersion(sessionId);
      if (!first) return;
      const now = (await localRepo.listAllSegments()).filter((l) => l.sessionId === sessionId && l.id.includes("-final-"));
      await repoRef.current.replaceLines(sessionId, now.map((l) => l.id), first.lines, {
        speakerMap: first.speakerMap ?? {},
        segmentCount: first.lines.length,
      });
      await dropFirstVersion(sessionId);
      checkDone(sessionId);
      showToast("The live transcript is back.");
    },
    [localRepo, showToast]
  );

  /** Writes the summary from what is saved now. */
  const summarizeSaved = async (sessionId: string) => {
    const session = localRepo.getSession(sessionId);
    const lines = (await localRepo.listAllSegments()).filter((l) => l.sessionId === sessionId);
    if (session && lines.length > 0) {
      await summarizeRef.current(session, lines, session.summary?.topics?.length ? "deep" : undefined);
    }
  };
  const recheckRef = useRef<(id: string, byHand?: boolean) => Promise<void>>(async () => {});
  recheckRef.current = async (id, byHand) => {
    // The summary names people, so it is written again once they are known
    if ((await checkMeeting(id, byHand)) && (byHand || prefsRef.current.autoSummarizeMeetings)) await summarizeSaved(id);
  };

  const finishMeetingRef = useRef<(s: RecordingSession, l: TranscriptSegment[]) => Promise<void>>(async () => {});
  finishMeetingRef.current = async (session, lines) => {
    const check = checkMeeting(session.id);
    const inTime = await Promise.race([
      check.then(() => true),
      new Promise<boolean>((done) => window.setTimeout(() => done(false), SUMMARY_WAITS_MS)),
    ]);
    if (inTime) return summarizeSaved(session.id);
    await summarizeRef.current(session, lines).catch(() => {});
    if (await check) await summarizeSaved(session.id);
  };

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!navigator.onLine || checkingRef.current.size > 0) return;
      const id = nextCheckDue();
      if (!id) return;
      if (localRepo.getSession(id)) void recheckRef.current(id);
      else checkDone(id);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [localRepo]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? sessions.find((s) => s.mode !== "dictation") ?? null,
    [sessions, selectedSessionId]
  );

  const activeSessionSegments = useMemo(
    () => (activeSession ? segments.filter((seg) => seg.sessionId === activeSession.id) : []),
    [segments, activeSession]
  );

  const dictationSegments = useMemo(() => {
    const dictIds = new Set(sessions.filter((s) => s.mode === "dictation").map((s) => s.id));
    return segments.filter((seg) => dictIds.has(seg.sessionId));
  }, [sessions, segments]);

  const hasApiKeys = Boolean(keys.geminiApiKey.trim() || keys.groqApiKey.trim());

  const update = useAppUpdate(
    isRecording || isPaused || isStarting || isDictating || dictationPhase === "transcribing",
    showToast
  );

  if (showOnboarding) {
    return (
      <OnboardingWizard
        isDesktop={isDesktop}
        isMobileNative={isMobileNative}
        keys={keys}
        userEmail={fbUserEmail}
        accountLoaded={accountLoaded}
        keysInAccount={Boolean(fbUserEmail && keysInAccount)}
        onSaveKeys={(next) => {
          setKeys(next);
          saveProviderKeys(next);
        }}
        onConnectFirebase={async (cfg) => {
          setFirebaseConfig(cfg);
          saveFirebaseConfig(cfg);
        }}
        onGoogleSignIn={performGoogleSignIn}
        onComplete={() => setShowOnboarding(false)}
      />
    );
  }

  return (
    <div className="relative flex h-[100dvh] w-screen overflow-hidden bg-[var(--bg-ground)] text-[var(--ink-primary)]">

      <SidebarRail
        openMobile={mobileRailOpen}
        onCloseMobile={() => setMobileRailOpen(false)}
        isDesktop={isDesktop}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        sessions={sessions}
        segments={segments}
        selectedSessionId={activeSession?.id ?? null}
        onSelectSession={setSelectedSessionId}
        onRenameSession={async (sess, newTitle) => {
          await repo.upsertSession({ ...sess, title: newTitle, updatedAt: Date.now() });
        }}
        onDeleteSession={async (id) => {
          await deleteSessionEverywhere(id);
        }}
        onCopySessionTranscript={async (sess, segs) => {
          const txt = segs
            .map((s) => `${sess.speakerMap?.[s.speakerLabel || ""] || s.speakerLabel || "Speaker"}: ${s.text}`)
            .join("\n");
          if (isDesktop) await desktopBridge.writeClipboardText(txt).catch(() => {});
          else await navigator.clipboard?.writeText(txt).catch(() => {});
          showToast("Copied");
        }}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        isRecording={isRecording}
        isPaused={isPaused}
        isStarting={isStarting}
        elapsedSec={elapsedSec}
        onStartStop={handleStartStop}
        onPauseResume={handlePauseResume}
        isOnline={isOnline}
        pendingChunks={pendingChunks}
        audioUploadsPending={audioUpload.pending}
        cloudConnected={repo.mode === "firebase"}
        update={update}
        syncProblem={Boolean(cloudSyncError ?? accountProblem)}
        onOpenSettings={(tab) => openSettings(tab ?? "desktop")}
      />

      <main className="relative z-10 flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex h-[52px] items-center justify-between px-4 md:hidden">
          <button
            type="button"
            onClick={() => setMobileRailOpen(true)}
            aria-label="Menu"
            className="-ml-1 p-1 text-[var(--ink-secondary)]"
          >
            <Menu className="h-5 w-5" />
          </button>
          <button
            type="button"
            onClick={() => openSettings(!hasApiKeys ? "providers" : firebaseConfig && !fbUserEmail ? "firebase" : "desktop")}
            className="flex items-center gap-2 text-[13px] text-[var(--ink-secondary)]"
          >
            {!hasApiKeys
              ? "Add key"
              : firebaseConfig && !fbUserEmail
                ? "Sign in to sync"
                : !isOnline
                  ? "Offline, saved here"
                  : audioUpload.pending > 0
                    ? `Uploading (${audioUpload.pending})`
                    : ""}
            <Settings className="h-5 w-5" />
          </button>
        </div>

        {/* On a computer the voice bar shows all of this */}
        {!isDesktop && dictationPhase !== "idle" && (
          <div className="mx-4 mb-2 flex items-center gap-3 rounded-2xl bg-white/[0.06] px-4 py-3 text-[14px] text-[var(--ink-primary)]">
            {dictationPhase === "listening" ? (
              <span className="animate-rec-led h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--accent-record)]" />
            ) : dictationPhase === "transcribing" ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
            ) : null}
            <span className="min-w-0 flex-1 truncate">
              {dictationPhase === "listening"
                ? liveDictationPreview || "Listening"
                : dictationPhase === "transcribing"
                  ? "Writing"
                  : dictationPhase === "done"
                    ? `Copied: ${lastDictatedText}`
                    : dictationBannerText}
            </span>
            {dictationPhase === "listening" && (
              <button
                type="button"
                onClick={finishDictationCapture}
                className="shrink-0 rounded-full bg-[#F5F2EC] px-4 py-1.5 text-[13px] font-semibold text-[#12110F]"
              >
                Done
              </button>
            )}
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => {
                if (dictationPhase === "listening") void handleCancelDictation();
                setDictationPhase("idle");
              }}
              className="shrink-0 p-1 text-[var(--ink-muted)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        <div key={activeTab} className="animate-view-enter min-h-0 flex-1">
          <ViewBoundary onHome={() => setActiveTab("home")}>
          {activeTab === "home" && (
            <HomeView
              isDesktop={isDesktop}
              isMobileNative={isMobileNative}
              isDataReady={isDataReady}
              isRecording={isRecording}
              isPaused={isPaused}
              isStarting={isStarting}
              isDictating={isDictating}
              preferences={preferences}
              sessions={sessions}
              hasApiKeys={hasApiKeys}
              detectedMeetingApp={detectedMeetingApp}
              macNeedsAccessibility={isDesktop && macNeedsAccessibility}
              mobileMicMode={mobileMicMode}
              mobileSpeakerphoneOn={mobileSpeakerphoneOn}
              updateReady={isDesktop ? null : update.ready}
              onUpdate={() => void update.install()}
              onRequestAccessibility={() => {
                desktopBridge.requestAccessibilityPermission().catch(() => {});
              }}
              onQuickPasteKey={handleQuickSmartPasteKey}
              onOpenSettings={() => openSettings("desktop")}
              onChangeMobileMicMode={setMobileMicMode}
              onToggleSpeakerphone={async () => {
                const next = !mobileSpeakerphoneOn;
                if (await mobileBridge.setSpeakerphone(next)) setMobileSpeakerphoneOn(next);
                else showToast("Turn on speakerphone in the call itself.");
              }}
              onStartMeeting={(title) => void startRecordingSession("meeting", title)}
              onStartSolo={() => void startRecordingSession("lifelog")}
              onStartCallRecording={async (title) => {
                setMobileMicMode("call_speaker");
                mobileMicModeRef.current = "call_speaker";
                if (await mobileBridge.setSpeakerphone(true)) setMobileSpeakerphoneOn(true);
                await startRecordingSession("meeting", title || "Phone call");
              }}
              onToggleDictation={handleToggleDictation}
              voiceTypingOn={voiceTypingOn}
              onSwitchVoiceTyping={(on) => void switchVoiceTyping(on)}
              onDismissDetectedMeeting={() => {
                if (detectedMeetingApp) quietCall(detectedMeetingApp);
                setDetectedMeetingApp(null);
              }}
              onOpenSession={(sid) => {
                setSelectedSessionId(sid);
                setActiveTab("timeline");
              }}
            />
          )}

          {activeTab === "timeline" && (
            <TimelineView
              session={activeSession}
              allSessions={sessions}
              segments={activeSessionSegments}
              searchQuery={searchQuery}
              isDesktop={isDesktop}
              isOnline={isOnline}
              cloudConnected={repo.mode === "firebase"}
              isRecordingThisSession={Boolean(isRecording && activeSession?.id === activeSessionId)}
              isPausedThisSession={Boolean(isPaused && activeSession?.id === pausedSessionId)}
              isRecordingAny={isRecording}
              liveInterimText={liveInterimText}
              elapsedSec={elapsedSec}
              pendingChunks={pendingChunks}
              sessionPendingChunks={activeSession ? (pendingBySession[activeSession.id] ?? 0) : 0}
              queueProgressPct={
                queueProgress && queueProgress.totalInBatch > 0
                  ? Math.round((queueProgress.completedInBatch / queueProgress.totalInBatch) * 100)
                  : 15
              }
              queueEtaSec={queueProgress?.etaSec ?? 0}
              transcribeStepLabel={transcribeStepLabel}
              transcribeError={transcribeError}
              scriptMode={preferences.scriptMode}
              chunkDurationSec={preferences.chunkDurationSec}
              audioUploadsPending={audioUpload.pending}
              onEnsureSessionAudio={ensureSessionAudioFromCloud}
              onRomanizeLines={preferences.scriptMode === "romanized" ? romanizeSavedLines : undefined}
              onSelectSession={(sid) => setSelectedSessionId(sid)}
              onBackToHome={() => setActiveTab("home")}
              onOpenSessionsList={() => setMobileRailOpen(true)}
              onResumeSession={(sess) => resumeRecordingSession(sess)}
              onRunMeetingAction={handleRunMeetingAction}
              onRetryQueue={() => {
                setTranscribeError(null);
                chunkBackoffRef.current.clear();
                if (isMobileNative) void mobileBridge.triggerBackgroundSync(true);
                flushOfflineQueue();
              }}
              onUpdateSession={async (s) => {
                await repo.upsertSession(s);
              }}
              onDeleteSession={async (id) => {
                // Never leave the delete button sitting on whichever meeting comes next
                if (await deleteSessionEverywhere(id)) setActiveTab("home");
              }}
              onUpdateSegment={async (seg) => {
                rememberEditedLine(seg.id);
                await repo.upsertSegment(seg);
              }}
              onDeleteSegment={async (sid, segId) => {
                await repo.deleteSegment(sid, segId);
              }}
              onSummarizeSession={handleSummarizeSession}
              isSummarizingId={isSummarizingId}
              checkShare={checking && checking.id === activeSession?.id ? checking.share : null}
              onCheckMeeting={(id) => void recheckRef.current(id, true)}
              onRestoreLive={(id) => void restoreLive(id)}
              summarizingMode={summarizingMode}
            />
          )}

          {activeTab === "insights" && (
            <InsightsView
              sessions={sessions}
              segments={segments}
              usage={usage}
              geminiApiKeyRaw={keys.geminiApiKey}
              dictionaryCount={(preferences.dictionaryEntries ?? []).length}
              snippetCount={(preferences.snippets ?? []).length}
              onResetUsage={() => {
                setUsage(resetDailyUsage());
                showToast("Today's local usage counters reset.");
              }}
            />
          )}

          {activeTab === "dictionary" && (
            <DictionaryView
              entries={preferences.dictionaryEntries ?? []}
              onChangeEntries={(dictionaryEntries) => {
                const next = { ...preferences, dictionaryEntries };
                setPreferences(next);
                saveUserPreferences(next);
              }}
            />
          )}

          {activeTab === "snippets" && (
            <SnippetsView
              snippets={preferences.snippets ?? []}
              onChangeSnippets={(snippets) => {
                const next = { ...preferences, snippets };
                setPreferences(next);
                saveUserPreferences(next);
              }}
            />
          )}

          {activeTab === "style" && (
            <StyleView
              styles={
                preferences.styleProfiles ?? {
                  personalMessages: "very_casual",
                  workMessages: "casual",
                  email: "formal",
                  code: "technical",
                  other: "balanced",
                }
              }
              onChangeStyles={(styleProfiles) => {
                const next = { ...preferences, styleProfiles };
                setPreferences(next);
                saveUserPreferences(next);
                showToast("App writing style saved.");
              }}
            />
          )}

          {activeTab === "transform" && (
            <TransformView
              keys={keys}
              isDesktop={isDesktop}
              onSendToScratchpad={(title, text) => {
                const now = Date.now();
                const note: ScratchpadNote = {
                  id: `pad-${now}`,
                  title,
                  content: text,
                  createdAt: now,
                  updatedAt: now,
                };
                const next = [note, ...scratchpadNotes];
                changeNotes(next);
                setActiveTab("scratchpad");
                showToast("Saved to Scratchpad.");
              }}
            />
          )}

          {activeTab === "scratchpad" && (
            <ScratchpadView
              voiceKey={formatShortcutLabel(preferences.dictationShortcut, true)}
              notes={scratchpadNotes}
              keys={keys}
              isDesktop={isDesktop}
              isDictating={isDictating}
              onChangeNotes={(next) => {
                changeNotes(next);
              }}
              onToggleDictation={(insert) => {
                if (!isDictating) dictationInsertRef.current = insert;
                void handleToggleDictation();
              }}
            />
          )}

          {activeTab === "qa" && (
            <QAChatView
              keys={keys}
              sessions={sessions}
              segments={segments}
              onJumpToSession={(sid) => {
                setSelectedSessionId(sid);
                setActiveTab("timeline");
              }}
            />
          )}

          {activeTab === "dictations" && (
            <DictationsView
              isDesktop={isDesktop}
              dictationShortcut={preferences.dictationShortcut}
              dictations={dictationSegments}
              onDeleteDictation={async (sid, segId) => {
                await repo.deleteSegment(sid, segId);
              }}
            />
          )}
          </ViewBoundary>
        </div>
      </main>

      {/* Native-feeling Mobile Bottom Navigation + One-Thumb IRL Record Trigger */}
      <nav
        aria-label="Mobile navigation"
        className="fixed right-0 bottom-0 left-0 z-30 flex items-center justify-around border-t border-[var(--hairline-strong)] bg-[#11100F] px-2 pt-2 md:hidden"
        style={{ paddingBottom: "max(0.6rem, env(safe-area-inset-bottom))" }}
      >
        <button
          type="button"
          onClick={() => setActiveTab("home")}
          className={`flex min-w-[56px] flex-col items-center gap-0.5 py-1 text-[10px] font-medium transition ${
            activeTab === "home" ? "text-[var(--accent-brass)]" : "text-[var(--ink-muted)]"
          }`}
        >
          <Home className="h-[18px] w-[18px]" />
          <span>Home</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("timeline")}
          className={`flex min-w-[56px] flex-col items-center gap-0.5 py-1 text-[10px] font-medium transition ${
            activeTab === "timeline" ? "text-[var(--accent-brass)]" : "text-[var(--ink-muted)]"
          }`}
        >
          <FileText className="h-[18px] w-[18px]" />
          <span>Meetings</span>
        </button>

        {/* Center Tactile IRL Meeting Record / Pause / Resume / Stop Controls */}
        <div className="flex items-center gap-1.5">
          {(isRecording || isPaused) && (
            <button
              type="button"
              onClick={handlePauseResume}
              className={`flex h-11 items-center justify-center gap-1 rounded-full border px-3 text-[11px] font-medium transition active:scale-95 ${
                isPaused
                  ? "border-[#79B487]/55 bg-[#79B487]/20 text-[#9FE0AE]"
                  : "border-[var(--hairline-strong)] bg-[#1B1816] text-[var(--ink-primary)]"
              }`}
              aria-label={isPaused ? "Resume recording" : "Pause recording"}
            >
              {isPaused ? <Play className="h-3.5 w-3.5 fill-current" /> : <Pause className="h-3.5 w-3.5" />}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              if (isRecording || isPaused) stopRecordingSession();
              else startRecordingSession("meeting");
            }}
            className={`flex h-12 min-w-[68px] items-center justify-center gap-1.5 rounded-full px-3.5 font-mono-tech text-[11px] font-medium transition active:scale-95 ${
              isRecording
                ? "animate-rec-halo bg-[#E04F33] text-white shadow-[0_0_20px_rgba(224,79,51,0.5)]"
                : isPaused
                  ? "border border-[var(--accent-brass)]/55 bg-[#1B1816] text-[var(--accent-brass)]"
                  : "border border-[#E04F33]/50 bg-[#1B1816] text-[var(--ink-primary)] shadow-[0_6px_18px_rgba(0,0,0,0.6)]"
            }`}
            aria-label={isRecording || isPaused ? "Stop meeting recording" : "Record meeting"}
          >
            <span
              className={
                isRecording || isPaused
                  ? "h-2.5 w-2.5 rounded-[2px] bg-current"
                  : "h-3 w-3 rounded-full bg-[#E04F33]"
              }
            />
            {isRecording || isPaused ? (
              <span>
                {String(Math.floor(elapsedSec / 60)).padStart(2, "0")}:
                {String(elapsedSec % 60).padStart(2, "0")}
              </span>
            ) : (
              <span>REC</span>
            )}
          </button>
        </div>

        <button
          type="button"
          onClick={() => setActiveTab("qa")}
          className={`flex min-w-[56px] flex-col items-center gap-0.5 py-1 text-[10px] font-medium transition ${
            activeTab === "qa" ? "text-[var(--accent-brass)]" : "text-[var(--ink-muted)]"
          }`}
        >
          <Sparkles className="h-[18px] w-[18px]" />
          <span>Ask</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("scratchpad")}
          className={`flex min-w-[56px] flex-col items-center gap-0.5 py-1 text-[10px] font-medium transition ${
            activeTab === "scratchpad" ? "text-[var(--accent-brass)]" : "text-[var(--ink-muted)]"
          }`}
        >
          <NotebookPen className="h-[18px] w-[18px]" />
          <span>Notes</span>
        </button>
      </nav>

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsInitialTab}
        onClose={() => setSettingsOpen(false)}
        isDesktop={isDesktop}
        keys={keys}
        preferences={preferences}
        uiPrefs={uiPrefs}
        update={update}
        voiceTypingOn={voiceTypingOn}
        onSwitchVoiceTyping={(on) => void switchVoiceTyping(on)}
        account={{
          isDesktop,
          config: firebaseConfig,
          userEmail: fbUserEmail,
          meetingCount: sessions.filter((x) => x.mode !== "dictation").length,
          syncing: cloudSyncStatus === "syncing",
          syncError: cloudSyncError ?? accountProblem ?? audioUpload.error,
          lastSyncedAt: cloudLastSyncedAt,
          audioUpload,
          keysInAccount,
          onKeysInAccount: async (on) => accountSyncRef.current?.setKeysOn(on),
          onGoogleSignIn: performGoogleSignIn,
          onEmailAuth: async (email, password, authMode) => {
            if (!fbHandles) throw new Error("Connect your Firebase first.");
            await (authMode === "signup" ? signUpWithEmail : signInWithEmail)(fbHandles.auth, email, password);
          },
          onSignOut: async () => {
            syncedUidRef.current = null;
            setCloudSyncStatus("idle");
            setCloudSyncError(null);
            if (fbHandles) await signOutFirebase(fbHandles.auth);
          },
          onSyncNow: async () => (repo.mode === "firebase" ? syncLocalAndCloud(false) : undefined),
          onConnect: async (cfg) => {
            setFirebaseConfig(cfg);
            saveFirebaseConfig(cfg);
          },
          onDisconnect: () => {
            setFirebaseConfig(null);
            saveFirebaseConfig(null);
          },
        }}
        onSaveKeys={(next) => {
          setKeys(next);
          saveProviderKeys(next);
          flushOfflineQueue();
        }}
        onSavePreferences={(next) => {
          setPreferences(next);
          saveUserPreferences(next);
        }}
        onChangeUiPrefs={(next) => {
          setUiPrefs(next);
          saveUiPrefs(next);
        }}
        onOpenPage={setActiveTab}
        onRerunSetupGuide={() => {
          resetOnboardingCompleted();
          setSettingsOpen(false);
          setShowOnboarding(true);
        }}
      />

      <CommandPalette
        open={cmdPaletteOpen}
        onClose={() => setCmdPaletteOpen(false)}
        isRecording={isRecording}
        isDictating={isDictating}
        sessions={sessions}
        onSelectTab={setActiveTab}
        onOpenSession={(sid) => {
          setSelectedSessionId(sid);
          setActiveTab("timeline");
        }}
        onToggleRecording={() => {
          if (isRecording) stopRecordingSession();
          else startRecordingSession("meeting");
        }}
        onToggleDictation={handleToggleDictation}
        onOpenSettings={(tab) => openSettings(tab ?? "providers")}
      />

      {isRecording && micProblem && (
        <div
          role="alert"
          className="fixed inset-x-3 top-16 z-50 mx-auto max-w-[520px] rounded-xl border border-[var(--accent-record)]/50 bg-[#241210] px-4 py-3 text-[13px] leading-snug text-[var(--ink-primary)] shadow-[0_18px_48px_rgba(0,0,0,0.78)]"
        >
          {micProblem === "muted"
            ? "Fennec can't hear anything right now. A call or another app is using the microphone. For calls, turn on speakerphone and record with another device."
            : "The microphone is busy in another app. Fennec keeps trying and will record as soon as it is free."}
        </div>
      )}

      {toast && (
        <div className="hardware-dock animate-toast-in fixed top-14 right-4 z-50 rounded-lg px-3.5 py-2 font-mono-tech text-[11px] text-[var(--ink-primary)] md:top-16 md:right-5">
          {toast}
        </div>
      )}
    </div>
  );
}
