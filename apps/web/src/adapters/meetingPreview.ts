import {
  deterministicRomanizeIndic,
  GeminiTranscribeLiveSession,
  type ScriptMode,
  type SpeakerChannel,
  type TranscriptSegment,
} from "@voicelog/core";
import type { LivePcmFrameEvent } from "./desktopBridge";

interface Heard {
  said: Array<{ text: string; endSec: number }>;
  now: string;
}

/**
 * Shows words within a second of being spoken in a meeting. The saved transcript, with its speaker
 * names, comes a little later and takes their place. Nothing from here is stored.
 */
export class MeetingPreview {
  private readonly sessions = new Map<SpeakerChannel, GeminiTranscribeLiveSession>();
  private readonly heard = new Map<SpeakerChannel, Heard>();

  constructor(
    private readonly opts: {
      apiKey: string;
      vocabulary: string[];
      scriptMode: ScriptMode;
      channels: SpeakerChannel[];
      onText: (text: string) => void;
    }
  ) {
    for (const channel of opts.channels) {
      const heard: Heard = { said: [], now: "" };
      this.heard.set(channel, heard);
      const session = new GeminiTranscribeLiveSession({
        apiKey: opts.apiKey,
        speaker: channel,
        customVocabulary: opts.vocabulary,
        onInterimText: (ev) => {
          heard.now = ev.text.trim();
          this.show();
        },
        onFinalUtterance: (ev) => {
          heard.said.push({ text: ev.text, endSec: ev.endOffsetSec });
          heard.now = "";
          this.show();
        },
      });
      this.sessions.set(channel, session);
      void session.start();
    }
  }

  push(frame: LivePcmFrameEvent): void {
    this.sessions.get(frame.speaker)?.pushPcm16Base64(frame.pcm16Base64, frame.offsetSec, frame.durationSec);
  }

  /** Drops words that are in the saved transcript now. */
  transcriptGrew(segments: TranscriptSegment[]): void {
    for (const [channel, heard] of this.heard) {
      const upTo = segments.reduce((m, s) => (s.speaker === channel ? Math.max(m, s.endOffsetSec) : m), 0);
      heard.said = heard.said.filter((h) => h.endSec > upTo + 1);
    }
    this.show();
  }

  stop(): void {
    for (const s of this.sessions.values()) void s.stop().catch(() => {});
    this.sessions.clear();
    this.heard.clear();
    this.opts.onText("");
  }

  private show(): void {
    const lines: string[] = [];
    for (const [channel, heard] of this.heard) {
      let text = [...heard.said.map((h) => h.text), heard.now].filter(Boolean).join(" ").slice(-280);
      if (!text) continue;
      if (this.opts.scriptMode === "romanized") text = deterministicRomanizeIndic(text);
      lines.push(this.heard.size > 1 ? `${channel === "me" ? "Me" : "Others"}: ${text}` : text);
    }
    this.opts.onText(lines.join("\n"));
  }
}
