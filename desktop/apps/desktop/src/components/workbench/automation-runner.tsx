/**
 * 定时任务调度执行器（B-24，AppShell 级常驻组件）。
 *
 * 为什么放在渲染层：会话 / 消息的唯一权威是前端 store（经 `db_save_sessions`
 * 差异镜像落库），Rust 后台造会话会与镜像、审批、通知链路冲突。Rust 只发
 * `automation-tick`（20s）作为 WebView 隐藏时 timer 被节流的保险；到期判定、
 * 任务认领、后台会话创建与执行都在这里完成。
 *
 * 语义对齐 ZCode：
 * - 每 20s 评估一次；错过 >5 分钟记 skipped 不补跑，≤5 分钟仍执行一次；
 * - 同一任务 pending / running 单飞（本次触发记 skipped 并推进下次时间）；
 * - 手动运行不受启用开关限制，也不推进周期任务的 nextRunAt；一次性任务
 *   到点派发即终结，手动运行同样消耗唯一机会；
 * - 串行排队执行，但并发槽位沿用 A-18 的全局 3 个上限（等待超时记 skipped）。
 *
 * 无人值守审批：会话模式固定 confirm，`requestConfirm` 一律返回 skipped——
 * 低风险工具与 B-13「始终允许」项目规则正常放行，其余需审批操作本轮被拒绝并
 * 告知模型，绝不阻塞等待用户。
 */

import * as React from "react"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"

import { createLocalMessage, estimateTokens } from "@/lib/chat-service"
import { buildTurns } from "@/lib/context-usage"
import { nextId, readStored } from "@/lib/local-store"
import { notifyTurnFinished } from "@/lib/notifications"
import { runAgentFlow } from "@/lib/process-flow/agent-ipc"
import { useProcessFlow } from "@/lib/process-flow/store"
import {
  toMessageProcess,
  type ProcessEnvelope,
  type SkillRef,
} from "@/lib/process-flow/types"
import { abortControllers } from "@/lib/session-abort"
import { useWorkbench } from "@/lib/store"
import { useKnowledgeBases } from "@/lib/use-knowledge"
import type { KnowledgeBase, Project, RetrievalPlan } from "@/lib/types"
import { AUTOMATION_TICK_EVENT } from "@/lib/automation-events"
import {
  automationSessionTitle,
  classifyDue,
  hasActiveRun,
  nextScheduleRunAt,
  resolveAutomationModel,
  resolveAutomationThinking,
  RUN_WAIT_MAX_MS,
  type Automation,
  type AutomationRun,
} from "@/lib/automation"
import {
  addRun,
  ensureAutomationsLoaded,
  findAutomation,
  finishOneTimeAutomation,
  getAutomationSnapshot,
  setAutomationNextRunAt,
  updateRun,
  useAutomations,
} from "@/lib/automation-store"

/** A-18 全局并行生成上限（与 ChatView 的 MAX_PARALLEL_GENERATIONS 同口径） */
const MAX_PARALLEL_GENERATIONS = 3
/** 并发槽位占满时的重试间隔 */
const SLOT_RETRY_MS = 5_000
/** WebView timer 兜底评估间隔（Rust tick 是主通道） */
const FALLBACK_EVAL_MS = 60_000

export type RunNowOutcome =
  | "queued"
  | "duplicate"
  | "missing"
  | "not-ready"
  | "finished"

type AutomationRunnerContextValue = {
  /** 设置页「立即运行」：不受 enabled 限制；周期任务不推进 nextRunAt，
   *  一次性任务先消耗唯一机会并结束 */
  runNow: (automationId: string) => RunNowOutcome
}

const AutomationRunnerContext =
  React.createContext<AutomationRunnerContextValue | null>(null)

