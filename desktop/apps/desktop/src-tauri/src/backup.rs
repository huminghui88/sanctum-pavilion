//! 数据备份（A-25）：`data/backups/` 快照的列表 / 手动创建 / 导出 / 删除，
//! 以及「重启后替换主库」的待恢复状态机。
//!
//! 设计要点：
//! - 快照是 `VACUUM INTO` 产物（自洽完整，无 WAL 边车），只包含 SQLite 数据库；
//!   `data/docs`、`data/attachments`、`data/skills` 等文件目录不在快照内（UI 明示）。
//! - Windows 上 SQLite 句柄无法热替换主库，故恢复分两段：IPC 侧校验快照 +
//!   建 `pre-restore-*` 安全留档 + 写待恢复标记 → `app.restart()`；下次启动在
//!   `db::open` **之前**消费标记，替换主库并清空 FTS / 向量索引缓存
//!   （与 `storage_migrate` 同一「重启切换」模式）。
//! - 恢复失败不清空当前库（主库先让位、失败回滚），并写审计留痕。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::State;
use tauri_plugin_dialog::DialogExt;

use crate::error::{AppError, AppResult};
use crate::{audit, db, paths, AppState};

/// 手动快照保留份数（与启动快照 12 份同口径）
pub const MANUAL_KEEP: usize = 20;
/// 恢复前安全留档保留份数
pub const PRE_RESTORE_KEEP: usize = 12;
/// 待恢复标记文件名（放在 data/backups 下，随 data 迁移）
pub const PENDING_FILE: &str = ".restore-pending.json";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    pub name: String,
    /// startup / manual / pre-restore / projects-empty / providers-empty / other
    pub kind: String,
    /// 文件修改时间（毫秒时间戳）
    pub created_at: i64,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupOverview {
    pub dir: String,
    pub entries: Vec<BackupEntry>,
}

/// 待恢复标记（写入后重启，下次启动消费）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRestore {
    pub source: String,
    pub pre_restore: String,
    pub requested_at: i64,
}

#[derive(Debug, Clone)]
pub struct AppliedRestore {
    pub source: String,
    pub pre_restore: String,
}

/* ============ 扫描 / 命名 ============ */

fn kind_of(name: &str) -> &'static str {
    if name.starts_with("startup-") {
        "startup"
    } else if name.starts_with("manual-") {
        "manual"
    } else if name.starts_with("pre-restore-") {
        "pre-restore"
    } else if name.starts_with("projects-empty-") {
        "projects-empty"
    } else if name.starts_with("providers-empty-") {
        "providers-empty"
    } else {
        "other"
    }
}

/// 扫描备份目录：只看 `.db` 常规文件（跳过隐藏标记文件），时间倒序。
pub fn list_entries(dir: &Path) -> Vec<BackupEntry> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut items: Vec<BackupEntry> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || !name.ends_with(".db") {
                return None;
            }
            let meta = entry.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            let created_at = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0);
            Some(BackupEntry {
                kind: kind_of(&name).to_string(),
                name,
                created_at,
                size: meta.len(),
            })
        })
        .collect();
    items.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.name.cmp(&a.name))
    });
    items
}

/// 快照名清洗：只接受备份目录内的纯文件名（拒绝路径分隔符 / 盘符 / 隐藏文件）。
pub fn sanitize_backup_name(name: &str) -> AppResult<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppError::msg("快照名不能为空"));
    }
    if trimmed.starts_with('.')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
    {
        return Err(AppError::msg("非法的快照名"));
    }
    if !trimmed.ends_with(".db") {
        return Err(AppError::msg("快照必须是 .db 文件"));
    }
    Ok(trimmed.to_string())
}

fn resolve_backup_path(dir: &Path, name: &str) -> AppResult<PathBuf> {
    let clean = sanitize_backup_name(name)?;
    let path = dir.join(&clean);
    if !path.is_file() {
        return Err(AppError::msg("快照不存在，可能已被删除"));
    }
    Ok(path)
}

/// 校验快照是一个可用的方寸阁数据库（只读打开，避免改动文件）。
pub fn validate_snapshot(path: &Path) -> AppResult<()> {
    if !path.is_file() {
        return Err(AppError::msg("快照文件不存在"));
    }
    let conn =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|error| AppError::msg(format!("无法打开快照：{error}")))?;
    let quick: String = conn
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .map_err(|error| AppError::msg(format!("快照校验失败：{error}")))?;
    if quick != "ok" {
        return Err(AppError::msg(format!("快照文件损坏（{quick}）")));
    }
    let tables: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('meta','kv','providers')",
        [],
        |row| row.get(0),
    )?;
    if tables < 3 {
        return Err(AppError::msg("该文件不是方寸阁数据库快照"));
    }
    Ok(())
}

/* ============ 待恢复状态机 ============ */

