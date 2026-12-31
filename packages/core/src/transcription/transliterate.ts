/**
 * Keeps transcripts in readable Latin letters (Hinglish / Tenglish).
 *
 * 1. Detects any South Asian or Arabic-script text.
 * 2. Asks a fast model to rewrite it the way people type it, one request per audio chunk.
 * 3. Falls back to the built-in romanizer below, so other scripts never leak through offline.
 */

const NON_LATIN_SCRIPT_REGEX =
  /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\u0900-\u0DFF\uFB50-\uFDFF\uFE70-\uFEFC]/;

export function containsIndicScript(text: string): boolean {
  return NON_LATIN_SCRIPT_REGEX.test(text);
}

// ============================================================================
// Built-in romanizer
// ============================================================================

/** Everyday words whose usual typed spelling no rule produces. */
const COMMON_WORDS: Record<string, string> = {
  // Hindi
  मैं: "main", में: "mein", है: "hai", हैं: "hain", हूँ: "hoon", हूं: "hoon", हो: "ho", था: "tha", थे: "the", थी: "thi",
  और: "aur", या: "ya", क्या: "kya", क्यों: "kyon", नहीं: "nahi", नही: "nahi", हाँ: "haan", हां: "haan", जी: "ji",
  यह: "yeh", ये: "ye", वह: "woh", वो: "woh", वे: "ve", यहाँ: "yahan", यहां: "yahan", वहाँ: "wahan", वहां: "wahan",
  कहाँ: "kahan", कहां: "kahan", अच्छा: "accha", अच्छी: "acchi", अच्छे: "acche", कुछ: "kuch", बहुत: "bahut", सब: "sab",
  गया: "gaya", गए: "gaye", गई: "gayi", गयी: "gayi", हुआ: "hua", हुई: "hui", हुए: "hue", लिए: "liye", चाहिए: "chahiye",
  वाला: "wala", वाले: "wale", वाली: "wali", वापस: "wapas", सकते: "sakte", सकता: "sakta", सकती: "sakti", पहले: "pehle",
  कहना: "kehna", रहना: "rehna", रहा: "raha", रहे: "rahe", रही: "rahi", एक: "ek", दो: "do", पर: "par", पे: "pe", भी: "bhi",
  ही: "hi", तो: "toh", को: "ko", का: "ka", की: "ki", के: "ke", से: "se", ने: "ne", ना: "na", न: "na", हम: "hum",
  तुम: "tum", आप: "aap", काम: "kaam", बात: "baat", समय: "samay", ज़्यादा: "zyada", ज्यादा: "zyada", थोड़ा: "thoda",
  बड़ा: "bada", बड़े: "bade", बड़ी: "badi", पढ़ना: "padhna", ठीक: "theek", कल: "kal", आज: "aaj", अब: "ab", अभी: "abhi",
  // Telugu
  నేను: "nenu", మీరు: "meeru", మేము: "memu", మనం: "manam", అది: "adi", ఇది: "idi", ఏంటి: "enti", ఏమిటి: "emiti",
  ఎందుకు: "enduku", ఎప్పుడు: "eppudu", ఎలా: "ela", ఎక్కడ: "ekkada", అవును: "avunu", కాదు: "kaadu", లేదు: "ledu",
  ఉంది: "undi", ఉన్నాను: "unnanu", ఉన్నారు: "unnaru", అండి: "andi", సరే: "sare", కూడా: "kuda", కానీ: "kaani",
  చేద్దాం: "cheddam", చేయాలి: "cheyyali", చెప్పండి: "cheppandi", రేపు: "repu", ఈరోజు: "eeroju", ఇప్పుడు: "ippudu",
  బాగా: "baaga", చాలా: "chala", కదా: "kada", మరి: "mari", ఆ: "aa", ఈ: "ee", ఏ: "e",
  // English words that speech recognition often writes in Indian scripts
  मीटिंग: "meeting", మీటింగ్: "meeting",
  कॉल: "call", కాల్: "call",
  ईमेल: "email", ఈమెయిల్: "email",
  ऑफिस: "office", ఆఫీస్: "office",
  टीम: "team", టీమ్: "team",
  प्रोजेक्ट: "project", ప్రాజెక్ట్: "project",
  क्लाइंट: "client", క్లయింట్: "client",
  रिपोर्ट: "report", రిపోర్ట్: "report",
  मैनेजर: "manager", మేనేజర్: "manager",
  अपडेट: "update", అప్డేట్: "update",
  टेस्टिंग: "testing", టెస్టింగ్: "testing",
  डिप्लॉय: "deploy", డిప్లాయ్: "deploy",
  रिलीज़: "release", రిలీజ్: "release",
  सर्वर: "server", సర్వర్: "server",
  डेटा: "data", డేటా: "data",
  टाइम: "time", టైమ్: "time",
  प्लान: "plan", ప్లాన్: "plan",
  फाइल: "file", ఫైల్: "file",
  प्रॉब्लम: "problem", ప్రాబ్లం: "problem",
  इश्यू: "issue", ఇష్యూ: "issue",
  कंपनी: "company", కంపెనీ: "company",
  फोन: "phone", ఫోన్: "phone",
  लैपटॉप: "laptop", ల్యాప్టాప్: "laptop",
  बजट: "budget", బడ్జెట్: "budget",
  ओके: "okay", ఓకే: "okay",
  प्लीज़: "please", ప్లీజ్: "please",
  फिक्स: "fix", ఫిక్స్: "fix",
  एपीआई: "API", ఏపీఐ: "API",
  टाइमआउट: "timeout", టైమౌట్: "timeout",
  पेमेंट: "payment", పేమెంట్: "payment",
  पेज: "page", పేజ్: "page",
  प्लीज: "please", ప్లీస్: "please",
  चेक: "check", చెక్: "check",
  टुडे: "today", టుడే: "today",
  लॉग्स: "logs", లాగ్స్: "logs",
  लॉग: "log", లాగ్: "log",
  टेस्ट: "test", టెస్ట్: "test",
  डिप्लॉयमेंट: "deployment", డిప్లాయ్మెంట్: "deployment",
  बग: "bug", బగ్: "bug",
  इवनिंग: "evening", ఈవెనింగ్: "evening",
  मॉर्निंग: "morning", మార్నింగ్: "morning",
  थैंक्स: "thanks", థాంక్స్: "thanks",
  थैंक: "thank", థాంక్: "thank",
  यू: "you", యూ: "you",
  इट: "it", ఇట్: "it",
  डेडलाइन: "deadline", డెడ్లైన్: "deadline",
  अप्रूवल: "approval", అప్రూవల్: "approval",
  फाइनेंस: "finance", ఫైనాన్స్: "finance",
  डिजाइन: "design", డిజైన్: "design",
  रिव्यू: "review", రివ్యూ: "review",
  कोड: "code", కోడ్: "code",
  ऐप: "app", యాప్: "app",
  लिंक: "link", లింక్: "link",
  शेयर: "share", షేర్: "share",
  सेंड: "send", సెండ్: "send",
  मैसेज: "message", మెసేజ్: "message",
  डैशबोर्ड: "dashboard", డాష్బోర్డ్: "dashboard",
  शेड्यूल: "schedule", షెడ్యూల్: "schedule",
  फ्राइडे: "Friday", ఫ్రైడే: "Friday",
  मंडे: "Monday", మండే: "Monday",
  ग्रेट: "great", గ్రేట్: "great",
  ओनली: "only", ఓన్లీ: "only",
  बट: "but", బట్: "but",
  एंड: "and", అండ్: "and",
  सो: "so", సో: "so",
  यस: "yes", యెస్: "yes",
  मार्केटिंग: "marketing", మార్కెటింగ్: "marketing",
  कस्टमर: "customer", కస్టమర్: "customer",
  फीडबैक: "feedback", ఫీడ్బ్యాక్: "feedback",
  फीचर: "feature", ఫీచర్: "feature",
  वर्जन: "version", వెర్షన్: "version",
  मोबाइल: "mobile", మొబైల్: "mobile",
  ऑनलाइन: "online", ఆన్లైన్: "online",
  नंबर: "number", నంబర్: "number",
  डॉक्यूमेंट: "document", డాక్యుమెంట్: "document",
  ट्रेनिंग: "training", ట్రైనింగ్: "training",
  मॉडल: "model", మోడల్: "model",
};

