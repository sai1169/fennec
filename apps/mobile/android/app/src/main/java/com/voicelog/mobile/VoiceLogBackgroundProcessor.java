package com.voicelog.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Native Android background transcription + Cloud Firestore REST sync engine.
 *
 * Runs completely independent of the WebView (works with screen locked / app backgrounded / after reboot!):
 * - Uses 2 parallel worker threads, each pulling a DIFFERENT key round-robin from the user's Gemini key pool.
 * - Transcribes via `gemini-transcribe-1` (/v1beta/interactions with diarization + word timestamps) with
 *   fast 2-strike 503 failover to `gemini-3.6-flash` / `gemini-3.1-flash-lite` / `gemini-3.5-flash-lite`.
 * - Enforces Romanized Hinglish/Tenglish when scriptMode == "romanized".
 * - Uploads segments, compact .m4a audio chunks, and session updates directly to Cloud Firestore REST API
 *   (refreshing Firebase ID tokens automatically via refreshToken) while obeying every `firestore.rules` check.
 */
public class VoiceLogBackgroundProcessor {
    public static final String PREFS_NAME = "fennec_bg_runtime";
    private static final String GEMINI_INTERACTIONS_URL =
        "https://generativelanguage.googleapis.com/v1beta/interactions";
    private static final String GEMINI_GEN_BASE =
        "https://generativelanguage.googleapis.com/v1beta/models/";
    private static final Pattern REAL_KEY_PATTERN =
        Pattern.compile("(?:AIza[0-9A-Za-z_-]{25,}|AQ\\.[0-9A-Za-z._-]{25,})");

    private static final int MAX_PARALLEL_WORKERS = 2;

    public interface ProgressCallback {
        void onProgress(int remaining, int completedInPass);
        void onChunkProcessed(String sessionId, String chunkId, boolean cloudUploaded);
    }

    private static final ConcurrentHashMap<String, Long> modelCooldownUntil = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<String, Long> keyDisabledUntil = new ConcurrentHashMap<>();
    private static final AtomicInteger rrCursor = new AtomicInteger(0);
    private static final AtomicBoolean draining = new AtomicBoolean(false);
    private static final AtomicBoolean rerunRequested = new AtomicBoolean(false);
    private static final Object tokenRefreshLock = new Object();

    public static void saveConfigJson(Context context, String configJson) {
        SharedPreferences prefs = context.getApplicationContext()
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().putString("config_json", configJson).apply();
    }

    public static JSONObject loadConfig(Context context) {
        try {
            SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString("config_json", null);
            if (raw == null || raw.isEmpty()) return null;
            return new JSONObject(raw);
        } catch (Exception e) {
            return null;
        }
    }

    public static boolean hasConfiguredApiKeys(Context context) {
        JSONObject cfg = loadConfig(context);
        if (cfg == null) return false;
        List<String> keys = extractGeminiKeys(cfg.optString("geminiApiKey", ""));
        return !keys.isEmpty();
    }

    public static List<String> extractGeminiKeys(String raw) {
        List<String> out = new ArrayList<>();
        if (raw == null || raw.trim().isEmpty()) return out;
        Set<String> seen = new LinkedHashSet<>();
        Matcher m = REAL_KEY_PATTERN.matcher(raw);
        while (m.find()) {
            String k = m.group().trim();
            if (!k.isEmpty()) seen.add(k);
        }
        if (!seen.isEmpty()) {
            out.addAll(seen);
            return out;
        }
        for (String tok : raw.trim().split("[\\s,;]+")) {
            String t = tok.trim();
            if (t.length() >= 8 && !t.matches("(?i)^(api_key|key|keys|\\d+)$")) {
                seen.add(t);
            }
        }
        out.addAll(seen);
        return out;
    }

    private static List<String> getOrderedKeys(List<String> allKeys, String model) {
        if (allKeys.size() <= 1) return new ArrayList<>(allKeys);
        long now = System.currentTimeMillis();
        int start = Math.floorMod(rrCursor.getAndIncrement(), allKeys.size());
        List<String> healthy = new ArrayList<>();
        List<String> cooling = new ArrayList<>();
        for (int i = 0; i < allKeys.size(); i++) {
            String k = allKeys.get((start + i) % allKeys.size());
            Long dis = keyDisabledUntil.get(k);
            if (dis != null && now < dis) continue;
            Long cd = modelCooldownUntil.get(k + "::" + model);
            if (cd == null || now >= cd) {
                healthy.add(k);
            } else {
                cooling.add(k);
            }
        }
        return !healthy.isEmpty() ? healthy : cooling;
    }

    private static boolean hasHealthyKeyForModel(List<String> allKeys, String model) {
        long now = System.currentTimeMillis();
        for (String k : allKeys) {
            Long dis = keyDisabledUntil.get(k);
            if (dis != null && now < dis) continue;
            Long cd = modelCooldownUntil.get(k + "::" + model);
            if (cd == null || now >= cd) return true;
        }
        return false;
    }

    private static void markKeyFailure(String key, String model, int status, int retrySec) {
        long now = System.currentTimeMillis();
        if (status == 401 || status == 403) {
            keyDisabledUntil.put(key, now + 1800_000L);
            return;
        }
        long cdMs = (status == 429 ? Math.max(30, retrySec) : (status == 503 ? 35 : 15)) * 1000L;
        modelCooldownUntil.put(key + "::" + model, now + cdMs);
    }

    private static void markKeySuccess(String key, String model) {
        keyDisabledUntil.remove(key);
        modelCooldownUntil.remove(key + "::" + model);
    }

