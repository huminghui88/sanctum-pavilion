import * as React from "react"

import { ToastProvider } from "@/components/toast"
import { TitleBar } from "@/components/title-bar"
import { TooltipProvider } from "@workspace/ui/components/tooltip"
import {
  markSplashDone,
  markSplashFailed,
  splashTiming,
  waitBackendReady,
} from "@/lib/boot"
import { bootKbOnce } from "@/lib/kb-store"
import { appendBootLog } from "@/lib/boot-log"
import { loadCrashStatus } from "@/lib/crash-status"
import { ProcessFlowProvider } from "@/lib/process-flow/store"
import { bootWorkbenchOnce, WorkbenchProvider } from "@/lib/store"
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

/** 启动门：等后端数据层就绪（启动层在此之前一直显示）+ 工作台镜像装载。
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
    // crash_status 不取 AppState，启动门闩之前就能读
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

    const run = async () => {
      const bootBeginMs = Math.round(performance.now())
      // 数据层在 Rust 工作线程里初始化：就绪前发命令会拿到 state not managed
      const metrics = await waitBackendReady()
      const backendReadyMs = Math.round(performance.now())
      // 会话镜像决定工作台能否显示，必须等；知识域不门禁进工作台——
      // 它体积大（分段 + 切片正文），装载完成后经 useSyncExternalStore 自动刷新
      await bootWorkbenchOnce()
      const dbLoadMs = Math.round(performance.now())
      void bootKbOnce().catch((kbError: unknown) => {
        breadcrumb("kb.failed", kbError)
        console.error("[sanctum] 知识域装载失败", kbError)
      })
      if (cancelled) {
        return
      }
      const shellMs = Math.round(performance.now())
      breadcrumb("boot.done", {
        backend: metrics,
        frontend: { bootBeginMs, backendReadyMs, dbLoadMs, shellMs },
        splash: splashTiming(),
      })
      onBooted()
    }

    run().catch((loadError: unknown) => {
      const message =
        loadError instanceof Error
          ? loadError.message
          : "后端状态装载失败，请重启应用"
      breadcrumb("boot.failed", { message, error: loadError })
      console.error("[sanctum] 启动装载失败", loadError)
      // 启动层切到失败态（显示原因 + 退出按钮），错误屏随后在它下面渲染
      markSplashFailed(message)
      if (!cancelled) {
        setError(message)
      }
    })
    return () => {
      cancelled = true
    }
  }, [onBooted])

  if (error) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-2 bg-sidebar text-center">
        <p className="text-body text-status-danger">启动失败</p>
        <p className="max-w-[24rem] text-body-sm text-subtle-foreground">{error}</p>
      </div>
    )
  }

  return (
    <div className="flex h-dvh flex-col items-center justify-center gap-3 bg-sidebar">
      <div className="size-8 animate-pulse rounded-lg bg-primary" />
      <p className="text-body-sm text-subtle-foreground">正在装载工作台…</p>
    </div>
  )
}

export function App() {
  const [booted, setBooted] = React.useState(false)
  const handleBooted = React.useCallback(() => setBooted(true), [])

  // ThemeProvider 只由 main.tsx 提供一层（曾在此重复嵌套，导致启动期两套
  // storage 监听 + 两次 disableTransitionsTemporarily 的强制样式重算）
  return booted ? <AppShell /> : <BootGate onBooted={handleBooted} />
}

/** 已装载后的工作台壳：标题栏（无边框窗口自绘）+ Provider 组合 + 背景场景。
 * 标题栏在 TooltipProvider 之内——它承载侧栏折叠 / 新建任务 / 设置入口，
 * 需要 store 状态与 Tooltip；flex 列结构与 z 序不变 */
function AppShell() {
  // 启动层在这里淡出：layout effect 在 DOM 变更后、浏览器绘制前执行，
  // 此时工作台首帧已经可以出现，交接不会露底（BootGate 的成功路径不碰启动层）
  React.useLayoutEffect(() => {
    markSplashDone()
  }, [])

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
