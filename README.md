<p align="center">
  <img src="apps/web/public/fennec-logo.png" alt="Fennec Logo" width="84" />
</p>

<h1 align="center">Fennec</h1>

<p align="center">
  <strong>Open-Source Multilingual Speech AI, Dual-Channel Meeting Diarization &amp; Local-First Lifelog Engine</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-C9A461?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Android%20%7C%20Web-181715?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/Languages-Multilingual%20(Tuned%3A%20EN%20%C2%B7%20HI%20%C2%B7%20TE)-E04F33?style=flat-square" alt="Multilingual" />
  <img src="https://img.shields.io/badge/Tests-32%20Vitest%20%2B%2014%20Rust-79B487?style=flat-square" alt="Tests Passing" />
  <a href="https://fennec-beta-sync-1213.web.app/"><img src="https://img.shields.io/badge/Live%20Web%20%26%20Downloads-fennec-C9A461?style=flat-square" alt="Live Website" /></a>
</p>

<p align="center">
  <a href="https://fennec-beta-sync-1213.web.app/">Website &amp; Downloads</a> ·
  <a href="#ml--speech-ai-architecture">ML &amp; Speech Pipeline</a> ·
  <a href="#empirical-benchmarks--engineering-tradeoffs">Benchmarks</a> ·
  <a href="#system-architecture">Architecture</a> ·
  <a href="SETUP_GUIDE.md">User Setup Guide</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

**Fennec** is a `$0/month`, local-first, cross-platform meeting recorder, diarized transcript engine, and low-latency voice typing suite built for **all-day IRL & online meetings** across **macOS, Windows, Android, and Web**.

Unlike cloud-locked recorders, Fennec runs a **pure-Rust / native-Java real-time DSP & VAD frontend**, separates hardware audio channels (`My Microphone` vs. `Internal System Audio`), orchestrates **multilingual code-switching ASR & speaker diarization** (capable of many languages via Gemini & Whisper, and currently tuned and benchmarked specifically for Indian languages like **English, Hindi, and Telugu**) across a resilient multi-key inference pool, and indexes transcripts locally with **BM25 retrieval** for grounded Q&A and actionable meeting summaries—with zero required paid backend.

---

## ML & Speech AI Architecture

Fennec combines classical real-time audio signal processing with modern multimodal speech-language inference and retrieval:

### 1. Real-Time Pure-Rust DSP & Energy-Based VAD (`apps/desktop/src-tauri/src/audio/vad_chunker.rs`)
- **Zero-dependency linear mono resampling (`LinearMonoResampler`):** Converts arbitrary OS hardware rates (44.1 / 48 kHz multi-channel Core Audio or WASAPI streams) to 16 kHz mono PCM (`f32`) in real time (<0.5% CPU, verified via a 1-hour continuous stress test).
- **Pause-Aware Speech Chunking (`VadChunker`):** Evaluates 20 ms frames (`320` samples) against an RMS speech energy threshold (`0.0055`), dropping pure-silence windows completely to preserve free-tier API quota, snapping chunk boundaries cleanly on 500 ms natural pauses, and using a fast 4–6 s warmup cap for early live speaker turns.
- **Speculative Streaming Dictation Chunker (`DictationStreamChunker`):** Emits trimmed 1.5–4.5 s speech segments mid-utterance on 240 ms pauses so earlier clauses finish ASR *before* the user releases the hotkey.
- **Zero-Idle Live WebSocket Gating (`LivePcmEmitter`):** Wraps 200 ms PCM16 frames with a 400 ms pre-roll ring buffer (preventing consonant clipping) and 2.6 s trailing silence (allowing server-side VAD to commit sentences cleanly) while burning **0 TPM** during dead air.

