//! 文档摄入：真实读取文件 → 提取正文 → 父子切片。
//!
//! 支持格式：Markdown / 纯文本 / HTML / docx / pdf / xlsx / pptx；
//! docx/xlsx/pptx 走 doc 解析核心（结构与预览共享一条路径）；
//! 图片与其他二进制格式返回明确错误（需要 OCR / VLM 模型接入后支持）。

use std::path::Path;

use regex::Regex;

use crate::error::{AppError, AppResult};

/// 文档文件类型（与前端 DocFileType 对齐）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocKind {
    Pdf,
    Md,
    Docx,
    Xlsx,
    Pptx,
    Txt,
    Html,
    Image,
    /// 旧版二进制 Office 容器（.doc / .ppt）：非 zip，无法解析
    DocLegacy,
    File,
}

/// 按扩展名推断文档类型（与前端 detectDocType 一致）
pub fn detect_doc_type(file_name: &str) -> DocKind {
    let extension = file_name.rsplit('.').next().unwrap_or("").to_lowercase();
    match extension.as_str() {
        "pdf" => DocKind::Pdf,
        "md" | "markdown" => DocKind::Md,
        "docx" => DocKind::Docx,
        "doc" => DocKind::DocLegacy,
        "xlsx" | "xls" | "ods" => DocKind::Xlsx,
        "pptx" => DocKind::Pptx,
        "ppt" => DocKind::DocLegacy,
        "txt" => DocKind::Txt,
        "html" | "htm" => DocKind::Html,
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" => DocKind::Image,
        _ => DocKind::File,
    }
}

/// 近似 tokens 估算（与前端 estimateTokens 同口径：CJK 0.6 token/字 + 其余 4 字符/token）
pub fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let mut cjk = 0usize;
    for c in text.chars() {
        if matches!(c as u32,
            0x4E00..=0x9FFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
        ) {
            cjk += 1;
        }
    }
    let rest = text.chars().count() - cjk;
    ((cjk as f64 * 0.6).ceil() as usize + rest.div_ceil(4)).max(1)
}

/* ============ 正文提取 ============ */

/// 从文件提取 Markdown 风格正文
pub fn extract_text(path: &Path, kind: DocKind) -> AppResult<String> {
    match kind {
        DocKind::Txt | DocKind::Md => {
            let bytes = std::fs::read(path)?;
            Ok(clean_text(&String::from_utf8_lossy(&bytes)))
        }
        DocKind::Html => {
            let bytes = std::fs::read(path)?;
            Ok(html_to_text(&String::from_utf8_lossy(&bytes)))
        }
        // Office 三件套走 doc 解析核心（与预览共享一条解析路径）：
        // docx 保留标题/列表/表格结构 → Markdown 投影 → chunk_text 按 # 切节
        DocKind::Docx => {
            let doc = crate::doc::ooxml::parse_docx(path)?;
            Ok(crate::doc::blocks_to_markdown(&doc.blocks))
        }
        DocKind::Xlsx => {
            let doc = crate::doc::spreadsheet::parse_spreadsheet(path)?;
            let mut md = crate::doc::spreadsheet::sheets_to_markdown(&doc.sheets);
            // Excel 模板的设计说明 / 填写说明常在文本框（drawing）里，
            // calamine 只读单元格拿不到——补读文本框文本，否则切出来只有一张空表
            let drawing = crate::doc::spreadsheet::xlsx_drawing_text(path);
            if !drawing.is_empty() {
                md.push_str("\n\n");
                md.push_str(&drawing);
            }
            Ok(md)
        }
        DocKind::Pptx => {
            let doc = crate::doc::ooxml::parse_pptx(path)?;
            Ok(crate::doc::spreadsheet::slides_to_markdown(&doc))
        }
        DocKind::Pdf => pdf_to_text(path),
        DocKind::Image => Err(AppError::msg(
            "图片解析需要 OCR / VLM 模型支持，桌面端暂未接入；请改用文本类文档",
        )),
        DocKind::DocLegacy => Err(AppError::msg(
            "旧版二进制 Office 格式（.doc / .ppt）无法解析，请在 Office / WPS 中另存为 docx / pptx 后重试",
        )),
        DocKind::File => Err(AppError::msg(
            "暂不支持该文件格式的解析（支持 md / txt / html / docx / xlsx / pptx / pdf）",
        )),
    }
}

