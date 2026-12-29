/**
 * 子代理「模型 + 思考档位」组合控件（内置行内与自定义编辑器共用）。
 *
 * 语义与后端 `resolve_profile_model` 对齐：
 * - 模型空 = 继承默认（跟随发起委派那一轮的会话模型）；
 * - 思考档位空 = 跟随会话档位；非空必须是所选模型 `reasoningLevels` 内的值；
 * - 换模型时旧档位不在新档位表内 → 归一为空（不静默保留失效值）。
 */
import { PopoverSelect } from "@/components/popover-select"
import { ModelSelect } from "@/components/settings/knowledge/shared"
import { thinkingLabel } from "@/lib/format"
import { normalizeReasoningLevel } from "@/lib/model-reasoning"
import type { SubagentModelRule } from "@/lib/types"
import { useWorkbench } from "@/lib/store"

export function SubagentModelFields({
  rule,
  onChange,
  showLabels = true,
  disabled = false,
  inheritLabel = "继承默认",
  modelClassName,
  thinkingClassName,
}: {
  rule: SubagentModelRule | null
  onChange: (rule: SubagentModelRule | null) => void
  showLabels?: boolean
  disabled?: boolean
  /** 模型空值文案：编辑器用「继承默认」，内置类型行用「跟随会话」 */
  inheritLabel?: string
  modelClassName?: string
  thinkingClassName?: string
}) {
  const { providers } = useWorkbench()
  const modelId = rule?.modelId ?? null
  const found = modelId
    ? providers
        .flatMap((provider) => provider.models)
        .find((model) => model.id === modelId)
    : undefined
  const levels = found?.reasoningLevels ?? []
  // 空串 = 跟随会话；旧 auto / 换模型后的失效档位归一为「跟随会话」
  const rawThinking = rule?.thinking?.trim() ?? ""
  const thinking =
    rawThinking && rawThinking !== "auto"
      ? normalizeReasoningLevel(levels, rawThinking)
      : ""

  const handleModelChange = (nextModelId: string | null) => {
    if (!nextModelId) {
      onChange(null)
      return
    }
    const next = providers
      .flatMap((provider) => provider.models)
      .find((model) => model.id === nextModelId)
    const nextLevels = next?.reasoningLevels ?? []
    const keep = rule?.thinking && nextLevels.includes(rule.thinking)
    onChange({ modelId: nextModelId, thinking: keep ? rule!.thinking : "" })
  }

  return (
    <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2">
      <div className={modelClassName ?? "flex min-w-[12rem] flex-1 flex-col gap-1.5"}>
        {showLabels ? (
          <span className="text-caption font-medium text-muted-foreground">模型</span>
        ) : null}
        <ModelSelect
          categories={["llm", "vlm"]}
          modelId={modelId}
          className="w-full"
          onChange={handleModelChange}
          noneLabel={inheritLabel}
        />
      </div>
      <div className={thinkingClassName ?? "flex w-[11rem] shrink-0 flex-col gap-1.5"}>
        {showLabels ? (
          <span className="text-caption font-medium text-muted-foreground">思考档位</span>
        ) : null}
        <PopoverSelect
          value={thinking}
          options={[
            {
              value: "",
              label: "跟随会话",
              desc: modelId
                ? "使用会话当前的思考档位（按模型档位归一）"
                : "继承默认模型时跟随会话模型与档位",
            },
            ...levels.map((level) => ({
              value: level,
              label: thinkingLabel(level) || level,
              desc: level,
            })),
          ]}
          onChange={(value) => {
            if (!modelId) {
              return
            }
            onChange({ modelId, thinking: value })
          }}
          disabled={disabled || !modelId}
          triggerClassName="w-full"
          ariaLabel="思考档位"
        />
      </div>
    </div>
  )
}
