/**
 * 设置 → 扩展管理 → 子代理（B-07 扩展：自定义子智能体）。
 *
 * 列表页参考 ZCode `settings/SubagentsSection.tsx`：
 * - 能力开关（关闭后 agent / send_to_subagent 从工具面移除）；
 * - 「已安装」自定义子代理（新建 / 编辑 / 删除 / 搜索）与「内置子智能体」
 *   （general-purpose / explore，仅可调模型与思考档位）；
 * - 聊天里的身份色在列表中预览，保存后摘要行 / 胶囊 / 右侧面板同步。
 *
 * 数据：kv `fangcun-subagents` v3（SQLite kv 表），后端每次启动子代理时现读。
 * 工具候选与内置信息来自 `subagent_catalog` IPC（与运行时白名单同一事实源）。
 */
import * as React from "react"
import {
  Bot,
  Clock,
  Cpu,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Workflow,
} from "lucide-react"

import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Switch } from "@workspace/ui/components/switch"
import { ScopeChip, scrollSettingsToTop } from "@/components/settings/detail-page"
import { ConfirmDialog } from "@/components/settings/knowledge/shared"
import { SubagentAvatar } from "@/components/subagent-avatar"
import { useToast } from "@/components/toast"
import { useLocalStateWith } from "@/lib/local-store"
import {
  MAX_CUSTOM_AGENTS,
  SUBAGENTS_SETTINGS_KEY,
  loadSubagentSettings,
  subagentToolsLabel,
} from "@/lib/subagent-agents"
import {
  useSubagentCatalog,
  type SubagentBuiltinInfo,
} from "@/lib/subagent-catalog"
import { useWorkbench } from "@/lib/store"
import { kvSet } from "@/lib/tauri"
import type {
  Provider,
  SubagentAgent,
  SubagentModelRule,
  SubagentSettings,
} from "@/lib/types"
import { SubagentEditor } from "./subagent-editor"
import { SubagentModelFields } from "./subagent-model-fields"
import { GroupTitle, PanelTitle } from "../settings-page"

/** kv 键（与 Rust `subagent::CONFIG_KEY` 一致）：后端每次启动子代理时现读 */
export { SUBAGENTS_SETTINGS_KEY, loadSubagentSettings }

/** 内置类型展示名（类型 id 仍为小写 explore，保持工具入参兼容） */
function builtinDisplayName(name: string): string {
  return name === "explore" ? "Explore" : name
}

/** 模型展示名（自定义行的 badge；失效时提示修复） */
function modelLabelOf(providers: Provider[], modelId: string | undefined): string {
  if (!modelId) {
    return "继承默认"
  }
  for (const provider of providers) {
    for (const model of provider.models) {
      if (model.id === modelId) {
        // 与后端解析同口径：供应商 / 模型都需启用且为生成类，否则委派会报错
        const usable =
          provider.enabled &&
          model.enabled &&
          (model.category === "llm" || model.category === "vlm")
        return usable ? model.modelId : "模型已失效"
      }
    }
  }
  return "模型已失效"
}

function SectionHeader({
  title,
  count,
  children,
}: {
  title: string
  count: number
  children?: React.ReactNode
}) {
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-title-sm font-bold text-foreground">
        {title}
        <span className="ml-1.5 text-caption font-medium text-subtle-foreground">{count} 项</span>
      </h2>
      <div className="flex items-center gap-2">{children}</div>
    </div>
  )
}

/** 内置子代理行：身份色 + 名称 + 工具 badge + 描述 + 行内模型 / 档位（即改即存） */
function BuiltinRow({
  info,
  rule,
  onChange,
}: {
  info: SubagentBuiltinInfo
  rule: SubagentModelRule | undefined
  onChange: (rule: SubagentModelRule | null) => void
}) {
  return (
    <div className="flex flex-wrap items-start gap-3 px-4 py-3">
      <SubagentAvatar name={info.name} color={info.color} size="md" className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-body-sm font-semibold text-foreground">
            {builtinDisplayName(info.name)}
          </span>
          <Badge>{subagentToolsLabel(info.tools)}</Badge>
          {info.readOnly ? <Badge variant="info">只读</Badge> : null}
        </div>
        <p className="mt-0.5 text-caption leading-relaxed text-subtle-foreground">{info.description}</p>
      </div>
      <div className="w-full shrink-0 @min-[52rem]:w-[27rem]">
        <SubagentModelFields
          rule={rule ?? null}
          onChange={onChange}
          showLabels={false}
          inheritLabel="跟随会话"
        />
      </div>
    </div>
  )
}

