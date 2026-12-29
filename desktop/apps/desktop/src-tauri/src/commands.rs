//! Tauri 命令层：前端 IPC 契约。所有数据访问经 AppState 的锁完成；
//! 异步命令遵守「锁库读参数 → 无锁网络 → 锁库写结果」的阶段编排。

use std::collections::{BTreeMap, HashMap, HashSet};
use rusqlite::OptionalExtension;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;
use tauri_plugin_dialog::DialogExt;

use crate::agent::TurnRuntime;
use crate::error::{AppError, AppResult};
use crate::{agent, db, ingest, kb, net, permissions, AppState};

/* ============ 启动装载与元数据镜像 ============ */

/// 数据守护：全量镜像把「有」覆盖成「空」前强制留档（`VACUUM INTO` 一致性快照）。
/// 留档失败则拒绝本次清空——宁可不保存，也不能让灾难性写入落库。
/// 背景：前端在空状态下镜像保存时，`DELETE FROM projects` 后无可插入，整表会被清空；
/// 此后任何清空都会留下 `data/backups/` 快照。
/// 拦截 / 留档均写配置审计（A-25，`label` 为「项目 / 供应商」）。
fn guard_empty_overwrite(
    conn: &rusqlite::Connection,
    count_sql: &str,
    prefix: &str,
    incoming_len: usize,
    label: &str,
) -> AppResult<()> {
    if incoming_len > 0 {
        return Ok(());
    }
    let existing: i64 = conn.query_row(count_sql, [], |row| row.get(0))?;
    if existing == 0 {
        return Ok(());
    }
    let dir = match crate::paths::backups_dir() {
        Ok(dir) => dir,
        Err(error) => {
            let detail = format!(
                "「{label}」全量镜像从 {existing} 条覆盖为空，且备份目录不可用，已阻止写入：{error}"
            );
            let _ = crate::audit::record(conn, "guard", "blocked", label, &detail);
            return Err(AppError::msg(format!("无法创建备份目录：{error}")));
        }
    };
    let Some(snapshot) = db::backup_snapshot(conn, &dir, prefix, 12) else {
        let detail =
            format!("「{label}」全量镜像从 {existing} 条覆盖为空，自动备份失败，已阻止写入");
        let _ = crate::audit::record(conn, "guard", "blocked", label, &detail);
        return Err(AppError::msg("清空前的自动备份失败，已阻止本次写入（避免数据丢失）"));
    };
    let name = snapshot
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    let detail = format!("「{label}」全量镜像从 {existing} 条覆盖为空，已自动留档 {name}");
    let _ = crate::audit::record(conn, "guard", "snapshot", label, &detail);
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootPayload {
    pub projects: Vec<Value>,
    pub sessions: Vec<Value>,
    pub providers: Vec<Value>,
    pub composer: Option<Value>,
}

/// 启动全量装载：项目 / 会话（含消息）/ 供应商 / composer 偏好。
/// 初始状态为空：不播种任何出厂供应商 / 模型（配置属于用户自己的接入数据）。
#[tauri::command]
pub fn db_load_all(state: State<'_, AppState>) -> AppResult<BootPayload> {
    let conn = state.db.lock();
    load_boot_payload(&conn)
}

/// 装载主体（独立成函数以便单测守护「初始状态为空」）。
fn load_boot_payload(conn: &rusqlite::Connection) -> AppResult<BootPayload> {
    let projects = db::read_json_list(conn, "SELECT data FROM projects ORDER BY position", [])?;
    let mut sessions: Vec<Value> = db::read_json_list(
        conn,
        "SELECT data FROM sessions ORDER BY updated_at DESC",
        [],
    )?;
    // 消息按会话归组后回填到 session.messages
    let mut by_session: HashMap<String, Vec<Value>> = HashMap::new();
    {
        let mut stmt =
            conn.prepare("SELECT session_id, data FROM messages ORDER BY session_id, seq")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (session_id, data) = row?;
            by_session
                .entry(session_id)
                .or_default()
                .push(serde_json::from_str(&data)?);
        }
    }
    for session in &mut sessions {
        if let Some(map) = session.as_object_mut() {
            let id = map.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let messages = by_session.remove(&id).unwrap_or_default();
            map.insert("messages".to_string(), Value::Array(messages));
        }
    }
    let providers = db::read_json_list(conn, "SELECT data FROM providers ORDER BY position", [])?;
    let composer = db::kv_get(conn, "fangcun-composer")?
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    Ok(BootPayload { projects, sessions, providers, composer })
}

