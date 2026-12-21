//! 文件检查点 / 回退（B-05，对标 ZCode `performFileMutation` + `file-rewind` 安全预检）。
//!
//! 捕获时机在工具执行层：`write_file` / `edit_file` 调用前读 before 原始字节，
//! 调用后读回 after（即使工具报错也读回，覆盖「写盘后失败」）；内容与存在性都
//! 未变则不入库。检查点按前端 assistant 消息 id 归属，回退时按消息区间取用。
//!
//! 回退安全口径对齐 ZCode `file-rewind.ts`：无缺口、同文件相邻检查点连续
//! （`before == 上一笔 after`）、当前文件 == 最后一笔 after、路径仍在当前工作区
//! 根内；任一文件 unsafe 即整轮拒绝文件恢复，只允许「仅截断历史」。文件写入
//! 先记录 journal，失败按逆序补偿，避免半回退。
//!
//! `run_command` / MCP 的文件改动无法在进程外拦截，不进入检查点（ZCode 的
//! bash-ignored 同口径），由前端回退弹窗明确告警。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use rusqlite::{params, params_from_iter, Connection};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::fsops::{self, DiffHunk};

/// 每会话保留的检查点条数上限（超出按 id 倒序裁剪）
pub const CHECKPOINT_KEEP_PER_SESSION: usize = 500;
/// 每会话 before + after BLOB 总字节上限（128MB）
pub const CHECKPOINT_MAX_BYTES_PER_SESSION: u64 = 128 * 1024 * 1024;
/// 单个文件快照读取上限（写入工具本身 2MB；留出二进制 / 未来工具余量）
pub const CHECKPOINT_CONTENT_CAP: u64 = 8 * 1024 * 1024;
const BINARY_SNIFF_BYTES: usize = 8192;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckpointKind {
    Write,
    Edit,
}

#[derive(Debug)]
pub struct PendingCheckpoint {
    pub session_id: String,
    pub message_id: String,
    pub root: String,
    pub rel_path: String,
    pub abs_path: PathBuf,
    pub action: &'static str,
    pub before_exists: bool,
    pub before: Option<Vec<u8>>,
    pub gap: bool,
}

/// 写入前快照。无 assistant 消息 id / 路径非法时返回 None（工具照常执行，只是不可回退）。
pub fn begin(
    roots: &[String],
    session_id: &str,
    message_id: Option<&str>,
    kind: CheckpointKind,
    rel: &str,
) -> Option<PendingCheckpoint> {
    let message_id = message_id?.trim();
    if message_id.is_empty() || session_id.trim().is_empty() {
        return None;
    }
    let rel = crate::commands::normalize_rel(rel).ok()?;
    let (abs_path, created) = match kind {
        CheckpointKind::Write => {
            let (target, _, created) = fsops::resolve_write_target(roots, &rel).ok()?;
            (target, created)
        }
        CheckpointKind::Edit => {
            let target = crate::commands::resolve_workspace_file(roots, &rel).ok()?;
            (target, false)
        }
    };
    let action = match kind {
        CheckpointKind::Write if created => "create",
        CheckpointKind::Write => "overwrite",
        CheckpointKind::Edit => "edit",
    };
    let (before_exists, before, gap) = if created {
        (false, None, false)
    } else {
        match read_state(&abs_path) {
            ReadState::Missing => (false, None, false),
            ReadState::Bytes(bytes) => (true, Some(bytes), false),
            ReadState::TooLarge | ReadState::Failed(_) => (true, None, true),
        }
    };
    let root = locate_root(roots, &abs_path)?;
    let abs_path = canonical_target(&abs_path);
    Some(PendingCheckpoint {
        session_id: session_id.to_string(),
        message_id: message_id.to_string(),
        root,
        rel_path: rel,
        abs_path,
        action,
        before_exists,
        before,
        gap,
    })
}

/// 工具执行后读回 after 并入库；内容未变 / 无法读取时按缺口处理。
/// 失败不阻断工具本身（调用方忽略返回值即可）。
pub fn finish(conn: &Connection, pending: PendingCheckpoint) -> AppResult<()> {
    let abs_path = canonical_target(&pending.abs_path);
    let (after_exists, after, after_gap) = match read_state(&abs_path) {
        ReadState::Missing => (false, None, false),
        ReadState::Bytes(bytes) => (true, Some(bytes), false),
        ReadState::TooLarge | ReadState::Failed(_) => (true, None, true),
    };
    let gap = pending.gap || after_gap;
    if !gap && pending.before_exists == after_exists && pending.before == after {
        return Ok(());
    }
    insert(conn, &pending, &abs_path, after_exists, after.as_deref(), gap)?;
    prune(conn, &pending.session_id)?;
    Ok(())
}

