import { useEffect, useState } from "react";
import { Check, Loader2, ShieldCheck, Square, X } from "lucide-react";
import {
  desktopBridge,
  type DesktopMeetingDetectedEvent,
  type DictationPillState,
} from "../adapters/desktopBridge";
import { isQuiet, onQuietCall, quietCall } from "../adapters/quietCalls";

const ASK_FOR_MS = 20_000;

function formatClock(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Compact Wispr Flow-grade Transparent Floating NSPanel Overlay (`?window=pill`).
 * Zero backdrop-filter lag in macOS WKWebView — uses machined obsidian surfaces,
 * pose-to-pose arc entrances, squash-and-stretch audio dots, and generous hit areas.
 */
export function DictationPill() {
  const [dictState, setDictState] = useState<{
    state: DictationPillState;
    message?: string;
  }>({ state: "idle" });

  const [recording, setRecording] = useState<{ isRecording: boolean; elapsedSec: number }>({
    isRecording: false,
    elapsedSec: 0,
  });

  const [detectedMeeting, setDetectedMeeting] = useState<DesktopMeetingDetectedEvent | null>(null);
  const [copiedFallback, setCopiedFallback] = useState(false);

  useEffect(() => {
    const unsubs: Array<() => void> = [];
    let cancelled = false;

    Promise.all([
      desktopBridge.onDictationStatusChanged((next) => {
        setDictState(next);
        if (next.state === "no_textbox" || next.state === "needs_accessibility") {
          setCopiedFallback(false);
        }
      }),
      desktopBridge.onOrbRecordingState((next) => {
        setRecording(next);
        if (next.isRecording) setDetectedMeeting(null);
      }),
      desktopBridge.onMeetingDetected((ev) => {
        if (!isQuiet(ev.appName)) setDetectedMeeting(ev);
      }),
      desktopBridge.onMeetingEnded(() => {
        setDetectedMeeting(null);
      }),
      Promise.resolve(onQuietCall(() => setDetectedMeeting(null))),
    ])
      .then((fns) => {
        if (cancelled) fns.forEach((f) => f());
        else unsubs.push(...fns);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unsubs.forEach((f) => f());
    };
  }, []);

  // Nobody answers after a while, so stop covering the screen. The home page still offers it.
  useEffect(() => {
    if (!detectedMeeting) return;
    const timer = window.setTimeout(() => setDetectedMeeting(null), ASK_FOR_MS);
    return () => window.clearTimeout(timer);
  }, [detectedMeeting]);

  // Show the floating panel ONLY when dictating, recording, or alerting a detected call.
  // When idle, hide the native window completely so it never obstructs screen corners!
  useEffect(() => {
    if (!desktopBridge.isAvailable()) return;

    if (dictState.state === "listening") {
      desktopBridge.setCornerOrbLayout(48, 128, true).catch(() => {});
    } else if (dictState.state === "transcribing") {
      desktopBridge.setCornerOrbLayout(44, 86, true).catch(() => {});
    } else if (dictState.state === "needs_accessibility") {
      desktopBridge.setCornerOrbLayout(384, 186, false).catch(() => {});
    } else if (dictState.state === "no_textbox") {
      desktopBridge.setCornerOrbLayout(372, 174, false).catch(() => {});
    } else if (dictState.state === "done" || dictState.state === "error") {
      desktopBridge.setCornerOrbLayout(192, 44, false).catch(() => {});
    } else if (detectedMeeting && !recording.isRecording) {
      desktopBridge.setCornerOrbLayout(316, 50, false).catch(() => {});
    } else if (recording.isRecording) {
      desktopBridge.setCornerOrbLayout(188, 44, false).catch(() => {});
    } else {
      desktopBridge.hideCornerOrb().catch(() => {});
    }
  }, [dictState.state, detectedMeeting, recording.isRecording]);

  // 1A. Listening — Compact Wispr Flow vertical right-edge capsule (✕ cancel · squash-stretch dots · ✓ confirm)
  if (dictState.state === "listening") {
    const isHandsFree = (dictState.message ?? "").toLowerCase().includes("hands-free");
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-transparent p-1 select-none">
        <div
          className={`animate-arc-pop flex h-full w-[40px] flex-col items-center justify-between rounded-full border bg-[#0B0A09] py-1.5 shadow-[inset_0_1px_0_rgba(255,250,240,0.12),0_10px_28px_rgba(0,0,0,0.85)] ${
            isHandsFree ? "border-[#D99B52]/65" : "border-white/[0.18]"
          }`}
        >
          <button
            type="button"
            onClick={() => desktopBridge.requestCancelDictation().catch(() => {})}
            className="btn-tactile flex h-[28px] w-[28px] items-center justify-center rounded-full bg-[#3A3732] text-[#F2EFE9] hover:bg-[#524D47]"
            title="Cancel dictation (Esc)"
          >
            <X className="h-3.5 w-3.5 stroke-[2.4]" />
          </button>

          <div className="flex flex-col items-center justify-center gap-[3px] py-0.5">
            {[0, 80, 160, 240, 140, 60].map((delay, i) => (
              <span
                key={i}
                style={{ animationDelay: `${delay}ms` }}
                className={`animate-pill-bar h-[3px] w-[4px] rounded-full ${
                  isHandsFree ? "bg-[#F5DFB8]" : "bg-white/95"
                }`}
              />
            ))}
          </div>

          <button
            type="button"
            onClick={() => desktopBridge.requestToggleDictation().catch(() => {})}
            className="btn-tactile flex h-[28px] w-[28px] items-center justify-center rounded-full bg-[#F5F3EE] text-[#0A0A0A] hover:scale-105"
            title={isHandsFree ? "Hands-free active — tap key or click ✓ to insert" : "Finish & insert"}
          >
            <Check className="h-3.5 w-3.5 stroke-[2.8]" />
          </button>
        </div>
      </div>
    );
  }

  // 1B. Polishing — Tiny compact vertical pill (small fennec mark + spinner)
  if (dictState.state === "transcribing") {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-transparent p-1 select-none">
        <div className="animate-arc-pop flex h-full w-[36px] flex-col items-center justify-center gap-2 rounded-full border border-white/[0.18] bg-[#0B0A09] py-2 shadow-[inset_0_1px_0_rgba(255,250,240,0.12),0_10px_24px_rgba(0,0,0,0.85)]">
          <img
            src="/fennec-logo.png"
            alt="Fennec"
            className="h-3.5 w-3.5 object-contain opacity-95"
          />
          <Loader2 className="h-3.5 w-3.5 animate-spin text-[#D99B52]" />
        </div>
      </div>
    );
  }

  // 1C. Needs Accessibility / No-Textbox Fallback Card — Rounded obsidian Copy card + 1-click Auto-Paste grant
  if (dictState.state === "no_textbox" || dictState.state === "needs_accessibility") {
    const isAx = dictState.state === "needs_accessibility";
    const text = dictState.message || "";
    const dismiss = () => {
      setDictState({ state: "idle" });
      desktopBridge.updateDictationPill("idle").catch(() => {});
    };
    const copyNow = async () => {
      try {
        await desktopBridge.writeClipboardText(text);
      } catch {
        navigator.clipboard?.writeText(text).catch(() => {});
      }
      setCopiedFallback(true);
      setTimeout(() => dismiss(), 500);
    };

    return (
      <div className="flex h-screen w-screen items-center justify-center bg-transparent p-1.5 select-none">
        <div className="animate-arc-pop flex h-full w-full flex-col justify-between rounded-[20px] border border-white/[0.16] bg-[#0B0A09] px-4 py-3 text-[#F2EFE9] shadow-[inset_0_1px_0_rgba(255,250,240,0.1),0_16px_40px_rgba(0,0,0,0.88)]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex h-3 items-center gap-[2px]">
              <span className="h-1.5 w-[2px] rounded-full bg-white" />
              <span className="h-3 w-[2px] rounded-full bg-white" />
              <span className="h-2 w-[2px] rounded-full bg-white" />
              <span className="h-2.5 w-[2px] rounded-full bg-white" />
            </div>
            <span className="text-[11.5px] font-medium text-[#B8B2A6]">
              {isAx
                ? "Copied! Enable Accessibility once for auto-paste"
                : "Copied — click a textbox & press ⌘V"}
            </span>
            <button
              type="button"
              onClick={dismiss}
              className="btn-tactile flex h-6 w-6 items-center justify-center rounded-full border border-white/[0.14] text-[#C8C4BC] hover:bg-white/[0.1] hover:text-white"
              title="Close"
            >
              <X className="h-3 w-3" />
            </button>
          </div>

          <div className="my-1.5 max-h-[64px] overflow-y-auto text-[14px] leading-snug text-[#F5F2EB] select-text">
            {text}
          </div>

          <div className="flex items-center justify-end gap-2">
            {isAx && (
              <button
                type="button"
                onClick={() => {
                  desktopBridge.requestAccessibilityPermission().catch(() => {});
                  dismiss();
                }}
                className="btn-tactile inline-flex items-center gap-1.5 rounded-lg bg-[#D99B52] px-3 py-1.5 text-[12px] font-semibold text-[#0A0908] hover:brightness-110"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                Enable Auto-Paste
              </button>
            )}
            <button
              type="button"
              onClick={copyNow}
              className={`btn-tactile rounded-lg px-3.5 py-1.5 text-[12px] font-medium ${
                copiedFallback
                  ? "bg-[#79B487] text-[#080808]"
                  : "bg-[#3A3835] text-white hover:bg-[#4B4844]"
              }`}
            >
              {copiedFallback ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 1D. Brief Inserted / Error confirmation with exaggerated feedback
  if (dictState.state === "done" || dictState.state === "error") {
    return (
      <div className="flex h-screen w-screen items-center justify-end bg-transparent p-1 select-none">
        <div
          className={`flex h-full items-center gap-1.5 rounded-full border border-white/[0.16] bg-[#0B0A09] px-3.5 text-[11.5px] shadow-[inset_0_1px_0_rgba(255,250,240,0.1),0_10px_26px_rgba(0,0,0,0.85)] ${
            dictState.state === "error" ? "animate-nudge-shake" : "animate-arc-pop"
          }`}
        >
          {dictState.state === "done" ? (
            <>
              <Check className="animate-check-pop h-3.5 w-3.5 shrink-0 text-[#79B487]" />
              <span className="font-mono-tech truncate text-[#F2EFE9]">
                {dictState.message || "Inserted"}
              </span>
            </>
          ) : (
            <span className="font-mono-tech truncate text-[#E04F33]">
              {dictState.message || "Error"}
            </span>
          )}
        </div>
      </div>
    );
  }

  // 2. Auto-Detected Meeting Prompt (automatically clears when call ends!)
  if (detectedMeeting && !recording.isRecording) {
    return (
      <div className="flex h-screen w-screen items-center justify-end bg-transparent p-1 select-none">
        <div className="animate-arc-pop flex h-full w-full items-center justify-between gap-2 rounded-full border border-white/[0.18] bg-[#0B0A09] px-3.5 text-[#F2EFE9] shadow-[inset_0_1px_0_rgba(255,250,240,0.1),0_10px_28px_rgba(0,0,0,0.85)]">
          <div className="flex min-w-0 items-center gap-2">
            <span className="animate-rec-led h-2 w-2 shrink-0 rounded-full bg-[#D99B52]" />
            <span className="truncate text-[12px] font-medium">
              {detectedMeeting.appName} call
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                const name = detectedMeeting.appName;
                setDetectedMeeting(null);
                desktopBridge.requestStartMeeting(name).catch(() => {});
              }}
              className="btn-tactile rounded-full bg-[#E04F33] px-3 py-1 text-[11px] font-semibold text-white hover:brightness-110"
            >
              Record
            </button>
            <button
              type="button"
              onClick={() => {
                quietCall(detectedMeeting.appName);
                setDetectedMeeting(null);
              }}
              className="btn-tactile -mr-2.5 flex h-9 w-9 items-center justify-center rounded-full text-[#C8C4BC] hover:bg-white/[0.12] hover:text-white"
              aria-label="Close and don't ask again during this call"
              title="Don't ask again during this call"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 3. Live Continuous / Meeting Recording Pill
  if (recording.isRecording) {
    return (
      <div className="flex h-screen w-screen items-center justify-end bg-transparent p-1 select-none">
        <div className="animate-arc-pop flex h-full w-full items-center justify-between gap-2 rounded-full border border-white/[0.18] bg-[#0B0A09] px-3.5 text-[#F2EFE9] shadow-[inset_0_1px_0_rgba(255,250,240,0.1),0_10px_28px_rgba(0,0,0,0.85)]">
          <button
            type="button"
            onClick={() => desktopBridge.openMainWindow().catch(() => {})}
            className="btn-tactile flex items-center gap-1.5 hover:opacity-85"
            title="Open Fennec"
          >
            <span className="animate-rec-led h-2 w-2 rounded-full bg-[#E04F33]" />
            <span className="font-mono-tech text-[12px] font-medium">
              {formatClock(recording.elapsedSec)}
            </span>
          </button>

          <button
            type="button"
            onClick={() => desktopBridge.requestStopRecording().catch(() => {})}
            className="btn-tactile flex items-center gap-1 rounded-full bg-[#E04F33]/22 px-2.5 py-1 text-[11px] font-medium text-[#E04F33] hover:bg-[#E04F33] hover:text-white"
            title="Stop recording"
          >
            <Square className="h-2 w-2 fill-current" />
            Stop
          </button>
        </div>
      </div>
    );
  }

  // 4. Hidden when idle — zero corner obstruction!
  return null;
}
