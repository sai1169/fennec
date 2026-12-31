#![cfg(target_os = "windows")]

use serde::Serialize;
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use windows_sys::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    REG_QWORD,
};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, VK_CAPITAL, VK_CONTROL, VK_ESCAPE, VK_F1, VK_F10, VK_F11, VK_F12, VK_F13,
    VK_F2, VK_F3, VK_F4, VK_F5, VK_F6, VK_F7, VK_F8, VK_F9, VK_LCONTROL, VK_LMENU, VK_LWIN,
    VK_MENU, VK_OEM_3, VK_OEM_5, VK_OEM_8, VK_RCONTROL, VK_RMENU, VK_RWIN, VK_SHIFT,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, EnumWindows, GetForegroundWindow, GetMessageW, GetWindowLongPtrW,
    GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, SetWindowLongPtrW, SetWindowPos,
    SetWindowsHookExW, UnhookWindowsHookEx, GWL_EXSTYLE, HHOOK, HWND_TOPMOST, KBDLLHOOKSTRUCT, MSG,
    SWP_NOACTIVATE, SWP_SHOWWINDOW, WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN,
    WM_SYSKEYUP, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
};

// ============================================================================
// 1. Non-Activating Transparent Topmost Floating Orb Window (Wispr Flow Style)
// ============================================================================

/// Applies `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST` to the floating pill HWND
/// so it floats cleanly above all Windows apps without stealing focus or appearing in Alt+Tab.
pub fn configure_floating_orb_hwnd(hwnd: *mut std::ffi::c_void) {
    if hwnd.is_null() {
        return;
    }
    let hwnd = hwnd as HWND;
    unsafe {
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let next_style =
            ex_style | (WS_EX_NOACTIVATE as isize) | (WS_EX_TOOLWINDOW as isize) | (WS_EX_TOPMOST as isize);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_style);
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOACTIVATE | SWP_SHOWWINDOW | 0x0001 | 0x0002, // SWP_NOSIZE | SWP_NOMOVE
        );
    }
}

/// Repositions the floating pill on Windows without activating or stealing cursor focus.
pub fn position_floating_orb_hwnd(
    hwnd: *mut std::ffi::c_void,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) {
    if hwnd.is_null() {
        return;
    }
    let hwnd = hwnd as HWND;
    unsafe {
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            x,
            y,
            width,
            height,
            SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }
}

// ============================================================================
// 2. Fast Frontmost App Detection (<0.1ms) for App-Aware Dictation Styles
// ============================================================================

pub fn get_frontmost_app_name() -> Option<String> {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return None;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || pid == std::process::id() {
            return None;
        }
        let proc_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if proc_handle.is_null() {
            return None;
        }
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(proc_handle, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(proc_handle);
        if ok == 0 || len == 0 {
            return None;
        }
        let path_str = OsString::from_wide(&buf[..len as usize])
            .to_string_lossy()
            .into_owned();
        let exe = path_str
            .rsplit(['\\', '/'])
            .next()
            .unwrap_or("")
            .trim_end_matches(".exe")
            .trim_end_matches(".EXE");

        map_windows_exe_to_app_name(exe)
    }
}

fn map_windows_exe_to_app_name(exe: &str) -> Option<String> {
    let low = exe.to_lowercase();
    if low.is_empty()
        || low.contains("voicelog")
        || low.contains("fennec")
        || low == "explorer"
        || low == "shellexperiencehost"
        || low == "searchhost"
    {
        return None;
    }
    let friendly = match low.as_str() {
        "chrome" => "Google Chrome",
        "msedge" => "Microsoft Edge",
        "brave" => "Brave",
        "firefox" => "Firefox",
        "arc" => "Arc",
        "code" | "code - insiders" => "Visual Studio Code",
        "cursor" => "Cursor",
        "windsurf" => "Windsurf",
        "windowsterminal" | "wt" | "powershell" | "pwsh" | "cmd" => "Terminal",
        "whatsapp" | "whatsapp.root" => "WhatsApp",
        "discord" => "Discord",
        "slack" => "Slack",
        "ms-teams" | "teams" => "Microsoft Teams",
        "zoom" => "Zoom",
        "telegram" => "Telegram",
        "outlook" | "olk" => "Outlook",
        "thunderbird" => "Mail",
        "notion" => "Notion",
        "obsidian" => "Obsidian",
        "winword" => "Microsoft Word",
        "notepad" => "Notepad",
        _ => return Some(exe.to_string()),
    };
    Some(friendly.to_string())
}

