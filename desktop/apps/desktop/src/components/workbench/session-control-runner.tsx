/**
 * 会话控制执行器（B-15，AppShell 级常驻组件）。
 *
 * Rust 工具（list_sessions / send_to_session / wait_sessions）只做参数校验与
 * 请求桥；真正的会话读写、目标轮次启动与 operation 状态都在这里完成——会话 /
 * 消息的唯一权威是前端 store（与 B-24 定时任务同一架构裁决）。
 *
 * 语义对齐 ZCode：
 * - send 异步回执 `accepted/queued + operation {sessionId, commandId}`；目标忙 /
 *   全局并发满时排队，空闲后自动启动；
 * - wait 按 operation 等待（any / all），`timeoutMs=0` 只取即时快照；
 * - 目标轮次无人值守：低风险与项目已允许规则放行，需审批操作跳过并在快照
 *   标记 attention（不弹审批卡、不挂死）；
 * - `self_wait` 由 Rust 与这里双重拒绝；self-send 只允许进入下一轮队列。
 */
import * as React from "react"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"

import { resolveAutomationModel, resolveAutomationThinking } from "@/lib/automation"
import { createLocalMessage, estimateTokens } from "@/lib/chat-service"
import { buildTurns, computeContextUsage } from "@/lib/context-usage"
import { effectiveContextWindow, effectiveMaxOutput } from "@/lib/model-limits"
import { isGenerativeModel, type Project, type Session } from "@/lib/types"
import { runAgentFlow } from "@/lib/process-flow/agent-ipc"
import { useProcessFlow } from "@/lib/process-flow/store"
import {
  toMessageProcess,
  type ConfirmResolution,
  type ProcessEnvelope,
  type SteerDrainedItem,
} from "@/lib/process-flow/types"
import { abortControllers } from "@/lib/session-abort"
import {
  buildSessionPage,
  canStartQueuedOperation,
  isTerminalOperation,
  MAX_CONTROL_QUEUE,
  MAX_OPERATIONS_KEPT,
  MAX_PARALLEL_GENERATIONS,
  MAX_WAIT_OPERATIONS,
  OPERATION_TTL_MS,
  SESSION_CONTROL_REQUEST_EVENT,
  truncateSessionReply,
  WAIT_POLL_MS,
  waitOverallStatus,
  waitReached,
  type ListReplyData,
  type SendReplyData,
  type SessionControlOperation,
  type SessionControlReply,
  type SessionControlRequest,
  type WaitAttention,
  type WaitOperationStatus,
  type WaitReplyData,
  type WaitSnapshot,
} from "@/lib/session-control"
import { loadEnabledSkills } from "@/lib/skills"
import { invoke } from "@/lib/tauri"
import { loadComposerPrefs, useWorkbench } from "@/lib/store"

type ControlRuntime = {
  workbench: ReturnType<typeof useWorkbench>
  flow: ReturnType<typeof useProcessFlow>
}

/** 内存态 operation（应用重启即丢失，wait 会返回 unknown） */
type OperationRecord = {
  operation: SessionControlOperation
  callerSessionId: string
  targetSessionId: string
  prompt: string
  title: string
  status: WaitOperationStatus
  startedAt: number
  finishedAt?: number
  attention?: WaitAttention
  reply?: string
  reason?: string
}

