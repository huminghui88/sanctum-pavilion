//! 后台命令与后台任务（B-06）：`run_command` 的 `run_in_background`、
//! `task_output` / `task_stop` 工具与终态通知。
//!
//! 对标 ZCode `Bash run_in_background` + `BackgroundTaskTracker` /
//! `RuntimeTaskRegistry` + `TaskOutput` / `TaskStop`：
//! - 进程跨轮存活，注册表随应用进程（内存），应用退出 / 会话删除时结束进程树；
//! - 输出只保留尾部环形缓冲（256 KiB），`task_output` 返回最后约 24k 字符；
//! - `task_output` 读到终态 / `task_stop` 主动停止会 claim，避免与完成通知重复；
//! - 终态通知以 model-only user 消息在**下一轮**轮首注入，外包
//!   `[SYSTEM NOTIFICATION - NOT USER INPUT]`，防止模型当作新用户授权。
//!
//! 与 ZCode 当前 HEAD 的差异：ZCode 主会话已不注册 `TaskOutput`（改用输出文件 +
//! 完成通知）；方寸阁按 todo 口径保留 `task_output`（支持 block 等待），但不做
//! 「前台超时自动转后台」。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{json, Value};
use tokio::sync::Notify;

use super::protocol::AgentRunInput;
use super::tools::command::{self, ChunkHandler, StreamChunk};
use super::tools::ToolOutcome;
use crate::agent::TurnRuntime;

/// 每任务输出环形缓冲上限（只保留尾部，避免长驻 dev server 吃内存）
pub const RING_CAP_BYTES: usize = 256 * 1024;
/// `task_output` 单次返回给模型的输出尾部字符上限（与前台命令视图同量级）
pub const READ_TAIL_CHARS: usize = 24_000;
/// `task_output` 默认等待时长（对标 ZCode TaskOutput 默认 30s）
const DEFAULT_READ_TIMEOUT_MS: u64 = 30_000;
/// `task_output` 等待上限（对标 ZCode 600s）
const MAX_READ_TIMEOUT_MS: u64 = 600_000;
/// 等待轮询间隔（ZCode TaskOutput 为 100ms）
const POLL_INTERVAL_MS: u64 = 100;
/// `task_stop` 等待进程收尾的上限（drive_streaming 内部 kill tree 最多约 8s）
const STOP_WAIT_MS: u64 = 6_000;
/// 每会话同时运行的后台任务上限（防模型失控）
const MAX_RUNNING_PER_SESSION: usize = 4;
/// 全局同时运行的后台任务上限
const MAX_RUNNING_TOTAL: usize = 8;
/// 每会话保留的终态任务条数（供 task_output 回读；未领取通知的不裁剪）
const MAX_TERMINAL_PER_SESSION: usize = 10;
/// 全局保留的终态任务条数
const MAX_TERMINAL_TOTAL: usize = 50;
/// 后台命令长度上限（与终端 IPC 同口径）
const MAX_COMMAND_BYTES: usize = 32 * 1024;
/// 系统提示词中列出的运行中任务上限
pub const MAX_SESSION_LINES: usize = 8;
/// 命令预览长度（系统提示词 / 通知摘要）
const COMMAND_PREVIEW_CHARS: usize = 80;

/// 任务 ID 序列（进程内全局；任务 ID 形如 `bg-<pid>-<seq>`）
static TASK_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// 后台任务状态（对齐 ZCode 归一后的 completed / failed / killed；停止归 cancelled）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskStatus {
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl TaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskStatus::Running => "running",
            TaskStatus::Completed => "completed",
            TaskStatus::Failed => "failed",
            TaskStatus::Cancelled => "cancelled",
        }
    }

    pub fn label_cn(self) -> &'static str {
        match self {
            TaskStatus::Running => "运行中",
            TaskStatus::Completed => "已完成",
            TaskStatus::Failed => "失败",
            TaskStatus::Cancelled => "已停止",
        }
    }

    pub fn is_terminal(self) -> bool {
        self != TaskStatus::Running
    }
}

/// `task_output` 的检索状态（对齐 ZCode retrieval_status）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetrievalStatus {
    Success,
    NotReady,
    Timeout,
    Aborted,
}

impl RetrievalStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            RetrievalStatus::Success => "success",
            RetrievalStatus::NotReady => "not_ready",
            RetrievalStatus::Timeout => "timeout",
            RetrievalStatus::Aborted => "aborted",
        }
    }
}

/// 一次后台启动的回执
pub struct StartedTask {
    pub id: String,
    pub command: String,
    pub cwd: String,
}

/// 任务快照（`task_output` / `task_stop` 的返回体与步骤载荷来源）
#[derive(Debug)]
pub struct TaskView {
    pub id: String,
    pub command: String,
    pub status: TaskStatus,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
    pub elapsed_ms: u64,
    /// 环形缓冲中的合并输出（stdout + stderr，已去 ANSI）
    pub output: String,
    pub output_bytes: usize,
    pub dropped_bytes: usize,
}

/// `task_output` 的一次读取结果
#[derive(Debug)]
pub struct TaskRead {
    pub view: TaskView,
    pub retrieval: RetrievalStatus,
}

/* ============ 输出环形缓冲 ============ */

