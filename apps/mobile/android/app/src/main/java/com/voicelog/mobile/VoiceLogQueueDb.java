package com.voicelog.mobile;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

import org.json.JSONObject;

/**
 * Crash-safe SQLite offline audio chunk queue for Android.
 * Persists 16 kHz mono WAV chunks while offline, recovers in-flight rows after app restart,
 * and auto-deletes raw WAV files immediately once transcribed.
 */
public class VoiceLogQueueDb extends SQLiteOpenHelper {
    private static final String DB_NAME = "fennec_offline_queue.sqlite";
    private static final int DB_VERSION = 3;
    private static VoiceLogQueueDb instance;

    public static class PendingChunkRow {
        public String id;
        public String sessionId;
        public int chunkIndex;
        public String speaker;
        public long recordedAt;
        public double startOffsetSec;
        public double endOffsetSec;
        public int durationSec;
        public String mimeType;
        public String filePath;
        public long sizeBytes;
        public int retryCount;
    }

    public static class SessionMetaRow {
        public String sessionId;
        public String title;
        public String mode;
        public long startedAt;
        public String tagsJson;
        public String status;
        public long endedAt;
        public int durationSec;
        public int segmentCount;
    }
    private final File audioDir;
    private final File journalPcmFile;
    private final File journalMetaFile;

    /**
     * One shared queue per process. Opening it resets parts a killed app left half done, so a second
     * copy would also reset parts another service is working on and transcribe them twice.
     */
    public static synchronized VoiceLogQueueDb get(Context context) {
        if (instance == null) instance = new VoiceLogQueueDb(context);
        return instance;
    }

    private VoiceLogQueueDb(Context context) {
        super(context.getApplicationContext(), DB_NAME, null, DB_VERSION);
        this.audioDir = new File(context.getApplicationContext().getFilesDir(), "pending_audio");
        if (!this.audioDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            this.audioDir.mkdirs();
        }
        this.journalPcmFile = new File(this.audioDir, "active_journal.pcm");
        this.journalMetaFile = new File(this.audioDir, "active_journal.meta");
        // Crash recovery: reset any interrupted in-flight rows
        SQLiteDatabase db = getWritableDatabase();
        db.execSQL("UPDATE pending_chunks SET status = 'pending' WHERE status = 'transcribing'");
    }

    /**
     * Appends newly captured 16 kHz mono PCM samples to a rolling crash-recovery journal file
     * every ~5s so sudden battery death or OS kills lose <5s of speech at worst.
     */
    public synchronized void appendJournalPcm(
        String sessionId,
        int chunkIndex,
        String speaker,
        long recordedAt,
        double startOffsetSec,
        short[] samples,
        int offset,
        int length
    ) {
        if (length <= 0) return;
        try {
            ByteBuffer pcm = ByteBuffer.allocate(length * 2).order(ByteOrder.LITTLE_ENDIAN);
            for (int i = 0; i < length; i++) {
                pcm.putShort(samples[offset + i]);
            }
            try (FileOutputStream fos = new FileOutputStream(journalPcmFile, true)) {
                fos.write(pcm.array());
                fos.flush();
            }
            JSONObject meta = new JSONObject();
            meta.put("sessionId", sessionId);
            meta.put("chunkIndex", chunkIndex);
            meta.put("speaker", speaker);
            meta.put("recordedAt", recordedAt);
            meta.put("startOffsetSec", startOffsetSec);
            try (FileOutputStream mf = new FileOutputStream(journalMetaFile, false)) {
                mf.write(meta.toString().getBytes(StandardCharsets.UTF_8));
                mf.flush();
            }
        } catch (Exception ignored) {
        }
    }

    public synchronized void clearJournal() {
        if (journalPcmFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            journalPcmFile.delete();
        }
        if (journalMetaFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            journalMetaFile.delete();
        }
    }

