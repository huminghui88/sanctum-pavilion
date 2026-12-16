import { useMemo, useRef, useState, type DragEvent, type ReactNode } from "react"
import * as React from "react"
import { cn } from "cn"
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  FileUp,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Info,
  Maximize2,
  Minimize2,
  Pencil,
  Scissors,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react"

import { MdLite } from "@/components/chat/md-lite"
import { useToast } from "@/components/toast"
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
import { Switch } from "@workspace/ui/components/switch"
import { PanelTitle } from "../settings-page"
import { bindOptions, ConfirmDialog, Field, ModelSelect, NO_MODEL, useModelLabel } from "./shared"
import {
  buildDocChunks,
  buildDocPreview,
  detectDocType,
  DOC_TYPE_META,
} from "@/lib/knowledge-data"
import {
  canMoveTo,
  childrenOf,
  collectDescendants,
  collectMoveTargets,
  docPath,
  isDocInBase,
  isFolder,
} from "@/lib/doc-tree"
import { formatBytes, formatTokensCompact } from "@/lib/format"
import { nextId, nowStamp } from "@/lib/local-store"
import {
  useChunkPolicies,
  useDocChunks,
  useDocModelSettings,
  useDocNodes,
  useKnowledgeBases,
} from "@/lib/use-knowledge"
import {
  DOC_ROOT,
  type ChunkPolicy,
  type DocChunk,
  type DocFile,
  type DocFileType,
  type DocFolder,
  type DocModelSettings,
  type DocNode,
  type KnowledgeBase,
} from "@/lib/types"

/** 拖拽文档 / 文件夹时写入的数据类型 */
const DRAG_TYPE = "application/x-sanctum-doc"

type DocsDialog =
  | "new-folder"
  | "import"
  | "models"
  | "move"
  | "rename"
  | "delete"
  | "file-detail"
  | null

type ImportedFile = { name: string; size: number; type: DocFileType }

const ROOT_LABEL = "知识文档"

/** 文档处理状态在图标下方的展示（actualChunkCount 为真实切片数，缺省回退导入估算值） */
function fileStatus(file: DocFile, actualChunkCount?: number): { text: string; className: string } {
  if (file.status === "processing") {
    return { text: "处理中…", className: "text-accent" }
  }
  if (file.status === "failed") {
    return { text: "处理失败", className: "text-status-danger" }
  }
  return {
    text: `${actualChunkCount ?? file.chunkCount ?? 0} 切片`,
    className: "text-text-3",
  }
}

/** 资源管理器风格的文件夹图标：赭黄描边 + 同色淡填充，随主题取色 */
function FolderIcon({ className }: { className?: string }) {
  return (
    <Folder
      className={cn("size-11 shrink-0", className)}
      fill="var(--doc-folder)"
      fillOpacity={0.32}
      color="var(--doc-folder)"
      aria-hidden="true"
    />
  )
}

/** 文档图标：按类型着色的圆角方块，内含类型缩写；compact 用于列表行内的小图标 */
function FileTypeIcon({ type, compact = false }: { type: DocFileType; compact?: boolean }) {
  const meta = DOC_TYPE_META[type]
  return (
    <span
      className={cn(
        "grid shrink-0 place-items-center rounded-lg font-bold tracking-wide text-white",
        compact ? "size-5 text-[0.4375rem]" : "size-11 text-label"
      )}
      style={{ background: meta.color }}
      aria-hidden="true"
    >
      {meta.label}
    </span>
  )
}

/**
 * 知识文档页：以 Windows 资源管理器的方式管理全部文档（与知识库相互独立）。
 * 左侧为文件夹树，右侧为地址栏与图标网格；文档可移动、重命名、删除，
 * 导入时绑定切片策略，处理模型在「模型设置」中统一配置。知识库通过关联来引用这里的文档。
 */
