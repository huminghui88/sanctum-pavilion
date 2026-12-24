import { describe, expect, it } from "vitest"

import type {
  ChatMessage,
  ContextCompaction,
  MessageStats,
  Session,
} from "@/lib/types"

import {
  collectUsage,
  countPrunableUsage,
  localDayKey,
  pruneUsageStats,
} from "./usage-stats"

function stats(patch: Partial<MessageStats> = {}): MessageStats {
  return { inputTokens: 0, outputTokens: 0, approx: false, ...patch }
}

function assistant(
  createdAt: number,
  messageStats: MessageStats,
  extra: Partial<ChatMessage> = {}
): ChatMessage {
  return {
    id: `m-${createdAt}-${Math.random().toString(36).slice(2)}`,
    role: "assistant",
    content: "回答",
    status: "done",
    createdAt,
    stats: messageStats,
    ...extra,
  }
}

function session(
  id: string,
  messages: ChatMessage[],
  extra: Partial<Session> = {}
): Session {
  return {
    id,
    title: id,
    projectId: null,
    updatedAt: 1,
    status: "idle",
    messages,
    ...extra,
  }
}

const NOW = new Date(2026, 11, 23, 12, 0, 0).getTime()

describe("localDayKey", () => {
  it("按本地日历字段生成 YYYY-MM-DD", () => {
    expect(localDayKey(new Date(2026, 0, 5, 23, 59).getTime())).toBe("2026-01-05")
  })
})

describe("collectUsage", () => {
  it("7 天窗口为连续本地日桶，边界日包含、窗口外与未来排除", () => {
    const start = new Date(2026, 11, 17, 0, 0, 0).getTime()
    const before = new Date(2026, 11, 16, 23, 59, 59).getTime()
    const future = new Date(2026, 11, 24, 0, 0, 0).getTime()
    const result = collectUsage(
      [
        session("s1", [
          assistant(start, stats({ roundInputTokens: 10, outputTokens: 5 })),
          assistant(before, stats({ roundInputTokens: 999, outputTokens: 999 })),
          assistant(future, stats({ roundInputTokens: 999, outputTokens: 999 })),
        ]),
      ],
      { days: 7, now: NOW }
    )

    expect(result.daily).toHaveLength(7)
    expect(result.daily[0].dateKey).toBe("2026-12-17")
    expect(result.daily[6].dateKey).toBe("2026-12-23")
    expect(result.daily[0].requests).toBe(1)
    expect(result.summary.requests).toBe(1)
    expect(result.summary.inputTokens).toBe(10)
  })

  it("输入优先 roundInputTokens，缺失回退 inputTokens；输出直接累计", () => {
    const result = collectUsage(
      [
        session("s1", [
          assistant(NOW - 1_000, stats({ inputTokens: 1000, roundInputTokens: 100, outputTokens: 50 })),
          assistant(NOW - 2_000, stats({ inputTokens: 200, outputTokens: 20 })),
        ]),
      ],
      { days: 7, now: NOW }
    )

    expect(result.summary.inputTokens).toBe(300)
    expect(result.summary.outputTokens).toBe(70)
    expect(result.summary.totalTokens).toBe(370)
    expect(result.summary.contextTokens).toBe(1200)
    expect(result.summary.requests).toBe(2)
  })

  it("缓存命中率按请求上下文（inputTokens）作分母", () => {
    const result = collectUsage(
      [
        session("s1", [
          assistant(
            NOW - 1_000,
            stats({ inputTokens: 1000, cacheReadTokens: 300, cacheWriteTokens: 100 })
          ),
        ]),
      ],
      { days: 7, now: NOW }
    )

    expect(result.summary.cacheHitRate).toBe(30)
    expect(result.summary.cacheReadTokens).toBe(300)
    expect(result.summary.cacheWriteTokens).toBe(100)
  })

  it("按 provider + model 分组、按 total 降序并计算 share；归档会话照常计入", () => {
    const result = collectUsage(
      [
        session("s1", [
          assistant(
            NOW - 1_000,
            stats({ roundInputTokens: 50, outputTokens: 50 }),
            { modelProvider: "魔搭", modelLabel: "Qwen" }
          ),
          assistant(
            NOW - 2_000,
            stats({ roundInputTokens: 75, outputTokens: 25 }),
            { modelProvider: "本地", modelLabel: "GLM" }
          ),
          assistant(NOW - 3_000, stats({ roundInputTokens: 10, outputTokens: 10 })),
        ]),
        session(
          "s2",
          [
            assistant(
              NOW - 4_000,
              stats({ roundInputTokens: 100, outputTokens: 100 }),
              { modelProvider: "魔搭", modelLabel: "Qwen" }
            ),
          ],
          { archived: true }
        ),
      ],
      { days: 7, now: NOW }
    )

    expect(result.models.map((item) => item.model)).toEqual([
      "Qwen",
      "GLM",
      "未知模型",
    ])
    expect(result.models[0].totalTokens).toBe(300)
    expect(result.models[1].totalTokens).toBe(100)
    expect(result.models[0].requests).toBe(2)
    expect(result.summary.totalTokens).toBe(420)
    expect(result.models[0].share).toBeCloseTo(300 / 420)
  })

  it("统计 approx / interrupted 与活跃天数", () => {
    const yesterday = new Date(2026, 11, 22, 9, 0, 0).getTime()
    const result = collectUsage(
      [
        session("s1", [
          assistant(NOW - 1_000, stats({ approx: true })),
          assistant(NOW - 2_000, stats({ approx: true, interrupted: true })),
          assistant(yesterday, stats()),
        ]),
      ],
      { days: 7, now: NOW }
    )

    expect(result.summary.approxRequests).toBe(2)
    expect(result.summary.interruptedRequests).toBe(1)
    expect(result.summary.activeDays).toBe(2)
    expect(result.daily.filter((bucket) => bucket.requests > 0)).toHaveLength(2)
  })

  it("30 天窗口生成 30 个日桶", () => {
    const result = collectUsage([], { days: 30, now: NOW })
    expect(result.daily).toHaveLength(30)
    expect(result.daily[29].dateKey).toBe("2026-12-23")
    expect(result.daily[0].dateKey).toBe("2026-11-24")
  })
})

