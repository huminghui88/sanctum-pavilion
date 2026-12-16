import { useState } from "react"
import { ChevronDown } from "lucide-react"
import { cn } from "cn"

import { CheckIcon } from "@workspace/ui/components/check-icon"
import {
  Popover,
  PopoverContent,
  PopoverItem,
  PopoverTrigger,
} from "@workspace/ui/components/popover"

export type PopoverSelectOption<T extends string> = {
  value: T
  label: string
  desc?: string
}

/** 下拉选择（设置行使用，选中后自动收起） */
export function PopoverSelect<T extends string>({
  value,
  options,
  onChange,
  className,
  triggerClassName,
}: {
  value: T
  options: PopoverSelectOption<T>[]
  onChange: (value: T) => void
  className?: string
  triggerClassName?: string
}) {
  const [open, setOpen] = useState(false)
  const current = options.find((option) => option.value === value)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={cn(
          "field-surface focus-glow flex h-9 min-w-[9.375rem] cursor-pointer items-center justify-between gap-2.5 rounded-lg px-3 text-body-sm text-text-1 outline-none",
          triggerClassName
        )}
      >
        <span className="truncate">{current?.label ?? value}</span>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-text-3 transition-transform duration-(--duration-fast) ease-spring",
            open && "rotate-180"
          )}
        />
      </PopoverTrigger>
      <PopoverContent align="end" className={cn("w-52", className)}>
        {options.map((option) => {
          const active = option.value === value
          return (
            <PopoverItem
              key={option.value}
              active={active}
              onClick={() => {
                onChange(option.value)
                setOpen(false)
              }}
            >
              <span className="min-w-0 flex-1">
                <span className="block text-text-1">{option.label}</span>
                {option.desc ? (
                  <span className="block text-label text-text-3">
                    {option.desc}
                  </span>
                ) : null}
              </span>
              {active ? <CheckIcon /> : null}
            </PopoverItem>
          )
        })}
      </PopoverContent>
    </Popover>
  )
}
