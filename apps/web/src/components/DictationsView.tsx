import { useMemo, useState } from "react";
import { Check, Copy, Trash2 } from "lucide-react";
import type { TranscriptSegment } from "@voicelog/core";
import { desktopBridge } from "../adapters/desktopBridge";
import { formatShortcutLabel } from "../utils/shortcuts";

interface DictationsViewProps {
  isDesktop: boolean;
  dictationShortcut: string;
  dictations: TranscriptSegment[];
  onDeleteDictation: (sessionId: string, segmentId: string) => Promise<void>;
}

/** Everything that was typed by voice, newest first, in case it is needed again. */
export function DictationsView({ isDesktop, dictationShortcut, dictations, onDeleteDictation }: DictationsViewProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const newest = useMemo(() => [...dictations].sort((a, b) => b.recordedAt - a.recordedAt).slice(0, 300), [dictations]);

  const copy = async (d: TranscriptSegment) => {
    if (isDesktop) await desktopBridge.writeClipboardText(d.text).catch(() => {});
    else await navigator.clipboard?.writeText(d.text).catch(() => {});
    setCopiedId(d.id);
    window.setTimeout(() => setCopiedId(null), 1200);
  };

  return (
    <div className="h-full overflow-y-auto px-6 pt-10 pb-32 sm:px-10">
      <div className="mx-auto max-w-[620px]">
        <h1 className="font-editorial text-[30px] text-[var(--ink-primary)]">Typed by voice</h1>
        {newest.length === 0 && (
          <p className="mt-4 text-[14px] text-[var(--ink-muted)]">
            {isDesktop
              ? `Hold ${formatShortcutLabel(dictationShortcut, true)} and talk. What you say is kept here too.`
              : "What you say with voice typing is kept here."}
          </p>
        )}
        <ul className="mt-4">
          {newest.map((d) => (
            <li key={d.id} className="group flex items-start gap-3 border-b border-[var(--hairline)] py-4 last:border-0">
              <div className="min-w-0 flex-1">
                <p className="text-[15px] leading-relaxed whitespace-pre-wrap text-[var(--ink-body)]">{d.text}</p>
                <p className="mt-1 text-[12px] text-[var(--ink-muted)]">
                  {new Date(d.recordedAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                </p>
              </div>
              <button type="button" aria-label="Copy" onClick={() => void copy(d)} className="rounded-lg p-2 text-[var(--ink-muted)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]">
                {copiedId === d.id ? <Check className="h-4 w-4 text-[#79B487]" /> : <Copy className="h-4 w-4" />}
              </button>
              <button type="button" aria-label="Delete" onClick={() => void onDeleteDictation(d.sessionId, d.id)} className="rounded-lg p-2 text-[var(--ink-muted)] hover:bg-white/[0.06] hover:text-[var(--accent-record)]">
                <Trash2 className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
