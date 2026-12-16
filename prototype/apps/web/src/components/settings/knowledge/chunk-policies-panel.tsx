import { useState } from "react"
import { AlertTriangle, Plus, Scissors } from "lucide-react"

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
import { ConfirmDialog, Field, ModelSelect, NameDescFields, PolicyRow, useModelLabel } from "./shared"
import { CHUNK_POLICY_KEY, initialChunkPolicies } from "@/lib/knowledge-data"
import { nextId, nowStamp, useLocalState } from "@/lib/local-store"
import {
  CHILD_CHUNK_SIZES,
  PARENT_CHUNK_SIZES,
  type ChildChunkSize,
  type ChunkPolicy,
  type ParentChunkSize,
} from "@/lib/types"

/** tokens 档位的展示：1024 → 1K */
function tokenLabel(tokens: number): string {
  return tokens >= 1024 ? `${tokens / 1024}K` : String(tokens)
}

const PARENT_OPTIONS: PopoverSelectOption<string>[] = PARENT_CHUNK_SIZES.map((tokens) => ({
  value: String(tokens),
  label: `≤ ${tokenLabel(tokens)} tokens`,
}))

const CHILD_OPTIONS: PopoverSelectOption<string>[] = CHILD_CHUNK_SIZES.map((tokens) => ({
  value: String(tokens),
  label: `≤ ${tokens} tokens`,
}))

/** 父切片档位下调后，子切片必须仍小于父切片 */
function clampChild(parent: ParentChunkSize, child: ChildChunkSize): ChildChunkSize {
  if (child < parent) {
    return child
  }
  return [...CHILD_CHUNK_SIZES].reverse().find((tokens) => tokens < parent) ?? 128
}

/** 切片策略页：父子切片参数与向量化使用的 Embedding 模型 */
export function ChunkPoliciesPanel() {
  const { toast } = useToast()
  const [policies, setPolicies] = useLocalState<ChunkPolicy[]>(
    CHUNK_POLICY_KEY,
    initialChunkPolicies
  )
  const [dialog, setDialog] = useState<
    { mode: "create" } | { mode: "edit"; policy: ChunkPolicy } | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<ChunkPolicy | null>(null)

  return (
    <>
      <PanelTitle
        title="切片策略"
        desc="采用父子切片：检索命中较小的子切片，返回其所属的父切片，兼顾检索精度与上下文完整。"
      />

      {/* 父子切片说明（窄容器降级为纵向排列） */}
      <div className="lite @container mb-3 grid grid-cols-1 divide-y divide-border rounded-xl @min-[28rem]:grid-cols-2 @min-[28rem]:divide-y-0 @min-[28rem]:divide-x">
        <div className="flex flex-col gap-1 px-3.5 py-3">
          <p className="text-body-sm font-semibold text-text-1">父切片（分段）</p>
          <p className="text-body-sm leading-relaxed text-text-3">
            按标题层级与段落划分，尽量保持一段完整的语义，作为返回给模型的上下文。
          </p>
        </div>
        <div className="flex flex-col gap-1 px-3.5 py-3">
          <p className="text-body-sm font-semibold text-text-1">子切片（分块）</p>
          <p className="text-body-sm leading-relaxed text-text-3">
            在父切片内切得足够小，用于向量检索，使语义匹配更精确。
          </p>
        </div>
      </div>

      <div className="mb-3 flex justify-end">
        <Button variant="secondary" size="sm" onClick={() => setDialog({ mode: "create" })}>
          <Plus className="size-4" />
          新建切片策略
        </Button>
      </div>

      {policies.length === 0 ? (
        <div className="lite flex flex-col items-center justify-center gap-1.5 rounded-xl px-4 py-10 text-center">
          <Scissors className="size-5 text-text-3" />
          <p className="text-body-sm text-text-3">
            暂无切片策略。导入文档时需要绑定切片策略，请先创建。
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {policies.map((policy) => (
            <PolicyRow
              key={policy.id}
              name={policy.name}
              desc={policy.desc}
              editLabel={`编辑切片策略 ${policy.name}`}
              deleteLabel={`删除切片策略 ${policy.name}`}
              onEdit={() => setDialog({ mode: "edit", policy })}
              onDelete={() => setDeleteTarget(policy)}
            >
              <Badge>分段 ≤ {tokenLabel(policy.parentMaxTokens)}</Badge>
              <Badge>分块 ≤ {policy.childMaxTokens}</Badge>
              <EmbeddingBadge modelId={policy.embeddingModelId} />
            </PolicyRow>
          ))}
        </div>
      )}

      {/* 新建 / 编辑弹窗 */}
      {dialog ? (
        <ChunkPolicyDialog
          key={dialog.mode === "edit" ? dialog.policy.id : "create"}
          policy={dialog.mode === "edit" ? dialog.policy : null}
          onClose={() => setDialog(null)}
          onSave={(draft) => {
            if (dialog.mode === "create") {
              setPolicies((current) => [
                ...current,
                { ...draft, id: nextId("chunk"), createdAt: nowStamp() },
              ])
              toast("success", "切片策略已创建", `「${draft.name}」可在导入文档时选用`)
            } else {
              setPolicies((current) =>
                current.map((item) =>
                  item.id === dialog.policy.id ? { ...item, ...draft } : item
                )
              )
              toast("success", "切片策略已保存", `「${draft.name}」的配置已更新`)
            }
            setDialog(null)
          }}
        />
      ) : null}

      {/* 删除确认 */}
      {deleteTarget ? (
        <ConfirmDialog
          title="删除切片策略"
          message={`确认删除切片策略「${deleteTarget.name}」？已按该策略切片的文档不受影响，但新导入文档时将无法再选择它。`}
          onConfirm={() => {
            setPolicies((current) => current.filter((item) => item.id !== deleteTarget.id))
            toast("info", "切片策略已删除", `「${deleteTarget.name}」已移除`)
            setDeleteTarget(null)
          }}
          onClose={() => setDeleteTarget(null)}
        />
      ) : null}
    </>
  )
}