const COMMON_WORDS_NFC = new Map(Object.entries(COMMON_WORDS).map(([k, v]) => [k.normalize("NFC"), v]));

type Vowel = "a" | "aa" | "i" | "ii" | "u" | "uu" | "ri" | "e" | "ai" | "o" | "au";
// Every Indic Unicode block from Devanagari to Malayalam uses the same layout, so a character's
// position within its block identifies the sound in all nine scripts.
const VOWELS: Record<number, Vowel> = {
  0x05: "a", 0x06: "aa", 0x07: "i", 0x08: "ii", 0x09: "u", 0x0a: "uu", 0x0b: "ri", 0x0d: "e", 0x0e: "e", 0x0f: "e",
  0x10: "ai", 0x11: "o", 0x12: "o", 0x13: "o", 0x14: "au",
};
const MATRAS: Record<number, Vowel> = {
  0x3e: "aa", 0x3f: "i", 0x40: "ii", 0x41: "u", 0x42: "uu", 0x43: "ri", 0x45: "e", 0x46: "e", 0x47: "e", 0x48: "ai",
  0x49: "o", 0x4a: "o", 0x4b: "o", 0x4c: "au",
};
const CONSONANTS: Record<number, string> = {
  0x15: "k", 0x16: "kh", 0x17: "g", 0x18: "gh", 0x19: "ng", 0x1a: "ch", 0x1b: "chh", 0x1c: "j", 0x1d: "jh", 0x1e: "ny",
  0x1f: "t", 0x20: "th", 0x21: "d", 0x22: "dh", 0x23: "n", 0x24: "t", 0x25: "th", 0x26: "d", 0x27: "dh", 0x28: "n",
  0x29: "n", 0x2a: "p", 0x2b: "ph", 0x2c: "b", 0x2d: "bh", 0x2e: "m", 0x2f: "y", 0x30: "r", 0x31: "r", 0x32: "l",
  0x33: "l", 0x34: "zh", 0x35: "v", 0x36: "sh", 0x37: "sh", 0x38: "s", 0x39: "h", 0x58: "q", 0x59: "kh", 0x5a: "gh",
  0x5b: "z", 0x5c: "d", 0x5d: "dh", 0x5e: "f", 0x5f: "y",
};
const WITH_NUKTA: Record<number, string> = { 0x15: "q", 0x1c: "z", 0x2b: "f" };
const LABIALS = new Set([0x2a, 0x2b, 0x2c, 0x2d, 0x2e]);
/** Malayalam letters that stand for a bare consonant. */
const CHILLU: Record<number, string> = { 0x7a: "n", 0x7b: "n", 0x7c: "r", 0x7d: "l", 0x7e: "l", 0x7f: "k" };

