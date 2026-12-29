/**
 * 子代理（B-07）——会话内摘要行 + 右侧会话面板共用部件。
 *
 * 对齐 ZCode 桌面端产品边界（`ToolCallBlocks/renderers/agent.tsx:375-402`）：
 * 父会话里 Agent 只保留**一行身份摘要**，不内联过程、不内联报告、不可展开；
 * 完整过程时间线与逐轮报告统一在右侧**该子代理的独立会话页签**查看。完成 /
 * 阶段报告在摘要行下以默认收起的「子代理结果」折叠块回写（参考思考过程样式），
 * 避免长报告污染主会话。点击摘要行打开独立页签。运行中/完成的状态由图标 +
 * 文案 + 耗时表达。
 *
 * 本文件导出：
 * - `SubagentMessageBlock`：会话内单行摘要（含审批卡挂载位与结果折叠块）
 * - `SubagentResultBlock`：完成 / 阶段报告的收起态回写
 * - `SUBAGENT_STATUS_META`：状态文案与配色（多处共用）
 * - `useSubagentElapsed`：实时耗时（摘要行 / 胶囊 / 会话面板共用）
 */
import * as React from "react"
import { Bot, Check, ChevronDown, ChevronRight, Loader2, Octagon, Timer } from "lucide-react"
import { cn } from "cn"
import { SubagentAvatar } from "@/components/subagent-avatar"

import { Button } from "@workspace/ui/components/button"

import { formatDuration } from "@/lib/format"
import {
  latestSubagentReport,
  shouldShowSubagentResult,
} from "@/lib/subagent-view"
import type { ChatMessage, SubagentRunMeta, SubagentRunStatus } from "@/lib/types"
import { MdLite, type MdLinkHost } from "./md-lite"

/** 状态徽标文案与配色（摘要行 / 抽屉面板共用） */
export const SUBAGENT_STATUS_META: Record<
  SubagentRunStatus,
  { label: string; className: string }
> = {
  running: { label: "运行中", className: "text-status-info" },
  parked: { label: "等待后台任务", className: "text-status-warning" },
  completed: { label: "已完成", className: "text-status-success" },
  failed: { label: "失败", className: "text-status-danger" },
  cancelled: { label: "已停止", className: "text-subtle-foreground" },
}

/** 状态图标（摘要行 / 抽屉共用；running 旋转、parked 计时器、完成对勾、异常八角） */
export function SubagentStatusIcon({
  status,
  className,
}: {
  status: SubagentRunStatus
  className?: string
}) {
  const iconClass = cn("size-3 shrink-0", className)
  switch (status) {
    case "running":
      return <Loader2 className={cn(iconClass, "animate-spin")} />
    case "parked":
      return <Timer className={iconClass} />
    case "completed":
      return <Check className={iconClass} />
    default:
      return <Octagon className={iconClass} />
  }
}

function useNow(active: boolean): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!active) {
      return undefined
    }
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

/** 已结束时刻回退：缺失 / 早于开始（时钟回拨）时按开始时刻计（不实时走表） */
function settledEnd(meta: SubagentRunMeta): number {
  return meta.endedAt && meta.endedAt >= meta.startedAt ? meta.endedAt : meta.startedAt
}

/** 运行时长（ms）：起点缺失（升级前的旧数据）按 0 计，避免把「1970 年至今」当工作时长 */
function elapsedOf(meta: SubagentRunMeta, active: boolean, now: number): number {
  if (meta.startedAt <= 0) {
    return 0
  }
  return Math.max(0, (meta.endedAt ?? (active ? now : settledEnd(meta))) - meta.startedAt)
}

/** 子代理实时耗时：运行中 / parked 每秒走表，终态静态。
 *  摘要行、浮动胶囊、右侧会话面板共用同一口径。 */
export function useSubagentElapsed(meta: SubagentRunMeta): number {
  const active = meta.status === "running" || meta.status === "parked"
  const now = useNow(active)
  return elapsedOf(meta, active, now)
}

/**
 * 子代理完成回写（B-07）：默认收起的「思考过程」式折叠块，挂在摘要行下方。
 *
 * 报告正文只在展开后出现（限高内滚），避免把长报告直接铺进主会话；完整过程与
 * 逐轮报告仍在右侧独立页签。工作过程流不再重复渲染同一份结果卡。
 */
