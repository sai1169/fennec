use base64::Engine;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueuedChunkMeta {
    pub id: String,
    pub session_id: String,
    pub chunk_index: u32,
    pub speaker: String,
    pub recorded_at: i64,
    pub start_offset_sec: f64,
    pub end_offset_sec: f64,
    pub duration_sec: u32,
    pub mime_type: String,
    pub size_bytes: u64,
    pub status: String,
    pub retry_count: u32,
    pub last_error: Option<String>,
}

pub struct ChunkQueueDb {
    conn: Mutex<Connection>,
    audio_dir: PathBuf,
    base_dir: PathBuf,
}

impl ChunkQueueDb {
    pub fn open(base_dir: &Path) -> Result<Self, String> {
        let audio_dir = base_dir.join("pending_audio");
        fs::create_dir_all(&audio_dir)
            .map_err(|e| format!("Failed to create pending_audio dir: {e}"))?;

        let db_path = base_dir.join("voicelog_queue.sqlite");
        let conn = Connection::open(&db_path)
            .map_err(|e| format!("Failed to open SQLite queue DB: {e}"))?;

        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            CREATE TABLE IF NOT EXISTS pending_chunks (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                chunk_index INTEGER NOT NULL,
                speaker TEXT NOT NULL,
                recorded_at INTEGER NOT NULL,
                start_offset_sec REAL NOT NULL,
                end_offset_sec REAL NOT NULL,
                duration_sec INTEGER NOT NULL,
                mime_type TEXT NOT NULL,
                file_path TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                retry_count INTEGER NOT NULL DEFAULT 0,
                last_error TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_pending_chunks_recorded_at
                ON pending_chunks (recorded_at ASC);
            -- Crash recovery: reset any in-flight chunks from a prior killed run
            UPDATE pending_chunks SET status = 'pending' WHERE status = 'transcribing';
            ",
        )
        .map_err(|e| format!("Failed to initialize SQLite schema: {e}"))?;

        Ok(Self {
            conn: Mutex::new(conn),
            audio_dir,
            base_dir: base_dir.to_path_buf(),
        })
    }

    pub fn enqueue_wav_chunk(
        &self,
        id: &str,
        session_id: &str,
        chunk_index: u32,
        speaker: &str,
        recorded_at: i64,
        start_offset_sec: f64,
        end_offset_sec: f64,
        samples_16k: &[f32],
    ) -> Result<QueuedChunkMeta, String> {
        let wav_path = self.audio_dir.join(format!("{id}.wav"));
        write_wav_16k_mono(&wav_path, samples_16k)?;

        // On macOS, transcode speech chunks to 24 kbps AAC (.m4a) using native `afconvert`.
        // Cuts upload payloads & local disk storage by ~10× (1.92 MB WAV -> ~180 KB M4A per minute)
        // for dramatically faster, more reliable live transcription over multi-hour meetings.
        let (file_path, mime_type) = compress_wav(&wav_path, &wav_path.with_extension("m4a"), "24000");

        let size_bytes = fs::metadata(&file_path)
            .map(|m| m.len())
            .unwrap_or(0);
        let duration_sec = ((end_offset_sec - start_offset_sec).round().max(1.0)) as u32;

        let conn = self.conn.lock().map_err(|_| "Queue mutex poisoned".to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO pending_chunks
             (id, session_id, chunk_index, speaker, recorded_at, start_offset_sec, end_offset_sec,
              duration_sec, mime_type, file_path, size_bytes, status, retry_count, last_error)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending', 0, NULL)",
            params![
                id,
                session_id,
                chunk_index,
                speaker,
                recorded_at,
                start_offset_sec,
                end_offset_sec,
                duration_sec,
                mime_type,
                file_path.to_string_lossy().to_string(),
                size_bytes as i64,
            ],
        )
        .map_err(|e| format!("Failed to insert chunk into SQLite: {e}"))?;

        Ok(QueuedChunkMeta {
            id: id.to_string(),
            session_id: session_id.to_string(),
            chunk_index,
            speaker: speaker.to_string(),
            recorded_at,
            start_offset_sec,
            end_offset_sec,
            duration_sec,
            mime_type: mime_type.to_string(),
            size_bytes,
            status: "pending".to_string(),
            retry_count: 0,
            last_error: None,
        })
    }

