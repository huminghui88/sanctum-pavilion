import * as React from "react"

import { getCurrentWindow } from "@tauri-apps/api/window"
import {
  ArrowLeft,
  Minus,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  Square,
  X,
} from "lucide-react"

import { BrandLogo } from "@/components/brand"
import { useWorkbench } from "@/lib/store"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

/** 顶栏功能钮通用类：与窗口控制钮同族（h-9 轻底 hover，仅宽度收为 36px） */
const TOP_BUTTON =
  "grid h-9 w-9 cursor-pointer place-items-center text-text-2 outline-none transition-colors hover:bg-surface-hover hover:text-text-1 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"

/**
 * 自绘标题栏（decorations: false 的窗口壳）：侧栏折叠钮（logo 即按钮）+
 * 返回主页 / 新建任务 / 设置入口 + 拖拽区 + 窗口控制钮。
 * 品牌收敛为 logo 一处（侧栏不再有品牌行）；双击标题栏切换最大化。
 */
export function TitleBar() {
  const [maximized, setMaximized] = React.useState(false)
  const {
    sidebarCollapsed,
    toggleSidebar,
    selectedSessionId,
    selectSession,
    openSettings,
    closeSettings,
    requestNewTask,
  } = useWorkbench()

  React.useEffect(() => {
    let unlisten: (() => void) | undefined
    const window = getCurrentWindow()
    void window.isMaximized().then(setMaximized)
    void window
      .onResized(() => {
        void window.isMaximized().then(setMaximized)
      })
      .then((fn) => {
        unlisten = fn
      })
    return () => {
      unlisten?.()
    }
  }, [])

  const toggleMaximize = () => {
    void getCurrentWindow().toggleMaximize()
  }

  const sidebarLabel = sidebarCollapsed ? "展开侧边栏" : "折叠侧边栏"
  const ToggleIcon = sidebarCollapsed ? PanelLeftOpen : PanelLeftClose

  return (
    <header
      data-tauri-drag-region
      className="relative z-70 flex h-9 shrink-0 select-none items-center gap-1 border-b border-border bg-surface-1 pl-2"
      onDoubleClick={(event) => {
        // 控制钮上的双击不触发最大化切换
        if (!(event.target as HTMLElement).closest("button")) {
          toggleMaximize()
        }
      }}
    >
      {/* 侧栏折叠/展开：方印品牌位即按钮，悬浮浮现 PanelLeft 图标（品牌与开关合一） */}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={toggleSidebar}
            aria-label={sidebarLabel}
            className="relative grid h-9 w-9 cursor-pointer place-items-center rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <BrandLogo className="size-[1.125rem]" />
            <span
              aria-hidden="true"
              className="absolute inset-0 grid place-items-center rounded-lg bg-surface-hover text-text-1 opacity-0 transition-opacity duration-(--duration-instant) ease-glass hover:opacity-100 focus-visible:opacity-100"
            >
              <ToggleIcon className="size-4" />
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{sidebarLabel} Ctrl+B</TooltipContent>
      </Tooltip>
      <span
        aria-hidden="true"
        className="mx-1 h-4 w-px shrink-0 bg-border-strong"
      />
      {selectedSessionId !== null ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label="返回主页"
              onClick={() => {
                closeSettings()
                selectSession(null)
              }}
              className={TOP_BUTTON}
            >
              <ArrowLeft className="size-4" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">返回主页</TooltipContent>
        </Tooltip>
      ) : null}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label="新建任务"
            onClick={() => {
              // 设置页打开时先关闭覆盖层，「+」始终回到可用的草稿态
              closeSettings()
              requestNewTask()
            }}
            className={TOP_BUTTON}
          >
            <Plus className="size-4" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">新建任务 Ctrl+N</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label="设置"
            onClick={() => openSettings("general")}
            className={TOP_BUTTON}
          >
            <Settings className="size-4" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">设置</TooltipContent>
      </Tooltip>
      <div data-tauri-drag-region className="min-w-0 flex-1" />
      <div className="flex items-center">
        <button
          type="button"
          aria-label="最小化"
          onClick={() => void getCurrentWindow().minimize()}
          className="grid h-9 w-11 cursor-pointer place-items-center text-text-2 outline-none transition-colors hover:bg-surface-hover hover:text-text-1 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <Minus className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label={maximized ? "向下还原" : "最大化"}
          onClick={toggleMaximize}
          className="grid h-9 w-11 cursor-pointer place-items-center text-text-2 outline-none transition-colors hover:bg-surface-hover hover:text-text-1 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {maximized ? (
            // 还原：两块叠置的圆角矩形
            <svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true">
              <rect
                x="0.5"
                y="2.5"
                width="8"
                height="8"
                rx="1"
                fill="none"
                stroke="currentColor"
              />
              <path d="M2.5 2.5 V1.5 a1 1 0 0 1 1-1 h6 a1 1 0 0 1 1 1 v6 a1 1 0 0 1 -1 1 H9.5" fill="none" stroke="currentColor" />
            </svg>
        ) : (
          <Square className="size-2.5" strokeWidth={2.5} />
        )}
        </button>
        <button
          type="button"
          aria-label="关闭"
          onClick={() => void getCurrentWindow().close()}
          className="grid h-9 w-11 cursor-pointer place-items-center text-text-2 outline-none transition-colors hover:bg-[color-mix(in_srgb,var(--status-danger)_18%,transparent)] hover:text-status-danger focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <X className="size-4" />
        </button>
      </div>
    </header>
  )
}
