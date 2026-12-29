import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"
import { Slot } from "radix-ui"

const buttonVariants = cva(
  "group/button relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-md border border-transparent font-semibold whitespace-nowrap transition-[background-color,border-color,color,box-shadow,scale] duration-(--duration-instant) ease-glass outline-hidden select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background active:scale-[.97] disabled:pointer-events-none disabled:opacity-40 disabled:shadow-none aria-invalid:border-destructive aria-invalid:ring-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        /** 朱砂实底：每个界面只给一个主操作 */
        default: "bg-primary text-primary-foreground shadow-(--shadow-accent) hover:bg-brand-hover",
        /** 中性描边的次要操作 */
        secondary:
          "border-input bg-muted text-foreground hover:bg-accent aria-expanded:border-subtle-foreground aria-expanded:bg-accent-strong",
        /** 透明描边：浮层与卡片里的轻量按钮 */
        outline: "border-input bg-transparent text-foreground hover:bg-accent",
        /** 幽灵按钮 */
        ghost:
          "text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground",
        /** 危险操作：胭脂实底 */
        destructive:
          "bg-destructive text-primary-foreground shadow-[inset_0_1px_0_var(--highlight-inset)] hover:bg-destructive-hover",
        link: "text-brand underline-offset-4 hover:underline",
        /** 正文里的弱化链接：不抢视觉 */
        "link-subtle":
          "text-muted-foreground underline-offset-2 hover:text-foreground hover:underline",
        /** 弹层里的菜单项：允许多行说明（基础样式的 nowrap 会让长文案撑出横向滚动条） */
        "menu-item":
          "min-h-8 w-full justify-start gap-2.5 rounded-md px-2.5 py-1.5 text-left font-normal whitespace-normal text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground",
        /** 整行可点击项：列表行、树节点、选择卡 */
        row: "w-full justify-start gap-2 rounded-md px-2 py-1.5 text-left font-normal text-foreground hover:bg-accent aria-pressed:bg-accent-strong",
        /**
         * 无语义外观的点击容器：列表行、树节点、图标热区等自带完整样式的场景。
         * 只保留 Button 的语义（type=button、disabled、focus 可及），外观全交给 className。
         */
        bare: "h-auto justify-start gap-0 rounded-none border-0 px-0 py-0 text-left font-normal text-inherit hover:bg-transparent active:scale-100 aria-expanded:bg-transparent",
        /** 自绘标题栏的窗口控制钮 */
        "window-control":
          "h-9 w-11 rounded-none text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-inset",
        /** 关闭钮：悬停露出胭脂底 */
        "window-control-close":
          "h-9 w-11 rounded-none text-muted-foreground hover:bg-status-danger/20 hover:text-status-danger focus-visible:ring-inset",
        /** chip / pill 二态切换：选中态经 aria-pressed 表达，形状由调用方覆盖 */
        chip:
          "border-transparent bg-transparent font-medium text-muted-foreground hover:bg-accent hover:text-foreground aria-pressed:border-input aria-pressed:bg-accent-strong aria-pressed:text-foreground",
      },
      size: {
        default: "h-9 gap-2 px-4 text-sm",
        /** 吸附在文字里的小按钮 */
        xs: "h-7 gap-1 rounded-md px-2.5 text-label [&_svg:not([class*='size-'])]:size-3.5",
        sm: "h-8 gap-1.5 rounded-md px-3 text-label [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-10 gap-2 rounded-md px-5 text-body",
        /** 纯文字行内按钮：不占高度 */
        inline: "h-auto gap-1 rounded-sm px-0 text-body-sm",
        icon: "size-9 rounded-lg",
        "icon-sm": "size-8 rounded-lg [&_svg:not([class*='size-'])]:size-4",
        "icon-xs": "size-7 rounded-md [&_svg:not([class*='size-'])]:size-3.5",
        "icon-2xs": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-4",
        "icon-3xs": "size-5 rounded-md [&_svg:not([class*='size-'])]:size-3",
      },
    },
    compoundVariants: [
      // 行 / 菜单项 / 窗口控制钮自带高度与内边距：压过 size 的默认值
      { variant: "row", class: "h-auto px-2 py-1.5 text-body-sm" },
      { variant: "bare", class: "h-auto px-0 py-0" },
      { variant: "menu-item", class: "h-auto px-2.5 py-1.5 text-body-sm" },
      { variant: "window-control", class: "h-9 px-0" },
      { variant: "window-control-close", class: "h-9 px-0" },
      { variant: "chip", class: "h-7 gap-1.5 px-2.5 text-caption" },
    ],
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
  type,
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
      // 非提交场景一律 button：默认 type 在表单里会触发提交
      type={asChild ? undefined : (type ?? "button")}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
