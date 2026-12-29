//! 统一文档解析核心：把 docx / xlsx / pptx / pdf / 图片解析为共享中间表示
//! （`DocContent`），同时服务两个消费方——
//! - **预览**：`fs_preview_file`（工作区真实文件）与 `doc_preview_doc`（知识库副本）
//!   经 IPC 返回结构化 JSON，前端查看器按真数据渲染；
//! - **摄入**：`ingest::extract_text` 走 `blocks → Markdown 投影`，让 chunk_text 的
//!   标题切节对 Office 文档恢复工作（修复旧正则剥标签丢结构的欠账）。
//!
//! 规模上限在解析侧钳制（blocks / 行列 / 图片字节），超限置 `meta.truncated`，
//! 保证单条 IPC 消息体量可控。serde 形状由文件末单测守护（协议.rs 先例）。

pub mod media;
pub mod ooxml;
pub mod pdf;
pub mod spreadsheet;

use std::path::Path;

use serde::Serialize;

use crate::error::{AppError, AppResult};

/* ============ 中间表示 ============ */

/// 富文本块（docx / pdf / odt 兜底共用）
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Block {
    Heading { level: u8, text: String },
    Paragraph { text: String },
    List { ordered: bool, items: Vec<ListItem> },
    Table { rows: Vec<Vec<String>> },
}

/// 列表条目：depth 为嵌套层级（docx numPr/ilvl 折算，0 = 顶层；无层级信息时恒 0）
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListItem {
    pub text: String,
    pub depth: u8,
}

/// 电子表格（xlsx / xls / ods）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sheet {
    pub name: String,
    pub rows: Vec<Vec<String>>,
    /// 该 sheet 行数或列数触顶被裁
    pub truncated: bool,
}

/// 幻灯片页（pptx）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slide {
    pub title: String,
    pub paragraphs: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocMeta {
    /// 页数（pdf / pptx；docx 不精确可得时为 None）
    pub pages: Option<usize>,
    /// 任一维度触顶裁减
    pub truncated: bool,
}

/// 一次文档解析的结果（预览与摄入共用；serde 形状与前端 lib/doc-view.ts 对齐）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocContent {
    /// "docx" | "xlsx" | "pptx" | "pdf" | "image"
    pub kind: &'static str,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocks: Vec<Block>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sheets: Vec<Sheet>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub slides: Vec<Slide>,
    /// 图片预览的 data URL（base64 内联，img 标签直接可用）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_url: Option<String>,
    pub meta: DocMeta,
}

/* ============ 规模上限 ============ */

pub const MAX_BLOCKS: usize = 4000;
pub const MAX_SHEET_ROWS: usize = 500;
pub const MAX_SHEET_COLS: usize = 50;
pub const MAX_SHEETS: usize = 20;
pub const MAX_SLIDES: usize = 200;
pub const MAX_IMAGE_BYTES: u64 = 4 * 1024 * 1024;

/* ============ 格式识别 ============ */

/// 文档预览支持的格式族（按扩展名；与 ingest::detect_doc_type 的格式清单同源）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocFormat {
    Docx,
    Xlsx,
    Pptx,
    Pdf,
    Image,
    /// 旧版二进制 Office（.doc / .ppt）：无法解析，友好报错
    LegacyOffice,
    Other,
}

pub fn detect_format(file_name: &str) -> DocFormat {
    let extension = file_name.rsplit('.').next().unwrap_or("").to_lowercase();
    match extension.as_str() {
        "docx" => DocFormat::Docx,
        "doc" | "ppt" => DocFormat::LegacyOffice,
        "xlsx" | "xls" | "ods" => DocFormat::Xlsx,
        "pptx" => DocFormat::Pptx,
        "pdf" => DocFormat::Pdf,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" => DocFormat::Image,
        _ => DocFormat::Other,
    }
}

/* ============ 入口分发 ============ */

/// 按格式解析文件为 DocContent（预览入口；摄入侧直接用各 parse_* 细粒度函数）
pub fn parse_for_preview(path: &Path, file_name: &str) -> AppResult<DocContent> {
    match detect_format(file_name) {
        DocFormat::Docx => ooxml::parse_docx(path),
        DocFormat::Xlsx => spreadsheet::parse_spreadsheet(path),
        DocFormat::Pptx => ooxml::parse_pptx(path),
        DocFormat::Pdf => parse_pdf(path),
        DocFormat::Image => parse_image(path, file_name),
        DocFormat::LegacyOffice => Err(AppError::msg(
            "旧版二进制 Office 格式（.doc / .ppt）无法解析，请在 Office / WPS 中另存为 docx / pptx 后重试",
        )),
        DocFormat::Other => Err(AppError::msg("该文件类型不走文档解析通道")),
    }
}