pub fn write_pending_restore(dir: &Path, source: &str, pre_restore: &str) -> AppResult<()> {
    let pending = PendingRestore {
        source: source.to_string(),
        pre_restore: pre_restore.to_string(),
        requested_at: now_ms(),
    };
    let body = serde_json::to_string_pretty(&pending)?;
    let target = dir.join(PENDING_FILE);
    let tmp = dir.join(format!("{PENDING_FILE}.tmp"));
    fs::write(&tmp, body.as_bytes())?;
    // Windows rename 不能覆盖已存在目标：先清旧标记再改名
    let _ = fs::remove_file(&target);
    fs::rename(&tmp, &target)?;
    Ok(())
}

/// 读取并删除待恢复标记（启动时消费一次）
pub fn take_pending_restore(dir: &Path) -> Option<PendingRestore> {
    let path = dir.join(PENDING_FILE);
    let raw = fs::read_to_string(&path).ok()?;
    let _ = fs::remove_file(&path);
    match serde_json::from_str::<PendingRestore>(&raw) {
        Ok(pending) => Some(pending),
        Err(error) => {
            eprintln!("待恢复标记解析失败，已忽略：{error}");
            None
        }
    }
}

/// 在打开 SQLite 之前把快照落位为主库，并清空 FTS / 向量索引缓存。
/// 失败时保留当前主库（主库先让位、失败回滚），调用方继续用原库启动并记审计。
pub fn apply_pending_restore(
    data_dir: &Path,
    cache_dir: &Path,
    pending: &PendingRestore,
) -> AppResult<AppliedRestore> {
    let source_name = sanitize_backup_name(&pending.source)?;
    let source = data_dir.join("backups").join(&source_name);
    if !source.is_file() {
        return Err(AppError::msg(format!("待恢复快照不存在：{source_name}")));
    }

    let db_path = data_dir.join("sanctum.db");
    let tmp = data_dir.join(".sanctum.db.restore-tmp");
    let rollback = data_dir.join(".sanctum.db.restore-old");

    // 上一进程可能尚未完全释放句柄：短暂重试
    retry_io(|| fs::copy(&source, &tmp))?;
    for name in ["sanctum.db-wal", "sanctum.db-shm"] {
        let path = data_dir.join(name);
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                let _ = fs::remove_file(&tmp);
                return Err(AppError::msg(format!("清理旧 WAL 失败：{error}")));
            }
        }
    }

    let had_current = db_path.exists();
    if had_current {
        let _ = fs::remove_file(&rollback);
        if let Err(error) = retry_io(|| fs::rename(&db_path, &rollback)) {
            let _ = fs::remove_file(&tmp);
            return Err(error);
        }
    }
    if let Err(error) = retry_io(|| fs::rename(&tmp, &db_path)) {
        let mut restored_back = false;
        if had_current {
            // 回滚：先尝试改名，失败再复制（rollback 文件始终保留到成功为止）
            restored_back = retry_io(|| fs::rename(&rollback, &db_path)).is_ok();
            if !restored_back {
                restored_back = retry_io(|| fs::copy(&rollback, &db_path).map(|_| ())).is_ok();
            }
        }
        let _ = fs::remove_file(&tmp);
        if restored_back {
            let _ = fs::remove_file(&rollback);
            return Err(error);
        }
        return Err(AppError::msg(format!(
            "{error}；当前主库已暂存为 {}，请手动改回 sanctum.db 后重启",
            rollback.display()
        )));
    }
    let _ = fs::remove_file(&rollback);

    // 缓存失效：恢复后的库与现有索引口径不同，必须从库重建
    for name in ["tantivy", "monavec"] {
        let path = cache_dir.join(name);
        if path.exists() {
            let _ = fs::remove_dir_all(&path);
        }
    }

    Ok(AppliedRestore {
        source: source_name,
        pre_restore: pending.pre_restore.clone(),
    })
}

/// 判断两个文件路径是否指向同一目标（导出时防覆盖源快照）
fn same_path(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => {
            let norm = |path: &Path| path.to_string_lossy().to_lowercase().replace('\\', "/");
            norm(a) == norm(b)
        }
    }
}

