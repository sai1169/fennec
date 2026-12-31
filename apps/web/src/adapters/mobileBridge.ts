import type { AudioLevels, FirebaseWebConfig, GoogleCredentialTokens, PendingAudioChunk, ScriptMode } from "@voicelog/core";

export type MobileMicRoutingMode = "auto_bluetooth_and_room" | "room_all_mics" | "call_speaker";

export interface MobileAudioDeviceStatus {
  activeInputName: string;
  isBluetoothConnected: boolean;
  channelCount: number;
  routingMode: MobileMicRoutingMode;
}

export interface NativeCompletedChunkResult {
  chunkId: string;
  sessionId: string;
  chunkIndex: number;
  channel: "me" | "others" | "mixed";
  startOffsetSec: number;
  endOffsetSec: number;
  mimeType: string;
  segmentsJson: string;
  audioBase64?: string;
  cloudUploaded: boolean;
  createdAt: number;
}

export interface NativeBackgroundConfig {
  geminiApiKey: string;
  meetingGeminiModel: string;
  geminiModel: string;
  groqApiKey: string;
  groqModel: string;
  scriptMode: string;
  customVocabulary: string[];
  keepMeetingAudio: boolean;
  firebase: {
    projectId: string;
    apiKey: string;
    uid: string;
    idToken: string;
    refreshToken: string;
    idTokenFetchedAt: number;
  } | null;
}

export interface PhoneDictation {
  text: string;
  at: number;
  seconds: number;
  provider: "gemini" | "groq";
  scriptMode: ScriptMode;
  polishedByGroq: boolean;
}

interface CapacitorPluginHandle {
  startRecording(opts: {
    sessionId: string;
    chunkDurationSec: number;
    routingMode: MobileMicRoutingMode;
    liveStream?: boolean;
    initialOffsetSec?: number;
    initialChunkIndex?: number;
  }): Promise<MobileAudioDeviceStatus>;
  stopRecording(): Promise<void>;
  ackLiveStream(): Promise<void>;
  syncBackgroundConfig(opts: { configJson: string }): Promise<{ nativeActive: boolean }>;
  registerSessionMeta(opts: {
    sessionId: string;
    title: string;
    mode: string;
    startedAt: number;
    tagsJson: string;
    status: string;
    endedAt: number;
    durationSec: number;
  }): Promise<void>;
  triggerBackgroundSync(opts: { retryNow: boolean }): Promise<{ nativeActive: boolean; pendingCount: number }>;
  listCompletedResults(): Promise<{ results: NativeCompletedChunkResult[] }>;
  ackCompletedResult(opts: { chunkId: string }): Promise<void>;
  getAudioDeviceStatus(): Promise<MobileAudioDeviceStatus>;
  listPendingChunks(): Promise<{ chunks: PendingAudioChunk[] }>;
  readChunkAudioBase64(opts: { chunkId: string }): Promise<{ base64: string }>;
  completeChunk(opts: { chunkId: string; deleteAudio: boolean }): Promise<void>;
  failChunk(opts: { chunkId: string; error: string }): Promise<void>;
  saveDownloadPart(opts: {
    name: string;
    mimeType: string;
    base64: string;
    id?: string;
    last: boolean;
  }): Promise<{ id: string; name: string }>;
  compressAudio(opts: { base64: string }): Promise<{ base64: string }>;
  checkUpdate(): Promise<{ version?: string | null }>;
  voiceTypingStatus(): Promise<{ on: boolean }>;
  turnOnVoiceTyping(): Promise<void>;
  turnOffVoiceTyping(): Promise<void>;
  listDictations(): Promise<{ json: string }>;
  ackDictations(opts: { upTo: number }): Promise<void>;
  installUpdate(): Promise<{ needsPermission: boolean }>;
  consumeBootstrapConfig(): Promise<{ json: string | null }>;
  signInWithGoogleViaBrowser(opts: { firebaseConfigJson: string }): Promise<GoogleCredentialTokens>;
  isRecordingActive(): Promise<{ active: boolean; sessionId: string | null }>;
  checkRecoveredChunks(): Promise<{ recoveredCount: number }>;
  consumePendingGoogleAuth(): Promise<GoogleCredentialTokens>;
  getActiveCallStatus(): Promise<{ active: boolean; appName?: string | null }>;
  setSpeakerphone(opts: { enabled: boolean }): Promise<{ ok: boolean; enabled: boolean }>;
  addListener(
    eventName: string,
    cb: (payload: Record<string, unknown>) => void
  ): Promise<{ remove: () => Promise<void> }>;
}

