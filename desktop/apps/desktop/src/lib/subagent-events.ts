/**
 * 子代理全局事件（B-07）。
 *
 * 子代理总在后台运行（ZCode ALWAYS_BACKGROUND_AGENT_HANDLER），父轮往往几秒内
 * 就结束，所以子代理事件不走父轮的 Tauri Channel，而由 Rust `SubagentHub` 经
 * 全局事件 `subagent-event`（lib.rs `SUBAGENT_EVENT`）广播；前端 SubagentRunner
 * 按 sessionId 路由回父会话。三种 kind：
 * - started：首启（resumed=false）/ 续接或后台任务唤醒（resumed=true）；
 *   `seqBase` 初始化该轮过程流的去重游标，`round` 为轮号（首启为 1）
 * - envelope：子代理过程流信封（step.* / answer.* / confirm.request …，与父轮
 *   同协议；`agentId` 即信封 sid）
 * - settled：一轮结束——completed / failed / cancelled 为终态，parked 是中间态
 *   （自己的后台任务仍在跑，任务结束后会再来一次 started(resumed)）
 *
 * 名称与载荷字段与 Rust `subagent.rs` 的 emit_started / emit_envelope / emit_settled 对齐。
 */
import type { ProcessEnvelope } from "@/lib/process-flow/types"
import { isSubagentColor } from "@/lib/subagent-agents"
import type { SubagentColor, SubagentRunStatus } from "@/lib/types"

export const SUBAGENT_EVENT = "subagent-event"

/** 子代理标识（三种事件共用；prompt 仅 started 携带——委派提示词截断） */
export type SubagentAgentRef = {
  agentId: string
  agentType: string
  description: string
  /** 身份色（8 色枚举；内置 blue / cyan，自定义来自设置；旧后端缺省） */
  color?: SubagentColor
  /** 运行模型展示名（modelId；跟随会话时即会话模型） */
  modelLabel?: string | null
  prompt?: string | null
}

export type SubagentStartedEvent = {
  sessionId: string
  kind: "started"
  resumed: boolean
  round: number
  seqBase: number
  /** 发起委派的父 assistant 消息 id（首启时定位父轮；缺失按会话末尾挂载） */
  parentMessageId: string | null
  agent: SubagentAgentRef
}

export type SubagentSettledEvent = {
  sessionId: string
  kind: "settled"
  agent: SubagentAgentRef
  status: SubagentRunStatus
  round: number
  report: string | null
  error: string | null
  durationMs: number
  toolUses: number
  totalTokens: number | null
}

export type SubagentEnvelopeEvent = {
  sessionId: string
  agentId: string
  kind: "envelope"
  envelope: ProcessEnvelope
}

export type SubagentEvent =
  | SubagentStartedEvent
  | SubagentSettledEvent
  | SubagentEnvelopeEvent

const RUN_STATUSES: readonly SubagentRunStatus[] = [
  "running",
  "parked",
  "completed",
  "failed",
  "cancelled",
]

function asString(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/**
 * 解析 Tauri 全局事件载荷（`listen` 回调的 `event.payload` 已是对象）。
 * 形状不符返回 null：监听器对未知事件静默忽略，也便于单测覆盖边界。
 */
export function parseSubagentEvent(payload: unknown): SubagentEvent | null {
  if (!payload || typeof payload !== "object") {
    return null
  }
  const raw = payload as Record<string, unknown>
  const sessionId = asString(raw.sessionId)
  const agentRaw = raw.agent
  const agentRecord =
    agentRaw && typeof agentRaw === "object"
      ? (agentRaw as Record<string, unknown>)
      : null
  const agent = agentRecord
    ? {
        agentId: asString(agentRecord.agentId),
        agentType: asString(agentRecord.agentType),
        description: asString(agentRecord.description),
        color: isSubagentColor(agentRecord.color) ? agentRecord.color : undefined,
        modelLabel:
          typeof agentRecord.modelLabel === "string" && agentRecord.modelLabel
            ? agentRecord.modelLabel
            : null,
        prompt: typeof agentRecord.prompt === "string" ? agentRecord.prompt : null,
      }
    : null
  switch (raw.kind) {
    case "started": {
      if (!sessionId || !agent?.agentId) {
        return null
      }
      return {
        sessionId,
        kind: "started",
        resumed: raw.resumed === true,
        round: Math.max(1, Math.round(asNumber(raw.round))),
        seqBase: asNumber(raw.seqBase),
        parentMessageId: asString(raw.parentMessageId) || null,
        agent,
      }
    }
    case "settled": {
      if (!sessionId || !agent?.agentId) {
        return null
      }
      const status = asString(raw.status) as SubagentRunStatus
      return {
        sessionId,
        kind: "settled",
        agent,
        status: RUN_STATUSES.includes(status) ? status : "failed",
        round: Math.max(1, Math.round(asNumber(raw.round))),
        report: typeof raw.report === "string" ? raw.report : null,
        error: typeof raw.error === "string" ? raw.error : null,
        durationMs: Math.max(0, asNumber(raw.durationMs)),
        toolUses: Math.max(0, Math.round(asNumber(raw.toolUses))),
        totalTokens:
          typeof raw.totalTokens === "number" && Number.isFinite(raw.totalTokens)
            ? raw.totalTokens
            : null,
      }
    }
    case "envelope": {
      const agentId = asString(raw.agentId) || asString(raw.envelope && (raw.envelope as ProcessEnvelope).sid)
      const envelope = raw.envelope as ProcessEnvelope | undefined
      if (!sessionId || !agentId || !envelope || typeof envelope !== "object") {
        return null
      }
      return { sessionId, agentId, kind: "envelope", envelope }
    }
    default:
      return null
  }
}