/// 文件操作重试（Windows 旧进程句柄释放 / 杀软瞬时占用）：20 × 150ms 上限。
fn retry_io<T>(mut op: impl FnMut() -> std::io::Result<T>) -> AppResult<T> {
    let mut last: Option<std::io::Error> = None;
    for _ in 0..20 {
        match op() {
            Ok(value) => return Ok(value),
            Err(error) => {
                last = Some(error);
                std::thread::sleep(Duration::from_millis(150));
            }
        }
    }
    Err(AppError::Io(
        last.unwrap_or_else(|| std::io::Error::other("文件操作失败")),
    ))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/* ============ IPC ============ */

fn backup_dir() -> AppResult<PathBuf> {
    paths::backups_dir().map_err(|error| AppError::msg(format!("无法创建备份目录：{error}")))
}

fn overview() -> AppResult<BackupOverview> {
    let dir = backup_dir()?;
    Ok(BackupOverview {
        dir: dir.to_string_lossy().to_string(),
        entries: list_entries(&dir),
    })
}

/// 备份概览：目录 + 快照列表（设置 → 常规 → 数据备份）
#[tauri::command]
pub fn backup_overview() -> AppResult<BackupOverview> {
    overview()
}

/// 立即创建一份手动快照（`manual-*`，保留最近 20 份）
#[tauri::command]
pub async fn backup_create(state: State<'_, AppState>) -> AppResult<BackupOverview> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || -> AppResult<()> {
        let dir = backup_dir()?;
        let conn = db.lock();
        let path = db::backup_snapshot(&conn, &dir, "manual", MANUAL_KEEP)
            .ok_or_else(|| AppError::msg("创建快照失败（磁盘空间不足或目录不可写）"))?;
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default();
        let _ = audit::record(&conn, "backup", "snapshot", &name, "手动创建数据库快照");
        Ok(())
    })
    .await
    .map_err(|error| AppError::msg(format!("创建快照任务失败：{error}")))??;
    overview()
}

/// 导出快照到用户选择的位置（原生另存为；取消返回 None）
#[tauri::command]
pub async fn backup_export(app: tauri::AppHandle, name: String) -> AppResult<Option<String>> {
    tokio::task::spawn_blocking(move || -> AppResult<Option<String>> {
        let dir = backup_dir()?;
        let source = resolve_backup_path(&dir, &name)?;
        let default_name = sanitize_backup_name(&name)?;
        let picked = app
            .dialog()
            .file()
            .set_file_name(&default_name)
            .add_filter("方寸阁数据库快照", &["db"])
            .blocking_save_file();
        let Some(target) = picked else {
            return Ok(None);
        };
        let mut target = PathBuf::from(target.to_string());
        if target.extension().is_none() {
            target.set_extension("db");
        }
        if same_path(&source, &target) {
            return Err(AppError::msg("导出目标不能与源快照相同"));
        }
        fs::copy(&source, &target).map_err(|error| AppError::msg(format!("导出失败：{error}")))?;
        Ok(Some(target.to_string_lossy().to_string()))
    })
    .await
    .map_err(|error| AppError::msg(format!("导出任务失败：{error}")))?
}

/// 删除一份快照（不可恢复）
#[tauri::command]
pub fn backup_delete(state: State<'_, AppState>, name: String) -> AppResult<BackupOverview> {
    let dir = backup_dir()?;
    let path = resolve_backup_path(&dir, &name)?;
    let clean = sanitize_backup_name(&name)?;
    fs::remove_file(&path).map_err(|error| AppError::msg(format!("删除快照失败：{error}")))?;
    {
        let conn = state.db.lock();
        let _ = audit::record(&conn, "backup", "delete", &clean, "删除数据库快照");
    }
    overview()
}

