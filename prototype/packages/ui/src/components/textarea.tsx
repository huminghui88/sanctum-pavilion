import * as React from "react"
import { cn } from "cn"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      // 圆角与 Input 对齐，随 --radius 缩放
      className={cn(
        "field-surface focus-glow w-full rounded-lg px-3 py-2.5 text-body-sm leading-relaxed text-text-1 outline-none resize-none placeholder:text-text-placeholder disabled:cursor-not-allowed disabled:opacity-40",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
