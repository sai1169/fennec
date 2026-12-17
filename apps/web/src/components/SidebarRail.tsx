import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  BookA,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Heart,
  Home,
  MessageSquareText,
  MoreHorizontal,
  NotebookPen,
  Palette,
  Pencil,
  RefreshCw,
  Scissors,
  Search,
  Settings,
  Trash2,
  Wand2,
  X,
  Zap,
} from "lucide-react";
import {
  formatDailyMarkdown,
  formatSessionMarkdown,
  type RecordingMode,
  type RecordingSession,
  type TranscriptSegment,
} from "@voicelog/core";
import type { OptionalToolId } from "../adapters/uiPrefsStore";
import { HoldToConfirmButton, SlidingTabIndicator } from "./CraftMotion";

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
  isMobileNative: boolean;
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
  modeFilter: "all" | RecordingMode;
  onModeFilterChange: (m: "all" | RecordingMode) => void;
  isOnline: boolean;
  pendingChunks: number;
  isSyncingQueue: boolean;
  cloudConnected: boolean;
  firebaseConfigured?: boolean;
  hasApiKeys: boolean;
  dictionaryCount: number;
  snippetCount: number;
  scratchpadCount: number;
  pinnedTools: OptionalToolId[];
  toolsExpanded: boolean;
  onToggleToolsExpanded: () => void;
  onOpenCommandPalette: () => void;
  onFlushQueue: () => void;
  onOpenSettings: (tab?: "providers" | "firebase" | "desktop") => void;
}

