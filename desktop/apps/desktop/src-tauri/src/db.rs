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
         PRAGMA foreign_keys = ON;",
    )?;
    init_schema(&conn)?;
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

        CREATE TABLE IF NOT EXISTS providers (
          id       TEXT PRIMARY KEY,
          name     TEXT NOT NULL,
          position INTEGER NOT NULL,
          data     TEXT NOT NULL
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
        .query_row([], |row| row.get::<_, i64>(0))? > 0;
    if !has_segment_id {
        conn.execute_batch("ALTER TABLE doc_chunks ADD COLUMN segment_id TEXT;")?;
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