// ============================================================================
// 3. Native Windows WH_KEYBOARD_LL Hold-to-Talk + Double-Tap Hands-Free Engine
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HkState {
    Idle,
    Holding,
    WaitSecondTap,
    HandsFreePress2,
    HandsFree,
}

struct HotkeyStateMachine {
    state: HkState,
    press_down_at: Instant,
    tap_generation: u64,
    key_currently_down: bool,
}

static WIN_HOTKEY_APP: OnceLock<AppHandle> = OnceLock::new();
static WIN_TRIGGER_VK: AtomicI32 = AtomicI32::new(VK_OEM_3 as i32); // Default: key below Esc (` / ~)
static WIN_TRIGGER_IS_MOD: AtomicBool = AtomicBool::new(false);
static WIN_TRIGGER_MATCH_ISO: AtomicBool = AtomicBool::new(true);
static WIN_TRIGGER_PAUSED: AtomicBool = AtomicBool::new(false);
static WIN_HK_STATE: OnceLock<Mutex<HotkeyStateMachine>> = OnceLock::new();

fn hk_state() -> &'static Mutex<HotkeyStateMachine> {
    WIN_HK_STATE.get_or_init(|| {
        Mutex::new(HotkeyStateMachine {
            state: HkState::Idle,
            press_down_at: Instant::now(),
            tap_generation: 0,
            key_currently_down: false,
        })
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WinDictationStatusEvent {
    state: String,
    message: Option<String>,
}

fn emit_win_hotkey_action(action: &'static str) {
    let Some(app) = WIN_HOTKEY_APP.get() else {
        return;
    };
    if action == "lock_hands_free" {
        let _ = app.emit(
            "dictation-status",
            WinDictationStatusEvent {
                state: "listening".to_string(),
                message: Some("Hands-free".to_string()),
            },
        );
    }
    let _ = app.emit("dictation-hotkey-action", action);
}

/// Maps Fennec's cross-platform trigger spec (same syntax as macOS) into a Windows Virtual-Key code.
/// Returns `Some((vk, is_modifier, match_iso_grave))` for single-key triggers, or `None` for chord combos (`+`).
pub fn parse_windows_trigger_spec(spec: &str) -> Option<(i32, bool, bool)> {
    let trimmed = spec.trim();
    if trimmed.is_empty() || trimmed.contains('+') {
        return None;
    }
    match trimmed.to_lowercase().as_str() {
        "backquote" | "grave" | "`" | "₹" | "§" | "belowesc" => {
            Some((VK_OEM_3 as i32, false, true))
        }
        "rightoption" | "rightalt" => Some((VK_RMENU as i32, true, false)),
        "leftoption" | "leftalt" => Some((VK_LMENU as i32, true, false)),
        "rightcommand" | "rightmeta" | "rightwin" => Some((VK_RWIN as i32, true, false)),
        "leftcommand" | "leftmeta" | "leftwin" => Some((VK_LWIN as i32, true, false)),
        "rightcontrol" | "rightctrl" => Some((VK_RCONTROL as i32, true, false)),
        "leftcontrol" | "leftctrl" => Some((VK_LCONTROL as i32, true, false)),
        "capslock" => Some((VK_CAPITAL as i32, true, false)),
        "f1" => Some((VK_F1 as i32, false, false)),
        "f2" => Some((VK_F2 as i32, false, false)),
        "f3" => Some((VK_F3 as i32, false, false)),
        "f4" => Some((VK_F4 as i32, false, false)),
        "f5" => Some((VK_F5 as i32, false, false)),
        "f6" => Some((VK_F6 as i32, false, false)),
        "f7" => Some((VK_F7 as i32, false, false)),
        "f8" => Some((VK_F8 as i32, false, false)),
        "f9" => Some((VK_F9 as i32, false, false)),
        "f10" => Some((VK_F10 as i32, false, false)),
        "f11" => Some((VK_F11 as i32, false, false)),
        "f12" => Some((VK_F12 as i32, false, false)),
        "f13" => Some((VK_F13 as i32, false, false)),
        _ => None,
    }
}

pub fn set_dictation_trigger(vk: i32, is_modifier: bool, match_iso_grave: bool) {
    WIN_TRIGGER_VK.store(vk, Ordering::Relaxed);
    WIN_TRIGGER_IS_MOD.store(is_modifier, Ordering::Relaxed);
    WIN_TRIGGER_MATCH_ISO.store(match_iso_grave, Ordering::Relaxed);
    reset_hotkey_state();
}

pub fn set_hotkey_capture_paused(paused: bool) {
    WIN_TRIGGER_PAUSED.store(paused, Ordering::Relaxed);
}

pub fn reset_hotkey_state() {
    if let Ok(mut guard) = hk_state().lock() {
        guard.state = HkState::Idle;
        guard.key_currently_down = false;
        guard.tap_generation = guard.tap_generation.wrapping_add(1);
    }
}

fn matches_win_vk(vk: u32) -> bool {
    let target = WIN_TRIGGER_VK.load(Ordering::Relaxed);
    if target < 0 {
        return false;
    }
    if vk as i32 == target {
        return true;
    }
    if !WIN_TRIGGER_IS_MOD.load(Ordering::Relaxed)
        && WIN_TRIGGER_MATCH_ISO.load(Ordering::Relaxed)
        && target == VK_OEM_3 as i32
        && (vk == VK_OEM_5 as u32 || vk == VK_OEM_8 as u32)
    {
        return true;
    }
    false
}

fn any_other_modifier_held() -> bool {
    unsafe {
        (GetAsyncKeyState(VK_CONTROL as i32) as u16 & 0x8000) != 0
            || (GetAsyncKeyState(VK_MENU as i32) as u16 & 0x8000) != 0
            || (GetAsyncKeyState(VK_SHIFT as i32) as u16 & 0x8000) != 0
            || (GetAsyncKeyState(VK_LWIN as i32) as u16 & 0x8000) != 0
            || (GetAsyncKeyState(VK_RWIN as i32) as u16 & 0x8000) != 0
    }
}

fn handle_win_trigger_down() {
    let action = {
        let Ok(mut guard) = hk_state().lock() else {
            return;
        };
        if guard.key_currently_down {
            return; // Ignore key auto-repeat
        }
        guard.key_currently_down = true;
        match guard.state {
            HkState::Idle => {
                guard.state = HkState::Holding;
                guard.press_down_at = Instant::now();
                guard.tap_generation = guard.tap_generation.wrapping_add(1);
                Some("start_hold")
            }
            HkState::WaitSecondTap => {
                guard.state = HkState::HandsFreePress2;
                guard.tap_generation = guard.tap_generation.wrapping_add(1);
                Some("lock_hands_free")
            }
            HkState::HandsFree => {
                guard.state = HkState::Idle;
                guard.tap_generation = guard.tap_generation.wrapping_add(1);
                Some("stop")
            }
            _ => None,
        }
    };
    if let Some(act) = action {
        thread::spawn(move || emit_win_hotkey_action(act));
    }
}

fn handle_win_trigger_up() {
    let mut spawn_wait_gen: Option<u64> = None;
    let action = {
        let Ok(mut guard) = hk_state().lock() else {
            return;
        };
        guard.key_currently_down = false;
        match guard.state {
            HkState::Holding => {
                let held_ms = guard.press_down_at.elapsed().as_millis();
                if held_ms >= 280 {
                    guard.state = HkState::Idle;
                    guard.tap_generation = guard.tap_generation.wrapping_add(1);
                    Some("stop")
                } else {
                    guard.state = HkState::WaitSecondTap;
                    guard.tap_generation = guard.tap_generation.wrapping_add(1);
                    spawn_wait_gen = Some(guard.tap_generation);
                    None
                }
            }
            HkState::HandsFreePress2 => {
                guard.state = HkState::HandsFree;
                None
            }
            _ => None,
        }
    };

    if let Some(act) = action {
        thread::spawn(move || emit_win_hotkey_action(act));
    }
    if let Some(my_gen) = spawn_wait_gen {
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(360));
            let should_cancel = {
                let Ok(mut guard) = hk_state().lock() else {
                    return;
                };
                if guard.state == HkState::WaitSecondTap && guard.tap_generation == my_gen {
                    guard.state = HkState::Idle;
                    true
                } else {
                    false
                }
            };
            if should_cancel {
                emit_win_hotkey_action("cancel");
            }
        });
    }
}

