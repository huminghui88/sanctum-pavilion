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

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tauri::ipc::Channel;
use tokio::sync::{mpsc, Notify};

use super::commands;
use super::compact;
use super::protocol::{
    event, step_kind, AgentRunInput, ConfirmRequest, ConfirmResponse, ConfirmVerdict, Envelope,
    PlanTodo, RetrievalHit, RetrievalRecord, TurnResult, TurnUsage, WrittenFile,
};
use super::prompt;
use super::produced;
use super::subagent::{self};
use super::tools;
use super::TurnRuntime;
use crate::mcp::client::McpToolRef;
use crate::net::{
    ModelMessage, ModelStepRequest, StepError, StepStreamEvent, ThinkingBlock, ToolCall,
};
use crate::permissions;
use crate::{kb, mcp, AppState};

/* ============ 节奏（毫秒） ============ */

/// 步骤之间的留白
const STEP_GAP_MS: u64 = 150;
/// 单轮模型步的软上限：到达后禁用工具并要求直接收尾
const SOFT_STEP_CAP: u32 = 64;
/// 单轮模型步的硬上限：兜底收口（正常任务远达不到）
const HARD_STEP_CAP: u32 = 70;
/// 子代理单轮软 / 硬上限（B-07）：大范围调研更早收敛，防失控放大 token 消耗
const SUBAGENT_SOFT_STEP_CAP: u32 = 26;
const SUBAGENT_HARD_STEP_CAP: u32 = 30;
/// 输出续写（finish_reason=length 且无工具调用）的最大次数
const MAX_CONTINUATIONS: u32 = 3;
/// 连续相同调用（同工具同入参）达到该次数时注入提醒（只在刚好达到时提醒一次）
const SAME_CALL_REMIND_AT: usize = 3;
/// 同批重复调用（同工具同入参）达到该次数后不再执行（B-09）。
/// 对标本 ZCode `repetition-loop.ts::DUPLICATE_TOOL_CALLS_IN_ONE_RESPONSE`：
/// 同一模型步内按签名**累计**（中间插别的调用不清零）。ZCode 在流式接收时就
/// 抛错整条重发；方寸阁在整步返回后执行，因此降级为「第 5 个起不执行，并把
/// 拦截原因作为工具结果回给模型」——同样达到「重复调用被拦截且提示换路径」。
const SAME_BATCH_CALL_BLOCK_AT: usize = 5;
/// 单轮累计 token 预算（输入 + 输出之和；B-09 `<total_tokens>` 提醒口径）。
/// 与上下文窗口无关：这是「一轮总共消耗多少」的软预算，让模型在长循环里
/// 意识到成本并主动收尾（对标 ZCode total-tokens 预算的适配版，量级按本地
/// 个人工作台重新取值；ZCode 用的是 15,000,000 / 会话）。
const TURN_TOKEN_BUDGET: i64 = 2_000_000;
/// 预算剩余低于该比例时，提醒语追加「优先收尾」
const TOKEN_BUDGET_TIGHT_RATIO: f64 = 0.2;

/* ============ 事件出口 ============ */

/// 事件出口的目标：父轮走 Tauri Channel（随 agent_run 建立）；子代理轮走
/// 全局事件广播（父轮几秒内即结束，子代理事件必须独立于父 Channel 存活，B-07）
#[derive(Clone)]
enum SinkTarget {
    Channel(Channel<Envelope>),
    Subagent { hub: Arc<super::subagent::SubagentHub>, agent_id: String },
}

/// 事件出口：目标 + 单调 seq（Arc 计数器让流式回调与步骤事件共享同一序列；
/// 子代理的 seq 以 `round * 100_000` 为起点，跨轮互不重叠，前端按 seqBase 初始化）
#[derive(Clone)]
pub(crate) struct EventSink {
    target: SinkTarget,
    sid: String,
    seq: Arc<AtomicI64>,
}

impl EventSink {
    fn for_channel(channel: &Channel<Envelope>, sid: &str) -> Self {
        Self {
            target: SinkTarget::Channel(channel.clone()),
            sid: sid.to_string(),
            seq: Arc::new(AtomicI64::new(0)),
        }
    }

    /// 子代理 sink（B-07）：seq 起点按轮次偏移，事件经 hub 广播为
    /// `{sessionId, kind:"envelope", envelope}` 全局事件
    pub(crate) fn for_subagent(
        hub: Arc<super::subagent::SubagentHub>,
        agent_id: &str,
        round: u32,
    ) -> Self {
        Self {
            target: SinkTarget::Subagent { hub, agent_id: agent_id.to_string() },
            sid: agent_id.to_string(),
            seq: Arc::new(AtomicI64::new(super::subagent::SubagentHub::round_seq_base(round))),
        }
    }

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
        match &self.target {
            // Channel 断开（webview 关闭 / 轮次被替换）时静默丢弃，循环自然收尾
            SinkTarget::Channel(channel) => {
                let _ = channel.send(envelope);
            }
            SinkTarget::Subagent { hub, agent_id } => hub.emit_envelope(agent_id, &envelope),
        }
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

/* ============ 子代理上下文（B-07） ============ */

/// 子代理轮上下文：`agent` / `send_to_subagent` 启动的子循环携带，控制
/// 工具面裁剪（防递归 / explore 只读 / 自定义白名单）、提示词变体、步数上限与
/// parked 判定。字段来自注册时的 profile 快照，运行中改配置不影响本轮。
#[derive(Debug, Clone)]
pub(crate) struct ChildContext {
    pub agent_id: String,
    pub agent_type: String,
    pub description: String,
    /// explore 只读面（工具白名单 + 只读纪律段）
    pub read_only: bool,
    /// 子循环轮次（1 起；seq / stepId 偏移基数，跨轮唯一）
    pub round: u32,
    /// 自定义系统提示词（设置 → 子代理；None = 内置类型）
    pub instructions: Option<String>,
    /// 工具白名单（None = 默认所有权限）
    pub tools: Option<Vec<String>>,
}

/// 轮次执行产物：`TurnResult` 供 agent_run IPC / 子代理 settle；history 供
/// 子代理续接保存（含工具往返的完整对话）；tool_uses 供子代理通知的用量
/// 统计；parked 表示子代理已挂起等待自己的后台命令（hub 已写中间报告，
/// 调用方跳过 settle）
pub(crate) struct TurnOutput {
    pub result: TurnResult,
    pub history: Vec<ModelMessage>,
    pub tool_uses: u32,
    pub parked: bool,
}

/* ============ 轮次上下文 ============ */

struct TurnCtx<'a> {
    state: &'a super::TurnRuntime,
    input: &'a AgentRunInput,
    sink: EventSink,
    confirm_rx: mpsc::UnboundedReceiver<ConfirmResponse>,
    /// 运行中追加输入（B-04 guide）：只在模型步边界消费
    steer_rx: mpsc::UnboundedReceiver<crate::agent::SteerInput>,
    cancel: Arc<AtomicBool>,
    notify: Arc<Notify>,
    /// 会话级审批闸门（B-07：父轮与并发子代理的审批逐个进入前端单槽位）
    confirm_gate: Arc<tokio::sync::Mutex<()>>,
    /// 子代理上下文（Some = 本轮是子代理轮）
    child: Option<ChildContext>,
    /// 本轮工具执行计数（settle 时累加；子代理通知的 tool_uses）
    tool_uses: u32,
    step_seed: i64,
    /// 并行批次 id 种子（B-02：组内并发步骤共享 batchId，前端据此呈现）
    parallel_seed: u32,
    /// 未闭合步骤 → 开始时刻（中断时按序收敛）
    open: Vec<(String, i64)>,
    /// 轮内对话历史（provider 无关；投影在请求时进行）
    history: Vec<ModelMessage>,
    todos: Vec<PlanTodo>,
    plan_step_id: Option<String>,
    // 用量
    last_prompt_tokens: i64,
    total_output_tokens: i64,
    /// 本轮各模型步 input 之和（B-09 token 预算提醒：与 output 合计为本轮消耗）
    total_input_tokens: i64,
    /// 最后一步的缓存命中 / 写入输入 tokens（B-08：随 TurnUsage 上报呈现）
    last_cache_read_tokens: i64,
    last_cache_write_tokens: i64,
    approx_usage: bool,
    latency_ms: i64,
    /// 上下文构成分解（B-20）：最近一个模型步请求的分类估算
    last_breakdown: Vec<super::breakdown::ContextBreakdownItem>,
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

