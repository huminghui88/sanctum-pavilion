//! PDF 分页与书签目录（A-08）。
//!
//! - 正文仍由 `pdf-extract` 提取（与预览 / 扫描件视觉转写共用同一 panic 防护）；
//!   pdf-extract 没有逐页 API，按换页符 `\u{c}` 分页，尾部空页剔除。
//! - 书签用 lopdf 读 `/Outlines`：手写有界遍历（深度 ≤ 8、≤ 200 条、环检测），
//!   支持直接页引用、`/A /D` 动作与命名目标（`/Dests`、`/Names /Dests`）；
//!   任何异常 / 加密 PDF 静默返回空目录，不影响正文。
//! - 多页正文每页注入 `## {章节标签} · 第 N 页`，标签取当前页首个书签路径
//!   （无新书签沿用上一节），截到 20 字——让 `chunk_text` 的 40 字标题上限内
//!   同时保留章节线索与页码，且页码位于标题尾段不被 `clamp_title_tail` 裁掉。

use std::collections::{HashMap, HashSet};
use std::path::Path;

use lopdf::{decode_text_string, Dictionary, Document, Object, ObjectId};

use super::{Block, MAX_BLOCKS};
use crate::error::AppResult;

/// 书签遍历上限
const OUTLINE_MAX_DEPTH: usize = 8;
const OUTLINE_MAX_ENTRIES: usize = 200;
const OUTLINE_MAX_NAMED: usize = 500;
/// 章节标签上限（字符）：保证「标签 · 第 N 页」在 40 字标题预算内
const OUTLINE_LABEL_MAX_CHARS: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PdfPage {
    /// 1 起
    pub number: usize,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PdfOutlineEntry {
    pub page: usize,
    /// 0 起（顶层）
    pub level: usize,
    pub title: String,
    /// 父链路径（`" · "` 连接）
    pub path: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PdfDocument {
    pub pages: Vec<PdfPage>,
    pub outline: Vec<PdfOutlineEntry>,
}

impl PdfDocument {
    /// 摄入正文：多页时每页注入「章节标签 · 第 N 页」标题；单页不插页号，
    /// 保留正文提炼标题的原有行为。每页正文末尾追加页组位置 token
    /// （`p{n}`，图片处理阶段 1）——预览块流（to_blocks）不带 token，
    /// 只有摄入投影带，供替换阶段挂载该页的图片块组。
    pub fn compose_markdown(&self) -> String {
        let mut out = String::new();
        for page in &self.pages {
            if let Some(heading) = self.heading_for(page) {
                out.push_str("## ");
                out.push_str(&heading);
                out.push_str("\n\n");
            }
            let text = page.text.trim();
            if !text.is_empty() {
                out.push_str(text);
                out.push_str("\n\n");
            }
            out.push_str(&super::media::build_image_token(&format!("p{}", page.number)));
            out.push_str("\n\n");
        }
        while out.ends_with('\n') {
            out.pop();
        }
        out
    }

    /// 预览块流：与 `compose_markdown` 同结构（页 / 章节标题 + 段落）。
    /// 返回 `(blocks, truncated)`，`MAX_BLOCKS` 与 doc 核心其他格式同口径。
    pub fn to_blocks(&self) -> (Vec<Block>, bool) {
        let mut blocks: Vec<Block> = Vec::new();
        let mut truncated = false;
        for page in &self.pages {
            if blocks.len() >= MAX_BLOCKS {
                truncated = true;
                break;
            }
            if let Some(heading) = self.heading_for(page) {
                blocks.push(Block::Heading { level: 2, text: heading });
            }
            for paragraph in page.text.split("\n\n") {
                let trimmed = paragraph.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if blocks.len() >= MAX_BLOCKS {
                    truncated = true;
                    break;
                }
                blocks.push(Block::Paragraph { text: trimmed.to_string() });
            }
            if truncated {
                break;
            }
        }
        (blocks, truncated)
    }

    fn heading_for(&self, page: &PdfPage) -> Option<String> {
        let label = self.active_label(page.number);
        if self.pages.len() > 1 {
            Some(match label {
                Some(label) => format!("{label} · 第 {} 页", page.number),
                None => format!("第 {} 页", page.number),
            })
        } else {
            // 单页 PDF 不写「第 1 页」，否则所有分段标题都变成页号
            label
        }
    }

    /// 当前页的章节标签：本页首个书签优先，页内无新书签沿用上一节。
    fn active_label(&self, page: usize) -> Option<String> {
        let entry = self
            .outline
            .iter()
            .find(|entry| entry.page == page)
            .or_else(|| {
                self.outline
                    .iter()
                    .filter(|entry| entry.page < page)
                    .max_by_key(|entry| entry.page)
            })?;
        let raw = if entry.path.chars().count() <= OUTLINE_LABEL_MAX_CHARS {
            entry.path.as_str()
        } else {
            entry.title.as_str()
        };
        let label = truncate_chars(raw, OUTLINE_LABEL_MAX_CHARS);
        if label.is_empty() {
            None
        } else {
            Some(label)
        }
    }
}

/// 提取 PDF 正文分页 + 书签目录；正文提取失败照常返回错误，书签失败降级为空。
pub fn extract_pdf_document_guarded(path: &Path) -> AppResult<PdfDocument> {
    let text = super::extract_pdf_text_guarded(path)?;
    let pages = split_pages(&text);
    let outline = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| read_outline(path))) {
        Ok(Ok(entries)) => entries,
        // 加密 / 损坏 / 非常规 Outlines 结构：不影响正文
        _ => Vec::new(),
    };
    Ok(PdfDocument { pages, outline })
}

