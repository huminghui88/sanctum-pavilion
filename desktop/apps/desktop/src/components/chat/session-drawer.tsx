import * as React from "react"
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  Compass,
  Download,
  Ellipsis,
  ExternalLink,
  Eye,
  FileArchive,
  FileCode,
  FileCode2,
  FileQuestion,
  FileText,
  Folder,
  FolderOpen,
  FolderSearch,
  Globe,
  Loader2,
  Maximize2,
  Minimize2,
  PanelRightClose,
  PanelLeft,
  PanelLeftClose,
  Plus,
  RefreshCw,
  Search,
  Square,
  SquareTerminal,
  Workflow,
  X,
} from "lucide-react"
import { cn } from "cn"

import { Button } from "@workspace/ui/components/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import {
  CopyAction,
  DownloadAction,
  MdLite,
  MermaidPanel,
  type HtmlBlockRef,
  type MermaidBlockRef,
} from "./md-lite"
import { docSummary, docToMarkdown, type DocContent } from "@/lib/doc-view"
import {
  BlocksView,
  ImagePanel,
  SlidesPanel,
  TablePanel,
} from "@/components/doc/doc-viewers"
import { HtmlPreviewFrame, HtmlPreviewView } from "@/components/doc/html-preview-frame"
import { useHtmlPreviewUrl } from "@/lib/html-preview"
import { WorkspaceFileBrowser } from "@/components/workbench/workspace-tree"
import { SubagentSessionPanel } from "./subagent-session-panel"
import { useResponsiveMode } from "./panel-header"
import { useToast } from "@/components/toast"
import { listen } from "@tauri-apps/api/event"
import {
  browserPanelAttach,
  browserPanelBounds,
  browserPanelHistory,
  browserPanelNavigate,
  browserPanelReady,
  browserPanelReload,
  browserPanelReset,
  fsRevealFile,
  terminalKill,
  terminalRun,
} from "@/lib/tauri"
import {
  overlayOcclusionSnapshot,
  subscribeOverlayOcclusion,
} from "@/lib/native-overlay"
import { panelBounds, panelRect, panelVisible } from "@/lib/browser-panel"
import { useWorkbench } from "@/lib/store"
import type { ChatMessage, Project } from "@/lib/types"

/** 会话右侧抽屉侧边栏：工具页签容器。
 * 无页签时展示「开始」入口页（工作区文件 / 新建终端 / 浏览器）；
 * 打开工具即变成可切换、可关闭的页签（参考桌面端会话工作区面板）。
 * 会话中的 HTML 卡片点击「预览」后以 html 页签在此渲染（源码 / 预览切换 + 复制 / 下载）；
 * 产出页签的文件卡片点击后以 file 页签预览代码内容（行号 + 复制 / 下载）；
 * 子代理（B-07）没有总览目录页签：只能从会话内摘要行 / 底部浮动胶囊打开
 * 以描述命名的独立子智能体会话页签。
 */

/** 抽屉工具类型（html / mermaid / file 为会话内容块的侧边栏预览页签；
 *  subagent 为单个子代理的独立会话页签——只能从会话内摘要行 / 浮动胶囊打开，
 *  不再提供「子代理」总览目录页签） */
export type DrawerTool =
  | "files"
  | "terminal"
  | "browser"
  | "html"
  | "mermaid"
  | "file"
  | "subagent"

/** 产出文件卡片的预览内容（key 用于页签去重与聚焦） */
export type FilePreviewRef = {
  key: string
  name: string
  language: string
  code: string
  /** 工作区相对路径（真实文件才有；驱动「在资源管理器查看」定位） */
  path?: string
  /** 后端 doc 解析核心的结构化文档（存在时按真实数据渲染） */
  doc?: DocContent
  /** 不可预览原因（占位卡展示；如二进制拒绝、旧版 Office、图片超限） */
  unsupportedReason?: string
  /** 加载中：页签先开、内容异步填充 */
  pending?: boolean
}

/** 抽屉中一个已打开的工具页签；内容块页签携带源内容与标识 */
export type DrawerTab = {
  id: string
  tool: DrawerTool
  html?: HtmlBlockRef
  mermaid?: MermaidBlockRef
  file?: FilePreviewRef
  /** files 页签绑定的工作区根（跨项目浏览时覆盖会话默认 roots） */
  roots?: string[]
  /** subagent 页签：子代理 id（按它去重与查找会话） */
  subagentAgentId?: string
  /** subagent 页签标题（子代理描述；消息被清理后标题仍可辨认） */
  subagentTitle?: string
}

/** B-26：模型请求打开 / 导航浏览器页签；seq 变化使 BrowserPanel 重新初始化。
 *  外链点击 / 文本模型降级路线不带 requestId：只导航，不回传几何、不截图。 */
export type BrowserNavRequest = {
  url: string
  /** 后端等待的 requestId，面板就绪后原样回传（缺省 = 仅导航） */
  requestId?: string
  seq: number
}

let drawerTabSeed = 0

/** 页签 id 工厂（事件回调中调用，避免渲染期取随机值） */
export function nextDrawerTabId(): string {
  drawerTabSeed += 1
  return `drawer-tab-${drawerTabSeed}`
}

const TOOL_META: Record<
  DrawerTool,
  { label: string; tabLabel: string; desc: string; shortcut: string }
> = {
  files: {
    label: "工作区文件",
    tabLabel: "文件",
    desc: "浏览会话工作区的文件",
    shortcut: "Ctrl + P",
  },
  terminal: {
    label: "新建终端",
    tabLabel: "powershell",
    desc: "在会话工作区运行命令",
    shortcut: "Ctrl + `",
  },
  browser: {
    label: "浏览器",
    tabLabel: "浏览器",
    desc: "浏览网页",
    shortcut: "Ctrl + T",
  },
  html: {
    label: "HTML 预览",
    tabLabel: "HTML",
    desc: "在侧边栏渲染会话中的 HTML",
    shortcut: "",
  },
  mermaid: {
    label: "Mermaid 图",
    tabLabel: "Mermaid",
    desc: "在侧边栏查看 Mermaid 图",
    shortcut: "",
  },
  file: {
    label: "文件预览",
    tabLabel: "文件",
    desc: "在侧边栏查看产出文件的代码内容",
    shortcut: "",
  },
  subagent: {
    label: "子智能体会话",
    tabLabel: "子智能体",
    desc: "查看单个子代理的完整会话",
    shortcut: "",
  },
}

const TOOL_ORDER: DrawerTool[] = ["files", "terminal", "browser"]

/** 工具入口 / 页签图标 */
function ToolIcon({ tool, className }: { tool: DrawerTool; className?: string }) {
  if (tool === "files") {
    return <FolderOpen className={cn("size-4 text-doc-folder", className)} />
  }
  if (tool === "terminal") {
    return <SquareTerminal className={cn("size-4 text-status-info", className)} />
  }
  if (tool === "subagent") {
    return <Bot className={cn("size-4 text-status-success", className)} />
  }
  if (tool === "html") {
    return <FileCode className={cn("size-4 text-skill", className)} />
  }
  if (tool === "mermaid") {
    return <Workflow className={cn("size-4 text-text-2", className)} />
  }
  if (tool === "file") {
    return <FileCode2 className={cn("size-4 text-[#b07df6]", className)} />
  }
  return <Globe className={cn("size-4 text-status-info", className)} />
}