/** 已安装行：整行点击进入编辑；右侧删除（不触发编辑） */
function InstalledRow({
  agent,
  modelLabel,
  onEdit,
  onDelete,
}: {
  agent: SubagentAgent
  modelLabel: string
  onEdit: () => void
  onDelete: () => void
}) {
  return (
    <div className="group flex items-center gap-2 px-3 py-2 transition-colors hover:bg-accent">
      <button
        type="button"
        onClick={onEdit}
        className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 rounded-md px-1 py-1 text-left outline-none focus-visible:bg-accent"
      >
        <SubagentAvatar name={agent.name} color={agent.color} size="md" className="mt-0.5" />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="truncate text-body-sm font-semibold text-foreground">
              {agent.name}
            </span>
            <Badge>{subagentToolsLabel(agent.tools)}</Badge>
            <Badge variant={modelLabel === "模型已失效" ? "danger" : "default"}>
              {modelLabel}
            </Badge>
          </span>
          <span className="mt-0.5 block text-caption leading-relaxed text-subtle-foreground">
            {agent.description}
          </span>
        </span>
      </button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`删除子代理 ${agent.name}`}
        title="删除"
        onClick={onDelete}
        className="shrink-0 text-subtle-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
      >
        <Trash2 className="size-3.5" />
      </Button>
    </div>
  )
}

