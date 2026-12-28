import * as React from "react"
import { cn } from "cn"
import {
  ChevronRight,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
} from "lucide-react"

import { entryIcon } from "@/lib/composer-context"
import { folderName } from "@/lib/format"
import { fsListFiles, type FsEntry } from "@/lib/tauri"

/*
 * 工作区文件树（对标 ZCode 文件树面板）：多根先选根 → 单根文件树
 * （懒展开 + 搜索 + 真实刷新），会话抽屉「工作区文件」页签与工作台
 * 右侧「查看源文件夹」边栏共用。预览走抽屉页签（FilePanel），不在本文件内。
 * 数据源为 fs_list_files 平铺清单（后端限深 8、总量 600、跳过依赖与隐藏目录），
 * 前端按路径段构建嵌套树——无需后端逐目录 readdir。
 */

/** 树节点（由平铺条目按 / 分段构建；中间目录即使超出扫描深度也补齐） */
type TreeNode = {
  name: string
  path: string
  kind: "file" | "folder"
  children: TreeNode[]
}

/** 平铺清单 → 嵌套树（文件夹在前、按名称排序） */
function buildTree(entries: FsEntry[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", kind: "folder", children: [] }
  const index = new Map<string, TreeNode>()
  index.set("", root)
  const ensureDir = (dirPath: string): TreeNode => {
    const hit = index.get(dirPath)
    if (hit) {
      return hit
    }
    const slash = dirPath.lastIndexOf("/")
    const parent = ensureDir(slash === -1 ? "" : dirPath.slice(0, slash))
    const name = slash === -1 ? dirPath : dirPath.slice(slash + 1)
    // 同路径节点可能已由更早的显式文件夹条目建好（find 兜底防重复）
    const existing = parent.children.find(
      (child) => child.name === name && child.kind === "folder"
    )
    if (existing) {
      index.set(dirPath, existing)
      return existing
    }
    const node: TreeNode = {
      name,
      path: dirPath,
      kind: "folder",
      children: [],
    }
    index.set(dirPath, node)
    parent.children.push(node)
    return node
  }
  for (const entry of entries) {
    const normalized = entry.path.replace(/\\/g, "/").replace(/\/+$/, "")
    if (!normalized) {
      continue
    }
    const slash = normalized.lastIndexOf("/")
    const name = slash === -1 ? normalized : normalized.slice(slash + 1)
    if (entry.kind === "folder") {
      // 显式文件夹条目也走 ensureDir：登记 index，避免后续深层文件重复建节点
      ensureDir(normalized)
      continue
    }
    const parent = ensureDir(slash === -1 ? "" : normalized.slice(0, slash))
    if (!parent.children.some((child) => child.name === name)) {
      parent.children.push({
        name,
        path: normalized,
        kind: "file",
        children: [],
      })
    }
  }
  const sortNodes = (nodes: TreeNode[]) => {
    nodes.sort(
      (a, b) =>
        Number(b.kind === "folder") - Number(a.kind === "folder") ||
        a.name.localeCompare(b.name, "zh-CN")
    )
    for (const node of nodes) {
      if (node.children.length > 0) {
        sortNodes(node.children)
      }
    }
  }
  sortNodes(root.children)
  return root.children
}

/** 稳定空引用：派生空态复用，避免每帧新建（Set / 数组按引用比较） */
const EMPTY_ENTRIES: FsEntry[] = []
const EMPTY_SET: Set<string> = new Set()

/**
 * 单根清单加载（含 loading / 错误 / 重扫）：state 存「已完成扫描的键」，
 * entries / loading 由当前键（root + nonce）派生——effect 内无同步 setState。
 */
function useWorkspaceEntries(root: string | null) {
  const [scan, setScan] = React.useState<{ key: string; entries: FsEntry[] } | null>(
    null
  )
  const [nonce, setNonce] = React.useState(0)
  // 路径不含换行符，以 \n 拼接 root 与 nonce 不会歧义
  const scanKey = root === null ? "" : `${root}\n${nonce}`
  React.useEffect(() => {
    if (root === null) {
      return
    }
    let cancelled = false
    fsListFiles([root])
      .then((list) => {
        if (!cancelled) {
          setScan({ key: scanKey, entries: list })
        }
      })
      // 根目录可能被移动 / 删除：按空工作区处理
      .catch(() => {
        if (!cancelled) {
          setScan({ key: scanKey, entries: EMPTY_ENTRIES })
        }
      })
    return () => {
      cancelled = true
    }
  }, [root, scanKey])
  const entries = root !== null && scan?.key === scanKey ? scan.entries : EMPTY_ENTRIES
  const loading = root !== null && scan?.key !== scanKey
  const refresh = React.useCallback(() => setNonce((n) => n + 1), [])
  return { entries, loading, refresh }
}

/* ============ 树行 ============ */

function TreeRow({
  node,
  depth,
  expanded,
  activePath,
  onToggle,
  onOpenFile,
}: {
  node: TreeNode
  depth: number
  expanded: Set<string>
  /** 当前预览文件（对标 ZCode activePreviewPath：选中高亮） */
  activePath?: string | null
  onToggle: (path: string) => void
  onOpenFile?: (path: string) => void
}) {
  const isFolder = node.kind === "folder"
  const open = expanded.has(node.path)
  const active = !isFolder && node.path === activePath
  const { Icon, color } = isFolder
    ? { Icon: open ? FolderOpen : Folder, color: "text-doc-folder" }
    : entryIcon(node.path, false)
  return (
    <>
      <button
        type="button"
        title={isFolder ? undefined : "预览该文件"}
        data-fs-path={isFolder ? undefined : node.path}
        aria-current={active ? "true" : undefined}
        onClick={() =>
          isFolder ? onToggle(node.path) : onOpenFile?.(node.path)
        }
        className={cn(
          "flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left outline-none transition-colors duration-(--duration-instant) ease-glass focus-visible:ring-2 focus-visible:ring-ring",
          !isFolder && onOpenFile && "cursor-pointer hover:bg-accent",
          active && "bg-accent-strong hover:bg-accent-strong"
        )}
        style={{ paddingLeft: `${depth * 14 + 6}px` }}
      >
        {isFolder ? (
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-subtle-foreground transition-transform duration-(--duration-fast) ease-spring",
              open && "rotate-90"
            )}
          />
        ) : (
          <span className="w-3 shrink-0" aria-hidden="true" />
        )}
        <Icon className={cn("size-3.5 shrink-0", color)} />
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-body-sm",
            active ? "font-medium text-foreground" : "text-foreground"
          )}
        >
          {node.name}
        </span>
      </button>
      {isFolder && open
        ? node.children.map((child) => (
            <TreeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              expanded={expanded}
              activePath={activePath}
              onToggle={onToggle}
              onOpenFile={onOpenFile}
            />
          ))
        : null}
    </>
  )
}