export function useAutomationRunner(): AutomationRunnerContextValue {
  const value = React.useContext(AutomationRunnerContext)
  if (!value) {
    throw new Error("useAutomationRunner 必须在 AutomationRunner 内使用")
  }
  return value
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 失败原因截断：运行历史是摘要，完整错误仍在会话消息里 */
function runError(message: string): string {
  return message.length > 300 ? `${message.slice(0, 300)}…` : message
}

/**
 * 检索计划与交互式会话同口径：项目绑定优先，未绑定 / 无项目时用全部知识库；
 * 没有任何知识库时，提示词显式要求检索才标记 requestedButUnavailable。
 */
function buildAutomationRetrievalPlan(
  project: Project | null,
  prompt: string,
  knowledgeBases: KnowledgeBase[]
): RetrievalPlan {
  const bound = (project?.knowledgeBaseIds ?? []).filter((id) =>
    knowledgeBases.some((base) => base.id === id)
  )
  const scope =
    bound.length > 0 ? bound : knowledgeBases.map((base) => base.id)
  if (scope.length > 0) {
    return { mode: "auto", baseIds: scope, requestedButUnavailable: false }
  }
  const wantsRetrieval =
    /(知识库|检索|查一下|查一查|查资料|资料库|白皮书|规范|查文档|文档里)/.test(
      prompt
    )
  return { mode: "none", baseIds: [], requestedButUnavailable: wantsRetrieval }
}

async function loadEnabledSkills(): Promise<SkillRef[]> {
  try {
    const stored = (await readStored("fangcun-skills")) as
      | {
          id: string
          name: string
          description?: string
          enabled: boolean
          content?: string
        }[]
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
    // 技能读取失败不影响任务执行（与交互式轮次一致：无技能态继续）
    return []
  }
}

export function AutomationRunner({ children }: { children: React.ReactNode }) {
  const workbench = useWorkbench()
  const flow = useProcessFlow()
  const [knowledgeBases] = useKnowledgeBases()
  const automations = useAutomations()

  /** 异步执行期间读取最新动作 / 项目 / 知识库（避免闭包快照） */
  const latestRef = React.useRef({ workbench, flow, knowledgeBases })
  React.useEffect(() => {
    latestRef.current = { workbench, flow, knowledgeBases }
  })

  const queueRef = React.useRef<AutomationRun[]>([])
  const queuedIdsRef = React.useRef<Set<string>>(new Set())
  /** 等待并发槽位的起始时刻（仅内存；应用退出即放弃本次运行） */
  const waitSinceRef = React.useRef<Map<string, number>>(new Map())
  const drainingRef = React.useRef(false)
  const evaluatingRef = React.useRef(false)
  const hydratedRef = React.useRef(automations.hydrated && !automations.loadFailed)
  const disposedRef = React.useRef(false)

  React.useEffect(() => {
    hydratedRef.current = automations.hydrated && !automations.loadFailed
  }, [automations.hydrated, automations.loadFailed])

  /**
   * 执行一条已认领的运行：解析模型 / 项目 → 建后台会话 → 流式跑一轮 →
   * 回写消息、过程与运行历史。任何早退都写入明确的失败原因（不建空会话）。
   */
  const executeRun = React.useCallback(
    async (run: AutomationRun, automation: Automation) => {
      const { workbench: wb, flow: pf, knowledgeBases: bases } =
        latestRef.current
      const target = resolveAutomationModel(wb.providers, automation.modelId)
      if (!target) {
        updateRun(run.id, {
          status: "failed",
          endedAt: Date.now(),
          error: automation.modelId
            ? "任务配置的模型已停用或删除，请编辑任务重新选择模型"
            : "任务未配置模型，请编辑任务选择模型",
        })
        return
      }
      const project = automation.projectId
        ? wb.projects.find((item) => item.id === automation.projectId) ?? null
        : null
      if (automation.projectId && !project) {
        updateRun(run.id, {
          status: "failed",
          endedAt: Date.now(),
          error: "任务关联的项目已删除，请编辑任务重新选择项目",
        })
        return
      }
      // 旧任务没有 thinking 字段 / 模型换过档位失效时，执行前归一化到模型
      // 合法档位；直接下发空串会让需要 reasoning_effort 的模型返回 400。
      const thinking = resolveAutomationThinking(
        target.model.reasoningLevels,
        automation.thinking,
        automation.prompt
      )

      const startedAt = Date.now()
      const firstMessage = createLocalMessage("user", automation.prompt)
      let session: ReturnType<typeof wb.createSession>
      try {
        session = wb.createSession({
          title: automationSessionTitle(automation.name, startedAt),
          projectId: project?.id ?? null,
          firstMessage,
          // 后台创建：不抢当前视图；标题固定为任务名 + 时间（B-12 不改写）
          select: false,
          titleSource: "custom",
          config: {
            modelId: target.model.id,
            thinking,
            mode: "confirm",
            plan: false,
          },
        })
      } catch (error) {
        updateRun(run.id, {
          status: "failed",
          endedAt: Date.now(),
          error: runError(
            `创建会话失败：${
              error instanceof Error ? error.message : String(error)
            }`
          ),
        })
        return
      }

      const assistant = createLocalMessage("assistant", "", {
        status: "streaming",
        modelLabel: target.model.modelId,
        modelProvider: target.provider.name,
      })
      wb.appendMessage(session.id, assistant)
      updateRun(run.id, {
        status: "running",
        sessionId: session.id,
        startedAt,
      })

      const controller = new AbortController()
      abortControllers.set(session.id, controller)
      pf.startGeneratingSession(session.id)
      pf.start(session.id)

      let liveSeq = 0
      const liveEvent = (
        type: ProcessEnvelope["type"],
        data: unknown
      ) => {
        pf.push(session.id, {
          v: 1,
          sid: session.id,
          seq: ++liveSeq,
          t: Date.now(),
          type,
          data,
        })
      }
      liveEvent("session.start", { sessionId: session.id, seqBase: 0 })

      let acc = ""
      let reasoningAcc = ""
      let failed = false
      let errorText: string | undefined
      let noteSeq = 0
      let steerSeq = 0
      const steers: string[] = []
      const roundInputTokens = estimateTokens(automation.prompt)

      try {
        const enabledSkills = await loadEnabledSkills()
        const turn = await runAgentFlow({
          sessionId: session.id,
          messageId: assistant.id,
          projectId: project?.id ?? null,
          mode: "confirm",
          planMode: false,
          retrievalPlan: buildAutomationRetrievalPlan(
            project,
            automation.prompt,
            bases
          ),
          workspaceRoots: (project?.folders ?? [])
            .map((folder) => folder.path)
            .filter((path) => path.trim().length > 0),
          contextWindow: target.model.contextWindow,
          maxOutput: target.model.maxOutput,
          usedTokens: 0,
          provider: target.provider,
          model: target.model,
          thinking,
          reasoningMapping: target.model.reasoningMapping,
          reasoningLevelMappings: target.model.reasoningLevelMappings,
          turns: buildTurns([], automation.prompt, []),
          skills: enabledSkills,
          todos: [],
          emit: liveEvent,
          signal: controller.signal,
          // 无人值守：低风险 / 已允许规则由后端直接放行；其余审批一律跳过，
          // 模型收到拒绝后继续，绝不阻塞等待用户
          requestConfirm: async () => ({ verdict: "skipped" }),
          onDelta: (chunk) => {
            if (chunk === "") {
              return
            }
            acc += chunk
            wb.updateMessage(session.id, assistant.id, { content: acc })
          },
          onReasoning: (chunk) => {
            reasoningAcc += chunk
            wb.updateMessage(session.id, assistant.id, {
              reasoning: reasoningAcc,
            })
          },
          onRetract: () => {
            // 本步既有正文又有工具调用：中间说明折进过程块，正文重新累积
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
            wb.updateMessage(session.id, assistant.id, { content: "" })
            liveEvent("session.resume", {})
          },
          onReset: () => {
            acc = ""
            reasoningAcc = ""
            wb.updateMessage(session.id, assistant.id, {
              content: "",
              reasoning: "",
            })
          },
          onSteerDrained: (items) => {
            // 用户若打开该会话并在运行中追加要求：按注入时刻记入过程时间线
            for (const item of items) {
              wb.removeQueuedInput(session.id, item.id)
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
            wb.updateMessage(session.id, assistant.id, {
              steers: [...steers],
            })
          },
        })

        if (controller.signal.aborted) {
          throw new DOMException("Aborted", "AbortError")
        }
        liveEvent("session.answer.start", {})
        if (turn.retrieval) {
          wb.updateMessage(session.id, assistant.id, {
            retrieval: turn.retrieval,
          })
        }

        if (turn.planRejected) {
          failed = true
          const content =
            "本轮计划未获批准：定时任务无人值守运行不弹审批，计划模式请求已被跳过。请调整提示词后重试。"
          errorText = content
          wb.updateMessage(session.id, assistant.id, {
            status: "done",
            content,
            modelLabel: target.model.modelId,
            modelProvider: target.provider.name,
            stats: {
              inputTokens: roundInputTokens,
              outputTokens: estimateTokens(content),
              roundInputTokens,
              approx: true,
            },
          })
        } else {
          const finalContent = turn.content || acc
          const emptyReply = !finalContent && !reasoningAcc
          if (emptyReply) {
            failed = true
            errorText =
              "模型没有返回任何内容（可能被上游限流或思考参数不兼容），请检查模型配置后重试。"
          }
          wb.updateMessage(session.id, assistant.id, {
            status: emptyReply ? "error" : "done",
            content: finalContent,
            reasoning: reasoningAcc || undefined,
            modelLabel: target.model.modelId,
            modelProvider: target.provider.name,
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
        }
      } catch (error) {
        if (controller.signal.aborted) {
          wb.updateMessage(session.id, assistant.id, {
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
          failed = true
          errorText =
            error instanceof Error ? error.message : "请求失败，请稍后重试"
          wb.updateMessage(session.id, assistant.id, {
            status: "error",
            error: errorText,
          })
        }
      } finally {
        const interrupted = controller.signal.aborted
        liveEvent("session.end", {
          reason: interrupted ? "interrupted" : "completed",
        })
        const finalState = pf.snapshot(session.id)
        if (finalState && finalState.steps.length > 0) {
          wb.updateMessage(session.id, assistant.id, {
            process: toMessageProcess(finalState, interrupted),
          })
        }
        abortControllers.delete(session.id)
        pf.stopGeneratingSession(session.id)
        updateRun(run.id, {
          status: interrupted ? "interrupted" : failed ? "failed" : "completed",
          endedAt: Date.now(),
          ...(errorText ? { error: runError(errorText) } : {}),
        })
        // 用户主动停止不是「任务结果」，不打扰；完成 / 失败都通知
        if (!interrupted) {
          notifyTurnFinished({
            taskId: session.id,
            turnId: assistant.id,
            sessionTitle:
              wb.getSession(session.id)?.title ?? session.title,
            failed,
            scheduled: true,
          })
        }
      }
    },
    []
  )

  /** 串行执行队列；并发槽位占满时每 5s 重试，超时记 skipped */
  const drainQueue = React.useCallback(async () => {
    if (drainingRef.current) {
      return
    }
    drainingRef.current = true
    try {
      while (queueRef.current.length > 0 && !disposedRef.current) {
        const queued = queueRef.current[0]
        const run = getAutomationSnapshot().runs.find(
          (item) => item.id === queued.id
        )
        // 已被停用 / 删除 / 应用重载修复：直接出队
        if (!run || run.status !== "pending") {
          queueRef.current.shift()
          queuedIdsRef.current.delete(queued.id)
          waitSinceRef.current.delete(queued.id)
          continue
        }
        const automation = findAutomation(run.automationId)
        if (!automation) {
          queueRef.current.shift()
          queuedIdsRef.current.delete(queued.id)
          waitSinceRef.current.delete(queued.id)
          continue
        }
        if (run.trigger === "schedule" && !automation.enabled) {
          updateRun(run.id, {
            status: "skipped",
            endedAt: Date.now(),
            error: "已停用，本次运行取消",
          })
          // 一次性任务已经到期并认领后才可能出现在队列里；取消本次运行即
          // 消耗掉唯一机会，补终结标记，避免停在「已停用但未结束」。
          if (automation.schedule.kind === "once") {
            finishOneTimeAutomation(automation.id)
          }
          queueRef.current.shift()
          queuedIdsRef.current.delete(queued.id)
          waitSinceRef.current.delete(queued.id)
          continue
        }

        if (
          latestRef.current.flow.getGeneratingSessionIds().length >=
          MAX_PARALLEL_GENERATIONS
        ) {
          const since = waitSinceRef.current.get(run.id)
          if (since === undefined) {
            waitSinceRef.current.set(run.id, Date.now())
          } else if (Date.now() - since >= RUN_WAIT_MAX_MS) {
            updateRun(run.id, {
              status: "skipped",
              endedAt: Date.now(),
              error: `等待并发槽位超时（全局最多 ${MAX_PARALLEL_GENERATIONS} 个并行任务），本次运行已跳过`,
            })
            if (automation.schedule.kind === "once") {
              finishOneTimeAutomation(automation.id)
            }
            queueRef.current.shift()
            queuedIdsRef.current.delete(queued.id)
            waitSinceRef.current.delete(queued.id)
            continue
          }
          await sleep(SLOT_RETRY_MS)
          continue
        }

        waitSinceRef.current.delete(run.id)
        queueRef.current.shift()
        queuedIdsRef.current.delete(run.id)
        // 一次性任务在这里“派发成功”：先终结调度，再建会话执行；即使随后
        // 模型 / 项目预检失败也不会再次触发（ZCode markDispatched 同口径）。
        if (automation.schedule.kind === "once") {
          finishOneTimeAutomation(automation.id)
        }
        await executeRun(run, automation)
      }
    } finally {
      drainingRef.current = false
    }
  }, [executeRun])

  const enqueue = React.useCallback(
    (run: AutomationRun) => {
      if (queuedIdsRef.current.has(run.id)) {
        return
      }
      queuedIdsRef.current.add(run.id)
      queueRef.current.push(run)
      void drainQueue()
    },
    [drainQueue]
  )

  /**
   * 到期评估（主通道 = Rust 20s tick；兜底 = 60s interval）。
   * 直接读模块 store 同步真值，避免闭包快照；同一时刻只有一个评估在跑。
   */
  const evaluateDue = React.useCallback(() => {
    const snapshot = getAutomationSnapshot()
    if (!snapshot.hydrated || snapshot.loadFailed || evaluatingRef.current) {
      return
    }
    evaluatingRef.current = true
    try {
      const now = Date.now()
      for (const automation of snapshot.automations) {
        if (!automation.enabled) {
          continue
        }
        const schedule = automation.schedule
        const once = schedule.kind === "once"
        if (automation.nextRunAt === null) {
          // 一次性任务已认领、等待并发槽位：不要重复补算或提前终结
          if (hasActiveRun(getAutomationSnapshot().runs, automation.id)) {
            continue
          }
          if (once) {
            if (automation.finishedAt !== undefined) {
              continue
            }
            if (schedule.at > now) {
              setAutomationNextRunAt(automation.id, schedule.at)
            } else {
              addRun({
                id: nextId("arun"),
                automationId: automation.id,
                trigger: "schedule",
                status: "skipped",
                scheduledAt: schedule.at,
                endedAt: now,
                error: "一次性任务执行时间已过（未执行）",
              })
              finishOneTimeAutomation(automation.id)
            }
            continue
          }
          const next = nextScheduleRunAt(schedule, now)
          if (next !== null) {
            setAutomationNextRunAt(automation.id, next)
          }
          continue
        }
        const decision = classifyDue(automation.nextRunAt, now)
        if (decision === "none") {
          continue
        }
        const scheduledAt = automation.nextRunAt
        // 先推进下次时间，再入队：评估失败 / 执行慢都不会在同一次触发上反复命中
        setAutomationNextRunAt(
          automation.id,
          nextScheduleRunAt(schedule, now)
        )

        if (decision === "missed") {
          addRun({
            id: nextId("arun"),
            automationId: automation.id,
            trigger: "schedule",
            status: "skipped",
            scheduledAt,
            endedAt: now,
            error: "应用未运行或休眠，已错过本次触发（不补跑）",
          })
          if (once) {
            finishOneTimeAutomation(automation.id)
          }
          continue
        }

        if (
          hasActiveRun(getAutomationSnapshot().runs, automation.id)
        ) {
          addRun({
            id: nextId("arun"),
            automationId: automation.id,
            trigger: "schedule",
            status: "skipped",
            scheduledAt,
            endedAt: now,
            error: "上一次运行尚未结束，本次触发已跳过",
          })
          if (once) {
            finishOneTimeAutomation(automation.id)
          }
          continue
        }

        const run: AutomationRun = {
          id: nextId("arun"),
          automationId: automation.id,
          trigger: "schedule",
          status: "pending",
          scheduledAt,
        }
        addRun(run)
        enqueue(run)
      }
    } finally {
      evaluatingRef.current = false
    }
  }, [enqueue])

  /** 立即运行：不受 enabled 限制。一次性任务会立即消耗并关闭（严格仅一次）。 */
  const runNow = React.useCallback(
    (automationId: string): RunNowOutcome => {
      const snapshot = getAutomationSnapshot()
      if (!snapshot.hydrated || snapshot.loadFailed) {
        return "not-ready"
      }
      const automation = findAutomation(automationId)
      if (!automation) {
        return "missing"
      }
      if (hasActiveRun(snapshot.runs, automationId)) {
        return "duplicate"
      }
      if (automation.schedule.kind === "once") {
        if (automation.finishedAt !== undefined) {
          return "finished"
        }
        // 手动运行消耗一次性机会；finish 后 drainQueue 仍允许 manual run 执行
        finishOneTimeAutomation(automationId)
      }
      const run: AutomationRun = {
        id: nextId("arun"),
        automationId,
        trigger: "manual",
        status: "pending",
        scheduledAt: Date.now(),
      }
      addRun(run)
      enqueue(run)
      return "queued"
    },
    [enqueue]
  )

  // 监听 Rust tick + 60s 兜底；StrictMode 重挂载用局部 cancelled 防泄漏
  React.useEffect(() => {
    disposedRef.current = false
    void ensureAutomationsLoaded()
    const fallback = window.setInterval(() => {
      evaluateDue()
    }, FALLBACK_EVAL_MS)
    let unlisten: UnlistenFn | null = null
    let cancelled = false
    void listen(AUTOMATION_TICK_EVENT, () => {
      void ensureAutomationsLoaded().then(() => {
        if (!cancelled) {
          evaluateDue()
        }
      })
    })
      .then((fn) => {
        if (cancelled) {
          fn()
        } else {
          unlisten = fn
        }
      })
      .catch((error: unknown) => {
        // 非 Tauri 环境（单测 / 浏览器）没有事件桥：60s 兜底仍可工作
        console.debug("[sanctum] automation tick 监听失败", error)
      })
    return () => {
      cancelled = true
      disposedRef.current = true
      window.clearInterval(fallback)
      unlisten?.()
    }
  }, [evaluateDue])

  // 装载完成后立刻评估一次（应用在触发时刻之后 ≤5 分钟内启动时仍执行）
  React.useEffect(() => {
    if (automations.hydrated && !automations.loadFailed) {
      evaluateDue()
    }
  }, [automations.hydrated, automations.loadFailed, evaluateDue])

  const value = React.useMemo(() => ({ runNow }), [runNow])

  return (
    <AutomationRunnerContext.Provider value={value}>
      {children}
    </AutomationRunnerContext.Provider>
  )
}