    /**
     * Drains all pending audio chunks from SQLite using 2 parallel worker threads (2 parallel API keys
     * rotating across the full pool) and uploads finished transcripts + audio to Cloud Firestore.
     */
    public static void drainAllPending(
        Context context,
        VoiceLogQueueDb queueDb,
        ProgressCallback callback
    ) {
        if (!draining.compareAndSet(false, true)) {
            rerunRequested.set(true);
            return;
        }
        try {
            do {
                rerunRequested.set(false);
                queueDb.recoverInterruptedJournal();
                JSONObject cfg = loadConfig(context);
                if (cfg == null) return;
                List<String> geminiKeys = extractGeminiKeys(cfg.optString("geminiApiKey", ""));
                if (geminiKeys.isEmpty()) return;

                int pendingCount = queueDb.countPending();
                if (pendingCount <= 0) return;

                int workers = Math.min(MAX_PARALLEL_WORKERS, Math.max(1, Math.min(geminiKeys.size(), pendingCount)));
                ExecutorService pool = Executors.newFixedThreadPool(workers);
                AtomicInteger completedInPass = new AtomicInteger(0);
                AtomicInteger consecutiveErrors = new AtomicInteger(0);
                CountDownLatch latch = new CountDownLatch(workers);

                for (int w = 0; w < workers; w++) {
                    pool.submit(() -> {
                        try {
                            while (consecutiveErrors.get() < 4) {
                                VoiceLogQueueDb.PendingChunkRow chunk = queueDb.claimNextPendingChunk();
                                if (chunk == null) break;
                                boolean ok = processSingleChunk(context, queueDb, cfg, geminiKeys, chunk, callback);
                                if (ok) {
                                    consecutiveErrors.set(0);
                                    int done = completedInPass.incrementAndGet();
                                    int rem = queueDb.countPending();
                                    if (callback != null) callback.onProgress(rem, done);
                                } else {
                                    consecutiveErrors.incrementAndGet();
                                }
                            }
                        } finally {
                            latch.countDown();
                        }
                    });
                }

                try {
                    latch.await();
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                } finally {
                    pool.shutdownNow();
                }
            } while (rerunRequested.get() && queueDb.countDue() > 0);
        } finally {
            draining.set(false);
        }
    }

    private static boolean processSingleChunk(
        Context context,
        VoiceLogQueueDb queueDb,
        JSONObject cfg,
        List<String> geminiKeys,
        VoiceLogQueueDb.PendingChunkRow chunk,
        ProgressCallback callback
    ) {
        try {
            byte[] audioBytes = queueDb.readFileBytes(chunk.filePath);
            if (audioBytes == null || audioBytes.length < 128) {
                queueDb.completeChunk(chunk.id, true);
                return true;
            }
            String audioB64 = Base64.encodeToString(audioBytes, Base64.NO_WRAP);
            String scriptMode = cfg.optString("scriptMode", "romanized");
            boolean keepMeetingAudio = cfg.optBoolean("keepMeetingAudio", true);
            JSONArray vocab = cfg.optJSONArray("customVocabulary");

            String primaryMeetingModel = cfg.optString("meetingGeminiModel", "gemini-transcribe-1");
            String fastModel = cfg.optString("geminiModel", "gemini-3.1-flash-lite");
            List<String> modelChain = new ArrayList<>();
            for (String m : Arrays.asList(
                primaryMeetingModel,
                "gemini-transcribe-1",
                "gemini-3.6-flash",
                "gemini-4-hydrogen",
                fastModel,
                "gemini-3.5-flash-lite"
            )) {
                if (m != null && !m.trim().isEmpty() && !modelChain.contains(m.trim())) {
                    modelChain.add(m.trim());
                }
            }

            List<String> orderedModels = new ArrayList<>();
            for (String m : modelChain) {
                if (hasHealthyKeyForModel(geminiKeys, m)) orderedModels.add(m);
            }
            if (orderedModels.isEmpty()) orderedModels.add(modelChain.get(0));

            JSONArray turns = null;
            Exception lastErr = null;
            int emptyAnswers = 0;
            for (String model : orderedModels) {
                try {
                    if (model.toLowerCase(Locale.US).contains("transcribe") && !model.toLowerCase(Locale.US).contains("live")) {
                        turns = transcribeViaInteractions(geminiKeys, model, audioB64, chunk, vocab);
                    } else {
                        turns = transcribeViaGenerateContent(geminiKeys, model, audioB64, chunk, scriptMode, vocab);
                    }
                    // Now and then a model returns no words for audio that has speech. Ask one other
                    // model before accepting that, or those sentences would be lost for good.
                    if (turns.length() > 0 || ++emptyAnswers >= 2 || chunk.endOffsetSec - chunk.startOffsetSec < 2.0) break;
                } catch (Exception e) {
                    lastErr = e;
                }
            }

            if (turns == null) {
                String msg = lastErr != null && lastErr.getMessage() != null
                    ? lastErr.getMessage()
                    : "Background transcription failed";
                queueDb.failChunk(chunk.id, msg.substring(0, Math.min(240, msg.length())));
                return false;
            }

            // Enforce Romanized Hinglish/Tenglish when scriptMode == "romanized"
            if ("romanized".equals(scriptMode)) {
                romanizeTurns(geminiKeys, fastModel, turns);
            }

            // Build canonical TranscriptSegment JSON entries matching @voicelog/core + firestore.rules
            VoiceLogQueueDb.SessionMetaRow meta = queueDb.getSessionMeta(chunk.sessionId);
            long parentStartMs = (meta != null && meta.startedAt > 0) ? meta.startedAt : chunk.recordedAt;
            long nowMs = System.currentTimeMillis();
            JSONArray segmentsArr = new JSONArray();

            for (int ti = 0; ti < turns.length(); ti++) {
                JSONObject turn = turns.getJSONObject(ti);
                String text = turn.optString("text", "").trim();
                if (text.isEmpty() || "[SILENCE]".equalsIgnoreCase(text)) continue;

                String speakerLabel = turn.optString("speakerLabel", "Speaker 1").trim();
                if (speakerLabel.isEmpty()) speakerLabel = "Speaker 1";
                String speakerChannel = "me".equalsIgnoreCase(speakerLabel) ? "me" : "mixed";

                double startOff = Math.max(0.0, turn.optDouble("startOffsetSec", chunk.startOffsetSec));
                double endOff = Math.max(startOff, turn.optDouble("endOffsetSec", chunk.endOffsetSec));
                long segRecordedAt = Math.max(1L, parentStartMs + Math.round(startOff * 1000.0));
                String segId = sanitizeDocId("seg-" + chunk.id + "-t" + ti);

                JSONObject seg = new JSONObject();
                seg.put("id", segId);
                seg.put("sessionId", sanitizeDocId(chunk.sessionId));
                seg.put("chunkIndex", Math.max(0, Math.min(99999, chunk.chunkIndex)));
                seg.put("recordedAt", segRecordedAt);
                seg.put("startOffsetSec", startOff);
                seg.put("endOffsetSec", endOff);
                seg.put("speaker", speakerChannel);
                seg.put("speakerLabel", speakerLabel.length() > 80 ? speakerLabel.substring(0, 80) : speakerLabel);
                seg.put("text", text.length() > 20000 ? text.substring(0, 20000) : text);
                seg.put("provider", "gemini");
                seg.put("scriptMode", scriptMode);
                seg.put("createdAt", nowMs);
                if (turn.has("words") && turn.optJSONArray("words") != null && turn.optJSONArray("words").length() > 0) {
                    seg.put("words", turn.getJSONArray("words"));
                }
                segmentsArr.put(seg);
            }

            VoiceLogQueueDb.SessionMetaRow updatedMeta = queueDb.bumpSessionProgress(
                chunk.sessionId,
                segmentsArr.length(),
                (int) Math.max(1, Math.round(chunk.endOffsetSec))
            );

            // Upload directly to Cloud Firestore REST API while screen is off!
            boolean cloudUploaded = false;
            JSONObject fb = cfg.optJSONObject("firebase");
            if (fb != null && !fb.optString("projectId", "").isEmpty() && !fb.optString("uid", "").isEmpty()) {
                cloudUploaded = uploadToFirestoreRest(
                    context,
                    cfg,
                    fb,
                    chunk,
                    audioB64,
                    audioBytes.length,
                    keepMeetingAudio,
                    segmentsArr,
                    updatedMeta
                );
            }

            // Record completed result locally so WebView ingests instantly when open or reopened
            queueDb.recordCompletedResult(chunk, segmentsArr.toString(), keepMeetingAudio, cloudUploaded);

            if (callback != null) {
                callback.onChunkProcessed(chunk.sessionId, chunk.id, cloudUploaded);
            }
            return true;
        } catch (Exception e) {
            String msg = e.getMessage() != null ? e.getMessage() : e.toString();
            queueDb.failChunk(chunk.id, msg.substring(0, Math.min(240, msg.length())));
            return false;
        }
    }

