//! 工作区文件工具：list_files / read_file / write_file / edit_file。
//! 全部复用既有安全链（commands::normalize_rel / read_workspace_text /
//! fsops 原子写与唯一性校验），这里只做模型入参的解析与结果文本的组装。

use serde_json::{json, Value};

use crate::{commands, fsops};

use super::ToolOutcome;

/// 读取结果给模型的最大行数（对标 ZCode Read 的分页口径；行号 + TAB + 内容）
const READ_MAX_LINES: usize = 2000;
/// 单次读取输出的 token 上限（对齐 ZCode READ_MAX_OUTPUT_TOKENS = 25k）：
/// 防止压缩成单行的 HTML / 日志把整轮 prompt 撑爆
const READ_MAX_OUTPUT_TOKENS: usize = 25_000;

/// 数值入参（缺省 / 类型不对返回 None）
fn arg_usize(args: &Value, key: &str) -> Option<usize> {
    args.get(key).and_then(Value::as_u64).map(|v| v as usize)
}

/// list_files：递归扫描工作区（或其子目录），返回相对路径清单
pub fn list_files(roots: &[String], args: &Value) -> ToolOutcome {
    if roots.is_empty() {
        return ToolOutcome::error("未关联项目工作区，文件工具不可用");
    }
    // 子目录：限定在根内的相对路径
    let mut scoped_roots: Vec<String> = roots.to_vec();
    if let Some(subdir) = args.get("subdir").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
        let cleaned = subdir.trim().trim_start_matches('/');
        match commands::normalize_rel(cleaned) {
            Ok(rel) => {
                scoped_roots = roots
                    .iter()
                    .map(|root| {
                        let mut path = std::path::PathBuf::from(root);
                        for segment in rel.split('/') {
                            path.push(segment);
                        }
                        path.to_string_lossy().to_string()
                    })
                    .filter(|path| std::path::Path::new(path).is_dir())
                    .collect();
                if scoped_roots.is_empty() {
                    return ToolOutcome::error(format!("子目录不存在：{cleaned}"));
                }
            }
            Err(error) => return ToolOutcome::error(error.to_string()),
        }
    }
    let filter = args
        .get("filter")
        .and_then(Value::as_str)
        .map(|s| s.to_lowercase())
        .filter(|s| !s.is_empty());
    let max_entries = 300usize;
    let entries = commands::fs_entries(&scoped_roots, Some(max_entries));
    if entries.is_empty() {
        return ToolOutcome::simple("工作区（或该子目录）为空：没有任何文件。".to_string());
    }
    let mut lines: Vec<String> = Vec::new();
    let mut omitted = 0usize;
    for entry in &entries {
        if filter.is_some() && !entry.path.to_lowercase().contains(filter.as_deref().unwrap_or("")) {
            continue;
        }
        if lines.len() >= max_entries {
            omitted += 1;
            continue;
        }
        lines.push(if entry.kind == "folder" {
            format!("{}/", entry.path)
        } else {
            entry.path.clone()
        });
    }
    let header = format!(
        "共 {} 项（目录以 / 结尾）{}：",
        lines.len(),
        if omitted > 0 { format!("，超出上限省略 {omitted} 项") } else { String::new() }
    );
    ToolOutcome::simple(format!("{header}\n{}", lines.join("\n")))
}

