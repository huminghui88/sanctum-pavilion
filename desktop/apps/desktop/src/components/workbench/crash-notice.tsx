import { Button } from "@workspace/ui/components/button"
import { useSyncExternalStore } from "react"
import { AlertTriangle, X } from "lucide-react"

import { useWorkbench } from "@/lib/store"
import {
  crashNoticeVersion,
  currentCrashNotice,
  dismissCrashNotice,
  subscribeCrashNotice,
} from "@/lib/crash-status"

function formatMoment(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "未知时间"
  }
  return new Date(ms).toLocaleString("zh-CN", { hour12: false })
}

/**
 * 上次异常退出提示（B-23）：启动后在标题栏下方常驻一行，关闭后本次运行不再出现。
 * 点击「查看诊断日志」直达 设置 → 关于（panic 详情已由 BootGate 写入 boot-log）。
 */
export function CrashNotice() {
  useSyncExternalStore(subscribeCrashNotice, crashNoticeVersion, crashNoticeVersion)
  const report = currentCrashNotice()
  const { openSettings } = useWorkbench()

  if (!report) {
    return null
  }
  const panic = report.panics[0]
  return (
    <div
      role="status"
      className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-4 py-1.5 text-label text-muted-foreground"
    >
      <AlertTriangle className="size-3.5 shrink-0 text-status-warning" aria-hidden="true" />
      <p className="min-w-0 flex-1 truncate">
        上次运行异常退出（{formatMoment(report.startedAtMs)}）
        {panic ? `：${panic.message}` : "，未捕获到崩溃原因"}
      </p>
      <Button
        variant="bare"
        className="shrink-0 rounded-md px-2 py-0.5 font-medium text-foreground transition-colors duration-(--duration-instant) ease-glass hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring"
        onClick={() => {
          dismissCrashNotice()
          openSettings("about")
        }}
      >
        查看诊断日志
      </Button>
      <Button
        variant="bare"
        aria-label="关闭异常退出提示"
        className="shrink-0 rounded-md p-1 text-subtle-foreground transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => dismissCrashNotice()}
      >
        <X className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  )
}
