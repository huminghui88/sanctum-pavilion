/**
 * 子代理（B-07）——会话内摘要行 + 抽屉详情共用部件。
 *
 * 对齐 ZCode 桌面端产品边界（`ToolCallBlocks/renderers/agent.tsx:375-402`）：
 * 父会话里 Agent 只保留**一行身份摘要**，不内联过程、不内联报告、不可展开；
 * 完整过程时间线与逐轮报告统一在右侧「子代理」抽屉面板查看。点击摘要行打开
 * 抽屉并选中该子代理。运行中/完成的状态由图标 + 文案 + 耗时表达。
 *
 * 本文件导出：
 * - `SubagentMessageBlock`：会话内单行摘要（含审批卡挂载位）
 * - `SubagentHeader`：抽屉详情头部（类型 / 模型 / 状态 / 用量）
 * - `SubagentFollowUpInput`：抽屉续接输入（Enter 发送、Shift+Enter 换行）
 * - `SUBAGENT_STATUS_META`：状态文案与配色（两处共用）
 */
import * as React from "react"
import { Bot, Check, ChevronRight, Loader2, Octagon, Send, Timer } from "lucide-react"
import { cn } from "cn"

import { Button } from "@workspace/ui/components/button"
import { useSubagentActions } from "@/components/workbench/subagent-runner"
import { formatDuration, formatTokensCompact } from "@/lib/format"
import type { ChatMessage, SubagentRunMeta, SubagentRunStatus } from "@/lib/types"

/** 状态徽标文案与配色（摘要行 / 抽屉面板共用） */
export const SUBAGENT_STATUS_META: Record<
  SubagentRunStatus,
  { label: string; className: string }