unsafe extern "system" fn ll_keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && !WIN_TRIGGER_PAUSED.load(Ordering::Relaxed) && WIN_TRIGGER_VK.load(Ordering::Relaxed) >= 0 {
        let kb = &*(lparam as *const KBDLLHOOKSTRUCT);
        let msg = wparam as u32;
        let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
        let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;

        // Pressing Escape while in hands-free mode cancels dictation cleanly
        if is_down && kb.vkCode == VK_ESCAPE as u32 {
            let canceled = if let Ok(mut guard) = hk_state().lock() {
                if guard.state == HkState::HandsFree {
                    guard.state = HkState::Idle;
                    guard.tap_generation = guard.tap_generation.wrapping_add(1);
                    true
                } else {
                    false
                }
            } else {
                false
            };
            if canceled {
                thread::spawn(|| emit_win_hotkey_action("cancel"));
                return 1;
            }
        }

        if matches_win_vk(kb.vkCode) {
            let is_mod = WIN_TRIGGER_IS_MOD.load(Ordering::Relaxed);
            // For regular keys (e.g. Backquote `), let Ctrl+`, Alt+`, Shift+` (~), Win+` pass through untouched!
            if !is_mod && any_other_modifier_held() {
                return CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam);
            }

            if is_down {
                handle_win_trigger_down();
                if !is_mod {
                    return 1; // Swallow raw backquote so holding never types ````!
                }
            } else if is_up {
                handle_win_trigger_up();
                if !is_mod {
                    return 1;
                }
            }
        }
    }
    CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
}

