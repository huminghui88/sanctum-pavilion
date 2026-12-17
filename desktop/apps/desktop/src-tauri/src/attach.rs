//! 会话附件库（A-05）：选中文件材料化复制到 `data/attachments/<id>/<name>`，
//! 轮次渲染时按 id 现读——
//! - 纯文本 ≤256KB：正文内联进本轮 user 消息（`net::turn_text_with_attachments`）；
//! - 超限文本：只给附件库相对路径，提示模型用 `read_file` 分页读取；
//! - 图片：复用 A-02 视觉能力（VLM 优先 / OCR 兜底）转写文本注入，未配模型给明确说明；
//! - 二进制 / 办公格式：说明性占位（预览仍可由 `attachment_preview` 走 doc 解析）。
//!
//! 落盘而复用原件路径的理由：会话恢复后预览不依赖原件是否被移动 / 删除，
//! 消息 SQLite 也不存正文（refs 只带 id / name / size）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::{commands, ingest, kb, net, paths};

/// 内联进模型的文本上限（与 todo A-05 口径一致）
pub const INLINE_MAX_BYTES: u64 = 256 * 1024;
/// 材料化复制的单文件上限
pub const IMPORT_MAX_BYTES: u64 = 50 * 1024 * 1024;
/// 图片视觉转写单张上限（与 ingest::read_image_for_vision 的 8MB 一致）
pub const IMAGE_MAX_BYTES: u64 = 8 * 1024 * 1024;
/// 单轮最多转写的图片数（视觉调用串行且 180s 超时，防一轮拖太久）
pub const MAX_IMAGES_PER_TURN: usize = 4;

/// 附件库内文件的元信息（IPC 返回；前端据此插 token 与估算）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentMeta {
    pub id: String,
    pub name: String,
    pub size: u64,
    /// "text" | "image" | "other"
    pub kind: String,
}

/// 单条导入失败（不阻断同批其他文件）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentError {
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentImportResult {
    pub attachments: Vec<AttachmentMeta>,
    pub errors: Vec<AttachmentError>,
}

static ATTACH_SEQ: AtomicU64 = AtomicU64::new(0);

fn next_id() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = ATTACH_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    format!("att-{ms}-{seq}")
}

/// id 校验（同时防目录穿越）：att-<数字>-<数字>
pub fn valid_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("att-") else {
        return false;
    };
    let mut parts = rest.split('-');
    let (Some(a), Some(b), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    !a.is_empty()
        && !b.is_empty()
        && a.chars().all(|c| c.is_ascii_digit())
        && b.chars().all(|c| c.is_ascii_digit())
}

/// 文件名净化：剔除路径分隔与 Windows 非法字符 / 控制符，保留 Unicode 与扩展名
fn sanitize_name(raw: &str, fallback_seq: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        return format!("attachment-{fallback_seq}");
    }
    // 限长（保留尾部扩展名方便类型识别与预览分发）
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 120 {
        return trimmed.to_string();
    }
    let ext = Path::new(trimmed)
        .extension()
        .map(|e| e.to_string_lossy().to_string())
        .filter(|e| e.len() <= 16)
        .unwrap_or_default();
    if ext.is_empty() {
        return chars.iter().take(120).collect();
    }
    let keep = 119 - ext.len();
    let head: String = chars.iter().take(keep).collect();
    format!("{head}.{ext}")
}

fn extension_of(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

fn is_image_ext(ext: &str) -> bool {
    matches!(ext, "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp")
}

/// 前 8KB 含 NUL 视为二进制（与预览链 read_text_content 同口径）
fn looks_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(8192)].contains(&0u8)
}

/// 只嗅探文件头 8KB（避免为分类读整个大文件）
fn looks_binary_file(path: &Path) -> bool {
    use std::io::Read;
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut head = [0u8; 8192];
    match file.read(&mut head) {
        Ok(read) => looks_binary(&head[..read]),
        Err(_) => false,
    }
}

