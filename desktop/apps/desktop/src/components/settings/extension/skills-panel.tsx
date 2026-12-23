import { useRef, useState } from "react"
import { cn } from "cn"
import {
  AlertTriangle,
  Eye,
  FileArchive,
  FileJson,
  FileText,
  Info,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  Upload,
} from "lucide-react"

import { useToast } from "@/components/toast"
import {
  PopoverSelect,
  type PopoverSelectOption,
} from "@/components/popover-select"
import { Button } from "@workspace/ui/components/button"
import { Badge } from "@workspace/ui/components/badge"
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
import { Input } from "@workspace/ui/components/input"
import { Switch } from "@workspace/ui/components/switch"
import { Textarea } from "@workspace/ui/components/textarea"
import { parseMcpConfig, toMcpToolMeta } from "@/lib/extensions-data"
import { mcpSyncTools, pickSkillZip, skillDelete } from "@/lib/tauri"
import { mcpServerTarget } from "@/lib/types"
import type {
  McpImportEntry,
  McpServer,
  McpToolMeta,
  McpTransport,
  Skill,
} from "@/lib/types"
import { PanelTitle } from "../settings-page"
import { nextExtensionId, nowStamp, useLocalList } from "./extension-panel"

/** 技能页：技能（仅手动导入：SKILL.md / zip 技能包 + 管理）与外部 MCP（接入外部 MCP 服务器并同步其工具） */
export function SkillsPanel() {
  const [subTab, setSubTab] = useState<"skill" | "mcp">("skill")

  return (
    <>
      <PanelTitle
        title="技能"
        desc="管理 Agent 技能，并以接入的方式引入外部 MCP 服务器，让会话能够调用其提供的工具。"
      />

      {/* 子页签：技能 / MCP */}
      <div className="mb-4 flex w-fit items-center gap-0.5 rounded-full border border-border bg-surface-tint p-0.5">
        {(
          [
            { id: "skill", label: "技能" },
            { id: "mcp", label: "MCP" },
          ] as const
        ).map((item) => {
          const active = subTab === item.id
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={active}
              onClick={() => setSubTab(item.id)}
              className={cn(
                "flex h-7 cursor-pointer items-center rounded-full px-3 text-label font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "bg-surface-selected text-text-1"
                  : "text-text-3 hover:text-text-2"
              )}
            >
              {item.label}
            </button>
          )
        })}
      </div>

      {subTab === "skill" ? <SkillSection /> : <McpSection />}
    </>
  )
}

/* ============ SKILL ============ */

/** 来源标签；技能广场已下线，存量 hub 数据查不到标签时兜底「导入技能」 */
const SOURCE_LABELS: Record<string, string> = {
  "local-md": "本地 SKILL.md",
  "local-zip": "本地技能包",
}

/** 解析 SKILL.md 的 frontmatter（name / description；缺失时回退文件名） */
function parseSkillMd(
  text: string,
  fileName: string
): { name: string; description: string } {
  const segments = text.split("---")
  if (segments.length >= 3) {
    const frontmatter = segments[1]
    const nameLine = frontmatter.split("\n").find((line) => line.startsWith("name:"))
    const descLine = frontmatter
      .split("\n")
      .find((line) => line.startsWith("description:"))
    if (nameLine || descLine) {
      return {
        name: nameLine?.slice(5).trim() || fileName.replace(/\.md$/i, ""),
        description: descLine?.slice(12).trim() ?? "",
      }
    }
  }
  return { name: fileName.replace(/\.md$/i, ""), description: "" }
}

