import * as React from "react"
import { cn } from "cn"
import {
  Brain,
  Check,
  ChevronDown,
  Circle,
  CircleAlert,
  Clock,
  Command,
  FileCode2,
  FilePlus2,
  ListTodo,
  Loader2,
  Search,
  SearchCheck,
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
import { formatDuration } from "@/lib/format"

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

/** 真实写入的行级 diff（unified 风格 hunk；默认折叠，点开展开） */
function WritePatchView({ patch }: { patch: DiffHunk[] }) {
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
    <div className="overflow-hidden rounded-md border border-border bg-surface-sunken">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-caption text-text-3 outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-surface-hover hover:text-text-2 focus-visible:ring-2 focus-visible:ring-ring"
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
              <div className="font-mono text-caption text-text-3">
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
                      kind === "ctx" && "text-text-2"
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
      <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-surface-tint px-1.5 py-0.5 text-caption font-medium text-text-2">
        <Icon className="size-3" />
        {STEP_KIND_LABEL[step.kind]}
      </span>
      <span
        className="min-w-0 flex-1 truncate text-body-sm font-medium text-text-1"
        title={step.title}
      >
        {step.title}
      </span>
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
        <span className="grid size-4 shrink-0 place-items-center text-text-3">
          <Circle className="size-3" />
        </span>
      )}
      <span
        className={cn(
          "min-w-0 truncate",
          todo.status === "completed"
            ? "text-text-2"
            : todo.status === "in_progress"
              ? "font-medium text-text-1"
              : "text-text-3"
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
    case "thinking":
      return (
        <div className="mt-2 text-body-sm leading-relaxed whitespace-pre-wrap text-text-2">
          {step.text || (streaming ? "思考中…" : "")}
          {streaming ? (
            <span className="ml-0.5 inline-block h-3.5 w-0.5 animate-pulse rounded-sm bg-text-1 align-middle" />
          ) : null}
        </div>
      )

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
              <div className="mt-1 text-caption text-text-3 tabular-nums">
                {completed} / {todos.length} 项完成
              </div>
            </>
          ) : streaming ? (
            <span className="text-caption text-text-3">拟定任务清单中…</span>
          ) : null}
        </div>
      )
    }

    case "skill":
      return (
        <div className="mt-2 flex flex-col gap-1">
          {step.payload.skillId ? (
            <span className="w-fit rounded-md border border-border bg-surface-tint px-2 py-0.5 font-mono text-caption text-text-2">
              {step.payload.skillId}
            </span>
          ) : null}
          {step.text ? (
            <div className="text-caption leading-relaxed whitespace-pre-wrap text-text-3">
              {step.text}
            </div>
          ) : null}
        </div>
      )

    case "command":
      return (
        <div className="mt-2 overflow-hidden rounded-md border border-border bg-surface-sunken">
          {step.payload.command ? (
            <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-1.5 font-mono text-caption text-text-2">
              <span className="text-status-success">$</span>
              <span className="truncate">{step.payload.command}</span>
            </div>
          ) : null}
          {step.text ? (
            <pre className="max-h-[180px] overflow-auto p-2.5 font-mono text-caption leading-relaxed whitespace-pre-wrap text-text-1">
              {step.text}
            </pre>
          ) : null}
          {step.payload.exitCode !== undefined ? (
            <div
              className={cn(
                "border-t border-border px-2.5 py-1 text-caption",
                step.payload.exitCode === 0
                  ? "text-text-3"
                  : "text-status-danger"
              )}
            >
              退出码 {step.payload.exitCode}
            </div>
          ) : null}
        </div>
      )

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
                className="min-w-0 max-w-full cursor-pointer truncate rounded-md border border-border bg-surface-tint px-2 py-1 font-mono text-caption text-text-2 transition-colors duration-(--duration-instant) ease-glass outline-none hover:border-border-strong hover:text-text-1 focus-visible:ring-2 focus-visible:ring-ring"
              >
                {step.payload.path}
              </button>
            ) : (
              <span className="min-w-0 truncate rounded-md border border-border bg-surface-tint px-2 py-1 font-mono text-caption text-text-2">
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
                className="shrink-0 rounded-md border border-border bg-surface-tint px-1.5 py-0.5 text-caption text-text-3"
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
                className="min-w-0 flex-1 truncate text-caption text-text-3"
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

    case "tool_call":
      return (
        <div className="mt-2 space-y-1">
          {step.payload.args ? (
            <div className="truncate rounded-md border border-border bg-surface-tint px-2 py-1 font-mono text-caption text-text-2">
              {step.payload.args}
            </div>
          ) : null}
          {step.text ? (
            <div className="text-caption leading-relaxed whitespace-pre-wrap text-text-3">
              {step.text}
            </div>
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
                : "border-border bg-surface-tint text-text-2"
            )}
          >
            {step.payload.error ??
              step.payload.result ??
              step.text ??
              "检查中…"}
          </div>
        </div>
      )

    default:
      return null
  }
}

