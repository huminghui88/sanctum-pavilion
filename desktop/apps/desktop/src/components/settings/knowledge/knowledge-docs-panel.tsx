import { useMemo, useState, type DragEvent, type ReactNode } from "react"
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
  Image as ImageIcon,
  ImageOff,
  Info,
  Loader2,
  Maximize2,
  Minimize2,
  Pencil,
  RefreshCw,
  Scissors,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react"

import { MdLite, type MdLinkHost } from "@/components/chat/md-lite"
import { HtmlPreviewFrame } from "@/components/doc/html-preview-frame"
import {
  BlocksView,
  SlidesPanel,
  TablePanel,
} from "@/components/doc/doc-viewers"
import type { DocContent } from "@/lib/doc-view"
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
import { DocProcessDialog } from "./doc-process-dialog"
import { bindOptions, ConfirmDialog, Field, ModelSelect, NO_MODEL, useModelLabel } from "./shared"
import {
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
import { docToMarkdown } from "@/lib/doc-view"
import { LEGACY_SEGMENT_KEY, resolveSegmentKey, type DocLocateTarget } from "@/lib/kb-locate"
import { countExternalImages, resolveKbImage, kbImageSrc } from "@/lib/kb-image"
import { useWorkbench } from "@/lib/store"
import { SETTINGS_DOC_PANE_HEIGHT_CLASS } from "@/lib/layout"
import { nextId, nowStamp } from "@/lib/local-store"
import { docImagesList, docPreviewDoc, docPreviewRaw, kbImport, kbReprocess, kbState, pickFiles } from "@/lib/tauri"
import {
  applyDocProcessEvent,
  beginDocProcess,
  finishDocProcess,
  upsertDocNode,
  type DocProcessState,
} from "@/lib/kb-store"
import {
  useChunkPolicies,
  useDocChunks,
  useDocModelSettings,
  useDocNodes,
  useDocProcess,
  useDocSegments,
  useKnowledgeBases,
} from "@/lib/use-knowledge"
import {
  DOC_ROOT,
  type ChunkPolicy,
  type DocChunk,
  type DocFile,
  type DocFileType,
  type DocFolder,
  type DocImageSummary,
  type DocModelSettings,
  type DocNode,
  type DocProcessStepId,
  type DocSegment,
  type KnowledgeBase,
} from "@/lib/types"

/** 拖拽文档 / 文件夹时写入的数据类型 */
const DRAG_TYPE = "application/x-sanctum-doc"

/**
 * 设置页解析结果 / 切片预览的图片入口（图片处理阶段 4）：只解析知识库
 * `kbimg:` 引用，工作区路径与附件一律返回 null（设置页没有会话级预览能力）。
 * 页面不接大图查看器，图片按内联展示（MdLite 对无 openKbImage 的宿主不加外链）。
 */
const KB_IMAGE_LINK_HOST: MdLinkHost = { resolveImage: resolveKbImage }

type DocsDialog =
  | "new-folder"
  | "import"
  | "models"
  | "move"
  | "rename"
  | "delete"
  | "file-detail"
  | null

type ImportedFile = { name: string; path: string }

const ROOT_LABEL = "知识文档"

/** 文档处理状态在图标下方的展示（actualChunkCount 为真实切片数，缺省回退导入估算值） */
function fileStatus(file: DocFile, actualChunkCount?: number): { text: string; className: string } {
  if (file.status === "processing") {
    return { text: "处理中…", className: "text-brand" }
  }
  if (file.status === "failed") {
    return { text: "处理失败", className: "text-status-danger" }
  }
  return {
    text: `${actualChunkCount ?? file.chunkCount ?? 0} 切片`,
    className: "text-subtle-foreground",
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
        "grid shrink-0 place-items-center rounded-lg font-semibold tracking-wide text-on-solid",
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
  const { docLocateRequest, clearDocLocate, docsModelsRequest, clearDocsModels } =
    useWorkbench()
  const [nodes, setNodes] = useDocNodes()
  const [bases] = useKnowledgeBases()
  const [chunkPolicies] = useChunkPolicies()
  const [docModels, setDocModels] = useDocModelSettings()
  const [docChunks, setDocChunks] = useDocChunks()
  const [docSegments, setDocSegments] = useDocSegments()
  const docProcess = useDocProcess()
  /** 当前所在的文件夹链（自上而下的文件夹 id；空数组 = 根目录） */
  const [path, setPath] = useState<string[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string[]>([])
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)
  const [dialog, setDialog] = useState<DocsDialog>(null)
  /** 「处理进度」弹窗的文档 id（独立于 dialog：可与详情抽屉叠开） */
  const [processDocId, setProcessDocId] = useState<string | null>(null)
  /** 「在切片中定位」的目标（nonce 保证同一分片重复点击也触发抽屉的定位 effect） */
  /** 「在切片中定位」目标：请求未清除时抽屉由它驱动（派生而非 effect 同步） */
  const locateTarget = docLocateRequest
    ? nodes.find((node) => node.id === docLocateRequest.docId)
    : undefined
  const locateNode = locateTarget && !isFolder(locateTarget) ? locateTarget : null
  const locateMissing = docLocateRequest !== null && locateNode === null
  const locateFocus: (DocLocateTarget & { nonce: number }) | null =
    locateNode && docLocateRequest ? { ...docLocateRequest, nonce: docLocateRequest.seq } : null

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

  // 定位请求优先：抽屉、状态栏与网格高亮都指向被定位的文档（关闭抽屉即清除请求）
  const activeSelectedId = locateNode?.id ?? selectedId
  const selectedNode = activeSelectedId === null ? null : (nodeOf(activeSelectedId) ?? null)
  /** 抽屉要展示的文档：定位目标优先，否则手动打开的选中文档 */
  const drawerNode =
    locateNode ??
    (dialog === "file-detail" && selectedNode && !isFolder(selectedNode) ? selectedNode : null)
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
  }

  /* ---------- 拖拽移动 ---------- */
  const dragSourceProps = (id: string) => ({
    draggable: true,
    onDragStart: (event: DragEvent<HTMLElement>) => {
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
  }

  const renameSelected = (name: string) => {
    if (!selectedNode) {
      return
    }
    setNodes((current) =>
      current.map((node) => (node.id === selectedNode.id ? { ...node, name } : node))
    )
    setDialog(null)
  }

  const deleteSelected = () => {
    if (!selectedNode) {
      return
    }
    const ids = [selectedNode.id, ...collectDescendants(nodes, selectedNode.id)]
    setNodes((current) => current.filter((node) => !ids.includes(node.id)))
    // 被删除文档的切片一并清除（召回候选随文档移除）
    setDocChunks((current) => current.filter((chunk) => !ids.includes(chunk.docId)))
    setSelectedId(null)
    setDialog(null)
  }

  /* ---------- 导入文档（原生选择 + 后端真实解析：提取正文 → 父子切片 → 索引 → 向量化） ---------- */
  const refreshChunks = async () => {
    // 切片内容为后端自产（含向量索引状态），整体刷新：分段（注入单元）与子切片一并回填
    const payload = await kbState()
    setDocSegments((payload.docSegments as DocSegment[]) ?? [])
    setDocChunks((payload.docChunks as DocChunk[]) ?? [])
  }

  const importFiles = async (paths: string[], chunkPolicyId: string) => {
    setDialog(null)
    try {
      // 步骤事件经 Channel 实时推送：prepare 事件携带文档节点 → 卡片在导入开始即出现
      const created = await kbImport(paths, currentId, chunkPolicyId, (event) => {
        applyDocProcessEvent(event)
        if (event.step === "prepare" && event.docNode) {
          setSelectedId((current) => current ?? event.docId)
        }
      })
      // 后端权威结果回填（含 ready / failed 状态与真实切片数）
      const importedIds = new Set(created.map((doc) => doc.id))
      setNodes((current) => [
        ...current.filter((node) => !importedIds.has(node.id)),
        ...created,
      ])
      await refreshChunks()
      const failed = created.filter((doc) => doc.status === "failed")
      const okCount = created.length - failed.length
      if (failed.length > 0) {
        toast(
          "warning",
          `已导入 ${okCount} 个文档，${failed.length} 个处理失败`,
          `失败的文档：${failed.map((doc) => doc.name).join("、")}（不支持的格式或无法提取正文）`
        )
      }
    } catch (error) {
      // 命令级失败：以库里权威节点状态回填（避免残留前端先行插入的 processing 卡片）
      try {
        const payload = await kbState()
        setNodes((payload.docNodes as DocNode[]) ?? [])
        setDocSegments((payload.docSegments as DocSegment[]) ?? [])
        setDocChunks((payload.docChunks as DocChunk[]) ?? [])
      } catch {
        // 刷新失败不遮蔽原始错误
      }
      toast(
        "danger",
        "导入失败",
        error instanceof Error ? error.message : "文档处理出错，请稍后重试"
      )
    }
  }

  /* ---------- 重新处理 / 节点重跑（同一文档处理中禁止再次触发） ---------- */
  const reprocessDoc = async (docId: string, fromStep: DocProcessStepId = "extract") => {
    if (docProcess[docId]?.running) {
      toast("warning", "处理中", "该文档正在处理，请等待当前任务完成后再重新执行")
      return
    }
    const node = nodeOf(docId)
    // 前端先行进入处理态：本轮 fromStep 之前保留完成、之后 pending；卡片状态切为处理中
    beginDocProcess(docId, fromStep)
    try {
      const result = await kbReprocess(docId, fromStep, (event) => {
        applyDocProcessEvent(event)
      })
      upsertDocNode(result)
      // 分段与切片由后端重建，整体刷新
      await refreshChunks()
      if (result.status === "failed") {
        toast("danger", "重新处理失败", `「${node?.name ?? docId}」处理失败，可在「处理记录」弹窗查看失败节点`)
      }
    } catch (error) {
      finishDocProcess(docId, error instanceof Error ? error.message : "处理失败")
      // 以库里权威状态回填（准备阶段失败时文档状态未被后端改动）
      try {
        const payload = await kbState()
        setNodes((payload.docNodes as DocNode[]) ?? [])
        setDocSegments((payload.docSegments as DocSegment[]) ?? [])
        setDocChunks((payload.docChunks as DocChunk[]) ?? [])
      } catch {
        // 刷新失败不遮蔽原始错误
      }
      toast(
        "danger",
        "重新处理失败",
        error instanceof Error ? error.message : "文档处理出错，请稍后重试"
      )
    }
  }

  /* ---------- 渲染辅助 ---------- */
  const treeRowClass =
    "flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-body-sm text-muted-foreground outline-hidden transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
  const dropHighlight = "bg-brand/20"
  const tileClass = (active: boolean) =>
    cn(
      "flex w-full cursor-pointer flex-col items-center gap-1.5 rounded-lg px-1 pt-2.5 pb-2 text-center outline-hidden transition-colors select-none focus-visible:ring-2 focus-visible:ring-ring",
      "hover:bg-accent focus-visible:bg-accent",
      active && "bg-accent-strong"
    )
  const tileNameClass =
    "line-clamp-2 min-h-[2.1em] w-full break-all text-body-sm leading-[1.05rem] text-foreground"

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
                <Button
                  variant="ghost"
                  size="icon-3xs"
                  aria-label={`${isOpen ? "折叠" : "展开"}文件夹 ${folder.name}`}
                  onClick={() => toggleExpanded(folder.id)}
                  className="shrink-0 rounded text-subtle-foreground"
                >
                  <ChevronRight
                    className={cn("size-3 transition-transform", isOpen && "rotate-90")}
                  />
                </Button>
              ) : (
                <span className="size-5 shrink-0" />
              )}
              <Button
                variant="bare"
                onClick={() => openFolder(folder.id)}
                {...dropTargetProps(folder.id)}
                className={cn(
                  treeRowClass,
                  "flex-1",
                  isCurrent && "bg-accent-strong text-foreground",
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
              </Button>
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

      {/* 定位请求指向的文档已不存在（被删除 / 镜像未同步）：给出可读提示 */}
      {locateMissing ? (
        <div className="mb-3 flex items-center gap-2 rounded-lg border border-status-warning/40 bg-status-warning/10 px-3 py-2 text-body-sm text-muted-foreground">
          <Info className="size-4 shrink-0 text-status-warning" />
          未找到要定位的文档（可能已被删除或尚未同步）。
          <Button
            variant="bare"
            onClick={clearDocLocate}
            className="ml-auto h-auto shrink-0 rounded-md px-1.5 py-0.5 text-label text-subtle-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            忽略
          </Button>
        </div>
      ) : null}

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
      <div className="lite mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg px-3.5 py-2 text-body-sm text-subtle-foreground">
        <span className="flex items-center gap-1 font-semibold text-muted-foreground">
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
      <div className={cn("@container flex overflow-hidden rounded-xl border border-border", SETTINGS_DOC_PANE_HEIGHT_CLASS)}>
        <nav
          aria-label="文件夹"
          className="w-[8.5rem] shrink-0 overflow-y-auto border-r border-border bg-muted p-1.5 @xl:w-[12rem] @min-[80rem]:w-[14rem]"
        >
          <div className="flex items-center">
            <span className="size-5 shrink-0" />
            <Button
              variant="bare"
              onClick={goRoot}
              {...dropTargetProps(DOC_ROOT)}
              className={cn(
                treeRowClass,
                "flex-1",
                currentId === DOC_ROOT &&
                  "bg-accent-strong font-semibold text-foreground",
                dropTargetId === DOC_ROOT && dropHighlight
              )}
            >
              <FolderOpen className="size-3.5 shrink-0 text-doc-folder" />
              <span className="min-w-0 flex-1 truncate text-left">{ROOT_LABEL}</span>
            </Button>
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
                      <ChevronRight className="size-3 shrink-0 text-subtle-foreground" />
                    ) : null}
                    <Button
                      variant="bare"
                      onClick={() => (crumb.id === DOC_ROOT ? goRoot() : openFolder(crumb.id))}
                      {...(isCurrentCrumb ? {} : dropTargetProps(crumb.id))}
                      className={cn(
                        "truncate rounded px-1 py-0.5 text-body-sm transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                        isCurrentCrumb ? "text-foreground" : "text-muted-foreground",
                        !isCurrentCrumb && dropTargetId === crumb.id && dropHighlight
                      )}
                    >
                      {crumb.name}
                    </Button>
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
                  className="text-subtle-foreground transition-colors hover:text-status-danger"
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
                <p className="text-body-sm text-subtle-foreground">此文件夹为空。</p>
                <p className="text-body-sm text-subtle-foreground">可新建子文件夹，或导入文档。</p>
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-1 @min-[80rem]:grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))]">
                {items.map((node) => {
                  const active = activeSelectedId === node.id
                  const folder = isFolder(node)
                  const process = !folder ? docProcess[node.id] : undefined
                  return (
                    <div
                      key={node.id}
                      role="button"
                      tabIndex={0}
                      title={folder ? `${node.name}（拖动文档或文件夹到此可移动）` : undefined}
                      {...dragSourceProps(node.id)}
                      {...(folder ? dropTargetProps(node.id) : {})}
                      onClick={(event) => {
                        event.stopPropagation()
                        setSelectedId(node.id)
                      }}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) {
                          return
                        }
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault()
                          setSelectedId(node.id)
                        }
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
                        folder && dropTargetId === node.id && "ring-2 ring-brand ring-inset"
                      )}
                    >
                      {folder ? (
                        <FolderIcon />
                      ) : (
                        <FileTypeIcon type={node.type} />
                      )}
                      <span className={tileNameClass}>{node.name}</span>
                      {folder ? (
                        <span className="text-caption text-subtle-foreground">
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
                      {/* 处理进度入口：文字按钮打开弹窗（本轮实时 + 持久化历史） */}
                      {!folder ? (
                        <Button
                          variant="bare"
                          onClick={(event) => {
                            event.stopPropagation()
                            setSelectedId(node.id)
                            setProcessDocId(node.id)
                          }}
                          className={cn(
                            "-mt-0.5 flex h-5 shrink-0 items-center gap-1 rounded text-caption font-semibold transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring",
                            process?.running ? "text-brand" : "text-subtle-foreground hover:text-muted-foreground"
                          )}
                        >
                          {process?.running ? (
                            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                          ) : null}
                          {process?.running ? "处理进度" : "处理记录"}
                        </Button>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* 状态栏：条目数 + 所选条目信息 */}
          <div className="flex h-7 shrink-0 items-center justify-between gap-3 border-t border-border px-3 text-caption text-subtle-foreground">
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

      <p className="mt-2.5 flex items-center gap-1.5 text-caption text-subtle-foreground">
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

      {/* 模型设置：本页按钮或索引增强的「去配置模型」请求都会打开 */}
      {dialog === "models" || docsModelsRequest > 0 ? (
        <DocModelsDialog
          settings={docModels}
          onSave={(next) => {
            setDocModels(next)
            setDialog(null)
            clearDocsModels()
          }}
          onClose={() => {
            setDialog(null)
            clearDocsModels()
          }}
        />
      ) : null}

      {/* 文档详情（右侧悬浮抽屉）；定位请求优先于手动选中 */}
      {drawerNode ? (
        <DocDetailDrawer
          file={drawerNode}
          path={docPath(nodes, drawerNode.id)}
          linkedBases={basesOfDoc(drawerNode.id)}
          policy={chunkPolicies.find((item) => item.id === drawerNode.chunkPolicyId) ?? null}
          segments={docSegments.filter((segment) => segment.docId === drawerNode.id)}
          chunks={docChunks.filter((chunk) => chunk.docId === drawerNode.id)}
          initialTab={locateFocus ? "chunks" : "preview"}
          focus={locateFocus}
          onToggleChunk={(chunkId, enabled) =>
            setDocChunks((current) =>
              current.map((chunk) =>
                chunk.id === chunkId ? { ...chunk, enabled } : chunk
              )
            )
          }
          /** 分段启停：级联镜像其下全部子切片的 enabled（随 chunkFlags/segmentFlags 一并回写） */
          onToggleSegment={(segmentId, enabled) => {
            setDocSegments((current) =>
              current.map((segment) =>
                segment.id === segmentId ? { ...segment, enabled } : segment
              )
            )
            setDocChunks((current) =>
              current.map((chunk) =>
                chunk.segmentId === segmentId ? { ...chunk, enabled } : chunk
              )
            )
          }}
          onEnableAll={(ids) =>
            setDocChunks((current) =>
              current.map((chunk) => (ids.includes(chunk.id) ? { ...chunk, enabled: true } : chunk))
            )
          }
          process={docProcess[drawerNode.id]}
          onShowProcess={() => setProcessDocId(drawerNode.id)}
          onReprocess={(fromStep) => void reprocessDoc(drawerNode.id, fromStep)}
          onClose={() => {
            clearDocLocate()
            setDialog(null)
          }}
        />
      ) : null}

      {/* 处理进度弹窗（卡片 / 详情抽屉共用；文档被删除时自动关闭） */}
      {processDocId !== null
        ? (() => {
            const doc = nodes.find(
              (node) => node.id === processDocId && node.kind === "file"
            )
            if (!doc || isFolder(doc)) {
              return null
            }
            return (
              <DocProcessDialog
                file={doc}
                process={docProcess[doc.id]}
                onReprocess={(fromStep) => void reprocessDoc(doc.id, fromStep)}
                onClose={() => setProcessDocId(null)}
              />
            )
          })()
        : null}
    </>
  )
}

/** 处理模型摘要中的模型名（未设置时弱化显示） */
function ModelName({ label }: { label: string | null }) {
  return label ? (
    <span className="font-semibold text-foreground">{label}</span>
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
          <p className="text-body-sm text-subtle-foreground">选择目标位置：</p>
          <div className="flex max-h-[min(50dvh,24rem)] flex-col gap-0.5 overflow-y-auto">
            {targets.map((target) => (
              <Button
                key={target.id}
                variant="bare"
                onClick={() => setTargetId(target.id)}
                className={cn(
                  "flex h-8 w-full items-center gap-1.5 rounded-md pr-2 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  targetId === target.id && "bg-accent-strong"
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
                <span className="min-w-0 flex-1 truncate text-body-sm text-foreground">
                  {target.name}
                </span>
              </Button>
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

/** 导入文档弹窗：原生文件选择（多选）并绑定切片策略 */
function ImportDialog({
  locationName,
  policies,
  onImport,
  onClose,
}: {
  locationName: string
  policies: ChunkPolicy[]
  onImport: (paths: string[], chunkPolicyId: string) => void
  onClose: () => void
}) {
  const [files, setFiles] = useState<ImportedFile[]>([])
  const [policyId, setPolicyId] = useState<string>(NO_MODEL)
  const [picking, setPicking] = useState(false)

  const policyOptions: PopoverSelectOption<string>[] = bindOptions(
    policies,
    policyId === NO_MODEL ? null : policyId,
    "请选择切片策略"
  )
  const canSubmit = files.length > 0 && policyId !== NO_MODEL

  const chooseFiles = async () => {
    setPicking(true)
    try {
      const picked = await pickFiles()
      if (picked && picked.length > 0) {
        setFiles((current) => [
          ...current,
          ...picked
            .filter((path) => !current.some((file) => file.path === path))
            .map((path) => ({
              name: path.split(/[\\/]/).pop() ?? path,
              path,
            })),
        ])
      }
    } finally {
      setPicking(false)
    }
  }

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
          <p className="text-body-sm leading-relaxed text-subtle-foreground">
            导入到「{locationName}」。桌面端将真实读取文件内容：解析正文 → 父子切片 → 全文索引 →
            向量化（已配置 Embedding 模型的切片策略）。
          </p>

          <div className="lite flex min-h-24 flex-col gap-1 overflow-hidden rounded-lg p-1.5">
            {files.length === 0 ? (
              <Button
                variant="outline"
                onClick={() => void chooseFiles()}
                disabled={picking}
                className="flex-1 flex-col items-center justify-center gap-1.5 rounded-lg border-dashed px-3 py-4 text-subtle-foreground focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-70"
              >
                <FileUp className="size-4" />
                {picking ? "等待文件选择…" : "选择要导入的文档（可多选）"}
              </Button>
            ) : (
              <>
                {files.map((file, index) => (
                  <div
                    key={file.path}
                    className="flex h-8 items-center gap-2 rounded-lg px-2 hover:bg-accent"
                  >
                    <FileTypeIcon type={detectDocType(file.name)} compact />
                    <span className="min-w-0 flex-1 truncate text-body-sm text-foreground">
                      {file.name}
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
                  onClick={() => void chooseFiles()}
                  disabled={picking}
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
          <Button
            disabled={!canSubmit}
            onClick={() => onImport(files.map((file) => file.path), policyId)}
          >
            导入 {files.length > 0 ? `${files.length} 个文档` : "文档"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 文档图片数值档位选项（沿用项目「固定档位、不做自由输入」口径；
 *  旧配置里的非档位值补一项回显，保存后仍原样保留，不静默改写用户配置） */
function imageLevelOptions(
  values: number[],
  current: number,
  unit: string
): PopoverSelectOption<string>[] {
  const list = values.includes(current) ? values : [...values, current].sort((a, b) => a - b)
  return list.map((value) => ({ value: String(value), label: `${value}${unit}` }))
}

/** 每文档图片上限档位（与后端 imageMaxPerDoc clamp 1–200 同口径） */
const IMAGE_MAX_OPTIONS = [20, 40, 80, 120, 200]
/** 图片最小边长档位（与后端 imageMinSide clamp 32–1024 同口径） */
const IMAGE_MIN_SIDE_OPTIONS = [64, 120, 200, 300]

/** 模型设置弹窗：选择用于文档处理的 LLM / VLM / OCR 模型与内嵌图片选项 */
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
  // 图片选项（图片处理阶段 5）：保存载荷必须带全字段——kb_save_config 对
  // doc_models 是整段回写，漏字段会被后端按默认值落库
  const [imageEnabled, setImageEnabled] = useState(settings.imageEnabled)
  const [imageMaxPerDoc, setImageMaxPerDoc] = useState(settings.imageMaxPerDoc)
  const [imageMinSide, setImageMinSide] = useState(settings.imageMinSide)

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
          <p className="text-body-sm leading-relaxed text-muted-foreground">
            选择用于文档处理的模型。导入后的文档依次经过：解析（含图片 / 扫描页视觉转写）→
            内容整理与清洗（可选）→ 父子切片。这里的图片理解模型 / OCR 只服务知识库文档；
            聊天中读取图片 / 浏览器截图识别只使用当前会话模型（需支持视觉，模型列表带「视觉」徽章）。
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
              <p className="text-body-sm font-semibold text-foreground">文档中的图片</p>
              <p className="mt-1 text-body-sm leading-relaxed text-subtle-foreground">
                图片可能是实体照片，也可能是文本截图。导入时若文件没有文本层（图片、扫描
                PDF），将逐页交由视觉模型转写：优先 VLM（输出保留版式的
                Markdown），未配置时回退 OCR（逐字识别文字）。VLM 与 OCR
                都配置时结合使用：先 OCR 识别文字，再交给 VLM 校正并输出结构化解读；只配置一个也可工作。
                文档内嵌图片的抽取与解读复用同一组模型。
              </p>
            </div>
            <Field
              label="图片理解模型（VLM）"
              desc="转写图片与扫描 PDF 页面，保留标题、列表与表格结构；也用于文档内嵌图片解读。"
            >
              <ModelSelect
                categories={["vlm"]}
                modelId={vlmModelId}
                onChange={setVlmModelId}
                noneLabel="不使用"
              />
            </Field>
            <Field
              label="文字识别模型（OCR）"
              desc="VLM 的互补 / 兜底：逐字转写图片中的文字，双配时作为 VLM 的参考文本。"
            >
              <ModelSelect
                categories={["ocr"]}
                modelId={ocrModelId}
                onChange={setOcrModelId}
                noneLabel="不使用"
              />
            </Field>
            <div className="flex items-start justify-between gap-3 rounded-lg border border-border bg-muted px-3 py-2.5">
              <div className="min-w-0">
                <p className="text-body-sm font-semibold text-foreground">解读内嵌图片</p>
                <p className="mt-1 text-caption leading-relaxed text-subtle-foreground">
                  抽取文档内嵌图片（Office / PDF / Markdown 等）并解读，结果进入正文与检索索引。
                  关闭后不抽取内嵌图片；扫描 PDF / 纯图片文档的整页转写仍按原逻辑。
                </p>
              </div>
              <Switch
                checked={imageEnabled}
                onCheckedChange={setImageEnabled}
                aria-label="解读内嵌图片"
                className="mt-0.5 shrink-0"
              />
            </div>
            {!imageEnabled ? (
              <p className="-mt-1 text-caption leading-relaxed text-subtle-foreground">
                关闭只影响之后的处理：已有图片与解读不会立即删除，重新处理（从解析开始）时移除。
              </p>
            ) : null}
            <div className="grid grid-cols-2 gap-3">
              <Field label="每文档图片上限" desc="超出上限的图片不抽取、不落盘；默认 40。">
                <PopoverSelect
                  value={String(imageMaxPerDoc)}
                  options={imageLevelOptions(IMAGE_MAX_OPTIONS, imageMaxPerDoc, " 张")}
                  onChange={(value) => setImageMaxPerDoc(Number(value))}
                  triggerClassName="w-full"
                />
              </Field>
              <Field label="最小边长" desc="小于该值的图标 / 装饰图跳过；默认 120。">
                <PopoverSelect
                  value={String(imageMinSide)}
                  options={imageLevelOptions(IMAGE_MIN_SIDE_OPTIONS, imageMinSide, " px")}
                  onChange={(value) => setImageMinSide(Number(value))}
                  triggerClassName="w-full"
                />
              </Field>
            </div>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            onClick={() =>
              onSave({
                ...settings,
                llmModelId,
                vlmModelId,
                ocrModelId,
                imageEnabled,
                imageMaxPerDoc,
                imageMinSide,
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

/** 文档详情抽屉的页签（预览 / 切片 / 内嵌图片状态） */
type DrawerTabId = "preview" | "chunks" | "images"

/** 预览视图模式：原文档（按类型内嵌渲染）/ 解析结果（入库正文 markdown） */
type DrawerViewMode = "raw" | "parsed"

/** 原文内嵌预览的渲染形态（按扩展名分类；与后端 doc::detect_format 同源口径） */
type RawPreviewKind = "pdf" | "image" | "html" | "text" | "office" | "none"

function rawPreviewKind(name: string): RawPreviewKind {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase()
  if (ext === "pdf") return "pdf"
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"].includes(ext)) return "image"
  if (ext === "html" || ext === "htm") return "html"
  if (ext === "txt" || ext === "md" || ext === "markdown") return "text"
  if (["docx", "doc", "xlsx", "xls", "ods", "pptx", "ppt"].includes(ext)) return "office"
  return "none"
}

/** 原文可内嵌预览（决定切换钮是否出现与默认模式）：
 *  pdf / 图片 / html / 纯文本走原件字节渲染；office 系 WebView2 无法渲染
 *  OOXML 二进制，原文视图 = 结构化版式渲染（TablePanel/SlidesPanel/BlocksView，A-21） */
function supportsRawPreview(name: string): boolean {
  return rawPreviewKind(name) !== "none"
}

/** 切片页签的分组：真实分段 + 旧数据虚拟组 */
type SegmentGroup = {
  /** 分段 id；旧数据虚拟组为 LEGACY_SEGMENT_KEY */
  key: string
  seq: number
  title: string
  /** 分段全文（旧数据虚拟组为空串） */
  content: string
  tokens: number
  enabled: boolean
  /** 该分段下的子切片 */
  chunks: DocChunk[]
}

/** 图片页签的状态徽标：0 未解读 / 1 成功 / 2 失败（未知值按未解读展示） */
function docImageStatus(image: DocImageSummary): { text: string; className: string } {
  if (image.status === 1) {
    return { text: "已解读", className: "text-status-success" }
  }
  if (image.status === 2) {
    return { text: "解读失败", className: "text-status-danger" }
  }
  return { text: "未解读", className: "text-subtle-foreground" }
}

/** 图片页签的缩略图：blob 解析失败显示占位；只读展示（设置页不接大图查看器） */
function DocImageThumb({ docId, image }: { docId: string; image: DocImageSummary }) {
  const [state, setState] = React.useState<{ url: string | null; failed: boolean }>({
    url: null,
    failed: false,
  })
  React.useEffect(() => {
    let disposed = false
    void resolveKbImage(kbImageSrc(docId, image.id)).then(
      (url) => {
        if (!disposed) {
          setState({ url, failed: url === null })
        }
      },
      () => {
        if (!disposed) {
          setState({ url: null, failed: true })
        }
      }
    )
    return () => {
      disposed = true
    }
  }, [docId, image.id])
  const title = image.alt.trim() || `图 ${image.seq}`
  if (state.failed) {
    return (
      <span
        title="图片无法预览"
        className="grid size-14 shrink-0 place-items-center rounded-md border border-border bg-muted text-subtle-foreground"
      >
        <ImageOff className="size-4" />
      </span>
    )
  }
  if (!state.url) {
    return (
      <span
        aria-hidden
        className="grid size-14 shrink-0 place-items-center rounded-md border border-border bg-muted text-subtle-foreground"
      >
        <ImageIcon className="size-4" />
      </span>
    )
  }
  return (
    <span className="size-14 shrink-0 overflow-hidden rounded-md border border-border bg-card">
      <img src={state.url} alt={title} loading="lazy" className="size-full object-cover" />
    </span>
  )
}

/** 图片页签的一行：缩略图 + 说明 / 状态 / 尺寸 / 模型 / 失败原因（只读） */
function DocImageStatusRow({ docId, image }: { docId: string; image: DocImageSummary }) {
  const status = docImageStatus(image)
  const dims = image.width && image.height ? `${image.width}×${image.height}` : "尺寸未知"
  const page = image.pageNo ? `页 / 表 #${image.pageNo} · ` : ""
  return (
    <div className="flex items-start gap-3 rounded-lg border border-border bg-card px-3 py-2.5">
      <DocImageThumb docId={docId} image={image} />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-body-sm font-semibold text-foreground">
          <span className="min-w-0 truncate">{image.alt.trim() || `图 ${image.seq}`}</span>
          <span className={cn("shrink-0 text-caption", status.className)}>{status.text}</span>
        </p>
        <p className="mt-0.5 text-caption text-subtle-foreground">
          {page}
          {dims} · {formatBytes(image.byteSize)} · {image.mime}
          {image.tokens > 0 ? ` · ≈${formatTokensCompact(image.tokens)} tokens` : ""}
        </p>
        {image.engine ? (
          <p className="mt-0.5 text-caption text-subtle-foreground">模型：{image.engine}</p>
        ) : null}
        {image.error ? (
          <p className="mt-1 text-caption leading-relaxed text-status-warning">{image.error}</p>
        ) : null}
      </div>
      <span className="shrink-0 text-caption text-subtle-foreground">#{image.seq}</span>
    </div>
  )
}

/**
 * 文档详情：右侧悬浮抽屉（浮于页面之上，点击遮罩或 Esc 关闭）。
 * 头部可全屏 / 收起全屏；内容为文档预览、切片管理与内嵌图片状态三个页签。
 * 切片页签为双栏主从：左侧分段卡片（注入上下文的单元，可启停）、
 * 右侧选中分段的分片列表（检索单元，可启停）；分段停用级联其下全部分片。
 */
function DocDetailDrawer({
  file,
  path,
  linkedBases,
  policy,
  segments,
  chunks,
  initialTab = "preview",
  focus = null,
  onToggleChunk,
  onToggleSegment,
  onEnableAll,
  process,
  onShowProcess,
  onReprocess,
  onClose,
}: {
  file: DocFile
  /** 自根目录起的完整路径（含文件名） */
  path: string[]
  linkedBases: KnowledgeBase[]
  policy: ChunkPolicy | null
  /** 该文档的分段（父级，注入单元；已按序号排序） */
  segments: DocSegment[]
  /** 该文档的切片（已按序号排序） */
  chunks: DocChunk[]
  /** 初始页签：「在切片中定位」打开时直接落在切片管理 */
  initialTab?: DrawerTabId
  /** 定位目标（nonce 变化即重新定位；来自证据卡 / 检索调试面板） */
  focus?: (DocLocateTarget & { nonce: number }) | null
  onToggleChunk: (chunkId: string, enabled: boolean) => void
  /** 分段启停（级联其下全部子切片） */
  onToggleSegment: (segmentId: string, enabled: boolean) => void
  /** 批量启用（id 集合内的切片全部置为启用） */
  onEnableAll: (ids: string[]) => void
  /** 本轮处理实时状态（running 用于禁用重新处理；明细在「处理进度」弹窗展示） */
  process?: DocProcessState
  onShowProcess: () => void
  onReprocess: (fromStep: DocProcessStepId) => void
  onClose: () => void
}) {
  const [full, setFull] = useState(false)
  const [tab, setTab] = useState<DrawerTabId>(initialTab)
  const [expandedChunkId, setExpandedChunkId] = useState<string | null>(null)
  const [selectedSegmentKey, setSelectedSegmentKey] = useState<string | null>(null)
  const ready = file.status === "ready"
  const enabledCount = chunks.filter((chunk) => chunk.enabled).length
  const disabledCount = chunks.length - enabledCount

  // 预览视图模式：原件可内嵌渲染（pdf / 图片 / html / 纯文本）默认「原文」，
  // 其余（office 系等）默认「解析结果」。用户选择按文档 id 键控（A-09 口径：
  // 派生而非 effect 同步——切换文档自动回落默认，无需 setState in effect）
  const [viewChoice, setViewChoice] = useState<{ id: string; mode: DrawerViewMode } | null>(null)
  const viewMode: DrawerViewMode =
    viewChoice?.id === file.id
      ? viewChoice.mode
      : supportsRawPreview(file.name)
        ? "raw"
        : "parsed"
  const setViewMode = (mode: DrawerViewMode) => setViewChoice({ id: file.id, mode })
  /** 当前原文视图类型（pdf / image / html / text / office / none） */
  const rawKind = rawPreviewKind(file.name)
  /**
   * 是否需要解析结果：PDF / HTML / 纯文本的「原文」只读字节，不解析原件；
   * office 版式、图片 dataUrl、无原文视图仍需 doc 载荷。PDF 的 7MB 级解析
   * 不再随抽屉打开自动触发，切到「解析结果」时才按需加载（后端也有 transcript 快路径）。
   */
  const parsedPreviewNeeded =
    viewMode === "parsed" ||
    rawKind === "office" ||
    rawKind === "image" ||
    rawKind === "none"

  // 分组派生：真实分段（按 seq）+ 旧数据（segmentId 为空）虚拟组
  const groups = useMemo<SegmentGroup[]>(() => {
    const list: SegmentGroup[] = segments.map((segment) => ({
      key: segment.id,
      seq: segment.seq,
      title: segment.title,
      content: segment.content,
      tokens: segment.tokens,
      enabled: segment.enabled,
      chunks: chunks.filter((chunk) => chunk.segmentId === segment.id),
    }))
    const legacy = chunks.filter(
      (chunk) => !chunk.segmentId || !segments.some((segment) => segment.id === chunk.segmentId)
    )
    if (legacy.length > 0) {
      list.push({
        key: LEGACY_SEGMENT_KEY,
        seq: 0,
        title: "未分段（旧版导入）",
        content: "",
        tokens: legacy.reduce((sum, chunk) => sum + chunk.tokens, 0),
        enabled: true,
        chunks: legacy,
      })
    }
    return list
  }, [segments, chunks])
  // 有效选中：记忆的 key 仍在分组里则保持，否则落到第一组（切换文档时自动归位，无需 effect）
  const activeGroup = groups.find((group) => group.key === selectedSegmentKey) ?? groups[0] ?? null

  // 「在切片中定位」：切到切片页签、选中命中分段、展开命中分片，并在渲染后
  // 滚动到目标（先左栏分段卡、再右栏分片）。同一 nonce 只处理一次（切片启停
  // 会刷新 chunks，不应把视口再次拽回目标）。
  const lastFocusNonce = React.useRef<number | null>(null)
  React.useEffect(() => {
    if (!focus || focus.nonce === lastFocusNonce.current) {
      return
    }
    lastFocusNonce.current = focus.nonce
    setTab("chunks")
    const segmentKey = resolveSegmentKey(focus, segments, chunks)
    setSelectedSegmentKey(segmentKey)
    setExpandedChunkId(focus.chunkId ?? null)
    const frames: number[] = []
    const scrollTo = (selector: string) => {
      frames.push(
        window.requestAnimationFrame(() => {
          frames.push(
            window.requestAnimationFrame(() => {
              document.querySelector<HTMLElement>(selector)?.scrollIntoView({ block: "nearest" })
            })
          )
        })
      )
    }
    // 双栏各自滚动：分段卡在左栏、分片在右栏；下一帧再查（选中后右栏才换成目标分段）
    scrollTo(`[data-segment-key="${segmentKey}"]`)
    if (focus.chunkId) {
      scrollTo(`[data-chunk-id="${focus.chunkId}"]`)
    }
    return () => frames.forEach((frame) => window.cancelAnimationFrame(frame))
  }, [focus, segments, chunks])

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

  // 真实文档预览：后端读 cache/docs/<doc_id>/ 原始副本解析；
  // 副本缺失 / 解析失败时展示原因（不回落演示正文，避免假数据冒充真实内容）。
  // loading 由「状态 id 是否跟上 file.id」派生，effect 内不做同步 setState
  const [previewState, setPreviewState] = useState<{
    id: string
    text: string
    dataUrl?: string
    /** 结构化解析数据（office 系「原文档」版式渲染用，A-21） */
    doc?: DocContent
    error?: string
  } | null>(null)
  React.useEffect(() => {
    if (!ready || !parsedPreviewNeeded) {
      return
    }
    if (previewState?.id === file.id) {
      return
    }
    let cancelled = false
    const targetId = file.id
    void docPreviewDoc(targetId)
      .then((payload) => {
        if (cancelled) {
          return
        }
        if (payload.mode === "text") {
          setPreviewState({ id: targetId, text: payload.content.content })
        } else if (payload.mode === "doc") {
          // 解析结果优先入库正文（transcript，与检索命中同源；图片 / 扫描 PDF 的
          // 视觉转写文本即在此），无缓存时回退结构化投影；doc 对象保留给
          // office 系「原文档」版式渲染（A-21）
          const parsedText = payload.transcript?.trim() || docToMarkdown(payload.doc)
          if (payload.doc.kind === "image" && payload.doc.dataUrl) {
            setPreviewState({ id: targetId, text: parsedText, dataUrl: payload.doc.dataUrl, doc: payload.doc })
          } else {
            setPreviewState({ id: targetId, text: parsedText, doc: payload.doc })
          }
        } else {
          setPreviewState({ id: targetId, text: "", error: payload.reason })
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setPreviewState({
            id: targetId,
            text: "",
            error: error instanceof Error ? error.message : "预览失败",
          })
        }
      })
    return () => {
      cancelled = true
    }
    // file.id 即重开抽屉 / 切换文档的刷新信号；解析结果首次命中后由
    // previewState.id 守卫跳过重复请求（raw → parsed 切换按需补拉一次）
  }, [file.id, ready, parsedPreviewNeeded, previewState?.id])
  const preview = ready
    ? previewState?.id === file.id
      ? { loading: false, ...previewState }
      : { loading: true, text: "" as string, dataUrl: undefined, doc: undefined, error: undefined }
    : { loading: false, text: "", dataUrl: undefined, doc: undefined, error: undefined }
  // 解析结果里的远程 / data URI 图片数量（未下载、不进入图片解读与索引）：
  // 仅作提示，不修改正文——保留原始 Markdown 供 MdLite 按原地址内联渲染
  const externalImageCount = React.useMemo(
    () => (preview.text ? countExternalImages(preview.text) : 0),
    [preview.text]
  )

  // 原文预览：切到「原文」时懒读原件字节（图片复用解析载荷的 dataUrl，免二次 IPC）；
  // blob URL 在重新加载与组件卸载时回收
  const [rawState, setRawState] = useState<{
    id: string
    url?: string
    text?: string
    error?: string
  } | null>(null)
  const rawUrlRef = React.useRef<string | null>(null)
  const revokeRawUrl = () => {
    if (rawUrlRef.current) {
      URL.revokeObjectURL(rawUrlRef.current)
      rawUrlRef.current = null
    }
  }
  // 切换文档无需显式清 rawState：消费端一律按 rawState?.id === file.id 判定，
  // 旧文档缓存自然失效；旧 blob URL 在下一次 pdf 加载前回收 + 卸载时兜底回收
  React.useEffect(() => {
    if (!ready || viewMode !== "raw") {
      return
    }
    const kind = rawPreviewKind(file.name)
    if (kind === "image" || kind === "office" || kind === "none") {
      return
    }
    if (rawState?.id === file.id) {
      return
    }
    let cancelled = false
    void docPreviewRaw(file.id)
      .then((buffer) => {
        if (cancelled) {
          return
        }
        if (kind === "pdf") {
          revokeRawUrl()
          const url = URL.createObjectURL(new Blob([buffer], { type: "application/pdf" }))
          rawUrlRef.current = url
          setRawState({ id: file.id, url })
        } else {
          setRawState({ id: file.id, text: new TextDecoder("utf-8").decode(buffer) })
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setRawState({
            id: file.id,
            error: error instanceof Error ? error.message : "原件读取失败",
          })
        }
      })
    return () => {
      cancelled = true
    }
    // rawState.id 不入依赖：加载完成即命中缓存分支，避免自触发循环
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id, file.name, ready, viewMode])
  React.useEffect(() => revokeRawUrl, [])

  // 内嵌图片状态（图片处理阶段 5）：按文档 + 处理状态取一次；处理完成（status
  // 从 processing 变为 ready）后自动重取，抽屉开着时也能看到新抽取的图片。
  const [imagesState, setImagesState] = useState<{
    docId: string
    ready: boolean
    images: DocImageSummary[]
    error?: string
  } | null>(null)
  React.useEffect(() => {
    if (imagesState?.docId === file.id && imagesState.ready === ready) {
      return
    }
    let cancelled = false
    const targetId = file.id
    void docImagesList(targetId)
      .then((images) => {
        if (!cancelled) {
          setImagesState({ docId: targetId, ready, images })
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setImagesState({
            docId: targetId,
            ready,
            images: [],
            error: error instanceof Error ? error.message : "图片状态读取失败",
          })
        }
      })
    return () => {
      cancelled = true
    }
    // imagesState 仅作缓存判定：命中同文档同状态即跳过，不触发二次请求
  }, [file.id, ready, imagesState?.docId, imagesState?.ready])
  const imagesCurrent =
    imagesState?.docId === file.id && imagesState.ready === ready ? imagesState : null
  const imagesReady = imagesCurrent !== null
  const images = imagesCurrent?.images ?? []
  const imagesFailed = imagesCurrent?.error
  const imageStats = {
    interpreted: images.filter((image) => image.status === 1).length,
    failed: images.filter((image) => image.status === 2).length,
    pending: images.filter((image) => image.status !== 1 && image.status !== 2).length,
  }

  const infoChipClass =
    "flex min-w-0 items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-caption font-semibold text-muted-foreground"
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
      <Button
        variant="bare"
        aria-label="关闭文档详情"
        onClick={onClose}
        className="absolute inset-0 cursor-default animate-in fade-in duration-(--duration-enter) bg-scrim focus-visible:ring-2 focus-visible:ring-ring"
      />

      {/* 抽屉面板 */}
      <div
        className={cn(
          "relative flex animate-in slide-in-from-right-8 fade-in flex-col surface-overlay duration-(--duration-shift) outline-hidden",
          full ? "h-full w-full" : "h-full w-[min(52rem,94vw)] border-l border-border @min-[80rem]:w-[min(60rem,90vw)]"
        )}
      >
        {/* 头部：文件标识 + 全屏 / 收起全屏 + 关闭 */}
        <header className="flex h-14 shrink-0 items-center gap-2.5 border-b border-border px-4">
          <FileTypeIcon type={file.type} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-body-sm font-semibold text-foreground">{file.name}</p>
            <p className="truncate text-caption text-subtle-foreground">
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
            className={cn("text-muted-foreground", full && "text-brand")}
          >
            {full ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="关闭"
            onClick={onClose}
            className="text-muted-foreground"
          >
            <X className="size-4" />
          </Button>
        </header>

        {/* 信息条 */}
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-4 py-2 text-caption font-semibold">
          {infoChips}
          <span className="ml-auto flex items-center gap-2.5">
            <Button
              variant="bare"
              onClick={onShowProcess}
              className={cn(
                "flex h-6 items-center gap-1 rounded text-caption font-semibold transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring",
                process?.running ? "text-brand" : "text-subtle-foreground hover:text-muted-foreground"
              )}
            >
              {process?.running ? (
                <Loader2 className="size-3 animate-spin" aria-hidden="true" />
              ) : null}
              {process?.running ? "处理进度" : "处理记录"}
            </Button>
            <Button
              variant="secondary"
              size="xs"
              className="h-6 px-2 text-caption"
              disabled={process?.running ?? false}
              title={
                process?.running
                  ? "文档正在处理中，请等待当前任务完成"
                  : "重新解析、切片、建立索引并向量化"
              }
              onClick={() => onReprocess("extract")}
            >
              <RefreshCw
                className={cn("size-3", process?.running && "animate-spin")}
              />
              重新处理
            </Button>
          </span>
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
          <DrawerTabButton
            active={tab === "images"}
            onClick={() => setTab("images")}
            label={imagesReady ? `图片 · ${images.length}` : "图片"}
          />
          {/* 原文 / 解析结果切换（仅预览页签且原件可内嵌渲染时出现） */}
          {tab === "preview" && ready && supportsRawPreview(file.name) ? (
            <div
              role="group"
              aria-label="切换预览视图"
              className="ml-auto flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-muted p-0.5"
            >
              {(
                [
                  ["raw", "原文档"],
                  ["parsed", "解析结果"],
                ] as const
              ).map(([mode, label]) => (
                <Button
                  key={mode}
                  variant="bare"
                  aria-pressed={viewMode === mode}
                  onClick={() => setViewMode(mode)}
                  className={cn(
                    "h-6 rounded px-2 text-caption font-semibold transition-colors duration-(--duration-instant) ease-glass focus-visible:ring-2 focus-visible:ring-ring",
                    viewMode === mode
                      ? "bg-accent-strong text-foreground shadow-xs"
                      : "text-subtle-foreground hover:text-foreground"
                  )}
                >
                  {label}
                </Button>
              ))}
            </div>
          ) : null}
        </nav>

        {/* 内容区 */}
        {tab === "preview" ? (
          <div
            className={cn(
              "min-h-0 flex-1",
              viewMode === "raw" &&
                (rawPreviewKind(file.name) === "pdf" || rawPreviewKind(file.name) === "office")
                ? "flex flex-col"
                : "overflow-y-auto px-5 py-4"
            )}
          >
            {!ready ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                <Info className="size-5 text-subtle-foreground" />
                <p className="text-body-sm text-muted-foreground">
                  {file.status === "processing"
                    ? "文档解析中，解析完成后可在此预览全文。"
                    : "文档解析失败，请重新导入或调整切片策略。"}
                </p>
              </div>
            ) : viewMode === "raw" ? (
              rawPreviewKind(file.name) === "image" ? (
                preview.dataUrl ? (
                  <img
                    src={preview.dataUrl}
                    alt={file.name}
                    className="mx-auto block max-w-full"
                  />
                ) : (
                  <div className="flex h-full flex-col items-center justify-center gap-2 text-subtle-foreground">
                    <Loader2 className="size-5 animate-spin" />
                    <p className="text-body-sm">正在读取原件…</p>
                  </div>
                )
              ) : rawPreviewKind(file.name) === "office" ? (
                // office 原文 = 结构化版式渲染（A-21）：真实表格边框 / sheet 切换 /
                // 幻灯片分页卡片；数据源为解析载荷的 DocContent（非原件字节）
                preview.loading ? (
                  <div className="flex h-full flex-col items-center justify-center gap-2 text-subtle-foreground">
                    <Loader2 className="size-5 animate-spin" />
                    <p className="text-body-sm">正在解析版式数据…</p>
                  </div>
                ) : preview.doc?.kind === "xlsx" && (preview.doc.sheets?.length ?? 0) > 0 ? (
                  <TablePanel sheets={preview.doc.sheets} />
                ) : preview.doc?.kind === "pptx" && (preview.doc.slides?.length ?? 0) > 0 ? (
                  <SlidesPanel slides={preview.doc.slides} />
                ) : (preview.doc?.blocks?.length ?? 0) > 0 ? (
                  <BlocksView blocks={preview.doc?.blocks ?? []} />
                ) : (
                  <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                    <Info className="size-5 text-subtle-foreground" />
                    <p className="max-w-[24rem] text-body-sm text-muted-foreground">
                      该文档没有可展示的版式数据，可切到「解析结果」查看。
                    </p>
                  </div>
                )
              ) : rawState?.id !== file.id ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-subtle-foreground">
                  <Loader2 className="size-5 animate-spin" />
                  <p className="text-body-sm">正在读取原件…</p>
                </div>
              ) : rawState.error ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                  <Info className="size-5 text-subtle-foreground" />
                  <p className="max-w-[24rem] text-body-sm text-muted-foreground">{rawState.error}</p>
                </div>
              ) : rawPreviewKind(file.name) === "pdf" ? (
                <iframe
                  src={rawState.url}
                  title="原件 PDF 预览"
                  className="min-h-0 w-full flex-1 rounded-md border border-border bg-preview-paper"
                />
              ) : rawPreviewKind(file.name) === "html" ? (
                <HtmlPreviewFrame
                  sourceKey={`doc-${file.id}`}
                  html={rawState.text ?? ""}
                  title="原件 HTML 预览"
                  className="min-h-[32rem] w-full rounded-md border border-border bg-preview-paper"
                />
              ) : (
                <pre className="font-mono text-body-sm leading-relaxed whitespace-pre-wrap break-words text-foreground">
                  {rawState.text}
                </pre>
              )
            ) : preview.loading ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-subtle-foreground">
                <Loader2 className="size-5 animate-spin" />
                <p className="text-body-sm">正在解析预览内容…</p>
              </div>
            ) : preview.text ? (
              <div>
                {externalImageCount > 0 ? (
                  <p className="mb-2 rounded-md border border-border bg-muted px-2.5 py-1.5 text-caption leading-relaxed text-subtle-foreground">
                    解析结果含 {externalImageCount} 张远程 / data URI
                    图片：未下载，按原地址内联渲染，不进入图片解读与索引。
                  </p>
                ) : null}
                <MdLite text={preview.text} linkHost={KB_IMAGE_LINK_HOST} />
              </div>
            ) : preview.dataUrl ? (
              <img
                src={preview.dataUrl}
                alt={file.name}
                className="mx-auto block max-w-full"
              />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                <Info className="size-5 text-subtle-foreground" />
                <p className="max-w-[24rem] text-body-sm text-muted-foreground">
                  {preview.error ?? "文档没有可提取的文本内容。"}
                </p>
              </div>
            )}
          </div>
        ) : tab === "chunks" ? (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* 切片工具条：总统计 + 批量启用 */}
            {ready ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2 text-body-sm text-subtle-foreground">
                <span className="flex items-center gap-1.5 font-semibold text-muted-foreground">
                  <Scissors className="size-3" />
                  共 {segments.length} 段 / {chunks.length} 片 · 启用 {enabledCount} / 停用{" "}
                  {disabledCount}
                </span>
                {disabledCount > 0 ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    className="h-6 px-2 text-caption"
                    onClick={() => {
                      onEnableAll(chunks.map((chunk) => chunk.id))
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

            {/* 双栏主从：左 = 分段卡片（注入单元，限高滚动）；右 = 选中分段的分片列表（检索单元，限高滚动） */}
            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div className="flex w-[15rem] shrink-0 flex-col border-r border-border bg-muted @min-[80rem]:w-[18rem]">
                <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border px-3 text-caption font-semibold text-subtle-foreground">
                  分段 · 注入上下文的单元
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-2">
                  {groups.map((group) => (
                    <SegmentCard
                      key={group.key}
                      group={group}
                      selected={activeGroup?.key === group.key}
                      onSelect={() => {
                        setSelectedSegmentKey(group.key)
                        setExpandedChunkId(null)
                      }}
                      onToggleEnabled={(enabled) => {
                        if (group.key === LEGACY_SEGMENT_KEY) {
                          return
                        }
                        onToggleSegment(group.key, enabled)
                      }}
                    />
                  ))}
                  {groups.length === 0 ? (
                    <p className="py-6 text-center text-caption text-subtle-foreground">暂无分段数据。</p>
                  ) : null}
                </div>
              </div>

              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3 text-caption font-semibold text-subtle-foreground">
                  <span className="min-w-0 truncate">
                    {activeGroup
                      ? `「${activeGroup.title}」的分片 · ${activeGroup.chunks.length} 个（检索单元）`
                      : "分片"}
                  </span>
                  {activeGroup && activeGroup.key !== LEGACY_SEGMENT_KEY ? (
                    <span
                      className={cn(
                        "ml-auto shrink-0 font-normal",
                        activeGroup.enabled ? "text-subtle-foreground" : "text-status-warning"
                      )}
                    >
                      {activeGroup.enabled ? "分段启用中" : "分段已停用：其下分片不参与召回"}
                    </span>
                  ) : activeGroup ? (
                    <span className="ml-auto shrink-0 font-normal text-status-warning">
                      旧版切片无分段：重新导入可获得分段级上下文注入
                    </span>
                  ) : null}
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-2">
                  {activeGroup && activeGroup.chunks.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      {activeGroup.chunks.map((chunk) => (
                        <ChunkRow
                          key={chunk.id}
                          chunk={chunk}
                          expanded={expandedChunkId === chunk.id}
                          highlighted={focus?.chunkId === chunk.id}
                          onToggleExpanded={() =>
                            setExpandedChunkId((current) =>
                              current === chunk.id ? null : chunk.id
                            )
                          }
                          onToggleEnabled={(enabled) => {
                            onToggleChunk(chunk.id, enabled)
                          }}
                        />
                      ))}
                    </div>
                  ) : (
                    <p className="py-6 text-center text-caption text-subtle-foreground">
                      {ready
                        ? activeGroup
                          ? "该分段暂无分片。"
                          : "暂无切片数据。"
                        : file.status === "processing"
                          ? "切片将在解析完成后生成。"
                          : "解析失败的文档没有可用切片。"}
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* 图片工具条：数量 + 解读状态汇总（只读） */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2 text-body-sm text-subtle-foreground">
              <span className="flex items-center gap-1.5 font-semibold text-muted-foreground">
                <ImageIcon className="size-3" />
                共 {images.length} 张
              </span>
              <span>
                已解读 {imageStats.interpreted} · 失败 {imageStats.failed} · 未解读{" "}
                {imageStats.pending}
              </span>
              <span className="ml-auto">图片文件位于 data/docs/&lt;文档&gt;/images/</span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              {imagesFailed ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                  <Info className="size-5 text-subtle-foreground" />
                  <p className="max-w-[24rem] text-body-sm text-muted-foreground">{imagesFailed}</p>
                </div>
              ) : !imagesReady ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-subtle-foreground">
                  <Loader2 className="size-5 animate-spin" />
                  <p className="text-body-sm">正在读取图片状态…</p>
                </div>
              ) : images.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                  <Info className="size-5 text-subtle-foreground" />
                  <p className="max-w-[26rem] text-body-sm text-muted-foreground">
                    {!ready
                      ? file.status === "processing"
                        ? "文档解析中，抽取到的内嵌图片会在处理完成后展示。"
                        : "文档解析失败，没有可展示的内嵌图片。"
                      : "该文档没有内嵌图片；历史文档需「重新处理 → 从解析开始」后才会抽取。"}
                  </p>
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {images.map((image) => (
                    <DocImageStatusRow key={image.id} docId={file.id} image={image} />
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
    <Button
      variant="bare"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-body-sm font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-ring",
        active
          ? "border-border bg-muted text-foreground"
          : "border-transparent text-subtle-foreground hover:bg-accent hover:text-muted-foreground"
      )}
    >
      {label}
    </Button>
  )
}

/** 切片行：序号 + 标题 + tokens + 预览展开 + 启用开关 */
/** 左栏分段卡片：标题 / 序号 / tokens / 分片数 / 限高摘要预览 / 启停；点击选中联动右栏 */
function SegmentCard({
  group,
  selected,
  onSelect,
  onToggleEnabled,
}: {
  group: SegmentGroup
  selected: boolean
  onSelect: () => void
  onToggleEnabled: (enabled: boolean) => void
}) {
  const isLegacy = group.key === LEGACY_SEGMENT_KEY
  return (
    <div
      data-segment-key={group.key}
      className={cn(
        "mb-1.5 rounded-lg border p-2 transition-colors",
        selected
          ? "border-brand/60 bg-accent-strong"
          : group.enabled
            ? "border-border bg-muted hover:bg-accent"
            : "border-dashed border-border bg-transparent opacity-75"
      )}
    >
      <div className="flex items-center gap-1.5">
        <Button
          variant="bare"
          onClick={onSelect}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md text-left focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            className="grid size-5 shrink-0 place-items-center rounded-md bg-accent-strong text-caption font-semibold text-muted-foreground"
            aria-hidden="true"
          >
            {group.seq || "·"}
          </span>
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-body-sm font-semibold",
              group.enabled ? "text-foreground" : "text-subtle-foreground"
            )}
            title={group.title}
          >
            {group.title}
          </span>
        </Button>
        {isLegacy ? (
          <span className="shrink-0 text-caption text-subtle-foreground" title="旧版导入：无分段信息">
            旧
          </span>
        ) : (
          <Switch
            checked={group.enabled}
            onCheckedChange={onToggleEnabled}
            aria-label={`${group.enabled ? "停用" : "启用"}分段 ${group.seq}`}
          />
        )}
      </div>
      <div className="mt-1 flex items-center gap-1.5 text-caption text-subtle-foreground">
        <span className="shrink-0">
          {group.chunks.length} 片 · {formatTokensCompact(group.tokens)} tok
        </span>
      </div>
      {/* 限高摘要预览：滚动可看更多（旧数据组显示重导提示） */}
      <Button
        variant="bare"
        onClick={onSelect}
        className="mt-1 block w-full rounded-md text-left focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="max-h-16 overflow-y-auto rounded-md border border-border bg-field px-2 py-1 text-caption leading-relaxed text-subtle-foreground">
          {isLegacy
            ? "旧版导入的切片没有分段信息；重新导入该文档可获得分段级上下文注入。"
            : group.content.trim().slice(0, 120) || "（该分段没有正文）"}
        </div>
      </Button>
    </div>
  )
}

function ChunkRow({
  chunk,
  expanded,
  highlighted = false,
  onToggleExpanded,
  onToggleEnabled,
}: {
  chunk: DocChunk
  expanded: boolean
  /** 「在切片中定位」的命中分片：常驻描边，便于从会话跳过来后一眼对上 */
  highlighted?: boolean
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
      data-chunk-id={chunk.id}
      className={cn(
        "rounded-lg border transition-colors",
        chunk.enabled
          ? "border-border bg-muted"
          : "border-dashed border-border bg-transparent opacity-75",
        highlighted && "border-brand ring-2 ring-brand/40"
      )}
    >
      <div className="flex items-center gap-2 px-2.5 py-1.5">
        <span
          className="grid size-6 shrink-0 place-items-center rounded-md bg-accent-strong text-label font-semibold text-muted-foreground"
          aria-hidden="true"
        >
          {chunk.seq}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-body-sm font-semibold",
            chunk.enabled ? "text-foreground" : "text-subtle-foreground"
          )}
          title={chunk.title}
        >
          {chunk.title || "未命名切片"}
        </span>
        <span className="shrink-0 text-caption text-subtle-foreground">
          {formatTokensCompact(chunk.tokens)} tok
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={expanded ? "收起切片预览" : "预览切片"}
          aria-pressed={expanded}
          onClick={onToggleExpanded}
          className={cn(
            "text-subtle-foreground",
            expanded && "bg-accent text-brand"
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
            <span className="text-caption font-semibold text-subtle-foreground">
              切片预览
            </span>
            <Button
              variant="bare"
              onClick={copy}
              className="flex items-center gap-1 text-caption text-subtle-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              {copied ? "已复制" : "复制内容"}
            </Button>
          </div>
          <div className="max-h-[min(50dvh,28rem)] overflow-y-auto">
            <MdLite text={chunk.content} linkHost={KB_IMAGE_LINK_HOST} />
          </div>
        </div>
      ) : null}
    </div>
  )
}
