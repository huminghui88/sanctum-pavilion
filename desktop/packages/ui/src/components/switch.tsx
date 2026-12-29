import * as React from "react"
import { cn } from "cn"
import { Switch as SwitchPrimitive } from "radix-ui"

/**
 * 开关。开启态用中性高对比（文字色轨道 + 背景色滑块）而不是强调色：
 * 设置页里开关成排出现，强调色要留给选中标记与主操作。
 */
function Switch({
  className,
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "peer inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full border border-input bg-accent-strong p-[3px] transition-[background-color,border-color] duration-(--duration-fast) ease-glass outline-hidden",
        "data-[state=checked]:border-transparent data-[state=checked]:bg-foreground",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-40",
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "pointer-events-none block size-[1.125rem] rounded-full bg-subtle-foreground transition-[translate,background-color] duration-(--duration-fast) ease-spring",
          "data-[state=checked]:translate-x-4 data-[state=checked]:bg-background"
        )}
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