pub fn start_hotkey_hook(app: AppHandle) {
    let _ = WIN_HOTKEY_APP.set(app);
    thread::spawn(|| unsafe {
        let hook: HHOOK = SetWindowsHookExW(WH_KEYBOARD_LL, Some(ll_keyboard_proc), std::ptr::null_mut(), 0);
        if hook.is_null() {
            eprintln!("[Fennec] SetWindowsHookExW(WH_KEYBOARD_LL) returned NULL");
            return;
        }
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {}
        UnhookWindowsHookEx(hook);
    });
}

// ============================================================================
// 4. Lightweight Native Windows 10/11 Meeting Auto-Detector (<0.5ms, 0 subprocesses)
// ============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WinMeetingDetectedEvent {
    app_name: String,
    source: String,
    detected_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WinMeetingEndedEvent {
    app_name: String,
    ended_at: i64,
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Queries Windows 10/11 CapabilityAccessManager ConsentStore\microphone to list every app
/// currently holding an active microphone stream (`LastUsedTimeStop == 0 && LastUsedTimeStart > 0`).
fn list_active_mic_apps_from_registry() -> Vec<String> {
    let mut active = Vec::new();
    let paths = [
        "Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone",
        "Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged",
    ];
    let val_start = to_wide_null("LastUsedTimeStart");
    let val_stop = to_wide_null("LastUsedTimeStop");

    for base_path in paths {
        let wide_base = to_wide_null(base_path);
        let mut root_key: HKEY = std::ptr::null_mut();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                wide_base.as_ptr(),
                0,
                KEY_READ,
                &mut root_key,
            )
        };
        if rc != 0 || root_key.is_null() {
            continue;
        }

        let mut idx: u32 = 0;
        loop {
            let mut name_buf = [0u16; 512];
            let mut name_len = name_buf.len() as u32;
            let er = unsafe {
                RegEnumKeyExW(
                    root_key,
                    idx,
                    name_buf.as_mut_ptr(),
                    &mut name_len,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            if er != 0 {
                break;
            }
            idx += 1;

            let sub_name = OsString::from_wide(&name_buf[..name_len as usize])
                .to_string_lossy()
                .into_owned();
            if sub_name.eq_ignore_ascii_case("NonPackaged") {
                continue;
            }

            let mut sub_key: HKEY = std::ptr::null_mut();
            let sub_wide = to_wide_null(&sub_name);
            let sr = unsafe { RegOpenKeyExW(root_key, sub_wide.as_ptr(), 0, KEY_READ, &mut sub_key) };
            if sr != 0 || sub_key.is_null() {
                continue;
            }

            let start_qword = query_reg_qword(sub_key, &val_start);
            let stop_qword = query_reg_qword(sub_key, &val_stop);
            unsafe {
                RegCloseKey(sub_key);
            }

            if let (Some(st), Some(sp)) = (start_qword, stop_qword) {
                if st > 0 && sp == 0 {
                    active.push(sub_name);
                }
            }
        }

        unsafe {
            RegCloseKey(root_key);
        }
    }

    active
}

fn query_reg_qword(hkey: HKEY, value_name: &[u16]) -> Option<u64> {
    let mut ty: u32 = 0;
    let mut val: u64 = 0;
    let mut sz: u32 = std::mem::size_of::<u64>() as u32;
    let rc = unsafe {
        RegQueryValueExW(
            hkey,
            value_name.as_ptr(),
            std::ptr::null_mut(),
            &mut ty,
            &mut val as *mut u64 as *mut u8,
            &mut sz,
        )
    };
    if rc == 0 && ty == REG_QWORD {
        Some(val)
    } else {
        None
    }
}

fn classify_windows_native_call(key_name: &str) -> Option<&'static str> {
    let low = key_name.to_lowercase();
    if low.contains("voicelog") || low.contains("fennec") || low.contains("wispr") {
        return None;
    }
    if low.contains("whatsapp") {
        return Some("WhatsApp");
    }
    if low.contains("discord") {
        return Some("Discord");
    }
    if low.contains("zoom") {
        return Some("Zoom");
    }
    if low.contains("teams") {
        return Some("Microsoft Teams");
    }
    if low.contains("slack") {
        return Some("Slack Huddle");
    }
    if low.contains("webex") {
        return Some("Webex");
    }
    if low.contains("telegram") {
        return Some("Telegram Call");
    }
    if low.contains("skype") {
        return Some("Skype");
    }
    None
}

