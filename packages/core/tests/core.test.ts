import { describe, expect, it, vi } from "vitest";
import {
  applyDictionaryAndSnippets,
  buildDiarizedTurnsFromInteractions,
  buildTranscriptionPrompt,
  computeInsights,
  containsIndicScript,
  DEFAULT_PROVIDER_KEYS,
  DEFAULT_USER_PREFERENCES,
  deterministicRomanizeIndic,
  encodePcm16BytesToWav,
  encodeSyncSetupCode,
  ensureRomanizedText,
  extractGeminiApiKeys,
  formatDailyMarkdown,
  formatSessionMarkdown,
  GeminiTranscribeLiveSession,
  generateSessionSummary,
  getGeminiKeyPoolStatus,
  isAcousticEchoBleed,
  mergeSegmentLists,
  mergeSessionLists,
  normalizeTranscriptText,
  parseFirebaseConfigInput,
  resetGeminiKeyPoolCooldowns,
  resolveStyleInstruction,
  retrieveRelevantSegments,
  runMeetingAction,
  sanitizeAudioChunkForFirestore,
  sanitizeSegmentForFirestore,
  sanitizeSessionForFirestore,
  TranscriptionRouter,
  uint8ArrayToBase64,
  type AudioChunkPayload,
  type RecordingSession,
  type TranscriptSegment,
} from "../src/index.js";

function sampleChunk(overrides: Partial<AudioChunkPayload> = {}): AudioChunkPayload {
  return {
    id: "chunk-1",
    sessionId: "sess-1",
    chunkIndex: 0,
    speaker: "me",
    recordedAt: 1765560000000,
    startOffsetSec: 0,
    endOffsetSec: 60,
    mimeType: "audio/wav",
    audioBytes: new Uint8Array([82, 73, 70, 70, 0, 1, 2, 3]),
    ...overrides,
  };
}

describe("prompts, normalization & large binary encoding", () => {
  it("builds romanized code-switching prompt with speaker context", () => {
    const prompt = buildTranscriptionPrompt({
      scriptMode: "romanized",
      speaker: "me",
      customVocabulary: ["Antigravity", "Tauri"],
    });
    expect(prompt).toContain("Roman/Latin");
    expect(prompt).toContain("speaker: Me");
    expect(prompt).toContain("Antigravity, Tauri");
  });

  it("detects silence sentinel and Whisper hallucination phrases", () => {
    expect(normalizeTranscriptText("[SILENCE]").isSilence).toBe(true);
    expect(normalizeTranscriptText("Thank you.").isSilence).toBe(true);
    expect(normalizeTranscriptText("Thanks for watching!").isSilence).toBe(true);
    expect(normalizeTranscriptText("Repu morning 10 ki sync cheddam.")).toEqual({
      text: "Repu morning 10 ki sync cheddam.",
      isSilence: false,
    });
  });

  it("encodes 2 MB audio buffer cleanly without call-stack overflow", () => {
    const big = new Uint8Array(2 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 4096) big[i] = i & 0xff;
    const b64 = uint8ArrayToBase64(big);
    expect(b64.length).toBeGreaterThan(2_600_000);
    expect(uint8ArrayToBase64(new TextEncoder().encode("VoiceLog!"))).toBe("Vm9pY2VMb2ch");
  });
});

describe("Gemini zero-thinking & Groq failover routing", () => {
  it("explicitly sets thinkingBudget: 0 on Gemini 2.5 Flash audio requests to eliminate 2-4s latency", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: "Repu morning standup 10 ki fix cheddam." }],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: {
        ...DEFAULT_PROVIDER_KEYS,
        geminiApiKey: "test-gemini",
        geminiModel: "gemini-2.5-flash",
      },
      preferences: DEFAULT_USER_PREFERENCES,
      fetchImpl: mockFetch,
    });

    const res = await router.transcribeChunk(sampleChunk());
    expect(res.provider).toBe("gemini");
    expect(res.text).toBe("Repu morning standup 10 ki fix cheddam.");
    const genCfg = (capturedBody as unknown as { generationConfig?: { thinkingConfig?: { thinkingBudget?: number } } })
      ?.generationConfig;
    expect(genCfg?.thinkingConfig?.thinkingBudget).toBe(0);
  });

  it("sets thinkingLevel: 'LOW' on Gemini 3.8 flash and cascades cleanly if a model rejects thinkingLevel", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(parsed);
      // Simulate first request rejecting thinkingLevel, second succeeding with next candidate
      if (bodies.length === 1) {
        return new Response("Invalid field thinkingLevel in thinkingConfig", { status: 400 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Gemini 3.8 fast output." }] } }],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: {
        ...DEFAULT_PROVIDER_KEYS,
        geminiApiKey: "test-gemini",
        geminiModel: "gemini-3.8-flash",
      },
      preferences: DEFAULT_USER_PREFERENCES,
      fetchImpl: mockFetch,
    });

    const res = await router.transcribeChunk(sampleChunk());
    expect(res.text).toBe("Gemini 3.8 fast output.");
    expect(bodies.length).toBe(2);
    const firstCfg = (bodies[0] as { generationConfig?: { thinkingConfig?: { thinkingLevel?: string } } })
      .generationConfig;
    const secondCfg = (bodies[1] as { generationConfig?: { thinkingConfig?: { thinkingLevel?: string } } })
      .generationConfig;
    expect(firstCfg?.thinkingConfig?.thinkingLevel).toBe("LOW");
    expect(secondCfg?.thinkingConfig?.thinkingLevel).toBe("MINIMAL");
  });

  it("omits thinkingConfig on gemini-3.1-flash-lite for fastest zero-thinking audio latency", async () => {
    let captured: Record<string, unknown> | null = null;
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Sabha ki karvahi prarambh ki jati hai." }] } }],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: {
        ...DEFAULT_PROVIDER_KEYS,
        geminiApiKey: "test-gemini",
        geminiModel: "gemini-3.1-flash-lite",
      },
      preferences: DEFAULT_USER_PREFERENCES,
      fetchImpl: mockFetch,
    });

    const res = await router.transcribeChunk(sampleChunk());
    expect(res.text).toBe("Sabha ki karvahi prarambh ki jati hai.");
    const genCfg = (captured as unknown as { generationConfig?: { thinkingConfig?: unknown } })
      ?.generationConfig;
    expect(genCfg?.thinkingConfig).toBeUndefined();
  });

  it("fails over from Gemini 429 rate limit to Groq Whisper free tier and enters cooldown", async () => {
    let geminiCalls = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("generativelanguage.googleapis.com")) {
        geminiCalls += 1;
        return new Response("Quota exceeded", { status: 429, headers: { "retry-after": "60" } });
      }
      if (url.includes("api.groq.com/openai/v1/audio")) {
        return new Response(
          JSON.stringify({
            text: "Repu 10 AM ki sprint planning fix cheddam.",
            segments: [{ no_speech_prob: 0.05 }],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: {
        ...DEFAULT_PROVIDER_KEYS,
        geminiApiKey: "test-gemini",
        groqApiKey: "test-groq",
      },
      preferences: DEFAULT_USER_PREFERENCES,
      fetchImpl: mockFetch,
    });

    const r1 = await router.transcribeChunk(sampleChunk());
    const r2 = await router.transcribeChunk(sampleChunk({ id: "chunk-2" }));
    expect(r1.provider).toBe("groq");
    expect(r2.provider).toBe("groq");
    // Second chunk should skip Gemini while in 429 cooldown instead of wasting another round-trip!
    expect(geminiCalls).toBe(1);
  });

  it("throws retryable error when offline so local queue retains audio on disk", async () => {
    const mockFetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: { ...DEFAULT_PROVIDER_KEYS, geminiApiKey: "test-gemini" },
      preferences: { ...DEFAULT_USER_PREFERENCES, enableGroqFallback: false },
      fetchImpl: mockFetch,
    });

    await expect(router.transcribeChunk(sampleChunk())).rejects.toMatchObject({
      retryable: true,
    });
  });
});

