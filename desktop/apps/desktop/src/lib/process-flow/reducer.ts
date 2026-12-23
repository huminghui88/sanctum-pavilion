import {
  createProcessState,
  type ProcessEnvelope,
  type ProcessState,
  type ProcessStep,
  type SessionEndData,
  type SessionStartData,
  type SessionSummaryData,
  type StepCreatedData,
  type StepDeltaData,
  type StepStatusData,
  type StepUpdateData,
  type ProcessErrorData,
} from "./types"

/** 缺口等待上限：超过 2s 仍未补齐的 seq 直接跳过，避免卡死 */
const GAP_TIMEOUT_MS = 2000

export type ApplyResult = {
  state: ProcessState
  /** 是否应该发起补发请求（缺口超时） */
  needResync: boolean
}

function stepIndex(steps: ProcessStep[], stepId: string): number {
  return steps.findIndex((s) => s.stepId === stepId)
}

/**
 * 单一入口 reducer：顺序保障 + 事件聚合 + 状态机流转。
 * 不修改入参；返回新 state 与是否需要补发。
 */
export function applyEvent(
  state: ProcessState,
  envelope: ProcessEnvelope,
): ApplyResult {
  const { seq, t } = envelope

  // 1) 去重：seq ≤ lastSeq 直接丢弃
  if (seq <= state.lastSeq) {
    return { state, needResync: false }
  }

  // 2) 乱序：seq > lastSeq + 1 入缓冲，等待缺口
  if (seq > state.lastSeq + 1) {
    const buffer = new Map(state.buffer)
    buffer.set(seq, envelope)
    // 清理过期缺口：时间戳早于 GAP_TIMEOUT_MS 的丢弃，标记需要补发
    const now = Date.now()
    let needResync = false
    for (const [s, ev] of buffer) {
      if (s < state.lastSeq || now - ev.t > GAP_TIMEOUT_MS) {
        buffer.delete(s)
        needResync = true
      }
    }
    return { state: { ...state, buffer }, needResync }
  }

  const next = reduceOne(state, envelope, t)
  let cursor = seq
  const buffer = new Map(next.buffer)

  // 3) 缓冲里连续的部分立即消费
  let needResync = false
  while (buffer.has(cursor + 1)) {
    const ev = buffer.get(cursor + 1)!
    buffer.delete(cursor + 1)
    cursor = ev.seq
    Object.assign(next, reduceOne(next, ev, ev.t))
  }

  // 过期缓冲清理
  const now = Date.now()
  for (const [s, ev] of buffer) {
    if (s < cursor || now - ev.t > GAP_TIMEOUT_MS) {
      buffer.delete(s)
      needResync = true
    }
  }
  next.buffer = buffer
  next.lastSeq = cursor
  return { state: next, needResync }
}

