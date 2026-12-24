//! 会话控制工具面（B-15，对标 ZCode `packages/session-control`）。
//!
//! 起步三件：
//! - `list_sessions`：按标题子串列出本地会话（id / 标题 / 项目 / 更新 / 状态）；
//! - `send_to_session`：向目标会话投递一条普通 user 消息并让目标开始生成，
//!   异步回执 `accepted/queued + operation {sessionId, commandId}`；忙时排队；
//! - `wait_sessions`：按 operation 等待（`any` / `all`，默认 30s、上限 300s），
//!   完成快照附带目标会话最后一条 assistant 回复。
//!
//! 架构裁决（与 B-24 定时任务一致）：会话 / 消息的唯一权威是前端 store。Rust
//! 不直接跑目标会话，只做「配置 + 工具面 + 请求桥」——工具经 Tauri 事件
//! `session-control-request` 请求渲染层执行，前端经 IPC `session_control_reply`
//! 回包。等待模式照搬 `browser.rs`：oneshot + 超时 + 本轮取消通道。
//!
//! 安全边界：
//! - 门控默认关闭（kv `fangcun-session-control`，设置 → 扩展管理 → 会话控制）；
//! - `send_to_session` 中风险（ZCode 写工具需审批同口径），confirm 档逐次询问；
//! - 目标轮次固定 confirm + 无人值守跳过审批：低风险与项目已允许规则放行，
//!   需审批操作跳过并在 wait 快照标记 `attention`；
//! - `self_wait` 硬拒绝（不能等自己会话的后续轮次）；子代理轮不注册三件工具。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::sync::{oneshot, Notify};

use crate::agent::protocol::AgentRunInput;
use crate::agent::tools::ToolOutcome;
use crate::agent::TurnRuntime;

/// 配置键（与前端 `SESSION_CONTROL_SETTINGS_KEY` 一致）
pub const CONFIG_KEY: &str = "fangcun-session-control";
/// 设置结构版本
pub const CONFIG_VERSION: u64 = 1;
/// Rust → 前端：会话控制请求（全局事件，仿 `browser-navigate`）
pub const SESSION_CONTROL_REQUEST_EVENT: &str = "session-control-request";

/// 单个 prompt 字符上限（ZCode `common.ts` 1..1,000,000）
pub const MAX_PROMPT_CHARS: usize = 1_000_000;
/// list 单页默认 / 上限（ZCode `contract/common.ts` limit 1..200）
pub const DEFAULT_LIST_LIMIT: i64 = 50;
pub const MAX_LIST_LIMIT: i64 = 200;
/// wait 一次最多 operation 数（ZCode observation.ts 1..100）
pub const MAX_WAIT_OPERATIONS: usize = 100;
/// wait 默认 / 上限超时（ZCode 30s / 300s）
pub const DEFAULT_WAIT_TIMEOUT_MS: i64 = 30_000;
pub const MAX_WAIT_TIMEOUT_MS: i64 = 300_000;
/// 回包等待余量：前端在 timeoutMs 到点后才回 `timed_out`
const REPLY_SLACK: Duration = Duration::from_secs(15);
/// send / list 回包等待上限
const SEND_REPLY_TIMEOUT: Duration = Duration::from_secs(60);
const LIST_REPLY_TIMEOUT: Duration = Duration::from_secs(15);
/// 单会话回复截断（wait 文本）
const REPLY_CHARS: usize = 8_000;
/// wait 模型可见文本总上限（对齐 ZCode 32 KiB 结果预算）
const WAIT_TEXT_CHARS: usize = 30_000;
const ABORTED_TEXT: &str =
    "用户中断了本轮操作，会话控制请求已取消（目标会话不会被停止；需要时重新投递）。";
const DISABLED_TEXT: &str =
    "会话控制已在设置中关闭（设置 → 扩展管理 → 会话控制）；本轮未执行会话操作。";

/* ============ 配置 ============ */

/// 前端 设置 → 会话控制 写入的 JSON：`{ version, enabled }`；缺省 / 坏值一律关闭
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SessionControlConfig {
    pub enabled: bool,
}

pub fn load_config(conn: &rusqlite::Connection) -> SessionControlConfig {
    let stored = crate::db::kv_get(conn, CONFIG_KEY).ok().flatten();
    parse_config(stored.as_deref())
}

