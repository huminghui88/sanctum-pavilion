//! SQLite 元数据层：项目 / 会话 / 消息 / 供应商 / 知识库配置 / kv。
//!
//! 存储策略：
//! - 可查询字段（id、归属、时间、状态）提取为真实列；完整对象以 JSON 存于 data 列。
//!   前端类型即契约（types.ts），后端不做形状强校验，形状演进不要求迁移。
//! - 切片内容、向量等后端自产数据使用真实列存储。
//! - 全部查询使用参数绑定（?），不拼接 SQL。

use std::path::Path;

use rusqlite::{params, Connection};

use crate::error::{AppError, AppResult};

/// 打开（必要时创建）数据库并初始化 schema
pub fn open(path: &Path) -> AppResult<Connection> {
    let conn = Connection::open(path)
        .map_err(|error| AppError::msg(format!("无法打开数据库 {}：{error}", path.display())))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )?;
    init_schema(&conn)?;
    Ok(conn)
}

/// 后台维护连接：启动快照这类只读任务走独立连接，避免与主连接争锁时立刻失败。
/// 只设 PRAGMA，不跑 `init_schema`（主连接已建好表）。
pub fn open_for_maintenance(path: &Path) -> AppResult<Connection> {
    let conn = Connection::open(path)
        .map_err(|error| AppError::msg(format!("无法打开数据库 {}：{error}", path.display())))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;",
    )?;
    Ok(conn)
}