/// 只保留尾部的输出缓冲：按字节裁剪，裁剪点回到 UTF-8 字符边界。
pub struct OutputRing {
    text: String,
    cap: usize,
    total_bytes: usize,
    dropped_bytes: usize,
}

impl OutputRing {
    pub fn new(cap: usize) -> Self {
        Self {
            text: String::new(),
            cap: cap.max(1),
            total_bytes: 0,
            dropped_bytes: 0,
        }
    }

    pub fn push(&mut self, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        self.total_bytes += chunk.len();
        self.text.push_str(chunk);
        if self.text.len() <= self.cap {
            return;
        }
        let mut cut = self.text.len() - self.cap;
        while cut < self.text.len() && !self.text.is_char_boundary(cut) {
            cut += 1;
        }
        self.text.drain(..cut);
        self.dropped_bytes += cut;
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    pub fn dropped_bytes(&self) -> usize {
        self.dropped_bytes
    }
}

impl Default for OutputRing {
    fn default() -> Self {
        Self::new(RING_CAP_BYTES)
    }
}

/* ============ 任务与注册表 ============ */

struct TaskState {
    status: TaskStatus,
    exit_code: Option<i32>,
    error: Option<String>,
    pid: Option<u32>,
    process_group: bool,
    started_at: Instant,
    finished_at: Option<Instant>,
    output: OutputRing,
    /// 模型已通过 task_output / task_stop 得知终态，或通知已入队
    notified: bool,
    /// 待下一轮注入的 `<task-notification>` 文本
    notice: Option<String>,
}

struct BackgroundTask {
    id: String,
    session_id: String,
    /// 归属子代理（B-07）：子代理轮启动的后台命令按它做 parked 判定与
    /// 完成回调路由；父会话轮启动的为 None
    owner_agent_id: Option<String>,
    command: String,
    cancel: Arc<AtomicBool>,
    notify: Arc<Notify>,
    state: Mutex<TaskState>,
}

impl BackgroundTask {
    fn status(&self) -> TaskStatus {
        self.state.lock().status
    }

    fn is_running(&self) -> bool {
        self.status() == TaskStatus::Running
    }

    fn view(&self) -> TaskView {
        let state = self.state.lock();
        let end = state.finished_at.unwrap_or_else(Instant::now);
        let elapsed_ms = end
            .saturating_duration_since(state.started_at)
            .as_millis()
            .min(u64::MAX as u128) as u64;
        TaskView {
            id: self.id.clone(),
            command: self.command.clone(),
            status: state.status,
            exit_code: state.exit_code,
            error: state.error.clone(),
            elapsed_ms,
            output: state.output.text().to_string(),
            output_bytes: state.output.total_bytes(),
            dropped_bytes: state.output.dropped_bytes(),
        }
    }

    fn append(&self, chunk: StreamChunk) {
        let text = match chunk {
            StreamChunk::Stdout(text) | StreamChunk::Stderr(text) => text,
        };
        if text.is_empty() {
            return;
        }
        self.state.lock().output.push(&text);
    }

    /// 进程结束：归一状态；未 claim 时生成下轮通知（对标 ZCode claim 位）。
    /// 归属子代理的任务结束后经 `on_finished` 回调（parked 唤醒路由，B-07）。
    fn finish(
        &self,
        on_finished: Option<&FinishedCallback>,
        outcome: command::StreamOutcome,
    ) {
        let (status, error) = if outcome.cancelled {
            (TaskStatus::Cancelled, None)
        } else if outcome.timed_out {
            (TaskStatus::Failed, Some("命令超时".to_string()))
        } else {
            match outcome.exit_code {
                Some(0) => (TaskStatus::Completed, None),
                Some(_) => (TaskStatus::Failed, None),
                None => (
                    TaskStatus::Failed,
                    Some("进程结束但未取得退出码".to_string()),
                ),
            }
        };

        let finished_info = {
            let mut state = self.state.lock();
            if state.status != TaskStatus::Running {
                return;
            }
            let owner = self.owner_agent_id.clone();
            state.status = status;
            state.exit_code = outcome.exit_code;
            state.error = error.clone();
            let finished_at = Instant::now();
            state.finished_at = Some(finished_at);
            let elapsed_ms = finished_at
                .saturating_duration_since(state.started_at)
                .as_millis()
                .min(u64::MAX as u128) as u64;
            if !state.notified {
                state.notice = Some(format_notice(
                    &self.id,
                    &self.command,
                    status,
                    outcome.exit_code,
                    error.as_deref(),
                    elapsed_ms,
                ));
                state.notified = true;
            }
            owner.map(|agent_id| super::subagent::BackgroundFinishedInfo {
                task_id: self.id.clone(),
                session_id: self.session_id.clone(),
                owner_agent_id: Some(agent_id),
                status: status.as_str(),
                exit_code: outcome.exit_code,
                error: error.clone(),
                output_tail: tail_chars(state.output.text(), 2000),
            })
        };
        if let (Some(info), Some(callback)) = (finished_info, on_finished) {
            callback(&info);
        }
    }

    /// 模型已读到终态：清空待注入通知，后续不再重复通知
    fn claim_terminal(&self) {
        let mut state = self.state.lock();
        state.notified = true;
        state.notice = None;
    }