interface Syllable {
  cons: string;
  /** null = no vowel follows. */
  vowel: Vowel | null;
  /** True when the vowel is the unwritten "a" that Hindi often drops. */
  inherent: boolean;
  tail: string;
}

function parseSyllables(word: string, base: number): Syllable[] {
  const cps = Array.from(word.normalize("NFD"), (c) => c.codePointAt(0)! - base);
  const out: Syllable[] = [];
  for (let i = 0; i < cps.length; i++) {
    const c = cps[i];
    if (CONSONANTS[c]) {
      let cons = CONSONANTS[c];
      if (cps[i + 1] === 0x3c) {
        cons = WITH_NUKTA[c] ?? cons;
        i += 1;
      }
      const next = cps[i + 1];
      if (next === 0x4d) {
        out.push({ cons, vowel: null, inherent: false, tail: "" });
        i += 1;
      } else if (MATRAS[next]) {
        out.push({ cons, vowel: MATRAS[next], inherent: false, tail: "" });
        i += 1;
      } else {
        out.push({ cons, vowel: "a", inherent: true, tail: "" });
      }
    } else if (VOWELS[c]) {
      out.push({ cons: "", vowel: VOWELS[c], inherent: false, tail: "" });
    } else if (c === 0x01 || c === 0x02 || c === 0x70) {
      const nasal = LABIALS.has(cps[i + 1]) ? "m" : "n";
      if (out.length) out[out.length - 1].tail += nasal;
    } else if (c === 0x03) {
      if (out.length) out[out.length - 1].tail += "h";
    } else if (c >= 0x66 && c <= 0x6f) {
      out.push({ cons: String(c - 0x66), vowel: null, inherent: false, tail: "" });
    } else if (base === 0x0d00 && CHILLU[c]) {
      out.push({ cons: CHILLU[c], vowel: null, inherent: false, tail: "" });
    } else if (c === 0x64 || c === 0x65) {
      out.push({ cons: ".", vowel: null, inherent: false, tail: "" });
    }
  }
  return out;
}

