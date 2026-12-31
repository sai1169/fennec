import { useRef, useState } from "react";
import { Check, Copy, Loader2, Mic, Plus, Sparkles, Trash2 } from "lucide-react";
import {
  transformTextWithAI,
  type LocalProviderKeys,
  type ScratchpadNote,
} from "@voicelog/core";
import { desktopBridge } from "../adapters/desktopBridge";

interface ScratchpadViewProps {
  notes: ScratchpadNote[];
  keys: LocalProviderKeys;
  isDesktop: boolean;
  isDictating: boolean;
  onChangeNotes: (next: ScratchpadNote[]) => void;
  /** Name of the key that starts voice typing. */
  voiceKey: string;
  /** Starts or stops talking. What was said goes to `insert`. */
  onToggleDictation: (insert: (text: string) => void) => void;
}

export function ScratchpadView({
  notes,
  keys,
  isDesktop,
  isDictating,
  onChangeNotes,
  voiceKey,
  onToggleDictation,
}: ScratchpadViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(notes[0]?.id ?? null);
  const [aiWorking, setAiWorking] = useState(false);
  const [copied, setCopied] = useState(false);

  const activeNote = notes.find((n) => n.id === selectedId) ?? notes[0] ?? null;

  const createNote = () => {
    const now = Date.now();
    const note: ScratchpadNote = {
      id: `pad-${now}-${Math.random().toString(36).slice(2, 6)}`,
      title: `Note · ${new Date(now).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
      content: "",
      createdAt: now,
      updatedAt: now,
    };
    onChangeNotes([note, ...notes]);
    setSelectedId(note.id);
  };

  const updateActive = (patch: Partial<ScratchpadNote>) => {
    if (!activeNote) return;
    onChangeNotes(
      notes.map((n) =>
        n.id === activeNote.id ? { ...n, ...patch, updatedAt: Date.now() } : n
      )
    );
  };

  // Talking takes a while, so add to the note as it is by then, not as it was at the start
  const latestRef = useRef({ notes, onChangeNotes });
  latestRef.current = { notes, onChangeNotes };
  const talkInto = (id: string) => (text: string) => {
    const { notes: current, onChangeNotes: save } = latestRef.current;
    save(
      current.map((n) =>
        n.id === id
          ? { ...n, content: n.content.trim() ? `${n.content.trimEnd()}\n${text}` : text, updatedAt: Date.now() }
          : n
      )
    );
  };

  const deleteNote = (id: string) => {
    const next = notes.filter((n) => n.id !== id);
    onChangeNotes(next);
    if (selectedId === id) setSelectedId(next[0]?.id ?? null);
  };

  const runQuickPolish = async (instruction: string) => {
    if (!activeNote || !activeNote.content.trim()) return;
    setAiWorking(true);
    try {
      const res = await transformTextWithAI({
        keys,
        inputText: activeNote.content,
        instruction,
      });
      updateActive({ content: res.output });
    } catch {
      // keep existing note cleanly
    } finally {
      setAiWorking(false);
    }
  };

  const copyActive = async () => {
    if (!activeNote?.content) return;
    try {
      if (isDesktop) await desktopBridge.writeClipboardText(activeNote.content);
      else await navigator.clipboard.writeText(activeNote.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // ignore
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      {/* Left Note List */}
      <div className="flex w-full shrink-0 flex-col border-b border-[var(--hairline)] bg-[var(--bg-rail)]/60 md:w-[240px] md:border-r md:border-b-0">
        <div className="flex items-center justify-between border-b border-[var(--hairline)] px-4 py-3">
          <span className="font-mono-tech text-[10.5px] tracking-[0.12em] text-[var(--ink-muted)]">
            Notes
          </span>
          <button
            type="button"
            onClick={createNote}
            className="flex items-center gap-1 rounded-md bg-white/[0.08] px-2 py-1 text-[11.5px] font-medium text-[var(--ink-primary)] hover:bg-white/[0.14]"
          >
            <Plus className="h-3.5 w-3.5" />
            New
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {notes.length === 0 ? (
            <div className="px-3 py-6 text-[12px] text-[var(--ink-muted)]">
              No notes yet.
            </div>
          ) : (
            notes.map((n) => {
              const sel = activeNote?.id === n.id;
              return (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => setSelectedId(n.id)}
                  className={`group flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition ${
                    sel
                      ? "bg-white/[0.08] text-[var(--ink-primary)]"
                      : "text-[var(--ink-secondary)] hover:bg-white/[0.04]"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate text-[12.5px] font-medium">{n.title || "Untitled"}</div>
                    <div className="mt-0.5 truncate text-[11px] text-[var(--ink-muted)]">
                      {n.content.trim() || "Empty note"}
                    </div>
                  </div>
                  <Trash2
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteNote(n.id);
                    }}
                    className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] opacity-0 transition group-hover:opacity-100 hover:text-[#E04F33]"
                  />
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Right Editorial Canvas */}
      <div className="flex min-h-0 flex-1 flex-col px-6 pt-6 pb-32 sm:px-10">
        {!activeNote ? (
          <div className="flex flex-1 flex-col items-center justify-center text-center">
            <h2 className="font-editorial text-[26px] text-[var(--ink-primary)]">
              Notes
            </h2>
            <p className="mt-2 max-w-sm text-[13px] text-[var(--ink-secondary)]">
              {isDesktop ? `Hold ${voiceKey} and talk, or type.` : "Talk or type."}
            </p>
            <button
              type="button"
              onClick={createNote}
              className="mt-5 flex items-center gap-2 rounded-lg bg-[#D99B52] px-4 py-2 text-[13px] font-medium text-[#0D0C0B] hover:brightness-110"
            >
              <Plus className="h-4 w-4" />
              New note
            </button>
          </div>
        ) : (
          <div className="mx-auto flex h-full w-full max-w-[720px] flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] pb-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onToggleDictation(talkInto(activeNote.id))}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition ${
                    isDictating
                      ? "bg-[#E04F33] text-white"
                      : "border border-[var(--hairline-strong)] bg-white/[0.04] text-[var(--ink-primary)] hover:bg-white/[0.08]"
                  }`}
                >
                  <Mic className="h-3.5 w-3.5" />
                  {isDictating ? "Stop" : "Talk"}
                </button>

                <button
                  type="button"
                  disabled={aiWorking || !activeNote.content.trim()}
                  onClick={() => runQuickPolish("Clean up phrasing, remove filler words, and format cleanly.")}
                  className="flex items-center gap-1 rounded-lg border border-[var(--hairline)] px-2.5 py-1.5 text-[11.5px] text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)] hover:text-white disabled:opacity-40"
                >
                  {aiWorking ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3 text-[#D99B52]" />}
                  Polish
                </button>
                <button
                  type="button"
                  disabled={aiWorking || !activeNote.content.trim()}
                  onClick={() => runQuickPolish("Turn this note into clear, concise bullet points.")}
                  className="rounded-lg border border-[var(--hairline)] px-2.5 py-1.5 text-[11.5px] text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)] hover:text-white disabled:opacity-40"
                >
                  Bullets
                </button>
                <button
                  type="button"
                  disabled={aiWorking || !activeNote.content.trim()}
                  onClick={() => runQuickPolish("Extract concrete action items as a clean checklist.")}
                  className="rounded-lg border border-[var(--hairline)] px-2.5 py-1.5 text-[11.5px] text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)] hover:text-white disabled:opacity-40"
                >
                  Action items
                </button>
              </div>

              <button
                type="button"
                onClick={copyActive}
                className="flex items-center gap-1.5 rounded-lg border border-[var(--hairline-strong)] px-3 py-1.5 text-[12px] text-[var(--ink-body)] hover:bg-white/[0.06]"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-[#79B487]" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? "Copied" : "Copy"}
              </button>
            </div>

            <input
              type="text"
              value={activeNote.title}
              onChange={(e) => updateActive({ title: e.target.value })}
              placeholder="Title"
              className="font-editorial mt-5 bg-transparent text-[28px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none"
            />

            <textarea
              value={activeNote.content}
              onChange={(e) => updateActive({ content: e.target.value })}
              placeholder={isDesktop ? `Type, or hold ${voiceKey} and talk` : "Start typing"}
              className="mt-3 flex-1 resize-none bg-transparent text-[14.5px] leading-[1.7] text-[var(--ink-body)] placeholder-[var(--ink-muted)] outline-none"
            />
          </div>
        )}
      </div>
    </div>
  );
}
