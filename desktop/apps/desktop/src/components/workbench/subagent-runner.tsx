/**
 * 子代理运行器（B-07，AppShell 级常驻组件）。
 *
 * 为什么放在渲染层：会话 / 消息的唯一权威是前端 store；子代理没有独立会话，
 * 它的一次运行以「子代理运行消息」（assistant + `message.subagent` 元数据）挂在
 * 发起委派的父会话里。Rust 后台子循环的事件不经父轮的 Tauri Channel（父轮几秒
 * 内就结束），而由 `SubagentHub` 经全局事件 `subagent-event` 广播，这里按 sessionId
 * 路由回父会话。
 *
 * 语义对齐 ZCode：
 * - 总在后台：started 立即建消息；过程流（step.*）实时内联；报告流式写入正文；
 * - 审批透传：子代理的 confirm.request 挂到父会话的审批通道（后端 per-session
 *   闸门保证同一时刻只有一条），回包带 `target = agentId`；
 * - parked：一轮结束但自己的后台任务仍在跑 → 消息标「等待后台任务」，后台任务
 *   结束后端再发 started(resumed)；
 * - 完成通知：settled（completed / failed / parked）后防抖发起一次 model-only 续轮
 *   （`autoContinue`），由父智能体汇总；父轮自己还在跑时后端返回 ran:false。
 */

import * as React from "react"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"

import { createLocalMessage, estimateTokens } from "@/lib/chat-service"
import { buildTurns, computeContextUsage } from "@/lib/context-usage"
import { readStored } from "@/lib/local-store"
import { notifyTurnFinished } from "@/lib/notifications"
import { isNoThinkLevel, resolveAutoThinking, THINKING_AUTO } from "@/lib/model-thinking"
import { runAgentFlow } from "@/lib/process-flow/agent-ipc"
import { applyEvent, applyLocal, createRafDispatcher } from "@/lib/process-flow/reducer"
import { turnAllowAll, useProcessFlow } from "@/lib/process-flow/store"
import {
  createProcessState,
  toMessageProcess,
  type ConfirmRequest,
  type ConfirmResolution,
  type MessageProcess,
  type ProcessEnvelope,
  type ProcessState,
  type ProcessStep,
  type SkillRef,
  type SteerDrainedItem,
} from "@/lib/process-flow/types"
import { abortControllers } from "@/lib/session-abort"
import { parseSubagentEvent, SUBAGENT_EVENT, type SubagentEvent } from "@/lib/subagent-events"
import {
  canStartContinuation,
  continuationRetrievalPlan,
  MAX_PARALLEL_GENERATIONS,
  resolveContinuationTarget,
} from "@/lib/subagent-continuation"
import { invoke, type SendDelivery } from "@/lib/tauri"
import { loadComposerPrefs, useWorkbench } from "@/lib/store"
import { useKnowledgeBases } from "@/lib/use-knowledge"
import type { SubagentRunMeta } from "@/lib/types"

/** settled → 续轮的防抖：同一会话多个子代理接连完成时合并成一次汇总 */
export const CONTINUATION_DEBOUNCE_MS = 800
/** 并发槽位 / 父轮占用时的重试间隔（A-18 口径） */
const SLOT_RETRY_MS = 5_000
/** 等待父轮结束与槽位的上限：超过则放弃本次续轮，通知留到用户下一次发消息时注入 */
const CONTINUATION_WAIT_MAX_MS = 10 * 60_000
/** 首帧思考条目的延迟：后端 ran:false（通知已被父轮消费）通常远快于此，占位消息不闪现 */
const FIRST_FRAME_DELAY_MS = 400

/** 一个子代理的运行态（内存；消息持久化由 store 镜像负责） */
type SubagentLive = {
  agentId: string
  sessionId: string
  messageId: string
  round: number
  startedAt: number
  /** 本轮流式正文累积（answer.delta；retract 时清空） */
  acc: string
  /** 前几轮的过程步骤（续接 / 后台唤醒轮跨轮累积展示） */
  prevSteps: ProcessStep[]
  thinking: ThinkingSlot
  /** 本轮是否已有工具步（思考条目标题用） */
  toolsRan: boolean
}

type ThinkingSlot = {
  seq: number
  stepId: string
  created: boolean
  closed: boolean
  startedAt: number
}

const freshThinking = (): ThinkingSlot => ({
  seq: 0,
  stepId: "answer-thinking-0",
  created: false,
  closed: false,
  startedAt: 0,
})

type SubagentFlowContextValue = {
  /** 运行中子代理的过程流（按 agentId；与父会话 process store 隔离） */
  flows: Record<string, ProcessState>
  /** 续接入口（消息卡 / 抽屉面板输入）：Running → 追加到当前轮；其它 → 开新轮 */
  sendToSubagent: (sessionId: string, agentId: string, message: string) => Promise<SendDelivery>
  /** 停止子代理：活动循环在检查点收敛；parked 直接终态化 */
  stopSubagent: (sessionId: string, agentId: string) => Promise<void>
}

