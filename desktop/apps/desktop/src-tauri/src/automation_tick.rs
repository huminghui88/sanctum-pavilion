//! 定时任务唤醒 tick（B-24）。
//!
//! 方寸阁的定时任务定义与执行都在前端：会话 / 消息的唯一权威是前端 store，
//! Rust 侧后台造会话会与镜像持久化、审批与通知桥冲突。因此这里只做一件极薄的事：
//! 每 20 秒向 WebView 发一次 `automation-tick`，让渲染层在窗口隐藏 / 最小化、
//! `setInterval` 被浏览器节流时仍能及时评估到期任务。
//!
//! 真正的到期判定、错过语义（>5 分钟跳过）与执行由 `automation-runner.tsx` 负责；
//! 本模块不读库、不加锁、不持任何状态。

use std::time::Duration;

use tauri::{AppHandle, Emitter};

/// 前端 `listen` 的唤醒事件（Rust → WebView，无载荷）
pub const AUTOMATION_TICK_EVENT: &str = "automation-tick";
/// 与 ZCode scheduler 轮询间隔一致（cron 最小粒度为分钟）
const TICK_INTERVAL: Duration = Duration::from_secs(20);

/// 启动常驻唤醒任务（setup 阶段调用一次；单实例插件保证只有一个进程）
pub fn spawn(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(TICK_INTERVAL);
        // 休眠 / 阻塞恢复后不补发积压 tick（错过语义由前端按 5 分钟宽限判定）
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            let _ = app.emit(AUTOMATION_TICK_EVENT, ());
        }
    });
}
