import { ArrowUp, ListOrdered, Pencil, X } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@workspace/ui/components/tooltip"
import type { QueuedInput } from "@/lib/types"

/** 队列条最多直接展示的条数（其余折叠为计数，对标 ZCode TUI 的 3 条可见） */
const VISIBLE_COUNT = 3

/**
 * composer 上方排队条（B-04）：busy 时发送的后续输入先停在这里，不在当前轮
 * transcript 里出现（对标 ZCode TUI「排队输入先放输入框上方队列区」）。
 * 行为：
 * - 生成中：本轮正常结束后自动出队执行；「立即发送」= 升级为追加强调（立即注入本轮）；
 * - 空闲：队列处于暂停态（中断 / 出错 / 刷新后），「立即发送」开新一轮。
 * 条目可删除，也可编辑回填到输入框。
 */
export function QueueBar({
  items,
  busy,
  onDelete,
  onEdit,
  onSendNow,
}: {
  items: QueuedInput[]
  busy: boolean
  onDelete: (id: string) => void
  onEdit: (id: string) => void
  /** busy 时 = 立即追加（guide）；空闲时 = 立即发送 */
  onSendNow: (id: string) => void
}) {
  if (items.length === 0) {
    return null
  }
  const visible = items.slice(0, VISIBLE_COUNT)
  const hidden = items.length - visible.length
  return (
    <div className="rounded-xl border border-border bg-sidebar/85 px-2.5 py-2 backdrop-blur">
      <div className="flex items-center gap-2 px-0.5 text-label">
        <ListOrdered className="size-3.5 shrink-0 text-subtle-foreground" />
        <span className="font-heading font-semibold text-muted-foreground">
          排队中 · {items.length}
        </span>
        <span className="truncate text-subtle-foreground">
          {busy ? "本轮结束后自动发送" : "队列已暂停，点击发送继续"}
        </span>
      </div>

      <div className="mt-1.5 flex max-h-24 min-h-0 flex-col gap-0.5 overflow-y-auto">
        {visible.map((item, index) => (
          <div
            key={item.id}
            className="group flex items-center gap-2 rounded-lg px-1.5 py-1 transition-colors hover:bg-accent"
          >
            <span className="w-4 shrink-0 text-right text-label tabular-nums text-subtle-foreground">
              {index + 1}
            </span>
            <span
              className="min-w-0 flex-1 truncate text-body-sm text-muted-foreground"
              title={item.text}
            >
              {item.text}
            </span>
            {item.mode === "guide" ? (
              <span className="shrink-0 rounded-md border border-brand/35 px-1.5 py-0.5 text-label text-brand">
                追加
              </span>
            ) : null}
            <div className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity duration-(--duration-instant) group-hover:opacity-100 focus-within:opacity-100">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="编辑排队项"
                    className="text-subtle-foreground hover:text-foreground"
                    onClick={() => onEdit(item.id)}
                  >
                    <Pencil />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>编辑（回填输入框）</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={busy ? "立即追加" : "立即发送"}
                    className="text-subtle-foreground hover:text-foreground"
                    onClick={() => onSendNow(item.id)}
                  >
                    <ArrowUp />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {busy
                    ? item.refs.length > 0
                      ? "带引用的输入只能排队（本轮结束后发送）"
                      : "立即追加（本轮下一步生效）"
                    : "立即发送"}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="删除排队项"
                    className="text-subtle-foreground hover:text-status-danger"
                    onClick={() => onDelete(item.id)}
                  >
                    <X />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>删除</TooltipContent>
              </Tooltip>
            </div>
          </div>
        ))}
        {hidden > 0 ? (
          <p className="px-1.5 py-1 text-label text-subtle-foreground">还有 {hidden} 条…</p>
        ) : null}
      </div>
    </div>
  )
}