    /**
     * If the phone powered off or crashed mid-chunk, recovers any buffered speech (>= 0.5s)
     * from `active_journal.pcm` into a valid queued WAV so transcription resumes automatically.
     */
    public synchronized int recoverInterruptedJournal() {
        if (VoiceLogRecordingService.isRunning()) return 0;
        if (!journalPcmFile.exists() || journalPcmFile.length() < 16000) {
            clearJournal();
            return 0;
        }
        try {
            byte[] rawPcm = readAllBytes(journalPcmFile);
            int sampleCount = rawPcm.length / 2;
            if (sampleCount < 8000) {
                clearJournal();
                return 0;
            }
            short[] samples = new short[sampleCount];
            ByteBuffer.wrap(rawPcm).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(samples);

            String sessionId = "recovered-" + System.currentTimeMillis();
            int chunkIndex = 0;
            String speaker = "mixed";
            long recordedAt = journalPcmFile.lastModified();
            double startOffsetSec = 0.0;
            if (journalMetaFile.exists()) {
                try {
                    JSONObject meta = new JSONObject(new String(readAllBytes(journalMetaFile), StandardCharsets.UTF_8));
                    sessionId = meta.optString("sessionId", sessionId);
                    chunkIndex = meta.optInt("chunkIndex", 0);
                    speaker = meta.optString("speaker", "mixed");
                    recordedAt = meta.optLong("recordedAt", recordedAt);
                    startOffsetSec = meta.optDouble("startOffsetSec", 0.0);
                } catch (Exception ignored) {
                }
            }
            double durSec = Math.max(0.5, (double) sampleCount / 16000.0);
            String id = sessionId + "-rec-" + chunkIndex + "-" + System.currentTimeMillis();
            enqueueWav16kMono(
                id,
                sessionId,
                chunkIndex,
                speaker,
                recordedAt,
                startOffsetSec,
                startOffsetSec + durSec,
                samples
            );
            clearJournal();
            return 1;
        } catch (Exception e) {
            clearJournal();
            return 0;
        }
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS pending_chunks (" +
            "id TEXT PRIMARY KEY, " +
            "session_id TEXT NOT NULL, " +
            "chunk_index INTEGER NOT NULL, " +
            "speaker TEXT NOT NULL, " +
            "recorded_at INTEGER NOT NULL, " +
            "start_offset_sec REAL NOT NULL, " +
            "end_offset_sec REAL NOT NULL, " +
            "duration_sec INTEGER NOT NULL, " +
            "mime_type TEXT NOT NULL, " +
            "file_path TEXT NOT NULL, " +
            "size_bytes INTEGER NOT NULL, " +
            "status TEXT NOT NULL DEFAULT 'pending', " +
            "retry_count INTEGER NOT NULL DEFAULT 0, " +
            "last_error TEXT, " +
            "next_attempt_at INTEGER NOT NULL DEFAULT 0)"
        );
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_recorded_at ON pending_chunks (recorded_at ASC)");
        ensureV2Tables(db);
    }

    private static void ensureV2Tables(SQLiteDatabase db) {
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS session_meta (" +
            "session_id TEXT PRIMARY KEY, " +
            "title TEXT NOT NULL, " +
            "mode TEXT NOT NULL DEFAULT 'meeting', " +
            "started_at INTEGER NOT NULL, " +
            "tags_json TEXT NOT NULL DEFAULT '[]', " +
            "status TEXT NOT NULL DEFAULT 'recording', " +
            "ended_at INTEGER NOT NULL DEFAULT 0, " +
            "duration_sec INTEGER NOT NULL DEFAULT 0, " +
            "segment_count INTEGER NOT NULL DEFAULT 0)"
        );
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS completed_results (" +
            "chunk_id TEXT PRIMARY KEY, " +
            "session_id TEXT NOT NULL, " +
            "chunk_index INTEGER NOT NULL, " +
            "channel TEXT NOT NULL, " +
            "start_offset_sec REAL NOT NULL, " +
            "end_offset_sec REAL NOT NULL, " +
            "mime_type TEXT NOT NULL, " +
            "file_path TEXT, " +
            "segments_json TEXT NOT NULL, " +
            "cloud_uploaded INTEGER NOT NULL DEFAULT 0, " +
            "created_at INTEGER NOT NULL)"
        );
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        if (oldVersion < 2) {
            ensureV2Tables(db);
        }
        if (oldVersion < 3) {
            db.execSQL("ALTER TABLE pending_chunks ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0");
        }
    }

