//! 文档摄入：真实读取文件 → 提取正文 → 父子切片。
//!
//! 支持格式：Markdown / 纯文本 / HTML / docx / pdf / xlsx / pptx；
//! docx/xlsx/pptx 走 doc 解析核心（结构与预览共享一条路径）；
//! 图片与无文本层的扫描 PDF 走视觉转写（见本文件「视觉转写支撑」段 +
//! net::vision_transcribe，模型在知识库「文档模型」设置中选择）。

use std::path::Path;
use std::sync::OnceLock;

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

/* ============ 知识库图片占位符（kbimg:，图片处理阶段 0） ============ */

/// `kbimg:` 占位符契约（阶段 0 定死，阶段 1–4 消费）。阶段 1 已接入占位符
/// 写入（build_kb_image_ref / kb_image_alt）；阶段 3 接入索引清洗与检索图片
/// 清单（clean_image_refs / extract_kb_image_refs），阶段 4 前端渲染占位符。
pub mod kb_image {
    /// `kbimg:` 引用允许的图片扩展名白名单（小写）。
    /// 与 `read_image_for_vision` 的 MIME 白名单一致（svg / emf / wmf / tiff 落盘前
    /// 必须转换；未转换的编码不进入该白名单）。
    pub const KB_IMAGE_EXTS: [&str; 6] = ["png", "jpg", "jpeg", "gif", "webp", "bmp"];

    /// 已解析的 `kbimg:` 引用：`kbimg:<doc_id>/<image_id>`。
    /// `image_id` 自带扩展名（即文件名），前端据此确定 Blob MIME。
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct KbImageRef {
        pub doc_id: String,
        pub image_id: String,
        /// image_id 的扩展名（归一为小写，来自白名单）
        pub ext: String,
    }

    /// id 段（doc_id / image_id）字符集：ASCII 字母数字与 `.` `_` `-`。
    /// 拒绝空格 / 中文 / 引号 / 百分号编码 / 路径分隔符——`kbimg:` 会进正文
    /// Markdown、FTS 清洗与 IPC 参数，必须是安全的单段标识。
    fn kb_image_id_segment_valid(segment: &str) -> bool {
        !segment.is_empty()
            && segment
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    }

/// image_id → 扩展名（最后一个 `.` 之后；主干非空；白名单比对，大小写归一）。
    /// 与落盘规则一致：转换后的 emf/wmf/tiff 已是 png，不会出现在白名单外。
    fn kb_image_ext_of(image_id: &str) -> Option<String> {
        let (stem, ext) = image_id.rsplit_once('.')?;
        if stem.is_empty() {
            return None;
        }
        let ext = ext.to_ascii_lowercase();
        if KB_IMAGE_EXTS.contains(&ext.as_str()) {
            Some(ext)
        } else {
            None
        }
    }

    /// 解析 `kbimg:` 引用。规则与前端 `lib/kb-image.ts::parseKbImageToken` 共用
    /// 同一套（双端单测各自覆盖，禁止单端放宽）：
    /// - 前缀 `kbimg:`；恰好一段 `doc_id/image_id`，两段均非空；
    /// - 两段字符集均为 `[A-Za-z0-9._-]`（额外的 `/` / 空格 / `%` 编码因此被拒）；
    /// - image_id 必须带已知图片扩展名（大小写不敏感，归一为小写）。
    pub fn parse_kb_image_ref(src: &str) -> Option<KbImageRef> {
        let rest = src.strip_prefix("kbimg:")?;
        let (doc_id, image_id) = rest.split_once('/')?;
        if !kb_image_id_segment_valid(doc_id) || !kb_image_id_segment_valid(image_id) {
            return None;
        }
        let ext = kb_image_ext_of(image_id)?;
        Some(KbImageRef {
            doc_id: doc_id.to_string(),
            image_id: image_id.to_string(),
            ext,
        })
    }

    /// 构建 `kbimg:` 引用文本（占位符生成用）。输入经与解析同一套校验，
    /// 防止把脏 id 写进正文；非法输入返回 None。
    pub fn build_kb_image_ref(doc_id: &str, image_id: &str) -> Option<String> {
        let text = format!("kbimg:{doc_id}/{image_id}");
        parse_kb_image_ref(&text)?;
        Some(text)
    }

    /// 行内图片语法 `![alt](url)` 的命中：(全匹配起止字节, alt, ref)。
    fn find_kb_image_spans(content: &str) -> Vec<(usize, usize, String, KbImageRef)> {
        let bytes = content.as_bytes();
        let mut spans = Vec::new();
        let mut cursor = 0usize;
        while cursor + 1 < bytes.len() {
            if bytes[cursor] != b'!' || bytes[cursor + 1] != b'[' {
                cursor += 1;
                continue;
            }
            let alt_start = cursor + 2;
            let Some(offset) = content.get(alt_start..).and_then(|slice| slice.find(']')) else {
                break;
            };
            let alt_end = alt_start + offset;
            if bytes.get(alt_end + 1) != Some(&b'(') {
                cursor += 1;
                continue;
            }
            let url_start = alt_end + 2;
            let Some(offset) = content.get(url_start..).and_then(|slice| slice.find(')')) else {
                break;
            };
            let url_end = url_start + offset;
            if let Some(reference) = parse_kb_image_ref(&content[url_start..url_end]) {
                spans.push((
                    cursor,
                    url_end + 1,
                    content[alt_start..alt_end].to_string(),
                    reference,
                ));
                cursor = url_end + 1;
            } else {
                // 非 kbimg / 非法引用：从 `!` 后继续（嵌套与连续语法都能接着扫）
                cursor += 1;
            }
        }
        spans
    }

    /// 从 Markdown 内容提取全部 `kbimg:` 引用：按出现顺序、同 (doc_id, image_id)
    /// 去重。供检索图片清单回查（阶段 3）与证据卡旧消息回退（阶段 4）复用。
    pub fn extract_kb_image_refs(content: &str) -> Vec<KbImageRef> {
        let mut refs = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for (_, _, _, reference) in find_kb_image_spans(content) {
            let key = (reference.doc_id.clone(), reference.image_id.clone());
            if seen.insert(key) {
                refs.push(reference);
            }
        }
        refs
    }

    /// 索引清洗：`![alt](kbimg:doc/img)` → `alt`。只用于 FTS / 向量 / 上下文卡 /
    /// 重排 / haystack 等检索侧文本（阶段 3 接入调用点），不改 doc_segments /
    /// doc_chunks 的原始 Markdown——占位符是前端渲染与证据卡的事实源。
    /// 非 kbimg 的图片语法（远程 / 非法引用）原样保留。
    pub fn clean_image_refs(text: &str) -> String {
        let spans = find_kb_image_spans(text);
        if spans.is_empty() {
            return text.to_string();
        }
        let mut out = String::with_capacity(text.len());
        let mut cursor = 0usize;
        for (start, end, alt, _) in spans {
            out.push_str(&text[cursor..start]);
            out.push_str(&alt);
            cursor = end;
        }
        out.push_str(&text[cursor..]);
        out
    }

    /// alt / 图片说明的 Markdown 安全清洗：`]` `(` `)` 与换行替换为空格并压缩空白。
    /// 占位符 alt 构造与工具输出里的图片 token 共用同一口径（避免破坏
    /// `![alt](url)` 词法）。
    pub fn sanitize_alt_text(text: &str) -> String {
        text.chars()
            .map(|ch| match ch {
                ']' | '(' | ')' | '\n' | '\r' => ' ',
                _ => ch,
            })
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// 占位符 alt 构造：`图 {seq}` + 可选 ` · 第 {page} 页` + 可选说明；
    /// 清洗 `]` `(` `)` 与换行（防止破坏 Markdown 链接词法与切片分段），
    /// 总长 ≤ 40 字。阶段 1 写占位符、阶段 3 取切片标题兜底时共用同一口径。
    pub fn kb_image_alt(seq: usize, page_no: Option<usize>, caption: &str) -> String {
        let mut alt = format!("图 {seq}");
        if let Some(page) = page_no {
            alt.push_str(&format!(" · 第 {page} 页"));
        }
        let caption = sanitize_alt_text(caption);
        if !caption.is_empty() {
            alt.push_str(&format!(" · {caption}"));
        }
        if alt.chars().count() > 40 {
            alt = alt.chars().take(40).collect::<String>();
        }
        alt.trim_end().to_string()
    }
}

/* ============ 图片位置 token 替换（图片处理阶段 1） ============ */

/// 位置 token（`\u{1}IMG:<key>\u{1}`）→ 占位符 / 说明的重写机器。
/// 解析器写 token（docx/pptx 段内、pdf 页末、xlsx sheet 末；md/html 由
/// [`image_token::convert_md_image_spans`] 从原文 `![alt](src)` 转出），
/// kb 层构建 key → [`TokenValue`] 映射，本模块按 Markdown 结构做文本手术：
/// - 普通段落 / 仅 token 段：占位符块独立成段（切片层按首行 `![` 识别图片块）；
/// - 标题行：标题保持干净，图片块移到标题行之后；
/// - 表格行（`|` 开头）：单元格内降级「［图］」，图片块追加到表格之后；
/// - 无映射的 token（关闭图片 / 抽取失败）：静默剥离，不留控制字符。
pub mod image_token {
    /// token 解析值（kb 层 [`build_image_token_values`](crate::kb) 构建映射）
    #[derive(Debug, Clone)]
    pub enum TokenValue {
        /// 行内说明（跳过 / 超上限原因，替换 token 本身）
        Note(String),
        /// 单图占位符块（token 从行内剥离，块挂在段后）
        Block(String),
        /// 组块（pdf 页 / xlsx sheet token：该组图片按序展开）
        Blocks(Vec<String>),
    }

    /// 占位符块：`![alt](kbimg:doc/image)`。
    pub fn build_image_block(doc_id: &str, image_id: &str, alt: &str) -> Option<String> {
        build_image_block_with_reading(doc_id, image_id, alt, None)
    }

    /// 占位符块 + 可选「图片解读」行（阶段 2）：解读紧邻占位符、同段不空行，
    /// 供切片层按首行 `![` 整块识别。`reading` 先经
    /// [`clean_image_reading`](super::clean_image_reading) 压缩空行并按单图上限截断；
    /// 清洗后为空则不写解读行。
    pub fn build_image_block_with_reading(
        doc_id: &str,
        image_id: &str,
        alt: &str,
        reading: Option<&str>,
    ) -> Option<String> {
        let reference = super::kb_image::build_kb_image_ref(doc_id, image_id)?;
        let mut block = format!("![{alt}]({reference})");
        if let Some(reading) = reading {
            let cleaned = super::clean_image_reading(reading, super::IMAGE_INTERPRETATION_MAX_CHARS);
            if !cleaned.is_empty() {
                block.push('\n');
                block.push_str("图片解读：");
                block.push_str(&cleaned);
            }
        }
        Some(block)
    }

    /// md/html 原文替换：把 `![alt](src)`（本地相对路径、已成功抽取）改写为
    /// 位置 token，之后走统一的 token 替换。`should_convert` 以原始 src 判定。
    pub fn convert_md_image_spans(text: &str, should_convert: &dyn Fn(&str) -> bool) -> String {
        let selected: Vec<(usize, usize, String)> = crate::doc::media::find_md_image_spans(text)
            .into_iter()
            .filter(|span| should_convert(&span.src))
            .map(|span| (span.start, span.end, span.src))
            .collect();
        if selected.is_empty() {
            return text.to_string();
        }
        let mut out = String::with_capacity(text.len());
        let mut cursor = 0usize;
        for (start, end, src) in selected {
            out.push_str(&text[cursor..start]);
            out.push_str(&crate::doc::media::build_image_token(&src));
            cursor = end;
        }
        out.push_str(&text[cursor..]);
        out
    }

