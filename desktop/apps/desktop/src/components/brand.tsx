import { cn } from "cn"

import brandTask from "@/assets/brand-icons/task.svg"
import brandChecklist from "@/assets/brand-icons/checklist.svg"
import brandKnowledge from "@/assets/brand-icons/knowledge_base.svg"
import brandEchart from "@/assets/brand-icons/echart.svg"
import brandMessage from "@/assets/brand-icons/message.svg"
import brandTokens from "@/assets/brand-icons/tokens.svg"
import brandProject from "@/assets/brand-icons/project.svg"
import brandDatetime from "@/assets/brand-icons/datetime.svg"

/**
 * 品牌彩色图标注册表（iconfont 清洗产物，见 scripts/clean-icons.mjs）。
 * 保留原始彩色，仅用作项目 avatar 等点缀；功能性图标请用 lucide-react。
 */
const BRAND_ICONS = {
  task: brandTask,
  checklist: brandChecklist,
  knowledge_base: brandKnowledge,
  echart: brandEchart,
  message: brandMessage,
  tokens: brandTokens,
  project: brandProject,
  datetime: brandDatetime,
} as const

export type BrandIconId = keyof typeof BRAND_ICONS

export const brandIconIds = Object.keys(BRAND_ICONS) as BrandIconId[]

/** 彩色品牌图标（<img> 引用，不改色） */
export function BrandIcon({
  id,
  className,
  alt = "",
}: {
  id: BrandIconId
  className?: string
  alt?: string
}) {
  return (
    <img
      src={BRAND_ICONS[id]}
      alt={alt}
      aria-hidden={alt === "" ? true : undefined}
      draggable={false}
      className={cn("size-[1.125rem] shrink-0 object-contain select-none", className)}
    />
  )
}

/** 方寸阁「方火」logo（currentColor 单色，可置于任意色底上） */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      role="img"
      aria-label="方寸阁"
      className={cn("size-5 shrink-0", className)}
    >
      <rect
        x="3.8"
        y="3.8"
        width="16.4"
        height="16.4"
        rx="4.2"
        stroke="currentColor"
        strokeWidth="1.7"
      />
      <path
        fill="currentColor"
        d="M12 7 C12.3 10 13.8 11.5 17 12 C13.8 12.5 12.3 14 12 17 C11.7 14 10.2 12.5 7 12 C10.2 11.5 11.7 10 12 7 Z"
      />
    </svg>
  )
}

/**
 * 「方印」：朱砂实底的方火徽标。品牌位与 favicon 同款，
 * 是全应用唯一常驻的朱砂色块。
 */
export function BrandLogo({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground shadow-(--shadow-accent)",
        className
      )}
    >
      <BrandMark className="size-[1.0625rem]" />
    </span>
  )
}