/// 项目全量镜像（前端 debounce 后整体写回）
#[tauri::command]
pub fn db_save_projects(state: State<'_, AppState>, projects: Vec<Value>) -> AppResult<()> {
    let mut conn = state.db.lock();
    guard_empty_overwrite(
        &conn,
        "SELECT COUNT(*) FROM projects",
        "projects-empty",
        projects.len(),
        "项目",
    )?;
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM projects", [])?;
    for (position, project) in projects.iter().enumerate() {
        let id = project.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if id.is_empty() {
            continue;
        }
        let name = project.get("name").and_then(|v| v.as_str()).unwrap_or("");
        tx.execute(
            "INSERT INTO projects (id, name, position, data) VALUES (?1, ?2, ?3, ?4)",
            [id, name, &(position as i64).to_string(), &serde_json::to_string(project)?],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// 会话全量镜像：会话行 upsert + 消息增量同步（新增 / 更新 / 删除）
#[tauri::command]
pub fn db_save_sessions(state: State<'_, AppState>, sessions: Vec<Value>) -> AppResult<()> {
    let mut conn = state.db.lock();
    let tx = conn.transaction()?;
    for session in &sessions {
        let id = session.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if id.is_empty() {
            continue;
        }
        let title = session.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let project_id = session.get("projectId").and_then(|v| v.as_str());
        let updated_at = session.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
        let mut data = session.clone();
        if let Some(map) = data.as_object_mut() {
            map.remove("messages");
        }
        tx.execute(
            "INSERT INTO sessions (id, title, project_id, updated_at, data) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET title = excluded.title, project_id = excluded.project_id,
               updated_at = excluded.updated_at, data = excluded.data",
            [
                id.as_str(),
                title.as_str(),
                project_id.unwrap_or(""),
                &updated_at.to_string(),
                &serde_json::to_string(&data)?,
            ],
        )?;

        // 消息增量同步：payload 内逐条 upsert（seq 按数组序），payload 缺失的删除
        let incoming = session
            .get("messages")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let incoming_ids: HashSet<String> = incoming
            .iter()
            .filter_map(|m| m.get("id").and_then(|v| v.as_str()).map(String::from))
            .collect();
        let mut existing_ids: HashSet<String> = HashSet::new();
        {
            let mut stmt = tx.prepare("SELECT id FROM messages WHERE session_id = ?1")?;
            let rows = stmt.query_map([id.as_str()], |row| row.get::<_, String>(0))?;
            for row in rows {
                existing_ids.insert(row?);
            }
        }
        for (seq, message) in incoming.iter().enumerate() {
            let message_id =
                message.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if message_id.is_empty() {
                continue;
            }
            let role = message.get("role").and_then(|v| v.as_str()).unwrap_or("user");
            let status = message.get("status").and_then(|v| v.as_str()).unwrap_or("done");
            let created_at = message.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0);
            tx.execute(
                "INSERT INTO messages (id, session_id, seq, role, status, created_at, data)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, role = excluded.role,
                   status = excluded.status, created_at = excluded.created_at, data = excluded.data",
                [
                    message_id.as_str(),
                    id.as_str(),
                    &(seq as i64).to_string(),
                    role,
                    status,
                    &created_at.to_string(),
                    &serde_json::to_string(message)?,
                ],
            )?;
        }
        for message_id in existing_ids.difference(&incoming_ids) {
            tx.execute("DELETE FROM messages WHERE id = ?1", [message_id])?;
        }
    }
    // 会话行本身被删除时，其消息与检查点一并清理
    tx.execute(
        "DELETE FROM messages WHERE session_id NOT IN (SELECT id FROM sessions)",
        [],
    )?;
    tx.execute(
        "DELETE FROM file_checkpoints WHERE session_id NOT IN (SELECT id FROM sessions)",
        [],
    )?;
    tx.commit()?;
    Ok(())
}

/// 删除会话行（镜像删除由 db_save_sessions 的 diff 完成不需要单独命令，
/// 但删除会话的即时清理在该命令中完成以避免 debounce 延迟期间读到悬挂行）
#[tauri::command]
pub fn db_delete_session(state: State<'_, AppState>, id: String) -> AppResult<()> {
    // 后台任务随会话删除结束（B-06）：进程树同步终止，注册表条目与待注入通知清理
    state.background.shutdown_session(&id);
    // 子代理随会话删除终止并清空（B-07）：活动子循环在下个检查点退出
    state.subagents.shutdown_session(&id);
    // 常驻 PTY 终端随会话删除结束（A-07）：shell 与子进程树一并终止
    state.terminal.shutdown_session(&id);
    {
        let conn = state.db.lock();
        conn.execute("DELETE FROM messages WHERE session_id = ?1", [&id])?;
        crate::checkpoints::delete_for_session(&conn, &id)?;
        conn.execute("DELETE FROM sessions WHERE id = ?1", [&id])?;
    }
    // 会话级临时工作区随会话删除清理（A-26）；失败不阻塞会话删除
    let _ = crate::paths::remove_agent_scratch(&id);
    Ok(())
}

/// 用量看板查询（B-19 改账本口径）：聚合 `usage_events`（轮末实时写入的独立
/// 事实源，与会话 / 消息删除解耦）。窗口 `[start_at, end_at]` epoch ms，按本地
/// 日历日对齐；返回总计、有数据的日桶与模型分组，前端补 0 / 算占比。
#[tauri::command]
pub fn usage_query(
    state: State<'_, AppState>,
    start_at: i64,
    end_at: i64,
) -> AppResult<db::UsageQueryPayload> {
    let conn = state.db.lock();
    db::usage_query(&conn, start_at, end_at)
}

/// 清理 `cutoff`（epoch ms）所在本地日之前的账本记录，返回删除条数与 tokens。
#[tauri::command]
pub fn usage_prune(state: State<'_, AppState>, cutoff: i64) -> AppResult<db::UsagePruneOutcome> {
    let conn = state.db.lock();
    db::usage_prune(&conn, cutoff)
}

/// 供应商全量镜像（含模型配置；API Key 一并入库）。
/// A-25：落库前按旧行做字段级 diff，审计与镜像同一事务提交——空覆盖被拦截时
/// 不会留下「已删除」的假记录。
#[tauri::command]
pub fn db_save_providers(state: State<'_, AppState>, providers: Vec<Value>) -> AppResult<()> {
    let mut conn = state.db.lock();
    guard_empty_overwrite(
        &conn,
        "SELECT COUNT(*) FROM providers",
        "providers-empty",
        providers.len(),
        "供应商",
    )?;
    let previous: Vec<Value> =
        db::read_json_list(&conn, "SELECT data FROM providers ORDER BY position", [])?;
    let drafts = crate::audit::diff_providers(&previous, &providers);
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM providers", [])?;
    for (position, provider) in providers.iter().enumerate() {
        let id = provider.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if id.is_empty() {
            continue;
        }
        let name = provider.get("name").and_then(|v| v.as_str()).unwrap_or("");
        tx.execute(
            "INSERT INTO providers (id, name, position, data) VALUES (?1, ?2, ?3, ?4)",
            [id, name, &(position as i64).to_string(), &serde_json::to_string(provider)?],
        )?;
    }
    crate::audit::record_many(&tx, &drafts)?;
    tx.commit()?;
    Ok(())
}

/// 读取 kv（JSON 字符串原样返回；缺键为 null）
#[tauri::command]
pub fn kv_get(state: State<'_, AppState>, key: String) -> AppResult<Option<String>> {
    let conn = state.db.lock();
    db::kv_get(&conn, &key)
}

/// 写 kv（value 传 null 即删除）
#[tauri::command]
pub fn kv_set(state: State<'_, AppState>, key: String, value: Option<String>) -> AppResult<()> {
    let conn = state.db.lock();
    db::kv_set(&conn, &key, value.as_deref())
}

/// 项目级权限规则（B-13）：设置页查看全部规则（按项目分组由前端完成）。
/// kv 为权威数据源；审批循环写规则后前端经本命令重新拉取即可看到最新状态。
#[tauri::command]
pub fn permission_rules(
    state: State<'_, AppState>,
) -> AppResult<Vec<permissions::PermissionRule>> {
    let conn = state.db.lock();
    Ok(permissions::load_rules(&conn))
}

/// 删除一条项目级权限规则（B-13）；返回删除后的最新列表，设置页一次往返更新。
/// 删除从下一次审批起生效：循环每次审批前现读 kv（同一 db 锁内 load → 过滤 → save）。
#[tauri::command]
pub fn permission_rule_delete(
    state: State<'_, AppState>,
    id: String,
) -> AppResult<Vec<permissions::PermissionRule>> {
    let conn = state.db.lock();
    permissions::remove_rule(&conn, &id)
}

/// 配置变更审计（A-25）：按时间倒序读取（设置 → 常规 → 配置变更记录）。
#[tauri::command]
pub fn config_audit_list(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> AppResult<Vec<crate::audit::AuditEntry>> {
    let conn = state.db.lock();
    crate::audit::list(&conn, limit.unwrap_or(crate::audit::LIST_LIMIT))
}

/// 清空配置变更审计（不可恢复；仅清记录，不影响配置本身）。
#[tauri::command]
pub fn config_audit_clear(state: State<'_, AppState>) -> AppResult<()> {
    let conn = state.db.lock();
    crate::audit::clear(&conn)
}

/// 联网搜索引擎目录（A-29）：设置页按此渲染分组清单与默认开关。
/// 出厂表 + 用户维护存储（fangcun-web-engine-store）的合并结果，无副作用；
/// 后端行为与 UI 共用同一事实源。引擎可维护（增删改查）后，编辑回填需要
/// url 字段，自定义行依 custom 标记展示徽章与操作。
#[tauri::command]
pub fn web_engines(
    state: State<'_, AppState>,
) -> AppResult<Vec<crate::agent::tools::web_search::EngineInfo>> {
    let conn = state.db.lock();
    let store = crate::agent::tools::web_search::parse_engine_store(
        db::kv_get(&conn, crate::agent::tools::web_search::ENGINE_STORE_KEY)?
            .as_deref(),
    );
    Ok(crate::agent::tools::web_search::engine_catalog(&store))
}

/* ============ 子代理设置（B-07 扩展） ============ */

/// 子代理设置目录（设置 → 扩展管理 → 子代理）：自定义可用工具候选 + 内置类型
/// 展示信息。与运行时工具白名单同一事实源（`CUSTOM_TOOL_CATALOG` /
/// `builtin_profiles`），无副作用。
#[tauri::command]
pub fn subagent_catalog() -> crate::agent::subagent::SubagentCatalog {
    crate::agent::subagent::catalog()
}

/* ============ 记忆（B-14） ============ */

/// 记忆快照：开关 + 全部条目（设置页 / 消息操作入口用）。
#[tauri::command]
pub fn memory_snapshot(state: State<'_, AppState>) -> AppResult<Value> {
    let conn = state.db.lock();
    Ok(agent::memory::snapshot(&agent::memory::load(&conn)))
}

/// 手动新增一条记忆（设置页 / 消息「记住这一点」）：归一化 + 脱敏 + 去重 +
/// 容量约束后原子写回；重复时返回已有条目（`duplicate: true`）。
#[tauri::command]
pub fn memory_add(
    state: State<'_, AppState>,
    text: String,
    kind: Option<String>,
    project_id: Option<String>,
) -> AppResult<agent::memory::AddOutcome> {
    let conn = state.db.lock();
    agent::memory::add_entry(
        &conn,
        &text,
        kind.as_deref(),
        "manual",
        project_id.as_deref(),
    )
    .map_err(AppError::msg)
}

/// 删除一条记忆（不可恢复）。
#[tauri::command]
pub fn memory_delete(state: State<'_, AppState>, id: String) -> AppResult<bool> {
    let conn = state.db.lock();
    agent::memory::delete_entry(&conn, &id).map_err(AppError::msg)
}

/// 清空全部记忆（开关保持不变）。
#[tauri::command]
pub fn memory_clear(state: State<'_, AppState>) -> AppResult<()> {
    let conn = state.db.lock();
    agent::memory::clear(&conn).map_err(AppError::msg)
}

/// 保存开关（注入总开关 / 自动提取）。
#[tauri::command]
pub fn memory_save_settings(
    state: State<'_, AppState>,
    enabled: bool,
    auto_extract: bool,
) -> AppResult<Value> {
    let conn = state.db.lock();
    let config =
        agent::memory::save_settings(&conn, enabled, auto_extract).map_err(AppError::msg)?;
    Ok(agent::memory::snapshot(&config))
}

/// 自动提取（B-14 后置）：辅模型分析一轮成功对话，产出新记忆并**原子落库**。
/// 开关在执行入口二次校验（防旧前端 / 竞态）；解析失败按「无候选」静默返回，
/// 只有真实的模型请求失败才向上抛（前端记诊断日志、不打扰用户）。
#[tauri::command]
pub async fn memory_extract(
    state: State<'_, AppState>,
    provider: Value,
    model: Value,
    user_text: String,
    assistant_text: String,
    project_id: Option<String>,
) -> AppResult<agent::memory::MergeOutcome> {
    let empty = || agent::memory::MergeOutcome {
        added: Vec::new(),
        skipped: 0,
    };
    // 开关校验（短作用域锁）
    {
        let conn = state.db.lock();
        let config = agent::memory::load(&conn);
        if !config.enabled || !config.auto_extract {
            return Ok(empty());
        }
    }
    let input = agent::memory::extract_input(&user_text, &assistant_text);
    if input.trim().is_empty() {
        return Ok(empty());
    }
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let output = net::aux_model_request(
        &state.client,
        &provider,
        &model,
        agent::memory::MEMORY_EXTRACT_SYSTEM_PROMPT,
        &input,
        Some(crate::reasoning::aux_max_output(&model, 1_024)),
        std::time::Duration::from_secs(60),
        net::AuxReasoning {
            thinking: crate::reasoning::aux_reasoning_level(&model),
        },
        &cancelled,
        None,
    )
    .await
    .map_err(|error| match error {
        net::StepError::ToolsUnsupported => AppError::msg("该端点不支持本次请求"),
        net::StepError::Failed(message) => AppError::msg(message),
    })?;
    let candidates = agent::memory::parse_extraction(&output.text);
    if candidates.is_empty() {
        return Ok(empty());
    }
    let conn = state.db.lock();
    agent::memory::merge_extracted(&conn, &candidates, project_id.as_deref())
        .map_err(AppError::msg)
}

/* ============ 知识大脑 ============ */

/// 知识域状态读取（含切片内容）
#[tauri::command]
pub fn kb_state(state: State<'_, AppState>) -> AppResult<kb::KbState> {
    let conn = state.db.lock();
    kb::load_state(&conn)
}

/// 知识配置镜像（diff 驱动：节点删除级联、切片启停同步索引）
#[tauri::command]
pub fn kb_save_config(state: State<'_, AppState>, config: kb::KbConfigPayload) -> AppResult<()> {
    let conn = state.db.lock();
    let mut fts = state.fts.lock();
    let mut vectors = state.vectors.lock();
    kb::save_config(&conn, &mut fts, &mut vectors, &config)
}

/// 知识库检索（阶段编排：锁库准备 → 无锁向量查询 → 锁库融合 → 无锁重排 → 装配）
#[tauri::command]
pub async fn kb_search(
    state: State<'_, AppState>,
    input: kb::SearchInput,
) -> AppResult<kb::SearchOutcome> {
    run_search(state.inner(), &input).await
}

/// 检索五阶段编排的可复用实现（agent 工作流进程内直调，绕开 IPC 与快照搬运）
pub(crate) async fn run_search(
    state: &TurnRuntime,
    input: &kb::SearchInput,
) -> AppResult<kb::SearchOutcome> {
    let client = state.client.clone();
    // 阶段一：锁库读取计划
    let (plans, skipped, providers) = {
        let conn = state.db.lock();
        kb::search_prepare(&conn, input)?
    };
    if plans.is_empty() {
        return Ok(kb::search_finalize(input, &[], skipped, Vec::new()));
    }
    // 阶段二：查询向量化（无锁）
    let query_vectors = kb::embed_queries(&client, &providers, &plans, &input.query).await;
    // 阶段三：融合检索（锁 db + fts + vectors）
    let mut batches = {
        let conn = state.db.lock();
        let fts = state.fts.lock();
        let mut vectors = state.vectors.lock();
        kb::search_execute(&conn, &fts, &mut vectors, &plans, input, &query_vectors)?
    };
    // 阶段四：重排（无锁）
    kb::search_rerank(&client, &providers, &input.query, &mut batches).await;
    // 阶段五：装配（纯内存）
    let mut outcome = kb::search_finalize(input, &plans, skipped, batches);
    // 阶段六：图片清单（短锁，只对含 kbimg: 标记的命中回查 doc_images）
    {
        let conn = state.db.lock();
        kb::attach_hit_images(&conn, &mut outcome)?;
    }
    Ok(outcome)
}

/// 步骤事件出口：Channel 推送（前端步骤条 / 弹窗实时）+ 运行记录落库（doc_process_runs）双写。
/// 落库是旁路观测：失败只影响历史查询，不阻断处理管线。
struct StepSink<'a> {
    doc_id: String,
    channel: &'a tauri::ipc::Channel<kb::ProcessStepEvent>,
    recorder: kb::RunRecorder<'a>,
    /// extract 步骤最近一次 detail（图片抽取统计 / 解读进度 / 读取失败原因）。
    /// extract 收口时并入 done 事件：RunRecorder 的终态 detail 会覆盖 running
    /// 中间进度，不并入则处理记录里看不到图片处理结果。
    last_extract_detail: parking_lot::Mutex<Option<String>>,
}

impl StepSink<'_> {
    fn send(&self, step: &str, status: &str, detail: Option<String>) {
        if step == kb::STEP_EXTRACT {
            if let Some(detail) = &detail {
                *self.last_extract_detail.lock() = Some(detail.clone());
            }
        }
        let _ = self
            .channel
            .send(kb::step_event(&self.doc_id, step, status, detail.clone()));
        self.recorder.step(step, status, detail.as_deref());
    }

    /// extract 收口 detail（无图片处理信息时为 None）
    fn extract_detail(&self) -> Option<String> {
        self.last_extract_detail.lock().clone()
    }

    /// 携带附加字段（doc_status / chunk_count / doc_node）的事件
    fn send_event(&self, event: kb::ProcessStepEvent) {
        self.recorder.step(&event.step, &event.status, event.detail.as_deref());
        let _ = self.channel.send(event);
    }
}

/// 提取正文（含视觉转写兜底，A-02）：常规提取失败且属图片 / 无文本层扫描 PDF 时，
/// 读「文档模型」配置（VLM 优先、OCR 兜底）逐页转写；进度经 extract 步骤 detail 推进。
/// 提取成功后接图片抽取落盘（图片处理阶段 1）：内嵌图走抽取器，扫描页 / 独立
/// 图片在转写产物上落盘 + 占位符。
async fn extract_with_visual(
    state: &AppState,
    job: &kb::DocJob,
    sink: &StepSink<'_>,
) -> Result<String, String> {
    let send = |status: &str, detail: Option<String>| {
        sink.send(kb::STEP_EXTRACT, status, detail);
    };
    match kb::extract_doc_text(job) {
        Ok(text) => extract_and_replace_images(state, job, text, sink).await,
        Err(message) => {
            if !kb::needs_visual(job, &message) {
                return Err(message);
            }
            let (plans, cache) = {
                let conn = state.db.lock();
                let plans = kb::resolve_vision_plans(&conn)?;
                let cache = kb::load_visual_cache(&conn, &job.doc_id).unwrap_or_default();
                (plans, cache)
            };
            if !plans.any() {
                return Err(format!("{message}（{}）", plans.unavailable_error()));
            }
            let mut progress = |detail: String| send("running", Some(detail));
            match kb::transcribe_visual(&state.client, job, &plans, &cache, &mut progress).await {
                Ok(transcription) if transcription.text.trim().is_empty() => {
                    Err("视觉转写完成但未得到文字内容".to_string())
                }
                Ok(transcription) => {
                    persist_visual_images(state, job, transcription, sink).await
                }
                Err(reason) => Err(format!("视觉转写失败：{reason}（常规提取：{message}）")),
            }
        }
    }
}

/// 嵌入图片抽取 + 占位符替换（图片处理阶段 1）：spawn_blocking 抽取落盘（锁外，
/// 大文件不阻塞 tokio worker）→ 短锁写 doc_images + stale 清理 → 纯函数重写正文。
/// 单图失败不阻断；整体抽取失败也不阻断文档（token 静默剥离，原因进步骤 detail）。
async fn extract_and_replace_images(
    state: &AppState,
    job: &kb::DocJob,
    text: String,
    sink: &StepSink<'_>,
) -> Result<String, String> {
    let send = |status: &str, detail: Option<String>| {
        sink.send(kb::STEP_EXTRACT, status, detail);
    };
    let format = kb::media_format_for(job.kind);
    if format.is_none() {
        return Ok(text);
    }
    let config = {
        let conn = state.db.lock();
        kb::DocImageConfig::load(&conn).map_err(|e| e.to_string())?
    };
    if !config.image_enabled {
        // 关闭图片解读：不抽取内嵌图片；按空集合做 stale 清理——旧 doc_images
        // 行与 images/ 文件随重新处理移除（与弹窗「重新处理时移除」和手册口径
        // 一致），解析产物中的位置 token 静默剥离，正文与切片不含控制字符
        //（md/html 无 token，原样返回）
        {
            let conn = state.db.lock();
            let keep: HashSet<String> = HashSet::new();
            kb::cleanup_stale_doc_images(&conn, &job.doc_id, &keep)
                .map_err(|error| error.to_string())?;
        }
        send(
            "running",
            Some("图片解读已关闭：旧图片已清理，跳过内嵌图片抽取".to_string()),
        );
        return Ok(ingest::image_token::strip_all_tokens(&text));
    }
    send("running", Some("抽取图片中…".to_string()));
    let mut options = kb::image_extract_options(&config);
    if format == Some(kb::MediaFormat::Pdf) {
        options.page_text_chars = kb::pdf_page_text_chars(&text);
    }
    let blocking_job = job.clone();
    let blocking_text = text.clone();
    let outcome = match tokio::task::spawn_blocking(move || {
        kb::extract_and_store_images(&blocking_job, &blocking_text, &options)
    })
    .await
    {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(error)) => {
            send("running", Some(format!("图片抽取失败：{error}")));
            return Ok(ingest::image_token::strip_all_tokens(&text));
        }
        Err(error) => {
            send("running", Some(format!("图片抽取任务失败：{error}")));
            return Ok(ingest::image_token::strip_all_tokens(&text));
        }
    };
    let extracted_count = outcome.rows.len();
    // 短锁：写行 + stale 清理 + 读保留行（md/html 复用与解读注解的事实源）+ 视觉计划
    let (rows, plans) = {
        let conn = state.db.lock();
        kb::persist_doc_images(&conn, &job.doc_id, &outcome.rows).map_err(|e| e.to_string())?;
        let existing = kb::load_doc_image_rows(&conn, &job.doc_id).map_err(|e| e.to_string())?;
        let keep = kb::stale_keep_ids(&outcome, &existing);
        kb::cleanup_stale_doc_images(&conn, &job.doc_id, &keep).map_err(|e| e.to_string())?;
        let rows: Vec<kb::DocImageRow> = existing
            .into_iter()
            .filter(|row| keep.contains(&row.id))
            .collect();
        // 无图片的文档不读视觉配置、不做解读编排（纯文本 / 全部跳过不产生噪音）
        let plans = if rows.is_empty() {
            kb::VisionPlans::default()
        } else {
            kb::resolve_vision_plans(&conn).map_err(|e| e.to_string())?
        };
        (rows, plans)
    };
    // 步骤 detail：抽取图片 · N 张（标注型跳过保留首因；静默跳过按原因归类，
    // 避免把远程图片未下载 / 文件缺失 / 背景图一并误标为「小图」）
    let annotated: Vec<&kb::SkippedImageEntry> =
        outcome.skipped.iter().filter(|skip| skip.annotate).collect();
    let mut silent_counts: BTreeMap<&str, usize> = BTreeMap::new();
    for skip in outcome.skipped.iter().filter(|skip| !skip.annotate) {
        *silent_counts.entry(skip.reason.as_str()).or_default() += 1;
    }
    let mut notes: Vec<String> = Vec::new();
    if let Some(first) = annotated.first() {
        notes.push(format!("跳过 {}：{}", annotated.len(), first.reason));
    }
    if !silent_counts.is_empty() {
        let total: usize = silent_counts.values().sum();
        let breakdown: Vec<String> = silent_counts
            .iter()
            .map(|(reason, count)| format!("{reason} {count} 张"))
            .collect();
        notes.push(format!("未抽取 {total}：{}", breakdown.join("、")));
    }
    let mut detail = format!("抽取图片 · {extracted_count} 张");
    if !notes.is_empty() {
        detail.push_str(&format!("（{}）", notes.join("；")));
    }
    send("running", Some(detail));
    let interpretation = if rows.is_empty() {
        kb::ImageInterpretationOutcome::default()
    } else {
        let skip_reason = plans.skip_reason();
        if let Some(reason) = &skip_reason {
            send(
                "running",
                Some(format!("图片解读 · 未执行（{reason}）；图片已落盘，可在解析结果预览")),
            );
        } else if !plans.issues.is_empty() {
            send(
                "running",
                Some(format!("图片解读提示：{}", plans.issues.join("；"))),
            );
        }
        // 解读编排：网络 / 文件读取在锁外；无模型时仍调用以继承缓存、展示旧失败
        let mut progress = |detail: String| send("running", Some(detail));
        let outcome =
            kb::interpret_doc_images(&state.client, job, &plans, &rows, &mut progress).await;
        if !outcome.updates.is_empty() {
            let write_error = {
                let conn = state.db.lock();
                kb::persist_doc_image_interpretations(&conn, &job.doc_id, &outcome.updates).err()
            };
            if let Some(error) = write_error {
                send("running", Some(format!("图片解读结果写入失败：{error}")));
            }
        }
        if skip_reason.is_none()
            && outcome.interpreted + outcome.failed + outcome.cached > 0
        {
            let mut summary = format!(
                "图片解读 · 成功 {} 张，失败 {} 张，继承缓存 {} 张",
                outcome.interpreted, outcome.failed, outcome.cached
            );
            if outcome.budget_skipped > 0 {
                summary.push_str(&format!(
                    "（预算耗尽 {} 张未写入正文）",
                    outcome.budget_skipped
                ));
            }
            send("running", Some(summary));
        }
        outcome
    };
    let values = kb::build_image_token_values(
        &job.doc_id,
        &outcome,
        &rows,
        &interpretation.annotations,
    );
    let final_text = match format {
        Some(kb::MediaFormat::Md) | Some(kb::MediaFormat::Html) => {
            let converted =
                ingest::image_token::convert_md_image_spans(&text, &|src| values.contains_key(src));
            ingest::image_token::replace_image_tokens(&converted, &|key| values.get(key).cloned())
        }
        _ => ingest::image_token::replace_image_tokens(&text, &|key| values.get(key).cloned()),
    };
    Ok(final_text)
}

