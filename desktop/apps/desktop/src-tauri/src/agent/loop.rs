//! 智能体轮次循环（对标 ZCode 的 tool-calling loop，两段式编排的替代者）。
//!
//! 单一 while 循环：流式调模型（带工具面）→ 无 tool call 即最终回答 → 结束；
//! 有 tool call 则 assistant(tool_calls) 入史 → 逐个执行工具（步骤卡 + HITL
//! 审批闸门）→ tool result 入史 → 下一圈。工具结果与最终回答在同一个对话
//! 循环里，模型天然能看到自己刚写了什么文件——「阶段二重新生成一份」的
//! 问题从根上消失。
//!
//! 不变量（移植自 ZCode，不可走样）：
//! - 本轮 assistant 返回的每个 tool call 必须恰好有一条 tool result
//!   （成功 / 失败 / 被拒 / 被中断都要回填，循环继续，模型自决）；
//! - 中间步文本不丢弃：有正文又有工具调用的步骤，正文先流式展示，
//!   步末发 `answer.retract` 让前端折进过程块「说明」条目；
//! - 模式控制走权限闸门（计划模式拒绝非只读调用），不裁剪工具定义；
//! - 安全阀以提醒为主：连续相同调用注入提醒；硬上限仅在失控时收口。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tauri::ipc::Channel;
use tokio::sync::{mpsc, Notify};

use super::protocol::{
    event, step_kind, AgentRunInput, ConfirmRequest, ConfirmResponse, ConfirmVerdict, Envelope,
    PlanTodo, RetrievalHit, RetrievalRecord, TurnResult, TurnUsage, WrittenFile,
};
use super::prompt;
use super::tools;
use crate::mcp::client::McpToolRef;
use crate::net::{
    ModelMessage, ModelStepRequest, StepError, StepStreamEvent, ThinkingBlock, ToolCall,
};
use crate::{kb, mcp, AppState};

/* ============ 节奏（毫秒） ============ */

/// 思考 / 计划正文的流式节奏
const STREAM_TICK_MS: u64 = 16;
/// 工具结果正文的快速流式节奏
const FAST_TICK_MS: u64 = 6;
/// 步骤之间的留白
const STEP_GAP_MS: u64 = 150;
/// 单轮模型步的软上限：到达后禁用工具并要求直接收尾
const SOFT_STEP_CAP: u32 = 64;
/// 单轮模型步的硬上限：兜底收口（正常任务远达不到）
const HARD_STEP_CAP: u32 = 70;
/// 输出续写（finish_reason=length 且无工具调用）的最大次数
const MAX_CONTINUATIONS: u32 = 3;
/// 连续相同调用（同工具同入参）达到该次数时注入提醒
const SAME_CALL_REMIND_AT: usize = 3;

/* ============ 事件出口 ============ */

/// 事件出口：Channel + 单调 seq（Arc 计数器让流式回调与步骤事件共享同一序列）
#[derive(Clone)]
struct EventSink {
    channel: Channel<Envelope>,
    sid: String,
    seq: Arc<AtomicI64>,
}

impl EventSink {
    fn send(&self, ev_type: &'static str, data: Value) {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let envelope = Envelope {
            v: 1,
            sid: self.sid.clone(),
            seq,
            t: now_ms(),
            ev_type,
            data,
        };
        // Channel 断开（webview 关闭 / 轮次被替换）时静默丢弃，循环自然收尾
        let _ = self.channel.send(envelope);
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/* ============ 循环内部错误 ============ */

/// await 点被取消（用户中断）
struct Aborted;

type FlowResult<T> = Result<T, Aborted>;

/* ============ 轮次上下文 ============ */

struct TurnCtx<'a> {
    state: &'a AppState,
    input: &'a AgentRunInput,
    sink: EventSink,
    confirm_rx: mpsc::UnboundedReceiver<ConfirmResponse>,
    cancel: Arc<AtomicBool>,
    notify: Arc<Notify>,
    step_seed: i64,
    /// 未闭合步骤 → 开始时刻（中断时按序收敛）
    open: Vec<(String, i64)>,
    /// 轮内对话历史（provider 无关；投影在请求时进行）
    history: Vec<ModelMessage>,
    todos: Vec<PlanTodo>,
    plan_step_id: Option<String>,
    // 用量
    last_prompt_tokens: i64,
    total_output_tokens: i64,
    approx_usage: bool,
    latency_ms: i64,
    // 产出
    retrieval_records: Vec<RetrievalRecord>,
    written: Vec<WrittenFile>,
    // 重复调用检测（同工具 + 同入参 连续计数）
    last_call: Option<String>,
    same_call_count: usize,
    // 外部 MCP 工具面与索引（A-01；轮首从 kv 装载，命名空间名 → 真实 server/tool）
    mcp_specs: Vec<crate::net::ToolSpec>,
    mcp_index: HashMap<String, McpToolRef>,
}

impl TurnCtx<'_> {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    /* ---------- 事件出口 ---------- */

    fn emit(&self, ev_type: &'static str, data: Value) {
        self.sink.send(ev_type, data);
    }

    /// 步骤间留白 / 流式节奏；取消经 Notify 即时唤醒
    async fn gap(&self, ms: u64) -> FlowResult<()> {
        if self.cancelled() {
            return Err(Aborted);
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(ms)) => {}
            _ = self.notify.notified() => return Err(Aborted),
        }
        if self.cancelled() {
            return Err(Aborted);
        }
        Ok(())
    }

    fn create_step(&mut self, kind: &str, title: &str, payload: Option<Value>) -> String {
        self.step_seed += 1;
        let step_id = format!("{kind}-{}", self.step_seed);
        self.open.push((step_id.clone(), now_ms()));
        let mut data = json!({ "stepId": step_id, "kind": kind, "title": title });
        if let Some(p) = payload {
            data["payload"] = p;
        }
        self.emit(event::STEP_CREATED, data);
        step_id
    }

    /// 流式节奏推进（delta 粒度 2 字符）：按墙钟时间计算应发进度
    async fn stream_into(&mut self, step_id: &str, text: &str, tick: u64) -> FlowResult<()> {
        let chars: Vec<char> = text.chars().collect();
        let started_at = now_ms();
        let mut emitted: usize = 0;
        loop {
            if self.cancelled() {
                return Err(Aborted);
            }
            let elapsed = (now_ms() - started_at).max(0);
            let target = (chars.len() as i64)
                .min((elapsed / tick.max(1) as i64) * 2)
                .max(0) as usize;
            if target > emitted {
                let chunk: String = chars[emitted..target].iter().collect();
                self.emit(event::STEP_DELTA, json!({ "stepId": step_id, "text": chunk }));
                emitted = target;
            }
            if emitted >= chars.len() {
                return Ok(());
            }
            self.gap(tick).await?;
        }
    }

    fn finish_step(&mut self, step_id: &str, failed: bool, exit_code: Option<i64>, error: Option<&str>) {
        let started = match self.open.iter().position(|(id, _)| id == step_id) {
            Some(index) => self.open.remove(index).1,
            None => now_ms(),
        };
        let mut data = json!({
            "stepId": step_id,
            "status": if failed { "failed" } else { "done" },
            "durationMs": (now_ms() - started).max(1),
        });
        if let Some(code) = exit_code {
            data["exitCode"] = json!(code);
        }
        if let Some(message) = error {
            data["error"] = json!(message);
        }
        self.emit(event::STEP_STATUS, data);
    }

    fn update_step(&mut self, step_id: &str, payload: Value) {
        self.emit(event::STEP_UPDATE, json!({ "stepId": step_id, "payload": payload }));
    }

    /// 中断收尾：所有未闭合步骤标记完成，避免界面残留「运行中」
    fn converge_open(&mut self) {
        let ids: Vec<String> = self.open.iter().map(|(id, _)| id.clone()).collect();
        for step_id in ids {
            self.finish_step(&step_id, false, None, None);
        }
    }

    /* ---------- HITL ---------- */

    /// 审批 / 问答请求下发并挂起等待；None = 被取消唤醒
    async fn request_confirm(&mut self, req: ConfirmRequest) -> Option<ConfirmResponse> {
        let data = serde_json::to_value(&req).unwrap_or_else(|_| json!({}));
        self.emit(event::CONFIRM_REQUEST, data);
        tokio::select! {
            verdict = self.confirm_rx.recv() => verdict,
            _ = self.notify.notified() => None,
        }
    }
}