const SubagentFlowContext = React.createContext<SubagentFlowContextValue | null>(null)

export function useSubagentFlow(agentId: string): ProcessState | undefined {
  const ctx = React.useContext(SubagentFlowContext)
  return ctx?.flows[agentId]
}

export function useSubagentActions(): SubagentFlowContextValue {
  const ctx = React.useContext(SubagentFlowContext)
  if (!ctx) {
    throw new Error("useSubagentActions 必须在 SubagentRunner 内使用")
  }
  return ctx
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function loadEnabledSkills(): Promise<SkillRef[]> {
  try {
    const stored = (await readStored("fangcun-skills")) as
      | { id: string; name: string; description?: string; enabled: boolean; content?: string }[]
      | null
    return (stored ?? [])
      .filter((skill) => skill.enabled && skill.content)
      .map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description ?? "",
        content: skill.content ?? "",
      }))
  } catch {
    return []
  }
}

const steerKey = (sessionId: string, agentId: string, text: string) =>
  `${sessionId}\u0000${agentId}\u0000${text}`

export function SubagentRunner({ children }: { children: React.ReactNode }) {
  const workbench = useWorkbench()
  const flow = useProcessFlow()
  const [knowledgeBases] = useKnowledgeBases()

  /** 异步执行期间读取最新动作（避免闭包快照） */
  const latestRef = React.useRef({ workbench, flow, knowledgeBases })
  React.useEffect(() => {
    latestRef.current = { workbench, flow, knowledgeBases }
  })

  const [flows, setFlows] = React.useState<Record<string, ProcessState>>({})
  const flowsRef = React.useRef<Record<string, ProcessState>>({})
  const dispatchers = React.useRef<Map<string, ReturnType<typeof createRafDispatcher>>>(new Map())
  const livesRef = React.useRef<Map<string, SubagentLive>>(new Map())
  /** 本运行器发起、仍挂起的审批（sessionId → agentId）：子代理终态化时清场 */
  const ownConfirmRef = React.useRef<Map<string, string>>(new Map())
  /** 续轮防抖定时器（按会话） */
  const continuationTimers = React.useRef<Map<string, number>>(new Map())
  /** 面板续接时乐观追加的指令（后端 steer.drained 到达时去重） */
  const optimisticSteersRef = React.useRef<Set<string>>(new Set())
  /** 开新轮的续接指令（agentId → {text, index}）：started(resumed) 重置过程流后插入条目 */
  const pendingTurnRef = React.useRef<Map<string, { text: string; index: number }>>(new Map())
  const disposedRef = React.useRef(false)

  const writeFlow = React.useCallback((agentId: string, state: ProcessState) => {
    flowsRef.current = { ...flowsRef.current, [agentId]: state }
    setFlows((prev) => ({ ...prev, [agentId]: state }))
  }, [])

  /** 前端自造事件（思考 / 追加指令条目）直接聚合，不占后端 seq */
  const mutateFlow = React.useCallback(
    (agentId: string, fn: (state: ProcessState) => ProcessState) => {
      const current = flowsRef.current[agentId]
      if (!current) {
        return
      }
      writeFlow(agentId, fn(current))
    },
    [writeFlow]
  )

  const getDispatcher = React.useCallback(
    (agentId: string) => {
      let dispatcher = dispatchers.current.get(agentId)
      if (!dispatcher) {
        dispatcher = createRafDispatcher((envelope: ProcessEnvelope) => {
          const current = flowsRef.current[agentId]
          if (!current) {
            return
          }
          writeFlow(agentId, applyEvent(current, envelope).state)
        })
        dispatchers.current.set(agentId, dispatcher)
      }
      return dispatcher
    },
    [writeFlow]
  )

  /* ---------- 思考条目（answer.reasoning → thinking 步骤，与父轮同口径） ---------- */

  const ensureThinking = React.useCallback(
    (live: SubagentLive, title: string) => {
      if (live.thinking.created && !live.thinking.closed) {
        return
      }
      if (live.thinking.closed) {
        live.thinking.seq += 1
        live.thinking.created = false
        live.thinking.closed = false
      }
      live.thinking.created = true
      live.thinking.stepId = `answer-thinking-${live.thinking.seq}`
      live.thinking.startedAt = Date.now()
      const stepId = live.thinking.stepId
      mutateFlow(live.agentId, (state) =>
        applyLocal(state, "step.created", { stepId, kind: "thinking", title })
      )
    },
    [mutateFlow]
  )

  const closeThinking = React.useCallback(
    (live: SubagentLive, status: "done" | "failed") => {
      if (live.thinking.closed || !live.thinking.created) {
        return
      }
      live.thinking.closed = true
      const stepId = live.thinking.stepId
      const durationMs = Math.max(1, Date.now() - live.thinking.startedAt)
      mutateFlow(live.agentId, (state) =>
        applyLocal(state, "step.status", { stepId, status, durationMs })
      )
    },
    [mutateFlow]
  )

  /**
   * 把「已流出但还不能确认是最终回答」的正文折进过程块「说明」条目
   * （与父轮 answer.retract 同口径）。后端只在同一步内「正文 + 工具调用」时
   * 发 retract；跨步的中间叙述（length 续写 / steer 注入后下一步才调工具）到
   * 这里才归位，避免运行中的处理叙述被当成正文 / 报告展示。
   */
  const foldNarration = React.useCallback(
    (live: SubagentLive) => {
      // 序号总是推进：即使本次没有正文，下一条思考也不能复用已收口的 stepId
      // （reducer 会忽略重复 step.created，导致后续思考增量全部丢失）
      live.thinking.seq += 1
      const text = live.acc
      const hadText = text.trim().length > 0
      if (hadText) {
        const noteId = `answer-note-${live.thinking.seq}`
        mutateFlow(live.agentId, (state) =>
          applyLocal(
            applyLocal(
              applyLocal(state, "step.created", { stepId: noteId, kind: "thinking", title: "说明" }),
              "step.delta",
              { stepId: noteId, text }
            ),
            "step.status",
            { stepId: noteId, status: "done", durationMs: 1 }
          )
        )
      }
      live.acc = ""
      live.thinking.created = false
      live.thinking.closed = false
      if (text.length > 0) {
        latestRef.current.workbench.updateMessage(live.sessionId, live.messageId, { content: "" })
      }
    },
    [mutateFlow]
  )

  /* ---------- 消息写入 ---------- */

  /** 读取子代理消息当前元数据（消息已被删除时返回 null） */
  const readMeta = React.useCallback((live: SubagentLive): SubagentRunMeta | null => {
    const { workbench: wb } = latestRef.current
    const session = wb.getSession(live.sessionId)
    const current = session?.messages.find((message) => message.id === live.messageId)
    return current?.subagent ?? null
  }, [])

  /** 过程流里插入一条「追加指令」条目（前端自造，不占后端 seq） */
  const insertSteerStep = React.useCallback(
    (agentId: string, text: string, index: number) => {
      const stepId = `subagent-steer-${agentId}-${index}`
      mutateFlow(agentId, (state) =>
        applyLocal(
          applyLocal(
            applyLocal(state, "step.created", { stepId, kind: "steer", title: "追加指令" }),
            "step.delta",
            { stepId, text }
          ),
          "step.status",
          { stepId, status: "done", durationMs: 1 }
        )
      )
    },
    [mutateFlow]
  )

  /** 续接对话追加一条（父模型 / 用户面板发给子代理的指令）。
   *  `intoFlow` = 同时在当前轮过程流里插入「追加指令」条目（steer 进运行中的轮）；
   *  开新轮的续接由 started(resumed) 重置过程流后再插入（pendingTurnRef 接力） */
  const appendSubagentTurn = React.useCallback(
    (live: SubagentLive, text: string, intoFlow: boolean) => {
      const meta = readMeta(live)
      if (!meta) {
        return
      }
      const turns = [...(meta.subagentTurns ?? []), { message: text, at: Date.now() }]
      latestRef.current.workbench.updateMessage(live.sessionId, live.messageId, {
        subagent: { ...meta, subagentTurns: turns },
      })
      if (intoFlow) {
        insertSteerStep(live.agentId, text, turns.length)
      }
    },
    [insertSteerStep, readMeta]
  )

  /* ---------- 续轮（model-only 汇总） ---------- */

  const executeContinuation = React.useCallback(async (sessionId: string) => {
    // 等父轮结束 + 并发槽位（父轮在跑 = 它自己会消费通知；超时放弃，通知留下轮注入）
    const since = Date.now()
    for (;;) {
      const { workbench: wb, flow: pf } = latestRef.current
      if (disposedRef.current || !wb.getSession(sessionId)) {
        return
      }
      if (canStartContinuation(pf.getGeneratingSessionIds(), sessionId, MAX_PARALLEL_GENERATIONS)) {
        break
      }
      if (Date.now() - since >= CONTINUATION_WAIT_MAX_MS) {
        return
      }
      await sleep(SLOT_RETRY_MS)
    }
    // 检查与占槽之间没有 await：同步原子占位，与 ChatView 的队列泵互斥
    const { workbench: wb, flow: pf, knowledgeBases: bases } = latestRef.current
    pf.startGeneratingSession(sessionId)
    const session = wb.getSession(sessionId)
    const target = session
      ? resolveContinuationTarget(session, wb.providers, wb.projects, loadComposerPrefs())
      : null
    if (!session || !target) {
      pf.stopGeneratingSession(sessionId)
      return
    }
    const project = wb.projects.find((item) => item.id === session.projectId) ?? null
    const messages = session.messages
    const turns = buildTurns(messages)
    const resolvedThinking =
      target.thinking === THINKING_AUTO
        ? resolveAutoThinking(target.model.reasoningLevels, {
            message: "汇总后台子代理的结果并继续",
            planMode: target.planMode,
            hasContextRefs: false,
          })
        : target.thinking
    const controller = new AbortController()
    abortControllers.set(sessionId, controller)
    pf.start(sessionId)
    turnAllowAll.current[sessionId] = false
    // 占位消息延迟到首个事件到达才落列表：ran:false（通知已被父轮消费）时界面无痕
    const placeholder = createLocalMessage("assistant", "", {
      status: "streaming",
      modelLabel: target.model.modelId,
      modelProvider: target.provider.name,
    })
    const assistantId = placeholder.id
    let appended = false
    const ensureAppended = () => {
      if (!appended) {
        appended = true
        wb.appendMessage(sessionId, placeholder)
      }
    }
    let liveSeq = 0
    let toolsRan = false
    let answerStepSeq = 0
    let answerStepId = "answer-thinking-0"
    let answerStepStartedAt = 0
    let answerStepCreated = false
    let answerStepClosed = false
    // 函数声明互相引用（liveEvent 收口思考条目 / ensureAnswerStep 经 liveEvent 建条目）
    function liveEvent(type: ProcessEnvelope["type"], data: unknown) {
      ensureAppended()
      pf.push(sessionId, { v: 1, sid: sessionId, seq: ++liveSeq, t: Date.now(), type, data })
      if (type === "step.created") {
        const created = data as { kind?: string }
        if (created.kind && created.kind !== "thinking") {
          toolsRan = true
          closeAnswerStep("done")
        }
      }
    }
    function closeAnswerStep(status: "done" | "failed", error?: string) {
      if (answerStepClosed || !answerStepCreated) {
        return
      }
      answerStepClosed = true
      liveEvent("step.status", {
        stepId: answerStepId,
        status,
        durationMs: Math.max(1, Date.now() - answerStepStartedAt),
        error,
      })
    }
    function ensureAnswerStep(title: string) {
      if (answerStepCreated && !answerStepClosed) {
        return
      }
      if (answerStepClosed) {
        answerStepSeq += 1
        answerStepCreated = false
        answerStepClosed = false
      }
      answerStepCreated = true
      answerStepId = `answer-thinking-${answerStepSeq}`
      liveEvent("step.created", { stepId: answerStepId, kind: "thinking", title })
      answerStepStartedAt = Date.now()
    }
    // 首帧即可见（大上下文首包可达数分钟）；ran:false 的空往返远快于此，不触发
    const firstFrame = window.setTimeout(() => {
      if (!appended && resolvedThinking && !isNoThinkLevel(resolvedThinking)) {
        ensureAnswerStep("模型思考")
      }
    }, FIRST_FRAME_DELAY_MS)
    let acc = ""
    let reasoningAcc = ""
    let failed = false
    let planRejectedThisRun = false
    const steers: string[] = []
    let steerStepSeq = 0
    const contextInfo = computeContextUsage(messages, target.model.contextWindow)
    try {
      const enabledSkills = await loadEnabledSkills()
      const lastTodos = (() => {
        for (let index = messages.length - 1; index >= 0; index -= 1) {
          const steps = messages[index].process?.steps
          if (!steps) {
            continue
          }
          for (let stepIndex = steps.length - 1; stepIndex >= 0; stepIndex -= 1) {
            const step = steps[stepIndex]
            if (step.kind === "plan" && step.payload.todos && step.payload.todos.length > 0) {
              return step.payload.todos
            }
          }
        }
        return undefined
      })()
      const turn = await runAgentFlow({
        sessionId,
        messageId: assistantId,
        projectId: target.projectId,
        mode: target.mode,
        planMode: target.planMode,
        retrievalPlan: continuationRetrievalPlan(project, bases),
        workspaceRoots: target.workspaceRoots,
        contextWindow: target.model.contextWindow,
        maxOutput: target.model.maxOutput,
        usedTokens: contextInfo?.used ?? 0,
        provider: target.provider,
        model: target.model,
        thinking: resolvedThinking,
        reasoningMapping: target.model.reasoningMapping,
        reasoningLevelMappings: target.model.reasoningLevelMappings,
        turns,
        skills: enabledSkills,
        todos: lastTodos,
        autoContinue: true,
        emit: liveEvent,
        signal: controller.signal,
        requestConfirm: (req: ConfirmRequest): Promise<ConfirmResolution> => {
          // question 类是结构化问答，不属于「本轮不再询问」可豁免的权限询问
          if (turnAllowAll.current[sessionId] && req.risk !== "high" && req.kind !== "question") {
            return Promise.resolve({ verdict: "approved" as const })
          }
          return new Promise<ConfirmResolution>((resolve) => {
            const onAbort = () => pf.resolveSessionConfirm(sessionId, "skipped")
            controller.signal.addEventListener("abort", onAbort, { once: true })
            void pf.requestSessionConfirm(sessionId, req).then((resolution) => {
              controller.signal.removeEventListener("abort", onAbort)
              if (req.kind === "plan" && resolution.verdict !== "skipped") {
                // 计划批准 / 拒绝都自动关闭计划模式（与父轮同口径）
                wb.setSessionComposer(sessionId, { plan: false })
              }
              resolve(resolution)
            })
          })
        },
        onDelta: (chunk) => {
          if (chunk === "") {
            return
          }
          acc += chunk
          closeAnswerStep("done")
          wb.updateMessage(sessionId, assistantId, { content: acc })
        },
        onReasoning: (chunk) => {
          ensureAnswerStep(toolsRan ? "整理回答" : "模型思考")
          reasoningAcc += chunk
          wb.updateMessage(sessionId, assistantId, { reasoning: reasoningAcc })
          liveEvent("step.delta", { stepId: answerStepId, text: chunk })
        },
        onRetract: () => {
          // 本步既有正文又有工具调用：中间说明折进过程块「说明」，正文重新累积
          if (acc.trim()) {
            const noteId = `answer-note-${answerStepSeq}`
            liveEvent("step.created", { stepId: noteId, kind: "thinking", title: "说明" })
            liveEvent("step.delta", { stepId: noteId, text: acc })
            liveEvent("step.status", { stepId: noteId, status: "done", durationMs: 1 })
            answerStepSeq += 1
          }
          acc = ""
          closeAnswerStep("done")
          answerStepCreated = false
          answerStepClosed = false
          wb.updateMessage(sessionId, assistantId, { content: "" })
          liveEvent("session.resume", {})
        },
        onReset: () => {
          // B-01：模型步自动重试——丢弃已流出的部分正文与思考
          acc = ""
          reasoningAcc = ""
          closeAnswerStep("done")
          answerStepSeq += 1
          answerStepCreated = false
          answerStepClosed = false
          wb.updateMessage(sessionId, assistantId, { content: "", reasoning: "" })
        },
        onSteerDrained: (items) => {
          for (const item of items) {
            wb.removeQueuedInput(sessionId, item.id)
            steerStepSeq += 1
            const stepId = `steer-${steerStepSeq}`
            liveEvent("step.created", { stepId, kind: "steer", title: "用户追加要求" })
            liveEvent("step.delta", { stepId, text: item.text })
            liveEvent("step.status", { stepId, status: "done", durationMs: 1 })
            steers.push(item.text)
          }
          wb.updateMessage(sessionId, assistantId, { steers: [...steers] })
        },
      })
      if (!turn.ran) {
        // 没有待注入通知（父轮在跑时已消费）：静默收场
        return
      }
      liveEvent("session.answer.start", {})
      if (turn.retrieval) {
        wb.updateMessage(sessionId, assistantId, { retrieval: turn.retrieval })
      }
      if (turn.planRejected) {
        planRejectedThisRun = true
        wb.updateMessage(sessionId, assistantId, {
          status: "done",
          content: "已按你的要求停止：计划未获批准，未执行任何改动。",
          modelLabel: target.model.modelId,
          modelProvider: target.provider.name,
        })
        return
      }
      if (turn.planEntered) {
        wb.setSessionComposer(sessionId, { plan: true })
      }
      const finalContent = turn.content || acc
      const emptyReply = !finalContent && !reasoningAcc
      if (emptyReply) {
        failed = true
      }
      closeAnswerStep(emptyReply ? "failed" : "done", emptyReply ? "模型未返回内容" : undefined)
      wb.updateMessage(sessionId, assistantId, {
        status: emptyReply ? "error" : "done",
        content: finalContent,
        reasoning: reasoningAcc || undefined,
        modelLabel: target.model.modelId,
        modelProvider: target.provider.name,
        ...(emptyReply
          ? {
              error:
                "模型没有返回任何内容（可能被上游限流或思考参数不兼容），请检查模型配置后重试。",
            }
          : {}),
        stats: emptyReply
          ? undefined
          : {
              inputTokens: turn.usage.inputTokens,
              outputTokens: turn.usage.outputTokens,
              cacheReadTokens: turn.usage.cacheReadTokens || undefined,
              cacheWriteTokens: turn.usage.cacheWriteTokens || undefined,
              roundInputTokens: 0,
              latencyMs: turn.usage.latencyMs,
              durationMs: turn.durationMs,
              throughput:
                turn.durationMs > 0 && turn.usage.outputTokens > 0
                  ? Math.round((turn.usage.outputTokens / (turn.durationMs / 1000)) * 10) / 10
                  : undefined,
              approx: turn.usage.approx,
            },
      })
    } catch (error) {
      if (controller.signal.aborted) {
        closeAnswerStep("done")
        if (appended) {
          // 用户中断：保留已生成内容与思考过程，tokens 按估算记录
          wb.updateMessage(sessionId, assistantId, {
            status: "done",
            reasoning: reasoningAcc || undefined,
            stats: {
              inputTokens: estimateTokens(turns.map((turn) => turn.content).join("\n")),
              outputTokens: estimateTokens(acc),
              roundInputTokens: 0,
              approx: true,
              interrupted: true,
            },
          })
        }
      } else {
        failed = true
        const message = error instanceof Error ? error.message : "请求失败，请稍后重试"
        closeAnswerStep("failed", message.slice(0, 120))
        if (appended) {
          wb.updateMessage(sessionId, assistantId, { status: "error", error: message })
        }
      }
    } finally {
      window.clearTimeout(firstFrame)
      const interrupted = controller.signal.aborted
      if (appended) {
        liveEvent("session.end", { reason: interrupted ? "interrupted" : "completed" })
        const finalState = pf.snapshot(sessionId)
        if (finalState && finalState.steps.length > 0) {
          wb.updateMessage(sessionId, assistantId, {
            process: toMessageProcess(finalState, interrupted),
          })
        }
      }
      abortControllers.delete(sessionId)
      // 只清父轮自己的审批；子代理透传的留给子代理终态化时收口（B-07）
      pf.clearSessionConfirm(sessionId, (req) => Boolean(req.origin))
      pf.stopGeneratingSession(sessionId)
      if (appended && !interrupted && !planRejectedThisRun) {
        notifyTurnFinished({
          taskId: sessionId,
          turnId: assistantId,
          sessionTitle: wb.getSession(sessionId)?.title,
          failed,
        })
      }
    }
  }, [])

  /* ---------- 事件处理 ---------- */

  const handleConfirm = React.useCallback(
    (live: SubagentLive, req: ConfirmRequest) => {
      const { flow: pf } = latestRef.current
      const reply = (resolution: ConfirmResolution) => {
        void invoke("agent_confirm", {
          sessionId: live.sessionId,
          verdict: resolution.verdict,
          answers: resolution.answers ?? null,
          // 回包指明目标子代理的当前循环（与 agent-ipc 的父轮回包同一命令）
          target: live.agentId,
        }).catch(() => {
          // 子循环可能已结束（被停止）；回包尽力而为
        })
      }
      // 「本轮不再询问」对子代理同样生效（与父轮 requestConfirm 同口径；高风险 / 问答不豁免）
      if (turnAllowAll.current[live.sessionId] && req.risk !== "high" && req.kind !== "question") {
        reply({ verdict: "approved" })
        return
      }
      ownConfirmRef.current.set(live.sessionId, live.agentId)
      void pf.requestSessionConfirm(live.sessionId, req).then((resolution: ConfirmResolution) => {
        if (ownConfirmRef.current.get(live.sessionId) === live.agentId) {
          ownConfirmRef.current.delete(live.sessionId)
        }
        reply(resolution)
      })
    },
    []
  )

  const handleEvent = React.useCallback(
    (event: SubagentEvent) => {
      const { workbench: wb } = latestRef.current
      const agentId = event.kind === "envelope" ? event.agentId : event.agent.agentId

      if (event.kind === "started") {
        const existing = livesRef.current.get(agentId)
        // 先冲刷上一轮的合帧队列，再以本轮 seq 基数重置过程流
        dispatchers.current.get(agentId)?.flush()
        if (event.resumed && existing) {
          existing.round = event.round
          // 新一轮的过程流独立计时：settled 时写进 MessageProcess 的起点用本轮开始
          existing.startedAt = Date.now()
          existing.acc = ""
          existing.thinking = freshThinking()
          existing.toolsRan = false
          const meta = readMeta(existing)
          if (meta) {
            wb.updateMessage(existing.sessionId, existing.messageId, {
              content: "",
              subagent: {
                ...meta,
                status: "running",
                round: event.round,
                endedAt: undefined,
                error: undefined,
              },
            })
          }
        } else {
          // 首启（或消息已被删除后续接轮重建）：建子代理运行消息，挂在父会话末尾
          if (!wb.getSession(event.sessionId)) {
            return
          }
          const now = Date.now()
          const message = createLocalMessage("assistant", "", {
            status: "done",
            subagent: {
              agentId,
              agentType: event.agent.agentType,
              description: event.agent.description,
              modelLabel: event.agent.modelLabel ?? undefined,
              prompt: event.agent.prompt ?? "",
              parentMessageId: event.parentMessageId ?? "",
              status: "running",
              startedAt: now,
              round: event.round,
            },
          })
          wb.appendMessage(event.sessionId, message)
          livesRef.current.set(agentId, {
            agentId,
            sessionId: event.sessionId,
            messageId: message.id,
            round: event.round,
            startedAt: now,
            acc: "",
            prevSteps: [],
            thinking: freshThinking(),
            toolsRan: false,
          })
        }
        writeFlow(agentId, createProcessState(agentId, event.seqBase))
        // 开新轮的续接指令：新过程流的首条即「追加指令」
        const pendingTurn = pendingTurnRef.current.get(agentId)
        if (event.resumed && pendingTurn) {
          pendingTurnRef.current.delete(agentId)
          insertSteerStep(agentId, pendingTurn.text, pendingTurn.index)
        }
        return
      }

      const live = livesRef.current.get(agentId)
      if (!live) {
        return
      }

      if (event.kind === "settled") {
        dispatchers.current.get(agentId)?.flush()
        const state = flowsRef.current[agentId]
        const now = Date.now()
        const terminal = event.status !== "parked"
        const steps = [...live.prevSteps, ...(state?.steps ?? [])]
        const report =
          event.report ??
          (event.status === "completed" && live.acc.trim() ? live.acc : undefined)
        const meta = readMeta(live)
        if (!meta) {
          // 消息已被删除：子代理结果只经通知回到父轮，运行态不必保留
          livesRef.current.delete(agentId)
          return
        }
        const process: MessageProcess | undefined =
          steps.length > 0
            ? {
                steps,
                startedAt: live.startedAt,
                endedAt: now,
                interrupted: event.status === "cancelled",
              }
            : undefined
        mutateFlow(agentId, (prev) => ({ ...prev, endedAt: now }))
        wb.updateMessage(live.sessionId, live.messageId, {
          status: "done",
          content: report ?? live.acc,
          reasoning: undefined,
          ...(process ? { process } : {}),
          subagent: {
            ...meta,
            status: event.status,
            round: event.round,
            endedAt: terminal ? now : undefined,
            toolUses: event.toolUses,
            totalTokens: event.totalTokens ?? undefined,
            error: event.error ?? undefined,
            report,
            reports: [...(meta.reports ?? []), ...(report ? [report] : [])],
          },
        })
        // 本轮步骤转存为历史（下一轮 started 会重置过程流）
        live.prevSteps = steps
        live.acc = ""
        // 子代理终态化：它名下仍挂起的审批没有意义了
        if (terminal && ownConfirmRef.current.get(live.sessionId) === agentId) {
          ownConfirmRef.current.delete(live.sessionId)
          latestRef.current.flow.clearSessionConfirm(live.sessionId)
        }
        if (event.status === "completed" || event.status === "failed") {
          // 用户主动停止（cancelled）不是「任务结果」，不打扰
          notifyTurnFinished({
            taskId: live.sessionId,
            turnId: `${live.messageId}-${event.round}`,
            failed: event.status === "failed",
            subagent: { description: event.agent.description, status: event.status },
          })
        }
        // 完成通知（含 parked 中间通知）→ 防抖汇总续轮
        const timers = continuationTimers.current
        const previous = timers.get(live.sessionId)
        if (previous !== undefined) {
          window.clearTimeout(previous)
        }
        timers.set(
          live.sessionId,
          window.setTimeout(() => {
            timers.delete(live.sessionId)
            void executeContinuation(live.sessionId)
          }, CONTINUATION_DEBOUNCE_MS)
        )
        return
      }

      // envelope：子代理过程流信封
      const envelope = event.envelope
      switch (envelope.type) {
        case "confirm.request":
          // 仍喂给 reducer（推进 lastSeq），审批本体挂到父会话通道
          getDispatcher(agentId).push(envelope)
          handleConfirm(live, envelope.data as ConfirmRequest)
          return
        case "answer.reasoning": {
          // 仍喂给 reducer（推进 lastSeq）：子代理信封与后端 seq 同源，consumed
          // 的事件若跳过，后续 step.* 会因缺口进缓冲并在 2s 后被丢弃
          getDispatcher(agentId).push(envelope)
          const data = envelope.data as { text?: string }
          if (data.text) {
            ensureThinking(live, live.toolsRan ? "整理回答" : "子代理思考")
            const stepId = live.thinking.stepId
            mutateFlow(agentId, (state) =>
              applyLocal(state, "step.delta", { stepId, text: data.text })
            )
          }
          return
        }
        case "answer.delta": {
          getDispatcher(agentId).push(envelope)
          const data = envelope.data as { text?: string }
          if (!data.text) {
            return
          }
          closeThinking(live, "done")
          live.acc += data.text
          wb.updateMessage(live.sessionId, live.messageId, { content: live.acc })
          return
        }
        case "answer.retract": {
          // 本步既有正文又有工具调用：中间说明折进过程块，正文重新累积
          getDispatcher(agentId).push(envelope)
          closeThinking(live, "done")
          foldNarration(live)
          return
        }
        case "answer.reset": {
          // B-01：模型步自动重试——丢弃已流出的部分正文与思考
          getDispatcher(agentId).push(envelope)
          live.acc = ""
          closeThinking(live, "done")
          live.thinking.seq += 1
          live.thinking.created = false
          live.thinking.closed = false
          wb.updateMessage(live.sessionId, live.messageId, { content: "" })
          return
        }
        case "steer.drained": {
          // Running 续接（send_to_subagent → steer 进当前轮）已注入：记入续接对话
          getDispatcher(agentId).push(envelope)
          const data = envelope.data as { items?: SteerDrainedItem[] }
          for (const item of data.items ?? []) {
            const key = steerKey(live.sessionId, agentId, item.text)
            if (optimisticSteersRef.current.has(key)) {
              optimisticSteersRef.current.delete(key)
              continue
            }
            appendSubagentTurn(live, item.text, true)
          }
          return
        }
        default:
          break
      }
      if (envelope.type === "session.end" || envelope.type === "session.answer.start") {
        closeThinking(live, "done")
      } else if (envelope.type === "error") {
        closeThinking(live, "failed")
      } else if (envelope.type === "step.created") {
        const created = envelope.data as { kind?: string }
        if (created.kind && created.kind !== "thinking") {
          live.toolsRan = true
          closeThinking(live, "done")
          // 工具步开始 = 上一步的叙述阶段结束：跨步中间叙述在这里折进「说明」
          // （同一步内的情形后端已发 answer.retract，此处为无正文空操作）
          foldNarration(live)
        }
      }
      getDispatcher(agentId).push(envelope)
    },
    [
      appendSubagentTurn,
      closeThinking,
      ensureThinking,
      executeContinuation,
      foldNarration,
      getDispatcher,
      handleConfirm,
      insertSteerStep,
      mutateFlow,
      readMeta,
      writeFlow,
    ]
  )

  /* ---------- 面板动作 ---------- */

  const sendToSubagent = React.useCallback(
    async (sessionId: string, agentId: string, message: string): Promise<SendDelivery> => {
      const delivery = await invoke<SendDelivery>("agent_send_to_subagent", {
        sessionId,
        agentId,
        message,
      })
      const live = livesRef.current.get(agentId)
      if (live && delivery === "steered") {
        // steer 进当前轮：后端随后回发 steer.drained，记乐观项避免重复追加
        optimisticSteersRef.current.add(steerKey(sessionId, agentId, message))
      }
      // 三种投递都记入续接对话；开新轮的（new_turn / resumed）等 started 后再进过程流
      if (live) {
        appendSubagentTurn(live, message, delivery === "steered")
        if (delivery !== "steered") {
          const meta = readMeta(live)
          pendingTurnRef.current.set(agentId, {
            text: message,
            index: (meta?.subagentTurns?.length ?? 0) + 1,
          })
        }
      }
      return delivery
    },
    [appendSubagentTurn, readMeta]
  )

  const stopSubagent = React.useCallback(async (sessionId: string, agentId: string) => {
    await invoke("agent_stop_subagent", { sessionId, agentId })
  }, [])

  // 监听全局事件；StrictMode 重挂载用局部 cancelled 防泄漏
  React.useEffect(() => {
    disposedRef.current = false
    let unlisten: UnlistenFn | null = null
    let cancelled = false
    void listen(SUBAGENT_EVENT, (event) => {
      const parsed = parseSubagentEvent(event.payload)
      if (parsed && !cancelled) {
        handleEvent(parsed)
      }
    })
      .then((fn) => {
        if (cancelled) {
          fn()
        } else {
          unlisten = fn
        }
      })
      .catch((error: unknown) => {
        // 非 Tauri 环境（单测 / 浏览器）没有事件桥
        console.debug("[sanctum] 子代理事件监听失败", error)
      })
    return () => {
      cancelled = true
      disposedRef.current = true
      unlisten?.()
    }
  }, [handleEvent])

  // 卸载清理：合帧队列与定时器
  React.useEffect(() => {
    const timers = continuationTimers.current
    const dispatchersMap = dispatchers.current
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
      for (const dispatcher of dispatchersMap.values()) dispatcher.flush()
      dispatchersMap.clear()
    }
  }, [])

  const value = React.useMemo(
    () => ({ flows, sendToSubagent, stopSubagent }),
    [flows, sendToSubagent, stopSubagent]
  )

  return (
    <SubagentFlowContext.Provider value={value}>
      {children}
    </SubagentFlowContext.Provider>
  )
}
