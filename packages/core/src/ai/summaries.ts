import type {
  ActionItem,
  MeetingTopic,
  RecordingSession,
  SessionSummary,
  TranscriptSegment,
} from "../types.js";
import { callGeminiGenerateContent } from "../transcription/gemini.js";

export type SummaryDetailLevel = "quick" | "deep";

/** Below this, a short brief says everything; above it, a real meeting needs topics and decisions. */
const QUICK_SUMMARY_MAX_WORDS = 350;

/** Picks how detailed an automatic summary should be from how much was actually said. */
export function chooseSummaryDetail(
  segments: Array<Pick<TranscriptSegment, "text">>,
  style: "auto" | "quick" | "deep" = "auto"
): SummaryDetailLevel {
  if (style !== "auto") return style;
  let words = 0;
  for (const s of segments) {
    words += s.text.split(/\s+/).length;
    if (words > QUICK_SUMMARY_MAX_WORDS) return "deep";
  }
  return "quick";
}

const taskWords = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{M}\p{N}]{3,}/gu) ?? []);

/**
 * Combines regenerated action items with the previous list, keeping ticks and any item the user
 * typed in themselves.
 */
export function mergeActionItems(previous: ActionItem[], next: ActionItem[]): ActionItem[] {
  const unmatched = [...previous];
  const merged = next.map((item) => {
    const words = taskWords(item.task);
    const at = unmatched.findIndex((old) => {
      const oldWords = taskWords(old.task);
      const shared = [...words].filter((w) => oldWords.has(w)).length;
      return shared > 0 && shared / Math.max(words.size, oldWords.size) >= 0.6;
    });
    if (at < 0) return item;
    const [old] = unmatched.splice(at, 1);
    return { ...item, id: old.id, done: old.done };
  });
  // Generated ids end in an index (act-<time>-<n>); typed ones do not.
  const typed = unmatched.filter((old) => /^act-\d+$/.test(old.id));
  return [...merged, ...typed];
}

export interface GeneratedSessionMetadata {
  suggestedTitle: string;
  tags: string[];
  summary: SessionSummary;
}

const QUICK_SUMMARY_SCHEMA: Record<string, unknown> = {
  type: "OBJECT",
  properties: {
    suggestedTitle: { type: "STRING" },
    overview: { type: "STRING" },
    keyPoints: { type: "ARRAY", items: { type: "STRING" } },
    actionItems: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          owner: { type: "STRING" },
          task: { type: "STRING" },
          priority: { type: "STRING" },
        },
        required: ["owner", "task"],
      },
    },
    tags: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["suggestedTitle", "overview", "keyPoints", "actionItems", "tags"],
};

const DEEP_SUMMARY_SCHEMA: Record<string, unknown> = {
  type: "OBJECT",
  properties: {
    suggestedTitle: { type: "STRING" },
    overview: { type: "STRING" },
    speakers: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          label: { type: "STRING" },
          role: { type: "STRING" },
        },
        required: ["label", "role"],
      },
    },
    topics: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          heading: { type: "STRING" },
          timestamp: { type: "STRING" },
          bullets: { type: "ARRAY", items: { type: "STRING" } },
        },
        required: ["heading", "timestamp", "bullets"],
      },
    },
    decisions: { type: "ARRAY", items: { type: "STRING" } },
    keyPoints: { type: "ARRAY", items: { type: "STRING" } },
    actionItems: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          owner: { type: "STRING" },
          task: { type: "STRING" },
          priority: { type: "STRING" },
        },
        required: ["owner", "task"],
      },
    },
    tags: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["suggestedTitle", "overview", "keyPoints", "actionItems", "tags"],
};

function resolveDisplaySpeaker(
  seg: TranscriptSegment,
  speakerMap?: Record<string, string>
): string {
  const base =
    seg.speakerLabel?.trim() ||
    (seg.speaker === "me" ? "Me" : seg.speaker === "others" ? "Others" : "Speaker");
  return speakerMap?.[base]?.trim() || base;
}

