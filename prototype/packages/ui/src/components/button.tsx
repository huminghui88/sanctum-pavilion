import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"
import { Slot } from "radix-ui"

const buttonVariants = cva(
  "group/button relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-md border border-transparent font-semibold whitespace-nowrap transition-[background-color,border-color,color,box-shadow,scale] duration-(--duration-instant) ease-glass outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background active:scale-[.97] disabled:pointer-events-none disabled:opacity-40 disabled:shadow-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        /** 朱砂实底：每个界面只给一个主操作 */
        default:
          "bg-accent-fill text-on-accent shadow-(--shadow-accent) hover:bg-accent-hover",
        /** 中性描边的次要操作 */
        secondary:
          "border-border-strong bg-surface-tint text-text-1 hover:bg-surface-hover aria-expanded:border-text-3 aria-expanded:bg-surface-selected",
        /** 幽灵按钮 */
        ghost:
          "text-text-2 hover:bg-surface-hover hover:text-text-1 aria-expanded:bg-surface-hover aria-expanded:text-text-1",
        /** 危险操作：胭脂实底 */
        destructive:
          "bg-danger-fill text-on-accent shadow-[inset_0_1px_0_rgba(255,255,255,.18)] hover:brightness-110",
        link: "text-accent underline-offset-4 hover:underline",
      },
      size: {
        default: "h-9 gap-2 px-4 text-sm",
        sm: "h-8 gap-1.5 px-3 text-label [&_svg:not([class*='size-'])]:size-3.5",
        xs: "h-7 gap-1 px-2.5 text-label [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-10 gap-2 px-5 text-body",
        icon: "size-9 rounded-lg",
        "icon-sm": "size-8 rounded-lg [&_svg:not([class*='size-'])]:size-4",
        "icon-xs": "size-7 rounded-md [&_svg:not([class*='size-'])]:size-3.5",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
