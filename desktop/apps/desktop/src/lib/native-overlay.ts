/**
 * 原生子 WebView 的可见性守卫（B-26）。
 *
 * 子 WebView 是原生层，永远盖在 HTML 之上：任何 Radix 弹窗 / 弹层（统一挂在
 * `data-slot` 门户里）打开时必须把它隐藏，否则弹层会被原生层遮住。设置页
 * 同样不是卸载而是 CSS 隐藏，因此调用方还要把 `settingsOpen` 作为遮挡输入。
 */
const OVERLAY_SELECTOR =
  '[data-slot="dialog-content"],[data-slot="popover-content"]'

let installed = false
let occluded = false
let pending = 0
const listeners = new Set<() => void>()

function recompute() {
  pending = 0
  const next =
    typeof document !== "undefined" &&
    document.querySelector(OVERLAY_SELECTOR) !== null
  if (next === occluded) {
    return
  }
  occluded = next
  for (const listener of listeners) {
    listener()
  }
}

function schedule() {
  if (pending) {
    return
  }
  pending = requestAnimationFrame(recompute)
}

/** 安装门户观察器（幂等；在应用启动时调用一次）。 */
export function installNativeOverlayObserver(): void {
  if (installed || typeof document === "undefined") {
    return
  }
  installed = true
  new MutationObserver(schedule).observe(document.body, {
    childList: true,
    subtree: true,
  })
  recompute()
}

export function subscribeOverlayOcclusion(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 快照：0 / 1（`useSyncExternalStore` 需要原始值）。 */
export function overlayOcclusionSnapshot(): number {
  return occluded ? 1 : 0
}