describe("Wispr Flow PipelinedDictationSession (streaming chunks + sub-200ms polish)", () => {
  it("transcribes early chunks in background, preserves strict order despite out-of-order network, and polishes with Groq LPU + active app", async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let capturedPolishSystem = "";
    let callNum = 0;

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/audio/transcriptions")) {
        const myCall = callNum++;
        // Deliberately return chunk #1 FASTER than chunk #0 to test out-of-order reassembly!
        if (myCall === 0) {
          await sleep(60);
          return new Response(
            JSON.stringify({ text: "Um hey team repu morning", segments: [{ no_speech_prob: 0.01 }] }),
            { status: 200 }
          );
        }
        if (myCall === 1) {
          await sleep(10);
          return new Response(
            JSON.stringify({ text: "at 3 pm actually make it 4 pm", segments: [{ no_speech_prob: 0.01 }] }),
            { status: 200 }
          );
        }
        await sleep(15);
        return new Response(
          JSON.stringify({ text: "call fix cheddam", segments: [{ no_speech_prob: 0.01 }] }),
          { status: 200 }
        );
      }

      if (url.includes("/chat/completions")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ role: string; content: string }>;
        };
        capturedPolishSystem = parsed.messages?.[0]?.content ?? "";
        const rawUserText = parsed.messages?.[1]?.content ?? "";
        expect(rawUserText).toBe("Um hey team repu morning at 3 pm actually make it 4 pm call fix cheddam");
        return new Response(
          JSON.stringify({
            choices: [
              { message: { content: "Hey team, repu morning 4 PM ki call fix cheddam." } },
            ],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: {
        ...DEFAULT_PROVIDER_KEYS,
        geminiApiKey: "test-gemini",
        groqApiKey: "test-groq",
      },
      preferences: { ...DEFAULT_USER_PREFERENCES, dictationProfile: "wispr_fast" },
      fetchImpl: mockFetch,
    });

    const partials: string[] = [];
    const pipe = router.createPipelinedDictationSession((preview) => partials.push(preview));

    // Simulate 2 chunks emitted while user is still speaking (0s..7s)
    pipe.pushStreamingChunk({
      index: 0,
      audioBytes: new Uint8Array(6400),
      mimeType: "audio/wav",
      durationSec: 3.1,
    });
    pipe.pushStreamingChunk({
      index: 1,
      audioBytes: new Uint8Array(6400),
      mimeType: "audio/wav",
      durationSec: 3.4,
    });

    // Wait briefly simulating user finishing final 2.5s sentence while chunks 0 & 1 already run!
    await sleep(75);
    expect(partials.length).toBeGreaterThanOrEqual(2);

    // User presses Stop -> only final 2.5s tail remains!
    const res = await pipe.finalize({
      tailAudioBytes: new Uint8Array(4000),
      mimeType: "audio/wav",
      tailDurationSec: 2.5,
      stopCaptureMs: 6,
      activeApp: "Slack",
    });

    expect(res.isSilence).toBe(false);
    expect(res.text).toBe("Hey team, repu morning 4 PM ki call fix cheddam.");
    expect(res.timing?.chunksTranscribedWhileSpeaking).toBe(2);
    expect(res.timing?.polishProvider).toBe("groq_llm");
    expect(res.timing?.activeApp).toBe("Slack");
    expect(capturedPolishSystem).toContain("Target app: Slack");
  });

  it("supports raw_instant profile with 0ms polish overhead and whisper-large-v3-turbo", async () => {
    let usedModel = "";
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/audio/transcriptions")) {
        const fd = init?.body as FormData;
        usedModel = String(fd.get("model") ?? "");
        return new Response(
          JSON.stringify({ text: "Shipped the update.", segments: [{ no_speech_prob: 0.02 }] }),
          { status: 200 }
        );
      }
      throw new Error(`Polish should NOT be called in raw_instant mode (${url})`);
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: { ...DEFAULT_PROVIDER_KEYS, groqApiKey: "test-groq" },
      preferences: { ...DEFAULT_USER_PREFERENCES, dictationProfile: "raw_instant" },
      fetchImpl: mockFetch,
    });

    const res = await router.transcribeDictation({
      audioBytes: new Uint8Array(3200),
      mimeType: "audio/wav",
      durationSec: 2.0,
    });
    expect(usedModel).toBe("whisper-large-v3-turbo");
    expect(res.timing?.polishProvider).toBe("none");
    expect(res.timing?.polishMs).toBe(0);
    expect(res.text).toBe("Shipped the update.");
  });

  it("supports multilingual_accurate profile using Gemini zero-thinking directly on audio", async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      expect(url).toContain("generativelanguage.googleapis.com");
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: "Nenu office ki veltunna, 10 minutes lo call chesta." }] } },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: { ...DEFAULT_PROVIDER_KEYS, geminiApiKey: "test-gemini", groqApiKey: "test-groq" },
      preferences: {
        ...DEFAULT_USER_PREFERENCES,
        dictationProfile: "multilingual_accurate",
        dictationCleanupWithGemini: false,
      },
      fetchImpl: mockFetch,
    });

    const res = await router.transcribeDictation({
      audioBytes: new Uint8Array(3200),
      mimeType: "audio/wav",
      durationSec: 3.0,
    });
    expect(res.provider).toBe("gemini");
    expect(res.text).toBe("Nenu office ki veltunna, 10 minutes lo call chesta.");
  });
});