/// 按换页符分页：去掉尾部因分隔符产生的空页；空文本仍保留第 1 页。
pub fn split_pages(text: &str) -> Vec<PdfPage> {
    let normalized = text
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let mut parts: Vec<&str> = normalized.split('\u{c}').collect();
    while parts.len() > 1 && parts.last().is_some_and(|part| part.trim().is_empty()) {
        parts.pop();
    }
    if parts.is_empty() {
        parts.push("");
    }
    parts
        .into_iter()
        .enumerate()
        .map(|(index, raw)| PdfPage {
            number: index + 1,
            text: raw.trim_matches('\u{c}').trim().to_string(),
        })
        .collect()
}

fn truncate_chars(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/* ============ 书签目录 ============ */

fn read_outline(path: &Path) -> Result<Vec<PdfOutlineEntry>, String> {
    let doc = Document::load(path).map_err(|error| error.to_string())?;
    let catalog = doc.catalog().map_err(|error| error.to_string())?;
    let pages = doc.get_pages();
    let page_by_id: HashMap<ObjectId, usize> =
        pages.into_iter().map(|(number, id)| (id, number as usize)).collect();

    let mut named: HashMap<Vec<u8>, Object> = HashMap::new();
    collect_named_destinations(&doc, catalog, &mut named);

    let Some(outlines) = catalog.get_deref(b"Outlines", &doc).ok() else {
        return Ok(Vec::new());
    };
    let Some(outlines) = outlines.as_dict().ok() else {
        return Ok(Vec::new());
    };
    let Some(first) = outlines.get(b"First").ok() else {
        return Ok(Vec::new());
    };

    let mut entries = Vec::new();
    let mut stack: Vec<(usize, String)> = Vec::new();
    let mut visited: HashSet<ObjectId> = HashSet::new();
    walk_outline_siblings(
        &doc,
        first,
        0,
        &page_by_id,
        &named,
        &mut stack,
        &mut entries,
        &mut visited,
    );
    Ok(entries)
}

/// 同一层书签的 `/Next` 链表；每个条目先递归 `/First` 子级，再走 `/Next`。
fn walk_outline_siblings(
    doc: &Document,
    first: &Object,
    level: usize,
    page_by_id: &HashMap<ObjectId, usize>,
    named: &HashMap<Vec<u8>, Object>,
    stack: &mut Vec<(usize, String)>,
    entries: &mut Vec<PdfOutlineEntry>,
    visited: &mut HashSet<ObjectId>,
) {
    if level > OUTLINE_MAX_DEPTH || entries.len() >= OUTLINE_MAX_ENTRIES {
        return;
    }
    let mut current = first.clone();
    let mut guard = 0usize;
    loop {
        guard += 1;
        if guard > OUTLINE_MAX_ENTRIES {
            break;
        }
        let Ok((object_id, object)) = doc.dereference(&current) else {
            break;
        };
        if let Some(object_id) = object_id {
            if !visited.insert(object_id) {
                break;
            }
        }
        let Ok(dict) = object.as_dict() else {
            break;
        };

        if let Some((page, title)) = outline_entry(doc, dict, page_by_id, named) {
            while stack.last().is_some_and(|(item_level, _)| *item_level >= level) {
                stack.pop();
            }
            stack.push((level, title.clone()));
            let path = stack
                .iter()
                .map(|(_, title)| title.as_str())
                .collect::<Vec<_>>()
                .join(" · ");
            entries.push(PdfOutlineEntry { page, level, title, path });
            if entries.len() >= OUTLINE_MAX_ENTRIES {
                return;
            }
        }

        if let Ok(child) = dict.get(b"First") {
            walk_outline_siblings(
                doc,
                child,
                level + 1,
                page_by_id,
                named,
                stack,
                entries,
                visited,
            );
            if entries.len() >= OUTLINE_MAX_ENTRIES {
                return;
            }
        }

        let Ok(next) = dict.get(b"Next") else {
            break;
        };
        current = next.clone();
    }
}

fn outline_entry(
    doc: &Document,
    dict: &Dictionary,
    page_by_id: &HashMap<ObjectId, usize>,
    named: &HashMap<Vec<u8>, Object>,
) -> Option<(usize, String)> {
    let title_object = dict.get(b"Title").ok()?;
    let title = decode_text_string(title_object)
        .ok()
        .or_else(|| {
            title_object
                .as_str()
                .ok()
                .map(|bytes| String::from_utf8_lossy(bytes).to_string())
        })?;
    let title = clean_title(&title);
    if title.is_empty() {
        return None;
    }

    let destination = if let Ok(dest) = dict.get(b"Dest") {
        dest
    } else if let Ok(action) = dict.get_deref(b"A", doc) {
        action.as_dict().ok()?.get(b"D").ok()?
    } else {
        return None;
    };
    let page = resolve_destination_page(doc, destination, page_by_id, named, 0)?;
    Some((page, title))
}

fn resolve_destination_page(
    doc: &Document,
    destination: &Object,
    page_by_id: &HashMap<ObjectId, usize>,
    named: &HashMap<Vec<u8>, Object>,
    depth: usize,
) -> Option<usize> {
    if depth > 6 {
        return None;
    }
    // 目标可以是页对象引用（最常见）、远端页号、命名目标或带 /D 的字典
    if let Object::Reference(id) = destination {
        if let Some(page) = page_by_id.get(id) {
            return Some(*page);
        }
    }
    let (_, object) = doc.dereference(destination).ok()?;
    match object {
        Object::Array(items) => {
            let first = items.first()?;
            resolve_destination_page(doc, first, page_by_id, named, depth + 1)
        }
        Object::Integer(number) if *number >= 0 => Some((*number as usize).max(1)),
        Object::String(key, _) | Object::Name(key) => {
            let target = named.get(key)?;
            resolve_destination_page(doc, target, page_by_id, named, depth + 1)
        }
        Object::Dictionary(dict) => {
            let target = dict.get(b"D").ok()?;
            resolve_destination_page(doc, target, page_by_id, named, depth + 1)
        }
        _ => None,
    }
}

fn collect_named_destinations(
    doc: &Document,
    catalog: &Dictionary,
    named: &mut HashMap<Vec<u8>, Object>,
) {
    let mut count = 0usize;
    if let Ok(dests) = catalog.get_deref(b"Dests", doc) {
        if let Ok(dict) = dests.as_dict() {
            for (key, value) in dict.iter() {
                if count >= OUTLINE_MAX_NAMED {
                    break;
                }
                named.insert(key.clone(), value.clone());
                count += 1;
            }
        }
    }
    if let Ok(names) = catalog.get_deref(b"Names", doc) {
        if let Ok(names) = names.as_dict() {
            if let Ok(dests) = names.get_deref(b"Dests", doc) {
                let mut visited = HashSet::new();
                collect_name_tree(doc, dests, named, &mut count, &mut visited, 0);
            }
        }
    }
}

fn collect_name_tree(
    doc: &Document,
    node: &Object,
    named: &mut HashMap<Vec<u8>, Object>,
    count: &mut usize,
    visited: &mut HashSet<ObjectId>,
    depth: usize,
) {
    if depth > OUTLINE_MAX_DEPTH || *count >= OUTLINE_MAX_NAMED {
        return;
    }
    let Ok((object_id, object)) = doc.dereference(node) else {
        return;
    };
    if let Some(object_id) = object_id {
        if !visited.insert(object_id) {
            return;
        }
    }
    let Ok(dict) = object.as_dict() else {
        return;
    };

    if let Ok(names) = dict.get(b"Names") {
        if let Ok(array) = names.as_array() {
            for pair in array.chunks(2) {
                if pair.len() < 2 || *count >= OUTLINE_MAX_NAMED {
                    break;
                }
                let key = pair[0]
                    .as_str()
                    .ok()
                    .map(|bytes| bytes.to_vec())
                    .or_else(|| pair[0].as_name().ok().map(|name| name.to_vec()));
                let Some(key) = key else {
                    continue;
                };
                named.insert(key, pair[1].clone());
                *count += 1;
            }
        }
    }
    if let Ok(kids) = dict.get(b"Kids") {
        if let Ok(array) = kids.as_array() {
            for kid in array {
                collect_name_tree(doc, kid, named, count, visited, depth + 1);
            }
        }
    }
}

/// 书签标题归一：控制字符转空格、压连续空白、去首尾。
fn clean_title(raw: &str) -> String {
    raw.chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::{Dictionary as Dict, Object, StringFormat};

    fn page(number: usize, text: &str) -> PdfPage {
        PdfPage { number, text: text.to_string() }
    }

    fn entry(page: usize, level: usize, title: &str, path: &str) -> PdfOutlineEntry {
        PdfOutlineEntry {
            page,
            level,
            title: title.to_string(),
            path: path.to_string(),
        }
    }

    #[test]
    fn split_pages_drops_trailing_empty_page() {
        let pages = split_pages("第一页\u{c}第二页\u{c}");
        assert_eq!(pages.len(), 2);
        assert_eq!(pages[0].number, 1);
        assert_eq!(pages[0].text, "第一页");
        assert_eq!(pages[1].number, 2);
        assert_eq!(pages[1].text, "第二页");
        assert_eq!(split_pages("").len(), 1);
    }

    #[test]
    fn compose_markdown_keeps_chapter_and_page_at_tail() {
        let doc = PdfDocument {
            pages: vec![page(1, "a"), page(2, "b"), page(3, "c")],
            outline: vec![
                entry(1, 0, "第一章 概述", "第一章 概述"),
                entry(3, 0, "第二章 方法", "第二章 方法"),
            ],
        };
        let markdown = doc.compose_markdown();
        assert!(markdown.contains("## 第一章 概述 · 第 1 页"));
        assert!(markdown.contains("## 第一章 概述 · 第 2 页"), "页内无新书签应沿用上一节");
        assert!(markdown.contains("## 第二章 方法 · 第 3 页"));
        // 每页正文末尾带页组 token（图片处理阶段 1），页序正确
        assert!(markdown.contains("a\n\n\u{1}IMG:p1\u{1}"), "{markdown}");
        assert!(markdown.contains("c\n\n\u{1}IMG:p3\u{1}"), "{markdown}");
    }

    #[test]
    fn single_page_pdf_has_no_page_number_heading() {
        let doc = PdfDocument {
            pages: vec![page(1, "正文")],
            outline: vec![entry(1, 0, "第一章", "第一章")],
        };
        let markdown = doc.compose_markdown();
        assert_eq!(markdown, "## 第一章\n\n正文\n\n\u{1}IMG:p1\u{1}");
    }

    #[test]
    fn long_outline_label_is_truncated_to_keep_page_number() {
        let long_title = "这是一个非常非常长的章节标题用于验证截断逻辑";
        let doc = PdfDocument {
            pages: vec![page(1, "a"), page(2, "b")],
            outline: vec![entry(2, 0, long_title, long_title)],
        };
        let markdown = doc.compose_markdown();
        let heading = markdown.lines().find(|line| line.contains("第 2 页")).unwrap();
        assert!(heading.starts_with("## "));
        assert!(heading.contains("… · 第 2 页"), "实际标题：{heading}");
        assert!(heading.chars().count() <= 2 + 20 + 3 + 6);
    }

    #[test]
    fn to_blocks_projects_page_and_chapter_headings() {
        let doc = PdfDocument {
            pages: vec![page(1, "第一段\n\n第二段"), page(2, "第三段")],
            outline: vec![entry(1, 0, "第一章", "第一章")],
        };
        let (blocks, truncated) = doc.to_blocks();
        assert!(!truncated);
        assert_eq!(
            blocks[0],
            Block::Heading { level: 2, text: "第一章 · 第 1 页".to_string() }
        );
        assert_eq!(blocks[1], Block::Paragraph { text: "第一段".to_string() });
        assert_eq!(blocks[2], Block::Paragraph { text: "第二段".to_string() });
        assert_eq!(
            blocks[3],
            Block::Heading { level: 2, text: "第一章 · 第 2 页".to_string() }
        );
    }

    /// 程序化构造带嵌套书签的两页 PDF，验证直接页引用解析。
    #[test]
    fn outline_parser_reads_nested_direct_destinations() {
        let path = temp_pdf_path("nested");
        let mut doc = Document::new();
        let page1 = doc.add_object(Object::Dictionary(Dict::from_iter([(
            "Type",
            Object::Name(b"Page".to_vec()),
        )])));
        let page2 = doc.add_object(Object::Dictionary(Dict::from_iter([(
            "Type",
            Object::Name(b"Page".to_vec()),
        )])));
        let pages = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Pages".to_vec())),
            (
                "Kids",
                Object::Array(vec![Object::Reference(page1), Object::Reference(page2)]),
            ),
            ("Count", Object::Integer(2)),
        ])));
        let child = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Title", lopdf::text_string("1.1 背景")),
            (
                "Dest",
                Object::Array(vec![Object::Reference(page1), Object::Name(b"Fit".to_vec())]),
            ),
        ])));
        let item2 = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Title", lopdf::text_string("第二章 方法")),
            (
                "Dest",
                Object::Array(vec![Object::Reference(page2), Object::Name(b"Fit".to_vec())]),
            ),
        ])));
        let item1 = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Title", lopdf::text_string("第一章 概述")),
            (
                "Dest",
                Object::Array(vec![Object::Reference(page1), Object::Name(b"Fit".to_vec())]),
            ),
            ("First", Object::Reference(child)),
            ("Next", Object::Reference(item2)),
            ("Count", Object::Integer(1)),
        ])));
        let outlines = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Outlines".to_vec())),
            ("First", Object::Reference(item1)),
            ("Count", Object::Integer(3)),
        ])));
        let catalog = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Catalog".to_vec())),
            ("Pages", Object::Reference(pages)),
            ("Outlines", Object::Reference(outlines)),
        ])));
        doc.trailer.set("Root", Object::Reference(catalog));
        doc.save(&path).expect("保存 PDF 夹具");

        let entries = read_outline(&path).expect("读取书签");
        let _ = std::fs::remove_file(&path);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].title, "第一章 概述");
        assert_eq!(entries[0].page, 1);
        assert_eq!(entries[0].level, 0);
        assert_eq!(entries[1].title, "1.1 背景");
        assert_eq!(entries[1].page, 1);
        assert_eq!(entries[1].level, 1);
        assert_eq!(entries[1].path, "第一章 概述 · 1.1 背景");
        assert_eq!(entries[2].title, "第二章 方法");
        assert_eq!(entries[2].page, 2);
    }

    /// 命名目标：Outlines 的 Dest 是字符串，经 /Names /Dests 名称树解析。
    #[test]
    fn outline_parser_resolves_named_destinations() {
        let path = temp_pdf_path("named");
        let mut doc = Document::new();
        let page1 = doc.add_object(Object::Dictionary(Dict::from_iter([(
            "Type",
            Object::Name(b"Page".to_vec()),
        )])));
        let pages = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Pages".to_vec())),
            ("Kids", Object::Array(vec![Object::Reference(page1)])),
            ("Count", Object::Integer(1)),
        ])));
        let item = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Title", lopdf::text_string("命名章节")),
            (
                "Dest",
                Object::String(b"chap1".to_vec(), StringFormat::Literal),
            ),
        ])));
        let outlines = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Outlines".to_vec())),
            ("First", Object::Reference(item)),
            ("Count", Object::Integer(1)),
        ])));
        let name_tree = doc.add_object(Object::Dictionary(Dict::from_iter([(
            "Names",
            Object::Array(vec![
                Object::String(b"chap1".to_vec(), StringFormat::Literal),
                Object::Array(vec![
                    Object::Reference(page1),
                    Object::Name(b"Fit".to_vec()),
                ]),
            ]),
        )])));
        let names = doc.add_object(Object::Dictionary(Dict::from_iter([(
            "Dests",
            Object::Reference(name_tree),
        )])));
        let catalog = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Catalog".to_vec())),
            ("Pages", Object::Reference(pages)),
            ("Outlines", Object::Reference(outlines)),
            ("Names", Object::Reference(names)),
        ])));
        doc.trailer.set("Root", Object::Reference(catalog));
        doc.save(&path).expect("保存 PDF 夹具");

        let entries = read_outline(&path).expect("读取书签");
        let _ = std::fs::remove_file(&path);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].title, "命名章节");
        assert_eq!(entries[0].page, 1);
    }

    fn temp_pdf_path(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "sanctum-pdf-outline-{tag}-{}-{}.pdf",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }
}