function romanizeWord(word: string, base: number): string {
  const common = COMMON_WORDS_NFC.get(word.normalize("NFC"));
  if (common) return common;
  const syl = parseSyllables(word, base);
  const dravidian = base === 0x0c00 || base === 0x0b80 || base === 0x0c80 || base === 0x0d00;
  const last = syl.length - 1;

  if (!dravidian && base !== 0x0b00) {
    // Hindi and its neighbours do not pronounce a final "a", nor one between two full syllables.
    if (last > 0 && syl[last].inherent && !syl[last].tail && syl[last - 1].vowel !== null) {
      syl[last].vowel = null;
    }
    for (let i = last - 1; i > 0; i--) {
      if (syl[i].inherent && !syl[i].tail && syl[i - 1].vowel !== null && syl[i + 1].vowel !== null && syl[i + 1].cons) {
        syl[i].vowel = null;
      }
    }
  }

  const voiced = syl.filter((x) => x.vowel !== null).length;
  let out = "";
  syl.forEach((x, i) => {
    const final = i === last;
    // Long vowels are typed double only where the word would be misread otherwise ("kaam", "theek").
    const long = !final && voiced === 1;
    let v = "";
    if (x.vowel === "aa") v = long || (i === 0 && !x.cons) || (dravidian && !final && voiced === 2 && i === 0) ? "aa" : "a";
    else if (x.vowel === "ii") v = long ? "ee" : "i";
    else if (x.vowel === "uu") v = long ? "oo" : "u";
    else if (x.vowel) v = x.vowel;
    if (!x.cons && i > 0 && /a$/.test(out) && syl[i - 1].vowel === "a" && (v === "e" || v === "i")) v = `y${v}`;
    let tail = x.tail;
    if (dravidian && final && tail === "n") tail = "m";
    out += x.cons + v + tail;
  });
  return out
    .replace(/chchh?/g, "cch")
    .replace(/jny/g, "gy")
    .replace(/tth/g, "tth")
    .replace(/shsh/g, "ssh");
}

const ARABIC_LETTERS: Record<string, string> = {
  ا: "a", آ: "aa", أ: "a", إ: "i", ب: "b", پ: "p", ت: "t", ٹ: "t", ث: "s", ج: "j", چ: "ch", ح: "h", خ: "kh", د: "d",
  ڈ: "d", ذ: "z", ر: "r", ڑ: "r", ز: "z", ژ: "zh", س: "s", ش: "sh", ص: "s", ض: "z", ط: "t", ظ: "z", ع: "a", غ: "gh",
  ف: "f", ق: "q", ک: "k", ك: "k", گ: "g", ل: "l", م: "m", ن: "n", ں: "n", و: "o", ہ: "h", ه: "h", ھ: "h", ة: "a",
  ء: "", ئ: "", ؤ: "o", ی: "i", ي: "i", ى: "a", ے: "e", "۔": ".", "،": ",", "؟": "?",
  "\u064E": "a", "\u0650": "i", "\u064F": "u",
};

