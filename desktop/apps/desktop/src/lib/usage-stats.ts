/**
 * 用量统计（B-19 账本口径）：数据源是后端 `usage_events` 账本——每轮模型消耗由
 * Rust 轮循环收口时实时写入（独立事实源，与会话 / 消息删除解耦），本模块把
 * `usage_query` 返回的聚合载荷组装成看板视图（连续日补 0、占比、命中率）。
 *
 * 口径（相对「消息 stats 派生」时代的迁移说明）：
 * - 输入 = 各模型步完整请求上下文之和（计费口径，同后端 B-09 预算提醒的累计值）；
 *   上下文 = 最后一步请求上下文（缓存命中率分母）；输出 = 各步输出之和；
 * - 删除会话 / 轮次、回退 / 编辑重发、fork 均不再影响统计；
 * - 旧版本历史由启动时一次性回填（kv 标记防重），回填行沿用旧看板的
 *   「本轮输入」口径（roundInputTokens ?? inputTokens）；
 * - 子代理轮以 source = "subagent" 入账，与主轮一并计入看板；
 * - 辅助请求（标题生成 / 记忆提取 / 压缩摘要）暂不入账本，为已知边界。
 */
import { invoke } from "@tauri-apps/api/core"

export type UsageRangeDays = 7 | 30

/** usage_query 载荷（src-tauri db.rs `UsageQueryPayload` 的镜像契约） */
export type UsageQueryPayload = {
  summary: {
    requests: number
    inputTokens: number
    outputTokens: number
    contextTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    approxRequests: number
    interruptedRequests: number
    failedRequests: number
  }
  /** 只含有数据的本地日（YYYY-MM-DD），其余日期由前端补 0 */
  daily: {
    dateKey: string
    inputTokens: number
    outputTokens: number
    requests: number
    approxRequests: number
    interruptedRequests: number
    failedRequests: number
  }[]
  models: {
    provider: string
    model: string
    inputTokens: number
    outputTokens: number
    requests: number
  }[]
  /** 「数据维护」预览：30 天前可清理的记录量 */
  prunable: { rows: number; tokens: number }
}

export type UsageSummary = {
  /** 输入（各模型步完整请求上下文之和，计费口径） */
  inputTokens: number
  outputTokens: number
  totalTokens: number
  /** 账本事件数（一次轮次终态算一条） */
  requests: number
  /** 接口未返回 usage、按本地估算的轮次 */
  approxRequests: number
  /** 被用户中断的轮次 */
  interruptedRequests: number
  /** 模型步失败终止的轮次 */
  failedRequests: number
  /** 请求上下文 tokens（最后一步口径之和，缓存命中率分母） */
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
  failedRequests: number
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
  /** 「数据维护」预览：30 天前可清理的记录量（后端随载荷返回） */
  prunable: { rows: number; tokens: number }
}

/** 本地日 key（YYYY-MM-DD），按日历字段而非时区偏移，避免 DST 跨日误差 */
export function localDayKey(timestamp: number): string {
  const date = new Date(timestamp)
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${date.getFullYear()}-${month}-${day}`
}

/** 看板窗口：今天往前 days-1 天的本地 00:00 到 now（与日历日对齐，含两端） */
export function usageWindow(
  now: number,
  days: UsageRangeDays
): { startAt: number; endAt: number } {
  const today = new Date(now)
  const firstDay = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - (days - 1)
  )
  return { startAt: firstDay.getTime(), endAt: now }
}

/** 把账本聚合载荷组装成看板快照：日桶连续补 0、算占比与命中率（纯函数） */
export function buildUsageSnapshot(
  payload: UsageQueryPayload,
  input: { days: UsageRangeDays; now?: number }
): UsageSnapshot {
  const now = input.now ?? Date.now()
  const days = input.days
  const { startAt } = usageWindow(now, days)

  const dailyRows = new Map(payload.daily.map((row) => [row.dateKey, row]))
  const daily: UsageDailyBucket[] = []
  const today = new Date(now)
  for (let offset = 0; offset < days; offset += 1) {
    const date = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() - (days - 1) + offset
    )
    const dateKey = localDayKey(date.getTime())
    const row = dailyRows.get(dateKey)
    const inputTokens = row?.inputTokens ?? 0
    const outputTokens = row?.outputTokens ?? 0
    daily.push({
      dateKey,
      label: `${date.getMonth() + 1}/${date.getDate()}`,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      requests: row?.requests ?? 0,
      approxRequests: row?.approxRequests ?? 0,
      interruptedRequests: row?.interruptedRequests ?? 0,
      failedRequests: row?.failedRequests ?? 0,
    })
  }

  const summary: UsageSummary = {
    inputTokens: payload.summary.inputTokens,
    outputTokens: payload.summary.outputTokens,
    totalTokens: payload.summary.inputTokens + payload.summary.outputTokens,
    requests: payload.summary.requests,
    approxRequests: payload.summary.approxRequests,
    interruptedRequests: payload.summary.interruptedRequests,
    failedRequests: payload.summary.failedRequests,
    contextTokens: payload.summary.contextTokens,
    cacheReadTokens: payload.summary.cacheReadTokens,
    cacheWriteTokens: payload.summary.cacheWriteTokens,
    cacheHitRate:
      payload.summary.contextTokens > 0
        ? Math.round(
            (payload.summary.cacheReadTokens / payload.summary.contextTokens) * 100
          )
        : 0,
    activeDays: daily.filter((bucket) => bucket.requests > 0).length,
  }

  const totalTokens = summary.totalTokens
  const models = payload.models
    .map((row) => ({
      key: `${row.provider}\u0000${row.model}`,
      provider: row.provider,
      model: row.model,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      totalTokens: row.inputTokens + row.outputTokens,
      requests: row.requests,
      share: totalTokens > 0 ? (row.inputTokens + row.outputTokens) / totalTokens : 0,
    }))
    .sort(
      (left, right) =>
        right.totalTokens - left.totalTokens || left.key.localeCompare(right.key)
    )

  return {
    days,
    startAt,
    endAt: now,
    summary,
    daily,
    models,
    prunable: payload.prunable,
  }
}

/** 查询账本并组装看板快照（打开面板 / 刷新 / 切换范围时调用） */
export async function fetchUsageSnapshot(
  days: UsageRangeDays,
  now = Date.now()
): Promise<UsageSnapshot> {
  const { startAt, endAt } = usageWindow(now, days)
  const payload = await invoke<UsageQueryPayload>("usage_query", {
    startAt,
    endAt,
  })
  return buildUsageSnapshot(payload, { days, now })
}

/** 「数据维护」固定窗口：30 天（与后端 usage_query 预览口径一致） */
export const USAGE_PRUNE_WINDOW_MS = 30 * 86_400_000

/** 清理 cutoff（epoch ms）所在本地日之前的账本记录 */
export function pruneUsageLedger(
  cutoff: number
): Promise<{ rows: number; tokens: number }> {
  return invoke<{ rows: number; tokens: number }>("usage_prune", { cutoff })
}