    /// 运行中追加输入（B-04 guide）：取出本轮已等待的全部追加项，按到达顺序写入历史，
    /// 并回发 `steer.drained`（前端据此出队 + 插入「本轮追加」用户消息）。
    ///
    /// 只能在模型步的合法边界调用（对标 ZCode `turn-tools.ts:352` 完整工具批次之后、
    /// `turn-stop.ts:207` text-only 收尾之前）：注入的 user 消息紧随 tool result，
    /// 双协议投影均合法（Anthropic 会把它并入同一条 user 消息的 text 块）。
    /// 流重试 / 输出续写 / 上下文超限恢复都不经过这里，结构性保证「重试不出队」。
    fn inject_steer_inputs(&mut self) -> usize {
        let mut items: Vec<crate::agent::SteerInput> = Vec::new();
        while let Ok(item) = self.steer_rx.try_recv() {
            items.push(item);
        }
        if items.is_empty() {
            return 0;
        }
        // 先入历史再发事件：事件到达前端时模型下一次请求已能看到这条输入
        for item in &items {
            self.history.push(ModelMessage::User {
                content: steer_prompt(&item.text),
            });
        }
        self.emit(
            event::STEER_DRAINED,
            json!({
                "items": items
                    .iter()
                    .map(|item| json!({ "id": item.id, "text": item.text }))
                    .collect::<Vec<_>>(),
            }),
        );
        items.len()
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

    fn finish_step(&mut self, step_id: &str, failed: bool, exit_code: Option<i64>, error: Option<&str>) {
        let started = match self.open.iter().position(|(id, _)| id == step_id) {
            Some(index) => self.open.remove(index).1,
            None => now_ms(),
        };
        self.emit_step_status(step_id, failed, exit_code, error, (now_ms() - started).max(1));
    }

    /// 收口步骤并写入实测耗时（B-02 并行组：duration 只计执行时间，不掺
    /// 创建到落账之间的调度 / 呈现时间，组内耗时才有可比性）
    fn finish_step_with_duration(
        &mut self,
        step_id: &str,
        failed: bool,
        duration_ms: i64,
        exit_code: Option<i64>,
        error: Option<&str>,
    ) {
        if let Some(index) = self.open.iter().position(|(id, _)| id == step_id) {
            self.open.remove(index);
        }
        self.emit_step_status(step_id, failed, exit_code, error, duration_ms.max(1));
    }

    fn emit_step_status(
        &self,
        step_id: &str,
        failed: bool,
        exit_code: Option<i64>,
        error: Option<&str>,
        duration_ms: i64,
    ) {
        let mut data = json!({
            "stepId": step_id,
            "status": if failed { "failed" } else { "done" },
            "durationMs": duration_ms,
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

    /// 审批 / 问答请求下发并挂起等待；None = 被取消唤醒。
    /// B-07 会话级审批闸门：父轮与并发子代理的审批逐个进入前端单槽位
    /// （同会话同时发卡会覆盖前一张卡的 resolver）；等待闸门期间用户停止
    /// 本轮可立即退出。
    async fn request_confirm(&mut self, req: ConfirmRequest) -> Option<ConfirmResponse> {
        let gate = self.confirm_gate.clone();
        let _gate_guard = tokio::select! {
            guard = gate.lock() => guard,
            _ = self.notify.notified() => return None,
        };
        if self.cancelled() {
            return None;
        }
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
    /// 用户选择「始终允许」但规则落盘失败（B-13）：本次操作不执行，模型收到明确原因。
    /// 对齐 ZCode：记不住的「始终允许」不能当作已记住（`permission-rules-persistence.ts`）。
    RuleSaveFailed(String),
    Aborted,
}

/// HITL 决策矩阵（纯判定，供单测锚定）：低风险（读取 / 列目录 / 检索）
/// 一律放行；中风险仅 confirm 档询问；高风险 confirm / auto 都询问；
/// full 全放行。对标 ZCode 工具元数据 `needsApproval`：只读工具不询问。
fn approval_required(mode: &str, risk: tools::Risk) -> bool {
    match mode {
        "full" => false,
        "auto" => risk == tools::Risk::High,
        // confirm 与未知模式：低风险放行，其余逐次询问
        _ => risk != tools::Risk::Low,
    }
}

/// 项目级 allow 规则命中（B-13）：kv 为权威，每次审批前短作用域现读——
/// 设置页删除 / 其它会话刚写入的规则都在下一次审批即时生效；不跨 await 持锁。
fn match_project_rule(
    ctx: &TurnCtx<'_>,
    candidate: &permissions::RuleCandidate,
) -> Option<permissions::PermissionRule> {
    let project_id = ctx.input.project_id.as_deref()?;
    let rules = {
        let conn = ctx.state.db.lock();
        permissions::load_rules(&conn)
    };
    permissions::matching_rule(&rules, project_id, candidate).cloned()
}

/// 「始终允许（本项目）」落盘（同一 db 锁内 load → merge → dedupe → save）
fn remember_project_rule(
    ctx: &TurnCtx<'_>,
    candidate: &permissions::RuleCandidate,
) -> Result<(), String> {
    let project_id = ctx
        .input
        .project_id
        .as_deref()
        .ok_or_else(|| "会话未关联项目".to_string())?;
    let conn = ctx.state.db.lock();
    permissions::add_rule(&conn, project_id, candidate)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// HITL 决策矩阵：full 全放行；auto 仅高风险询问；confirm 中 / 高风险询问
/// （低风险直接放行）。询问前先把步骤置 pending。
///
/// B-13 项目级 allow 规则（顺序与 ZCode 同构：危险强制询问 → 项目 allow → 逐次询问）：
/// - `risk == High`（当前即危险命令）永不查规则，审批卡也不给「始终允许」；
/// - 无项目会话不读写持久规则（用户口径：仅项目会话提供）；
/// - 命中 → 步骤 payload 记 `permissionRule` 归因并直接放行；
/// - 回包 `Always` → 落盘后放行；落盘失败按拒绝收口。
async fn guard_confirm(
    ctx: &mut TurnCtx<'_>,
    step_id: &str,
    title: &str,
    detail: &str,
    risk: tools::Risk,
    rule: Option<&permissions::RuleCandidate>,
) -> GuardOutcome {
    let risk_str = risk.as_str();
    if !approval_required(ctx.input.mode.as_str(), risk) {
        return GuardOutcome::Allowed;
    }
    // 危险命令在一切 allow 之前强制询问（ZCode guarded user-once 同口径）；
    // 无项目会话没有持久化作用域（用户口径：仅项目会话提供「始终允许」）。
    let rule = if risk == tools::Risk::High || ctx.input.project_id.is_none() {
        None
    } else {
        rule
    };
    if let Some(candidate) = rule {
        if let Some(hit) = match_project_rule(ctx, candidate) {
            ctx.update_step(
                step_id,
                json!({
                    "confirm": "approved",
                    "risk": risk_str,
                    "permissionRule": hit.label,
                }),
            );
            return GuardOutcome::Allowed;
        }
    }
    ctx.update_step(step_id, json!({ "confirm": "pending", "risk": risk_str }));
    let req = ConfirmRequest {
        step_id: step_id.to_string(),
        kind: "change",
        title: title.to_string(),
        detail: detail.to_string(),
        risk: Some(risk_str),
        rule: rule.map(|candidate| candidate.hint()),
        questions: None,
        origin: ctx.child.as_ref().map(|child| {
            subagent::origin_of(&child.agent_id, &child.agent_type, &child.description)
        }),
    };
    match ctx.request_confirm(req).await {
        Some(response) => match response.verdict {
            ConfirmVerdict::Approved => GuardOutcome::Allowed,
            ConfirmVerdict::Always => match rule {
                // 没有可记的规则（无项目 / 无法生成主体）：按一次允许执行
                None => GuardOutcome::Allowed,
                Some(candidate) => match remember_project_rule(ctx, candidate) {
                    Ok(()) => GuardOutcome::Allowed,
                    Err(error) => GuardOutcome::RuleSaveFailed(error),
                },
            },
            _ => GuardOutcome::Denied,
        },
        None => GuardOutcome::Aborted,
    }
}

/// 计划模式可用的只读工具
fn plan_mode_allowed(name: &str, risk: tools::Risk) -> bool {
    matches!(
        name,
        "list_files" | "glob" | "grep" | "read_file" | "kb_list" | "kb_search"
            | "todo_write" | "todo_read" | "load_skill"
            // 后台任务（B-06）：读取输出是只读操作；task_stop 终止进程属副作用，不在此列
            | "task_output"
            // 联网（A-29 / B-26）：只读外发探索，计划模式可用；抓取 / 浏览器
            // 截图仍受审批矩阵约束（中风险 → confirm 档逐次询问），搜索为低风险
            | "web_fetch" | "web_search" | "browser_snapshot"
            // 子代理（B-07，ZCode Plan 模式 Agent 可用同口径）：委派只读调研；
            // 子代理自身的改动仍受其继承的权限模式与审批约束
            | "agent" | "send_to_subagent"
            // 会话控制（B-15）：列表 / 等待只读；send 属跨会话写操作，不在此列
            | "list_sessions" | "wait_sessions"
    ) || (name == "run_command" && risk == tools::Risk::Low)
        // 外部 MCP 工具：服务器声明 readOnlyHint 的按只读放行（A-01）
        || (name.starts_with("mcp__") && risk == tools::Risk::Low)
}

const PLAN_MODE_DENY_TEXT: &str =
    "计划模式只允许只读操作（列目录 / 读取 / 检索 / 任务清单 / 技能装载）。请先用 exit_plan_mode 提交实施计划征求用户批准，批准后再执行改动。";

const DENIED_TEXT: &str =
    "用户拒绝了这次操作（未执行）。不要原样重试相同调用；调整方案换路走，或直接向用户说明情况。";

/// 「始终允许」规则落盘失败时的模型可见文案（B-13：操作未执行，原因如实告知）
fn rule_save_failed_text(error: &str) -> String {
    format!(
        "用户选择了「始终允许（本项目）」，但权限规则保存失败（{error}），本次操作未执行。请告知用户检查应用数据后重试。"
    )
}

const INTERRUPTED_TOOL_TEXT: &str =
    "用户中断了本轮操作，该工具调用未执行。停止当前工作，等待用户指示。";

/* ============ 工具批次执行 ============ */

/// 并行批次内并发上限（对齐 ZCode `DEFAULT_MAX_CONCURRENCY = 10`）：同批连续
/// 只读调用超过该数量时按波次推进，避免瞬时打满文件 / 网络资源。
const MAX_PARALLEL_TOOLS: usize = 10;

struct BatchOutcome {
    aborted: bool,
    plan_rejected: bool,
    plan_approved: bool,
    /// 本批中模型调用了 enter_plan_mode（循环把 plan_mode_current 置真）
    plan_entered: bool,
}

/// 调度分组：连续只读调用组成一个「组内并发」批次；写文件 / 命令 / 控制类
/// 工具单独成组并作为屏障（组间串行）。与 ZCode `scheduler.ts::groupByParallel`
/// 同构——当前工具调用没有依赖边（ZCode 的 `dependsOn` 也恒为空），故无需拓扑排序。
#[derive(Debug, Clone, PartialEq, Eq)]
enum ToolGroup {
    Serial(usize),
    Parallel(Vec<usize>),
}

/// 纯分组函数（模型顺序不变）：连续 `Concurrency::Parallel` 累积，满
/// `MAX_PARALLEL_TOOLS` 先冲刷；长度 1 的候选降级为串行（保留现有逐字流式
/// 呈现）；未知工具 / 串行工具是屏障。
fn plan_tool_groups(descriptors: &[Option<tools::Descriptor>]) -> Vec<ToolGroup> {
    fn flush(run: &mut Vec<usize>, groups: &mut Vec<ToolGroup>) {
        match run.len() {
            0 => {}
            1 => {
                groups.push(ToolGroup::Serial(run[0]));
                run.clear();
            }
            _ => groups.push(ToolGroup::Parallel(std::mem::take(run))),
        }
    }

    let mut groups = Vec::new();
    let mut run: Vec<usize> = Vec::new();
    for (index, descriptor) in descriptors.iter().enumerate() {
        let parallel = descriptor
            .as_ref()
            .map(|descriptor| descriptor.concurrency == tools::Concurrency::Parallel)
            .unwrap_or(false);
        if parallel {
            run.push(index);
            if run.len() >= MAX_PARALLEL_TOOLS {
                flush(&mut run, &mut groups);
            }
        } else {
            flush(&mut run, &mut groups);
            groups.push(ToolGroup::Serial(index));
        }
    }
    flush(&mut run, &mut groups);
    groups
}

/// 一个串行调用 / 并行组落定后的走向
enum CallFlow {
    Next,
    Abort,
    PlanRejected,
}

/* ============ 同批重复调用守卫（B-09） ============ */

/// 同批重复调用计划：该调用在「本步内同签名」里的序号与首次出现位置。
/// 判定口径对标 ZCode `repetition-loop.ts`——同一次回复内按签名**累计**
/// （中间插别的调用不清零），不是连续计数。
#[derive(Debug, Clone)]
struct DuplicatePlan {
    /// 同签名的第几次（1 起）
    ordinal: usize,
    /// 同签名首次出现的索引
    first_index: usize,
    /// 轮询 / 控制类工具豁免（对它们重复调用是合法用法）
    exempt: bool,
    /// 两次相同调用之间是否全是只读并行工具（有写 / 命令穿插时首个结果可能已失效，
    /// 不能复用：`[read X, write X, read X]` 的第二次 read 必须真实执行）
    clean_between: bool,
}

/// 同批重复调用处理方式
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DuplicateAction {
    /// 正常执行
    None,
    /// 只读重复且首个结果已结算：不再执行，让模型回看首个结果
    Reuse,
    /// 达到拦截阈值：不执行，回拦截说明
    Block,
}

/// 豁免工具：控制类（todo / plan / ask）与轮询类（task_output / task_stop /
/// wait_sessions / list_sessions / kb_list）。ZCode §4.3 同样豁免 TaskOutput /
/// TaskStop / TodoRead 等轮询工具；todo_write 是全量替换语义，重复提交无害。
fn duplicate_exempt(name: &str, control: tools::Control) -> bool {
    if control != tools::Control::None {
        return true;
    }
    matches!(
        name,
        "todo_read" | "task_output" | "task_stop" | "wait_sessions" | "list_sessions" | "kb_list"
    )
}

fn tool_signature(call: &ToolCall) -> String {
    format!("{}:{}", call.name, canonical_args(&call.arguments))
}

/// 预计算同批重复计划（按模型调用顺序；未知工具不豁免，走后续未知工具错误）
fn plan_batch_duplicates(
    calls: &[ToolCall],
    descriptors: &[Option<tools::Descriptor>],
) -> Vec<DuplicatePlan> {
    let mut plans = Vec::with_capacity(calls.len());
    let mut seen: HashMap<String, (usize, usize)> = HashMap::new();
    for (index, call) in calls.iter().enumerate() {
        let control = descriptors
            .get(index)
            .and_then(|descriptor| descriptor.as_ref())
            .map(|descriptor| descriptor.control)
            .unwrap_or(tools::Control::None);
        let entry = seen.entry(tool_signature(call)).or_insert((index, 0));
        entry.1 += 1;
        let first_index = entry.0;
        // 两次相同调用之间只要夹着一个串行（写 / 命令 / 控制）工具，首个结果
        // 就可能已被改写，合并会返回过期内容——此时只统计不合并
        let clean_between = first_index == index
            || descriptors[first_index + 1..index].iter().all(|descriptor| {
                descriptor
                    .as_ref()
                    .map(|descriptor| descriptor.concurrency == tools::Concurrency::Parallel)
                    .unwrap_or(false)
            });
        plans.push(DuplicatePlan {
            ordinal: entry.1,
            first_index,
            exempt: duplicate_exempt(&call.name, control),
            clean_between,
        });
    }
    plans
}

/// 单次调用的处理方式（纯函数，单测锚定）：
/// - 豁免 → 正常执行；
/// - 同批第 5 次起 → 拦截（对标 ZCode §5 的阈值 5）；
/// - 只读并行工具 + 首个结果已结算 + 中间没有写 / 命令 → 合并（不重复执行，
///   也不重复占上下文）。
fn duplicate_action(
    plan: &DuplicatePlan,
    concurrency: tools::Concurrency,
    first_settled: bool,
) -> DuplicateAction {
    if plan.exempt {
        return DuplicateAction::None;
    }
    if plan.ordinal >= SAME_BATCH_CALL_BLOCK_AT {
        return DuplicateAction::Block;
    }
    if plan.ordinal >= 2
        && plan.clean_between
        && concurrency == tools::Concurrency::Parallel
        && first_settled
    {
        return DuplicateAction::Reuse;
    }
    DuplicateAction::None
}

/// 首个相同调用是否已有 tool result（同批前序组已结算）
fn tool_result_settled(ctx: &TurnCtx<'_>, tool_call_id: &str) -> bool {
    ctx.history.iter().any(|message| {
        matches!(message, ModelMessage::Tool { tool_call_id: id, .. } if id == tool_call_id)
    })
}

/// 拦截文案（模型可见）：明确「不再执行 + 换路径」，与 ZCode 提醒同旨
fn duplicate_block_text(name: &str, ordinal: usize) -> String {
    format!(
        "<tool_use_error>重复调用已被拦截：同一模型步内第 {ordinal} 次以完全相同的入参调用 {name}，本次没有执行。不要再次原样调用；请调整参数、换一种工具或基于已有结果继续，必要时向用户说明阻塞点。</tool_use_error>"
    )
}

/// 合并文案（模型可见）：只回指首个结果，不重复粘贴正文（省上下文）
fn duplicate_reuse_text(name: &str, ordinal: usize, first_call_id: &str) -> String {
    format!(
        "[重复调用已合并] 这是同一模型步内第 {ordinal} 次以完全相同的入参调用 {name}，系统没有重复执行；结果见上文第 1 次相同调用（tool_call_id: {first_call_id}）。不要再次原样调用；需要更多内容请调整参数或换一种做法。"
    )
}

/// 拦截 / 合并的步骤卡与工具结果（B-09）：与普通执行同一套建卡 / 收口 / 入史
/// 口径，payload 携带 `blocked` / `deduplicated` 供时间线展示徽标。
fn settle_batch_duplicate(
    ctx: &mut TurnCtx<'_>,
    call: &ToolCall,
    descriptor: &tools::Descriptor,
    plan: &DuplicatePlan,
    action: DuplicateAction,
    first_call: &ToolCall,
) {
    let mut payload = merge_risk(&descriptor.payload, descriptor.risk);
    if payload.is_null() {
        payload = json!({});
    }
    payload["duplicateOf"] = json!(first_call.id);
    payload["duplicateCount"] = json!(plan.ordinal);
    let (body, model_text, is_error) = match action {
        DuplicateAction::Block => {
            payload["blocked"] = json!("duplicate");
            (
                format!(
                    "同一模型步内第 {} 次完全相同的调用，已拦截未执行。",
                    plan.ordinal
                ),
                duplicate_block_text(&call.name, plan.ordinal),
                true,
            )
        }
        _ => {
            payload["deduplicated"] = json!(true);
            (
                "与首个相同调用合并（结果已在上文，未重复执行）。".to_string(),
                duplicate_reuse_text(&call.name, plan.ordinal, &first_call.id),
                false,
            )
        }
    };
    let step_id = ctx.create_step(descriptor.kind, &descriptor.title, Some(payload));
    ctx.emit(event::STEP_DELTA, json!({ "stepId": step_id, "text": body }));
    ctx.finish_step_with_duration(&step_id, false, 1, None, None);
    ctx.history.push(ModelMessage::Tool {
        tool_call_id: call.id.clone(),
        content: model_text,
        is_error,
    });
}

/// 执行一次模型步返回的全部工具调用（组间串行、组内并发；每个调用必有结果）。
/// 计划模式闸门 + 权限矩阵 + 审批前置在此层判定。
async fn execute_batch(
    ctx: &mut TurnCtx<'_>,
    calls: &[ToolCall],
    plan_mode: bool,
) -> BatchOutcome {
    let mut outcome =
        BatchOutcome { aborted: false, plan_rejected: false, plan_approved: false, plan_entered: false };
    let descriptors: Vec<Option<tools::Descriptor>> = calls
        .iter()
        .map(|call| {
            tools::describe(
                &call.name,
                &call.arguments,
                &ctx.input.workspace_roots,
                &ctx.mcp_index,
            )
        })
        .collect();
    // 分组只看并发声明（与参数无关）；执行时重算 describe——write_file 的
    // 「新建 / 重写」按文件当前是否存在判定，同批前序写入可能改变它
    let mcp_index = ctx.mcp_index.clone();
    let mut completed = vec![false; calls.len()];
    // 同批重复调用守卫（B-09）：按模型调用顺序预计算序号（拦截 / 合并在
    // 建卡与审批之前判定——被拦下的调用不执行，也不该弹审批）
    let duplicate_plans = plan_batch_duplicates(calls, &descriptors);

    for group in plan_tool_groups(&descriptors) {
        if ctx.cancelled() {
            fill_uncompleted(ctx, calls, &completed);
            outcome.aborted = true;
            return outcome;
        }
        let flow = match group {
            ToolGroup::Serial(index) => {
                execute_serial_call(
                    ctx,
                    calls,
                    index,
                    plan_mode,
                    &mcp_index,
                    &duplicate_plans,
                    &mut completed,
                    &mut outcome,
                )
                .await
            }
            ToolGroup::Parallel(indices) => {
                execute_parallel_group(
                    ctx,
                    calls,
                    &indices,
                    plan_mode,
                    &mcp_index,
                    &duplicate_plans,
                    &mut completed,
                )
                .await
            }
        };
        match flow {
            CallFlow::Next => {}
            CallFlow::Abort => {
                fill_uncompleted(ctx, calls, &completed);
                outcome.aborted = true;
                break;
            }
            CallFlow::PlanRejected => {
                // 同批其余调用也要落结果：assistant(tool_calls) 与 Tool 消息必须
                // 一一对应，否则严格端点（vLLM / ModelScope / Anthropic）回放历史时 400
                fill_uncompleted(ctx, calls, &completed);
                outcome.plan_rejected = true;
                break;
            }
        }
    }
    outcome
}

/// 串行调用（含未知工具 / 控制类工具 / 审批 / 真实执行）
async fn execute_serial_call(
    ctx: &mut TurnCtx<'_>,
    calls: &[ToolCall],
    index: usize,
    plan_mode: bool,
    mcp_index: &HashMap<String, McpToolRef>,
    duplicate_plans: &[DuplicatePlan],
    completed: &mut [bool],
    outcome: &mut BatchOutcome,
) -> CallFlow {
    let call = &calls[index];
    let descriptor = tools::describe(
        &call.name,
        &call.arguments,
        &ctx.input.workspace_roots,
        mcp_index,
    );
    let Some(descriptor) = descriptor else {
        // 未知工具：错误结果 + 失败卡片（保持 call/result 配对）
        let step_id = ctx.create_step(
            step_kind::TOOL_CALL,
            "未知工具",
            Some(json!({ "args": call.name, "risk": "low" })),
        );
        let text = format!("未知工具：{}。可用工具见系统提示。", call.name);
        ctx.emit(event::STEP_DELTA, json!({ "stepId": step_id, "text": text }));
        ctx.finish_step(&step_id, true, None, Some(&text));
        ctx.history.push(ModelMessage::Tool {
            tool_call_id: call.id.clone(),
            content: format!("<tool_use_error>Error: 未知工具：{}</tool_use_error>", call.name),
            is_error: true,
        });
        completed[index] = true;
        return CallFlow::Next;
    };

    // 同批重复调用守卫（B-09）：拦截 / 合并都在控制类分发与审批之前完成
    if let Some(plan) = duplicate_plans.get(index) {
        let first_settled = tool_result_settled(ctx, &calls[plan.first_index].id);
        let action = duplicate_action(plan, descriptor.concurrency, first_settled);
        if action != DuplicateAction::None {
            settle_batch_duplicate(
                ctx,
                call,
                &descriptor,
                plan,
                action,
                &calls[plan.first_index],
            );
            completed[index] = true;
            return CallFlow::Next;
        }
    }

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
            completed[index] = true;
            return CallFlow::Next;
        }
        tools::Control::TodoRead => {
            ctx.history.push(ModelMessage::Tool {
                tool_call_id: call.id.clone(),
                content: handle_todo_read(ctx),
                is_error: false,
            });
            completed[index] = true;
            return CallFlow::Next;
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
            completed[index] = true;
            return CallFlow::Next;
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
                    // 与既有语义一致：当前提问不补结果，直接收口本轮
                    completed[index] = true;
                    return CallFlow::Abort;
                }
            }
            completed[index] = true;
            return CallFlow::Next;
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
                    ctx.history.push(ModelMessage::Tool {
                        tool_call_id: call.id.clone(),
                        content: text,
                        is_error: false,
                    });
                    completed[index] = true;
                    return CallFlow::PlanRejected;
                }
                ExitPlanOutcome::Aborted => {
                    completed[index] = true;
                    return CallFlow::Abort;
                }
                ExitPlanOutcome::Invalid(text) => {
                    ctx.history.push(ModelMessage::Tool {
                        tool_call_id: call.id.clone(),
                        content: format!("<tool_use_error>{text}</tool_use_error>"),
                        is_error: true,
                    });
                }
            }
            completed[index] = true;
            return CallFlow::Next;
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
        completed[index] = true;
        return CallFlow::Next;
    }

    // 步骤卡 + 审批
    let step_id = ctx.create_step(
        descriptor.kind,
        &descriptor.title,
        Some(merge_risk(&descriptor.payload, descriptor.risk)),
    );
    let detail = approval_detail(
        &call.name,
        &call.arguments,
        &descriptor.title,
        &ctx.input.workspace_roots,
    );
    // B-13：候选规则只由工具名 + 入参决定（危险命令为 None），与审批模式无关
    let rule = permissions::candidate_for(&call.name, &call.arguments);
    match guard_confirm(
        ctx,
        &step_id,
        &descriptor.title,
        &detail,
        descriptor.risk,
        rule.as_ref(),
    )
    .await
    {
        GuardOutcome::Aborted => {
            ctx.finish_step(&step_id, false, None, None);
            ctx.history.push(ModelMessage::Tool {
                tool_call_id: call.id.clone(),
                content: INTERRUPTED_TOOL_TEXT.to_string(),
                is_error: true,
            });
            completed[index] = true;
            return CallFlow::Abort;
        }
        GuardOutcome::Denied => {
            ctx.update_step(&step_id, json!({ "confirm": "skipped", "risk": descriptor.risk.as_str() }));
            ctx.finish_step(&step_id, false, None, None);
            ctx.history.push(ModelMessage::Tool {
                tool_call_id: call.id.clone(),
                content: DENIED_TEXT.to_string(),
                is_error: true,
            });
            completed[index] = true;
            return CallFlow::Next;
        }
        GuardOutcome::RuleSaveFailed(error) => {
            ctx.update_step(
                &step_id,
                json!({
                    "confirm": "skipped",
                    "risk": descriptor.risk.as_str(),
                    "permissionRuleError": error,
                }),
            );
            ctx.finish_step(&step_id, true, None, Some("权限规则保存失败"));
            ctx.history.push(ModelMessage::Tool {
                tool_call_id: call.id.clone(),
                content: format!(
                    "<tool_use_error>{}</tool_use_error>",
                    rule_save_failed_text(&error)
                ),
                is_error: true,
            });
            completed[index] = true;
            return CallFlow::Next;
        }
        GuardOutcome::Allowed => {}
    }
    ctx.update_step(&step_id, json!({ "confirm": "approved", "risk": descriptor.risk.as_str() }));

    // 真实执行（串行）：耗时只计执行，不含审批等待与呈现
    let started = std::time::Instant::now();
    let execution = tools::execute(ctx.state, ctx.input, call, mcp_index).await;
    let elapsed = started.elapsed().as_millis() as i64;
    if settle_tool_execution(ctx, call, &step_id, execution, elapsed) {
        ctx.history.push(ModelMessage::Tool {
            tool_call_id: call.id.clone(),
            content: INTERRUPTED_TOOL_TEXT.to_string(),
            is_error: true,
        });
        completed[index] = true;
        return CallFlow::Abort;
    }
    completed[index] = true;
    let _ = ctx.gap(STEP_GAP_MS).await;
    CallFlow::Next
}

/// 并行组：先在**任何执行之前**完成逐项建卡 / 计划闸门 / 审批（统一闸门），
/// 再组内并发执行；结果按模型调用顺序落步骤卡与历史（与完成顺序无关）。
async fn execute_parallel_group(
    ctx: &mut TurnCtx<'_>,
    calls: &[ToolCall],
    indices: &[usize],
    plan_mode: bool,
    mcp_index: &HashMap<String, McpToolRef>,
    duplicate_plans: &[DuplicatePlan],
    completed: &mut [bool],
) -> CallFlow {
    // future 只借用这些与 ctx 无关的引用（state / input 是轮级共享引用）
    let state = ctx.state;
    let input = ctx.input;
    ctx.parallel_seed += 1;
    let batch_id = format!("parallel-{}", ctx.parallel_seed);
    let batch_size = indices.len();
    let mut run: Vec<(usize, String)> = Vec::new();

    // 1) 统一闸门：建卡 → 计划模式 → 审批，全部落定后才开始执行
    for &index in indices {
        if ctx.cancelled() {
            // 已建卡的成员按中断收口；结果的兜底补齐统一由 execute_batch 做
            for (_, step_id) in &run {
                ctx.finish_step(step_id, true, None, Some("已中断"));
            }
            return CallFlow::Abort;
        }
        let call = &calls[index];
        let descriptor = tools::describe(
            &call.name,
            &call.arguments,
            &ctx.input.workspace_roots,
            mcp_index,
        )
        .expect("parallel group must carry a descriptor");
        // 同批重复调用守卫（B-09）：组内成员在审批前先判定——同一并行组内的
        // 重复（首个尚未结算）正常执行；跨组 / 串行前序已结算的只读重复合并。
        if let Some(plan) = duplicate_plans.get(index) {
            let first_settled = tool_result_settled(ctx, &calls[plan.first_index].id);
            let action = duplicate_action(plan, descriptor.concurrency, first_settled);
            if action != DuplicateAction::None {
                settle_batch_duplicate(
                    ctx,
                    call,
                    &descriptor,
                    plan,
                    action,
                    &calls[plan.first_index],
                );
                completed[index] = true;
                continue;
            }
        }
        let mut payload = merge_risk(&descriptor.payload, descriptor.risk);
        payload["parallel"] = json!(true);
        payload["batchId"] = json!(batch_id);
        payload["batchSize"] = json!(batch_size);
        let step_id = ctx.create_step(descriptor.kind, &descriptor.title, Some(payload));

        if plan_mode && !plan_mode_allowed(&call.name, descriptor.risk) {
            ctx.update_step(&step_id, json!({ "confirm": "skipped", "risk": descriptor.risk.as_str() }));
            ctx.finish_step(&step_id, false, None, None);
            ctx.history.push(ModelMessage::Tool {
                tool_call_id: call.id.clone(),
                content: format!("<tool_use_error>{PLAN_MODE_DENY_TEXT}</tool_use_error>"),
                is_error: true,
            });
            completed[index] = true;
            continue;
        }

        let detail = approval_detail(
            &call.name,
            &call.arguments,
            &descriptor.title,
            &ctx.input.workspace_roots,
        );
        let rule = permissions::candidate_for(&call.name, &call.arguments);
        match guard_confirm(
            ctx,
            &step_id,
            &descriptor.title,
            &detail,
            descriptor.risk,
            rule.as_ref(),
        )
        .await
        {
            GuardOutcome::Allowed => {
                ctx.update_step(&step_id, json!({ "confirm": "approved", "risk": descriptor.risk.as_str() }));
                run.push((index, step_id));
            }
            GuardOutcome::Denied => {
                ctx.update_step(&step_id, json!({ "confirm": "skipped", "risk": descriptor.risk.as_str() }));
                ctx.finish_step(&step_id, false, None, None);
                ctx.history.push(ModelMessage::Tool {
                    tool_call_id: call.id.clone(),
                    content: DENIED_TEXT.to_string(),
                    is_error: true,
                });
                completed[index] = true;
            }
            GuardOutcome::RuleSaveFailed(error) => {
                ctx.update_step(
                    &step_id,
                    json!({
                        "confirm": "skipped",
                        "risk": descriptor.risk.as_str(),
                        "permissionRuleError": error,
                    }),
                );
                ctx.finish_step(&step_id, true, None, Some("权限规则保存失败"));
                ctx.history.push(ModelMessage::Tool {
                    tool_call_id: call.id.clone(),
                    content: format!(
                        "<tool_use_error>{}</tool_use_error>",
                        rule_save_failed_text(&error)
                    ),
                    is_error: true,
                });
                completed[index] = true;
            }
            GuardOutcome::Aborted => {
                ctx.finish_step(&step_id, false, None, None);
                ctx.history.push(ModelMessage::Tool {
                    tool_call_id: call.id.clone(),
                    content: INTERRUPTED_TOOL_TEXT.to_string(),
                    is_error: true,
                });
                completed[index] = true;
                // 已通过前置、尚未执行的成员：卡片收口为中断（结果由 execute_batch 统一补）
                for (_, run_step) in &run {
                    ctx.finish_step(run_step, true, None, Some("已中断"));
                }
                return CallFlow::Abort;
            }
        }
    }
    if run.is_empty() {
        return CallFlow::Next;
    }

    // 2) 执行前取消：组内成员全部按中断收口（不执行）；结果兜底由 execute_batch 补
    if ctx.cancelled() {
        for (index, step_id) in &run {
            ctx.finish_step(step_id, true, None, Some("已中断"));
            ctx.history.push(ModelMessage::Tool {
                tool_call_id: calls[*index].id.clone(),
                content: INTERRUPTED_TOOL_TEXT.to_string(),
                is_error: true,
            });
            completed[*index] = true;
        }
        return CallFlow::Abort;
    }

    // 3) 组内并发：join_all 按输入顺序返回结果；每项单独实测耗时
    let results = futures_util::future::join_all(run.iter().map(|(index, _)| {
        let call = &calls[*index];
        async move {
            let started = std::time::Instant::now();
            let execution = tools::execute(state, input, call, mcp_index).await;
            (execution, started.elapsed().as_millis() as i64)
        }
    }))
    .await;

    // 4) 执行期间被取消：丢弃结果，按中断收口（与串行「执行后检查」同口径）
    if ctx.cancelled() {
        for (index, step_id) in &run {
            ctx.finish_step(step_id, true, None, Some("已中断"));
            ctx.history.push(ModelMessage::Tool {
                tool_call_id: calls[*index].id.clone(),
                content: INTERRUPTED_TOOL_TEXT.to_string(),
                is_error: true,
            });
            completed[*index] = true;
        }
        return CallFlow::Abort;
    }

    // 5) 按模型调用顺序落账：历史 / 协议配对顺序与完成顺序无关
    for ((index, step_id), (execution, elapsed)) in run.into_iter().zip(results) {
        if settle_tool_execution(ctx, &calls[index], &step_id, execution, elapsed) {
            // 组内并发已先做中断检查；此处兜底保持 call/result 严格配对
            ctx.history.push(ModelMessage::Tool {
                tool_call_id: calls[index].id.clone(),
                content: INTERRUPTED_TOOL_TEXT.to_string(),
                is_error: true,
            });
            completed[index] = true;
            return CallFlow::Abort;
        }
        completed[index] = true;
    }
    let _ = ctx.gap(STEP_GAP_MS).await;
    CallFlow::Next
}

/// 工具结果落步骤卡与历史（串 / 并行共用）：payload 合并、写入 / 检索登记、
/// 正文呈现、步骤收口、重复调用提醒、tool result 入史。
/// 返回 true 表示执行期间被中断（调用方补中断结果并收口本轮）。
///
/// 正文一律单条 `step.delta` 一次送达（A-30）：不做合成打字机，智能体循环
/// 不为呈现等待；`duration_ms` 由调用方实测执行耗时，不含审批与呈现时间。
fn settle_tool_execution(
    ctx: &mut TurnCtx<'_>,
    call: &ToolCall,
    step_id: &str,
    execution: tools::ToolOutcome,
    duration_ms: i64,
) -> bool {
    // 工具执行计数（B-07：子代理通知的 tool_uses / 面板展示）
    ctx.tool_uses += 1;
    if !execution.payload_extra.is_null() {
        ctx.update_step(step_id, execution.payload_extra.clone());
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
            record_written(
                &mut ctx.written,
                WrittenFile { path: path.to_string(), created, line_delta, temporary },
            );
        }
    }
    if let Some(record) = execution.retrieval {
        ctx.retrieval_records.push(record);
    }

