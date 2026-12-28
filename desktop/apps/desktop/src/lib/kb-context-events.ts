/**
 * 索引增强（上下文卡）相关 Tauri 事件名：与 Rust `context.rs` 的
 * `CONTEXT_PROGRESS_EVENT` 保持一致。Tauri event 不做 codegen，改名前两端同步。
 */
export const CONTEXT_PROGRESS_EVENT = "kb-context-progress"
