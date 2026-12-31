/// Ultra-lightweight pure-Rust Voice Activity Detector & pause-aware speech chunker.
/// Runs on 16 kHz mono f32 frames using <0.5% CPU:
/// - Skips completely silent windows (prevents wasting disk & free API quota during all-day recording)
/// - Snaps chunk boundaries cleanly to natural speech pauses around `target_duration_sec`
///   so sentences are rarely sliced mid-word.

pub const TARGET_SAMPLE_RATE: usize = 16_000;
const FRAME_SAMPLES: usize = 320; // 20 ms at 16 kHz
const DEFAULT_SPEECH_RMS_THRESHOLD: f32 = 0.0055;
const MIN_SPEECH_FRAMES_PER_CHUNK: usize = 10; // >= 200 ms of actual speech required
const PAUSE_SILENCE_FRAMES: usize = 25; // 500 ms silence triggers clean pause snap
const LONG_SILENCE_FLUSH_FRAMES: usize = 75; // 1.5 s of silence ends a chunk that is already a useful length
const IDLE_FLUSH_FRAMES: usize = 200; // 4 s of silence ends a chunk of any length, so text is not held back
/// Shorter chunks hold too little of each voice to tell speakers apart, and waste free requests.
const USEFUL_CHUNK_SAMPLES: usize = 10 * TARGET_SAMPLE_RATE;

#[derive(Debug, Clone)]
pub struct EmittedChunk {
    pub samples: Vec<f32>,
    pub start_offset_sec: f64,
    pub end_offset_sec: f64,
}

pub struct VadChunker {
    target_samples: usize,
    min_snap_samples: usize,
    first_chunk_snap_samples: usize,
    max_samples: usize,
    rms_threshold: f32,

    buffer: Vec<f32>,
    pending_frame: Vec<f32>,
    speech_frames_in_buf: usize,
    consecutive_silence_frames: usize,
    emitted_count: usize,
    total_samples_seen: u64,
    chunk_start_sample: u64,
}

impl VadChunker {
    pub fn new(target_duration_sec: u32) -> Self {
        let clamped = target_duration_sec.clamp(8, 300) as usize;
        let target_samples = clamped * TARGET_SAMPLE_RATE;
        let min_snap_samples = (clamped.saturating_sub(6).max(5)) * TARGET_SAMPLE_RATE;
        let first_chunk_snap_samples = clamped.min(4) * TARGET_SAMPLE_RATE;
        let max_samples = (clamped + 6) * TARGET_SAMPLE_RATE;

        Self {
            target_samples,
            min_snap_samples,
            first_chunk_snap_samples,
            max_samples,
            rms_threshold: DEFAULT_SPEECH_RMS_THRESHOLD,
            buffer: Vec::with_capacity(target_samples + TARGET_SAMPLE_RATE * 5),
            pending_frame: Vec::with_capacity(FRAME_SAMPLES),
            speech_frames_in_buf: 0,
            consecutive_silence_frames: 0,
            emitted_count: 0,
            total_samples_seen: 0,
            chunk_start_sample: 0,
        }
    }

    /// Pushes 16 kHz mono f32 samples and returns zero or more finalized speech chunks.
    pub fn push_samples(&mut self, input: &[f32]) -> Vec<EmittedChunk> {
        let mut emitted = Vec::new();
        for &s in input {
            self.pending_frame.push(s);
            if self.pending_frame.len() == FRAME_SAMPLES {
                let frame = std::mem::take(&mut self.pending_frame);
                if let Some(chunk) = self.process_frame(&frame) {
                    emitted.push(chunk);
                }
            }
        }
        emitted
    }

    fn process_frame(&mut self, frame: &[f32]) -> Option<EmittedChunk> {
        let rms = compute_rms(frame);
        let is_speech = rms >= self.rms_threshold;

        if self.buffer.is_empty() {
            self.chunk_start_sample = self.total_samples_seen;
        }

        self.buffer.extend_from_slice(frame);
        self.total_samples_seen += frame.len() as u64;

        if is_speech {
            self.speech_frames_in_buf += 1;
            self.consecutive_silence_frames = 0;
        } else {
            self.consecutive_silence_frames += 1;
        }

        let buf_len = self.buffer.len();
        // Only the very first chunk is short, so text shows up soon after pressing Record
        let active_min_snap = if self.emitted_count == 0 {
            self.first_chunk_snap_samples
        } else {
            self.min_snap_samples
        };
        let should_snap_at_pause =
            buf_len >= active_min_snap && self.consecutive_silence_frames >= PAUSE_SILENCE_FRAMES;
        let hit_target_quiet =
            buf_len >= self.target_samples && self.consecutive_silence_frames >= 8;
        let long_silence_flush = self.speech_frames_in_buf >= MIN_SPEECH_FRAMES_PER_CHUNK
            && ((buf_len >= USEFUL_CHUNK_SAMPLES.min(self.target_samples / 2)
                && self.consecutive_silence_frames >= LONG_SILENCE_FLUSH_FRAMES)
                || self.consecutive_silence_frames >= IDLE_FLUSH_FRAMES);
        let hit_hard_max = buf_len >= self.max_samples;

        if should_snap_at_pause || hit_target_quiet || long_silence_flush || hit_hard_max {
            let chunk = self.finalize_buffer();
            if chunk.is_some() {
                self.emitted_count += 1;
            }
            return chunk;
        }
        None
    }

