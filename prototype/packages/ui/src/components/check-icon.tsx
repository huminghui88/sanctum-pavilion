import { Check } from "lucide-react"

import { cn } from "cn"

/** 选中项的对勾（朱砂）：弹层、下拉、选择列表共用 */
export function CheckIcon({ className }: { className?: string }) {
  return (
    <Check
      aria-hidden="true"
      strokeWidth={2.5}
      className={cn("size-4 shrink-0 text-accent", className)}
    />
  )
}