    pub fn list_pending(&self) -> Result<Vec<QueuedChunkMeta>, String> {
        let conn = self.conn.lock().map_err(|_| "Queue mutex poisoned".to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, session_id, chunk_index, speaker, recorded_at, start_offset_sec,
                        end_offset_sec, duration_sec, mime_type, size_bytes, status,
                        retry_count, last_error
                 FROM pending_chunks
                 WHERE status != 'completed'
                 ORDER BY recorded_at ASC",
            )
            .map_err(|e| format!("Query prepare failed: {e}"))?;

        let rows = stmt
            .query_map([], |row| {
                Ok(QueuedChunkMeta {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    chunk_index: row.get(2)?,
                    speaker: row.get(3)?,
                    recorded_at: row.get(4)?,
                    start_offset_sec: row.get(5)?,
                    end_offset_sec: row.get(6)?,
                    duration_sec: row.get(7)?,
                    mime_type: row.get(8)?,
                    size_bytes: row.get::<_, i64>(9)? as u64,
                    status: row.get(10)?,
                    retry_count: row.get(11)?,
                    last_error: row.get(12)?,
                })
            })
            .map_err(|e| format!("Query map failed: {e}"))?;

        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| format!("Row read failed: {e}"))?);
        }
        Ok(out)
    }

    pub fn read_chunk_audio_base64(&self, chunk_id: &str) -> Result<String, String> {
        let file_path = {
            let conn = self.conn.lock().map_err(|_| "Queue mutex poisoned".to_string())?;
            let path: String = conn
                .query_row(
                    "SELECT file_path FROM pending_chunks WHERE id = ?1",
                    params![chunk_id],
                    |row| row.get(0),
                )
                .map_err(|e| format!("Chunk {chunk_id} not found: {e}"))?;
            let _ = conn.execute(
                "UPDATE pending_chunks SET status = 'transcribing' WHERE id = ?1",
                params![chunk_id],
            );
            path
        };

        let bytes = fs::read(&file_path)
            .map_err(|e| format!("Failed to read audio file {file_path}: {e}"))?;
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    }

    /// Marks chunk complete and immediately deletes the raw audio file from disk when `delete_audio` is true.
    pub fn complete_chunk(&self, chunk_id: &str, delete_audio: bool) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "Queue mutex poisoned".to_string())?;
        let file_path: Option<String> = conn
            .query_row(
                "SELECT file_path FROM pending_chunks WHERE id = ?1",
                params![chunk_id],
                |row| row.get(0),
            )
            .ok();

        if delete_audio {
            if let Some(path) = file_path {
                let _ = fs::remove_file(&path);
            }
        }

        conn.execute("DELETE FROM pending_chunks WHERE id = ?1", params![chunk_id])
            .map_err(|e| format!("Failed to delete completed chunk row: {e}"))?;
        Ok(())
    }

    /// Marks a chunk complete and moves its compact audio into the meeting's permanent folder.
    /// If the move fails the row stays queued, so the only copy is never dropped.
    pub fn complete_chunk_keeping_audio(&self, chunk_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "Queue mutex poisoned".to_string())?;
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT file_path, session_id FROM pending_chunks WHERE id = ?1",
                params![chunk_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok();
        if let Some((path, session_id)) = row {
            let src = Path::new(&path);
            if src.exists() {
                crate::meeting_files::keep_chunk_file(&self.base_dir, &session_id, src)?;
            }
        }
        conn.execute("DELETE FROM pending_chunks WHERE id = ?1", params![chunk_id])
            .map_err(|e| format!("Failed to delete completed chunk row: {e}"))?;
        Ok(())
    }

    pub fn fail_chunk(&self, chunk_id: &str, err: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "Queue mutex poisoned".to_string())?;
        conn.execute(
            "UPDATE pending_chunks
             SET status = 'failed', retry_count = retry_count + 1, last_error = ?2
             WHERE id = ?1",
            params![chunk_id, err],
        )
        .map_err(|e| format!("Failed to mark chunk failed: {e}"))?;
        Ok(())
    }
}

