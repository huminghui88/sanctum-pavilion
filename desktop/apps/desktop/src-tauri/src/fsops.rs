//! 工作区文件写入 / 编辑 / 删除：智能体的真实落盘能力（此前仅读取）。
//!
//! 设计对标 ZCode 的 Write / Edit 工具，按通用工作台场景裁剪：
//! - 路径安全复用 commands 的工作区校验（相对路径 + canonicalize 包含校验，
//!   防符号链接绕过）；写入目标可不存在（新建），父目录自动创建且必须仍落在根内；
//! - 原子写：同目录临时文件 + rename（Windows 上 MoveFileExW 覆盖语义），
//!   避免半截文件；2MB 上限（通用文档场景，读取的 256KB 预览上限独立）；
//! - 换行保真：既有文件按主导换行（CRLF/LF）写回，编辑在 LF 归一化视图上
//!   匹配后统一还原；编码统一 UTF-8（读取侧已是 lossy UTF-8，不引入转码链）；
//! - Edit 唯一性校验 + 匹配降级（精确 → cat -n 行号前缀剥离），错误文案
//!   给出可操作建议（命中数、替换建议）；
//! - 全部变更返回行级 diff（hunk 列表，上下文 3 行），供过程流 file_write
//!   卡片与最终回答引用。

use serde::Serialize;

use crate::error::{AppError, AppResult};

/// 单文件写入上限：通用工作台产出（Markdown / 数据文件 / 配置）的合理边界
pub const WRITE_CAP_BYTES: u64 = 2 * 1024 * 1024;

/// diff 的一个 hunk（unified 风格；行首前缀 " " 上下文 / "-" 删除 / "+" 新增）
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    /// 旧文件起始行（1-based）
    pub old_start: usize,
    pub old_lines: usize,
    /// 新文件起始行（1-based）
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<String>,
}

/// 写入 / 编辑的执行结果（过程流 file_write 步骤与审批详情共用）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsWriteOutcome {
    /// 工作区相对路径（多根带「根名/」前缀，与清单口径一致）
    pub path: String,
    /// true = 新建；false = 覆盖既有文件
    pub created: bool,
    /// 写入后的文件字节数
    pub size: u64,
    /// 写入后的文件总行数（按 `\n` 计，与文件预览口径一致）
    pub lines: usize,
    /// 行数变化摘要（"+12 / -3"；新建为 "+N"）
    pub line_delta: String,
    pub patch: Vec<DiffHunk>,
}

/* ============ 行级 diff ============ */