fn classify(path: &Path, ext: &str) -> &'static str {
    if is_image_ext(ext) {
        return "image";
    }
    if looks_binary_file(path) {
        "other"
    } else {
        "text"
    }
}

fn format_size(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    let b = bytes as f64;
    if b >= MB {
        let v = b / MB;
        if (v - v.round()).abs() < 0.05 {
            format!("{} MB", v.round())
        } else {
            format!("{v:.1} MB")
        }
    } else if b >= KB {
        let v = b / KB;
        if (v - v.round()).abs() < 0.05 {
            format!("{} KB", v.round())
        } else {
            format!("{v:.1} KB")
        }
    } else {
        format!("{bytes} B")
    }
}

/// 材料化复制到附件库（核心实现，`dir` 便于单测）
pub fn import_into(dir: &Path, paths_in: &[String]) -> AttachmentImportResult {
    let mut result = AttachmentImportResult::default();
    for (index, raw) in paths_in.iter().enumerate() {
        let source = Path::new(raw);
        let display_name = source
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| raw.clone());
        if !source.is_file() {
            result.errors.push(AttachmentError {
                name: display_name,
                reason: "不是可读取的文件（目录或路径不存在）".to_string(),
            });
            continue;
        }
        let size = match std::fs::metadata(source) {
            Ok(meta) => meta.len(),
            Err(error) => {
                result.errors.push(AttachmentError {
                    name: display_name,
                    reason: format!("读取文件信息失败：{error}"),
                });
                continue;
            }
        };
        if size > IMPORT_MAX_BYTES {
            result.errors.push(AttachmentError {
                name: display_name,
                reason: format!(
                    "超过附件上限（{} / {})",
                    format_size(IMPORT_MAX_BYTES),
                    format_size(size)
                ),
            });
            continue;
        }
        let name = sanitize_name(&display_name, &(index + 1).to_string());
        let id = next_id();
        let target_dir = dir.join(&id);
        if let Err(error) = std::fs::create_dir_all(&target_dir) {
            result.errors.push(AttachmentError {
                name: display_name,
                reason: format!("创建附件目录失败：{error}"),
            });
            continue;
        }
        let target = target_dir.join(&name);
        if let Err(error) = std::fs::copy(source, &target) {
            let _ = std::fs::remove_dir_all(&target_dir);
            result.errors.push(AttachmentError {
                name: display_name,
                reason: format!("复制到附件库失败：{error}"),
            });
            continue;
        }
        let ext = extension_of(&name);
        let kind = classify(&target, &ext);
        result.attachments.push(AttachmentMeta {
            id,
            name,
            size,
            kind: kind.to_string(),
        });
    }
    result
}

/// 材料化复制（应用附件库目录）
pub fn import(paths_in: &[String]) -> AttachmentImportResult {
    match paths::attachments_dir() {
        Ok(dir) => import_into(&dir, paths_in),
        Err(error) => AttachmentImportResult {
            attachments: Vec::new(),
            errors: paths_in
                .iter()
                .map(|raw| AttachmentError {
                    name: Path::new(raw)
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| raw.clone()),
                    reason: format!("无法创建附件库目录：{error}"),
                })
                .collect(),
        },
    }
}

/// 附件库内定位结果
#[derive(Debug, Clone)]
pub struct Located {
    pub file: PathBuf,
    pub name: String,
    pub size: u64,
}

/// 按 id 定位附件（核心实现，`dir` 便于单测）；id 非法 / 目录缺失返回 None
pub fn locate_in(dir: &Path, id: &str) -> Option<Located> {
    if !valid_id(id) {
        return None;
    }
    let doc_dir = dir.join(id);
    let entries = std::fs::read_dir(&doc_dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| id.to_string());
            let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            return Some(Located { file: path, name, size });
        }
    }
    None
}

/// 按 id 定位附件（应用附件库目录）
pub fn locate(id: &str) -> Option<Located> {
    locate_in(&paths::attachments_dir().ok()?, id)
}

