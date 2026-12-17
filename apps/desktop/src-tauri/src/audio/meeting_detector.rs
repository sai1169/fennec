#![cfg(target_os = "macos")]

use serde::Serialize;
use std::ffi::CStr;
use std::os::raw::{c_char, c_int};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

extern "C" {
    fn fennec_list_active_audio_clients(out_buf: *mut c_char, buf_len: c_int) -> c_int;
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingDetectedEvent {
    pub app_name: String,
    pub source: String,
    pub detected_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingEndedEvent {
    pub app_name: String,
    pub ended_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioClientSnapshot {
    pub pid: i32,
    pub is_running_input: bool,
    pub is_running_output: bool,
    pub bundle_id: String,
}

/// Queries macOS Core Audio HAL (`kAudioHardwarePropertyProcessObjectList`) in-memory (<0.2ms, zero subprocesses).
pub fn query_active_audio_clients() -> Vec<AudioClientSnapshot> {
    let mut buf = vec![0u8; 16 * 1024];
    let written = unsafe {
        fennec_list_active_audio_clients(buf.as_mut_ptr() as *mut c_char, buf.len() as c_int)
    };
    if written <= 0 {
        return Vec::new();
    }
    let cstr = match CStr::from_bytes_until_nul(&buf) {
        Ok(s) => s.to_string_lossy(),
        Err(_) => return Vec::new(),
    };
    parse_audio_clients_output(&cstr)
}

pub fn parse_audio_clients_output(raw: &str) -> Vec<AudioClientSnapshot> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let mut parts = line.splitn(4, '|');
        let Some(pid_s) = parts.next() else { continue };
        let Some(in_s) = parts.next() else { continue };
        let Some(out_s) = parts.next() else { continue };
        let Some(bundle) = parts.next() else { continue };
        if let Ok(pid) = pid_s.trim().parse::<i32>() {
            out.push(AudioClientSnapshot {
                pid,
                is_running_input: in_s.trim() == "1",
                is_running_output: out_s.trim() == "1",
                bundle_id: bundle.trim().to_string(),
            });
        }
    }
    out
}

/// Known native meeting & voice-call applications on macOS.
pub fn classify_native_call_app(bundle_or_name: &str) -> Option<&'static str> {
    let low = bundle_or_name.to_lowercase();
    if low.is_empty()
        || low.contains("voicelog")
        || low.contains("fennec")
        || low.contains("wispr")
        || low.contains("sound-settings")
        || low.contains("siri")
    {
        return None;
    }
    if low.contains("whatsapp") {
        return Some("WhatsApp");
    }
    if low.contains("discord") {
        return Some("Discord");
    }
    if low.contains("zoom.us") || low.contains("us.zoom.xos") {
        return Some("Zoom");
    }
    if low.contains("microsoft teams") || low.contains("com.microsoft.teams") {
        return Some("Microsoft Teams");
    }
    if low.contains("facetime") || low.contains("avconferenced") {
        return Some("FaceTime");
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
    None
}

fn classify_browser_app(bundle_id: &str) -> Option<&'static str> {
    let low = bundle_id.to_lowercase();
    if low.contains("google.chrome") || low.contains("chrome") {
        return Some("Google Chrome");
    }
    if low.contains("thebrowser.browser") || low.contains(".arc") {
        return Some("Arc");
    }
    if low.contains("brave") {
        return Some("Brave Browser");
    }
    if low.contains("apple.safari") || low.contains("webkit") {
        return Some("Safari");
    }
    if low.contains("edgemac") || low.contains("microsoft.edge") {
        return Some("Microsoft Edge");
    }
    None
}