    /// 主动停止（模型 / 会话删除 / 应用退出）：不再生成完成通知
    fn request_stop(&self) {
        {
            let mut state = self.state.lock();
            state.notified = true;
            state.notice = None;
        }
        self.cancel.store(true, Ordering::Relaxed);
        self.notify.notify_one();
    }
}

/// 后台任务完成回调（B-07：归属子代理的任务结束后唤醒 parked 子代理）
type FinishedCallback = Arc<dyn Fn(&super::subagent::BackgroundFinishedInfo) + Send + Sync>;

/// 应用级后台任务注册表：与 `AppState` 同生命周期（内存，不跨重启）。
pub struct BackgroundHub {
    tasks: Mutex<HashMap<String, Arc<BackgroundTask>>>,
    /// 任务完成回调（lib.rs setup 注入：parked 子代理唤醒）
    on_finished: Mutex<Option<FinishedCallback>>,
}

impl Default for BackgroundHub {
    fn default() -> Self {
        Self::new()
    }
}

impl BackgroundHub {
    pub fn new() -> Self {
        Self {
            tasks: Mutex::new(HashMap::new()),
            on_finished: Mutex::new(None),
        }
    }

    /// 注入任务完成回调（setup 阶段一次；闭包持 TurnRuntime，经它路由到
    /// SubagentHub::resume_from_background）
    pub fn set_on_finished(&self, callback: FinishedCallback) {
        *self.on_finished.lock() = Some(callback);
    }

    /// 启动后台命令：同步 spawn（启动失败立即报错），随后异步采集输出与等待退出。
    /// `owner_agent_id` 为 Some 时任务归属该子代理（B-07 parked 唤醒路由）。
    pub fn start(
        &self,
        session_id: &str,
        owner_agent_id: Option<&str>,
        command: &str,
        cwd: &Path,
    ) -> Result<StartedTask, String> {
        let command = command.trim();
        if command.is_empty() {
            return Err("后台命令不能为空".to_string());
        }
        if command.len() > MAX_COMMAND_BYTES {
            return Err(format!("命令过长（上限 {MAX_COMMAND_BYTES} 字节）"));
        }
        let handle = tokio::runtime::Handle::try_current()
            .map_err(|_| "后台任务需要异步运行时，当前上下文不可用".to_string())?;

        let mut tasks = self.tasks.lock();
        let running_in_session = tasks
            .values()
            .filter(|task| task.session_id == session_id && task.is_running())
            .count();
        if running_in_session >= MAX_RUNNING_PER_SESSION {
            return Err(format!(
                "本会话运行中的后台任务已达上限（{MAX_RUNNING_PER_SESSION} 个）；请先用 task_stop 停止不需要的任务。"
            ));
        }
        let running_total = tasks.values().filter(|task| task.is_running()).count();
        if running_total >= MAX_RUNNING_TOTAL {
            return Err(format!(
                "应用运行中的后台任务已达上限（{MAX_RUNNING_TOTAL} 个）；请先停止不需要的任务。"
            ));
        }

        let child = command::spawn_streaming(command, Some(cwd), true)?;
        let id = next_task_id();
        let task = Arc::new(BackgroundTask {
            id: id.clone(),
            session_id: session_id.to_string(),
            owner_agent_id: owner_agent_id.map(str::to_string),
            command: command.to_string(),
            cancel: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(Notify::new()),
            state: Mutex::new(TaskState {
                status: TaskStatus::Running,
                exit_code: None,
                error: None,
                pid: child.pid,
                process_group: true,
                started_at: Instant::now(),
                finished_at: None,
                output: OutputRing::new(RING_CAP_BYTES),
                notified: false,
                notice: None,
            }),
        });
        tasks.insert(id.clone(), task.clone());
        prune_locked(&mut *tasks);
        drop(tasks);

        let output_task = task.clone();
        let on_chunk: ChunkHandler = Arc::new(move |chunk| output_task.append(chunk));
        let finish_task = task.clone();
        let on_finished = self.on_finished.lock().clone();
        handle.spawn(async move {
            let outcome = command::drive_streaming(
                child,
                None,
                finish_task.cancel.clone(),
                finish_task.notify.clone(),
                usize::MAX,
                on_chunk,
            )
            .await;
            finish_task.finish(on_finished.as_ref(), outcome);
        });

        Ok(StartedTask {
            id,
            command: command.to_string(),
            cwd: cwd.to_string_lossy().into_owned(),
        })
    }

    /// 本会话中该子代理拥有的运行中任务（B-07 parked 判定）
    pub fn has_running_owned_by(&self, session_id: &str, agent_id: &str) -> bool {
        let tasks = self.tasks.lock();
        tasks.values().any(|task| {
            task.session_id == session_id
                && task.owner_agent_id.as_deref() == Some(agent_id)
                && task.is_running()
        })
    }

