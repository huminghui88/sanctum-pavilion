import { useEffect, useState } from "react"
import { cn } from "cn"
import { Globe, Pencil, Plus, RefreshCw, RotateCcw, Search, Trash2 } from "lucide-react"

import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Switch } from "@workspace/ui/components/switch"
import { useLocalStateWith, nextId } from "@/lib/local-store"
import { useToast } from "@/components/toast"
import { webEngines } from "@/lib/tauri"
import { ConfirmDialog } from "../knowledge/shared"
import { WebEngineDialog, type WebEngineDraft } from "./web-engine-dialog"
import {
  DEFAULT_WEB_ENGINE_STORE,
  DEFAULT_WEB_TOOLS_SETTINGS,
  MAX_CUSTOM_WEB_ENGINES,
  WEB_ENGINE_STORE_VERSION,
  WEB_TOOLS_VERSION,
  validateWebCustomEngine,
  validateWebEngineUrl,
  type WebCustomEngine,
  type WebEngineGroup,
  type WebEngineInfo,
  type WebEnginePatch,
  type WebEngineStore,
  type WebToolsSettings,
} from "@/lib/types"
import { GroupTitle, PanelTitle } from "../settings-page"

/** 旧配置迁移：无 version 视为 B-10 旧结构（enabled 默认 true 是面板自动落库），
 *  一次性重置为关闭；v2 只接受布尔引擎开关，其余字段忽略。 */
function loadWebSettings(stored: unknown): WebToolsSettings {
  if (!stored || typeof stored !== "object") {
    return DEFAULT_WEB_TOOLS_SETTINGS
  }
  const obj = stored as Record<string, unknown>
  if (obj.version !== WEB_TOOLS_VERSION) {
    return DEFAULT_WEB_TOOLS_SETTINGS
  }
  const engines: Record<string, boolean> = {}
  if (obj.engines && typeof obj.engines === "object") {
    for (const [id, value] of Object.entries(obj.engines as Record<string, unknown>)) {
      if (typeof value === "boolean") {
        engines[id] = value
      }
    }
  }
  return { version: WEB_TOOLS_VERSION, enabled: obj.enabled === true, engines }
}

/** 引擎维护存储迁移（kv fangcun-web-engine-store）：版本不符回出厂（目录 = 全内置）；
 *  逐条校验、非法条目跳过——与后端 parse_engine_store 同口径。 */
function loadEngineStore(stored: unknown): WebEngineStore {
  if (!stored || typeof stored !== "object") {
    return DEFAULT_WEB_ENGINE_STORE
  }
  const obj = stored as Record<string, unknown>
  if (obj.version !== WEB_ENGINE_STORE_VERSION) {
    return DEFAULT_WEB_ENGINE_STORE
  }
  const deleted = Array.isArray(obj.deleted)
    ? obj.deleted.filter((id): id is string => typeof id === "string")
    : []
  const overrides: Record<string, WebEnginePatch> = {}
  if (obj.overrides && typeof obj.overrides === "object") {
    for (const [id, patch] of Object.entries(obj.overrides as Record<string, unknown>)) {
      if (!patch || typeof patch !== "object") continue
      const source = patch as Record<string, unknown>
      const entry: WebEnginePatch = {}
      if (typeof source.name === "string" && source.name.trim()) {
        entry.name = source.name.trim()
      }
      if (source.group === "cn" || source.group === "global" || source.group === "vertical") {
        entry.group = source.group
      }
      // URL 是安全边界：校验不过则忽略该字段（后端同口径回退出厂 URL）
      if (typeof source.url === "string" && source.url.trim() && !validateWebEngineUrl(source.url)) {
        entry.url = source.url.trim()
      }
      if (typeof source.note === "string" && source.note.trim()) {
        entry.note = source.note.trim()
      }
      if (source.access === "direct" || source.access === "intl") {
        entry.access = source.access
      }
      if (typeof source.defaultOn === "boolean") {
        entry.defaultOn = source.defaultOn
      }
      if (Object.keys(entry).length > 0) {
        overrides[id] = entry
      }
    }
  }
  const custom: WebCustomEngine[] = []
  if (Array.isArray(obj.custom)) {
    for (const item of obj.custom) {
      if (!item || typeof item !== "object") continue
      const source = item as Record<string, unknown>
      const id = typeof source.id === "string" ? source.id : ""
      const name = typeof source.name === "string" ? source.name : ""
      const url = typeof source.url === "string" ? source.url : ""
      const note = typeof source.note === "string" ? source.note : ""
      // 返回错误文案即整条跳过（后端同口径）
      if (validateWebCustomEngine(id, name, url, note)) continue
      custom.push({
        id,
        name: name.trim(),
        group: source.group === "cn" || source.group === "global" ? source.group : "vertical",
        url,
        note: note.trim(),
        access: source.access === "intl" ? "intl" : "direct",
        defaultOn: source.defaultOn === true,
        createdAt: typeof source.createdAt === "string" ? source.createdAt : "",
      })
      if (custom.length >= MAX_CUSTOM_WEB_ENGINES) break
    }
  }
  return { version: WEB_ENGINE_STORE_VERSION, deleted, overrides, custom }
}