### 2. Multilingual Code-Switching ASR & Speaker Diarization (`packages/core/src/transcription/`)
- **Multilingual by Design, Tuned for Indian Code-Switching:** Because Fennec builds on multimodal Gemini and Whisper models, it can transcribe **many languages out of the box**; right now, its prompt engineering, transliteration pipeline, and empirical benchmarks are specifically tuned for **Indian languages—English, Hindi (Hinglish), and Telugu (Tenglish)**—and can be easily extended to other language pairs in `prompts.ts`.
- **Structured Multi-Speaker Diarization + Word-Level Timestamps (`geminiTranscribe.ts`):** Routes meeting chunks through `gemini-transcribe-1` (`/v1beta/interactions`) to extract speaker-attributed turns (`Speaker 1`, `Speaker 2`, …) and exact per-word start/end timestamps (`WordTiming[]`) for click-any-word audio playback and live word highlighting.
- **Multi-Key, Multi-Model Quota Waterfall (`geminiKeyPool.ts`, `router.ts`):** Maintains per-`(apiKey, model)` health and cooldown buckets across a 6-model fallback chain (`gemini-transcribe-1` → `gemini-3.6-flash` → `gemini-4-hydrogen` → `gemini-3.1-flash-lite` → `gemini-3.5-flash-lite` → `gemini-3.8-flash`) with **503 storm fast-cascading** (skipping a degraded model across remaining keys after 2 failures), **2 parallel API key workers**, and Groq Whisper fallback.
- **Model-Family Thinking Calibration (`gemini.ts`):** Dynamically configures `thinkingConfig` per model generation (omitted on `3.1/3.5-flash-lite` and `-transcribe*`, `thinkingLevel: "LOW"` on `3.6/3.8-flash` to avoid ~60 s default reasoning latency, `thinkingBudget: 0` on `2.5-*`).
- **Zero-Indic-Leak Transliteration Guard (`transliterate.ts`):** Detects Devanagari (`\u0900–\u097F`) and Telugu (`\u0C00–\u0C7F`) Unicode characters on every turn, transliterating via low-latency LLM with a **deterministic offline phonetic Romanizer** (`deterministicRomanizeIndic`) so Romanized Hinglish/Tenglish never leaks native script even if fallback models fail.

### 3. Hardware Channel Separation & Acoustic Echo Bleed Rejection (`packages/core/src/transcription/dedup.ts`)
- **Deterministic Speaker Grounding:** On macOS and Windows, Fennec captures two independent hardware streams—**Your Microphone** (`"me"`, always labeled **`Me`**, skipping diarization overhead) and **Internal System Audio** (`"others"`, via native macOS 14.2+ Core Audio Process Tap or Windows WASAPI loopback, diarized into **`Speaker 1..N`**).
- **Cross-Channel Acoustic Echo Filter (`isAcousticEchoBleed`):** Laptop speakers frequently bleed remote participants back into the user's microphone. Fennec filters mic turns whose normalized tokens overlap concurrent system-audio turns within a `±6 s` window (including tight 2-word echoes like `"Sounds good"`), while preserving genuine overlapping user backchannels (`"Haan bilkul"`) and later confirmations.

### 4. Sample-Accurate Audio ↔ Transcript Timeline Bijection (`apps/web/src/adapters/meetingAudioStore.ts`)
- **Exact Encoded Sample Accounting:** Locks every chunk's `endOffsetSec` to `startOffsetSec + (encodedSamples / sampleRate)` rather than wall-clock spans that include VAD-stripped silence, eliminating cumulative playhead drift.
- **Unified Mixed Timeline & Piecewise Mapping:** Decodes `.m4a`, `.webm`, `.ogg`, and `.wav` chunks via Web Audio `decodeAudioData` to measure true sample durations, merges contiguous/overlapping regions (`gap ≤ 1.5 s`, `0.35 s` inter-region pause), mixes `Me` (`0.72`) and `System` (`0.88`) onto a single 1× real-time WAV track, and maintains an exact piecewise bijection (`originalSecToPlaybackSec` ↔ `playbackSecToOriginalSec`, verified to `±0.001 s`).

