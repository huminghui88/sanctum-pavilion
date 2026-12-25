//! 启动门闩：数据层初始化移到工作线程后，前端靠它判断「后端可以接命令了」。
//!
//! 关键约束：`boot_state` **不能**取 `State<AppState>`——数据层还没就绪时
//! AppState 尚未 manage，取状态会直接报错。门闩本身因此在 Builder 阶段就
//! manage 进来（见 `lib.rs::run`），只有 `ready` 之后前端才发起 `db_load_all`。
//!
//! 失败不再 panic：panic 发生在工作线程里不会被 Tauri 捕获，窗口会永远停在
//! 启动层。这里把错误写进门闩，由启动层 / BootGate 展示「启动失败」并允许退出。

use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, State};

/// 启动各阶段耗时（毫秒）。只用于诊断日志（设置 → 关于 → 诊断日志）。
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootMetrics {
    /// 进程启动 → setup 开始（Tauri 插件初始化 / 单实例拦截等）
    pub launch_ms: u64,
    /// 主线程：存储根解析 + 旧布局折叠 + webview 数据目录（不含建窗）
    pub paths_ms: u64,
    /// 主窗口创建完成（WebView2 环境 + 窗口；从 setup 开始计）
    pub window_ms: u64,
    /// 原生启动窗创建 + 首帧（0 = 未启用 / 创建失败，HTML 启动层兜底）
    pub splash_ms: u64,
    /// 本次是否使用原生启动窗
    pub native_splash: bool,
    /// 待恢复快照消费（无待恢复时接近 0）
    pub restore_ms: u64,
    /// SQLite 打开 + schema 迁移
    pub db_open_ms: u64,
    /// Tantivy 打开 + 索引版本校验 / 必要时重建
    pub fts_ms: u64,
    /// AppState 装配与清扫
    pub state_ms: u64,
    /// 工作线程总耗时
    pub total_ms: u64,
    /// 每次启动的全库快照已移出关键路径（后台线程执行）
    pub snapshot_deferred: bool,
}

#[derive(Default)]
pub struct BootGate {
    ready: AtomicBool,
    error: Mutex<Option<String>>,
    metrics: Mutex<BootMetrics>,
}

impl BootGate {
    pub fn mark_ready(&self, metrics: BootMetrics) {
        *self.metrics.lock() = metrics;
        self.ready.store(true, Ordering::SeqCst);
    }

    pub fn mark_failed(&self, message: impl Into<String>) {
        *self.error.lock() = Some(message.into());
    }

    fn snapshot(&self) -> BootSnapshot {
        BootSnapshot {
            ready: self.ready.load(Ordering::SeqCst),
            error: self.error.lock().clone(),
            metrics: self.metrics.lock().clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootSnapshot {
    pub ready: bool,
    pub error: Option<String>,
    pub metrics: BootMetrics,
}

/// 前端启动轮询入口：数据层未就绪也必须能调用（不依赖 AppState）。
#[tauri::command]
pub fn boot_state(gate: State<'_, BootGate>) -> BootSnapshot {
    gate.snapshot()
}

/// 启动层「退出应用」：初始化失败 / 长时间卡住时的逃生口。
#[tauri::command]
pub fn boot_exit(app: AppHandle) {
    app.exit(0);
}