/// 扫描 PDF / 独立图片：页图 / 原图落盘 + 占位符（图片处理阶段 1）。
/// 转写已完成（不因落盘失败阻断）；占位符页末 / 正文开头。
async fn persist_visual_images(
    state: &AppState,
    job: &kb::DocJob,
    transcription: kb::VisualTranscription,
    sink: &StepSink<'_>,
) -> Result<String, String> {
    let send = |status: &str, detail: Option<String>| {
        sink.send(kb::STEP_EXTRACT, status, detail);
    };
    // 落盘上限沿用图片配置（转写本身已按 30 页 / 8MB 上限收口）
    let max_per_doc = {
        let conn = state.db.lock();
        kb::DocImageConfig::load(&conn)
            .map(|config| config.image_max_per_doc.max(1) as usize)
            .unwrap_or(40)
    };
    let kb::VisualTranscription { text, mut pages } = transcription;
    pages.truncate(max_per_doc);
    let blocking_job = job.clone();
    let stored = match tokio::task::spawn_blocking(move || {
        kb::persist_visual_images(&blocking_job, &pages)
    })
    .await
    {
        Ok(stored) => stored,
        Err(error) => {
            send("running", Some(format!("页图落盘失败：{error}")));
            return Ok(text);
        }
    };
    let stored_count = stored.len();
    let rows: Vec<kb::ImageRow> = stored.iter().map(|(row, _)| row.clone()).collect();
    // 短锁：写行 + 写逐图解读 + stale 清理 + 合成占位符块
    let (blocks_per_page, write_error) = {
        let conn = state.db.lock();
        kb::persist_doc_images(&conn, &job.doc_id, &rows).map_err(|e| e.to_string())?;
        let updates: Vec<(String, kb::ImageInterpretation)> = stored
            .iter()
            .map(|(row, reading)| {
                (row.image_id.clone(), reading.clone().into_interpretation())
            })
            .collect();
        let write_error = kb::persist_doc_image_interpretations(&conn, &job.doc_id, &updates)
            .err()
            .map(|error| error.to_string());
        let keep: HashSet<String> = rows.iter().map(|row| row.image_id.clone()).collect();
        kb::cleanup_stale_doc_images(&conn, &job.doc_id, &keep).map_err(|e| e.to_string())?;
        let mut blocks_per_page: Vec<(Option<usize>, Vec<String>)> = Vec::new();
        for row in &rows {
            let alt = ingest::kb_image::kb_image_alt(row.seq, row.page_no, "");
            if let Some(block) =
                ingest::image_token::build_image_block(&job.doc_id, &row.image_id, &alt)
            {
                match blocks_per_page.iter_mut().find(|(page, _)| *page == row.page_no) {
                    Some((_, blocks)) => blocks.push(block),
                    None => blocks_per_page.push((row.page_no, vec![block])),
                }
            }
        }
        (blocks_per_page, write_error)
    };
    if let Some(error) = write_error {
        send("running", Some(format!("页图解读写入失败：{error}")));
    }
    if stored_count > 0 {
        send("running", Some(format!("页图落盘 · {stored_count} 张")));
    }
    Ok(kb::insert_visual_placeholders(&text, &blocks_per_page))
}

/// 单文档步骤管线：从 `from_step` 起依次执行后续全部步骤，每步状态经 Channel 推送，
/// 并整轮落库为处理运行记录（doc_process_runs，供 kb_process_history 查询）。
/// 步骤：prepare → extract → chunk → index → embed → finish。
/// - 前置步骤（from_step 之前）的事件不重发（前端保留原有完成态）；
/// - 任一步失败：当前步骤 failed、后续步骤 skipped、finish failed 且文档置 failed；
/// - 重新处理时 `job.store_copy=false`（直接用已有副本，不重复复制）；
/// - 返回文档节点 JSON。
async fn run_doc_steps(
    state: &AppState,
    job: &kb::DocJob,
    from_step: &str,
    kind: &str,
    prepare_node: Option<Value>,
    on_event: &tauri::ipc::Channel<kb::ProcessStepEvent>,
) -> AppResult<Value> {
    let sink = StepSink {
        doc_id: job.doc_id.clone(),
        channel: on_event,
        recorder: kb::RunRecorder::start(&state.db, &job.doc_id, kind, from_step),
        last_extract_detail: parking_lot::Mutex::new(None),
    };
    let result = run_doc_steps_inner(state, job, from_step, prepare_node, &sink).await;
    if let Err(error) = &result {
        // 错误传播路径（DB 读写失败等）：运行记录收口为失败（finish 已收口时幂等跳过）
        sink.recorder.fail_open(&error.to_string());
    }
    result
}

async fn run_doc_steps_inner(
    state: &AppState,
    job: &kb::DocJob,
    from_step: &str,
    prepare_node: Option<Value>,
    sink: &StepSink<'_>,
) -> AppResult<Value> {
    let start = kb::step_index(from_step);
    if start < 0 || start as usize >= kb::PROCESS_STEPS.len() {
        return Err(AppError::msg(format!("未知的处理步骤：{from_step}")));
    }
    let doc_id = job.doc_id.clone();
    let send = |step: &str, status: &str, detail: Option<String>| {
        sink.send(step, status, detail);
    };
    let at = |step: &str| kb::step_index(step) >= start;

    // —— 1) prepare：文档节点已存在 / 已置 processing（依赖在命令入口完成）——
    if at(kb::STEP_PREPARE) {
        let mut event = kb::step_event(
            &doc_id,
            kb::STEP_PREPARE,
            "done",
            Some("已创建 / 定位文档记录，绑定切片策略".to_string()),
        );
        event.doc_node = prepare_node;
        event.doc_status = Some("processing".to_string());
        sink.send_event(event);
    }

    // —— 2) extract：提取文本并持久化（从 chunk/index 起步时复用已存文本）——
    let mut text: Option<String> = None;
    if at(kb::STEP_EXTRACT) {
        send(kb::STEP_EXTRACT, "running", None);
        match extract_with_visual(state, job, sink).await {
            Ok(extracted) => {
                text = Some(extracted);
                // 收口 detail 并入图片抽取 / 解读结果（历史处理记录可回看）
                let detail = sink
                    .extract_detail()
                    .map(|detail| format!("正文提取完成 · {detail}"))
                    .unwrap_or_else(|| "正文提取完成".to_string());
                send(kb::STEP_EXTRACT, "done", Some(detail));
            }
            Err(message) => {
                send(kb::STEP_EXTRACT, "failed", Some(message.clone()));
                return finish_failed(state, job, kb::STEP_EXTRACT, message, sink);
            }
        }
    }

    // —— 3) chunk：父子切片 ——
    let segments: Vec<crate::ingest::SegmentChunk>;
    if at(kb::STEP_CHUNK) {
        send(kb::STEP_CHUNK, "running", None);
        let source_text = match text {
            Some(t) => t,
            None => {
                let cached = {
                    let conn = state.db.lock();
                    kb::load_doc_text(&conn, &doc_id)?
                };
                match cached {
                    Some(t) => t,
                    None => {
                        // 文本缓存缺失（旧版本导入的文档）：回退重新提取（含视觉转写）
                        match extract_with_visual(state, job, sink).await {
                            Ok(t) => t,
                            Err(message) => {
                                send(kb::STEP_CHUNK, "failed", Some(message.clone()));
                                return finish_failed(state, job, kb::STEP_CHUNK, message, sink);
                            }
                        }
                    }
                }
            }
        };
        // 持久化提取文本（供下次从切片步骤重跑）
        {
            let conn = state.db.lock();
            kb::save_doc_text(&conn, &doc_id, &source_text)?;
        }
        match kb::chunk_doc_text(job, &source_text) {
            Ok(chunks) => {
                let chunk_total: usize = chunks.iter().map(|s| s.children.len()).sum();
                let seg_total = chunks.len();
                segments = chunks;
                send(
                    kb::STEP_CHUNK,
                    "done",
                    Some(format!("{seg_total} 个分段 · {chunk_total} 个分片")),
                );
            }
            Err(message) => {
                send(kb::STEP_CHUNK, "failed", Some(message.clone()));
                return finish_failed(state, job, kb::STEP_CHUNK, message, sink);
            }
        }
    } else {
        // 从 index / embed 起步：复用库中已落库的分段
        let conn = state.db.lock();
        segments = kb::load_doc_segments(&conn, &doc_id)?;
        if segments.is_empty() {
            drop(conn);
            let message = "文档没有可用切片，无法从后续步骤重跑；请从「解析 / 切片」步骤开始".to_string();
            if at(kb::STEP_INDEX) {
                send(kb::STEP_INDEX, "failed", Some(message.clone()));
            }
            return finish_failed(state, job, kb::STEP_INDEX, message, sink);
        }
    }

    // —— 4) index：落库分段 / 子切片 + 全文索引（替换旧数据）——
    if at(kb::STEP_INDEX) {
        send(kb::STEP_INDEX, "running", None);
        // 锁纪律（第二十轮死锁回归）：事件出口（send 内 RunRecorder::flush 与
        // finish_failed）都会再锁 db；三把全局锁均为不可重入的 parking_lot Mutex，
        // 持锁调事件 = 自死锁且攥住全部锁（全应用冻结）。
        // 唯一安全模式：锁作用域内只产出 Result，释放锁后再发事件。
        let index_result = {
            let conn = state.db.lock();
            let mut fts = state.fts.lock();
            let mut vectors = state.vectors.lock();
            kb::write_doc_segments(&conn, &mut fts, &mut vectors, &doc_id, &segments)
        };
        if let Err(error) = index_result {
            let message = error.to_string();
            send(kb::STEP_INDEX, "failed", Some(message.clone()));
            return finish_failed(state, job, kb::STEP_INDEX, message, sink);
        }
        send(kb::STEP_INDEX, "done", Some("分段与分片已落库，全文索引已更新".to_string()));
    }

    // —— 5) embed：无锁向量化（未绑定 embedding 模型则 skipped）——
    let embedded = if at(kb::STEP_EMBED) {
        if job.embedding.is_some() {
            send(kb::STEP_EMBED, "running", None);
            // 嵌入文本上下文（文档名 + hash 与当前输入一致的上下文卡）：短锁读出，向量化无锁。
            // 卡片缺失时 embed_doc 回退旧口径「标题 + 正文」，不增加失败面。
            let embed_context = {
                let conn = state.db.lock();
                kb::load_embed_context(&conn, &doc_id)?
            };
            let result = kb::embed_doc(&state.client, job, &segments, &embed_context).await;
            if result.is_some() {
                send(kb::STEP_EMBED, "done", Some("向量已写入索引".to_string()));
            } else {
                send(kb::STEP_EMBED, "failed", Some("向量化失败（全文检索仍可用）".to_string()));
            }
            result
        } else {
            send(
                kb::STEP_EMBED,
                "skipped",
                Some("切片策略未绑定 Embedding 模型，跳过向量化".to_string()),
            );
            None
        }
    } else {
        None
    };

    // —— 6) finish：向量落库 + 文档状态（ready / failed）——
    let chunk_total: usize = segments.iter().map(|s| s.children.len()).sum();
    let node = {
        let conn = state.db.lock();
        let mut vectors = state.vectors.lock();
        kb::finish_doc(&conn, &mut vectors, job, embedded.as_ref(), true, Some(chunk_total))?
    };
    let mut event = kb::finish_event(
        &doc_id,
        true,
        format!("文档处理完成，共 {chunk_total} 个切片"),
        "ready",
        Some(chunk_total),
    );
    event.status = "done".to_string();
    sink.send_event(event);
    Ok(node)
}

/// 失败收尾：当前步骤之后（含 finish）全部推 skipped / failed，文档置 failed，返回节点。
/// 锁纪律：内部会锁 db——调用方**不得持有任何全局锁**（parking_lot 不可重入，持锁再入即自死锁）。
fn finish_failed(
    state: &AppState,
    job: &kb::DocJob,
    failed_step: &str,
    message: String,
    sink: &StepSink<'_>,
) -> AppResult<Value> {
    let doc_id = job.doc_id.clone();
    for step in kb::steps_after(failed_step) {
        let status = if *step == kb::STEP_FINISH { "failed" } else { "skipped" };
        let detail = if *step == kb::STEP_FINISH { message.clone() } else { "前序步骤失败，未执行".to_string() };
        let mut event = kb::step_event(&doc_id, step, status, Some(detail));
        if *step == kb::STEP_FINISH {
            event.doc_status = Some("failed".to_string());
        }
        sink.send_event(event);
    }
    let conn = state.db.lock();
    kb::mark_doc_failed(&conn, &doc_id)?;
    crate::db::read_json::<Value>(
        &conn,
        "SELECT data FROM doc_nodes WHERE id = ?1",
        rusqlite::params![doc_id],
    )?
    .ok_or_else(|| AppError::msg("文档节点不存在"))
}

/// 文档处理并发互斥：同一文档同一时刻只允许一个处理任务；
/// 返回的守卫在任务结束时释放注册表条目（Drop 自动清理，异常路径也不泄漏）。
struct ProcessGuard {
    doc_id: String,
}

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        // 由调用方通过 AppState 之外的静态注册表持有（见 PROCESSING 定义）
        processing_set().lock().remove(&self.doc_id);
    }
}

/// 进行中的文档处理任务（doc_id 集合；parking_lot Mutex，短临界区）
fn processing_set() -> &'static parking_lot::Mutex<std::collections::HashSet<String>> {
    static SET: std::sync::OnceLock<parking_lot::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    SET.get_or_init(|| parking_lot::Mutex::new(std::collections::HashSet::new()))
}

/// 尝试登记处理中（已在处理返回 false）
fn try_begin_processing(doc_id: &str) -> Option<ProcessGuard> {
    let mut guard = processing_set().lock();
    if !guard.insert(doc_id.to_string()) {
        return None;
    }
    Some(ProcessGuard { doc_id: doc_id.to_string() })
}

/// 真实导入：选择本地文件（前端传入绝对路径）→ 解析 → 切片 → 索引 → 向量化。
/// 处理步骤经 Channel 逐帧推送（前端文档卡片步骤条实时展示）；文档节点在
/// 阶段一即插入（processing），卡片从导入开始就可见（不再等处理完成才出现）。
#[tauri::command]
pub async fn kb_import(
    state: State<'_, AppState>,
    paths: Vec<String>,
    parent_id: String,
    chunk_policy_id: String,
    on_event: tauri::ipc::Channel<kb::ProcessStepEvent>,
) -> AppResult<Vec<Value>> {
    // 阶段一：锁库准备（读策略、插入 processing 节点——卡片立即出现）
    let job = {
        let conn = state.db.lock();
        kb::import_prepare(&conn, &paths, &parent_id, &chunk_policy_id)?
    };
    let mut results: Vec<Value> = Vec::new();
    for index in 0..job.items.len() {
        let doc_job = kb::doc_job_for_import(&job, index);
        let _guard = match try_begin_processing(&doc_job.doc_id) {
            Some(guard) => guard,
            None => continue,
        };
        // 每篇文档独立跑步骤管线；失败不阻断其他文档
        let prepare_node = {
            let conn = state.db.lock();
            crate::db::read_json::<Value>(
                &conn,
                "SELECT data FROM doc_nodes WHERE id = ?1",
                rusqlite::params![doc_job.doc_id],
            )
            .ok()
            .flatten()
        };
        match run_doc_steps(state.inner(), &doc_job, kb::STEP_PREPARE, "import", prepare_node, &on_event).await {
            Ok(node) => results.push(node),
            Err(error) => {
                let mut event = kb::step_event(
                    &doc_job.doc_id,
                    kb::STEP_FINISH,
                    "failed",
                    Some(error.to_string()),
                );
                event.doc_status = Some("failed".to_string());
                let _ = on_event.send(event);
            }
        }
    }
    Ok(results)
}

