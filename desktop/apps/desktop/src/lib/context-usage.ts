import { isInlineTextAttachment } from "./attach-limits"
import { estimateTokens, turnText, type ChatTurn } from "./chat-service"
import {
  applyTrailingToBreakdown,
  normalizeBreakdown,
} from "./context-breakdown"
import type { MessageProcess } from "./process-flow/types"
import type { ChatMessage, ContextUsageInfo, MessageContextRef } from "./types"

/**
 * 该轮智能体的真实操作摘要（跨轮记忆）：写入的文件逐个列出，命令聚合计数。
 * 与后端 TurnResult.written 同源（过程块 file_write 步骤的 payload）。
 */
function summarizeOps(process?: MessageProcess): string[] | undefined {
  if (!process) {
    return undefined
  }
  const ops: string[] = []
  for (const step of process.steps) {
    if (step.kind === "file_write" && step.payload.path && !step.payload.simulated) {
      const verb = step.payload.created ? "新建" : step.payload.action === "edit" ? "修改" : "重写"
      ops.push(
        `写入 ${step.payload.path}（${verb}${step.payload.lineDelta ? `，${step.payload.lineDelta}` : ""}）`
      )
    }
  }
  const commands = process.steps.filter((step) => step.kind === "command").length
  if (commands > 0) {
    ops.push(`执行命令 ${commands} 次`)
  }
  return ops.length > 0 ? ops : undefined
}

/**
 * 会话上下文口径：统一由「将要发给模型的消息」计算，避免界面统计与实际请求脱节。
 * - 真实值优先：取最近一条「接口返回过 usage」的完成回复，其 input 即该轮请求的完整上下文；
 * - 估算兜底：接口未返回 usage 时按字符估算（含 user 消息追加的「本轮上下文」说明行）；
 * - 摘要消息（压缩产物）以 system 轮参与请求，也计入上下文。
 */

/** 无窗口信息时的缺省阈值（与历史行为一致） */
export const DEFAULT_COMPACT_THRESHOLD = 0.85

/**
 * 自动压缩阈值（对标 ZCode `compact/policy.ts` 扣减式，按小窗口缩放）：
 * - 窗口是输入 + 输出共享的：阈值必须扣掉模型输出预留（maxOutput，调用方传
 *   effectiveMaxOutput（未配置 64K）；预留最多占窗口 25%——16K 这类小窗口不会被
 *   21K 最小预留吃光）；
 * - buffer（缺省窗口 6.5%，钳制 1K~13K）覆盖系统提示 / 工具面 / 估算误差；
 * - 下限钳到 50%（极小窗口防阈值塌到 0 后每次请求前都压缩）。
 * 返回值即「已用 tokens / 窗口」的触发比例（UI 阈值刻度与所有判定共用）。
 */