/// 规范换行并去掉 BOM
fn clean_text(text: &str) -> String {
    text.trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n")
}

/// HTML → 纯文本：去 script/style、去标签、还原常见实体
fn html_to_text(html: &str) -> String {
    let script = Regex::new(r"(?is)<(script|style)[^>]*>.*?</(script|style)>").expect("正则有效");
    let tags = Regex::new(r"(?s)<[^>]*>").expect("正则有效");
    let without = script.replace_all(html, "");
    let text = tags.replace_all(&without, "\n");
    text.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

/// pdf → 纯文本
fn pdf_to_text(path: &Path) -> AppResult<String> {
    let text = pdf_extract::extract_text(path)
        .map_err(|error| AppError::msg(format!("PDF 解析失败：{error}")))?;
    Ok(clean_text(&text))
}

/* ============ 父子切片 ============ */

/// 一个子切片（检索单元，与前端 DocChunk 对齐）
#[derive(Debug, Clone)]
pub struct ChildChunk {
    pub seq: usize,
    pub title: String,
    pub content: String,
    pub tokens: usize,
}

/// 一个分段（父级，上下文注入单元，与前端 DocSegment 对齐）：
/// 检索以 children（子切片）为粒度，命中后注入的是分段全文
#[derive(Debug, Clone)]
pub struct SegmentChunk {
    pub seq: usize,
    pub title: String,
    /// 分段全文（父片段装箱产物）
    pub content: String,
    pub tokens: usize,
    /// 该分段下按 child_max 装箱的子切片
    pub children: Vec<ChildChunk>,
}

/// 切片标题截断长度（字符）
const TITLE_MAX_CHARS: usize = 40;
/// 提炼标题截断长度（字符）：比章节标题短，更像「标题」
const DERIVED_TITLE_MAX_CHARS: usize = 24;
/// 无章节标题时内容归属的兜底节名（此类分段会尝试从正文提炼标题）
const DEFAULT_SECTION_TITLE: &str = "概述";
/// 标题行存在但内容为空（`## ` 后无文字）时的节名
const UNNAMED_SECTION_TITLE: &str = "未命名章节";
/// 单段硬切的句子边界（用于超长段落）
const SENTENCE_BOUNDARIES: [char; 10] = ['。', '！', '？', '；', '.', '!', '?', ';', '\n', '，'];

/// 在「父 · 子」路径标题的末段标注续号，保留父链（父级词仍可检索）。
/// 已有「（续 N）」时替换而不是追加——此前直接 format 叠加出
/// 「附录 A …（续 2）（续 2）」这类重复续号标题
fn title_with_continuation(path: &str, n: usize) -> String {
    let mut parts: Vec<String> = path.split(" · ").map(str::to_string).collect();
    if let Some(last) = parts.last_mut() {
        // 去掉末段已有的续号（支持嵌套叠加的多个续号）
        let mut base = last.clone();
        loop {
            let trimmed = base.trim_end();
            if let Some(open) = trimmed.rfind("（续 ") {
                if trimmed.ends_with('）') {
                    base = trimmed[..open].trim_end().to_string();
                    continue;
                }
            }
            break;
        }
        *last = format!("{base}（续 {n}）");
    }
    parts.join(" · ")
}

/// 标题截断：超长时保留尾部——当前段名是最具体的检索信号，
/// 被裁掉的只是最远的父链前缀；按「 · 」层级边界裁整段（截断单个
/// 标题反而产出「1 章 引言」这类残缺片段，丢弃了章节识别信号）
fn clamp_title_tail(title: String) -> String {
    let count = title.chars().count();
    if count <= TITLE_MAX_CHARS {
        return title;
    }
    let parts: Vec<&str> = title.split(" · ").collect();
    let mut kept: Vec<&str> = Vec::new();
    let mut used = 0usize;
    for part in parts.iter().rev() {
        let width = part.chars().count() + if kept.is_empty() { 0 } else { 3 };
        if !kept.is_empty() && used + width > TITLE_MAX_CHARS {
            break;
        }
        kept.push(part);
        used += width;
    }
    kept.reverse();
    let joined = kept.join(" · ");
    if joined.is_empty() {
        title.chars().skip(count - TITLE_MAX_CHARS).collect()
    } else {
        joined
    }
}

/// 从分段正文提炼标题（原文无章节标题时的兜底）：取首个实义行，
/// 剥列表 / 引用 / 有序序号标记，截断为短标题；标题行 / 表格行 /
/// 代码围栏 / 过短行跳过。失败返回 None（调用方回退原节名）。
fn derive_title_from_content(content: &str) -> Option<String> {
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('#')
            || trimmed.starts_with('|')
            || trimmed.starts_with("```")
        {
            continue;
        }
        // 剥无序列表 / 引用标记，再剥「1. / 2、 / 3）」类有序序号
        let stripped = trimmed
            .trim_start_matches(['-', '*', '>'])
            .trim()
            .trim_start_matches(|c: char| c.is_ascii_digit() || c == ' ')
            .trim_start_matches(['.', '、', '）', ')', ':', '：'])
            .trim();
        // 过短行（分隔线残片、单词）不足以概括内容
        if stripped.chars().count() < 6 {
            continue;
        }
        let mut title: String = stripped.chars().take(DERIVED_TITLE_MAX_CHARS).collect();
        if stripped.chars().count() > DERIVED_TITLE_MAX_CHARS {
            title.push('…');
        }
        return Some(title);
    }
    None
}

