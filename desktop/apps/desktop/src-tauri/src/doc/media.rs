//! 文档内嵌图片统一抽取器（图片处理阶段 1）。
//!
//! 职责：按格式分派抽取（docx / pptx / xlsx / pdf / md / html / 独立图片），
//! 解码 / 转换（EMF/WMF/TIFF → PNG）、嗅探 MIME 与尺寸、SHA-256 哈希、规模过滤
//! （最小边长 / 单图字节 / 像素上限），以回调式接口逐张产出——正式摄入每抽到
//! 一张就落盘并 `doc_images` 收集行数据，避免多图字节同时驻留内存。
//!
//! 依赖方向：本模块**不依赖** `ingest`（`ingest` 已依赖 `doc`）；格式参数用
//! [`MediaFormat`]，由 `commands.rs` 调用侧从 `ingest::DocKind` 映射。
//! 占位符（`kbimg:`）与位置 token 的构建 / 解析在 `ingest::kb_image` /
//! `ingest::image_token`，本模块只产出图片资源与跳过原因。

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

use sha2::{Digest, Sha256};

use super::ooxml;
use crate::error::{AppError, AppResult};

/* ============ 类型 ============ */

/// 图片抽取的格式分派（与 `ingest::DocKind` 一一映射，由调用侧完成）。
/// LegacyOffice / Other 为契约完备性保留（doc::detect_format 同形），
/// 生产映射不会构造（DocKind::DocLegacy / File 无图片路径）。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaFormat {
    Docx,
    Pptx,
    Xlsx,
    Pdf,
    Md,
    Html,
    /// 独立图片文档（原件登记落盘；视觉转写仍在 kb 层现有路径）
    Image,
    /// 纯文本：无图片，恒空
    Txt,
    /// 旧版二进制 Office（.doc/.ppt）：无法解析
    LegacyOffice,
    Other,
}

/// 一张抽取成功的图片（字节已解码 / 转换到可落盘形态）
#[derive(Debug, Clone)]
pub struct ExtractedImage {
    /// 原始引用键：docx `rId` / pptx `s{n}:{rId}` / pdf `p{n}:{i}` / xlsx `x{n}:{i}` /
    /// md/html 原始 src。写入 `doc_images.source_key`，服务重处理缓存与诊断
    pub key: String,
    /// 已就绪的字节（JPEG 直存；EMF/WMF/TIFF 已转 PNG；PDF Flate 已组像素编码 PNG）
    pub bytes: Vec<u8>,
    /// 按字节嗅探的落盘 MIME（白名单：png/jpeg/gif/webp/bmp）
    pub mime: String,
    pub width: Option<i64>,
    pub height: Option<i64>,
    /// pdf 页码 / pptx 页序 / xlsx sheet 序（1 起）；docx / md/html 为空
    pub page_no: Option<usize>,
    /// 原始说明（docPr descr、cNvPr name/descr、锚点描述、md alt），可为空
    pub alt: String,
    /// 文档内出现顺序（0 起，抽取器按文档序产出；诊断用，kb 层以 seq 为准）
    #[allow(dead_code)]
    pub order: usize,
}

/// 一张被跳过的图片（解码失败 / 格式不支持 / 规模过滤 / 超上限）
#[derive(Debug, Clone)]
pub struct SkippedImage {
    pub key: String,
    pub page_no: Option<usize>,
    /// 可读原因（写入步骤 detail 汇总）
    pub reason: String,
    /// 是否在正文标注：格式不支持 / 解码失败为 true；图标过滤等静默跳过为 false
    pub annotate: bool,
}

/// 抽取参数（来自 `DocImageConfig` 与送模上限常量）
#[derive(Debug, Clone)]
pub struct ExtractOptions {
    /// 最小边长 px（小于视为图标 / 印章，静默跳过）
    pub min_side: i64,
    /// 每文档最多上限（超出不抽取，正文说明「已达每文档图片上限」）
    pub max_per_doc: usize,
    /// 单图字节上限（超限跳过）
    pub max_bytes: usize,
    /// EMF/WMF/TIFF → PNG 转换开关（Windows GDI+）
    pub convert_vectors: bool,
    /// pdf 近整页背景判定用：页号 → 页文本字符数（其他格式为空）
    pub page_text_chars: Vec<(usize, usize)>,
}

impl Default for ExtractOptions {
    fn default() -> Self {
        Self {
            min_side: 120,
            max_per_doc: 40,
            max_bytes: 8 * 1024 * 1024,
            convert_vectors: true,
            page_text_chars: Vec::new(),
        }
    }
}

/// 单文档图片规模上限（异常大图保护：> 1600 万像素跳过）
const MAX_PIXELS: i64 = 16_000_000;
/// pdf 近整页背景判定：面积阈值（> 200 万像素）
const PDF_FULLPAGE_MIN_PIXELS: i64 = 2_000_000;
/// pdf 近整页背景判定：页文本字符阈值（> 200 字视为有文本层的背景图）
const PDF_FULLPAGE_MIN_TEXT: usize = 200;

/* ============ 位置 token（doc 层写入，ingest 层解析替换） ============ */

/// 位置 token 的围栏字符（`\u{1}` 控制字符）：`IMG:<key>` 的唯一分隔，
/// 正文与表格投影不会产生该字符，可安全扫描。格式为阶段 0 定死的协议。
pub const IMAGE_TOKEN_MARK: char = '\u{1}';

/// 构建位置 token（`<\u{1}>IMG:<key><\u{1}>`）。key 由抽取器与解析器共用同一
/// 命名规则（rId / `s{n}:{rId}` / `p{n}` / `p{n}:{i}` / `x{n}:{i}` / md src）。
pub fn build_image_token(key: &str) -> String {
    format!("{IMAGE_TOKEN_MARK}IMG:{key}{IMAGE_TOKEN_MARK}")
}

/// 扫描文本中的位置 token：(起止字节, key)。key 内不允许出现围栏字符
/// （首个围栏即结束），多余内容不会误并。
pub fn find_image_token_spans(text: &str) -> Vec<(usize, usize, String)> {
    let bytes = text.as_bytes();
    let mut spans = Vec::new();
    let mut cursor = 0usize;
    while let Some(offset) = bytes[cursor..].iter().position(|b| *b == IMAGE_TOKEN_MARK as u8) {
        let start = cursor + offset;
        let Some(length) = bytes[start + 1..].iter().position(|b| *b == IMAGE_TOKEN_MARK as u8) else {
            break;
        };
        let end = start + length + 2;
        let key = text[start + 1..end - 1]
            .strip_prefix("IMG:")
            .unwrap_or("")
            .to_string();
        if !key.is_empty() {
            spans.push((start, end, key));
        }
        cursor = end;
    }
    spans
}

/// 剥离全部位置 token（imageEnabled=false / 抽取失败时正文清理，避免控制字符外泄）
pub fn strip_image_tokens(text: &str) -> String {
    let spans = find_image_token_spans(text);
    if spans.is_empty() {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    for (start, end, _) in spans {
        out.push_str(&text[cursor..start]);
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}

/* ============ 回调出口 ============ */

/// 抽取出口：每抽到一张 / 跳过一张回调一次（kb 层收集器实现落盘与去重；
/// 测试用 [`CollectSink`] 收集）
pub trait MediaSink {
    fn on_image(&mut self, image: ExtractedImage);
    fn on_skip(&mut self, skip: SkippedImage);
}

/// 收集式 sink（测试与小文档用；正式摄入走 kb 层的落盘收集器）
#[allow(dead_code)]
#[derive(Default)]
pub struct CollectSink {
    pub images: Vec<ExtractedImage>,
    pub skipped: Vec<SkippedImage>,
}
impl MediaSink for CollectSink {
    fn on_image(&mut self, image: ExtractedImage) {
        self.images.push(image);
    }
    fn on_skip(&mut self, skip: SkippedImage) {
        self.skipped.push(skip);
    }
}

/* ============ 入口 ============ */

/// 二进制格式抽取（docx/pptx/xlsx/pdf/独立图片）——回调式流式接口：
/// 每抽到一张立即回调（调用方落盘并释放字节），跳过的图片带原因回调。
/// 返回产出图片数（不含跳过）。Md/Html/Txt/LegacyOffice/Other 恒为空集
/// （md/html 走 [`extract_text_images`]，txt 无图片）。
pub fn for_each_media(
    path: &Path,
    format: MediaFormat,
    options: &ExtractOptions,
    sink: &mut dyn MediaSink,
) -> AppResult<usize> {
    match format {
        MediaFormat::Docx => docx_extract_images(path, options, sink),
        MediaFormat::Pptx => pptx_extract_images(path, options, sink),
        MediaFormat::Xlsx => xlsx_extract_images(path, options, sink),
        MediaFormat::Pdf => pdf_extract_images(path, options, sink),
        MediaFormat::Image => standalone_extract_image(path, options, sink),
        MediaFormat::Md | MediaFormat::Html | MediaFormat::Txt | MediaFormat::LegacyOffice
        | MediaFormat::Other => Ok(0),
    }
}

/// 收集式包装（测试与小文档用；正式摄入走 [`for_each_media`] 流式回调）
#[allow(dead_code)]
pub fn extract_media(
    path: &Path,
    format: MediaFormat,
    options: &ExtractOptions,
) -> AppResult<(Vec<ExtractedImage>, Vec<SkippedImage>)> {
    let mut sink = CollectSink::default();
    for_each_media(path, format, options, &mut sink)?;
    Ok((sink.images, sink.skipped))
}

/* ============ MIME 嗅探 / 尺寸解析 / 哈希 / 落盘 ============ */

/// 落盘 MIME 白名单（与 commands::DOC_IMAGE_MIMES、ingest::kb_image::KB_IMAGE_EXTS 同口径）
pub const STORE_MIMES: [&str; 5] = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"];

/// 字节嗅探落盘 MIME（magic bytes；白名单外返回 None——svg/emf/wmf/tiff 不直存）
pub fn sniff_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"BM") {
        return Some("image/bmp");
    }
    None
}

/// 落盘 MIME → 扩展名（jpeg 归一为 jpg，保证同哈希不因写法不同产生两条记录）
pub fn ext_for_mime(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        _ => "bin",
    }
}

