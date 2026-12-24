/**
 * 用量统计聚合（B-19）：从会话消息的 `stats` 派生按日 / 按模型视图。
 *
 * 口径（对标 ZCode App Usage，按方寸阁现有数据收敛）：
 * - 唯一数据源是 assistant 消息的 `stats`（随消息完整落库，刷新 / 重启可恢复）；
 * - 单条「输入」与消息用量 chip 同口径：`roundInputTokens ?? inputTokens`；
 *   `contextTokens = inputTokens`（请求上下文，缓存命中率的分母）；
 * - 缓存命中率 = `cacheRead / contextTokens`（ZCode 口径：input 已归一化包含 cache）；
 * - 7 / 30 天按**本地日历日**开窗（今天 + 前 N-1 天），日桶连续补 0；
 * - 模型按 `modelProvider + modelLabel` 展示名分组；改名会拆成两组（历史数据
 *   没有更稳定的 providerId / modelConfigId）。
 *
 * 已知边界：
 * - 压缩、回退 / 编辑重发、删除轮次 / 会话会物理删除消息，其用量自然从看板消失
 *   （ZCode 的 usage 表是独立账本，方寸阁按 todo「消息 stats 已有数据」不另建账本）；
 * - fork 复制的历史消息沿用原 `createdAt` / `stats`，会重复计入；
 * - 旧消息没有 `roundInputTokens` 时回退完整 prompt，数值会偏大；
 * - 中断 / 计划拒绝 / API 未返回 usage 的轮次是前端估算（`approx`）。
 */
import type { ChatMessage, Session } from "@/lib/types"

export type UsageRangeDays = 7 | 30

export type UsageSummary = {
  /** 输入（本轮口径，与消息 chip 的 ↑ 一致） */
  inputTokens: number
  outputTokens: number
  totalTokens: number
  /** 带 stats 的 assistant 消息数（一次轮次终态算一条） */
  requests: number
  /** 接口未返回 usage、按本地估算的请求数 */
  approxRequests: number
  /** 被用户中断的请求数 */
  interruptedRequests: number
  /** 请求上下文 tokens（inputTokens 之和，含缓存） */
  contextTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** cacheRead / contextTokens，0~100 的整数百分比 */
  cacheHitRate: number
  /** 有请求的本地日数 */
  activeDays: number
}

export type UsageDailyBucket = {
  dateKey: string
  /** 图表 X 轴标签：M/D */
  label: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  requests: number
  approxRequests: number
  interruptedRequests: number
}

export type UsageModelRow = {
  /** 分组键（provider + model 原始值，避免展示名拆分后碰撞） */
  key: string
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  requests: number
  /** 占窗口内总 tokens 的比例（0~1） */
  share: number
}

export type UsageSnapshot = {
  days: UsageRangeDays
  /** 窗口起点（含）：今天往前 days-1 天的本地 00:00 */
  startAt: number
  /** 窗口终点（含）：聚合时刻 */
  endAt: number
  summary: UsageSummary
  daily: UsageDailyBucket[]
  models: UsageModelRow[]
}

export type PrunableUsageCount = {
  /** 30 天前、仍带 stats 的 assistant 消息数 */
  messages: number
  /** 30 天前、仍带 compaction.usage 的摘要消息数 */
  compactions: number
  /** 将被移除的统计对应的 tokens（输入本轮口径 + 输出） */
  tokens: number
}

export type UsagePruneResult = PrunableUsageCount & {
  sessions: Session[]
}

function finite(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, value)
    : 0
}

