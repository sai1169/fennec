use arboard::Clipboard;
#[cfg(not(target_os = "macos"))]
use enigo::{Direction, Enigo, Key, Keyboard, Settings};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
extern "C" {
    fn fennec_is_text_input_focused() -> std::os::raw::c_int;
    fn fennec_paste_cmd_v() -> std::os::raw::c_int;
    fn fennec_prompt_accessibility_permission() -> std::os::raw::c_int;
    fn fennec_get_frontmost_app_name(
        out_buf: *mut std::os::raw::c_char,
        buf_len: std::os::raw::c_int,
    ) -> std::os::raw::c_int;
}

/// Prompts macOS Accessibility permission dialog + opens System Settings -> Accessibility.
pub fn prompt_accessibility_permission() -> bool {
    #[cfg(target_os = "macos")]
    {
        unsafe { fennec_prompt_accessibility_permission() == 1 }
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// Checks via macOS Accessibility whether an editable text input is currently focused.
/// Returns `Some(true)` if focused, `Some(false)` if positively NOT a textbox, or `None` if unknown/untrusted.
pub fn is_text_input_focused() -> Option<bool> {
    #[cfg(target_os = "macos")]
    {
        match unsafe { fennec_is_text_input_focused() } {
            1 => Some(true),
            0 => Some(false),
            _ => None,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

pub fn read_clipboard_text() -> Result<String, String> {
    let mut cb = Clipboard::new().map_err(|e| format!("Clipboard unavailable: {e}"))?;
    cb.get_text().map_err(|e| format!("Clipboard has no text: {e}"))
}

pub fn write_clipboard_text(text: &str) -> Result<(), String> {
    let mut cb = Clipboard::new().map_err(|e| format!("Clipboard unavailable: {e}"))?;
    cb.set_text(text.to_string())
        .map_err(|e| format!("Failed writing clipboard: {e}"))
}

/// Detects the currently focused OS application name (e.g., Slack, Cursor, Mail, Chrome, WhatsApp)
/// so Wispr Flow dictation polish & Style profiles match tone naturally.
pub fn get_frontmost_app_name() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        // Zero-subprocess (<0.05ms) in-memory NSWorkspace query!
        let mut buf = [0u8; 256];
        let written = unsafe {
            fennec_get_frontmost_app_name(
                buf.as_mut_ptr() as *mut std::os::raw::c_char,
                buf.len() as std::os::raw::c_int,
            )
        };
        if written <= 0 {
            return None;
        }
        let cstr = std::ffi::CStr::from_bytes_until_nul(&buf).ok()?;
        let cleaned = cstr.to_string_lossy().trim().to_string();
        if cleaned.is_empty()
            || cleaned.eq_ignore_ascii_case("voicelog-desktop")
            || cleaned.eq_ignore_ascii_case("Fennec")
            || cleaned.eq_ignore_ascii_case("fennec-beta")
        {
            return None;
        }
        return Some(cleaned);
    }

    #[cfg(target_os = "windows")]
    {
        return crate::windows_native::get_frontmost_app_name();
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

/// Wispr Flow-style text insertion at the active cursor across any desktop app:
/// 1. Saves current clipboard text (if any)
/// 2. Places polished transcript into clipboard
/// 3. Simulates real hardware Cmd+V (kVK_ANSI_V = 9 on macOS) / Ctrl+V (Windows/Linux)
/// 4. Restores the user's previous clipboard contents cleanly AFTER target app reads paste
/// Returns elapsed injection duration in milliseconds, or `Err("accessibility_required")` on macOS if untrusted.
pub fn inject_text_at_cursor(text: &str) -> Result<u64, String> {
    if text.trim().is_empty() {
        return Ok(0);
    }

    let started = Instant::now();

    let mut clipboard =
        Clipboard::new().map_err(|e| format!("Could not access system clipboard: {e}"))?;
    let previous = clipboard.get_text().ok();

    clipboard
        .set_text(text.to_string())
        .map_err(|e| format!("Failed writing dictation to clipboard: {e}"))?;

    // Minimal propagation pause so NSPasteboard / Windows clipboard commits before Cmd/Ctrl+V
    thread::sleep(Duration::from_millis(24));

    #[cfg(target_os = "macos")]
    {
        let status = unsafe { fennec_paste_cmd_v() };
        if status == 0 {
            // Accessibility NOT granted — keep dictated text on clipboard so user can Cmd+V immediately!
            return Err("accessibility_required".to_string());
        }
        if status < 0 {
            return Err("Failed creating native macOS Cmd+V event.".to_string());
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let mut enigo =
            Enigo::new(&Settings::default()).map_err(|e| format!("Failed initializing input injector: {e}"))?;
        enigo
            .key(Key::Control, Direction::Press)
            .map_err(|e| format!("Paste key press failed: {e}"))?;
        enigo
            .key(Key::Unicode('v'), Direction::Click)
            .map_err(|e| format!("Paste key click failed: {e}"))?;
        enigo
            .key(Key::Control, Direction::Release)
            .map_err(|e| format!("Paste key release failed: {e}"))?;
    }

    let inject_ms = started.elapsed().as_millis() as u64;

    // Restore original clipboard asynchronously after target app finishes reading paste
    if let Some(orig) = previous {
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(320));
            if let Ok(mut cb) = Clipboard::new() {
                let _ = cb.set_text(orig);
            }
        });
    }

    Ok(inject_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frontmost_app_query_executes_quickly_without_panicking() {
        let t0 = Instant::now();
        let _app = get_frontmost_app_name();
        assert!(t0.elapsed().as_millis() < 500, "frontmost app detection should be fast");
    }
}
