import * as React from "react"
import { cn } from "cn"
import { Popover as PopoverPrimitive } from "radix-ui"

import { Button } from "@workspace/ui/components/button"

function Popover(props: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />
}

function PopoverTrigger(
  props: React.ComponentProps<typeof PopoverPrimitive.Trigger>
) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

function PopoverClose(
  props: React.ComponentProps<typeof PopoverPrimitive.Close>
) {
  return <PopoverPrimitive.Close data-slot="popover-close" {...props} />
}

function PopoverAnchor(
  props: React.ComponentProps<typeof PopoverPrimitive.Anchor>
) {
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} />
}

/** 自绘标题栏 h-9（2.25rem）且 z-70 在弹层之上：浮层顶部至少预留 4rem，
 *  避免翻转向上时被标题栏盖住；左右 / 底部保持 12px 视口边距。 */
const DEFAULT_COLLISION_PADDING = {
  top: 64,
  right: 12,
  bottom: 12,
  left: 12,
}

function PopoverContent({
  className,
  align = "start",
  sideOffset = 10,
  collisionPadding = DEFAULT_COLLISION_PADDING,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "surface-overlay z-50 flex w-72 flex-col rounded-xl p-1.5 text-body-sm text-foreground outline-hidden",
          // Radix 定位变量：弹层高度永远不超过当前放置侧的可用空间，超限整层滚动
          // overflow-x-hidden：overflow-y 非 visible 时 x 轴会计算成 auto，
          // 内容一旦超宽就冒出横向滚动条（长文案/长路径），这里直接裁掉
          "max-h-[var(--radix-popover-content-available-height,85dvh)] overflow-y-auto overflow-x-hidden",
          "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 duration-(--duration-enter) ease-glass",
          "[&::-webkit-scrollbar]:w-1.5",
          className
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  )
}

/** 弹层内的标准选项行 */
function PopoverItem({
  className,
  active = false,
  ...props
}: React.ComponentProps<"button"> & { active?: boolean }) {
  return (
    <Button
      type="button"
      data-slot="popover-item"
      data-active={active}
      variant="menu-item"
      className={cn(
        // shrink-0：弹层内容超出 max-height 时按钮不得被压扁（min-h-8 会把 flex
        // 的自动最小高度改成固定 2rem，长说明会溢出到下一项）；交给弹层整体滚动
        "min-h-8 shrink-0",
        active
          ? "bg-accent-strong text-foreground hover:bg-accent-strong"
          : undefined,
        className
      )}
      {...props}
    />
  )
}

/** 弹层内分组标题 */
function PopoverLabel({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="popover-label"
      className={cn(
        "px-2.5 pt-1.5 pb-1 text-label font-medium tracking-[0.02em] text-subtle-foreground",
        className
      )}
      {...props}
    />
  )
}

/** 弹层内分隔线 */
function PopoverSeparator({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="popover-separator"
      className={cn("mx-1 my-1 border-t border-border", className)}
      {...props}
    />
  )
}

function PopoverHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="popover-header"
      className={cn("flex flex-col gap-1 px-1 pt-1 text-body-sm", className)}
      {...props}
    />
  )
}

function PopoverTitle({ className, ...props }: React.ComponentProps<"h2">) {
  return (
    <h2
      data-slot="popover-title"
      className={cn("font-semibold text-foreground", className)}
      {...props}
    />
  )
}

function PopoverDescription({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="popover-description"
      className={cn("text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Popover,
  PopoverAnchor,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverItem,
  PopoverLabel,
  PopoverSeparator,
  PopoverTitle,
  PopoverTrigger,
}