describe("Markdown export & BM25 Q&A retrieval", () => {
  const session: RecordingSession = {
    id: "sess-1",
    title: "Backend Architecture Sync",
    mode: "meeting",
    device: "macos",
    status: "completed",
    startedAt: Date.UTC(2026, 11, 12, 10, 0, 0),
    endedAt: Date.UTC(2026, 11, 12, 10, 30, 0),
    durationSec: 1800,
    segmentCount: 2,
    tags: ["firebase", "architecture"],
    summary: {
      overview: "Agreed to use Firebase Spark tier and Tauri v2.",
      keyPoints: ["Zero monthly cost", "Dual channel macOS tap"],
      actionItems: [{ id: "a1", owner: "Me", task: "Ship desktop MVP", done: false }],
      generatedAt: Date.UTC(2026, 11, 12, 10, 31, 0),
    },
    updatedAt: Date.UTC(2026, 11, 12, 10, 31, 0),
  };

  const segments: TranscriptSegment[] = [
    {
      id: "seg-1",
      sessionId: "sess-1",
      chunkIndex: 0,
      recordedAt: Date.UTC(2026, 11, 12, 10, 1, 0),
      startOffsetSec: 0,
      endOffsetSec: 60,
      speaker: "me",
      text: "Manam Firebase Spark free tier use cheddam for syncing transcripts.",
      provider: "gemini",
      scriptMode: "romanized",
      createdAt: Date.UTC(2026, 11, 12, 10, 1, 5),
    },
    {
      id: "seg-2",
      sessionId: "sess-1",
      chunkIndex: 1,
      recordedAt: Date.UTC(2026, 11, 12, 10, 2, 0),
      startOffsetSec: 60,
      endOffsetSec: 120,
      speaker: "others",
      text: "Sounds great, make sure raw audio chunks get deleted after transcription.",
      provider: "gemini",
      scriptMode: "romanized",
      createdAt: Date.UTC(2026, 11, 12, 10, 2, 5),
    },
  ];

  it("formats Obsidian-ready Markdown with frontmatter, summary, and speakers", () => {
    const md = formatSessionMarkdown(session, segments);
    expect(md).toContain('title: "Backend Architecture Sync"');
    expect(md).toContain("- [ ] **Me:** Ship desktop MVP");
    expect(md).toContain("Me:** Manam Firebase Spark free tier");
    expect(md).toContain("Others:** Sounds great, make sure raw audio chunks");

    const daily = formatDailyMarkdown("2026-12-12", [{ session, segments }]);
    expect(daily).toContain("# Fennec — 2026-12-12");
  });

  it("ranks the matching transcript segment highest via BM25", () => {
    const hits = retrieveRelevantSegments({
      query: "What should happen to raw audio chunks?",
      sessions: [session],
      segments,
      limit: 5,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].segment.id).toBe("seg-2");
  });
});

describe("Wispr Flow personalization (Dictionary, Snippets, App Styles & Insights)", () => {
  it("applies custom dictionary replacements and expands voice snippets cleanly", () => {
    const res = applyDictionaryAndSnippets(
      "Hey fenek, insert my calendar for our tory sync.",
      [
        { id: "d1", word: "Fennec", spokenAs: "fenek", createdAt: 1 },
        { id: "d2", word: "Tauri", spokenAs: "tory", createdAt: 2 },
      ],
      [
        {
          id: "s1",
          trigger: "my calendar",
          expansion: "https://cal.com/sairam",
          enabled: true,
          usageCount: 0,
          createdAt: 1,
        },
      ]
    );
    expect(res.text).toBe("Hey Fennec, https://cal.com/sairam for our Tauri sync.");
    expect(res.matchedSnippetIds).toEqual(["s1"]);
  });

  it("maps macOS active apps to matching writing tone styles and computes insights", () => {
    expect(resolveStyleInstruction("WhatsApp").tone).toBe("very_casual");
    expect(resolveStyleInstruction("Gmail").tone).toBe("formal");
    expect(resolveStyleInstruction("Cursor").tone).toBe("technical");
    expect(resolveStyleInstruction("Discord").tone).toBe("casual");

    const now = Date.now();
    const metrics = computeInsights(
      [
        {
          id: "d-1",
          title: "Dictations",
          mode: "dictation",
          device: "macos",
          status: "completed",
          startedAt: now,
          endedAt: now,
          durationSec: 10,
          segmentCount: 1,
          tags: [],
          updatedAt: now,
        },
      ],
      [
        {
          id: "s-1",
          sessionId: "d-1",
          chunkIndex: 0,
          recordedAt: now,
          startOffsetSec: 0,
          endOffsetSec: 10,
          speaker: "me",
          text: "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty",
          provider: "groq",
          scriptMode: "romanized",
          createdAt: now,
        },
      ],
      {
        date: "2026-12-13",
        groqAudioSec: 120,
        groqRequests: 4,
        groqPolishRequests: 3,
        geminiAudioSec: 0,
        geminiRequests: 1,
        dictationCount: 3,
        totalWordsCaptured: 20,
      }
    );
    expect(metrics.totalWords).toBe(20);
    expect(metrics.dictationWords).toBe(20);
    expect(metrics.activeStreakDays).toBeGreaterThanOrEqual(1);
    expect(metrics.todayAudioMinutes).toBe(2);
  });
});