    public synchronized void upsertSessionMeta(
        String sessionId,
        String title,
        String mode,
        long startedAt,
        String tagsJson,
        String status,
        long endedAt,
        int durationSec
    ) {
        if (sessionId == null || sessionId.isEmpty()) return;
        SessionMetaRow existing = getSessionMeta(sessionId);
        ContentValues cv = new ContentValues();
        cv.put("session_id", sessionId);
        cv.put("title", (title != null && !title.isEmpty()) ? title : (existing != null ? existing.title : "Meeting"));
        cv.put("mode", (mode != null && !mode.isEmpty()) ? mode : (existing != null ? existing.mode : "meeting"));
        cv.put("started_at", existing != null && existing.startedAt > 0 ? existing.startedAt : (startedAt > 0 ? startedAt : System.currentTimeMillis()));
        cv.put("tags_json", (tagsJson != null && !tagsJson.isEmpty()) ? tagsJson : (existing != null ? existing.tagsJson : "[]"));
        cv.put("status", (status != null && !status.isEmpty()) ? status : (existing != null ? existing.status : "recording"));
        cv.put("ended_at", endedAt > 0 ? endedAt : (existing != null ? existing.endedAt : 0));
        cv.put("duration_sec", Math.max(durationSec, existing != null ? existing.durationSec : 0));
        cv.put("segment_count", existing != null ? existing.segmentCount : 0);
        getWritableDatabase().insertWithOnConflict("session_meta", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
    }

    public synchronized SessionMetaRow getSessionMeta(String sessionId) {
        try (Cursor c = getReadableDatabase().rawQuery(
            "SELECT session_id, title, mode, started_at, tags_json, status, ended_at, duration_sec, segment_count " +
            "FROM session_meta WHERE session_id = ?",
            new String[]{sessionId}
        )) {
            if (c.moveToFirst()) {
                SessionMetaRow row = new SessionMetaRow();
                row.sessionId = c.getString(0);
                row.title = c.getString(1);
                row.mode = c.getString(2);
                row.startedAt = c.getLong(3);
                row.tagsJson = c.getString(4);
                row.status = c.getString(5);
                row.endedAt = c.getLong(6);
                row.durationSec = c.getInt(7);
                row.segmentCount = c.getInt(8);
                return row;
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    public synchronized SessionMetaRow bumpSessionProgress(String sessionId, int addedSegments, int maxEndSec) {
        SessionMetaRow row = getSessionMeta(sessionId);
        if (row == null) {
            long now = System.currentTimeMillis();
            upsertSessionMeta(sessionId, "Meeting", "meeting", now, "[]", "completed", now, maxEndSec);
            row = getSessionMeta(sessionId);
        }
        if (row == null) return null;
        row.segmentCount = Math.max(0, row.segmentCount + Math.max(0, addedSegments));
        row.durationSec = Math.max(row.durationSec, maxEndSec);
        ContentValues cv = new ContentValues();
        cv.put("segment_count", row.segmentCount);
        cv.put("duration_sec", row.durationSec);
        getWritableDatabase().update("session_meta", cv, "session_id = ?", new String[]{sessionId});
        return row;
    }

    public synchronized int countPending() {
        try (Cursor c = getReadableDatabase().rawQuery(
            "SELECT COUNT(*) FROM pending_chunks WHERE status != 'completed'",
            null
        )) {
            if (c.moveToFirst()) return c.getInt(0);
        } catch (Exception ignored) {
        }
        return 0;
    }

    /** Parts that can be tried right now, leaving out those waiting after a failure. */
    public synchronized int countDue() {
        try (Cursor c = getReadableDatabase().rawQuery(
            "SELECT COUNT(*) FROM pending_chunks WHERE status IN ('pending', 'failed') AND next_attempt_at <= ?",
            new String[]{String.valueOf(System.currentTimeMillis())}
        )) {
            if (c.moveToFirst()) return c.getInt(0);
        } catch (Exception ignored) {
        }
        return 0;
    }

    /**
     * Atomically claims the next pending/retryable chunk for a native background worker.
     * Orders newest sessions first and chronological chunks within each session so active/recent
     * meetings finish fastest.
     */
    public synchronized PendingChunkRow claimNextPendingChunk() {
        try (Cursor c = getReadableDatabase().rawQuery(
            "SELECT id, session_id, chunk_index, speaker, recorded_at, start_offset_sec, " +
            "end_offset_sec, duration_sec, mime_type, file_path, size_bytes, retry_count " +
            "FROM pending_chunks " +
            "WHERE status IN ('pending', 'failed') AND next_attempt_at <= ? " +
            "ORDER BY (SELECT MAX(recorded_at) FROM pending_chunks p2 WHERE p2.session_id = pending_chunks.session_id) DESC, " +
            "chunk_index ASC, recorded_at ASC LIMIT 1",
            new String[]{String.valueOf(System.currentTimeMillis())}
        )) {
            if (!c.moveToFirst()) return null;
            PendingChunkRow row = new PendingChunkRow();
            row.id = c.getString(0);
            row.sessionId = c.getString(1);
            row.chunkIndex = c.getInt(2);
            row.speaker = c.getString(3);
            row.recordedAt = c.getLong(4);
            row.startOffsetSec = c.getDouble(5);
            row.endOffsetSec = c.getDouble(6);
            row.durationSec = c.getInt(7);
            row.mimeType = c.getString(8);
            row.filePath = c.getString(9);
            row.sizeBytes = c.getLong(10);
            row.retryCount = c.getInt(11);

            ContentValues cv = new ContentValues();
            cv.put("status", "transcribing");
            getWritableDatabase().update("pending_chunks", cv, "id = ?", new String[]{row.id});
            return row;
        } catch (Exception e) {
            return null;
        }
    }

    public synchronized byte[] readFileBytes(String filePath) throws IOException {
        return readAllBytes(new File(filePath));
    }

    /**
     * Persists the completed transcript segments + optional local audio path for the WebView
     * to ingest seamlessly when open or reopened later (works for BOTH Cloud and Local-only modes!).
     */
    public synchronized void recordCompletedResult(
        PendingChunkRow chunk,
        String segmentsJson,
        boolean keepAudioForWebView,
        boolean cloudUploaded
    ) {
        ContentValues cv = new ContentValues();
        cv.put("chunk_id", chunk.id);
        cv.put("session_id", chunk.sessionId);
        cv.put("chunk_index", chunk.chunkIndex);
        cv.put("channel", chunk.speaker);
        cv.put("start_offset_sec", chunk.startOffsetSec);
        cv.put("end_offset_sec", chunk.endOffsetSec);
        cv.put("mime_type", chunk.mimeType);
        if (keepAudioForWebView && chunk.filePath != null) {
            cv.put("file_path", chunk.filePath);
        } else {
            cv.putNull("file_path");
        }
        cv.put("segments_json", segmentsJson);
        cv.put("cloud_uploaded", cloudUploaded ? 1 : 0);
        cv.put("created_at", System.currentTimeMillis());
        getWritableDatabase().insertWithOnConflict("completed_results", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
        // Remove from pending_chunks; retain file on disk ONLY if keepAudioForWebView is true until WebView drains it
        completeChunk(chunk.id, !keepAudioForWebView);
    }

    /**
     * Returns finished parts without removing them. The app calls {@link #ackCompletedResult} once a
     * part is safely stored, so closing the app halfway never loses a transcript or its audio.
     */
    public synchronized JSArray listCompletedResults(int limit) {
        JSArray out = new JSArray();
        try (Cursor c = getReadableDatabase().rawQuery(
            "SELECT chunk_id, session_id, chunk_index, channel, start_offset_sec, end_offset_sec, " +
            "mime_type, file_path, segments_json, cloud_uploaded, created_at " +
            "FROM completed_results ORDER BY created_at ASC LIMIT ?",
            new String[]{String.valueOf(Math.max(1, limit))}
        )) {
            while (c.moveToNext()) {
                String chunkId = c.getString(0);
                String filePath = c.isNull(7) ? null : c.getString(7);
                JSObject item = new JSObject();
                item.put("chunkId", chunkId);
                item.put("sessionId", c.getString(1));
                item.put("chunkIndex", c.getInt(2));
                item.put("channel", c.getString(3));
                item.put("startOffsetSec", c.getDouble(4));
                item.put("endOffsetSec", c.getDouble(5));
                item.put("mimeType", c.getString(6));
                item.put("segmentsJson", c.getString(8));
                item.put("cloudUploaded", c.getInt(9) == 1);
                item.put("createdAt", c.getLong(10));
                if (filePath != null) {
                    File f = new File(filePath);
                    if (f.exists()) {
                        try {
                            byte[] bytes = readAllBytes(f);
                            item.put("audioBase64", Base64.encodeToString(bytes, Base64.NO_WRAP));
                        } catch (Exception ignored) {
                        }
                    }
                }
                out.put(item);
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    public synchronized void ackCompletedResult(String chunkId) {
        String path = null;
        try (Cursor c = getReadableDatabase().rawQuery(
            "SELECT file_path FROM completed_results WHERE chunk_id = ?",
            new String[]{chunkId}
        )) {
            if (c.moveToFirst() && !c.isNull(0)) path = c.getString(0);
        }
        getWritableDatabase().delete("completed_results", "chunk_id = ?", new String[]{chunkId});
        if (path != null) {
            //noinspection ResultOfMethodCallIgnored
            new File(path).delete();
        }
    }

    public synchronized void enqueueWav16kMono(
        String id,
        String sessionId,
        int chunkIndex,
        String speaker,
        long recordedAt,
        double startOffsetSec,
        double endOffsetSec,
        short[] pcm16k
    ) throws IOException {
        File outFile = new File(audioDir, id + ".m4a");
        String mimeType = "audio/mp4";
        boolean encodedM4a = encodeM4a24kMono(outFile, pcm16k);
        if (!encodedM4a || !outFile.exists() || outFile.length() < 256) {
            if (outFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                outFile.delete();
            }
            outFile = new File(audioDir, id + ".wav");
            mimeType = "audio/wav";
            writeWav16kMono(outFile, pcm16k);
        }

        long sizeBytes = outFile.length();
        int durationSec = Math.max(1, (int) Math.round(endOffsetSec - startOffsetSec));

        ContentValues cv = new ContentValues();
        cv.put("id", id);
        cv.put("session_id", sessionId);
        cv.put("chunk_index", chunkIndex);
        cv.put("speaker", speaker);
        cv.put("recorded_at", recordedAt);
        cv.put("start_offset_sec", startOffsetSec);
        cv.put("end_offset_sec", endOffsetSec);
        cv.put("duration_sec", durationSec);
        cv.put("mime_type", mimeType);
        cv.put("file_path", outFile.getAbsolutePath());
        cv.put("size_bytes", sizeBytes);
        cv.put("status", "pending");
        cv.put("retry_count", 0);
        cv.putNull("last_error");

        getWritableDatabase().insertWithOnConflict("pending_chunks", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
    }

    /**
     * Hardware-accelerated 16 kHz mono 24 kbps AAC-LC (.m4a) encoder using Android MediaCodec + MediaMuxer.
     * Compresses a 28s speech chunk from ~896 KB WAV down to ~84 KB M4A (10x faster mobile upload
     * and native cross-device playback on macOS, Windows, Android, and Web).
     */
    private static boolean encodeM4a24kMono(File outFile, short[] samples) {
        if (samples == null || samples.length < 1600) return false;
        MediaCodec codec = null;
        MediaMuxer muxer = null;
        boolean muxerStarted = false;
        try {
            MediaFormat format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, 16000, 1);
            format.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
            format.setInteger(MediaFormat.KEY_BIT_RATE, 24000);
            format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384);

            codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            codec.start();

            muxer = new MediaMuxer(outFile.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
            int trackIndex = -1;
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();

            int sampleOffset = 0;
            boolean inputDone = false;
            boolean outputDone = false;
            int safetyLoops = 0;
            final int maxLoops = (samples.length / 512) + 800;

            while (!outputDone && safetyLoops++ < maxLoops) {
                if (!inputDone) {
                    int inIdx = codec.dequeueInputBuffer(5000);
                    if (inIdx >= 0) {
                        ByteBuffer inBuf = codec.getInputBuffer(inIdx);
                        if (inBuf != null) {
                            inBuf.clear();
                            inBuf.order(ByteOrder.LITTLE_ENDIAN);
                            int remaining = samples.length - sampleOffset;
                            if (remaining <= 0) {
                                long ptsUs = (sampleOffset * 1_000_000L) / 16000L;
                                codec.queueInputBuffer(inIdx, 0, 0, ptsUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                inputDone = true;
                            } else {
                                int maxSamples = Math.min(remaining, inBuf.capacity() / 2);
                                long ptsUs = (sampleOffset * 1_000_000L) / 16000L;
                                for (int i = 0; i < maxSamples; i++) {
                                    inBuf.putShort(samples[sampleOffset + i]);
                                }
                                sampleOffset += maxSamples;
                                int flags = (sampleOffset >= samples.length) ? MediaCodec.BUFFER_FLAG_END_OF_STREAM : 0;
                                codec.queueInputBuffer(inIdx, 0, maxSamples * 2, ptsUs, flags);
                                if (flags != 0) inputDone = true;
                            }
                        }
                    }
                }

                int outIdx = codec.dequeueOutputBuffer(info, 5000);
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    if (!muxerStarted) {
                        trackIndex = muxer.addTrack(codec.getOutputFormat());
                        muxer.start();
                        muxerStarted = true;
                    }
                } else if (outIdx >= 0) {
                    ByteBuffer outBuf = codec.getOutputBuffer(outIdx);
                    if (outBuf != null && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0 && info.size > 0 && muxerStarted) {
                        outBuf.position(info.offset);
                        outBuf.limit(info.offset + info.size);
                        muxer.writeSampleData(trackIndex, outBuf, info);
                    }
                    codec.releaseOutputBuffer(outIdx, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                        outputDone = true;
                    }
                }
            }
            return muxerStarted && outputDone;
        } catch (Exception e) {
            return false;
        } finally {
            try {
                if (codec != null) {
                    codec.stop();
                    codec.release();
                }
            } catch (Exception ignored) {
            }
            try {
                if (muxer != null) {
                    if (muxerStarted) muxer.stop();
                    muxer.release();
                }
            } catch (Exception ignored) {
            }
        }
    }

    public synchronized JSArray listPending() {
        JSArray arr = new JSArray();
        try (Cursor c = getReadableDatabase().rawQuery(
            "SELECT id, session_id, chunk_index, speaker, recorded_at, start_offset_sec, " +
            "end_offset_sec, duration_sec, mime_type, size_bytes, status, retry_count, last_error " +
            "FROM pending_chunks WHERE status != 'completed' ORDER BY recorded_at ASC",
            null
        )) {
            while (c.moveToNext()) {
                JSObject obj = new JSObject();
                obj.put("id", c.getString(0));
                obj.put("sessionId", c.getString(1));
                obj.put("chunkIndex", c.getInt(2));
                obj.put("speaker", c.getString(3));
                obj.put("recordedAt", c.getLong(4));
                obj.put("startOffsetSec", c.getDouble(5));
                obj.put("endOffsetSec", c.getDouble(6));
                obj.put("durationSec", c.getInt(7));
                obj.put("mimeType", c.getString(8));
                obj.put("sizeBytes", c.getLong(9));
                obj.put("status", c.getString(10));
                obj.put("retryCount", c.getInt(11));
                if (!c.isNull(12)) {
                    obj.put("lastError", c.getString(12));
                }
                arr.put(obj);
            }
        }
        return arr;
    }

    public synchronized String readChunkBase64(String chunkId) throws IOException {
        String path = null;
        try (Cursor c = getReadableDatabase().rawQuery(
            "SELECT file_path FROM pending_chunks WHERE id = ?",
            new String[]{chunkId}
        )) {
            if (c.moveToFirst()) {
                path = c.getString(0);
            }
        }
        if (path == null) {
            throw new IOException("Chunk not found: " + chunkId);
        }

        ContentValues cv = new ContentValues();
        cv.put("status", "transcribing");
        getWritableDatabase().update("pending_chunks", cv, "id = ?", new String[]{chunkId});

        File f = new File(path);
        byte[] data = readAllBytes(f);
        return Base64.encodeToString(data, Base64.NO_WRAP);
    }

    public synchronized void completeChunk(String chunkId, boolean deleteAudio) {
        String path = null;
        try (Cursor c = getReadableDatabase().rawQuery(
            "SELECT file_path FROM pending_chunks WHERE id = ?",
            new String[]{chunkId}
        )) {
            if (c.moveToFirst()) {
                path = c.getString(0);
            }
        }
        if (deleteAudio && path != null) {
            File f = new File(path);
            if (f.exists()) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
        getWritableDatabase().delete("pending_chunks", "id = ?", new String[]{chunkId});
    }

    /** Waits longer after each failure (10 s up to 15 min) but never gives up on recorded audio. */
    public synchronized void failChunk(String chunkId, String error) {
        int retries = 0;
        try (Cursor c = getReadableDatabase().rawQuery(
            "SELECT retry_count FROM pending_chunks WHERE id = ?",
            new String[]{chunkId}
        )) {
            if (c.moveToFirst()) retries = c.getInt(0);
        }
        long waitMs = Math.min(15 * 60_000L, 10_000L << Math.min(retries, 7));
        getWritableDatabase().execSQL(
            "UPDATE pending_chunks SET status = 'failed', retry_count = retry_count + 1, last_error = ?, " +
            "next_attempt_at = ? WHERE id = ?",
            new Object[]{error, System.currentTimeMillis() + waitMs, chunkId}
        );
    }

    /** Tries everything again now, for the Retry button and when the internet comes back. */
    public synchronized void retryAllNow() {
        getWritableDatabase().execSQL("UPDATE pending_chunks SET next_attempt_at = 0 WHERE status = 'failed'");
    }

    private static byte[] readAllBytes(File file) throws IOException {
        try (FileInputStream fis = new FileInputStream(file);
             ByteArrayOutputStream bos = new ByteArrayOutputStream((int) file.length())) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = fis.read(buf)) != -1) {
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        }
    }

    private static void writeWav16kMono(File outFile, short[] samples) throws IOException {
        int dataSize = samples.length * 2;
        int sampleRate = 16000;
        int byteRate = sampleRate * 2;

        ByteBuffer header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
        header.put(new byte[]{'R', 'I', 'F', 'F'});
        header.putInt(36 + dataSize);
        header.put(new byte[]{'W', 'A', 'V', 'E'});
        header.put(new byte[]{'f', 'm', 't', ' '});
        header.putInt(16);
        header.putShort((short) 1); // PCM
        header.putShort((short) 1); // mono
        header.putInt(sampleRate);
        header.putInt(byteRate);
        header.putShort((short) 2); // block align
        header.putShort((short) 16); // bits per sample
        header.put(new byte[]{'d', 'a', 't', 'a'});
        header.putInt(dataSize);

        ByteBuffer pcmBuf = ByteBuffer.allocate(dataSize).order(ByteOrder.LITTLE_ENDIAN);
        for (short s : samples) {
            pcmBuf.putShort(s);
        }

        try (FileOutputStream fos = new FileOutputStream(outFile)) {
            fos.write(header.array());
            fos.write(pcmBuf.array());
        }
    }
}