function SkillSection() {
  const { toast } = useToast()
  const [skills, setSkills] = useLocalList<Skill>("fangcun-skills")
  const [viewSkill, setViewSkill] = useState<Skill | null>(null)
  const [editTarget, setEditTarget] = useState<Skill | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Skill | null>(null)
  const mdInputRef = useRef<HTMLInputElement>(null)

  const handlePickMd = async (file: File | undefined) => {
    if (!file) {
      return
    }
    const text = await file.text()
    const { name, description } = parseSkillMd(text, file.name)
    const skill: Skill = {
      id: nextExtensionId("skill"),
      name,
      description,
      source: "local-md",
      content: text,
      enabled: true,
      installedAt: nowStamp(),
    }
    setSkills((current) => [...current, skill])
    toast("success", "技能已导入", `「${name}」已从 SKILL.md 导入`)
  }

  /** 导入 zip 技能包：原生选包 → 后端解出 SKILL.md 并全量解包（A-28）→
   *  存为与 .md 上传同构的可用技能（id 先由前端生成，附件目录按同一 id 落盘） */
  const handlePickZip = async () => {
    try {
      const id = nextExtensionId("skill")
      const picked = await pickSkillZip(id)
      if (!picked) {
        return
      }
      const skill: Skill = {
        id,
        name: picked.name,
        description: picked.description,
        source: "local-zip",
        content: picked.content,
        fileName: picked.fileName,
        attachments: picked.extractedFiles,
        enabled: true,
        installedAt: nowStamp(),
      }
      setSkills((current) => [...current, skill])
      toast(
        "success",
        "技能包已导入",
        `「${picked.name}」已从 ${picked.fileName} 解出 SKILL.md 与 ${Math.max(picked.extractedFiles - 1, 0)} 个附件`
      )
    } catch (error) {
      toast("danger", "导入技能包失败", String((error as Error).message ?? error))
    }
  }

  const remove = (skill: Skill) => {
    setSkills((current) => current.filter((item) => item.id !== skill.id))
    // 技能包附件目录清理（A-28；失败不阻塞删除——目录孤儿不影响使用）
    void skillDelete(skill.id).catch(() => {})
    toast("info", "技能已删除", `「${skill.name}」已移除`)
  }

  return (
    <div className="flex flex-col gap-5">
      {/* 手动导入 + 已安装列表 */}
      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h2 className="text-title-sm font-semibold text-text-1">
            已安装技能（{skills.length}）
          </h2>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <input
              ref={mdInputRef}
              type="file"
              accept=".md,text/markdown"
              className="hidden"
              onChange={(event) => {
                void handlePickMd(event.target.files?.[0])
                event.target.value = ""
              }}
            />
            <Button variant="secondary" size="xs" onClick={() => mdInputRef.current?.click()}>
              <Upload className="size-3" />
              上传 SKILL.md
            </Button>
            <Button variant="secondary" size="xs" onClick={handlePickZip}>
              <FileArchive className="size-3" />
              导入技能包（zip）
            </Button>
          </div>
        </div>

        {skills.length === 0 ? (
          <div className="lite flex items-center gap-2 rounded-lg px-3.5 py-3 text-body-sm text-text-3">
            <Info className="size-3.5 shrink-0" />
            暂无已安装技能；请上传 SKILL.md 或导入 zip 技能包。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-1.5 @min-[64rem]:grid-cols-2">
            {skills.map((skill) => (
              <div
                key={skill.id}
                className="lite flex min-h-11 min-w-0 items-center gap-2.5 rounded-lg px-3 py-1.5"
              >
                {skill.source === "local-zip" ? (
                  <FileArchive className="size-4 shrink-0 text-doc-zip" />
                ) : (
                  <FileText className="size-4 shrink-0 text-doc-md" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-body-sm font-semibold text-text-1">
                      {skill.name}
                    </span>
                    <Badge>{SOURCE_LABELS[skill.source] ?? "导入技能"}</Badge>
                    {skill.enabled ? <Badge variant="brand">使用中</Badge> : null}
                  </div>
                  {skill.description ? (
                    <p className="mt-0.5 truncate text-label text-text-3">
                      {skill.description}
                    </p>
                  ) : null}
                </div>
                <Switch
                  checked={skill.enabled}
                  onCheckedChange={(checked) => {
                    setSkills((current) =>
                      current.map((item) =>
                        item.id === skill.id ? { ...item, enabled: checked } : item
                      )
                    )
                  }}
                  aria-label={`${skill.enabled ? "停用" : "启用"}技能 ${skill.name}`}
                />
                <div className="flex shrink-0 items-center gap-0.5">
                  {skill.content ? (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`查看技能 ${skill.name}`}
                      onClick={() => setViewSkill(skill)}
                    >
                      <Eye className="size-3.5" />
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`编辑技能 ${skill.name}`}
                    onClick={() => setEditTarget(skill)}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`删除技能 ${skill.name}`}
                    onClick={() => setDeleteTarget(skill)}
                    className="text-text-3 transition-colors hover:text-status-danger"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 查看 SKILL.md */}
      {viewSkill ? (
        <Dialog open onOpenChange={(open) => !open && setViewSkill(null)}>
          <DialogContent aria-describedby={undefined} className="w-[min(52rem,calc(100vw-2rem))]">
            <DialogHeader>
              <DialogTitle>SKILL.md · {viewSkill.name}</DialogTitle>
              <DialogClose asChild>
                <DialogCloseButton />
              </DialogClose>
            </DialogHeader>
            <DialogBody>
              <pre className="field-surface max-h-[min(60dvh,40rem)] overflow-auto rounded-lg p-3 font-mono text-body-sm leading-relaxed whitespace-pre-wrap text-text-2">
                {viewSkill.content ?? ""}
              </pre>
            </DialogBody>
          </DialogContent>
        </Dialog>
      ) : null}

      {/* 编辑技能 */}
      {editTarget ? (
        <SkillEditDialog
          skill={editTarget}
          onSave={(name, description) => {
            setSkills((current) =>
              current.map((item) =>
                item.id === editTarget.id ? { ...item, name, description } : item
              )
            )
            toast("success", "技能已保存", `「${name}」的信息已更新`)
            setEditTarget(null)
          }}
          onClose={() => setEditTarget(null)}
        />
      ) : null}

      {/* 删除确认 */}
      {deleteTarget ? (
        <Dialog open onOpenChange={(open) => !open && setDeleteTarget(null)}>
          <DialogContent aria-describedby={undefined} className="w-[min(24rem,calc(100vw-2rem))]">
            <DialogHeader>
              <DialogTitle>删除技能</DialogTitle>
              <DialogClose asChild>
                <DialogCloseButton />
              </DialogClose>
            </DialogHeader>
            <DialogBody className="gap-3">
              <p className="text-body-sm leading-relaxed text-text-2">
                确认删除技能「{deleteTarget.name}」？删除后不可恢复。
              </p>
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
                取消
              </Button>
              <Button
                variant="destructive"
                onClick={() => {
                  remove(deleteTarget)
                  setDeleteTarget(null)
                }}
              >
                确认删除
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  )
}

/** 编辑技能信息弹窗 */
function SkillEditDialog({
  skill,
  onSave,
  onClose,
}: {
  skill: Skill
  onSave: (name: string, description: string) => void
  onClose: () => void
}) {
  const [name, setName] = useState(skill.name)
  const [description, setDescription] = useState(skill.description)
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(26rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>编辑技能</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">名称</span>
            <Input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">描述</span>
            <Input
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button disabled={!name.trim()} onClick={() => onSave(name.trim(), description.trim())}>
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* ============ 外部 MCP ============ */

const TRANSPORT_OPTIONS: PopoverSelectOption<McpTransport>[] = [
  { value: "stdio", label: "stdio（本机启动外部服务）" },
  { value: "sse", label: "SSE（远程端点）" },
  { value: "http", label: "HTTP（远程端点）" },
]

const TRANSPORT_LABELS: Record<McpTransport, string> = {
  stdio: "stdio",
  sse: "SSE",
  http: "HTTP",
}

/** 接入外部 MCP 的三步说明 */
const MCP_STEPS = [
  { title: "填写接入信息", desc: "外部服务提供的端点地址，或在本机启动它的命令。" },
  { title: "同步工具列表", desc: "连接后读取该服务暴露的工具及其入参。" },
  { title: "会话中调用", desc: "已启用的服务器，其工具可被会话直接调用。" },
]

function McpSection() {
  const { toast } = useToast()
  const [servers, setServers] = useLocalList<McpServer>("fangcun-mcp-servers")
  const [dialog, setDialog] = useState<
    { mode: "create" } | { mode: "edit"; server: McpServer } | null
  >(null)
  const [detail, setDetail] = useState<McpServer | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<McpServer | null>(null)
  const [syncingIds, setSyncingIds] = useState<string[]>([])
  const [importOpen, setImportOpen] = useState(false)

  /** 同步工具列表（A-01 真实握手）：后端 initialize → tools/list，失败给分类诊断 */
  const syncTools = (server: McpServer) => {
    if (syncingIds.includes(server.id)) {
      return
    }
    setSyncingIds((current) => [...current, server.id])
    void mcpSyncTools(server)
      .then((result) => {
        const tools = result.tools.map(toMcpToolMeta)
        const syncedAt = result.syncedAt || nowStamp()
        setServers((current) =>
          current.map((item) =>
            item.id === server.id ? { ...item, tools, syncedAt } : item
          )
        )
        setDetail((current) =>
          current?.id === server.id ? { ...current, tools, syncedAt } : current
        )
        toast("success", "工具列表已同步", `「${server.name}」提供 ${tools.length} 个工具`)
      })
      .catch((error: unknown) => {
        toast(
          "danger",
          "MCP 同步失败",
          error instanceof Error ? error.message : "无法与该服务器握手"
        )
      })
      .finally(() => {
        setSyncingIds((current) => current.filter((id) => id !== server.id))
      })
  }

  /** 批量接入（来自导入配置）：登记后逐个连接并同步工具列表 */
  const importServers = (entries: McpImportEntry[]) => {
    const created: McpServer[] = entries.map((entry): McpServer => ({
      ...entry,
      id: nextExtensionId("mcp"),
      enabled: true,
      tools: [],
    }))
    setServers((current) => [...current, ...created])
    setImportOpen(false)
    toast("success", `已接入 ${created.length} 个 MCP 服务器`, "正在连接并同步工具列表…")
    created.forEach(syncTools)
  }

  const remove = (server: McpServer) => {
    setServers((current) => current.filter((item) => item.id !== server.id))
    toast("info", "已移除 MCP 服务器", `已断开与「${server.name}」的连接`)
  }

  return (
    <div className="flex flex-col gap-3">
      {/* 接入说明：三步（窄容器降级为纵向排列，避免每列挤成竖条） */}
      <div className="lite @container grid grid-cols-1 gap-y-0 divide-y divide-border rounded-xl @min-[36rem]:grid-cols-3 @min-[36rem]:gap-y-0 @min-[36rem]:divide-x @min-[36rem]:divide-y-0">
        {MCP_STEPS.map((step, index) => (
          <div key={step.title} className="flex flex-col gap-1 px-3.5 py-3">
            <span className="flex items-center gap-1.5 text-body-sm font-semibold text-text-1">
              <span className="grid size-4 shrink-0 place-items-center rounded-full bg-accent-fill text-caption font-semibold text-on-accent">
                {index + 1}
              </span>
              {step.title}
            </span>
            <p className="text-caption leading-relaxed text-text-3">
              {step.desc}
            </p>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 className="text-title-sm font-semibold text-text-1">
          已接入的服务器（{servers.length}）
        </h2>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="secondary" size="sm" onClick={() => setImportOpen(true)}>
            <FileJson className="size-4" />
            导入配置
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setDialog({ mode: "create" })}
          >
            <Plus className="size-4" />
            接入 MCP 服务器
          </Button>
        </div>
      </div>

      {servers.length === 0 ? (
        <div className="lite flex flex-col items-center justify-center gap-1.5 rounded-xl px-4 py-10 text-center">
          <Server className="size-5 shrink-0 text-text-3" />
          <p className="text-body-sm text-text-3">暂未接入外部 MCP 服务器。</p>
          <p className="text-caption leading-relaxed text-text-3">
            点击「接入 MCP 服务器」填入外部服务提供的地址或启动命令，或通过「导入配置」批量接入。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-1.5 @min-[64rem]:grid-cols-2">
          {servers.map((server) => {
            const syncing = syncingIds.includes(server.id)
            return (
              <div
                key={server.id}
                className="lite flex min-h-11 min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-3 py-1.5 transition-colors hover:bg-surface-hover"
                onClick={() => setDetail(server)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    setDetail(server)
                  }
                }}
                role="button"
                tabIndex={0}
              >
                <Server className="size-4 shrink-0 text-accent" />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-body-sm font-semibold text-text-1">
                      {server.name}
                    </span>
                    <Badge>{TRANSPORT_LABELS[server.transport]}</Badge>
                    {server.tools.length > 0 ? (
                      <Badge variant="brand">{server.tools.length} 个工具</Badge>
                    ) : (
                      <Badge>未同步</Badge>
                    )}
                  </div>
                  <p className="mt-0.5 truncate font-mono text-label text-text-3">
                    {mcpServerTarget(server)}
                  </p>
                </div>
                <div
                  className="flex shrink-0 items-center gap-0.5"
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                  role="presentation"
                >
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`同步工具 ${server.name}`}
                    title="同步工具列表"
                    disabled={syncing}
                    onClick={() => syncTools(server)}
                  >
                    {syncing ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="size-3.5" />
                    )}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`编辑 MCP ${server.name}`}
                    onClick={() => setDialog({ mode: "edit", server })}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`移除 MCP ${server.name}`}
                    onClick={() => setDeleteTarget(server)}
                    className="text-text-3 transition-colors hover:text-status-danger"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
                <Switch
                  checked={server.enabled}
                  onCheckedChange={(checked) => {
                    setServers((current) =>
                      current.map((item) =>
                        item.id === server.id ? { ...item, enabled: checked } : item
                      )
                    )
                  }}
                  onClick={(event) => event.stopPropagation()}
                  aria-label={`${server.enabled ? "停用" : "启用"} MCP ${server.name}`}
                />
              </div>
            )
          })}
        </div>
      )}

      {/* 接入 / 编辑弹窗（接入保存后立即连接并同步一次工具列表） */}
      {dialog ? (
        <McpDialog
          mode={dialog.mode}
          server={dialog.mode === "edit" ? dialog.server : null}
          onSave={(draft) => {
            if (dialog.mode === "create") {
              const created: McpServer = {
                ...draft,
                id: nextExtensionId("mcp"),
                tools: [],
              }
              setServers((current) => [...current, created])
              toast("success", "已接入 MCP 服务器", `正在连接「${draft.name}」并同步工具列表…`)
              setDialog(null)
              syncTools(created)
            } else {
              // 连接目标（transport + command/args 或 url）变更时旧工具清单作废，需重连重同步
              const targetChanged = mcpServerTarget(draft) !== mcpServerTarget(dialog.server)
              const updated: McpServer = {
                ...dialog.server,
                ...draft,
                ...(targetChanged ? { tools: [], syncedAt: undefined } : {}),
              }
              setServers((current) =>
                current.map((item) => (item.id === updated.id ? updated : item))
              )
              setDialog(null)
              if (targetChanged) {
                toast("info", "连接信息已更新", `正在重新连接「${draft.name}」并同步工具列表…`)
                syncTools(updated)
              } else {
                toast("success", "接入配置已保存", `「${draft.name}」的连接信息已更新`)
              }
            }
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {/* 详情弹窗：工具列表 */}
      {detail ? (
        <Dialog open onOpenChange={(open) => !open && setDetail(null)}>
          <DialogContent aria-describedby={undefined} className="w-[min(32rem,calc(100vw-2rem))]">
            <DialogHeader>
              <DialogTitle>MCP · {detail.name}</DialogTitle>
              <DialogClose asChild>
                <DialogCloseButton />
              </DialogClose>
            </DialogHeader>
            <DialogBody className="gap-3">
              <div className="lite flex items-center gap-2 rounded-lg px-3 py-2 text-label">
                <Badge>{TRANSPORT_LABELS[detail.transport]}</Badge>
                <span className="min-w-0 flex-1 truncate font-mono text-text-2">
                  {mcpServerTarget(detail)}
                </span>
                <span className="shrink-0 text-text-3">
                  {detail.tools.length > 0
                    ? `${detail.tools.length} 个工具`
                    : "尚未同步工具"}
                </span>
              </div>
              {detail.tools.length === 0 ? (
                <div className="flex items-center gap-2 rounded-lg px-3 py-3 text-body-sm text-text-3">
                  <Info className="size-3.5 shrink-0" />
                  还没有工具列表，先在卡片上点击同步按钮获取。
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {detail.tools.map((tool: McpToolMeta) => (
                    <div key={tool.name} className="lite rounded-lg px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-body-sm font-semibold text-text-1">
                          {tool.name}
                        </span>
                        {tool.readOnly ? (
                          <Badge variant="info">只读</Badge>
                        ) : null}
                      </div>
                      <p className="mt-1 text-caption leading-relaxed text-text-3">
                        {tool.description}
                      </p>
                      {tool.params.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {tool.params.map((param) => (
                            <span
                              key={param}
                              className="rounded-md border border-border px-1.5 py-0.5 font-mono text-caption text-text-2"
                            >
                              {param}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </DialogBody>
            <DialogFooter>
              <Button
                variant="secondary"
                size="xs"
                disabled={syncingIds.includes(detail.id)}
                onClick={() => syncTools(detail)}
              >
                {syncingIds.includes(detail.id) ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <RefreshCw className="size-3" />
                )}
                同步工具列表
              </Button>
              <DialogClose asChild>
                <Button variant="ghost">关闭</Button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {/* 导入配置弹窗（解析 mcpServers JSON 后批量接入） */}
      {importOpen ? (
        <McpImportDialog
          existingNames={new Set(servers.map((server) => server.name))}
          onImport={importServers}
          onClose={() => setImportOpen(false)}
        />
      ) : null}

      {/* 移除确认 */}
      {deleteTarget ? (
        <Dialog open onOpenChange={(open) => !open && setDeleteTarget(null)}>
          <DialogContent aria-describedby={undefined} className="w-[min(24rem,calc(100vw-2rem))]">
            <DialogHeader>
              <DialogTitle>移除 MCP 服务器</DialogTitle>
              <DialogClose asChild>
                <DialogCloseButton />
              </DialogClose>
            </DialogHeader>
            <DialogBody className="gap-3">
              <p className="text-body-sm leading-relaxed text-text-2">
                确认移除「{deleteTarget.name}」？将断开与该外部 MCP
                服务器的连接，已同步的工具不再可供会话调用。
              </p>
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
                取消
              </Button>
              <Button
                variant="destructive"
                onClick={() => {
                  remove(deleteTarget)
                  setDeleteTarget(null)
                }}
              >
                确认移除
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  )
}

/** 导入弹窗的示例配置：同时演示本机进程与远程端点两种接入方式 */
const MCP_IMPORT_SAMPLE = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem"]
    },
    "team-kb": {
      "url": "https://mcp.example.com/mcp"
    }
  }
}`

/**
 * 导入外部 MCP 配置弹窗：粘贴 mcpServers JSON，解析出可接入的服务器后批量接入。
 * 解析在渲染期按输入文本派生（纯函数），同名服务器标记为已接入、不重复添加。
 */
function McpImportDialog({
  existingNames,
  onImport,
  onClose,
}: {
  existingNames: Set<string>
  onImport: (entries: McpImportEntry[]) => void
  onClose: () => void
}) {
  const [text, setText] = useState("")

  const result = parseMcpConfig(text)
  const entries = result.ok ? result.entries : []
  const skipped = result.ok ? result.skipped : 0
  const importError = result.ok ? null : result.error
  const fresh = entries.filter((entry) => !existingNames.has(entry.name))

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(40rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>导入 MCP 配置</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <p className="text-body-sm leading-relaxed text-text-2">
            粘贴外部 MCP 服务的 JSON
            配置（兼容 Claude Desktop、Cursor 等工具的 mcpServers 格式），解析后批量接入。
          </p>
          <Textarea
            autoFocus
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={MCP_IMPORT_SAMPLE}
            spellCheck={false}
            aria-label="MCP 配置 JSON"
            className="h-48 font-mono text-body-sm"
          />
          <div className="flex items-center justify-between gap-3">
            <Button variant="ghost" size="xs" onClick={() => setText(MCP_IMPORT_SAMPLE)}>
              填入示例
            </Button>
            <span className="text-body-sm text-text-3">
              {text.trim() ? `识别到 ${entries.length} 个服务器` : "尚未填写配置"}
            </span>
          </div>

          {importError ? (
            <div className="flex items-start gap-2 rounded-lg border border-status-danger/35 bg-status-danger/8 px-3.5 py-3">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-danger" />
              <span className="text-body-sm leading-relaxed text-text-2">
                配置不是合法的 JSON：{importError}
              </span>
            </div>
          ) : null}

          {!importError && text.trim() && entries.length === 0 ? (
            <div className="lite flex items-center gap-2 rounded-lg px-3.5 py-3 text-body-sm text-text-3">
              <Info className="size-3.5 shrink-0" />
              未识别到可接入的服务器：每个条目需要 command（本机进程）或 url（远程端点）。
            </div>
          ) : null}

          {entries.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {entries.map((entry) => (
                <div key={entry.name} className="lite flex items-center gap-2 rounded-lg px-3 py-2">
                  <span className="shrink-0 text-body-sm font-semibold text-text-1">
                    {entry.name}
                  </span>
                  <Badge>{TRANSPORT_LABELS[entry.transport]}</Badge>
                  <span className="min-w-0 flex-1 truncate font-mono text-label text-text-3">
                    {mcpServerTarget(entry)}
                  </span>
                  {existingNames.has(entry.name) ? <Badge>已接入</Badge> : null}
                </div>
              ))}
              {skipped > 0 ? (
                <p className="text-label text-text-3">
                  另有 {skipped} 个条目缺少启动命令或服务地址，已跳过。
                </p>
              ) : null}
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button disabled={fresh.length === 0} onClick={() => onImport(fresh)}>
            接入{fresh.length > 0 ? ` ${fresh.length} 个服务器` : ""}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 接入 / 编辑弹窗的保存草稿：与后端 McpServerConfig 的结构化字段对齐 */
type McpDraft = {
  name: string
  transport: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  enabled: boolean
}

/**
 * 接入 / 编辑外部 MCP 服务器弹窗。
 * stdio：命令须为单个可执行文件名（参数逐行填写，避免整行空格拆分歧义）；
 * http / sse：端点须为 http(s) 地址。
 */
function McpDialog({
  mode,
  server,
  onSave,
  onClose,
}: {
  mode: "create" | "edit"
  server: McpServer | null
  onSave: (draft: McpDraft) => void
  onClose: () => void
}) {
  const [name, setName] = useState(server?.name ?? "")
  const [transport, setTransport] = useState<McpTransport>(server?.transport ?? "stdio")
  const [command, setCommand] = useState(server?.command ?? "")
  const [argsText, setArgsText] = useState((server?.args ?? []).join("\n"))
  const [envText, setEnvText] = useState(
    Object.entries(server?.env ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join("\n")
  )
  const [url, setUrl] = useState(server?.url ?? "")
  const [enabled, setEnabled] = useState(server?.enabled ?? true)

  const commandTrimmed = command.trim()
  // 与后端 client.rs 的校验对齐：单个 token、不含空白（参数走 args 列表）
  const commandValid = commandTrimmed.length > 0 && !/\s/.test(commandTrimmed)
  const urlValid = /^https?:\/\//i.test(url.trim())
  const targetValid = transport === "stdio" ? commandValid : urlValid

  /** 参数：每行一个（直传给子进程 argv，不经 shell 拆分） */
  const args = argsText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  /** 环境变量：KEY=VALUE 每行一个 */
  const env: Record<string, string> = {}
  for (const line of envText.split(/\r?\n/)) {
    const eq = line.indexOf("=")
    if (eq > 0) {
      env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(38rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>
            {mode === "create" ? "接入 MCP 服务器" : "编辑 MCP 服务器"}
          </DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          {mode === "create" ? (
            <p className="text-body-sm leading-relaxed text-text-3">
              填写外部 MCP
              服务提供的连接信息，保存后自动连接并同步其工具列表。
            </p>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">名称</span>
            <Input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="如：团队知识库"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">连接方式</span>
            <PopoverSelect
              value={transport}
              options={TRANSPORT_OPTIONS}
              onChange={setTransport}
              className="w-full"
              triggerClassName="h-9 w-full"
            />
          </div>
          {transport === "stdio" ? (
            <>
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">启动命令</span>
                <Input
                  value={command}
                  onChange={(event) => setCommand(event.target.value)}
                  placeholder="如：npx、uvx 或 node"
                  className="h-9 rounded-lg font-mono text-body-sm"
                />
                <span className="text-label leading-relaxed text-text-3">
                  只填可执行文件本身，在本机启动外部 MCP 服务进程；参数填到下面。
                </span>
                {commandTrimmed && !commandValid ? (
                  <span className="text-label text-status-danger">
                    命令不能含空格，请把参数逐行填到「命令参数」。
                  </span>
                ) : null}
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">命令参数</span>
                <Textarea
                  value={argsText}
                  onChange={(event) => setArgsText(event.target.value)}
                  rows={3}
                  placeholder={"-y\n@modelcontextprotocol/server-filesystem\nD:\\shared-docs"}
                  className="min-h-0 rounded-lg font-mono text-body-sm"
                />
                <span className="text-label leading-relaxed text-text-3">
                  每行一个参数，直传给进程（不经 shell 拆分）。
                </span>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">
                  环境变量（可选）
                </span>
                <Textarea
                  value={envText}
                  onChange={(event) => setEnvText(event.target.value)}
                  rows={2}
                  placeholder={"API_KEY=..."}
                  className="min-h-0 rounded-lg font-mono text-body-sm"
                />
                <span className="text-label leading-relaxed text-text-3">
                  每行 KEY=VALUE，附加给子进程环境。
                </span>
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-1.5">
              <span className="text-body-sm font-semibold text-text-2">服务地址</span>
              <Input
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://mcp.example.com/mcp"
                className="h-9 rounded-lg font-mono text-body-sm"
              />
              <span className="text-label leading-relaxed text-text-3">
                外部 MCP 服务提供的端点地址，须为 http(s) 地址。
              </span>
              {url.trim() && !urlValid ? (
                <span className="text-label text-status-danger">
                  端点必须为 http(s) 地址
                </span>
              ) : null}
            </div>
          )}
          <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
            <span className="text-body-sm font-semibold text-text-1">
              接入后启用
            </span>
            <Switch
              checked={enabled}
              onCheckedChange={setEnabled}
              aria-label="接入后启用"
            />
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            disabled={!name.trim() || !targetValid}
            onClick={() =>
              onSave(
                transport === "stdio"
                  ? {
                      name: name.trim(),
                      transport,
                      command: commandTrimmed,
                      ...(args.length > 0 ? { args } : {}),
                      ...(Object.keys(env).length > 0 ? { env } : {}),
                      url: undefined,
                      enabled,
                    }
                  : {
                      name: name.trim(),
                      transport,
                      url: url.trim(),
                      command: undefined,
                      args: undefined,
                      env: undefined,
                      enabled,
                    }
              )
            }
          >
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
