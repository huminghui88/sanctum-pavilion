import { useEffect, useState } from "react"
import { cn } from "cn"
import { Globe, RefreshCw, Search } from "lucide-react"

import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Switch } from "@workspace/ui/components/switch"
import { useLocalStateWith } from "@/lib/local-store"
import { webEngines } from "@/lib/tauri"
import {
  DEFAULT_WEB_TOOLS_SETTINGS,
  WEB_TOOLS_VERSION,
  type WebEngineGroup,
  type WebEngineInfo,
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

const GROUPS: { id: WebEngineGroup; title: string; desc: string }[] = [
  { id: "cn", title: "国内引擎", desc: "直连可用，中文结果优先" },
  { id: "global", title: "国际引擎", desc: "需可访问国际网络；不可达时该引擎记为失败" },
  { id: "vertical", title: "垂直站点", desc: "默认关闭；适合站内 / 学术检索" },
]

/** 设置页「联网」面板（A-29）：总开关默认关闭，统管 web_fetch 与 web_search；
 *  搜索引擎来自后端注册表（IPC web_engines），按国内 / 国际 / 垂直分组逐项开关。
 *  配置写 kv（fangcun-web-tools v2），后端每轮轮首现读——改动对下一轮生效。 */
export function WebPanel() {
  const [settings, setSettings] = useLocalStateWith<WebToolsSettings>(
    "fangcun-web-tools",
    loadWebSettings,
  )
  const [catalog, setCatalog] = useState<WebEngineInfo[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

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
  }, [reloadKey])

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

  const enabledCount = catalog?.filter(engineOn).length ?? 0

  return (
    <>
      <PanelTitle
        title="联网"
        desc="统管网页抓取与原生多引擎搜索。总开关默认关闭；开启后模型才能使用联网工具。搜索无需任何 API Key，搜索引擎可逐项开关。"
      />

      <GroupTitle title="联网能力" />
      <div className="lite overflow-hidden rounded-xl">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-4">
          <div className="min-w-[10rem] flex-1">
            <p className="flex items-center gap-1.5 text-body-sm font-semibold text-text-1">
              <Globe className="size-4 text-text-2" />
              启用联网
            </p>
            <p className="mt-1 text-body-sm leading-relaxed text-text-3">
              开启后模型可抓取网页（web_fetch）并用内置引擎搜索（web_search）；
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
      <p className="mt-2 text-body-xs leading-relaxed text-text-3">
        总开关是工具面级管控，不是系统级断网：命令、MCP 与技能脚本仍可能自行访问网络。
        {settings.enabled ? null : " 当前关闭，以下引擎配置暂不生效。"}
      </p>

      <div className="mb-2 mt-7 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div>
          <h2 className="flex items-center gap-1.5 text-title-sm font-bold text-text-1">
            <Search className="size-4 text-text-2" />
            搜索引擎
            {catalog ? (
              <span className="text-label font-normal text-text-3">
                {enabledCount}/{catalog.length} 启用
              </span>
            ) : null}
          </h2>
          <p className="mt-1 text-body-sm text-text-3">
            默认组合：必应中国 · 百度 · DuckDuckGo（关闭后自动顺延）；单次最多 4 个。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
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
        </div>
      </div>

      {catalog === null ? (
        <div className="lite flex items-center gap-2 rounded-xl px-4 py-6 text-body-sm text-text-3">
          <RefreshCw className="size-3.5 animate-spin" />
          正在读取搜索引擎目录…
        </div>
      ) : failed ? (
        <div className="lite flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-6">
          <p className="text-body-sm text-text-3">引擎清单加载失败，请重试。</p>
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
                  <h3 className="text-label font-semibold text-text-2">
                    {group.title}（{engines.length}）
                  </h3>
                  <span className="text-caption text-text-3">{group.desc}</span>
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
                          <span className="text-body-sm font-semibold text-text-1">
                            {engine.name}
                          </span>
                          <code className="rounded bg-surface-tint px-1 py-0.5 font-mono text-caption text-text-3">
                            {engine.id}
                          </code>
                          {engine.access === "intl" ? (
                            <Badge variant="info">需国际网络</Badge>
                          ) : null}
                          {engine.antibot === "high" ? (
                            <Badge variant="warning">反爬高</Badge>
                          ) : null}
                        </p>
                        <p className="mt-0.5 text-label text-text-3">{engine.note}</p>
                      </div>
                      <Switch
                        checked={engineOn(engine)}
                        disabled={!settings.enabled}
                        onCheckedChange={(checked) => setEngine(engine.id, checked)}
                        aria-label={`${engineOn(engine) ? "停用" : "启用"}搜索源 ${engine.name}`}
                      />
                    </div>
                  ))}
                </div>
              </section>
            )
          })}
        </div>
      )}

      <p className="mt-4 text-body-xs leading-relaxed text-text-3">
        说明：搜索会把查询直接发往所选引擎（低风险，开启联网即授权，不逐次确认）；
        web_fetch 抓取任意网页仍为中风险，confirm 模式逐次确认。搜索结果跨引擎去重并标注来源，
        模型引用时必须给出 Markdown 链接；抓取结果按 URL 缓存 15 分钟，正文超过 20KB 截断。
      </p>
    </>
  )
}
