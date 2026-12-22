import * as React from "react"
import { cn } from "cn"
import { getCurrentWebview } from "@tauri-apps/api/webview"
import {
  ArrowUp,
  BookOpen,
  Bot,
  ChevronLeft,
  ChevronRight,
  Paperclip,
  Plus,
  Scissors,
  Sparkles,
  Square,
  Zap,
  type LucideIcon,
} from "lucide-react"

import { CheckSquare } from "@/components/check-box"

import { Button } from "@workspace/ui/components/button"
import {
  Popover,
  PopoverContent,
  PopoverItem,
  PopoverLabel,
  PopoverSeparator,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { Switch } from "@workspace/ui/components/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@workspace/ui/components/tooltip"
import { useToast } from "@/components/toast"
import { createLocalMessage } from "@/lib/chat-service"
import {
  buildContextToken,
  detectTrigger,
  entryIcon,
  EXEC_COMMANDS,
  parseContextTokens,
  rankProjectFiles,
  removeContextToken,
  useProjectFiles,
  type ComposerTrigger,
} from "@/lib/composer-context"
import { DEFAULT_COMPACT_THRESHOLD } from "@/lib/context-usage"
import { formatTokensCompact } from "@/lib/format"
import { readStored } from "@/lib/local-store"
import {
  needsVisionAttachment,
  splitAttachmentsByVision,
  visionAttachmentReason,
} from "@/lib/attach-policy"
import { useSelectedModel, useWorkbench } from "@/lib/store"
import { attachImport, pickAttachments } from "@/lib/tauri"
import { useKnowledgeBases } from "@/lib/use-knowledge"
import {
  supportsImageInput,
  type AttachmentMeta,
  type ContextUsageInfo,
  type Expert,
  type MessageContextRef,
  type Skill,
} from "@/lib/types"
import { ComposerEditor, type ComposerEditorHandle } from "./composer-editor"
import { ProjectPickerTrigger } from "./project-picker"
import { ModePicker } from "./mode-picker"
import { ModelPicker } from "./model-picker"

/** 输入区最大高度（px，约 7 行），超出后内部滚动 */
const MAX_EDITOR_HEIGHT = 168

/** 上下文环形进度（真实数据）：ratio 决定弧长与颜色（>70% 赭黄、超过自动压缩阈值胭脂） */
function ContextRing({ ratio, threshold }: { ratio: number; threshold: number }) {
  const clamped = Math.max(0, Math.min(1, ratio))
  const circumference = 2 * Math.PI * 6
  const color =
    clamped > threshold
      ? "var(--status-danger)"
      : clamped > 0.7
        ? "var(--status-warning)"
        : "var(--text-3)"
  return (
    <svg viewBox="0 0 16 16" className="size-3.5 -rotate-90" aria-hidden="true">
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="var(--border-strong)"
          strokeWidth="2.5"
        />
      <circle
        cx="8"
        cy="8"
        r="6"
        fill="none"
        stroke={color}
        strokeWidth="2.5"
        strokeDasharray={`${circumference * clamped} ${circumference}`}
        strokeLinecap="round"
        className="transition-[stroke-dasharray] duration-500"
      />
    </svg>
  )
}

/**
 * 上下文用量 chip：环形进度 + 百分比，点击显示明细。
 * 明细里可手动压缩上下文、开关「达到阈值自动压缩」（会话页传入回调时显示）。
 */
function ContextUsageChip({
  contextInfo,
  thresholdRatio = DEFAULT_COMPACT_THRESHOLD,
  onCompact,
  autoCompact = true,
  onAutoCompactChange,
}: {
  contextInfo: ContextUsageInfo
  /** 自动压缩阈值（扣减式窗口比例，会话页按模型窗口与输出预留算出） */
  thresholdRatio?: number
  onCompact?: () => void
  autoCompact?: boolean
  onAutoCompactChange?: (next: boolean) => void
}) {
  const ratio = Math.min(1, Math.max(0, contextInfo.used / contextInfo.total))
  const percent = Math.round(ratio * 100)
  const approxMark = contextInfo.approx ? "~" : ""
  const thresholdPercent = Math.round(thresholdRatio * 100)
  const remaining = Math.max(0, contextInfo.total - contextInfo.used)
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`上下文已用 ${percent}%，查看明细`}
          className="flex h-7 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-label font-medium text-text-2 outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-surface-hover hover:text-text-1 aria-expanded:bg-surface-hover"
        >
          <ContextRing ratio={ratio} threshold={thresholdRatio} />
          {approxMark}
          {percent}%
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72">
        <div className="flex items-center justify-between gap-4 px-1">
          <span className="text-body-sm font-semibold text-text-1">
            上下文已用 {approxMark}
            {percent}%
          </span>
          <span className="text-label font-medium text-text-2">
            {approxMark}
            {formatTokensCompact(contextInfo.used)} / {formatTokensCompact(contextInfo.total)}
          </span>
        </div>
        {/* 进度条：末尾的竖线标记自动压缩阈值 */}
        <div className="relative mx-1 mt-2 h-1.5 rounded-full bg-surface-tint">
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-500",
              ratio > thresholdRatio
                ? "bg-status-danger"
                : ratio > 0.7
                  ? "bg-status-warning"
                  : "bg-text-2"
            )}
            style={{ width: `${percent}%` }}
          />
          <span
            aria-hidden="true"
            className="absolute -inset-y-1 w-px bg-text-3 opacity-70"
            style={{ left: `${thresholdPercent}%` }}
          />
        </div>
        <div className="mt-1.5 flex items-center justify-between px-1 text-label text-text-3">
          <span>自动压缩阈值 {thresholdPercent}%</span>
          <span>
            剩余 {formatTokensCompact(remaining)} tok
          </span>
        </div>
        <div className="mt-2 flex flex-col gap-0.5 px-1 text-label">
          <div className="flex items-center justify-between py-0.5">
            <span className="text-text-3">消息正文</span>
            <span className="font-medium text-text-1">
              {formatTokensCompact(contextInfo.messageTokens)} tok
            </span>
          </div>
          <div className="flex items-center justify-between py-0.5">
            {/* 总量与消息正文之差：系统提示、工具定义与工作过程中的工具往返
                （读入的文件内容 / 写入的完整内容 / 命令输出都在后端请求历史里） */}
            <span className="text-text-3">工作过程与系统提示</span>
            <span className="font-medium text-text-1">
              {formatTokensCompact(
                Math.max(0, contextInfo.used - contextInfo.messageTokens)
              )}{" "}
              tok
            </span>
          </div>
          <div className="flex items-center justify-between py-0.5">
            <span className="text-text-3">上下文窗口</span>
            <span className="font-medium text-text-1">
              {formatTokensCompact(contextInfo.total)} tok
            </span>
          </div>
          <div className="flex items-center justify-between py-0.5">
            <span className="text-text-3">剩余余量</span>
            <span className="font-medium text-text-1">
              {formatTokensCompact(remaining)} tok
            </span>
          </div>
        </div>
        {onCompact || onAutoCompactChange ? <PopoverSeparator /> : null}
        {onCompact ? (
          <PopoverItem onClick={onCompact} aria-label="压缩上下文">
            <Scissors className="size-4 text-text-2" />
            压缩上下文
            <span className="ml-auto text-label font-normal text-text-3">
              按预算保留最近轮次
            </span>
          </PopoverItem>
        ) : null}
        {onAutoCompactChange ? (
          <div className="flex items-center gap-2.5 rounded-md px-2.5 py-1.5">
            <Zap className="size-4 shrink-0 text-status-warning" />
            <span className="min-w-0 flex-1 text-body-sm text-text-2">
              达到 {thresholdPercent}% 自动压缩
            </span>
            <Switch
              checked={autoCompact}
              onCheckedChange={onAutoCompactChange}
              aria-label={`达到 ${thresholdPercent}% 自动压缩上下文`}
            />
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

/** 上下文引用在文本中的 token 键（用于「+」菜单勾选态比对） */
const refKey = (ref: MessageContextRef) => `${ref.kind}:${ref.id ?? ref.name}`

/** 可引用的技能（已启用且有 SKILL.md 正文——与会话轮首装配同口径，选中必可 load_skill） */
type SkillOption = { id: string; name: string; description: string }

function useComposerSkills(): SkillOption[] {
  // 技能列表持久化在 SQLite kv（async 读取）；设置浮层关闭后重新拉取，
  // 保证在设置页里的导入 / 启停立即反映到 @ 列表与「+」菜单
  const settingsSection = useWorkbench().settingsSection
  const [options, setOptions] = React.useState<SkillOption[]>([])
  React.useEffect(() => {
    let alive = true
    void readStored("fangcun-skills").then((stored) => {
      if (!alive) {
        return
      }
      const installed = Array.isArray(stored)
        ? (stored as Skill[])
            .filter((skill) => skill.enabled && skill.content)
            .map((skill) => ({
              id: skill.id,
              name: skill.name,
              description: skill.description,
            }))
        : []
      setOptions(installed)
    })
    return () => {
      alive = false
    }
  }, [settingsSection])
  return options
}

/* 「+」菜单与 / 面板共用的专家候选（A-03：与技能同一入口范式，选中写入
 * [name](expert:id) token，token 随消息进入本轮上下文；单条消息只保留一个专家） */
type ExpertOption = { id: string; name: string; desc: string }

function useComposerExperts(): ExpertOption[] {
  // 专家列表持久化在 SQLite kv（async 读取）；设置浮层关闭后重新拉取，
  // 保证设置页的增删改立即反映到 / 面板与「+」菜单
  const settingsSection = useWorkbench().settingsSection
  const [options, setOptions] = React.useState<ExpertOption[]>([])
  React.useEffect(() => {
    let alive = true
    void readStored("fangcun-experts").then((stored) => {
      if (!alive) {
        return
      }
      setOptions(
        Array.isArray(stored)
          ? (stored as Expert[]).map((expert) => ({
              id: expert.id,
              name: expert.name,
              desc: expert.desc,
            }))
          : []
      )
    })
    return () => {
      alive = false
    }
  }, [settingsSection])
  return options
}

/* ============ + 附加菜单（L2 玻璃面板；技能 / 专家 / 知识库为二级视图） ============ */

function AddMenu({
  skills,
  experts,
  bases,
  refs,
  onToggleRef,
  onToggleExpert,
  onPickAttachment,
  onManage,
}: {
  skills: SkillOption[]
  experts: ExpertOption[]
  bases: { id: string; name: string; desc: string }[]
  refs: MessageContextRef[]
  onToggleRef: (ref: MessageContextRef) => void
  /** 专家单选：已选同一条 = 取消；已选其他条 = 原位替换 */
  onToggleExpert: (ref: MessageContextRef) => void
  onPickAttachment: () => void
  /** 直达对应设置分区（技能 / 专家 / 知识库管理页） */
  onManage: (kind: "skill" | "expert" | "kb") => void
}) {
  const [view, setView] = React.useState<"root" | "skill" | "expert" | "kb">("root")
  const has = (ref: MessageContextRef) => refs.some((item) => refKey(item) === refKey(ref))

  if (view === "root") {
    return (
      <>
        <PopoverLabel>添加上下文</PopoverLabel>
        <PopoverItem onClick={onPickAttachment}>
          <Paperclip className="size-4 text-text-2" />
          附件
          <span className="ml-auto text-label font-normal text-text-3">
            文本 / 图片 / 文档
          </span>
        </PopoverItem>
        <PopoverItem onClick={() => setView("skill")}>
          <Sparkles className="size-4 text-skill" />
          技能
          <ChevronRight className="ml-auto size-3.5 text-text-3" />
        </PopoverItem>
        <PopoverItem onClick={() => setView("expert")}>
          <Bot className="size-4 text-[#d97757]" />
          专家
          <ChevronRight className="ml-auto size-3.5 text-text-3" />
        </PopoverItem>
        <PopoverItem onClick={() => setView("kb")}>
          <BookOpen className="size-4 text-status-success" />
          知识库
          <ChevronRight className="ml-auto size-3.5 text-text-3" />
        </PopoverItem>
      </>
    )
  }

  const viewTitle = view === "skill" ? "技能" : view === "expert" ? "专家" : "知识库"
  const list = (
    view === "skill"
      ? skills.map((skill) => ({
          id: skill.id,
          name: skill.name,
          desc: skill.description,
          ref: { kind: "skill" as const, name: skill.name, id: skill.id, desc: skill.description },
        }))
      : view === "expert"
        ? experts.map((expert) => ({
            id: expert.id,
            name: expert.name,
            desc: expert.desc,
            ref: { kind: "expert" as const, name: expert.name, id: expert.id, desc: expert.desc },
          }))
        : bases.map((base) => ({
            id: base.id,
            name: base.name,
            desc: base.desc,
            ref: { kind: "kb" as const, name: base.name, id: base.id, desc: base.desc },
          }))
  ) as { id: string; name: string; desc: string; ref: MessageContextRef }[]

  return (
    <>
      <div className="flex items-center gap-1 px-0.5 py-1">
        <button
          type="button"
          aria-label="返回附加菜单"
          onClick={() => setView("root")}
          className="grid size-6 cursor-pointer place-items-center rounded-md text-text-2 transition-colors duration-(--duration-instant) ease-glass hover:bg-surface-hover hover:text-text-1"
        >
          <ChevronLeft className="size-4" />
        </button>
        <span className="text-body-sm font-semibold text-text-1">
          {viewTitle}
        </span>
        <span className="ml-auto pr-1 text-label text-text-3">
          {view === "expert" ? "单选" : "可多选"}
        </span>
      </div>
      {/* 列表不可控（技能 / 专家 / 知识库数量）：限高内滚，避免弹层自然高度超出可用空间后定位偏移 */}
      <div className="max-h-[15rem] min-h-0 overflow-y-auto">
        <div className="flex flex-col gap-0.5">
          {list.length === 0 ? (
            <p className="px-2.5 py-4 text-label leading-relaxed text-text-3">
              {view === "skill"
                ? "还没有已启用的技能，可在 设置 → 扩展 → 技能 安装"
                : view === "expert"
                  ? "还没有专家，可在 设置 → 扩展 → 专家 创建"
                  : "还没有知识库，可在 设置 → 知识大脑 创建"}
            </p>
          ) : (
            list.map((item) => {
              const checked = has(item.ref)
              return (
                <PopoverItem
                  key={item.id}
                  role="checkbox"
                  aria-checked={checked}
                  aria-label={`引用${viewTitle} ${item.name}`}
                  onClick={() =>
                    view === "expert" ? onToggleExpert(item.ref) : onToggleRef(item.ref)
                  }
                >
                  <CheckSquare state={checked ? "all" : "none"} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-left text-text-1">
                      {item.name}
                    </span>
                    {item.desc ? (
                      <span className="block truncate text-left text-label text-text-3">
                        {item.desc}
                      </span>
                    ) : null}
                  </span>
                </PopoverItem>
              )
            })
          )}
        </div>
      </div>
      <PopoverSeparator />
      <PopoverItem onClick={() => onManage(view)}>
        {view === "skill" ? (
          <Sparkles className="size-4 text-text-2" />
        ) : view === "expert" ? (
          <Bot className="size-4 text-text-2" />
        ) : (
          <BookOpen className="size-4 text-text-2" />
        )}
        {view === "skill"
          ? "管理技能…"
          : view === "expert"
            ? "管理专家…"
            : "管理知识库…"}
      </PopoverItem>
    </>
  )
}

/* ============ @ / / 触发浮层（锚定输入区上方的轻量列表） ============ */

type TriggerItem = {
  key: string
  /** 分组标题；空串表示无分组头 */
  group: string
  Icon: LucideIcon
  color: string
  title: string
  subtitle?: string
  ref: MessageContextRef
}

function TriggerPanel({
  trigger,
  items,
  activeIndex,
  projectState,
  onHover,
  onPick,
}: {
  trigger: ComposerTrigger
  items: TriggerItem[]
  activeIndex: number
  /** @ 空态细分：未关联项目 / 项目未绑定文件夹 / 就绪（真实扫描结果） */
  projectState: "none" | "no-folders" | "ready"
  onHover: (index: number) => void
  onPick: (item: TriggerItem) => void
}) {
  const listRef = React.useRef<HTMLDivElement>(null)
  // 键盘导航时把当前项滚动进视口
  React.useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
    el?.scrollIntoView({ block: "nearest" })
  }, [activeIndex, items.length])

  return (
    <div
      // data-mention-panel：供会话页 Esc 停止生成判定「有浮层打开」时避让
      data-mention-panel="true"
      role="listbox"
      aria-label={trigger.kind === "@" ? "选择项目文件" : "选择技能、专家与指令"}
      className="surface-overlay absolute bottom-[calc(100%+8px)] left-0 z-50 flex max-h-[16.5rem] w-[21rem] flex-col overflow-hidden rounded-xl p-1.5 text-body-sm animate-in fade-in-0 zoom-in-95 slide-in-from-bottom-2 duration-(--duration-enter) ease-glass"
    >
      <div className="flex shrink-0 items-center gap-1.5 px-2.5 pt-1 pb-0.5 text-label font-medium text-text-3">
        {trigger.kind === "@" ? (
          <>
            <Paperclip className="size-3.5" />
            引用项目文件
            {projectState === "ready" ? null : (
              <span className="ml-auto">
                {projectState === "none" ? "未关联项目" : "未绑定文件夹"}
              </span>
            )}
          </>
        ) : (
          <>
            <Sparkles className="size-3.5" />
            技能、专家与执行指令
          </>
        )}
      </div>
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto">
        {items.length === 0 ? (
          <p className="px-2.5 py-5 text-center text-label leading-relaxed text-text-3">
            {trigger.kind === "@"
              ? projectState === "none"
                ? "先在上方选择项目，再输入 @ 引用项目文件"
                : projectState === "no-folders"
                  ? "该项目还未绑定源文件夹，可在项目编辑中添加"
                  : "没有匹配的文件"
              : "没有匹配的技能、专家或指令"}
          </p>
        ) : (
          items.map((item, index) => {
            const showGroup = item.group && (index === 0 || items[index - 1].group !== item.group)
            return (
              <React.Fragment key={item.key}>
                {showGroup ? <PopoverLabel>{item.group}</PopoverLabel> : null}
                <PopoverItem
                  data-index={index}
                  role="option"
                  aria-selected={index === activeIndex}
                  active={index === activeIndex}
                  // mousedown 阻止默认：点击时不抢走 textarea 焦点（否则 onBlur 会先收起
                  // 浮层，click 落在已卸载的节点上，鼠标点选失效）。放在选项上而非整个
                  // 面板上，避免影响列表滚动条的拖拽。
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => onHover(index)}
                  onClick={() => onPick(item)}
                >
                  <item.Icon className={cn("size-4 shrink-0", item.color)} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-left text-text-1">
                      {item.title}
                    </span>
                    {item.subtitle ? (
                      <span className="block truncate text-left text-label text-text-3">
                        {item.subtitle}
                      </span>
                    ) : null}
                  </span>
                </PopoverItem>
              </React.Fragment>
            )
          })
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2 px-2.5 pb-0.5 pt-1.5 text-caption text-text-3">
        <span><kbd className="kbd">↑↓</kbd> 选择</span>
        <span><kbd className="kbd">Enter</kbd> 确认</span>
        <span>点击选择</span>
        <span className="ml-auto"><kbd className="kbd">Esc</kbd> 收起</span>
      </div>
    </div>
  )
}

export type ComposerHandle = {
  /** 开启草稿会话：清空输入并聚焦 */
  startDraft: () => void
  /** 把既有文本填回输入框；可同时注入附件元数据（B-18 编辑历史提问回填） */
  setDraft: (text: string, attachments?: AttachmentMeta[]) => void
}

/** 会话页发送时附带的本轮选项 */
export type ComposerSendOptions = {
  /** 本轮显式引用的知识库 id（「+」菜单 / [name](kb:id) token）；项目关联的知识库由 ChatView 隐式自动检索 */
  knowledgeBaseIds: string[]
  /** 本轮附带的上下文引用（附件 / 文件 / 技能 / 指令 / 知识库） */
  refs: MessageContextRef[]
  /**
   * 发送通道（B-04）：生成中发送时为 queue（本轮结束后执行）或 guide
   * （追加强调，注入当前轮下一个模型步）；空闲发送时省略（立即开新轮）
   */
  delivery?: "queue" | "guide"
}

export const Composer = React.forwardRef<ComposerHandle, {
  onCreateProject: () => void
  /** 外部接管发送（会话页模式）；不传则为主页模式：发送即创建任务 */
  onSend?: (text: string, options: ComposerSendOptions) => void
  /** 会话模式的项目 id（@ 文件列表来源）；不传则取 composer.projectId（主页草稿态） */
  projectId?: string | null
  /** 生成中：发送钮切换为停止，Enter 不再发送 */
  busy?: boolean
  onStop?: () => void
  /** 上下文用量（会话页传入，渲染真实数据的环形进度） */
  contextInfo?: ContextUsageInfo | null
  /** 自动压缩阈值（扣减式窗口比例；会话页按模型窗口与输出预留算出） */
  thresholdRatio?: number
  /** 手动压缩上下文（会话页传入；无压缩空间时由调用方提示） */
  onCompactContext?: () => void
  /** 达到阈值自动压缩开关（会话页传入） */
  autoCompact?: boolean
  onAutoCompactChange?: (next: boolean) => void
}>(function Composer(
  {
    onCreateProject,
    onSend,
    projectId = null,
    busy = false,
    onStop,
    contextInfo = null,
    thresholdRatio = DEFAULT_COMPACT_THRESHOLD,
    onCompactContext,
    autoCompact = true,
    onAutoCompactChange,
  },
  ref
) {
  const { composer, projects, createSession, selectSession, openSettings } = useWorkbench()
  const { model: selectedModel } = useSelectedModel()
  const { toast } = useToast()
  const [value, setValue] = React.useState("")
  /** 附件导入元数据（id → 名称 / 大小 / 类别；token 只带 id，发送时补 size） */
  const [attachmentMeta, setAttachmentMeta] = React.useState<
    Record<string, AttachmentMeta>
  >({})
  /** 文件拖拽悬停在输入卡片上（Tauri 原生拖拽事件；松开即导入附件） */
  const [dragActive, setDragActive] = React.useState(false)

  /** 引用以 token 原文留在输入文本中；发送时解析入库。
   *  附件（A-05）按 id 从本会话的导入元数据补 size（上下文估算与展示用） */
  const refs = React.useMemo(
    () =>
      parseContextTokens(value).map((ref) => {
        if (ref.kind !== "attach" || !ref.id) {
          return ref
        }
        const meta = attachmentMeta[ref.id]
        return meta ? { ...ref, size: meta.size } : ref
      }),
    [value, attachmentMeta]
  )
  /** @ / / 触发状态（触发符位置与检索词）与浮层键盘焦点 */
  const [trigger, setTrigger] = React.useState<ComposerTrigger | null>(null)
  const [triggerIndex, setTriggerIndex] = React.useState(0)
  /** 上一次已知的光标偏移：Esc 收起浮层后 keyup / select 会再回调一次，
   * 光标没动就不再重新解析，否则浮层会被立刻重新打开 */
  const lastCaretRef = React.useRef(-1)
  /** 「+」菜单开合（旋转加号图标） */
  const [addOpen, setAddOpen] = React.useState(false)
  const cardRef = React.useRef<HTMLDivElement>(null)
  const editorRef = React.useRef<ComposerEditorHandle>(null)

  const skills = useComposerSkills()
  const experts = useComposerExperts()
  const [knowledgeBaseList] = useKnowledgeBases()

  /** @ 列表数据源：会话模式取会话项目，主页草稿态取 composer 关联项目；
   *  真实工作区扫描（fs_list_files），未关联项目为空 */
  const activeProjectId = projectId ?? composer.projectId
  const activeProject = activeProjectId
    ? (projects.find((item) => item.id === activeProjectId) ?? null)
    : null
  const projectFiles = useProjectFiles(activeProject)

  /** 在光标处插入 token 原文（可附带替换 [from, caret) 区间）。
   * focus=false 时不抢焦点：「+」菜单里连续勾选多项时保持弹层打开。 */
  const insertToken = (token: string, from?: number, options?: { focus?: boolean }) => {
    const editor = editorRef.current
    const caret = editor?.getCaret() ?? value.length
    editor?.insert(token, { from: from ?? caret, to: caret, focus: options?.focus })
  }

  /** 「+」菜单勾选切换：加入 = 光标处插入 token；取消 = 移除首个 token */
  const toggleRef = (ref: MessageContextRef) => {
    const token = buildContextToken(ref)
    if (refs.some((item) => refKey(item) === refKey(ref))) {
      // 整体重写内容（contenteditable 的内容只能由编辑器自身更新）
      editorRef.current?.insert(removeContextToken(value, token), {
        from: 0,
        to: value.length,
        focus: false,
      })
    } else {
      insertToken(`${token} `, undefined, { focus: false })
    }
  }

  /** 「+」菜单专家单选：同一条 = 取消（移除 token）；其他条 = 原位替换；无 = 光标处插入 */
  const toggleExpert = (ref: MessageContextRef) => {
    const current = refs.find((item) => item.kind === "expert")
    if (current && refKey(current) === refKey(ref)) {
      toggleRef(ref)
      return
    }
    const token = `${buildContextToken(ref)} `
    if (current) {
      const oldToken = buildContextToken(current)
      const at = value.indexOf(oldToken)
      if (at >= 0) {
        editorRef.current?.insert("", { from: at, to: at + oldToken.length, focus: false })
        editorRef.current?.insert(token, { from: at, focus: false })
        return
      }
    }
    insertToken(token, undefined, { focus: false })
  }

  /** 附件导入（A-05）：材料化到附件库 → 记录元数据 → 光标处插入 token。
   *  逐条失败给 toast（同批成功的照常插入）。
   *  会话模型是文本模型时图片 / PDF 直接拒收（这些附件只能靠视觉转写），不发往后端。 */
  const addAttachments = async (paths: string[]) => {
    if (paths.length === 0) {
      return
    }
    const gate = splitAttachmentsByVision(
      paths,
      supportsImageInput(selectedModel),
      selectedModel?.modelId ?? ""
    )
    if (gate.rejected.length > 0) {
      toast(
        "warning",
        "部分附件未添加",
        gate.rejected.map((item) => `${item.name}：${item.reason}`).join("；")
      )
    }
    if (gate.allowed.length === 0) {
      return
    }
    try {
      const result = await attachImport(gate.allowed)
      if (result.errors.length > 0) {
        toast(
          "warning",
          "部分附件未添加",
          result.errors.map((item) => `${item.name}：${item.reason}`).join("；")
        )
      }
      if (result.attachments.length === 0) {
        return
      }
      setAttachmentMeta((prev) => {
        const next = { ...prev }
        for (const meta of result.attachments) {
          next[meta.id] = meta
        }
        return next
      })
      for (const meta of result.attachments) {
        insertToken(`[${meta.name}](attach:${meta.id}) `)
      }
    } catch (error) {
      toast(
        "danger",
        "附件添加失败",
        error instanceof Error ? error.message : "未知错误"
      )
    }
  }
  /** 拖拽事件监听在挂载时注册一次：经 ref 调最新闭包里的 addAttachments */
  const addAttachmentsRef = React.useRef(addAttachments)
  React.useEffect(() => {
    addAttachmentsRef.current = addAttachments
  })

  /** 附件入口：原生对话框多选 → 导入（文本模型下对话框不提供图片过滤器） */
  const pickAttachmentFiles = () => {
    void pickAttachments(supportsImageInput(selectedModel))
      .then((paths) => {
        if (paths && paths.length > 0) {
          void addAttachments(paths)
        }
      })
      .catch((error: unknown) => {
        toast(
          "danger",
          "附件选择失败",
          error instanceof Error ? error.message : "未知错误"
        )
      })
  }

  /** 文件拖入（Tauri 原生拖拽）：落在输入卡片内才作为附件导入（松开即添加）。
   *  Windows 下 HTML5 drop 拿不到文件路径，必须走 onDragDropEvent。 */
  React.useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | null = null
    const insideCard = (position: { x: number; y: number } | undefined) => {
      const el = cardRef.current
      if (!el || !position) {
        return false
      }
      const scale = window.devicePixelRatio || 1
      const rect = el.getBoundingClientRect()
      const x = position.x / scale
      const y = position.y / scale
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
    }
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload
        if (payload.type === "leave") {
          setDragActive(false)
          return
        }
        if (payload.type === "enter" || payload.type === "over") {
          setDragActive(insideCard(payload.position))
          return
        }
        // drop：落在输入卡片内才导入，避免拖到消息区误触发
        const hit = insideCard(payload.position)
        setDragActive(false)
        if (hit && payload.paths.length > 0) {
          addAttachmentsRef.current(payload.paths)
        }
      })
      .then((fn) => {
        if (disposed) {
          fn()
        } else {
          unlisten = fn
        }
      })
      .catch(() => {
        // 非 Tauri 环境（web 原型）无原生拖拽通道：忽略
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  /** 浮层候选项：@ → 项目文件；/ → 执行指令 + 技能 + 专家（均按触发词即时过滤） */
  const triggerItems = React.useMemo<TriggerItem[]>(() => {
    if (!trigger) {
      return []
    }
    const kw = trigger.query.trim().toLowerCase()
    if (trigger.kind === "@") {
      // 真实工作区清单 + 打分排序（basename 命中 > 路径子串；文件夹、浅路径优先）
      const matched = rankProjectFiles(projectFiles, trigger.query).slice(0, 40)
      return matched.map((entry) => {
        const { Icon, color } = entryIcon(entry.path, entry.kind === "folder")
        const slash = entry.path.lastIndexOf("/")
        return {
          key: `file:${entry.path}`,
          group: "",
          Icon,
          color,
          title: slash === -1 ? entry.path : entry.path.slice(slash + 1),
          subtitle: slash === -1 ? "项目根目录" : entry.path.slice(0, slash),
          ref: { kind: "file" as const, name: entry.path },
        }
      })
    }
    const commands: TriggerItem[] = EXEC_COMMANDS.filter(
      (cmd) =>
        !kw ||
        cmd.name.toLowerCase().includes(kw) ||
        cmd.desc.toLowerCase().includes(kw) ||
        cmd.token.includes(kw)
    ).map((cmd) => ({
      key: `cmd:${cmd.id}`,
      group: "执行指令",
      Icon: cmd.icon,
      color: "text-status-warning",
      title: cmd.name,
      subtitle: cmd.desc,
      ref: { kind: "command" as const, name: cmd.name, id: cmd.id, desc: cmd.desc },
    }))
    const skillItems: TriggerItem[] = skills
      .filter(
        (skill) =>
          !kw ||
          skill.name.toLowerCase().includes(kw) ||
          skill.description.toLowerCase().includes(kw)
      )
      .map((skill) => ({
        key: `skill:${skill.id}`,
        group: "技能",
        Icon: Sparkles,
        color: "text-skill",
        title: skill.name,
        subtitle: skill.description,
        ref: { kind: "skill" as const, name: skill.name, id: skill.id, desc: skill.description },
      }))
    // 专家（A-03 改造）：与技能同入口，选中写入 [name](expert:id) token
    const expertItems: TriggerItem[] = experts
      .filter(
        (expert) =>
          !kw || expert.name.toLowerCase().includes(kw) || expert.desc.toLowerCase().includes(kw)
      )
      .map((expert) => ({
        key: `expert:${expert.id}`,
        group: "专家",
        Icon: Bot,
        color: "text-[#d97757]",
        title: expert.name,
        subtitle: expert.desc,
        ref: { kind: "expert" as const, name: expert.name, id: expert.id, desc: expert.desc },
      }))
    return [...commands, ...skillItems, ...expertItems]
  }, [trigger, projectFiles, skills, experts])

  /** 选中浮层项：把 @query / /query 替换为 token 原文（指令 / 技能 / 专家后随一个空格便于续写）。
   *  专家单选：输入中已有其他专家 token 时原位替换（位置换算为剔除旧 token 后的偏移）。 */
  const pickTriggerItem = (item: TriggerItem) => {
    if (!trigger) {
      return
    }
    const token = buildContextToken(item.ref)
    if (item.ref.kind === "expert") {
      const editor = editorRef.current
      // 替换 /query 区间：from = 触发符起点，to = 当前光标（与 insertToken 同口径）
      let caret = editor?.getCaret() ?? value.length
      let start = trigger.start
      const current = refs.find((ref) => ref.kind === "expert")
      if (current) {
        // 专家单选：先剔除已有专家 token，再按剔除后的偏移插入（同项替换不产生重复）
        const oldToken = buildContextToken(current)
        const at = value.indexOf(oldToken)
        if (at >= 0) {
          editor?.insert("", { from: at, to: at + oldToken.length, focus: false })
          if (at < start) {
            start -= oldToken.length
          }
          if (at < caret) {
            caret -= oldToken.length
          }
        }
      }
      editor?.insert(`${token} `, { from: start, to: caret })
      setTrigger(null)
      return
    }
    const needsSpace = item.ref.kind === "command" || item.ref.kind === "skill"
    insertToken(needsSpace ? `${token} ` : token, trigger.start)
    setTrigger(null)
  }

  /** 开启草稿：清空输入、聚焦（发送时才真正创建任务） */
  const startDraft = () => {
    editorRef.current?.clear()
    setValue("")
    setTrigger(null)
    requestAnimationFrame(() => editorRef.current?.focus())
  }

  /** 把文本填回输入框（队列项编辑回填 / B-18 历史提问编辑）：整段替换并聚焦 */
  const setDraft = (text: string, attachments?: AttachmentMeta[]) => {
    if (attachments && attachments.length > 0) {
      // 历史提问回填时补回附件 size（上下文估算 / 大附件提示）；kind 仅补全不消费
      setAttachmentMeta((current) => {
        const next = { ...current }
        for (const meta of attachments) {
          next[meta.id] = meta
        }
        return next
      })
    }
    const editor = editorRef.current
    if (!editor) {
      return
    }
    editor.insert(text, { from: 0, to: Number.MAX_SAFE_INTEGER })
    setTrigger(null)
    requestAnimationFrame(() => editor.focus())
  }

  React.useImperativeHandle(ref, () => ({ startDraft, setDraft }))

  /**
   * 发送（B-04）：生成中不再丢弃输入——
   * - 普通 Enter：排队（本轮结束后自动执行）；
   * - Ctrl/Cmd+Enter：追加强调（guide，注入当前轮下一个模型步）。
   */
  const send = (delivery?: "queue" | "guide") => {
    const trimmed = value.trim()
    if (!trimmed) {
      return
    }
    // 引用从输入文本的 token 解析（原文随消息入库，气泡内联渲染）
    const refsOut = refs
    // 知识库检索：项目关联的知识库由 ChatView 隐式自动使用（不经输入框列出）；
    // 这里只收集文本中显式引用的知识库 id（「+」菜单 / [name](kb:id) token）作为额外指定
    const explicitKbIds = refsOut
      .filter((r) => r.kind === "kb")
      .map((r) => r.id)
      .filter((id): id is string => Boolean(id))
    const knowledgeBaseIds = Array.from(new Set(explicitKbIds))
    // 发送前再拦一次：附件添加后用户可能把模型切成了文本模型
    // （队列 / 历史回填的附件也经过这里）；同步返回，输入内容原样保留
    if (!supportsImageInput(selectedModel)) {
      const blocked = refsOut.filter(
        (ref) => ref.kind === "attach" && needsVisionAttachment(ref.name)
      )
      if (blocked.length > 0) {
        toast(
          "warning",
          "附件需要视觉模型",
          `${blocked.map((ref) => `「${ref.name}」`).join("、")}无法随本轮发送：${visionAttachmentReason(selectedModel?.modelId ?? "")}`
        )
        return
      }
    }
    if (onSend) {
      // 会话页模式：空闲 = 立即开新轮；生成中 = 排队 / 追加强调（ChatView 落库）
      onSend(trimmed, {
        knowledgeBaseIds,
        refs: refsOut,
        ...(busy ? { delivery: delivery ?? ("queue" as const) } : {}),
      })
    } else {
      // 主页模式：首条消息随任务创建入库，进入会话后自动发起首轮生成
      // （原先只把输入当作会话标题，消息本身被吞，会话页一片空白）
      createSession({
        title: trimmed,
        projectId: composer.projectId,
        firstMessage: createLocalMessage(
          "user",
          trimmed,
          refsOut.length > 0 ? { contextRefs: refsOut } : undefined
        ),
        autoStart: true,
      })
      toast("success", "任务已创建", "已进入会话，模型可在输入框下方随时切换")
    }
    setValue("")
    setTrigger(null)
    editorRef.current?.clear()
    requestAnimationFrame(() => editorRef.current?.focus())
  }

  /** Ctrl+N 全局开启草稿会话：回到主页问候视图并聚焦输入 */
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === "n") {
        event.preventDefault()
        selectSession(null)
        startDraft()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    // 卡片表面容器；编辑器聚焦时只加强边框，不用彩色辉光。
    // 宽度与会话消息流一致（max-w-[46rem]）；主页草稿态由外层 42.5rem 容器收窄
    <div
      ref={cardRef}
      className={cn(
        "surface-card w-full max-w-[46rem] rounded-2xl transition-[border-color,box-shadow] duration-(--duration-fast) ease-glass focus-within:border-border-strong",
        dragActive && "border-border-strong ring-2 ring-[color-mix(in_srgb,var(--accent)_28%,transparent)]"
      )}
    >
      {/* 顶行（题签行）：项目关联（会话模式下隐藏 —— 发起对话后项目不可再变更） */}
      {!onSend ? (
        <div className="-mx-px -mt-px flex h-10 shrink-0 items-center rounded-t-2xl border-b border-border bg-surface-1 px-2">
          <ProjectPickerTrigger onCreateProject={onCreateProject} />
        </div>
      ) : null}

      {/* 输入行：contenteditable 内联 pill（单一排版源，光标 / 选区与所见一致）；
          @ / 触发浮层锚定其上方 */}
      <div className="relative px-4">
        {trigger ? (
          <TriggerPanel
            trigger={trigger}
            items={triggerItems}
            activeIndex={Math.min(triggerIndex, Math.max(0, triggerItems.length - 1))}
            projectState={
              activeProject
                ? activeProject.folders.length > 0
                  ? "ready"
                  : "no-folders"
                : "none"
            }
            onHover={setTriggerIndex}
            onPick={pickTriggerItem}
          />
        ) : null}
        <ComposerEditor
          ref={editorRef}
          onChange={(next, caret, source) => {
            setValue(next)
            lastCaretRef.current = caret
            // 用户回到输入才收起「+」菜单；程序写入（勾选 token）时保持弹层打开
            if (source === "user") {
              setAddOpen(false)
            }
            setTrigger(detectTrigger(next, caret))
            setTriggerIndex(0)
          }}
          onCaretChange={(caret) => {
            // 光标横移 / 点击落点变化时重新解析触发，避免浮层与光标位置脱节
            if (caret === lastCaretRef.current) {
              return
            }
            lastCaretRef.current = caret
            const next = detectTrigger(value, caret)
            setTrigger((current) =>
              current?.kind === next?.kind && current?.start === next?.start ? current : next
            )
            setTriggerIndex(0)
          }}
          onBlur={() => {
            // 点击浮层之外（如消息区）时收起；mousedown preventDefault 的按钮不会走到这里
            setTrigger((current) => (current ? null : current))
          }}
          onKeyDown={(event) => {
            // 输入法组字中（确认候选 / 翻页）：按键属于输入法，不能当作发送 / 选项确认。
            // isComposing 在部分浏览器（Safari）与 Windows IME 上不可靠，补 keyCode 229 判定
            const composing =
              event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
            // 组字期间 ↑↓ 是输入法翻候选页、Enter 是确认候选、Esc 是取消组字，
            // 浮层键盘导航整体避让，否则会把候选词操作误当成选文件 / 发送
            if (trigger && !composing) {
              if (triggerItems.length > 0) {
                if (event.key === "ArrowDown") {
                  event.preventDefault()
                  setTriggerIndex((i) => (i + 1) % triggerItems.length)
                  return
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault()
                  setTriggerIndex((i) => (i - 1 + triggerItems.length) % triggerItems.length)
                  return
                }
                if (event.key === "Enter" && !event.shiftKey && !composing) {
                  event.preventDefault()
                  pickTriggerItem(triggerItems[Math.min(triggerIndex, triggerItems.length - 1)])
                  return
                }
                if (event.key === "Tab") {
                  event.preventDefault()
                  pickTriggerItem(triggerItems[Math.min(triggerIndex, triggerItems.length - 1)])
                  return
                }
              } else if ((event.key === "Enter" && !event.shiftKey && !composing) || event.key === "Tab") {
                // 浮层开着但没有候选项：Enter 只收起浮层，不发送
                event.preventDefault()
                setTrigger(null)
                return
              }
              if (event.key === "Escape") {
                // 先收起浮层，并阻止冒泡到会话页「Esc 停止生成」的全局监听
                event.preventDefault()
                event.stopPropagation()
                setTrigger(null)
                return
              }
            }
            if (event.key === "Enter" && !event.shiftKey && !composing) {
              event.preventDefault()
              // B-04：生成中 Ctrl/Cmd+Enter = 追加强调；其余情况等价普通发送
              send(event.ctrlKey || event.metaKey ? "guide" : undefined)
            }
          }}
          placeholder="向方寸阁提问，使用 @ 添加上下文，/ 选择命令或能力"
          ariaLabel="会话输入"
          maxHeight={MAX_EDITOR_HEIGHT}
        />
      </div>

      {/* 文件拖入提示（Tauri 原生拖拽悬停在输入卡片上时显示） */}
      {dragActive ? (
        <div className="flex items-center gap-2 border-b border-border bg-surface-1 px-3 py-1.5 text-caption text-text-2">
          <Paperclip className="size-3.5 shrink-0" />
          松开以添加附件
        </div>
      ) : null}

      {/* 底行：左组（附加 + / 模式）+ 右组（上下文 / 模型 / 发送或停止）。
          两段式 + ml-auto：单行时右组靠右；窄容器整组换行后仍右对齐，
          不再用 flex-1 占位（占位在换行后吞掉一行，右组掉行错乱） */}
      <div className="flex flex-wrap items-center gap-1 gap-y-1 px-2.5 pt-1 pb-2">
        <div className="flex shrink-0 items-center gap-1">
          <Popover open={addOpen} onOpenChange={setAddOpen}>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="添加附件、技能与知识库"
                className="text-text-2"
              >
                <Plus
                  className={cn(
                    "transition-transform duration-(--duration-fast) ease-spring",
                    addOpen && "rotate-45"
                  )}
                />
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" className="w-72">
              <AddMenu
                skills={skills}
                experts={experts}
                bases={knowledgeBaseList.map((base) => ({
                  id: base.id,
                  name: base.name,
                  desc: base.desc,
                }))}
                refs={refs}
                onToggleRef={toggleRef}
                onToggleExpert={toggleExpert}
                onPickAttachment={pickAttachmentFiles}
                onManage={(kind) => {
                  setAddOpen(false)
                  openSettings(
                    kind === "skill"
                      ? "skills"
                      : kind === "expert"
                        ? "experts"
                        : "knowledge-bases"
                  )
                }}
              />
            </PopoverContent>
          </Popover>

          <ModePicker />
        </div>

        <div className="ml-auto flex shrink-0 items-center justify-end gap-1">
          {/* 上下文统计在模型选择左侧 */}
          {contextInfo ? (
            <ContextUsageChip
              contextInfo={contextInfo}
              thresholdRatio={thresholdRatio}
              onCompact={onCompactContext}
              autoCompact={autoCompact}
              onAutoCompactChange={onAutoCompactChange}
            />
          ) : null}

          <ModelPicker />

        {busy ? (
          <>
            {/* B-04：生成中有草稿时提供「排队发送」入口（Enter 排队 / Ctrl+Enter 追加强调），
                停止钮同时保留，随时可中断 */}
            {value.trim() ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    size="icon-sm"
                    aria-label="排队发送"
                    onClick={() => send()}
                    className="shrink-0 rounded-lg active:scale-90"
                  >
                    <ArrowUp />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  排队发送（Enter）· 本轮结束后执行；Ctrl+Enter 追加强调
                </TooltipContent>
              </Tooltip>
            ) : null}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="停止生成"
                  onClick={onStop}
                  className="shrink-0 rounded-lg border border-status-danger/45 bg-status-danger/12 text-status-danger hover:bg-status-danger/20 hover:text-status-danger"
                >
                  <Square className="size-3" fill="currentColor" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>停止生成（Esc）</TooltipContent>
            </Tooltip>
          </>
        ) : (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon-sm"
                aria-label="发送"
                disabled={!value.trim()}
                onClick={() => send()}
                // 朱砂实底；空输入时转为中性。按下有「落印」式的下沉回弹
                className={cn(
                  "shrink-0 rounded-lg active:scale-90",
                  !value.trim() &&
                    "disabled:bg-surface-selected disabled:text-text-3 disabled:opacity-100"
                )}
              >
                <ArrowUp />
              </Button>
            </TooltipTrigger>
            <TooltipContent>发送（Enter）</TooltipContent>
          </Tooltip>
        )}
        </div>
      </div>
    </div>
  )
})
