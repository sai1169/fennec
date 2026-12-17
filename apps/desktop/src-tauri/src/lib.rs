mod audio;
mod dictation;
mod export;
mod google_auth;
mod queue;
#[cfg(target_os = "windows")]
mod windows_native;

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
#[cfg(target_os = "macos")]
use std::sync::OnceLock;
use std::time::Instant;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
#[cfg(target_os = "macos")]
use tauri::menu::{PredefinedMenuItem, SubmenuBuilder};
#[cfg(target_os = "windows")]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::audio::{DesktopAudioController, DictationAudioPayload};
use crate::queue::{ChunkQueueDb, QueuedChunkMeta};

struct AppState {
    audio: DesktopAudioController,
    queue: Arc<ChunkQueueDb>,
    #[cfg(target_os = "macos")]
    _meeting_detector: Option<audio::meeting_detector::MacMeetingDetector>,
    #[cfg(target_os = "windows")]
    _meeting_detector: Option<windows_native::WindowsMeetingDetector>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopPermissionsStatus {
    microphone: String,
    system_audio: String,
    accessibility: String,
    platform: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DictationStatusEvent {
    state: String,
    message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BenchmarkPreChunk {
    index: u32,
    base64_wav: String,
    duration_sec: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SampleSpeechBenchmarkPayload {
    spoken_script: String,
    total_duration_sec: f64,
    raw_wav_base64: String,
    pre_chunks: Vec<BenchmarkPreChunk>,
    tail_wav_base64: String,
    tail_duration_sec: f64,
    meeting_chunks_count: usize,
    local_dsp_ms: u64,
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn generate_sample_speech_benchmark(
    _duration_sec: Option<u32>,
) -> Result<SampleSpeechBenchmarkPayload, String> {
    Err("Auto speech synthesis benchmark uses macOS say; dictate live using the button above.".to_string())
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn generate_sample_speech_benchmark(
    duration_sec: Option<u32>,
) -> Result<SampleSpeechBenchmarkPayload, String> {
    use base64::Engine;
    use std::time::Instant;

    let target_sec = duration_sec.unwrap_or(10);
    let (spoken_script, display_script) = if target_sec >= 90 {
        let base_spoken = "Hey team, let us review the full product roadmap for our personal voice recorder and meeting lifelog. [[slnc 420]] First, on macOS, the native Core Audio tap records both my microphone and everyone else on the call on separate channels without using much CPU. [[slnc 420]] Second, whenever internet drops, compressed speech chunks queue safely in local SQLite on desktop or IndexedDB on mobile, and raw audio files delete automatically the moment transcription succeeds. [[slnc 420]] Third, let us schedule the Windows WASAPI testing for Tuesday at three PM. Actually make it Wednesday at four PM instead so we finish all macOS benchmarks first. [[slnc 420]] Fourth, for mixed English, Hindi, and Telugu conversations, Romanized output keeps technical terms readable while preserving natural phrasing. [[slnc 420]] Finally, once Firebase Spark sync is linked, every meeting brief, action item, and searchable transcript stays available across desktop, web, and Android at zero monthly cost. [[slnc 420]] ";
        let full_spoken = format!(
            "{base_spoken}Let us double check the latency numbers across a two minute monologue. [[slnc 420]] {base_spoken}Please share the updated deployment checklist and action items before five PM today."
        );
        let full_display = full_spoken.replace(" [[slnc 420]]", "");
        (full_spoken, full_display)
    } else {
        let s = "Hey team, tomorrow morning at ten, let us finalize the Firebase sync. [[slnc 420]] Actually make it eleven AM instead, because we need to test Android first. [[slnc 420]] Please share the summary before five PM.".to_string();
        let d = s.replace(" [[slnc 420]]", "");
        (s, d)
    };

    let tmp_id = uuid::Uuid::new_v4();
    let aiff_path = std::env::temp_dir().join(format!("vl_bench_{tmp_id}.aiff"));
    let wav_path = std::env::temp_dir().join(format!("vl_bench_{tmp_id}.wav"));

    #[cfg(target_os = "macos")]
    {
        let rate = if target_sec >= 90 { "170" } else { "195" };
        let s1 = std::process::Command::new("say")
            .args(["-r", rate, "-o", aiff_path.to_str().unwrap(), &spoken_script])
            .status()
            .map_err(|e| format!("Failed invoking macOS say: {e}"))?;
        if !s1.success() {
            return Err("macOS say command failed to synthesize sample speech.".to_string());
        }
        let s2 = std::process::Command::new("afconvert")
            .args([
                "-f",
                "WAVE",
                "-d",
                "LEI16@16000",
                "-c",
                "1",
                aiff_path.to_str().unwrap(),
                wav_path.to_str().unwrap(),
            ])
            .status()
            .map_err(|e| format!("Failed invoking afconvert: {e}"))?;
        let _ = std::fs::remove_file(&aiff_path);
        if !s2.success() {
            return Err("afconvert failed converting sample speech to 16 kHz WAV.".to_string());
        }
    }

    let raw_bytes = std::fs::read(&wav_path)
        .map_err(|e| format!("Failed reading synthesized WAV: {e}"))?;
    let mut reader = hound::WavReader::open(&wav_path)
        .map_err(|e| format!("Failed parsing synthesized WAV: {e}"))?;
    let mut samples: Vec<f32> = reader
        .samples::<i16>()
        .filter_map(|s| s.ok())
        .map(|s| s as f32 / i16::MAX as f32)
        .collect();
    let _ = std::fs::remove_file(&wav_path);

    let trimmed_full = crate::audio::vad_chunker::trim_silence(&samples, 0.0055);
    if !trimmed_full.is_empty() {
        samples = trimmed_full.to_vec();
    }

    let total_duration_sec = samples.len() as f64 / 16_000.0;
    let t0 = Instant::now();
    let mut chunker = crate::audio::vad_chunker::DictationStreamChunker::new();
    let emitted = chunker.push_samples(&samples);
    let tail = chunker.flush();
    let local_dsp_ms = t0.elapsed().as_millis() as u64;

    // Also measure how Meeting VadChunker(60) chunks the exact same speech
    let mut meeting_vad = crate::audio::vad_chunker::VadChunker::new(60);
    let mut meeting_chunks_count = meeting_vad.push_samples(&samples).len();
    if meeting_vad.flush().is_some() {
        meeting_chunks_count += 1;
    }

    let mut pre_chunks = Vec::new();
    for ch in emitted {
        let wav = crate::queue::encode_wav_16k_mono_bytes(&ch.samples)?;
        pre_chunks.push(BenchmarkPreChunk {
            index: ch.index,
            base64_wav: base64::engine::general_purpose::STANDARD.encode(wav),
            duration_sec: ch.duration_sec,
        });
    }

    let (tail_wav_base64, tail_duration_sec) = match tail {
        Some(t) => {
            let wav = crate::queue::encode_wav_16k_mono_bytes(&t.samples)?;
            (
                base64::engine::general_purpose::STANDARD.encode(wav),
                t.duration_sec,
            )
        }
        None => (String::new(), 0.0),
    };

    Ok(SampleSpeechBenchmarkPayload {
        spoken_script: display_script,
        total_duration_sec,
        raw_wav_base64: base64::engine::general_purpose::STANDARD.encode(raw_bytes),
        pre_chunks,
        tail_wav_base64,
        tail_duration_sec,
        meeting_chunks_count,
        local_dsp_ms,
    })
}

#[tauri::command]
fn start_recording(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    capture_system_audio: bool,
    chunk_duration_sec: u32,
    live_stream: Option<bool>,
    initial_offset_sec: Option<f64>,
    initial_chunk_index: Option<u32>,
) -> Result<(), String> {
    state.audio.start_recording(
        app,
        Arc::clone(&state.queue),
        session_id,
        capture_system_audio,
        chunk_duration_sec,
        live_stream.unwrap_or(false),
        initial_offset_sec.unwrap_or(0.0).max(0.0),
        initial_chunk_index.unwrap_or(0),
    )
}

#[tauri::command]
fn stop_recording(state: State<'_, AppState>) -> Result<(), String> {
    state.audio.stop_recording()
}

#[cfg(target_os = "macos")]
static HOTKEY_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

#[cfg(target_os = "macos")]
extern "C" {
    fn fennec_configure_floating_panel(ns_window_ptr: *mut std::ffi::c_void);
    fn fennec_hide_floating_panel(ns_window_ptr: *mut std::ffi::c_void);
    fn fennec_position_floating_panel(
        ns_window_ptr: *mut std::ffi::c_void,
        width: f64,
        height: f64,
        anchor_right_center: bool,
    );
    fn fennec_start_hotkey_tap(cb: extern "C" fn(std::os::raw::c_int));
    fn fennec_set_dictation_trigger(key_code: std::os::raw::c_int, is_modifier: bool, match_iso_grave: bool);
    fn fennec_set_hotkey_capture_paused(paused: bool);
    fn fennec_reset_hotkey_state();
}

#[cfg(target_os = "macos")]
extern "C" fn on_macos_hotkey_action(action: std::os::raw::c_int) {
    let Some(app) = HOTKEY_APP_HANDLE.get() else {
        return;
    };
    let name = match action {
        1 => "start_hold",
        2 => {
            let _ = app.emit(
                "dictation-status",
                DictationStatusEvent {
                    state: "listening".to_string(),
                    message: Some("Hands-free".to_string()),
                },
            );
            "lock_hands_free"
        }
        3 => "stop",
        4 => "cancel",
        _ => return,
    };
    let _ = app.emit("dictation-hotkey-action", name);
}

/// Parses single-key / modifier triggers handled by native macOS `CGEventTap`
/// (with Hold-to-Talk + Double-Tap Hands-Free). Returns `None` for chord combos (`+`)
/// which fall back to `tauri-plugin-global-shortcut`.
#[cfg(target_os = "macos")]
fn parse_macos_trigger_spec(spec: &str) -> Option<(i32, bool, bool)> {
    let trimmed = spec.trim();
    if trimmed.is_empty() || trimmed.contains('+') {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("Key:") {
        return rest.parse::<i32>().ok().map(|c| (c, false, false));
    }
    if let Some(rest) = trimmed.strip_prefix("Mod:") {
        return rest.parse::<i32>().ok().map(|c| (c, true, false));
    }
    match trimmed.to_lowercase().as_str() {
        "backquote" | "grave" | "`" | "₹" | "§" | "belowesc" => Some((50, false, true)),
        "rightoption" | "rightalt" => Some((61, true, false)),
        "leftoption" | "leftalt" => Some((58, true, false)),
        "rightcommand" | "rightmeta" => Some((54, true, false)),
        "leftcommand" | "leftmeta" => Some((55, true, false)),
        "rightcontrol" | "rightctrl" => Some((62, true, false)),
        "leftcontrol" | "leftctrl" => Some((59, true, false)),
        "fn" | "globe" => Some((63, true, false)),
        "capslock" => Some((57, true, false)),
        "f1" => Some((122, false, false)),
        "f2" => Some((120, false, false)),
        "f3" => Some((99, false, false)),
        "f4" => Some((118, false, false)),
        "f5" => Some((96, false, false)),
        "f6" => Some((97, false, false)),
        "f7" => Some((98, false, false)),
        "f8" => Some((100, false, false)),
        "f9" => Some((101, false, false)),
        "f10" => Some((109, false, false)),
        "f11" => Some((103, false, false)),
        "f12" => Some((111, false, false)),
        "f13" => Some((105, false, false)),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OrbRecordingStateEvent {
    is_recording: bool,
    elapsed_sec: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct InjectDictationResult {
    inserted: bool,
    no_textbox: bool,
    needs_accessibility: bool,
    inject_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShortcutRegistrationStatus {
    registered: bool,
    active_dictation_shortcut: String,
    engine: String,
    needs_accessibility: bool,
    warning: Option<String>,
}

fn configure_floating_orb_panel(app: &AppHandle) {
    let Some(pill) = app.get_webview_window("pill") else {
        return;
    };
    #[cfg(target_os = "macos")]
    {
        if let Ok(ns_win) = pill.ns_window() {
            unsafe {
                fennec_configure_floating_panel(ns_win);
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(hwnd) = pill.hwnd() {
            windows_native::configure_floating_orb_hwnd(hwnd.0 as *mut std::ffi::c_void);
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = pill;
    }
}

fn position_corner_orb(app: &AppHandle, width: f64, height: f64, anchor_right_center: bool) {
    let Some(pill) = app.get_webview_window("pill") else {
        return;
    };
    #[cfg(target_os = "macos")]
    {
        if let Ok(ns_win) = pill.ns_window() {
            unsafe {
                fennec_position_floating_panel(ns_win, width, height, anchor_right_center);
            }
            return;
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let (Ok(hwnd), Ok(Some(monitor))) = (pill.hwnd(), pill.primary_monitor()) {
            let scale = monitor.scale_factor();
            let area = monitor.work_area();
            let phys_w = (width * scale).round() as i32;
            let phys_h = (height * scale).round() as i32;
            let margin_right = (14.0 * scale).round() as i32;
            let margin_bottom = (18.0 * scale).round() as i32;
            let x = area.position.x + area.size.width as i32 - phys_w - margin_right;
            let y = if anchor_right_center {
                area.position.y + (area.size.height as i32 - phys_h) / 2
            } else {
                area.position.y + area.size.height as i32 - phys_h - margin_bottom
            };
            windows_native::position_floating_orb_hwnd(
                hwnd.0 as *mut std::ffi::c_void,
                x,
                y,
                phys_w,
                phys_h,
            );
            return;
        }
    }
    let _ = pill.set_size(LogicalSize::new(width, height));
    if let Ok(Some(monitor)) = pill.primary_monitor() {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let area_x = area.position.x as f64 / scale;
        let area_y = area.position.y as f64 / scale;
        let area_w = area.size.width as f64 / scale;
        let area_h = area.size.height as f64 / scale;
        let x = area_x + area_w - width - 16.0;
        let y = if anchor_right_center {
            area_y + (area_h - height) * 0.5
        } else {
            area_y + area_h - height - 20.0
        };
        let _ = pill.set_position(LogicalPosition::new(x, y));
    }
    let _ = pill.show();
}

static CHORD_DICTATING: AtomicBool = AtomicBool::new(false);
static CHORD_PRESS_STARTED_DICT: AtomicBool = AtomicBool::new(false);
static CHORD_PRESSED_AT: Mutex<Option<Instant>> = Mutex::new(None);

fn reset_chord_dictation_state() {
    CHORD_DICTATING.store(false, Ordering::Relaxed);
    CHORD_PRESS_STARTED_DICT.store(false, Ordering::Relaxed);
    if let Ok(mut g) = CHORD_PRESSED_AT.lock() {
        *g = None;
    }
}

fn hide_corner_orb(app: &AppHandle) {
    let Some(pill) = app.get_webview_window("pill") else {
        return;
    };
    #[cfg(target_os = "macos")]
    {
        if let Ok(ns_win) = pill.ns_window() {
            unsafe {
                fennec_hide_floating_panel(ns_win);
            }
            return;
        }
    }
    let _ = pill.hide();
}

#[tauri::command]
fn hide_corner_orb_cmd(app: AppHandle) -> Result<(), String> {
    hide_corner_orb(&app);
    Ok(())
}

#[tauri::command]
fn set_corner_orb_layout(
    app: AppHandle,
    width: f64,
    height: f64,
    anchor_right_center: Option<bool>,
) -> Result<(), String> {
    position_corner_orb(
        &app,
        width.clamp(38.0, 440.0),
        height.clamp(24.0, 260.0),
        anchor_right_center.unwrap_or(false),
    );
    Ok(())
}

#[tauri::command]
fn open_main_window(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    Ok(())
}

#[tauri::command]
fn request_start_meeting(app: AppHandle, app_name: Option<String>) -> Result<(), String> {
    let _ = app.emit("start-meeting-requested", app_name);
    Ok(())
}

#[tauri::command]
fn request_toggle_dictation(app: AppHandle) -> Result<(), String> {
    let _ = app.emit("toggle-dictation-requested", ());
    Ok(())
}

#[tauri::command]
fn request_cancel_dictation(app: AppHandle) -> Result<(), String> {
    let _ = app.emit("cancel-dictation-requested", ());
    Ok(())
}

#[tauri::command]
fn cancel_dictation(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    reset_chord_dictation_state();
    #[cfg(target_os = "macos")]
    unsafe {
        fennec_reset_hotkey_state();
    }
    #[cfg(target_os = "windows")]
    windows_native::reset_hotkey_state();
    let _ = state.audio.stop_dictation();
    let _ = app.emit(
        "dictation-status",
        DictationStatusEvent {
            state: "idle".to_string(),
            message: None,
        },
    );
    hide_corner_orb(&app);
    Ok(())
}

#[tauri::command]
fn set_hotkey_capture_paused(paused: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    unsafe {
        fennec_set_hotkey_capture_paused(paused);
    }
    #[cfg(target_os = "windows")]
    windows_native::set_hotkey_capture_paused(paused);
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = paused;
    Ok(())
}

#[tauri::command]
fn read_clipboard_text() -> Result<String, String> {
    dictation::read_clipboard_text()
}

#[tauri::command]
fn write_clipboard_text(text: String) -> Result<(), String> {
    dictation::write_clipboard_text(&text)
}

#[tauri::command]
fn request_stop_recording(app: AppHandle) -> Result<(), String> {
    let _ = app.emit("toggle-recording-requested", ());
    Ok(())
}

#[tauri::command]
fn sync_orb_recording_state(
    app: AppHandle,
    is_recording: bool,
    elapsed_sec: u64,
) -> Result<(), String> {
    let _ = app.emit(
        "orb-recording-state",
        OrbRecordingStateEvent {
            is_recording,
            elapsed_sec,
        },
    );
    Ok(())
}

#[tauri::command]
fn start_dictation(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    // Doherty threshold (<50ms): reveal floating capsule immediately before audio device warmup
    position_corner_orb(&app, 48.0, 128.0, true);
    let _ = app.emit(
        "dictation-status",
        DictationStatusEvent {
            state: "listening".to_string(),
            message: Some("Listening…".to_string()),
        },
    );
    if let Err(err) = state.audio.start_dictation(app.clone()) {
        let _ = app.emit(
            "dictation-status",
            DictationStatusEvent {
                state: "idle".to_string(),
                message: None,
            },
        );
        hide_corner_orb(&app);
        return Err(err);
    }
    Ok(())
}

#[tauri::command]
fn update_dictation_pill(app: AppHandle, state: String, message: Option<String>) -> Result<(), String> {
    let is_idle = state == "idle";
    let _ = app.emit("dictation-status", DictationStatusEvent { state, message });
    if is_idle {
        hide_corner_orb(&app);
    }
    Ok(())
}

#[tauri::command]
fn stop_dictation(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<DictationAudioPayload>, String> {
    reset_chord_dictation_state();
    #[cfg(target_os = "macos")]
    unsafe {
        fennec_reset_hotkey_state();
    }
    #[cfg(target_os = "windows")]
    windows_native::reset_hotkey_state();
    position_corner_orb(&app, 42.0, 82.0, true);
    let _ = app.emit(
        "dictation-status",
        DictationStatusEvent {
            state: "transcribing".to_string(),
            message: Some("Polishing…".to_string()),
        },
    );
    let payload = state.audio.stop_dictation()?;
    if payload.is_none() {
        let _ = app.emit(
            "dictation-status",
            DictationStatusEvent {
                state: "idle".to_string(),
                message: None,
            },
        );
        hide_corner_orb(&app);
    }
    Ok(payload)
}

#[tauri::command]
fn inject_dictated_text(app: AppHandle, text: String) -> Result<InjectDictationResult, String> {
    // Only reject when macOS positively confirms a non-editable element (e.g. Desktop / Button).
    // Forgiving for Chromium/Electron editors (Chrome, Discord, WhatsApp, Cursor, Slack, Notion).
    if dictation::is_text_input_focused() == Some(false) {
        let _ = dictation::write_clipboard_text(&text);
        position_corner_orb(&app, 372.0, 174.0, false);
        let _ = app.emit(
            "dictation-status",
            DictationStatusEvent {
                state: "no_textbox".to_string(),
                message: Some(text),
            },
        );
        return Ok(InjectDictationResult {
            inserted: false,
            no_textbox: true,
            needs_accessibility: false,
            inject_ms: 0,
        });
    }

    let result = dictation::inject_text_at_cursor(&text);
    match &result {
        Ok(ms) => {
            position_corner_orb(&app, 188.0, 44.0, false);
            let _ = app.emit(
                "dictation-status",
                DictationStatusEvent {
                    state: "done".to_string(),
                    message: Some(format!("Inserted · {ms}ms")),
                },
            );
            let app_clone = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(950));
                let _ = app_clone.emit(
                    "dictation-status",
                    DictationStatusEvent {
                        state: "idle".to_string(),
                        message: None,
                    },
                );
                hide_corner_orb(&app_clone);
            });
            Ok(InjectDictationResult {
                inserted: true,
                no_textbox: false,
                needs_accessibility: false,
                inject_ms: *ms,
            })
        }
        Err(err) => {
            let needs_ax = err == "accessibility_required";
            let _ = dictation::write_clipboard_text(&text);
            position_corner_orb(&app, 384.0, 186.0, false);
            let _ = app.emit(
                "dictation-status",
                DictationStatusEvent {
                    state: if needs_ax {
                        "needs_accessibility".to_string()
                    } else {
                        "no_textbox".to_string()
                    },
                    message: Some(text),
                },
            );
            Ok(InjectDictationResult {
                inserted: false,
                no_textbox: !needs_ax,
                needs_accessibility: needs_ax,
                inject_ms: 0,
            })
        }
    }
}

#[tauri::command]
fn request_accessibility_permission() -> bool {
    dictation::prompt_accessibility_permission()
}

#[tauri::command]
fn list_pending_chunks(state: State<'_, AppState>) -> Result<Vec<QueuedChunkMeta>, String> {
    state.queue.list_pending()
}

#[tauri::command]
fn read_chunk_audio_base64(state: State<'_, AppState>, chunk_id: String) -> Result<String, String> {
    state.queue.read_chunk_audio_base64(&chunk_id)
}

#[tauri::command]
fn complete_chunk(
    state: State<'_, AppState>,
    chunk_id: String,
    delete_audio: bool,
) -> Result<(), String> {
    state.queue.complete_chunk(&chunk_id, delete_audio)
}

#[tauri::command]
fn fail_chunk(state: State<'_, AppState>, chunk_id: String, error: String) -> Result<(), String> {
    state.queue.fail_chunk(&chunk_id, &error)
}

#[tauri::command]
fn append_markdown_line(dir: String, date_str: String, line: String) -> Result<(), String> {
    export::append_markdown_line(&dir, &date_str, &line)
}

#[cfg(target_os = "macos")]
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
}

#[tauri::command]
fn check_permissions() -> DesktopPermissionsStatus {
    let platform = if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    };

    #[cfg(target_os = "macos")]
    let accessibility = if unsafe { AXIsProcessTrusted() } {
        "granted".to_string()
    } else {
        "denied".to_string()
    };

    #[cfg(not(target_os = "macos"))]
    let accessibility = "granted".to_string();

    DesktopPermissionsStatus {
        microphone: "granted".to_string(),
        system_audio: if cfg!(target_os = "macos") {
            "ready".to_string()
        } else {
            "granted".to_string()
        },
        accessibility,
        platform: platform.to_string(),
    }
}

#[tauri::command]
fn is_recording_active(state: State<'_, AppState>) -> bool {
    state.audio.is_recording_flag.load(Ordering::Relaxed)
}

#[tauri::command]
fn consume_bootstrap_config(app: AppHandle) -> Option<String> {
    let dir = app.path().app_data_dir().ok()?;
    let path = dir.join("fennec_import_keys.json");
    if !path.exists() {
        return None;
    }
    let content = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    Some(content)
}

#[tauri::command]
fn set_tray_tooltip(_app: AppHandle, _text: String) -> Result<(), String> {
    // VoiceLog uses the persistent bottom-right Wispr Flow floating orb instead of a top menu bar icon.
    Ok(())
}

#[tauri::command]
fn update_shortcuts(
    app: AppHandle,
    record_shortcut: String,
    dictation_shortcut: String,
) -> Result<ShortcutRegistrationStatus, String> {
    register_shortcuts(&app, &record_shortcut, &dictation_shortcut)
}

fn register_chord_dictation_shortcut(app: &AppHandle, shortcut_str: &str) -> Result<(), String> {
    let gs = app.global_shortcut();
    let dict_sc = shortcut_str
        .parse::<Shortcut>()
        .map_err(|e| format!("Invalid shortcut '{shortcut_str}': {e}"))?;
    gs.on_shortcut(dict_sc, |app_handle, _shortcut, event| match event.state() {
        ShortcutState::Pressed => {
            if !CHORD_DICTATING.load(Ordering::Relaxed) {
                CHORD_DICTATING.store(true, Ordering::Relaxed);
                CHORD_PRESS_STARTED_DICT.store(true, Ordering::Relaxed);
                if let Ok(mut g) = CHORD_PRESSED_AT.lock() {
                    *g = Some(Instant::now());
                }
                let _ = app_handle.emit("dictation-hotkey-action", "start_hold");
            } else {
                CHORD_DICTATING.store(false, Ordering::Relaxed);
                CHORD_PRESS_STARTED_DICT.store(false, Ordering::Relaxed);
                if let Ok(mut g) = CHORD_PRESSED_AT.lock() {
                    *g = None;
                }
                let _ = app_handle.emit("dictation-hotkey-action", "stop");
            }
        }
        ShortcutState::Released => {
            if CHORD_PRESS_STARTED_DICT.swap(false, Ordering::Relaxed) {
                let held_ms = CHORD_PRESSED_AT
                    .lock()
                    .ok()
                    .and_then(|mut g| g.take())
                    .map(|t| t.elapsed().as_millis())
                    .unwrap_or(0);
                if held_ms >= 350 && CHORD_DICTATING.swap(false, Ordering::Relaxed) {
                    let _ = app_handle.emit("dictation-hotkey-action", "stop");
                } else if CHORD_DICTATING.load(Ordering::Relaxed) {
                    // Short tap -> stay recording in hands-free mode until next tap or ✓
                    let _ = app_handle.emit(
                        "dictation-status",
                        DictationStatusEvent {
                            state: "listening".to_string(),
                            message: Some("Hands-free".to_string()),
                        },
                    );
                }
            }
        }
    })
    .map_err(|e| format!("{e}"))
}

fn register_shortcuts(
    app: &AppHandle,
    record_shortcut_str: &str,
    dictation_shortcut_str: &str,
) -> Result<ShortcutRegistrationStatus, String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    if let Ok(rec_sc) = record_shortcut_str.parse::<Shortcut>() {
        let _ = gs.on_shortcut(rec_sc, |app_handle, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                let _ = app_handle.emit("toggle-recording-requested", ());
            }
        });
    }

    #[cfg(target_os = "macos")]
    let ax_trusted = unsafe { AXIsProcessTrusted() };
    #[cfg(not(target_os = "macos"))]
    let ax_trusted = true;

    // Check if dictation trigger is a single key / modifier (handled by native Hold + Double-Tap hook!)
    #[cfg(target_os = "macos")]
    let handled_by_native_hook = if let Some((code, is_mod, match_iso)) =
        parse_macos_trigger_spec(dictation_shortcut_str)
    {
        unsafe {
            fennec_set_dictation_trigger(code, is_mod, match_iso);
        }
        true
    } else {
        unsafe {
            fennec_set_dictation_trigger(-1, false, false);
        }
        false
    };

    #[cfg(target_os = "windows")]
    let handled_by_native_hook = if let Some((vk, is_mod, match_iso)) =
        windows_native::parse_windows_trigger_spec(dictation_shortcut_str)
    {
        windows_native::set_dictation_trigger(vk, is_mod, match_iso);
        true
    } else {
        windows_native::set_dictation_trigger(-1, false, false);
        false
    };

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let handled_by_native_hook = false;

    if handled_by_native_hook {
        return Ok(ShortcutRegistrationStatus {
            registered: ax_trusted,
            active_dictation_shortcut: dictation_shortcut_str.to_string(),
            engine: "native_tap".to_string(),
            needs_accessibility: !ax_trusted,
            warning: if !ax_trusted {
                Some("Enable Accessibility once in System Settings so your single-key trigger & auto-paste work everywhere.".to_string())
            } else {
                None
            },
        });
    }

    // Chord combo (e.g. Alt+Space, CommandOrControl+Shift+Space) -> works globally even before Accessibility!
    // Postel's law: if another app (e.g. ChatGPT / Alfred) already claimed Alt+Space, automatically fall back!
    reset_chord_dictation_state();
    match register_chord_dictation_shortcut(app, dictation_shortcut_str) {
        Ok(()) => Ok(ShortcutRegistrationStatus {
            registered: true,
            active_dictation_shortcut: dictation_shortcut_str.to_string(),
            engine: "global_shortcut".to_string(),
            needs_accessibility: !ax_trusted,
            warning: None,
        }),
        Err(first_err) => {
            let fallback = "CommandOrControl+Shift+Space";
            if dictation_shortcut_str.eq_ignore_ascii_case(fallback) {
                return Ok(ShortcutRegistrationStatus {
                    registered: false,
                    active_dictation_shortcut: dictation_shortcut_str.to_string(),
                    engine: "failed".to_string(),
                    needs_accessibility: !ax_trusted,
                    warning: Some(format!(
                        "Could not claim {dictation_shortcut_str} ({first_err}). Pick another key in Settings."
                    )),
                });
            }
            if register_chord_dictation_shortcut(app, fallback).is_ok() {
                Ok(ShortcutRegistrationStatus {
                    registered: true,
                    active_dictation_shortcut: fallback.to_string(),
                    engine: "global_shortcut".to_string(),
                    needs_accessibility: !ax_trusted,
                    warning: Some(format!(
                        "{dictation_shortcut_str} is already used by another app — switched dictation hotkey to ⌘⇧Space (change anytime in Settings)."
                    )),
                })
            } else {
                Ok(ShortcutRegistrationStatus {
                    registered: false,
                    active_dictation_shortcut: dictation_shortcut_str.to_string(),
                    engine: "failed".to_string(),
                    needs_accessibility: !ax_trusted,
                    warning: Some(format!(
                        "Dictation shortcut {dictation_shortcut_str} could not register ({first_err}). Pick another key in Settings."
                    )),
                })
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .expect("Failed resolving app data dir");
            let queue = Arc::new(
                ChunkQueueDb::open(&app_data_dir)
                    .expect("Failed opening Fennec offline SQLite queue"),
            );

            let audio = DesktopAudioController::default();
            #[cfg(target_os = "macos")]
            let meeting_detector = Some(audio::meeting_detector::MacMeetingDetector::start(
                app.handle().clone(),
                Arc::clone(&audio.is_recording_flag),
            ));
            #[cfg(target_os = "windows")]
            let meeting_detector = Some(windows_native::WindowsMeetingDetector::start(
                app.handle().clone(),
                Arc::clone(&audio.is_recording_flag),
            ));

            app.manage(AppState {
                audio,
                queue,
                #[cfg(any(target_os = "macos", target_os = "windows"))]
                _meeting_detector: meeting_detector,
            });

            // Native macOS Menu with standard Cmd+, (Preferences) + Edit shortcuts (Cmd+C/V/X/A/Z)
            #[cfg(target_os = "macos")]
            {
                let settings_item = MenuItemBuilder::with_id("open_settings", "Settings…")
                    .accelerator("CmdOrCtrl+,")
                    .build(app)?;
                let app_submenu = SubmenuBuilder::new(app, "Fennec")
                    .item(&settings_item)
                    .separator()
                    .hide()
                    .hide_others()
                    .show_all()
                    .separator()
                    .quit()
                    .build()?;
                let edit_submenu = SubmenuBuilder::new(app, "Edit")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;
                let window_submenu = SubmenuBuilder::new(app, "Window")
                    .minimize()
                    .item(&PredefinedMenuItem::close_window(app, None)?)
                    .build()?;
                let menu = MenuBuilder::new(app)
                    .items(&[&app_submenu, &edit_submenu, &window_submenu])
                    .build()?;
                app.set_menu(menu)?;
                app.on_menu_event(|app_handle, event| {
                    if event.id().as_ref() == "open_settings" {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.unminimize();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                        let _ = app_handle.emit("open-settings-requested", ());
                    }
                });
            }

            // Native Windows System Tray icon (so closing the main window hides cleanly to tray + floating orb)
            #[cfg(target_os = "windows")]
            {
                let open_item = MenuItemBuilder::with_id("tray_open", "Open Fennec").build(app)?;
                let rec_item =
                    MenuItemBuilder::with_id("tray_record", "Start / Stop Meeting").build(app)?;
                let dict_item =
                    MenuItemBuilder::with_id("tray_dictate", "Quick Dictate").build(app)?;
                let settings_item =
                    MenuItemBuilder::with_id("tray_settings", "Settings… (Ctrl+,)").build(app)?;
                let quit_item = MenuItemBuilder::with_id("tray_quit", "Quit Fennec").build(app)?;
                let tray_menu = MenuBuilder::new(app)
                    .items(&[&open_item, &rec_item, &dict_item, &settings_item, &quit_item])
                    .build()?;
                let mut tray_builder = TrayIconBuilder::new()
                    .tooltip("Fennec — Meetings & Dictation")
                    .menu(&tray_menu)
                    .on_menu_event(|app_handle, event| match event.id().as_ref() {
                        "tray_open" => {
                            if let Some(win) = app_handle.get_webview_window("main") {
                                let _ = win.unminimize();
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                        "tray_record" => {
                            let _ = app_handle.emit("toggle-recording-requested", ());
                        }
                        "tray_dictate" => {
                            let _ = app_handle.emit("toggle-dictation-requested", ());
                        }
                        "tray_settings" => {
                            if let Some(win) = app_handle.get_webview_window("main") {
                                let _ = win.unminimize();
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                            let _ = app_handle.emit("open-settings-requested", ());
                        }
                        "tray_quit" => {
                            app_handle.exit(0);
                        }
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            let app_handle = tray.app_handle();
                            if let Some(win) = app_handle.get_webview_window("main") {
                                let _ = win.unminimize();
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                    });
                if let Some(icon) = app.default_window_icon() {
                    tray_builder = tray_builder.icon(icon.clone());
                }
                let _ = tray_builder.build(app)?;
            }

            // Convert floating pill into a true transparent non-activating panel/overlay, hidden until dictation!
            configure_floating_orb_panel(app.handle());
            hide_corner_orb(app.handle());

            // Start native OS low-level hook for optional single-key Hold + Double-Tap triggers
            #[cfg(target_os = "macos")]
            {
                let _ = HOTKEY_APP_HANDLE.set(app.handle().clone());
                unsafe {
                    fennec_start_hotkey_tap(on_macos_hotkey_action);
                }
            }
            #[cfg(target_os = "windows")]
            {
                windows_native::start_hotkey_hook(app.handle().clone());
            }
            // Default to Option+Space / Alt+Space (works globally out-of-the-box without requiring Accessibility!)
            let _ = register_shortcuts(app.handle(), "CommandOrControl+Shift+R", "Alt+Space");
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the main dashboard hides it to background so the bottom-right orb stays active!
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            start_recording,
            stop_recording,
            start_dictation,
            update_dictation_pill,
            stop_dictation,
            cancel_dictation,
            set_hotkey_capture_paused,
            generate_sample_speech_benchmark,
            inject_dictated_text,
            request_accessibility_permission,
            read_clipboard_text,
            write_clipboard_text,
            set_corner_orb_layout,
            hide_corner_orb_cmd,
            open_main_window,
            request_start_meeting,
            request_toggle_dictation,
            request_cancel_dictation,
            request_stop_recording,
            sync_orb_recording_state,
            list_pending_chunks,
            read_chunk_audio_base64,
            complete_chunk,
            fail_chunk,
            append_markdown_line,
            check_permissions,
            is_recording_active,
            consume_bootstrap_config,
            google_auth::start_google_auth_loopback,
            set_tray_tooltip,
            update_shortcuts,
        ])
        .run(tauri::generate_context!())
        .expect("error while running VoiceLog desktop application");
}

#[cfg(all(test, target_os = "macos"))]
mod bench_tests {
    use super::*;

    #[test]
    fn real_10s_and_2min_speech_benchmarks_run_cleanly() {
        let b10 = generate_sample_speech_benchmark(Some(10)).expect("10s benchmark");
        println!(
            "[10S BENCH] total={:.2}s | pre_chunks={} | tail={:.2}s | meeting_60s_chunks={} | dsp={}ms",
            b10.total_duration_sec,
            b10.pre_chunks.len(),
            b10.tail_duration_sec,
            b10.meeting_chunks_count,
            b10.local_dsp_ms
        );
        assert!(b10.total_duration_sec > 7.0);
        assert!(b10.pre_chunks.len() >= 1);

        let b120 = generate_sample_speech_benchmark(Some(120)).expect("2m benchmark");
        println!(
            "[2M BENCH] total={:.2}s | pre_chunks={} (adaptive RPM-safe) | tail={:.2}s | meeting_60s_chunks={} | dsp={}ms",
            b120.total_duration_sec,
            b120.pre_chunks.len(),
            b120.tail_duration_sec,
            b120.meeting_chunks_count,
            b120.local_dsp_ms
        );
        assert!(b120.total_duration_sec > 80.0);
        assert!(b120.pre_chunks.len() >= 8 && b120.pre_chunks.len() <= 28);
        assert!(b120.meeting_chunks_count >= 2);
    }
}