    /// 读取任务输出；`block=true` 时最多等待 `timeout`（ZCode TaskOutput 语义）。
    /// 终态读取会 claim，抑制随后的完成通知；用户中断本轮时经 cancel/notify 立即返回。
    pub async fn read(
        &self,
        session_id: &str,
        task_id: &str,
        block: bool,
        timeout: Duration,
        abort: Option<(Arc<AtomicBool>, Arc<Notify>)>,
    ) -> Result<TaskRead, String> {
        let task = self.get_for_session(session_id, task_id)?;
        let status = task.status();
        if status.is_terminal() {
            let view = task.view();
            task.claim_terminal();
            return Ok(TaskRead {
                view,
                retrieval: RetrievalStatus::Success,
            });
        }
        if !block || timeout.is_zero() {
            return Ok(TaskRead {
                view: task.view(),
                retrieval: RetrievalStatus::NotReady,
            });
        }

        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            let poll = Duration::from_millis(POLL_INTERVAL_MS).min(remaining);
            if let Some((cancel, notify)) = &abort {
                if cancel.load(Ordering::Relaxed) {
                    return Ok(TaskRead {
                        view: task.view(),
                        retrieval: RetrievalStatus::Aborted,
                    });
                }
                tokio::select! {
                    _ = tokio::time::sleep(poll) => {}
                    _ = notify.notified() => {
                        if cancel.load(Ordering::Relaxed) {
                            return Ok(TaskRead {
                                view: task.view(),
                                retrieval: RetrievalStatus::Aborted,
                            });
                        }
                    }
                }
            } else {
                tokio::time::sleep(poll).await;
            }
            if task.status().is_terminal() {
                let view = task.view();
                task.claim_terminal();
                return Ok(TaskRead {
                    view,
                    retrieval: RetrievalStatus::Success,
                });
            }
        }

        let status = task.status();
        if status.is_terminal() {
            let view = task.view();
            task.claim_terminal();
            return Ok(TaskRead {
                view,
                retrieval: RetrievalStatus::Success,
            });
        }
        Ok(TaskRead {
            view: task.view(),
            retrieval: RetrievalStatus::Timeout,
        })
    }

    /// 停止任务并最多等待 6s 收尾；已终态时直接返回快照（并 claim 通知）。
    pub async fn stop(&self, session_id: &str, task_id: &str) -> Result<TaskView, String> {
        let task = self.get_for_session(session_id, task_id)?;
        let already_terminal = task.status().is_terminal();
        task.request_stop();
        if already_terminal {
            return Ok(task.view());
        }
        let deadline = Instant::now() + Duration::from_millis(STOP_WAIT_MS);
        loop {
            if task.status().is_terminal() {
                return Ok(task.view());
            }
            if Instant::now() >= deadline {
                return Ok(task.view());
            }
            tokio::time::sleep(Duration::from_millis(POLL_INTERVAL_MS)).await;
        }
    }

    /// 取走本会话待注入的终态通知（按完成时间排序；每任务只取一次）
    pub fn take_notices(&self, session_id: &str) -> Vec<String> {
        let tasks: Vec<Arc<BackgroundTask>> = {
            let tasks = self.tasks.lock();
            tasks
                .values()
                .filter(|task| task.session_id == session_id)
                .cloned()
                .collect()
        };
        let mut notices: Vec<(Instant, String)> = Vec::new();
        for task in tasks {
            let mut state = task.state.lock();
            if let Some(text) = state.notice.take() {
                state.notified = true;
                notices.push((state.finished_at.unwrap_or_else(Instant::now), text));
            }
        }
        notices.sort_by_key(|(at, _)| *at);
        notices.into_iter().map(|(_, text)| text).collect()
    }

    /// 系统提示词用：本会话运行中的任务（最多 `max` 条）
    pub fn running_lines(&self, session_id: &str, max: usize) -> Vec<String> {
        let tasks: Vec<Arc<BackgroundTask>> = {
            let tasks = self.tasks.lock();
            tasks
                .values()
                .filter(|task| task.session_id == session_id)
                .cloned()
                .collect()
        };
        let mut running: Vec<(Instant, String)> = Vec::new();
        for task in tasks {
            let state = task.state.lock();
            if state.status != TaskStatus::Running {
                continue;
            }
            let elapsed_ms = state.started_at.elapsed().as_millis().min(u64::MAX as u128) as u64;
            running.push((
                state.started_at,
                format!(
                    "{}：{}（运行中，已运行 {}）",
                    task.id,
                    command_preview(&task.command, COMMAND_PREVIEW_CHARS),
                    format_duration_cn(elapsed_ms)
                ),
            ));
        }
        running.sort_by_key(|(at, _)| *at);
        running
            .into_iter()
            .take(max.max(1))
            .map(|(_, line)| line)
            .collect()
    }

    /// 会话删除：停止该会话的全部任务并移除注册表条目
    pub fn shutdown_session(&self, session_id: &str) {
        let tasks: Vec<Arc<BackgroundTask>> = {
            let tasks = self.tasks.lock();
            tasks
                .values()
                .filter(|task| task.session_id == session_id)
                .cloned()
                .collect()
        };
        for task in &tasks {
            task.request_stop();
            let target = {
                let state = task.state.lock();
                if state.status == TaskStatus::Running {
                    Some((state.pid, state.process_group))
                } else {
                    None
                }
            };
            if let Some((pid, process_group)) = target {
                command::kill_tree_sync(pid, process_group);
            }
        }
        self.tasks
            .lock()
            .retain(|_, task| task.session_id != session_id);
    }