/// Fast single-browser active tab check — ONLY called when that specific browser is actively using the mic!
fn detect_browser_meeting_tab(browser_name: &str) -> Option<&'static str> {
    let script = format!(
        r#"
        set urls to ""
        try
            tell application "{browser_name}"
                repeat with w in windows
                    repeat with t in tabs of w
                        set urls to urls & (URL of t) & "\n"
                    end repeat
                end repeat
            end tell
        end try
        return urls
        "#
    );

    let out = Command::new("osascript").args(["-e", &script]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let urls = String::from_utf8_lossy(&out.stdout).to_lowercase();
    if urls.contains("meet.google.com/") && !urls.contains("meet.google.com/landing") {
        return Some("Google Meet");
    }
    if urls.contains("discord.com/channels") {
        return Some("Discord Web");
    }
    if urls.contains("teams.microsoft.com") || urls.contains("teams.live.com") {
        return Some("Microsoft Teams");
    }
    if urls.contains("app.zoom.us") || urls.contains("zoom.us/wc/") {
        return Some("Zoom Web");
    }
    if urls.contains("web.whatsapp.com") {
        return Some("WhatsApp Web");
    }
    if urls.contains("huddle.slack.com") || urls.contains("app.slack.com/huddle") {
        return Some("Slack Huddle");
    }
    if urls.contains("whereby.com") || urls.contains("gather.town") {
        return Some("Web Call");
    }
    None
}

#[derive(Debug, Clone)]
struct ActiveCallState {
    app_name: String,
    source: String, // "native-app" | "browser-tab"
    browser_name: Option<String>,
    inactive_ticks: u8,
}

/// Ultra-lightweight native CoreAudio macOS Meeting Detector.
/// - Zero background `log stream` child processes (<0.01% CPU)
/// - Instant call start detection for WhatsApp, Discord, Google Meet, Zoom, Teams, FaceTime, Slack, Telegram
/// - Deterministic automatic call-end detection (`meeting-ended`) so the floating capsule ALWAYS returns to idle cleanly!
pub struct MacMeetingDetector {
    stop_flag: Arc<AtomicBool>,
}

impl MacMeetingDetector {
    pub fn start(app: AppHandle, is_recording_flag: Arc<AtomicBool>) -> Self {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);
        let self_pid = std::process::id() as i32;

