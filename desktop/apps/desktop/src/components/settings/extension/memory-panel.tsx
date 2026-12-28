import * as React from "react"
import {
  Brain,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Switch } from "@workspace/ui/components/switch"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Dialog,
  DialogBody,
  DialogCloseButton,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { useToast } from "@/components/toast"
import { cn } from "cn"
import {
  MEMORY_KIND_META,
  MEMORY_MAX_ENTRIES,
  MEMORY_MAX_ENTRY_CHARS,
  MEMORY_SOURCE_LABEL,
  groupMemoryEntries,
  isMemoryTextValid,
  normalizeMemorySnapshot,
  sortMemory,
  type MemorySnapshot,
} from "@/lib/memory"
import { formatMessageTime } from "@/lib/format"
import { useWorkbench } from "@/lib/store"
import {
  memoryAdd,
  memoryClear,
  memoryDelete,
  memorySaveSettings,
  memorySnapshot,
} from "@/lib/tauri"
import { GroupCard, GroupTitle, PanelTitle, SettingRow } from "../settings-page"

/**
 * 设置页「记忆」面板（B-14）：注入总开关 / 自动提取开关 / 条目管理。
 *
 * 存储为 SQLite kv（Rust `agent/memory.rs` 权威），条目在每轮开始时按当前
 * 会话所属项目过滤后注入系统提示词动态段「# 记忆」；自动提取是成功轮次后
 * 由辅模型分析会话，产出新条目（默认关闭，避免隐性 token 成本）。
 */
