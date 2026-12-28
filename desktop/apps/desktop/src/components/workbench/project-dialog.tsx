import * as React from "react"
import { BookOpen, Folder, FolderPlus, X } from "lucide-react"

import { brandIconIds, BrandIcon } from "@/components/brand"
import { CheckSquare } from "@/components/check-box"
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
import { cn } from "cn"
import { folderName } from "@/lib/format"
import { pickDirectory } from "@/lib/tauri"
import { useToast } from "@/components/toast"
import { useWorkbench } from "@/lib/store"
import { useKnowledgeBases } from "@/lib/use-knowledge"
import type { BrandIconId } from "@/components/brand"

export type ProjectDialogState =
  | { type: "create" }
  | { type: "edit"; projectId: string }

/** 创建 / 编辑项目弹窗（源文件夹选择走系统原生对话框 pickDirectory） */
export function ProjectDialog({
  state,
  onClose,
}: {
  state: ProjectDialogState | null
  onClose: () => void
}) {
  const { projects } = useWorkbench()
  const editing =
    state?.type === "edit"
      ? (projects.find((project) => project.id === state.projectId) ?? null)
      : null

  return (
    <Dialog open={state !== null} onOpenChange={(open) => !open && onClose()}>
      {state ? (
        <DialogContent aria-describedby={undefined}>
          {state.type === "create" ? (
            <CreateForm onClose={onClose} />
          ) : editing ? (
            <EditForm project={editing} onClose={onClose} />
          ) : null}
        </DialogContent>
      ) : null}
    </Dialog>
  )
}

function DialogHead({ title }: { title: string }) {
  return (
    <DialogHeader>
      <DialogTitle>{title}</DialogTitle>
      <DialogClose asChild>
        <DialogCloseButton />
      </DialogClose>
    </DialogHeader>
  )
}

/* ============ 创建 ============ */