/// 把一段完整文本按 offset/limit 分页为「行号 + TAB + 内容」。
/// `note` 非空时在正文前加一行来源说明（文档提取 / 视觉转写）。
/// 输出同时受行数与 token 上限约束；超限时收缩到能放下的范围并给出下一页 offset。
pub fn paginate_text(content: &str, args: &Value, note: Option<&str>) -> ToolOutcome {
    let rows: Vec<&str> = content
        .split('\n')
        .map(|row| row.strip_suffix('\r').unwrap_or(row))
        .collect();
    let total = rows.len();
    let offset = arg_usize(args, "offset").unwrap_or(1).max(1); // 1-based
    let limit = arg_usize(args, "limit").unwrap_or(READ_MAX_LINES).clamp(1, 4000);
    if offset > total {
        return ToolOutcome::error(format!(
            "offset 越界：文件共 {total} 行，请求从第 {offset} 行开始"
        ));
    }
    let requested_end = (offset + limit - 1).min(total);
    let note_line = note.map(|text| format!("[{text}]\n")).unwrap_or_default();
    let mut budget = READ_MAX_OUTPUT_TOKENS.saturating_sub(crate::ingest::estimate_tokens(&note_line));

    let mut out = String::new();
    let mut last_shown = offset - 1;
    let mut truncated_by_tokens = false;
    let mut clipped_line = false;
    for (index, row) in rows[offset - 1..requested_end].iter().enumerate() {
        let line_no = offset + index;
        let line = format!("{line_no}\t{row}\n");
        let cost = crate::ingest::estimate_tokens(&line);
        if cost > budget {
            if last_shown == offset - 1 {
                // 首行就超预算（常见于压缩成单行的 HTML / 日志）：按实际字符密度
                // 截断该行，避免直接返回空页；提示改用更窄范围或 grep 定位
                let chars = row.chars().count().max(1);
                let per_char = (cost as f64 / chars as f64).max(0.01);
                let keep = ((budget as f64 / per_char) * 0.85).floor() as usize;
                let clipped: String = row.chars().take(keep.max(1)).collect();
                out.push_str(&format!("{line_no}\t{clipped}\n"));
                last_shown = line_no;
                truncated_by_tokens = true;
                clipped_line = true;
            } else {
                truncated_by_tokens = true;
            }
            break;
        }
        budget = budget.saturating_sub(cost);
        out.push_str(&line);
        last_shown = line_no;
    }
    if last_shown < offset {
        last_shown = offset;
    }

    let mut tail = String::new();
    if last_shown < total {
        if truncated_by_tokens {
            tail.push_str(&format!(
                "\n[已截断：本次输出超过 {} tokens 上限，仅显示第 {offset}–{last_shown} 行（共 {total} 行）。用 offset={} 继续读取，或先用 grep 定位关键区域；不要只凭部分内容下结论。]",
                READ_MAX_OUTPUT_TOKENS,
                last_shown + 1
            ));
        } else {
            tail.push_str(&format!(
                "\n[已截断：显示第 {offset}–{last_shown} 行，共 {total} 行。用 offset={} 继续读取下一段，或先用过滤手段定位关键区域。不要只凭部分内容下结论。]",
                last_shown + 1
            ));
        }
    } else if clipped_line {
        tail.push_str(&format!(
            "\n[单行内容超过 {} tokens 上限，已按字符截断；如需完整内容请用 grep 定位，或改用更窄的读取范围。]",
            READ_MAX_OUTPUT_TOKENS
        ));
    }
    ToolOutcome::simple(format!("{note_line}{out}{tail}"))
}

/// read_file：cat -n 风格（行号 + TAB），支持 offset/limit 分页
pub fn read_file(roots: &[String], args: &Value) -> ToolOutcome {
    let Some(path) = args.get("path").and_then(Value::as_str) else {
        return ToolOutcome::error("缺少必填参数 path");
    };
    let content = match commands::read_workspace_text(roots, path) {
        Ok(content) => content,
        Err(error) => return ToolOutcome::error(error.to_string()),
    };
    paginate_text(&content, args, None)
}

/// write_file：新建 / 覆盖（真实落盘 + 行级 diff）
pub fn write_file(roots: &[String], args: &Value) -> ToolOutcome {
    let Some(path) = args.get("path").and_then(Value::as_str) else {
        return ToolOutcome::error("缺少必填参数 path");
    };
    let Some(content) = args.get("content").and_then(Value::as_str) else {
        return ToolOutcome::error("缺少必填参数 content");
    };
    match fsops::write_file(roots, path, content, false) {
        Ok(outcome) => {
            let verb = if outcome.created { "已新建文件" } else { "已更新文件" };
            let mut text = format!(
                "{verb}：{}（{}）。文件内容已是最新，无需重新读取。",
                outcome.path, outcome.line_delta
            );
            if outcome.patch.is_empty() {
                text.push_str("（内容与原文件一致，没有产生改动）");
            }
            ToolOutcome::simple(text).with_payload(json!({
                "path": outcome.path,
                "lineDelta": outcome.line_delta,
                "lines": outcome.lines,
                "created": outcome.created,
                "action": if outcome.created { "create" } else { "overwrite" },
                "temporary": args.get("temporary").and_then(Value::as_bool).unwrap_or(false),
                "patch": serde_json::to_value(&outcome.patch).unwrap_or(Value::Null),
            }))
        }
        Err(error) => ToolOutcome::error(error.to_string()),
    }
}

