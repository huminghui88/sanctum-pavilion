import { useCallback, useState } from "react"
import {
  AlertTriangle,
  Database,
  Download,
  History,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react"

import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogCloseButton,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { cn } from "cn"

import { GroupCard, GroupTitle, SettingRow } from "@/components/settings/settings-page"
import { useToast } from "@/components/toast"
import {
  auditActionLabel,
  auditCategoryMeta,
  backupKindMeta,
  formatBackupTime,
  formatBytes,
} from "@/lib/backup-format"
import {
  backupCreate,
  backupDelete,
  backupExport,
  backupOverview,
  backupRestore,
  configAuditClear,
  configAuditList,
} from "@/lib/tauri"
import type { BackupEntry, BackupOverview, ConfigAuditEntry } from "@/lib/types"

/** 快照操作确认态（列表 / 删除确认 / 恢复确认，单弹窗内切换，避免 Dialog 嵌套） */
type BackupConfirm =
  | { kind: "delete"; entry: BackupEntry }
  | { kind: "restore"; entry: BackupEntry }

/**
 * 设置 → 常规「数据备份」分组（A-25）。
 *
 * 后端 `data/backups/` 快照是数据库一致性副本（启动快照 / 手动 / 空覆盖留档 /
 * 恢复前留档）；此处提供列表、立即创建、导出与恢复入口，另附供应商 / 模型
 * 配置变更审计（定位「配置被重置」）。
 */
export function DataBackupSection() {
  const { toast } = useToast()

  const [backupOpen, setBackupOpen] = useState(false)
  const [overview, setOverview] = useState<BackupOverview | null>(null)
  const [backupLoading, setBackupLoading] = useState(false)
  const [backupFailed, setBackupFailed] = useState(false)
  const [creating, setCreating] = useState(false)
  const [busyName, setBusyName] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<BackupConfirm | null>(null)
  const [restoring, setRestoring] = useState(false)

  const [auditOpen, setAuditOpen] = useState(false)
  const [auditEntries, setAuditEntries] = useState<ConfigAuditEntry[] | null>(null)
  const [auditLoading, setAuditLoading] = useState(false)
  const [auditFailed, setAuditFailed] = useState(false)
  const [clearConfirm, setClearConfirm] = useState(false)
  const [clearing, setClearing] = useState(false)

  const loadBackups = useCallback(async () => {
    setBackupLoading(true)
    setBackupFailed(false)
    try {
      setOverview(await backupOverview())
    } catch {
      setBackupFailed(true)
      setOverview(null)
    } finally {
      setBackupLoading(false)
    }
  }, [])

  const openBackups = () => {
    setConfirm(null)
    setBackupOpen(true)
    setOverview(null)
    void loadBackups()
  }

  const loadAudit = useCallback(async () => {
    setAuditLoading(true)
    setAuditFailed(false)
    try {
      setAuditEntries(await configAuditList())
    } catch {
      setAuditFailed(true)
      setAuditEntries(null)
    } finally {
      setAuditLoading(false)
    }
  }, [])

  const openAudit = () => {
    setClearConfirm(false)
    setAuditOpen(true)
    setAuditEntries(null)
    void loadAudit()
  }

  const createSnapshot = async () => {
    if (creating) return
    setCreating(true)
    try {
      setOverview(await backupCreate())
      setBackupFailed(false)
    } catch (error) {
      toast("danger", "创建快照失败", String((error as Error).message ?? error))
    } finally {
      setCreating(false)
    }
  }

  const exportSnapshot = async (entry: BackupEntry) => {
    if (busyName) return
    setBusyName(entry.name)
    try {
      const target = await backupExport(entry.name)
      if (target) {
        toast("success", "快照已导出", target)
      }
    } catch (error) {
      toast("danger", "导出失败", String((error as Error).message ?? error))
    } finally {
      setBusyName(null)
    }
  }

  const deleteSnapshot = async (entry: BackupEntry) => {
    setBusyName(entry.name)
    try {
      setOverview(await backupDelete(entry.name))
      setBackupFailed(false)
      setConfirm(null)
    } catch (error) {
      toast("danger", "删除失败", String((error as Error).message ?? error))
    } finally {
      setBusyName(null)
    }
  }

  const restoreSnapshot = async (entry: BackupEntry) => {
    if (restoring) return
    setRestoring(true)
    try {
      // 后端准备完成后 app.restart()：Promise 通常不会 resolve
      await backupRestore(entry.name)
    } catch (error) {
      setRestoring(false)
      setConfirm(null)
      toast("danger", "恢复失败", String((error as Error).message ?? error))
    }
  }

  const clearAudit = async () => {
    if (clearing) return
    setClearing(true)
    try {
      await configAuditClear()
      setAuditEntries([])
      setClearConfirm(false)
    } catch (error) {
      toast("danger", "清空失败", String((error as Error).message ?? error))
    } finally {
      setClearing(false)
    }
  }

  const entries = overview?.entries ?? []

  return (
    <>
      <GroupTitle title="数据备份" />
      <GroupCard>
        <SettingRow
          label="数据库快照"
          desc="每次启动与清空型保存前自动留档，可手动创建、导出到本地或恢复。快照只包含数据库（会话 / 项目 / 供应商 / 知识库数据），不含文档原件、附件与技能包文件。"
        >
          <Button variant="secondary" size="sm" onClick={openBackups}>
            <Database className="size-3.5" />
            管理快照
          </Button>
        </SettingRow>
        <SettingRow
          label="配置变更记录"
          desc="供应商与模型配置的增删改、空覆盖拦截、备份恢复操作留痕，用于排查「配置被重置」。API Key 只保留末四位。"
        >
          <Button variant="secondary" size="sm" onClick={openAudit}>
            <History className="size-3.5" />
            查看记录
          </Button>
        </SettingRow>
      </GroupCard>

      {/* ============ 快照管理 ============ */}
      <Dialog
        open={backupOpen}
        onOpenChange={(open) => {
          if (!open && !restoring) {
            setBackupOpen(false)
            setConfirm(null)
          }
        }}
      >
        <DialogContent
          aria-describedby={undefined}
          className="w-[min(56rem,calc(100vw-2rem))]"
        >
          <DialogHeader>
            <DialogTitle>数据库快照</DialogTitle>
            <DialogClose asChild>
              <DialogCloseButton />
            </DialogClose>
          </DialogHeader>

          {confirm ? (
            <>
              <DialogBody className="gap-3">
                {confirm.kind === "restore" ? (
                  <>
                    <div className="flex items-start gap-2.5 rounded-lg bg-card px-3 py-2.5">
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-warning" />
                      <p className="text-body-sm leading-relaxed text-muted-foreground">
                        将用该快照覆盖当前数据库，并
                        <span className="font-semibold text-foreground">自动重启应用</span>。
                        恢复前会先自动创建一份「恢复前留档」，可再次恢复以撤回。
                      </p>
                    </div>
                    <ul className="list-disc space-y-1.5 pl-5 text-body-sm leading-relaxed text-muted-foreground">
                      <li>
                        快照：
                        <span className="font-semibold text-foreground">
                          {formatBackupTime(confirm.entry.createdAt)}
                        </span>
                        <span className="text-subtle-foreground">（{confirm.entry.name}）</span>
                      </li>
                      <li>快照只含数据库；文档原件、会话附件与技能包文件不随快照回滚。</li>
                      <li>比快照更新的会话与供应商配置将不可见；运行中的任务会被终止。</li>
                    </ul>
                  </>
                ) : (
                  <div className="flex items-start gap-2.5 rounded-lg bg-card px-3 py-2.5">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-danger" />
                    <p className="text-body-sm leading-relaxed text-muted-foreground">
                      删除后无法找回该快照文件：
                      <span className="font-semibold text-foreground">
                        {formatBackupTime(confirm.entry.createdAt)}
                      </span>
                      <span className="text-subtle-foreground">（{confirm.entry.name}）</span>
                    </p>
                  </div>
                )}
              </DialogBody>
              <DialogFooter>
                <Button
                  variant="ghost"
                  disabled={restoring || busyName === confirm.entry.name}
                  onClick={() => setConfirm(null)}
                >
                  取消
                </Button>
                {confirm.kind === "restore" ? (
                  <Button
                    variant="destructive"
                    disabled={restoring}
                    onClick={() => void restoreSnapshot(confirm.entry)}
                  >
                    {restoring ? (
                      <>
                        <Loader2 className="size-3.5 animate-spin" />
                        正在准备恢复…
                      </>
                    ) : (
                      "恢复并重启"
                    )}
                  </Button>
                ) : (
                  <Button
                    variant="destructive"
                    disabled={busyName === confirm.entry.name}
                    onClick={() => void deleteSnapshot(confirm.entry)}
                  >
                    {busyName === confirm.entry.name ? "删除中…" : "删除快照"}
                  </Button>
                )}
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogBody className="gap-3">
                <p className="text-body-sm leading-relaxed text-subtle-foreground">
                  快照由后端以一致性方式生成，位于：
                  <span className="break-all text-muted-foreground"> {overview?.dir ?? "data/backups"}</span>
                  。每类自动保留最近若干份。
                </p>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-label text-subtle-foreground">
                    {overview ? `共 ${entries.length} 份` : "正在读取…"}
                  </span>
                  <div className="flex gap-1.5">
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={backupLoading || creating}
                      onClick={() => void loadBackups()}
                    >
                      <RefreshCw className="size-3" />
                      刷新
                    </Button>
                    <Button size="xs" disabled={creating} onClick={() => void createSnapshot()}>
                      {creating ? (
                        <Loader2 className="size-3 animate-spin" />
                      ) : (
                        <Plus className="size-3" />
                      )}
                      立即创建快照
                    </Button>
                  </div>
                </div>

                {backupFailed ? (
                  <div className="lite flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-6">
                    <p className="text-body-sm text-subtle-foreground">快照列表加载失败，请重试。</p>
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() => void loadBackups()}
                    >
                      <RefreshCw className="size-3" />
                      重试
                    </Button>
                  </div>
                ) : overview === null ? (
                  <div className="lite flex items-center gap-2 rounded-xl px-4 py-6 text-body-sm text-subtle-foreground">
                    <Loader2 className="size-3.5 animate-spin" />
                    正在读取快照…
                  </div>
                ) : entries.length === 0 ? (
                  <div className="lite flex flex-col items-center gap-1.5 rounded-xl px-4 py-10 text-center">
                    <Database className="size-5 text-subtle-foreground" />
                    <p className="text-body-sm font-medium text-muted-foreground">还没有数据库快照</p>
                    <p className="text-label leading-relaxed text-subtle-foreground">
                      下次启动会自动留档；也可以点「立即创建快照」马上生成一份。
                    </p>
                  </div>
                ) : (
                  <div className="max-h-[min(65dvh,42rem)] overflow-auto rounded-xl border border-border">
                    {entries.map((entry, index) => {
                      const meta = backupKindMeta(entry.kind)
                      const busy = busyName === entry.name
                      return (
                        <div
                          key={entry.name}
                          className={cn(
                            "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5",
                            index > 0 && "border-t border-border"
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <Badge variant={meta.variant}>{meta.label}</Badge>
                              <span className="text-body-sm font-semibold text-foreground">
                                {formatBackupTime(entry.createdAt)}
                              </span>
                              <span className="text-label text-subtle-foreground">
                                {formatBytes(entry.size)}
                              </span>
                            </p>
                            <p
                              className="mt-0.5 truncate text-caption text-subtle-foreground"
                              title={entry.name}
                            >
                              {entry.name}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              variant="ghost"
                              size="xs"
                              disabled={busy}
                              onClick={() => void exportSnapshot(entry)}
                              aria-label={`导出快照 ${entry.name}`}
                            >
                              {busy ? (
                                <Loader2 className="size-3.5 animate-spin" />
                              ) : (
                                <Download className="size-3.5" />
                              )}
                              导出
                            </Button>
                            <Button
                              variant="secondary"
                              size="xs"
                              disabled={busy}
                              onClick={() => setConfirm({ kind: "restore", entry })}
                            >
                              <RotateCcw className="size-3.5" />
                              恢复
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              disabled={busy}
                              onClick={() => setConfirm({ kind: "delete", entry })}
                              aria-label={`删除快照 ${entry.name}`}
                            >
                              <Trash2 className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </DialogBody>
              <DialogFooter>
                <p className="mr-auto text-caption leading-relaxed text-subtle-foreground">
                  恢复会覆盖当前数据库并重启应用；快照不包含文档原件、附件与技能包文件。
                </p>
                <DialogClose asChild>
                  <Button size="sm">关闭</Button>
                </DialogClose>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* ============ 配置变更记录 ============ */}
      <Dialog
        open={auditOpen}
        onOpenChange={(open) => {
          if (!open) {
            setAuditOpen(false)
            setClearConfirm(false)
          }
        }}
      >
        <DialogContent
          aria-describedby={undefined}
          className="w-[min(60rem,calc(100vw-2rem))]"
        >
          <DialogHeader>
            <DialogTitle>配置变更记录</DialogTitle>
            <DialogClose asChild>
              <DialogCloseButton />
            </DialogClose>
          </DialogHeader>
          <DialogBody className="gap-3">
            <p className="text-body-sm leading-relaxed text-subtle-foreground">
              记录供应商与模型的增删改、清空拦截与备份恢复操作；保留最近 1000 条。
              API Key 只记录末四位，不落明文。
            </p>

            {clearConfirm ? (
              <div className="lite flex flex-col gap-3 rounded-xl px-4 py-4">
                <div className="flex items-start gap-2.5">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-danger" />
                  <p className="text-body-sm leading-relaxed text-muted-foreground">
                    确认清空全部配置变更记录？该操作不可恢复，但不会改动供应商 / 模型配置本身。
                  </p>
                </div>
                <div className="flex justify-end gap-1.5">
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={clearing}
                    onClick={() => setClearConfirm(false)}
                  >
                    取消
                  </Button>
                  <Button
                    variant="destructive"
                    size="xs"
                    disabled={clearing}
                    onClick={() => void clearAudit()}
                  >
                    {clearing ? "清空中…" : "清空记录"}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-label text-subtle-foreground">
                  {auditEntries ? `最近 ${auditEntries.length} 条` : "正在读取…"}
                </span>
                <div className="flex gap-1.5">
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={auditLoading}
                    onClick={() => void loadAudit()}
                  >
                    <RefreshCw className="size-3" />
                    刷新
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={auditLoading || !auditEntries || auditEntries.length === 0}
                    onClick={() => setClearConfirm(true)}
                  >
                    <Trash2 className="size-3" />
                    清空记录
                  </Button>
                </div>
              </div>
            )}

            {auditFailed ? (
              <div className="lite flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-6">
                <p className="text-body-sm text-subtle-foreground">配置变更记录加载失败，请重试。</p>
                <Button variant="secondary" size="xs" onClick={() => void loadAudit()}>
                  <RefreshCw className="size-3" />
                  重试
                </Button>
              </div>
            ) : auditEntries === null ? (
              <div className="lite flex items-center gap-2 rounded-xl px-4 py-6 text-body-sm text-subtle-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                正在读取配置变更记录…
              </div>
            ) : auditEntries.length === 0 ? (
              <div className="lite flex flex-col items-center gap-1.5 rounded-xl px-4 py-10 text-center">
                <History className="size-5 text-subtle-foreground" />
                <p className="text-body-sm font-medium text-muted-foreground">暂无配置变更记录</p>
                <p className="text-label leading-relaxed text-subtle-foreground">
                  修改供应商 / 模型配置、触发清空拦截或恢复备份后会出现在这里。
                </p>
              </div>
            ) : (
              <div className="max-h-[min(70dvh,48rem)] overflow-auto rounded-xl border border-border">
                {auditEntries.map((entry, index) => {
                  const meta = auditCategoryMeta(entry.category)
                  return (
                    <div
                      key={entry.id}
                      className={cn(
                        "px-4 py-3",
                        index > 0 && "border-t border-border"
                      )}
                    >
                      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <Badge variant={meta.variant}>{meta.label}</Badge>
                        <span className="text-label text-subtle-foreground">
                          {auditActionLabel(entry.action)}
                        </span>
                        <span className="min-w-0 break-all text-body-sm font-semibold text-foreground">
                          {entry.target}
                        </span>
                        <span className="ml-auto shrink-0 text-caption whitespace-nowrap text-subtle-foreground">
                          {formatBackupTime(entry.at)}
                        </span>
                      </p>
                      <p className="mt-1 text-body-sm leading-relaxed break-words text-muted-foreground">
                        {entry.detail}
                      </p>
                    </div>
                  )
                })}
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button size="sm">关闭</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 恢复期间不可关闭；z-60 压在快照弹窗之上（两者都在 Portal 里） */}
      <Dialog open={restoring}>
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
          className="z-60 w-[min(22rem,calc(100vw-2rem))] items-center gap-3 rounded-xl px-8 py-6 text-center"
        >
          <Loader2 className="size-6 animate-spin text-brand" />
          <DialogTitle className="font-sans text-body-sm font-semibold">
            正在恢复数据库…
          </DialogTitle>
          <p className="max-w-[18rem] text-body-xs leading-relaxed text-subtle-foreground">
            正在准备快照并重启应用，完成后数据将回到快照时刻。请勿关闭窗口。
          </p>
        </DialogContent>
      </Dialog>
    </>
  )
}
