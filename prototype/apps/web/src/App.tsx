import { ThemeProvider } from "@/components/theme-provider"
import { ToastProvider } from "@/components/toast"
import { TooltipProvider } from "@workspace/ui/components/tooltip"
import { WorkbenchProvider } from "@/lib/store"
import { ProcessFlowProvider } from "@/lib/process-flow/store"
import { Workbench } from "@/components/workbench/workbench"

/**
 * 背景场景：全屏颗粒（纸纹）。
 * 方格点阵只放主页空白区（见 workbench.tsx），不出现在阅读区。
 */
function Scene() {
  return (
    <div
      aria-hidden
      className="scene-grain pointer-events-none fixed inset-0 z-0"
    />
  )
}

export function App() {
  return (
    <ThemeProvider>
      <WorkbenchProvider>
        <ProcessFlowProvider>
        <ToastProvider>
          <TooltipProvider>
            <Scene />
            <div className="relative z-1">
              <Workbench />
            </div>
          </TooltipProvider>
        </ToastProvider>
        </ProcessFlowProvider>
      </WorkbenchProvider>
    </ThemeProvider>
  )
}