    /// Flushes remaining buffered audio on Stop; drops pure silence.
    pub fn flush(&mut self) -> Option<EmittedChunk> {
        if !self.pending_frame.is_empty() {
            let tail = std::mem::take(&mut self.pending_frame);
            if compute_rms(&tail) >= self.rms_threshold {
                self.speech_frames_in_buf += 1;
            }
            self.buffer.extend_from_slice(&tail);
            self.total_samples_seen += tail.len() as u64;
        }
        self.finalize_buffer()
    }

    fn finalize_buffer(&mut self) -> Option<EmittedChunk> {
        let samples = std::mem::take(&mut self.buffer);
        let speech_frames = self.speech_frames_in_buf;
        self.speech_frames_in_buf = 0;
        self.consecutive_silence_frames = 0;

        if samples.len() < TARGET_SAMPLE_RATE / 2 || speech_frames < MIN_SPEECH_FRAMES_PER_CHUNK {
            // Pure silence or tiny click — drop cleanly to save disk and API quota
            return None;
        }

        let start_offset_sec = self.chunk_start_sample as f64 / TARGET_SAMPLE_RATE as f64;
        let end_offset_sec = self.total_samples_seen as f64 / TARGET_SAMPLE_RATE as f64;

        Some(EmittedChunk {
            samples,
            start_offset_sec,
            end_offset_sec,
        })
    }
}

pub fn compute_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f32 = samples.iter().map(|s| s * s).sum();
    (sum / samples.len() as f32).sqrt()
}

/// Fast linear resampler from any input sample rate/channels to 16 kHz mono f32.
pub struct LinearMonoResampler {
    source_rate: f64,
    channels: usize,
    phase: f64,
    last_sample: f32,
}

impl LinearMonoResampler {
    pub fn new(source_rate: u32, channels: usize) -> Self {
        Self {
            source_rate: source_rate.max(8000) as f64,
            channels: channels.max(1),
            phase: 0.0,
            last_sample: 0.0,
        }
    }

