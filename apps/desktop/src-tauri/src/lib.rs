mod audio;
mod dictation;
mod export;
mod google_auth;
mod meeting_files;
mod queue;
mod updates;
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

// Runs off the main thread, so the window stays usable while macOS shows a permission prompt
#[tauri::command(async)]
fn start_recording(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    capture_system_audio: bool,
    chunk_duration_sec: u32,
    live_stream: Option<bool>,
    live_preview: Option<bool>,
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
        live_preview.unwrap_or(false),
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
    fn fennec_set_hands_free(on: bool);
    fn fennec_stay_responsive();
    fn fennec_bar_set_callback(cb: extern "C" fn(std::os::raw::c_int));
    fn fennec_bar_listening(hands_free: bool);
    fn fennec_bar_working();
    fn fennec_bar_hide();
    fn fennec_bar_text(utf8: *const std::os::raw::c_char);
    fn fennec_bar_message(utf8: *const std::os::raw::c_char, action: *const std::os::raw::c_char, seconds: f64);
}

/// The voice key was pressed. Runs on a background thread, straight from the keyboard.
#[cfg(target_os = "macos")]
extern "C" fn on_macos_hotkey_action(action: std::os::raw::c_int) {
    let Some(app) = HOTKEY_APP_HANDLE.get() else {
        return;
    };
    match action {
        1 => {
            // The app opens its speech connection while the microphone starts here, so neither waits
            // for the other.
            let _ = app.emit("dictation-hotkey-action", "start_hold");
            let state: State<'_, AppState> = app.state();
            if let Err(err) = state.audio.start_dictation(app.clone()) {
                unsafe { fennec_reset_hotkey_state() };
                bar_message(&err, "", 5.0);
                let _ = app.emit("dictation-hotkey-action", "cancel");
            }
        }
        2 => {
            let _ = app.emit("dictation-hotkey-action", "lock_hands_free");
        }
        3 => {
            let _ = app.emit("dictation-hotkey-action", "stop");
        }
        4 => {
            let _ = app.emit("dictation-hotkey-action", "cancel");
            let state: State<'_, AppState> = app.state();
            let _ = state.audio.stop_dictation();
        }
        _ => {}
    }
}

/// A button on the voice bar was pressed.
#[cfg(target_os = "macos")]
extern "C" fn on_bar_button(action: std::os::raw::c_int) {
    match action {
        3 => unsafe {
            fennec_set_hands_free(false);
            fennec_bar_working();
        },
        4 => unsafe {
            fennec_set_hands_free(false);
            fennec_bar_hide();
        },
        _ => {
            dictation::prompt_accessibility_permission();
            return;
        }
    }
    std::thread::spawn(move || on_macos_hotkey_action(action));
}

