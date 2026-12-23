/**
 * 设置页「定时任务」面板（B-24）。
 *
 * 定义 / 运行历史来自模块级单源 store（`automation-store`）：与调度执行器共享
 * 同一份内存真值，停用开关即时生效，不需要等 kv 回写。执行本身由 AppShell 的
 * `AutomationRunner` 负责，「立即运行」只入队。
 */

import { useEffect, useMemo, useState } from "react"
import {
  CalendarClock,
  History,
  Loader2,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react"

import { PopoverSelect } from "@/components/popover-select"
import {
  bindOptions,
  ConfirmDialog,
  findModel,
  ModelSelect,
  NO_MODEL,
} from "@/components/settings/knowledge/shared"
import { useToast } from "@/components/toast"
import { useAutomationRunner } from "@/components/workbench/automation-runner"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogCloseButton,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import { Switch } from "@workspace/ui/components/switch"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  DEFAULT_AUTOMATION_SCHEDULE,
  AUTOMATION_MAX,
  describeSchedule,
  RUN_HISTORY_MAX,
  validateScheduleForForm,
  type Automation,
  type AutomationRun,
  type AutomationRunStatus,
  type AutomationSchedule,
} from "@/lib/automation"
import {
  createAutomation,
  deleteAutomation,
  ensureAutomationsLoaded,
  setAutomationEnabled,
  updateAutomation,
  useAutomations,
} from "@/lib/automation-store"
import { thinkingLabel } from "@/lib/format"
import { THINKING_AUTO } from "@/lib/model-thinking"
import { useWorkbench } from "@/lib/store"
import type { Project, Provider } from "@/lib/types"

import { PanelTitle } from "../settings-page"
import { ScheduleEditor } from "./schedule-editor"

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"]

const RUN_STATUS_META: Record<
  AutomationRunStatus,
  {
    label: string
    variant: "default" | "info" | "success" | "warning" | "danger"
  }
> = {
  pending: { label: "等待执行", variant: "default" },
  running: { label: "运行中", variant: "info" },
  completed: { label: "已完成", variant: "success" },
  failed: { label: "失败", variant: "danger" },
  interrupted: { label: "已中断", variant: "warning" },
  skipped: { label: "已跳过", variant: "default" },
}

function pad(value: number): string {
  return String(value).padStart(2, "0")
}

/** 当前时刻（只用于弹窗里的下次运行预览；运行中的时长展示同理） */
function currentTimeMs(): number {
  return Date.now()
}

function formatDateTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) {
    return "—"
  }
  const date = new Date(ms)
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

function formatNextRun(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) {
    return "—"
  }
  const date = new Date(ms)
  return `${formatDateTime(ms)} 周${WEEKDAYS[date.getDay()]}`
}

function formatDuration(run: AutomationRun): string {
  if (!run.startedAt) {
    return "—"
  }
  const seconds = Math.max(
    0,
    Math.round(((run.endedAt ?? Date.now()) - run.startedAt) / 1000)
  )
  if (seconds < 60) {
    return `${seconds} 秒`
  }
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
}

function isActiveRun(run: AutomationRun): boolean {
  return run.status === "pending" || run.status === "running"
}

/** 一次性任务结束后的列表文案：区分已错过与已触发 / 已结束 */
function onceOutcome(
  automation: Automation,
  lastRun: AutomationRun | undefined
): {
  label: string
  variant: "default" | "info" | "success" | "warning" | "danger"
  detail: string
} | null {
  if (
    automation.schedule.kind !== "once" ||
    automation.finishedAt === undefined
  ) {
    return null
  }
  if (lastRun?.status === "skipped") {
    return {
      label: "已错过",
      variant: "warning",
      detail: lastRun.error ?? "到达执行时间时未能运行，本次机会已结束",
    }
  }
  if (lastRun && isActiveRun(lastRun)) {
    return {
      label: "已触发",
      variant: "info",
      detail: "本次运行结束后不会再次触发",
    }
  }
  if (lastRun) {
    if (lastRun.status === "failed") {
      return {
        label: "已执行",
        variant: "danger",
        detail: "一次性任务执行失败，机会已消耗，不会再次触发",
      }
    }
    if (lastRun.status === "interrupted") {
      return {
        label: "已执行",
        variant: "warning",
        detail: "一次性任务已中断，机会已消耗，不会再次触发",
      }
    }
    return {
      label: "已执行",
      variant: "success",
      detail: "一次性任务已执行并结束，不会再次触发",
    }
  }
  return {
    label: "已结束",
    variant: "default",
    detail: "一次性任务已结束，不会再次触发",
  }
}

