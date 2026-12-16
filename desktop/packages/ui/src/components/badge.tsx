import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const badgeVariants = cva(
  "inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-label leading-5 font-medium whitespace-nowrap [&_svg]:size-3 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        /** 轻底默认徽章 */
        default: "border-border bg-surface-tint text-text-2",
        /** 强调徽章：中性实底，不用朱砂（徽章常成组出现） */
        brand: "border-transparent bg-surface-selected text-text-1",
        /** 成功 */
        success:
          "border-[color-mix(in_srgb,var(--status-success)_40%,transparent)] bg-[color-mix(in_srgb,var(--status-success)_12%,transparent)] text-status-success",
        /** 警告 */
        warning:
          "border-[color-mix(in_srgb,var(--status-warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--status-warning)_12%,transparent)] text-status-warning",
        /** 危险 */
        danger:
          "border-[color-mix(in_srgb,var(--status-danger)_40%,transparent)] bg-[color-mix(in_srgb,var(--status-danger)_12%,transparent)] text-status-danger",
        /** 信息 */
        info: "border-[color-mix(in_srgb,var(--status-info)_40%,transparent)] bg-[color-mix(in_srgb,var(--status-info)_12%,transparent)] text-status-info",
        /** 主文件夹标记（实底小徽章） */
        solid: "border-transparent bg-surface-selected-hover text-text-1",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function Badge({
  className,
  variant,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return (
    <span
      data-slot="badge"
      data-variant={variant}
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