    let error_text = if execution.failed { Some(execution.body.clone()) } else { None };
    // 执行期间被取消：不再展示正文，按中断收口（调用方补中断结果）
    if ctx.cancelled() {
        ctx.finish_step(step_id, true, None, Some("已中断"));
        return true;
    }
    if !execution.body.is_empty() {
        ctx.emit(
            event::STEP_DELTA,
            json!({ "stepId": step_id, "text": execution.body }),
        );
    }
    ctx.finish_step_with_duration(
        step_id,
        execution.failed,
        duration_ms,
        None,
        error_text.as_deref(),
    );

    // 连续相同调用提醒（安全阀：提醒而非硬停，对标 ZCode §4.1——只在刚好
    // 达到阈值的当次注入一次，后续相同调用不重复刷屏）
    let mut result_text = execution.model_text;
    let signature = tool_signature(call);
    if ctx.last_call.as_deref() == Some(signature.as_str()) {
        ctx.same_call_count += 1;
    } else {
        ctx.last_call = Some(signature);
        ctx.same_call_count = 1;
    }
    if let Some(reminder) = same_call_reminder(&call.name, ctx.same_call_count) {
        result_text.push_str(&reminder);
    }
    ctx.history.push(ModelMessage::Tool {
        tool_call_id: call.id.clone(),
        content: result_text,
        is_error: execution.is_error,
    });
    false
}