export function KnowledgeDocsPanel() {
  const { toast } = useToast()
  const [nodes, setNodes] = useDocNodes()
  const [bases] = useKnowledgeBases()
  const [chunkPolicies] = useChunkPolicies()
  const [docModels, setDocModels] = useDocModelSettings()
  const [docChunks, setDocChunks] = useDocChunks()
  /** 当前所在的文件夹链（自上而下的文件夹 id；空数组 = 根目录） */
  const [path, setPath] = useState<string[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string[]>([])
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)
  const [dialog, setDialog] = useState<DocsDialog>(null)

  const llmLabel = useModelLabel(docModels.llmModelId)
  const vlmLabel = useModelLabel(docModels.vlmModelId)
  const ocrLabel = useModelLabel(docModels.ocrModelId)

  const nodeOf = (id: string): DocNode | undefined => nodes.find((node) => node.id === id)

  /** 路径中仍然存在的文件夹（中途被删除或移走时自动截断） */
  const visiblePath = useMemo(() => {
    const result: string[] = []
    for (const id of path) {
      const node = nodes.find((item) => item.id === id)
      if (!node || !isFolder(node)) {
        break
      }
      result.push(id)
    }
    return result
  }, [path, nodes])

  const currentId = visiblePath[visiblePath.length - 1] ?? DOC_ROOT
  const items = useMemo(() => childrenOf(nodes, currentId), [nodes, currentId])
  const totalDocCount = useMemo(
    () => nodes.filter((node) => node.kind === "file").length,
    [nodes]
  )
  /** 文档 id → 真实切片数（切片管理数据；展示优先于导入时的估算值） */
  const chunkCountByDoc = useMemo(() => {
    const map = new Map<string, number>()
    for (const chunk of docChunks) {
      map.set(chunk.docId, (map.get(chunk.docId) ?? 0) + 1)
    }
    return map
  }, [docChunks])

  const selectedNode = selectedId === null ? null : (nodeOf(selectedId) ?? null)
  const nameOf = (id: string): string =>
    id === DOC_ROOT ? ROOT_LABEL : (nodeOf(id)?.name ?? "已删除的位置")

  /** 关联了某文档的知识库 */
  const basesOfDoc = (docId: string): KnowledgeBase[] =>
    bases.filter((base) => isDocInBase(base, nodes, docId))

  /** 状态栏摘要所需 */
  const selectedPolicy =
    selectedNode && !isFolder(selectedNode)
      ? (chunkPolicies.find((item) => item.id === selectedNode.chunkPolicyId) ?? null)
      : null
  const selectedLinkedBases =
    selectedNode && !isFolder(selectedNode) ? basesOfDoc(selectedNode.id).length : 0
  const selectedFolderDocCount =
    selectedNode && isFolder(selectedNode)
      ? collectDescendants(nodes, selectedNode.id).filter(
          (id) => nodeOf(id)?.kind === "file"
        ).length
      : 0

  const openFolder = (id: string) => {
    const index = visiblePath.indexOf(id)
    setPath(index === -1 ? [...visiblePath, id] : visiblePath.slice(0, index + 1))
    setSelectedId(null)
    setDialog(null)
  }

  const goRoot = () => {
    setPath([])
    setSelectedId(null)
    setDialog(null)
  }

  const toggleExpanded = (id: string) => {
    setExpanded((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    )
  }

  const moveTo = (nodeId: string, targetId: string) => {
    const node = nodeOf(nodeId)
    if (!node) {
      return
    }
    if (!canMoveTo(nodes, nodeId, targetId)) {
      toast("warning", "无法移动", "不能将文件夹移动到它自身或它的子文件夹中")
      return
    }
    setNodes((current) =>
      current.map((item) => (item.id === nodeId ? { ...item, parentId: targetId } : item))
    )
    setSelectedId(null)
    setDialog(null)
    toast("success", "已移动", `「${node.name}」已移动到「${nameOf(targetId)}」`)
  }

  /* ---------- 拖拽移动 ---------- */
  const dragSourceProps = (id: string) => ({
    draggable: true,
    onDragStart: (event: DragEvent<HTMLButtonElement>) => {
      event.dataTransfer.setData(DRAG_TYPE, id)
      event.dataTransfer.effectAllowed = "move"
    },
    onDragEnd: () => setDropTargetId(null),
  })

  const dropTargetProps = (id: string) => ({
    onDragEnter: (event: DragEvent<HTMLElement>) => {
      if (event.dataTransfer.types.includes(DRAG_TYPE)) {
        event.preventDefault()
        setDropTargetId(id)
      }
    },
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (event.dataTransfer.types.includes(DRAG_TYPE)) {
        event.preventDefault()
        event.dataTransfer.dropEffect = "move"
      }
    },
    onDragLeave: () =>
      setDropTargetId((current) => (current === id ? null : current)),
    onDrop: (event: DragEvent<HTMLElement>) => {
      event.preventDefault()
      setDropTargetId(null)
      const sourceId = event.dataTransfer.getData(DRAG_TYPE)
      if (sourceId && sourceId !== id) {
        moveTo(sourceId, id)
      }
    },
  })

  /* ---------- 新建 / 重命名 / 删除 ---------- */
  const createFolder = (name: string) => {
    const folder: DocFolder = {
      kind: "folder",
      id: nextId("folder"),
      name,
      parentId: currentId,
      createdAt: nowStamp(),
    }
    setNodes((current) => [...current, folder])
    setDialog(null)
    toast("success", "文件夹已创建", `已在「${nameOf(currentId)}」中新建「${name}」`)
  }

  const renameSelected = (name: string) => {
    if (!selectedNode) {
      return
    }
    setNodes((current) =>
      current.map((node) => (node.id === selectedNode.id ? { ...node, name } : node))
    )
    setDialog(null)
    toast("success", "名称已更新", `已重命名为「${name}」`)
  }

  const deleteSelected = () => {
    if (!selectedNode) {
      return
    }
    const ids = [selectedNode.id, ...collectDescendants(nodes, selectedNode.id)]
    const files = nodes.filter((node) => node.kind === "file" && ids.includes(node.id)).length
    setNodes((current) => current.filter((node) => !ids.includes(node.id)))
    // 被删除文档的切片一并清除（召回候选随文档移除）
    setDocChunks((current) => current.filter((chunk) => !ids.includes(chunk.docId)))
    toast(
      "info",
      "已删除",
      selectedNode.kind === "folder"
        ? `文件夹「${selectedNode.name}」及其中 ${files} 个文档已删除，关联它们的知识库将不再包含这些文档`
        : `文档「${selectedNode.name}」已删除，关联它的知识库将不再包含该文档`
    )
    setSelectedId(null)
    setDialog(null)
  }

  /* ---------- 导入文档（绑定切片策略） ---------- */
  const importFiles = (files: ImportedFile[], chunkPolicyId: string) => {
    const created: DocFile[] = files.map((file): DocFile => ({
      kind: "file",
      id: nextId("doc"),
      name: file.name,
      type: file.type,
      size: file.size,
      parentId: currentId,
      chunkPolicyId,
      status: "processing",
      createdAt: nowStamp(),
    }))
    const policy = chunkPolicies.find((item) => item.id === chunkPolicyId)
    setNodes((current) => [...current, ...created])
    setDialog(null)
    toast(
      "success",
      `已导入 ${created.length} 个文档`,
      `已导入到「${nameOf(currentId)}」，正在按「${policy?.name ?? "切片策略"}」解析并切片…`
    )
    // 原型 mock：稍后把文档置为处理完成，并按文件大小估算切片数
    setTimeout(() => {
      // 解析完成：生成切片（初始为启用状态），切片数同步回文档（替代导入时的估算值）
      const generated = created.flatMap((doc) =>
        buildDocChunks({ ...doc, status: "ready" })
      )
      setNodes((current) =>
        current.map((node): DocNode => {
          if (node.kind !== "file" || !created.some((item) => item.id === node.id)) {
            return node
          }
          return {
            ...node,
            status: "ready",
            chunkCount: generated.filter((chunk) => chunk.docId === node.id).length,
          }
        })
      )
      setDocChunks((current) => [...current, ...generated])
      toast("success", "文档处理完成", `切片策略「${policy?.name ?? "-"}」：已完成父子切片`)
    }, 1800)
  }

  /* ---------- 渲染辅助 ---------- */
  const treeRowClass =
    "flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-body-sm text-text-2 outline-none transition-colors hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
  const dropHighlight = "bg-[color-mix(in_srgb,var(--accent)_22%,transparent)]"
  const tileClass = (active: boolean) =>
    cn(
      "flex w-full cursor-pointer flex-col items-center gap-1.5 rounded-lg px-1 pt-2.5 pb-2 text-center outline-none transition-colors select-none focus-visible:ring-2 focus-visible:ring-ring",
      "hover:bg-surface-hover focus-visible:bg-surface-hover",
      active && "bg-surface-selected"
    )
  const tileNameClass =
    "line-clamp-2 min-h-[2.1em] w-full break-all text-body-sm leading-[1.05rem] text-text-1"

  /** 左侧文件夹树（某个位置下的子文件夹，逐层缩进） */
  const renderTree = (parentId: string, depth: number): ReactNode =>
    childrenOf(nodes, parentId)
      .filter(isFolder)
      .map((folder) => {
        const hasFolders = childrenOf(nodes, folder.id).some(isFolder)
        const isCurrent = currentId === folder.id
        const isOpen = expanded.includes(folder.id)
        return (
          <div key={folder.id}>
            <div className="flex items-center" style={{ paddingLeft: `${depth * 0.75}rem` }}>
              {hasFolders ? (
                <button
                  type="button"
                  aria-label={`${isOpen ? "折叠" : "展开"}文件夹 ${folder.name}`}
                  onClick={() => toggleExpanded(folder.id)}
                  className="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-text-3 outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ChevronRight
                    className={cn("size-3 transition-transform", isOpen && "rotate-90")}
                  />
                </button>
              ) : (
                <span className="size-5 shrink-0" />
              )}
              <button
                type="button"
                onClick={() => openFolder(folder.id)}
                {...dropTargetProps(folder.id)}
                className={cn(
                  treeRowClass,
                  "flex-1",
                  isCurrent && "bg-surface-selected text-text-1",
                  dropTargetId === folder.id && dropHighlight
                )}
              >
                <Folder
                  className="size-3.5 shrink-0"
                  fill="var(--doc-folder)"
                  fillOpacity={0.32}
                  color="var(--doc-folder)"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate text-left">{folder.name}</span>
              </button>
            </div>
            {isOpen ? renderTree(folder.id, depth + 1) : null}
          </div>
        )
      })

  const crumbs = [{ id: DOC_ROOT, name: ROOT_LABEL }, ...visiblePath.map((id) => ({ id, name: nameOf(id) }))]

  const moveTargets =
    dialog === "move" && selectedNode
      ? collectMoveTargets(nodes, selectedNode.id, `${ROOT_LABEL}（根目录）`)
      : []

  return (
    <>
      <PanelTitle
        title="知识文档"
        desc="以文件夹的形式统一管理文档，与知识库相互独立；知识库通过「关联文档」来引用这里的文档。"
      />

      {/* 命令栏：新建 / 导入 / 模型设置（空间不足时自动换行） */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button variant="secondary" size="sm" onClick={() => setDialog("new-folder")}>
            <FolderPlus className="size-4" />
            新建文件夹
          </Button>
          <Button variant="secondary" size="sm" onClick={() => setDialog("import")}>
            <FileUp className="size-4" />
            导入文档
          </Button>
        </div>
        <Button variant="secondary" size="sm" onClick={() => setDialog("models")}>
          <SlidersHorizontal className="size-4" />
          模型设置
        </Button>
      </div>

      {/* 当前生效的文档处理模型 */}
      <div className="lite mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg px-3.5 py-2 text-body-sm text-text-3">
        <span className="flex items-center gap-1 font-semibold text-text-2">
          <SlidersHorizontal className="size-3" />
          处理模型
        </span>
        <span>
          内容整理 <ModelName label={llmLabel} />
        </span>
        <span>
          图片理解 <ModelName label={vlmLabel} />
        </span>
        <span>
          文字识别 <ModelName label={ocrLabel} />
        </span>
      </div>

      {/* 资源管理器：高度随窗口高度伸缩（小窗口不占用过多纵向空间），左侧文件夹树 + 右侧地址栏与图标网格 */}
      <div className="@container flex h-[clamp(14rem,calc(100dvh_-_19rem),27rem)] overflow-hidden rounded-xl border border-border">
        <nav
          aria-label="文件夹"
          className="w-[8.5rem] shrink-0 overflow-y-auto border-r border-border bg-surface-tint p-1.5 @xl:w-[12rem]"
        >
          <div className="flex items-center">
            <span className="size-5 shrink-0" />
            <button
              type="button"
              onClick={goRoot}
              {...dropTargetProps(DOC_ROOT)}
              className={cn(
                treeRowClass,
                "flex-1",
                currentId === DOC_ROOT &&
                  "bg-surface-selected font-semibold text-text-1",
                dropTargetId === DOC_ROOT && dropHighlight
              )}
            >
              <FolderOpen className="size-3.5 shrink-0 text-doc-folder" />
              <span className="min-w-0 flex-1 truncate text-left">{ROOT_LABEL}</span>
            </button>
          </div>
          {renderTree(DOC_ROOT, 1)}
        </nav>

        <div className="flex min-w-0 flex-1 flex-col">
          {/* 地址栏 + 所选条目的操作 */}
          <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-2.5">
            <div className="field-surface flex h-8 min-w-0 flex-1 items-center gap-0.5 overflow-hidden rounded-lg px-1.5">
              {crumbs.map((crumb, index) => {
                const isCurrentCrumb = index === crumbs.length - 1
                return (
                  <span key={crumb.id} className="flex min-w-0 items-center gap-0.5">
                    {index > 0 ? (
                      <ChevronRight className="size-3 shrink-0 text-text-3" />
                    ) : null}
                    <button
                      type="button"
                      onClick={() => (crumb.id === DOC_ROOT ? goRoot() : openFolder(crumb.id))}
                      {...(isCurrentCrumb ? {} : dropTargetProps(crumb.id))}
                      className={cn(
                        "cursor-pointer truncate rounded px-1 py-0.5 text-body-sm outline-none transition-colors hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring",
                        isCurrentCrumb ? "text-text-1" : "text-text-2",
                        !isCurrentCrumb && dropTargetId === crumb.id && dropHighlight
                      )}
                    >
                      {crumb.name}
                    </button>
                  </span>
                )
              })}
            </div>
            {selectedNode ? (
              <div className="flex shrink-0 items-center gap-0.5">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="移动到"
                  title="移动到其他文件夹"
                  onClick={() => setDialog("move")}
                >
                  <FolderInput className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="重命名"
                  title="重命名"
                  onClick={() => setDialog("rename")}
                >
                  <Pencil className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="删除"
                  title="删除"
                  onClick={() => setDialog("delete")}
                  className="text-text-3 transition-colors hover:text-status-danger"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            ) : null}
          </div>

          {/* 图标网格 */}
          <div
            className="min-h-0 flex-1 overflow-y-auto p-3"
            onClick={() => setSelectedId(null)}
          >
            {items.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
                <FolderIcon className="opacity-40" />
                <p className="text-body-sm text-text-3">此文件夹为空。</p>
                <p className="text-body-sm text-text-3">可新建子文件夹，或导入文档。</p>
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(6.25rem,1fr))] gap-1">
                {items.map((node) => {
                  const active = selectedId === node.id
                  const folder = isFolder(node)
                  return (
                    <button
                      key={node.id}
                      type="button"
                      title={folder ? `${node.name}（拖动文档或文件夹到此可移动）` : undefined}
                      {...dragSourceProps(node.id)}
                      {...(folder ? dropTargetProps(node.id) : {})}
                      onClick={(event) => {
                        event.stopPropagation()
                        setSelectedId(node.id)
                      }}
                      onDoubleClick={() => {
                        // 双击不保证带有单击：显式选中，保证详情弹窗有选中对象
                        setSelectedId(node.id)
                        if (folder) {
                          openFolder(node.id)
                        } else {
                          setDialog("file-detail")
                        }
                      }}
                      className={cn(
                        tileClass(active),
                        folder && dropTargetId === node.id && "ring-2 ring-accent ring-inset"
                      )}
                    >
                      {folder ? (
                        <FolderIcon />
                      ) : (
                        <FileTypeIcon type={node.type} />
                      )}
                      <span className={tileNameClass}>{node.name}</span>
                      {folder ? (
                        <span className="text-caption text-text-3">
                          {childrenOf(nodes, node.id).length} 项
                        </span>
                      ) : (
                        <span
                          className={cn(
                            "text-caption",
                            fileStatus(node, chunkCountByDoc.get(node.id)).className
                          )}
                        >
                          {fileStatus(node, chunkCountByDoc.get(node.id)).text}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {/* 状态栏：条目数 + 所选条目信息 */}
          <div className="flex h-7 shrink-0 items-center justify-between gap-3 border-t border-border px-3 text-caption text-text-3">
            <span>
              {items.length} 个项目 · 共 {totalDocCount} 个文档
            </span>
            <span className="min-w-0 truncate">
              <SelectionSummary
                node={selectedNode}
                folderDocCount={selectedFolderDocCount}
                policy={selectedPolicy}
                linkedBaseCount={selectedLinkedBases}
                actualChunkCount={
                  selectedNode && !isFolder(selectedNode)
                    ? chunkCountByDoc.get(selectedNode.id)
                    : undefined
                }
              />
            </span>
          </div>
        </div>
      </div>

      <p className="mt-2.5 flex items-center gap-1.5 text-caption text-text-3">
        <Info className="size-3 shrink-0" />
        双击进入文件夹；选中文件或文件夹后可拖到目标文件夹、左侧的文件夹或地址栏中的上级来移动。
      </p>

      {/* 新建文件夹 / 重命名 */}
      {dialog === "new-folder" ? (
        <NameDialog
          title="新建文件夹"
          initial=""
          onSubmit={createFolder}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "rename" && selectedNode ? (
        <NameDialog
          title={selectedNode.kind === "folder" ? "重命名文件夹" : "重命名文档"}
          initial={selectedNode.name}
          onSubmit={renameSelected}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {/* 移动到 */}
      {dialog === "move" && selectedNode ? (
        <MoveDialog
          name={selectedNode.name}
          targets={moveTargets}
          onConfirm={(targetId) => moveTo(selectedNode.id, targetId)}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {/* 删除确认 */}
      {dialog === "delete" && selectedNode ? (
        <ConfirmDialog
          title={selectedNode.kind === "folder" ? "删除文件夹" : "删除文档"}
          message={
            selectedNode.kind === "folder"
              ? `确认删除文件夹「${selectedNode.name}」？其中的文件夹与文档将一并删除，关联它们的知识库将不再包含这些文档，且无法恢复。`
              : `确认删除文档「${selectedNode.name}」？其切片将一并移除，关联它的知识库将不再包含该文档，且无法恢复。`
          }
          onConfirm={deleteSelected}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {/* 导入文档 */}
      {dialog === "import" ? (
        <ImportDialog
          locationName={nameOf(currentId)}
          policies={chunkPolicies}
          onImport={importFiles}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {/* 模型设置 */}
      {dialog === "models" ? (
        <DocModelsDialog
          settings={docModels}
          onSave={(next) => {
            setDocModels(next)
            setDialog(null)
            toast("success", "模型设置已保存", "后续导入的文档将按新的模型配置处理")
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {/* 文档详情（右侧悬浮抽屉） */}
      {dialog === "file-detail" && selectedNode && !isFolder(selectedNode) ? (
        <DocDetailDrawer
          file={selectedNode}
          path={docPath(nodes, selectedNode.id)}
          linkedBases={basesOfDoc(selectedNode.id)}
          policy={chunkPolicies.find((item) => item.id === selectedNode.chunkPolicyId) ?? null}
          chunks={docChunks.filter((chunk) => chunk.docId === selectedNode.id)}
          onToggleChunk={(chunkId, enabled) =>
            setDocChunks((current) =>
              current.map((chunk) =>
                chunk.id === chunkId ? { ...chunk, enabled } : chunk
              )
            )
          }
          onEnableAll={(ids) =>
            setDocChunks((current) =>
              current.map((chunk) => (ids.includes(chunk.id) ? { ...chunk, enabled: true } : chunk))
            )
          }
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  )
}

/** 处理模型摘要中的模型名（未设置时弱化显示） */
function ModelName({ label }: { label: string | null }) {
  return label ? (
    <span className="font-semibold text-text-1">{label}</span>
  ) : (
    <span>未设置</span>
  )
}

/** 状态栏中所选条目的摘要 */
function SelectionSummary({
  node,
  folderDocCount,
  policy,
  linkedBaseCount,
  actualChunkCount,
}: {
  node: DocNode | null
  folderDocCount: number
  policy: ChunkPolicy | null
  linkedBaseCount: number
  actualChunkCount?: number
}) {
  if (node && isFolder(node)) {
    return <>文件夹 · 含 {folderDocCount} 个文档 · 可拖动到其他文件夹以移动</>
  }
  if (node) {
    return (
      <>
        {DOC_TYPE_META[node.type].label} · {formatBytes(node.size)} · 切片策略：
        {policy?.name ?? "已删除"} ·{" "}
        {fileStatus(node, actualChunkCount).text} · 被 {linkedBaseCount} 个知识库关联
      </>
    )
  }
  return <>双击文件夹进入，双击文档查看详情</>
}

/** 单行名称输入弹窗（新建文件夹 / 重命名） */
function NameDialog({
  title,
  initial,
  onSubmit,
  onClose,
}: {
  title: string
  initial: string
  onSubmit: (name: string) => void
  onClose: () => void
}) {
  const [name, setName] = useState(initial)
  const submit = () => {
    if (name.trim()) {
      onSubmit(name.trim())
    }
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(26rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <Input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                submit()
              }
            }}
            placeholder="名称"
            aria-label="名称"
          />
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button disabled={!name.trim()} onClick={submit}>
            确定
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 移动弹窗：按树形顺序列出可移动到的位置（根目录 + 文件夹） */
function MoveDialog({
  name,
  targets,
  onConfirm,
  onClose,
}: {
  name: string
  targets: { id: string; name: string; depth: number; isRoot: boolean }[]
  onConfirm: (targetId: string) => void
  onClose: () => void
}) {
  const [targetId, setTargetId] = useState<string | null>(null)
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(28rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>移动「{name}」</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <p className="text-body-sm text-text-3">选择目标位置：</p>
          <div className="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
            {targets.map((target) => (
              <button
                key={target.id}
                type="button"
                onClick={() => setTargetId(target.id)}
                className={cn(
                  "flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  targetId === target.id && "bg-surface-selected"
                )}
                style={{ paddingLeft: `${0.5 + target.depth * 0.875}rem` }}
              >
                {target.isRoot ? (
                  <FolderOpen className="size-3.5 shrink-0 text-doc-folder" />
                ) : (
                  <Folder
                    className="size-3.5 shrink-0"
                    fill="var(--doc-folder)"
                    fillOpacity={0.32}
                    color="var(--doc-folder)"
                    aria-hidden="true"
                  />
                )}
                <span className="min-w-0 flex-1 truncate text-body-sm text-text-1">
                  {target.name}
                </span>
              </button>
            ))}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button disabled={targetId === null} onClick={() => targetId && onConfirm(targetId)}>
            <FolderInput className="size-3.5" />
            移动到此处
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 导入文档弹窗：选择文件并绑定切片策略 */
function ImportDialog({
  locationName,
  policies,
  onImport,
  onClose,
}: {
  locationName: string
  policies: ChunkPolicy[]
  onImport: (files: ImportedFile[], chunkPolicyId: string) => void
  onClose: () => void
}) {
  const [files, setFiles] = useState<ImportedFile[]>([])
  const [policyId, setPolicyId] = useState<string>(NO_MODEL)
  const inputRef = useRef<HTMLInputElement>(null)

  const policyOptions: PopoverSelectOption<string>[] = bindOptions(
    policies,
    policyId === NO_MODEL ? null : policyId,
    "请选择切片策略"
  )
  const canSubmit = files.length > 0 && policyId !== NO_MODEL

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(32rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>导入文档</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <p className="text-body-sm leading-relaxed text-text-3">
            导入到「{locationName}」。原型阶段只登记文件信息，不读取文件内容。
          </p>

          <input
            ref={inputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              const picked = Array.from(event.target.files ?? []).map((file) => ({
                name: file.name,
                size: file.size,
                type: detectDocType(file.name),
              }))
              setFiles((current) => [...current, ...picked])
              event.target.value = ""
            }}
          />
          <div className="lite flex min-h-24 flex-col gap-1 overflow-hidden rounded-lg p-1.5">
            {files.length === 0 ? (
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                className="flex flex-1 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border px-3 py-4 text-text-3 outline-none transition-colors hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
              >
                <FileUp className="size-4" />
                点击选择要导入的文档（可多选）
              </button>
            ) : (
              <>
                {files.map((file, index) => (
                  <div
                    key={`${file.name}-${index}`}
                    className="flex h-8 items-center gap-2 rounded-lg px-2 hover:bg-surface-hover"
                  >
                    <FileTypeIcon type={file.type} compact />
                    <span className="min-w-0 flex-1 truncate text-body-sm text-text-1">
                      {file.name}
                    </span>
                    <span className="shrink-0 text-caption text-text-3">
                      {formatBytes(file.size)}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`移除 ${file.name}`}
                      onClick={() =>
                        setFiles((current) => current.filter((_, i) => i !== index))
                      }
                    >
                      <X className="size-3.5" />
                    </Button>
                  </div>
                ))}
                <Button
                  variant="ghost"
                  size="xs"
                  className="self-start"
                  onClick={() => inputRef.current?.click()}
                >
                  <FileUp className="size-3.5" />
                  继续添加
                </Button>
              </>
            )}
          </div>

          <Field label="切片策略" desc="导入时绑定，之后按该策略进行父子切片。">
            <PopoverSelect
              value={policyId}
              options={policyOptions}
              onChange={setPolicyId}
              className="w-64"
              triggerClassName="w-full"
            />
          </Field>
          {policies.length === 0 ? (
            <p className="text-caption text-status-warning">
              暂无切片策略，请先在「设置 → 知识大脑 → 切片策略」中创建。
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button disabled={!canSubmit} onClick={() => onImport(files, policyId)}>
            导入 {files.length > 0 ? `${files.length} 个文档` : "文档"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 模型设置弹窗：选择用于文档处理的 LLM / VLM / OCR 模型 */
function DocModelsDialog({
  settings,
  onSave,
  onClose,
}: {
  settings: DocModelSettings
  onSave: (settings: DocModelSettings) => void
  onClose: () => void
}) {
  const [llmModelId, setLlmModelId] = useState<string | null>(settings.llmModelId)
  const [vlmModelId, setVlmModelId] = useState<string | null>(settings.vlmModelId)
  const [ocrModelId, setOcrModelId] = useState<string | null>(settings.ocrModelId)

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(32rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>模型设置</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-4">
          <p className="text-body-sm leading-relaxed text-text-2">
            选择用于文档处理的模型。导入后的文档将依次经过：解析 → 图片处理 → 内容整理与清洗 →
            父子切片。
          </p>

          <Field
            label="内容整理模型（LLM / VLM）"
            desc="整理与清洗文档正文：去除页眉页脚与乱码、修正标题层级。可选择 LLM，也可选择 VLM。"
          >
            <ModelSelect
              categories={["llm", "vlm"]}
              modelId={llmModelId}
              onChange={setLlmModelId}
              noneLabel="不整理"
            />
          </Field>

          <div className="flex flex-col gap-3 border-t border-border pt-3.5">
            <div>
              <p className="text-body-sm font-semibold text-text-1">文档中的图片</p>
              <p className="mt-1 text-body-sm leading-relaxed text-text-3">
                图片可能是实体照片，也可能是文本截图。VLM 与 OCR
                结合处理：VLM 理解画面内容，OCR 精确转写其中的文字，两者结果合并后写入切片。
              </p>
            </div>
            <Field label="图片理解模型（VLM）" desc="识别图片中的实体、场景与图表。">
              <ModelSelect
                categories={["vlm"]}
                modelId={vlmModelId}
                onChange={setVlmModelId}
                noneLabel="不使用"
              />
            </Field>
            <Field label="文字识别模型（OCR）" desc="转写图片中的文字，适用于文本截图、扫描件与票据。">
              <ModelSelect
                categories={["ocr"]}
                modelId={ocrModelId}
                onChange={setOcrModelId}
                noneLabel="不使用"
              />
            </Field>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button onClick={() => onSave({ llmModelId, vlmModelId, ocrModelId })}>保存</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 文档详情抽屉的页签 */
type DrawerTabId = "preview" | "chunks"

/**
 * 文档详情：右侧悬浮抽屉（浮于页面之上，点击遮罩或 Esc 关闭）。
 * 头部可全屏 / 收起全屏；内容为文档预览与切片管理两个页签，
 * 切片可预览、停用、启用（停用后立即退出知识库召回）。
 */
function DocDetailDrawer({
  file,
  path,
  linkedBases,
  policy,
  chunks,
  onToggleChunk,
  onEnableAll,
  onClose,
}: {
  file: DocFile
  /** 自根目录起的完整路径（含文件名） */
  path: string[]
  linkedBases: KnowledgeBase[]
  policy: ChunkPolicy | null
  /** 该文档的切片（已按序号排序） */
  chunks: DocChunk[]
  onToggleChunk: (chunkId: string, enabled: boolean) => void
  /** 批量启用（id 集合内的切片全部置为启用） */
  onEnableAll: (ids: string[]) => void
  onClose: () => void
}) {
  const { toast } = useToast()
  const [full, setFull] = useState(false)
  const [tab, setTab] = useState<DrawerTabId>("preview")
  const [expandedChunkId, setExpandedChunkId] = useState<string | null>(null)
  const ready = file.status === "ready"
  const enabledCount = chunks.filter((chunk) => chunk.enabled).length
  const disabledCount = chunks.length - enabledCount

  // Esc 关闭抽屉（切片预览展开时先收起展开）
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return
      }
      if (expandedChunkId) {
        setExpandedChunkId(null)
        return
      }
      onClose()
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [expandedChunkId, onClose])

  const preview = ready ? buildDocPreview(file) : ""

  const infoChipClass =
    "flex min-w-0 items-center gap-1 rounded-full border border-border bg-surface-tint px-2 py-0.5 text-caption font-semibold text-text-2"
  const infoChips: ReactNode[] = [
    <span key="type" className={infoChipClass}>
      {file.name.split(".").pop()?.toUpperCase() ?? "-"} 文档
    </span>,
    <span key="size" className={infoChipClass}>
      {formatBytes(file.size)}
    </span>,
    <span key="status" className={cn(infoChipClass, fileStatus(file, chunks.length).className)}>
      {fileStatus(file, chunks.length).text}
    </span>,
    <span key="policy" className={cn(infoChipClass, "max-w-full")}>
      <Scissors className="size-3 shrink-0" />
      <span className="truncate">
        {policy
          ? `${policy.name}（分段 ≤ ${
              policy.parentMaxTokens >= 1024 ? `${policy.parentMaxTokens / 1024}K` : policy.parentMaxTokens
            } · 分块 ≤ ${policy.childMaxTokens}）`
          : "原切片策略已删除"}
      </span>
    </span>,
    <span key="bases" className={cn(infoChipClass, "max-w-full")}>
      <span className="truncate">
        {linkedBases.length > 0
          ? `关联：${linkedBases.map((base) => base.name).join("、")}`
          : "未被任何知识库关联"}
      </span>
    </span>,
  ]

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={`文档详情：${file.name}`}
    >
      {/* 遮罩 */}
      <button
        type="button"
        aria-label="关闭文档详情"
        onClick={onClose}
        className="absolute inset-0 cursor-default animate-in fade-in duration-200 bg-black/40 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />

      {/* 抽屉面板 */}
      <div
        className={cn(
          "relative flex animate-in slide-in-from-right-8 fade-in flex-col surface-overlay duration-300 outline-none",
          full ? "h-full w-full" : "h-full w-[min(42rem,94vw)] border-l border-border"
        )}
      >
        {/* 头部：文件标识 + 全屏 / 收起全屏 + 关闭 */}
        <header className="flex h-14 shrink-0 items-center gap-2.5 border-b border-border px-4">
          <FileTypeIcon type={file.type} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-body-sm font-semibold text-text-1">{file.name}</p>
            <p className="truncate text-caption text-text-3">
              {path.join(" / ")}
            </p>
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={full ? "收起全屏" : "全屏"}
            aria-pressed={full}
            title={full ? "收起全屏" : "全屏"}
            onClick={() => setFull((current) => !current)}
            className={cn("text-text-2", full && "text-accent")}
          >
            {full ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="关闭"
            onClick={onClose}
            className="text-text-2"
          >
            <X className="size-4" />
          </Button>
        </header>

        {/* 信息条 */}
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-4 py-2 text-caption font-semibold">
          {infoChips}
        </div>

        {/* 页签 */}
        <nav className="flex h-10 shrink-0 items-center gap-1 border-b border-border px-3">
          <DrawerTabButton
            active={tab === "preview"}
            onClick={() => setTab("preview")}
            label="文档预览"
          />
          <DrawerTabButton
            active={tab === "chunks"}
            onClick={() => setTab("chunks")}
            label={`切片管理 · ${chunks.length}`}
          />
        </nav>

        {/* 内容区 */}
        {tab === "preview" ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {ready ? (
              <MdLite text={preview} />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                <Info className="size-5 text-text-3" />
                <p className="text-body-sm text-text-2">
                  {file.status === "processing"
                    ? "文档解析中，解析完成后可在此预览全文。"
                    : "文档解析失败，请重新导入或调整切片策略。"}
                </p>
              </div>
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* 切片工具条：统计 + 批量启用 */}
            {ready ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2 text-body-sm text-text-3">
                <span className="flex items-center gap-1.5 font-semibold text-text-2">
                  <Scissors className="size-3" />
                  共 {chunks.length} 个切片 · 启用 {enabledCount} / 停用 {disabledCount}
                </span>
                {disabledCount > 0 ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    className="h-6 px-2 text-caption"
                    onClick={() => {
                      onEnableAll(chunks.map((chunk) => chunk.id))
                      toast("success", "已全部启用", `${disabledCount} 个停用切片已恢复参与召回`)
                    }}
                  >
                    全部启用
                  </Button>
                ) : null}
                <span className="ml-auto">
                  {disabledCount > 0
                    ? `停用的 ${disabledCount} 个切片不参与知识库召回`
                    : "全部切片参与知识库召回"}
                </span>
              </div>
            ) : null}

            {/* 切片列表 */}
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              {!ready ? (
                <p className="py-10 text-center text-body-sm text-text-3">
                  {file.status === "processing"
                    ? "切片将在解析完成后生成。"
                    : "解析失败的文档没有可用切片。"}
                </p>
              ) : chunks.length === 0 ? (
                <p className="py-10 text-center text-body-sm text-text-3">
                  暂无切片数据。
                </p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {chunks.map((chunk) => (
                    <ChunkRow
                      key={chunk.id}
                      chunk={chunk}
                      expanded={expandedChunkId === chunk.id}
                      onToggleExpanded={() =>
                        setExpandedChunkId((current) =>
                          current === chunk.id ? null : chunk.id
                        )
                      }
                      onToggleEnabled={(enabled) => {
                        onToggleChunk(chunk.id, enabled)
                        if (!enabled) {
                          toast("info", "切片已停用", `「${chunk.title}」将不再参与知识库召回`)
                        }
                      }}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** 抽屉页签按钮 */
function DrawerTabButton({
  active,
  onClick,
  label,
}: {
  active: boolean
  onClick: () => void
  label: string
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-body-sm font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active
          ? "border-border bg-surface-tint text-text-1"
          : "border-transparent text-text-3 hover:bg-surface-hover hover:text-text-2"
      )}
    >
      {label}
    </button>
  )
}

/** 切片行：序号 + 标题 + tokens + 预览展开 + 启用开关 */
function ChunkRow({
  chunk,
  expanded,
  onToggleExpanded,
  onToggleEnabled,
}: {
  chunk: DocChunk
  expanded: boolean
  onToggleExpanded: () => void
  onToggleEnabled: (enabled: boolean) => void
}) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(chunk.content)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      // 剪贴板不可用时忽略
    }
  }
  return (
    <div
      className={cn(
        "rounded-lg border transition-colors",
        chunk.enabled
          ? "border-border bg-surface-tint"
          : "border-dashed border-border bg-transparent opacity-75"
      )}
    >
      <div className="flex items-center gap-2 px-2.5 py-1.5">
        <span
          className="grid size-6 shrink-0 place-items-center rounded-md bg-surface-selected text-label font-semibold text-text-2"
          aria-hidden="true"
        >
          {chunk.seq}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-body-sm font-semibold",
            chunk.enabled ? "text-text-1" : "text-text-3"
          )}
          title={chunk.title}
        >
          {chunk.title || "未命名切片"}
        </span>
        <span className="shrink-0 text-caption text-text-3">
          {formatTokensCompact(chunk.tokens)} tok
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={expanded ? "收起切片预览" : "预览切片"}
          aria-pressed={expanded}
          onClick={onToggleExpanded}
          className={cn(
            "text-text-3",
            expanded && "bg-surface-hover text-accent"
          )}
        >
          {expanded ? <ChevronDown className="size-3.5" /> : <Eye className="size-3.5" />}
        </Button>
        <Switch
          checked={chunk.enabled}
          onCheckedChange={onToggleEnabled}
          aria-label={`${chunk.enabled ? "停用" : "启用"}切片 ${chunk.seq}`}
        />
      </div>
      {expanded ? (
        <div className="border-t border-border px-3 pt-2 pb-2.5">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-caption font-semibold text-text-3">
              切片预览
            </span>
            <button
              type="button"
              onClick={copy}
              className="flex cursor-pointer items-center gap-1 text-caption text-text-3 transition-colors outline-none hover:text-text-1 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              {copied ? "已复制" : "复制内容"}
            </button>
          </div>
          <div className="max-h-64 overflow-y-auto">
            <MdLite text={chunk.content} />
          </div>
        </div>
      ) : null}
    </div>
  )
}
