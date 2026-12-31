use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

/// Keeps only characters that are safe in a file name, so an id or title can never escape its folder.
pub fn safe_name(raw: &str) -> Result<String, String> {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' ') { c } else { '-' })
        .collect();
    let trimmed = cleaned.trim_matches(|c| c == '.' || c == ' ').to_string();
    if trimmed.is_empty() {
        return Err("Invalid file name.".to_string());
    }
    Ok(trimmed.chars().take(140).collect())
}

pub fn session_dir(base_dir: &Path, session_id: &str) -> Result<PathBuf, String> {
    Ok(base_dir.join("meeting_audio").join(safe_name(session_id)?))
}

/// Moves a transcribed chunk from the queue into the meeting's permanent audio folder.
pub fn keep_chunk_file(base_dir: &Path, session_id: &str, src: &Path) -> Result<PathBuf, String> {
    let dir = session_dir(base_dir, session_id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("Could not create meeting audio folder: {e}"))?;
    let name = src
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Chunk has no file name.".to_string())?;
    let dest = dir.join(safe_name(name)?);
    if fs::rename(src, &dest).is_err() {
        fs::copy(src, &dest).map_err(|e| format!("Could not keep chunk audio: {e}"))?;
        let _ = fs::remove_file(src);
    }
    Ok(dest)
}

pub fn write_session_file(
    base_dir: &Path,
    session_id: &str,
    name: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    let dir = session_dir(base_dir, session_id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("Could not create meeting audio folder: {e}"))?;
    let dest = dir.join(safe_name(name)?);
    fs::write(&dest, bytes).map_err(|e| format!("Could not save meeting audio: {e}"))?;
    Ok(dest)
}

pub fn delete_session_files(base_dir: &Path, session_id: &str) -> Result<(), String> {
    let dir = session_dir(base_dir, session_id)?;
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| format!("Could not delete meeting audio: {e}"))?;
    }
    Ok(())
}

/// Picks a name that does not overwrite an existing download: `a.wav`, `a (1).wav`, ...
pub fn unique_path(dir: &Path, name: &str) -> Result<PathBuf, String> {
    let name = safe_name(name)?;
    let first = dir.join(&name);
    if !first.exists() {
        return Ok(first);
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) => (s.to_string(), format!(".{e}")),
        None => (name.clone(), String::new()),
    };
    (1..1000)
        .map(|i| dir.join(format!("{stem} ({i}){ext}")))
        .find(|p| !p.exists())
        .ok_or_else(|| "Too many files with this name in Downloads.".to_string())
}

pub fn append(path: &Path, bytes: &[u8], create_new: bool) -> Result<(), String> {
    let mut opts = OpenOptions::new();
    if create_new {
        opts.write(true).create_new(true);
    } else {
        opts.append(true);
    }
    opts.open(path)
        .and_then(|mut f| f.write_all(bytes))
        .map_err(|e| format!("Could not write {}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("fennec_files_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn names_cannot_escape_the_folder() {
        let base = tmp();
        let p = write_session_file(&base, "../../etc", "../../x.wav", b"a").unwrap();
        assert!(p.starts_with(base.join("meeting_audio")));
        assert!(!p.to_string_lossy().contains("../"));
        assert!(safe_name("..").is_err());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn keeps_moves_and_deletes_only_that_meeting() {
        let base = tmp();
        let src = base.join("c1.m4a");
        fs::write(&src, b"audio").unwrap();
        let kept = keep_chunk_file(&base, "s1", &src).unwrap();
        write_session_file(&base, "s2", "c.wav", b"b").unwrap();
        assert!(!src.exists());
        assert_eq!(fs::read(&kept).unwrap(), b"audio");
        delete_session_files(&base, "s1").unwrap();
        assert!(!kept.exists());
        assert!(session_dir(&base, "s2").unwrap().exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn downloads_never_overwrite_and_append_in_order() {
        let base = tmp();
        let a = unique_path(&base, "Call.wav").unwrap();
        append(&a, b"one", true).unwrap();
        append(&a, b"two", false).unwrap();
        assert_eq!(fs::read(&a).unwrap(), b"onetwo");
        let b = unique_path(&base, "Call.wav").unwrap();
        assert_eq!(b.file_name().unwrap(), "Call (1).wav");
        let _ = fs::remove_dir_all(&base);
    }
}