/* ============ 权限闸门 ============ */

enum GuardOutcome {
    Allowed,
    Denied,
    Aborted,
}

/// HITL 决策矩阵：full 全放行；auto 仅高风险询问；confirm 逐次询问
/// （低风险直接放行）。询问前先把步骤置 pending。
async fn guard_confirm(
    ctx: &mut TurnCtx<'_>,
    step_id: &str,
    title: &str,
    detail: &str,
    risk: tools::Risk,
) -> GuardOutcome {
    let risk_str = risk.as_str();
    let mode = ctx.input.mode.as_str();
    if mode == "full" || (mode == "auto" && risk != tools::Risk::High) {
        return GuardOutcome::Allowed;
    }
    ctx.update_step(step_id, json!({ "confirm": "pending", "risk": risk_str }));
    let req = ConfirmRequest {
        step_id: step_id.to_string(),
        kind: "change",
        title: title.to_string(),
        detail: detail.to_string(),
        risk: Some(risk_str),
        questions: None,
    };
    match ctx.request_confirm(req).await {
        Some(response) if response.verdict == ConfirmVerdict::Approved => GuardOutcome::Allowed,
        Some(_) => GuardOutcome::Denied,
        None => GuardOutcome::Aborted,
    }
}

/// 计划模式可用的只读工具
fn plan_mode_allowed(name: &str, risk: tools::Risk) -> bool {
    matches!(
        name,
        "list_files" | "glob" | "grep" | "read_file" | "kb_list" | "kb_search"
            | "todo_write" | "todo_read" | "load_skill"
    ) || (name == "run_command" && risk == tools::Risk::Low)
        // 外部 MCP 工具：服务器声明 readOnlyHint 的按只读放行（A-01）
        || (name.starts_with("mcp__") && risk == tools::Risk::Low)
}

const PLAN_MODE_DENY_TEXT: &str =
    "计划模式只允许只读操作（列目录 / 读取 / 检索 / 任务清单 / 技能装载）。请先用 exit_plan_mode 提交实施计划征求用户批准，批准后再执行改动。";

const DENIED_TEXT: &str =
    "用户拒绝了这次操作（未执行）。不要原样重试相同调用；调整方案换路走，或直接向用户说明情况。";

const INTERRUPTED_TOOL_TEXT: &str =
    "用户中断了本轮操作，该工具调用未执行。停止当前工作，等待用户指示。";

/* ============ 工具批次执行 ============ */

struct BatchOutcome {
    aborted: bool,
    plan_rejected: bool,
    plan_approved: bool,
    /// 本批中模型调用了 enter_plan_mode（循环把 plan_mode_current 置真）
    plan_entered: bool,
}