export function deterministicRomanizeIndic(text: string): string {
  if (!containsIndicScript(text)) return text;
  return text
    .normalize("NFC")
    .replace(/[।॥]/g, ".")
    .replace(/([\u0900-\u0D7F])[\u200B-\u200D]+/g, "$1")
    .replace(/[\u0900-\u0D7F]+/g, (run) =>
      // One run can switch script without a space, so handle each block separately.
      run.replace(
        /[\u0900-\u097F]+|[\u0980-\u09FF]+|[\u0A00-\u0A7F]+|[\u0A80-\u0AFF]+|[\u0B00-\u0B7F]+|[\u0B80-\u0BFF]+|[\u0C00-\u0C7F]+|[\u0C80-\u0CFF]+|[\u0D00-\u0D7F]+/g,
        (w) => romanizeWord(w, w.charCodeAt(0) & ~0x7f)
      )
    )
    .replace(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]/g, (ch) =>
      ch >= "\u06F0" && ch <= "\u06F9"
        ? String(ch.charCodeAt(0) - 0x06f0)
        : (ARABIC_LETTERS[ch] ?? ARABIC_LETTERS[ch.normalize("NFKC")] ?? "")
    )
    .replace(/[\u0D80-\u0DFF]/g, "")
    .replace(/\s+([.,!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

import { callGeminiGenerateContent } from "./gemini.js";
import { extractGeminiApiKeys } from "./geminiKeyPool.js";
import type { WordTiming } from "../types.js";

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";

export interface ScriptConversionConfig {
  groqApiKey?: string;
  groqPolishModel?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  fetchImpl?: typeof fetch;
}

const ROMANIZE_PROMPT = [
  "Rewrite Hindi, Telugu and other Indian-language words in Latin letters, spelled the way people type them in chat (Hinglish / Tenglish).",
  "Rules: keep the same words in the same order. Do NOT translate. Keep words that are already English exactly as they are. Write English words that appear in another script in normal English spelling. Use ONLY standard ASCII letters, digits and punctuation, with no accents.",
  "Examples: मैं कल मीटिंग में नहीं आ पाऊँगा -> main kal meeting mein nahi aa paunga | రేపు ఉదయం డిప్లాయ్ చేద్దాం -> repu udayam deploy cheddam | हाँ ठीक है, करते हैं -> haan theek hai, karte hain",
].join("\n");

const TRANSLATE_PROMPT =
  "Translate all Hindi, Telugu and other Indian-language speech into natural, faithful English while keeping existing English words, names, and numbers intact.";

/** Sends one text request to Groq first, then Gemini. Returns null if neither answered usefully. */
async function askModel(
  system: string,
  user: string,
  cfg: ScriptConversionConfig,
  accept: (out: string) => boolean
): Promise<string | null> {
  const fetchFn = cfg.fetchImpl ?? globalThis.fetch;
  const maxTokens = Math.min(8192, 1024 + user.length * 2);
  if (cfg.groqApiKey?.trim()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const model = cfg.groqPolishModel?.trim() || "qwen/qwen3.8-27b";
      const res = await fetchFn(GROQ_CHAT_URL, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.groqApiKey.trim()}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: maxTokens,
          ...(/qwen|gpt-oss/i.test(model) ? { reasoning_effort: "none" } : {}),
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const out = json.choices?.[0]?.message?.content?.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
        if (out && accept(out)) return out;
      }
    } catch {
      // Try Gemini next
    } finally {
      clearTimeout(timer);
    }
  }
  if (cfg.geminiApiKey && extractGeminiApiKeys(cfg.geminiApiKey).length > 0) {
    const preferred = cfg.geminiModel && !/transcribe/i.test(cfg.geminiModel) ? cfg.geminiModel : "gemini-3.1-flash-lite";
    // Each model has its own free quota, so a second one often works when the first is used up.
    for (const model of new Set([preferred, "gemini-3.5-flash-lite"])) {
      try {
        const out = await callGeminiGenerateContent({
          apiKey: cfg.geminiApiKey,
          model,
          temperature: 0,
          disableThinking: true,
          maxOutputTokens: maxTokens,
          timeoutMs: 14_000,
          fetchImpl: fetchFn,
          parts: [{ text: `${system}\n\n${user}` }],
        });
        if (out.trim() && accept(out)) return out.trim();
      } catch {
        // Try the next model
      }
    }
  }
  return null;
}

function parseNumberedLines(out: string, count: number): Array<string | undefined> {
  const lines: Array<string | undefined> = new Array(count).fill(undefined);
  for (const raw of out.split("\n")) {
    const m = /^\s*(\d+)\s*[|.):]\s*(.+)$/.exec(raw);
    const idx = m ? Number(m[1]) - 1 : -1;
    if (m && idx >= 0 && idx < count && !lines[idx]) lines[idx] = m[2].trim();
  }
  return lines;
}

