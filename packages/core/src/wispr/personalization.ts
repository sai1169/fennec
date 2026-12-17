import {
  DEFAULT_PROVIDER_KEYS,
  type AppStyleCategory,
  type DictionaryEntry,
  type LocalProviderKeys,
  type RecordingSession,
  type StyleProfileMap,
  type TranscriptSegment,
  type VoiceSnippet,
  type WritingTone,
} from "../types.js";
import { callGeminiGenerateContent } from "../transcription/gemini.js";
import type { DailyUsageSnapshot } from "../usage/quotaTracker.js";

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";

export const DEFAULT_STYLE_PROFILES: StyleProfileMap = {
  personalMessages: "very_casual",
  workMessages: "casual",
  email: "formal",
  code: "technical",
  other: "balanced",
};

export const TONE_INSTRUCTIONS: Record<WritingTone, string> = {
  very_casual:
    "Very casual conversational tone (relaxed punctuation, natural phrasing, ok to keep short & friendly, keep Hinglish/Tenglish Romanized naturally).",
  casual:
    "Casual, clear, friendly workplace tone — crisp sentences, light punctuation, direct and easy to scan.",
  balanced:
    "Clean, natural, well-punctuated standard writing with accurate capitalization.",
  formal:
    "Polished, professional, well-structured prose with proper capitalization, clear paragraphs, and courteous tone.",
  technical:
    "Precise technical developer style — preserve identifiers, camelCase/snake_case, CLI flags, API names, and concise formatting.",
};

export function classifyAppCategory(activeApp?: string | null): AppStyleCategory {
  const low = (activeApp ?? "").toLowerCase();
  if (!low) return "other";
  if (
    low.includes("whatsapp") ||
    low.includes("messages") ||
    low.includes("telegram") ||
    low.includes("signal") ||
    low.includes("instagram")
  ) {
    return "personalMessages";
  }
  if (low.includes("slack") || low.includes("discord") || low.includes("teams")) {
    return "workMessages";
  }
  if (
    low.includes("mail") ||
    low.includes("gmail") ||
    low.includes("outlook") ||
    low.includes("superhuman") ||
    low.includes("spark")
  ) {
    return "email";
  }
  if (
    low.includes("cursor") ||
    low.includes("code") ||
    low.includes("xcode") ||
    low.includes("terminal") ||
    low.includes("iterm") ||
    low.includes("warp") ||
    low.includes("antigravity") ||
    low.includes("intellij") ||
    low.includes("zed")
  ) {
    return "code";
  }
  return "other";
}