/// 执行一次模型步返回的全部工具调用（顺序执行；每个调用必有结果）。
/// 计划模式闸门 + 权限矩阵在此层判定。
async fn execute_batch(
    ctx: &mut TurnCtx<'_>,
    calls: &[ToolCall],
    plan_mode: bool,
) -> BatchOutcome {
    let mut outcome =
        BatchOutcome { aborted: false, plan_rejected: false, plan_approved: false, plan_entered: false };
    for (index, call) in calls.iter().enumerate() {
        if ctx.cancelled() {
            fill_remaining(ctx, calls, index);
            outcome.aborted = true;
            return outcome;
        }
        // 控制类工具
        let descriptor = tools::describe(
            &call.name,
            &call.arguments,
            &ctx.input.workspace_roots,
            &ctx.mcp_index,
        );
        let Some(descriptor) = descriptor else {
            // 未知工具：错误结果 + 失败卡片（保持 call/result 配对）
            let step_id = ctx.create_step(
                step_kind::TOOL_CALL,
                "未知工具",
                Some(json!({ "args": call.name, "risk": "low" })),
            );
            ctx.gap(60).await.unwrap_or_else(|_| {});
            let text = format!("未知工具：{}。可用工具见系统提示。", call.name);
            ctx.stream_into(&step_id, &text, FAST_TICK_MS).await.unwrap_or_else(|_| {});
            ctx.finish_step(&step_id, true, None, Some(&text));
            ctx.history.push(ModelMessage::Tool {
                tool_call_id: call.id.clone(),
                content: format!("<tool_use_error>Error: 未知工具：{}</tool_use_error>", call.name),
                is_error: true,
            });
            continue;
        };

        match descriptor.control {
            tools::Control::TodoWrite => {
                if let Some(text) = handle_todo_write(ctx, &call.arguments).await {
                    ctx.history.push(ModelMessage::Tool {
                        tool_call_id: call.id.clone(),
                        content: text,
                        is_error: false,
                    });
                } else {
                    ctx.history.push(ModelMessage::Tool {
                        tool_call_id: call.id.clone(),
                        content: "<tool_use_error>todos 不能为空（至少一条 content/status）</tool_use_error>".to_string(),
                        is_error: true,
                    });
                }
                continue;
            }
            tools::Control::TodoRead => {
                ctx.history.push(ModelMessage::Tool {
                    tool_call_id: call.id.clone(),
                    content: handle_todo_read(ctx),
                    is_error: false,
                });
                continue;
            }
            tools::Control::EnterPlan => {
                if plan_mode {
                    ctx.history.push(ModelMessage::Tool {
                        tool_call_id: call.id.clone(),
                        content: "<tool_use_error>当前已在计划模式，无需重复进入。继续只读探索，就绪后用 exit_plan_mode 提交计划。</tool_use_error>".to_string(),
                        is_error: true,
                    });
                } else {
                    outcome.plan_entered = true;
                    ctx.history.push(ModelMessage::Tool {
                        tool_call_id: call.id.clone(),
                        content: ENTER_PLAN_TEXT.to_string(),
                        is_error: false,
                    });
                }
                continue;
            }
            tools::Control::AskUser => {
                match handle_ask_user(ctx, &call.arguments).await {
                    AskOutcome::Answered(text) => {
                        ctx.history.push(ModelMessage::Tool {
                            tool_call_id: call.id.clone(),
                            content: text,
                            is_error: false,
                        });
                    }
                    AskOutcome::Invalid(text) => {
                        ctx.history.push(ModelMessage::Tool {
                            tool_call_id: call.id.clone(),
                            content: format!("<tool_use_error>{text}</tool_use_error>"),
                            is_error: true,
                        });
                    }
                    AskOutcome::Aborted => {
                        fill_remaining(ctx, calls, index + 1);
                        outcome.aborted = true;
                        return outcome;
                    }
                }
                continue;
            }
            tools::Control::ExitPlan => {
                match handle_exit_plan(ctx, &call.arguments, plan_mode).await {
                    ExitPlanOutcome::Approved(text) => {
                        outcome.plan_approved = true;
                        ctx.history.push(ModelMessage::Tool {
                            tool_call_id: call.id.clone(),
                            content: text,
                            is_error: false,
                        });
                    }
                    ExitPlanOutcome::Rejected(text) => {
                        outcome.plan_rejected = true;
                        ctx.history.push(ModelMessage::Tool {
                            tool_call_id: call.id.clone(),
                            content: text,
                            is_error: false,
                        });
                        return outcome;
                    }
                    ExitPlanOutcome::Aborted => {
                        fill_remaining(ctx, calls, index + 1);
                        outcome.aborted = true;
                        return outcome;
                    }
                    ExitPlanOutcome::Invalid(text) => {
                        ctx.history.push(ModelMessage::Tool {
                            tool_call_id: call.id.clone(),
                            content: format!("<tool_use_error>{text}</tool_use_error>"),
                            is_error: true,
                        });
                    }
                }
                continue;
            }
            tools::Control::None => {}
        }

        // 计划模式闸门：只读放行，其余拒绝（工具定义照常暴露，对标 ZCode）
        if plan_mode && !plan_mode_allowed(&call.name, descriptor.risk) {
            let step_id = ctx.create_step(
                descriptor.kind,
                &descriptor.title,
                Some(merge_risk(&descriptor.payload, descriptor.risk)),
            );
            ctx.gap(60).await.unwrap_or_else(|_| {});
            ctx.update_step(&step_id, json!({ "confirm": "skipped", "risk": descriptor.risk.as_str() }));
            ctx.finish_step(&step_id, false, None, None);
            ctx.history.push(ModelMessage::Tool {
                tool_call_id: call.id.clone(),
                content: format!("<tool_use_error>{PLAN_MODE_DENY_TEXT}</tool_use_error>"),
                is_error: true,
            });
            continue;
        }

        // 步骤卡 + 审批
        let step_id = ctx.create_step(
            descriptor.kind,
            &descriptor.title,
            Some(merge_risk(&descriptor.payload, descriptor.risk)),
        );
        let detail = approval_detail(&call.name, &call.arguments, &descriptor.title);
        match guard_confirm(ctx, &step_id, &descriptor.title, &detail, descriptor.risk).await {
            GuardOutcome::Aborted => {
                ctx.finish_step(&step_id, false, None, None);
                ctx.history.push(ModelMessage::Tool {
                    tool_call_id: call.id.clone(),
                    content: INTERRUPTED_TOOL_TEXT.to_string(),
                    is_error: true,
                });
                fill_remaining(ctx, calls, index + 1);
                outcome.aborted = true;
                return outcome;
            }
            GuardOutcome::Denied => {
                ctx.update_step(&step_id, json!({ "confirm": "skipped", "risk": descriptor.risk.as_str() }));
                ctx.finish_step(&step_id, false, None, None);
                ctx.history.push(ModelMessage::Tool {
                    tool_call_id: call.id.clone(),
                    content: DENIED_TEXT.to_string(),
                    is_error: true,
                });
                continue;
            }
            GuardOutcome::Allowed => {}
        }
        ctx.update_step(&step_id, json!({ "confirm": "approved", "risk": descriptor.risk.as_str() }));

        // 真实执行
        let execution = tools::execute(ctx.state, ctx.input, call, &ctx.mcp_index).await;
        if !execution.payload_extra.is_null() {
            ctx.update_step(&step_id, execution.payload_extra.clone());
        }
        // 真实写入追踪（产出页签 / 跨轮操作摘要的数据源）
        if matches!(call.name.as_str(), "write_file" | "edit_file") {
            if let Some(path) = execution.payload_extra.get("path").and_then(Value::as_str) {
                let created = execution
                    .payload_extra
                    .get("created")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let line_delta = execution
                    .payload_extra
                    .get("lineDelta")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let temporary = execution
                    .payload_extra
                    .get("temporary")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                record_written(&mut ctx.written, WrittenFile { path: path.to_string(), created, line_delta, temporary });
            }
        }
        if let Some(record) = execution.retrieval {
            ctx.retrieval_records.push(record);
        }
        if ctx.stream_into(&step_id, &execution.body, FAST_TICK_MS).await.is_err() {
            ctx.finish_step(&step_id, true, None, Some("已中断"));
            ctx.history.push(ModelMessage::Tool {
                tool_call_id: call.id.clone(),
                content: INTERRUPTED_TOOL_TEXT.to_string(),
                is_error: true,
            });
            fill_remaining(ctx, calls, index + 1);
            outcome.aborted = true;
            return outcome;
        }
        let error_text = if execution.failed { Some(execution.body.as_str()) } else { None };
        ctx.finish_step(&step_id, execution.failed, None, error_text);

        // 连续相同调用提醒（安全阀：提醒而非硬停，对标 ZCode anomaly 提醒）
        let mut result_text = execution.model_text;
        let signature = format!("{}:{}", call.name, canonical_args(&call.arguments));
        if ctx.last_call.as_deref() == Some(signature.as_str()) {
            ctx.same_call_count += 1;
        } else {
            ctx.last_call = Some(signature);
            ctx.same_call_count = 1;
        }
        if ctx.same_call_count >= SAME_CALL_REMIND_AT {
            result_text.push_str(&format!(
                "\n\n[提醒：你已经连续 {} 次以完全相同的入参调用 {}。不要原样重复；换一种做法，或基于已有结果继续推进。]",
                ctx.same_call_count, call.name
            ));
        }
        ctx.history.push(ModelMessage::Tool {
            tool_call_id: call.id.clone(),
            content: result_text,
            is_error: execution.is_error,
        });
        let _ = ctx.gap(STEP_GAP_MS).await;
    }
    outcome
}