/** Embedding 模型徽章：未选择时给出警示 */
function EmbeddingBadge({ modelId }: { modelId: string | null }) {
  const label = useModelLabel(modelId)
  if (!modelId) {
    return (
      <Badge variant="warning">
        <AlertTriangle className="size-3" />
        未选择 Embedding 模型
      </Badge>
    )
  }
  return <Badge variant="brand">Embedding · {label}</Badge>
}

type ChunkPolicyDraft = Omit<ChunkPolicy, "id" | "createdAt">

/** 新建 / 编辑切片策略弹窗 */
function ChunkPolicyDialog({
  policy,
  onSave,
  onClose,
}: {
  policy: ChunkPolicy | null
  onSave: (draft: ChunkPolicyDraft) => void
  onClose: () => void
}) {
  const [name, setName] = useState(policy?.name ?? "")
  const [desc, setDesc] = useState(policy?.desc ?? "")
  const [parent, setParent] = useState<ParentChunkSize>(policy?.parentMaxTokens ?? 1024)
  const [child, setChild] = useState<ChildChunkSize>(policy?.childMaxTokens ?? 256)
  const [embeddingModelId, setEmbeddingModelId] = useState<string | null>(
    policy?.embeddingModelId ?? null
  )

  const changeParent = (value: ParentChunkSize) => {
    setParent(value)
    setChild((current) => clampChild(value, current))
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(30rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{policy ? "编辑切片策略" : "新建切片策略"}</DialogTitle>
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
            namePlaceholder="如：通用文档切片"
            descPlaceholder="一句话说明适用场景（可选）"
          />
          <Field
            label="父切片（分段）最大 tokens"
            desc="每个分段的 tokens 上限。越大越能保持章节与语义完整，但返回给模型的上下文越多。"
          >
            <PopoverSelect
              value={String(parent)}
              options={PARENT_OPTIONS}
              onChange={(value) => changeParent(Number(value) as ParentChunkSize)}
              className="w-56"
              triggerClassName="w-full"
            />
          </Field>
          <Field
            label="子切片（分块）最大 tokens"
            desc="在分段内继续切分，用于向量检索。分块越小，语义越聚焦，检索越精确。"
          >
            <PopoverSelect
              value={String(child)}
              options={CHILD_OPTIONS}
              onChange={(value) => setChild(Number(value) as ChildChunkSize)}
              className="w-56"
              triggerClassName="w-full"
            />
          </Field>
          <Field
            label="Embedding 模型"
            desc="父切片与子切片都由该模型向量化；检索时用子切片的向量匹配，再取回其父切片。"
          >
            <ModelSelect
              categories={["embedding"]}
              modelId={embeddingModelId}
              onChange={setEmbeddingModelId}
              noneLabel="未选择"
            />
          </Field>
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
                parentMaxTokens: parent,
                childMaxTokens: child,
                embeddingModelId,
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
