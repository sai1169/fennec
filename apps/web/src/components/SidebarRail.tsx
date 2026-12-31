import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Download,
  Heart,
  Home,
  Loader2,
  MessageSquareText,
  MoreHorizontal,
  NotebookPen,
  Pause,
  Pencil,
  Play,
  Search,
  Settings,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  formatSessionMarkdown,
  type RecordingSession,
  type TranscriptSegment,
} from "@voicelog/core";
import { HoldToConfirmButton } from "./CraftMotion";
import type { AppUpdate } from "../adapters/useAppUpdate";
import { WaveformCanvas } from "./WaveformCanvas";

export type ActiveNavTab =
  | "home"
  | "timeline"
  | "insights"
  | "dictionary"
  | "snippets"
  | "style"
  | "transform"
  | "scratchpad"
  | "dictations"
  | "qa";

export type SidebarTabId = ActiveNavTab;

interface SidebarRailProps {
  openMobile: boolean;
  onCloseMobile: () => void;
  isDesktop: boolean;
  activeTab: ActiveNavTab;
  onSelectTab: (tab: ActiveNavTab) => void;
  sessions: RecordingSession[];
  segments: TranscriptSegment[];
  selectedSessionId: string | null;
  onSelectSession: (id: string) => void;
  onRenameSession?: (session: RecordingSession, newTitle: string) => Promise<void>;
  onDeleteSession?: (sessionId: string) => Promise<void>;
  onCopySessionTranscript?: (session: RecordingSession, sessionSegments: TranscriptSegment[]) => void;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  isRecording: boolean;
  isPaused: boolean;
  isStarting: boolean;
  elapsedSec: number;
  onStartStop: () => void;
  onPauseResume: () => void;
  isOnline: boolean;
  /** Audio parts not turned into text yet. */
  pendingChunks: number;
  /** Audio parts not in the cloud yet. */
  audioUploadsPending: number;
  cloudConnected: boolean;
  /** Something could not be synced. Details are on the Account page. */
  syncProblem: boolean;
  update: AppUpdate;
  onOpenSettings: (tab?: "providers" | "firebase" | "desktop") => void;
}