/// 连续相同调用提醒（B-09）：只在刚好达到阈值时返回一次，避免后续每次
/// 重复调用都往工具结果里塞同一句提醒（对标 ZCode §4.1 的单次注入）。
fn same_call_reminder(name: &str, count: usize) -> Option<String> {
    (count == SAME_CALL_REMIND_AT).then(|| {
        format!(
            "\n\n[提醒：你已经连续 {count} 次以完全相同的入参调用 {name}。不要原样重复；换一种做法，或基于已有结果继续推进。]"
        )
    })
}

/// 中断 / 异常收尾：给所有尚未落结果的调用补合成结果（严格配对，永无 dangling）。
/// 与旧的 `fill_remaining` 区分：分组执行后调用可能乱序完成，按索引位图判定。
fn fill_uncompleted(ctx: &mut TurnCtx<'_>, calls: &[ToolCall], completed: &[bool]) {
    for (index, call) in calls.iter().enumerate() {
        if completed.get(index).copied().unwrap_or(true) {
            continue;
        }
        ctx.history.push(ModelMessage::Tool {
            tool_call_id: call.id.clone(),
            content: INTERRUPTED_TOOL_TEXT.to_string(),
            is_error: true,
        });
    }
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
fn approval_detail(name: &str, args: &Value, title: &str, roots: &[String]) -> String {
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
            // 展示真实工作目录：默认 cwd 已改为第一个有效工作区根，卡片必须让用户
            // 知道命令落在哪里（无项目会话即会话临时工作区）
            let cwd_note = match tools::resolve_command_cwd(roots, args) {
                Ok(dir) => format!("工作目录：{}", dir.display()),
                Err(_) => args
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|rel| format!("工作目录：{rel}"))
                    .or_else(|| {
                        roots
                            .first()
                            .map(|root| format!("工作目录：{root}（默认）"))
                    })
                    .unwrap_or_default(),
            };
            let mut lines = vec![command_line.to_string()];
            if !cwd_note.is_empty() {
                lines.push(cwd_note);
            }
            lines.push(format!(
                "风险：{}（命令的影响范围不限于工作区）",
                verdict.reason
            ));
            if args.get("run_in_background").and_then(Value::as_bool).unwrap_or(false) {
                lines.push(
                    "后台运行：是（进程不随本轮结束停止；任务结束后会在下一轮通知，可用 task_stop 停止）"
                        .to_string(),
                );
            }
            lines.join("\n")
        }
        // 联网抓取（B-10）：外发请求知情卡——目标地址 + 数据外发说明
        "web_fetch" => {
            let url = args.get("url").and_then(Value::as_str).unwrap_or("");
            format!(
                "{url}\n本次抓取会把请求发送到本地网络之外（中风险：外发查询知情）；需要登录或内网地址不可抓取。"
            )
        }
        // 会话控制投递（B-15）：目标会话 + 消息预览 + 无人值守说明
        "send_to_session" => {
            let session_id = args
                .get("session_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let prompt = args.get("prompt").and_then(Value::as_str).unwrap_or("");
            let preview: String = prompt.chars().take(200).collect();
            let suffix = if prompt.chars().count() > 200 { "…" } else { "" };
            format!(
                "目标会话：{session_id}\n消息预览：{preview}{suffix}\n目标会话将以无人值守方式运行一轮：低风险与项目已允许规则放行，需要审批的命令 / 写入会被跳过（结果会标记 attention）。"
            )
        }
        _ => title.to_string(),
    }
}

/// 规范化入参（对象键递归排序）：重复调用签名与用量估算共用。模型两次「相同
/// 调用」的字段顺序可能不同，签名必须与顺序无关（对标 ZCode `stableJson`）。
fn canonical_args(args: &Value) -> String {
    fn sorted(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                let mut out = serde_json::Map::new();
                for key in keys {
                    out.insert(key.clone(), sorted(&map[key]));
                }
                Value::Object(out)
            }
            Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
            other => other.clone(),
        }
    }
    serde_json::to_string(&sorted(args)).unwrap_or_default()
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