    /// 剥离全部位置 token（imageEnabled=false / 抽取失败时清理，避免控制字符外泄）
    pub fn strip_all_tokens(text: &str) -> String {
        crate::doc::media::strip_image_tokens(text)
    }

    /// 替换全部位置 token。`resolve` 返回 None 的 token 静默剥离。
    pub fn replace_image_tokens(text: &str, resolve: &dyn Fn(&str) -> Option<TokenValue>) -> String {
        let spans = crate::doc::media::find_image_token_spans(text);
        if spans.is_empty() {
            return text.to_string();
        }
        // 行首字节偏移表 + span 按行分组
        let lines: Vec<&str> = text.split('\n').collect();
        let mut line_starts = Vec::with_capacity(lines.len());
        let mut offset = 0usize;
        for line in &lines {
            line_starts.push(offset);
            offset += line.len() + 1; // + '\n'
        }
        let mut spans_by_line: Vec<Vec<(usize, usize, String)>> = vec![Vec::new(); lines.len()];
        for (start, end, key) in spans {
            let line_idx = line_starts.partition_point(|&s| s <= start).saturating_sub(1);
            if line_idx < spans_by_line.len() {
                spans_by_line[line_idx].push((start, end, key));
            }
        }

        let mut out: Vec<String> = Vec::new();
        let mut pending: Vec<String> = Vec::new();
        for (line_idx, line) in lines.iter().enumerate() {
            let line_spans = std::mem::take(&mut spans_by_line[line_idx]);
            if line_spans.is_empty() {
                // 段边界（空行 / 标题行）：挂起的图片块在此落放
                if !pending.is_empty() && (line.trim().is_empty() || is_heading_line(line)) {
                    flush_blocks(&mut out, &mut pending);
                }
                push_line(&mut out, line);
                continue;
            }
            let is_table = line.trim_start().starts_with('|');
            let is_heading = is_heading_line(line);
            let line_start = line_starts[line_idx];
            let mut new_line = String::new();
            let mut blocks: Vec<String> = Vec::new();
            let mut cursor = line_start;
            for (start, end, key) in line_spans {
                new_line.push_str(&text[cursor..start]);
                cursor = end;
                match resolve(&key) {
                    Some(TokenValue::Note(note)) => new_line.push_str(&note),
                    Some(TokenValue::Block(block)) => {
                        // 表格单元格内降级「［图］」，图片块追加到表格之后
                        if is_table {
                            new_line.push_str("［图］");
                        }
                        blocks.push(block);
                    }
                    Some(TokenValue::Blocks(many)) => blocks.extend(many),
                    None => {}
                }
            }
            new_line.push_str(&text[cursor..line_start + line.len()]);
            if is_heading || is_table || !new_line.trim().is_empty() {
                push_line(&mut out, &new_line);
                pending.extend(blocks);
            } else {
                // 仅 token 的段落（office 图片常独占一段）：块原位落放
                flush_blocks(&mut out, &mut pending);
                flush_blocks(&mut out, &mut blocks);
            }
        }
        flush_blocks(&mut out, &mut pending);
        out.join("\n")
    }

    fn is_heading_line(line: &str) -> bool {
        let trimmed = line.trim_start();
        let level = trimmed.chars().take_while(|c| *c == '#').count();
        level > 0 && level <= 6 && trimmed[level..].starts_with(' ')
    }

    /// 图片块落放：块前确保空行（独立成段）；连续块之间以空行分隔
    fn flush_blocks(out: &mut Vec<String>, blocks: &mut Vec<String>) {
        for block in blocks.drain(..) {
            if !out.is_empty() && out.last().is_some_and(|line| !line.trim().is_empty()) {
                out.push(String::new());
            }
            out.push(block);
        }
    }

    fn push_line(out: &mut Vec<String>, line: &str) {
        // 连续空行合并（替换手术的产物保持紧凑；chunk_text 对空行不敏感）
        if line.trim().is_empty() && out.last().is_some_and(|pushed| pushed.trim().is_empty()) {
            return;
        }
        out.push(line.to_string());
    }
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
            // 每 sheet 一节，节末追加 sheet 组位置 token（`x{n}`，图片处理阶段 1）——
            // 替换阶段把该 sheet 的 drawing 图片挂到节末；与 sheets_to_markdown
            // 同投影（标题拆出 / 多级表头 / 分隔行），只是多了 token 行
            let mut md = String::new();
            for (index, sheet) in doc.sheets.iter().enumerate() {
                md.push_str(&format!("# {}\n\n", sheet.name));
                let table = crate::doc::rows_to_markdown_table(&sheet.rows);
                if !table.is_empty() {
                    md.push_str(table.trim_end());
                    md.push_str("\n\n");
                }
                md.push_str(&crate::doc::media::build_image_token(&format!("x{}", index + 1)));
                md.push_str("\n\n");
            }
            while md.ends_with("\n\n") {
                md.pop();
            }
            // Excel 模板的设计说明 / 填写说明常在文本框（drawing）里，
            // calamine 只读单元格拿不到——补读文本框文本，否则切出来只有一张空表
            let drawing = crate::doc::spreadsheet::xlsx_drawing_text(path);
            if !drawing.is_empty() {
                md.push_str("\n\n");
                md.push_str(&drawing);
            }
            // 文末恒定挂游离组 token（x0，表单图片附录兜底）：sheet→drawing 映射
            // 失败的图片以 x0:{i} 键产出，替换阶段挂到这里并标注「未能定位工作表」；
            // 无游离图片时静默剥离
            md.push_str("\n\n");
            md.push_str(&crate::doc::media::build_image_token("x0"));
            Ok(md)
        }
        DocKind::Pptx => {
            let doc = crate::doc::ooxml::parse_pptx(path)?;
            Ok(crate::doc::spreadsheet::slides_to_markdown(&doc))
        }
        DocKind::Pdf => pdf_to_text(path),
        DocKind::Image => Err(AppError::msg(
            "图片文件需视觉转写：请在知识库「文档模型」设置 VLM / OCR 模型",
        )),
        DocKind::DocLegacy => Err(AppError::msg(
            "旧版二进制 Office 格式（.doc / .ppt）无法解析，请在 Office / WPS 中另存为 docx / pptx 后重试",
        )),
        DocKind::File => Err(AppError::msg(
            "暂不支持该文件格式的解析（支持 md / txt / html / docx / xlsx / pptx / pdf / 图片）",
        )),
    }
}

/// 规范换行并去掉 BOM
fn clean_text(text: &str) -> String {
    text.trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n")
}