> = {
  running: { label: "运行中", className: "text-status-info" },
  parked: { label: "等待后台任务", className: "text-status-warning" },
  completed: { label: "已完成", className: "text-status-success" },
  failed: { label: "失败", className: "text-status-danger" },
  cancelled: { label: "已停止", className: "text-text-3" },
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

/** 子代理头部（抽屉详情）：主行 = 图标 + 描述 + 类型 / 模型 / 轮次 + 右侧状态。
 *  耗时不在头部重复（详情里的过程块标题 / 起止时间行已承载），用量行
 *  （工具次数 / tokens）仅在有值时出现。不再显示「后台」徽标——子代理总在后台运行。 */
export function SubagentHeader({ meta }: { meta: SubagentRunMeta }) {
  const status = SUBAGENT_STATUS_META[meta.status]
  const hasUsage =
    (typeof meta.toolUses === "number" && meta.toolUses > 0) ||
    (typeof meta.totalTokens === "number" && meta.totalTokens > 0)
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-body-sm font-semibold text-text-1">
          <Bot className="size-4 shrink-0 text-accent" />
          <span className="truncate" title={meta.description}>
            子代理「{meta.description}」
          </span>
        </span>
        <span className="shrink-0 rounded-md border border-border bg-surface-tint px-1.5 py-0.5 font-mono text-caption text-text-2">
          {meta.agentType}
        </span>
        {meta.modelLabel ? (
          <span
            className="shrink-0 rounded-md border border-border bg-surface-tint px-1.5 py-0.5 font-mono text-caption text-text-3"
            title="运行模型"
          >
            {meta.modelLabel}
          </span>
        ) : null}
        {meta.round > 1 ? (
          <span className="shrink-0 text-caption text-text-3 tabular-nums">第 {meta.round} 轮</span>
        ) : null}
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 text-caption font-medium",
            status.className
          )}
        >
          <SubagentStatusIcon status={meta.status} />
          {status.label}
        </span>
      </div>
      {hasUsage ? (
        <div className="flex flex-wrap items-center gap-x-2 text-caption text-text-3 tabular-nums">
          {typeof meta.toolUses === "number" && meta.toolUses > 0 ? (
            <span>工具 {meta.toolUses} 次</span>
          ) : null}
          {typeof meta.totalTokens === "number" && meta.totalTokens > 0 ? (
            <span>{formatTokensCompact(meta.totalTokens)} tokens</span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** 续接输入（抽屉详情）：Enter 发送、Shift+Enter 换行 */
export function SubagentFollowUpInput({
  sessionId,
  agentId,
  status,
  placeholder,
}: {
  sessionId: string
  agentId: string
  status: SubagentRunStatus
  placeholder?: string
}) {
  const { sendToSubagent } = useSubagentActions()
  const [text, setText] = React.useState("")
  const [sending, setSending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const submit = async () => {
    const value = text.trim()
    if (!value || sending) {
      return
    }
    setSending(true)
    setError(null)
    try {
      await sendToSubagent(sessionId, agentId, value)
      setText("")
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setSending(false)
    }
  }
  const hint =
    status === "running"
      ? "追加到当前轮（下个模型步边界读到）"
      : status === "parked"
        ? "排入下一轮（它正在等自己的后台任务）"
        : "带着之前的工作在后台恢复它"
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-end gap-1.5">
        <textarea
          value={text}
          rows={1}
          placeholder={placeholder ?? `继续吩咐这个子代理…（${hint}）`}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void submit()
            }
          }}
          className="max-h-32 min-h-8 flex-1 resize-y rounded-md border border-border bg-surface-1 px-2.5 py-1.5 text-body-sm leading-relaxed text-text-1 outline-none transition-colors duration-(--duration-instant) ease-glass placeholder:text-text-3 focus:border-border-strong"
        />
        <Button
          variant="secondary"
          size="icon-sm"
          aria-label="发送给子代理"
          disabled={!text.trim() || sending}
          onClick={() => void submit()}
        >
          <Send className="size-3.5" />
        </Button>
      </div>
      {error ? (
        <p className="text-caption leading-relaxed text-status-danger">{error}</p>
      ) : null}
    </div>
  )
}

/**
 * 会话内子代理摘要行（B-07）：一行显示「类型 + 描述 + 状态 + 耗时」，点击整行
 * 打开右侧「子代理」抽屉并选中该子代理。过程与报告不在会话内联（对齐 ZCode
 * Agent 行的单行摘要边界）；失败 / 停止在行下补一行原因。审批卡按 origin 匹配
 * 后仍挂在行下方（`confirmNode`）。
 */
export function SubagentMessageBlock({
  message,
  confirmNode,
  onOpenDetail,
}: {
  /** 当前挂起的审批来自这个子代理时非空（ChatView 按 origin 匹配） */
  confirmNode?: React.ReactNode
  message: ChatMessage
  onOpenDetail: () => void
}) {
  const meta = message.subagent!
  const active = meta.status === "running" || meta.status === "parked"
  const tick = useNow(active)
  const elapsed = elapsedOf(meta, active, tick)
  const status = SUBAGENT_STATUS_META[meta.status]
  const failed = meta.status === "failed" || meta.status === "cancelled"
  return (
    // 左侧标记线：视觉上表明这是从当前轮「委派出去的后台任务」，与普通回答区分
    <div
      className="flex flex-col gap-1 border-l-2 border-accent/25 pl-3"
      data-message-id={message.id}
    >
      <button
        type="button"
        onClick={onOpenDetail}
        aria-label={`查看子代理「${meta.description}」详情`}
        title="查看子代理详情"
        className="group flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md py-1 pr-1.5 text-left outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-surface-hover focus-visible:bg-surface-hover"
      >
        <Bot className="size-4 shrink-0 text-accent" />
        <span className="shrink-0 rounded-md border border-border bg-surface-tint px-1.5 py-0.5 font-mono text-caption text-text-2">
          {meta.agentType}
        </span>
        <span className="min-w-0 flex-1 truncate text-body-sm text-text-1" title={meta.description}>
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
        <span className="shrink-0 text-caption text-text-3 tabular-nums">
          {formatDuration(elapsed)}
        </span>
        <span className="inline-flex shrink-0 items-center gap-0.5 text-caption text-text-3 opacity-0 transition-opacity duration-(--duration-instant) ease-glass group-hover:opacity-100 group-focus-visible:opacity-100">
          详情
          <ChevronRight className="size-3" />
        </span>
      </button>
      {failed ? (
        <div className="flex items-start gap-1.5 text-caption leading-relaxed text-text-3">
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