    /// 应用退出：停止全部任务并清理注册表（Drop 兜底再调一次，幂等）
    pub fn shutdown_all(&self) {
        let tasks: Vec<Arc<BackgroundTask>> = self.tasks.lock().values().cloned().collect();
        for task in &tasks {
            task.request_stop();
            let target = {
                let state = task.state.lock();
                if state.status == TaskStatus::Running {
                    Some((state.pid, state.process_group))
                } else {
                    None
                }
            };
            if let Some((pid, process_group)) = target {
                command::kill_tree_sync(pid, process_group);
            }
        }
        self.tasks.lock().clear();
    }

    fn get_for_session(
        &self,
        session_id: &str,
        task_id: &str,
    ) -> Result<Arc<BackgroundTask>, String> {
        let task = self.tasks.lock().get(task_id).cloned();
        let Some(task) = task else {
            return Err(format!(
                "没有找到后台任务 {task_id}（后台任务仅在本次应用运行期间保留，应用重启后失效）"
            ));
        };
        if task.session_id != session_id {
            return Err(format!("没有找到后台任务 {task_id}（不属于当前会话）"));
        }
        Ok(task)
    }
}

impl Drop for BackgroundHub {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}

/* ============ 工具入口 ============ */

/// `run_command(run_in_background=true)` 的执行出口。
/// 子代理轮启动的任务归属该子代理（`input.ownerAgentId`，B-07 parked 路由）。
pub fn start_background_tool(
    state: &TurnRuntime,
    input: &AgentRunInput,
    command: &str,
    cwd: &Path,
) -> ToolOutcome {
    match state.background.start(&input.session_id, input.owner_agent_id.as_deref(), command, cwd) {
        Ok(started) => {
            let text = format!(
                "后台任务已启动。\n- 任务 ID：{}\n- 命令：{}\n- 工作目录：{}\n\n用 task_output 读取输出（持续运行的服务用 block=false，不要反复阻塞等待）；用 task_stop 停止。任务结束时会通知你。",
                started.id, started.command, started.cwd
            );
            let body = format!(
                "$ {}\n\n已在后台启动（任务 ID：{}）",
                started.command, started.id
            );
            ToolOutcome::simple(text)
                .with_payload(json!({
                    "background": true,
                    "taskId": started.id,
                    "command": started.command,
                    "cwd": started.cwd,
                }))
                .with_body(body)
        }
        Err(message) => ToolOutcome::error(message),
    }
}

/// `task_output` 工具：读输出 / 等待终态
pub async fn task_output_tool(
    state: &TurnRuntime,
    input: &AgentRunInput,
    args: &Value,
) -> ToolOutcome {
    let task_id = args
        .get("task_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if task_id.is_empty() {
        return ToolOutcome::error("缺少必填参数 task_id（后台启动结果中的任务 ID）");
    }
    let block = args.get("block").and_then(Value::as_bool).unwrap_or(true);
    let timeout_ms = args
        .get("timeout_ms")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_READ_TIMEOUT_MS)
        .min(MAX_READ_TIMEOUT_MS);
    // 本轮取消通道：block 等待期间用户点停止可立即返回（不引入 600s 卡死）。
    // 子代理轮优先取子代理自身的取消通道（B-07：父轮早已结束，agents 表无条目）
    let abort = if let Some(owner) = input.owner_agent_id.as_deref() {
        state
            .subagents
            .cancel_of(owner)
            .map(|cancel| (cancel, state.subagents.notify_of(owner).unwrap_or_else(|| Arc::new(Notify::new()))))
    } else {
        None
    }
    .or_else(|| {
        let entry = state.agents.lock().get(&input.session_id).cloned();
        entry.map(|entry| (entry.cancel, entry.notify))
    });
    let read = match state
        .background
        .read(
            &input.session_id,
            task_id,
            block,
            Duration::from_millis(timeout_ms),
            abort,
        )
        .await
    {
        Ok(read) => read,
        Err(message) => return ToolOutcome::error(message),
    };
    let view = &read.view;
    let mut payload = json!({
        "background": true,
        "taskId": view.id,
        "taskStatus": view.status.as_str(),
        "command": view.command,
        "outputBytes": view.output_bytes,
        "droppedBytes": view.dropped_bytes,
        "retrieval": read.retrieval.as_str(),
    });
    if let Some(code) = view.exit_code {
        payload["exitCode"] = json!(code);
    }
    ToolOutcome::simple(task_output_text(&read))
        .with_payload(payload)
        .with_body(task_output_body(&read))
}

/// `task_stop` 工具：停止后台任务（结束进程树）
pub async fn task_stop_tool(state: &TurnRuntime, input: &AgentRunInput, args: &Value) -> ToolOutcome {
    let task_id = args
        .get("task_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if task_id.is_empty() {
        return ToolOutcome::error("缺少必填参数 task_id（后台启动结果中的任务 ID）");
    }
    let view = match state.background.stop(&input.session_id, task_id).await {
        Ok(view) => view,
        Err(message) => return ToolOutcome::error(message),
    };
    let text = match view.status {
        TaskStatus::Cancelled => {
            format!("已停止后台任务 {}（命令：{}）。", view.id, view.command)
        }
        TaskStatus::Running => format!(
            "已请求停止后台任务 {}，但进程尚未退出（可能仍在收尾）；稍后可用 task_output 确认状态。",
            view.id
        ),
        _ => format!("后台任务 {} 已结束（{}），无需停止。", view.id, view.status.label_cn()),
    };
    let body = format!("$ {}\n\n{}", view.command, text);
    let mut payload = json!({
        "background": true,
        "taskId": view.id,
        "taskStatus": view.status.as_str(),
        "command": view.command,
    });
    if let Some(code) = view.exit_code {
        payload["exitCode"] = json!(code);
    }
    ToolOutcome::simple(text)
        .with_payload(payload)
        .with_body(body)
}

