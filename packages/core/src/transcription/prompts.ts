import type { ScriptMode, SpeakerChannel } from "../types.js";

export const SILENCE_SENTINEL = "[SILENCE]";

export function buildTranscriptionPrompt(opts: {
  scriptMode: ScriptMode;
  speaker: SpeakerChannel;
  customVocabulary?: string[];
  isDictation?: boolean;
  activeApp?: string;
  styleInstruction?: string;
}): string {
  const {
    scriptMode,
    speaker,
    customVocabulary = [],
    isDictation = false,
    activeApp,
    styleInstruction,
  } = opts;

  const speakerContext =
    speaker === "me"
      ? "This audio comes from the user's microphone (speaker: Me)."
      : speaker === "others"
        ? "This audio comes from meeting/system output (speaker: Others on the call)."
        : "This audio may contain one or more speakers.";

  const scriptRule =
    scriptMode === "romanized"
      ? [
          "The speaker may naturally mix English with Hindi, Telugu, or other Indian languages (code-switching).",
          "Keep all English words in clean standard English.",
          "Write any Hindi, Telugu, or non-English spoken words phonetically in clean, natural Roman/Latin letters (e.g., 'Repu morning 10 ki call fix cheddam', 'Kal subah 10 baje sync kar lete hain').",
          "Do NOT output Devanagari, Telugu, or other non-Latin Unicode scripts in romanized mode.",
        ].join(" ")
      : scriptMode === "translate_en"
        ? [
            "The speaker may naturally mix English with Hindi, Telugu, or other languages.",
            "Translate all non-English speech naturally and accurately into clean, idiomatic English while keeping technical terms, names, and intent intact.",
          ].join(" ")
        : [
            "The speaker may naturally mix English with Hindi, Telugu, or other languages.",
            "Preserve English words in English and write Hindi/Telugu words in their native script accurately as spoken.",
          ].join(" ");

  const vocabRule =
    customVocabulary.length > 0
      ? `Pay special attention to spelling these custom names/terms accurately if heard: ${customVocabulary.join(", ")}.`
      : "";

  const appToneRule = activeApp?.trim()
    ? `Target app: ${activeApp}. ${styleInstruction || "Match punctuation and tone naturally."}`
    : styleInstruction?.trim()
      ? `Writing style: ${styleInstruction}`
      : "";

  if (isDictation) {
    return [
      "You are an ultra-accurate voice dictation engine (like Wispr Flow).",
      scriptRule,
      "1. SELF-CORRECTIONS: If the speaker corrects or changes their mind mid-sentence (e.g., 'Set up a meeting at 10pm... no, 9am' -> 'Set up a meeting at 9am'; 'send it to Rahul, sorry Priya' -> 'send it to Priya'; 'repu 5pm ki... ledu 9am ki' -> 'repu 9am ki'; 'kal shaam... nahi subah 10 baje' -> 'kal subah 10 baje'; 'scratch that...'), drop the discarded attempt and output ONLY the final corrected intent.",
      "2. FILLERS & FALSE STARTS: Remove filler words (um, uh, ah, you know, like), repetitions, and verbal stumbles while preserving the speaker's natural voice and meaning.",
      "3. CLEAN ORGANIZATION: Structure the text cleanly — format spoken enumerations ('first..., second..., third...' or '1..., 2..., 3...' or 'three things: ...') into crisp numbered or bulleted lists, split distinct thoughts in longer dictations into clean paragraphs, and format greetings/sign-offs neatly when dictating emails.",
      "4. Use crisp punctuation and capitalization ready to paste directly at the cursor.",
      appToneRule,
      vocabRule,
      `If there is only silence, breathing, or background noise with no intelligible speech, output exactly: ${SILENCE_SENTINEL}`,
      "Output ONLY the final polished text with no preamble, quotes, or commentary.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    "You are a precise audio transcription engine for personal lifelogs and work meetings.",
    speakerContext,
    scriptRule,
    "Preserve exact meaning, numbers, names, and technical terms. Punctuate cleanly into readable sentences.",
    "Do not hallucinate words during quiet stretches, music, keyboard typing, or background noise.",
    vocabRule,
    `If there is no intelligible human speech in this clip, output ONLY: ${SILENCE_SENTINEL}`,
    "Output ONLY the transcript text—no markdown headers, no metadata, no extra commentary.",
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildDictationCleanupPrompt(opts: {
  rawText: string;
  scriptMode: ScriptMode;
  customVocabulary?: string[];
  activeApp?: string;
  styleInstruction?: string;
}): string {
  const scriptGuidance =
    opts.scriptMode === "romanized"
      ? "Keep English words as-is and ensure any Hindi/Telugu words are written cleanly in readable Roman/Latin script (no Devanagari/Telugu Unicode)."
      : opts.scriptMode === "translate_en"
        ? "Translate any non-English words cleanly into natural English."
        : "Preserve native script for non-English words and English for English words.";

  const vocabRule =
    opts.customVocabulary && opts.customVocabulary.length > 0
      ? `Preferred spellings for names/terms: ${opts.customVocabulary.join(", ")}.`
      : "";

  const appRule = opts.activeApp?.trim()
    ? `Target destination app: ${opts.activeApp} (${
        opts.styleInstruction || "format punctuation, tone, and structure naturally for this app"
      }).`
    : opts.styleInstruction?.trim()
      ? `Writing style: ${opts.styleInstruction}`
      : "";

  return [
    "Clean up and organize the following raw speech-to-text dictation so it is ready to paste directly at the user's cursor (like Wispr Flow).",
    "Rules:",
    "1. SELF-CORRECTIONS: Whenever the speaker revises or overrides an earlier phrase ('at 10pm... no, 9am' -> 'at 9am'; 'actually make it...', 'sorry, I meant...', 'wait no...', 'scratch that...', 'nahi...', 'ledu...'), discard the old version and output ONLY the corrected intent.",
    "2. FILLERS & CLARITY: Remove filler words (um, uh, ah, like, you know), stutters, and false starts. Fix punctuation, capitalization, and obvious ASR typos without inventing new facts.",
    "3. SMART ORGANIZATION: Turn spoken lists/enumerations ('first..., second..., third...', 'one..., two...', 'we need to...') into clean numbered or bulleted lists. Split longer multi-topic dictations into tidy paragraphs, and structure email greetings/sign-offs cleanly.",
    `4. ${scriptGuidance}`,
    appRule ? `5. ${appRule}` : "",
    vocabRule ? `6. ${vocabRule}` : "",
    "7. Do NOT add preamble, metadata, explanations, markdown code fences, or surrounding quotes. Output ONLY the final polished dictation text.",
    "",
    "<raw_dictation>",
    opts.rawText,
    "</raw_dictation>",
  ]
    .filter(Boolean)
    .join("\n");
}

export function normalizeTranscriptText(raw: string): { text: string; isSilence: boolean } {
  const cleaned = raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();

  if (
    !cleaned ||
    cleaned === SILENCE_SENTINEL ||
    cleaned.toUpperCase() === "[SILENCE]" ||
    cleaned.toLowerCase() === "(silence)" ||
    cleaned.toLowerCase() === "silence" ||
    /^(thank you[.!]?|thanks for watching[.!]?|subtitles by .+)$/i.test(cleaned)
  ) {
    return { text: "", isSilence: true };
  }

  return { text: cleaned, isSilence: false };
}
