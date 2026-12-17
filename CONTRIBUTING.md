# Contributing to Fennec

Thank you for your interest in contributing to **Fennec**! Fennec is an open-source (MIT), local-first, `$0/month` multilingual speech AI & meeting intelligence suite.

## Monorepo Overview

- `packages/core` (`@voicelog/core`) — Pure TypeScript ML/ASR routing, multi-key pool management, code-switching prompts, deterministic Romanization, acoustic echo deduplication, BM25 Q&A retrieval, meeting summarization, and storage repositories.
- `apps/web` (`@voicelog/web`) — Unified React 19 + TypeScript + Vite + Tailwind v4 UI shared across Web PWA, macOS, Windows, and Android.
- `apps/desktop/src-tauri` — Tauri v2 Rust + Objective-C (`macos_native.m`) + Swift (`SystemAudioTap.swift`) + Win32/WASAPI (`windows_native.rs`, `windows_wasapi.rs`) native audio, VAD, SQLite offline queue, and global hotkey engine.
- `apps/mobile/android` — Capacitor Android native foreground services (`microphone` + `dataSync`), wake-lock background transcription, and power-off crash recovery.
- `firebase` — Owner-isolated Firestore Security Rules (`firestore.rules`) and Hosting config.

## Local Development

```bash
npm install
npm run typecheck
npm run test            # Vitest suite (packages/core)
npm run dev:web         # Web UI at http://127.0.0.1:1420
npm run dev:desktop     # Tauri desktop app (requires Rust toolchain)
```

For native Rust/macOS DSP & queue tests:
```bash
cd apps/desktop/src-tauri
cargo test -- --test-threads=1
```

## Contribution Guidelines

1. **Zero secrets or personal data:** Never commit API keys (`AIza...`, `AQ....`, `gsk_...`), `.env.local`, personal Firebase configs, emails, or local home paths.
2. **Keep it `$0/month` & local-first:** Core features must work offline with user-provided keys (BYOK) and no mandatory paid backend.
3. **Verify before opening a PR:** Run `npm run typecheck`, `npm run test`, and `npm run build:web` (plus `cargo test` if touching Rust/native code).
4. **Performance hygiene:** Avoid full-screen SVG filters or stacked `backdrop-blur` layers over scrolling containers so macOS WKWebView and Android WebView stay at 60fps.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