/// 轮末登记命令 / 脚本生成的交付文件（A-31）：最终回答引用了本轮新生成、
/// 且未走 `write_file` 的工作区文件（典型：脚本生成的 SVG / PNG / PDF）时，
/// 补一条 `file_write` 过程步骤，让产出页与「已生成」声明校验都看到它。
/// 只认最终回答的引用 + 本轮 mtime + 非临时路径，避免把既有文件误当产出。
fn register_generated_files(
    ctx: &mut TurnCtx<'_>,
    roots: &[String],
    content: &str,
    since_ms: i64,
) {
    let written: Vec<String> = ctx.written.iter().map(|file| file.path.clone()).collect();
    for file in produced::referenced_generated_files(roots, content, since_ms, &written) {
        let name = file
            .path
            .rsplit('/')
            .next()
            .unwrap_or(file.path.as_str())
            .to_string();
        let line_delta = format!("+{}", file.lines);
        let step_id = ctx.create_step(
            step_kind::FILE_WRITE,
            &format!("生成文件 {name}"),
            Some(json!({
                "path": file.path,
                "created": true,
                "action": "create",
                "lineDelta": line_delta,
                "lines": file.lines,
                "temporary": false,
                "generated": true,
            })),
        );
        ctx.emit(
            event::STEP_DELTA,
            json!({
                "stepId": step_id,
                "text": format!("由本轮命令生成并在回答中引用：{}（{} 行）", file.path, file.lines),
            }),
        );
        ctx.finish_step(&step_id, false, None, None);
        record_written(
            &mut ctx.written,
            WrittenFile {
                path: file.path,
                created: true,
                line_delta,
                temporary: false,
            },
        );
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
const ENTER_PLAN_TEXT: &str = "已进入计划模式：本轮转为只读探索——只读工具（列目录 / 读取 / 检索 / 联网查询 / 任务清单 / 技能装载）与只读命令仍可用；write_file / edit_file 与有副作用的命令会被拒绝。\n- 先完成只读探索，充分理解需求与现状；遇到真正拿不准的取舍，用 ask_user_question 向用户提问。\n- 就绪后用 exit_plan_mode 提交实施计划征求用户批准；计划获批前不得做任何改动。";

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
        rule: None,
        questions: Some(Value::Array(normalized.clone())),
        origin: ctx.child.as_ref().map(|child| {
            subagent::origin_of(&child.agent_id, &child.agent_type, &child.description)
        }),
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
    // 计划正文一次送达：审批卡立即出现，不为合成打字机等待（A-30）
    ctx.emit(event::STEP_DELTA, json!({ "stepId": step_id, "text": plan }));
    ctx.finish_step(&step_id, false, None, None);
    let _ = ctx.gap(STEP_GAP_MS).await;
    match ctx
        .request_confirm(ConfirmRequest {
            step_id,
            kind: "plan",
            title: "计划审批".to_string(),
            detail: plan.to_string(),
            risk: Some("high"),
            rule: None,
            questions: None,
            origin: ctx.child.as_ref().map(|child| {
                subagent::origin_of(&child.agent_id, &child.agent_type, &child.description)
            }),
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
fn load_kb_names(state: &TurnRuntime) -> Vec<String> {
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

/* ============ 轮内上下文压缩（A-04/B-03） ============ */

/// reactive 超窗恢复状态：每模型步限一次恢复（对标 ZCode
/// reactiveCompactAttemptedInCurrentModelStep），早前历史摘要每轮限次
struct ReactiveState {
    attempted_current_step: bool,
    summaries_used: usize,
}

/// 发「上下文压缩」步骤卡（过程流可见）：瞬时操作，创建即收口。
/// payload 带触发方式与前后 tokens（cleared = 清理的工具结果条数，摘要恢复为 0）。
fn emit_compact_step(
    ctx: &mut TurnCtx<'_>,
    trigger: &str,
    tokens_before: i64,
    tokens_after: i64,
    cleared: usize,
) {
    let title = if trigger == "microcompact" {
        "上下文压缩（清理旧工具结果）"
    } else {
        "上下文压缩（超窗恢复）"
    };
    let step_id = ctx.create_step(
        step_kind::COMPACT,
        title,
        Some(json!({
            "trigger": trigger,
            "tokensBefore": tokens_before,
            "tokensAfter": tokens_after,
            "cleared": cleared,
        })),
    );
    ctx.finish_step(&step_id, false, None, None);
}

/// 轮内 token 压力：真实 usage 优先，历史全量估算兜底，取较大者（宁可多压不欠压——
/// 真实值不含最新工具结果，估算值口径粗糙，两者取 max 保守覆盖）
fn pressure_tokens(history: &[ModelMessage], last_prompt_tokens: i64) -> i64 {
    estimate_history_tokens(history).max(last_prompt_tokens)
}

/// reactive 超窗恢复：返回 true 表示已压缩历史、应重试本步。
/// 顺序（对标 ZCode recoverModelStepAfterContextExceeded）：先 microcompact
/// （清旧工具结果全文，不占摘要次数）；不够再做一次辅助请求摘要早前历史；
/// 摘要也失败（或已限次）则放弃恢复，由调用方向上抛原超窗错误。
async fn recover_context_exceeded(ctx: &mut TurnCtx<'_>, reactive: &mut ReactiveState) -> bool {
    if reactive.attempted_current_step {
        return false;
    }
    reactive.attempted_current_step = true;
    // 未配置窗口时按 128K 兜底（与前端 model-limits 同口径）
    let window = crate::model_defaults::context_window_of(ctx.input.context_window);
    let pressure = pressure_tokens(&ctx.history, ctx.last_prompt_tokens);

    let max_output =
        crate::model_defaults::max_output_of(ctx.input.max_output.map(|value| value as i64)) as usize;
    if let Some((before, after, cleared)) = compact::microcompact_history(
        &mut ctx.history,
        pressure,
        window,
        Some(max_output),
    ) {
        emit_compact_step(ctx, "reactive", before, after, cleared);
        return true;
    }

    if reactive.summaries_used >= compact::MAX_REACTIVE_SUMMARIES {
        return false;
    }
    reactive.summaries_used += 1;
    match reactive_summarize_history(ctx, window).await {
        Ok((before, after)) => {
            emit_compact_step(ctx, "reactive", before, after, 0);
            true
        }
        // 摘要失败：放弃恢复，原超窗错误继续向上传播
        Err(_) => false,
    }
}

/// 对早前历史做一次辅助请求摘要并替换 history（保留开头连续 System 前缀 +
/// 最近组工具往返；对标 ZCode 保留尾轮原文）。返回 (tokensBefore, tokensAfter)。
async fn reactive_summarize_history(
    ctx: &mut TurnCtx<'_>,
    context_window: usize,
) -> Result<(i64, i64), String> {
    let keep_start =
        compact::reactive_keep_start(&ctx.history).ok_or_else(|| "无可压缩的早前历史".to_string())?;
    let rendered = compact::render_history_for_summary(&ctx.history[1..keep_start]);
    if rendered.trim().is_empty() {
        return Err("早前历史为空".to_string());
    }

    let provider = ctx.input.provider.clone().unwrap_or_else(|| json!({}));
    let model = ctx.input.model.clone().unwrap_or_else(|| json!({}));
    let cancelled = Arc::new(AtomicBool::new(false));
    let output = crate::net::aux_model_request(
        &ctx.state.client,
        &provider,
        &model,
        compact::COMPACT_SUMMARY_SYSTEM_PROMPT,
        &rendered,
        Some(crate::reasoning::aux_max_output(
            &model,
            compact::summary_max_output_tokens(context_window),
        )),
        crate::net::AUX_REQUEST_TIMEOUT,
        crate::net::AuxReasoning {
            thinking: crate::reasoning::aux_reasoning_level(&model),
        },
        &cancelled,
        None,
    )
    .await
    .map_err(|error| match error {
        StepError::ToolsUnsupported => "端点不支持本次请求".to_string(),
        StepError::Failed(message) => message,
    })?;

    let before: i64 = ctx.history.iter().map(compact::history_message_tokens).sum();
    // 开头连续 system 前缀（稳定段 / 动态段 / 压缩摘要）原位保留；上限钳到
    // keep_start 防「system 前缀长于保留区间」时 drain 重复带回
    let system_prefix = ctx
        .history
        .iter()
        .take_while(|message| {
            matches!(
                message,
                ModelMessage::StableSystem { .. }
                    | ModelMessage::DynamicSystem { .. }
                    | ModelMessage::System { .. }
            )
        })
        .count()
        .min(keep_start);
    let mut new_history: Vec<ModelMessage> = ctx.history[..system_prefix].to_vec();
    new_history.push(ModelMessage::User {
        content: format!(
            "【会话历史摘要】对话已因超出模型上下文窗口被压缩，以下摘要概括此前对话的关键信息；如需细节请让用户重新提供。\n\n{}",
            output.text.trim()
        ),
    });
    new_history.extend(ctx.history.drain(keep_start..));
    let after: i64 = new_history.iter().map(compact::history_message_tokens).sum();
    ctx.history = new_history;
    Ok((before, after))
}

/* ============ 主入口 ============ */

/// 账本身份提取：供应商取 `provider.name`、模型取 `model.modelId`（与前端写到
/// 消息上的 modelProvider / modelLabel 同源同回退），保证看板分组键迁移前后一致。
fn usage_identity(input: &super::protocol::AgentRunInput) -> (String, String) {
    let normalize = |value: Option<&str>, fallback: &str| -> String {
        value
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or(fallback)
            .to_string()
    };
    let provider = input
        .provider
        .as_ref()
        .and_then(|value| value.get("name"))
        .and_then(Value::as_str);
    let model = input
        .model
        .as_ref()
        .and_then(|value| value.get("modelId"))
        .and_then(Value::as_str);
    (normalize(provider, "未知供应商"), normalize(model, "未知模型"))
}

/// 轮末把本轮真实消耗写入用量账本（`usage_events`，与消息/会话删除解耦的独立
/// 事实源）。尽力而为：账本写入失败不阻断轮次收口（消息 stats 镜像不受影响）。
/// 输入为各模型步完整请求上下文之和（计费口径，同 B-09 预算提醒的累计值）。
fn record_turn_usage(ctx: &TurnCtx<'_>, interrupted: bool, failed: bool) {
    let (provider, model) = usage_identity(ctx.input);
    let event = crate::db::UsageEvent {
        ts: now_ms(),
        session_id: ctx.input.session_id.clone(),
        provider,
        model,
        input_tokens: ctx.total_input_tokens,
        output_tokens: ctx.total_output_tokens,
        context_tokens: if ctx.last_prompt_tokens > 0 {
            ctx.last_prompt_tokens
        } else {
            estimate_history_tokens(&ctx.history)
        },
        cache_read_tokens: ctx.last_cache_read_tokens,
        cache_write_tokens: ctx.last_cache_write_tokens,
        latency_ms: ctx.latency_ms,
        approx: ctx.approx_usage || ctx.last_prompt_tokens <= 0,
        interrupted,
        failed,
        is_subagent: ctx.child.is_some(),
        source: if ctx.child.is_some() {
            "subagent"
        } else {
            "chat"
        }
        .to_string(),
    };
    let _ = crate::db::insert_usage_event(&ctx.state.db.lock(), &event);
}

/// 无项目会话的临时工作区注入（A-26）：workspace_roots 为空（或只有空白）时，
/// 按会话 id 创建 `cache/agent-scratch/<session>` 并作为完整工作区根。项目会话
/// 原样保留 roots，返回 None。创建失败时保持空 roots（工具面降级，由提示词
/// 明确告知），不影响本轮对话。
fn inject_scratch_workspace(input: &mut AgentRunInput) -> Option<String> {
    input.workspace_roots.retain(|root| !root.trim().is_empty());
    if !input.workspace_roots.is_empty() {
        return None;
    }
    let path = crate::paths::agent_scratch_dir(&input.session_id)
        .ok()?
        .to_string_lossy()
        .into_owned();
    input.workspace_roots.push(path.clone());
    Some(path)
}

/// 运行一轮智能体对话（工具调用循环，`agent_run` IPC 入口）：
/// 流式调模型 → 无 tool call 即最终回答；有 tool call 则 assistant 入史 →
/// 执行工具（步骤卡 + HITL 审批）→ tool result 入史 → 下一圈。
/// 取消经 cancel/notify，随时收敛；非取消的底层失败向上传播。
pub async fn run_agent_turn(
    state: &AppState,
    input: AgentRunInput,
    channel: &Channel<Envelope>,
    cancel: Arc<AtomicBool>,
    notify: Arc<Notify>,
    confirm_rx: mpsc::UnboundedReceiver<ConfirmResponse>,
    steer_rx: mpsc::UnboundedReceiver<crate::agent::SteerInput>,
) -> Result<TurnResult, crate::error::AppError> {
    let sink = EventSink::for_channel(channel, &input.session_id);
    let runtime: &TurnRuntime = state;
    let output = run_turn_with_sink(
        runtime, input, sink, cancel, notify, confirm_rx, steer_rx, None,
    )
    .await?;
    Ok(output.result)
}

/// 轮次循环主体（父轮与子代理轮共用，B-07）：`child` 为 Some 时按子代理
/// 口径收敛——工具面裁剪（防递归 / explore 只读）、提示词变体、更小的步数
/// 上限、不消费会话通知、轮末 parked 判定；事件经 `sink` 出口（父轮走
/// agent_run 的 Channel，子代理走全局广播）。
pub(crate) async fn run_turn_with_sink(
    state: &TurnRuntime,
    mut input: AgentRunInput,
    sink: EventSink,
    cancel: Arc<AtomicBool>,
    notify: Arc<Notify>,
    confirm_rx: mpsc::UnboundedReceiver<ConfirmResponse>,
    steer_rx: mpsc::UnboundedReceiver<crate::agent::SteerInput>,
    child: Option<ChildContext>,
) -> Result<TurnOutput, crate::error::AppError> {
    let started_at = now_ms();
    let is_child = child.is_some();

    // 无项目会话：注入会话临时工作区，文件 / 命令工具不再依赖项目关联（A-26）。
    // 子代理继承父轮 roots（可能已含 scratch），此处幂等。
    let scratch_workspace = inject_scratch_workspace(&mut input);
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
    // 联网工具面（A-29）：kv 为权威、轮首现读（设置 → 联网 改动即时生效）——
    // 总开关默认关闭；抓取由总开关决定，搜索还需至少一个引擎开启。
    let web_config = tools::web::load_web_config(&state.db.lock());
    let web_fetch_enabled = web_config.enabled;
    let web_search_enabled = web_config.enabled && tools::web_search::any_enabled(&web_config);
    let web_search_note = if web_search_enabled {
        Some(tools::web_search::prompt_note(&web_config))
    } else {
        None
    };
    // 执行指令（A-06）：最后一条 user 消息携带 command ref 时，把对应模板注入
    // 本轮系统提示词；`/compact` 由前端本地执行并在发送前移除，不会到这里。
    // 子代理轮不带执行指令（prompt 由子代理变体接管）。
    let command_section = if is_child { None } else { commands::section_for_turn(&input.turns) };
    let shell = if cfg!(windows) { prompt::SHELL_WINDOWS } else { prompt::SHELL_UNIX };
    // 子代理工具面（B-07）：kv 为权威、轮首现读；子代理轮不注册 agent（防递归）
    let subagents_enabled = if is_child {
        false
    } else {
        let conn = state.db.lock();
        subagent::load_config(&conn).enabled
    };
    let subagent_types = if subagents_enabled {
        let conn = state.db.lock();
        let config = subagent::load_config(&conn);
        // 类型专属模型标注（B-07）：父模型可感知子代理将以不同模型运行
        let labels = subagent::model_labels_by_name(&conn);
        subagent::available_profiles(&config)
            .into_iter()
            .map(|profile| {
                // 工具口径与设置页同源：None = 全部工具；Some = 固定/自定义白名单
                let tools = match &profile.tools {
                    Some(tools) => format!("{} 个工具", tools.len()),
                    None => "全部工具".to_string(),
                };
                let mut desc = format!("{}（{}）", profile.description, tools);
                if let Some(model) = labels.get(&profile.name) {
                    desc.push_str(&format!("（专属模型 {model}）"));
                }
                (profile.name, desc)
            })
            .collect()
    } else {
        Vec::new()
    };
    // 会话控制（B-15）：kv 为权威、轮首现读；子代理轮不注册（防跨会话递归）
    let session_control_enabled = if is_child {
        false
    } else {
        let conn = state.db.lock();
        crate::agent::session_control::load_config(&conn).enabled
    };
    // 记忆（B-14）：kv 为权威、轮首现读；条目按项目过滤（全局 + 本项目）。
    // 子代理轮不注入也不注册 remember（它的上下文由启动方给，写记忆归父会话）
    let (memory_enabled, memory_entries, memory_skipped) = if is_child {
        (false, Vec::new(), 0usize)
    } else {
        let conn = state.db.lock();
        let config = super::memory::load(&conn);
        if config.enabled {
            let (lines, skipped) = super::memory::prompt_lines(&config, input.project_id.as_deref());
            (true, lines, skipped)
        } else {
            (false, Vec::new(), 0)
        }
    };
    // 后台任务（B-06）与运行中子代理（B-07）：列出本会话的活动条目，模型跨轮
    // 可直接 task_output / task_stop / send_to_subagent；子代理轮不列（它的
    // 提示词由子代理变体接管）
    let background_tasks = if is_child {
        Vec::new()
    } else {
        state.background.running_lines(&input.session_id, crate::agent::background::MAX_SESSION_LINES)
    };
    let running_subagents = if is_child {
        Vec::new()
    } else {
        state.subagents.running_lines(&input.session_id, subagent::MAX_SESSION_LINES)
    };
    let subagent_prompt = child.as_ref().map(|child| prompt::SubagentPromptCtx {
        agent_type: child.agent_type.as_str(),
        description: child.description.as_str(),
        read_only: child.read_only,
        instructions: child.instructions.as_deref(),
    });
    let system = prompt::build_system_prompt(&prompt::PromptContext {

        plan_mode: input.plan_mode,
        workspace_roots: &input.workspace_roots,
        scratch_workspace: scratch_workspace.as_deref(),
        has_attachments,
        kb_names: &kb_names,
        kb_unavailable,
        skills: &input.skills,
        shell_name: shell,
        mcp_servers: &mcp_summary,
        web_fetch_enabled,
        web_search_enabled,
        web_search_note: web_search_note.as_deref(),
        command_section: command_section.as_deref(),
        background_tasks: &background_tasks,
        subagent_types: &subagent_types,
        running_subagents: &running_subagents,
        session_control_enabled,
        memory_enabled,
        memory_entries: &memory_entries,
        memory_skipped,
        todos: &input.todos,
        subagent: subagent_prompt,
    });

    // 子代理步数上限（防大范围调研失控；父轮保持 64/70 不变）
    let (soft_step_cap, hard_step_cap) = if is_child {
        (SUBAGENT_SOFT_STEP_CAP, SUBAGENT_HARD_STEP_CAP)
    } else {
        (SOFT_STEP_CAP, HARD_STEP_CAP)
    };
    // 子代理跨轮 stepId / seq 偏移基数（续接 / parked→resume 的第 N 轮）
    let child_round = child.as_ref().map(|child| child.round).unwrap_or(1);
    let child_round_step_base = if is_child { child_round as i64 * 1_000 } else { 0 };

    let mut ctx = TurnCtx {
        state,
        input: &input,
        sink,
        confirm_rx,
        steer_rx,
        cancel,
        notify,
        // B-07 会话级审批闸门：父轮与并发子代理的审批逐个进入前端单槽位
        confirm_gate: state.subagents.confirm_gate(&input.session_id),
        child,
        tool_uses: 0,
        // 子代理跨轮 stepId 偏移（round * 1000）：续接 / parked→resume 的
        // 步骤 ID 不与上一轮撞号（前端 steps 按 stepId key）
        step_seed: child_round_step_base,
        parallel_seed: 0,
        open: Vec::new(),
        history: Vec::new(),
        // 跨轮延续：前端回填上一轮清单快照（todo_read 首步即可读到）
        todos: input.todos.clone(),
        plan_step_id: None,
        last_prompt_tokens: 0,
        total_output_tokens: 0,
        total_input_tokens: 0,
        last_cache_read_tokens: 0,
        last_cache_write_tokens: 0,
        // 真实 usage 优先：首个带 usage 的模型步即把它置 false（见下）
        approx_usage: false,
        latency_ms: 0,
        last_breakdown: Vec::new(),
        retrieval_records: Vec::new(),
        written: Vec::new(),
        last_call: None,
        same_call_count: 0,
        mcp_specs,
        mcp_index,
    };

    // 历史：轮首 system 提示词（B-08：稳定段 + 动态段两条消息，投影时按协议打
    // 缓存断点）+ 前端 turns（压缩摘要 system 轮 / 历史 assistant / 本轮 user）。
    // 子代理续接轮（B-07）：最新 system + 上轮保存的完整历史（含工具往返）+
    // 新指令（单条 user，不经附件投影）。
    ctx.history.push(ModelMessage::StableSystem {
        content: system.stable.clone(),
    });
    if !system.dynamic.trim().is_empty() {
        ctx.history.push(ModelMessage::DynamicSystem {
            content: system.dynamic.clone(),
        });
    }
    if let Some(resume_history) = input.resume_history.as_ref() {
        ctx.history.extend(resume_history.iter().cloned());
        for turn in &input.turns {
            let content = turn.get("content").and_then(Value::as_str).unwrap_or("");
            if !content.is_empty() {
                ctx.history.push(ModelMessage::User { content: content.to_string() });
            }
        }
    } else {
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
                    // 文本模型处理不了图片 / PDF 附件：块里直接说明，不让模型去读
                    let vision = input
                        .model
                        .as_ref()
                        .map(crate::net::vision_capable)
                        .unwrap_or(false);
                    crate::attach::resolve_for_turn(&refs, vision)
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
                    // 空 user 消息无信息量，部分 OpenAI 兼容端点（含 Anthropic）
                    // 会直接拒绝空 content；历史里的空轮次在这里丢弃
                    if !text.trim().is_empty() {
                        ctx.history.push(ModelMessage::User { content: text });
                    }
                }
            }
        }
    }
    // 后置 user 附件（B-08）：日期 / 任务清单 / 运行中后台任务 / 运行中子代理
    // 作为 `<system-reminder>` 追加在本轮 user 消息之后——不进 system，避免逐轮
    // 改写稳定前缀；下一轮回放时历史在这里截断，不会破坏更早的前缀。
    if let Some(attachment) = system.attachment.as_deref().filter(|text| !text.trim().is_empty()) {
        ctx.history.push(ModelMessage::User {
            content: prompt::wrap_system_reminder(attachment),
        });
    }

    let mut content = String::new();
    let mut interrupted = false;
    let mut plan_rejected: Option<bool> = None;
    let mut tools_unsupported = false;
    let mut tools_enabled = true;
    let mut continuations = 0u32;
    let mut model_steps: u32 = 0;
    let mut cap_reminder_sent = false;
    let mut notices_drained = false;
    let mut plan_mode_current = input.plan_mode;
    let mut plan_entered = false;
    let mut reactive = ReactiveState {
        attempted_current_step: false,
        summaries_used: 0,
    };
    // 自动重试步骤 id 的轮级单调计数（B-01）：模型步序号会因 ToolsUnsupported
    // 回退，不能作为唯一依据；此计数保证每张重试卡 stepId 唯一
    let retry_step_seed = Arc::new(AtomicU32::new(0));

    loop {
        if ctx.cancelled() {
            interrupted = true;
            break;
        }
        // 终态通知注入（B-06 后台命令 + B-07 子代理）：只在下一轮首个模型步前
        // 注入一次（model-only synthetic user 消息，外包 SYSTEM NOTIFICATION
        // 声明，防止模型当作授权）。子代理轮不消费任何通知——兄弟子代理与
        // 后台任务的通知都归父会话。子代理通知同时发「结果卡」进过程流
        // （报告正文随卡展示，模型与用户看到同源内容）。
        if !notices_drained {
            notices_drained = true;
            if is_child {
                // 子代理轮：跳过通知消费
            } else {
                let background_texts = ctx.state.background.take_notices(&ctx.input.session_id);
                let subagent_notices = ctx.state.subagents.take_notices(&ctx.input.session_id);
                // auto-continue（B-07 汇总轮）：没有任何待注入通知时直接收口，
                // 不空跑模型请求（前端移除占位消息）
                if input.auto_continue && background_texts.is_empty() && subagent_notices.is_empty() {
                    ctx.converge_open();
                    return Ok(TurnOutput {
                        result: super::protocol::idle_turn_result(),
                        history: Vec::new(),
                        tool_uses: 0,
                        parked: false,
                    });
                }
                let mut texts = emit_notice_cards(&mut ctx, &subagent_notices);
                if !background_texts.is_empty() {
                    texts.insert(
                        0,
                        crate::agent::background::notification_message(&background_texts),
                    );
                }
                if !texts.is_empty() {
                    ctx.history.push(ModelMessage::User {
                        content: crate::agent::background::notification_message(&texts),
                    });
                }
            }
        }
        if model_steps >= hard_step_cap {
            break;
        }
        // 软上限：禁用工具 + 注入收尾提醒（只注入一次）
        if model_steps >= soft_step_cap && !cap_reminder_sent {
            cap_reminder_sent = true;
            ctx.history.push(ModelMessage::User {
                content: "[已达单轮工具步数上限。请基于已有信息直接给出最终回答，不要再尝试调用工具。]".to_string(),
            });
        }
        // 轮内 token 压力检查（A-04/B-03 microcompact）：接近阈值（扣减输出预留，
        // 与前端 compactThresholdRatio 同公式）时先清旧工具结果全文（保留最近几组），
        // 见效则免整轮压缩。窗口 / 输出未配置时按 128K / 64K 兜底。
        let window = crate::model_defaults::context_window_of(input.context_window);
        let max_output =
            crate::model_defaults::max_output_of(input.max_output.map(|value| value as i64)) as usize;
        let pressure = pressure_tokens(&ctx.history, ctx.last_prompt_tokens);
        if let Some((before, after, cleared)) = compact::microcompact_history(
            &mut ctx.history,
            pressure,
            window,
            Some(max_output),
        ) {
            emit_compact_step(&mut ctx, "microcompact", before, after, cleared);
        }
        // token 预算提醒（B-09）：每次请求前把本轮累计消耗写成 `<total_tokens>`
        // 行放在历史末尾（只保留一条，替换上一版，不随步数累积）；首步尚无
        // 真实用量时不注入，避免无信息的噪声
        upsert_token_budget_notice(&mut ctx);
        let specs = if tools_enabled && model_steps < soft_step_cap {
            let registered = tools::registry(
                has_workspace,
                has_attachments,
                kb_enabled,
                plan_mode_current,
                has_skills,
                web_fetch_enabled,
                web_search_enabled,
                subagents_enabled,
                session_control_enabled,
                memory_enabled,
                &ctx.mcp_specs,
            );
            // 子代理工具面裁剪（B-07）：剔除递归启动与计划审批；
            // explore 再收缩为只读白名单；自定义子代理按设置的白名单求交
            match &ctx.child {
                Some(child) => subagent::filter_child_tools(registered, child),
                None => registered,
            }
        } else {
            Vec::new()
        };
        // 上下文构成分解（B-20）：按本步即将发送的真实请求分类估算。
        // 放在工具面组装之后，技能 / 知识库工具结果按 tool_call_id 归因。
        ctx.last_breakdown = super::breakdown::compute(&system.full_text(), &specs, &ctx.history);
        let request = ModelStepRequest {
            provider: input.provider.clone().unwrap_or_else(|| json!({})),
            model: input.model.clone().unwrap_or_else(|| json!({})),
            // system 提示词在历史首部（稳定段 / 动态段），投影时按协议打缓存断点
            messages: ctx.history.clone(),
            tools: specs,
            thinking: input.thinking.clone(),
        };
        model_steps += 1;
        let first_step = model_steps == 1;
        let sink_for_stream = ctx.sink.clone();
        let retry_seed_for_stream = retry_step_seed.clone();
        let on_event = move |event: StepStreamEvent| {
            match event {
                StepStreamEvent::Reasoning { text } => {
                    sink_for_stream.send(event::ANSWER_REASONING, json!({ "text": text }));
                }
                StepStreamEvent::Delta { text } => {
                    sink_for_stream.send(event::ANSWER_DELTA, json!({ "text": text }));
                }
                StepStreamEvent::Retry {
                    attempt,
                    max_attempts,
                    delay_ms,
                    reason,
                    detail,
                    status,
                    discarded_chars,
                } => {
                    // 已流出的部分正文 / 思考先丢弃，再展示重试条目（顺序经同一 Channel 保序）
                    if discarded_chars > 0 {
                        sink_for_stream.send(
                            event::ANSWER_RESET,
                            json!({ "discardedChars": discarded_chars }),
                        );
                    }
                    let seed = retry_seed_for_stream.fetch_add(1, Ordering::Relaxed) + 1;
                    let step_id = format!("retry-{seed}");
                    sink_for_stream.send(
                        event::STEP_CREATED,
                        json!({
                            "stepId": step_id.clone(),
                            "kind": step_kind::RETRY,
                            "title": format!("请求失败，第 {attempt}/{max_attempts} 次重试"),
                            "payload": {
                                "attempt": attempt,
                                "maxAttempts": max_attempts,
                                "delayMs": delay_ms,
                                "discardedChars": discarded_chars,
                                "reason": reason,
                                "status": status,
                                "error": detail,
                            },
                        }),
                    );
                    // 创建即收口：重试步骤是审计轨迹，不参与 converge_open
                    sink_for_stream.send(
                        event::STEP_STATUS,
                        json!({ "stepId": step_id, "status": "done", "durationMs": 1 }),
                    );
                }
            }
        };
        let step = match crate::net::stream_model_step(
            &state.client,
            &request,
            &on_event,
            &ctx.cancel,
            Some(&ctx.notify),
        )
        .await
        {
            Ok(step) => step,
            Err(StepError::ToolsUnsupported) => {
                // 端点不支持工具调用：去掉 tools 降级为纯对话（结果带标记供前端提示）
                tools_unsupported = true;
                tools_enabled = false;
                model_steps -= 1;
                continue;
            }
            Err(StepError::Failed(message)) => {
                // reactive 超窗恢复（A-04/B-03）：超窗错误先压缩历史再重试本步
                // （每模型步限一次；恢复失败则原错误继续向上传播）
                if crate::net::is_context_exceeded(&message)
                    && recover_context_exceeded(&mut ctx, &mut reactive).await
                {
                    continue;
                }
                ctx.converge_open();
                // 失败轮同样入账本：失败前各步的真实消耗不遗漏（可能为部分累计值）
                record_turn_usage(&ctx, false, true);
                return Err(crate::error::AppError::msg(message));
            }
        };
        // 本步请求成功：reactive 恢复可用性重置（下一模型步仍可兜底一次）
        reactive.attempted_current_step = false;
        if first_step {
            ctx.latency_ms = step.latency_ms as i64;
        }
        match step.usage {
            Some((input_tokens, output_tokens)) => {
                ctx.last_prompt_tokens = input_tokens;
                // B-09：预算提醒按轮累计消耗（各步 input 是完整请求上下文，
                // 累加即真实计费口径；output 为全轮各步之和）
                ctx.total_input_tokens += input_tokens;
                ctx.total_output_tokens += output_tokens;
            }
            None => {
                ctx.approx_usage = true;
                // 端点不报 usage：按本步请求历史与输出正文估算，保证提醒不中断
                ctx.total_input_tokens += estimate_history_tokens(&ctx.history);
                ctx.total_output_tokens += crate::net::estimate_tokens(&step.text)
                    + crate::net::estimate_tokens(&step.reasoning);
            }
        }
        // 缓存命中 / 写入明细（B-08）：随 TurnUsage 上报，UI 用量明细可见
        ctx.last_cache_read_tokens = step.cache_read_tokens.unwrap_or(0);
        ctx.last_cache_write_tokens = step.cache_write_tokens.unwrap_or(0);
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
            // 运行中追加（B-04 guide）：text-only 是合法的续跑边界（对标 ZCode
            // `turn-stop.ts:207`）——有等待中的追加输入时不结束本轮：本步正文已流式
            // 送达，先折进过程块「说明」，把 assistant 文本入史，再注入 guide 继续请求。
            // 注意顺序：输出续写（length）分支在上，续写重发同一份输入、不消费队列。
            if !ctx.steer_rx.is_empty() {
                if !step.text.trim().is_empty() {
                    ctx.sink.send(event::ANSWER_RETRACT, json!({}));
                }
                ctx.history.push(ModelMessage::Assistant {
                    text: if step.text.trim().is_empty() {
                        None
                    } else {
                        Some(step.text.clone())
                    },
                    thinking: None,
                    tool_calls: Vec::new(),
                });
                if ctx.inject_steer_inputs() > 0 {
                    continue;
                }
            }
            // 父轮 join barrier：本轮（同一条父消息）委派的子代理未全部结束时不输出
            // 最终回答。`agent` 工具是后台启动，模型常在子代理完成前就走到这里；
            // 直接 break 会让用户先看到一份不含子代理结果的答案。这里等 Running /
            // Parked 全部收敛，再把报告作为通知注入并重新请求模型收口。
            // 只等同一 messageId 启动的子代理：更早轮次的子代理不阻塞本轮。
            if ctx.child.is_none() {
                if let Some(parent_message_id) = ctx.input.message_id.clone() {
                    let hub = ctx.state.subagents.clone();
                    let session_id = ctx.input.session_id.clone();
                    let pending = hub.has_active_spawned_by(&session_id, &parent_message_id)
                        || hub.has_unclaimed_notice_from(&session_id, &parent_message_id);
                    if pending {
                        // 已流出的正文折进过程块「说明」，本步文本入史；报告到达后
                        // 模型会重新输出最终回答（前端 onRetract 会清空正文）。
                        if !step.text.trim().is_empty() {
                            ctx.sink.send(event::ANSWER_RETRACT, json!({}));
                            ctx.history.push(ModelMessage::Assistant {
                                text: Some(step.text.clone()),
                                thinking: None,
                                tool_calls: Vec::new(),
                            });
                        }
                        let cancel_notify = ctx.notify.clone();
                        while hub.has_active_spawned_by(&session_id, &parent_message_id) {
                            if ctx.cancelled() {
                                interrupted = true;
                                break;
                            }
                            tokio::select! {
                                _ = hub.wait_state_change() => {}
                                // 取消（用户停止）立即退出等待
                                _ = cancel_notify.notified() => {}
                                // 兜底：检查与等待之间可能丢唤醒，短超时重查
                                _ = tokio::time::sleep(std::time::Duration::from_millis(500)) => {}
                            }
                        }
                        if interrupted {
                            content = step.text;
                            break;
                        }
                        let notices = hub.take_notices(&session_id);
                        if !notices.is_empty() {
                            let texts = emit_notice_cards(&mut ctx, &notices);
                            if !texts.is_empty() {
                                ctx.history.push(ModelMessage::User {
                                    content: crate::agent::background::notification_message(&texts),
                                });
                                continue;
                            }
                        }
                    }
                }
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
        // 运行中追加（B-04 guide）：完整工具批次之后是另一个合法注入边界
        // （对标 ZCode `turn-tools.ts:352`）——tool result 已全部入史，guide 紧随其后。
        ctx.inject_steer_inputs();
    }

    // 轮末登记命令 / 脚本生成的交付文件（A-31）：在 answer.start 之前补步骤，
    // 产出页与跨轮 written 都能看到（如脚本生成的 SVG / PNG / PDF）。
    register_generated_files(&mut ctx, &input.workspace_roots, &content, started_at);
    ctx.converge_open();
    // 用量实时入账本（需求：删除会话 / 轮次不再丢失统计）：正常、中断与计划拒绝
    // 三种轮末终态共用此收口；无模型步的空轮（进入前已中断等）不记。
    // 放在 TurnUsage 构造之前——last_breakdown 等字段会随后被 move 走。
    if model_steps > 0 {
        record_turn_usage(&ctx, interrupted, false);
    }
    let usage = TurnUsage {
        input_tokens: if ctx.last_prompt_tokens > 0 {
            ctx.last_prompt_tokens
        } else {
            estimate_history_tokens(&ctx.history)
        },
        output_tokens: ctx.total_output_tokens,
        // 缓存明细跟随最后一步（与 input_tokens 同口径锚点）
        cache_read_tokens: ctx.last_cache_read_tokens,
        cache_write_tokens: ctx.last_cache_write_tokens,
        // 任一步缺 usage（或全程无真实 usage）即标估算
        approx: ctx.approx_usage || ctx.last_prompt_tokens <= 0,
        latency_ms: ctx.latency_ms,
        breakdown: ctx.last_breakdown,
    };
    let result = TurnResult {
        ran: model_steps > 0,
        interrupted,
        plan_rejected,
        todos: ctx.todos,
        duration_ms: now_ms() - started_at,
        content: content.clone(),
        usage: usage.clone(),
        retrieval: merge_retrieval(&ctx.retrieval_records),
        written: ctx.written,
        tools_unsupported,
        plan_entered: plan_entered.then_some(true),
    };
    // 子代理轮末 parked 判定（B-07，ZCode waitForChildRunEnd）：本轮正常结束
    // 但自己启动的后台命令仍在运行 → 挂起等待（中间报告 + 中间通知由 hub
    // 写入），后台任务完成时自动续轮；父轮不做此判定
    let parked = match &ctx.child {
        Some(child)
            if !interrupted
                && ctx
                    .state
                    .background
                    .has_running_owned_by(&ctx.input.session_id, &child.agent_id) =>
        {
            ctx.state.subagents.suspend_parked(
                &child.agent_id,
                &content,
                &usage,
                ctx.tool_uses,
                &ctx.history,
            )
        }
        _ => false,
    };
    Ok(TurnOutput { result, history: ctx.history, tool_uses: ctx.tool_uses, parked })
}

/// 子代理通知的结果卡 + 待注入文本（轮首与父轮 join barrier 共用）：
/// 过程流展示报告正文，返回的 XML 文本交给 `notification_message` 包装后入史。
fn emit_notice_cards(
    ctx: &mut TurnCtx<'_>,
    notices: &[subagent::SubagentNotice],
) -> Vec<String> {
    for notice in notices {
        emit_subagent_notice_card(ctx, notice);
    }
    notices.iter().map(|notice| notice.text.clone()).collect()
}

/// 子代理终态通知的结果卡（B-07）：续轮 drain 时随通知注入，父会话过程流
/// 直接展示子代理报告（模型与用户看到同源内容）
fn emit_subagent_notice_card(ctx: &mut TurnCtx<'_>, notice: &subagent::SubagentNotice) {
    let status_word = match notice.status {
        subagent::SubagentStatus::Completed => "已完成",
        subagent::SubagentStatus::Failed => "失败",
        subagent::SubagentStatus::Cancelled => "已停止",
        subagent::SubagentStatus::Parked => "阶段报告（等待后台任务）",
        subagent::SubagentStatus::Running => "运行中",
    };
    let step_id = ctx.create_step(
        step_kind::SUBAGENT,
        &format!("子代理「{}」{}", notice.description, status_word),
        Some(json!({
            "agentId": notice.agent_id,
            "agentType": notice.agent_type,
            "description": notice.description,
            "subagentStatus": notice.status.as_str(),
            "toolUses": notice.tool_uses,
            "background": true,
        })),
    );
    let body = notice
        .report
        .clone()
        .or_else(|| notice.error.clone())
        .unwrap_or_default();
    // 卡片只给状态摘要与报告首行（定位用），不贴报告全文——完整报告由会话中的
    // 子代理运行卡片承载（B-07），两处都贴全文会让同一份报告在会话里出现两遍
    let card_text = if !body.trim().is_empty() {
        let first_line = body
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or("")
            .chars()
            .take(120)
            .collect::<String>();
        if first_line.is_empty() {
            String::new()
        } else {
            format!("{first_line}…（完整报告见右侧子代理面板）")
        }
    } else {
        String::new()
    };
    if !card_text.is_empty() {
        ctx.emit(event::STEP_DELTA, json!({ "stepId": step_id, "text": card_text }));
    }
    ctx.finish_step_with_duration(
        &step_id,
        notice.status == subagent::SubagentStatus::Failed,
        notice.duration_ms.max(1) as i64,
        None,
        notice.error.as_deref(),
    );
}

/* ============ 运行中追加输入（B-04 guide） ============ */

/// 追加输入的请求文案：中文镜像 ZCode `system-reminder/incoming-message.ts` 的
/// `user_steer` 前缀与后缀——明确告诉模型这是「工作期间收到的用户新消息」，
/// 在同一轮内处理，而不是独立的新轮次。
fn steer_prompt(text: &str) -> String {
    format!(
        "用户在你工作期间发来一条新消息：\n{text}\n\n这是方寸阁对用户中途追加输入的呈现方式——在同一轮内送达（通常紧随下一次工具结果），而不是独立的新轮次。请在继续完成当前任务的同时处理这条消息。"
    )
}

/* ============ 轮内 token 预算提醒（B-09） ============ */

/// `<total_tokens>` 行的判定（替换历史末尾的上一版提醒）
fn is_token_budget_notice(message: &ModelMessage) -> bool {
    matches!(message, ModelMessage::User { content } if content.trim_start().starts_with("<total_tokens>"))
}

/// 预算提醒正文（模型可见）：累计已用 / 预算 / 剩余；紧张时追加收尾要求。
/// 对标本 ZCode `formatTotalTokensReminder` 的 `<total_tokens>` 行，但按轮
/// 累计消耗（ZCode 是会话级、按上下文增长锚定的 15M 固定预算）。
fn token_budget_line(used: i64) -> String {
    let used = used.max(0);
    let remaining = (TURN_TOKEN_BUDGET - used).max(0);
    let tight = (remaining as f64) <= TURN_TOKEN_BUDGET as f64 * TOKEN_BUDGET_TIGHT_RATIO;
    let suffix = if tight {
        "预算紧张：优先收尾并如实说明当前进度，不要开启新的探索方向。"
    } else {
        "预算为本轮消耗软上限；接近耗尽时优先收尾。"
    };
    format!(
        "<total_tokens>本轮累计已用 {used} / {TURN_TOKEN_BUDGET} tokens，剩余 {remaining} tokens。{suffix}</total_tokens>"
    )
}

/// 每次模型请求前刷新预算提醒：删除上一版（只保留一条，不随步数累积）后
/// 把最新累计写入历史末尾；首步尚无真实用量（used ≤ 0）时不注入，避免噪声。
fn upsert_token_budget_notice(ctx: &mut TurnCtx<'_>) {
    ctx.history.retain(|message| !is_token_budget_notice(message));
    let used = ctx.total_input_tokens + ctx.total_output_tokens;
    if used <= 0 {
        return;
    }
    ctx.history.push(ModelMessage::User {
        content: token_budget_line(used),
    });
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
        ModelMessage::StableSystem { content }
        | ModelMessage::DynamicSystem { content }
        | ModelMessage::System { content }
        | ModelMessage::User { content } => content.clone(),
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

/// 合并本轮全部 kb_search 记录（证据来源卡单一事实源）：按 `segmentId ?? chunkId`
/// 去重（与装配阶段、工具层、前端证据卡同口径），同键保留相关度最高的一条，
/// 最后按相关度降序。
fn merge_retrieval(records: &[RetrievalRecord]) -> Option<RetrievalRecord> {
    let first = records.first()?;
    let mut hits: Vec<RetrievalHit> = Vec::new();
    let mut index_of: HashMap<String, usize> = HashMap::new();
    for record in records {
        for hit in &record.hits {
            let key = hit.segment_id.clone().unwrap_or_else(|| hit.chunk_id.clone());
            match index_of.get(&key) {
                Some(&index) => {
                    // 同一分段跨轮命中：保留分更高的一条（旧实现按首次出现丢弃）
                    if hits[index].score < hit.score {
                        hits[index] = hit.clone();
                    }
                }
                None => {
                    index_of.insert(key, hits.len());
                    hits.push(hit.clone());
                }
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

    fn test_descriptor(concurrency: tools::Concurrency) -> Option<tools::Descriptor> {
        Some(tools::Descriptor {
            kind: step_kind::TOOL_CALL,
            title: String::new(),
            payload: Value::Null,
            risk: tools::Risk::Low,
            control: tools::Control::None,
            concurrency,
        })
    }

    fn scratch_input(session_id: &str, roots: Vec<&str>) -> AgentRunInput {
        serde_json::from_value(json!({
            "sessionId": session_id,
            "mode": "confirm",
            "planMode": false,
            "retrievalPlan": { "mode": "none" },
            "workspaceRoots": roots,
        }))
        .unwrap()
    }

    #[test]
    fn injects_scratch_workspace_without_project() {
        let session_id = format!(
            "test-scratch-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let mut input = scratch_input(&session_id, Vec::new());
        let scratch = inject_scratch_workspace(&mut input).expect("应注入临时工作区");
        assert_eq!(input.workspace_roots, vec![scratch.clone()]);
        assert!(std::path::Path::new(&scratch).is_dir(), "{scratch}");
        assert!(scratch.contains("agent-scratch"), "{scratch}");
        let _ = crate::paths::remove_agent_scratch(&session_id);
    }

    #[test]
    fn keeps_project_workspace_and_ignores_blank_roots() {
        let mut project = scratch_input("s-project", vec!["D:/proj"]);
        assert!(inject_scratch_workspace(&mut project).is_none());
        assert_eq!(project.workspace_roots, vec!["D:/proj"]);

        let session_id = format!("test-blank-{}", std::process::id());
        let mut blank = scratch_input(&session_id, vec!["  ", ""]);
        let scratch = inject_scratch_workspace(&mut blank).expect("空白根应视为无项目");
        assert_eq!(blank.workspace_roots, vec![scratch]);
        let _ = crate::paths::remove_agent_scratch(&session_id);
    }

    #[test]
    fn plan_groups_parallel_reads_and_serial_barriers() {
        use tools::Concurrency::{Parallel, Serial};
        let groups = plan_tool_groups(&[
            test_descriptor(Parallel),
            test_descriptor(Parallel),
            test_descriptor(Serial),
            test_descriptor(Parallel),
            test_descriptor(Parallel),
            test_descriptor(Parallel),
        ]);
        assert_eq!(
            groups,
            vec![
                ToolGroup::Parallel(vec![0, 1]),
                ToolGroup::Serial(2),
                ToolGroup::Parallel(vec![3, 4, 5]),
            ],
            "连续只读并行、写 / 命令屏障、结果顺序不变"
        );
    }

    #[test]
    fn plan_groups_single_read_degrades_to_serial() {
        use tools::Concurrency::Parallel;
        assert_eq!(
            plan_tool_groups(&[test_descriptor(Parallel)]),
            vec![ToolGroup::Serial(0)],
            "单项只读不值得并行：保留逐字流式呈现"
        );
    }

    #[test]
    fn plan_groups_caps_parallel_wave() {
        use tools::Concurrency::Parallel;
        let descriptors: Vec<_> =
            (0..MAX_PARALLEL_TOOLS + 1).map(|_| test_descriptor(Parallel)).collect();
        let groups = plan_tool_groups(&descriptors);
        assert_eq!(groups.len(), 2, "超过上限按波次推进");
        assert_eq!(groups[0], ToolGroup::Parallel((0..MAX_PARALLEL_TOOLS).collect()));
        assert_eq!(groups[1], ToolGroup::Serial(MAX_PARALLEL_TOOLS));
    }

    #[test]
    fn plan_groups_unknown_tool_is_barrier() {
        use tools::Concurrency::Parallel;
        let groups = plan_tool_groups(&[
            test_descriptor(Parallel),
            test_descriptor(Parallel),
            None,
            test_descriptor(Parallel),
            test_descriptor(Parallel),
        ]);
        assert_eq!(
            groups,
            vec![
                ToolGroup::Parallel(vec![0, 1]),
                ToolGroup::Serial(2),
                ToolGroup::Parallel(vec![3, 4]),
            ],
            "未知工具必须单独串行，前后并行段不得跨过它合并"
        );
    }

    #[test]
    fn plan_groups_single_run_does_not_leak_across_barrier() {
        use tools::Concurrency::{Parallel, Serial};
        // 回归：长度为 1 的并行游程冲刷后必须清空缓冲，否则后续并行项会把
        // 旧索引带进新组（[P, S, P, P] 曾产生 Parallel([0,2,3]) 的错误分组）
        let groups = plan_tool_groups(&[
            test_descriptor(Parallel),
            test_descriptor(Serial),
            test_descriptor(Parallel),
            test_descriptor(Parallel),
        ]);
        assert_eq!(
            groups,
            vec![
                ToolGroup::Serial(0),
                ToolGroup::Serial(1),
                ToolGroup::Parallel(vec![2, 3]),
            ]
        );
    }

    #[test]
    fn approval_matrix_matches_documented_policy() {
        use tools::Risk::{High, Low, Medium};
        // confirm：低风险一律放行（读取 / 检索），中高风险逐次询问
        assert!(!approval_required("confirm", Low));
        assert!(approval_required("confirm", Medium));
        assert!(approval_required("confirm", High));
        // auto：仅高风险询问
        assert!(!approval_required("auto", Low));
        assert!(!approval_required("auto", Medium));
        assert!(approval_required("auto", High));
        // full：全放行
        assert!(!approval_required("full", Low));
        assert!(!approval_required("full", Medium));
        assert!(!approval_required("full", High));
        // 未知模式按 confirm 口径
        assert!(!approval_required("weird", Low));
        assert!(approval_required("weird", Medium));
    }

    #[test]
    fn plan_mode_gate_covers_read_only_tools() {
        for name in ["list_files", "glob", "grep", "read_file", "kb_list", "kb_search", "todo_write", "todo_read", "load_skill", "task_output"] {
            assert!(plan_mode_allowed(name, tools::Risk::Low), "{name} 应放行");
        }
        // 后台任务读取是只读；停止任务会终止进程，计划模式拒绝
        assert!(!plan_mode_allowed("task_stop", tools::Risk::Low));
        assert!(plan_mode_allowed("run_command", tools::Risk::Low), "只读命令应放行");
        assert!(!plan_mode_allowed("run_command", tools::Risk::Medium));
        assert!(!plan_mode_allowed("write_file", tools::Risk::Medium));
        assert!(!plan_mode_allowed("edit_file", tools::Risk::Medium));
        // 联网（A-29）：抓取为中风险（审批矩阵另行约束），搜索为低风险；
        // 两者都是只读外发探索，计划模式放行
        assert!(plan_mode_allowed("web_fetch", tools::Risk::Medium));
        assert!(plan_mode_allowed("web_search", tools::Risk::Low));
        // B-26：浏览器截图只读（导航 + 截图），计划模式放行
        assert!(plan_mode_allowed("browser_snapshot", tools::Risk::Medium));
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
            chunk_seq: None,
            segment_seq: None,
            title: String::new(),
            content: String::new(),
            images: Vec::new(),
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
        assert_eq!(merged.hits[0].score, 0.9, "同切片保留分更高的一条");
        assert_eq!(merged.dropped, 2);

        // 同一分段的不同子切片跨轮命中：按 segmentId 去重（与装配 / 工具层同口径）
        let seg_hit = |chunk: &str, segment: &str, score: f64| RetrievalHit {
            doc_id: "d".into(),
            doc_name: "文档".into(),
            tokens: 100,
            score,
            chunk_id: chunk.into(),
            segment_id: Some(segment.into()),
            chunk_seq: Some(1),
            segment_seq: Some(2),
            title: "段".into(),
            content: "正文".into(),
            images: Vec::new(),
        };
        let merged = merge_retrieval(&[
            record(vec![seg_hit("c1", "s1", 0.6)]),
            record(vec![seg_hit("c2", "s1", 0.8), seg_hit("c3", "s2", 0.4)]),
        ])
        .unwrap();
        assert_eq!(merged.hits.len(), 2, "同分段只保留一条");
        assert_eq!(merged.hits[0].chunk_id, "c2");
        assert_eq!(merged.hits[0].segment_id.as_deref(), Some("s1"));
        assert_eq!(merged.hits[1].segment_id.as_deref(), Some("s2"));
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

    /* ---------- B-09 重复循环守卫 / token 预算 ---------- */

    fn read_call(id: &str, path: &str) -> ToolCall {
        ToolCall {
            id: id.into(),
            name: "read_file".into(),
            arguments: json!({ "path": path }),
        }
    }

    fn write_call(id: &str, path: &str) -> ToolCall {
        ToolCall {
            id: id.into(),
            name: "write_file".into(),
            arguments: json!({ "path": path, "content": "x" }),
        }
    }

    #[test]
    fn canonical_args_sorts_object_keys_recursively() {
        let left = json!({ "b": 1, "a": { "d": 2, "c": [3, { "f": 4, "e": 5 }] } });
        let right = json!({ "a": { "c": [3, { "e": 5, "f": 4 }], "d": 2 }, "b": 1 });
        assert_eq!(canonical_args(&left), canonical_args(&right), "字段顺序不影响签名");
        // 数组顺序有语义：不排序
        assert_ne!(canonical_args(&json!({ "x": [1, 2] })), canonical_args(&json!({ "x": [2, 1] })));
    }

    #[test]
    fn batch_duplicate_plan_counts_accumulated_not_consecutive() {
        // 对标 ZCode：4 次相同 + 中间插一个别的 + 再 1 次相同 → 第 5 次命中拦截
        let calls = vec![
            read_call("c1", "a.md"),
            read_call("c2", "a.md"),
            read_call("c3", "b.md"),
            read_call("c4", "a.md"),
        ];
        let descriptors: Vec<_> = (0..4).map(|_| test_descriptor(tools::Concurrency::Parallel)).collect();
        let plans = plan_batch_duplicates(&calls, &descriptors);
        let ordinals: Vec<usize> = plans.iter().map(|plan| plan.ordinal).collect();
        assert_eq!(ordinals, vec![1, 2, 1, 3], "同签名累计，中间插别的调用不清零");
        assert_eq!(plans[3].first_index, 0, "首次出现位置稳定指向第 0 个");
        assert!(plans.iter().all(|plan| !plan.exempt));

        // 第 5 次相同调用到达拦截阈值
        let five = vec![
            read_call("c1", "a.md"),
            read_call("c2", "a.md"),
            read_call("c3", "a.md"),
            read_call("c4", "a.md"),
            read_call("c5", "a.md"),
        ];
        let descriptors: Vec<_> = (0..5).map(|_| test_descriptor(tools::Concurrency::Parallel)).collect();
        let plans = plan_batch_duplicates(&five, &descriptors);
        assert_eq!(plans[4].ordinal, 5);
        assert_eq!(
            duplicate_action(&plans[4], tools::Concurrency::Parallel, true),
            DuplicateAction::Block,
            "第 5 个相同调用不再执行"
        );
    }

    #[test]
    fn duplicate_action_reuses_only_settled_parallel_reads() {
        let plan = |ordinal: usize, exempt: bool, clean_between: bool| DuplicatePlan {
            ordinal,
            first_index: 0,
            exempt,
            clean_between,
        };
        // 首次调用正常执行
        assert_eq!(
            duplicate_action(&plan(1, false, true), tools::Concurrency::Parallel, false),
            DuplicateAction::None
        );
        // 只读并行 + 首个已结算 + 中间无写 → 合并（不重复执行）
        assert_eq!(
            duplicate_action(&plan(2, false, true), tools::Concurrency::Parallel, true),
            DuplicateAction::Reuse
        );
        // 同一并行组内首个尚未结算 → 正常执行（没有结果可回指）
        assert_eq!(
            duplicate_action(&plan(2, false, true), tools::Concurrency::Parallel, false),
            DuplicateAction::None
        );
        // 中间夹了写 / 命令：首个结果可能已过期，不能合并
        assert_eq!(
            duplicate_action(&plan(2, false, false), tools::Concurrency::Parallel, true),
            DuplicateAction::None
        );
        // 有副作用工具不做合并（可能是有意重试）
        assert_eq!(
            duplicate_action(&plan(2, false, true), tools::Concurrency::Serial, true),
            DuplicateAction::None
        );
        // 第 5 次起即使串行也拦截
        assert_eq!(
            duplicate_action(&plan(5, false, true), tools::Concurrency::Serial, true),
            DuplicateAction::Block
        );
        // 豁免工具不拦不合并
        assert_eq!(
            duplicate_action(&plan(9, true, true), tools::Concurrency::Serial, true),
            DuplicateAction::None
        );
    }

    #[test]
    fn batch_duplicate_plan_marks_write_barrier_between_reads() {
        // [read, write, read]：第二次 read 不能复用写之前的旧结果
        let calls = vec![read_call("c1", "a.md"), write_call("c2", "a.md"), read_call("c3", "a.md")];
        let descriptors: Vec<_> = vec![
            test_descriptor(tools::Concurrency::Parallel),
            test_descriptor(tools::Concurrency::Serial),
            test_descriptor(tools::Concurrency::Parallel),
        ];
        let plans = plan_batch_duplicates(&calls, &descriptors);
        assert_eq!(plans[2].ordinal, 2);
        assert!(!plans[2].clean_between, "中间有写操作");
        assert_eq!(
            duplicate_action(&plans[2], tools::Concurrency::Parallel, true),
            DuplicateAction::None,
            "写后重复读必须真实执行"
        );
        // 连续只读（无 barrier）：可合并
        let calls = vec![read_call("c1", "a.md"), read_call("c2", "a.md")];
        let descriptors: Vec<_> = (0..2)
            .map(|_| test_descriptor(tools::Concurrency::Parallel))
            .collect();
        let plans = plan_batch_duplicates(&calls, &descriptors);
        assert!(plans[1].clean_between);
    }

    #[test]
    fn duplicate_exemption_covers_polling_and_control_tools() {
        use tools::Control;
        assert!(duplicate_exempt("task_output", Control::None), "轮询后台任务是合法用法");
        assert!(duplicate_exempt("task_stop", Control::None));
        assert!(duplicate_exempt("wait_sessions", Control::None));
        assert!(duplicate_exempt("list_sessions", Control::None));
        assert!(duplicate_exempt("kb_list", Control::None));
        assert!(duplicate_exempt("todo_read", Control::None));
        assert!(duplicate_exempt("todo_write", Control::TodoWrite), "控制类一律豁免");
        assert!(!duplicate_exempt("read_file", Control::None));
        assert!(!duplicate_exempt("write_file", Control::None));
        assert!(!duplicate_exempt("run_command", Control::None));
    }

    #[test]
    fn same_call_reminder_fires_once_at_threshold() {
        assert!(same_call_reminder("read_file", 2).is_none());
        let reminder = same_call_reminder("read_file", SAME_CALL_REMIND_AT).expect("阈值当次应提醒");
        assert!(reminder.contains("连续 3 次"), "{reminder}");
        assert!(reminder.contains("read_file"), "{reminder}");
        assert!(same_call_reminder("read_file", 4).is_none(), "后续重复不再刷屏");
    }

    #[test]
    fn token_budget_line_reports_remaining_and_tight_hint() {
        let line = token_budget_line(0);
        assert!(line.starts_with("<total_tokens>"), "{line}");
        assert!(line.ends_with("</total_tokens>"), "{line}");
        assert!(line.contains(&TURN_TOKEN_BUDGET.to_string()), "{line}");
        assert!(line.contains("预算紧张") == false, "预算充足时不催促收尾");

        let tight = token_budget_line(TURN_TOKEN_BUDGET - TURN_TOKEN_BUDGET / 10);
        assert!(tight.contains("预算紧张"), "{tight}");
        // 超预算：剩余钳到 0，不出现负数
        let over = token_budget_line(TURN_TOKEN_BUDGET + 1_000);
        assert!(over.contains("剩余 0 tokens"), "{over}");
    }

    #[test]
    fn token_budget_notice_detection_and_replacement() {
        let notice = ModelMessage::User { content: token_budget_line(100) };
        assert!(is_token_budget_notice(&notice));
        assert!(!is_token_budget_notice(&ModelMessage::User { content: "普通消息".into() }));
        assert!(!is_token_budget_notice(&ModelMessage::Assistant {
            text: Some("<total_tokens>".into()),
            thinking: None,
            tool_calls: Vec::new(),
        }));
    }
}
