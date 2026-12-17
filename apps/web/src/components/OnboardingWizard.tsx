import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Cloud,
  ExternalLink,
  KeyRound,
  Mic,
  Radio,
  Shield,
  Sparkles,
  Square,
} from "lucide-react";
import {
  extractGeminiApiKeys,
  parseFirebaseConfigInput,
  PipelinedDictationSession,
  testGeminiConnection,
  testGroqConnection,
  TranscriptionRouter,
  type FirebaseWebConfig,
  type LocalProviderKeys,
  type UserPreferences,
} from "@voicelog/core";
import { desktopBridge, type DesktopPermissionsStatus } from "../adapters/desktopBridge";
import { WebDictationRecorder } from "../adapters/webRecorder";
import { formatShortcutLabel } from "../utils/shortcuts";

export const ONBOARDING_DONE_KEY = "fennec_onboarding_done_v1";

export function isOnboardingCompleted(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_DONE_KEY) === "1";
  } catch {
    return false;
  }
}

export function markOnboardingCompleted(): void {
  try {
    localStorage.setItem(ONBOARDING_DONE_KEY, "1");
  } catch {
    // ignore storage errors
  }
}

export function resetOnboardingCompleted(): void {
  try {
    localStorage.removeItem(ONBOARDING_DONE_KEY);
  } catch {
    // ignore
  }
}

interface OnboardingWizardProps {
  isDesktop: boolean;
  isMobileNative: boolean;
  keys: LocalProviderKeys;
  preferences: UserPreferences;
  firebaseConfig: FirebaseWebConfig | null;
  firebaseUserEmail: string | null;
  onSaveKeys: (next: LocalProviderKeys) => void;
  onConnectFirebase: (config: FirebaseWebConfig) => Promise<void>;
  onGoogleSignIn: () => Promise<void>;
  onEmailAuth: (email: string, password: string, mode: "signin" | "signup") => Promise<void>;
  onComplete: () => void;
}

type WizardStep = 0 | 1 | 2 | 3 | 4;

const STEP_LABELS = ["Welcome", "API Key", "Sync", "Mic", "Voice Test"];

const TEST_PHRASE = "Set up a meeting at 10am... actually make it 9am.";

