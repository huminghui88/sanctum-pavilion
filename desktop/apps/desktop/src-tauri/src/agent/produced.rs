//! 轮末登记「命令 / 脚本生成的交付文件」（A-31）。
//!
//! 交付契约要求文本文件走 `write_file`，但 SVG / PNG / PDF 等图表或版式文件
//! 常由脚本生成（`write_file` 无法表达二进制）。这类文件不会产生
//! `file_write` 步骤，产出页会漏掉。轮末从最终回答的文件引用中筛出
//! 「本轮新生成、非临时路径」的工作区文件，由 `loop` 补一条 `file_write`
//! 过程步骤并登记到 `TurnResult.written`。

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

use regex::Regex;

/// 与前端 `artifact-classify.ts` 保持同一批交付扩展名（含 SVG / 常见二进制产物）。
const DELIVERABLE_EXTS: &[&str] = &[
    "md", "markdown", "mdx",
    "html", "htm", "xhtml",
    "txt", "rtf",
    "doc", "docx", "odt",
    "xls", "xlsx", "ods",
    "csv", "tsv",
    "ppt", "pptx", "odp",
    "pdf", "epub",
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff", "svg",
    "mp3", "wav", "mp4", "mov",
    "zip", "rar", "7z", "tar", "gz",
];

/// 临时目录段（任意层级命中即视为过程文件，与前端同口径）。
const TEMP_SEGMENTS: &[&str] = &[
    "temp", "tmp", "temporary", "cache", "scratch", "scratchpad", "intermediate",
    "node_modules", ".cache",
];

const TEMP_NAME_PREFIXES: &[&str] = &["temp_", "tmp_", "debug_", "check_", "scratch_", "~$"];
const TEMP_NAME_SUFFIXES: &[&str] = &[
    ".tmp", ".bak", ".orig", ".swp", ".swo", ".part", ".crdownload", ".lock", ".pid",
];

/// 文本类交付物才统计行数；二进制（PNG / PDF / Office）不读内容。
const TEXT_DELIVERABLE_EXTS: &[&str] = &[
    "md", "markdown", "mdx", "html", "htm", "xhtml", "txt", "rtf", "csv", "tsv", "svg",
];

/// 行数统计的读取上限：避免为超大文本交付物把轮末拖慢。
const MAX_LINE_COUNT_BYTES: u64 = 8 * 1024 * 1024;

/// 文件 mtime 与轮次开始的容差（文件系统时间戳粒度 / 时钟抖动）。
const MTIME_TOLERANCE_MS: i64 = 2_000;

/// 一个由命令 / 脚本生成、且被最终回答引用的交付文件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GeneratedFile {
    pub path: String,
    pub lines: usize,
}

fn backtick_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"`([^`\n]+)`").expect("backtick regex"))
}

fn markdown_link_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\[[^\]]*\]\(([^)\s]+)\)").expect("markdown link regex"))
}

/// 从最终回答提取工作区相对文件引用：行内代码与 Markdown 本地链接。
/// 代码围栏整段跳过（围栏里是示例代码，不是交付引用）；协议 / 绝对路径 /
/// 含空白 / `..` / 隐藏文件直接拒绝（与前端 `file-ref.ts` 同口径）。
pub fn extract_referenced_paths(text: &str) -> Vec<String> {
    let without_fences = strip_code_fences(text);
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for captured in backtick_re().captures_iter(&without_fences) {
        push_ref(&mut out, &mut seen, &captured[1]);
    }
    for captured in markdown_link_re().captures_iter(&without_fences) {
        push_ref(&mut out, &mut seen, &captured[1]);
    }
    out
}

fn strip_code_fences(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("```") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 3..];
        if let Some(end) = after.find("```") {
            rest = &after[end + 3..];
        } else {
            // 未闭合围栏保守保留内容，交给普通引用解析
            rest = after;
            break;
        }
    }
    out.push_str(rest);
    out
}

fn push_ref(out: &mut Vec<String>, seen: &mut HashSet<String>, raw: &str) {
    if let Some(path) = normalize_ref(raw) {
        if seen.insert(path.clone()) {
            out.push(path);
        }
    }
}

fn normalize_ref(raw: &str) -> Option<String> {
    let mut text = raw.trim().trim_matches(|c| c == '<' || c == '>');
    if text.is_empty() || text.chars().any(char::is_whitespace) {
        return None;
    }
    // 协议 / 盘符 / 绝对路径
    if text.contains("://") || text.starts_with("mailto:") || text.starts_with("file:") {
        return None;
    }
    if text.as_bytes().get(1).is_some_and(|byte| *byte == b':') {
        return None;
    }
    text = text.split('#').next()?.split('?').next()?.trim();
    if text.is_empty() {
        return None;
    }
    let normalized = text.replace('\\', "/");
    let normalized = normalized.trim_start_matches("./").to_string();
    if normalized.starts_with('/')
        || normalized
            .split('/')
            .any(|segment| segment.is_empty() || segment == "..")
    {
        return None;
    }
    let name = normalized.rsplit('/').next()?;
    if name.is_empty() || name.starts_with('.') {
        return None;
    }
    let ext = name.rsplit('.').next()?.to_ascii_lowercase();
    if ext == name || !DELIVERABLE_EXTS.contains(&ext.as_str()) {
        return None;
    }
    Some(normalized)
}

