import { createLocalMessage, estimateTokens } from "./chat-service"
import { computeContextUsage, groupRounds, messageTokens, type MessageRound } from "./context-usage"
import type { ChatMessage } from "./types"

/**
 * 上下文压缩（compaction）：把较早的对话替换为一条摘要消息，摘要以 system 轮参与请求。
 * 当前为确定性抽取式摘要（不额外调用模型）：保留原始目标、逐轮要点与涉及的上下文引用；
 * 升级为「调用模型生成摘要」见 docs/develop/todo.md A-04，接口与消息结构不变。
 */

/** 压缩时保留的最近轮数：当前任务的细节不进入摘要 */
const KEEP_RECENT_ROUNDS = 2
/** 摘要正文长度上限（字符） */
const SUMMARY_MAX_CHARS = 1800
/** 摘要中最多列举的轮次（超出时取首尾） */
const SUMMARY_MAX_ROUNDS = 8
/** 摘要中保留的上下文引用条数上限 */
const SUMMARY_MAX_REFS = 8

export type CompactionTrigger = "manual" | "auto"

export type CompactionPlan = {
  /** 压缩后的完整消息列表（摘要置顶 + 保留的最近轮次） */
  messages: ChatMessage[]
  /** 新生成的摘要消息 */
  summary: ChatMessage
  /** 被移出上下文的消息 id */
  removedIds: string[]
  /** 被压缩的轮数 */
  rounds: number
  tokensBefore: number
  tokensAfter: number
}

/** 单行化并裁剪：去掉代码块（体积大且无摘要价值）与多余空白 */
function clip(text: string, max: number): string {
  const clean = text
    .replace(/```[\s\S]*?```/g, "〔代码块〕")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "〔图片〕")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/** 从被压缩的轮次中收集涉及的上下文引用（去重，保序） */
function collectRefs(rounds: MessageRound[]): string[] {
  const names: string[] = []
  for (const round of rounds) {
    for (const message of round.messages) {
      for (const ref of message.contextRefs ?? []) {
        if (!names.includes(ref.name)) {
          names.push(ref.name)
        }
      }
    }
  }
  return names.slice(0, SUMMARY_MAX_REFS)
}

/** 生成抽取式摘要正文 */
function buildSummaryText(rounds: MessageRound[], previousSummary?: string): string {
  const lines: string[] = [
    "【会话历史摘要】较早的对话已压缩为摘要，原文已移出上下文；如需细节请让用户重新提供。",
  ]
  if (previousSummary) {
    lines.push(`此前摘要（滚动继承）：${clip(previousSummary, 400)}`)
  }

  const firstUser = rounds[0]?.messages.find((message) => message.role === "user")
  if (firstUser) {
    lines.push(`原始目标：${clip(firstUser.content, 160)}`)
  }

  // 轮次过多时取首尾，保证「最初意图」与「最近进展」都在摘要里
  const picked =
    rounds.length <= SUMMARY_MAX_ROUNDS
      ? rounds
      : [
          ...rounds.slice(0, 2),
          ...rounds.slice(-(SUMMARY_MAX_ROUNDS - 2)),
        ]

  lines.push("对话要点：")
  for (const round of picked) {
    const index = rounds.indexOf(round) + 1
    const user = round.messages.find((message) => message.role === "user")
    const assistant = [...round.messages]
      .reverse()
      .find((message) => message.role === "assistant" && message.content)
    if (user) {
      lines.push(`${index}. 用户：${clip(user.content, 80)}`)
    }
    if (assistant) {
      lines.push(`   助手：${clip(assistant.content, 100)}`)
    }
  }

  const refs = collectRefs(rounds)
  if (refs.length > 0) {
    lines.push(`涉及上下文：${refs.join("、")}`)
  }

  const text = lines.join("\n")
  return text.length > SUMMARY_MAX_CHARS ? `${text.slice(0, SUMMARY_MAX_CHARS)}…` : text
}

/**
 * 规划一次压缩：
 * - 保留最近 {@link KEEP_RECENT_ROUNDS} 轮，其余轮次并入摘要；
 * - 已有摘要一并并入（滚动继承），保证上下文中只有一条摘要；
 * - 可压缩轮次不足时返回 null（避免把仅有的上下文压成摘要而丢失细节）。
 */
export function planCompaction(
  messages: ChatMessage[],
  options: { contextWindow: number; trigger: CompactionTrigger }
): CompactionPlan | null {
  const summaries = messages.filter((message) => message.compaction)
  const regular = messages.filter((message) => !message.compaction)
  const rounds = groupRounds(regular)
  if (rounds.length <= KEEP_RECENT_ROUNDS) {
    return null
  }

  const compactedRounds = rounds.slice(0, rounds.length - KEEP_RECENT_ROUNDS)
  const retained = rounds.slice(-KEEP_RECENT_ROUNDS).flatMap((round) => round.messages)
  const removedIds = [
    ...compactedRounds.flatMap((round) => round.messages.map((message) => message.id)),
    ...summaries.map((message) => message.id),
  ]

  const summaryText = buildSummaryText(
    compactedRounds,
    summaries[summaries.length - 1]?.content
  )
  const tokensBefore = computeContextUsage(messages, options.contextWindow)?.used ?? 0
  const tokensAfter =
    estimateTokens(summaryText) +
    retained.reduce((sum, message) => sum + messageTokens(message), 0)

  const summary = createLocalMessage("assistant", summaryText, {
    compaction: {
      rounds: compactedRounds.length,
      messages: removedIds.length,
      tokensBefore,
      tokensAfter,
      at: Date.now(),
      trigger: options.trigger,
    },
  })

  return {
    messages: [summary, ...retained],
    summary,
    removedIds,
    rounds: compactedRounds.length,
    tokensBefore,
    tokensAfter,
  }
}
