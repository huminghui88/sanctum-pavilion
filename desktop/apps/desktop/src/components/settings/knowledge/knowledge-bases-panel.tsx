import { useState } from "react"
import { AlertTriangle, BookOpen, FolderOpen, Pencil, Plus, Trash2 } from "lucide-react"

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
import { bindOptions, ConfirmDialog, NameDescFields, NO_MODEL } from "./shared"
import { DocTreePickerDialog } from "./doc-tree-picker"
import {
  baseLinksFromSelection,
  docsInBase,
  isFolder,
  selectionFromBase,
  type TreeSelection,
} from "@/lib/doc-tree"
import { nextId, nowStamp } from "@/lib/local-store"
import { CONTEXT_MODE_DESCS, CONTEXT_MODE_LABELS } from "@/lib/kb-context-config"
import { useDocNodes, useKnowledgeBases, useRecallPolicies } from "@/lib/use-knowledge"
import type { ContextMode, KnowledgeBase } from "@/lib/types"

/** 知识库卡片上最多直接列出的关联项数量 */
const MAX_LINK_CHIPS = 4

/** 索引增强下拉的「跟随全局」占位值（不与模式取值冲突） */
const INHERIT_MODE = "inherit"

const CONTEXT_MODE_OPTIONS: PopoverSelectOption<string>[] = [
  { value: INHERIT_MODE, label: "跟随全局", desc: "使用「索引增强」页的全局模式" },
  ...(["off", "shadow", "on"] as const).map((mode) => ({
    value: mode,
    label: CONTEXT_MODE_LABELS[mode],
    desc: CONTEXT_MODE_DESCS[mode],
  })),
]

/**
 * 知识库页：知识库的增删改、绑定召回策略，并通过树列表关联「知识文档」中的文档 / 文件夹。
 * 文档与知识库是多对多：同一文档可被多个知识库关联；删除知识库不会删除文档。
 */
