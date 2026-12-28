import { useMemo, useState } from "react"
import { cn } from "cn"
import {
  ArrowLeft,
  Box,
  Brain,
  ChevronDown,
  ChevronRight,
  Search,
  Settings2,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Badge } from "@workspace/ui/components/badge"
import { CheckIcon } from "@workspace/ui/components/check-icon"
import { Input } from "@workspace/ui/components/input"
import {
  Popover,
  PopoverContent,
  PopoverItem,
  PopoverSeparator,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { thinkingLabel } from "@/lib/format"
import {
  isNoThinkLevel,
  normalizeReasoningLevel,
} from "@/lib/model-reasoning"
import { useSelectedModel, useWorkbench } from "@/lib/store"
import { isGenerativeModel, supportsImageInput } from "@/lib/types"

/** Composer 底行的模型选择 chip（两级面板：供应商 → 模型 + 思考强度） */
export function ModelPicker() {
  const { providers, composer, setComposer, openSettings } = useWorkbench()
  const { model } = useSelectedModel()
  // 展示值同样归一：模型档位表被编辑后，composer 里的旧档位不直接暴露在触发条上
  const activeThinking = model
    ? normalizeReasoningLevel(model.reasoningLevels, composer.thinking)
    : ""
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<{ type: "providers" } | {
    type: "models"
    providerId: string
  }>({ type: "providers" })

  const close = () => {
    setOpen(false)
    // 延迟复位视图，避免关闭动画中内容跳变
    setTimeout(() => setView({ type: "providers" }), 200)
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) {
          close()
        }
      }}
    >
      <PopoverTrigger
        className="group/chip flex h-7 min-w-0 max-w-[min(15rem,100%)] cursor-pointer items-center gap-1.5 rounded-md px-2 text-label font-medium text-muted-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground"
        aria-label="选择模型"
        title={
          model
            ? `模型：${model.modelId}${activeThinking ? ` · ${thinkingLabel(activeThinking)}` : ""}`
            : "选择模型"
        }
      >
        <span
          className="size-2 shrink-0 rounded-full"
          style={{
            background:
              providers.find((item) => item.id === composer.providerId)?.color ??
              "var(--subtle-foreground)",
          }}
        />
        <span className="min-w-0 truncate @max-[36rem]:hidden">
          {model ? model.modelId : "选择模型"}
        </span>
        {/* 窄容器：模型名 / 思考档位收成纯图标（悬浮提示仍给完整信息） */}
        <Box className="hidden size-3.5 shrink-0 @max-[36rem]:block" />
        {activeThinking ? (
          <span className="shrink-0 text-subtle-foreground @max-[36rem]:hidden">
            {thinkingLabel(activeThinking)}
          </span>
        ) : null}
        <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground transition-transform duration-(--duration-fast) ease-spring group-data-[state=open]/chip:rotate-180 @max-[36rem]:hidden" />
      </PopoverTrigger>
      <PopoverContent className="w-80" side="top" align="end">
        {view.type === "providers" ? (
          <ProviderList
            onPick={(providerId) => setView({ type: "models", providerId })}
            onManage={() => {
              close()
              openSettings("models")
            }}
          />
        ) : (
          <ModelList
            providerId={view.providerId}
            onBack={() => setView({ type: "providers" })}
            onDone={close}
            onSelect={(modelId, thinking) =>
              setComposer({
                providerId: view.providerId,
                modelId,
                thinking,
              })
            }
            draftModelId={composer.providerId === view.providerId ? composer.modelId : null}
            draftThinking={composer.thinking}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}

function ProviderList({
  onPick,
  onManage,
}: {
  onPick: (providerId: string) => void
  onManage: () => void
}) {
  const { providers, composer } = useWorkbench()

  // 聊天选择只关心生成类模型：供应商需存在已启用的 LLM/VLM 才展示
  const usable = providers.filter(
    (provider) =>
      provider.enabled &&
      provider.models.some((model) => model.enabled && isGenerativeModel(model))
  )

  return (
    <div className="flex flex-col gap-0.5">
      {/* 供应商数量不可控：列表区限高内滚，弹层自然高度有上限（避免超出可用空间后的定位偏移） */}
      <div className="max-h-[13rem] min-h-0 overflow-y-auto">
        {usable.map((provider) => {
          const active = provider.id === composer.providerId
          return (
            <PopoverItem key={provider.id} active={active} onClick={() => onPick(provider.id)}>
              <span
                className="size-3 shrink-0 rounded-full ring-1 ring-input"
                style={{ background: provider.color }}
              />
              <span className="flex-1 truncate text-foreground">{provider.name}</span>
              <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
            </PopoverItem>
          )
        })}
        {usable.length === 0 ? (
          <p className="px-2.5 py-4 text-center text-label leading-relaxed text-subtle-foreground">
            暂无可用模型。在下方「管理模型…」里添加并启用供应商
          </p>
        ) : null}
      </div>
      <PopoverSeparator className="mx-2 my-1" />
      <PopoverItem className="text-muted-foreground" onClick={onManage}>
        <Settings2 className="size-4" />
        <span className="flex-1">管理模型…</span>
        <span className="text-caption font-normal text-subtle-foreground">
          设置 → 模型
        </span>
      </PopoverItem>
    </div>
  )
}

function ModelList({
  providerId,
  draftModelId,
  draftThinking,
  onBack,
  onSelect,
  onDone,
}: {
  providerId: string
  draftModelId: string | null
  draftThinking: string
  onBack: () => void
  onSelect: (modelId: string, thinking: string) => void
  onDone: () => void
}) {
  const { providers } = useWorkbench()
  const provider = providers.find((item) => item.id === providerId)
  const [keyword, setKeyword] = useState("")
  const [draftModel, setDraftModel] = useState<string>(
    draftModelId ??
      provider?.models.find((model) => model.enabled && isGenerativeModel(model))?.id ??
      ""
  )
  const [draftLevel, setDraftLevel] = useState<string>(() => {
    // 初始档位：沿用当前合法档位；旧 auto / 换模型后的失效值归一为最高档
    const initialId =
      draftModelId ??
      provider?.models.find((model) => model.enabled && isGenerativeModel(model))?.id ??
      ""
    const levels =
      provider?.models.find((model) => model.id === initialId)?.reasoningLevels ?? []
    return normalizeReasoningLevel(levels, draftThinking)
  })

  /** 选中模型变化时档位跟随该模型的 reasoningLevels（合法保留，否则取最高档） */
  const pickModel = (modelId: string) => {
    setDraftModel(modelId)
    const levels =
      provider?.models.find((model) => model.id === modelId)?.reasoningLevels ?? []
    setDraftLevel((current) => normalizeReasoningLevel(levels, current))
  }

  const models = useMemo(() => {
    if (!provider) {
      return []
    }
    const kw = keyword.trim().toLowerCase()
    return provider.models
      .filter((model) => model.enabled && isGenerativeModel(model))
      .filter((model) => !kw || model.modelId.toLowerCase().includes(kw))
  }, [provider, keyword])

  // 所选模型的思考档位（从低到高；空 = 该模型未配置档位，隐藏整块）。
  // 默认档为最高档；无思考档不填充进度，避免把「关闭」画成第一档强度。
  const levels =
    provider?.models.find((model) => model.id === draftModel)?.reasoningLevels ?? []
  const levelIndex = levels.indexOf(draftLevel)
  const sliderFilled = levelIndex >= 0 && !isNoThinkLevel(draftLevel)
  const progress =
    sliderFilled && levels.length > 1 ? (levelIndex / (levels.length - 1)) * 100 : 0

  if (!provider) {
    return null
  }

  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-1 px-1 pt-0.5 pb-1.5">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="返回供应商列表"
          onClick={onBack}
        >
          <ArrowLeft />
        </Button>
        <span className="text-body-sm font-semibold text-foreground">
          {provider.name}
        </span>
      </div>

      <div className="relative px-2 pb-1.5">
        <Search className="pointer-events-none absolute top-1/2 left-5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
        <Input
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          placeholder="搜索模型…"
          aria-label="搜索模型"
          className="h-8 rounded-md pl-8 text-label"
        />
      </div>

      <div className="max-h-44 min-h-0 overflow-y-auto px-1.5">
        {models.map((model) => {
          const active = draftModel === model.id
          return (
            <PopoverItem
              key={model.id}
              active={active}
              onClick={() => pickModel(model.id)}
            >
              <span className="min-w-0 flex-1 truncate text-foreground">
                {model.modelId}
              </span>
              {model.tag ? <Badge variant="brand">{model.tag}</Badge> : null}
              {/* 视觉标记：图片附件 / 截图识别只认会话模型，用户据此挑选 */}
              {supportsImageInput(model) ? (
                <Badge title="支持图片输入（可读图 / 识别浏览器截图）">视觉</Badge>
              ) : null}
              {active ? <CheckIcon /> : null}
            </PopoverItem>
          )
        })}
        {models.length === 0 ? (
          <p className="px-2.5 py-4 text-center text-label leading-relaxed text-subtle-foreground">
            未找到匹配「{keyword.trim()}」的模型
          </p>
        ) : null}
      </div>

      {levels.length > 0 ? (
        <div className="px-3 pt-2.5 pb-1">
          <div className="flex items-center justify-between text-label text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <Brain className="size-3.5 text-subtle-foreground" aria-hidden="true" />
              思考强度
            </span>
            <span className="font-medium text-foreground">
              {thinkingLabel(draftLevel)}
            </span>
          </div>
          {levels.length === 1 ? (
            // 单档位没有可调范围：静态展示，避免出现只能停在原地的滑杆
            <p className="mt-2 text-caption leading-relaxed text-subtle-foreground">
              该模型只有「{thinkingLabel(levels[0])}」一档。
            </p>
          ) : (
            <>
              {/* 滑杆：已过轨道与滑块都用中性色，朱砂不参与；无思考档不填充 */}
              <input
                type="range"
                min={0}
                max={levels.length - 1}
                step={1}
                value={Math.max(0, levelIndex)}
                aria-label="思考强度"
                aria-valuetext={thinkingLabel(draftLevel)}
                onChange={(event) =>
                  setDraftLevel(levels[Number(event.target.value)] ?? draftLevel)
                }
                className={cn(
                  "mt-2 h-1.5 w-full cursor-pointer appearance-none rounded-full outline-none",
                  "[&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-foreground [&::-webkit-slider-thumb]:shadow-(--shadow-thumb)",
                  "focus-visible:[&::-webkit-slider-thumb]:ring-2 focus-visible:[&::-webkit-slider-thumb]:ring-ring focus-visible:[&::-webkit-slider-thumb]:ring-offset-2 focus-visible:[&::-webkit-slider-thumb]:ring-offset-popover"
                )}
                style={{
                  background: `linear-gradient(90deg, var(--muted-foreground) ${progress}%, var(--accent-strong-hover) ${progress}%)`,
                }}
              />
              {/* 档位刻度用圆点而非满排中文标签：5–6 档时不会互相挤压 */}
              <div className="mt-1.5 flex items-center justify-between px-0.5">
                {levels.map((value, index) => (
                  <span
                    key={value}
                    title={thinkingLabel(value)}
                    aria-hidden="true"
                    className={cn(
                      "size-1.5 shrink-0 rounded-full transition-colors",
                      sliderFilled && index <= levelIndex
                        ? "bg-muted-foreground"
                        : "bg-accent-strong-hover"
                    )}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      ) : null}

      <div className="px-2 pt-1.5 pb-1.5">
        <Button
          variant="secondary"
          className="w-full"
          size="sm"
          disabled={!draftModel}
          onClick={() => {
            onSelect(draftModel, draftLevel)
            onDone()
          }}
        >
          选择模型
        </Button>
      </div>
    </div>
  )
}
