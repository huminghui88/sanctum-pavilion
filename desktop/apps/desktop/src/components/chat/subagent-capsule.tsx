/**
 * 会话底部悬浮子智能体胶囊（B-07）。
 *
 * 对齐 ZCode 的 Activity 胶囊：有运行中 / parked 子代理时，在消息区底部居中
 * 悬浮显示「活跃中 N」；点开是运行中列表（描述、状态、已运行时长、停止），
 * 点列表项在右侧打开该子代理的独立会话页签。全部结束后胶囊整体消失（不保留
 * 「已结束」态）。
 */
import * as React from "react"
import { Bot, ChevronDown, XCircle } from "lucide-react"
import { cn } from "cn"

import { Button } from "@workspace/ui/components/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { SubagentAvatar } from "@/components/subagent-avatar"
import { useSubagentActions } from "@/components/workbench/subagent-runner"
import { formatDuration } from "@/lib/format"
import type { ChatMessage, SubagentRunMeta, SubagentRunStatus } from "@/lib/types"
import {
  SUBAGENT_STATUS_META,
  SubagentStatusIcon,
  useSubagentElapsed,
} from "./subagent-message"

const isActive = (status: SubagentRunStatus) =>
  status === "running" || status === "parked"

/** 单个活跃子代理行：整行打开右侧会话页签，右侧「停止」独立响应 */
function CapsuleRow({
  message,
  stopping,
  onOpen,
  onStop,
}: {
  message: ChatMessage
  stopping: boolean
  onOpen: (agentId: string, description: string) => void
  onStop: (agentId: string) => void
}) {
  const meta = message.subagent!
  const elapsed = useSubagentElapsed(meta)
  const status = SUBAGENT_STATUS_META[meta.status]
  return (
    <li className="relative flex items-center gap-2 rounded-md px-2 py-1.5 transition-colors duration-(--duration-instant) ease-glass hover:bg-accent">
      {/* 透明整行按钮（与停止钮同级，避免嵌套 button） */}
      <button
        type="button"
        onClick={() => onOpen(meta.agentId, meta.description)}
        aria-label={`打开子代理「${meta.description}」会话`}
        className="absolute inset-0 cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <SubagentAvatar
        name={meta.agentType}
        color={meta.color}
        size="sm"
        shape="circle"
        className="pointer-events-none"
      />
      <span className="pointer-events-none min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-body-sm font-medium text-foreground">
            {meta.description}
          </span>
          <span className="shrink-0 text-caption font-semibold text-muted-foreground">
            {meta.agentType}
          </span>
        </span>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-subtle-foreground">
          <span className={cn("inline-flex items-center gap-1", status.className)}>
            <SubagentStatusIcon status={meta.status} />
            {status.label}
          </span>
          <span className="tabular-nums">已运行 {formatDuration(elapsed)}</span>
        </span>
      </span>
      <Button
        variant="ghost"
        size="xs"
        disabled={stopping}
        onClick={(event) => {
          event.stopPropagation()
          onStop(meta.agentId)
        }}
        className="relative z-10 shrink-0 text-muted-foreground hover:text-status-danger"
      >
        <XCircle className="size-3" />
        {stopping ? "停止中…" : "停止"}
      </Button>
    </li>
  )
}

export function SubagentCapsule({
  sessionId,
  subagents,
  onOpenSubagent,
}: {
  sessionId: string
  /** 本会话全部子代理运行消息（随会话持久化） */
  subagents: ChatMessage[]
  onOpenSubagent: (agentId: string, description: string) => void
}) {
  const { stopSubagent } = useSubagentActions()
  const [open, setOpen] = React.useState(false)
  const [stoppingId, setStoppingId] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const active = React.useMemo(
    () =>
      subagents
        .filter((message): message is ChatMessage & { subagent: SubagentRunMeta } =>
          Boolean(message.subagent && isActive(message.subagent.status))
        )
        .sort(
          (a, b) =>
            (a.subagent.startedAt ?? 0) - (b.subagent.startedAt ?? 0)
        ),
    [subagents]
  )
  if (active.length === 0) {
    return null
  }
  const stop = (agentId: string) => {
    setStoppingId(agentId)
    setError(null)
    void stopSubagent(sessionId, agentId)
      .catch((caught: unknown) => {
        setError(caught instanceof Error ? caught.message : String(caught))
      })
      .finally(() => setStoppingId(null))
  }
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center">
      <div className="pointer-events-auto">
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={`查看活跃中的子代理（${active.length}）`}
              className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-input bg-card/95 px-2.5 text-caption font-medium text-foreground shadow-lg outline-none backdrop-blur-md transition-colors duration-(--duration-instant) ease-glass hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex -space-x-1.5" aria-hidden="true">
                {active.slice(0, 2).map((message) => (
                  <span
                    key={message.subagent.agentId}
                    className="grid size-4 place-items-center rounded-full border border-surface-2 bg-status-success/15 text-status-success"
                  >
                    <Bot className="size-2.5" />
                  </span>
                ))}
              </span>
              活跃中 {active.length}
              <ChevronDown
                className={cn(
                  "size-3 text-subtle-foreground transition-transform duration-(--duration-fast) ease-spring",
                  open && "rotate-180"
                )}
              />
            </button>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="center"
            className="w-[22rem] max-w-[calc(100vw-2rem)] p-1.5"
          >
            <ul className="flex flex-col">
              {active.map((message) => (
                <CapsuleRow
                  key={message.subagent.agentId}
                  message={message}
                  stopping={stoppingId === message.subagent.agentId}
                  onOpen={(agentId, description) => {
                    setOpen(false)
                    onOpenSubagent(agentId, description)
                  }}
                  onStop={stop}
                />
              ))}
            </ul>
            {error ? (
              <p className="px-2 py-1 text-caption leading-relaxed text-status-danger">
                {error}
              </p>
            ) : null}
          </PopoverContent>
        </Popover>
      </div>
    </div>
  )
}
