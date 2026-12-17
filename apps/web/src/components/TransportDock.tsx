import { memo, useRef } from "react";
import { Pause, Play } from "lucide-react";
import type { RecordingMode } from "@voicelog/core";
import { WaveformCanvas } from "./WaveformCanvas";
import { formatShortcutLabel } from "../utils/shortcuts";
import { SlidingTabIndicator, useMagnetic } from "./CraftMotion";

interface TransportDockProps {
  isDesktop: boolean;
  isRecording: boolean;
  isPaused?: boolean;
  isDictating: boolean;
  mode: RecordingMode;
  onModeChange: (mode: RecordingMode) => void;
  elapsedSec: number;
  recordShortcut: string;
  dictationShortcut: string;
  onStartStop: () => void;
  onPauseResume?: () => void;
  onToggleDictation: () => void;
}

function formatTapeCounter(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function prettyShortcut(shortcut: string): string {
  return formatShortcutLabel(shortcut, true);
}

/**
 * Floating tactile hardware transport dock anchored at bottom-center.
 * Supports Start, Pause, Resume, Stop, and Quick Dictation.
 */
export const TransportDock = memo(function TransportDock({
  isDesktop,
  isRecording,
  isPaused = false,
  isDictating,
  mode,
  onModeChange,
  elapsedSec,
  recordShortcut,
  dictationShortcut,
  onStartStop,
  onPauseResume,
  onToggleDictation,
}: TransportDockProps) {
  const sessionOpen = isRecording || isPaused;
  const recordMagnetic = useMagnetic<HTMLButtonElement>(0.22, 3.5);
  const modePillRef = useRef<HTMLDivElement | null>(null);

  return (
    <div className="pointer-events-none fixed right-0 bottom-0 left-[272px] z-30 hidden justify-center px-4 pb-5 md:flex">
      <div className="hardware-dock pointer-events-auto flex items-center gap-3 rounded-full px-3 py-2 sm:gap-3.5 sm:px-3.5">
        {/* Tactile Magnetic Record / Stop Hardware Trigger */}
        <button
          ref={recordMagnetic.ref}
          onPointerMove={recordMagnetic.onPointerMove}
          onPointerLeave={recordMagnetic.onPointerLeave}
          type="button"
          onClick={onStartStop}
          className={`record-trigger group relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${
            isRecording ? "animate-rec-halo" : ""
          }`}
          title={sessionOpen ? "Finish & summarize meeting" : `Start recording (${prettyShortcut(recordShortcut)})`}
          aria-label={sessionOpen ? "Stop recording" : "Start recording"}
        >
          {sessionOpen ? (
            <span className="h-3.5 w-3.5 rounded-[3px] bg-[var(--accent-record)] shadow-[0_0_12px_rgba(224,79,51,0.55)] transition-all" />
          ) : (
            <span className="h-3.5 w-3.5 rounded-full bg-[var(--accent-record)] transition-transform group-hover:scale-110" />
          )}
        </button>

        {/* Pause / Resume Button while a meeting is active or paused */}
        {sessionOpen && onPauseResume && (
          <button
            type="button"
            onClick={onPauseResume}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[11.5px] font-medium transition active:scale-[0.97] ${
              isPaused
                ? "border-[#79B487]/50 bg-[#79B487]/18 text-[#9FE0AE] hover:bg-[#79B487]/28"
                : "border-[var(--hairline-strong)] bg-white/[0.06] text-[var(--ink-primary)] hover:bg-white/[0.12]"
            }`}
            title={isPaused ? "Resume recording this meeting" : "Pause recording"}
          >
            {isPaused ? (
              <>
                <Play className="h-3 w-3 fill-current" />
                <span>Resume</span>
              </>
            ) : (
              <>
                <Pause className="h-3 w-3" />
                <span>Pause</span>
              </>
            )}
          </button>
        )}

        {/* Channel Switcher: Meeting (Mic+Call) vs Solo (Mic) with Tap Pill Glide! */}
        {!sessionOpen && (
          <div
            ref={modePillRef}
            className="relative hidden items-center gap-0.5 rounded-full border border-[var(--hairline)] bg-black/35 p-0.5 sm:flex"
          >
            <SlidingTabIndicator
              containerRef={modePillRef}
              activeSelector='[data-active="true"]'
              depKey={`${mode}-${isDesktop}`}
              variant="pill"
            />
            <button
              type="button"
              data-active={mode === "meeting" ? "true" : "false"}
              onClick={() => onModeChange("meeting")}
              className={`relative z-10 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                mode === "meeting"
                  ? "text-[var(--ink-primary)]"
                  : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
              }`}
              title={
                isDesktop
                  ? "Captures both your Mic (Me) and Meeting System Audio (Others)"
                  : "Meeting transcript mode"
              }
            >
              {isDesktop ? "Mic + Call" : "Meeting"}
            </button>
            <button
              type="button"
              data-active={mode === "lifelog" ? "true" : "false"}
              onClick={() => onModeChange("lifelog")}
              className={`relative z-10 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                mode === "lifelog"
                  ? "text-[var(--ink-primary)]"
                  : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
              }`}
            >
              Solo
            </button>
          </div>
        )}

        {/* Live Oscilloscope + Tape Counter */}
        <div className="flex items-center gap-3">
          <div className="hidden sm:block">
            <WaveformCanvas
              active={isRecording}
              dualChannel={isDesktop && mode === "meeting"}
              width={132}
              height={26}
            />
          </div>

          <div className="min-w-[54px] text-right">
            {isRecording ? (
              <div className="flex items-center justify-end gap-1.5">
                <span className="animate-rec-led h-1.5 w-1.5 rounded-full bg-[var(--accent-record)]" />
                <span className="font-mono-tech text-[12px] font-medium text-[var(--ink-primary)]">
                  {formatTapeCounter(elapsedSec)}
                </span>
              </div>
            ) : isPaused ? (
              <div className="flex items-center justify-end gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-brass)]" />
                <span className="font-mono-tech text-[12px] font-medium text-[var(--accent-brass)]">
                  {formatTapeCounter(elapsedSec)}
                </span>
              </div>
            ) : (
              <span className="font-mono-tech text-[11px] text-[var(--ink-muted)]">
                {isDesktop ? prettyShortcut(recordShortcut) : "READY"}
              </span>
            )}
          </div>
        </div>

        {/* Hairline Divider */}
        <span className="h-5 w-px bg-[var(--hairline-strong)]" />

        {/* Wispr Flow Quick Dictation Trigger */}
          <button
            type="button"
            onClick={onToggleDictation}
            className={`btn-tactile flex min-h-[36px] items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] font-medium ${
              isDictating
                ? "bg-[var(--accent-brass)]/22 text-[var(--accent-brass)] ring-1 ring-[var(--accent-brass)]/45"
                : "text-[var(--ink-secondary)] hover:bg-white/[0.07] hover:text-[var(--ink-primary)]"
            }`}
            title={`Quick Voice Typing into active cursor (${prettyShortcut(dictationShortcut)})`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                isDictating ? "animate-rec-led bg-[var(--accent-brass)]" : "bg-[var(--ink-muted)]"
              }`}
            />
            <span>{isDictating ? "Insert" : "Voice Type"}</span>
            {isDesktop && !isDictating && (
              <span className="font-mono-tech hidden text-[10px] text-[var(--ink-muted)] lg:inline">
                {prettyShortcut(dictationShortcut)}
              </span>
            )}
          </button>
      </div>
    </div>
  );
});