    private static JSONArray transcribeViaInteractions(
        List<String> allKeys,
        String model,
        String audioB64,
        VoiceLogQueueDb.PendingChunkRow chunk,
        JSONArray customVocab
    ) throws Exception {
        List<String> keyOrder = getOrderedKeys(allKeys, model);
        if (keyOrder.isEmpty()) throw new IOException("No Gemini keys available");

        boolean forceMe = "me".equals(chunk.speaker);
        String safeMime = normalizeAudioMime(chunk.mimeType);
        JSONObject modeObj = new JSONObject();
        modeObj.put("type", "verbatim");
        modeObj.put("timestamp_granularities", new JSONArray(Arrays.asList("word")));
        if (!forceMe) {
            modeObj.put("diarization_mode", "speaker");
        }

        JSONObject tc = new JSONObject();
        tc.put("language_codes", new JSONArray(Arrays.asList("en-IN", "hi-IN", "te-IN")));
        tc.put("mode", modeObj);
        if (customVocab != null && customVocab.length() > 0) {
            tc.put("custom_vocabulary", customVocab);
        }

        JSONObject inputAudio = new JSONObject();
        inputAudio.put("type", "audio");
        inputAudio.put("data", audioB64);
        inputAudio.put("mime_type", safeMime);

        JSONObject genConfig = new JSONObject();
        genConfig.put("transcription_config", tc);

        JSONObject body = new JSONObject();
        body.put("model", model);
        body.put("input", new JSONArray().put(inputAudio));
        body.put("generation_config", genConfig);
        String bodyStr = body.toString();

        int consecutive503 = 0;
        Exception lastErr = null;
        for (int i = 0; i < keyOrder.size(); i++) {
            String key = keyOrder.get(i);
            HttpResult res = postJson(GEMINI_INTERACTIONS_URL, bodyStr, "x-goog-api-key", key, 40_000);
            if (res.status >= 200 && res.status < 300) {
                markKeySuccess(key, model);
                return parseInteractionsTurns(
                    new JSONObject(res.body),
                    chunk.startOffsetSec,
                    Math.max(1.0, chunk.endOffsetSec - chunk.startOffsetSec),
                    forceMe
                );
            }
            markKeyFailure(key, model, res.status, 60);
            lastErr = new IOException("Interactions HTTP " + res.status);
            if (res.status == 503) {
                consecutive503++;
                if (consecutive503 >= 2) {
                    for (String k : keyOrder) markKeyFailure(k, model, 503, 35);
                    throw lastErr;
                }
            }
            if (res.status >= 400 && res.status < 500 && res.status != 429 && res.status != 403 && res.status != 401 && res.status != 408) {
                throw lastErr;
            }
        }
        throw lastErr != null ? lastErr : new IOException("All keys failed for " + model);
    }

