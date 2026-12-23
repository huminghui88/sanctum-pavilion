import * as React from "react"
import { convertFileSrc } from "@tauri-apps/api/core"

import { htmlPreviewPublish } from "./tauri"

/**
 * HTML 预览独立来源（A-14）。
 *
 * 主文档 CSP 保持 `script-src 'self'`（IPC 暴露全部后端能力，注入脚本即等于本机
 * 代码执行），而 `srcDoc` 会继承主文档 CSP，内联脚本必被拦。预览因此改由后端
 * `preview://` 协议承载：内容经 `html_preview_publish` 放进进程内存储换 token，
 * iframe 指向 `convertFileSrc(token, "preview")`（Windows 为
 * `http://preview.localhost/<token>`）。预览文档自带独立 CSP（允许内联 / CDN、
 * 禁止外联）且处于 sandbox 不透明 origin，与改造前的 srcDoc 隔离级别一致。
 */

/** 已发布内容缓存：同 key + 同内容不重复过 IPC（页签切换 / 组件重挂载）。
 *  只保留最近 32 条——HTML 可能很大，缓存条数由前端与后端存储各自有界。 */
const PUBLISHED_LIMIT = 32
const published = new Map<string, { html: string; token: string }>()

async function publish(key: string, html: string, force: boolean): Promise<string> {
  const cached = published.get(key)
  if (!force && cached && cached.html === html) {
    return cached.token
  }
  const token = await htmlPreviewPublish(key, html)
  published.delete(key)
  published.set(key, { html, token })
  while (published.size > PUBLISHED_LIMIT) {
    const oldest = published.keys().next().value
    if (oldest === undefined) {
      break
    }
    published.delete(oldest)
  }
  return token
}

type PreviewState = {
  key: string
  html: string
  revision: number
  token: string | null
  error: string | null
}

/**
 * 发布预览内容并返回 iframe 地址。
 * `reload()` 强制重发（覆盖「条目已被上限淘汰后重新加载」与内容未变的刷新）。
 * 状态按 key + html + revision 键控派生，effect 内不做同步 setState（A-09 口径）。
 */
export function useHtmlPreviewUrl(
  key: string,
  html: string
): { url: string | null; error: string | null; reload: () => void } {
  const [revision, setRevision] = React.useState(0)
  const [state, setState] = React.useState<PreviewState>({
    key,
    html,
    revision: 0,
    token: null,
    error: null,
  })
  React.useEffect(() => {
    let cancelled = false
    // revision > 0 表示用户主动刷新：绕过内容缓存强制重发
    void publish(key, html, revision > 0).then(
      (token) => {
        if (!cancelled) {
          setState({ key, html, revision, token, error: null })
        }
      },
      (error: unknown) => {
        if (!cancelled) {
          setState({
            key,
            html,
            revision,
            token: null,
            error: error instanceof Error ? error.message : "预览准备失败",
          })
        }
      }
    )
    return () => {
      cancelled = true
    }
  }, [key, html, revision])

  const fresh = state.key === key && state.html === html && state.revision === revision
  return {
    // `?r=` 只是 iframe 的重载信号：token 由内容来源确定性派生，刷新后不变，
    // 不加 revision 时 src / key 都没变化，浏览器不会重新请求。协议处理器只看路径。
    url:
      fresh && state.token
        ? `${convertFileSrc(state.token, "preview")}?r=${state.revision}`
        : null,
    error: fresh ? state.error : null,
    reload: React.useCallback(() => setRevision((current) => current + 1), []),
  }
}
