import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ExternalLink, Loader2 } from "lucide-react";
import {
  extractGeminiApiKeys,
  parseFirebaseConfigInput,
  testGeminiConnection,
  type FirebaseWebConfig,
  type LocalProviderKeys,
} from "@voicelog/core";
import { desktopBridge } from "../adapters/desktopBridge";
import { GoogleButton } from "./GoogleButton";

const ONBOARDING_DONE_KEY = "fennec_onboarding_done_v1";
const GEMINI_KEY_PAGE = "https://aistudio.google.com/apikey";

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
    // Setup will simply be shown again
  }
}

export function resetOnboardingCompleted(): void {
  try {
    localStorage.removeItem(ONBOARDING_DONE_KEY);
  } catch {
    // Nothing to undo
  }
}

interface OnboardingWizardProps {
  isDesktop: boolean;
  isMobileNative: boolean;
  keys: LocalProviderKeys;
  userEmail: string | null;
  /** Everything saved in the account has arrived. */
  accountLoaded: boolean;
  /** Keys are kept in the account. */
  keysInAccount: boolean;
  onSaveKeys: (next: LocalProviderKeys) => void;
  onConnectFirebase: (config: FirebaseWebConfig) => Promise<void>;
  onGoogleSignIn: () => Promise<void>;
  onComplete: () => void;
}

type Step = "signin" | "key" | "permissions";

function Quiet({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="mt-3 h-11 w-full rounded-full text-[14px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
    >
      {children}
    </button>
  );
}

function Main({ children, onClick, disabled }: { children: ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="mt-6 flex h-14 w-full items-center justify-center gap-3 rounded-full bg-[#F5F2EC] text-[16px] font-semibold text-[#12110F] transition hover:bg-white active:scale-[0.99] disabled:opacity-50"
    >
      {children}
    </button>
  );
}

function Permission(p: { title: string; hint: string; allowed: boolean; onAllow: () => void }) {
  return (
    <div className="flex items-center gap-4 border-b border-[var(--hairline)] py-4 text-left last:border-0">
      <div className="min-w-0 flex-1">
        <div className="text-[15px] text-[var(--ink-primary)]">{p.title}</div>
        <div className="mt-0.5 text-[13px] text-[var(--ink-muted)]">{p.hint}</div>
      </div>
      {p.allowed ? (
        <Check className="h-5 w-5 shrink-0 text-[#79B487]" aria-label="Allowed" />
      ) : (
        <button
          type="button"
          onClick={p.onAllow}
          className="shrink-0 rounded-full bg-white/[0.1] px-4 py-2 text-[13.5px] font-medium text-[var(--ink-primary)] hover:bg-white/[0.16]"
        >
          Allow
        </button>
      )}
    </div>
  );
}