/** 页签展示名：内容块页签用页面标题 / 文件名（取不到时回退工具名） */
function tabLabel(tab: DrawerTab): string {
  // 子代理会话页签：标题 = 子代理描述（截断交给 tab 样式）
  if (tab.tool === "subagent") {
    return tab.subagentTitle?.trim() || TOOL_META.subagent.tabLabel
  }
  if (tab.tool === "html") {
    return tab.html?.title || TOOL_META.html.tabLabel
  }
  if (tab.tool === "mermaid") {
    return TOOL_META.mermaid.tabLabel
  }
  if (tab.tool === "file") {
    return tab.file?.name || TOOL_META.file.tabLabel
  }
  // 文件页签：树内原地预览后标题变文件名（对标 ZCode getSidePaneTabTitle）
  if (tab.tool === "files") {
    return tab.file?.name || TOOL_META.files.tabLabel
  }
  return TOOL_META[tab.tool].tabLabel
}

/** 工作区文件条目（桌面端为 fs_list_files 真实扫描结果；name 为相对路径） */
type WorkspaceEntry = { name: string; kind: "folder" | "md" | "zip" | "html" | "file" }

function EntryIcon({ kind }: { kind: WorkspaceEntry["kind"] }) {
  if (kind === "folder") {
    return <Folder className="size-3.5 shrink-0 text-doc-folder" />
  }
  if (kind === "md") {
    return <FileText className="size-3.5 shrink-0 text-doc-md" />
  }
  if (kind === "zip") {
    return <FileArchive className="size-3.5 shrink-0 text-doc-zip" />
  }
  return <FileCode className="size-3.5 shrink-0 text-doc-md" />
}

