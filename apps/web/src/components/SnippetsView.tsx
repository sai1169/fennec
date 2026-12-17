import { useState } from "react";
import { Plus, Scissors, Trash2 } from "lucide-react";
import { applyDictionaryAndSnippets, type VoiceSnippet } from "@voicelog/core";

interface SnippetsViewProps {
  snippets: VoiceSnippet[];
  onChangeSnippets: (next: VoiceSnippet[]) => void;
}

export function SnippetsView({ snippets, onChangeSnippets }: SnippetsViewProps) {
  const [trigger, setTrigger] = useState("");
  const [expansion, setExpansion] = useState("");
  const [testPhrase, setTestPhrase] = useState("");

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const t = trigger.trim();
    const exp = expansion.trim();
    if (!t || !exp) return;
    const next: VoiceSnippet = {
      id: `snip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      trigger: t,
      expansion: exp,
      enabled: true,
      usageCount: 0,
      createdAt: Date.now(),
    };
    onChangeSnippets([next, ...snippets]);
    setTrigger("");
    setExpansion("");
  };

  const toggleEnabled = (id: string) => {
    onChangeSnippets(
      snippets.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s))
    );
  };

  const removeSnippet = (id: string) => {
    onChangeSnippets(snippets.filter((s) => s.id !== id));
  };

  const previewResult = testPhrase.trim()
    ? applyDictionaryAndSnippets(testPhrase, [], snippets).text
    : "";

  return (
    <div className="h-full overflow-y-auto px-6 pt-8 pb-36 sm:px-10">
      <div className="mx-auto max-w-[820px]">
        <div className="font-mono-tech text-[10.5px] tracking-[0.16em] text-[var(--ink-muted)]">
          SNIPPETS · VOICE TEXT EXPANSION MACROS
        </div>
        <h1 className="font-editorial mt-2 text-[32px] font-normal tracking-[-0.02em] text-[var(--ink-primary)]">
          Voice Snippets
        </h1>
        <p className="mt-1.5 text-[13px] text-[var(--ink-secondary)]">
          Say a short phrase while dictating (like &ldquo;my calendar&rdquo; or &ldquo;my email&rdquo;) and
          Fennec expands it instantly before pasting.
        </p>

        {/* New Snippet Form */}
        <form
          onSubmit={handleAdd}
          className="mt-6 space-y-3 rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-4"
        >
          <div>
            <label className="font-mono-tech text-[10px] tracking-[0.1em] text-[var(--ink-muted)]">
              SPOKEN TRIGGER PHRASE *
            </label>
            <input
              type="text"
              value={trigger}
              onChange={(e) => setTrigger(e.target.value)}
              placeholder='e.g. "my calendar", "intro blurb", "my email"'
              className="mt-1.5 w-full rounded-lg border border-[var(--hairline-strong)] bg-[#0D0C0B] px-3 py-2 text-[13px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none focus:border-[#D99B52]"
            />
          </div>

          <div>
            <label className="font-mono-tech text-[10px] tracking-[0.1em] text-[var(--ink-muted)]">
              EXPANDED TEXT *
            </label>
            <textarea
              rows={3}
              value={expansion}
              onChange={(e) => setExpansion(e.target.value)}
              placeholder="Paste the link, signature, address, or template to insert automatically…"
              className="mt-1.5 w-full resize-none rounded-lg border border-[var(--hairline-strong)] bg-[#0D0C0B] px-3 py-2 text-[13px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none focus:border-[#D99B52]"
            />
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={!trigger.trim() || !expansion.trim()}
              className="flex items-center gap-1.5 rounded-lg bg-[#D99B52] px-4 py-2 text-[13px] font-medium text-[#0D0C0B] transition hover:brightness-110 disabled:opacity-40"
            >
              <Plus className="h-4 w-4" />
              Save Snippet
            </button>
          </div>
        </form>

        {/* Live Trigger Tester */}
        {snippets.length > 0 && (
          <div className="mt-5 rounded-xl border border-[var(--hairline)] bg-white/[0.02] p-4">
            <div className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
              LIVE TRIGGER TESTER
            </div>
            <input
              type="text"
              value={testPhrase}
              onChange={(e) => setTestPhrase(e.target.value)}
              placeholder={`Try typing a sentence containing "${snippets[0].trigger}"…`}
              className="mt-2 w-full rounded-lg border border-[var(--hairline)] bg-[#0D0C0B] px-3 py-1.5 text-[12.5px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none"
            />
            {previewResult && (
              <div className="mt-2 rounded-lg border border-[#79B487]/30 bg-[#79B487]/10 px-3 py-2 text-[12.5px] text-[#E6F2E9] whitespace-pre-wrap">
                {previewResult}
              </div>
            )}
          </div>
        )}

        {/* Saved Snippets List */}
        {snippets.length === 0 ? (
          <div className="mt-6 rounded-xl border border-dashed border-[var(--hairline-strong)] px-6 py-10 text-center">
            <Scissors className="mx-auto h-6 w-6 text-[var(--ink-muted)]" />
            <p className="mt-2.5 text-[13px] text-[var(--ink-secondary)]">
              No snippets saved yet. Add links, email signatures, or recurring replies above.
            </p>
          </div>
        ) : (
          <div className="mt-6 space-y-2.5">
            {snippets.map((snip) => (
              <div
                key={snip.id}
                className="rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-4"
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono-tech rounded bg-[#D99B52]/15 px-2 py-0.5 text-[11px] font-medium text-[#D99B52]">
                        &ldquo;{snip.trigger}&rdquo;
                      </span>
                      <span className="font-mono-tech text-[10px] text-[var(--ink-muted)]">
                        {snip.enabled ? "ACTIVE" : "PAUSED"}
                      </span>
                    </div>
                    <p className="mt-2 whitespace-pre-wrap text-[13px] leading-relaxed text-[var(--ink-body)]">
                      {snip.expansion}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => toggleEnabled(snip.id)}
                      className={`rounded-md border px-2.5 py-1 text-[11px] transition ${
                        snip.enabled
                          ? "border-[var(--hairline-strong)] text-[var(--ink-body)] hover:bg-white/[0.06]"
                          : "border-[var(--hairline)] text-[var(--ink-muted)]"
                      }`}
                    >
                      {snip.enabled ? "Enabled" : "Disabled"}
                    </button>
                    <button
                      type="button"
                      onClick={() => removeSnippet(snip.id)}
                      className="rounded-md p-1.5 text-[var(--ink-muted)] transition hover:bg-white/[0.06] hover:text-[#E04F33]"
                      title="Delete snippet"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
