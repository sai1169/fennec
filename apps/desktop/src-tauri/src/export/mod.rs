use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

/// Appends a single finalized transcript line to `<dir>/<date_str>.md`
/// so Obsidian, Notion sync folders, or local AI assistants stay updated live.
pub fn append_markdown_line(dir: &str, date_str: &str, line: &str) -> Result<(), String> {
    let clean_dir = dir.trim();
    if clean_dir.is_empty() {
        return Ok(());
    }

    // Prevent path traversal via date_str
    if !date_str
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("Invalid date string for Markdown export.".to_string());
    }

    let dir_path = Path::new(clean_dir);
    fs::create_dir_all(dir_path)
        .map_err(|e| format!("Failed creating Markdown export directory: {e}"))?;

    let file_path = dir_path.join(format!("{date_str}.md"));
    let is_new = !file_path.exists();

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file_path)
        .map_err(|e| format!("Failed opening Markdown file: {e}"))?;

    if is_new {
        writeln!(file, "---\ntitle: \"Fennec — {date_str}\"\ndate: {date_str}\n---\n\n# Fennec — {date_str}\n")
            .map_err(|e| format!("Failed writing Markdown header: {e}"))?;
    }

    writeln!(file, "{line}").map_err(|e| format!("Failed appending Markdown line: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_and_appends_daily_markdown_file() {
        let tmp = std::env::temp_dir().join(format!("voicelog_md_{}", uuid::Uuid::new_v4()));
        append_markdown_line(
            tmp.to_str().unwrap(),
            "2026-12-12",
            "- **[10:00:00] Me:** Hello world",
        )
        .expect("first append");
        append_markdown_line(
            tmp.to_str().unwrap(),
            "2026-12-12",
            "- **[10:01:00] Others:** Hi there",
        )
        .expect("second append");

        let content = fs::read_to_string(tmp.join("2026-12-12.md")).expect("read md");
        assert!(content.contains("# Fennec — 2026-12-12"));
        assert!(content.contains("Hello world"));
        assert!(content.contains("Hi there"));
        let _ = fs::remove_dir_all(&tmp);
    }
}
