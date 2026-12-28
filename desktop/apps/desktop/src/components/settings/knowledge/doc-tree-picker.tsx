import { useMemo, useState, type ReactNode } from "react"
import { ChevronRight, Folder, Search } from "lucide-react"

import { cn } from "cn"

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
import { DOC_TYPE_META } from "@/lib/knowledge-data"
import {
  childrenOf,
  collectDescendants,
  folderCheckState,
  isDocSelected,
  isFolder,
  toggleDoc,
  toggleFolder,
  type TreeSelection,
} from "@/lib/doc-tree"
import { DOC_ROOT, type DocFile, type DocNode } from "@/lib/types"

/** 文档行的小图标：按类型着色的方块 */
function DocIcon({ doc }: { doc: DocFile }) {
  return (
    <span
      className="grid size-4 shrink-0 place-items-center rounded-[0.25rem] text-[0.375rem] font-extrabold text-on-solid"
      style={{ background: DOC_TYPE_META[doc.type].color }}
      aria-hidden="true"
    >
      {DOC_TYPE_META[doc.type].label.slice(0, 2)}
    </span>
  )
}

/**
 * 用树列表选择知识文档：勾选文件夹即选中其下全部文档（含子文件夹），
 * 也可以只勾选单个文档。确认时返回文档 id 与文件夹 id 的集合。
 */