    private static JSONArray parseInteractionsTurns(
        JSONObject resp,
        double chunkStartOffsetSec,
        double chunkDurSec,
        boolean forceMe
    ) throws Exception {
        JSONArray turns = new JSONArray();
        JSONArray steps = resp.optJSONArray("steps");
        if (steps == null) return turns;

        List<JSONObject> wordAnns = new ArrayList<>();
        StringBuilder fallbackText = new StringBuilder();
        for (int si = 0; si < steps.length(); si++) {
            JSONObject step = steps.optJSONObject(si);
            if (step == null) continue;
            JSONArray content = step.optJSONArray("content");
            if (content == null) continue;
            for (int ci = 0; ci < content.length(); ci++) {
                JSONObject block = content.optJSONObject(ci);
                if (block == null) continue;
                String bt = block.optString("text", "").trim();
                if (!bt.isEmpty()) {
                    if (fallbackText.length() > 0) fallbackText.append(' ');
                    fallbackText.append(bt);
                }
                JSONArray anns = block.optJSONArray("annotations");
                if (anns != null) {
                    for (int ai = 0; ai < anns.length(); ai++) {
                        JSONObject ann = anns.optJSONObject(ai);
                        if (ann == null) continue;
                        String type = ann.optString("type", "");
                        if ((type.isEmpty() || "word_info".equals(type)) && !ann.optString("text", "").trim().isEmpty()) {
                            wordAnns.add(ann);
                        }
                    }
                }
            }
        }

        if (!wordAnns.isEmpty()) {
            Map<String, String> spkMap = new HashMap<>();
            String curLabel = "";
            double curStart = 0;
            double curEnd = 0;
            List<String> curWords = new ArrayList<>();
            JSONArray curTimings = new JSONArray();

            for (JSONObject w : wordAnns) {
                String label;
                if (forceMe) {
                    label = "Me";
                } else {
                    String rawSpk = w.optString("speaker", "spk:0").trim().toLowerCase(Locale.US);
                    label = spkMap.get(rawSpk);
                    if (label == null) {
                        Matcher nm = Pattern.compile("(\\d+)$").matcher(rawSpk);
                        label = nm.find()
                            ? "Speaker " + (Integer.parseInt(nm.group(1)) + 1)
                            : "Speaker " + (spkMap.size() + 1);
                        spkMap.put(rawSpk, label);
                    }
                }
                double ws = parseOffsetSec(w.opt("start_offset"));
                double we = Math.max(ws + 0.05, parseOffsetSec(w.opt("end_offset")));
                boolean longGap = !curWords.isEmpty() && (ws - curEnd) >= 2.2;

                if (!curWords.isEmpty() && (!label.equals(curLabel) || longGap)) {
                    pushBuiltTurn(turns, curLabel, curStart, curEnd, curWords, curTimings, chunkStartOffsetSec, chunkDurSec);
                    curWords.clear();
                    curTimings = new JSONArray();
                }

                if (curWords.isEmpty()) {
                    curLabel = label;
                    curStart = ws;
                    curEnd = we;
                } else {
                    curEnd = Math.max(curEnd, we);
                }
                String tok = w.optString("text", "").trim();
                curWords.add(tok);
                if (curTimings.length() < 350) {
                    JSONObject wt = new JSONObject();
                    wt.put("w", tok);
                    wt.put("s", round2(chunkStartOffsetSec + Math.max(0.0, Math.min(chunkDurSec, ws))));
                    wt.put("e", round2(chunkStartOffsetSec + Math.max(0.05, Math.min(chunkDurSec + 5.0, we))));
                    curTimings.put(wt);
                }
            }
            if (!curWords.isEmpty()) {
                pushBuiltTurn(turns, curLabel, curStart, curEnd, curWords, curTimings, chunkStartOffsetSec, chunkDurSec);
            }
        } else {
            String fb = fallbackText.toString().trim();
            if (!fb.isEmpty() && !"[SILENCE]".equalsIgnoreCase(fb)) {
                JSONObject t = new JSONObject();
                t.put("speakerLabel", forceMe ? "Me" : "Speaker 1");
                t.put("startOffsetSec", round1(chunkStartOffsetSec));
                t.put("endOffsetSec", round1(chunkStartOffsetSec + chunkDurSec));
                t.put("text", fb);
                turns.put(t);
            }
        }
        return turns;
    }

    private static void pushBuiltTurn(
        JSONArray turns,
        String label,
        double start,
        double end,
        List<String> words,
        JSONArray timings,
        double chunkStartOffsetSec,
        double chunkDurSec
    ) throws Exception {
        StringBuilder sb = new StringBuilder();
        for (String w : words) {
            if (w.isEmpty()) continue;
            if (sb.length() == 0) sb.append(w);
            else if (w.matches("^[,.;:!?।॥)\\]}]+$")) sb.append(w);
            else sb.append(' ').append(w);
        }
        String text = sb.toString().trim();
        if (text.isEmpty() || "[SILENCE]".equalsIgnoreCase(text)) return;
        double cs = Math.max(0.0, Math.min(chunkDurSec, start));
        double ce = Math.max(cs + 0.3, Math.min(chunkDurSec + 5.0, end));
        JSONObject t = new JSONObject();
        t.put("speakerLabel", label.isEmpty() ? "Speaker 1" : label);
        t.put("startOffsetSec", round1(chunkStartOffsetSec + cs));
        t.put("endOffsetSec", round1(chunkStartOffsetSec + ce));
        t.put("text", text);
        if (timings.length() > 0) t.put("words", timings);
        turns.put(t);
    }

