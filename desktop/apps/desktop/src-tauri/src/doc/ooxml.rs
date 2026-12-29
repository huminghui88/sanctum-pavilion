//! OOXML（Office Open XML）事件流解析：docx / pptx。
//!
//! 与旧 ingest::docx_to_text 的「正则剥标签」不同，这里用 quick-xml 事件流保留
//! 结构信号：标题样式（HeadingN → Heading 块）、列表（numPr → List 块，相邻合并）、
//! 表格（tbl/tr/tc → Table 块）。同一解析结果既供预览（DocContent），
//! 也经 `blocks_to_markdown` 投影供摄入切片（chunk_text 按 # 切节恢复章节标题）。

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use regex::Regex;
use std::sync::OnceLock;

use super::{Block, DocContent, DocMeta, ListItem, Slide, MAX_BLOCKS, MAX_SLIDES};
use crate::error::{AppError, AppResult};

/* ============ docx ============ */

/// styles.xml 里单个段落样式的原始信号
struct StyleRaw {
    name: Option<String>,
    based_on: Option<String>,
    outline: Option<u8>,
}

/// 解析 word/styles.xml → 段落样式 styleId 到标题层级（1..=6）的映射。
/// Word 正文的 `w:pStyle w:val` 在中文版 / 模板化文档里常是数字 id
/// （如 `2` = `heading 2`、`a3` = `Title`），只认字面 `HeadingN` 会把
/// 整篇章节标题降级成普通段落（chunk_text 切不了节）
pub(crate) fn parse_heading_styles(xml: &str) -> HashMap<String, u8> {
    let mut raws: HashMap<String, StyleRaw> = HashMap::new();
    let mut reader = Reader::from_str(xml);
    reader.config_mut().check_end_names = false;
    let mut current_id: Option<String> = None;
    loop {
        let event = match reader.read_event() {
            Ok(event) => event,
            Err(_) => Event::Eof,
        };
        match event {
            Event::Start(e) => match e.local_name().as_ref() {
                b"style" => {
                    let kind = attr_local(&e, b"type").unwrap_or_else(|| "paragraph".to_string());
                    current_id = if kind == "paragraph" {
                        attr_local(&e, b"styleId")
                    } else {
                        None
                    };
                    if let Some(id) = &current_id {
                        raws.entry(id.clone()).or_insert(StyleRaw {
                            name: None,
                            based_on: None,
                            outline: None,
                        });
                    }
                }
                b"name" => record_style_field(&mut raws, current_id.as_deref(), |raw, val| {
                    raw.name = Some(val);
                }, attr_val(&e)),
                b"basedOn" => record_style_field(&mut raws, current_id.as_deref(), |raw, val| {
                    raw.based_on = Some(val);
                }, attr_val(&e)),
                b"outlineLvl" => record_style_field(&mut raws, current_id.as_deref(), |raw, val| {
                    raw.outline = val.parse::<u8>().ok();
                }, attr_val(&e)),
                _ => {}
            },
            Event::Empty(e) => match e.local_name().as_ref() {
                b"name" => record_style_field(&mut raws, current_id.as_deref(), |raw, val| {
                    raw.name = Some(val);
                }, attr_val(&e)),
                b"basedOn" => record_style_field(&mut raws, current_id.as_deref(), |raw, val| {
                    raw.based_on = Some(val);
                }, attr_val(&e)),
                b"outlineLvl" => record_style_field(&mut raws, current_id.as_deref(), |raw, val| {
                    raw.outline = val.parse::<u8>().ok();
                }, attr_val(&e)),
                _ => {}
            },
            Event::End(e) => {
                if e.local_name().as_ref() == b"style" {
                    current_id = None;
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }

    // 逐 styleId 解析层级：样式名（heading N / 标题 N / Title）优先，
    // 其次自身 outlineLvl（0..=5 → 1..=6），再沿 basedOn 链继承
    let mut resolved: HashMap<String, Option<u8>> = HashMap::new();
    let mut ids: Vec<String> = raws.keys().cloned().collect();
    ids.sort();
    for id in ids {
        resolve_style_level(&id, &raws, &mut resolved, 0);
    }
    resolved
        .into_iter()
        .filter_map(|(id, level)| level.map(|l| (id, l)))
        .collect()
}

fn record_style_field(
    raws: &mut HashMap<String, StyleRaw>,
    current_id: Option<&str>,
    apply: impl FnOnce(&mut StyleRaw, String),
    value: Option<String>,
) {
    if let (Some(id), Some(val)) = (current_id, value) {
        if let Some(raw) = raws.get_mut(id) {
            apply(raw, val);
        }
    }
}

fn resolve_style_level(
    id: &str,
    raws: &HashMap<String, StyleRaw>,
    resolved: &mut HashMap<String, Option<u8>>,
    depth: usize,
) -> Option<u8> {
    if let Some(level) = resolved.get(id) {
        return *level;
    }
    if depth > 8 {
        return None;
    }
    let level = match raws.get(id) {
        None => None,
        Some(raw) => raw
            .name
            .as_deref()
            .and_then(|name| heading_level(Some(name)))
            .or(raw.outline.filter(|n| *n <= 5).map(|n| n + 1))
            .or_else(|| {
                raw.based_on
                    .as_deref()
                    .and_then(|base| resolve_style_level(base, raws, resolved, depth + 1))
            }),
    };
    resolved.insert(id.to_string(), level);
    level
}

/// docx → 块流（读 word/document.xml）
pub fn parse_docx(path: &Path) -> AppResult<DocContent> {
    let xml = read_zip_entry(path, "word/document.xml")
        .map_err(|error| AppError::msg(format!("docx 读取正文失败（word/document.xml）：{error}")))?;
    // 样式表（可选）：正文标题样式 id 可能是数字（`2` = heading 2），
    // 必须查 styles.xml 才知道层级；缺失 styles.xml 时退回字面名匹配
    let heading_styles = read_zip_entry(path, "word/styles.xml")
        .map(|styles| parse_heading_styles(&styles))
        .unwrap_or_default();

    let mut blocks: Vec<Block> = Vec::new();
    let mut truncated = false;

    // 段落态
    let mut para_text = String::new();
    let mut para_style: Option<String> = None;
    let mut para_numpr = false;
    // 段落级大纲级别（w:pPr/w:outlineLvl，0..=5 即标题 1..=6）
    let mut para_outline: Option<u8> = None;
    // 列表嵌套层级（numPr/ilvl，Word 大纲级别 0-8）
    let mut para_ilvl: u8 = 0;
    let mut in_paragraph = false;
    let mut in_text_run = false;
    // 表格态（不支持嵌套表：嵌套内容并入单元格文本）
    let mut in_table = false;
    let mut table_rows: Vec<Vec<String>> = Vec::new();
    let mut table_row: Vec<String> = Vec::new();
    let mut in_cell = false;
    let mut cell_text = String::new();
    // 合并单元格（A-23）：gridSpan 横向占列数、vMerge continue 纵向延续格、
    // 上一行值矩阵（continue 填值来源）
    let mut cell_grid_span = 1usize;
    let mut cell_vmerge_continue = false;
    let mut last_table_row: Vec<String> = Vec::new();
    // 内嵌图片（图片处理阶段 1）：w:drawing 的 a:blip r:embed / w:pict 的
    // v:imagedata r:id → 当前段落追加位置 token（表格单元格内同样处理，
    // 替换阶段降级为「［图］」并把图片块移到表后）；AdjacentContent 的
    // Choice/Fallback 引用同一 rId，相邻同键去重避免同一张图两个 token
    let mut drawing_depth = 0usize;
    let mut pict_depth = 0usize;
    let mut para_last_image_key = String::new();

    let mut reader = Reader::from_str(&xml);
    reader.config_mut().check_end_names = false;
    loop {
        match reader.read_event().map_err(|e| AppError::msg(format!("docx XML 解析失败：{e}")))? {
            Event::Start(e) => match e.local_name().as_ref() {
                b"p" => {
                    in_paragraph = true;
                    para_text.clear();
                    para_style = None;
                    para_numpr = false;
                    para_ilvl = 0;
                    para_outline = None;
                    para_last_image_key.clear();
                }
                b"drawing" => drawing_depth += 1,
                b"pict" => pict_depth += 1,
                b"pStyle" => para_style = attr_val(&e),
                b"numPr" => para_numpr = true,
                // 段落级大纲级别（Empty 标签形态 <w:outlineLvl w:val="0"/>）
                b"outlineLvl" if in_paragraph => {
                    para_outline = attr_val(&e).and_then(|v| v.parse::<u8>().ok());
                }
                // ilvl 是 numPr 的子元素（Empty 标签形态 <w:ilvl w:val="1"/>）
                b"ilvl" if in_paragraph && para_numpr => {
                    para_ilvl = attr_val(&e)
                        .and_then(|v| v.parse::<u8>().ok())
                        .unwrap_or(0)
                        .min(8);
                }
                b"tab" => {
                    if in_paragraph {
                        para_text.push(' ');
                    }
                }
                b"br" => {
                    if in_paragraph {
                        para_text.push('\n');
                    }
                }
                b"t" => in_text_run = true,
                b"tbl" => {
                    if !in_table {
                        in_table = true;
                        table_rows.clear();
                    }
                }
                b"tr" => table_row.clear(),
                b"tc" => {
                    in_cell = true;
                    cell_text.clear();
                    cell_grid_span = 1;
                    cell_vmerge_continue = false;
                }
                // 横向合并占列数（<w:tcPr><w:gridSpan w:val="2"/>）
                b"gridSpan" if in_cell => {
                    cell_grid_span = attr_val(&e)
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(1)
                        .max(1);
                }
                // 纵向合并延续格（vMerge 无 val 或 val≠restart = continue）
                b"vMerge" if in_cell => {
                    cell_vmerge_continue = attr_val(&e).map(|v| v != "restart").unwrap_or(true);
                }
                // 图片引用（Start 形态）：w:drawing 里的 a:blip（DrawingML）
                b"blip" if drawing_depth > 0 => {
                    if let Some(rel_id) = attr_local(&e, b"embed") {
                        if rel_id != para_last_image_key {
                            para_last_image_key = rel_id.clone();
                            para_text.push_str(&super::media::build_image_token(&rel_id));
                        }
                    }
                }
                // 图片引用（Start 形态）：w:pict 里的 v:imagedata（VML 兼容）
                b"imagedata" if pict_depth > 0 => {
                    if let Some(rel_id) = attr_local(&e, b"id") {
                        if rel_id != para_last_image_key {
                            para_last_image_key = rel_id.clone();
                            para_text.push_str(&super::media::build_image_token(&rel_id));
                        }
                    }
                }
                _ => {}
            },
            Event::Empty(e) => match e.local_name().as_ref() {
                b"pStyle" => para_style = attr_val(&e),
                b"numPr" => para_numpr = true,
                b"outlineLvl" if in_paragraph => {
                    para_outline = attr_val(&e).and_then(|v| v.parse::<u8>().ok());
                }
                b"ilvl" if in_paragraph && para_numpr => {
                    para_ilvl = attr_val(&e)
                        .and_then(|v| v.parse::<u8>().ok())
                        .unwrap_or(0)
                        .min(8);
                }
                b"tab" if in_paragraph => para_text.push(' '),
                b"br" if in_paragraph => para_text.push('\n'),
                b"gridSpan" if in_cell => {
                    cell_grid_span = attr_val(&e)
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(1)
                        .max(1);
                }
                b"vMerge" if in_cell => {
                    cell_vmerge_continue = attr_val(&e).map(|v| v != "restart").unwrap_or(true);
                }
                // 图片引用（Empty 形态 <a:blip r:embed="rIdN"/>，最常见的自闭合形态）
                b"blip" if drawing_depth > 0 => {
                    if let Some(rel_id) = attr_local(&e, b"embed") {
                        if rel_id != para_last_image_key {
                            para_last_image_key = rel_id.clone();
                            para_text.push_str(&super::media::build_image_token(&rel_id));
                        }
                    }
                }
                // 图片引用（Empty 形态 <v:imagedata r:id="rIdN"/>）
                b"imagedata" if pict_depth > 0 => {
                    if let Some(rel_id) = attr_local(&e, b"id") {
                        if rel_id != para_last_image_key {
                            para_last_image_key = rel_id.clone();
                            para_text.push_str(&super::media::build_image_token(&rel_id));
                        }
                    }
                }
                _ => {}
            },
            Event::Text(e) => {
                if in_text_run {
                    if let Ok(raw) = e.decode() {
                        if let Ok(text) = quick_xml::escape::unescape(&raw) {
                            para_text.push_str(&text);
                        }
                    }
                }
            }
            Event::GeneralRef(e) => {
                // 实体引用是独立事件：解析为字符拼回当前 run
                if in_text_run {
                    if let Ok(raw) = e.decode() {
                        para_text.push_str(&resolve_entity_ref(&raw));
                    }
                }
            }
            Event::End(e) => match e.local_name().as_ref() {
                b"t" => in_text_run = false,
                b"drawing" => drawing_depth = drawing_depth.saturating_sub(1),
                b"pict" => pict_depth = pict_depth.saturating_sub(1),
                b"p" => {
                    in_paragraph = false;
                    let text = normalize_para_text(std::mem::take(&mut para_text));
                    let style = para_style.take();
                    let outline = para_outline.take();
                    let is_list = para_numpr;
                    let ilvl = para_ilvl;
                    para_numpr = false;
                    para_ilvl = 0;
                    if in_cell {
                        // 单元格内多段以换行连接（表格单元不单独成块）
                        if !text.is_empty() {
                            if !cell_text.is_empty() {
                                cell_text.push('\n');
                            }
                            cell_text.push_str(&text);
                        }
                    } else if text.is_empty() {
                        // 空段落是 Word 视觉留白，不占块
                    } else if is_list {
                        push_list_item(&mut blocks, text, ilvl, &mut truncated);
                    } else if let Some(level) = style
                        .as_deref()
                        .and_then(|s| heading_styles.get(s).copied().or_else(|| heading_level(Some(s))))
                        .or_else(|| outline.filter(|n| *n <= 5).map(|n| n + 1))
                    {
                        push_block(&mut blocks, Block::Heading { level, text }, &mut truncated);
                    } else {
                        push_block(&mut blocks, Block::Paragraph { text }, &mut truncated);
                    }
                    if truncated {
                        break;
                    }
                }
                b"tc" => {
                    in_cell = false;
                    // vMerge 延续格：取上一行同列值（分类列每行自包含，A-23）；
                    // gridSpan：值 + 补空列对齐网格（消除参差行）
                    let value = if cell_vmerge_continue {
                        let col = table_row.len();
                        last_table_row.get(col).cloned().unwrap_or_default()
                    } else {
                        std::mem::take(&mut cell_text)
                    };
                    table_row.push(value);
                    for _ in 1..cell_grid_span {
                        table_row.push(String::new());
                    }
                }
                b"tr" => {
                    if in_table {
                        last_table_row = table_row.clone();
                        table_rows.push(std::mem::take(&mut table_row));
                    }
                }
                b"tbl" if in_table => {
                    in_table = false;
                    let rows = std::mem::take(&mut table_rows);
                    if !rows.is_empty() {
                        push_block(&mut blocks, Block::Table { rows }, &mut truncated);
                        if truncated {
                            break;
                        }
                    }
                }
                _ => {}
            },
            Event::Eof => break,
            _ => {}
        }
    }

    Ok(DocContent {
        kind: "docx",
        blocks,
        sheets: Vec::new(),
        slides: Vec::new(),
        data_url: None,
        meta: DocMeta { pages: None, truncated },
    })
}

fn push_block(blocks: &mut Vec<Block>, block: Block, truncated: &mut bool) {
    if blocks.len() >= MAX_BLOCKS {
        *truncated = true;
        return;
    }
    blocks.push(block);
}

/// 连续 numPr 段落合并进同一个 List 块（docx 列表无显式容器标签，按相邻聚合；
/// 中间隔任何其它块类型即自然断开新列表）；条目携带 ilvl 折算的嵌套深度
fn push_list_item(blocks: &mut Vec<Block>, text: String, depth: u8, truncated: &mut bool) {
    if let Some(Block::List { items, .. }) = blocks.last_mut() {
        items.push(ListItem { text, depth });
        return;
    }
    push_block(
        blocks,
        Block::List { ordered: false, items: vec![ListItem { text, depth }] },
        truncated,
    );
}

/// Word 段落里 w:t 之间的软换行保留；行内多余空白压缩为单空格
fn normalize_para_text(raw: String) -> String {
    raw.split('\n')
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// 标题样式 → 层级：Heading1..6 / Title→1 / 标题1..6；其它样式（含中文本地化 styleId）降级段落
fn heading_level(style: Option<&str>) -> Option<u8> {
    let style = style?;
    if style.eq_ignore_ascii_case("title") {
        return Some(1);
    }
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:heading|标题)\s*([1-6])$").expect("静态正则")
    });
    re.captures(style).and_then(|cap| cap.get(1)?.as_str().parse::<u8>().ok())
}

/* ============ pptx ============ */

/// pptx → 逐页标题 + 文本段（读 ppt/slides/slideN.xml，按 N 排序）
pub fn parse_pptx(path: &Path) -> AppResult<DocContent> {
    let entries = list_zip_entries(path)?;
    let mut slide_files: Vec<(u32, String)> = Vec::new();
    for name in entries {
        if let Some(stem) = name
            .strip_prefix("ppt/slides/slide")
            .and_then(|rest| rest.strip_suffix(".xml"))
        {
            if let Ok(index) = stem.parse::<u32>() {
                slide_files.push((index, name));
            }
        }
    }
    slide_files.sort_by_key(|(index, _)| *index);
    let pages = slide_files.len();

    let mut slides: Vec<Slide> = Vec::new();
    for (index, entry) in slide_files.into_iter().take(MAX_SLIDES) {
        let xml = read_zip_entry(path, &entry)?;
        slides.push(parse_slide(&xml, index));
    }
    let truncated = pages > slides.len();

    Ok(DocContent {
        kind: "pptx",
        blocks: Vec::new(),
        sheets: Vec::new(),
        slides,
        data_url: None,
        meta: DocMeta { pages: Some(pages), truncated },
    })
}

/// 单页幻灯片：占位符 type=title/ctrTitle 的形状文本作标题，其余段落按出现序收集。
/// `p:pic` 里的 `a:blip r:embed` 记为位置 token（key 带 slide 序号防串页），
/// 全部图片 token 在页末合并为一个段落（替换阶段降级为该页的图片块组）。
fn parse_slide(xml: &str, slide_no: u32) -> Slide {
    let mut title = String::new();
    let mut paragraphs: Vec<String> = Vec::new();
    let mut shape_is_title = false;
    let mut in_shape_text = false;
    let mut para = String::new();
    let mut in_para = false;
    let mut in_run = false;
    // 幻灯片表格（A-23）：graphicFrame 里的 tbl/tr/tc 识别为管道表——
    // 此前表格文本经 txBody 散成普通段落，行列结构全丢
    let mut in_table = false;
    let mut in_tc = false;
    let mut table_rows: Vec<Vec<String>> = Vec::new();
    let mut table_row: Vec<String> = Vec::new();
    let mut last_table_row: Vec<String> = Vec::new();
    let mut cell_text = String::new();
    let mut cell_grid_span = 1usize;
    let mut cell_vmerge_continue = false;
    // 内嵌图片（图片处理阶段 1）：只处理 p:pic 内的 a:blip（母版 / 版式 /
    // 背景不读，天然排除）；母版背景形状填充不在 p:pic 内，不会误收
    let mut in_pic = 0usize;
    let mut slide_image_keys: Vec<String> = Vec::new();

    let mut reader = Reader::from_str(xml);
    reader.config_mut().check_end_names = false;
    loop {
        // 单页损坏不阻断整体：读事件失败即按已解析内容收场
        let event = match reader.read_event() {
            Ok(event) => event,
            Err(_) => Event::Eof,
        };
        match event {
            Event::Start(e) => match e.local_name().as_ref() {
                b"txBody" => in_shape_text = true,
                b"tbl" => {
                    in_table = true;
                    table_rows.clear();
                }
                b"tr" if in_table => table_row.clear(),
                b"tc" if in_table => {
                    in_tc = true;
                    cell_text.clear();
                    cell_grid_span = 1;
                    cell_vmerge_continue = false;
                }
                b"gridSpan" if in_tc => {
                    cell_grid_span = attr_val(&e)
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(1)
                        .max(1);
                }
                // pptx 语义：val="true"（或无 val）= 纵向延续格，val="false" = 起始格
                b"vMerge" if in_tc => {
                    cell_vmerge_continue = attr_val(&e).map(|v| v != "false").unwrap_or(true);
                }
                b"ph" => {
                    if let Some(kind) = attr_val(&e) {
                        if kind == "title" || kind == "ctrTitle" {
                            shape_is_title = true;
                        }
                    }
                }
                b"pic" => in_pic += 1,
                // p:pic 内的 a:blip r:embed（Start 形态）——本页图片引用
                b"blip" if in_pic > 0 => {
                    if let Some(rel_id) = attr_local(&e, b"embed") {
                        slide_image_keys.push(format!("s{slide_no}:{rel_id}"));
                    }
                }
                b"p" if in_shape_text => {
                    in_para = true;
                    para.clear();
                }
                b"t" if in_para => in_run = true,
                b"br" if in_para => para.push(' '),
                _ => {}
            },
            // pptx 的 gridSpan / vMerge 是自闭合标签（<a:gridSpan val="2"/>）
            Event::Empty(e) => match e.local_name().as_ref() {
                b"gridSpan" if in_tc => {
                    cell_grid_span = attr_val(&e)
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(1)
                        .max(1);
                }
                b"vMerge" if in_tc => {
                    cell_vmerge_continue = attr_val(&e).map(|v| v != "false").unwrap_or(true);
                }
                b"pic" => in_pic += 1,
                // p:pic 内的 a:blip r:embed（Empty 形态，最常见的自闭合写法）
                b"blip" if in_pic > 0 => {
                    if let Some(rel_id) = attr_local(&e, b"embed") {
                        slide_image_keys.push(format!("s{slide_no}:{rel_id}"));
                    }
                }
                _ => {}
            },
            Event::Text(e) => {
                if in_run {
                    if let Ok(raw) = e.decode() {
                        if let Ok(text) = quick_xml::escape::unescape(&raw) {
                            para.push_str(&text);
                        }
                    }
                }
            }
            Event::GeneralRef(e) => {
                if in_run {
                    if let Ok(raw) = e.decode() {
                        para.push_str(&resolve_entity_ref(&raw));
                    }
                }
            }
            Event::End(e) => match e.local_name().as_ref() {
                b"txBody" => {
                    in_shape_text = false;
                    shape_is_title = false;
                }
                b"pic" => in_pic = in_pic.saturating_sub(1),
                b"t" => in_run = false,
                b"p" if in_para => {
                    in_para = false;
                    let text = para.trim().to_string();
                    if !text.is_empty() {
                        if in_tc {
                            // 单元格内多段落：换行拼接，整表投影时再压平
                            if !cell_text.is_empty() {
                                cell_text.push(' ');
                            }
                            cell_text.push_str(&text);
                        } else if shape_is_title && title.is_empty() {
                            title = text;
                        } else {
                            paragraphs.push(text);
                        }
                    }
                }
                b"tc" if in_tc => {
                    in_tc = false;
                    // vMerge 延续格填上一行同列值；gridSpan 补空列对齐
                    let value = if cell_vmerge_continue {
                        let col = table_row.len();
                        last_table_row.get(col).cloned().unwrap_or_default()
                    } else {
                        std::mem::take(&mut cell_text)
                    };
                    table_row.push(value);
                    for _ in 1..cell_grid_span {
                        table_row.push(String::new());
                    }
                }
                b"tr" if in_table => {
                    last_table_row = table_row.clone();
                    table_rows.push(std::mem::take(&mut table_row));
                }
                b"tbl" if in_table => {
                    in_table = false;
                    let table = crate::doc::rows_to_markdown_table(&table_rows);
                    if !table.is_empty() {
                        paragraphs.push(table.trim_end().to_string());
                    }
                }
                _ => {}
            },
            Event::Eof => break,
            _ => {}
        }
    }

    // 无标题占位符时取首段兜底（很多模板标题就是第一个文本框）
    if title.is_empty() {
        if let Some(first) = paragraphs.first() {
            title = first.clone();
            paragraphs.remove(0);
        }
    }
    // 图片 token 段（页内、段落之后）：替换阶段展开为该页的图片块组
    if !slide_image_keys.is_empty() {
        let mut tokens = String::new();
        for key in &slide_image_keys {
            tokens.push_str(&super::media::build_image_token(key));
        }
        paragraphs.push(tokens);
    }
    Slide { title, paragraphs }
}

/* ============ zip 助手 ============ */

/// 读取 zip 内指定条目为 String
pub(crate) fn read_zip_entry(path: &Path, entry_name: &str) -> AppResult<String> {
    let file = std::fs::File::open(path)?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|error| AppError::msg(format!("文档解压失败：{error}")))?;
    let mut entry = archive
        .by_name(entry_name)
        .map_err(|error| AppError::msg(format!("文档缺少 {entry_name}：{error}")))?;
    let mut text = String::new();
    entry.read_to_string(&mut text)?;
    Ok(text)
}