fn insert(
    conn: &Connection,
    pending: &PendingCheckpoint,
    abs_path: &Path,
    after_exists: bool,
    after: Option<&[u8]>,
    gap: bool,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO file_checkpoints (
           session_id, message_id, abs_path, rel_path, root, action,
           before_exists, before, after_exists, after, gap, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            pending.session_id,
            pending.message_id,
            abs_path.to_string_lossy(),
            pending.rel_path,
            pending.root,
            pending.action,
            pending.before_exists as i64,
            pending.before,
            after_exists as i64,
            after,
            gap as i64,
            now_ms(),
        ],
    )?;
    Ok(())
}

/// 每会话按条数 + 总字节裁剪（保留最新）。
fn prune(conn: &Connection, session_id: &str) -> AppResult<()> {
    let mut stmt = conn.prepare(
        "SELECT id, COALESCE(length(before), 0) + COALESCE(length(after), 0)
         FROM file_checkpoints WHERE session_id = ?1 ORDER BY id DESC",
    )?;
    let rows = stmt.query_map([session_id], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
    })?;
    let mut kept = 0usize;
    let mut bytes = 0i64;
    let mut doomed = Vec::new();
    for row in rows {
        let (id, size) = row?;
        if kept < CHECKPOINT_KEEP_PER_SESSION
            && bytes.saturating_add(size) <= CHECKPOINT_MAX_BYTES_PER_SESSION as i64
        {
            kept += 1;
            bytes += size;
        } else {
            doomed.push(id);
        }
    }
    drop(stmt);
    for id in doomed {
        conn.execute("DELETE FROM file_checkpoints WHERE id = ?1", [id])?;
    }
    Ok(())
}

/// 会话删除时清理该会话全部检查点。
pub fn delete_for_session(conn: &Connection, session_id: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM file_checkpoints WHERE session_id = ?1",
        [session_id],
    )?;
    Ok(())
}