/** Sign in, add a key only if the account has none, allow the microphone. */
export function OnboardingWizard(p: OnboardingWizardProps) {
  const [step, setStep] = useState<Step>("signin");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [ownFirebase, setOwnFirebase] = useState<string | null>(null);
  const [keyText, setKeyText] = useState("");
  const [micAllowed, setMicAllowed] = useState(false);
  const [canType, setCanType] = useState(false);
  const isMac = p.isDesktop && /Mac/i.test(navigator.platform || navigator.userAgent);
  const hasKey = extractGeminiApiKeys(p.keys.geminiApiKey).length > 0;
  const fetching = Boolean(p.userEmail) && !p.accountLoaded && !hasKey;

  // Signed in: move on as soon as it is clear whether the account already has a key
  useEffect(() => {
    if (step !== "signin" || !p.userEmail) return;
    if (hasKey) setStep("permissions");
    else if (p.accountLoaded) setStep("key");
  }, [step, p.userEmail, p.accountLoaded, hasKey]);

  useEffect(() => {
    if (step !== "permissions" || !p.isDesktop) return;
    const check = () =>
      desktopBridge
        .checkPermissions()
        .then((s) => setCanType(s.accessibility === "granted"))
        .catch(() => {});
    void check();
    const timer = window.setInterval(check, 1500);
    return () => window.clearInterval(timer);
  }, [step, p.isDesktop]);

  const signIn = async () => {
    setBusy(true);
    setNote(null);
    try {
      await p.onGoogleSignIn();
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const useOwnFirebase = async () => {
    setNote(null);
    try {
      await p.onConnectFirebase(parseFirebaseConfigInput(ownFirebase ?? ""));
      setOwnFirebase(null);
      setNote("Connected. Now sign in.");
    } catch {
      setNote("That does not look like a Firebase config or pair code.");
    }
  };

  const lastTried = useRef("");
  const saveKey = async (text: string) => {
    const found = extractGeminiApiKeys(text);
    if (found.length === 0 || !/AIza|AQ\./.test(text)) {
      setNote("That does not look like a Gemini key. It starts with AIza or AQ.");
      return;
    }
    if (busy || lastTried.current === text) return;
    lastTried.current = text;
    setBusy(true);
    setNote(null);
    const all = [...new Set([...extractGeminiApiKeys(p.keys.geminiApiKey), ...found])].join("\n");
    const res = await testGeminiConnection({ apiKey: found.join("\n"), model: p.keys.geminiModel });
    setBusy(false);
    if (!res.ok) {
      lastTried.current = "";
      setNote(res.message);
      return;
    }
    p.onSaveKeys({ ...p.keys, geminiApiKey: all });
    setStep("permissions");
  };

  const allowMic = async () => {
    try {
      if (p.isDesktop) {
        // Opening the microphone is what makes the system ask
        await desktopBridge.startDictation(false);
        await desktopBridge.cancelDictation();
      } else {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => t.stop());
      }
      setMicAllowed(true);
      setNote(null);
    } catch {
      setNote("The microphone is blocked. Allow it for Fennec in your system settings, then try again.");
    }
  };

  const finish = () => {
    markOnboardingCompleted();
    p.onComplete();
  };

  return (
    <div className="flex h-[100dvh] w-screen items-center justify-center overflow-y-auto bg-[var(--bg-ground)] px-6 py-10 text-center">
      <div key={step} className="animate-view-enter w-full max-w-[400px]">
        {step === "signin" && (
          <>
            <img src="/fennec-logo.png" alt="" className="mx-auto h-16 w-16 object-contain" />
            <h1 className="font-editorial mt-6 text-[36px] leading-tight text-[var(--ink-primary)]">Welcome to Fennec</h1>
            {fetching ? (
              <p className="mt-10 flex items-center justify-center gap-3 text-[15px] text-[var(--ink-secondary)]" role="status">
                <Loader2 className="h-4 w-4 animate-spin" />
                Getting your keys and notes…
              </p>
            ) : (
              <>
                <p className="mt-3 mb-8 text-[15px] leading-relaxed text-[var(--ink-secondary)]">
                  Sign in, and your keys, notes and meetings are on every device.
                </p>
                <GoogleButton busy={busy} onClick={() => void signIn()} />
                <Quiet onClick={() => setStep(hasKey ? "permissions" : "key")}>Use without an account</Quiet>
                {ownFirebase === null ? (
                  <button
                    type="button"
                    onClick={() => setOwnFirebase("")}
                    className="mt-6 text-[12.5px] text-[var(--ink-muted)] underline-offset-4 hover:underline"
                  >
                    I have my own Firebase
                  </button>
                ) : (
                  <div className="mt-6 text-left">
                    <textarea
                      autoFocus
                      rows={3}
                      value={ownFirebase}
                      onChange={(e) => setOwnFirebase(e.target.value)}
                      placeholder="Paste its web config or a pair code"
                      aria-label="Firebase config or pair code"
                      className="w-full rounded-2xl bg-white/[0.06] p-4 text-[13px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none"
                    />
                    <Quiet onClick={() => void useOwnFirebase()}>Connect</Quiet>
                  </div>
                )}
              </>
            )}
          </>
        )}

        {step === "key" && (
          <>
            <h1 className="font-editorial text-[32px] leading-tight text-[var(--ink-primary)]">Add one free key</h1>
            <p className="mt-3 text-[15px] leading-relaxed text-[var(--ink-secondary)]">
              Fennec uses Google's Gemini to turn speech into text.{" "}
              {p.keysInAccount ? "You only do this once. The key is saved to your account." : "The key stays on this device."}
            </p>
            <a
              href={GEMINI_KEY_PAGE}
              target="_blank"
              rel="noreferrer"
              className="mt-8 flex h-14 w-full items-center justify-center gap-2.5 rounded-full bg-[#F5F2EC] text-[16px] font-semibold text-[#12110F] hover:bg-white"
            >
              Get a free key
              <ExternalLink className="h-4 w-4" />
            </a>
            <div className="relative mt-3">
              <input
                type="password"
                autoComplete="off"
                value={keyText}
                onChange={(e) => {
                  setKeyText(e.target.value);
                  // A pasted key is complete, so there is nothing left to press
                  if (/(AIza[\w-]{35}|AQ\.[\w-]{40,})/.test(e.target.value)) void saveKey(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void saveKey(keyText);
                }}
                placeholder="Then paste it here"
                aria-label="Gemini key"
                className="h-14 w-full rounded-full bg-white/[0.06] px-6 text-center text-[15px] text-[var(--ink-primary)] placeholder-[var(--ink-secondary)] outline-none focus:bg-white/[0.09]"
              />
              {busy && <Loader2 className="absolute top-5 right-6 h-4 w-4 animate-spin text-[var(--ink-secondary)]" />}
            </div>
            <Quiet onClick={() => setStep("permissions")}>Later</Quiet>
          </>
        )}

        {step === "permissions" && (
          <>
            <h1 className="font-editorial text-[32px] leading-tight text-[var(--ink-primary)]">
              {hasKey && p.userEmail ? "You're all set" : "Almost done"}
            </h1>
            <div className="mt-6">
              <Permission title="Microphone" hint="To hear you and your meetings" allowed={micAllowed} onAllow={() => void allowMic()} />
              {isMac && (
                <Permission
                  title="Type for you"
                  hint="Hold fn and talk, and the text appears at your cursor"
                  allowed={canType}
                  onAllow={() => void desktopBridge.requestAccessibilityPermission().catch(() => {})}
                />
              )}
            </div>
            <Main onClick={finish}>Start</Main>
          </>
        )}

        {note && (
          <p className="mt-5 text-[13.5px] leading-relaxed text-[var(--accent-brass)]" role="alert">
            {note}
          </p>
        )}
      </div>
    </div>
  );
}
