import * as React from "react"
import { AlertTriangle, Loader2 } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogBody,
  DialogCloseButton,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { resolveCloseRequest, type CloseChoice } from "@/lib/tauri"

/**
 * 关闭确认（B-21 修订）：三态策略为「每次询问」时由 Rust 拦截 close 后弹出。
 * 选择隐藏/退出；勾选「记住我的选择」时后端同时更新三态设置。
 */
export function CloseConfirmDialog({ onCancel }: { onCancel: () => void }) {
  const [remember, setRemember] = React.useState(false)
  const [pendingChoice, setPendingChoice] = React.useState<CloseChoice | null>(
    null
  )
  const [error, setError] = React.useState<string | null>(null)
  const hideRef = React.useRef<HTMLButtonElement>(null)
  const applying = pendingChoice !== null

  const choose = async (choice: CloseChoice) => {
    if (applying) {
      return
    }
    setPendingChoice(choice)
    setError(null)
    try {
      await resolveCloseRequest(choice, remember)
      // 隐藏成功后窗口已收起；退出成功通常进程直接结束
      onCancel()
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setPendingChoice(null)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !applying) {
          onCancel()
        }
      }}
    >
      <DialogContent
        className="w-[min(500px,calc(100vw-32px))]"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          hideRef.current?.focus()
        }}
      >
        <DialogHeader>
          <div className="min-w-0">
            <DialogTitle>关闭方寸阁？</DialogTitle>
            <DialogDescription>
              选择本次关闭方式。隐藏到托盘后，进行中的任务会继续运行；退出应用会结束所有任务。
            </DialogDescription>
          </div>
          <DialogCloseButton disabled={applying} />
        </DialogHeader>

        <DialogBody className="gap-3">
          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card px-3 py-2.5 text-body-sm text-muted-foreground select-none">
            <input
              type="checkbox"
              checked={remember}
              disabled={applying}
              onChange={(event) => setRemember(event.target.checked)}
              className="mt-0.5 size-4 shrink-0 cursor-pointer accent-foreground disabled:cursor-not-allowed"
            />
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-foreground">
                记住我的选择
              </span>
              <span className="mt-0.5 block text-label leading-relaxed text-subtle-foreground">
                下次关闭不再询问；可在 设置 → 常规 → 窗口 中修改。
              </span>
            </span>
          </label>

          {error ? (
            <div className="flex items-start gap-2 rounded-lg border border-status-danger/40 bg-status-danger/8 p-2.5 text-label leading-relaxed text-muted-foreground">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-danger" />
              <span className="min-w-0 flex-1 break-all">{error}</span>
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <Button
            variant="ghost"
            size="sm"
            disabled={applying}
            onClick={onCancel}
          >
            取消
          </Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={applying}
            onClick={() => void choose("exit")}
          >
            {pendingChoice === "exit" ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : null}
            退出应用
          </Button>
          <Button
            ref={hideRef}
            variant="default"
            size="sm"
            disabled={applying}
            onClick={() => void choose("hide")}
          >
            {pendingChoice === "hide" ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : null}
            隐藏到托盘
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
