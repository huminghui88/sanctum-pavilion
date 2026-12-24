//! 智能体轮次循环（对标 ZCode 的 tool-calling loop）。
//!
//! 单一 while 循环：流式调模型（带工具面）→ 无 tool call 即最终回答；有
//! tool call 则 assistant 入史 → 执行工具（步骤卡 + HITL 审批闸门）→ tool
//! result 入史 → 下一圈。工具结果与最终回答在同一个对话循环里，模型天然
//! 能看到自己刚写了什么文件。
//!
//! 模块分层：
//! - `protocol`：事件信封与 IPC 契约类型（serde 形状单测守护）；
//! - `breakdown`：上下文构成分解（B-20：系统 / 技能 / 工具面 / 消息 / 知识库）；
//! - `history`：provider 无关历史 → 双协议线上格式的纯投影；
//! - `prompt`：会话系统提示词构建；
//! - `commands`：执行指令（`/review` 等）→ 本轮系统提示词工作方式模板（A-06）；
//! - `produced`：轮末登记命令 / 脚本生成的交付文件（A-31）；
//! - `compact`：轮内上下文压缩（microcompact + reactive 摘要；A-04/B-03）；
//! - `title`：会话标题生成的提示词与输出清洗（B-12）；
//! - `tools`：工具注册表（schema / 步骤描述 / 风险分类 / 真实执行）；
//! - `background`：后台命令注册表（B-06）；
//! - `subagent`：子代理注册表与 profile（B-07）；
//! - `session_control`：会话控制工具面（B-15：list / send / wait + 请求桥）；
//! - `memory`：跨会话记忆（B-14：kv 条目 + 动态段注入 + 辅模型自动提取）；
//! - `loop`（raw identifier）：轮次循环（模型步 + 工具批次 + 审批闸门 + 中断收敛）。

pub mod background;
pub mod breakdown;
pub mod commands;
pub mod compact;
pub mod history;
pub mod memory;
pub mod produced;
pub mod prompt;
pub mod protocol;
pub mod r#loop;
pub mod session_control;
pub mod subagent;
pub mod title;
pub mod tools;

use std::collections::HashMap;
use std::sync::{atomic::AtomicBool, Arc};

use parking_lot::Mutex;
use tokio::sync::{mpsc, Notify};

use protocol::ConfirmResponse;

/// 运行中追加的一条输入（B-04 guide，对标 ZCode `TurnSteerInput`）。
/// 队列本身由前端随会话持有；这里只承载「已请求注入当前轮」的待消费项，
/// 循环在模型步边界取走并写入历史。
#[derive(Debug, Clone)]
pub struct SteerInput {
    pub id: String,
    pub text: String,
}

/// 进行中的一轮智能体工作流（session_id → 控制通道）。
/// 与 AppState.streams（对话流）分开：agent 循环还需要「审批应答」「唤醒中断」
/// 与「运行中追加输入」三条通道。
#[derive(Clone)]
pub struct AgentEntry {
    pub cancel: Arc<AtomicBool>,
    /// 取消时唤醒挂在 sleep / 审批等待上的任务（AtomicBool 自身不可 await）
    pub notify: Arc<Notify>,
    /// 前端 agent_confirm 的落定回包（question 类请求附带答案）
    pub confirm_tx: mpsc::UnboundedSender<ConfirmResponse>,
    /// 运行中追加输入（agent_steer）：循环在模型步边界消费
    pub steer_tx: mpsc::UnboundedSender<SteerInput>,
}

impl AgentEntry {
    pub fn new(
        confirm_tx: mpsc::UnboundedSender<ConfirmResponse>,
        steer_tx: mpsc::UnboundedSender<SteerInput>,
    ) -> Self {
        Self {
            cancel: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(Notify::new()),
            confirm_tx,
            steer_tx,
        }
    }

    pub fn aborted(&self) -> bool {
        self.cancel.load(std::sync::atomic::Ordering::Relaxed)
    }
}

/// 轮次循环持有的运行时切片（B-07）：`AppState` 的可克隆镜像——字段名与
/// `AppState` 一致，`AppState` 经 `Deref` 透明借用，子代理后台轮则按值克隆
/// 后交给 `tokio::spawn`（脱离父任务生命周期独立运行）。常驻 PTY 终端
/// 注册表（`AppState.terminal`）是终端面板专属，不在此列。
#[derive(Clone)]
pub struct TurnRuntime {
    pub db: Arc<Mutex<rusqlite::Connection>>,
    pub fts: Arc<Mutex<crate::fts::FtsIndex>>,
    pub vectors: Arc<Mutex<crate::vecs::VectorStore>>,
    /// 供应商 HTTP 客户端（reqwest 内部 Arc，clone 廉价）
    pub client: reqwest::Client,
    /// 进行中的智能体轮次（sessionId → 取消标记 + 审批应答通道）
    pub agents: Arc<Mutex<HashMap<String, AgentEntry>>>,
    /// 跨轮存活的后台命令注册表（B-06）
    pub background: Arc<background::BackgroundHub>,
    /// 浏览器面板桥（B-26）
    pub browser: Arc<crate::browser::BrowserBridge>,
    /// MCP 服务器连接池（A-01）
    pub mcp: Arc<crate::mcp::McpPool>,
    /// 子代理注册表（B-07）
    pub subagents: Arc<subagent::SubagentHub>,
    /// 会话控制请求桥（B-15：Rust 工具 → 渲染层执行）
    pub session_control: Arc<session_control::SessionControlBridge>,
}
