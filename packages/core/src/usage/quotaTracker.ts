import type { TranscriptionProviderId } from "../types.js";

export interface ModelUsageEntry {
  requests: number;
  audioSec: number;
  inputTokens: number;
  outputTokens: number;
}

export interface DailyUsageSnapshot {
  date: string; // YYYY-MM-DD
  groqAudioSec: number;
  groqRequests: number;
  groqPolishRequests: number;
  geminiAudioSec: number;
  geminiRequests: number;
  dictationCount: number;
  totalWordsCaptured: number;
  summariesCount?: number;
  qaCount?: number;
  transformCount?: number;
  modelCalls?: Record<string, ModelUsageEntry>;
}

/**
 * Baseline 2026 free-tier daily quota estimates (verified against Groq & AI Studio docs).
 * Note: Both Google AI Studio and Groq dynamically adjust free-tier caps per project/org;
 * Gemini capacity multiplies linearly across separate Google Cloud projects in your key pool.
 */
export const FREE_TIER_LIMITS = {
  groqDailyAudioSec: 28_800, // 8 hours/day speech free (some rolling tiers may cap lower; check console.groq.com)
  groqHourlyAudioSec: 7_200, // 2 hours/hr free
  groqDailyRequests: 2_000,
  groqPolishDailyRequests: 1_000, // qwen/qwen3.8-27b free tier (~1,000 RPD / 200k TPD)
  geminiEstimatedDailyRequests: 1_000, // per project baseline for Flash-Lite models
  geminiLiteRpdPerProject: 1_000, // ~500–1,500 RPD per Google Cloud project
  geminiTranscribe1RpdPerProject: 300, // Dedicated gemini-transcribe-1 free tier (30 RPM / 100k TPM / 300 RPD per project)
  geminiTranscribeLiveTpmPerProject: 50_000, // gemini-transcribe-live-1 free tier (no RPD cap, 50k TPM, 10m/session)
  geminiHydrogenRpdPerProject: 50, // conservative free-tier estimate per project for Gemini 4 Hydrogen
} as const;

const STORAGE_KEY = "voicelog_daily_usage_v1";

function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

export function createEmptyUsage(date = todayKey()): DailyUsageSnapshot {
  return {
    date,
    groqAudioSec: 0,
    groqRequests: 0,
    groqPolishRequests: 0,
    geminiAudioSec: 0,
    geminiRequests: 0,
    dictationCount: 0,
    totalWordsCaptured: 0,
    summariesCount: 0,
    qaCount: 0,
    transformCount: 0,
    modelCalls: {},
  };
}

export function loadDailyUsage(): DailyUsageSnapshot {
  const today = todayKey();
  if (typeof localStorage === "undefined") return createEmptyUsage(today);
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createEmptyUsage(today);
    const parsed = JSON.parse(raw) as Partial<DailyUsageSnapshot>;
    if (parsed.date !== today) {
      return createEmptyUsage(today);
    }
    return {
      ...createEmptyUsage(today),
      ...parsed,
      modelCalls: parsed.modelCalls ?? {},
    };
  } catch {
    return createEmptyUsage(today);
  }
}

export function resetDailyUsage(): DailyUsageSnapshot {
  const empty = createEmptyUsage();
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(empty));
  }
  return empty;
}

function addModelCall(
  curr: DailyUsageSnapshot,
  model: string,
  delta: Partial<ModelUsageEntry>
): void {
  if (!model.trim()) return;
  if (!curr.modelCalls) curr.modelCalls = {};
  const existing = curr.modelCalls[model] ?? {
    requests: 0,
    audioSec: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  curr.modelCalls[model] = {
    requests: existing.requests + (delta.requests ?? 0),
    audioSec: existing.audioSec + (delta.audioSec ?? 0),
    inputTokens: existing.inputTokens + (delta.inputTokens ?? 0),
    outputTokens: existing.outputTokens + (delta.outputTokens ?? 0),
  };
}

export function recordUsageEvent(opts: {
  provider: TranscriptionProviderId;
  model?: string;
  audioSec: number;
  words?: number;
  isDictation?: boolean;
  usedGroqPolish?: boolean;
  groqPolishModel?: string;
  kind?: "transcription" | "summary" | "qa" | "transform";
  inputTokens?: number;
  outputTokens?: number;
}): DailyUsageSnapshot {
  const curr = loadDailyUsage();
  const sec = Math.max(0, opts.audioSec);
  const words = Math.max(0, opts.words ?? 0);

  if (opts.provider === "groq") {
    if (sec > 0) {
      // Groq bills a 10s minimum per audio call against the 28,800s/day free pool
      curr.groqAudioSec += Math.max(10, Math.round(sec));
      curr.groqRequests += 1;
      addModelCall(curr, opts.model || "whisper-large-v3", {
        requests: 1,
        audioSec: Math.max(10, Math.round(sec)),
      });
    }
  } else if (opts.provider === "gemini") {
    curr.geminiAudioSec += Math.round(sec);
    curr.geminiRequests += 1;
    addModelCall(curr, opts.model || "gemini-3.5-flash-lite", {
      requests: 1,
      audioSec: Math.round(sec),
      inputTokens: opts.inputTokens ?? 0,
      outputTokens: opts.outputTokens ?? 0,
    });
  }

  if (opts.usedGroqPolish) {
    curr.groqPolishRequests += 1;
    addModelCall(curr, opts.groqPolishModel || "qwen/qwen3.8-27b", {
      requests: 1,
      inputTokens: opts.inputTokens ?? 0,
      outputTokens: opts.outputTokens ?? 0,
    });
  }

  if (opts.isDictation) {
    curr.dictationCount += 1;
  }
  if (opts.kind === "summary") {
    curr.summariesCount = (curr.summariesCount ?? 0) + 1;
  } else if (opts.kind === "qa") {
    curr.qaCount = (curr.qaCount ?? 0) + 1;
  } else if (opts.kind === "transform") {
    curr.transformCount = (curr.transformCount ?? 0) + 1;
  }

  curr.totalWordsCaptured += words;

  if (typeof localStorage !== "undefined") {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(curr));
  }
  return curr;
}