/// HTML → 纯文本：`<img>` 先转 Markdown 行内图片（图片处理阶段 1：与 md 共用
/// 同一条本地图片抽取/替换路径，远程 / data URI 由后续判定保留原样）；
/// 表格块先转 Markdown 管道表（A-23——此前剥标签把表格拍平成文本流，行列结构
/// 全丢），其余去 script/style、去标签、还原常见实体
fn html_to_text(html: &str) -> String {
    static IMG: OnceLock<Regex> = OnceLock::new();
    static ATTR: OnceLock<Regex> = OnceLock::new();
    let script = Regex::new(r"(?is)<(script|style)[^>]*>.*?</(script|style)>").expect("正则有效");
    let tags = Regex::new(r"(?s)<[^>]*>").expect("正则有效");
    let table = Regex::new(r"(?is)<table[^>]*>.*?</table>").expect("正则有效");
    let img = IMG.get_or_init(|| Regex::new(r"(?is)<img\b([^>]*)>").expect("正则有效"));
    let attr = ATTR.get_or_init(|| {
        Regex::new(r#"(?is)(src|alt)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#).expect("正则有效")
    });
    // <img src alt> → ![alt](src)：在标签剥离前转写（alt 清洗 Markdown 词法字符）
    let with_images = img.replace_all(html, |caps: &regex::Captures| {
        let attrs = &caps[1];
        let mut src = String::new();
        let mut alt = String::new();
        for pair in attr.captures_iter(attrs) {
            let value = pair
                .get(2)
                .or_else(|| pair.get(3))
                .or_else(|| pair.get(4))
                .map(|m| m.as_str())
                .unwrap_or("")
                .to_string();
            if pair[1].eq_ignore_ascii_case("src") {
                src = value;
            } else {
                alt = value;
            }
        }
        if src.trim().is_empty() {
            return String::new();
        }
        // alt 清洗：] 与换行会破坏 Markdown 链接词法与切片分段；空白压缩
        let alt = alt
            .replace([']', '\n', '\r'], " ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        format!("![{alt}]({src})")
    });
    // 表格块 → rows → 共享投影（标题拆出 / 多级表头 / 分隔行）
    let replaced = table.replace_all(&with_images, |caps: &regex::Captures| {
        let rows = html_table_rows(&caps[0]);
        let md = crate::doc::rows_to_markdown_table(&rows);
        if md.is_empty() {
            String::new()
        } else {
            format!("\n\n{}\n\n", md.trim_end())
        }
    });
    let without = script.replace_all(&replaced, "");
    let text = tags.replace_all(&without, "\n");
    text.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

/// `<table>` 块 → 行矩阵：按 `<tr>` / `<td|th>` 拆单元格（内部标签剥离），
/// colspan 补空列、rowspan 值延续到后续行（A-23 合并单元格语义）
fn html_table_rows(block: &str) -> Vec<Vec<String>> {
    let tr = Regex::new(r"(?is)<tr[^>]*>(.*?)</tr>").expect("正则有效");
    // rust regex 不支持反向引用：闭合标签放宽为 </td> | </th>（实践中不成对极少）
    let td = Regex::new(r"(?is)<t([dh])([^>]*)>(.*?)</t[dh]>").expect("正则有效");
    let span = Regex::new(r#"(?i)(colspan|rowspan)\s*=\s*["']?(\d+)"#).expect("正则有效");
    let inner_tags = Regex::new(r"(?s)<[^>]*>").expect("正则有效");
    let span_value = |attrs: &str, name: &str| -> usize {
        span.captures_iter(attrs)
            .find(|c| c[1].eq_ignore_ascii_case(name))
            .and_then(|c| c[2].parse::<usize>().ok())
            .unwrap_or(1)
            .max(1)
    };
    let mut rows_out: Vec<Vec<String>> = Vec::new();
    // (列, 剩余延续行数, 值)——rowspan 跨行延续
    let mut pending: Vec<(usize, usize, String)> = Vec::new();
    for tr_caps in tr.captures_iter(block) {
        let mut cells: Vec<(String, usize, usize)> = Vec::new();
        for c in td.captures_iter(&tr_caps[1]) {
            let text = inner_tags
                .replace_all(&c[3], "")
                .trim()
                .replace("&nbsp;", " ")
                .replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&#39;", "'")
                .to_string();
            cells.push((text, span_value(&c[2], "colspan"), span_value(&c[2], "rowspan")));
        }
        if cells.is_empty() {
            continue;
        }
        // 先铺 rowspan 延续值，再按列序跳过已占位放本行单元格
        let mut row: Vec<Option<String>> = Vec::new();
        let mut next_pending: Vec<(usize, usize, String)> = Vec::new();
        for (col, remaining, value) in std::mem::take(&mut pending) {
            if col >= row.len() {
                row.resize(col + 1, None);
            }
            row[col] = Some(value.clone());
            if remaining > 1 {
                next_pending.push((col, remaining - 1, value));
            }
        }
        for (text, colspan, rowspan) in cells {
            let cursor = row.iter().position(|slot| slot.is_none()).unwrap_or(row.len());
            if cursor >= row.len() {
                row.resize(cursor + colspan, None);
            }
            row[cursor] = Some(text.clone());
            if colspan > 1 {
                let end = cursor + colspan;
                if row.len() < end {
                    row.resize(end, None);
                }
            }
            if rowspan > 1 {
                next_pending.push((cursor, rowspan - 1, text));
            }
        }
        pending = next_pending;
        rows_out.push(row.into_iter().map(|slot| slot.unwrap_or_default()).collect());
    }
    rows_out
}

/// pdf → Markdown 正文（A-08：换页符分页 + lopdf 书签目录；多页每页带
/// 「章节标签 · 第 N 页」标题，供 chunk_text 标题栈直接复用）。
/// 扫描 PDF 的视觉转写仍走 `pages_to_markdown` 的 `## 第 N 页` 口径。
fn pdf_to_text(path: &Path) -> AppResult<String> {
    Ok(crate::doc::pdf::extract_pdf_document_guarded(path)?.compose_markdown())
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

/// 图片块判定：块首行是 `kbimg:` 占位符。阶段 1 的替换阶段保证占位符块
/// 独立成段、首行 `![alt](kbimg:...)`、可选第二行起为「图片解读：…」且块内
/// 无空行（见 `image_token::build_image_block_with_reading`）。
fn is_image_block(block: &str) -> bool {
    block.lines().next().is_some_and(|line| {
        let t = line.trim_start();
        t.starts_with("![") && t.contains("](kbimg:")
    })
}

/// 图片占位符行的 alt（`![alt](kbimg:...)` → alt）；非占位符行返回 None。
/// alt 由 `kb_image_alt` 构造（已清洗 `]` `(` `)` 与换行），这里只做提取。
fn kb_image_line_alt(line: &str) -> Option<&str> {
    let trimmed = line.trim_start();
    let rest = trimmed.strip_prefix("![")?;
    let (alt, tail) = rest.split_once("](")?;
    let url = tail.strip_suffix(')')?;
    url.starts_with("kbimg:").then_some(alt)
}

/// 从分段正文提炼标题（原文无章节标题时的兜底）：取首个实义行，
/// 剥列表 / 引用 / 有序序号标记，截断为短标题；标题行 / 表格行 /
/// 代码围栏 / 图片占位符行跳过。整个分段只有图片块时用占位符 alt 兜底；
/// 失败返回 None（调用方回退原节名）。
fn derive_title_from_content(content: &str) -> Option<String> {
    let mut image_alt: Option<&str> = None;
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('#')
            || trimmed.starts_with('|')
            || trimmed.starts_with("```")
        {
            continue;
        }
        // 图片占位符不是可读标题：跳过，alt 留作「整块只有图片」的兜底
        if let Some(alt) = kb_image_line_alt(trimmed) {
            if image_alt.is_none() {
                image_alt = Some(alt);
            }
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
    // 整块只有图片行：用首个占位符的 alt 作段标题（空 alt 才回退原节名）
    image_alt
        .map(str::trim)
        .filter(|alt| !alt.is_empty())
        .map(|alt| {
            let mut title: String = alt.chars().take(DERIVED_TITLE_MAX_CHARS).collect();
            if alt.chars().count() > DERIVED_TITLE_MAX_CHARS {
                title.push('…');
            }
            title
        })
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

/// 表格块按行组拆成独立装箱单元（2026-12-17 红线修复：此前整张表因行间
/// 无空行被当成一个巨型段落，超限走 split_long_paragraph 逐字符硬切——
/// 行被拦腰切断分到两个分段，数字按小数点切开 3.14 → "3."+"14"）。
/// 判定与 split_list_block 同口径：多数行以 `|` 开头才视为表格块。
/// 每个输出单元 = 表头（首行 + 分隔行）+ 若干数据行，组大小 ≤ max_tokens；
/// 单行超限时整行独立成单元（行原子性红线，绝不切行内）。
fn split_table_block(block: &str, max_tokens: usize) -> Option<Vec<String>> {
    let lines: Vec<&str> = block.lines().collect();
    let is_table_line = |line: &str| line.trim_start().starts_with('|');
    let table_lines = lines.iter().filter(|line| is_table_line(line)).count();
    if lines.len() < 2 || table_lines * 2 < lines.len() {
        return None;
    }
    // 表头 = 分隔行之前的全部连续表格行（投影层把分隔行放在表头块末尾，
    // 多级表头整体随单元重复，A-23）；首行不是表格行则无表头
    let is_separator_row = |line: &str| {
        let t = line.trim();
        t.starts_with('|')
            && t.ends_with('|')
            && t.chars().all(|c| matches!(c, '|' | '-' | ':' | ' '))
    };
    let has_header = is_table_line(lines[0]);
    let header_end = if !has_header {
        0
    } else {
        match lines.iter().position(|line| is_separator_row(line)) {
            // 表头块 = 分隔行及其之前的全部连续表格行（整体随单元重复）
            Some(index) if index >= 1 => index + 1,
            _ => 1,
        }
    };
    let header = if has_header { lines[..header_end].join("\n") } else { String::new() };
    let header_tokens = estimate_tokens(&header);
    let mut units: Vec<String> = Vec::new();
    let mut group: Vec<&str> = Vec::new();
    let mut group_tokens = header_tokens;
    for line in &lines[header_end..] {
        let line_tokens = estimate_tokens(line);
        if !group.is_empty() && group_tokens + line_tokens > max_tokens {
            units.push(if header.is_empty() {
                group.join("\n")
            } else {
                format!("{header}\n{}", group.join("\n"))
            });
            group.clear();
            group_tokens = header_tokens;
        }
        group.push(line);
        group_tokens += line_tokens;
    }
    if !group.is_empty() {
        units.push(if header.is_empty() {
            group.join("\n")
        } else {
            format!("{header}\n{}", group.join("\n"))
        });
    }
    // 无数据行（只有表头 / 分隔行）：整块保留
    if units.is_empty() {
        return Some(vec![block.to_string()]);
    }
    Some(units)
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
        // 段落 = 连续非空行；图片块整块原子（占位符与紧邻解读不得被表格 / 列表
        // 拆分）；表格块按行组拆单元（每单元自带表头）、列表块按列表项拆单元
        // （装箱时在边界切分，避免整块被硬切在行/项中间）；
        // 表格粒度用 child_max（小者），保证子切片装箱层也不会再切开行组
        let paragraphs: Vec<String> = body_lines
            .split(|line| line.trim().is_empty())
            .filter(|group| !group.is_empty())
            .flat_map(|group| {
                let block = group.join("\n");
                if is_image_block(&block) {
                    vec![block]
                } else {
                    match split_table_block(&block, child_max) {
                        Some(units) => units,
                        None => split_list_block(&block),
                    }
                }
            })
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
            let mut children = pack_children(&part, child_max);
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

/// 超长段落按句边界切成不超过 max_tokens 的片段。
/// 双兜底（2026-12-17 红线修复）：
/// - 图片块原子：占位符与「图片解读」不得被句边界拆开，即使超过上限也整块保留；
/// - 表格段落（首行 `|` 开头）只在行边界切——行原子，绝不切行内；
/// - 数字守卫——`.` `,` `;` `，` `、` 两侧均为数字时不算句边界
///   （保护 3.14 / 1,234 这类小数与千分位不被拦腰切开）。
fn split_long_paragraph(paragraph: &str, max_tokens: usize) -> Vec<String> {
    if is_image_block(paragraph) {
        return vec![paragraph.to_string()];
    }
    if paragraph.trim_start().starts_with('|') {
        return split_table_lines(paragraph, max_tokens);
    }
    let chars: Vec<char> = paragraph.chars().collect();
    let mut pieces: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut current_tokens = 0usize;
    let mut sentence = String::new();
    for (index, &c) in chars.iter().enumerate() {
        sentence.push(c);
        let numeric_guard = matches!(c, '.' | ',' | ';' | '，' | '、')
            && index > 0
            && chars[index - 1].is_ascii_digit()
            && chars.get(index + 1).is_some_and(|next| next.is_ascii_digit());
        if SENTENCE_BOUNDARIES.contains(&c) && !numeric_guard {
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

/// 表格段落硬切兜底：只在 `\n` 行边界分组（每组 ≤ max_tokens），
/// 单行超限原样独立成片——行原子性优先于尺寸上限。
fn split_table_lines(paragraph: &str, max_tokens: usize) -> Vec<String> {
    let mut pieces: Vec<String> = Vec::new();
    let mut group: Vec<&str> = Vec::new();
    let mut group_tokens = 0usize;
    for line in paragraph.lines() {
        let tokens = estimate_tokens(line);
        if !group.is_empty() && group_tokens + tokens > max_tokens {
            pieces.push(group.join("\n"));
            group.clear();
            group_tokens = 0;
        }
        group.push(line);
        group_tokens += tokens;
    }
    if !group.is_empty() {
        pieces.push(group.join("\n"));
    }
    pieces
}

/// 把父片段装箱为不超过 child_max 的子切片（按段落 / 句边界）。
/// 入参是父片段已切好的装箱单元（段落 / 表格行组 / 列表项 / 图片块），
/// 不再对拼接文本做 `\n\n` 二次切分——图片块内部即使出现空行也整体原子。
fn pack_children(part: &[String], child_max: usize) -> Vec<ChildChunk> {
    let mut children: Vec<ChildChunk> = Vec::new();
    let mut current = String::new();
    let mut current_tokens = 0usize;
    for paragraph in part {
        let paragraph = paragraph.as_str();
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

/// 图片块子切片标题：alt 优先；alt 为空时取「图片解读：」后的首句；
/// 截断 DERIVED_TITLE_MAX_CHARS 字。返回 None 表示首行不是图片占位符。
fn image_block_title(content: &str) -> Option<String> {
    let first_line = content.lines().next().unwrap_or("").trim();
    let alt = kb_image_line_alt(first_line)?.trim();
    let raw = if !alt.is_empty() {
        alt.to_string()
    } else {
        // alt 为空：取「图片解读：」后首句；连解读也没有时用「图片」兜底，
        // 绝不把占位符 URL 当标题
        let sentence = content
            .lines()
            .find_map(|line| line.trim().strip_prefix("图片解读："))
            .map(|reading| {
                reading
                    .trim()
                    .split(|ch| matches!(ch, '。' | '；' | '！' | '？' | '.' | '\n'))
                    .next()
                    .unwrap_or("")
                    .trim()
            })
            .unwrap_or("");
        if sentence.is_empty() {
            "图片".to_string()
        } else {
            sentence.to_string()
        }
    };
    let mut title: String = raw.chars().take(DERIVED_TITLE_MAX_CHARS).collect();
    if raw.chars().count() > DERIVED_TITLE_MAX_CHARS {
        title.push('…');
    }
    Some(title)
}

fn make_child(content: &str) -> ChildChunk {
    let content = content.trim().to_string();
    // 标题：图片块取 alt / 解读首句；其余取首个 Markdown 标题行（去 # 前缀）或首行
    let title = if let Some(title) = image_block_title(&content) {
        title
    } else {
        let first_line = content.lines().next().unwrap_or("").trim();
        if first_line.starts_with('#') {
            first_line.trim_start_matches('#').trim().to_string()
        } else {
            first_line.to_string()
        }
    };
    let tokens = estimate_tokens(&content);
    ChildChunk {
        seq: 0,
        title,
        content,
        tokens,
    }
}

/* ============ 视觉转写支撑（A-02） ============ */

/// 送视觉模型的图片字节上限（超限报明确错误，避免请求体爆炸）
pub const VISION_IMAGE_MAX_BYTES: usize = 8 * 1024 * 1024;

/// 单个扫描 PDF 的转写页数上限（长文档止损，超出部分在正文标注未转写）
pub const VISION_PDF_MAX_PAGES: usize = 30;

/// 页图入选的最小边长（低于此值视为图标 / 印章 / 页眉装饰）
const PAGE_IMAGE_MIN_SIDE: i64 = 300;

/// VLM 转写提示词：保留版式结构的 Markdown
pub const VLM_PROMPT: &str = "请把这张图片转写为 Markdown 文本：保留标题层级、列表、表格（管道表）与段落结构；\
只输出转写内容本身，不要添加解释或代码围栏。图中的文字保持原语言。";

/// OCR 转写提示词：逐字全文（表格按管道表输出，A-23 与 VLM 对齐——
/// 投影为 markdown 表后切片层的行完整性 / 表头重复保护才能生效）
pub const OCR_PROMPT: &str = "请识别这张图片中的全部文字内容，逐行输出，保持原有顺序与换行。\
遇到表格时按 Markdown 管道表输出（每行一条 | 分隔的记录，保留表头行）。\
只输出识别出的文字，不要添加解释、翻译或代码围栏。";

/// 视觉模型类别 → 提示词
pub fn vision_prompt(kind: &str) -> &'static str {
    if kind == "ocr" {
        OCR_PROMPT
    } else {
        VLM_PROMPT
    }
}

/* ============ 文档内嵌图片解读（图片处理阶段 2） ============ */

/// 嵌入式图片的 VLM 提示词：结构化解读，强调图内文字逐字保留与「不编造」。
/// 独立图片 / 扫描页仍用 [`VLM_PROMPT`]（整页转写）。
pub const IMAGE_VLM_PROMPT: &str = "你是文档图片解析器。请输出一份结构化的图片解读：\n\
1) 一句话说明图片主题（图表 / 流程图 / 截图 / 照片 / 表格）；\n\
2) 图中文字逐字保留，表格用 Markdown 管道表；\n\
3) 图表说明关键节点、数据与趋势；\n\
4) 只输出解读内容，不要解释你的过程，不要编造图中不存在的信息。";

/// 图片解读提示词版本：写入 `doc_images.prompt_version`；提示词语义变化时升版本，
/// 使 `(doc_id, sha256, prompt_version)` 缓存失效。
pub const IMAGE_PROMPT_VERSION: &str = "1";

/// OCR 参考文本注入 VLM 提示词的最大字数（超出截断并标注）
pub const IMAGE_OCR_REFERENCE_MAX_CHARS: usize = 4000;

/// 单图解读文本上限（写入正文与 `doc_images.text`；超出截断并标注）
pub const IMAGE_INTERPRETATION_MAX_CHARS: usize = 1200;

/// 每文档图片解读正文总预算（按图序累计；耗尽后已抽取图片仍落盘，但新图不再
/// 调用模型、后续解读不再写入正文）
pub const DOC_IMAGE_TEXT_BUDGET: usize = 12000;

/// 把 OCR 文本作为参考拼到 VLM 基础提示词后（阶段 2「OCR 提示 VLM」）。
/// OCR 文本先压缩空行并按 [`IMAGE_OCR_REFERENCE_MAX_CHARS`] 截断；为空时原样返回
/// 基础提示词（VLM 单独跑）。提示词明确「以图片为准修正」，避免 OCR 错漏被放大。
pub fn wrap_with_ocr_reference(base_prompt: &str, ocr_text: &str) -> String {
    let reference = clean_image_reading(ocr_text, IMAGE_OCR_REFERENCE_MAX_CHARS);
    if reference.is_empty() {
        return base_prompt.to_string();
    }
    format!(
        "{base_prompt}\n\n请结合图片与下方 OCR 参考文本校对并补充：OCR 参考文本可能有错漏，\
请以图片为准修正；若 OCR 文本与图片冲突，以图片为准。\n\n【OCR 参考文本】\n{reference}"
    )
}

/// 解读文本清洗：统一换行、删除纯空行（连续空行压缩为单换行）、去首尾空白；
/// 超过 `max_chars` 时按字符截断并在末尾标「（截断）」。Markdown 表格 / 列表的
/// 连续行保留，保证图片块内部没有空行（切片层按空行分段时整块不被切散）。
pub fn clean_image_reading(text: &str, max_chars: usize) -> String {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<&str> = Vec::new();
    for line in normalized.lines() {
        let trimmed = line.trim_end();
        if trimmed.trim().is_empty() {
            continue;
        }
        lines.push(trimmed);
    }
    let cleaned = lines.join("\n").trim().to_string();
    if cleaned.chars().count() <= max_chars {
        return cleaned;
    }
    if max_chars <= 4 {
        return cleaned.chars().take(max_chars).collect();
    }
    let mut out: String = cleaned.chars().take(max_chars - 4).collect();
    out.push_str("（截断）");
    out
}

/// 图片文件 → (mime, 原始字节)。大小超 VISION_IMAGE_MAX_BYTES 拒绝。
pub fn read_image_for_vision(path: &Path) -> AppResult<(String, Vec<u8>)> {
    let file_name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let mime = match file_name.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        other => {
            return Err(AppError::msg(format!("不支持的图片格式转写：.{other}")));
        }
    };
    let meta = std::fs::metadata(path)?;
    if meta.len() as usize > VISION_IMAGE_MAX_BYTES {
        return Err(AppError::msg(format!(
            "图片过大（{} MB），视觉转写上限 {} MB",
            meta.len() / 1024 / 1024,
            VISION_IMAGE_MAX_BYTES / 1024 / 1024
        )));
    }
    Ok((mime.to_string(), std::fs::read(path)?))
}

/// 页内图像候选（宽高 + 滤镜链 + 原始字节）→ 选中的 JPEG 字节。
/// 规则：仅 DCTDecode（JPEG 直存）；滤镜链含其余解码（Flate/JPX 等）跳过——
/// 扫描页主流形态是整页 JPEG；取面积最大者，且宽高均 ≥ 300 过滤图标印章。
/// 纯函数：pdf_page_jpegs 与单测共用。
pub fn pick_page_image<'a>(
    candidates: &[(&'a [u8], i64, i64, &[String])],
) -> Option<&'a [u8]> {
    candidates
        .iter()
        .filter(|(_, _, _, filters)| filters.iter().any(|f| f == "DCTDecode"))
        .filter(|(_, w, h, _)| *w >= PAGE_IMAGE_MIN_SIDE && *h >= PAGE_IMAGE_MIN_SIDE)
        .max_by_key(|(_, w, h, _)| w.saturating_mul(*h))
        .map(|(bytes, _, _, _)| *bytes)
}

/// 扫描 PDF → 每页取最大 DCTDecode 图（JPEG）。
/// 返回按页码升序的 `Vec<Option<(mime, bytes)>>`；文档打不开 / 无页时返回 Err。
pub fn pdf_page_jpegs(
    path: &Path,
) -> Result<Vec<(usize, Option<(String, Vec<u8>)>)>, String> {
    let document = lopdf::Document::load(path)
        .map_err(|e| format!("PDF 结构解析失败（加密或损坏？）：{e}"))?;
    let pages = document.get_pages();
    if pages.is_empty() {
        return Err("PDF 中没有可读页面".to_string());
    }
    let mut out = Vec::with_capacity(pages.len().min(VISION_PDF_MAX_PAGES));
    for (index, (_, object_id)) in pages.iter().enumerate() {
        if index >= VISION_PDF_MAX_PAGES {
            break;
        }
        let page = (index + 1, None);
        match document.get_page_images(*object_id) {
            Ok(images) => {
                let candidates: Vec<(&[u8], i64, i64, &[String])> = images
                    .iter()
                    .map(|image| {
                        (
                            image.content,
                            image.width,
                            image.height,
                            image.filters.as_deref().unwrap_or(&[]),
                        )
                    })
                    .collect();
                match pick_page_image(&candidates) {
                    Some(bytes) => out.push((index + 1, Some(("image/jpeg".to_string(), bytes.to_vec())))),
                    None => out.push(page),
                }
            }
            // 页结构异常 / 无 XObject：视为该页无扫描图
            Err(_) => out.push(page),
        }
    }
    Ok(out)
}

/// 逐页转写结果 → Markdown 正文（页号 1 起；失败页保留占位说明便于溯源）。
/// 纯函数供 kb 层与单测共用。
pub fn pages_to_markdown(pages: &[(usize, Result<String, String>)]) -> String {
    let mut out = String::new();
    for (number, result) in pages {
        out.push_str(&format!("## 第 {number} 页\n\n"));
        match result {
            Ok(text) => {
                out.push_str(text.trim());
                out.push('\n');
            }
            Err(message) => {
                out.push_str(&format!("> ［本页视觉转写失败：{message}］\n"));
            }
        }
        out.push('\n');
    }
    out
}

/// 扫描文档全部页失败的总结错误（携带首因，供步骤条展示）
pub fn all_pages_failed(pages: &[(usize, Result<String, String>)]) -> Option<String> {
    if pages.is_empty() || pages.iter().any(|(_, r)| r.is_ok()) {
        return None;
    }
    let first = pages
        .iter()
        .find_map(|(_, r)| r.as_ref().err())
        .cloned()
        .unwrap_or_default();
    Some(format!("全部 {} 页转写失败，首因：{first}", pages.len()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::kb_image::*;
    use crate::doc::pdf::{PdfDocument, PdfOutlineEntry, PdfPage};

    /// 图片处理阶段 0：`kbimg:` 引用解析。验收口径：合法解析、非法拒绝
    /// （与前端 lib/kb-image.ts::parseKbImageToken 同一套规则）。
    #[test]
    fn kb_image_ref_parse_accepts_and_rejects() {
        // 合法：两段 id + 白名单扩展名（大小写归一）
        let parsed = parse_kb_image_ref("kbimg:doc-1730000000000-1/img-3f2a1c9e8b7d4a10.png")
            .expect("合法引用应解析成功");
        assert_eq!(parsed.doc_id, "doc-1730000000000-1");
        assert_eq!(parsed.image_id, "img-3f2a1c9e8b7d4a10.png");
        assert_eq!(parsed.ext, "png");
        assert_eq!(parse_kb_image_ref("kbimg:d1/i2.JPEG").unwrap().ext, "jpeg");
        // 拒绝：无前缀 / 前缀拼写不符
        assert!(parse_kb_image_ref("kbimg-doc-1/img-1.png").is_none());
        assert!(parse_kb_image_ref("KBIMG:doc-1/img-1.png").is_none());
        assert!(parse_kb_image_ref("https://example.com/a.png").is_none());
        // 拒绝：缺 / 多斜杠、空段
        assert!(parse_kb_image_ref("kbimg:doc-1").is_none());
        assert!(parse_kb_image_ref("kbimg:doc-1/").is_none());
        assert!(parse_kb_image_ref("kbimg:/img-1.png").is_none());
        assert!(parse_kb_image_ref("kbimg:doc-1//img-1.png").is_none());
        assert!(parse_kb_image_ref("kbimg:doc-1/sub/img-1.png").is_none());
        // 拒绝：百分号编码 / 空格 / 中文 / 引号（字符集外）
        assert!(parse_kb_image_ref("kbimg:doc-1/img%2F1.png").is_none());
        assert!(parse_kb_image_ref("kbimg:doc-1/img 1.png").is_none());
        assert!(parse_kb_image_ref("kbimg:doc-1/图片.png").is_none());
        assert!(parse_kb_image_ref("kbimg:doc-1/\"img.png\"").is_none());
        // 拒绝：未知扩展名 / 无扩展名 / 裸点
        assert!(parse_kb_image_ref("kbimg:doc-1/img-1.txt").is_none());
        assert!(parse_kb_image_ref("kbimg:doc-1/img-1.svg").is_none());
        assert!(parse_kb_image_ref("kbimg:doc-1/img-1").is_none());
        assert!(parse_kb_image_ref("kbimg:doc-1/.png").is_none());
        // 构建：合法往返、脏输入拒绝
        assert_eq!(
            build_kb_image_ref("doc-1", "img-abc.png").as_deref(),
            Some("kbimg:doc-1/img-abc.png")
        );
        assert!(build_kb_image_ref("doc-1", "../secret.png").is_none());
        assert!(build_kb_image_ref("do c", "img-abc.png").is_none());
    }

    /// 图片处理阶段 0：内容提取与索引清洗。验收口径：提取按序去重、
    /// 清洗只替换 kbimg: 引用且保留 alt，非 kbimg 图片原样保留。
    #[test]
    fn kb_image_extract_and_clean_refs() {
        let content = "前文\n\n\
            ![图 1 · 第 3 页 · 销售趋势](kbimg:doc-1/img-a.png)\n\n\
            正文段落引用 [链接](https://example.com)。\n\n\
            ![远程图](https://example.com/pic.jpg)\n\n\
            ![图 2](kbimg:doc-1/img-b.jpg)\n\n\
            ![重复](kbimg:doc-1/img-a.png)\n\n\
            ![非法](kbimg:doc-1/../evil.png)\n";
        // 提取：按序、去重、非法与远程不收
        let refs = extract_kb_image_refs(content);
        assert_eq!(refs.len(), 2, "只收合法 kbimg: 引用：{refs:?}");
        assert_eq!(refs[0].image_id, "img-a.png");
        assert_eq!(refs[1].image_id, "img-b.jpg");
        // 清洗：kbimg: 原文 → alt；远程 / 链接原样保留；非法 kbimg:（解析不出
        // 合法 ref）按「不可处理的图片保留原样」原则不动，也不会被再提取
        let cleaned = clean_image_refs(content);
        assert!(cleaned.contains("图 1 · 第 3 页 · 销售趋势"), "{cleaned}");
        assert!(cleaned.contains("图 2"), "{cleaned}");
        assert!(extract_kb_image_refs(&cleaned).is_empty(), "合法引用应清洗干净：{cleaned}");
        assert!(cleaned.contains("![远程图](https://example.com/pic.jpg)"), "{cleaned}");
        assert!(cleaned.contains("![非法](kbimg:doc-1/../evil.png)"), "{cleaned}");
        assert!(cleaned.contains("[链接](https://example.com)"), "{cleaned}");
        // 无引用内容原样返回（零拷贝等价）
        assert_eq!(clean_image_refs("纯文本 ![x](https://a/b.png) 原样"), "纯文本 ![x](https://a/b.png) 原样");
    }

    /// 图片处理阶段 0：占位符 alt 构造。验收口径：清洗 ] ( ) 与换行、总长 ≤ 40。
    #[test]
    fn kb_image_alt_sanitizes_and_clamps() {
        assert_eq!(kb_image_alt(1, None, ""), "图 1");
        assert_eq!(kb_image_alt(2, Some(3), ""), "图 2 · 第 3 页");
        assert_eq!(kb_image_alt(3, Some(4), "销售趋势"), "图 3 · 第 4 页 · 销售趋势");
        // 清洗破坏 Markdown 词法的字符与换行
        assert_eq!(kb_image_alt(4, None, "a]b(c)d\ne\r\nf"), "图 4 · a b c d e f");
        // 超长截断到 40 字
        let long = "长".repeat(60);
        let alt = kb_image_alt(5, None, &long);
        assert_eq!(alt.chars().count(), 40);
    }

    #[test]
    fn pick_page_image_requires_dct_and_min_side() {
        let jpeg = b"jpeg-bytes".to_vec();
        let icon = b"tiny".to_vec();
        let flat = b"flate".to_vec();
        let filters_jpg = vec!["DCTDecode".to_string()];
        let filters_flate = vec!["FlateDecode".to_string()];
        // 大图 JPEG 中选
        assert_eq!(
            pick_page_image(&[(&jpeg, 1600, 2200, &filters_jpg)]),
            Some(jpeg.as_slice())
        );
        // 太小 / 非 DCTDecode 都被过滤
        assert_eq!(pick_page_image(&[(&icon, 64, 64, &filters_jpg)]), None);
        assert_eq!(pick_page_image(&[(&flat, 1600, 2200, &filters_flate)]), None);
        // 多图取面积最大
        let big = b"big".to_vec();
        assert_eq!(
            pick_page_image(&[(&jpeg, 800, 800, &filters_jpg), (&big, 2000, 2000, &filters_jpg)]),
            Some(big.as_slice())
        );
        // 混合滤镜链（DCT + post）仍接受
        let mixed = vec!["DCTDecode".to_string(), "ASCII85Decode".to_string()];
        assert_eq!(pick_page_image(&[(&jpeg, 800, 800, &mixed)]), Some(jpeg.as_slice()));
    }

    #[test]
    fn pages_to_markdown_numbers_and_flags_failures() {
        let md = pages_to_markdown(&[
            (1, Ok("第一页文字".to_string())),
            (2, Err("HTTP 500".to_string())),
        ]);
        assert!(md.contains("## 第 1 页"), "{md}");
        assert!(md.contains("第一页文字"), "{md}");
        assert!(md.contains("## 第 2 页"), "{md}");
        assert!(md.contains("本页视觉转写失败：HTTP 500"), "{md}");
    }

    #[test]
    fn all_pages_failed_carries_first_reason() {
        let pages = vec![
            (1, Err("超时".to_string())),
            (2, Err("HTTP 400".to_string())),
        ];
        let summary = all_pages_failed(&pages).expect("应有总结");
        assert!(summary.contains("全部 2 页") && summary.contains("超时"), "{summary}");
        // 有一页成功 → 不判全败
        assert!(all_pages_failed(&[(1, Err("x".to_string())), (2, Ok("文".to_string()))]).is_none());
        assert!(all_pages_failed(&[]).is_none());
    }

    #[test]
    fn vision_prompt_routes_by_kind() {
        assert!(vision_prompt("ocr").contains("识别"));
        assert!(vision_prompt("vlm").contains("Markdown"));
    }

    #[test]
    fn ocr_reference_wraps_truncates_and_skips_empty() {
        let wrapped = wrap_with_ocr_reference(IMAGE_VLM_PROMPT, "第一行\n\n第二行");
        assert!(wrapped.starts_with(IMAGE_VLM_PROMPT), "{wrapped}");
        assert!(wrapped.contains("【OCR 参考文本】"), "{wrapped}");
        assert!(wrapped.contains("第一行\n第二行"), "OCR 空行应压缩：{wrapped}");
        assert!(wrapped.contains("以图片为准"), "{wrapped}");

        // 空 OCR → 原样返回基础提示词（VLM 单独跑）
        assert_eq!(wrap_with_ocr_reference(IMAGE_VLM_PROMPT, " \n\n "), IMAGE_VLM_PROMPT);

        // 超长 OCR 截断到上限并标注
        let long = "甲".repeat(IMAGE_OCR_REFERENCE_MAX_CHARS + 50);
        let wrapped = wrap_with_ocr_reference(VLM_PROMPT, &long);
        assert!(wrapped.contains("（截断）"), "应标注截断");
        let reference = wrapped.split("【OCR 参考文本】\n").nth(1).unwrap();
        assert_eq!(reference.chars().count(), IMAGE_OCR_REFERENCE_MAX_CHARS);
    }

    #[test]
    fn clean_image_reading_compacts_and_clamps() {
        // 空行压缩、首尾空行删除；表格 / 列表连续行保留
        let cleaned = clean_image_reading(
            "\n\n## 图表\n\n| 指标 | 值 |\n| --- | --- |\n| A | 1 |\n\n- 节点一\n- 节点二\n\n",
            IMAGE_INTERPRETATION_MAX_CHARS,
        );
        assert_eq!(cleaned, "## 图表\n| 指标 | 值 |\n| --- | --- |\n| A | 1 |\n- 节点一\n- 节点二");
        assert!(!cleaned.contains("\n\n"), "块内不得有空行");

        // 超限截断：总字符数不超过上限且带「（截断）」
        let long = "乙".repeat(IMAGE_INTERPRETATION_MAX_CHARS + 10);
        let clamped = clean_image_reading(&long, IMAGE_INTERPRETATION_MAX_CHARS);
        assert_eq!(clamped.chars().count(), IMAGE_INTERPRETATION_MAX_CHARS);
        assert!(clamped.ends_with("（截断）"), "{clamped}");
        assert_eq!(clean_image_reading("   \n\n  ", 10), "");
    }

    /// JPEG SOF 帧解析 → (width, height)。夹具生成用：PDF 图像字典的宽高必须
    /// 与 JPEG 实际数据一致，否则渲染器按元数据拉伸 / 裁切出畸形画面。
    pub fn jpeg_size(bytes: &[u8]) -> Option<(i64, i64)> {
        if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
            return None;
        }
        let mut i = 2;
        while i + 9 < bytes.len() {
            if bytes[i] != 0xFF {
                i += 1;
                continue;
            }
            let marker = bytes[i + 1];
            // SOF0/1/2、SOF5-7、SOF9-12、SOF13-15：渐进式 / 无损变体同样带尺寸帧
            if matches!(marker, 0xC0..=0xC2 | 0xC5..=0xC7 | 0xC9..=0xCC | 0xCD..=0xCF) {
                let h = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as i64;
                let w = u16::from_be_bytes([bytes[i + 7], bytes[i + 8]]) as i64;
                return if w > 0 && h > 0 { Some((w, h)) } else { None };
            }
            // 无长度字段 marker（填充 / RST / SOI）跳过 2 字节，其余按段长前进
            if marker == 0x00 || marker == 0x01 || matches!(marker, 0xD0..=0xD9) {
                i += 2;
            } else {
                i += 2 + u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
            }
        }
        None
    }

    #[test]
    fn jpeg_size_parses_sof_frame() {
        // SOI + APP0（带段长）+ SOF0（高 420 · 宽 900）
        let mut bytes: Vec<u8> = vec![0xFF, 0xD8];
        bytes.extend_from_slice(&[0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00]);
        bytes.extend_from_slice(&[
            0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x01, 0xA4, 0x03, 0x84, 0x03, 0x01, 0x11,
        ]);
        assert_eq!(jpeg_size(&bytes), Some((900, 420)));
        // 非 JPEG / 无 SOF → None
        assert_eq!(jpeg_size(&[0xFF, 0xD9]), None);
        assert_eq!(jpeg_size(&[0x89, 0x50, 0x4E, 0x47]), None);
    }

    /// A-02 验收资产生成（本机手动跑）：把真实 JPEG 嵌成两页「扫描 PDF」，
    /// 供 GUI 导入验证逐页转写。环境变量 `SANCTUM_SCAN_JPEG` 指定源图，
    /// `SANCTUM_SCAN_OUT` 指定输出；跑完用 pdf_page_jpegs 反向校验。
    /// 页结构完整（MediaBox + Contents 绘制指令 + Parent），标准渲染器可见内容；
    /// 页面纵横比按源图缩放，避免拉伸变形。
    /// `cargo test -- --ignored scan_pdf_fixture`
    #[test]
    #[ignore]
    fn e2e_scan_pdf_fixture() {
        use lopdf::{Dictionary as Dict, Object, Stream};
        let jpeg_path = std::path::PathBuf::from(
            std::env::var("SANCTUM_SCAN_JPEG").expect("需要 SANCTUM_SCAN_JPEG"),
        );
        let out_path = std::path::PathBuf::from(
            std::env::var("SANCTUM_SCAN_OUT").expect("需要 SANCTUM_SCAN_OUT"),
        );
        let bytes = std::fs::read(&jpeg_path).expect("读取源 JPEG");
        let (iw, ih) = jpeg_size(&bytes).expect("解析源 JPEG 尺寸失败");
        // 页面尺寸：长边贴 A4（595×842pt 量级），按源图纵横比缩放
        let (pw, ph) = if iw >= ih {
            (595, (595 * ih / iw).max(1))
        } else {
            ((842 * iw / ih).max(1), 842)
        };
        let mut doc = lopdf::Document::new();
        let make_img = |doc: &mut lopdf::Document| {
            doc.add_object(Object::Stream(Stream::new(
                Dict::from_iter([
                    ("Type", Object::Name(b"XObject".to_vec())),
                    ("Subtype", Object::Name(b"Image".to_vec())),
                    ("Width", Object::Integer(iw)),
                    ("Height", Object::Integer(ih)),
                    ("ColorSpace", Object::Name(b"DeviceRGB".to_vec())),
                    ("BitsPerComponent", Object::Integer(8)),
                    ("Filter", Object::Name(b"DCTDecode".to_vec())),
                ]),
                bytes.clone(),
            )))
        };
        let img1 = make_img(&mut doc);
        let img2 = make_img(&mut doc);
        // 内容流：把 Im0 缩放铺满整页绘制（q/cm/Do/Q）。缺了它页面只是
        // 「携带未引用资源」——任何标准渲染器都显示空白（2026-12-17 验收
        // 反馈：旧夹具缺 Contents/MediaBox，WebView2 / Acrobat 打开全白）
        let content_stream = |doc: &mut lopdf::Document| {
            let ops = format!("q {pw} 0 0 {ph} 0 0 cm /Im0 Do Q");
            doc.add_object(Object::Stream(Stream::new(Dict::new(), ops.into_bytes())))
        };
        let page = |doc: &mut lopdf::Document, img: lopdf::ObjectId| {
            let contents = content_stream(doc);
            doc.add_object(Object::Dictionary(Dict::from_iter([
                ("Type", Object::Name(b"Page".to_vec())),
                (
                    "MediaBox",
                    Object::Array(vec![
                        Object::Integer(0),
                        Object::Integer(0),
                        Object::Integer(pw),
                        Object::Integer(ph),
                    ]),
                ),
                ("Contents", Object::Reference(contents)),
                (
                    "Resources",
                    Object::Dictionary(Dict::from_iter([(
                        "XObject",
                        Object::Dictionary(Dict::from_iter([("Im0", Object::Reference(img))])),
                    )])),
                ),
            ])))
        };
        let p1 = page(&mut doc, img1);
        let p2 = page(&mut doc, img2);
        let pages = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Pages".to_vec())),
            ("Kids", Object::Array(vec![Object::Reference(p1), Object::Reference(p2)])),
            ("Count", Object::Integer(2)),
        ])));
        // 页回指父节点（真实扫描器输出形态；lopdf 的 get_pages 经 Kids 亦可命中）
        for id in [p1, p2] {
            if let Ok(Object::Dictionary(dict)) = doc.get_object_mut(id) {
                dict.set("Parent", Object::Reference(pages));
            }
        }
        let catalog = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Catalog".to_vec())),
            ("Pages", Object::Reference(pages)),
        ])));
        doc.trailer.set("Root", Object::Reference(catalog));
        doc.save(&out_path).expect("写出扫描 PDF 夹具");
        // 反向校验：两页都能提取出与源一致的 DCTDecode 图
        let pages = pdf_page_jpegs(&out_path).expect("解析夹具");
        assert_eq!(pages.len(), 2);
        for (number, image) in &pages {
            let (_, extracted) = image.as_ref().unwrap_or_else(|| panic!("页 {number} 无图"));
            assert_eq!(extracted, &bytes);
        }
    }

    /// 回归（2026-12-17 真实缺陷）：pdf_extract 对缺 MediaBox 的纯图扫描 PDF
    /// 直接 panic（pdf-extract 0.12.1 内部 unwrap MediaBox）——panic 发生在
    /// async 管线任务里会静默炸死整轮处理（步骤条永远 running、失败收口与
    /// 落库全不执行）。pdf_to_text 必须把它转成 Err，由视觉转写兜底。
    #[test]
    fn pdf_to_text_survives_scanned_pdf_without_mediabox() {
        use lopdf::{Dictionary as Dict, Object, Stream};
        let page_jpeg: Vec<u8> = vec![0xFFu8, 0xD8, 0xFF, 0xE0].into_iter().chain(0..100u8).collect();
        let mut doc = lopdf::Document::new();
        let img = doc.add_object(Object::Stream(Stream::new(
            Dict::from_iter([
                ("Type", Object::Name(b"XObject".to_vec())),
                ("Subtype", Object::Name(b"Image".to_vec())),
                ("Width", Object::Integer(1654)),
                ("Height", Object::Integer(2339)),
                ("ColorSpace", Object::Name(b"DeviceRGB".to_vec())),
                ("BitsPerComponent", Object::Integer(8)),
                ("Filter", Object::Name(b"DCTDecode".to_vec())),
            ]),
            page_jpeg,
        )));
        let page = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Page".to_vec())),
            (
                "Resources",
                Object::Dictionary(Dict::from_iter([(
                    "XObject",
                    Object::Dictionary(Dict::from_iter([("Im0", Object::Reference(img))])),
                )])),
            ),
        ])));
        let pages = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Pages".to_vec())),
            ("Kids", Object::Array(vec![Object::Reference(page)])),
            ("Count", Object::Integer(1)),
        ])));
        let catalog = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Catalog".to_vec())),
            ("Pages", Object::Reference(pages)),
        ])));
        doc.trailer.set("Root", Object::Reference(catalog));
        let path = std::env::temp_dir().join("sanctum-pdf-no-mediabox.pdf");
        doc.save(&path).expect("写出缺 MediaBox 的扫描 PDF 夹具");
        // 守护的本质属性：不 panic（返回 Ok/Err 皆可，由视觉路径兜底定性）
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| pdf_to_text(&path)));
        assert!(outcome.is_ok(), "pdf_to_text 不应让 panic 穿透");
        let _ = std::fs::remove_file(&path);
    }

    /// 用 lopdf 程序化构造「扫描 PDF」夹具：
    /// 页 1 = 整页 JPEG（另有小图标干扰）、页 2 = 仅 FlateDecode 图
    #[test]
    fn pdf_page_jpegs_extracts_full_page_dct_images() {
        use lopdf::{Dictionary as Dict, Object, Stream};
        let page_jpeg = vec![0xFFu8, 0xD8, 0xFF, 0xE0].into_iter().chain(0..100u8).collect::<Vec<u8>>();
        let icon_jpeg: Vec<u8> = vec![0xFF, 0xD8, 0xFF, 0xE0];
        let doc_blob: Vec<u8> = vec![1u8; 50];

        let mut doc = lopdf::Document::new();
        let img_big = doc.add_object(Object::Stream(Stream::new(
            Dict::from_iter([
                ("Type", Object::Name(b"XObject".to_vec())),
                ("Subtype", Object::Name(b"Image".to_vec())),
                ("Width", Object::Integer(1654)),
                ("Height", Object::Integer(2339)),
                ("ColorSpace", Object::Name(b"DeviceRGB".to_vec())),
                ("BitsPerComponent", Object::Integer(8)),
                ("Filter", Object::Name(b"DCTDecode".to_vec())),
            ]),
            page_jpeg.clone(),
        )));
        let img_icon = doc.add_object(Object::Stream(Stream::new(
            Dict::from_iter([
                ("Type", Object::Name(b"XObject".to_vec())),
                ("Subtype", Object::Name(b"Image".to_vec())),
                ("Width", Object::Integer(48)),
                ("Height", Object::Integer(48)),
                ("Filter", Object::Name(b"DCTDecode".to_vec())),
            ]),
            icon_jpeg,
        )));
        let img_flate = doc.add_object(Object::Stream(Stream::new(
            Dict::from_iter([
                ("Type", Object::Name(b"XObject".to_vec())),
                ("Subtype", Object::Name(b"Image".to_vec())),
                ("Width", Object::Integer(1600)),
                ("Height", Object::Integer(2300)),
                ("Filter", Object::Name(b"FlateDecode".to_vec())),
            ]),
            doc_blob,
        )));
        let page1 = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Page".to_vec())),
            (
                "Resources",
                Object::Dictionary(Dict::from_iter([(
                    "XObject",
                    Object::Dictionary(Dict::from_iter([
                        ("Im0", Object::Reference(img_big)),
                        ("Im1", Object::Reference(img_icon)),
                    ])),
                )])),
            ),
        ])));
        let page2 = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Page".to_vec())),
            (
                "Resources",
                Object::Dictionary(Dict::from_iter([(
                    "XObject",
                    Object::Dictionary(Dict::from_iter([("Im0", Object::Reference(img_flate))])),
                )])),
            ),
        ])));
        let pages = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Pages".to_vec())),
            ("Kids", Object::Array(vec![Object::Reference(page1), Object::Reference(page2)])),
            ("Count", Object::Integer(2)),
        ])));
        let catalog = doc.add_object(Object::Dictionary(Dict::from_iter([
            ("Type", Object::Name(b"Catalog".to_vec())),
            ("Pages", Object::Reference(pages)),
        ])));
        doc.trailer.set("Root", Object::Reference(catalog));

        let path = std::env::temp_dir().join(format!(
            "sanctum-vision-fixture-{}-{}.pdf",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        doc.save(&path).expect("保存夹具 PDF");
        let result = pdf_page_jpegs(&path).expect("解析夹具");
        let _ = std::fs::remove_file(&path);

        assert_eq!(result.len(), 2);
        let (number, image) = &result[0];
        assert_eq!(*number, 1);
        let (mime, bytes) = image.as_ref().expect("页 1 应有整页 JPEG");
        assert_eq!(mime, "image/jpeg");
        assert_eq!(bytes, &page_jpeg, "应选大图而非图标");
        assert!(result[1].1.is_none(), "页 2 只有 FlateDecode，应跳过");
    }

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

    fn pdf_outline(page: usize, title: &str) -> PdfOutlineEntry {
        PdfOutlineEntry {
            page,
            level: 0,
            title: title.to_string(),
            path: title.to_string(),
        }
    }

    /// A-08：多页 PDF 的章节线索与页码同时进入分段 / 子切片标题。
    #[test]
    fn pdf_page_and_chapter_survive_chunking() {
        let doc = PdfDocument {
            pages: vec![
                PdfPage { number: 1, text: "第一章正文。".repeat(40) },
                PdfPage { number: 2, text: "第一章续页。".repeat(40) },
                PdfPage { number: 3, text: "第二章正文。".repeat(40) },
            ],
            outline: vec![pdf_outline(1, "第一章 概述"), pdf_outline(3, "第二章 方法")],
        };
        let segments = chunk_text(&doc.compose_markdown(), 120, 60);
        let titles: Vec<String> = segments
            .iter()
            .flat_map(|segment| {
                std::iter::once(segment.title.clone())
                    .chain(segment.children.iter().map(|child| child.title.clone()))
            })
            .collect();
        assert!(
            titles.iter().any(|title| title.contains("第一章") && title.contains("第 1 页")),
            "缺少第 1 页章节标题：{titles:?}"
        );
        assert!(
            titles.iter().any(|title| title.contains("第一章") && title.contains("第 2 页")),
            "页内无新书签应沿用上一节：{titles:?}"
        );
        assert!(
            titles.iter().any(|title| title.contains("第二章") && title.contains("第 3 页")),
            "缺少第 3 页章节标题：{titles:?}"
        );
    }

    /// 长页产生「（续 N）」时页码仍在标题尾段，不被 clamp 裁掉。
    #[test]
    fn pdf_page_number_survives_continuation_titles() {
        let doc = PdfDocument {
            pages: vec![
                PdfPage { number: 1, text: "封面。".to_string() },
                PdfPage { number: 2, text: "长正文。".repeat(300) },
            ],
            outline: vec![pdf_outline(1, "第一章 概述")],
        };
        let segments = chunk_text(&doc.compose_markdown(), 40, 32);
        let titles: Vec<String> = segments
            .iter()
            .flat_map(|segment| segment.children.iter().map(|child| child.title.clone()))
            .collect();
        assert!(
            titles.iter().any(|title| title.contains("第 2 页") && title.contains("续")),
            "续段标题应保留页码：{titles:?}"
        );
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
    fn derive_title_from_content_skips_image_placeholders() {
        // 占位符行不是可读标题：整块只有图片时用 alt 兜底
        assert_eq!(
            derive_title_from_content("![图 2 · 第 3 页 · 销售趋势](kbimg:doc-1/img-b.png)"),
            Some("图 2 · 第 3 页 · 销售趋势".to_string())
        );
        // 图片 + 解读：图片行跳过，取解读行（不含 kbimg URL）
        let title = derive_title_from_content(
            "![图 2](kbimg:doc-1/img-b.png)\n图片解读：本图展示季度销售趋势。后续内容。",
        )
        .expect("解读行标题");
        assert!(title.starts_with("图片解读："), "{title}");
        assert!(!title.contains("kbimg:"), "{title}");
        // 空 alt 不产生空标题：回退 None
        assert_eq!(derive_title_from_content("![](kbimg:doc-1/img-b.png)"), None);
    }

    /// 图片处理阶段 3：图片块（占位符 + 紧邻解读）原子切片——块内不出现空行，
    /// 超过 child_max / parent_max 也不按句拆分。
    #[test]
    fn chunk_text_keeps_image_block_atomic() {
        let text = "# 架构\n\n![图 1 · 架构图](kbimg:doc-1/img-a.png)\n图片解读：整体架构说明。\n## 存储\n\n正文";
        let segments = chunk_text(text, 1024, 32);
        let child = segments
            .iter()
            .flat_map(|segment| &segment.children)
            .find(|child| child.content.contains("kbimg:"))
            .expect("图片子切片");
        assert!(child.content.starts_with("![图 1"), "{}", child.content);
        assert!(child.content.contains("图片解读：整体架构说明"), "{}", child.content);
        assert_eq!(child.title, "架构");

        // 超限：长解读含大量句边界，仍必须整块保留
        let reading = "这是很长的一句话。".repeat(120);
        let text = format!("# 超限\n\n![图 2](kbimg:doc-1/img-b.png)\n图片解读：{reading}");
        let segments = chunk_text(&text, 64, 32);
        let child = segments
            .iter()
            .flat_map(|segment| &segment.children)
            .find(|child| child.content.contains("kbimg:"))
            .expect("超限图片子切片");
        assert!(child.content.contains(&reading), "图片块不得按句拆分");
        assert_eq!(
            child.content.lines().filter(|line| line.starts_with("图片解读：")).count(),
            1,
            "{}",
            child.content
        );
    }

    /// 图片处理阶段 3：仅图片的默认节段标题取 alt；子切片标题同样可读。
    #[test]
    fn chunk_text_uses_alt_for_image_only_sections() {
        let text = "![图 2 · 第 3 页 · 销售趋势](kbimg:doc-1/img-b.png)";
        let segments = chunk_text(text, 1024, 256);
        assert_eq!(segments.len(), 1);
        assert_eq!(segments[0].title, "图 2 · 第 3 页 · 销售趋势");
        assert_eq!(segments[0].children[0].title, "图 2 · 第 3 页 · 销售趋势");
    }

    #[test]
    fn make_child_titles_image_blocks() {
        let child = make_child("![图 2 · 芯片架构](kbimg:doc-1/img-b.png)\n图片解读：本图展示芯片架构。");
        assert_eq!(child.title, "图 2 · 芯片架构");
        // alt 为空：取「图片解读：」后首句
        let child = make_child("![](kbimg:doc-1/img-b.png)\n图片解读：本图展示芯片架构。后续内容。");
        assert_eq!(child.title, "本图展示芯片架构");
        // alt 与解读都为空：用「图片」兜底，绝不把占位符 URL 当标题
        let child = make_child("![](kbimg:doc-1/img-b.png)");
        assert_eq!(child.title, "图片");
        // 超长 alt 截断 24 字并加省略号
        let long_alt = "长".repeat(40);
        let child = make_child(&format!("![{long_alt}](kbimg:doc-1/img-c.png)"));
        assert_eq!(child.title.chars().count(), DERIVED_TITLE_MAX_CHARS + 1);
        assert!(child.title.ends_with('…'));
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
    fn chunk_text_keeps_table_rows_whole_and_repeats_header() {
        // 红线回归（2026-12-17）：大表格行不得被拦腰切断、数字不得按小数点
        // 切开、每个含表格行的分段与子切片都必须自带表头
        let mut text = String::from("## 费用明细\n\n| 名称 | 单价 | 数量 |\n| --- | --- | --- |\n");
        for i in 0..40 {
            text.push_str(&format!("| 物料{i:03}号 | {}.{} | {} |\n", i, (i * 7) % 100, i * 3));
        }
        let segments = chunk_text(&text, 160, 80);
        assert!(segments.len() >= 3, "大表应拆出多个分段，实际 {}", segments.len());
        let check_rows = |content: &str, where_: &str| {
            let rows: Vec<&str> = content
                .lines()
                .map(str::trim)
                .filter(|l| l.starts_with('|'))
                .collect();
            assert!(!rows.is_empty(), "{where_} 应含表格行");
            // ① 行完整：每个管道行以 | 收尾——小数被切开（"…3." / "14…"）
            //    必然导致某行不以 | 结尾，此处一并覆盖数字完整性检查
            for row in &rows {
                assert!(row.ends_with('|'), "{where_} 行被切断：{row}");
            }
            // ② 表头自带：首个表格行必须是表头行
            assert!(
                rows[0].contains("名称") && rows[1].contains("---"),
                "{where_} 缺表头：首行 {:?}",
                rows[0]
            );
        };
        for segment in &segments {
            check_rows(&segment.content, "分段");
            for child in &segment.children {
                check_rows(&child.content, "子切片");
            }
        }
        // 数据行不丢失：40 行全部保留（表头重复不计）
        let data_rows = segments
            .iter()
            .flat_map(|s| s.content.lines())
            .map(str::trim)
            .filter(|l| l.starts_with("| 物料"))
            .count();
        assert_eq!(data_rows, 40, "数据行必须完整且不重复");
    }

    #[test]
    fn split_long_paragraph_protects_decimal_numbers() {
        // 数字守卫：小数 / 千分位中间的 . , 不算句边界
        let paragraph = "测量结果为 3.14，误差 1,234.56。".repeat(12);
        let pieces = split_long_paragraph(&paragraph, 40);
        assert!(pieces.len() >= 2, "应切出多片");
        for piece in &pieces {
            if piece.contains("3.") {
                assert!(piece.contains("3.14"), "小数被切断：{piece}");
            }
            if piece.contains("1,") {
                assert!(piece.contains("1,234.56"), "千分位被切断：{piece}");
            }
        }
    }

    /// A-23：多级表头（大类行 + 子表头行 + 分隔行）整体随每个行组单元重复
    #[test]
    fn split_table_block_repeats_multirow_header() {
        let block = "| 大类 | 大类 | 值 |\n| 名称 | 规格 | 数量 |\n| --- | --- | --- |\n\
| 物料甲 | 规格型号AAA | 100 |\n| 物料乙 | 规格型号BBB | 200 |\n| 物料丙 | 规格型号CCC | 300 |\n| 物料丁 | 规格型号DDD | 400 |";
        let units = split_table_block(block, 48).expect("应识别为表格块");
        assert!(units.len() >= 2, "应拆出多个行组单元，实际 {}", units.len());
        for unit in &units {
            assert!(unit.contains("| 大类 | 大类 | 值 |"), "多级表头首行应整体重复：{unit}");
            assert!(unit.contains("| 名称 | 规格 | 数量 |"), "二级表头缺失：{unit}");
            assert!(unit.contains("| --- | --- | --- |"), "分隔行缺失：{unit}");
        }
    }

    /// A-23：html 表格 → 行矩阵（colspan 补空列、rowspan 值延续后续行）
    #[test]
    fn html_table_rows_handles_colspan_rowspan() {
        let html = r#"<table>
<tr><th rowspan="2">箱体</th><th>型号</th><th>重量</th></tr>
<tr><td>CB001</td><td>100kg</td></tr>
<tr><td>设备</td><td colspan="2">DV001 配置组</td></tr>
</table>"#;
        let rows = html_table_rows(html);
        assert_eq!(rows[0], vec!["箱体".to_string(), "型号".to_string(), "重量".to_string()]);
        assert_eq!(
            rows[1],
            vec!["箱体".to_string(), "CB001".to_string(), "100kg".to_string()],
            "rowspan 延续值应填入下一行同列"
        );
        assert_eq!(
            rows[2],
            vec!["设备".to_string(), "DV001 配置组".to_string(), String::new()],
            "colspan 应补空列对齐"
        );
    }

    /// A-23 端到端（用户截图场景）：投影层输出的「**标题** + 多级表头 + 大表」
    /// 经 chunk_text 后——标题不进表格、每个分段/子切片的表头是真实表头
    #[test]
    fn chunk_text_order_tracking_title_not_as_header() {
        let mut text = String::from(
            "# 订单跟踪\n\n**订单跟踪表**\n\n| 序号 | 客户名称 | 金额 |\n| --- | --- | --- |\n",
        );
        for i in 0..30 {
            text.push_str(&format!("| {i} | 客户{i} | {}.{} |\n", i, i * 3 % 10));
        }
        let segments = chunk_text(&text, 140, 70);
        assert!(segments.len() >= 2, "大表应跨多分段");
        for segment in &segments {
            let rows: Vec<&str> = segment
                .content
                .lines()
                .map(str::trim)
                .filter(|l| l.starts_with('|'))
                .collect();
            if rows.is_empty() {
                continue;
            }
            assert_eq!(rows[0], "| 序号 | 客户名称 | 金额 |", "真实表头必须领衔：{:?}", &rows[0..2.min(rows.len())]);
            assert!(!segment.content.contains("| **订单跟踪表** |"), "标题不得混入表格行");
            for child in &segment.children {
                let first = child.content.lines().map(str::trim).find(|l| l.starts_with('|'));
                assert_eq!(first, Some("| 序号 | 客户名称 | 金额 |"), "子切片表头异常：{:?}", child.content);
            }
        }
    }

    #[test]
    fn split_long_paragraph_table_lines_atomic() {
        // 表格段落硬切兜底：只在行边界切，行内绝不切
        let rows: Vec<String> = (0..20)
            .map(|i| format!("| 数据行{i:02} | 值{}.{} | 说明内容较长用于触发超限切分 |", i, i * 3 % 10))
            .collect();
        let paragraph = format!("| 表头甲 | 表头乙 | 表头丙 |\n| --- | --- | --- |\n{}", rows.join("\n"));
        let pieces = split_long_paragraph(&paragraph, 60);
        assert!(pieces.len() >= 2, "应切出多片");
        for piece in &pieces {
            for line in piece.lines() {
                assert!(line.trim().ends_with('|'), "行被切断：{line}");
            }
        }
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

    /* ============ 图片位置 token 替换（图片处理阶段 1） ============ */

    use crate::doc::media::{build_image_token, find_image_token_spans, strip_image_tokens};

    fn block(doc_id: &str, image_id: &str, alt: &str) -> String {
        image_token::build_image_block(doc_id, image_id, alt).unwrap()
    }

    /// token 替换：仅 token 段原位落块；混合段落块挂段后；标题保持干净；
    /// 表格单元格降级「［图］」块挂表后；无映射 token 静默剥离
    #[test]
    fn replace_image_tokens_layouts() {
        let token = build_image_token("rId4");
        let resolved = |key: &str| -> Option<image_token::TokenValue> {
            match key {
                "rId4" => Some(image_token::TokenValue::Block(block("doc-1", "img-a.png", "图 1"))),
                "rId5" => Some(image_token::TokenValue::Note("［图片未处理：编码暂不支持］".into())),
                _ => None,
            }
        };
        // 1) 仅 token 的段落：块原位（前后空行完整）
        let text = format!("前段\n\n{token}\n\n后段");
        let out = image_token::replace_image_tokens(&text, &resolved);
        assert_eq!(out, "前段\n\n![图 1](kbimg:doc-1/img-a.png)\n\n后段", "{out}");
        // 2) 混合段落：行内 token 剥离，块挂段后
        let text = format!("见图{token}说明");
        let out = image_token::replace_image_tokens(&text, &resolved);
        assert_eq!(out, "见图说明\n\n![图 1](kbimg:doc-1/img-a.png)", "{out}");
        // 3) 标题行：标题干净、块在标题后独立成段
        let text = format!("# 概述{token}\n\n正文");
        let out = image_token::replace_image_tokens(&text, &resolved);
        assert_eq!(out, "# 概述\n\n![图 1](kbimg:doc-1/img-a.png)\n\n正文", "{out}");
        // 4) 表格行：单元格降级「［图］」，块挂表后
        let text = format!("| 名称 | 图 |\n| --- | --- |\n| 甲 | {token} |");
        let out = image_token::replace_image_tokens(&text, &resolved);
        assert!(
            out.starts_with("| 名称 | 图 |\n| --- | --- |\n| 甲 | ［图］ |\n\n![图 1]"),
            "{out}"
        );
        // 5) 行内说明：token 原位替换为原因
        let note_token = build_image_token("rId5");
        let out = image_token::replace_image_tokens(&format!("徽标{note_token}"), &|key| {
            (key == "rId5").then(|| image_token::TokenValue::Note("［图片未处理：编码暂不支持］".into()))
        });
        assert_eq!(out, "徽标［图片未处理：编码暂不支持］", "{out}");
        // 6) 无映射 token：静默剥离（关闭图片 / 抽取失败路径）
        let text = format!("a{token}b\n\n{token}");
        let out = image_token::replace_image_tokens(&text, &|_| None);
        assert_eq!(out.trim(), "ab", "{out}");
        assert!(!out.contains('\u{1}'), "{out}");
        // 7) 组块：pdf 页 token → 多图按序展开
        let text = format!("正文\n\n{p}", p = build_image_token("p3"));
        let out = image_token::replace_image_tokens(&text, &|key| {
            (key == "p3").then(|| {
                image_token::TokenValue::Blocks(vec![
                    block("doc-1", "img-1.jpg", "图 1 · 第 3 页"),
                    block("doc-1", "img-2.png", "图 2 · 第 3 页"),
                ])
            })
        });
        assert!(out.contains("正文\n\n![图 1 · 第 3 页](kbimg:doc-1/img-1.jpg)\n\n![图 2 · 第 3 页](kbimg:doc-1/img-2.png)"), "{out}");
        // 8) 无 token 文本原样
        assert_eq!(
            image_token::replace_image_tokens("纯文本 ![x](https://a/b.png)", &resolved),
            "纯文本 ![x](https://a/b.png)"
        );
    }

    /// token 段落里的多 token 与空行归并；占位符块与切片识别契约（首行 ![）
    #[test]
    fn replace_image_tokens_multi_and_block_shape() {
        let tokens = format!(
            "{}{}",
            build_image_token("rId4"),
            build_image_token("rId9")
        );
        let out = image_token::replace_image_tokens(&tokens, &|key| {
            Some(image_token::TokenValue::Block(block("doc-1", &format!("img-{key}.png"), "图")))
        });
        let blocks: Vec<&str> = out.split("\n\n").collect();
        assert_eq!(blocks.len(), 2, "{out}");
        assert!(blocks[0].starts_with("![图](kbimg:doc-1/img-rId4.png)"));
        assert!(blocks[1].starts_with("![图](kbimg:doc-1/img-rId9.png)"));
        // 图片块首行即占位符（阶段 3 is_image_block 识别契约）
        let first_line = out.lines().next().unwrap();
        assert!(first_line.starts_with("!["));
    }

    /// 图片块 + 解读：占位符首行、解读紧邻、块内无空行、真实链接可解析
    #[test]
    fn image_block_with_reading_keeps_shape() {
        let with_reading = image_token::build_image_block_with_reading(
            "doc-1",
            "img-a.png",
            "图 1 · 架构图",
            Some("\n\n第一段\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n"),
        )
        .expect("块");
        let lines: Vec<&str> = with_reading.lines().collect();
        assert_eq!(lines[0], "![图 1 · 架构图](kbimg:doc-1/img-a.png)");
        assert_eq!(lines[1], "图片解读：第一段");
        assert!(with_reading.contains("| a | b |"), "{with_reading}");
        assert!(!with_reading.contains("\n\n"), "解读块内不得有空行：{with_reading}");
        let parsed = kb_image::parse_kb_image_ref(
            with_reading
                .split("](")
                .nth(1)
                .and_then(|tail| tail.split(')').next())
                .expect("链接"),
        )
        .expect("kbimg 解析");
        assert_eq!(parsed.doc_id, "doc-1");
        assert_eq!(parsed.image_id, "img-a.png");

        // 无解读 / 空解读：块只有占位符一行
        assert_eq!(
            image_token::build_image_block_with_reading("doc-1", "img-a.png", "图 1", None),
            Some("![图 1](kbimg:doc-1/img-a.png)".to_string())
        );
        assert_eq!(
            image_token::build_image_block_with_reading("doc-1", "img-a.png", "图 1", Some("\n\n")),
            Some("![图 1](kbimg:doc-1/img-a.png)".to_string())
        );
    }

    /// md/html 原文转换：只转换命中的 src，远程 / 非本地保留原样
    #[test]
    fn convert_md_image_spans_selects_local_resolved() {
        let text = "![本地](pic.png) 与 ![远程](https://a/b.png) 与 ![缺图](gone.png)";
        let resolved = ["pic.png", "gone.png"];
        let out = image_token::convert_md_image_spans(&text, &|src| resolved.contains(&src));
        // pic.png → token；远程未命中保留原样；gone.png 命中（复用判定由 kb 层做，
        // 这里只验证转换按 src 命中）
        assert!(out.contains(&build_image_token("pic.png")), "{out}");
        assert!(out.contains("![远程](https://a/b.png)"), "{out}");
        assert!(out.contains(&build_image_token("gone.png")), "{out}");
        // token 剥离后预览无控制字符
        assert!(!strip_image_tokens(&out).contains('\u{1}'));
    }

    /// HTML `<img>` → Markdown 行内图片（与 md 共用抽取路径）
    #[test]
    fn html_to_text_converts_img_tags() {
        let html = "<p>前文</p><img src=\"pic/a.png\" alt=\"架构图\"><p>后文</p>\
                    <img src='b.jpg'><img src=\"\"><img src=\"https://x/y.png\" alt=\"远程\">";
        let text = html_to_text(html);
        assert!(text.contains("![架构图](pic/a.png)"), "{text}");
        assert!(text.contains("![](b.jpg)"), "{text}"); // 空 alt 保留
        assert!(text.contains("![远程](https://x/y.png)"), "{text}");
        assert!(!text.contains("<img"), "{text}");
        // alt 的 ] 与换行被清洗（不破坏 Markdown 词法）
        let text = html_to_text("<img src=\"a.png\" alt=\"a]b
 c\">");
        assert!(text.contains("![a b c](a.png)"), "{text}");
    }

    /// XLSX 投影：每 sheet 节末带组 token（x{n}）
    #[test]
    fn xlsx_projection_appends_sheet_tokens() {
        let sheets = vec![
            crate::doc::Sheet {
                name: "库存".into(),
                rows: vec![vec!["名称".into(), "42".into()]],
                truncated: false,
            },
            crate::doc::Sheet {
                name: "销售".into(),
                rows: vec![vec!["月份".into()]],
                truncated: false,
            },
        ];
        let doc = crate::doc::DocContent {
            kind: "xlsx",
            blocks: Vec::new(),
            sheets,
            slides: Vec::new(),
            data_url: None,
            meta: crate::doc::DocMeta { pages: None, truncated: false },
        };
        // 投影逻辑与 extract_text 的 Xlsx 分支同构（逐 sheet 一节 + 节末组 token
        // + 文末游离组 token）
        let mut md = String::new();
        for (index, sheet) in doc.sheets.iter().enumerate() {
            md.push_str(&format!("# {}\n\n", sheet.name));
            let table = crate::doc::rows_to_markdown_table(&sheet.rows);
            if !table.is_empty() {
                md.push_str(table.trim_end());
                md.push_str("\n\n");
            }
            md.push_str(&crate::doc::media::build_image_token(&format!("x{}", index + 1)));
            md.push_str("\n\n");
        }
        md.push_str(&crate::doc::media::build_image_token("x0"));
        let spans = find_image_token_spans(&md);
        // 每 sheet 节末一个组 token + 文末游离组 token（x0 附录兜底）
        assert_eq!(
            spans.iter().map(|(_, _, key)| key.as_str()).collect::<Vec<_>>(),
            vec!["x1", "x2", "x0"],
            "每 sheet 节末一个组 token：{md}"
        );
        assert!(md.contains("# 库存"), "{md}");
        // 无游离图片时 x0 无映射值 → 替换阶段静默剥离
        let stripped = image_token::replace_image_tokens(&md, &|key| {
            (key == "x1").then(|| image_token::TokenValue::Blocks(vec!["![图](kbimg:d/i.png)".into()]))
        });
        assert!(!stripped.contains('\u{1}'), "{stripped}");
    }
}
