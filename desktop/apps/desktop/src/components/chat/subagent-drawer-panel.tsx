/**
 * 抽屉「子代理」页签（B-07）：本会话全部子代理的独立面板（对齐 ZCode 的
 * 子智能体目录 + 只读子会话：左侧 Running / Ended 分区清单，右侧完整视图）。
 * 过程时间线 + 逐轮报告 + 续接输入 + 停止。数据源是会话消息里的子代理运行消息
 * （随会话持久化，刷新后仍在）；运行态由 SubagentRunner 实时写回。
 * 会话内的子代理摘要行点击后经 `focusRequest` 定位到这里。
 */
import * as React from "react"
import { Bot, XCircle } from "lucide-react"
import { cn } from "cn"

import { Button } from "@workspace/ui/components/button"
import { useSubagentActions, useSubagentFlow } from "@/components/workbench/subagent-runner"
import { MdLite } from "./md-lite"
import { ProcessTimeline } from "./process-timeline"
import {
  SUBAGENT_STATUS_META,
  SubagentFollowUpInput,
  SubagentHeader,
  SubagentStatusIcon,
} from "./subagent-message"
import type { ProcessState } from "@/lib/process-flow/types"
import { formatMessageTime, formatRelativeTime } from "@/lib/format"
import { deriveSubagentView } from "@/lib/subagent-view"
import type { ChatMessage, SubagentRunStatus } from "@/lib/types"

const noop = () => {}

const isActive = (status: SubagentRunStatus) => status === "running" || status === "parked"

