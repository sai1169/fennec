use arboard::Clipboard;
#[cfg(not(target_os = "macos"))]
use enigo::{Direction, Enigo, Key, Keyboard, Settings};
#[cfg(not(target_os = "macos"))]
use std::{thread, time::Duration};

#[cfg(target_os = "macos")]
extern "C" {
    fn fennec_paste_text(utf8: *const std::os::raw::c_char) -> std::os::raw::c_int;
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

#[derive(Debug, PartialEq, Eq)]
pub enum Insert {
    Pasted,
    /// Copied instead, because macOS has not allowed Fennec to type.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    NeedsAccessibility,
    /// Copied instead, because no text field is active.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    NoTextField,
}

/// Types text at the cursor of whichever app is in front, by pasting it and then putting the user's
/// own clipboard back.
#[cfg(target_os = "macos")]
pub fn insert_text(text: &str) -> Result<Insert, String> {
    let text = std::ffi::CString::new(text.replace('\0', "")).map_err(|e| e.to_string())?;
    Ok(match unsafe { fennec_paste_text(text.as_ptr()) } {
        1 => Insert::Pasted,
        0 => Insert::NeedsAccessibility,
        _ => Insert::NoTextField,
    })
}

#[cfg(not(target_os = "macos"))]
pub fn insert_text(text: &str) -> Result<Insert, String> {
    let mut clipboard = Clipboard::new().map_err(|e| format!("Could not access the clipboard: {e}"))?;
    let previous = clipboard.get_text().ok();
    clipboard
        .set_text(text.to_string())
        .map_err(|e| format!("Could not copy the text: {e}"))?;
    thread::sleep(Duration::from_millis(24));

    let mut enigo = Enigo::new(&Settings::default()).map_err(|e| format!("Could not type the text: {e}"))?;
    enigo.key(Key::Control, Direction::Press).map_err(|e| format!("Paste failed: {e}"))?;
    let pasted = enigo.key(Key::Unicode('v'), Direction::Click);
    let _ = enigo.key(Key::Control, Direction::Release);
    pasted.map_err(|e| format!("Paste failed: {e}"))?;

    if let Some(previous) = previous {
        thread::spawn(move || {
            // Slow apps read the clipboard late
            thread::sleep(Duration::from_millis(1200));
            if let Ok(mut cb) = Clipboard::new() {
                let _ = cb.set_text(previous);
            }
        });
    }
    Ok(Insert::Pasted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn frontmost_app_query_executes_quickly_without_panicking() {
        let t0 = Instant::now();
        let _app = get_frontmost_app_name();
        assert!(t0.elapsed().as_millis() < 500, "frontmost app detection should be fast");
    }
}
