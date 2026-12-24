import * as React from "react"

import { ThemeProvider } from "@/components/theme-provider"
import { ToastProvider } from "@/components/toast"
import { TitleBar } from "@/components/title-bar"
import { TooltipProvider } from "@workspace/ui/components/tooltip"
import { bootKb } from "@/lib/kb-store"
import { appendBootLog } from "@/lib/boot-log"
import { loadCrashStatus } from "@/lib/crash-status"
import { ProcessFlowProvider } from "@/lib/process-flow/store"
import { bootWorkbench, WorkbenchProvider } from "@/lib/store"
import { AutomationRunner } from "@/components/workbench/automation-runner"
import { CrashNotice } from "@/components/workbench/crash-notice"
import { SessionControlRunner } from "@/components/workbench/session-control-runner"
import { SubagentRunner } from "@/components/workbench/subagent-runner"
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

/** 启动门：后端状态装载（SQLite 镜像 + 知识域）完成前不进入工作台。
 * 各阶段经 kv_set 写入面包屑（诊断启动链路；上线可保留为排障手段）。 */
function BootGate({ onBooted }: { onBooted: () => void }) {
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    const breadcrumb = (stage: string, detail?: unknown) => {
      void appendBootLog(stage, detail)
    }
    breadcrumb("boot.begin")
    // B-23：上次异常退出检测与主装载并行，失败静默（不阻断启动）；
    // panic 详情写进诊断日志，横幅由 CrashNotice 读取同一份模块状态
    void loadCrashStatus().then((status) => {
      const previous = status?.previous
      if (!previous?.unclean) {
        return
      }
      breadcrumb("crash.previous_exit", {
        startedAtMs: previous.startedAtMs,
        finishedAtMs: previous.finishedAtMs,
        panics: previous.panics,
      })
    })
    Promise.all([bootWorkbench(), bootKb()])
      .then(() => {
        breadcrumb("boot.done")
        if (!cancelled) {
          onBooted()
        }
      })
      .catch((loadError: unknown) => {
        breadcrumb("boot.failed", loadError)
        console.error("[sanctum] 启动装载失败", loadError)
        if (!cancelled) {
          setError(
            loadError instanceof Error
              ? loadError.message
              : "后端状态装载失败，请重启应用"
          )
        }
      })
    return () => {
      cancelled = true
    }
  }, [onBooted])

  if (error) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-2 bg-surface-1 text-center">
        <p className="text-body text-status-danger">启动失败</p>
        <p className="max-w-[24rem] text-body-sm text-text-3">{error}</p>
      </div>
    )
  }

  return (
    <div className="flex h-dvh flex-col items-center justify-center gap-3 bg-surface-1">
      <div className="size-8 animate-pulse rounded-lg bg-accent-fill" />
      <p className="text-body-sm text-text-3">正在装载工作台…</p>
    </div>
  )
}

export function App() {
  const [booted, setBooted] = React.useState(false)
  const handleBooted = React.useCallback(() => setBooted(true), [])

  return (
    <ThemeProvider>
      {booted ? <AppShell /> : <BootGate onBooted={handleBooted} />}
    </ThemeProvider>
  )
}

/** 已装载后的工作台壳：标题栏（无边框窗口自绘）+ Provider 组合 + 背景场景。
 * 标题栏在 TooltipProvider 之内——它承载侧栏折叠 / 新建任务 / 设置入口，
 * 需要 store 状态与 Tooltip；flex 列结构与 z 序不变 */
function AppShell() {
  return (
    <WorkbenchProvider>
      <ProcessFlowProvider>
        <ToastProvider>
          <TooltipProvider>
            <div className="flex h-dvh flex-col overflow-hidden">
              <TitleBar />
              {/* B-23：上次异常退出提示（有报告时显示，关闭后本次运行不再出现） */}
              <CrashNotice />
              <div className="relative min-h-0 flex-1">
                <Scene />
                <div className="relative z-1 h-full">
                  <AutomationRunner>
                    <SubagentRunner>
                      <SessionControlRunner>
                        <Workbench />
                      </SessionControlRunner>
                    </SubagentRunner>
                  </AutomationRunner>
                </div>
              </div>
            </div>
          </TooltipProvider>
        </ToastProvider>
      </ProcessFlowProvider>
    </WorkbenchProvider>
  )
}
