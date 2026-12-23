import { describe, expect, it } from "vitest"

import {
  attachmentTokens,
  buildTurns,
  compactThresholdRatio,
  computeContextUsage,
  contextRatio,
  groupRounds,
} from "./context-usage"
import type { MessageProcess, ProcessStep } from "./process-flow/types"
import type { ChatMessage, ContextCompaction } from "./types"

let seed = 0

function msg(
  partial: Partial<ChatMessage> & Pick<ChatMessage, "role" | "content">
): ChatMessage {
  seed += 1
  return {
    id: `m-${seed}`,
    status: "done",
    createdAt: seed,
    ...partial,
  }
}

function compaction(at: number, content = "摘要"): ChatMessage {
  const info: ContextCompaction = {
    rounds: 2,
    messages: 4,
    tokensBefore: 900,
    tokensAfter: 120,
    at,
    trigger: "auto",
  }
  return msg({ role: "user", content, createdAt: at, compaction: info })
}

function processWith(steps: Partial<ProcessStep>[]): MessageProcess {
  return {
    steps: steps.map((step, index) => ({
      stepId: `st-${index}`,
      kind: "summary",
      title: "",
      payload: {},
      text: "",
      status: "done",
      durationMs: 0,
      startedAt: 0,
      ...step,
    })),
    startedAt: 0,
    endedAt: 1,
    interrupted: false,
  }
}

describe("compactThresholdRatio", () => {
  it("无有效窗口时回退默认阈值", () => {
    expect(compactThresholdRatio()).toBe(0.85)
    expect(compactThresholdRatio(null)).toBe(0.85)
    expect(compactThresholdRatio(0)).toBe(0.85)
    expect(compactThresholdRatio(-1)).toBe(0.85)
  })

  it("按窗口扣掉输出预留与 buffer，并钳在 0.5–1", () => {
    const small = compactThresholdRatio(16 * 1024, 32_000)
    expect(small).toBeGreaterThanOrEqual(0.5)
    expect(small).toBeLessThan(0.7)

    const large = compactThresholdRatio(128 * 1024, 32_000)
    expect(large).toBeGreaterThan(0.77)
    expect(large).toBeLessThan(0.78)

    // maxOutput 更小 → 预留更少 → 阈值更高
    expect(compactThresholdRatio(128 * 1024, 4_096)).toBeGreaterThan(large)

    // 极小窗口也不会塌到 0 以下
    expect(compactThresholdRatio(4_096, 32_000)).toBe(0.5)
  })
})

describe("groupRounds", () => {
  it("user 开轮、assistant 归入上一轮，孤立 assistant 自成一轮", () => {
    const rounds = groupRounds([
      msg({ role: "assistant", content: "开场" }),
      msg({ role: "user", content: "看 [a](b.md) /review 这里" }),
      msg({ role: "assistant", content: "回答" }),
      msg({ role: "user", content: "第二轮" }),
    ])

    expect(rounds).toHaveLength(3)
    expect(rounds[0].title).toBe("对话")
    expect(rounds[1].title).toBe("看 这里")
    expect(rounds[1].messages.map((message) => message.content)).toEqual([
      "看 [a](b.md) /review 这里",
      "回答",
    ])
    expect(rounds[2].title).toBe("第二轮")
  })

  it("跳过压缩摘要，纯 token 消息回退「附件消息」", () => {
    const rounds = groupRounds([
      msg({ role: "user", content: "[a](b.md)" }),
      compaction(10),
      msg({ role: "assistant", content: "回答" }),
    ])

    expect(rounds).toHaveLength(1)
    expect(rounds[0].title).toBe("附件消息")
    expect(rounds[0].messages).toHaveLength(2)
  })

  it("子代理消息挂回发起委派的父消息之后（跨轮运行不漂移）", () => {
    const subagent = (id: string, parentMessageId: string) =>
      msg({
        role: "assistant",
        content: "报告",
        subagent: {
          agentId: id,
          agentType: "explore",
          description: "调研",
          prompt: "",
          parentMessageId,
          status: "running" as const,
          startedAt: 1,
          round: 1,
        },
      })
    const rounds = groupRounds([
      msg({ role: "user", content: "第一轮" }),
      msg({ id: "a1", role: "assistant", content: "回答一" }),
      subagent("sub-1", "a1"),
      msg({ role: "user", content: "第二轮" }),
      msg({ id: "a2", role: "assistant", content: "回答二" }),
      // 子代理消息在数组里位于末尾（append 顺序），但属于第一轮
      subagent("sub-2", "a1"),
    ])

    expect(rounds).toHaveLength(2)
    expect(
      rounds[0].messages.map((message) => message.subagent?.agentId ?? message.id)
    ).toEqual([rounds[0].messages[0].id, "a1", "sub-1", "sub-2"])
    expect(rounds[1].messages.map((message) => message.id)).toHaveLength(2)
  })

  it("父消息缺失时子代理消息追加到末尾轮", () => {
    const rounds = groupRounds([
      msg({ role: "user", content: "问题" }),
      msg({
        role: "assistant",
        content: "报告",
        subagent: {
          agentId: "sub-x",
          agentType: "explore",
          description: "调研",
          prompt: "",
          parentMessageId: "deleted",
          status: "completed" as const,
          startedAt: 1,
          round: 1,
        },
      }),
    ])

    expect(rounds).toHaveLength(1)
    expect(rounds[0].messages).toHaveLength(2)
    expect(rounds[0].messages[1].subagent?.agentId).toBe("sub-x")
  })
})