/// 哈希 → image_id（`img-<sha256 前 16 位>.<ext>`；即文件名，id 自带扩展名）
pub fn image_id_for(sha256_hex: &str, mime: &str) -> String {
    let hash: String = sha256_hex.chars().take(16).collect();
    format!("img-{hash}.{}", ext_for_mime(mime))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// 从图片头解析尺寸（PNG IHDR / JPEG SOF / GIF LSD / BMP DIB / WebP），
/// 不引入重量级图像库。解析失败返回 None（不作为过滤依据，图片仍保留）。
pub fn image_dimensions(mime: &str, bytes: &[u8]) -> Option<(i64, i64)> {
    match mime {
        "image/png" => png_dimensions(bytes),
        "image/jpeg" => jpeg_dimensions(bytes),
        "image/gif" => gif_dimensions(bytes),
        "image/bmp" => bmp_dimensions(bytes),
        "image/webp" => webp_dimensions(bytes),
        _ => None,
    }
}

fn be16(bytes: &[u8], at: usize) -> Option<i64> {
    bytes
        .get(at..at + 2)
        .and_then(|s| <[u8; 2]>::try_from(s).ok())
        .map(|s| i64::from(u16::from_be_bytes(s)))
}

fn le32_be(bytes: &[u8], at: usize) -> Option<i64> {
    bytes
        .get(at..at + 4)
        .and_then(|s| <[u8; 4]>::try_from(s).ok())
        .map(|s| i64::from(u32::from_be_bytes(s)))
}

fn png_dimensions(bytes: &[u8]) -> Option<(i64, i64)> {
    // 8 字节签名 + 4 字节长度 + "IHDR" + 宽高（大端，第 16-24 字节）
    let (width, height) = (le32_be(bytes, 16)?, le32_be(bytes, 20)?);
    Some((width, height))
}

/// JPEG SOF 帧解析（SOF0-15 除 DHT/DAC；marker 段按长度推进）
fn jpeg_dimensions(bytes: &[u8]) -> Option<(i64, i64)> {
    if bytes.first() != Some(&0xff) || bytes.get(1) != Some(&0xd8) {
        return None;
    }
    let mut cursor = 2usize;
    while cursor + 4 <= bytes.len() {
        if bytes[cursor] != 0xff {
            cursor += 1;
            continue;
        }
        let marker = bytes[cursor + 1];
        if marker == 0xff {
            cursor += 1;
            continue;
        }
        let is_sof = (0xc0..=0xcf).contains(&marker) && !matches!(marker, 0xc4 | 0xc8 | 0xcc);
        if (0xd0..=0xd7).contains(&marker) || marker == 0x01 {
            cursor += 2;
            continue;
        }
        let length = be16(bytes, cursor + 2)? as usize;
        if is_sof {
            return Some((be16(bytes, cursor + 7)?, be16(bytes, cursor + 5)?));
        }
        cursor += 2 + length;
    }
    None
}

fn gif_dimensions(bytes: &[u8]) -> Option<(i64, i64)> {
    if bytes.len() < 10 {
        return None;
    }
    let width = i64::from(u16::from_le_bytes(bytes[6..8].try_into().ok()?));
    let height = i64::from(u16::from_le_bytes(bytes[8..10].try_into().ok()?));
    Some((width, height))
}

fn bmp_dimensions(bytes: &[u8]) -> Option<(i64, i64)> {
    // BITMAPINFOHEADER：14 字节文件头 + DIB 头前 8 字节（宽/高，小端有符号）
    if bytes.len() < 26 {
        return None;
    }
    let width = i32::from_le_bytes(bytes[18..22].try_into().ok()?).max(0) as i64;
    let height = i32::from_le_bytes(bytes[22..26].try_into().ok()?).max(0) as i64;
    Some((width, height))
}

fn webp_dimensions(bytes: &[u8]) -> Option<(i64, i64)> {
    if bytes.len() < 30 {
        return None;
    }
    match &bytes[12..16] {
        b"VP8X" => {
            let read24 = |at: usize| -> i64 {
                bytes[at] as i64 | ((bytes[at + 1] as i64) << 8) | ((bytes[at + 2] as i64) << 16)
            };
            Some((read24(24) + 1, read24(27) + 1))
        }
        b"VP8 " => {
            // 简单有损：帧头 0x9d 0x01 0x2a 后宽高各 14bit（小端）
            if bytes.len() >= 30 && bytes[23] == 0x9d && bytes[24] == 0x01 && bytes[25] == 0x2a {
                let width = i64::from(u16::from_le_bytes(bytes[26..28].try_into().ok()?) & 0x3fff);
                let height = i64::from(u16::from_le_bytes(bytes[28..30].try_into().ok()?) & 0x3fff);
                return Some((width, height));
            }
            None
        }
        _ => None,
    }
}

/// 原子写入图片文件：先写临时文件再 rename；同名文件已存在则跳过（同哈希去重）
pub fn write_image_file(dir: &Path, image_id: &str, bytes: &[u8]) -> std::io::Result<()> {
    let target = dir.join(image_id);
    if target.exists() {
        return Ok(());
    }
    let tmp = dir.join(format!("{image_id}.part-{}", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    match std::fs::rename(&tmp, &target) {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = std::fs::remove_file(&tmp);
            Err(error)
        }
    }
}

/* ============ 过滤与产出 ============ */

/// 对已就绪的字节做统一收尾：嗅探 MIME → 尺寸 → 过滤 → 回调。
/// 返回 false 表示已超每文档上限（调用方继续产出会全部被拒，仍安全）。
#[allow(clippy::too_many_arguments)]
fn offer_image(
    key: String,
    bytes: Vec<u8>,
    page_no: Option<usize>,
    alt: String,
    options: &ExtractOptions,
    accepted: &mut usize,
    page_text: Option<usize>,
    sink: &mut dyn MediaSink,
) -> bool {
    if *accepted >= options.max_per_doc {
        sink.on_skip(SkippedImage {
            key,
            page_no,
            reason: format!("已达每文档图片上限（{} 张）", options.max_per_doc),
            annotate: false,
        });
        return false;
    }
    let Some(mime) = sniff_mime(&bytes) else {
        sink.on_skip(SkippedImage { key, page_no, reason: "编码暂不支持".to_string(), annotate: true });
        return true;
    };
    if bytes.len() > options.max_bytes {
        sink.on_skip(SkippedImage {
            key,
            page_no,
            reason: format!("图片超过 {} MB 上限", options.max_bytes / 1024 / 1024),
            annotate: true,
        });
        return true;
    }
    let dims = image_dimensions(mime, &bytes);
    if let Some((width, height)) = dims {
        if width.min(height) < options.min_side {
            // 图标 / 印章 / 页眉装饰：静默跳过（正文不标注）
            sink.on_skip(SkippedImage { key, page_no, reason: format!("小于最小边长 {}px", options.min_side), annotate: false });
            return true;
        }
        if width.saturating_mul(height) > MAX_PIXELS {
            sink.on_skip(SkippedImage { key, page_no, reason: "图片像素规模过大".to_string(), annotate: true });
            return true;
        }
        // pdf 近整页背景（有文本层时的扫描底图 / 信纸）：静默跳过
        if let Some(text_chars) = page_text {
            let pixels = width.saturating_mul(height);
            if pixels > PDF_FULLPAGE_MIN_PIXELS && text_chars > PDF_FULLPAGE_MIN_TEXT {
                sink.on_skip(SkippedImage { key, page_no, reason: "近整页背景图（有文本层）".to_string(), annotate: false });
                return true;
            }
        }
    }
    *accepted += 1;
    sink.on_image(ExtractedImage {
        key,
        bytes,
        mime: mime.to_string(),
        width: dims.map(|(w, _)| w),
        height: dims.map(|(_, h)| h),
        page_no,
        alt,
        order: *accepted - 1,
    });
    true
}

/* ============ OOXML rels / 媒体读取（docx / pptx / xlsx 共用） ============ */

/// 读取 zip 内指定条目为字节（缺失返回 None）
fn read_zip_bytes(path: &Path, entry: &str) -> Option<Vec<u8>> {
    let file = std::fs::File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let mut entry = archive.by_name(entry).ok()?;
    let mut bytes = Vec::new();
    entry.read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

/// 解析 rels XML（Relationship Id / Target / TargetMode）→ Id → Target；
/// TargetMode="External"（外链）不收。
fn parse_rels(xml: &str) -> HashMap<String, String> {
    use quick_xml::events::Event;
    let mut out = HashMap::new();
    let mut reader = quick_xml::Reader::from_str(xml);
    reader.config_mut().check_end_names = false;
    loop {
        let event = match reader.read_event() {
            Ok(event) => event,
            Err(_) => Event::Eof,
        };
        match event {
            Event::Start(e) | Event::Empty(e) => {
                if e.local_name().as_ref() == b"Relationship" {
                    let id = attr_by_local(&e, b"Id");
                    let target = attr_by_local(&e, b"Target");
                    let external = attr_by_local(&e, b"TargetMode")
                        .map(|mode| mode.eq_ignore_ascii_case("external"))
                        .unwrap_or(false);
                    if let (Some(id), Some(target)) = (id, target) {
                        if !external {
                            out.insert(id, target);
                        }
                    }
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    out
}

/// 取元素指定本地名属性（与 ooxml::attr_local 同语义，独立实现避免 pub 扩散）
fn attr_by_local(e: &quick_xml::events::BytesStart, name: &[u8]) -> Option<String> {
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

/// rels Target → zip 条目名。Target 相对所属 part 的目录（`../media/a.png` →
/// `word/media/a.png`）；以 `/` 开头为包内绝对路径。
fn resolve_part_target(part_dir: &str, target: &str) -> String {
    if target.starts_with('/') {
        return target.trim_start_matches('/').to_string();
    }
    let mut segments: Vec<&str> = part_dir.split('/').filter(|s| !s.is_empty()).collect();
    for segment in target.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            name => segments.push(name),
        }
    }
    segments.join("/")
}

/// 媒体文件处置（按扩展名粗判）
enum MediaDisposition {
    /// 白名单编码，读出字节后按嗅探直存
    Direct,
    /// 需矢量转换（GDI+）
    Convert,
    /// 跳过（svg 等首期不栅格化）
    Skip(&'static str),
    /// 未知扩展名：读出字节后按嗅探决定
    Unknown,
}

fn disposition_for_media_name(name: &str) -> MediaDisposition {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "bmp" | "webp" => MediaDisposition::Direct,
        "emf" | "wmf" | "tif" | "tiff" => MediaDisposition::Convert,
        "svg" => MediaDisposition::Skip("svg 首期不栅格化"),
        _ => MediaDisposition::Unknown,
    }
}

/// 读取媒体条目并按处置产出一张图或一次跳过。
#[allow(clippy::too_many_arguments)]
fn take_media_entry(
    path: &Path,
    entry: &str,
    key: String,
    page_no: Option<usize>,
    alt: String,
    options: &ExtractOptions,
    accepted: &mut usize,
    sink: &mut dyn MediaSink,
) {
    match disposition_for_media_name(entry) {
        MediaDisposition::Skip(reason) => {
            sink.on_skip(SkippedImage { key, page_no, reason: reason.to_string(), annotate: true });
        }
        MediaDisposition::Convert => {
            if !options.convert_vectors {
                sink.on_skip(SkippedImage { key, page_no, reason: "矢量格式未启用转换".to_string(), annotate: true });
                return;
            }
            match read_zip_bytes(path, entry).and_then(|bytes| convert_vector_image(&bytes)) {
                Some(png) => {
                    offer_image(key, png, page_no, alt, options, accepted, None, sink);
                }
                None => {
                    let ext = entry.rsplit('.').next().unwrap_or("emf");
                    sink.on_skip(SkippedImage {
                        key,
                        page_no,
                        reason: format!("图片格式暂不支持解读：{ext}"),
                        annotate: true,
                    });
                }
            }
        }
        MediaDisposition::Direct | MediaDisposition::Unknown => {
            if let Some(bytes) = read_zip_bytes(path, entry) {
                offer_image(key, bytes, page_no, alt, options, accepted, None, sink);
            } else {
                sink.on_skip(SkippedImage { key, page_no, reason: "媒体文件读取失败".to_string(), annotate: true });
            }
        }
    }
}

/// 按 rel id 取媒体条目并产出（rels 缺失 → 跳过）
#[allow(clippy::too_many_arguments)]
fn emit_rel_image(
    path: &Path,
    rels: &HashMap<String, String>,
    rel_id: &str,
    part_dir: &str,
    key: String,
    page_no: Option<usize>,
    alt: String,
    options: &ExtractOptions,
    accepted: &mut usize,
    sink: &mut dyn MediaSink,
) {
    let Some(target) = rels.get(rel_id) else {
        sink.on_skip(SkippedImage { key, page_no, reason: "图片引用关系缺失".to_string(), annotate: false });
        return;
    };
    let entry = resolve_part_target(part_dir, target);
    take_media_entry(path, &entry, key, page_no, alt, options, accepted, sink);
}

/* ============ docx ============ */

/// docx：`word/document.xml` 里引用的 `a:blip r:embed` / `v:imagedata r:id` →
/// rels → `word/media/*`。页眉 / 页脚 / 脚注的 media 不读（解析器也不读这些
/// part，天然排除）；未被引用的 media 不抽。键序 = 文档序，与
/// ooxml::parse_docx 写入的位置 token 一致。
fn docx_extract_images(
    path: &Path,
    options: &ExtractOptions,
    sink: &mut dyn MediaSink,
) -> AppResult<usize> {
    let rels_xml = read_zip_bytes(path, "word/_rels/document.xml.rels")
        .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
        .unwrap_or_default();
    let rels = parse_rels(&rels_xml);
    let Some(document_bytes) = read_zip_bytes(path, "word/document.xml") else {
        return Err(AppError::msg("docx 读取正文失败（word/document.xml）"));
    };
    let xml = String::from_utf8_lossy(&document_bytes).to_string();

    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_str(&xml);
    reader.config_mut().check_end_names = false;
    let mut accepted = 0usize;
    let mut drawing_depth = 0usize;
    let mut pict_depth = 0usize;
    let mut drawing_alt = String::new();
    // AlternateContent 的 Choice(drawing) + Fallback(pict) 常引用同一 rId：
    // 与 parse_docx 的 token 插入一样做「相邻同键去重」，键序才与 token 一致
    let mut last_key = String::new();
    loop {
        let event = match reader.read_event() {
            Ok(event) => event,
            Err(_) => Event::Eof,
        };
        match event {
            Event::Start(e) | Event::Empty(e) => match e.local_name().as_ref() {
                b"drawing" => {
                    drawing_depth += 1;
                    drawing_alt.clear();
                }
                b"pict" => pict_depth += 1,
                b"docPr" if drawing_depth > 0 => {
                    drawing_alt = attr_by_local(&e, b"descr")
                        .or_else(|| attr_by_local(&e, b"name"))
                        .unwrap_or_default();
                }
                b"blip" if drawing_depth > 0 => {
                    if let Some(rel_id) = attr_by_local(&e, b"embed") {
                        if rel_id != last_key {
                            last_key = rel_id.clone();
                            emit_rel_image(
                                path, &rels, &rel_id, "word", rel_id.clone(), None,
                                drawing_alt.clone(), options, &mut accepted, sink,
                            );
                        }
                    }
                }
                b"imagedata" if pict_depth > 0 => {
                    if let Some(rel_id) = attr_by_local(&e, b"id") {
                        if rel_id != last_key {
                            last_key = rel_id.clone();
                            emit_rel_image(
                                path, &rels, &rel_id, "word", rel_id.clone(), None,
                                String::new(), options, &mut accepted, sink,
                            );
                        }
                    }
                }
                _ => {}
            },
            Event::End(e) => match e.local_name().as_ref() {
                b"drawing" => drawing_depth = drawing_depth.saturating_sub(1),
                b"pict" => pict_depth = pict_depth.saturating_sub(1),
                _ => {}
            },
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(accepted)
}

/* ============ pptx ============ */

/// pptx：逐页读 `ppt/slides/slideN.xml` + 其 rels，只处理 `p:pic` 内的
/// `a:blip`（母版 / 版式 / 背景不读，天然排除）；key 带 slide 序号防串页。
fn pptx_extract_images(
    path: &Path,
    options: &ExtractOptions,
    sink: &mut dyn MediaSink,
) -> AppResult<usize> {
    use quick_xml::events::Event;
    let mut slide_files: Vec<(u32, String)> = ooxml::list_zip_entries(path)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|name| {
            let stem = name.strip_prefix("ppt/slides/slide")?.strip_suffix(".xml")?;
            stem.parse::<u32>().ok().map(|index| (index, name))
        })
        .collect();
    // 与 ooxml::parse_pptx 同口径：按页序排序并套投影上限——zip 条目顺序不保证
    // 数字序，seq /「图 N」需与正文页序一致；超上限页不抽取（正文无其 token）
    slide_files.sort_by_key(|(index, _)| *index);
    let mut accepted = 0usize;
    for (index, entry) in slide_files.into_iter().take(super::MAX_SLIDES) {
        let Some(xml_bytes) = read_zip_bytes(path, &entry) else {
            continue;
        };
        let xml = String::from_utf8_lossy(&xml_bytes).to_string();
        let rels = read_zip_bytes(path, &format!("ppt/slides/_rels/slide{index}.xml.rels"))
            .map(|bytes| parse_rels(&String::from_utf8_lossy(&bytes)))
            .unwrap_or_default();
        let mut reader = quick_xml::Reader::from_str(&xml);
        reader.config_mut().check_end_names = false;
        let mut in_pic = 0usize;
        let mut pic_alt = String::new();
        loop {
            let event = match reader.read_event() {
                Ok(event) => event,
                Err(_) => Event::Eof,
            };
            match event {
                Event::Start(e) | Event::Empty(e) => match e.local_name().as_ref() {
                    b"pic" => {
                        in_pic += 1;
                        pic_alt.clear();
                    }
                    b"cNvPr" if in_pic > 0 => {
                        pic_alt = attr_by_local(&e, b"descr")
                            .or_else(|| attr_by_local(&e, b"name"))
                            .unwrap_or_default();
                    }
                    b"blip" if in_pic > 0 => {
                        if let Some(rel_id) = attr_by_local(&e, b"embed") {
                            let key = format!("s{index}:{rel_id}");
                            emit_rel_image(
                                path, &rels, &rel_id, "ppt/slides", key, Some(index as usize),
                                pic_alt.clone(), options, &mut accepted, sink,
                            );
                        }
                    }
                    _ => {}
                },
                Event::End(e) => {
                    if e.local_name().as_ref() == b"pic" {
                        in_pic = in_pic.saturating_sub(1);
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
    }
    Ok(accepted)
}

/* ============ xlsx ============ */

/// xlsx：workbook.xml（sheet 顺序 + rId）→ workbook rels（sheet part）→
/// worksheet rels（drawing part）→ drawing XML（锚点 + blip）→ drawing rels →
/// `xl/media/*`。sheet→drawing 映射建立不起来的 drawing 以游离键
/// `x0:{i}` 产出（page_no=None，alt 标注「未能定位工作表」）——替换阶段挂到
/// 文档末尾的 `x0` 组 token（「表单图片」附录兜底）。
fn xlsx_extract_images(
    path: &Path,
    options: &ExtractOptions,
    sink: &mut dyn MediaSink,
) -> AppResult<usize> {
    use quick_xml::events::Event;
    let Some(workbook_bytes) = read_zip_bytes(path, "xl/workbook.xml") else {
        return Ok(0);
    };
    let workbook = String::from_utf8_lossy(&workbook_bytes).to_string();
    let workbook_rels = read_zip_bytes(path, "xl/_rels/workbook.xml.rels")
        .map(|bytes| parse_rels(&String::from_utf8_lossy(&bytes)))
        .unwrap_or_default();

    // sheet 保序：(序号 1 起, rId, 名称)
    let mut sheets: Vec<(usize, String, String)> = Vec::new();
    let mut reader = quick_xml::Reader::from_str(&workbook);
    reader.config_mut().check_end_names = false;
    loop {
        let event = match reader.read_event() {
            Ok(event) => event,
            Err(_) => Event::Eof,
        };
        match event {
            Event::Start(e) | Event::Empty(e) => {
                if e.local_name().as_ref() == b"sheet" {
                    if let Some(rel_id) = attr_by_local(&e, b"id") {
                        let name = attr_by_local(&e, b"name").unwrap_or_default();
                        sheets.push((sheets.len() + 1, rel_id, name));
                    }
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }

    let mut accepted = 0usize;
    let mut mapped_parts: Vec<String> = Vec::new();
    for (sheet_no, rel_id, sheet_name) in sheets {
        let Some(target) = workbook_rels.get(&rel_id) else {
            continue;
        };
        let sheet_part = resolve_part_target("xl", target);
        let sheet_name_part = sheet_part.rsplit('/').next().unwrap_or("");
        let Some(sheet_rels_bytes) = read_zip_bytes(path, &format!("xl/worksheets/_rels/{sheet_name_part}.rels"))
        else {
            continue;
        };
        let sheet_rels = parse_rels(&String::from_utf8_lossy(&sheet_rels_bytes));
        let Some(drawing_target) = sheet_rels.values().find(|target| target.contains("drawings/")) else {
            continue;
        };
        let drawing_part = resolve_part_target("xl/worksheets", drawing_target);
        let Some(drawing_bytes) = read_zip_bytes(path, &drawing_part) else {
            continue;
        };
        mapped_parts.push(drawing_part.clone());
        let drawing_xml = String::from_utf8_lossy(&drawing_bytes).to_string();
        let drawing_dir = drawing_part
            .rsplit_once('/')
            .map(|(dir, _)| dir.to_string())
            .unwrap_or_else(|| "xl/drawings".to_string());
        let drawing_name = drawing_part.rsplit('/').next().unwrap_or("");
        let drawing_rels = read_zip_bytes(path, &format!("{drawing_dir}/_rels/{drawing_name}.rels"))
            .map(|bytes| parse_rels(&String::from_utf8_lossy(&bytes)))
            .unwrap_or_default();
        let mut order = 0usize;
        xlsx_scan_drawing(
            path,
            &drawing_xml,
            &drawing_rels,
            &drawing_dir,
            sheet_no,
            &sheet_name,
            &mut order,
            options,
            &mut accepted,
            sink,
        );
    }
    // 映射失败的 drawing（workbook 关系缺失 / rels 缺失 / 非标准引用）→ 附录兜底
    let all_drawings: Vec<String> = ooxml::list_zip_entries(path)
        .unwrap_or_default()
        .into_iter()
        .filter(|name| {
            name.starts_with("xl/drawings/") && name.ends_with(".xml") && !name.contains("_rels")
        })
        .collect();
    let mut order = 0usize;
    for drawing_part in all_drawings {
        if mapped_parts.contains(&drawing_part) {
            continue;
        }
        let Some(drawing_bytes) = read_zip_bytes(path, &drawing_part) else {
            continue;
        };
        let drawing_xml = String::from_utf8_lossy(&drawing_bytes).to_string();
        let drawing_dir = drawing_part
            .rsplit_once('/')
            .map(|(dir, _)| dir.to_string())
            .unwrap_or_else(|| "xl/drawings".to_string());
        let drawing_name = drawing_part.rsplit('/').next().unwrap_or("");
        let drawing_rels = read_zip_bytes(path, &format!("{drawing_dir}/_rels/{drawing_name}.rels"))
            .map(|bytes| parse_rels(&String::from_utf8_lossy(&bytes)))
            .unwrap_or_default();
        xlsx_scan_drawing(
            path,
            &drawing_xml,
            &drawing_rels,
            &drawing_dir,
            0, // 游离：x0 组（文档末尾附录），page_no=None
            "",
            &mut order,
            options,
            &mut accepted,
            sink,
        );
    }
    Ok(accepted)
}

/// 扫描一个 drawing XML：每个锚点内 `xdr:pic` → `a:blip r:embed` → drawing rels →
/// media；`xdr:from` 的 col/row 解析为锚点单元格写入 alt（如「工作表库存 · B12 附近」）。
#[allow(clippy::too_many_arguments)]
fn xlsx_scan_drawing(
    path: &Path,
    xml: &str,
    rels: &HashMap<String, String>,
    drawing_dir: &str,
    sheet_no: usize,
    sheet_name: &str,
    order: &mut usize,
    options: &ExtractOptions,
    accepted: &mut usize,
    sink: &mut dyn MediaSink,
) {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_str(xml);
    reader.config_mut().check_end_names = false;
    let mut in_pic = 0usize;
    let mut pic_alt = String::new();
    let mut anchor_col: Option<i64> = None;
    let mut anchor_row: Option<i64> = None;
    let mut in_from = false;
    let mut capture_cell = 0u8; // 0 无 / 1 col / 2 row
    loop {
        let event = match reader.read_event() {
            Ok(event) => event,
            Err(_) => Event::Eof,
        };
        match event {
            Event::Start(e) | Event::Empty(e) => match e.local_name().as_ref() {
                b"twoCellAnchor" | b"oneCellAnchor" | b"absoluteAnchor" => {
                    anchor_col = None;
                    anchor_row = None;
                    in_pic = 0;
                    pic_alt.clear();
                }
                b"from" => in_from = true,
                b"col" if in_from && capture_cell == 0 => capture_cell = 1,
                b"row" if in_from && capture_cell == 0 => capture_cell = 2,
                b"pic" => {
                    in_pic += 1;
                    pic_alt.clear();
                }
                b"cNvPr" if in_pic > 0 => {
                    pic_alt = attr_by_local(&e, b"descr")
                        .or_else(|| attr_by_local(&e, b"name"))
                        .unwrap_or_default();
                }
                b"blip" if in_pic > 0 => {
                    if let Some(rel_id) = attr_by_local(&e, b"embed") {
                        // sheet_no=0 为游离 drawing（映射失败）：key x0:{i}、page_no=None，
                        // 替换阶段挂文档末尾的 x0 组 token（附录兜底）
                        let unmapped = sheet_no == 0;
                        let key = format!("x{sheet_no}:{order}");
                        *order += 1;
                        let cell = match (anchor_col, anchor_row) {
                            (Some(col), Some(row)) => format!("{}{}", column_letter(col), row + 1),
                            _ => String::new(),
                        };
                        let mut alt = if !pic_alt.is_empty() {
                            pic_alt.clone()
                        } else if cell.is_empty() {
                            format!("工作表{sheet_name}附图")
                        } else {
                            format!("工作表{sheet_name} · {cell} 附近")
                        };
                        if unmapped {
                            alt.push_str("（未能定位工作表）");
                        }
                        let page_no = (!unmapped).then_some(sheet_no);
                        if let Some(target) = rels.get(&rel_id) {
                            let entry = resolve_part_target(drawing_dir, target);
                            take_media_entry(
                                path, &entry, key, page_no, alt, options, accepted,
                                sink,
                            );
                        } else {
                            sink.on_skip(SkippedImage {
                                key,
                                page_no,
                                reason: "图片引用关系缺失".to_string(),
                                annotate: false,
                            });
                        }
                    }
                }
                _ => {}
            },
            Event::End(e) => match e.local_name().as_ref() {
                b"pic" => in_pic = in_pic.saturating_sub(1),
                b"from" => in_from = false,
                _ => {}
            },
            Event::Text(t) => {
                if capture_cell > 0 {
                    if let Ok(raw) = t.decode() {
                        let value = raw.trim().parse::<i64>().ok();
                        if capture_cell == 1 {
                            anchor_col = value;
                        } else {
                            anchor_row = value;
                        }
                    }
                    capture_cell = 0;
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
}

/// 0 起列号 → Excel 列字母（0 → A，26 → AA）
fn column_letter(col: i64) -> String {
    let mut letters = String::new();
    let mut value = col.max(0);
    loop {
        letters.insert(0, (b'A' + (value % 26) as u8) as char);
        if value < 26 {
            break;
        }
        value = value / 26 - 1;
    }
    letters
}

/* ============ pdf ============ */

/// pdf（有文本层）：`get_page_images` 逐页取图，按页码升序（BTreeMap 保序）。
/// 分流：DCTDecode → content（JPEG 原样）直存；其余 → `decompressed_content`
/// （lopdf 已含 Flate/LZW + PNG predictor 反滤波）→ DeviceRGB / DeviceGray 8bpc
/// 组像素 → PNG；JPX / CCITT / JBIG2 / CMYK / Indexed / 非 8bpc 跳过并标注。
/// source_key `p{n}:{i}`；页 token（`p{n}`）由 ingest 投影层写入，替换阶段按页聚合。
fn pdf_extract_images(
    path: &Path,
    options: &ExtractOptions,
    sink: &mut dyn MediaSink,
) -> AppResult<usize> {
    let document = match std::panic::catch_unwind(|| lopdf::Document::load(path)) {
        Ok(Ok(document)) => document,
        Ok(Err(error)) => return Err(AppError::msg(format!("PDF 结构解析失败（加密或损坏？）：{error}"))),
        Err(_) => return Err(AppError::msg("PDF 结构解析异常（可能已损坏）")),
    };
    let pages = document.get_pages();
    let mut accepted = 0usize;
    for (page_number, page_id) in &pages {
        let page_number = *page_number as usize;
        let images = match document.get_page_images(*page_id) {
            Ok(images) => images,
            Err(_) => continue,
        };
        let page_text = options
            .page_text_chars
            .iter()
            .find(|(number, _)| *number == page_number)
            .map(|(_, chars)| *chars);
        for (index, image) in images.iter().enumerate() {
            let key = format!("p{page_number}:{index}");
            let filters: Vec<String> = image.filters.clone().unwrap_or_default();
            let has = |name: &str| filters.iter().any(|f| f == name);
            if has("JPXDecode") || has("CCITTFaxDecode") || has("JBIG2Decode") {
                let unsupported = if has("JPXDecode") { "JPX" } else if has("CCITTFaxDecode") { "CCITT" } else { "JBIG2" };
                sink.on_skip(SkippedImage {
                    key,
                    page_no: Some(page_number),
                    reason: format!("图片编码暂不支持（{unsupported}）"),
                    annotate: true,
                });
                continue;
            }
            if has("DCTDecode") {
                offer_image(
                    key,
                    image.content.to_vec(),
                    Some(page_number),
                    String::new(),
                    options,
                    &mut accepted,
                    page_text,
                    sink,
                );
                continue;
            }
            // 非 JPEG：解压像素流后按色彩空间组 PNG
            let pixels = document
                .get_object(image.id)
                .ok()
                .and_then(|obj| obj.as_stream().ok())
                .and_then(|stream| stream.decompressed_content().ok());
            let Some(pixels) = pixels else {
                sink.on_skip(SkippedImage {
                    key,
                    page_no: Some(page_number),
                    reason: "像素流解压失败".to_string(),
                    annotate: true,
                });
                continue;
            };
            if let Some(png_bytes) = assemble_pdf_pixels(
                &pixels,
                image.width.max(0),
                image.height.max(0),
                image.bits_per_component.unwrap_or(8),
                image.color_space.as_deref().unwrap_or(""),
                &key,
                Some(page_number),
                sink,
            ) {
                offer_image(
                    key,
                    png_bytes,
                    Some(page_number),
                    String::new(),
                    options,
                    &mut accepted,
                    page_text,
                    sink,
                );
            }
        }
    }
    Ok(accepted)
}

/// Flate 解压后的像素 → PNG（DeviceRGB / DeviceGray 8bpc）。
/// 不支持的编码（CMYK / Indexed / ICCBased / 非 8bpc）与长度异常 → 回调跳过并返回 None。
#[allow(clippy::too_many_arguments)]
fn assemble_pdf_pixels(
    pixels: &[u8],
    width: i64,
    height: i64,
    bits: i64,
    color_space: &str,
    key: &str,
    page_no: Option<usize>,
    sink: &mut dyn MediaSink,
) -> Option<Vec<u8>> {
    let mut skip = |reason: &str| {
        sink.on_skip(SkippedImage {
            key: key.to_string(),
            page_no,
            reason: reason.to_string(),
            annotate: true,
        });
    };
    if width == 0 || height == 0 {
        skip("图片尺寸异常");
        return None;
    }
    if bits != 8 {
        skip(&format!("色彩深度暂不支持（{bits}bpc）"));
        return None;
    }
    let (channels, color) = match color_space {
        "DeviceRGB" => (3usize, png::ColorType::Rgb),
        "DeviceGray" => (1usize, png::ColorType::Grayscale),
        other => {
            skip(&format!("色彩空间暂不支持（{other}）"));
            return None;
        }
    };
    let expected = (width as usize).saturating_mul(height as usize).saturating_mul(channels);
    if pixels.len() < expected {
        skip("像素数据长度异常");
        return None;
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width as u32, height as u32);
        encoder.set_color(color);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = match encoder.write_header() {
            Ok(writer) => writer,
            Err(_) => {
                skip("PNG 编码失败");
                return None;
            }
        };
        if writer.write_image_data(&pixels[..expected]).is_err() {
            skip("PNG 编码失败");
            return None;
        }
    }
    Some(out)
}

/* ============ 独立图片 ============ */

/// 独立图片文档：原件登记为 `images/<image_id>`（同哈希去重，key 用原件文件名）。
/// 视觉转写仍在 kb 层现有路径（8MB / MIME 白名单由 `read_image_for_vision` 守住）。
fn standalone_extract_image(
    path: &Path,
    options: &ExtractOptions,
    sink: &mut dyn MediaSink,
) -> AppResult<usize> {
    let bytes = std::fs::read(path)?;
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut accepted = 0usize;
    offer_image(
        file_name,
        bytes,
        None,
        String::new(),
        options,
        &mut accepted,
        None,
        sink,
    );
    Ok(accepted)
}

/* ============ md / html ============ */

/// Markdown 行内图片语法 `![alt](src)` 的命中（整文本字节起止 + alt + src）。
/// 只认行内语法；引用式 `![alt][id]` 不处理。src 取 `)` 前首个空白前的部分
/// （剥 Markdown title）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MdImageSpan {
    pub start: usize,
    pub end: usize,
    pub alt: String,
    pub src: String,
}

/// 是否本地相对路径（可尝试从文档目录解析）：拒绝 http(s)/data/blob/file 协议、
/// 盘符绝对路径、根路径、百分号编码（防解码绕过）。
pub fn is_local_relative_src(src: &str) -> bool {
    if src.is_empty() {
        return false;
    }
    let lower = src.to_ascii_lowercase();
    for scheme in ["http://", "https://", "data:", "blob:", "file://"] {
        if lower.starts_with(scheme) {
            return false;
        }
    }
    if src.starts_with('/') || src.starts_with('\\') {
        return false;
    }
    let bytes = src.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    if src.contains('%') {
        return false;
    }
    true
}

/// 扫描 Markdown 文本的行内图片语法；fenced code block（``` / ~~~）内跳过。
/// 偏移为整文本字节坐标（供替换阶段按原文定位）。
pub fn find_md_image_spans(text: &str) -> Vec<MdImageSpan> {
    let mut spans = Vec::new();
    let mut fence: Option<String> = None;
    let mut cursor = 0usize;
    for line in text.split_inclusive('\n') {
        let line_len = line.len();
        let content = line.strip_suffix('\n').unwrap_or(line);
        let trimmed = content.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let marker: String = trimmed.chars().take_while(|c| *c == '`' || *c == '~').collect();
            match &fence {
                None => fence = Some(marker),
                Some(open) if marker.starts_with(open.as_str()) => fence = None,
                _ => {}
            }
            cursor += line_len;
            continue;
        }
        if fence.is_none() {
            scan_line_images(content, cursor, &mut spans);
        }
        cursor += line_len;
    }
    spans
}

/// 单行扫描 `![alt](src)`（base 为该行在整文本中的字节起点）
fn scan_line_images(line: &str, base: usize, spans: &mut Vec<MdImageSpan>) {
    let bytes = line.as_bytes();
    let mut cursor = 0usize;
    while cursor + 1 < bytes.len() {
        if bytes[cursor] != b'!' || bytes[cursor + 1] != b'[' {
            cursor += 1;
            continue;
        }
        let alt_start = cursor + 2;
        let Some(offset) = line.get(alt_start..).and_then(|slice| slice.find(']')) else {
            break;
        };
        let alt_end = alt_start + offset;
        if bytes.get(alt_end + 1) != Some(&b'(') {
            cursor += 1;
            continue;
        }
        let url_start = alt_end + 2;
        let Some(offset) = line.get(url_start..).and_then(|slice| slice.find(')')) else {
            break;
        };
        let url_end = url_start + offset;
        let src = line[url_start..url_end]
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_string();
        spans.push(MdImageSpan {
            start: base + cursor,
            end: base + url_end + 1,
            alt: line[alt_start..alt_end].to_string(),
            src,
        });
        cursor = url_end + 1;
    }
}

/// md/html：从 `base_dir` 解析并读取一张本地相对路径图片，经统一过滤后回调。
/// 拒绝 `..` 越界 / 绝对路径 / 符号链接逃逸（canonicalize 后必须仍在 base 内）。
/// 供 kb 层的 md/html 抽取循环按 span 逐张调用（流式，逐张落盘）。
pub fn offer_text_image(
    base_dir: &Path,
    src: &str,
    alt: String,
    options: &ExtractOptions,
    accepted: &mut usize,
    sink: &mut dyn MediaSink,
) {
    let mut skip = |key: &str, reason: String, annotate: bool| {
        sink.on_skip(SkippedImage { key: key.to_string(), page_no: None, reason, annotate });
    };
    if !is_local_relative_src(src) {
        // 远程 / data URI：保留原文，仅计入 detail 汇总
        skip(src, "远程图片未下载".to_string(), false);
        return;
    }
    let canonical_base = match base_dir.canonicalize() {
        Ok(base) => base,
        Err(_) => {
            skip(src, "原文档目录不可用".to_string(), false);
            return;
        }
    };
    let target = base_dir.join(src);
    let canonical_target = match target.canonicalize() {
        Ok(path) => path,
        Err(_) => {
            skip(src, "本地图片文件不存在".to_string(), false);
            return;
        }
    };
    if !canonical_target.starts_with(&canonical_base) {
        skip(src, "图片路径越界（.. 逃逸）".to_string(), true);
        return;
    }
    let Ok(bytes) = std::fs::read(&canonical_target) else {
        skip(src, "本地图片文件读取失败".to_string(), true);
        return;
    };
    offer_image(src.to_string(), bytes, None, alt, options, accepted, None, sink);
}

/* ============ 矢量转换（EMF / WMF / TIFF → PNG，Windows GDI+） ============ */

/// EMF / WMF / TIFF → PNG（Windows GDI+ 内存转换；失败 / 非 Windows 返回 None，
/// 调用方跳过并标注，不阻断文档）。
fn convert_vector_image(bytes: &[u8]) -> Option<Vec<u8>> {
    #[cfg(windows)]
    {
        vector::convert_to_png(bytes)
    }
    #[cfg(not(windows))]
    {
        let _ = bytes;
        None
    }
}

#[cfg(windows)]
mod vector {
    //! GDI+ 内存转换：内存 IStream 加载 → （超 2048px 时）等比缩略 → 编码 PNG。
    //! GDI+ 初始化进程级一次（token 常驻至进程退出）；COM 按线程初始化
    //! （spawn_blocking 线程各自调用，RPC_E_CHANGED_MODE 视为已初始化）。

    use std::sync::OnceLock;

    use windows::core::GUID;
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::Graphics::GdiPlus::{
        GdipCreateBitmapFromStream, GdipDisposeImage, GdipGetImageHeight, GdipGetImageThumbnail,
        GdipGetImageWidth, GdipSaveImageToStream, GdiplusStartup, GdiplusStartupInput, GpBitmap,
        GpImage,
    };
    use windows::Win32::System::Com::{
        CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, IStream, STREAM_SEEK_SET,
    };
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;

    /// PNG 编码器 CLSID {557CF406-1A04-11D3-9A73-0000F81EF32E}
    const CLSID_PNG_ENCODER: GUID = GUID::from_u128(0x557cf406_1a04_11d3_9a73_0000f81ef32e);
    /// 输出最大边长（超大矢量图等比缩到该值内）
    const MAX_SIDE: u32 = 2048;

    static TOKEN: OnceLock<usize> = OnceLock::new();

    /// 确保 GDI+ 已初始化（进程级一次；与启动窗各自的 token 独立共存）
    fn ensure_gdiplus() -> bool {
        if TOKEN.get().is_some() {
            return true;
        }
        let mut token = 0usize;
        let input = GdiplusStartupInput {
            GdiplusVersion: 1,
            DebugEventCallback: 0,
            SuppressBackgroundThread: false.into(),
            SuppressExternalCodecs: false.into(),
        };
        // SAFETY: GDI+ FFI；Startup 成功后 token 常驻（不主动 Shutdown，进程退出清理）
        let status = unsafe { GdiplusStartup(&mut token, &input, std::ptr::null_mut()) };
        if status.0 != 0 {
            return false;
        }
        let _ = TOKEN.set(token);
        true
    }

    /// 本线程 COM 初始化守卫（CreateStreamOnHGlobal 需要）；RPC_E_CHANGED_MODE
    /// 视为线程已有不同套间模型（不可反初始化，也不阻碍使用）
    struct ComGuard {
        owned: bool,
    }
    impl ComGuard {
        fn new() -> Self {
            // SAFETY: COM 线程初始化 FFI
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            // S_OK(0) / S_FALSE(1) → 本线程本次初始化，需配对 Uninitialize；
            // 其他（含 RPC_E_CHANGED_MODE 0x80010106）→ 不拥有
            let owned = hr.0 == 0 || hr.0 == 1;
            Self { owned }
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.owned {
                // SAFETY: 与上面的 CoInitializeEx 配对
                unsafe { CoUninitialize() };
            }
        }
    }

    /// EMF / WMF / TIFF 字节 → PNG 字节（超过 MAX_SIDE 等比缩小；失败返回 None）
    pub fn convert_to_png(bytes: &[u8]) -> Option<Vec<u8>> {
        if !ensure_gdiplus() {
            return None;
        }
        let _com = ComGuard::new();
        // SAFETY: 以下均为 COM / GDI+ FFI；流与位图生命周期在本函数内闭合
        unsafe {
            let input = CreateStreamOnHGlobal(HGLOBAL::default(), true).ok()?;
            input
                .Write(bytes.as_ptr() as _, bytes.len() as u32, None)
                .ok()
                .ok()?;
            input.Seek(0, STREAM_SEEK_SET, None).ok()?;

            let mut bitmap: *mut GpBitmap = std::ptr::null_mut();
            if GdipCreateBitmapFromStream(&input, &mut bitmap).0 != 0 || bitmap.is_null() {
                return None;
            }
            let outcome = encode(bitmap);
            GdipDisposeImage(bitmap as *mut GpImage);
            outcome
        }
    }

    unsafe fn encode(bitmap: *mut GpBitmap) -> Option<Vec<u8>> {
        let mut width = 0u32;
        let mut height = 0u32;
        if GdipGetImageWidth(bitmap as _, &mut width).0 != 0
            || GdipGetImageHeight(bitmap as _, &mut height).0 != 0
        {
            return None;
        }
        // 超大矢量图等比缩略；缩略失败回退原图（不因缩放失败丢图）
        let mut target: *mut GpImage = bitmap as *mut GpImage;
        let mut scaled: *mut GpImage = std::ptr::null_mut();
        if width.max(height) > MAX_SIDE {
            let ratio = MAX_SIDE as f32 / width.max(height) as f32;
            let thumb_w = ((width as f32) * ratio).max(1.0) as u32;
            let thumb_h = ((height as f32) * ratio).max(1.0) as u32;
            if GdipGetImageThumbnail(bitmap as _, thumb_w, thumb_h, &mut scaled, 0, std::ptr::null_mut()).0 == 0
                && !scaled.is_null()
            {
                target = scaled;
            }
        }
        let out = CreateStreamOnHGlobal(HGLOBAL::default(), true).ok()?;
        let saved = GdipSaveImageToStream(target, &out, &CLSID_PNG_ENCODER, std::ptr::null()).0 == 0;
        if !scaled.is_null() {
            GdipDisposeImage(scaled);
        }
        if !saved {
            return None;
        }
        read_stream_all(&out)
    }

    /// IStream 全量读回（长度未知：分块读到 EOF，并校验产物确为 PNG）
    unsafe fn read_stream_all(stream: &IStream) -> Option<Vec<u8>> {
        stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 16384];
        loop {
            let mut read = 0u32;
            let hr = stream.Read(chunk.as_mut_ptr() as _, chunk.len() as u32, Some(&mut read));
            if hr.is_err() {
                return None;
            }
            if read == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..read as usize]);
        }
        if buf.starts_with(&[0x89, b'P', b'N', b'G']) {
            Some(buf)
        } else {
            None
        }
    }
}

/* ============ 单测：嗅探 / 尺寸 / token / 夹具抽取 ============ */

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as IoWrite;

    /// 纯 PNG 夹具（png crate 编码；也是 PDF Flate 像素的对照产物）
    fn tiny_png(width: u32, height: u32) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, width, height);
            encoder.set_color(png::ColorType::Rgb);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().expect("PNG 头");
            let data = vec![10u8, 20, 30].repeat((width * height) as usize);
            writer.write_image_data(&data).expect("PNG 数据");
        }
        out
    }

    /// JPEG 头夹具：SOI + APP0 + SOF0；抽取链路只嗅探与解析头，
    /// 不做完整解码，故无需合法熵编码段
    fn jpeg_head_fixture(width: u16, height: u16) -> Vec<u8> {
        let mut bytes = vec![0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
        // SOF0：长度 11 + 精度 + 高 + 宽 + 通道数
        bytes.extend_from_slice(&[0xff, 0xc0, 0x00, 0x0b, 0x08]);
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.push(3);
        bytes.extend_from_slice(&[0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
        bytes
    }

    /// GIF 夹具：GIF89a + 逻辑屏幕描述符（宽 7 高 5）
    fn gif_fixture() -> Vec<u8> {
        let mut bytes = b"GIF89a".to_vec();
        bytes.extend_from_slice(&7u16.to_le_bytes());
        bytes.extend_from_slice(&5u16.to_le_bytes());
        bytes.extend_from_slice(&[0x00, 0x00, 0x00]);
        bytes
    }

    /// BMP 夹具：文件头 + BITMAPINFOHEADER（宽 11 高 9）
    fn bmp_fixture() -> Vec<u8> {
        let mut bytes = b"BM".to_vec();
        bytes.extend_from_slice(&[0u8; 12]);
        bytes.extend_from_slice(&40u32.to_le_bytes()); // DIB 头长度
        bytes.extend_from_slice(&11i32.to_le_bytes());
        bytes.extend_from_slice(&9i32.to_le_bytes());
        bytes.extend_from_slice(&[1u8, 0, 24, 0]);
        bytes
    }

    /// WebP VP8X 夹具（canvas 17×13）：RIFF+size+WEBP+VP8X+chunk_size=20，
    /// flags 4 字节（20-23），canvas w-1 3 字节（24-26）、h-1 3 字节（27-29）
    fn webp_fixture() -> Vec<u8> {
        let mut bytes = b"RIFF\x26\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00".to_vec();
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]); // flags
        bytes.extend_from_slice(&[16, 0, 0]); // canvas w-1 = 16 → 17
        bytes.extend_from_slice(&[12, 0, 0]); // canvas h-1 = 12 → 13
        bytes
    }

    #[test]
    fn sniff_and_dimensions_matrix() {
        let png = tiny_png(3, 2);
        assert_eq!(sniff_mime(&png), Some("image/png"));
        assert_eq!(image_dimensions("image/png", &png), Some((3, 2)));

        let jpeg = jpeg_head_fixture(900, 420);
        assert_eq!(sniff_mime(&jpeg), Some("image/jpeg"));
        assert_eq!(image_dimensions("image/jpeg", &jpeg), Some((900, 420)));
        // 非 JPEG / 无 SOF → None（不误判）
        assert_eq!(jpeg_dimensions(b"not-jpeg"), None);
        assert_eq!(jpeg_dimensions(&[0xff, 0xd8, 0xff, 0x00]), None);

        let gif = gif_fixture();
        assert_eq!(sniff_mime(&gif), Some("image/gif"));
        assert_eq!(image_dimensions("image/gif", &gif), Some((7, 5)));

        let bmp = bmp_fixture();
        assert_eq!(sniff_mime(&bmp), Some("image/bmp"));
        assert_eq!(image_dimensions("image/bmp", &bmp), Some((11, 9)));

        let webp = webp_fixture();
        assert_eq!(sniff_mime(&webp), Some("image/webp"));
        assert_eq!(image_dimensions("image/webp", &webp), Some((17, 13)));

        // 白名单外不嗅探（svg / emf / tiff 不直存）
        assert_eq!(sniff_mime(b"<svg xmlns=\"...\">"), None);
        assert_eq!(sniff_mime(&[0x01, 0x00, 0x00, 0x00]), None);
        // jpeg 扩展名归一（同哈希不因 jpg/jpeg 写法分叉）
        assert_eq!(ext_for_mime("image/jpeg"), "jpg");
        assert_eq!(image_id_for(&"a".repeat(64), "image/jpeg"), format!("img-{}.jpg", "a".repeat(16)));
    }

    /// 最小基线 TIFF（little-endian，2×2 RGB，无压缩单 strip）：GDI+ 可解码。
    /// 布局：8 字节头 + 9 项 IFD（122 字节）+ BitsPerSample 数组 + 像素，共 140 字节。
    fn tiff_fixture_rgb_2x2() -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"II\x2a\x00");
        out.extend_from_slice(&8u32.to_le_bytes());
        let entries: [(u16, u16, u32, u32); 9] = [
            (256, 3, 1, 2),   // ImageWidth
            (257, 3, 1, 2),   // ImageLength
            (258, 3, 3, 122), // BitsPerSample → 偏移
            (259, 3, 1, 1),   // Compression = 无压缩
            (262, 3, 1, 2),   // PhotometricInterpretation = RGB
            (273, 4, 1, 128), // StripOffsets
            (277, 3, 1, 3),   // SamplesPerPixel
            (278, 4, 1, 2),   // RowsPerStrip
            (279, 4, 1, 12),  // StripByteCounts
        ];
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        for (tag, kind, count, value) in entries {
            out.extend_from_slice(&tag.to_le_bytes());
            out.extend_from_slice(&kind.to_le_bytes());
            out.extend_from_slice(&count.to_le_bytes());
            match kind {
                3 => {
                    out.extend_from_slice(&(value as u16).to_le_bytes());
                    out.extend_from_slice(&[0, 0]);
                }
                _ => out.extend_from_slice(&value.to_le_bytes()),
            }
        }
        out.extend_from_slice(&0u32.to_le_bytes()); // 无下一个 IFD
        for _ in 0..3 {
            out.extend_from_slice(&8u16.to_le_bytes()); // BitsPerSample = 8/8/8
        }
        // 2×2 RGB 像素（红 / 绿 / 蓝 / 白）
        out.extend_from_slice(&[255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
        assert_eq!(out.len(), 140);
        out
    }

    /// EMF/WMF/TIFF 转换链路（阶段 1 风险项）：Windows 上用程序化 TIFF 基线夹具
    /// 走真实 GDI+ 解码 → PNG；非 Windows 校验降级为 None（跳过并标注，不阻断）。
    #[test]
    fn vector_conversion_handles_baseline_tiff() {
        let png = convert_vector_image(&tiff_fixture_rgb_2x2());
        #[cfg(windows)]
        {
            let png = png.expect("GDI+ 应能解码基线 TIFF 并输出 PNG");
            assert_eq!(sniff_mime(&png), Some("image/png"));
            assert_eq!(image_dimensions("image/png", &png), Some((2, 2)));
        }
        #[cfg(not(windows))]
        assert!(png.is_none(), "非 Windows 不做矢量转换");
    }

    #[test]
    fn image_token_build_find_strip() {
        // 构建 / 扫描：多 token、跨行、key 含冒号（pptx / pdf / xlsx 键形）
        let text = format!(
            "前文{}\n中段{}{}{}后缀\n{}",
            build_image_token("rId4"),
            build_image_token("s3:rId2"),
            build_image_token("p3:1"),
            build_image_token("x2:0"),
            build_image_token("p4"),
        );
        let spans = find_image_token_spans(&text);
        assert_eq!(
            spans.iter().map(|(_, _, key)| key.as_str()).collect::<Vec<_>>(),
            vec!["rId4", "s3:rId2", "p3:1", "x2:0", "p4"]
        );
        // 剥离：正文恢复为无控制字符文本
        assert_eq!(strip_image_tokens(&text), "前文\n中段后缀\n");
        // 无 token 文本原样返回
        assert_eq!(strip_image_tokens("纯文本"), "纯文本");
        // 未闭合 token：扫描安全终止
        assert!(find_image_token_spans("abc\u{1}IMG:open").is_empty());
    }

    #[test]
    fn md_image_span_scan_rules() {
        let text = "# 标题\n\n![图一](pic.png)\n\n![远程](https://example.com/a.png)\n\n\
            正文 ![内联](sub/dir/a.jpg \"title\") 后缀\n\n\
            ```\n![围栏内](fenced.png)\n```\n\n![转义](a%2Fb.png)\n";
        let spans = find_md_image_spans(text);
        let srcs: Vec<&str> = spans.iter().map(|span| span.src.as_str()).collect();
        // fenced code block 内的图片被跳过
        assert_eq!(srcs, vec!["pic.png", "https://example.com/a.png", "sub/dir/a.jpg", "a%2Fb.png"]);
        // title 被剥掉；偏移为整文本字节坐标
        let inline = spans.iter().find(|span| span.src == "sub/dir/a.jpg").unwrap();
        assert_eq!(inline.alt, "内联");
        assert_eq!(&text[inline.start..inline.end], "![内联](sub/dir/a.jpg \"title\")");
        // 本地相对路径判定：协议 / 盘符 / 根路径 / 百分号编码拒绝
        assert!(is_local_relative_src("pic.png"));
        assert!(is_local_relative_src("sub/../pic.png"));
        assert!(!is_local_relative_src("https://a/b.png"));
        assert!(!is_local_relative_src("data:image/png;base64,xx"));
        assert!(!is_local_relative_src("blob:xx"));
        assert!(!is_local_relative_src("file:///etc/passwd"));
        assert!(!is_local_relative_src("/abs.png"));
        assert!(!is_local_relative_src("C:\\data\\x.png"));
        assert!(!is_local_relative_src("a%2Fb.png"));
        assert!(!is_local_relative_src(""));
    }

    /* ---------- zip 夹具助手 ---------- */

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        static SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "sanctum-media-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 写 zip（media 条目为二进制）
    fn write_zip(tag: &str, name: &str, files: &[(&str, Vec<u8>)]) -> std::path::PathBuf {
        let dir = temp_dir(tag);
        let path = dir.join(name);
        let cursor = std::io::Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let options =
            zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (entry, content) in files {
            writer.start_file(*entry, options).unwrap();
            writer.write_all(content).unwrap();
        }
        std::fs::write(&path, writer.finish().unwrap().into_inner()).unwrap();
        path
    }

    fn png_entry(width: u32, height: u32) -> Vec<u8> {
        tiny_png(width, height)
    }

    const DOCX_RELS: &str = r#"<?xml version="1.0"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
 <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image4.png"/>
 <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image5.jpg"/>
 <Relationship Id="rId6" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image6.emf"/>
 <Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image7.svg" TargetMode="External"/>
</Relationships>"#;

    const DOCX_DOCUMENT: &str = r#"<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
 xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
 xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
 xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
 xmlns:v="urn:schemas-microsoft-com:vml">
 <w:body>
  <w:p><w:r><w:t>开头段落</w:t></w:r></w:p>
  <w:p><w:r><w:drawing>
   <wp:inline><wp:docPr name="架构图" descr="系统架构"/><a:graphic><a:graphicData>
    <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
     <pic:blipFill><a:blip r:embed="rId4"/></pic:blipFill>
    </pic:pic>
   </a:graphicData></a:graphic></wp:inline>
  </w:drawing></w:r></w:p>
  <w:tbl>
   <w:tr><w:tc><w:p><w:r><w:t>列A</w:t></w:r></w:p></w:tc>
   <w:tc><w:p><w:r><w:pict><v:shape><v:imagedata r:id="rId5"/></v:shape></w:pict></w:r></w:p></w:tc></w:tr>
  </w:tbl>
  <w:p><w:r><w:pict><v:shape><v:imagedata r:id="rId6"/></v:shape></w:pict></w:r></w:p>
  <w:p><w:r><w:t>结尾</w:t></w:r></w:p>
 </w:body>
</w:document>"#;

    #[test]
    fn docx_extracts_referenced_media_with_tokens_order() {
        // media 含未被引用的 image9.png（不抽）；rels 含外链 image7（不抽）；
        // emf（转换关闭时跳过并标注）；png/jpg 直存
        let path = write_zip(
            "docx",
            "sample.docx",
            &[
                ("word/document.xml", DOCX_DOCUMENT.as_bytes().to_vec()),
                ("word/_rels/document.xml.rels", DOCX_RELS.as_bytes().to_vec()),
                ("word/media/image4.png", png_entry(200, 140)),
                ("word/media/image5.jpg", jpeg_head_fixture(300, 150)),
                ("word/media/image6.emf", b"fake-emf".to_vec()),
                ("word/media/image9.png", png_entry(50, 50)),
            ],
        );
        let mut options = ExtractOptions::default();
        options.convert_vectors = false; // 非 GDI+ 场景：emf 跳过并标注
        let (images, skipped) = extract_media(&path, MediaFormat::Docx, &options).unwrap();
        // 引用键序：rId4（png）、rId5（jpg）；未引用 image9 / 外链 rId7 不出现
        let keys: Vec<&str> = images.iter().map(|image| image.key.as_str()).collect();
        assert_eq!(keys, vec!["rId4", "rId5"]);
        assert_eq!(images[0].mime, "image/png");
        assert_eq!(images[0].width, Some(200));
        assert!(images[0].alt.contains("系统架构"), "{:?}", images[0].alt);
        assert_eq!(images[1].mime, "image/jpeg");
        assert_eq!(images[1].page_no, None, "docx 无页号");
        // emf（转换关闭）→ 标注型跳过
        let emf = skipped.iter().find(|skip| skip.key == "rId6").unwrap();
        assert!(emf.annotate && !emf.reason.is_empty(), "{emf:?}");
    }

    /// DOCX 解析（位置 token）与抽取（键序）联动：token 键与抽取键一一对应
    #[test]
    fn docx_parse_writes_image_tokens_in_paragraphs() {
        let path = write_zip(
            "docx-tok",
            "sample.docx",
            &[
                ("word/document.xml", DOCX_DOCUMENT.as_bytes().to_vec()),
                ("word/_rels/document.xml.rels", DOCX_RELS.as_bytes().to_vec()),
                ("word/media/image4.png", png_entry(200, 140)),
                ("word/media/image5.jpg", jpeg_head_fixture(300, 150)),
            ],
        );
        let content = super::super::ooxml::parse_docx(&path).unwrap();
        let markdown = super::super::blocks_to_markdown(&content.blocks);
        let spans = find_image_token_spans(&markdown);
        assert_eq!(
            spans.iter().map(|(_, _, key)| key.as_str()).collect::<Vec<_>>(),
            vec!["rId4", "rId5", "rId6"],
            "token 键序与文档序一致：{markdown}"
        );
        // 表格单元格内的 token 在管道表行里（替换阶段降级「［图］」）
        let table_row = markdown.lines().find(|line| line.starts_with("| 列A")).unwrap();
        assert!(table_row.contains("IMG:rId5"), "{table_row}");
        // 剥离后预览无控制字符
        assert!(!strip_image_tokens(&markdown).contains('\u{1}'));
    }

    /// AlternateContent（Choice drawing + Fallback pict）引用同一 rId：
    /// 相邻同键去重，同一张图只产出一个 token
    #[test]
    fn docx_alternate_content_dedupes_same_rel() {
        let document = r#"<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
 xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
 xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
 xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
 xmlns:v="urn:schemas-microsoft-com:vml"
 xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
 <w:body><w:p><w:r><mc:AlternateContent>
  <mc:Choice Requires="wps"><w:drawing>
   <wp:inline><a:graphic><a:graphicData>
    <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
     <pic:blipFill><a:blip r:embed="rId4"/></pic:blipFill>
    </pic:pic></a:graphicData></a:graphic></wp:inline>
  </w:drawing></mc:Choice>
  <mc:Fallback><w:pict><v:shape><v:imagedata r:id="rId4"/></v:shape></w:pict></mc:Fallback>
 </mc:AlternateContent></w:r></w:p></w:body>
</w:document>"#;
        let path = write_zip(
            "docx-alt",
            "alt.docx",
            &[
                ("word/document.xml", document.as_bytes().to_vec()),
                ("word/_rels/document.xml.rels", DOCX_RELS.as_bytes().to_vec()),
                ("word/media/image4.png", png_entry(200, 140)),
            ],
        );
        let content = super::super::ooxml::parse_docx(&path).unwrap();
        let markdown = super::super::blocks_to_markdown(&content.blocks);
        assert_eq!(find_image_token_spans(&markdown).len(), 1, "{markdown}");
    }

    const PPTX_SLIDE1: &str = r#"<?xml version="1.0"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
 <p:cSld><p:spTree>
  <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
   <p:txBody><a:p><a:r><a:t>封面</a:t></a:r></a:p></p:txBody></p:sp>
  <p:pic><p:nvPicPr><p:cNvPr name="logo" descr="公司徽标"/><p:nvPr/></p:nvPicPr>
   <p:blipFill><a:blip r:embed="rId2"/></p:blipFill></p:pic>
  <p:sp><p:txBody><a:p><a:r><a:t>正文</a:t></a:r></a:p></p:txBody></p:sp>
 </p:spTree></p:cSld>
</p:sld>"#;

    const PPTX_SLIDE2: &str = r#"<?xml version="1.0"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
 <p:cSld><p:spTree>
  <p:pic><p:nvPicPr><p:cNvPr name="图B"/><p:nvPr/></p:nvPicPr>
   <p:blipFill><a:blip r:embed="rId2"/></p:blipFill></p:pic>
 </p:spTree></p:cSld>
</p:sld>"#;

    #[test]
    fn pptx_extract_keeps_slide_scoped_keys() {
        // 两页共用同名 rel id（rId2）但 media 不同：key 带 slide 序号不串页
        let path = write_zip(
            "pptx",
            "deck.pptx",
            &[
                ("ppt/slides/slide1.xml", PPTX_SLIDE1.as_bytes().to_vec()),
                ("ppt/slides/slide2.xml", PPTX_SLIDE2.as_bytes().to_vec()),
                ("ppt/slides/_rels/slide1.xml.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/></Relationships>"#.as_bytes().to_vec()),
                ("ppt/slides/_rels/slide2.xml.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/chart.png"/></Relationships>"#.as_bytes().to_vec()),
                ("ppt/media/logo.png", png_entry(150, 150)),
                ("ppt/media/chart.png", png_entry(160, 160)),
            ],
        );
        let (images, skipped) = extract_media(&path, MediaFormat::Pptx, &ExtractOptions::default()).unwrap();
        assert_eq!(images.len(), 2, "{skipped:?}");
        assert_eq!(images[0].key, "s1:rId2");
        assert_eq!(images[0].page_no, Some(1));
        assert!(images[0].alt.contains("公司徽标"), "{:?}", images[0].alt);
        assert_eq!(images[1].key, "s2:rId2");
        assert_eq!(images[1].page_no, Some(2));
        // 解析联动：token 段落带 slide 序号键
        let content = super::super::ooxml::parse_pptx(&path).unwrap();
        let markdown = super::super::spreadsheet::slides_to_markdown(&content);
        let spans = find_image_token_spans(&markdown);
        assert_eq!(
            spans.iter().map(|(_, _, key)| key.as_str()).collect::<Vec<_>>(),
            vec!["s1:rId2", "s2:rId2"]
        );
    }

    /// zip 条目逆序（slide2 先写入）：抽取仍按页序产出，seq / 页号与正文页序一致
    #[test]
    fn pptx_extract_sorts_slides_by_page_order() {
        let path = write_zip(
            "pptx-order",
            "deck.pptx",
            &[
                ("ppt/slides/slide2.xml", PPTX_SLIDE2.as_bytes().to_vec()),
                ("ppt/slides/slide1.xml", PPTX_SLIDE1.as_bytes().to_vec()),
                ("ppt/slides/_rels/slide1.xml.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/></Relationships>"#.as_bytes().to_vec()),
                ("ppt/slides/_rels/slide2.xml.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/chart.png"/></Relationships>"#.as_bytes().to_vec()),
                ("ppt/media/logo.png", png_entry(150, 150)),
                ("ppt/media/chart.png", png_entry(160, 160)),
            ],
        );
        let (images, skipped) =
            extract_media(&path, MediaFormat::Pptx, &ExtractOptions::default()).unwrap();
        assert_eq!(images.len(), 2, "{skipped:?}");
        assert_eq!(images[0].key, "s1:rId2", "页面顺序应覆盖 zip 条目顺序");
        assert_eq!(images[0].page_no, Some(1));
        assert_eq!(images[0].order, 0, "seq /「图 N」按页序编号");
        assert_eq!(images[1].key, "s2:rId2");
        assert_eq!(images[1].page_no, Some(2));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn xlsx_extract_maps_drawing_to_sheet_with_anchor() {
        let png_a = png_entry(120, 120);
        let png_b = png_entry(130, 130);
        let path = write_zip(
            "xlsx",
            "book.xlsx",
            &[
                ("[Content_Types].xml", r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>"#.as_bytes().to_vec()),
                ("xl/workbook.xml", r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="库存" sheetId="1" r:id="rId1"/><sheet name="销售" sheetId="2" r:id="rId2"/></sheets></workbook>"#.as_bytes().to_vec()),
                ("xl/_rels/workbook.xml.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>"#.as_bytes().to_vec()),
                ("xl/worksheets/sheet1.xml", r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>"#.as_bytes().to_vec()),
                ("xl/worksheets/sheet2.xml", r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>"#.as_bytes().to_vec()),
                ("xl/worksheets/_rels/sheet1.xml.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdD1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>"#.as_bytes().to_vec()),
                ("xl/worksheets/_rels/sheet2.xml.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>"#.as_bytes().to_vec()),
                ("xl/drawings/drawing1.xml", r#"<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
 <xdr:twoCellAnchor>
  <xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>11</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>
  <xdr:pic><xdr:nvPicPr><xdr:cNvPr name="图表A" descr="月度走势"/><xdr:nvPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rIdImg1"/></xdr:blipFill></xdr:pic>
 </xdr:twoCellAnchor>
 <xdr:twoCellAnchor>
  <xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>
  <xdr:pic><xdr:nvPicPr><xdr:cNvPr/><xdr:nvPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rIdImg2"/></xdr:blipFill></xdr:pic>
 </xdr:twoCellAnchor>
</xdr:wsDr>"#.as_bytes().to_vec()),
                ("xl/drawings/_rels/drawing1.xml.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/><Relationship Id="rIdImg2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image2.png"/></Relationships>"#.as_bytes().to_vec()),
                ("xl/media/image1.png", png_a),
                ("xl/media/image2.png", png_b),
            ],
        );
        let (images, skipped) = extract_media(&path, MediaFormat::Xlsx, &ExtractOptions::default()).unwrap();
        assert_eq!(images.len(), 2, "{skipped:?}");
        assert_eq!(images[0].key, "x1:0");
        assert_eq!(images[0].page_no, Some(1));
        assert!(images[0].alt.contains("月度走势"), "{:?}", images[0].alt);
        assert_eq!(images[1].key, "x1:1");
        // 无 descr 时回退锚点单元格描述（col 0 / row 0 → A1）
        assert!(images[1].alt.contains("A1 附近"), "{:?}", images[1].alt);
        // sheet2 无 drawing → 不产出 x2 组键
        assert!(!images.iter().any(|image| image.page_no == Some(2)));
    }

    /// PDF 夹具：程序化构造两页 PDF，页 1 DCTDecode（JPEG 直存）+ 页 2 Flate RGB + CMYK
    fn pdf_with_images_fixture(tag: &str) -> (std::path::PathBuf, Vec<u8>) {
        use lopdf::{dictionary, Object, Stream};
        let mut doc = lopdf::Document::new();
        let jpeg = jpeg_head_fixture(400, 300);
        // 32×32 RGB 常量像素：足够大才触发 lopdf compress()（压缩省不出 19 字节
        // 时会放弃），且 dict 不声明 Filter（compress 在已有 Filter 时是 no-op）
        let pixels: Vec<u8> = vec![200u8, 100, 50].repeat(200 * 200);
        let mut flate_stream = Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 200, "Height" => 200,
                "ColorSpace" => Object::Name(b"DeviceRGB".to_vec()),
                "BitsPerComponent" => 8,
            },
            pixels,
        );
        flate_stream.compress().expect("Flate 压缩");
        assert!(
            flate_stream.dict.get(b"Filter").is_ok(),
            "夹具应确为 FlateDecode（compress 已设置滤镜）"
        );
        let cmyk = Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 10, "Height" => 10,
                "ColorSpace" => Object::Name(b"DeviceCMYK".to_vec()),
                "BitsPerComponent" => 8,
            },
            vec![0u8; 400],
        );
        // JPXDecode（JPEG2000）：滤镜分支跳过并标注
        let jpx = Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 20, "Height" => 20,
                "ColorSpace" => Object::Name(b"DeviceRGB".to_vec()),
                "BitsPerComponent" => 8,
                "Filter" => Object::Name(b"JPXDecode".to_vec()),
            },
            vec![0u8; 64],
        );
        let jpeg_id = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 400, "Height" => 300,
                "ColorSpace" => Object::Name(b"DeviceRGB".to_vec()),
                "BitsPerComponent" => 8,
                "Filter" => Object::Name(b"DCTDecode".to_vec()),
            },
            jpeg.clone(),
        ));
        let flate_id = doc.add_object(flate_stream);
        let cmyk_id = doc.add_object(cmyk);
        let jpx_id = doc.add_object(jpx);
        let page1_res = doc.add_object(dictionary! {
            "XObject" => dictionary! { "Im1" => Object::Reference(jpeg_id) },
        });
        let page2_res = doc.add_object(dictionary! {
            "XObject" => dictionary! {
                "Im2" => Object::Reference(flate_id),
                "Im3" => Object::Reference(cmyk_id),
                "Im4" => Object::Reference(jpx_id),
            },
        });
        let mut page_ids = Vec::new();
        for res in [page1_res, page2_res] {
            let page_id = doc.add_object(dictionary! {
                "Type" => "Page", "Resources" => Object::Reference(res),
            });
            page_ids.push(page_id);
        }
        let pages_id = doc.add_object(dictionary! {
            "Type" => "Pages",
            "Kids" => Object::Array(page_ids.iter().map(|id| Object::Reference(*id)).collect()),
            "Count" => 2,
        });
        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog", "Pages" => Object::Reference(pages_id),
        });
        doc.trailer.set("Root", Object::Reference(catalog_id));
        let path = temp_dir(tag).join("images.pdf");
        doc.save(&path).expect("保存 PDF 夹具");
        (path, jpeg)
    }

    #[test]
    fn pdf_extracts_dct_and_flate_skips_cmyk_in_page_order() {
        let (path, jpeg) = pdf_with_images_fixture("pdf");
        let (images, skipped) = extract_media(&path, MediaFormat::Pdf, &ExtractOptions::default()).unwrap();
        // 页序正确：页 1 的 DCT（JPEG 原样直存）→ 页 2 的 Flate → PNG
        assert_eq!(images.len(), 2, "{skipped:?}");
        assert_eq!(images[0].key, "p1:0");
        assert_eq!(images[0].page_no, Some(1));
        assert_eq!(images[0].mime, "image/jpeg");
        assert_eq!(images[0].bytes, jpeg, "DCT 原样直存");
        assert_eq!(images[1].key, "p2:0");
        assert_eq!(images[1].mime, "image/png");
        assert_eq!(images[1].width, Some(200));
        assert_eq!(images[1].height, Some(200));
        assert_eq!(sniff_mime(&images[1].bytes), Some("image/png"));
        // CMYK 跳过并标注
        let cmyk = skipped.iter().find(|skip| skip.key == "p2:1").unwrap();
        assert!(cmyk.annotate && cmyk.reason.contains("色彩空间"), "{cmyk:?}");
        // JPX（JPEG2000）跳过并标注
        let jpx = skipped.iter().find(|skip| skip.key == "p2:2").unwrap();
        assert!(jpx.annotate && jpx.reason.contains("JPX"), "{jpx:?}");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn offer_text_image_resolves_relative_and_rejects_escape() {
        let dir = temp_dir("md");
        std::fs::write(dir.join("pic.png"), png_entry(140, 140)).unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/inner.png"), png_entry(140, 140)).unwrap();
        let options = ExtractOptions::default();

        // 相对路径可用（子目录）
        let mut sink = CollectSink::default();
        let mut accepted = 0usize;
        offer_text_image(&dir, "sub/inner.png", "内层".into(), &options, &mut accepted, &mut sink);
        assert_eq!(sink.images.len(), 1, "{:?}", sink.skipped);
        assert_eq!(sink.images[0].key, "sub/inner.png");
        assert_eq!(sink.images[0].mime, "image/png");
        assert_eq!(sink.images[0].alt, "内层");

        // `..` 越界拒绝（base 外的目标，canonicalize 后不落在 base 内）
        let sibling = temp_dir("md-out");
        std::fs::create_dir_all(sibling.join("docs")).unwrap();
        std::fs::create_dir_all(sibling.join("secret")).unwrap();
        std::fs::write(sibling.join("secret/evil.png"), png_entry(140, 140)).unwrap();
        let mut sink = CollectSink::default();
        let mut accepted = 0usize;
        offer_text_image(
            &sibling.join("docs"),
            "../secret/evil.png",
            String::new(),
            &options,
            &mut accepted,
            &mut sink,
        );
        assert!(sink.images.is_empty(), "越界路径不应被接受：{:?}", sink.images);
        assert!(sink.skipped.iter().any(|skip| skip.annotate), "{:?}", sink.skipped);

        // 缺失文件：跳过不标注（md 原样保留）
        let mut sink = CollectSink::default();
        let mut accepted = 0usize;
        offer_text_image(&dir, "missing.png", String::new(), &options, &mut accepted, &mut sink);
        assert!(sink.images.is_empty());
        assert!(!sink.skipped.iter().any(|skip| skip.annotate), "{:?}", sink.skipped);

        // 远程 src：未下载说明（不标注正文）
        let mut sink = CollectSink::default();
        let mut accepted = 0usize;
        offer_text_image(&dir, "https://a/b.png", String::new(), &options, &mut accepted, &mut sink);
        assert!(sink.images.is_empty());
        assert_eq!(sink.skipped[0].reason, "远程图片未下载");

        // 最小边长过滤：小图标静默跳过
        std::fs::write(dir.join("icon.png"), png_entry(40, 40)).unwrap();
        let mut sink = CollectSink::default();
        let mut accepted = 0usize;
        offer_text_image(&dir, "icon.png", String::new(), &options, &mut accepted, &mut sink);
        assert!(sink.images.is_empty());
        assert_eq!(sink.skipped[0].reason, format!("小于最小边长 {}px", options.min_side));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&sibling);
    }

    #[test]
    fn filters_min_side_in_offer_stage() {
        // min_side 过滤在 offer 阶段生效：小图（40×40）静默跳过，正常图保留
        let path = write_zip(
            "filter",
            "many.docx",
            &[
                ("word/document.xml", DOCX_DOCUMENT.as_bytes().to_vec()),
                ("word/_rels/document.xml.rels", DOCX_RELS.as_bytes().to_vec()),
                ("word/media/image4.png", png_entry(40, 40)),
                ("word/media/image5.jpg", jpeg_head_fixture(300, 150)),
            ],
        );
        let (images, skipped) = extract_media(&path, MediaFormat::Docx, &ExtractOptions::default()).unwrap();
        assert_eq!(images.len(), 1, "{images:?}");
        assert_eq!(images[0].key, "rId5", "小图过滤后只留 jpg");
        assert!(skipped.iter().any(|skip| skip.key == "rId4" && skip.reason.contains("最小边长")));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn write_image_file_is_atomic_and_skips_existing() {
        let dir = temp_dir("write");
        let bytes = b"image-bytes".to_vec();
        write_image_file(&dir, "img-abc.png", &bytes).unwrap();
        assert_eq!(std::fs::read(dir.join("img-abc.png")).unwrap(), bytes);
        // 二次写入（同哈希去重重处理）：已存在跳过，不破坏内容
        write_image_file(&dir, "img-abc.png", b"other").unwrap();
        assert_eq!(std::fs::read(dir.join("img-abc.png")).unwrap(), bytes);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
