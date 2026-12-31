# How Fennec works

The technical side of Fennec: audio capture, transcription, benchmarks and code layout. To install and use it, see the [setup guide](../SETUP_GUIDE.md).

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

### Voice typing on Android (`apps/mobile/android/.../VoiceTypingService.java`)
- An accessibility service shows a floating button while a keyboard is open, and never on password fields. Recording is native; the text comes from the same dictation code as on the desktop, running in a hidden page (`apps/web/src/dictationEngine.ts`), and is typed through the accessibility input connection.

### 4. Sample-Accurate Audio ↔ Transcript Timeline Bijection (`apps/web/src/adapters/meetingAudioStore.ts`)
- **Exact Encoded Sample Accounting:** Locks every chunk's `endOffsetSec` to `startOffsetSec + (encodedSamples / sampleRate)` rather than wall-clock spans that include VAD-stripped silence, eliminating cumulative playhead drift.
- **Unified Mixed Timeline & Piecewise Mapping:** Decodes `.m4a`, `.webm`, `.ogg`, and `.wav` chunks via Web Audio `decodeAudioData` to measure true sample durations, merges contiguous/overlapping regions (`gap ≤ 1.5 s`, `0.35 s` inter-region pause), mixes `Me` (`0.72`) and `System` (`0.88`) onto a single 1× real-time WAV track, and maintains an exact piecewise bijection (`originalSecToPlaybackSec` ↔ `playbackSecToOriginalSec`, verified to `±0.001 s`).

### 5. Local BM25 Retrieval, Grounded Q&A & Actionable Synthesis (`packages/core/src/ai/`)
- **Client-Side BM25 Ranking (`bm25.ts`):** Indexes and retrieves top-k relevant transcript segments locally across all meetings with zero external vector database, grounding cross-meeting Q&A with clickable timestamped citations.
- **Finished Transcript (`finalTranscript.ts`):** After a meeting ends, the whole recording is sent again in stretches of up to 40 minutes, so the model hears the full conversation, keeps speakers consistent and names them when the talk makes it clear. The answer replaces the live transcript only if it covers the whole recording; the live version can be brought back.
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
├── packages/core/                 # @voicelog/core — ML routing, key pools, dedup, BM25, summaries, Vitest tests
├── apps/web/                      # @voicelog/web — Unified React 19 + TypeScript + Vite + Tailwind v4 UI
│   └── src/components/            # TimelineView, HomeView, DictationPill, CraftMotion (20 UX + 10 transitions)
├── apps/desktop/src-tauri/        # Tauri v2 desktop engine (Rust + Obj-C + Swift + Win32/WASAPI)
├── apps/mobile/android/           # Capacitor Android + native Java ForegroundServices & SQLite background sync
├── firebase/                      # Owner-isolated Firestore Security Rules + Firebase Hosting config
├── scripts/                       # Release, privacy audit, Firebase deploy, benchmark harness
├── docs/                          # This page
├── SETUP_GUIDE.md                 # End-user installation & BYOK setup guide
└── CONTRIBUTING.md                # Contributor guide
```
