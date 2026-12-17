import { useMemo } from "react";
import {
  BarChart3,
  Clock,
  ExternalLink,
  Flame,
  Gauge,
  KeyRound,
  Mic,
  Radio,
  RotateCcw,
} from "lucide-react";
import {
  computeInsights,
  FREE_TIER_LIMITS,
  getGeminiKeyPoolStatus,
  type DailyUsageSnapshot,
  type RecordingSession,
  type TranscriptSegment,
} from "@voicelog/core";

interface InsightsViewProps {
  sessions: RecordingSession[];
  segments: TranscriptSegment[];
  usage: DailyUsageSnapshot;
  geminiApiKeyRaw: string;
  dictionaryCount: number;
  snippetCount: number;
  onResetUsage: () => void;
}

export function InsightsView({
  sessions,
  segments,
  usage,
  geminiApiKeyRaw,
  dictionaryCount,
  snippetCount,
  onResetUsage,
}: InsightsViewProps) {
  const stats = useMemo(
    () => computeInsights(sessions, segments, usage),
    [sessions, segments, usage]
  );

  const keyPool = useMemo(() => getGeminiKeyPoolStatus(geminiApiKeyRaw), [geminiApiKeyRaw]);
  const activeKeyCount = Math.max(
    1,
    keyPool.filter((k) => k.status !== "disabled").length
  );

  const maxDayWords = Math.max(10, ...stats.last7Days.map((d) => d.words));
  const groqLimitMin = Math.round(FREE_TIER_LIMITS.groqDailyAudioSec / 60);
  const groqPct = Math.min(
    100,
    Math.round((usage.groqAudioSec / FREE_TIER_LIMITS.groqDailyAudioSec) * 100)
  );
  const llmPct = Math.min(
    100,
    Math.round((usage.groqPolishRequests / FREE_TIER_LIMITS.groqPolishDailyRequests) * 100)
  );
  const estGeminiDailyPool = activeKeyCount * FREE_TIER_LIMITS.geminiLiteRpdPerProject;
  const geminiPct = Math.min(
    100,
    Math.round((usage.geminiRequests / Math.max(1, estGeminiDailyPool)) * 100)
  );
  const estHydrogenDailyPool = activeKeyCount * FREE_TIER_LIMITS.geminiHydrogenRpdPerProject;
  const hydrogenCallsToday = usage.modelCalls?.["gemini-4-hydrogen"]?.requests ?? 0;

  const modelEntries = useMemo(() => {
    const map = usage.modelCalls ?? {};
    return Object.entries(map).sort((a, b) => b[1].requests - a[1].requests);
  }, [usage.modelCalls]);

  return (
    <div className="h-full overflow-y-auto px-6 pt-8 pb-36 sm:px-10">
      <div className="mx-auto max-w-[900px]">
        <div className="font-mono-tech text-[10.5px] tracking-[0.16em] text-[var(--ink-muted)]">
          INSIGHTS · VOICE VELOCITY & LIVE API USAGE TRACKER
        </div>
        <h1 className="font-editorial mt-2 text-[32px] font-normal tracking-[-0.02em] text-[var(--ink-primary)]">
          Your voice insights &amp; usage
        </h1>
        <p className="mt-1.5 text-[13px] text-[var(--ink-secondary)]">
          Tracked locally on your device per model &amp; per API key — zero cloud telemetry.
        </p>

        {/* Top 4 Key Metrics */}
        <div className="mt-7 grid grid-cols-2 gap-3.5 sm:grid-cols-4">
          <div className="rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-4">
            <div className="flex items-center gap-1.5 font-mono-tech text-[10px] text-[var(--ink-muted)]">
              <Flame className="h-3.5 w-3.5 text-[#D99B52]" />
              STREAK
            </div>
            <div className="font-editorial mt-2 text-[28px] text-[var(--ink-primary)]">
              {stats.activeStreakDays}d
            </div>
            <div className="text-[11px] text-[var(--ink-muted)]">consecutive active</div>
          </div>

          <div className="rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-4">
            <div className="flex items-center gap-1.5 font-mono-tech text-[10px] text-[var(--ink-muted)]">
              <BarChart3 className="h-3.5 w-3.5 text-[#D99B52]" />
              TOTAL WORDS
            </div>
            <div className="font-editorial mt-2 text-[28px] text-[var(--ink-primary)]">
              {stats.totalWords.toLocaleString()}
            </div>
            <div className="text-[11px] text-[var(--ink-muted)]">
              {stats.dictationWords.toLocaleString()} dictated
            </div>
          </div>

          <div className="rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-4">
            <div className="flex items-center gap-1.5 font-mono-tech text-[10px] text-[var(--ink-muted)]">
              <Gauge className="h-3.5 w-3.5 text-[#79B487]" />
              AVG PACE
            </div>
            <div className="font-editorial mt-2 text-[28px] text-[var(--ink-primary)]">
              {stats.estimatedAvgWpm} <span className="text-[14px] text-[var(--ink-muted)]">wpm</span>
            </div>
            <div className="text-[11px] text-[var(--ink-muted)]">vs ~42 wpm typing</div>
          </div>

          <div className="rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-4">
            <div className="flex items-center gap-1.5 font-mono-tech text-[10px] text-[var(--ink-muted)]">
              <Clock className="h-3.5 w-3.5 text-[#E04F33]" />
              TIME SAVED
            </div>
            <div className="font-editorial mt-2 text-[28px] text-[var(--ink-primary)]">
              {stats.minutesSavedVsTyping >= 60
                ? `${(stats.minutesSavedVsTyping / 60).toFixed(1)}h`
                : `${stats.minutesSavedVsTyping}m`}
            </div>
            <div className="text-[11px] text-[var(--ink-muted)]">by speaking instead</div>
          </div>
        </div>

        {/* Live Daily API Usage & Free-Tier Quota Tracker */}
        <div className="mt-6 rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="font-mono-tech text-[10.5px] tracking-[0.14em] text-[#D99B52]">
                TODAY&apos;S LIVE API USAGE &amp; FREE QUOTA ({usage.date})
              </span>
              <p className="mt-0.5 text-[11.5px] text-[var(--ink-muted)]">
                Resets daily · {usage.summariesCount ?? 0} summaries · {usage.dictationCount} dictations ·{" "}
                {Math.round((usage.geminiAudioSec + usage.groqAudioSec) / 60)} min audio processed
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono-tech text-[10px]">
              <a
                href="https://aistudio.google.com/rate-limit"
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              >
                AI STUDIO LIMITS <ExternalLink className="h-2.5 w-2.5" />
              </a>
              <a
                href="https://console.groq.com/settings/limits"
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              >
                GROQ LIMITS <ExternalLink className="h-2.5 w-2.5" />
              </a>
              <button
                type="button"
                onClick={onResetUsage}
                className="flex items-center gap-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                title="Reset today's local usage counters"
              >
                <RotateCcw className="h-2.5 w-2.5" /> RESET
              </button>
            </div>
          </div>

          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
            {/* Gemini Pool */}
            <div className="space-y-3 rounded-lg border border-[var(--hairline)] bg-[#0D0C0B]/60 p-4">
              <div className="flex items-center justify-between text-[12px]">
                <span className="font-medium text-[var(--ink-primary)]">
                  Gemini Pool ({keyPool.length > 0 ? `${activeKeyCount} active keys` : "not configured"})
                </span>
                <span className="font-mono-tech text-[11px] text-[#79B487]">
                  {usage.geminiRequests} / ~{estGeminiDailyPool.toLocaleString()} req
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]">
                <div
                  className="h-full rounded-full bg-[#79B487]"
                  style={{ width: `${Math.max(2, geminiPct)}%` }}
                />
              </div>
              <div className="flex items-center justify-between font-mono-tech text-[10.5px] text-[var(--ink-muted)]">
                <span>Meeting audio: {Math.round(usage.geminiAudioSec / 60)} min</span>
                <span>
                  Hydrogen summaries: {hydrogenCallsToday} / ~{estHydrogenDailyPool}
                </span>
              </div>
            </div>

            {/* Groq Pool */}
            <div className="space-y-3 rounded-lg border border-[var(--hairline)] bg-[#0D0C0B]/60 p-4">
              <div className="flex items-center justify-between text-[12px]">
                <span className="font-medium text-[var(--ink-primary)]">
                  Groq Speech &amp; Qwen Polish (Dictation)
                </span>
                <span className="font-mono-tech text-[11px] text-[#D99B52]">
                  {stats.todayAudioMinutes}m / {groqLimitMin}m
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]">
                <div
                  className="h-full rounded-full bg-[#D99B52]"
                  style={{ width: `${Math.max(2, groqPct)}%` }}
                />
              </div>
              <div className="flex items-center justify-between font-mono-tech text-[10.5px] text-[var(--ink-muted)]">
                <span>Whisper: {usage.groqRequests} / {FREE_TIER_LIMITS.groqDailyRequests} req</span>
                <span>
                  Qwen Polish: {usage.groqPolishRequests} / {FREE_TIER_LIMITS.groqPolishDailyRequests} ({llmPct}%)
                </span>
              </div>
            </div>
          </div>

          {/* Per-Model Breakdown */}
          {modelEntries.length > 0 && (
            <div className="mt-4 border-t border-[var(--hairline)] pt-4">
              <div className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
                BREAKDOWN BY MODEL TODAY
              </div>
              <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                {modelEntries.map(([modelId, entry]) => (
                  <div
                    key={modelId}
                    className="flex items-center justify-between rounded-md border border-[var(--hairline)] bg-white/[0.02] px-3 py-2 font-mono-tech text-[11px]"
                  >
                    <span className="truncate text-[var(--ink-primary)]">{modelId}</span>
                    <span className="shrink-0 text-[var(--ink-secondary)]">
                      {entry.requests} req
                      {entry.audioSec > 0 ? ` · ${(entry.audioSec / 60).toFixed(1)}m` : ""}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Per-Key Pool Health */}
          {keyPool.length > 0 && (
            <div className="mt-4 border-t border-[var(--hairline)] pt-4">
              <div className="flex items-center gap-1.5 font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
                <KeyRound className="h-3 w-3 text-[#D99B52]" />
                GEMINI KEY POOL ROTATION ({keyPool.length} KEYS)
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                {keyPool.map((k) => (
                  <div
                    key={k.keyIndex}
                    className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono-tech text-[10px] ${
                      k.status === "active"
                        ? "border-[#79B487]/35 bg-[#79B487]/10 text-[#79B487]"
                        : k.status === "cooldown"
                          ? "border-[#D99B52]/35 bg-[#D99B52]/10 text-[#D99B52]"
                          : "border-[#E04F33]/35 bg-[#E04F33]/10 text-[#E04F33]"
                    }`}
                  >
                    <span>Key #{k.keyIndex}</span>
                    <span className="opacity-70">{k.prefix}</span>
                    <span>·</span>
                    <span>
                      {k.status === "active"
                        ? `${k.callsInSession} calls`
                        : k.status === "cooldown"
                          ? `429 (${k.cooldownSecRemaining}s)`
                          : `Skipped (${k.lastErrorStatus ?? 403})`}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* 7-Day Activity Bar Chart */}
        <div className="mt-6 rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-5">
          <div className="flex items-center justify-between">
            <div className="font-mono-tech text-[10.5px] tracking-[0.12em] text-[var(--ink-muted)]">
              LAST 7 DAYS · WORDS CAPTURED
            </div>
            <span className="font-mono-tech text-[10.5px] text-[var(--ink-secondary)]">
              {stats.totalDictations} dictations · {stats.totalMeetings} meetings
            </span>
          </div>

          <div className="mt-6 grid h-[140px] grid-cols-7 items-end gap-3">
            {stats.last7Days.map((day) => {
              const pct = day.words === 0 ? 4 : Math.max(12, Math.round((day.words / maxDayWords) * 100));
              return (
                <div key={day.dayKey} className="flex h-full flex-col items-center justify-end gap-2">
                  <span className="font-mono-tech text-[10px] text-[var(--ink-muted)]">
                    {day.words > 0 ? day.words : ""}
                  </span>
                  <div className="flex w-full flex-1 items-end">
                    <div
                      style={{ height: `${pct}%` }}
                      className={`w-full rounded-t-md transition-all ${
                        day.words > 0
                          ? "bg-gradient-to-t from-[#C9A461]/70 to-[#E5B870]"
                          : "bg-white/[0.05]"
                      }`}
                    />
                  </div>
                  <span className="font-mono-tech text-[10px] text-[var(--ink-secondary)]">
                    {day.label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Capture Mix */}
        <div className="mt-6 rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-5">
          <div className="font-mono-tech text-[10.5px] tracking-[0.12em] text-[var(--ink-muted)]">
            CAPTURE MIX &amp; PERSONALIZATION
          </div>
          <div className="mt-4 grid grid-cols-1 gap-3 text-[13px] sm:grid-cols-3">
            <div className="flex items-center justify-between rounded-lg border border-[var(--hairline)] px-3 py-2.5">
              <span className="flex items-center gap-2 text-[var(--ink-secondary)]">
                <Mic className="h-3.5 w-3.5 text-[#D99B52]" /> Dictations
              </span>
              <span className="font-mono-tech text-[var(--ink-primary)]">
                {stats.totalDictations}
              </span>
            </div>
            <div className="flex items-center justify-between rounded-lg border border-[var(--hairline)] px-3 py-2.5">
              <span className="flex items-center gap-2 text-[var(--ink-secondary)]">
                <Radio className="h-3.5 w-3.5 text-[#E04F33]" /> Meetings
              </span>
              <span className="font-mono-tech text-[var(--ink-primary)]">
                {stats.totalMeetings}
              </span>
            </div>
            <div className="flex items-center justify-between rounded-lg border border-[var(--hairline)] px-3 py-2.5">
              <span className="text-[var(--ink-secondary)]">Dictionary &amp; Snippets</span>
              <span className="font-mono-tech text-[var(--ink-primary)]">
                {dictionaryCount} · {snippetCount}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