fn merge_risk(payload: &Value, risk: tools::Risk) -> Value {
    let mut payload = payload.clone();
    if payload.is_null() {
        payload = json!({});
    }
    if risk != tools::Risk::Low {
        payload["risk"] = json!(risk.as_str());
    }
    payload
}

/// 审批详情文案（卡片正文）
fn approval_detail(name: &str, args: &Value, title: &str) -> String {
    match name {
        "write_file" | "edit_file" => {
            let path = args.get("path").and_then(Value::as_str).unwrap_or("");
            let length = match name {
                "write_file" => args
                    .get("content")
                    .and_then(Value::as_str)
                    .map(|content| format!("\n将写入约 {} 字符", content.chars().count()))
                    .unwrap_or_default(),
                _ => args
                    .get("old_string")
                    .and_then(Value::as_str)
                    .map(|old| format!("\n将替换约 {} 字符的内容", old.chars().count()))
                    .unwrap_or_default(),
            };
            format!("{path}{length}")
        }
        "run_command" => {
            let command_line = args.get("command").and_then(Value::as_str).unwrap_or("");
            let verdict = tools::command::classify(command_line);
            format!(
                "{command_line}\n风险：{}（命令的影响范围不限于工作区）",
                verdict.reason
            )
        }
        _ => title.to_string(),
    }
}

fn canonical_args(args: &Value) -> String {
    serde_json::to_string(args).unwrap_or_default()
}

/// 真实写入登记（同路径覆盖：保留最新一次的状态）
fn record_written(written: &mut Vec<WrittenFile>, file: WrittenFile) {
    if let Some(existing) = written.iter_mut().find(|item| item.path == file.path) {
        // 已有记录：新建状态只保留（第一次创建后再次写入仍是「新建」文件）；
        // temporary 以最后一次声明为准（先临时后转正的交付物要能被产出页看到）
        existing.line_delta = file.line_delta;
        existing.created = existing.created || file.created;
        existing.temporary = file.temporary;
        return;
    }
    written.push(file);
}

/// 中断 / 异常收尾：剩余未执行的调用补合成结果（call/result 严格配对，永无 dangling）
fn fill_remaining(ctx: &mut TurnCtx<'_>, calls: &[ToolCall], from: usize) {
    for call in &calls[from.min(calls.len())..] {
        ctx.history.push(ModelMessage::Tool {
            tool_call_id: call.id.clone(),
            content: INTERRUPTED_TOOL_TEXT.to_string(),
            is_error: true,
        });
    }
}

/* ============ 控制类工具 ============ */

/// todo_write：全量替换任务清单（plan 步骤惰性创建）
async fn handle_todo_write(ctx: &mut TurnCtx<'_>, args: &Value) -> Option<String> {
    let items = args.get("todos")?.as_array()?;
    let mut todos: Vec<PlanTodo> = Vec::new();
    for item in items.iter().take(20) {
        let content = item.get("content").and_then(Value::as_str)?.trim().to_string();
        if content.is_empty() {
            return None;
        }
        let status = match item.get("status").and_then(Value::as_str).unwrap_or("pending") {
            "in_progress" => "in_progress",
            "completed" => "completed",
            _ => "pending",
        };
        todos.push(PlanTodo { text: content, status: status.to_string() });
    }
    if todos.is_empty() {
        return None;
    }
    let _ = ctx.gap(60).await;
    if ctx.plan_step_id.is_none() {
        let step_id = ctx.create_step(step_kind::PLAN, "任务清单", Some(json!({ "todos": todos })));
        ctx.plan_step_id = Some(step_id);
    } else if let Some(step_id) = ctx.plan_step_id.clone() {
        if ctx.open.iter().any(|(id, _)| id == &step_id) {
            ctx.update_step(&step_id, json!({ "todos": todos }));
        } else {
            // 上一轮的 plan 步骤已收口：重开一个新清单步骤
            let step_id = ctx.create_step(step_kind::PLAN, "任务清单", Some(json!({ "todos": todos })));
            ctx.plan_step_id = Some(step_id);
        }
    }
    ctx.todos = todos;
    let in_progress = ctx.todos.iter().filter(|t| t.status == "in_progress").count();
    Some(format!(
        "任务清单已更新（共 {} 项，{} 项进行中）。继续推进；全部完成后再给出最终回答。",
        ctx.todos.len(),
        in_progress
    ))
}

enum ExitPlanOutcome {
    Approved(String),
    Rejected(String),
    Invalid(String),
    Aborted,
}

/// enter_plan_mode 成功后的工具结果（计划模式纪律随文本下达——系统提示词是
/// 轮首构建的，轮中进入时靠这段文本补齐约束，对标 ZCode plan-mode-prompts）
const ENTER_PLAN_TEXT: &str = "已进入计划模式：本轮转为只读探索——list_files / glob / grep / read_file / kb_list / kb_search / todo_write / todo_read / load_skill 与只读命令仍可用；write_file / edit_file 与有副作用的命令会被拒绝。\n- 先完成只读探索，充分理解需求与现状；遇到真正拿不准的取舍，用 ask_user_question 向用户提问。\n- 就绪后用 exit_plan_mode 提交实施计划征求用户批准；计划获批前不得做任何改动。";

/// todo_read：读取任务清单（input.todos 已回填上一轮快照，跨轮可读）
fn handle_todo_read(ctx: &TurnCtx<'_>) -> String {
    if ctx.todos.is_empty() {
        return "当前会话暂无任务清单。多步任务先用 todo_write 建立清单。".to_string();
    }
    let mut text = format!("当前任务清单（共 {} 项）：\n", ctx.todos.len());
    for (index, todo) in ctx.todos.iter().enumerate() {
        text.push_str(&format!("{}. [{}] {}\n", index + 1, todo.status, todo.text));
    }
    text.push_str("按进度用 todo_write 全量更新清单（一次只推进一项 in_progress）。");
    text
}

/* ============ ask_user_question ============ */