    private static JSONArray transcribeViaGenerateContent(
        List<String> allKeys,
        String model,
        String audioB64,
        VoiceLogQueueDb.PendingChunkRow chunk,
        String scriptMode,
        JSONArray customVocab
    ) throws Exception {
        List<String> keyOrder = getOrderedKeys(allKeys, model);
        if (keyOrder.isEmpty()) throw new IOException("No Gemini keys available");

        double durSec = Math.max(1.0, chunk.endOffsetSec - chunk.startOffsetSec);
        String scriptRule = "romanized".equals(scriptMode)
            ? "Write ALL Hindi and Telugu speech in natural Romanized Latin script (Hinglish/Tenglish), NEVER Devanagari or Telugu Unicode script."
            : "translate_en".equals(scriptMode)
                ? "Translate all speech clearly into natural English."
                : "Write each language in its native script.";

        boolean forceMe = "me".equals(chunk.speaker);
        String prompt =
            (forceMe
                ? "Transcribe this user microphone audio chunk. Label every turn as speaker \"Me\". "
                : "Transcribe this meeting audio chunk with accurate speaker diarization (Speaker 1, Speaker 2, ...). ") +
            scriptRule + " " +
            "Return ONLY valid JSON: {\"turns\":[{\"start_sec\":number,\"end_sec\":number,\"speaker\":string,\"text\":string}]}. " +
            "If there is only silence/noise, return {\"turns\":[]}.";

        JSONObject inlineData = new JSONObject();
        inlineData.put("mimeType", normalizeAudioMime(chunk.mimeType));
        inlineData.put("data", audioB64);

        JSONArray parts = new JSONArray();
        parts.put(new JSONObject().put("text", prompt));
        parts.put(new JSONObject().put("inlineData", inlineData));

        JSONObject genCfg = new JSONObject();
        genCfg.put("temperature", 0.0);
        genCfg.put("responseMimeType", "application/json");
        if (model.contains("2.5")) {
            genCfg.put("thinkingConfig", new JSONObject().put("thinkingBudget", 0));
        }

        JSONObject body = new JSONObject();
        body.put("contents", new JSONArray().put(new JSONObject().put("role", "user").put("parts", parts)));
        body.put("generationConfig", genCfg);
        String bodyStr = body.toString();

        Exception lastErr = null;
        for (String key : keyOrder) {
            String url = GEMINI_GEN_BASE + URLEncoder.encode(model, "UTF-8") + ":generateContent";
            HttpResult res = postJson(url, bodyStr, "x-goog-api-key", key, 40_000);
            if (res.status >= 200 && res.status < 300) {
                markKeySuccess(key, model);
                String rawText = extractGenerateContentText(res.body);
                if (rawText == null || rawText.isEmpty()) return new JSONArray();
                String clean = rawText.replaceAll("(?s)^```json\\s*", "").replaceAll("(?s)```\\s*$", "").trim();
                JSONObject parsed = new JSONObject(clean);
                JSONArray rawTurns = parsed.optJSONArray("turns");
                JSONArray out = new JSONArray();
                if (rawTurns != null) {
                    for (int i = 0; i < rawTurns.length(); i++) {
                        JSONObject rt = rawTurns.optJSONObject(i);
                        if (rt == null) continue;
                        String txt = rt.optString("text", "").trim();
                        if (txt.isEmpty() || "[SILENCE]".equalsIgnoreCase(txt)) continue;
                        double s = Math.max(0.0, Math.min(durSec, rt.optDouble("start_sec", 0.0)));
                        double e = Math.max(s + 0.3, Math.min(durSec + 2.0, rt.optDouble("end_sec", durSec)));
                        JSONObject t = new JSONObject();
                        t.put("speakerLabel", forceMe ? "Me" : rt.optString("speaker", "Speaker 1"));
                        t.put("startOffsetSec", round1(chunk.startOffsetSec + s));
                        t.put("endOffsetSec", round1(chunk.startOffsetSec + e));
                        t.put("text", txt);
                        out.put(t);
                    }
                }
                return out;
            }
            markKeyFailure(key, model, res.status, 60);
            lastErr = new IOException("GenerateContent HTTP " + res.status);
        }
        throw lastErr != null ? lastErr : new IOException("All keys failed for " + model);
    }

    /**
     * Rewrites every line of a part that is in an Indian script with one request. Lines the model
     * misses are left as they are: the app converts those on the device when it stores them.
     */
    private static void romanizeTurns(List<String> allKeys, String fastModel, JSONArray turns) {
        try {
            List<JSONObject> todo = new ArrayList<>();
            StringBuilder lines = new StringBuilder();
            for (int i = 0; i < turns.length(); i++) {
                JSONObject t = turns.getJSONObject(i);
                String txt = t.optString("text", "");
                if (!containsIndicScript(txt)) continue;
                todo.add(t);
                lines.append(todo.size()).append("| ").append(txt.replaceAll("\\s+", " ")).append('\n');
            }
            if (todo.isEmpty()) return;
            String model = (fastModel != null && !fastModel.isEmpty() && !fastModel.contains("transcribe"))
                ? fastModel : "gemini-3.1-flash-lite";
            List<String> keys = getOrderedKeys(allKeys, model);
            if (keys.isEmpty()) return;
            String prompt =
                "Rewrite Hindi, Telugu and other Indian-language words in Latin letters, spelled the way people type them in chat (Hinglish / Tenglish).\n" +
                "Keep the same words in the same order. Do NOT translate. Keep English words in normal English spelling. Use only standard ASCII letters, digits and punctuation, with no accents.\n" +
                "The input has " + todo.size() + " numbered lines. Output the same lines with the same \"number| text\" format and nothing else.\n\n" + lines;
            JSONObject body = new JSONObject();
            body.put("contents", new JSONArray().put(
                new JSONObject().put("role", "user").put("parts", new JSONArray().put(new JSONObject().put("text", prompt)))
            ));
            body.put("generationConfig", new JSONObject().put("temperature", 0.0).put("maxOutputTokens", 4096));
            String url = GEMINI_GEN_BASE + URLEncoder.encode(model, "UTF-8") + ":generateContent";
            HttpResult res = postJson(url, body.toString(), "x-goog-api-key", keys.get(0), 20_000);
            if (res.status < 200 || res.status >= 300) return;
            String out = extractGenerateContentText(res.body);
            if (out == null) return;
            Matcher m = Pattern.compile("(?m)^\\s*(\\d+)\\s*[|.):]\\s*(.+)$").matcher(out);
            while (m.find()) {
                int idx = Integer.parseInt(m.group(1)) - 1;
                if (idx < 0 || idx >= todo.size()) continue;
                JSONObject t = todo.get(idx);
                String src = t.optString("text", "");
                String rom = m.group(2).trim();
                double ratio = (double) rom.length() / Math.max(1, src.length());
                // Far shorter or longer than the source means it was summarised or padded
                if (containsIndicScript(rom) || (src.length() >= 12 && (ratio < 0.45 || ratio > 3.2))) continue;
                t.put("text", rom);
                JSONArray words = retimeWords(t.optJSONArray("words"), rom);
                if (words != null) t.put("words", words);
                else t.remove("words");
            }
        } catch (Exception ignored) {
            // The app converts anything left over
        }
    }

