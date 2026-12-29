import { Button } from "@workspace/ui/components/button"
import * as React from "react"
import { Archive, ChevronDown } from "lucide-react"
import { cn } from "cn"

/**
 * 上下文压缩分隔线（对标 ZCode timeline 的 `---- 上下文已压缩 ----`）：
 * 两侧横线 + 居中图标与文本；可点击展开详情（跨轮摘要展开正文，轮内压缩展开说明）。
 * 只负责呈现，插入位置由调用方决定——压缩发生在哪里，线就画在哪里。
 */
export function CompactionDivider({
  title,
  detail,
  open = false,
  onToggle,
  children,
}: {
  title: string
  detail?: string
  open?: boolean
  onToggle?: () => void
  children?: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2.5 py-1 text-label text-subtle-foreground">
        <span className="h-px flex-1 bg-border" aria-hidden="true" />
        <Archive className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        {onToggle ? (
          <Button
            variant="bare"
            onClick={onToggle}
            aria-expanded={open}
            className="flex items-center gap-1 rounded-md px-1 py-0.5 font-medium transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>{title}</span>
            {detail ? <span className="font-normal opacity-80">· {detail}</span> : null}
            <ChevronDown
              className={cn(
                "size-3 transition-transform duration-(--duration-shift) ease-spring",
                open && "rotate-180"
              )}
            />
          </Button>
        ) : (
          <span className="flex items-center gap-1">
            <span>{title}</span>
            {detail ? <span className="opacity-80">· {detail}</span> : null}
          </span>
        )}
        <span className="h-px flex-1 bg-border" aria-hidden="true" />
      </div>
      {open ? children : null}
    </div>
  )
}