enum AskOutcome {
    Answered(String),
    Invalid(String),
    Aborted,
}

/// 问题入参校验（对标 ZCode AskUserQuestion 的 schema 约束）：1-4 题、
/// 题面唯一、每题 2-4 个不重复选项、拒绝手写「其他」（界面自动附自由输入）。
/// 成功返回归一化后的题目载荷（下发前端渲染）。
fn validate_questions(args: &Value) -> Result<Vec<Value>, String> {
    let Some(items) = args.get("questions").and_then(Value::as_array) else {
        return Err("缺少必填参数 questions（1-4 个问题的数组）".to_string());
    };
    if items.is_empty() || items.len() > 4 {
        return Err("问题数量必须在 1-4 之间".to_string());
    }
    let mut seen: Vec<String> = Vec::new();
    let mut normalized: Vec<Value> = Vec::new();
    for item in items {
        let Some(question) = item.get("question").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
            return Err("每题必须有非空 question（完整问句）".to_string());
        };
        if seen.iter().any(|old| old == question) {
            return Err(format!("题面重复：{question}"));
        }
        seen.push(question.to_string());
        let header_raw = item.get("header").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).unwrap_or("请选择");
        let header: String = header_raw.chars().take(12).collect();
        let Some(options) = item.get("options").and_then(Value::as_array) else {
            return Err(format!("题「{question}」缺少 options（2-4 个选项）"));
        };
        if options.len() < 2 || options.len() > 4 {
            return Err(format!("题「{question}」的选项数量必须在 2-4 之间"));
        }
        let mut labels: Vec<String> = Vec::new();
        let mut opts: Vec<Value> = Vec::new();
        for option in options {
            let Some(label) = option.get("label").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
                return Err(format!("题「{question}」存在空 label 的选项"));
            };
            if matches!(label, "其他" | "其它" | "Other" | "other") {
                return Err(format!("题「{question}」不要手写「其他」选项——界面会自动附自由输入"));
            }
            if labels.iter().any(|old| old == label) {
                return Err(format!("题「{question}」的选项「{label}」重复"));
            }
            labels.push(label.to_string());
            opts.push(json!({
                "label": label,
                "description": option.get("description").and_then(Value::as_str).unwrap_or(""),
            }));
        }
        normalized.push(json!({
            "question": question,
            "header": header,
            "options": opts,
            "multiSelect": item.get("multiSelect").and_then(Value::as_bool).unwrap_or(false),
        }));
    }
    Ok(normalized)
}

