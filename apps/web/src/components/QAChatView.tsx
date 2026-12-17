import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import {
  askRecordings,
  type LocalProviderKeys,
  type QAAnswer,
  type RecordingSession,
  type TranscriptSegment,
} from "@voicelog/core";

interface QAChatViewProps {
  keys: LocalProviderKeys;
  sessions: RecordingSession[];
  segments: TranscriptSegment[];
  onJumpToSession: (sessionId: string) => void;
}

interface QAEntry {
  id: string;
  question: string;
  answer: string;
  citations: QAAnswer["citations"];
}

const STARTER_QUERIES = [
  "What action items and deadlines did I commit to today?",
  "Summarize the key decisions from my recent meetings.",
  "What did others ask me to follow up on?",
];

export function QAChatView({
  keys,
  sessions,
  segments,
  onJumpToSession,
}: QAChatViewProps) {
  const [entries, setEntries] = useState<QAEntry[]>([]);
  const [input, setInput] = useState("");
  const [rangeDays, setRangeDays] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleAsk = async (questionText: string) => {
    const q = questionText.trim();
    if (!q || loading) return;
    if (!keys.geminiApiKey.trim()) {
      setError("Add your Gemini API key in Preferences to query your archive.");
      return;
    }

    setError(null);
    setInput("");
    setLoading(true);

    try {
      const fromTimeMs =
        rangeDays !== null ? Date.now() - rangeDays * 24 * 60 * 60 * 1000 : undefined;
      const result = await askRecordings({
        apiKey: keys.geminiApiKey,
        model: keys.geminiModel,
        question: q,
        sessions,
        segments,
        fromTimeMs,
      });

      setEntries((prev) => [
        ...prev,
        {
          id: `qa-${Date.now()}`,
          question: q,
          answer: result.answer,
          citations: result.citations,
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex h-full flex-col">
      {/* Top Bar */}
      <div className="flex h-[52px] shrink-0 items-center justify-between border-b border-[var(--hairline)] px-5 sm:px-8">
        <span className="font-mono-tech text-[10.5px] tracking-[0.14em] text-[var(--ink-muted)]">
          ARCHIVE QUERY · {segments.length} INDEXED SEGMENTS
        </span>

        <div className="flex items-center gap-3 font-mono-tech text-[10.5px]">
          {[
            { label: "ALL", days: null },
            { label: "TODAY", days: 1 },
            { label: "7D", days: 7 },
            { label: "30D", days: 30 },
          ].map((opt) => (
            <button
              key={opt.label}
              type="button"
              onClick={() => setRangeDays(opt.days)}
              className={`tracking-wider transition ${
                rangeDays === opt.days
                  ? "text-[var(--ink-primary)]"
                  : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Main Research Column */}
      <div className="flex-1 overflow-y-auto px-5 pt-8 pb-36 sm:px-10">
        <div className="mx-auto max-w-[740px]">
          <h1 className="font-editorial text-[32px] font-normal tracking-[-0.02em] text-[var(--ink-primary)]">
            Ask your archive.
          </h1>
          <p className="mt-1.5 text-[13.5px] text-[var(--ink-secondary)]">
            Grounded answers pulled locally from your transcripts with exact session citations.
          </p>

          {/* Inline Query Bar */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleAsk(input);
            }}
            className="mt-6 flex items-center gap-3 border-b border-[var(--hairline-strong)] pb-2.5 focus-within:border-[var(--ink-primary)]"
          >
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask about a meeting, commitment, date, or person…"
              className="flex-1 bg-transparent text-[15px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none"
            />
            <button
              type="submit"
              disabled={loading || !input.trim()}
              className="font-mono-tech text-[11px] font-medium tracking-[0.12em] text-[var(--accent-brass)] transition hover:text-[#E5C585] disabled:opacity-35"
            >
              {loading ? "SEARCHING…" : "ASK →"}
            </button>
          </form>

          {error && (
            <p className="mt-3 text-[12.5px] text-[var(--accent-record)]">{error}</p>
          )}

          {entries.length === 0 ? (
            <div className="mt-8 space-y-2">
              <div className="font-mono-tech text-[10px] tracking-[0.16em] text-[var(--ink-muted)]">
                SUGGESTED QUERIES
              </div>
              <div className="divide-y divide-[var(--hairline)] border-y border-[var(--hairline)]">
                {STARTER_QUERIES.map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    onClick={() => handleAsk(sample)}
                    className="flex w-full items-center justify-between py-3 text-left text-[13.5px] text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
                  >
                    <span>{sample}</span>
                    <span className="font-mono-tech text-[11px] text-[var(--ink-muted)]">→</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mt-10 divide-y divide-[var(--hairline)]">
              {entries.map((entry) => (
                <article key={entry.id} className="py-6 first:pt-0">
                  <h2 className="font-editorial text-[21px] italic text-[var(--ink-primary)]">
                    “{entry.question}”
                  </h2>
                  <p className="mt-3 whitespace-pre-wrap text-[15px] leading-[1.7] text-[var(--ink-body)]">
                    {entry.answer}
                  </p>

                  {entry.citations.length > 0 && (
                    <div className="mt-5 space-y-1.5 border-l border-[var(--hairline-strong)] pl-4">
                      <div className="font-mono-tech text-[10px] tracking-[0.14em] text-[var(--ink-muted)]">
                        SOURCES
                      </div>
                      {entry.citations.map((cit, i) => (
                        <button
                          key={`${cit.segmentId}-${i}`}
                          type="button"
                          onClick={() => onJumpToSession(cit.sessionId)}
                          className="group flex w-full items-baseline justify-between gap-3 py-1 text-left transition"
                        >
                          <div className="min-w-0">
                            <span className="text-[12.5px] font-medium text-[var(--accent-brass)] group-hover:underline">
                              {cit.sessionTitle}
                            </span>
                            <span className="font-mono-tech ml-2 text-[10.5px] text-[var(--ink-muted)]">
                              {new Date(cit.recordedAt).toLocaleString([], {
                                month: "short",
                                day: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </span>
                            <p className="mt-0.5 line-clamp-1 text-[12.5px] text-[var(--ink-secondary)]">
                              {cit.excerpt}
                            </p>
                          </div>
                          <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] group-hover:text-[var(--ink-primary)]" />
                        </button>
                      ))}
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
