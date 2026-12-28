import { useState } from "react"
import { Gauge, Info, Plus } from "lucide-react"

import { useToast } from "@/components/toast"
import { PopoverSelect, type PopoverSelectOption } from "@/components/popover-select"
import { Badge } from "@workspace/ui/components/badge"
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
import { Button } from "@workspace/ui/components/button"
import { PanelTitle } from "../settings-page"
import {
  ConfirmDialog,
  Field,
  ModelSelect,
  NameDescFields,
  PolicyRow,
  useModelLabel,
} from "./shared"
import { nextId, nowStamp } from "@/lib/local-store"
import {
  COVERAGE_FLOOR_CHOICES,
  DEFAULT_RECALL_THRESHOLDS,
  VECTOR_FLOOR_CHOICES,
  describeThresholds,
  formatCosine,
  formatPercent,
  hasCustomThresholds,
  policyThresholds,
} from "@/lib/recall-thresholds"
import { useRecallPolicies } from "@/lib/use-knowledge"
import type { RecallPolicy } from "@/lib/types"

const TOP_K_OPTIONS: PopoverSelectOption<string>[] = [10, 20, 50].map((count) => ({
  value: String(count),
  label: `前 ${count} 条`,
}))

/** 阈值下拉：空值 = 跟随代码常量（后端缺省） */
function floorOptions(
  choices: readonly number[],
  defaultLabel: string,
  format: (value: number) => string
): PopoverSelectOption<string>[] {
  return [
    { value: "", label: `默认（${defaultLabel}）` },
    ...choices.map((value) => ({ value: String(value), label: format(value) })),
  ]
}

const COVERAGE_FLOOR_OPTIONS = floorOptions(
  COVERAGE_FLOOR_CHOICES,
  formatPercent(DEFAULT_RECALL_THRESHOLDS.coverageFloor),
  formatPercent
)
const VECTOR_FLOOR_OPTIONS = floorOptions(
  VECTOR_FLOOR_CHOICES,
  formatCosine(DEFAULT_RECALL_THRESHOLDS.vectorFloor),
  formatCosine
)
const VECTOR_FLOOR_CARD_OPTIONS = floorOptions(
  VECTOR_FLOOR_CHOICES,
  formatCosine(DEFAULT_RECALL_THRESHOLDS.vectorFloorCard),
  formatCosine
)

/** 旧配置里的非档位值也要能回显（否则下拉显示为空） */
function withCurrentFloor(
  options: PopoverSelectOption<string>[],
  current: string,
  format: (value: number) => string
): PopoverSelectOption<string>[] {
  if (!current || options.some((option) => option.value === current)) {
    return options
  }
  const parsed = Number(current)
  return Number.isFinite(parsed)
    ? [...options, { value: current, label: format(parsed) }]
    : options
}

type RecallPolicyDraft = Omit<RecallPolicy, "id" | "createdAt">

/** 阈值下拉的当前值：空串 = 跟随缺省 */
function floorState(value: number | undefined): string {
  return typeof value === "number" ? String(value) : ""
}

