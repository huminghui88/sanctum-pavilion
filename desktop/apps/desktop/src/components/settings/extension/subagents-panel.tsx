import { Bot, Clock, Cpu, ShieldCheck, Workflow } from "lucide-react"
import { useMemo } from "react"

import { Switch } from "@workspace/ui/components/switch"
import { PopoverSelect } from "@/components/popover-select"
import { ModelSelect } from "@/components/settings/knowledge/shared"
import { useLocalStateWith } from "@/lib/local-store"
import { normalizeReasoningLevel } from "@/lib/model-reasoning"
import { thinkingLabel } from "@/lib/format"
import { useWorkbench } from "@/lib/store"
import {
  type SubagentModelRule,
  type SubagentSettings,
} from "@/lib/types"
import { GroupTitle, PanelTitle } from "../settings-page"

/** kv 键（与 Rust `subagent::CONFIG_KEY` 一致）：后端每次启动子代理时现读，改动即时生效 */
export const SUBAGENTS_SETTINGS_KEY = "fangcun-subagents"

/** 与 Rust `load_config` 同口径：无数据 / 坏值默认开启；v1（无 models）兼容为空规则 */
export function loadSubagentSettings(stored: unknown): SubagentSettings {
  if (!stored || typeof stored !== "object") {
    return { version: 2, enabled: true, models: {} }
  }
  const obj = stored as Record<string, unknown>
  const rawModels = obj.models
  const models: Record<string, SubagentModelRule> = {}
  if (rawModels && typeof rawModels === "object") {
    for (const [key, value] of Object.entries(rawModels as Record<string, unknown>)) {
      if (!value || typeof value !== "object") {
        continue
      }
      const rule = value as Record<string, unknown>
      if (typeof rule.modelId === "string" && rule.modelId) {
        models[key] = {
          modelId: rule.modelId,
          thinking: typeof rule.thinking === "string" ? rule.thinking : "",
        }
      }
    }
  }
  return { version: 2, enabled: obj.enabled !== false, models }
}

/** 可配置专属模型的子代理类型（内建两种；key 与 Rust `model_key` 一致） */
type SubagentTypeRow = {
  key: string
  name: string
  desc: string
}

/** 设置页「子代理」面板（B-07）：能力开关 + 类型专属模型。关闭后 agent /
 *  send_to_subagent 从工具面移除；专属模型按类型生效，缺省跟随会话模型。 */
