import { useEffect, useMemo, useState } from "react"
import { Loader2, RefreshCw, ShieldCheck, Trash2 } from "lucide-react"

import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { ConfirmDialog } from "@/components/settings/knowledge/shared"
import { useToast } from "@/components/toast"
import { useWorkbench } from "@/lib/store"
import { permissionRuleDelete, permissionRules } from "@/lib/tauri"
import type { PermissionRule } from "@/lib/types"
import { PanelTitle } from "../settings-page"

type ToolMeta = {
  label: string
  variant: "default" | "info" | "success" | "warning" | "brand"
}

/** 规则族 → 展示徽标（MCP 工具按前缀动态归类） */
function toolMeta(tool: string): ToolMeta {
  if (tool === "run_command") return { label: "运行命令", variant: "info" }
  if (tool === "file_write") return { label: "写入文件", variant: "success" }
  if (tool === "web_fetch") return { label: "网页抓取", variant: "warning" }
  if (tool.startsWith("mcp__")) return { label: "MCP 工具", variant: "brand" }
  return { label: tool, variant: "default" }
}

function formatCreatedAt(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return ""
  }
  const date = new Date(value)
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

/**
 * 设置页「权限」面板（B-13）：查看 / 删除项目级 allow 规则。
 *
 * 数据经后端 IPC 读取与删除（不用 `useLocalList` 直写 kv）：审批循环会在会话中
 * 直接写同一个键，设置页若持有旧副本并在 debounce 后整键回写，会覆盖刚记住的规则。
 * 后端删除从下一次审批起生效（循环每次审批前现读 kv）。
 */