/** 下拉值 → 策略字段（空串不写字段，交给后端缺省） */
function floorDraft(value: string): number | undefined {
  if (!value) {
    return undefined
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 召回策略页：向量召回条数与 Reranker 模型。
 * 重排后保留的条数（Top N）不属于策略配置，由具体业务在调用检索时传入。
 */
export function RecallPoliciesPanel() {
  const { toast } = useToast()
  const [policies, setPolicies] = useRecallPolicies()
  const [dialog, setDialog] = useState<
    { mode: "create" } | { mode: "edit"; policy: RecallPolicy } | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<RecallPolicy | null>(null)

  return (
    <>
      <PanelTitle
        title="召回策略"
        desc="定义检索时的召回与重排方式。召回策略绑定在知识库上，检索该知识库时按策略召回候选并重排。"
      />

      {/* 召回与上下文余量的关系 */}
      <div className="lite mb-3 flex flex-col gap-2 rounded-xl px-3.5 py-3">
        <p className="flex items-center gap-1.5 text-body-sm font-semibold text-foreground">
          <Gauge className="size-3.5 text-brand" />
          召回受上下文余量约束
        </p>
        <ul className="flex flex-col gap-1 text-body-sm leading-relaxed text-subtle-foreground">
          <li>· 策略只决定召回多少候选、是否重排；最终注入多少内容，由当时上下文的可用余量决定。</li>
          <li>· 可用余量 = 上下文窗口 − 已用 − 输出预留 − 后续步骤预留。</li>
          <li>
            ·
            余量不足时只注入放得下的切片（按相关性从高到低），其余丢弃，避免上下文溢出，也保证模型仍有余量执行后续步骤和输出。
          </li>
          <li>· 重排后保留的条数（Top N）由具体业务在调用时传入，不在策略中配置。</li>
        </ul>
      </div>

      <div className="mb-3 flex justify-end">
        <Button variant="secondary" size="sm" onClick={() => setDialog({ mode: "create" })}>
          <Plus className="size-4" />
          新建召回策略
        </Button>
      </div>

      {policies.length === 0 ? (
        <div className="lite flex flex-col items-center justify-center gap-1.5 rounded-xl px-4 py-10 text-center">
          <Gauge className="size-5 text-subtle-foreground" />
          <p className="text-body-sm text-subtle-foreground">
            暂无召回策略。知识库需要绑定召回策略后才能检索，请先创建。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2 @min-[56rem]:grid-cols-2">
          {policies.map((policy) => (
            <PolicyRow
              key={policy.id}
              name={policy.name}
              desc={policy.desc}
              editLabel={`编辑召回策略 ${policy.name}`}
              deleteLabel={`删除召回策略 ${policy.name}`}
              onEdit={() => setDialog({ mode: "edit", policy })}
              onDelete={() => setDeleteTarget(policy)}
            >
              <Badge>召回 {policy.topK} 条</Badge>
              <RerankerBadge modelId={policy.rerankerModelId} />
              <ThresholdBadge policy={policy} />
            </PolicyRow>
          ))}
        </div>
      )}

      {/* 新建 / 编辑弹窗 */}
      {dialog ? (
        <RecallPolicyDialog
          key={dialog.mode === "edit" ? dialog.policy.id : "create"}
          policy={dialog.mode === "edit" ? dialog.policy : null}
          onClose={() => setDialog(null)}
          onSave={(draft) => {
            if (dialog.mode === "create") {
              setPolicies((current) => [
                ...current,
                { ...draft, id: nextId("recall"), createdAt: nowStamp() },
              ])
              toast("success", "召回策略已创建", `「${draft.name}」可在知识库中绑定`)
            } else {
              setPolicies((current) =>
                current.map((item) =>
                  item.id === dialog.policy.id ? { ...item, ...draft } : item
                )
              )
              toast("success", "召回策略已保存", `「${draft.name}」的配置已更新`)
            }
            setDialog(null)
          }}
        />
      ) : null}

      {/* 删除确认 */}
      {deleteTarget ? (
        <ConfirmDialog
          title="删除召回策略"
          message={`确认删除召回策略「${deleteTarget.name}」？绑定了该策略的知识库将变为未绑定状态。`}
          onConfirm={() => {
            setPolicies((current) => current.filter((item) => item.id !== deleteTarget.id))
            toast("info", "召回策略已删除", `「${deleteTarget.name}」已移除`)
            setDeleteTarget(null)
          }}
          onClose={() => setDeleteTarget(null)}
        />
      ) : null}
    </>
  )
}

/** Reranker 徽章：未选择时说明不进行重排 */
function RerankerBadge({ modelId }: { modelId: string | null }) {
  const label = useModelLabel(modelId)
  if (!modelId) {
    return (
      <Badge>
        <Info className="size-3" />
        不重排
      </Badge>
    )
  }
  return <Badge variant="brand">Reranker · {label}</Badge>
}

/** 阈值徽章：仅在策略覆盖了代码缺省时展示（缺省不占列表空间） */
function ThresholdBadge({ policy }: { policy: RecallPolicy }) {
  if (!hasCustomThresholds(policy)) {
    return null
  }
  const summary = describeThresholds(policyThresholds(policy))
  if (!summary) {
    return null
  }
  return (
    <span title="相关性阈值已按策略覆盖（缺省 = 后端代码常量）">
      <Badge variant="info">阈值 · {summary}</Badge>
    </span>
  )
}

/** 新建 / 编辑召回策略弹窗 */
function RecallPolicyDialog({
  policy,
  onSave,
  onClose,
}: {
  policy: RecallPolicy | null
  onSave: (draft: RecallPolicyDraft) => void
  onClose: () => void
}) {
  const [name, setName] = useState(policy?.name ?? "")
  const [desc, setDesc] = useState(policy?.desc ?? "")
  const [topK, setTopK] = useState(policy?.topK ?? 20)
  const [rerankerModelId, setRerankerModelId] = useState<string | null>(
    policy?.rerankerModelId ?? null
  )
  const [coverageFloor, setCoverageFloor] = useState(floorState(policy?.coverageFloor))
  const [vectorFloor, setVectorFloor] = useState(floorState(policy?.vectorFloor))
  const [vectorFloorCard, setVectorFloorCard] = useState(floorState(policy?.vectorFloorCard))

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(38rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{policy ? "编辑召回策略" : "新建召回策略"}</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <NameDescFields
            name={name}
            desc={desc}
            onName={setName}
            onDesc={setDesc}
            namePlaceholder="如：默认召回"
            descPlaceholder="一句话说明适用场景（可选）"
          />
          <Field label="向量召回条数" desc="按向量相似度先召回这么多条候选切片，再进入重排。">
            <PopoverSelect
              value={String(topK)}
              options={TOP_K_OPTIONS}
              onChange={(value) => setTopK(Number(value))}
              className="w-56"
              triggerClassName="w-full"
            />
          </Field>
          <Field
            label="Reranker 模型"
            desc="对召回的候选按与问题的相关性重新排序。不选择则不重排，直接按向量相似度排序。"
          >
            <ModelSelect
              categories={["reranker"]}
              modelId={rerankerModelId}
              onChange={setRerankerModelId}
              noneLabel="不重排"
            />
          </Field>
          <div className="lite flex flex-col gap-3 rounded-lg px-3.5 py-3">
            <p className="text-body-sm font-semibold text-foreground">相关性阈值</p>
            <p className="text-body-sm leading-relaxed text-subtle-foreground">
              缺省使用后端常量（覆盖率 {formatPercent(DEFAULT_RECALL_THRESHOLDS.coverageFloor)} · 余弦{" "}
              {formatCosine(DEFAULT_RECALL_THRESHOLDS.vectorFloor)}）。卡片口径指嵌入携带文档名 +
              上下文卡；灰度前建议先用「检索调试」批量导出的实测数据跑阈值扫描，再按库调整。
            </p>
            <Field
              label="覆盖率门槛"
              desc="有效查询词在文档名 + 标题 + 正文中的命中比例低于此值即剔除。"
            >
              <PopoverSelect
                value={coverageFloor}
                options={withCurrentFloor(COVERAGE_FLOOR_OPTIONS, coverageFloor, formatPercent)}
                onChange={setCoverageFloor}
                className="w-56"
                triggerClassName="w-full"
                ariaLabel="选择覆盖率门槛"
              />
            </Field>
            <Field
              label="余弦门槛（旧口径）"
              desc="嵌入文本为「标题 + 正文」时的语义相似度下限。"
            >
              <PopoverSelect
                value={vectorFloor}
                options={withCurrentFloor(VECTOR_FLOOR_OPTIONS, vectorFloor, formatCosine)}
                onChange={setVectorFloor}
                className="w-56"
                triggerClassName="w-full"
                ariaLabel="选择旧口径余弦门槛"
              />
            </Field>
            <Field
              label="余弦门槛（卡片口径）"
              desc="嵌入文本为「文档名 + 上下文卡 + 正文」时的语义相似度下限（分布不同，单独标定）。"
            >
              <PopoverSelect
                value={vectorFloorCard}
                options={withCurrentFloor(VECTOR_FLOOR_CARD_OPTIONS, vectorFloorCard, formatCosine)}
                onChange={setVectorFloorCard}
                className="w-56"
                triggerClassName="w-full"
                ariaLabel="选择卡片口径余弦门槛"
              />
            </Field>
          </div>
          <div className="lite flex items-start gap-2 rounded-lg px-3.5 py-3 text-body-sm text-subtle-foreground">
            <Info className="mt-0.5 size-3.5 shrink-0" />
            <span className="leading-relaxed">
              重排后保留的条数（Top N）与最终注入的内容，由调用方按业务需要传入，并受当时上下文余量的限制。
            </span>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            disabled={!name.trim()}
            onClick={() =>
              onSave({
                name: name.trim(),
                desc: desc.trim(),
                topK,
                rerankerModelId,
                coverageFloor: floorDraft(coverageFloor),
                vectorFloor: floorDraft(vectorFloor),
                vectorFloorCard: floorDraft(vectorFloorCard),
              })
            }
          >
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