function CreateForm({ onClose }: { onClose: () => void }) {
  const { createProject, setComposer } = useWorkbench()
  const { toast } = useToast()
  const [name, setName] = React.useState("")
  const [icon, setIcon] = React.useState<BrandIconId>("project")
  const [folders, setFolders] = React.useState<string[]>([])
  const [knowledgeBaseIds, setKnowledgeBaseIds] = React.useState<string[]>([])
  /** 是否尝试过提交：校验提示只在提交后出现，不在用户输入过程中打扰 */
  const [submitted, setSubmitted] = React.useState(false)
  const nameInputRef = React.useRef<HTMLInputElement>(null)
  const pickFolderRef = React.useRef<HTMLButtonElement>(null)

  const nameError = submitted && !name.trim()
  const foldersError = submitted && folders.length === 0

  /** 原生文件夹选择：去重后追加到源文件夹列表 */
  const addFolder = async () => {
    const picked = await pickDirectory()
    if (!picked) {
      return
    }
    setFolders((current) =>
      current.includes(picked) ? current : [...current, picked]
    )
  }

  const submit = () => {
    const trimmed = name.trim()
    if (!trimmed || folders.length === 0) {
      // 焦点移到首个出错字段
      setSubmitted(true)
      if (!trimmed) {
        nameInputRef.current?.focus()
      } else {
        pickFolderRef.current?.focus()
      }
      return
    }
    const project = createProject({
      name: trimmed,
      icon,
      folders: folders.map((path, index) => ({
        path,
        primary: index === 0,
      })),
      knowledgeBaseIds,
    })
    setComposer({ projectId: project.id })
    toast("success", "项目已创建", `「${trimmed}」已加入项目列表并关联到当前会话`)
    onClose()
  }

  return (
    <>
      <DialogHead title="创建项目" />

      <DialogBody>
        <Field
          label="项目名称"
          error={nameError ? { id: "create-project-name-error", text: "请填写项目名称" } : undefined}
        >
          <Input
            ref={nameInputRef}
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                submit()
              }
            }}
            placeholder="项目"
            aria-label="项目名称"
            aria-invalid={nameError || undefined}
            aria-describedby={nameError ? "create-project-name-error" : undefined}
            className="aria-invalid:border-status-danger"
          />
        </Field>

        <Field label="标识图标">
          <div className="flex flex-wrap gap-1.5">
            {brandIconIds.map((id) => (
              <button
                key={id}
                type="button"
                aria-label={`图标 ${id}`}
                aria-pressed={icon === id}
                onClick={() => setIcon(id)}
                className={cn(
                  "grid size-9 cursor-pointer place-items-center rounded-lg border outline-none transition-colors duration-(--duration-instant) ease-glass focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover",
                  icon === id
                    ? "border-input bg-accent-strong"
                    : "border-transparent hover:bg-accent"
                )}
              >
                <BrandIcon id={id} className="size-6" />
              </button>
            ))}
          </div>
        </Field>

        <Field
          label="源文件夹"
          error={foldersError ? { id: "create-project-folder-error", text: "至少选择一个源文件夹" } : undefined}
        >
          {/* 列表自身限高：显示约 2.5 行提示还有内容，超出列表内滚，弹窗高度保持稳定 */}
          {folders.length > 0 ? (
            <div className="flex max-h-[7.875rem] min-h-11 flex-col gap-2 overflow-y-auto pr-0.5">
              {folders.map((path, index) => (
                <div
                  key={`${path}-${index}`}
                  className="lite flex h-11 shrink-0 items-center gap-2.5 rounded-lg px-3"
                >
                  <Folder className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate text-body-sm text-foreground">
                    {path}
                  </span>
                  <button
                    type="button"
                    aria-label="移除文件夹"
                    onClick={() =>
                      setFolders((current) =>
                        current.filter((_, i) => i !== index)
                      )
                    }
                    className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          <button
            ref={pickFolderRef}
            type="button"
            onClick={() => void addFolder()}
            className={cn(
              "field-surface focus-glow flex h-[4.75rem] w-full shrink-0 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border-dashed text-muted-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:text-foreground",
              foldersError && "border-status-danger"
            )}
          >
            <FolderPlus className="size-5 text-subtle-foreground" />
            <span className="text-body-sm font-medium">选择文件夹</span>
            <span className="text-label text-subtle-foreground">
              方寸阁可读取和编辑这些文件夹
            </span>
          </button>
        </Field>

        <KnowledgeBaseField selected={knowledgeBaseIds} onChange={setKnowledgeBaseIds} />
      </DialogBody>

      <DialogFooter>
        <DialogClose asChild>
          <Button variant="ghost">取消</Button>
        </DialogClose>
        <Button onClick={submit}>创建项目</Button>
      </DialogFooter>
    </>
  )
}

/* ============ 编辑 ============ */

function EditForm({
  project,
  onClose,
}: {
  project: {
    id: string
    name: string
    icon: BrandIconId
    folders: { path: string; primary: boolean }[]
    /** 已关联的知识库 id（早期数据可能没有该字段） */
    knowledgeBaseIds?: string[]
  }
  onClose: () => void
}) {
  const { updateProject, deleteProject } = useWorkbench()
  const { toast } = useToast()
  const [name, setName] = React.useState(project.name)
  const [icon, setIcon] = React.useState<BrandIconId>(project.icon)
  const [folders, setFolders] = React.useState(project.folders)
  const [knowledgeBaseIds, setKnowledgeBaseIds] = React.useState<string[]>(
    project.knowledgeBaseIds ?? []
  )
  const [confirmingDelete, setConfirmingDelete] = React.useState(false)
  const [submitted, setSubmitted] = React.useState(false)
  const nameInputRef = React.useRef<HTMLInputElement>(null)

  const nameError = submitted && !name.trim()
  const foldersError = submitted && folders.length === 0

  /** 原生文件夹选择：去重后追加到源文件夹列表 */
  const addFolder = async () => {
    const picked = await pickDirectory()
    if (!picked) {
      return
    }
    setFolders((current) =>
      current.some((folder) => folder.path === picked)
        ? current
        : [...current, { path: picked, primary: false }]
    )
  }

  const save = () => {
    const trimmed = name.trim()
    if (!trimmed || folders.length === 0) {
      setSubmitted(true)
      if (!trimmed) {
        nameInputRef.current?.focus()
      }
      return
    }
    updateProject(project.id, { name: trimmed, icon, folders, knowledgeBaseIds })
    toast("success", "项目已保存", `「${trimmed}」的变更已生效`)
    onClose()
  }

  const remove = () => {
    deleteProject(project.id)
    toast("warning", "项目已删除", `「${project.name}」及其关联任务已移出项目`)
    onClose()
  }

  return (
    <>
      <DialogHead title="编辑项目" />

      <DialogBody>
        <Field
          label="项目名称"
          error={nameError ? { id: "edit-project-name-error", text: "请填写项目名称" } : undefined}
        >
          <Input
            ref={nameInputRef}
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                save()
              }
            }}
            placeholder="项目"
            aria-label="项目名称"
            aria-invalid={nameError || undefined}
            aria-describedby={nameError ? "edit-project-name-error" : undefined}
            className="aria-invalid:border-status-danger"
          />
        </Field>

        <Field label="标识图标">
          <div className="flex flex-wrap gap-1.5">
            {brandIconIds.map((id) => (
              <button
                key={id}
                type="button"
                aria-label={`图标 ${id}`}
                aria-pressed={icon === id}
                onClick={() => setIcon(id)}
                className={cn(
                  "grid size-9 cursor-pointer place-items-center rounded-lg border outline-none transition-colors duration-(--duration-instant) ease-glass focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover",
                  icon === id
                    ? "border-input bg-accent-strong"
                    : "border-transparent hover:bg-accent"
                )}
              >
                <BrandIcon id={id} className="size-6" />
              </button>
            ))}
          </div>
        </Field>

        <Field
          label="源文件夹"
          error={foldersError ? { id: "edit-project-folder-error", text: "至少保留一个源文件夹" } : undefined}
        >
          {/* 列表自身限高：显示约 2.5 行提示还有内容，超出列表内滚，弹窗高度保持稳定 */}
          {folders.length > 0 ? (
            <div className="flex max-h-[7.875rem] min-h-11 flex-col gap-2 overflow-y-auto pr-0.5">
              {folders.map((folder, index) => (
                <div
                  key={`${folder.path}-${index}`}
                  className="lite flex h-11 shrink-0 items-center gap-2.5 rounded-lg px-3"
                >
                  <Folder className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate text-body-sm font-medium text-foreground">
                    {folderName(folder.path)}
                  </span>
                  {folder.primary ? (
                    <span className="shrink-0 rounded-md border border-border bg-accent-strong px-1.5 py-0.5 text-caption font-medium text-muted-foreground">
                      主要
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        setFolders((current) =>
                          current.map((item, i) => ({
                            ...item,
                            primary: i === index,
                          }))
                        )
                      }
                      className="shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-label font-medium text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground"
                    >
                      设为主要
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="移除文件夹"
                    onClick={() =>
                      setFolders((current) => {
                        const next = current.filter((_, i) => i !== index)
                        if (folder.primary && next.length > 0) {
                          return next.map((item, i) => ({
                            ...item,
                            primary: i === 0,
                          }))
                        }
                        return next
                      })
                    }
                    className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => void addFolder()}
            className="lite flex h-10 w-full shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-3 text-body-sm text-muted-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground"
          >
            <FolderPlus className="size-4" />
            添加文件夹
          </button>
        </Field>

        <KnowledgeBaseField selected={knowledgeBaseIds} onChange={setKnowledgeBaseIds} />
      </DialogBody>

      <DialogFooter>
        {confirmingDelete ? (
          <>
            <span className="mr-auto text-label font-medium text-status-danger">
              确认删除「{project.name}」？其下任务将转为不在项目中。
            </span>
            <Button variant="ghost" size="sm" onClick={() => setConfirmingDelete(false)}>
              再想想
            </Button>
            <Button variant="destructive" size="sm" onClick={remove}>
              确认删除
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="mr-auto text-status-danger hover:bg-status-danger/12 hover:text-status-danger"
              onClick={() => setConfirmingDelete(true)}
            >
              删除项目
            </Button>
            <DialogClose asChild>
              <Button variant="ghost">取消</Button>
            </DialogClose>
            <Button onClick={save}>保存</Button>
          </>
        )}
      </DialogFooter>
    </>
  )
}

/** 创建 / 编辑项目共用的「关联知识库」多选列表 */
function KnowledgeBaseField({
  selected,
  onChange,
}: {
  selected: string[]
  onChange: (ids: string[]) => void
}) {
  const [bases] = useKnowledgeBases()

  const toggle = (id: string) => {
    onChange(
      selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id]
    )
  }

  return (
    <Field label="关联知识库">
      {bases.length === 0 ? (
        <p className="text-label leading-relaxed text-subtle-foreground">
          暂无知识库。可在「设置 → 知识大脑 → 知识库」中创建。
        </p>
      ) : (
        <div className="flex max-h-[7.875rem] flex-col gap-0.5 overflow-y-auto pr-0.5">
          {bases.map((base) => {
            const checked = selected.includes(base.id)
            return (
              <button
                key={base.id}
                type="button"
                role="checkbox"
                aria-checked={checked}
                aria-label={`关联知识库 ${base.name}`}
                onClick={() => toggle(base.id)}
                className="lite flex h-11 w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 text-left outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent focus-visible:bg-accent"
              >
                <CheckSquare state={checked ? "all" : "none"} />
                <BookOpen className="size-4 shrink-0 text-status-success" />
                <span className="min-w-0 flex-1 truncate text-body-sm text-foreground">
                  {base.name}
                </span>
              </button>
            )
          })}
        </div>
      )}
      <span className="text-label text-subtle-foreground">
        会话进行时，可检索该项目关联的知识库。
      </span>
    </Field>
  )
}

type FieldError = { id: string; text: string }

function Field({
  label,
  error,
  children,
}: {
  label: string
  /** 校验提示：出现时经 role=alert 播报，并由控件的 aria-describedby 关联 */
  error?: FieldError
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-label font-medium text-muted-foreground">{label}</span>
      {children}
      {error ? (
        <p id={error.id} role="alert" className="text-label text-status-danger">
          {error.text}
        </p>
      ) : null}
    </div>
  )
}