export function PermissionsPanel() {
  const { toast } = useToast()
  const { projects } = useWorkbench()
  const [rules, setRules] = useState<PermissionRule[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [deleteTarget, setDeleteTarget] = useState<PermissionRule | null>(null)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    let alive = true
    permissionRules()
      .then((list) => {
        if (!alive) return
        setRules(list)
        setFailed(false)
      })
      .catch(() => {
        if (!alive) return
        setFailed(true)
        setRules(null)
      })
    return () => {
      alive = false
    }
  }, [reloadKey])

  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects]
  )

  /** 按项目分组；项目已删除时仍展示（可单独清理），名称回落「已删除的项目」 */
  const groups = useMemo(() => {
    if (!rules) return []
    const grouped = new Map<string, PermissionRule[]>()
    for (const rule of rules) {
      const list = grouped.get(rule.projectId)
      if (list) {
        list.push(rule)
      } else {
        grouped.set(rule.projectId, [rule])
      }
    }
    return [...grouped.entries()]
      .map(([projectId, items]) => ({
        projectId,
        name: projectNames.get(projectId) ?? "已删除的项目",
        rules: [...items].sort((a, b) => a.createdAt - b.createdAt),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
  }, [rules, projectNames])

  const remove = async () => {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      const next = await permissionRuleDelete(deleteTarget.id)
      setRules(next)
      toast("info", "权限规则已删除", "下一次同类操作将恢复询问。")
      setDeleteTarget(null)
    } catch (error) {
      toast("danger", "删除失败", error instanceof Error ? error.message : String(error))
    } finally {
      setDeleting(false)
    }
  }

  const total = rules?.length ?? 0

  return (
    <>
      <PanelTitle
        title="权限"
        desc="会话里选择「始终允许（本项目）」后，匹配的请求不再逐次询问。规则按项目隔离，只对关联该项目的会话生效；危险命令始终会询问，不受规则影响。"
      />

      <div className="mb-2 mt-7 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div>
          <h2 className="flex items-center gap-1.5 text-title-sm font-bold text-foreground">
            <ShieldCheck className="size-4 text-muted-foreground" />
            已授权的项目规则
            {rules ? (
              <span className="text-label font-normal text-subtle-foreground">{total} 条</span>
            ) : null}
          </h2>
          <p className="mt-1 text-body-sm text-subtle-foreground">
            同一项目的所有会话共享；规则主体按 ZCode 口径匹配（`:*` 为命令前缀，`*` 为通配）。
          </p>
        </div>
        <Button
          variant="secondary"
          size="xs"
          className="shrink-0"
          onClick={() => {
            setRules(null)
            setFailed(false)
            setReloadKey((key) => key + 1)
          }}
        >
          <RefreshCw className="size-3" />
          刷新
        </Button>
      </div>

      {failed ? (
        <div className="lite flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-6">
          <p className="text-body-sm text-subtle-foreground">权限规则加载失败，请重试。</p>
          <Button
            variant="secondary"
            size="xs"
            onClick={() => {
              setFailed(false)
              setReloadKey((key) => key + 1)
            }}
          >
            <RefreshCw className="size-3" />
            重试
          </Button>
        </div>
      ) : rules === null ? (
        <div className="lite flex items-center gap-2 rounded-xl px-4 py-6 text-body-sm text-subtle-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          正在读取权限规则…
        </div>
      ) : groups.length === 0 ? (
        <div className="lite flex flex-col items-center gap-1.5 rounded-xl px-4 py-10 text-center">
          <ShieldCheck className="size-5 text-subtle-foreground" />
          <p className="text-body-sm font-medium text-muted-foreground">还没有记住任何权限规则</p>
          <p className="text-label leading-relaxed text-subtle-foreground">
            在项目会话的审批卡上选择「始终允许（本项目）」后会出现在这里。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-5 @min-[64rem]:grid-cols-2">
          {groups.map((group) => (
            <section key={group.projectId} className="min-w-0">
              <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <h3 className="text-label font-semibold text-muted-foreground">
                  {group.name}
                  <span className="ml-1.5 font-normal text-subtle-foreground">（{group.rules.length}）</span>
                </h3>
                <span className="truncate text-caption text-subtle-foreground" title={group.projectId}>
                  {projectNames.has(group.projectId) ? group.projectId : "项目已删除，可清理"}
                </span>
              </div>
              <div className="lite overflow-hidden rounded-xl">
                {group.rules.map((rule, index) => {
                  const meta = toolMeta(rule.tool)
                  return (
                    <div
                      key={rule.id}
                      className={
                        index > 0
                          ? "flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-border px-5 py-3.5"
                          : "flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-3.5"
                      }
                    >
                      <div className="min-w-[12rem] flex-1">
                        <p className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={meta.variant}>{meta.label}</Badge>
                          <span className="text-body-sm font-semibold text-foreground">
                            {rule.label || rule.tool}
                          </span>
                        </p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-label text-subtle-foreground">
                          <code className="rounded bg-muted px-1 py-0.5 font-mono text-caption text-muted-foreground">
                            {rule.ruleContent ?? "整个工具"}
                          </code>
                          {formatCreatedAt(rule.createdAt) ? (
                            <span>{formatCreatedAt(rule.createdAt)} 授权</span>
                          ) : null}
                        </p>
                      </div>
                      <Button
                        variant="ghost"
                        size="xs"
                        className="shrink-0 text-status-danger hover:text-status-danger"
                        onClick={() => setDeleteTarget(rule)}
                        aria-label={`删除权限规则 ${rule.label || rule.tool}`}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  )
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      <p className="mt-4 text-body-xs leading-relaxed text-subtle-foreground">
        规则匹配口径：「命令前缀」只放行同一命令族（如 `git status:*` 不会允许 `git commit`）；
        「写入文件」按目录前缀生效。危险命令（删除 / 推送 / 提权 / 全局安装 / 关机等）永远不会
        被规则放行；删除规则后从下一次审批起恢复询问。
      </p>

      {deleteTarget ? (
        <ConfirmDialog
          title="删除权限规则"
          message={`删除后，匹配「${deleteTarget.label || deleteTarget.tool}」的请求会恢复逐次询问。`}
          confirmLabel={deleting ? "删除中…" : "删除规则"}
          onConfirm={() => void remove()}
          onClose={() => {
            if (!deleting) {
              setDeleteTarget(null)
            }
          }}
        />
      ) : null}
    </>
  )
}
