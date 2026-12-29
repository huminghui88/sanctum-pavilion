import * as React from "react"
import { AlertTriangle, BookmarkPlus, Loader2 } from "lucide-react"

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
import { Switch } from "@workspace/ui/components/switch"
import { Textarea } from "@workspace/ui/components/textarea"
import { useToast } from "@/components/toast"
import { cn } from "cn"
import {
  MEMORY_KIND_META,
  MEMORY_MAX_ENTRY_CHARS,
  isMemoryTextValid,
  memoryDraftFromMessage,
  normalizeMemoryKind,
  normalizeMemorySnapshot,
  type MemoryKind,
  type MemorySnapshot,
} from "@/lib/memory"
import { memoryAdd, memorySnapshot } from "@/lib/tauri"
import type { ChatMessage } from "@/lib/types"

/**
 * 「记住这一点」（B-14 起步）：消息操作入口的手动保存弹窗。
 *
 * ZCode 没有手动记忆入口（用户自然语言要求 → 主智能体写 memory 文件）；
 * 方寸阁把它做成一条显式路径：消息 footer 的书签按钮预填消息正文，用户可
 * 改写成一条自包含事实，选择类型与范围后保存。落库由 Rust 归一化 + 脱敏 +
 * 去重 + 容量约束后原子完成（与模型 remember 工具同一实现）。
 */
export function MemorySaveDialog({
  message,
  projectId,
  projectName,
  onClose,
}: {
  message: ChatMessage
  /** 当前会话所属项目（null = 无项目，只能用全局范围） */
  projectId: string | null
  projectName?: string | null
  onClose: () => void
}) {
  const { toast } = useToast()
  const [text, setText] = React.useState(() => memoryDraftFromMessage(message.content))
  const [kind, setKind] = React.useState<MemoryKind>(
    message.role === "assistant" ? "project" : "user"
  )
  const [projectOnly, setProjectOnly] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [snapshot, setSnapshot] = React.useState<MemorySnapshot | null>(null)

  React.useEffect(() => {
    let alive = true
    memorySnapshot()
      .then((value) => {
        if (alive) {
          setSnapshot(normalizeMemorySnapshot(value))
        }
      })
      .catch(() => {
        // 非 Tauri 环境 / 旧后端：不阻断保存（保存本身会给出错误）
      })
    return () => {
      alive = false
    }
  }, [])

  const valid = isMemoryTextValid(text)
  const chars = Array.from(text.trim()).length
  const enabled = snapshot?.enabled !== false

  const save = async () => {
    if (saving || !valid) {
      return
    }
    setSaving(true)
    setError(null)
    try {
      const outcome = await memoryAdd({
        text,
        kind: normalizeMemoryKind(kind),
        projectId: projectOnly ? projectId : null,
      })
      if (outcome.duplicate) {
        toast("info", "已有相同记忆", "没有重复保存，可在 设置 → 记忆 中查看")
      } else {
        toast(
          "success",
          "已记住",
          enabled
            ? "新会话会自动带上这条记忆；可在 设置 → 记忆 中修改"
            : "已保存，但记忆注入当前已关闭（设置 → 记忆 可开启）"
        )
      }
      onClose()
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) {
          onClose()
        }
      }}
    >
      <DialogContent className="w-[min(560px,calc(100vw-32px))]">
        <DialogHeader>
          <div className="min-w-0">
            <DialogTitle className="flex items-center gap-1.5">
              <BookmarkPlus className="size-4 text-muted-foreground" />
              记住这一点
            </DialogTitle>
            <DialogDescription>
              保存为跨会话记忆，后续任务会自动带上；可随时在设置中删除。
            </DialogDescription>
          </div>
          <DialogCloseButton disabled={saving} />
        </DialogHeader>

        <DialogBody className="gap-3">
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="memory-save-text"
                className="text-label font-semibold text-muted-foreground"
              >
                记忆内容（改写成一条自包含的事实）
              </label>
              <span
                className={cn(
                  "shrink-0 text-caption",
                  chars > MEMORY_MAX_ENTRY_CHARS ? "text-status-danger" : "text-subtle-foreground"
                )}
              >
                {chars}/{MEMORY_MAX_ENTRY_CHARS}
              </span>
            </div>
            <Textarea
              id="memory-save-text"
              autoFocus
              value={text}
              onChange={(event) => setText(event.target.value)}
              rows={4}
              placeholder="例如：我的部署目标是 staging 环境，发布在周五下午"
              className="min-h-[5.5rem] resize-y text-body-sm leading-relaxed"
            />
          </section>

          <section className="flex flex-col gap-1.5">
            <span className="text-label font-semibold text-muted-foreground">类型</span>
            <div className="grid grid-cols-2 gap-1.5">
              {(Object.keys(MEMORY_KIND_META) as MemoryKind[]).map((item) => {
                const meta = MEMORY_KIND_META[item]
                const active = kind === item
                return (
                  <Button
                    key={item}
                    variant="bare"
                    aria-pressed={active}
                    title={meta.desc}
                    onClick={() => setKind(item)}
                    className={cn(
                      "min-w-0 rounded-lg border px-2 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "border-primary bg-accent-strong"
                        : "border-border hover:bg-accent"
                    )}
                  >
                    <span className="block text-body-sm font-semibold text-foreground">
                      {meta.label}
                    </span>
                    <span className="mt-0.5 block truncate text-caption text-subtle-foreground">
                      {meta.desc}
                    </span>
                  </Button>
                )
              })}
            </div>
          </section>

          {projectId ? (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2">
              <div className="min-w-0">
                <p className="text-body-sm font-medium text-foreground">
                  仅本项目生效
                </p>
                <p className="mt-0.5 truncate text-caption text-subtle-foreground">
                  {projectName
                    ? `只在「${projectName}」的会话注入；关闭则所有会话可见`
                    : "只在当前项目的会话注入；关闭则所有会话可见"}
                </p>
              </div>
              <Switch
                checked={projectOnly}
                onCheckedChange={setProjectOnly}
                aria-label="仅本项目生效"
              />
            </div>
          ) : null}

          {snapshot && !snapshot.enabled ? (
            <div className="flex items-start gap-1.5 rounded-lg border border-status-warning/30 bg-status-warning/8 p-2.5">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-warning" />
              <p className="min-w-0 flex-1 text-label leading-relaxed text-muted-foreground">
                记忆注入当前已关闭（设置 → 记忆）：保存成功也不会进入提示词。
              </p>
            </div>
          ) : null}

          {error ? (
            <div className="flex items-start gap-2 rounded-lg border border-status-danger/40 bg-status-danger/8 p-2.5 text-label leading-relaxed text-muted-foreground">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-danger" />
              <span className="min-w-0 flex-1 break-all">{error}</span>
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="default"
            size="sm"
            disabled={saving || !valid}
            onClick={() => void save()}
          >
            {saving ? <Loader2 className="size-3.5 animate-spin" /> : null}
            保存记忆
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