describe("pruneUsageStats", () => {
  const oldTs = new Date(2026, 10, 1, 9, 0, 0).getTime()
  const newTs = new Date(2026, 11, 20, 9, 0, 0).getTime()
  const cutoff = new Date(2026, 11, 1, 0, 0, 0).getTime()

  const compaction: ContextCompaction = {
    rounds: 1,
    messages: 2,
    tokensBefore: 100,
    tokensAfter: 20,
    at: oldTs,
    trigger: "manual",
    usage: { inputTokens: 40, outputTokens: 10, approx: false },
  }

  it("只移除 cutoff 前的 stats 与 compaction.usage，保留正文与其他消息", () => {
    const oldMessage = assistant(oldTs, stats({ roundInputTokens: 100, outputTokens: 50 }))
    const newMessage = assistant(newTs, stats({ roundInputTokens: 10, outputTokens: 5 }))
    const summary: ChatMessage = {
      id: "summary",
      role: "assistant",
      content: "摘要",
      status: "done",
      createdAt: oldTs,
      compaction,
    }
    const source = session("s1", [oldMessage, newMessage, summary])
    const untouched = session("s2", [assistant(newTs, stats())])

    const count = countPrunableUsage([source, untouched], cutoff)
    expect(count).toMatchObject({ messages: 1, compactions: 1, tokens: 150 })

    const result = pruneUsageStats([source, untouched], cutoff)
    expect(result).toMatchObject({ messages: 1, compactions: 1, tokens: 150 })

    const [pruned, same] = result.sessions
    expect(pruned.messages[0].stats).toBeUndefined()
    expect(pruned.messages[0].content).toBe("回答")
    expect(pruned.messages[1].stats).toBeDefined()
    expect(pruned.messages[2].compaction?.usage).toBeUndefined()
    expect(pruned.messages[2].content).toBe("摘要")
    expect(same).toBe(untouched)
  })
})
