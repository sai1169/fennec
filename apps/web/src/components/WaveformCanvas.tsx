import { memo, useEffect, useRef } from "react";
import type { AudioLevels } from "@voicelog/core";
import { getAudioLevels } from "../adapters/audioLevelsBus";

interface WaveformCanvasProps {
  active: boolean;
  levels?: AudioLevels;
  dualChannel: boolean;
  width?: number;
  height?: number;
}

/**
 * Retina hardware tape oscilloscope.
 * Reads 10Hz audio levels directly from audioLevelsBus (zero React re-renders in App.tsx)
 * and renders smoothly at ~30fps only while actively recording.
 */
export const WaveformCanvas = memo(function WaveformCanvas({
  active,
  levels,
  dualChannel,
  width = 168,
  height = 28,
}: WaveformCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const levelsPropRef = useRef<AudioLevels | undefined>(levels);
  const historyRef = useRef<Array<{ me: number; others: number }>>(
    Array.from({ length: 42 }, () => ({ me: 0, others: 0 }))
  );

  useEffect(() => {
    levelsPropRef.current = levels;
  }, [levels]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let rafId = 0;
    let lastDrawMs = 0;
    let lastSampleMs = 0;

    const draw = (now: number) => {
      if (active && lastDrawMs !== 0 && now - lastDrawMs < 33) {
        rafId = requestAnimationFrame(draw);
        return;
      }
      lastDrawMs = now;

      ctx.clearRect(0, 0, width, height);
      const midY = Math.round(height / 2) + 0.5;

      // Baseline rule
      ctx.strokeStyle = active ? "rgba(244, 238, 225, 0.14)" : "rgba(244, 238, 225, 0.09)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(width, midY);
      ctx.stroke();

      if (!active) {
        // Subtle hardware calibration ticks when resting
        ctx.fillStyle = "rgba(244, 238, 225, 0.16)";
        for (let i = 0; i < 9; i++) {
          const x = Math.round((i / 8) * (width - 2)) + 1;
          ctx.fillRect(x, midY - 2, 1, 4);
        }
        return;
      }

      if (now - lastSampleMs >= 70) {
        lastSampleMs = now;
        const curr = levelsPropRef.current ?? getAudioLevels();
        const hist = historyRef.current;
        hist.shift();
        hist.push({
          me: Math.min(1, Math.max(0.04, curr.me)),
          others: dualChannel ? Math.min(1, Math.max(0.03, curr.others)) : 0,
        });
      }

      const hist = historyRef.current;
      const count = hist.length;
      const step = width / count;
      const barW = Math.max(1.5, step - 2);
      const maxH = height / 2 - 2;

      for (let i = 0; i < count; i++) {
        const x = i * step + 1;
        const ageAlpha = 0.25 + (i / count) * 0.75;
        const sample = hist[i];

        // Upward bar: Me (warm alabaster shifting to vermilion on peaks)
        const meH = Math.max(1.5, sample.me * maxH);
        ctx.fillStyle =
          sample.me > 0.65
            ? `rgba(224, 79, 51, ${ageAlpha})`
            : `rgba(242, 239, 233, ${ageAlpha * 0.9})`;
        ctx.fillRect(x, midY - meH - 0.5, barW, meH);

        // Downward bar: Others (muted slate blue) when in Meeting dual-channel mode, else gentle mirror
        const otherVal = dualChannel ? sample.others : sample.me * 0.45;
        const otherH = Math.max(1, otherVal * maxH);
        ctx.fillStyle = dualChannel
          ? `rgba(142, 165, 181, ${ageAlpha * 0.9})`
          : `rgba(242, 239, 233, ${ageAlpha * 0.25})`;
        ctx.fillRect(x, midY + 0.5, barW, otherH);
      }

      rafId = requestAnimationFrame(draw);
    };

    if (!active) {
      historyRef.current = Array.from({ length: 42 }, () => ({ me: 0, others: 0 }));
      draw(0);
      return;
    }

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, [active, dualChannel, width, height]);

  return (
    <canvas
      ref={canvasRef}
      style={{ width: `${width}px`, height: `${height}px` }}
      className="block shrink-0"
      aria-hidden="true"
    />
  );
});
