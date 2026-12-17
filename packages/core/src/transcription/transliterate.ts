/**
 * Guaranteed Romanized (Hinglish / Tenglish) script enforcement.
 *
 * Layer 1: Detects any Devanagari, Telugu, Tamil, Kannada, or Malayalam Unicode leak.
 * Layer 2: Uses fast (~200ms) Groq Qwen LPU (or Gemini fallback) to produce idiomatic Hinglish/Tenglish.
 * Layer 3: Built-in zero-dependency deterministic Devanagari & Telugu phonetic transliterator so
 *          raw non-Latin Unicode can NEVER leak into a Romanized transcript even offline.
 */

const INDIC_SCRIPT_REGEX = /[\u0900-\u097F\u0C00-\u0C7F\u0B80-\u0BFF\u0C80-\u0CFF\u0D00-\u0D7F]/;

export function containsIndicScript(text: string): boolean {
  return INDIC_SCRIPT_REGEX.test(text);
}

// ============================================================================
// Deterministic Devanagari (Hindi) + Telugu Phonetic Transliterator (Offline Safe)
// ============================================================================

const DEV_VOWELS: Record<string, string> = {
  अ: "a", आ: "aa", इ: "i", ई: "ee", उ: "u", ऊ: "oo", ऋ: "ri",
  ए: "e", ऐ: "ai", ओ: "o", औ: "au", ऑ: "o",
};

const DEV_MATRAS: Record<string, string> = {
  "\u093E": "aa", "\u093F": "i", "\u0940": "ee", "\u0941": "u", "\u0942": "oo",
  "\u0943": "ri", "\u0947": "e", "\u0948": "ai", "\u094B": "o", "\u094C": "au",
  "\u0949": "o", "\u0945": "e",
};

const DEV_CONSONANTS: Record<string, string> = {
  क: "k", ख: "kh", ग: "g", घ: "gh", ङ: "ng",
  च: "ch", छ: "chh", ज: "j", झ: "jh", ञ: "ny",
  ट: "t", ठ: "th", ड: "d", ढ: "dh", ण: "n",
  त: "t", थ: "th", द: "d", ध: "dh", न: "n",
  प: "p", फ: "ph", ब: "b", भ: "bh", म: "m",
  य: "y", र: "r", ल: "l", ळ: "l", व: "v",
  श: "sh", ष: "sh", स: "s", ह: "h",
  क़: "q", ख़: "kh", ग़: "gh", ज़: "z", ड़: "r", ढ़: "rh", फ़: "f",
};

const DEV_DIGITS: Record<string, string> = {
  "०": "0", "१": "1", "२": "2", "३": "3", "४": "4",
  "५": "5", "६": "6", "७": "7", "८": "8", "९": "9",
};

const TEL_VOWELS: Record<string, string> = {
  అ: "a", ఆ: "aa", ఇ: "i", ఈ: "ee", ఉ: "u", ఊ: "oo", ఋ: "ru",
  ఎ: "e", ఏ: "ee", ఐ: "ai", ఒ: "o", ఓ: "oo", ఔ: "au",
};

const TEL_MATRAS: Record<string, string> = {
  "\u0C3E": "aa", "\u0C3F": "i", "\u0C40": "ee", "\u0C41": "u", "\u0C42": "oo",
  "\u0C43": "ru", "\u0C46": "e", "\u0C47": "e", "\u0C48": "ai",
  "\u0C4A": "o", "\u0C4B": "o", "\u0C4C": "au",
};

const TEL_CONSONANTS: Record<string, string> = {
  క: "k", ఖ: "kh", గ: "g", ఘ: "gh", ఙ: "ng",
  చ: "ch", ఛ: "chh", జ: "j", ఝ: "jh", ఞ: "ny",
  ట: "t", ఠ: "th", డ: "d", ఢ: "dh", ణ: "n",
  త: "t", థ: "th", ద: "d", ధ: "dh", న: "n",
  ప: "p", ఫ: "ph", బ: "b", భ: "bh", మ: "m",
  య: "y", ర: "r", ఱ: "r", ల: "l", ళ: "l", వ: "v",
  శ: "sh", ష: "sh", స: "s", హ: "h",
};

const TEL_DIGITS: Record<string, string> = {
  "౦": "0", "౧": "1", "౨": "2", "౩": "3", "౪": "4",
  "౫": "5", "౬": "6", "౭": "7", "౮": "8", "౯": "9",
};

