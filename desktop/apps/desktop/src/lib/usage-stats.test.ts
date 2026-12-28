import { describe, expect, it } from "vitest"

import {
  buildUsageSnapshot,
  localDayKey,
  usageWindow,
  type UsageQueryPayload,
} from "./usage-stats"

const NOW = new Date(2026, 11, 23, 12, 0, 0).getTime()

function payload(patch: Partial<UsageQueryPayload> = {}): UsageQueryPayload {
  return {
    summary: {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      contextTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      approxRequests: 0,
      interruptedRequests: 0,
      failedRequests: 0,
    },
    daily: [],
    models: [],
    prunable: { rows: 0, tokens: 0 },
    ...patch,
  }
}

/** 载荷日桶行（dateKey 用本地日历日生成，模拟后端 SQLite localtime 口径） */
function dailyRow(
  date: Date,
  patch: Partial<UsageQueryPayload["daily"][number]> = {}
): UsageQueryPayload["daily"][number] {
  return {
    dateKey: localDayKey(date.getTime()),
    inputTokens: 0,
    outputTokens: 0,
    requests: 0,
    approxRequests: 0,
    interruptedRequests: 0,
    failedRequests: 0,
    ...patch,
  }
}

describe("localDayKey", () => {
  it("按本地日历字段生成 YYYY-MM-DD", () => {
    expect(localDayKey(new Date(2026, 0, 5, 23, 59).getTime())).toBe("2026-01-05")
  })
})

describe("usageWindow", () => {
  it("7 天窗口起点是 today-6 的本地 00:00，终点为 now", () => {
    const { startAt, endAt } = usageWindow(NOW, 7)
    expect(startAt).toBe(new Date(2026, 11, 17, 0, 0, 0).getTime())
    expect(endAt).toBe(NOW)
  })

  it("30 天窗口起点是 today-29 的本地 00:00", () => {
    const { startAt } = usageWindow(NOW, 30)
    expect(startAt).toBe(new Date(2026, 10, 24, 0, 0, 0).getTime())
  })
})

describe("buildUsageSnapshot", () => {
  it("日桶连续补 0，载荷行按 dateKey 合入，窗口外日期被丢弃", () => {
    const inWindow = new Date(2026, 11, 17, 9, 0, 0)
    const outOfWindow = new Date(2026, 11, 15, 8, 0, 0)
    const result = buildUsageSnapshot(
      payload({
        daily: [
          dailyRow(inWindow, { inputTokens: 10, outputTokens: 5, requests: 1 }),
          dailyRow(outOfWindow, { inputTokens: 999, outputTokens: 999, requests: 9 }),
        ],
        summary: {
          requests: 1,
          inputTokens: 10,
          outputTokens: 5,
          contextTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          approxRequests: 0,
          interruptedRequests: 0,
          failedRequests: 0,
        },
      }),
      { days: 7, now: NOW }
    )

    expect(result.daily).toHaveLength(7)
    expect(result.daily[0].dateKey).toBe("2026-12-17")
    expect(result.daily[0].label).toBe("12/17")
    expect(result.daily[0].inputTokens).toBe(10)
    expect(result.daily[0].totalTokens).toBe(15)
    expect(result.daily[0].requests).toBe(1)
    // 空白日补 0
    expect(result.daily[1].inputTokens).toBe(0)
    expect(result.daily[1].requests).toBe(0)
    expect(result.daily[6].dateKey).toBe("2026-12-23")
    // 窗口外的载荷行不影响汇总
    expect(result.summary.requests).toBe(1)
    expect(result.summary.inputTokens).toBe(10)
  })

  it("汇总直传 + totalTokens / 命中率 / 活跃天数派生；失败与估算条数透传", () => {
    const busy = new Date(2026, 11, 20, 10, 0, 0)
    const result = buildUsageSnapshot(
      payload({
        summary: {
          requests: 4,
          inputTokens: 1200,
          outputTokens: 300,
          contextTokens: 1000,
          cacheReadTokens: 300,
          cacheWriteTokens: 100,
          approxRequests: 2,
          interruptedRequests: 1,
          failedRequests: 1,
        },
        daily: [dailyRow(busy, { requests: 3 })],
        prunable: { rows: 7, tokens: 4321 },
      }),
      { days: 7, now: NOW }
    )

    expect(result.summary.totalTokens).toBe(1500)
    expect(result.summary.cacheHitRate).toBe(30)
    expect(result.summary.activeDays).toBe(1)
    expect(result.summary.approxRequests).toBe(2)
    expect(result.summary.interruptedRequests).toBe(1)
    expect(result.summary.failedRequests).toBe(1)
    expect(result.daily.find((bucket) => bucket.dateKey === "2026-12-20")?.failedRequests).toBe(0)
    expect(result.prunable).toEqual({ rows: 7, tokens: 4321 })
  })

  it("模型按 total 降序并计算 share；总 tokens 为 0 时 share 归 0", () => {
    const result = buildUsageSnapshot(
      payload({
        models: [
          { provider: "本地", model: "GLM", inputTokens: 75, outputTokens: 25, requests: 1 },
          { provider: "魔搭", model: "Qwen", inputTokens: 200, outputTokens: 100, requests: 2 },
          { provider: "未知供应商", model: "未知模型", inputTokens: 10, outputTokens: 10, requests: 1 },
        ],
        summary: {
          requests: 4,
          inputTokens: 285,
          outputTokens: 135,
          contextTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          approxRequests: 0,
          interruptedRequests: 0,
          failedRequests: 0,
        },
      }),
      { days: 7, now: NOW }
    )

    expect(result.models.map((row) => row.model)).toEqual(["Qwen", "GLM", "未知模型"])
    expect(result.models[0].totalTokens).toBe(300)
    expect(result.models[0].share).toBeCloseTo(300 / 420, 10)
    expect(result.models[0].key).toBe(`魔搭\u0000Qwen`)
    // 全 0 载荷：share 归 0 不出现 NaN
    const empty = buildUsageSnapshot(payload(), { days: 7, now: NOW })
    expect(empty.models).toEqual([])
    expect(empty.summary.cacheHitRate).toBe(0)
    expect(empty.summary.activeDays).toBe(0)
  })
})
