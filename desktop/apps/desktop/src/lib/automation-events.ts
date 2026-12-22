/**
 * 定时任务调度唤醒事件（B-24）。
 *
 * Rust 侧 `automation_tick.rs` 每 20s 发一次；渲染层只把它当作「该重新评估
 * 到期任务了」的提示，真正的到期判定与执行都在前端（会话 / 消息的唯一权威
 * 在前端 store）。名称与 Rust 常量 `AUTOMATION_TICK_EVENT` 保持一致。
 */
export const AUTOMATION_TICK_EVENT = "automation-tick"
