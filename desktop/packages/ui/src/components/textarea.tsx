import * as React from "react"
import { cn } from "cn"

/**
 * 文本域。`variant="default"` 是内凹输入域；`variant="plain"` 只留描边，
 * 背景与尺寸由调用方决定（例如子代理续接输入要贴在侧栏底色上）。
 */
function Textarea({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<"textarea"> & {
  variant?: "default" | "plain"
}) {
  return (
    <textarea
      data-slot="textarea"
      data-variant={variant}
      // 圆角与 Input 对齐，随 --radius 缩放
      className={cn(
        "w-full text-body-sm leading-relaxed text-foreground outline-hidden placeholder:text-subtle-foreground disabled:cursor-not-allowed disabled:opacity-40 aria-invalid:border-destructive",
        variant === "default" &&
          "field-surface focus-glow resize-none rounded-lg px-3 py-2.5",
        variant === "plain" &&
          "rounded-lg border border-border bg-transparent px-3 py-2.5 focus-visible:border-input",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
