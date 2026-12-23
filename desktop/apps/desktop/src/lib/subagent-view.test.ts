import { describe, expect, it } from "vitest"

import {
  deriveSubagentView,
  latestSubagentReport,
  shouldShowSubagentResult,
} from "./subagent-view"
import type { ProcessStep } from "./process-flow/types"
import type { SubagentRunMeta } from "./types"

const meta = (partial: Partial<SubagentRunMeta> = {}): SubagentRunMeta => ({
  agentId: "sub-1",
  agentType: "explore",
  description: "调研",
  prompt: "",
  parentMessageId: "a1",
  status: "running",
  startedAt: 1,
  round: 1,
  ...partial,
})

const step = (stepId: string, text = ""): ProcessStep => ({
  stepId,
  kind: "tool_call",
  title: stepId,
  payload: {},
  text,
  status: "done",
  durationMs: 1,
  startedAt: 1,
})

describe("deriveSubagentView", () => {
  it("首轮运行中：过程取活步骤，正文作为当前轮流式", () => {
    const view = deriveSubagentView({
      meta: meta(),
      process: null,
      content: "正在分析…",
      liveSteps: [step("s1")],
    })
    expect(view.active).toBe(true)
    expect(view.steps.map((item) => item.stepId)).toEqual(["s1"])
    expect(view.reports).toEqual([])
    expect(view.streamingReport).toBe("正在分析…")
  })

  it("续接轮运行中：历史步骤拼回 + 历史报告保留 + 新轮流式正文可见", () => {
    const view = deriveSubagentView({
      meta: meta({ status: "running", round: 2, reports: ["第一轮报告"] }),
      process: { steps: [step("s1")], startedAt: 1, endedAt: 2, interrupted: false },
      content: "第二轮输出",
      liveSteps: [step("s2")],
    })
    expect(view.steps.map((item) => item.stepId)).toEqual(["s1", "s2"])
    expect(view.reports).toEqual(["第一轮报告"])
    expect(view.streamingReport).toBe("第二轮输出")
  })

  it("已结束：只显示逐轮报告，content 不重复成流式", () => {
    const view = deriveSubagentView({
      meta: meta({ status: "completed", reports: ["R1", "R2"] }),
      process: { steps: [step("s1"), step("s2")], startedAt: 1, endedAt: 2, interrupted: false },
      content: "R2",
    })
    expect(view.active).toBe(false)
    expect(view.reports).toEqual(["R1", "R2"])
    expect(view.streamingReport).toBe("")
  })

  it("落定但无逐轮报告（旧消息）：正文回退为单份报告", () => {
    const view = deriveSubagentView({
      meta: meta({ status: "completed", reports: undefined }),
      process: null,
      content: "历史报告正文",
    })
    expect(view.reports).toEqual(["历史报告正文"])
    expect(view.streamingReport).toBe("")
  })

  it("parked 也算运行中（活过程流继续可见）", () => {
    const view = deriveSubagentView({
      meta: meta({ status: "parked" }),
      process: { steps: [step("s1")], startedAt: 1, endedAt: 2, interrupted: false },
      content: "中间报告",
      liveSteps: [],
    })
    expect(view.active).toBe(true)
    expect(view.steps.map((item) => item.stepId)).toEqual(["s1"])
    expect(view.streamingReport).toBe("中间报告")
  })
})

describe("shouldShowSubagentResult", () => {
  it("只在 completed / parked 时展示回写块", () => {
    expect(shouldShowSubagentResult(meta({ status: "completed" }))).toBe(true)
    expect(shouldShowSubagentResult(meta({ status: "parked" }))).toBe(true)
    expect(shouldShowSubagentResult(meta({ status: "running" }))).toBe(false)
    expect(shouldShowSubagentResult(meta({ status: "failed" }))).toBe(false)
    expect(shouldShowSubagentResult(meta({ status: "cancelled" }))).toBe(false)
  })
})

describe("latestSubagentReport", () => {
  it("优先取逐轮报告末项", () => {
    expect(
      latestSubagentReport(meta({ reports: ["R1", "R2"], report: "R1" }))
    ).toBe("R2")
  })

  it("无逐轮报告时回退单值 report", () => {
    expect(latestSubagentReport(meta({ reports: [], report: "单轮报告" }))).toBe(
      "单轮报告"
    )
  })

  it("completed 且报告都缺失时用正文兜底；运行中 / 失败不兜底", () => {
    expect(latestSubagentReport(meta({ status: "completed" }), "正文报告")).toBe(
      "正文报告"
    )
    expect(latestSubagentReport(meta({ status: "running" }), "流式正文")).toBe("")
    expect(latestSubagentReport(meta({ status: "failed" }), "失败前正文")).toBe("")
  })

  it("空白报告视为缺失", () => {
    expect(latestSubagentReport(meta({ status: "completed", reports: ["  "] }), "  ")).toBe(
      ""
    )
  })
})
