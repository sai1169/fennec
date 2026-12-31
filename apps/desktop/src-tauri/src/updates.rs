//! Keeps Fennec up to date. The app decides when: it downloads in the background and installs only while
//! nothing is being recorded and nobody is at the computer, or when the user asks.

use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

/// Given to the new version when it starts by itself, so its window stays closed if it was closed.
pub const IN_BACKGROUND: &str = "--in-background";

#[derive(Default)]
pub struct Downloaded(Mutex<Option<(Update, Vec<u8>)>>);

/// Looks for a newer version and downloads it. Returns its number once it is ready to install.
/// The download is refused unless it carries Fennec's own signature.
#[tauri::command]
pub async fn check_update(app: AppHandle, downloaded: State<'_, Downloaded>) -> Result<Option<String>, String> {
    let found = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    let Some(update) = found else {
        return Ok(None);
    };
    let version = update.version.clone();
    let have = downloaded.0.lock().map_err(|e| e.to_string())?.as_ref().map(|(u, _)| u.version.clone());
    if have.as_deref() != Some(version.as_str()) {
        let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
        *downloaded.0.lock().map_err(|e| e.to_string())? = Some((update, bytes));
    }
    Ok(Some(version))
}

/// Replaces this version with the downloaded one and starts it.
#[tauri::command(async)]
pub fn install_update(app: AppHandle, downloaded: State<'_, Downloaded>) -> Result<(), String> {
    let state: State<'_, crate::AppState> = app.state();
    if state.audio.is_recording_flag.load(std::sync::atomic::Ordering::Relaxed) {
        return Err("Fennec is recording. It will update afterwards.".to_string());
    }
    let Some((update, bytes)) = downloaded.0.lock().map_err(|e| e.to_string())?.take() else {
        return Err("There is no update to install.".to_string());
    };
    let window_open = app
        .get_webview_window("main")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(true);
    if let Err(err) = update.install(&bytes) {
        *downloaded.0.lock().map_err(|e| e.to_string())? = Some((update, bytes));
        return Err(err.to_string());
    }
    // On Windows the installer has closed and restarted the app by now
    restart(&app, window_open);
    Ok(())
}

#[cfg(target_os = "macos")]
fn restart(app: &AppHandle, window_open: bool) {
    // Opened by the system rather than by this process, so macOS applies Fennec's permissions, and
    // without taking the keyboard away from whatever is in front
    let bundle = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.ancestors().nth(3).map(|p| p.to_path_buf()))
        .filter(|p| p.extension().is_some_and(|e| e == "app"));
    let Some(bundle) = bundle else {
        app.restart();
    };
    let wait_then_open = "while kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; app=\"$2\"; shift 2; exec /usr/bin/open -g \"$app\" --args \"$@\"";
    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.args(["-c", wait_then_open, "sh", &std::process::id().to_string()]).arg(&bundle);
    if !window_open {
        cmd.arg(IN_BACKGROUND);
    }
    let _ = cmd.spawn();
    app.exit(0);
}

#[cfg(not(target_os = "macos"))]
fn restart(app: &AppHandle, _window_open: bool) {
    app.restart();
}

/// Seconds since the keyboard or mouse was last used.
#[tauri::command]
pub fn idle_seconds() -> u64 {
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn fennec_idle_seconds() -> f64;
        }
        unsafe { fennec_idle_seconds() as u64 }
    }
    #[cfg(target_os = "windows")]
    {
        crate::windows_native::idle_seconds()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        0
    }
}
