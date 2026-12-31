export type RecordingMode = "meeting" | "lifelog" | "dictation";

export type DevicePlatform = "macos" | "windows" | "android" | "web";

export type SpeakerChannel = "me" | "others" | "mixed";

export type TranscriptionProviderId = "gemini" | "groq" | "local_whisper";

export type ScriptMode = "romanized" | "translate_en" | "native";

export type DictationProfile = "wispr_fast" | "multilingual_accurate" | "raw_instant";

export type MeetingTranscriptionMode = "diarized" | "live_stream";

export type WritingTone = "very_casual" | "casual" | "balanced" | "formal" | "technical";

export type AppStyleCategory =
  | "personalMessages"
  | "workMessages"
  | "email"
  | "code"
  | "other";

export type StyleProfileMap = Record<AppStyleCategory, WritingTone>;

export interface DictionaryEntry {
  id: string;
  word: string;
  spokenAs?: string;
  note?: string;
  createdAt: number;
}

export interface VoiceSnippet {
  id: string;
  trigger: string;
  expansion: string;
  enabled: boolean;
  usageCount: number;
  createdAt: number;
}

export interface ScratchpadNote {
  id: string;
  title: string;
  content: string;
  updatedAt: number;
  createdAt: number;
}

export interface DictationTimingBreakdown {
  chunksTranscribedWhileSpeaking: number;
  tailAudioSec: number;
  stopCaptureMs: number;
  tailSttMs: number;
  polishMs: number;
  injectMs: number;
  totalAfterStopMs: number;
  sttProvider: TranscriptionProviderId;
  polishProvider: "groq_llm" | "gemini" | "none";
  activeApp?: string;
}

export interface ActionItem {
  id: string;
  owner: "Me" | "Others" | string;
  task: string;
  done: boolean;
  priority?: "high" | "medium" | "low";
}

export interface SpeakerRosterEntry {
  label: string;
  notes?: string;
  /** On-device voiceprint used to recognise this speaker in later chunks. Never synced. */
  voice?: number[];
  /** Seconds of speech behind `voice`. */
  voiceSec?: number;
}

export interface MeetingTopic {
  heading: string;
  timestamp: string;
  bullets: string[];
}

export interface SessionSummary {
  overview: string;
  keyPoints: string[];
  actionItems: ActionItem[];
  speakers?: Array<{ label: string; role: string }>;
  topics?: MeetingTopic[];
  decisions?: string[];
  generatedAt: number; // epoch ms
}

export interface CloudAudioChunkDoc {
  id: string;
  sessionId: string;
  chunkIndex: number;
  channel: SpeakerChannel;
  startOffsetSec: number;
  endOffsetSec: number;
  mimeType: "audio/mp4" | "audio/wav" | "audio/webm" | "audio/ogg" | "audio/mpeg";
  audioBase64: string;
  sizeBytes: number;
  createdAt: number;
}

export interface WordTiming {
  /** Spoken word/token text */
  w: string;
  /** Start offset in seconds from session start */
  s: number;
  /** End offset in seconds from session start */
  e: number;
}

export interface RecordingSession {
  id: string;
  title: string;
  mode: RecordingMode;
  device: DevicePlatform;
  status: "recording" | "completed";
  startedAt: number; // epoch ms
  endedAt: number | null;
  durationSec: number;
  segmentCount: number;
  tags: string[];
  /** Personal user notes ("My thoughts" tab) tied directly to this meeting */
  notes?: string;
  summary?: SessionSummary;
  speakerMap?: Record<string, string>;
  speakerRoster?: SpeakerRosterEntry[];
  audioStored?: boolean;
  updatedAt: number; // epoch ms
}

export interface TranscriptSegment {
  id: string;
  sessionId: string;
  chunkIndex: number;
  recordedAt: number; // epoch ms of chunk start
  startOffsetSec: number;
  endOffsetSec: number;
  speaker: SpeakerChannel;
  speakerLabel?: string; // e.g. "Me", "Speaker 1", "Speaker 2"
  text: string;
  /** Optional word-level timestamps from gemini-transcribe-1 for exact-voice highlighting & seek */
  words?: WordTiming[];
  provider: TranscriptionProviderId;
  scriptMode: ScriptMode;
  createdAt: number; // epoch ms
}

export interface DiarizedTurn {
  startOffsetSec: number;
  endOffsetSec: number;
  speakerLabel: string;
  text: string;
  language?: string;
  words?: WordTiming[];
}

export interface MeetingChunkTranscriptionResult {
  turns: DiarizedTurn[];
  speakerRoster: SpeakerRosterEntry[];
  provider: TranscriptionProviderId;
  scriptMode: ScriptMode;
  latencyMs: number;
  modelUsed: string;
  isSilence: boolean;
}

export type ChunkQueueStatus = "pending" | "transcribing" | "failed" | "completed";

