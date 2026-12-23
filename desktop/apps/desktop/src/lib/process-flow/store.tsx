import * as React from "react"
import { applyEvent, createRafDispatcher } from "./reducer"
import { notifyConfirmWaiting } from "@/lib/notifications"
import {
  createProcessState,
  type ConfirmAnswers,
  type ConfirmRequest,
  type ConfirmResolution,
  type ConfirmVerdict,
  type ProcessEnvelope,
  type ProcessState,
} from "./types"

/** 重连参数：指数退避，上限 30s、最多 8 次 */
const RECONNECT_BASE_MS = 800
const RECONNECT_MAX_MS = 30_000
const RECONNECT_MAX_TRIES = 8

/**
 * 「本轮不再询问」记忆（按会话索引；审批卡 onAllowAll 置位，每轮生成开始时重置）。
 * 提升为模块级：ChatView 的 runTurn 与 SubagentRunner 的续轮（B-07）在同一会话上
 * 串行，必须读写同一份——否则续轮里用户点「本轮不再询问」只放行一条。
 */
export const turnAllowAll: { current: Record<string, boolean> } = { current: {} }

type ReconnectFn = (lastSeq: number) => Promise<void>

/** 审批结论类型已上移至协议层（types.ts）；此处保留再导出以兼容既有引用 */
export type { ConfirmVerdict } from "./types"

/** 跨会话存续的待确认请求（挂在发起它的会话上，切走再切回仍在） */
export type SessionConfirmRequest = {
  sessionId: string
  req: ConfirmRequest
}

type ProcessFlowContextValue = {
  /** 按 sessionId 索引的过程流状态 */
  states: Record<string, ProcessState>
  /** 正在生成的会话 id（A-18 多会话并行：数组承载，多个会话可同时生成；
   *  切走再切回据此恢复停止按钮状态） */
  generatingSessionIds: string[]
  /** 同步读取正在生成的会话（B-04 队列泵：异步轮次结束时不能依赖渲染闭包快照） */
  getGeneratingSessionIds: () => string[]
  /** 标记某会话开始生成（幂等） */
  startGeneratingSession: (sessionId: string) => void
  /** 标记某会话生成结束（只移除该会话，不影响并行中的其它会话） */
  stopGeneratingSession: (sessionId: string) => void
  /** 各会话挂起的审批请求（confirm 档；并行时多个会话可各有一条） */
  pendingConfirms: Record<string, SessionConfirmRequest>
  /** 发起一条审批请求（confirm 档；Promise 在用户操作或中断时落定） */
  requestSessionConfirm: (sessionId: string, req: ConfirmRequest) => Promise<ConfirmResolution>
  /** 落定某会话的审批请求（允许 / 跳过 / 拒绝；question 类附带答案） */
  resolveSessionConfirm: (
    sessionId: string,
    verdict: ConfirmVerdict,
    answers?: ConfirmAnswers
  ) => void
  /** 清除某会话的审批请求（轮次结束兜底；未决时按「跳过」落定）。
   *  `keep` 返回 true 的请求保留——父轮收场不误清子代理透传上来的审批（B-07） */
  clearSessionConfirm: (sessionId: string, keep?: (req: ConfirmRequest) => boolean) => void
  /** 统一事件入口（去重/缓冲/聚合/流转） */
  push: (sessionId: string, envelope: ProcessEnvelope) => void
  /** 重置一段会话的过程流，等待真实事件 */
  start: (sessionId: string) => void
  /** 停止/中断 */
  stop: (sessionId: string) => void
  /** 收起过程流（UI 状态，不发网络请求） */
  collapse: (sessionId: string) => void
  /** 展开回看 */
  expand: (sessionId: string) => void
  /** 收起态：是否展开回看 */
  isExpanded: (sessionId: string) => boolean
  /**
   * 取一段会话的最终过程流快照（先冲刷合帧队列再读同步真值）；
   * 供轮次结束时序列化进消息持久化。
   */
  snapshot: (sessionId: string) => ProcessState | null
  /** 注册真实通道的重连回调（由 SSE 适配器注入） */
  setReconnect: (fn: ReconnectFn | null) => void
}

const ProcessFlowContext = React.createContext<ProcessFlowContextValue | undefined>(
  undefined
)

