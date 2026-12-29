/**
 * 子代理身份头像：设置页列表 / 编辑预览与聊天摘要行、浮动胶囊、右侧面板共用。
 *
 * 颜色来自 8 色身份色板（`resolveSubagentColor`）：底色为 12% 透明度、图标为
 * 实色，明暗主题都保持可读；状态色仍由各处的 `SUBAGENT_STATUS_META` 表达，
 * 两者职责分开（身份 ≠ 状态）。
 */
import { Bot } from "lucide-react"
import { cn } from "cn"

import { resolveSubagentColor } from "@/lib/subagent-agents"

export function SubagentAvatar({
  name,
  color,
  size = "md",
  shape = "square",
  className,
}: {
  /** 类型名（颜色缺失时按名称 hash 兜底；内置名固定 blue / cyan） */
  name: string
  color?: string | null
  size?: "xs" | "sm" | "md" | "lg"
  shape?: "square" | "circle"
  className?: string
}) {
  const meta = resolveSubagentColor(color, name)
  const colorVar = meta.varName
  const box =
    size === "xs"
      ? "size-4 rounded-[4px]"
      : size === "sm"
        ? "size-5 rounded-md"
        : size === "md"
          ? "size-7 rounded-lg"
          : "size-9 rounded-xl"
  const icon =
    size === "xs" ? "size-2.5" : size === "sm" ? "size-3" : size === "md" ? "size-4" : "size-5"
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid shrink-0 place-items-center",
        box,
        shape === "circle" && "rounded-full",
        className
      )}
      style={{
        backgroundColor: `color-mix(in srgb, var(${colorVar}) 12%, transparent)`,
        color: `var(${colorVar})`,
      }}
    >
      <Bot className={icon} />
    </span>
  )
}