/// 轮首注入的终态通知消息（外包 ZCode 同款 system-notification 声明）
pub fn notification_message(notices: &[String]) -> String {
    format!("{TASK_NOTIFICATION_PREFIX}{}", notices.join("\n\n"))
}

pub const TASK_NOTIFICATION_PREFIX: &str = "[SYSTEM NOTIFICATION - NOT USER INPUT]\n\
This is an automated background-task event, NOT a message from the user.\n\
Do NOT interpret this as user acknowledgement, confirmation, or response to any pending question.\n\
It is delivered in the same turn as a genuine message from the user — that message IS real user input; this notification is not.\n\n";

/* ============ 纯函数与格式化 ============ */

fn next_task_id() -> String {
    let seq = TASK_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("bg-{}-{seq}", std::process::id())
}

fn command_preview(command: &str, max_chars: usize) -> String {
    let flat = command.split_whitespace().collect::<Vec<_>>().join(" ");
    let max = max_chars.max(1);
    if flat.chars().count() <= max {
        return flat;
    }
    let head: String = flat.chars().take(max.saturating_sub(1)).collect();
    format!("{head}…")
}

/// 跨模块共用的时长中文格式（B-07 子代理通知 / 提示词引用）
pub fn format_duration_cn_pub(ms: u64) -> String {
    format_duration_cn(ms)
}

/// 输出尾部截断（按字符取尾，UTF-8 安全；B-07 后台任务完成注入子代理用）
fn tail_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let head: String = text.chars().skip(count - max_chars).collect();
    format!("…{head}")
}

fn format_duration_cn(ms: u64) -> String {
    let ms = ms.max(1);
    if ms < 1_000 {
        return format!("{ms} 毫秒");
    }
    if ms < 60_000 {
        return format!("{:.1} 秒", ms as f64 / 1000.0);
    }
    let seconds = ms / 1000;
    if seconds < 3_600 {
        return format!("{} 分 {} 秒", seconds / 60, seconds % 60);
    }
    format!("{} 小时 {} 分", seconds / 3_600, (seconds % 3_600) / 60)
}

fn format_bytes(bytes: usize) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MiB", bytes as f64 / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{:.1} KiB", bytes as f64 / 1024.0)
    } else {
        format!("{bytes} 字节")
    }
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn format_notice(
    id: &str,
    command: &str,
    status: TaskStatus,
    exit_code: Option<i32>,
    error: Option<&str>,
    elapsed_ms: u64,
) -> String {
    let command = xml_escape(&command_preview(command, 120));
    let duration = format_duration_cn(elapsed_ms);
    let error_text = error
        .map(xml_escape)
        .unwrap_or_else(|| "未知错误".to_string());
    let summary = match status {
        TaskStatus::Completed => format!(
            "后台命令「{command}」已完成（退出码 {}，用时 {duration}）",
            exit_code.unwrap_or(0)
        ),
        TaskStatus::Failed => match exit_code {
            Some(code) => format!("后台命令「{command}」失败（退出码 {code}，用时 {duration}）"),
            None => format!("后台命令「{command}」失败（{error_text}）"),
        },
        TaskStatus::Cancelled => format!("后台命令「{command}」已停止（用时 {duration}）"),
        TaskStatus::Running => format!("后台命令「{command}」正在运行"),
    };
    let mut lines = vec![
        "<task-notification>".to_string(),
        format!("<task-id>{id}</task-id>"),
        format!("<status>{}</status>", status.as_str()),
    ];
    if let Some(code) = exit_code {
        lines.push(format!("<exit-code>{code}</exit-code>"));
    }
    lines.push(format!("<summary>{summary}</summary>"));
    if let Some(error) = error {
        lines.push(format!("<error>{}</error>", xml_escape(error)));
    }
    lines.push(
        "<note>使用 task_output(block=false) 读取输出尾部；后台任务与输出仅保留在本次应用运行期间。</note>"
            .to_string(),
    );
    lines.push("</task-notification>".to_string());
    lines.join("\n")
}

/// 输出尾部：环形缓冲已丢弃的部分 + 本次视图的 24k 字符截断分别标注
fn output_excerpt(text: &str, dropped_bytes: usize) -> String {
    let mut notes = Vec::new();
    if dropped_bytes > 0 {
        notes.push(format!(
            "[更早的输出已省略约 {}（环形缓冲上限 {} KiB）]",
            format_bytes(dropped_bytes),
            RING_CAP_BYTES / 1024
        ));
    }
    let chars: Vec<char> = text.chars().collect();
    let body = if chars.len() > READ_TAIL_CHARS {
        notes.push(format!(
            "[更早的输出已省略约 {} 字符]",
            chars.len() - READ_TAIL_CHARS
        ));
        chars[chars.len() - READ_TAIL_CHARS..]
            .iter()
            .collect::<String>()
    } else {
        text.to_string()
    };
    let body = if body.trim().is_empty() {
        "（暂无输出）".to_string()
    } else {
        body
    };
    if notes.is_empty() {
        body
    } else {
        format!("{}\n{body}", notes.join("\n"))
    }
}

