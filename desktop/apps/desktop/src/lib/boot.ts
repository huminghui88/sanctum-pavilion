import {
  bootState,
  splashFail,
  splashHandoff,
  splashReady,
  type BootMetrics,
} from "./tauri"

/**
 * 启动门闩与启动层交接。
 *
 * 数据层（SQLite / FTS / AppState 装配）在 Rust 的工作线程里初始化，窗口与
 * 启动层先出来。前端在 `boot_state.ready` 之前**不得**调用任何依赖 AppState
 * 的命令（`db_load_all` / `kb_state` 等），否则会拿到「state not managed」错误。
 * 例外：`crash_status` 不取 AppState，可以提前读。
 */

type SplashController = {
  done: () => void
  fail: (reason?: string) => void
  /** 启动 HTML 时间轴（boot.js 暴露，幂等；第一帧通常已自行调用） */
  begin: () => void
}

/** 启动层首帧计时（public/boot.js 写入；用于诊断「启动层多久才可见」） */
type SplashTiming = {
  domReadyMs?: number
  firstFrameMs?: number
  /** 原生启动窗收到交棒请求的时间（相对页面导航） */
  nativeHandoffMs?: number
}

declare global {
  interface Window {
    /** 由 public/boot.js 在 DOMContentLoaded 后挂上（缺失 = 启动层已被移除） */
    __appSplash?: SplashController
    __appSplashTiming?: SplashTiming
    /** Rust 侧原生启动窗创建成功时由 initialization_script 注入 */
    __FGC_NATIVE_SPLASH__?: boolean
    /** main.tsx 先于 DOMContentLoaded 执行时，请求 boot.js 初始化后补一次 begin() */
    __appSplashBeginRequested?: boolean
  }
}

/** 轮询间隔：启动层是动画的，100ms 级别的延迟无感，也不至于打满 IPC */
const POLL_INTERVAL_MS = 120
const READY_TIMEOUT_MS = 120_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms)
  })
}

/**
 * 等后端数据层就绪。返回各阶段耗时（写入诊断日志）。
 * 后端明确给出错误时立刻上抛；命令尚未注册 / IPC 瞬断则继续轮询。
 */
export async function waitBackendReady(
  timeoutMs = READY_TIMEOUT_MS
): Promise<BootMetrics> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null

  while (Date.now() < deadline) {
    const snapshot = await bootState().catch((error: unknown) => {
      // 启动早期命令可能还没注册 / 主线程正忙：记为瞬态错误继续等
      lastError = error
      return null
    })
    if (snapshot) {
      if (snapshot.error) {
        throw new Error(snapshot.error)
      }
      if (snapshot.ready) {
        return snapshot.metrics
      }
      lastError = null
    }
    await sleep(POLL_INTERVAL_MS)
  }

  throw new Error(
    lastError instanceof Error
      ? `后端初始化超时：${lastError.message}`
      : "后端初始化超时，请重启应用"
  )
}

/**
 * 主 bundle 兜底接管启动层。
 *
 * 交棒主路径已前移到 `public/boot.js` 的首帧回调：它不依赖任何模块，
 * 原生窗不必等 React / App 模块图就绪。这里仍调一次，覆盖 boot.js 未初始化
 * （脚本缓存 / DOM 顺序异常）与 splash_handoff 漏发的情况；三步均幂等。
 */
export function handoffSplashToHtml(): void {
  window.__appSplashBeginRequested = true
  // 先启动 HTML 时间轴，不等 IPC 往返：IPC 悬挂时原生窗会在 splash_ready
  // 兜底收束，HTML 层仍能按自己的时间轴播放
  window.__appSplash?.begin()
  // 兜底交棒推迟到下一帧：boot.js 的主路径在双 rAF 后发，这里不能让
  // main.tsx 在启动层首帧之前就把原生窗撤掉
  const sendHandoff = () => {
    try {
      void splashHandoff().catch(() => undefined)
    } catch {
      // 纯浏览器 dev（没有 Tauri IPC）时 invoke 可能同步抛错：忽略即可
    }
  }
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(sendHandoff)
  } else {
    window.setTimeout(sendHandoff, 0)
  }
}

/**
 * 启动层淡出（由 AppShell 在首帧提交后调用，避免交接瞬间露底）。
 * 已交棒时由 HTML 层走收束段 + 停留 + 淡出；原生窗只在交棒失败时
 * 走自己的 Rust 时间轴（splash_ready）。
 */
export function markSplashDone(): void {
  void splashReady().catch(() => undefined)
  if (window.__appSplash) {
    window.__appSplash.done()
    return
  }
  // boot.js 没跑起来（脚本 404 / 被 CSP 拦）时直接摘掉节点：
  // 启动层是纯 HTML，没有任何东西会替它收尾，留着会永久盖住界面
  document.getElementById("app-splash")?.remove()
}

/** 启动层显示失败原因与「退出应用」按钮 */
export function markSplashFailed(reason?: string): void {
  void splashFail().catch(() => undefined)
  if (window.__appSplash) {
    window.__appSplash.fail(reason)
    return
  }
  document.getElementById("app-splash")?.remove()
}

/** 启动层首帧计时（诊断日志用；启动层已被移除时为 undefined） */
export function splashTiming(): SplashTiming | undefined {
  return window.__appSplashTiming
}