export function DocTreePickerDialog({
  nodes,
  initial,
  title = "选择知识文档",
  onConfirm,
  onClose,
}: {
  nodes: DocNode[]
  initial: TreeSelection
  title?: string
  onConfirm: (selection: TreeSelection) => void
  onClose: () => void
}) {
  const [selection, setSelection] = useState<TreeSelection>(() => new Set(initial))
  const [query, setQuery] = useState("")
  /** 默认全部展开；用户手动折叠的文件夹记在此处 */
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())

  const keyword = query.trim().toLowerCase()

  /** 节点自身或其后代是否匹配关键字 */
  const matches = (node: DocNode): boolean => {
    if (!keyword) {
      return true
    }
    if (node.name.toLowerCase().includes(keyword)) {
      return true
    }
    return collectDescendants(nodes, node.id).some((id) =>
      nodes.find((item) => item.id === id)?.name.toLowerCase().includes(keyword)
    )
  }

  const selectedDocCount = useMemo(
    () =>
      nodes.filter(
        (node) => node.kind === "file" && isDocSelected(selection, nodes, node.id)
      ).length,
    [nodes, selection]
  )
  const totalDocCount = nodes.filter((node) => node.kind === "file").length
  /** 搜索过滤后是否还有任何可见节点（顶层全部被过滤掉时给出空态提示） */
  const hasFilteredMatches = useMemo(
    () => childrenOf(nodes, DOC_ROOT).some(matches),
    // matches 闭包依赖 keyword，eslint 无法静态识别 —— 显式声明
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nodes, keyword]
  )

  const toggleNode = (node: DocNode) => {
    setSelection((current) =>
      isFolder(node) ? toggleFolder(current, nodes, node.id) : toggleDoc(current, node.id)
    )
  }

  const toggleAll = () => {
    setSelection(() =>
      rootState === "all"
        ? new Set()
        : // 全选 = 选中根目录下的每个文件夹与文档（虚拟根不是可保存的关联项）
          new Set(childrenOf(nodes, DOC_ROOT).map((node) => node.id))
    )
  }

  /** 根目录的勾选状态（collectDescendants 同样适用于 DOC_ROOT） */
  const rootState =
    totalDocCount > 0 && selectedDocCount === totalDocCount
      ? "all"
      : selectedDocCount > 0
        ? "some"
        : "none"

  const rowClass =
    "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md pr-2 text-left outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"

  const renderChildren = (parentId: string, depth: number): ReactNode =>
    childrenOf(nodes, parentId)
      .filter(matches)
      .map((node) => {
        const folder = isFolder(node)
        const state = folder
          ? folderCheckState(selection, nodes, node.id)
          : isDocSelected(selection, nodes, node.id)
            ? "all"
            : "none"
        const open = folder && (!collapsed.has(node.id) || Boolean(keyword))
        return (
          <div key={node.id}>
            <div
              className="flex items-center"
              style={{ paddingLeft: `${depth * 0.875}rem` }}
            >
              {folder ? (
                <button
                  type="button"
                  aria-label={`${open ? "折叠" : "展开"}文件夹 ${node.name}`}
                  onClick={() =>
                    setCollapsed((current) => {
                      const next = new Set(current)
                      if (next.has(node.id)) {
                        next.delete(node.id)
                      } else {
                        next.add(node.id)
                      }
                      return next
                    })
                  }
                  className="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-subtle-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ChevronRight
                    className={cn(
                      "size-3 shrink-0 transition-transform",
                      open && "rotate-90"
                    )}
                  />
                </button>
              ) : (
                <span className="size-5 shrink-0" />
              )}
              <button
                type="button"
                role="checkbox"
                aria-checked={state === "some" ? "mixed" : state === "all"}
                aria-label={`选择 ${node.name}`}
                onClick={() => toggleNode(node)}
                className={rowClass}
              >
                <CheckSquare state={state} />
                {folder ? (
                  <Folder
                    className="size-3.5 shrink-0"
                    fill="var(--doc-folder)"
                    fillOpacity={0.32}
                    color="var(--doc-folder)"
                    aria-hidden="true"
                  />
                ) : (
                  <DocIcon doc={node} />
                )}
                <span className="min-w-0 flex-1 truncate text-body-sm text-foreground">
                  {node.name}
                </span>
                {folder ? (
                  <span className="shrink-0 text-caption text-subtle-foreground">
                    {collectDescendants(nodes, node.id).filter(
                      (id) => nodes.find((item) => item.id === id)?.kind === "file"
                    ).length}{" "}
                    个文档
                  </span>
                ) : null}
              </button>
            </div>
            {open ? renderChildren(node.id, depth + 1) : null}
          </div>
        )
      })

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(40rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <p className="text-body-sm leading-relaxed text-subtle-foreground">
            勾选文件夹会关联其中的全部文档（含子文件夹）。文档可以同时属于多个知识库。
          </p>
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-subtle-foreground" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索文档或文件夹"
              aria-label="搜索文档或文件夹"
              className="h-9 rounded-lg pr-3 pl-8 text-body-sm"
            />
          </div>
          <div className="lite flex max-h-[min(60dvh,28rem)] flex-col gap-0.5 overflow-y-auto p-1.5">
            {totalDocCount === 0 ? (
              <p className="px-2 py-6 text-center text-body-sm text-subtle-foreground">
                还没有知识文档，请先在「知识文档」中导入。
              </p>
            ) : !hasFilteredMatches ? (
              <p className="px-2 py-6 text-center text-body-sm text-subtle-foreground">
                没有匹配「{query.trim()}」的文档或文件夹
              </p>
            ) : (
              <>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={rootState === "some" ? "mixed" : rootState === "all"}
                  aria-label="选择全部知识文档"
                  onClick={toggleAll}
                  className={rowClass}
                >
                  <span className="size-5 shrink-0" />
                  <CheckSquare state={rootState} />
                  <span className="min-w-0 flex-1 text-body-sm font-semibold text-foreground">
                    全部知识文档
                  </span>
                  <span className="shrink-0 text-caption text-subtle-foreground">
                    {totalDocCount} 个文档
                  </span>
                </button>
                {renderChildren(DOC_ROOT, 1)}
              </>
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          <span className="mr-auto text-body-sm text-subtle-foreground">已选 {selectedDocCount} 个文档</span>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button onClick={() => onConfirm(selection)}>确定</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
