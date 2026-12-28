/**
 * 右侧「子智能体会话」页签（B-07）。
 *
 * 子代理不再有总览目录页签：唯一入口是会话内摘要行 / 底部浮动胶囊，点击后
 * 按 `agentId` 打开该子代理的独立会话页签。数据源是会话消息里的子代理运行
 * 消息（随会话持久化，刷新后仍在）；运行态由 SubagentRunner 实时写回。
 */
import * as React from "react"
import { Bot, Loader2, XCircle } from "lucide-react"
import { cn } from "cn"

import { Button } from "@workspace/ui/components/button"
import { SubagentAvatar } from "@/components/subagent-avatar"
import { useSubagentActions, useSubagentFlow } from "@/components/workbench/subagent-runner"
import { MdLite, type MdLinkHost } from "./md-lite"
import { ProcessTimeline } from "./process-timeline"
import {
  SUBAGENT_STATUS_META,
  SubagentFollowUpInput,
  SubagentStatusIcon,
  useSubagentElapsed,
} from "./subagent-message"
import type { ProcessState } from "@/lib/process-flow/types"
import { formatDuration, formatMessageTime } from "@/lib/format"
import { deriveSubagentView } from "@/lib/subagent-view"
import type { ChatMessage, SubagentRunStatus } from "@/lib/types"

const noop = () => {}

const isActive = (status: SubagentRunStatus) =>
  status === "running" || status === "parked"

/** 追加指令气泡（子代理会话页签，与主会话用户气泡同构） */
function TurnBubble({ text, label = "追加指令" }: { text: string; label?: string }) {
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="max-w-[88%] rounded-xl rounded-br-md border border-border bg-muted px-3.5 py-2 text-body-sm leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
        {text}
      </div>
      <span className="text-caption text-subtle-foreground">{label}</span>
    </div>
  )
}

/**
 * 右侧独立「子智能体会话」页签（B-07）：单栏会话视图。
 *
 * 对齐 ZCode 的子会话侧栏：委派任务以用户气泡呈现，下面依次是子代理工作过程、
 * 逐轮报告与追加指令；运行中底部给出「工作中 X」与停止，结束后续接输入仍可用。
 * 数据与摘要行同源（消息 + `useSubagentFlow` 活过程流）。
 */
export function SubagentSessionPanel({
  sessionId,
  messages,
  agentId,
  onOpenFile,
  linkHost,
}: {
  sessionId: string
  /** 本会话全部子代理运行消息（随会话持久化） */
  messages: ChatMessage[]
  /** 页签对应的子代理 id */
  agentId: string
  /** 报告 / 过程里的文件链接 → 右侧预览 */
  onOpenFile?: (path: string) => void
  /** 外链 / 附件 / 本地图片的会话内跳转 */
  linkHost?: MdLinkHost
}) {
  const message = messages.find((item) => item.subagent?.agentId === agentId)
  if (!message) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <Bot className="size-8 text-subtle-foreground" />
        <p className="text-body-sm font-semibold text-muted-foreground">子代理已被移除</p>
        <p className="max-w-[18rem] text-caption leading-relaxed text-subtle-foreground">
          它所在的轮次可能已被回退或删除，这个页签会自动关闭。
        </p>
      </div>
    )
  }
  return (
    <SubagentSession
      key={message.id}
      sessionId={sessionId}
      message={message}
      onOpenFile={onOpenFile}
      linkHost={linkHost}
    />
  )
}

