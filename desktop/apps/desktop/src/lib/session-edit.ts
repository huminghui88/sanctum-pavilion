/**
 * 消息编辑重发（B-18）：仅最后一条真实用户消息可编辑。
 *
 * 对标 ZCode 当前 HEAD（`latestQueryEditOnly`）：
 * - 只允许编辑最后一条 real-user 消息，更早轮次没有编辑入口；
 * - 编辑 = 同会话截断本轮提问 / 回答 + 原生 rerun（方寸阁拆成
 *   「确认截断 → 回填 composer → 用户修改后重发」）；
 * - 工作区文件默认保留（不做 file rewind）。
 */
import { groupRounds } from "@/lib/context-usage"
import { stripContextTokens } from "@/lib/format"
import type {
  AttachmentMeta,
  ChatMessage,
  MessageContextRef,
} from "@/lib/types"

export type EditPlan = {
  target: ChatMessage
  kept: ChatMessage[]
  removed: ChatMessage[]
  /** 被移除的轮数（仅最后一轮可编辑，正常为 1） */
  removedRounds: number
  /** 目标轮序号（1 起，仅用于确认弹窗文案） */
  roundNumber: number
  /** 目标是否同时是会话首条用户消息（决定标题是否重置） */
  isFirstUser: boolean
}

/**
 * 编辑计划：从后向前定位最后一条真实 user 消息，移除它及其后的回答；
 * 时间上覆盖该轮的压缩摘要（`compaction.at >= 目标 createdAt`）一并移除，
 * 避免模型继续看到已删历史的摘要（与 B-05 回退同口径）。
 */
export function buildLastRoundEditPlan(
  messages: ChatMessage[]
): EditPlan | null {
  let targetIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === "user" && !message.compaction) {
      targetIndex = index
      break
    }
  }
  if (targetIndex < 0) {
    return null
  }

  const target = messages[targetIndex]
  const startAt = target.createdAt
  const removed: ChatMessage[] = []
  const kept: ChatMessage[] = []
  messages.forEach((message, index) => {
    const futureSummary =
      message.compaction !== undefined && message.compaction.at >= startAt
    if (index >= targetIndex || futureSummary) {
      removed.push(message)
    } else {
      kept.push(message)
    }
  })

  const rounds = groupRounds(messages)
  const roundIndex = rounds.findIndex((round) =>
    round.messages.some((message) => message.id === target.id)
  )
  const firstUserId = messages.find(
    (message) => message.role === "user" && !message.compaction
  )?.id

  return {
    target,
    kept,
    removed,
    removedRounds:
      roundIndex >= 0 ? Math.max(1, rounds.length - roundIndex) : 1,
    roundNumber: roundIndex >= 0 ? roundIndex + 1 : rounds.length,
    isFirstUser: firstUserId === target.id,
  }
}

const ATTACH_IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp)$/i
const ATTACH_TEXT_RE =
  /\.(md|markdown|txt|log|csv|tsv|json|jsonl|ya?ml|toml|ini|xml|html?|css|scss|less|js|jsx|mjs|cjs|ts|tsx|py|rs|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|ps1|sql)$/i

/**
 * 从被编辑消息的 contextRefs 重建 Composer 附件元数据：
 * size 用于重发时的上下文估算与大附件提示；kind 当前无消费方，按扩展名补全。
 */
export function attachmentMetasFromRefs(
  refs: MessageContextRef[] | undefined
): AttachmentMeta[] {
  const metas = new Map<string, AttachmentMeta>()
  for (const ref of refs ?? []) {
    if (ref.kind !== "attach" || !ref.id) {
      continue
    }
    metas.set(ref.id, {
      id: ref.id,
      name: ref.name,
      size: ref.size ?? 0,
      kind: ATTACH_IMAGE_RE.test(ref.name)
        ? "image"
        : ATTACH_TEXT_RE.test(ref.name)
          ? "text"
          : "other",
    })
  }
  return Array.from(metas.values())
}

export const EDIT_TITLE_MAX = 24

/** 首条提问被编辑后的临时标题：剥上下文 token、压空白、24 字截断 */
export function editTitleText(content: string): string {
  const cleaned = stripContextTokens(content).replace(/\s+/g, " ").trim()
  if (!cleaned) {
    return ""
  }
  return cleaned.length > EDIT_TITLE_MAX
    ? `${cleaned.slice(0, EDIT_TITLE_MAX)}…`
    : cleaned
}
