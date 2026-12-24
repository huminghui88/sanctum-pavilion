/**
 * 会话控制（B-15）契约与纯函数。
 *
 * 口径对照 ZCode `packages/session-control`：
 * - `send_to_session` 异步回执 `accepted/queued + operation {sessionId, commandId}`；
 * - `wait_sessions` 按 operation 等待（any / all，默认 30s、上限 300s），
 *   `self_wait` 硬拒绝；
 * - 目标会话以无人值守方式运行，需审批操作跳过并在快照标记 attention。
 *
 * Rust 工具经全局事件 `session-control-request` 请求渲染层执行（会话权威在前端），
 * 执行器（`components/workbench/session-control-runner.tsx`）处理 list / send / wait
 * 并经 IPC `session_control_reply` 回包。本文件只放契约类型与可单测的纯函数。
 */
import type { Project, Session, SessionControlSettings } from "./types"
import { formatMessageTime } from "./format"

/** Rust → 前端请求事件（与 `agent/session_control.rs` 对齐） */
export const SESSION_CONTROL_REQUEST_EVENT = "session-control-request"
/** 能力门控（与 Rust `CONFIG_KEY` 对齐）；默认关闭 */
export const SESSION_CONTROL_SETTINGS_KEY = "fangcun-session-control"
export const SESSION_CONTROL_VERSION = 1 as const
export const DEFAULT_SESSION_CONTROL_SETTINGS: SessionControlSettings = {
  version: SESSION_CONTROL_VERSION,
  enabled: false,
}

/** 全局并行生成上限（与 ChatView / AutomationRunner 的 A-18 口径一致） */
export const MAX_PARALLEL_GENERATIONS = 3
/** 单目标会话的会话控制排队上限（防模型刷屏） */
export const MAX_CONTROL_QUEUE = 8
/** 一次 wait 最多 operation 数（Rust 同口径） */
export const MAX_WAIT_OPERATIONS = 100
/** list 默认 / 上限（Rust 同口径） */
export const DEFAULT_LIST_LIMIT = 50
export const MAX_LIST_LIMIT = 200
/** wait 轮询间隔 */
export const WAIT_POLL_MS = 200
/** 终态 operation 保留时长 / 条数上限（内存表） */
export const OPERATION_TTL_MS = 30 * 60 * 1000
export const MAX_OPERATIONS_KEPT = 200
/** 单个回复进入工具结果的截断上限（Rust 侧还会再钳一次） */
export const MAX_REPLY_CHARS = 8_000

export type SessionControlOperation = {
  sessionId: string
  commandId: string
}

export type SessionControlRequest = {
  requestId: string
  callerSessionId: string
  op: "list" | "send" | "wait"
  payload: Record<string, unknown>
}

export type SessionControlReply = {
  requestId: string
  ok: boolean
  data?: unknown
  error?: string
}

export type SessionSummaryStatus = "idle" | "running"

export type SessionSummary = {
  sessionId: string
  title: string
  status: SessionSummaryStatus
  updatedLabel: string
  projectName: string | null
  current: boolean
  availableActions: string[]
}

export type ListReplyData = {
  sessions: SessionSummary[]
  nextCursor: string | null
}

export type SendAdmission = "accepted" | "rejected"
export type SendDelivery = "start_now" | "queued" | "none"

export type SendReplyData = {
  admission: SendAdmission
  delivery: SendDelivery
  operation: SessionControlOperation
  title?: string | null
  reason?: string | null
}

export type WaitOperationStatus =
  | "unknown"
  | "accepted"
  | "queued"
  | "running"
  | "completed"
  | "interrupted"
  | "failed"

export type WaitAttentionKind = "approval" | "question"

export type WaitAttention = {
  kind: WaitAttentionKind
  message: string
}

export type WaitSnapshot = {
  operation: SessionControlOperation
  status: WaitOperationStatus
  title?: string | null
  reason?: string | null
  attention?: WaitAttention | null
  reply?: string | null
}

export type WaitOverallStatus = "completed" | "timed_out" | "unknown"

export type WaitReplyData = {
  status: WaitOverallStatus
  operations: WaitSnapshot[]
}