fn is_windows_browser(key_name: &str) -> bool {
    let low = key_name.to_lowercase();
    low.contains("chrome.exe")
        || low.contains("msedge.exe")
        || low.contains("brave.exe")
        || low.contains("firefox.exe")
        || low.contains("arc.exe")
}

unsafe extern "system" fn collect_window_titles_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    if IsWindowVisible(hwnd) != 0 {
        let mut buf = [0u16; 256];
        let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if len > 0 {
            let title = OsString::from_wide(&buf[..len as usize])
                .to_string_lossy()
                .into_owned();
            let vec = &mut *(lparam as *mut Vec<String>);
            vec.push(title);
        }
    }
    1
}

fn detect_browser_meeting_window_title() -> Option<&'static str> {
    let mut titles: Vec<String> = Vec::new();
    unsafe {
        EnumWindows(
            Some(collect_window_titles_proc),
            &mut titles as *mut Vec<String> as LPARAM,
        );
    }
    for title in titles {
        let low = title.to_lowercase();
        if low.contains("meet - ") || low.contains("google meet") {
            return Some("Google Meet");
        }
        if low.contains("microsoft teams") {
            return Some("Microsoft Teams");
        }
        if low.contains("zoom meeting") || low.contains("zoom workplace") {
            return Some("Zoom Web");
        }
        if low.contains("discord") && (low.contains("chrome") || low.contains("edge") || low.contains("brave")) {
            return Some("Discord Web");
        }
        if low.contains("whatsapp") && (low.contains("chrome") || low.contains("edge") || low.contains("brave")) {
            return Some("WhatsApp Web");
        }
        if low.contains("huddle") && low.contains("slack") {
            return Some("Slack Huddle");
        }
    }
    None
}