/** 单个子代理的大视图：过程时间线（运行中取活过程流）+ 报告 + 续接 */
function SubagentDetail({
  sessionId,
  message,
}: {
  sessionId: string
  message: ChatMessage
}) {
  const meta = message.subagent!
  const { stopSubagent } = useSubagentActions()
  const flow: ProcessState | undefined = useSubagentFlow(meta.agentId)
  const active = isActive(meta.status)
  const view = deriveSubagentView({
    meta,
    process: message.process,
    content: message.content,
    liveSteps: active && flow ? flow.steps : undefined,
  })
  const steps = view.steps
  // 起点：活流程（本轮开始）→ 本轮持久化过程 → 子代理运行起点；0 视为缺失回落
  const flowStart = active && flow && flow.startedAt > 0 ? flow.startedAt : 0
  const startedAt = flowStart || message.process?.startedAt || meta.startedAt
  const endedAt = active ? null : (message.process?.endedAt ?? meta.endedAt ?? null)
  // 首屏默认收起过程块：详情头部与起止时间已给出概览，长思考列表按需展开
  const [expanded, setExpanded] = React.useState(false)
  const [stopping, setStopping] = React.useState(false)
  const [stopError, setStopError] = React.useState<string | null>(null)
  const reports = view.reports
  const streamingReport = view.streamingReport
  const turns = meta.subagentTurns ?? []
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4">
      <SubagentHeader meta={meta} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-text-3 tabular-nums">
        <span>开始 {formatMessageTime(meta.startedAt)}</span>
        {meta.endedAt ? <span>结束 {formatMessageTime(meta.endedAt)}</span> : null}
      </div>
      <div className="text-caption leading-relaxed text-text-3">
        <span className="font-medium text-text-2">委派任务：</span>
        {meta.prompt || "（未记录提示词）"}
      </div>
      {meta.status === "parked" ? (
        <div className="rounded-md border border-status-warning/40 bg-status-warning/8 px-2.5 py-1.5 text-caption leading-relaxed text-text-2">
          它启动的后台命令仍在运行；任务结束后会自动继续，完成后再次通知主智能体。
        </div>
      ) : null}
      {steps.length > 0 || active ? (
        <ProcessTimeline
          steps={steps}
          startedAt={startedAt}
          endedAt={active ? null : endedAt}
          expanded={expanded}
          onExpand={() => setExpanded(true)}
          onCollapse={() => setExpanded(false)}
          live={active}
        />
      ) : null}
      {reports.length > 0 || streamingReport ? (
        <div className="flex flex-col gap-3">
          {reports.map((report, index) => (
            <div key={`${meta.agentId}-report-${index}`} className="flex flex-col gap-1.5">
              {reports.length > 1 || streamingReport ? (
                <span className="text-caption font-medium text-text-3">第 {index + 1} 轮报告</span>
              ) : null}
              {turns[index - 1] ? (
                <div className="rounded-md border border-dashed border-border bg-surface-tint px-2.5 py-1.5 text-caption leading-relaxed">
                  <span className="font-medium text-accent">追加指令：</span>
                  <span className="whitespace-pre-wrap break-words text-text-2">
                    {turns[index - 1].message}
                  </span>
                </div>
              ) : null}
              <MdLite
                text={report}
                final
                onPreviewHtml={noop}
                onPreviewMermaid={noop}
              />
            </div>
          ))}
          {streamingReport ? (
            <div className="flex flex-col gap-1.5">
              {reports.length > 0 ? (
                <span className="text-caption font-medium text-text-3">
                  第 {reports.length + 1} 轮（进行中）
                </span>
              ) : null}
              {turns[reports.length] ? (
                <div className="rounded-md border border-dashed border-border bg-surface-tint px-2.5 py-1.5 text-caption leading-relaxed">
                  <span className="font-medium text-accent">追加指令：</span>
                  <span className="whitespace-pre-wrap break-words text-text-2">
                    {turns[reports.length].message}
                  </span>
                </div>
              ) : null}
              <MdLite text={streamingReport} final={false} onPreviewHtml={noop} onPreviewMermaid={noop} />
            </div>
          ) : null}
        </div>
      ) : null}
      {meta.error ? (
        <div className="flex items-start gap-2 rounded-md border border-status-danger/40 bg-status-danger/8 px-2.5 py-1.5 text-caption leading-relaxed text-text-2">
          <XCircle className="mt-0.5 size-3.5 shrink-0 text-status-danger" />
          <span className="min-w-0 flex-1 break-all">{meta.error}</span>
        </div>
      ) : null}
      {active ? (
        <div className="flex flex-col gap-1">
          <Button
            variant="secondary"
            size="xs"
            disabled={stopping}
            onClick={() => {
              setStopping(true)
              setStopError(null)
              void stopSubagent(sessionId, meta.agentId)
                .catch((caught: unknown) => {
                  setStopError(caught instanceof Error ? caught.message : String(caught))
                })
                .finally(() => setStopping(false))
            }}
            className="self-start text-status-danger"
          >
            <XCircle className="size-3" />
            {stopping ? "停止中…" : "停止子代理"}
          </Button>
          {stopError ? (
            <p className="text-caption text-status-danger">{stopError}</p>
          ) : null}
        </div>
      ) : (
        <SubagentFollowUpInput
          sessionId={sessionId}
          agentId={meta.agentId}
          status={meta.status}
          placeholder="继续吩咐这个子代理…"
        />
      )}
    </div>
  )
}