/// 计算两段文本的行级 diff（上下文 3 行的 hunk 序列）。
/// 先剥离公共前缀 / 后缀行，再对中间段做 LCS（DP）；中间段超过 4000 行时
/// 退化为「整段删除 + 整段新增」单 hunk（diff 只服务展示，不为超大文件保真）。
pub fn diff_lines(old_text: &str, new_text: &str) -> Vec<DiffHunk> {
    let old_rows: Vec<&str> = split_rows(old_text);
    let new_rows: Vec<&str> = split_rows(new_text);

    // 公共前缀 / 后缀剥离（缩小 LCS 规模）
    let prefix = old_rows
        .iter()
        .zip(new_rows.iter())
        .take_while(|(a, b)| a == b)
        .count();
    let suffix = old_rows[prefix..]
        .iter()
        .rev()
        .zip(new_rows[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let old_mid = &old_rows[prefix..old_rows.len() - suffix];
    let new_mid = &new_rows[prefix..new_rows.len() - suffix];
    if old_mid.is_empty() && new_mid.is_empty() {
        return Vec::new();
    }

    // LCS 编辑脚本：(true = 保留 old 行, false = new 行接管)
    enum Op {
        Keep,
        Remove,
        Insert,
    }
    let ops: Vec<Op> = if old_mid.len() + new_mid.len() > 4000 {
        // 退化：整删整插
        old_mid
            .iter()
            .map(|_| Op::Remove)
            .chain(new_mid.iter().map(|_| Op::Insert))
            .collect()
    } else {
        // DP LCS
        let n = old_mid.len();
        let m = new_mid.len();
        let mut table = vec![0u32; (n + 1) * (m + 1)];
        for i in (0..n).rev() {
            for j in (0..m).rev() {
                table[i * (m + 1) + j] = if old_mid[i] == new_mid[j] {
                    table[(i + 1) * (m + 1) + j + 1] + 1
                } else {
                    table[(i + 1) * (m + 1) + j].max(table[i * (m + 1) + j + 1])
                };
            }
        }
        let mut ops = Vec::new();
        let (mut i, mut j) = (0usize, 0usize);
        while i < n && j < m {
            if old_mid[i] == new_mid[j] {
                ops.push(Op::Keep);
                i += 1;
                j += 1;
            } else if table[(i + 1) * (m + 1) + j] >= table[i * (m + 1) + j + 1] {
                ops.push(Op::Remove);
                i += 1;
            } else {
                ops.push(Op::Insert);
                j += 1;
            }
        }
        ops.extend(old_mid[i..].iter().map(|_| Op::Remove));
        ops.extend(new_mid[j..].iter().map(|_| Op::Insert));
        ops
    };

    // 编辑脚本 → 上下文 3 行的 hunk 序列（上下文窗外的间隙行丢弃并切分 hunk）。
    // 行号口径（1-based）：Keep 推进旧 / 新两个指针，Remove 只推进旧，Insert 只推进新。
    const CONTEXT: usize = 3;
    let n = ops.len();
    // 每个位置到下一个变更（Remove/Insert）的距离（MAX = 后面再无变更）
    let mut next_change = vec![usize::MAX; n + 1];
    for i in (0..n).rev() {
        next_change[i] = if matches!(ops[i], Op::Remove | Op::Insert) {
            0
        } else if next_change[i + 1] == usize::MAX {
            usize::MAX
        } else {
            next_change[i + 1] + 1
        };
    }
    let mut hunks: Vec<DiffHunk> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    let mut old_at = prefix + 1;
    let mut new_at = prefix + 1;
    let (mut h_old_start, mut h_new_start, mut h_old_len, mut h_new_len) = (0usize, 0usize, 0usize, 0usize);
    // 距上一个变更的 Keep 行数（MAX = hunk 尚未开始）
    let mut gap_after: usize = usize::MAX;

    macro_rules! flush_hunk {
        () => {
            if !current.is_empty() {
                hunks.push(DiffHunk {
                    old_start: h_old_start,
                    old_lines: h_old_len,
                    new_start: h_new_start,
                    new_lines: h_new_len,
                    lines: std::mem::take(&mut current),
                });
            }
        };
    }

    for i in 0..n {
        match ops[i] {
            Op::Keep => {
                // 上下文行：属于上一变更的尾部（gap < CONTEXT）或下一变更的头部
                // （next_change ≤ CONTEXT）；两者皆非的间隙行不进任何 hunk
                let tail = gap_after != usize::MAX && gap_after < CONTEXT;
                let head = next_change[i] <= CONTEXT;
                if tail || head {
                    if current.is_empty() {
                        h_old_start = old_at;
                        h_new_start = new_at;
                        h_old_len = 0;
                        h_new_len = 0;
                    }
                    current.push(format!(" {}", old_rows[old_at - 1]));
                    h_old_len += 1;
                    h_new_len += 1;
                } else if !current.is_empty() {
                    flush_hunk!();
                }
                gap_after = if gap_after == usize::MAX { usize::MAX } else { gap_after + 1 };
                old_at += 1;
                new_at += 1;
            }
            Op::Remove => {
                if current.is_empty() {
                    h_old_start = old_at;
                    h_new_start = new_at;
                    h_old_len = 0;
                    h_new_len = 0;
                }
                current.push(format!("-{}", old_rows[old_at - 1]));
                h_old_len += 1;
                gap_after = 0;
                old_at += 1;
            }
            Op::Insert => {
                if current.is_empty() {
                    h_old_start = old_at;
                    h_new_start = new_at;
                    h_old_len = 0;
                    h_new_len = 0;
                }
                current.push(format!("+{}", new_rows[new_at - 1]));
                h_new_len += 1;
                gap_after = 0;
                new_at += 1;
            }
        }
    }
    // 收尾 hunk：最后一个 hunk 补文件尾部上下文（旧新两侧共同可用行数）
    if !current.is_empty() {
        let take = CONTEXT
            .min(old_rows.len().saturating_sub(old_at - 1))
            .min(new_rows.len().saturating_sub(new_at - 1));
        for k in 0..take {
            current.push(format!(" {}", old_rows[old_at - 1 + k]));
        }
        h_old_len += take;
        h_new_len += take;
        flush_hunk!();
    }
    hunks
}

/// 按行拆分（保留最后一行无换行符的情况；\r\n 统一剥 \r；空文本为 0 行）
fn split_rows(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let trimmed = text.strip_suffix('\n').unwrap_or(text);
    trimmed.split('\n').map(|row| row.strip_suffix('\r').unwrap_or(row)).collect()
}

fn rows_delta(old_text: &str, new_text: &str) -> String {
    let added = new_text.lines().count() as i64 - old_text.lines().count() as i64;
    let removed = (-added).max(0);
    let added = added.max(0);
    if removed > 0 {
        format!("+{added} / -{removed}")
    } else {
        format!("+{added}")
    }
}

/* ============ 路径定位 ============ */

/// 解析写入目标：文件已存在走 commands::resolve_workspace_file（含 canonicalize
/// 包含校验）；不存在时在第一个根下定位，父目录自动创建并 canonicalize 校验。
/// 返回 (绝对路径, 相对路径, 是否新建)。
pub(crate) fn resolve_write_target(
    roots: &[String],
    rel: &str,
) -> AppResult<(std::path::PathBuf, String, bool)> {
    if let Ok(canonical) = crate::commands::resolve_workspace_file(roots, rel) {
        return Ok((canonical, rel.to_string(), false));
    }
    // 目标不存在：取首个存在的根，剥「根名/」前缀后拼接
    let root = roots
        .iter()
        .find(|root| std::path::Path::new(root).is_dir())
        .ok_or_else(|| AppError::msg("工作区目录不存在，无法写入文件"))?;
    let root_path = std::path::Path::new(root);
    let root_name = root_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let stripped = if !root_name.is_empty() {
        rel.strip_prefix(&format!("{root_name}/")).unwrap_or(rel)
    } else {
        rel
    };
    let target = root_path.join(stripped);
    // 段级防护：normalize_rel 已挡绝对路径与 ..；此处补「根名/ 前缀必须匹配
    // 某个根」的语义校验——剥前缀后与原 rel 相同且多根时，可能落到错误根
    let parent = target
        .parent()
        .ok_or_else(|| AppError::msg("非法的写入路径"))?;
    std::fs::create_dir_all(parent)
        .map_err(|error| AppError::msg(format!("无法创建父目录：{error}")))?;
    // 父目录 canonicalize 后必须仍在根内（防父级是符号链接指向根外）
    let canonical_parent = parent.canonicalize()?;
    let inside = root_path.canonicalize().map(|r| canonical_parent.starts_with(&r)).unwrap_or(false);
    if !inside {
        return Err(AppError::msg("路径超出工作区范围，已拒绝"));
    }
    Ok((target, rel.to_string(), true))
}

/// 检测文本主导换行（\r\n 行数占比 > 50% 视为 CRLF 文件）
fn detect_crlf(text: &str) -> bool {
    let lf = text.matches('\n').count();
    let crlf = text.matches("\r\n").count();
    lf > 0 && crlf * 2 > lf
}

/// 原子写：同目录临时文件 + rename（Windows 覆盖语义），失败清理临时文件。
/// `pub(crate)` 供检查点回退复用（B-05）。
pub(crate) fn atomic_write(target: &std::path::Path, bytes: &[u8]) -> AppResult<()> {
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let tmp = target.with_file_name(format!(".{name}.tmp-{}", std::process::id()));
    let write = || -> AppResult<()> {
        std::fs::write(&tmp, bytes)
            .map_err(|error| AppError::msg(format!("写入临时文件失败：{error}")))?;
        std::fs::rename(&tmp, target)
            .map_err(|error| AppError::msg(format!("替换目标文件失败：{error}")))?;
        Ok(())
    };
    match write() {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = std::fs::remove_file(&tmp);
            Err(error)
        }
    }
}

/// 读取既有文件文本（供编辑与 diff）；二进制拒绝、大小超限拒绝
fn read_existing(target: &std::path::Path) -> AppResult<String> {
    let meta = std::fs::metadata(target)?;
    if !meta.is_file() {
        return Err(AppError::msg("目标不是普通文件，已拒绝"));
    }
    if meta.len() > WRITE_CAP_BYTES {
        return Err(AppError::msg(format!(
            "文件超过 {}MB 上限，已拒绝自动改写（{} 字节）",
            WRITE_CAP_BYTES / 1024 / 1024,
            meta.len()
        )));
    }
    let bytes = std::fs::read(target)?;
    if bytes[..bytes.len().min(8192)].contains(&0u8) {
        return Err(AppError::msg("二进制文件不支持文本编辑"));
    }
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

fn cap_content(content: &str) -> AppResult<()> {
    let bytes_len = content.len();
    if bytes_len as u64 > WRITE_CAP_BYTES {
        return Err(AppError::msg(format!(
            "写入内容超过 {}MB 上限（{} 字节），已拒绝",
            WRITE_CAP_BYTES / 1024 / 1024,
            bytes_len
        )));
    }
    Ok(())
}

/* ============ 写入 / 编辑 / 删除 ============ */

/// 整文件写入（create / overwrite）。`create_only` = true 时不允许覆盖既有文件。
pub fn write_file(
    roots: &[String],
    rel: &str,
    content: &str,
    create_only: bool,
) -> AppResult<FsWriteOutcome> {
    let rel = crate::commands::normalize_rel(rel)?;
    cap_content(content)?;
    let (target, rel, created) = resolve_write_target(roots, &rel)?;
    if !created && create_only {
        return Err(AppError::msg(format!("文件已存在：{rel}（createOnly 不允许覆盖）")));
    }
    let old_text = if created {
        String::new()
    } else {
        read_existing(&target)?
    };
    // 换行保真：既有 CRLF 文件把内容统一到 CRLF；新文件原样
    let final_text = if !created && detect_crlf(&old_text) && !content.contains("\r\n") {
        content.replace('\n', "\r\n")
    } else {
        content.to_string()
    };
    atomic_write(&target, final_text.as_bytes())?;
    let size = std::fs::metadata(&target)?.len();
    Ok(FsWriteOutcome {
        path: rel,
        created,
        size,
        lines: final_text.split('\n').count(),
        line_delta: rows_delta(&old_text, &final_text),
        patch: diff_lines(&old_text, &final_text),
    })
}

/// 字符串替换编辑：old_string 唯一性校验（非 replace_all 时必须唯一命中），
/// 匹配降级：精确 → cat -n 行号前缀剥离（模型常把 Read 输出原样回传）。
/// CRLF 文件在 LF 归一化视图上匹配，替换后统一还原主导换行。
pub fn edit_file(
    roots: &[String],
    rel: &str,
    old_string: &str,
    new_string: &str,
    replace_all: bool,
) -> AppResult<FsWriteOutcome> {
    let rel = crate::commands::normalize_rel(rel)?;
    if old_string == new_string {
        return Err(AppError::msg("oldString 与 newString 相同，没有可应用的改动"));
    }
    cap_content(new_string)?;
    let canonical = crate::commands::resolve_workspace_file(roots, &rel)?;
    let old_text = read_existing(&canonical)?;
    let crlf = detect_crlf(&old_text);
    let normalized = if crlf { old_text.replace("\r\n", "\n") } else { old_text.clone() };

    // 两级匹配视图：精确 → 行号前缀剥离（"12\t" / "12: "）
    let count_in = |haystack: &str, needle: &str| -> usize {
        if needle.is_empty() {
            return 0;
        }
        haystack.matches(needle).count()
    };
    let strip_line_numbers = |text: &str| -> String {
        text.lines()
            .map(|line| {
                let stripped = line
                    .strip_prefix(|c: char| c.is_ascii_digit())
                    .and_then(|rest| rest.strip_prefix('\t'))
                    .or_else(|| {
                        let digits = line.find(|c: char| !c.is_ascii_digit());
                        match digits {
                            Some(at) if at > 0 => {
                                let rest = &line[at..];
                                rest.strip_prefix(": ")
                            }
                            _ => None,
                        }
                    });
                stripped.unwrap_or(line).to_string()
            })
            .collect::<Vec<_>>()
            .join("\n")
    };

    let old_norm = if crlf { old_string.replace("\r\n", "\n") } else { old_string.to_string() };
    let mut old_needle = old_norm.clone();
    let mut source = normalized.clone();
    let mut count = count_in(&source, &old_needle);
    if count == 0 {
        // 降级：cat -n 行号前缀剥离视图（模型常把 Read 输出原样当 old_string 回传）
        let source_view = strip_line_numbers(&normalized);
        let needle_view = strip_line_numbers(&old_norm);
        count = count_in(&source_view, &needle_view);
        if count > 0 {
            source = source_view;
            old_needle = needle_view;
        }
    }

    if count == 0 {
        return Err(AppError::msg(format!(
            "未在 {rel} 中找到要替换的内容。请先读取文件确认原文（注意缩进与全角标点需逐字符一致）"
        )));
    }
    if !replace_all && count > 1 {
        return Err(AppError::msg(format!(
            "{rel} 中找到 {count} 处匹配：请提供更长的上下文片段使其唯一，或设置 replaceAll 全部替换"
        )));
    }
    // 替换文本无论哪种匹配视图都原样插入（不参与行号剥离——新内容不带行号）
    let new_needle = new_string.replace("\r\n", "\n");
    let replaced = if replace_all {
        source.replace(&old_needle, &new_needle)
    } else {
        source.replacen(&old_needle, &new_needle, 1)
    };
    let final_text = if crlf { replaced.replace('\n', "\r\n") } else { replaced };
    atomic_write(&canonical, final_text.as_bytes())?;
    let size = std::fs::metadata(&canonical)?.len();
    Ok(FsWriteOutcome {
        path: rel,
        created: false,
        size,
        lines: final_text.split('\n').count(),
        line_delta: rows_delta(&old_text, &final_text),
        patch: diff_lines(&old_text, &final_text),
    })
}

/// 删除工作区文件（仅普通文件；目录删除不开放给智能体）
pub fn delete_file(roots: &[String], rel: &str) -> AppResult<()> {
    let rel = crate::commands::normalize_rel(rel)?;
    let canonical = crate::commands::resolve_workspace_file(roots, &rel)?;
    let meta = std::fs::metadata(&canonical)?;
    if !meta.is_file() {
        return Err(AppError::msg("仅支持删除文件（目录请手动整理）"));
    }
    std::fs::remove_file(&canonical)
        .map_err(|error| AppError::msg(format!("删除失败：{error}")))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_insert_and_delete_lines() {
        let old = "alpha\nbeta\ngamma";
        let new = "alpha\ndelta\ngamma";
        let hunks = diff_lines(old, new);
        assert_eq!(hunks.len(), 1);
        let hunk = &hunks[0];
        assert_eq!(hunk.old_start, 2);
        assert_eq!(hunk.old_lines, 2);
        assert_eq!(hunk.new_start, 2);
        assert_eq!(hunk.new_lines, 2);
        assert_eq!(hunk.lines[0], "-beta");
        assert_eq!(hunk.lines[1], "+delta");
        assert_eq!(hunk.lines[2], " gamma");
    }

    #[test]
    fn diff_multiple_hunks_for_distant_changes() {
        let old: Vec<String> = (1..=30).map(|i| format!("line-{i}")).collect();
        let mut new = old.clone();
        new[0] = "changed-1".into();
        new[29] = "changed-30".into();
        let hunks = diff_lines(&old.join("\n"), &new.join("\n"));
        assert_eq!(hunks.len(), 2);
        // hunk1：首行变更 + 尾部 3 行上下文；hunk2：末行变更 + 头部 3 行上下文
        assert_eq!(hunks[0].old_start, 1);
        assert_eq!(hunks[0].old_lines, 4);
        assert_eq!(hunks[1].old_start, 27);
        assert!(hunks[1].lines.iter().any(|l| l.contains("-line-30")));
    }

    #[test]
    fn diff_empty_to_content_single_hunk() {
        let hunks = diff_lines("", "first\nsecond");
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].new_lines, 2);
        assert!(hunks[0].lines.iter().all(|line| line.starts_with('+')));
    }

    #[test]
    fn detect_crlf_mixed_files() {
        assert!(detect_crlf("a\r\nb\r\nc"));
        assert!(!detect_crlf("a\nb\nc"));
        assert!(!detect_crlf("single"));
    }

    #[test]
    fn rows_delta_counts_added_and_removed() {
        assert_eq!(rows_delta("a\nb", "a\nb\nc\nd"), "+2");
        assert_eq!(rows_delta("a\nb\nc", "a"), "+0 / -2");
    }
}
