import * as React from "react"
import { cn } from "cn"
import {
  Check,
  Circle,
  Loader2,
  Minus,
  RefreshCw,
  X,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogCloseButton,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import type { DocProcessState } from "@/lib/kb-store"
import { kbProcessHistory } from "@/lib/tauri"
import { formatDuration, formatMessageTime } from "@/lib/format"
import {
  DOC_PROCESS_STEPS,
  type DocFile,
  type DocProcessRun,
  type DocProcessStepId,
  type DocProcessStepState,
  type DocRunStepRecord,
} from "@/lib/types"

/** 步骤状态图标（与旧步骤条同口径：running 旋转 / done 勾 / failed 叉 / skipped 减号） */
function StepStatusIcon({ status }: { status: DocProcessStepState["status"] }) {
  switch (status) {
    case "running":
      return <Loader2 className="size-3.5 shrink-0 animate-spin text-brand" />
    case "done":
      return <Check className="size-3.5 shrink-0 text-status-success" />
    case "failed":
      return <X className="size-3.5 shrink-0 text-status-danger" />
    case "skipped":
      return <Minus className="size-3.5 shrink-0 text-subtle-foreground" />
    default:
      return <Circle className="size-3.5 shrink-0 text-subtle-foreground" />
  }
}

const stepLabel = (step: string): string =>
  DOC_PROCESS_STEPS.find((item) => item.id === step)?.label ?? step

/** 毫秒时间戳 → HH:MM:SS（步骤行的发生时刻；日期在运行头部已给出） */
function clockOf(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 运行整体状态徽标 */
function runBadge(status: DocProcessRun["status"]): { text: string; className: string } {
  switch (status) {
    case "success":
      return { text: "成功", className: "text-status-success" }
    case "failed":
      return { text: "失败", className: "text-status-danger" }
    default:
      return { text: "进行中", className: "text-brand" }
  }
}

/**
 * 文档处理进度弹窗：本轮实时步骤（Channel 事件驱动）+ 持久化运行历史
 * （doc_process_runs：每轮记录起止时间、耗时、各步状态与说明），
 * 历史节点支持「从此步重跑」。文档卡片与详情抽屉共用。
 */
export function DocProcessDialog({
  file,
  process,
  onReprocess,
  onClose,
}: {
  file: DocFile
  /** 本轮实时进度（无进行中 / 近期完成的一轮时为空） */
  process?: DocProcessState
  onReprocess: (fromStep: DocProcessStepId) => void
  onClose: () => void
}) {
  const running = process?.running ?? false
  const [runs, setRuns] = React.useState<DocProcessRun[] | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  // 打开时拉取历史；本轮从进行中收敛为结束时刷新（running 的落库行在实时区展示，不重复列出）
  const refresh = React.useCallback(() => {
    kbProcessHistory(file.id)
      .then((result) => {
        setRuns(result)
        setError(null)
      })
      .catch((fetchError: unknown) => {
        setError(fetchError instanceof Error ? fetchError.message : "查询处理历史失败")
      })
  }, [file.id])
  React.useEffect(() => {
    refresh()
  }, [refresh])
  const prevRunning = React.useRef(running)
  React.useEffect(() => {
    if (prevRunning.current && !running) {
      refresh()
    }
    prevRunning.current = running
  }, [running, refresh])

  // 实时区存在时，历史里同一轮的 running 行由实时数据代替
  const history = (runs ?? []).filter((run) => !(running && run.status === "running"))

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        className="w-[min(56rem,calc(100vw-2rem))] max-h-[min(85dvh,56rem)]"
      >
        <DialogHeader>
          <DialogTitle>处理进度 · {file.name}</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3 overflow-y-auto">
          {running && process ? (
            <section className="rounded-lg border border-brand/40 bg-muted px-3 py-2">
              <p className="flex items-center gap-1.5 text-body-sm font-semibold text-brand">
                <Loader2 className="size-3.5 animate-spin" />
                本轮处理进行中
                {process.fromStep ? `（从「${stepLabel(process.fromStep)}」起）` : ""}
              </p>
              <ol className="mt-1.5 flex flex-col gap-0.5">
                {process.steps.map((item, index) => (
                  <StepRow
                    key={item.step}
                    index={index}
                    step={item.step}
                    status={item.status}
                    detail={item.detail}
                  />
                ))}
              </ol>
              <p className="mt-1.5 text-caption text-subtle-foreground">
                完成前不可手动重新执行节点；结束后自动计入下方历史。
              </p>
            </section>
          ) : null}

          <section className="flex flex-col gap-2">
            <p className="text-body-sm font-semibold text-muted-foreground">
              处理历史
              <span className="ml-1.5 font-normal text-subtle-foreground">
                （每文档保留最近 20 轮）
              </span>
            </p>
            {error ? (
              <p className="rounded-lg border border-status-danger/40 px-3 py-2 text-body-sm text-status-danger">
                {error}
              </p>
            ) : runs === null ? (
              <p className="flex items-center gap-1.5 px-1 py-3 text-body-sm text-subtle-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                正在读取处理记录…
              </p>
            ) : history.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-body-sm text-subtle-foreground">
                暂无处理记录。旧版本导入的文档不回填历史，自下一次导入 /
                重新处理起记录。
              </p>
            ) : (
              history.map((run) => <RunCard key={run.id} run={run} disabled={running} onReprocess={onReprocess} />)
            )}
          </section>
        </DialogBody>
      </DialogContent>
    </Dialog>
  )
}