export function SubagentResultBlock({
  message,
  onOpenDetail,
  onOpenFile,
  linkHost,
}: {
  message: ChatMessage
  onOpenDetail: () => void
  /** 报告里的文件链接 → 右侧预览 */
  onOpenFile?: (path: string) => void
  linkHost?: MdLinkHost
}) {
  const meta = message.subagent!
  const [open, setOpen] = React.useState(false)
  const report = latestSubagentReport(meta, message.content)
  if (!shouldShowSubagentResult(meta) || !report.trim()) {
    return null
  }
  const parked = meta.status === "parked"
  const reportCount = meta.reports?.length ?? 0
  return (
    <div className="lite rounded-lg">
      <Button
        variant="bare"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        aria-label={`${open ? "收起" : "展开"}子代理${parked ? "阶段报告" : "结果"}`}
        className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-label font-medium text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Bot className="size-3.5 shrink-0 text-status-success" />
        {parked ? "子代理阶段报告" : "子代理结果"}
        {reportCount > 1 ? (
          <span className="font-normal text-subtle-foreground">共 {reportCount} 轮</span>
        ) : null}
        <ChevronDown
          className={cn(
            "ml-auto size-3.5 text-subtle-foreground transition-transform duration-(--duration-shift) ease-spring",
            open && "rotate-180"
          )}
        />
      </Button>
      {open ? (
        <div className="border-t border-border">
          <div className="max-h-64 overflow-y-auto px-3 py-2">
            <MdLite text={report} final onOpenFile={onOpenFile} linkHost={linkHost} />
          </div>
          <div className="flex justify-end border-t border-border px-3 py-1">
            <Button
              variant="bare"
              onClick={onOpenDetail}
              className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-caption text-subtle-foreground transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              查看完整会话
              <ChevronRight className="size-3" />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/**
 * 会话内子代理摘要行（B-07）：一行显示「类型 + 描述 + 状态 + 耗时」，点击整行
 * 在右侧打开该子代理的独立会话页签。过程与报告不在会话内联（对齐 ZCode
 * Agent 行的单行摘要边界）；完成 / 阶段报告收进下方的折叠块，失败 / 停止在
 * 行下补一行原因。审批卡按 origin 匹配后仍挂在行下方（`confirmNode`）。
 */
export function SubagentMessageBlock({
  message,
  confirmNode,
  onOpenDetail,
  onOpenFile,
  linkHost,
}: {
  /** 当前挂起的审批来自这个子代理时非空（ChatView 按 origin 匹配） */
  confirmNode?: React.ReactNode
  message: ChatMessage
  /** 打开该子代理的右侧独立会话页签（参数 = agentId + 描述） */
  onOpenDetail: (agentId: string, description: string) => void
  /** 报告里的文件链接 → 右侧预览 */
  onOpenFile?: (path: string) => void
  linkHost?: MdLinkHost
}) {
  const meta = message.subagent!
  const elapsed = useSubagentElapsed(meta)
  const status = SUBAGENT_STATUS_META[meta.status]
  const failed = meta.status === "failed" || meta.status === "cancelled"
  const open = () => onOpenDetail(meta.agentId, meta.description)
  return (
    <div className="flex flex-col gap-1.5" data-message-id={message.id}>
      <Button
        variant="bare"
        onClick={open}
        aria-label={`查看子代理「${meta.description}」会话`}
        title="在右侧查看子代理会话"
        className="group flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left transition-colors duration-(--duration-instant) ease-glass hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        <SubagentAvatar name={meta.agentType} color={meta.color} size="sm" />
        <span className="shrink-0 text-caption font-semibold text-muted-foreground">
          {meta.agentType}
        </span>
        <span className="min-w-0 flex-1 truncate text-body-sm text-foreground" title={meta.description}>
          {meta.description}
        </span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 text-caption font-medium",
            status.className
          )}
        >
          <SubagentStatusIcon status={meta.status} />
          {status.label}
        </span>
        <span className="shrink-0 text-caption text-subtle-foreground tabular-nums">
          {formatDuration(elapsed)}
        </span>
        <span className="inline-flex shrink-0 items-center gap-0.5 text-caption text-subtle-foreground opacity-0 transition-opacity duration-(--duration-instant) ease-glass group-hover:opacity-100 group-focus-visible:opacity-100">
          会话
          <ChevronRight className="size-3" />
        </span>
      </Button>
      <SubagentResultBlock
        message={message}
        onOpenDetail={open}
        onOpenFile={onOpenFile}
        linkHost={linkHost}
      />
      {failed ? (
        <div className="flex items-start gap-1.5 text-caption leading-relaxed text-subtle-foreground">
          <Octagon className="mt-0.5 size-3 shrink-0 text-status-danger" />
          <span className="min-w-0 flex-1 break-words">
            {meta.error ??
              (meta.status === "cancelled" ? "子代理已被停止。" : "子代理运行失败。")}
          </span>
        </div>
      ) : null}
      {confirmNode ?? null}
    </div>
  )
}
