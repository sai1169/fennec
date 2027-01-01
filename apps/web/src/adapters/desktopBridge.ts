import { isDictationOn } from "./dictationSwitch";
import type { AudioLevels, FirebaseWebConfig, GoogleCredentialTokens, PendingAudioChunk, SpeakerChannel } from "@voicelog/core";
import { isTauriDesktop } from "./platform";

export interface DesktopPermissionsStatus {
  microphone: string;
  systemAudio: string;
  accessibility: string;
  platform: "macos" | "windows" | "linux";
}

export interface DesktopChunkEvent {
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
}

export interface LivePcmFrameEvent {
  speaker: SpeakerChannel;
  pcm16Base64: string;
  offsetSec: number;
  durationSec: number;
}

export interface DesktopDictationAudioEvent {
  /** The complete recording, used only if live transcription did not work. */
  base64Wav: string;
  mimeType: string;
  durationSec: number;
  activeApp?: string | null;
  heardSpeech: boolean;
}

export interface DesktopMeetingDetectedEvent {
  appName: string;
  source: string;
  detectedAt: number;
}

export interface DesktopMeetingEndedEvent {
  appName: string;
  endedAt: number;
}

export interface OrbRecordingStateEvent {
  isRecording: boolean;
  elapsedSec: number;
}

export interface InjectDictationResult {
  inserted: boolean;
  noTextbox: boolean;
  needsAccessibility?: boolean;
  injectMs: number;
}

export interface ShortcutRegistrationStatus {
  registered: boolean;
  activeDictationShortcut: string;
  engine: "native_tap" | "global_shortcut" | "failed";
  needsAccessibility: boolean;
  warning?: string | null;
}

export type DictationPillState =
  | "idle"
  | "listening"
  | "transcribing"
  | "done"
  | "no_textbox"
  | "needs_accessibility"
  | "error";

export type DictationHotkeyAction = "start_hold" | "lock_hands_free" | "stop" | "cancel";

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

async function tauriListen<T>(
  event: string,
  handler: (payload: T) => void
): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  const unlisten = await listen<T>(event, (ev) => handler(ev.payload));
  return unlisten;
}