const GROUPS: { id: WebEngineGroup; title: string; desc: string }[] = [
  { id: "cn", title: "国内引擎", desc: "直连可用，中文结果优先" },
  { id: "global", title: "国际引擎", desc: "需可访问国际网络；不可达时该引擎记为失败" },
  { id: "vertical", title: "垂直站点", desc: "默认关闭；适合站内 / 学术检索" },
]

const GROUP_TITLES: Record<WebEngineGroup, string> = {
  cn: "国内引擎",
  global: "国际引擎",
  vertical: "垂直站点",
}

/** 设置页「联网」面板（A-29）：总开关默认关闭，统管 web_fetch 与 web_search；
 *  搜索引擎目录 = 后端出厂表 + 用户维护存储（kv fangcun-web-engine-store）的
 *  合并结果（IPC web_engines），按国内 / 国际 / 垂直分组逐项开关，内置引擎可
 *  编辑 / 物理删除，自定义引擎走锚点兜底解析。配置写 kv，后端每轮轮首现读——
 *  改动对下一轮生效。 */
export function WebPanel() {
  const { toast } = useToast()
  const [settings, setSettings] = useLocalStateWith<WebToolsSettings>(
    "fangcun-web-tools",
    loadWebSettings,
  )
  const [store, setStore] = useLocalStateWith<WebEngineStore>(
    "fangcun-web-engine-store",
    loadEngineStore,
  )
  const [catalog, setCatalog] = useState<WebEngineInfo[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  // 弹窗态：新增 / 编辑（携带当前生效值）/ 删除确认 / 恢复出厂确认
  const [dialog, setDialog] = useState<
    { mode: "create" } | { mode: "edit"; engine: WebEngineInfo } | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<WebEngineInfo | null>(null)
  const [resetOpen, setResetOpen] = useState(false)

  // 目录来自后端合并结果；本地维护存储变化（增删改 / 装载完成）后重新拉取
  useEffect(() => {
    let alive = true
    webEngines()
      .then((list) => {
        if (alive) setCatalog(list)
      })
      .catch(() => {
        if (alive) {
          setFailed(true)
          setCatalog([])
        }
      })
    return () => {
      alive = false
    }
  }, [reloadKey, store])

  const engineOn = (engine: WebEngineInfo) =>
    settings.engines[engine.id] ?? engine.defaultOn

  const setEngine = (id: string, on: boolean) =>
    setSettings((prev) => ({
      ...prev,
      engines: { ...prev.engines, [id]: on },
    }))

  const setAll = (on: boolean) => {
    if (!catalog) return
    setSettings((prev) => ({
      ...prev,
      engines: Object.fromEntries(catalog.map((engine) => [engine.id, on])),
    }))
  }

  /** 同名引擎会让模型的 engines 参数产生歧义，保存前统一拦截 */
  const nameTaken = (name: string, excludeId?: string) =>
    catalog?.some(
      (engine) => engine.name === name.trim() && engine.id !== excludeId,
    ) ?? false

  const createEngine = (draft: WebEngineDraft) => {
    if (store.custom.length >= MAX_CUSTOM_WEB_ENGINES) {
      toast("danger", "添加失败", `自定义引擎最多 ${MAX_CUSTOM_WEB_ENGINES} 个`)
      return
    }
    const name = draft.name.trim()
    if (nameTaken(name)) {
      toast("danger", "名称重复", `已有引擎叫「${name}」，换一个名称便于模型区分`)
      return
    }
    const id = nextId("custom")
    const engine: WebCustomEngine = {
      id,
      name,
      group: draft.group,
      url: draft.url.trim(),
      note: draft.note.trim(),
      access: draft.access,
      defaultOn: draft.defaultOn,
      createdAt: new Date().toISOString(),
    }
    setStore((prev) => ({ ...prev, custom: [...prev.custom, engine] }))
    setDialog(null)
    toast("success", "引擎已添加", `「${name}」已加入${GROUP_TITLES[draft.group]}，下一轮搜索生效`)
  }

  const saveEngine = (engine: WebEngineInfo, draft: WebEngineDraft) => {
    const name = draft.name.trim()
    if (nameTaken(name, engine.id)) {
      toast("danger", "名称重复", `已有引擎叫「${name}」，换一个名称便于模型区分`)
      return
    }
    if (engine.custom) {
      // 自定义引擎：整条更新（保留 createdAt）
      setStore((prev) => ({
        ...prev,
        custom: prev.custom.map((item) =>
          item.id === engine.id
            ? {
                ...item,
                name,
                group: draft.group,
                url: draft.url.trim(),
                note: draft.note.trim(),
                access: draft.access,
                defaultOn: draft.defaultOn,
              }
            : item,
        ),
      }))
    } else {
      // 内置引擎：只把改动的字段写入补丁（未动字段继续跟出厂表升级）
      const patch: WebEnginePatch = {}
      if (name !== engine.name) patch.name = name
      if (draft.group !== engine.group) patch.group = draft.group
      if (draft.url.trim() !== engine.url) patch.url = draft.url.trim()
      if (draft.note.trim() !== engine.note) patch.note = draft.note.trim()
      if (draft.access !== engine.access) patch.access = draft.access
      if (draft.defaultOn !== engine.defaultOn) patch.defaultOn = draft.defaultOn
      if (Object.keys(patch).length === 0) {
        setDialog(null)
        return
      }
      setStore((prev) => ({
        ...prev,
        overrides: { ...prev.overrides, [engine.id]: patch },
      }))
    }
    setDialog(null)
    toast("success", "引擎已保存", `「${name}」的配置已更新，下一轮搜索生效`)
  }

  /** 删除：内置进 deleted（物理移出目录，可经恢复出厂找回）；自定义整条移除。
   *  顺带清理开关残留，避免「全开 / 全关」写出幽灵开关。 */
  const removeEngine = (engine: WebEngineInfo) => {
    setStore((prev) =>
      engine.custom
        ? { ...prev, custom: prev.custom.filter((item) => item.id !== engine.id) }
        : {
            ...prev,
            deleted: prev.deleted.includes(engine.id)
              ? prev.deleted
              : [...prev.deleted, engine.id],
            overrides: Object.fromEntries(
              Object.entries(prev.overrides).filter(([id]) => id !== engine.id),
            ),
          },
    )
    setSettings((prev) => {
      if (!(engine.id in prev.engines)) return prev
      const engines = { ...prev.engines }
      delete engines[engine.id]
      return { ...prev, engines }
    })
    setDeleteTarget(null)
    toast(
      "info",
      "引擎已删除",
      engine.custom
        ? `「${engine.name}」已移除`
        : `「${engine.name}」已移出目录；需要时可用「恢复出厂」找回`,
    )
  }

  /** 恢复出厂：清空引擎维护存储，开关也重置为目录默认（总开关保留） */
  const resetEngines = () => {
    setStore(DEFAULT_WEB_ENGINE_STORE)
    setSettings((prev) => ({ ...prev, engines: {} }))
    setResetOpen(false)
    toast("info", "已恢复出厂默认", "引擎目录回到内置清单，逐项开关已重置")
  }

  const enabledCount = catalog?.filter(engineOn).length ?? 0
  const customCount = store.custom.length
  const modifiedIds = new Set(
    Object.entries(store.overrides)
      .filter(([, patch]) => Object.keys(patch).length > 0)
      .map(([id]) => id),
  )

  return (
    <>
      <PanelTitle
        title="联网"
        desc="统管网页抓取与原生多引擎搜索。总开关默认关闭；开启后模型才能使用联网工具。搜索无需任何 API Key，引擎可逐项开关、手动增删改。"
      />

      <GroupTitle title="联网能力" />
      <div className="lite overflow-hidden rounded-xl">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-4">
          <div className="min-w-[10rem] flex-1">
            <p className="flex items-center gap-1.5 text-body-sm font-semibold text-foreground">
              <Globe className="size-4 text-muted-foreground" />
              启用联网
            </p>
            <p className="mt-1 text-body-sm leading-relaxed text-subtle-foreground">
              开启后模型可抓取网页（web_fetch）并用引擎搜索（web_search）；
              关闭后两个工具都从工具面移除。
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              checked={settings.enabled}
              onCheckedChange={(checked) =>
                setSettings((prev) => ({ ...prev, enabled: checked }))
              }
              aria-label="启用联网"
            />
          </div>
        </div>
      </div>
      <p className="mt-2 text-body-xs leading-relaxed text-subtle-foreground">
        总开关是工具面级管控，不是系统级断网：命令、MCP 与技能脚本仍可能自行访问网络。
        {settings.enabled ? null : " 当前关闭，以下引擎配置暂不生效。"}
      </p>

      <div className="mb-2 mt-7 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div>
          <h2 className="flex items-center gap-1.5 text-title-sm font-bold text-foreground">
            <Search className="size-4 text-muted-foreground" />
            搜索引擎
            {catalog ? (
              <span className="text-label font-normal text-subtle-foreground">
                {enabledCount}/{catalog.length} 启用
                {customCount > 0 ? ` · 自定义 ${customCount}` : null}
              </span>
            ) : null}
          </h2>
          <p className="mt-1 text-body-sm text-subtle-foreground">
            默认组合：必应中国 · 百度 · DuckDuckGo（关闭后自动顺延）；单次最多 4 个。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="secondary"
            size="xs"
            disabled={
              !catalog?.length ||
              (customCount === 0 && store.deleted.length === 0 && modifiedIds.size === 0)
            }
            onClick={() => setResetOpen(true)}
          >
            <RotateCcw className="size-3" />
            恢复出厂
          </Button>
          <Button
            variant="secondary"
            size="xs"
            disabled={!settings.enabled || !catalog?.length}
            onClick={() => setAll(true)}
          >
            全开
          </Button>
          <Button
            variant="secondary"
            size="xs"
            disabled={!settings.enabled || !catalog?.length}
            onClick={() => setAll(false)}
          >
            全关
          </Button>
          <Button size="xs" onClick={() => setDialog({ mode: "create" })}>
            <Plus className="size-3" />
            新增引擎
          </Button>
        </div>
      </div>

      {catalog === null ? (
        <div className="lite flex items-center gap-2 rounded-xl px-4 py-6 text-body-sm text-subtle-foreground">
          <RefreshCw className="size-3.5 animate-spin" />
          正在读取搜索引擎目录…
        </div>
      ) : failed ? (
        <div className="lite flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-6">
          <p className="text-body-sm text-subtle-foreground">引擎清单加载失败，请重试。</p>
          <Button
            variant="secondary"
            size="xs"
            onClick={() => {
              setCatalog(null)
              setFailed(false)
              setReloadKey((key) => key + 1)
            }}
          >
            <RefreshCw className="size-3" />
            重试
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 @min-[64rem]:grid-cols-3">
          {GROUPS.map((group) => {
            const engines = catalog.filter((engine) => engine.group === group.id)
            if (engines.length === 0) return null
            return (
              <section key={group.id} className="min-w-0">
                <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <h3 className="text-label font-semibold text-muted-foreground">
                    {group.title}（{engines.length}）
                  </h3>
                  <span className="text-caption text-subtle-foreground">{group.desc}</span>
                </div>
                <div
                  className={cn(
                    "lite overflow-hidden rounded-xl",
                    !settings.enabled && "opacity-60",
                  )}
                >
                  {engines.map((engine, index) => (
                    <div
                      key={engine.id}
                      className={cn(
                        "flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-3.5",
                        index > 0 && "border-t border-border",
                      )}
                    >
                      <div className="min-w-[12rem] flex-1">
                        <p className="flex flex-wrap items-center gap-1.5">
                          <span className="text-body-sm font-semibold text-foreground">
                            {engine.name}
                          </span>
                          <code className="rounded bg-muted px-1 py-0.5 font-mono text-caption text-subtle-foreground">
                            {engine.id}
                          </code>
                          {engine.custom ? <Badge variant="info">自定义</Badge> : null}
                          {modifiedIds.has(engine.id) ? (
                            <Badge variant="default">已修改</Badge>
                          ) : null}
                          {engine.access === "intl" ? (
                            <Badge variant="info">需国际网络</Badge>
                          ) : null}
                          {engine.antibot === "high" ? (
                            <Badge variant="warning">反爬高</Badge>
                          ) : null}
                        </p>
                        <p className="mt-0.5 text-label text-subtle-foreground">{engine.note}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => setDialog({ mode: "edit", engine })}
                          aria-label={`编辑引擎 ${engine.name}`}
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => setDeleteTarget(engine)}
                          aria-label={`删除引擎 ${engine.name}`}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                        <Switch
                          checked={engineOn(engine)}
                          disabled={!settings.enabled}
                          onCheckedChange={(checked) => setEngine(engine.id, checked)}
                          aria-label={`${engineOn(engine) ? "停用" : "启用"}搜索源 ${engine.name}`}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )
          })}
        </div>
      )}

      <p className="mt-4 text-body-xs leading-relaxed text-subtle-foreground">
        说明：所有引擎都支持编辑与删除——内置引擎的改动以补丁保存（可经「恢复出厂」找回，
        未改动的字段继续随应用升级更新）；自定义引擎用全页锚点兜底解析、不支持时间过滤，
        其域名会加入搜索白名单，请只添加可信站点。搜索会把查询直接发往所选引擎
        （低风险，开启联网即授权，不逐次确认）；web_fetch 抓取任意网页仍为中风险，
        confirm 模式逐次确认。搜索结果跨引擎去重并标注来源，模型引用时必须给出 Markdown 链接；
        抓取结果按 URL 缓存 15 分钟，正文超过 20KB 截断。
      </p>

      {dialog ? (
        dialog.mode === "create" ? (
          <WebEngineDialog
            mode="create"
            target={null}
            onSave={createEngine}
            onClose={() => setDialog(null)}
          />
        ) : (
          <WebEngineDialog
            mode="edit"
            target={{
              id: dialog.engine.id,
              custom: dialog.engine.custom,
              draft: {
                name: dialog.engine.name,
                group: dialog.engine.group,
                url: dialog.engine.url,
                note: dialog.engine.note,
                access: dialog.engine.access,
                defaultOn: dialog.engine.defaultOn,
              },
            }}
            onSave={(draft) => saveEngine(dialog.engine, draft)}
            onClose={() => setDialog(null)}
          />
        )
      ) : null}

      {deleteTarget ? (
        <ConfirmDialog
          title={deleteTarget.custom ? "删除自定义引擎" : "删除内置引擎"}
          message={
            deleteTarget.custom ? (
              <>
                「{deleteTarget.name}」将从目录中移除，此操作不可恢复。
              </>
            ) : (
              <>
                「{deleteTarget.name}」（{deleteTarget.id}）将从目录中物理移除；
                需要时可用「恢复出厂」找回，届时它回到出厂定义与默认开关。
              </>
            )
          }
          confirmLabel="删除引擎"
          onConfirm={() => removeEngine(deleteTarget)}
          onClose={() => setDeleteTarget(null)}
        />
      ) : null}

      {resetOpen ? (
        <ConfirmDialog
          title="恢复出厂默认"
          confirmLabel="恢复出厂"
          message={
            <>
              将清空全部引擎维护配置：删除 {store.deleted.length} 个内置引擎的记录、还原{" "}
              {modifiedIds.size} 个已修改引擎、移除 {customCount} 个自定义引擎，并把逐项开关
              重置为出厂默认（联网总开关保留）。此操作不可恢复。
            </>
          }
          onConfirm={resetEngines}
          onClose={() => setResetOpen(false)}
        />
      ) : null}
    </>
  )
}