### 5. Local BM25 Retrieval, Grounded Q&A & Actionable Synthesis (`packages/core/src/ai/`)
- **Client-Side BM25 Ranking (`bm25.ts`):** Indexes and retrieves top-k relevant transcript segments locally across all meetings with zero external vector database, grounding cross-meeting Q&A with clickable timestamped citations.
- **Two-Tier Meeting Summarization (`summaries.ts`):** Runs a compact low-token Quick Summary by default on Stop, with on-demand Deep Notes (chapters, speakers, decisions, action items) and meeting-scoped follow-up actions (e.g., drafting emails grounded in both the transcript and the user's personal `My thoughts` notes).
- **Single-Pass Self-Correcting Dictation (`pipelinedDictation.ts`):** Injects active destination-app writing style (`NSWorkspace` / Win32), custom dictionary/snippets, filler removal, and mid-sentence self-correction (`"Set up a meeting at 10pm… no, 9am"` → `"Set up a meeting at 9am"`) directly into pass #1—eliminating redundant second-pass LLM latency.

---

## System Architecture

```mermaid
flowchart TB
    subgraph Capture["Native Hardware Audio Capture (Zero Virtual Drivers)"]
        MAC["macOS Tauri v2<br/>cpal Mic + CoreAudio Process Tap<br/>NSPanel + CGEventTap + CoreGraphics Cmd+V"]
        WIN["Windows Tauri v2<br/>cpal Mic + WASAPI Loopback<br/>WH_KEYBOARD_LL + System Tray"]
        AND["Android Capacitor + Java<br/>ForegroundService (mic + dataSync)<br/>PARTIAL_WAKE_LOCK + BOOT/SHUTDOWN Recovery"]
        WEB["Web PWA<br/>MediaRecorder + Web Audio PCM"]
    end

    subgraph DSP["Local Signal Processing & Crash-Safe Queue"]
        VAD["Pure-Rust / Java VAD & Resampler<br/>16 kHz Mono · RMS Gate · Pause Snap"]
        Q["Offline Disk Queue<br/>SQLite (Desktop/Android) · IndexedDB (Web)"]
    end

    subgraph AI["@voicelog/core — ML & Inference Orchestrator"]
        POOL["Per-(Key, Model) Cooldown Pool<br/>2 Parallel Workers · 6-Model Waterfall"]
        ASR["Diarized ASR & Word Timings<br/>gemini-transcribe-1 · Live WS · Groq Fallback"]
        GUARD["Echo Bleed Filter + Zero-Indic Romanizer<br/>BM25 Local Retrieval · Summary / Actions"]
    end

    subgraph UI["Unified React 19 + Vite UI (60fps GPU-Composited)"]
        MIX["Decoded Unified WAV Mixer<br/>Piecewise Timeline Bijection (±1 ms)"]
        VIEW["Meeting Sheet · Wall-Clock Sync · Quick Voice Typing"]
        SYNC["Local-First Repo + Optional $0 Firebase Spark Sync"]
    end

    MAC & WIN & AND & WEB --> VAD --> Q --> POOL --> ASR --> GUARD --> VIEW
    Q --> MIX --> VIEW
    VIEW <--> SYNC
```

---

## Empirical Benchmarks & Engineering Tradeoffs

| Area | Finding from Real Benchmarks | Design Decision Shipped |
|---|---|---|
| **Multilingual Diarization (EN+HI+TE)** | Groq Whisper dropped ~60–80% of Telugu/mixed turns in multi-speaker clips; `gemini-transcribe-1` and `gemini-3.6-flash` captured multi-speaker turns cleanly with Romanization. | Route meetings through the 6-model Gemini waterfall (`gemini-transcribe-1` primary), keeping Groq strictly for fast dictation & emergency fallback. |
| **Dictation Latency (Gemini Keys)** | Running pass #1 audio STT + pass #2 Gemini text cleanup sequentially took ~3.5–7.0 s. | Fold active-app tone, self-correction & Romanization into pass #1 (`gemini-3.1-flash-lite`, zero thinking) and skip pass #2 on single-chunk dictation (~2× faster). |
| **Native macOS Paste & Focus** | `enigo` `Key::Unicode('v')` posts macOS virtual keycode `0` (`A`) instead of `9` (`V`); strict `AXTextField` checks reject Chromium/Electron `AXWebArea`. | Native CoreGraphics `CGEventCreateKeyboardEvent(..., 9, ...)` (`kVK_ANSI_V`) + forgiving Electron/Chrome focus check + honest `AXIsProcessTrusted` 1-click prompt. |
| **macOS WKWebView 60fps Perf** | Full-screen SVG `feTurbulence` grain + 25+ `backdrop-blur` layers + 10 Hz root React `setLevels` dropped scroll/hover to ~15–25 fps. | Zero `backdrop-blur`/SVG grain, mutable ref `audioLevelsBus`, LRU audio cache, and `React.memo` bubbles updating only the single active bubble. |
| **Continuous 1-Hour DSP Stress** | Pure-Rust `VadChunker` processes 1 hour of 16 kHz audio (`57.6M` samples) with silence skipping in automated Rust tests. | Verified in `cargo test` (`one_hour_continuous_meeting_stress_test_cpu_and_silence_skip`). |
| **Free-Tier Regional STT Limits** | Evaluated third-party free tiers (e.g., 100k hard caps, US/EU geo-locks). | Standardized on BYOK multi-key Gemini + optional Groq + optional user-owned Firebase Spark (`$0/month`). |

---

## Monorepo Structure

```text
.
├── packages/core/                 # @voicelog/core — ML routing, key pools, dedup, BM25, summaries, Vitest (32 tests)
├── apps/web/                      # @voicelog/web — Unified React 19 + TypeScript + Vite + Tailwind v4 UI
│   └── src/components/            # TimelineView, HomeView, DictationPill, CraftMotion (20 UX + 10 transitions)
├── apps/desktop/src-tauri/        # Tauri v2 desktop engine (Rust + Obj-C + Swift + Win32/WASAPI, 14 Rust tests)
├── apps/mobile/android/           # Capacitor Android + native Java ForegroundServices & SQLite background sync
├── firebase/                      # Owner-isolated Firestore Security Rules + Firebase Hosting config
├── scripts/                       # Multilingual benchmark harness (scripts/bench-trilingual.ts)
├── SETUP_GUIDE.md                 # End-user installation & BYOK setup guide
└── CONTRIBUTING.md                # Contributor guide
```

---

## Quick Start

### Prerequisites
- **Node.js 20+** & `npm`
- **Rust + Cargo** (for desktop builds)
- **Java JDK 17+ & Android SDK** (for Android APK builds)
- A free [Google AI Studio (Gemini) API key](https://aistudio.google.com/apikey) *(optional: free [Groq API key](https://console.groq.com/keys) for sub-second English dictation)*

### 1. Install & Verify
```bash
npm install
npm run typecheck
npm run test          # Runs 32 Vitest tests in packages/core
```

### 2. Run Web App Locally
```bash
npm run dev:web
```
Open `http://127.0.0.1:1420` and follow the guided onboarding wizard to paste your free Gemini key (or run 100% locally).

### 3. Run Desktop App (macOS / Windows)
```bash
npm run dev:desktop
```
Run native Rust DSP, chunker, and offline-queue tests:
```bash
cd apps/desktop/src-tauri
cargo test -- --test-threads=1
```

### 4. Build Android APK
```bash
npm run build:web
cd apps/mobile
npx cap sync android
cd android && ./gradlew assembleDebug
```

---

## Privacy & Security

- **Local-First & BYOK:** All API keys stay strictly in local device storage; zero proxy servers, zero telemetry, zero shared databases.
- **Optional Cloud Sync:** Users who want cross-device sync connect their own free Firebase Spark project with strict owner-isolated `firestore.rules` (`request.auth.uid == userId`).
- **Zero-Secrets Hygiene:** No API keys, credentials, personal emails, or user paths are ever committed to source or bundled into release artifacts.

---

## Author & License

Built by **Ramakanth** — [LinkedIn](https://www.linkedin.com/in/ramakanthk/) · [Live App & Downloads](https://fennec-beta-sync-1213.web.app/)

Released under the [MIT License](LICENSE). Contributions, issues, and benchmarks are welcome!