function getNativePlugin(): CapacitorPluginHandle | null {
  if (typeof window === "undefined") return null;
  const cap = (window as unknown as {
    Capacitor?: { isNativePlatform?: () => boolean; Plugins?: Record<string, unknown> };
  }).Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  const plugin = cap.Plugins?.VoiceLogAudio as CapacitorPluginHandle | undefined;
  return plugin ?? null;
}

/**
 * Bridge to the native Android Kotlin ForegroundService plugin (`VoiceLogAudioPlugin.kt`).
 * Automatically active when running inside the Android Capacitor APK; cleanly inert on Desktop/Web.
 */
export const mobileBridge = {
  isAvailable(): boolean {
    return getNativePlugin() !== null;
  },

  async startRecording(opts: {
    sessionId: string;
    chunkDurationSec: number;
    routingMode: MobileMicRoutingMode;
    liveStream?: boolean;
    initialOffsetSec?: number;
    initialChunkIndex?: number;
  }): Promise<MobileAudioDeviceStatus> {
    const plugin = getNativePlugin();
    if (!plugin) throw new Error("Android native audio plugin not available.");
    return plugin.startRecording({
      ...opts,
      initialOffsetSec: Math.max(0, opts.initialOffsetSec ?? 0),
      initialChunkIndex: Math.max(0, Math.floor(opts.initialChunkIndex ?? 0)),
    });
  },

  async ackLiveStream(): Promise<void> {
    const plugin = getNativePlugin();
    if (!plugin) return;
    await plugin.ackLiveStream().catch(() => {});
  },

  async syncBackgroundConfig(config: NativeBackgroundConfig): Promise<boolean> {
    const plugin = getNativePlugin();
    if (!plugin) return false;
    try {
      const res = await plugin.syncBackgroundConfig({ configJson: JSON.stringify(config) });
      return Boolean(res?.nativeActive);
    } catch {
      return false;
    }
  },

  async registerSessionMeta(meta: {
    sessionId: string;
    title: string;
    mode: string;
    startedAt: number;
    tags: string[];
    status: string;
    endedAt?: number | null;
    durationSec?: number;
  }): Promise<void> {
    const plugin = getNativePlugin();
    if (!plugin) return;
    await plugin
      .registerSessionMeta({
        sessionId: meta.sessionId,
        title: meta.title,
        mode: meta.mode,
        startedAt: meta.startedAt,
        tagsJson: JSON.stringify(meta.tags ?? []),
        status: meta.status,
        endedAt: meta.endedAt ?? 0,
        durationSec: Math.max(0, Math.round(meta.durationSec ?? 0)),
      })
      .catch(() => {});
  },

  /** `retryNow` skips the waiting time of parts that failed earlier. */
  async triggerBackgroundSync(retryNow = false): Promise<{ nativeActive: boolean; pendingCount: number }> {
    const plugin = getNativePlugin();
    if (!plugin) return { nativeActive: false, pendingCount: 0 };
    try {
      return await plugin.triggerBackgroundSync({ retryNow });
    } catch {
      return { nativeActive: false, pendingCount: 0 };
    }
  },

  /** Finished parts stay on the phone until `ackCompletedResult`, so nothing is lost midway. */
  async listCompletedResults(): Promise<NativeCompletedChunkResult[]> {
    const plugin = getNativePlugin();
    if (!plugin) return [];
    try {
      const res = await plugin.listCompletedResults();
      return res?.results ?? [];
    } catch {
      return [];
    }
  },

  async ackCompletedResult(chunkId: string): Promise<void> {
    await getNativePlugin()?.ackCompletedResult({ chunkId });
  },

  async onNativeChunkProcessed(
    cb: (ev: {
      sessionId: string;
      chunkId: string;
      cloudUploaded: boolean;
      remaining: number;
    }) => void
  ): Promise<() => void> {
    const plugin = getNativePlugin();
    if (!plugin) return () => {};
    const handle = await plugin.addListener("nativeChunkProcessed", (p) => {
      cb({
        sessionId: String(p.sessionId ?? ""),
        chunkId: String(p.chunkId ?? ""),
        cloudUploaded: Boolean(p.cloudUploaded),
        remaining: Number(p.remaining ?? 0),
      });
    });
    return () => {
      handle.remove().catch(() => {});
    };
  },

  async getActiveCallStatus(): Promise<{ active: boolean; appName?: string | null }> {
    const plugin = getNativePlugin();
    if (!plugin) return { active: false, appName: null };
    try {
      return await plugin.getActiveCallStatus();
    } catch {
      return { active: false, appName: null };
    }
  },

  async setSpeakerphone(enabled: boolean): Promise<boolean> {
    const plugin = getNativePlugin();
    if (!plugin) return false;
    try {
      const res = await plugin.setSpeakerphone({ enabled });
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  },

  async onCallDetected(
    cb: (ev: { active: boolean; appName?: string | null }) => void
  ): Promise<() => void> {
    const plugin = getNativePlugin();
    if (!plugin) return () => {};
    const handle = await plugin.addListener("callDetected", (p) => {
      cb({
        active: Boolean(p.active),
        appName: typeof p.appName === "string" ? p.appName : null,
      });
    });
    return () => {
      handle.remove().catch(() => {});
    };
  },

  async stopRecording(): Promise<void> {
    const plugin = getNativePlugin();
    if (!plugin) return;
    await plugin.stopRecording();
  },

  async getAudioDeviceStatus(): Promise<MobileAudioDeviceStatus | null> {
    const plugin = getNativePlugin();
    if (!plugin) return null;
    return plugin.getAudioDeviceStatus();
  },

  async listPendingChunks(): Promise<PendingAudioChunk[]> {
    const plugin = getNativePlugin();
    if (!plugin) return [];
    const res = await plugin.listPendingChunks();
    return res.chunks ?? [];
  },

  async readChunkAudioBytes(chunkId: string): Promise<Uint8Array> {
    const plugin = getNativePlugin();
    if (!plugin) throw new Error("Android native audio plugin not available.");
    const { base64 } = await plugin.readChunkAudioBase64({ chunkId });
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  },

  async completeChunk(chunkId: string, deleteAudio: boolean): Promise<void> {
    const plugin = getNativePlugin();
    if (!plugin) return;
    await plugin.completeChunk({ chunkId, deleteAudio });
  },

  async failChunk(chunkId: string, error: string): Promise<void> {
    const plugin = getNativePlugin();
    if (!plugin) return;
    await plugin.failChunk({ chunkId, error });
  },

  async saveDownloadPart(opts: {
    name: string;
    mimeType: string;
    base64: string;
    id?: string;
    last: boolean;
  }): Promise<{ id: string; name: string }> {
    const plugin = getNativePlugin();
    if (!plugin) throw new Error("Android native audio plugin not available.");
    return plugin.saveDownloadPart(opts);
  },

  /** The floating button for voice typing in other apps. Older versions of the phone app lack it. */
  async voiceTypingOn(): Promise<boolean> {
    return Boolean((await getNativePlugin()?.voiceTypingStatus?.())?.on);
  },

  /** Opens the page in the phone's settings where it is turned on. */
  async turnOnVoiceTyping(): Promise<void> {
    await getNativePlugin()?.turnOnVoiceTyping();
  },

  async turnOffVoiceTyping(): Promise<void> {
    await getNativePlugin()?.turnOffVoiceTyping();
  },

  /** What was dictated in other apps and is not saved yet. */
  async listDictations(): Promise<PhoneDictation[]> {
    const json = (await getNativePlugin()?.listDictations?.())?.json;
    return json ? (JSON.parse(json) as PhoneDictation[]) : [];
  },

  async ackDictations(upTo: number): Promise<void> {
    await getNativePlugin()?.ackDictations({ upTo });
  },

  /** Downloads a newer version if there is one. Returns its number once it can be installed. */
  async checkUpdate(): Promise<string | null> {
    return (await getNativePlugin()?.checkUpdate())?.version ?? null;
  },

  async installUpdate(): Promise<{ needsPermission: boolean }> {
    const plugin = getNativePlugin();
    if (!plugin) throw new Error("Android native audio plugin not available.");
    return plugin.installUpdate();
  },

  async compressAudio(base64: string): Promise<string> {
    const plugin = getNativePlugin();
    if (!plugin) throw new Error("Android native audio plugin not available.");
    return (await plugin.compressAudio({ base64 })).base64;
  },

  async consumeBootstrapConfig(): Promise<string | null> {
    const plugin = getNativePlugin();
    if (!plugin) return null;
    try {
      const res = await plugin.consumeBootstrapConfig();
      return res?.json ?? null;
    } catch {
      return null;
    }
  },

  async signInWithGoogleViaBrowser(config: FirebaseWebConfig): Promise<GoogleCredentialTokens> {
    const plugin = getNativePlugin();
    if (!plugin) throw new Error("Android native Google auth plugin not available.");
    return plugin.signInWithGoogleViaBrowser({
      firebaseConfigJson: JSON.stringify(config),
    });
  },

  async isRecordingActive(): Promise<{ active: boolean; sessionId: string | null }> {
    const plugin = getNativePlugin();
    if (!plugin) return { active: false, sessionId: null };
    try {
      return await plugin.isRecordingActive();
    } catch {
      return { active: false, sessionId: null };
    }
  },

  async checkRecoveredChunks(): Promise<number> {
    const plugin = getNativePlugin();
    if (!plugin) return 0;
    try {
      const res = await plugin.checkRecoveredChunks();
      return res?.recoveredCount ?? 0;
    } catch {
      return 0;
    }
  },

  async consumePendingGoogleAuth(): Promise<GoogleCredentialTokens | null> {
    const plugin = getNativePlugin();
    if (!plugin) return null;
    try {
      const res = await plugin.consumePendingGoogleAuth();
      return res?.idToken || res?.accessToken ? res : null;
    } catch {
      return null;
    }
  },

  async onRecordingStopped(cb: (sessionId: string) => void): Promise<() => void> {
    const plugin = getNativePlugin();
    if (!plugin) return () => {};
    const handle = await plugin.addListener("recordingStopped", (p) => {
      if (typeof p.sessionId === "string") cb(p.sessionId);
    });
    return () => {
      handle.remove().catch(() => {});
    };
  },

  /** "busy": the microphone cannot be opened. "muted": Android hands us silence. "": all fine. */
  async onMicProblem(cb: (problem: "" | "busy" | "muted") => void): Promise<() => void> {
    const plugin = getNativePlugin();
    if (!plugin) return () => {};
    const handle = await plugin.addListener("micProblem", (p) => {
      cb(p.problem === "busy" || p.problem === "muted" ? p.problem : "");
    });
    return () => {
      handle.remove().catch(() => {});
    };
  },

  async onGoogleAuthCallback(cb: (tokens: GoogleCredentialTokens) => void): Promise<() => void> {
    const plugin = getNativePlugin();
    if (!plugin) return () => {};
    const handle = await plugin.addListener("googleAuthCallback", (p) => {
      cb(p as unknown as GoogleCredentialTokens);
    });
    return () => {
      handle.remove().catch(() => {});
    };
  },

  async onAudioLevels(cb: (levels: AudioLevels) => void): Promise<() => void> {
    const plugin = getNativePlugin();
    if (!plugin) return () => {};
    const handle = await plugin.addListener("audioLevels", (p) => {
      cb({ me: Number(p.me ?? 0), others: Number(p.others ?? 0) });
    });
    return () => {
      handle.remove().catch(() => {});
    };
  },

  async onChunkReady(cb: () => void): Promise<() => void> {
    const plugin = getNativePlugin();
    if (!plugin) return () => {};
    const handle = await plugin.addListener("chunkReady", () => cb());
    return () => {
      handle.remove().catch(() => {});
    };
  },

  async onLivePcmFrame(
    cb: (frame: {
      speaker: "me" | "others" | "mixed";
      pcm16Base64: string;
      offsetSec: number;
      durationSec: number;
    }) => void
  ): Promise<() => void> {
    const plugin = getNativePlugin();
    if (!plugin) return () => {};
    const handle = await plugin.addListener("livePcmFrame", (p) => {
      if (typeof p.pcm16Base64 === "string") {
        cb({
          speaker: p.speaker === "me" ? "me" : p.speaker === "others" ? "others" : "mixed",
          pcm16Base64: p.pcm16Base64,
          offsetSec: Number(p.offsetSec ?? 0),
          durationSec: Number(p.durationSec ?? 0.2),
        });
      }
    });
    return () => {
      handle.remove().catch(() => {});
    };
  },

  async onDeviceChanged(cb: (status: MobileAudioDeviceStatus) => void): Promise<() => void> {
    const plugin = getNativePlugin();
    if (!plugin) return () => {};
    const handle = await plugin.addListener("audioDeviceChanged", (p) => {
      cb(p as unknown as MobileAudioDeviceStatus);
    });
    return () => {
      handle.remove().catch(() => {});
    };
  },
};
