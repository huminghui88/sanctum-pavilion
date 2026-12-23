import { createLocalMessage, estimateTokens } from "./chat-service"
import { computeContextUsage, groupRounds, messageTokens, type MessageRound } from "./context-usage"
import { agentAuxRequest } from "./tauri"
import type { ChatMessage } from "./types"

/**
 * 上下文压缩（compaction）：把较早的对话替换为一条摘要消息，摘要以 system 轮参与请求。
 * 摘要默认由模型生成（A-04：经 agent_aux_request 辅助通道，与主任务区分来源记账），
 * 失败（网络抖动 / 端点报错 / 输入超窗）时回退确定性抽取式摘要——压缩永不失败阻断；
 * 摘要消息以 compaction.source 标注来源，CompactionCard 据此展示「模型摘要 / 回退摘要」。
 */

/** 压缩后的目标占用（窗口比例）：保留轮 + 摘要必须收敛到该预算内 */
const COMPACT_TARGET_RATIO = 0.5
/** 保留轮数下限：最新一轮 = 当前任务上下文，永不丢弃 */
const KEEP_RECENT_MIN_ROUNDS = 1
/** 保留轮数上限：预算内能多保留原文就多保留 */
const KEEP_RECENT_MAX_ROUNDS = 3
/** 回退摘要（确定性抽取）的正文长度上限（字符） */
const SUMMARY_MAX_CHARS = 1800
/** 回退摘要中最多列举的轮次（超出时取首尾） */
const SUMMARY_MAX_ROUNDS = 8
/** 回退摘要中保留的上下文引用条数上限 */
const SUMMARY_MAX_REFS = 8
/** 摘要请求输出上限的硬顶（tokens，与后端 SUMMARY_MAX_OUTPUT_TOKENS 对齐） */
const SUMMARY_MAX_OUTPUT_TOKENS = 8192
/** 摘要请求输出上限的窗口占比（小窗口按比例收紧，对标 ZCode reserve = 摘要上限） */
const SUMMARY_OUTPUT_WINDOW_RATIO = 0.1
/** 模型摘要输入的 tokens 上限（占窗口比例；超限从最早轮开始丢弃重试） */
const SUMMARY_INPUT_TOKEN_RATIO = 0.6
/** 输入超限时的丢弃重试上限 */
const SUMMARY_INPUT_DROP_RETRY = 2
/** 摘要输入单条消息的渲染截断（字符） */
const SUMMARY_RENDER_CLIP_CHARS = 2000
/** 模型摘要正文的最小可信长度（字符）：过短视为无效输出，回退确定性摘要 */
const SUMMARY_MIN_CHARS = 60

/** 摘要请求输出上限（tokens）：min(8192, max(1024, 窗口 10%)) */
export function summaryMaxOutputTokens(contextWindow: number): number {
  return Math.min(
    SUMMARY_MAX_OUTPUT_TOKENS,
    Math.max(1_024, Math.floor(contextWindow * SUMMARY_OUTPUT_WINDOW_RATIO))
  )
}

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

/** 从被压缩轮次中收集涉及的上下文引用（去重，保序） */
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

/** 回退摘要（确定性抽取）：保留原始目标、逐轮要点与涉及的上下文引用 */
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
      .find(
        (message) =>
          message.role === "assistant" && message.content && !message.subagent
      )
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

/** 单轮消息的 tokens 估算（保留轮预算选择用） */
function roundTokens(round: MessageRound): number {
  return round.messages.reduce((sum, message) => sum + messageTokens(message), 0)
}

/**
 * 按预算挑选保留轮（对标 ZCode compact-selection：保留轮不是固定条数，须能装进剩余预算）：
 * 从最新轮往回累加，超过窗口 50% 预算即停；至少保留 1 轮（当前任务上下文永不丢弃，
 * 即使单轮本身已超预算——此时压缩把其余历史全部收进摘要，由压缩后校验提示用户）。
 */
function pickRetainedRounds(rounds: MessageRound[], contextWindow: number): number {
  if (rounds.length === 0) {
    return 0
  }
  const budget = contextWindow * COMPACT_TARGET_RATIO
  const cap = Math.min(rounds.length, KEEP_RECENT_MAX_ROUNDS)
  let count = Math.min(KEEP_RECENT_MIN_ROUNDS, rounds.length)
  let sum = roundTokens(rounds[rounds.length - 1])
  while (count < cap) {
    const nextTokens = roundTokens(rounds[rounds.length - count - 1])
    if (sum + nextTokens > budget) {
      break
    }
    sum += nextTokens
    count += 1
  }
  return count
}

/**
 * 压缩范围选择（纯同步）：分离已有摘要（滚动继承）→ 分轮 → 按预算保留最近轮次、
 * 其余轮次进摘要。可压缩轮次不足（只剩保留下限）时返回 null。
 */
export function selectCompactionScope(
  messages: ChatMessage[],
  options: { contextWindow: number; trigger: CompactionTrigger }
): {
  compactedRounds: MessageRound[]
  retained: ChatMessage[]
  removedIds: string[]
  previousSummary?: string
  tokensBefore: number
} | null {
  const summaries = messages.filter((message) => message.compaction)
  const regular = messages.filter((message) => !message.compaction)
  const rounds = groupRounds(regular)
  const retainedCount = pickRetainedRounds(rounds, options.contextWindow)
  if (rounds.length <= retainedCount) {
    return null
  }

  const compactedRounds = rounds.slice(0, rounds.length - retainedCount)
  const retained = rounds.slice(-retainedCount).flatMap((round) => round.messages)
  const removedIds = [
    ...compactedRounds.flatMap((round) => round.messages.map((message) => message.id)),
    ...summaries.map((message) => message.id),
  ]

  return {
    compactedRounds,
    retained,
    removedIds,
    previousSummary: summaries[summaries.length - 1]?.content,
    tokensBefore: computeContextUsage(messages, options.contextWindow)?.used ?? 0,
  }
}

