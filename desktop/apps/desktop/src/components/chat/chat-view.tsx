import * as React from "react"
import { listen } from "@tauri-apps/api/event"
import {
  AlertTriangle,
  ArrowDown,
  BookMarked,
  BookmarkPlus,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  FileCode2,
  FileQuestion,
  FileSpreadsheet,
  FileText,
  Folder,
  GitBranch,
  Globe,
  Image,
  ImageOff,
  Lightbulb,
  ListChecks,
  LocateFixed,
  MessagesSquare,
  Package,
  PanelRight,
  PanelRightClose,
  Pencil,
  Presentation,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Undo2,
  X,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"
import { cn } from "cn"

import {
  Composer,
  type ComposerHandle,
  type ComposerSendOptions,
} from "@/components/workbench/composer"
import { ContextTokensText } from "@/components/workbench/composer-inline"
import { SessionRenameDialog } from "@/components/workbench/session-rename-dialog"
import {
  agentSteer,
  attachDelete,
  attachmentPreview,
  docPreviewDoc,
  fsListFiles,
  fsPreviewFile,
  memoryExtract,
  scratchPreviewFile,
  type RewindOutcome,
} from "@/lib/tauri"
import { Button } from "@workspace/ui/components/button"
import { Checkbox } from "@workspace/ui/components/checkbox"
import { Input } from "@workspace/ui/components/input"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { MdLite, type HtmlBlockRef, type MermaidBlockRef } from "./md-lite"
import { CompactionDivider } from "./compaction-divider"
import {
  SessionDrawer,
  FILE_KIND_LABEL,
  detectFileViewer,
  nextDrawerTabId,
  type BrowserNavRequest,
  type DrawerTab,
  type DrawerTool,
  type FilePreviewRef,
  type FileViewerKind,
} from "./session-drawer"
import { useToast } from "@/components/toast"
import {
  formatBytes,
  formatMessageTime,
  formatTokensCompact,
  stripContextTokens,
} from "@/lib/format"
import {
  absoluteFileTarget,
  extractFileRefs,
  fileRefPath,
  hasFileClaim,
  normalizeFileRef,
  workspaceRelFromAbsolute,
} from "@/lib/file-ref"
import {
  attachmentIdFromPath,
  attachmentIdFromToken,
} from "@/lib/attach-policy"
import type { DocContent, PreviewPayload } from "@/lib/doc-view"
import { KbImageViewer, type KbImageView } from "@/components/doc/kb-image-viewer"
import { hitKbImages, kbImageSrc, parseKbImageToken, resolveKbImage, type KbHitImage } from "@/lib/kb-image"
import {
  createLocalMessage,
  estimateTokens,
  turnText,
  type ChatTurn,
} from "@/lib/chat-service"
import {
  ATTACH_NOTICE_BYTES,
  isInlineTextAttachment,
} from "@/lib/attach-limits"
import { parseContextTokens } from "@/lib/composer-context"
import { classifyWrittenArtifact } from "@/lib/artifact-classify"
import { planCompaction } from "@/lib/context-compact"
import {
  canGenerateSessionTitle,
  generateSessionTitle,
} from "@/lib/session-title"
import {
  attachmentMetasFromRefs,
  buildLastRoundEditPlan,
  editTitleText,
  type EditPlan,
} from "@/lib/session-edit"
import { notifyTurnFinished } from "@/lib/notifications"
import { abortControllers } from "@/lib/session-abort"
import {
  attachmentTokens,
  buildTurns,
  compactThresholdRatio,
  computeContextUsage,
  groupRounds,
  type MessageRound,
} from "@/lib/context-usage"
import { readStored, useLocalState } from "@/lib/local-store"
import {
  effectiveContextWindow,
  effectiveMaxOutput,
} from "@/lib/model-limits"
import {
  isNoThinkLevel,
  normalizeReasoningLevel,
} from "@/lib/model-reasoning"
import { runAgentFlow } from "@/lib/process-flow/agent-ipc"
import { turnAllowAll, useProcessFlow } from "@/lib/process-flow/store"
import type {
  ConfirmAnswers,
  ConfirmRequest,
  ConfirmResolution,
  MessageProcess,
  ProcessEnvelope,
  ProcessState,
  SkillRef,
  TurnResult,
} from "@/lib/process-flow/types"
import { toMessageProcess } from "@/lib/process-flow/types"
import { ProcessTimeline } from "./process-timeline"
import { SubagentMessageBlock } from "./subagent-message"
import { SubagentCapsule } from "./subagent-capsule"
import { QueueBar } from "./queue-bar"
import { RewindDialog } from "./rewind-dialog"
import { EditMessageDialog } from "./edit-message-dialog"
import { MemorySaveDialog } from "./memory-save-dialog"
import {
  MEMORY_EXTRACT_THROTTLE_MS,
  shouldExtractMemory,
} from "@/lib/memory"
import { findSubagentTab, pruneSubagentTabs } from "@/lib/drawer-tabs"
import { positionLabel, resolveLocateTarget, retrievalHitKey } from "@/lib/kb-locate"
import { CONVERSATION_COLUMN_CLASS } from "@/lib/layout"
import {
  useSelectedModel,
  useWorkbench,
  loadComposerPrefs,
  NARROW_QUERY,
  collectAttachIds,
} from "@/lib/store"
import { useCopyToClipboard } from "@/lib/use-clipboard"
import { useKnowledgeBases } from "@/lib/use-knowledge"
import type {
  ChatMessage,
  ComposerState,
  ModelConfig,
  Provider,
  QueuedInput,
  RetrievalHit,
  RetrievalPlan,
  RetrievalRecord,
} from "@/lib/types"
import { isGenerativeModel } from "@/lib/types"

/** 毫秒 → 秒 / 分秒 展示 */
function formatDuration(ms: number): string {
  if (ms >= 60_000) {
    const minutes = Math.floor(ms / 60_000)
    const seconds = Math.round((ms % 60_000) / 1000)
    return `${minutes}分${seconds}秒`
  }
  return `${(ms / 1000).toFixed(1)} 秒`
}

/** 用量明细行：label 左（固定单行不换行）、值右（超宽省略 + 原生 tooltip 看全量） */
function UsageRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 py-0.5">
      <span className="shrink-0 whitespace-nowrap text-subtle-foreground">{label}</span>
      <span
        className="min-w-0 truncate text-right font-semibold text-foreground"
        title={value}
      >
        {value}
      </span>
    </div>
  )
}

