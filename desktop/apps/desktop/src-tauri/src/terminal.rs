//! 终端面板轻量执行（A-07）：用户主动输入的命令，一条命令一个进程。
//!
//! 边界（对标 ZCode 终端但按方寸阁裁剪）：
//! - 不走智能体审批（终端本身就是用户的直接操作），但 cwd 仍严格限定在
//!   项目工作区根 / 无项目会话的私有 scratch 内；
//! - 不做 PTY / stdin 交互，`cd` / 环境变量不跨命令保留；需要交互式程序
//!   （vim / ssh / REPL）时使用完整 PTY 档（后续任务）；
//! - 输出经 `Channel` 流式推送，停止按钮 / Ctrl+C 结束进程树；
//! - 单路输出上限 2MB，超出后继续排空管道但不再发送。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::State;
use tokio::sync::{mpsc, Notify};

use crate::agent::tools::command::{self, StreamChunk};
use crate::error::{AppError, AppResult};
use crate::AppState;

/// 单条终端命令的取消句柄
#[derive(Clone)]
pub struct TerminalHandle {
    pub cancel: Arc<AtomicBool>,
    pub notify: Arc<Notify>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalRunInput {
    pub session_id: String,
    #[serde(default)]
    pub workspace_roots: Vec<String>,
    pub command: String,
    #[serde(default)]
    pub cwd: Option<String>,
    /// 缺省 / 0 = 不限时；显式值钳制到 [5s, 2h]
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TerminalEvent {
    Started {
        #[serde(rename = "runId")]
        run_id: String,
        cwd: String,
    },
    Output {
        stream: &'static str,
        data: String,
    },
    Exit {
        #[serde(rename = "exitCode")]
        exit_code: Option<i32>,
        #[serde(rename = "timedOut")]
        timed_out: bool,
        cancelled: bool,
        truncated: bool,
        #[serde(rename = "elapsedMs")]
        elapsed_ms: u64,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalRunOutcome {
    pub run_id: String,
    pub cwd: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub cancelled: bool,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

static RUN_SEQUENCE: AtomicU64 = AtomicU64::new(1);
/// 命令长度上限（字节）：防止把巨型脚本塞进单条 IPC
const MAX_COMMAND_BYTES: usize = 32 * 1024;

fn next_run_id() -> String {
    format!(
        "term-{}-{}",
        std::process::id(),
        RUN_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    )
}

/// 执行终端命令：事件经 Channel 流式推送，返回结束状态。
#[tauri::command]
pub async fn terminal_run(
    state: State<'_, AppState>,
    input: TerminalRunInput,
    on_event: Channel<TerminalEvent>,
) -> AppResult<TerminalRunOutcome> {
    let command_line = input.command.trim();
    if command_line.is_empty() {
        return Err(AppError::msg("终端命令不能为空"));
    }
    if command_line.len() > MAX_COMMAND_BYTES {
        return Err(AppError::msg(format!(
            "终端命令过长（上限 {} KB）",
            MAX_COMMAND_BYTES / 1024
        )));
    }

    // 项目会话用前端传入的当前工作区根；无项目会话使用会话私有 scratch。
    // 两者都经 resolve_cwd_in_roots 做 canonicalize 包含校验（防 .. / 符号链接）。
    let roots = if input.workspace_roots.iter().any(|root| !root.trim().is_empty()) {
        input.workspace_roots.clone()
    } else {
        let session_id = input.session_id.trim();
        if session_id.is_empty() {
            return Err(AppError::msg(
                "当前没有可用的工作区目录，无法执行终端命令",
            ));
        }
        let scratch = crate::paths::agent_scratch_dir(session_id)?;
        vec![scratch.to_string_lossy().to_string()]
    };
    let cwd = crate::agent::tools::resolve_cwd_in_roots(&roots, input.cwd.as_deref())
        .map_err(AppError::msg)?;
    let cwd_text = cwd.to_string_lossy().to_string();
    let timeout = match input.timeout_ms {
        None | Some(0) => None,
        Some(ms) => Some(Duration::from_millis(ms.clamp(5_000, 7_200_000))),
    };

    let run_id = next_run_id();
    let handle = TerminalHandle {
        cancel: Arc::new(AtomicBool::new(false)),
        notify: Arc::new(Notify::new()),
    };
    state.terminal_runs.lock().insert(run_id.clone(), handle.clone());

    /// 无论正常结束、出错还是命令被丢弃，注册表条目都必须清理
    struct RunGuard<'a> {
        state: &'a AppState,
        run_id: String,
    }
    impl Drop for RunGuard<'_> {
        fn drop(&mut self) {
            self.state.terminal_runs.lock().remove(&self.run_id);
        }
    }
    let _guard = RunGuard { state: state.inner(), run_id: run_id.clone() };

    // 事件通道：forward 任务独占 Tauri Channel；Started / Exit 与输出块都从这里排队，
    // 保证事件顺序（started → output… → exit）且不依赖 Channel 是否可 Clone。
    let (event_tx, mut event_rx) = mpsc::unbounded_channel::<TerminalEvent>();
    let forward_cancel = handle.cancel.clone();
    let forward_notify = handle.notify.clone();
    let forward = tokio::spawn(async move {
        while let Some(event) = event_rx.recv().await {
            if on_event.send(event).is_err() {
                // 前端已关闭面板：停止进程，避免无主的常驻命令
                forward_cancel.store(true, Ordering::Relaxed);
                forward_notify.notify_one();
                break;
            }
        }
    });
    let _ = event_tx.send(TerminalEvent::Started { run_id: run_id.clone(), cwd: cwd_text.clone() });

    let (tx, mut rx) = mpsc::unbounded_channel::<StreamChunk>();
    let chunk_events = event_tx.clone();
    let pump = tokio::spawn(async move {
        while let Some(chunk) = rx.recv().await {
            let event = match chunk {
                StreamChunk::Stdout(data) => TerminalEvent::Output { stream: "stdout", data },
                StreamChunk::Stderr(data) => TerminalEvent::Output { stream: "stderr", data },
            };
            if chunk_events.send(event).is_err() {
                break;
            }
        }
    });

    let result = command::run_streaming(
        command_line,
        Some(&cwd),
        timeout,
        handle.cancel.clone(),
        handle.notify.clone(),
        tx,
    )
    .await;
    pump.await.ok();

    let outcome = result.map_err(AppError::msg)?;
    let _ = event_tx.send(TerminalEvent::Exit {
        exit_code: outcome.exit_code,
        timed_out: outcome.timed_out,
        cancelled: outcome.cancelled,
        truncated: outcome.truncated,
        elapsed_ms: outcome.elapsed_ms,
    });
    drop(event_tx);
    forward.await.ok();

    Ok(TerminalRunOutcome {
        run_id,
        cwd: cwd_text,
        exit_code: outcome.exit_code,
        timed_out: outcome.timed_out,
        cancelled: outcome.cancelled,
        truncated: outcome.truncated,
        elapsed_ms: outcome.elapsed_ms,
    })
}

/// 停止终端命令：置取消标记并唤醒 run_streaming 的等待分支。
/// 返回 false 表示该 run 已结束 / 不存在。
#[tauri::command]
pub fn terminal_kill(state: State<'_, AppState>, run_id: String) -> bool {
    let handle = state.terminal_runs.lock().get(&run_id).cloned();
    let Some(handle) = handle else {
        return false;
    };
    handle.cancel.store(true, Ordering::Relaxed);
    // notify_one 会为尚未开始等待的 notified() 保留一个许可，避免「刚点停止
    // 但 run_streaming 还没进入 select」的竞态窗口。
    handle.notify.notify_one();
    true
}
