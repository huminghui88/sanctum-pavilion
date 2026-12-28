/**
 * 子代理新建 / 编辑表单（设置 → 扩展管理 → 子代理）。
 *
 * 字段与 ZCode「子智能体」页对齐：名称 / 颜色标记 / 模型 + 思考档位 / 描述 /
 * 可用工具（默认所有权限或自定义白名单）/ 系统提示词；不含 AGENTS.md 注入
 * （本项目没有该机制，见功能手册 §7.5）。保存由父级写 kv（SQLite），失败在
 * 表单底部提示并停留。
 *
 * 页面外壳见 `settings/detail-page.tsx`：面包屑 / 标题 / 卡片 / 底栏与其他
 * 设置二级页一致。
 */
import * as React from "react"
import { Check } from "lucide-react"
import { cn } from "cn"

import { Input } from "@workspace/ui/components/input"
import { Textarea } from "@workspace/ui/components/textarea"
import { PopoverSelect } from "@/components/popover-select"
import { SubagentAvatar } from "@/components/subagent-avatar"
import {
  DetailFieldError,
  DetailFieldLabel,
  SettingsDetailPage,
} from "@/components/settings/detail-page"
import { SubagentModelFields } from "@/components/settings/extension/subagent-model-fields"
import { nextId } from "@/lib/local-store"
import { normalizeReasoningLevel } from "@/lib/model-reasoning"
import {
  DEFAULT_SUBAGENT_COLOR,
  SUBAGENT_COLORS,
  SUBAGENT_DESCRIPTION_MAX,
  SUBAGENT_PROMPT_MAX,
  isSubagentColor,
  subagentToolsLabel,
  validateSubagentDraft,
} from "@/lib/subagent-agents"
import type { SubagentCatalog, SubagentToolInfo } from "@/lib/subagent-catalog"
import { useWorkbench } from "@/lib/store"
import type {
  SubagentAgent,
  SubagentColor,
  SubagentModelRule,
} from "@/lib/types"

/** 工具复选框：勾选态 + 中文标签 + 工具名 + 中/高风险红点。 */
function ToolCheckbox({
  tool,
  checked,
  onToggle,
}: {
  tool: SubagentToolInfo
  checked: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={onToggle}
      className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
    >
      <span
        aria-hidden="true"
        className={cn(
          "grid size-4 shrink-0 place-items-center rounded-[4px] border transition-colors",
          checked
            ? "border-primary bg-primary text-primary-foreground"
            : "border-input text-transparent"
        )}
      >
        <Check className="size-3" strokeWidth={3} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body-sm font-medium text-foreground">
          {tool.label}
        </span>
        <span className="block truncate font-mono text-label text-subtle-foreground">
          {tool.name}
        </span>
      </span>
      {tool.risk !== "low" ? (
        <span
          className="size-1.5 shrink-0 rounded-full bg-status-danger"
          title="中 / 高风险工具：写入或外发操作仍受权限模式与审批约束"
          aria-label="中高风险工具"
        />
      ) : null}
    </button>
  )
}

