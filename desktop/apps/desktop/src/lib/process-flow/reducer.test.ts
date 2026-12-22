import { afterEach, describe, expect, it, vi } from "vitest"

import { applyEvent } from "./reducer"
import { createProcessState, type ProcessEnvelope } from "./types"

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

describe("applyEvent 顺序保障", () => {
  it("seq ≤ lastSeq 的事件直接丢弃并返回原 state", () => {
    const state = createProcessState("s1", 3)
    const result = applyEvent(state, event("ping", 3, { t: 1 }))

    expect(result.state).toBe(state)
    expect(result.needResync).toBe(false)
  })

  it("乱序事件进缓冲，缺口补齐后按 seq 顺序消费", () => {
    const started = applyEvent(
      createProcessState("s1"),
      event("session.start", 1, { sessionId: "s1", seqBase: 0 })
    ).state

    const buffered = applyEvent(
      started,
      event("step.delta", 3, { stepId: "st1", text: "A" })
    )
    expect(buffered.state.lastSeq).toBe(1)
    expect(buffered.state.buffer.has(3)).toBe(true)
    expect(buffered.needResync).toBe(false)

    const filled = applyEvent(
      buffered.state,
      event("step.created", 2, {
        stepId: "st1",
        kind: "thinking",
        title: "思考",
      })
    )
    expect(filled.state.lastSeq).toBe(3)
    expect(filled.state.buffer.size).toBe(0)
    expect(filled.state.steps).toHaveLength(1)
    expect(filled.state.steps[0].text).toBe("A")
    expect(filled.state.steps[0].status).toBe("streaming")
  })

  it("缺口超过 2s 后清理缓冲并标记 needResync", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-21T00:00:00Z"))
    const state = createProcessState("s1", 1)

    const result = applyEvent(
      state,
      event("ping", 3, { t: 0 }, Date.now() - 2_001)
    )

    expect(result.needResync).toBe(true)
    expect(result.state.buffer.size).toBe(0)
    expect(result.state.lastSeq).toBe(1)
  })
})

describe("applyEvent 步骤与轮次状态机", () => {
  it("按 created → delta → status 推进，终态后的 delta / update 被丢弃", () => {
    let state = applyEvent(
      createProcessState("s1"),
      event("session.start", 1, { sessionId: "s1", seqBase: 0 })
    ).state
    state = applyEvent(
      state,
      event("step.created", 2, {
        stepId: "st1",
        kind: "thinking",
        title: "思考",
      })
    ).state
    state = applyEvent(
      state,
      event("step.delta", 3, { stepId: "st1", text: "你" })
    ).state
    state = applyEvent(
      state,
      event("step.delta", 4, { stepId: "st1", text: "好" })
    ).state

    expect(state.phase).toBe("running")
    expect(state.steps[0].text).toBe("你好")
    expect(state.steps[0].status).toBe("streaming")

    state = applyEvent(
      state,
      event("step.status", 5, {
        stepId: "st1",
        status: "done",
        durationMs: 1234,
      })
    ).state
    expect(state.steps[0].status).toBe("done")
    expect(state.steps[0].durationMs).toBe(1234)

    const afterLateDelta = applyEvent(
      state,
      event("step.delta", 6, { stepId: "st1", text: "迟到" })
    )
    expect(afterLateDelta.state.steps[0].text).toBe("你好")
    expect(afterLateDelta.state.lastSeq).toBe(6)

    const afterLateUpdate = applyEvent(
      afterLateDelta.state,
      event("step.update", 7, { stepId: "st1", text: "覆盖" })
    )
    expect(afterLateUpdate.state.steps[0].text).toBe("你好")
    expect(afterLateUpdate.state.lastSeq).toBe(7)
  })

  it("answer.start 冻结计时，resume 回摆，summary / end 收口", () => {
    let state = applyEvent(
      createProcessState("s1"),
      event("session.start", 1, { sessionId: "s1", seqBase: 0 }, 100)
    ).state
    expect(state.phase).toBe("running")
    expect(state.startedAt).toBe(100)

    state = applyEvent(state, event("session.answer.start", 2, {}, 900)).state
    expect(state.phase).toBe("finishing")
    expect(state.endedAt).toBe(900)

    // 重复 answer.start 幂等：非 running 不再改动
    state = applyEvent(state, event("session.answer.start", 3, {}, 950)).state
    expect(state.endedAt).toBe(900)

    state = applyEvent(state, event("session.resume", 4, {}, 1_000)).state
    expect(state.phase).toBe("running")
    expect(state.endedAt).toBeNull()

    const summary = {
      blocks: [{ kind: "done" as const, text: "完成" }],
      metrics: { steps: 1, files: 0, commands: 0, checks: 0, durationMs: 500 },
    }
    state = applyEvent(state, event("session.summary", 5, summary, 1_500)).state
    expect(state.phase).toBe("finishing")
    expect(state.summary?.blocks[0].text).toBe("完成")

    state = applyEvent(
      state,
      event("session.end", 6, { reason: "done", metrics: summary.metrics }, 1_600)
    ).state
    expect(state.phase).toBe("summarized")
    expect(state.endedAt).toBe(1_600)
    expect(state.summary?.metrics?.checks).toBe(0)
  })

  it("error 事件进入错误态并保留错误详情", () => {
    let state = applyEvent(
      createProcessState("s1"),
      event("session.start", 1, { sessionId: "s1", seqBase: 0 })
    ).state
    state = applyEvent(
      state,
      event("error", 2, {
        code: "model_error",
        message: "供应商超时",
        recoverable: true,
      })
    ).state

    expect(state.phase).toBe("error")
    expect(state.error).toEqual({
      code: "model_error",
      message: "供应商超时",
      recoverable: true,
    })
  })
})