/// pdf → 纯文本（panic 防护，摄入与预览共用）。
/// pdf_extract 对损坏 / 特殊构造的 PDF（如缺 MediaBox 的纯图扫描件）会直接
/// panic——发生在 tauri 同步命令里时嵌在 WebView2 的 FFI 回调边界内
/// （panic in a function that cannot unwind）会直接 abort 整个进程（闪退），
/// 发生在 async 管线任务里则静默炸死该轮处理，因此必须 catch_unwind 防穿透。
pub fn extract_pdf_text_guarded(path: &Path) -> AppResult<String> {
    let outcome = std::panic::catch_unwind(|| pdf_extract::extract_text(path));
    match outcome {
        Ok(Ok(text)) => Ok(text),
        Ok(Err(error)) => Err(AppError::msg(format!("PDF 解析失败：{error}"))),
        Err(_) => Err(AppError::msg(
            "PDF 文本层解析异常（可能为纯图扫描件或已损坏）",
        )),
    }
}

/// pdf → 段落块流（A-08：按换页符分页 + lopdf 书签目录；页 / 章节标题进块流，
/// 与摄入侧 `pdf::compose_markdown` 同结构）
pub fn parse_pdf(path: &Path) -> AppResult<DocContent> {
    let document = pdf::extract_pdf_document_guarded(path)?;
    let pages = document.pages.len();
    let (blocks, truncated) = document.to_blocks();
    Ok(DocContent {
        kind: "pdf",
        blocks,
        sheets: Vec::new(),
        slides: Vec::new(),
        data_url: None,
        meta: DocMeta { pages: Some(pages), truncated },
    })
}

/// 已有纯文本 → pdf 型段落块流（扫描 PDF 预览回退）：pdf_extract 对纯图扫描件
/// 解不出文本层必然报错，但视觉转写文本已落 doc_texts——预览回退展示转写内容。
pub fn text_as_pdf_content(text: &str) -> DocContent {
    let normalized = text.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    let mut blocks: Vec<Block> = Vec::new();
    let mut truncated = false;
    let mut paragraph: Vec<&str> = Vec::new();
    let flush = |blocks: &mut Vec<Block>, paragraph: &mut Vec<&str>, truncated: &mut bool| {
        let body = paragraph.join("\n");
        paragraph.clear();
        let trimmed = body.trim();
        if trimmed.is_empty() {
            return;
        }
        if blocks.len() >= MAX_BLOCKS {
            *truncated = true;
            return;
        }
        blocks.push(Block::Paragraph { text: trimmed.to_string() });
    };
    for line in normalized.lines() {
        let trimmed = line.trim_end();
        let heading_level = trimmed.chars().take_while(|ch| *ch == '#').count();
        if heading_level > 0
            && heading_level <= 6
            && trimmed[heading_level..].starts_with(' ')
        {
            flush(&mut blocks, &mut paragraph, &mut truncated);
            if truncated {
                break;
            }
            let title = trimmed[heading_level..].trim();
            if title.is_empty() {
                continue;
            }
            if blocks.len() >= MAX_BLOCKS {
                truncated = true;
                break;
            }
            blocks.push(Block::Heading {
                level: heading_level as u8,
                text: title.to_string(),
            });
        } else if trimmed.trim().is_empty() {
            flush(&mut blocks, &mut paragraph, &mut truncated);
            if truncated {
                break;
            }
        } else {
            paragraph.push(trimmed);
        }
    }
    if !truncated {
        flush(&mut blocks, &mut paragraph, &mut truncated);
    }
    DocContent {
        kind: "pdf",
        blocks,
        sheets: Vec::new(),
        slides: Vec::new(),
        data_url: None,
        meta: DocMeta { pages: None, truncated },
    }
}

/// 图片 → base64 data URL（≤4MB；超限报友好错误，前端占位可展示原因）
pub fn parse_image(path: &Path, file_name: &str) -> AppResult<DocContent> {
    let size = std::fs::metadata(path)?.len();
    if size > MAX_IMAGE_BYTES {
        return Err(AppError::msg(format!(
            "图片过大（{} MB），暂不支持内嵌预览",
            (size as f64 / 1024.0 / 1024.0 * 10.0).round() / 10.0
        )));
    }
    let bytes = std::fs::read(path)?;
    use base64::Engine;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(DocContent {
        kind: "image",
        blocks: Vec::new(),
        sheets: Vec::new(),
        slides: Vec::new(),
        data_url: Some(format!("data:{};base64,{encoded}", mime_of(file_name))),
        meta: DocMeta { pages: None, truncated: false },
    })
}

fn mime_of(file_name: &str) -> &'static str {
    match file_name.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

/* ============ Markdown 投影（摄入复用） ============ */

