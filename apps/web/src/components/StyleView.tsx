import { Code2, Mail, MessageCircle, MessagesSquare, SlidersHorizontal } from "lucide-react";
import {
  DEFAULT_STYLE_PROFILES,
  type AppStyleCategory,
  type StyleProfileMap,
  type WritingTone,
} from "@voicelog/core";

interface StyleViewProps {
  styles: StyleProfileMap;
  onChangeStyles: (next: StyleProfileMap) => void;
}

const TONE_OPTIONS: Array<{ id: WritingTone; label: string; sample: string }> = [
  {
    id: "very_casual",
    label: "Very Casual",
    sample: "hey can we move the call to 4? running a bit late",
  },
  {
    id: "casual",
    label: "Casual",
    sample: "Hey, can we move the call to 4 PM? Running a bit late.",
  },
  {
    id: "balanced",
    label: "Balanced",
    sample: "Hi, could we move the call to 4:00 PM? I'm running slightly behind.",
  },
  {
    id: "formal",
    label: "Formal",
    sample: "Hi team, would it be possible to reschedule our call to 4:00 PM? Apologies for the delay.",
  },
  {
    id: "technical",
    label: "Technical",
    sample: "Rescheduling sync to 16:00 — wrapping up `macos_native.m` CoreAudio checks first.",
  },
];

const CATEGORIES: Array<{
  id: AppStyleCategory;
  title: string;
  apps: string;
  icon: typeof MessageCircle;
}> = [
  {
    id: "personalMessages",
    title: "Personal Messages",
    apps: "WhatsApp, Messages, Telegram, Signal",
    icon: MessageCircle,
  },
  {
    id: "workMessages",
    title: "Work Chat",
    apps: "Slack, Discord, Microsoft Teams",
    icon: MessagesSquare,
  },
  {
    id: "email",
    title: "Email",
    apps: "Gmail, Apple Mail, Superhuman, Outlook",
    icon: Mail,
  },
  {
    id: "code",
    title: "Code & Terminal",
    apps: "Cursor, VS Code, Xcode, Terminal, Warp, Antigravity",
    icon: Code2,
  },
  {
    id: "other",
    title: "Other Apps & Browsers",
    apps: "Notion, Google Docs, Chrome, Arc, Linear",
    icon: SlidersHorizontal,
  },
];

export function StyleView({ styles, onChangeStyles }: StyleViewProps) {
  const merged = { ...DEFAULT_STYLE_PROFILES, ...styles };

  const setTone = (cat: AppStyleCategory, tone: WritingTone) => {
    onChangeStyles({ ...merged, [cat]: tone });
  };

  return (
    <div className="h-full overflow-y-auto px-6 pt-8 pb-36 sm:px-10">
      <div className="mx-auto max-w-[840px]">
        <div className="font-mono-tech text-[10.5px] tracking-[0.16em] text-[var(--ink-muted)]">
          STYLE · APP-AWARE VOICE FORMATTING
        </div>
        <h1 className="font-editorial mt-2 text-[32px] font-normal tracking-[-0.02em] text-[var(--ink-primary)]">
          Writing Style by App
        </h1>
        <p className="mt-1.5 text-[13px] text-[var(--ink-secondary)]">
          Fennec automatically detects your active macOS app (`lsappinfo`) and applies the exact tone
          you choose below before inserting text.
        </p>

        <div className="mt-7 space-y-4">
          {CATEGORIES.map((cat) => {
            const Icon = cat.icon;
            const currentTone = merged[cat.id];
            const activeSample = TONE_OPTIONS.find((t) => t.id === currentTone)?.sample ?? "";

            return (
              <div
                key={cat.id}
                className="rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--hairline-strong)] bg-[#0D0C0B] text-[#D99B52]">
                      <Icon className="h-4 w-4" />
                    </div>
                    <div>
                      <div className="text-[14.5px] font-medium text-[var(--ink-primary)]">
                        {cat.title}
                      </div>
                      <div className="text-[11.5px] text-[var(--ink-muted)]">{cat.apps}</div>
                    </div>
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap gap-2">
                  {TONE_OPTIONS.map((opt) => {
                    const selected = currentTone === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setTone(cat.id, opt.id)}
                        className={`rounded-lg border px-3 py-1.5 text-[12px] transition ${
                          selected
                            ? "border-[#D99B52] bg-[#D99B52]/15 font-medium text-[#F5DFB8]"
                            : "border-[var(--hairline)] bg-transparent text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)] hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                <div className="mt-3.5 rounded-lg border border-[var(--hairline)] bg-[#0D0C0B] px-3.5 py-2.5 text-[12.5px] text-[var(--ink-body)]">
                  <span className="font-mono-tech mr-2 text-[10px] text-[var(--ink-muted)]">
                    PREVIEW
                  </span>
                  &ldquo;{activeSample}&rdquo;
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
