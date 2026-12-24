import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import "@workspace/ui/globals.css"
import "@xterm/xterm/css/xterm.css"
import { App } from "./App.tsx"
import { ErrorBoundary } from "@/components/error-boundary.tsx"
import { ThemeProvider } from "@/components/theme-provider.tsx"
import { installCspReporter } from "@/lib/csp-report.ts"
import { installNativeOverlayObserver } from "@/lib/native-overlay.ts"
import { installRuntimeErrorLogging } from "@/lib/runtime-errors.ts"

// A-14：CSP 违规写诊断日志（发布包无 devtools，误拒资源时靠它定位）
installCspReporter()
// B-23：运行期 window.error / unhandledrejection 面包屑（BootGate 之外也生效）
installRuntimeErrorLogging()
// B-26：原生子 WebView 的遮挡守卫（Radix 门户出现时隐藏浏览器面板）
installNativeOverlayObserver()

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary scope="app" variant="page">
      <ThemeProvider>
        <App />
      </ThemeProvider>
    </ErrorBoundary>
  </StrictMode>
)
