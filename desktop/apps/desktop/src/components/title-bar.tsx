import * as React from "react"

import { getCurrentWindow } from "@tauri-apps/api/window"
import { Minus, Square, X } from "lucide-react"

import { BrandLogo } from "@/components/brand"

/**
 * 自绘标题栏（decorations: false 的窗口壳）：品牌位 + 拖拽区 + 窗口控制钮。
 * 双击标题栏切换最大化；控制钮均为 24px 最小触达的图标钮。
 */
export function TitleBar() {
  const [maximized, setMaximized] = React.useState(false)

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

  return (
    <header
      data-tauri-drag-region
      className="relative z-70 flex h-9 shrink-0 select-none items-center gap-2 border-b border-border bg-surface-1 pl-3"
      onDoubleClick={(event) => {
        // 控制钮上的双击不触发最大化切换
        if (!(event.target as HTMLElement).closest("button")) {
          toggleMaximize()
        }
      }}
    >
      <div className="flex items-center gap-2 pr-2">
        <BrandLogo className="size-[1.125rem]" />
        <span className="text-label font-semibold text-text-1">方寸阁</span>
      </div>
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
