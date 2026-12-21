import { Globe } from "lucide-react"

import { Switch } from "@workspace/ui/components/switch"
import { useLocalState } from "@/lib/local-store"
import {
  DEFAULT_WEB_TOOLS_SETTINGS,
  type WebToolsSettings,
} from "@/lib/types"
import { GroupTitle, PanelTitle } from "../settings-page"

/** 设置页「联网」面板（B-10 修订）：web_fetch 总开关。
 *  联网检索不内置搜索源（无需 API Key）——导入搜索类技能（如 multi-search-engine）
 *  后由模型装载技能、用 web_fetch 抓取各引擎搜索页/目标页面，或运行技能自带脚本。
 *  配置写 kv（fangcun-web-tools），后端每轮轮首现读——改动对下一轮即时生效。 */
export function WebPanel() {
  const [settings, setSettings] = useLocalState<WebToolsSettings>(
    "fangcun-web-tools",
    DEFAULT_WEB_TOOLS_SETTINGS,
  )

  return (
    <>
      <PanelTitle
        title="联网"
        desc="web_fetch 可抓取公开网页正文（转 Markdown）。联网搜索不内置搜索源、无需任何 API Key：导入搜索类技能（如 multi-search-engine）后，模型装载技能并用 web_fetch 抓取各引擎搜索页完成检索。联网请求为中风险操作，confirm 模式下每次征求确认；改动对下一轮对话即时生效。"
      />

      <GroupTitle title="工具面" />
      <div className="lite overflow-hidden rounded-xl">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-border px-5 py-4">
          <div className="min-w-[10rem] flex-1">
            <p className="flex items-center gap-1.5 text-body-sm font-semibold text-text-1">
              <Globe className="size-4 text-text-2" />
              启用 web_fetch
            </p>
            <p className="mt-1 text-body-sm leading-relaxed text-text-3">
              关闭后 web_fetch 从工具面移除，模型无法抓取网页；已导入的技能保留。
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              checked={settings.enabled}
              onCheckedChange={(checked) =>
                setSettings((prev) => ({ ...prev, enabled: checked }))
              }
            />
          </div>
        </div>
        <div className="px-5 py-4">
          <p className="text-body-sm font-semibold text-text-1">联网检索走技能</p>
          <p className="mt-1 text-body-sm leading-relaxed text-text-3">
            在「技能」页导入多引擎搜索类技能包后，会话中模型会自动装载技能：
            方式 A 用 web_fetch 抓取必应 / 百度 / DuckDuckGo 等公开搜索页并汇总来源；
            方式 B 直接运行技能包自带的聚合脚本（如
            <span className="text-text-2"> python scripts/multi_search.py …</span>
            ，脚本随技能包解出）。本应用不调用任何付费搜索 API。
          </p>
        </div>
      </div>

      <p className="mt-3 text-body-xs leading-relaxed text-text-3">
        说明：web_fetch 仅支持公网 http/https 地址（自动升级 https），本地与内网地址不可抓取；
        抓取结果按 URL 缓存 15 分钟，正文超过 20KB 截断。模型引用网络内容时会要求标注来源 URL。
      </p>
    </>
  )
}