/** 设置装载（与 Rust `parse_config` 同口径）：只有 v1 且 enabled=true 才开启 */
export function parseSessionControlSettings(
  stored: unknown
): SessionControlSettings {
  if (!stored || typeof stored !== "object") {
    return { ...DEFAULT_SESSION_CONTROL_SETTINGS }
  }
  const obj = stored as Record<string, unknown>
  return {
    version: SESSION_CONTROL_VERSION,
    enabled: obj.version === SESSION_CONTROL_VERSION && obj.enabled === true,
  }
}

/** cursor 解析：Rust 侧不透明，前端约定 `offset:N`；非法值拒绝而不是静默回首页 */
export function decodeListCursor(cursor: string | null | undefined): number {
  if (!cursor || cursor.trim() === "") {
    return 0
  }
  const match = cursor.trim().match(/^offset:(\d+)$/)
  if (!match) {
    throw new Error("cursor 无效（应为上一页返回的 nextCursor）")
  }
  return Number(match[1])
}

/** 标题子串过滤 + updatedAt 倒序（同刻按 id 稳定序）+ 分页；返回下一页 cursor */
export function buildSessionPage(input: {
  sessions: Session[]
  projects: Project[]
  callerSessionId: string
  generatingSessionIds: string[]
  query?: string | null
  cursor?: string | null
  limit?: number
  now?: number
}): ListReplyData {
  const offset = decodeListCursor(input.cursor)
  const limit = Math.min(
    MAX_LIST_LIMIT,
    Math.max(1, Math.floor(input.limit ?? DEFAULT_LIST_LIMIT))
  )
  const query = (input.query ?? "").trim().toLowerCase()
  const projectNames = new Map(
    input.projects.map((project) => [project.id, project.name])
  )
  const generating = new Set(input.generatingSessionIds)
  const filtered = input.sessions
    .filter((session) => !session.archived)
    .filter((session) =>
      query === "" ? true : session.title.toLowerCase().includes(query)
    )
    .sort(
      (left, right) =>
        right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
    )
  const page = filtered.slice(offset, offset + limit)
  const now = input.now ?? Date.now()
  const sessions: SessionSummary[] = page.map((session) => {
    const running = generating.has(session.id) || session.status === "running"
    return {
      sessionId: session.id,
      title: session.title,
      status: running ? "running" : "idle",
      updatedLabel: formatMessageTime(session.updatedAt, now),
      projectName: session.projectId
        ? projectNames.get(session.projectId) ?? null
        : null,
      current: session.id === input.callerSessionId,
      availableActions:
        session.id === input.callerSessionId
          ? ["send_to_session"]
          : ["send_to_session", "wait_sessions"],
    }
  })
  const nextOffset = offset + page.length
  return {
    sessions,
    nextCursor: nextOffset < filtered.length ? `offset:${nextOffset}` : null,
  }
}

export function isTerminalOperation(status: WaitOperationStatus): boolean {
  return (
    status === "completed" ||
    status === "interrupted" ||
    status === "failed" ||
    status === "unknown"
  )
}

/** any = 任一终态；all = 全部终态（空列表不算完成） */
export function waitReached(
  operations: WaitSnapshot[],
  mode: "any" | "all"
): boolean {
  if (operations.length === 0) {
    return false
  }
  return mode === "any"
    ? operations.some((snapshot) => isTerminalOperation(snapshot.status))
    : operations.every((snapshot) => isTerminalOperation(snapshot.status))
}

/** 到点 / 查询后的总状态：unknown 优先（观察失效按 ZCode 提前收口） */
export function waitOverallStatus(
  operations: WaitSnapshot[],
  mode: "any" | "all"
): WaitOverallStatus {
  if (operations.some((snapshot) => snapshot.status === "unknown")) {
    return "unknown"
  }
  return waitReached(operations, mode) ? "completed" : "timed_out"
}

/** 队列泵判定：目标会话不在生成且全局仍有槽位 */
export function canStartQueuedOperation(
  targetSessionId: string,
  generatingSessionIds: string[]
): boolean {
  return (
    !generatingSessionIds.includes(targetSessionId) &&
    generatingSessionIds.length < MAX_PARALLEL_GENERATIONS
  )
}

/** 按字符截断（代理对不会被切开），用于进入工具结果的回复 */
export function truncateSessionReply(
  text: string,
  max = MAX_REPLY_CHARS
): string {
  const chars = Array.from(text)
  if (chars.length <= max) {
    return text
  }
  return `${chars.slice(0, max).join("")}…（已截断）`
}
