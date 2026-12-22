//! 系统通知（B-22）：轮次终态 / 审批等待 / 队列任务完成的桌面提醒。
//!
//! 对标 ZCode `desktopNotifications.ts` 的职责边界：前端按界面语言生成文案并给出
//! 归属会话，Rust 只做平台展示、焦点抑制、去重与点击回调。
//! - 主窗口聚焦时不打扰（与 ZCode `isAnyAppWindowFocused` 同口径）；
//! - 3 秒去重（键 `${status}:${dedupeId}`；审批传 stepId，轮次传 assistantId，
//!   避免同一会话连续两次审批 / 连续出队被吞）；
//! - 点击：从通知 `extra.taskId` 取归属会话 → 唤起主窗口（show → unminimize →
//!   set_focus）→ `emit("notification-click", taskId)`，由前端切到对应会话；
//! - 展示走 tauri-plugin-notification 的 Rust API（桌面端 action 上报自 2.6.0 起，
//!   要求展示前已注册 on_action handler）。
//!
//! 已知平台边界：Windows 只在 toast 仍在屏时上报点击（进入操作中心后点击不再
//! 回到本进程）；开发模式（target/debug）插件不设置 AppUserModelID，toast 来源
//! 可能显示为 PowerShell，安装包使用 bundle identifier。

use std::collections::HashMap;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;

use crate::error::{AppError, AppResult};
use crate::shell;

/// 前端 `listen` 的通知点击事件（Rust → WebView，载荷为归属会话 id）
pub const NOTIFICATION_CLICK_EVENT: &str = "notification-click";
/// 通知点击后回传会话 id 的自定义字段（随 NotificationData 序列化）
const TASK_ID_EXTRA_KEY: &str = "taskId";
/// 与 ZCode `TASK_NOTIFICATION_DEDUPE_WINDOW_MS` 对齐
const DEDUPE_WINDOW: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationStatus {
    Completed,
    Failed,
    PermissionRequest,
    ElicitationRequest,
}

impl NotificationStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::PermissionRequest => "permission_request",
            Self::ElicitationRequest => "elicitation_request",
        }
    }
}

/// 前端 → Rust 的通知载荷（与 `lib/tauri.ts` 的同名类型对齐）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskNotificationPayload {
    pub task_id: String,
    pub status: NotificationStatus,
    /// 去重判别：审批为 stepId、轮次为 assistantId；缺省回退 taskId
    #[serde(default)]
    pub dedupe_id: Option<String>,
    pub title: String,
    pub body: String,
}

impl TaskNotificationPayload {
    fn dedupe_key(&self) -> String {
        let discriminator = self.dedupe_id.as_deref().unwrap_or(&self.task_id);
        format!("{}:{}", self.status.as_str(), discriminator)
    }
}

/// 通知去重状态。只保留最近 3 秒内的键；展示失败 / 跳过不需要额外清理。
#[derive(Default)]
pub struct NotificationState {
    recent: Mutex<HashMap<String, Instant>>,
}

impl NotificationState {
    fn should_suppress(&self, key: &str) -> bool {
        should_suppress(&mut self.recent.lock(), key, Instant::now())
    }
}

/// 去重判定（纯函数，`now` 显式传入便于单测）：
/// 先清过期键，命中窗口内返回 true，否则登记当前键。
fn should_suppress(recent: &mut HashMap<String, Instant>, key: &str, now: Instant) -> bool {
    recent.retain(|_, at| now.saturating_duration_since(*at) < DEDUPE_WINDOW);
    if recent.contains_key(key) {
        return true;
    }
    recent.insert(key.to_string(), now);
    false
}

fn main_window_focused(app: &AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|window| window.is_focused().ok())
        .unwrap_or(false)
}

/// 展示一条任务通知；返回是否真正弹出（聚焦 / 空文案 / 去重命中 / 发送失败均 false）。
#[tauri::command]
pub fn show_task_notification(
    app: AppHandle,
    state: State<'_, NotificationState>,
    payload: TaskNotificationPayload,
) -> AppResult<bool> {
    let title = payload.title.trim();
    let body = payload.body.trim();
    // 文案必须由前端按界面语言生成（与 ZCode 一致）：缺失时直接拒绝，不在后端硬编码兜底
    if title.is_empty() || body.is_empty() {
        return Ok(false);
    }
    // 窗口在前台时用户已能看到结果 / 审批卡，不打扰（ZCode isAnyAppWindowFocused 同口径）
    if main_window_focused(&app) {
        return Ok(false);
    }
    if state.should_suppress(&payload.dedupe_key()) {
        return Ok(false);
    }
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .extra(TASK_ID_EXTRA_KEY, payload.task_id.as_str())
        .show()
        .map_err(|error| AppError::msg(format!("系统通知发送失败：{error}")))?;
    Ok(true)
}

/// 注册通知点击回调（setup 阶段调用一次）。
///
/// 点击 toast 本体时 actionId 为 `"tap"`；后续动作按钮 / 关闭不在这里处理。
pub fn install(app: &AppHandle) -> tauri_plugin_notification::Result<()> {
    let handle = app.clone();
    app.notification().on_action(move |performed| {
        if performed.action_id() != "tap" {
            return;
        }
        let Some(task_id) = performed
            .notification()
            .and_then(|notification| notification.extra().get(TASK_ID_EXTRA_KEY))
            .and_then(|value| value.as_str())
            .map(str::to_owned)
        else {
            return;
        };
        // 与托盘「新建任务」同序：先把窗口带回前台，再把归属会话交给前端
        shell::reveal_main_window(&handle);
        let _ = handle.emit(NOTIFICATION_CLICK_EVENT, task_id);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dedupe_suppresses_within_window_and_expires() {
        let mut recent = HashMap::new();
        let start = Instant::now();
        assert!(!should_suppress(&mut recent, "completed:s-1:turn-1", start));
        assert!(should_suppress(
            &mut recent,
            "completed:s-1:turn-1",
            start + Duration::from_millis(2_999)
        ));
        assert!(!should_suppress(
            &mut recent,
            "completed:s-1:turn-1",
            start + Duration::from_secs(3)
        ));
        // 不同键互不影响
        assert!(!should_suppress(
            &mut recent,
            "permission_request:step-1",
            start + Duration::from_secs(3)
        ));
    }

    #[test]
    fn payload_wire_shape_uses_camel_case_and_snake_case_status() {
        let payload: TaskNotificationPayload = serde_json::from_value(json!({
            "taskId": "s-1",
            "status": "permission_request",
            "dedupeId": "step-1",
            "title": "需要你的确认",
            "body": "git status"
        }))
        .expect("payload should deserialize");
        assert_eq!(payload.task_id, "s-1");
        assert_eq!(payload.status, NotificationStatus::PermissionRequest);
        assert_eq!(payload.dedupe_id.as_deref(), Some("step-1"));
        assert_eq!(payload.dedupe_key(), "permission_request:step-1");
    }

    #[test]
    fn dedupe_key_falls_back_to_task_id_and_keeps_statuses_apart() {
        let completed = TaskNotificationPayload {
            task_id: "s-1".into(),
            status: NotificationStatus::Completed,
            dedupe_id: None,
            title: "任务已完成".into(),
            body: "任务：示例".into(),
        };
        let failed = TaskNotificationPayload {
            status: NotificationStatus::Failed,
            ..completed.clone()
        };
        assert_eq!(completed.dedupe_key(), "completed:s-1");
        assert_eq!(failed.dedupe_key(), "failed:s-1");
        assert_ne!(completed.dedupe_key(), failed.dedupe_key());
    }
}
