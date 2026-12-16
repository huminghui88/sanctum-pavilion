import * as React from "react"

/*
 * 容器宽度响应式分档（抽屉顶栏用）：页签条 / 操作区按容器实际宽度切换
 * 文字按钮 → 图标按钮 → ⋯ 分组悬浮窗。
 * 观察对象是容器自身（抽屉宽度由宿主拖拽直写 DOM，绕过 React，
 * 媒体查询不可用），故用 ResizeObserver。
 * 面板头部行（FilePanel / HtmlPanel / MermaidPanel）不做分档：
 * 操作按钮一律纯图标 + 悬浮文字提示，窄宽天然安全。
 */

export type BarMode = "full" | "compact" | "grouped"

export function useResponsiveMode(
  ref: React.RefObject<HTMLElement | null>,
  compactAt: number,
  groupedAt: number
): BarMode {
  const [mode, setMode] = React.useState<BarMode>("full")
  React.useEffect(() => {
    const el = ref.current
    if (!el) {
      return undefined
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      setMode(
        width === 0
          ? "full"
          : width < groupedAt
            ? "grouped"
            : width < compactAt
              ? "compact"
              : "full"
      )
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref, compactAt, groupedAt])
  return mode
}