function reduceOne(
  state: ProcessState,
  envelope: ProcessEnvelope,
  t: number,
): ProcessState {
  const { type, data } = envelope
  const base: ProcessState = { ...state, lastSeq: envelope.seq }

  switch (type) {
    case "session.start": {
      const d = data as SessionStartData
      return {
        ...createProcessState(d.sessionId, envelope.seq),
        phase: "running",
        startedAt: t,
      }
    }

    case "step.created": {
      const d = data as StepCreatedData
      if (stepIndex(base.steps, d.stepId) >= 0) {
        return base
      }
      const step: ProcessStep = {
        stepId: d.stepId,
        kind: d.kind,
        title: d.title,
        payload: d.payload ?? {},
        text: "",
        status: "created",
        durationMs: 0,
        startedAt: t,
      }
      return {
        ...base,
        phase: base.phase === "idle" ? "running" : base.phase,
        steps: [...base.steps, step],
      }
    }

    case "step.delta": {
      const d = data as StepDeltaData
      const i = stepIndex(base.steps, d.stepId)
      if (i < 0) {
        return base
      }
      const step = base.steps[i]
      // 终态后到达的 delta 丢弃
      if (step.status === "done" || step.status === "failed") {
        return base
      }
      const steps = base.steps.slice()
      steps[i] = { ...step, text: step.text + d.text, status: "streaming" }
      return { ...base, steps }
    }

    case "step.update": {
      const d = data as StepUpdateData
      const i = stepIndex(base.steps, d.stepId)
      if (i < 0) {
        return base
      }
      const step = base.steps[i]
      // 终态后到达的结构化更新丢弃（与 delta 同口径）
      if (step.status === "done" || step.status === "failed") {
        return base
      }
      const steps = base.steps.slice()
      steps[i] = {
        ...step,
        text: d.text !== undefined ? d.text : step.text,
        payload: d.payload ? { ...step.payload, ...d.payload } : step.payload,
        status: "streaming",
      }
      return { ...base, steps }
    }

    case "step.status": {
      const d = data as StepStatusData
      const i = stepIndex(base.steps, d.stepId)
      if (i < 0) {
        return base
      }
      const step = base.steps[i]
      const steps = base.steps.slice()
      steps[i] = {
        ...step,
        status: d.status,
        durationMs: d.durationMs,
        payload: {
          ...step.payload,
          exitCode: d.exitCode,
          error: d.error,
        },
      }
      return { ...base, steps }
    }

    case "session.answer.start": {
      // 最终回答确认（本轮不再有工具步）：工作过程结束 → finishing（UI 层收起块）。
      // 工具循环中每个模型步都可能先输出「说明」再调工具，正文增量不代表工作
      // 结束——该事件由前端在轮次结束时统一发出，避免状态在
      // 已完成 / 进行中之间来回横跳、自动收起打断查阅。
      // endedAt 同步冻结：计时段即真实工作时段。仅从 running 流转，重复事件幂等
      if (base.phase !== "running") {
        return base
      }
      return { ...base, phase: "finishing", endedAt: t }
    }

    case "session.resume": {
      // 工具调用循环继续：折回正文后本轮回到工具执行 → running（解冻计时）。
      // 仅从 finishing / collapsing 回摆；summarized / error 不回摆
      if (base.phase !== "finishing" && base.phase !== "collapsing") {
        return base
      }
      return { ...base, phase: "running", endedAt: null }
    }

    case "session.summary": {
      const d = data as SessionSummaryData
      // summary 到达即进入 finishing：UI 渲染完成后再触发 collapsing
      return { ...base, phase: "finishing", summary: d }
    }

    case "session.end": {
      const d = data as SessionEndData
      return {
        ...base,
        phase: base.phase === "error" ? "error" : "summarized",
        // answer.start 已冻结的计时不回摆；无正文轮次（中断 / 失败）以轮次结束为终点
        endedAt: base.endedAt ?? t,
        summary: base.summary
          ? { ...base.summary, metrics: d.metrics ?? base.summary.metrics }
          : base.summary,
      }
    }

    case "error": {
      const d = data as ProcessErrorData
      return { ...base, phase: "error", error: d }
    }

    case "ping":
    case "pong":
      // 心跳不改变业务状态
      return base

    default:
      return base
  }
}

/**
 * 前端自造事件的聚合入口（B-07 子代理）：不经 seq 去重 / 乱序缓冲，直接按同一
 * reducer 聚合——子代理的思考条目、追加指令条目由 SubagentRunner 在本地合成
 * （后端 answer.* 信封之外没有对应 seq），lastSeq 保持不变。
 */
export function applyLocal(
  state: ProcessState,
  type: ProcessEnvelope["type"],
  data: unknown,
  t: number = Date.now()
): ProcessState {
  return reduceOne(state, { v: 1, sid: state.sessionId, seq: state.lastSeq, t, type, data }, t)
}

/**
 * rAF 合帧：把短时间内的多个 delta 合并为一次 state 更新。
 * rAF 在页面不可见或后台时会暂停，因此叠加一个 32ms 的 setTimeout 兜底，
 * 保证事件在任意前台状态下都会被消费（不丢帧、不卡死）。
 * 返回节流后的 dispatch 函数与清理函数。
 */
export function createRafDispatcher(
  dispatch: (event: ProcessEnvelope) => void,
): { push: (event: ProcessEnvelope) => void; flush: () => void } {
  let pending: ProcessEnvelope[] = []
  let frame = 0
  let fallback = 0

  const flush = () => {
    if (frame) {
      cancelAnimationFrame(frame)
      frame = 0
    }
    if (fallback) {
      clearTimeout(fallback)
      fallback = 0
    }
    const batch = pending
    pending = []
    for (const ev of batch) {
      dispatch(ev)
    }
  }

  const schedule = () => {
    frame = requestAnimationFrame(() => {
      frame = 0
      flush()
    })
    // rAF 节流（后台页 / 不可见）时的兜底：32ms 约两帧
    fallback = window.setTimeout(() => {
      fallback = 0
      flush()
    }, 32)
  }

  return {
    push: (event) => {
      pending.push(event)
      if (!frame && !fallback) {
        schedule()
      }
    },
    flush,
  }
}
