import { useState } from "react"
import { Bot, Pencil, Plus, Trash2 } from "lucide-react"

import { useToast } from "@/components/toast"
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
import { Textarea } from "@workspace/ui/components/textarea"
import type { Expert } from "@/lib/types"
import { PanelTitle } from "../settings-page"
import { nextExtensionId, nowStamp, useLocalList } from "./extension-panel"

/** 专家页：专注于某一领域的 Agent，支持创建、修改、删除 */
export function ExpertsPanel() {
  const { toast } = useToast()
  const [experts, setExperts] = useLocalList<Expert>("fangcun-experts")
  const [dialog, setDialog] = useState<
    { mode: "create" } | { mode: "edit"; expert: Expert } | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<Expert | null>(null)

  const remove = (expert: Expert) => {
    setExperts((current) => current.filter((item) => item.id !== expert.id))
    toast("info", "专家已删除", `「${expert.name}」已移除`)
  }

  return (
    <>
      <PanelTitle
        title="专家"
        desc="专家是专注于某一领域的 Agent：创建后可在会话中切换，让模型以特定领域的口吻与知识回答。"
      />

      {/* 头部操作行 */}
      <div className="mb-3 flex items-center justify-end">
        <Button variant="secondary" size="sm" className="shrink-0" onClick={() => setDialog({ mode: "create" })}>
          <Plus className="size-4" />
          新建专家
        </Button>
      </div>

      {experts.length === 0 ? (
        <div className="lite flex items-center justify-center gap-2 rounded-xl px-4 py-10 text-body-sm text-text-3">
          <Bot className="size-4 shrink-0" />
          暂无专家，点击右上角「新建专家」创建第一个领域 Agent。
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2.5">
          {experts.map((expert) => (
            <div key={expert.id} className="lite flex flex-col gap-2 rounded-xl p-3.5">
              <div className="flex items-center gap-2">
                <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-surface-selected text-text-2">
                  <Bot className="size-4" />
                </span>
                <div className="min-w-0 flex-1 leading-tight">
                  <p className="truncate text-body-sm font-semibold text-text-1">
                    {expert.name}
                  </p>
                  {expert.desc ? (
                    <p className="mt-0.5 truncate text-label text-text-3">
                      {expert.desc}
                    </p>
                  ) : null}
                </div>
              </div>
              <p className="line-clamp-3 min-h-[2.4em] text-body-sm leading-relaxed text-text-2">
                {expert.prompt || "（未填写系统提示词）"}
              </p>
              <div className="flex items-center justify-end gap-0.5">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`编辑专家 ${expert.name}`}
                  onClick={() => setDialog({ mode: "edit", expert })}
                >
                  <Pencil className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`删除专家 ${expert.name}`}
                  onClick={() => setDeleteTarget(expert)}
                  className="text-text-3 transition-colors hover:text-status-danger"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 创建 / 编辑弹窗 */}
      {dialog ? (
        <ExpertDialog
          mode={dialog.mode}
          expert={dialog.mode === "edit" ? dialog.expert : null}
          onSave={(draft) => {
            if (dialog.mode === "create") {
              const created: Expert = { ...draft, id: nextExtensionId("expert"), createdAt: nowStamp() }
              setExperts((current) => [...current, created])
              toast("success", "专家已创建", `「${draft.name}」已加入专家列表`)
            } else {
              setExperts((current) =>
                current.map((item) =>
                  item.id === dialog.expert.id ? { ...item, ...draft } : item
                )
              )
              toast("success", "专家已保存", `「${draft.name}」的配置已更新`)
            }
            setDialog(null)
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {/* 删除确认弹窗 */}
      {deleteTarget ? (
        <Dialog open onOpenChange={(open) => !open && setDeleteTarget(null)}>
          <DialogContent aria-describedby={undefined} className="w-[min(24rem,calc(100vw-2rem))]">
            <DialogHeader>
              <DialogTitle>删除专家</DialogTitle>
              <DialogClose asChild>
                <DialogCloseButton />
              </DialogClose>
            </DialogHeader>
            <DialogBody className="gap-3">
              <p className="text-body-sm leading-relaxed text-text-2">
                确认删除专家「{deleteTarget.name}」？删除后不可恢复。
              </p>
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
                取消
              </Button>
              <Button
                variant="destructive"
                onClick={() => {
                  remove(deleteTarget)
                  setDeleteTarget(null)
                }}
              >
                确认删除
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  )
}

/** 创建 / 编辑专家弹窗 */
function ExpertDialog({
  mode,
  expert,
  onSave,
  onClose,
}: {
  mode: "create" | "edit"
  expert: Expert | null
  onSave: (draft: { name: string; desc: string; prompt: string }) => void
  onClose: () => void
}) {
  const [name, setName] = useState(expert?.name ?? "")
  const [desc, setDesc] = useState(expert?.desc ?? "")
  const [prompt, setPrompt] = useState(expert?.prompt ?? "")
  const valid = name.trim().length > 0

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(30rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{mode === "create" ? "新建专家" : "编辑专家"}</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">名称</span>
            <Input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="如：SQL 优化专家"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">描述</span>
            <Input
              value={desc}
              onChange={(event) => setDesc(event.target.value)}
              placeholder="一句话说明该专家擅长什么（可选）"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">系统提示词</span>
            <Textarea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="定义该专家的角色、领域知识与回答规范…"
              className="min-h-36 text-body-sm"
            />
          </label>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button disabled={!valid} onClick={() => onSave({ name: name.trim(), desc: desc.trim(), prompt })}>
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