/// 列表块按列表项拆成独立段落（列表项之间无空行时也按项装箱）；
/// 非列表块整块保留（普通段落）。要求块内多数行是列表项才拆，
/// 避免普通多行段落被误拆。
fn split_list_block(block: &str) -> Vec<String> {
    let lines: Vec<&str> = block.lines().collect();
    let is_list_line = |line: &str| {
        let t = line.trim_start();
        t.starts_with("- ") || t.starts_with("* ") || t.starts_with("+ ") || {
            let digits = t.chars().take_while(|c| c.is_ascii_digit()).count();
            if digits == 0 || digits >= t.len() {
                false
            } else {
                let rest = &t[digits..];
                rest.starts_with(". ") || rest.starts_with('、')
            }
        }
    };
    let list_lines = lines.iter().filter(|line| is_list_line(line)).count();
    if lines.len() >= 2 && list_lines * 2 >= lines.len() {
        return lines.iter().map(|line| (*line).to_string()).collect();
    }
    vec![block.to_string()]
}

/// 把 Markdown 风格正文按标题分段、段落装箱为两级结构：
/// parentMaxTokens 装出「分段」（语义完整的父级，注入模型上下文），
/// childMaxTokens 在分段内再装箱「子切片」（检索单元，进 FTS / 向量）。
pub fn chunk_text(
    text: &str,
    parent_max_tokens: usize,
    child_max_tokens: usize,
) -> Vec<SegmentChunk> {
    let parent_max = parent_max_tokens.max(child_max_tokens);
    let child_max = child_max_tokens.max(32);

    // 1) 按标题（#/##/###…）切节：遇到新标题时把此前内容归属到上一标题，
    //    标题自身的正文从其下方行开始收集；末尾剩余内容归属最后标题。
    //    分段标题带**章节父链**（「范围与边界 · 覆盖范围」）——父标题的词
    //    （如 1.4 标题里的「边界」）参与子节分段的检索，否则只命中目录段
    let mut sections: Vec<(String, Vec<&str>)> = Vec::new();
    let mut heading_stack: Vec<(usize, String)> = Vec::new();
    let mut current_path = String::from(DEFAULT_SECTION_TITLE);
    let mut current_lines: Vec<&str> = Vec::new();
    let has_content = |lines: &Vec<&str>| lines.iter().any(|line| !line.trim().is_empty());
    for line in text.lines() {
        let trimmed = line.trim_start();
        let heading_level = trimmed.chars().take_while(|c| *c == '#').count();
        if heading_level > 0 && heading_level <= 6 && trimmed[heading_level..].starts_with(' ') {
            if has_content(&current_lines) {
                sections.push((std::mem::take(&mut current_path), std::mem::take(&mut current_lines)));
            }
            let mut title = trimmed[heading_level..].trim().to_string();
            if title.is_empty() {
                title = String::from(UNNAMED_SECTION_TITLE);
            }
            // 标题栈：弹出同级及更深的项，保留更浅的父级，形成「父 · 子」路径
            heading_stack.retain(|(level, _)| *level < heading_level);
            heading_stack.push((heading_level, title.clone()));
            current_path = heading_stack
                .iter()
                .map(|(_, title)| title.as_str())
                .collect::<Vec<_>>()
                .join(" · ");
            current_lines = Vec::new();
        } else {
            current_lines.push(line);
        }
    }
    if has_content(&current_lines) {
        sections.push((current_path, current_lines));
    }

    // 2) 每节按 parent_max 装箱成若干「父片段」——每个父片段即一个持久化分段
    let mut segments: Vec<SegmentChunk> = Vec::new();
    let mut seg_seq = 0usize;
    let mut child_seq = 0usize;
    for (path, lines) in sections {
        let body_lines: Vec<&str> = lines.iter().map(|line| line.trim_end()).collect();
        if body_lines.iter().all(|line| line.trim().is_empty()) {
            continue;
        }
        // 段落 = 连续非空行；列表块（连续列表项无空行）按列表项拆成独立单元，
        // 装箱时在项边界切分，避免整块列表被硬切在列表项中间（分段完整性）
        let paragraphs: Vec<String> = body_lines
            .split(|line| line.trim().is_empty())
            .filter(|group| !group.is_empty())
            .flat_map(|group| split_list_block(&group.join("\n")))
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();
        if paragraphs.is_empty() {
            continue;
        }
        // 父片段装箱
        let mut parent_parts: Vec<Vec<String>> = Vec::new();
        let mut current: Vec<String> = Vec::new();
        let mut current_tokens = 0usize;
        for paragraph in paragraphs {
            let tokens = estimate_tokens(&paragraph);
            if tokens > parent_max {
                // 单段超长：先按句边界切小再入箱
                for piece in split_long_paragraph(&paragraph, parent_max) {
                    let piece_tokens = estimate_tokens(&piece);
                    if !current.is_empty() && current_tokens + piece_tokens > parent_max {
                        parent_parts.push(std::mem::take(&mut current));
                        current_tokens = 0;
                    }
                    current.push(piece);
                    current_tokens += piece_tokens;
                }
            } else if !current.is_empty() && current_tokens + tokens > parent_max {
                parent_parts.push(std::mem::take(&mut current));
                current_tokens = 0;
                current.push(paragraph);
                current_tokens += tokens;
            } else {
                current.push(paragraph);
                current_tokens += tokens;
            }
        }
        if !current.is_empty() {
            parent_parts.push(current);
        }

        // 3) 父片段 → 分段（title 超长章节的续段标注续号）+ 其子切片。
        //    原文标题优先；兜底节名（概述 / 未命名章节）从各段正文提炼
        //    更有区分度的短标题——PDF 纯文本、DOCX 封面页等无标题文档
        //    不再整篇「概述（续 N）」，提炼失败才回退原节名
        for (part_index, part) in parent_parts.into_iter().enumerate() {
            let part_text = part.join("\n\n");
            let seg_title = if part_index == 0 {
                path.clone()
            } else {
                title_with_continuation(&path, part_index + 1)
            };
            let seg_title =
                if path == DEFAULT_SECTION_TITLE || path == UNNAMED_SECTION_TITLE {
                    derive_title_from_content(&part_text).unwrap_or(seg_title)
                } else {
                    // 续段附加内容提炼标题（真实信息，不只是「（续 N）」编号）
                    if part_index > 0 {
                        match derive_title_from_content(&part_text) {
                            Some(derived) => format!("{seg_title} · {derived}"),
                            None => seg_title,
                        }
                    } else {
                        seg_title
                    }
                };
            let mut children = pack_children(&part_text, child_max);
            for (child_index, child) in children.iter_mut().enumerate() {
                let first_line_heading = child
                    .content
                    .lines()
                    .next()
                    .is_some_and(|line| line.trim_start().starts_with('#'));
                if !first_line_heading {
                    child.title = if child_index == 0 {
                        seg_title.clone()
                    } else {
                        // 续片带原文 / 提炼标题（真实标题），而不只是续号
                        let base = title_with_continuation(&seg_title, child_index + 1);
                        match derive_title_from_content(&child.content) {
                            Some(derived) => format!("{base} · {derived}"),
                            None => base,
                        }
                    };
                }
                child_seq += 1;
                child.seq = child_seq;
                child.title = clamp_title_tail(std::mem::take(&mut child.title));
            }
            seg_seq += 1;
            let tokens = estimate_tokens(&part_text);
            segments.push(SegmentChunk {
                seq: seg_seq,
                title: clamp_title_tail(seg_title),
                content: part_text,
                tokens,
                children,
            });
        }
    }
    segments
}

