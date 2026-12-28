import * as React from "react"
import { cn } from "cn"
import {
  Activity,
  Ban,
  Bot,
  Brain,
  Check,
  ChevronDown,
  Circle,
  CircleAlert,
  Clock,
  Command,
  CopyCheck,
  CornerDownRight,
  FileCode2,
  FilePlus2,
  ListTodo,
  Loader2,
  RotateCw,
  Scissors,
  Search,
  SearchCheck,
  ShieldCheck,
  Terminal,
  Wrench,
  Zap,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"

import {
  STEP_KIND_LABEL,
  type DiffHunk,
  type PlanTodo,
  type ProcessStep,
  type StepKind,
} from "@/lib/process-flow/types"
import { formatBytes, formatDuration, formatTokensCompact } from "@/lib/format"
import { CompactionDivider } from "./compaction-divider"
import { MdLinkText } from "./md-lite"

const KIND_ICON: Record<StepKind, LucideIcon> = {
  thinking: Brain,
  plan: ListTodo,
  tool_call: Wrench,
  skill: Zap,
  command: Command,
  file_read: FileCode2,
  file_write: FilePlus2,
  verify: SearchCheck,
  summary: Check,
  compact: Scissors,
  retry: RotateCw,
  background: Activity,
  steer: CornerDownRight,
  subagent: Bot,
}

/** 后台任务状态（B-06）：task_output / task_stop 步骤的 header 徽标 */
const TASK_STATUS_LABEL: Record<string, string> = {
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已停止",
}

const TASK_STATUS_CLASS: Record<string, string> = {
  running: "text-status-warning",
  completed: "text-status-success",
  failed: "text-status-danger",
  cancelled: "text-subtle-foreground",
}

/** 每秒刷新一次，用于运行中步骤 / 工作块的实时耗时 */
function useNow(active: boolean): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!active) return undefined
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

/** 真实写入的行级 diff（unified 风格 hunk；默认折叠，点开展开）。
 *  B-05 回退弹窗复用同一渲染（检查点 patch 与工具步骤 patch 结构一致）。 */
