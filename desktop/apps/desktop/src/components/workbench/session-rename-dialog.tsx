import * as React from "react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogClose,
  DialogCloseButton,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import { useWorkbench } from "@/lib/store"
import type { Session } from "@/lib/types"

/**
 * 会话重命名弹窗（B-12）：手动标题写入 `titleSource: "custom"`，
 * 后续自动标题生成不再覆盖。`session === null` 即关闭。
 */
export function SessionRenameDialog({
  session,
  onClose,
}: {
  session: Session | null
  onClose: () => void
}) {
  return (
    <Dialog open={session !== null} onOpenChange={(open) => !open && onClose()}>
      {session ? (
        <RenameForm key={session.id} session={session} onClose={onClose} />
      ) : null}
    </Dialog>
  )
}

function RenameForm({
  session,
  onClose,
}: {
  session: Session
  onClose: () => void
}) {
  const { renameSession } = useWorkbench()
  const [draft, setDraft] = React.useState(session.title)
  const trimmed = draft.trim()

  const submit = () => {
    if (!trimmed) {
      return
    }
    renameSession(session.id, trimmed)
    onClose()
  }

  return (
    <DialogContent aria-describedby={undefined}>
      <DialogHeader>
        <DialogTitle>重命名任务</DialogTitle>
        <DialogClose asChild>
          <DialogCloseButton />
        </DialogClose>
      </DialogHeader>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <Input
          autoFocus
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            // 中文输入法 Enter 是候选确认，不能触发表单提交
            if (
              event.key === "Enter" &&
              (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
            ) {
              event.preventDefault()
            }
          }}
          placeholder="输入任务名称"
          aria-label="任务名称"
        />
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" size="sm" disabled={!trimmed}>
            保存
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}