/// 列出 zip 全部文件名（媒体抽取器 pptx slide 枚举共用）
pub(crate) fn list_zip_entries(path: &Path) -> AppResult<Vec<String>> {
    let file = std::fs::File::open(path)?;
    let archive =
        zip::ZipArchive::new(file).map_err(|error| AppError::msg(format!("文档解压失败：{error}")))?;
    // zip2：file_names 为 fallible 迭代器（条目名可能非法编码），解码失败跳过
    Ok(archive
        .file_names()
        .filter_map(Result::ok)
        .map(|name| name.into_owned())
        .collect())
}

/// 取元素的指定本地名属性（如 styleId / type），解码归一后返回
fn attr_local(e: &BytesStart, name: &[u8]) -> Option<String> {
    for attribute in e.attributes().flatten() {
        if attribute.key.local_name().as_ref() == name {
            return attribute
                .normalized_value(quick_xml::XmlVersion::default())
                .ok()
                .map(|v| v.into_owned());
        }
    }
    None
}

/// 取元素的 w:val（或任意 val）属性，解码归一后返回
fn attr_val(e: &BytesStart) -> Option<String> {
    attr_local(e, b"val")
}

/// 解析 GeneralRef 事件的内容（`&amp;` 给 "amp"，`&#38;` 给 "#38"）为文本
fn resolve_entity_ref(raw: &str) -> String {
    if let Some(num) = raw.strip_prefix('#') {
        let code = if let Some(hex) = num.strip_prefix('x').or(num.strip_prefix('X')) {
            u32::from_str_radix(hex, 16).ok()
        } else {
            num.parse::<u32>().ok()
        };
        return code.and_then(char::from_u32).map(|c| c.to_string()).unwrap_or_default();
    }
    match raw {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => "\u{a0}",
        _ => "",
    }
    .to_string()
}

