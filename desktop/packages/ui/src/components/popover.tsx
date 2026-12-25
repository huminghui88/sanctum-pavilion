import * as React from "react"
import { cn } from "cn"
import { Popover as PopoverPrimitive } from "radix-ui"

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
          "surface-overlay z-50 flex w-72 flex-col rounded-xl p-1.5 text-body-sm text-text-1 outline-none",
          // Radix 定位变量：弹层高度永远不超过当前放置侧的可用空间，超限整层滚动
          "max-h-[var(--radix-popover-content-available-height,85dvh)] overflow-y-auto",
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
    <button
      type="button"
      data-slot="popover-item"
      data-active={active}
      className={cn(
        // shrink-0：弹层内容超出 max-height 时按钮不得被压扁（min-h-8 会把 flex
        // 的自动最小高度改成固定 2rem，长说明会溢出到下一项）；交给弹层整体滚动
        "flex min-h-8 w-full shrink-0 cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-body-sm transition-colors duration-(--duration-instant) ease-glass outline-none disabled:cursor-not-allowed disabled:opacity-40",
        "hover:bg-surface-hover focus-visible:bg-surface-hover",
        active ? "bg-surface-selected text-text-1" : "text-text-2",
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
        "px-2.5 pt-1.5 pb-1 text-label font-medium tracking-[0.02em] text-text-3",
        className
      )}
      {...props}
    />
  )
}

/** 弹层内分隔线 */
function PopoverSeparator({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="popover-separator"
      className={cn("mx-1 my-1 border-t border-border", className)}
      {...props}
    />
  )
}

export {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverItem,
  PopoverLabel,
  PopoverSeparator,
  PopoverTrigger,
}
