import { useEffect, useMemo, useState } from "react";
import {
  BarChart3,
  BookA,
  FileText,
  Home,
  MessageSquareText,
  Mic,
  NotebookPen,
  Palette,
  Radio,
  Scissors,
  Search,
  Settings,
  Wand2,
  Zap,
} from "lucide-react";
import type { RecordingSession } from "@voicelog/core";
import type { SidebarTabId } from "./SidebarRail";

interface CommandItem {
  id: string;
  group: "Actions" | "Navigate" | "Tools" | "Meetings";
  label: string;
  hint?: string;
  icon: typeof Home;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  isRecording: boolean;
  isDictating: boolean;
  sessions: RecordingSession[];
  onSelectTab: (tab: SidebarTabId) => void;
  onOpenSession: (sessionId: string) => void;
  onToggleRecording: () => void;
  onToggleDictation: () => void;
  onOpenSettings: (tab?: "providers" | "firebase" | "desktop") => void;
}

export function CommandPalette({
  open,
  onClose,
  isRecording,
  isDictating,
  sessions,
  onSelectTab,
  onOpenSession,
  onToggleRecording,
  onToggleDictation,
  onOpenSettings,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIdx(0);
    }
  }, [open]);

  const modKey =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)
      ? "⌘"
      : "Ctrl+";

  const items = useMemo<CommandItem[]>(() => {
    const base: CommandItem[] = [
      {
        id: "act-record",
        group: "Actions",
        label: isRecording ? "Stop Meeting Recording" : "Start Recording Meeting",
        hint: `${modKey}⇧R`,
        icon: Radio,
        run: () => onToggleRecording(),
      },
      {
        id: "act-dictate",
        group: "Actions",
        label: isDictating ? "Finish Dictation" : "Start Quick Dictation",
        hint: modKey === "⌘" ? "⌥ Space" : "Alt+Space",
        icon: Mic,
        run: () => onToggleDictation(),
      },
      {
        id: "act-settings",
        group: "Actions",
        label: "Open Preferences (Keys, Sync & Customize)",
        hint: `${modKey},`,
        icon: Settings,
        run: () => onOpenSettings("providers"),
      },
      {
        id: "act-customize",
        group: "Actions",
        label: "Customize Appearance, Accent & Pinned Tools",
        icon: Palette,
        run: () => onOpenSettings("desktop"),
      },
      { id: "nav-home", group: "Navigate", label: "Home", icon: Home, run: () => onSelectTab("home") },
      {
        id: "nav-timeline",
        group: "Navigate",
        label: "Meetings & Notetaker",
        icon: FileText,
        run: () => onSelectTab("timeline"),
      },
      {
        id: "nav-qa",
        group: "Navigate",
        label: "Ask AI Across Notes",
        icon: MessageSquareText,
        run: () => onSelectTab("qa"),
      },
      {
        id: "nav-insights",
        group: "Navigate",
        label: "Usage & API Quota Tracker",
        icon: BarChart3,
        run: () => onSelectTab("insights"),
      },
      {
        id: "tool-dictionary",
        group: "Tools",
        label: "Dictionary (Custom Words & Telugu/Hindi Spellings)",
        icon: BookA,
        run: () => onSelectTab("dictionary"),
      },
      {
        id: "tool-snippets",
        group: "Tools",
        label: "Voice Snippets",
        icon: Scissors,
        run: () => onSelectTab("snippets"),
      },
      {
        id: "tool-style",
        group: "Tools",
        label: "App-Aware Writing Styles",
        icon: Palette,
        run: () => onSelectTab("style"),
      },
      {
        id: "tool-transform",
        group: "Tools",
        label: "AI Transform",
        icon: Wand2,
        run: () => onSelectTab("transform"),
      },
      {
        id: "tool-scratchpad",
        group: "Tools",
        label: "Scratchpad Notes",
        icon: NotebookPen,
        run: () => onSelectTab("scratchpad"),
      },
      {
        id: "tool-dictations",
        group: "Tools",
        label: "Dictation Lab & History",
        icon: Zap,
        run: () => onSelectTab("dictations"),
      },
    ];

    const meetingItems: CommandItem[] = sessions
      .filter((s) => s.mode !== "dictation")
      .slice(0, 12)
      .map((s) => ({
        id: `sess-${s.id}`,
        group: "Meetings",
        label: s.title,
        hint: new Date(s.startedAt).toLocaleDateString([], { month: "short", day: "numeric" }),
        icon: FileText,
        run: () => onOpenSession(s.id),
      }));

    const all = [...base, ...meetingItems];
    const q = query.trim().toLowerCase();
    if (!q) return all.slice(0, 14);
    return all.filter(
      (it) =>
        it.label.toLowerCase().includes(q) ||
        it.group.toLowerCase().includes(q) ||
        (it.hint && it.hint.toLowerCase().includes(q))
    );
  }, [
    isRecording,
    isDictating,
    sessions,
    query,
    onSelectTab,
    onOpenSession,
    onToggleRecording,
    onToggleDictation,
    onOpenSettings,
  ]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIdx((i) => (items.length ? (i + 1) % items.length : 0));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIdx((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
      } else if (e.key === "Enter" && items[selectedIdx]) {
        e.preventDefault();
        items[selectedIdx].run();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, items, selectedIdx, onClose]);

  if (!open) return null;

  return (
    <div
      className="animate-backdrop-in fixed inset-0 z-50 flex items-start justify-center bg-black/75 px-4 pt-[14vh]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onClick={(e) => e.stopPropagation()}
        className="animate-dialog-in w-full max-w-[540px] overflow-hidden rounded-xl border border-[var(--hairline-strong)] bg-[#141311] shadow-[0_28px_80px_rgba(0,0,0,0.85)]"
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--hairline)] px-4 py-3">
          <Search className="h-4 w-4 text-[var(--ink-muted)]" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to meetings, tools, or actions…"
            className="w-full bg-transparent text-[13.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] outline-none"
          />
          <kbd className="rounded border border-[var(--hairline-strong)] px-1.5 py-0.5 font-mono-tech text-[9.5px] text-[var(--ink-muted)]">
            ESC
          </kbd>
        </div>

        <div className="max-h-[360px] overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="py-10 text-center text-[12.5px] text-[var(--ink-muted)]">
              No matching commands or meetings.
            </div>
          ) : (
            items.map((item, idx) => {
              const Icon = item.icon;
              const active = idx === selectedIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => {
                    item.run();
                    onClose();
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-[13px] transition ${
                    active
                      ? "bg-white/[0.08] text-[var(--ink-primary)]"
                      : "text-[var(--ink-secondary)] hover:bg-white/[0.04]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Icon className="h-3.5 w-3.5 shrink-0 opacity-75" />
                    <span className="truncate">{item.label}</span>
                  </span>
                  <span className="ml-3 shrink-0 font-mono-tech text-[10px] text-[var(--ink-muted)]">
                    {item.hint || item.group}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
