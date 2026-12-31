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
use std::time::Duration;
use tauri::{AppHandle, Emitter};

use crate::audio::vad_chunker::{
    compute_rms, LinearMonoResampler, VadChunker,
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
/// True when live words are only shown while the normal recording and transcript carry on. False means
/// the live words are the transcript, so nothing is queued.
static LIVE_IS_PREVIEW: AtomicBool = AtomicBool::new(false);

pub(crate) fn live_replaces_recording() -> bool {
    !LIVE_IS_PREVIEW.load(Ordering::Relaxed)
}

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
pub struct DictationAudioPayload {
    /// Everything that was said, used only if live transcription did not work.
    pub base64_wav: String,
    pub mime_type: String,
    pub duration_sec: f64,
    pub active_app: Option<String>,
    /// False when nothing louder than room noise was heard.
    pub heard_speech: bool,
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
    heard: Arc<Mutex<DictationAudio>>,
    active_app: Option<String>,
    mic_thread: Option<JoinHandle<()>>,
}

/// Sound captured while dictating: streamed out in small pieces, and kept whole as a fallback.
#[derive(Default)]
struct DictationAudio {
    samples: Vec<f32>,
    sent: usize,
    loud_frames: u32,
}

impl DictationAudio {
    const FRAME: usize = 1_600; // 100 ms

    fn push(&mut self, mono: &[f32], level: f32) -> Vec<Vec<u8>> {
        self.samples.extend_from_slice(mono);
        if level > 0.006 {
            self.loud_frames += 1;
        }
        let mut out = Vec::new();
        while self.samples.len() - self.sent >= Self::FRAME {
            let frame = &self.samples[self.sent..self.sent + Self::FRAME];
            out.push(
                frame
                    .iter()
                    .flat_map(|s| ((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes())
                    .collect(),
            );
            self.sent += Self::FRAME;
        }
        out
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DictationPcmEvent {
    pcm16_base64: String,
}

#[cfg(target_os = "macos")]
fn show_dictation_level(level: f32) {
    extern "C" {
        fn fennec_bar_level(level: f32);
    }
    // Speech sits around 0.02 to 0.15, so stretch that over the whole bar
    unsafe { fennec_bar_level((level * 14.0).sqrt().min(1.0)) };
}
#[cfg(not(target_os = "macos"))]
fn show_dictation_level(_level: f32) {}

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
        live_preview: bool,
        initial_offset_sec: f64,
        initial_chunk_index: u32,
    ) -> Result<(), String> {
        LIVE_IS_PREVIEW.store(live_preview, Ordering::Relaxed);
        let live_stream = live_stream || live_preview;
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

        // The first time (and after an app update) macOS asks the user for microphone access, and the
        // microphone only opens once they answer, so allow plenty of time for that.
        match rx_ready.recv_timeout(Duration::from_secs(120)) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = mic_thread.join();
                return Err(e);
            }
            Err(_) => {
                // Not joined: the thread is stuck inside the permission prompt and exits once it returns
                stop_flag.store(true, Ordering::Relaxed);
                return Err("The microphone did not start. Allow microphone access for Fennec, then try again.".to_string());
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

        // The app being typed into, noted now because the user may switch while speaking
        let active_app = get_frontmost_app_name();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let heard = Arc::new(Mutex::new(DictationAudio::default()));
        let (tx_ready, rx_ready) = std::sync::mpsc::channel::<Result<(), String>>();

        let stop_clone = Arc::clone(&stop_flag);
        let heard_clone = Arc::clone(&heard);
        let mic_thread = thread::spawn(move || {
            let _ = run_dictation_capture_loop(app, stop_clone, heard_clone, tx_ready);
        });

        // The first use waits here until the user answers the macOS microphone question
        match rx_ready.recv_timeout(Duration::from_secs(120)) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                stop_flag.store(true, Ordering::Relaxed);
                let _ = mic_thread.join();
                return Err(e);
            }
            Err(_) => {
                stop_flag.store(true, Ordering::Relaxed);
                return Err("The microphone did not start. Allow microphone access for Fennec.".to_string());
            }
        }

        *guard = Some(ActiveDictationSession {
            stop_flag,
            heard,
            active_app,
            mic_thread: Some(mic_thread),
        });
        Ok(())
    }

    pub fn stop_dictation(&self) -> Result<Option<DictationAudioPayload>, String> {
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

        let audio = std::mem::take(&mut *sess.heard.lock().map_err(|_| "Dictation audio poisoned".to_string())?);
        if audio.samples.is_empty() {
            return Ok(None);
        }
        let duration_sec = audio.samples.len() as f64 / 16_000.0;
        let wav = encode_wav_16k_mono_bytes(&audio.samples)?;
        Ok(Some(DictationAudioPayload {
            base64_wav: base64::engine::general_purpose::STANDARD.encode(wav),
            mime_type: "audio/wav".to_string(),
            duration_sec,
            active_app: sess.active_app,
            heard_speech: audio.loud_frames >= 6,
        }))
    }
}

/// Development builds can read a 16 kHz mono .wav instead of the microphone, so recording can be
/// tested end to end without making a sound.
#[cfg(debug_assertions)]
fn test_mic() -> Option<Vec<f32>> {
    let path = std::env::var("FENNEC_TEST_MIC").ok()?;
    let mut reader = hound::WavReader::open(path).ok()?;
    Some(reader.samples::<i16>().flatten().map(|s| s as f32 / 32768.0).collect())
}
#[cfg(not(debug_assertions))]
fn test_mic() -> Option<Vec<f32>> {
    None
}

/// Feeds `samples` in real time, followed by silence, until told to stop.
fn play_test_mic(samples: &[f32], stop: &AtomicBool, mut push: impl FnMut(&[f32])) {
    let started = std::time::Instant::now();
    let silence = [0.0002_f32; 320];
    let mut n = 0;
    while !stop.load(Ordering::Relaxed) {
        push(samples.get(n * 320..(n + 1) * 320).unwrap_or(&silence));
        n += 1;
        let due = Duration::from_millis(20 * n as u64);
        thread::sleep(due.saturating_sub(started.elapsed()));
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

    let test_mic = test_mic();
    let (sample_rate, channels) = match test_mic {
        Some(_) => (16_000, 1),
        None => (config.sample_rate().0, config.channels() as usize),
    };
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
                    if live_replaces_recording() {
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

    if let Some(samples) = test_mic {
        let _ = tx_ready.send(Ok(()));
        play_test_mic(&samples, &stop_flag, handle_f32);
    } else {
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
    }

    // Flush remaining speech when recording stops
    if let Ok(mut guard) = state.lock() {
        let (_resampler, vad, chunk_idx, live_emitter) = &mut *guard;
        if let Some(emitter) = live_emitter.as_mut() {
            emitter.flush();
        }
        if live_emitter.is_some() && live_replaces_recording() {
            return Ok(());
        }
        if let Some(emitted) = vad.flush() {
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
    heard: Arc<Mutex<DictationAudio>>,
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

    let test_mic = test_mic();
    let (sample_rate, channels) = match test_mic {
        Some(_) => (16_000, 1),
        None => (config.sample_rate().0, config.channels() as usize),
    };
    let sample_format = config.sample_format();
    let stream_config: cpal::StreamConfig = config.into();

    let resampler = Arc::new(Mutex::new(LinearMonoResampler::new(sample_rate, channels)));

    let push_f32 = {
        let resampler = Arc::clone(&resampler);
        let heard = Arc::clone(&heard);
        let app = app.clone();
        move |interleaved: &[f32]| {
            let mono = match resampler.lock() {
                Ok(mut r) => r.process_interleaved(interleaved),
                Err(_) => return,
            };
            if mono.is_empty() {
                return;
            }
            let level = compute_rms(&mono);
            show_dictation_level(level);
            let frames = match heard.lock() {
                Ok(mut h) => h.push(&mono, level),
                Err(_) => return,
            };
            for pcm in frames {
                let pcm16_base64 = base64::engine::general_purpose::STANDARD.encode(pcm);
                let _ = app.emit("dictation-pcm", DictationPcmEvent { pcm16_base64 });
            }
        }
    };

    if let Some(samples) = test_mic {
        let _ = tx_ready.send(Ok(()));
        play_test_mic(&samples, &stop_flag, push_f32);
        return Ok(());
    }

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
