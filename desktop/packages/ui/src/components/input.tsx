import * as React from "react"
import { cn } from "cn"

/**
 * 输入框。
 *
 * - `variant="default"`：内凹输入域（field-surface + 聚焦辉光），设置页、
 *   问答、推理映射等大多数场景。
 * - `variant="plain"`：只有描边、没有内凹阴影与辉光，背景留空由调用方决定
 *   （文件搜索、浏览器地址栏、推理等级内联编辑）。
 *
 * 为什么必须用变体而不是让调用方覆盖：`field-surface` / `focus-glow` 是
 * globals.css 里的 `@utility`，不在 `cn`（tailwind-merge）的去重组里，
 * 用 `bg-*` / `shadow-none` 覆盖它结果取决于 CSS 生成顺序，不可靠。
 */
function Input({
  className,
  type,
  variant = "default",
  ...props
}: React.ComponentProps<"input"> & {
  variant?: "default" | "plain"
}) {
  return (
    <input
      type={type}
      data-slot="input"
      data-variant={variant}
      className={cn(
        "w-full min-w-0 text-body-sm text-foreground outline-hidden placeholder:text-subtle-foreground disabled:cursor-not-allowed disabled:opacity-40 aria-invalid:border-destructive",
        // 圆角与 Input / Textarea 对齐，随 --radius 缩放
        variant === "default" &&
          "field-surface focus-glow h-9 rounded-lg px-3 transition-colors",
        variant === "plain" &&
          "h-9 rounded-lg border border-border bg-transparent px-3 transition-colors focus-visible:border-input",
        className
      )}
      {...props}
    />
  )
}

export { Input }