function clockLabel(sec: number): string {
  const h = Math.floor(sec / 3600);
  const mmss = `${String(Math.floor(sec / 60) % 60).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
  return h > 0 ? `${h}:${mmss}` : mmss;
}

function dayKey(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatDayHeading(isoDay: string): string {
  const today = dayKey(Date.now());
  const yesterday = dayKey(Date.now() - 86_400_000);
  if (isoDay === today) return "Today";
  if (isoDay === yesterday) return "Yesterday";
  const [y, m, d] = isoDay.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString([], { month: "long", day: "numeric" });
}

function downloadMarkdown(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

interface ContextMenuState {
  session: RecordingSession;
  x: number;
  y: number;
  origin: string;
}

export const SidebarRail = memo(function SidebarRail({
  openMobile,
  onCloseMobile,
  isDesktop,
  activeTab,
  onSelectTab,
  sessions,
  segments,
  selectedSessionId,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onCopySessionTranscript,
  searchQuery,
  onSearchChange,
  isRecording,
  isPaused,
  isStarting,
  elapsedSec,
  onStartStop,
  onPauseResume,
  isOnline,
  pendingChunks,
  audioUploadsPending,
  cloudConnected,
  syncProblem,
  update,
  onOpenSettings,
}: SidebarRailProps) {
  const [menuState, setMenuState] = useState<ContextMenuState | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Close context menu on outside click or Escape
  useEffect(() => {
    if (!menuState) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuState(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuState(null);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuState]);

  const openSessionMenu = (session: RecordingSession, clientX: number, clientY: number) => {
    const menuWidth = 204;
    const menuHeight = 182;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
    const vh = typeof window !== "undefined" ? window.innerHeight : 768;
    const flipX = clientX + menuWidth + 10 > vw;
    const flipY = clientY + menuHeight + 10 > vh;
    const x = Math.max(10, Math.min(flipX ? clientX - menuWidth : clientX, vw - menuWidth - 10));
    const y = Math.max(10, Math.min(flipY ? clientY - menuHeight : clientY, vh - menuHeight - 10));
    const origin = `${flipY ? "bottom" : "top"} ${flipX ? "right" : "left"}`;
    setMenuState({ session, x, y, origin });
  };

  const commitInlineRename = async (sess: RecordingSession) => {
    const trimmed = renameDraft.trim();
    setRenamingId(null);
    if (trimmed && trimmed !== sess.title && onRenameSession) {
      await onRenameSession(sess, trimmed);
    }
  };

  const segmentsBySession = useMemo(() => {
    const map = new Map<string, TranscriptSegment[]>();
    for (const seg of segments) {
      const list = map.get(seg.sessionId) ?? [];
      list.push(seg);
      map.set(seg.sessionId, list);
    }
    return map;
  }, [segments]);

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sessions.filter((s) => {
      // Voice typing is not a meeting. It has its own page.
      if (s.mode === "dictation") return false;
      if (!q) return true;
      if (s.title.toLowerCase().includes(q)) return true;
      if (s.tags.some((t) => t.toLowerCase().includes(q))) return true;
      if (s.summary?.overview.toLowerCase().includes(q)) return true;
      return (segmentsBySession.get(s.id) ?? []).some((seg) =>
        seg.text.toLowerCase().includes(q)
      );
    });
  }, [sessions, searchQuery, segmentsBySession]);

  const groupedByDay = useMemo(() => {
    const groups = new Map<string, RecordingSession[]>();
    for (const sess of filteredSessions) {
      const k = dayKey(sess.startedAt);
      const list = groups.get(k) ?? [];
      list.push(sess);
      groups.set(k, list);
    }
    return Array.from(groups.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  }, [filteredSessions]);

  const sessionOpen = isRecording || isPaused;
  const status = !isOnline
    ? "Offline. Everything is saved here."
    : pendingChunks > 0 && !isRecording
      ? `Writing text (${pendingChunks} left)`
      : cloudConnected && syncProblem
        ? "Sync problem. Tap for details."
        : cloudConnected
        ? audioUploadsPending > 0
          ? `Uploading audio (${audioUploadsPending} left)`
          : "Synced"
        : "Saved on this device";

  const nav = [
    { id: "home" as const, label: "Home", icon: Home },
    { id: "scratchpad" as const, label: "Notes", icon: NotebookPen },
    { id: "qa" as const, label: "Ask", icon: MessageSquareText },
  ];

  const railContent = (
    <aside className="relative z-20 flex h-full w-[260px] shrink-0 flex-col bg-[var(--bg-rail)] px-3 pt-4 pb-3">
      <div className="mb-4 flex items-center justify-between px-2 md:hidden">
        <span className="text-[15px] font-semibold text-[var(--ink-primary)]">Fennec</span>
        <button type="button" onClick={onCloseMobile} aria-label="Close menu" className="p-1 text-[var(--ink-secondary)]">
          <X className="h-5 w-5" />
        </button>
      </div>

      {sessionOpen ? (
        <div className="rounded-2xl bg-white/[0.05] p-3">
          <button
            type="button"
            onClick={() => onSelectTab("timeline")}
            className="flex w-full items-center gap-2.5 px-1 text-left"
            title="Open this meeting"
          >
            <span className={`h-2.5 w-2.5 rounded-full ${isRecording ? "animate-rec-led bg-[var(--accent-record)]" : "bg-[var(--ink-muted)]"}`} />
            <span className="flex-1 text-[14px] font-medium text-[var(--ink-primary)]">{isRecording ? "Recording" : "Paused"}</span>
            <span className="text-[14px] text-[var(--ink-secondary)] tabular-nums">{clockLabel(elapsedSec)}</span>
          </button>
          <div className="my-2.5 flex justify-center">
            <WaveformCanvas active={isRecording} dualChannel={isDesktop} width={204} height={26} />
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={onPauseResume} className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full bg-white/[0.08] text-[13px] font-medium text-[var(--ink-primary)] hover:bg-white/[0.13]">
              {isPaused ? <Play className="h-3.5 w-3.5 fill-current" /> : <Pause className="h-3.5 w-3.5 fill-current" />}
              {isPaused ? "Resume" : "Pause"}
            </button>
            <button type="button" onClick={onStartStop} className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--accent-record)] text-[13px] font-semibold text-white hover:brightness-110">
              <Square className="h-3 w-3 fill-current" />
              Stop
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={onStartStop}
          disabled={isStarting}
          className="flex h-11 items-center justify-center gap-2.5 rounded-full bg-white/[0.08] text-[14px] font-semibold text-[var(--ink-primary)] transition hover:bg-white/[0.13] disabled:opacity-60"
        >
          {isStarting ? <Loader2 className="h-4 w-4 animate-spin" /> : <span className="h-2.5 w-2.5 rounded-full bg-[var(--accent-record)]" />}
          {isStarting ? "Starting…" : "Record"}
        </button>
      )}

      <nav className="mt-4 space-y-0.5">
        {nav.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              onSelectTab(id);
              onCloseMobile();
            }}
            className={`flex h-9 w-full items-center gap-3 rounded-lg px-3 text-[14px] transition ${
              activeTab === id
                ? "bg-white/[0.07] font-medium text-[var(--ink-primary)]"
                : "text-[var(--ink-secondary)] hover:bg-white/[0.04] hover:text-[var(--ink-primary)]"
            }`}
          >
            <Icon className="h-4 w-4" />
            {label}
          </button>
        ))}
        <label className="flex h-9 items-center gap-3 rounded-lg px-3 text-[var(--ink-secondary)] focus-within:bg-white/[0.05]">
          <Search className="h-4 w-4 shrink-0" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => {
              onSearchChange(e.target.value);
              if (activeTab !== "timeline") onSelectTab("timeline");
            }}
            placeholder="Search"
            aria-label="Search meetings"
            className="min-w-0 flex-1 bg-transparent text-[14px] text-[var(--ink-primary)] placeholder-[var(--ink-secondary)] outline-none"
          />
          {searchQuery && (
            <button type="button" onClick={() => onSearchChange("")} aria-label="Clear search" className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)]">
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </label>
      </nav>

      {/* Chronological Session Index with ChatGPT-Style Right-Click + ⋯ Menu */}
      <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
        {groupedByDay.length === 0 ? (
          <div className="px-3 py-8 text-[12px] leading-relaxed text-[var(--ink-muted)]">
            {searchQuery
              ? "Nothing found."
              : "Your meetings will appear here."}
          </div>
        ) : (
          <div className="space-y-5">
            {groupedByDay.map(([dateStr, daySessions]) => (
              <div key={dateStr}>
                <div className="mb-1 px-3 text-[12px] text-[var(--ink-muted)]">{formatDayHeading(dateStr)}</div>

                <div className="space-y-0.5">
                  {daySessions.map((sess) => {
                    const isSelected = activeTab === "timeline" && selectedSessionId === sess.id;
                    const isRenaming = renamingId === sess.id;

                    return (
                      <div
                        key={sess.id}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          openSessionMenu(sess, e.clientX, e.clientY);
                        }}
                        className={`group/row relative flex w-full items-start rounded-lg transition ${
                          isSelected
                            ? "bg-white/[0.075] text-[var(--ink-primary)]"
                            : "text-[var(--ink-secondary)] hover:bg-white/[0.035] hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        {isRenaming ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              void commitInlineRename(sess);
                            }}
                            className="flex w-full items-center gap-1.5 px-2.5 py-2"
                          >
                            <input
                              type="text"
                              autoFocus
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onBlur={() => void commitInlineRename(sess)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                  e.stopPropagation();
                                  setRenamingId(null);
                                }
                              }}
                              className="min-w-0 flex-1 rounded border border-[var(--accent-brass)]/60 bg-black/50 px-2 py-0.5 text-[12.5px] text-[var(--ink-primary)] outline-none"
                            />
                            <button
                              type="submit"
                              onMouseDown={(e) => e.preventDefault()}
                              className="rounded p-1 text-[#79B487] hover:bg-white/[0.08]"
                              title="Save name"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                          </form>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                onSelectSession(sess.id);
                                onSelectTab("timeline");
                                onCloseMobile();
                              }}
                              className="min-w-0 flex-1 py-2 pr-1 pl-3 text-left"
                            >
                              <div className="flex items-center gap-1.5">
                                {sess.tags.includes("starred") && (
                                  <Heart className="h-3 w-3 shrink-0 fill-[#E04F33] text-[#E04F33]" />
                                )}
                                <span className="truncate text-[13.5px] leading-snug">
                                  {sess.title}
                                </span>
                                {sess.status === "recording" && (
                                  <span className="animate-rec-led h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-record)]" />
                                )}
                              </div>
                            </button>

                            <button
                              type="button"
                              aria-label={`Options for ${sess.title}`}
                              title="Rename, copy, or delete (or right-click)"
                              onClick={(e) => {
                                e.stopPropagation();
                                const rect = e.currentTarget.getBoundingClientRect();
                                openSessionMenu(sess, rect.right - 16, rect.bottom + 4);
                              }}
                              className={`mt-1.5 mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] transition hover:bg-white/[0.1] hover:text-[var(--ink-primary)] ${
                                isSelected || menuState?.session.id === sess.id
                                  ? "opacity-100"
                                  : "opacity-60 md:opacity-0 md:group-hover/row:opacity-100"
                              }`}
                            >
                              <MoreHorizontal className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {update.ready && !sessionOpen && (
        <button
          type="button"
          disabled={update.installing}
          onClick={() => void update.install()}
          className="mt-2 flex h-10 items-center justify-center gap-2 rounded-full bg-[var(--accent-brass-soft)] text-[13.5px] font-medium text-[var(--accent-brass)] hover:brightness-125 disabled:opacity-60"
        >
          {update.installing && <Loader2 className="h-4 w-4 animate-spin" />}
          {update.installing ? "Updating…" : "Update Fennec"}
        </button>
      )}
      <div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--hairline)] px-2 pt-3">
        <button
          type="button"
          onClick={() => onOpenSettings("firebase")}
          className="min-w-0 truncate text-left text-[12.5px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
        >
          {status}
        </button>
        <button
          type="button"
          onClick={() => onOpenSettings()}
          aria-label="Settings"
          title="Settings"
          className="shrink-0 rounded-lg p-1.5 text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]"
        >
          <Settings className="h-4 w-4" />
        </button>
      </div>
    </aside>
  );

  return (
    <>
      {/* Desktop persistent left rail */}
      <div className="hidden h-full md:block">{railContent}</div>

      {/* Mobile slide-over drawer */}
      {openMobile && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div
            className="fixed inset-0 bg-black/75"
            onClick={onCloseMobile}
          />
          <div className="relative z-50 h-full">{railContent}</div>
        </div>
      )}

      {/* Origin-Aware Floating Context Menu + Hold-to-Confirm Delete */}
      {menuState && (
        <div
          ref={menuRef}
          style={{
            left: menuState.x,
            top: menuState.y,
            transformOrigin: menuState.origin,
          }}
          className="animate-origin-menu fixed z-50 w-[204px] rounded-xl border border-[var(--hairline-strong)] bg-[#191816] p-1.5 shadow-[inset_0_1px_0_rgba(255,250,240,0.08),0_20px_50px_rgba(0,0,0,0.85)]"
        >
          <button
            type="button"
            onClick={() => {
              setRenameDraft(menuState.session.title);
              setRenamingId(menuState.session.id);
              setMenuState(null);
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-[var(--ink-primary)] transition hover:bg-white/[0.08]"
          >
            <Pencil className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
            <span>Rename</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const segs = segmentsBySession.get(menuState.session.id) ?? [];
              if (onCopySessionTranscript) {
                onCopySessionTranscript(menuState.session, segs);
              } else {
                const txt = segs.map((s) => `${s.speakerLabel || "Speaker"}: ${s.text}`).join("\n");
                navigator.clipboard?.writeText(txt).catch(() => {});
              }
              setMenuState(null);
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-[var(--ink-primary)] transition hover:bg-white/[0.08]"
          >
            <Copy className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
            <span>Copy transcript</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const segs = segmentsBySession.get(menuState.session.id) ?? [];
              const safeSlug = menuState.session.title
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-|-$/g, "")
                .slice(0, 40) || "meeting";
              downloadMarkdown(
                `${safeSlug}.md`,
                formatSessionMarkdown(menuState.session, segs)
              );
              setMenuState(null);
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-[var(--ink-primary)] transition hover:bg-white/[0.08]"
          >
            <Download className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
            <span>Download (.md)</span>
          </button>

          <div className="my-1 border-t border-[var(--hairline)]" />

          <HoldToConfirmButton
            holdMs={650}
            idleLabel="Delete"
            holdingLabel="Deleting…"
            icon={<Trash2 className="h-3.5 w-3.5" />}
            onConfirm={async () => {
              const targetId = menuState.session.id;
              setMenuState(null);
              if (onDeleteSession) {
                await onDeleteSession(targetId);
              }
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[12.5px] font-medium text-[var(--accent-record)] hover:bg-[var(--accent-record)]/14"
          />
        </div>
      )}
    </>
  );
});