/** A converted line far longer or shorter than its source was summarised, padded or cut off. */
function plausibleLength(source: string, converted: string): boolean {
  const ratio = converted.length / Math.max(1, source.length);
  return source.length < 12 || (ratio > 0.45 && ratio < 3.2);
}

async function convertLines(
  lines: string[],
  system: string,
  cfg: ScriptConversionConfig
): Promise<Array<string | undefined>> {
  if (lines.length === 1) {
    const out = await askModel(`${system}\nOutput ONLY the converted text.`, lines[0], cfg, (o) =>
      plausibleLength(lines[0], o)
    );
    return [out?.replace(/\s*\n\s*/g, " ") ?? undefined];
  }
  const user = lines.map((l, i) => `${i + 1}| ${l.replace(/\s+/g, " ")}`).join("\n");
  const out = await askModel(
    `${system}\nThe input has ${lines.length} numbered lines. Output the same ${lines.length} lines with the same "number| text" format and nothing else.`,
    user,
    cfg,
    (o) => parseNumberedLines(o, lines.length).some(Boolean)
  );
  const parsed = out ? parseNumberedLines(out, lines.length) : [];
  return lines.map((l, i) => (parsed[i] && plausibleLength(l, parsed[i]!) ? parsed[i] : undefined));
}

/** Romanizes many lines with a single request. Lines already in Latin letters are left untouched. */
export async function ensureRomanizedLines(
  lines: string[],
  cfg: ScriptConversionConfig
): Promise<string[]> {
  const todo = lines.flatMap((l, i) => (containsIndicScript(l) ? [i] : []));
  if (todo.length === 0) return lines;
  const converted = await convertLines(todo.map((i) => lines[i].trim()), ROMANIZE_PROMPT, cfg);
  const out = [...lines];
  // Whatever the model missed or left in another script goes through the built-in romanizer.
  todo.forEach((i, n) => (out[i] = deterministicRomanizeIndic(converted[n] ?? lines[i])));
  return out;
}

/** Translates many lines to English with a single request. Lines it cannot translate stay as they are. */
export async function ensureEnglishLines(lines: string[], cfg: ScriptConversionConfig): Promise<string[]> {
  const todo = lines.flatMap((l, i) => (containsIndicScript(l) ? [i] : []));
  if (todo.length === 0) return lines;
  const converted = await convertLines(todo.map((i) => lines[i].trim()), TRANSLATE_PROMPT, cfg);
  const out = [...lines];
  todo.forEach((i, n) => (out[i] = converted[n] ?? lines[i]));
  return out;
}

export async function ensureRomanizedText(opts: { text: string } & ScriptConversionConfig): Promise<string> {
  return (await ensureRomanizedLines([opts.text.trim()], opts))[0];
}

export async function ensureEnglishTranslation(opts: { text: string } & ScriptConversionConfig): Promise<string> {
  return (await ensureEnglishLines([opts.text.trim()], opts))[0];
}

/**
 * Carries word timings over to a rewritten line, so click-to-play and highlighting keep working
 * after romanization. Exact when the word count is unchanged, otherwise interpolated.
 */
export function retimeWords(words: WordTiming[] | undefined, newText: string): WordTiming[] | undefined {
  const tokens = newText.split(/\s+/).filter(Boolean);
  if (!words || words.length === 0 || tokens.length === 0) return undefined;
  if (tokens.length === words.length) return tokens.map((w, i) => ({ w, s: words[i].s, e: words[i].e }));
  const at = (pos: number) => {
    const i = Math.min(words.length - 1, Math.floor(pos));
    return words[i].s + (words[i].e - words[i].s) * Math.min(1, pos - i);
  };
  const step = words.length / tokens.length;
  return tokens.map((w, i) => {
    const s = Math.round(at(i * step) * 100) / 100;
    return { w, s, e: Math.max(s, Math.round(at((i + 1) * step) * 100) / 100) };
  });
}