/** 新建任务的默认模型：首个可用的 LLM / VLM（避免用户忘选导致运行失败） */
function firstAvailableModelId(providers: Provider[]): string | null {
  for (const provider of providers) {
    if (!provider.enabled) {
      continue
    }
    for (const model of provider.models) {
      if (
        model.enabled &&
        (model.category === "llm" || model.category === "vlm")
      ) {
        return model.id
      }
    }
  }
  return null
}

function projectOptions(projects: Project[], currentId: string | null) {
  return bindOptions(
    projects.map((project) => ({
      id: project.id,
      name: project.name,
      desc: project.folders[0]?.path || "未设置工作区文件夹",
    })),
    currentId,
    "无项目（使用会话临时工作区）"
  )
}

export function AutomationsPanel() {
  const { toast } = useToast()
  const { projects, sessions, providers, closeSettings, selectSession } =
    useWorkbench()
  const { runNow } = useAutomationRunner()
  const { hydrated, loadFailed, automations, runs } = useAutomations()

  const [dialog, setDialog] = useState<
    { mode: "create" } | { mode: "edit"; automation: Automation } | null
  >(null)
  const [historyId, setHistoryId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Automation | null>(null)
  const [runConfirmTarget, setRunConfirmTarget] = useState<Automation | null>(
    null
  )

  // 设定面板先于执行器挂载时也能装载（幂等）
  useEffect(() => {
    void ensureAutomationsLoaded()
  }, [])

  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects]
  )
  const sessionIds = useMemo(
    () => new Set(sessions.map((session) => session.id)),
    [sessions]
  )
  /** 每个任务最近一次运行（runs 已按 scheduledAt 倒序） */
  const latestRuns = useMemo(() => {
    const map = new Map<string, AutomationRun>()
    for (const run of runs) {
      if (!map.has(run.automationId)) {
        map.set(run.automationId, run)
      }
    }
    return map
  }, [runs])

  const toggle = (automation: Automation, enabled: boolean) => {
    const updated = setAutomationEnabled(automation.id, enabled)
    if (!updated) {
      toast("warning", "任务不存在", "它可能已被删除，请刷新后重试")
      return
    }
    if (!enabled) {
      toast(
        "info",
        `已停用「${automation.name}」`,
        "后续触发立即停止；正在执行的运行不受影响"
      )
      return
    }
    if (!updated.enabled) {
      toast(
        "warning",
        "无法启用一次性任务",
        automation.finishedAt !== undefined
          ? "该任务已结束；如需再次运行，请编辑并选择新的执行时间。"
          : "执行时间已过；请编辑并选择新的执行时间。"
      )
      return
    }
    toast(
      "info",
      `已启用「${automation.name}」`,
      updated.nextRunAt
        ? `下次运行：${formatNextRun(updated.nextRunAt)}`
        : "已启用，但当前没有可触发的下一次运行"
    )
  }

  const run = (automation: Automation) => {
    const outcome = runNow(automation.id)
    if (outcome === "queued") {
      toast(
        "success",
        "已加入执行队列",
        "任务将在后台创建新会话并运行，可在侧栏查看进度"
      )
      return
    }
    if (outcome === "duplicate") {
      toast("info", "已有运行中的任务", "请等待当前运行结束后再试")
      return
    }
    if (outcome === "not-ready") {
      toast("warning", "任务数据尚未装载完成", "请稍后重试")
      return
    }
    if (outcome === "finished") {
      toast(
        "warning",
        "一次性任务已结束",
        "本次机会已执行或错过，不能再运行；请编辑并选择新的执行时间。"
      )
      return
    }
    toast("warning", "任务不存在", "它可能已被删除，请刷新后重试")
  }

  /** 一次性任务的「立即运行」会消耗唯一机会，先确认 */
  const requestRun = (automation: Automation) => {
    if (automation.schedule.kind === "once") {
      setRunConfirmTarget(automation)
      return
    }
    run(automation)
  }

  const historyAutomation =
    automations.find((item) => item.id === historyId) ?? null
  const historyRuns = historyAutomation
    ? runs.filter((run) => run.automationId === historyAutomation.id)
    : []

  return (
    <>
      <PanelTitle
        title="定时任务"
        desc="按可视化计划在后台创建新会话并自动执行提示词：支持每小时 / 每天 / 工作日 / 每周 / 每月 / 自定义间隔，也可以只执行一次。任务需要应用保持运行（可隐藏到托盘）；错过超过 5 分钟的触发会跳过且不补跑。"
      />

      <div className="mb-2 mt-7 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div>
          <h2 className="flex items-center gap-1.5 text-title-sm font-bold text-text-1">
            <CalendarClock className="size-4 text-text-2" />
            任务列表
            <span className="text-label font-normal text-text-3">
              {automations.length} / {AUTOMATION_MAX}
            </span>
          </h2>
          <p className="mt-1 text-body-sm text-text-3">
            到点自动开新会话执行；3 个任务并行时其余任务排队等待。
          </p>
        </div>
        <Button
          size="xs"
          className="shrink-0"
          disabled={!hydrated || automations.length >= AUTOMATION_MAX}
          onClick={() => setDialog({ mode: "create" })}
        >
          <Plus className="size-3.5" />
          新建任务
        </Button>
      </div>

      {loadFailed ? (
        <div className="lite rounded-xl px-4 py-4 text-body-sm text-status-danger">
          定时任务读取失败：为保护已有配置，本次不会写回任何改动。请重启应用后重试。
        </div>
      ) : !hydrated ? (
        <div className="lite flex items-center gap-2 rounded-xl px-4 py-6 text-body-sm text-text-3">
          <Loader2 className="size-3.5 animate-spin" />
          正在读取定时任务…
        </div>
      ) : automations.length === 0 ? (
        <div className="lite flex flex-col items-center gap-1.5 rounded-xl px-4 py-10 text-center">
          <CalendarClock className="size-5 text-text-3" />
          <p className="text-body-sm font-medium text-text-2">
            还没有定时任务
          </p>
          <p className="max-w-[24rem] text-label leading-relaxed text-text-3">
            点击「新建任务」选择频率、时间、项目与模型。例如每天 09:00
            自动整理昨日工作，或明天 09:00 只执行一次周报生成。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-1.5 @min-[68rem]:grid-cols-2">
          {automations.map((automation) => {
            const lastRun = latestRuns.get(automation.id)
            // 活动运行不一定是最新一条（长运行期间的新触发会记 skipped），单独查
            const activeRun = runs.find(
              (item) =>
                item.automationId === automation.id && isActiveRun(item)
            )
            const active = !!activeRun
            const model = findModel(providers, automation.modelId)
            const reasoningLevels = model?.model.reasoningLevels ?? []
            const thinkingText =
              reasoningLevels.length > 0
                ? ` · 推理 ${
                    automation.thinking === THINKING_AUTO ||
                    !reasoningLevels.includes(automation.thinking)
                      ? "自动"
                      : thinkingLabel(automation.thinking)
                  }`
                : ""
            const modelLabel = automation.modelId
              ? model
                ? `${model.provider.name} · ${model.model.modelId}${thinkingText}`
                : "模型不可用"
              : "未配置模型"
            const scheduleLabel = describeSchedule(automation.schedule)
            const scheduleCode =
              automation.schedule.kind === "cron"
                ? automation.schedule.expression
                : null
            const outcome = onceOutcome(automation, lastRun)
            const finishedOnce =
              automation.schedule.kind === "once" &&
              automation.finishedAt !== undefined
            return (
              <div
                key={automation.id}
                className="lite flex min-w-0 flex-wrap items-start gap-x-4 gap-y-3 rounded-xl px-4 py-3.5"
              >
                <div className="min-w-[15rem] flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="truncate text-body-sm font-semibold text-text-1">
                      {automation.name}
                    </p>
                    <Badge variant="brand">{scheduleLabel}</Badge>
                    {!automation.enabled && !outcome ? (
                      <Badge>已停用</Badge>
                    ) : null}
                    {outcome ? (
                      <Badge variant={outcome.variant}>{outcome.label}</Badge>
                    ) : null}
                    {activeRun ? (
                      <Badge variant="info">
                        {activeRun.status === "running" ? "运行中" : "排队中"}
                      </Badge>
                    ) : null}
                  </div>
                  <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-label text-text-3">
                    {scheduleCode ? (
                      <code className="rounded bg-surface-tint px-1 py-0.5 font-mono text-caption text-text-2">
                        {scheduleCode}
                      </code>
                    ) : null}
                    {outcome ? (
                      <span>{outcome.detail}</span>
                    ) : automation.enabled ? (
                      <span>
                        {automation.nextRunAt
                          ? `下次运行：${formatNextRun(automation.nextRunAt)}`
                          : automation.schedule.kind === "once"
                            ? "等待到点触发"
                            : "正在计算下一次运行"}
                      </span>
                    ) : (
                      <span>已停用，不会自动触发</span>
                    )}
                  </p>
                  <p className="mt-0.5 truncate text-label text-text-3">
                    {automation.projectId
                      ? projectNames.get(automation.projectId) ?? "项目已删除"
                      : "无项目（临时工作区）"}
                    {" · "}
                    {modelLabel}
                  </p>
                  <p className="mt-1 line-clamp-2 text-caption leading-relaxed text-text-3">
                    {automation.prompt}
                  </p>
                  {lastRun ? (
                    <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-caption text-text-3">
                      <span>最近运行</span>
                      <Badge variant={RUN_STATUS_META[lastRun.status].variant}>
                        {RUN_STATUS_META[lastRun.status].label}
                      </Badge>
                      <span>{formatDateTime(lastRun.scheduledAt)}</span>
                      {lastRun.error ? (
                        <span
                          className="max-w-full truncate text-status-warning"
                          title={lastRun.error}
                        >
                          {lastRun.error}
                        </span>
                      ) : null}
                    </p>
                  ) : (
                    <p className="mt-1.5 text-caption text-text-3">
                      还没有运行记录
                    </p>
                  )}
                </div>

                <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-0.5">
                  <Switch
                    checked={automation.enabled}
                    disabled={!hydrated || loadFailed || finishedOnce}
                    onCheckedChange={(checked) => toggle(automation, checked)}
                    aria-label={`${automation.enabled ? "停用" : "启用"}任务 ${automation.name}`}
                  />
                  <Button
                    variant="secondary"
                    size="xs"
                    className="ml-1"
                    disabled={!hydrated || active || finishedOnce}
                    title={
                      finishedOnce
                        ? "一次性任务已结束"
                        : active
                          ? "已有运行中的任务"
                          : automation.schedule.kind === "once"
                            ? "立即运行并消耗这次一次性机会（会先确认）"
                            : "立即在后台运行一次"
                    }
                    onClick={() => requestRun(automation)}
                  >
                    <Play className="size-3.5" />
                    立即运行
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setHistoryId(automation.id)}
                  >
                    <History className="size-3.5" />
                    运行记录
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`编辑任务 ${automation.name}`}
                    onClick={() => setDialog({ mode: "edit", automation })}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`删除任务 ${automation.name}`}
                    className="text-text-3 transition-colors hover:text-status-danger"
                    onClick={() => setDeleteTarget(automation)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <p className="mt-4 text-body-xs leading-relaxed text-text-3">
        定时任务在后台新建会话执行，不会切换当前视图；会话出现在侧栏，点开可查看
        流式正文与工作过程。无人值守运行不弹审批：低风险操作与项目「始终允许」
        规则正常放行，其余需审批操作会被跳过并告知模型。模型或项目被删除后，
        任务会以明确原因失败，需重新编辑。
      </p>

      {dialog ? (
        <AutomationDialog
          automation={dialog.mode === "edit" ? dialog.automation : null}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {runConfirmTarget ? (
        <ConfirmDialog
          title="立即运行一次性任务"
          confirmLabel="立即运行"
          message={
            <>
              确认立即执行「{runConfirmTarget.name}」？
              <span className="font-semibold text-text-1">
                执行后将消耗这次一次性机会并标记为已结束，原定时间不再触发。
              </span>
            </>
          }
          onConfirm={() => {
            const target = runConfirmTarget
            setRunConfirmTarget(null)
            run(target)
          }}
          onClose={() => setRunConfirmTarget(null)}
        />
      ) : null}

      {deleteTarget ? (
        <ConfirmDialog
          title="删除定时任务"
          message={
            <>
              确认删除「{deleteTarget.name}」？其运行记录会一并删除，
              <span className="font-semibold text-text-1">
                已创建的历史会话不会被删除
              </span>
              。
            </>
          }
          onConfirm={() => {
            deleteAutomation(deleteTarget.id)
            toast("info", "定时任务已删除", `「${deleteTarget.name}」不再触发`)
            if (historyId === deleteTarget.id) {
              setHistoryId(null)
            }
            setDeleteTarget(null)
          }}
          onClose={() => setDeleteTarget(null)}
        />
      ) : null}

      {historyAutomation ? (
        <Dialog
          open
          onOpenChange={(open) => !open && setHistoryId(null)}
        >
          <DialogContent
            aria-describedby={undefined}
            className="w-[min(56rem,calc(100vw-2rem))]"
          >
            <DialogHeader>
              <div className="min-w-0">
                <DialogTitle>运行记录</DialogTitle>
                <p className="mt-1 truncate text-label text-text-3">
                  {historyAutomation.name} · 最近 {historyRuns.length} 条（最多保留
                  {RUN_HISTORY_MAX} 条）
                </p>
              </div>
              <DialogClose asChild>
                <DialogCloseButton />
              </DialogClose>
            </DialogHeader>
            <DialogBody className="gap-2">
              {historyRuns.length === 0 ? (
                <div className="flex flex-col items-center gap-1.5 rounded-xl border border-border px-4 py-8 text-center">
                  <History className="size-5 text-text-3" />
                  <p className="text-body-sm font-medium text-text-2">
                    还没有运行记录
                  </p>
                  <p className="text-label text-text-3">
                    到点触发或点击「立即运行」后会出现在这里。
                  </p>
                </div>
              ) : (
                historyRuns.map((run) => {
                  const meta = RUN_STATUS_META[run.status]
                  const hasSession =
                    !!run.sessionId && sessionIds.has(run.sessionId)
                  return (
                    <div
                      key={run.id}
                      className="flex flex-wrap items-start gap-x-3 gap-y-2 rounded-lg border border-border px-3 py-2.5"
                    >
                      <div className="min-w-[12rem] flex-1">
                        <p className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={meta.variant}>{meta.label}</Badge>
                          <span className="text-label text-text-3">
                            {run.trigger === "schedule" ? "定时" : "手动"} ·{" "}
                            {formatDateTime(run.scheduledAt)}
                          </span>
                          {run.startedAt ? (
                            <span className="text-label text-text-3">
                              耗时 {formatDuration(run)}
                            </span>
                          ) : null}
                        </p>
                        {run.error ? (
                          <p
                            className="mt-1 line-clamp-2 text-caption leading-relaxed text-text-3"
                            title={run.error}
                          >
                            {run.error}
                          </p>
                        ) : null}
                      </div>
                      <Button
                        variant="ghost"
                        size="xs"
                        className="shrink-0"
                        disabled={!hasSession}
                        title={hasSession ? "打开本次运行的会话" : "会话已删除"}
                        onClick={() => {
                          if (!run.sessionId || !hasSession) return
                          setHistoryId(null)
                          closeSettings()
                          selectSession(run.sessionId)
                        }}
                      >
                        打开会话
                      </Button>
                    </div>
                  )
                })
              )}
            </DialogBody>
            <DialogFooter>
              <DialogClose asChild>
                <Button size="sm">关闭</Button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  )
}

/** 新建 / 编辑任务弹窗 */
function AutomationDialog({
  automation,
  onClose,
}: {
  automation: Automation | null
  onClose: () => void
}) {
  const { toast } = useToast()
  const { projects, providers } = useWorkbench()
  const [name, setName] = useState(automation?.name ?? "")
  const [prompt, setPrompt] = useState(automation?.prompt ?? "")
  const [schedule, setSchedule] = useState<AutomationSchedule>(
    () => automation?.schedule ?? DEFAULT_AUTOMATION_SCHEDULE
  )
  const [projectId, setProjectId] = useState<string | null>(
    automation?.projectId ?? null
  )
  const [modelId, setModelId] = useState<string | null>(() =>
    automation ? automation.modelId : firstAvailableModelId(providers)
  )
  const [thinking, setThinking] = useState<string>(() => {
    const found = findModel(providers, modelId)
    if (!found) {
      return automation?.thinking?.trim() ?? ""
    }
    const levels = found.model.reasoningLevels ?? []
    if (levels.length === 0) {
      return ""
    }
    const stored = automation?.thinking?.trim() ?? ""
    return stored === THINKING_AUTO || levels.includes(stored)
      ? stored
      : THINKING_AUTO
  })
  const reasoningLevels = useMemo(
    () => findModel(providers, modelId)?.model.reasoningLevels ?? [],
    [modelId, providers]
  )
  const selectedModelFound = useMemo(
    () => findModel(providers, modelId) !== null,
    [modelId, providers]
  )
  const [enabled, setEnabled] = useState(automation?.enabled ?? true)
  const [submitted, setSubmitted] = useState(false)

  /** 换模型时把失效档位归一到「自动」，避免把源模型档位发给新模型 */
  const handleModelChange = (nextModelId: string | null) => {
    setModelId(nextModelId)
    const nextLevels =
      findModel(providers, nextModelId)?.model.reasoningLevels ?? []
    setThinking((current) => {
      if (nextLevels.length === 0) {
        return ""
      }
      return current === THINKING_AUTO || nextLevels.includes(current)
        ? current
        : THINKING_AUTO
    })
  }

  // 预览 / 校验用同一时间基准，避免打开弹窗后跨秒导致提示不一致
  const now = useMemo(() => currentTimeMs(), [])
  const originalSchedule = automation?.schedule ?? null
  const onceFinishedLocked =
    automation !== null &&
    automation.finishedAt !== undefined &&
    originalSchedule !== null &&
    originalSchedule.kind === "once" &&
    schedule.kind === "once" &&
    schedule.at === originalSchedule.at
  const scheduleError = validateScheduleForForm(schedule, {
    now,
    enabled,
    finishedAt: automation?.finishedAt,
    originalSchedule,
  })
  const nameError = name.trim() ? null : "请填写任务名称"
  const promptError = prompt.trim() ? null : "请填写提示词"
  const modelError = modelId ? null : "请选择执行模型"
  const thinkingError =
    reasoningLevels.length > 0 &&
    thinking !== THINKING_AUTO &&
    !reasoningLevels.includes(thinking)
      ? "请选择推理强度"
      : null
  const firstError =
    nameError ?? promptError ?? scheduleError ?? modelError ?? thinkingError
  const canSave =
    !nameError &&
    !promptError &&
    !scheduleError &&
    !modelError &&
    !thinkingError

  const save = () => {
    setSubmitted(true)
    // 弹窗可能开很久：保存时用当前时刻重新校验一次性时间，避免过期后仍启用
    const saveScheduleError = validateScheduleForForm(schedule, {
      now: currentTimeMs(),
      enabled,
      finishedAt: automation?.finishedAt,
      originalSchedule,
    })
    if (saveScheduleError) {
      toast("warning", "请检查任务配置", saveScheduleError)
      return
    }
    if (!canSave) {
      toast("warning", "请检查任务配置", firstError ?? undefined)
      return
    }
    const savedSchedule: AutomationSchedule =
      schedule.kind === "cron"
        ? { kind: "cron", expression: schedule.expression.trim() }
        : schedule
    const savedThinking = reasoningLevels.length > 0 ? thinking : ""
    const saved = automation
      ? updateAutomation(automation.id, {
          name: name.trim(),
          prompt: prompt.trim(),
          schedule: savedSchedule,
          projectId,
          modelId,
          thinking: savedThinking,
          enabled,
        })
      : createAutomation({
          name: name.trim(),
          prompt: prompt.trim(),
          schedule: savedSchedule,
          projectId,
          modelId,
          thinking: savedThinking,
          enabled,
        })
    if (!saved) {
      if (automation) {
        toast("warning", "任务不存在", "它可能已被删除，请刷新后重试")
      } else {
        toast(
          "warning",
          "任务数量已达上限",
          `最多创建 ${AUTOMATION_MAX} 个定时任务，请先删除不用的任务`
        )
      }
      return
    }
    toast(
      "success",
      automation ? "定时任务已更新" : "定时任务已创建",
      saved.enabled && saved.nextRunAt
        ? `下次运行：${formatNextRun(saved.nextRunAt)}`
        : saved.enabled
          ? "已启用，等待下一次计划"
          : "已停用，不会自动触发"
    )
    onClose()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        className="w-[min(44rem,calc(100vw-2rem))]"
      >
        <DialogHeader>
          <DialogTitle>
            {automation ? "编辑定时任务" : "新建定时任务"}
          </DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-4">
          <label className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">名称</span>
            <Input
              autoFocus
              value={name}
              maxLength={40}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：每日工作摘要"
            />
            {submitted && nameError ? (
              <p className="text-caption text-status-danger">{nameError}</p>
            ) : null}
          </label>

          <label className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">
              提示词
            </span>
            <Textarea
              rows={5}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="到点后发给新会话的完整指令，例如：整理工作区中昨天修改过的文件，输出一份变更摘要。"
            />
            {submitted && promptError ? (
              <p className="text-caption text-status-danger">{promptError}</p>
            ) : (
              <p className="text-caption leading-relaxed text-text-3">
                每次触发都会新建会话执行这段提示词；需要审批的工具会按无人值守策略
                跳过，不要把必须人工确认的操作写成关键步骤。
              </p>
            )}
          </label>

          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">计划</span>
            <ScheduleEditor
              value={schedule}
              onChange={setSchedule}
              now={now}
              error={scheduleError}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">项目</span>
            <PopoverSelect
              value={projectId ?? NO_MODEL}
              options={projectOptions(projects, projectId)}
              onChange={(value) =>
                setProjectId(value === NO_MODEL ? null : value)
              }
              className="w-full"
              triggerClassName="w-full"
            />
            <p className="text-caption text-text-3">
              无项目任务使用会话临时工作区（scratch）；关联项目后可按项目权限规则
              放行已允许的操作。
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">模型</span>
            <ModelSelect
              categories={["llm", "vlm"]}
              modelId={modelId}
              onChange={handleModelChange}
              noneLabel="请选择模型"
            />
            {submitted && modelError ? (
              <p className="text-caption text-status-danger">{modelError}</p>
            ) : null}
          </div>

          {reasoningLevels.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <span className="text-body-sm font-semibold text-text-2">
                推理强度
              </span>
              <PopoverSelect
                value={thinking}
                options={[
                  {
                    value: THINKING_AUTO,
                    label: "自动",
                    desc: "按任务提示词的复杂度选择档位",
                  },
                  ...reasoningLevels.map((level) => ({
                    value: level,
                    label: thinkingLabel(level) || level,
                    desc: level,
                  })),
                ]}
                onChange={setThinking}
                className="w-64"
                triggerClassName="w-full"
              />
              {submitted && thinkingError ? (
                <p className="text-caption text-status-danger">
                  {thinkingError}
                </p>
              ) : (
                <p className="text-caption leading-relaxed text-text-3">
                  任务到点执行时使用该档位；自动档按提示词复杂度从模型可选档位中选择。
                </p>
              )}
            </div>
          ) : modelId && selectedModelFound ? (
            <p className="text-caption leading-relaxed text-text-3">
              该模型未配置推理档位，执行时不会注入推理强度参数；如服务端要求
              reasoning_effort，请先在「设置 → 模型」为该模型选择思考配置。
            </p>
          ) : null}

          <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5">
            <div>
              <p className="text-body-sm font-semibold text-text-1">启用</p>
              <p className="mt-0.5 text-caption text-text-3">
                {onceFinishedLocked
                  ? "该一次性任务已结束；修改执行时间后可重新启用。"
                  : schedule.kind === "once"
                    ? "关闭后不会自动触发；一次性任务到点只执行一次，之后自动结束。"
                    : "关闭后不会自动触发；「立即运行」仍可手动执行。"}
              </p>
            </div>
            <Switch
              checked={enabled}
              disabled={onceFinishedLocked}
              onCheckedChange={setEnabled}
              aria-label="启用定时任务"
            />
          </div>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost">取消</Button>
          </DialogClose>
          <Button onClick={save}>保存</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
