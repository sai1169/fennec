/**
 * Headless Backend End-to-End Accuracy Benchmark for fennec-beta (NO UI required).
 *
 * Tests real human English (LibriSpeech) + Hindi (WorldSpeech hi_in) + Telugu (WorldSpeech te_in)
 * audio clips individually AND stitched together into one 21.78s mixed trilingual WAV against
 * verified human ground-truth transcripts — computing exact WER %, CER %, and latency (ms).
 *
 * Usage:
 *   Put GROQ_API_KEY and/or GEMINI_API_KEY in `.env.local` (gitignored) or pass via env:
 *     GROQ_API_KEY=... GEMINI_API_KEY=... npm run bench:trilingual
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PROVIDER_KEYS,
  DEFAULT_USER_PREFERENCES,
  TranscriptionRouter,
  type ScriptMode,
} from "../packages/core/src/index.js";

function loadDotEnvIfPresent(rootDir: string): void {
  for (const name of [".env.local", ".env"]) {
    const p = path.join(rootDir, name);
    if (!fs.existsSync(p)) continue;
    const raw = fs.readFileSync(p, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed
        .slice(eq + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (k && !process.env[k]) {
        process.env[k] = v;
      }
    }
  }
}

function normalizeForMetric(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.,!?;:"'()\[\]।|–—-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshtein<T>(a: T[], b: T[]): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function computeWerCer(reference: string, hypothesis: string): { wer: number; cer: number } {
  const refNorm = normalizeForMetric(reference);
  const hypNorm = normalizeForMetric(hypothesis);
  const refWords = refNorm ? refNorm.split(" ") : [];
  const hypWords = hypNorm ? hypNorm.split(" ") : [];
  const refChars = Array.from(refNorm.replace(/\s+/g, ""));
  const hypChars = Array.from(hypNorm.replace(/\s+/g, ""));
  const wer = refWords.length ? (levenshtein(refWords, hypWords) / refWords.length) * 100 : 0;
  const cer = refChars.length ? (levenshtein(refChars, hypChars) / refChars.length) * 100 : 0;
  return { wer: Math.round(wer * 10) / 10, cer: Math.round(cer * 10) / 10 };
}

interface Manifest {
  mixed_wav: string;
  mixed_duration_sec: number;
  clips: Record<
    "en" | "hi" | "te",
    { lang: string; dataset: string; truth: string; wav: string; duration_sec: number }
  >;
}

async function detectNewestGeminiFlashModel(apiKey: string): Promise<{ picked: string; available: string[] }> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&key=${encodeURIComponent(apiKey)}`
    );
    if (!res.ok) return { picked: DEFAULT_PROVIDER_KEYS.geminiModel, available: [] };
    const json = (await res.json()) as {
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    };
    const flashModels = (json.models ?? [])
      .filter((m) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
      .map((m) => (m.name ?? "").replace(/^models\//, ""))
      .filter(
        (n) =>
          /^gemini-.*flash/i.test(n) &&
          !/image|tts|robotics|computer|live|omni|preview/i.test(n) &&
          !/^gemini-2\.5/i.test(n)
      )
      .sort()
      .reverse();
    // Prefer empirically proven fastest free-tier multilingual model first
    const preferredOrder = [
      "gemini-3.1-flash-lite",
      "gemini-3.8-flash",
      "gemini-3.7-flash",
      "gemini-flash-latest",
    ];
    const picked =
      preferredOrder.find((p) => flashModels.includes(p)) ||
      flashModels[0] ||
      DEFAULT_PROVIDER_KEYS.geminiModel;
    return { picked, available: flashModels };
  } catch {
    return { picked: DEFAULT_PROVIDER_KEYS.geminiModel, available: [] };
  }
}

async function main() {
  const rootDir = process.cwd();
  loadDotEnvIfPresent(rootDir);

  const groqApiKey = (process.env.GROQ_API_KEY || "").trim();
  const geminiApiKey = (process.env.GEMINI_API_KEY || "").trim();
  let geminiModel = (process.env.GEMINI_MODEL || "auto").trim();

  if (geminiApiKey && (!geminiModel || geminiModel === "auto")) {
    const detected = await detectNewestGeminiFlashModel(geminiApiKey);
    geminiModel = detected.picked;
    if (detected.available.length > 0) {
      console.log(`Detected Gemini Flash models on your key: ${detected.available.join(", ")}`);
      console.log(`Auto-selected newest Gemini Flash model: ${geminiModel}\n`);
    }
  }

  const manifestPath = path.join(rootDir, "apps/web/public/benchmarks/trilingual_manifest.json");
  const mixedWavPath = path.join(rootDir, "apps/web/public/benchmarks/trilingual_en_hi_te.wav");

  if (!fs.existsSync(manifestPath) || !fs.existsSync(mixedWavPath)) {
    console.error("Benchmark WAV/manifest missing at apps/web/public/benchmarks/");
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Manifest;
  const mixedBytes = new Uint8Array(fs.readFileSync(mixedWavPath));

  console.log("=== fennec-beta Headless Backend EN + HI + TE Benchmark ===");
  console.log(`Mixed WAV: ${manifest.mixed_duration_sec}s (${Math.round(mixedBytes.length / 1024)} KB)`);
  console.log(`  [EN · ${manifest.clips.en.duration_sec}s] ${manifest.clips.en.truth}`);
  console.log(`  [HI · ${manifest.clips.hi.duration_sec}s] ${manifest.clips.hi.truth}`);
  console.log(`  [TE · ${manifest.clips.te.duration_sec}s] ${manifest.clips.te.truth}`);
  console.log("");

  if (!groqApiKey && !geminiApiKey) {
    console.log("NO API KEYS FOUND IN ENVIRONMENT OR .env.local.");
    console.log("Add GROQ_API_KEY and/or GEMINI_API_KEY to .env.local (gitignored) and re-run:");
    console.log("  npm run bench:trilingual");
    process.exit(2);
  }

  const keys = {
    ...DEFAULT_PROVIDER_KEYS,
    groqApiKey,
    geminiApiKey,
    geminiModel,
  };

  const fullNativeTruth = `${manifest.clips.en.truth} ${manifest.clips.hi.truth} ${manifest.clips.te.truth}`;

  const runCase = async (
    label: string,
    audioBytes: Uint8Array,
    durationSec: number,
    profile: "wispr_fast" | "multilingual_accurate",
    scriptMode: ScriptMode,
    polish: boolean,
    referenceTruth?: string
  ) => {
    const router = new TranscriptionRouter({
      keys,
      preferences: {
        ...DEFAULT_USER_PREFERENCES,
        dictationProfile: profile,
        scriptMode,
        dictationCleanupWithGemini: polish,
      },
    });
    const t0 = Date.now();
    try {
      const res = await router.transcribeDictation({
        audioBytes,
        mimeType: "audio/wav",
        durationSec,
        activeApp: "Notes",
      });
      const elapsed = Date.now() - t0;
      const metrics = referenceTruth ? computeWerCer(referenceTruth, res.text) : null;
      console.log(`▶ ${label}`);
      console.log(
        `  Latency: ${elapsed}ms (STT ${res.timing?.tailSttMs ?? res.latencyMs}ms · Polish ${
          res.timing?.polishMs ?? 0
        }ms) | Provider: ${res.provider}${
          metrics ? ` | WER: ${metrics.wer}% · CER: ${metrics.cer}%` : ""
        }`
      );
      console.log(`  Output : ${res.text}\n`);
    } catch (err) {
      console.log(`▶ ${label}`);
      console.log(`  ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  };

  // 1. Per-language Native accuracy (exact WER/CER against verified human ground truth)
  console.log("--- PART 1: Per-Language Ground-Truth Accuracy (Native Script) ---");
  for (const lang of ["en", "hi", "te"] as const) {
    const clip = manifest.clips[lang];
    if (!fs.existsSync(clip.wav)) continue;
    const bytes = new Uint8Array(fs.readFileSync(clip.wav));
    if (groqApiKey) {
      await runCase(
        `[${lang.toUpperCase()}] Groq whisper-large-v3 (raw native)`,
        bytes,
        clip.duration_sec,
        "wispr_fast",
        "native",
        false,
        clip.truth
      );
    }
    if (geminiApiKey) {
      await runCase(
        `[${lang.toUpperCase()}] Gemini ${geminiModel} (direct native)`,
        bytes,
        clip.duration_sec,
        "multilingual_accurate",
        "native",
        false,
        clip.truth
      );
    }
  }

  // 2. Combined 21.78s Mixed EN + HI + TE Audio — Compare Uncut Single-Shot vs Pause-Chunked Pipelining!
  console.log("--- PART 2: Combined 21.78s Mixed EN + HI + TE Audio (Uncut vs Pause-Chunked Pipeline) ---");

  // Helper: split 16 kHz mono WAV at silence pauses (same logic as Rust DictationStreamChunker)
  const splitWavAtPauses = (wavBuf: Uint8Array): Uint8Array[] => {
    // Parse 44-byte PCM16 header
    const pcm = new Int16Array(wavBuf.buffer, wavBuf.byteOffset + 44, Math.floor((wavBuf.byteLength - 44) / 2));
    const frameSize = 320; // 20ms at 16kHz
    const chunks: Int16Array[] = [];
    let cur: number[] = [];
    let silenceFrames = 0;
    let speechFrames = 0;

    for (let i = 0; i + frameSize <= pcm.length; i += frameSize) {
      let sq = 0;
      for (let j = 0; j < frameSize; j++) {
        const v = pcm[i + j] / 32768;
        sq += v * v;
      }
      const rms = Math.sqrt(sq / frameSize);
      const isSpeech = rms >= 0.006;
      if (isSpeech) {
        speechFrames++;
        silenceFrames = 0;
        for (let j = 0; j < frameSize; j++) cur.push(pcm[i + j]);
      } else {
        silenceFrames++;
        if (speechFrames > 0 && silenceFrames <= 15) {
          for (let j = 0; j < frameSize; j++) cur.push(pcm[i + j]);
        }
        // 340ms pause after >= 2.0s of speech triggers chunk boundary!
        if (cur.length >= 16000 * 2.0 && silenceFrames >= 17) {
          chunks.push(Int16Array.from(cur));
          cur = [];
          speechFrames = 0;
          silenceFrames = 0;
        }
      }
    }
    if (cur.length >= 16000 * 0.4) chunks.push(Int16Array.from(cur));

    return chunks.map((samples) => {
      const dataLen = samples.length * 2;
      const out = new Uint8Array(44 + dataLen);
      const dv = new DataView(out.buffer);
      out.set([0x52, 0x49, 0x46, 0x46], 0);
      dv.setUint32(4, 36 + dataLen, true);
      out.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
      dv.setUint32(16, 16, true);
      dv.setUint16(20, 1, true);
      dv.setUint16(22, 1, true);
      dv.setUint32(24, 16000, true);
      dv.setUint32(28, 32000, true);
      dv.setUint16(32, 2, true);
      dv.setUint16(34, 16, true);
      out.set([0x64, 0x61, 0x74, 0x61], 36);
      dv.setUint32(40, dataLen, true);
      new Uint8Array(out.buffer, 44).set(new Uint8Array(samples.buffer, samples.byteOffset, dataLen));
      return out;
    });
  };

  if (groqApiKey) {
    const pauseChunks = splitWavAtPauses(mixedBytes);
    console.log(`Pause-chunker split 21.78s mixed EN+HI+TE WAV into ${pauseChunks.length} natural chunks.`);

    // Run real PipelinedDictationSession (pre-chunks transcribed in parallel while speaking + qwen3.8-27b polish!)
    for (const sm of ["native", "romanized"] as ScriptMode[]) {
      const router = new TranscriptionRouter({
        keys: { ...keys, geminiApiKey: "" }, // isolate Groq cleanly
        preferences: {
          ...DEFAULT_USER_PREFERENCES,
          dictationProfile: "wispr_fast",
          scriptMode: sm,
          dictationCleanupWithGemini: true, // test full Whisper + qwen3.8-27b polish on BOTH native & romanized!
        },
      });
      const pipe = router.createPipelinedDictationSession();
      for (let i = 0; i < pauseChunks.length - 1; i++) {
        pipe.pushStreamingChunk({
          index: i,
          audioBytes: pauseChunks[i],
          mimeType: "audio/wav",
          durationSec: (pauseChunks[i].length - 44) / 32000,
        });
      }
      const tail = pauseChunks[pauseChunks.length - 1];
      const t0 = Date.now();
      const res = await pipe.finalize({
        tailAudioBytes: tail,
        mimeType: "audio/wav",
        tailDurationSec: (tail.length - 44) / 32000,
        activeApp: "WhatsApp",
      });
      const elapsed = Date.now() - t0;
      const metrics = sm === "native" ? computeWerCer(fullNativeTruth, res.text) : null;
      console.log(`▶ [MIXED 21.8s PIPELINED ${pauseChunks.length} CHUNKS] Wispr Fast (Groq v3 + qwen3.8-27b · ${sm})`);
      console.log(
        `  Post-Stop Latency: ${elapsed}ms (Tail STT ${res.timing?.tailSttMs}ms · Polish ${res.timing?.polishMs}ms) | Provider: ${res.provider}${
          metrics ? ` | WER: ${metrics.wer}% · CER: ${metrics.cer}%` : ""
        }`
      );
      console.log(`  Output : ${res.text}\n`);
    }
  }

  if (geminiApiKey) {
    // Test Gemini DIRECTLY (no silent fallback to Groq so we see real Gemini status!)
    const geminiOnlyKeys = { ...keys, groqApiKey: "" };
    const pauseChunks = splitWavAtPauses(mixedBytes);
    for (const sm of ["native", "romanized"] as ScriptMode[]) {
      const router = new TranscriptionRouter({
        keys: geminiOnlyKeys,
        preferences: {
          ...DEFAULT_USER_PREFERENCES,
          dictationProfile: "multilingual_accurate",
          scriptMode: sm,
          dictationCleanupWithGemini: false,
        },
      });
      // A) Single-shot full 21.8s uncut WAV
      const t0 = Date.now();
      try {
        const res = await router.transcribeDictation({
          audioBytes: mixedBytes,
          mimeType: "audio/wav",
          durationSec: manifest.mixed_duration_sec,
          activeApp: "Notes",
        });
        const metrics = sm === "native" ? computeWerCer(fullNativeTruth, res.text) : null;
        console.log(`▶ [MIXED 21.8s UNCUT] Gemini ${geminiModel} (Direct ${sm})`);
        console.log(
          `  Latency: ${Date.now() - t0}ms | Provider: ${res.provider}${
            metrics ? ` | WER: ${metrics.wer}% · CER: ${metrics.cer}%` : ""
          }`
        );
        console.log(`  Output : ${res.text}\n`);
      } catch (err) {
        console.log(`▶ [MIXED 21.8s UNCUT] Gemini ${geminiModel} (Direct ${sm})`);
        console.log(`  GEMINI ERROR (no silent fallback): ${err instanceof Error ? err.message : String(err)}\n`);
      }

      // B) Pause-chunked PipelinedDictationSession (pre-chunks transcribed while speaking!)
      try {
        const pipe = router.createPipelinedDictationSession();
        for (let i = 0; i < pauseChunks.length - 1; i++) {
          pipe.pushStreamingChunk({
            index: i,
            audioBytes: pauseChunks[i],
            mimeType: "audio/wav",
            durationSec: (pauseChunks[i].length - 44) / 32000,
          });
        }
        const tail = pauseChunks[pauseChunks.length - 1];
        const tp0 = Date.now();
        const resP = await pipe.finalize({
          tailAudioBytes: tail,
          mimeType: "audio/wav",
          tailDurationSec: (tail.length - 44) / 32000,
          activeApp: "Notes",
        });
        const elapsedP = Date.now() - tp0;
        const metricsP = sm === "native" ? computeWerCer(fullNativeTruth, resP.text) : null;
        console.log(`▶ [MIXED 21.8s PIPELINED ${pauseChunks.length} CHUNKS] Gemini ${geminiModel} (${sm})`);
        console.log(
          `  Post-Stop Latency: ${elapsedP}ms (Tail STT ${resP.timing?.tailSttMs}ms) | Provider: ${resP.provider}${
            metricsP ? ` | WER: ${metricsP.wer}% · CER: ${metricsP.cer}%` : ""
          }`
        );
        console.log(`  Output : ${resP.text}\n`);
      } catch (err) {
        console.log(`▶ [MIXED 21.8s PIPELINED] Gemini ${geminiModel} (${sm}) ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