/* ============ 单测：内存构造最小 docx / pptx fixture ============ */

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};
    use std::sync::atomic::{AtomicU32, Ordering};

    /// 在系统临时目录生成唯一 docx（zip）文件（进程号 + 计数避免同秒碰撞）
    fn write_fixture(name: &str, files: &[(&str, &str)]) -> std::path::PathBuf {
        static SEQ: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "sanctum-doc-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&dir).expect("临时目录");
        let path = dir.join(name);
        let cursor = Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let options =
            zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (entry, content) in files {
            writer.start_file(*entry, options).expect("写入 fixture 条目");
            writer.write_all(content.as_bytes()).expect("写入 fixture 内容");
        }
        let bytes = writer.finish().unwrap().into_inner();
        std::fs::write(&path, bytes).unwrap();
        path
    }

    fn docx_fixture() -> &'static str {
        r#"<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
 <w:body>
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>安装指南</w:t></w:r></w:p>
  <w:p><w:r><w:t>先阅读</w:t></w:r><w:r><w:t>本节。</w:t></w:r></w:p>
  <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>步骤一</w:t></w:r></w:p>
  <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>步骤一细节</w:t></w:r></w:p>
  <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>步骤二</w:t></w:r></w:p>
  <w:p><w:r><w:t>表格前段落</w:t></w:r></w:p>
  <w:tbl>
   <w:tr><w:tc><w:p><w:r><w:t>列A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>列B</w:t></w:r></w:p></w:tc></w:tr>
   <w:tr><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>2</w:t></w:r></w:p></w:tc></w:tr>
  </w:tbl>
  <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>常见问题 &amp; 解决</w:t></w:r></w:p>
 </w:body>