export function SubagentDrawerPanel({
  sessionId,
  messages,
  focusRequest,
}: {
  /** B-07：会话内摘要行点击的聚焦请求（seq 递增；同一子代理重复点击也重新聚焦） */
  focusRequest?: { agentId: string; seq: number } | null
  sessionId: string
  /** 本会话全部子代理运行消息（随会话持久化；运行态由 SubagentRunner 实时写回） */
  messages: ChatMessage[]
}) {
  const sorted = React.useMemo(
    () =>
      [...messages]
        .filter((message) => message.subagent)
        .sort(
          (a, b) => (b.subagent?.startedAt ?? 0) - (a.subagent?.startedAt ?? 0)
        ),
    [messages]
  )
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  // B-07：会话内摘要行点击 → 选中对应子代理。渲染期按 seq 消费（A-09 口径，
  // 不用 effect setState）：同一请求只应用一次，重复点击靠 seq 递增重新应用。
  const [focusSeq, setFocusSeq] = React.useState(0)
  if (focusRequest && focusRequest.seq !== focusSeq) {
    setFocusSeq(focusRequest.seq)
    const target = sorted.find(
      (message) => message.subagent?.agentId === focusRequest.agentId
    )
    if (target) {
      setSelectedId(target.id)
    }
  }
  // 默认选中最新一条；选中项被删除（回退 / 删除轮次）时回落到最新
  const selected =
    sorted.find((message) => message.id === selectedId) ?? sorted[0] ?? null
  if (sorted.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <Bot className="size-8 text-text-3" />
        <p className="text-body-sm font-semibold text-text-2">本会话还没有子代理</p>
        <p className="max-w-[18rem] text-caption leading-relaxed text-text-3">
          让主智能体把可并行的调研、检索或实现工作「交给子代理」：它会在后台运行，
          完成后把报告交回主智能体汇总，过程与报告都会显示在这里。
        </p>
      </div>
    )
  }
  // 分区（对齐 ZCode 子智能体目录）：进行中（running / parked）在前，已结束在后
  const activeRows = sorted.filter((message) => isActive(message.subagent!.status))
  const endedRows = sorted.filter((message) => !isActive(message.subagent!.status))
  const renderRow = (message: ChatMessage) => {
    const meta = message.subagent!
    const status = SUBAGENT_STATUS_META[meta.status]
    const active = isActive(meta.status)
    return (
      <button
        key={message.id}
        type="button"
        onClick={() => setSelectedId(message.id)}
        className={cn(
          "flex w-full cursor-pointer flex-col gap-1 border-b border-border px-3 py-2.5 text-left transition-colors outline-none hover:bg-surface-hover focus-visible:bg-surface-hover",
          selected?.id === message.id && "bg-surface-selected"
        )}
      >
        <span className="flex w-full items-center gap-1.5 text-caption">
          <Bot className="size-3 shrink-0 text-accent" />
          <span className="min-w-0 flex-1 truncate font-medium text-text-1">
            {meta.description}
          </span>
          <span className={cn("inline-flex shrink-0 items-center gap-1", status.className)}>
            <SubagentStatusIcon status={meta.status} />
            {status.label}
          </span>
        </span>
        <span className="flex w-full min-w-0 items-center gap-1.5 text-caption text-text-3">
          <span className="shrink-0 font-mono">{meta.agentType}</span>
          {meta.modelLabel ? (
            <span className="min-w-0 truncate font-mono" title={meta.modelLabel}>
              {meta.modelLabel}
            </span>
          ) : null}
          {meta.round > 1 ? (
            <span className="shrink-0 whitespace-nowrap">第 {meta.round} 轮</span>
          ) : null}
          <span
            className={cn(
              "ml-auto shrink-0 whitespace-nowrap tabular-nums",
              active && "text-status-info"
            )}
          >
            {formatRelativeTime(meta.endedAt ?? meta.startedAt)}
          </span>
        </span>
      </button>
    )
  }
  return (
    <div className="flex h-full min-h-0">
      <div className="flex w-[15rem] shrink-0 flex-col overflow-y-auto border-r border-border">
        {activeRows.length > 0 ? (
          <>
            <SectionLabel label="进行中" count={activeRows.length} />
            {activeRows.map(renderRow)}
          </>
        ) : null}
        {endedRows.length > 0 ? (
          <>
            <SectionLabel label="已结束" count={endedRows.length} />
            {endedRows.map(renderRow)}
          </>
        ) : null}
      </div>
      {selected ? (
        <SubagentDetail key={selected.id} sessionId={sessionId} message={selected} />
      ) : null}
    </div>
  )
}

/** 列表分区标题（粘性小标，进行中 / 已结束） */
function SectionLabel({ label, count }: { label: string; count: number }) {
  return (
    <div className="sticky top-0 z-10 flex items-center gap-1.5 border-b border-border bg-surface-1 px-3 py-1.5 text-caption font-medium text-text-3">
      {label}
      <span className="tabular-nums">· {count}</span>
    </div>
  )
}
