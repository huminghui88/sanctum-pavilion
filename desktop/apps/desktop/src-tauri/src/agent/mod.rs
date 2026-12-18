//! 智能体轮次循环（对标 ZCode 的 tool-calling loop）。
//!
//! 单一 while 循环：流式调模型（带工具面）→ 无 tool call 即最终回答；有
//! tool call 则 assistant 入史 → 执行工具（步骤卡 + HITL 审批闸门）→ tool
//! result 入史 → 下一圈。工具结果与最终回答在同一个对话循环里，模型天然
//! 能看到自己刚写了什么文件。
//!
//! 模块分层：
//! - `protocol`：事件信封与 IPC 契约类型（serde 形状单测守护）；
//! - `history`：provider 无关历史 → 双协议线上格式的纯投影；
//! - `prompt`：会话系统提示词构建；
//! - `compact`：轮内上下文压缩（microcompact + reactive 摘要；A-04/B-03）；
//! - `tools`：工具注册表（schema / 步骤描述 / 风险分类 / 真实执行）；
//! - `loop`（raw identifier）：轮次循环（模型步 + 工具批次 + 审批闸门 + 中断收敛）。

pub mod compact;
pub mod history;
pub mod prompt;
pub mod protocol;
pub mod r#loop;
pub mod tools;

use std::sync::{atomic::AtomicBool, Arc};

use tokio::sync::{mpsc, Notify};

use protocol::ConfirmResponse;

/// 进行中的一轮智能体工作流（session_id → 控制通道）。
/// 与 AppState.streams（对话流）分开：agent 循环还需要「审批应答」与「唤醒中断」两条通道。
#[derive(Clone)]
pub struct AgentEntry {
    pub cancel: Arc<AtomicBool>,
    /// 取消时唤醒挂在 sleep / 审批等待上的任务（AtomicBool 自身不可 await）
    pub notify: Arc<Notify>,
    /// 前端 agent_confirm 的落定回包（question 类请求附带答案）
    pub confirm_tx: mpsc::UnboundedSender<ConfirmResponse>,
}

impl AgentEntry {
    pub fn new(confirm_tx: mpsc::UnboundedSender<ConfirmResponse>) -> Self {
        Self {
            cancel: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(Notify::new()),
            confirm_tx,
        }
    }

    pub fn aborted(&self) -> bool {
        self.cancel.load(std::sync::atomic::Ordering::Relaxed)
    }
}