/// 重新处理文档：从指定步骤起重新执行后续全部步骤（默认从「解析」开始）。
/// `from_step` 为空 / "prepare" / "extract" 走完整重处理；"chunk" 复用已提取文本；
/// "index" / "embed" 复用库中分段。同一文档处理中时拒绝（返回明确错误）。
#[tauri::command]
pub async fn kb_reprocess(
    state: State<'_, AppState>,
    doc_id: String,
    from_step: Option<String>,
    on_event: tauri::ipc::Channel<kb::ProcessStepEvent>,
) -> AppResult<Value> {
    let from = from_step
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(kb::STEP_EXTRACT)
        .to_string();
    if kb::step_index(&from) < 0 {
        return Err(AppError::msg(format!("未知的处理步骤：{from}")));
    }
    // 并发互斥：同一文档正在处理时禁止重跑（前端在卡片上禁用节点点击）
    let _guard = try_begin_processing(&doc_id)
        .ok_or_else(|| AppError::msg("该文档正在处理中，请等待当前任务完成后再重新执行"))?;
    // 阶段一：锁库准备（重建任务并把节点置 processing）
    let job = {
        let conn = state.db.lock();
        kb::reprocess_prepare(&conn, &doc_id)?
    };
    run_doc_steps(state.inner(), &job, &from, "reprocess", None, &on_event).await
}

/// 文档处理运行历史（时间倒序，每文档保留最近 20 轮）：「处理进度」弹窗打开时查询。
/// 进行中一轮的实时视图由 Channel 事件驱动前端内存态，不依赖本查询。
#[tauri::command]
pub fn kb_process_history(
    state: State<'_, AppState>,
    doc_id: String,
) -> AppResult<Vec<kb::ProcessRun>> {
    let conn = state.db.lock();
    kb::load_process_runs(&conn, &doc_id)
}

/// 上下文卡生成进度（运维观测）：配置回显 + 分段生成状态计数。
/// shadow 模式评估成本 / 失败率、灰度回填进度都用它。
#[tauri::command]
pub fn kb_context_stats(state: State<'_, AppState>) -> AppResult<Value> {
    let conn = state.db.lock();
    crate::context::context_stats(&conn)
}

/// 上下文卡配置（设置页「索引增强」的唯一写入口）：校验 mode、clamp 数值、
/// 归一 enabled；按文档比较写前写后的索引口径，只置脏受影响的文档。
/// 配置变化后唤醒补偿任务，不必等 30s 轮询
#[tauri::command]
pub fn kb_context_configure(
    state: State<'_, AppState>,
    config: crate::context::ContextualConfig,
) -> AppResult<Value> {
    let conn = state.db.lock();
    let stats = crate::context::save_config(&conn, config)?;
    drop(conn);
    crate::context::wake_worker();
    Ok(stats)
}

/// 模式预演（切 on 前的确认弹窗）：预计重嵌入子切片数 / 需重写 FTS 的分段数 /
/// 置脏分段数，不改配置、不写索引
#[tauri::command]
pub fn kb_context_preview(state: State<'_, AppState>, mode: String) -> AppResult<Value> {
    let conn = state.db.lock();
    crate::context::preview_mode(&conn, &mode)
}

/// 重试失败的分段（清零失败计数重新入队），返回最新统计并唤醒补偿任务
#[tauri::command]
pub fn kb_context_retry_failed(state: State<'_, AppState>) -> AppResult<Value> {
    let conn = state.db.lock();
    crate::context::retry_failed(&conn)?;
    let stats = crate::context::context_stats(&conn)?;
    drop(conn);
    crate::context::wake_worker();
    Ok(stats)
}

/// 立即补齐：全部置脏并唤醒补偿任务，返回最新统计
#[tauri::command]
pub fn kb_context_reconcile_now(state: State<'_, AppState>) -> AppResult<Value> {
    let conn = state.db.lock();
    crate::context::mark_dirty(&conn, None)?;
    let stats = crate::context::context_stats(&conn)?;
    drop(conn);
    crate::context::wake_worker();
    Ok(stats)
}

/// 检索增强全局开关（设置页「检索调试」的实验性选项）：回显当前配置
#[tauri::command]
pub fn kb_retrieval_state(state: State<'_, AppState>) -> AppResult<kb::RetrievalConfig> {
    let conn = state.db.lock();
    Ok(kb::RetrievalConfig::load(&conn))
}

/// 保存检索增强全局开关。文件夹路径口径变化会立即重建全文索引
/// （索引是派生数据，重建保证开关切换后立即可检索）
#[tauri::command]
pub fn kb_retrieval_configure(
    state: State<'_, AppState>,
    config: kb::RetrievalConfig,
) -> AppResult<kb::RetrievalConfig> {
    let conn = state.db.lock();
    let mut fts = state.fts.lock();
    kb::save_retrieval_config(&conn, &mut fts, config)
}

/// 切片列表（按文档）：分段（父级，注入单元）+ 子切片（检索单元，带 segmentId 归属）
#[tauri::command]
pub fn kb_chunks(state: State<'_, AppState>, doc_id: String) -> AppResult<Value> {
    let conn = state.db.lock();
    let segments = {
        let mut stmt = conn.prepare(
            "SELECT id, doc_id, seq, title, content, tokens, enabled
             FROM doc_segments WHERE doc_id = ?1 ORDER BY seq",
        )?;
        let rows = stmt.query_map([&doc_id], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "docId": row.get::<_, String>(1)?,
                "seq": row.get::<_, i64>(2)?,
                "title": row.get::<_, String>(3)?,
                "content": row.get::<_, String>(4)?,
                "tokens": row.get::<_, i64>(5)?,
                "enabled": row.get::<_, i64>(6)? != 0,
            }))
        })?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row?);
        }
        items
    };
    let chunks = {
        let mut stmt = conn.prepare(
            "SELECT id, doc_id, seq, title, content, tokens, enabled, segment_id
             FROM doc_chunks WHERE doc_id = ?1 ORDER BY seq",
        )?;
        let rows = stmt.query_map([&doc_id], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "docId": row.get::<_, String>(1)?,
                "seq": row.get::<_, i64>(2)?,
                "title": row.get::<_, String>(3)?,
                "content": row.get::<_, String>(4)?,
                "tokens": row.get::<_, i64>(5)?,
                "enabled": row.get::<_, i64>(6)? != 0,
                "segmentId": row.get::<_, Option<String>>(7)?,
            }))
        })?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row?);
        }
        items
    };
    Ok(json!({ "segments": segments, "chunks": chunks }))
}

/* ============ 文件选择 ============ */

/// 原生文件选择（多选；文档类型过滤）
#[tauri::command]
pub async fn pick_files(app: tauri::AppHandle) -> AppResult<Option<Vec<String>>> {
    tokio::task::spawn_blocking(move || {
        let dialog = app
            .dialog()
            .file()
            .add_filter("文档", &["pdf", "md", "markdown", "txt", "html", "htm", "docx", "xlsx", "xls", "ods", "pptx"])
            .add_filter("图片（视觉转写）", &["png", "jpg", "jpeg", "gif", "webp", "bmp"]);
        let picked = dialog.blocking_pick_files();
        Ok(picked.map(|files| files.into_iter().map(|f| f.to_string()).collect()))
    })
    .await
    .map_err(|error| AppError::msg(format!("文件选择失败：{error}")))?
}

/// 原生文件夹选择（单选；项目源文件夹）
#[tauri::command]
pub async fn pick_directory(app: tauri::AppHandle) -> AppResult<Option<String>> {
    tokio::task::spawn_blocking(move || {
        let picked = app.dialog().file().blocking_pick_folder();
        Ok(picked.map(|path| path.to_string()))
    })
    .await
    .map_err(|error| AppError::msg(format!("文件夹选择失败：{error}")))?
}

/* ============ 会话附件（A-05） ============ */

/// 附件选择（多选；文本与代码 / Office 文档 / 图片 / 所有文件）——返回绝对路径，
/// 由前端随后调 attach_import 材料化（拖拽路径同入口）。
/// `vision=false`（当前会话模型不支持图片输入）时不提供图片过滤器，
/// 与前端「文本模型只能添加 Office / 纯文本附件」的拦截同一口径。
#[tauri::command]
pub async fn pick_attachments(
    app: tauri::AppHandle,
    vision: Option<bool>,
) -> AppResult<Option<Vec<String>>> {
    let vision = vision.unwrap_or(true);
    tokio::task::spawn_blocking(move || {
        let dialog = app
            .dialog()
            .file()
            .add_filter(
                "文本与代码",
                &[
                    "txt", "md", "markdown", "json", "yaml", "yml", "toml", "csv", "tsv", "log",
                    "xml", "html", "htm", "css", "js", "jsx", "ts", "tsx", "mjs", "cjs", "py",
                    "rs", "go", "java", "kt", "c", "h", "cpp", "hpp", "sh", "bat", "ps1", "sql",
                    "rb", "php", "swift", "lua", "vue", "svelte",
                ],
            )
            .add_filter("Office 文档", &["docx", "xlsx", "pptx"]);
        let dialog = if vision {
            dialog.add_filter("图片（视觉转写）", &["png", "jpg", "jpeg", "gif", "webp", "bmp"])
        } else {
            dialog
        };
        let picked = dialog
            .add_filter("所有文件", &["*"])
            .blocking_pick_files();
        Ok(picked.map(|files| files.into_iter().map(|f| f.to_string()).collect()))
    })
    .await
    .map_err(|error| AppError::msg(format!("附件选择失败：{error}")))?
}

/// 附件材料化（复制到 data/attachments/<id>/<name>；逐条失败不整体失败）
#[tauri::command]
pub fn attach_import(paths: Vec<String>) -> AppResult<crate::attach::AttachmentImportResult> {
    Ok(crate::attach::import(&paths))
}

/// 附件预览（附件库内按 id 定位，复用 doc 解析核心；解析放 blocking 线程）
#[tauri::command]
pub async fn attachment_preview(id: String) -> AppResult<PreviewPayload> {
    tokio::task::spawn_blocking(move || crate::attach::preview(&id))
        .await
        .map_err(|error| AppError::msg(format!("附件预览任务失败：{error}")))?
}

/// 附件清理（会话 / 轮次删除时调用；仍被消息引用的 id 后端跳过）
#[tauri::command]
pub fn attach_delete(state: tauri::State<crate::AppState>, ids: Vec<String>) -> AppResult<()> {
    crate::attach::delete(&state.db.lock(), &ids)
}

/* ============ 技能包（zip）导入 ============ */

/// 解析出的 zip 技能包内容（SKILL.md 原文 + frontmatter 提取的名称 / 描述）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSkillZip {
    pub name: String,
    pub description: String,
    /// SKILL.md 正文（含 frontmatter 原文；与本地 .md 上传同构，会话据此装载）
    pub content: String,
    /// 技能包原始文件名
    pub file_name: String,
    /// 全量解包落盘的文件数（含 SKILL.md；A-28，toast 展示）
    pub extracted_files: usize,
}

/// 技能包解包上限（防恶意 / 超大 zip 打爆磁盘）
const SKILL_EXTRACT_MAX_FILES: usize = 300;
const SKILL_EXTRACT_MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
const SKILL_EXTRACT_MAX_TOTAL_BYTES: u64 = 10 * 1024 * 1024;

/// 原生选择 zip 技能包，解出 SKILL.md 并**全量解包**到 `data/skills/<id>/`（A-28）。
/// 与「上传 SKILL.md」对齐：解出正文 + frontmatter（name / description）；
/// 附件落盘后 load_skill 可返回技能目录，技能自带的 scripts / references 可直接
/// 用 run_command 执行 / read_file 读取（对标 ZCode 技能 base directory）。
#[tauri::command]
pub async fn pick_skill_zip(
    app: tauri::AppHandle,
    id: String,
) -> AppResult<Option<ParsedSkillZip>> {
    let picked = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("技能包", &["zip"])
            .blocking_pick_file()
    })
    .await
    .map_err(|error| AppError::msg(format!("选择技能包失败：{error}")))?;
    let Some(path) = picked else { return Ok(None) };
    let path_str = path.to_string();
    let dest = crate::paths::skills_dir()
        .map_err(|error| AppError::msg(format!("无法创建技能目录：{error}")))?
        .join(crate::paths::sanitize_skill_id(&id));
    let parsed = tokio::task::spawn_blocking(move || read_skill_zip(&path_str, &dest))
        .await
        .map_err(|error| AppError::msg(format!("读取技能包失败：{error}")))??;
    Ok(Some(parsed))
}

/// 删除技能包目录（A-28；不存在视为成功）。前端删除技能时调用，防止孤儿附件
/// 常驻 `data/skills/`。
#[tauri::command]
pub fn skill_delete(id: String) -> AppResult<()> {
    let dir = crate::paths::skills_dir()
        .map_err(|error| AppError::msg(format!("无法定位技能目录：{error}")))?
        .join(crate::paths::sanitize_skill_id(&id));
    match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(AppError::msg(format!("技能目录清理失败：{error}"))),
    }
}