export function ProcessFlowProvider({ children }: { children: React.ReactNode }) {
  const [states, setStates] = React.useState<Record<string, ProcessState>>({})
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>({})
  /** 正在生成的会话 id 集合（A-18：多会话并行；停止按钮按会话派生） */
  const [generatingSessionIds, setGeneratingSessionIds] = React.useState<string[]>([])
  /** 同步真值镜像（B-04 队列泵读并发上限；状态更新即写，不依赖下一次渲染） */
  const generatingRef = React.useRef<string[]>([])
  /** confirm 档的挂起审批（按会话索引：并行时多个会话可各自等待用户答复） */
  const [pendingConfirms, setPendingConfirms] = React.useState<
    Record<string, SessionConfirmRequest>
  >({})
  const confirmResolvers = React.useRef<Map<string, (resolution: ConfirmResolution) => void>>(
    new Map()
  )
  /** 挂起审批的同步镜像（clearSessionConfirm 的 keep 守卫在事件回调里读，不等渲染提交） */
  const pendingConfirmsRef = React.useRef<Record<string, SessionConfirmRequest>>({})
  /** 同步真值：事件先落到这里（可同步读取快照），再镜像给 React 渲染 */
  const statesRef = React.useRef<Record<string, ProcessState>>({})
  const reconnectRef = React.useRef<ReconnectFn | null>(null)
  const reconnectTimers = React.useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const dispatchers = React.useRef<Map<string, ReturnType<typeof createRafDispatcher>>>(new Map())

  const startGeneratingSession = React.useCallback((sessionId: string) => {
    if (!generatingRef.current.includes(sessionId)) {
      generatingRef.current = [...generatingRef.current, sessionId]
    }
    setGeneratingSessionIds((current) =>
      current.includes(sessionId) ? current : [...current, sessionId]
    )
  }, [])

  const stopGeneratingSession = React.useCallback((sessionId: string) => {
    generatingRef.current = generatingRef.current.filter((id) => id !== sessionId)
    setGeneratingSessionIds((current) =>
      current.includes(sessionId) ? current.filter((id) => id !== sessionId) : current
    )
  }, [])

  const getGeneratingSessionIds = React.useCallback(() => generatingRef.current, [])

  /** 发起审批：同一条 Promise 在 resolveSessionConfirm / clearSessionConfirm 时落定 */
  const requestSessionConfirm = React.useCallback(
    (sessionId: string, req: ConfirmRequest) => {
      return new Promise<ConfirmResolution>((resolve) => {
        confirmResolvers.current.set(sessionId, resolve)
        pendingConfirmsRef.current = { ...pendingConfirmsRef.current, [sessionId]: { sessionId, req } }
        setPendingConfirms((current) => ({ ...current, [sessionId]: { sessionId, req } }))
        // B-22：审批等待系统通知（窗口在前台时 Rust 侧抑制）
        notifyConfirmWaiting({ taskId: sessionId, req })
      })
    },
    []
  )

  const resolveSessionConfirm = React.useCallback(
    (sessionId: string, verdict: ConfirmVerdict, answers?: ConfirmAnswers) => {
      delete pendingConfirmsRef.current[sessionId]
      setPendingConfirms((current) => {
        if (!(sessionId in current)) {
          return current
        }
        const next = { ...current }
        delete next[sessionId]
        return next
      })
      const resolve = confirmResolvers.current.get(sessionId)
      confirmResolvers.current.delete(sessionId)
      resolve?.({ verdict, answers })
    },
    []
  )

  const clearSessionConfirm = React.useCallback(
    (sessionId: string, keep?: (req: ConfirmRequest) => boolean) => {
      // 保留的请求（子代理透传的审批）不动：resolver 与卡片都留给它的发起方
      if (keep && pendingConfirmsRef.current[sessionId] && keep(pendingConfirmsRef.current[sessionId].req)) {
        return
      }
      delete pendingConfirmsRef.current[sessionId]
      setPendingConfirms((current) => {
        if (!(sessionId in current)) {
          return current
        }
        const next = { ...current }
        delete next[sessionId]
        return next
      })
      const resolve = confirmResolvers.current.get(sessionId)
      confirmResolvers.current.delete(sessionId)
      resolve?.({ verdict: "skipped" })
    },
    []
  )

  const getDispatcher = React.useCallback(
    (sessionId: string) => {
      let dispatcher = dispatchers.current.get(sessionId)
      if (!dispatcher) {
        dispatcher = createRafDispatcher((envelope) => {
          const current = statesRef.current[sessionId] ?? createProcessState(sessionId)
          const result = applyEvent(current, envelope)
          statesRef.current = { ...statesRef.current, [sessionId]: result.state }
          if (result.needResync) {
            const fn = reconnectRef.current
            if (fn) {
              const timer = setTimeout(() => void fn(result.state.lastSeq), 0)
              reconnectTimers.current.set(sessionId, timer)
            }
          }
          setStates((currentMap) => {
            const next = statesRef.current[sessionId]
            return currentMap[sessionId] === next ? currentMap : { ...currentMap, [sessionId]: next }
          })
        })
        dispatchers.current.set(sessionId, dispatcher)
      }
      return dispatcher
    },
    []
  )

  const push = React.useCallback(
    (sessionId: string, envelope: ProcessEnvelope) => {
      getDispatcher(sessionId).push(envelope)
    },
    [getDispatcher]
  )

  /** 冲刷合帧队列后读取同步真值（轮次结束时序列化用） */
  const snapshot = React.useCallback(
    (sessionId: string) => {
      getDispatcher(sessionId).flush()
      return statesRef.current[sessionId] ?? null
    },
    [getDispatcher]
  )

  /** summary 渲染完成后 300ms 触发收起动画阶段（实际高度动画在 UI 层）。
   *  用户在本轮手动展开过则跳过自动收起——查阅进行中被强制折叠会打断阅读 */
  const manualExpandRef = React.useRef<Record<string, boolean>>({})
  const scheduleCollapse = React.useCallback((sessionId: string) => {
    if (manualExpandRef.current[sessionId]) {
      return
    }
    setTimeout(() => {
      if (manualExpandRef.current[sessionId]) {
        return
      }
      setStates((current) => {
        const state = current[sessionId]
        if (!state || state.phase !== "finishing") return current
        return { ...current, [sessionId]: { ...state, phase: "collapsing" } }
      })
      setExpanded((current) => ({ ...current, [sessionId]: false }))
    }, 300)
  }, [])

  // 监听阶段流转：进入 running 自动展开（工作中可见），finishing 渲染完成后收起
  const prevPhases = React.useRef<Record<string, string>>({})
  React.useEffect(() => {
    for (const [id, state] of Object.entries(states)) {
      const prev = prevPhases.current[id]
      if (state.phase === "running" && prev !== "running") {
        setExpanded((current) => ({ ...current, [id]: true }))
      }
      if (state.phase === "finishing" && prev !== "finishing") {
        scheduleCollapse(id)
      }
      prevPhases.current[id] = state.phase
    }
  }, [states, scheduleCollapse])

  const start = React.useCallback((sessionId: string) => {
    // 重置该会话，等待外部 SSE 适配器推送事件（手动展开标记一并重置：
    // 「用户查阅中不自动收起」只对本轮生效）
    manualExpandRef.current[sessionId] = false
    statesRef.current = { ...statesRef.current, [sessionId]: createProcessState(sessionId) }
    setStates((current) => ({
      ...current,
      [sessionId]: statesRef.current[sessionId],
    }))
    setExpanded((current) => ({ ...current, [sessionId]: false }))
  }, [])

  const stop = React.useCallback((sessionId: string) => {
    const timer = reconnectTimers.current.get(sessionId)
    if (timer) clearTimeout(timer)
    const dispatcher = dispatchers.current.get(sessionId)
    dispatcher?.flush()
  }, [])

  const collapse = React.useCallback((sessionId: string) => {
    setExpanded((current) => ({ ...current, [sessionId]: false }))
  }, [])

  const expand = React.useCallback((sessionId: string) => {
    // 用户主动展开：本轮内不再自动收起（scheduleCollapse 据此跳过）
    manualExpandRef.current[sessionId] = true
    setExpanded((current) => ({ ...current, [sessionId]: true }))
  }, [])

  const setReconnect = React.useCallback((fn: ReconnectFn | null) => {
    reconnectRef.current = fn
  }, [])

  // 卸载清理：所有定时器与 rAF
  React.useEffect(() => {
    const timers = reconnectTimers.current
    const dispatchersMap = dispatchers.current
    return () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      for (const dispatcher of dispatchersMap.values()) dispatcher.flush()
      dispatchersMap.clear()
    }
  }, [])

  const value = React.useMemo(
    () => ({
      states,
      generatingSessionIds,
      getGeneratingSessionIds,
      startGeneratingSession,
      stopGeneratingSession,
      pendingConfirms,
      requestSessionConfirm,
      resolveSessionConfirm,
      clearSessionConfirm,
      push,
      start,
      stop,
      collapse,
      expand,
      isExpanded: (sessionId: string) => expanded[sessionId] ?? false,
      snapshot,
      setReconnect,
    }),
    [
      states,
      generatingSessionIds,
      getGeneratingSessionIds,
      startGeneratingSession,
      stopGeneratingSession,
      pendingConfirms,
      requestSessionConfirm,
      resolveSessionConfirm,
      clearSessionConfirm,
      push,
      start,
      stop,
      collapse,
      expand,
      expanded,
      snapshot,
      setReconnect,
    ]
  )

  return (
    <ProcessFlowContext.Provider value={value}>
      {children}
    </ProcessFlowContext.Provider>
  )
}

export function useProcessFlow() {
  const ctx = React.useContext(ProcessFlowContext)
  if (!ctx) {
    throw new Error("useProcessFlow must be used within ProcessFlowProvider")
  }
  return ctx
}

/** 供 SSE 适配器使用的重连退避计算器（纯函数，便于测试） */
export function reconnectDelay(attempt: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.max(0, attempt))
}

export const RECONNECT_LIMITS = {
  maxTries: RECONNECT_MAX_TRIES,
  maxDelayMs: RECONNECT_MAX_MS,
}