export const desktopBridge = {
  isAvailable(): boolean {
    return isTauriDesktop();
  },

  async startRecording(opts: {
    sessionId: string;
    captureSystemAudio: boolean;
    chunkDurationSec: number;
    /** The live words are the transcript. */
    liveStream?: boolean;
    /** Live words are only shown while the normal recording goes on. */
    livePreview?: boolean;
    initialOffsetSec?: number;
    initialChunkIndex?: number;
  }): Promise<void> {
    await tauriInvoke("start_recording", {
      sessionId: opts.sessionId,
      captureSystemAudio: opts.captureSystemAudio,
      chunkDurationSec: opts.chunkDurationSec,
      liveStream: Boolean(opts.liveStream),
      livePreview: Boolean(opts.livePreview),
      initialOffsetSec: Math.max(0, opts.initialOffsetSec ?? 0),
      initialChunkIndex: Math.max(0, Math.floor(opts.initialChunkIndex ?? 0)),
    });
  },

  async stopRecording(): Promise<void> {
    await tauriInvoke("stop_recording");
  },

  /** Downloads a newer version if there is one. Returns its number once it can be installed. */
  async checkUpdate(): Promise<string | null> {
    return tauriInvoke<string | null>("check_update");
  },

  /** Replaces the app and restarts it. */
  async installUpdate(): Promise<void> {
    await tauriInvoke("install_update");
  },

  async idleSeconds(): Promise<number> {
    return tauriInvoke<number>("idle_seconds");
  },

  async startDictation(handsFree: boolean): Promise<void> {
    await tauriInvoke("start_dictation", { handsFree });
  },

  async cancelDictation(): Promise<void> {
    await tauriInvoke("cancel_dictation");
  },

  async setHotkeyCapturePaused(paused: boolean): Promise<void> {
    await tauriInvoke("set_hotkey_capture_paused", { paused });
  },

  async updateDictationPill(state: DictationPillState, message?: string): Promise<void> {
    await tauriInvoke("update_dictation_pill", { state, message: message ?? null });
  },

  async stopDictation(): Promise<DesktopDictationAudioEvent | null> {
    return tauriInvoke<DesktopDictationAudioEvent | null>("stop_dictation");
  },

  async injectDictatedText(text: string): Promise<InjectDictationResult> {
    return tauriInvoke<InjectDictationResult>("inject_dictated_text", { text });
  },

  async requestAccessibilityPermission(): Promise<boolean> {
    return tauriInvoke<boolean>("request_accessibility_permission");
  },

  async readClipboardText(): Promise<string> {
    return tauriInvoke<string>("read_clipboard_text");
  },

  async writeClipboardText(text: string): Promise<void> {
    await tauriInvoke("write_clipboard_text", { text });
  },

  async setCornerOrbLayout(
    width: number,
    height: number,
    anchorRightCenter = false
  ): Promise<void> {
    await tauriInvoke("set_corner_orb_layout", { width, height, anchorRightCenter });
  },

  async hideCornerOrb(): Promise<void> {
    await tauriInvoke("hide_corner_orb_cmd");
  },

  async openMainWindow(): Promise<void> {
    await tauriInvoke("open_main_window");
  },

  async requestStartMeeting(appName?: string): Promise<void> {
    await tauriInvoke("request_start_meeting", { appName: appName ?? null });
  },

  async requestToggleDictation(): Promise<void> {
    await tauriInvoke("request_toggle_dictation");
  },

  async requestCancelDictation(): Promise<void> {
    await tauriInvoke("request_cancel_dictation");
  },

  async requestStopRecording(): Promise<void> {
    await tauriInvoke("request_stop_recording");
  },

  async syncOrbRecordingState(isRecording: boolean, elapsedSec: number): Promise<void> {
    await tauriInvoke("sync_orb_recording_state", { isRecording, elapsedSec });
  },

  async listPendingChunks(): Promise<PendingAudioChunk[]> {
    return tauriInvoke<PendingAudioChunk[]>("list_pending_chunks");
  },

  async readChunkAudioBytes(chunkId: string): Promise<Uint8Array> {
    const base64 = await tauriInvoke<string>("read_chunk_audio_base64", { chunkId });
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  },

  /** With `keepAudio`, the compact file moves to this meeting's permanent folder instead. */
  async completeChunk(chunkId: string, deleteAudio: boolean, keepAudio = false): Promise<void> {
    await tauriInvoke("complete_chunk", { chunkId, deleteAudio, keepAudio });
  },

  async saveDownloadPart(name: string, bytes: Uint8Array, path?: string): Promise<string> {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<string>("save_download_part", bytes, {
      headers: { "x-name": encodeURIComponent(name), ...(path ? { "x-path": encodeURIComponent(path) } : {}) },
    });
  },

  async compressDownload(path: string): Promise<string> {
    return tauriInvoke<string>("compress_download", { path });
  },

  /** Returns the .wav as .m4a, or nothing if this computer cannot compress it. */
  async compressAudio(wav: Uint8Array): Promise<Uint8Array> {
    const { invoke } = await import("@tauri-apps/api/core");
    return new Uint8Array(await invoke<ArrayBuffer>("compress_audio", wav));
  },

  async keepMeetingAudioFile(sessionId: string, name: string, bytes: Uint8Array): Promise<void> {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("keep_meeting_audio_file", bytes, {
      headers: { "x-session": encodeURIComponent(sessionId), "x-name": encodeURIComponent(name) },
    });
  },

  async deleteMeetingAudioFiles(sessionId: string): Promise<void> {
    await tauriInvoke("delete_meeting_audio_files", { sessionId });
  },

  async revealInFolder(target: { path?: string; sessionId?: string }): Promise<void> {
    await tauriInvoke("reveal_in_folder", { path: target.path ?? null, sessionId: target.sessionId ?? null });
  },

  async failChunk(chunkId: string, error: string): Promise<void> {
    await tauriInvoke("fail_chunk", { chunkId, error });
  },

  async appendMarkdownLine(dir: string, dateStr: string, line: string): Promise<void> {
    await tauriInvoke("append_markdown_line", { dir, dateStr, line });
  },

  async checkPermissions(): Promise<DesktopPermissionsStatus> {
    return tauriInvoke<DesktopPermissionsStatus>("check_permissions");
  },

  async isRecordingActive(): Promise<boolean> {
    try {
      return await tauriInvoke<boolean>("is_recording_active");
    } catch {
      return false;
    }
  },

  async consumeBootstrapConfig(): Promise<string | null> {
    try {
      return await tauriInvoke<string | null>("consume_bootstrap_config");
    } catch {
      return null;
    }
  },

  async startGoogleAuthLoopback(config: FirebaseWebConfig): Promise<GoogleCredentialTokens> {
    const raw = await tauriInvoke<string>("start_google_auth_loopback", {
      firebaseConfigJson: JSON.stringify(config),
    });
    return JSON.parse(raw) as GoogleCredentialTokens;
  },

  async updateShortcuts(
    recordShortcut: string,
    dictationShortcut: string
  ): Promise<ShortcutRegistrationStatus> {
    return tauriInvoke<ShortcutRegistrationStatus>("update_shortcuts", {
      recordShortcut,
      // Without a key, nothing can start voice typing
      dictationShortcut: isDictationOn() ? dictationShortcut : "",
    });
  },

  async setTrayTooltip(text: string): Promise<void> {
    await tauriInvoke("set_tray_tooltip", { text });
  },

  onAudioLevels(cb: (levels: AudioLevels) => void): Promise<() => void> {
    return tauriListen<AudioLevels>("audio-levels", cb);
  },

  onChunkReady(cb: (chunk: DesktopChunkEvent) => void): Promise<() => void> {
    return tauriListen<DesktopChunkEvent>("chunk-ready", cb);
  },

  onLivePcmFrame(cb: (frame: LivePcmFrameEvent) => void): Promise<() => void> {
    return tauriListen<LivePcmFrameEvent>("live-pcm-frame", cb);
  },

  onToggleRecordingRequested(cb: () => void): Promise<() => void> {
    return tauriListen<void>("toggle-recording-requested", cb);
  },

  onStartMeetingRequested(cb: (appName: string | null) => void): Promise<() => void> {
    return tauriListen<string | null>("start-meeting-requested", cb);
  },

  onMeetingDetected(cb: (ev: DesktopMeetingDetectedEvent) => void): Promise<() => void> {
    return tauriListen<DesktopMeetingDetectedEvent>("meeting-detected", cb);
  },

  onMeetingEnded(cb: (ev: DesktopMeetingEndedEvent) => void): Promise<() => void> {
    return tauriListen<DesktopMeetingEndedEvent>("meeting-ended", cb);
  },

  onOrbRecordingState(cb: (ev: OrbRecordingStateEvent) => void): Promise<() => void> {
    return tauriListen<OrbRecordingStateEvent>("orb-recording-state", cb);
  },

  onToggleDictationRequested(cb: () => void): Promise<() => void> {
    return tauriListen<void>("toggle-dictation-requested", cb);
  },

  onCancelDictationRequested(cb: () => void): Promise<() => void> {
    return tauriListen<void>("cancel-dictation-requested", cb);
  },

  onDictationHotkeyAction(cb: (action: DictationHotkeyAction) => void): Promise<() => void> {
    return tauriListen<DictationHotkeyAction>("dictation-hotkey-action", cb);
  },

  onOpenSettingsRequested(cb: () => void): Promise<() => void> {
    return tauriListen<void>("open-settings-requested", cb);
  },

  /** 100 ms of sound at a time while dictating, as 16 kHz 16-bit audio. */
  onDictationPcm(cb: (pcm16Base64: string) => void): Promise<() => void> {
    return tauriListen<{ pcm16Base64: string }>("dictation-pcm", (ev) => cb(ev.pcm16Base64));
  },

  /** Shows the words being spoken on the voice bar. */
  async setDictationPreview(text: string): Promise<void> {
    await tauriInvoke("set_dictation_preview", { text });
  },

  async showDictationMessage(text: string): Promise<void> {
    await tauriInvoke("show_dictation_message", { text });
  },

  onDictationStatusChanged(
    cb: (status: { state: DictationPillState; message?: string }) => void
  ): Promise<() => void> {
    return tauriListen("dictation-status", cb);
  },
};