/// 打开 zip、定位 SKILL.md、读取正文并解析 frontmatter，随后全量解包到 `dest`。
/// 任何解包失败都会清理半成品目录，避免留下残缺技能目录。
fn read_skill_zip(path: &str, dest: &std::path::Path) -> AppResult<ParsedSkillZip> {
    use std::io::Read;

    let file = std::fs::File::open(path)
        .map_err(|error| AppError::msg(format!("无法打开技能包：{error}")))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| AppError::msg(format!("技能包不是合法的 zip：{error}")))?;

    // 定位 SKILL.md：按 basename 匹配（大小写不敏感），取层级最浅者；
    // 跳过 macOS 资源分叉（__MACOSX）与隐藏目录 / 文件
    let mut chosen: Option<(usize, String)> = None;
    for index in 0..archive.len() {
        let entry = match archive.by_index(index) {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        if entry.is_dir() {
            continue;
        }
        // zip2：条目名可能非法编码，解码失败按损坏条目跳过
        let Ok(raw_name) = entry.name() else {
            continue;
        };
        let name = raw_name.into_owned();
        let clean = name.replace('\\', "/");
        if clean.starts_with("__MACOSX") || clean.split('/').any(|seg| seg.starts_with('.')) {
            continue;
        }
        let base = clean.rsplit('/').next().unwrap_or("");
        if !base.eq_ignore_ascii_case("SKILL.md") {
            continue;
        }
        let depth = clean.matches('/').count();
        if chosen.as_ref().map(|(d, _)| depth < *d).unwrap_or(true) {
            chosen = Some((depth, name));
        }
    }
    let Some((_, skill_entry)) = chosen else {
        return Err(AppError::msg("技能包内未找到 SKILL.md"));
    };

    let content = {
        let mut content = String::new();
        let mut entry = archive
            .by_name(&skill_entry)
            .map_err(|error| AppError::msg(format!("读取 SKILL.md 失败：{error}")))?;
        entry
            .read_to_string(&mut content)
            .map_err(|error| AppError::msg(format!("SKILL.md 非有效 UTF-8 文本：{error}")))?;
        content
    };

    // 全量解包（A-28）：先清后写，失败清理半成品目录
    if dest.exists() {
        std::fs::remove_dir_all(dest)
            .map_err(|error| AppError::msg(format!("清理旧技能目录失败：{error}")))?;
    }
    std::fs::create_dir_all(dest)
        .map_err(|error| AppError::msg(format!("创建技能目录失败：{error}")))?;
    let extracted_files = match extract_skill_zip(&mut archive, dest) {
        Ok(count) => count,
        Err(error) => {
            let _ = std::fs::remove_dir_all(dest);
            return Err(error);
        }
    };

    let stem = std::path::Path::new(path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("技能包")
        .to_string();
    let file_name = std::path::Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("skill.zip")
        .to_string();
    let (name, description) = parse_skill_frontmatter(&content, &stem);
    Ok(ParsedSkillZip {
        name,
        description,
        content,
        file_name,
        extracted_files,
    })
}

/// 全量解包到 `dest`（含 SKILL.md）。安全口径：
/// 跳过目录项与 `__MACOSX`；条目路径必须是相对路径且不含 `.` / `..` / 空段
/// （防 zip-slip 与盘符路径）；单文件 ≤4MiB、合计 ≤10MiB、文件数 ≤300。
/// 返回解出文件数。
fn extract_skill_zip(
    archive: &mut zip::ZipArchive<std::fs::File>,
    dest: &std::path::Path,
) -> AppResult<usize> {
    use std::io::Read;

    let mut extracted = 0usize;
    let mut total_bytes: u64 = 0;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| AppError::msg(format!("读取技能包条目失败：{error}")))?;
        if entry.is_dir() {
            continue;
        }
        let Ok(raw_name) = entry.name() else {
            return Err(AppError::msg("技能包内存在文件名编码非法的条目"));
        };
        let clean = raw_name.replace('\\', "/");
        if clean.starts_with("__MACOSX") {
            continue;
        }
        let path_safe = !clean.is_empty()
            && !clean.starts_with('/')
            && !clean.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..")
            // 盘符路径（C:/…）在 zip 内同样视为绝对路径
            && !(clean.len() >= 2
                && clean.as_bytes()[1] == b':'
                && clean.as_bytes()[0].is_ascii_alphabetic());
        if !path_safe {
            return Err(AppError::msg(format!(
                "技能包内含非法路径条目（拒绝解包）：{clean}"
            )));
        }
        if entry.size() > SKILL_EXTRACT_MAX_FILE_BYTES {
            return Err(AppError::msg(format!(
                "技能包内文件过大（上限 {}MB）：{clean}",
                SKILL_EXTRACT_MAX_FILE_BYTES / 1024 / 1024
            )));
        }
        let mut buffer: Vec<u8> = Vec::with_capacity(entry.size() as usize);
        // take 防条目实际大小撒谎
        entry
            .by_ref()
            .take(SKILL_EXTRACT_MAX_FILE_BYTES + 1)
            .read_to_end(&mut buffer)
            .map_err(|error| AppError::msg(format!("读取技能包条目失败（{clean}）：{error}")))?;
        if buffer.len() as u64 > SKILL_EXTRACT_MAX_FILE_BYTES {
            return Err(AppError::msg(format!(
                "技能包内文件过大（上限 {}MB）：{clean}",
                SKILL_EXTRACT_MAX_FILE_BYTES / 1024 / 1024
            )));
        }
        total_bytes += buffer.len() as u64;
        if total_bytes > SKILL_EXTRACT_MAX_TOTAL_BYTES {
            return Err(AppError::msg(format!(
                "技能包解包总量超过 {}MB 上限",
                SKILL_EXTRACT_MAX_TOTAL_BYTES / 1024 / 1024
            )));
        }
        extracted += 1;
        if extracted > SKILL_EXTRACT_MAX_FILES {
            return Err(AppError::msg(format!(
                "技能包文件数超过 {SKILL_EXTRACT_MAX_FILES} 个上限"
            )));
        }
        let target = dest.join(&clean);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                AppError::msg(format!("创建技能子目录失败（{clean}）：{error}"))
            })?;
        }
        std::fs::write(&target, &buffer)
            .map_err(|error| AppError::msg(format!("写入技能文件失败（{clean}）：{error}")))?;
    }
    Ok(extracted)
}

/// 解析 SKILL.md 顶部 frontmatter 的 name / description（缺失回落到包名 / 空串）。
/// 与前端 SKILL.md 上传路径的解析口径保持一致（首个 `---` 块）。
fn parse_skill_frontmatter(text: &str, fallback_name: &str) -> (String, String) {
    let unquote = |raw: &str| -> String {
        let trimmed = raw.trim();
        let quote = |c: char| trimmed.len() >= 2 && trimmed.starts_with(c) && trimmed.ends_with(c);
        if quote('"') || quote('\'') {
            trimmed[1..trimmed.len() - 1].to_string()
        } else {
            trimmed.to_string()
        }
    };
    let segments: Vec<&str> = text.split("---").collect();
    if segments.len() >= 3 {
        let frontmatter = segments[1];
        let name_line = frontmatter.lines().find(|line| line.starts_with("name:"));
        let desc_line = frontmatter.lines().find(|line| line.starts_with("description:"));
        if name_line.is_some() || desc_line.is_some() {
            let name = name_line
                .and_then(|line| line.strip_prefix("name:"))
                .map(&unquote)
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| fallback_name.to_string());
            let description = desc_line
                .and_then(|line| line.strip_prefix("description:"))
                .map(&unquote)
                .unwrap_or_default();
            return (name, description);
        }
    }
    (fallback_name.to_string(), String::new())
}

/* ============ 供应商网络 ============ */

/// 拉取供应商远端模型列表（GET /models，Rust 侧直连根治 CORS）
#[tauri::command]
pub async fn provider_list_models(
    state: State<'_, AppState>,
    provider: Value,
) -> AppResult<Vec<net::RemoteModel>> {
    net::fetch_remote_models(&state.client, &provider).await
}

/// 模型连通性测试（返回结果而非抛错）
#[tauri::command]
pub async fn provider_test_connection(
    state: State<'_, AppState>,
    provider: Value,
    model: Value,
) -> AppResult<net::ConnectionTestResult> {
    Ok(net::test_connection(&state.client, &provider, &model).await)
}

/// 诊断：缓存目录布局（设置 → 关于用）
#[tauri::command]
pub fn app_cache_dir() -> AppResult<String> {
    Ok(crate::paths::cache_root().to_string_lossy().to_string())
}

/* ============ 存储路径：读取与迁移 ============ */

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInfo {
    /// 当前存储根目录（其下有 data/ 与 cache/ 两个子目录）
    pub root: String,
    /// 默认存储根（应用程序运行目录），用于展示「恢复默认」参照
    pub default_root: String,
    /// 当前是否为自定义路径（≠ 运行目录）
    pub is_custom: bool,
}

/// 读取当前存储路径信息（设置 → 常规）
#[tauri::command]
pub fn storage_info() -> AppResult<StorageInfo> {
    let root = crate::paths::storage_root();
    let default_root = crate::paths::exe_dir().unwrap_or_else(|_| root.clone());
    let is_custom = !crate::paths::same_dir(&root, &default_root);
    Ok(StorageInfo {
        root: root.to_string_lossy().to_string(),
        default_root: default_root.to_string_lossy().to_string(),
        is_custom,
    })
}

/// 迁移存储根到新目录：复制稳定数据 data/ → 写锚点 + 迁移标记 → 重启应用。
/// cache/ 不复制——新位置由下次启动按库自动重建（全文索引强制重建、向量索引自愈）。
/// 因 Windows 上 SQLite / WebView2 持有文件句柄，迁移后必须重启才能把全部句柄切到新位置，
/// 故本命令在复制完成后直接 app.restart()，不返回成功（调用方按「即将重启」呈现）。
#[tauri::command]
pub async fn storage_migrate(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    new_root: String,
) -> AppResult<()> {
    let new_path = std::path::PathBuf::from(new_root.trim());
    if new_path.as_os_str().is_empty() || !new_path.is_absolute() {
        return Err(AppError::msg("请选择一个有效的绝对路径"));
    }
    let old_root = crate::paths::storage_root();
    if crate::paths::same_dir(&old_root, &new_path) {
        return Err(AppError::msg("新路径与当前存储路径相同，无需迁移"));
    }
    // 目标不得与当前根互为父子，避免复制自身进子目录造成递归 / 自我包含
    if new_path.starts_with(&old_root) || old_root.starts_with(&new_path) {
        return Err(AppError::msg("新路径不能与当前存储路径相互嵌套，请选择独立目录"));
    }
    // 目标已有稳定数据则拒绝，避免覆盖丢数据
    if new_path.join("data").join("sanctum.db").exists() {
        return Err(AppError::msg("目标位置已存在数据，请选择一个空文件夹"));
    }

    // 先把 WAL 落盘进主库文件，复制出的 sanctum.db 即为自洽完整快照
    {
        let conn = state.db.lock();
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
    }

    // 复制 data/（sanctum.db + docs/ + attachments/ + skills/ + backups/）到新位置；
    // cache/ 有意不复制
    let old_for_copy = old_root.clone();
    let new_for_copy = new_path.clone();
    tokio::task::spawn_blocking(move || -> AppResult<()> {
        let new_data = new_for_copy.join("data");
        std::fs::create_dir_all(&new_data)?;
        std::fs::create_dir_all(new_for_copy.join("cache"))?;

        let old_db = old_for_copy.join("data").join("sanctum.db");
        if old_db.exists() {
            std::fs::copy(&old_db, new_data.join("sanctum.db"))?;
        }
        let old_docs = old_for_copy.join("data").join("docs");
        if old_docs.exists() {
            crate::paths::copy_dir_all(&old_docs, &new_data.join("docs"))?;
        }
        // 会话附件库（A-05）：与会话回显 / 预览绑定，属稳定数据
        let old_attachments = old_for_copy.join("data").join("attachments");
        if old_attachments.exists() {
            crate::paths::copy_dir_all(&old_attachments, &new_data.join("attachments"))?;
        }
        // 技能包附件（A-28）：scripts / references 与技能目录同址，属稳定数据
        let old_skills = old_for_copy.join("data").join("skills");
        if old_skills.exists() {
            crate::paths::copy_dir_all(&old_skills, &new_data.join("skills"))?;
        }
        // 数据守护快照（A-25）：迁移后备份入口仍需可回溯，随 data 一起搬走
        let old_backups = old_for_copy.join("data").join("backups");
        if old_backups.exists() {
            crate::paths::copy_dir_all(&old_backups, &new_data.join("backups"))?;
        }
        Ok(())
    })
    .await
    .map_err(|error| AppError::msg(format!("数据迁移失败：{error}")))??;

    // 固定新根 + 落迁移标记（记录旧根，供下次启动重建缓存并清理旧位置）
    crate::paths::write_storage_anchor(&new_path)?;
    crate::paths::write_just_migrated(&old_root)?;

    // 切换到新位置的唯一可靠方式是重启（重新以新路径打开全部句柄）。
    // B-23：主动重启前落干净标记，避免下次启动误报「异常退出」
    crate::crash::mark_clean_exit();
    app.restart()
}

/* ============ 项目工作区：文件清单与内容预览 ============ */

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsEntry {
    /// 相对工作区根的路径（多根时冠以「根目录名/」前缀区分归属）
    pub path: String,
    /// "file" | "folder"
    pub kind: String,
}

/// 扫描跳过目录：依赖 / 构建 / 缓存产物不属于工作区源码
pub(crate) const FS_SKIP_DIRS: [&str; 12] = [
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "cache",
    "__pycache__",
    ".venv",
    "venv",
    "vendor",
    ".next",
    ".turbo",
];

/// 工作区文件清单：递归扫描项目关联根目录（深度 ≤ 8、总量 ≤ 600，
/// 跳过隐藏项与依赖/构建目录）。不存在的根目录静默跳过（项目可能被移动）。
#[tauri::command]
pub fn fs_list_files(roots: Vec<String>, limit: Option<usize>) -> AppResult<Vec<FsEntry>> {
    Ok(fs_entries(&roots, limit))
}

/// 文件扫描的可复用实现（agent 工作流的探索 / 实施 / 验证阶段取材用）
pub(crate) fn fs_entries(roots: &[String], limit: Option<usize>) -> Vec<FsEntry> {
    let max_entries = limit.unwrap_or(600).clamp(1, 2000);
    let multi_root = roots.len() > 1;
    let mut entries: Vec<FsEntry> = Vec::new();
    for root in roots {
        let root_path = std::path::Path::new(root);
        if !root_path.is_dir() {
            continue;
        }
        let prefix = if multi_root {
            root_path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default()
        } else {
            String::new()
        };
        // 显式栈深度优先：(绝对目录, 相对前缀, 深度)
        let mut stack: Vec<(std::path::PathBuf, String, usize)> =
            vec![(root_path.to_path_buf(), prefix, 0)];
        while let Some((dir, rel, depth)) = stack.pop() {
            if depth > 8 || entries.len() >= max_entries {
                continue;
            }
            let Ok(read_dir) = std::fs::read_dir(&dir) else {
                continue;
            };
            let mut children: Vec<_> = read_dir.flatten().collect();
            children.sort_by_key(|item| item.file_name());
            for child in children {
                if entries.len() >= max_entries {
                    break;
                }
                let name = child.file_name().to_string_lossy().to_string();
                if name.starts_with('.') || FS_SKIP_DIRS.contains(&name.as_str()) {
                    continue;
                }
                let path = child.path();
                let rel_path = if rel.is_empty() {
                    name.clone()
                } else {
                    format!("{rel}/{name}")
                };
                let is_dir = path.is_dir();
                entries.push(FsEntry {
                    path: rel_path.clone(),
                    kind: if is_dir { "folder".into() } else { "file".into() },
                });
                if is_dir {
                    stack.push((path, rel_path, depth + 1));
                }
            }
        }
    }
    entries
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsFileContent {
    pub name: String,
    pub path: String,
    pub content: String,
    /// 超过 256KB 截断
    pub truncated: bool,
    pub size: u64,
}

/// 读取工作区文件内容（侧边栏预览）：路径必须落在项目根内（防目录穿越），
/// 二进制拒绝预览，超大文件截断。多根清单带「根名/」前缀，这里剥离后回查。
#[tauri::command]
pub fn fs_read_file(roots: Vec<String>, rel_path: String) -> AppResult<FsFileContent> {
    let rel = normalize_rel(&rel_path)?;
    let canonical = resolve_workspace_file(&roots, &rel)?;
    read_text_content(&canonical, rel)
}

/// 归一化相对路径（`\`→`/`，拒绝绝对路径与 `..` 段）
pub(crate) fn normalize_rel(raw: &str) -> AppResult<String> {
    let rel = raw.replace('\\', "/");
    if rel.is_empty() || rel.starts_with('/') || rel.split('/').any(|seg| seg == "..") {
        return Err(AppError::msg("非法路径：仅支持工作区内的相对路径"));
    }
    Ok(rel)
}

/// 工作区文件定位：多根查找（含「根名/」前缀剥离）+ canonicalize 包含校验
/// （防符号链接绕过）。fs_read_file / fs_preview_file / fsops（写入编辑删除）共用。
pub(crate) fn resolve_workspace_file(roots: &[String], rel: &str) -> AppResult<std::path::PathBuf> {
    let mut found: Option<std::path::PathBuf> = None;
    for root in roots {
        let root_path = std::path::Path::new(root);
        let root_name = root_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let stripped = if !root_name.is_empty() {
            rel.strip_prefix(&format!("{root_name}/")).unwrap_or(rel)
        } else {
            rel
        };
        for candidate in [root_path.join(rel), root_path.join(stripped)] {
            if candidate.is_file() {
                found = Some(candidate);
                break;
            }
        }
        if found.is_some() {
            break;
        }
    }
    let path = found.ok_or_else(|| AppError::msg(format!("文件不存在：{rel}")))?;
    let canonical = path.canonicalize()?;
    let inside = roots.iter().any(|root| {
        std::path::Path::new(root)
            .canonicalize()
            .map(|r| canonical.starts_with(&r))
            .unwrap_or(false)
    });
    if !inside {
        return Err(AppError::msg("路径超出工作区范围，已拒绝"));
    }
    Ok(canonical)
}

/// 文本读取（256KB 截断 + 二进制拒绝 + UTF-8 lossy）
fn read_text_content(canonical: &std::path::Path, rel: String) -> AppResult<FsFileContent> {
    use std::io::Read;
    let meta = std::fs::metadata(canonical)?;
    const CAP: u64 = 256 * 1024;
    let truncated = meta.len() > CAP;
    let mut file = std::fs::File::open(canonical)?;
    let mut buf = Vec::new();
    file.by_ref().take(CAP).read_to_end(&mut buf)?;
    if buf[..buf.len().min(8192)].contains(&0u8) {
        return Err(AppError::msg("二进制文件暂不支持预览"));
    }
    let name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| rel.clone());
    Ok(FsFileContent {
        name,
        path: rel,
        content: String::from_utf8_lossy(&buf).to_string(),
        truncated,
        size: meta.len(),
    })
}