/// 临时路径判定（与前端 `artifact-classify.ts` 同口径）：
/// 临时目录段 / 调试前缀 / 中间残留后缀。
pub fn is_temp_path(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    let segments: Vec<&str> = normalized.split('/').filter(|segment| !segment.is_empty()).collect();
    let Some(name) = segments.last().copied() else {
        return true;
    };
    if segments.iter().any(|segment| {
        TEMP_SEGMENTS.contains(&segment.to_ascii_lowercase().as_str())
    }) {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    TEMP_NAME_PREFIXES.iter().any(|prefix| lower.starts_with(prefix))
        || TEMP_NAME_SUFFIXES.iter().any(|suffix| lower.ends_with(suffix))
}

fn is_text_deliverable(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    TEXT_DELIVERABLE_EXTS.contains(&ext.as_str())
}

#[cfg(test)]
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn file_mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// 本轮新生成、被最终回答引用、且不属于临时路径的交付文件。
/// `written_paths` 为循环内已登记的写入路径（避免与 `write_file` 重复）。
pub fn referenced_generated_files(
    roots: &[String],
    content: &str,
    since_ms: i64,
    written_paths: &[String],
) -> Vec<GeneratedFile> {
    if roots.is_empty() || content.trim().is_empty() {
        return Vec::new();
    }
    let written: HashSet<String> = written_paths
        .iter()
        .map(|path| path.replace('\\', "/").trim_start_matches("./").to_string())
        .collect();
    let mut found: Vec<GeneratedFile> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for path in extract_referenced_paths(content) {
        if is_temp_path(&path) || !seen.insert(path.clone()) || written.contains(&path) {
            continue;
        }
        let Ok(absolute) = crate::commands::resolve_workspace_file(roots, &path) else {
            continue;
        };
        let Ok(meta) = std::fs::metadata(&absolute) else {
            continue;
        };
        if !meta.is_file() || file_mtime_ms(&meta) + MTIME_TOLERANCE_MS < since_ms {
            continue;
        }
        let lines = if is_text_deliverable(&path) && meta.len() <= MAX_LINE_COUNT_BYTES {
            std::fs::read_to_string(&absolute)
                .map(|text| text.split('\n').count())
                .unwrap_or(0)
        } else {
            0
        };
        found.push(GeneratedFile { path, lines });
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sanctum-produced-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn extracts_inline_code_and_markdown_links_only() {
        let text = "已生成 `out.svg` 与 [报告](reports/a.md)，忽略 `https://x/y.png` 和 `temp/t.py`，\
                    代码围栏里的引用不算：\n```\n`fake.md`\n```";
        let refs = extract_referenced_paths(text);
        assert!(refs.contains(&"out.svg".to_string()), "{refs:?}");
        assert!(refs.contains(&"reports/a.md".to_string()), "{refs:?}");
        assert!(!refs.iter().any(|path| path.contains("x/y.png")), "{refs:?}");
        assert!(!refs.iter().any(|path| path == "fake.md"), "{refs:?}");
    }

    #[test]
    fn rejects_absolute_and_escaping_paths() {
        assert_eq!(normalize_ref("../a.md"), None);
        assert_eq!(normalize_ref("C:\\temp\\a.md"), None);
        assert_eq!(normalize_ref("/etc/a.md"), None);
        assert_eq!(normalize_ref("https://example.com/a.md"), None);
        assert_eq!(normalize_ref(".hidden.md"), None);
        assert_eq!(normalize_ref("a.py"), None);
        assert_eq!(normalize_ref("docs\\a.md"), Some("docs/a.md".to_string()));
    }

    #[test]
    fn temp_paths_match_frontend_rules() {
        assert!(is_temp_path("temp/out.svg"));
        assert!(is_temp_path("docs/tmp/out.svg"));
        assert!(is_temp_path("debug_out.md"));
        assert!(is_temp_path("notes.md.bak"));
        assert!(!is_temp_path("out.svg"));
        assert!(!is_temp_path("docs/out.svg"));
        assert!(!is_temp_path("temporary-report.md"));
    }

    #[test]
    fn discovers_only_new_referenced_deliverables() {
        let dir = unique_temp_dir("discover");
        let flow = dir.join("flow.svg");
        std::fs::write(&flow, "<svg>\n<text>hi</text>\n</svg>\n").unwrap();
        let roots = vec![dir.to_string_lossy().to_string()];
        let files = referenced_generated_files(
            &roots,
            "见同目录 `flow.svg`（矢量图）。",
            now_ms() - 60_000,
            &[],
        );
        assert_eq!(files.len(), 1, "{files:?}");
        assert_eq!(files[0].path, "flow.svg");
        assert_eq!(files[0].lines, 4);

        // 已被 write_file 登记 → 不重复
        assert!(referenced_generated_files(
            &roots,
            "见 `flow.svg`",
            now_ms() - 60_000,
            &["flow.svg".to_string()]
        )
        .is_empty());

        // 未引用 → 不登记
        assert!(referenced_generated_files(&roots, "没有引用文件", now_ms() - 60_000, &[]).is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ignores_temp_generated_references() {
        let dir = unique_temp_dir("temp");
        let temp_dir = dir.join("temp");
        std::fs::create_dir_all(&temp_dir).unwrap();
        std::fs::write(temp_dir.join("gen.svg"), "<svg/>").unwrap();
        let roots = vec![dir.to_string_lossy().to_string()];
        assert!(referenced_generated_files(&roots, "见 `temp/gen.svg`", now_ms() - 60_000, &[])
            .is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