/// 恢复快照：校验 → `pre-restore` 安全留档 → 写待恢复标记 → 重启应用。
/// 下次启动在 `db::open` 之前替换主库（见 lib.rs::bootstrap_state）。
#[tauri::command]
pub async fn backup_restore(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    name: String,
) -> AppResult<()> {
    if !state.agents.lock().is_empty() {
        return Err(AppError::msg(
            "有正在生成的任务，无法恢复备份；请先停止后再试",
        ));
    }
    if state.subagents.has_any_active() {
        return Err(AppError::msg(
            "仍有运行中的子代理，无法恢复备份；请先停止它们",
        ));
    }
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || -> AppResult<()> {
        let dir = backup_dir()?;
        let source = resolve_backup_path(&dir, &name)?;
        validate_snapshot(&source)?;
        let clean = sanitize_backup_name(&name)?;
        let conn = db.lock();
        // 先把 WAL 落盘：主库文件自洽，回滚 / 留档都不丢最近写入
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        let pre = db::backup_snapshot(&conn, &dir, "pre-restore", PRE_RESTORE_KEEP)
            .ok_or_else(|| AppError::msg("恢复前的自动留档失败，已取消恢复（避免不可逆）"))?;
        let pre_name = pre
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default();
        write_pending_restore(&dir, &clean, &pre_name)?;
        Ok(())
    })
    .await
    .map_err(|error| AppError::msg(format!("恢复准备失败：{error}")))??;
    // B-23：恢复触发的重启是预期行为，先落干净标记再重启
    crate::crash::mark_clean_exit();
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sanctum-backup-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitize_backup_name_rejects_traversal() {
        assert!(sanitize_backup_name("startup-20200101-000000.db").is_ok());
        assert!(sanitize_backup_name("../evil.db").is_err());
        assert!(sanitize_backup_name("sub/evil.db").is_err());
        assert!(sanitize_backup_name("C:\\evil.db").is_err());
        assert!(sanitize_backup_name(".restore-pending.json").is_err());
        assert!(sanitize_backup_name("note.txt").is_err());
        assert!(sanitize_backup_name("   ").is_err());
    }

    #[test]
    fn list_entries_classifies_and_ignores_non_db() {
        let dir = temp_dir("list");
        for name in [
            "startup-20260101-090000.db",
            "manual-20260102-090000.db",
            "providers-empty-20260103-090000.db",
            "pre-restore-20260104-090000.db",
            "other-copy.db",
            "note.txt",
            ".restore-pending.json",
        ] {
            fs::write(dir.join(name), b"x").unwrap();
        }
        let entries = list_entries(&dir);
        assert_eq!(entries.len(), 5);
        let kinds: Vec<&str> = entries.iter().map(|entry| entry.kind.as_str()).collect();
        assert!(kinds.contains(&"startup"));
        assert!(kinds.contains(&"manual"));
        assert!(kinds.contains(&"providers-empty"));
        assert!(kinds.contains(&"pre-restore"));
        assert!(kinds.contains(&"other"));
        assert!(entries.iter().all(|entry| entry.size == 1));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_snapshot_accepts_initialized_db_and_rejects_others() {
        let dir = temp_dir("validate");
        let good = dir.join("manual-good.db");
        {
            let conn = Connection::open(&good).unwrap();
            crate::db::init_schema(&conn).unwrap();
            conn.execute_batch("INSERT INTO kv (key, value) VALUES ('k', 'v');")
                .unwrap();
        }
        assert!(validate_snapshot(&good).is_ok());

        let bad = dir.join("manual-bad.db");
        fs::write(&bad, b"not a sqlite database").unwrap();
        assert!(validate_snapshot(&bad).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pending_restore_marker_roundtrip() {
        let dir = temp_dir("pending");
        write_pending_restore(
            &dir,
            "manual-20260101-090000.db",
            "pre-restore-20260101-091000.db",
        )
        .unwrap();
        let pending = take_pending_restore(&dir).expect("marker");
        assert_eq!(pending.source, "manual-20260101-090000.db");
        assert_eq!(pending.pre_restore, "pre-restore-20260101-091000.db");
        assert!(pending.requested_at > 0);
        // 消费一次即删除
        assert!(take_pending_restore(&dir).is_none());
        assert!(!dir.join(PENDING_FILE).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_pending_restore_replaces_db_and_clears_cache() {
        let root = temp_dir("apply");
        let data = root.join("data");
        let cache = root.join("cache");
        fs::create_dir_all(data.join("backups")).unwrap();
        fs::create_dir_all(cache.join("tantivy")).unwrap();
        fs::create_dir_all(cache.join("monavec")).unwrap();
        fs::write(data.join("sanctum.db"), b"old").unwrap();
        fs::write(data.join("sanctum.db-wal"), b"wal").unwrap();
        fs::write(data.join("sanctum.db-shm"), b"shm").unwrap();
        fs::write(data.join("backups").join("manual-x.db"), b"new").unwrap();
        fs::write(cache.join("tantivy").join("index"), b"i").unwrap();
        fs::write(cache.join("monavec").join("index"), b"i").unwrap();

        let pending = PendingRestore {
            source: "manual-x.db".into(),
            pre_restore: "pre-restore-x.db".into(),
            requested_at: 1,
        };
        let applied = apply_pending_restore(&data, &cache, &pending).unwrap();
        assert_eq!(applied.source, "manual-x.db");
        assert_eq!(fs::read(data.join("sanctum.db")).unwrap(), b"new");
        assert!(!data.join("sanctum.db-wal").exists());
        assert!(!data.join("sanctum.db-shm").exists());
        assert!(!cache.join("tantivy").exists());
        assert!(!cache.join("monavec").exists());
        assert!(!data.join(".sanctum.db.restore-tmp").exists());
        assert!(!data.join(".sanctum.db.restore-old").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn apply_pending_restore_missing_source_keeps_current_db() {
        let root = temp_dir("apply-missing");
        let data = root.join("data");
        let cache = root.join("cache");
        fs::create_dir_all(data.join("backups")).unwrap();
        fs::create_dir_all(&cache).unwrap();
        fs::write(data.join("sanctum.db"), b"old").unwrap();
        let pending = PendingRestore {
            source: "manual-gone.db".into(),
            pre_restore: "pre-restore-x.db".into(),
            requested_at: 1,
        };
        assert!(apply_pending_restore(&data, &cache, &pending).is_err());
        assert_eq!(fs::read(data.join("sanctum.db")).unwrap(), b"old");
        let _ = fs::remove_dir_all(&root);
    }
}
