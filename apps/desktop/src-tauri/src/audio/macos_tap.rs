#![cfg(target_os = "macos")]

use std::io::Read;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

use crate::audio::vad_chunker::{compute_rms, VadChunker};
use crate::audio::LivePcmEmitter;
use crate::queue::{ChunkQueueDb, QueuedChunkMeta};

// The build folder path contains the developer's username, so it must stay out of released apps
#[cfg(debug_assertions)]
const DEV_HELPER_PATH: &str = env!("VOICELOG_SYSAUDIO_HELPER");
#[cfg(not(debug_assertions))]
const DEV_HELPER_PATH: &str = "voicelog-sysaudio-tap";

/// Resolves the compiled Swift Core Audio tap helper cleanly for BOTH
/// standalone `.app` bundles (`VoiceLog.app/Contents/MacOS/voicelog-sysaudio-tap`)
/// and local `tauri dev` runs (`OUT_DIR/voicelog-sysaudio-tap`).
fn resolve_helper_binary() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join("voicelog-sysaudio-tap");
            if sibling.exists() {
                return sibling;
            }
            // Also check Contents/Resources inside macOS .app bundle
            if let Some(contents) = dir.parent() {
                let res_bin = contents.join("Resources/voicelog-sysaudio-tap");
                if res_bin.exists() {
                    return res_bin;
                }
            }
        }
    }
    PathBuf::from(DEV_HELPER_PATH)
}

pub struct MacSystemAudioTapHandle {
    stop_flag: Arc<AtomicBool>,
    child: Arc<std::sync::Mutex<Option<Child>>>,
    thread: Option<JoinHandle<()>>,
}

impl MacSystemAudioTapHandle {
    #[allow(clippy::too_many_arguments)]
    pub fn start<F>(
        session_id: String,
        session_start_ms: i64,
        chunk_duration_sec: u32,
        initial_offset_sec: f64,
        initial_chunk_index: u32,
        queue: Arc<ChunkQueueDb>,
        others_level_bits: Arc<AtomicU32>,
        live_emitter: Option<Arc<Mutex<LivePcmEmitter>>>,
        on_chunk_enqueued: F,
    ) -> Result<Self, String>
    where
        F: Fn(QueuedChunkMeta) + Send + Sync + 'static,
    {
        let helper_path = resolve_helper_binary();
        let parent_pid = std::process::id().to_string();
        let mut child = Command::new(&helper_path)
            .args(["--exclude-pid", &parent_pid])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                format!(
                    "Failed to start macOS SystemAudioTap helper ({}): {e}",
                    helper_path.display()
                )
            })?;

        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| "SystemAudioTap stdout missing".to_string())?;

        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);
        let child_arc = Arc::new(std::sync::Mutex::new(Some(child)));

        let on_chunk_arc = Arc::new(on_chunk_enqueued);

        let thread = thread::spawn(move || {
            let mut vad = VadChunker::new(chunk_duration_sec);
            let mut chunk_index: u32 = initial_chunk_index;
            let mut raw_buf = [0u8; 4096]; // 1024 f32 samples (~64ms at 16 kHz)
            let mut leftover: Vec<u8> = Vec::with_capacity(8);

            while !stop_clone.load(Ordering::Relaxed) {
                match stdout.read(&mut raw_buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        leftover.extend_from_slice(&raw_buf[..n]);
                        let usable = (leftover.len() / 4) * 4;
                        if usable == 0 {
                            continue;
                        }
                        let mut samples = Vec::with_capacity(usable / 4);
                        for chunk in leftover[..usable].chunks_exact(4) {
                            samples.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
                        }
                        leftover.drain(..usable);

                        let level = (compute_rms(&samples) * 7.5).min(1.0);
                        others_level_bits.store(level.to_bits(), Ordering::Relaxed);

                        if let Some(ref emitter) = live_emitter {
                            if let Ok(mut em) = emitter.lock() {
                                em.push_f32(&samples);
                            }
                            if super::live_replaces_recording() {
                                continue;
                            }
                        }

                        for emitted in vad.push_samples(&samples) {
                            let idx = chunk_index;
                            chunk_index += 1;
                            let now_ms = chrono::Utc::now().timestamp_millis();
                            let dur_sec = (emitted.end_offset_sec - emitted.start_offset_sec).max(0.5);
                            // Lock chunk timeline strictly to real wall-clock elapsed time + resumed offset
                            let elapsed_end = ((now_ms - session_start_ms) as f64 / 1000.0).max(dur_sec);
                            let wall_end_sec = initial_offset_sec + elapsed_end;
                            let wall_start_sec = (wall_end_sec - dur_sec).max(initial_offset_sec);
                            let recorded_at = now_ms - (dur_sec * 1000.0) as i64;
                            let id = format!(
                                "{}-sys-{}-{}",
                                session_id,
                                idx,
                                now_ms
                            );
                            let q = Arc::clone(&queue);
                            let sid = session_id.clone();
                            let cb = Arc::clone(&on_chunk_arc);
                            // Offload WAV+AAC compression so CoreAudio tap pipe never stalls
                            thread::spawn(move || {
                                if let Ok(meta) = q.enqueue_wav_chunk(
                                    &id,
                                    &sid,
                                    idx,
                                    "others",
                                    recorded_at,
                                    wall_start_sec,
                                    wall_end_sec,
                                    &emitted.samples,
                                ) {
                                    cb(meta);
                                }
                            });
                        }
                    }
                    Err(_) => break,
                }
            }

            if let Some(ref emitter) = live_emitter {
                if let Ok(mut em) = emitter.lock() {
                    em.flush();
                }
            }
            if live_emitter.is_some() && super::live_replaces_recording() {
                return;
            }
            if let Some(emitted) = vad.flush() {
                let now_ms = chrono::Utc::now().timestamp_millis();
                let dur_sec = (emitted.end_offset_sec - emitted.start_offset_sec).max(0.5);
                let elapsed_end = ((now_ms - session_start_ms) as f64 / 1000.0).max(dur_sec);
                let wall_end_sec = initial_offset_sec + elapsed_end;
                let wall_start_sec = (wall_end_sec - dur_sec).max(initial_offset_sec);
                let recorded_at = now_ms - (dur_sec * 1000.0) as i64;
                let id = format!(
                    "{}-sys-{}-{}",
                    session_id,
                    chunk_index,
                    now_ms
                );
                if let Ok(meta) = queue.enqueue_wav_chunk(
                    &id,
                    &session_id,
                    chunk_index,
                    "others",
                    recorded_at,
                    wall_start_sec,
                    wall_end_sec,
                    &emitted.samples,
                ) {
                    on_chunk_arc(meta);
                }
            }
            others_level_bits.store(0.0_f32.to_bits(), Ordering::Relaxed);
        });

        Ok(Self {
            stop_flag,
            child: child_arc,
            thread: Some(thread),
        })
    }

    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut c) = guard.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for MacSystemAudioTapHandle {
    fn drop(&mut self) {
        self.stop();
    }
}