pub struct WindowsMeetingDetector {
    stop_flag: Arc<AtomicBool>,
}

impl WindowsMeetingDetector {
    pub fn start(app: AppHandle, is_recording_flag: Arc<AtomicBool>) -> Self {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);

        thread::spawn(move || {
            let mut active_call: Option<(String, u8)> = None; // (app_name, inactive_ticks)

            while !stop_clone.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(1500));
                if stop_clone.load(Ordering::Relaxed) {
                    break;
                }

                if is_recording_flag.load(Ordering::Relaxed) {
                    if let Some((prev_name, _)) = active_call.take() {
                        let _ = app.emit(
                            "meeting-ended",
                            WinMeetingEndedEvent {
                                app_name: prev_name,
                                ended_at: chrono::Utc::now().timestamp_millis(),
                            },
                        );
                    }
                    continue;
                }

                let mic_apps = list_active_mic_apps_from_registry();
                let mut detected_now: Option<(String, &'static str)> = None;

                for app_key in &mic_apps {
                    if let Some(name) = classify_windows_native_call(app_key) {
                        detected_now = Some((name.to_string(), "native-app"));
                        break;
                    }
                }
                if detected_now.is_none() && mic_apps.iter().any(|k| is_windows_browser(k)) {
                    if let Some(tab_name) = detect_browser_meeting_window_title() {
                        detected_now = Some((tab_name.to_string(), "browser-tab"));
                    }
                }

                if let Some((ref mut curr_name, ref mut inactive_ticks)) = active_call {
                    if detected_now
                        .as_ref()
                        .map(|(n, _)| n == curr_name)
                        .unwrap_or(false)
                    {
                        *inactive_ticks = 0;
                    } else {
                        *inactive_ticks += 1;
                        if *inactive_ticks >= 2 {
                            let ended = curr_name.clone();
                            active_call = None;
                            let _ = app.emit(
                                "meeting-ended",
                                WinMeetingEndedEvent {
                                    app_name: ended,
                                    ended_at: chrono::Utc::now().timestamp_millis(),
                                },
                            );
                        }
                    }
                } else if let Some((name, source)) = detected_now {
                    let _ = app.emit(
                        "meeting-detected",
                        WinMeetingDetectedEvent {
                            app_name: name.clone(),
                            source: source.to_string(),
                            detected_at: chrono::Utc::now().timestamp_millis(),
                        },
                    );
                    active_call = Some((name, 0));
                }
            }
        });

        Self { stop_flag }
    }
}

impl Drop for WindowsMeetingDetector {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
    }
}

/// Seconds since the keyboard or mouse was last used.
pub fn idle_seconds() -> u64 {
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    unsafe {
        if GetLastInputInfo(&mut info) == 0 {
            return 0;
        }
        u64::from(GetTickCount().wrapping_sub(info.dwTime) / 1000)
    }
}