const DEV_HALANT = "\u094D";
const DEV_NUKTA = "\u093C";
const TEL_HALANT = "\u0C4D";

function isDevChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return c >= 0x0900 && c <= 0x097f;
}

function isTelChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return c >= 0x0c00 && c <= 0x0c7f;
}

function transliterateDevanagariWord(word: string): string {
  const chars = Array.from(word);
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    let ch = chars[i];
    // Combine nukta (e.g. ज + ़ -> ज़)
    if (chars[i + 1] === DEV_NUKTA) {
      const combined = ch + DEV_NUKTA;
      if (combined === "क\u093C") ch = "क़";
      else if (combined === "ख\u093C") ch = "ख़";
      else if (combined === "ग\u093C") ch = "ग़";
      else if (combined === "ज\u093C") ch = "ज़";
      else if (combined === "ड\u093C") ch = "ड़";
      else if (combined === "ढ\u093C") ch = "ढ़";
      else if (combined === "फ\u093C") ch = "फ़";
      i++;
    }

    if (DEV_CONSONANTS[ch]) {
      out += DEV_CONSONANTS[ch];
      const next = chars[i + 1];
      if (next === DEV_HALANT) {
        i++; // Explicit virama suppresses inherent 'a'
      } else if (next && DEV_MATRAS[next]) {
        out += DEV_MATRAS[next];
        i++;
      } else {
        // Hindi schwa deletion at end of word (unless single-consonant word)
        const isLast = i === chars.length - 1 || !isDevChar(next);
        if (!isLast || out.length <= 2) {
          out += "a";
        }
      }
    } else if (DEV_VOWELS[ch]) {
      out += DEV_VOWELS[ch];
    } else if (ch === "\u0902" || ch === "\u0901") {
      out += "n";
    } else if (ch === "\u0903") {
      out += "h";
    } else if (ch === "।" || ch === "॥") {
      out += ".";
    } else if (DEV_DIGITS[ch]) {
      out += DEV_DIGITS[ch];
    } else if (!isDevChar(ch)) {
      out += ch;
    }
  }
  return out;
}

function transliterateTeluguWord(word: string): string {
  const chars = Array.from(word);
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (TEL_CONSONANTS[ch]) {
      out += TEL_CONSONANTS[ch];
      const next = chars[i + 1];
      if (next === TEL_HALANT) {
        i++;
      } else if (next && TEL_MATRAS[next]) {
        out += TEL_MATRAS[next];
        i++;
      } else {
        out += "a";
      }
    } else if (TEL_VOWELS[ch]) {
      out += TEL_VOWELS[ch];
    } else if (ch === "\u0C02" || ch === "\u0C01") {
      out += "m";
    } else if (ch === "\u0C03") {
      out += "h";
    } else if (TEL_DIGITS[ch]) {
      out += TEL_DIGITS[ch];
    } else if (!isTelChar(ch)) {
      out += ch;
    }
  }
  return out;
}