/** 渲染模型摘要输入：此前摘要（滚动继承）+ 逐轮对话（含 refs 清单），单条截断 */
function renderCompactionInput(rounds: MessageRound[], previousSummary?: string): string {
  const sections: string[] = []
  if (previousSummary) {
    sections.push(`【此前摘要（滚动继承）】\n${clip(previousSummary, 1200)}`)
  }
  const lines: string[] = []
  for (const round of rounds) {
    for (const message of round.messages) {
      // 子代理运行消息（B-07）不进摘要：结论已在父 assistant 的回复里
      if (message.subagent) {
        continue
      }
      if (message.role === "user") {
        lines.push(`用户：${clip(message.content, SUMMARY_RENDER_CLIP_CHARS)}`)
        const refs = message.contextRefs ?? []
        if (refs.length > 0) {
          lines.push(`（本轮上下文：${refs.map((ref) => ref.name).join("、")}）`)
        }
      } else if (message.content) {
        lines.push(`助手：${clip(message.content, SUMMARY_RENDER_CLIP_CHARS)}`)
      }
    }
  }
  sections.push(`【对话历史】\n${lines.join("\n\n")}`)
  return sections.join("\n\n")
}

/** 摘要生成结果：正文 + 来源 + 模型请求用量（回退时无用量） */
type SummaryResult = {
  text: string
  source: "model" | "fallback"
  usage?: { inputTokens: number; outputTokens: number; approx: boolean }
}

/** 输入超限降级：从最早轮开始整轮丢弃，直到输入 tokens 降到窗口 60% 内（有限次） */
function trimRoundsForInput(
  rounds: MessageRound[],
  previousSummary: string | undefined,
  contextWindow: number
): MessageRound[] {
  let current = rounds
  for (let attempt = 0; attempt < SUMMARY_INPUT_DROP_RETRY; attempt += 1) {
    const input = renderCompactionInput(current, previousSummary)
    if (estimateTokens(input) <= contextWindow * SUMMARY_INPUT_TOKEN_RATIO) {
      return current
    }
    if (current.length <= 1) {
      break
    }
    // 从最早开始丢：意图最早、信息密度最低，且已被更完整的「对话要点」滚动覆盖过
    current = current.slice(1)
  }
  return current
}

/** 生成摘要正文：模型生成优先（辅助通道），失败 / 无效输出回退确定性抽取 */
async function generateSummaryText(
  scope: {
    compactedRounds: MessageRound[]
    previousSummary?: string
  },
  options: { contextWindow: number; provider: unknown; model: unknown }
): Promise<SummaryResult> {
  try {
    const rounds = trimRoundsForInput(
      scope.compactedRounds,
      scope.previousSummary,
      options.contextWindow
    )
    const input = renderCompactionInput(rounds, scope.previousSummary)
    if (!input.trim()) {
      throw new Error("压缩输入为空")
    }
    const result = await agentAuxRequest({
      provider: options.provider,
      model: options.model,
      operation: "compact",
      text: input,
      maxOutputTokens: summaryMaxOutputTokens(options.contextWindow),
    })
    const text = result.text.trim()
    if (text.length < SUMMARY_MIN_CHARS) {
      // 过短的摘要承接不了被压缩的历史（模型敷衍 / 截断），按失败处理
      throw new Error(`摘要过短（${text.length} 字符）`)
    }
    return {
      text,
      source: "model",
      usage: {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        approx: result.usage.approx,
      },
    }
  } catch {
    // 模型摘要失败（网络 / 端点 / 输入超窗 / 输出无效）：回退确定性摘要，压缩永不阻断
    return { text: buildSummaryText(scope.compactedRounds, scope.previousSummary), source: "fallback" }
  }
}

/**
 * 规划一次压缩（A-04：摘要改模型生成）：
 * - 范围选择（{@link selectCompactionScope}）纯同步；摘要正文经辅助通道由模型生成，
 *   失败回退确定性抽取（compaction.source 标注来源）；
 * - 已有摘要一并并入（滚动继承），保证上下文中只有一条摘要；
 * - 可压缩轮次不足时返回 null（无可压缩内容，调用方提示）。
 */
export async function planCompaction(
  messages: ChatMessage[],
  options: {
    contextWindow: number
    trigger: CompactionTrigger
    provider: unknown
    model: unknown
  }
): Promise<CompactionPlan | null> {
  const scope = selectCompactionScope(messages, options)
  if (!scope) {
    return null
  }

  const summaryResult = await generateSummaryText(scope, options)
  const tokensAfter =
    estimateTokens(summaryResult.text) +
    scope.retained.reduce((sum, message) => sum + messageTokens(message), 0)

  const summary = createLocalMessage("assistant", summaryResult.text, {
    compaction: {
      rounds: scope.compactedRounds.length,
      messages: scope.removedIds.length,
      tokensBefore: scope.tokensBefore,
      tokensAfter,
      at: Date.now(),
      trigger: options.trigger,
      source: summaryResult.source,
      ...(summaryResult.usage ? { usage: summaryResult.usage } : {}),
    },
  })

  return {
    messages: [summary, ...scope.retained],
    summary,
    removedIds: scope.removedIds,
    rounds: scope.compactedRounds.length,
    tokensBefore: scope.tokensBefore,
    tokensAfter,
  }
}