/// 行矩阵 → Markdown 表格投影（全格式共享单一事实源，A-23：xlsx/docx/pptx
/// 的表格都经此投影，配合切片层 split_table_block 保证行完整 + 表头重复）：
/// - 全空行过滤；
/// - 前导「单一值行」（横向合并的标题，合并填充后全列同值）→ `**标题**` 文本行，
///   脱离表格块——使切片层表格块首行 = 真实表头而非标题孤行；
/// - 表头区：首个多样行（distinct ≥ 2）为一级表头；若该行含相邻重复值
///   （大类横向合并行）且次行也多样 → 两行多级表头，分隔行置于表头块之后；
/// - 无表头特征时首行作表头（维持旧行为）。
pub fn rows_to_markdown_table(rows: &[Vec<String>]) -> String {
    let rows: Vec<&Vec<String>> = rows
        .iter()
        .filter(|row| row.iter().any(|cell| !cell.trim().is_empty()))
        .collect();
    if rows.is_empty() {
        return String::new();
    }
    let width = rows.iter().map(|row| row.len()).max().unwrap_or(0);
    let distinct = |row: &[String]| -> usize {
        let mut seen: Vec<&str> = Vec::new();
        for cell in row {
            let t = cell.trim();
            if !t.is_empty() && !seen.contains(&t) {
                seen.push(t);
            }
        }
        seen.len()
    };
    let mut out = String::new();
    let mut index = 0;
    // 前导标题行拆出
    while index < rows.len() && width >= 2 && distinct(rows[index]) == 1 {
        let title = rows[index]
            .iter()
            .map(|cell| cell.trim())
            .find(|cell| !cell.is_empty())
            .unwrap_or("");
        out.push_str(&format!("**{title}**\n\n"));
        index += 1;
    }
    if index >= rows.len() {
        // 纯标题无表体
        while out.ends_with('\n') {
            out.pop();
        }
        return out;
    }
    // 多级表头：首行相邻重复（大类横向合并）且次行也是表头形态
    let first = rows[index].as_slice();
    let merged_major_row = distinct(first) >= 2
        && first.windows(2).any(|pair| {
            let (a, b) = (pair[0].trim(), pair[1].trim());
            !a.is_empty() && a == b
        });
    let header_rows = if merged_major_row
        && index + 1 < rows.len()
        && distinct(rows[index + 1]) >= 2
    {
        2
    } else {
        1
    };
    for header_row in &rows[index..index + header_rows] {
        out.push_str(&format!("| {} |\n", header_row.join(" | ")));
    }
    out.push_str(&format!(
        "| {} |\n",
        (0..width).map(|_| "---").collect::<Vec<_>>().join(" | ")
    ));
    for row in &rows[index + header_rows..] {
        out.push_str(&format!("| {} |\n", row.join(" | ")));
    }
    out
}

/// blocks → Markdown 文本：标题→#、表格→管道表、列表→- / 1.
/// 摄入管线把投影结果喂给 chunk_text（其标题切节只认 Markdown #）。
pub fn blocks_to_markdown(blocks: &[Block]) -> String {
    let mut lines: Vec<String> = Vec::new();
    for block in blocks {
        match block {
            Block::Heading { level, text } => {
                let hashes = "#".repeat((*level).clamp(1, 6) as usize);
                lines.push(format!("{hashes} {text}"));
                lines.push(String::new());
            }
            Block::Paragraph { text } => {
                lines.push(text.clone());
                lines.push(String::new());
            }
            Block::List { ordered, items } => {
                for (index, item) in items.iter().enumerate() {
                    // 层级缩进两空格：投影出的 Markdown 保留嵌套结构（前端 MdLite 按缩进还原层级）
                    let indent = "  ".repeat(item.depth as usize);
                    lines.push(if *ordered {
                        format!("{indent}{}. {text}", index + 1, text = item.text)
                    } else {
                        format!("{indent}- {text}", text = item.text)
                    });
                }
                lines.push(String::new());
            }
            Block::Table { rows } => {
                // 全格式共享投影（标题拆出 + 多级表头 + 分隔行，A-23）
                let table = rows_to_markdown_table(rows);
                if !table.is_empty() {
                    lines.push(table.trim_end().to_string());
                    lines.push(String::new());
                }
            }
        }
    }
    let mut out = lines.join("\n");
    while out.ends_with("\n\n") {
        out.pop();
    }
    out
}