/**
 * 思考正文：限高内滚（长思考不再撑爆时间线）；流式时自动跟随底部，
 * 用户手动上滚后暂停跟随，滚回接近底部时恢复。
 */
function ThinkingBody({ text, streaming }: { text: string; streaming: boolean }) {
  const boxRef = React.useRef<HTMLDivElement>(null)
  const stickRef = React.useRef(true)
  React.useEffect(() => {
    const el = boxRef.current
    if (el && streaming && stickRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [text, streaming])
  return (
    <div
      ref={boxRef}
      onScroll={(event) => {
        const el = event.currentTarget
        stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
      }}
      className="mt-1 max-h-[220px] overflow-y-auto pr-1 text-body-sm leading-relaxed whitespace-pre-wrap text-text-2"
    >
      {text || (streaming ? "思考中…" : "")}
      {streaming ? (
        <span className="ml-0.5 inline-block h-3.5 w-0.5 animate-pulse rounded-sm bg-text-1 align-middle" />
      ) : null}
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

/** 单个步骤卡：左侧时间线圆点 + 右侧内容 */
const StepCard = React.memo(function StepCard({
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
  // 思考条目的展开态：工作中与完成后都默认收起（点标题展开回看，限高内滚）
  const [thinkOpen, setThinkOpen] = React.useState<boolean | null>(null)
  // 思考内联为轻量条目（对标 ZCode：思考是工作过程的一部分，非卡片）
  if (step.kind === "thinking") {
    const open = thinkOpen ?? false
    return (
      <div className="flex gap-2.5">
        <div className="flex w-4 shrink-0 flex-col items-center pt-1">
          <span
            className={cn(
              "relative grid size-4 shrink-0 place-items-center rounded-full border",
              step.status === "failed"
                ? "border-status-danger/50 bg-status-danger/12 text-status-danger"
                : step.status === "done"
                  ? "border-border-strong bg-surface-tint text-text-3"
                  : "border-status-info/50 bg-status-info/12 text-status-info"
            )}
          >
            <Brain className="size-2.5" />
            {running ? <SpinHalo /> : null}
          </span>
          {!last || open ? (
            <span className="mt-1 w-px flex-1 bg-border" aria-hidden="true" />
          ) : null}
        </div>
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={() => setThinkOpen(!open)}
            aria-expanded={open}
            aria-label={open ? "收起思考" : "展开思考"}
            className="flex w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-1 py-0.5 text-left transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
          >
            {/* 单标签态：进行中「思考中」、完成「思考过程 + 用时」（折回的正文
                显示「说明」——工具调用循环里模型步的中间叙述）；dot 已有旋转环 */}
            {running ? (
              <span className="text-caption font-medium text-status-info">
                思考中
              </span>
            ) : step.status === "failed" ? (
              <span className="text-caption font-medium text-status-danger">
                思考失败
              </span>
            ) : step.title === "说明" ? (
              <span className="text-caption font-medium text-text-2">说明</span>
            ) : (
              <span className="text-caption font-medium text-text-2">
                思考过程
              </span>
            )}
            {!running && step.status !== "failed" ? (
              <span className="text-caption text-text-3 tabular-nums">
                {formatDuration(step.durationMs)}
              </span>
            ) : null}
            <ChevronDown
              className={cn(
                "size-3 shrink-0 text-text-3 transition-transform duration-(--duration-shift) ease-spring",
                !open && "-rotate-90"
              )}
            />
          </button>
          {open ? <ThinkingBody text={step.text} streaming={running} /> : null}
        </div>
      </div>
    )
  }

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
                : "border-border-strong bg-surface-tint text-text-3"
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
})

/* ============ 工具分组行（对标 ZCode 的「已查阅 N 项 / 已执行 N 命令」） ============ */

/** 时间线条目：单步骤，或连续同类工具步骤聚合的分组 */
type TimelineEntry =
  | { type: "step"; step: ProcessStep }
  | { type: "group"; kind: "read" | "command"; steps: ProcessStep[] }

const GROUP_META: Record<
  "read" | "command",
  { icon: LucideIcon; label: (count: number) => string }
> = {
  read: { icon: Search, label: (count) => `已查阅 ${count} 项` },
  command: { icon: Terminal, label: (count) => `已执行 ${count} 命令` },
}

/** 连续的同类步骤聚合：tool_call/file_read → 查阅组；command → 命令组 */
function buildEntries(steps: ProcessStep[]): TimelineEntry[] {
  const entries: TimelineEntry[] = []
  for (const step of steps) {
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
    } else {
      entries.push({ type: "step", step })
    }
  }
  return entries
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
  const duration = entry.steps.reduce((sum, step) => sum + step.durationMs, 0)
  const failed = entry.steps.some((step) => step.status === "failed")

  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2.5">
        <div className="flex w-4 shrink-0 flex-col items-center pt-1">
          <span
            className={cn(
              "relative grid size-4 shrink-0 place-items-center rounded-full border",
              failed
                ? "border-status-danger/50 bg-status-danger/12 text-status-danger"
                : "border-border-strong bg-surface-tint text-text-3"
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
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-left transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="text-body-sm font-medium text-text-2">
            {meta.label(entry.steps.length)}
          </span>
          {running ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-caption font-medium text-status-info">
              <Loader2 className="size-3 animate-spin" />
              运行中
            </span>
          ) : (
            <span className="shrink-0 text-caption text-text-3 tabular-nums">
              {formatDuration(duration)}
            </span>
          )}
          <ChevronDown
            className={cn(
              "ml-auto size-3.5 shrink-0 text-text-3 transition-transform duration-(--duration-shift) ease-spring",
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
}: {
  running: boolean
  elapsedMs: number
  expanded: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-label={expanded ? "收起工作过程" : "展开工作过程"}
      className="flex w-fit cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-body-sm transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
    >
      {running ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-status-info" />
      ) : (
        <Clock className="size-3.5 shrink-0 text-text-3" />
      )}
      {/* 双态文案：进行中「工作中 X」，完成「工作完成 X」；不再另挂「进行中」角标 */}
      <span
        className={cn("font-medium", running ? "text-text-1" : "text-text-2")}
      >
        {running ? "工作中" : "工作完成"} {formatDuration(elapsedMs)}
      </span>
      <ChevronDown
        className={cn(
          "size-3.5 shrink-0 text-text-3 transition-transform duration-(--duration-shift) ease-spring",
          !expanded && "-rotate-90"
        )}
      />
    </button>
  )
}

/**
 * 工作过程块：把一段工作流的全部步骤按真实顺序渲染，内联在本轮助手消息中。
 * - 收起态只有「工作中 X / 工作完成 X」一行（对标 ZCode 的收起样式），点击展开回看；
 * - 展开态：思考内联（默认收起）+ 工具聚合分组行 + 任务清单 / 写入 / 检查卡片；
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
}) {
  // 本轮仍在流式（活工作流且未落终态）即持续走秒：思考间隙、正文输出阶段
  // 计时都不冻结，替代原先「有步骤在流式才计时」造成的数值跳变
  const running = !!live && endedAt === null
  // 运行中走秒计时（useNow 每秒刷新；渲染期不允许直接读 Date.now()）
  const now = useNow(running)
  if (steps.length === 0) {
    return null
  }
  const elapsedMs = running
    ? Math.max(0, now - startedAt)
    : Math.max(0, (endedAt ?? startedAt) - startedAt)

  if (!expanded) {
    return (
      <BlockHeader
        running={running}
        elapsedMs={elapsedMs}
        expanded={false}
        onToggle={onExpand}
      />
    )
  }

  const entries = buildEntries(steps)
  return (
    <div className="flex flex-col gap-2">
      <BlockHeader
        running={running}
        elapsedMs={elapsedMs}
        expanded
        onToggle={onCollapse}
      />
      <div className="flex flex-col gap-2.5">
        {entries.map((entry, i) =>
          entry.type === "group" ? (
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
