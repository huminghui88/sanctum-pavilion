import * as React from "react"
import { cn } from "cn"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      // 圆角与 Input 对齐，随 --radius 缩放
      className={cn(
        "field-surface focus-glow w-full resize-none rounded-lg px-3 py-2.5 text-body-sm leading-relaxed text-foreground outline-none placeholder:text-subtle-foreground disabled:cursor-not-allowed disabled:opacity-40 aria-invalid:border-destructive",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
