import type { BrowserPanelBounds } from "./tauri"

/**
 * 浏览器面板几何与可见性（B-26）纯函数。
 *
 * 原生子 WebView 的位置 = 占位容器 `getBoundingClientRect()`（CSS px 即
 * Tauri 逻辑像素，应用缩放通过 rem 基准完成，不影响 CSS px）。可见性必须
 * 同时满足：已创建页面、容器足够大、设置页未打开、没有弹层遮挡、文档可见。
 */

export type PanelRect = {
  x: number
  y: number
  width: number
  height: number
}

const MIN_SIDE = 64

export function panelRect(input: {
  x: number
  y: number
  width: number
  height: number
}): PanelRect {
  const clamp = (value: number) =>
    Number.isFinite(value) ? Math.max(0, Math.round(value * 100) / 100) : 0
  return {
    x: clamp(input.x),
    y: clamp(input.y),
    width: clamp(input.width),
    height: clamp(input.height),
  }
}

export function panelVisible(input: {
  attached: boolean
  rect: PanelRect
  settingsOpen: boolean
  overlayOccluded: boolean
  documentHidden?: boolean
}): boolean {
  if (!input.attached || input.settingsOpen || input.overlayOccluded) {
    return false
  }
  if (input.documentHidden) {
    return false
  }
  return input.rect.width >= MIN_SIDE && input.rect.height >= MIN_SIDE
}

export function panelBounds(
  rect: PanelRect,
  visible: boolean
): BrowserPanelBounds {
  return { ...rect, visible }
}