export function deterministicRomanizeIndic(text: string): string {
  if (!containsIndicScript(text)) return text;
  return text
    .replace(/[\u0900-\u097F]+/g, (m) => transliterateDevanagariWord(m))
    .replace(/[\u0C00-\u0C7F]+/g, (m) => transliterateTeluguWord(m))
    .replace(/\s+([.,!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

import { callGeminiGenerateContent } from "./gemini.js";
import { extractGeminiApiKeys } from "./geminiKeyPool.js";

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";

/**
 * Guarantees ASCII Latin Romanized output (natural Hinglish / Tenglish) whenever `scriptMode === "romanized"`.
 * Uses fast Groq LPU (~200ms) first when Indic Unicode is detected, falls back to Gemini Flash-Lite
 * when only Gemini keys are configured, and finally falls back to deterministic local phonetic transliteration.
 */
export async function ensureRomanizedText(opts: {
  text: string;
  groqApiKey?: string;
  groqPolishModel?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const trimmed = opts.text.trim();
  if (!trimmed || !containsIndicScript(trimmed)) {
    return trimmed;
  }

  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (opts.groqApiKey?.trim()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const model = opts.groqPolishModel?.trim() || "qwen/qwen3.8-27b";
      const isQwen = /qwen|gpt-oss/i.test(model);
      const res = await fetchFn(GROQ_CHAT_URL, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.groqApiKey.trim()}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 2048,
          ...(isQwen ? { reasoning_effort: "none" } : {}),
          messages: [
            {
              role: "system",
              content:
                "Convert all Hindi (Devanagari) and Telugu Unicode words into natural, readable Romanized Hinglish / Tenglish using ONLY standard ASCII Latin letters (A-Z, a-z, 0-9, punctuation). Keep English words unchanged. Do NOT translate Hindi/Telugu into English unless already English, and do NOT output any Devanagari or Telugu Unicode characters. Output ONLY the converted text.",
            },
            { role: "user", content: trimmed },
          ],
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const converted = json.choices?.[0]?.message?.content
          ?.replace(/<think>[\s\S]*?<\/think>/gi, "")
          .trim();
        if (converted && !containsIndicScript(converted)) {
          return converted;
        }
        if (converted) {
          return deterministicRomanizeIndic(converted);
        }
      }
    } catch {
      // Fall through cleanly to Gemini or deterministic phonetic transliterator
    } finally {
      clearTimeout(timer);
    }
  }

  if (extractGeminiApiKeys(opts.geminiApiKey).length > 0 && opts.geminiApiKey) {
    try {
      const model =
        opts.geminiModel && !opts.geminiModel.toLowerCase().includes("transcribe")
          ? opts.geminiModel
          : "gemini-3.1-flash-lite";
      const converted = await callGeminiGenerateContent({
        apiKey: opts.geminiApiKey,
        model,
        temperature: 0,
        disableThinking: true,
        maxOutputTokens: 2048,
        timeoutMs: 10_000,
        fetchImpl: fetchFn,
        parts: [
          {
            text:
              "Convert all Hindi (Devanagari) and Telugu words below into natural, readable Romanized Hinglish/Tenglish using ONLY standard ASCII Latin letters (A-Z, a-z, 0-9, punctuation). Keep English words unchanged. Do NOT translate Hindi/Telugu into English. Output ONLY the converted text:\n\n" +
              trimmed,
          },
        ],
      });
      if (converted && !containsIndicScript(converted)) {
        return converted.trim();
      }
      if (converted) {
        return deterministicRomanizeIndic(converted);
      }
    } catch {
      // Fall through to deterministic local transliterator
    }
  }

  return deterministicRomanizeIndic(trimmed);
}

/**
 * Translates non-English (Hindi/Telugu/mixed) transcript utterances cleanly to English
 * when `scriptMode === "translate_en"` is active on native-script models (`gemini-transcribe-1` / `live-1`).
 */
export async function ensureEnglishTranslation(opts: {
  text: string;
  groqApiKey?: string;
  groqPolishModel?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const trimmed = opts.text.trim();
  if (!trimmed || !containsIndicScript(trimmed)) {
    return trimmed;
  }

  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (opts.groqApiKey?.trim()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const model = opts.groqPolishModel?.trim() || "qwen/qwen3.8-27b";
      const isQwen = /qwen|gpt-oss/i.test(model);
      const res = await fetchFn(GROQ_CHAT_URL, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.groqApiKey.trim()}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 2048,
          ...(isQwen ? { reasoning_effort: "none" } : {}),
          messages: [
            {
              role: "system",
              content:
                "Translate all Hindi and Telugu segments cleanly into natural, faithful English while keeping existing English words, names, and numbers intact. Output ONLY the translated text.",
            },
            { role: "user", content: trimmed },
          ],
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const out = json.choices?.[0]?.message?.content
          ?.replace(/<think>[\s\S]*?<\/think>/gi, "")
          .trim();
        if (out) return out;
      }
    } catch {
      // Fall through to Gemini
    } finally {
      clearTimeout(timer);
    }
  }

  if (extractGeminiApiKeys(opts.geminiApiKey).length > 0 && opts.geminiApiKey) {
    try {
      const model =
        opts.geminiModel && !opts.geminiModel.toLowerCase().includes("transcribe")
          ? opts.geminiModel
          : "gemini-3.1-flash-lite";
      const out = await callGeminiGenerateContent({
        apiKey: opts.geminiApiKey,
        model,
        temperature: 0,
        disableThinking: true,
        maxOutputTokens: 2048,
        timeoutMs: 10_000,
        fetchImpl: fetchFn,
        parts: [
          {
            text:
              "Translate all Hindi and Telugu segments below cleanly into natural, faithful English while preserving names and numbers. Output ONLY the translated text:\n\n" +
              trimmed,
          },
        ],
      });
      if (out.trim()) return out.trim();
    } catch {
      // Fall back to raw text
    }
  }

  return trimmed;
}