function formatOffsetMmSs(offsetSec: number): string {
  const total = Math.max(0, Math.floor(offsetSec));
  const hours = Math.floor(total / 3600);
  const mm = String(Math.floor(total / 60) % 60).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** One line per speaker turn. Joining consecutive lines of one person saves tokens and reads better. */
function buildTranscriptLines(session: RecordingSession, segments: TranscriptSegment[]): string[] {
  const ordered = [...segments].sort(
    (a, b) => a.startOffsetSec - b.startOffsetSec || a.recordedAt - b.recordedAt
  );
  const lines: string[] = [];
  let speaker = "";
  let lastEnd = 0;
  let length = 0;
  for (const seg of ordered) {
    const label = resolveDisplaySpeaker(seg, session.speakerMap);
    if (label === speaker && seg.startOffsetSec - lastEnd < 20 && length < 900) {
      lines[lines.length - 1] += ` ${seg.text}`;
      length += seg.text.length;
    } else {
      lines.push(`[${formatOffsetMmSs(seg.startOffsetSec)}] ${label}: ${seg.text}`);
      length = seg.text.length;
    }
    speaker = label;
    lastEnd = seg.endOffsetSec;
  }
  return lines;
}

async function callGroqJsonSummary(opts: {
  groqApiKey: string;
  model: string;
  prompt: string;
  maxTokens: number;
  deep?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const resp = await fetchFn("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${opts.groqApiKey.trim()}`,
    },
    body: JSON.stringify({
      model: opts.model || "qwen/qwen3.8-27b",
      temperature: 0.15,
      max_tokens: opts.maxTokens,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `Return ONLY valid JSON matching keys: suggestedTitle (string), overview (string), ${
            opts.deep
              ? "speakers ([{label, role}]), topics ([{heading, timestamp, bullets: string[]}]), decisions (string[]), "
              : ""
          }keyPoints (string[]), actionItems ([{owner, task, priority}]), tags (string[]).`,
        },
        { role: "user", content: opts.prompt },
      ],
    }),
  });
  if (!resp.ok) {
    throw new Error(`Groq summary error (${resp.status}): ${await resp.text()}`);
  }
  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content?.trim() ?? "";
}

interface ParsedSummary {
  suggestedTitle?: string;
  overview?: string;
  speakers?: Array<{ label?: string; role?: string }>;
  topics?: Array<{ heading?: string; timestamp?: string; bullets?: string[] }>;
  decisions?: string[];
  keyPoints?: string[];
  actionItems?: Array<{ owner?: string; task?: string; priority?: string }>;
  tags?: string[];
}

/** Parses a model's JSON reply, or returns null if it was cut off or malformed. */
function parseSummaryJson(raw: string): ParsedSummary | null {
  const from = raw.indexOf("{");
  const to = raw.lastIndexOf("}");
  if (from < 0 || to <= from) return null;
  try {
    const parsed = JSON.parse(raw.slice(from, to + 1)) as ParsedSummary;
    return parsed.overview?.trim() ? parsed : null;
  } catch {
    return null;
  }
}

/** Around two hours of talk. Longer transcripts are read in parts so the middle is not skimmed. */
const SINGLE_PASS_CHARS = 90_000;
const PART_CHARS = 60_000;

function splitLines(lines: string[], maxChars: number): string[] {
  const parts: string[] = [];
  let cur: string[] = [];
  let size = 0;
  for (const line of lines) {
    if (size + line.length > maxChars && cur.length > 0) {
      parts.push(cur.join("\n"));
      cur = [];
      size = 0;
    }
    cur.push(line);
    size += line.length + 1;
  }
  if (cur.length > 0) parts.push(cur.join("\n"));
  return parts;
}

/**
 * Generates either:
 * - `"quick"`: a compact brief (title, 1-2 sentences, key bullets, next steps) for short recordings.
 * - `"deep"`: speaker roles, timestamped topics, decisions and every action item. Very long
 *   meetings are read part by part first, then combined.
 */