pub(crate) fn init_schema(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        -- 轻量键值（composer 偏好、文档处理模型、扩展列表等）
        CREATE TABLE IF NOT EXISTS kv (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        -- 项目 / 会话 / 供应商：前端状态镜像（data 为完整对象 JSON）
        CREATE TABLE IF NOT EXISTS projects (
          id         TEXT PRIMARY KEY,
          name       TEXT NOT NULL,
          position   INTEGER NOT NULL,
          data       TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
          id         TEXT PRIMARY KEY,
          title      TEXT NOT NULL,
          project_id TEXT,
          updated_at INTEGER NOT NULL,
          data       TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS messages (
          id         TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          seq        INTEGER NOT NULL,
          role       TEXT NOT NULL,
          status     TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          data       TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);

        -- 文件检查点（B-05）：每次 write_file / edit_file 落盘前后各存一份原始字节。
        -- before / after 用 BLOB 保真（CRLF / 二进制），gap 标记内容未能完整留档。
        CREATE TABLE IF NOT EXISTS file_checkpoints (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id    TEXT NOT NULL,
          message_id    TEXT NOT NULL,
          abs_path      TEXT NOT NULL,
          rel_path      TEXT NOT NULL,
          root          TEXT NOT NULL,
          action        TEXT NOT NULL,
          before_exists INTEGER NOT NULL,
          before        BLOB,
          after_exists  INTEGER NOT NULL,
          after         BLOB,
          gap           INTEGER NOT NULL DEFAULT 0,
          created_at    INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON file_checkpoints(session_id, id);
        CREATE INDEX IF NOT EXISTS idx_checkpoints_message ON file_checkpoints(session_id, message_id);

        CREATE TABLE IF NOT EXISTS providers (
          id       TEXT PRIMARY KEY,
          name     TEXT NOT NULL,
          position INTEGER NOT NULL,
          data     TEXT NOT NULL
        );

        -- 配置变更审计（A-25）：供应商 / 模型配置的增删改、空覆盖拦截与备份
        -- 恢复操作留痕，用于定位「配置被重置」类问题；保留条数见 audit::AUDIT_KEPT
        CREATE TABLE IF NOT EXISTS config_audit (
          id       INTEGER PRIMARY KEY AUTOINCREMENT,
          at       INTEGER NOT NULL,
          category TEXT NOT NULL,
          action   TEXT NOT NULL,
          target   TEXT NOT NULL,
          detail   TEXT NOT NULL
        );

        -- ============ 知识大脑 ============

        CREATE TABLE IF NOT EXISTS kb_bases (
          id     TEXT PRIMARY KEY,
          name   TEXT NOT NULL,
          data   TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS kb_chunk_policies (
          id   TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          data TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS kb_recall_policies (
          id   TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          data TEXT NOT NULL
        );

        -- 文档树节点（folder / file 两种 kind，data 为完整节点 JSON）
        CREATE TABLE IF NOT EXISTS doc_nodes (
          id         TEXT PRIMARY KEY,
          kind       TEXT NOT NULL,
          name       TEXT NOT NULL,
          parent_id  TEXT NOT NULL,
          status     TEXT,
          created_at INTEGER NOT NULL DEFAULT 0,
          data       TEXT NOT NULL
        );

        -- 文档切片（后端自产：内容为真实列，供检索与重建索引）
        CREATE TABLE IF NOT EXISTS doc_chunks (
          id      TEXT PRIMARY KEY,
          doc_id  TEXT NOT NULL,
          seq     INTEGER NOT NULL,
          title   TEXT NOT NULL,
          content TEXT NOT NULL,
          tokens  INTEGER NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS idx_chunks_doc ON doc_chunks(doc_id, seq);

        -- 文档分段（父子切片的父级：检索命中子切片后注入的是分段全文；
        -- segment_id 为 NULL 的行是分段功能上线前的旧数据）
        CREATE TABLE IF NOT EXISTS doc_segments (
          id      TEXT PRIMARY KEY,
          doc_id  TEXT NOT NULL,
          seq     INTEGER NOT NULL,
          title   TEXT NOT NULL,
          content TEXT NOT NULL,
          tokens  INTEGER NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS idx_segments_doc ON doc_segments(doc_id, seq);

        -- 文档提取文本（解析步骤产物；供「切片」及之后步骤重跑复用，免重复解析）
        CREATE TABLE IF NOT EXISTS doc_texts (
          doc_id     TEXT PRIMARY KEY,
          text       TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        -- 文档处理运行记录（一轮导入 / 重新处理一行；步骤明细数组存 data JSON，
        -- 归属 / 时间 / 状态提取为真实列供查询；每文档保留最近若干轮，见 kb::RunRecorder）
        CREATE TABLE IF NOT EXISTS doc_process_runs (
          id         TEXT PRIMARY KEY,
          doc_id     TEXT NOT NULL,
          kind       TEXT NOT NULL,  -- import / reprocess（trigger 是 SQL 保留字，列名用 kind）
          from_step  TEXT NOT NULL,
          status     TEXT NOT NULL,  -- running / success / failed
          started_at INTEGER NOT NULL,
          ended_at   INTEGER,
          data       TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_runs_doc ON doc_process_runs(doc_id, started_at DESC);

        -- 切片向量（按 embedding 模型分库；vector 为 f32 little-endian BLOB）
        CREATE TABLE IF NOT EXISTS doc_vectors (
          chunk_id TEXT PRIMARY KEY,
          model_id TEXT NOT NULL,
          dim      INTEGER NOT NULL,
          vector   BLOB NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_vectors_model ON doc_vectors(model_id);

        CREATE INDEX IF NOT EXISTS idx_doc_nodes_parent ON doc_nodes(parent_id);
        "#,
    )?;

    // 幂等迁移：doc_chunks 补 segment_id 列（分段功能上线前的旧库升级）
    let has_segment_id: bool = conn
        .prepare("SELECT COUNT(*) FROM pragma_table_info('doc_chunks') WHERE name = 'segment_id'")?
        .query_row([], |row| row.get::<_, i64>(0))?
        > 0;
    if !has_segment_id {
        conn.execute_batch("ALTER TABLE doc_chunks ADD COLUMN segment_id TEXT;")?;
    }

    // 幂等迁移：doc_segments 补上下文卡四列（检索增强：卡片按分段粒度生成，
    // 子切片在索引 / 嵌入时继承所属分段的卡）。context_status：0=未生成 1=已生成 2=失败。
    let segment_columns: Vec<String> = {
        let mut stmt =
            conn.prepare("SELECT name FROM pragma_table_info('doc_segments')")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        rows.filter_map(Result::ok).collect()
    };
    let missing = |name: &str| !segment_columns.iter().any(|column| column == name);
    let mut migration = String::new();
    if missing("context_text") {
        migration.push_str("ALTER TABLE doc_segments ADD COLUMN context_text TEXT;\n");
    }
    if missing("context_hash") {
        migration.push_str("ALTER TABLE doc_segments ADD COLUMN context_hash TEXT;\n");
    }
    if missing("context_prompt_version") {
        migration.push_str(
            "ALTER TABLE doc_segments ADD COLUMN context_prompt_version TEXT;\n",
        );
    }
    if missing("context_status") {
        migration.push_str(
            "ALTER TABLE doc_segments ADD COLUMN context_status INTEGER NOT NULL DEFAULT 0;\n",
        );
    }
    if !migration.is_empty() {
        conn.execute_batch(&migration)?;
    }
    Ok(())
}

/* ============ 通用行数辅助 ============ */

/// 以 JSON 读取单行 data 列
pub fn read_json<T: serde::de::DeserializeOwned>(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> AppResult<Option<T>> {
    let mut stmt = conn.prepare(sql)?;
    let mut rows = stmt.query(params)?;
    match rows.next()? {
        Some(row) => {
            let text: String = row.get("data")?;
            Ok(Some(serde_json::from_str(&text)?))
        }
        None => Ok(None),
    }
}

/// 读取多行 data 列为 JSON 列表
pub fn read_json_list<T: serde::de::DeserializeOwned>(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> AppResult<Vec<T>> {
    let mut stmt = conn.prepare(sql)?;
    let mut rows = stmt.query(params)?;
    let mut items = Vec::new();
    while let Some(row) = rows.next()? {
        let text: String = row.get("data")?;
        items.push(serde_json::from_str(&text)?);
    }
    Ok(items)
}

/// kv：读取原始 JSON 字符串（缺键返回 None）
pub fn kv_get(conn: &Connection, key: &str) -> AppResult<Option<String>> {
    let mut stmt = conn.prepare("SELECT value FROM kv WHERE key = ?1")?;
    let mut rows = stmt.query(params![key])?;
    match rows.next()? {
        Some(row) => Ok(Some(row.get(0)?)),
        None => Ok(None),
    }
}

/// kv：写入（value 传 None 即删除）
pub fn kv_set(conn: &Connection, key: &str, value: Option<&str>) -> AppResult<()> {
    match value {
        Some(value) => {
            conn.execute(
                "INSERT INTO kv (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )?;
        }
        None => {
            conn.execute("DELETE FROM kv WHERE key = ?1", params![key])?;
        }
    }
    Ok(())
}

/* ============ 数据守护：一致性快照备份 ============ */

/// 把当前库一致性快照到 `dir`（`VACUUM INTO`，与运行中的连接互不影响），
/// 同前缀仅保留最近 `keep` 份。返回快照路径；快照或目录不可用时返回 None。
///
/// 两处调用：启动时（`startup-*`，任何一次启动都留档）与「清空型保存」前
/// （`projects-empty-*` / `providers-empty-*`，全量镜像从有到空是灾难信号）。
pub fn backup_snapshot(
    conn: &Connection,
    dir: &Path,
    prefix: &str,
    keep: usize,
) -> Option<std::path::PathBuf> {
    std::fs::create_dir_all(dir).ok()?;
    let stamp: String = conn
        .query_row(
            "SELECT strftime('%Y%m%d-%H%M%S','now','localtime')",
            [],
            |row| row.get(0),
        )
        .ok()?;
    let target = dir.join(format!("{prefix}-{stamp}.db"));
    // 同一秒内重复触发（开发环境连续重启）：复用已生成的同名快照
    if !target.exists() {
        let escaped = target.to_string_lossy().replace('\'', "''");
        conn.execute_batch(&format!("VACUUM INTO '{escaped}'"))
            .ok()?;
    }
    prune_backups(dir, prefix, keep);
    Some(target)
}

/// 清理同前缀快照，仅保留最近 `keep` 份（文件名时间戳的字典序即时间序）
fn prune_backups(dir: &Path, prefix: &str, keep: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let marker = format!("{prefix}-");
    let mut names: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.starts_with(&marker) && name.ends_with(".db"))
        .collect();
    names.sort();
    while names.len() > keep {
        let oldest = names.remove(0);
        let _ = std::fs::remove_file(dir.join(oldest));
    }
}

#[cfg(test)]
mod backup_tests {
    use super::*;

    #[test]
    fn backup_snapshot_prunes_old_copies() {
        let dir = std::env::temp_dir().join(format!(
            "sanctum-backup-test-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);")
            .unwrap();

        assert!(backup_snapshot(&conn, &dir, "startup", 2).is_some());
        // 造 3 份更旧的同位文件，验证只留最近 keep 份
        for name in [
            "startup-20200101-000000.db",
            "startup-20200102-000000.db",
            "startup-20200103-000000.db",
        ] {
            std::fs::write(dir.join(name), b"old").unwrap();
        }
        prune_backups(&dir, "startup", 2);
        let remain = std::fs::read_dir(&dir).unwrap().count();
        assert_eq!(remain, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