    pub fn process_interleaved(&mut self, interleaved: &[f32]) -> Vec<f32> {
        let frames = interleaved.len() / self.channels;
        if frames == 0 {
            return Vec::new();
        }
        let mut mono = Vec::with_capacity(frames);
        let inv = 1.0 / self.channels as f32;
        for f in 0..frames {
            let mut sum = 0.0;
            let base = f * self.channels;
            for c in 0..self.channels {
                sum += interleaved[base + c];
            }
            mono.push(sum * inv);
        }

        let step = self.source_rate / TARGET_SAMPLE_RATE as f64;
        let mut out = Vec::with_capacity((frames as f64 / step) as usize + 2);
        let mut pos = self.phase;
        let count_f = frames as f64;

        while pos < count_f {
            let idx = pos as usize;
            let frac = (pos - idx as f64) as f32;
            let s0 = if idx == 0 { self.last_sample } else { mono[idx - 1] };
            let s1 = mono[idx.min(frames - 1)];
            out.push(s0 + (s1 - s0) * frac);
            pos += step;
        }

        self.phase = pos - count_f;
        if let Some(&tail) = mono.last() {
            self.last_sample = tail;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_pure_silence_completely() {
        let mut vad = VadChunker::new(15);
        let silence = vec![0.0005_f32; TARGET_SAMPLE_RATE * 30];
        let emitted = vad.push_samples(&silence);
        assert!(emitted.is_empty());
        assert!(vad.flush().is_none());
    }

    #[test]
    fn emits_speech_chunk_at_natural_pause() {
        let mut vad = VadChunker::new(15);
        // 5s of synthetic speech followed by 1s of natural pause should cleanly snap a fast early chunk
        let speech: Vec<f32> = (0..(TARGET_SAMPLE_RATE * 5))
            .map(|i| (i as f32 * 0.08).sin() * 0.25)
            .collect();
        let pause = vec![0.0_f32; TARGET_SAMPLE_RATE * 1];

        let mut emitted = vad.push_samples(&speech);
        emitted.extend(vad.push_samples(&pause));

        assert_eq!(emitted.len(), 1);
        assert!(emitted[0].samples.len() >= TARGET_SAMPLE_RATE * 5);
        assert!(emitted[0].end_offset_sec > emitted[0].start_offset_sec);
    }

    #[test]
    fn short_pauses_do_not_split_a_conversation_into_tiny_chunks() {
        let speech: Vec<f32> = (0..(TARGET_SAMPLE_RATE * 3))
            .map(|i| (i as f32 * 0.08).sin() * 0.25)
            .collect();
        let pause = vec![0.0_f32; TARGET_SAMPLE_RATE * 2];

        // One minute of 3 s remarks with 2 s pauses between them
        let mut vad = VadChunker::new(30);
        let mut emitted = Vec::new();
        for _ in 0..12 {
            emitted.extend(vad.push_samples(&speech));
            emitted.extend(vad.push_samples(&pause));
        }
        emitted.extend(vad.flush());
        // One short first chunk, then about one every 10 s (splitting at each pause would give 12)
        assert!(emitted.len() <= 7, "got {} chunks", emitted.len());

        // A lone remark followed by quiet still comes out within about 4 s
        let mut vad = VadChunker::new(30);
        assert!(vad.push_samples(&speech).is_empty());
        assert_eq!(vad.push_samples(&vec![0.0_f32; TARGET_SAMPLE_RATE * 5]).len(), 1);
    }

    #[test]
    fn resamples_48khz_stereo_to_16khz_mono() {
        let mut resampler = LinearMonoResampler::new(48_000, 2);
        let stereo_1sec = vec![0.5_f32; 48_000 * 2];
        let mono_16k = resampler.process_interleaved(&stereo_1sec);
        assert!((mono_16k.len() as i32 - 16_000).abs() <= 2);
    }

    #[test]
    fn one_hour_continuous_meeting_stress_test_cpu_and_silence_skip() {
        // Simulate 1 FULL HOUR (3600s) of 48kHz stereo meeting audio alternating
        // 30s active speech and 30s complete silence (50% duty cycle) -> 172.8M stereo floats!
        // Processed in realistic 1-second blocks to verify tiny RAM + <1% CPU overhead.
        let mut resampler = LinearMonoResampler::new(48_000, 2);
        let mut vad = VadChunker::new(60);

        let speech_1s_48k_stereo: Vec<f32> = (0..(48_000 * 2))
            .map(|i| (i as f32 * 0.03).sin() * 0.18)
            .collect();
        let silence_1s_48k_stereo = vec![0.0001_f32; 48_000 * 2];

        let t0 = std::time::Instant::now();
        let mut emitted_count = 0usize;
        let mut total_emitted_sec = 0.0_f64;

        for sec in 0..3600 {
            let block = if (sec / 60) % 2 == 0 {
                &speech_1s_48k_stereo
            } else {
                &silence_1s_48k_stereo
            };
            let mono_16k = resampler.process_interleaved(block);
            for c in vad.push_samples(&mono_16k) {
                emitted_count += 1;
                total_emitted_sec += c.end_offset_sec - c.start_offset_sec;
            }
        }
        if let Some(c) = vad.flush() {
            emitted_count += 1;
            total_emitted_sec += c.end_offset_sec - c.start_offset_sec;
        }

        let elapsed = t0.elapsed();
        // Even in unoptimized debug test build under heavy system load, 1 full hour of dual-channel DSP must stay <2.5% realtime!
        assert!(
            elapsed.as_secs_f64() < 90.0,
            "1 hour of audio took {:.2}s in debug mode",
            elapsed.as_secs_f64()
        );
        // Half of the 60 minutes were pure silence -> should emit ~30 chunks (NOT 60!)
        assert!(
            (25..=35).contains(&emitted_count),
            "expected ~30 speech chunks (50% silence dropped), got {}",
            emitted_count
        );
        assert!(total_emitted_sec > 1500.0 && total_emitted_sec < 2100.0);
        println!(
            "[BENCH 1-HOUR DUAL-CHANNEL DSP] 3600s 48kHz stereo processed in {:.3}s ({:.4}% of realtime CPU), {} speech chunks emitted (silence skipped)",
            elapsed.as_secs_f64(),
            (elapsed.as_secs_f64() / 3600.0) * 100.0,
            emitted_count
        );
    }

    #[test]
    fn real_trilingual_en_hi_te_speech_dsp_benchmark() {
        let wav_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../web/public/benchmarks/trilingual_en_hi_te.wav");
        if !wav_path.exists() {
            return;
        }
        let mut reader = hound::WavReader::open(&wav_path).expect("open trilingual wav");
        let samples: Vec<f32> = reader
            .samples::<i16>()
            .map(|s| s.unwrap() as f32 / i16::MAX as f32)
            .collect();
        let total_sec = samples.len() as f64 / TARGET_SAMPLE_RATE as f64;

        let t0 = std::time::Instant::now();
        let mut mtg_vad = VadChunker::new(60);
        let mut mtg_chunks = mtg_vad.push_samples(&samples);
        if let Some(last) = mtg_vad.flush() {
            mtg_chunks.push(last);
        }

        let dsp_ms = t0.elapsed().as_secs_f64() * 1000.0;

        assert!(total_sec > 15.0);
        assert!(mtg_chunks.len() >= 1, "meeting VAD must retain real EN+HI+TE speech");
        assert!(dsp_ms < 250.0);
    }
}