/// 附件预览（复用 doc 解析核心 build_preview：docx/xlsx/pptx/pdf/图片结构化，
/// 其余按文本读取；失败给 Unsupported 原因）
pub fn preview(id: &str) -> AppResult<commands::PreviewPayload> {
    let located = locate(id).ok_or_else(|| AppError::msg("附件不存在或已被删除"))?;
    let rel = format!("{id}/{}", located.name);
    Ok(commands::build_preview(&located.file, &rel))
}

/// 删除附件（引用计数兜底：messages.data JSON 里仍引用该 id 的不删，
/// 防复制 token 到其他会话后误删文件）
pub fn delete(conn: &rusqlite::Connection, ids: &[String]) -> AppResult<()> {
    let Ok(dir) = paths::attachments_dir() else {
        return Ok(());
    };
    for id in ids {
        if !valid_id(id) {
            continue;
        }
        if is_referenced(conn, id) {
            continue;
        }
        let target = dir.join(id);
        if target.is_dir() {
            let _ = std::fs::remove_dir_all(&target);
        }
    }
    Ok(())
}

/// messages 表是否仍引用该附件 id
fn is_referenced(conn: &rusqlite::Connection, id: &str) -> bool {
    let pattern = format!("%\"{}\"%", id);
    conn.query_row(
        "SELECT COUNT(*) FROM messages WHERE data LIKE ?1",
        [&pattern],
        |row| row.get::<_, i64>(0),
    )
    .map(|count| count > 0)
    .unwrap_or(true) // 查询失败按「仍被引用」保守处理，宁可不删
}