    /** Carries word timings over to the rewritten line, so tapping a word still plays it. */
    private static JSONArray retimeWords(JSONArray words, String newText) throws Exception {
        if (words == null || words.length() == 0) return null;
        String[] tokens = newText.trim().split("\\s+");
        JSONArray out = new JSONArray();
        double step = (double) words.length() / tokens.length;
        for (int i = 0; i < tokens.length; i++) {
            double s = timeAt(words, i * step, false);
            double e = timeAt(words, (i + 1) * step, true);
            out.put(new JSONObject().put("w", tokens[i]).put("s", round2(s)).put("e", round2(Math.max(s, e))));
        }
        return out;
    }

    private static double timeAt(JSONArray words, double pos, boolean end) throws Exception {
        int i = (int) Math.floor(pos);
        double frac = pos - i;
        if (end && frac < 1e-6) {
            i -= 1;
            frac = 1.0;
        }
        i = Math.max(0, Math.min(words.length() - 1, i));
        JSONObject w = words.getJSONObject(i);
        double s = w.getDouble("s");
        return s + (w.getDouble("e") - s) * Math.min(1.0, frac);
    }

    private static boolean uploadToFirestoreRest(
        Context context,
        JSONObject fullCfg,
        JSONObject fb,
        VoiceLogQueueDb.PendingChunkRow chunk,
        String audioB64,
        int audioSizeBytes,
        boolean keepMeetingAudio,
        JSONArray segmentsArr,
        VoiceLogQueueDb.SessionMetaRow sessionMeta
    ) {
        try {
            String idToken = getFreshFirebaseIdToken(context, fullCfg, fb);
            if (idToken == null || idToken.isEmpty()) return false;
            String projectId = fb.getString("projectId");
            String uid = fb.getString("uid");
            String baseDocUrl = "https://firestore.googleapis.com/v1/projects/" +
                URLEncoder.encode(projectId, "UTF-8") +
                "/databases/(default)/documents/users/" +
                URLEncoder.encode(uid, "UTF-8");

            // 1. Upload every transcribed segment
            for (int i = 0; i < segmentsArr.length(); i++) {
                JSONObject seg = segmentsArr.getJSONObject(i);
                String segId = seg.getString("id");
                JSONObject fields = new JSONObject();
                fields.put("id", fsStr(segId));
                fields.put("sessionId", fsStr(seg.getString("sessionId")));
                fields.put("chunkIndex", fsInt(seg.getInt("chunkIndex")));
                fields.put("recordedAt", fsInt(seg.getLong("recordedAt")));
                fields.put("startOffsetSec", fsDouble(seg.getDouble("startOffsetSec")));
                fields.put("endOffsetSec", fsDouble(seg.getDouble("endOffsetSec")));
                fields.put("speaker", fsStr(seg.getString("speaker")));
                if (seg.has("speakerLabel")) {
                    fields.put("speakerLabel", fsStr(seg.getString("speakerLabel")));
                }
                fields.put("text", fsStr(seg.getString("text")));
                fields.put("provider", fsStr(seg.getString("provider")));
                fields.put("scriptMode", fsStr(seg.getString("scriptMode")));
                fields.put("createdAt", fsInt(seg.getLong("createdAt")));
                if (seg.has("words")) {
                    JSONArray wArr = seg.getJSONArray("words");
                    JSONArray fsWords = new JSONArray();
                    for (int wi = 0; wi < Math.min(400, wArr.length()); wi++) {
                        JSONObject wo = wArr.getJSONObject(wi);
                        JSONObject wf = new JSONObject();
                        wf.put("w", fsStr(wo.optString("w", "")));
                        wf.put("s", fsDouble(wo.optDouble("s", 0.0)));
                        wf.put("e", fsDouble(wo.optDouble("e", 0.0)));
                        fsWords.put(new JSONObject().put("mapValue", new JSONObject().put("fields", wf)));
                    }
                    fields.put("words", new JSONObject().put("arrayValue", new JSONObject().put("values", fsWords)));
                }
                String segUrl = baseDocUrl + "/segments/" + URLEncoder.encode(segId, "UTF-8");
                HttpResult r = patchJson(segUrl, new JSONObject().put("fields", fields).toString(), idToken, 20_000);
                if (r.status < 200 || r.status >= 300) return false;
            }

            // 2. Upload compact .m4a audio chunk directly to Firestore audioChunks (<= 600KB)
            boolean uploadedAudio = false;
            if (keepMeetingAudio && audioSizeBytes > 0 && audioSizeBytes <= 600_000 && audioB64.length() <= 880_000) {
                String cId = sanitizeDocId(chunk.id);
                String safeMime = normalizeAudioMime(chunk.mimeType);
                if (!safeMime.equals("audio/mp4") && !safeMime.equals("audio/wav")) {
                    safeMime = "audio/mp4";
                }
                String ch = ("me".equals(chunk.speaker) || "others".equals(chunk.speaker)) ? chunk.speaker : "mixed";
                JSONObject af = new JSONObject();
                af.put("id", fsStr(cId));
                af.put("sessionId", fsStr(sanitizeDocId(chunk.sessionId)));
                af.put("chunkIndex", fsInt(Math.max(0, Math.min(99999, chunk.chunkIndex))));
                af.put("channel", fsStr(ch));
                af.put("startOffsetSec", fsDouble(Math.max(0.0, chunk.startOffsetSec)));
                af.put("endOffsetSec", fsDouble(Math.max(chunk.startOffsetSec, chunk.endOffsetSec)));
                af.put("mimeType", fsStr(safeMime));
                af.put("audioBase64", fsStr(audioB64));
                af.put("sizeBytes", fsInt(audioSizeBytes));
                af.put("createdAt", fsInt(System.currentTimeMillis()));
                String audioUrl = baseDocUrl + "/audioChunks/" + URLEncoder.encode(cId, "UTF-8");
                HttpResult ar = patchJson(audioUrl, new JSONObject().put("fields", af).toString(), idToken, 25_000);
                uploadedAudio = (ar.status >= 200 && ar.status < 300);
            }

            // 3. Upsert/Patch parent session document cleanly (obeying immutable `id` & `startedAt` rule!)
            if (sessionMeta != null) {
                String sid = sanitizeDocId(sessionMeta.sessionId);
                String sessUrl = baseDocUrl + "/sessions/" + URLEncoder.encode(sid, "UTF-8");
                HttpResult getRes = getWithBearer(sessUrl, idToken, 15_000);
                long nowMs = System.currentTimeMillis();
                boolean stillRecordingThis = VoiceLogRecordingService.isRunning()
                    && sid.equals(VoiceLogRecordingService.getActiveSessionId());
                String finalStatus = stillRecordingThis ? "recording" : "completed";
                long finalEndedAt = stillRecordingThis ? 0L : (sessionMeta.endedAt > 0 ? sessionMeta.endedAt : nowMs);

                if (getRes.status == 404) {
                    JSONObject sf = new JSONObject();
                    sf.put("id", fsStr(sid));
                    sf.put("title", fsStr(sessionMeta.title.length() > 200 ? sessionMeta.title.substring(0, 200) : sessionMeta.title));
                    sf.put("mode", fsStr("lifelog".equals(sessionMeta.mode) ? "lifelog" : "meeting"));
                    sf.put("device", fsStr("android"));
                    sf.put("status", fsStr(finalStatus));
                    sf.put("startedAt", fsInt(Math.max(1L, sessionMeta.startedAt)));
                    sf.put("endedAt", finalEndedAt > 0 ? fsInt(finalEndedAt) : new JSONObject().put("nullValue", JSONObject.NULL));
                    sf.put("durationSec", fsInt(Math.max(1, sessionMeta.durationSec)));
                    sf.put("segmentCount", fsInt(Math.max(0, sessionMeta.segmentCount)));
                    sf.put("tags", fsStringArray(sessionMeta.tagsJson));
                    sf.put("audioStored", new JSONObject().put("booleanValue", uploadedAudio));
                    sf.put("updatedAt", fsInt(nowMs));
                    patchJson(sessUrl, new JSONObject().put("fields", sf).toString(), idToken, 15_000);
                } else if (getRes.status >= 200 && getRes.status < 300) {
                    // Patch ONLY mutable progress fields via updateMask so `id`, `startedAt`, `title`, `summary`, `notes` stay intact!
                    JSONObject existingDoc = new JSONObject(getRes.body);
                    JSONObject ef = existingDoc.optJSONObject("fields");
                    int existingDur = ef != null ? parseFsInt(ef.optJSONObject("durationSec"), 0) : 0;
                    int existingSegs = ef != null ? parseFsInt(ef.optJSONObject("segmentCount"), 0) : 0;

                    JSONObject pf = new JSONObject();
                    pf.put("durationSec", fsInt(Math.max(existingDur, sessionMeta.durationSec)));
                    pf.put("segmentCount", fsInt(Math.max(existingSegs + segmentsArr.length(), sessionMeta.segmentCount)));
                    pf.put("updatedAt", fsInt(nowMs));
                    String mask = "?updateMask.fieldPaths=durationSec&updateMask.fieldPaths=segmentCount&updateMask.fieldPaths=updatedAt";
                    if (uploadedAudio) {
                        pf.put("audioStored", new JSONObject().put("booleanValue", true));
                        mask += "&updateMask.fieldPaths=audioStored";
                    }
                    if (!stillRecordingThis) {
                        pf.put("status", fsStr("completed"));
                        pf.put("endedAt", fsInt(finalEndedAt));
                        mask += "&updateMask.fieldPaths=status&updateMask.fieldPaths=endedAt";
                    }
                    patchJson(sessUrl + mask, new JSONObject().put("fields", pf).toString(), idToken, 15_000);
                }
            }
            // Without its audio this part is not fully in the cloud yet, so let the app upload it again
            return uploadedAudio || !keepMeetingAudio;
        } catch (Exception e) {
            return false;
        }
    }

