/**
 * 桌面壳事件名（B-21）：与 Rust `shell.rs` 的常量保持一致。
 * Tauri event 不做 codegen，改名前需两端同步。
 */
export const TRAY_NEW_TASK_EVENT = "tray-new-task"
/** 关闭窗口时 Rust 请求前端弹确认框 */
export const CLOSE_REQUESTED_EVENT = "close-requested"
/** 弹窗「记住我的选择」后通知设置页刷新 */
export const CLOSE_BEHAVIOR_CHANGED_EVENT = "close-behavior-changed"
/** 点击系统通知（B-22）：载荷为归属会话 id，前端切到该会话 */
export const NOTIFICATION_CLICK_EVENT = "notification-click"