/// edit_file：字符串替换（唯一性校验在 fsops 内）
pub fn edit_file(roots: &[String], args: &Value) -> ToolOutcome {
    let Some(path) = args.get("path").and_then(Value::as_str) else {
        return ToolOutcome::error("缺少必填参数 path");
    };
    let Some(old_string) = args.get("old_string").and_then(Value::as_str) else {
        return ToolOutcome::error("缺少必填参数 old_string");
    };
    let Some(new_string) = args.get("new_string").and_then(Value::as_str) else {
        return ToolOutcome::error("缺少必填参数 new_string");
    };
    let replace_all = args.get("replace_all").and_then(Value::as_bool).unwrap_or(false);
    match fsops::edit_file(roots, path, old_string, new_string, replace_all) {
        Ok(outcome) => {
            let text = format!(
                "已修改文件：{}（{}）。文件内容已是最新，无需重新读取。",
                outcome.path, outcome.line_delta
            );
            ToolOutcome::simple(text).with_payload(json!({
                "path": outcome.path,
                "lineDelta": outcome.line_delta,
                "lines": outcome.lines,
                "created": false,
                "action": "edit",
                "temporary": args.get("temporary").and_then(Value::as_bool).unwrap_or(false),
                "patch": serde_json::to_value(&outcome.patch).unwrap_or(Value::Null),
            }))
        }
        Err(error) => ToolOutcome::error(error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paginate_text_pages_with_offset() {
        let content = "a\nb\nc\n";
        let first = paginate_text(content, &json!({ "limit": 2 }), None);
        assert!(!first.is_error, "{}", first.model_text);
        assert!(first.model_text.contains("1\ta"), "{}", first.model_text);
        assert!(first.model_text.contains("2\tb"), "{}", first.model_text);
        assert!(first.model_text.contains("offset=3"), "{}", first.model_text);
        assert!(!first.model_text.contains("3\tc"), "{}", first.model_text);

        let second = paginate_text(content, &json!({ "offset": 3 }), None);
        assert!(second.model_text.contains("3\tc"), "{}", second.model_text);
        assert!(!second.model_text.contains("已截断"), "{}", second.model_text);
    }

    #[test]
    fn paginate_text_notes_document_source() {
        let outcome = paginate_text(
            "标题\n正文",
            &json!({}),
            Some("文档正文已提取：a.docx（Markdown 投影）"),
        );
        assert!(
            outcome.model_text.starts_with("[文档正文已提取：a.docx"),
            "{}",
            outcome.model_text
        );
        assert!(outcome.model_text.contains("1\t标题"), "{}", outcome.model_text);
    }

    #[test]
    fn paginate_text_caps_single_long_line() {
        // 压缩成单行的 HTML / 日志：行数很少但一行极大，必须按字符截断
        let content = "x".repeat(400_000);
        let outcome = paginate_text(&content, &json!({}), None);
        assert!(!outcome.is_error, "{}", outcome.model_text);
        assert!(
            outcome.model_text.contains("tokens 上限"),
            "{}",
            &outcome.model_text[..outcome.model_text.len().min(400)]
        );
        assert!(
            outcome.model_text.len() < 200_000,
            "输出应被 token 上限截断，实际 {} 字节",
            outcome.model_text.len()
        );
    }

    #[test]
    fn paginate_text_caps_many_lines() {
        let content = (0..8_000)
            .map(|index| format!("line-{index}-{}", "y".repeat(80)))
            .collect::<Vec<_>>()
            .join("\n");
        let outcome = paginate_text(&content, &json!({}), None);
        assert!(!outcome.is_error, "{}", outcome.model_text);
        assert!(
            outcome.model_text.contains("tokens 上限"),
            "{}",
            &outcome.model_text[..outcome.model_text.len().min(400)]
        );
        assert!(outcome.model_text.contains("共 8000 行"), "{}", outcome.model_text);
    }
}

