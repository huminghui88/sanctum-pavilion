import { useRef, useState } from "react"
import { cn } from "cn"
import {
  AlertTriangle,
  Check,
  CloudDownload,
  Eye,
  FileArchive,
  FileJson,
  FileText,
  Info,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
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
import { deriveMcpTools, HUB_SKILLS, parseMcpConfig } from "@/lib/extensions-data"
import type {
  HubSkill,
  McpImportEntry,
  McpServer,
  McpToolMeta,
  McpTransport,
  Skill,
} from "@/lib/types"
import { PanelTitle } from "../settings-page"
import { nextExtensionId, nowStamp, useLocalList } from "./extension-panel"

/** 技能页：技能（技能广场 / 本地上传 / 管理）与外部 MCP（接入外部 MCP 服务器并同步其工具） */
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

const SOURCE_LABELS: Record<Skill["source"], string> = {
  hub: "技能广场",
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
  const [keyword, setKeyword] = useState("")
  const [viewSkill, setViewSkill] = useState<Skill | null>(null)
  const [editTarget, setEditTarget] = useState<Skill | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Skill | null>(null)
  const mdInputRef = useRef<HTMLInputElement>(null)
  const zipInputRef = useRef<HTMLInputElement>(null)

  const lowered = keyword.trim().toLowerCase()
  const hubMatches = HUB_SKILLS.filter(
    (hub) =>
      !lowered ||
      hub.name.toLowerCase().includes(lowered) ||
      hub.description.toLowerCase().includes(lowered)
  )
  const installedHubIds = new Set(
    skills.filter((skill) => skill.source === "hub").map((skill) => skill.hubId)
  )

  const installFromHub = (hub: HubSkill) => {
    const skill: Skill = {
      id: nextExtensionId("skill"),
      name: hub.name,
      description: hub.description,
      source: "hub",
      content: hub.content,
      hubId: hub.id,
      enabled: true,
      installedAt: nowStamp(),
    }
    setSkills((current) => [...current, skill])
    toast("success", "技能已下载", `「${hub.name}」已加入本地技能`)
  }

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

  const handlePickZip = (file: File | undefined) => {
    if (!file) {
      return
    }
    const name = file.name.replace(/\.zip$/i, "")
    const skill: Skill = {
      id: nextExtensionId("skill"),
      name,
      description: "本地技能包（原型阶段登记文件，不解压）",
      source: "local-zip",
      fileName: file.name,
      enabled: true,
      installedAt: nowStamp(),
    }
    setSkills((current) => [...current, skill])
    toast("success", "技能包已登记", `「${file.name}」已加入本地技能`)
  }

  const remove = (skill: Skill) => {
    setSkills((current) => current.filter((item) => item.id !== skill.id))
    toast("info", "技能已删除", `「${skill.name}」已移除`)
  }

  return (
    <div className="flex flex-col gap-5">
      {/* 技能广场（Hub 搜索 + 下载） */}
      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h2 className="text-title-sm font-semibold text-text-1">
            技能广场
          </h2>
          <div className="field-surface flex h-8 w-56 max-w-full items-center gap-1.5 rounded-full px-3">
            <Search className="size-3.5 shrink-0 text-text-3" />
            <input
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="搜索技能…"
              aria-label="搜索技能广场"
              className="min-w-0 flex-1 border-none bg-transparent text-label text-text-1 outline-none placeholder:text-text-3"
            />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {hubMatches.length === 0 ? (
            <p className="col-span-2 py-4 text-center text-body-sm text-text-3">
              未找到匹配的技能。
            </p>
          ) : (
            hubMatches.map((hub) => {
              const installed = installedHubIds.has(hub.id)
              return (
                <div key={hub.id} className="lite flex flex-col gap-1.5 rounded-xl p-3">
                  <div className="flex items-center gap-1.5">
                    <CloudDownload className="size-3.5 shrink-0 text-accent" />
                    <p className="min-w-0 flex-1 truncate text-body-sm font-semibold text-text-1">
                      {hub.name}
                    </p>
                    <span className="shrink-0 text-caption text-text-3">
                      {hub.author}
                    </span>
                  </div>
                  <p className="line-clamp-2 text-caption leading-relaxed text-text-3">
                    {hub.description}
                  </p>
                  <div className="flex justify-end">
                    {installed ? (
                      <span className="flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-caption font-semibold text-status-success">
                        <Check className="size-3" />
                        已安装
                      </span>
                    ) : (
                      <Button variant="secondary" size="xs" onClick={() => installFromHub(hub)}>
                        <CloudDownload className="size-3" />
                        下载
                      </Button>
                    )}
                  </div>
                </div>
              )
            })
          )}
        </div>
      </section>

      {/* 本地导入 + 已安装列表 */}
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
            <input
              ref={zipInputRef}
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              onChange={(event) => {
                handlePickZip(event.target.files?.[0])
                event.target.value = ""
              }}
            />
            <Button variant="secondary" size="xs" onClick={() => mdInputRef.current?.click()}>
              <Upload className="size-3" />
              上传 SKILL.md
            </Button>
            <Button variant="secondary" size="xs" onClick={() => zipInputRef.current?.click()}>
              <FileArchive className="size-3" />
              上传技能包（zip）
            </Button>
          </div>
        </div>

        {skills.length === 0 ? (
          <div className="lite flex items-center gap-2 rounded-lg px-3.5 py-3 text-body-sm text-text-3">
            <Info className="size-3.5 shrink-0" />
            暂无已安装技能；可从技能广场下载，或上传 SKILL.md / zip 技能包。
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {skills.map((skill) => (
              <div
                key={skill.id}
                className="lite flex min-h-11 items-center gap-2.5 rounded-lg px-3 py-1.5"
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
                    <Badge>{SOURCE_LABELS[skill.source]}</Badge>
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
          <DialogContent aria-describedby={undefined} className="w-[min(36rem,calc(100vw-2rem))]">
            <DialogHeader>
              <DialogTitle>SKILL.md · {viewSkill.name}</DialogTitle>
              <DialogClose asChild>
                <DialogCloseButton />
              </DialogClose>
            </DialogHeader>
            <DialogBody>
              <pre className="field-surface max-h-[24rem] overflow-auto rounded-lg p-3 font-mono text-body-sm leading-relaxed whitespace-pre-wrap text-text-2">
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
  { title: "会话中调用", desc: "已启用的服务器，其工具可被会话与专家直接调用。" },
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

  /** 同步工具列表（原型：确定性推导演示数据；Tauri 阶段替换为真实 MCP 握手） */
  const syncTools = (server: McpServer) => {
    setSyncingIds((current) =>
      current.includes(server.id) ? current : [...current, server.id]
    )
    setTimeout(() => {
      const tools = deriveMcpTools({ name: server.name, endpoint: server.endpoint })
      const syncedAt = nowStamp()
      setServers((current) =>
        current.map((item) =>
          item.id === server.id ? { ...item, tools, syncedAt } : item
        )
      )
      setSyncingIds((current) => current.filter((id) => id !== server.id))
      if (detail?.id === server.id) {
        setDetail((current) => (current ? { ...current, tools, syncedAt } : current))
      }
      toast("success", "工具列表已同步", `「${server.name}」提供 ${tools.length} 个工具`)
    }, 700)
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
        <div className="flex flex-col gap-1.5">
          {servers.map((server) => {
            const syncing = syncingIds.includes(server.id)
            return (
              <div
                key={server.id}
                className="lite flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg px-3 py-1.5 transition-colors hover:bg-surface-hover"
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
                    {server.endpoint}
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
              setServers((current) =>
                current.map((item) =>
                  item.id === dialog.server.id ? { ...item, ...draft } : item
                )
              )
              toast("success", "接入配置已保存", `「${draft.name}」的连接信息已更新`)
              setDialog(null)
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
                  {detail.endpoint}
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
      <DialogContent aria-describedby={undefined} className="w-[min(34rem,calc(100vw-2rem))]">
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
                    {entry.endpoint}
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

/** 接入 / 编辑外部 MCP 服务器弹窗 */
function McpDialog({
  mode,
  server,
  onSave,
  onClose,
}: {
  mode: "create" | "edit"
  server: McpServer | null
  onSave: (draft: { name: string; transport: McpTransport; endpoint: string; enabled: boolean }) => void
  onClose: () => void
}) {
  const [name, setName] = useState(server?.name ?? "")
  const [transport, setTransport] = useState<McpTransport>(server?.transport ?? "stdio")
  const [endpoint, setEndpoint] = useState(server?.endpoint ?? "")
  const [enabled, setEnabled] = useState(server?.enabled ?? true)

  const endpointValid =
    transport === "stdio"
      ? endpoint.trim().length > 0
      : /^https?:\/\//i.test(endpoint.trim())

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(30rem,calc(100vw-2rem))]">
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
          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">
              {transport === "stdio" ? "启动命令" : "服务地址"}
            </span>
            <Input
              value={endpoint}
              onChange={(event) => setEndpoint(event.target.value)}
              placeholder={
                transport === "stdio"
                  ? "如：npx -y @modelcontextprotocol/server-postgres"
                  : "https://mcp.example.com/mcp"
              }
              className="h-9 rounded-lg font-mono text-body-sm"
            />
            <span className="text-label leading-relaxed text-text-3">
              {transport === "stdio"
                ? "在本机启动外部 MCP 服务进程（如由 npx / uvx 拉起）。"
                : "外部 MCP 服务提供的端点地址，须为 http(s) 地址。"}
            </span>
            {transport !== "stdio" && endpoint.trim() && !endpointValid ? (
              <span className="text-label text-status-danger">
                端点必须为 http(s) 地址
              </span>
            ) : null}
          </div>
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
            disabled={!name.trim() || !endpointValid}
            onClick={() =>
              onSave({ name: name.trim(), transport, endpoint: endpoint.trim(), enabled })
            }
          >
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
