import * as React from "react"
import { cn } from "cn"

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      // 默认尺寸 / 圆角随 --radius 缩放；特殊场景经 className 覆盖
      className={cn(
        "field-surface focus-glow h-9 w-full min-w-0 rounded-lg px-3 text-body-sm text-text-1 outline-none placeholder:text-text-placeholder disabled:cursor-not-allowed disabled:opacity-40",
        className
      )}
      {...props}
    />
  )
}

export { Input }
