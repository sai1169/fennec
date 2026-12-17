import { useState } from "react";
import { Check, Copy } from "lucide-react";
import {
  TranscriptionRouter,
  type DictationProfile,
  type DictationTimingBreakdown,
  type LocalProviderKeys,
  type TranscriptSegment,
  type UserPreferences,
} from "@voicelog/core";
import { desktopBridge } from "../adapters/desktopBridge";
import { formatShortcutLabel } from "../utils/shortcuts";

interface DictationsViewProps {
  isDesktop: boolean;
  isDictating: boolean;
  keys: LocalProviderKeys;
  preferences: UserPreferences;
  dictationShortcut: string;
  dictationProfile: DictationProfile;
  onChangeProfile: (profile: DictationProfile) => void;
  livePreview: string;
  lastTiming: DictationTimingBreakdown | null;
  dictations: TranscriptSegment[];
  onToggleDictation: () => void;
  onDeleteDictation: (sessionId: string, segmentId: string) => Promise<void>;
}

interface BenchmarkRow {
  label: string;
  postStopMs: number;
  tailSttMs: number;
  polishMs: number;
  preChunks: number;
  output: string;
  error?: string;
}

function prettyShortcut(shortcut: string): string {
  return formatShortcutLabel(shortcut, true);
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

const PROFILES: Array<{ id: DictationProfile; label: string; hint: string }> = [
  {
    id: "wispr_fast",
    label: "Wispr Fast",
    hint: "Streaming chunks · Groq whisper-large-v3 + llama-3.1-8b (~0.5–0.9s)",
  },
  {
    id: "multilingual_accurate",
    label: "Multilingual Max",
    hint: "Streaming chunks · Gemini Minimal-Thinking direct audio (best Telugu/Hindi)",
  },
  {
    id: "raw_instant",
    label: "Raw Instant",
    hint: "Streaming chunks · Groq Turbo, zero polish (~0.3–0.5s)",
  },
];

export function DictationsView({
  isDesktop,
  isDictating,
  keys,
  preferences,
  dictationShortcut,
  dictationProfile,
  onChangeProfile,
  livePreview,
  lastTiming,
  dictations,
  onToggleDictation,
  onDeleteDictation,
}: DictationsViewProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [scratchpad, setScratchpad] = useState("");
  const [benchRunning, setBenchRunning] = useState(false);
  const [benchStatus, setBenchStatus] = useState<string | null>(null);
  const [benchMeta, setBenchMeta] = useState<{
    durationTarget: number;
    script: string;
    totalSec: number;
    preCount: number;
    tailSec: number;
    meetingChunksCount: number;
    dspMs: number;
  } | null>(null);
  const [benchRows, setBenchRows] = useState<BenchmarkRow[]>([]);

  const copyText = (id: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1400);
  };

  const handleRunBenchmark = async (durationTarget: 10 | 120) => {
    if (!isDesktop || benchRunning) return;
    if (!keys.geminiApiKey.trim() && !keys.groqApiKey.trim()) {
      setBenchStatus("Add a Gemini or Groq API key in Preferences first.");
      return;
    }

    setBenchRunning(true);
    setBenchRows([]);
    setBenchStatus(
      `Synthesizing real ${durationTarget === 120 ? "2-minute" : "10-second"} voice clip & running Rust adaptive chunker…`
    );

    try {
      const sample = await desktopBridge.generateSampleSpeechBenchmark(durationTarget);
      const rawBytes = b64ToBytes(sample.rawWavBase64);
      const preChunks = sample.preChunks.map((c) => ({
        index: c.index,
        bytes: b64ToBytes(c.base64Wav),
        durationSec: c.durationSec,
      }));
      const tailBytes = sample.tailWavBase64 ? b64ToBytes(sample.tailWavBase64) : null;

      setBenchMeta({
        durationTarget,
        script: sample.spokenScript,
        totalSec: sample.totalDurationSec,
        preCount: preChunks.length,
        tailSec: sample.tailDurationSec,
        meetingChunksCount: sample.meetingChunksCount,
        dspMs: sample.localDspMs,
      });

      const results: BenchmarkRow[] = [];

      const runPipelined = async (label: string, profile: DictationProfile) => {
        setBenchStatus(`Testing ${label} (${preChunks.length} pre-chunks)…`);
        const router = new TranscriptionRouter({
          keys,
          preferences: { ...preferences, dictationProfile: profile },
        });
        const pipe = router.createPipelinedDictationSession();
        // Dispatch pre-chunks with gentle pacing (350ms stagger on 2-min test to mirror real speaking & avoid artificial burst 429)
        for (const ch of preChunks) {
          pipe.pushStreamingChunk({
            index: ch.index,
            audioBytes: ch.bytes,
            mimeType: "audio/wav",
            durationSec: ch.durationSec,
          });
          if (durationTarget >= 90) {
            await new Promise((r) => setTimeout(r, 350));
          }
        }
        // Wait briefly simulating user completing the final sentence while prior chunks settle
        await new Promise((r) => setTimeout(r, durationTarget >= 90 ? 2200 : 1400));

        try {
          const res = await pipe.finalize({
            tailAudioBytes: tailBytes,
            mimeType: "audio/wav",
            tailDurationSec: sample.tailDurationSec,
            stopCaptureMs: 6,
            activeApp: "Slack",
          });
          results.push({
            label,
            postStopMs: res.timing?.totalAfterStopMs ?? res.latencyMs,
            tailSttMs: res.timing?.tailSttMs ?? 0,
            polishMs: res.timing?.polishMs ?? 0,
            preChunks: preChunks.length,
            output: res.text || "(silence)",
          });
        } catch (err) {
          results.push({
            label,
            postStopMs: 0,
            tailSttMs: 0,
            polishMs: 0,
            preChunks: preChunks.length,
            output: "",
            error: err instanceof Error ? err.message : String(err),
          });
        }
        setBenchRows([...results]);
      };

      if (keys.groqApiKey.trim()) {
        await runPipelined("Wispr Fast (Pipelined Groq v3 + Llama Polish)", "wispr_fast");
        if (durationTarget === 10) {
          await runPipelined("Raw Instant (Pipelined Groq Turbo, 0 Polish)", "raw_instant");
        }
      }

      if (keys.geminiApiKey.trim()) {
        if (durationTarget === 10) {
          await runPipelined(
            `Multilingual Max (Pipelined ${keys.geminiModel} Minimal-Think)`,
            "multilingual_accurate"
          );
        }

        // Baseline: single-shot uploading entire raw 10s / 2-min WAV after Stop
        setBenchStatus(
          `Testing Baseline Single-Shot (${sample.totalDurationSec.toFixed(0)}s clip → ${keys.geminiModel})…`
        );
        const baselineRouter = new TranscriptionRouter({
          keys,
          preferences: {
            ...preferences,
            dictationProfile: "multilingual_accurate",
            dictationCleanupWithGemini: false,
          },
        });
        try {
          const t0 = Date.now();
          const res = await baselineRouter.transcribeDictationRawSegment({
            audioBytes: rawBytes,
            mimeType: "audio/wav",
          });
          results.push({
            label: `Baseline Single-Shot (Full ${sample.totalDurationSec.toFixed(0)}s WAV → ${keys.geminiModel})`,
            postStopMs: Date.now() - t0,
            tailSttMs: res.latencyMs,
            polishMs: 0,
            preChunks: 0,
            output: res.text || "(silence)",
          });
        } catch (err) {
          results.push({
            label: `Baseline Single-Shot (${keys.geminiModel})`,
            postStopMs: 0,
            tailSttMs: 0,
            polishMs: 0,
            preChunks: 0,
            output: "",
            error: err instanceof Error ? err.message : String(err),
          });
        }
        setBenchRows([...results]);
      }

      setBenchStatus("Benchmark complete.");
    } catch (err) {
      setBenchStatus(`Benchmark error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBenchRunning(false);
    }
  };

  /**
   * Real Human Trilingual Benchmark (English + Hindi + Telugu mixed 21.78s WAV from
   * LibriSpeech + ETH WorldSpeech with verified human ground-truth transcripts).
   * Works across Mac, Android, and Web PWA using your local Groq & Gemini keys.
   */
  const handleRunTrilingualBenchmark = async () => {
    if (!keys.groqApiKey.trim() && !keys.geminiApiKey.trim()) {
      setBenchStatus("Add a Groq or Gemini API key in Preferences (⌘,) first.");
      return;
    }
    setBenchRunning(true);
    setBenchRows([]);
    setBenchMeta(null);
    setBenchStatus("Loading real human EN + HI + TE benchmark WAV (21.8s)…");

    try {
      const [wavRes, manRes] = await Promise.all([
        fetch("/benchmarks/trilingual_en_hi_te.wav"),
        fetch("/benchmarks/trilingual_manifest.json"),
      ]);
      if (!wavRes.ok || !manRes.ok) {
        throw new Error("Trilingual benchmark audio asset not found.");
      }
      const wavBytes = new Uint8Array(await wavRes.arrayBuffer());
      const manifest = (await manRes.json()) as {
        mixed_duration_sec: number;
        clips: Record<"en" | "hi" | "te", { truth: string; duration_sec: number }>;
      };

      const groundTruthDisplay = [
        `[EN · ${manifest.clips.en.duration_sec}s] ${manifest.clips.en.truth}`,
        `[HI · ${manifest.clips.hi.duration_sec}s] ${manifest.clips.hi.truth}`,
        `[TE · ${manifest.clips.te.duration_sec}s] ${manifest.clips.te.truth}`,
      ].join("\n");
      setBenchMeta({
        durationTarget: 22,
        script: groundTruthDisplay,
        totalSec: manifest.mixed_duration_sec,
        preCount: 0,
        tailSec: manifest.mixed_duration_sec,
        meetingChunksCount: 1,
        dspMs: 0,
      });

      const results: BenchmarkRow[] = [];

      if (keys.groqApiKey.trim()) {
        setBenchStatus("Testing Groq whisper-large-v3 + Llama polish on real EN+HI+TE mix…");
        const groqRouter = new TranscriptionRouter({
          keys,
          preferences: {
            ...preferences,
            dictationProfile: "wispr_fast",
            dictationCleanupWithGemini: true,
          },
        });
        try {
          const t0 = Date.now();
          const res = await groqRouter.transcribeDictation({
            audioBytes: wavBytes,
            mimeType: "audio/wav",
            durationSec: manifest.mixed_duration_sec,
            activeApp: "Notes",
          });
          results.push({
            label: `Groq whisper-large-v3 + Llama Polish (${preferences.scriptMode})`,
            postStopMs: Date.now() - t0,
            tailSttMs: res.timing?.tailSttMs ?? res.latencyMs,
            polishMs: res.timing?.polishMs ?? 0,
            preChunks: 0,
            output: res.text || "(silence)",
          });
        } catch (err) {
          results.push({
            label: "Groq whisper-large-v3 + Llama Polish",
            postStopMs: 0,
            tailSttMs: 0,
            polishMs: 0,
            preChunks: 0,
            output: "",
            error: err instanceof Error ? err.message : String(err),
          });
        }
        setBenchRows([...results]);
      }

      if (keys.geminiApiKey.trim()) {
        setBenchStatus(`Testing Gemini ${keys.geminiModel} (minimal-thinking) on real EN+HI+TE mix…`);
        const gemRouter = new TranscriptionRouter({
          keys,
          preferences: {
            ...preferences,
            dictationProfile: "multilingual_accurate",
            dictationCleanupWithGemini: false,
          },
        });
        try {
          const t0 = Date.now();
          const res = await gemRouter.transcribeDictation({
            audioBytes: wavBytes,
            mimeType: "audio/wav",
            durationSec: manifest.mixed_duration_sec,
            activeApp: "Notes",
          });
          results.push({
            label: `Gemini ${keys.geminiModel} Direct Audio (${preferences.scriptMode})`,
            postStopMs: Date.now() - t0,
            tailSttMs: res.timing?.tailSttMs ?? res.latencyMs,
            polishMs: 0,
            preChunks: 0,
            output: res.text || "(silence)",
          });
        } catch (err) {
          results.push({
            label: `Gemini ${keys.geminiModel} Direct Audio`,
            postStopMs: 0,
            tailSttMs: 0,
            polishMs: 0,
            preChunks: 0,
            output: "",
            error: err instanceof Error ? err.message : String(err),
          });
        }
        setBenchRows([...results]);
      }

      setBenchStatus(
        `Real human EN + HI + TE (${manifest.mixed_duration_sec}s) accuracy test complete — compare outputs against ground truth above.`
      );
    } catch (err) {
      setBenchStatus(`EN+HI+TE test error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBenchRunning(false);
    }
  };

  const ordered = [...dictations].sort((a, b) => b.recordedAt - a.recordedAt);

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-[52px] shrink-0 items-center justify-between border-b border-[var(--hairline)] px-5 sm:px-8">
        <span className="font-mono-tech text-[10.5px] tracking-[0.14em] text-[var(--ink-muted)]">
          PIPELINED DICTATION · {isDesktop ? prettyShortcut(dictationShortcut) : "CLIPBOARD MODE"}
        </span>

        <div className="flex items-center gap-4">
          <div className="hidden items-center gap-3 font-mono-tech text-[10.5px] lg:flex">
            {PROFILES.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => onChangeProfile(p.id)}
                title={p.hint}
                className={`uppercase tracking-wider transition ${
                  dictationProfile === p.id
                    ? "text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={benchRunning}
              onClick={handleRunTrilingualBenchmark}
              className="font-mono-tech text-[10.5px] tracking-[0.08em] text-[#D99B52] transition hover:brightness-125 disabled:opacity-40"
              title="Run real human English + Hindi + Telugu ground-truth accuracy test"
            >
              {benchRunning ? "TESTING…" : "TEST EN+HI+TE"}
            </button>
            {isDesktop && (
              <>
                <button
                  type="button"
                  disabled={benchRunning}
                  onClick={() => handleRunBenchmark(10)}
                  className="font-mono-tech text-[10.5px] tracking-[0.08em] text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)] disabled:opacity-40"
                >
                  TEST 10S
                </button>
                <button
                  type="button"
                  disabled={benchRunning}
                  onClick={() => handleRunBenchmark(120)}
                  className="font-mono-tech text-[10.5px] tracking-[0.08em] text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)] disabled:opacity-40"
                >
                  TEST 2M
                </button>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={onToggleDictation}
            className={`font-mono-tech text-[11px] font-medium tracking-[0.1em] transition ${
              isDictating
                ? "text-[var(--accent-record)]"
                : "text-[var(--accent-brass)] hover:text-[#E5C585]"
            }`}
          >
            {isDictating ? "STOP & INSERT" : "START DICTATION"}
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-5 pt-8 pb-36 sm:px-10">
        <div className="mx-auto max-w-[740px]">
          <h1 className="font-editorial text-[32px] font-normal tracking-[-0.02em] text-[var(--ink-primary)]">
            Live Dictation.
          </h1>
          <p className="mt-1.5 text-[13.5px] text-[var(--ink-secondary)]">
            {PROFILES.find((p) => p.id === dictationProfile)?.hint}. Pause-detected chunks
            transcribe in the background while you keep talking.
          </p>

          {/* 10-Second Live API Benchmark Panel */}
          {(benchStatus || benchRows.length > 0) && (
            <section className="mt-6 border-y border-[var(--hairline-strong)] py-5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-mono-tech text-[10px] tracking-[0.16em] text-[var(--accent-brass)]">
                  {benchMeta?.durationTarget === 120
                    ? "2-MINUTE REAL VOICE BENCHMARK"
                    : benchMeta?.durationTarget === 22
                      ? "REAL HUMAN EN + HI + TE ACCURACY BENCHMARK"
                      : "10-SECOND REAL VOICE BENCHMARK"}
                </span>
                <span className="font-mono-tech text-[10.5px] text-[var(--ink-muted)]">
                  {benchStatus}
                </span>
              </div>

              {benchMeta && (
                <div className="mt-2 font-mono-tech text-[10.5px] text-[var(--ink-muted)]">
                  AUDIO: {benchMeta.totalSec.toFixed(1)}s · RUST DSP: {benchMeta.dspMs}ms ·{" "}
                  {benchMeta.preCount} DICTATION PRE-CHUNKS + {benchMeta.tailSec.toFixed(1)}s TAIL ·{" "}
                  {benchMeta.meetingChunksCount} MEETING (60S) CHUNKS
                  <p className="mt-1.5 whitespace-pre-wrap font-sans text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                    {benchMeta.durationTarget === 22 ? benchMeta.script : `Spoken: “${benchMeta.script}”`}
                  </p>
                </div>
              )}

              {benchRows.length > 0 && (
                <div className="mt-4 divide-y divide-[var(--hairline)]">
                  {benchRows.map((row) => (
                    <div key={row.label} className="py-3">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="text-[12.5px] font-medium text-[var(--ink-primary)]">
                          {row.label}
                        </span>
                        {row.error ? (
                          <span className="font-mono-tech text-[11px] text-[var(--accent-record)]">
                            ERROR
                          </span>
                        ) : (
                          <span className="font-mono-tech text-[12px] font-medium text-[#79B487]">
                            {row.postStopMs}ms after Stop
                          </span>
                        )}
                      </div>
                      {row.error ? (
                        <p className="mt-1 font-mono-tech text-[11px] text-[var(--accent-record)]">
                          {row.error}
                        </p>
                      ) : (
                        <>
                          <div className="mt-0.5 font-mono-tech text-[10px] text-[var(--ink-muted)]">
                            PRE-CHUNKED: {row.preChunks} · TAIL STT: {row.tailSttMs}ms · POLISH:{" "}
                            {row.polishMs}ms
                          </div>
                          <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--ink-body)]">
                            {row.output}
                          </p>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Live Streaming Preview while speaking */}
          {isDictating && (
            <div className="mt-5 border-l-2 border-[var(--accent-record)] py-1 pl-4">
              <div className="font-mono-tech text-[10px] tracking-[0.14em] text-[var(--accent-record)]">
                STREAMING CHUNKS LIVE
              </div>
              <p className="mt-1 text-[14.5px] leading-relaxed text-[var(--ink-primary)]">
                {livePreview || "Listening… chunks will stream here on each breath pause."}
              </p>
            </div>
          )}

          {/* Measured End-to-End Latency Telemetry from Last Dictation */}
          {lastTiming && (
            <div className="mt-5 border-y border-[var(--hairline)] py-3 font-mono-tech text-[10.5px] text-[var(--ink-secondary)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="tracking-[0.12em] text-[var(--accent-brass)]">
                  LAST LATENCY AFTER STOP: {lastTiming.totalAfterStopMs}ms
                </span>
                {lastTiming.activeApp && (
                  <span className="text-[var(--ink-muted)]">
                    APP: {lastTiming.activeApp.toUpperCase()}
                  </span>
                )}
              </div>
              <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[var(--ink-muted)]">
                <span>PRE-CHUNKED: {lastTiming.chunksTranscribedWhileSpeaking}</span>
                <span>TAIL: {lastTiming.tailAudioSec.toFixed(1)}s</span>
                <span>STOP/TRIM: {lastTiming.stopCaptureMs}ms</span>
                <span>
                  TAIL STT ({lastTiming.sttProvider.toUpperCase()}): {lastTiming.tailSttMs}ms
                </span>
                <span>
                  POLISH ({lastTiming.polishProvider.toUpperCase()}): {lastTiming.polishMs}ms
                </span>
                <span>PASTE: {lastTiming.injectMs}ms</span>
              </div>
            </div>
          )}

          {/* Editorial Scratchpad */}
          <div className="mt-6 border-y border-[var(--hairline-strong)] py-4">
            <div className="font-mono-tech text-[10px] tracking-[0.14em] text-[var(--ink-muted)]">
              TEST PAD
            </div>
            <textarea
              rows={4}
              value={scratchpad}
              onChange={(e) => setScratchpad(e.target.value)}
              placeholder={`Click here and press ${prettyShortcut(dictationShortcut)} to test 10-second pipelined dictation…`}
              className="mt-2 w-full resize-none bg-transparent text-[15px] leading-[1.7] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none"
            />
          </div>

          {/* Dictation Ledger */}
          <div className="mt-8">
            <div className="flex items-center justify-between border-b border-[var(--hairline)] pb-2.5 font-mono-tech text-[10px] tracking-[0.16em] text-[var(--ink-muted)]">
              <span>RECENT HISTORY</span>
              <span>{ordered.length}</span>
            </div>

            {ordered.length === 0 ? (
              <p className="py-12 text-center text-[13px] text-[var(--ink-muted)]">
                Your quick dictations will be archived here automatically.
              </p>
            ) : (
              <div className="divide-y divide-[var(--hairline)]">
                {ordered.map((item) => (
                  <div
                    key={item.id}
                    className="group relative flex items-start justify-between gap-4 py-4"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-[14.5px] leading-[1.68] text-[var(--ink-body)]">
                        {item.text}
                      </p>
                      <div className="mt-1.5 font-mono-tech text-[10.5px] text-[var(--ink-muted)]">
                        {new Date(item.recordedAt).toLocaleString([], {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}{" "}
                        · {item.provider.toUpperCase()} · {item.scriptMode.toUpperCase()}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 font-mono-tech text-[10px] text-[var(--ink-muted)] opacity-0 transition group-hover:opacity-100">
                      <button
                        type="button"
                        onClick={() => copyText(item.id, item.text)}
                        className="p-1 hover:text-[var(--ink-primary)]"
                        title="Copy"
                      >
                        {copiedId === item.id ? (
                          <Check className="h-3.5 w-3.5 text-[var(--accent-brass)]" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteDictation(item.sessionId, item.id)}
                        className="hover:text-[var(--accent-record)]"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