/// 智能体 read_file 的读取上限（A-05：>256KB 附件走路径引用后必须能真正分页读全，
/// 原 256KB 截断会让「用 read_file 读取」变成死路；8MB 兼顾内存与实用）
pub(crate) const AGENT_READ_MAX_BYTES: u64 = 8 * 1024 * 1024;

/// 进程内读取工作区文本（agent 编排的真实文件读取步骤用）：
/// 与 fs_read_file 同一校验链；上限 8MB（超限明确报错，不再静默截断），
/// 二进制按前 8KB NUL 拒绝——read_file 的 offset/limit 分页因此能覆盖全文。
pub(crate) fn read_workspace_text(roots: &[String], rel_path: &str) -> AppResult<String> {
    use std::io::Read;
    let rel = normalize_rel(rel_path)?;
    let canonical = resolve_workspace_file(roots, &rel)?;
    let meta = std::fs::metadata(&canonical)?;
    if meta.len() > AGENT_READ_MAX_BYTES {
        return Err(AppError::msg(format!(
            "文件过大（{} 字节，上限 8MB）：可先用 grep 定位关键区域，或分段读取后请求用户提供更小的范围",
            meta.len()
        )));
    }
    let mut file = std::fs::File::open(&canonical)?;
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.read_to_end(&mut buf)?;
    if buf[..buf.len().min(8192)].contains(&0u8) {
        return Err(AppError::msg("二进制文件暂不支持预览"));
    }
    Ok(String::from_utf8_lossy(&buf).to_string())
}

/* ============ 文档预览（doc 解析核心分发） ============ */

/// 文件预览载荷：文本（沿用 fs_read_file 语义）/ 结构化文档 / 不可预览原因。
/// Doc 变体附 transcript（doc_texts 入库正文 = 知识库实际内容，含视觉转写），
/// 前端「解析结果」视图优先用它——与检索命中的内容同源，图片 / 扫描 PDF 的
/// 转写文本也由此而来（其 DocContent 本身只有版式块或仅 dataUrl）。
#[derive(Debug, Serialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum PreviewPayload {
    Text { content: FsFileContent },
    Doc {
        doc: crate::doc::DocContent,
        #[serde(default)]
        transcript: Option<String>,
    },
    Unsupported { name: String, reason: String },
}

/// 按文件名分发预览：文档格式走解析核心，其余按文本读取；
/// 失败降级为 Unsupported（前端占位卡展示原因，不再弹 toast 了事）
pub(crate) fn build_preview(path: &std::path::Path, rel: &str) -> PreviewPayload {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| rel.rsplit('/').next().unwrap_or(rel).to_string());
    let fallback_unsupported = |error: AppError| PreviewPayload::Unsupported {
        name: name.clone(),
        reason: error.to_string(),
    };
    match crate::doc::detect_format(&name) {
        crate::doc::DocFormat::Other => match read_text_content(path, rel.to_string()) {
            Ok(content) => PreviewPayload::Text { content },
            Err(error) => fallback_unsupported(error),
        },
        _ => match crate::doc::parse_for_preview(path, &name) {
            Ok(doc) => PreviewPayload::Doc { doc, transcript: None },
            Err(error) => fallback_unsupported(error),
        },
    }
}

/// 预览解析的共享入口：相对路径归一 + 根内解析 + 文档格式分发。
/// 解析放到 blocking 线程池——PDF / Office 解析可能是秒级到数十秒级，
/// 放在同步 command（Tauri 主线程）会冻住整个 WebView。
async fn preview_file_in(roots: Vec<String>, rel_path: String) -> AppResult<PreviewPayload> {
    let rel = normalize_rel(&rel_path)?;
    let canonical = resolve_workspace_file(&roots, &rel)?;
    Ok(tokio::task::spawn_blocking(move || build_preview(&canonical, &rel))
        .await
        .map_err(|error| AppError::msg(format!("预览解析任务失败：{error}")))?)
}

/// 工作区文件预览入口（docx/xlsx/pptx/pdf/图片 → 结构化；其余 → 文本）
#[tauri::command]
pub async fn fs_preview_file(roots: Vec<String>, rel_path: String) -> AppResult<PreviewPayload> {
    preview_file_in(roots, rel_path).await
}

/// 无项目会话临时工作区文件预览（A-26）：按会话 id 定位
/// `cache/agent-scratch/<session>`，复用同一套路径校验与文档解析核心；
/// 只暴露该会话自己的 scratch，不接受任意外部根。
#[tauri::command]
pub async fn scratch_preview_file(
    session_id: String,
    rel_path: String,
) -> AppResult<PreviewPayload> {
    let dir = crate::paths::agent_scratch_dir(&session_id)?;
    let roots = vec![dir.to_string_lossy().into_owned()];
    preview_file_in(roots, rel_path).await
}

/* ============ 检查点回退 / 会话 fork（B-05） ============ */

/// 回退预览：只读，返回可安全恢复的文件（含 当前→before diff）与不可恢复清单。
/// 无项目会话的 scratch 根按 session id 补入（它是会话私有目录，不依赖前端传参）。
#[tauri::command]
pub fn checkpoint_preview(
    state: State<'_, AppState>,
    session_id: String,
    message_ids: Vec<String>,
    workspace_roots: Vec<String>,
) -> AppResult<crate::checkpoints::CheckpointPreview> {
    let scratch = crate::paths::agent_scratch_dir(&session_id).ok();
    let conn = state.db.lock();
    crate::checkpoints::preview(
        &conn,
        &session_id,
        &message_ids,
        &workspace_roots,
        scratch.as_deref(),
    )
}

/// 回退：先按预检结果恢复文件（全有或全无），再在事务内删除检查点与消息行。
/// 生成中的会话拒绝——运行中的工具可能还在写同一批文件。
#[tauri::command]
pub fn session_rewind(
    state: State<'_, AppState>,
    input: crate::checkpoints::RewindInput,
) -> AppResult<crate::checkpoints::RewindOutcome> {
    if state.agents.lock().contains_key(&input.session_id) {
        return Err(AppError::msg("会话正在生成，无法回退；请先停止本轮"));
    }
    // 子代理运行中 / parked 时拒绝（B-07）：子代理可能还在写同一批工作区文件
    if state.subagents.has_running(&input.session_id) {
        return Err(AppError::msg("会话仍有运行中的子代理，无法回退；请先在子代理卡片或抽屉面板中停止它们"));
    }
    let scratch = crate::paths::agent_scratch_dir(&input.session_id).ok();
    let mut conn = state.db.lock();
    crate::checkpoints::rewind(&mut conn, &input, scratch.as_deref())
}

/// 会话 fork（对标 ZCode stable fork）：只复制会话私有的 scratch 工作区，
/// 不碰项目工作区、不复制检查点。消息克隆 / 新 id / 入库由前端完成。
#[tauri::command]
pub fn session_fork(
    state: State<'_, AppState>,
    source_session_id: String,
    target_session_id: String,
) -> AppResult<()> {
    let source_id = source_session_id.trim();
    let target_id = target_session_id.trim();
    if source_id.is_empty() || target_id.is_empty() {
        return Err(AppError::msg("会话 id 不能为空"));
    }
    if source_id == target_id {
        return Err(AppError::msg("源会话与目标会话相同"));
    }
    if state.agents.lock().contains_key(source_id) {
        return Err(AppError::msg("会话正在生成，无法创建分支；请先停止本轮"));
    }
    // 子代理运行中 / parked 时拒绝（B-07）：fork 的 scratch 复制可能读到
    // 子代理正在写的文件
    if state.subagents.has_running(source_id) {
        return Err(AppError::msg("会话仍有运行中的子代理，无法创建分支；请先停止它们"));
    }
    {
        let conn = state.db.lock();
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
            [target_id],
            |row| row.get(0),
        )?;
        if exists {
            return Err(AppError::msg("目标会话已存在，无法创建分支"));
        }
    }
    // 目标 id 刚由前端生成；清理可能残留的同名 scratch（上次半途失败）后整目录复制。
    // 项目会话的源 scratch 为空目录，复制结果同样为空，不影响项目工作区。
    let _ = crate::paths::remove_agent_scratch(target_id);
    let source = crate::paths::agent_scratch_dir(source_id)?;
    let target = crate::paths::agent_scratch_dir(target_id)?;
    crate::paths::copy_dir_all(&source, &target)
        .map_err(|error| AppError::msg(format!("复制临时工作区失败：{error}")))?;
    Ok(())
}

/* ============ 文件写入 / 编辑 / 删除（智能体真实落盘能力） ============ */

/// 整文件写入（新建 / 覆盖）：路径必须落在工作区根内，父目录自动创建，
/// 原子写 + 换行保真；返回行级 diff 供过程流 file_write 卡片展示。
#[tauri::command]
pub fn fs_write_file(
    roots: Vec<String>,
    rel_path: String,
    content: String,
    create_only: Option<bool>,
) -> AppResult<crate::fsops::FsWriteOutcome> {
    crate::fsops::write_file(&roots, &rel_path, &content, create_only.unwrap_or(false))
}

/// 字符串替换编辑：oldString 唯一性校验（多命中要求 replaceAll 或更长上下文），
/// 匹配降级（行号前缀剥离）；CRLF 文件在 LF 归一化视图匹配后还原主导换行。
#[tauri::command]
pub fn fs_edit_file(
    roots: Vec<String>,
    rel_path: String,
    old_string: String,
    new_string: String,
    replace_all: Option<bool>,
) -> AppResult<crate::fsops::FsWriteOutcome> {
    crate::fsops::edit_file(
        &roots,
        &rel_path,
        &old_string,
        &new_string,
        replace_all.unwrap_or(false),
    )
}

/// 删除工作区文件（仅普通文件；目录删除不开放给智能体，高风险操作需审批）
#[tauri::command]
pub fn fs_delete_file(roots: Vec<String>, rel_path: String) -> AppResult<()> {
    crate::fsops::delete_file(&roots, &rel_path)
}

/// 在系统文件管理器中定位文件（对标 ZCode shell.showItemInFolder：Windows 资源管理器
/// /select 选中态、macOS Finder -R 揭示、Linux 打开所在目录）。路径经工作区包含校验。
#[tauri::command]
pub fn fs_reveal_file(roots: Vec<String>, rel_path: String) -> AppResult<()> {
    let rel = normalize_rel(&rel_path)?;
    let canonical = resolve_workspace_file(&roots, &rel)?;
    let spawned = if cfg!(windows) {
        // explorer 的 /select 需整参传入（含空格路径由 Command 自动加引号）；
        // 其退出码不可靠（委托后仍可能非零），spawn 后即视为成功，不 wait
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", canonical.display()))
            .spawn()
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg("-R").arg(&canonical).spawn()
    } else {
        std::process::Command::new("xdg-open")
            .arg(
                canonical
                    .parent()
                    .map(|p| p.to_path_buf())
                    .unwrap_or_else(|| canonical.clone()),
            )
            .spawn()
    };
    match spawned {
        Ok(_child) => Ok(()),
        Err(error) => Err(AppError::msg(format!("打开文件管理器失败：{error}"))),
    }
}

/// 定位知识库文档的原始副本（data/docs/<doc_id>/ 下唯一文件；原文件可能已被移动）
fn doc_copy_path(doc_id: &str) -> AppResult<Option<std::path::PathBuf>> {
    let dir = crate::paths::docs_dir()?.join(doc_id);
    Ok(std::fs::read_dir(&dir)
        .ok()
        .and_then(|entries| entries.flatten().map(|e| e.path()).find(|p| p.is_file())))
}

/// 知识库文档预览：解析结果（DocContent）+ 入库正文（doc_texts transcript）。
/// 扫描 PDF 等解析失败场景由 transcript 兜底展示转写内容。
///
/// 性能：PDF 已有 transcript 时直接用它构造块流，不再打开原件重新解析——
/// 7MB 级 PDF 的 pdf-extract / lopdf 解析在同步命令里会冻住 WebView 数十秒；
/// 原件字节预览走 `doc_preview_raw`，与解析结果解耦。
#[tauri::command]
pub async fn doc_preview_doc(
    state: State<'_, AppState>,
    doc_id: String,
) -> AppResult<PreviewPayload> {
    let (name, transcript) = {
        let conn = state.db.lock();
        let data = db::read_json::<Value>(
            &conn,
            "SELECT data FROM doc_nodes WHERE id = ?1",
            rusqlite::params![doc_id],
        )?;
        let name = data.and_then(|d| d.get("name").and_then(|n| n.as_str()).map(String::from));
        let transcript = crate::kb::load_doc_text(&conn, &doc_id)
            .ok()
            .flatten()
            .filter(|text| !text.trim().is_empty());
        (name, transcript)
    };
    let name = name.ok_or_else(|| AppError::msg("未找到文档记录"))?;
    let Some(path) = doc_copy_path(&doc_id)? else {
        // 副本缺失但有入库正文（较早导入未留副本 / 副本被清理）：展示解析结果
        if let Some(text) = transcript {
            return Ok(PreviewPayload::Doc {
                doc: crate::doc::text_as_pdf_content(&text),
                transcript: Some(text),
            });
        }
        return Ok(PreviewPayload::Unsupported {
            name,
            reason: "原件副本缺失（较早导入的文档未保留副本）".to_string(),
        });
    };
    // PDF 的「解析结果」本来就以 doc_texts 为单一事实源（与检索命中同源）；
    // 只有副本存在但无 transcript 的旧文档才需要回退解析原件。
    if crate::doc::detect_format(&name) == crate::doc::DocFormat::Pdf {
        if let Some(text) = transcript.clone() {
            return Ok(PreviewPayload::Doc {
                doc: crate::doc::text_as_pdf_content(&text),
                transcript: Some(text),
            });
        }
    }
    let parse_path = path.clone();
    let parse_name = name.clone();
    let parsed = tokio::task::spawn_blocking(move || build_preview(&parse_path, &parse_name))
        .await
        .map_err(|error| AppError::msg(format!("预览解析任务失败：{error}")))?;
    match parsed {
        PreviewPayload::Doc { doc, .. } => Ok(PreviewPayload::Doc { doc, transcript }),
        PreviewPayload::Unsupported { name, reason } => {
            // 扫描 PDF 预览回退：pdf_extract 解不出纯图扫描件的文本层必然报错，
            // 但视觉转写文本已落 doc_texts——回退展示转写内容而非「解析异常」占位
            if let Some(text) = transcript {
                if crate::doc::detect_format(&name) == crate::doc::DocFormat::Pdf {
                    return Ok(PreviewPayload::Doc {
                        doc: crate::doc::text_as_pdf_content(&text),
                        transcript: Some(text),
                    });
                }
            }
            Ok(PreviewPayload::Unsupported { name, reason })
        }
        other => Ok(other),
    }
}

/// 原文内嵌预览上限（字节）：IPC 二进制进内存转 blob URL，超限引导外部打开
const RAW_PREVIEW_MAX_BYTES: u64 = 20 * 1024 * 1024;