/* ============ serde 形状与投影单测 ============ */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn block_wire_shape_tagged_camel() {
        let blocks = vec![
            Block::Heading { level: 2, text: "安装".into() },
            Block::Paragraph { text: "先解压。".into() },
            Block::List {
                ordered: true,
                items: vec![
                    ListItem { text: "一".into(), depth: 0 },
                    ListItem { text: "二".into(), depth: 1 },
                ],
            },
            Block::Table { rows: vec![vec!["列A".into()], vec!["1".into()]] },
        ];
        let value = serde_json::to_value(&blocks).unwrap();
        assert_eq!(
            value,
            serde_json::json!([
                { "type": "heading", "level": 2, "text": "安装" },
                { "type": "paragraph", "text": "先解压。" },
                { "type": "list", "ordered": true, "items": [
                    { "text": "一", "depth": 0 },
                    { "text": "二", "depth": 1 },
                ] },
                { "type": "table", "rows": [["列A"], ["1"]] },
            ])
        );
    }

    #[test]
    fn doc_content_skips_empty_sections() {
        let doc = DocContent {
            kind: "docx",
            blocks: vec![Block::Paragraph { text: "hi".into() }],
            sheets: Vec::new(),
            slides: Vec::new(),
            data_url: None,
            meta: DocMeta { pages: None, truncated: false },
        };
        let value = serde_json::to_value(&doc).unwrap();
        assert_eq!(value["kind"], "docx");
        assert!(value["blocks"].is_array());
        assert!(value.get("sheets").is_none());
        assert!(value.get("dataUrl").is_none());
        assert!(value["meta"]["pages"].is_null());
    }

    #[test]
    fn text_as_pdf_content_keeps_markdown_headings() {
        let doc = text_as_pdf_content("## 第 1 页\n\n正文一\n\n### 1.1 小节\n\n正文二");
        assert_eq!(
            doc.blocks,
            vec![
                Block::Heading { level: 2, text: "第 1 页".to_string() },
                Block::Paragraph { text: "正文一".to_string() },
                Block::Heading { level: 3, text: "1.1 小节".to_string() },
                Block::Paragraph { text: "正文二".to_string() },
            ]
        );
        assert_eq!(doc.kind, "pdf");
    }

    /// A-23：共享表格投影——标题行拆出、多级表头识别、普通表维持首行表头
    #[test]
    fn rows_to_markdown_table_title_and_multi_header() {
        let rows = vec![
            vec!["订单跟踪表".to_string(); 3],
            vec!["基本信息".to_string(), "基本信息".to_string(), "测试信息".to_string()],
            vec!["序号".to_string(), "客户".to_string(), "时间".to_string()],
            vec!["1".to_string(), "HB".to_string(), "2024".to_string()],
        ];
        let md = rows_to_markdown_table(&rows);
        assert!(md.starts_with("**订单跟踪表**\n\n"), "{md}");
        assert!(
            md.contains("| 基本信息 | 基本信息 | 测试信息 |\n| 序号 | 客户 | 时间 |\n| --- | --- | --- |"),
            "两级表头 + 分隔行应连续，实际：{md}"
        );
        assert!(md.contains("| 1 | HB | 2024 |"), "{md}");
        assert!(!md.contains("| 订单跟踪表 |"), "标题行不得留在表内：{md}");
    }

    #[test]
    fn rows_to_markdown_table_plain_header() {
        let rows = vec![
            vec!["名称".to_string(), "数量".to_string()],
            vec!["物料A".to_string(), "3".to_string()],
        ];
        let md = rows_to_markdown_table(&rows);
        assert_eq!(md, "| 名称 | 数量 |\n| --- | --- |\n| 物料A | 3 |\n");
    }

    #[test]
    fn blocks_to_markdown_round_shape() {
        let md = blocks_to_markdown(&[
            Block::Heading { level: 1, text: "标题".into() },
            Block::List {
                ordered: false,
                items: vec![
                    ListItem { text: "甲".into(), depth: 0 },
                    ListItem { text: "子项".into(), depth: 1 },
                    ListItem { text: "乙".into(), depth: 0 },
                ],
            },
            Block::Table { rows: vec![vec!["A".into(), "B".into()], vec!["1".into(), "2".into()]] },
        ]);
        assert!(md.starts_with("# 标题"));
        assert!(md.contains("- 甲"));
        // 层级缩进两个空格（MdLite 按缩进还原嵌套）
        assert!(md.contains("  - 子项"));
        assert!(md.contains("| A | B |"));
        assert!(md.contains("| --- | --- |"));
        assert!(md.contains("| 1 | 2 |"));
    }

    #[test]
    fn detect_format_matrix() {
        assert_eq!(detect_format("手册.docx"), DocFormat::Docx);
        assert_eq!(detect_format("表.xlsx"), DocFormat::Xlsx);
        assert_eq!(detect_format("旧表.xls"), DocFormat::Xlsx);
        assert_eq!(detect_format("稿.pptx"), DocFormat::Pptx);
        assert_eq!(detect_format("旧稿.ppt"), DocFormat::LegacyOffice);
        assert_eq!(detect_format("旧稿.doc"), DocFormat::LegacyOffice);
        assert_eq!(detect_format("a.PDF"), DocFormat::Pdf);
        assert_eq!(detect_format("photo.JPG"), DocFormat::Image);
        assert_eq!(detect_format("archive.zip"), DocFormat::Other);
    }
}
