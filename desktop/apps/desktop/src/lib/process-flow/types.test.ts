import { afterEach, describe, expect, it, vi } from "vitest"

import { applyEvent } from "./reducer"
import {
  createProcessState,
  toMessageProcess,
  type ProcessEnvelope,
  type StepKind,
} from "./types"

function event(
  type: ProcessEnvelope["type"],
  seq: number,
  data: unknown = null,
  t = Date.now()
): ProcessEnvelope {
  return { v: 1, sid: "s1", seq, t, type, data }
}

afterEach(() => {
  vi.useRealTimers()
})

describe("过程流起点（时长口径）", () => {
  it("createProcessState 默认以创建时刻为起点", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-23T10:00:00Z"))
    const state = createProcessState("s1")

    expect(state.startedAt).toBe(Date.now())
    expect(state.endedAt).toBeNull()
  })

  it("session.start 仍以事件时刻覆盖起点（父轮语义不变）", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-23T10:00:05Z"))
    const started = applyEvent(
      createProcessState("s1"),
      event("session.start", 1, { sessionId: "s1", seqBase: 0 }, Date.now() - 2_000)
    ).state

    expect(started.startedAt).toBe(Date.now() - 2_000)
  })

  it("toMessageProcess 对缺失起点回退到最早步骤，避免固化 0", () => {
    const state = createProcessState("s1")
    const start = 1_900_000_000_000
    state.steps = [
      {
        stepId: "st1",
        kind: "thinking" as StepKind,
        title: "思考",
        payload: {},
        text: "",
        status: "done",
        durationMs: 10,
        startedAt: start + 500,
      },
      {
        stepId: "st2",
        kind: "tool_call" as StepKind,
        title: "搜索",
        payload: {},
        text: "",
        status: "done",
        durationMs: 10,
        startedAt: start,
      },
    ]
    state.startedAt = 0
    state.endedAt = start + 3_000

    const process = toMessageProcess(state)
    expect(process.startedAt).toBe(start)
    expect(process.endedAt).toBe(start + 3_000)
  })

  it("toMessageProcess 无步骤且无起点时保持 0（渲染层按 0 秒兜底）", () => {
    const state = createProcessState("s1")
    state.startedAt = 0
    state.endedAt = 1_900_000_002_000

    expect(toMessageProcess(state).startedAt).toBe(0)
  })
})