/// 知识库文档原件字节（原文预览：PDF / 图片 / HTML / 纯文本按类型渲染）。
/// 返回原始字节（tauri IPC raw → 前端 ArrayBuffer），不经 base64 膨胀。
#[tauri::command]
pub async fn doc_preview_raw(doc_id: String) -> AppResult<tauri::ipc::Response> {
    let path = doc_copy_path(&doc_id)?
        .ok_or_else(|| AppError::msg("原件副本缺失（较早导入的文档未保留副本）"))?;
    // 7MB 级原件用 tokio::fs 异步读取，不阻塞 Tauri 主线程 / 运行时 worker
    let meta = tokio::fs::metadata(&path).await?;
    if meta.len() > RAW_PREVIEW_MAX_BYTES {
        return Err(AppError::msg(format!(
            "原件过大（{} MB），超出内嵌原文预览上限 {} MB，请在文件管理器中打开查看",
            (meta.len() as f64 / 1024.0 / 1024.0 * 10.0).round() / 10.0,
            RAW_PREVIEW_MAX_BYTES / 1024 / 1024
        )));
    }
    let bytes = tokio::fs::read(&path).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 文档图片允许的落盘 MIME（与 ingest::KB_IMAGE_EXTS 一一对应；转换后的
/// emf/wmf/tiff 已是 png，不会出现白名单外的 MIME）
const DOC_IMAGE_MIMES: [&str; 5] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/bmp",
];

/// `doc_image_raw` 的查询与解析核心（可单测）：按 (image_id, doc_id) 主键精确
/// 查行（image_id 自带扩展名；doc_id 必须与行一致，拒绝跨文档取图）→ 校验行内
/// mime → 越界校验解析到绝对路径。路径解析只接受 `docs/<doc_id>/images/` 下的
/// 文件，`..` / 绝对路径 / 符号链接逃逸 / doc_id 穿越一律拒绝。
fn doc_image_path_under(
    docs_root: &std::path::Path,
    conn: &rusqlite::Connection,
    doc_id: &str,
    image_id: &str,
) -> AppResult<std::path::PathBuf> {
    let (rel_path, mime): (String, String) = conn
        .query_row(
            "SELECT path, mime FROM doc_images WHERE id = ?1 AND doc_id = ?2",
            rusqlite::params![image_id, doc_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(AppError::from)?
        .ok_or_else(|| AppError::msg("图片记录不存在或已删除，请重新处理文档"))?;
    if !DOC_IMAGE_MIMES.contains(&mime.as_str()) {
        return Err(AppError::msg(format!("图片记录的 MIME 异常（{mime}），请重新处理文档")));
    }
    let base = docs_root.join(doc_id);
    crate::paths::resolve_under_base(docs_root, &base, &rel_path).map_err(AppError::from)
}

/// 命令壳用的路径解析（全局 docs 根）
fn doc_image_path(
    conn: &rusqlite::Connection,
    doc_id: &str,
    image_id: &str,
) -> AppResult<std::path::PathBuf> {
    doc_image_path_under(&crate::paths::docs_dir()?, conn, doc_id, image_id)
}

/// 知识库文档图片原始字节（会话 / 预览渲染 `kbimg:` 占位符；前端转 blob URL）。
/// 返回原始字节（tauri IPC raw → 前端 ArrayBuffer），上限与 `doc_preview_raw`
/// 一致（20MB）。读取用 tokio::fs，不阻塞 Tauri 主线程 / 运行时 worker。
#[tauri::command]
pub async fn doc_image_raw(
    state: State<'_, AppState>,
    doc_id: String,
    image_id: String,
) -> AppResult<tauri::ipc::Response> {
    // 锁内只做行查询 + 路径解析（同步短操作），文件 IO 在锁外
    let path = {
        let conn = state.db.lock();
        doc_image_path(&conn, &doc_id, &image_id)?
    };
    let meta = tokio::fs::metadata(&path).await?;
    if meta.len() > RAW_PREVIEW_MAX_BYTES {
        return Err(AppError::msg(format!(
            "图片过大（{} MB），超出内嵌预览上限 {} MB",
            (meta.len() as f64 / 1024.0 / 1024.0 * 10.0).round() / 10.0,
            RAW_PREVIEW_MAX_BYTES / 1024 / 1024
        )));
    }
    let bytes = tokio::fs::read(&path).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 文档内嵌图片状态一行（设置 → 知识文档 → 文档详情「图片」页签，图片处理
/// 阶段 5）：只读展示，不携带字节与解读全文；渲染原图仍走 `doc_image_raw`。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocImageSummary {
    /// doc_images.id（落盘文件名，自带扩展名）
    pub id: String,
    /// 图片说明（抽取时记录的原始 alt）
    pub alt: String,
    pub mime: String,
    pub byte_size: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<i64>,
    /// 文档内首次出现顺序（1 起）
    pub seq: i64,
    /// PDF 页码 / PPTX 页序 / XLSX sheet 序（DOCX / MD / HTML 为 None）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_no: Option<i64>,
    /// 0 未解读 / 1 成功 / 2 失败（见《技术方案》§3.2）
    pub status: i64,
    /// 解读采用的模型：`vlm=<model>;ocr=<model>`（未解读为空串）
    pub engine: String,
    /// 最近一次失败 / 跳过原因（成功或未解读时为 None）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// 解读估算 token（成本观测）
    pub tokens: i64,
}

/// `doc_images_list` 的查询核心（可单测）：按 seq 升序读取文档的图片行。
/// 只读短查询，不触碰文件系统；文件缺失在渲染阶段按占位降级。
fn load_doc_image_summaries(
    conn: &rusqlite::Connection,
    doc_id: &str,
) -> AppResult<Vec<DocImageSummary>> {
    let mut stmt = conn.prepare(
        "SELECT id, alt, mime, byte_size, width, height, seq, page_no, status, engine, error, tokens
         FROM doc_images WHERE doc_id = ?1 ORDER BY seq, id",
    )?;
    let rows = stmt.query_map(rusqlite::params![doc_id], |row| {
        Ok(DocImageSummary {
            id: row.get(0)?,
            alt: row.get(1)?,
            mime: row.get(2)?,
            byte_size: row.get(3)?,
            width: row.get(4)?,
            height: row.get(5)?,
            seq: row.get(6)?,
            page_no: row.get(7)?,
            status: row.get(8)?,
            engine: row.get(9)?,
            error: row.get(10)?,
            tokens: row.get(11)?,
        })
    })?;
    Ok(rows.filter_map(Result::ok).collect())
}

/// 知识文档内嵌图片状态清单（文档详情抽屉「图片」页签）：图片数量 / 解读
/// 状态 / 失败原因。独立于 `doc_preview_doc`（预览不做图片状态查询，避免
/// 每次打开抽屉都多一轮全量行读取）。
#[tauri::command]
pub fn doc_images_list(
    state: State<'_, AppState>,
    doc_id: String,
) -> AppResult<Vec<DocImageSummary>> {
    let conn = state.db.lock();
    load_doc_image_summaries(&conn, &doc_id)
}

// ============ 智能体轮次循环（tool-calling loop） ============

/// 运行一轮智能体对话：事件帧经 Channel 逐帧推送，命令在轮次结束时结束，
/// 返回本轮结果（最终回答 / 用量 / 真实写入清单 / 检索记录）。
/// 完整请求上下文（turns）与已启用技能（skills）随入参传入。
#[tauri::command]
pub async fn agent_run(
    state: State<'_, AppState>,
    input: agent::protocol::AgentRunInput,
    on_event: tauri::ipc::Channel<agent::protocol::Envelope>,
) -> AppResult<agent::protocol::TurnResult> {
    let (confirm_tx, confirm_rx) = tokio::sync::mpsc::unbounded_channel();
    // 运行中追加输入（B-04 guide）：通道随轮次建立，轮末随注册表条目一起回收
    let (steer_tx, steer_rx) = tokio::sync::mpsc::unbounded_channel();
    let entry = agent::AgentEntry::new(confirm_tx, steer_tx);
    let cancel = entry.cancel.clone();
    let notify = entry.notify.clone();
    state.agents.lock().insert(input.session_id.clone(), entry);

    // 无论正常返回、出错还是命令未来被丢弃，注册表条目都必须清理（防悬挂审批通道）
    struct RegistryGuard<'a> {
        state: &'a AppState,
        sid: String,
    }
    impl Drop for RegistryGuard<'_> {
        fn drop(&mut self) {
            self.state.agents.lock().remove(&self.sid);
        }
    }
    let _guard = RegistryGuard { state: state.inner(), sid: input.session_id.clone() };

    agent::r#loop::run_agent_turn(
        state.inner(),
        input,
        &on_event,
        cancel,
        notify,
        confirm_rx,
        steer_rx,
    )
    .await
}

/// 运行中追加输入（B-04 guide）：把一条「追加强调」投递给当前会话正在执行的轮次，
/// 循环在下一个模型步边界（完整工具批次后 / text-only 收尾前）注入历史并回发
/// `steer.drained`。返回 false 表示无法内联（轮次已结束 / 已取消 / 内容超长），
/// 调用方应保留为下一轮排队项（对标 ZCode `TurnSteerRejectReason`）。
#[tauri::command]
pub fn agent_steer(
    state: State<'_, AppState>,
    session_id: String,
    id: String,
    text: String,
) -> AppResult<bool> {
    if text.trim().is_empty() || text.len() > agent::protocol::MAX_STEER_INPUT_BYTES {
        return Ok(false);
    }
    let entry = state.agents.lock().get(&session_id).cloned();
    let Some(entry) = entry else {
        return Ok(false);
    };
    if entry.aborted() {
        return Ok(false);
    }
    Ok(entry.steer_tx.send(agent::SteerInput { id, text }).is_ok())
}

/// 落定一轮工作流挂起的 HITL 审批（允许 / 跳过 / 拒绝）；
/// ask_user_question 的问答请求经 answers 携带答案（`{ 题目: [选项...] }`）。
/// `target`（B-07 子代理透传）：Some(agentId) 时路由到该子代理的当前循环。
#[tauri::command]
pub fn agent_confirm(
    state: State<'_, AppState>,
    session_id: String,
    verdict: agent::protocol::ConfirmVerdict,
    answers: Option<serde_json::Value>,
    target: Option<String>,
) -> AppResult<()> {
    let response = agent::protocol::ConfirmResponse { verdict, answers };
    if let Some(agent_id) = target {
        // 子代理审批：校验归属后投递（不存在 / 跨会话静默忽略——循环可能已收口）
        let _ = state.subagents.confirm(&session_id, &agent_id, response);
        return Ok(());
    }
    let entry = state.agents.lock().get(&session_id).cloned();
    if let Some(entry) = entry {
        let _ = entry.confirm_tx.send(response);
    }
    Ok(())
}

/// 停止一个子代理（B-07）：活动循环在检查点收敛；parked 直接终态化
#[tauri::command]
pub fn agent_stop_subagent(
    state: State<'_, AppState>,
    session_id: String,
    agent_id: String,
) -> AppResult<()> {
    state
        .subagents
        .stop(&session_id, &agent_id)
        .map_err(AppError::msg)?;
    Ok(())
}

