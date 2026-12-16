import { estimateTokens, turnText, type ChatTurn } from "./chat-service"
import type { ChatMessage, ContextUsageInfo, MessageContextRef } from "./types"

/**
 * 会话上下文口径：统一由「将要发给模型的消息」计算，避免界面统计与实际请求脱节。
 * - 真实值优先：取最近一条「接口返回过 usage」的完成回复，其 input 即该轮请求的完整上下文；
 * - 估算兜底：接口未返回 usage 时按字符估算（含 user 消息追加的「本轮上下文」说明行）；
 * - 摘要消息（压缩产物）以 system 轮参与请求，也计入上下文。
 */

/** 自动压缩阈值：已用 tokens 达到模型上下文窗口的 85% 即触发压缩 */
export const COMPACT_THRESHOLD = 0.85

/** 消息按轮分组：user 开启新一轮，后续 assistant 归属该轮（开头孤立 assistant 自成一轮） */
export type MessageRound = {
  key: string
  messages: ChatMessage[]
  /** 分组标题：该轮首条 user 消息（剥离内联上下文 token 后取原文），供分组头一行展示 */
  title: string
}

/** 剥离内联上下文 token（[name](href) 与 /command）得到干净的展示文本 */
function stripRoundTokens(text: string): string {
  return text
    .replace(/\[[^\]\n]*\]\([^)\n]*\)/g, " ")
    .replace(/(^|\s)\/[a-z][a-z0-9-]*(?=$|[\s])/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
}

export function groupRounds(messages: ChatMessage[]): MessageRound[] {
  const rounds: MessageRound[] = []
  for (const message of messages) {
    // 压缩摘要不是一轮对话，单独在消息流顶部渲染
    if (message.compaction) {
      continue
    }
    const last = rounds[rounds.length - 1]
    if (message.role === "user" || !last) {
      const title =
        message.role === "user"
          ? stripRoundTokens(message.content)
          : "对话"
      rounds.push({
        key: message.id,
        messages: [message],
        title: title || "附件消息",
      })
    } else {
      last.messages.push(message)
    }
  }
  return rounds
}

/** 单条消息计入上下文的 tokens（user 消息包含「本轮上下文」说明行） */
export function messageTokens(message: ChatMessage): number {
  if (message.role === "user" && message.contextRefs && message.contextRefs.length > 0) {
    return estimateTokens(
      turnText({ role: "user", content: message.content, refs: message.contextRefs })
    )
  }
  return estimateTokens(message.content)
}

/**
 * 从既有消息构建请求上下文：
 * - error / 空 assistant 不计入；
 * - user 消息的上下文引用随轮携带（请求时拼为说明行）；
 * - 压缩摘要作为 system 轮注入，模型据此延续此前的结论。
 */
export function buildTurns(
  history: ChatMessage[],
  newUser?: string,
  newRefs?: MessageContextRef[]
): ChatTurn[] {
  const turns: ChatTurn[] = []
  for (const message of history) {
    if (message.compaction) {
      turns.push({ role: "system", content: message.content })
      continue
    }
    if (message.role === "user") {
      turns.push({
        role: "user",
        content: message.content,
        ...(message.contextRefs && message.contextRefs.length > 0
          ? { refs: message.contextRefs }
          : {}),
      })
      continue
    }
    if (message.status === "done" && message.content) {
      turns.push({ role: "assistant", content: message.content })
    }
  }
  if (newUser) {
    turns.push({
      role: "user",
      content: newUser,
      ...(newRefs && newRefs.length > 0 ? { refs: newRefs } : {}),
    })
  }
  return turns
}

/** 计入上下文的 assistant 消息：已完成且有正文（进行中 / 失败的不占上下文） */
function countsTowardContext(message: ChatMessage): boolean {
  if (message.role === "user") {
    return true
  }
  return message.status === "done" && Boolean(message.content)
}

/**
 * 计算当前会话的上下文用量。
 * 锚点法：`used = 锚点请求 input + 锚点输出 + 锚点之后新增的消息`，
 * 这与下一次请求实际发送的 tokens 一致（原先只取 input，漏掉了最近一轮回复，
 * 导致百分比长期偏低、压缩阈值永远触发不了）。
 */
export function computeContextUsage(
  messages: ChatMessage[],
  contextWindow?: number | null
): ContextUsageInfo | null {
  if (!contextWindow || contextWindow <= 0) {
    return null
  }
  const estimated = messages.reduce(
    (sum, message) => (countsTowardContext(message) ? sum + messageTokens(message) : sum),
    0
  )

  let anchorIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (
      message.role === "assistant" &&
      message.status === "done" &&
      message.stats &&
      !message.stats.approx &&
      message.stats.inputTokens > 0
    ) {
      anchorIndex = index
      break
    }
  }

  // 压缩会重置上下文：早于最近一次压缩的 usage 不再代表当前上下文
  // （压缩后仍取旧锚点，会一直显示压缩前的高占用，压缩看起来「没生效」）
  if (anchorIndex !== -1) {
    const lastCompactedAt = messages.reduce(
      (max, message) => (message.compaction ? Math.max(max, message.compaction.at) : max),
      0
    )
    if (lastCompactedAt > messages[anchorIndex].createdAt) {
      anchorIndex = -1
    }
  }

  if (anchorIndex === -1) {
    return { used: estimated, approx: true, total: contextWindow, messageTokens: estimated }
  }

  const anchor = messages[anchorIndex]
  const stats = anchor.stats!
  const trailing = messages
    .slice(anchorIndex + 1)
    .reduce(
      (sum, message) => (countsTowardContext(message) ? sum + messageTokens(message) : sum),
      0
    )
  return {
    used: stats.inputTokens + (stats.outputTokens ?? 0) + trailing,
    // 锚点之后若还有新增消息，这部分为估算
    approx: trailing > 0,
    total: contextWindow,
    messageTokens: estimated,
  }
}

/** 上下文占用比例（0-1，超窗口时按 1 处理） */
export function contextRatio(info: ContextUsageInfo | null): number {
  if (!info || info.total <= 0) {
    return 0
  }
  return Math.min(1, Math.max(0, info.used / info.total))
}
