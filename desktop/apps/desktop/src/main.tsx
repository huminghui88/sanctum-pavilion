import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import "@workspace/ui/globals.css"
import "@xterm/xterm/css/xterm.css"
import { App } from "./App.tsx"
import { ErrorBoundary } from "@/components/error-boundary.tsx"
import { ThemeProvider } from "@/components/theme-provider.tsx"
import { installCspReporter } from "@/lib/csp-report.ts"

// A-14：CSP 违规写诊断日志（发布包无 devtools，误拒资源时靠它定位）
installCspReporter()

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary scope="app" variant="page">
      <ThemeProvider>
        <App />
      </ThemeProvider>
    </ErrorBoundary>
  </StrictMode>
)
