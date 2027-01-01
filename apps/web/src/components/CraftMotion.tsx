import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, Heart, Loader2 } from "lucide-react";

/**
 * 1) TOGGLE SQUASH — Tactile switch whose thumb stretches during travel and squashes into place.
 */
export const SquashToggle = memo(function SquashToggle({
  checked,
  onChange,
  label,
  ariaLabel,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  /** Its name for screen readers, when the words beside it are not part of it. */
  ariaLabel?: string;
  disabled?: boolean;
}) {
  const [stretching, setStretching] = useState(false);
  const timerRef = useRef<number | null>(null);

  const toggle = () => {
    if (disabled) return;
    setStretching(true);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setStretching(false), 180);
    onChange(!checked);
  };

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={toggle}
      className={`group inline-flex items-center gap-2.5 select-none ${
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"
      }`}
    >
      <span
        className={`relative inline-flex h-[22px] w-[40px] shrink-0 items-center rounded-full border p-[2px] transition-colors duration-200 ${
          checked
            ? "border-[var(--accent-brass)]/70 bg-[var(--accent-brass)]/35"
            : "border-[var(--hairline-strong)] bg-white/[0.06]"
        }`}
      >
        <span
          className={`block h-[16px] rounded-full shadow-[0_1px_4px_rgba(0,0,0,0.5)] transition-all duration-200 ${
            checked ? "bg-[#F7E6C4]" : "bg-[#C4BEB2]"
          }`}
          style={{
            width: stretching ? "22px" : "16px",
            transform: checked
              ? `translate3d(${stretching ? 12 : 18}px, 0, 0) scaleY(${stretching ? 0.88 : 1})`
              : `translate3d(0, 0, 0) scaleY(${stretching ? 0.88 : 1})`,
            transitionTimingFunction: "cubic-bezier(0.22, 1.32, 0.36, 1)",
          }}
        />
      </span>
      {label && (
        <span className="text-[12px] text-[var(--ink-secondary)] transition-colors group-hover:text-[var(--ink-primary)]">
          {label}
        </span>
      )}
    </button>
  );
});

/**
 * 2) HOLD TO CONFIRM — Prevents accidental destructive clicks with a tactile 650ms fill sweep.
 * Releases cleanly if lifted early; triggers once filled (also supports Shift+Enter for keyboard users).
 */
export const HoldToConfirmButton = memo(function HoldToConfirmButton({
  onConfirm,
  holdMs = 650,
  idleLabel = "Hold to delete",
  holdingLabel = "Keep holding…",
  doneLabel = "Deleted",
  className = "",
  icon,
  compact = false,
  title = "Hold to delete",
}: {
  onConfirm: () => void | Promise<void>;
  holdMs?: number;
  idleLabel?: string;
  holdingLabel?: string;
  doneLabel?: string;
  className?: string;
  icon?: ReactNode;
  compact?: boolean;
  title?: string;
}) {
  const [holding, setHolding] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const timerRef = useRef<number | null>(null);

  /** A short tap asks "Delete?" instead of doing nothing. A second tap confirms. */
  const [asking, setAsking] = useState(false);
  const askTimerRef = useRef<number | null>(null);

  const cancelHold = useCallback(() => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setHolding(false);
  }, []);

  const finish = useCallback(() => {
    if (askTimerRef.current) window.clearTimeout(askTimerRef.current);
    setAsking(false);
    setHolding(false);
    setConfirmed(true);
    void onConfirm();
    window.setTimeout(() => setConfirmed(false), 900);
  }, [onConfirm]);

  const release = useCallback(() => {
    const wasShort = timerRef.current !== null;
    cancelHold();
    if (!wasShort) return;
    if (asking) {
      finish();
      return;
    }
    setAsking(true);
    askTimerRef.current = window.setTimeout(() => setAsking(false), 3500);
  }, [asking, cancelHold, finish]);

  useEffect(
    () => () => {
      if (askTimerRef.current) window.clearTimeout(askTimerRef.current);
    },
    []
  );

  const startHold = useCallback(() => {
    if (confirmed) return;
    setHolding(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      finish();
    }, holdMs);
  }, [confirmed, holdMs, finish]);

  useEffect(() => cancelHold, [cancelHold]);

  return (
    <button
      type="button"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        startHold();
      }}
      onPointerUp={release}
      onPointerCancel={cancelHold}
      onPointerLeave={cancelHold}
      onKeyDown={(e) => {
        if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
          e.preventDefault();
          startHold();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          release();
        }
      }}
      title={title}
      aria-label={title}
      className={`relative overflow-hidden select-none transition-transform duration-150 ${
        holding ? "scale-[0.96]" : "scale-100"
      } ${className}`}
    >
      {/* GPU-composited crimson fill sweep */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 origin-left bg-[var(--accent-record)]/85"
        style={{
          transform: holding || confirmed ? "scaleX(1)" : "scaleX(0)",
          transition: holding ? `transform ${holdMs}ms linear` : "transform 160ms ease-out",
        }}
      />
      <span className="relative z-10 inline-flex items-center justify-center gap-1.5">
        {icon}
        {!compact && (
          <span>
            {confirmed ? doneLabel : holding ? holdingLabel : asking ? "Delete?" : idleLabel}
          </span>
        )}
      </span>
    </button>
  );
});