/// 列出本会话的子代理（B-07 抽屉「子代理」页签：运行中 / parked / 终态）
#[tauri::command]
pub fn subagent_list(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<Vec<agent::subagent::SubagentListItem>> {
    Ok(state.subagents.list(&session_id, 50))
}

/// 中断进行中的工作流：置取消标记并唤醒挂在节奏 / 审批等待上的循环
#[tauri::command]
pub fn agent_abort(state: State<'_, AppState>, session_id: String) -> AppResult<()> {
    let entry = state.agents.lock().get(&session_id).cloned();
    if let Some(entry) = entry {
        entry.cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        entry.notify.notify_waiters();
    }
    Ok(())
}

/// 辅助模型请求（A-04/B-03/B-12）：摘要 / 会话标题等非主任务请求的独立轻量通道——
/// 不走轮次循环、不带工具面、不入 agent 注册表；usage 随结果返回，前端按来源单独记账，
/// 不与主任务消息的 stats 混同。system 提示词由后端按 operation 提供（单一事实源，
/// reactive 恢复直接引用同一常量）。
///
/// `session_title` 操作额外做输入归一化与输出清洗：返回 `title`（可能为 null，
/// 表示模型输出不可解析 / 为空，调用方保留首条消息截断标题），并把输出上限设为
/// 1024 tokens、按模型推理配置显式关闭思考（推理模型在 128 tokens 下会把额度
/// 全用在 reasoning，正文为空）；`timeout_ms` 由调用方指定（标题 60s，摘要默认 120s）。
#[tauri::command]
pub async fn agent_aux_request(
    state: State<'_, AppState>,
    provider: Value,
    model: Value,
    operation: String,
    text: String,
    max_output_tokens: Option<i64>,
    timeout_ms: Option<u64>,
) -> AppResult<Value> {
    let (system, normalize_input, extract_title) = match operation.as_str() {
        "compact" => (agent::compact::COMPACT_SUMMARY_SYSTEM_PROMPT, false, false),
        "session_title" => (agent::title::SESSION_TITLE_SYSTEM_PROMPT, true, true),
        other => return Err(AppError::msg(format!("不支持的辅助请求类型：{other}"))),
    };
    let text = if normalize_input {
        agent::title::normalize_title_input(&text)
    } else {
        text
    };
    if text.trim().is_empty() {
        return Err(AppError::msg("辅助请求输入为空"));
    }
    // 辅助请求统一选「无思考档优先、否则最低档」：
    // - 标题输出极短，默认思考模型会把预算全花在 reasoning 上，正文为空；
    //   能关闭时预算 1024 足够，不能关闭时放宽到 4096 给推理 + 标题留空间；
    // - 压缩摘要同样避免用最高档做摘要，控制时延与成本。
    let aux_level = crate::reasoning::aux_reasoning_level(&model);
    let reasoning = net::AuxReasoning {
        thinking: aux_level,
    };
    let max_output_tokens = if extract_title {
        Some(max_output_tokens.unwrap_or(crate::reasoning::aux_max_output(&model, 1_024)))
    } else {
        // 摘要等调用保留调用方预算，但无法关闭思考时同样给最低保障
        max_output_tokens.map(|budget| crate::reasoning::aux_max_output(&model, budget))
    };
    let timeout = timeout_ms
        .map(|ms| std::time::Duration::from_millis(ms.clamp(1_000, 600_000)))
        .unwrap_or(net::AUX_REQUEST_TIMEOUT);
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let output = net::aux_model_request(
        &state.client,
        &provider,
        &model,
        system,
        &text,
        max_output_tokens,
        timeout,
        reasoning,
        &cancelled,
        None,
    )
    .await
    .map_err(|error| match error {
        net::StepError::ToolsUnsupported => AppError::msg("该端点不支持本次请求"),
        net::StepError::Failed(message) => AppError::msg(message),
    })?;
    let mut payload = json!({
        "text": output.text,
        "usage": serde_json::to_value(output.usage)
            .map_err(|e| AppError::msg(format!("辅助请求结果序列化失败：{e}")))?,
    });
    if extract_title {
        payload["title"] = json!(agent::title::extract_title(&output.text));
    }
    Ok(payload)
}

/* ============ MCP（A-01：真实握手） ============ */

/// 同步 MCP 服务器工具列表：真实 initialize → tools/list。
/// server 传前端 McpServer 形状（后端 config 层兼容旧 endpoint 拍平字段）；
/// 失败按 进程启动 / 超时 / 协议 / 连接 分类返回中文诊断。
/// 工具清单落库由前端写回 kv（fangcun-mcp-servers），agent 循环以 kv 为权威读取。
#[tauri::command]
pub async fn mcp_sync_tools(
    state: State<'_, AppState>,
    server: Value,
) -> AppResult<Value> {
    let config: crate::mcp::config::McpServerConfig = serde_json::from_value(server)
        .map_err(|e| AppError::msg(format!("服务器配置解析失败：{e}")))?;
    if !config.has_target() {
        return Err(AppError::msg("缺少启动命令或服务地址，无法同步"));
    }
    let tools = crate::mcp::sync_tools(&state.mcp, &config)
        .await
        .map_err(|e| AppError::msg(e.user_text()))?;
    let synced_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok(json!({ "tools": tools, "syncedAt": synced_at }))
}

// 抑制未使用告警占位（AppError 在宏展开的诊断路径中可能未被直接引用）
#[allow(dead_code)]
fn _unused(_: AppError) {}

#[cfg(test)]
mod tests {
    use super::*;

    /// 初始状态必须为空：全新库启动不得自带任何供应商 / 模型（出厂预设已移除）。
    /// 回归背景：首个发布包首次启动会从 `mock.ts` 播种 5 个供应商与演示模型。
    #[test]
    fn fresh_database_boots_without_providers() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        let payload = load_boot_payload(&conn).unwrap();
        let value = serde_json::to_value(&payload).unwrap();
        assert!(value["providers"].as_array().unwrap().is_empty());
        assert!(value["projects"].as_array().unwrap().is_empty());
        assert!(value["sessions"].as_array().unwrap().is_empty());
        assert!(value["composer"].is_null());
        assert!(
            !value.as_object().unwrap().contains_key("firstRun"),
            "装载载荷不再回报 firstRun（出厂预设机制已移除）"
        );
        // 装载只是读：不得写入任何供应商行
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM providers", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    /// 图片处理阶段 0：`doc_image_raw` 的查询与解析核心。验收口径：有效行
    /// 解析出文件；未知 id / 跨文档 / 越界 / 文件缺失给出明确错误。
    #[test]
    fn doc_image_path_under_resolves_and_rejects() {
        let dir = std::env::temp_dir().join(format!(
            "sanctum-docimg-cmd-test-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let docs = dir.join("docs");
        let images = docs.join("doc-1").join("images");
        std::fs::create_dir_all(&images).unwrap();
        std::fs::write(images.join("img-abc.png"), b"png-bytes").unwrap();

        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq)
             VALUES ('img-abc.png', 'doc-1', 'images/img-abc.png', 'image/png', 9, 'h1', 1)",
            [],
        )
        .unwrap();

        // 有效行：解析到落盘文件
        let path = doc_image_path_under(&docs, &conn, "doc-1", "img-abc.png").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"png-bytes");

        // 未知 id / 跨文档：同一错误文案（查询按 (id, doc_id) 联合匹配）
        for (doc, image) in [
            ("doc-1", "img-missing.png"),   // 不存在的图片 id
            ("doc-2", "img-abc.png"),       // 跨文档取图
        ] {
            let error = doc_image_path_under(&docs, &conn, doc, image).unwrap_err();
            assert!(error.to_string().contains("图片记录不存在"), "{doc}/{image}: {error}");
        }

        // 行内 MIME 异常（数据库被篡改的防御）：拒绝
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq)
             VALUES ('img-bad.png', 'doc-1', 'images/img-bad.png', 'application/octet-stream', 9, 'h2', 2)",
            [],
        )
        .unwrap();
        let error = doc_image_path_under(&docs, &conn, "doc-1", "img-bad.png").unwrap_err();
        assert!(error.to_string().contains("MIME 异常"), "{error}");

        // 越界：path 指向 images/ 之外（DB 被篡改场景的防线）
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq)
             VALUES ('img-out.png', 'doc-1', 'secret.txt', 'image/png', 9, 'h3', 3)",
            [],
        )
        .unwrap();
        let error = doc_image_path_under(&docs, &conn, "doc-1", "img-out.png").unwrap_err();
        assert!(error.to_string().contains("非法的图片路径"), "{error}");

        // 文件缺失：行存在但落盘文件被清（仅数据库恢复场景）
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq)
             VALUES ('img-gone.png', 'doc-1', 'images/img-gone.png', 'image/png', 9, 'h4', 4)",
            [],
        )
        .unwrap();
        let error = doc_image_path_under(&docs, &conn, "doc-1", "img-gone.png").unwrap_err();
        assert!(error.to_string().contains("图片文件缺失"), "{error}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 图片处理阶段 5：文档抽屉的图片状态清单（seq 升序、按文档隔离、
    /// camelCase 形状、可选字段缺省不输出）。
    #[test]
    fn doc_image_summaries_list_and_wire_shape() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, width, height, sha256,
                                     seq, page_no, alt, status, engine, error, tokens)
             VALUES ('img-b.png', 'doc-1', 'images/img-b.png', 'image/png', 20, 160, 120,
                     'h2', 2, NULL, '图二', 2, '', '视觉模型不可用', 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, width, height, sha256,
                                     seq, page_no, alt, status, engine, error, tokens)
             VALUES ('img-a.png', 'doc-1', 'images/img-a.png', 'image/jpeg', 10, 320, 240,
                     'h1', 1, 3, '图一', 1, 'vlm=m;ocr=o', NULL, 300)",
            [],
        )
        .unwrap();
        // 其他文档的行不进入清单
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq)
             VALUES ('img-x.png', 'doc-2', 'images/img-x.png', 'image/png', 1, 'hx', 1)",
            [],
        )
        .unwrap();

        let list = load_doc_image_summaries(&conn, "doc-1").unwrap();
        assert_eq!(list.len(), 2, "{list:?}");
        assert_eq!(list[0].id, "img-a.png");
        assert_eq!(list[1].id, "img-b.png");
        assert_eq!(list[0].page_no, Some(3));
        assert_eq!(list[0].status, 1);
        assert_eq!(list[0].engine, "vlm=m;ocr=o");
        assert_eq!(list[1].error.as_deref(), Some("视觉模型不可用"));

        let value = serde_json::to_value(&list).unwrap();
        assert_eq!(value[0]["byteSize"], 10);
        assert_eq!(value[0]["pageNo"], 3);
        assert_eq!(value[0]["alt"], "图一");
        assert!(value[0].get("error").is_none(), "成功行不输出 error");
        assert!(value[1].get("pageNo").is_none(), "缺省 pageNo 不输出");
    }

    #[test]
    fn preview_payload_wire_shape() {
        let payload = PreviewPayload::Text {
            content: FsFileContent {
                name: "a.md".into(),
                path: "docs/a.md".into(),
                content: "# hi".into(),
                truncated: false,
                size: 4,
            },
        };
        let value = serde_json::to_value(&payload).unwrap();
        assert_eq!(value["mode"], "text");
        assert_eq!(value["content"]["name"], "a.md");
        assert_eq!(value["content"]["truncated"], false);

        let payload = PreviewPayload::Doc {
            doc: crate::doc::DocContent {
                kind: "docx",
                blocks: vec![crate::doc::Block::Heading { level: 1, text: "标题".into() }],
                sheets: Vec::new(),
                slides: Vec::new(),
                data_url: None,
                meta: crate::doc::DocMeta { pages: None, truncated: false },
            },
            transcript: Some("入库正文".into()),
        };
        let value = serde_json::to_value(&payload).unwrap();
        assert_eq!(value["mode"], "doc");
        assert_eq!(value["doc"]["kind"], "docx");
        assert_eq!(value["doc"]["blocks"][0]["type"], "heading");
        assert_eq!(value["transcript"], "入库正文");
        assert!(value["doc"].get("sheets").is_none());

        let payload = PreviewPayload::Unsupported {
            name: "x.zip".into(),
            reason: "二进制文件暂不支持预览".into(),
        };
        let value = serde_json::to_value(&payload).unwrap();
        assert_eq!(value["mode"], "unsupported");
        assert_eq!(value["name"], "x.zip");
        assert_eq!(value["reason"], "二进制文件暂不支持预览");
    }

    #[test]
    fn normalize_rel_rules() {
        assert_eq!(normalize_rel("docs\\a.md").unwrap(), "docs/a.md");
        assert!(normalize_rel("/abs.md").is_err());
        assert!(normalize_rel("../out.md").is_err());
        assert!(normalize_rel("a/../../b").is_err());
        assert!(normalize_rel("").is_err());
    }

    #[test]
    fn agent_read_reaches_beyond_256kb() {
        // A-05：read_file 的「>256KB 路径引用」必须真能读全（原 256KB 静默截断是死路）
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("sanctum-read-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let body = "line ".repeat(80_000); // ~400KB > 256KB
        std::fs::write(dir.join("big.txt"), &body).unwrap();
        let text = read_workspace_text(&[dir.to_string_lossy().to_string()], "big.txt").unwrap();
        assert_eq!(text.len(), body.len(), "超过 256KB 的内容应完整可读");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_skill_frontmatter_rules() {
        let md = "---\nname: PDF 处理\ndescription: \"提取与合并 PDF\"\n---\n\n正文开始\n";
        let (name, desc) = parse_skill_frontmatter(md, "fallback");
        assert_eq!(name, "PDF 处理");
        assert_eq!(desc, "提取与合并 PDF");

        // 无 frontmatter：回落包名、描述空
        let (name2, desc2) = parse_skill_frontmatter("# 仅正文\n没有头", "包名");
        assert_eq!(name2, "包名");
        assert_eq!(desc2, "");

        // name 空值回落、description 无引号原样取
        let (name3, desc3) =
            parse_skill_frontmatter("---\nname:\ndescription: 无引号说明\n---\nbody", "回退名");
        assert_eq!(name3, "回退名");
        assert_eq!(desc3, "无引号说明");
    }

    /// 技能测试临时目录（唯一化，结束清理）
    fn unique_skill_dir(prefix: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("{prefix}-{}-{nanos}", std::process::id()))
    }

    #[test]
    fn read_skill_zip_extracts_skill_md() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;
        use zip::{CompressionMethod, ZipWriter};

        let path = std::env::temp_dir().join(format!("sanctum-skill-{}.zip", std::process::id()));
        let file = std::fs::File::create(&path).unwrap();
        {
            let mut writer = ZipWriter::new(file);
            let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            // SKILL.md 嵌套在顶层目录内（模拟把技能目录整体压缩），并混入 macOS 资源分叉噪声
            writer
                .start_file("demo-skill/SKILL.md", options)
                .unwrap();
            writer
                .write_all(
                    "---\nname: 演示技能\ndescription: 测试用\n---\n正文".as_bytes(),
                )
                .unwrap();
            writer.start_file("__MACOSX/._SKILL.md", options).unwrap();
            writer.write_all(b"noise").unwrap();
            writer.finish().unwrap();
        }

        let dest = unique_skill_dir("sanctum-skill-dest");
        let parsed = read_skill_zip(path.to_str().unwrap(), &dest).unwrap();
        let _ = std::fs::remove_file(&path);

        assert_eq!(parsed.name, "演示技能");
        assert_eq!(parsed.description, "测试用");
        assert!(parsed.content.contains("正文"));
        assert!(parsed.file_name.ends_with(".zip"));
        // __MACOSX 被跳过：只解出 SKILL.md
        assert_eq!(parsed.extracted_files, 1);
        assert!(dest.join("demo-skill/SKILL.md").is_file());
        let _ = std::fs::remove_dir_all(&dest);
    }

    #[test]
    fn skill_zip_extracts_scripts_and_references() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;
        use zip::{CompressionMethod, ZipWriter};

        // A-28：技能包 scripts / references 全量落盘（方式 B 可执行）
        let path = unique_skill_dir("sanctum-skill-attach");
        let path = path.with_extension("zip");
        let file = std::fs::File::create(&path).unwrap();
        {
            let mut writer = ZipWriter::new(file);
            let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            writer.start_file("multi-search-engine/SKILL.md", options).unwrap();
            writer
                .write_all("---\nname: 多引擎搜索\ndescription: 多引擎WEB搜索\n---\n正文".as_bytes())
                .unwrap();
            writer.start_file("multi-search-engine/scripts/multi_search.py", options).unwrap();
            writer.write_all(b"print('search')\n").unwrap();
            writer.start_file("multi-search-engine/references/engines.md", options).unwrap();
            writer.write_all("# 引擎目录\n".as_bytes()).unwrap();
            writer.finish().unwrap();
        }

        let dest = unique_skill_dir("sanctum-skill-attach-dest");
        let parsed = read_skill_zip(path.to_str().unwrap(), &dest).unwrap();
        let _ = std::fs::remove_file(&path);

        assert_eq!(parsed.extracted_files, 3, "SKILL.md + 2 个附件");
        assert_eq!(
            std::fs::read_to_string(dest.join("multi-search-engine/scripts/multi_search.py")).unwrap(),
            "print('search')\n"
        );
        assert!(dest.join("multi-search-engine/references/engines.md").is_file());
        let _ = std::fs::remove_dir_all(&dest);
    }

    #[test]
    fn skill_zip_rejects_path_traversal_and_cleans_dest() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;
        use zip::ZipWriter;

        let path = unique_skill_dir("sanctum-skill-slip").with_extension("zip");
        let file = std::fs::File::create(&path).unwrap();
        {
            let mut writer = ZipWriter::new(file);
            let options = SimpleFileOptions::default();
            writer.start_file("SKILL.md", options).unwrap();
            writer.write_all(b"---\nname: x\ndescription: y\n---\nbody").unwrap();
            writer.start_file("../evil.txt", options).unwrap();
            writer.write_all(b"escape").unwrap();
            writer.finish().unwrap();
        }

        let dest = unique_skill_dir("sanctum-skill-slip-dest");
        let result = read_skill_zip(path.to_str().unwrap(), &dest);
        let _ = std::fs::remove_file(&path);

        let error = result.unwrap_err();
        assert!(error.to_string().contains("非法路径"), "{error}");
        assert!(!dest.exists(), "失败后必须清理半成品目录");
    }

    #[test]
    fn skill_zip_rejects_oversize_entry() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;
        use zip::ZipWriter;

        let path = unique_skill_dir("sanctum-skill-big").with_extension("zip");
        let file = std::fs::File::create(&path).unwrap();
        {
            let mut writer = ZipWriter::new(file);
            let options = SimpleFileOptions::default();
            writer.start_file("SKILL.md", options).unwrap();
            writer.write_all(b"---\nname: x\ndescription: y\n---\nbody").unwrap();
            writer.start_file("big.bin", options).unwrap();
            // 4MiB + 1 字节：超过单文件上限（zip 元数据即可判定，不必真正读入）
            writer
                .write_all(&vec![0u8; SKILL_EXTRACT_MAX_FILE_BYTES as usize + 1])
                .unwrap();
            writer.finish().unwrap();
        }

        let dest = unique_skill_dir("sanctum-skill-big-dest");
        let result = read_skill_zip(path.to_str().unwrap(), &dest);
        let _ = std::fs::remove_file(&path);

        let error = result.unwrap_err();
        assert!(error.to_string().contains("过大"), "{error}");
        assert!(!dest.exists(), "失败后必须清理半成品目录");
    }

    #[test]
    fn read_skill_zip_missing_skill_md_errors() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;
        use zip::ZipWriter;

        let path =
            std::env::temp_dir().join(format!("sanctum-noskill-{}.zip", std::process::id()));
        let file = std::fs::File::create(&path).unwrap();
        {
            let mut writer = ZipWriter::new(file);
            let options = SimpleFileOptions::default();
            writer.start_file("README.txt", options).unwrap();
            writer.write_all(b"no skill here").unwrap();
            writer.finish().unwrap();
        }
        let dest = unique_skill_dir("sanctum-noskill-dest");
        let result = read_skill_zip(path.to_str().unwrap(), &dest);
        let _ = std::fs::remove_file(&path);
        assert!(result.is_err());
        let _ = std::fs::remove_dir_all(&dest);
    }
}
