import { crashStatus, type CrashPreviousRun, type CrashStatusPayload } from "./tauri"

/**
 * 崩溃状态模块（B-23）：BootGate 与工作台横幅共享同一份报告。
 *
 * - 启动时 `loadCrashStatus()` 只请求一次（并发调用复用同一 Promise）；
 * - 上次异常退出 → 置一次性待提示状态并通知订阅者；
 * - 横幅关闭后 `dismissCrashNotice()`，同一次运行内不再出现。
 */

let loading: Promise<CrashStatusPayload | null> | null = null
let status: CrashStatusPayload | null = null
let pending: CrashPreviousRun | null = null
let version = 0
const listeners = new Set<() => void>()

function notify() {
  version += 1
  for (const listener of listeners) {
    listener()
  }
}

/** 拉取上次运行报告（失败静默，不影响启动）。 */
export function loadCrashStatus(): Promise<CrashStatusPayload | null> {
  if (loading) {
    return loading
  }
  loading = crashStatus()
    .then((result) => {
      status = result
      if (result.previous?.unclean) {
        pending = result.previous
        notify()
      }
      return result
    })
    .catch(() => null)
  return loading
}

export function subscribeCrashNotice(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** `useSyncExternalStore` 的快照：变化版本号（报告对象本身不做浅比较）。 */
export function crashNoticeVersion(): number {
  return version
}

export function currentCrashNotice(): CrashPreviousRun | null {
  return pending
}

export function dismissCrashNotice(): void {
  if (!pending) {
    return
  }
  pending = null
  notify()
}

export function cachedCrashStatus(): CrashStatusPayload | null {
  return status
}
