import { useState } from "react";
import { BookA, Plus, Search, Trash2 } from "lucide-react";
import type { DictionaryEntry } from "@voicelog/core";

interface DictionaryViewProps {
  entries: DictionaryEntry[];
  onChangeEntries: (next: DictionaryEntry[]) => void;
}

export function DictionaryView({ entries, onChangeEntries }: DictionaryViewProps) {
  const [word, setWord] = useState("");
  const [spokenAs, setSpokenAs] = useState("");
  const [filter, setFilter] = useState("");

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanWord = word.trim();
    if (!cleanWord) return;
    const entry: DictionaryEntry = {
      id: `dict-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      word: cleanWord,
      spokenAs: spokenAs.trim() || undefined,
      createdAt: Date.now(),
    };
    onChangeEntries([entry, ...entries]);
    setWord("");
    setSpokenAs("");
  };

  const handleDelete = (id: string) => {
    onChangeEntries(entries.filter((e) => e.id !== id));
  };

  const visible = entries.filter((e) => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    return (
      e.word.toLowerCase().includes(q) || (e.spokenAs ?? "").toLowerCase().includes(q)
    );
  });

  return (
    <div className="h-full overflow-y-auto px-6 pt-8 pb-36 sm:px-10">
      <div className="mx-auto max-w-[820px]">
        <div className="font-mono-tech text-[10.5px] tracking-[0.16em] text-[var(--ink-muted)]">
          DICTIONARY · CUSTOM VOCABULARY & AUTO-SPELLING
        </div>
        <h1 className="font-editorial mt-2 text-[32px] font-normal tracking-[-0.02em] text-[var(--ink-primary)]">
          Personal Dictionary
        </h1>
        <p className="mt-1.5 text-[13px] text-[var(--ink-secondary)]">
          Add names, Telugu/Hindi words, product names, or acronyms. Fennec feeds these directly into
          Whisper, Gemini, and post-polish replacement across both Dictation and Notetaker.
        </p>

        {/* Add Form */}
        <form
          onSubmit={handleAdd}
          className="mt-6 rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-4"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
            <div className="sm:col-span-5">
              <label className="font-mono-tech text-[10px] tracking-[0.1em] text-[var(--ink-muted)]">
                EXACT SPELLING *
              </label>
              <input
                type="text"
                value={word}
                onChange={(e) => setWord(e.target.value)}
                placeholder="e.g. Fennec, T-Hub, Hyderabad, Tauri"
                className="mt-1.5 w-full rounded-lg border border-[var(--hairline-strong)] bg-[#0D0C0B] px-3 py-2 text-[13px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none focus:border-[#D99B52]"
              />
            </div>

            <div className="sm:col-span-5">
              <label className="font-mono-tech text-[10px] tracking-[0.1em] text-[var(--ink-muted)]">
                OFTEN MISHEARD AS (OPTIONAL, COMMA-SEPARATED)
              </label>
              <input
                type="text"
                value={spokenAs}
                onChange={(e) => setSpokenAs(e.target.value)}
                placeholder="e.g. fenek beta, tory, whisper flow"
                className="mt-1.5 w-full rounded-lg border border-[var(--hairline-strong)] bg-[#0D0C0B] px-3 py-2 text-[13px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none focus:border-[#D99B52]"
              />
            </div>

            <div className="flex items-end sm:col-span-2">
              <button
                type="submit"
                disabled={!word.trim()}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#D99B52] px-3.5 py-2 text-[13px] font-medium text-[#0D0C0B] transition hover:brightness-110 disabled:opacity-40"
              >
                <Plus className="h-4 w-4" />
                Add
              </button>
            </div>
          </div>
        </form>

        {/* Search & List */}
        <div className="mt-6">
          <div className="flex items-center justify-between gap-4">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--ink-muted)]" />
              <input
                type="text"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter dictionary…"
                className="w-full rounded-lg border border-[var(--hairline)] bg-white/[0.02] py-2 pr-3 pl-9 text-[12.5px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none focus:border-[var(--hairline-strong)]"
              />
            </div>
            <span className="font-mono-tech text-[10.5px] text-[var(--ink-muted)]">
              {entries.length} TERMS ACTIVE
            </span>
          </div>

          {visible.length === 0 ? (
            <div className="mt-5 rounded-xl border border-dashed border-[var(--hairline-strong)] px-6 py-10 text-center">
              <BookA className="mx-auto h-6 w-6 text-[var(--ink-muted)]" />
              <p className="mt-2.5 text-[13px] text-[var(--ink-secondary)]">
                {entries.length === 0
                  ? "No custom words yet. Add your name, teammates, or favorite Telugu/Hindi terms above."
                  : "No matching dictionary entries."}
              </p>
            </div>
          ) : (
            <div className="mt-4 divide-y divide-[var(--hairline)] rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)]">
              {visible.map((entry) => (
                <div
                  key={entry.id}
                  className="flex items-center justify-between gap-4 px-4 py-3"
                >
                  <div className="min-w-0">
                    <div className="text-[14px] font-medium text-[var(--ink-primary)]">
                      {entry.word}
                    </div>
                    {entry.spokenAs && (
                      <div className="font-mono-tech mt-0.5 text-[11px] text-[var(--ink-muted)]">
                        replaces: {entry.spokenAs}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDelete(entry.id)}
                    className="rounded-md p-1.5 text-[var(--ink-muted)] transition hover:bg-white/[0.06] hover:text-[#E04F33]"
                    title="Remove term"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
