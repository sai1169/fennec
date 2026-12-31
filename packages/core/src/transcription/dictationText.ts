import { extractGeminiApiKeys } from "./geminiKeyPool.js";
import { callGeminiGenerateContent } from "./gemini.js";
import { containsIndicScript, deterministicRomanizeIndic } from "./transliterate.js";

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";

const RULES = `You clean up dictated text. The speaker mixes Hindi, Telugu and English, often in one sentence.
Write everything in Latin letters:
- Hindi and Telugu words: spell them the way people type them in chat. NEVER translate them. The output must contain the same words the speaker said.
- English words, also when they arrive in Hindi or Telugu script: normal English spelling.
- Remove fillers (um, uh) and false starts. If the speaker corrects themself, keep only the correction.
- Add punctuation. Put clearly spoken lists on separate lines. No accents, no other script, no comments.
Examples:
मैं कल office नहीं आऊंगा, प्लीज़ manager को बता देना -> Main kal office nahi aaunga, please manager ko bata dena.
నేను రేపు మీటింగ్ కి రాను, client కి చెప్పు -> Nenu repu meeting ki raanu, client ki cheppu.
kal shaam 5 baje, nahi nahi, 6 baje milte hain -> Kal shaam 6 baje milte hain.
Can you send the report by Friday? -> Can you send the report by Friday?`;

/** Words that show the speaker hesitated or changed their mind, so the text needs editing. */
const NEEDS_EDIT =
  /\b(u+m+|u+h+|e+r+m*|hmm+|scratch that|no,? no|no,? wait|wait,? no|i mean|sorry|actually|rather|you know|nahi,? nahi|ledu,? ledu|kaadu)\b|\b(first(ly)?|second(ly)?|number one)\b/i;

/** Clean Latin text needs no editing, which saves half a second. */
export function needsEditing(raw: string): boolean {
  return containsIndicScript(raw) || NEEDS_EDIT.test(raw) || raw.split(/\s+/).length > 60;
}

/** Rough sound of a word: vowels, doubled letters and "h" vary between spellings, the rest does not. */
function soundOf(word: string): string {
  return word
    .toLowerCase()
    .replace(/ph/g, "f")
    .replace(/[wv]/g, "v")
    .replace(/[zj]/g, "j")
    .replace(/[ckq]/g, "k")
    .replace(/[^a-z]|[aeiouyh]/g, "")
    .replace(/(.)\1+/g, "$1")
    .slice(0, 4);
}

/** True if `out` still says the words of `raw`, instead of a translation or an answer to them. */
export function keepsTheWords(raw: string, out: string): boolean {
  const sounds = (t: string) =>
    deterministicRomanizeIndic(t)
      .split(/[^\p{L}]+/u)
      .map(soundOf)
      .filter((s) => s.length >= 2);
  const said = sounds(raw);
  if (said.length < 3) return true;
  const written = new Set(sounds(out));
  const kept = said.filter((s) => written.has(s)).length;
  // A spoken correction ("5, no, 6") may drop part of a sentence. A translation keeps only the English
  // words, which can be a good part of mixed speech, so speech in another script must match better.
  return kept / said.length >= (containsIndicScript(raw) ? 0.6 : 0.4) && written.size <= said.length * 1.8 + 4;
}

export interface EditDictationOptions {
  raw: string;
  groqApiKey?: string;
  groqModel?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  vocabulary?: string[];
  /** The app being typed into, and how punctuation should look there. */
  activeApp?: string;
  styleInstruction?: string;
  fetchImpl?: typeof fetch;
  /** Asks the second service if the first has not answered by then. */
  hedgeAfterMs?: number;
  /** Readable text now is better than perfect text much later. */
  giveUpAfterMs?: number;
}

export interface EditedDictation {
  text: string;
  provider: "groq_llm" | "gemini" | "none";
  latencyMs: number;
}