/** 本地日 key（YYYY-MM-DD），按日历字段而非时区偏移，避免 DST 跨日误差 */
export function localDayKey(timestamp: number): string {
  const date = new Date(timestamp)
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${date.getFullYear()}-${month}-${day}`
}

function usageInputTokens(message: ChatMessage): number {
  const stats = message.stats
  if (!stats) {
    return 0
  }
  return finite(stats.roundInputTokens ?? stats.inputTokens)
}

type ModelAccumulator = {
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  requests: number
}

function modelIdentity(message: ChatMessage): {
  key: string
  provider: string
  model: string
} {
  const provider = message.modelProvider?.trim() || "未知供应商"
  const model = message.modelLabel?.trim() || "未知模型"
  return { key: `${provider}\u0000${model}`, provider, model }
}

/** 聚合窗口内（本地日历日）的 assistant 消息用量 */
export function collectUsage(
  sessions: Session[],
  input: { days: UsageRangeDays; now?: number }
): UsageSnapshot {
  const now = input.now ?? Date.now()
  const days = input.days
  const today = new Date(now)
  const firstDay = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - (days - 1)
  )
  const startAt = firstDay.getTime()

  const daily: UsageDailyBucket[] = []
  const buckets = new Map<string, UsageDailyBucket>()
  for (let offset = 0; offset < days; offset += 1) {
    const date = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() - (days - 1) + offset
    )
    const dateKey = localDayKey(date.getTime())
    const bucket: UsageDailyBucket = {
      dateKey,
      label: `${date.getMonth() + 1}/${date.getDate()}`,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      requests: 0,
      approxRequests: 0,
      interruptedRequests: 0,
    }
    daily.push(bucket)
    buckets.set(dateKey, bucket)
  }

  const summary: UsageSummary = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    requests: 0,
    approxRequests: 0,
    interruptedRequests: 0,
    contextTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheHitRate: 0,
    activeDays: 0,
  }
  const models = new Map<string, ModelAccumulator>()

  for (const session of sessions) {
    for (const message of session.messages) {
      if (message.role !== "assistant" || !message.stats) {
        continue
      }
      if (message.createdAt < startAt || message.createdAt > now) {
        continue
      }
      const bucket = buckets.get(localDayKey(message.createdAt))
      if (!bucket) {
        continue
      }
      const stats = message.stats
      const inputTokens = usageInputTokens(message)
      const outputTokens = finite(stats.outputTokens)
      const contextTokens = finite(stats.inputTokens)
      const cacheReadTokens = finite(stats.cacheReadTokens)
      const cacheWriteTokens = finite(stats.cacheWriteTokens)
      const totalTokens = inputTokens + outputTokens

      bucket.inputTokens += inputTokens
      bucket.outputTokens += outputTokens
      bucket.totalTokens += totalTokens
      bucket.requests += 1
      if (stats.approx) {
        bucket.approxRequests += 1
        summary.approxRequests += 1
      }
      if (stats.interrupted) {
        bucket.interruptedRequests += 1
        summary.interruptedRequests += 1
      }

      summary.inputTokens += inputTokens
      summary.outputTokens += outputTokens
      summary.totalTokens += totalTokens
      summary.requests += 1
      summary.contextTokens += contextTokens
      summary.cacheReadTokens += cacheReadTokens
      summary.cacheWriteTokens += cacheWriteTokens

      const identity = modelIdentity(message)
      const accumulator = models.get(identity.key) ?? {
        provider: identity.provider,
        model: identity.model,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        requests: 0,
      }
      accumulator.inputTokens += inputTokens
      accumulator.outputTokens += outputTokens
      accumulator.totalTokens += totalTokens
      accumulator.requests += 1
      models.set(identity.key, accumulator)
    }
  }

  summary.activeDays = daily.filter((bucket) => bucket.requests > 0).length
  summary.cacheHitRate =
    summary.contextTokens > 0
      ? Math.round((summary.cacheReadTokens / summary.contextTokens) * 100)
      : 0

  const modelRows = Array.from(models.entries())
    .map(([key, accumulator]) => ({
      key,
      provider: accumulator.provider,
      model: accumulator.model,
      inputTokens: accumulator.inputTokens,
      outputTokens: accumulator.outputTokens,
      totalTokens: accumulator.totalTokens,
      requests: accumulator.requests,
      share:
        summary.totalTokens > 0
          ? accumulator.totalTokens / summary.totalTokens
          : 0,
    }))
    .sort(
      (left, right) =>
        right.totalTokens - left.totalTokens || left.key.localeCompare(right.key)
    )

  return { days, startAt, endAt: now, summary, daily, models: modelRows }
}

/** 统计 cutoff 之前可清理的统计条目（不修改数据） */
export function countPrunableUsage(
  sessions: Session[],
  cutoff: number
): PrunableUsageCount {
  let messages = 0
  let compactions = 0
  let tokens = 0
  for (const session of sessions) {
    for (const message of session.messages) {
      if (
        message.role === "assistant" &&
        message.stats &&
        message.createdAt < cutoff
      ) {
        messages += 1
        tokens += usageInputTokens(message) + finite(message.stats.outputTokens)
      }
      if (message.compaction?.usage && message.compaction.at < cutoff) {
        compactions += 1
      }
    }
  }
  return { messages, compactions, tokens }
}

/**
 * 清理 cutoff 之前的用量统计：
 * - 移除 assistant 消息的 `stats`（正文 / 思考 / 过程 / 检查点不受影响）；
 * - 移除摘要消息的 `compaction.usage`；
 * - 只克隆发生变更的会话 / 消息，未变更的保持原引用。
 */
export function pruneUsageStats(
  sessions: Session[],
  cutoff: number
): UsagePruneResult {
  let removedMessages = 0
  let removedCompactions = 0
  let removedTokens = 0

  const nextSessions = sessions.map((session) => {
    let changed = false
    const messages = session.messages.map((message) => {
      let next = message
      if (
        next.role === "assistant" &&
        next.stats &&
        next.createdAt < cutoff
      ) {
        removedMessages += 1
        removedTokens +=
          usageInputTokens(next) + finite(next.stats.outputTokens)
        const withoutStats = { ...next }
        delete withoutStats.stats
        next = withoutStats
        changed = true
      }
      if (next.compaction?.usage && next.compaction.at < cutoff) {
        removedCompactions += 1
        const compaction = { ...next.compaction }
        delete compaction.usage
        next = { ...next, compaction }
        changed = true
      }
      return next
    })
    return changed ? { ...session, messages } : session
  })

  return {
    sessions: nextSessions,
    messages: removedMessages,
    compactions: removedCompactions,
    tokens: removedTokens,
  }
}
