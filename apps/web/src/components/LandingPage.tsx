import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  BookOpen,
  Check,
  Cloud,
  Code2,
  Download,
  ExternalLink,
  Globe,
  Headphones,
  KeyRound,
  Laptop,
  Mic,
  Monitor,
  PhoneCall,
  Play,
  Radio,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Volume2,
} from "lucide-react";

type VisitorOS = "macos" | "windows" | "android" | "other";
type PreviewStep = 0 | 1 | 2;

interface LandingPageProps {
  onLaunchWebApp: () => void;
}

function detectVisitorOS(): VisitorOS {
  if (typeof navigator === "undefined") return "macos";
  const ua = `${navigator.userAgent} ${navigator.platform || ""}`.toLowerCase();
  if (ua.includes("android")) return "android";
  if (ua.includes("win")) return "windows";
  if (ua.includes("mac")) return "macos";
  return "other";
}

const PREVIEW_STEPS: Array<{
  id: PreviewStep;
  step: string;
  label: string;
  caption: string;
}> = [
  {
    id: 0,
    step: "1",
    label: "Record any call or room",
    caption: "Works on laptop calls, in-person rooms, and Phone, WhatsApp, Discord & Google Meet calls.",
  },
  {
    id: 1,
    step: "2",
    label: "Watch it write clearly",
    caption: "Pick Label Each Speaker or Instant Live Words — always shows live progress and time left.",
  },
  {
    id: 2,
    step: "3",
    label: "Read, listen & sync",
    caption: "Automatic short summary, full audio playback on phone & laptop, and right-click sidebar controls.",
  },
];

/**
 * Calm, continuously alive ambient sound-wave background.
 */
function AmbientAcousticCanvas({ step }: { step: PreviewStep }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const prefersReduced =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let rafId = 0;
    const start = performance.now();

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, Math.floor(rect.width * dpr));
      canvas.height = Math.max(1, Math.floor(rect.height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    const draw = (now: number) => {
      const t = prefersReduced ? 0 : (now - start) / 1000;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      ctx.clearRect(0, 0, w, h);

      const drawWave = (
        color: string,
        amp: number,
        freq: number,
        speed: number,
        yOffset: number,
        phase: number
      ) => {
        ctx.beginPath();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.4;
        for (let x = 0; x <= w; x += 4) {
          const norm = x / Math.max(1, w);
          const env = Math.sin(norm * Math.PI);
          const y =
            yOffset +
            (Math.sin(norm * freq * Math.PI * 2 + t * speed + phase) * 0.65 +
              Math.sin(norm * (freq * 2.15) * Math.PI * 2 - t * speed * 1.4) * 0.35) *
              amp *
              env;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      };

      const energy = step === 0 ? 1.2 : step === 1 ? 0.95 : 0.6;
      drawWave("rgba(217, 155, 82, 0.34)", 20 * energy, 2.3, 1.45, h * 0.52, 0);
      drawWave("rgba(142, 165, 181, 0.24)", 15 * energy, 3.0, -1.1, h * 0.56, 1.8);
      drawWave("rgba(224, 79, 51, 0.14)", 10 * energy, 4.0, 1.9, h * 0.48, 3.3);

      if (!prefersReduced) {
        rafId = requestAnimationFrame(draw);
      }
    };

    rafId = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", resize);
    };
  }, [step]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full"
    />
  );
}

/**
 * Simple 3-Step Visual Walkthrough showing exactly what a real user sees in Fennec.
 */