/**
 * Turns raw speech text into what should appear at the cursor: Latin letters only, same words, fillers
 * gone. Asks Groq first because it answers in under half a second, and Gemini as well if Groq is slow.
 * Without either, the built-in romanizer still guarantees readable text.
 */
export async function editDictation(opts: EditDictationOptions): Promise<EditedDictation> {
  const started = Date.now();
  const raw = opts.raw.trim();
  const plain = () => {
    const t = deterministicRomanizeIndic(raw);
    return t.charAt(0).toUpperCase() + t.slice(1);
  };
  if (!raw || !needsEditing(raw)) return { text: plain(), provider: "none", latencyMs: 0 };

  const system = [
    RULES,
    opts.vocabulary?.length ? `Spell these exactly when they are said: ${opts.vocabulary.slice(0, 80).join(", ")}.` : "",
    opts.activeApp
      ? `Target app: ${opts.activeApp}. This may change punctuation and capitals only, never the words: ${opts.styleInstruction ?? "write naturally."}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  const checked = (out: string): string => {
    const text = out
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .trim()
      .replace(/^["'`]+|["'`]+$/g, "");
    if (!text || !keepsTheWords(raw, text)) throw new Error("The edited text no longer matches what was said.");
    return deterministicRomanizeIndic(text);
  };

  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const viaGroq = async (): Promise<EditedDictation> => {
    const model = opts.groqModel?.trim() || "qwen/qwen3.8-27b";
    const res = await fetchFn(GROQ_CHAT_URL, {
      method: "POST",
      signal: AbortSignal.timeout(4_000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.groqApiKey!.trim()}` },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 256 + raw.length * 2,
        ...(/qwen/i.test(model) ? { reasoning_effort: "none" } : /gpt-oss/i.test(model) ? { reasoning_effort: "low" } : {}),
        messages: [
          { role: "system", content: system },
          { role: "user", content: raw },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Groq answered ${res.status}`);
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return { text: checked(json.choices?.[0]?.message?.content ?? ""), provider: "groq_llm", latencyMs: Date.now() - started };
  };
  const viaGemini = async (): Promise<EditedDictation> => {
    const model = opts.geminiModel && !/transcribe/i.test(opts.geminiModel) ? opts.geminiModel : "gemini-3.1-flash-lite";
    const out = await callGeminiGenerateContent({
      apiKey: opts.geminiApiKey!,
      model,
      temperature: 0,
      disableThinking: true,
      maxOutputTokens: 256 + raw.length * 2,
      timeoutMs: 6_000,
      fetchImpl: opts.fetchImpl,
      parts: [{ text: `${system}\n\nText:\n${raw}` }],
    });
    return { text: checked(out), provider: "gemini", latencyMs: Date.now() - started };
  };

  const routes: Array<() => Promise<EditedDictation>> = [];
  if (opts.groqApiKey?.trim()) routes.push(viaGroq);
  if (extractGeminiApiKeys(opts.geminiApiKey ?? "").length > 0) routes.push(viaGemini);
  let limit: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      firstGood(routes, opts.hedgeAfterMs ?? 900),
      new Promise<never>((_, reject) => {
        limit = setTimeout(() => reject(new Error("Too slow")), opts.giveUpAfterMs ?? 3_500);
      }),
    ]);
  } catch {
    return { text: plain(), provider: "none", latencyMs: Date.now() - started };
  } finally {
    clearTimeout(limit);
  }
}

/** Runs the first route, adds the next one when it fails or is slow, and returns the first success. */
export function firstGood<T>(routes: Array<() => Promise<T>>, waitMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let next = 0;
    let running = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastError: unknown = new Error("Nothing to try");
    const start = () => {
      clearTimeout(timer);
      if (next >= routes.length) {
        if (running === 0) reject(lastError);
        return;
      }
      running += 1;
      const route = routes[next++];
      if (next < routes.length) timer = setTimeout(start, waitMs);
      route().then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          running -= 1;
          lastError = err;
          start();
        }
      );
    };
    start();
  });
}
