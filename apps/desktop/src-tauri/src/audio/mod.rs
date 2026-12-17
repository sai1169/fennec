pub mod macos_tap;
pub mod meeting_detector;
pub mod vad_chunker;
pub mod windows_wasapi;

use base64::Engine;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::SampleFormat;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

use crate::audio::vad_chunker::{
    compute_rms, DictationStreamChunker, LinearMonoResampler, VadChunker,
};
use crate::dictation::get_frontmost_app_name;
use crate::queue::{encode_wav_16k_mono_bytes, ChunkQueueDb};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioLevelsPayload {
    pub me: f32,
    pub others: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePcmFramePayload {
    pub speaker: String,
    pub pcm16_base64: String,
    pub offset_sec: f64,
    pub duration_sec: f64,
}

/// Lightweight 16kHz PCM16 frame emitter for standalone `gemini-transcribe-live-1` streaming.
/// Applies a gentle RMS speech gate (with 400ms pre-roll + 2.6s trailing silence) so dead air
/// consumes ZERO API TPM while still giving server VAD ample trailing silence to finalize sentences.
pub struct LivePcmEmitter {
    speaker: String,
    session_start_ms: i64,
    initial_offset_sec: f64,
    app: AppHandle,
    pending: Vec<i16>,
    pre_roll: std::collections::VecDeque<Vec<i16>>,
    in_speech: bool,
    silent_frames: u32,
}

impl LivePcmEmitter {
    const FRAME_SAMPLES: usize = 3200; // 200ms @ 16kHz
    const PRE_ROLL_FRAMES: usize = 2;  // 400ms pre-roll
    const TRAILING_SILENCE_FRAMES: u32 = 13; // 2.6s trailing silence for server VAD commit
    const SPEECH_RMS_THRESHOLD: f32 = 0.008;

    pub fn new(speaker: &str, session_start_ms: i64, initial_offset_sec: f64, app: AppHandle) -> Self {
        Self {
            speaker: speaker.to_string(),
            session_start_ms,
            initial_offset_sec: initial_offset_sec.max(0.0),
            app,
            pending: Vec::with_capacity(Self::FRAME_SAMPLES * 2),
            pre_roll: std::collections::VecDeque::with_capacity(Self::PRE_ROLL_FRAMES + 1),
            in_speech: false,
            silent_frames: 0,
        }
    }

    pub fn push_f32(&mut self, samples_16k: &[f32]) {
        for &s in samples_16k {
            let clamped = (s.clamp(-1.0, 1.0) * 32767.0).round() as i16;
            self.pending.push(clamped);
        }

        while self.pending.len() >= Self::FRAME_SAMPLES {
            let frame: Vec<i16> = self.pending.drain(..Self::FRAME_SAMPLES).collect();
            let mut sum_sq = 0.0_f64;
            for &v in &frame {
                let f = v as f64 / 32768.0;
                sum_sq += f * f;
            }
            let rms = (sum_sq / frame.len() as f64).sqrt() as f32;
            let is_speech = rms >= Self::SPEECH_RMS_THRESHOLD;

            if is_speech {
                if !self.in_speech {
                    self.in_speech = true;
                    // Flush pre-roll frames so word starts are never clipped
                    let pre_frames: Vec<Vec<i16>> = self.pre_roll.drain(..).collect();
                    let pre_count = pre_frames.len();
                    for (idx, pre) in pre_frames.into_iter().enumerate() {
                        let back_sec = (pre_count - idx) as f64 * 0.2;
                        self.emit_frame(&pre, back_sec);
                    }
                }
                self.silent_frames = 0;
                self.emit_frame(&frame, 0.2);
            } else if self.in_speech {
                self.silent_frames += 1;
                self.emit_frame(&frame, 0.2);
                if self.silent_frames >= Self::TRAILING_SILENCE_FRAMES {
                    self.in_speech = false;
                    self.silent_frames = 0;
                }
            } else {
                if self.pre_roll.len() >= Self::PRE_ROLL_FRAMES {
                    self.pre_roll.pop_front();
                }
                self.pre_roll.push_back(frame);
            }
        }
    }

    pub fn flush(&mut self) {
        if self.in_speech && self.pending.len() >= 320 {
            let tail: Vec<i16> = self.pending.drain(..).collect();
            let dur = tail.len() as f64 / 16000.0;
            self.emit_frame(&tail, dur);
        }
        self.pending.clear();
        self.pre_roll.clear();
        self.in_speech = false;
    }

    fn emit_frame(&self, pcm: &[i16], duration_sec: f64) {
        let mut bytes = Vec::with_capacity(pcm.len() * 2);
        for &s in pcm {
            bytes.extend_from_slice(&s.to_le_bytes());
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let now_ms = chrono::Utc::now().timestamp_millis();
        let wall_end = self.initial_offset_sec + ((now_ms - self.session_start_ms) as f64 / 1000.0).max(duration_sec);
        let offset_sec = (wall_end - duration_sec).max(self.initial_offset_sec);
        let _ = self.app.emit(
            "live-pcm-frame",
            LivePcmFramePayload {
                speaker: self.speaker.clone(),
                pcm16_base64: b64,
                offset_sec,
                duration_sec,
            },
        );
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationChunkEvent {
    pub index: u32,
    pub base64_wav: String,
    pub mime_type: String,
    pub duration_sec: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationAudioPayload {
    pub base64_wav: String,
    pub mime_type: String,
    pub duration_sec: f64,
    pub active_app: Option<String>,
    pub stop_capture_ms: u64,
    pub streamed_chunks: u32,
}

struct ActiveRecordingSession {
    stop_flag: Arc<AtomicBool>,
    mic_thread: Option<JoinHandle<()>>,
    meter_thread: Option<JoinHandle<()>>,
    #[cfg(target_os = "macos")]
    sys_tap: Option<macos_tap::MacSystemAudioTapHandle>,
    #[cfg(target_os = "windows")]
    sys_tap: Option<windows_wasapi::WindowsWasapiTapHandle>,
}

struct ActiveDictationSession {
    stop_flag: Arc<AtomicBool>,
    chunker: Arc<Mutex<DictationStreamChunker>>,
    streamed_chunks: Arc<std::sync::atomic::AtomicU32>,
    active_app: Option<String>,
    mic_thread: Option<JoinHandle<()>>,
}

pub struct DesktopAudioController {
    recording: Mutex<Option<ActiveRecordingSession>>,
    dictation: Mutex<Option<ActiveDictationSession>>,
    pub is_recording_flag: Arc<AtomicBool>,
}

impl Default for DesktopAudioController {
    fn default() -> Self {
        Self {
            recording: Mutex::new(None),
            dictation: Mutex::new(None),
            is_recording_flag: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl DesktopAudioController {
    #[allow(clippy::too_many_arguments)]
    pub fn start_recording(
        &self,
        app: AppHandle,
        queue: Arc<ChunkQueueDb>,
        session_id: String,
        capture_system_audio: bool,
        chunk_duration_sec: u32,
        live_stream: bool,
        initial_offset_sec: f64,
        initial_chunk_index: u32,
    ) -> Result<(), String> {
        let mut guard = self
            .recording
            .lock()
            .map_err(|_| "Recorder state poisoned".to_string())?;
        if guard.is_some() {
            return Err("Recording is already active.".to_string());
        }

        let stop_flag = Arc::new(AtomicBool::new(false));
        let me_level_bits = Arc::new(AtomicU32::new(0.0_f32.to_bits()));
        let others_level_bits = Arc::new(AtomicU32::new(0.0_f32.to_bits()));
        let session_start_ms = chrono::Utc::now().timestamp_millis();
        let safe_initial_offset = initial_offset_sec.max(0.0);

        // 1. Spawn Microphone capture thread ("Me" channel)
        let mic_stop = Arc::clone(&stop_flag);
        let mic_level = Arc::clone(&me_level_bits);
        let mic_queue = Arc::clone(&queue);
        let mic_app = app.clone();
        let mic_session = session_id.clone();

        let (tx_ready, rx_ready) = std::sync::mpsc::channel::<Result<(), String>>();

        let mic_thread = thread::spawn(move || {
            let res = run_mic_capture_loop(
                mic_stop,
                mic_level,
                mic_queue,
                mic_app,
                mic_session,
                session_start_ms,
                chunk_duration_sec,
                live_stream,
                safe_initial_offset,
                initial_chunk_index,
                tx_ready,
            );
            if let Err(err) = res {
                eprintln!("[VoiceLog] Microphone thread ended with error: {err}");
            }
        });

        // Wait up to 3s for mic stream initialization confirmation
        match rx_ready.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = mic_thread.join();
                return Err(e);
            }
            Err(_) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = mic_thread.join();
                return Err("Timed out initializing microphone device.".to_string());
            }
        }

        // 2. Start System Audio Tap ("Others" channel) when in Meeting mode
        #[cfg(target_os = "macos")]
        let sys_tap = if capture_system_audio {
            let sys_app = app.clone();
            let live_emitter = if live_stream {
                Some(Arc::new(Mutex::new(LivePcmEmitter::new(
                    "others",
                    session_start_ms,
                    safe_initial_offset,
                    app.clone(),
                ))))
            } else {
                None
            };
            match macos_tap::MacSystemAudioTapHandle::start(
                session_id.clone(),
                session_start_ms,
                chunk_duration_sec,
                safe_initial_offset,
                initial_chunk_index,
                Arc::clone(&queue),
                Arc::clone(&others_level_bits),
                live_emitter,
                move |meta| {
                    let _ = sys_app.emit("chunk-ready", &meta);
                },
            ) {
                Ok(handle) => Some(handle),
                Err(e) => {
                    eprintln!("[VoiceLog] System audio tap unavailable (continuing mic-only): {e}");
                    None
                }
            }
        } else {
            None
        };

        #[cfg(target_os = "windows")]
        let sys_tap = if capture_system_audio {
            let sys_app = app.clone();
            let live_emitter = if live_stream {
                Some(Arc::new(Mutex::new(LivePcmEmitter::new(
                    "others",
                    session_start_ms,
                    safe_initial_offset,
                    app.clone(),
                ))))
            } else {
                None
            };
            match windows_wasapi::WindowsWasapiTapHandle::start(
                session_id.clone(),
                session_start_ms,
                chunk_duration_sec,
                safe_initial_offset,
                initial_chunk_index,
                Arc::clone(&queue),
                Arc::clone(&others_level_bits),
                live_emitter,
                move |meta| {
                    let _ = sys_app.emit("chunk-ready", &meta);
                },
            ) {
                Ok(handle) => Some(handle),
                Err(e) => {
                    eprintln!("[Fennec] Windows WASAPI loopback unavailable (continuing mic-only): {e}");
                    None
                }
            }
        } else {
            None
        };

        // 3. Lightweight level-meter emitter (10 Hz JSON event — zero raw PCM over IPC)
        let meter_stop = Arc::clone(&stop_flag);
        let meter_me = Arc::clone(&me_level_bits);
        let meter_others = Arc::clone(&others_level_bits);
        let meter_app = app.clone();
        let meter_thread = thread::spawn(move || {
            while !meter_stop.load(Ordering::Relaxed) {
                let me = f32::from_bits(meter_me.load(Ordering::Relaxed));
                let others = f32::from_bits(meter_others.load(Ordering::Relaxed));
                let _ = meter_app.emit("audio-levels", AudioLevelsPayload { me, others });
                thread::sleep(Duration::from_millis(100));
            }
            let _ = meter_app.emit("audio-levels", AudioLevelsPayload { me: 0.0, others: 0.0 });
        });

        *guard = Some(ActiveRecordingSession {
            stop_flag,
            mic_thread: Some(mic_thread),
            meter_thread: Some(meter_thread),
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            sys_tap,
        });
        self.is_recording_flag.store(true, Ordering::Relaxed);

        Ok(())
    }

    pub fn stop_recording(&self) -> Result<(), String> {
        let mut active = {
            let mut guard = self
                .recording
                .lock()
                .map_err(|_| "Recorder state poisoned".to_string())?;
            guard.take()
        };
        self.is_recording_flag.store(false, Ordering::Relaxed);

        if let Some(ref mut sess) = active {
            sess.stop_flag.store(true, Ordering::Relaxed);
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            if let Some(ref mut tap) = sess.sys_tap {
                tap.stop();
            }
            if let Some(h) = sess.mic_thread.take() {
                let _ = h.join();
            }
            if let Some(h) = sess.meter_thread.take() {
                let _ = h.join();
            }
        }
        Ok(())
    }

    pub fn start_dictation(&self, app: AppHandle) -> Result<(), String> {
        let mut guard = self
            .dictation
            .lock()
            .map_err(|_| "Dictation state poisoned".to_string())?;
        if guard.is_some() {
            return Ok(());
        }

        // Capture focused destination app right when dictation begins (Wispr Flow style!)
        let active_app = get_frontmost_app_name();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let chunker = Arc::new(Mutex::new(DictationStreamChunker::new()));
        let streamed_chunks = Arc::new(AtomicU32::new(0));
        let (tx_ready, rx_ready) = std::sync::mpsc::channel::<Result<(), String>>();

        let stop_clone = Arc::clone(&stop_flag);
        let chunker_clone = Arc::clone(&chunker);
        let streamed_clone = Arc::clone(&streamed_chunks);

        let mic_thread = thread::spawn(move || {
            let _ = run_dictation_capture_loop(
                app,
                stop_clone,
                chunker_clone,
                streamed_clone,
                tx_ready,
            );
        });

        match rx_ready.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = mic_thread.join();
                return Err(e);
            }
            Err(_) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = mic_thread.join();
                return Err("Timed out starting dictation microphone.".to_string());
            }
        }

        *guard = Some(ActiveDictationSession {
            stop_flag,
            chunker,
            streamed_chunks,
            active_app,
            mic_thread: Some(mic_thread),
        });
        Ok(())
    }

    pub fn stop_dictation(&self) -> Result<Option<DictationAudioPayload>, String> {
        let stop_started = Instant::now();
        let active = {
            let mut guard = self
                .dictation
                .lock()
                .map_err(|_| "Dictation state poisoned".to_string())?;
            guard.take()
        };

        let Some(mut sess) = active else {
            return Ok(None);
        };

        sess.stop_flag.store(true, Ordering::Relaxed);
        if let Some(h) = sess.mic_thread.take() {
            let _ = h.join();
        }

        let streamed = sess.streamed_chunks.load(Ordering::Relaxed);
        let tail = sess
            .chunker
            .lock()
            .map_err(|_| "Dictation chunker poisoned".to_string())?
            .flush();

        let (base64_wav, duration_sec) = match tail {
            Some(chunk) => {
                let wav_bytes = encode_wav_16k_mono_bytes(&chunk.samples)?;
                let b64 = base64::engine::general_purpose::STANDARD.encode(wav_bytes);
                (b64, chunk.duration_sec)
            }
            None => (String::new(), 0.0),
        };

        if base64_wav.is_empty() && streamed == 0 {
            return Ok(None);
        }

        Ok(Some(DictationAudioPayload {
            base64_wav,
            mime_type: "audio/wav".to_string(),
            duration_sec,
            active_app: sess.active_app,
            stop_capture_ms: stop_started.elapsed().as_millis() as u64,
            streamed_chunks: streamed,
        }))
    }
}

#[allow(clippy::too_many_arguments)]
fn run_mic_capture_loop(
    stop_flag: Arc<AtomicBool>,
    level_bits: Arc<AtomicU32>,
    queue: Arc<ChunkQueueDb>,
    app: AppHandle,
    session_id: String,
    session_start_ms: i64,
    chunk_duration_sec: u32,
    live_stream: bool,
    initial_offset_sec: f64,
    initial_chunk_index: u32,
    tx_ready: std::sync::mpsc::Sender<Result<(), String>>,
) -> Result<(), String> {
    let host = cpal::default_host();
    let device = match host.default_input_device() {
        Some(d) => d,
        None => {
            let msg = "No default microphone device found.".to_string();
            let _ = tx_ready.send(Err(msg.clone()));
            return Err(msg);
        }
    };

    let config = match device.default_input_config() {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("Could not query microphone config: {e}");
            let _ = tx_ready.send(Err(msg.clone()));
            return Err(msg);
        }
    };

    let sample_rate = config.sample_rate().0;
    let channels = config.channels() as usize;
    let sample_format = config.sample_format();
    let stream_config: cpal::StreamConfig = config.into();

    let state = Arc::new(Mutex::new((
        LinearMonoResampler::new(sample_rate, channels),
        VadChunker::new(chunk_duration_sec),
        initial_chunk_index,
        if live_stream {
            Some(LivePcmEmitter::new(
                "me",
                session_start_ms,
                initial_offset_sec,
                app.clone(),
            ))
        } else {
            None
        },
    )));

    let handle_f32 = {
        let state = Arc::clone(&state);
        let level_bits = Arc::clone(&level_bits);
        let queue = Arc::clone(&queue);
        let app = app.clone();
        let session_id = session_id.clone();

        move |interleaved: &[f32]| {
            if let Ok(mut guard) = state.lock() {
                let (resampler, vad, chunk_idx, live_emitter) = &mut *guard;
                let samples_16k = resampler.process_interleaved(interleaved);
                if samples_16k.is_empty() {
                    return;
                }
                let level = (compute_rms(&samples_16k) * 8.0).min(1.0);
                level_bits.store(level.to_bits(), Ordering::Relaxed);

                // Standalone Live Stream mode: emit PCM frames directly and SKIP chunk queue (zero duplication!)
                if let Some(emitter) = live_emitter.as_mut() {
                    emitter.push_f32(&samples_16k);
                    return;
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
                        "{}-mic-{}-{}",
                        session_id,
                        idx,
                        now_ms
                    );
                    let q = Arc::clone(&queue);
                    let app_bg = app.clone();
                    let sid = session_id.clone();
                    // Never block the real-time cpal audio callback on disk I/O or AAC encoding
                    thread::spawn(move || {
                        if let Ok(meta) = q.enqueue_wav_chunk(
                            &id,
                            &sid,
                            idx,
                            "me",
                            recorded_at,
                            wall_start_sec,
                            wall_end_sec,
                            &emitted.samples,
                        ) {
                            let _ = app_bg.emit("chunk-ready", &meta);
                        }
                    });
                }
            }
        }
    };

    let err_fn = |err| eprintln!("[VoiceLog] Mic stream error: {err}");

    let stream = match sample_format {
        SampleFormat::F32 => device.build_input_stream(
            &stream_config,
            move |data: &[f32], _| handle_f32(data),
            err_fn,
            None,
        ),
        SampleFormat::I16 => device.build_input_stream(
            &stream_config,
            move |data: &[i16], _| {
                let converted: Vec<f32> = data.iter().map(|&s| s as f32 / i16::MAX as f32).collect();
                handle_f32(&converted);
            },
            err_fn,
            None,
        ),
        SampleFormat::U16 => device.build_input_stream(
            &stream_config,
            move |data: &[u16], _| {
                let converted: Vec<f32> = data
                    .iter()
                    .map(|&s| (s as f32 / u16::MAX as f32) * 2.0 - 1.0)
                    .collect();
                handle_f32(&converted);
            },
            err_fn,
            None,
        ),
        other => {
            let msg = format!("Unsupported mic sample format: {other:?}");
            let _ = tx_ready.send(Err(msg.clone()));
            return Err(msg);
        }
    }
    .map_err(|e| {
        let msg = format!("Failed opening microphone stream: {e}");
        let _ = tx_ready.send(Err(msg.clone()));
        msg
    })?;

    stream.play().map_err(|e| {
        let msg = format!("Failed starting microphone stream: {e}");
        let _ = tx_ready.send(Err(msg.clone()));
        msg
    })?;

    let _ = tx_ready.send(Ok(()));

    while !stop_flag.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(50));
    }

    drop(stream);

    // Flush remaining speech when recording stops
    if let Ok(mut guard) = state.lock() {
        let (_resampler, vad, chunk_idx, live_emitter) = &mut *guard;
        if let Some(emitter) = live_emitter.as_mut() {
            emitter.flush();
        } else if let Some(emitted) = vad.flush() {
            let now_ms = chrono::Utc::now().timestamp_millis();
            let dur_sec = (emitted.end_offset_sec - emitted.start_offset_sec).max(0.5);
            let elapsed_end = ((now_ms - session_start_ms) as f64 / 1000.0).max(dur_sec);
            let wall_end_sec = initial_offset_sec + elapsed_end;
            let wall_start_sec = (wall_end_sec - dur_sec).max(initial_offset_sec);
            let recorded_at = now_ms - (dur_sec * 1000.0) as i64;
            let id = format!(
                "{}-mic-{}-{}",
                session_id,
                *chunk_idx,
                now_ms
            );
            if let Ok(meta) = queue.enqueue_wav_chunk(
                &id,
                &session_id,
                *chunk_idx,
                "me",
                recorded_at,
                wall_start_sec,
                wall_end_sec,
                &emitted.samples,
            ) {
                let _ = app.emit("chunk-ready", &meta);
            }
        }
    }

    level_bits.store(0.0_f32.to_bits(), Ordering::Relaxed);
    Ok(())
}

