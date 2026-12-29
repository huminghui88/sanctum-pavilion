import type { ReactNode } from "react"
import { Pencil, Trash2 } from "lucide-react"

import { PopoverSelect, type PopoverSelectOption } from "@/components/popover-select"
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
import { useWorkbench } from "@/lib/store"
import type { ModelCategory, ModelConfig, Provider } from "@/lib/types"

/** 「未选择模型」的下拉占位值（不与任何模型配置 id 冲突） */
export const NO_MODEL = "none"

export const CATEGORY_LABELS: Record<ModelCategory, string> = {
  llm: "LLM",
  vlm: "VLM",
  ocr: "OCR",
  embedding: "Embedding",
  reranker: "Reranker",
}

type ModelRef = { provider: Provider; model: ModelConfig }

/** 按模型配置 id 查找模型（含已停用的，用于回显） */
export function findModel(providers: Provider[], modelId: string | null): ModelRef | null {
  if (!modelId) {
    return null
  }
  for (const provider of providers) {
    const model = provider.models.find((item) => item.id === modelId)
    if (model) {
      return { provider, model }
    }
  }
  return null
}

type ModelOptionSet = {
  options: PopoverSelectOption<string>[]
  /** 当前可选用的真实模型数量 */
  available: number
}

/** 生成模型下拉选项：只列出指定类别、已启用且所属供应商已启用的模型 */
export function modelOptions(
  providers: Provider[],
  categories: ModelCategory[],
  noneLabel: string,
  currentId: string | null
): ModelOptionSet {
  const options: PopoverSelectOption<string>[] = [{ value: NO_MODEL, label: noneLabel }]
  let available = 0
  for (const provider of providers) {
    if (!provider.enabled) {
      continue
    }
    for (const model of provider.models) {
      if (!model.enabled || !categories.includes(model.category)) {
        continue
      }
      available += 1
      options.push({
        value: model.id,
        label: model.modelId,
        desc: `${provider.name} · ${CATEGORY_LABELS[model.category]}`,
      })
    }
  }
  // 已保存的选择若已不可用（模型被停用或删除），补一项以便回显
  if (currentId && !options.some((option) => option.value === currentId)) {
    const found = findModel(providers, currentId)
    options.push({
      value: currentId,
      label: found?.model.modelId ?? currentId,
      desc: found
        ? `${found.provider.name} · 已停用或供应商已禁用`
        : "模型配置已被删除",
    })
  }
  return { options, available }
}

/** 模型下拉：按类别筛选可用模型，值为模型配置 id（null 表示未选择） */
export function ModelSelect({
  categories,
  modelId,
  onChange,
  noneLabel = "未选择",
  className,
}: {
  categories: ModelCategory[]
  modelId: string | null
  onChange: (modelId: string | null) => void
  noneLabel?: string
  /** 覆盖触发器的宽度（默认 w-64；卡片 / 网格内传 w-full） */
  className?: string
}) {
  const { providers } = useWorkbench()
  const { options, available } = modelOptions(providers, categories, noneLabel, modelId)
  return (
    <div className="flex flex-col gap-1.5">
      <PopoverSelect
        value={modelId ?? NO_MODEL}
        options={options}
        onChange={(value) => onChange(value === NO_MODEL ? null : value)}
        className={className ?? "w-64"}
        triggerClassName="w-full"
      />
      {available === 0 ? (
        <p className="text-caption leading-relaxed text-subtle-foreground">
          暂无可用的 {categories.map((item) => CATEGORY_LABELS[item]).join(" / ")}{" "}
          模型，请先在「设置 → 模型」中添加并启用。
        </p>
      ) : null}
    </div>
  )
}

/** 模型的展示名（供应商 · 模型 id）；未选择返回 null */
export function useModelLabel(modelId: string | null): string | null {
  const { providers } = useWorkbench()
  const found = findModel(providers, modelId)
  if (!modelId) {
    return null
  }
  return found
    ? `${found.provider.name} · ${found.model.modelId}`
    : "模型不可用"
}

/** 「绑定项」下拉选项：未绑定 + 各条目；已绑定的条目被删除时补一项回显 */
export function bindOptions(
  items: { id: string; name: string; desc: string }[],
  currentId: string | null,
  noneLabel: string
): PopoverSelectOption<string>[] {
  const options: PopoverSelectOption<string>[] = [
    { value: NO_MODEL, label: noneLabel },
    ...items.map((item) => ({ value: item.id, label: item.name, desc: item.desc })),
  ]
  if (currentId && !items.some((item) => item.id === currentId)) {
    options.push({ value: currentId, label: "条目已删除", desc: "请重新选择" })
  }
  return options
}

/** 弹窗内的表单字段：标签 + 控件 + 说明。
 * 用 label 包裹控件：点击文字即可聚焦输入框，读屏器也能播报控件名。 */
export function Field({
  label,
  desc,
  children,
}: {
  label: string
  desc?: string
  children: ReactNode
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-body-sm font-semibold text-muted-foreground">{label}</span>
      {children}
      {desc ? (
        <p className="text-caption leading-relaxed text-subtle-foreground">{desc}</p>
      ) : null}
    </label>
  )
}

/** 名称 + 描述两个输入（知识库 / 切片策略 / 召回策略的弹窗共用） */
export function NameDescFields({
  name,
  desc,
  onName,
  onDesc,
  namePlaceholder,
  descPlaceholder,
}: {
  name: string
  desc: string
  onName: (value: string) => void
  onDesc: (value: string) => void
  namePlaceholder: string
  descPlaceholder: string
}) {
  return (
    <>
      <Field label="名称">
        <Input
          autoFocus
          value={name}
          onChange={(event) => onName(event.target.value)}
          placeholder={namePlaceholder}
        />
      </Field>
      <Field label="描述">
        <Input
          value={desc}
          onChange={(event) => onDesc(event.target.value)}
          placeholder={descPlaceholder}
        />
      </Field>
    </>
  )
}

/** 列表行：名称 + 描述，右侧为附加信息与编辑 / 删除 */
export function PolicyRow({
  name,
  desc,
  children,
  editLabel,
  deleteLabel,
  onEdit,
  onDelete,
}: {
  name: string
  desc: string
  children?: ReactNode
  editLabel: string
  deleteLabel: string
  onEdit: () => void
  onDelete: () => void
}) {
  return (
    <div className="lite flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg px-3 py-2">
      {/* 名称列保留最小宽度：徽章放不下时整体换行，而不是把名称挤没 */}
      <div className="min-w-[9rem] flex-1">
        <p className="truncate text-body-sm font-semibold text-foreground">
          {name}
        </p>
        {desc ? (
          <p className="mt-0.5 truncate text-caption text-subtle-foreground">{desc}</p>
        ) : null}
      </div>
      {children ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">{children}</div>
      ) : null}
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        <Button variant="ghost" size="icon-xs" aria-label={editLabel} onClick={onEdit}>
          <Pencil className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={deleteLabel}
          onClick={onDelete}
          className="text-subtle-foreground transition-colors hover:text-status-danger"
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}

/** 删除等不可逆操作的确认弹窗（`confirmVariant` 可改为非破坏性主操作，如「启用」） */
export function ConfirmDialog({
  title,
  message,
  confirmLabel = "确认删除",
  confirmVariant = "destructive",
  onConfirm,
  onClose,
}: {
  title: string
  message: ReactNode
  confirmLabel?: string
  confirmVariant?: "destructive" | "default"
  onConfirm: () => void
  onClose: () => void
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(24rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <p className="text-body-sm leading-relaxed text-muted-foreground">{message}</p>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant={confirmVariant} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