type ResolvedTarget = {
  provider: NonNullable<ReturnType<typeof resolveAutomationModel>>["provider"]
  model: NonNullable<ReturnType<typeof resolveAutomationModel>>["model"]
  thinking: string
  workspaceRoots: string[]
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`缺少参数 ${field}`)
  }
  return value.trim()
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export function SessionControlRunner({ children }: { children: React.ReactNode }) {
  const workbench = useWorkbench()
  const flow = useProcessFlow()
  const latestRef = React.useRef<ControlRuntime>({ workbench, flow })
  React.useEffect(() => {
    latestRef.current = { workbench, flow }
  })

  /** commandId → operation（含终态；保留 30 分钟 / 200 条） */
  const operationsRef = React.useRef<Map<string, OperationRecord>>(new Map())
  /** 目标会话 → 待启动 commandId 队列 */
  const queuesRef = React.useRef<Map<string, string[]>>(new Map())
  const pumpRef = React.useRef<() => void>(() => {})

  const pruneOperations = React.useCallback(() => {
    const now = Date.now()
    const map = operationsRef.current
    for (const [commandId, record] of map) {
      if (
        isTerminalOperation(record.status) &&
        record.finishedAt !== undefined &&
        now - record.finishedAt > OPERATION_TTL_MS
      ) {
        map.delete(commandId)
      }
    }
    if (map.size <= MAX_OPERATIONS_KEPT) {
      return
    }
    const terminal = [...map.entries()]
      .filter(([, record]) => isTerminalOperation(record.status))
      .sort((left, right) => (left[1].finishedAt ?? 0) - (right[1].finishedAt ?? 0))
    for (const [commandId] of terminal.slice(0, map.size - MAX_OPERATIONS_KEPT)) {
      map.delete(commandId)
    }
  }, [])

  const snapshotOf = React.useCallback((record: OperationRecord): WaitSnapshot => {
    const { workbench: wb } = latestRef.current
    const title = wb.getSession(record.targetSessionId)?.title ?? record.title
    return {
      operation: record.operation,
      status: record.status,
      title,
      reason: record.reason ?? null,
      attention: record.attention ?? null,
      reply: record.reply ? truncateSessionReply(record.reply) : null,
    }
  }, [])

  /** 解析目标会话的模型 / 推理档位 / 工作区（会话记录优先，composer 回退） */
  const resolveTarget = React.useCallback(
    (session: Session, prompt: string): ResolvedTarget | null => {
      const { workbench: wb } = latestRef.current
      const prefs = loadComposerPrefs()
      const wantedModelId = session.modelId ?? prefs.modelId ?? null
      const picked =
        resolveAutomationModel(wb.providers, wantedModelId) ??
        wb.providers
          .filter((provider) => provider.enabled)
          .flatMap((provider) =>
            provider.models.map((model) => ({ provider, model }))
          )
          .find(
            ({ model }) => model.enabled && isGenerativeModel(model)
          ) ??
        null
      if (!picked) {
        return null
      }
      const storedThinking = session.modelId ? session.thinking ?? "" : prefs.thinking ?? ""
      const thinking = resolveAutomationThinking(
        picked.model.reasoningLevels,
        storedThinking,
        prompt
      )
      const project: Project | null =
        wb.projects.find((item) => item.id === session.projectId) ?? null
      return {
        provider: picked.provider,
        model: picked.model,
        thinking,
        workspaceRoots: (project?.folders ?? [])
          .map((folder) => folder.path)
          .filter((path) => path.trim().length > 0),
      }
    },
    []
  )

  /** 启动一条已出队的 operation（真正跑目标会话的一轮） */
  const startOperation = React.useCallback(
    (record: OperationRecord) => {
      const { workbench: wb, flow: pf } = latestRef.current
      const target = wb.getSession(record.targetSessionId)
      if (!target) {
        record.status = "failed"
        record.reason = "目标会话已删除"
        record.finishedAt = Date.now()
        return
      }
      const resolved = resolveTarget(target, record.prompt)
      if (!resolved) {
        record.status = "failed"
        record.reason = "目标会话没有可用模型（供应商已停用或模型已删除）"
        record.finishedAt = Date.now()
        return
      }
      const { provider, model, thinking, workspaceRoots } = resolved
      // 首页新建会话可能仍带 autoStart：先清掉，避免目标被打开时重复起首轮
      wb.clearAutoStart(target.id)
      wb.setSessionModel(target.id, model.id, thinking)
      record.status = "running"
      record.startedAt = Date.now()
      record.attention = undefined
      record.reason = undefined
      record.reply = undefined

      const history = target.messages
      const turns = buildTurns(history, record.prompt)
      const roundInputTokens = estimateTokens(record.prompt)
      const caller = wb.getSession(record.callerSessionId)
      const crossSession = record.callerSessionId !== target.id
      const source = crossSession
        ? {
            kind: "session" as const,
            sessionId: record.callerSessionId,
            title: caller?.title ?? "另一会话",
          }
        : undefined
      const userMessage = createLocalMessage("user", record.prompt, {
        ...(source ? { source } : {}),
      })
      const assistant = createLocalMessage("assistant", "", {
        status: "streaming",
        modelLabel: model.modelId,
        modelProvider: provider.name,
      })
      wb.appendMessage(target.id, userMessage)
      wb.appendMessage(target.id, assistant)

      const controller = new AbortController()
      abortControllers.set(target.id, controller)
      pf.startGeneratingSession(target.id)
      pf.start(target.id)
      let liveSeq = 0
      const liveEvent = (type: ProcessEnvelope["type"], data: unknown) => {
        pf.push(target.id, {
          v: 1,
          sid: target.id,
          seq: ++liveSeq,
          t: Date.now(),
          type,
          data,
        })
      }
      liveEvent("session.start", { sessionId: target.id, seqBase: 0 })

      let acc = ""
      let reasoningAcc = ""
      let errorText: string | undefined
      let noteSeq = 0
      let steerSeq = 0
      const steers: string[] = []

      const captureAttention = (title: string, kind: "approval" | "question") => {
        const note = title.trim() || (kind === "question" ? "目标会话提问" : "需要审批的操作")
        record.attention = record.attention
          ? {
              kind: record.attention.kind,
              message: `${record.attention.message}；${note}`,
            }
          : { kind, message: note }
      }

      void (async () => {
        try {
          const skills = await loadEnabledSkills()
          const usage = computeContextUsage(history, effectiveContextWindow(model))
          const turn = await runAgentFlow({
            sessionId: target.id,
            messageId: assistant.id,
            projectId: target.projectId,
            mode: "confirm",
            planMode: false,
            retrievalPlan: {
              mode: "none",
              baseIds: [],
              requestedButUnavailable: false,
            },
            workspaceRoots,
            contextWindow: effectiveContextWindow(model),
            maxOutput: effectiveMaxOutput(model),
            usedTokens: usage?.used ?? 0,
            provider,
            model,
            thinking,
            reasoningMapping: model.reasoningMapping,
            turns,
            skills,
            todos: [],
            emit: liveEvent,
            signal: controller.signal,
            requestConfirm: async (request) => {
              captureAttention(
                request.title,
                request.kind === "question" ? "question" : "approval"
              )
              return { verdict: "skipped" } satisfies ConfirmResolution
            },
            onDelta: (chunk) => {
              if (!chunk) {
                return
              }
              acc += chunk
              wb.updateMessage(target.id, assistant.id, { content: acc })
            },
            onReasoning: (chunk) => {
              reasoningAcc += chunk
              wb.updateMessage(target.id, assistant.id, {
                reasoning: reasoningAcc,
              })
            },
            onRetract: () => {
              if (acc.trim()) {
                noteSeq += 1
                const stepId = `answer-note-${noteSeq}`
                liveEvent("step.created", {
                  stepId,
                  kind: "thinking",
                  title: "说明",
                })
                liveEvent("step.delta", { stepId, text: acc })
                liveEvent("step.status", {
                  stepId,
                  status: "done",
                  durationMs: 1,
                })
              }
              acc = ""
              wb.updateMessage(target.id, assistant.id, { content: "" })
              liveEvent("session.resume", {})
            },
            onReset: () => {
              acc = ""
              reasoningAcc = ""
              wb.updateMessage(target.id, assistant.id, {
                content: "",
                reasoning: "",
              })
            },
            onSteerDrained: (items: SteerDrainedItem[]) => {
              for (const item of items) {
                wb.removeQueuedInput(target.id, item.id)
                steerSeq += 1
                const stepId = `steer-${steerSeq}`
                liveEvent("step.created", {
                  stepId,
                  kind: "steer",
                  title: "用户追加要求",
                })
                liveEvent("step.delta", { stepId, text: item.text })
                liveEvent("step.status", {
                  stepId,
                  status: "done",
                  durationMs: 1,
                })
                steers.push(item.text)
              }
              wb.updateMessage(target.id, assistant.id, {
                steers: [...steers],
              })
            },
          })

          liveEvent("session.answer.start", {})
          if (controller.signal.aborted || turn.interrupted) {
            record.status = "interrupted"
            record.reply = (turn.content || acc) || undefined
            wb.updateMessage(target.id, assistant.id, {
              status: "done",
              content: turn.content || acc,
              reasoning: reasoningAcc || undefined,
              stats: {
                inputTokens: roundInputTokens,
                outputTokens: estimateTokens(acc),
                roundInputTokens,
                approx: true,
                interrupted: true,
              },
            })
          } else {
            const finalContent = turn.content || acc
            const emptyReply = !finalContent && !reasoningAcc
            if (emptyReply) {
              errorText =
                "模型没有返回任何内容（可能被上游限流或思考参数不兼容），请检查模型配置后重试。"
            }
            wb.updateMessage(target.id, assistant.id, {
              status: emptyReply ? "error" : "done",
              content: finalContent,
              reasoning: reasoningAcc || undefined,
              modelLabel: model.modelId,
              modelProvider: provider.name,
              ...(emptyReply ? { error: errorText } : {}),
              stats: emptyReply
                ? undefined
                : {
                    inputTokens: turn.usage.inputTokens,
                    outputTokens: turn.usage.outputTokens,
                    cacheReadTokens: turn.usage.cacheReadTokens || undefined,
                    cacheWriteTokens: turn.usage.cacheWriteTokens || undefined,
                    roundInputTokens,
                    latencyMs: turn.usage.latencyMs,
                    durationMs: turn.durationMs,
                    throughput:
                      turn.durationMs > 0 && turn.usage.outputTokens > 0
                        ? Math.round(
                            (turn.usage.outputTokens /
                              (turn.durationMs / 1000)) *
                              10
                          ) / 10
                        : undefined,
                    approx: turn.usage.approx,
                  },
            })
            record.status = emptyReply ? "failed" : "completed"
            record.reason = errorText
            record.reply = finalContent || undefined
          }
        } catch (error) {
          if (controller.signal.aborted) {
            record.status = "interrupted"
            record.reply = acc || undefined
            wb.updateMessage(target.id, assistant.id, {
              status: "done",
              stats: {
                inputTokens: roundInputTokens,
                outputTokens: estimateTokens(acc),
                roundInputTokens,
                approx: true,
                interrupted: true,
              },
            })
          } else {
            errorText =
              error instanceof Error ? error.message : "请求失败，请稍后重试"
            record.status = "failed"
            record.reason = errorText
            record.reply = acc || undefined
            wb.updateMessage(target.id, assistant.id, {
              status: "error",
              error: errorText,
            })
          }
        } finally {
          const interrupted =
            controller.signal.aborted || record.status === "interrupted"
          liveEvent("session.end", {
            reason: interrupted ? "interrupted" : "completed",
          })
          const finalState = pf.snapshot(target.id)
          if (finalState && finalState.steps.length > 0) {
            wb.updateMessage(target.id, assistant.id, {
              process: toMessageProcess(finalState, interrupted),
            })
          }
          abortControllers.delete(target.id)
          pf.stopGeneratingSession(target.id)
          record.finishedAt = Date.now()
          pumpRef.current()
        }
      })()
    },
    [resolveTarget]
  )

  /** 队列泵：目标空闲且全局有槽位时启动队首（每会话一次） */
  const pump = React.useCallback(() => {
    pruneOperations()
    const { flow: pf } = latestRef.current
    const generating = [...pf.getGeneratingSessionIds()]
    let slots = MAX_PARALLEL_GENERATIONS - generating.length
    if (slots <= 0) {
      return
    }
    for (const [targetId, queue] of queuesRef.current) {
      if (slots <= 0) {
        break
      }
      if (queue.length === 0 || !canStartQueuedOperation(targetId, generating)) {
        continue
      }
      const commandId = queue.shift()
      if (!commandId) {
        continue
      }
      const record = operationsRef.current.get(commandId)
      if (!record || (record.status !== "queued" && record.status !== "accepted")) {
        continue
      }
      startOperation(record)
      generating.push(targetId)
      slots -= 1
    }
    for (const [targetId, queue] of [...queuesRef.current]) {
      if (queue.length === 0) {
        queuesRef.current.delete(targetId)
      }
    }
  }, [pruneOperations, startOperation])
  React.useEffect(() => {
    pumpRef.current = pump
  }, [pump])

  const sendReplyOf = React.useCallback(
    (record: OperationRecord): SendReplyData => {
      const { workbench: wb } = latestRef.current
      const delivery =
        record.status === "failed"
          ? "none"
          : record.status === "running" ||
              record.status === "completed" ||
              record.status === "interrupted"
            ? "start_now"
            : "queued"
      return {
        admission: record.status === "failed" ? "rejected" : "accepted",
        delivery,
        operation: record.operation,
        title: wb.getSession(record.targetSessionId)?.title ?? record.title,
        reason: record.reason ?? null,
      }
    },
    []
  )

  const handleList = React.useCallback((request: SessionControlRequest): ListReplyData => {
    const { workbench: wb, flow: pf } = latestRef.current
    const payload = request.payload ?? {}
    const query = typeof payload.query === "string" ? payload.query : null
    const cursor = typeof payload.cursor === "string" ? payload.cursor : null
    const limit = asNumber(payload.limit, 50)
    return buildSessionPage({
      sessions: wb.sessions,
      projects: wb.projects,
      callerSessionId: request.callerSessionId,
      generatingSessionIds: pf.getGeneratingSessionIds(),
      query,
      cursor,
      limit,
    })
  }, [])

  const handleSend = React.useCallback(
    (request: SessionControlRequest): SendReplyData => {
      const { workbench: wb } = latestRef.current
      const payload = request.payload ?? {}
      const targetSessionId = requireText(payload.targetSessionId, "targetSessionId")
      const prompt = requireText(payload.prompt, "prompt")
      const commandId = requireText(payload.commandId, "commandId")
      const existing = operationsRef.current.get(commandId)
      if (existing) {
        if (
          existing.callerSessionId !== request.callerSessionId ||
          existing.targetSessionId !== targetSessionId ||
          existing.prompt !== prompt
        ) {
          throw new Error(
            "command_id 冲突：同一 command_id 已用于另一条投递；请为新投递省略 retry_of"
          )
        }
        return sendReplyOf(existing)
      }
      const target = wb.getSession(targetSessionId)
      if (!target) {
        throw new Error(
          `未找到会话 ${targetSessionId}；先调用 list_sessions 获取有效 session_id（不要从标题推断）`
        )
      }
      if (target.archived) {
        throw new Error(
          `目标会话 ${targetSessionId} 已归档；先让用户取消归档再投递`
        )
      }
      if (!resolveTarget(target, prompt)) {
        throw new Error(
          "目标会话没有可用模型（供应商已停用或模型已删除）；请先在设置 → 模型启用生成类模型"
        )
      }
      const queue = queuesRef.current.get(targetSessionId) ?? []
      if (queue.length >= MAX_CONTROL_QUEUE) {
        throw new Error(
          `目标会话排队已满（${MAX_CONTROL_QUEUE} 条）；先 wait_sessions 等已有投递完成`
        )
      }
      const record: OperationRecord = {
        operation: { sessionId: targetSessionId, commandId },
        callerSessionId: request.callerSessionId,
        targetSessionId,
        prompt,
        title: target.title,
        status: "accepted",
        startedAt: Date.now(),
      }
      operationsRef.current.set(commandId, record)
      queue.push(commandId)
      queuesRef.current.set(targetSessionId, queue)
      pumpRef.current()
      if (record.status === "accepted") {
        record.status = "queued"
      }
      return sendReplyOf(record)
    },
    [resolveTarget, sendReplyOf]
  )

  const handleWait = React.useCallback(
    async (request: SessionControlRequest): Promise<WaitReplyData> => {
      const payload = request.payload ?? {}
      const mode = payload.mode
      if (mode !== "any" && mode !== "all") {
        throw new Error('mode 必须是 "any" 或 "all"')
      }
      const timeoutMs = Math.min(
        300_000,
        Math.max(0, Math.floor(asNumber(payload.timeoutMs, 30_000)))
      )
      if (!Array.isArray(payload.operations)) {
        throw new Error("缺少 operations")
      }
      if (
        payload.operations.length === 0 ||
        payload.operations.length > MAX_WAIT_OPERATIONS
      ) {
        throw new Error(`operations 必须有 1..${MAX_WAIT_OPERATIONS} 项`)
      }
      const operations: SessionControlOperation[] = []
      const unknown: WaitSnapshot[] = []
      for (const item of payload.operations) {
        if (!item || typeof item !== "object") {
          throw new Error("operations 的每一项都必须是 {sessionId, commandId}")
        }
        const raw = item as Record<string, unknown>
        const sessionId = requireText(raw.sessionId, "operations[].sessionId")
        const commandId = requireText(raw.commandId, "operations[].commandId")
        if (sessionId === request.callerSessionId) {
          throw new Error(
            "不能等待自己会话的后续轮次（self_wait）；请改为等待其它会话"
          )
        }
        if (
          operations.some(
            (operation) =>
              operation.sessionId === sessionId &&
              operation.commandId === commandId
          )
        ) {
          throw new Error("operations 中存在重复的 (sessionId, commandId)")
        }
        const operation = { sessionId, commandId }
        operations.push(operation)
        const record = operationsRef.current.get(commandId)
        if (!record) {
          unknown.push({
            operation,
            status: "unknown",
            reason: "operation 不存在或已过期（应用重启会清空会话控制操作表）",
            attention: null,
            reply: null,
          })
        } else if (record.callerSessionId !== request.callerSessionId) {
          throw new Error("不能等待其它会话发起的 operation（forbidden）")
        } else if (record.targetSessionId !== sessionId) {
          unknown.push({
            operation,
            status: "unknown",
            reason: "operation 与 sessionId 不匹配",
            attention: null,
            reply: null,
          })
        }
      }
      const snapshots = (): WaitSnapshot[] => {
        const result: WaitSnapshot[] = []
        for (const operation of operations) {
          const record = operationsRef.current.get(operation.commandId)
          if (!record) {
            const cached = unknown.find(
              (snapshot) => snapshot.operation.commandId === operation.commandId
            )
            result.push(
              cached ?? {
                operation,
                status: "unknown",
                reason: "operation 不存在或已过期",
                attention: null,
                reply: null,
              }
            )
            continue
          }
          result.push(snapshotOf(record))
        }
        return result
      }
      let current = snapshots()
      if (current.some((snapshot) => snapshot.status === "unknown")) {
        return { status: "unknown", operations: current }
      }
      if (timeoutMs > 0) {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          if (waitReached(current, mode)) {
            break
          }
          await sleep(WAIT_POLL_MS)
          current = snapshots()
          if (current.some((snapshot) => snapshot.status === "unknown")) {
            break
          }
        }
      }
      return {
        status: waitOverallStatus(current, mode),
        operations: current,
      }
    },
    [snapshotOf]
  )

  const handleRequest = React.useCallback(
    async (request: SessionControlRequest): Promise<unknown> => {
      pruneOperations()
      switch (request.op) {
        case "list":
          return handleList(request)
        case "send":
          return handleSend(request)
        case "wait":
          return handleWait(request)
        default:
          throw new Error(`未知的会话控制操作：${String(request.op)}`)
      }
    },
    [handleList, handleSend, handleWait, pruneOperations]
  )

  React.useEffect(() => {
    let disposed = false
    let unlisten: UnlistenFn | null = null
    void listen<SessionControlRequest>(
      SESSION_CONTROL_REQUEST_EVENT,
      (event) => {
        const request = event.payload
        void (async () => {
          let reply: SessionControlReply
          try {
            const data = await handleRequest(request)
            reply = { requestId: request.requestId, ok: true, data }
          } catch (error) {
            reply = {
              requestId: request.requestId,
              ok: false,
              error:
                error instanceof Error ? error.message : String(error ?? "未知错误"),
            }
          }
          try {
            await invoke("session_control_reply", { reply })
          } catch {
            // 请求可能已超时 / 本轮已中断；回包失败无需打扰用户
          }
        })()
      }
    ).then((stop) => {
      if (disposed) {
        stop()
      } else {
        unlisten = stop
      }
    })
    const timer = window.setInterval(() => pumpRef.current(), 1_000)
    return () => {
      disposed = true
      unlisten?.()
      window.clearInterval(timer)
    }
  }, [handleRequest])

  return <>{children}</>
}