/// 启动清扫：会话已不存在的孤儿检查点（崩溃 / fork 半成品）。
pub fn sweep_orphans(conn: &Connection) -> usize {
    conn.execute(
        "DELETE FROM file_checkpoints
         WHERE session_id NOT IN (SELECT id FROM sessions)",
        [],
    )
    .unwrap_or(0)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindInput {
    pub session_id: String,
    /// 要移除的消息 id（目标轮及之后的完整后缀）
    pub message_ids: Vec<String>,
    /// 当前项目工作区根；无项目会话传空数组（后端补 scratch 根）
    #[serde(default)]
    pub workspace_roots: Vec<String>,
    /// false = 仅截断历史；true = 先恢复文件（预检不安全则整轮拒绝）
    pub restore_files: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointPreview {
    pub safe: Vec<SafeFile>,
    pub unsafe_files: Vec<UnsafeFile>,
    pub can_apply: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeFile {
    /// 展示路径（多根时可能是「根名/相对路径」）
    pub path: String,
    /// 同一 abs path 的其他相对路径写法（前端与过程步骤路径匹配用）
    pub aliases: Vec<String>,
    /// restore = 恢复到 before；delete = 回到「原不存在」
    pub action: String,
    pub writes: usize,
    /// 当前内容 → before 的行级 diff（二进制为空）
    pub patch: Vec<DiffHunk>,
    pub binary: bool,
    pub size_before: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnsafeFile {
    pub path: String,
    /// external_modified / checkpoint_missing / discontinuous / file_read_failed / outside_workspace
    pub reason: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindOutcome {
    pub restored: Vec<String>,
    pub deleted: Vec<String>,
    pub removed_messages: usize,
    pub unsafe_files: Vec<UnsafeFile>,
}

/// 回退预览：只读，不写文件、不改历史。
pub fn preview(
    conn: &Connection,
    session_id: &str,
    message_ids: &[String],
    workspace_roots: &[String],
    scratch: Option<&Path>,
) -> AppResult<CheckpointPreview> {
    let rows = load_rows(conn, session_id, message_ids)?;
    let roots = resolve_roots(workspace_roots, scratch);
    let mut safe = Vec::new();
    let mut unsafe_files = Vec::new();
    for group in group_rows(rows) {
        match build_plan(&group, &roots) {
            Ok(plan) => safe.push(to_safe(&plan)),
            Err(file) => unsafe_files.push(file),
        }
    }
    safe.sort_by(|left, right| left.path.cmp(&right.path));
    unsafe_files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(CheckpointPreview {
        can_apply: unsafe_files.is_empty(),
        safe,
        unsafe_files,
    })
}

/// 回退：可选恢复文件 + 删除检查点与消息行（同一事务）。
pub fn rewind(
    conn: &mut Connection,
    input: &RewindInput,
    scratch: Option<&Path>,
) -> AppResult<RewindOutcome> {
    if input.message_ids.is_empty() {
        return Ok(RewindOutcome {
            restored: Vec::new(),
            deleted: Vec::new(),
            removed_messages: 0,
            unsafe_files: Vec::new(),
        });
    }

    let rows = load_rows(conn, &input.session_id, &input.message_ids)?;
    let roots = resolve_roots(&input.workspace_roots, scratch);
    let mut plans = Vec::new();
    let mut unsafe_files = Vec::new();
    for group in group_rows(rows) {
        match build_plan(&group, &roots) {
            Ok(plan) => plans.push(plan),
            Err(file) => unsafe_files.push(file),
        }
    }
    if input.restore_files && !unsafe_files.is_empty() {
        return Err(AppError::msg(format!(
            "存在 {} 个无法安全恢复的文件，请选择仅截断历史",
            unsafe_files.len()
        )));
    }

    let mut restored = Vec::new();
    let mut deleted = Vec::new();
    let mut journal: Vec<JournalEntry> = Vec::new();
    if input.restore_files {
        for plan in &plans {
            journal.push(JournalEntry {
                abs_path: plan.abs_path.clone(),
                existed: plan.current_exists,
                bytes: plan.current.clone(),
            });
            let result = if plan.before_exists {
                ensure_restore_target(&plan.abs_path, &roots).and_then(|_| {
                    fsops::atomic_write(&plan.abs_path, plan.before.as_deref().unwrap_or(&[]))
                })
            } else if !within_roots(&plan.abs_path, &roots) {
                Err(AppError::msg("恢复路径超出工作区范围，已拒绝"))
            } else {
                match std::fs::remove_file(&plan.abs_path) {
                    Ok(()) => Ok(()),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    Err(error) => Err(AppError::msg(format!("删除失败：{error}"))),
                }
            };
            if let Err(error) = result {
                let _ = compensate(&journal);
                return Err(error);
            }
            if plan.before_exists {
                restored.push(plan.path.clone());
            } else {
                deleted.push(plan.path.clone());
            }
        }
    }

    let tx_result = (|| -> AppResult<usize> {
        let tx = conn.transaction()?;
        let mut removed = 0usize;
        for message_id in &input.message_ids {
            tx.execute(
                "DELETE FROM file_checkpoints WHERE session_id = ?1 AND message_id = ?2",
                params![input.session_id, message_id],
            )?;
            removed += tx.execute(
                "DELETE FROM messages WHERE session_id = ?1 AND id = ?2",
                params![input.session_id, message_id],
            )?;
        }
        tx.execute(
            "UPDATE sessions SET updated_at = ?1 WHERE id = ?2",
            params![now_ms(), input.session_id],
        )?;
        tx.commit()?;
        Ok(removed)
    })();

    match tx_result {
        Ok(removed_messages) => Ok(RewindOutcome {
            restored,
            deleted,
            removed_messages,
            unsafe_files,
        }),
        Err(error) => {
            if input.restore_files {
                let _ = compensate(&journal);
            }
            Err(error)
        }
    }
}

/* ============ 内部结构 ============ */

#[derive(Debug, Clone)]
struct Row {
    id: i64,
    abs_path: String,
    rel_path: String,
    before_exists: bool,
    before: Option<Vec<u8>>,
    after_exists: bool,
    after: Option<Vec<u8>>,
    gap: bool,
}

#[derive(Debug, Clone)]
struct FilePlan {
    path: String,
    aliases: Vec<String>,
    abs_path: PathBuf,
    before_exists: bool,
    before: Option<Vec<u8>>,
    current_exists: bool,
    current: Option<Vec<u8>>,
    action: &'static str,
    writes: usize,
}

struct JournalEntry {
    abs_path: PathBuf,
    existed: bool,
    bytes: Option<Vec<u8>>,
}

enum ReadState {
    Missing,
    Bytes(Vec<u8>),
    TooLarge,
    Failed(String),
}

fn load_rows(conn: &Connection, session_id: &str, message_ids: &[String]) -> AppResult<Vec<Row>> {
    if message_ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = std::iter::repeat("?")
        .take(message_ids.len())
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT id, abs_path, rel_path, before_exists, before, after_exists, after, gap
         FROM file_checkpoints
         WHERE session_id = ?1 AND message_id IN ({placeholders})
         ORDER BY id"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut values: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(message_ids.len() + 1);
    values.push(&session_id);
    for message_id in message_ids {
        values.push(message_id);
    }
    let rows = stmt.query_map(params_from_iter(values), |row| {
        Ok(Row {
            id: row.get(0)?,
            abs_path: row.get(1)?,
            rel_path: row.get(2)?,
            before_exists: row.get::<_, i64>(3)? != 0,
            before: row.get(4)?,
            after_exists: row.get::<_, i64>(5)? != 0,
            after: row.get(6)?,
            gap: row.get::<_, i64>(7)? != 0,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn group_rows(rows: Vec<Row>) -> Vec<Vec<Row>> {
    let mut groups: BTreeMap<String, Vec<Row>> = BTreeMap::new();
    for row in rows {
        groups.entry(row.abs_path.clone()).or_default().push(row);
    }
    groups
        .into_values()
        .map(|mut group| {
            group.sort_by_key(|row| row.id);
            group
        })
        .collect()
}

fn build_plan(rows: &[Row], roots: &[PathBuf]) -> Result<FilePlan, UnsafeFile> {
    let first = &rows[0];
    let last = rows.last().expect("group is non-empty");
    let path = first.rel_path.clone();
    let mut aliases: Vec<String> = rows.iter().map(|row| row.rel_path.clone()).collect();
    aliases.sort();
    aliases.dedup();

    if rows.iter().any(|row| row.gap) {
        return Err(UnsafeFile {
            path,
            reason: "checkpoint_missing".to_string(),
            detail: Some("检查点内容缺失或文件过大，无法安全恢复".to_string()),
        });
    }
    for pair in rows.windows(2) {
        let previous = &pair[0];
        let next = &pair[1];
        if previous.after_exists != next.before_exists || previous.after != next.before {
            return Err(UnsafeFile {
                path,
                reason: "discontinuous".to_string(),
                detail: Some("两次工具写入之间存在外部修改".to_string()),
            });
        }
    }

    let abs_path = PathBuf::from(&last.abs_path);
    if !within_roots(&abs_path, roots) {
        return Err(UnsafeFile {
            path,
            reason: "outside_workspace".to_string(),
            detail: Some("文件已不在当前工作区根内".to_string()),
        });
    }
    let (current_exists, current) = match read_state(&abs_path) {
        ReadState::Missing => (false, None),
        ReadState::Bytes(bytes) => (true, Some(bytes)),
        ReadState::TooLarge => {
            return Err(UnsafeFile {
                path,
                reason: "file_read_failed".to_string(),
                detail: Some("当前文件超过 8MB".to_string()),
            });
        }
        ReadState::Failed(detail) => {
            return Err(UnsafeFile {
                path,
                reason: "file_read_failed".to_string(),
                detail: Some(detail),
            });
        }
    };
    if current_exists != last.after_exists || current != last.after {
        return Err(UnsafeFile {
            path,
            reason: "external_modified".to_string(),
            detail: Some("文件在检查点之后被外部修改".to_string()),
        });
    }

    let action = if first.before_exists {
        "restore"
    } else {
        "delete"
    };
    Ok(FilePlan {
        path,
        aliases,
        abs_path,
        before_exists: first.before_exists,
        before: first.before.clone(),
        current_exists,
        current,
        action,
        writes: rows.len(),
    })
}

fn to_safe(plan: &FilePlan) -> SafeFile {
    let binary = is_binary(plan.before.as_deref()) || is_binary(plan.current.as_deref());
    let patch = if binary {
        Vec::new()
    } else {
        let current_text =
            String::from_utf8_lossy(plan.current.as_deref().unwrap_or(&[])).into_owned();
        let before_text = if plan.before_exists {
            String::from_utf8_lossy(plan.before.as_deref().unwrap_or(&[])).into_owned()
        } else {
            String::new()
        };
        fsops::diff_lines(&current_text, &before_text)
    };
    SafeFile {
        path: plan.path.clone(),
        aliases: plan.aliases.clone(),
        action: plan.action.to_string(),
        writes: plan.writes,
        patch,
        binary,
        size_before: plan.before.as_ref().map_or(0, |bytes| bytes.len()),
    }
}

fn resolve_roots(workspace_roots: &[String], scratch: Option<&Path>) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = workspace_roots
        .iter()
        .filter_map(|root| std::fs::canonicalize(root).ok())
        .collect();
    if let Some(scratch) = scratch {
        if let Ok(canonical) = std::fs::canonicalize(scratch) {
            roots.push(canonical);
        }
    }
    roots
}

fn within_roots(path: &Path, roots: &[PathBuf]) -> bool {
    let canonical = canonical_target(path);
    roots.iter().any(|root| canonical.starts_with(root))
}

/// 恢复前再次确保父目录存在且仍在工作区根内（防预览后工作区变化）。
fn ensure_restore_target(path: &Path, roots: &[PathBuf]) -> AppResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::msg("非法的恢复路径"))?;
    std::fs::create_dir_all(parent)
        .map_err(|error| AppError::msg(format!("无法创建父目录：{error}")))?;
    let canonical_parent = std::fs::canonicalize(parent)
        .map_err(|error| AppError::msg(format!("无法校验恢复路径：{error}")))?;
    if !roots.iter().any(|root| canonical_parent.starts_with(root)) {
        return Err(AppError::msg("恢复路径超出工作区范围，已拒绝"));
    }
    Ok(())
}

fn compensate(journal: &[JournalEntry]) -> AppResult<()> {
    let mut first_error = None;
    for entry in journal.iter().rev() {
        let result = if entry.existed {
            match entry.bytes.as_deref() {
                Some(bytes) => fsops::atomic_write(&entry.abs_path, bytes),
                None => Err(AppError::msg("补偿失败：缺少原文件内容")),
            }
        } else {
            match std::fs::remove_file(&entry.abs_path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(AppError::msg(format!("补偿删除失败：{error}"))),
            }
        };
        if let Err(error) = result {
            if first_error.is_none() {
                first_error = Some(error);
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

fn read_state(path: &Path) -> ReadState {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => {
            if meta.len() > CHECKPOINT_CONTENT_CAP {
                return ReadState::TooLarge;
            }
            match std::fs::read(path) {
                Ok(bytes) => ReadState::Bytes(bytes),
                Err(error) => ReadState::Failed(error.to_string()),
            }
        }
        Ok(_) => ReadState::Failed("不是普通文件".to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => ReadState::Missing,
        Err(error) => ReadState::Failed(error.to_string()),
    }
}

fn canonical_target(path: &Path) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(path) {
        return canonical;
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(canonical) = std::fs::canonicalize(parent) {
            return canonical.join(name);
        }
    }
    path.to_path_buf()
}

fn locate_root(roots: &[String], abs_path: &Path) -> Option<String> {
    let canonical = canonical_target(abs_path);
    for root in roots {
        if let Ok(canonical_root) = std::fs::canonicalize(root) {
            if canonical.starts_with(&canonical_root) {
                return Some(canonical_root.to_string_lossy().into_owned());
            }
        }
    }
    None
}

fn is_binary(bytes: Option<&[u8]>) -> bool {
    match bytes {
        None => false,
        Some(bytes) => {
            bytes[..bytes.len().min(BINARY_SNIFF_BYTES)].contains(&0u8)
                || std::str::from_utf8(bytes).is_err()
        }
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "sanctum-checkpoints-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn
    }

    fn root_string(root: &Path) -> String {
        root.to_string_lossy().into_owned()
    }

    fn capture_write(
        conn: &Connection,
        root: &Path,
        session: &str,
        message: &str,
        rel: &str,
        content: &str,
    ) {
        let roots = vec![root_string(root)];
        let pending = begin(
            &roots,
            session,
            Some(message),
            CheckpointKind::Write,
            rel,
        )
        .expect("应解析写入目标");
        let target = root.join(rel);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&target, content).unwrap();
        finish(conn, pending).unwrap();
    }

    fn insert_message(conn: &Connection, session: &str, message: &str) {
        conn.execute(
            "INSERT INTO messages (id, session_id, seq, role, status, created_at, data)
             VALUES (?1, ?2, 0, 'assistant', 'done', 0, '{}')",
            params![message, session],
        )
        .unwrap();
    }

    #[test]
    fn created_file_preview_and_rewind_deletes_it() {
        let conn = conn();
        let root = temp_dir("create");
        let roots = vec![root_string(&root)];
        let session = "s-create";
        let message = "m-create";
        insert_message(&conn, session, message);
        capture_write(&conn, &root, session, message, "out/a.md", "hello");

        let preview = preview(&conn, session, &[message.to_string()], &roots, None).unwrap();
        assert!(preview.can_apply, "{preview:?}");
        assert_eq!(preview.safe.len(), 1);
        assert_eq!(preview.safe[0].action, "delete");
        assert!(preview.safe[0].patch.iter().any(|hunk| {
            hunk.lines
                .iter()
                .any(|line| line.starts_with('-') && line.contains("hello"))
        }));

        let input = RewindInput {
            session_id: session.to_string(),
            message_ids: vec![message.to_string()],
            workspace_roots: roots.clone(),
            restore_files: true,
        };
        let mut conn = conn;
        let outcome = rewind(&mut conn, &input, None).unwrap();
        assert_eq!(outcome.removed_messages, 1);
        assert_eq!(outcome.deleted, vec!["out/a.md".to_string()]);
        assert!(!root.join("out/a.md").exists());
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM file_checkpoints", [], |row| row.get(0))
            .unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn edit_preview_restores_before_content() {
        let conn = conn();
        let root = temp_dir("edit");
        let roots = vec![root_string(&root)];
        let session = "s-edit";
        let message = "m-edit";
        insert_message(&conn, session, message);
        std::fs::write(root.join("a.md"), "one\n").unwrap();

        let pending = begin(
            &roots,
            session,
            Some(message),
            CheckpointKind::Edit,
            "a.md",
        )
        .unwrap();
        std::fs::write(root.join("a.md"), "two\n").unwrap();
        finish(&conn, pending).unwrap();

        let preview = preview(&conn, session, &[message.to_string()], &roots, None).unwrap();
        assert!(preview.can_apply, "{preview:?}");
        assert_eq!(preview.safe[0].action, "restore");
        assert!(!preview.safe[0].patch.is_empty());

        let input = RewindInput {
            session_id: session.to_string(),
            message_ids: vec![message.to_string()],
            workspace_roots: roots,
            restore_files: true,
        };
        let mut conn = conn;
        let outcome = rewind(&mut conn, &input, None).unwrap();
        assert_eq!(outcome.restored, vec!["a.md".to_string()]);
        assert_eq!(std::fs::read_to_string(root.join("a.md")).unwrap(), "one\n");
    }

    #[test]
    fn external_modification_is_unsafe_and_blocks_file_restore() {
        let conn = conn();
        let root = temp_dir("external");
        let roots = vec![root_string(&root)];
        let session = "s-external";
        let message = "m-external";
        insert_message(&conn, session, message);
        std::fs::write(root.join("a.md"), "one\n").unwrap();
        let pending = begin(&roots, session, Some(message), CheckpointKind::Edit, "a.md").unwrap();
        std::fs::write(root.join("a.md"), "two\n").unwrap();
        finish(&conn, pending).unwrap();

        std::fs::write(root.join("a.md"), "manual\n").unwrap();
        let preview = preview(&conn, session, &[message.to_string()], &roots, None).unwrap();
        assert!(!preview.can_apply);
        assert_eq!(preview.unsafe_files[0].reason, "external_modified");

        let input = RewindInput {
            session_id: session.to_string(),
            message_ids: vec![message.to_string()],
            workspace_roots: roots.clone(),
            restore_files: true,
        };
        let mut conn = conn;
        assert!(rewind(&mut conn, &input, None).is_err());

        // 仅截断历史仍可用
        let history_only = RewindInput {
            restore_files: false,
            ..input
        };
        let outcome = rewind(&mut conn, &history_only, None).unwrap();
        assert_eq!(outcome.removed_messages, 1);
        assert_eq!(
            std::fs::read_to_string(root.join("a.md")).unwrap(),
            "manual\n"
        );
    }

    #[test]
    fn discontinuous_checkpoints_are_unsafe() {
        let conn = conn();
        let root = temp_dir("discontinuous");
        let roots = vec![root_string(&root)];
        let session = "s-discontinuous";
        let message = "m-discontinuous";
        insert_message(&conn, session, message);
        capture_write(&conn, &root, session, message, "a.md", "one\n");
        // 外部写入夹在两次工具写入之间
        std::fs::write(root.join("a.md"), "external\n").unwrap();
        let pending = begin(&roots, session, Some(message), CheckpointKind::Edit, "a.md").unwrap();
        std::fs::write(root.join("a.md"), "two\n").unwrap();
        finish(&conn, pending).unwrap();

        let preview = preview(&conn, session, &[message.to_string()], &roots, None).unwrap();
        assert!(!preview.can_apply);
        assert_eq!(preview.unsafe_files[0].reason, "discontinuous");
    }

    #[test]
    fn binary_content_roundtrip_has_no_patch() {
        let conn = conn();
        let root = temp_dir("binary");
        let roots = vec![root_string(&root)];
        let session = "s-binary";
        let message = "m-binary";
        insert_message(&conn, session, message);
        let before = vec![0u8, 1, 2, 3, 255];
        std::fs::write(root.join("a.bin"), &before).unwrap();
        let pending = begin(&roots, session, Some(message), CheckpointKind::Edit, "a.bin").unwrap();
        std::fs::write(root.join("a.bin"), [9u8, 8, 7]).unwrap();
        finish(&conn, pending).unwrap();

        let preview = preview(&conn, session, &[message.to_string()], &roots, None).unwrap();
        assert!(preview.safe[0].binary);
        assert!(preview.safe[0].patch.is_empty());

        let input = RewindInput {
            session_id: session.to_string(),
            message_ids: vec![message.to_string()],
            workspace_roots: roots,
            restore_files: true,
        };
        let mut conn = conn;
        rewind(&mut conn, &input, None).unwrap();
        assert_eq!(std::fs::read(root.join("a.bin")).unwrap(), before);
    }

    #[test]
    fn prune_keeps_recent_rows_within_limit() {
        let conn = conn();
        for index in 0..(CHECKPOINT_KEEP_PER_SESSION + 20) {
            conn.execute(
                "INSERT INTO file_checkpoints (
                   session_id, message_id, abs_path, rel_path, root, action,
                   before_exists, before, after_exists, after, gap, created_at
                 ) VALUES ('s-prune', 'm-prune', 'x', 'x', 'r', 'edit', 1, ?1, 1, ?2, 0, 0)",
                params![vec![index as u8], vec![index as u8]],
            )
            .unwrap();
        }
        prune(&conn, "s-prune").unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM file_checkpoints WHERE session_id = 's-prune'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count as usize, CHECKPOINT_KEEP_PER_SESSION);
    }

    #[test]
    fn gap_checkpoint_is_unsafe() {
        let conn = conn();
        let root = temp_dir("gap");
        let roots = vec![root_string(&root)];
        let session = "s-gap";
        let message = "m-gap";
        conn.execute(
            "INSERT INTO file_checkpoints (
               session_id, message_id, abs_path, rel_path, root, action,
               before_exists, before, after_exists, after, gap, created_at
             ) VALUES (?1, ?2, ?3, 'a.md', ?4, 'edit', 1, NULL, 1, NULL, 1, 0)",
            params![
                session,
                message,
                root.join("a.md").to_string_lossy(),
                root_string(&root)
            ],
        )
        .unwrap();
        let preview = preview(&conn, session, &[message.to_string()], &roots, None).unwrap();
        assert!(!preview.can_apply);
        assert_eq!(preview.unsafe_files[0].reason, "checkpoint_missing");
    }

    #[test]
    fn scratch_root_is_accepted_for_no_project_sessions() {
        let conn = conn();
        let scratch = temp_dir("scratch");
        let session = "s-scratch";
        let message = "m-scratch";
        let roots = vec![root_string(&scratch)];
        insert_message(&conn, session, message);
        capture_write(&conn, &scratch, session, message, "a.md", "hello");
        let preview = preview(&conn, session, &[message.to_string()], &[], Some(&scratch)).unwrap();
        assert!(preview.can_apply, "{preview:?}");
    }
}