export interface PendingAudioChunk {
  id: string;
  sessionId: string;
  chunkIndex: number;
  speaker: SpeakerChannel;
  recordedAt: number;
  startOffsetSec: number;
  endOffsetSec: number;
  durationSec: number;
  mimeType: string;
  sizeBytes: number;
  status: ChunkQueueStatus;
  retryCount: number;
  lastError?: string;
}

export interface AudioChunkPayload {
  id: string;
  sessionId: string;
  chunkIndex: number;
  speaker: SpeakerChannel;
  recordedAt: number;
  startOffsetSec: number;
  endOffsetSec: number;
  mimeType: string;
  audioBytes: Uint8Array;
}

export interface TranscriptionResult {
  text: string;
  isSilence: boolean;
  provider: TranscriptionProviderId;
  scriptMode: ScriptMode;
  latencyMs: number;
  timing?: DictationTimingBreakdown;
}

export interface LocalProviderKeys {
  /** Single key or multiple comma/newline-separated Gemini keys (auto-rotated on 429/403/503). */
  geminiApiKey: string;
  /** Fast Gemini model for dictation & quick tasks (default: gemini-3.1-flash-lite). */
  geminiModel: string;
  /** High-accuracy Gemini model for diarized Telugu/Hindi/English meetings (default: gemini-transcribe-1). */
  meetingGeminiModel: string;
  /** High-reasoning Gemini model for end-of-session meeting summaries & action items (default: gemini-4-hydrogen). */
  summaryGeminiModel: string;
  groqApiKey: string;
  groqModel: string;
  groqPolishModel: string;
}

export interface UserPreferences {
  scriptMode: ScriptMode;
  chunkDurationSec: number;
  primaryProvider: TranscriptionProviderId;
  meetingTranscriptionMode: MeetingTranscriptionMode;
  dictationProfile: DictationProfile;
  enableGroqFallback: boolean;
  enableLocalWhisperFallback: boolean;
  dictationCleanupWithGemini: boolean;
  autoDeleteAudioAfterTranscribe: boolean;
  keepMeetingAudio: boolean;
  autoSummarizeMeetings: boolean;
  /** `auto` writes full notes for real meetings and a short brief for quick recordings. */
  summaryStyle: "auto" | "quick" | "deep";
  autoRecordDetectedMeetings: boolean;
  autoExportMarkdownDir: string;
  recordShortcut: string;
  dictationShortcut: string;
  customVocabulary: string[];
  dictionaryEntries?: DictionaryEntry[];
  snippets?: VoiceSnippet[];
  styleProfiles?: StyleProfileMap;
}

export const DEFAULT_PROVIDER_KEYS: LocalProviderKeys = {
  geminiApiKey: "",
  // gemini-3.1-flash-lite: ultra-fast dictation default (~1.5–2.9s, thoughts=0).
  geminiModel: "gemini-3.1-flash-lite",
  // gemini-transcribe-1: dedicated ASR model via /v1beta/interactions with speaker diarization + word timestamps (300 RPD/key).
  meetingGeminiModel: "gemini-transcribe-1",
  // gemini-4-hydrogen: highest reasoning quality free-tier model for end-of-session meeting briefs & action items.
  summaryGeminiModel: "gemini-4-hydrogen",
  groqApiKey: "",
  // Full 32-layer whisper-large-v3 dramatically improves Hindi/Telugu/English code-switching
  // while still running at ~200x realtime on Groq LPU.
  groqModel: "whisper-large-v3",
  // ~300ms Groq LPU polish (`reasoning_effort: "none"`) for Wispr Flow filler cleanup & formatting.
  groqPolishModel: "qwen/qwen3.8-27b",
};

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  scriptMode: "romanized",
  chunkDurationSec: 30,
  primaryProvider: "gemini",
  meetingTranscriptionMode: "diarized",
  dictationProfile: "wispr_fast",
  enableGroqFallback: true,
  enableLocalWhisperFallback: false,
  dictationCleanupWithGemini: true,
  autoDeleteAudioAfterTranscribe: true,
  keepMeetingAudio: true,
  autoSummarizeMeetings: true,
  summaryStyle: "auto",
  autoRecordDetectedMeetings: false,
  autoExportMarkdownDir: "",
  recordShortcut: "CommandOrControl+Shift+R",
  dictationShortcut: "Alt+Space",
  customVocabulary: [],
  dictionaryEntries: [],
  snippets: [],
  styleProfiles: {
    personalMessages: "very_casual",
    workMessages: "casual",
    email: "formal",
    code: "technical",
    other: "balanced",
  },
};

export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId: string;
}

export interface QACitation {
  sessionId: string;
  sessionTitle: string;
  segmentId: string;
  recordedAt: number;
  speaker: SpeakerChannel;
  excerpt: string;
}

export interface QAAnswer {
  answer: string;
  citations: QACitation[];
}

export interface AudioLevels {
  me: number; // 0..1
  others: number; // 0..1
}

export interface RecorderState {
  isRecording: boolean;
  isDictating: boolean;
  mode: RecordingMode;
  activeSessionId: string | null;
  startedAt: number | null;
  captureSystemAudio: boolean;
  pendingChunks: number;
  levels: AudioLevels;
}
