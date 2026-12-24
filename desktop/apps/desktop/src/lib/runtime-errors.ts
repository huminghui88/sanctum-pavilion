import { appendBootLog } from "./boot-log"

/**
 * 运行期全局错误面包屑（B-23）。
 *
 * A-12 的 ErrorBoundary 只覆盖 render / lifecycle；`window.error` 原先只在
 * BootGate 存活期挂载，应用进入工作台后事件处理器异常完全不可见。这里在
 * `main.tsx` 渲染前安装一次性监听，把 `error` 与 `unhandledrejection` 写进
 * 有界 boot-log（设置 → 关于 → 诊断日志可查）。
 *
 * 降噪：同类错误 5 秒内只记一次、每次运行最多 20 条、忽略 ResizeObserver
 * 循环告警 / 浏览器扩展脚本错误 / 主动 abort。
 */

export type RuntimeErrorStage = "runtime.error" | "runtime.unhandledrejection"

export type RuntimeErrorDetail = {
  message: string
  source?: string
  line?: number
  column?: number
  stack?: string
}

export type RuntimeErrorEntry = {
  stage: RuntimeErrorStage
  detail: RuntimeErrorDetail
}

const IGNORED_MESSAGE_PATTERNS = [
  /^ResizeObserver loop/i,
  /^Script error\.?$/i,
  /^AbortError\b/i,
]

/** 把任意抛出值收敛成可读 message（Error / 字符串 / 普通对象） */
export function errorText(value: unknown): string {
  if (typeof value === "string") {
    return value
  }
  if (value instanceof Error) {
    return value.message || value.name
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    if (typeof record.message === "string" && record.message.trim()) {
      return record.message
    }
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

export function shouldIgnoreRuntimeError(message: string): boolean {
  const trimmed = message.trim()
  if (!trimmed) {
    return true
  }
  return IGNORED_MESSAGE_PATTERNS.some((pattern) => pattern.test(trimmed))
}

function stackOf(value: unknown): string | undefined {
  if (value instanceof Error && value.stack) {
    return value.stack
  }
  if (value && typeof value === "object") {
    const stack = (value as Record<string, unknown>).stack
    if (typeof stack === "string" && stack.trim()) {
      return stack
    }
  }
  return undefined
}

/** `window.error` 事件 → 面包屑条目；应忽略时返回 null。 */
export function normalizeWindowError(event: {
  message?: unknown
  error?: unknown
  filename?: string
  lineno?: number
  colno?: number
}): RuntimeErrorEntry | null {
  const message = errorText(event.error ?? event.message ?? "")
  if (shouldIgnoreRuntimeError(message)) {
    return null
  }
  return {
    stage: "runtime.error",
    detail: {
      message,
      ...(event.filename ? { source: event.filename } : {}),
      ...(typeof event.lineno === "number" && event.lineno > 0 ? { line: event.lineno } : {}),
      ...(typeof event.colno === "number" && event.colno > 0 ? { column: event.colno } : {}),
      ...(stackOf(event.error) ? { stack: stackOf(event.error) } : {}),
    },
  }
}

/** `unhandledrejection` 的 reason → 面包屑条目；应忽略时返回 null。 */
export function normalizeUnhandledRejection(reason: unknown): RuntimeErrorEntry | null {
  const message = errorText(reason)
  if (shouldIgnoreRuntimeError(message)) {
    return null
  }
  return {
    stage: "runtime.unhandledrejection",
    detail: {
      message,
      ...(stackOf(reason) ? { stack: stackOf(reason) } : {}),
    },
  }
}

export type RuntimeErrorGate = {
  accept: (message: string) => boolean
}

/** 去重 + 总量上限（每次运行一个实例）。 */
export function createRuntimeErrorGate(options?: {
  limit?: number
  dedupeMs?: number
  now?: () => number
}): RuntimeErrorGate {
  const limit = options?.limit ?? 20
  const dedupeMs = options?.dedupeMs ?? 5_000
  const now = options?.now ?? (() => Date.now())
  const seen = new Map<string, number>()
  let accepted = 0
  return {
    accept(message: string): boolean {
      if (accepted >= limit) {
        return false
      }
      const timestamp = now()
      const last = seen.get(message)
      if (last !== undefined && timestamp - last < dedupeMs) {
        return false
      }
      seen.set(message, timestamp)
      accepted += 1
      return true
    },
  }
}

let installed = false

/** 安装运行期全局错误监听（幂等；在 `createRoot` 之前调用）。 */
export function installRuntimeErrorLogging(): void {
  if (installed || typeof window === "undefined") {
    return
  }
  installed = true
  const gate = createRuntimeErrorGate()
  window.addEventListener("error", (event: ErrorEvent) => {
    const entry = normalizeWindowError(event)
    if (!entry || !gate.accept(entry.detail.message)) {
      return
    }
    void appendBootLog(entry.stage, entry.detail)
  })
  window.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
    const entry = normalizeUnhandledRejection(event.reason)
    if (!entry || !gate.accept(entry.detail.message)) {
      return
    }
    void appendBootLog(entry.stage, entry.detail)
  })
}