#[cfg(target_os = "macos")]
fn bar_message(text: &str, action: &str, seconds: f64) {
    let (Ok(text), Ok(action)) = (std::ffi::CString::new(text), std::ffi::CString::new(action)) else {
        return;
    };
    unsafe { fennec_bar_message(text.as_ptr(), action.as_ptr(), seconds) };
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

#[tauri::command(async)]
fn cancel_dictation(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    reset_chord_dictation_state();
    #[cfg(target_os = "macos")]
    unsafe {
        fennec_reset_hotkey_state();
        fennec_bar_hide();
    }
    #[cfg(target_os = "windows")]
    windows_native::reset_hotkey_state();
    let _ = state.audio.stop_dictation();
    show_pill_status(&app, "idle", None);
    Ok(())
}

/// Shows words while they are being spoken.
#[tauri::command]
fn set_dictation_preview(text: String) {
    #[cfg(target_os = "macos")]
    if let Ok(text) = std::ffi::CString::new(text) {
        unsafe { fennec_bar_text(text.as_ptr()) };
    }
    #[cfg(not(target_os = "macos"))]
    let _ = text;
}

/// A short note where the voice bar is, for example when there was nothing to type.
#[tauri::command]
fn show_dictation_message(app: AppHandle, text: String) {
    #[cfg(target_os = "macos")]
    {
        let _ = &app;
        unsafe { fennec_reset_hotkey_state() };
        bar_message(&text, "", 3.0);
    }
    #[cfg(not(target_os = "macos"))]
    show_pill_status(&app, "error", Some(text));
}

/// Windows and Linux draw the voice bar in a small web window; macOS draws it natively.
fn show_pill_status(app: &AppHandle, state: &str, message: Option<String>) {
    let _ = app.emit("dictation-status", DictationStatusEvent { state: state.to_string(), message });
    if state == "idle" && !cfg!(target_os = "macos") {
        hide_corner_orb(app);
    }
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

/// Starts dictation from a button or a key combination. The voice key starts the microphone itself, in
/// which case this finds it already running.
#[tauri::command(async)]
fn start_dictation(app: AppHandle, state: State<'_, AppState>, hands_free: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if hands_free {
        unsafe {
            fennec_set_hands_free(true);
            fennec_bar_listening(true);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = hands_free;
        position_corner_orb(&app, 48.0, 128.0, true);
        show_pill_status(&app, "listening", Some("Listening…".to_string()));
    }
    if let Err(err) = state.audio.start_dictation(app.clone()) {
        #[cfg(target_os = "macos")]
        unsafe {
            fennec_reset_hotkey_state();
        }
        show_pill_status(&app, "idle", None);
        return Err(err);
    }
    Ok(())
}

#[tauri::command]
fn update_dictation_pill(app: AppHandle, state: String, message: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if state == "idle" {
        unsafe { fennec_bar_hide() };
    }
    show_pill_status(&app, &state, message);
    Ok(())
}

#[tauri::command(async)]
fn stop_dictation(app: AppHandle, state: State<'_, AppState>) -> Result<Option<DictationAudioPayload>, String> {
    reset_chord_dictation_state();
    #[cfg(target_os = "macos")]
    unsafe {
        fennec_reset_hotkey_state();
        fennec_bar_working();
    }
    #[cfg(target_os = "windows")]
    windows_native::reset_hotkey_state();
    #[cfg(not(target_os = "macos"))]
    {
        position_corner_orb(&app, 42.0, 82.0, true);
        show_pill_status(&app, "transcribing", None);
    }
    let payload = state.audio.stop_dictation()?;
    if payload.is_none() {
        #[cfg(target_os = "macos")]
        unsafe {
            fennec_bar_hide();
        }
        show_pill_status(&app, "idle", None);
    }
    Ok(payload)
}

/// Types the text where the cursor is.
#[tauri::command(async)]
fn inject_dictated_text(app: AppHandle, text: String) -> Result<InjectDictationResult, String> {
    let started = Instant::now();
    let outcome = dictation::insert_text(&text);
    let inserted = outcome == Ok(dictation::Insert::Pasted);
    let needs_accessibility = outcome == Ok(dictation::Insert::NeedsAccessibility);

    #[cfg(target_os = "macos")]
    {
        let _ = &app;
        match &outcome {
            Ok(dictation::Insert::Pasted) => unsafe { fennec_bar_hide() },
            Ok(dictation::Insert::NeedsAccessibility) => {
                bar_message("Copied. Let Fennec type for you:", "Allow", 12.0)
            }
            _ => bar_message("Copied. Press ⌘V where you want it.", "", 4.0),
        }
    }
    #[cfg(not(target_os = "macos"))]
    if inserted {
        position_corner_orb(&app, 188.0, 44.0, false);
        show_pill_status(&app, "done", Some("Inserted".to_string()));
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(700));
            show_pill_status(&app, "idle", None);
        });
    } else {
        position_corner_orb(&app, 372.0, 174.0, false);
        show_pill_status(&app, "no_textbox", Some(text));
    }

    Ok(InjectDictationResult {
        inserted,
        no_textbox: !inserted && !needs_accessibility,
        needs_accessibility,
        inject_ms: started.elapsed().as_millis() as u64,
    })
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
    keep_audio: Option<bool>,
) -> Result<(), String> {
    if keep_audio.unwrap_or(false) {
        return state.queue.complete_chunk_keeping_audio(&chunk_id);
    }
    state.queue.complete_chunk(&chunk_id, delete_audio)
}

fn raw_body(request: &tauri::ipc::Request<'_>) -> Result<Vec<u8>, String> {
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(bytes.clone()),
        tauri::ipc::InvokeBody::Json(value) => {
            serde_json::from_value(value.clone()).map_err(|e| format!("Expected file bytes: {e}"))
        }
    }
}

/// Header values are percent-encoded because meeting titles can contain any language.
fn header_text(request: &tauri::ipc::Request<'_>, name: &str) -> Result<String, String> {
    let raw = request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| format!("Missing {name}."))?;
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = (bytes[i] == b'%')
            .then(|| raw.get(i + 1..i + 3))
            .flatten()
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        match hex {
            Some(b) => {
                out.push(b);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| format!("Invalid {name}."))
}

/// Saves a file to Downloads in parts. The first call (no `x-path`) creates it and returns its path.
#[tauri::command]
fn save_download_part(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let bytes = raw_body(&request)?;
    let dir = app
        .path()
        .download_dir()
        .map_err(|e| format!("Could not find your Downloads folder: {e}"))?;
    let path = match header_text(&request, "x-path") {
        Ok(existing) => {
            let path = std::path::PathBuf::from(existing);
            if path.parent() != Some(dir.as_path()) {
                return Err("Downloads can only be saved to the Downloads folder.".to_string());
            }
            meeting_files::append(&path, &bytes, false)?;
            path
        }
        Err(_) => {
            let path = meeting_files::unique_path(&dir, &header_text(&request, "x-name")?)?;
            meeting_files::append(&path, &bytes, true)?;
            path
        }
    };
    Ok(path.to_string_lossy().to_string())
}

/// Compresses one .wav held in memory to .m4a, about a tenth of the size. Empty if it cannot.
#[tauri::command]
async fn compress_audio(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let bytes = raw_body(&request)?;
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    let packed = tauri::async_runtime::spawn_blocking(move || queue::compress_wav_bytes(&dir, &bytes))
        .await
        .map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(packed.unwrap_or_default()))
}