#[cfg(target_os = "macos")]
pub fn compress_wav(wav_path: &Path, m4a_path: &Path, bitrate: &str) -> (PathBuf, &'static str) {
    let status = std::process::Command::new("/usr/bin/afconvert")
        .args(["-f", "m4af", "-d", "aac", "-b", bitrate])
        .arg(wav_path)
        .arg(m4a_path)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();

    if let Ok(st) = status {
        if st.success() {
            if let Ok(meta) = fs::metadata(m4a_path) {
                if meta.len() > 256 {
                    let _ = fs::remove_file(wav_path);
                    return (m4a_path.to_path_buf(), "audio/mp4");
                }
            }
        }
    }
    let _ = fs::remove_file(m4a_path);
    (wav_path.to_path_buf(), "audio/wav")
}

#[cfg(not(target_os = "macos"))]
pub fn compress_wav(wav_path: &Path, _m4a_path: &Path, _bitrate: &str) -> (PathBuf, &'static str) {
    (wav_path.to_path_buf(), "audio/wav")
}

/// Like `compress_wav`, for audio in memory. `None` if this computer cannot compress it.
pub fn compress_wav_bytes(work_dir: &Path, wav: &[u8]) -> Option<Vec<u8>> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    fs::create_dir_all(work_dir).ok()?;
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let src = work_dir.join(format!("pack-{}-{n}.wav", std::process::id()));
    fs::write(&src, wav).ok()?;
    let (out, mime) = compress_wav(&src, &src.with_extension("m4a"), "32000");
    let packed = if mime == "audio/mp4" { fs::read(&out).ok() } else { None };
    let _ = fs::remove_file(&out);
    packed
}

pub fn write_wav_16k_mono(path: &Path, samples: &[f32]) -> Result<(), String> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = hound::WavWriter::create(path, spec)
        .map_err(|e| format!("Failed to create WAV file: {e}"))?;
    for &sample in samples {
        let clamped = sample.clamp(-1.0, 1.0);
        let pcm = (clamped * i16::MAX as f32) as i16;
        writer
            .write_sample(pcm)
            .map_err(|e| format!("Failed writing WAV sample: {e}"))?;
    }
    writer
        .finalize()
        .map_err(|e| format!("Failed finalizing WAV file: {e}"))?;
    Ok(())
}