export function OnboardingWizard({
  isDesktop,
  isMobileNative,
  keys,
  preferences,
  firebaseConfig,
  firebaseUserEmail,
  onSaveKeys,
  onConnectFirebase,
  onGoogleSignIn,
  onEmailAuth,
  onComplete,
}: OnboardingWizardProps) {
  const [step, setStep] = useState<WizardStep>(0);

  // Step 1: Single free API key setup (gated!)
  const [apiKeyInput, setApiKeyInput] = useState(() => {
    const firstGem = extractGeminiApiKeys(keys.geminiApiKey)[0];
    return firstGem || keys.groqApiKey || "";
  });
  const [verifyingKey, setVerifyingKey] = useState(false);
  const [keyStatus, setKeyStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [keyVerified, setKeyVerified] = useState(
    () => Boolean(extractGeminiApiKeys(keys.geminiApiKey).length > 0 || keys.groqApiKey.trim())
  );

  // Step 2: Optional Firebase & Google Sign-In
  const [showFbSetup, setShowFbSetup] = useState(false);
  const [fbJson, setFbJson] = useState(
    firebaseConfig ? JSON.stringify(firebaseConfig, null, 2) : ""
  );
  const [fbEmail, setFbEmail] = useState("");
  const [fbPassword, setFbPassword] = useState("");
  const [fbBusy, setFbBusy] = useState(false);
  const [fbNote, setFbNote] = useState<string | null>(null);

  // Step 3: Mic & Permissions check
  const [micReady, setMicReady] = useState(false);
  const [micCheckMsg, setMicCheckMsg] = useState<string | null>(null);
  const [desktopPerms, setDesktopPerms] = useState<DesktopPermissionsStatus | null>(null);

  // Step 4: Live Voice Test (gated until spoken output appears, with graceful no-mic fallback)
  const [testingVoice, setTestingVoice] = useState(false);
  const [processingVoice, setProcessingVoice] = useState(false);
  const [voiceOutput, setVoiceOutput] = useState<string | null>(null);
  const [voiceTimingMs, setVoiceTimingMs] = useState<number | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const webRecRef = useRef<WebDictationRecorder | null>(null);

  useEffect(() => {
    if (step === 3 && isDesktop) {
      desktopBridge
        .checkPermissions()
        .then((p) => {
          setDesktopPerms(p);
          if (p.microphone === "granted") setMicReady(true);
        })
        .catch(() => {});
    }
  }, [step, isDesktop]);

  const handleSmartPaste = async () => {
    setKeyStatus(null);
    try {
      const raw = (
        isDesktop ? await desktopBridge.readClipboardText() : await navigator.clipboard.readText()
      ).trim();
      if (!raw) {
        setKeyStatus({ ok: false, message: "Clipboard is empty — copy your free API key first." });
        return;
      }
      setApiKeyInput(raw);
    } catch {
      setKeyStatus({ ok: false, message: "Paste your key directly into the box below." });
    }
  };

  const handleVerifyKey = async () => {
    const raw = apiKeyInput.trim();
    if (!raw) {
      setKeyStatus({ ok: false, message: "Paste 1 free Google Gemini (AIza… / AQ.…) or Groq (gsk_…) key." });
      return;
    }

    setVerifyingKey(true);
    setKeyStatus(null);
    try {
      const geminiExtracted = extractGeminiApiKeys(raw);
      const isGroq = raw.includes("gsk_") && geminiExtracted.length === 0;

      if (isGroq) {
        const cleanGroq = raw.match(/gsk_[A-Za-z0-9_-]{20,}/)?.[0] ?? raw;
        const res = await testGroqConnection({ apiKey: cleanGroq });
        if (!res.ok) {
          setKeyStatus({ ok: false, message: res.message });
          setKeyVerified(false);
          return;
        }
        onSaveKeys({ ...keys, groqApiKey: cleanGroq });
        setKeyVerified(true);
        setKeyStatus({ ok: true, message: `Groq key verified! ${res.message}` });
      } else {
        const singleOrPool = geminiExtracted.length > 0 ? geminiExtracted.join("\n") : raw;
        const res = await testGeminiConnection({
          apiKey: singleOrPool,
          model: keys.meetingGeminiModel || "gemini-3.5-flash-lite",
        });
        if (!res.ok) {
          setKeyStatus({ ok: false, message: res.message });
          setKeyVerified(false);
          return;
        }
        const merged = Array.from(
          new Set([...extractGeminiApiKeys(keys.geminiApiKey), ...extractGeminiApiKeys(singleOrPool)])
        ).join("\n");
        onSaveKeys({ ...keys, geminiApiKey: merged || singleOrPool });
        setKeyVerified(true);
        setKeyStatus({ ok: true, message: res.message });
      }
    } catch (err) {
      setKeyStatus({ ok: false, message: err instanceof Error ? err.message : String(err) });
      setKeyVerified(false);
    } finally {
      setVerifyingKey(false);
    }
  };

  const handleConnectFirebaseJson = async () => {
    setFbNote(null);
    setFbBusy(true);
    try {
      const parsed = parseFirebaseConfigInput(fbJson);
      await onConnectFirebase(parsed);
      setFbNote("Firebase connected! Sign in with Google or Email below.");
    } catch (err) {
      setFbNote(`Invalid config: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setFbBusy(false);
    }
  };

  const handleCheckMic = async () => {
    setMicCheckMsg(null);
    if (isDesktop) {
      try {
        const p = await desktopBridge.checkPermissions();
        setDesktopPerms(p);
        setMicReady(true);
        setMicCheckMsg("Desktop microphone ready.");
      } catch {
        setMicReady(true);
      }
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      setMicReady(true);
      setMicCheckMsg("Microphone access granted.");
    } catch (err) {
      setMicCheckMsg(
        `Microphone permission needed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const handleToggleVoiceTest = useCallback(async () => {
    setVoiceError(null);
    if (!testingVoice) {
      try {
        if (isDesktop) {
          await desktopBridge.startDictation();
        } else {
          const rec = new WebDictationRecorder();
          await rec.start();
          webRecRef.current = rec;
        }
        setTestingVoice(true);
      } catch (err) {
        setVoiceError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    setTestingVoice(false);
    setProcessingVoice(true);
    const t0 = Date.now();
    try {
      let audioBytes: Uint8Array | null = null;
      let mimeType = "audio/wav";
      let durSec = 3;

      if (isDesktop) {
        const captured = await desktopBridge.stopDictation();
        if (captured?.base64Wav) {
          const bin = atob(captured.base64Wav);
          audioBytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) audioBytes[i] = bin.charCodeAt(i);
          mimeType = captured.mimeType;
          durSec = captured.durationSec || 3;
        }
        desktopBridge.updateDictationPill("idle").catch(() => {});
      } else {
        const captured = await webRecRef.current?.stop();
        webRecRef.current = null;
        if (captured) {
          audioBytes = captured.audioBytes;
          mimeType = captured.mimeType;
        }
      }

      if (!audioBytes || audioBytes.length < 400) {
        setVoiceError("Audio was too short — tap Speak, read the sentence aloud, then tap Stop.");
        return;
      }

      const router = new TranscriptionRouter({ keys, preferences });
      const pipe = new PipelinedDictationSession(router, preferences.scriptMode);
      const res = await pipe.finalize({
        tailAudioBytes: audioBytes,
        mimeType,
        tailDurationSec: durSec,
      });

      if (res.isSilence || !res.text.trim()) {
        setVoiceError("Couldn't hear speech — try speaking a bit louder and tap Stop.");
        return;
      }

      setVoiceOutput(res.text.trim());
      setVoiceTimingMs(Date.now() - t0);
    } catch (err) {
      setVoiceError(err instanceof Error ? err.message : String(err));
    } finally {
      setProcessingVoice(false);
    }
  }, [testingVoice, isDesktop, keys, preferences]);

  const finishWizard = () => {
    markOnboardingCompleted();
    onComplete();
  };

  return (
    <div className="relative flex min-h-[100dvh] w-screen flex-col items-center justify-center overflow-y-auto bg-[#0B0A09] px-4 py-8 text-[var(--ink-primary)]">
      {/* Subtle Fennec Logo Underlay */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-0 flex items-center justify-center overflow-hidden"
      >
        <img
          src="/fennec-logo.png"
          alt=""
          className="h-[72vh] w-[72vh] max-w-none object-contain opacity-[0.045] select-none"
        />
      </div>

      {/* Main Wizard Card */}
      <div className="animate-dialog-in relative z-10 w-full max-w-[580px] overflow-hidden rounded-2xl border border-[var(--hairline-strong)] bg-[#131210] shadow-[inset_0_1px_0_rgba(255,250,240,0.08),0_32px_80px_rgba(0,0,0,0.85)]">
        {/* Progress Stepper Header */}
        <div className="flex items-center justify-between border-b border-[var(--hairline)] px-6 py-4">
          <div className="flex items-center gap-2">
            <img src="/fennec-logo.png" alt="Fennec" className="h-5 w-5 object-contain" />
            <span className="font-mono-tech text-[11px] font-medium tracking-[0.1em] text-[var(--ink-primary)]">
              FENNEC SETUP
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {STEP_LABELS.map((label, idx) => {
              const done = idx < step;
              const active = idx === step;
              return (
                <div
                  key={label}
                  className="flex items-center gap-1"
                  title={`Step ${idx + 1}: ${label}`}
                >
                  <span
                    className={`h-1.5 rounded-full transition-all ${
                      active
                        ? "w-6 bg-[var(--accent-brass)]"
                        : done
                          ? "w-2.5 bg-[#79B487]"
                          : "w-2 bg-white/15"
                    }`}
                  />
                </div>
              );
            })}
            <span className="ml-2 font-mono-tech text-[10px] text-[var(--ink-muted)]">
              {step + 1} / {STEP_LABELS.length}
            </span>
          </div>
        </div>

        {/* Step Body */}
        <div key={step} className="animate-view-enter p-6 sm:p-8">
          {/* STEP 0: WELCOME */}
          {step === 0 && (
            <div className="text-center">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl border border-[var(--hairline-strong)] bg-[#0D0C0B]">
                <img src="/fennec-logo.png" alt="Fennec" className="h-10 w-10 object-contain" />
              </div>
              <h1 className="mt-5 font-editorial text-[32px] font-normal leading-tight tracking-[-0.02em] text-[var(--ink-primary)]">
                Welcome to Fennec.
              </h1>
              <p className="mx-auto mt-2.5 max-w-[430px] text-[14px] leading-relaxed text-[var(--ink-secondary)]">
                Record all-day meetings and real-life conversations with automatic speaker
                detection and briefs — plus fast voice dictation on the side.
              </p>

              <div className="mt-6 grid gap-2.5 text-left sm:grid-cols-3">
                <div className="rounded-xl border border-[var(--hairline)] bg-[#0D0C0B] p-3">
                  <Radio className="h-4 w-4 text-[var(--accent-record)]" />
                  <div className="mt-2 text-[12.5px] font-medium">All-Day Meetings</div>
                  <div className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                    Online calls + IRL rooms, silence-stripped
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--hairline)] bg-[#0D0C0B] p-3">
                  <Shield className="h-4 w-4 text-[#79B487]" />
                  <div className="mt-2 text-[12.5px] font-medium">$0/mo &amp; Local-First</div>
                  <div className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                    Bring your own free Gemini / Groq keys
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--hairline)] bg-[#0D0C0B] p-3">
                  <Mic className="h-4 w-4 text-[var(--accent-brass)]" />
                  <div className="mt-2 text-[12.5px] font-medium">Side Dictation</div>
                  <div className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                    Self-corrects &amp; formats as you speak
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setStep(1)}
                className="mt-7 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--ink-primary)] px-5 py-3 text-[13.5px] font-medium text-[#0B0A09] transition hover:opacity-90"
              >
                <span>Get Started</span>
                <ArrowRight className="h-4 w-4" />
              </button>
            </div>
          )}

          {/* STEP 1: ADD 1 FREE API KEY (GATED!) */}
          {step === 1 && (
            <div className="space-y-5">
              <div>
                <div className="flex items-center gap-2 font-mono-tech text-[10px] tracking-[0.14em] text-[var(--accent-brass)]">
                  <KeyRound className="h-3.5 w-3.5" />
                  STEP 2 OF 5 · REQUIRED TO CONTINUE
                </div>
                <h2 className="mt-1.5 font-editorial text-[26px] font-normal text-[var(--ink-primary)]">
                  Add 1 free API key to test
                </h2>
                <p className="mt-1 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                  Google Gemini is free — grab one key from Google AI Studio to unlock meetings,
                  speaker detection, summaries, and voice testing. Your key stays strictly on this
                  device.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <a
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-brass)]/40 bg-[var(--accent-brass-soft)] px-3 py-1.5 font-mono-tech text-[11px] text-[var(--accent-brass)] hover:brightness-110"
                >
                  Get Free Gemini Key
                  <ExternalLink className="h-3 w-3" />
                </a>
                <a
                  href="https://console.groq.com/keys"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hairline-strong)] px-3 py-1.5 font-mono-tech text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                >
                  Or Free Groq Key
                  <ExternalLink className="h-3 w-3" />
                </a>
                <button
                  type="button"
                  onClick={handleSmartPaste}
                  className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-[var(--hairline-strong)] bg-white/[0.04] px-3 py-1.5 font-mono-tech text-[11px] text-[var(--ink-primary)] hover:bg-white/[0.08]"
                >
                  <ClipboardPaste className="h-3 w-3 text-[var(--accent-brass)]" />
                  Paste Clipboard
                </button>
              </div>

              <div>
                <input
                  type="password"
                  value={apiKeyInput}
                  onChange={(e) => {
                    setApiKeyInput(e.target.value);
                    setKeyVerified(false);
                    setKeyStatus(null);
                  }}
                  placeholder="Paste your free Gemini (AIza… / AQ.…) or Groq (gsk_…) key"
                  className="w-full rounded-xl border border-[var(--hairline-strong)] bg-[#0D0C0B] px-3.5 py-2.5 font-mono-tech text-[12.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] outline-none focus:border-[var(--accent-brass)]"
                />
                {keyStatus && (
                  <p
                    className={`mt-2 font-mono-tech text-[11px] ${
                      keyStatus.ok ? "text-[#79B487]" : "text-[var(--accent-record)]"
                    }`}
                  >
                    {keyStatus.message}
                  </p>
                )}
              </div>

              <div className="rounded-xl border border-[var(--hairline)] bg-[#0D0C0B] px-3.5 py-2.5 text-[11.5px] text-[var(--ink-muted)]">
                <span className="text-[var(--ink-secondary)]">All-day recording tip:</span> Start
                with 1 key now. For 8–24 hrs/day of free meetings, you can add as many extra free
                Google Gemini keys as you want later in Settings (<span className="font-mono-tech">+ ADD KEY</span>).
              </div>

              <div className="flex items-center justify-between gap-3 pt-1">
                <button
                  type="button"
                  onClick={handleVerifyKey}
                  disabled={verifyingKey || !apiKeyInput.trim()}
                  className="flex-1 rounded-xl border border-[var(--accent-brass)]/50 bg-[var(--accent-brass-soft)] px-4 py-2.5 text-[13px] font-medium text-[var(--ink-primary)] transition hover:brightness-110 disabled:opacity-45"
                >
                  {verifyingKey ? "Verifying key…" : keyVerified ? "✓ Key Verified" : "Verify Key"}
                </button>
                <button
                  type="button"
                  disabled={!keyVerified}
                  onClick={() => setStep(2)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--ink-primary)] px-5 py-2.5 text-[13px] font-medium text-[#0B0A09] transition hover:opacity-90 disabled:opacity-35"
                >
                  <span>Next</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* STEP 2: OPTIONAL CLOUD SYNC & GOOGLE SIGN-IN (OR IGNORE FOR LOCAL-ONLY) */}
          {step === 2 && (
            <div className="space-y-5">
              <div>
                <div className="flex items-center gap-2 font-mono-tech text-[10px] tracking-[0.14em] text-[#79B487]">
                  <Cloud className="h-3.5 w-3.5" />
                  STEP 3 OF 5 · OPTIONAL
                </div>
                <h2 className="mt-1.5 font-editorial text-[26px] font-normal text-[var(--ink-primary)]">
                  Sync across devices, or stay local
                </h2>
                <p className="mt-1 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                  Fennec works 100% locally offline right out of the box. Connect your own free
                  Firebase Spark project &amp; sign in with Google if you want Mac ↔ Windows ↔
                  Android sync — or ignore this for now.
                </p>
              </div>

              {firebaseUserEmail ? (
                <div className="flex items-center justify-between rounded-xl border border-[#79B487]/40 bg-[#79B487]/10 px-4 py-3 text-[13px]">
                  <span className="flex items-center gap-2 text-[#79B487]">
                    <CheckCircle2 className="h-4 w-4" />
                    Signed in as {firebaseUserEmail}
                  </span>
                </div>
              ) : !showFbSetup ? (
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setStep(3)}
                    className="flex flex-col items-start rounded-xl border border-[var(--hairline-strong)] bg-[#0D0C0B] p-4 text-left transition hover:border-[var(--accent-brass)]/50"
                  >
                    <span className="font-mono-tech text-[10px] text-[#79B487]">RECOMMENDED</span>
                    <span className="mt-1.5 text-[14px] font-medium text-[var(--ink-primary)]">
                      Ignore for now (Local-Only)
                    </span>
                    <span className="mt-1 text-[11.5px] text-[var(--ink-muted)]">
                      Everything stays privately on this device. Connect sync anytime later.
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowFbSetup(true)}
                    className="flex flex-col items-start rounded-xl border border-[var(--hairline)] bg-white/[0.02] p-4 text-left transition hover:border-[var(--hairline-strong)]"
                  >
                    <span className="font-mono-tech text-[10px] text-[var(--accent-brass)]">
                      CROSS-DEVICE
                    </span>
                    <span className="mt-1.5 text-[14px] font-medium text-[var(--ink-primary)]">
                      Set up Firebase &amp; Google Sign-In
                    </span>
                    <span className="mt-1 text-[11.5px] text-[var(--ink-muted)]">
                      Paste your free Firebase config JSON to sync Mac, Windows &amp; Android.
                    </span>
                  </button>
                </div>
              ) : (
                <div className="space-y-3 rounded-xl border border-[var(--hairline-strong)] bg-[#0D0C0B] p-4">
                  <textarea
                    rows={4}
                    value={fbJson}
                    onChange={(e) => setFbJson(e.target.value)}
                    placeholder='Paste Firebase config JSON or fennec-sync:// pairing code…'
                    className="w-full rounded-lg border border-[var(--hairline)] bg-[#141311] p-2.5 font-mono-tech text-[11px] text-[var(--ink-primary)] outline-none"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={fbBusy || !fbJson.trim()}
                      onClick={handleConnectFirebaseJson}
                      className="rounded-lg bg-[var(--ink-primary)] px-3 py-1.5 text-[12px] font-medium text-[#0B0A09] disabled:opacity-45"
                    >
                      Connect Config
                    </button>
                    {firebaseConfig && (
                      <button
                        type="button"
                        disabled={fbBusy}
                        onClick={async () => {
                          setFbBusy(true);
                          setFbNote(null);
                          try {
                            await onGoogleSignIn();
                            setFbNote("Signed in with Google!");
                          } catch (err) {
                            setFbNote(err instanceof Error ? err.message : String(err));
                          } finally {
                            setFbBusy(false);
                          }
                        }}
                        className="rounded-lg border border-[var(--accent-brass)]/50 bg-[var(--accent-brass-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--ink-primary)]"
                      >
                        Sign in with Google
                      </button>
                    )}
                  </div>
                  {firebaseConfig && (
                    <div className="grid grid-cols-2 gap-2 border-t border-[var(--hairline)] pt-3">
                      <input
                        type="email"
                        value={fbEmail}
                        onChange={(e) => setFbEmail(e.target.value)}
                        placeholder="Email (optional)"
                        className="rounded-lg border border-[var(--hairline)] bg-[#141311] px-2.5 py-1.5 text-[12px] outline-none"
                      />
                      <input
                        type="password"
                        value={fbPassword}
                        onChange={(e) => setFbPassword(e.target.value)}
                        placeholder="Password"
                        className="rounded-lg border border-[var(--hairline)] bg-[#141311] px-2.5 py-1.5 text-[12px] outline-none"
                      />
                      <button
                        type="button"
                        disabled={fbBusy || !fbEmail || !fbPassword}
                        onClick={async () => {
                          setFbBusy(true);
                          setFbNote(null);
                          try {
                            await onEmailAuth(fbEmail, fbPassword, "signin");
                          } catch (err) {
                            setFbNote(err instanceof Error ? err.message : String(err));
                          } finally {
                            setFbBusy(false);
                          }
                        }}
                        className="col-span-2 rounded-lg border border-[var(--hairline-strong)] py-1.5 text-[12px] text-[var(--ink-secondary)] hover:text-white"
                      >
                        Sign in with Email
                      </button>
                    </div>
                  )}
                  {fbNote && <p className="font-mono-tech text-[11px] text-[var(--accent-brass)]">{fbNote}</p>}
                </div>
              )}

              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="text-[12.5px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                >
                  ← Back
                </button>
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--ink-primary)] px-5 py-2.5 text-[13px] font-medium text-[#0B0A09]"
                >
                  <span>{firebaseUserEmail ? "Continue" : "Ignore for now"}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* STEP 3: MICROPHONE & HARDWARE CHECK */}
          {step === 3 && (
            <div className="space-y-5">
              <div>
                <div className="font-mono-tech text-[10px] tracking-[0.14em] text-[var(--accent-brass)]">
                  STEP 4 OF 5 · HARDWARE CHECK
                </div>
                <h2 className="mt-1.5 font-editorial text-[26px] font-normal text-[var(--ink-primary)]">
                  Enable your microphone
                </h2>
                <p className="mt-1 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                  {isDesktop
                    ? `Allow Microphone access (and Accessibility for global hold-to-talk with ${formatShortcutLabel(preferences.dictationShortcut)}).`
                    : isMobileNative
                      ? "Allow Microphone and set Fennec Battery to Unrestricted for uninterrupted all-day IRL recording."
                      : "Allow browser microphone access so we can run a quick 3-second voice test next."}
                </p>
              </div>

              {isDesktop && desktopPerms && (
                <div className="divide-y divide-[var(--hairline)] rounded-xl border border-[var(--hairline)] bg-[#0D0C0B] px-4 font-mono-tech text-[11.5px]">
                  <div className="flex items-center justify-between py-2.5">
                    <span className="text-[var(--ink-secondary)]">Microphone (Me)</span>
                    <span className="text-[#79B487]">{desktopPerms.microphone.toUpperCase()}</span>
                  </div>
                  <div className="flex items-center justify-between py-2.5">
                    <span className="text-[var(--ink-secondary)]">System Audio (Others)</span>
                    <span className="text-[#79B487]">{desktopPerms.systemAudio.toUpperCase()}</span>
                  </div>
                  <div className="flex items-center justify-between py-2.5">
                    <span className="text-[var(--ink-secondary)]">Accessibility / Auto-Paste</span>
                    <span
                      className={
                        desktopPerms.accessibility === "granted"
                          ? "text-[#79B487]"
                          : "text-[var(--accent-brass)]"
                      }
                    >
                      {desktopPerms.accessibility === "granted" ? "GRANTED" : "OPTIONAL / GRANT IN SETTINGS"}
                    </span>
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={handleCheckMic}
                className={`flex w-full items-center justify-center gap-2 rounded-xl border px-4 py-3 text-[13px] font-medium transition ${
                  micReady
                    ? "border-[#79B487]/50 bg-[#79B487]/10 text-[#79B487]"
                    : "border-[var(--accent-brass)]/50 bg-[var(--accent-brass-soft)] text-[var(--ink-primary)]"
                }`}
              >
                {micReady ? <Check className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                <span>{micReady ? "Microphone Ready" : "Allow Microphone Access"}</span>
              </button>

              {micCheckMsg && (
                <p className="font-mono-tech text-[11px] text-[var(--ink-secondary)]">{micCheckMsg}</p>
              )}

              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="text-[12.5px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                >
                  ← Back
                </button>
                <button
                  type="button"
                  onClick={() => setStep(4)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--ink-primary)] px-5 py-2.5 text-[13px] font-medium text-[#0B0A09]"
                >
                  <span>{micReady ? "Next: Voice Test" : "Continue"}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* STEP 4: LIVE VOICE TEST (SPEAK PHRASE -> SEE REAL OUTPUT!) */}
          {step === 4 && (
            <div className="space-y-5">
              <div>
                <div className="flex items-center gap-2 font-mono-tech text-[10px] tracking-[0.14em] text-[var(--accent-brass)]">
                  <Sparkles className="h-3.5 w-3.5" />
                  STEP 5 OF 5 · LIVE VOICE TEST
                </div>
                <h2 className="mt-1.5 font-editorial text-[26px] font-normal text-[var(--ink-primary)]">
                  Say a quick phrase to test
                </h2>
                <p className="mt-1 text-[13px] text-[var(--ink-secondary)]">
                  Tap Speak, read this sentence naturally, then tap Stop to watch Fennec transcribe
                  and clean it up live:
                </p>
              </div>

              <div className="rounded-xl border border-[var(--hairline-strong)] bg-[#0D0C0B] p-4 text-center">
                <div className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
                  SAY THIS ALOUD
                </div>
                <div className="mt-2 font-editorial text-[21px] text-[var(--ink-primary)]">
                  “{TEST_PHRASE}”
                </div>
              </div>

              <button
                type="button"
                disabled={processingVoice}
                onClick={handleToggleVoiceTest}
                className={`flex w-full items-center justify-center gap-2.5 rounded-xl px-5 py-3.5 text-[13.5px] font-medium transition active:scale-[0.99] ${
                  testingVoice
                    ? "animate-rec-halo bg-[var(--accent-record)] text-white"
                    : "bg-[var(--accent-brass)] text-[#0B0A09] hover:brightness-110"
                }`}
              >
                {testingVoice ? (
                  <>
                    <Square className="h-3.5 w-3.5 fill-current" />
                    <span>Listening… Tap to Stop &amp; Transcribe</span>
                  </>
                ) : processingVoice ? (
                  <span>Transcribing &amp; polishing…</span>
                ) : (
                  <>
                    <Mic className="h-4 w-4" />
                    <span>{voiceOutput ? "Test Again" : "Tap to Speak"}</span>
                  </>
                )}
              </button>

              {voiceError && (
                <p className="font-mono-tech text-[11px] text-[var(--accent-record)]">{voiceError}</p>
              )}

              {voiceOutput && (
                <div className="animate-disclosure-in rounded-xl border border-[#79B487]/40 bg-[#79B487]/10 p-4">
                  <div className="flex items-center justify-between font-mono-tech text-[10px] text-[#79B487]">
                    <span>✓ LIVE OUTPUT</span>
                    {voiceTimingMs !== null && <span>{voiceTimingMs} ms</span>}
                  </div>
                  <div className="mt-2 text-[15px] font-medium text-[var(--ink-primary)]">
                    “{voiceOutput}”
                  </div>
                  <p className="mt-3 border-t border-[#79B487]/20 pt-2.5 text-[11.5px] text-[var(--ink-secondary)]">
                    <strong className="text-[var(--ink-primary)]">Want unlimited all-day meetings?</strong>{" "}
                    Google Gemini is free — add more API keys anytime in{" "}
                    <span className="font-mono-tech">Settings → Keys → + ADD KEY</span> and Fennec
                    will auto-rotate across all of them.
                  </p>
                </div>
              )}

              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="text-[12.5px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                >
                  ← Back
                </button>

                <div className="flex items-center gap-3">
                  {!voiceOutput && (
                    <button
                      type="button"
                      onClick={finishWizard}
                      className="text-[12px] text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                    >
                      Skip for now
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!voiceOutput}
                    onClick={finishWizard}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--ink-primary)] px-5 py-2.5 text-[13px] font-medium text-[#0B0A09] transition hover:opacity-90 disabled:opacity-35"
                  >
                    <span>Start Using Fennec</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