/// Turns a downloaded .wav into a much smaller .m4a. Returns the original path if it cannot.
#[tauri::command]
async fn compress_download(app: AppHandle, path: String) -> Result<String, String> {
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    let wav = std::path::PathBuf::from(&path);
    if wav.parent() != Some(dir.as_path()) {
        return Err("Only files in Downloads can be compressed.".to_string());
    }
    let name = wav.with_extension("m4a");
    let name = name.file_name().and_then(|n| n.to_str()).unwrap_or("meeting.m4a");
    let out = meeting_files::unique_path(&dir, name)?;
    let result = tauri::async_runtime::spawn_blocking(move || queue::compress_wav(&wav, &out, "48000"))
        .await
        .map_err(|e| e.to_string())?;
    Ok(result.0.to_string_lossy().to_string())
}

#[tauri::command]
fn keep_meeting_audio_file(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let session = header_text(&request, "x-session")?;
    let name = header_text(&request, "x-name")?;
    meeting_files::write_session_file(&base, &session, &name, &raw_body(&request)?).map(|_| ())
}

#[tauri::command]
fn delete_meeting_audio_files(app: AppHandle, session_id: String) -> Result<(), String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    meeting_files::delete_session_files(&base, &session_id)
}

/// Shows a downloaded file, or a meeting's audio folder, in Finder / Explorer.
#[tauri::command]
fn reveal_in_folder(
    app: AppHandle,
    path: Option<String>,
    session_id: Option<String>,
) -> Result<(), String> {
    let target = match (path, session_id) {
        (Some(p), _) => {
            let p = std::path::PathBuf::from(p);
            let downloads = app.path().download_dir().map_err(|e| e.to_string())?;
            if p.parent() != Some(downloads.as_path()) {
                return Err("Only files in Downloads can be shown.".to_string());
            }
            p
        }
        (None, Some(id)) => {
            let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
            meeting_files::session_dir(&base, &id)?
        }
        _ => return Err("Nothing to show.".to_string()),
    };
    if !target.exists() {
        return Err("No audio files are saved for this meeting on this computer yet.".to_string());
    }
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("/usr/bin/open").arg("-R").arg(&target).spawn();
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("explorer")
        .arg(format!("/select,{}", target.display()))
        .spawn();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let result = std::process::Command::new("xdg-open").arg(&target).spawn();
    result.map(|_| ()).map_err(|e| format!("Could not open the folder: {e}"))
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
            warning: None,
        });
    }

    reset_chord_dictation_state();
    // Voice typing is switched off
    if dictation_shortcut_str.trim().is_empty() {
        return Ok(ShortcutRegistrationStatus {
            registered: false,
            active_dictation_shortcut: String::new(),
            engine: "off".to_string(),
            needs_accessibility: false,
            warning: None,
        });
    }

    // Chord combo (e.g. Alt+Space, CommandOrControl+Shift+Space) -> works globally even before Accessibility!
    // Postel's law: if another app (e.g. ChatGPT / Alfred) already claimed Alt+Space, automatically fall back!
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
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::Downloaded::default())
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

            // After an update that ran by itself, the window stays closed if it was closed before
            if !std::env::args().any(|a| a == updates::IN_BACKGROUND) {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                }
            }

            // Convert floating pill into a true transparent non-activating panel/overlay, hidden until dictation!
            configure_floating_orb_panel(app.handle());
            hide_corner_orb(app.handle());

            // Start native OS low-level hook for optional single-key Hold + Double-Tap triggers
            #[cfg(target_os = "macos")]
            {
                let _ = HOTKEY_APP_HANDLE.set(app.handle().clone());
                unsafe {
                    fennec_stay_responsive();
                    fennec_bar_set_callback(on_bar_button);
                    fennec_start_hotkey_tap(on_macos_hotkey_action);
                }
            }
            #[cfg(target_os = "windows")]
            {
                windows_native::start_hotkey_hook(app.handle().clone());
            }
            // The app sends the user's own choice as soon as it has loaded
            let voice_key = if cfg!(target_os = "macos") { "Fn" } else { "Alt+Space" };
            let _ = register_shortcuts(app.handle(), "CommandOrControl+Shift+R", voice_key);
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
            updates::check_update,
            updates::install_update,
            updates::idle_seconds,
            start_recording,
            stop_recording,
            start_dictation,
            update_dictation_pill,
            set_dictation_preview,
            show_dictation_message,
            stop_dictation,
            cancel_dictation,
            set_hotkey_capture_paused,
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
            save_download_part,
            compress_download,
            compress_audio,
            keep_meeting_audio_file,
            delete_meeting_audio_files,
            reveal_in_folder,
            append_markdown_line,
            check_permissions,
            is_recording_active,
            consume_bootstrap_config,
            google_auth::start_google_auth_loopback,
            set_tray_tooltip,
            update_shortcuts,
        ])
        .build(tauri::generate_context!())
        .expect("error while starting Fennec")
        .run(|_app, _event| {
            // Clicking the Dock icon brings back a closed window
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                let _ = open_main_window(_app.clone());
            }
        });
}