function dayKey(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatDayHeading(isoDay: string): string {
  const today = dayKey(Date.now());
  const yesterday = dayKey(Date.now() - 86_400_000);
  if (isoDay === today) return "TODAY";
  if (isoDay === yesterday) return "YESTERDAY";
  const [y, m, d] = isoDay.split("-").map(Number);
  return new Date(y, m - 1, d)
    .toLocaleDateString("en-US", { month: "short", day: "numeric" })
    .toUpperCase();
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
  isMobileNative,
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
  modeFilter,
  onModeFilterChange,
  isOnline,
  pendingChunks,
  isSyncingQueue,
  cloudConnected,
  firebaseConfigured = false,
  hasApiKeys,
  dictionaryCount,
  snippetCount,
  scratchpadCount,
  pinnedTools,
  toolsExpanded,
  onToggleToolsExpanded,
  onOpenCommandPalette,
  onFlushQueue,
  onOpenSettings,
}: SidebarRailProps) {
  const searchRef = useRef<HTMLInputElement | null>(null);
  const filterStripRef = useRef<HTMLDivElement | null>(null);
  const [searchFocused, setSearchFocused] = useState(false);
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
      if (modeFilter !== "all" && s.mode !== modeFilter) return false;
      if (!q) return true;
      if (s.title.toLowerCase().includes(q)) return true;
      if (s.tags.some((t) => t.toLowerCase().includes(q))) return true;
      if (s.summary?.overview.toLowerCase().includes(q)) return true;
      return (segmentsBySession.get(s.id) ?? []).some((seg) =>
        seg.text.toLowerCase().includes(q)
      );
    });
  }, [sessions, modeFilter, searchQuery, segmentsBySession]);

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

  const isMac =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const modKey = isMac ? "⌘" : "Ctrl+";

  const dictationCount = useMemo(() => {
    const ids = new Set(sessions.filter((s) => s.mode === "dictation").map((s) => s.id));
    return segments.filter((s) => ids.has(s.sessionId)).length;
  }, [sessions, segments]);

  const railContent = (
    <aside className="relative z-20 flex h-full w-[276px] shrink-0 flex-col border-r border-[var(--hairline)] bg-[var(--bg-rail)]">
      {/* Top Masthead */}
      <div className="flex h-[52px] items-center justify-between border-b border-[var(--hairline)] px-4">
        <div className="flex items-center gap-2">
          <img src="/fennec-logo.png" alt="Fennec" className="h-5 w-5 object-contain" />
          <span className="font-mono-tech text-[12.5px] font-medium tracking-[0.04em] text-[var(--ink-primary)]">
            Fennec
          </span>
          <span className="font-mono-tech text-[9.5px] text-[var(--ink-muted)]">
            {isDesktop ? "DESKTOP" : isMobileNative ? "PHONE" : "WEB"}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onOpenSettings("providers")}
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-[11.5px] text-[var(--ink-secondary)] transition hover:bg-white/[0.05] hover:text-[var(--ink-primary)]"
            title={`Settings & Sync (${modKey},)`}
          >
            <Settings className="h-3.5 w-3.5" />
            <span>Settings</span>
            {isDesktop && (
              <span className="font-mono-tech text-[9.5px] text-[var(--ink-muted)]">{modKey},</span>
            )}
          </button>
          <button
            type="button"
            onClick={onCloseMobile}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] md:hidden"
            aria-label="Close sidebar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Primary Calm Navigation */}
      <nav className="space-y-0.5 border-b border-[var(--hairline)] px-2 py-2">
        {(() => {
          const coreItems = [
            { id: "home" as const, label: "Home", icon: Home, count: null, hint: "Start a recording" },
            {
              id: "timeline" as const,
              label: "Meetings",
              icon: FileText,
              count: sessions.filter((s) => s.mode !== "dictation").length,
              hint: "Read transcripts, summaries & play audio",
            },
            {
              id: "qa" as const,
              label: "Ask Notes",
              icon: MessageSquareText,
              count: null,
              hint: "Ask questions across all your meetings",
            },
            {
              id: "insights" as const,
              label: "Activity",
              icon: BarChart3,
              count: null,
              hint: "Free daily usage & stats",
            },
          ];

          const allTools: Array<{
            id: OptionalToolId;
            label: string;
            icon: typeof BookA;
            count: number | null;
            hint: string;
          }> = [
            {
              id: "dictionary",
              label: "Custom Words",
              icon: BookA,
              count: dictionaryCount,
              hint: "Teach Fennec names & spellings",
            },
            {
              id: "snippets",
              label: "Shortcuts",
              icon: Scissors,
              count: snippetCount,
              hint: "Short voice phrases that expand automatically",
            },
            {
              id: "style",
              label: "Writing Tone",
              icon: Palette,
              count: null,
              hint: "Casual vs formal tone per app",
            },
            {
              id: "transform",
              label: "Rewrite Text",
              icon: Wand2,
              count: null,
              hint: "Turn notes into emails, bullets, or tasks",
            },
            {
              id: "scratchpad",
              label: "Quick Notes",
              icon: NotebookPen,
              count: scratchpadCount,
              hint: "Simple personal scratchpad",
            },
            {
              id: "dictations",
              label: "Voice Typing",
              icon: Zap,
              count: dictationCount,
              hint: "History of quick voice typing",
            },
          ];

          const pinned = allTools.filter((t) => pinnedTools.includes(t.id));
          const unpinned = allTools.filter((t) => !pinnedTools.includes(t.id));

          const renderNavBtn = (item: {
            id: ActiveNavTab;
            label: string;
            icon: typeof Home;
            count: number | null;
            hint: string;
          }) => {
            const active = activeTab === item.id;
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                title={item.hint}
                onClick={() => {
                  onSelectTab(item.id);
                  onCloseMobile();
                }}
                className={`flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-[13px] transition ${
                  active
                    ? "bg-white/[0.08] font-medium text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:bg-white/[0.03] hover:text-[var(--ink-primary)]"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-3.5 w-3.5 opacity-80" />
                  <span>{item.label}</span>
                </span>
                {item.count !== null && item.count > 0 && (
                  <span className="font-mono-tech text-[10px] text-[var(--ink-muted)]">
                    {item.count}
                  </span>
                )}
              </button>
            );
          };

          return (
            <>
              {coreItems.map(renderNavBtn)}
              {pinned.map(renderNavBtn)}

              {unpinned.length > 0 && (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={onToggleToolsExpanded}
                    className="flex w-full items-center justify-between rounded-md px-2.5 py-1 font-mono-tech text-[10px] tracking-[0.1em] text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                  >
                    <span className="flex items-center gap-1.5">
                      {toolsExpanded ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
                      )}
                      EXTRA TOOLS
                    </span>
                    <span>{unpinned.length}</span>
                  </button>
                  {toolsExpanded && (
                    <div className="animate-disclosure-in mt-0.5 space-y-0.5 pl-1">
                      {unpinned.map(renderNavBtn)}
                    </div>
                  )}
                </div>
              )}
            </>
          );
        })()}
      </nav>

      {/* Search Expand + Sliding Pill Filter Tabs */}
      <div className="border-b border-[var(--hairline)] px-3 py-2.5">
        <div
          className={`relative flex items-center rounded-lg border transition-all duration-200 ${
            searchFocused || searchQuery
              ? "border-[var(--accent-brass)]/55 bg-white/[0.06] px-2.5 py-1 shadow-[0_0_0_2px_rgba(201,164,97,0.12)]"
              : "border-transparent bg-white/[0.025] px-2 py-0.5 hover:bg-white/[0.045]"
          }`}
          style={{ transitionTimingFunction: "cubic-bezier(0.22, 1.24, 0.36, 1)" }}
        >
          <Search
            className={`pointer-events-none h-3.5 w-3.5 shrink-0 transition-colors ${
              searchFocused ? "text-[var(--accent-brass)]" : "text-[var(--ink-muted)]"
            }`}
          />
          <input
            ref={searchRef}
            type="text"
            value={searchQuery}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            onChange={(e) => {
              onSearchChange(e.target.value);
              if (activeTab !== "timeline") onSelectTab("timeline");
            }}
            placeholder="Search meetings…"
            className="w-full bg-transparent py-1 pr-2 pl-2 text-[12.5px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none"
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => onSearchChange("")}
              className="btn-tactile rounded p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              aria-label="Clear search"
            >
              <X className="h-3 w-3" />
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenCommandPalette}
              className="shrink-0 rounded border border-[var(--hairline-strong)] px-1.5 py-0.5 font-mono-tech text-[9.5px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              title={`Quick jump (${modKey}K)`}
            >
              {modKey}K
            </button>
          )}
        </div>

        <div
          ref={filterStripRef}
          className="relative mt-2.5 flex items-center gap-0.5 rounded-full border border-[var(--hairline)] bg-black/25 p-0.5"
        >
          <SlidingTabIndicator
            containerRef={filterStripRef}
            activeSelector='[data-active="true"]'
            depKey={modeFilter}
            variant="pill"
          />
          {(
            [
              { id: "all", label: "All" },
              { id: "meeting", label: "Meetings" },
              { id: "lifelog", label: "Daily" },
              { id: "dictation", label: "Voice" },
            ] as const
          ).map((f) => {
            const selected = modeFilter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                data-active={selected ? "true" : "false"}
                onClick={() => {
                  onModeFilterChange(f.id);
                  if (activeTab !== "timeline") onSelectTab("timeline");
                }}
                className={`relative z-10 flex-1 rounded-full py-1 text-center text-[10.5px] transition-colors ${
                  selected
                    ? "font-medium text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Chronological Session Index with ChatGPT-Style Right-Click + ⋯ Menu */}
      <div className="flex-1 overflow-y-auto px-2 py-3">
        {groupedByDay.length === 0 ? (
          <div className="px-3 py-8 text-[12px] leading-relaxed text-[var(--ink-muted)]">
            {searchQuery
              ? "No meetings match that search."
              : "Your recorded meetings will show up here. Right-click or tap ⋯ on any meeting to rename or delete it."}
          </div>
        ) : (
          <div className="space-y-5">
            {groupedByDay.map(([dateStr, daySessions]) => (
              <div key={dateStr}>
                <div className="group/day mb-1 flex items-center justify-between px-2.5">
                  <span className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
                    {formatDayHeading(dateStr)}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      downloadMarkdown(
                        `fennec-${dateStr}.md`,
                        formatDailyMarkdown(
                          dateStr,
                          daySessions.map((session) => ({
                            session,
                            segments: segmentsBySession.get(session.id) ?? [],
                          }))
                        )
                      )
                    }
                    className="flex items-center gap-1 text-[10px] text-[var(--ink-muted)] opacity-0 transition group-hover/day:opacity-100 hover:text-[var(--ink-primary)]"
                    title={`Download all notes from ${dateStr}`}
                  >
                    <Download className="h-2.5 w-2.5" />
                    Save day
                  </button>
                </div>

                <div className="space-y-0.5">
                  {daySessions.map((sess) => {
                    const isSelected = activeTab === "timeline" && selectedSessionId === sess.id;
                    const segCount = (segmentsBySession.get(sess.id) ?? []).length;
                    const clock = new Date(sess.startedAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    });
                    const isRenaming = renamingId === sess.id;

                    return (
                      <div
                        key={sess.id}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          openSessionMenu(sess, e.clientX, e.clientY);
                        }}
                        className={`group/row relative flex w-full items-start rounded-md transition ${
                          isSelected
                            ? "bg-white/[0.075] text-[var(--ink-primary)]"
                            : "text-[var(--ink-secondary)] hover:bg-white/[0.035] hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        {isSelected && (
                          <span className="absolute top-2 bottom-2 left-0 w-[2px] rounded-full bg-[var(--accent-record)]" />
                        )}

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
                              className="flex min-w-0 flex-1 flex-col py-2 pr-1 pl-2.5 text-left"
                            >
                              <div className="flex items-center gap-1.5">
                                {sess.tags.includes("starred") && (
                                  <Heart className="h-3 w-3 shrink-0 fill-[#E04F33] text-[#E04F33]" />
                                )}
                                <span className="truncate text-[13px] font-medium leading-snug">
                                  {sess.title}
                                </span>
                                {sess.status === "recording" && (
                                  <span className="animate-rec-led h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-record)]" />
                                )}
                              </div>
                              <div className="mt-1 flex items-center justify-between font-mono-tech text-[10px] text-[var(--ink-muted)]">
                                <span>
                                  {clock}
                                  {sess.device
                                    ? ` · ${
                                        sess.device === "android"
                                          ? "Phone"
                                          : sess.device === "macos"
                                            ? "Mac"
                                            : sess.device === "windows"
                                              ? "Windows"
                                              : "Web"
                                      }`
                                    : ""}
                                </span>
                                <span>
                                  {segCount > 0
                                    ? `${segCount} ${segCount === 1 ? "line" : "lines"}`
                                    : sess.status === "recording"
                                      ? "Live"
                                      : "Saving…"}
                                </span>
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

      {/* Bottom Human Status Strip */}
      <div className="border-t border-[var(--hairline)] px-3.5 py-2.5">
        {!hasApiKeys && (
          <button
            type="button"
            onClick={() => onOpenSettings("providers")}
            className="mb-2 flex w-full items-center justify-between rounded-md border border-[var(--accent-brass)]/35 bg-[var(--accent-brass-soft)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--accent-brass)] transition hover:bg-[var(--accent-brass)]/20"
          >
            <span>Add a free API key to start</span>
            <span>→</span>
          </button>
        )}

        <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)]">
          <button
            type="button"
            onClick={() => onOpenSettings("firebase")}
            className="flex items-center gap-1.5 transition hover:text-[var(--ink-primary)]"
            title={
              !isOnline
                ? "You are offline — recordings stay safely saved on this device"
                : cloudConnected
                  ? "Phone & laptop sync is active"
                  : firebaseConfigured
                    ? "Sign in with Google to sync between phone & laptop"
                    : "Saved on this device only — tap to set up free sync"
            }
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                !isOnline
                  ? "bg-[var(--accent-record)]"
                  : cloudConnected
                    ? "bg-[#79B487]"
                    : firebaseConfigured
                      ? "bg-[var(--accent-brass)]"
                      : "bg-[var(--ink-muted)]"
              }`}
            />
            <span>
              {!isOnline
                ? "Offline (saved)"
                : cloudConnected
                  ? "Synced"
                  : firebaseConfigured
                    ? "Sign in to sync"
                    : "This device only"}
            </span>
          </button>

          <button
            type="button"
            onClick={onFlushQueue}
            disabled={pendingChunks === 0 || isSyncingQueue}
            className={`flex items-center gap-1 transition ${
              pendingChunks > 0 || isSyncingQueue
                ? "font-medium text-[var(--accent-brass)] hover:text-[var(--ink-primary)]"
                : "text-[var(--ink-muted)]"
            }`}
            title="Audio parts waiting to be turned into text"
          >
            <RefreshCw className={`h-2.5 w-2.5 ${isSyncingQueue ? "animate-spin" : ""}`} />
            <span>
              {isSyncingQueue
                ? pendingChunks > 0
                  ? `Writing (${pendingChunks} left)`
                  : "Writing…"
                : pendingChunks > 0
                  ? `${pendingChunks} to write`
                  : "All caught up"}
            </span>
          </button>
        </div>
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
            idleLabel="Hold to delete"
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
