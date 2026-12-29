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
import { ContextTokensText } from "@/components/workbench/composer-inline"
import type { EditPlan } from "@/lib/session-edit"
import { sessionRewind, type RewindOutcome } from "@/lib/tauri"

/**
 * 消息编辑确认（B-18）：仅最后一条真实用户消息可编辑。
 * 确认后由本弹窗执行 session_rewind（restoreFiles=false）——同事务删除
 * 本轮消息与 file_checkpoints，文件保留；成功后交回 ChatView 回填 composer。
 */
export function EditMessageDialog({
  sessionId,
  sessionTitle,
  plan,
  queuedCount,
  resetsTitle,
  hasAttachments,
  workspaceRoots,
  onClose,
  onEdited,
}: {
  sessionId: string
  sessionTitle: string
  plan: EditPlan
  /** 会话排队输入数：截断会一并清空 */
  queuedCount: number
  /** 是否会把标题来源重置为首条消息（首条提问且非 custom） */
  resetsTitle: boolean
  hasAttachments: boolean
  workspaceRoots: string[]
  onClose: () => void
  onEdited: (outcome: RewindOutcome) => void
}) {
  const [applying, setApplying] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const apply = async () => {
    if (applying) {
      return
    }
    setApplying(true)
    setError(null)
    try {
      const outcome = await sessionRewind({
        sessionId,
        messageIds: plan.removed.map((message) => message.id),
        workspaceRoots,
        restoreFiles: false,
      })
      onEdited(outcome)
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setApplying(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !applying) {
          onClose()
        }
      }}
    >
      <DialogContent className="w-[min(560px,calc(100vw-32px))]">
        <DialogHeader>
          <div className="min-w-0">
            <DialogTitle>编辑最后一轮提问？</DialogTitle>
            <DialogDescription>
              {sessionTitle} · 第 {plan.roundNumber} 轮 · 将移除本轮提问及回答共{" "}
              {plan.removed.length} 条消息
            </DialogDescription>
          </div>
          <DialogCloseButton disabled={applying} />
        </DialogHeader>

        <DialogBody className="gap-3">
          <section className="flex flex-col gap-1.5">
            <h4 className="font-heading text-label font-semibold text-muted-foreground">
              原提问
            </h4>
            <div className="max-h-[10rem] overflow-y-auto rounded-lg border border-border bg-card p-2.5 text-body-sm leading-relaxed break-words whitespace-pre-wrap text-foreground">
              <ContextTokensText text={plan.target.content} />
            </div>
          </section>

          <section className="flex flex-col gap-1.5 rounded-lg border border-status-warning/30 bg-status-warning/8 p-2.5">
            <div className="flex items-start gap-1.5">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-warning" />
              <p className="min-w-0 flex-1 text-label leading-relaxed text-muted-foreground">
                截断后不可恢复；更早轮次不受影响。
              </p>
            </div>
            <ul className="flex flex-col gap-1 pl-5 text-label leading-relaxed text-subtle-foreground">
              <li>
                工作区文件改动保留；本轮检查点与产出记录将失效。
              </li>
              {hasAttachments ? (
                <li>附件会保留，可在输入框中继续使用。</li>
              ) : null}
              {queuedCount > 0 ? (
                <li>排队中的 {queuedCount} 条输入会一并清空。</li>
              ) : null}
              {resetsTitle ? (
                <li>编辑首条提问后，标题会按新内容重新生成。</li>
              ) : null}
            </ul>
          </section>

          {error ? (
            <div className="flex items-start gap-2 rounded-lg border border-status-danger/40 bg-status-danger/8 p-2.5 text-label leading-relaxed text-muted-foreground">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-danger" />
              <span className="min-w-0 flex-1 break-all">{error}</span>
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={applying} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="default"
            size="sm"
            disabled={applying}
            onClick={() => void apply()}
          >
            {applying ? <Loader2 className="size-3.5 animate-spin" /> : null}
            截断并编辑
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
