import * as React from "react"

import { getCurrentWindow } from "@tauri-apps/api/window"
import {
  Minus,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Square,
  X,
} from "lucide-react"

import { BrandLogo } from "@/components/brand"
import { useWorkbench } from "@/lib/store"
import { Button } from "@workspace/ui/components/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

/**
 * 自绘标题栏（decorations: false 的窗口壳）：侧栏折叠钮（logo 即按钮）+
 * 新建任务 + 拖拽区 + 窗口控制钮。
 * 品牌收敛为 logo 一处（侧栏不再有品牌行）；双击标题栏切换最大化。
 */
export function TitleBar() {
  const [maximized, setMaximized] = React.useState(false)
  const {
    sidebarCollapsed,
    toggleSidebar,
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
      className="relative z-70 flex h-9 shrink-0 select-none items-center gap-1 border-b border-border bg-sidebar pl-2"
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
          <Button
            variant="bare"
            onClick={toggleSidebar}
            aria-label={sidebarLabel}
            className="group/logo relative grid h-9 w-9 place-items-center rounded-lg focus-visible:ring-2 focus-visible:ring-ring"
          >
            {/* 悬停时方印淡出、折叠图标淡入：两者不叠在一起 */}
            <BrandLogo className="size-[1.125rem] transition-opacity duration-(--duration-instant) ease-glass group-hover/logo:opacity-0 group-focus-visible/logo:opacity-0" />
            <span
              aria-hidden="true"
              className="absolute inset-0 grid place-items-center rounded-lg bg-accent text-foreground opacity-0 transition-opacity duration-(--duration-instant) ease-glass group-hover/logo:opacity-100 group-focus-visible/logo:opacity-100"
            >
              <ToggleIcon className="size-4" />
            </span>
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{sidebarLabel} Ctrl+B</TooltipContent>
      </Tooltip>
      <span
        aria-hidden="true"
        className="mx-1 h-4 w-px shrink-0 bg-input"
      />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label="新建任务"
            onClick={() => {
              // 设置页打开时先关闭覆盖层，「+」始终回到可用的草稿态
              closeSettings()
              requestNewTask()
            }}
            className="rounded-none"
          >
            <Plus className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">新建任务 Ctrl+N</TooltipContent>
      </Tooltip>
      <div data-tauri-drag-region className="min-w-0 flex-1" />
      <div className="flex items-center">
        <Button
          variant="window-control"
          aria-label="最小化"
          onClick={() => void getCurrentWindow().minimize()}
        >
          <Minus className="size-3.5" />
        </Button>
        <Button
          variant="window-control"
          aria-label={maximized ? "向下还原" : "最大化"}
          onClick={toggleMaximize}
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
        </Button>
        <Button
          variant="window-control-close"
          aria-label="关闭"
          onClick={() => void getCurrentWindow().close()}
        >
          <X className="size-4" />
        </Button>
      </div>
    </header>
  )
}
