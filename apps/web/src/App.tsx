import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, Check, Copy, FileText, Home, Loader2, Menu, Mic, Pause, Play, Settings, Sparkles, X } from "lucide-react";
import {
  countGeminiApiKeys,
  extractGeminiApiKeys,
  formatSingleSegmentMarkdownLine,
  GEMINI_TRANSCRIBE_LIVE_MODEL,
  GeminiTranscribeLiveSession,
  generateSessionSummary,
  initFirebaseClient,
  isAcousticEchoBleed,
  loadDailyUsage,
  LocalVoiceLogRepository,
  FirestoreVoiceLogRepository,
  mergeSegmentLists,
  mergeSessionLists,
  recordUsageEvent,
  resetDailyUsage,
  runMeetingAction,
  signInWithEmail,
  signInWithGoogleCredentialTokens,
  signInWithGooglePopup,
  signOutFirebase,
  signUpWithEmail,
  TranscriptionRouter,
  watchAuthUser,
  type AudioChunkPayload,
  type CloudSyncReport,
  type DailyUsageSnapshot,
  type DictationProfile,
  type DictationTimingBreakdown,
  type FirebaseHandles,
  type FirebaseWebConfig,
  type LiveStreamStatus,
  type LocalProviderKeys,
  type MeetingTranscriptionMode,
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
} from "@voicelog/core";
import {
  decodeBase64ToBytes,
  decodeCloudAudioChunkToLocal,
  deleteMeetingAudioForSession,
  encodePcm16BytesToMeetingWav,
  listMeetingAudioChunks,
  prepareAudioChunkForCloud,
  saveMeetingAudioChunk,
  type StoredMeetingAudioChunk,
} from "./adapters/meetingAudioStore";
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
  resetUiPrefs,
  saveUiPrefs,
  type UiCustomizationPrefs,
} from "./adapters/uiPrefsStore";
import { publishAudioLevels } from "./adapters/audioLevelsBus";
import { desktopBridge } from "./adapters/desktopBridge";
import {
  mobileBridge,
  type MobileAudioDeviceStatus,
  type MobileMicRoutingMode,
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
import { TransportDock } from "./components/TransportDock";
import { HomeView, type HomeQueueProgress } from "./components/HomeView";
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
  const [modeFilter, setModeFilter] = useState<"all" | RecordingMode>("all");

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
  const [cloudSessionCount, setCloudSessionCount] = useState<number | undefined>(undefined);

  // Storage repository
  const localRepo = useMemo(() => new LocalVoiceLogRepository(), []);
  const repo: VoiceLogRepository = useMemo(() => {
    if (fbHandles && fbUid) {
      return new FirestoreVoiceLogRepository(fbHandles.db, fbUid);
    }
    return localRepo;
  }, [fbHandles, fbUid, localRepo]);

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
  const handsFreeRef = useRef(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [recordStartedAt, setRecordStartedAt] = useState<number | null>(null);
  const accumulatedElapsedSecRef = useRef<number>(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [macNeedsAccessibility, setMacNeedsAccessibility] = useState(false);
  const [shortcutWarning, setShortcutWarning] = useState<string | null>(null);
  const dictationStartPromiseRef = useRef<Promise<void> | null>(null);
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [pendingChunks, setPendingChunks] = useState(0);
  const [isSyncingQueue, setIsSyncingQueue] = useState(false);
  const [isSummarizingId, setIsSummarizingId] = useState<string | null>(null);
  const [summarizingMode, setSummarizingMode] = useState<SummaryDetailLevel | null>(null);
  const [transcribeStepLabel, setTranscribeStepLabel] = useState<string | null>(null);
  const [transcribeError, setTranscribeError] = useState<string | null>(null);
  const [dictationPhase, setDictationPhase] = useState<
    "idle" | "listening" | "transcribing" | "polishing" | "done" | "error"
  >("idle");
  const [dictationBannerText, setDictationBannerText] = useState<string>("");
  const [lastDictatedText, setLastDictatedText] = useState<string>("");
  const [dictationCopied, setDictationCopied] = useState(false);
  const dictationBannerTimerRef = useRef<number | null>(null);
  const lastFocusSyncMsRef = useRef<number>(0);
  const healedStaleSessionsRef = useRef<boolean>(false);
  const [liveDictationPreview, setLiveDictationPreview] = useState("");
  const [lastDictationTiming, setLastDictationTiming] = useState<DictationTimingBreakdown | null>(
    null
  );
  const [detectedMeetingApp, setDetectedMeetingApp] = useState<string | null>(null);
  const [mobileMicMode, setMobileMicMode] =
    useState<MobileMicRoutingMode>("auto_bluetooth_and_room");
  const [mobileAudioStatus, setMobileAudioStatus] = useState<MobileAudioDeviceStatus | null>(null);
  const [mobileSpeakerphoneOn, setMobileSpeakerphoneOn] = useState(false);
  const [pendingBySession, setPendingBySession] = useState<Record<string, number>>({});
  const [queueProgress, setQueueProgress] = useState<HomeQueueProgress | null>(null);
  const [activeRecordingLiveStream, setActiveRecordingLiveStream] = useState(false);
  const [liveStreamStatus, setLiveStreamStatus] = useState<LiveStreamStatus>("idle");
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

  // Subscribe to storage repository + maintain fast, non-destructive Dual Local + Cloud mirror
  useEffect(() => {
    const unsub = repo.subscribe(
      ({ sessions: nextSessions, segments: nextSegments }) => {
        if (repo.mode === "firebase") {
          void (async () => {
            const [localSess, localSegs] = await Promise.all([
              localRepo.listSessions(),
              localRepo.listAllSegments(),
            ]);
            const mergedSess = mergeSessionLists(localSess, nextSessions);
            const mergedSegs = mergeSegmentLists(localSegs, nextSegments);
            setSessions(mergedSess);
            setSegments(mergedSegs);
            setSelectedSessionId((curr) => {
              if (curr && mergedSess.some((s) => s.id === curr)) return curr;
              return mergedSess[0]?.id ?? null;
            });
            // Single-pass local cache mirror (zero O(n^2) per-segment stringify thrashing)
            await localRepo.mergeFromCloud(nextSessions, nextSegments);
          })();
          return;
        }

        setSessions(nextSessions);
        setSegments(nextSegments);
        setSelectedSessionId((curr) => {
          if (curr && nextSessions.some((s) => s.id === curr)) return curr;
          return nextSessions[0]?.id ?? null;
        });
      },
      (err) => {
        const msg = err?.message || String(err);
        setCloudSyncStatus("error");
        setCloudSyncError(msg);
        showToast(`Cloud sync error: ${msg}`);
      }
    );
    return unsub;
  }, [repo, localRepo, showToast]);

  const uploadLocalAudioChunkToCloud = useCallback(
    async (chunk: Omit<StoredMeetingAudioChunk, "createdAt"> & { createdAt?: number }) => {
      const activeRepo = repoRef.current;
      if (activeRepo.mode !== "firebase" || !activeRepo.upsertAudioChunk) return;
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      try {
        const docs = prepareAudioChunkForCloud(chunk);
        for (const docItem of docs) {
          await activeRepo.upsertAudioChunk(docItem);
        }
      } catch {
        // Non-fatal: local IndexedDB copy stays safe and retries on next sync
      }
    },
    []
  );

  const ensureSessionAudioFromCloud = useCallback(async (sessionId: string): Promise<number> => {
    const activeRepo = repoRef.current;
    if (activeRepo.mode !== "firebase" || !activeRepo.listSessionAudioChunks) return 0;
    try {
      const cloudDocs = await activeRepo.listSessionAudioChunks(sessionId);
      if (cloudDocs.length === 0) return 0;
      const existingLocal = await listMeetingAudioChunks(sessionId);
      const localIds = new Set(existingLocal.map((c) => c.id));
      let saved = 0;
      for (const docItem of cloudDocs) {
        if (localIds.has(docItem.id)) continue;
        const localChunk = decodeCloudAudioChunkToLocal(docItem);
        await saveMeetingAudioChunk(localChunk);
        saved += 1;
      }
      return saved > 0 ? saved : cloudDocs.length;
    } catch {
      return 0;
    }
  }, []);

  const syncRecentLocalAudioToCloud = useCallback(async (sessionsList: RecordingSession[]) => {
    const activeRepo = repoRef.current;
    if (activeRepo.mode !== "firebase" || !activeRepo.upsertAudioChunk || !activeRepo.listSessionAudioChunks) {
      return;
    }
    if (typeof navigator !== "undefined" && !navigator.onLine) return;
    // Sync audio for up to 5 most recent meetings so phone <-> laptop audio playback stays matched
    const recentMeetings = sessionsList.filter((s) => s.mode !== "dictation").slice(0, 5);
    for (const sess of recentMeetings) {
      try {
        const localChunks = await listMeetingAudioChunks(sess.id);
        if (localChunks.length === 0) continue;
        const cloudChunks = await activeRepo.listSessionAudioChunks(sess.id).catch(() => []);
        const cloudIds = new Set(cloudChunks.map((c) => c.id));
        let uploadedAny = false;
        for (const ch of localChunks) {
          const prepared = prepareAudioChunkForCloud(ch);
          for (const d of prepared) {
            if (cloudIds.has(d.id)) continue;
            await activeRepo.upsertAudioChunk(d);
            uploadedAny = true;
          }
        }
        if (uploadedAny && !sess.audioStored) {
          await activeRepo.upsertSession({ ...sess, audioStored: true, updatedAt: Date.now() }).catch(() => {});
        }
      } catch {
        // Non-fatal
      }
    }
  }, []);

  const syncLocalAndCloud = useCallback(
    async (silent = false): Promise<CloudSyncReport> => {
      if (!(repo instanceof FirestoreVoiceLogRepository) || !fbUid) {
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
        const [localSessions, localSegments] = await Promise.all([
          localRepo.listSessions(),
          localRepo.listAllSegments(),
        ]);
        const report = await repo.syncFromLocal(localSessions, localSegments);
        const [cloudSessions, cloudSegments] = await Promise.all([
          repo.listSessions(),
          repo.listAllSegments(),
        ]);
        await localRepo.mergeFromCloud(cloudSessions, cloudSegments);
        const mergedSessions = mergeSessionLists(localSessions, cloudSessions);
        const mergedSegments = mergeSegmentLists(localSegments, cloudSegments);
        setSessions(mergedSessions);
        setSegments(mergedSegments);
        setCloudSessionCount(cloudSessions.length);
        setCloudLastSyncedAt(Date.now());
        setCloudSyncStatus("synced");
        // Upload any missing local meeting audio chunks in background so audio plays on PC & phone
        void syncRecentLocalAudioToCloud(mergedSessions);
        if (!silent && (report.uploadedSessions > 0 || report.uploadedSegments > 0)) {
          showToast(
            `Synced ${report.uploadedSessions} meeting(s) & notes across your devices.`
          );
        } else if (!silent) {
          showToast(`All ${cloudSessions.length} meetings are synced.`);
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
    [repo, fbUid, localRepo, syncRecentLocalAudioToCloud, showToast]
  );

  const performGoogleSignIn = useCallback(async () => {
    if (!fbHandles || !firebaseConfig) {
      throw new Error("Connect your Firebase project config first before signing in.");
    }
    if (isDesktop) {
      const tokens = await desktopBridge.startGoogleAuthLoopback(firebaseConfig);
      await signInWithGoogleCredentialTokens(fbHandles.auth, tokens);
      return;
    }
    if (isMobileNative) {
      const tokens = await mobileBridge.signInWithGoogleViaBrowser(firebaseConfig);
      await signInWithGoogleCredentialTokens(fbHandles.auth, tokens);
      return;
    }
    await signInWithGooglePopup(fbHandles.auth);
  }, [fbHandles, firebaseConfig, isDesktop, isMobileNative]);

  // Auto-reconcile local notes up & cloud notes down whenever signed in (Mac <-> Android <-> Web)
  const syncedUidRef = useRef<string | null>(null);
  useEffect(() => {
    if (repo.mode !== "firebase" || !fbUid || syncedUidRef.current === fbUid) return;
    syncedUidRef.current = fbUid;
    syncLocalAndCloud(false).catch(() => {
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

  // Ingest any chunks finished natively in the background (while phone screen was off or live!)
  const ingestNativeCompletedResults = useCallback(async () => {
    if (!isMobileNative) return;
    try {
      const completedList = await mobileBridge.drainCompletedResults();
      if (completedList.length === 0) return;

      const touchedSessions = new Set<string>();
      for (const item of completedList) {
        touchedSessions.add(item.sessionId);

        // Save compact .m4a audio locally into IndexedDB for instant exact-voice playback
        if (item.audioBase64 && prefsRef.current.keepMeetingAudio) {
          try {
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
              await saveMeetingAudioChunk(localChunk);
              if (!item.cloudUploaded) {
                void uploadLocalAudioChunkToCloud(localChunk);
              }
            }
          } catch {
            // non-fatal audio cache error
          }
        }

        // Ingest transcribed speaker segments into local cache (and cloud if native ran offline/local-only)
        let parsedSegs: TranscriptSegment[] = [];
        try {
          parsedSegs = JSON.parse(item.segmentsJson) as TranscriptSegment[];
        } catch {
          parsedSegs = [];
        }

        for (const seg of parsedSegs) {
          if (!seg?.id || !seg?.text?.trim()) continue;
          await localRepo.upsertSegment(seg).catch(() => {});
          if (!item.cloudUploaded && repoRef.current.mode === "firebase") {
            await repoRef.current.upsertSegment(seg).catch(() => {});
          }
        }

        const existingSess = sessionsRef.current.find((s) => s.id === item.sessionId);
        if (existingSess) {
          const updatedSess: RecordingSession = {
            ...existingSess,
            audioStored: existingSess.audioStored || Boolean(item.audioBase64),
            segmentCount: Math.max(existingSess.segmentCount, existingSess.segmentCount + parsedSegs.length),
            durationSec: Math.max(existingSess.durationSec, Math.round(item.endOffsetSec)),
            updatedAt: Date.now(),
          };
          await localRepo.upsertSession(updatedSess).catch(() => {});
          if (!item.cloudUploaded && repoRef.current.mode === "firebase") {
            await repoRef.current.upsertSession(updatedSess).catch(() => {});
          }
        }
      }

      await refreshPendingCount();

      // Auto-summarize completed meetings once native background sync finishes their last chunk
      const remaining = await mobileBridge.listPendingChunks().catch(() => []);
      const pendingSet = new Set(remaining.map((r) => r.sessionId));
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
          summarizeRef.current(sess, segs, "quick").catch(() => {});
        }
      }
      if (touchedSessions.size > 0 && repoRef.current.mode === "firebase") {
        syncLocalAndCloud(true).catch(() => {});
      }
    } catch {
      // non-fatal
    }
  }, [isMobileNative, localRepo, refreshPendingCount, uploadLocalAudioChunkToCloud, syncLocalAndCloud]);

  const flushOfflineQueue = useCallback(async () => {
    // On Android Native with Gemini keys configured, let our screen-off native 2-parallel-key
    // VoiceLogSyncService drain pending chunks so WebView & native NEVER duplicate API calls!
    if (isMobileNative && extractGeminiApiKeys(keysRef.current.geminiApiKey).length > 0) {
      await ingestNativeCompletedResults();
      const st = await mobileBridge.triggerBackgroundSync();
      await refreshPendingCount();
      if (st.nativeActive) {
        if (st.pendingCount > 0) {
          setIsSyncingQueue(true);
          setTranscribeStepLabel(
            `Finishing ${st.pendingCount} part${st.pendingCount === 1 ? "" : "s"} in background (2 parallel keys)…`
          );
        } else {
          setIsSyncingQueue(false);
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
    setIsSyncingQueue(true);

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
      const prioritizedPending = [...pending].sort((a, b) => {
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

        let payload: AudioChunkPayload | null = null;
        if (isDesktop) {
          const bytes = await desktopBridge.readChunkAudioBytes(item.id);
          payload = {
            id: item.id,
            sessionId: item.sessionId,
            chunkIndex: item.chunkIndex,
            speaker: item.speaker,
            recordedAt: item.recordedAt,
            startOffsetSec: item.startOffsetSec,
            endOffsetSec: item.endOffsetSec,
            mimeType: item.mimeType,
            audioBytes: bytes,
          };
        } else if (isMobileNative) {
          const bytes = await mobileBridge.readChunkAudioBytes(item.id);
          payload = {
            id: item.id,
            sessionId: item.sessionId,
            chunkIndex: item.chunkIndex,
            speaker: item.speaker,
            recordedAt: item.recordedAt,
            startOffsetSec: item.startOffsetSec,
            endOffsetSec: item.endOffsetSec,
            mimeType: item.mimeType,
            audioBytes: bytes,
          };
        } else {
          await updateWebChunkStatus(item.id, "transcribing");
          payload = await readWebChunkPayload(item.id);
        }

        if (!payload) {
          if (!isDesktop && !isMobileNative) await deleteWebChunk(item.id);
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
            if (repoRef.current.mode === "firebase") {
              await localRepo.upsertSession(parent).catch(() => {});
            }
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
            void uploadLocalAudioChunkToCloud(localAudioItem);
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

            if (effectiveSpeaker !== "me" && meetingRes.speakerRoster.length > 0) {
              const cleanedRoster = meetingRes.speakerRoster.filter(
                (r) => r.label.trim().toLowerCase() !== "me"
              );
              if (cleanedRoster.length > 0) {
                sessionRosters.set(payload.sessionId, cleanedRoster);
              }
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
              prefsRef.current.autoDeleteAudioAfterTranscribe
            );
          } else if (isMobileNative) {
            await mobileBridge.completeChunk(
              item.id,
              prefsRef.current.autoDeleteAudioAfterTranscribe
            );
          } else {
            await deleteWebChunk(item.id);
          }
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
          const message = err instanceof Error ? err.message : String(err);
          setTranscribeError(humanizeTranscriptionError(message));
          if (isDesktop) {
            await desktopBridge.failChunk(item.id, message).catch(() => {});
          } else if (isMobileNative) {
            await mobileBridge.failChunk(item.id, message).catch(() => {});
          } else {
            await updateWebChunkStatus(item.id, "failed", message);
          }
          return false;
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
      setIsSyncingQueue(false);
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
        const pendingSessIds = new Set(remaining.map((r) => r.sessionId));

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
            summarizeRef.current(targetSess, fallbackSegs, "quick").catch(() => {});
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
          if (repoRef.current.mode === "firebase") {
            await localRepo.upsertSession(healed).catch(() => {});
          }
          if (prefsRef.current.autoSummarizeMeetings && healed.mode === "meeting" && !healed.summary) {
            if (segs.length > 0) {
              autoSummarizeQueueRef.current.add(healed.id);
            }
          }
        }
        if (staleRecording.length > 0) {
          flushOfflineQueue();
        }
      } catch {
        // non-fatal recovery check
      }
    })();
  }, [sessions, isMobileNative, isDesktop, localRepo, flushOfflineQueue, showToast]);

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
      const audioChunk = {
        id: `${buf.sessionId}-liveaudio-${channel}-${cIdx}-${Date.now()}`,
        sessionId: buf.sessionId,
        chunkIndex: cIdx,
        channel,
        startOffsetSec: Math.max(0, buf.startOffsetSec),
        endOffsetSec: Math.max(buf.startOffsetSec + 0.5, buf.endOffsetSec),
        mimeType: "audio/wav",
        audioBytes: wavBytes,
      };
      await saveMeetingAudioChunk(audioChunk);
      void uploadLocalAudioChunkToCloud(audioChunk);
      const parent = sessionsRef.current.find((s) => s.id === buf.sessionId);
      if (parent && !parent.audioStored) {
        const updated = { ...parent, audioStored: true, updatedAt: Date.now() };
        await repoRef.current.upsertSession(updated).catch(() => {});
        if (repoRef.current.mode === "firebase") {
          await localRepo.upsertSession(updated).catch(() => {});
        }
      }
    },
    [localRepo, uploadLocalAudioChunkToCloud]
  );

  const flushAllLiveAudioBuffers = useCallback(async () => {
    const channels = Array.from(liveAudioBufRef.current.keys());
    await Promise.all(channels.map((ch) => flushLiveAudioChannel(ch)));
  }, [flushLiveAudioChannel]);

  const appendLiveAudioFrame = useCallback(
    (sessionId: string, channel: SpeakerChannel, pcmBytes: Uint8Array, offsetSec: number, durationSec: number) => {
      if (!prefsRef.current.keepMeetingAudio || pcmBytes.byteLength === 0) return;
      const existing = liveAudioBufRef.current.get(channel);
      if (!existing || existing.sessionId !== sessionId) {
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
  const beginCaptureForSession = useCallback(
    async (opts: {
      session: RecordingSession;
      initialOffsetSec: number;
      initialChunkIndex: number;
    }) => {
      const { session, initialOffsetSec, initialChunkIndex } = opts;
      const sessionId = session.id;
      const targetMode = session.mode;
      const captureStartedMs = Date.now();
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
        setLiveStreamStatus("idle");
        setActiveRecordingLiveStream(false);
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
            setLiveStreamStatus(st);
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
            if (repoRef.current.mode === "firebase") {
              await localRepo.upsertSegment(seg).catch(() => {});
            }
            const parent = sessionsRef.current.find((s) => s.id === sessionId);
            if (parent) {
              const updatedParent: RecordingSession = {
                ...parent,
                segmentCount: parent.segmentCount + 1,
                durationSec: Math.max(parent.durationSec, Math.round(seg.endOffsetSec)),
                updatedAt: Date.now(),
              };
              await repoRef.current.upsertSession(updatedParent);
              if (repoRef.current.mode === "firebase") {
                await localRepo.upsertSession(updatedParent).catch(() => {});
              }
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
        if (repoRef.current.mode === "firebase") {
          await localRepo.upsertSession(session).catch(() => {});
        }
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
          setLiveStreamStatus("connecting");
          setActiveRecordingLiveStream(true);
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
            const status = await mobileBridge.startRecording({
              sessionId,
              chunkDurationSec: prefsRef.current.chunkDurationSec,
              routingMode: mobileMicModeRef.current,
              liveStream: true,
              initialOffsetSec: baseOffset,
              initialChunkIndex: baseChunkIdx,
            });
            setMobileAudioStatus(status);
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
          await desktopBridge.startRecording({
            sessionId,
            captureSystemAudio: targetMode === "meeting",
            chunkDurationSec: prefsRef.current.chunkDurationSec,
            liveStream: false,
            initialOffsetSec: baseOffset,
            initialChunkIndex: baseChunkIdx,
          });
        } else if (isMobileNative) {
          const status = await mobileBridge.startRecording({
            sessionId,
            chunkDurationSec: prefsRef.current.chunkDurationSec,
            routingMode: mobileMicModeRef.current,
            liveStream: false,
            initialOffsetSec: baseOffset,
            initialChunkIndex: baseChunkIdx,
          });
          setMobileAudioStatus(status);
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
        setRecordStartedAt(captureStartedMs);
        setIsRecording(true);
        setActiveTab("timeline");
      } catch (err) {
        await tearDownLiveStreams();
        showToast(`Could not start recording: ${err instanceof Error ? err.message : String(err)}`);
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
      setLiveStreamStatus("idle");
      setActiveRecordingLiveStream(false);
      activeRecordingLiveStreamRef.current = false;
    }
    return wasLiveStream;
  }, [isDesktop, isMobileNative, flushAllLiveAudioBuffers, showToast]);

  // Start a brand-new continuous recording
  const startRecordingSession = useCallback(
    async (targetMode: RecordingMode, titleOverride?: string) => {
      if (isRecordingRef.current) return;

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
          if (repoRef.current.mode === "firebase") {
            await localRepo.upsertSession(completedPrev).catch(() => {});
          }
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

      await beginCaptureForSession({
        session: newSession,
        initialOffsetSec: 0,
        initialChunkIndex: 0,
      });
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
        if (repoRef.current.mode === "firebase") {
          await localRepo.upsertSession(pausedUpdate).catch(() => {});
        }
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
        if (repoRef.current.mode === "firebase") {
          await localRepo.upsertSession(completed).catch(() => {});
        }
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

      await beginCaptureForSession({
        session: reopened,
        initialOffsetSec: baseOffsetSec,
        initialChunkIndex: nextChunkIndex,
      });
      showToast(`Resumed "${sess.title}"`);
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

  const startDictationCapture = useCallback(async () => {
    if (isDictatingRef.current) return;
    isDictatingRef.current = true;
    handsFreeRef.current = false;
    if (dictationBannerTimerRef.current) window.clearTimeout(dictationBannerTimerRef.current);
    setDictationCopied(false);
    setLastDictatedText("");
    setDictationPhase("listening");
    setDictationBannerText("Listening — speak naturally, release or tap Finish when done");
    const runStart = async () => {
      try {
        setLiveDictationPreview("");
        dictationSessionRef.current = routerRef.current.createPipelinedDictationSession(
          (previewText) => {
            setLiveDictationPreview(previewText);
            setDictationBannerText(`Listening · "${previewText.slice(-60)}"`);
            if (isDesktop && !handsFreeRef.current) {
              const compact =
                previewText.length > 34 ? `…${previewText.slice(-34)}` : previewText;
              desktopBridge.updateDictationPill("listening", compact).catch(() => {});
            }
          }
        );

        if (isDesktop) {
          await desktopBridge.startDictation();
        } else {
          if (!webDictationRef.current) {
            webDictationRef.current = new WebDictationRecorder();
          }
          await webDictationRef.current.start();
        }
        setIsDictating(true);
      } catch (err) {
        isDictatingRef.current = false;
        handsFreeRef.current = false;
        dictationSessionRef.current = null;
        const msg = err instanceof Error ? err.message : String(err);
        setDictationPhase("error");
        setDictationBannerText(`Dictation error: ${msg}`);
        clearDictationBannerLater(6000);
        showToast(`Dictation failed: ${msg}`);
      }
    };
    const p = runStart();
    dictationStartPromiseRef.current = p;
    await p;
    if (dictationStartPromiseRef.current === p) {
      dictationStartPromiseRef.current = null;
    }
  }, [isDesktop, clearDictationBannerLater, showToast]);

  const finishDictationCapture = useCallback(async () => {
    // Wait briefly if user released hotkey while mic hardware was still finishing startup
    if (dictationStartPromiseRef.current) {
      await dictationStartPromiseRef.current.catch(() => {});
    }
    if (!isDictatingRef.current) return;
    isDictatingRef.current = false;
    handsFreeRef.current = false;
    setIsDictating(false);
    setDictationPhase("transcribing");
    setDictationBannerText("Transcribing & polishing your speech…");
    const activePipe =
      dictationSessionRef.current ?? routerRef.current.createPipelinedDictationSession();
    dictationSessionRef.current = null;

    try {
      let tailBytes: Uint8Array | null = null;
      let mimeType = "audio/wav";
      let tailDurationSec = 0;
      let stopCaptureMs = 0;
      let activeApp: string | undefined;

      if (isDesktop) {
        const captured = await desktopBridge.stopDictation();
        if (captured) {
          if (captured.base64Wav) {
            const bin = atob(captured.base64Wav);
            tailBytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) tailBytes[i] = bin.charCodeAt(i);
          }
          mimeType = captured.mimeType;
          tailDurationSec = captured.durationSec;
          stopCaptureMs = captured.stopCaptureMs ?? 0;
          activeApp = captured.activeApp ?? undefined;
        }
      } else {
        const t0 = Date.now();
        const captured = await webDictationRef.current?.stop();
        stopCaptureMs = Date.now() - t0;
        if (captured) {
          tailBytes = captured.audioBytes;
          mimeType = captured.mimeType;
        }
      }

      setDictationPhase("polishing");
      const result = await activePipe.finalize({
        tailAudioBytes: tailBytes,
        mimeType,
        tailDurationSec,
        stopCaptureMs,
        activeApp,
      });

      setLiveDictationPreview("");

      if (result.isSilence || !result.text.trim()) {
        if (isDesktop) {
          desktopBridge.updateDictationPill("idle").catch(() => {});
        }
        setDictationPhase("error");
        setDictationBannerText("No speech detected — try speaking closer to the mic.");
        clearDictationBannerLater(4500);
        showToast("No speech detected.");
        return;
      }

      setUsage(
        recordUsageEvent({
          provider: result.provider,
          model:
            result.provider === "groq"
              ? keysRef.current.groqModel
              : keysRef.current.geminiModel,
          audioSec: Math.max(2, tailDurationSec + (result.timing?.chunksTranscribedWhileSpeaking ?? 0) * 3),
          words: countWords(result.text),
          isDictation: true,
          usedGroqPolish: result.timing?.polishProvider === "groq_llm",
          groqPolishModel: keysRef.current.groqPolishModel,
        })
      );

      let injectMs = 0;
      let showedCopyCard = false;
      let needsAx = false;
      if (isDesktop) {
        const injectRes = await desktopBridge.injectDictatedText(result.text);
        injectMs = injectRes.injectMs;
        showedCopyCard = injectRes.noTextbox;
        needsAx = Boolean(injectRes.needsAccessibility);
        if (needsAx) setMacNeedsAccessibility(true);
      } else {
        const t0 = Date.now();
        await navigator.clipboard?.writeText(result.text).catch(() => {});
        injectMs = Date.now() - t0;
      }

      const finalTiming: DictationTimingBreakdown | null = result.timing
        ? {
            ...result.timing,
            injectMs,
            totalAfterStopMs: result.timing.totalAfterStopMs + injectMs,
          }
        : null;
      setLastDictationTiming(finalTiming);

      const totalMs = finalTiming?.totalAfterStopMs ?? result.latencyMs;
      const preChunks = finalTiming?.chunksTranscribedWhileSpeaking ?? 0;
      setLastDictatedText(result.text);
      setDictationPhase("done");
      setDictationBannerText(
        needsAx
          ? `Copied to clipboard (${totalMs}ms) — press ⌘V or enable Auto-Paste once`
          : showedCopyCard
            ? `Copied to clipboard (${totalMs}ms · click a textbox to paste)`
            : `${isDesktop ? "Inserted at cursor" : "Copied to clipboard"} · ${totalMs}ms`
      );
      clearDictationBannerLater(9000);
      showToast(
        needsAx
          ? `Copied · ${totalMs}ms (enable Accessibility once for auto-paste)`
          : showedCopyCard
            ? `Ready to copy · ${totalMs}ms (no textbox focused)`
            : `${isDesktop ? "Inserted" : "Copied"} · ${totalMs}ms${
                preChunks > 0 ? ` (${preChunks} pre-chunked)` : ""
              }`
      );

      const dictSessionId = `dict-${todayDateString()}`;
      const existingDictSession = sessionsRef.current.find((s) => s.id === dictSessionId);
      const existingDictSegCount = segmentsRef.current.filter(
        (s) => s.sessionId === dictSessionId
      ).length;

      if (!existingDictSession) {
        await repoRef.current.upsertSession({
          id: dictSessionId,
          title: `Quick Dictations · ${todayDateString()}`,
          mode: "dictation",
          device: devicePlatform,
          status: "completed",
          startedAt: Date.now(),
          endedAt: Date.now(),
          durationSec: 0,
          segmentCount: 1,
          tags: ["dictation"],
          updatedAt: Date.now(),
        });
      }

      const spokenDurSec = Math.max(
        1,
        Math.round(tailDurationSec + (finalTiming?.chunksTranscribedWhileSpeaking ?? 0) * 3)
      );
      await repoRef.current.upsertSegment({
        id: `dseg-${Date.now()}`,
        sessionId: dictSessionId,
        chunkIndex: Math.min(99999, existingDictSegCount),
        recordedAt: Date.now(),
        startOffsetSec: 0,
        endOffsetSec: spokenDurSec,
        speaker: "me",
        text: result.text,
        provider: result.provider,
        scriptMode: result.scriptMode,
        createdAt: Date.now(),
      });
    } catch (err) {
      setLiveDictationPreview("");
      const msg = err instanceof Error ? err.message : String(err);
      setDictationPhase("error");
      setDictationBannerText(`Dictation error: ${msg}`);
      clearDictationBannerLater(6000);
      if (isDesktop) {
        desktopBridge.updateDictationPill("idle").catch(() => {});
      }
      showToast(`Dictation error: ${msg}`);
    }
  }, [isDesktop, devicePlatform, clearDictationBannerLater, showToast]);

  const handleToggleDictation = useCallback(async () => {
    if (!isDictatingRef.current) {
      await startDictationCapture();
    } else {
      await finishDictationCapture();
    }
  }, [startDictationCapture, finishDictationCapture]);

  const handleCancelDictation = useCallback(async () => {
    isDictatingRef.current = false;
    handsFreeRef.current = false;
    setIsDictating(false);
    setDictationPhase("idle");
    setLiveDictationPreview("");
    dictationSessionRef.current = null;
    if (isDesktop) {
      await desktopBridge.cancelDictation().catch(() => {});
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
          setShortcutWarning(status.warning ?? null);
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
    const onDesktopFocus = () => {
      desktopBridge
        .checkPermissions()
        .then((p) => {
          const needsAx = p.platform === "macos" && p.accessibility !== "granted";
          setMacNeedsAccessibility((prev) => {
            if (prev && !needsAx) {
              syncDesktopShortcuts();
              showToast("Accessibility enabled — Auto-Paste & single-key dictation are live!");
            }
            return needsAx;
          });
        })
        .catch(() => {});
    };
    window.addEventListener("focus", onDesktopFocus);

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
        } else {
          setDetectedMeetingApp(ev.appName);
        }
      }),
      desktopBridge.onMeetingEnded(() => {
        setDetectedMeetingApp(null);
      }),
      desktopBridge.onToggleDictationRequested(() => {
        dictationRef.current();
      }),
      desktopBridge.onCancelDictationRequested(() => {
        cancelDictationRef.current();
      }),
      desktopBridge.onDictationHotkeyAction((action) => {
        if (action === "start_hold") {
          startDictRef.current();
        } else if (action === "lock_hands_free") {
          handsFreeRef.current = true;
          if (!isDictatingRef.current) {
            startDictRef.current();
          }
        } else if (action === "stop") {
          finishDictRef.current();
        } else if (action === "cancel") {
          cancelDictationRef.current();
        }
      }),
      desktopBridge.onDictationChunk((chunk) => {
        const pipe = dictationSessionRef.current;
        if (!pipe || !chunk.base64Wav) return;
        const bin = atob(chunk.base64Wav);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        pipe.pushStreamingChunk({
          index: chunk.index,
          audioBytes: bytes,
          mimeType: chunk.mimeType,
          durationSec: chunk.durationSec,
        });
      }),
    ])
      .then((fns) => {
        if (cancelled) fns.forEach((f) => f());
        else unsubs.push(...fns);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      window.removeEventListener("focus", onDesktopFocus);
      unsubs.forEach((f) => f());
    };
  }, [isDesktop, flushOfflineQueue, refreshPendingCount, showToast]);

  // Native Android Mobile Capacitor Event Listeners (Bluetooth / Multi-Mic / VAD Chunks)
  useEffect(() => {
    if (!isMobileNative) return;
    const unsubs: Array<() => void> = [];
    let cancelled = false;

    mobileBridge.getAudioDeviceStatus().then(setMobileAudioStatus).catch(() => {});
    mobileBridge
      .getActiveCallStatus()
      .then((st) => {
        if (st.active && !isRecordingRef.current) {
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
          setIsSyncingQueue(true);
          setTranscribeStepLabel(
            `Finishing ${ev.remaining} part${ev.remaining === 1 ? "" : "s"} in background (2 parallel keys)…`
          );
        } else {
          setIsSyncingQueue(false);
          setTranscribeStepLabel(null);
        }
      }),
      mobileBridge.onDeviceChanged((st) => {
        setMobileAudioStatus(st);
        showToast(`Using mic: ${st.activeInputName}`);
      }),
      mobileBridge.onCallDetected((ev) => {
        if (ev.active && !isRecordingRef.current) {
          setDetectedMeetingApp(ev.appName || "Phone Call");
        } else if (!ev.active) {
          setDetectedMeetingApp(null);
        }
      }),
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
          if (repoRef.current.mode === "firebase") {
            await localRepo.upsertSession(completed).catch(() => {});
          }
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
    detailLevel: SummaryDetailLevel = "quick"
  ) => {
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
        session,
        segments: sessionSegments,
      });
      setUsage(
        recordUsageEvent({
          provider: generated.modelUsed.includes("gemini") ? "gemini" : "groq",
          model: generated.modelUsed,
          audioSec: 0,
          kind: "summary",
        })
      );
      const updatedSession: RecordingSession = {
        ...session,
        title:
          session.title.startsWith("Meeting ·") ||
          session.title.startsWith("Field Note ·") ||
          session.title.startsWith("Recovered Meeting ·")
            ? generated.suggestedTitle
            : session.title,
        tags: Array.from(new Set([...session.tags, ...generated.tags])),
        summary: generated.summary,
        updatedAt: Date.now(),
      };
      await repoRef.current.upsertSession(updatedSession);
      if (repoRef.current.mode === "firebase") {
        await localRepo.upsertSession(updatedSession).catch(() => {});
        syncLocalAndCloud(true).catch(() => {});
      }
      showToast(
        detailLevel === "deep"
          ? `Deep Insights ready (${generated.modelUsed}).`
          : `Quick Summary ready (${generated.modelUsed}).`
      );
    } catch (err) {
      showToast(`Summary error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsSummarizingId(null);
      setSummarizingMode(null);
    }
  };
  const summarizeRef = useRef(handleSummarizeSession);
  summarizeRef.current = handleSummarizeSession;

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? sessions[0] ?? null,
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

  if (showOnboarding) {
    return (
      <OnboardingWizard
        isDesktop={isDesktop}
        isMobileNative={isMobileNative}
        keys={keys}
        preferences={preferences}
        firebaseConfig={firebaseConfig}
        firebaseUserEmail={fbUserEmail}
        onSaveKeys={(next) => {
          setKeys(next);
          saveProviderKeys(next);
        }}
        onConnectFirebase={async (cfg) => {
          setFirebaseConfig(cfg);
          saveFirebaseConfig(cfg);
        }}
        onGoogleSignIn={async () => {
          await performGoogleSignIn();
        }}
        onEmailAuth={async (email, password, authMode) => {
          if (!fbHandles) throw new Error("Firebase not initialized yet — click Connect Config first.");
          if (authMode === "signup") {
            await signUpWithEmail(fbHandles.auth, email, password);
          } else {
            await signInWithEmail(fbHandles.auth, email, password);
          }
        }}
        onComplete={() => {
          setShowOnboarding(false);
          showToast("You're all set — tap Start Recording anytime!");
        }}
      />
    );
  }

  return (
    <div className="relative flex h-[100dvh] w-screen overflow-hidden bg-[var(--bg-ground)] text-[var(--ink-primary)]">

      <SidebarRail
        openMobile={mobileRailOpen}
        onCloseMobile={() => setMobileRailOpen(false)}
        isDesktop={isDesktop}
        isMobileNative={isMobileNative}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        sessions={sessions}
        segments={segments}
        selectedSessionId={activeSession?.id ?? null}
        onSelectSession={setSelectedSessionId}
        onRenameSession={async (sess, newTitle) => {
          const updated = { ...sess, title: newTitle, updatedAt: Date.now() };
          await repo.upsertSession(updated);
          if (repo.mode === "firebase") await localRepo.upsertSession(updated).catch(() => {});
          showToast(`Renamed to "${newTitle}"`);
        }}
        onDeleteSession={async (id) => {
          await deleteMeetingAudioForSession(id);
          await repo.deleteSession(id);
          if (repo.mode === "firebase") await localRepo.deleteSession(id).catch(() => {});
          showToast("Meeting deleted.");
        }}
        onCopySessionTranscript={async (sess, segs) => {
          const txt = segs
            .map((s) => `${sess.speakerMap?.[s.speakerLabel || ""] || s.speakerLabel || "Speaker"}: ${s.text}`)
            .join("\n");
          if (isDesktop) await desktopBridge.writeClipboardText(txt).catch(() => {});
          else await navigator.clipboard?.writeText(txt).catch(() => {});
          showToast("Transcript copied to clipboard.");
        }}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        modeFilter={modeFilter}
        onModeFilterChange={setModeFilter}
        isOnline={isOnline}
        pendingChunks={pendingChunks}
        isSyncingQueue={isSyncingQueue}
        cloudConnected={repo.mode === "firebase"}
        firebaseConfigured={Boolean(firebaseConfig)}
        hasApiKeys={hasApiKeys}
        dictionaryCount={(preferences.dictionaryEntries ?? []).length}
        snippetCount={(preferences.snippets ?? []).length}
        scratchpadCount={scratchpadNotes.length}
        pinnedTools={uiPrefs.pinnedTools}
        toolsExpanded={uiPrefs.showToolsExpanded}
        onToggleToolsExpanded={() => {
          const next = { ...uiPrefs, showToolsExpanded: !uiPrefs.showToolsExpanded };
          setUiPrefs(next);
          saveUiPrefs(next);
        }}
        onOpenCommandPalette={() => setCmdPaletteOpen(true)}
        onFlushQueue={flushOfflineQueue}
        onOpenSettings={() => openSettings("providers")}
      />

      <main className="relative z-10 flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex h-[52px] items-center justify-between border-b border-[var(--hairline)] px-4 md:hidden">
          <button
            type="button"
            onClick={() => setMobileRailOpen(true)}
            className="flex items-center gap-2 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            <Menu className="h-4 w-4" />
            <img src="/fennec-logo.png" alt="Fennec" className="h-4 w-4 object-contain" />
            <span className="font-mono-tech text-[12px] font-medium tracking-[0.06em] text-[var(--ink-primary)]">
              Fennec
            </span>
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleToggleDictation}
              className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono-tech text-[10px] font-medium transition ${
                isDictating
                  ? "border-[var(--accent-brass)] bg-[var(--accent-brass-soft)] text-[var(--ink-primary)]"
                  : "border-[var(--hairline-strong)] bg-white/[0.03] text-[var(--ink-secondary)]"
              }`}
            >
              <Mic className="h-3 w-3 text-[var(--accent-brass)]" />
              {isDictating ? "STOP" : "DICTATE"}
            </button>
            <button
              type="button"
              onClick={() => openSettings(!hasApiKeys ? "providers" : firebaseConfig && !fbUserEmail ? "firebase" : "providers")}
              className={`flex items-center gap-1 rounded-full border px-2.5 py-1 font-mono-tech text-[10px] font-medium ${
                !hasApiKeys
                  ? "border-[var(--accent-brass)]/50 bg-[var(--accent-brass-soft)] text-[var(--accent-brass)]"
                  : firebaseConfig && !fbUserEmail
                    ? "border-[var(--accent-brass)]/50 bg-[var(--accent-brass-soft)] text-[var(--accent-brass)]"
                    : fbUserEmail
                      ? "border-[#79B487]/35 text-[#79B487]"
                      : "border-[var(--hairline-strong)] text-[var(--ink-secondary)]"
              }`}
              title="Preferences, Sync & API Keys"
            >
              <Settings className="h-3 w-3" />
              {!hasApiKeys
                ? "ADD KEY"
                : firebaseConfig && !fbUserEmail
                  ? "SIGN IN"
                  : pendingChunks > 0
                    ? `${pendingChunks}`
                    : fbUserEmail
                      ? "CLOUD"
                      : ""}
            </button>
          </div>
        </div>

        {!isOnline && (
          <div className="border-b border-[var(--accent-brass)]/35 bg-[var(--accent-brass-soft)] px-5 py-1.5 text-center font-mono-tech text-[11px] tracking-[0.04em] text-[var(--ink-primary)]">
            OFFLINE — RECORDING SAFELY ON DEVICE · AUTO-TRANSCRIBES &amp; SYNCS WHEN ONLINE
          </div>
        )}

        {/* Live Step-by-Step Dictation Activity Strip (Mobile + Desktop) */}
        {dictationPhase !== "idle" && (
          <div
            className={`flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-[12px] ${
              dictationPhase === "error"
                ? "border-[var(--accent-record)]/45 bg-[var(--accent-record)]/14 text-[var(--ink-primary)]"
                : dictationPhase === "done"
                  ? "border-[#79B487]/40 bg-[#79B487]/12 text-[var(--ink-primary)]"
                  : "border-[var(--accent-brass)]/45 bg-[var(--accent-brass-soft)] text-[var(--ink-primary)]"
            }`}
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {dictationPhase === "listening" ? (
                <span className="animate-rec-led h-2 w-2 shrink-0 rounded-full bg-[var(--accent-record)]" />
              ) : dictationPhase === "transcribing" || dictationPhase === "polishing" ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-brass)]" />
              ) : dictationPhase === "done" ? (
                <Check className="h-3.5 w-3.5 shrink-0 text-[#79B487]" />
              ) : null}
              <div className="min-w-0">
                <div className="truncate font-medium">{dictationBannerText}</div>
                {dictationPhase === "done" && isDesktop && macNeedsAccessibility && (
                <button
                  type="button"
                  onClick={() => {
                    desktopBridge.requestAccessibilityPermission().catch(() => {});
                  }}
                  className="btn-tactile rounded-md bg-[var(--accent-brass)] px-2.5 py-1 text-[11px] font-semibold text-[#0D0C0B]"
                >
                  Enable Auto-Paste
                </button>
              )}
              {dictationPhase === "done" && lastDictatedText && (
                  <div className="mt-0.5 truncate text-[11.5px] text-[var(--ink-secondary)]">
                    “{lastDictatedText}”
                  </div>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {dictationPhase === "listening" && (
                <button
                  type="button"
                  onClick={finishDictationCapture}
                  className="rounded-md bg-[var(--accent-brass)] px-2.5 py-1 text-[11px] font-semibold text-[#0D0C0B]"
                >
                  Finish
                </button>
              )}
              {dictationPhase === "done" && isDesktop && macNeedsAccessibility && (
                <button
                  type="button"
                  onClick={() => {
                    desktopBridge.requestAccessibilityPermission().catch(() => {});
                  }}
                  className="btn-tactile rounded-md bg-[var(--accent-brass)] px-2.5 py-1 text-[11px] font-semibold text-[#0D0C0B]"
                >
                  Enable Auto-Paste
                </button>
              )}
              {dictationPhase === "done" && lastDictatedText && (
                <button
                  type="button"
                  onClick={async () => {
                    if (isDesktop) await desktopBridge.writeClipboardText(lastDictatedText).catch(() => {});
                    else await navigator.clipboard?.writeText(lastDictatedText).catch(() => {});
                    setDictationCopied(true);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--hairline-strong)] px-2 py-1 text-[11px] text-[var(--ink-primary)] hover:bg-white/[0.08]"
                >
                  {dictationCopied ? <Check className="h-3 w-3 text-[#79B487]" /> : <Copy className="h-3 w-3" />}
                  {dictationCopied ? "Copied" : "Copy"}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  if (dictationPhase === "listening") {
                    handleCancelDictation();
                  }
                  setDictationPhase("idle");
                }}
                className="p-1 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                aria-label="Dismiss dictation status"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        <div key={activeTab} className="animate-view-enter min-h-0 flex-1">
          {activeTab === "home" && (
            <HomeView
              isDesktop={isDesktop}
              isMobileNative={isMobileNative}
              isRecording={isRecording}
              isPaused={isPaused}
              isDictating={isDictating}
              preferences={preferences}
              usage={usage}
              sessions={sessions}
              segments={segments}
              pendingChunks={pendingChunks}
              queueProgress={queueProgress}
              detectedMeetingApp={detectedMeetingApp}
              mobileAudioStatus={mobileAudioStatus}
              mobileMicMode={mobileMicMode}
              mobileSpeakerphoneOn={mobileSpeakerphoneOn}
              hasApiKeys={hasApiKeys}
              geminiKeyCount={countGeminiApiKeys(keys.geminiApiKey)}
              firebaseConfigured={Boolean(firebaseConfig)}
              cloudUserEmail={fbUserEmail}
              cloudSyncing={cloudSyncStatus === "syncing"}
              cloudSyncError={cloudSyncError}
              macNeedsAccessibility={isDesktop && macNeedsAccessibility}
              shortcutWarning={shortcutWarning}
              onRequestAccessibility={() => {
                desktopBridge.requestAccessibilityPermission().catch(() => {});
                showToast("Toggle Fennec ON in Privacy & Security → Accessibility, then return.");
              }}
              onQuickPasteKey={handleQuickSmartPasteKey}
              onOpenCloudSync={() => openSettings("firebase")}
              onQuickGoogleSignIn={async () => {
                await performGoogleSignIn();
                showToast("Signed in with Google — syncing notes!");
              }}
              onSyncCloudNow={() => {
                syncLocalAndCloud(false).catch(() => {});
              }}
              onOpenInsights={() => setActiveTab("insights")}
              onOpenCommandPalette={() => setCmdPaletteOpen(true)}
              onChangeMobileMicMode={setMobileMicMode}
              onToggleSpeakerphone={async () => {
                const next = !mobileSpeakerphoneOn;
                const ok = await mobileBridge.setSpeakerphone(next);
                if (ok) {
                  setMobileSpeakerphoneOn(next);
                  showToast(
                    next
                      ? "Speakerphone turned ON — Fennec can now hear both sides of the call."
                      : "Speakerphone turned OFF."
                  );
                } else {
                  showToast("Turn on Speakerphone inside your active call screen so Fennec hears both sides.");
                }
              }}
              onStartMeeting={(titleOverride) => {
                if (isRecording || isPaused) stopRecordingSession();
                else startRecordingSession("meeting", titleOverride);
              }}
              onPauseResume={handlePauseResume}
              onStartCallRecording={async (callTitle) => {
                if (isRecording) {
                  await stopRecordingSession();
                  return;
                }
                setMobileMicMode("call_speaker");
                mobileMicModeRef.current = "call_speaker";
                const spkOk = await mobileBridge.setSpeakerphone(true);
                if (spkOk) setMobileSpeakerphoneOn(true);
                await startRecordingSession("meeting", callTitle || "Phone Call");
              }}
              onStartLifelog={() => startRecordingSession("lifelog")}
              onToggleDictation={handleToggleDictation}
              onToggleAutoRecordMeetings={(val) => {
                const next = { ...preferences, autoRecordDetectedMeetings: val };
                setPreferences(next);
                saveUserPreferences(next);
                showToast(
                  val
                    ? "Auto-record ON for Discord, Google Meet, WhatsApp & Zoom."
                    : "Auto-record OFF — Fennec will prompt from the corner orb instead."
                );
              }}
              onChangeDictationProfile={(profile: DictationProfile) => {
                const next = { ...preferences, dictationProfile: profile };
                setPreferences(next);
                saveUserPreferences(next);
              }}
              onChangeMeetingTranscriptionMode={(meetingTranscriptionMode: MeetingTranscriptionMode) => {
                const next = { ...preferences, meetingTranscriptionMode };
                setPreferences(next);
                saveUserPreferences(next);
                showToast(
                  meetingTranscriptionMode === "live_stream"
                    ? "Instant Live Words ON — words appear live as people talk."
                    : "Label Each Speaker ON — separates Speaker 1, Speaker 2 and works offline."
                );
              }}
              onDismissDetectedMeeting={() => setDetectedMeetingApp(null)}
              onOpenSession={(sid) => {
                setSelectedSessionId(sid);
                setActiveTab("timeline");
              }}
              onOpenDictations={() => setActiveTab("dictations")}
              onOpenAsk={() => setActiveTab("qa")}
              onOpenSettings={(tab) => openSettings(tab ?? "providers")}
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
              liveStreamActive={activeRecordingLiveStream}
              liveStreamStatus={liveStreamStatus}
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
              onEnsureSessionAudio={ensureSessionAudioFromCloud}
              onSelectSession={(sid) => setSelectedSessionId(sid)}
              onBackToHome={() => setActiveTab("home")}
              onOpenSessionsList={() => setMobileRailOpen(true)}
              onPauseRecording={pauseRecordingSession}
              onResumeSession={(sess) => resumeRecordingSession(sess)}
              onStopRecording={stopRecordingSession}
              onRunMeetingAction={handleRunMeetingAction}
              onRetryQueue={() => {
                setTranscribeError(null);
                flushOfflineQueue();
              }}
              onUpdateSession={async (s) => {
                await repo.upsertSession(s);
                if (repo.mode === "firebase") await localRepo.upsertSession(s).catch(() => {});
              }}
              onDeleteSession={async (id) => {
                await deleteMeetingAudioForSession(id);
                await repo.deleteSession(id);
                if (repo.mode === "firebase") await localRepo.deleteSession(id).catch(() => {});
              }}
              onUpdateSegment={async (seg) => {
                await repo.upsertSegment(seg);
                if (repo.mode === "firebase") await localRepo.upsertSegment(seg).catch(() => {});
              }}
              onDeleteSegment={async (sid, segId) => {
                await repo.deleteSegment(sid, segId);
                if (repo.mode === "firebase") await localRepo.deleteSegment(sid, segId).catch(() => {});
              }}
              onSummarizeSession={handleSummarizeSession}
              isSummarizingId={isSummarizingId}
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
                setScratchpadNotes(next);
                saveScratchpadNotes(next);
                setActiveTab("scratchpad");
                showToast("Saved to Scratchpad.");
              }}
            />
          )}

          {activeTab === "scratchpad" && (
            <ScratchpadView
              notes={scratchpadNotes}
              keys={keys}
              isDesktop={isDesktop}
              isDictating={isDictating}
              onChangeNotes={(next) => {
                setScratchpadNotes(next);
                saveScratchpadNotes(next);
              }}
              onToggleDictation={handleToggleDictation}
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
              isDictating={isDictating}
              keys={keys}
              preferences={preferences}
              dictationShortcut={preferences.dictationShortcut}
              dictationProfile={preferences.dictationProfile}
              onChangeProfile={(profile: DictationProfile) => {
                const next = { ...preferences, dictationProfile: profile };
                setPreferences(next);
                saveUserPreferences(next);
                showToast(`Dictation engine: ${profile.replace("_", " ")}`);
              }}
              livePreview={liveDictationPreview}
              lastTiming={lastDictationTiming}
              dictations={dictationSegments}
              onToggleDictation={handleToggleDictation}
              onDeleteDictation={async (sid, segId) => {
                await repo.deleteSegment(sid, segId);
                if (repo.mode === "firebase") await localRepo.deleteSegment(sid, segId).catch(() => {});
              }}
            />
          )}
        </div>
      </main>

      {activeTab !== "timeline" && (
        <TransportDock
          isDesktop={isDesktop}
          isRecording={isRecording}
          isPaused={isPaused}
          isDictating={isDictating}
          mode={mode}
          onModeChange={setMode}
          elapsedSec={elapsedSec}
          recordShortcut={preferences.recordShortcut}
          dictationShortcut={preferences.dictationShortcut}
          onStartStop={handleStartStop}
          onPauseResume={handlePauseResume}
          onToggleDictation={handleToggleDictation}
        />
      )}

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
          <span>Ask AI</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("insights")}
          className={`flex min-w-[56px] flex-col items-center gap-0.5 py-1 text-[10px] font-medium transition ${
            activeTab === "insights" ? "text-[var(--accent-brass)]" : "text-[var(--ink-muted)]"
          }`}
        >
          <BarChart3 className="h-[18px] w-[18px]" />
          <span>Usage</span>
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
        firebaseConfig={firebaseConfig}
        firebaseUserEmail={fbUserEmail}
        firebaseUid={fbUid}
        localSessionCount={sessions.length}
        cloudSyncStatus={cloudSyncStatus}
        cloudSyncError={cloudSyncError}
        cloudLastSyncedAt={cloudLastSyncedAt}
        cloudSessionCount={cloudSessionCount}
        onSaveKeys={(next) => {
          setKeys(next);
          saveProviderKeys(next);
          showToast("API keys saved locally.");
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
        onResetUiPrefs={() => {
          const reset = resetUiPrefs();
          setUiPrefs(reset);
          showToast("Appearance & workspace reset to clean defaults.");
        }}
        onRerunSetupGuide={() => {
          resetOnboardingCompleted();
          setSettingsOpen(false);
          setShowOnboarding(true);
        }}
        onConnectFirebase={async (cfg) => {
          setFirebaseConfig(cfg);
          saveFirebaseConfig(cfg);
        }}
        onDisconnectFirebase={() => {
          setFirebaseConfig(null);
          saveFirebaseConfig(null);
        }}
        onGoogleSignIn={async () => {
          await performGoogleSignIn();
          showToast("Signed in to Firebase.");
        }}
        onEmailAuth={async (email, password, authMode) => {
          if (!fbHandles) throw new Error("Firebase not initialized.");
          if (authMode === "signup") {
            await signUpWithEmail(fbHandles.auth, email, password);
          } else {
            await signInWithEmail(fbHandles.auth, email, password);
          }
          showToast("Signed in to Firebase.");
        }}
        onSignOut={async () => {
          syncedUidRef.current = null;
          setCloudSyncStatus("idle");
          setCloudSyncError(null);
          setCloudSessionCount(undefined);
          if (fbHandles) await signOutFirebase(fbHandles.auth);
          showToast("Signed out.");
        }}
        onMigrateLocalToCloud={async () => {
          if (repo.mode !== "firebase") {
            return {
              uploadedSessions: 0,
              uploadedSegments: 0,
              cloudSessionCount: 0,
              cloudSegmentCount: 0,
            };
          }
          return syncLocalAndCloud(false);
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

      {toast && (
        <div className="hardware-dock animate-toast-in fixed top-14 right-4 z-50 rounded-lg px-3.5 py-2 font-mono-tech text-[11px] text-[var(--ink-primary)] md:top-4 md:right-5">
          {toast}
        </div>
      )}
    </div>
  );
}