/* ============ 文件浏览器（根选择 → 树） ============ */

/**
 * 工作区文件浏览器：
 * - 多个源文件夹时先进入根选择页（对标 ZCode「查看文件 · {路径}」列表），
 *   选定后展示该根的文件树，头部可返回重选；单根直接进入树；
 * - 树：文件夹点击展开/收起（默认收起），文件点击走预览回调；
 * - 搜索：按相对路径子串过滤，命中平铺展示；
 * - 刷新：重新调用 fs_list_files 真实重扫。
 */
export function WorkspaceFileBrowser({
  roots,
  activePath,
  onOpenFile,
  className,
}: {
  roots: string[]
  /** 当前预览文件：行高亮 + 自动展开祖先链 + 滚动定位（对标 ZCode activePreviewPath） */
  activePath?: string | null
  onOpenFile?: (path: string) => void
  className?: string
}) {
  const multi = roots.length > 1
  const [pickedRoot, setPickedRoot] = React.useState<string | null>(null)
  // 单根直接定位；多根未选时保持 null（渲染根选择页）
  const activeRoot = multi ? pickedRoot : roots[0] ?? null
  const { entries, loading, refresh } = useWorkspaceEntries(activeRoot)
  // expanded / keyword / searchOpen 按 activeRoot 键控：切根时渲染期直接派生初始值
  // （等效原「切根重置」effect，无同步 setState；同根重扫不重置用户展开态）
  const activeRootKey = activeRoot ?? ""
  const [treeUi, setTreeUi] = React.useState<{
    root: string
    expanded: Set<string>
    keyword: string
    searchOpen: boolean
  }>({ root: "", expanded: EMPTY_SET, keyword: "", searchOpen: false })
  const freshUi = treeUi.root === activeRootKey
  const expanded = freshUi ? treeUi.expanded : EMPTY_SET
  const keyword = freshUi ? treeUi.keyword : ""
  const searchOpen = freshUi ? treeUi.searchOpen : false
  const patchTreeUi = React.useCallback(
    (
      updater: (base: {
        expanded: Set<string>
        keyword: string
        searchOpen: boolean
      }) => Partial<{ expanded: Set<string>; keyword: string; searchOpen: boolean }>
    ) => {
      setTreeUi((prev) => {
        const base =
          prev.root === activeRootKey
            ? prev
            : { root: activeRootKey, expanded: EMPTY_SET, keyword: "", searchOpen: false }
        return { ...base, root: activeRootKey, ...updater(base) }
      })
    },
    [activeRootKey]
  )
  const treeScrollRef = React.useRef<HTMLDivElement>(null)

  // 预览文件祖先链展开为渲染期派生（activePath 变化即并入可见展开集），
  // effect 只负责滚动定位这一项 DOM 副作用
  const visibleExpanded = React.useMemo(() => {
    if (!activePath) {
      return expanded
    }
    const merged = new Set(expanded)
    const parts = activePath.split("/")
    for (let i = 1; i < parts.length; i++) {
      merged.add(parts.slice(0, i).join("/"))
    }
    return merged
  }, [expanded, activePath])

  React.useEffect(() => {
    if (!activePath) {
      return
    }
    // rAF 等一帧：派生展开落到 DOM 后行才存在
    const frame = requestAnimationFrame(() => {
      const row = treeScrollRef.current?.querySelector(
        `[data-fs-path="${CSS.escape(activePath)}"]`
      )
      row?.scrollIntoView({ block: "nearest" })
    })
    return () => cancelAnimationFrame(frame)
  }, [activePath])

  const toggle = (path: string) =>
    patchTreeUi((base) => {
      const next = new Set(base.expanded)
      if (next.has(path)) {
        next.delete(path)
      } else {
        next.add(path)
      }
      return { expanded: next }
    })

  /** 搜索结果点文件夹：退回树态并逐级展开祖先链（对标 ZCode） */
  const revealFolder = (folderPath: string) => {
    const parts = folderPath.split("/")
    const chain = new Set<string>()
    for (let i = 1; i <= parts.length; i++) {
      chain.add(parts.slice(0, i).join("/"))
    }
    patchTreeUi((base) => ({
      expanded: new Set([...base.expanded, ...chain]),
      keyword: "",
    }))
  }

  if (roots.length === 0) {
    return (
      <div className={cn("flex min-h-0 flex-1 items-center justify-center p-6", className)}>
        <p className="text-center text-body-sm text-subtle-foreground">
          未关联项目工作区
          <br />
          在项目中绑定源文件夹后可浏览文件
        </p>
      </div>
    )
  }

  // 多根：先选择再打开文件树
  if (multi && !activeRoot) {
    return (
      <div className={cn("flex min-h-0 flex-1 flex-col", className)}>
        <p className="px-3 py-2 text-label text-subtle-foreground">
          该项目绑定了多个源文件夹，先选择要浏览的文件夹
        </p>
        <ul className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {roots.map((root) => (
            <li key={root}>
              <button
                type="button"
                onClick={() => setPickedRoot(root)}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-left outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Folder className="size-4 shrink-0 text-doc-folder" />
                <span className="min-w-0 flex-1 truncate text-body-sm text-foreground">
                  查看文件 · {root}
                </span>
                <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
              </button>
            </li>
          ))}
        </ul>
      </div>
    )
  }

  const kw = keyword.trim().toLowerCase()
  const matched = kw
    ? entries
        .filter((entry) => entry.path.toLowerCase().includes(kw))
        .slice(0, 200)
    : []
  const tree = buildTree(entries)

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", className)}>
      {/* 工具行：根面包屑（多根可返回重选）+ 搜索（图标展开式，13rem 列宽下
          常驻输入框会挤没面包屑）+ 刷新 */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2">
        {searchOpen ? (
          <input
            autoFocus
            value={keyword}
            onChange={(event) => patchTreeUi(() => ({ keyword: event.target.value }))}
            onBlur={() => {
              if (!keyword) {
                patchTreeUi(() => ({ searchOpen: false }))
              }
            }}
            placeholder="搜索文件..."
            aria-label="搜索工作区文件"
            className="h-[1.625rem] min-w-0 flex-1 rounded-md border border-border bg-field px-2.5 text-body-sm text-foreground outline-none placeholder:text-subtle-foreground focus-visible:border-input"
          />
        ) : (
          <>
            {multi ? (
              <button
                type="button"
                onClick={() => setPickedRoot(null)}
                title="返回选择其他源文件夹"
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-body-sm text-muted-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronRight className="size-3 shrink-0 rotate-180 text-subtle-foreground" />
                <span className="min-w-0 truncate">
                  {folderName(activeRoot ?? "")}
                </span>
              </button>
            ) : (
              <span
                className="min-w-0 flex-1 truncate text-body-sm text-muted-foreground"
                title={activeRoot ?? undefined}
              >
                {folderName(activeRoot ?? "")}
              </span>
            )}
            <button
              type="button"
              aria-label="搜索文件"
              title="搜索文件"
              onClick={() => patchTreeUi(() => ({ searchOpen: true }))}
              className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Search className="size-3.5" />
            </button>
          </>
        )}
        <button
          type="button"
          aria-label="刷新文件列表"
          title="重新扫描工作区"
          onClick={refresh}
          className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
        </button>
      </div>
      <div ref={treeScrollRef} className="min-h-0 flex-1 overflow-y-auto px-1 py-1.5">
        {loading && entries.length === 0 ? (
          <p className="py-8 text-center text-body-sm text-subtle-foreground">扫描中…</p>
        ) : kw ? (
          matched.length === 0 ? (
            <p className="py-8 text-center text-body-sm text-subtle-foreground">
              未找到匹配的文件
            </p>
          ) : (
            <ul className="flex flex-col">
              {matched.map((entry) => {
                const isFolder = entry.kind === "folder"
                const { Icon, color } = isFolder
                  ? { Icon: Folder, color: "text-doc-folder" }
                  : entryIcon(entry.path, false)
                const slash = entry.path.lastIndexOf("/")
                return (
                  <li key={entry.path}>
                    <button
                      type="button"
                      title={isFolder ? undefined : "预览该文件"}
                      onClick={() =>
                        isFolder
                          ? revealFolder(entry.path)
                          : onOpenFile?.(entry.path)
                      }
                      className={cn(
                        "flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left outline-none transition-colors duration-(--duration-instant) ease-glass focus-visible:ring-2 focus-visible:ring-ring",
                        !isFolder && onOpenFile &&
                          "cursor-pointer hover:bg-accent"
                      )}
                    >
                      <Icon className={cn("size-3.5 shrink-0", color)} />
                      <span className="shrink-0 text-body-sm text-foreground">
                        {slash === -1 ? entry.path : entry.path.slice(slash + 1)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-label text-subtle-foreground">
                        {slash === -1 ? "" : entry.path.slice(0, slash)}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )
        ) : tree.length === 0 ? (
          <p className="py-8 text-center text-body-sm text-subtle-foreground">
            工作区为空
          </p>
        ) : (
          <ul className="flex flex-col">
            {tree.map((node) => (
              <TreeRow
                key={node.path}
                node={node}
                depth={0}
                expanded={visibleExpanded}
                activePath={activePath}
                onToggle={toggle}
                onOpenFile={onOpenFile}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

