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

        -- 文档图片资源（图片处理阶段 0）：抽取的内嵌图片按文档落盘（原件副本同目录
        -- images/ 子目录），解读状态与缓存随行。id 自带扩展名（img-<sha256 前 16 位>.png），
        -- 即文件名；path 存相对 docs/<doc_id>/ 的路径，解析时经越界校验（见 paths::
        -- resolve_doc_image_path）。UNIQUE(doc_id, sha256)：同文档重复出现的图（logo /
        -- 页眉）只留一条、一份文件、一次解读；source_key 记录原始引用键（rId / 页码 /
        -- 原始 src）服务重处理缓存与诊断，不参与索引。status：0 未解读 / 1 成功 / 2 失败。
        CREATE TABLE IF NOT EXISTS doc_images (
          id             TEXT PRIMARY KEY,
          doc_id         TEXT NOT NULL,
          path           TEXT NOT NULL,
          mime           TEXT NOT NULL,
          byte_size      INTEGER NOT NULL,
          width          INTEGER,
          height         INTEGER,
          sha256         TEXT NOT NULL,
          seq            INTEGER NOT NULL,
          source_key     TEXT NOT NULL DEFAULT '',
          page_no        INTEGER,
          alt            TEXT NOT NULL DEFAULT '',
          status         INTEGER NOT NULL DEFAULT 0,
          engine         TEXT NOT NULL DEFAULT '',
          prompt_version TEXT NOT NULL DEFAULT '',
          ocr_text       TEXT,
          vlm_text       TEXT,
          text           TEXT,
          error          TEXT,
          attempts       INTEGER NOT NULL DEFAULT 0,
          tokens         INTEGER NOT NULL DEFAULT 0,
          created_at     INTEGER NOT NULL DEFAULT 0,
          updated_at     INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_doc_images_doc ON doc_images(doc_id, seq);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_doc_images_hash ON doc_images(doc_id, sha256);

        CREATE INDEX IF NOT EXISTS idx_doc_nodes_parent ON doc_nodes(parent_id);

        -- 用量账本：每轮模型消耗一条记录，轮末由后端实时写入（独立事实源，与会话 /
        -- 消息删除解耦——删除会话 / 轮次 / 回退不再丢失用量，fork 也不重复计入）。
        -- input_tokens 为各模型步完整请求上下文之和（计费口径，同 B-09 预算提醒）；
        -- context_tokens 为最后一步请求上下文（缓存命中率分母）。day 由 SQLite 按
        -- 本地时区从 ts 派生（写入与查询同一表达式，按日聚合 / 裁剪的分组键）。
        CREATE TABLE IF NOT EXISTS usage_events (
          id                 INTEGER PRIMARY KEY AUTOINCREMENT,
          ts                 INTEGER NOT NULL,
          day                TEXT NOT NULL,
          session_id         TEXT NOT NULL,
          provider           TEXT NOT NULL DEFAULT '',
          model              TEXT NOT NULL DEFAULT '',
          input_tokens       INTEGER NOT NULL DEFAULT 0,
          output_tokens      INTEGER NOT NULL DEFAULT 0,
          context_tokens     INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          latency_ms         INTEGER NOT NULL DEFAULT 0,
          approx             INTEGER NOT NULL DEFAULT 0,
          interrupted        INTEGER NOT NULL DEFAULT 0,
          failed             INTEGER NOT NULL DEFAULT 0,
          is_subagent        INTEGER NOT NULL DEFAULT 0,
          source             TEXT NOT NULL DEFAULT 'chat'
        );
        CREATE INDEX IF NOT EXISTS idx_usage_events_day ON usage_events(day);
        CREATE INDEX IF NOT EXISTS idx_usage_events_session ON usage_events(session_id);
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
    // 幂等迁移：索引补齐（检索增强阶段 0）。索引只采用 hash 与当前输入一致的卡片，
    // 用两列 hash 记录「索引当前携带的卡片」，与期望值比对即得补齐差异：
    // - fts_card_hash：FTS 条目携带的卡片 hash（NULL = 未带）
    // - embed_card_hash：向量嵌入时携带的卡片 hash（NULL = 旧口径「标题 + 正文」）
    // - index_dirty：待补齐标记（卡片就绪 / 配置变更 / 手动触发时置 1，补齐成功后清）
    // - context_attempts：卡片生成失败计数（持久化，替换进程内 map）
    // 存量行默认值即与现状一致，不会误判脏。
    if missing("fts_card_hash") {
        migration.push_str("ALTER TABLE doc_segments ADD COLUMN fts_card_hash TEXT;\n");
    }
    if missing("index_dirty") {
        migration.push_str(
            "ALTER TABLE doc_segments ADD COLUMN index_dirty INTEGER NOT NULL DEFAULT 0;\n",
        );
    }
    if missing("context_attempts") {
        migration.push_str(
            "ALTER TABLE doc_segments ADD COLUMN context_attempts INTEGER NOT NULL DEFAULT 0;\n",
        );
    }
    // 阶段 1：生成成本与缓存命中（运维观测：shadow 实测的单文档成本基线）
    // - context_tokens：生成该卡实际消耗 tokens（端点未回传用量时按估算口径）
    // - context_reused：卡片由重新处理继承（缓存命中），生成时为 0
    if missing("context_tokens") {
        migration.push_str(
            "ALTER TABLE doc_segments ADD COLUMN context_tokens INTEGER NOT NULL DEFAULT 0;\n",
        );
    }
    if missing("context_reused") {
        migration.push_str(
            "ALTER TABLE doc_segments ADD COLUMN context_reused INTEGER NOT NULL DEFAULT 0;\n",
        );
    }
    if !migration.is_empty() {
        conn.execute_batch(&migration)?;
    }
    let has_embed_card_hash: bool = conn
        .prepare("SELECT COUNT(*) FROM pragma_table_info('doc_chunks') WHERE name = 'embed_card_hash'")?
        .query_row([], |row| row.get::<_, i64>(0))?
        > 0;
    if !has_embed_card_hash {
        conn.execute_batch("ALTER TABLE doc_chunks ADD COLUMN embed_card_hash TEXT;")?;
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

/* ============ 用量账本（usage_events） ============ */

/// 一轮模型消耗的账本事件（写入方：智能体轮循环的收口处）
#[derive(Debug, Clone)]
pub struct UsageEvent {
    /// 轮末时刻（epoch ms）
    pub ts: i64,
    pub session_id: String,
    pub provider: String,
    pub model: String,
    /// 各模型步完整请求上下文之和（计费口径，同 B-09 预算提醒）
    pub input_tokens: i64,
    /// 各模型步输出之和
    pub output_tokens: i64,
    /// 最后一步请求上下文（缓存命中率分母；与 TurnUsage.input_tokens 同锚点）
    pub context_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub latency_ms: i64,
    /// usage 缺失走估算
    pub approx: bool,
    pub interrupted: bool,
    /// 模型步失败终止的轮（tokens 为失败前已累计值，可为 0）
    pub failed: bool,
    pub is_subagent: bool,
    /// 记录来源：'chat'（主轮）/ 'subagent'（子代理轮）；回填沿用同口径
    pub source: String,
}

/// 看板查询载荷（usage_query 命令返回；日桶只含有数据的日期，前端补 0）
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageQueryPayload {
    pub summary: UsageSummaryRow,
    pub daily: Vec<UsageDailyRow>,
    pub models: Vec<UsageModelRow>,
    /// 看板「数据维护」的预览：30 天前（相对 `end_at`）可清理的记录量
    pub prunable: UsagePrunablePreview,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsagePrunablePreview {
    pub rows: i64,
    pub tokens: i64,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryRow {
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub context_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub approx_requests: i64,
    pub interrupted_requests: i64,
    pub failed_requests: i64,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageDailyRow {
    /// 本地日历日（YYYY-MM-DD，写入时由 SQLite localtime 派生）
    pub date_key: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub requests: i64,
    pub approx_requests: i64,
    pub interrupted_requests: i64,
    pub failed_requests: i64,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageModelRow {
    pub provider: String,
    pub model: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub requests: i64,
}

/// 写入一条账本事件。day 由 SQLite 按本地时区从 ts 派生（表达式作用于绑定参数，
/// 写入与查询共用同一口径，避免应用侧时区 / DST 计算分歧）。
pub fn insert_usage_event(conn: &Connection, event: &UsageEvent) -> AppResult<()> {
    conn.execute(
        "INSERT INTO usage_events (
           ts, day, session_id, provider, model,
           input_tokens, output_tokens, context_tokens,
           cache_read_tokens, cache_write_tokens, latency_ms,
           approx, interrupted, failed, is_subagent, source
         ) VALUES (
           ?1, date(?1 / 1000, 'unixepoch', 'localtime'), ?2, ?3, ?4,
           ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15
         )",
        params![
            event.ts,
            event.session_id,
            event.provider,
            event.model,
            event.input_tokens,
            event.output_tokens,
            event.context_tokens,
            event.cache_read_tokens,
            event.cache_write_tokens,
            event.latency_ms,
            event.approx as i64,
            event.interrupted as i64,
            event.failed as i64,
            event.is_subagent as i64,
            event.source,
        ],
    )?;
    Ok(())
}

/// 聚合窗口内的账本数据（`start_at` 含、`end_at` 含，epoch ms）。
/// 窗口以本地日历日对齐：`day >= date(start_at)`，日桶由前端按连续日补 0。
pub fn usage_query(conn: &Connection, start_at: i64, end_at: i64) -> AppResult<UsageQueryPayload> {
    let day_filter = "day >= date(?1 / 1000, 'unixepoch', 'localtime') AND ts <= ?2";

    let summary = {
        let mut stmt = conn.prepare(&format!(
            "SELECT COALESCE(COUNT(*), 0),
                    COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
                    COALESCE(SUM(context_tokens), 0),
                    COALESCE(SUM(cache_read_tokens), 0), COALESCE(SUM(cache_write_tokens), 0),
                    COALESCE(SUM(approx), 0), COALESCE(SUM(interrupted), 0), COALESCE(SUM(failed), 0)
             FROM usage_events WHERE {day_filter}"
        ))?;
        stmt.query_row(params![start_at, end_at], |row| {
            Ok(UsageSummaryRow {
                requests: row.get(0)?,
                input_tokens: row.get(1)?,
                output_tokens: row.get(2)?,
                context_tokens: row.get(3)?,
                cache_read_tokens: row.get(4)?,
                cache_write_tokens: row.get(5)?,
                approx_requests: row.get(6)?,
                interrupted_requests: row.get(7)?,
                failed_requests: row.get(8)?,
            })
        })?
    };

    let mut daily_stmt = conn.prepare(&format!(
        "SELECT day,
                COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
                COALESCE(COUNT(*), 0),
                COALESCE(SUM(approx), 0), COALESCE(SUM(interrupted), 0), COALESCE(SUM(failed), 0)
         FROM usage_events WHERE {day_filter}
         GROUP BY day ORDER BY day"
    ))?;
    let daily = daily_stmt
        .query_map(params![start_at, end_at], |row| {
            Ok(UsageDailyRow {
                date_key: row.get(0)?,
                input_tokens: row.get(1)?,
                output_tokens: row.get(2)?,
                requests: row.get(3)?,
                approx_requests: row.get(4)?,
                interrupted_requests: row.get(5)?,
                failed_requests: row.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut model_stmt = conn.prepare(&format!(
        "SELECT provider, model,
                COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
                COALESCE(COUNT(*), 0)
         FROM usage_events WHERE {day_filter}
         GROUP BY provider, model
         ORDER BY SUM(input_tokens + output_tokens) DESC, provider, model"
    ))?;
    let models = model_stmt
        .query_map(params![start_at, end_at], |row| {
            Ok(UsageModelRow {
                provider: row.get(0)?,
                model: row.get(1)?,
                input_tokens: row.get(2)?,
                output_tokens: row.get(3)?,
                requests: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // 「清理 30 天前」预览（看板固定维护窗口，与 usage_prune 的调用方口径一致）
    let prunable = {
        let mut stmt = conn.prepare(
            "SELECT COALESCE(COUNT(*), 0), COALESCE(SUM(input_tokens + output_tokens), 0)
             FROM usage_events WHERE day < date(?1 / 1000, 'unixepoch', 'localtime')",
        )?;
        stmt.query_row(params![end_at - USAGE_PRUNE_WINDOW_MS], |row| {
            Ok(UsagePrunablePreview {
                rows: row.get(0)?,
                tokens: row.get(1)?,
            })
        })?
    };

    Ok(UsageQueryPayload {
        summary,
        daily,
        models,
        prunable,
    })
}

/// 看板「数据维护」固定窗口：30 天（usage_query 预览与 usage_prune 共用口径）
const USAGE_PRUNE_WINDOW_MS: i64 = 30 * 86_400_000;

/// 账本裁剪结果
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsagePruneOutcome {
    /// 删除的事件条数
    pub rows: i64,
    /// 被删事件的 tokens 合计（输入 + 输出）
    pub tokens: i64,
}

/// 删除 `cutoff`（epoch ms）所在本地日之前的账本记录，返回删除量。
/// 汇总与删除用同一谓词，事务内完成（失败整体回滚）。
pub fn usage_prune(conn: &Connection, cutoff: i64) -> AppResult<UsagePruneOutcome> {
    let tx = conn.unchecked_transaction()?;
    let tokens: i64 = tx.query_row(
        "SELECT COALESCE(SUM(input_tokens + output_tokens), 0) FROM usage_events
         WHERE day < date(?1 / 1000, 'unixepoch', 'localtime')",
        params![cutoff],
        |row| row.get(0),
    )?;
    let rows = tx.execute(
        "DELETE FROM usage_events
         WHERE day < date(?1 / 1000, 'unixepoch', 'localtime')",
        params![cutoff],
    )? as i64;
    tx.commit()?;
    Ok(UsagePruneOutcome { rows, tokens })
}

/// 一次性回填标记（kv 键）：旧版本的用量只存在消息 `stats` 里，升级后首轮启动
/// 把历史消息的 stats 迁入账本，看板数字无缝衔接；标记防重复执行。
const USAGE_BACKFILL_KEY: &str = "usage-backfill-v1";

/// 把历史 assistant 消息里的 `stats` 回填为账本事件（一次性，kv 标记防重）。
/// 口径对齐旧看板：输入 = `roundInputTokens ?? inputTokens`（本轮口径），
/// 上下文 = `inputTokens`；时间戳取消息 `created_at` 列；子代理运行消息标记
/// source = 'subagent'。返回回填条数（已回填过返回 0）。
pub fn backfill_usage_events(conn: &Connection) -> AppResult<usize> {
    if kv_get(conn, USAGE_BACKFILL_KEY)?.is_some() {
        return Ok(0);
    }

    // LIKE 预过滤：只搬运可能带 stats 的消息行，避免全量 JSON 解析
    let mut stmt = conn.prepare(
        "SELECT session_id, created_at, data FROM messages
         WHERE role = 'assistant' AND data LIKE '%\"stats\"%'",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(stmt);

    let tx = conn.unchecked_transaction()?;
    let mut inserted = 0usize;
    for (session_id, created_at, data) in rows {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&data) else {
            continue;
        };
        let Some(stats) = value.get("stats") else {
            continue;
        };
        let number = |key: &str| -> i64 {
            stats
                .get(key)
                .and_then(serde_json::Value::as_i64)
                .unwrap_or(0)
                .max(0)
        };
        let input_tokens = number("roundInputTokens");
        let context_tokens = number("inputTokens");
        let event = UsageEvent {
            ts: created_at,
            session_id,
            provider: value
                .get("modelProvider")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or("未知供应商")
                .to_string(),
            model: value
                .get("modelLabel")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or("未知模型")
                .to_string(),
            // 旧看板展示口径：输入优先取「本轮输入」，缺失回退完整上下文
            input_tokens: if input_tokens > 0 {
                input_tokens
            } else {
                context_tokens
            },
            output_tokens: number("outputTokens"),
            context_tokens,
            cache_read_tokens: number("cacheReadTokens"),
            cache_write_tokens: number("cacheWriteTokens"),
            latency_ms: 0,
            approx: stats.get("approx").and_then(serde_json::Value::as_bool) == Some(true),
            interrupted: stats.get("interrupted").and_then(serde_json::Value::as_bool)
                == Some(true),
            failed: false,
            is_subagent: value.get("subagent").is_some(),
            source: if value.get("subagent").is_some() {
                "subagent".to_string()
            } else {
                "chat".to_string()
            },
        };
        insert_usage_event(&tx, &event)?;
        inserted += 1;
    }
    kv_set(&tx, USAGE_BACKFILL_KEY, Some("1"))?;
    tx.commit()?;
    Ok(inserted)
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

#[cfg(test)]
mod usage_tests {
    use super::*;

    fn event(ts: i64, provider: &str, model: &str, input: i64, output: i64) -> UsageEvent {
        UsageEvent {
            ts,
            session_id: "sess-1".to_string(),
            provider: provider.to_string(),
            model: model.to_string(),
            input_tokens: input,
            output_tokens: output,
            context_tokens: input,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            latency_ms: 0,
            approx: false,
            interrupted: false,
            failed: false,
            is_subagent: false,
            source: "chat".to_string(),
        }
    }

    #[test]
    fn usage_event_query_aggregates_by_day_and_model() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        // 同一天的两组（本地日由 SQLite localtime 派生；测试用相对当天 ±1 天的
        // 毫秒时间戳，不固定日期，聚合键与查询窗口同口径所以结果稳定）
        let now = 1_700_000_000_000i64;
        insert_usage_event(&conn, &event(now, "供应商A", "模型X", 100, 20)).unwrap();
        insert_usage_event(&conn, &event(now, "供应商A", "模型X", 200, 30)).unwrap();
        insert_usage_event(&conn, &event(now, "供应商B", "模型Y", 500, 50)).unwrap();

        let payload = usage_query(&conn, now - 86_400_000, now).unwrap();
        assert_eq!(payload.summary.requests, 3);
        assert_eq!(payload.summary.input_tokens, 800);
        assert_eq!(payload.summary.output_tokens, 100);
        // 模型分组：两家供应商两行，排序按 tokens 降序（B 先：550 > 350）
        assert_eq!(payload.models.len(), 2);
        assert_eq!(payload.models[0].provider, "供应商B");
        assert_eq!(payload.models[0].requests, 1);
        assert_eq!(payload.models[1].model, "模型X");
        assert_eq!(payload.models[1].input_tokens, 300);
        // 日桶：同一本地日合并为一行
        assert_eq!(payload.daily.len(), 1);
        assert_eq!(payload.daily[0].requests, 3);

        // 窗口外不聚合
        let outside = usage_query(&conn, now + 86_400_000, now + 2 * 86_400_000).unwrap();
        assert_eq!(outside.summary.requests, 0);
    }

    #[test]
    fn usage_prune_removes_rows_before_cutoff_day() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let now = 1_700_000_000_000i64;
        insert_usage_event(&conn, &event(now, "p", "m", 10, 5)).unwrap();
        insert_usage_event(&conn, &event(now + 40 * 86_400_000, "p", "m", 20, 8)).unwrap();

        // 清理 30 天前（cutoff = now + 30 天）：第一条在窗口外被删，第二条保留
        let outcome = usage_prune(&conn, now + 30 * 86_400_000).unwrap();
        assert_eq!(outcome.rows, 1);
        assert_eq!(outcome.tokens, 15);
        let after = usage_query(&conn, 0, now + 90 * 86_400_000).unwrap();
        assert_eq!(after.summary.requests, 1);
        assert_eq!(after.summary.input_tokens, 20);

        // 幂等：再清一次无变化
        let again = usage_prune(&conn, now + 30 * 86_400_000).unwrap();
        assert_eq!(again.rows, 0);
    }

    #[test]
    fn backfill_usage_events_runs_once_and_matches_old_dashboard_semantics() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let ts = 1_700_000_000_000i64;
        // 两条带 stats 的消息：普通轮 + 子代理运行消息（roundInput 缺失回退上下文）
        let message = |id: &str, stats: &str, subagent: bool| {
            let extra = if subagent {
                r#", "subagent": {"agentId": "a1"}"#
            } else {
                ""
            };
            format!(
                r#"{{ "id": "{id}", "role": "assistant", "content": "hi", "modelProvider": "供应商A", "modelLabel": "模型X", "stats": {stats}{extra} }}"#
            )
        };
        for (id, stats, subagent) in [
            (
                "m1",
                r#"{ "inputTokens": 900, "outputTokens": 40, "roundInputTokens": 120, "approx": true }"#,
                false,
            ),
            ("m2", r#"{ "inputTokens": 700, "outputTokens": 60 }"#, true),
        ] {
            conn.execute(
                "INSERT INTO messages (id, session_id, seq, role, status, created_at, data)
                 VALUES (?1, 's1', 1, 'assistant', 'done', ?2, ?3)",
                params![id, ts, message(id, stats, subagent)],
            )
            .unwrap();
        }
        // 无 stats 的消息不参与回填
        conn.execute(
            "INSERT INTO messages (id, session_id, seq, role, status, created_at, data)
             VALUES ('m3', 's1', 2, 'assistant', 'done', ?1, '{\"id\":\"m3\"}')",
            params![ts],
        )
        .unwrap();

        let inserted = backfill_usage_events(&conn).unwrap();
        assert_eq!(inserted, 2);

        let payload = usage_query(&conn, ts - 86_400_000, ts + 86_400_000).unwrap();
        assert_eq!(payload.summary.requests, 2);
        // 口径：roundInputTokens 优先（120），缺失回退 inputTokens（700）
        assert_eq!(payload.summary.input_tokens, 820);
        assert_eq!(payload.summary.context_tokens, 1600);
        assert_eq!(payload.summary.approx_requests, 1);
        assert_eq!(payload.models.len(), 1);
        assert_eq!(payload.models[0].requests, 2);

        // 标记防重：再次执行返回 0，条数不变
        assert_eq!(backfill_usage_events(&conn).unwrap(), 0);
        assert_eq!(kv_get(&conn, USAGE_BACKFILL_KEY).unwrap().is_some(), true);
    }
}

#[cfg(test)]
/// 幂等迁移：检索增强阶段 0 的索引补齐列。用「旧版 schema + 存量数据」验证
/// 列被补上、默认值与现状一致（不误判脏）、旧数据不变、重复执行无害。
mod migration_tests {
    use super::*;

    fn columns(conn: &Connection, table: &str) -> Vec<String> {
        conn.prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    }
    #[test]
    fn index_reconcile_columns_migrate_existing_rows_idempotently() {
        let conn = Connection::open_in_memory().unwrap();
        // 旧版 schema：doc_segments 无卡片四列 / 补齐三列，doc_chunks 无 segment_id / embed_card_hash
        conn.execute_batch(
            "CREATE TABLE doc_nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
               parent_id TEXT, status TEXT, created_at INTEGER NOT NULL, data TEXT NOT NULL);
             CREATE TABLE doc_segments (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, seq INTEGER NOT NULL,
               title TEXT NOT NULL, content TEXT NOT NULL, tokens INTEGER NOT NULL,
               enabled INTEGER NOT NULL DEFAULT 1);
             CREATE TABLE doc_chunks (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, seq INTEGER NOT NULL,
               title TEXT NOT NULL, content TEXT NOT NULL, tokens INTEGER NOT NULL,
               enabled INTEGER NOT NULL DEFAULT 1);
             INSERT INTO doc_nodes VALUES ('d1', 'file', '旧文档.md', 'root', 'ready', 0, '{}');
             INSERT INTO doc_segments VALUES ('s1', 'd1', 1, '旧标题', '旧正文', 10, 1);
             INSERT INTO doc_chunks VALUES ('c1', 'd1', 1, '旧标题', '旧正文', 10, 1);",
        )
        .unwrap();

        init_schema(&conn).unwrap();
        for column in [
            "context_text",
            "context_hash",
            "context_prompt_version",
            "context_status",
            "fts_card_hash",
            "index_dirty",
            "context_attempts",
            "context_tokens",
            "context_reused",
        ] {
            assert!(
                columns(&conn, "doc_segments").iter().any(|name| name == column),
                "doc_segments 缺列 {column}"
            );
        }
        for column in ["segment_id", "embed_card_hash"] {
            assert!(
                columns(&conn, "doc_chunks").iter().any(|name| name == column),
                "doc_chunks 缺列 {column}"
            );
        }
        // 存量行默认值即现状：未置脏、未带卡、无失败计数、无成本记录
        let (dirty, attempts, fts_hash, embed_hash, tokens, reused): (
            i64,
            i64,
            Option<String>,
            Option<String>,
            i64,
            i64,
        ) = conn
            .query_row(
                "SELECT s.index_dirty, s.context_attempts, s.fts_card_hash, c.embed_card_hash,
                        s.context_tokens, s.context_reused
                 FROM doc_segments s JOIN doc_chunks c ON c.doc_id = s.doc_id
                 WHERE s.id = 's1'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(dirty, 0, "存量行不得被误判为脏");
        assert_eq!(attempts, 0);
        assert_eq!(fts_hash, None);
        assert_eq!(embed_hash, None);
        assert_eq!((tokens, reused), (0, 0), "存量行无成本记录");
        // 旧数据不变
        let (title, content): (String, String) = conn
            .query_row("SELECT title, content FROM doc_segments WHERE id = 's1'", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!((title.as_str(), content.as_str()), ("旧标题", "旧正文"));
        // 幂等：再跑一次不报错、列不重复
        init_schema(&conn).unwrap();
        assert_eq!(
            columns(&conn, "doc_segments").iter().filter(|name| *name == "index_dirty").count(),
            1
        );
    }
}

#[cfg(test)]
/// 图片处理阶段 0：doc_images 建表。验证新旧库均可启动、列形状与默认值、
/// 唯一索引（同文档同哈希只留一条）、重复 init_schema 幂等且不影响既有表迁移。
mod doc_images_tests {
    use super::*;

    /// (name, type, notnull, dflt_value) 形状
    fn shape(conn: &Connection, table: &str) -> Vec<(String, String, i64, Option<String>)> {
        conn.prepare(&format!(
            "SELECT name, type, `notnull`, dflt_value FROM pragma_table_info('{table}') ORDER BY cid"
        ))
        .unwrap()
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect()
    }

    #[test]
    fn doc_images_schema_is_complete_and_idempotent() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let got = shape(&conn, "doc_images");
        let expect: Vec<(&str, &str, i64, Option<&str>)> = vec![
            // 注：SQLite 的 TEXT PRIMARY KEY 在 pragma_table_info 里 notnull=0（引擎
            // 特性，与 doc_chunks / doc_segments 等既有表一致），靠主键唯一性兜底
            ("id", "TEXT", 0, None),
            ("doc_id", "TEXT", 1, None),
            ("path", "TEXT", 1, None),
            ("mime", "TEXT", 1, None),
            ("byte_size", "INTEGER", 1, None),
            ("width", "INTEGER", 0, None),
            ("height", "INTEGER", 0, None),
            ("sha256", "TEXT", 1, None),
            ("seq", "INTEGER", 1, None),
            ("source_key", "TEXT", 1, Some("''")),
            ("page_no", "INTEGER", 0, None),
            ("alt", "TEXT", 1, Some("''")),
            ("status", "INTEGER", 1, Some("0")),
            ("engine", "TEXT", 1, Some("''")),
            ("prompt_version", "TEXT", 1, Some("''")),
            ("ocr_text", "TEXT", 0, None),
            ("vlm_text", "TEXT", 0, None),
            ("text", "TEXT", 0, None),
            ("error", "TEXT", 0, None),
            ("attempts", "INTEGER", 1, Some("0")),
            ("tokens", "INTEGER", 1, Some("0")),
            ("created_at", "INTEGER", 1, Some("0")),
            ("updated_at", "INTEGER", 1, Some("0")),
        ];
        assert_eq!(got.len(), expect.len(), "doc_images 列数不符：{got:?}");
        for (i, (name, kind, notnull, dflt)) in expect.iter().enumerate() {
            let (g_name, g_kind, g_notnull, g_dflt) = &got[i];
            assert_eq!(g_name, name, "第 {i} 列名不符");
            assert_eq!(g_kind, kind, "{name} 类型不符");
            assert_eq!(g_notnull, notnull, "{name} NOT NULL 不符");
            assert_eq!(
                g_dflt.as_deref().map(str::trim),
                dflt.map(str::trim),
                "{name} 默认值不符"
            );
        }
        // 写入一行走默认值，验证默认值可用
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq)
             VALUES ('img-abc.png', 'doc-1', 'images/img-abc.png', 'image/png', 10, 'h1', 1)",
            [],
        )
        .unwrap();
        let (status, alt, attempts, tokens): (i64, String, i64, i64) = conn
            .query_row(
                "SELECT status, alt, attempts, tokens FROM doc_images WHERE id = 'img-abc.png'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!((status, alt.as_str(), attempts, tokens), (0, "", 0, 0));

        // 旧库（无 doc_images 的历史 schema）启动补建，既有表迁移不受影响
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE doc_segments (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL,
                   seq INTEGER NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL,
                   tokens INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1);
                 INSERT INTO doc_segments VALUES ('s1', 'd1', 1, '旧标题', '旧正文', 10, 1);",
            )
            .unwrap();
        init_schema(&legacy).unwrap();
        assert!(!shape(&legacy, "doc_images").is_empty(), "旧库未补建 doc_images");
        let (title, content): (String, String) = legacy
            .query_row("SELECT title, content FROM doc_segments WHERE id = 's1'", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!((title.as_str(), content.as_str()), ("旧标题", "旧正文"));

        // 幂等：重复 init_schema 不报错、不重复建索引；唯一索引生效
        init_schema(&conn).unwrap();
        assert_eq!(shape(&conn, "doc_images").len(), expect.len());
        let dup = conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq)
             VALUES ('img-other.png', 'doc-1', 'images/img-other.png', 'image/png', 10, 'h1', 2)",
            [],
        );
        assert!(dup.is_err(), "同文档同哈希应被 UNIQUE(doc_id, sha256) 拒绝");
        let indexes: i64 = legacy
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index'
                 AND tbl_name = 'doc_images' AND sql IS NOT NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(indexes, 2, "应有 doc 索引与 hash 唯一索引两条");
    }
}