</w:document>"#
    }

    #[test]
    fn docx_blocks_preserve_structure() {
        let path = write_fixture("sample.docx", &[("word/document.xml", docx_fixture())]);
        let doc = parse_docx(&path).expect("fixture 解析成功");
        assert_eq!(doc.kind, "docx");
        let blocks = &doc.blocks;
        assert_eq!(blocks[0], Block::Heading { level: 1, text: "安装指南".into() });
        assert_eq!(blocks[1], Block::Paragraph { text: "先阅读本节。".into() });
        assert!(
            matches!(&blocks[2], Block::List { ordered:false, items } if items == &vec![
                ListItem { text: "步骤一".into(), depth: 0 },
                ListItem { text: "步骤一细节".into(), depth: 1 },
                ListItem { text: "步骤二".into(), depth: 0 },
            ]),
            "列表块异常: {blocks:?}"
        );
        assert!(matches!(&blocks[3], Block::Paragraph { text } if text == "表格前段落"));
        assert!(
            matches!(&blocks[4], Block::Table { rows } if rows == &vec![vec!["列A".to_string(), "列B".to_string()], vec!["1".to_string(), "2".to_string()]]),
            "表格块异常: {blocks:?}"
        );
        assert_eq!(*blocks.last().unwrap(), Block::Heading { level: 2, text: "常见问题 & 解决".into() });
    }

    #[test]
    fn docx_markdown_projection_feeds_chunk_headings() {
        let path = write_fixture("sample.docx", &[("word/document.xml", docx_fixture())]);
        let doc = parse_docx(&path).expect("fixture 解析成功");
        let md = super::super::blocks_to_markdown(&doc.blocks);
        assert!(md.starts_with("# 安装指南"), "{md}");
        assert!(md.contains("- 步骤一"));
        // ilvl 层级投影为两空格缩进的子项
        assert!(md.contains("  - 步骤一细节"), "{md}");
        assert!(md.contains("| 列A | 列B |"));
        assert!(md.contains("## 常见问题 & 解决"));
        // 摄入联动：chunk_text 能切出「安装指南」「常见问题」章节标题
        let chunks = crate::ingest::chunk_text(&md, 512, 256);
        assert!(
            chunks.iter().any(|c| c.title.contains("安装指南")),
            "{:?}",
            chunks.iter().map(|c| &c.title).collect::<Vec<_>>()
        );
    }

    #[test]
    fn pptx_slide_fixture() {
        let slide_a = r#"<?xml version="1.0"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
 <p:cSld><p:spTree>
  <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
   <p:txBody><a:p><a:r><a:t>封面标题</a:t></a:r></a:p></p:txBody></p:sp>
  <p:sp><p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
   <p:txBody><a:p><a:r><a:t>要点一</a:t></a:r></a:p><a:p><a:r><a:t>要点二</a:t></a:r></a:p></p:txBody></p:sp>
 </p:spTree></p:cSld>
</p:sld>"#;
        let slide_b = r#"<?xml version="1.0"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
 <p:cSld><p:spTree>
  <p:sp><p:txBody><a:p><a:r><a:t>第二页唯一文本</a:t></a:r></a:p></p:txBody></p:sp>
 </p:spTree></p:cSld>
</p:sld>"#;
        // slide2 先写入：验证按编号排序而非 zip 顺序
        let path = write_fixture(
            "sample.pptx",
            &[("ppt/slides/slide2.xml", slide_b), ("ppt/slides/slide1.xml", slide_a)],
        );
        let doc = parse_pptx(&path).expect("pptx fixture 解析成功");
        assert_eq!(doc.slides.len(), 2);
        assert_eq!(doc.meta.pages, Some(2));
        assert_eq!(doc.slides[0].title, "封面标题");
        assert_eq!(doc.slides[0].paragraphs, vec!["要点一".to_string(), "要点二".to_string()]);
        // 无标题占位符：首段兜底为标题
        assert_eq!(doc.slides[1].title, "第二页唯一文本");
        assert!(doc.slides[1].paragraphs.is_empty());
    }

    /// A-23：docx 表格合并单元格——gridSpan 补空列对齐、vMerge 延续格填上一行值
    #[test]
    fn docx_table_gridspan_vmerge() {
        let document = r#"<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
 <w:body>
  <w:tbl>
   <w:tr>
    <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>类别甲</w:t></w:r></w:p></w:tc>
    <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>跨列标题</w:t></w:r></w:p></w:tc>
   </w:tr>
   <w:tr>
    <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t>残留文本</w:t></w:r></w:p></w:tc>
    <w:tc><w:p><w:r><w:t>x</w:t></w:r></w:p></w:tc>
    <w:tc><w:p><w:r><w:t>y</w:t></w:r></w:p></w:tc>
   </w:tr>
  </w:tbl>
 </w:body>
</w:document>"#;
        let path = write_fixture("merged.docx", &[("word/document.xml", document)]);
        let doc = parse_docx(&path).expect("docx fixture 解析成功");
        let rows = match &doc.blocks[0] {
            Block::Table { rows } => rows,
            other => panic!("期望表格块，实际 {other:?}"),
        };
        // 行 1：gridSpan=2 → 值 + 补一空列（3 列对齐）
        assert_eq!(rows[0], vec!["类别甲".to_string(), "跨列标题".to_string(), String::new()]);
        // 行 2：vMerge 延续格 → 填上一行同列值（残留文本被丢弃）
        assert_eq!(rows[1], vec!["类别甲".to_string(), "x".to_string(), "y".to_string()]);
    }

    /// A-23：pptx 表格（graphicFrame 的 tbl/tr/tc）投影为管道表，
    /// 不再把单元格文本散成普通段落
    #[test]
    fn pptx_slide_table_projects_markdown() {
        let slide = r#"<?xml version="1.0"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:x="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing">
 <p:cSld><p:spTree>
  <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
   <p:txBody><a:p><a:r><a:t>设备清单</a:t></a:r></a:p></p:txBody></p:sp>
  <p:graphicFrame><a:graphic><a:graphicData>
   <x:tbl>
    <a:tr><a:tc><a:txBody><a:p><a:r><a:t>名称</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>数量</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
    <a:tr><a:tc><a:txBody><a:p><a:r><a:t>箱体</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>3</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
   </x:tbl>
  </a:graphicData></a:graphic></p:graphicFrame>
 </p:spTree></p:cSld>
</p:sld>"#;
        let path = write_fixture("table.pptx", &[("ppt/slides/slide1.xml", slide)]);
        let doc = parse_pptx(&path).expect("pptx fixture 解析成功");
        let slide = &doc.slides[0];
        assert_eq!(slide.title, "设备清单");
        let table_text = slide
            .paragraphs
            .iter()
            .find(|p| p.contains("| 名称 | 数量 |"))
            .unwrap_or_else(|| panic!("表格应投影为管道表段落，实际 {:?}", slide.paragraphs));
        assert!(table_text.contains("| --- | --- |"), "{table_text}");
        assert!(table_text.contains("| 箱体 | 3 |"), "{table_text}");
    }

    #[test]
    fn non_standard_style_falls_back_to_paragraph() {
        let xml = r#"<?xml version="1.0"?><w:document xmlns:w="x"><w:body>
         <w:p><w:pPr><w:pStyle w:val="MyOwnStyle"/></w:pPr><w:r><w:t>自定义样式段落</w:t></w:r></w:p>
        </w:body></w:document>"#;
        let path = write_fixture("fallback.docx", &[("word/document.xml", xml)]);
        let doc = parse_docx(&path).unwrap();
        assert_eq!(doc.blocks.len(), 1);
        assert!(matches!(&doc.blocks[0], Block::Paragraph { text } if text == "自定义样式段落"));
    }

    #[test]
    fn numeric_style_ids_resolve_via_styles_xml() {
        // 中文版 Word 常见问题：正文 w:pStyle 指向数字 styleId（2 = heading 2），
        // 必须查 styles.xml 才知道层级——否则整篇文档标题被降级成普通段落，
        // chunk_text 切不了节（1.4 范围与边界 等子节全被吞进「概述」大段）
        let styles = r#"<?xml version="1.0"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
 <w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/><w:basedOn w:val="a"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
 <w:style w:type="paragraph" w:styleId="2"><w:name w:val="heading 2"/><w:basedOn w:val="a"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
 <w:style w:type="paragraph" w:styleId="3"><w:name w:val="heading 3"/><w:basedOn w:val="a"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style>
 <w:style w:type="paragraph" w:styleId="a3"><w:name w:val="Title"/></w:style>
 <w:style w:type="paragraph" w:styleId="20"><w:name w:val="toc 2"/></w:style>
</w:styles>"#;
        let document = r#"<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
 <w:p><w:pPr><w:pStyle w:val="a3"/></w:pPr><w:r><w:t>权限细化设计文档</w:t></w:r></w:p>
 <w:p><w:pPr><w:pStyle w:val="2"/></w:pPr><w:r><w:t>1.4  </w:t></w:r><w:r><w:t>范围与边界</w:t></w:r></w:p>
 <w:p><w:r><w:t>普通正文段落。</w:t></w:r></w:p>
 <w:p><w:pPr><w:pStyle w:val="3"/></w:pPr><w:r><w:t>1.4.1 涵盖范围</w:t></w:r></w:p>
 <w:p><w:pPr><w:pStyle w:val="20"/></w:pPr><w:r><w:t>1.4 范围与边界 3</w:t></w:r></w:p>
 <w:p><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:r><w:t>段落级大纲标题</w:t></w:r></w:p>
</w:body></w:document>"#;
        let path = write_fixture(
            "numeric-styles.docx",
            &[("word/document.xml", document), ("word/styles.xml", styles)],
        );
        let doc = parse_docx(&path).expect("fixture 解析成功");
        assert_eq!(doc.blocks[0], Block::Heading { level: 1, text: "权限细化设计文档".into() });
        // 「1.4  范围与边界」多 w:t 拼接 + 空白归一
        assert_eq!(doc.blocks[1], Block::Heading { level: 2, text: "1.4 范围与边界".into() });
        assert!(matches!(&doc.blocks[2], Block::Paragraph { text } if text == "普通正文段落。"));
        assert_eq!(doc.blocks[3], Block::Heading { level: 3, text: "1.4.1 涵盖范围".into() });
        // toc 2 不是标题
        assert!(matches!(&doc.blocks[4], Block::Paragraph { text } if text.contains("1.4 范围与边界")));
        // 段落级 outlineLvl 兜底
        assert_eq!(doc.blocks[5], Block::Heading { level: 3, text: "段落级大纲标题".into() });
        // 投影成 Markdown 后 chunk_text 能按 # 切出 1.4 节及其子节
        let md = super::super::blocks_to_markdown(&doc.blocks);
        let segments = crate::ingest::chunk_text(&md, 4096, 256);
        assert!(
            segments.iter().any(|s| s.title.contains("范围与边界") && s.title.contains("涵盖范围")),
            "切节后应出现带父链的子节分段，实际 {:?}",
            segments.iter().map(|s| &s.title).collect::<Vec<_>>()
        );
        assert!(segments.iter().any(|s| s.title.contains("不涵盖范围")) || segments.len() >= 2);
    }

    #[test]
    fn heading_styles_map_direct_lookup() {
        let styles = r#"<w:styles xmlns:w="x">
            <w:style w:type="paragraph" w:styleId="2"><w:name w:val="heading 2"/></w:style>
            <w:style w:type="character" w:styleId="c"><w:name w:val="heading 1"/></w:style>
            <w:style w:type="paragraph" w:styleId="x"><w:basedOn w:val="2"/><w:name w:val="MySection"/></w:style>
        </w:styles>"#;
        let map = parse_heading_styles(styles);
        assert_eq!(map.get("2"), Some(&2));
        // 字符样式不进表
        assert!(!map.contains_key("c"));
        // basedOn 继承
        assert_eq!(map.get("x"), Some(&2));
    }

    #[test]
    fn missing_document_xml_errors() {
        let path = write_fixture("broken.docx", &[("word/other.xml", "<x/>")]);
        let error = parse_docx(&path).unwrap_err();
        assert!(matches!(
            serde_json::to_value(&error).unwrap()["message"].as_str(),
            Some(message) if message.contains("word/document.xml")
        ));
    }
}