/** 设置页「子代理」面板（B-07）：列表 ↔ 新建/编辑两个视图。 */
export function SubagentsPanel() {
  const [settings, setSettings] = useLocalStateWith<SubagentSettings>(
    SUBAGENTS_SETTINGS_KEY,
    loadSubagentSettings
  )
  const { providers } = useWorkbench()
  const { catalog, error: catalogError, reload } = useSubagentCatalog()
  const { toast } = useToast()
  const [query, setQuery] = React.useState("")
  const [editor, setEditor] = React.useState<{ agent: SubagentAgent | null } | null>(null)
  const [deleteTarget, setDeleteTarget] = React.useState<SubagentAgent | null>(null)

  const updateRule = React.useCallback(
    (key: string, rule: SubagentModelRule | null) => {
      setSettings((prev) => {
        const models = { ...prev.models }
        if (rule) {
          models[key] = rule
        } else {
          delete models[key]
        }
        return { ...prev, models }
      })
    },
    [setSettings]
  )

  /** 显式落库：保存 / 删除是提交动作，不依赖 hook 的 250ms debounce */
  const persist = React.useCallback(
    async (next: SubagentSettings) => {
      await kvSet(SUBAGENTS_SETTINGS_KEY, JSON.stringify(next))
      setSettings(next)
    },
    [setSettings]
  )

  /** 返回列表并复位滚动（保存 / 删除 / 取消共用） */
  const closeEditor = React.useCallback(() => {
    scrollSettingsToTop()
    setEditor(null)
  }, [])

  const handleSave = React.useCallback(
    async (agent: SubagentAgent, model: SubagentModelRule | null) => {
      if (!editor) {
        return
      }
      const isNew = editor.agent === null
      if (isNew && settings.agents.length >= MAX_CUSTOM_AGENTS) {
        throw new Error(`最多只能创建 ${MAX_CUSTOM_AGENTS} 个自定义子代理`)
      }
      const agents = isNew
        ? [...settings.agents, agent]
        : settings.agents.map((item) => (item.id === agent.id ? agent : item))
      const models = { ...settings.models }
      if (model) {
        models[agent.id] = model
      } else {
        delete models[agent.id]
      }
      await persist({ ...settings, agents, models })
      closeEditor()
    },
    [closeEditor, editor, persist, settings]
  )

  const handleDelete = React.useCallback(async () => {
    if (!deleteTarget) {
      return
    }
    const models = { ...settings.models }
    delete models[deleteTarget.id]
    try {
      await persist({
        ...settings,
        agents: settings.agents.filter((item) => item.id !== deleteTarget.id),
        models,
      })
      toast("success", "已删除子代理", deleteTarget.name)
      closeEditor()
    } catch (error) {
      toast(
        "danger",
        "删除失败",
        error instanceof Error ? error.message : String(error)
      )
    } finally {
      setDeleteTarget(null)
    }
  }, [closeEditor, deleteTarget, persist, settings, toast])

  if (editor) {
    const initial = editor.agent
    return (
      <>
        <SubagentEditor
          initial={initial}
          initialModel={initial ? settings.models[initial.id] ?? null : null}
          existing={settings.agents}
          catalog={catalog ?? { tools: [], builtin: [] }}
          onSave={handleSave}
          onCancel={closeEditor}
          onDelete={initial ? () => setDeleteTarget(initial) : undefined}
        />
        {deleteTarget ? (
          <ConfirmDialog
            title="删除子代理"
            message={`确认删除子代理「${deleteTarget.name}」？其模型规则会一并删除，正在运行的子代理不受影响。`}
            onConfirm={() => void handleDelete()}
            onClose={() => setDeleteTarget(null)}
          />
        ) : null}
      </>
    )
  }

  const normalizedQuery = query.trim().toLowerCase()
  const matches = (parts: Array<string | null | undefined>) =>
    parts.filter(Boolean).join(" ").toLowerCase().includes(normalizedQuery)
  const customAgents = settings.agents.filter(
    (agent) =>
      !normalizedQuery ||
      matches([agent.name, agent.description, agent.tools?.join(" ")])
  )
  const builtinAgents = (catalog?.builtin ?? []).filter(
    (info) =>
      !normalizedQuery ||
      matches([info.name, info.description, info.tools?.join(" ")])
  )
  const total = customAgents.length + builtinAgents.length
  const searching = Boolean(normalizedQuery)

  return (
    <>
      <PanelTitle
        title="子代理"
        desc="让主智能体把可并行的调研、检索、实现工作委派给后台子代理：子代理总在后台运行，完成后把报告交回主智能体汇总。你可以在下面创建按角色 / 工具 / 系统提示词定制的子代理。"
      />

      <GroupTitle title="能力开关" />
      <div className="lite overflow-hidden rounded-xl">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-4">
          <div className="min-w-[10rem] flex-1">
            <p className="flex items-center gap-1.5 text-body-sm font-semibold text-foreground">
              <Bot className="size-4 text-muted-foreground" />
              启用子代理
            </p>
            <p className="mt-1 text-body-sm leading-relaxed text-subtle-foreground">
              开启后模型可使用 agent（启动后台子代理）与 send_to_subagent（续接）；
              关闭后两个工具与所有自定义类型都从工具面移除，运行中的子代理不受影响。
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              checked={settings.enabled}
              onCheckedChange={(checked) => {
                const next = { ...settings, enabled: checked }
                // 能力开关是全局提交动作：先乐观更新，再立即落库（不等 debounce）
                setSettings(next)
                void kvSet(SUBAGENTS_SETTINGS_KEY, JSON.stringify(next)).catch(
                  (error: unknown) => {
                    // 落库失败回滚开关，避免界面与实际工具面不一致
                    setSettings(settings)
                    toast(
                      "danger",
                      "保存开关失败",
                      error instanceof Error ? error.message : String(error)
                    )
                  }
                )
              }}
              aria-label="启用子代理"
            />
          </div>
        </div>
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <ScopeChip />
        <div className="h-4 w-px bg-border" aria-hidden="true" />
        <span className="inline-flex items-baseline gap-1.5 text-body-sm font-semibold text-foreground">
          子代理
          <span className="text-caption font-medium text-subtle-foreground">{total}</span>
        </span>
        <div className="relative ml-auto w-full max-w-64">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-subtle-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索子代理…"
            aria-label="搜索子代理"
            className="pl-8"
          />
        </div>
      </div>

      {catalogError ? (
        <div className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-status-danger/30 bg-status-danger/10 px-4 py-3">
          <p className="min-w-0 text-caption leading-relaxed text-status-danger">
            读取子代理目录失败：{catalogError}
          </p>
          <Button type="button" variant="secondary" size="sm" onClick={reload}>
            <RefreshCw className="size-3.5" />
            重试
          </Button>
        </div>
      ) : !catalog ? (
        <div className="mt-4 rounded-xl border border-border bg-muted px-4 py-6 text-center text-caption text-subtle-foreground">
          正在读取子代理目录…
        </div>
      ) : searching && total === 0 ? (
        <div className="mt-4 rounded-xl border border-dashed border-border px-4 py-10 text-center">
          <p className="text-body-sm font-semibold text-foreground">
            没有匹配的子代理
          </p>
          <p className="mt-1 text-caption text-subtle-foreground">
            换个关键词，或清空搜索查看全部。
          </p>
        </div>
      ) : (
        <>
          {searching && customAgents.length === 0 ? null : (
            <section className="mt-6">
              <SectionHeader title="已安装" count={customAgents.length}>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setEditor({ agent: null })}
                  disabled={settings.agents.length >= MAX_CUSTOM_AGENTS}
                >
                  <Plus className="size-3.5" />
                  新建
                </Button>
              </SectionHeader>
              {customAgents.length > 0 ? (
                <div className="lite overflow-hidden rounded-xl">
                  {customAgents.map((agent, index) => (
                    <div key={agent.id}>
                      {index > 0 ? <div className="h-px bg-border/60" aria-hidden="true" /> : null}
                      <InstalledRow
                        agent={agent}
                        modelLabel={modelLabelOf(providers, settings.models[agent.id]?.modelId)}
                        onEdit={() => setEditor({ agent })}
                        onDelete={() => setDeleteTarget(agent)}
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border px-5 py-9 text-center">
                  <SubagentAvatar
                    name="agent"
                    color="yellow"
                    size="lg"
                    className="mb-1 opacity-80"
                  />
                  <p className="text-body-sm font-semibold text-foreground">
                    还没有自定义子代理
                  </p>
                  <p className="max-w-[26rem] text-caption leading-relaxed text-subtle-foreground">
                    填写子代理名称、工具和系统提示词，保存后返回列表。
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    className="mt-1"
                    onClick={() => setEditor({ agent: null })}
                  >
                    <Plus className="size-3.5" />
                    新建
                  </Button>
                </div>
              )}
            </section>
          )}

          {searching && builtinAgents.length === 0 ? null : (
            <section className="mt-7">
              <SectionHeader title="内置子智能体" count={builtinAgents.length} />
              <div className="lite overflow-hidden rounded-xl">
                {builtinAgents.map((info, index) => (
                  <div key={info.name}>
                    {index > 0 ? <div className="h-px bg-border/60" aria-hidden="true" /> : null}
                    <BuiltinRow
                      info={info}
                      rule={settings.models[info.name]}
                      onChange={(rule) => updateRule(info.name, rule)}
                    />
                  </div>
                ))}
              </div>
              <p className="mt-2 text-caption leading-relaxed text-subtle-foreground">
                内置类型决定工具面与纪律段；模型 / 思考档位缺省跟随会话。配置的模型被删除或
                停用时，对应类型的委派会明确报错，而不是悄悄换模型。
              </p>
            </section>
          )}

          <div className="mb-2 mt-8">
            <h2 className="flex items-center gap-1.5 text-title-sm font-bold text-foreground">
              <Workflow className="size-4 text-muted-foreground" />
              运行约定
            </h2>
          </div>
          <ul className="grid grid-cols-1 items-start gap-2 @min-[64rem]:grid-cols-3">
            <li className="lite flex min-w-0 gap-3 rounded-xl px-4 py-3">
              <Clock className="mt-0.5 size-4 shrink-0 text-subtle-foreground" />
              <div className="min-w-0 text-body-sm leading-relaxed text-muted-foreground">
                <p className="font-semibold text-foreground">总在后台，完成即通知</p>
                <p className="mt-0.5 text-subtle-foreground">
                  子代理启动后主智能体立即拿到回执继续手头工作；子代理结束后报告以完成通知
                  注入主智能体的下一轮，由它汇总。同一会话最多 4 个、全局最多 8 个并行。
                </p>
              </div>
            </li>
            <li className="lite flex min-w-0 gap-3 rounded-xl px-4 py-3">
              <ShieldCheck className="mt-0.5 size-4 shrink-0 text-subtle-foreground" />
              <div className="min-w-0 text-body-sm leading-relaxed text-muted-foreground">
                <p className="font-semibold text-foreground">审批透传到本会话</p>
                <p className="mt-0.5 text-subtle-foreground">
                  子代理继承会话的权限模式；写文件 / 命令等需要确认的操作会出现在主会话里并
                  标注来源子代理。自定义工具白名单只收窄工具面，不放宽审批。
                </p>
              </div>
            </li>
            <li className="lite flex min-w-0 gap-3 rounded-xl px-4 py-3">
              <Cpu className="mt-0.5 size-4 shrink-0 text-subtle-foreground" />
              <div className="min-w-0 text-body-sm leading-relaxed text-muted-foreground">
                <p className="font-semibold text-foreground">类型与边界</p>
                <p className="mt-0.5 text-subtle-foreground">
                  内置 general-purpose / explore，加上你创建的自定义子代理。子代理不能再启动
                  子代理，也不进入计划模式；系统提示词只补充角色与规则，不覆盖权限与安全约束。
                </p>
              </div>
            </li>
          </ul>
        </>
      )}

      {deleteTarget ? (
        <ConfirmDialog
          title="删除子代理"
          message={`确认删除子代理「${deleteTarget.name}」？其模型规则会一并删除，正在运行的子代理不受影响。`}
          onConfirm={() => void handleDelete()}
          onClose={() => setDeleteTarget(null)}
        />
      ) : null}
    </>
  )
}