export function compactThresholdRatio(
  contextWindow?: number | null,
  maxOutput?: number | null
): number {
  if (!contextWindow || contextWindow <= 0) {
    return DEFAULT_COMPACT_THRESHOLD
  }
  const window = contextWindow
  const windowReserve = Math.max(
    Math.min(Math.floor(window * 0.25), 21_000),
    Math.floor(window * 0.08)
  )
  const reserve = Math.min(
    maxOutput && maxOutput > 0 ? maxOutput : 32_000,
    windowReserve,
    window
  )
  const buffer = Math.min(13_000, Math.max(1_024, Math.floor(window * 0.065)))
  const threshold = Math.max(0, window - reserve - buffer)
  return Math.max(0.5, Math.min(1, threshold / window))
}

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
  // 子代理运行消息（B-07）不参与建轮：先收集，第二遍按 parentMessageId 挂到
  // 发起委派的那条父消息所在轮（跨轮运行也回到原位），找不到父消息时退回末尾轮
  const subagents: ChatMessage[] = []
  for (const message of messages) {
    // 压缩摘要不是一轮对话，按压缩时刻在轮次序列中定位渲染（不参与导航/删除）
    if (message.compaction) {
      continue
    }
    if (message.subagent) {
      subagents.push(message)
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
  // 第二遍：子代理运行消息挂回发起委派的那条父消息之后（并行子代理按开始时间
  // 排序）；父消息已删除 / 缺失（旧数据）时追加到末尾轮
  for (const subagent of subagents) {
    const parentId = subagent.subagent?.parentMessageId
    const owner = parentId
      ? rounds.find((round) => round.messages.some((message) => message.id === parentId))
      : undefined
    if (!owner) {
      const last = rounds[rounds.length - 1]
      if (last) {
        last.messages.push(subagent)
      } else {
        rounds.push({ key: subagent.id, messages: [subagent], title: "对话" })
      }
      continue
    }
    // 插到父消息之后、同父并列的子代理之后
    let index = owner.messages.findIndex((message) => message.id === parentId) + 1
    while (
      index < owner.messages.length &&
      owner.messages[index].subagent &&
      owner.messages[index].subagent?.parentMessageId === parentId
    ) {
      index += 1
    }
    owner.messages.splice(index, 0, subagent)
  }
  return rounds
}

/** 附件正文的近似 tokens（A-05）：仅 ≤64 KiB 的纯文本会随请求内联，
 * 按字节 / 4 计入；大文本 / 文档 / 图片走附件库路径，只计清单一小段，
 * 避免把「按需读取」误当全文内联导致自动压缩阈值失真 */
export function attachmentTokens(refs: MessageContextRef[]): number {
  let tokens = 0
  for (const ref of refs) {
    if (ref.kind !== "attach") {
      continue
    }
    if (isInlineTextAttachment(ref)) {
      tokens += Math.ceil((ref.size ?? 0) / 4)
    } else {
      // 名称 + 大小 + 路径 + 读取提示（约一小段说明）
      tokens += 48
    }
  }
  return tokens
}

/** 单条消息计入上下文的 tokens（user 消息含「本轮上下文」说明行与附件正文估算） */
export function messageTokens(message: ChatMessage): number {
  // 子代理运行消息（B-07）不进请求上下文：报告已由父 assistant 回放携带
  if (message.subagent) {
    return 0
  }
  if (message.role === "user" && message.contextRefs && message.contextRefs.length > 0) {
    return (
      estimateTokens(
        turnText({ role: "user", content: message.content, refs: message.contextRefs })
      ) + attachmentTokens(message.contextRefs)
    )
  }
  // 追加要求随下一轮回放为 user 轮，计入上下文估算
  const steers = (message.steers ?? []).reduce(
    (sum, text) => sum + estimateTokens(text),
    0
  )
  return estimateTokens(message.content) + steers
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
    // 子代理运行消息只属于展示层（B-07）：子代理结果已由后端以任务通知注入
    // 父轮，父 assistant 回放时已含结论；再入史会重复且把子代理的话冒充成父模型
    if (message.subagent) {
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
      // 运行中追加（B-04 guide）：注入发生在最终回答之前，下一轮回放时
      // 先补 user 轮再给 assistant，保持真实时序
      for (const steerText of message.steers ?? []) {
        if (steerText.trim()) {
          turns.push({ role: "user", content: steerText })
        }
      }
      // 跨轮操作记忆（轻量版 ZCode 工具条目回放）：该轮智能体真实写入的
      // 文件 / 执行的命令以摘要行随 assistant 轮进入上下文，模型据此知道
      // 此前产出了什么，不会重复生成
      const ops = summarizeOps(message.process)
      turns.push({
        role: "assistant",
        content: message.content,
        ...(ops && ops.length > 0 ? { ops } : {}),
      })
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

/**
 * 计入上下文的消息：user 全算；assistant 需有正文且非 pending / error。
 * streaming 的正文也计入——生成期间上下文随流式增量实时增长（正文完成后
 * 即成为下一轮请求历史的一部分，统计口径与「下一刻的真实请求」一致）。
 */
function countsTowardContext(message: ChatMessage): boolean {
  // 子代理运行消息（B-07）不进请求上下文，也不计入估算
  if (message.subagent) {
    return false
  }
  if (message.role === "user") {
    return true
  }
  return (
    (message.status === "done" || message.status === "streaming") &&
    Boolean(message.content)
  )
}

/**
 * 计算当前会话的上下文用量。
 * 锚点法：`used = 锚点请求 input + 锚点轮回复正文 + 锚点之后新增的消息`。
 * 锚点 inputTokens 是最后一个模型步的完整 prompt，已包含本轮全部工具往返
 * （write_file 的完整入参、read_file 的文件内容、命令输出都在内）——这正是
 * 「对话消息 551 tok」而真实请求 45K+ 的差距来源：工具循环的隐藏上下文只存在于
 * 后端历史里，前端纯消息字符估算必然严重低估。
 * 锚点不要求 approx=false：端点未返回 usage 时后端回填 estimate_history_tokens
 * （完整历史含工具往返全文），仍远比前端估算接近真实。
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
    // 压缩摘要消息也带 stats（A-04：压缩请求单独计入用量），但那是辅助请求的
    // 用量、不代表主任务上下文——必须排除，否则会被误当锚点导致用量爆表
    if (message.compaction) {
      continue
    }
    if (
      message.role === "assistant" &&
      message.status === "done" &&
      message.stats &&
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
  // 锚点轮的回复正文会成为下一轮请求的 assistant 消息，计入；不要加
  // stats.outputTokens——那是全轮各模型步之和，中间步的工具往返已在锚点
  // prompt 里，再加会重复计（智能体轮次下表现为占用虚高）。
  // 锚点消息的正文按前端字符估算（与真实入史的 content 相同文本）
  const anchorReply = messageTokens(anchor)
  const trailing = messages
    .slice(anchorIndex + 1)
    .reduce(
      (sum, message) => (countsTowardContext(message) ? sum + messageTokens(message) : sum),
      0
    )
  // 构成分解（B-20）：锚点轮最后一个模型步的真实请求分类；锚点回复与尾随
  // 消息尚未进入任何请求，按估算并入「消息与工具往返」
  const breakdown = anchor.stats?.breakdown?.length
    ? applyTrailingToBreakdown(
        normalizeBreakdown(anchor.stats.breakdown),
        anchorReply + trailing
      )
    : undefined
  return {
    used: stats.inputTokens + anchorReply + trailing,
    // 后端 usage 为估算，或锚点之后还有新增消息（估算增量）时标 ~
    approx: Boolean(stats.approx) || trailing > 0,
    total: contextWindow,
    messageTokens: estimated,
    ...(breakdown && breakdown.length > 0 ? { breakdown } : {}),
  }
}

/** 上下文占用比例（0-1，超窗口时按 1 处理） */
export function contextRatio(info: ContextUsageInfo | null): number {
  if (!info || info.total <= 0) {
    return 0
  }
  return Math.min(1, Math.max(0, info.used / info.total))
}