describe("buildTurns", () => {
  it("过滤失败 / 空 assistant，保留压缩摘要、steers 与操作摘要", () => {
    const turns = buildTurns(
      [
        compaction(1),
        msg({
          role: "user",
          content: "问题",
          contextRefs: [{ kind: "file", name: "a.md" }],
        }),
        msg({
          role: "assistant",
          content: "回复",
          steers: ["补充"],
          process: processWith([
            {
              kind: "file_write",
              payload: { path: "x.md", created: true, lineDelta: "+1" },
            },
            { kind: "command", payload: { command: "npm test" } },
          ]),
        }),
        msg({ role: "assistant", content: "失败", status: "error" }),
        msg({ role: "assistant", content: "" }),
        msg({ role: "assistant", content: "还在生成", status: "streaming" }),
      ],
      "继续",
      [{ kind: "skill", name: "审查", id: "skill-1" }]
    )

    expect(turns.map((turn) => turn.role)).toEqual([
      "system",
      "user",
      "user",
      "assistant",
      "user",
    ])
    expect(turns[0].content).toBe("摘要")
    expect(turns[1].refs).toEqual([{ kind: "file", name: "a.md" }])
    expect(turns[2].content).toBe("补充")
    expect(turns[3].content).toBe("回复")
    expect(turns[3].ops).toEqual(["写入 x.md（新建，+1）", "执行命令 1 次"])
    expect(turns[4]).toMatchObject({
      content: "继续",
      refs: [{ kind: "skill", name: "审查", id: "skill-1" }],
    })
  })
})

describe("computeContextUsage", () => {
  it("无窗口返回 null；无锚点时按消息估算并标 approx", () => {
    expect(computeContextUsage([], undefined)).toBeNull()
    expect(computeContextUsage([], 0)).toBeNull()

    const messages = [
      msg({ role: "user", content: "你好" }),
      msg({ role: "assistant", content: "世界" }),
    ]
    const info = computeContextUsage(messages, 100)

    expect(info).toEqual({
      used: 4,
      approx: true,
      total: 100,
      messageTokens: 4,
    })
  })

  it("锚点取最近一次 usage 的 input，不重复加 outputTokens", () => {
    const messages = [
      msg({ role: "user", content: "问题", createdAt: 1 }),
      msg({
        role: "assistant",
        content: "回答",
        createdAt: 2,
        stats: { inputTokens: 1_000, outputTokens: 500, approx: false },
      }),
    ]

    const info = computeContextUsage(messages, 2_000)
    expect(info).not.toBeNull()
    expect(info!.used).toBe(1_002)
    expect(info!.approx).toBe(false)
    expect(info!.messageTokens).toBe(4)
  })

  it("锚点后的新增消息按估算追加，并标记 approx", () => {
    const messages = [
      msg({ role: "user", content: "问题", createdAt: 1 }),
      msg({
        role: "assistant",
        content: "回答",
        createdAt: 2,
        stats: { inputTokens: 1_000, outputTokens: 500, approx: false },
      }),
      msg({ role: "user", content: "追加", createdAt: 3 }),
    ]

    const info = computeContextUsage(messages, 2_000)
    expect(info!.used).toBe(1_004)
    expect(info!.approx).toBe(true)
  })

  it("最近一次压缩晚于旧 usage 时锚点失效，回退估算", () => {
    const messages = [
      msg({ role: "user", content: "旧问题", createdAt: 1 }),
      msg({
        role: "assistant",
        content: "旧回答",
        createdAt: 2,
        stats: { inputTokens: 50_000, outputTokens: 500, approx: false },
      }),
      compaction(3),
      msg({ role: "user", content: "新问题", createdAt: 4 }),
    ]

    const info = computeContextUsage(messages, 2_000)
    expect(info!.used).toBe(info!.messageTokens)
    expect(info!.approx).toBe(true)
    expect(info!.used).toBeLessThan(50_000)
  })

  it("压缩后的新锚点仍生效", () => {
    const messages = [
      msg({ role: "user", content: "旧问题", createdAt: 1 }),
      compaction(3),
      msg({
        role: "assistant",
        content: "新回答",
        createdAt: 4,
        stats: { inputTokens: 800, outputTokens: 200, approx: false },
      }),
    ]

    const info = computeContextUsage(messages, 2_000)
    expect(info!.used).toBe(802)
    expect(info!.approx).toBe(false)
  })
})

describe("附件与比例", () => {
  it("小文本附件按字节估算，文档 / 图片只计清单说明", () => {
    expect(
      attachmentTokens([
        { kind: "attach", name: "a.txt", size: 4_000 },
        { kind: "attach", name: "b.pdf", size: 4_000 },
        { kind: "file", name: "c.md" },
      ])
    ).toBe(1_048)
  })

  it("contextRatio 钳制在 0–1", () => {
    expect(contextRatio(null)).toBe(0)
    expect(contextRatio({ used: 0, approx: true, total: 100, messageTokens: 0 })).toBe(0)
    expect(contextRatio({ used: 50, approx: true, total: 100, messageTokens: 50 })).toBe(0.5)
    expect(contextRatio({ used: 200, approx: true, total: 100, messageTokens: 200 })).toBe(1)
  })
})