describe("Multi-Gemini Key Pool, Meeting Diarization & Wispr-Flow Summaries", () => {
  it("extracts multiple AIza and AQ.A keys cleanly from messy pasted blocks with labels", () => {
    const pasted = [
      "AQ.Ab8RN6DummyKeyNumberOne1234567890abcdefghijk",
      "key 1",
      "AQ.Ab8RN6DummyKeyNumberTwo1234567890abcdefghijk",
      "key 2",
      "AIzaSyDummyStudioKeyNumberThree1234567890abcdef",
      "AQ.Ab8RN6DummyKeyNumberOne1234567890abcdefghijk", // duplicate
    ].join("\n");

    const extracted = extractGeminiApiKeys(pasted);
    expect(extracted).toHaveLength(3);
    expect(extracted[0]).toMatch(/^AQ\./);
    expect(extracted[2]).toMatch(/^AIza/);
  });

  it("rotates past 403 disabled and 429 rate-limited keys to succeed on the next healthy Gemini key", async () => {
    resetGeminiKeyPoolCooldowns();
    const seenKeys: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const key = url.searchParams.get("key") ?? "";
      seenKeys.push(key);
      if (key.includes("KeyOne")) {
        return new Response("Free tier not available", { status: 403 });
      }
      if (key.includes("KeyTwo")) {
        return new Response("Rate limit exceeded", { status: 429, headers: { "retry-after": "60" } });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Multi-key pool worked!" }] } }],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const multiKeyStr = [
      "AQ.Ab8RN6DummyKeyOne12345678901234567890123456",
      "AQ.Ab8RN6DummyKeyTwo12345678901234567890123456",
      "AQ.Ab8RN6DummyKeyThree123456789012345678901234",
    ].join("\n");

    const router = new TranscriptionRouter({
      keys: { ...DEFAULT_PROVIDER_KEYS, geminiApiKey: multiKeyStr },
      preferences: DEFAULT_USER_PREFERENCES,
      fetchImpl: mockFetch,
    });

    const res = await router.transcribeChunk(sampleChunk());
    expect(res.text).toBe("Multi-key pool worked!");
    expect(seenKeys.length).toBe(3);
    // Subsequent call should skip cooled-down KeyOne & KeyTwo and go straight to KeyThree!
    seenKeys.length = 0;
    const res2 = await router.transcribeChunk(sampleChunk());
    expect(res2.text).toBe("Multi-key pool worked!");
    expect(seenKeys.length).toBe(1);
    expect(seenKeys[0]).toContain("KeyThree");
  });

  it("diarizes meeting chunks into Speaker 1 / Speaker 2 turns and preserves Me for dedicated mic", async () => {
    resetGeminiKeyPoolCooldowns();
    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      speakers: [
                        { label: "Speaker 1", notes: "Host, Tenglish" },
                        { label: "Speaker 2", notes: "Guest, Hinglish" },
                      ],
                      turns: [
                        {
                          start_sec: 2,
                          end_sec: 14,
                          speaker: "Speaker 1",
                          lang: "te+en",
                          text: "Asalu T-Hub model ela work avuthundi?",
                        },
                        {
                          start_sec: 15,
                          end_sec: 28,
                          speaker: "Speaker 2",
                          lang: "hi+en",
                          text: "Theek hai, hum log non-profit incubator ki tarah run karte hain.",
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: { ...DEFAULT_PROVIDER_KEYS, geminiApiKey: "test-gemini" },
      preferences: DEFAULT_USER_PREFERENCES,
      fetchImpl: mockFetch,
    });

    // Mixed IRL room mic -> keeps distinct Speaker 1 & Speaker 2
    const irlRes = await router.transcribeMeetingChunk(
      sampleChunk({ speaker: "mixed", startOffsetSec: 120, endOffsetSec: 240 })
    );
    expect(irlRes.turns).toHaveLength(2);
    expect(irlRes.turns[0].speakerLabel).toBe("Speaker 1");
    expect(irlRes.turns[0].startOffsetSec).toBe(122);
    expect(irlRes.turns[1].speakerLabel).toBe("Speaker 2");
    expect(irlRes.speakerRoster).toHaveLength(2);

    // Dedicated Mac "me" mic -> deterministically tagged "Me"
    const meRes = await router.transcribeMeetingChunk(
      sampleChunk({ speaker: "me", startOffsetSec: 0, endOffsetSec: 60 })
    );
    expect(meRes.turns.every((t) => t.speakerLabel === "Me")).toBe(true);
  });

  it("generates Wispr-Flow structured meeting summary with speakers, topics, decisions & action items", async () => {
    resetGeminiKeyPoolCooldowns();
    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      suggestedTitle: "T-Hub Launch & Q2 Sync",
                      overview: "Aligned on T-Hub partnership and Android release.",
                      speakers: [
                        { label: "Me", role: "Product Lead" },
                        { label: "Rahul", role: "Engineering" },
                      ],
                      topics: [
                        {
                          heading: "Android IRL Capture",
                          timestamp: "00:10",
                          bullets: ["Enabled far-field AGC leveling"],
                        },
                      ],
                      decisions: ["Ship 3.5-flash-lite as meeting diarizer"],
                      keyPoints: ["Multi-key rotation covers 8+ hours/day free"],
                      actionItems: [
                        { owner: "Rahul", task: "Verify Android battery unrestricted mode", priority: "high" },
                      ],
                      tags: ["meeting", "launch"],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const session: RecordingSession = {
      id: "m-1",
      title: "Untitled Meeting",
      mode: "meeting",
      device: "android",
      status: "completed",
      startedAt: 1765560000000,
      endedAt: 1765560600000,
      durationSec: 600,
      segmentCount: 1,
      tags: [],
      speakerMap: { "Speaker 1": "Rahul" },
      updatedAt: 1765560600000,
    };
    const segs: TranscriptSegment[] = [
      {
        id: "seg-1",
        sessionId: "m-1",
        chunkIndex: 0,
        recordedAt: 1765560010000,
        startOffsetSec: 10,
        endOffsetSec: 25,
        speaker: "mixed",
        speakerLabel: "Speaker 1",
        text: "Repu morning Android IRL test complete cheddam.",
        provider: "gemini",
        scriptMode: "romanized",
        createdAt: 1765560010000,
      },
    ];

    const meta = await generateSessionSummary({
      apiKey: "test-gemini",
      model: "gemini-3.5-flash-lite",
      session,
      segments: segs,
      fetchImpl: mockFetch,
    });
    expect(meta.suggestedTitle).toBe("T-Hub Launch & Q2 Sync");
    expect(meta.summary.speakers).toHaveLength(2);
    expect(meta.summary.topics?.[0].heading).toBe("Android IRL Capture");
    expect(meta.summary.decisions?.[0]).toContain("3.5-flash-lite");
    expect(meta.summary.actionItems[0].priority).toBe("high");
  });
});

