/**
 * 智能体轮次循环的 IPC 桥（前端唯一入口）。
 *
 * 事件由 Rust 循环经 Tauri Channel 逐帧推送，本层按类型分发：
 * ① confirm.request → 审批通道（HITL 卡片），落定后经 agent_confirm 回包；
 * ② answer.reasoning / answer.delta / answer.retract → 回调（思考累积 /
 *    正文流式 / 正文折回），不进 reducer；
 * ③ 其余（step.*）→ emit 交给过程流状态机。
 *
 * agent_run 在轮次结束时 resolve 为 TurnResult（最终回答 / 用量 / 真实写入
 * 清单 / 检索记录）。中断经 agent_abort：后端收敛未闭合步骤后 resolve。
 */
import { Channel } from "@tauri-apps/api/core"
import { invoke } from "../tauri"
import type {
  AgentFlowInput,
  ConfirmRequest,
  ProcessEnvelope,
  SteerDrainedItem,
  TurnResult,
} from "./types"

export async function runAgentFlow(input: AgentFlowInput): Promise<TurnResult> {
  // 进入前已被中断：对齐旧实现（立即返回空结果，调用方随后按 abort 收场）
  if (input.signal.aborted) {
    return {
      ran: false,
      interrupted: false,
      todos: [],
      durationMs: 0,
      content: "",
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        approx: true,
        latencyMs: 0,
      },
      written: [],
      toolsUnsupported: false,
    }
  }

  return new Promise<TurnResult>((resolve, reject) => {
    const channel = new Channel<ProcessEnvelope>()
    channel.onmessage = (envelope) => {
      if (envelope.type === "confirm.request") {
        const req = envelope.data as ConfirmRequest
        // 仍转发给 reducer（未知类型仅推进 lastSeq，无副作用）
        input.emit(envelope.type, envelope.data)
        // 审批落定（用户操作 / 本轮不再询问 / 中断兜底）后回包给后端循环；
        // question 类请求附带答案（{ 题目: [选项...] }）
        input
          .requestConfirm(req)
          .then((resolution) => {
            void invoke("agent_confirm", {
              sessionId: input.sessionId,
              verdict: resolution.verdict,
              answers: resolution.answers ?? null,
              // 子代理透传上来的审批（B-07）：回包需指明目标子代理的当前循环
              target: req.origin?.agentId ?? null,
            }).catch(() => {
              // 循环可能已自然结束或被中断清理；回包尽力而为
            })
          })
          .catch(() => {
            // 审批通道异常不阻塞循环（后端按跳过收敛）
          })
        return
      }
      if (envelope.type === "answer.reasoning") {
        const data = envelope.data as { text?: string }
        if (data.text) {
          input.onReasoning(data.text)
        }
        return
      }
      if (envelope.type === "answer.delta") {
        const data = envelope.data as { text?: string }
        if (data.text) {
          input.onDelta(data.text)
        }
        return
      }
      if (envelope.type === "answer.retract") {
        input.onRetract()
        return
      }
      if (envelope.type === "answer.reset") {
        // B-01：模型步自动重试——丢弃上一次尝试已流出的部分正文 / 思考
        input.onReset()
        return
      }
      if (envelope.type === "steer.drained") {
        // B-04：运行中追加已注入当前轮——出队 + 在工作过程时间线按注入时刻展示
        const data = envelope.data as { items?: SteerDrainedItem[] }
        if (data.items && data.items.length > 0) {
          input.onSteerDrained(data.items)
        }
        return
      }
      input.emit(envelope.type, envelope.data)
    }

    const onAbort = () => {
      void invoke("agent_abort", { sessionId: input.sessionId }).catch(() => {
        // 轮次可能已自然结束；忽略
      })
    }
    input.signal.addEventListener("abort", onAbort, { once: true })
    const cleanup = () => input.signal.removeEventListener("abort", onAbort)

    invoke<TurnResult>("agent_run", {
      input: {
        sessionId: input.sessionId,
        messageId: input.messageId ?? null,
        projectId: input.projectId ?? null,
        mode: input.mode,
        planMode: input.planMode,
        retrievalPlan: input.retrievalPlan,
        workspaceRoots: input.workspaceRoots,
        contextWindow: input.contextWindow,
        maxOutput: input.maxOutput,
        usedTokens: input.usedTokens,
        provider: input.provider ?? null,
        model: input.model ?? null,
        thinking: input.thinking,
        reasoningMapping: input.reasoningMapping ?? "",
        reasoningLevelMappings: input.reasoningLevelMappings ?? null,
        turns: input.turns,
        skills: input.skills,
        todos: input.todos ?? [],
        autoContinue: input.autoContinue ?? false,
      },
      onEvent: channel,
    })
      .then((result) => {
        cleanup()
        resolve(result)
      })
      .catch((error: unknown) => {
        cleanup()
        reject(error instanceof Error ? error : new Error(String(error)))
      })
  })
}
