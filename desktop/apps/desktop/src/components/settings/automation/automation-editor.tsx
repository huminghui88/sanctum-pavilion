/**
 * 定时任务新建 / 编辑（设置 → 自动化 → 定时任务）。
 *
 * 原 44rem 弹窗改为设置内二级页：长提示词、可视化排程编辑器、项目 / 模型 /
 * 推理强度在同一页面展开。保存由列表页负责（模块级单源 store），成功回列表；
 * 校验失败停留并保留草稿。
 */
import { useMemo, useState } from "react"

import { PopoverSelect } from "@/components/popover-select"
import {
  DetailField,
  DetailFieldError,
  DetailFieldLabel,
  SettingsDetailPage,
} from "@/components/settings/detail-page"
import {
  bindOptions,
  findModel,
  ModelSelect,
  NO_MODEL,
} from "@/components/settings/knowledge/shared"
import { useToast } from "@/components/toast"
import { Input } from "@workspace/ui/components/input"
import { Switch } from "@workspace/ui/components/switch"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  DEFAULT_AUTOMATION_SCHEDULE,
  describeSchedule,
  validateScheduleForForm,
  type Automation,
  type AutomationSchedule,
} from "@/lib/automation"
import { thinkingLabel } from "@/lib/format"
import {
  defaultReasoningLevel,
  normalizeReasoningLevel,
} from "@/lib/model-reasoning"
import { useWorkbench } from "@/lib/store"
import type { Project, Provider } from "@/lib/types"

import { ScheduleEditor } from "./schedule-editor"

/** 列表页落库所需的任务草稿（与 createAutomation / updateAutomation 入参对齐） */
export type AutomationDraft = {
  name: string
  prompt: string
  schedule: AutomationSchedule
  projectId: string | null
  modelId: string | null
  thinking: string
  enabled: boolean
}

/** 当前时刻（只用于页面里的下次运行预览） */
function currentTimeMs(): number {
  return Date.now()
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

export function AutomationEditor({
  automation,
  onSave,
  onBack,
  onDelete,
}: {
  /** null = 新建 */
  automation: Automation | null
  /** 由列表页落库并决定是否关闭（上限 / 任务已删除时不关闭） */
  onSave: (draft: AutomationDraft) => void
  onBack: () => void
  onDelete?: () => void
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
    return normalizeReasoningLevel(levels, stored)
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

  /** 换模型时把失效档位归一到新模型的默认最高档 */
  const handleModelChange = (nextModelId: string | null) => {
    setModelId(nextModelId)
    const nextLevels =
      findModel(providers, nextModelId)?.model.reasoningLevels ?? []
    setThinking((current) => normalizeReasoningLevel(nextLevels, current))
  }

  // 预览 / 校验用同一时间基准，避免打开页面后跨秒导致提示不一致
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
    reasoningLevels.length > 0 && !reasoningLevels.includes(thinking)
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
    // 页面可能停留很久：保存时用当前时刻重新校验一次性时间，避免过期后仍启用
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
    onSave({
      name: name.trim(),
      prompt: prompt.trim(),
      schedule: savedSchedule,
      projectId,
      modelId,
      thinking: savedThinking,
      enabled,
    })
  }

  return (
    <SettingsDetailPage
      parent="定时任务"
      current={automation ? automation.name : "新建任务"}
      title={automation ? "编辑定时任务" : "新建定时任务"}
      description="按可视化计划在后台新建会话并执行提示词；保存后返回任务列表。运行中的会话不受修改影响。"
      meta={
        automation
          ? `已配置 · ${describeSchedule(automation.schedule)}`
          : "新建任务"
      }
      onBack={onBack}
      onSubmit={save}
      onDelete={onDelete}
    >
      <DetailField
        label="名称"
        required
        error={submitted ? (nameError ?? undefined) : undefined}
      >
        <Input
          autoFocus
          value={name}
          maxLength={40}
          onChange={(event) => setName(event.target.value)}
          placeholder="例如：每日工作摘要"
        />
      </DetailField>

      <DetailField
        label="提示词"
        required
        error={submitted ? (promptError ?? undefined) : undefined}
        hint={
          submitted && promptError
            ? undefined
            : "每次触发都会新建会话执行这段提示词；需要审批的工具会按无人值守策略跳过，不要把必须人工确认的操作写成关键步骤。"
        }
      >
        <Textarea
          rows={7}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          placeholder="到点后发给新会话的完整指令，例如：整理工作区中昨天修改过的文件，输出一份变更摘要。"
          className="min-h-28 resize-y"
        />
      </DetailField>

      <div className="flex flex-col gap-1.5">
        <DetailFieldLabel>计划</DetailFieldLabel>
        <ScheduleEditor
          value={schedule}
          onChange={setSchedule}
          now={now}
          error={scheduleError}
        />
      </div>

      <div className="grid grid-cols-1 gap-x-5 gap-y-4 @min-[48rem]:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1.5">
          <DetailFieldLabel>项目</DetailFieldLabel>
          <PopoverSelect
            value={projectId ?? NO_MODEL}
            options={projectOptions(projects, projectId)}
            onChange={(value) =>
              setProjectId(value === NO_MODEL ? null : value)
            }
            className="w-full"
            triggerClassName="w-full"
          />
          <p className="text-caption leading-relaxed text-subtle-foreground">
            无项目任务使用会话临时工作区（scratch）；关联项目后可按项目权限规则
            放行已允许的操作。
          </p>
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <DetailFieldLabel required>模型</DetailFieldLabel>
          <ModelSelect
            categories={["llm", "vlm"]}
            modelId={modelId}
            onChange={handleModelChange}
            noneLabel="请选择模型"
            className="w-full"
          />
          <DetailFieldError>
            {submitted ? (modelError ?? undefined) : undefined}
          </DetailFieldError>
        </div>
      </div>

      {reasoningLevels.length > 0 ? (
        <DetailField
          label="推理强度"
          error={submitted ? (thinkingError ?? undefined) : undefined}
          hint={
            thinkingError
              ? undefined
              : `任务到点执行时使用该档位；默认使用最高档「${thinkingLabel(
                  defaultReasoningLevel(reasoningLevels)
                )}」。`
          }
        >
          <PopoverSelect
            value={thinking}
            options={reasoningLevels.map((level) => ({
              value: level,
              label: thinkingLabel(level) || level,
              desc: level,
            }))}
            onChange={setThinking}
            className="w-full"
            triggerClassName="w-full"
          />
        </DetailField>
      ) : modelId && selectedModelFound ? (
        <p className="text-caption leading-relaxed text-subtle-foreground">
          该模型未配置推理档位，执行时不会注入推理强度参数；如服务端要求
          reasoning_effort，请先在「设置 → 模型」为该模型选择思考配置。
        </p>
      ) : null}

      <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5">
        <div>
          <p className="text-body-sm font-semibold text-foreground">启用</p>
          <p className="mt-0.5 text-caption text-subtle-foreground">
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
    </SettingsDetailPage>
  )
}