/// 超长段落按句边界切成不超过 max_tokens 的片段
fn split_long_paragraph(paragraph: &str, max_tokens: usize) -> Vec<String> {
    let mut pieces: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut current_tokens = 0usize;
    let mut sentence = String::new();
    for c in paragraph.chars() {
        sentence.push(c);
        if SENTENCE_BOUNDARIES.contains(&c) {
            let tokens = estimate_tokens(&sentence);
            if !current.is_empty() && current_tokens + tokens > max_tokens {
                pieces.push(std::mem::take(&mut current));
                current_tokens = 0;
            }
            current.push_str(&sentence);
            current_tokens += tokens;
            sentence.clear();
        }
    }
    if !sentence.is_empty() {
        current.push_str(&sentence);
    }
    if !current.is_empty() {
        pieces.push(current);
    }
    pieces
}

/// 把父片段文本装箱为不超过 child_max 的子切片（按段落 / 句边界）
fn pack_children(text: &str, child_max: usize) -> Vec<ChildChunk> {
    let mut children: Vec<ChildChunk> = Vec::new();
    let mut current = String::new();
    let mut current_tokens = 0usize;
    let paragraphs: Vec<&str> = text.split("\n\n").filter(|p| !p.trim().is_empty()).collect();
    for paragraph in paragraphs {
        let tokens = estimate_tokens(paragraph);
        if tokens > child_max {
            // 段落本身超长：句级切分
            for piece in split_long_paragraph(paragraph, child_max) {
                let piece_tokens = estimate_tokens(&piece);
                if !current.is_empty() && current_tokens + piece_tokens > child_max {
                    children.push(make_child(&current));
                    current.clear();
                    current_tokens = 0;
                }
                if !current.is_empty() {
                    current.push_str("\n\n");
                }
                current.push_str(&piece);
                current_tokens += piece_tokens;
            }
        } else if !current.is_empty() && current_tokens + tokens > child_max {
            children.push(make_child(&current));
            current.clear();
            current_tokens = 0;
            current.push_str(paragraph);
            current_tokens += tokens;
        } else {
            if !current.is_empty() {
                current.push_str("\n\n");
            }
            current.push_str(paragraph);
            current_tokens += tokens;
        }
    }
    if !current.trim().is_empty() {
        children.push(make_child(&current));
    }
    children
}

