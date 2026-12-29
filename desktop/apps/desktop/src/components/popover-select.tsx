import { Fragment, useState } from "react"
import { ChevronDown } from "lucide-react"
import { cn } from "cn"

import { CheckIcon } from "@workspace/ui/components/check-icon"
import {
  Popover,
  PopoverContent,
  PopoverItem,
  PopoverLabel,
  PopoverTrigger,
} from "@workspace/ui/components/popover"

export type PopoverSelectOption<T extends string> = {
  value: T
  label: string
  desc?: string
  /** 分组名（相同 group 的选项归到一组；undefined = 不分组、不显示组标题） */
  group?: string
}

/** 下拉选择（设置行使用，选中后自动收起；可选按 group 渲染分组标题） */
export function PopoverSelect<T extends string>({
  value,
  options,
  onChange,
  className,
  triggerClassName,
  disabled = false,
  ariaLabel,
}: {
  value: T
  options: PopoverSelectOption<T>[]
  onChange: (value: T) => void
  className?: string
  triggerClassName?: string
  disabled?: boolean
  ariaLabel?: string
}) {
  const [open, setOpen] = useState(false)
  const current = options.find((option) => option.value === value)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={disabled}
        aria-label={ariaLabel}
        className={cn(
          "field-surface focus-glow flex h-9 min-w-[9.375rem] cursor-pointer items-center justify-between gap-2.5 rounded-lg px-3 text-body-sm text-foreground outline-hidden",
          disabled && "cursor-not-allowed opacity-50",
          triggerClassName
        )}
      >
        <span className="truncate">{current?.label ?? value}</span>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-(--duration-fast) ease-spring",
            open && "rotate-180"
          )}
        />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        // 选项较多时（如频率）限制最大高度并内滚，避免弹出层顶到窗口外。
        // 用 inline style 确保覆盖 PopoverContent 的默认 max-height。
        style={{
          maxHeight:
            "min(20rem, var(--radix-popover-content-available-height, 70dvh))",
        }}
        className={cn("w-52 overscroll-contain", className)}
      >
        {options.map((option, index) => {
          const active = option.value === value
          // 分组标题只在进入新分组时出现；无 group 的选项重置分组，
          // 避免「不配置 / 自定义」被上一组吞掉
          const group =
            option.group && option.group !== options[index - 1]?.group
              ? option.group
              : null
          return (
            <Fragment key={option.value}>
              {group ? (
                <PopoverLabel className="shrink-0 first:pt-0">{group}</PopoverLabel>
              ) : null}
              <PopoverItem
                active={active}
                onClick={() => {
                  onChange(option.value)
                  setOpen(false)
                }}
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-foreground">{option.label}</span>
                  {option.desc ? (
                    <span className="block text-label text-subtle-foreground">
                      {option.desc}
                    </span>
                  ) : null}
                </span>
                {active ? <CheckIcon /> : null}
              </PopoverItem>
            </Fragment>
          )
        })}
      </PopoverContent>
    </Popover>
  )
}