export function WritePatchView({ patch }: { patch: DiffHunk[] }) {
  const [open, setOpen] = React.useState(false)
  const added = patch.reduce(
    (count, hunk) => count + hunk.lines.filter((line) => line.startsWith("+")).length,
    0
  )
  const removed = patch.reduce(
    (count, hunk) => count + hunk.lines.filter((line) => line.startsWith("-")).length,
    0
  )
  return (
    <div className="overflow-hidden rounded-md border border-border bg-field">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-caption text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
        aria-expanded={open}
      >
        <ChevronDown
          className={cn(
            "size-3 shrink-0 transition-transform duration-(--duration-fast) ease-spring",
            open ? "rotate-180" : ""
          )}
        />
        <span className="flex-1 text-left">改动内容（{patch.length} 处）</span>
        <span className="shrink-0 font-medium text-status-success">+{added}</span>
        {removed > 0 ? (
          <span className="shrink-0 font-medium text-status-danger">-{removed}</span>
        ) : null}
      </button>
      {open ? (
        <div className="max-h-[220px] overflow-auto border-t border-border p-2">
          {patch.map((hunk, index) => (
            <div key={index} className={index > 0 ? "mt-2" : ""}>
              <div className="font-mono text-caption text-subtle-foreground">
                @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
              </div>
              {hunk.lines.map((line, lineIndex) => {
                const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx"
                return (
                  <div
                    key={lineIndex}
                    className={cn(
                      "font-mono text-caption leading-relaxed whitespace-pre-wrap",
                      kind === "add" && "bg-status-success/10 text-status-success",
                      kind === "del" && "bg-status-danger/10 text-status-danger",
                      kind === "ctx" && "text-muted-foreground"
                    )}
                  >
                    {line}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function StatusBadge({ step, now }: { step: ProcessStep; now: number }) {
  // confirm 模式的审批等待态：不显示运行中旋转，避免与「等待确认」叠加
  if (step.payload.confirm === "pending") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-caption font-medium text-status-warning">
        <CircleAlert className="size-3" />
        等待确认
      </span>
    )
  }
  if (step.status === "streaming" || step.status === "created") {
    const elapsed = step.status === "streaming" ? now - step.startedAt : 0
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-caption font-medium text-status-info">
        <Loader2 className="size-3 animate-spin" />
        运行中{elapsed > 0 ? ` · ${formatDuration(elapsed)}` : null}
      </span>
    )
  }
  if (step.status === "failed") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-caption font-medium text-status-danger">
        <CircleAlert className="size-3" />
        失败 · {formatDuration(step.durationMs)}
      </span>
    )
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-caption font-medium text-status-success">
      <Check className="size-3" />
      {formatDuration(step.durationMs)}
    </span>
  )
}

/** 步骤卡片的统一头部：类型徽标 + 标题 + 状态 + 耗时 */
function StepHeader({
  step,
  now,
  extra,
}: {
  step: ProcessStep
  now: number
  extra?: React.ReactNode
}) {
  const Icon = KIND_ICON[step.kind]
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-muted px-1.5 py-0.5 text-caption font-medium text-muted-foreground">
        <Icon className="size-3" />
        {STEP_KIND_LABEL[step.kind]}
      </span>
      <span
        className="min-w-0 flex-1 truncate text-body-sm font-medium text-foreground"
        title={step.title}
      >
        {step.title}
      </span>
      {step.payload.permissionRule ? (
        <span
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-status-info/40 bg-status-info/10 px-1.5 py-0.5 text-caption font-medium text-status-info"
          title={`命中项目权限规则：${step.payload.permissionRule}`}
        >
          <ShieldCheck className="size-3" />
          规则放行
        </span>
      ) : null}
      {/* 同批重复调用（B-09）：拦截 / 合并归因；首个相同调用 id 见 title */}
      {step.payload.blocked === "duplicate" ? (
        <span
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-status-danger/40 bg-status-danger/10 px-1.5 py-0.5 text-caption font-medium text-status-danger"
          title={`同一模型步内第 ${step.payload.duplicateCount ?? 2} 次相同调用，已拦截未执行（首个调用：${step.payload.duplicateOf ?? "未知"}）`}
        >
          <Ban className="size-3" />
          重复拦截
        </span>
      ) : null}
      {step.payload.deduplicated ? (
        <span
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-muted px-1.5 py-0.5 text-caption font-medium text-muted-foreground"
          title={`与首个相同调用合并、未重复执行（首个调用：${step.payload.duplicateOf ?? "未知"}）`}
        >
          <CopyCheck className="size-3" />
          重复合并
        </span>
      ) : null}
      {extra}
      <StatusBadge step={step} now={now} />
    </div>
  )
}

/** 任务清单条目行：状态图标 + 文案（completed / in_progress / pending） */
function PlanTodoRow({ todo }: { todo: PlanTodo }) {
  return (
    <div className="flex items-center gap-2 py-0.5 text-body-sm">
      {todo.status === "completed" ? (
        <span className="grid size-4 shrink-0 place-items-center rounded-full border border-status-success/50 bg-status-success/12 text-status-success">
          <Check className="size-2.5" />
        </span>
      ) : todo.status === "in_progress" ? (
        <span className="grid size-4 shrink-0 place-items-center text-status-info">
          <Loader2 className="size-3.5 animate-spin" />
        </span>
      ) : (
        <span className="grid size-4 shrink-0 place-items-center text-subtle-foreground">
          <Circle className="size-3" />
        </span>
      )}
      <span
        className={cn(
          "min-w-0 truncate",
          todo.status === "completed"
            ? "text-muted-foreground"
            : todo.status === "in_progress"
              ? "font-medium text-foreground"
              : "text-subtle-foreground"
        )}
        title={todo.text}
      >
        {todo.text}
      </span>
    </div>
  )
}

/** 内容区：按类型给出精简呈现，长内容限高内滚；文件路径可点时挂预览回调 */
function StepBody({
  step,
  onOpenFile,
}: {
  step: ProcessStep
  onOpenFile?: (path: string) => void
}) {
  const streaming = step.status === "streaming" || step.status === "created"

  switch (step.kind) {
    case "plan": {
      const todos = step.payload.todos ?? []
      const completed = todos.filter(
        (todo) => todo.status === "completed"
      ).length
      return (
        <div className="mt-2 flex flex-col gap-0.5">
          {todos.length > 0 ? (
            <>
              {todos.map((todo, i) => (
                <PlanTodoRow key={i} todo={todo} />
              ))}
              <div className="mt-1 text-caption text-subtle-foreground tabular-nums">
                {completed} / {todos.length} 项完成
              </div>
            </>
          ) : streaming ? (
            <span className="text-caption text-subtle-foreground">拟定任务清单中…</span>
          ) : null}
        </div>
      )
    }

    case "command": {
      const output = cleanStepText(step.text, streaming)
      return (
        <div className="mt-2 overflow-hidden rounded-md border border-border bg-field">
          {step.payload.command ? (
            <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-1.5 font-mono text-caption text-muted-foreground">
              <span className="text-status-success">$</span>
              <span className="min-w-0 flex-1 truncate">{step.payload.command}</span>
              {step.payload.background ? (
                <span className="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0.5 text-caption text-subtle-foreground">
                  后台
                </span>
              ) : null}
            </div>
          ) : null}
          {output ? (
            <pre className="max-h-[180px] overflow-auto p-2.5 font-mono text-caption leading-relaxed whitespace-pre-wrap text-foreground">
              {output}
            </pre>
          ) : null}
          {step.payload.exitCode !== undefined ? (
            <div
              className={cn(
                "border-t border-border px-2.5 py-1 text-caption",
                step.payload.exitCode === 0
                  ? "text-subtle-foreground"
                  : "text-status-danger"
              )}
            >
              退出码 {step.payload.exitCode}
            </div>
          ) : null}
        </div>
      )
    }

    case "background": {
      const output = cleanStepText(step.text, streaming)
      const taskStatus = step.payload.taskStatus
      return (
        <div className="mt-2 overflow-hidden rounded-md border border-border bg-field">
          <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-1.5 font-mono text-caption text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">
              {step.payload.taskId ?? step.payload.command ?? "后台任务"}
            </span>
            {taskStatus ? (
              <span
                className={cn(
                  "shrink-0 text-caption font-medium",
                  TASK_STATUS_CLASS[taskStatus] ?? "text-subtle-foreground"
                )}
              >
                {TASK_STATUS_LABEL[taskStatus] ?? taskStatus}
              </span>
            ) : null}
          </div>
          {output ? (
            <pre className="max-h-[180px] overflow-auto p-2.5 font-mono text-caption leading-relaxed whitespace-pre-wrap text-foreground">
              {output}
            </pre>
          ) : null}
          {typeof step.payload.outputBytes === "number" ||
          typeof step.payload.exitCode === "number" ? (
            <div className="flex items-center justify-between gap-2 border-t border-border px-2.5 py-1 text-caption text-subtle-foreground">
              <span className="min-w-0 truncate font-mono">
                {typeof step.payload.outputBytes === "number"
                  ? `${formatBytes(step.payload.outputBytes)} 输出`
                  : ""}
              </span>
              {typeof step.payload.exitCode === "number" ? (
                <span
                  className={cn(
                    "shrink-0",
                    step.payload.exitCode === 0 ? "text-subtle-foreground" : "text-status-danger"
                  )}
                >
                  退出码 {step.payload.exitCode}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      )
    }

    case "file_read":
    case "file_write":
      return (
        <div className="mt-2 flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            {onOpenFile && step.payload.path ? (
              <button
                type="button"
                title="在侧边栏预览该文件"
                onClick={() => onOpenFile(step.payload.path as string)}
                className="min-w-0 max-w-full cursor-pointer truncate rounded-md border border-border bg-muted px-2 py-1 font-mono text-caption text-muted-foreground transition-colors duration-(--duration-instant) ease-glass outline-none hover:border-input hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                {step.payload.path}
              </button>
            ) : (
              <span className="min-w-0 truncate rounded-md border border-border bg-muted px-2 py-1 font-mono text-caption text-muted-foreground">
                {step.payload.path ?? "—"}
              </span>
            )}
            {step.payload.lineDelta ? (
              <span className="shrink-0 text-caption font-medium text-status-success">
                {step.payload.lineDelta}
              </span>
            ) : null}
            {step.payload.simulated ? (
              <span
                className="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0.5 text-caption text-subtle-foreground"
                title="模型不可用时的确定性回退演示，未真实写入文件"
              >
                模拟
              </span>
            ) : null}
            {step.payload.confirm === "skipped" ? (
              <span className="shrink-0 text-caption font-medium text-status-warning">
                已跳过（未执行）
              </span>
            ) : null}
            {step.text ? (
              <span
                className="min-w-0 flex-1 truncate text-caption text-subtle-foreground"
                title={step.text}
              >
                {step.text}
              </span>
            ) : null}
          </div>
          {/* 真实写入的 diff（后端返回的行级 hunk，可展开查看改动内容） */}
          {step.payload.patch?.length ? (
            <WritePatchView patch={step.payload.patch} />
          ) : null}
        </div>
      )

    case "verify":
      return (
        <div className="mt-2">
          <div
            className={cn(
              "rounded-md border px-2.5 py-1.5 text-caption leading-relaxed",
              step.status === "failed"
                ? "border-status-danger/40 bg-status-danger/8 text-status-danger"
                : "border-border bg-muted text-muted-foreground"
            )}
          >
            {step.payload.error ??
              step.payload.result ??
              step.text ??
              "检查中…"}
          </div>
        </div>
      )

    case "subagent":
      // B-07：启动回执 / 续接投递 / 终态（含 parked 阶段报告）都不再进工作过程流——
      // 会话内的子代理摘要行承载状态，结果收在行下「子代理结果」折叠块，完整过程
      // 在右侧独立会话页签；这里同时避免把内部 agentId 暴露给用户。
      return null

    default:
      return null
  }
}

/** 流式光标：正文尾部闪烁的竖线 */
function StreamCursor({ size = "h-3.5" }: { size?: string }) {
  return (
    <span
      className={cn(
        "ml-0.5 inline-block w-0.5 animate-pulse rounded-sm bg-foreground align-middle",
        size
      )}
    />
  )
}

/**
 * 步骤正文清洗（A-27）：去掉首尾的纯空白行，保留正文内部空行与首行缩进
 * （命令输出 / 代码缩进不能被粗暴 trim 破坏）。流式中只去前导空行，
 * 尾部留给光标与后续增量，避免思考 / 说明正文把时间线撑出大段空白。
 */
function cleanStepText(text: string, streaming: boolean): string {
  if (!text.trim()) return ""
  const withoutLeading = text.replace(/^(?:[ \t]*\r?\n)+/, "")
  return streaming
    ? withoutLeading
    : withoutLeading.replace(/(?:\r?\n[ \t]*)+$/, "")
}

/**
 * 限高内滚 + 流式自动跟随的正文容器（思考 / 技能 / 工具调用共用）：
 * 长内容不再撑爆时间线；运行中默认贴底跟随，用户手动上滚后暂停，
 * 滚回接近底部时恢复。内容不足一屏时不强制滚动。
 */
function ScrollFollowBox({
  streaming,
  className,
  children,
}: {
  streaming: boolean
  className?: string
  children: React.ReactNode
}) {
  const boxRef = React.useRef<HTMLDivElement>(null)
  const stickRef = React.useRef(true)
  React.useEffect(() => {
    const el = boxRef.current
    if (
      el &&
      streaming &&
      stickRef.current &&
      el.scrollHeight > el.clientHeight + 4
    ) {
      el.scrollTop = el.scrollHeight
    }
  }, [children, streaming])
  return (
    <div
      ref={boxRef}
      onScroll={(event) => {
        const el = event.currentTarget
        stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
      }}
      className={cn(
        "mt-1 max-h-[220px] overflow-y-auto pr-1 leading-relaxed whitespace-pre-wrap text-muted-foreground",
        className
      )}
    >
      {children}
    </div>
  )
}

/**
 * 运行中步骤的环形进度：绕圆点外缘旋转的 SVG 弧环（2px 描边、约 110° 弧、
 * 圆头线帽），比单侧边框弧线醒目。currentColor 走 status-info；旋转依赖
 * animate-spin（globals.css 在 reduced-motion 下对加载环做了豁免）。
 */
function SpinHalo() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="absolute -inset-[4px] animate-spin text-status-info"
    >
      {/* 周长 ≈ 66：dash 20 ≈ 110° 弧 */}
      <circle
        cx="12"
        cy="12"
        r="10.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray="20 46"
      />
    </svg>
  )
}

/** 行式步骤种类：统一「默认收起一行、展开限高内滚」的折叠交互，其余仍为卡片 */
const INLINE_KINDS: readonly StepKind[] = ["thinking", "skill", "tool_call", "retry"]

/** 单个步骤卡：思考 / 技能调用 / 工具调用走行式折叠（对标 ZCode 轻量条目），其余为卡片 */
const StepCard = React.memo(function StepCard({
  step,
  last,
  onOpenFile,
}: {
  step: ProcessStep
  last: boolean
  onOpenFile?: (path: string) => void
}) {
  // 说明（answer.retract 折回的模型中间叙述）:连续读物,不折叠、直接以正文展示
  if (step.kind === "thinking" && step.title === "说明") {
    return <NarrationText step={step} onOpenFile={onOpenFile} />
  }
  // 运行中追加（B-04 guide）：按注入时刻嵌在工作过程里，直接展示原文
  if (step.kind === "steer") {
    return <SteerNote step={step} last={last} />
  }
  if (INLINE_KINDS.includes(step.kind)) {
    return <InlineStepCard step={step} last={last} onOpenFile={onOpenFile} />
  }
  return <StepCardInner step={step} last={last} onOpenFile={onOpenFile} />
})

/** 卡片式步骤：左侧时间线圆点 + 类型徽标 / 标题 / 状态头部 + 分类型内容区 */
function StepCardInner({
  step,
  last,
  onOpenFile,
}: {
  step: ProcessStep
  last: boolean
  onOpenFile?: (path: string) => void
}) {
  const running = step.status === "streaming" || step.status === "created"
  const now = useNow(running)
  const Icon = KIND_ICON[step.kind]
  return (
    <div className="flex animate-in gap-2.5 duration-(--duration-fast) ease-glass fade-in slide-in-from-bottom-1">
      <div className="flex w-4 shrink-0 flex-col items-center pt-1">
        <span
          className={cn(
            "relative grid size-4 shrink-0 place-items-center rounded-full border",
            step.status === "failed"
              ? "border-status-danger/50 bg-status-danger/12 text-status-danger"
              : step.status === "done"
                ? "border-status-success/50 bg-status-success/12 text-status-success"
                : "border-input bg-muted text-subtle-foreground"
          )}
        >
          <Icon className="size-2.5" />
          {running ? <SpinHalo /> : null}
        </span>
        {!last ? (
          <span className="mt-1 w-px flex-1 bg-border" aria-hidden="true" />
        ) : null}
      </div>
      <div
        className={cn(
          "min-w-0 flex-1 rounded-lg px-3 py-2 lite",
          running && "ring-1 ring-status-info/30"
        )}
      >
        <StepHeader step={step} now={now} />
        <StepBody step={step} onOpenFile={onOpenFile} />
      </div>
    </div>
  )
}

/**
 * 说明条目（工具循环里模型步折回的中间叙述）：与思考不同，这是给用户读的
 * 连续文本——不以折叠展示，也不挂圆点，保证「我接下来要做什么」这类叙述的
 * 阅读连贯。左侧细线 + 「说明」小标把它与回复正文区分开（B-07 反馈收口：
 * 没有标题时与正文肉眼难辨，用户误以为处理叙述混进了正文输出）。
 */
function NarrationText({
  step,
  onOpenFile,
}: {
  step: ProcessStep
  onOpenFile?: (path: string) => void
}) {
  const running = step.status === "streaming" || step.status === "created"
  const text = cleanStepText(step.text, running)
  if (!text) {
    return running ? (
      <span className="px-1 text-caption text-subtle-foreground">说明撰写中…</span>
    ) : null
  }
  return (
    <div className="flex animate-in min-w-0 flex-col gap-0.5 border-l-2 border-input/50 py-0.5 pl-2.5 text-body-sm leading-relaxed text-muted-foreground duration-(--duration-fast) ease-glass fade-in slide-in-from-bottom-1">
      <span className="text-caption font-medium text-subtle-foreground">说明</span>
      <span className="whitespace-pre-wrap">
        {/* 叙述里的 Markdown 链接 / 文件引用可点击预览，其余排版保持纯文本 */}
        <MdLinkText text={text} onOpenFile={onOpenFile} />
        {running ? <StreamCursor /> : null}
      </span>
    </div>
  )
}

/**
 * 用户追加条目（B-04 guide）：用户在工作过程中途补充的要求，按注入时刻
 * 出现在时间线对应位置；语气上区别于模型叙述，用品牌色 + 虚线块直接展示原文。
 */
function SteerNote({ step, last }: { step: ProcessStep; last: boolean }) {
  const text = step.text.trim()
  if (!text) {
    return null
  }
  return (
    <div className="flex animate-in gap-2.5 duration-(--duration-fast) ease-glass fade-in slide-in-from-bottom-1">
      <div className="flex w-4 shrink-0 flex-col items-center pt-1">
        <span className="grid size-4 shrink-0 place-items-center rounded-full border border-brand/45 bg-brand/12 text-brand">
          <CornerDownRight className="size-2.5" />
        </span>
        {!last ? (
          <span className="mt-1 w-px flex-1 bg-border" aria-hidden="true" />
        ) : null}
      </div>
      <div className="min-w-0 flex-1 rounded-lg border border-dashed border-brand/38 bg-muted px-3 py-2">
        <div className="flex items-center gap-1.5 text-caption font-medium text-brand">
          <CornerDownRight className="size-3" />
          用户追加要求
        </div>
        <div className="mt-1 text-body-sm leading-relaxed whitespace-pre-wrap break-words text-foreground">
          {text}
        </div>
      </div>
    </div>
  )
}

/** 行式标签：运行中 / 完成 / 失败三态文案（思考走专属措辞，其余用步骤标题） */
function inlineLabel(step: ProcessStep, running: boolean): string {
  if (step.kind === "thinking") {
    if (running) return "思考中"
    if (step.status === "failed") return "思考失败"
    return "思考过程"
  }
  if (step.status === "failed") {
    return step.kind === "skill" ? "技能装载失败" : `${step.title}失败`
  }
  if (step.kind === "retry" && step.payload.reason) {
    // 自动重试：标题含第 N/M 次，行内再附失败原因（等待 / HTTP 状态展开可见）
    return `${step.title} · ${step.payload.reason}`
  }
  return step.title
}

/** 行式展开正文：思考 / 技能 / 工具调用均为限高内滚正文 + 可点的参数 chip */
function InlineStepBody({
  step,
  streaming,
  onOpenFile,
}: {
  step: ProcessStep
  streaming: boolean
  onOpenFile?: (path: string) => void
}) {
  if (step.kind === "thinking") {
    const text = cleanStepText(step.text, streaming)
    if (!text) {
      return streaming ? (
        <span className="mt-1 text-caption text-subtle-foreground">思考中…</span>
      ) : null
    }
    return (
      <ScrollFollowBox streaming={streaming} className="text-body-sm">
        <MdLinkText text={text} onOpenFile={onOpenFile} />
        {streaming ? <StreamCursor /> : null}
      </ScrollFollowBox>
    )
  }
  if (step.kind === "retry") {
    // B-01：自动重试条目——原因 / 退避等待 / 已丢弃的部分输出 / 上游错误摘要
    const delay =
      step.payload.delayMs === undefined
        ? null
        : formatRetryDelay(step.payload.delayMs)
    return (
      <div className="mt-1 flex flex-col gap-1 text-caption text-muted-foreground">
        <span className="break-all">
          {step.payload.reason ?? "请求失败"}
          {delay ? ` · 等待 ${delay}` : ""}
          {step.payload.status ? ` · HTTP ${step.payload.status}` : ""}
          {step.payload.discardedChars
            ? ` · 已丢弃 ${step.payload.discardedChars} 字部分输出`
            : ""}
        </span>
        {step.payload.error ? (
          <span className="line-clamp-3 break-all text-subtle-foreground">
            {step.payload.error}
          </span>
        ) : null}
      </div>
    )
  }
  // 技能：正文前挂 skillId chip；工具调用：结果前挂参数 chip
  const chip = step.kind === "skill" ? step.payload.skillId : step.payload.args
  const text = cleanStepText(step.text, streaming)
  return (
    <div className="mt-1 flex flex-col gap-1.5">
      {chip ? (
        <span
          title={chip}
          className="min-w-0 max-w-full truncate self-start rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-caption text-muted-foreground"
        >
          {chip}
        </span>
      ) : null}
      {text ? (
        <ScrollFollowBox streaming={streaming} className="text-caption">
          {text}
          {streaming ? <StreamCursor size="h-3" /> : null}
        </ScrollFollowBox>
      ) : streaming ? (
        <span className="text-caption text-subtle-foreground">
          {step.kind === "skill" ? "技能正文读取中…" : "执行中…"}
        </span>
      ) : null}
    </div>
  )
}

/**
 * 行式步骤卡（思考 / 技能调用 / 工具调用共用，对标 ZCode 轻量条目）：
 * 工作中与完成后都默认收起为「标题 + 用时 + 箭头」一行，点击展开限高内滚
 * 正文——技能 SKILL.md 原文、工具长输出都不再把条目无限撑高。
 */
function InlineStepCard({
  step,
  last,
  onOpenFile,
}: {
  step: ProcessStep
  last: boolean
  onOpenFile?: (path: string) => void
}) {
  const running = step.status === "streaming" || step.status === "created"
  const [open, setOpen] = React.useState(false)
  const Icon = KIND_ICON[step.kind]
  return (
    <div className="flex animate-in gap-2.5 duration-(--duration-fast) ease-glass fade-in slide-in-from-bottom-1">
      <div className="flex w-4 shrink-0 flex-col items-center pt-1">
        <span
          className={cn(
            "relative grid size-4 shrink-0 place-items-center rounded-full border",
            step.status === "failed"
              ? "border-status-danger/50 bg-status-danger/12 text-status-danger"
              : step.status === "done"
                ? "border-input bg-muted text-subtle-foreground"
                : "border-status-info/50 bg-status-info/12 text-status-info"
          )}
        >
          <Icon className="size-2.5" />
          {running ? <SpinHalo /> : null}
        </span>
        {!last || open ? (
          <span className="mt-1 w-px flex-1 bg-border" aria-hidden="true" />
        ) : null}
      </div>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={() => setOpen((current) => !current)}
          aria-expanded={open}
          aria-label={`${open ? "收起" : "展开"}${STEP_KIND_LABEL[step.kind]}`}
          className="flex w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-1 py-0.5 text-left transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-caption font-medium",
              running ? "text-status-info" : step.status === "failed" ? "text-status-danger" : "text-muted-foreground"
            )}
            title={step.title}
          >
            {inlineLabel(step, running)}
          </span>
          {!running && step.kind !== "retry" ? (
            <span className="shrink-0 text-caption text-subtle-foreground tabular-nums">
              {formatDuration(step.durationMs)}
            </span>
          ) : null}
          <ChevronDown
            className={cn(
              "size-3 shrink-0 text-subtle-foreground transition-transform duration-(--duration-shift) ease-spring",
              !open && "-rotate-90"
            )}
          />
        </button>
        {open ? (
          <InlineStepBody step={step} streaming={running} onOpenFile={onOpenFile} />
        ) : null}
      </div>
    </div>
  )
}

/* ============ 工具分组行（对标 ZCode 的「已查阅 N 项 / 已执行 N 命令 / 已修改 N 个文件」） ============ */

/** 时间线条目：单步骤，或连续同类工具 / 自动重试步骤聚合的分组 */
type TimelineEntry =
  | { type: "step"; step: ProcessStep }
  /** 轮内压缩（A-04）：按步骤真实顺序渲染为分割线，不参与工具分组聚合 */
  | { type: "compact"; step: ProcessStep }
  | {
      type: "group"
      kind: "read" | "command" | "write" | "retry"
      steps: ProcessStep[]
    }

const GROUP_META: Record<
  "read" | "command" | "write" | "retry",
  { icon: LucideIcon; label: (count: number) => string }
> = {
  read: { icon: Search, label: (count) => `已查阅 ${count} 项` },
  command: { icon: Terminal, label: (count) => `已执行 ${count} 命令` },
  write: { icon: FilePlus2, label: (count) => `已修改 ${count} 个文件` },
  // B-01：连续自动重试收敛为一行，展开看每次的「第 N/M 次重试」明细
  retry: { icon: RotateCw, label: (count) => `已自动重试 ${count} 次` },
}

/** 连续同类步骤聚合：tool_call/file_read → 查阅组；command → 命令组；file_write → 写入组；retry → 重试组。
 *  compact 步骤独立成条（压缩线切段），前后同类工具组不会被它合并。
 *  导出供单测：压缩线的插入位置是「何时压缩、线在何处」的核心行为。 */
export function buildEntries(steps: ProcessStep[]): TimelineEntry[] {
  const entries: TimelineEntry[] = []
  for (const step of steps) {
    // B-07：子代理的启动 / 续接 / 终态步骤不进工作过程流——会话内摘要行
    // 承载状态，结果在行下折叠块，完整过程在右侧独立页签。
    if (step.kind === "subagent") {
      continue
    }
    if (step.kind === "compact") {
      entries.push({ type: "compact", step })
      continue
    }
    const last = entries[entries.length - 1]
    if (step.kind === "tool_call" || step.kind === "file_read") {
      if (last && last.type === "group" && last.kind === "read") {
        last.steps.push(step)
      } else {
        entries.push({ type: "group", kind: "read", steps: [step] })
      }
    } else if (step.kind === "command") {
      if (last && last.type === "group" && last.kind === "command") {
        last.steps.push(step)
      } else {
        entries.push({ type: "group", kind: "command", steps: [step] })
      }
    } else if (step.kind === "file_write") {
      if (last && last.type === "group" && last.kind === "write") {
        last.steps.push(step)
      } else {
        entries.push({ type: "group", kind: "write", steps: [step] })
      }
    } else if (step.kind === "retry") {
      if (last && last.type === "group" && last.kind === "retry") {
        last.steps.push(step)
      } else {
        entries.push({ type: "group", kind: "retry", steps: [step] })
      }
    } else {
      entries.push({ type: "step", step })
    }
  }
  return entries
}

/**
 * 聚合写入组的增删行数：优先真实 patch 的 hunk 行，
 * 无 patch 时（如模拟回退）解析 lineDelta 字符串（`+N` / `+N / -M`）。
 */
function writeGroupStats(
  steps: ProcessStep[]
): { added: number; removed: number } | null {
  let added = 0
  let removed = 0
  let seen = false
  for (const step of steps) {
    const patch = step.payload.patch
    if (patch?.length) {
      for (const hunk of patch) {
        for (const line of hunk.lines) {
          if (line.startsWith("+")) {
            added++
            seen = true
          } else if (line.startsWith("-")) {
            removed++
            seen = true
          }
        }
      }
    } else if (typeof step.payload.lineDelta === "string") {
      const nums = step.payload.lineDelta.match(/\d+/g)?.map(Number) ?? []
      if (nums.length > 0) {
        added += nums[0]
        removed += nums[1] ?? 0
        seen = true
      }
    }
  }
  return seen ? { added, removed } : null
}

/** 重试等待毫秒 → 行内短文案（1 秒以下显示 ms） */
function formatRetryDelay(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`
}

/**
 * 轮内压缩分割线（A-04：microcompact / reactive）：按步骤真实顺序嵌入过程流，
 * 位置即压缩发生处——压缩发生在两次工具批次之间，线就画在那两次之间；
 * 不再提前到消息块头部（对齐 ZCode timeline「上下文已自动压缩」的位置语义）。
 */
function CompactStepDivider({ step }: { step: ProcessStep }) {
  const payload = step.payload
  const title =
    payload.trigger === "microcompact"
      ? "上下文已自动压缩（清理旧工具结果）"
      : payload.trigger === "reactive"
        ? "上下文已自动压缩（超窗恢复）"
        : "上下文已自动压缩"
  const parts: string[] = []
  if (payload.tokensBefore !== undefined && payload.tokensAfter !== undefined) {
    parts.push(
      `${formatTokensCompact(payload.tokensBefore)} → ${formatTokensCompact(payload.tokensAfter)} tok`
    )
  }
  if (payload.cleared) {
    parts.push(`清理 ${payload.cleared} 条工具结果`)
  }
  return <CompactionDivider title={title} detail={parts.join(" · ") || undefined} />
}

/** 分组行：默认收起为一行；有步骤在运行时强制展开 */
function GroupRow({
  entry,
  last,
  onOpenFile,
}: {
  entry: Extract<TimelineEntry, { type: "group" }>
  last: boolean
  onOpenFile?: (path: string) => void
}) {
  const running = entry.steps.some(
    (step) => step.status === "created" || step.status === "streaming"
  )
  const [userOpen, setUserOpen] = React.useState<boolean | null>(null)
  const open = running || (userOpen ?? false)
  const meta = GROUP_META[entry.kind]
  const Icon = meta.icon
  // B-02：组内含并行步骤时按墙钟区间计耗时（最大结束 - 最小开始）。
  // 并行步骤的 durationMs 互不重叠，求和会虚高；分波执行（>10 项）也能正确累加
  const parallel = entry.steps.some((step) => step.payload.parallel)
  const duration = parallel
    ? Math.max(
        0,
        Math.max(...entry.steps.map((step) => step.startedAt + step.durationMs)) -
          Math.min(...entry.steps.map((step) => step.startedAt))
      )
    : entry.steps.reduce((sum, step) => sum + step.durationMs, 0)
  const failed = entry.steps.some((step) => step.status === "failed")
  const stats = entry.kind === "write" ? writeGroupStats(entry.steps) : null
  // B-01：重试组行内汇总原因与总等待；逐次明细收进展开区
  const retryReasons =
    entry.kind === "retry"
      ? Array.from(
          new Set(
            entry.steps
              .map((step) => step.payload.reason)
              .filter((reason): reason is string => Boolean(reason))
          )
        )
      : []
  const retryWaitMs =
    entry.kind === "retry"
      ? entry.steps.reduce((sum, step) => sum + (step.payload.delayMs ?? 0), 0)
      : 0

  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2.5">
        <div className="flex w-4 shrink-0 flex-col items-center pt-1">
          <span
            className={cn(
              "relative grid size-4 shrink-0 place-items-center rounded-full border",
              failed
                ? "border-status-danger/50 bg-status-danger/12 text-status-danger"
                : "border-input bg-muted text-subtle-foreground"
            )}
          >
            <Icon className="size-2.5" />
            {running ? <SpinHalo /> : null}
          </span>
          {!last || open ? (
            <span className="mt-1 w-px flex-1 bg-border" aria-hidden="true" />
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => setUserOpen(!open)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-left transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="text-body-sm font-medium text-muted-foreground">
            {meta.label(entry.steps.length)}
          </span>
          {/* B-02：同批只读工具组内并发——组头标记，展开可见各步骤同时运行 */}
          {parallel ? (
            <span
              className="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0.5 text-caption font-medium text-subtle-foreground"
              title="同批工具并发执行：组内步骤同时运行，耗时按墙钟区间计"
            >
              并行
            </span>
          ) : null}
          {/* 重试组：失败原因（去重）随行展示，逐次明细展开可见 */}
          {retryReasons.length > 0 ? (
            <span
              className="min-w-0 truncate text-caption text-subtle-foreground"
              title={retryReasons.join(" / ")}
            >
              {retryReasons.join(" / ")}
            </span>
          ) : null}
          {/* 写入组：聚合增删行数随行展示（+绿 / -红） */}
          {stats ? (
            <span className="shrink-0 text-caption font-medium tabular-nums">
              <span className="text-status-success">+{stats.added}</span>
              {stats.removed > 0 ? (
                <span className="ml-1 text-status-danger">
                  -{stats.removed}
                </span>
              ) : null}
            </span>
          ) : null}
          {running ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-caption font-medium text-status-info">
              <Loader2 className="size-3 animate-spin" />
              运行中
            </span>
          ) : entry.kind === "retry" ? (
            retryWaitMs > 0 ? (
              <span className="shrink-0 text-caption text-subtle-foreground tabular-nums">
                共等待 {formatRetryDelay(retryWaitMs)}
              </span>
            ) : null
          ) : (
            <span className="shrink-0 text-caption text-subtle-foreground tabular-nums">
              {formatDuration(duration)}
            </span>
          )}
          <ChevronDown
            className={cn(
              "ml-auto size-3.5 shrink-0 text-subtle-foreground transition-transform duration-(--duration-shift) ease-spring",
              !open && "-rotate-90"
            )}
          />
        </button>
      </div>
      {open ? (
        <div className="ml-1.5 flex flex-col gap-2 border-l border-border pl-3.5">
          {entry.steps.map((step, i) => (
            <StepCard
              key={step.stepId}
              step={step}
              last={i === entry.steps.length - 1}
              onOpenFile={onOpenFile}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

/* ============ 工作过程块（对标 ZCode：可整体收起/展开） ============ */

/** 块标题行：「工作中 X / 工作完成 X」+ 展开箭头；运行中显示旋转加载图标 */
function BlockHeader({
  running,
  elapsedMs,
  expanded,
  onToggle,
  label = "工作",
}: {
  running: boolean
  elapsedMs: number
  expanded: boolean
  onToggle: () => void
  /** 标题前缀（默认「工作」=父轮；子代理传「子代理工作」以示层级） */
  label?: string
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-label={expanded ? `收起${label}过程` : `展开${label}过程`}
      className="flex w-fit cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-body-sm transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
    >
      {running ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-status-info" />
      ) : (
        <Clock className="size-3.5 shrink-0 text-subtle-foreground" />
      )}
      {/* 双态文案：进行中「工作中 X」，完成「工作完成 X」；不再另挂「进行中」角标 */}
      <span
        className={cn("font-medium", running ? "text-foreground" : "text-muted-foreground")}
      >
        {running ? `${label}中` : `${label}完成`} {formatDuration(elapsedMs)}
      </span>
      <ChevronDown
        className={cn(
          "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-(--duration-shift) ease-spring",
          !expanded && "-rotate-90"
        )}
      />
    </button>
  )
}

/**
 * 工作过程块：把一段工作流的全部步骤按真实顺序渲染，内联在本轮助手消息中。
 * - 收起态只有「工作中 X / 工作完成 X」一行（对标 ZCode 的收起样式），点击展开回看；
 * - 展开态：说明（模型中间叙述）直接以正文平铺；思考 / 技能 / 工具调用内联为
 *   行式条目（默认收起、展开限高内滚）；连续查阅 / 命令 / 写入聚合成组行
 *   （写入组头显示文件数与增删行数）；任务清单 / 检查保留卡片；
 * - live 时运行中的分组强制展开、标题走秒计时。
 */
export function ProcessTimeline({
  steps,
  expanded,
  onExpand,
  onCollapse,
  live,
  startedAt,
  endedAt,
  onOpenFile,
  label,
}: {
  steps: ProcessStep[]
  expanded: boolean
  onExpand: () => void
  onCollapse: () => void
  /** 连接活工作流：标题实时走秒、运行中的分组强制展开 */
  live?: boolean
  startedAt: number
  endedAt: number | null
  /** 过程文件点击预览（读 / 写步骤的路径 chip 变为按钮） */
  onOpenFile?: (path: string) => void
  /** 标题前缀（子代理过程传「子代理工作」与父轮区分） */
  label?: string
}) {
  // 本轮仍在流式（活工作流且未落终态）即持续走秒：思考间隙、正文输出阶段
  // 计时都不冻结，替代原先「有步骤在流式才计时」造成的数值跳变
  const running = !!live && endedAt === null
  // 运行中走秒计时（useNow 每秒刷新；渲染期不允许直接读 Date.now()）
  const now = useNow(running)
  // 起点兜底：升级前的历史数据可能没有 startedAt（0）——回退到最早步骤的起点；
  // 仍无法确定时按 0 计，避免把「1970 年至今」算成本轮时长
  const origin =
    startedAt > 0
      ? startedAt
      : steps.reduce((min, step) => {
          if (step.startedAt <= 0) {
            return min
          }
          return min === 0 || step.startedAt < min ? step.startedAt : min
        }, 0)
  // B-07：子代理步骤不在过程流呈现（摘要行 / 独立会话页签承载）；过滤后再判空，
  // 避免一轮只有委派步骤时出现「工作完成」但展开为空的块
  const visibleSteps = steps.filter((step) => step.kind !== "subagent")
  if (visibleSteps.length === 0) {
    // 尚无任何后端步骤（大附件 / 长思考时首帧等待可达数分钟）：先给出运行中
    // 状态与计时，避免「发送后界面毫无反馈」的假死观感（步骤到达后自动切换）
    if (!running) {
      return null
    }
    return (
      <BlockHeader
        running
        elapsedMs={origin > 0 ? Math.max(0, now - origin) : 0}
        expanded={false}
        onToggle={onExpand}
        label={label}
      />
    )
  }
  const elapsedMs =
    origin <= 0
      ? 0
      : running
        ? Math.max(0, now - origin)
        : Math.max(0, (endedAt ?? origin) - origin)

  if (!expanded) {
    return (
      <BlockHeader
        running={running}
        elapsedMs={elapsedMs}
        expanded={false}
        onToggle={onExpand}
        label={label}
      />
    )
  }

  const entries = buildEntries(visibleSteps)
  return (
    <div className="flex flex-col gap-2">
      <BlockHeader
        running={running}
        elapsedMs={elapsedMs}
        expanded
        onToggle={onCollapse}
        label={label}
      />
      <div className="flex flex-col gap-2.5">
        {entries.map((entry, i) =>
          entry.type === "compact" ? (
            <CompactStepDivider key={entry.step.stepId} step={entry.step} />
          ) : entry.type === "group" ? (
            <GroupRow
              key={`group-${entry.kind}-${i}`}
              entry={entry}
              last={i === entries.length - 1}
              onOpenFile={onOpenFile}
            />
          ) : (
            <StepCard
              key={entry.step.stepId}
              step={entry.step}
              last={i === entries.length - 1}
              onOpenFile={onOpenFile}
            />
          )
        )}
      </div>
    </div>
  )
}
