import * as React from "react"
import { cn } from "cn"

/**
 * 输入框。默认形态是「内凹输入域」（field-surface + 聚焦辉光），
 * 与设置页、搜索框、地址栏一致。
 *
 * variant="inline"：无边框、无底色、高度随文字——用于原地改名等
 * 「输入框即文字」的场景（推理等级、档位值编辑）。
 */
function Input({
  className,
  type,
  variant = "default",
  ...props
}: React.ComponentProps<"input"> & {
  variant?: "default" | "inline"
}) {
  return (
    <input
      type={type}
      data-slot="input"
      data-variant={variant}
      className={cn(
        "w-full min-w-0 text-body-sm text-foreground outline-none placeholder:text-subtle-foreground disabled:cursor-not-allowed disabled:opacity-40 aria-invalid:border-destructive",
        // 圆角与 Input / Textarea 对齐，随 --radius 缩放
        variant === "default" &&
          "field-surface focus-glow h-9 rounded-lg px-3 transition-colors",
        variant === "inline" && "h-auto rounded-sm border-none bg-transparent p-0",
        className
      )}
      {...props}
    />
  )
}

export { Input }
