import * as React from "react"
import { AlertTriangle, FileWarning, Loader2, RotateCw } from "lucide-react"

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

import { normalizeFileRef } from "@/lib/file-ref"
import { formatBytes } from "@/lib/format"
import {
  checkpointPreview,
  sessionRewind,
  type CheckpointPreview,
  type RewindOutcome,
} from "@/lib/tauri"
import type { ChatMessage } from "@/lib/types"

import { WritePatchView } from "./process-timeline"

/** unsafe 原因 → 中文文案（对齐 ZCode 文件撤销弹窗的词表） */
const UNSAFE_REASON_LABEL: Record<string, string> = {
  external_modified: "文件在检查点之后被外部修改",
  checkpoint_missing: "检查点内容缺失（文件过大或留档失败）",
  discontinuous: "两次写入之间存在外部修改",
  file_read_failed: "当前文件无法读取",
  outside_workspace: "文件已不在当前工作区范围内",
  no_checkpoint: "本轮写入没有检查点（可能已被保留策略清理）",
}

type IgnoredFile = {
  path: string
  reason: string
}

type FrontendAudit = {
  /** 过程流里有真实写入、但后端完全没有对应检查点的文件（保留裁剪 / 捕获失败） */
  missing: string[]
  /** 命令 / 脚本生成或模型标记的临时文件：不进入检查点，告警但不阻塞 */
  ignored: IgnoredFile[]
  /** 区间内的命令步骤数：命令改动无法自动回滚，弹窗提示 */
  commands: number
}

/**
 * 前端补充分类（对齐 ZCode `file-rewind` 的缺口检测）：检查点覆盖 write_file /
 * edit_file；命令生成 / 临时文件标记为 ignored，普通写入没有检查点时标 unsafe。
 * 无实际改动的写入（diff 为空）不会产生检查点，也不算缺口。
 */
function auditRemovedMessages(
  messages: ChatMessage[],
  preview: CheckpointPreview | null
): FrontendAudit {
  const covered = new Set<string>()
  for (const file of preview?.safe ?? []) {
    covered.add(normalizeFileRef(file.path))
    for (const alias of file.aliases) {
      covered.add(normalizeFileRef(alias))
    }
  }
  for (const file of preview?.unsafeFiles ?? []) {
    covered.add(normalizeFileRef(file.path))
  }
  const missing = new Set<string>()
  const ignored = new Map<string, IgnoredFile>()
  let commands = 0
  for (const message of messages) {
    for (const step of message.process?.steps ?? []) {
      if (step.kind === "command") {
        if (
          step.status === "done" &&
          !step.payload.simulated &&
          step.payload.confirm !== "skipped"
        ) {
          commands += 1
        }
        continue
      }
      if (step.kind !== "file_write") {
        continue
      }
      const rawPath = step.payload.path
      if (!rawPath) {
        continue
      }
      const path = normalizeFileRef(rawPath)
      // 已有检查点覆盖（含同文件不同路径写法）→ 正常参与恢复，不再额外告警
      if (covered.has(path)) {
        continue
      }
      if (step.payload.generated || step.payload.temporary) {
        ignored.set(path, {
          path,
          reason: step.payload.generated
            ? "命令 / 脚本生成的交付文件"
            : "模型标记的临时文件",
        })
        continue
      }
      if (
        step.status !== "done" ||
        step.payload.simulated ||
        step.payload.confirm === "skipped"
      ) {
        continue
      }
      if ((step.payload.patch?.length ?? 0) === 0 && !step.payload.created) {
        continue
      }
      missing.add(path)
    }
  }
  return { missing: Array.from(missing), ignored: Array.from(ignored.values()), commands }
}

/**
 * 回退弹窗（B-05）：打开即请求后端预览（只读），展示可恢复文件 diff 与不可恢复
 * 原因；任一 unsafe 时只能「仅截断历史」（不做部分文件恢复）。确认后由父组件
 * 截断内存消息并清理附件。
 */