fn task_output_text(read: &TaskRead) -> String {
    let view = &read.view;
    let mut out = String::new();
    out.push_str(&format!(
        "<retrieval_status>{}</retrieval_status>\n",
        read.retrieval.as_str()
    ));
    out.push_str(&format!("<task_id>{}</task_id>\n", view.id));
    out.push_str(&format!("<status>{}</status>\n", view.status.as_str()));
    if let Some(code) = view.exit_code {
        out.push_str(&format!("<exit_code>{code}</exit_code>\n"));
    }
    out.push_str(&format!(
        "<command>{}</command>\n",
        xml_escape(&view.command)
    ));
    out.push_str(&format!("<elapsed_ms>{}</elapsed_ms>\n", view.elapsed_ms));
    if let Some(error) = &view.error {
        out.push_str(&format!("<error>{}</error>\n", xml_escape(error)));
    }
    out.push_str(&format!(
        "<output>\n{}\n</output>",
        output_excerpt(&view.output, view.dropped_bytes)
    ));
    match read.retrieval {
        RetrievalStatus::Success => {
            if view.status.is_terminal() {
                out.push_str("\n<note>任务已结束；输出为尾部片段，完整输出不持久化。</note>");
            }
        }
        RetrievalStatus::NotReady | RetrievalStatus::Timeout => out.push_str(
            "\n<note>任务仍在运行；稍后再读，或先用 task_output(block=false) 继续其它工作。</note>",
        ),
        RetrievalStatus::Aborted => {
            out.push_str("\n<note>读取等待已被用户中断（本轮已停止）。</note>")
        }
    }
    out
}

fn task_output_body(read: &TaskRead) -> String {
    let view = &read.view;
    let mut lines = vec![format!("$ {}", view.command)];
    if let Some(error) = &view.error {
        lines.push(format!("错误：{error}"));
    }
    if matches!(
        read.retrieval,
        RetrievalStatus::NotReady | RetrievalStatus::Timeout
    ) {
        lines.push("（任务仍在运行，稍后再读）".to_string());
    }
    lines.push(String::new());
    lines.push(output_excerpt(&view.output, view.dropped_bytes));
    lines.join("\n")
}