/** 一轮运行卡片：头部（时间 / 触发 / 状态 / 总耗时）+ 步骤明细 */
function RunCard({
  run,
  disabled,
  onReprocess,
}: {
  run: DocProcessRun
  /** 有进行中的处理时禁止重跑 */
  disabled: boolean
  onReprocess: (fromStep: DocProcessStepId) => void
}) {
  const badge = runBadge(run.status)
  const totalMs =
    run.endedAt !== undefined && run.endedAt >= run.startedAt
      ? run.endedAt - run.startedAt
      : null
  return (
    <div className="rounded-lg border border-border bg-muted px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-body-sm">
        <span className={cn("font-semibold", badge.className)}>{badge.text}</span>
        <span className="text-foreground">
          {run.kind === "import" ? "导入" : `重新处理 · 从「${stepLabel(run.fromStep)}」`}
        </span>
        <span className="text-subtle-foreground">{formatMessageTime(run.startedAt)}</span>
        <span className="ml-auto text-caption text-subtle-foreground">
          总耗时 {totalMs !== null ? formatDuration(totalMs) : "—"}
        </span>
      </div>
      <ol className="mt-1.5 flex flex-col gap-0.5 border-t border-border pt-1.5">
        {run.steps.map((item, index) => (
          <StepRow
            key={item.step}
            index={index}
            step={item.step}
            status={item.status}
            detail={item.detail}
            record={item}
            disabled={disabled}
            onReprocess={onReprocess}
          />
        ))}
      </ol>
    </div>
  )
}

/** 单步行：序号 + 状态图标 + 名称 + 时刻 / 耗时 + 说明 +（历史行）从此步重跑 */
function StepRow({
  index,
  step,
  status,
  detail,
  record,
  disabled = false,
  onReprocess,
}: {
  index: number
  step: DocProcessStepState["step"]
  status: DocProcessStepState["status"]
  detail?: string
  /** 持久化记录（历史行提供时刻与耗时；实时行缺省） */
  record?: DocRunStepRecord
  disabled?: boolean
  onReprocess?: (fromStep: DocProcessStepId) => void
}) {
  const clickable =
    onReprocess !== undefined &&
    !disabled &&
    (status === "done" || status === "failed" || status === "skipped")
  return (
    <li className="flex items-center gap-1.5 rounded-md px-1 py-0.5 text-left">
      <span className="grid size-5 shrink-0 place-items-center rounded bg-accent-strong text-caption font-semibold text-muted-foreground">
        {index + 1}
      </span>
      <StepStatusIcon status={status} />
      <span
        className={cn(
          "w-14 shrink-0 text-body-sm font-semibold",
          status === "pending" ? "text-subtle-foreground" : "text-foreground"
        )}
      >
        {stepLabel(step)}
      </span>
      <span className="w-16 shrink-0 text-caption tabular-nums text-subtle-foreground">
        {record?.startedAt !== undefined ? clockOf(record.startedAt) : ""}
      </span>
      <span className="w-14 shrink-0 text-caption tabular-nums text-subtle-foreground">
        {record?.durationMs !== undefined ? formatDuration(record.durationMs) : ""}
      </span>
      <span className="min-w-0 flex-1 truncate text-caption text-subtle-foreground" title={detail}>
        {detail ?? ""}
      </span>
      {onReprocess ? (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`从「${stepLabel(step)}」步骤重新执行`}
          title={
            disabled
              ? "处理中，暂不可重新执行任意节点"
              : clickable
                ? `从「${stepLabel(step)}」步骤重新执行（后续节点依次重跑）`
                : "该节点尚未完成，暂不可重新执行"
          }
          disabled={!clickable}
          onClick={() => onReprocess(step)}
          className="shrink-0 text-subtle-foreground"
        >
          <RefreshCw className="size-3" />
        </Button>
      ) : null}
    </li>
  )
}