    private static String getFreshFirebaseIdToken(Context context, JSONObject fullCfg, JSONObject fb) {
        synchronized (tokenRefreshLock) {
            String idToken = fb.optString("idToken", "");
            long fetchedAt = fb.optLong("idTokenFetchedAt", 0L);
            String refreshToken = fb.optString("refreshToken", "");
            String fbApiKey = fb.optString("apiKey", "");
            long ageMs = System.currentTimeMillis() - fetchedAt;

            if (!idToken.isEmpty() && ageMs >= 0 && ageMs < 45 * 60 * 1000L) {
                return idToken;
            }
            if (refreshToken.isEmpty() || fbApiKey.isEmpty()) {
                return idToken;
            }
            try {
                String url = "https://securetoken.googleapis.com/v1/token?key=" + URLEncoder.encode(fbApiKey, "UTF-8");
                String form = "grant_type=refresh_token&refresh_token=" + URLEncoder.encode(refreshToken, "UTF-8");
                HttpResult res = postForm(url, form, 15_000);
                if (res.status >= 200 && res.status < 300) {
                    JSONObject tok = new JSONObject(res.body);
                    String freshId = tok.optString("id_token", "");
                    String freshRef = tok.optString("refresh_token", refreshToken);
                    if (!freshId.isEmpty()) {
                        fb.put("idToken", freshId);
                        fb.put("refreshToken", freshRef);
                        fb.put("idTokenFetchedAt", System.currentTimeMillis());
                        fullCfg.put("firebase", fb);
                        saveConfigJson(context, fullCfg.toString());
                        return freshId;
                    }
                }
            } catch (Exception ignored) {
            }
            return idToken;
        }
    }