/// 终态任务裁剪：保留最近 N 条；有未领取通知的任务不裁剪；运行中的任务永远保留
fn prune_locked(tasks: &mut HashMap<String, Arc<BackgroundTask>>) {
    let mut terminal: Vec<(String, String, Instant, bool)> = Vec::new();
    for (id, task) in tasks.iter() {
        let state = task.state.lock();
        if state.status.is_terminal() {
            terminal.push((
                id.clone(),
                task.session_id.clone(),
                state.finished_at.unwrap_or(state.started_at),
                state.notice.is_some(),
            ));
        }
    }

    let mut remove: HashSet<String> = HashSet::new();
    // 每会话上限
    let mut by_session: HashMap<&str, Vec<&(String, String, Instant, bool)>> = HashMap::new();
    for entry in &terminal {
        by_session.entry(entry.1.as_str()).or_default().push(entry);
    }
    for entries in by_session.values_mut() {
        entries.sort_by_key(|entry| entry.2);
        if entries.len() > MAX_TERMINAL_PER_SESSION {
            let overflow = entries.len() - MAX_TERMINAL_PER_SESSION;
            for entry in entries.iter().take(overflow) {
                if !entry.3 {
                    remove.insert(entry.0.clone());
                }
            }
        }
    }
    // 全局上限
    terminal.sort_by_key(|entry| entry.2);
    if terminal.len() > MAX_TERMINAL_TOTAL {
        let overflow = terminal.len() - MAX_TERMINAL_TOTAL;
        for entry in terminal.iter().take(overflow) {
            if !entry.3 {
                remove.insert(entry.0.clone());
            }
        }
    }

    for id in remove {
        tasks.remove(&id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_cwd() -> std::path::PathBuf {
        std::env::temp_dir()
    }

    fn sleep_command() -> &'static str {
        if cfg!(windows) {
            "Start-Sleep -Seconds 30"
        } else {
            "sleep 30"
        }
    }

    #[test]
    fn output_ring_keeps_tail_and_counts_dropped() {
        let mut ring = OutputRing::new(8);
        ring.push("abcdef");
        ring.push("ghij");
        assert_eq!(ring.text(), "cdefghij");
        assert_eq!(ring.total_bytes(), 10);
        assert_eq!(ring.dropped_bytes(), 2);
    }

    #[test]
    fn output_ring_trims_at_char_boundary() {
        let mut ring = OutputRing::new(4);
        ring.push("方寸阁");
        // 9 字节 > 4；裁剪点 5 落在「寸」中间，回退到 6 → 只保留「阁」
        assert_eq!(ring.text(), "阁");
        assert_eq!(ring.dropped_bytes(), 6);
        assert_eq!(ring.total_bytes(), 9);
    }

    #[test]
    fn task_notification_wraps_system_notice() {
        let notice = format_notice(
            "bg-1",
            "echo <hi>",
            TaskStatus::Completed,
            Some(0),
            None,
            1_234,
        );
        let message = notification_message(&[notice]);
        assert!(message.starts_with(TASK_NOTIFICATION_PREFIX), "{message}");
        assert!(message.contains("<task-id>bg-1</task-id>"), "{message}");
        assert!(message.contains("<status>completed</status>"), "{message}");
        assert!(message.contains("&lt;hi&gt;"), "{message}");
        assert!(message.contains("task_output(block=false)"), "{message}");
    }

    #[test]
    fn output_excerpt_marks_ring_and_view_truncation() {
        let text = "x".repeat(READ_TAIL_CHARS + 10);
        let excerpt = output_excerpt(&text, 1024);
        assert!(excerpt.contains("环形缓冲上限"), "{excerpt}");
        assert!(excerpt.contains("省略约 10 字符"), "{excerpt}");
        assert_eq!(
            excerpt.chars().filter(|ch| *ch == 'x').count(),
            READ_TAIL_CHARS
        );
        assert_eq!(output_excerpt("  \n", 0), "（暂无输出）");
    }

    #[test]
    fn duration_formats() {
        assert_eq!(format_duration_cn(500), "500 毫秒");
        assert_eq!(format_duration_cn(1_500), "1.5 秒");
        assert_eq!(format_duration_cn(125_000), "2 分 5 秒");
        assert_eq!(format_duration_cn(3_725_000), "1 小时 2 分");
    }

    #[test]
    fn command_preview_flattens_newlines_and_truncates() {
        assert_eq!(command_preview("npm  run\n dev", 80), "npm run dev");
        let preview = command_preview(&"a".repeat(100), 10);
        assert_eq!(preview.chars().count(), 10);
        assert!(preview.ends_with('…'));
    }

    #[tokio::test]
    async fn background_echo_read_completes_and_claims_notice() {
        let hub = BackgroundHub::new();
        let started = hub
            .start("s1", None, "echo sanctum-bg", &temp_cwd())
            .expect("后台启动应成功");
        let read = hub
            .read("s1", &started.id, true, Duration::from_secs(20), None)
            .await
            .expect("读取应成功");
        assert_eq!(read.retrieval, RetrievalStatus::Success);
        assert_eq!(read.view.status, TaskStatus::Completed);
        assert_eq!(read.view.exit_code, Some(0));
        assert!(
            read.view.output.contains("sanctum-bg"),
            "输出：{}",
            read.view.output
        );
        // 终态读取 claim → 不再生成完成通知
        assert!(hub.take_notices("s1").is_empty());
    }

    #[tokio::test]
    async fn background_notice_is_taken_once() {
        let hub = BackgroundHub::new();
        let started = hub
            .start("s1", None, "echo sanctum-notice", &temp_cwd())
            .expect("后台启动应成功");
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let status = {
                let task = hub
                    .tasks
                    .lock()
                    .get(&started.id)
                    .cloned()
                    .expect("任务应存在");
                task.status()
            };
            if status.is_terminal() {
                break;
            }
            assert!(Instant::now() < deadline, "后台命令未在 20s 内结束");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let notices = hub.take_notices("s1");
        assert_eq!(notices.len(), 1, "{notices:?}");
        assert!(notices[0].contains("<task-id>"), "{notices:?}");
        assert!(hub.take_notices("s1").is_empty());
        assert!(hub.take_notices("other").is_empty());
    }

    #[tokio::test]
    async fn background_stop_cancels_task() {
        let hub = BackgroundHub::new();
        let started = hub
            .start("s1", None, sleep_command(), &temp_cwd())
            .expect("后台启动应成功");
        tokio::time::sleep(Duration::from_millis(200)).await;
        let view = hub.stop("s1", &started.id).await.expect("停止应成功");
        assert_eq!(
            view.status,
            TaskStatus::Cancelled,
            "实际：{:?}",
            view.status
        );
        assert!(hub.take_notices("s1").is_empty());
    }

    #[tokio::test]
    async fn background_tasks_are_isolated_by_session() {
        let hub = BackgroundHub::new();
        let started = hub
            .start("s1", None, "echo isolated", &temp_cwd())
            .expect("后台启动应成功");
        let error = hub
            .read("s2", &started.id, false, Duration::ZERO, None)
            .await
            .expect_err("跨会话读取应被拒绝");
        assert!(error.contains("不属于当前会话"), "{error}");
        assert!(hub.running_lines("s2", 8).is_empty());
        hub.stop("s1", &started.id).await.expect("停止应成功");
    }

    #[tokio::test]
    async fn running_lines_list_only_running_tasks() {
        let hub = BackgroundHub::new();
        let started = hub
            .start("s1", None, sleep_command(), &temp_cwd())
            .expect("后台启动应成功");
        let lines = hub.running_lines("s1", 8);
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(lines[0].contains(&started.id), "{lines:?}");
        assert!(lines[0].contains("运行中"), "{lines:?}");
        hub.stop("s1", &started.id).await.expect("停止应成功");
        // stop 内部最多等 STOP_WAIT_MS；全量测试并发时进程树回收可能更慢，
        // 这里显式等待终态，避免偶发时序失败。
        let deadline = Instant::now() + Duration::from_secs(15);
        while !hub.running_lines("s1", 8).is_empty() {
            assert!(Instant::now() < deadline, "停止后任务仍未进入终态");
            tokio::time::sleep(Duration::from_millis(POLL_INTERVAL_MS)).await;
        }
    }
}
