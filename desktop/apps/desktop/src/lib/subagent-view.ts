/**
 * 子代理视图派生（B-07）——消息卡与抽屉面板共用的纯函数。
 *
 * 数据来源三条：随消息持久化的 `message.process`（历史轮过程快照）、
 * `meta.reports`（已结束轮的逐轮报告）、`message.content`（运行中当前轮的流式
 * 正文 / 最近一轮报告）。这三条在续接轮会同时存在且语义不同，必须分开取：
 * - 过程：历史轮取快照，运行中的当前轮追加活过程流（续接时活流会重置）；
 * - 报告：`reports` 只含已结束轮；运行中当前轮正文走 content 流式，两者不能
 *   互相覆盖（历史 reports 非空时不能把当前轮流式正文挤掉）。
 */
import type { MessageProcess, ProcessStep } from "@/lib/process-flow/types"
import type { SubagentRunMeta } from "@/lib/types"

export type SubagentView = {
  /** 运行中 / parked（过程流走活状态） */
  active: boolean
  /** 完整过程步骤：历史轮快照 + 当前轮活步骤 */
  steps: ProcessStep[]
  /** 已结束轮的报告（逐轮，报告 i 由第 i-1 条追加指令触发） */
  reports: string[]
  /** 运行中当前轮的流式正文（settled 后为空） */
  streamingReport: string
}

/** 是否应该展示「子代理结果 / 阶段报告」折叠块：
 *  只有已结束（completed）或等待后台任务（parked，阶段报告）才有回写内容；
 *  失败 / 停止仍走摘要行下的原因行，不在折叠块里重复。 */
export function shouldShowSubagentResult(meta: SubagentRunMeta): boolean {
  return meta.status === "completed" || meta.status === "parked"
}

/** 最近一轮报告（回写折叠块 / 胶囊详情用）：
 *  `reports` 末项 → 单值 `report` → completed 时正文兜底（旧消息 / 异常路径）。 */
export function latestSubagentReport(
  meta: SubagentRunMeta,
  content = ""
): string {
  const reports = meta.reports ?? []
  const fromReports = reports.length > 0 ? reports[reports.length - 1] : ""
  if (fromReports.trim()) {
    return fromReports
  }
  if (meta.report?.trim()) {
    return meta.report
  }
  if (meta.status === "completed" && content.trim()) {
    return content
  }
  return ""
}

export function deriveSubagentView(args: {
  meta: SubagentRunMeta
  process?: MessageProcess | null
  content: string
  /** 当前轮活过程步骤（仅运行中传入；续接轮只含本轮步骤） */
  liveSteps?: ProcessStep[]
}): SubagentView {
  const { meta, process, content, liveSteps } = args
  const active = meta.status === "running" || meta.status === "parked"
  const historySteps = process?.steps ?? []
  const steps = active
    ? [...historySteps, ...(liveSteps ?? [])]
    : historySteps.length > 0
      ? historySteps
      : (liveSteps ?? [])
  const reports = meta.reports ?? []
  const streamingReport = active && content.trim() ? content : ""
  // 没有逐轮报告（旧消息 / 异常路径）时，落定后的正文按单份报告回显
  const settled = !active && reports.length === 0 && content.trim() ? [content] : []
  return {
    active,
    steps,
    reports: reports.length > 0 ? reports : settled,
    streamingReport,
  }
}
