import type { RecordingSession, TranscriptSegment } from "../types.js";

function formatIsoDate(epochMs: number): string {
  const d = new Date(epochMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatClock(epochMs: number): string {
  const d = new Date(epochMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatSpeaker(
  segment: TranscriptSegment,
  speakerMap?: Record<string, string>
): string {
  const base =
    segment.speakerLabel?.trim() ||
    (segment.speaker === "me" ? "Me" : segment.speaker === "others" ? "Others" : "Speaker");
  return speakerMap?.[base]?.trim() || base;
}

function escapeYaml(value: string): string {
  return JSON.stringify(value);
}

export function formatSingleSegmentMarkdownLine(
  segment: TranscriptSegment,
  speakerMap?: Record<string, string>
): string {
  return `- **[${formatClock(segment.recordedAt)}] ${formatSpeaker(
    segment,
    speakerMap
  )}:** ${segment.text.trim()}`;
}

export function formatSessionMarkdown(
  session: RecordingSession,
  segments: TranscriptSegment[]
): string {
  const ordered = [...segments].sort((a, b) => a.recordedAt - b.recordedAt);
  const dateStr = formatIsoDate(session.startedAt);
  const mins = Math.max(1, Math.round(session.durationSec / 60));

  const lines: string[] = [
    "---",
    `title: ${escapeYaml(session.title)}`,
    `date: ${dateStr}`,
    `started_at: ${new Date(session.startedAt).toISOString()}`,
    `mode: ${session.mode}`,
    `device: ${session.device}`,
    `duration_minutes: ${mins}`,
    `tags: [${session.tags.map((t) => escapeYaml(t)).join(", ")}]`,
    "---",
    "",
    `# ${session.title}`,
    "",
    `> **Date:** ${dateStr} · **Mode:** ${session.mode} · **Device:** ${session.device} · **Duration:** ~${mins} min`,
    "",
  ];

  if (session.summary) {
    lines.push("## Summary", "", session.summary.overview, "");
    if (session.summary.speakers && session.summary.speakers.length > 0) {
      lines.push("## Speakers", "");
      for (const sp of session.summary.speakers) {
        lines.push(`- **${sp.label}:** ${sp.role}`);
      }
      lines.push("");
    }
    if (session.summary.topics && session.summary.topics.length > 0) {
      lines.push("## Discussion Topics", "");
      for (const topic of session.summary.topics) {
        lines.push(`### [${topic.timestamp}] ${topic.heading}`, "");
        for (const b of topic.bullets) {
          lines.push(`- ${b}`);
        }
        lines.push("");
      }
    }
    if (session.summary.decisions && session.summary.decisions.length > 0) {
      lines.push("## Decisions", "");
      for (const dec of session.summary.decisions) {
        lines.push(`- ${dec}`);
      }
      lines.push("");
    }
    if (session.summary.keyPoints.length > 0) {
      lines.push("## Key Points", "");
      for (const kp of session.summary.keyPoints) {
        lines.push(`- ${kp}`);
      }
      lines.push("");
    }
    if (session.summary.actionItems.length > 0) {
      lines.push("## Action Items", "");
      for (const item of session.summary.actionItems) {
        const mark = item.done ? "x" : " ";
        const prio = item.priority === "high" ? " _(high)_" : "";
        lines.push(`- [${mark}] **${item.owner}:** ${item.task}${prio}`);
      }
      lines.push("");
    }
  }

  lines.push("## Transcript", "");
  if (ordered.length === 0) {
    lines.push("_No transcript segments recorded._");
  } else {
    for (const seg of ordered) {
      lines.push(formatSingleSegmentMarkdownLine(seg, session.speakerMap));
    }
  }
  lines.push("");

  return lines.join("\n");
}

export function formatDailyMarkdown(
  dateStr: string,
  entries: Array<{ session: RecordingSession; segments: TranscriptSegment[] }>
): string {
  const sorted = [...entries].sort((a, b) => a.session.startedAt - b.session.startedAt);
  const allTags = Array.from(new Set(sorted.flatMap((e) => e.session.tags)));

  const lines: string[] = [
    "---",
    `title: ${escapeYaml(`Fennec — ${dateStr}`)}`,
    `date: ${dateStr}`,
    `sessions: ${sorted.length}`,
    `tags: [${allTags.map((t) => escapeYaml(t)).join(", ")}]`,
    "---",
    "",
    `# Fennec — ${dateStr}`,
    "",
  ];

  for (const { session, segments } of sorted) {
    const startClock = formatClock(session.startedAt);
    lines.push(`## ${startClock} — ${session.title} (${session.mode}, ${session.device})`, "");

    if (session.summary) {
      lines.push(`**Summary:** ${session.summary.overview}`, "");
      if (session.summary.actionItems.length > 0) {
        for (const item of session.summary.actionItems) {
          lines.push(`- [${item.done ? "x" : " "}] **${item.owner}:** ${item.task}`);
        }
        lines.push("");
      }
    }

    const ordered = [...segments].sort((a, b) => a.recordedAt - b.recordedAt);
    for (const seg of ordered) {
      lines.push(formatSingleSegmentMarkdownLine(seg, session.speakerMap));
    }
    lines.push("");
  }

  return lines.join("\n");
}
