import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const badgeVariants = cva(
  "inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-label leading-5 font-medium whitespace-nowrap [&_svg]:size-3 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        /** 轻底默认徽章 */
        default: "border-border bg-muted text-muted-foreground",
        /** 强调徽章：中性实底，不用朱砂（徽章常成组出现） */
        brand: "border-transparent bg-accent-strong text-foreground",
        /** 成功 */
        success:
          "border-status-success/40 bg-status-success/12 text-status-success",
        /** 警告 */
        warning:
          "border-status-warning/40 bg-status-warning/12 text-status-warning",
        /** 危险 */
        danger:
          "border-status-danger/40 bg-status-danger/12 text-status-danger",
        /** 信息 */
        info: "border-status-info/40 bg-status-info/12 text-status-info",
        /** 主文件夹标记（实底小徽章） */
        solid: "border-transparent bg-accent-strong-hover text-foreground",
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
