import { Check, Minus } from "lucide-react"

import { cn } from "cn"

export type CheckState = "all" | "some" | "none"

/**
 * 三态勾选框（纯展示，点击行为由所在行决定）。
 * 选中态用中性高对比（文字色底 + 背景色对勾）：勾选框常成组出现，强调色不参与。
 */
export function CheckSquare({ state, className }: { state: CheckState; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid size-4 shrink-0 place-items-center rounded-sm border transition-colors duration-(--duration-fast) ease-glass",
        state === "none"
          ? "border-border-strong bg-surface-sunken"
          : "border-transparent bg-text-1 text-background",
        className
      )}
    >
      {state === "all" ? <Check className="size-3" strokeWidth={3} /> : null}
      {state === "some" ? <Minus className="size-3" strokeWidth={3} /> : null}
    </span>
  )
}