export function MemoryPanel() {
  const { toast } = useToast()
  const { projects } = useWorkbench()
  const [snapshot, setSnapshot] = React.useState<MemorySnapshot | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [savingSettings, setSavingSettings] = React.useState(false)
  const [draft, setDraft] = React.useState("")
  const [adding, setAdding] = React.useState(false)
  const [deletingId, setDeletingId] = React.useState<string | null>(null)
  const [clearOpen, setClearOpen] = React.useState(false)
  const [clearing, setClearing] = React.useState(false)

  const load = React.useCallback(async () => {
    const value = await memorySnapshot()
    return normalizeMemorySnapshot(value)
  }, [])

  // 挂载装载：不在 effect 内同步置态（A-09 口径），异步结果到达后再写
  React.useEffect(() => {
    let alive = true
    load()
      .then((value) => {
        if (alive) {
          setSnapshot(value)
        }
      })
      .catch((error) => {
        if (alive) {
          toast("danger", "读取记忆失败", String((error as Error).message ?? error))
        }
      })
      .finally(() => {
        if (alive) {
          setLoading(false)
        }
      })
    return () => {
      alive = false
    }
  }, [load, toast])

  /** 手动刷新（事件回调里置 loading，允许） */
  const refresh = async () => {
    setLoading(true)
    try {
      setSnapshot(await load())
    } catch (error) {
      toast("danger", "读取记忆失败", String((error as Error).message ?? error))
    } finally {
      setLoading(false)
    }
  }

  const entries = React.useMemo(() => snapshot?.entries ?? [], [snapshot])
  const groups = React.useMemo(
    () =>
      groupMemoryEntries(
        entries,
        projects.map((project) => ({ id: project.id, name: project.name }))
      ),
    [entries, projects]
  )

  const toggle = async (patch: { enabled?: boolean; autoExtract?: boolean }) => {
    if (!snapshot || savingSettings) {
      return
    }
    setSavingSettings(true)
    const previous = snapshot
    // 乐观更新（失败回滚）
    setSnapshot({ ...snapshot, ...patch })
    try {
      const saved = await memorySaveSettings({
        enabled: patch.enabled ?? previous.enabled,
        autoExtract: patch.autoExtract ?? previous.autoExtract,
      })
      setSnapshot(normalizeMemorySnapshot(saved))
    } catch (error) {
      setSnapshot(previous)
      toast("danger", "保存记忆设置失败", String((error as Error).message ?? error))
    } finally {
      setSavingSettings(false)
    }
  }

  const add = async () => {
    if (adding || !isMemoryTextValid(draft)) {
      return
    }
    setAdding(true)
    try {
      const outcome = await memoryAdd({ text: draft, kind: "user" })
      setDraft("")
      if (outcome.duplicate) {
        toast("info", "已有相同记忆", "没有重复保存")
      } else {
        toast("success", "已添加记忆", "下一轮起自动注入（总开关开启时）")
      }
      setSnapshot(await load())
    } catch (error) {
      toast("danger", "添加记忆失败", String((error as Error).message ?? error))
    } finally {
      setAdding(false)
    }
  }

  const remove = async (id: string) => {
    if (deletingId) {
      return
    }
    setDeletingId(id)
    try {
      await memoryDelete(id)
      setSnapshot(await load())
    } catch (error) {
      toast("danger", "删除记忆失败", String((error as Error).message ?? error))
    } finally {
      setDeletingId(null)
    }
  }

  const clearAll = async () => {
    if (clearing) {
      return
    }
    setClearing(true)
    try {
      await memoryClear()
      setClearOpen(false)
      toast("success", "已清空记忆", "开关设置保持不变")
      setSnapshot(await load())
    } catch (error) {
      toast("danger", "清空记忆失败", String((error as Error).message ?? error))
    } finally {
      setClearing(false)
    }
  }

  const lastUpdated = sortMemory(entries)[0]

  return (
    <>
      <PanelTitle
        title="记忆"
        desc="跨会话长期事实与偏好：保存后自动进入新会话的系统提示词。本地存储，可随时删除。"
      />

      <GroupTitle title="能力开关" desc="关闭后不注入提示词、不注册 remember 工具，已保存条目保留。" />
      <GroupCard>
        <SettingRow
          label="启用记忆"
          desc="每轮注入当前会话可见的记忆条目（全局 + 本项目），并允许模型用 remember 工具保存。"
        >
          <Switch
            checked={snapshot?.enabled ?? true}
            disabled={!snapshot || savingSettings}
            onCheckedChange={(enabled) => void toggle({ enabled })}
            aria-label="启用记忆"
          />
        </SettingRow>
        <SettingRow
          label="自动提取"
          desc="每轮成功完成后由辅模型分析本轮问答，自动保存长期事实与新偏好（默认关闭，会产生额外模型请求）。"
        >
          <Switch
            checked={snapshot?.autoExtract ?? false}
            disabled={!snapshot || savingSettings || !(snapshot?.enabled ?? true)}
            onCheckedChange={(autoExtract) => void toggle({ autoExtract })}
            aria-label="自动提取记忆"
          />
        </SettingRow>
      </GroupCard>

      <GroupTitle
        title="添加记忆"
        desc="全局记忆在所有会话可见；项目记忆在消息的「记住这一点」里选择「仅本项目生效」。"
      />
      <GroupCard>
        <div className="flex flex-col gap-2 px-5 py-4">
          <Textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={3}
            placeholder="例如：我的部署目标是 staging 环境，发布在周五下午"
            className="min-h-[4.5rem] resize-y text-body-sm"
          />
          <div className="flex items-center justify-between gap-3">
            <span className="text-caption text-subtle-foreground">
              {Array.from(draft.trim()).length}/{MEMORY_MAX_ENTRY_CHARS} 字 ·
              保存前会脱敏疑似凭据
            </span>
            <Button
              size="sm"
              disabled={adding || !isMemoryTextValid(draft)}
              onClick={() => void add()}
            >
              {adding ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
              添加
            </Button>
          </div>
        </div>
      </GroupCard>

      <GroupTitle
        title={`已保存的记忆${entries.length > 0 ? `（${entries.length}/${MEMORY_MAX_ENTRIES}）` : ""}`}
        desc={
          lastUpdated
            ? `最近更新：${formatMessageTime(lastUpdated.createdAt)}`
            : "手动保存、模型 remember 与自动提取的记忆都会出现在这里。"
        }
      />

      <div className="mb-2 flex items-center justify-end gap-1.5">
        <Button
          variant="ghost"
          size="xs"
          disabled={loading}
          onClick={() => void refresh()}
        >
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          刷新
        </Button>
        <Button
          variant="ghost"
          size="xs"
          className="text-status-danger"
          disabled={entries.length === 0}
          onClick={() => setClearOpen(true)}
        >
          <Trash2 className="size-3.5" />
          清空
        </Button>
      </div>

      {loading && !snapshot ? (
        <div className="lite flex items-center gap-2 rounded-xl px-4 py-6 text-body-sm text-subtle-foreground">
          <Loader2 className="size-4 animate-spin" />
          正在读取记忆…
        </div>
      ) : groups.length === 0 ? (
        <div className="lite flex flex-col items-start gap-1.5 rounded-xl px-4 py-6">
          <p className="flex items-center gap-1.5 text-body-sm font-semibold text-foreground">
            <Brain className="size-4 text-muted-foreground" />
            还没有保存任何记忆
          </p>
          <p className="text-body-sm leading-relaxed text-subtle-foreground">
            在上方添加，或在会话消息 footer 点书签按钮「记住这一点」；开启自动提取后，
            成功完成的对话也会自动沉淀长期事实。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 @min-[52rem]:grid-cols-2">
          {groups.map((group) => (
            <div key={group.projectId ?? "global"} className="lite min-w-0 overflow-hidden rounded-xl">
              <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
                <p className="min-w-0 truncate text-body-sm font-bold text-foreground">
                  {group.label}
                </p>
                <span className="shrink-0 text-caption text-subtle-foreground">
                  {group.entries.length} 条
                </span>
              </div>
              <div className="flex flex-col">
                {group.entries.map((entry) => (
                  <div
                    key={entry.id}
                    className="flex items-start gap-2 border-b border-border px-4 py-2.5 last:border-b-0"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <p className="text-body-sm leading-relaxed break-words whitespace-pre-wrap text-foreground">
                        {entry.text}
                      </p>
                      <div className="flex flex-wrap items-center gap-1.5 text-caption text-subtle-foreground">
                        <span className="rounded-md border border-border bg-muted px-1.5 py-0.5 font-medium text-muted-foreground">
                          {MEMORY_KIND_META[entry.kind].label}
                        </span>
                        <span
                          className={cn(
                            "rounded-md px-1.5 py-0.5 font-medium",
                            entry.source === "auto"
                              ? "bg-status-info/10 text-status-info"
                              : "border border-border bg-card text-subtle-foreground"
                          )}
                        >
                          {entry.source === "auto" ? (
                            <Sparkles className="mr-0.5 inline size-2.5" />
                          ) : null}
                          {MEMORY_SOURCE_LABEL[entry.source]}
                        </span>
                        <span>{formatMessageTime(entry.createdAt)}</span>
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="删除这条记忆"
                      className="text-subtle-foreground hover:text-status-danger"
                      disabled={deletingId === entry.id}
                      onClick={() => void remove(entry.id)}
                    >
                      {deletingId === entry.id ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="size-3.5" />
                      )}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      <p className="mt-3 text-caption leading-relaxed text-subtle-foreground">
        共 {entries.length} 条上限 {MEMORY_MAX_ENTRIES} 条；每条 {MEMORY_MAX_ENTRY_CHARS} 字以内。
        注入时按注入预算（约 8000 字）取最新条目；记忆反映保存当时的情况，模型会先核实再引用。
        自动提取与模型保存落库前会脱敏疑似凭据（API Key / 密码 / 长 token）。
      </p>

      <Dialog open={clearOpen} onOpenChange={(open) => !clearing && setClearOpen(open)}>
        <DialogContent
          aria-describedby={undefined}
          className="w-[min(24rem,calc(100vw-2rem))]"
        >
          <DialogHeader>
            <DialogTitle>清空全部记忆？</DialogTitle>
            <DialogCloseButton disabled={clearing} />
          </DialogHeader>
          <DialogBody>
            <p className="text-body-sm leading-relaxed text-muted-foreground">
              将删除全部 {entries.length} 条记忆（全局与项目），不可恢复；开关设置保持不变。
            </p>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              disabled={clearing}
              onClick={() => setClearOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={clearing}
              onClick={() => void clearAll()}
            >
              {clearing ? <Loader2 className="size-3.5 animate-spin" /> : null}
              清空
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