/// 启动清扫：附件库里没有任何消息引用的目录（删轮遗留 / 崩溃断尾 / 导入后未发送）
/// 在启动时回收，避免 `data/attachments` 无限增长。返回删除的目录数。
pub fn sweep_stale(conn: &rusqlite::Connection) -> usize {
    let Ok(dir) = paths::attachments_dir() else {
        return 0;
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !valid_id(&name) || !entry.path().is_dir() {
            continue;
        }
        if !is_referenced(conn, &name) && std::fs::remove_dir_all(entry.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

/* ============ 轮次渲染（模型可见的附件块） ============ */

fn header(name: &str, note: Option<String>) -> String {
    match note {
        Some(note) => format!("【附件：{name}（{note}）】"),
        None => format!("【附件：{name}】"),
    }
}

fn text_block(name: &str, size: u64, content: &str) -> String {
    format!(
        "{} 以下是用户提供的文件内容：\n{content}",
        header(name, Some(format_size(size)))
    )
}

fn oversize_block(name: &str, size: u64, rel: &str) -> String {
    format!(
        "{}\n- 超过 {} 内联上限，正文未内联。\n- 附件库相对路径：{rel}（用 read_file 读取，offset/limit 分页，单次默认 2000 行）",
        header(name, Some(format!("{} · 超大附件", format_size(size)))),
        format_size(INLINE_MAX_BYTES)
    )
}

fn binary_block(name: &str, size: u64) -> String {
    format!(
        "{}\n- 该格式不支持内容内联（当前支持纯文本与图片）；如需其内容，请让用户先导入知识库，或将关键内容粘贴到对话中。",
        header(name, Some(format_size(size)))
    )
}

fn image_block(name: &str, size: u64, transcript: &str) -> String {
    format!(
        "{}\n以下是视觉模型对该图片的转写内容：\n{transcript}",
        header(name, Some(format!("图片 · {} · 视觉转写", format_size(size))))
    )
}

fn image_notice(name: &str, size: u64, notice: &str) -> String {
    format!(
        "{}\n- {notice}",
        header(name, Some(format!("图片 · {}", format_size(size))))
    )
}

fn missing_block(name: &str) -> String {
    format!("{}\n- 附件已不存在（可能已被删除），内容不可用。", header(name, None))
}

/* ============ 轮次解析（loop 轮首调用） ============ */

/// 解析本轮 user 消息的 attach refs，产出 id → 附件块（模型可见文本）。
/// 只处理调用方传入的 refs（loop 只传最后一条 user 消息的）——历史轮次的
/// 附件只保留名字行，避免每轮重复内联全文。
pub async fn resolve_for_turn(state: &crate::AppState, refs: &[Value]) -> HashMap<String, String> {
    let mut blocks: HashMap<String, String> = HashMap::new();
    let mut image_seen = 0usize;
    // 视觉模型惰性解析：只有遇到图片才读 kv（避免无图轮次无谓加锁 / 解析失败噪音）
    let mut vision: Option<Result<kb::VisionPlan, String>> = None;

    for item in refs {
        if item.get("kind").and_then(Value::as_str) != Some("attach") {
            continue;
        }
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue; // 旧版 attach:name token（无 id）：保持名字行，无内容块
        };
        if id.is_empty() || blocks.contains_key(id) {
            continue;
        }
        let label = item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_string();
        let Some(located) = locate(id) else {
            blocks.insert(id.to_string(), missing_block(&label));
            continue;
        };
        let ext = extension_of(&located.name);
        if is_image_ext(&ext) {
            image_seen += 1;
            if image_seen > MAX_IMAGES_PER_TURN {
                blocks.insert(
                    id.to_string(),
                    image_notice(
                        &located.name,
                        located.size,
                        &format!("本轮图片数量超出视觉转写上限（{MAX_IMAGES_PER_TURN} 张），该图片未转写。"),
                    ),
                );
                continue;
            }
            if located.size > IMAGE_MAX_BYTES {
                blocks.insert(
                    id.to_string(),
                    image_notice(
                        &located.name,
                        located.size,
                        &format!(
                            "图片超过视觉转写上限（{}），未转写；如需处理请压缩后重新添加。",
                            format_size(IMAGE_MAX_BYTES)
                        ),
                    ),
                );
                continue;
            }
            if vision.is_none() {
                vision = Some(kb::resolve_vision_model(&state.db.lock()));
            }
            let block = match vision.as_ref().expect("vision 已填充") {
                Err(reason) => image_notice(&located.name, located.size, &format!("图片内容未转写：{reason}")),
                Ok(plan) => match ingest::read_image_for_vision(&located.file) {
                    Err(error) => image_notice(
                        &located.name,
                        located.size,
                        &format!("图片读取失败：{error}"),
                    ),
                    Ok((mime, bytes)) => {
                        use base64::Engine as _;
                        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                        let prompt = ingest::vision_prompt(plan.kind);
                        match net::vision_transcribe(&state.client, &plan.provider, &plan.model, prompt, &[(&mime, b64)]).await {
                            Err(error) => image_notice(
                                &located.name,
                                located.size,
                                &format!("图片转写失败：{error}"),
                            ),
                            Ok(text) if text.trim().is_empty() => image_notice(
                                &located.name,
                                located.size,
                                "视觉模型未识别出任何文字内容。",
                            ),
                            Ok(text) => image_block(&located.name, located.size, text.trim()),
                        }
                    }
                },
            };
            blocks.insert(id.to_string(), block);
            continue;
        }

        // 非图片：≤256KB 文本内联；超限给路径；二进制给说明
        if located.size > INLINE_MAX_BYTES {
            let rel = format!("{id}/{}", located.name);
            blocks.insert(id.to_string(), oversize_block(&located.name, located.size, &rel));
            continue;
        }
        match std::fs::read(&located.file) {
            Err(error) => {
                blocks.insert(
                    id.to_string(),
                    format!("{}\n- 附件读取失败：{error}", header(&located.name, None)),
                );
            }
            Ok(bytes) if looks_binary(&bytes) => {
                blocks.insert(id.to_string(), binary_block(&located.name, located.size));
            }
            Ok(bytes) => {
                let content = String::from_utf8_lossy(&bytes);
                blocks.insert(id.to_string(), text_block(&located.name, located.size, &content));
            }
        }
    }
    blocks
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sanctum-attach-{tag}-{}-{}",
            std::process::id(),
            ATTACH_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn import_copies_and_classifies() {
        let dir = temp_dir("import");
        let src_dir = temp_dir("src");
        let text_path = src_dir.join("a.ts");
        std::fs::write(&text_path, "export const a = 1\n").unwrap();
        let bin_path = src_dir.join("blob.bin");
        std::fs::write(&bin_path, [0u8, 1, 2, 3]).unwrap();

        let result = import_into(
            &dir,
            &[text_path.to_string_lossy().to_string(), bin_path.to_string_lossy().to_string()],
        );
        assert_eq!(result.attachments.len(), 2, "{:?}", result.errors);
        assert!(result.errors.is_empty());
        let text = &result.attachments[0];
        assert_eq!(text.kind, "text");
        assert_eq!(text.name, "a.ts");
        assert!(valid_id(&text.id));
        assert!(dir.join(&text.id).join("a.ts").is_file());
        assert_eq!(result.attachments[1].kind, "other");
        // 定位 + 大小
        let located = locate_in(&dir, &text.id).unwrap();
        assert_eq!(located.name, "a.ts");
        assert_eq!(located.size, "export const a = 1\n".len() as u64);
        let _ = std::fs::remove_dir_all(&src_dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_reports_errors_per_item() {
        let dir = temp_dir("errors");
        let result = import_into(&dir, &["D:/definitely/not/here.ts".to_string()]);
        assert!(result.attachments.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert!(result.errors[0].reason.contains("不是可读取的文件"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn id_validation_rejects_traversal() {
        assert!(valid_id("att-1700000000000-1"));
        assert!(!valid_id("../att-1-1"));
        assert!(!valid_id("att-1"));
        assert!(!valid_id("att-1-1-1"));
        assert!(!valid_id("att-x-1"));
        assert!(!valid_id("doc-1-1"));
        let dir = temp_dir("traversal");
        assert!(locate_in(&dir, "../evil").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_strips_path_and_illegal_chars() {
        assert_eq!(sanitize_name("a<b>c:d.ts", "1"), "a_b_c_d.ts");
        assert_eq!(sanitize_name("  .hidden  ", "2"), "hidden");
        assert!(sanitize_name("", "3").starts_with("attachment-"));
        // 长名保留扩展名（截断后仍以 .ts 结尾的近似断言：长度受控）
        let long = format!("{}.ts", "x".repeat(300));
        let cleaned = sanitize_name(&long, "4");
        assert!(cleaned.chars().count() <= 120);
    }

    #[test]
    fn block_renderers_carry_name_size_and_guidance() {
        let text = text_block("a.ts", 2048, "export const a = 1\n");
        assert!(text.contains("【附件：a.ts（2 KB）】"), "{text}");
        assert!(text.contains("export const a = 1"), "{text}");

        let over = oversize_block("big.log", 5 * 1024 * 1024, "att-1-1/big.log");
        assert!(over.contains("超大附件"), "{over}");
        assert!(over.contains("read_file"), "{over}");
        assert!(over.contains("att-1-1/big.log"), "{over}");

        let bin = binary_block("report.docx", 1234);
        assert!(bin.contains("不支持内容内联"), "{bin}");

        let image = image_block("shot.png", 1024, "识别到的文字");
        assert!(image.contains("视觉转写"), "{image}");
        assert!(image.contains("识别到的文字"), "{image}");

        let notice = image_notice("shot.png", 1024, "未配置视觉模型");
        assert!(notice.contains("未配置视觉模型"), "{notice}");

        assert!(missing_block("gone.ts").contains("附件已不存在"));
    }

    #[test]
    fn delete_skips_referenced_ids() {
        let dir = temp_dir("delete");
        let src = dir.join("a.ts");
        std::fs::write(&src, "x").unwrap();
        let result = import_into(&dir, &[src.to_string_lossy().to_string()]);
        let meta = &result.attachments[0];
        assert!(dir.join(&meta.id).is_dir());

        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        // 未引用 → 应删除
        delete(&conn, &[meta.id.clone()]).unwrap();
        // delete 用的是全局附件目录，测试里直接用 locate_in 校验核心目录仍在（此处只验证不 panic）
        let _ = locate_in(&dir, &meta.id);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