/** 消息 footer 的「用量」chip + Token 用量明细 popover */
function UsageChip({ message }: { message: ChatMessage }) {
  const stats = message.stats
  if (!stats) {
    return null
  }
  // 防御性归一：历史消息可能缺失 tokens 字段（修复前写入的脏数据），按 0 计，不显示 NaN
  // 单轮口径：本轮输入优先取 roundInputTokens（本轮新增内容估算）；
  // 旧消息无该字段时回退全量 prompt（无法追溯拆分）
  const roundInputRaw = stats.roundInputTokens ?? stats.inputTokens
  const input = Number.isFinite(roundInputRaw) ? roundInputRaw : 0
  const output = Number.isFinite(stats.outputTokens) ? stats.outputTokens : 0
  const context = Number.isFinite(stats.inputTokens) ? stats.inputTokens : 0
  const total = input + output
  // 缓存明细（B-08）：命中 / 写入是请求上下文（inputTokens 归一化总量）的拆分
  const cacheRead = Number.isFinite(stats.cacheReadTokens) ? (stats.cacheReadTokens ?? 0) : 0
  const cacheWrite = Number.isFinite(stats.cacheWriteTokens) ? (stats.cacheWriteTokens ?? 0) : 0
  const cacheHitRate = context > 0 && cacheRead > 0 ? Math.round((cacheRead / context) * 100) : 0
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          aria-label={`查看消息用量明细：本轮输入 ${input} tokens、输出 ${output} tokens，合计 ${total}`}
          title={`本轮输入 ${formatTokensCompact(input)} · 输出 ${formatTokensCompact(output)}（合计 ${formatTokensCompact(total)}；上下文环形只计输入侧）`}
          className="mt-0.5 h-auto shrink-0 gap-1.5 px-2 py-1 text-label font-medium text-subtle-foreground aria-expanded:border-border aria-expanded:bg-accent-strong aria-expanded:text-foreground"
        >
          <Database className="size-3" />
          <span className="tabular-nums">
            ↑{formatTokensCompact(input)} ↓{formatTokensCompact(output)}
          </span>
          {stats.interrupted ? <span className="text-subtle-foreground">· 已中断</span> : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64">
        <div className="flex items-center justify-between gap-4 px-1 pb-1.5">
          <span className="flex items-center gap-1.5 font-heading text-body-sm font-semibold text-foreground">
            <Database className="size-3.5" />
            Token 用量
          </span>
          <span className="font-heading text-body-sm font-semibold text-foreground">
            {formatTokensCompact(total)} tok
          </span>
        </div>
        <div className="lite rounded-lg px-3 py-2">
          <UsageRow
            label="模型"
            value={`${message.modelProvider ?? "—"} / ${message.modelLabel ?? "—"}`}
          />
          <UsageRow label="本轮输入" value={`${formatTokensCompact(input)} tok`} />
          <UsageRow label="本轮输出" value={`${formatTokensCompact(output)} tok`} />
          {stats.roundInputTokens !== undefined && context > 0 ? (
            <UsageRow label="请求上下文" value={`${formatTokensCompact(context)} tok`} />
          ) : null}
          {cacheRead > 0 ? (
            <UsageRow
              label="缓存命中"
              value={`${formatTokensCompact(cacheRead)} tok${
                cacheHitRate > 0 ? `（${cacheHitRate}%）` : ""
              }`}
            />
          ) : null}
          {cacheWrite > 0 ? (
            <UsageRow label="缓存写入" value={`${formatTokensCompact(cacheWrite)} tok`} />
          ) : null}
          {stats.throughput ? (
            <UsageRow label="输出速度（TPS）" value={`${stats.throughput} tok/s`} />
          ) : null}
          {stats.latencyMs ? (
            <UsageRow label="首 token（TTFT）" value={`${(stats.latencyMs / 1000).toFixed(1)} 秒`} />
          ) : null}
          {stats.durationMs ? (
            <UsageRow label="模型用时" value={formatDuration(stats.durationMs)} />
          ) : null}
        </div>
        {stats.approx ? (
          <p className="px-1 pt-1.5 text-label leading-relaxed text-subtle-foreground">
            {stats.interrupted ? "生成被中断；" : ""}接口未返回 usage，tokens
            为本地估算值。
          </p>
        ) : stats.roundInputTokens !== undefined ? (
          <p className="px-1 pt-1.5 text-label leading-relaxed text-subtle-foreground">
            本轮输入按新增内容（消息 + 注入上下文）估算；请求上下文为接口上报的完整
            prompt（含历史）。输入与输出合计为本轮用量，上下文环形只计输入侧。
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

/** 消息 footer：复制 + 编辑（仅最后一条用户提问）+ 回退 / 分叉 + 删除（popover 二次确认） + 用量 + 时间，顺序固定 */
function MessageFooter({
  message,
  roundSize,
  busy,
  locked,
  onEditUserMessage,
  onRemember,
  onRewindRound,
  onForkRound,
  onDeleteRound,
}: {
  message: ChatMessage
  roundSize: number
  busy: boolean
  /** 轮次结构锁定（B-07：本轮有运行中 / parked 的子代理，编辑 / 回退 / 分支 / 删除一律禁用） */
  locked?: boolean
  /** B-18：编辑最后一轮提问（仅最新 user 消息传入） */
  onEditUserMessage?: () => void
  /** B-14：把本条消息保存为跨会话记忆（user / assistant 均可） */
  onRemember?: () => void
  onRewindRound: () => void
  onForkRound: () => void
  onDeleteRound: () => void
}) {
  const { copied, copy } = useCopyToClipboard()
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const isUser = message.role === "user"
  const lockedTitle = locked ? "本轮有子代理在后台运行，结束后再操作" : undefined
  return (
    <div
      className={cn(
        "mt-0.5 flex flex-wrap items-center gap-x-0.5 gap-y-0.5",
        isUser && "justify-end"
      )}
    >
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={`复制消息 ${message.id}`}
        onClick={() => void copy(message.content)}
        className={cn(
          "text-subtle-foreground",
          copied && "text-status-success"
        )}
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </Button>
      {isUser && onEditUserMessage ? (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="编辑最后一轮提问"
          title={lockedTitle ?? (busy ? "生成中无法编辑" : "编辑并重新发送")}
          disabled={busy || locked}
          onClick={onEditUserMessage}
          className="text-subtle-foreground"
        >
          <Pencil className="size-3.5" />
        </Button>
      ) : null}
      {onRemember ? (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="记住这一点（保存为跨会话记忆）"
          title="记住这一点（保存为跨会话记忆）"
          onClick={onRemember}
          className="text-subtle-foreground"
        >
          <BookmarkPlus className="size-3.5" />
        </Button>
      ) : null}
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="回退到本轮之前（可选恢复文件）"
        title={lockedTitle ?? "回退到本轮之前"}
        disabled={busy || locked}
        onClick={onRewindRound}
        className="text-subtle-foreground"
      >
        <Undo2 className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="从本轮创建分支会话"
        title={lockedTitle ?? "从本轮创建分支"}
        disabled={busy || locked}
        onClick={onForkRound}
        className="text-subtle-foreground"
      >
        <GitBranch className="size-3.5" />
      </Button>
      <Popover open={confirmOpen} onOpenChange={setConfirmOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`删除消息 ${message.id} 所在轮次`}
            title={lockedTitle}
            disabled={locked}
            className="text-subtle-foreground transition-colors hover:text-status-danger"
          >
            <Trash2 className="size-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-52">
          <div className="flex flex-col gap-2.5">
            <p className="font-heading text-body-sm font-semibold text-foreground">删除该轮对话？</p>
            <p className="text-label leading-relaxed text-subtle-foreground">
              将移除这一轮的全部 {roundSize} 条消息，删除后不可恢复。
            </p>
            <div className="flex justify-end gap-1.5">
              <Button variant="ghost" size="xs" onClick={() => setConfirmOpen(false)}>
                取消
              </Button>
              <Button
                variant="destructive"
                size="xs"
                onClick={() => {
                  setConfirmOpen(false)
                  onDeleteRound()
                }}
              >
                删除
              </Button>
            </div>
          </div>
        </PopoverContent>
      </Popover>
      {!isUser && message.stats ? <UsageChip message={message} /> : null}
      <span className="mx-1.5 shrink-0 whitespace-nowrap text-label text-subtle-foreground">
        {formatMessageTime(message.createdAt)}
      </span>
      {copied ? (
        <span className="shrink-0 whitespace-nowrap text-label text-status-success">已复制</span>
      ) : null}
    </div>
  )
}

/** 思考过程折叠块：仅用于没有工作过程的旧消息（新轮次的思考内联在工作过程块中） */
function ReasoningBlock({ message }: { message: ChatMessage }) {
  const streaming = message.status === "streaming"
  const [open, setOpen] = React.useState(streaming)
  if (!message.reasoning && !streaming) {
    return null
  }
  return (
    <div className="lite rounded-lg">
      <Button
        variant="bare"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-label font-medium text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Brain className="size-3.5 text-subtle-foreground" />
        {streaming && !message.content ? "思考中…" : "思考过程"}
        {streaming && message.reasoning ? (
          <span className="font-normal text-subtle-foreground">实时输出中</span>
        ) : null}
        <ChevronDown
          className={cn(
            "ml-auto size-3.5 text-subtle-foreground transition-transform duration-(--duration-shift) ease-spring",
            open && "rotate-180"
          )}
        />
      </Button>
      {open ? (
        <div className="max-h-48 overflow-y-auto border-t border-border px-3 py-2 text-body-sm leading-relaxed whitespace-pre-wrap text-subtle-foreground">
          {message.reasoning || "…"}
        </div>
      ) : null}
    </div>
  )
}

/** 传递给本轮正在生成的助手消息的活工作流（状态与展开控制） */
type LiveProcessBundle = {
  state: ProcessState
  expanded: boolean
  onExpand: () => void
  onCollapse: () => void
}

/** 已完成轮次的持久化工作过程块：默认收起为「工作完成 X」一行，可展开回看 */
function ProcessBlock({
  process,
  onOpenFile,
}: {
  process: MessageProcess
  onOpenFile?: (path: string) => void
}) {
  const [expanded, setExpanded] = React.useState(false)
  return (
    <ProcessTimeline
      steps={process.steps}
      startedAt={process.startedAt}
      endedAt={process.endedAt}
      expanded={expanded}
      onExpand={() => setExpanded(true)}
      onCollapse={() => setExpanded(false)}
      onOpenFile={onOpenFile}
    />
  )
}

/**
 * 对话轮次导航条（≥2 轮显示）：消息区左缘竖排刻度（左对齐，加长向右延伸），
 * 一轮一格，当前视口所在轮加长高亮；点击平滑跳转到该轮顶部，
 * 悬浮提示为该轮对话内容摘要（无文本时回退「第 N 轮」）。
 */
function RoundNavigator({
  total,
  activeIndex,
  labels,
  onSelect,
}: {
  total: number
  activeIndex: number
  labels: string[]
  onSelect: (index: number) => void
}) {
  if (total < 2) {
    return null
  }
  return (
    <nav
      aria-label="对话轮次导航"
      className="pointer-events-none absolute inset-y-0 left-1.5 z-10 flex w-5 flex-col items-start justify-center gap-[3px]"
    >
      {Array.from({ length: total }, (_, index) => {
        const active = index === activeIndex
        return (
          <Button
            key={index}
            variant="bare"
            title={labels[index] || `第 ${index + 1} 轮`}
            aria-label={`跳转到第 ${index + 1} 轮`}
            aria-current={active ? "step" : undefined}
            onClick={() => onSelect(index)}
            className={cn(
              "pointer-events-auto h-[3px] rounded-full transition-all duration-(--duration-fast) ease-glass focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "w-4 bg-foreground"
                : "w-2 bg-subtle-foreground/45 hover:w-3 hover:bg-muted-foreground"
            )}
          />
        )
      })}
    </nav>
  )
}

/** 证据卡缩略图：blob 解析失败显示占位；点击交给大图查看器（与行内预览互不影响） */
function KbImageThumb({
  image,
  onOpen,
}: {
  image: KbHitImage
  onOpen?: (image: KbHitImage) => void
}) {
  const [state, setState] = React.useState<{ url: string | null; failed: boolean }>({
    url: null,
    failed: false,
  })
  // 缩略图按 imageId 作 key 挂载：同一条命中里图片已去重，切换不会沾旧状态
  React.useEffect(() => {
    let disposed = false
    void resolveKbImage(kbImageSrc(image.docId, image.imageId)).then(
      (url) => {
        if (!disposed) {
          setState({ url, failed: url === null })
        }
      },
      () => {
        if (!disposed) {
          setState({ url: null, failed: true })
        }
      }
    )
    return () => {
      disposed = true
    }
  }, [image.docId, image.imageId])
  const title = image.alt.trim() || "图片"
  if (state.failed) {
    return (
      <span
        title="图片无法预览"
        className="grid size-10 shrink-0 place-items-center rounded-md border border-border bg-card text-subtle-foreground"
      >
        <ImageOff className="size-3.5" />
      </span>
    )
  }
  if (!state.url) {
    return (
      <span
        aria-hidden
        className="grid size-10 shrink-0 place-items-center rounded-md border border-border bg-card text-subtle-foreground"
      >
        <Image className="size-3.5" />
      </span>
    )
  }
  const content = (
    <img src={state.url} alt={title} loading="lazy" className="size-full object-cover" />
  )
  const className =
    "size-10 shrink-0 overflow-hidden rounded-md border border-border bg-card focus-visible:ring-2 focus-visible:ring-ring"
  return onOpen ? (
    <button
      type="button"
      onClick={() => onOpen(image)}
      title={`查看大图：${title}`}
      aria-label={`查看大图：${title}`}
      className={className}
    >
      {content}
    </button>
  ) : (
    <span title={title} className={className}>
      {content}
    </span>
  )
}

/**
 * 知识库证据来源卡：本轮检索命中后展示在回答下方，
 * 粒度为「文档 · 分段」——一行一个去重后的分段，回答里引用的每个出处都能对上号；
 * 默认折叠为一行摘要（知识库 + 分段数），点击标题行展开 / 收起逐条列表；
 * 展开后点击任意分段：分段原文（markdown）在抽屉页签渲染预览；
 * 行尾「定位」入口打开设置页文档抽屉的切片页签并定位到命中分片。
 */
function RetrievalSources({
  record,
  onOpenChunk,
  onLocateChunk,
  onOpenKbImage,
}: {
  record: RetrievalRecord
  onOpenChunk?: (hit: RetrievalHit) => void
  onLocateChunk?: (hit: RetrievalHit) => void
  onOpenKbImage?: (image: KbHitImage) => void
}) {
  // 折叠态先行声明（hooks 顺序稳定），再按命中数决定是否渲染
  const [open, setOpen] = React.useState(false)
  const seen = new Set<string>()
  const chunks: RetrievalHit[] = []
  for (const hit of record.hits) {
    if (!hit.docId) {
      continue
    }
    const key = retrievalHitKey(hit)
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    chunks.push(hit)
  }
  if (chunks.length === 0) {
    return null
  }
  return (
    <div className="mt-1 rounded-lg border border-border bg-muted px-3 py-2">
      <Button
        variant="bare"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className="group flex w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md text-left text-label transition-colors duration-(--duration-instant) ease-glass focus-visible:ring-2 focus-visible:ring-ring"
      >
        <BookMarked className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-semibold text-muted-foreground group-hover:text-foreground">证据来源</span>
        <span className="text-subtle-foreground">
          知识库 {record.bases.join("、") || "—"} · {chunks.length} 个分段
        </span>
        <ChevronDown
          className={cn(
            "ml-auto size-3 shrink-0 text-subtle-foreground transition-transform duration-(--duration-shift) ease-spring",
            open && "rotate-180"
          )}
        />
      </Button>
      {open ? (
        <div className="mt-1 flex flex-col">
          {chunks.map((hit, index) => {
            const position = positionLabel(hit.chunkSeq, hit.segmentSeq)
            const images = hitKbImages(hit)
            return (
              // 行内两个独立动作（预览 / 定位）：外层用 div，避免 button 嵌套
              <div
                key={retrievalHitKey(hit) || index}
                className="group flex min-w-0 items-center gap-1 rounded-md pr-1 transition-colors duration-(--duration-instant) ease-glass hover:bg-accent"
              >
                <Button
                  variant="bare"
                  onClick={() => onOpenChunk?.(hit)}
                  title="点击预览该分段原文"
                  className="flex min-w-0 flex-1 items-baseline gap-1.5 rounded-md px-1.5 py-1 text-left text-body-sm focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="shrink-0 font-medium text-muted-foreground group-hover:text-foreground">
                    {hit.docName}
                  </span>
                  <span aria-hidden className="shrink-0 text-subtle-foreground">
                    ·
                  </span>
                  <span className="min-w-0 truncate text-subtle-foreground group-hover:text-muted-foreground">
                    {hit.title?.trim() || "分段正文"}
                  </span>
                  {position ? (
                    <span className="shrink-0 text-label text-subtle-foreground tabular-nums">
                      分片 {position}
                    </span>
                  ) : null}
                  <span className="ml-auto shrink-0 text-label text-subtle-foreground tabular-nums">
                    相关度 {Math.round(hit.score * 100)}%
                  </span>
                </Button>
                {images.length > 0 ? (
                  <div className="flex shrink-0 items-center gap-1">
                    {images.slice(0, 3).map((image) => (
                      <KbImageThumb
                        key={image.imageId}
                        image={image}
                        onOpen={onOpenKbImage}
                      />
                    ))}
                    {images.length > 3 ? (
                      <span className="shrink-0 text-label text-subtle-foreground">
                        还有 {images.length - 3} 张
                      </span>
                    ) : null}
                  </div>
                ) : null}
                <Button
                  variant="ghost"
                  size="icon-2xs"
                  onClick={() => onLocateChunk?.(hit)}
                  disabled={!onLocateChunk}
                  title="在文档切片中定位该命中"
                  aria-label={`在文档切片中定位「${hit.docName}」的命中分片`}
                  className="shrink-0 text-subtle-foreground hover:bg-muted disabled:cursor-default"
                >
                  <LocateFixed className="size-3.5" />
                </Button>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function MessageRow({
  message,
  busy,
  locked,
  roundSize,
  onRetry,
  onDeleteRound,
  onRewindRound,
  onForkRound,
  onEditMessage,
  onRemember,
  onPreviewHtml,
  onPreviewMermaid,
  liveProcess,
  confirmReq,
  subagentConfirmNode,
  onOpenSubagent,
  onOpenFile,
  onOpenChunkSource,
  onLocateChunkSource,
  onAttachClick,
  onOpenLink,
  resolveImage,
  onOpenKbImage,
}: {
  message: ChatMessage
  busy: boolean
  /** B-07：本轮有运行中 / parked 的子代理时锁定编辑 / 回退 / 分支 / 删除 */
  locked?: boolean
  roundSize: number
  onRetry: (message: ChatMessage) => void
  onDeleteRound: () => void
  /** B-05：回退到本轮之前（截断历史 + 可选恢复文件） */
  onRewindRound: () => void
  /** B-05：从本轮创建分支会话 */
  onForkRound: () => void
  /** B-18：编辑最后一轮提问（仅最新 user 消息传入） */
  onEditMessage?: () => void
  /** B-14：把本条消息保存为跨会话记忆（user / assistant 均可） */
  onRemember?: () => void
  onPreviewHtml: (html: HtmlBlockRef) => void
  onPreviewMermaid: (mermaid: MermaidBlockRef) => void
  /** 本轮正在生成时的活工作流（过程块内联在本消息中） */
  liveProcess?: LiveProcessBundle
  /** confirm 模式的待确认请求（渲染在活过程块下方） */
  confirmReq?: ActiveConfirm | null
  /** B-07：来自本条子代理消息的审批卡（ChatView 按 origin 匹配后渲染） */
  subagentConfirmNode?: React.ReactNode
  /** B-07：点击子代理摘要行 → 在右侧打开该子代理的独立会话页签 */
  onOpenSubagent?: (agentId: string, description: string) => void
  /** 过程文件点击预览 */
  onOpenFile?: (path: string) => void
  /** 附件 pill 点击预览（A-05：附件库原件） */
  onAttachClick?: (id: string, name: string) => void
  /** 证据来源点击：以 Markdown 渲染该分段原文预览 */
  onOpenChunkSource?: (hit: RetrievalHit) => void
  /** 证据来源「定位」：打开文档抽屉切片页签并定位到命中分片 */
  onLocateChunkSource?: (hit: RetrievalHit) => void
  /** 正文外链点击 → 应用内浏览器面板 */
  onOpenLink?: (url: string) => void
  /** 正文本地行内图片源 → data URL（工作区文件 / 附件 / 知识库图片） */
  resolveImage?: (src: string) => Promise<string | null>
  /** 点击知识库图片（kbimg:）→ 打开大图查看器 */
  onOpenKbImage?: (docId: string, imageId: string, alt: string) => void
}) {
  // A-27：最终回答声称生成了文件、但本轮 write_file 没有对应路径时给出事实提示。
  // 只对已完成且带过程快照的助手消息生效；纯提及（无「已生成」等声明词）不打扰。
  const missingFileRefs = React.useMemo(() => {
    if (
      message.role !== "assistant" ||
      message.status !== "done" ||
      message.compaction ||
      !message.process
    ) {
      return []
    }
    const refs = extractFileRefs(message.content)
    if (refs.length === 0 || !hasFileClaim(message.content)) {
      return []
    }
    const written = new Set(
      message.process.steps
        .filter(
          (step) =>
            step.kind === "file_write" &&
            step.status === "done" &&
            !step.payload.simulated &&
            step.payload.confirm !== "skipped"
        )
        .map((step) => step.payload.path)
        .filter((path): path is string => Boolean(path))
        .map(normalizeFileRef)
    )
    return refs.filter((ref) => !written.has(normalizeFileRef(ref)))
  }, [
    message.compaction,
    message.content,
    message.process,
    message.role,
    message.status,
  ])
  // 正文跳转入口（外链 / 附件 / 本地图片 / 知识库图片）：宿主回调经 context 下发到 MdLite
  const linkHost = React.useMemo(
    () => ({
      openUrl: onOpenLink,
      openAttachment: onAttachClick,
      resolveImage,
      openKbImage: onOpenKbImage,
    }),
    [onOpenLink, onAttachClick, resolveImage, onOpenKbImage]
  )
  // 证据卡缩略图的点击适配：纯组件只认 KbHitImage，宿主回调要 docId / imageId / alt
  const openHitImage = React.useMemo(
    () =>
      onOpenKbImage
        ? (image: KbHitImage) => onOpenKbImage(image.docId, image.imageId, image.alt)
        : undefined,
    [onOpenKbImage]
  )

  if (message.role === "user") {
    return (
      <div
        className="flex flex-col items-end gap-0.5"
        data-message-id={message.id}
      >
        <div className="max-w-[82%] rounded-xl rounded-br-md border border-input bg-card px-4 py-2.5 text-body leading-relaxed break-words whitespace-pre-wrap text-foreground">
          {/* B-15：会话控制投递的消息标记来源（只影响展示，不改变请求历史） */}
          {message.source ? (
            <div className="mb-1 flex items-center gap-1 text-label text-subtle-foreground">
              <MessagesSquare className="size-3" />
              来自会话「{message.source.title}」
            </div>
          ) : null}
          {/* 原文含内联上下文 token（文件链接 / 指令 / 附件），渲染为 pill；
              附件 pill 可点击预览附件库原件（A-05） */}
          <ContextTokensText text={message.content} onAttachClick={onAttachClick} />
        </div>
        <MessageFooter
          message={message}
          roundSize={roundSize}
          busy={busy}
          locked={locked}
          onEditUserMessage={onEditMessage}
          onRemember={onRemember}
          onRewindRound={onRewindRound}
          onForkRound={onForkRound}
          onDeleteRound={onDeleteRound}
        />
      </div>
    )
  }

  // 子代理运行消息（B-07）：单行摘要（类型 + 描述 + 状态 + 耗时），点击打开
  // 右侧「子代理」抽屉查看完整过程与报告（对齐 ZCode Agent 行的单行摘要边界）；
  // 审批卡按来源挂在它下方
  if (message.subagent) {
    return (
        <SubagentMessageBlock
          message={message}
          confirmNode={subagentConfirmNode}
          onOpenDetail={(agentId, description) => onOpenSubagent?.(agentId, description)}
          onOpenFile={onOpenFile}
          linkHost={linkHost}
        />
    )
  }

  return (
    <div className="flex flex-col gap-1" data-message-id={message.id}>
      <div className="flex items-center gap-1.5">
        <span className="font-heading text-label font-semibold text-muted-foreground">
          {message.modelLabel ?? "助手"}
        </span>
        {message.status === "streaming" ? (
          <span className="text-label text-subtle-foreground">生成中…</span>
        ) : null}
      </div>

      {/* 工作过程内联在本轮消息中（持久化优先，其次活工作流；旧消息回退思考折叠块） */}
      {message.process ? (
        <ProcessBlock process={message.process} onOpenFile={onOpenFile} />
      ) : liveProcess ? (
        <>
          <ProcessTimeline
            steps={liveProcess.state.steps}
            startedAt={liveProcess.state.startedAt}
            endedAt={liveProcess.state.endedAt}
            expanded={liveProcess.expanded}
            onExpand={liveProcess.onExpand}
            onCollapse={liveProcess.onCollapse}
            onOpenFile={onOpenFile}
            live
          />
          {confirmReq ? <ConfirmCard req={confirmReq} /> : null}
        </>
      ) : message.reasoning || message.status === "streaming" ? (
        <ReasoningBlock message={message} />
      ) : null}

      {message.status === "pending" ? (
        <div className="flex items-center gap-1 py-2">
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className="size-1.5 animate-bounce rounded-full bg-subtle-foreground"
              style={{ animationDelay: `${-0.45 + i * 0.15}s` }}
            />
          ))}
        </div>
      ) : (
        <MdLite
          text={message.content}
          final={message.status === "done" || message.status === "error"}
          onPreviewHtml={onPreviewHtml}
          onPreviewMermaid={onPreviewMermaid}
          onOpenFile={onOpenFile}
          linkHost={linkHost}
        />
      )}

      {missingFileRefs.length > 0 ? (
        <div className="mt-0.5 flex items-start gap-1.5 rounded-md border border-status-warning/30 bg-status-warning/8 px-2.5 py-1.5 text-caption leading-relaxed text-status-warning">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">
            本轮回答提到的文件没有实际写入记录：
            {missingFileRefs.join("、")}。点击文件名可确认是否已生成。
          </span>
        </div>
      ) : null}

      {message.status === "streaming" ? (
        <span className="mt-0.5 inline-block h-4 w-0.5 animate-pulse rounded-sm bg-foreground" />
      ) : null}

      {message.status === "error" ? (
        <div className="mt-1 flex flex-col gap-2 rounded-lg border border-status-danger/40 bg-status-danger/8 p-3">
          <div className="flex items-start gap-2 text-body-sm leading-relaxed whitespace-pre-line text-muted-foreground">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-danger" />
            <span className="min-w-0 flex-1 break-all">{message.error ?? "请求失败"}</span>
          </div>
          <div>
            <Button variant="secondary" size="xs" disabled={busy} onClick={() => onRetry(message)}>
              <RotateCw className="size-3" />
              重试
            </Button>
          </div>
        </div>
      ) : null}

      {message.status === "done" && message.retrieval && message.retrieval.hits.length > 0 ? (
        <RetrievalSources
          record={message.retrieval}
          onOpenChunk={onOpenChunkSource}
          onLocateChunk={onLocateChunkSource}
          onOpenKbImage={openHitImage}
        />
      ) : null}

      <MessageFooter
        message={message}
        roundSize={roundSize}
        busy={busy}
        locked={locked}
        onRemember={onRemember}
        onRewindRound={onRewindRound}
        onForkRound={onForkRound}
        onDeleteRound={onDeleteRound}
      />
    </div>
  )
}

/** 熔断（rapid-refill）参数：对标 ZCode（压缩后 <3 工具轮又满 ×3 次 → 停自动压缩），
 * 方寸阁按对话轮计——压缩后不足 2 轮再次触达阈值算快速回填 */
const RAPID_REFILL_ROUND_THRESHOLD = 2
/** 连续快速回填达到该次数即熔断，停止自动压缩（手动 /compact 仍可用且会重置计数） */
const MAX_RAPID_REFILLS = 3

/** 距最近一次压缩新增的对话轮数（未压缩过返回 null） */
function roundsSinceLastCompaction(messages: ChatMessage[]): number | null {
  let lastAt = 0
  for (const message of messages) {
    if (message.compaction && message.compaction.at > lastAt) {
      lastAt = message.compaction.at
    }
  }
  if (!lastAt) {
    return null
  }
  // >= 判定：发送预检压缩与紧随其后的 user 消息可能同毫秒创建（该轮仍算压缩后新增）
  return groupRounds(
    messages.filter((message) => !message.compaction && message.createdAt >= lastAt)
  ).length
}

/**
 * 上下文压缩摘要分隔线：点击展开摘要正文（摘要以 system 轮参与后续请求）。
 * 位置由调用方按压缩时刻定位——压缩发生在哪一轮之后，线就画在哪一轮之后。
 */
function CompactionCard({ message }: { message: ChatMessage }) {
  const info = message.compaction
  const [open, setOpen] = React.useState(false)
  if (!info) {
    return null
  }
  // A-04：摘要来源与压缩请求用量（辅助请求单独记账，与主任务消息 stats 区分）
  const sourceLabel = info.source === "model" ? "模型摘要" : info.source === "fallback" ? "回退摘要" : "摘要"
  const usage = info.usage
  const detail = [
    info.trigger === "auto" ? "自动" : "手动",
    sourceLabel,
    `${info.rounds} 轮`,
    `${formatTokensCompact(info.tokensBefore)} → ${formatTokensCompact(info.tokensAfter)} tok`,
    ...(usage
      ? [`摘要请求 ↑${formatTokensCompact(usage.inputTokens)} ↓${formatTokensCompact(usage.outputTokens)}`]
      : []),
  ].join(" · ")
  return (
    <CompactionDivider
      title={info.trigger === "auto" ? "上下文已自动压缩" : "上下文已压缩"}
      detail={detail}
      open={open}
      onToggle={() => setOpen((current) => !current)}
    >
      <div className="max-h-56 overflow-y-auto rounded-md border border-border bg-field px-2.5 py-2 text-body-sm leading-relaxed whitespace-pre-wrap text-subtle-foreground">
        {message.content}
      </div>
    </CompactionDivider>
  )
}

/** 审批通道中的一条待确认请求（resolve 动作由 ChatView 注入） */
type ActiveConfirm = ConfirmRequest & {
  onAllow: () => void
  onAllowAll: () => void
  /** 「始终允许（本项目）」：落项目级 allow 规则后再执行（B-13） */
  onAlwaysAllow: () => void
  onSkip: () => void
  /** 拒绝（计划审批专用：拒绝后本轮结束） */
  onReject: () => void
  /** 问答卡片提交（approved + 答案；未答题不在答案里） */
  onAnswer: (answers: ConfirmAnswers) => void
}

/** 计划审批卡片（计划模式）：展示实施计划，批准后才进入执行（不受权限模式影响） */
function PlanApprovalCard({ req }: { req: ActiveConfirm }) {
  return (
    <div className="rounded-xl border border-status-info/40 bg-status-info/8 p-3 animate-in fade-in slide-in-from-bottom-1 duration-(--duration-fast) ease-glass">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Lightbulb className="size-4 shrink-0 text-status-info" />
        <span className="font-heading text-body-sm font-semibold text-foreground">计划审批</span>
        <span className="text-label text-subtle-foreground">{req.title}</span>
      </div>
      <pre className="mt-2 overflow-x-auto rounded-md border border-border bg-field px-2.5 py-2 font-mono text-caption leading-relaxed whitespace-pre-wrap text-muted-foreground">
        {req.detail}
      </pre>
      <div className="mt-2 flex items-center gap-1.5">
        <Button variant="default" size="xs" onClick={req.onAllow}>
          <Check className="size-3" />
          批准并执行
        </Button>
        <Button variant="ghost" size="xs" onClick={req.onReject}>
          <X className="size-3" />
          拒绝
        </Button>
      </div>
    </div>
  )
}

/** 变更前确认卡片（confirm / auto 高风险）：写文件 / 执行命令前的审批入口 */
function ChangeConfirmCard({ req }: { req: ActiveConfirm }) {
  return (
    <div className="rounded-xl border border-status-warning/40 bg-status-warning/8 p-3 animate-in fade-in slide-in-from-bottom-1 duration-(--duration-fast) ease-glass">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <ShieldAlert className="size-4 shrink-0 text-status-warning" />
        <span className="font-heading text-body-sm font-semibold text-foreground">变更前确认</span>
        {req.risk === "high" ? (
          <span className="rounded-md border border-status-warning/50 bg-status-warning/12 px-1.5 py-0.5 text-caption font-medium text-status-warning">
            高风险
          </span>
        ) : null}
        <span className="text-label text-subtle-foreground">{req.title}</span>
      </div>
      <pre className="mt-2 overflow-x-auto rounded-md border border-border bg-field px-2.5 py-2 font-mono text-caption leading-relaxed whitespace-pre-wrap text-muted-foreground">
        {req.detail}
      </pre>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <Button variant="default" size="xs" onClick={req.onAllow}>
          <Check className="size-3" />
          允许
        </Button>
        {req.rule ? (
          <Button variant="secondary" size="xs" onClick={req.onAlwaysAllow}>
            <ShieldCheck className="size-3" />
            始终允许（本项目）
          </Button>
        ) : null}
        <Button variant="secondary" size="xs" onClick={req.onAllowAll}>
          本轮不再询问
        </Button>
        <Button variant="ghost" size="xs" onClick={req.onSkip}>
          跳过
        </Button>
      </div>
      {req.rule ? (
        <p className="mt-1.5 text-caption leading-relaxed text-subtle-foreground">
          将记住：{req.rule.label}。仅对本项目后续匹配的请求生效；危险命令仍会逐次询问。
        </p>
      ) : null}
    </div>
  )
}

/** 结构化问答卡片（ask_user_question）：1-4 题，每题 2-4 选项（单选/多选），
 *  每题自动附「其他」自由输入（对标 ZCode：自由输入由客户端提供，模型不得手写）；
 *  一题一步展示：单选选中即前进（最后一题只选中，必须显式点「提交」），多选显式
 *  继续；单题也必须显式提交。答案按题累积，最后一次性回传。允许部分跳过，
 *  全部未答时提交键禁用、用「全部跳过」显式落定。 */
function QuestionConfirmCard({ req }: { req: ActiveConfirm }) {
  const questions = req.questions ?? []
  const [picked, setPicked] = React.useState<Record<number, string[]>>({})
  const [other, setOther] = React.useState<Record<number, string>>({})
  const [step, setStep] = React.useState(0)

  // 题目数量由后端校验归一化（1-4），这里只做空载荷兜底
  if (questions.length === 0) {
    return null
  }

  const lastStep = questions.length - 1
  const currentStep = Math.min(step, lastStep)
  const question = questions[currentStep]

  const otherText = (index: number) => (other[index] ?? "").trim()
  const answered = (index: number) =>
    (picked[index]?.length ?? 0) > 0 || otherText(index) !== ""
  const answeredCount = questions.filter((_, index) => answered(index)).length

  /** 用当前草稿组装答案并回传（题目原文 → 选中项 + 自由输入；未答题不出现在答案里） */
  const submitWith = (
    pickedNow: Record<number, string[]>,
    otherNow: Record<number, string>
  ) => {
    const answers: ConfirmAnswers = {}
    questions.forEach((item, index) => {
      const values = [...(pickedNow[index] ?? [])]
      const free = (otherNow[index] ?? "").trim()
      if (free) {
        values.push(free)
      }
      if (values.length > 0) {
        answers[item.question] = values
      }
    })
    req.onAnswer(answers)
  }

  /** 换到下一题；末题不在这里提交——最后一题（含单题）必须显式点「提交」 */
  const advance = () => {
    if (currentStep < lastStep) {
      setStep(currentStep + 1)
    }
  }

  const choose = (label: string) => {
    const list = picked[currentStep] ?? []
    if (question.multiSelect) {
      // 多选：只 toggle，不前进；用户点「继续 / 提交」
      setPicked({
        ...picked,
        [currentStep]: list.includes(label)
          ? list.filter((item) => item !== label)
          : [...list, label],
      })
      return
    }
    // 单选：选中即替换（不再点选取消）；非末题自动前进，末题只选中
    setPicked({ ...picked, [currentStep]: [label] })
    advance()
  }

  const selected = picked[currentStep] ?? []

  return (
    <div className="rounded-xl border border-status-info/40 bg-status-info/8 p-3 animate-in fade-in slide-in-from-bottom-1 duration-(--duration-fast) ease-glass">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <FileQuestion className="size-4 shrink-0 text-status-info" />
        <span className="font-heading text-body-sm font-semibold text-foreground">请确认</span>
        {questions.length > 1 ? (
          <span className="rounded-md border border-input bg-field px-1.5 py-0.5 text-caption font-medium text-muted-foreground">
            第 {currentStep + 1}/{questions.length} 题
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-1" aria-hidden="true">
          {questions.map((item, index) => (
            <span
              key={item.question}
              className={cn(
                "size-1.5 rounded-full transition-colors",
                index === currentStep
                  ? "bg-brand"
                  : answered(index)
                    ? "bg-muted-foreground"
                    : "bg-accent-strong-hover"
              )}
            />
          ))}
        </span>
        <span className="text-label text-subtle-foreground">
          已答 {answeredCount}/{questions.length} 题
        </span>
      </div>

      <div className="mt-2 flex max-h-[52dvh] flex-col gap-1.5 overflow-y-auto pr-1">
        <div className="flex flex-wrap items-center gap-x-2">
          <span className="rounded-md border border-input bg-field px-1.5 py-0.5 text-caption font-medium text-muted-foreground">
            {question.header}
          </span>
          <span className="text-body-sm font-medium text-foreground">{question.question}</span>
          {question.multiSelect ? (
            <span className="text-caption text-subtle-foreground">可多选</span>
          ) : null}
        </div>
        <div className="flex flex-col gap-1">
          {question.options.map((option) => {
            const active = selected.includes(option.label)
            return (
              <Button
                key={option.label}
                variant="bare"
                onClick={() => choose(option.label)}
                aria-pressed={active}
                className={cn(
                  "flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors duration-(--duration-instant) ease-glass focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "border-brand/60 bg-accent-strong"
                    : "border-border bg-field hover:bg-accent"
                )}
              >
                <span
                  className={cn(
                    "mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border",
                    active ? "border-brand bg-primary text-primary-foreground" : "border-input"
                  )}
                >
                  {active ? <Check className="size-2.5" /> : null}
                </span>
                <span className="flex flex-col">
                  <span className="text-body-sm font-medium text-foreground">{option.label}</span>
                  {option.description ? (
                    <span className="text-label leading-relaxed text-subtle-foreground">{option.description}</span>
                  ) : null}
                </span>
              </Button>
            )
          })}
          <Input
            value={other[currentStep] ?? ""}
            onChange={(event) =>
              setOther((current) => ({ ...current, [currentStep]: event.target.value }))
            }
            onKeyDown={(event) => {
              // 回车 = 继续 / 提交（中文输入法组字中的回车不触发）
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault()
                if (currentStep < lastStep) {
                  advance()
                } else if (answeredCount > 0) {
                  submitWith(picked, other)
                }
              }
            }}
            placeholder="其他：补充说明（可选）"
            aria-label="其他补充说明"
            className="h-8 px-2.5"
          />
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {currentStep > 0 ? (
          <Button variant="ghost" size="xs" onClick={() => setStep(currentStep - 1)}>
            <ChevronLeft className="size-3" />
            上一步
          </Button>
        ) : null}
        {currentStep < lastStep ? (
          <Button
            variant="secondary"
            size="xs"
            onClick={() => advance()}
          >
            继续
            <ChevronRight className="size-3" />
          </Button>
        ) : (
          <Button
            variant="default"
            size="xs"
            onClick={() => submitWith(picked, other)}
            disabled={answeredCount === 0}
          >
            <Check className="size-3" />
            提交
          </Button>
        )}
        <Button variant="ghost" size="xs" onClick={req.onSkip}>
          全部跳过
        </Button>
        <span className="ml-1 text-caption text-subtle-foreground">
          {currentStep < lastStep
            ? "单选题点击即进入下一题；未答题按跳过处理"
            : "确认后助手会按你的选择继续；跳过不等于拒绝"}
        </span>
      </div>
    </div>
  )
}

/** 审批卡片分发：计划审批（info 色）、结构化问答（info 色）与变更前确认（警告色）视觉区分。
 *  来自子代理的审批（B-07 `req.origin`）顶部点明来源——它挂在发起它的子代理消息下方。 */
function ConfirmCard({ req }: { req: ActiveConfirm }) {
  const card = req.kind === "question" ? (
    <QuestionConfirmCard req={req} />
  ) : req.kind === "plan" ? (
    <PlanApprovalCard req={req} />
  ) : (
    <ChangeConfirmCard req={req} />
  )
  if (!req.origin) {
    return card
  }
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5 text-caption text-subtle-foreground">
        <Bot className="size-3.5 text-brand" />
        <span>
          子代理「{req.origin.description}」（{req.origin.agentType}）请求确认——允许 / 拒绝作用于它的这次操作
        </span>
      </div>
      {card}
    </div>
  )
}

/** 主区视图页签（会话 / 产出） */
const VIEW_TABS = [
  { id: "chat", label: "会话", icon: MessagesSquare },
  { id: "output", label: "产出", icon: Package },
] as const

type ChatViewTab = (typeof VIEW_TABS)[number]["id"]

/** 右侧抽屉宽度拖拽范围与持久化（localStorage） */
const DRAWER_WIDTH_KEY = "fangcun-drawer-width"

const DRAWER_WIDTH_DEFAULT = 608
const DRAWER_WIDTH_MIN = 320
const DRAWER_WIDTH_MAX = 760

/** 会话页（main 区）最小宽度：抽屉动态上限与窗口最小尺寸共同保底 */
const CHAT_MIN_WIDTH = 610
/** 侧栏展开占宽（与 workbench sidebar w-[17rem] 对齐；窄窗侧栏悬浮不占宽） */
const SIDEBAR_WIDTH = 272

/** 侧栏当前是否实际占据布局宽度 */
const sidebarOccupiesWidth = (collapsed: boolean) =>
  !window.matchMedia(NARROW_QUERY).matches && !collapsed

/**
 * 宽度收口：静态范围 + 动态上限。
 * 动态上限 = 窗口宽 − 侧栏占位 − 会话页最小宽（610），保证主区永不被抽屉挤穿；
 * 窗口极窄（可用 < 抽屉下限）时退回下限，优先会话页（窗口 min 930 已兜底）。
 */
const fitDrawerWidth = (value: number, sidebarOccupied: boolean) => {
  const max = Math.max(
    DRAWER_WIDTH_MIN,
    Math.min(
      DRAWER_WIDTH_MAX,
      window.innerWidth - (sidebarOccupied ? SIDEBAR_WIDTH : 0) - CHAT_MIN_WIDTH
    )
  )
  return Math.min(Math.max(value, DRAWER_WIDTH_MIN), max)
}

/**
 * 从完成回复中提取代码块产出（``` 围栏，split 解析；每块视为一个挂载文件）。
 * 纯字符串解析，无任何执行语义：文件名仅用于卡片展示与抽屉页签。
 */
type CodeArtifact = {
  id: string
  name: string
  language: string
  code: string
  lines: number
  /** 后端解析的结构化文档（工作区真实文件预览） */
  doc?: DocContent
  /** 不可预览原因 */
  unsupportedReason?: string
  /** 加载中占位 */
  pending?: boolean
  /** 工作区真实文件（智能体本轮写入；点击走 fs_preview_file 预览） */
  workspacePath?: string
  /** 后端显式声明的临时文件标记（write_file / edit_file 的 temporary 入参） */
  temporary?: boolean
}

/** 真实工作区条目 → 抽屉文件列表的图标类别（扩展名粗分类） */
function workspaceEntryKind(
  path: string
): "md" | "zip" | "html" | "file" {
  const ext = path.split(".").pop()?.toLowerCase() ?? ""
  if (ext === "md" || ext === "markdown") return "md"
  if (ext === "zip" || ext === "rar" || ext === "7z" || ext === "tar" || ext === "gz") return "zip"
  if (ext === "html" || ext === "htm") return "html"
  return "file"
}

/** 语言 → 展示用扩展名（仅决定兜底文件名的后缀，不参与任何运行行为） */
const LANGUAGE_EXT: Record<string, string> = {
  typescript: "ts", ts: "ts", tsx: "tsx", javascript: "js", js: "js", jsx: "jsx",
  python: "py", json: "json", html: "html", css: "css", scss: "scss",
  markdown: "md", yaml: "yml", sql: "sql", go: "go", java: "java",
  text: "txt", diff: "diff", xml: "xml",
}

/** 从围栏信息串解析文件名：支持 `file=` / `path=` / `filename=` / `title=` 属性、语言后的裸文件名 token；兜底按语言合成 */
function parseArtifactName(info: string, language: string, index: number): string {
  const tokens = info.split(/\s+/)
  let fromAttr: string | null = null
  let bareName: string | null = null
  for (const token of tokens.slice(1)) {
    const eq = token.indexOf("=")
    if (eq > 0) {
      const key = token.slice(0, eq).toLowerCase()
      const allowed = key === "file" || key === "path" || key === "filename" || key === "title"
      if (allowed) {
        let value = token.slice(eq + 1)
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1)
        }
        value = value.trim()
        if (value) {
          fromAttr = value
        }
      }
    } else if (!bareName && /^[\p{L}\p{N}][\p{L}\p{N}._-]*\.[A-Za-z0-9]{1,8}$/u.test(token)) {
      bareName = token
    }
  }
  const picked = fromAttr ?? bareName
  if (picked) {
    const segments = picked.split(/[\\/]/)
    const name = segments[segments.length - 1].trim()
    if (name) {
      return name
    }
  }
  return `snippet-${index}.${LANGUAGE_EXT[language.toLowerCase()] ?? "txt"}`
}

/** 一轮对话的产出分组（分组名取该轮用户输入） */
type ArtifactRound = {
  key: string
  title: string
  createdAt: number
  artifacts: CodeArtifact[]
}

/** 解析写入行数变化（"+12" / "+3 / -1"）；旧消息没有总行数时用于累加回退 */
function parseLineDelta(delta: string): { added: number; removed: number } | null {
  const text = delta.trim()
  if (!text.startsWith("+")) {
    return null
  }
  const [addedPart, removedPart] = text.slice(1).split("/")
  const added = Number(addedPart.trim())
  if (!Number.isFinite(added)) {
    return null
  }
  if (removedPart === undefined) {
    return { added, removed: 0 }
  }
  const removedText = removedPart.trim()
  if (!removedText.startsWith("-")) {
    return null
  }
  const removed = Number(removedText.slice(1))
  if (!Number.isFinite(removed)) {
    return null
  }
  return { added, removed }
}

/**
 * 本轮智能体真实写入的工作区文件（过程块 file_write 步骤的事实来源，
 * 与后端 TurnResult.written 同源）：已批准且真实落盘的步骤逐个登记，
 * 同路径保留最后一次状态。有真实文件时产出页签只显示它们——不再从
 * 回复正文的代码围栏解析（那会把模型重复生成的内容当成文件）。
 */
function collectWrittenFiles(process?: MessageProcess): CodeArtifact[] {
  if (!process) {
    return []
  }
  const byPath = new Map<string, CodeArtifact>()
  /** 每个路径的累计总行数（新消息直接用后端 lines；旧消息按 lineDelta 累加） */
  const lineTotals = new Map<string, number>()
  for (const step of process.steps) {
    if (step.kind !== "file_write" || !step.payload.path || step.payload.simulated) {
      continue
    }
    if (step.payload.confirm === "skipped" || step.status !== "done") {
      continue
    }
    const path = step.payload.path
    const name = path.split("/").pop() ?? path
    const delta = parseLineDelta(step.payload.lineDelta ?? "")
    const prior = lineTotals.get(path)
    let lines = prior ?? 0
    if (typeof step.payload.lines === "number") {
      // A-31：后端返回写入后的真实总行数（新建 / 修改都准确）
      lines = step.payload.lines
      lineTotals.set(path, lines)
    } else if (delta && prior !== undefined) {
      // 旧消息：从首次创建的 +N 起，按后续 +A / -R 累计
      lines = Math.max(0, prior + delta.added - delta.removed)
      lineTotals.set(path, lines)
    } else if (delta && step.payload.created && delta.removed === 0) {
      // 旧消息：首次创建即 "+N"（旧文件为空，新增行数就是总行数）
      lines = delta.added
      lineTotals.set(path, lines)
    }
    byPath.set(path, {
      id: `ws:${path}`,
      name,
      language: name.includes(".") ? (name.split(".").pop() ?? "") : "",
      code: "",
      lines,
      workspacePath: path,
      ...(step.payload.temporary ? { temporary: true } : {}),
    })
  }
  return [...byPath.values()]
}

/**
 * 按对话轮次分组提取产出：优先用本轮真实写入的工作区文件——其中过程文件
 * （辅助脚本、临时数据等，见 @/lib/artifact-classify）不进产出页，轨迹页签
 * 仍完整可查；没有真实写入的轮次回退解析完成回复中的 ``` 围栏（纯字符串
 * 解析，无任何执行语义）。本轮写入全部被判为过程时：若存在非 temporary 的
 * 真实文件，说明产出就是这些文件本身，不回退围栏；若全是临时脚本，则回退
 * 解析回答围栏（避免只写 temp/*.py 的轮次把交付内容整轮吞掉）。
 */
function extractArtifactRounds(messages: ChatMessage[]): ArtifactRound[] {
  const fence = String.fromCharCode(96).repeat(3)
  const rounds: ArtifactRound[] = []
  let counter = 0
  for (const round of groupRounds(messages)) {
    // 优先：本轮真实写入的文件（跨 assistant 消息按路径去重）
    const written: CodeArtifact[] = []
    const seenPaths = new Set<string>()
    for (const message of round.messages) {
      for (const artifact of collectWrittenFiles(message.process)) {
        if (artifact.workspacePath && !seenPaths.has(artifact.workspacePath)) {
          seenPaths.add(artifact.workspacePath)
          written.push(artifact)
        }
      }
    }
    if (written.length > 0) {
      // 引用兜底素材：本轮各 assistant 回复正文（模型按提示词约定引用交付路径）
      const finalText = round.messages
        .filter((message) => message.role === "assistant" && !message.compaction)
        .map((message) => message.content)
        .join("\n")
      const artifacts = written.filter(
        (artifact) =>
          classifyWrittenArtifact({
            path: artifact.workspacePath!,
            temporary: artifact.temporary,
            finalText,
          }) === "artifact"
      )
      if (artifacts.length > 0) {
        const last = round.messages[round.messages.length - 1]
        rounds.push({
          key: round.key,
          title: round.title,
          createdAt: last.createdAt,
          artifacts,
        })
        continue
      }
      // 全部写入被判为过程文件：若存在真实（非 temporary）文件，保持「有写入
      // 就不回退围栏」的旧口径——那些源码 / 数据文件本身就是本轮产出；若全是
      // 临时脚本（模型常只写 temp/*.py），落回回答围栏，避免整轮产出被吞掉。
      if (written.some((artifact) => !artifact.temporary)) {
        continue
      }
    }
    // 回退：回复正文的代码围栏
    const artifacts: CodeArtifact[] = []
    for (const message of round.messages) {
      if (message.role !== "assistant" || message.status !== "done" || message.compaction) {
        continue
      }
      const segments = message.content.split(fence)
      for (let index = 1; index < segments.length; index += 2) {
        const segment = segments[index]
        const newlineIndex = segment.indexOf("\n")
        const info = (newlineIndex === -1 ? segment : segment.slice(0, newlineIndex)).trim()
        const language = info.split(/\s+/)[0] || "text"
        const code = newlineIndex === -1 ? "" : segment.slice(newlineIndex + 1)
        // mermaid 是图表（有专属查看器），不算挂载文件
        if (!code.trim() || language.toLowerCase() === "mermaid") {
          continue
        }
        counter += 1
        artifacts.push({
          id: `${message.id}-${index}`,
          name: parseArtifactName(info, language, counter),
          language,
          code,
          lines: code.split("\n").length,
        })
      }
    }
    if (artifacts.length > 0) {
      const last = round.messages[round.messages.length - 1]
      rounds.push({
        key: round.key,
        title: round.title,
        createdAt: last.createdAt,
        artifacts,
      })
    }
  }
  return rounds
}

/** 文件类型 → 卡片图标（与抽屉查看器分类同口径） */
const FILE_KIND_META: Record<FileViewerKind, { Icon: LucideIcon; color: string }> = {
  html: { Icon: Globe, color: "text-status-info" },
  markdown: { Icon: FileText, color: "text-doc-md" },
  svg: { Icon: Image, color: "text-status-success" },
  table: { Icon: FileSpreadsheet, color: "text-status-success" },
  richtext: { Icon: FileText, color: "text-doc-md" },
  slides: { Icon: Presentation, color: "text-doc-slides" },
  pdf: { Icon: FileText, color: "text-file-pdf" },
  image: { Icon: Image, color: "text-file-image" },
  code: { Icon: FileCode2, color: "text-doc-code" },
  placeholder: { Icon: FileQuestion, color: "text-subtle-foreground" },
}

/** 产出页签：按对话轮次分组的文件卡片（分组名 = 该轮用户输入，一行截断），点击经右侧抽屉预览 */
function ArtifactsView({
  messages,
  onPreviewFile,
}: {
  messages: ChatMessage[]
  onPreviewFile: (artifact: CodeArtifact) => void
}) {
  const { copiedId, copy } = useCopyArtifact()
  const rounds = React.useMemo(() => extractArtifactRounds(messages), [messages])
  /** 产出分组的用户展开 / 收起覆盖（默认仅最新一轮展开） */
  const [roundOpen, setRoundOpen] = React.useState<Record<string, boolean>>({})
  const toggleRound = (key: string) => {
    setRoundOpen((current) => ({ ...current, [key]: !current[key] }))
  }
  const isRoundOpen = (round: ArtifactRound, index: number): boolean => {
    const explicit = roundOpen[round.key]
    if (explicit !== undefined) {
      return explicit
    }
    return index === rounds.length - 1
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
      <div className={`mx-auto flex ${CONVERSATION_COLUMN_CLASS} flex-col gap-4`}>
        {rounds.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-20 text-center">
            <span className="grid size-10 place-items-center rounded-xl border border-border bg-card text-subtle-foreground">
              <Package className="size-5" />
            </span>
            <p className="font-heading text-body font-semibold text-muted-foreground">还没有产出文件</p>
            <p className="text-label text-subtle-foreground">
              回复中的代码块会以文件卡片挂载在这里，点击可在侧边栏预览
            </p>
          </div>
        ) : (
          rounds.map((round, index) => {
            const expanded = isRoundOpen(round, index)
            return (
              <div key={round.key} className="flex flex-col gap-2">
                <Button
                  variant="bare"
                  onClick={() => toggleRound(round.key)}
                  aria-expanded={expanded}
                  aria-label={expanded ? "收起该轮产出" : "展开该轮产出"}
                  className="group/round flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors duration-(--duration-instant) ease-glass hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ChevronDown
                    className={cn(
                      "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-(--duration-shift) ease-spring",
                      !expanded && "-rotate-90"
                    )}
                  />
                  <span
                    className="min-w-0 flex-1 truncate font-heading text-body-sm font-medium text-muted-foreground"
                    title={round.title}
                  >
                    {round.title}
                  </span>
                  <span className="shrink-0 text-label text-subtle-foreground tabular-nums">
                    {round.artifacts.length} 个文件 · {formatMessageTime(round.createdAt)}
                  </span>
                </Button>
                {expanded ? (
                  <div className="grid grid-cols-1 gap-2.5 *:min-w-0 sm:grid-cols-2">
                    {round.artifacts.map((artifact) => {
                      const kind = detectFileViewer(artifact.name, artifact.language)
                      const { Icon, color } = FILE_KIND_META[kind]
                      return (
                <Button
                  key={artifact.id}
                  variant="bare"
                  aria-label={`预览文件 ${artifact.name}`}
                  onClick={() => onPreviewFile(artifact)}
                  className="lite group flex flex-col items-stretch gap-2 rounded-xl p-3 text-left transition-colors duration-(--duration-instant) ease-glass hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex items-center gap-2">
                    <Icon className={cn("size-4 shrink-0", color)} />
                    <span
                      className="min-w-0 flex-1 truncate text-body-sm font-semibold text-foreground"
                      title={artifact.name}
                    >
                      {artifact.name}
                    </span>
                    <span
                      role="button"
                      tabIndex={0}
                      aria-label={`复制文件 ${artifact.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        void copy(artifact)
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.stopPropagation()
                          void copy(artifact)
                        }
                      }}
                      className={cn(
                        "grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-hidden transition-colors duration-(--duration-instant) ease-glass hover:bg-accent-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                        copiedId === artifact.id && "text-status-success"
                      )}
                    >
                      {copiedId === artifact.id ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Copy className="size-3.5" />
                      )}
                    </span>
                  </span>
                  <span className="flex items-center gap-1.5 text-caption text-subtle-foreground">
                    <span className="rounded-md border border-border px-1.5 py-0.5 font-medium text-muted-foreground">
                      {FILE_KIND_LABEL[kind]}
                    </span>
                    <span className="rounded-md border border-border px-1.5 py-0.5 font-medium text-muted-foreground">
                      {artifact.language}
                    </span>
                    <span className="tabular-nums">{artifact.lines} 行</span>
                    <span className="min-w-0 flex-1" />
                    <span className="flex items-center gap-0.5 font-medium text-muted-foreground opacity-0 transition-opacity duration-(--duration-instant) ease-glass group-hover:opacity-100">
                      预览
                      <PanelRight className="size-3" />
                    </span>
                  </span>
                </Button>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

/** 产出代码块复制（统一 hook 管反馈；多产出按 id 记录完成态） */
function useCopyArtifact(): {
  copiedId: string | null
  copy: (artifact: CodeArtifact) => Promise<void>
} {
  const { copy } = useCopyToClipboard()
  const [copiedId, setCopiedId] = React.useState<string | null>(null)
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  React.useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
      }
    }
  }, [])
  const copyArtifact = React.useCallback(
    async (artifact: CodeArtifact) => {
      const ok = await copy(artifact.code)
      if (!ok) {
        return
      }
      setCopiedId(artifact.id)
      if (timerRef.current) {
        clearTimeout(timerRef.current)
      }
      timerRef.current = setTimeout(() => setCopiedId(null), 1600)
    },
    [copy]
  )
  return { copiedId, copy: copyArtifact }
}

/** 会话详情页：头部（标题/项目/统计汇总）+ 消息流 + 底部 Composer（真实收发） */
export function ChatView({
  sessionId,
  onCreateProject,
  searchTarget,
  onSearchTargetHandled,
}: {
  sessionId: string
  onCreateProject: () => void
  /** 任务搜索结果定位（B-16）：打开会话后滚动到命中消息块 */
  searchTarget?: { messageId: string; seq: number } | null
  /** 定位处理完毕（含目标消息缺席）：父组件据此清除一次性目标 */
  onSearchTargetHandled?: (seq: number) => void
}) {
  const {
    sessions,
    projects,
    providers,
    composer,
    setComposer,
    appendMessage,
    updateMessage,
    deleteMessages,
    applyCompaction,
    forkSession,
    rewindSession,
    setSessionModel,
    setSessionComposer,
    applyGeneratedTitle,
    resetSessionTitleForEdit,
    clearAutoStart,
    filesRequest,
    sidebarCollapsed,
    setSidebarCollapsed,
    settingsSection,
    openSettings,
    requestDocLocate,
    getSession,
    enqueueInput,
    removeQueuedInput,
    setQueuedInputMode,
  } = useWorkbench()
  const {
    states: processStates,
    push: pushProcess,
    start: startProcess,
    stop: stopProcess,
    isExpanded: isProcessExpanded,
    expand: expandProcess,
    collapse: collapseProcess,
    snapshot: snapshotProcess,
    generatingSessionIds,
    getGeneratingSessionIds,
    startGeneratingSession,
    stopGeneratingSession,
    pendingConfirms,
    requestSessionConfirm,
    resolveSessionConfirm,
    clearSessionConfirm,
  } = useProcessFlow()
  const processState: ProcessState | undefined = processStates[sessionId]
  const { provider, model } = useSelectedModel()
  /** 项目关联的知识库（检索本身已后端化：循环进程内直调 kb，装载在 Rust 侧完成） */
  const [knowledgeBases] = useKnowledgeBases()
  const { toast } = useToast()
  /**
   * busy 按会话派生（A-18 并行）：切到其它会话再切回，
   * 生成中的会话仍显示停止按钮；其它会话的生成不影响本会话。
   */
  const busy = generatingSessionIds.includes(sessionId)
  /** 当前选中会话 id 的同步镜像：异步轮次（含后台会话）里判断是否应回写全局 composer（B-04）。
   *  用 effect 同步（渲染期写 ref 违反 react-hooks/refs，与 sessionsRef 同一先例）。 */
  const selectedSessionIdRef = React.useRef(sessionId)
  React.useEffect(() => {
    selectedSessionIdRef.current = sessionId
  }, [sessionId])
  /** 自动标题请求按会话去重（首轮重试 / 队列并发时避免重复请求） */
  const titleRequestsRef = React.useRef(new Set<string>())
  /** 会话重命名弹窗（B-12：标题来源标记 custom，自动标题不再覆盖） */
  const [renameOpen, setRenameOpen] = React.useState(false)
  /** 并行生成上限（超出时提示等待，避免同时堆太多轮请求打爆端点） */
  const MAX_PARALLEL_GENERATIONS = 3
  const atParallelLimit =
    !busy && generatingSessionIds.length >= MAX_PARALLEL_GENERATIONS

  /**
   * 一轮生成的目标配置（B-04）：runTurn 不再依赖「当前选中会话」的渲染闭包，
   * 队列泵可在任意会话（含后台会话）上发起新一轮。
   */
  type TurnTarget = {
    sessionId: string
    provider: Provider
    model: ModelConfig
    mode: ComposerState["mode"]
    planMode: boolean
    thinking: string
    workspaceRoots: string[]
    /** 项目级权限规则归属（B-13）：无项目为 null，后端不读写持久规则 */
    projectId: string | null
  }

  /** 按会话记录解析目标配置：模型按 session.modelId 找供应商（回退首个可用模型），
   *  模式 / 计划 / 思考强度取会话记录（回退全局偏好），工作区取会话项目 */
  const resolveTurnTarget = React.useCallback(
    (targetSessionId: string): TurnTarget | null => {
      // 优先用渲染态快照：React 子组件 effect 早于父级 store 的 sessionsRef 同步，
      // 主页新建会话的 autoStart effect 里 getSession 可能还读不到该会话。
      const targetSession =
        sessions.find((item) => item.id === targetSessionId) ??
        getSession(targetSessionId)
      if (!targetSession) {
        return null
      }
      const prefs = loadComposerPrefs()
      const wantedModelId = targetSession.modelId ?? prefs.modelId ?? null
      const candidates = providers
        .filter((item) => item.enabled)
        .flatMap((item) =>
          item.models.map((config) => ({ provider: item, model: config }))
        )
      const picked =
        candidates.find(
          ({ model: config }) =>
            config.id === wantedModelId && config.enabled && isGenerativeModel(config)
        ) ??
        candidates.find(({ model: config }) => config.enabled && isGenerativeModel(config)) ??
        null
      if (!picked) {
        return null
      }
      const project = projects.find((item) => item.id === targetSession.projectId) ?? null
      return {
        sessionId: targetSessionId,
        provider: picked.provider,
        model: picked.model,
        mode: targetSession.mode ?? prefs.mode,
        planMode:
          typeof targetSession.plan === "boolean" ? targetSession.plan : prefs.plan,
        thinking: normalizeReasoningLevel(
          picked.model.reasoningLevels,
          targetSession.modelId ? targetSession.thinking ?? "" : prefs.thinking ?? ""
        ),
        workspaceRoots: (project?.folders ?? [])
          .map((folder) => folder.path)
          .filter((path) => path.trim().length > 0),
        projectId: targetSession.projectId,
      }
    },
    [getSession, providers, projects, sessions]
  )
  /** 达到模型上下文 85% 时自动压缩（用户可在上下文面板里关闭） */
  const [autoCompact, setAutoCompact] = useLocalState("fangcun-auto-compact", true)
  /** 批量管理模式：按轮勾选删除 */
  const [manageMode, setManageMode] = React.useState(false)
  const [selectedRounds, setSelectedRounds] = React.useState<Set<string>>(new Set())
  const [batchConfirmOpen, setBatchConfirmOpen] = React.useState(false)
  /** 主区视图页签：会话 / 轨迹 / 产出 */
  const [activeView, setActiveView] = React.useState<ChatViewTab>("chat")
  /** 右侧抽屉侧边栏（工具页签状态提升，关闭后保留） */
  const [drawerOpen, setDrawerOpen] = React.useState(false)
  const [drawerTabs, setDrawerTabs] = React.useState<DrawerTab[]>([])
  const [activeDrawerTabId, setActiveDrawerTabId] = React.useState<string | null>(null)
  /** B-26：模型请求的浏览器导航（seq 递增触发 BrowserPanel 重挂载） */
  const [browserNav, setBrowserNav] = React.useState<BrowserNavRequest | null>(null)
  const browserNavSeqRef = React.useRef(0)
  // 抽屉页签的同步镜像：openFilePreview 被 openWorkspaceFile 的 useCallback 缓存，
  // 若直接读渲染闭包里的 drawerTabs 会拿到陈旧快照——「先开 pending 页签、解析完成
  // 再原位刷新」的第二笔更新查不到刚开的页签，结果开出第二个页签（一个卡加载中）。
  // 渲染期不写 ref（react-hooks/refs）：提交后镜像最新页签；读取方全部是事件回调
  // 链路（点击 / IPC 解析回填），必晚于本 effect 执行，读到的都是最新值。
  const drawerTabsRef = React.useRef<DrawerTab[]>([])
  React.useEffect(() => {
    drawerTabsRef.current = drawerTabs
  }, [drawerTabs])
  /** 抽屉宽度（左缘手柄拖拽调整，localStorage 持久化；动态上限保住会话页 ≥610） */
  const [drawerWidth, setDrawerWidth] = React.useState(() => {
    const stored = Number(localStorage.getItem(DRAWER_WIDTH_KEY))
    const base = Number.isFinite(stored) && stored > 0 ? stored : DRAWER_WIDTH_DEFAULT
    return fitDrawerWidth(base, sidebarOccupiesWidth(sidebarCollapsed))
  })
  /** 抽屉全屏：占掉会话页 */
  const [drawerFull, setDrawerFull] = React.useState(false)
  /** 知识库图片大图查看器：证据卡缩略图 / 分段预览 / 正文 kbimg: 点击打开 */
  const [kbImageView, setKbImageView] = React.useState<KbImageView | null>(null)
  /** Ctrl + 反引号 聚焦信号：终端页签已激活时递增，终端面板据此聚焦 xterm */
  const [terminalFocusSeq, setTerminalFocusSeq] = React.useState(0)
  /** 拖拽过程中的最新宽度（pointerup 时持久化） */
  const dragWidthRef = React.useRef(drawerWidth)
  /** 抽屉宽度容器：拖拽期间直接改其 style.width，绕开 React 重渲染 */
  const drawerBoxRef = React.useRef<HTMLDivElement>(null)
  /** 拖拽进行中标记：期间宽度由手柄 pointermove 直写 DOM，状态同步 layout effect 让位 */
  const drawerResizingRef = React.useRef(false)
  /** 拖拽 rAF 句柄：合并同一帧内的多次 pointermove，避免布局抖动 */
  const resizeRafRef = React.useRef(0)
  /** 宽度不进 React 受控 style（渲染期读 ref 会与拖拽打架，react-hooks/refs）：
   *  非拖拽时由本 layout effect 把 state 同步到 DOM（paint 前执行，首帧无闪烁）；
   *  拖拽中容器重渲染不再触碰 style.width，从根上消除打回。
   *  deps 含 drawerOpen/drawerFull：非全屏容器随分支重新挂载时 ref 是新节点需重放宽度 */
  React.useLayoutEffect(() => {
    if (drawerResizingRef.current) {
      return
    }
    const box = drawerBoxRef.current
    if (box) {
      // 全屏分支由 flex-1 接管宽度，清掉常规态写入的固定宽度
      box.style.width = drawerFull ? "" : `${drawerWidth}px`
    }
  }, [drawerWidth, drawerOpen, drawerFull])

  // 会话页最小宽 610 保障 ①：打开抽屉时若侧栏展开会让主区跌破 610（窗口太窄），
  // 自动折叠侧栏让位（窄窗侧栏本就悬浮不占宽，无需处理）
  React.useEffect(() => {
    if (!drawerOpen || drawerFull) {
      return
    }
    if (
      sidebarOccupiesWidth(sidebarCollapsed) &&
      window.innerWidth - SIDEBAR_WIDTH - CHAT_MIN_WIDTH < DRAWER_WIDTH_MIN
    ) {
      setSidebarCollapsed(true)
    }
  }, [drawerOpen, drawerFull, sidebarCollapsed, setSidebarCollapsed])

  // 会话页最小宽 610 保障 ②：窗口变窄时重适配抽屉宽度（拖拽中让位给 DOM 直写）
  React.useEffect(() => {
    if (!drawerOpen || drawerFull) {
      return undefined
    }
    const onResize = () => {
      if (drawerResizingRef.current) {
        return
      }
      setDrawerWidth((current) =>
        fitDrawerWidth(current, sidebarOccupiesWidth(sidebarCollapsed))
      )
    }
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [drawerOpen, drawerFull, sidebarCollapsed])
  /** 「本轮不再询问」记忆（按会话索引：A-18 并行时一个会话的放行授权绝不外溢到
   *  另一会话的审批；每轮生成开始时重置本会话）。模块级共享：子代理续轮同读 */
  const allowAllRef = turnAllowAll
  /** 输入框句柄（B-04：队列项「编辑」回填文本） */
  const composerRef = React.useRef<ComposerHandle>(null)
  const scrollRef = React.useRef<HTMLDivElement>(null)
  /** 消息流内容列（ResizeObserver 观察其高度：异步块渲染完成后保持吸底） */
  const contentRef = React.useRef<HTMLDivElement>(null)
  const stickToBottomRef = React.useRef(true)
  /**
   * 用户主动离开底部的标记：滚轮上滚 / 触摸 / 滚动条拖动时置位。
   * 内容增长（含浏览器 scroll anchoring 自动调整）触发的 scroll 事件不改变此标记，
   * 避免生成过程中任务清单 / 代码块渲染把自动滚动误打断。
   */
  const userScrolledRef = React.useRef(false)
  /** 离开底部时显示「回到底部」悬浮按钮（回到底部后隐藏） */
  const [showScrollToBottom, setShowScrollToBottom] = React.useState(false)
  /** 离开会话页签前的消息流滚动位置（切回时恢复） */
  const scrollTopRef = React.useRef(0)
  /** 上一次 scroll 事件的内容高度：区分「用户上滚」与「内容在上方增长导致的锚定位移」 */
  const scrollHeightRef = React.useRef(0)
  /**
   * 发起新一轮时强制回到吸底态：解除「用户已上滚」标记 + 置吸底 + 立即贴底。
   * 上滚翻历史后再发消息，视图若停在旧位置会看不到本轮问答；即时滚动先定位
   * 当前底部，新消息 commit 后由既有 effect（messages.length / tailContent）继续跟底。
   */
  const forceStickToBottom = React.useCallback(() => {
    userScrolledRef.current = false
    stickToBottomRef.current = true
    setShowScrollToBottom(false)
    const el = scrollRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [])
  /** 轮次导航：各轮锚点元素（ref 回调注册/注销）与当前视口所在轮 */
  const roundRefs = React.useRef(new Map<string, HTMLDivElement>())
  const [activeRoundKey, setActiveRoundKey] = React.useState<string | null>(null)

  const session = sessions.find((item) => item.id === sessionId)

  /**
   * 会话级隔离 —— 偏好配置单一来源：会话有记录用会话的，无记录回退全局默认
   *（fangcun-composer：主页 / 新会话的初始配置）。切换会话时绝不继承上一个会话的选择。
   */
  const preferredComposer = React.useMemo(() => {
    if (!session) {
      return null
    }
    const prefs = loadComposerPrefs()
    const modelId = session.modelId ?? prefs.modelId ?? null
    const model = modelId
      ? providers.flatMap((provider) => provider.models).find((item) => item.id === modelId)
      : undefined
    return {
      mode: session.mode ?? prefs.mode,
      plan: typeof session.plan === "boolean" ? session.plan : prefs.plan,
      modelId,
      // 会话恢复时同样做档位归一：模型改档后旧会话不会把失效档位带回 composer
      thinking: normalizeReasoningLevel(
        model?.reasoningLevels,
        session.modelId ? session.thinking ?? "" : prefs.thinking ?? ""
      ),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    session?.id,
    session?.modelId,
    session?.thinking,
    session?.mode,
    session?.plan,
    providers,
  ])

  // 会话级隔离 —— 恢复：切回该会话 / 刷新时，composer 恢复为该会话的偏好配置
  //（权限模式 / 计划模式 / 模型 / 推理强度）
  React.useEffect(() => {
    if (!preferredComposer) {
      return
    }
    const patch: Partial<ComposerState> = {}
    if (preferredComposer.modelId) {
      const recorded = providers
        .flatMap((provider) => provider.models.map((model) => ({ provider, model })))
        .find(({ model }) => model.id === preferredComposer.modelId)
      if (recorded) {
        if (
          composer.providerId !== recorded.provider.id ||
          composer.modelId !== recorded.model.id
        ) {
          patch.providerId = recorded.provider.id
          patch.modelId = recorded.model.id
        }
        if (composer.thinking !== preferredComposer.thinking) {
          patch.thinking = preferredComposer.thinking
        }
      }
    }
    if (preferredComposer.mode !== composer.mode) {
      patch.mode = preferredComposer.mode
    }
    if (preferredComposer.plan !== composer.plan) {
      patch.plan = preferredComposer.plan
    }
    if (Object.keys(patch).length > 0) {
      setComposer(patch)
    }
    // 仅响应会话记录与供应商变化（composer 由本 effect 恢复，不反向触发）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preferredComposer, providers])

  // 会话级隔离 —— 回写：用户在会话页改模式 / 模型后立即写入会话，其它会话与主页草稿
  // 不受影响。只在 composer「相对上一帧发生变化」时回写：恢复 effect 调度 setComposer 的
  // 那一轮，本 effect 读到的还是恢复前的旧值，若按「与 session 的差异」回写会把旧值
  // 覆盖进 session，与恢复 effect 形成无限循环；按「变化」回写则恢复落地值恰与 session
  // 相等而自然静默。刚进入会话的首轮只把「无记录」字段初始化为偏好配置。
  const syncedSessionRef = React.useRef<string | null>(null)
  const prevComposerRef = React.useRef(composer)
  React.useEffect(() => {
    const prev = prevComposerRef.current
    prevComposerRef.current = composer
    if (!session) {
      return
    }
    if (syncedSessionRef.current !== session.id) {
      syncedSessionRef.current = session.id
      if (preferredComposer) {
        if (session.mode === undefined || session.plan === undefined) {
          setSessionComposer(sessionId, {
            mode: preferredComposer.mode,
            plan: preferredComposer.plan,
          })
        }
        if (
          !session.modelId &&
          preferredComposer.modelId &&
          providers.some((provider) =>
            provider.models.some((model) => model.id === preferredComposer.modelId)
          )
        ) {
          setSessionModel(sessionId, preferredComposer.modelId, preferredComposer.thinking)
        }
      }
      return
    }
    if (
      (composer.mode !== prev.mode || composer.plan !== prev.plan) &&
      (composer.mode !== session.mode || composer.plan !== session.plan)
    ) {
      setSessionComposer(sessionId, { mode: composer.mode, plan: composer.plan })
    }
    if (
      (composer.modelId !== prev.modelId || composer.thinking !== prev.thinking) &&
      composer.modelId &&
      (composer.modelId !== session.modelId ||
        composer.thinking !== (session.thinking ?? ""))
    ) {
      setSessionModel(sessionId, composer.modelId, composer.thinking ?? "")
    }
  }, [session, composer, sessionId, preferredComposer, providers, setSessionComposer, setSessionModel])

  // 消息长度 / 流式内容 / 活工作流步骤变化时自动吸底（用户上滚则暂停跟随）
  const messages = React.useMemo(() => session?.messages ?? [], [session])
  const tailContent = messages[messages.length - 1]?.content ?? ""
  /**
   * 活工作流的「活动签名」：步骤数 + 全部步骤文本长度之和 + 运行中步骤数。
   * 并行批次（B-02）里增长的可能是非末尾步骤，只看最后一步会漏吸底；
   * 运行中步骤数变化则覆盖「瞬时完成、无 delta」的状态跃迁。
   */
  const liveActivity = processState
    ? processState.steps.length > 0
      ? `${processState.steps.length}:${processState.steps.reduce(
          (sum, step) => sum + step.text.length,
          0
        )}:${processState.steps.filter(
          (step) => step.status === "created" || step.status === "streaming"
        ).length}`
      : "0"
    : ""
  /** 压缩摘要（不参与轮次分组；按压缩发生的时间点在轮次序列中定位渲染） */
  const summaryMessage = React.useMemo(
    () => messages.find((message) => message.compaction) ?? null,
    [messages]
  )
  const rounds = React.useMemo(() => groupRounds(messages), [messages])
  /** 本会话的子代理运行消息（B-07：独立会话页签 / 浮动胶囊共用数据源） */
  const sessionSubagents = React.useMemo(
    () => messages.filter((message) => message.subagent),
    [messages]
  )
  /** 最后一条真实 user 消息 id（B-18：只有它能进入编辑） */
  const latestUserId = React.useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message.role === "user" && !message.compaction) {
        return message.id
      }
    }
    return null
  }, [messages])
  /**
   * 压缩卡片在轮次序列中的插入位置：压缩时刻之后新增的轮次之前（= 保留轮次之后）。
   * 压缩发生在轮末，compaction.at 晚于全部保留轮的 createdAt——按轮首消息时间比较，
   * 找到第一个晚于压缩时刻的轮次即为分界（旧数据同样正确：旧摘要 at 早于其后的轮次）。
   */
  const summarySplitIndex = React.useMemo(() => {
    if (!summaryMessage) {
      return rounds.length
    }
    const at = summaryMessage.compaction?.at ?? 0
    // >= 判定：发送预检压缩与紧随其后的 user 消息可能在同毫秒创建——
    // 此时卡片应插在本轮消息之前，而不是漏到消息流末尾
    const index = rounds.findIndex((round) => (round.messages[0]?.createdAt ?? 0) >= at)
    return index === -1 ? rounds.length : index
  }, [rounds, summaryMessage])
  /** 轮次导航悬浮文案：该轮首条用户消息摘要（去上下文 token、压换行、截 60 字） */
  const roundLabels = React.useMemo(
    () =>
      rounds.map((round) => {
        const source =
          round.messages.find((message) => message.role === "user")?.content ??
          round.messages.find((message) => message.role === "assistant")?.content ??
          ""
        const text = stripContextTokens(source).replace(/\s+/g, " ").trim()
        return text.length > 60 ? `${text.slice(0, 60)}…` : text
      }),
    [rounds]
  )
  /** 本轮正在生成的助手消息：活工作流内联在该消息中渲染（对标 ZCode 的工作过程位置） */
  const liveAssistantId = busy
    ? ([...messages].reverse().find(
        (message) =>
          message.role === "assistant" &&
          (message.status === "pending" || message.status === "streaming")
      )?.id ?? null)
    : null
  const liveProcessBundle: LiveProcessBundle | undefined =
    processState && liveAssistantId
      ? {
          state: processState,
          expanded: isProcessExpanded(sessionId),
          onExpand: () => expandProcess(sessionId),
          onCollapse: () => collapseProcess(sessionId),
        }
      : undefined
  /**
   * confirm 档的待确认请求：按会话索引（A-18 并行时各会话各自挂起，切走再切回
   * 卡片仍在，其它会话不可见）；按钮经按会话的落定通道回写结论。
   */
  const activeConfirm: ActiveConfirm | null = pendingConfirms[sessionId]
    ? {
        ...pendingConfirms[sessionId].req,
        onAllow: () => resolveSessionConfirm(sessionId, "approved"),
        onAllowAll: () => {
          allowAllRef.current[sessionId] = true
          resolveSessionConfirm(sessionId, "approved")
        },
        onAlwaysAllow: () => resolveSessionConfirm(sessionId, "always"),
        onSkip: () => resolveSessionConfirm(sessionId, "skipped"),
        onReject: () => resolveSessionConfirm(sessionId, "rejected"),
        onAnswer: (answers) => resolveSessionConfirm(sessionId, "approved", answers),
      }
    : null
  /** B-05：待回退的轮次 key（弹窗打开时按当前会话快照计算截断范围） */
  const [rewindTargetKey, setRewindTargetKey] = React.useState<string | null>(null)
  /** B-18：最后一轮编辑计划（确认弹窗打开期间的快照，关闭即清空） */
  const [editPlan, setEditPlan] = React.useState<EditPlan | null>(null)
  /** B-14：待保存为记忆的消息（消息 footer 书签按钮；关闭即清空） */
  const [rememberTarget, setRememberTarget] = React.useState<ChatMessage | null>(null)
  /** B-14：会话自动提取节流（sessionId → 最近一次请求时刻；仅渲染层内存） */
  const memoryExtractAtRef = React.useRef(new Map<string, number>())
  /** 分叉进行中的轮次 key（防重复点击；不做整页 loading） */
  const [forkingRoundKey, setForkingRoundKey] = React.useState<string | null>(null)
  const rewindTarget = rewindTargetKey
    ? (rounds.find((round) => round.key === rewindTargetKey) ?? null)
    : null

  /**
   * 回退范围（B-05）：目标轮起点之后的消息全部移除；位于数组前部、但摘要时间
   * 已覆盖目标轮的未来压缩摘要一并移除（否则模型仍会看到已删历史的摘要）。
   */
  const rewindPlan = React.useMemo(() => {
    if (!rewindTarget || !session) {
      return null
    }
    const first = rewindTarget.messages[0]
    const startIndex = first
      ? session.messages.findIndex((message) => message.id === first.id)
      : -1
    if (startIndex < 0) {
      return null
    }
    const startAt = first.createdAt
    const removed = session.messages.filter(
      (message, index) =>
        index >= startIndex ||
        (message.compaction !== undefined && message.compaction.at >= startAt)
    )
    const removedIds = new Set(removed.map((message) => message.id))
    const kept = session.messages.filter((message) => !removedIds.has(message.id))
    const roundIndex = rounds.findIndex((round) => round.key === rewindTarget.key)
    if (roundIndex < 0) {
      return null
    }
    return { kept, removed, removedRounds: rounds.length - roundIndex }
  }, [rewindTarget, rounds, session])
  React.useEffect(() => {
    const el = scrollRef.current
    if (el && stickToBottomRef.current && !userScrolledRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [messages.length, tailContent, liveActivity])

  // 块渲染内容（代码高亮 / Mermaid 异步渲染 / 图片加载）完成后内容列高度突变，
  // 但消息文本字符串未变，上面的 effect 不会触发 —— 用 ResizeObserver 观察内容列，
  // 任何高度变化（含异步渲染）在吸底状态下都重新贴底，避免自动滚动被打断
  React.useEffect(() => {
    const content = contentRef.current
    const scroller = scrollRef.current
    if (!content || !scroller) {
      return undefined
    }
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current && !userScrolledRef.current) {
        scroller.scrollTop = scroller.scrollHeight
      }
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [])

  // 从轨迹 / 产出切回会话、或抽屉退出全屏时恢复消息流滚动位置
  // （页签条件渲染会重建滚动容器，全屏为 display:none 会重置滚动）；
  // 原本吸底的仍回到底部，其余回到离开前的位置
  React.useEffect(() => {
    if (activeView !== "chat") {
      return
    }
    const el = scrollRef.current
    if (el) {
      el.scrollTop = stickToBottomRef.current ? el.scrollHeight : scrollTopRef.current
    }
  }, [activeView, drawerFull])

  /**
   * 任务搜索结果定位（B-16）：打开会话后滚动到命中消息块。
   * 在产出页签时先切回会话，等下一次提交把消息流挂载后再定位；
   * 滚动前解除吸底，避免 ResizeObserver / 生成中的新内容把视图拉回底部。
   */
  const handledSearchSeqRef = React.useRef(0)
  // 只依赖 seq / messageId 原始值：父组件每次渲染都会新建 searchTarget 对象，
  // 依赖对象身份会在 rAF 前触发 cleanup，把尚未执行的定位取消掉。
  const searchTargetSeq = searchTarget?.seq ?? null
  const searchTargetMessageId = searchTarget?.messageId ?? null
  React.useEffect(() => {
    if (
      searchTargetSeq === null ||
      searchTargetMessageId === null ||
      handledSearchSeqRef.current === searchTargetSeq
    ) {
      return undefined
    }
    if (activeView !== "chat") {
      queueMicrotask(() => {
        setActiveView("chat")
        setManageMode(false)
        setSelectedRounds(new Set())
      })
      return undefined
    }
    handledSearchSeqRef.current = searchTargetSeq
    userScrolledRef.current = true
    stickToBottomRef.current = false
    const frame = requestAnimationFrame(() => {
      const container = scrollRef.current
      const node = container?.querySelector<HTMLElement>(
        `[data-message-id="${searchTargetMessageId}"]`
      )
      if (container && node) {
        const nodeRect = node.getBoundingClientRect()
        const containerRect = container.getBoundingClientRect()
        const desired =
          nodeRect.top -
          containerRect.top +
          container.scrollTop +
          Math.min(nodeRect.height, container.clientHeight) / 2 -
          container.clientHeight / 2
        container.scrollTo({ top: Math.max(0, desired), behavior: "smooth" })
      }
      onSearchTargetHandled?.(searchTargetSeq)
    })
    return () => cancelAnimationFrame(frame)
  }, [
    activeView,
    onSearchTargetHandled,
    searchTargetMessageId,
    searchTargetSeq,
  ])

  const stop = React.useCallback(() => {
    abortControllers.get(sessionId)?.abort()
    stopProcess(sessionId)
  }, [sessionId, stopProcess])

  // 生成中按 Esc 立即停止（弹层打开时交给 Radix 处理）
  React.useEffect(() => {
    if (!busy) {
      return undefined
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return
      }
      const floatingOpen = document.querySelector(
        '[data-slot="popover-content"][data-state="open"], [data-slot="dialog-content"][data-state="open"], [data-mention-panel]'
      )
      if (floatingOpen) {
        return
      }
      abortControllers.get(sessionId)?.abort()
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [busy, sessionId])

  /** 会话所属项目（发起对话后项目不再变更；会话不存在时为 null） */
  const projectId = session?.projectId ?? null
  const project = projectId ? (projects.find((item) => item.id === projectId) ?? null) : null
  /** 工作区真实文件清单：后端扫描项目关联根目录（未关联 / 扫描失败为空数组，
   *  智能体工作流据此如实播报「工作区为空」，不再 mock 取材） */
  const workspaceRoots = React.useMemo(
    () =>
      (project?.folders ?? [])
        .map((folder) => folder.path)
        .filter((path) => path.trim().length > 0),
    [project]
  )
  const rootsKey = workspaceRoots.join("\n")
  const [workspaceEntries, setWorkspaceEntries] = React.useState<
    { path: string; kind: "file" | "folder" }[]
  >([])
  React.useEffect(() => {
    if (workspaceRoots.length === 0) {
      // 无根目录时消费方（drawerWorkspaceEntries）同样按空处理；
      // 不在 effect 里同步清空 state（级联渲染，react-hooks/set-state-in-effect）
      return
    }
    let cancelled = false
    fsListFiles(workspaceRoots)
      .then((entries) => {
        if (!cancelled) setWorkspaceEntries(entries)
      })
      .catch(() => {
        // 根目录可能被移动 / 删除：按空工作区处理
        if (!cancelled) setWorkspaceEntries([])
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootsKey])

  // 上下文用量：统一按「下一次请求实际会发送的内容」计算
  // （锚点法：最近一次真实 usage 的 input + 该轮输出 + 之后新增的消息），
  // 接口未返回 usage 时按字符估算（界面显示 ~ 前缀）
  const contextInfo = React.useMemo(
    () => (model ? computeContextUsage(messages, effectiveContextWindow(model)) : null),
    [messages, model]
  )

  /**
   * 推导本轮知识库检索计划（检索本身由工作流内的内置工具执行）：
   * 显式指定（kb token / 「+」菜单）> 项目绑定 > 系统内全部知识库兜底 > 不检索。
   * 只要系统里存在知识库，auto 计划就交给后端真实检索裁定相关性（命中即证据、
   * 零命中即明确「无依据」）——此前按关键词字面预判会漏检，导致模型在
   * 上下文里看不到知识库存在而编造来源。
   * 无任何知识库且用户要求检索时标记 requestedButUnavailable，模型会提示需要指定或绑定。
   */
  const buildRetrievalPlan = (
    text: string,
    explicitIds: string[],
    targetSessionId: string = sessionId
  ): RetrievalPlan => {
    const explicit = explicitIds.filter((id) =>
      knowledgeBases.some((base) => base.id === id)
    )
    if (explicit.length > 0) {
      return { mode: "explicit", baseIds: explicit, requestedButUnavailable: false }
    }
    // 项目绑定按目标会话解析（B-04 队列泵可能在后台会话上开新轮）；
    // 渲染态快照优先（新建会话的 autoStart effect 里 getSession 可能尚未同步）
    const targetSession =
      sessions.find((item) => item.id === targetSessionId) ??
      getSession(targetSessionId)
    const targetProject = projects.find(
      (item) => item.id === (targetSession?.projectId ?? null)
    )
    const bound = (targetProject?.knowledgeBaseIds ?? []).filter((id) =>
      knowledgeBases.some((base) => base.id === id)
    )
    const scope = bound.length > 0 ? bound : knowledgeBases.map((base) => base.id)
    if (scope.length > 0) {
      return { mode: "auto", baseIds: scope, requestedButUnavailable: false }
    }
    const wantsRetrieval = /(知识库|检索|查一下|查一查|查资料|资料库|白皮书|规范|查文档|文档里)/.test(
      text
    )
    return { mode: "none", baseIds: [], requestedButUnavailable: wantsRetrieval }
  }

  /**
   * 会话标题生成（B-12，对标 ZCode session-title sidecar）：
   * - 只在本轮正常完成、且本轮是第一轮（turns 中仅一条 user）时触发；
   * - 标题来源必须仍是首条消息截断（generated / custom 不再请求）；
   * - 输入取首条用户消息（剥离上下文 token），少于 10 字符直接保留原题；
   * - 结果经 store CAS 写回：迟到结果不覆盖手动改名 / 已生成标题 / 回退后的新首条。
   */
  const maybeGenerateSessionTitle = async (
    targetSessionId: string,
    roundTurns: ChatTurn[],
    targetProvider: Provider,
    targetModel: ModelConfig
  ) => {
    if (roundTurns.filter((turn) => turn.role === "user").length !== 1) {
      return
    }
    const current =
      getSession(targetSessionId) ??
      sessions.find((item) => item.id === targetSessionId) ??
      null
    if (!current || (current.titleSource ?? "first_input") !== "first_input") {
      return
    }
    // 首轮判定：会话首条消息必须是用户消息——压缩摘要置顶后不再视为首轮
    const firstUser = current.messages[0]
    if (!firstUser || firstUser.role !== "user") {
      return
    }
    const text = stripContextTokens(firstUser.content)
    if (!canGenerateSessionTitle(text) || titleRequestsRef.current.has(targetSessionId)) {
      return
    }
    titleRequestsRef.current.add(targetSessionId)
    try {
      const title = await generateSessionTitle({
        provider: targetProvider,
        model: targetModel,
        text,
      })
      if (title) {
        applyGeneratedTitle(targetSessionId, title, firstUser.id)
      }
    } catch (error) {
      // 失败 / 超时 / 输出无效：保留首条消息截断标题，不打扰用户
      console.debug("[sanctum] 会话标题生成失败，保留首条消息标题", error)
    } finally {
      titleRequestsRef.current.delete(targetSessionId)
    }
  }

  /**
   * 自动提取记忆（B-14 后置，对标 ZCode 成功轮次后的后台 Extraction 子代理）：
   * - 只在本轮正常完成、问答都够长时触发（`shouldExtractMemory`）；
   * - 开关（启用 / 自动提取）由后端 IPC 入口二次校验，关闭时不发起模型请求；
   * - 同会话 30 秒内最多一次（长会话避免每轮都调辅模型）；
   * - 失败只记诊断日志，不影响主流程。
   */
  const maybeExtractMemory = async (
    targetSessionId: string,
    roundTurns: ChatTurn[],
    assistantText: string,
    targetProvider: Provider,
    targetModel: ModelConfig
  ) => {
    const lastUser = [...roundTurns].reverse().find((turn) => turn.role === "user")
    const userText = lastUser ? stripContextTokens(lastUser.content) : ""
    if (!shouldExtractMemory({ userText, assistantText })) {
      return
    }
    const now = Date.now()
    const last = memoryExtractAtRef.current.get(targetSessionId) ?? 0
    if (now - last < MEMORY_EXTRACT_THROTTLE_MS) {
      return
    }
    memoryExtractAtRef.current.set(targetSessionId, now)
    try {
      const outcome = await memoryExtract({
        provider: targetProvider,
        model: targetModel,
        userText,
        assistantText,
        projectId:
          (getSession(targetSessionId) ?? sessions.find((item) => item.id === targetSessionId))
            ?.projectId ?? null,
      })
      if (outcome.added.length > 0) {
        toast(
          "info",
          `已自动记住 ${outcome.added.length} 条记忆`,
          outcome.added[0].text
        )
      }
    } catch (error) {
      // 失败 / 超时 / 输出无效：静默，不打扰主流程（设置页可手动补）
      console.debug("[sanctum] 自动提取记忆失败", error)
    }
  }

  /**
   * 执行一轮智能体对话（工具调用循环，对标 ZCode）：
   * Rust 循环流式调模型（带工具面）→ 无 tool call 的那一步即最终回答；
   * 有 tool call 则执行工具（真实读写文件 / 命令 / 知识库检索，走审批矩阵）
   * 并把结果回填进同一份对话历史 → 模型下一步天然知道自己刚写了什么。
   * 思考与正文增量经 answer.* 事件回流；落库 / 总结由 finally 收口。
   */
  const runTurn = async (
    target: TurnTarget,
    assistantId: string,
    turns: ChatTurn[],
    plan: RetrievalPlan,
    /** 队列提升时提前创建的控制器（压缩预检期间用户即可停止） */
    presetController?: AbortController,
    /** 轮次来源（B-22）：队列出队轮次用「排队任务…」通知文案 */
    origin: "direct" | "queue" = "direct"
  ) => {
    // 目标会话与运行配置显式化（B-04）：runTurn 不再读「当前选中会话」的渲染闭包，
    // 队列泵可在后台会话上发起新一轮。下方沿用既有变量名，避免大面积改写。
    const sessionId = target.sessionId
    const provider = target.provider
    const model = target.model
    /** 目标会话当前消息快照（任务清单跨轮回填 / 上下文用量按目标会话计）。
     *  sessionsRef 可能晚于首轮 autoStart effect，回退渲染态快照 */
    const targetMessages =
      getSession(sessionId)?.messages ??
      sessions.find((item) => item.id === sessionId)?.messages ??
      []
    const targetContextInfo = computeContextUsage(
      targetMessages,
      effectiveContextWindow(model)
    )
    // 发送前统一归一档位：模型改档 / 旧 auto / 空串都落到默认最高档；
    // 会话记录本轮真实使用的档位，恢复时据此展示。
    const resolvedThinking = normalizeReasoningLevel(
      model.reasoningLevels,
      target.thinking
    )
    // 记录本轮生成使用的模型与推理强度（首次发送时落库；切换会话 / 刷新后据此恢复）
    setSessionModel(sessionId, model.id, resolvedThinking)
    const controller = presetController ?? new AbortController()
    // 中断控制器按会话索引：切走再切回仍可停止（生成状态在全局派生）
    abortControllers.set(sessionId, controller)
    startGeneratingSession(sessionId)
    // 每轮必须重置过程流：lastSeq 归零，否则上一轮（尤其 retry）会把本轮
    // session.start(seq=1) 与早段事件当重复丢弃——send / retry / autoStart 共用本函数
    startProcess(sessionId)
    updateMessage(sessionId, assistantId, {
      status: "streaming",
      content: "",
      reasoning: undefined,
      error: undefined,
      stats: undefined,
      process: undefined,
      // 重试 / 重新生成：清掉上一轮的检索记录与追加要求，只反映本轮实际发生
      retrieval: undefined,
      steers: undefined,
    })
    let acc = ""
    let reasoningAcc = ""
    /** 本轮是否异常结束（出错 / 空回复 / 计划被拒）：决定轮末是否自动出队（B-04） */
    let failed = false
    /** 计划被用户拒绝：属用户主动终止，轮末不发系统通知（B-22） */
    let planRejectedThisRun = false
    /** 本轮已注入的 guide id（轮末降级判定用：store 提交可能晚于 finally） */
    const drainedGuideIds = new Set<string>()
    /** 本轮已注入的追加要求原文（随消息持久化，供下一轮历史回放） */
    const steers: string[] = []
    /** 追加步骤 id 种子（每轮独立，与模型步序号分开） */
    let steerStepSeq = 0
    // 本轮是否已有工具/技能类步骤（思考条目标题用；不能读 await 返回的 turn，
    // 流式回调期间 turn 仍处于 TDZ）
    let toolsRan = false
    // 过程流事件统一从本地计数器发出（seq 单调递增，去重 / 乱序由 reducer 处理）
    let liveSeq = 0
    const liveEvent = (type: ProcessEnvelope["type"], data: unknown) => {
      pushProcess(sessionId, {
        v: 1,
        sid: sessionId,
        seq: ++liveSeq,
        t: Date.now(),
        type,
        data,
      })
      // 工具步骤创建即收口当前思考条目（模型步结束、进入工具执行）；
      // 后续 reasoning 再由 ensureAnswerStep 开新条目
      if (type === "step.created") {
        const created = data as { kind?: string }
        const kind = created.kind
        if (kind && kind !== "thinking") {
          toolsRan = true
          closeAnswerStep("done")
        }
      }
    }
    liveEvent("session.start", { sessionId, seqBase: 0 })

    // 本轮用户输入与随行引用（发送 / 重试 / autoStart 同口径）
    const lastUserTurn = [...turns].reverse().find((turn) => turn.role === "user")
    const userText = lastUserTurn?.content ?? ""
    const userRefs = lastUserTurn?.refs ?? []
    // 单轮输入口径：本轮新增内容（用户消息 + 随行引用文案 + 附件正文估算）。
    // 与 inputTokens（API 全量 prompt，上下文用量锚点）区分
    const roundInputBase = turnText({ role: "user", content: userText, refs: userRefs })
    const roundInputTokens = estimateTokens(roundInputBase) + attachmentTokens(userRefs)

    // confirm 模式的审批通道：请求挂到全局（按会话存续，切走再切回卡片仍在）；
    // 「本轮不再询问」的记忆每轮重置（不覆盖高风险操作）；中断时按「跳过」落定
    allowAllRef.current[sessionId] = false
    // 本轮内计划审批已获批（exit_plan_mode 批准自动关闭计划模式）——
    // 轮末不再回写 enter_plan_mode 的计划开关（同轮先进后批时以最终态为准）
    let planApprovedThisRun = false
    const requestConfirm = (req: ConfirmRequest): Promise<ConfirmResolution> => {
      // question 类是结构化问答，不属于「本轮不再询问」可豁免的权限询问
      if (allowAllRef.current[sessionId] && req.risk !== "high" && req.kind !== "question") {
        return Promise.resolve({ verdict: "approved" as const })
      }
      return new Promise<ConfirmResolution>((resolve) => {
        const onAbort = () => resolveSessionConfirm(sessionId, "skipped")
        controller.signal.addEventListener("abort", onAbort, { once: true })
        requestSessionConfirm(sessionId, req).then((resolution) => {
          controller.signal.removeEventListener("abort", onAbort)
          // 计划批准后进入执行、拒绝后本轮终止 —— 两种落定都自动关闭计划模式，
          // 下一轮默认回到常规流程（经会话回写同步持久化，需计划时再显式开启）
          if (req.kind === "plan" && (resolution.verdict === "approved" || resolution.verdict === "rejected")) {
            // 计划开关是会话级记录：后台会话也写自己的记录；仅当前选中会话同步 composer
            setSessionComposer(sessionId, { plan: false })
            if (sessionId === selectedSessionIdRef.current) {
              setComposer({ plan: false })
            }
            if (resolution.verdict === "approved") {
              planApprovedThisRun = true
            }
          }
          resolve(resolution)
        })
      })
    }

    // 模型思考步骤（工具调用循环可能有多个模型步；每个模型步的 reasoning
    // 汇入当前思考条目，工具步 / 正文开始时收口，后续 reasoning 再开新条目）。
    // 开启思考的模型在发请求前就创建首条（首帧即可见）；关闭思考 / 无思考档
    // 的模型不创建，避免残留空「思考」块。
    let answerStepSeq = 0
    let answerStepId = "answer-thinking-0"
    let answerStepStartedAt = 0
    let answerStepCreated = false
    let answerStepClosed = false
    const ensureAnswerStep = (title: string) => {
      if (answerStepCreated && !answerStepClosed) {
        return
      }
      if (answerStepClosed) {
        // 上一个思考条目已收口（工具步或正文已开始）：换新 stepId 重开，
        // 否则后续 reasoning 会写进 done 步骤并被 reducer 的终态规则丢弃
        answerStepSeq += 1
        answerStepCreated = false
        answerStepClosed = false
      }
      answerStepCreated = true
      answerStepId = `answer-thinking-${answerStepSeq}`
      liveEvent("step.created", { stepId: answerStepId, kind: "thinking", title })
      answerStepStartedAt = Date.now()
    }
    // 思考步骤收敛（幂等）：工具步骤开始 / 正文开始 / 轮次结束都视为思考结束
    const closeAnswerStep = (status: "done" | "failed", error?: string) => {
      if (answerStepClosed || !answerStepCreated) {
        return
      }
      answerStepClosed = true
      liveEvent("step.status", {
        stepId: answerStepId,
        status,
        durationMs: Math.max(1, Date.now() - answerStepStartedAt),
        error,
      })
    }
    // 首帧即可见：不依赖模型是否先吐 reasoning（附件内联后模型可能直接作答，
    // 后端不会产生工具步；此前整轮只剩兜底「工作中」）。注意不要在流式回调里
    // 引用下方 await 的返回值，否则回调触发时该 const 处于 TDZ。
    if (resolvedThinking && !isNoThinkLevel(resolvedThinking)) {
      ensureAnswerStep("模型思考")
    }

    try {
      // —— 智能体轮次循环（后端 Rust 工具调用循环，见 src-tauri/src/agent）——
      // 已启用技能（SKILL.md 原文随行）：模型经 load_skill 工具按需装载
      const storedSkills = (await readStored("fangcun-skills")) as
        | { id: string; name: string; description?: string; enabled: boolean; content?: string }[]
        | null
      const enabledSkills: SkillRef[] = (storedSkills ?? [])
        .filter((skill) => skill.enabled && skill.content)
        .map((skill) => ({
          // id 用于后端定位技能包目录（data/skills/<id>/，A-28）
          id: skill.id,
          name: skill.name,
          description: skill.description ?? "",
          content: skill.content,
        }))

      // 任务清单跨轮延续：取最近一条带过程流消息的最后一个 plan 步骤
      //（后端 todo_read 的跨轮数据源；无过程流或无清单时为 undefined）
      const lastTodos = (() => {
        for (let index = targetMessages.length - 1; index >= 0; index -= 1) {
          const steps = targetMessages[index].process?.steps
          if (!steps) {
            continue
          }
          for (let stepIndex = steps.length - 1; stepIndex >= 0; stepIndex -= 1) {
            const step = steps[stepIndex]
            if (step.kind === "plan" && step.payload.todos && step.payload.todos.length > 0) {
              return step.payload.todos
            }
          }
        }
        return undefined
      })()

      const turn: TurnResult = await runAgentFlow({
        sessionId,
        messageId: assistantId,
        projectId: target.projectId,
        mode: target.mode,
        planMode: target.planMode,
        retrievalPlan: plan,
        workspaceRoots: target.workspaceRoots,
        contextWindow: effectiveContextWindow(model),
        maxOutput: effectiveMaxOutput(model),
        usedTokens: targetContextInfo?.used ?? 0,
        provider,
        model,
        thinking: resolvedThinking,
        turns,
        skills: enabledSkills,
        todos: lastTodos,
        emit: liveEvent,
        signal: controller.signal,
        requestConfirm,
        onDelta: (chunk) => {
          // 空增量直接忽略：思考阶段上游会推 content:"" 的帧，
          // 若当成正文开始会提前收敛思考步骤并收起工作过程块
          if (chunk === "") {
            return
          }
          acc += chunk
          // 首个正文增量到达：思考阶段结束（若模型直接输出正文，思考步骤此前
          // 一直是 created，不收敛会显示「思考中」直到整个对话结束）。
          // 注意：此处不触发 session.answer.start——工具循环中每个模型步都可能
          // 先输出「说明」再调工具，正文增量不代表本轮工作已结束；收起时机
          // 统一延后到轮次结束（turn resolve 后），否则状态会在
          // 已完成 / 进行中之间来回横跳，自动收起还会打断用户查阅
          closeAnswerStep("done")
          updateMessage(sessionId, assistantId, { content: acc })
        },
        onReasoning: (chunk) => {
          // 注意：这里不能读 turn（await 返回值，流式回调期间处于 TDZ）；
          // 标题只依赖本轮是否已执行过工具步骤
          ensureAnswerStep(toolsRan ? "整理回答" : "模型思考")
          reasoningAcc += chunk
          updateMessage(sessionId, assistantId, { reasoning: reasoningAcc })
          liveEvent("step.delta", { stepId: answerStepId, text: chunk })
        },
        onRetract: () => {
          // 本步既有正文又有工具调用：已流出的正文折进过程块「说明」条目，
          // 消息正文清空重新累积；过程块保持 running 继续走秒（对标 ZCode：
          // 中间步文本不丢弃，但不是最终回答）
          if (acc.trim()) {
            const noteId = `answer-note-${answerStepSeq}`
            liveEvent("step.created", { stepId: noteId, kind: "thinking", title: "说明" })
            liveEvent("step.delta", { stepId: noteId, text: acc })
            liveEvent("step.status", { stepId: noteId, status: "done", durationMs: 1 })
            answerStepSeq += 1
          }
          acc = ""
          closeAnswerStep("done")
          // 允许后续 reasoning 重新开新思考条目
          answerStepCreated = false
          answerStepClosed = false
          updateMessage(sessionId, assistantId, { content: "" })
          liveEvent("session.resume", {})
        },
        onReset: () => {
          // B-01：模型步自动重试——后端已判定本次尝试失败，丢弃已流出的部分输出。
          // 消息正文与整轮 reasoning 清空（思考展示由过程步骤承载，重试步骤会同步出现）；
          // 当前思考条目以 done 收口，后续 reasoning 经递增序号开新条目。
          acc = ""
          reasoningAcc = ""
          closeAnswerStep("done")
          answerStepSeq += 1
          answerStepCreated = false
          answerStepClosed = false
          updateMessage(sessionId, assistantId, { content: "", reasoning: "" })
        },
        onSteerDrained: (items) => {
          // B-04：追加输入已注入当前轮——按注入时刻写进工作过程时间线（不另起
          // 用户气泡：它属于本轮工作过程的一个事件，而不是新的一轮提问）。
          // 原文同时记到消息 `steers`，下一轮回放时按真实时序补 user 轮。
          for (const item of items) {
            drainedGuideIds.add(item.id)
            removeQueuedInput(sessionId, item.id)
            steerStepSeq += 1
            const stepId = `steer-${steerStepSeq}`
            liveEvent("step.created", {
              stepId,
              kind: "steer",
              title: "用户追加要求",
            })
            liveEvent("step.delta", { stepId, text: item.text })
            liveEvent("step.status", { stepId, status: "done", durationMs: 1 })
            steers.push(item.text)
          }
          updateMessage(sessionId, assistantId, { steers: [...steers] })
        },
      })
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError")
      }
      // 最终回答确认：流已结束且不再有工具步，此刻才进入 finishing——
      // reducer 冻结计时、触发自动收起（工具循环中间步不再误触发）
      liveEvent("session.answer.start", {})
      // 知识库检索记录随消息持久化：回答下方渲染「证据来源」卡（知识库·文档·分段，
      // 点击开原文预览），刷新 / 回看后仍在；重试时先清空避免残留上一轮证据
      if (turn.retrieval) {
        updateMessage(sessionId, assistantId, { retrieval: turn.retrieval })
      }

      if (turn.toolsUnsupported) {
        toast(
          "warning",
          "该模型端点不支持工具调用",
          "本轮已降级为纯对话回答：无法自动读写文件、执行命令或检索知识库"
        )
      }

      // 模型自主进入计划模式（enter_plan_mode）：同步会话 composer 的计划开关
      //（会话回写 effect 随之持久化）；同轮内计划已获批则不回填（以最终态为准）
      if (turn.planEntered && !planApprovedThisRun) {
        setSessionComposer(sessionId, { plan: true })
        if (sessionId === selectedSessionIdRef.current) {
          setComposer({ plan: true })
        }
      }

      // —— 计划模式：计划被用户拒绝，本轮结束 ——
      if (turn.planRejected) {
        // 计划被拒属于用户主动终止：队列保留，不自动续跑（B-04）
        failed = true
        planRejectedThisRun = true
        const content =
          "已按你的要求停止：计划未获批准，未执行任何改动。可调整指令后重新发送。"
        updateMessage(sessionId, assistantId, {
          status: "done",
          content,
          modelLabel: model.modelId,
          modelProvider: provider.name,
          stats: {
            inputTokens: estimateTokens(
              turns.map((item) => item.content).join("\n")
            ),
            outputTokens: estimateTokens(content),
            roundInputTokens,
            approx: true,
          },
        })
        return
      }

      // 最终回答：循环里最后一个无工具调用模型步的正文（已流式写入 acc，
      // 以 TurnResult.content 为权威，两者一致）
      const finalContent = turn.content || acc
      // 空回复视为失败：正文与思考均为空说明上游拒绝了请求或未生成
      const emptyReply = !finalContent && !reasoningAcc
      if (emptyReply) {
        failed = true
      }
      closeAnswerStep(emptyReply ? "failed" : "done", emptyReply ? "模型未返回内容" : undefined)
      updateMessage(sessionId, assistantId, {
        status: emptyReply ? "error" : "done",
        content: finalContent,
        reasoning: reasoningAcc || undefined,
        modelLabel: model.modelId,
        modelProvider: provider.name,
        ...(emptyReply
          ? {
              error:
                "模型没有返回任何内容——常见原因是思考参数口径不被该端点支持（可在 设置 → 模型 → 编辑模型 中更换「思考配置」），或上游限流 / 排队，请稍后重试。",
            }
          : {}),
        stats: emptyReply
          ? undefined
          : {
              inputTokens: turn.usage.inputTokens,
              outputTokens: turn.usage.outputTokens,
              // 缓存命中 / 写入明细（B-08）：0 视为未上报，不落字段
              cacheReadTokens: turn.usage.cacheReadTokens || undefined,
              cacheWriteTokens: turn.usage.cacheWriteTokens || undefined,
              roundInputTokens,
              latencyMs: turn.usage.latencyMs,
              durationMs: turn.durationMs,
              throughput:
                turn.durationMs > 0 && turn.usage.outputTokens > 0
                  ? Math.round((turn.usage.outputTokens / (turn.durationMs / 1000)) * 10) / 10
                  : undefined,
              approx: turn.usage.approx,
              ...(turn.usage.breakdown && turn.usage.breakdown.length > 0
                ? { breakdown: turn.usage.breakdown }
                : {}),
            },
      })
    } catch (error) {
      if (controller.signal.aborted) {
        // 中断时把回答思考步骤收敛（其余过程流步骤由 reducer 收敛）
        closeAnswerStep("done")
        // 用户中断：保留已生成内容与思考过程，tokens 按估算记录
        updateMessage(sessionId, assistantId, {
          status: "done",
          reasoning: reasoningAcc || undefined,
          stats: {
            inputTokens: estimateTokens(turns.map((turn) => turn.content).join("\n")),
            outputTokens: estimateTokens(acc),
            roundInputTokens,
            approx: true,
            interrupted: true,
          },
        })
      } else {
        failed = true
        const message =
          error instanceof Error ? error.message : "请求失败，请稍后重试"
        closeAnswerStep("failed", message.slice(0, 120))
        updateMessage(sessionId, assistantId, { status: "error", error: message })
      }
    } finally {
      const interrupted = controller.signal.aborted
      liveEvent("session.end", {
        reason: interrupted ? "interrupted" : "completed",
      })
      // 工作过程随消息持久化（对标 ZCode：内联于本轮消息，刷新后仍可展开回看）
      const finalState = snapshotProcess(sessionId)
      if (finalState && finalState.steps.length > 0) {
        updateMessage(sessionId, assistantId, {
          process: toMessageProcess(finalState, interrupted),
        })
      }
      // 生成态与审批挂起清场（未决审批按「跳过」落定；只移除本会话，并行中的其它会话不受影响）。
      // 子代理透传上来的审批（req.origin）不属于本轮，留给 SubagentRunner 收口（B-07）
      abortControllers.delete(sessionId)
      clearSessionConfirm(sessionId, (req) => Boolean(req.origin))
      stopGeneratingSession(sessionId)
      // B-04：轮末队列收口（未注入的 guide 降级排队；仅正常完成自动出队）
      settleQueueAfterTurn(sessionId, interrupted || failed, drainedGuideIds)
      // B-22：轮次终态系统通知（窗口在前台时 Rust 侧抑制）；用户中断 / 计划被拒不通知
      if (!interrupted && !planRejectedThisRun) {
        notifyTurnFinished({
          taskId: sessionId,
          turnId: assistantId,
          sessionTitle: getSession(sessionId)?.title,
          failed,
          queued: origin === "queue",
        })
      }
      // B-12：首轮正常完成后异步生成标题（不阻塞队列出队；失败保留首条消息标题）
      if (!interrupted && !failed) {
        void maybeGenerateSessionTitle(sessionId, turns, provider, model)
        // B-14：成功轮次后异步自动提取记忆（默认关闭，开关后端二次校验）
        void maybeExtractMemory(sessionId, turns, acc, provider, model)
      }
    }
  }

  /**
   * 轮末队列收口（B-04，对标 ZCode `queue-auto-drain.ts` 与
   * `fallbackPendingGuidesToQueue`）：
   * - 仍未注入的 guide 原地降级为 queue（本轮已无可用模型步边界）；
   * - 仅正常完成自动出队；中断 / 出错 / 计划被拒保留队列，等待手动发送。
   */
  const settleQueueAfterTurn = (
    targetSessionId: string,
    paused: boolean,
    drainedIds: ReadonlySet<string>
  ) => {
    const current = getSession(targetSessionId)
    if (!current?.queue?.length) {
      return
    }
    for (const item of current.queue) {
      // 已注入的 guide 由 steer.drained 事件出队（store 提交可能晚于本函数，
      // 用本轮局部集合兜底，避免把刚注入的项又降级成排队）
      if (item.mode === "guide" && !drainedIds.has(item.id)) {
        setQueuedInputMode(targetSessionId, item.id, "queue")
      }
    }
    if (paused) {
      return
    }
    queueMicrotask(() => {
      void pumpQueue(targetSessionId)
    })
  }

  /** 等到本会话没有 pending / streaming 的 assistant（轮末 store 提交完成）。
   *  队列泵在 finally 里触发，此刻最后一次 updateMessage 可能尚未渲染提交，
   *  直接读 sessionsRef 会拿到缺少最终回答的历史。 */
  const waitForSessionSettled = async (targetSessionId: string) => {
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const current = getSession(targetSessionId)
      if (!current) {
        return null
      }
      const active = current.messages.some(
        (message) =>
          message.role === "assistant" &&
          (message.status === "pending" || message.status === "streaming")
      )
      if (!active) {
        return current
      }
      await new Promise((resolve) => setTimeout(resolve, 16))
    }
    return getSession(targetSessionId)
  }

  /**
   * 把一条排队项提升为新的一轮（队列泵 / 队列条「立即发送」共用）：
   * 发送前做与手动发送同口径的上下文预检；压缩失败不阻断出队。
   */
  const promoteQueueItem = async (targetSessionId: string, item: QueuedInput) => {
    const target = resolveTurnTarget(targetSessionId)
    if (!target) {
      toast(
        "warning",
        "排队消息暂未执行",
        "尚未选择可用模型，请在输入框下方选择模型后重试"
      )
      return false
    }
    // 先占生成槽并登记控制器：压缩预检可能等待数秒，期间同会话手动发送不能并发
    // 开轮，用户点停止也能立即取消本次提升（runTurn 复用同一个 controller）
    startGeneratingSession(targetSessionId)
    const controller = new AbortController()
    abortControllers.set(targetSessionId, controller)
    // 历史以当前已提交快照为准；压缩成功则用返回的计划消息（与手动发送同口径）
    let baseMessages = getSession(targetSessionId)?.messages ?? []
    try {
      if (autoCompact) {
        const used =
          computeContextUsage(baseMessages, effectiveContextWindow(target.model))?.used ?? 0
        const projected = used + estimateTokens(item.text)
        const ratio = compactThresholdRatio(
          effectiveContextWindow(target.model),
          effectiveMaxOutput(target.model)
        )
        if (projected / effectiveContextWindow(target.model) >= ratio) {
          const compacted = await compactContext("auto", baseMessages, target)
          if (compacted) {
            baseMessages = compacted.messages
          }
        }
      }
    } catch (error) {
      abortControllers.delete(targetSessionId)
      stopGeneratingSession(targetSessionId)
      throw error
    }
    // 压缩等待期间用户点了停止：放弃本次提升，排队项保留
    if (controller.signal.aborted) {
      abortControllers.delete(targetSessionId)
      stopGeneratingSession(targetSessionId)
      return false
    }
    const latest = getSession(targetSessionId)
    if (!latest || !latest.queue?.some((entry) => entry.id === item.id)) {
      abortControllers.delete(targetSessionId)
      stopGeneratingSession(targetSessionId)
      return false
    }
    removeQueuedInput(targetSessionId, item.id)
    const userMsg = createLocalMessage("user", item.text, {
      ...(item.refs.length > 0 ? { contextRefs: item.refs } : {}),
    })
    const assistantMsg = createLocalMessage("assistant", "", {
      status: "pending",
      modelLabel: target.model.modelId,
      modelProvider: target.provider.name,
    })
    const explicitKbIds = item.refs
      .filter((ref) => ref.kind === "kb")
      .map((ref) => ref.id)
      .filter((id): id is string => Boolean(id))
    const plan = buildRetrievalPlan(item.text, explicitKbIds, targetSessionId)
    const turns = buildTurns(baseMessages, item.text, item.refs)
    if (targetSessionId === selectedSessionIdRef.current) {
      forceStickToBottom()
    }
    appendMessage(targetSessionId, userMsg)
    appendMessage(targetSessionId, assistantMsg)
    void runTurn(target, assistantMsg.id, turns, plan, controller, "queue")
    return true
  }

  /**
   * 队列泵（B-04）：正常结束后自动把队首提升为新的一轮（ZCode queue auto-drain 语义）。
   * 队首严格 FIFO；并行上限按全局最新生成数判断；模型不可用 / 达到上限时保留队列，
   * 由队列条的「立即发送」兜底。
   */
  const pumpQueue = async (targetSessionId: string) => {
    // 等最后一次消息状态提交，队列读取与历史构建必须基于最终快照
    const session = await waitForSessionSettled(targetSessionId)
    const head = session?.queue?.[0]
    if (!session || !head) {
      return
    }
    const generating = getGeneratingSessionIds()
    if (
      generating.includes(targetSessionId) ||
      generating.length >= MAX_PARALLEL_GENERATIONS
    ) {
      return
    }
    await promoteQueueItem(targetSessionId, head)
  }

  /** 压缩进行中的会话（同会话互斥：effect 与发送预检可能在 busy=false 窗口同时发起，
   * 两个摘要请求各自基于旧快照生成计划，落地时互相覆盖——后到者胜会抹掉对方的消息） */
  const compactingSessionsRef = React.useRef(new Set<string>())

  /**
   * 压缩上下文（A-04：摘要改模型生成）：把较早的轮次替换为一条摘要消息（摘要以
   * system 轮参与请求）。摘要经辅助通道由模型生成，失败回退确定性抽取——压缩永不
   * 失败阻断。异步；返回压缩后的消息列表（供调用方基于新列表继续本轮发送），
   * 无可压缩内容 / 同会话已有压缩在途时返回 null。
   */
  const compactContext = React.useCallback(
    async (
      trigger: "manual" | "auto",
      source?: ChatMessage[],
      target?: TurnTarget
    ) => {
      // 目标会话（B-04：队列泵的压缩预检按目标会话 / 模型计算，不读当前选中会话）
      const targetSessionId = target?.sessionId ?? sessionId
      const targetProvider = target?.provider ?? provider
      const targetModel = target?.model ?? model
      const contextWindow = effectiveContextWindow(targetModel)
      if (!targetProvider || !targetModel) {
        return null
      }
      if (compactingSessionsRef.current.has(targetSessionId)) {
        return null
      }
      compactingSessionsRef.current.add(targetSessionId)
      try {
        const targetMessages =
          source ??
          (target
            ? getSession(targetSessionId)?.messages ?? []
            : messages)
        const plan = await planCompaction(targetMessages, {
          contextWindow,
          trigger,
          provider: targetProvider,
          model: targetModel,
        })
        if (!plan) {
          return null
        }
        // 增量应用（而非全量替换发起时的快照）：摘要请求最长 120s，期间用户可能
        // 发送新轮 / 切走再回来——只移除被压缩轮次 + 插入摘要，新消息原样保留
        applyCompaction(targetSessionId, {
          summary: plan.summary,
          removedIds: plan.removedIds,
        })
        if (trigger === "manual") {
          // 手动压缩 = 用户接管：重置该会话的快速回填熔断（对标 ZCode 手动不经过 breaker）
          rapidRefillsRef.current.delete(targetSessionId)
          refillToastShownRef.current.delete(targetSessionId)
        }
        // 压缩结果由消息流内的分割线呈现，不再弹成功/自动压缩 toast
        // 压缩后仍逼近窗口：保留内容以大附件 / 长回复为主，已无法再压——明确告知用户
        // （否则「压缩了为什么还是 100%」无从解释；阈值口径与触发判定同源）
        const threshold = compactThresholdRatio(contextWindow, effectiveMaxOutput(targetModel))
        if (plan.tokensAfter > 0 && plan.tokensAfter / contextWindow >= threshold) {
          toast(
            "warning",
            "压缩已到极限",
            `保留的最近内容仍占约 ${Math.round((plan.tokensAfter / contextWindow) * 100)}% 窗口（大附件或长回复占主要部分）。可减小附件内容，或更换上下文窗口更大的模型。`
          )
        }
        return plan
      } finally {
        compactingSessionsRef.current.delete(targetSessionId)
      }
    },
    [
      applyCompaction,
      getSession,
      messages,
      model,
      provider,
      sessionId,
      toast,
    ]
  )

  /**
   * 自动压缩：会话打开（历史已超阈值）与每轮生成结束后各检查一次。
   * 守卫键 = 会话 + 消息条数：同一批消息只尝试一次，压缩后用量下降即自然停止。
   * 熔断（对标 ZCode rapid-refill breaker）：压缩后不足 N 轮又触达阈值 = 快速回填，
   * 连续 MAX 次则停止自动压缩并提示（手动 /compact 仍可用且会重置计数）。
   */
  const autoCompactGuardRef = React.useRef("")
  const rapidRefillsRef = React.useRef(new Map<string, number>())
  const refillToastShownRef = React.useRef(new Set<string>())
  React.useEffect(() => {
    if (!autoCompact || busy || !contextInfo || contextInfo.total <= 0) {
      return
    }
    // 阈值扣减式（对标 ZCode）：窗口需给模型输出预留，小窗口按比例缩放
    const thresholdRatio = compactThresholdRatio(contextInfo.total, effectiveMaxOutput(model))
    if (contextInfo.used / contextInfo.total < thresholdRatio) {
      return
    }
    const guardKey = `${sessionId}:${messages.length}`
    if (autoCompactGuardRef.current === guardKey) {
      return
    }
    autoCompactGuardRef.current = guardKey

    // 熔断判定：距上次压缩不足 N 轮再次触达阈值 → streak+1；干了不少活才又满 → 归 0
    const sinceRounds = roundsSinceLastCompaction(messages)
    const streak =
      sinceRounds !== null && sinceRounds < RAPID_REFILL_ROUND_THRESHOLD
        ? (rapidRefillsRef.current.get(sessionId) ?? 0) + 1
        : 0
    rapidRefillsRef.current.set(sessionId, streak)
    if (streak >= MAX_RAPID_REFILLS) {
      if (!refillToastShownRef.current.has(sessionId)) {
        refillToastShownRef.current.add(sessionId)
        toast(
          "warning",
          "已暂停自动压缩",
          `上下文在压缩后 ${RAPID_REFILL_ROUND_THRESHOLD} 轮内连续 ${MAX_RAPID_REFILLS} 次快速回填，可能是单个回复或附件过大。可手动 /compact，或开启新会话。`
        )
      }
      return
    }
    // 微任务里执行，避免 effect 内同步 setState（react-hooks/set-state-in-effect）
    queueMicrotask(() => {
      void compactContext("auto")
    })
  }, [autoCompact, busy, contextInfo, model, messages, sessionId, compactContext, toast])

  /** autoStart 消费守卫：同一会话只自动起轮一次（clearAutoStart 落盘前的重渲染中 autoStart 仍为 true） */
  const autoStartConsumedRef = React.useRef<string | null>(null)

  // 主页发送创建的会话（autoStart）：进入会话页后自动发起首轮生成。
  // 原先主页发送只把输入当会话标题，消息本身不入库，表现为「输入被吞、会话无反应」。
  // A-18：只受本会话自身生成态与并行上限约束（其它会话在跑不影响本会话首轮）；
  // 达到上限时保持 autoStart 等待（上限释放后 effect 重跑自动开跑），并提示一次。
  const autoStartQueuedRef = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (
      !session?.autoStart ||
      busy ||
      getGeneratingSessionIds().includes(session.id)
    ) {
      return
    }
    if (atParallelLimit) {
      if (autoStartQueuedRef.current !== session.id) {
        autoStartQueuedRef.current = session.id
        toast(
          "info",
          `并行任务已达上限（${MAX_PARALLEL_GENERATIONS} 个）`,
          "本轮将在其它会话完成后自动开始"
        )
      }
      return
    }
    if (autoStartConsumedRef.current === session.id) {
      return
    }
    autoStartConsumedRef.current = session.id
    const history = session.messages
    const lastUser = [...history].reverse().find((message) => message.role === "user")
    clearAutoStart(session.id)
    if (!lastUser) {
      return
    }
    const target = resolveTurnTarget(session.id)
    if (!target) {
      toast(
        "warning",
        "尚未选择可用模型",
        "请在输入框下方选择模型，或前往 设置 → 模型 配置供应商"
      )
      return
    }
    // 首轮同样推导知识库检索计划（与会话内发送同一套逻辑），
    // 检索由工作流内的内置工具（kb_list / kb_docs / kb_search）执行
    const explicitKbIds = (lastUser.contextRefs ?? [])
      .filter((ref) => ref.kind === "kb")
      .map((ref) => ref.id)
      .filter((id): id is string => Boolean(id))
    const plan = buildRetrievalPlan(lastUser.content, explicitKbIds, session.id)
    const assistantMsg = createLocalMessage("assistant", "", {
      status: "pending",
      modelLabel: target.model.modelId,
      modelProvider: target.provider.name,
    })
    const turns = buildTurns(history)
    // 首轮自动开跑前复位吸底（跨会话复用时 refs 可能残留上一会话的上滚态）。
    // 微任务里执行：forceStickToBottom 内含 setShowScrollToBottom，effect 体内同步
    // 调用即「effect 内同步 setState」；排在下方 runTurn 之前入队，起流前贴底就绪
    queueMicrotask(forceStickToBottom)
    appendMessage(session.id, assistantMsg)
    // 启动延后一个微任务：runTurn 会同步置 busy / 改写消息状态，在 effect 体内
    // 直接调用即为「effect 内同步 setState」（react-hooks/set-state-in-effect）。
    // 微任务在本次提交结束后立即执行，不增加可见帧；消息先以 pending 上屏。
    queueMicrotask(() => {
      void runTurn(target, assistantMsg.id, turns, plan)
    })
    // 发送链路的闭包均在本组件体稳定声明（effect 之前），仅响应会话切换与运行态 / 上限变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id, session?.autoStart, busy, atParallelLimit])

  /* ———— 以下 hook（useEffect / useCallback / useMemo）及其依赖函数必须先于下方
     `if (!session)` 早退声明：session 缺失时早退会跳过后面的 hook，两种渲染的
     hook 数量不一致，React 状态槽位错位（react-hooks/rules-of-hooks 真实缺陷）。
     函数体只消费组件顶部的 state/ref，不触碰 session，空会话下空转无害。 ———— */

  const handleScroll = () => {
    const el = scrollRef.current
    if (el) {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight
      // 上滚识别：拖动原生滚动条 / 键盘 PageUp / ↑ / Home 不经过 onWheel，
      // 只看输入事件会漏掉它们；这里比较 scrollTop 的减小量。内容在上方增长时
      // 浏览器 scroll anchoring 也会让 scrollTop 变小，用内容高度同增排除这种位移。
      const heightDelta = el.scrollHeight - scrollHeightRef.current
      if (el.scrollTop < scrollTopRef.current - 4 && heightDelta <= 0) {
        userScrolledRef.current = true
        stickToBottomRef.current = false
      }
      if (distance <= 4) {
        // 只有真正贴底才恢复自动跟随。若在距底 80px 内就恢复，上滚几像素后
        // 下一个流式 token 又会把视图拉回底部，旧内容几乎滑不上去。
        userScrolledRef.current = false
        stickToBottomRef.current = true
      } else if (userScrolledRef.current) {
        // 用户主动离开底部：停止自动跟随
        stickToBottomRef.current = false
      }
      // userScrolled=false 且不在底部：内容增长（含 scroll anchoring）触发的
      // scroll 事件，不改变吸底状态 —— 生成过程不会被误打断
      scrollTopRef.current = el.scrollTop
      scrollHeightRef.current = el.scrollHeight
      setShowScrollToBottom(distance >= 80)
      // 轮次导航高亮：贴底即末轮；否则取顶部越过视口上沿 96px 的最后一轮
      if (rounds.length > 1) {
        let current: string | null = rounds[0]?.key ?? null
        if (distance < 80) {
          current = rounds[rounds.length - 1]?.key ?? current
        } else {
          const top = el.getBoundingClientRect().top
          for (const round of rounds) {
            const node = roundRefs.current.get(round.key)
            if (!node) {
              continue
            }
            if (node.getBoundingClientRect().top - top <= 96) {
              current = round.key
            } else {
              break
            }
          }
        }
        setActiveRoundKey((prev) => (prev === current ? prev : current))
      }
    }
  }

  // 轮次增删后刷新一次导航高亮（首屏未滚动时也点亮当前轮）
  React.useEffect(() => {
    const frame = requestAnimationFrame(handleScroll)
    return () => cancelAnimationFrame(frame)
    // handleScroll 为渲染体内函数，仅在轮次数变化时补一次测量
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rounds.length])

  /** 打开（或聚焦已打开的）产出文件卡片的侧边栏预览页签；重复点击聚焦并刷新内容 */
  const openFilePreview = (artifact: CodeArtifact) => {
    // 读同步镜像而非渲染闭包：openWorkspaceFile（useCallback 缓存）链路里，
    // pending 占位与解析完成的两笔更新之间渲染可能尚未提交，闭包快照会漏查重
    const existing = drawerTabsRef.current.find((tab) => tab.file?.key === artifact.id)
    const file = {
      key: artifact.id,
      name: artifact.name,
      language: artifact.language,
      code: artifact.code,
      path: artifact.workspacePath,
      doc: artifact.doc,
      unsupportedReason: artifact.unsupportedReason,
      pending: artifact.pending,
    }
    if (existing) {
      setDrawerTabs((current) =>
        current.map((tab) => (tab.id === existing.id ? { ...tab, file } : tab))
      )
      setActiveDrawerTabId(existing.id)
    } else {
      const tab: DrawerTab = { id: nextDrawerTabId(), tool: "file", file }
      setDrawerTabs((current) => [...current, tab])
      setActiveDrawerTabId(tab.id)
    }
    setDrawerOpen(true)
  }

  /**
   * 附件 pill 点击预览（A-05）：附件库按 id 定位，复用 FilePanel 三态渲染；
   * 附件不在工作区内，无 path（不显示「在资源管理器查看」）。
   * 过程步骤 / 正文里出现附件库相对路径时也由 openWorkspaceFile 转到这里。
   */
  const openAttachmentPreview = React.useCallback(
    (attachId: string, name: string) => {
      const id = `attach:${attachId}`
      const language = name.includes(".") ? name.split(".").pop() ?? "" : ""
      const fileBase = { id, name, language, code: "", lines: 0 }
      openFilePreview({ ...fileBase, pending: true })
      void attachmentPreview(attachId)
        .then((payload) => {
          if (payload.mode === "text") {
            const content = payload.content
            openFilePreview({
              ...fileBase,
              name: content.name || name,
              code:
                content.content +
                (content.truncated ? "\n\n…（内容超过 256KB，已截断预览）" : ""),
              lines: content.content.split("\n").length,
            })
          } else if (payload.mode === "doc") {
            openFilePreview({ ...fileBase, doc: payload.doc })
          } else {
            openFilePreview({ ...fileBase, unsupportedReason: payload.reason })
          }
        })
        .catch((error: unknown) => {
          openFilePreview({
            ...fileBase,
            unsupportedReason:
              error instanceof Error ? error.message : "无法读取该附件",
          })
        })
    },
    // openFilePreview 是渲染体内函数（经 openFilePreview 的同步镜像去重），无稳定依赖
    []
  )

  /**
   * 过程文件 / 工作区文件点击预览：后端 doc 解析核心分发（docx/xlsx/pptx/pdf/图片
   * 返回结构化载荷，其余按文本读取，不可预览给原因）；页签先开、解析中占位，
   * 完成后原位刷新内容。
   */
  const openWorkspaceFile = React.useCallback(
    (rawPath: string) => {
      let relPath = rawPath
      // 绝对路径（file:// / 盘符 / 类 Unix）：仅接受工作区根内，换算成相对路径；
      // 根外不读文件，直接给占位说明（后端仍只认相对路径 + canonicalize 校验）。
      const absolute = absoluteFileTarget(rawPath)
      if (absolute) {
        const relative = workspaceRelFromAbsolute(rawPath, workspaceRoots)
        if (!relative) {
          const normalizedAbsolute = absolute.replace(/\\/g, "/")
          const name = normalizedAbsolute.split("/").pop() || normalizedAbsolute
          openFilePreview({
            id: `fs:abs:${normalizedAbsolute}`,
            name,
            language: name.includes(".") ? (name.split(".").pop() ?? "") : "",
            code: "",
            lines: 0,
            unsupportedReason: "该文件不在当前工作区，无法预览。",
          })
          return
        }
        relPath = relative
      }
      // 附件库相对路径（过程步骤里 read_file 读图的路径、模型正文里的附件引用）
      // 不在工作区内：改走附件预览，侧边栏照常显示图片 / 文档
      const attachId = attachmentIdFromPath(relPath)
      if (attachId) {
        openAttachmentPreview(attachId, relPath.replace(/\\/g, "/").split("/").pop() ?? relPath)
        return
      }
      const normalized = relPath.replace(/\\/g, "/")
      const id = `fs:${normalized}`
      const name = normalized.split("/").pop() ?? normalized
      const language = name.includes(".") ? name.split(".").pop() ?? "" : ""
      openFilePreview({ id, name, language, code: "", lines: 0, workspacePath: normalized, pending: true })
      // 无项目会话的文件落在会话临时工作区（A-26），后端按 sessionId 定位；
      // 有项目时仍按项目根解析，两者共用同一套相对路径 / 越界校验。
      const preview =
        workspaceRoots.length > 0
          ? fsPreviewFile(workspaceRoots, relPath)
          : scratchPreviewFile(sessionId, relPath)
      void preview
        .then((payload) => {
          if (payload.mode === "text") {
            const file = payload.content
            openFilePreview({
              id,
              name: file.name || name,
              language,
              code:
                file.content +
                (file.truncated ? "\n\n…（内容超过 256KB，已截断预览）" : ""),
              lines: file.content.split("\n").length,
              workspacePath: normalized,
            })
          } else if (payload.mode === "doc") {
            openFilePreview({ id, name, language, code: "", lines: 0, workspacePath: normalized, doc: payload.doc })
          } else {
            openFilePreview({
              id,
              name,
              language,
              code: "",
              lines: 0,
              workspacePath: normalized,
              unsupportedReason: payload.reason,
            })
          }
        })
        .catch((error: unknown) => {
          openFilePreview({
            id,
            name,
            language,
            code: "",
            lines: 0,
            workspacePath: normalized,
            unsupportedReason:
              error instanceof Error ? error.message : "无法读取该文件",
          })
        })
    },
    // openFilePreview 是渲染体内函数，依赖取 roots / 会话变化即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rootsKey, sessionId]
  )

  /** 抽屉「工作区文件」页签的真实条目（有项目根时用扫描结果，空则显示空态） */  const drawerWorkspaceEntries = React.useMemo(
    () =>
      workspaceRoots.length === 0
        ? undefined
        : workspaceEntries.map((entry) => ({
            name: entry.path,
            kind:
              entry.kind === "folder"
                ? ("folder" as const)
                : workspaceEntryKind(entry.path),
          })),
    [workspaceEntries, workspaceRoots.length]
  )

  /** 打开（或聚焦已打开的）抽屉工具页签；tabPatch 在同批状态更新中改写页签属性（如跨项目 roots） */
  const openDrawerTool = React.useCallback(
    (tool: DrawerTool, tabPatch?: Partial<DrawerTab>) => {
      const existing = drawerTabsRef.current.find((tab) => tab.tool === tool)
      if (existing) {
        setActiveDrawerTabId(existing.id)
        if (tabPatch) {
          setDrawerTabs((current) =>
            current.map((tab) => (tab.id === existing.id ? { ...tab, ...tabPatch } : tab))
          )
        }
      } else {
        const tab: DrawerTab = { id: nextDrawerTabId(), tool, ...tabPatch }
        setDrawerTabs((current) => [...current, tab])
        setActiveDrawerTabId(tab.id)
      }
      setDrawerOpen(true)
    },
    []
  )

  /** B-07：会话内摘要行 / 浮动胶囊列表项 → 在右侧打开该子代理的独立会话页签。
   *  同一 agentId 已开页签时只聚焦，不重复新建。 */
  const openSubagentTab = React.useCallback(
    (agentId: string, description: string) => {
      const existing = findSubagentTab(drawerTabsRef.current, agentId)
      if (existing) {
        setActiveDrawerTabId(existing.id)
      } else {
        const tab: DrawerTab = {
          id: nextDrawerTabId(),
          tool: "subagent",
          subagentAgentId: agentId,
          subagentTitle: description,
        }
        setDrawerTabs((current) => [...current, tab])
        setActiveDrawerTabId(tab.id)
      }
      setDrawerOpen(true)
    },
    []
  )

  /** 子代理被回退 / 删除后，对应独立会话页签在渲染期一并清理（A-09 口径，
   *  不用 effect setState）；活动页签失效时回退到最后一个页签。 */
  const liveSubagentIds = React.useMemo(
    () =>
      new Set(
        sessionSubagents
          .map((message) => message.subagent?.agentId)
          .filter((agentId): agentId is string => Boolean(agentId))
      ),
    [sessionSubagents]
  )
  const prunedDrawerTabs = pruneSubagentTabs(drawerTabs, liveSubagentIds)
  if (prunedDrawerTabs !== drawerTabs) {
    setDrawerTabs(prunedDrawerTabs)
    if (
      activeDrawerTabId &&
      !prunedDrawerTabs.some((tab) => tab.id === activeDrawerTabId)
    ) {
      setActiveDrawerTabId(prunedDrawerTabs[prunedDrawerTabs.length - 1]?.id ?? null)
    }
  }

  // Ctrl+` 打开 / 聚焦终端页签，Ctrl+T 打开浏览器页签；设置页打开时不抢快捷键。
  // 用 ref 持有最新 openDrawerTool，避免每次渲染重绑 window 监听。
  const openDrawerToolRef = React.useRef(openDrawerTool)
  React.useEffect(() => {
    openDrawerToolRef.current = openDrawerTool
  }, [openDrawerTool])
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.metaKey) {
        return
      }
      const terminal = event.key === "`" || event.code === "Backquote"
      const browser = !terminal && event.key.toLowerCase() === "t"
      if (!terminal && !browser) {
        return
      }
      if (settingsSection !== null) {
        return
      }
      // 终端聚焦时 Ctrl+T 留给 shell（transpose），不抢浏览器页签
      if (
        browser &&
        (document.activeElement as HTMLElement | null)?.closest(".xterm")
      ) {
        return
      }
      event.preventDefault()
      if (terminal) {
        // 抽屉已开且终端页签已激活时，靠递增信号把焦点交给 xterm
        setTerminalFocusSeq((current) => current + 1)
      }
      openDrawerToolRef.current(terminal ? "terminal" : "browser")
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [settingsSection])

  /** 导航应用内浏览器面板：模型工具调用（带 requestId 回传几何供截图）与
   *  会话内外链点击共用；seq 递增强制 BrowserPanel 重新初始化历史 */
  const navigateBrowser = React.useCallback((url: string, requestId?: string) => {
    openDrawerToolRef.current("browser")
    browserNavSeqRef.current += 1
    setBrowserNav({ url, requestId, seq: browserNavSeqRef.current })
  }, [])

  /** 会话正文外链点击：在应用内浏览器面板打开（仅 http(s) 链接会路由到这里） */
  const openLinkInBrowser = React.useCallback(
    (url: string) => navigateBrowser(url),
    [navigateBrowser]
  )

  /**
   * 正文本地行内图片源 → 可内联的 data URL：工作区相对路径走文件预览，
   * `attach:<id>` / 附件库相对路径走附件预览；非图片 / 超限 / 不存在返回 null
   * （渲染端显示占位，点击仍可走侧边栏预览看到原因）。
   */
  const resolveInlineImage = React.useCallback(
    async (src: string): Promise<string | null> => {
      // 知识库图片（kbimg:）走独立 IPC：doc_image_raw 取原始字节转 blob URL
      if (parseKbImageToken(src)) {
        return resolveKbImage(src)
      }
      const dataUrlOf = (payload: PreviewPayload): string | null => {
        if (payload.mode === "doc") {
          return payload.doc?.kind === "image" ? (payload.doc.dataUrl ?? null) : null
        }
        if (
          payload.mode === "text" &&
          payload.content.name.toLowerCase().endsWith(".svg")
        ) {
          // Rust doc::detect_format 不把 svg 归入图片：按文本载荷补内联 SVG
          return `data:image/svg+xml;utf8,${encodeURIComponent(payload.content.content)}`
        }
        return null
      }
      const attachId = attachmentIdFromToken(src) ?? attachmentIdFromPath(src)
      if (attachId) {
        try {
          return dataUrlOf(await attachmentPreview(attachId))
        } catch {
          return null
        }
      }
      const path = fileRefPath(src, { allowSpaces: true, lenient: true })
      if (!path) {
        return null
      }
      try {
        const payload =
          workspaceRoots.length > 0
            ? await fsPreviewFile(workspaceRoots, path)
            : await scratchPreviewFile(sessionId, path)
        return dataUrlOf(payload)
      } catch {
        return null
      }
    },
    // 与 openWorkspaceFile 同口径：依赖 roots / 会话变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rootsKey, sessionId]
  )

  // B-26：模型调用 browser_snapshot 时，后端发事件请求打开 / 导航浏览器页签。
  // 只处理当前会话；文本模型降级路线不带 requestId（只打开不截图）。
  React.useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    void listen<{ sessionId: string; requestId?: string; url: string }>(
      "browser-navigate",
      (event) => {
        if (event.payload.sessionId !== sessionId) {
          return
        }
        navigateBrowser(event.payload.url, event.payload.requestId)
      }
    )
      .then((stop) => {
        if (disposed) {
          stop()
        } else {
          unlisten = stop
        }
      })
      .catch(() => {
        // 非 Tauri 环境 / 事件通道不可用时忽略；手动打开浏览器页签仍可用
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [sessionId, navigateBrowser])

  // 侧栏「查看源文件夹」请求（会话内）：开 / 聚焦本会话抽屉的文件页签；
  // 请求项目 ≠ 会话项目时把该项目 roots 写入页签（跨项目浏览，预览/reveal 随 tab roots）
  const filesRequestSeqRef = React.useRef(0)
  React.useEffect(() => {
    if (!filesRequest || filesRequest.seq === filesRequestSeqRef.current) {
      return
    }
    filesRequestSeqRef.current = filesRequest.seq
    const project = projects.find((item) => item.id === filesRequest.projectId)
    const tabPatch =
      project && project.id !== projectId
        ? { roots: project.folders.map((folder) => folder.path) }
        : undefined
    openDrawerTool("files", tabPatch)
    // 仅在请求信号推进时消费；openDrawerTool / projects 为渲染期稳定引用
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filesRequest?.seq])

  if (!session) {
    return (
      <main className="flex min-w-0 flex-1 items-center justify-center">
        <p className="text-body-sm text-subtle-foreground">该任务已被删除</p>
      </main>
    )
  }

  const handleSend = async (text: string, options: ComposerSendOptions) => {
    // 生成态以同步镜像兜底：队列提升先占槽后 UI 可能还没重渲染，同一帧的发送
    // 也必须走排队，不能并发开第二轮
    const generatingNow = busy || getGeneratingSessionIds().includes(sessionId)
    // B-04：生成中发送走队列 / 追加强调通道（不再丢弃输入）；
    // 没有 delivery 标记（同帧竞态）按默认排队处理
    if (generatingNow) {
      const delivery = options.delivery ?? "queue"
      const item: QueuedInput = {
        id: `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        text,
        refs: options.refs,
        createdAt: Date.now(),
        mode: "queue",
      }
      if (delivery === "guide") {
        // 带上下文引用的输入不能内联注入（对齐 ZCode canSteer：attachments === undefined）
        if (options.refs.length > 0) {
          enqueueInput(sessionId, item)
          toast(
            "info",
            "已改为排队",
            "带附件 / 引用的输入不能追加强调，将在本轮结束后作为新一轮发送"
          )
          return
        }
        enqueueInput(sessionId, { ...item, mode: "guide" })
        const accepted = await agentSteer({ sessionId, id: item.id, text })
        if (!accepted) {
          // 轮次恰好收尾 / 已取消：原地降级为排队（对标 ZCode guide 降级）
          setQueuedInputMode(sessionId, item.id, "queue")
          return
        }
        toast("success", "已追加强调", "内容将在下一个模型步之前插入本轮")
        return
      }
      enqueueInput(sessionId, item)
      return
    }
    if (atParallelLimit) {
      // 并行上限：提示等待而非静默拒绝
      toast(
        "info",
        `并行任务已达上限（${MAX_PARALLEL_GENERATIONS} 个）`,
        "等待其它会话的生成完成后再发送"
      )
      return
    }
    const target = resolveTurnTarget(sessionId)
    if (!target) {
      toast(
        "warning",
        "尚未选择可用模型",
        "请在输入框下方选择模型，或前往 设置 → 模型 配置供应商"
      )
      return
    }
    const model = target.model
    const provider = target.provider

    // 附件读取策略提示：≤64 KiB 文本仍内联（首帧可能稍慢）；更大文本 / 文档 /
    // 图片只给附件库路径，由模型用 read_file 按需读取（读取步骤会出现在工作过程）
    const largeAttach = options.refs.find(
      (ref) => ref.kind === "attach" && (ref.size ?? 0) > ATTACH_NOTICE_BYTES
    )
    if (largeAttach && largeAttach.size) {
      const inline = isInlineTextAttachment(largeAttach)
      toast(
        "info",
        inline ? "已内联大附件" : "附件改为按需读取",
        inline
          ? `「${largeAttach.name}」（${formatBytes(largeAttach.size)}）随本轮请求发送，模型首帧可能稍慢`
          : `「${largeAttach.name}」（${formatBytes(largeAttach.size)}）未整体内联；模型会用 read_file 按需读取，读取步骤会出现在工作过程`
      )
    }

    let outgoingText = text
    let outgoingRefs = options.refs
    let baseMessages = messages
    let usedTokens = contextInfo?.used ?? 0

    // 「/compact」指令：先把历史压缩为摘要，再决定是否继续发送剩余文本
    const compactRequested = outgoingRefs.some(
      (ref) => ref.kind === "command" && ref.id === "cmd-compact"
    )
    if (compactRequested) {
      // 模型摘要经辅助通道生成（可能等待数秒）；失败自动回退确定性摘要
      const plan = await compactContext("manual", undefined, target)
      if (plan) {
        baseMessages = plan.messages
        usedTokens = computeContextUsage(baseMessages, effectiveContextWindow(model))?.used ?? 0
      } else {
        toast(
          "info",
          "暂无可压缩的上下文",
          "至少需要 2 轮对话，才会把较早的轮次压缩为摘要"
        )
      }
      // 去掉指令 token 后若没有其他内容，则只执行压缩
      outgoingText = text
        .replace(/(^|\s)\/compact(?=$|\s)/g, "$1")
        .replace(/\s{2,}/g, " ")
        .trim()
      outgoingRefs = parseContextTokens(outgoingText)
      // 文本重解析只带 token 里的 id：附件大小从原 refs 按 id 回填（估算口径不丢）
      const sizeById = new Map(
        options.refs
          .filter((ref) => ref.kind === "attach" && ref.id)
          .map((ref) => [ref.id as string, ref.size])
      )
      outgoingRefs = outgoingRefs.map((ref) =>
        ref.kind === "attach" && ref.id && sizeById.has(ref.id)
          ? { ...ref, size: sizeById.get(ref.id) }
          : ref
      )
      if (!outgoingText) {
        return
      }
    }

    // 发送前预检：本轮输入会让上下文越过阈值时，先自动压缩再发送（阈值扣减式，
    // 窗口需给模型输出预留——与轮末 autoCompact effect 同一判定口径）
    if (autoCompact) {
      const projected = usedTokens + estimateTokens(outgoingText)
      if (
        projected / effectiveContextWindow(model) >=
        compactThresholdRatio(effectiveContextWindow(model), effectiveMaxOutput(model))
      ) {
        const plan = await compactContext("auto", baseMessages, target)
        if (plan) {
          baseMessages = plan.messages
        }
      }
    }

    const userMsg = createLocalMessage("user", outgoingText, {
      ...(outgoingRefs.length > 0 ? { contextRefs: outgoingRefs } : {}),
    })
    // 知识库检索计划：显式指定（options.knowledgeBaseIds 来自 kb token）> 项目绑定 > 不检索；
    // 检索本身由工作流内的内置工具（kb_list / kb_docs / kb_search）执行
    const plan = buildRetrievalPlan(outgoingText, options.knowledgeBaseIds, sessionId)
    const assistantMsg = createLocalMessage("assistant", "", {
      status: "pending",
      modelLabel: model.modelId,
      modelProvider: provider.name,
    })
    const turns = buildTurns(baseMessages, outgoingText, outgoingRefs)
    // 新一轮开始：无论此前是否上滚，立即吸底定位到本轮问答
    forceStickToBottom()
    appendMessage(sessionId, userMsg)
    appendMessage(sessionId, assistantMsg)
    // 过程流在 runTurn 内统一重置（send / retry / autoStart / 队列出队同一入口）
    void runTurn(target, assistantMsg.id, turns, plan)
  }

  const handleRetry = (assistantMsg: ChatMessage) => {
    // 同步镜像兜底：队列提升先占槽的同帧竞态也不允许并发重试
    if (busy || atParallelLimit || getGeneratingSessionIds().includes(sessionId)) {
      return
    }
    const target = resolveTurnTarget(sessionId)
    if (!target) {
      toast(
        "warning",
        "尚未选择可用模型",
        "请在输入框下方选择模型，或前往 设置 → 模型 配置供应商"
      )
      return
    }
    const index = messages.findIndex((item) => item.id === assistantMsg.id)
    if (index === -1) {
      return
    }
    const history = messages.slice(0, index)
    const lastUser = [...history].reverse().find((item) => item.role === "user")
    if (!lastUser) {
      return
    }
    const turns = buildTurns(history)
    // 重试按原输入重新推导检索计划（检索在工作流内重新执行）
    const explicitKbIds = (lastUser.contextRefs ?? [])
      .filter((ref) => ref.kind === "kb")
      .map((ref) => ref.id)
      .filter((id): id is string => Boolean(id))
    const plan = buildRetrievalPlan(lastUser.content, explicitKbIds, sessionId)
    forceStickToBottom()
    void runTurn(target, assistantMsg.id, turns, plan)
  }

  /**
   * 队列项「立即发送」：生成中 = 立即追加（guide，注入本轮下一步）；
   * 空闲 = 提升为新一轮（中断 / 出错 / 刷新后队列的继续入口）。
   */
  const handleQueueSendNow = (id: string) => {
    const item = getSession(sessionId)?.queue?.find((entry) => entry.id === id)
    if (!item) {
      return
    }
    if (busy) {
      if (item.refs.length > 0) {
        toast(
          "info",
          "带引用的输入不能追加",
          "该项将在本轮结束后作为新一轮发送"
        )
        return
      }
      if (item.mode === "guide") {
        return
      }
      setQueuedInputMode(sessionId, id, "guide")
      void agentSteer({ sessionId, id, text: item.text }).then((accepted) => {
        if (!accepted) {
          setQueuedInputMode(sessionId, id, "queue")
          toast(
            "info",
            "追加强调改为排队",
            "当前轮次已接近结束，将在本轮结束后作为新一轮发送"
          )
        }
      })
      return
    }
    if (atParallelLimit) {
      toast(
        "info",
        `并行任务已达上限（${MAX_PARALLEL_GENERATIONS} 个）`,
        "等待其它会话的生成完成后再发送"
      )
      return
    }
    void promoteQueueItem(sessionId, item)
  }

  /** 队列项编辑：移出队列并回填输入框（可在修改后重新发送 / 排队） */
  const handleQueueEdit = (id: string) => {
    const item = getSession(sessionId)?.queue?.find((entry) => entry.id === id)
    if (!item) {
      return
    }
    removeQueuedInput(sessionId, id)
    composerRef.current?.setDraft(item.text)
  }

  const handleQueueDelete = (id: string) => {
    removeQueuedInput(sessionId, id)
  }

  /** 用户主动滚动（滚轮上滚 / 触摸 / 滚动条拖动）：立即离开吸底，不等 scroll 事件，
   *  避免下一个流式 token 抢先贴底。滚动条拖动 / 键盘上滚由 handleScroll 的
   *  scrollTop 减小量兜住。 */
  const handleUserScroll = (
    event: React.WheelEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement> | React.PointerEvent<HTMLDivElement>
  ) => {
    if ("deltaY" in event) {
      if (event.deltaY < 0) {
        userScrolledRef.current = true
        stickToBottomRef.current = false
      }
    } else if ("touches" in event) {
      userScrolledRef.current = true
      stickToBottomRef.current = false
    } else if (event.type === "pointerdown") {
      userScrolledRef.current = true
      stickToBottomRef.current = false
    }
  }

  /** 回到底部：恢复吸底并平滑滚动（滚动到位后 handleScroll 自动隐藏按钮） */
  const scrollToBottom = () => {
    userScrolledRef.current = false
    stickToBottomRef.current = true
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" })
  }

  /**
   * 轮次导航点击：平滑滚到该轮顶部。跳向非末轮视为用户主动离开底部
   *（置上滚标记，流式生成不再抢滚动）；跳回末轮恢复吸底跟随。
   */
  const jumpToRound = (index: number) => {
    const round = rounds[index]
    const container = scrollRef.current
    const node = round ? roundRefs.current.get(round.key) : null
    if (!container || !node) {
      return
    }
    const isLast = index === rounds.length - 1
    userScrolledRef.current = !isLast
    stickToBottomRef.current = isLast
    if (isLast) {
      container.scrollTo({ top: container.scrollHeight, behavior: "smooth" })
      return
    }
    const top =
      container.scrollTop +
      node.getBoundingClientRect().top -
      container.getBoundingClientRect().top -
      12
    container.scrollTo({ top, behavior: "smooth" })
  }

  /** 删除单轮（消息 footer 的删除按钮）：一次删除该轮全部消息 */
  const deleteRound = (round: MessageRound) => {
    if (busy) {
      return
    }
    deleteMessages(
      sessionId,
      round.messages.map((message) => message.id)
    )
  }

  /** 回退完成后：截断内存消息、清队列 / 过程流 / 待审批，并清理被删消息的附件 */
  const handleRewound = (outcome: RewindOutcome, kept: ChatMessage[]) => {
    const removed = session
      ? session.messages.filter(
          (message) => !kept.some((keptMessage) => keptMessage.id === message.id)
        )
      : []
    const attachIds = collectAttachIds(removed)
    rewindSession(sessionId, kept)
    // 被移除轮次的过程流 / 待审批不再有任何消费方
    startProcess(sessionId)
    clearSessionConfirm(sessionId)
    exitManage()
    setRewindTargetKey(null)
    // 回退后消息已截断：恢复吸底并清掉上滚标记（否则新内容不会跟随）
    userScrolledRef.current = false
    stickToBottomRef.current = true
    if (attachIds.length > 0) {
      // 消息行已在 session_rewind 事务内删除，附件引用计数此时才安全
      void attachDelete(attachIds).catch((error) => {
        console.error("[sanctum] 回退后清理附件失败", error)
      })
    }
    // 消息截断/回填本身可见；只有文件恢复/删除的结果在界面外，保留这一条提示
    if (outcome.restored.length > 0 || outcome.deleted.length > 0) {
      const parts = [`已移除 ${outcome.removedMessages} 条消息`]
      if (outcome.restored.length > 0) {
        parts.push(`恢复 ${outcome.restored.length} 个文件`)
      }
      if (outcome.deleted.length > 0) {
        parts.push(`删除 ${outcome.deleted.length} 个文件`)
      }
      toast("info", "已回退会话", parts.join("，"))
    }
  }

  /** B-18：打开最后一轮编辑确认（仅最新真实 user 消息；管理模式下入口不渲染） */
  const beginEdit = (messageId: string) => {
    const generatingNow =
      busy || getGeneratingSessionIds().includes(sessionId)
    if (generatingNow) {
      toast("info", "生成中无法编辑", "请先停止本轮生成")
      return
    }
    const plan = buildLastRoundEditPlan(messages)
    if (!plan || plan.target.id !== messageId) {
      toast("info", "仅最后一条提问可编辑")
      return
    }
    setEditPlan(plan)
  }

  /** 编辑截断成功后（B-18）：截断内存历史、清理过程流 / 审批 / 队列，回填最后一轮提问 */
  const handleEditApplied = () => {
    if (!editPlan) {
      return
    }
    const plan = editPlan
    const resetTitle =
      plan.isFirstUser && (session?.titleSource ?? "first_input") !== "custom"
    rewindSession(sessionId, plan.kept)
    // 被移除轮次的过程流 / 待审批不再有任何消费方
    startProcess(sessionId)
    clearSessionConfirm(sessionId)
    exitManage()
    setEditPlan(null)
    forceStickToBottom()
    if (resetTitle) {
      // 首条提问被编辑：标题回到首条来源，下一轮 B-12 按新首条重新生成
      resetSessionTitleForEdit(sessionId, editTitleText(plan.target.content))
    }
    // 仅最后一轮可编辑：被移除的 user 消息就是目标消息，其附件随草稿继续使用，
    // 不调用 attachDelete；若用户删掉 token 且未重发，启动 sweep_stale 兜底回收。
    composerRef.current?.setDraft(
      plan.target.content,
      attachmentMetasFromRefs(plan.target.contextRefs)
    )
  }

  /** 从指定轮分叉：只复制该轮及之前的消息前缀；后端复制会话私有 scratch */
  const forkRound = async (round: MessageRound) => {
    if (busy || !session || forkingRoundKey) {
      return
    }
    const first = round.messages[0]
    const last = round.messages[round.messages.length - 1]
    const endIndex = last
      ? session.messages.findIndex((message) => message.id === last.id)
      : -1
    if (!first || endIndex < 0) {
      return
    }
    const prefix = session.messages.filter(
      (message, index) =>
        index <= endIndex &&
        (message.compaction === undefined || message.compaction.at < first.createdAt)
    )
    setForkingRoundKey(round.key)
    try {
      await forkSession({
        sourceSessionId: sessionId,
        messages: prefix,
        title: session.title,
      })
    } catch (error) {
      toast(
        "danger",
        "创建分支失败",
        error instanceof Error ? error.message : String(error)
      )
    } finally {
      setForkingRoundKey(null)
    }
  }

  const exitManage = () => {
    setManageMode(false)
    setSelectedRounds(new Set())
  }

  /** 切换主区视图页签；离开会话页签时退出批量管理 */
  const handleViewChange = (view: ChatViewTab) => {
    setActiveView(view)
    if (view !== "chat" && manageMode) {
      exitManage()
    }
  }

  /**
   * 文件页签树点击 = 原地更新该页签的预览（对标 ZCode navigateFileManagerSidePane：
   * 不新建页签、不改 id、不切激活）；先置 pending 占位，fs_preview_file 完成后原位刷新。
   */
  const navigateFilesTab = (tabId: string, relPath: string, roots: string[]) => {
    const normalized = relPath.replace(/\\/g, "/")
    const key = `fs:${normalized}`
    const name = normalized.split("/").pop() ?? normalized
    const language = name.includes(".") ? name.split(".").pop() ?? "" : ""
    const pending: FilePreviewRef = { key, name, language, code: "", path: normalized, pending: true }
    setDrawerTabs((current) =>
      current.map((tab) => (tab.id === tabId ? { ...tab, file: pending } : tab))
    )
    void fsPreviewFile(roots, relPath)
      .then((payload) => {
        const file: FilePreviewRef =
          payload.mode === "text"
            ? {
                key,
                name: payload.content.name || name,
                language,
                path: normalized,
                code:
                  payload.content.content +
                  (payload.content.truncated
                    ? "\n\n…（内容超过 256KB，已截断预览）"
                    : ""),
              }
            : payload.mode === "doc"
              ? { key, name, language, path: normalized, code: "", doc: payload.doc }
              : { key, name, language, path: normalized, code: "", unsupportedReason: payload.reason }
        setDrawerTabs((current) =>
          current.map((tab) => (tab.id === tabId ? { ...tab, file } : tab))
        )
      })
      .catch((error: unknown) => {
        setDrawerTabs((current) =>
          current.map((tab) =>
            tab.id === tabId
              ? {
                  ...tab,
                  file: {
                    ...pending,
                    pending: false,
                    unsupportedReason:
                      error instanceof Error ? error.message : "无法读取该文件",
                  },
                }
              : tab
          )
        )
      })
  }

  /** 打开（或聚焦已打开的）会话 HTML 块的侧边栏预览页签；再次点击会刷新页签内容 */
  const openHtmlPreview = (messageId: string, html: HtmlBlockRef) => {
    // 全局块标识 = 消息 id + 块内序号：同一块重复点击聚焦同一页签
    const key = `${messageId}:${html.key}`
    const existing = drawerTabsRef.current.find((tab) => tab.html?.key === key)
    if (existing) {
      setDrawerTabs((current) =>
        current.map((tab) => (tab.id === existing.id ? { ...tab, html: { ...html, key } } : tab))
      )
      setActiveDrawerTabId(existing.id)
    } else {
      const tab: DrawerTab = { id: nextDrawerTabId(), tool: "html", html: { ...html, key } }
      setDrawerTabs((current) => [...current, tab])
      setActiveDrawerTabId(tab.id)
    }
    setDrawerOpen(true)
  }

  /** 打开（或聚焦已打开的）会话 Mermaid 块的侧边栏查看页签；重复点击刷新内容 */
  const openMermaidPreview = (messageId: string, mermaid: MermaidBlockRef) => {
    const key = `${messageId}:${mermaid.key}`
    const existing = drawerTabsRef.current.find((tab) => tab.mermaid?.key === key)
    if (existing) {
      setDrawerTabs((current) =>
        current.map((tab) =>
          tab.id === existing.id ? { ...tab, mermaid: { ...mermaid, key } } : tab
        )
      )
      setActiveDrawerTabId(existing.id)
    } else {
      const tab: DrawerTab = {
        id: nextDrawerTabId(),
        tool: "mermaid",
        mermaid: { ...mermaid, key },
      }
      setDrawerTabs((current) => [...current, tab])
      setActiveDrawerTabId(tab.id)
    }
    setDrawerOpen(true)
  }

  /**
   * 知识库图片点击：打开大图查看器（复用 ImagePanel 的适应 / 1:1）；
   * 图片字节由查看器按需经 `doc_image_raw` 拉取，点击链路不做 IO。
   */
  const openKbImageView = (docId: string, imageId: string, alt: string) => {
    setKbImageView({ docId, imageId, alt })
  }

  /**
   * 证据来源分段点击：分段原文（摄入切块即 Markdown 文本）直接装入预览页签，
   * 由 FilePanel 的 markdown 渲染分支（MdLite）呈现「文档 · 分段」视图；
   * 极端情况分段内容缺失时，回退整文档预览（doc_preview_doc 读缓存副本）。
   */
  const openChunkSource = (hit: RetrievalHit) => {
    const title = hit.title?.trim() || "分段正文"
    const content = (hit.content ?? "").trim()
    if (!content) {
      openDocSource(hit.docId, hit.docName)
      return
    }
    openFilePreview({
      id: `kb-chunk:${hit.chunkId || `${hit.docId}:${title}`}`,
      // 页签名含文档名的扩展名点，detectFileViewer 识别不了会回退 language 判形态
      name: `${hit.docName} · ${title}`,
      language: "md",
      code: content,
      lines: content.split("\n").length,
    })
  }

  /**
   * 证据来源「定位」：在设置页「知识文档」抽屉的切片管理页签里定位到命中分片。
   * 先置定位请求再切分区（面板挂载后消费信号），不改变当前会话抽屉的状态。
   */
  const locateChunkSource = (hit: RetrievalHit) => {
    const target = resolveLocateTarget(hit)
    if (!target) {
      return
    }
    requestDocLocate(target)
    openSettings("knowledge-docs")
  }

  /**
   * 证据来源回退：按 doc_id 走后端 doc_preview_doc（读摄入时缓存的原始副本，
   * 原件移动后仍可预览），页签先开、解析中占位，完成后原位刷新内容。
   */
  const openDocSource = (docId: string, docName: string) => {
    const id = `kb:${docId}`
    openFilePreview({ id, name: docName, language: "", code: "", lines: 0, pending: true })
    void docPreviewDoc(docId)
      .then((payload) => {
        if (payload.mode === "text") {
          const file = payload.content
          openFilePreview({
            id,
            name: file.name || docName,
            language: "",
            code:
              file.content +
              (file.truncated ? "\n\n…（内容超过 256KB，已截断预览）" : ""),
            lines: file.content.split("\n").length,
          })
        } else if (payload.mode === "doc") {
          openFilePreview({ id, name: docName, language: "", code: "", lines: 0, doc: payload.doc })
        } else {
          openFilePreview({
            id,
            name: docName,
            language: "",
            code: "",
            lines: 0,
            unsupportedReason: payload.reason,
          })
        }
      })
      .catch((error: unknown) => {
        openFilePreview({
          id,
          name: docName,
          language: "",
          code: "",
          lines: 0,
          unsupportedReason: error instanceof Error ? error.message : "无法读取该文档的原始副本",
        })
      })
  }

  /** 关闭抽屉页签；关闭的是当前页签时切换到相邻页签 */
  const closeDrawerTab = (id: string) => {
    const index = drawerTabs.findIndex((tab) => tab.id === id)
    const next = drawerTabs.filter((tab) => tab.id !== id)
    setDrawerTabs(next)
    if (activeDrawerTabId === id) {
      setActiveDrawerTabId(next[index - 1]?.id ?? next[next.length - 1]?.id ?? null)
    }
  }

  const toggleDrawerFull = () => {
    setDrawerFull((current) => !current)
  }
  /** 关闭抽屉时一并退出全屏：否则 main 仍带 hidden，抽屉卸载后会留下空白页 */
  const closeDrawer = () => {
    setDrawerOpen(false)
    setDrawerFull(false)
  }
  const toggleDrawer = () => {
    if (drawerOpen) {
      closeDrawer()
      return
    }
    setDrawerOpen(true)
  }

  /**
   * 抽屉左缘手柄：pointer 拖动调宽（结束时持久化；双击恢复默认）。
   * 卡顿根因修复：原先每次 pointermove 都 setDrawerWidth，整棵会话树
   * （消息流 / Markdown / 过程块 / 抽屉内容）逐帧重渲染，流式生成时叠加必卡；
   * 现在拖拽期间只写容器 style.width（rAF 合并同帧多次 move），pointerup 才
   * 一次性提交 React 状态。body.drawer-resizing 类统一禁选 / 光标并让抽屉内
   * iframe 不吞指针事件（拖动越过预览区不再断流）。
   */
  const beginDrawerResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return
    }
    event.preventDefault()
    const startX = event.clientX
    const startWidth = dragWidthRef.current
    document.body.classList.add("drawer-resizing")
    drawerResizingRef.current = true
    const onMove = (moveEvent: PointerEvent) => {
      // 手柄在左缘：向左拖 = 变宽；动态上限保证会话页 ≥610
      dragWidthRef.current = fitDrawerWidth(
        startWidth + (startX - moveEvent.clientX),
        sidebarOccupiesWidth(sidebarCollapsed)
      )
      if (resizeRafRef.current === 0) {
        resizeRafRef.current = requestAnimationFrame(() => {
          resizeRafRef.current = 0
          const box = drawerBoxRef.current
          if (box) {
            box.style.width = `${dragWidthRef.current}px`
          }
        })
      }
    }
    const onUp = () => {
      document.body.classList.remove("drawer-resizing")
      drawerResizingRef.current = false
      if (resizeRafRef.current !== 0) {
        cancelAnimationFrame(resizeRafRef.current)
        resizeRafRef.current = 0
      }
      // 收尾一次性同步 React 状态与持久化（后续常规渲染沿用该宽度）
      setDrawerWidth(dragWidthRef.current)
      localStorage.setItem(DRAWER_WIDTH_KEY, String(dragWidthRef.current))
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
    }
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }

  const resetDrawerWidth = () => {
    const next = fitDrawerWidth(DRAWER_WIDTH_DEFAULT, sidebarOccupiesWidth(sidebarCollapsed))
    setDrawerWidth(next)
    localStorage.setItem(DRAWER_WIDTH_KEY, String(next))
  }

  const toggleRound = (key: string) => {
    setSelectedRounds((current) => {
      const next = new Set(current)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  const confirmDeleteRounds = () => {
    if (selectedRounds.size === 0) {
      return
    }
    const ids = rounds
      .filter((round) => selectedRounds.has(round.key))
      .flatMap((round) => round.messages.map((message) => message.id))
    deleteMessages(sessionId, ids)
    exitManage()
  }

  /** 渲染一个对话轮次（批量管理模式带勾选框）：压缩卡片按时间位置拆前后两段共用 */
  const renderRound = (round: MessageRound) => {
    const selected = selectedRounds.has(round.key)
    // B-07：本轮有运行中 / parked 的子代理时锁定轮次结构（它们的结果要回到这一轮）
    const roundLocked = round.messages.some(
      (message) =>
        message.subagent?.status === "running" || message.subagent?.status === "parked"
    )
    const block = (
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {round.messages.map((message) => (
          <MessageRow
            key={message.id}
            message={message}
            busy={busy}
            locked={roundLocked}
            roundSize={round.messages.length}
            onRetry={handleRetry}
            onDeleteRound={() => deleteRound(round)}
            onRewindRound={() => setRewindTargetKey(round.key)}
            onForkRound={() => void forkRound(round)}
            onEditMessage={
              !manageMode && message.role === "user" && message.id === latestUserId
                ? () => beginEdit(message.id)
                : undefined
            }
            onRemember={
              // B-14：压缩摘要 / 子代理运行消息不提供；助手消息完成且有正文才可保存
              !message.compaction &&
              !message.subagent &&
              (message.role === "user" ||
                (message.status === "done" && message.content.trim().length > 0))
                ? () => setRememberTarget(message)
                : undefined
            }
            onPreviewHtml={(html) => openHtmlPreview(message.id, html)}
            onPreviewMermaid={(mermaid) => openMermaidPreview(message.id, mermaid)}
            liveProcess={
              message.id === liveAssistantId ? liveProcessBundle : undefined
            }
            // 父轮活过程块只挂父轮自己的审批；子代理透传的挂到对应子代理消息下（B-07）
            confirmReq={
              message.id === liveAssistantId && !activeConfirm?.origin ? activeConfirm : null
            }
            subagentConfirmNode={
              message.subagent && activeConfirm?.origin?.agentId === message.subagent.agentId ? (
                <ConfirmCard req={activeConfirm} />
              ) : null
            }
            onOpenSubagent={openSubagentTab}
            onOpenFile={openWorkspaceFile}
            onOpenChunkSource={openChunkSource}
            onLocateChunkSource={locateChunkSource}
            onAttachClick={openAttachmentPreview}
            onOpenLink={openLinkInBrowser}
            resolveImage={resolveInlineImage}
            onOpenKbImage={openKbImageView}
          />
        ))}
      </div>
    )
    if (!manageMode) {
      return (
        <div
          key={round.key}
          ref={(node) => {
            if (node) roundRefs.current.set(round.key, node)
            else roundRefs.current.delete(round.key)
          }}
        >
          {block}
        </div>
      )
    }
    return (
      <div
        key={round.key}
        ref={(node) => {
          if (node) roundRefs.current.set(round.key, node)
          else roundRefs.current.delete(round.key)
        }}
        className="flex items-start gap-2.5"
      >
        <Checkbox
          aria-label={`选择轮次 ${round.key}`}
          checked={selected}
          onCheckedChange={() => toggleRound(round.key)}
          className="mt-1 shrink-0 cursor-pointer"
        />
        {block}
      </div>
    )
  }

  /** 有终端页签时，抽屉关闭后仍挂载（隐藏）以保活 PTY；其余情况关闭即卸载 */
  const drawerHasTerminalTab = drawerTabs.some((tab) => tab.tool === "terminal")

  return (
    <div className="flex min-w-0 flex-1">
      {/* 抽屉全屏时占掉会话页（display:none 保留消息流 DOM，退出时恢复滚动位置） */}
      <main
        style={{ minWidth: CHAT_MIN_WIDTH }}
        className={cn(
          // @container：消息流 / 排队条 / 输入框按主区实际宽度分档（右侧栏开合时重排）
          "@container relative flex min-w-0 flex-1 flex-col",
          drawerFull && "hidden"
        )}
      >
        {/* 头部：视图页签（会话/轨迹/产出）+ 标题信息 + 批量管理 / 侧边栏开关 */}
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-sidebar px-3">
          <nav aria-label="会话视图页签" className="flex h-full shrink-0 items-center gap-0.5">
            {VIEW_TABS.map((tab) => {
              const active = activeView === tab.id
              return (
                <Button
                  key={tab.id}
                  variant="bare"
                  aria-pressed={active}
                  onClick={() => handleViewChange(tab.id)}
                  className={cn(
                    "relative flex h-full items-center gap-1.5 px-2.5 text-body-sm font-medium transition-colors duration-(--duration-instant) ease-glass focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    active
                      ? "text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-t-full after:bg-brand"
                      : "text-subtle-foreground hover:bg-accent hover:text-foreground"
                  )}
                >
                  <tab.icon className="size-4" />
                  {tab.label}
                </Button>
              )
            })}
          </nav>
          <span
            className="mx-0.5 h-4 w-px shrink-0 bg-input"
            aria-hidden="true"
          />
          <h2
            className="min-w-0 flex-1 truncate font-heading text-body font-semibold text-foreground"
            title="双击重命名"
            onDoubleClick={() => setRenameOpen(true)}
          >
            {session.title}
          </h2>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="重命名任务"
            title="重命名任务"
            onClick={() => setRenameOpen(true)}
            className="shrink-0 text-subtle-foreground"
          >
            <Pencil className="size-3.5" />
          </Button>
          {project ? (
            <span className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-border bg-muted px-2 py-0.5 text-label font-medium text-muted-foreground">
              <Folder className="size-3 shrink-0" />
              <span className="max-w-[8rem] truncate">{project.name}</span>
            </span>
          ) : null}
          <span className="shrink-0 whitespace-nowrap rounded-md border border-border bg-muted px-2 py-0.5 text-label font-medium text-muted-foreground">
            {rounds.length} 轮对话
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={manageMode ? "退出批量管理" : "批量管理对话"}
            aria-pressed={manageMode}
            onClick={() => (manageMode ? exitManage() : setManageMode(true))}
            className={cn(
              "text-muted-foreground",
              manageMode && "bg-accent-strong text-foreground"
            )}
          >
            <ListChecks className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={drawerOpen ? "关闭侧边栏" : "打开侧边栏"}
            aria-pressed={drawerOpen}
            onClick={toggleDrawer}
            className={cn(
              "text-muted-foreground",
              drawerOpen && "bg-accent-strong text-foreground"
            )}
          >
            {drawerOpen ? (
              <PanelRightClose className="size-4" />
            ) : (
              <PanelRight className="size-4" />
            )}
          </Button>
        </header>

        {/* 主区：会话消息流 / 轨迹 / 产出 */}
        {activeView === "chat" ? (
          <>
            {/* 消息流（外层 relative：供「回到底部」悬浮按钮与轮次导航定位） */}
            <div className="relative min-h-0 flex-1">
              <RoundNavigator
                total={rounds.length}
                activeIndex={rounds.findIndex((round) => round.key === activeRoundKey)}
                labels={roundLabels}
                onSelect={jumpToRound}
              />
              {/* pb-12：底部留出浮动胶囊 / 回到底部按钮的空间，滚到底时最后一条不被遮挡 */}
              <div
                ref={scrollRef}
                onScroll={handleScroll}
                onWheel={handleUserScroll}
                onTouchStart={handleUserScroll}
                onTouchEnd={handleUserScroll}
                onPointerDown={handleUserScroll}
                onPointerUp={handleUserScroll}
                className="h-full overflow-y-auto px-6 pt-6 pb-12"
              >
                <div
                  className={`mx-auto flex ${CONVERSATION_COLUMN_CLASS} flex-col gap-6`}
                  ref={contentRef}
                >
                  {messages.length === 0 ? (
                    <div className="flex flex-col items-center gap-2 py-20 text-center">
                      <span className="grid size-10 place-items-center rounded-xl border border-border bg-card text-subtle-foreground">
                        <MessagesSquare className="size-5" />
                      </span>
                      <p className="font-heading text-body font-semibold text-muted-foreground">
                        还没有消息
                      </p>
                      <p className="text-label text-subtle-foreground">
                        在下方输入，开始与方寸阁对话
                      </p>
                    </div>
                  ) : (
                    <>
                      {rounds.slice(0, summarySplitIndex).map(renderRound)}
                      {summaryMessage ? <CompactionCard message={summaryMessage} /> : null}
                      {rounds.slice(summarySplitIndex).map(renderRound)}
                    </>
                  )}
                </div>
              </div>
              {/* 回到底部：离开底部时悬浮显示，点击平滑回底后隐藏 */}
              {showScrollToBottom ? (
                <Button
                  variant="outline"
                  size="icon"
                  aria-label="回到底部"
                  title="回到底部"
                  onClick={scrollToBottom}
                  className="absolute right-6 bottom-4 rounded-full border-input bg-card text-muted-foreground shadow-lg"
                >
                  <ArrowDown className="size-4" />
                </Button>
              ) : null}
              {/* B-07 浮动胶囊：底居中汇总运行中 / parked 子代理（点开列表，可打开右侧会话） */}
              <SubagentCapsule
                sessionId={sessionId}
                subagents={sessionSubagents}
                onOpenSubagent={openSubagentTab}
              />
            </div>

            {/* 底部：批量删除操作条 / 输入区 */}
            {manageMode ? (
              <div className="flex h-12 shrink-0 items-center gap-1.5 border-t border-border px-4">
                <span className="flex-1 text-body-sm font-semibold text-foreground">
                  已选 {selectedRounds.size} / {rounds.length} 轮
                </span>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setSelectedRounds(new Set(rounds.map((item) => item.key)))}
                >
                  全选
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={selectedRounds.size === 0}
                  onClick={() => setSelectedRounds(new Set())}
                >
                  清除
                </Button>
                <Popover open={batchConfirmOpen} onOpenChange={setBatchConfirmOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="destructive"
                      size="xs"
                      disabled={selectedRounds.size === 0}
                    >
                      <Trash2 className="size-3" />
                      删除所选
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-56">
                    <div className="flex flex-col gap-2.5">
                      <p className="font-heading text-body-sm font-semibold text-foreground">
                        删除所选的 {selectedRounds.size} 轮对话？
                      </p>
                      <p className="text-label leading-relaxed text-subtle-foreground">
                        将移除这些轮次的全部消息，删除后不可恢复。
                      </p>
                      <div className="flex justify-end gap-1.5">
                        <Button variant="ghost" size="xs" onClick={() => setBatchConfirmOpen(false)}>
                          取消
                        </Button>
                        <Button
                          variant="destructive"
                          size="xs"
                          onClick={() => {
                            setBatchConfirmOpen(false)
                            confirmDeleteRounds()
                          }}
                        >
                          确认删除
                        </Button>
                      </div>
                    </div>
                  </PopoverContent>
                </Popover>
                <Button variant="secondary" size="xs" onClick={exitManage}>
                  完成
                </Button>
              </div>
            ) : (
              <footer className="shrink-0 px-6 pt-3 pb-4">
                <div className="flex flex-col items-center gap-2">
                  {/* B-04：排队条（composer 上方）——队列项可编辑 / 删除 / 立即发送 */}
                  {session.queue && session.queue.length > 0 ? (
                    <div className={CONVERSATION_COLUMN_CLASS}>
                      <QueueBar
                        items={session.queue}
                        busy={busy}
                        onDelete={handleQueueDelete}
                        onEdit={handleQueueEdit}
                        onSendNow={handleQueueSendNow}
                      />
                    </div>
                  ) : null}
                  <Composer
                    ref={composerRef}
                    onCreateProject={onCreateProject}
                    onSend={handleSend}
                    busy={busy}
                    onStop={stop}
                    contextInfo={contextInfo}
                    thresholdRatio={compactThresholdRatio(
                      effectiveContextWindow(model),
                      effectiveMaxOutput(model)
                    )}
                    onCompactContext={() => {
                      void compactContext("manual")
                    }}
                    autoCompact={autoCompact}
                    onAutoCompactChange={setAutoCompact}
                    projectId={session.projectId}
                  />
                </div>
              </footer>
            )}
          </>
        ) : (
          <ArtifactsView
            messages={messages}
            onPreviewFile={(artifact) => {
              // 工作区真实文件走 fs_preview_file（doc 解析核心分发）；代码围栏走本地预览
              if (artifact.workspacePath) {
                openWorkspaceFile(artifact.workspacePath)
              } else {
                openFilePreview(artifact)
              }
            }}
          />
        )}
      </main>

      {/* 右侧抽屉侧边栏：全屏占满；常规态左缘手柄可拖拽调宽（双击恢复默认）。
          有终端页签时关闭抽屉仍保持挂载（隐藏）→ PTY shell 与滚动历史保活；
          全屏 / 常规共用同一容器，切换只改 class，不重挂 SessionDrawer。 */}
      {drawerOpen || drawerHasTerminalTab ? (
        <div
          ref={drawerBoxRef}
          className={cn(
            "relative",
            drawerFull ? "flex min-w-0 flex-1" : "max-w-[60vw] flex-none",
            !drawerOpen && "hidden"
          )}
        >
          <SessionDrawer
            sessionId={sessionId}
            project={project}
            tabs={drawerTabs}
            activeTabId={activeDrawerTabId}
            browserNav={browserNav}
            full={drawerFull}
            visible={drawerOpen}
            focusSeq={terminalFocusSeq}
            workspaceRoots={workspaceRoots}
            workspaceEntries={drawerWorkspaceEntries}
            subagents={sessionSubagents}
            onOpenWorkspaceFile={openWorkspaceFile}
            onOpenLink={openLinkInBrowser}
            onOpenAttachment={openAttachmentPreview}
            resolveImage={resolveInlineImage}
            onOpenKbImage={openKbImageView}
            onNavigateFiles={navigateFilesTab}
            onOpenTool={openDrawerTool}
            onCloseTab={closeDrawerTab}
            onSelectTab={setActiveDrawerTabId}
            onToggleFull={toggleDrawerFull}
            onClose={closeDrawer}
            className="h-full w-full"
          />
          {drawerFull ? null : (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="调整侧边栏宽度（拖拽，双击恢复默认）"
              onPointerDown={beginDrawerResize}
              onDoubleClick={resetDrawerWidth}
              className="group/grip absolute inset-y-0 -left-1.5 z-10 flex w-3 cursor-col-resize items-center justify-center"
            >
              <span className="h-12 w-1 rounded-full bg-subtle-foreground opacity-0 transition-opacity duration-(--duration-enter) group-hover/grip:opacity-60" />
            </div>
          )}
        </div>
      ) : null}

      {/* B-05：回退弹窗（截断历史 + 可选恢复本轮及之后的文件改动） */}
      {rewindTarget && rewindPlan ? (
        <RewindDialog
          sessionId={sessionId}
          sessionTitle={session?.title ?? ""}
          keptMessages={rewindPlan.kept}
          removedMessages={rewindPlan.removed}
          removedRounds={rewindPlan.removedRounds}
          workspaceRoots={workspaceRoots}
          onClose={() => setRewindTargetKey(null)}
          onRewound={handleRewound}
        />
      ) : null}

      {/* B-18：编辑最后一轮提问（确认后截断本轮回答，工作区文件保留） */}
      {editPlan ? (
        <EditMessageDialog
          sessionId={sessionId}
          sessionTitle={session?.title ?? ""}
          plan={editPlan}
          queuedCount={session?.queue?.length ?? 0}
          resetsTitle={
            editPlan.isFirstUser &&
            (session?.titleSource ?? "first_input") !== "custom"
          }
          hasAttachments={(editPlan.target.contextRefs ?? []).some(
            (ref) => ref.kind === "attach"
          )}
          workspaceRoots={workspaceRoots}
          onClose={() => setEditPlan(null)}
          onEdited={handleEditApplied}
        />
      ) : null}

      {/* B-14：把消息保存为跨会话记忆（预填正文，可改类型与范围） */}
      {rememberTarget ? (
        <MemorySaveDialog
          message={rememberTarget}
          projectId={session?.projectId ?? null}
          projectName={
            projects.find((project) => project.id === session?.projectId)?.name ?? null
          }
          onClose={() => setRememberTarget(null)}
        />
      ) : null}

      {/* 知识库图片大图：证据卡缩略图 / 正文与分段预览里的 kbimg: 点击打开 */}
      <KbImageViewer view={kbImageView} onClose={() => setKbImageView(null)} />

      {/* B-12：重命名任务（手动标题标记 custom，后续自动标题不再覆盖） */}
      <SessionRenameDialog
        session={renameOpen ? session ?? null : null}
        onClose={() => setRenameOpen(false)}
      />
    </div>
  )
}
