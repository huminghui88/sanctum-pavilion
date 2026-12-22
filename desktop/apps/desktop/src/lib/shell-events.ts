/**
 * 桌面壳事件名（B-21）：与 Rust `shell.rs` 的 `TRAY_NEW_TASK_EVENT` 保持一致。
 * Tauri event 不做 codegen，改名前需两端同步。
 */
export const TRAY_NEW_TASK_EVENT = "tray-new-task"
