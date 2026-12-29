import { cn } from "cn"

import type { ContextBreakdownRow } from "@/lib/context-breakdown"
import { formatTokensCompact } from "@/lib/format"

/**
 * 上下文构成分段条（B-20）：外层宽度 = 已用 / 窗口，内部分段按 6 类占比。
 * 与 ZCode 的 Progress segments 同构（整体比例用真实用量，内部分段用构成占比）。
 */
export function ContextBreakdownBar({
  rows,
  ratio,
  className,
}: {
  rows: ContextBreakdownRow[]
  /** 已用 / 窗口（0-1） */
  ratio: number
  className?: string
}) {
  const clamped = Math.max(0, Math.min(1, ratio))
  const filled = rows.filter((row) => row.percent > 0)
  return (
    <div
      className={cn("h-1.5 overflow-hidden rounded-full bg-muted", className)}
      role="img"
      aria-label="上下文构成占比"
    >
      <div
        className="flex h-full rounded-full overflow-hidden transition-[width] duration-(--duration-slow)"
        style={{ width: `${clamped * 100}%` }}
      >
        {filled.map((row) => (
          <span
            key={row.source}
            title={`${row.label} ${Math.round(row.percent * 100)}%`}
            className="h-full"
            style={{
              backgroundColor: row.color,
              flexBasis: `${row.percent * 100}%`,
            }}
          />
        ))}
      </div>
    </div>
  )
}

/** 6 类图例：颜色 / 标签 / 占比 / 折算 tokens（0 值分类保留但弱化） */
export function ContextBreakdownLegend({ rows }: { rows: ContextBreakdownRow[] }) {
  return (
    <div className="flex flex-col gap-0.5">
      {rows.map((row) => {
        const empty = row.tokens <= 0
        return (
          <div
            key={row.source}
            className={cn(
              "flex items-center justify-between gap-2 py-0.5",
              empty && "opacity-45"
            )}
          >
            <span className="flex min-w-0 items-center gap-1.5 text-subtle-foreground">
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: empty ? "var(--input)" : row.color }}
              />
              <span className="truncate">{row.label}</span>
            </span>
            <span className="shrink-0 font-medium text-foreground">
              {Math.round(row.percent * 100)}%
              <span className="ml-1.5 font-normal text-subtle-foreground">
                {formatTokensCompact(row.tokens)}
              </span>
            </span>
          </div>
        )
      })}
    </div>
  )
}
