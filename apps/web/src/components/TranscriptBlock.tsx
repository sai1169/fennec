import { useEffect, useRef, useState, type ReactNode } from "react";

/** Lines per block. Small enough to draw instantly, large enough to keep the block count low. */
export const TRANSCRIPT_BLOCK_SIZE = 30;
const ESTIMATED_LINE_PX = 94;
/** How far beyond the visible area lines are drawn ahead of time. */
const DRAW_AHEAD_PX = 1200;

function scrollParent(node: HTMLElement): HTMLElement | null {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(el).overflowY)) return el;
  }
  return null;
}

/**
 * Draws a group of transcript lines only while it is near the screen. An all-day meeting has
 * thousands of lines, and drawing them all at once freezes the page for seconds.
 */
export function TranscriptBlock({
  lineCount,
  pinned,
  initiallyVisible,
  render,
}: {
  lineCount: number;
  /** Keeps the block drawn off-screen, for the line being played or edited. */
  pinned: boolean;
  initiallyVisible: boolean;
  render: () => ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const measured = useRef<{ height: number; lines: number } | null>(null);
  const [near, setNear] = useState(initiallyVisible);
  const draw = near || pinned;

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting && node.dataset.drawn === "true") {
          measured.current = {
            height: entry.boundingClientRect.height,
            lines: Number(node.dataset.lines),
          };
        }
        setNear(entry.isIntersecting);
      },
      { root: scrollParent(node), rootMargin: `${DRAW_AHEAD_PX}px 0px` }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const perLine = measured.current
    ? measured.current.height / Math.max(1, measured.current.lines)
    : ESTIMATED_LINE_PX;
  return (
    <div
      ref={ref}
      data-drawn={draw}
      data-lines={lineCount}
      className="space-y-4"
      style={draw ? undefined : { height: Math.round(perLine * lineCount) }}
    >
      {draw ? render() : null}
    </div>
  );
}