pub fn encode_wav_16k_mono_bytes(samples: &[f32]) -> Result<Vec<u8>, String> {
    let mut cursor = std::io::Cursor::new(Vec::new());
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    {
        let mut writer = hound::WavWriter::new(&mut cursor, spec)
            .map_err(|e| format!("Failed to init WAV buffer: {e}"))?;
        for &sample in samples {
            let pcm = (sample.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
            writer
                .write_sample(pcm)
                .map_err(|e| format!("Failed writing WAV sample: {e}"))?;
        }
        writer
            .finalize()
            .map_err(|e| format!("Failed finalizing WAV buffer: {e}"))?;
    }
    Ok(cursor.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(target_os = "macos")]
    fn compresses_audio_in_memory_and_leaves_no_files_behind() {
        let dir = std::env::temp_dir().join(format!("fennec-pack-{}", std::process::id()));
        let tone: Vec<f32> = (0..16_000 * 12).map(|i| (i as f32 * 0.08).sin() * 0.3).collect();
        let wav = encode_wav_16k_mono_bytes(&tone).unwrap();
        let packed = compress_wav_bytes(&dir, &wav).expect("compressed");
        assert!(packed.len() * 5 < wav.len(), "{} vs {}", packed.len(), wav.len());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn offline_queue_persists_retains_on_fail_and_deletes_audio_on_complete() {
        let tmp = std::env::temp_dir().join(format!("voicelog_qtest_{}", uuid::Uuid::new_v4()));
        let db = ChunkQueueDb::open(&tmp).expect("open db");

        let samples: Vec<f32> = (0..16_000).map(|i| (i as f32 * 0.05).sin() * 0.3).collect();
        let meta = db
            .enqueue_wav_chunk("c1", "s1", 0, "me", 1_700_000_000_000, 0.0, 1.0, &samples)
            .expect("enqueue");

        let ext = if meta.mime_type == "audio/mp4" { "m4a" } else { "wav" };
        let audio_path = tmp.join(format!("pending_audio/c1.{ext}"));
        assert!(audio_path.exists());
        assert_eq!(meta.speaker, "me");
        #[cfg(target_os = "macos")]
        {
            assert_eq!(meta.mime_type, "audio/mp4");
            // 1s 16kHz PCM16 WAV is ~32 KB; 24 kbps AAC M4A should be < 10 KB
            assert!(
                meta.size_bytes < 12_000,
                "expected compact M4A < 12 KB, got {} bytes",
                meta.size_bytes
            );
        }

        // Reading audio returns non-empty base64
        let b64 = db.read_chunk_audio_base64("c1").expect("read base64");
        assert!(b64.len() > 100);

        // Fail keeps audio file intact on disk for offline retry
        db.fail_chunk("c1", "offline").expect("fail");
        assert!(audio_path.exists());
        let pending = db.list_pending().expect("list");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].retry_count, 1);

        // Complete with delete_audio=true removes audio file and queue row
        db.complete_chunk("c1", true).expect("complete");
        assert!(!audio_path.exists(), "raw audio file must be auto-deleted after transcription");
        assert!(db.list_pending().expect("list empty").is_empty());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn completing_a_chunk_can_keep_its_audio_as_a_real_file() {
        let tmp = std::env::temp_dir().join(format!("voicelog_keep_{}", uuid::Uuid::new_v4()));
        let db = ChunkQueueDb::open(&tmp).expect("open db");
        let samples: Vec<f32> = (0..16_000).map(|i| (i as f32 * 0.05).sin() * 0.3).collect();
        db.enqueue_wav_chunk("c1", "s1", 0, "me", 1_700_000_000_000, 0.0, 1.0, &samples)
            .expect("enqueue");
        db.complete_chunk_keeping_audio("c1").expect("complete");
        assert!(db.list_pending().expect("list").is_empty());
        assert_eq!(fs::read_dir(tmp.join("meeting_audio/s1")).expect("dir").count(), 1);
        assert_eq!(fs::read_dir(tmp.join("pending_audio")).expect("dir").count(), 0);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn crash_recovery_and_50_chunk_offline_drain_leaves_zero_orphaned_wavs() {
        let tmp = std::env::temp_dir().join(format!("voicelog_stress_{}", uuid::Uuid::new_v4()));
        let samples: Vec<f32> = (0..8_000).map(|i| (i as f32 * 0.07).sin() * 0.25).collect();

        {
            let db = ChunkQueueDb::open(&tmp).expect("open 1");
            for i in 0..50u32 {
                let spk = if i % 2 == 0 { "me" } else { "others" };
                db.enqueue_wav_chunk(
                    &format!("bulk-{i}"),
                    "sess-stress",
                    i,
                    spk,
                    1_700_000_000_000 + (i as i64 * 1000),
                    i as f64,
                    (i + 1) as f64,
                    &samples,
                )
                .expect("enqueue bulk");
            }
            // Simulate 5 chunks actively in-flight ('transcribing') when laptop crashes/reboots
            for i in 0..5u32 {
                let _ = db.read_chunk_audio_base64(&format!("bulk-{i}")).expect("read");
            }
        } // drop db without finishing -> simulates process kill!

        // Reopen DB: crash recovery must reset 'transcribing' -> 'pending'
        let db = ChunkQueueDb::open(&tmp).expect("reopen after crash");
        let recovered = db.list_pending().expect("list recovered");
        assert_eq!(recovered.len(), 50);
        assert!(recovered.iter().take(5).all(|c| c.status == "pending"));

        // Fail 3 chunks (offline error) and complete 47 chunks with auto-delete
        for i in 0..3u32 {
            db.fail_chunk(&format!("bulk-{i}"), "simulated offline timeout")
                .expect("fail");
        }
        for i in 3..50u32 {
            db.complete_chunk(&format!("bulk-{i}"), true)
                .expect("complete");
        }

        let remaining_wavs = fs::read_dir(tmp.join("pending_audio"))
            .expect("read_dir")
            .count();
        assert_eq!(remaining_wavs, 3, "exactly 3 failed chunks must retain their WAV files");
        assert_eq!(db.list_pending().expect("pending 3").len(), 3);

        // Now complete final 3 once back online
        for i in 0..3u32 {
            db.complete_chunk(&format!("bulk-{i}"), true)
                .expect("complete final");
        }
        let final_wavs = fs::read_dir(tmp.join("pending_audio"))
            .expect("read_dir final")
            .count();
        assert_eq!(final_wavs, 0, "zero orphaned WAV files should remain after full drain");

        let _ = fs::remove_dir_all(&tmp);
    }
}