        thread::spawn(move || {
            let mut active_call: Option<ActiveCallState> = None;
            let mut last_browser_script_check = std::time::Instant::now() - Duration::from_secs(10);

            while !stop_clone.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(2500));
                if stop_clone.load(Ordering::Relaxed) {
                    break;
                }

                // If fennec-beta is already recording, suppress new prompts & clear pending prompt state
                if is_recording_flag.load(Ordering::Relaxed) {
                    if let Some(prev) = active_call.take() {
                        let _ = app.emit(
                            "meeting-ended",
                            MeetingEndedEvent {
                                app_name: prev.app_name,
                                ended_at: chrono::Utc::now().timestamp_millis(),
                            },
                        );
                    }
                    continue;
                }

                let clients = query_active_audio_clients();

                // 1. Check whether an already-detected call is still active
                if let Some(ref mut current) = active_call {
                    let still_active = if current.source == "native-app" {
                        // Keep WhatsApp/Discord/Zoom call alive even if user momentarily mutes mic (output stays active)
                        clients.iter().any(|c| {
                            c.pid != self_pid
                                && (c.is_running_input || c.is_running_output)
                                && classify_native_call_app(&c.bundle_id)
                                    .map(|name| name == current.app_name)
                                    .unwrap_or(false)
                        })
                    } else {
                        // Browser call: active as long as browser still uses mic input (or audio output + meeting tab)
                        let bname = current.browser_name.as_deref().unwrap_or("");
                        let browser_mic = clients.iter().any(|c| {
                            c.pid != self_pid
                                && c.is_running_input
                                && classify_browser_app(&c.bundle_id) == Some(bname)
                        });
                        if browser_mic {
                            true
                        } else {
                            let browser_audio = clients.iter().any(|c| {
                                c.pid != self_pid
                                    && c.is_running_output
                                    && classify_browser_app(&c.bundle_id) == Some(bname)
                            });
                            if browser_audio && last_browser_script_check.elapsed() >= Duration::from_secs(6) {
                                last_browser_script_check = std::time::Instant::now();
                                detect_browser_meeting_tab(bname).is_some()
                            } else {
                                browser_audio
                            }
                        }
                    };

                    if still_active {
                        current.inactive_ticks = 0;
                    } else {
                        current.inactive_ticks += 1;
                        // 2 consecutive idle checks (~3s) cleanly confirms call ended without flicker
                        if current.inactive_ticks >= 2 {
                            let ended_name = current.app_name.clone();
                            active_call = None;
                            let _ = app.emit(
                                "meeting-ended",
                                MeetingEndedEvent {
                                    app_name: ended_name,
                                    ended_at: chrono::Utc::now().timestamp_millis(),
                                },
                            );
                        }
                    }
                    continue;
                }

                // 2. No active call yet: detect newly active mic input from native call apps first
                let mut found: Option<ActiveCallState> = None;
                for c in &clients {
                    if c.pid == self_pid || !c.is_running_input {
                        continue;
                    }
                    if let Some(app_name) = classify_native_call_app(&c.bundle_id) {
                        found = Some(ActiveCallState {
                            app_name: app_name.to_string(),
                            source: "native-app".to_string(),
                            browser_name: None,
                            inactive_ticks: 0,
                        });
                        break;
                    }
                }

                // 3. Fallback: check browsers ONLY if that browser actually has mic input running right now
                if found.is_none() && last_browser_script_check.elapsed() >= Duration::from_secs(6) {
                    for c in &clients {
                        if c.pid == self_pid || !c.is_running_input {
                            continue;
                        }
                        if let Some(browser_name) = classify_browser_app(&c.bundle_id) {
                            last_browser_script_check = std::time::Instant::now();
                            if let Some(tab_call) = detect_browser_meeting_tab(browser_name) {
                                found = Some(ActiveCallState {
                                    app_name: tab_call.to_string(),
                                    source: "browser-tab".to_string(),
                                    browser_name: Some(browser_name.to_string()),
                                    inactive_ticks: 0,
                                });
                                break;
                            }
                        }
                    }
                }

                if let Some(next_call) = found {
                    let _ = app.emit(
                        "meeting-detected",
                        MeetingDetectedEvent {
                            app_name: next_call.app_name.clone(),
                            source: next_call.source.clone(),
                            detected_at: chrono::Utc::now().timestamp_millis(),
                        },
                    );
                    active_call = Some(next_call);
                }
            }
        });

        Self { stop_flag }
    }
}

impl Drop for MacMeetingDetector {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_major_macos_call_apps_and_ignores_self() {
        assert_eq!(classify_native_call_app("com.hnc.Discord"), Some("Discord"));
        assert_eq!(classify_native_call_app("net.whatsapp.WhatsApp"), Some("WhatsApp"));
        assert_eq!(classify_native_call_app("us.zoom.xos"), Some("Zoom"));
        assert_eq!(classify_native_call_app("com.microsoft.teams2"), Some("Microsoft Teams"));
        assert_eq!(classify_native_call_app("com.tinyspeck.slackmacgap"), Some("Slack Huddle"));
        assert_eq!(classify_native_call_app("com.electron.wispr-flow.helper"), None);
        assert_eq!(classify_native_call_app("com.apple.Sound-Settings.extension"), None);
        assert_eq!(classify_native_call_app("com.voicelog.desktop"), None);
    }

    #[test]
    fn parses_coreaudio_client_records_cleanly() {
        let raw = "1234|1|1|net.whatsapp.WhatsApp\n5678|0|1|com.google.Chrome\n";
        let list = parse_audio_clients_output(raw);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].pid, 1234);
        assert!(list[0].is_running_input);
        assert!(list[0].is_running_output);
        assert_eq!(list[0].bundle_id, "net.whatsapp.WhatsApp");
        assert!(!list[1].is_running_input);
    }
}
