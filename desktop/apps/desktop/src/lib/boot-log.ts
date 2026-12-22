import { kvGet, kvSet } from "./tauri"

/**
 * 启动 / 渲染错误面包屑（诊断用）。
 *
 * 历史实现每次 kv_set 覆盖同一个单对象，后写会把前一条冲掉；且没有任何读取
 * 入口。这里改为有界数组（最多 20 条）并串行化读改写，重载后仍可在
 * 「设置 → 关于 → 诊断日志」回看。旧版本写入的单对象在读取时兼容为一条。
 */
export type BootLogEntry = {
  /** ISO 时间戳 */
  at: string
  /** 阶段标识（boot.begin / db_load_all.ok / render.error …） */
  stage: string
  /** 附加信息（错误 message / 堆栈 / 启动统计等，已做安全化与长度截断） */
  detail?: unknown
}

export const BOOT_LOG_KEY = "boot-log"
export const BOOT_LOG_LIMIT = 20

/** 单条详情里字符串的上限：堆栈太长会迅速撑大 kv，保留足够定位的前缀即可 */
const DETAIL_STRING_LIMIT = 4_000
const DETAIL_DEPTH_LIMIT = 4
const DETAIL_ARRAY_LIMIT = 50
const DETAIL_KEY_LIMIT = 30

function truncate(value: string): string {
  return value.length > DETAIL_STRING_LIMIT
    ? `${value.slice(0, DETAIL_STRING_LIMIT)}…（已截断）`
    : value
}

/** 把任意 detail 收敛成可 JSON 序列化、尺寸有界的值（Error 取 message） */
function sanitizeDetail(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return truncate(value)
  }
  if (value instanceof Error) {
    return truncate(value.message)
  }
  if (depth >= DETAIL_DEPTH_LIMIT) {
    return "[深层对象]"
  }
  if (Array.isArray(value)) {
    return value.slice(0, DETAIL_ARRAY_LIMIT).map((item) => sanitizeDetail(item, depth + 1))
  }
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value).slice(0, DETAIL_KEY_LIMIT)) {
      result[key] = sanitizeDetail(item, depth + 1)
    }
    return result
  }
  return value
}

function isBootLogEntry(
  value: unknown
): value is { stage: string; at?: unknown; detail?: unknown } {
  if (!value || typeof value !== "object") {
    return false
  }
  const record = value as Record<string, unknown>
  return typeof record.stage === "string" && record.stage.length > 0
}

/**
 * 解析 kv 中的 boot-log 原文。
 * - 当前格式：BootLogEntry[]
 * - 旧格式：单个 BootLogEntry 对象（兼容升级后第一次启动）
 * - 坏 JSON / 非法条目：跳过，返回可读部分
 */
export function parseBootLog(raw: string | null | undefined): BootLogEntry[] {
  if (!raw) {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const list = Array.isArray(parsed) ? parsed : [parsed]
  const entries: BootLogEntry[] = []
  for (const item of list) {
    if (!isBootLogEntry(item)) {
      continue
    }
    const entry: BootLogEntry = {
      at: typeof item.at === "string" ? item.at : "",
      stage: item.stage,
    }
    if ("detail" in item) {
      entry.detail = item.detail
    }
    entries.push(entry)
  }
  return entries.slice(-BOOT_LOG_LIMIT)
}

async function readFromKv(): Promise<BootLogEntry[]> {
  return parseBootLog(await kvGet(BOOT_LOG_KEY))
}

/** 串行写队列：启动阶段多个阶段并发写时，避免读改写互相覆盖 */
let writeChain: Promise<void> = Promise.resolve()

/**
 * 追加一条面包屑。写入失败静默（诊断不能影响启动 / 渲染恢复），
 * 返回的 Promise 始终 resolve，便于调用方 `void appendBootLog(...)`。
 */
export function appendBootLog(stage: string, detail?: unknown): Promise<void> {
  const entry: BootLogEntry = {
    at: new Date().toISOString(),
    stage,
    ...(detail !== undefined ? { detail: sanitizeDetail(detail) } : {}),
  }
  const task = writeChain.then(async () => {
    const entries = await readFromKv()
    const next = [...entries, entry].slice(-BOOT_LOG_LIMIT)
    await kvSet(BOOT_LOG_KEY, JSON.stringify(next))
  })
  writeChain = task.catch(() => undefined)
  return writeChain
}

/** 读取最近的面包屑（先等写队列落定，避免刚写就打开诊断看到旧值） */
export async function readBootLog(): Promise<BootLogEntry[]> {
  await writeChain
  try {
    return await readFromKv()
  } catch {
    return []
  }
}