export function SubagentEditor({
  initial,
  initialModel,
  existing,
  catalog,
  onSave,
  onCancel,
  onDelete,
}: {
  /** null = 新建 */
  initial: SubagentAgent | null
  initialModel: SubagentModelRule | null
  /** 当前全部自定义子代理（校验重名；编辑时含自己，按 id 排除） */
  existing: readonly SubagentAgent[]
  catalog: SubagentCatalog
  onSave: (
    agent: SubagentAgent,
    model: SubagentModelRule | null
  ) => Promise<void>
  onCancel: () => void
  onDelete?: () => void
}) {
  const { providers } = useWorkbench()
  const [draftId] = React.useState(() => initial?.id ?? nextId("agt"))
  const [name, setName] = React.useState(initial?.name ?? "")
  const [description, setDescription] = React.useState(
    initial?.description ?? ""
  )
  const [color, setColor] = React.useState<SubagentColor>(
    initial && isSubagentColor(initial.color)
      ? initial.color
      : DEFAULT_SUBAGENT_COLOR
  )
  const [prompt, setPrompt] = React.useState(initial?.prompt ?? "")
  const [modelRule, setModelRule] = React.useState<SubagentModelRule | null>(
    initialModel
  )
  const catalogNames = React.useMemo(
    () => catalog.tools.map((tool) => tool.name),
    [catalog.tools]
  )
  /** 目录外历史工具名（旧配置 / 后端未来扩展）：保存时保留，不静默丢弃 */
  const preservedTools = React.useMemo(
    () => (initial?.tools ?? []).filter((tool) => !catalogNames.includes(tool)),
    [initial, catalogNames]
  )
  const [toolsMode, setToolsMode] = React.useState<"all" | "custom">(
    initial?.tools && initial.tools.length > 0 ? "custom" : "all"
  )
  const [selectedTools, setSelectedTools] = React.useState<string[]>(
    initial?.tools && initial.tools.length > 0 ? initial.tools : catalogNames
  )
  const [submitAttempted, setSubmitAttempted] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [saveError, setSaveError] = React.useState<string | null>(null)

  const draftAgent: SubagentAgent = {
    id: draftId,
    name: name.trim(),
    description: description.trim(),
    color,
    tools:
      toolsMode === "all"
        ? null
        : Array.from(new Set([...selectedTools, ...preservedTools])),
    prompt: prompt.trim(),
  }
  const errors = validateSubagentDraft({
    agent: draftAgent,
    modelId: modelRule?.modelId ?? null,
    existing,
    providers,
  })
  // 名称字符 / 重名实时提示；其余错误在首次提交后展示（避免空表单一打开就飘红）
  const showNameError = Boolean(name.trim()) || submitAttempted

  const toggleTool = (tool: string) => {
    setToolsMode("custom")
    setSelectedTools((current) =>
      current.includes(tool)
        ? current.filter((item) => item !== tool)
        : [...current, tool]
    )
  }

  const handleSave = async () => {
    setSubmitAttempted(true)
    setSaveError(null)
    if (Object.keys(errors).length > 0) {
      return
    }
    setSaving(true)
    try {
      // 思考档位再按所选模型档位归一一次：空 = 跟随会话；配置档位失效时
      // 与控件展示一致（回退该模型默认最高档），不写入失效字符串
      let model: SubagentModelRule | null = null
      if (modelRule) {
        const found = providers
          .flatMap((provider) => provider.models)
          .find((item) => item.id === modelRule.modelId)
        const levels = found?.reasoningLevels ?? []
        const raw = modelRule.thinking.trim()
        model = {
          modelId: modelRule.modelId,
          thinking: raw ? normalizeReasoningLevel(levels, raw) : "",
        }
      }
      await onSave(draftAgent, model)
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsDetailPage
      parent="子代理"
      current={initial ? initial.name : "新建子代理"}
      title={initial ? "编辑子代理" : "新建子代理"}
      description="填写子代理名称、工具和系统提示词，保存后返回列表。自定义子代理通过 `agent` 工具的 subagent_type 被主模型调用。"
      meta={
        initial
          ? `已安装 · ${subagentToolsLabel(draftAgent.tools)}`
          : "自定义子代理"
      }
      saving={saving}
      error={saveError}
      onBack={onCancel}
      onSubmit={() => void handleSave()}
      onDelete={onDelete}
    >
      <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 @min-[56rem]:grid-cols-[minmax(0,1fr)_auto_minmax(0,26rem)]">
        <label className="flex min-w-0 flex-col gap-1.5">
          <DetailFieldLabel required>名称</DetailFieldLabel>
          <Input
            value={name}
            placeholder="code-reviewer"
            aria-invalid={showNameError && Boolean(errors.name)}
            onChange={(event) => setName(event.target.value)}
          />
          <DetailFieldError>
            {showNameError ? errors.name : undefined}
          </DetailFieldError>
          <p className="text-caption leading-relaxed text-subtle-foreground">
            3–50 个字母、数字或连字符；保存后作为模型可见的类型名。
          </p>
        </label>

        <div className="flex flex-col gap-1.5">
          <DetailFieldLabel>颜色标记</DetailFieldLabel>
          <div
            role="radiogroup"
            aria-label="颜色标记"
            className="flex items-center gap-1 rounded-lg border border-border bg-muted p-1"
          >
            {SUBAGENT_COLORS.map((option) => {
              const active = color === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={option.label}
                  title={option.label}
                  onClick={() => setColor(option.id)}
                  className={cn(
                    "grid size-6 cursor-pointer place-items-center rounded-md outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "ring-2 ring-primary ring-offset-1 ring-offset-sidebar"
                      : "hover:bg-accent"
                  )}
                >
                  <span
                    className="size-3.5 rounded-full"
                    style={{ backgroundColor: option.hex }}
                  />
                </button>
              )
            })}
          </div>
          <div className="flex items-center gap-1.5 text-caption text-subtle-foreground">
            <SubagentAvatar name={name || "agent"} color={color} size="xs" />
            预览
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <DetailFieldLabel>模型</DetailFieldLabel>
          <SubagentModelFields
            rule={modelRule}
            onChange={setModelRule}
            showLabels={false}
          />
          <DetailFieldError>
            {submitAttempted ? errors.model : undefined}
          </DetailFieldError>
          <p className="text-caption leading-relaxed text-subtle-foreground">
            「继承默认」使用发起委派那一轮的会话模型；思考档位空 = 跟随会话。
          </p>
        </div>
      </div>

      <label className="flex min-w-0 flex-col gap-1.5">
        <DetailFieldLabel required>描述</DetailFieldLabel>
        <Input
          value={description}
          placeholder="展示给模型的简短说明"
          maxLength={SUBAGENT_DESCRIPTION_MAX}
          aria-invalid={submitAttempted && Boolean(errors.description)}
          onChange={(event) => setDescription(event.target.value)}
        />
        <DetailFieldError>
          {submitAttempted ? errors.description : undefined}
        </DetailFieldError>
      </label>

      <div className="flex min-w-0 flex-col gap-2">
        <DetailFieldLabel>可用工具</DetailFieldLabel>
        <div className="flex flex-wrap items-center gap-2">
          <PopoverSelect
            value={toolsMode}
            options={[
              {
                value: "all",
                label: "默认所有权限",
                desc: "继承全部可委派工具（写入 / 命令仍受权限与审批约束）",
              },
              {
                value: "custom",
                label: "自定义可用工具",
                desc: "只允许勾选的工具进入子代理工具面",
              },
            ]}
            onChange={(value) => {
              setToolsMode(value)
              if (value === "custom" && selectedTools.length === 0) {
                setSelectedTools(catalogNames)
              }
            }}
            triggerClassName="w-[14rem]"
          />
          <span className="min-w-0 text-caption leading-relaxed text-subtle-foreground">
            控制该子代理可以调用的工具范围。
          </span>
        </div>
        {toolsMode === "custom" ? (
          <div className="rounded-xl border border-border bg-muted p-1">
            <div className="grid max-h-72 grid-cols-1 gap-0.5 overflow-y-auto sm:grid-cols-2 @min-[52rem]:grid-cols-3">
              {catalog.tools.map((tool) => (
                <ToolCheckbox
                  key={tool.name}
                  tool={tool}
                  checked={selectedTools.includes(tool.name)}
                  onToggle={() => toggleTool(tool.name)}
                />
              ))}
            </div>
          </div>
        ) : null}
        <DetailFieldError>
          {submitAttempted ? errors.tools : undefined}
        </DetailFieldError>
        {preservedTools.length > 0 ? (
          <p className="text-caption leading-relaxed text-subtle-foreground">
            另有 {preservedTools.length} 个目录外历史工具（
            {preservedTools.join("、")}
            ）会原样保留。
          </p>
        ) : null}
      </div>

      <label className="flex min-w-0 flex-col gap-1.5">
        <DetailFieldLabel required>系统提示词</DetailFieldLabel>
        <Textarea
          value={prompt}
          rows={5}
          maxLength={SUBAGENT_PROMPT_MAX}
          placeholder="描述这个子代理的角色、边界和规则…"
          aria-invalid={submitAttempted && Boolean(errors.prompt)}
          onChange={(event) => setPrompt(event.target.value)}
          className="max-h-64 min-h-24 resize-y"
        />
        <div className="flex items-center justify-between gap-3">
          <DetailFieldError>
            {submitAttempted ? errors.prompt : undefined}
          </DetailFieldError>
          <span className="ml-auto shrink-0 text-caption tabular-nums text-subtle-foreground">
            {prompt.length} / {SUBAGENT_PROMPT_MAX}
          </span>
        </div>
      </label>
    </SettingsDetailPage>
  )
}
