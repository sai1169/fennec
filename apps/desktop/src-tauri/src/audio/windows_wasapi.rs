#![cfg(target_os = "windows")]

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::SampleFormat;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::audio::vad_chunker::{compute_rms, LinearMonoResampler, VadChunker};
use crate::audio::LivePcmEmitter;
use crate::queue::{ChunkQueueDb, QueuedChunkMeta};

/// Native Windows 10/11 WASAPI Loopback capture for Meeting System Audio ("Others" channel).
/// Uses `cpal`'s built-in WASAPI render-endpoint loopback (`AUDCLNT_STREAMFLAGS_LOOPBACK` +
/// `AUDCLNT_SHAREMODE_SHARED`) so Zoom, Microsoft Teams, Discord, Google Meet, WhatsApp Desktop,
/// and Slack call audio are captured cleanly with ZERO virtual audio drivers (no VB-Cable needed!).
pub struct WindowsWasapiTapHandle {
    stop_flag: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl WindowsWasapiTapHandle {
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
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);
        let (tx_ready, rx_ready) = std::sync::mpsc::channel::<Result<(), String>>();

        let worker = thread::spawn(move || {
            let res = run_wasapi_loopback_loop(
                stop_clone,
                others_level_bits,
                queue,
                session_id,
                session_start_ms,
                chunk_duration_sec,
                initial_offset_sec,
                initial_chunk_index,
                live_emitter,
                on_chunk_enqueued,
                tx_ready,
            );
            if let Err(err) = res {
                eprintln!("[Fennec] Windows WASAPI loopback ended: {err}");
            }
        });

        match rx_ready.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(())) => Ok(Self {
                stop_flag,
                worker: Some(worker),
            }),
            Ok(Err(e)) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = worker.join();
                Err(e)
            }
            Err(_) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = worker.join();
                Err("Timed out initializing Windows WASAPI loopback device.".to_string())
            }
        }
    }

    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
    }
}

impl Drop for WindowsWasapiTapHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

