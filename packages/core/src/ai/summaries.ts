import type {
  ActionItem,
  MeetingTopic,
  RecordingSession,
  SessionSummary,
  TranscriptSegment,
} from "../types.js";
import { callGeminiGenerateContent } from "../transcription/gemini.js";

export type SummaryDetailLevel = "quick" | "deep";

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
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

async function callGroqJsonSummary(opts: {
  groqApiKey: string;
  model: string;
  prompt: string;
  maxTokens: number;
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
          content:
            "Return ONLY valid JSON matching keys: suggestedTitle (string), overview (string), keyPoints (string[]), actionItems ([{owner, task, priority}]), tags (string[]).",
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

/**
 * Generates either:
 * - `"quick"` (default): ultra-compact, low-token summary (~1-2s, <=450 output tokens) so every
 *   2-minute or 1-hour meeting gets a crisp title, 2-sentence brief & key bullets automatically.
 * - `"deep"` (optional on-demand): full executive brief with speaker roles, timestamped topics,
 *   decisions & exhaustive action items.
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
  fetchImpl?: typeof fetch;
}): Promise<GeneratedSessionMetadata & { modelUsed: string }> {
  const detailLevel: SummaryDetailLevel = opts.detailLevel ?? "deep";
  const ordered = [...opts.segments].sort(
    (a, b) => a.startOffsetSec - b.startOffsetSec || a.recordedAt - b.recordedAt
  );
  if (ordered.length === 0) {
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

  const transcriptText = ordered
    .map((seg) => {
      const mmss = formatOffsetMmSs(seg.startOffsetSec);
      const speakerLabel = resolveDisplaySpeaker(seg, opts.session.speakerMap);
      return `[${mmss}] ${speakerLabel}: ${seg.text}`;
    })
    .join("\n");

  const prompt =
    detailLevel === "quick"
      ? [
          "Write a compact, low-token summary of this meeting/voice note.",
          "The transcript may mix English, Hindi/Hinglish, and Telugu/Tenglish. Write clearly in English.",
          "Return compact JSON with ONLY:",
          "- suggestedTitle: 3-6 words",
          "- overview: 1-2 short sentences (max 45 words total)",
          "- keyPoints: 2-4 crisp bullets (max 15 words each)",
          "- actionItems: 0-4 concrete next steps (only if mentioned, else []) with owner & priority",
          "- tags: 2-4 lowercase single-word tags",
          "",
          `Session mode: ${opts.session.mode}`,
          "Transcript:",
          transcriptText,
        ].join("\n")
      : [
          "You are an executive meeting note-taker (like Wispr Flow / Granola) summarizing an online meeting, in-real-life conversation, or personal voice log.",
          "The transcript may freely mix English, Hindi/Hinglish, and Telugu/Tenglish. Understand all three languages accurately and write a crisp, structured brief in clear English while preserving exact names, figures, dates, commitments, and technical details.",
          "Guidelines:",
          "- suggestedTitle: Concise 3-7 word descriptive meeting title.",
          "- overview: 2-4 sentence executive summary of the conversation and main outcomes.",
          "- speakers: List each detected speaker (e.g. Me, Speaker 1, Speaker 2, or inferred name) with their concise role/perspective.",
          "- topics: Group major discussion sections with their approximate MM:SS timestamp and 2-4 concise bullet takeaways each.",
          "- decisions: Concrete conclusions, agreements, or key findings made during the session.",
          "- keyPoints: Top 4-8 crisp high-signal bullet points across the whole session.",
          "- actionItems: Every concrete follow-up, deliverable, or next step with clear owner (Me / Speaker 1 / person name) and priority (high | medium | low).",
          "- tags: 2-6 short lowercase topic tags.",
          "",
          `Session mode: ${opts.session.mode}`,
          "Transcript:",
          transcriptText,
        ].join("\n");

  const modelsToTry =
    detailLevel === "quick"
      ? Array.from(
          new Set(
            [
              "gemini-3.1-flash-lite",
              "gemini-3.5-flash-lite",
              opts.fallbackModel,
              opts.model,
            ].filter((m): m is string => Boolean(m && m.trim()))
          )
        )
      : Array.from(
          new Set(
            [
              opts.model,
              opts.fallbackModel ?? "gemini-3.6-flash",
              "gemini-3.5-flash-lite",
              "gemini-3.1-flash-lite",
            ].filter((m): m is string => Boolean(m && m.trim()))
          )
        );

  const maxOutputTokens = detailLevel === "quick" ? 480 : 8192;
  const schema = detailLevel === "quick" ? QUICK_SUMMARY_SCHEMA : DEEP_SUMMARY_SCHEMA;

  let rawJson = "";
  let modelUsed = modelsToTry[0] ?? opts.model;
  let lastErr: unknown = null;

  if (opts.apiKey.trim()) {
    for (const candidateModel of modelsToTry) {
      try {
        rawJson = await callGeminiGenerateContent({
          apiKey: opts.apiKey,
          model: candidateModel,
          responseMimeType: "application/json",
          responseSchema: schema,
          temperature: 0.15,
          disableThinking: true,
          maxOutputTokens,
          parts: [{ text: prompt }],
          fetchImpl: opts.fetchImpl,
        });
        if (rawJson.trim()) {
          modelUsed = candidateModel;
          break;
        }
      } catch (err) {
        lastErr = err;
      }
    }
  }

  // Automatic Groq LLM fallback so summaries still succeed if Gemini quota is busy or only Groq key is set
  if (!rawJson.trim() && opts.groqApiKey?.trim()) {
    try {
      const gm = opts.groqModel?.trim() || "qwen/qwen3.8-27b";
      rawJson = await callGroqJsonSummary({
        groqApiKey: opts.groqApiKey,
        model: gm,
        prompt,
        maxTokens: maxOutputTokens,
        fetchImpl: opts.fetchImpl,
      });
      if (rawJson.trim()) {
        modelUsed = gm;
      }
    } catch (err) {
      lastErr = err;
    }
  }

  if (!rawJson.trim()) {
    throw lastErr instanceof Error ? lastErr : new Error("Summary generation returned empty output.");
  }

  const cleaned = rawJson.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
  const parsed = JSON.parse(cleaned) as {
    suggestedTitle?: string;
    overview?: string;
    speakers?: Array<{ label?: string; role?: string }>;
    topics?: Array<{ heading?: string; timestamp?: string; bullets?: string[] }>;
    decisions?: string[];
    keyPoints?: string[];
    actionItems?: Array<{ owner?: string; task?: string; priority?: string }>;
    tags?: string[];
  };

  const actionItems: ActionItem[] = (parsed.actionItems ?? [])
    .filter((item) => Boolean(item.task?.trim()))
    .map((item, idx) => {
      const p = item.priority?.toLowerCase().trim();
      const priority: ActionItem["priority"] =
        p === "high" || p === "medium" || p === "low" ? p : "medium";
      return {
        id: `act-${Date.now()}-${idx}`,
        owner: item.owner?.trim() || "Me",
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
  const ordered = [...opts.segments].sort(
    (a, b) => a.startOffsetSec - b.startOffsetSec || a.recordedAt - b.recordedAt
  );
  const transcriptText = ordered
    .map((seg) => {
      const mmss = formatOffsetMmSs(seg.startOffsetSec);
      const speakerLabel = resolveDisplaySpeaker(seg, opts.session.speakerMap);
      return `[${mmss}] ${speakerLabel}: ${seg.text}`;
    })
    .join("\n");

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
          maxOutputTokens: 1600,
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