/**
 * 3) MAGNETIC BUTTON — Zero-re-render GPU magnetic cursor attraction (<= 3.5px pull).
 */
export function useMagnetic<T extends HTMLElement>(strength = 0.16, maxPx = 3.5) {
  const ref = useRef<T | null>(null);

  const onPointerMove = useCallback(
    (e: React.PointerEvent<T>) => {
      const el = ref.current;
      if (!el || e.pointerType === "touch") return;
      const rect = el.getBoundingClientRect();
      const dx = (e.clientX - (rect.left + rect.width / 2)) * strength;
      const dy = (e.clientY - (rect.top + rect.height / 2)) * strength;
      const cx = Math.max(-maxPx, Math.min(maxPx, dx));
      const cy = Math.max(-maxPx, Math.min(maxPx, dy));
      el.style.transform = `translate3d(${cx.toFixed(2)}px, ${cy.toFixed(2)}px, 0)`;
    },
    [strength, maxPx]
  );

  const onPointerLeave = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.transform = "";
  }, []);

  return { ref, onPointerMove, onPointerLeave };
}

/**
 * 9) VELOCITY TILT — Zero-re-render damped horizontal pointer-velocity micro-tilt (<= ±1.4deg).
 */
export function useVelocityTilt<T extends HTMLElement>(maxDeg = 1.35) {
  const ref = useRef<T | null>(null);
  const lastXRef = useRef<number | null>(null);
  const resetTimerRef = useRef<number | null>(null);

  const onPointerMove = useCallback(
    (e: React.PointerEvent<T>) => {
      const el = ref.current;
      if (!el || e.pointerType === "touch") return;
      const prevX = lastXRef.current;
      lastXRef.current = e.clientX;
      if (prevX === null) return;
      const vx = e.clientX - prevX;
      const deg = Math.max(-maxDeg, Math.min(maxDeg, vx * 0.09));
      el.style.transform = `translate3d(0, -1.5px, 0) rotate(${deg.toFixed(2)}deg)`;
      if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = window.setTimeout(() => {
        if (ref.current) ref.current.style.transform = "translate3d(0, -1.5px, 0)";
      }, 95);
    },
    [maxDeg]
  );

  const onPointerLeave = useCallback(() => {
    lastXRef.current = null;
    if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
    if (ref.current) ref.current.style.transform = "";
  }, []);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  return { ref, onPointerMove, onPointerLeave };
}

/**
 * 4) TAB / TAP PILL GLIDE — Smoothly glides an underline or capsule pill between active tabs.
 */