/** 子代理会话正文：委派任务 → 工作过程 → 逐轮报告 → 运行状态 → 续接 */
function SubagentSession({
  sessionId,
  message,
  onOpenFile,
  linkHost,
}: {
  sessionId: string
  message: ChatMessage
  onOpenFile?: (path: string) => void
  linkHost?: MdLinkHost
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
  const elapsed = useSubagentElapsed(meta)
  const status = SUBAGENT_STATUS_META[meta.status]
  // 与摘要行同口径：活流程起点 → 本轮持久化过程 → 子代理开始时刻
  const flowStart = active && flow && flow.startedAt > 0 ? flow.startedAt : 0
  const startedAt = flowStart || message.process?.startedAt || meta.startedAt
  const endedAt = active ? null : (message.process?.endedAt ?? meta.endedAt ?? null)
  const reports = view.reports
  const streamingReport = view.streamingReport
  const turns = meta.subagentTurns ?? []
  const [expanded, setExpanded] = React.useState(false)
  const [stopping, setStopping] = React.useState(false)
  const [stopError, setStopError] = React.useState<string | null>(null)
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto flex w-full max-w-[44rem] flex-col gap-3">
          {/* 元信息：类型 / 运行模型 / 状态 / 轮次 / 开始时刻 */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-subtle-foreground">
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-muted-foreground">
              <SubagentAvatar name={meta.agentType} color={meta.color} size="xs" />
              {meta.agentType}
            </span>
            {meta.modelLabel ? (
              <span className="min-w-0 truncate font-mono" title={meta.modelLabel}>
                正在使用 {meta.modelLabel}
              </span>
            ) : null}
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 font-medium",
                status.className
              )}
            >
              <SubagentStatusIcon status={meta.status} />
              {status.label}
            </span>
            {meta.round > 1 ? (
              <span className="shrink-0 whitespace-nowrap tabular-nums">第 {meta.round} 轮</span>
            ) : null}
            <span
              className="ml-auto shrink-0 tabular-nums"
              title={`开始 ${formatMessageTime(meta.startedAt)}`}
            >
              {formatMessageTime(meta.startedAt)} 开始
            </span>
          </div>

          {/* 委派任务：与主会话用户气泡同构 */}
          <div className="flex flex-col items-end gap-1">
            <div className="max-w-[88%] rounded-xl rounded-br-md border border-input bg-card px-4 py-2.5 text-body leading-relaxed break-words whitespace-pre-wrap text-foreground">
              {meta.prompt || "（未记录提示词）"}
            </div>
            <span className="text-caption text-subtle-foreground">委派任务</span>
          </div>

          {steps.length > 0 || active ? (
            <ProcessTimeline
              steps={steps}
              startedAt={startedAt}
              endedAt={endedAt}
              expanded={expanded}
              onExpand={() => setExpanded(true)}
              onCollapse={() => setExpanded(false)}
              label="子代理工作"
              live={active}
              onOpenFile={onOpenFile}
            />
          ) : null}

          {/* 逐轮报告：报告 i 之前是第 i-1 条追加指令 */}
          {reports.map((report, index) => (
            <div key={`${meta.agentId}-report-${index}`} className="flex flex-col gap-3">
              {turns[index - 1] ? <TurnBubble text={turns[index - 1].message} /> : null}
              <div className="flex flex-col gap-1.5">
                {reports.length > 1 || streamingReport ? (
                  <span className="text-caption font-medium text-subtle-foreground">
                    第 {index + 1} 轮报告
                  </span>
                ) : null}
                <MdLite
                  text={report}
                  final
                  onPreviewHtml={noop}
                  onPreviewMermaid={noop}
                  onOpenFile={onOpenFile}
                  linkHost={linkHost}
                />
              </div>
            </div>
          ))}
          {streamingReport ? (
            <div className="flex flex-col gap-3">
              {turns[reports.length] ? (
                <TurnBubble text={turns[reports.length].message} />
              ) : null}
              <div className="flex flex-col gap-1.5">
                {reports.length > 0 ? (
                  <span className="text-caption font-medium text-subtle-foreground">
                    第 {reports.length + 1} 轮（进行中）
                  </span>
                ) : null}
                <MdLite
                  text={streamingReport}
                  final={false}
                  onPreviewHtml={noop}
                  onPreviewMermaid={noop}
                  onOpenFile={onOpenFile}
                  linkHost={linkHost}
                />
              </div>
            </div>
          ) : null}

          {meta.error ? (
            <div className="flex items-start gap-2 rounded-md border border-status-danger/40 bg-status-danger/8 px-2.5 py-1.5 text-caption leading-relaxed text-muted-foreground">
              <XCircle className="mt-0.5 size-3.5 shrink-0 text-status-danger" />
              <span className="min-w-0 flex-1 break-all">{meta.error}</span>
            </div>
          ) : null}

          {active ? (
            <div className="flex flex-wrap items-center gap-1.5 text-caption font-medium text-status-info">
              <Loader2 className="size-3.5 shrink-0 animate-spin" />
              工作中 {formatDuration(elapsed)}
              {meta.status === "parked" ? (
                <span className="font-normal text-status-warning">· 等待后台任务</span>
              ) : null}
            </div>
          ) : (
            <div className="text-caption text-subtle-foreground tabular-nums">
              结束于 {formatMessageTime(meta.endedAt ?? meta.startedAt)}
            </div>
          )}
        </div>
      </div>

      {/* 底部：停止（运行中）+ 续接输入；追加指令在运行中按 steer 投递 */}
      <div className="shrink-0 border-t border-border px-4 py-3">
        <div className="mx-auto flex w-full max-w-[44rem] flex-col gap-2">
          {active ? (
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 flex-1 text-caption leading-relaxed text-subtle-foreground">
                {meta.status === "parked"
                  ? "它启动的后台任务结束后会自动继续"
                  : "运行中追加的指令会在下个模型步生效"}
              </span>
              <Button
                variant="ghost"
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
                className="shrink-0 text-status-danger"
              >
                <XCircle className="size-3" />
                {stopping ? "停止中…" : "停止"}
              </Button>
            </div>
          ) : null}
          {stopError ? <p className="text-caption text-status-danger">{stopError}</p> : null}
          <SubagentFollowUpInput
            sessionId={sessionId}
            agentId={meta.agentId}
            status={meta.status}
            placeholder="继续吩咐这个子代理…"
          />
        </div>
      </div>
    </div>
  )
}