export function SubagentsPanel() {
  const [settings, setSettings] = useLocalStateWith<SubagentSettings>(
    SUBAGENTS_SETTINGS_KEY,
    loadSubagentSettings,
  )
  const { providers } = useWorkbench()

  const typeRows = useMemo<SubagentTypeRow[]>(
    () => [
      {
        key: "general-purpose",
        name: "general-purpose",
        desc: "通用子代理：继承当前会话工具面（计划与递归启动除外），适合多步调研、跨文件分析与执行类子任务",
      },
      {
        key: "explore",
        name: "explore",
        desc: "只读探索：快速检索文件 / 代码 / 知识库与联网查询，绝不写入或执行有副作用的命令",
      },
    ],
    [],
  )

  const updateRule = (key: string, rule: SubagentModelRule | null) => {
    setSettings((prev) => {
      const models = { ...prev.models }
      if (rule) {
        models[key] = rule
      } else {
        delete models[key]
      }
      return { ...prev, models }
    })
  }

  return (
    <>
      <PanelTitle
        title="子代理"
        desc="让主智能体把可并行的调研、检索、实现工作委派给后台子代理：子代理总在后台运行，完成后把报告交回主智能体汇总。关闭后模型不再拥有委派能力。"
      />

      <GroupTitle title="能力开关" />
      <div className="lite overflow-hidden rounded-xl">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-4">
          <div className="min-w-[10rem] flex-1">
            <p className="flex items-center gap-1.5 text-body-sm font-semibold text-text-1">
              <Bot className="size-4 text-text-2" />
              启用子代理
            </p>
            <p className="mt-1 text-body-sm leading-relaxed text-text-3">
              开启后模型可使用 agent（启动后台子代理）与 send_to_subagent（续接）；
              关闭后两个工具都从工具面移除，运行中的子代理不受影响。
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              checked={settings.enabled}
              onCheckedChange={(checked) =>
                setSettings((prev) => ({ ...prev, enabled: checked }))
              }
              aria-label="启用子代理"
            />
          </div>
        </div>
      </div>

      <div className="mb-2 mt-7">
        <h2 className="flex items-center gap-1.5 text-title-sm font-bold text-text-1">
          <Cpu className="size-4 text-text-2" />
          类型专属模型
        </h2>
        <p className="mt-1 text-caption leading-relaxed text-text-3">
          为每个子代理类型指定运行模型与思考档位；默认「跟随会话」（使用发起委派那一轮的模型）。
          配置的模型被删除或停用时，对应类型的委派会明确报错而不是悄悄换模型。
        </p>
      </div>
      <div className="grid grid-cols-1 gap-2 @min-[64rem]:grid-cols-2">
        {typeRows.map((row) => {
          const rule = settings.models[row.key]
          const found = rule
            ? providers.flatMap((provider) => provider.models).find((model) => model.id === rule.modelId)
            : undefined
          const levels = found?.reasoningLevels ?? []
          // 空串 = 跟随会话；旧 auto / 换模型后的失效档位归一为新模型最高档
          const rawThinking = rule?.thinking?.trim() ?? ""
          const thinking =
            rawThinking && rawThinking !== "auto"
              ? normalizeReasoningLevel(levels, rawThinking)
              : ""
          return (
            <div key={row.key} className="lite flex min-w-0 flex-col gap-3 rounded-xl px-5 py-4">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="text-body-sm font-semibold text-text-1">{row.name}</span>
                <span className="text-caption leading-relaxed text-text-3">{row.desc}</span>
              </div>
              <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
                <div className="flex min-w-[14rem] flex-1 flex-col gap-1.5">
                  <span className="text-caption font-medium text-text-2">模型</span>
                  <ModelSelect
                    categories={["llm", "vlm"]}
                    modelId={rule?.modelId ?? null}
                    className="w-full"
                    onChange={(modelId) => {
                      if (!modelId) {
                        updateRule(row.key, null)
                        return
                      }
                      // 换模型时旧档位若不在新模型档位表则归一为「跟随会话」
                      const next = providers
                        .flatMap((provider) => provider.models)
                        .find((model) => model.id === modelId)
                      const levels = next?.reasoningLevels ?? []
                      const keep =
                        rule?.thinking && levels.includes(rule.thinking)
                      updateRule(row.key, { modelId, thinking: keep ? rule!.thinking : "" })
                    }}
                    noneLabel="跟随会话"
                  />
                </div>
                <div className="flex w-[12rem] shrink-0 flex-col gap-1.5">
                  <span className="text-caption font-medium text-text-2">思考档位</span>
                  <PopoverSelect
                    value={thinking}
                    options={[
                      {
                        value: "",
                        label: "跟随会话",
                        desc: "使用会话当前的思考档位（按模型档位归一）",
                      },
                      ...levels.map((level) => ({
                        value: level,
                        label: thinkingLabel(level) || level,
                        desc: level,
                      })),
                    ]}
                    onChange={(value) => {
                      if (!rule) {
                        return
                      }
                      updateRule(row.key, {
                        modelId: rule.modelId,
                        thinking: value,
                      })
                    }}
                    triggerClassName="w-full"
                  />
                  {levels.length === 0 ? (
                    <p className="text-caption leading-relaxed text-text-3">
                      {found
                        ? "该模型未配置推理档位。"
                        : "未配置专属模型时使用会话模型与档位。"}
                    </p>
                  ) : null}
                </div>
              </div>
            </div>
          )
        })}
      </div>

      <div className="mb-2 mt-7">
        <h2 className="flex items-center gap-1.5 text-title-sm font-bold text-text-1">
          <Workflow className="size-4 text-text-2" />
          运行约定
        </h2>
      </div>
      <ul className="grid grid-cols-1 items-start gap-2 @min-[64rem]:grid-cols-3">
        <li className="lite flex min-w-0 gap-3 rounded-xl px-4 py-3">
          <Clock className="mt-0.5 size-4 shrink-0 text-text-3" />
          <div className="min-w-0 text-body-sm leading-relaxed text-text-2">
            <p className="font-semibold text-text-1">总在后台，完成即通知</p>
            <p className="mt-0.5 text-text-3">
              子代理启动后主智能体立即拿到回执继续手头工作；子代理结束后报告以完成通知
              注入主智能体的下一轮，由它汇总。同一会话最多 4 个、全局最多 8 个并行。
            </p>
          </div>
        </li>
        <li className="lite flex min-w-0 gap-3 rounded-xl px-4 py-3">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-text-3" />
          <div className="min-w-0 text-body-sm leading-relaxed text-text-2">
            <p className="font-semibold text-text-1">审批透传到本会话</p>
            <p className="mt-0.5 text-text-3">
              子代理继承会话的权限模式；需要确认的写文件 / 命令会出现在主会话里并标注
              来源子代理，允许与拒绝都作用于该子代理的当前操作。
            </p>
          </div>
        </li>
        <li className="lite flex min-w-0 gap-3 rounded-xl px-4 py-3">
          <Bot className="mt-0.5 size-4 shrink-0 text-text-3" />
          <div className="min-w-0 text-body-sm leading-relaxed text-text-2">
            <p className="font-semibold text-text-1">可用类型</p>
            <p className="mt-0.5 text-text-3">
              general-purpose（全部工具）与 explore（只读检索）两种内建类型。
              子代理不能再启动子代理，也不进入计划模式。
            </p>
          </div>
        </li>
      </ul>
    </>
  )
}