function SimpleProductWalkthrough() {
  const [step, setStep] = useState<PreviewStep>(0);
  const [subTick, setSubTick] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    setSubTick(0);
    const t1 = window.setTimeout(() => setSubTick(1), 1700);
    const next = window.setTimeout(() => {
      setStep((s) => ((s + 1) % 3) as PreviewStep);
    }, 5600);
    return () => {
      clearTimeout(t1);
      clearTimeout(next);
    };
  }, [step, paused]);

  return (
    <div
      className="relative overflow-hidden rounded-2xl border border-[var(--hairline-strong)] bg-[#12110F] shadow-[inset_0_1px_0_rgba(255,250,240,0.08),0_28px_72px_-24px_rgba(0,0,0,0.88)]"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      {/* Top Simple Tab Strip */}
      <div className="relative z-10 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] bg-[#161412]/90 px-4 py-3 sm:px-5">
        <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--ink-secondary)]">
          <span className="animate-rec-led h-2 w-2 rounded-full bg-[var(--accent-record)]" />
          <span>See how it works</span>
        </div>

        <div className="flex flex-wrap items-center gap-1 rounded-full border border-[var(--hairline)] bg-[#0D0C0B] p-0.5">
          {PREVIEW_STEPS.map((item) => {
            const active = step === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setStep(item.id);
                  setSubTick(1);
                }}
                className={`rounded-full px-3 py-1 text-[11.5px] transition ${
                  active
                    ? "bg-white/[0.12] font-medium text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                }`}
              >
                <span className="mr-1.5 opacity-60">{item.step}.</span>
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Visual Stage */}
      <div className="relative min-h-[295px] px-5 py-7 sm:min-h-[320px] sm:px-9 sm:py-9">
        <AmbientAcousticCanvas step={step} />

        {/* Step 1: Record Any Meeting or Call */}
        {step === 0 && (
          <div key="step0" className="animate-view-enter relative z-10 mx-auto max-w-[660px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 rounded-full border border-[var(--accent-record)]/40 bg-[var(--accent-record-soft)] px-3 py-1 text-[11.5px] font-medium text-[var(--accent-record)]">
                <Radio className="h-3.5 w-3.5" />
                Recording · 14:22
              </span>
              <span className="text-[12px] text-[var(--ink-secondary)]">
                Multilingual · Best on English, Hindi &amp; Telugu
              </span>
            </div>

            <div className="mt-4 space-y-2.5">
              <div className="rounded-xl border border-[var(--hairline)] bg-[#0E0D0C] px-4 py-3">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--accent-brass)]">
                    <span>Speaker 1</span>
                    <Play className="h-2.5 w-2.5 opacity-70" />
                  </span>
                  <span className="text-[var(--ink-muted)]">Click ▷ to hear exact voice</span>
                </div>
                <p className="mt-1 text-[13.5px] text-[var(--ink-primary)]">
                  Right, ban gaya to bhej do re, kal ke liye wait mat karo, matlab bhej de.
                </p>
              </div>

              <div className="rounded-xl border border-[var(--hairline)] bg-[#0E0D0C] px-4 py-3">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[#79B487]">
                    <span>Speaker 2</span>
                    <Play className="h-2.5 w-2.5 opacity-70" />
                  </span>
                  <span className="text-[var(--ink-muted)]">Highlights each word live</span>
                </div>
                <p className="mt-1 text-[13.5px] text-[var(--ink-body)]">
                  <span className="rounded bg-[#7AA7E5]/35 px-1 text-white">Haan</span> bilkul, Pause aur Resume button bhi hai — aur repu morning 10 ki final review ready aipotundi.
                </p>
              </div>

              {subTick >= 1 && (
                <div className="animate-disclosure-in flex flex-wrap items-center justify-between gap-2 rounded-full border border-[var(--hairline-strong)] bg-[#0E0D0C] px-3.5 py-2">
                  <span className="inline-flex items-center gap-2 text-[12px] font-medium text-[var(--ink-primary)]">
                    <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full border-2 border-[#79B487]">
                      <span className="h-1.5 w-1.5 rounded-full bg-[#79B487]" />
                    </span>
                    Pause &amp; Resume anytime
                  </span>
                  <span className="rounded-full bg-white/[0.08] px-2.5 py-0.5 text-[11px] text-[var(--ink-secondary)]">
                    Write a follow-up email
                  </span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Step 2: Two Modes + Live Progress (Never left guessing!) */}
        {step === 1 && (
          <div key="step1" className="animate-view-enter relative z-10 mx-auto max-w-[660px]">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-[var(--accent-brass)]/50 bg-[#0E0D0C] p-4">
                <div className="flex items-center justify-between">
                  <span className="text-[14px] font-medium text-[var(--ink-primary)]">
                    Label Each Speaker
                  </span>
                  <span className="rounded-full bg-white/[0.08] px-2 py-0.5 text-[10.5px] text-[var(--ink-secondary)]">
                    Default
                  </span>
                </div>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                  Separates Speaker 1, Speaker 2, and you. Saves playable audio and works completely offline.
                </p>
              </div>

              <div className="rounded-xl border border-[var(--hairline-strong)] bg-[#0E0D0C] p-4">
                <div className="flex items-center justify-between">
                  <span className="text-[14px] font-medium text-[var(--ink-primary)]">
                    Instant Live Words
                  </span>
                  <span className="rounded-full bg-[var(--accent-brass)]/20 px-2 py-0.5 text-[10.5px] text-[var(--accent-brass)]">
                    All-day
                  </span>
                </div>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                  Shows words live as people talk with zero duplicate calls — built for 7–8 hour days.
                </p>
              </div>
            </div>

            {/* Live Progress Bar Example */}
            <div className="mt-4 rounded-xl border border-[var(--accent-brass)]/40 bg-[#0E0D0C] p-4">
              <div className="flex items-center justify-between gap-2 text-[12.5px] text-[var(--ink-primary)]">
                <span>Step 1 of 2 · Turning your recording into text (3 of 4 parts done)</span>
                <span className="font-mono-tech text-[11px] text-[var(--accent-brass)]">~5s left</span>
              </div>
              <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                <div
                  className="h-full rounded-full bg-[var(--accent-brass)] transition-all duration-700"
                  style={{ width: subTick >= 1 ? "88%" : "62%" }}
                />
              </div>
              <div className="mt-2 flex items-center gap-1.5 text-[11.5px] text-[var(--ink-secondary)]">
                <ShieldCheck className="h-3.5 w-3.5 text-[#79B487]" />
                <span>Saved safely to your device every 5 seconds — safe if battery dies or Wi-Fi drops.</span>
              </div>
            </div>
          </div>
        )}

        {/* Step 3: Summary + Synced Audio Playback on Phone & Laptop */}
        {step === 2 && (
          <div key="step2" className="animate-view-enter relative z-10 mx-auto max-w-[660px]">
            <div className="rounded-xl border border-[var(--hairline-strong)] bg-[#0E0D0C] p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-editorial text-[21px] text-[var(--ink-primary)]">
                  Product Sync &amp; Client Review
                </div>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[#79B487]/35 bg-[#79B487]/10 px-2.5 py-0.5 text-[11px] text-[#79B487]">
                  <Cloud className="h-3 w-3" />
                  Synced · Phone &amp; Laptop
                </span>
              </div>

              <p className="mt-2 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                Short summary written automatically when you press Stop — with optional Full Notes whenever you want chapters, speakers, and decisions.
              </p>

              {/* Synced Audio Player Bar Preview */}
              <div className="mt-4 flex items-center gap-3 rounded-lg border border-[var(--hairline)] bg-white/[0.03] px-3.5 py-2.5">
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--ink-primary)] text-[#0B0A09]">
                  <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
                </span>
                <div className="flex-1">
                  <div className="h-1 w-full rounded-full bg-white/[0.12]">
                    <div className="h-full w-2/5 rounded-full bg-[var(--accent-brass)]" />
                  </div>
                  <div className="mt-1 flex justify-between text-[10.5px] text-[var(--ink-muted)]">
                    <span>Recorded on Phone · Playable right on your Laptop</span>
                    <span>14:22</span>
                  </div>
                </div>
              </div>

              <div className="mt-3.5 grid gap-2 sm:grid-cols-2">
                <div className="rounded-lg border border-[var(--hairline)] bg-white/[0.02] px-3 py-2">
                  <div className="text-[10.5px] font-medium text-[var(--accent-brass)]">Action Item</div>
                  <div className="mt-0.5 text-[12.5px] text-[var(--ink-primary)]">
                    Share release links &amp; notes before 5 PM
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--hairline)] bg-white/[0.02] px-3 py-2">
                  <div className="text-[10.5px] font-medium text-[#79B487]">Next Meeting</div>
                  <div className="mt-0.5 text-[12.5px] text-[var(--ink-primary)]">
                    Final walkthrough tomorrow at 10:00 AM
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Plain-English Caption */}
      <div className="relative z-10 flex items-center justify-between border-t border-[var(--hairline)] bg-[#0F0E0D] px-5 py-2.5 text-[12px] text-[var(--ink-secondary)]">
        <span className="truncate">{PREVIEW_STEPS[step].caption}</span>
        <span className="ml-4 shrink-0 font-mono-tech text-[10px] text-[var(--ink-muted)]">
          {paused ? "PAUSED" : "AUTO"}
        </span>
      </div>
    </div>
  );
}

export function LandingPage({ onLaunchWebApp }: LandingPageProps) {
  const visitorOS = useMemo(() => detectVisitorOS(), []);

  const primaryDownload = useMemo(() => {
    if (visitorOS === "windows") {
      return {
        label: "Download for Windows",
        size: "2.7 MB",
        href: "/downloads/Fennec-Windows-Setup.zip",
        icon: Monitor,
      };
    }
    if (visitorOS === "android") {
      return {
        label: "Download for Android",
        size: "4.7 MB",
        href: "/downloads/Fennec-Android.zip",
        icon: Smartphone,
      };
    }
    return {
      label: "Download for Mac",
      size: "4.3 MB",
      href: "/downloads/Fennec-macOS.zip",
      icon: Laptop,
    };
  }, [visitorOS]);

  const PrimaryIcon = primaryDownload.icon;

  return (
    <div className="relative min-h-screen w-full overflow-x-hidden bg-[#0B0A09] text-[var(--ink-primary)]">
      {/* Subtle Film Grain + Vignette */}
      {/* Subtle watermark underlay */}
      <div className="landing-vignette pointer-events-none fixed inset-0 z-0" aria-hidden="true" />

      {/* Full-Website Fennec Logo Ambient Underlay */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-0 flex items-center justify-center overflow-hidden"
      >
        <img
          src="/fennec-logo.png"
          alt=""
          className="animate-logo-underlay h-[82vh] w-[82vh] max-w-none select-none object-contain"
          style={{
            maskImage: "radial-gradient(circle at center, black 35%, transparent 78%)",
            WebkitMaskImage: "radial-gradient(circle at center, black 35%, transparent 78%)",
          }}
        />
      </div>

      {/* Top Navigation */}
      <header className="relative z-20 mx-auto flex max-w-[1040px] items-center justify-between px-5 py-5 sm:px-8">
        <a
          href="/"
          className="flex items-center gap-2.5 text-[var(--ink-primary)] transition hover:opacity-90"
        >
          <img src="/fennec-logo.png" alt="Fennec" className="h-7 w-7 object-contain" />
          <span className="font-mono-tech text-[13px] font-medium tracking-[0.08em]">FENNEC</span>
          <span className="hidden rounded-full border border-[var(--hairline-strong)] px-2.5 py-0.5 text-[10.5px] text-[var(--ink-secondary)] sm:inline">
            Open Source · MIT
          </span>
        </a>

        <nav className="flex items-center gap-3 sm:gap-5">
          <a
            href="#features"
            className="hidden text-[13px] text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)] sm:inline"
          >
            How it works
          </a>
          <a
            href="#downloads"
            className="hidden text-[13px] text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)] sm:inline"
          >
            Download
          </a>
          <a
            href="#guide"
            className="hidden text-[13px] text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)] sm:inline"
          >
            Setup
          </a>
          <a
            href="https://github.com/sai1169/fennec"
            target="_blank"
            rel="noopener noreferrer"
            className="hidden items-center gap-1.5 text-[13px] text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)] sm:inline-flex"
          >
            <Code2 className="h-3.5 w-3.5 text-[var(--accent-brass)]" />
            <span>GitHub</span>
          </a>
          <button
            type="button"
            onClick={onLaunchWebApp}
            className="flex items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-white/[0.05] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--ink-primary)] transition hover:bg-white/[0.11]"
          >
            <Globe className="h-3.5 w-3.5 text-[var(--accent-brass)]" />
            <span>Open Web App</span>
          </button>
        </nav>
      </header>

      <main className="relative z-10 mx-auto max-w-[1040px] px-5 pt-8 pb-24 sm:px-8 sm:pt-14">
        {/* Hero */}
        <section className="relative mx-auto max-w-[780px] text-center">
          <div className="animate-stagger-1 inline-flex items-center gap-2 rounded-full border border-[var(--hairline-strong)] bg-[#141311]/90 px-3.5 py-1 text-[11.5px] text-[var(--ink-secondary)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-record)]" />
            <span>Open-source &amp; free · All-day meetings, calls &amp; in-person talks</span>
          </div>

          <h1 className="animate-mask-wipe mt-6 font-editorial text-[42px] font-normal leading-[1.07] tracking-[-0.025em] text-[var(--ink-primary)] sm:text-[62px]">
            Capture every moment.
            <br />
            <span className="brand-gold-text">Record every day.</span>
          </h1>

          <p className="animate-mask-wipe-delay-1 mx-auto mt-5 max-w-[590px] text-[16px] leading-relaxed text-[var(--ink-secondary)] sm:text-[17.5px]">
            Your open-source, private meeting recorder for{" "}
            <span className="text-[var(--ink-primary)]">online calls and real-life conversations</span>.
            Fennec supports many languages (currently tuned best for Indian languages like English, Hindi, and Telugu), writes down who said what, creates a short summary when you stop, and syncs both notes and audio between your phone and laptop.
          </p>

          {/* Primary CTAs */}
          <div className="animate-mask-wipe-delay-2 mt-8 flex flex-wrap items-center justify-center gap-3">
            <a
              href={primaryDownload.href}
              download
              className="glint-sweep relative inline-flex items-center gap-2.5 overflow-hidden rounded-xl bg-[var(--ink-primary)] px-5 py-3 text-[14px] font-semibold text-[#0B0A09] shadow-[0_12px_32px_rgba(0,0,0,0.6)] transition hover:opacity-92 active:scale-[0.99]"
            >
              <PrimaryIcon className="h-4 w-4" />
              <span>{primaryDownload.label}</span>
              <span className="text-[11.5px] font-normal opacity-65">({primaryDownload.size})</span>
            </a>

            <button
              type="button"
              onClick={onLaunchWebApp}
              className="inline-flex items-center gap-2 rounded-xl border border-[var(--hairline-strong)] bg-[#151412]/90 px-5 py-3 text-[14px] font-medium text-[var(--ink-primary)] transition hover:border-[var(--ink-secondary)] hover:bg-white/[0.06] active:scale-[0.99]"
            >
              <Play className="h-3.5 w-3.5 text-[var(--accent-brass)]" />
              <span>Try in Browser</span>
            </button>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-center gap-3 text-[12px] text-[var(--ink-muted)]">
            <a
              href="#downloads"
              className="underline decoration-white/20 underline-offset-4 hover:text-[var(--ink-secondary)]"
            >
              See all 4 downloads
            </a>
            <span>·</span>
            <a
              href="#guide"
              className="underline decoration-white/20 underline-offset-4 hover:text-[var(--ink-secondary)]"
            >
              2-minute setup guide
            </a>
            <span>·</span>
            <a
              href="https://github.com/sai1169/fennec"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 underline decoration-white/20 underline-offset-4 hover:text-[var(--ink-secondary)]"
            >
              <span>Open source on GitHub</span>
              <ArrowUpRight className="h-3 w-3" />
            </a>
          </div>
        </section>

        {/* Simple Interactive 3-Step Visual Preview */}
        <section className="animate-stagger-3 mt-12 sm:mt-14">
          <SimpleProductWalkthrough />
          <div className="mt-2.5 flex justify-end">
            <span className="font-mono-tech text-[10px] tracking-[0.05em] text-[var(--ink-muted)]">
              * Record all day, every day — With as many API keys as possible.
            </span>
          </div>
        </section>

        {/* Plain-English Feature Overview (How Everything Works) */}
        <section id="features" className="mt-20 scroll-mt-10">
          <div className="border-b border-[var(--hairline)] pb-4">
            <div className="font-mono-tech text-[10.5px] tracking-[0.16em] text-[var(--accent-brass)]">
              EVERYTHING BUILT IN
            </div>
            <h2 className="mt-1.5 font-editorial text-[30px] font-normal tracking-[-0.02em] text-[var(--ink-primary)] sm:text-[36px]">
              Simple to use. Built for real life.
            </h2>
          </div>

          <div className="mt-7 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <div className="rounded-2xl border border-[var(--hairline)] bg-[#12110F] p-5">
              <PhoneCall className="h-4 w-4 text-[var(--accent-record)]" />
              <h3 className="mt-3 text-[15.5px] font-medium text-[var(--ink-primary)]">
                Laptop &amp; Phone Calls
              </h3>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                Automatically detects calls on Mac, Windows, and Android — Discord, Google Meet, WhatsApp, Zoom, and regular phone calls.
              </p>
            </div>

            <div className="rounded-2xl border border-[var(--hairline)] bg-[#12110F] p-5">
              <Headphones className="h-4 w-4 text-[var(--accent-brass)]" />
              <h3 className="mt-3 text-[15.5px] font-medium text-[var(--ink-primary)]">
                In-Person Rooms &amp; Screen-Off
              </h3>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                Set your phone on a table or lock it in your pocket. Boosts quiet voices across the room and works with Bluetooth headsets.
              </p>
            </div>

            <div className="rounded-2xl border border-[var(--hairline)] bg-[#12110F] p-5">
              <Sparkles className="h-4 w-4 text-[#79B487]" />
              <h3 className="mt-3 text-[15.5px] font-medium text-[var(--ink-primary)]">
                Two Simple Writing Modes
              </h3>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                Pick <strong className="text-[var(--ink-primary)]">Label Each Speaker</strong> for Speaker 1/2/3 notes, or{" "}
                <strong className="text-[var(--ink-primary)]">Instant Live Words</strong> to watch text appear live all day.
              </p>
            </div>

            <div className="rounded-2xl border border-[var(--hairline)] bg-[#12110F] p-5">
              <Volume2 className="h-4 w-4 text-[var(--accent-brass)]" />
              <h3 className="mt-3 text-[15.5px] font-medium text-[var(--ink-primary)]">
                Exact-Voice Playback &amp; Sync
              </h3>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                Tap ▷ next to any speaker bubble — or click any word — to hear that exact voice on phone or laptop, with live word highlighting.
              </p>
            </div>

            <div className="rounded-2xl border border-[var(--hairline)] bg-[#12110F] p-5">
              <ShieldCheck className="h-4 w-4 text-[#79B487]" />
              <h3 className="mt-3 text-[15.5px] font-medium text-[var(--ink-primary)]">
                Pause, Resume &amp; Power-Off Safe
              </h3>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                Pause and resume mid-meeting — or resume any past meeting later. Auto-saves every 5 seconds so offline drops or dead batteries never lose audio.
              </p>
            </div>

            <div className="rounded-2xl border border-[var(--hairline)] bg-[#12110F] p-5">
              <Check className="h-4 w-4 text-[var(--ink-primary)]" />
              <h3 className="mt-3 text-[15.5px] font-medium text-[var(--ink-primary)]">
                Calm Tabs &amp; Instant Actions
              </h3>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                Clean My thoughts, Transcript &amp; Summary tabs, right-click sidebar controls, plus 1-click follow-up emails and action items.
              </p>
            </div>
          </div>

          {/* Quiet Side-Tool Mention for Voice Typing */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hairline)] bg-white/[0.02] px-4 py-3 text-[12.5px] text-[var(--ink-secondary)]">
            <div className="flex items-center gap-2.5">
              <Mic className="h-3.5 w-3.5 shrink-0 text-[var(--accent-brass)]" />
              <span>
                <strong className="text-[var(--ink-primary)]">Also included on the side:</strong> Quick Voice Typing — press{" "}
                <code className="font-mono-tech text-[11.5px] text-[var(--ink-primary)]">⌥ Space</code> /{" "}
                <code className="font-mono-tech text-[11.5px] text-[var(--ink-primary)]">Alt+Space</code> to speak and paste clean text into any app.
              </span>
            </div>
          </div>
        </section>

        {/* Downloads — All 4 Platforms */}
        <section id="downloads" className="mt-20 scroll-mt-10">
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--hairline)] pb-4">
            <div>
              <div className="font-mono-tech text-[10.5px] tracking-[0.16em] text-[var(--accent-brass)]">
                DOWNLOAD FENNEC
              </div>
              <h2 className="mt-1.5 font-editorial text-[30px] font-normal tracking-[-0.02em] text-[var(--ink-primary)] sm:text-[36px]">
                Free &amp; open-source on every device.
              </h2>
            </div>
            <p className="max-w-[360px] text-[13px] text-[var(--ink-secondary)]">
              Every app includes a friendly guided setup when you first open it — ready in 2 minutes.
            </p>
          </div>

          <div className="mt-7 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {/* macOS */}
            <div
              className={`surface-card flex flex-col justify-between rounded-2xl border bg-[#12110F] p-5 ${
                visitorOS === "macos"
                  ? "border-[var(--accent-brass)]/50 bg-[#161411]/92"
                  : "border-[var(--hairline-strong)] bg-[#12110F]/90"
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <Laptop className="h-5 w-5 text-[var(--accent-brass)]" />
                  <span className="font-mono-tech text-[10.5px] text-[var(--ink-muted)]">4.3 MB</span>
                </div>
                <h3 className="mt-4 text-[17px] font-medium text-[var(--ink-primary)]">Mac</h3>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                  Records your mic + call audio automatically (no extra plugins needed). Detects Discord, Meet, WhatsApp &amp; Zoom.
                </p>
              </div>
              <a
                href="/downloads/Fennec-macOS.zip"
                download
                className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--ink-primary)] px-3.5 py-2.5 text-[12.5px] font-semibold text-[#0B0A09] transition hover:opacity-90"
              >
                <Download className="h-3.5 w-3.5" />
                Download Mac
              </a>
            </div>

            {/* Windows */}
            <div
              className={`surface-card flex flex-col justify-between rounded-2xl border bg-[#12110F] p-5 ${
                visitorOS === "windows"
                  ? "border-[var(--accent-brass)]/50 bg-[#161411]/92"
                  : "border-[var(--hairline-strong)] bg-[#12110F]/90"
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <Monitor className="h-5 w-5 text-[var(--accent-brass)]" />
                  <span className="font-mono-tech text-[10.5px] text-[var(--ink-muted)]">2.7 MB</span>
                </div>
                <h3 className="mt-4 text-[17px] font-medium text-[var(--ink-primary)]">
                  Windows
                </h3>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                  Windows 10 &amp; 11 installer. Captures computer call audio + microphone directly with zero extra setup.
                </p>
              </div>
              <a
                href="/downloads/Fennec-Windows-Setup.zip"
                download
                className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--ink-primary)] px-3.5 py-2.5 text-[12.5px] font-semibold text-[#0B0A09] transition hover:opacity-90"
              >
                <Download className="h-3.5 w-3.5" />
                Download Windows
              </a>
            </div>

            {/* Android */}
            <div
              className={`surface-card flex flex-col justify-between rounded-2xl border bg-[#12110F] p-5 ${
                visitorOS === "android"
                  ? "border-[var(--accent-brass)]/50 bg-[#161411]/92"
                  : "border-[var(--hairline-strong)] bg-[#12110F]/90"
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <Smartphone className="h-5 w-5 text-[var(--accent-brass)]" />
                  <span className="font-mono-tech text-[10.5px] text-[var(--ink-muted)]">4.7 MB</span>
                </div>
                <h3 className="mt-4 text-[17px] font-medium text-[var(--ink-primary)]">
                  Android
                </h3>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                  Built for in-person meetings + Phone, WhatsApp, Discord &amp; Meet calls. Screen-off safe and syncs audio to your PC.
                </p>
              </div>
              <a
                href="/downloads/Fennec-Android.zip"
                download
                className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--ink-primary)] px-3.5 py-2.5 text-[12.5px] font-semibold text-[#0B0A09] transition hover:opacity-90"
              >
                <Download className="h-3.5 w-3.5" />
                Download Android
              </a>
            </div>

            {/* Web App */}
            <div className="surface-card flex flex-col justify-between rounded-2xl border border-[var(--hairline-strong)] bg-[#12110F] p-5">
              <div>
                <div className="flex items-center justify-between">
                  <Globe className="h-5 w-5 text-[#79B487]" />
                  <span className="font-mono-tech text-[10.5px] text-[#79B487]">NO INSTALL</span>
                </div>
                <h3 className="mt-4 text-[17px] font-medium text-[var(--ink-primary)]">Web App</h3>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                  Use Fennec right in Chrome or Safari to record, read your synced meetings, or listen to phone audio from any computer.
                </p>
              </div>
              <button
                type="button"
                onClick={onLaunchWebApp}
                className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl border border-[var(--hairline-strong)] bg-white/[0.06] px-3.5 py-2.5 text-[12.5px] font-medium text-[var(--ink-primary)] transition hover:bg-white/[0.12]"
              >
                <Play className="h-3.5 w-3.5 text-[#79B487]" />
                Open Web App
              </button>
            </div>
          </div>
        </section>

        {/* Ultra-Simple 3-Step Setup Guide */}
        <section id="guide" className="mt-20 scroll-mt-10">
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--hairline)] pb-4">
            <div>
              <div className="flex items-center gap-2 font-mono-tech text-[10.5px] tracking-[0.16em] text-[var(--accent-brass)]">
                <BookOpen className="h-3.5 w-3.5" />
                QUICK SETUP GUIDE
              </div>
              <h2 className="mt-1.5 font-editorial text-[30px] font-normal tracking-[-0.02em] text-[var(--ink-primary)] sm:text-[36px]">
                Ready in 3 simple steps.
              </h2>
            </div>
            <span className="text-[12px] text-[var(--ink-muted)]">
              No credit card · No subscription · Your data stays yours
            </span>
          </div>

          <div className="mt-7 grid gap-4 md:grid-cols-3">
            {/* Step 1 */}
            <div className="rounded-2xl border border-[var(--hairline-strong)] bg-[#12110F] p-5">
              <div className="flex items-center justify-between">
                <span className="font-mono-tech text-[11px] tracking-[0.12em] text-[var(--accent-brass)]">
                  STEP 1 · INSTALL
                </span>
                <Download className="h-4 w-4 text-[var(--ink-muted)]" />
              </div>
              <h3 className="mt-2.5 text-[17px] font-medium text-[var(--ink-primary)]">
                Unzip &amp; open the app
              </h3>
              <ul className="mt-3 space-y-2 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                <li>
                  <strong className="text-[var(--ink-primary)]">Mac:</strong> Unzip → open DMG → drag Fennec to Applications. First time: right-click → Open.
                </li>
                <li>
                  <strong className="text-[var(--ink-primary)]">Windows:</strong> Unzip → run installer → click <em>More info → Run anyway</em> if asked.
                </li>
                <li>
                  <strong className="text-[var(--ink-primary)]">Android:</strong> Unzip → tap APK to install. Set <em>Battery → Unrestricted</em> for all-day screen-off recording.
                </li>
              </ul>
            </div>

            {/* Step 2 */}
            <div className="rounded-2xl border border-[var(--hairline-strong)] bg-[#12110F] p-5">
              <div className="flex items-center justify-between">
                <span className="font-mono-tech text-[11px] tracking-[0.12em] text-[var(--accent-brass)]">
                  STEP 2 · FREE KEY
                </span>
                <KeyRound className="h-4 w-4 text-[var(--ink-muted)]" />
              </div>
              <h3 className="mt-2.5 text-[17px] font-medium text-[var(--ink-primary)]">
                Paste 1 free Google Gemini key
              </h3>
              <p className="mt-2.5 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                Fennec stays 100% free by using your own free Google key. Create one in 30 seconds and paste it during setup:
              </p>
              <a
                href="https://aistudio.google.com/apikey"
                target="_blank"
                rel="noopener noreferrer"
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-brass)]/40 bg-[var(--accent-brass-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-brass)] hover:brightness-110"
              >
                Get free Gemini key
                <ExternalLink className="h-3 w-3" />
              </a>
              <p className="mt-3 text-[12px] leading-relaxed text-[var(--ink-muted)]">
                Recording 7–8 hours a day? Tap <strong className="text-[var(--ink-secondary)]">+ Add Key</strong> in Settings anytime to add more free keys — Fennec rotates across them automatically.
              </p>
            </div>

            {/* Step 3 */}
            <div className="rounded-2xl border border-[var(--hairline-strong)] bg-[#12110F] p-5">
              <div className="flex items-center justify-between">
                <span className="font-mono-tech text-[11px] tracking-[0.12em] text-[#79B487]">
                  STEP 3 · OPTIONAL SYNC
                </span>
                <Cloud className="h-4 w-4 text-[var(--ink-muted)]" />
              </div>
              <h3 className="mt-2.5 text-[17px] font-medium text-[var(--ink-primary)]">
                Stay local, or sync Phone &amp; Laptop
              </h3>
              <p className="mt-2.5 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                You can skip sync completely and keep everything on one device.
              </p>
              <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                Want your phone notes &amp; audio on your laptop? Connect your own free{" "}
                <a
                  href="https://console.firebase.google.com/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[var(--ink-primary)] underline decoration-white/25 underline-offset-2"
                >
                  Firebase project
                </a>{" "}
                once, then tap <strong className="text-[var(--ink-primary)]">Copy Link Code</strong> and sign in with Google on your other device.
              </p>
            </div>
          </div>
        </section>
      </main>

      {/* Clean Footer */}
      <footer className="relative z-10 border-t border-[var(--hairline)] bg-[#0A0908]">
        <div className="mx-auto flex max-w-[1040px] flex-col items-center justify-between gap-4 px-5 py-8 sm:flex-row sm:px-8">
          <div className="flex items-center gap-2.5 text-[12.5px] text-[var(--ink-muted)]">
            <img src="/fennec-logo.png" alt="Fennec" className="h-4 w-4 opacity-80" />
            <span className="font-mono-tech text-[11px] tracking-[0.06em] text-[var(--ink-secondary)]">
              FENNEC
            </span>
            <span>·</span>
            <span>Open-source meeting &amp; call recorder (MIT)</span>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-5 text-[13px]">
            <a
              href="#guide"
              className="text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
            >
              Setup Guide
            </a>
            <a
              href="https://github.com/sai1169/fennec"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
            >
              <Code2 className="h-3.5 w-3.5 text-[var(--accent-brass)]" />
              <span>GitHub</span>
            </a>
            <button
              type="button"
              onClick={onLaunchWebApp}
              className="text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
            >
              Web App
            </button>
            <a
              href="https://www.linkedin.com/in/ramakanthk/"
              target="_blank"
              rel="noopener noreferrer"
              className="group inline-flex items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-white/[0.03] px-3.5 py-1.5 text-[12.5px] text-[var(--ink-primary)] transition hover:border-[var(--accent-brass)]/60 hover:bg-[var(--accent-brass-soft)]"
            >
              <span>Built by Ramakanth</span>
              <ArrowUpRight className="h-3.5 w-3.5 text-[var(--accent-brass)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
