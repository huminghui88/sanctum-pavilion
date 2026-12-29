/**
 * HTML 预览 iframe（共享，A-14）。
 *
 * 预览内容由 `preview://` 独立来源承载（见 `lib/html-preview.ts`），
 * 不再使用 srcDoc——srcDoc 继承主文档 CSP，会把内联脚本拦掉。
 * 三种用法：`<HtmlPreviewFrame>`（自带发布）、`<HtmlPreviewView>`（调用方
 * 自行发布以便把刷新按钮放进自己的头部）。
 */
import { Info, Loader2 } from "lucide-react"
import { cn } from "cn"

import { useHtmlPreviewUrl } from "@/lib/html-preview"

/** 预览正文：加载占位 / 失败提示 / 沙箱 iframe（不透明 origin，无 IPC 与存储能力） */
export function HtmlPreviewView({
  url,
  error,
  title,
  className,
}: {
  url: string | null
  error: string | null
  title: string
  className?: string
}) {
  if (error) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <Info className="size-5 text-subtle-foreground" />
        <p className="text-body-sm text-muted-foreground">预览准备失败：{error}</p>
        <p className="text-caption text-subtle-foreground">可改用「下载」后在浏览器中打开。</p>
      </div>
    )
  }
  if (!url) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-subtle-foreground">
        <Loader2 className="size-4 animate-spin" />
        <span className="text-caption">正在准备预览…</span>
      </div>
    )
  }
  return (
    <iframe
      key={url}
      title={title}
      sandbox="allow-scripts"
      src={url}
      className={cn("min-h-0 w-full flex-1 border-none bg-preview-paper", className)}
    />
  )
}

/** 一次到位：发布 + 渲染（页面不需要刷新按钮时用这个） */
export function HtmlPreviewFrame({
  sourceKey,
  html,
  title,
  className,
}: {
  /** 稳定来源标识（页签 / 文件 / 文档 id），决定预览条目在存储里的归属 */
  sourceKey: string
  html: string
  title: string
  className?: string
}) {
  const { url, error } = useHtmlPreviewUrl(sourceKey, html)
  return <HtmlPreviewView url={url} error={error} title={title} className={className} />
}