/** 「开始」入口页：居中的工具卡片列表 */
function DrawerHome({ onOpenTool }: { onOpenTool: (tool: DrawerTool) => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8">
      <div className="flex w-full max-w-[24rem] flex-col gap-3">
        {TOOL_ORDER.map((tool) => {
          const meta = TOOL_META[tool]
          return (
            <button
              key={tool}
              type="button"
              onClick={() => onOpenTool(tool)}
              className="lite flex cursor-pointer items-center gap-3 rounded-xl px-4 py-3.5 text-left transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ToolIcon tool={tool} className="size-[1.15rem] shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block text-body font-semibold text-text-1">
                  {meta.label}
                </span>
                <span className="mt-0.5 block truncate text-label text-text-3">
                  {meta.desc}
                </span>
              </span>
              <span className="shrink-0 text-label text-text-3">
                {meta.shortcut}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** 工作区文件面板：路径行（刷新 / 搜索）+ 文件列表 */
/** 工作区文件列表：桌面端传入真实扫描条目（entries）并支持点击预览（onOpenFile）；
 * 无 roots / 无条目时显示空态提示。name 为相对路径（多根带「根名/」前缀）。
 */
function FilesPanel({
  path,
  roots,
  entries: realEntries,
  file,
  onOpenFile,
  onNavigate,
}: {
  path: string | null
  /** 项目关联根目录（桌面端）：非空走文件树（多根先选根，对标 ZCode） */
  roots?: string[]
  entries?: WorkspaceEntry[]
  /** 树内原地预览的文件（files 页签的 tab.file） */
  file?: FilePreviewRef
  onOpenFile?: (path: string) => void
  /** 树点击原地导航（对标 ZCode navigateFileManagerSidePane：宿主更新 tab.file） */
  onNavigate?: (relPath: string, roots: string[]) => void
}) {
  // 桌面端真实工作区：左树右预览双栏（对标 ZCode FileManagerPane）；
  // 未关联项目（无 roots）时平铺列表退化为空态提示
  // （hooks 先行、分支后置，避免条件 return 打乱 hook 顺序）
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [keyword, setKeyword] = React.useState("")
  const [spinning, setSpinning] = React.useState(false)
  const [navVisible, setNavVisible] = React.useState(true)
  if (roots && roots.length > 0) {
    const navToggle = (
      <button
        type="button"
        aria-label={navVisible ? "收起文件导航" : "显示文件导航"}
        title={navVisible ? "收起文件导航" : "显示文件导航"}
        onClick={() => setNavVisible((current) => !current)}
        className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-text-3 outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-surface-hover hover:text-text-1 focus-visible:ring-2 focus-visible:ring-ring"
      >
        {navVisible ? (
          <PanelLeftClose className="size-3.5" />
        ) : (
          <PanelLeft className="size-3.5" />
        )}
      </button>
    )
    return (
      <div className="flex min-h-0 flex-1">
        {navVisible ? (
          <div className="flex w-[13rem] shrink-0 flex-col border-r border-border">
            <WorkspaceFileBrowser
              roots={roots}
              activePath={file?.path}
              onOpenFile={
                onNavigate ? (relPath) => onNavigate(relPath, roots) : onOpenFile
              }
              className="min-h-0 flex-1"
            />
          </div>
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col">
          {file ? (
            <FilePanel
              key={`${file.key}:${file.pending ? "p" : "d"}`}
              file={file}
              roots={roots}
              leading={navToggle}
            />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
                {navToggle}
                <span className="min-w-0 flex-1 truncate text-body-sm font-semibold text-text-2">
                  工作区文件
                </span>
              </div>
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-text-3">
                <FolderOpen className="size-6" aria-hidden="true" />
                <span className="text-body-sm">从目录中选择一个文件</span>
              </div>
            </div>
          )}
        </div>
      </div>
    )
  }
  const entries = (realEntries ?? []).filter((entry) =>
    keyword ? entry.name.toLowerCase().includes(keyword.toLowerCase()) : true
  )
  const refresh = () => {
    setSpinning(true)
    setTimeout(() => setSpinning(false), 600)
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-3">
        <span
          className="min-w-0 flex-1 truncate text-body-sm text-text-2"
          title={path ?? undefined}
        >
          {path ?? "未关联项目工作区"}
        </span>
        {searchOpen ? (
          <input
            autoFocus
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            onBlur={() => {
              if (!keyword) {
                setSearchOpen(false)
              }
            }}
            placeholder="搜索文件"
            aria-label="搜索工作区文件"
            className="h-[1.625rem] w-36 rounded-md border border-border bg-surface-sunken px-2.5 text-body-sm text-text-1 outline-none placeholder:text-text-3 focus-visible:border-border-strong"
          />
        ) : null}
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="刷新文件列表"
          onClick={refresh}
          className="text-text-3"
        >
          <RefreshCw className={cn("size-3.5", spinning && "animate-spin")} />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="搜索文件"
          onClick={() => setSearchOpen(true)}
          className="text-text-3"
        >
          <Search className="size-3.5" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {entries.length === 0 ? (
          keyword ? (
            <p className="py-10 text-center text-body-sm text-text-3">
              未找到匹配的文件
            </p>
          ) : (
            <div className="flex h-full min-h-[8rem] flex-col items-center justify-center gap-2 text-text-3">
              <FolderOpen className="size-6" aria-hidden="true" />
              <span className="text-body-sm">未关联项目工作区</span>
              <span className="text-label">
                智能体仍可使用会话临时工作区；绑定项目文件夹后可浏览项目文件
              </span>
            </div>
          )
        ) : (
          <ul className="flex flex-col">
            {entries.map((entry) => (
              <li key={entry.name}>
                <button
                  type="button"
                  title={entry.kind === "folder" ? entry.name : "在侧边栏预览该文件"}
                  onClick={
                    entry.kind === "folder" || !onOpenFile
                      ? undefined
                      : () => onOpenFile(entry.name)
                  }
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors duration-(--duration-instant) ease-glass outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    entry.kind !== "folder" && onOpenFile && "cursor-pointer hover:bg-surface-hover"
                  )}
                >
                  <EntryIcon kind={entry.kind} />
                  <span className="min-w-0 flex-1 truncate text-body-sm text-text-1">
                    {entry.name}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

/** 终端面板（A-07）：用户输入的命令真实执行，输出经 Channel 流式呈现。
 *  轻量档：每条命令一个进程，不做 PTY / stdin 交互；停止会结束进程树。 */
function TerminalPanel({
  sessionId,
  workspaceRoots,
  path,
  active = true,
}: {
  /** 会话 id（无项目会话用它定位 scratch）；项目级文件抽屉为空时仅在项目根内执行 */
  sessionId?: string
  workspaceRoots: string[]
  /** 初始提示符目录（项目主目录；无项目时为空，后端使用会话 scratch） */
  path: string | null
  /** 页签可见时才吸底滚动（隐藏时 display:none 的高度为 0） */
  active?: boolean
}) {
  type TerminalBlock = {
    id: number
    kind: "command" | "stdout" | "stderr" | "meta" | "error"
    text: string
  }
  const OUTPUT_LIMIT = 512 * 1024
  const [blocks, setBlocks] = React.useState<TerminalBlock[]>([])
  const [input, setInput] = React.useState("")
  const [running, setRunning] = React.useState(false)
  const [cwd, setCwd] = React.useState<string | null>(null)
  const [history, setHistory] = React.useState<string[]>([])
  const blockIdRef = React.useRef(0)
  const outputCharsRef = React.useRef(0)
  const capNotifiedRef = React.useRef(false)
  const runIdRef = React.useRef<string | null>(null)
  const runningRef = React.useRef(false)
  const historyIndexRef = React.useRef(-1)
  const scrollRef = React.useRef<HTMLDivElement>(null)
  const panelRef = React.useRef<HTMLDivElement>(null)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const stickRef = React.useRef(true)

  const prompt = `PS ${cwd ?? path ?? "临时工作区"}>`
  const nextBlockId = () => {
    blockIdRef.current += 1
    return blockIdRef.current
  }

  React.useEffect(() => {
    if (!active) {
      return
    }
    const el = scrollRef.current
    if (el && stickRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [blocks, active])

  // 关闭抽屉 / 切换会话时终止运行中的命令（key 由调用方按 sessionId 重建）
  React.useEffect(
    () => () => {
      const runId = runIdRef.current
      if (runId) {
        void terminalKill(runId).catch(() => {})
      }
    },
    []
  )

  const stop = React.useCallback(() => {
    const runId = runIdRef.current
    if (!runId) {
      return
    }
    void terminalKill(runId).catch((error: unknown) => {
      setBlocks((current) => [
        ...current,
        {
          id: nextBlockId(),
          kind: "error",
          text: `停止命令失败：${error instanceof Error ? error.message : String(error)}`,
        },
      ])
    })
  }, [])

  // 运行中 Ctrl+C：有文本选区时交给复制，否则终止进程树
  React.useEffect(() => {
    if (!running) {
      return undefined
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.metaKey) {
        return
      }
      if (event.key.toLowerCase() !== "c") {
        return
      }
      // 只在终端面板内响应，避免用户在其他输入框复制时误停命令
      if (!panelRef.current?.contains(document.activeElement)) {
        return
      }
      const selection = window.getSelection()
      if (selection && !selection.isCollapsed) {
        return
      }
      event.preventDefault()
      stop()
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [running, stop])

  const appendChunk = (kind: "stdout" | "stderr", text: string) => {
    if (!text) {
      return
    }
    if (outputCharsRef.current >= OUTPUT_LIMIT) {
      if (!capNotifiedRef.current) {
        capNotifiedRef.current = true
        setBlocks((current) => [
          ...current,
          { id: nextBlockId(), kind: "meta", text: "输出超过 512 KB，后续内容已省略（clear 后重试）" },
        ])
      }
      return
    }
    const room = OUTPUT_LIMIT - outputCharsRef.current
    const data = text.length > room ? text.slice(0, room) : text
    outputCharsRef.current += data.length
    setBlocks((current) => {
      const last = current[current.length - 1]
      if (last && last.kind === kind) {
        return [...current.slice(0, -1), { ...last, text: last.text + data }]
      }
      return [...current, { id: nextBlockId(), kind, text: data }]
    })
    if (data.length < text.length && !capNotifiedRef.current) {
      capNotifiedRef.current = true
      setBlocks((current) => [
        ...current,
        { id: nextBlockId(), kind: "meta", text: "输出超过 512 KB，后续内容已省略（clear 后重试）" },
      ])
    }
  }

  const submit = () => {
    const raw = input
    const command = raw.trim()
    if (!command) {
      setInput("")
      return
    }
    if (runningRef.current) {
      setBlocks((current) => [
        ...current,
        { id: nextBlockId(), kind: "meta", text: "命令运行中，请先停止或等待结束" },
      ])
      return
    }
    if (!sessionId && workspaceRoots.length === 0) {
      setBlocks((current) => [
        ...current,
        {
          id: nextBlockId(),
          kind: "error",
          text: "当前没有可用的工作区：请先关联项目目录，或在会话内使用终端（无项目会话使用会话临时工作区）。",
        },
      ])
      return
    }
    setInput("")
    setHistory((current) => [...current, raw].slice(-100))
    historyIndexRef.current = -1
    if (command.toLowerCase() === "clear") {
      setBlocks([])
      outputCharsRef.current = 0
      capNotifiedRef.current = false
      return
    }
    if (command.toLowerCase() === "help") {
      setBlocks((current) => [
        ...current,
        { id: nextBlockId(), kind: "command", text: `$ ${command}` },
        {
          id: nextBlockId(),
          kind: "meta",
          text: "输入任意命令回车执行：每条命令独立进程，cd / 环境变量不跨命令保留；clear 清屏；运行中点停止或 Ctrl+C 终止进程树。",
        },
      ])
      return
    }

    setBlocks((current) => [
      ...current,
      { id: nextBlockId(), kind: "command", text: `$ ${command}` },
    ])
    outputCharsRef.current = 0
    capNotifiedRef.current = false
    runningRef.current = true
    setRunning(true)
    runIdRef.current = null
    stickRef.current = true

    let settled = false
    const settle = (data: {
      exitCode: number | null
      timedOut: boolean
      cancelled: boolean
      truncated: boolean
      elapsedMs: number
    }) => {
      if (settled) {
        return
      }
      settled = true
      runIdRef.current = null
      runningRef.current = false
      setRunning(false)
      const status = data.cancelled
        ? "已停止"
        : data.timedOut
          ? "已超时终止"
          : data.exitCode === null
            ? "进程结束（无退出码）"
            : `退出码 ${data.exitCode}`
      const elapsed = (data.elapsedMs / 1000).toFixed(2)
      const truncated = data.truncated ? " · 输出已截断" : ""
      setBlocks((current) => [
        ...current,
        { id: nextBlockId(), kind: "meta", text: `[${status} · ${elapsed}s${truncated}]` },
      ])
    }

    void terminalRun(
      { sessionId: sessionId ?? "", workspaceRoots, command },
      (event) => {
        if (event.kind === "started") {
          runIdRef.current = event.runId
          setCwd(event.cwd)
          return
        }
        if (event.kind === "output") {
          appendChunk(event.stream, event.data)
          return
        }
        settle(event)
      }
    )
      .then(settle)
      .catch((error: unknown) => {
        if (settled) {
          return
        }
        settled = true
        runIdRef.current = null
        runningRef.current = false
        setRunning(false)
        setBlocks((current) => [
          ...current,
          {
            id: nextBlockId(),
            kind: "error",
            text: `命令启动失败：${error instanceof Error ? error.message : String(error)}`,
          },
        ])
      })
  }

  const navigateHistory = (direction: -1 | 1) => {
    if (history.length === 0) {
      return
    }
    const current = historyIndexRef.current
    if (direction < 0) {
      const next = current < 0 ? history.length - 1 : Math.max(0, current - 1)
      historyIndexRef.current = next
      setInput(history[next] ?? "")
      return
    }
    if (current < 0) {
      return
    }
    const next = current + 1
    if (next >= history.length) {
      historyIndexRef.current = -1
      setInput("")
      return
    }
    historyIndexRef.current = next
    setInput(history[next] ?? "")
  }

  return (
    <div ref={panelRef} className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onClick={() => inputRef.current?.focus()}
        onScroll={() => {
          const el = scrollRef.current
          if (el) {
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
          }
        }}
        className="min-h-0 flex-1 cursor-text overflow-y-auto px-3.5 py-3 font-mono text-body-sm leading-relaxed"
      >
        {blocks.length === 0 ? (
          <div className="space-y-1 text-text-3">
            <p>终端命令直接在你的工作区执行（不经过智能体审批）。</p>
            <p>每条命令独立进程：cd / 环境变量不跨命令保留；clear 清屏，help 查看说明。</p>
          </div>
        ) : null}
        {blocks.map((block) =>
          block.kind === "command" ? (
            <p key={block.id} className="break-all whitespace-pre-wrap text-text-1">
              <span className="text-text-3">{prompt}</span> {block.text}
            </p>
          ) : block.kind === "stdout" ? (
            <pre key={block.id} className="break-all whitespace-pre-wrap text-text-2">
              {block.text}
            </pre>
          ) : block.kind === "stderr" ? (
            <pre key={block.id} className="break-all whitespace-pre-wrap text-warning">
              {block.text}
            </pre>
          ) : (
            <p
              key={block.id}
              className={cn(
                "break-all whitespace-pre-wrap text-label",
                block.kind === "error" ? "text-warning" : "text-text-3"
              )}
            >
              {block.text}
            </p>
          )
        )}
      </div>
      <div className="shrink-0 border-t border-border px-3.5 py-2">
        <div className="flex items-center gap-1.5">
          <span
            className="max-w-[45%] shrink-0 truncate text-text-1"
            title={cwd ?? path ?? "临时工作区"}
          >
            {prompt}
          </span>
          <input
            ref={inputRef}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                submit()
                return
              }
              if (event.key === "ArrowUp" && !event.altKey && !event.metaKey) {
                event.preventDefault()
                navigateHistory(-1)
                return
              }
              if (event.key === "ArrowDown" && !event.altKey && !event.metaKey) {
                event.preventDefault()
                navigateHistory(1)
              }
            }}
            placeholder={running ? "命令运行中…（可点停止或 Ctrl+C）" : "输入命令，Enter 执行"}
            aria-label="终端命令输入"
            spellCheck={false}
            autoComplete="off"
            className="min-w-0 flex-1 border-none bg-transparent text-text-1 caret-text-1 outline-none placeholder:text-text-3"
          />
          {running ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="停止终端命令"
              title="停止命令（Ctrl+C）"
              onClick={stop}
              className="text-text-2"
            >
              <Square className="size-3.5" />
            </Button>
          ) : null}
        </div>
        <p className="mt-1 text-label text-text-3">
          一命令一进程；cd / 环境变量不保留；终端命令不经智能体审批。
        </p>
      </div>
    </div>
  )
}

/** 浏览器面板：地址栏（前进/后退/刷新/外链）+ 原生子 WebView 占位区。
 *  B-26 后置：页面在独立原生 WebView（`browser-panel`）中渲染，不受
 *  X-Frame-Options 限制；本组件只负责地址栏、历史与几何 / 可见性同步。
 *  原生层永远盖在 HTML 之上，弹层打开 / 设置页 / 页签切走时隐藏。 */
function BrowserPanel({
  initialUrl,
  requestId,
}: {
  initialUrl?: string
  requestId?: string
}) {
  const initial = initialUrl?.trim() ?? ""
  const { settingsSection } = useWorkbench()
  const settingsOpen = settingsSection !== null
  const occluded =
    React.useSyncExternalStore(
      subscribeOverlayOcclusion,
      overlayOcclusionSnapshot,
      overlayOcclusionSnapshot
    ) === 1
  const [draft, setDraft] = React.useState(initial)
  const [history, setHistory] = React.useState<{ items: string[]; index: number }>(() =>
    initial ? { items: [initial], index: 0 } : { items: [], index: -1 }
  )
  const [attached, setAttached] = React.useState(false)
  const [failed, setFailed] = React.useState<string | null>(null)
  const containerRef = React.useRef<HTMLDivElement>(null)
  const attachedRef = React.useRef(false)
  const readySentRef = React.useRef(false)
  const lastBoundsRef = React.useRef("")
  const current = history.index >= 0 ? history.items[history.index] : ""

  const nextHistory = (url: string) => {
    setHistory((state) => {
      const active = state.index >= 0 ? state.items[state.index] : ""
      if (url === active) {
        return state
      }
      return {
        items: [...state.items.slice(0, state.index + 1), url],
        index: state.index + 1,
      }
    })
  }

  /** 读取占位容器几何并同步给原生层（rAF 节流由 ResizeObserver 回调保证）。 */
  const syncBounds = React.useCallback(() => {
    const element = containerRef.current
    if (!element) {
      return
    }
    const rect = panelRect(element.getBoundingClientRect())
    const visible =
      !failed &&
      panelVisible({
        attached: attachedRef.current,
        rect,
        settingsOpen,
        overlayOccluded: occluded,
        documentHidden: document.visibilityState === "hidden",
      })
    const bounds = panelBounds(rect, visible)
    const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height},${bounds.visible}`
    if (key === lastBoundsRef.current) {
      return
    }
    lastBoundsRef.current = key
    void browserPanelBounds(bounds).catch(() => undefined)
  }, [settingsOpen, occluded, failed])

  // 挂载 / 初始导航：创建或复用原生子 WebView（几何未展开时短暂重试）。
  React.useEffect(() => {
    let disposed = false
    let timer = 0
    let attempts = 0
    const node = containerRef.current
    const attach = () => {
      if (disposed) {
        return
      }
      const rect = node ? panelRect(node.getBoundingClientRect()) : null
      if (!rect || rect.width < 64 || rect.height < 64) {
        attempts += 1
        if (attempts <= 10) {
          timer = window.setTimeout(attach, 100)
        }
        return
      }
      void browserPanelAttach({
        ...panelBounds(rect, false),
        ...(initial ? { url: initial } : {}),
      })
        .then((result) => {
          if (disposed) {
            return
          }
          attachedRef.current = result.attached
          setAttached(result.attached)
          if (result.url) {
            nextHistory(result.url)
            setDraft(result.url)
          }
          // 挂载后统一由 ResizeObserver / 本 effect 触发一次可见性同步
          syncBounds()
        })
        .catch(() => undefined)
    }
    timer = window.setTimeout(attach, 0)
    return () => {
      disposed = true
      window.clearTimeout(timer)
      attachedRef.current = false
      if (node) {
        const rect = panelRect(node.getBoundingClientRect())
        void browserPanelBounds(panelBounds(rect, false)).catch(() => undefined)
      }
    }
    // 每个 browserNav.seq 重新挂载一次（父级 key），此处只需处理本次初始值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial])

  // 几何 / 遮挡 / 设置页变化 → 同步原生层位置与显隐
  React.useEffect(() => {
    syncBounds()
    const element = containerRef.current
    if (!element) {
      return
    }
    let frame = 0
    const schedule = () => {
      if (frame) {
        return
      }
      frame = requestAnimationFrame(() => {
        frame = 0
        syncBounds()
      })
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(element)
    window.addEventListener("resize", schedule)
    document.addEventListener("visibilitychange", schedule)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", schedule)
      document.removeEventListener("visibilitychange", schedule)
      if (frame) {
        cancelAnimationFrame(frame)
      }
    }
  }, [syncBounds])

  // 页面加载状态：同步地址栏 / 历史；加载完成（或兜底 6s）回传就绪
  React.useEffect(() => {
    let disposed = false
    const unlistenState = listen<{ url: string; loading: boolean }>(
      "browser-panel-state",
      (event) => {
        if (disposed) {
          return
        }
        const { url, loading } = event.payload
        if (!url) {
          return
        }
        attachedRef.current = true
        setAttached(true)
        setDraft(url)
        if (!loading) {
          // 只在加载完成时入历史（重定向链的 Started 不重复累积）
          nextHistory(url)
          const target = readySentRef.current ? null : requestId
          if (target) {
            readySentRef.current = true
            void browserPanelReady({ requestId: target, url }).catch(() => undefined)
          }
        }
      }
    )
    const unlistenFailed = listen<{ reason?: string }>(
      "browser-panel-failed",
      (event) => {
        if (disposed) {
          return
        }
        setFailed(event.payload?.reason || "渲染进程异常退出")
      }
    )
    return () => {
      disposed = true
      void unlistenState.then((stop) => stop())
      void unlistenFailed.then((stop) => stop())
    }
    // requestId 随 key 固定；监听只注册一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 就绪兜底：页面在 6s 内没有触发 Finished 也回传，后端按当前画面截图
  React.useEffect(() => {
    if (!requestId) {
      return
    }
    const timer = window.setTimeout(() => {
      if (readySentRef.current) {
        return
      }
      readySentRef.current = true
      void browserPanelReady({ requestId, url: initial }).catch(() => undefined)
    }, 6000)
    return () => window.clearTimeout(timer)
  }, [initial, requestId])

  const normalize = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed) {
      return ""
    }
    return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  }

  const navigate = (raw: string) => {
    const url = normalize(raw)
    if (!url) {
      return
    }
    setDraft(url)
    if (!attachedRef.current) {
      const element = containerRef.current
      const rect = element ? panelRect(element.getBoundingClientRect()) : null
      if (!rect) {
        return
      }
      const visible = panelVisible({
        attached: true,
        rect,
        settingsOpen,
        overlayOccluded: occluded,
        documentHidden: document.visibilityState === "hidden",
      })
      void browserPanelAttach({ ...panelBounds(rect, visible), url })
        .then((result) => {
          attachedRef.current = result.attached
          setAttached(result.attached)
          if (result.url) {
            nextHistory(result.url)
          }
        })
        .catch(() => undefined)
      nextHistory(url)
      return
    }
    nextHistory(url)
    void browserPanelNavigate(url).catch(() => undefined)
  }

  /** 渲染进程失败后的重建：清空原生句柄，再按当前地址重新创建。 */
  const reopen = () => {
    const target = current || initial
    void browserPanelReset()
      .then(() => {
        attachedRef.current = false
        setAttached(false)
        setFailed(null)
        if (target) {
          navigate(target)
        }
      })
      .catch(() => undefined)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-0.5 border-b border-border px-2.5">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="后退"
          disabled={history.index <= 0}
          onClick={() => {
            void browserPanelHistory("back").catch(() => undefined)
          }}
          className="text-text-3"
        >
          <ArrowLeft className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="前进"
          disabled={history.index >= history.items.length - 1}
          onClick={() => {
            void browserPanelHistory("forward").catch(() => undefined)
          }}
          className="text-text-3"
        >
          <ArrowRight className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="重新加载"
          disabled={!attached}
          onClick={() => {
            void browserPanelReload().catch(() => undefined)
          }}
          className="text-text-3"
        >
          <RefreshCw className="size-3.5" />
        </Button>
        <form
          className="mx-1 min-w-0 flex-1"
          onSubmit={(event) => {
            event.preventDefault()
            navigate(draft)
          }}
        >
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="输入 HTTP(S) 地址"
            aria-label="浏览器地址"
            spellCheck={false}
            autoComplete="off"
            className="h-[1.75rem] w-full rounded-md border border-border bg-surface-sunken px-3 text-body-sm text-text-1 outline-none transition-colors placeholder:text-text-3 focus-visible:border-border-strong"
          />
        </form>
        {current && /^https?:\/\//i.test(current) ? (
          <a
            href={current}
            target="_blank"
            rel="noreferrer"
            aria-label="在外部浏览器打开"
            className="grid size-6 shrink-0 place-items-center rounded-md text-text-3 transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-surface-hover hover:text-text-1 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ExternalLink className="size-3.5" />
          </a>
        ) : null}
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col bg-white">
        {/* 原生子 WebView 覆盖此占位区；未创建页面时显示空态 */}
        <div ref={containerRef} className="min-h-0 w-full flex-1" />
        {!attached ? (
          <p className="pointer-events-none absolute inset-0 flex items-center justify-center bg-surface-1 text-body-sm text-text-3">
            输入 HTTP(S) 地址开始浏览
          </p>
        ) : null}
        {failed ? (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-surface-1 px-4 text-center">
            <p className="text-body-sm font-medium text-status-danger">浏览器页面进程异常</p>
            <p className="max-w-[22rem] text-caption text-text-3">{failed}</p>
            <Button variant="ghost" size="xs" onClick={reopen}>
              重新打开
            </Button>
          </div>
        ) : null}
      </div>
      <p className="shrink-0 px-3 py-1.5 text-center text-caption text-text-3">
        网页在独立原生视图中运行（只读）；设置页或弹层打开时页面会暂时隐藏。
      </p>
    </div>
  )
}

/** HTML 预览面板：源码 / 预览切换 + 刷新 + 复制 / 下载。
 *  A-14：预览走 `preview://` 独立来源（不再 srcDoc），刷新按钮强制重发预览内容。 */
function HtmlPanel({ html }: { html: HtmlBlockRef }) {
  const [view, setView] = React.useState<"preview" | "source">("preview")
  const { url, error, reload } = useHtmlPreviewUrl(html.key, html.code)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
        <span
          className="min-w-0 flex-1 truncate text-body-sm font-semibold text-text-1"
          title={html.title || undefined}
        >
          {html.title || "未命名页面"}
        </span>
        {/* 头部操作统一纯图标（含义走悬浮提示） */}
        <PreviewToggle view={view} onChange={setView} previewLabel="预览" />
        {view === "preview" ? (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="重新加载预览"
            onClick={reload}
            className="shrink-0 text-text-3"
          >
            <RefreshCw className="size-3.5" />
          </Button>
        ) : null}
        <span className="h-4 w-px shrink-0 bg-border" aria-hidden="true" />
        <CopyAction code={html.code} iconOnly />
        <DownloadAction code={html.code} title={html.title} iconOnly />
      </div>
      {view === "preview" ? (
        <HtmlPreviewView url={url} error={error} title="HTML 侧边栏预览" />
      ) : (
        <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-body-sm leading-relaxed whitespace-pre text-text-1">
          <code>{html.code}</code>
        </pre>
      )}
    </div>
  )
}

/* ============ 产出文件按类型分发查看器 ============ */

/** 产出文件的查看器形态（卡片图标 / 类别标签与抽屉预览共用） */
export type FileViewerKind =
  | "html" // 预览 / 源码切换（iframe）
  | "markdown" // 渲染 / 源码切换（MdLite）
  | "svg" // 预览 / 源码切换（img）
  | "table" // 表格直接展示（csv / tsv / xlsx…）
  | "richtext" // 富文本直接展示（docx / rtf…）
  | "slides" // 幻灯片直接展示（pptx…）
  | "pdf" // PDF 文本流（后端 pdf-extract 解析）
  | "image" // 图片真渲染（后端 base64 dataURL）
  | "code" // 纯文本代码（行号视图）
  | "placeholder" // 二进制等不可解析类型（占位说明）

const EXT_KIND: Record<string, FileViewerKind> = {
  html: "html", htm: "html", xhtml: "html",
  md: "markdown", markdown: "markdown", mdx: "markdown",
  svg: "svg",
  csv: "table", tsv: "table", xlsx: "table", xls: "table", ods: "table",
  docx: "richtext", doc: "richtext", rtf: "richtext", odt: "richtext",
  pptx: "slides", ppt: "slides", odp: "slides",
  pdf: "pdf",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image",
  bmp: "image", ico: "image",
  zip: "placeholder", rar: "placeholder", "7z": "placeholder", tar: "placeholder",
  gz: "placeholder", exe: "placeholder", dmg: "placeholder", bin: "placeholder",
  mp4: "placeholder", mov: "placeholder", mp3: "placeholder", wav: "placeholder",
}

/** 按文件名扩展名（识别不了再兜底语言名）判定查看器形态 */
export function detectFileViewer(name: string, language: string): FileViewerKind {
  const byExt = name.includes(".")
    ? EXT_KIND[(name.split(".").pop() ?? "").toLowerCase()]
    : undefined
  return byExt ?? EXT_KIND[language.toLowerCase()] ?? "code"
}

/** 查看器形态的类别展示名（卡片类别标签 / 预览页脚共用） */
export const FILE_KIND_LABEL: Record<FileViewerKind, string> = {
  html: "网页",
  markdown: "文档",
  svg: "图像",
  table: "表格",
  richtext: "文档",
  slides: "演示",
  pdf: "PDF",
  image: "图像",
  code: "代码",
  placeholder: "文件",
}

/** 行号代码视图（源码模式与纯文本文件共用） */
function LineCodeView({ code }: { code: string }) {
  const lines = code.replace(/\n$/, "").split("\n")
  return (
    <div className="min-h-0 flex-1 overflow-auto px-3 py-2.5">
      <pre className="font-mono text-body-sm leading-relaxed whitespace-pre text-text-1">
        <code>
          {lines.map((line, index) => (
            <span key={index} className="flex">
              <span
                aria-hidden="true"
                className="mr-3 w-8 shrink-0 select-none text-right text-text-3 tabular-nums"
              >
                {index + 1}
              </span>
              <span className="min-w-0 flex-1 break-all">{line || " "}</span>
            </span>
          ))}
        </code>
      </pre>
    </div>
  )
}

/** 富文本视图（docx 投影文本）：空行分段，# / ## 行作小标题 */
function RichTextPanel({ code }: { code: string }) {
  const blocks = code
    .replace(/\n$/, "")
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
  return (
    <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
      {blocks.map((block, i) => {
        const heading = /^(#{1,3})\s+(.*)$/.exec(block)
        if (heading) {
          return (
            <p
              key={i}
              className={cn(
                "font-heading font-semibold text-text-1",
                heading[1].length === 1 ? "text-body" : "text-body-sm",
                i > 0 && "mt-3"
              )}
            >
              {heading[2]}
            </p>
          )
        }
        return (
          <p key={i} className="mt-1.5 text-body-sm leading-relaxed whitespace-pre-wrap text-text-2">
            {block}
          </p>
        )
      })}
    </div>
  )
}

/** 图片预览与表格 / 幻灯片 / 块流版式视图已抽至 @/components/doc/doc-viewers（A-21，
 *  与知识库详情抽屉共用） */

/** 不可解析类型的占位视图（带原因时展示后端返回的具体说明） */
function PlaceholderPanel({
  file,
  kindLabel,
  reason,
}: {
  file: FilePreviewRef
  kindLabel: string
  reason?: string
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
      <span className="grid size-12 place-items-center rounded-2xl border border-border bg-surface-2 text-text-3">
        <FileQuestion className="size-6" />
      </span>
      <p className="font-heading text-body font-semibold text-text-2">
        {kindLabel}暂不支持内容预览
      </p>
      <p className="max-w-[20rem] text-label leading-relaxed text-text-3">
        {reason ?? `「${file.name}」为 ${file.language || kindLabel} 内容，暂无法内联解析，可下载原文件查看。`}
      </p>
    </div>
  )
}

/** 预览 / 源码分段切换（html / markdown / svg 用）：纯图标段，含义走悬浮提示 */
function PreviewToggle({
  view,
  onChange,
  previewLabel,
}: {
  view: "preview" | "source"
  onChange: (view: "preview" | "source") => void
  previewLabel: string
}) {
  return (
    <div
      role="group"
      aria-label="切换预览与源码"
      className="flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-surface-tint p-0.5"
    >
      {(["preview", "source"] as const).map((mode) => {
        const label = mode === "preview" ? previewLabel : "源码"
        return (
          <button
            key={mode}
            type="button"
            aria-pressed={view === mode}
            aria-label={label}
            title={label}
            onClick={() => onChange(mode)}
            className={cn(
              "flex size-[1.375rem] cursor-pointer items-center justify-center rounded text-caption font-semibold transition-colors duration-(--duration-instant) ease-glass outline-none focus-visible:ring-2 focus-visible:ring-ring",
              view === mode
                ? "bg-surface-selected text-text-1 shadow-sm"
                : "text-text-3 hover:text-text-1"
            )}
          >
            {mode === "preview" ? <Eye className="size-3" /> : <FileCode className="size-3" />}
          </button>
        )
      })}
    </div>
  )
}

/** reveal 处理复用：头部按钮与 ⋯ 悬浮窗菜单项同一逻辑 */
function useRevealHandler(roots: string[] | undefined, path: string | undefined) {
  const { toast } = useToast()
  return React.useCallback(() => {
    if (!roots || !path) {
      return
    }
    void fsRevealFile(roots, path).catch((error: unknown) =>
      toast(
        "danger",
        "打开文件管理器失败",
        error instanceof Error ? error.message : String(error)
      )
    )
  }, [roots, path, toast])
}

/** 在资源管理器查看（对标 ZCode reveal 项：仅工作区真实文件可用）：纯图标，含义走悬浮提示 */
function RevealAction({ roots, path }: { roots: string[]; path: string }) {
  const reveal = useRevealHandler(roots, path)
  return (
    <button
      type="button"
      aria-label="在资源管理器查看"
      title="在资源管理器查看"
      onClick={reveal}
      className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-text-3 transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-surface-hover hover:text-text-1 focus-visible:ring-2 focus-visible:ring-ring"
    >
      <FolderSearch className="size-3.5" />
    </button>
  )
}

/** 产出文件预览面板：后端解析的结构化文档优先（doc 分支），其余按类型分发
 *  查看器（可渲染类型支持预览 / 源码切换）。
 *  挂载处以 file.key 为 React key —— 页签内容更换时组件重挂载，
 *  view / sheet 等内部状态自然重置。 */
function FilePanel({
  file,
  roots,
  leading,
}: {
  file: FilePreviewRef
  roots?: string[]
  /** 头部最前的附加操作（文件页签双栏时注入导航显隐 toggle） */
  leading?: React.ReactNode
}) {
  const kind = detectFileViewer(file.name, file.language)
  const doc = file.doc
  const [view, setView] = React.useState<"preview" | "source">("preview")
  const lines = file.code.replace(/\n$/, "").split("\n")
  const toggleable =
    !doc && !file.pending && !file.unsupportedReason &&
    (kind === "html" || kind === "markdown" || kind === "svg")
  const previewLabel =
    kind === "markdown" ? "渲染" : kind === "svg" ? "图像" : "预览"
  const svgUrl = `data:image/svg+xml;utf8,${encodeURIComponent(file.code)}`
  const kindLabel = FILE_KIND_LABEL[kind]
  // 文档模式的复制 / 下载正文：markdown 投影（code 为空时的兜底来源）
  const textBody = file.code || (doc ? docToMarkdown(doc) : "")
  // 图片：正文为空，复制 / 「下载正文」没有意义——改为直接保存原图
  const imageDoc = doc && doc.kind === "image" && doc.dataUrl ? doc : null

  let content: React.ReactNode
  if (file.pending) {
    content = (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-text-3">
        <Loader2 className="size-5 animate-spin" aria-hidden="true" />
        <span className="text-caption">解析中…</span>
      </div>
    )
  } else if (file.unsupportedReason) {
    content = <PlaceholderPanel file={file} kindLabel={kindLabel} reason={file.unsupportedReason} />
  } else if (doc && doc.kind === "image" && doc.dataUrl) {
    content = <ImagePanel src={doc.dataUrl} name={file.name} />
  } else if (doc?.sheets && doc.sheets.length > 0) {
    content = <TablePanel code={file.code} sheets={doc.sheets} />
  } else if (doc?.slides && doc.slides.length > 0) {
    content = <SlidesPanel code={file.code} slides={doc.slides} />
  } else if (doc?.blocks && doc.blocks.length > 0) {
    content = <BlocksView blocks={doc.blocks} />
  } else if (doc) {
    // 解析成功但无内容（空文档 / 无文本层 PDF）
    content = <PlaceholderPanel file={file} kindLabel={kindLabel} reason="未从文档中提取到可展示内容" />
  } else if (view === "preview" && kind === "html") {
    content = (
      <HtmlPreviewFrame
        sourceKey={`file-${file.key}`}
        html={file.code}
        title="HTML 文件预览"
      />
    )
  } else if (view === "preview" && kind === "markdown") {
    content = (
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <MdLite text={file.code} final />
      </div>
    )
  } else if (view === "preview" && kind === "svg") {
    content = (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-surface-sunken p-4">
        <img src={svgUrl} alt={file.name} className="max-h-full max-w-full" />
      </div>
    )
  } else if (kind === "table") {
    content = <TablePanel code={file.code} />
  } else if (kind === "richtext") {
    content = <RichTextPanel code={file.code} />
  } else if (kind === "slides") {
    content = <SlidesPanel code={file.code} />
  } else if (kind === "pdf" || kind === "image") {
    content = <PlaceholderPanel file={file} kindLabel={kindLabel} reason="未获取到解析结果" />
  } else if (kind === "placeholder") {
    content = <PlaceholderPanel file={file} kindLabel={kindLabel} />
  } else {
    content = <LineCodeView code={file.code} />
  }

  const revealable = Boolean(file.path && roots && roots.length > 0 && !file.pending)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
        {leading}
        <FileCode2 className="size-3.5 shrink-0 text-[#b07df6]" />
        <span
          className="min-w-0 flex-1 truncate text-body-sm font-semibold text-text-1"
          title={file.name}
        >
          {file.name}
        </span>
        {/* 头部操作统一纯图标（含义走悬浮提示），窄宽下由文件名 truncate 让位 */}
        {toggleable ? <PreviewToggle view={view} onChange={setView} previewLabel={previewLabel} /> : null}
        <span className="h-4 w-px shrink-0 bg-border" aria-hidden="true" />
        {imageDoc ? (
          <a
            href={imageDoc.dataUrl}
            download={file.name}
            aria-label="保存图片"
            title="保存图片"
            className="grid size-6 shrink-0 place-items-center rounded-md text-text-3 transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-surface-hover hover:text-text-1 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Download className="size-3.5" />
          </a>
        ) : (
          <>
            <CopyAction code={textBody} iconOnly />
            <DownloadAction code={textBody} title={file.name} iconOnly />
          </>
        )}
        {/* 真实工作区文件：单级 reveal 按钮（替代 ZCode 的多级「打开」菜单） */}
        {revealable && roots && file.path ? (
          <RevealAction roots={roots} path={file.path} />
        ) : null}
      </div>
      {content}
      {/* 行数 / 摘要信息放在 footer，避免与切换按钮争挤 */}
      <div className="flex h-7 shrink-0 items-center gap-2 border-t border-border px-3 text-caption text-text-3">
        <span>{file.language || "text"}</span>
        <span className="tabular-nums">
          {file.pending ? "解析中…" : doc ? docSummary(doc) : `${lines.length} 行`}
        </span>
        <span className="min-w-0 flex-1" />
        <span>{kindLabel}</span>
      </div>
    </div>
  )
}

/** 会话右侧抽屉：顶栏（开始 / 工具页签 + 新建 + 全屏 + 收起）+ 内容区 */
/* ============ 顶栏响应式分档（阈值特化，机制见 panel-header.tsx） ============ */

/** 顶栏档位断点宽度（px）：常规 / 图标化 / 收组 */
const BAR_COMPACT_WIDTH = 360
const BAR_GROUPED_WIDTH = 280

export function SessionDrawer({
  sessionId,
  project,
  tabs,
  activeTabId,
  browserNav,
  full = false,
  className,
  workspaceRoots,
  workspaceEntries,
  subagents,
  onOpenWorkspaceFile,
  onNavigateFiles,
  onOpenTool,
  onCloseTab,
  onSelectTab,
  onToggleFull,
  onClose,
}: {
  /** 会话 id；项目级文件抽屉可不传（终端仅在项目根内执行） */
  sessionId?: string
  project: Project | null
  tabs: DrawerTab[]
  activeTabId: string | null
  /** B-26：最近一次模型导航请求（初始化浏览器页签并回传几何） */
  browserNav?: BrowserNavRequest | null
  /** 抽屉全屏态（占掉会话页） */
  full?: boolean
  /** 外层容器控制宽度（常规 w-full / 全屏 h-full w-full） */
  className?: string
  /** 项目关联根目录（桌面端）：文件页签走文件树（多根先选根）；省略时回退 mock 平铺 */
  workspaceRoots?: string[]
  /** 真实工作区条目（桌面端扫描结果；省略时 FilesPanel 回退 mock） */
  workspaceEntries?: WorkspaceEntry[]
  /** B-07：本会话的子代理运行消息（独立子代理会话页签的数据源） */
  subagents?: ChatMessage[]
  /** 文件点击预览回调（消息文件卡片等独立页签通道） */
  onOpenWorkspaceFile?: (path: string) => void
  /** 文件页签树点击：原地更新该页签的预览（对标 ZCode navigateFileManagerSidePane） */
  onNavigateFiles?: (tabId: string, relPath: string, roots: string[]) => void
  onOpenTool: (tool: DrawerTool) => void
  onCloseTab: (id: string) => void
  onSelectTab: (id: string) => void
  /** 全屏 / 退出全屏切换 */
  onToggleFull?: () => void
  onClose: () => void
}) {
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null
  const hasTerminalTab = tabs.some((tab) => tab.tool === "terminal")
  const workspacePath =
    project?.folders.find((folder) => folder.primary)?.path ??
    project?.folders[0]?.path ??
    null
  const asideRef = React.useRef<HTMLElement>(null)
  const barMode = useResponsiveMode(asideRef, BAR_COMPACT_WIDTH, BAR_GROUPED_WIDTH)

  return (
    <aside
      ref={asideRef}
      aria-label="会话侧边栏"
      className={cn(
        "flex min-w-0 flex-none flex-col border-l border-border bg-surface-1",
        className
      )}
    >
      {/* 顶栏：页签条 + 操作区。按抽屉宽度三档响应（full / compact / grouped）：
          文字页签 → 仅图标页签 → 页签与操作各收进分组按钮（悬浮窗承载），
          窄宽度下按钮不再互相挤压；[+] 工具入口移到固定操作区，不随页签滚动 */}
      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2.5">
        {barMode === "grouped" ? (
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label="页签列表"
                title={activeTab ? tabLabel(activeTab) : "页签列表"}
                className="flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border-strong bg-surface-selected px-2 text-body-sm font-medium text-text-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {activeTab ? (
                  <ToolIcon tool={activeTab.tool} className="size-3.5" />
                ) : (
                  <Compass className="size-3.5" />
                )}
                <ChevronDown className="size-3 text-text-3" />
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-56">
              {tabs.length === 0 ? (
                <p className="px-2 py-3 text-center text-label text-text-3">
                  还没有打开的页签
                </p>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {tabs.map((tab) => {
                    const active = tab.id === activeTabId
                    return (
                      <div
                        key={tab.id}
                        className={cn(
                          "flex items-center gap-1 rounded-md pr-1 transition-colors duration-(--duration-instant) ease-glass",
                          active ? "bg-surface-selected" : "hover:bg-surface-hover"
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => onSelectTab(tab.id)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-body-sm text-text-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <ToolIcon tool={tab.tool} className="size-3.5 shrink-0" />
                          <span className="min-w-0 flex-1 truncate">
                            {tabLabel(tab)}
                          </span>
                          {active ? (
                            <Check className="size-3.5 shrink-0 text-status-success" />
                          ) : null}
                        </button>
                        <button
                          type="button"
                          aria-label={`关闭 ${TOOL_META[tab.tool].label} 页签`}
                          onClick={() => onCloseTab(tab.id)}
                          className="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-text-3 outline-none transition-colors duration-(--duration-instant) ease-glass hover:text-text-1 focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <X className="size-3" />
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </PopoverContent>
          </Popover>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {tabs.length === 0 ? (
              <span className="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border-strong bg-surface-selected px-2.5 text-body-sm font-semibold text-text-1">
                <Compass className="size-3.5" />
                {barMode === "full" ? "开始" : null}
              </span>
            ) : (
              tabs.map((tab) => {
                const active = tab.id === activeTabId
                if (barMode === "compact") {
                  // 图标页签：名称进 title 悬浮提示；仅激活页签带关闭钮省宽度
                  return (
                    <span
                      key={tab.id}
                      title={tabLabel(tab)}
                      className={cn(
                        "flex h-7 shrink-0 items-center gap-0.5 rounded-md border pl-1.5 pr-1 transition-colors duration-(--duration-instant) ease-glass",
                        active
                          ? "border-border-strong bg-surface-selected text-text-1"
                          : "border-transparent text-text-2 hover:bg-surface-hover"
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectTab(tab.id)}
                        aria-label={tabLabel(tab)}
                        aria-pressed={active}
                        className="grid size-[1.125rem] cursor-pointer place-items-center rounded outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <ToolIcon tool={tab.tool} className="size-3.5" />
                      </button>
                      {active ? (
                        <button
                          type="button"
                          aria-label={`关闭 ${TOOL_META[tab.tool].label} 页签`}
                          onClick={() => onCloseTab(tab.id)}
                          className="grid size-4 cursor-pointer place-items-center rounded text-text-3 transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-surface-hover hover:text-text-1 focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <X className="size-3" />
                        </button>
                      ) : null}
                    </span>
                  )
                }
                return (
                  <span
                    key={tab.id}
                    className={cn(
                      "flex h-7 shrink-0 items-center gap-1 rounded-md border pl-2.5 pr-1 text-body-sm font-medium transition-colors duration-(--duration-instant) ease-glass",
                      active
                        ? "border-border-strong bg-surface-selected text-text-1"
                        : "border-transparent text-text-2 hover:bg-surface-hover"
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectTab(tab.id)}
                      aria-pressed={active}
                      title={tabLabel(tab)}
                      className="flex cursor-pointer items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <ToolIcon tool={tab.tool} className="size-3.5" />
                      <span className="max-w-[7rem] truncate">{tabLabel(tab)}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`关闭 ${TOOL_META[tab.tool].label} 页签`}
                      onClick={() => onCloseTab(tab.id)}
                      className="grid size-4 cursor-pointer place-items-center rounded text-text-3 transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-surface-hover hover:text-text-1 focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                )
              })
            )}
          </div>
        )}
        {/* 固定操作区：[+] 始终可见；grouped 档全屏 / 收起收进 ⋯ 分组悬浮窗 */}
        <div
          className={cn(
            "flex shrink-0 items-center gap-1 py-1",
            barMode === "grouped" && "ml-auto"
          )}
        >
          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="打开工具页签"
                className="text-text-3"
              >
                <Plus className="size-4" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-44">
              <div className="flex flex-col gap-0.5">
                {TOOL_ORDER.map((tool) => (
                  <button
                    key={tool}
                    type="button"
                    onClick={() => onOpenTool(tool)}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-body-sm text-text-1 transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ToolIcon tool={tool} className="size-3.5" />
                    {TOOL_META[tool].label}
                  </button>
                ))}
              </div>
            </PopoverContent>
          </Popover>
          {barMode === "grouped" ? (
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="更多操作"
                  className="text-text-3"
                >
                  <Ellipsis className="size-4" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-44">
                <div className="flex flex-col gap-0.5">
                  {onToggleFull ? (
                    <button
                      type="button"
                      onClick={onToggleFull}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-body-sm text-text-1 outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {full ? (
                        <Minimize2 className="size-3.5" />
                      ) : (
                        <Maximize2 className="size-3.5" />
                      )}
                      {full ? "退出侧边栏全屏" : "侧边栏全屏"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={onClose}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-body-sm text-text-1 outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <PanelRightClose className="size-3.5" />
                    收起侧边栏
                  </button>
                </div>
              </PopoverContent>
            </Popover>
          ) : (
            <>
              {onToggleFull ? (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={full ? "退出侧边栏全屏" : "侧边栏全屏"}
                  aria-pressed={full}
                  onClick={onToggleFull}
                  className={cn(
                    "text-text-2",
                    full && "bg-surface-selected text-text-1"
                  )}
                >
                  {full ? (
                    <Minimize2 className="size-4" />
                  ) : (
                    <Maximize2 className="size-4" />
                  )}
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="收起侧边栏"
                onClick={onClose}
                className="text-text-2"
              >
                <PanelRightClose className="size-4" />
              </Button>
            </>
          )}
        </div>
      </div>

      {/* 内容区：开始页 / 工具面板。终端常驻挂载（切到其它页签只隐藏），
          避免切走即丢输出历史；关闭抽屉 / 关闭终端页签时才卸载并终止运行。 */}
      {activeTab === null ? (
        <DrawerHome onOpenTool={onOpenTool} />
      ) : (
        <>
          {hasTerminalTab ? (
            <div
              className={cn(
                "min-h-0 flex-1 flex-col",
                activeTab.tool === "terminal" ? "flex" : "hidden"
              )}
            >
              <TerminalPanel
                key={sessionId ?? "workspace"}
                sessionId={sessionId}
                workspaceRoots={workspaceRoots ?? []}
                path={workspacePath}
                active={activeTab.tool === "terminal"}
              />
            </div>
          ) : null}
          {activeTab.tool === "files" ? (
            <FilesPanel
              path={workspacePath}
              roots={activeTab.roots ?? workspaceRoots}
              entries={workspaceEntries}
              file={activeTab.file}
              onOpenFile={onOpenWorkspaceFile}
              onNavigate={
                onNavigateFiles
                  ? (relPath, roots) => onNavigateFiles(activeTab.id, relPath, roots)
                  : undefined
              }
            />
          ) : activeTab.tool === "html" && activeTab.html ? (
            <HtmlPanel html={activeTab.html} />
          ) : activeTab.tool === "mermaid" && activeTab.mermaid ? (
            <MermaidPanel mermaid={activeTab.mermaid} />
          ) : activeTab.tool === "file" && activeTab.file ? (
            <FilePanel
              key={`${activeTab.file.key}:${activeTab.file.pending ? "p" : "d"}`}
              file={activeTab.file}
              roots={workspaceRoots}
            />
          ) : activeTab.tool === "browser" ? (
            <BrowserPanel
              key={browserNav?.seq ?? 0}
              initialUrl={browserNav?.url}
              requestId={browserNav?.requestId}
            />
          ) : activeTab.tool === "subagent" && activeTab.subagentAgentId ? (
            <SubagentSessionPanel
              sessionId={sessionId ?? ""}
              messages={subagents ?? []}
              agentId={activeTab.subagentAgentId}
            />
          ) : null}
        </>
      )}
    </aside>
  )
}