fn run_dictation_capture_loop(
    app: AppHandle,
    stop_flag: Arc<AtomicBool>,
    chunker: Arc<Mutex<DictationStreamChunker>>,
    streamed_chunks: Arc<AtomicU32>,
    tx_ready: std::sync::mpsc::Sender<Result<(), String>>,
) -> Result<(), String> {
    let host = cpal::default_host();
    let device = match host.default_input_device() {
        Some(d) => d,
        None => {
            let msg = "No default microphone found for dictation.".to_string();
            let _ = tx_ready.send(Err(msg.clone()));
            return Err(msg);
        }
    };

    let config = device.default_input_config().map_err(|e| {
        let msg = format!("Mic config error: {e}");
        let _ = tx_ready.send(Err(msg.clone()));
        msg
    })?;

    let sample_rate = config.sample_rate().0;
    let channels = config.channels() as usize;
    let sample_format = config.sample_format();
    let stream_config: cpal::StreamConfig = config.into();

    let resampler = Arc::new(Mutex::new(LinearMonoResampler::new(sample_rate, channels)));

    let push_f32 = {
        let resampler = Arc::clone(&resampler);
        let chunker = Arc::clone(&chunker);
        let streamed_chunks = Arc::clone(&streamed_chunks);
        let app = app.clone();
        move |interleaved: &[f32]| {
            let mono = match resampler.lock() {
                Ok(mut r) => r.process_interleaved(interleaved),
                Err(_) => return,
            };
            if mono.is_empty() {
                return;
            }
            let ready_chunks = match chunker.lock() {
                Ok(mut ch) => ch.push_samples(&mono),
                Err(_) => return,
            };

            // Emit pause-detected chunks IMMEDIATELY while speaking so STT runs in parallel!
            for chunk in ready_chunks {
                let app_clone = app.clone();
                let counter = Arc::clone(&streamed_chunks);
                thread::spawn(move || {
                    if let Ok(wav_bytes) = encode_wav_16k_mono_bytes(&chunk.samples) {
                        let base64_wav =
                            base64::engine::general_purpose::STANDARD.encode(wav_bytes);
                        counter.fetch_add(1, Ordering::Relaxed);
                        let _ = app_clone.emit(
                            "dictation-chunk",
                            DictationChunkEvent {
                                index: chunk.index,
                                base64_wav,
                                mime_type: "audio/wav".to_string(),
                                duration_sec: chunk.duration_sec,
                            },
                        );
                    }
                });
            }
        }
    };

    let err_fn = |err| eprintln!("[VoiceLog] Dictation mic error: {err}");

    let stream = match sample_format {
        SampleFormat::F32 => device.build_input_stream(
            &stream_config,
            move |data: &[f32], _| push_f32(data),
            err_fn,
            None,
        ),
        SampleFormat::I16 => device.build_input_stream(
            &stream_config,
            move |data: &[i16], _| {
                let conv: Vec<f32> = data.iter().map(|&s| s as f32 / i16::MAX as f32).collect();
                push_f32(&conv);
            },
            err_fn,
            None,
        ),
        SampleFormat::U16 => device.build_input_stream(
            &stream_config,
            move |data: &[u16], _| {
                let conv: Vec<f32> = data
                    .iter()
                    .map(|&s| (s as f32 / u16::MAX as f32) * 2.0 - 1.0)
                    .collect();
                push_f32(&conv);
            },
            err_fn,
            None,
        ),
        other => {
            let msg = format!("Unsupported sample format: {other:?}");
            let _ = tx_ready.send(Err(msg.clone()));
            return Err(msg);
        }
    }
    .map_err(|e| {
        let msg = format!("Dictation stream error: {e}");
        let _ = tx_ready.send(Err(msg.clone()));
        msg
    })?;

    stream.play().map_err(|e| {
        let msg = format!("Dictation play error: {e}");
        let _ = tx_ready.send(Err(msg.clone()));
        msg
    })?;

    let _ = tx_ready.send(Ok(()));

    // Ultra-responsive 5ms stop check (cuts up to 25ms off Stop latency)
    while !stop_flag.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(5));
    }

    drop(stream);
    Ok(())
}
