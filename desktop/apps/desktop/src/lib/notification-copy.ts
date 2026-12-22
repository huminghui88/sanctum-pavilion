/**
 * 系统通知文案与偏好（B-22，纯函数，Node 可测）。
 *
 * 职责边界对标 ZCode：renderer 按界面语言生成标题 / 正文，Rust 只负责平台展示；
 * 这里不 import tauri，保证 Vitest 直接可跑。侧效应派发见 `notifications.ts`。
 */

import type { ConfirmRequest } from "./process-flow/types"
import type { TaskNotificationPayload } from "./tauri"

/** kv 键（与后端 `notifications.rs` 无耦合：通知偏好只由前端读取） */
export const NOTIFICATION_SETTINGS_KEY = "fangcun-notifications"
export const NOTIFICATION_SETTINGS_VERSION = 1

export type NotificationSettings = {
  version: 1
  enabled: boolean
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  version: NOTIFICATION_SETTINGS_VERSION,
  enabled: true,
}

/** 旧 / 坏值一律回默认（默认开启，与 ZCode `zcode-notification-enabled` 一致） */
export function loadNotificationSettings(stored: unknown): NotificationSettings {
  if (!stored || typeof stored !== "object") {
    return DEFAULT_NOTIFICATION_SETTINGS
  }
  const obj = stored as Record<string, unknown>
  if (obj.version !== NOTIFICATION_SETTINGS_VERSION) {
    return DEFAULT_NOTIFICATION_SETTINGS
  }
  return {
    version: NOTIFICATION_SETTINGS_VERSION,
    enabled: obj.enabled !== false,
  }
}

const TITLE_MAX_CHARS = 64
const BODY_MAX_CHARS = 200
const SESSION_TITLE_MAX_CHARS = 60

/** 折叠空白 + 按字符（非 UTF-16 单元）裁切，避免长命令 / 标题刷屏 */
function clampText(value: string | null | undefined, maxChars: number): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim()
  const chars = Array.from(text)
  if (chars.length <= maxChars) {
    return text
  }
  return `${chars.slice(0, maxChars - 1).join("")}…`
}

function firstLine(value: string | null | undefined): string {
  return (value ?? "").split(/\r?\n/, 1)[0] ?? ""
}

/**
 * 轮次终态通知：完成 / 失败，队列出队轮次用「排队任务…」、定时任务用
 * 「定时任务…」区分（B-04 / B-24）。
 * `dedupeId` 传 assistantId：3 秒内连续出队的两个轮次不会被后端去重吞掉。
 */
export function turnNotificationPayload(params: {
  taskId: string
  turnId?: string
  sessionTitle?: string
  failed: boolean
  queued?: boolean
  scheduled?: boolean
}): TaskNotificationPayload {
  const title = params.failed
    ? params.scheduled
      ? "定时任务出错"
      : params.queued
        ? "排队任务出错"
        : "任务出错"
    : params.scheduled
      ? "定时任务已完成"
      : params.queued
        ? "排队任务已完成"
        : "任务已完成"
  const sessionTitle = clampText(params.sessionTitle, SESSION_TITLE_MAX_CHARS)
  return {
    taskId: params.taskId,
    status: params.failed ? "failed" : "completed",
    ...(params.turnId ? { dedupeId: params.turnId } : {}),
    title: clampText(title, TITLE_MAX_CHARS),
    body: clampText(sessionTitle ? `任务：${sessionTitle}` : title, BODY_MAX_CHARS),
  }
}

/**
 * 审批等待通知：change → 权限确认（正文取 detail 首行，通常是命令或路径）；
 * plan / question → elicitation（ZCode 同口径）。`dedupeId` 用 stepId，
 * 同一会话连续两次审批不会落在同一个 3 秒去重键上。
 */
export function confirmNotificationPayload(params: {
  taskId: string
  req: ConfirmRequest
}): TaskNotificationPayload {
  const { taskId, req } = params
  const base = { taskId, dedupeId: req.stepId }

  if (req.kind === "plan") {
    return {
      ...base,
      status: "elicitation_request",
      title: "计划等待确认",
      body: "请确认计划后继续执行",
    }
  }

  if (req.kind === "question") {
    return {
      ...base,
      status: "elicitation_request",
      title: "需要你的回复",
      body:
        clampText(req.questions?.[0]?.question, BODY_MAX_CHARS) ||
        "请回答问题后继续执行",
    }
  }

  const detail = clampText(firstLine(req.detail), BODY_MAX_CHARS)
  return {
    ...base,
    status: "permission_request",
    title: "需要你的确认",
    body: detail || clampText(req.title, BODY_MAX_CHARS) || "请确认后继续执行",
  }
}
