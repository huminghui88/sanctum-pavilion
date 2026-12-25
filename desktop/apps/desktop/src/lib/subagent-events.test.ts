import { describe, expect, it } from "vitest"

import { parseSubagentEvent, SUBAGENT_EVENT } from "./subagent-events"

describe("subagent-events 常量", () => {
  it("事件名与 Rust lib.rs SUBAGENT_EVENT 一致", () => {
    expect(SUBAGENT_EVENT).toBe("subagent-event")
  })
})

describe("parseSubagentEvent", () => {
  const agent = {
    agentId: "sub-1-7",
    agentType: "explore",
    description: "调研检索层",
  }

  it("started：首启带 seqBase / round / parentMessageId / prompt / modelLabel", () => {
    const event = parseSubagentEvent({
      sessionId: "s-1",
      kind: "started",
      resumed: false,
      round: 1,
      seqBase: 100_000,
      parentMessageId: "m-parent",
      agent: { ...agent, modelLabel: "Qwen3.5", prompt: "调研 A 库" },
    })
    expect(event).toEqual({
      sessionId: "s-1",
      kind: "started",
      resumed: false,
      round: 1,
      seqBase: 100_000,
      parentMessageId: "m-parent",
      agent: { ...agent, modelLabel: "Qwen3.5", prompt: "调研 A 库" },
    })
    // 未带模型名归一为 null（跟随会话的事件可能是旧后端发出）
    const bare = parseSubagentEvent({
      sessionId: "s-1",
      kind: "started",
      resumed: false,
      round: 1,
      seqBase: 100_000,
      agent: { ...agent, prompt: "调研 A 库" },
    })
    expect(bare?.kind === "started" && bare.agent.modelLabel).toBeNull()
  })

  it("started：续接轮 resumed=true，round 取整且至少为 1", () => {
    const event = parseSubagentEvent({
      sessionId: "s-1",
      kind: "started",
      resumed: true,
      round: 2.4,
      seqBase: 300_000,
      agent,
    })
    expect(event?.kind).toBe("started")
    if (event?.kind !== "started") {
      return
    }
    expect(event.resumed).toBe(true)
    expect(event.round).toBe(2)
    expect(event.seqBase).toBe(300_000)
    expect(event.parentMessageId).toBeNull()
    expect(event.agent.prompt).toBeNull()
  })

  it("started：解析身份色（非法值忽略，缺省不污染事件）", () => {
    const colored = parseSubagentEvent({
      sessionId: "s-1",
      kind: "started",
      resumed: false,
      round: 1,
      seqBase: 100_000,
      agent: { ...agent, color: "pink", prompt: "审查" },
    })
    expect(colored?.kind === "started" && colored.agent.color).toBe("pink")
    const unknown = parseSubagentEvent({
      sessionId: "s-1",
      kind: "started",
      resumed: false,
      round: 1,
      seqBase: 100_000,
      agent: { ...agent, color: "#ff0000" },
    })
    expect(unknown?.kind === "started" && unknown.agent.color).toBeUndefined()
  })

  it("settled：终态载荷逐字段（null 字段保留 null）", () => {
    const event = parseSubagentEvent({
      sessionId: "s-1",
      kind: "settled",
      agent,
      status: "completed",
      round: 1,
      report: "结论：采用 RRF。",
      error: null,
      durationMs: 65_000,
      toolUses: 7,
      totalTokens: 1234,
    })
    expect(event).toEqual({
      sessionId: "s-1",
      kind: "settled",
      agent: { ...agent, modelLabel: null, prompt: null },
      status: "completed",
      round: 1,
      report: "结论：采用 RRF。",
      error: null,
      durationMs: 65_000,
      toolUses: 7,
      totalTokens: 1234,
    })
  })

  it("settled：parked 是合法中间态；未知状态归 failed 而不是泄漏非法值", () => {
    const parked = parseSubagentEvent({
      sessionId: "s-1",
      kind: "settled",
      agent,
      status: "parked",
    })
    expect(parked?.kind === "settled" && parked.status).toBe("parked")
    const unknown = parseSubagentEvent({
      sessionId: "s-1",
      kind: "settled",
      agent,
      status: "zombie",
    })
    expect(unknown?.kind === "settled" && unknown.status).toBe("failed")
  })

  it("envelope：agentId 缺省时回退信封 sid", () => {
    const envelope = { v: 1, sid: "sub-1-7", seq: 100_001, t: 1, type: "step.created", data: {} }
    const explicit = parseSubagentEvent({ sessionId: "s-1", agentId: "sub-9", kind: "envelope", envelope })
    expect(explicit).toEqual({ sessionId: "s-1", agentId: "sub-9", kind: "envelope", envelope })
    const fallback = parseSubagentEvent({ sessionId: "s-1", kind: "envelope", envelope })
    expect(fallback).toEqual({ sessionId: "s-1", agentId: "sub-1-7", kind: "envelope", envelope })
  })

  it("形状不符一律 null（监听器静默忽略）", () => {
    expect(parseSubagentEvent(null)).toBeNull()
    expect(parseSubagentEvent("started")).toBeNull()
    expect(parseSubagentEvent({ kind: "started" })).toBeNull()
    expect(parseSubagentEvent({ sessionId: "s-1", kind: "started", agent: {} })).toBeNull()
    expect(parseSubagentEvent({ sessionId: "s-1", kind: "envelope" })).toBeNull()
    expect(parseSubagentEvent({ sessionId: "s-1", kind: "unknown", agent })).toBeNull()
  })
})