export function RewindDialog({
  sessionId,
  sessionTitle,
  keptMessages,
  removedMessages,
  removedRounds,
  workspaceRoots,
  onClose,
  onRewound,
}: {
  sessionId: string
  sessionTitle: string
  /** 回退后保留的消息（原数组前缀，已剔除未来压缩摘要） */
  keptMessages: ChatMessage[]
  /** 本轮及之后被移除的消息（含未来压缩摘要） */
  removedMessages: ChatMessage[]
  removedRounds: number
  workspaceRoots: string[]
  onClose: () => void
  onRewound: (outcome: RewindOutcome, keptMessages: ChatMessage[]) => void
}) {
  const [preview, setPreview] = React.useState<CheckpointPreview | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [applying, setApplying] = React.useState(false)
  const [reloadSeq, setReloadSeq] = React.useState(0)

  const messageIds = React.useMemo(
    () => removedMessages.map((message) => message.id),
    [removedMessages]
  )

  React.useEffect(() => {
    let cancelled = false
    void checkpointPreview(sessionId, messageIds, workspaceRoots)
      .then((result) => {
        if (!cancelled) {
          setPreview(result)
          setError(null)
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : String(reason))
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [messageIds, reloadSeq, sessionId, workspaceRoots])

  const audit = React.useMemo(
    () => auditRemovedMessages(removedMessages, preview),
    [preview, removedMessages]
  )
  const unsafe = React.useMemo(
    () => [
      ...(preview?.unsafeFiles ?? []),
      ...audit.missing.map((path) => ({ path, reason: "no_checkpoint", detail: null })),
    ],
    [audit.missing, preview]
  )
  const canRestoreFiles =
    !loading &&
    !applying &&
    !error &&
    preview?.canApply === true &&
    audit.missing.length === 0 &&
    preview.safe.length > 0

  const apply = async (restoreFiles: boolean) => {
    if (applying) {
      return
    }
    setApplying(true)
    setError(null)
    try {
      const outcome = await sessionRewind({
        sessionId,
        messageIds,
        workspaceRoots,
        restoreFiles,
      })
      onRewound(outcome, keptMessages)
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason))
      // 文件可能在预览后被外部改动：刷新预览，让用户看到最新判定
      if (restoreFiles) {
        setLoading(true)
        setReloadSeq((seq) => seq + 1)
      }
    } finally {
      setApplying(false)
    }
  }

  const busy = loading || applying
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !applying) {
          onClose()
        }
      }}
    >
      <DialogContent className="w-[min(640px,calc(100vw-32px))]">
        <DialogHeader>
          <div className="min-w-0">
            <DialogTitle>回退到本轮之前</DialogTitle>
            <DialogDescription>
              {sessionTitle} · 将移除本轮及之后共 {removedRounds} 轮 /{" "}
              {removedMessages.length} 条消息。
            </DialogDescription>
          </div>
          <DialogCloseButton disabled={applying} />
        </DialogHeader>

        <DialogBody>
          {loading ? (
            <div className="flex items-center gap-2 py-6 text-label text-subtle-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              正在检查本轮的文件改动…
            </div>
          ) : error ? (
            <div className="flex flex-col gap-2 rounded-lg border border-status-danger/40 bg-status-danger/8 p-3">
              <div className="flex items-start gap-2 text-body-sm leading-relaxed text-muted-foreground">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-danger" />
                <span className="min-w-0 flex-1 break-all">{error}</span>
              </div>
              <div>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => {
                    setLoading(true)
                    setError(null)
                    setReloadSeq((seq) => seq + 1)
                  }}
                >
                  <RotateCw className="size-3" />
                  重新检查
                </Button>
              </div>
            </div>
          ) : null}

          {preview && preview.safe.length > 0 ? (
            <section className="flex flex-col gap-2">
              <h4 className="font-heading text-label font-semibold text-muted-foreground">
                将恢复的文件（{preview.safe.length}）
              </h4>
              <div className="flex flex-col gap-2">
                {preview.safe.map((file, index) => (
                  <div
                    key={`${file.path}:${index}`}
                    className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate font-mono text-caption text-foreground">
                        {file.path}
                      </span>
                      <span
                        className={
                          file.action === "delete"
                            ? "shrink-0 rounded-sm bg-status-danger/12 px-1.5 py-0.5 text-label font-medium text-status-danger"
                            : "shrink-0 rounded-sm bg-status-success/12 px-1.5 py-0.5 text-label font-medium text-status-success"
                        }
                      >
                        {file.action === "delete" ? "删除（原不存在）" : "恢复原内容"}
                      </span>
                      <span className="shrink-0 text-label text-subtle-foreground">
                        {file.writes} 次写入 · {formatBytes(file.sizeBefore)}
                      </span>
                    </div>
                    {file.binary ? (
                      <p className="text-label text-subtle-foreground">二进制文件，不展示行级 diff。</p>
                    ) : file.patch.length > 0 ? (
                      <WritePatchView patch={file.patch} />
                    ) : (
                      <p className="text-label text-subtle-foreground">内容无差异。</p>
                    )}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {unsafe.length > 0 ? (
            <section className="flex flex-col gap-2">
              <h4 className="font-heading text-label font-semibold text-muted-foreground">
                无法安全恢复的文件（{unsafe.length}）
              </h4>
              <div className="flex flex-col gap-1.5 rounded-lg border border-status-warning/30 bg-status-warning/8 p-2.5">
                {unsafe.map((file, index) => (
                  <div
                    key={`${file.reason}:${file.path}:${index}`}
                    className="flex items-start gap-1.5"
                  >
                    <FileWarning className="mt-0.5 size-3.5 shrink-0 text-status-warning" />
                    <div className="min-w-0 flex-1">
                      <p className="break-all font-mono text-caption text-foreground">{file.path}</p>
                      <p className="text-label leading-relaxed text-subtle-foreground">
                        {UNSAFE_REASON_LABEL[file.reason] ?? file.reason}
                        {file.detail ? `：${file.detail}` : ""}
                      </p>
                    </div>
                  </div>
                ))}
                <p className="pt-0.5 text-label leading-relaxed text-subtle-foreground">
                  任一项无法安全恢复时不做部分回退，只能选择「仅截断历史」。
                </p>
              </div>
            </section>
          ) : null}

          {audit.ignored.length > 0 || audit.commands > 0 ? (
            <section className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5">
              <div className="flex items-start gap-1.5">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-warning" />
                <div className="min-w-0 flex-1 text-label leading-relaxed text-subtle-foreground">
                  {audit.commands > 0
                    ? `本区间包含 ${audit.commands} 个命令步骤：命令 / 外部工具对文件的修改无法自动回滚。`
                    : null}
                  {audit.ignored.length > 0
                    ? `${audit.commands > 0 ? " " : ""}以下文件由命令 / 脚本生成或标记为临时文件，不在检查点范围内：`
                    : null}
                </div>
              </div>
              {audit.ignored.map((file) => (
                <p key={file.path} className="pl-5 text-label text-subtle-foreground">
                  <span className="break-all font-mono text-muted-foreground">{file.path}</span>
                  <span> · {file.reason}</span>
                </p>
              ))}
            </section>
          ) : null}

          {!loading && !error && preview && preview.safe.length === 0 && unsafe.length === 0 ? (
            <p className="rounded-lg border border-border bg-card p-2.5 text-label leading-relaxed text-subtle-foreground">
              本轮没有可恢复的文件改动，回退只会截断会话历史。
            </p>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={applying} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void apply(false)}
          >
            仅截断历史
          </Button>
          <Button
            variant="default"
            size="sm"
            disabled={!canRestoreFiles}
            onClick={() => void apply(true)}
          >
            {applying ? <Loader2 className="size-3.5 animate-spin" /> : null}
            截断并恢复文件
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