describe("1-Hour Meeting Hardening: 6-Model Quota Waterfall, Hinglish Guard & Echo Dedup", () => {
  it("cascades across 6 Gemini models on the SAME key when earlier models hit 429 (per-(key,model) buckets)", async () => {
    resetGeminiKeyPoolCooldowns();
    const calledModels: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      let m = url.match(/models\/([^:]+):generateContent/)?.[1] ?? "";
      if (!m && url.includes("/v1beta/interactions")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
        m = parsed.model ?? "";
      }
      calledModels.push(m);
      if (m === "gemini-transcribe-1" || m === "gemini-3.6-flash" || m === "gemini-4-hydrogen") {
        return new Response("RESOURCE_EXHAUSTED", { status: 429, headers: { "retry-after": "60" } });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      speakers: [{ label: "Speaker 1", voice_profile: "deep male, steady English+Hindi" }],
                      turns: [
                        {
                          start_sec: 0,
                          end_sec: 12,
                          speaker: "Speaker 1",
                          text: "Haan bilkul, kal subah deploy karte hain.",
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: {
        ...DEFAULT_PROVIDER_KEYS,
        geminiApiKey: "AQ.Ab8RN6SingleKeyQuotaTest1234567890",
        groqApiKey: "",
      },
      preferences: { ...DEFAULT_USER_PREFERENCES, scriptMode: "romanized" },
      fetchImpl: mockFetch,
    });

    const res = await router.transcribeMeetingChunk(sampleChunk({ speaker: "others" }));
    expect(calledModels).toEqual([
      "gemini-transcribe-1",
      "gemini-3.6-flash",
      "gemini-4-hydrogen",
      "gemini-3.1-flash-lite",
    ]);
    expect(res.modelUsed).toBe("gemini-3.1-flash-lite");
    expect(res.turns[0].text).toBe("Haan bilkul, kal subah deploy karte hain.");
    expect(res.speakerRoster[0].notes).toContain("deep male");

    // Second chunk immediately skips cooled-down transcribe-1, 3.6-flash & 4-hydrogen in 0ms and hits healthy 3.1-flash-lite directly!
    calledModels.length = 0;
    const res2 = await router.transcribeMeetingChunk(sampleChunk({ speaker: "others", chunkIndex: 1 }));
    expect(calledModels).toEqual(["gemini-3.1-flash-lite"]);
    expect(res2.modelUsed).toBe("gemini-3.1-flash-lite");
  });

  it("prioritizes Gemini on `me` for trilingual fidelity and falls back to Groq Whisper with 0 Indic leaks when Gemini is exhausted", async () => {
    resetGeminiKeyPoolCooldowns();
    let geminiCalls = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("generativelanguage.googleapis.com")) {
        geminiCalls++;
        // Simulate all 5 Gemini buckets hit 429 on day exhaustion
        return new Response("RESOURCE_EXHAUSTED", { status: 429, headers: { "retry-after": "60" } });
      }
      if (url.includes("/audio/transcriptions")) {
        // Simulate Whisper returning raw Devanagari Hindi + English mix on emergency fallback
        return new Response(
          JSON.stringify({
            text: "हाँ बिल्कुल, कल सुबह 10 बजे meeting करते हैं और demo दिखाते हैं।",
            segments: [{ no_speech_prob: 0.02 }],
          }),
          { status: 200 }
        );
      }
      if (url.includes("/chat/completions")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "Haan bilkul, kal subah 10 baje meeting karte hain aur demo dikhate hain.",
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: {
        ...DEFAULT_PROVIDER_KEYS,
        geminiApiKey: "AQ.Ab8RN6ExhaustedKeyTest1234567890",
        groqApiKey: "test-groq",
      },
      preferences: { ...DEFAULT_USER_PREFERENCES, scriptMode: "romanized" },
      fetchImpl: mockFetch,
    });

    const remoteRoster = [{ label: "Speaker 1", notes: "female, crisp cadence" }];
    const res = await router.transcribeMeetingChunk(sampleChunk({ speaker: "me" }), {
      speakerRoster: remoteRoster,
    });

    // Tried all 6 Gemini models on `me` before falling back to Groq emergency path
    expect(geminiCalls).toBe(6);
    expect(res.provider).toBe("groq");
    expect(res.turns[0].speakerLabel).toBe("Me");
    expect(containsIndicScript(res.turns[0].text)).toBe(false);
    expect(res.turns[0].text).toBe(
      "Haan bilkul, kal subah 10 baje meeting karte hain aur demo dikhate hain."
    );
    // Remote speaker roster must stay untouched (no "Me" pollution!)
    expect(res.speakerRoster).toEqual(remoteRoster);
  });

  it("offline deterministic Romanizer guarantees 0 Devanagari & Telugu Unicode leaks even if Groq chat fails", async () => {
    const devText = "हाँ भाई, मैं कल सुबह 10 बजे ऑफिस आऊँगा।";
    const telText = "మనం రేపు ఉదయం 10 గంటలకు మీటింగ్ చేద్దాం.";
    expect(containsIndicScript(devText)).toBe(true);
    expect(containsIndicScript(telText)).toBe(true);

    const romDev = deterministicRomanizeIndic(devText);
    const romTel = deterministicRomanizeIndic(telText);
    expect(containsIndicScript(romDev)).toBe(false);
    expect(containsIndicScript(romTel)).toBe(false);
    expect(romDev.length).toBeGreaterThan(10);
    expect(romTel.length).toBeGreaterThan(10);

    // Even when Groq returns 500, ensureRomanizedText falls back cleanly with zero Indic chars
    const failingFetch = vi.fn(async () => new Response("err", { status: 500 })) as unknown as typeof fetch;
    const safeOut = await ensureRomanizedText({
      text: "Hello team, कल सुबह 10 बजे call करते हैं।",
      groqApiKey: "test-groq",
      fetchImpl: failingFetch,
    });
    expect(containsIndicScript(safeOut)).toBe(false);
    expect(safeOut).toContain("Hello team");
  });

  it("detects and filters laptop speaker acoustic echo bleed on the `me` channel", () => {
    const existing: TranscriptSegment[] = [
      {
        id: "seg-o1",
        sessionId: "s1",
        chunkIndex: 0,
        recordedAt: 1000,
        startOffsetSec: 10,
        endOffsetSec: 22,
        speaker: "others",
        speakerLabel: "Speaker 1",
        text: "Haan bilkul, hum kal subah 10 baje production release ship karenge aur metrics check karenge.",
        provider: "gemini",
        scriptMode: "romanized",
        createdAt: 1000,
      },
    ];

    // Echo bleed of remote speaker captured on laptop mic -> TRUE (drop!)
    expect(
      isAcousticEchoBleed({
        candidateText: "hum kal subah 10 baje production release ship karenge",
        candidateStartSec: 11,
        candidateEndSec: 19,
        existingSegments: existing,
      })
    ).toBe(true);

    // Genuine reply by "Me" in the same window -> FALSE (keep!)
    expect(
      isAcousticEchoBleed({
        candidateText: "Sounds great, I will run the smoke tests tonight before going to sleep.",
        candidateStartSec: 15,
        candidateEndSec: 21,
        existingSegments: existing,
      })
    ).toBe(false);
  });

  it("sanitizes sessions & segments to obey Firestore rules limits and parses sync setup codes", () => {
    const rawSession: RecordingSession = {
      id: "sess/with/slashes",
      title: "",
      mode: "meeting",
      device: "macos",
      status: "completed",
      startedAt: 1797182596461,
      endedAt: 1797185661791,
      durationSec: 3065,
      segmentCount: 948,
      tags: Array.from({ length: 30 }, (_, i) => `tag-${i}`),
      summary: {
        overview: "x".repeat(9000),
        keyPoints: ["Point 1"],
        actionItems: [],
        generatedAt: 1797185677954,
        decisions: ["Decision A"],
      },
      updatedAt: 1797185677954,
    };

    const cleanSession = sanitizeSessionForFirestore(rawSession);
    expect(cleanSession.id).toBe("sess-with-slashes");
    expect(cleanSession.title).toBe("Untitled Meeting");
    expect(cleanSession.tags.length).toBe(20);
    expect(cleanSession.summary?.overview.length).toBe(8000);

    const cleanSeg = sanitizeSegmentForFirestore({
      id: "seg-1",
      sessionId: "sess/1",
      chunkIndex: -3,
      recordedAt: 1797182596461,
      startOffsetSec: 15,
      endOffsetSec: 12,
      speaker: "mixed",
      speakerLabel: "S".repeat(120),
      text: "Hello world",
      provider: "gemini",
      scriptMode: "romanized",
      createdAt: 1797182596461,
    });
    expect(cleanSeg.sessionId).toBe("sess-1");
    expect(cleanSeg.chunkIndex).toBe(0);
    expect(cleanSeg.endOffsetSec).toBe(15);
    expect(cleanSeg.speakerLabel?.length).toBe(80);

    const sampleCfg = {
      apiKey: "sample-public-web-key",
      authDomain: "example-app.firebaseapp.com",
      projectId: "example-app",
      appId: "1:123:web:abc",
    };
    const pairCode = encodeSyncSetupCode(sampleCfg);
    expect(pairCode.startsWith("fennec-sync://")).toBe(true);
    expect(parseFirebaseConfigInput(pairCode).projectId).toBe("example-app");
    expect(
      parseFirebaseConfigInput(
        `// generated by Firebase\nconst firebaseConfig = { apiKey: 'k1', authDomain: 'a.firebaseapp.com', databaseURL: 'https://a.firebaseio.com', projectId: 'p1', appId: 'id1', };`
      ).projectId
    ).toBe("p1");

    const merged = mergeSessionLists(
      [{ ...cleanSession, id: "s1", updatedAt: 200, summary: undefined }],
      [{ ...cleanSession, id: "s1", updatedAt: 150, summary: rawSession.summary }]
    );
    expect(merged[0].summary).toBeDefined();

    const mergedSegs = mergeSegmentLists([cleanSeg], [cleanSeg]);
    expect(mergedSegs).toHaveLength(1);
  });

  it("uses compact low-token Quick Summary by default and falls back cleanly to Groq when Gemini fails", async () => {
    const capturedUrls: string[] = [];
    let capturedMaxTokens = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      capturedUrls.push(url);
      if (url.includes("generativelanguage.googleapis.com")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          generationConfig?: { maxOutputTokens?: number };
        };
        capturedMaxTokens = body.generationConfig?.maxOutputTokens ?? 0;
        return new Response("quota exceeded", { status: 429 });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  suggestedTitle: "Quick Beta Test Sync",
                  overview: "Tested two-minute multilingual recording and confirmed speaker capture.",
                  keyPoints: ["Telugu + English turns captured cleanly"],
                  actionItems: [{ owner: "Me", task: "Verify sync across devices", priority: "high" }],
                  tags: ["testing", "mobile"],
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const sess: RecordingSession = {
      id: "sess-quick-1",
      title: "Meeting · 05:00 pm",
      mode: "meeting",
      device: "android",
      status: "completed",
      startedAt: 1797247834529,
      endedAt: 1797247956009,
      durationSec: 122,
      segmentCount: 2,
      tags: [],
      updatedAt: 1797247956009,
    };
    const segs: TranscriptSegment[] = [
      {
        id: "seg-q1",
        sessionId: sess.id,
        chunkIndex: 0,
        recordedAt: sess.startedAt,
        startOffsetSec: 0,
        endOffsetSec: 5,
        speaker: "mixed",
        speakerLabel: "Speaker 1",
        text: "Testing beta recording on phone.",
        provider: "gemini",
        scriptMode: "romanized",
        createdAt: sess.startedAt,
      },
    ];

    const quickRes = await generateSessionSummary({
      apiKey: "test-gemini-key",
      model: "gemini-4-hydrogen",
      groqApiKey: "test-groq-key",
      groqModel: "qwen/qwen3.8-27b",
      detailLevel: "quick",
      session: sess,
      segments: segs,
      fetchImpl: mockFetch,
    });

    expect(capturedMaxTokens).toBeLessThanOrEqual(500);
    expect(capturedUrls.some((u) => u.includes("api.groq.com"))).toBe(true);
    expect(quickRes.suggestedTitle).toBe("Quick Beta Test Sync");
    expect(quickRes.summary.overview).toContain("two-minute");
    expect(quickRes.summary.topics).toBeUndefined();
  });

  it("transcribes trilingual 3-speaker meetings via gemini-transcribe-1 /v1beta/interactions with exact diarization & Romanization", async () => {
    resetGeminiKeyPoolCooldowns();
    let capturedBody: Record<string, unknown> | null = null;
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v1beta/interactions")) {
        capturedBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify({
            id: "int-1",
            status: "completed",
            model: "gemini-transcribe-1",
            steps: [
              {
                content: [
                  {
                    text: "Hello team. सभा की कार्यवाही। వయోవృద్ధులు.",
                    annotations: [
                      { text: "Hello", start_offset: "0.400s", end_offset: "0.700s", speaker: "spk:0", type: "word_info" },
                      { text: "team.", start_offset: "0.700s", end_offset: "1.100s", speaker: "spk:0", type: "word_info" },
                      { text: "सभा", start_offset: "3.200s", end_offset: "3.600s", speaker: "spk:1", type: "word_info" },
                      { text: "की", start_offset: "3.600s", end_offset: "3.900s", speaker: "spk:1", type: "word_info" },
                      { text: "कार्यवाही।", start_offset: "3.900s", end_offset: "4.600s", speaker: "spk:1", type: "word_info" },
                      { text: "వయోవృద్ధులు.", start_offset: "9.800s", end_offset: "10.900s", speaker: "spk:2", type: "word_info" },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200 }
        );
      }
      // Romanization pass via Groq LPU
      if (url.includes("api.groq.com/openai/v1/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ content?: string }> };
        const txt = body.messages?.[1]?.content ?? "";
        // All turns of a chunk arrive in one numbered request
        const rom = txt
          .split("\n")
          .map((l) => `${l.split("|")[0]}| ${l.includes("सभा") ? "Sabha ki karyavahi." : "Vayovriddhulu."}`)
          .join("\n");
        return new Response(
          JSON.stringify({ choices: [{ message: { content: rom } }] }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: {
        ...DEFAULT_PROVIDER_KEYS,
        geminiApiKey: "AQ.Ab8RN6TranscribeOneKeyTest1234567890",
        groqApiKey: "gsk_test_romanize_key_123456",
      },
      preferences: { ...DEFAULT_USER_PREFERENCES, scriptMode: "romanized", customVocabulary: ["Fennec"] },
      fetchImpl: mockFetch,
    });

    const res = await router.transcribeMeetingChunk(
      sampleChunk({ speaker: "mixed", startOffsetSec: 20, endOffsetSec: 40 })
    );

    expect(res.modelUsed).toBe("gemini-transcribe-1");
    expect(res.turns).toHaveLength(3);
    expect(res.turns[0]).toMatchObject({
      speakerLabel: "Speaker 1",
      startOffsetSec: 20.4,
      endOffsetSec: 21.1,
      text: "Hello team.",
    });
    expect(res.turns[1]).toMatchObject({
      speakerLabel: "Speaker 2",
      startOffsetSec: 23.2,
      endOffsetSec: 24.6,
      text: "Sabha ki karyavahi.",
    });
    expect(res.turns[2]).toMatchObject({
      speakerLabel: "Speaker 3",
      startOffsetSec: 29.8,
      endOffsetSec: 30.9,
      text: "Vayovriddhulu.",
    });
    expect(res.turns.every((t) => !containsIndicScript(t.text))).toBe(true);
    const tc = (capturedBody as { generation_config?: { transcription_config?: Record<string, unknown> } } | null)
      ?.generation_config?.transcription_config;
    expect(tc?.language_codes).toEqual(["en-IN", "hi-IN", "te-IN"]);
    expect(tc?.custom_vocabulary).toContain("Fennec");
  });

  it("streams standalone gemini-transcribe-live-1 over WebSocket, auto-skips 1008 keys, and commits tail text on stop", async () => {
    resetGeminiKeyPoolCooldowns();
    const openedUrls: string[] = [];
    const sentPayloads: string[] = [];

    class FakeWebSocket {
      static OPEN = 1;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;

      constructor(public url: string) {
        openedUrls.push(url);
        setTimeout(() => {
          // Simulate Key #1 rejected with 1008 no free tier
          if (url.includes("DeadKeyOne")) {
            this.readyState = 3;
            this.onclose?.({
              code: 1008,
              reason: "The Gemini API free tier is not available for this project.",
            });
            return;
          }
          this.readyState = 1;
          this.onopen?.();
        }, 5);
      }

      send(data: string) {
        sentPayloads.push(data);
        const parsed = JSON.parse(data) as { setup?: unknown; realtimeInput?: { audio?: unknown } };
        if (parsed.setup) {
          setTimeout(() => {
            this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
          }, 5);
        } else if (parsed.realtimeInput?.audio) {
          setTimeout(() => {
            this.onmessage?.({
              data: JSON.stringify({
                serverContent: {
                  interimInputTranscription: { text: "Live meeting streaming works.", languageCode: "en" },
                },
              }),
            });
          }, 5);
        }
      }

      close(code = 1000, reason = "") {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const finals: string[] = [];
    const interims: string[] = [];
    const multiKeys =
      "AQ.Ab8RN6DeadKeyOne12345678901234567890\nAQ.Ab8RN6HealthyKeyTwo12345678901234567";

    const live = new GeminiTranscribeLiveSession({
      apiKey: multiKeys,
      speaker: "mixed",
      webSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      onInterimText: (ev) => {
        if (ev.text) interims.push(ev.text);
      },
      onFinalUtterance: (ev) => {
        finals.push(ev.text);
      },
    });

    await live.start();
    // Push a PCM frame immediately during reconnect/handshake — buffered and replayed cleanly!
    live.pushPcm16Bytes(new Uint8Array(6400), 1.0, 0.2);

    // Wait for Key #1 1008 failover -> Key #2 connect -> replay -> interim
    await new Promise((r) => setTimeout(r, 450));
    expect(openedUrls.length).toBeGreaterThanOrEqual(2);
    expect(interims.some((t) => t.includes("Live meeting streaming works"))).toBe(true);

    // Stopping commits pending interim text so zero tail words are lost!
    await live.stop();
    expect(finals).toEqual(["Live meeting streaming works."]);

    // Dead Key #1 is flagged disabled in key pool
    const poolStatus = getGeminiKeyPoolStatus(multiKeys, "gemini-transcribe-live-1");
    expect(poolStatus[0].status).toBe("disabled");
    expect(poolStatus[1].status).toBe("active");

    // Sanity-check fallback WAV header builder
    const wav = encodePcm16BytesToWav(new Uint8Array(3200), 16000);
    expect(wav.byteLength).toBe(44 + 3200);
    expect(String.fromCharCode(wav[0], wav[1], wav[2], wav[3])).toBe("RIFF");
    expect(String.fromCharCode(wav[8], wav[9], wav[10], wav[11])).toBe("WAVE");
  });

  it("uses gemini-transcribe-1 smart mode for multilingual_accurate dictation self-correction", async () => {
    resetGeminiKeyPoolCooldowns();
    let seenModeType = "";
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v1beta/interactions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          generation_config?: { transcription_config?: { mode?: { type?: string } } };
        };
        seenModeType = body.generation_config?.transcription_config?.mode?.type ?? "";
        return new Response(
          JSON.stringify({
            id: "int-smart-1",
            status: "completed",
            steps: [
              {
                content: [{ text: "Set up a meeting at 9:00 AM tomorrow with Rahul." }],
              },
            ],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: { ...DEFAULT_PROVIDER_KEYS, geminiApiKey: "AQ.Ab8RN6SmartDictKey1234567890123456", groqApiKey: "" },
      preferences: {
        ...DEFAULT_USER_PREFERENCES,
        dictationProfile: "multilingual_accurate",
        dictationCleanupWithGemini: false,
      },
      fetchImpl: mockFetch,
    });

    const res = await router.transcribeDictation({
      audioBytes: new Uint8Array(3200),
      mimeType: "audio/wav",
      durationSec: 4.0,
    });
    expect(seenModeType).toBe("smart");
    expect(res.text).toBe("Set up a meeting at 9:00 AM tomorrow with Rahul.");
  });

  it("sanitizes cloud audio chunks to Firestore rules bounds and fast-cascades past model-wide 503 storms", async () => {
    resetGeminiKeyPoolCooldowns();
    const valid = sanitizeAudioChunkForFirestore({
      id: "sess/1/chunk-0",
      sessionId: "sess/1",
      chunkIndex: 0,
      channel: "mixed",
      startOffsetSec: 0,
      endOffsetSec: 20,
      mimeType: "audio/mp4",
      audioBase64: "AAAA",
      sizeBytes: 3,
      createdAt: 1797340000000,
    });
    expect(valid).not.toBeNull();
    expect(valid?.id).toBe("sess-1-chunk-0");
    expect(valid?.sessionId).toBe("sess-1");

    // Rejects oversized audio > 900k base64 chars cleanly
    expect(
      sanitizeAudioChunkForFirestore({
        id: "huge",
        sessionId: "s1",
        chunkIndex: 0,
        channel: "mixed",
        startOffsetSec: 0,
        endOffsetSec: 20,
        mimeType: "audio/wav",
        audioBase64: "A".repeat(950_000),
        sizeBytes: 600_000,
        createdAt: 1797340000000,
      })
    ).toBeNull();

    // Fast 503 model cascade: across 6 keys, gemini-transcribe-1 stops after 2x 503 and cascades immediately!
    let transcribe1Calls = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v1beta/interactions")) {
        transcribe1Calls++;
        return new Response("high demand", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      speakers: [{ label: "Speaker 1", voice_profile: "clear" }],
                      turns: [{ start_sec: 0, end_sec: 5, speaker: "Speaker 1", text: "Fast failover worked." }],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const sixKeys = [
      "AQ.Ab8RN6FastFailKeyOne1234567890123456",
      "AQ.Ab8RN6FastFailKeyTwo1234567890123456",
      "AQ.Ab8RN6FastFailKeyThr1234567890123456",
      "AQ.Ab8RN6FastFailKeyFou1234567890123456",
      "AQ.Ab8RN6FastFailKeyFiv1234567890123456",
      "AQ.Ab8RN6FastFailKeySix1234567890123456",
    ].join("\n");

    const router = new TranscriptionRouter({
      keys: { ...DEFAULT_PROVIDER_KEYS, geminiApiKey: sixKeys, groqApiKey: "" },
      preferences: DEFAULT_USER_PREFERENCES,
      fetchImpl: mockFetch,
    });

    const out = await router.transcribeMeetingChunk(sampleChunk({ speaker: "mixed" }));
    expect(transcribe1Calls).toBe(2);
    expect(out.modelUsed).toBe("gemini-3.6-flash");
    expect(out.turns[0].text).toBe("Fast failover worked.");
  });

  it("preserves exact word timestamps, personal meeting notes, and runs meeting-scoped follow-up actions", async () => {
    // 1. Word-level timestamp preservation from gemini-transcribe-1 + resumed chunk offset
    const { turns } = buildDiarizedTurnsFromInteractions({
      response: {
        steps: [
          {
            content: [
              {
                annotations: [
                  { text: "kya", start_offset: "0.2s", end_offset: "0.5s", speaker: "spk:0" },
                  { text: "wait", start_offset: "0.6s", end_offset: "0.9s", speaker: "spk:0" },
                  { text: "karein", start_offset: "1.0s", end_offset: "1.4s", speaker: "spk:0" },
                  { text: "haan", start_offset: "1.6s", end_offset: "1.9s", speaker: "spk:1" },
                  { text: "thik", start_offset: "2.0s", end_offset: "2.3s", speaker: "spk:1" },
                ],
              },
            ],
          },
        ],
      },
      speakerChannel: "mixed",
      chunkStartOffsetSec: 120,
      chunkDurationSec: 10,
    });
    expect(turns).toHaveLength(2);
    expect(turns[0].speakerLabel).toBe("Speaker 1");
    expect(turns[0].words).toHaveLength(3);
    expect(turns[0].words?.[0]).toEqual({ w: "kya", s: 120.2, e: 120.5 });
    expect(turns[1].speakerLabel).toBe("Speaker 2");
    expect(turns[1].words?.[0]).toEqual({ w: "haan", s: 121.6, e: 121.9 });

    // 2. Firestore sanitization preserves optional `notes` and `words`
    const cleanSess = sanitizeSessionForFirestore({
      id: "sess-notes",
      title: "Brand Film Concept",
      mode: "meeting",
      device: "macos",
      status: "completed",
      startedAt: 1797340000000,
      endedAt: 1797340600000,
      durationSec: 600,
      segmentCount: 2,
      tags: ["film"],
      notes: "Send final edit tonight.",
      updatedAt: 1797340600000,
    });
    expect(cleanSess.notes).toBe("Send final edit tonight.");

    const cleanSeg = sanitizeSegmentForFirestore({
      id: "seg-words",
      sessionId: "sess-notes",
      chunkIndex: 1,
      recordedAt: 1797340120000,
      startOffsetSec: 120.2,
      endOffsetSec: 121.4,
      speaker: "mixed",
      speakerLabel: "Speaker 1",
      text: "kya wait karein",
      words: turns[0].words,
      provider: "gemini",
      scriptMode: "romanized",
      createdAt: 1797340120000,
    });
    expect(cleanSeg.words).toHaveLength(3);
    expect(cleanSeg.words?.[2]).toEqual({ w: "karein", s: 121, e: 121.4 });

    // 3. Meeting-scoped action ("Write a follow-up email") passes transcript + personal notes
    let sentPrompt = "";
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentPrompt = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: "Subject: Brand Film Follow-up\n\nHi team, sending the final cut tonight." }],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const actionRes = await runMeetingAction({
      apiKey: "AQ.Ab8RN6ActionTestKey1234567890123456",
      model: "gemini-3.1-flash-lite",
      session: cleanSess,
      segments: [cleanSeg],
      instruction: "Write a follow-up email",
      fetchImpl: mockFetch,
    });
    expect(sentPrompt).toContain("Send final edit tonight.");
    expect(sentPrompt).toContain("kya wait karein");
    expect(actionRes.text).toContain("Brand Film Follow-up");
  });

  it("separates Mic (Me) vs System Audio (Speaker 1/2) and filters 2-word speaker echo bleed without dropping real Me replies", () => {
    const sysTurn: TranscriptSegment = {
      id: "seg-sys-1",
      sessionId: "sess-dual",
      chunkIndex: 0,
      recordedAt: 1797350000000,
      startOffsetSec: 12.0,
      endOffsetSec: 14.5,
      speaker: "others",
      speakerLabel: "Speaker 1",
      text: "Sounds good, send it tonight please.",
      provider: "gemini",
      scriptMode: "romanized",
      createdAt: 1797350000000,
    };

    // 1. Short 2-word speaker bleed into Mic within ±6s should be rejected as echo
    expect(
      isAcousticEchoBleed({
        candidateText: "Sounds good",
        candidateStartSec: 12.4,
        candidateEndSec: 13.1,
        existingSegments: [sysTurn],
      })
    ).toBe(true);

    // 2. Real distinct 2-word reply from Me ("Haan bilkul") at the same moment MUST be kept!
    expect(
      isAcousticEchoBleed({
        candidateText: "Haan bilkul",
        candidateStartSec: 12.8,
        candidateEndSec: 13.5,
        existingSegments: [sysTurn],
      })
    ).toBe(false);

    // 3. Same 2 words spoken by Me >6s later (genuine verbal confirmation) MUST be kept!
    expect(
      isAcousticEchoBleed({
        candidateText: "Sounds good",
        candidateStartSec: 22.0,
        candidateEndSec: 23.0,
        existingSegments: [sysTurn],
      })
    ).toBe(false);

    // 4. Dedicated Mic ("me") channel always forces speakerLabel = "Me", whereas System ("others") diarizes Speaker 1/2
    const micTurns = buildDiarizedTurnsFromInteractions({
      response: {
        steps: [
          {
            content: [
              {
                annotations: [
                  { text: "Okay", start_offset: "0.1s", end_offset: "0.4s", speaker: "spk:0" },
                  { text: "perfect", start_offset: "0.5s", end_offset: "0.9s", speaker: "spk:1" },
                ],
              },
            ],
          },
        ],
      },
      speakerChannel: "me",
      chunkStartOffsetSec: 15,
      chunkDurationSec: 5,
    });
    expect(micTurns.turns).toHaveLength(1);
    expect(micTurns.turns[0].speakerLabel).toBe("Me");
  });

  it("completes single-chunk Gemini dictation in 1 single round-trip (no redundant 2nd polish call) with inline app tone & local dictionary", async () => {
    resetGeminiKeyPoolCooldowns();
    let apiCalls = 0;
    let capturedPrompt = "";
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      apiCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        contents?: Array<{ parts?: Array<{ text?: string }> }>;
      };
      capturedPrompt = body.contents?.[0]?.parts?.[0]?.text ?? "";
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: "Set up a meeting at 9am with fenek team." }],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const router = new TranscriptionRouter({
      keys: { ...DEFAULT_PROVIDER_KEYS, geminiApiKey: "AQ.Ab8RN6FastSinglePassKey1234567890", groqApiKey: "" },
      preferences: {
        ...DEFAULT_USER_PREFERENCES,
        dictationProfile: "wispr_fast",
        dictationCleanupWithGemini: true,
        dictionaryEntries: [
          { id: "d1", word: "Fennec", spokenAs: "fenek", createdAt: 1 },
        ],
      },
      fetchImpl: mockFetch,
    });

    const res = await router.transcribeDictation({
      audioBytes: new Uint8Array(3200),
      mimeType: "audio/wav",
      durationSec: 2.5,
      activeApp: "Mail",
    });

    // Must make EXACTLY 1 Gemini network call (never a redundant 2nd cleanup call!)
    expect(apiCalls).toBe(1);
    expect(capturedPrompt).toContain("Target app: Mail");
    expect(res.timing?.polishProvider).toBe("none");
    expect(res.timing?.polishMs).toBe(0);
    expect(res.text).toBe("Set up a meeting at 9am with Fennec team.");
  });
});