    private static JSONObject fsStr(String s) throws Exception {
        return new JSONObject().put("stringValue", s != null ? s : "");
    }

    private static JSONObject fsInt(long v) throws Exception {
        return new JSONObject().put("integerValue", String.valueOf(v));
    }

    private static JSONObject fsDouble(double v) throws Exception {
        return new JSONObject().put("doubleValue", v);
    }

    private static JSONObject fsStringArray(String tagsJson) throws Exception {
        JSONArray vals = new JSONArray();
        try {
            JSONArray parsed = new JSONArray(tagsJson != null ? tagsJson : "[]");
            for (int i = 0; i < Math.min(20, parsed.length()); i++) {
                String t = parsed.optString(i, "").trim();
                if (!t.isEmpty()) vals.put(fsStr(t));
            }
        } catch (Exception ignored) {
        }
        return new JSONObject().put("arrayValue", new JSONObject().put("values", vals));
    }

    private static int parseFsInt(JSONObject obj, int fallback) {
        if (obj == null) return fallback;
        try {
            if (obj.has("integerValue")) return Integer.parseInt(obj.getString("integerValue"));
            if (obj.has("doubleValue")) return (int) Math.round(obj.getDouble("doubleValue"));
        } catch (Exception ignored) {
        }
        return fallback;
    }

    private static String extractGenerateContentText(String respBody) {
        try {
            JSONObject root = new JSONObject(respBody);
            JSONArray cands = root.optJSONArray("candidates");
            if (cands == null || cands.length() == 0) return null;
            JSONObject content = cands.getJSONObject(0).optJSONObject("content");
            if (content == null) return null;
            JSONArray parts = content.optJSONArray("parts");
            if (parts == null) return null;
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < parts.length(); i++) {
                String t = parts.getJSONObject(i).optString("text", "");
                if (!t.isEmpty()) sb.append(t);
            }
            return sb.toString();
        } catch (Exception e) {
            return null;
        }
    }

    private static boolean containsIndicScript(String text) {
        if (text == null) return false;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if ((c >= 0x0900 && c <= 0x0DFF) || (c >= 0x0600 && c <= 0x06FF)) {
                return true;
            }
        }
        return false;
    }

    private static double parseOffsetSec(Object raw) {
        if (raw instanceof Number) return Math.max(0.0, ((Number) raw).doubleValue());
        if (raw instanceof String) {
            try {
                String s = ((String) raw).trim().replaceAll("[sS]$", "");
                return Math.max(0.0, Double.parseDouble(s));
            } catch (Exception ignored) {
            }
        }
        return 0.0;
    }

    private static double round1(double v) { return Math.round(v * 10.0) / 10.0; }
    private static double round2(double v) { return Math.round(v * 100.0) / 100.0; }

    private static String sanitizeDocId(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "doc-" + System.currentTimeMillis();
        String s = raw.trim().replace('/', '-');
        return s.length() > 128 ? s.substring(0, 128) : s;
    }

    private static String normalizeAudioMime(String raw) {
        if (raw == null) return "audio/mp4";
        String base = raw.split(";")[0].trim().toLowerCase(Locale.US);
        if (base.equals("audio/mp4") || base.equals("audio/wav") || base.equals("audio/webm")
            || base.equals("audio/ogg") || base.equals("audio/mpeg")) {
            return base;
        }
        return "audio/mp4";
    }

    private static class HttpResult {
        int status;
        String body;
        HttpResult(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private static HttpResult postJson(String urlStr, String jsonBody, String headerKey, String headerVal, int timeoutMs) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(12_000);
        conn.setReadTimeout(timeoutMs);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        if (headerKey != null && headerVal != null) conn.setRequestProperty(headerKey, headerVal);
        try (OutputStream os = conn.getOutputStream()) {
            os.write(jsonBody.getBytes(StandardCharsets.UTF_8));
        }
        return readHttpResult(conn);
    }

    private static HttpResult patchJson(String urlStr, String jsonBody, String bearerToken, int timeoutMs) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestMethod("PATCH");
        conn.setConnectTimeout(12_000);
        conn.setReadTimeout(timeoutMs);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
        try (OutputStream os = conn.getOutputStream()) {
            os.write(jsonBody.getBytes(StandardCharsets.UTF_8));
        }
        return readHttpResult(conn);
    }

    private static HttpResult getWithBearer(String urlStr, String bearerToken, int timeoutMs) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestMethod("GET");
        conn.setConnectTimeout(10_000);
        conn.setReadTimeout(timeoutMs);
        conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
        return readHttpResult(conn);
    }

    private static HttpResult postForm(String urlStr, String formBody, int timeoutMs) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(10_000);
        conn.setReadTimeout(timeoutMs);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        try (OutputStream os = conn.getOutputStream()) {
            os.write(formBody.getBytes(StandardCharsets.UTF_8));
        }
        return readHttpResult(conn);
    }

    private static HttpResult readHttpResult(HttpURLConnection conn) throws IOException {
        int code = conn.getResponseCode();
        InputStream is = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
        String body = "";
        if (is != null) {
            try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
                body = sb.toString();
            }
        }
        conn.disconnect();
        return new HttpResult(code, body);
    }
}
