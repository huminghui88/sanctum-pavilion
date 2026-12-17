import * as React from "react"
import { cn } from "cn"
import { BookOpen, Bot, Paperclip, Sparkles, type LucideIcon } from "lucide-react"

import {
  entryIcon,
  isFolderHref,
  tokenizeContext,
  type ContextSegment,
} from "@/lib/composer-context"

/**
 * 内联上下文 token 的渲染物料：pill 的样式 / 图标 / 文案在此统一定义，
 * 会话气泡（React 渲染）与输入框（contenteditable 内联 pill）共用，避免两处样式漂移。
 *
 * 宽度策略：pill 固定为紧凑 chip（不随原文字数变宽）——
 * 超长文件名按「保留头尾 + 中间省略」压到固定字符数，再由 CSS truncate 兜底；
 * 完整路径放在 title 中，hover 可查看。
 */

/** pill 的最大宽度（约 11 个汉字 / 18 个西文字符），超出后省略 */
const PILL_MAX_WIDTH = "max-w-[11rem]"
/** 文件名超过该长度时做中间省略（保留扩展名）；取值保证省略后仍落在 PILL_MAX_WIDTH 内 */
const LABEL_MAX_CHARS = 20
/** pill 底色：取当前文字色的 12% */
const PILL_TINT = "bg-[color-mix(in_srgb,currentColor_12%,transparent)]"

/** pill 的基础样式（输入框与气泡共用，保证两处排版一致） */
export const PILL_CLASS = cn(
  "mx-0.5 inline-flex h-[1.45em] -translate-y-px items-center gap-1 rounded-sm px-1.5 align-middle text-body-sm font-medium whitespace-nowrap",
  PILL_MAX_WIDTH
)

/** 非文本分段（文件 / 附件 / 技能 / 知识库 / 指令） */
export type PillSegment = Exclude<ContextSegment, { type: "text" }>

/** 长文件名压缩：保留头部与扩展名，中间省略（如 knowledge-grap…tsx） */
function compactLabel(name: string, max = LABEL_MAX_CHARS): string {
  if (name.length <= max) {
    return name
  }
  const dot = name.lastIndexOf(".")
  const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : ""
  const head = name.slice(0, Math.max(4, max - ext.length - 1))
  return `${head}…${ext}`
}

export type PillMeta = {
  Icon: LucideIcon
  label: string
  title: string
  color: string
  tint: string
}

/** pill 的图标 / 展示名 / tooltip / 配色 */
export function pillMeta(segment: PillSegment): PillMeta {
  switch (segment.type) {
    case "file": {
      const { Icon, color } = entryIcon(segment.href, isFolderHref(segment.href))
      return {
        Icon,
        label: compactLabel(segment.name),
        title: segment.href,
        color,
        tint: PILL_TINT,
      }
    }
    case "attach":
      return {
        Icon: Paperclip,
        label: compactLabel(segment.name),
        title: `附件 · ${segment.name}`,
        color: "text-[var(--text-2)]",
        tint: PILL_TINT,
      }
    case "skill":
      return {
        Icon: Sparkles,
        label: segment.name,
        title: `技能 · ${segment.name}`,
        color: "text-skill",
        tint: PILL_TINT,
      }
    case "expert":
      return {
        Icon: Bot,
        label: segment.name,
        title: `专家 · ${segment.name}`,
        color: "text-[#d97757]",
        tint: PILL_TINT,
      }
    case "kb":
      return {
        Icon: BookOpen,
        label: segment.name,
        title: `知识库 · ${segment.name}`,
        color: "text-[var(--status-success)]",
        tint: PILL_TINT,
      }
    case "command":
      return {
        Icon: segment.cmd.icon,
        label: segment.cmd.name,
        title: segment.cmd.desc,
        color: "text-status-warning",
        tint: "bg-[color-mix(in_srgb,var(--status-warning)_12%,transparent)]",
      }
  }
}

/** pill 内部两段的样式：气泡（React）与输入框（DOM 拼装）共用，避免样式漂移 */
export const PILL_ICON_WRAP_CLASS = "shrink-0"
export const PILL_ICON_CLASS = "size-3.5 shrink-0"
/** min-w-0：flex 子项允许收缩，truncate 才会生效（否则标签宽度会被原文撑开） */
export const PILL_LABEL_CLASS = "min-w-0 truncate leading-none"

/** pill 内部结构（图标 + 名称）：气泡与输入框共用同一份 JSX */
export function PillContent({ segment }: { segment: PillSegment }) {
  const { Icon, label } = pillMeta(segment)
  return (
    <>
      <span className={PILL_ICON_WRAP_CLASS}>
        <Icon className={PILL_ICON_CLASS} />
      </span>
      <span className={PILL_LABEL_CLASS}>{label}</span>
    </>
  )
}

function SegmentPill({
  segment,
  onAttachClick,
}: {
  segment: PillSegment
  onAttachClick?: (id: string, name: string) => void
}) {
  const { title, color, tint } = pillMeta(segment)
  // 附件 pill 可点击（A-05：消息气泡点击预览附件库原件；输入框内不传 handler）
  const attach = segment.type === "attach" ? segment : null
  const clickable = Boolean(attach && onAttachClick)
  const open = () => {
    if (attach && onAttachClick) {
      onAttachClick(attach.id, attach.name)
    }
  }
  return (
    <span
      title={clickable ? `${title}（点击预览）` : title}
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={clickable ? open : undefined}
      onKeyDown={
        clickable
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault()
                open()
              }
            }
          : undefined
      }
      className={cn(
        PILL_CLASS,
        color,
        tint,
        clickable && "cursor-pointer hover:brightness-110"
      )}
    >
      <PillContent segment={segment} />
    </span>
  )
}

/** 将含内联 token 的文本渲染为「普通文本 + pill」序列；容器需自带 whitespace-pre-wrap */
export function ContextTokensText({
  text,
  onAttachClick,
}: {
  text: string
  /** 附件 pill 点击回调（A-05）；不传则 pill 不可点 */
  onAttachClick?: (id: string, name: string) => void
}) {
  const segments = React.useMemo(() => tokenizeContext(text), [text])
  return (
    <>
      {segments.map((segment, index) =>
        segment.type === "text" ? (
          <React.Fragment key={index}>{segment.value}</React.Fragment>
        ) : (
          <SegmentPill key={index} segment={segment} onAttachClick={onAttachClick} />
        )
      )}
    </>
  )
}
