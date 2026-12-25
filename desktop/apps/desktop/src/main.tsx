import {
  StrictMode,
  Suspense,
  lazy,
  useEffect,
  useState,
} from "react"
import { createRoot } from "react-dom/client"

import "@workspace/ui/globals.css"
import "@xterm/xterm/css/xterm.css"
import { ErrorBoundary } from "@/components/error-boundary.tsx"
import { ThemeProvider } from "@/components/theme-provider.tsx"
import { handoffSplashToHtml, markSplashFailed } from "@/lib/boot.ts"
import { installCspReporter } from "@/lib/csp-report.ts"
import { installNativeOverlayObserver } from "@/lib/native-overlay.ts"
import { installRuntimeErrorLogging } from "@/lib/runtime-errors.ts"

// 启动层兜底交棒：boot.js 已在 HTML 首帧时让原生窗淡出并接管时间轴；
// 这里再调一次（幂等），覆盖 boot.js 未初始化 / 交棒命令漏发的极端情况。
// npm run dev 等纯浏览器环境下 __FGC_NATIVE_SPLASH__ 不存在，boot.js 会自行
// 开始 HTML 时间轴，这里只补一次 begin()。
handoffSplashToHtml()
// A-14：CSP 违规写诊断日志（发布包无 devtools，误拒资源时靠它定位）
installCspReporter()
// B-23：运行期 window.error / unhandledrejection 面包屑（BootGate 之外也生效）
installRuntimeErrorLogging()
// B-26：原生子 WebView 的遮挡守卫（Radix 门户出现时隐藏浏览器面板）
installNativeOverlayObserver()

/**
 * B-27：工作台整体动态加载。入口先只挂 ThemeProvider + 启动层（HTML 内联），
 * 双 rAF 确保启动层已经绘制，再去请求 1.7MB 的工作台模块图——dev 下 Vite
 * 逐个转译、release 下大包解析都不会再挡住启动动画的首帧。
 */
const App = lazy(() =>
  import("./App.tsx").then(
    (module) => ({ default: module.App }),
    (error: unknown) => {
      // 动态 chunk 加载失败不会经过 BootGate：先让原生启动窗淡出、摘掉 HTML
      // 启动层，把 ErrorBoundary 的错误页露出来，再交给边界渲染。
      markSplashFailed(
        error instanceof Error ? error.message : "工作台模块加载失败"
      )
      document.getElementById("app-splash")?.remove()
      throw error
    }
  )
)

function DeferredApp() {
  const [ready, setReady] = useState(false)

  useEffect(() => {
    let cancelled = false
    let second = 0
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => {
        if (!cancelled) {
          setReady(true)
        }
      })
    })
    return () => {
      cancelled = true
      window.cancelAnimationFrame(first)
      window.cancelAnimationFrame(second)
    }
  }, [])

  if (!ready) {
    return null
  }
  return (
    <Suspense fallback={null}>
      <App />
    </Suspense>
  )
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary scope="app" variant="page">
      <ThemeProvider>
        <DeferredApp />
      </ThemeProvider>
    </ErrorBoundary>
  </StrictMode>
)