/// 纯解析（单测锚定）：只有 v1 且 enabled=true 才开启
fn parse_config(raw: Option<&str>) -> SessionControlConfig {
    let value: Value = raw
        .and_then(|stored| serde_json::from_str(stored).ok())
        .unwrap_or(Value::Null);
    let version = value.get("version").and_then(Value::as_u64).unwrap_or(0);
    let enabled = version == CONFIG_VERSION
        && value
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    SessionControlConfig { enabled }
}

/* ============ 请求桥（仿 browser.rs） ============ */

/// 前端 `session_control_reply` 回传的载荷
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlReply {
    pub request_id: String,
    pub ok: bool,
    #[serde(default)]
    pub data: Value,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ControlRequest {
    request_id: String,
    caller_session_id: String,
    op: String,
    payload: Value,
}

/// 主窗口桥：等待前端执行 list / send / wait 并回包
pub struct SessionControlBridge {
    app: OnceLock<AppHandle>,
    waiters: Mutex<HashMap<String, oneshot::Sender<ControlReply>>>,
    seq: AtomicU64,
}

impl Default for SessionControlBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionControlBridge {
    pub fn new() -> Self {
        Self {
            app: OnceLock::new(),
            waiters: Mutex::new(HashMap::new()),
            seq: AtomicU64::new(0),
        }
    }

    /// setup 阶段注入 AppHandle（manage 之前调用）
    pub fn attach(&self, app: AppHandle) {
        let _ = self.app.set(app);
    }

    fn app(&self) -> Result<&AppHandle, String> {
        self.app
            .get()
            .ok_or_else(|| "会话控制桥未初始化（缺少主窗口句柄）".to_string())
    }

    fn next_request_id(&self) -> String {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        format!("session-control-{}-{seq}", std::process::id())
    }

    fn next_command_id(&self) -> String {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        format!("sc-{}-{seq}", std::process::id())
    }

    fn register(&self, request_id: &str) -> oneshot::Receiver<ControlReply> {
        let (tx, rx) = oneshot::channel();
        self.waiters.lock().insert(request_id.to_string(), tx);
        rx
    }

    /// IPC `session_control_reply` 入口：只接受仍在等待的 requestId（重复回传忽略）
    pub fn complete(&self, reply: ControlReply) -> bool {
        let sender = self.waiters.lock().remove(&reply.request_id);
        match sender {
            Some(sender) => {
                let _ = sender.send(reply);
                true
            }
            None => false,
        }
    }

    fn cancel(&self, request_id: &str) {
        self.waiters.lock().remove(request_id);
    }

    /// 发出请求并等待回包；超时 / 本轮中断都会撤销 waiter 并返回可展示错误
    async fn request(
        &self,
        caller_session_id: &str,
        op: &str,
        payload: Value,
        timeout: Duration,
        abort: Option<(Arc<AtomicBool>, Arc<Notify>)>,
    ) -> Result<Value, String> {
        let app = self.app()?.clone();
        let request_id = self.next_request_id();
        let rx = self.register(&request_id);
        let request = ControlRequest {
            request_id: request_id.clone(),
            caller_session_id: caller_session_id.to_string(),
            op: op.to_string(),
            payload,
        };
        if let Err(error) = app.emit(SESSION_CONTROL_REQUEST_EVENT, request) {
            self.cancel(&request_id);
            return Err(format!("无法通知前端执行会话控制：{error}"));
        }
        let reply = match wait_reply(rx, timeout, abort).await {
            Ok(reply) => reply,
            Err(error) => {
                self.cancel(&request_id);
                return Err(error);
            }
        };
        if reply.ok {
            Ok(reply.data)
        } else {
            Err(reply
                .error
                .filter(|message| !message.trim().is_empty())
                .unwrap_or_else(|| "会话控制执行器返回失败（未提供原因）".to_string()))
        }
    }
}

async fn wait_reply(
    rx: oneshot::Receiver<ControlReply>,
    timeout: Duration,
    abort: Option<(Arc<AtomicBool>, Arc<Notify>)>,
) -> Result<ControlReply, String> {
    let timeout_secs = timeout.as_secs();
    let timeout_error = || {
        format!("前端会话控制执行器未响应（{timeout_secs} 秒超时）：请确认应用窗口已打开后重试。")
    };
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    match abort {
        Some((cancel, notify)) => {
            if cancel.load(Ordering::Relaxed) {
                return Err(ABORTED_TEXT.to_string());
            }
            tokio::select! {
                result = rx => result.map_err(|_| "会话控制请求已关闭或未响应；请重试。".to_string()),
                _ = &mut deadline => Err(timeout_error()),
                _ = notify.notified() => Err(ABORTED_TEXT.to_string()),
            }
        }
        None => tokio::select! {
            result = rx => result.map_err(|_| "会话控制请求已关闭或未响应；请重试。".to_string()),
            _ = &mut deadline => Err(timeout_error()),
        },
    }
}

fn current_abort(state: &TurnRuntime, session_id: &str) -> Option<(Arc<AtomicBool>, Arc<Notify>)> {
    let entry = state.agents.lock().get(session_id).cloned();
    entry.map(|entry| (entry.cancel, entry.notify))
}

fn ensure_enabled(state: &TurnRuntime) -> Result<(), ToolOutcome> {
    let enabled = {
        let conn = state.db.lock();
        load_config(&conn).enabled
    };
    if enabled {
        Ok(())
    } else {
        Err(ToolOutcome::error(DISABLED_TEXT))
    }
}

/* ============ 回包类型（前端 camelCase） ============ */

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListReply {
    #[serde(default)]
    sessions: Vec<SessionSummary>,
    #[serde(default)]
    next_cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionSummary {
    session_id: String,
    title: String,
    /// idle / running
    #[serde(default)]
    status: String,
    #[serde(default)]
    updated_label: Option<String>,
    #[serde(default)]
    project_name: Option<String>,
    #[serde(default)]
    current: bool,
    #[serde(default)]
    available_actions: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendReply {
    /// accepted / rejected
    #[serde(default)]
    admission: String,
    /// start_now / queued / none
    #[serde(default)]
    delivery: String,
    operation: WireOperation,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct WireOperation {
    session_id: String,
    command_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WaitReply {
    /// completed / timed_out / unknown
    #[serde(default)]
    status: String,
    #[serde(default)]
    operations: Vec<WaitSnapshot>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WaitSnapshot {
    operation: WireOperation,
    /// unknown / accepted / queued / running / completed / interrupted / failed
    #[serde(default)]
    status: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    attention: Option<Attention>,
    #[serde(default)]
    reply: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attention {
    /// approval / question
    #[serde(default)]
    kind: String,
    #[serde(default)]
    message: String,
}

/* ============ 三件工具 ============ */

/// `list_sessions`：按标题子串列会话（前端内存过滤，DB 镜像不参与）
pub async fn list_sessions_tool(
    state: &TurnRuntime,
    input: &AgentRunInput,
    args: &Value,
) -> ToolOutcome {
    if let Err(outcome) = ensure_enabled(state) {
        return outcome;
    }
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if query
        .as_ref()
        .map_or(false, |value| value.chars().count() > 200)
    {
        return ToolOutcome::error("query 过长（上限 200 字符）");
    }
    let limit = match args.get("limit") {
        None | Some(Value::Null) => DEFAULT_LIST_LIMIT,
        Some(value) => match value.as_i64() {
            Some(limit) if (1..=MAX_LIST_LIMIT).contains(&limit) => limit,
            _ => {
                return ToolOutcome::error(format!(
                    "limit 必须是 1..{MAX_LIST_LIMIT} 的整数（默认 {DEFAULT_LIST_LIMIT}）"
                ))
            }
        },
    };
    let cursor = args
        .get("cursor")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let payload = json!({
        "query": query.clone(),
        "limit": limit,
        "cursor": cursor,
    });
    let data = match state
        .session_control
        .request(
            &input.session_id,
            "list",
            payload,
            LIST_REPLY_TIMEOUT,
            current_abort(state, &input.session_id),
        )
        .await
    {
        Ok(data) => data,
        Err(error) => return ToolOutcome::error(error),
    };
    let reply: ListReply = match serde_json::from_value(data) {
        Ok(reply) => reply,
        Err(error) => return ToolOutcome::error(format!("会话列表回包格式无效：{error}")),
    };
    let body = format!("列出 {} 个会话。", reply.sessions.len());
    let payload = json!({
        "count": reply.sessions.len(),
        "query": query,
    });
    ToolOutcome::simple(render_list(&reply))
        .with_body(body)
        .with_payload(payload)
}

/// `send_to_session`：异步投递（accepted / queued 不等于完成）
pub async fn send_to_session_tool(
    state: &TurnRuntime,
    input: &AgentRunInput,
    args: &Value,
) -> ToolOutcome {
    if let Err(outcome) = ensure_enabled(state) {
        return outcome;
    }
    let session_id = args
        .get("session_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if session_id.is_empty() {
        return ToolOutcome::error(
            "缺少必填参数 session_id（来自 list_sessions；不要从标题或路径推断会话身份）",
        );
    }
    let prompt = args
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if prompt.is_empty() {
        return ToolOutcome::error("缺少必填参数 prompt（发给目标会话的完整消息）");
    }
    if prompt.chars().count() > MAX_PROMPT_CHARS {
        return ToolOutcome::error(format!(
            "prompt 过长（{} 字符，上限 {MAX_PROMPT_CHARS}）",
            prompt.chars().count()
        ));
    }
    let retry_of = args
        .get("retry_of")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if retry_of.map_or(false, |value| value.chars().count() > 200) {
        return ToolOutcome::error("retry_of 过长（上限 200 字符）");
    }
    let command_id = retry_of
        .map(str::to_string)
        .unwrap_or_else(|| state.session_control.next_command_id());
    let payload = json!({
        "commandId": command_id,
        "targetSessionId": session_id,
        "prompt": prompt,
    });
    let data = match state
        .session_control
        .request(
            &input.session_id,
            "send",
            payload,
            SEND_REPLY_TIMEOUT,
            current_abort(state, &input.session_id),
        )
        .await
    {
        Ok(data) => data,
        Err(error) => return ToolOutcome::error(error),
    };
    let reply: SendReply = match serde_json::from_value(data) {
        Ok(reply) => reply,
        Err(error) => return ToolOutcome::error(format!("会话投递回包格式无效：{error}")),
    };
    if reply.admission == "rejected" {
        return ToolOutcome::error(format!(
            "目标会话未接纳消息：{}",
            reply.reason.unwrap_or_else(|| "未知原因".to_string())
        ));
    }
    let title = reply
        .title
        .clone()
        .unwrap_or_else(|| reply.operation.session_id.clone());
    let (text, body) = render_send(&reply, &title);
    let payload = json!({
        "sessionId": reply.operation.session_id,
        "commandId": reply.operation.command_id,
        "admission": reply.admission,
        "delivery": reply.delivery,
    });
    ToolOutcome::simple(text)
        .with_body(body)
        .with_payload(payload)
}

/// `wait_sessions`：按 operation 等待（不是泛等会话空闲）
pub async fn wait_sessions_tool(
    state: &TurnRuntime,
    input: &AgentRunInput,
    args: &Value,
) -> ToolOutcome {
    if let Err(outcome) = ensure_enabled(state) {
        return outcome;
    }
    let request = match parse_wait_args(args, &input.session_id) {
        Ok(request) => request,
        Err(error) => return ToolOutcome::error(error),
    };
    let timeout = Duration::from_millis(request.timeout_ms as u64) + REPLY_SLACK;
    let data = match state
        .session_control
        .request(
            &input.session_id,
            "wait",
            request.payload,
            timeout,
            current_abort(state, &input.session_id),
        )
        .await
    {
        Ok(data) => data,
        Err(error) => return ToolOutcome::error(error),
    };
    let reply: WaitReply = match serde_json::from_value(data) {
        Ok(reply) => reply,
        Err(error) => return ToolOutcome::error(format!("会话等待回包格式无效：{error}")),
    };
    let (text, body) = render_wait(&reply);
    let payload = json!({
        "status": reply.status.clone(),
        "operations": reply
            .operations
            .iter()
            .map(|snapshot| json!({
                "sessionId": snapshot.operation.session_id.clone(),
                "commandId": snapshot.operation.command_id.clone(),
                "status": snapshot.status.clone(),
                "attention": snapshot.attention.is_some(),
            }))
            .collect::<Vec<_>>(),
    });
    ToolOutcome::simple(text)
        .with_body(body)
        .with_payload(payload)
}

/* ============ 参数解析（纯函数，单测锚定） ============ */

#[derive(Debug)]
struct WaitRequest {
    payload: Value,
    timeout_ms: i64,
}

fn parse_wait_args(args: &Value, caller_session_id: &str) -> Result<WaitRequest, String> {
    let items = args
        .get("operations")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            "缺少必填参数 operations（send_to_session 回执里的 operation 对象列表）".to_string()
        })?;
    if items.is_empty() || items.len() > MAX_WAIT_OPERATIONS {
        return Err(format!(
            "operations 必须有 1..{MAX_WAIT_OPERATIONS} 项（当前 {} 项）",
            items.len()
        ));
    }
    let mut operations: Vec<WireOperation> = Vec::with_capacity(items.len());
    for item in items {
        let session_id = item
            .get("session_id")
            .or_else(|| item.get("sessionId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let command_id = item
            .get("command_id")
            .or_else(|| item.get("commandId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if session_id.is_empty() || command_id.is_empty() {
            return Err(
                "operations 的每一项都必须包含 session_id 与 command_id（可把投递回执的 operation 原样传入）"
                    .to_string(),
            );
        }
        if session_id == caller_session_id {
            return Err(
                "不能等待自己会话的后续轮次（self_wait）：请先结束当前轮，或改为等待其它会话。"
                    .to_string(),
            );
        }
        let operation = WireOperation {
            session_id: session_id.to_string(),
            command_id: command_id.to_string(),
        };
        if operations.contains(&operation) {
            return Err("operations 中存在重复的 (session_id, command_id)".to_string());
        }
        operations.push(operation);
    }
    let mode = args
        .get("mode")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if mode != "any" && mode != "all" {
        return Err(
            "mode 必须是 \"any\"（任一完成即返回）或 \"all\"（全部完成才返回）".to_string(),
        );
    }
    let timeout_ms = match args.get("timeout_ms") {
        None | Some(Value::Null) => DEFAULT_WAIT_TIMEOUT_MS,
        Some(value) => match value.as_i64() {
            Some(timeout) if (0..=MAX_WAIT_TIMEOUT_MS).contains(&timeout) => timeout,
            _ => {
                return Err(format!(
                    "timeout_ms 必须是 0..{MAX_WAIT_TIMEOUT_MS} 的整数（默认 {DEFAULT_WAIT_TIMEOUT_MS}；0 只查询当前状态）"
                ))
            }
        },
    };
    let payload = json!({
        "operations": operations
            .iter()
            .map(|operation| json!({
                "sessionId": operation.session_id,
                "commandId": operation.command_id,
            }))
            .collect::<Vec<_>>(),
        "mode": mode,
        "timeoutMs": timeout_ms,
    });
    Ok(WaitRequest {
        payload,
        timeout_ms,
    })
}

/* ============ 渲染（纯函数，单测锚定） ============ */

fn render_list(reply: &ListReply) -> String {
    let mut lines = Vec::new();
    if reply.sessions.is_empty() {
        lines.push("没有匹配的会话。".to_string());
    } else {
        lines.push(format!(
            "会话列表（本页 {} 个，按最近更新排序）：",
            reply.sessions.len()
        ));
        for session in &reply.sessions {
            let status = if session.status == "running" {
                "生成中"
            } else {
                "空闲"
            };
            let project = session
                .project_name
                .as_deref()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or("未关联");
            let updated = session
                .updated_label
                .as_deref()
                .filter(|label| !label.trim().is_empty())
                .unwrap_or("-");
            let current = if session.current {
                "｜当前会话"
            } else {
                ""
            };
            let actions = if session.available_actions.is_empty() {
                String::new()
            } else {
                format!("｜可用：{}", session.available_actions.join("、"))
            };
            lines.push(format!(
                "- {}｜「{}」｜项目：{}｜更新：{}｜状态：{}{}{}",
                session.session_id, session.title, project, updated, status, current, actions
            ));
        }
    }
    if let Some(cursor) = &reply.next_cursor {
        lines.push(format!(
            "还有更多会话：把 cursor=\"{cursor}\" 传给 list_sessions 继续翻页。"
        ));
    }
    lines.push("session_id 是投递与等待的唯一身份；不要从标题或路径推断。".to_string());
    lines.join("\n")
}

fn delivery_label(delivery: &str) -> &'static str {
    match delivery {
        "start_now" => "已开始生成",
        "queued" => "目标会话正在生成或并发已满，消息已排队，空闲后自动开始",
        _ => "未投递",
    }
}

fn render_send(reply: &SendReply, title: &str) -> (String, String) {
    let delivery = delivery_label(&reply.delivery);
    let operation = json!({
        "session_id": reply.operation.session_id.clone(),
        "command_id": reply.operation.command_id.clone(),
    });
    let mut lines = vec![format!(
        "已向会话「{}」（{}）投递消息：{}。",
        title, reply.operation.session_id, delivery
    )];
    lines.push(format!("operation：{operation}"));
    lines.push(
        "accepted / queued 只表示已接纳，不代表完成；需要结果就调用 wait_sessions，把上面的 operation 原样放进 operations（mode:\"all\"）。"
            .to_string(),
    );
    lines.push(
        "目标会话以无人值守方式运行：低风险与项目已允许规则放行，需要审批的操作会被跳过（wait 结果会标记 attention）。"
            .to_string(),
    );
    if let Some(reason) = &reply.reason {
        if !reason.trim().is_empty() {
            lines.push(format!("投递说明：{reason}"));
        }
    }
    (
        lines.join("\n"),
        format!(
            "已投递到会话「{}」（{}）。",
            title,
            delivery_label(&reply.delivery)
        ),
    )
}

fn status_label(status: &str) -> &'static str {
    match status {
        "accepted" => "已接纳",
        "queued" => "排队中",
        "running" => "运行中",
        "completed" => "已完成",
        "interrupted" => "已中断",
        "failed" => "失败",
        "unknown" => "观察失效",
        _ => "未知",
    }
}

fn is_terminal(status: &str) -> bool {
    matches!(status, "completed" | "interrupted" | "failed" | "unknown")
}

fn render_wait(reply: &WaitReply) -> (String, String) {
    let total = reply.operations.len();
    let done = reply
        .operations
        .iter()
        .filter(|snapshot| is_terminal(&snapshot.status))
        .count();
    let mut lines = vec![format!(
        "等待结束：{}（{} / {} 个 operation 已结束）。",
        status_label(&reply.status),
        done,
        total
    )];
    let mut attentions: Vec<String> = Vec::new();
    for snapshot in &reply.operations {
        let title = snapshot
            .title
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(&snapshot.operation.session_id);
        lines.push(format!(
            "- 「{}」（{}）｜{}",
            title,
            snapshot.operation.session_id,
            status_label(&snapshot.status)
        ));
        if let Some(reason) = &snapshot.reason {
            if !reason.trim().is_empty() {
                lines.push(format!("  说明：{}", truncate_chars(reason, 500)));
            }
        }
        if let Some(reply_text) = &snapshot.reply {
            let reply_text = reply_text.trim();
            if !reply_text.is_empty() {
                lines.push(format!(
                    "  最后回复：{}",
                    truncate_chars(reply_text, REPLY_CHARS)
                ));
            }
        }
        if let Some(attention) = &snapshot.attention {
            let kind = if attention.kind == "question" {
                "提问"
            } else {
                "审批"
            };
            let message = if attention.message.trim().is_empty() {
                String::new()
            } else {
                format!("：{}", truncate_chars(&attention.message, 200))
            };
            attentions.push(format!("「{title}」{kind}被无人值守跳过{message}"));
        }
    }
    // 结果预算：快照正文可截断，但 attention / 超时提示必须保留（不能被大回复挤掉）
    let mut tail: Vec<String> = Vec::new();
    if !attentions.is_empty() {
        tail.push(format!(
            "注意：{}。目标会话不会等待用户操作，相关步骤已按跳过处理。",
            attentions.join("；")
        ));
    }
    if reply.status == "timed_out" {
        tail.push(
            "仍有 operation 未结束：需要时再调用 wait_sessions（timeout_ms=0 只查询当前状态）；取消等待不会停止目标会话。"
                .to_string(),
        );
    }
    if reply.status == "unknown" {
        tail.push(
            "部分 operation 无法观察（可能已过期或不属于当前会话）；可用 list_sessions 确认后重新投递。"
                .to_string(),
        );
    }
    let tail_text = tail.join("\n");
    let tail_chars = tail_text.chars().count();
    let body_budget = WAIT_TEXT_CHARS.saturating_sub(tail_chars + 1).max(1_000);
    let body = truncate_chars(&lines.join("\n"), body_budget);
    let text = if tail_text.is_empty() {
        body
    } else {
        format!("{body}\n{tail_text}")
    };
    let attention_count = reply
        .operations
        .iter()
        .filter(|snapshot| snapshot.attention.is_some())
        .count();
    let mut body = format!(
        "等待结束：{}（{done}/{total} 已结束）。",
        status_label(&reply.status)
    );
    if attention_count > 0 {
        body.push_str(&format!(
            "另有 {attention_count} 个无人值守跳过的审批 / 提问。"
        ));
    }
    (text, body)
}

fn truncate_chars(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    let mut truncated: String = text.chars().take(max).collect();
    truncated.push_str("…（已截断）");
    truncated
}

/* ============ IPC ============ */

#[tauri::command]
pub fn session_control_reply(
    state: tauri::State<'_, crate::AppState>,
    reply: ControlReply,
) -> Result<(), String> {
    if state.session_control.complete(reply) {
        Ok(())
    } else {
        Err("会话控制请求不存在或已超时".to_string())
    }
}

/* ============ 单测 ============ */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_defaults_to_disabled_and_tolerates_bad_data() {
        assert!(!parse_config(None).enabled);
        assert!(!parse_config(Some("not json")).enabled);
        assert!(!parse_config(Some("{}")).enabled);
        assert!(!parse_config(Some(r#"{"version":0,"enabled":true}"#)).enabled);
        assert!(!parse_config(Some(r#"{"version":1}"#)).enabled);
        assert!(!parse_config(Some(r#"{"version":1,"enabled":false}"#)).enabled);
        assert!(parse_config(Some(r#"{"version":1,"enabled":true}"#)).enabled);
    }

    fn summary(id: &str, title: &str) -> SessionSummary {
        SessionSummary {
            session_id: id.to_string(),
            title: title.to_string(),
            status: "idle".to_string(),
            updated_label: Some("12月23日 17:20".to_string()),
            project_name: Some("方寸阁".to_string()),
            current: false,
            available_actions: vec!["send_to_session".to_string(), "wait_sessions".to_string()],
        }
    }

    #[test]
    fn renders_session_list_with_current_marker_and_cursor() {
        let mut current = summary("s-2", "结论整理");
        current.current = true;
        current.available_actions = vec!["send_to_session".to_string()];
        let reply = ListReply {
            sessions: vec![summary("s-1", "调研"), current],
            next_cursor: Some("offset:2".to_string()),
        };
        let text = render_list(&reply);
        assert!(text.contains("本页 2 个"), "{text}");
        assert!(text.contains("s-1｜「调研」｜项目：方寸阁"), "{text}");
        assert!(text.contains("s-2"), "{text}");
        assert!(text.contains("当前会话"), "{text}");
        assert!(text.contains("cursor=\"offset:2\""), "{text}");
        assert!(text.contains("不要从标题或路径推断"), "{text}");
    }

    #[test]
    fn renders_send_receipt_with_operation_and_queued_delivery() {
        let reply = SendReply {
            admission: "accepted".to_string(),
            delivery: "queued".to_string(),
            operation: WireOperation {
                session_id: "s-b".to_string(),
                command_id: "sc-1-9".to_string(),
            },
            title: Some("B 会话".to_string()),
            reason: None,
        };
        let (text, body) = render_send(&reply, "B 会话");
        assert!(text.contains("已向会话「B 会话」（s-b）投递消息"), "{text}");
        assert!(text.contains("已排队"), "{text}");
        assert!(text.contains("\"session_id\":\"s-b\""), "{text}");
        assert!(text.contains("\"command_id\":\"sc-1-9\""), "{text}");
        assert!(text.contains("wait_sessions"), "{text}");
        assert!(text.contains("无人值守"), "{text}");
        assert!(body.contains("已投递"), "{body}");
    }

    #[test]
    fn renders_wait_snapshots_with_reply_and_attention() {
        let reply = WaitReply {
            status: "completed".to_string(),
            operations: vec![
                WaitSnapshot {
                    operation: WireOperation {
                        session_id: "s-b".to_string(),
                        command_id: "sc-1".to_string(),
                    },
                    status: "completed".to_string(),
                    title: Some("B 会话".to_string()),
                    reason: None,
                    attention: Some(Attention {
                        kind: "approval".to_string(),
                        message: "执行命令 npm run build".to_string(),
                    }),
                    reply: Some("结论：……".to_string()),
                },
                WaitSnapshot {
                    operation: WireOperation {
                        session_id: "s-c".to_string(),
                        command_id: "sc-2".to_string(),
                    },
                    status: "running".to_string(),
                    title: None,
                    reason: Some("目标会话仍在生成".to_string()),
                    attention: None,
                    reply: None,
                },
            ],
        };
        let (text, body) = render_wait(&reply);
        assert!(text.contains("已完成（1 / 2"), "{text}");
        assert!(text.contains("「B 会话」（s-b）｜已完成"), "{text}");
        assert!(text.contains("最后回复：结论：……"), "{text}");
        assert!(text.contains("审批被无人值守跳过"), "{text}");
        assert!(text.contains("s-c") && text.contains("运行中"), "{text}");
        assert!(body.contains("1/2"), "{body}");
        assert!(body.contains("1 个无人值守跳过"), "{body}");
    }

    #[test]
    fn wait_args_rejects_self_wait_and_duplicates() {
        let self_wait = json!({
            "operations": [{"session_id": "s-a", "command_id": "sc-1"}],
            "mode": "all"
        });
        let error = parse_wait_args(&self_wait, "s-a").unwrap_err();
        assert!(error.contains("self_wait"), "{error}");

        let duplicate = json!({
            "operations": [
                {"session_id": "s-b", "command_id": "sc-1"},
                {"sessionId": "s-b", "commandId": "sc-1"}
            ],
            "mode": "all"
        });
        let error = parse_wait_args(&duplicate, "s-a").unwrap_err();
        assert!(error.contains("重复"), "{error}");
    }

    #[test]
    fn wait_args_normalizes_timeout_and_operations() {
        let args = json!({
            "operations": [{"sessionId": "s-b", "commandId": "sc-1"}],
            "mode": "any",
            "timeout_ms": 0
        });
        let request = parse_wait_args(&args, "s-a").unwrap();
        assert_eq!(request.timeout_ms, 0);
        assert_eq!(request.payload["mode"], "any");
        assert_eq!(request.payload["timeoutMs"], 0);
        assert_eq!(
            request.payload["operations"][0],
            json!({"sessionId": "s-b", "commandId": "sc-1"})
        );

        let too_long = json!({
            "operations": [{"session_id": "s-b", "command_id": "sc-1"}],
            "mode": "all",
            "timeout_ms": MAX_WAIT_TIMEOUT_MS + 1
        });
        assert!(parse_wait_args(&too_long, "s-a").is_err());
        let missing_mode = json!({
            "operations": [{"session_id": "s-b", "command_id": "sc-1"}]
        });
        assert!(parse_wait_args(&missing_mode, "s-a").is_err());
    }

    #[test]
    fn wire_replies_parse_camel_case() {
        let list: ListReply = serde_json::from_value(json!({
            "sessions": [{
                "sessionId": "s-b",
                "title": "B",
                "status": "idle",
                "updatedLabel": "17:20",
                "projectName": null,
                "current": false,
                "availableActions": ["send_to_session", "wait_sessions"]
            }],
            "nextCursor": null
        }))
        .unwrap();
        assert_eq!(list.sessions[0].session_id, "s-b");

        let send: SendReply = serde_json::from_value(json!({
            "admission": "accepted",
            "delivery": "queued",
            "operation": {"sessionId": "s-b", "commandId": "sc-1"},
            "title": "B"
        }))
        .unwrap();
        assert_eq!(send.operation.command_id, "sc-1");

        let wait: WaitReply = serde_json::from_value(json!({
            "status": "completed",
            "operations": [{
                "operation": {"sessionId": "s-b", "commandId": "sc-1"},
                "status": "completed",
                "title": "B",
                "attention": {"kind": "approval", "message": "执行命令"},
                "reply": "结论"
            }]
        }))
        .unwrap();
        assert_eq!(wait.operations[0].reply.as_deref(), Some("结论"));
        assert_eq!(
            wait.operations[0].attention.as_ref().unwrap().kind,
            "approval"
        );
    }

    #[test]
    fn control_request_wire_shape_is_camel_case() {
        let request = ControlRequest {
            request_id: "req-1".to_string(),
            caller_session_id: "s-a".to_string(),
            op: "list".to_string(),
            payload: json!({"limit": 20}),
        };
        let value = serde_json::to_value(request).unwrap();
        assert_eq!(value["requestId"], "req-1");
        assert_eq!(value["callerSessionId"], "s-a");
        assert_eq!(value["op"], "list");
        assert!(value.get("request_id").is_none());
    }

    #[tokio::test]
    async fn bridge_completes_only_known_requests() {
        let bridge = SessionControlBridge::new();
        let rx = bridge.register("req-1");
        assert!(bridge.complete(ControlReply {
            request_id: "req-1".to_string(),
            ok: true,
            data: json!({"echo": 1}),
            error: None,
        }));
        let reply = rx.await.unwrap();
        assert!(reply.ok);
        assert_eq!(reply.data["echo"], 1);
        assert!(!bridge.complete(ControlReply {
            request_id: "req-1".to_string(),
            ok: true,
            data: Value::Null,
            error: None,
        }));
    }

    #[test]
    fn truncation_keeps_char_boundaries() {
        assert_eq!(truncate_chars("短", 10), "短");
        let long = truncate_chars("一二三四五", 3);
        assert!(long.starts_with("一二三"));
        assert!(long.contains("已截断"));
    }
}
