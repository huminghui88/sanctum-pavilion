/**
 * 系统通知派发（B-22）：读 kv 偏好后交给 Rust 展示。
 *
 * 全部 fire-and-forget：通知是旁路提醒，失败 / 关闭绝不打断轮次收口与审批流程。
 * Rust 侧仍会做窗口聚焦抑制与 3 秒去重（见 `src-tauri/src/notifications.rs`）。
 */

import type { ConfirmRequest } from "./process-flow/types"
import {
  confirmNotificationPayload,
  loadNotificationSettings,
  NOTIFICATION_SETTINGS_KEY,
  turnNotificationPayload,
} from "./notification-copy"
import { kvGet, showTaskNotification, type TaskNotificationPayload } from "./tauri"

async function notificationEnabled(): Promise<boolean> {
  try {
    const stored = await kvGet(NOTIFICATION_SETTINGS_KEY)
    if (!stored) {
      return true
    }
    return loadNotificationSettings(JSON.parse(stored)).enabled
  } catch {
    // kv 不可用 / 坏 JSON：保留默认开启，不影响主流程
    return true
  }
}

async function dispatch(payload: TaskNotificationPayload): Promise<boolean> {
  try {
    if (!(await notificationEnabled())) {
      return false
    }
    return await showTaskNotification(payload)
  } catch {
    // 通知失败只静默（Rust 已记录原因），不打扰用户
    return false
  }
}

/** 轮次终态（完成 / 失败）；用户中断与计划被拒由调用方跳过 */
export function notifyTurnFinished(params: {
  taskId: string
  turnId?: string
  sessionTitle?: string
  failed: boolean
  queued?: boolean
  scheduled?: boolean
  /** 子代理终态（B-07） */
  subagent?: { description: string; status: "completed" | "failed" | "cancelled" }
}): void {
  void dispatch(turnNotificationPayload(params))
}

/** 审批等待（change / plan / question） */
export function notifyConfirmWaiting(params: {
  taskId: string
  req: ConfirmRequest
}): void {
  void dispatch(confirmNotificationPayload(params))
}