#[allow(clippy::too_many_arguments)]
fn run_wasapi_loopback_loop<F>(
    stop_flag: Arc<AtomicBool>,
    others_level_bits: Arc<AtomicU32>,
    queue: Arc<ChunkQueueDb>,
    session_id: String,
    session_start_ms: i64,
    chunk_duration_sec: u32,
    initial_offset_sec: f64,
    initial_chunk_index: u32,
    live_emitter: Option<Arc<Mutex<LivePcmEmitter>>>,
    on_chunk_enqueued: F,
    tx_ready: std::sync::mpsc::Sender<Result<(), String>>,
) -> Result<(), String>
where
    F: Fn(QueuedChunkMeta) + Send + Sync + 'static,
{
    let host = cpal::default_host();
    let output_device = match host.default_output_device() {
        Some(d) => d,
        None => {
            let msg = "No default Windows playback device found for WASAPI loopback.".to_string();
            let _ = tx_ready.send(Err(msg.clone()));
            return Err(msg);
        }
    };

    // WASAPI shared-mode loopback requires the render endpoint's mix format (`default_output_config`)
    let config = match output_device.default_output_config() {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("Could not query Windows output mix format: {e}");
            let _ = tx_ready.send(Err(msg.clone()));
            return Err(msg);
        }
    };

    let sample_rate = config.sample_rate().0;
    let channels = config.channels() as usize;
    let sample_format = config.sample_format();
    let stream_config: cpal::StreamConfig = config.into();

    let started_at = Instant::now();
    let last_packet_ms = Arc::new(AtomicU64::new(0));
    let on_chunk = Arc::new(on_chunk_enqueued);

    let state = Arc::new(Mutex::new((
        LinearMonoResampler::new(sample_rate, channels),
        VadChunker::new(chunk_duration_sec),
        initial_chunk_index,
    )));

    let handle_f32 = {
        let state = Arc::clone(&state);
        let level_bits = Arc::clone(&others_level_bits);
        let queue = Arc::clone(&queue);
        let on_chunk = Arc::clone(&on_chunk);
        let session_id = session_id.clone();
        let last_packet_ms = Arc::clone(&last_packet_ms);
        let live_emitter_cb = live_emitter.clone();

        move |interleaved: &[f32]| {
            last_packet_ms.store(started_at.elapsed().as_millis() as u64, Ordering::Relaxed);

            if let Ok(mut guard) = state.lock() {
                let (resampler, vad, chunk_idx) = &mut *guard;
                let samples_16k = resampler.process_interleaved(interleaved);
                if samples_16k.is_empty() {
                    return;
                }
                let level = (compute_rms(&samples_16k) * 8.0).min(1.0);
                level_bits.store(level.to_bits(), Ordering::Relaxed);

                if let Some(ref emitter) = live_emitter_cb {
                    if let Ok(mut em) = emitter.lock() {
                        em.push_f32(&samples_16k);
                    }
                    if super::live_replaces_recording() {
                        return;
                    }
                }

                for emitted in vad.push_samples(&samples_16k) {
                    let idx = *chunk_idx;
                    *chunk_idx += 1;
                    let now_ms = chrono::Utc::now().timestamp_millis();
                    let dur_sec = (emitted.end_offset_sec - emitted.start_offset_sec).max(0.5);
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
                    let cb = Arc::clone(&on_chunk);
                    std::thread::spawn(move || {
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
        }
    };

    let err_fn = |err| eprintln!("[Fennec] WASAPI loopback stream error: {err}");

    // Building an INPUT stream on a WASAPI OUTPUT device automatically activates AUDCLNT_STREAMFLAGS_LOOPBACK
    let stream = match sample_format {
        SampleFormat::F32 => output_device.build_input_stream(
            &stream_config,
            move |data: &[f32], _| handle_f32(data),
            err_fn,
            None,
        ),
        SampleFormat::I16 => output_device.build_input_stream(
            &stream_config,
            move |data: &[i16], _| {
                let conv: Vec<f32> = data.iter().map(|&s| s as f32 / i16::MAX as f32).collect();
                handle_f32(&conv);
            },
            err_fn,
            None,
        ),
        SampleFormat::U16 => output_device.build_input_stream(
            &stream_config,
            move |data: &[u16], _| {
                let conv: Vec<f32> = data
                    .iter()
                    .map(|&s| (s as f32 / u16::MAX as f32) * 2.0 - 1.0)
                    .collect();
                handle_f32(&conv);
            },
            err_fn,
            None,
        ),
        other => {
            let msg = format!("Unsupported Windows loopback sample format: {other:?}");
            let _ = tx_ready.send(Err(msg.clone()));
            return Err(msg);
        }
    }
    .map_err(|e| {
        let msg = format!("Failed opening Windows WASAPI loopback stream: {e}");
        let _ = tx_ready.send(Err(msg.clone()));
        msg
    })?;

    stream.play().map_err(|e| {
        let msg = format!("Failed starting Windows WASAPI loopback stream: {e}");
        let _ = tx_ready.send(Err(msg.clone()));
        msg
    })?;

    let _ = tx_ready.send(Ok(()));

    // WASAPI loopback only fires callbacks while system audio is playing;
    // gently decay the UI level meter to 0 when the speakers go silent.
    while !stop_flag.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(60));
        let now_ms = started_at.elapsed().as_millis() as u64;
        let last_ms = last_packet_ms.load(Ordering::Relaxed);
        if now_ms.saturating_sub(last_ms) > 250 {
            others_level_bits.store(0.0_f32.to_bits(), Ordering::Relaxed);
        }
    }

    drop(stream);

    // Flush any remaining buffered speech on stop
    if let Some(ref emitter) = live_emitter {
        if let Ok(mut em) = emitter.lock() {
            em.flush();
        }
    }
    if live_emitter.is_some() && super::live_replaces_recording() {
        return Ok(());
    }
    if let Ok(mut guard) = state.lock() {
        let (_resampler, vad, chunk_idx) = &mut *guard;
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
                *chunk_idx,
                now_ms
            );
            if let Ok(meta) = queue.enqueue_wav_chunk(
                &id,
                &session_id,
                *chunk_idx,
                "others",
                recorded_at,
                wall_start_sec,
                wall_end_sec,
                &emitted.samples,
            ) {
                on_chunk(meta);
            }
        }
    }

    others_level_bits.store(0.0_f32.to_bits(), Ordering::Relaxed);
    Ok(())
}