fn make_child(content: &str) -> ChildChunk {
    let content = content.trim().to_string();
    // 标题取首个 Markdown 标题行（去 # 前缀）或首行
    let first_line = content.lines().next().unwrap_or("").trim();
    let title = if first_line.starts_with('#') {
        first_line.trim_start_matches('#').trim().to_string()
    } else {
        first_line.to_string()
    };
    let tokens = estimate_tokens(&content);
    ChildChunk {
        seq: 0,
        title,
        content,
        tokens,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimate_tokens_matches_frontend_heuristic() {
        assert_eq!(estimate_tokens(""), 0);
        // CJK 约 0.6 token/字：3 字 → ceil(1.8) = 2
        assert_eq!(estimate_tokens("方寸阁"), 2);
        // 其余约 4 字符/token：4 字母 → 1
        assert_eq!(estimate_tokens("abcd"), 1);
        assert_eq!(estimate_tokens("abcdefgh"), 2);
    }

    #[test]
    fn detect_doc_type_by_extension() {
        assert_eq!(detect_doc_type("手册.md"), DocKind::Md);
        assert_eq!(detect_doc_type("白皮书.PDF"), DocKind::Pdf);
        assert_eq!(detect_doc_type("纪要.docx"), DocKind::Docx);
        assert_eq!(detect_doc_type("截图.PNG"), DocKind::Image);
        assert_eq!(detect_doc_type("无扩展名"), DocKind::File);
    }

    #[test]
    fn chunk_text_splits_sections_and_numbers_chunks() {
        let text = [
            "# 方寸阁产品白皮书",
            "",
            "## 产品定位",
            "",
            "方寸阁是面向个人与团队的 AI 工作台。",
            "",
            "## 核心能力",
            "",
            "多模型会话与知识大脑两大能力。",
        ]
        .join("\n");
        let segments = chunk_text(&text, 1024, 256);
        assert!(segments.len() >= 2);
        // 分段与子切片各自带非空内容、文档内递增序号与标题（取章节名）
        for (position, segment) in segments.iter().enumerate() {
            assert!(!segment.content.trim().is_empty());
            assert_eq!(segment.seq, position + 1);
            assert!(!segment.title.is_empty());
            assert!(!segment.children.is_empty());
            assert!(segment.children.iter().all(|c| !c.content.trim().is_empty()));
        }
        assert!(segments.iter().any(|s| s.title.contains("产品定位")));
        assert!(segments.iter().any(|s| s.title.contains("核心能力")));
        // 子切片 seq 全文档递增
        let child_seqs: Vec<usize> = segments
            .iter()
            .flat_map(|s| s.children.iter().map(|c| c.seq))
            .collect();
        let sorted: Vec<usize> = child_seqs.clone();
        let mut expected = sorted.clone();
        expected.sort_unstable();
        assert_eq!(sorted, expected);
        // 分段全文应包含其子切片的内容（父级是完整的注入单元）
        for segment in &segments {
            for child in &segment.children {
                assert!(
                    segment.content.contains(&child.content),
                    "分段全文应覆盖子切片「{}」",
                    child.title
                );
            }
        }
    }

    #[test]
    fn chunk_text_packs_oversize_sections_into_children() {
        // 每段 ~14 tokens 的长文档（child_max=32）应在分段内拆出多个子切片
        let paragraph = "这是一段中文文本用于测试装箱逻辑。".repeat(3);
        let text = format!("## 长章节\n\n{}\n\n{}\n\n{}", paragraph, paragraph, paragraph);
        let segments = chunk_text(&text, 512, 32);
        assert!(!segments.is_empty());
        let child_total: usize = segments.iter().map(|s| s.children.len()).sum();
        assert!(child_total >= 2, "超长父片段应在子切片级继续装箱，实际 {child_total}");
        // 分段全文覆盖全部子切片内容（父级语义完整）
        for segment in &segments {
            for child in &segment.children {
                assert!(segment.content.contains(&child.content));
            }
        }
    }

    #[test]
    fn chunk_text_splits_long_section_into_multiple_segments() {
        // 章节超过 parent_max 时拆出多个分段，续段标题带「（续 N）」
        let paragraph = "这是一段中文文本用于测试分段装箱逻辑。".repeat(30);
        let text = format!("## 超长章节\n\n{paragraph}");
        let segments = chunk_text(&text, 128, 32);
        assert!(segments.len() >= 2, "超长章节应拆出多个分段，实际 {}", segments.len());
        assert_eq!(segments[0].title, "超长章节");
        assert!(segments[1].title.starts_with("超长章节（续"));
    }

    #[test]
    fn derive_title_from_content_rules() {
        // 纯文本首行直接提炼；24 字内不截断
        assert_eq!(
            derive_title_from_content("员工差旅报销管理制度（试行版）\n第二条 本制度适用于全体员工。"),
            Some("员工差旅报销管理制度（试行版）".to_string())
        );
        // 表格行 / 标题行 / 围栏全部跳过 → 提炼失败
        assert_eq!(derive_title_from_content("| 列A | 列B |\n| --- | --- |"), None);
        assert_eq!(derive_title_from_content("### 标题\n| a | b |"), None);
        // 有序序号标记剥离
        assert_eq!(
            derive_title_from_content("1. 报销申请流程与审批要求说明"),
            Some("报销申请流程与审批要求说明".to_string())
        );
        // 过短行跳过、向下继续找
        assert_eq!(
            derive_title_from_content("---\n短行\n这是一段足够长的正文首行"),
            Some("这是一段足够长的正文首行".to_string())
        );
        // 超长首行按 24 字截断加省略号
        let long_line = "这是一行特别长的正文内容用来验证标题截断行为是否正确。";
        let derived = derive_title_from_content(long_line).unwrap();
        assert!(derived.ends_with('…'));
        assert!(derived.chars().count() <= DERIVED_TITLE_MAX_CHARS + 1);
    }

    #[test]
    fn untitled_documents_get_derived_segment_titles() {
        // PDF 纯文本形态：无任何标题 → 分段标题从正文提炼（不再笼统「概述」）
        let paragraph = "员工差旅报销管理制度适用于全体正式员工，出差前需提交申请。";
        let text = format!("{paragraph}\n\n{}", paragraph.repeat(3));
        let segments = chunk_text(&text, 64, 32);
        assert!(!segments.is_empty());
        assert!(
            segments.iter().all(|s| s.title != DEFAULT_SECTION_TITLE),
            "无标题文档的分段标题应被提炼，实际 {:?}",
            segments.iter().map(|s| &s.title).collect::<Vec<_>>()
        );
        assert!(segments[0].title.starts_with("员工差旅报销管理制度"));
        // 首个子切片继承提炼标题
        assert_eq!(segments[0].children[0].title, segments[0].title);
    }

    #[test]
    fn titled_documents_keep_original_headings() {
        // 原文标题优先：有章节标题的文档不提炼
        let text = "## 产品定位\n\n面向个人与团队的 AI 工作台。";
        let segments = chunk_text(&text, 1024, 256);
        assert_eq!(segments[0].title, "产品定位");
        assert_eq!(segments[0].children[0].title, "产品定位");
    }

    #[test]
    fn nested_headings_compose_parent_path_titles() {
        // 章节父链：子节分段标题带父标题——否则父标题里的词（如 1.4 标题里的
        // 「边界」）不参与子节检索，查询只能命中目录段，正文永远检不到
        let text = [
            "# 权限细化设计文档",
            "",
            "## 1.4 范围与边界",
            "",
            "### 1.4.1 覆盖范围",
            "",
            "平台级功能权限与数据权限的配置化改造。",
            "",
            "### 1.4.2 不涵盖范围",
            "",
            "认证方式改造、多租户隔离不在本次范围。",
        ]
        .join("\n");
        let segments = chunk_text(&text, 1024, 256);
        let covered = segments
            .iter()
            .find(|s| s.title.contains("覆盖范围"))
            .expect("覆盖范围分段应存在");
        assert!(
            covered.title.contains("范围与边界"),
            "子节分段标题应带父链，实际 {}",
            covered.title
        );
        let excluded = segments
            .iter()
            .find(|s| s.title.contains("不涵盖范围"))
            .expect("不涵盖范围分段应存在");
        assert!(excluded.title.contains("范围与边界"));
        // 子切片继承路径标题
        assert_eq!(covered.children[0].title, covered.title);
        // 无子标题的平级章节保持单级标题
        let root = segments.iter().find(|s| s.title.contains("权限细化设计文档"));
        assert!(root.is_some() || segments[0].title.contains("权限细化设计文档"));
    }

    #[test]
    fn continuation_title_does_not_stack_numbers() {
        // 续号替换而不是叠加：此前对已含「（续 N）」的标题追加会产出「（续 2）（续 3）」
        let title = title_with_continuation("附录 A 权限点初始目录（续 2）", 3);
        assert_eq!(title, "附录 A 权限点初始目录（续 3）");
        // 多层叠加也归一为单个续号
        let title = title_with_continuation("附录 A 权限点初始目录（续 2）（续 2）", 3);
        assert_eq!(title, "附录 A 权限点初始目录（续 3）");
        // 未含续号的正常追加
        let title = title_with_continuation("第 1 章 引言 · 1.4 范围与边界", 2);
        assert_eq!(title, "第 1 章 引言 · 1.4 范围与边界（续 2）");
    }

    #[test]
    fn list_blocks_split_at_item_boundaries() {
        // 列表块（无空行分隔的列表项）按项拆分，装箱不切在列表项中间
        let items: Vec<String> = (0..12)
            .map(|i| format!("- 第 {i} 条列表项内容说明，用于验证列表按项装箱的完整性边界。"))
            .collect();
        let text = format!("## 验收标准

{}", items.join("
"));
        let segments = chunk_text(&text, 128, 64);
        assert!(segments.len() >= 2, "超长列表应拆出多个分段，实际 {}", segments.len());
        for segment in &segments {
            // 每个分段内的每一行都应是完整列表项（以 - 开头、以句号结尾）
            for line in segment.content.lines().filter(|l| !l.trim().is_empty()) {
                assert!(
                    line.trim_start().starts_with("- ") && line.trim_end().ends_with('。'),
                    "分段不得切在列表项中间，实际行：{line}"
                );
            }
        }
        // 列表项内容完整保留（不丢条目）
        let total_lines = segments
            .iter()
            .flat_map(|s| s.content.lines())
            .filter(|l| !l.trim().is_empty())
            .count();
        assert_eq!(total_lines, 12);
    }

    #[test]
    fn clamp_title_tail_keeps_whole_path_segments() {
        // 超长父链按「 · 」层级边界裁前缀，不截断单个标题成残片；
        // 其下子切片标题继承截断后的段标题（再拼「（续 N）」超长，故只断言有界）
        let title = "第 1 章 引言 · 1.4 范围与边界 · 1.4.3 关于“数据源重构”的界定 · 超长续段标题重复以超过四十字符上限";
        let segments = chunk_text(&format!("# {title}\n\n正文。"), 1024, 256);
        let seg_title = &segments[0].title;
        assert!(seg_title.chars().count() <= TITLE_MAX_CHARS, "实际 {seg_title}");
        assert!(
            seg_title.starts_with("1.4.3") || seg_title.contains(" · "),
            "应保留完整路径段，实际 {seg_title}"
        );
        assert!(
            !seg_title.contains(" 1 章") && !seg_title.contains("1 章"),
            "不应截出残缺前缀，实际 {seg_title}"
        );
        // 短标题原样保留
        assert_eq!(
            clamp_title_tail("1.4 范围与边界 · 1.4.1 涵盖范围".to_string()),
            "1.4 范围与边界 · 1.4.1 涵盖范围"
        );
    }
}