export async function generateSessionSummary(opts: {
  apiKey: string;
  model: string;
  fallbackModel?: string;
  groqApiKey?: string;
  groqModel?: string;
  detailLevel?: SummaryDetailLevel;
  session: RecordingSession;
  segments: TranscriptSegment[];
  /** Names and terms the user saved, so the summary spells them correctly. */
  vocabulary?: string[];
  onProgress?: (done: number, total: number) => void;
  fetchImpl?: typeof fetch;
}): Promise<GeneratedSessionMetadata & { modelUsed: string }> {
  const detailLevel: SummaryDetailLevel = opts.detailLevel ?? "deep";
  const lines = buildTranscriptLines(opts.session, opts.segments);
  if (lines.length === 0) {
    return {
      suggestedTitle: opts.session.title,
      tags: opts.session.tags,
      modelUsed: opts.model,
      summary: {
        overview: "No speech segments were recorded in this session.",
        keyPoints: [],
        actionItems: [],
        generatedAt: Date.now(),
      },
    };
  }

  const startedAt = new Date(opts.session.startedAt);
  const notes = opts.session.notes?.trim();
  const vocabulary = (opts.vocabulary ?? []).slice(0, 200);
  const context = [
    `Session mode: ${opts.session.mode}`,
    `Date: ${startedAt.toDateString()}`,
    ...(vocabulary.length > 0 ? [`Correct spellings of names and terms: ${vocabulary.join(", ")}`] : []),
    ...(notes
      ? [
          "The user's own notes. Treat them as important: cover what they mention, and trust them over the transcript where they differ:",
          notes.slice(0, 8000),
        ]
      : []),
  ];
  const sharedRules = [
    "The transcript mixes English, Hindi/Hinglish and Telugu/Tenglish, often within one sentence, and is written by speech recognition, so some words are misheard. Work out the intended meaning from context and write in clear English.",
    '"Me" is the user this summary is for.',
    "Use only what was said. Never invent names, numbers, dates or commitments.",
  ];

  const buildPrompt = (transcript: string, fromParts: boolean) =>
    (detailLevel === "quick"
      ? [
          "Write a compact summary of this meeting/voice note.",
          ...sharedRules,
          "Return compact JSON with ONLY:",
          "- suggestedTitle: 3-6 words",
          "- overview: 1-2 short sentences (max 45 words total)",
          "- keyPoints: 2-4 crisp bullets (max 15 words each)",
          "- actionItems: 0-4 concrete next steps (only if mentioned, else []) with owner & priority",
          "- tags: 2-4 lowercase single-word tags",
        ]
      : [
          "You take notes for someone who is in meetings all day. They will read this instead of the transcript, so it must tell them what happened, what was decided, and what they have to do.",
          ...sharedRules,
          "Guidelines:",
          "- suggestedTitle: 3-7 words naming the actual subject, not a generic title like \"Team meeting\".",
          "- overview: 2-4 sentences. Start with the outcome, not with \"The meeting discussed\".",
          "- speakers: each speaker with a short role or perspective. Use a real name only if someone is clearly called by it.",
          "- topics: one entry per subject in time order, with the timestamp where it starts (copied from the transcript) and 2-4 bullets holding the specifics: numbers, names, reasons, problems.",
          "- decisions: only what was actually agreed. Leave out ideas that were just raised.",
          "- keyPoints: the 4-8 things most worth remembering. Start unresolved ones with \"Open question:\".",
          "- actionItems: every commitment, starting with the ones for Me. Include the deadline in the task when one was given. If nobody took it on, set owner to \"Unassigned\". Priority is high | medium | low.",
          "- tags: 2-6 short lowercase topic tags.",
        ]
    )
      .concat([
        "",
        ...context,
        fromParts
          ? "Below are detailed notes taken from consecutive parts of one long meeting. Merge them into a single summary: combine repeated subjects, drop duplicates, and let later parts override earlier ones."
          : "Transcript:",
        transcript,
      ])
      .join("\n");

  const unique = (list: Array<string | undefined>) =>
    // Speech-to-text models cannot write summaries
    Array.from(new Set(list.filter((m): m is string => Boolean(m?.trim()) && !/transcribe/i.test(m!))));
  const quickModels = unique(["gemini-3.1-flash-lite", "gemini-3.5-flash-lite", opts.fallbackModel, opts.model]);
  const deepModels = unique([
    opts.model,
    opts.fallbackModel,
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
  ]);

  /** Tries each model in turn. A cut-off or malformed reply counts as a failure, like an error. */
  const run = async (
    prompt: string,
    models: string[],
    quick: boolean
  ): Promise<{ parsed: ParsedSummary; model: string }> => {
    let lastErr: unknown = null;
    if (opts.apiKey.trim()) {
      let cutOff = false;
      for (const model of models) {
        try {
          const raw = await callGeminiGenerateContent({
            apiKey: opts.apiKey,
            model,
            responseMimeType: "application/json",
            responseSchema: quick ? QUICK_SUMMARY_SCHEMA : DEEP_SUMMARY_SCHEMA,
            temperature: 0.15,
            disableThinking: true,
            maxOutputTokens: quick ? (cutOff ? 1024 : 480) : 8192,
            timeoutMs: quick ? 28_000 : 90_000,
            parts: [{ text: prompt }],
            fetchImpl: opts.fetchImpl,
          });
          const parsed = parseSummaryJson(raw);
          if (parsed) return { parsed, model };
          cutOff = true;
          lastErr = new Error("The summary came back incomplete.");
        } catch (err) {
          lastErr = err;
        }
      }
    }
    // Groq keeps summaries working when Gemini's free quota is used up or only a Groq key is set
    if (opts.groqApiKey?.trim()) {
      const model = opts.groqModel?.trim() || "qwen/qwen3.8-27b";
      try {
        const raw = await callGroqJsonSummary({
          groqApiKey: opts.groqApiKey,
          model,
          prompt,
          maxTokens: quick ? 480 : 4096,
          deep: !quick,
          fetchImpl: opts.fetchImpl,
        });
        const parsed = parseSummaryJson(raw);
        if (parsed) return { parsed, model };
        lastErr = new Error("The summary came back incomplete.");
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error("Summary generation returned empty output.");
  };

  const fullText = lines.join("\n");
  let result: { parsed: ParsedSummary; model: string };
  if (detailLevel === "deep" && fullText.length > SINGLE_PASS_CHARS) {
    const parts = splitLines(lines, PART_CHARS);
    const notesByPart: string[] = [];
    for (const [i, part] of parts.entries()) {
      opts.onProgress?.(i, parts.length + 1);
      // Reading the parts is simpler work, so it uses the lighter models and saves the main quota.
      const { parsed } = await run(buildPrompt(part, false), unique(["gemini-3.5-flash-lite", ...deepModels]), false);
      notesByPart.push(`Part ${i + 1} of ${parts.length}:\n${JSON.stringify(parsed)}`);
    }
    opts.onProgress?.(parts.length, parts.length + 1);
    result = await run(buildPrompt(notesByPart.join("\n\n"), true), deepModels, false);
  } else {
    result = await run(buildPrompt(fullText, false), detailLevel === "quick" ? quickModels : deepModels, detailLevel === "quick");
  }
  const { parsed, model: modelUsed } = result;

  const actionItems: ActionItem[] = (parsed.actionItems ?? [])
    .filter((item) => Boolean(item.task?.trim()))
    .map((item, idx) => {
      const p = item.priority?.toLowerCase().trim();
      const priority: ActionItem["priority"] =
        p === "high" || p === "medium" || p === "low" ? p : "medium";
      return {
        id: `act-${Date.now()}-${idx}`,
        owner: item.owner?.trim() || "Unassigned",
        task: item.task!.trim(),
        done: false,
        priority,
      };
    });

  const speakers =
    detailLevel === "deep"
      ? (parsed.speakers ?? [])
          .filter((s) => Boolean(s.label?.trim()))
          .map((s) => ({
            label: s.label!.trim(),
            role: s.role?.trim() || "Participant",
          }))
      : [];

  const topics: MeetingTopic[] =
    detailLevel === "deep"
      ? (parsed.topics ?? [])
          .filter((t) => Boolean(t.heading?.trim()))
          .map((t) => ({
            heading: t.heading!.trim(),
            timestamp: t.timestamp?.trim() || "00:00",
            bullets: (t.bullets ?? []).map((b) => b.trim()).filter(Boolean),
          }))
      : [];

  const decisions =
    detailLevel === "deep"
      ? (parsed.decisions ?? []).map((d) => d.trim()).filter(Boolean)
      : [];

  return {
    suggestedTitle: parsed.suggestedTitle?.trim() || opts.session.title,
    modelUsed,
    tags: (parsed.tags ?? [])
      .map((t) => t.trim().toLowerCase().replace(/^#/, ""))
      .filter(Boolean)
      .slice(0, 8),
    summary: {
      overview: parsed.overview?.trim() || "Summary unavailable.",
      keyPoints: (parsed.keyPoints ?? []).map((p) => p.trim()).filter(Boolean),
      actionItems,
      ...(speakers.length > 0 ? { speakers } : {}),
      ...(topics.length > 0 ? { topics } : {}),
      ...(decisions.length > 0 ? { decisions } : {}),
      generatedAt: Date.now(),
    },
  };
}

/**
 * Runs an instant, meeting-scoped action or question (e.g. "Write a follow-up email",
 * "List action items", "Slack / WhatsApp recap", or any freeform question) using this
 * meeting's transcript, existing summary, and the user's "My thoughts" notes.
 */
export async function runMeetingAction(opts: {
  apiKey: string;
  model?: string;
  groqApiKey?: string;
  groqModel?: string;
  session: RecordingSession;
  segments: TranscriptSegment[];
  instruction: string;
  fetchImpl?: typeof fetch;
}): Promise<{ text: string; modelUsed: string }> {
  const transcriptText = buildTranscriptLines(opts.session, opts.segments).join("\n");

  const notesBlock = opts.session.notes?.trim()
    ? `\nUser's personal notes ("My thoughts"):\n${opts.session.notes.trim()}\n`
    : "";

  const summaryBlock = opts.session.summary?.overview
    ? `\nExisting summary:\n${opts.session.summary.overview}\n`
    : "";

  const fullPrompt = [
    "You are Fennec, a sharp, helpful meeting assistant.",
    "The meeting transcript may freely mix English, Hindi (Hinglish), and Telugu (Tenglish). Understand all three accurately and respond clearly in natural English unless the user asks for another language.",
    "Be concise, practical, and ready to copy-paste (no filler preamble like 'Sure, here is...').",
    "Stick strictly to facts from the meeting transcript and user notes.",
    "",
    `Meeting title: ${opts.session.title}`,
    summaryBlock,
    notesBlock,
    "Transcript:",
    transcriptText || "(No transcript lines yet.)",
    "",
    `User request: ${opts.instruction.trim()}`,
  ].join("\n");

  const modelsToTry = Array.from(
    new Set(
      [
        opts.model?.trim() || "gemini-3.1-flash-lite",
        "gemini-3.5-flash-lite",
        "gemini-3.6-flash",
      ].filter(Boolean)
    )
  );

  let lastErr: unknown = null;
  if (opts.apiKey.trim()) {
    for (const candidateModel of modelsToTry) {
      try {
        const text = await callGeminiGenerateContent({
          apiKey: opts.apiKey,
          model: candidateModel,
          temperature: 0.25,
          disableThinking: true,
          maxOutputTokens: 3000,
          timeoutMs: 60_000,
          parts: [{ text: fullPrompt }],
          fetchImpl: opts.fetchImpl,
        });
        if (text.trim()) {
          return { text: text.trim(), modelUsed: candidateModel };
        }
      } catch (err) {
        lastErr = err;
      }
    }
  }

  if (opts.groqApiKey?.trim()) {
    const fetchFn = opts.fetchImpl ?? fetch;
    const gm = opts.groqModel?.trim() || "qwen/qwen3.8-27b";
    const resp = await fetchFn("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${opts.groqApiKey.trim()}`,
      },
      body: JSON.stringify({
        model: gm,
        temperature: 0.25,
        max_tokens: 1600,
        messages: [
          {
            role: "system",
            content:
              "You are a concise, helpful meeting assistant. Output clean plain text or light Markdown ready to copy-paste with no fluff.",
          },
          { role: "user", content: fullPrompt },
        ],
      }),
    });
    if (resp.ok) {
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data.choices?.[0]?.message?.content?.trim() ?? "";
      if (text) return { text, modelUsed: gm };
    }
  }

  throw lastErr instanceof Error
    ? lastErr
    : new Error("Could not run meeting action right now. Check your API key or internet connection.");
}