export function KnowledgeBasesPanel() {
  const { toast } = useToast()
  const [bases, setBases] = useKnowledgeBases()
  const [nodes] = useDocNodes()
  const [policies] = useRecallPolicies()
  const [dialog, setDialog] = useState<
    { mode: "create" } | { mode: "edit"; base: KnowledgeBase } | null
  >(null)
  const [pickerBase, setPickerBase] = useState<KnowledgeBase | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<KnowledgeBase | null>(null)

  const docCountOf = (base: KnowledgeBase) => docsInBase(base, nodes).length

  /** 关联项的名称（已删除的条目不再展示） */
  const linkNamesOf = (base: KnowledgeBase): string[] => {
    const names = [
      ...base.folderIds.map((id) => nodes.find((node) => node.id === id && isFolder(node))),
      ...base.docIds.map((id) => nodes.find((node) => node.id === id && !isFolder(node))),
    ]
    return names.flatMap((node) => (node ? [node.name] : []))
  }

  const bindRecall = (base: KnowledgeBase, policyId: string | null) => {
    setBases((current) =>
      current.map((item) => (item.id === base.id ? { ...item, recallPolicyId: policyId } : item))
    )
    const policy = policies.find((item) => item.id === policyId)
    toast(
      "success",
      policy ? "召回策略已绑定" : "已解除绑定",
      policy
        ? `知识库「${base.name}」检索时将使用「${policy.name}」`
        : `知识库「${base.name}」暂未绑定召回策略`
    )
  }

  const bindContextMode = (base: KnowledgeBase, mode: ContextMode | null) => {
    setBases((current) =>
      current.map((item) => {
        if (item.id !== base.id) {
          return item
        }
        const next = { ...item }
        if (mode) {
          next.contextMode = mode
        } else {
          delete next.contextMode
        }
        return next
      })
    )
    toast(
      "success",
      "索引增强模式已保存",
      mode
        ? `知识库「${base.name}」的索引增强将使用「${CONTEXT_MODE_LABELS[mode]}」`
        : `知识库「${base.name}」的索引增强跟随全局设置`
    )
  }

  const saveLinks = (base: KnowledgeBase, selection: TreeSelection) => {
    const links = baseLinksFromSelection(selection, nodes)
    setBases((current) =>
      current.map((item) => (item.id === base.id ? { ...item, ...links } : item))
    )
    setPickerBase(null)
    toast(
      "success",
      "关联文档已保存",
      `知识库「${base.name}」现包含 ${docsInBase({ ...base, ...links }, nodes).length} 个文档`
    )
  }

  const remove = (base: KnowledgeBase) => {
    const count = docCountOf(base)
    setBases((current) => current.filter((item) => item.id !== base.id))
    toast(
      "info",
      "知识库已删除",
      count > 0
        ? `「${base.name}」已删除，其关联的 ${count} 个文档仍保留在知识文档中`
        : `「${base.name}」已删除`
    )
  }

  return (
    <>
      <PanelTitle
        title="知识库"
        desc="知识库通过关联文档来组织内容，同一文档可被多个知识库关联。每个知识库需绑定一个召回策略，检索时按该策略召回并重排。"
      />

      <div className="mb-3 flex justify-end">
        <Button variant="secondary" size="sm" onClick={() => setDialog({ mode: "create" })}>
          <Plus className="size-4" />
          新建知识库
        </Button>
      </div>

      {bases.length === 0 ? (
        <div className="lite flex flex-col items-center justify-center gap-1.5 rounded-xl px-4 py-10 text-center">
          <BookOpen className="size-5 text-subtle-foreground" />
          <p className="text-body-sm text-subtle-foreground">暂无知识库，点击「新建知识库」创建第一个。</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2 @min-[48rem]:grid-cols-2 @min-[80rem]:grid-cols-3">
          {bases.map((base) => {
            const bound = base.recallPolicyId !== null
            const docCount = docCountOf(base)
            const linkNames = linkNamesOf(base)
            return (
              <div key={base.id} className="lite flex min-w-0 flex-col gap-2.5 rounded-xl px-4 py-3.5">
                <div className="flex items-center gap-2.5">
                  <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-strong text-muted-foreground">
                    <BookOpen className="size-3.5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <p className="truncate text-body-sm font-semibold text-foreground">
                        {base.name}
                      </p>
                      <Badge>{docCount} 个文档</Badge>
                      {bound ? null : (
                        <Badge variant="warning">
                          <AlertTriangle className="size-3" />
                          未绑定召回策略
                        </Badge>
                      )}
                    </div>
                    {base.desc ? (
                      <p className="mt-0.5 truncate text-body-sm text-subtle-foreground">
                        {base.desc}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`编辑知识库 ${base.name}`}
                      onClick={() => setDialog({ mode: "edit", base })}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`删除知识库 ${base.name}`}
                      onClick={() => setDeleteTarget(base)}
                      className="text-subtle-foreground transition-colors hover:text-status-danger"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>

                {/* 关联的知识文档 */}
                <div className="flex items-center justify-between gap-3 border-t border-border pt-2.5">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <span className="shrink-0 text-body-sm text-muted-foreground">关联文档</span>
                    {linkNames.length === 0 ? (
                      <span className="text-body-sm text-subtle-foreground">
                        {docCount > 0 ? `${docCount} 个文档（来自已关联的文件夹）` : "尚未关联文档"}
                      </span>
                    ) : (
                      <>
                        {linkNames.slice(0, MAX_LINK_CHIPS).map((name, index) => (
                          <span
                            key={`${name}-${index}`}
                            className="max-w-[9rem] truncate rounded-md border border-border bg-accent-strong px-1.5 py-0.5 text-caption font-semibold text-muted-foreground"
                          >
                            {name}
                          </span>
                        ))}
                        {linkNames.length > MAX_LINK_CHIPS ? (
                          <span className="text-caption text-subtle-foreground">
                            +{linkNames.length - MAX_LINK_CHIPS}
                          </span>
                        ) : null}
                      </>
                    )}
                  </div>
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => setPickerBase(base)}
                    aria-label={`选择知识库 ${base.name} 的文档`}
                  >
                    <FolderOpen className="size-3.5" />
                    选择文档
                  </Button>
                </div>

                {/* 召回策略绑定 */}
                <div className="flex items-center justify-between gap-3 border-t border-border pt-2.5">
                  <span className="text-body-sm text-muted-foreground">召回策略</span>
                  <PopoverSelect
                    value={base.recallPolicyId ?? NO_MODEL}
                    options={bindOptions(policies, base.recallPolicyId, "未绑定")}
                    onChange={(value) =>
                      bindRecall(base, value === NO_MODEL ? null : value)
                    }
                    className="w-48"
                    triggerClassName="h-8 w-full text-body-sm"
                  />
                </div>

                {/* 索引增强灰度为库级覆盖：多库归属取最宽松者 */}
                <div className="flex items-center justify-between gap-3 border-t border-border pt-2.5">
                  <span className="text-body-sm text-muted-foreground">索引增强</span>
                  <PopoverSelect
                    value={base.contextMode ?? INHERIT_MODE}
                    options={CONTEXT_MODE_OPTIONS}
                    onChange={(value) =>
                      bindContextMode(
                        base,
                        value === INHERIT_MODE ? null : (value as ContextMode)
                      )
                    }
                    className="w-48"
                    triggerClassName="h-8 w-full text-body-sm"
                    ariaLabel={`设置知识库 ${base.name} 的索引增强模式`}
                  />
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* 选择知识文档（树列表） */}
      {pickerBase ? (
        <DocTreePickerDialog
          nodes={nodes}
          initial={selectionFromBase(pickerBase, nodes)}
          title={`为「${pickerBase.name}」选择知识文档`}
          onConfirm={(selection) => saveLinks(pickerBase, selection)}
          onClose={() => setPickerBase(null)}
        />
      ) : null}

      {/* 新建 / 编辑弹窗 */}
      {dialog ? (
        <BaseDialog
          key={dialog.mode === "edit" ? dialog.base.id : "create"}
          base={dialog.mode === "edit" ? dialog.base : null}
          onClose={() => setDialog(null)}
          onSave={(name, desc) => {
            if (dialog.mode === "create") {
              const created: KnowledgeBase = {
                id: nextId("kb"),
                name,
                desc,
                recallPolicyId: null,
                docIds: [],
                folderIds: [],
                createdAt: nowStamp(),
              }
              setBases((current) => [...current, created])
              toast("success", "知识库已创建", `「${name}」已创建，请关联文档并绑定召回策略`)
            } else {
              setBases((current) =>
                current.map((item) =>
                  item.id === dialog.base.id ? { ...item, name, desc } : item
                )
              )
              toast("success", "知识库已保存", `「${name}」的信息已更新`)
            }
            setDialog(null)
          }}
        />
      ) : null}

      {/* 删除确认 */}
      {deleteTarget ? (
        <ConfirmDialog
          title="删除知识库"
          message={`确认删除知识库「${deleteTarget.name}」？其关联的 ${docCountOf(deleteTarget)} 个文档仍会保留在「知识文档」中，只是不再属于这个知识库。`}
          onConfirm={() => {
            remove(deleteTarget)
            setDeleteTarget(null)
          }}
          onClose={() => setDeleteTarget(null)}
        />
      ) : null}
    </>
  )
}

/** 新建 / 编辑知识库弹窗 */
function BaseDialog({
  base,
  onSave,
  onClose,
}: {
  base: KnowledgeBase | null
  onSave: (name: string, desc: string) => void
  onClose: () => void
}) {
  const [name, setName] = useState(base?.name ?? "")
  const [desc, setDesc] = useState(base?.desc ?? "")

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(34rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{base ? "编辑知识库" : "新建知识库"}</DialogTitle>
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
            namePlaceholder="如：产品资料库"
            descPlaceholder="一句话说明这个知识库的用途（可选）"
          />
          <p className="text-caption leading-relaxed text-subtle-foreground">
            创建后可在列表中通过「选择文档」关联知识文档，并绑定召回策略。
          </p>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            disabled={!name.trim()}
            onClick={() => onSave(name.trim(), desc.trim())}
          >
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