export function SlidingTabIndicator({
  containerRef,
  activeSelector,
  depKey,
  variant = "underline",
}: {
  containerRef: React.RefObject<HTMLElement | null>;
  activeSelector: string;
  depKey: string;
  variant?: "underline" | "pill";
}) {
  const [geom, setGeom] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  useLayoutEffect(() => {
    const update = () => {
      const container = containerRef.current;
      if (!container) return;
      const activeEl = container.querySelector<HTMLElement>(activeSelector);
      if (!activeEl) return;
      setGeom({
        left: activeEl.offsetLeft,
        width: activeEl.offsetWidth,
        ready: true,
      });
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [containerRef, activeSelector, depKey]);

  if (!geom.ready) return null;

  if (variant === "pill") {
    return (
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-0.5 bottom-0.5 left-0 rounded-full bg-white/[0.12] shadow-[inset_0_1px_0_rgba(255,250,240,0.09)]"
        style={{
          width: `${geom.width}px`,
          transform: `translate3d(${geom.left}px, 0, 0)`,
          transition:
            "transform 240ms cubic-bezier(0.22, 1.24, 0.36, 1), width 220ms cubic-bezier(0.16, 1, 0.3, 1)",
        }}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute bottom-0 left-0 h-[2px] rounded-full bg-[var(--ink-primary)]"
      style={{
        width: `${geom.width}px`,
        transform: `translate3d(${geom.left}px, 0, 0)`,
        transition:
          "transform 240ms cubic-bezier(0.22, 1.24, 0.36, 1), width 220ms cubic-bezier(0.16, 1, 0.3, 1)",
      }}
    />
  );
}

/**
 * 5) SKELETON HANDOFF — Warm obsidian shimmer placeholder that smoothly yields to loaded content.
 */
export const SkeletonHandoff = memo(function SkeletonHandoff({
  rows = 3,
  compact = false,
}: {
  rows?: number;
  compact?: boolean;
}) {
  const widths = ["w-4/5", "w-full", "w-3/5", "w-11/12", "w-2/3"];
  return (
    <div className={`animate-view-enter ${compact ? "space-y-2 py-2" : "space-y-3 py-4"}`}>
      {Array.from({ length: rows }).map((_, i) => (
        <div
          key={i}
          className={`skeleton-shimmer rounded-lg ${compact ? "h-3" : "h-3.5"} ${
            widths[i % widths.length]
          }`}
          style={{ animationDelay: `${i * 90}ms` }}
        />
      ))}
    </div>
  );
});

/**
 * 6) BUTTON TO PROGRESS — Smoothly morphs a button into a live sweeping progress pill, then checkmark!
 */
export const ProgressActionButton = memo(function ProgressActionButton({
  busy,
  done = false,
  disabled = false,
  onClick,
  idleLabel,
  busyLabel,
  doneLabel = "Done",
  className = "",
  icon,
}: {
  busy: boolean;
  done?: boolean;
  disabled?: boolean;
  onClick: () => void;
  idleLabel: string;
  busyLabel: string;
  doneLabel?: string;
  className?: string;
  icon?: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled || busy}
      onClick={onClick}
      className={`btn-tactile relative overflow-hidden ${className}`}
    >
      {busy && (
        <span
          aria-hidden="true"
          className="animate-progress-sweep pointer-events-none absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-transparent via-[var(--accent-brass)]/35 to-transparent"
        />
      )}
      <span className="relative z-10 inline-flex items-center justify-center gap-1.5">
        {busy ? (
          <>
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-brass)]" />
            <span>{busyLabel}</span>
          </>
        ) : done ? (
          <>
            <Check className="animate-check-pop h-3.5 w-3.5 text-[#79B487]" />
            <span>{doneLabel}</span>
          </>
        ) : (
          <>
            {icon}
            <span>{idleLabel}</span>
          </>
        )}
      </span>
    </button>
  );
});

/**
 * 10) LIQUID HEART — Juicy liquid-burst favorite button for meetings (synced via "starred" tag).
 */
export const LiquidHeartButton = memo(function LiquidHeartButton({
  liked,
  onToggle,
  size = "md",
}: {
  liked: boolean;
  onToggle: () => void;
  size?: "sm" | "md";
}) {
  const [bursting, setBursting] = useState(false);

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!liked) {
      setBursting(true);
      window.setTimeout(() => setBursting(false), 520);
    }
    onToggle();
  };

  const dims = size === "sm" ? "h-6 w-6" : "h-8 w-8";
  const iconDims = size === "sm" ? "h-3 w-3" : "h-3.5 w-3.5";

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-label={liked ? "Remove from favorites" : "Favorite meeting"}
      title={liked ? "Remove from favorites" : "Favorite meeting"}
      className={`btn-tactile relative inline-flex ${dims} shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-white/[0.06] ${
        liked ? "text-[#E04F33]" : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
      }`}
    >
      {bursting && (
        <>
          <span
            aria-hidden="true"
            className="animate-liquid-ring pointer-events-none absolute inset-0 rounded-full border-2 border-[#E04F33]"
          />
          {[0, 60, 120, 180, 240, 300].map((deg) => (
            <span
              key={deg}
              aria-hidden="true"
              className="animate-liquid-drop pointer-events-none absolute h-1 w-1 rounded-full bg-[#E04F33]"
              style={{
                ["--drop-angle" as string]: `${deg}deg`,
              }}
            />
          ))}
        </>
      )}
      <Heart
        className={`${iconDims} transition-transform duration-200 ${
          liked ? "animate-heart-bounce fill-[#E04F33] text-[#E04F33]" : ""
        }`}
      />
    </button>
  );
});