export function resolveStyleInstruction(
  activeApp?: string | null,
  styles?: StyleProfileMap
): { category: AppStyleCategory; tone: WritingTone; instruction: string } {
  const map = { ...DEFAULT_STYLE_PROFILES, ...(styles ?? {}) };
  const category = classifyAppCategory(activeApp);
  const tone = map[category] ?? "balanced";
  return {
    category,
    tone,
    instruction: TONE_INSTRUCTIONS[tone],
  };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Deterministically applies:
 * 1. Dictionary `spokenAs -> word` spelling corrections
 * 2. Enabled Voice Snippets (`trigger -> expansion`)
 */
export function applyDictionaryAndSnippets(
  text: string,
  dictionary: DictionaryEntry[] = [],
  snippets: VoiceSnippet[] = []
): { text: string; matchedSnippetIds: string[] } {
  let out = text;
  const matchedSnippetIds: string[] = [];

  for (const entry of dictionary) {
    const target = entry.word.trim();
    if (!target) continue;
    const aliases = (entry.spokenAs ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const alias of aliases) {
      const rx = new RegExp(`\\b${escapeRegExp(alias)}\\b`, "gi");
      out = out.replace(rx, target);
    }
  }

  for (const snip of snippets) {
    if (!snip.enabled) continue;
    const trig = snip.trigger.trim();
    const exp = snip.expansion;
    if (!trig || !exp) continue;
    // Match exact spoken trigger (optionally preceded by "insert " or "snippet ")
    const rx = new RegExp(`(?:\\b(?:insert|snippet)\\s+)?\\b${escapeRegExp(trig)}\\b[.!?]?`, "gi");
    if (rx.test(out)) {
      matchedSnippetIds.push(snip.id);
      out = out.replace(rx, exp);
    }
  }

  return { text: out.trim(), matchedSnippetIds };
}

export interface TransformResult {
  output: string;
  provider: "groq_llm" | "gemini";
  latencyMs: number;
}

/**
 * Fast AI text transformer for Wispr Flow's Transform & Scratchpad modes.
 * Uses Groq `llama-3.1-8b-instant` (~150ms) first, with zero-thinking Gemini fallback.
 */
export async function transformTextWithAI(opts: {
  keys: LocalProviderKeys;
  inputText: string;
  instruction: string;
  fetchImpl?: typeof fetch;
}): Promise<TransformResult> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const text = opts.inputText.trim();
  const instruction = opts.instruction.trim();
  if (!text) throw new Error("Provide or paste some text to transform first.");
  if (!instruction) throw new Error("Enter or dictate a transformation instruction.");

  const systemPrompt =
    "You are an expert writing editor inside Fennec (similar to Wispr Flow Transform). Apply the user's exact instruction to the provided text. Output ONLY the transformed text — no preamble, no quotes, no commentary.";
  const userPrompt = `Instruction: ${instruction}\n\nText:\n${text}`;

  const started = Date.now();

  if (opts.keys.groqApiKey.trim()) {
    const model =
      !opts.keys.groqPolishModel || opts.keys.groqPolishModel === "llama-3.1-8b-instant"
        ? "qwen/qwen3.8-27b"
        : opts.keys.groqPolishModel;
    const payload: Record<string, unknown> = {
      model,
      temperature: 0.2,
      max_tokens: 2048,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    };
    if (/qwen/i.test(model)) payload.reasoning_effort = "none";
    else if (/gpt-oss/i.test(model)) payload.reasoning_effort = "low";

    const res = await fetchFn(GROQ_CHAT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${opts.keys.groqApiKey.trim()}`,
      },
      body: JSON.stringify(payload),
    });

    if (res.ok) {
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const out = json.choices?.[0]?.message?.content?.trim();
      if (out) {
        return { output: out, provider: "groq_llm", latencyMs: Date.now() - started };
      }
    }
  }

  if (opts.keys.geminiApiKey.trim()) {
    const model = opts.keys.geminiModel || DEFAULT_PROVIDER_KEYS.geminiModel;
    const out = await callGeminiGenerateContent({
      apiKey: opts.keys.geminiApiKey.trim(),
      model,
      temperature: 0.2,
      disableThinking: true,
      maxOutputTokens: 2048,
      fetchImpl: fetchFn,
      parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }],
    });
    if (out) {
      return { output: out, provider: "gemini", latencyMs: Date.now() - started };
    }
  }

  throw new Error("Add a free Groq or Gemini API key in Preferences to run Transform.");
}

export interface InsightsMetrics {
  totalWords: number;
  dictationWords: number;
  meetingWords: number;
  totalDictations: number;
  totalMeetings: number;
  estimatedAvgWpm: number;
  minutesSavedVsTyping: number;
  activeStreakDays: number;
  last7Days: Array<{ label: string; dayKey: string; words: number }>;
  todayAudioMinutes: number;
}

function toDayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

function countWords(text: string): number {
  const t = text.trim();
  if (!t) return 0;
  return t.split(/\s+/).length;
}

export function computeInsights(
  sessions: RecordingSession[],
  segments: TranscriptSegment[],
  usage: DailyUsageSnapshot
): InsightsMetrics {
  const sessionModeMap = new Map<string, RecordingSession["mode"]>();
  let totalMeetings = 0;
  for (const s of sessions) {
    sessionModeMap.set(s.id, s.mode);
    if (s.mode !== "dictation") totalMeetings++;
  }

  let dictationWords = 0;
  let meetingWords = 0;
  let totalDictations = 0;
  let totalDictSec = 0;
  const wordsByDay = new Map<string, number>();

  for (const seg of segments) {
    const w = countWords(seg.text);
    const dk = toDayKey(seg.recordedAt);
    wordsByDay.set(dk, (wordsByDay.get(dk) ?? 0) + w);

    const mode = sessionModeMap.get(seg.sessionId) ?? "meeting";
    if (mode === "dictation") {
      dictationWords += w;
      totalDictations++;
      const dur = Math.max(1.5, seg.endOffsetSec - seg.startOffsetSec);
      totalDictSec += dur;
    } else {
      meetingWords += w;
    }
  }

  const totalWords = dictationWords + meetingWords;
  // Compare realistic voice speed (~135 WPM) vs typical keyboard typing (~42 WPM)
  const rawWpm = totalDictSec > 0 ? Math.round((dictationWords / totalDictSec) * 60) : 138;
  const estimatedAvgWpm = Math.max(70, Math.min(220, rawWpm));
  const typingMin = dictationWords / 42;
  const speakingMin = dictationWords / Math.max(90, estimatedAvgWpm);
  const minutesSavedVsTyping = Math.max(0, Math.round(typingMin - speakingMin));

  // Active streak days
  let activeStreakDays = 0;
  const now = new Date();
  for (let i = 0; i < 60; i++) {
    const d = new Date(now.getTime() - i * 86400_000);
    const key = toDayKey(d.getTime());
    if ((wordsByDay.get(key) ?? 0) > 0) {
      activeStreakDays++;
    } else if (i > 0) {
      break;
    }
  }

  // Last 7 days bar data
  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const last7Days: Array<{ label: string; dayKey: string; words: number }> = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400_000);
    const key = toDayKey(d.getTime());
    last7Days.push({
      label: dayNames[d.getDay()],
      dayKey: key,
      words: wordsByDay.get(key) ?? 0,
    });
  }

  return {
    totalWords,
    dictationWords,
    meetingWords,
    totalDictations,
    totalMeetings,
    estimatedAvgWpm,
    minutesSavedVsTyping,
    activeStreakDays,
    last7Days,
    todayAudioMinutes: Math.round(usage.groqAudioSec / 60),
  };
}
