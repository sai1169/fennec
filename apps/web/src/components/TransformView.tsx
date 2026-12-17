import { useState } from "react";
import { Check, ClipboardPaste, Copy, Loader2, Sparkles, Wand2 } from "lucide-react";
import { transformTextWithAI, type LocalProviderKeys } from "@voicelog/core";
import { desktopBridge } from "../adapters/desktopBridge";

interface TransformViewProps {
  keys: LocalProviderKeys;
  isDesktop: boolean;
  onSendToScratchpad: (title: string, text: string) => void;
}

const PRESETS = [
  {
    label: "Make Polite",
    prompt: "Rewrite to sound warm, courteous, and professional while keeping the exact meaning.",
  },
  {
    label: "Shorten",
    prompt: "Make this concise and punchy — cut fluff by 50% without losing key details.",
  },
  {
    label: "Bullet Points",
    prompt: "Convert this into crisp, scannable Markdown bullet points.",
  },
  {
    label: "Fix Grammar",
    prompt: "Fix grammar, spelling, and punctuation only. Keep my original tone and words.",
  },
  {
    label: "Professional Email",
    prompt: "Turn this rough note into a clean, ready-to-send email with a short subject line.",
  },
  {
    label: "Clean English",
    prompt: "Translate any Hindi/Telugu/Hinglish parts naturally into crisp, idiomatic English.",
  },
];

export function TransformView({ keys, isDesktop, onSendToScratchpad }: TransformViewProps) {
  const [inputText, setInputText] = useState("");
  const [instruction, setInstruction] = useState(PRESETS[0].prompt);
  const [outputText, setOutputText] = useState("");
  const [meta, setMeta] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState(false);

  const grabClipboard = async () => {
    try {
      const txt = isDesktop
        ? await desktopBridge.readClipboardText()
        : await navigator.clipboard.readText();
      if (txt) setInputText(txt);
    } catch {
      setError("Could not read clipboard — paste text directly into the box below.");
    }
  };

  const runTransform = async (overridePrompt?: string) => {
    const cmd = (overridePrompt ?? instruction).trim();
    if (!inputText.trim() || !cmd) return;
    setRunning(true);
    setError(null);
    try {
      const res = await transformTextWithAI({
        keys,
        inputText,
        instruction: cmd,
      });
      setOutputText(res.output);
      setMeta(`${res.provider === "groq_llm" ? "Groq LPU" : "Gemini"} · ${res.latencyMs}ms`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const copyOutput = async () => {
    if (!outputText) return;
    try {
      if (isDesktop) await desktopBridge.writeClipboardText(outputText);
      else await navigator.clipboard.writeText(outputText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // ignore
    }
  };

  return (
    <div className="h-full overflow-y-auto px-6 pt-8 pb-36 sm:px-10">
      <div className="mx-auto max-w-[880px]">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="font-mono-tech text-[10.5px] tracking-[0.16em] text-[var(--ink-muted)]">
              TRANSFORM · SUB-200MS AI REWRITER
            </div>
            <h1 className="font-editorial mt-2 text-[32px] font-normal tracking-[-0.02em] text-[var(--ink-primary)]">
              Transform any text
            </h1>
          </div>

          <button
            type="button"
            onClick={grabClipboard}
            className="flex items-center gap-2 rounded-lg border border-[var(--hairline-strong)] bg-white/[0.03] px-3.5 py-2 text-[12.5px] text-[var(--ink-body)] transition hover:bg-white/[0.07]"
          >
            <ClipboardPaste className="h-3.5 w-3.5 text-[#D99B52]" />
            Grab Clipboard
          </button>
        </div>

        {/* Preset Pills */}
        <div className="mt-5 flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => {
                setInstruction(p.prompt);
                if (inputText.trim()) runTransform(p.prompt);
              }}
              className={`rounded-lg border px-3 py-1.5 text-[12px] transition ${
                instruction === p.prompt
                  ? "border-[#D99B52] bg-[#D99B52]/15 text-[#F5DFB8]"
                  : "border-[var(--hairline)] bg-[var(--bg-rail)] text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)] hover:text-[var(--ink-primary)]"
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>

        {/* Split Input / Output */}
        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="flex flex-col rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-4">
            <span className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
              INPUT TEXT
            </span>
            <textarea
              rows={8}
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              placeholder="Paste text here, click Grab Clipboard, or press ⌥ Space to dictate rough thoughts…"
              className="mt-2.5 flex-1 resize-none bg-transparent text-[13.5px] leading-relaxed text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none"
            />
          </div>

          <div className="flex flex-col rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-4">
            <div className="flex items-center justify-between">
              <span className="font-mono-tech text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
                TRANSFORMED OUTPUT
              </span>
              {meta && (
                <span className="font-mono-tech text-[10px] text-[#79B487]">{meta}</span>
              )}
            </div>
            <div className="mt-2.5 min-h-[180px] flex-1 whitespace-pre-wrap text-[13.5px] leading-relaxed text-[var(--ink-body)]">
              {running ? (
                <span className="flex items-center gap-2 text-[var(--ink-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[#D99B52]" />
                  Transforming…
                </span>
              ) : outputText ? (
                outputText
              ) : (
                <span className="text-[var(--ink-muted)]">
                  Your polished output will appear here in ~150ms.
                </span>
              )}
            </div>
            {outputText && (
              <div className="mt-3 flex items-center justify-end gap-2 border-t border-[var(--hairline)] pt-3">
                <button
                  type="button"
                  onClick={() => onSendToScratchpad("Transformed note", outputText)}
                  className="rounded-md border border-[var(--hairline-strong)] px-2.5 py-1 text-[11.5px] text-[var(--ink-secondary)] hover:text-white"
                >
                  Save to Scratchpad
                </button>
                <button
                  type="button"
                  onClick={copyOutput}
                  className="flex items-center gap-1.5 rounded-md bg-[#F2EFE9] px-3 py-1 text-[11.5px] font-medium text-[#0D0C0B] hover:brightness-95"
                >
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Custom Instruction Bar */}
        <div className="mt-4 flex flex-col gap-2.5 rounded-xl border border-[var(--hairline-strong)] bg-[var(--bg-rail)] p-3.5 sm:flex-row sm:items-center">
          <Sparkles className="hidden h-4 w-4 shrink-0 text-[#D99B52] sm:block" />
          <input
            type="text"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                runTransform();
              }
            }}
            placeholder='Custom command (e.g. "turn this into a friendly WhatsApp reply")…'
            className="flex-1 bg-transparent text-[13px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none"
          />
          <button
            type="button"
            disabled={running || !inputText.trim() || !instruction.trim()}
            onClick={() => runTransform()}
            className="flex items-center justify-center gap-1.5 rounded-lg bg-[#D99B52] px-4 py-2 text-[12.5px] font-medium text-[#0D0C0B] transition hover:brightness-110 disabled:opacity-40"
          >
            {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wand2 className="h-3.5 w-3.5" />}
            Run Transform
          </button>
        </div>

        {error && (
          <div className="mt-3 rounded-lg border border-[#E04F33]/40 bg-[#E04F33]/10 px-3.5 py-2 text-[12px] text-[#F5B2A3]">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