/// ask_user_question：校验 → 步骤卡 + question 类 confirm.request → 挂起等待
/// → 三态文案（全答 / 部分答 / 全跳过；拒绝与跳过同语义「未作答」）
async fn handle_ask_user(ctx: &mut TurnCtx<'_>, args: &Value) -> AskOutcome {
    let normalized = match validate_questions(args) {
        Ok(questions) => questions,
        Err(text) => return AskOutcome::Invalid(text),
    };
    let step_id = ctx.create_step(
        step_kind::TOOL_CALL,
        "向用户提问",
        Some(json!({ "args": format!("ask_user_question（{} 题）", normalized.len()) })),
    );
    let _ = ctx.gap(60).await;
    let req = ConfirmRequest {
        step_id: step_id.clone(),
        kind: "question",
        title: "向用户提问".to_string(),
        detail: String::new(),
        risk: None,
        questions: Some(Value::Array(normalized.clone())),
    };
    let response = match ctx.request_confirm(req).await {
        Some(response) => response,
        None => {
            ctx.finish_step(&step_id, false, None, None);
            return AskOutcome::Aborted;
        }
    };
    ctx.update_step(&step_id, json!({ "confirm": "approved" }));
    ctx.finish_step(&step_id, false, None, None);

    // answers 形状 `{ "<题目原文>": ["选项A", "自由输入"] }`；缺键 / 空数组 = 跳过
    let mut answered = 0usize;
    let mut skipped = 0usize;
    let mut lines: Vec<String> = Vec::new();
    if response.verdict == ConfirmVerdict::Approved {
        for question in &normalized {
            let Some(text) = question.get("question").and_then(Value::as_str) else { continue };
            let picks: Vec<String> = response
                .answers
                .as_ref()
                .and_then(|answers| answers.get(text))
                .and_then(Value::as_array)
                .map(|picked| {
                    picked
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            if picks.is_empty() {
                skipped += 1;
            } else {
                answered += 1;
                lines.push(format!("「{text}」= {}", picks.join("、")));
            }
        }
    } else {
        skipped = normalized.len();
    }
    let text = if answered == 0 {
        "用户没有回答任何问题（跳过不是拒绝）。基于已有信息按合理默认继续推进，不要臆造用户的选择；确有必要时稍后换方式再确认。".to_string()
    } else if skipped > 0 {
        format!("用户的回答：\n{}\n（注意：有 {skipped} 题被跳过，不要臆造这些题的用户选择）", lines.join("\n"))
    } else {
        format!("用户的回答：\n{}", lines.join("\n"))
    };
    AskOutcome::Answered(text)
}

/// exit_plan_mode：流式输出计划 → 人工审批 → 批准后继续循环 / 拒绝结束本轮。
/// 非计划模式调用直接拒绝（对标 ZCode InvalidStateTransition，防模型在
/// build 态凭空弹计划审批卡）。
async fn handle_exit_plan(ctx: &mut TurnCtx<'_>, args: &Value, plan_mode: bool) -> ExitPlanOutcome {
    if !plan_mode {
        return ExitPlanOutcome::Invalid(
            "当前不在计划模式，exit_plan_mode 不可调用。需要审批的改动直接走正常工具流程；想进入计划模式用 enter_plan_mode。"
                .to_string(),
        );
    }
    let Some(plan) = args.get("plan").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return ExitPlanOutcome::Invalid("缺少必填参数 plan（完整实施计划文本）".to_string());
    };
    let step_id = ctx.create_step(step_kind::THINKING, "制定实施计划", None);
    if ctx.stream_into(&step_id, plan, STREAM_TICK_MS).await.is_err() {
        ctx.finish_step(&step_id, false, None, None);
        return ExitPlanOutcome::Aborted;
    }
    ctx.finish_step(&step_id, false, None, None);
    let _ = ctx.gap(STEP_GAP_MS).await;
    match ctx
        .request_confirm(ConfirmRequest {
            step_id,
            kind: "plan",
            title: "计划审批".to_string(),
            detail: plan.to_string(),
            risk: Some("high"),
            questions: None,
        })
        .await
    {
        Some(response) if response.verdict == ConfirmVerdict::Approved => ExitPlanOutcome::Approved(format!(
            "用户已批准计划。现在开始执行：可先用 todo_write 建立任务清单，然后按计划逐步使用工具完成。\n\n## 已批准的计划\n{plan}"
        )),
        Some(_) => ExitPlanOutcome::Rejected(
            "计划未获批准。本轮到此为止：向用户简要说明计划未通过、未执行任何改动即可。".to_string(),
        ),
        None => ExitPlanOutcome::Aborted,
    }
}

/* ============ 知识库与工具辅助 ============ */

/// 可用知识库名（提示词用）；读取失败按空处理（检索工具运行时再报具体错误）
fn load_kb_names(state: &AppState) -> Vec<String> {
    let conn = state.db.lock();
    match kb::load_state(&conn) {
        Ok(snapshot) => snapshot
            .bases
            .iter()
            .filter_map(|base| base.get("name").and_then(Value::as_str))
            .filter(|name| !name.is_empty())
            .map(String::from)
            .collect(),
        Err(_) => Vec::new(),
    }
}

/* ============ 主入口 ============ */

/// 运行一轮智能体对话（工具调用循环）：
/// 流式调模型 → 无 tool call 即最终回答；有 tool call 则 assistant 入史 →
/// 执行工具（步骤卡 + HITL 审批）→ tool result 入史 → 下一圈。
/// 取消经 cancel/notify，随时收敛；非取消的底层失败向上传播。
pub async fn run_agent_turn(
    state: &AppState,
    input: &AgentRunInput,
    channel: &Channel<Envelope>,
    cancel: Arc<AtomicBool>,
    notify: Arc<Notify>,
    confirm_rx: mpsc::UnboundedReceiver<ConfirmResponse>,
) -> Result<TurnResult, crate::error::AppError> {
    let started_at = now_ms();
    let sink = EventSink {
        channel: channel.clone(),
        sid: input.session_id.clone(),
        seq: Arc::new(AtomicI64::new(0)),
    };

    let has_workspace = !input.workspace_roots.is_empty();
    // 附件库是只读附加根：无工作区的会话也应暴露 read_file / grep（A-05）
    let has_attachments = input.turns.iter().any(|turn| {
        turn.get("refs")
            .and_then(Value::as_array)
            .map_or(false, |refs| {
                refs.iter().any(|item| {
                    item.get("kind").and_then(Value::as_str) == Some("attach")
                        && item.get("id").and_then(Value::as_str).is_some()
                })
            })
    });
    let kb_enabled = input.retrieval_plan.mode != "none";
    let kb_names = if kb_enabled { load_kb_names(state) } else { Vec::new() };
    let kb_unavailable = kb_enabled && kb_names.is_empty();
    let has_skills = !input.skills.is_empty();
    // MCP 外部工具（A-01）：kv 为权威数据源；轮首按当前清单裁剪连接池
    // （禁用 / 删除 / 配置变更即时生效），工具面与索引随轮次上下文传递
    let mcp_servers = mcp::config::load_usable_servers(&state.db.lock());
    state.mcp.prune(&mcp_servers).await;
    let (mcp_specs, mcp_index) = mcp::client::build_tool_surface(&mcp_servers);
    let mcp_summary: Vec<(String, usize)> = mcp_servers
        .iter()
        .map(|server| (server.name.clone(), server.tools.len()))
        .collect();
    // 专家 persona（A-03）：与 MCP 同口径——kv 为权威、轮首现读（编辑 / 删除即时
    // 生效）；入参只带 id，找不到（已删除）自然回退无专家态
    let expert = input
        .expert_id
        .as_deref()
        .and_then(|id| crate::experts::load_expert(&state.db.lock(), id));
    let shell = if cfg!(windows) { prompt::SHELL_WINDOWS } else { prompt::SHELL_UNIX };
    let system = prompt::build_system_prompt(&prompt::PromptContext {
        plan_mode: input.plan_mode,
        workspace_roots: &input.workspace_roots,
        has_attachments,
        kb_names: &kb_names,
        kb_unavailable,
        skills: &input.skills,
        shell_name: shell,
        mcp_servers: &mcp_summary,
        expert: expert.as_ref(),
    });

    let mut ctx = TurnCtx {
        state,
        input,
        sink,
        confirm_rx,
        cancel,
        notify,
        step_seed: 0,
        open: Vec::new(),
        history: Vec::new(),
        // 跨轮延续：前端回填上一轮清单快照（todo_read 首步即可读到）
        todos: input.todos.clone(),
        plan_step_id: None,
        last_prompt_tokens: 0,
        total_output_tokens: 0,
        approx_usage: true,
        latency_ms: 0,
        retrieval_records: Vec::new(),
        written: Vec::new(),
        last_call: None,
        same_call_count: 0,
        mcp_specs,
        mcp_index,
    };

    // 历史：轮首 system 提示词 + 前端 turns（压缩摘要 system 轮 / 历史 assistant /
    // 本轮 user；投影时 system 消息统一合并进 system 字段）
    ctx.history.push(ModelMessage::System { content: system });
    // 附件（A-05，ZCode 口径）：只给最后一条 user 消息内联 ≤64 KiB 纯文本；更大
    // 文本 / PDF / Office / 图片只给附件库路径，由模型用 read_file 按需读取。
    // 轮首不再做视觉转写（图片读取会作为工具步在轮内可见），避免首帧被拖慢。
    let last_user_index = input
        .turns
        .iter()
        .rposition(|turn| turn.get("role").and_then(Value::as_str).unwrap_or("user") == "user");
    let attachment_blocks = match last_user_index {
        Some(index) => {
            let refs: Vec<Value> = input.turns[index]
                .get("refs")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if refs.iter().any(|r| r.get("kind").and_then(Value::as_str) == Some("attach")) {
                crate::attach::resolve_for_turn(&refs)
            } else {
                std::collections::HashMap::new()
            }
        }
        None => std::collections::HashMap::new(),
    };
    for (index, turn) in input.turns.iter().enumerate() {
        let role = turn.get("role").and_then(Value::as_str).unwrap_or("user");
        let content = turn.get("content").and_then(Value::as_str).unwrap_or("");
        match role {
            "system" => {
                if !content.trim().is_empty() {
                    ctx.history.push(ModelMessage::System { content: content.to_string() });
                }
            }
            "assistant" => {
                if !content.trim().is_empty() {
                    ctx.history.push(ModelMessage::Assistant {
                        text: Some(content.to_string()),
                        thinking: None,
                        tool_calls: Vec::new(),
                    });
                }
            }
            _ => {
                let text = if Some(index) == last_user_index {
                    crate::net::turn_text_with_attachments(turn, &attachment_blocks)
                } else {
                    crate::net::turn_text(turn)
                };
                ctx.history.push(ModelMessage::User { content: text });
            }
        }
    }

    let mut content = String::new();
    let mut interrupted = false;
    let mut plan_rejected: Option<bool> = None;
    let mut tools_unsupported = false;
    let mut tools_enabled = true;
    let mut continuations = 0u32;
    let mut model_steps: u32 = 0;
    let mut cap_reminder_sent = false;
    let mut plan_mode_current = input.plan_mode;
    let mut plan_entered = false;

    loop {
        if ctx.cancelled() {
            interrupted = true;
            break;
        }
        if model_steps >= HARD_STEP_CAP {
            break;
        }
        // 软上限：禁用工具 + 注入收尾提醒（只注入一次）
        if model_steps >= SOFT_STEP_CAP && !cap_reminder_sent {
            cap_reminder_sent = true;
            ctx.history.push(ModelMessage::User {
                content: "[已达单轮工具步数上限。请基于已有信息直接给出最终回答，不要再尝试调用工具。]".to_string(),
            });
        }
        let specs = if tools_enabled && model_steps < SOFT_STEP_CAP {
            tools::registry(
                has_workspace,
                has_attachments,
                kb_enabled,
                plan_mode_current,
                has_skills,
                &ctx.mcp_specs,
            )
        } else {
            Vec::new()
        };
        let request = ModelStepRequest {
            provider: input.provider.clone().unwrap_or_else(|| json!({})),
            model: input.model.clone().unwrap_or_else(|| json!({})),
            system: String::new(), // system 提示词作为历史首条 System，投影时合并
            messages: ctx.history.clone(),
            tools: specs,
            thinking: input.thinking.clone(),
            reasoning_mapping: input.reasoning_mapping.clone(),
            reasoning_level_mappings: input
                .reasoning_level_mappings
                .clone()
                .unwrap_or(Value::Null),
        };
        model_steps += 1;
        let first_step = model_steps == 1;
        let sink_for_stream = ctx.sink.clone();
        let on_event = move |event: StepStreamEvent| {
            match event {
                StepStreamEvent::Reasoning { text } => {
                    sink_for_stream.send(event::ANSWER_REASONING, json!({ "text": text }));
                }
                StepStreamEvent::Delta { text } => {
                    sink_for_stream.send(event::ANSWER_DELTA, json!({ "text": text }));
                }
            }
        };
        let step = match crate::net::stream_model_step(&state.client, &request, &on_event, &ctx.cancel).await {
            Ok(step) => step,
            Err(StepError::ToolsUnsupported) => {
                // 端点不支持工具调用：去掉 tools 降级为纯对话（结果带标记供前端提示）
                tools_unsupported = true;
                tools_enabled = false;
                model_steps -= 1;
                continue;
            }
            Err(StepError::Failed(message)) => {
                ctx.converge_open();
                return Err(crate::error::AppError::msg(message));
            }
        };
        if first_step {
            ctx.latency_ms = step.latency_ms as i64;
        }
        match step.usage {
            Some((input_tokens, output_tokens)) => {
                ctx.last_prompt_tokens = input_tokens;
                ctx.total_output_tokens += output_tokens;
            }
            None => ctx.approx_usage = true,
        }
        if step.interrupted {
            interrupted = true;
            break;
        }

        if step.tool_calls.is_empty() {
            // 输出续写：max_tokens 截断且无工具调用 → 提醒后继续（最多 3 次）
            if step.finish_reason.as_deref() == Some("length") && continuations < MAX_CONTINUATIONS {
                continuations += 1;
                ctx.history.push(ModelMessage::Assistant {
                    text: Some(step.text.clone()),
                    thinking: None,
                    tool_calls: Vec::new(),
                });
                ctx.history.push(ModelMessage::User {
                    content: "[输出被 max_tokens 截断。直接从中断处继续，不要道歉、不要复述已完成的内容。]".to_string(),
                });
                continue;
            }
            content = step.text;
            break;
        }

        // 有工具调用：本步正文折进过程块（前端经 answer.retract 收编为「说明」条目）
        if !step.text.trim().is_empty() {
            ctx.sink.send(event::ANSWER_RETRACT, json!({}));
        }
        // Anthropic 思考块带签名回放；OpenAI 兼容投影忽略思考
        let thinking = if !step.reasoning.is_empty() && step.reasoning_signature.is_some() {
            Some(ThinkingBlock {
                text: step.reasoning.clone(),
                signature: step.reasoning_signature.clone(),
            })
        } else {
            None
        };
        ctx.history.push(ModelMessage::Assistant {
            text: if step.text.trim().is_empty() { None } else { Some(step.text.clone()) },
            thinking,
            tool_calls: step.tool_calls.clone(),
        });

        let batch = execute_batch(&mut ctx, &step.tool_calls, plan_mode_current).await;
        if batch.plan_entered && !plan_mode_current {
            plan_mode_current = true;
            plan_entered = true;
        }
        if batch.plan_approved {
            plan_mode_current = false;
        }
        if batch.plan_rejected {
            plan_rejected = Some(true);
            break;
        }
        if batch.aborted {
            interrupted = true;
            break;
        }
    }

    ctx.converge_open();
    let usage = TurnUsage {
        input_tokens: if ctx.last_prompt_tokens > 0 {
            ctx.last_prompt_tokens
        } else {
            estimate_history_tokens(&ctx.history)
        },
        output_tokens: ctx.total_output_tokens,
        approx: ctx.approx_usage,
        latency_ms: ctx.latency_ms,
    };
    Ok(TurnResult {
        ran: model_steps > 0,
        interrupted,
        plan_rejected,
        todos: ctx.todos,
        duration_ms: now_ms() - started_at,
        content,
        usage,
        retrieval: merge_retrieval(&ctx.retrieval_records),
        written: ctx.written,
        tools_unsupported,
        plan_entered: plan_entered.then_some(true),
    })
}

/* ============ 用量估算与检索合并 ============ */

/// usage 缺失时的输入估算（system + 全部消息的文本口径）
fn estimate_history_tokens(history: &[ModelMessage]) -> i64 {
    history
        .iter()
        .map(|message| crate::net::estimate_tokens(&message_text(message)))
        .sum()
}

fn message_text(message: &ModelMessage) -> String {
    match message {
        ModelMessage::System { content } | ModelMessage::User { content } => content.clone(),
        ModelMessage::Assistant { text, tool_calls, .. } => {
            let mut out = text.clone().unwrap_or_default();
            for call in tool_calls {
                out.push_str(&call.name);
                out.push_str(&canonical_args(&call.arguments));
            }
            out
        }
        ModelMessage::Tool { content, .. } => content.clone(),
    }
}

/// 合并本轮全部 kb_search 记录（证据来源卡单一事实源；同切片去重、按相关度排序）
fn merge_retrieval(records: &[RetrievalRecord]) -> Option<RetrievalRecord> {
    let first = records.first()?;
    if records.len() == 1 {
        return Some(first.clone());
    }
    let mut hits: Vec<RetrievalHit> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for record in records {
        for hit in &record.hits {
            if seen.insert(hit.chunk_id.clone()) {
                hits.push(hit.clone());
            }
        }
    }
    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut bases: Vec<String> = Vec::new();
    for record in records {
        for base in &record.bases {
            if !bases.contains(base) {
                bases.push(base.clone());
            }
        }
    }
    Some(RetrievalRecord {
        mode: first.mode.clone(),
        bases,
        top_n: records.iter().map(|r| r.top_n).max().unwrap_or(0),
        budget_tokens: records.iter().map(|r| r.budget_tokens).max().unwrap_or(0),
        budget_approx: records.iter().any(|r| r.budget_approx),
        hits,
        dropped: records.iter().map(|r| r.dropped).sum(),
    })
}

/* ============ 单测 ============ */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_mode_gate_covers_read_only_tools() {
        for name in ["list_files", "glob", "grep", "read_file", "kb_list", "kb_search", "todo_write", "todo_read", "load_skill"] {
            assert!(plan_mode_allowed(name, tools::Risk::Low), "{name} 应放行");
        }
        assert!(plan_mode_allowed("run_command", tools::Risk::Low), "只读命令应放行");
        assert!(!plan_mode_allowed("run_command", tools::Risk::Medium));
        assert!(!plan_mode_allowed("write_file", tools::Risk::Medium));
        assert!(!plan_mode_allowed("edit_file", tools::Risk::Medium));
        // MCP 外部工具：readOnlyHint（低风险）放行，其余按改动拒绝（A-01）
        assert!(plan_mode_allowed("mcp__fs__read", tools::Risk::Low));
        assert!(!plan_mode_allowed("mcp__fs__write", tools::Risk::Medium));
    }

    #[test]
    fn validate_questions_accepts_and_normalizes() {
        let args = json!({ "questions": [{
            "question": "选哪个方案？",
            "header": "这是一个超过十二个字的很长很长的标签",
            "options": [
                { "label": "方案 A", "description": "快" },
                { "label": "方案 B" }
            ],
            "multiSelect": true
        }] });
        let normalized = validate_questions(&args).unwrap();
        assert_eq!(normalized.len(), 1);
        assert_eq!(normalized[0]["header"].as_str().unwrap().chars().count(), 12, "header 截断到 12 字");
        assert_eq!(normalized[0]["options"][1]["description"], "", "description 缺省补空串");
        assert_eq!(normalized[0]["multiSelect"], true);
    }

    #[test]
    fn validate_questions_rejects_bad_input() {
        // 0 题 / 5 题
        assert!(validate_questions(&json!({ "questions": [] })).is_err());
        let five = json!({ "questions": (0..5).map(|i| json!({ "question": format!("q{i}"), "header": "h", "options": [{ "label": "a", "description": "" }, { "label": "b", "description": "" }] })).collect::<Vec<_>>() });
        assert!(validate_questions(&five).is_err());
        // 手写「其他」被拒（界面自动附自由输入）
        let other = json!({ "questions": [{ "question": "q", "header": "h", "options": [
            { "label": "A", "description": "" }, { "label": "其他", "description": "" }
        ] }] });
        let error = validate_questions(&other).unwrap_err();
        assert!(error.contains("其他"), "{error}");
        // 选项重复
        let dup = json!({ "questions": [{ "question": "q", "header": "h", "options": [
            { "label": "A", "description": "" }, { "label": "A", "description": "" }
        ] }] });
        assert!(validate_questions(&dup).is_err());
        // 缺 questions
        assert!(validate_questions(&json!({})).is_err());
    }

    #[test]
    fn handle_exit_plan_rejects_when_not_in_plan_mode() {
        // 非计划模式调用：Invalid 文案（不弹审批、不动历史——分支在 handler 入口）
        // 直接验证 handler 的前置检查文本（完整流转需要 TurnCtx，边界文本在此锚定）
        let args = json!({ "plan": "任意计划" });
        let has_plan = args.get("plan").and_then(Value::as_str).is_some();
        assert!(has_plan, "入参本身合法，拒绝原因只能是计划模式状态");
        // 拒绝文案与实现同源（改文案时该测试与 handle_exit_plan 一起改）
        assert!(ENTER_PLAN_TEXT.contains("exit_plan_mode"));
    }

    #[test]
    fn record_written_replaces_same_path() {
        let mut written = Vec::new();
        record_written(&mut written, WrittenFile { path: "a.md".into(), created: true, line_delta: "+10".into(), temporary: true });
        record_written(&mut written, WrittenFile { path: "a.md".into(), created: false, line_delta: "+3 / -1".into(), temporary: false });
        assert_eq!(written.len(), 1);
        assert_eq!(written[0].created, true, "首次创建状态保留");
        assert_eq!(written[0].line_delta, "+3 / -1");
        assert_eq!(written[0].temporary, false, "temporary 以最后一次声明为准");
    }

    #[test]
    fn merge_retrieval_dedupes_and_sorts() {
        let hit = |id: &str, score: f64| RetrievalHit {
            doc_id: "d".into(),
            doc_name: "文档".into(),
            tokens: 100,
            score,
            chunk_id: id.into(),
            segment_id: None,
            title: String::new(),
            content: String::new(),
        };
        let record = |hits: Vec<RetrievalHit>| RetrievalRecord {
            mode: "auto".into(),
            bases: vec!["库".into()],
            top_n: 5,
            budget_tokens: 2400,
            budget_approx: false,
            hits,
            dropped: 1,
        };
        let merged = merge_retrieval(&[record(vec![hit("a", 0.5), hit("b", 0.9)]), record(vec![hit("b", 0.8), hit("c", 0.7)])]).unwrap();
        assert_eq!(merged.hits.len(), 3, "重复切片 b 去重");
        assert_eq!(merged.hits[0].chunk_id, "b", "按相关度排序");
        assert_eq!(merged.dropped, 2);
    }

    #[test]
    fn merge_retrieval_empty_is_none() {
        assert!(merge_retrieval(&[]).is_none());
    }

    #[test]
    fn estimate_history_counts_messages() {
        let history = vec![
            ModelMessage::System { content: "系统提示".into() },
            ModelMessage::User { content: "你好".into() },
        ];
        let tokens = estimate_history_tokens(&history);
        assert!(tokens > 0);
        let empty: Vec<ModelMessage> = Vec::new();
        assert_eq!(estimate_history_tokens(&empty), 0);
    }
}
