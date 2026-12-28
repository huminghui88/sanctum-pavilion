import * as React from "react"
import {
  Check,
  Copy,
  Download,
  Eye,
  FileCode,
  ImageOff,
  Maximize2,
  PanelRightOpen,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from "lucide-react"
import katex from "katex"
import "katex/dist/katex.min.css"
import { cn } from "cn"

import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverItem,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { useToast } from "@/components/toast"
import { attachmentIdFromToken } from "@/lib/attach-policy"
import { absoluteFileTarget, fileRefFromCode, fileRefPath } from "@/lib/file-ref"
import {
  findInlineLinkStart,
  parseInlineLinkAt,
  type ParsedInlineLink,
} from "@/lib/md-link"
import {
  enqueueMermaidRender,
  loadMermaid,
  nextMermaidRenderId,
} from "@/lib/mermaid-render"
import { useCopyToClipboard } from "@/lib/use-clipboard"

/**
 * 轻量 Markdown 渲染（模型回复 / 文档预览用）：
 * - 代码块 / Mermaid 图 / 数学公式代码块（均带一键复制）
 * - HTML 以源码卡片展示：绘制中仅源码（不挂 iframe、不闪烁），
 *   完成后支持点击「预览」在宿主侧边栏渲染，并可复制 / 下载
 * - 标题 / 列表 / 任务列表 / 表格 / 引用 / 分隔线
 * - 行内加粗、行内代码、删除线、链接、图片、行内公式
 * 除 KaTeX 与 Mermaid 外不引第三方库，流式输出时按当前文本增量解析
 * （未闭合的代码块、公式、表格按已有内容渲染）。
 */

const INLINE_CODE_MARK = String.fromCharCode(96) // 行内代码定界符（反引号）

/* ============ 行内渲染 ============ */

/**
 * 行内基础标记：行内公式 / 删除线 / 加粗 / 行内代码。
 * 链接与图片由 renderInline 先行扫描（支持全角括号、含空格文件名、title 等
 * 变体），这里不再处理，避免两套词法互相干扰。
 */
const INLINE_PATTERN = new RegExp(
  [
    // 行内公式：$...$（不匹配 $$，两端不留空白）
    String.raw`(?<!\$)\$(?!\$)((?:\\.|[^$\n])+?)(?<!\s)\$(?!\$)`,
    // 行内公式：\(...\)（LaTeX 括号定界符，模型输出的常见形式）
    String.raw`\\\(((?:\\.|[^\\\n])+?)\\\)`,
    // 删除线 ~~text~~
    String.raw`~~([^~\n]+)~~`,
    // 加粗 **text**
    String.raw`\*\*([^*\n]+)\*\*`,
    // 行内代码
    String.raw`(?<!${INLINE_CODE_MARK})${INLINE_CODE_MARK}([^${INLINE_CODE_MARK}\n]+)${INLINE_CODE_MARK}(?!${INLINE_CODE_MARK})`,
  ].join("|"),
  "g"
)

/**
 * 宿主提供的「打开工作区文件」入口（A-27）：会话消息注入后，行内代码 /
 * 本地 Markdown 链接里的文件引用可点击预览；知识库文档预览等场景不传，
 * 行为与之前完全一致。
 */
const FileRefContext = React.createContext<((path: string) => void) | null>(null)

/**
 * 当前 Markdown 文档的工作区相对路径（文档预览场景）：相对链接 / 图片以
 * 文件所在目录为基准解析；会话正文不传，保持「相对工作区根」语义。
 */
const LinkBaseContext = React.createContext<string | null>(null)

/** 本地文件目标：相对路径按 baseDir 归一；绝对路径原样（由宿主换算工作区归属） */
function localFileTarget(url: string, baseDir: string | null): string | null {
  return fileRefPath(url, { allowSpaces: true, lenient: true, baseDir })
}

/**
 * 链接目标是否值得渲染为可点击元素。
 * 标准半角紧邻写法（无空白）维持原有行为；全角括号、`] (` 空白、含空格
 * 文件名等放宽语法必须先命中文件 / 外链 / 附件，避免把中文
 * `[说明]（注释）` 这类正文误判成链接。
 */
function isRenderableInlineLink(link: ParsedInlineLink, basePath: string | null): boolean {
  if (link.image) {
    return true
  }
  const href = link.href
  if (EXTERNAL_URL_RE.test(href) || INLINE_DATA_URL_RE.test(href)) {
    return true
  }
  if (attachmentIdFromToken(href)) {
    return true
  }
  if (localFileTarget(href, basePath) || absoluteFileTarget(href)) {
    return true
  }
  return !link.fullWidth && !link.spaced && !/\s/.test(href)
}

/**
 * 宿主提供的会话内跳转入口（会话消息注入；知识库文档预览等场景不传，
 * 链接保持新窗口、图片保持原样）：
 * - `openUrl`：外部 http(s) 链接 → 应用内浏览器面板；
 * - `openAttachment`：`attach:<id>` 引用 → 侧边栏附件预览；
 * - `resolveImage`：本地图片源（工作区相对路径 / `attach:<id>`）→ 可内联的
 *   data URL，解析不了返回 null（WebView 不能直接读工作区文件）。
 */
export type MdLinkHost = {
  openUrl?: (url: string) => void
  openAttachment?: (id: string, name: string) => void
  resolveImage?: (src: string) => Promise<string | null>
}
const LinkHostContext = React.createContext<MdLinkHost | null>(null)

const EXTERNAL_URL_RE = /^https?:\/\//i
const INLINE_DATA_URL_RE = /^(data|blob):/i

/** 行内代码：命中文件引用且宿主提供回调时渲染为可点击的文件 chip */
function InlineCodeToken({
  code,
  preserveMarks = false,
}: {
  code: string
  /** 非 Markdown 排版场景（过程说明）：未命中文件时保留原样反引号 */
  preserveMarks?: boolean
}) {
  const onOpenFile = React.useContext(FileRefContext)
  const baseDir = React.useContext(LinkBaseContext)
  const path = onOpenFile ? fileRefFromCode(code, baseDir) : null
  if (!onOpenFile || !path) {
    return preserveMarks ? (
      <React.Fragment>
        {INLINE_CODE_MARK}
        {code}
        {INLINE_CODE_MARK}
      </React.Fragment>
    ) : (
      <code className="rounded-sm border border-border bg-muted px-1 py-0.5 font-mono text-[0.875em] text-foreground">
        {code}
      </code>
    )
  }
  return (
    <code
      role="link"
      tabIndex={0}
      title={`点击预览文件：${path}`}
      onClick={() => onOpenFile(path)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          onOpenFile(path)
        }
      }}
      className="cursor-pointer rounded-sm border border-border bg-muted px-1 py-0.5 font-mono text-[0.875em] text-foreground underline decoration-dotted underline-offset-2 transition-colors duration-(--duration-instant) ease-glass hover:border-input hover:text-brand focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {code}
    </code>
  )
}

/** 外部链接的统一样式 */
const LINK_CLASS_NAME =
  "text-brand underline decoration-brand/45 underline-offset-2 outline-none transition-colors duration-(--duration-instant) ease-glass hover:decoration-brand focus-visible:ring-2 focus-visible:ring-ring"

/** Markdown 链接：本地文件引用走预览，附件引用走侧边栏，外部链接走宿主提供的浏览器（缺省新窗口） */
function InlineLink({
  text,
  url,
  title,
}: {
  text: string
  url: string
  /** Markdown title（`[x](url "标题")`） */
  title?: string
}) {
  const onOpenFile = React.useContext(FileRefContext)
  const host = React.useContext(LinkHostContext)
  const baseDir = React.useContext(LinkBaseContext)
  const path = localFileTarget(url, baseDir)
  // 绝对路径交给宿主换算工作区归属（根外由宿主提示，不直接读任意路径）
  const absolute = path ? null : absoluteFileTarget(url)
  const attachmentId = host?.openAttachment ? attachmentIdFromToken(url) : null
  if (onOpenFile && path) {
    return (
      <a
        href={url}
        title={title ?? `点击预览文件：${path}`}
        onClick={(event) => {
          event.preventDefault()
          onOpenFile(path)
        }}
        className={LINK_CLASS_NAME}
      >
        {text}
      </a>
    )
  }
  if (onOpenFile && absolute) {
    return (
      <a
        href={url}
        title={title ?? `点击预览文件：${absolute}`}
        onClick={(event) => {
          event.preventDefault()
          onOpenFile(absolute)
        }}
        className={LINK_CLASS_NAME}
      >
        {text}
      </a>
    )
  }
  if (host?.openAttachment && attachmentId) {
    return (
      <a
        href={url}
        title={title ?? "点击预览附件"}
        onClick={(event) => {
          event.preventDefault()
          host.openAttachment?.(attachmentId, text)
        }}
        className={LINK_CLASS_NAME}
      >
        {text}
      </a>
    )
  }
  if (host?.openUrl && EXTERNAL_URL_RE.test(url)) {
    return (
      <a
        href={url}
        title={title ?? `在应用内浏览器打开：${url}`}
        onClick={(event) => {
          event.preventDefault()
          host.openUrl?.(url)
        }}
        className={LINK_CLASS_NAME}
      >
        {text}
      </a>
    )
  }
  if (path || absolute) {
    // 宿主没有「打开工作区文件」通道（知识库预览等）：保持链接样式，
    // 但阻止 WebView 把相对 / file: 地址当成页面导航。
    return (
      <a
        href={url}
        title={title ?? "当前场景无法打开本地文件"}
        onClick={(event) => event.preventDefault()}
        className={LINK_CLASS_NAME}
      >
        {text}
      </a>
    )
  }
  return (
    <a href={url} title={title} target="_blank" rel="noreferrer" className={LINK_CLASS_NAME}>
      {text}
    </a>
  )
}

/** KaTeX 行内渲染（渲染失败时显示原文，不打断排版） */
function InlineMath({ tex }: { tex: string }) {
  const html = React.useMemo(() => {
    try {
      return katex.renderToString(tex, { throwOnError: false, output: "html" })
    } catch {
      return null
    }
  }, [tex])
  if (html === null) {
    return <code className="text-foreground">{tex}</code>
  }
  /**
   * 行内公式必须是普通 inline 盒（不能加 overflow，也不能做 inline-block）：
   * - overflow-x:auto 会按规范连带把 overflow-y 变成 auto，于是包裹层成了纵向滚动
   *   容器——分式/根号上下溢出时出现 y 轴滚动条（胶囊状的就是滚动条滑块）；
   * - overflow 非 visible 的 inline-block 基线会退化为下边距边缘，公式整体下沉到基线
   *   以下，压住下一行文字；
   * - nowrap 避免公式内部在换行点被拆开（CJK 正文仍可正常换行）。
   * KaTeX 自身的 .vlist-t（inline-table）会按分式高度预留行框，交给浏览器排版即可。
   */
  return <span className="whitespace-nowrap" dangerouslySetInnerHTML={{ __html: html }} />
}

/**
 * 行内图片：远程 / data URL 直接加载；本地图片源（工作区相对路径 / `attach:id`）
 * 经宿主解析成 data URL 内联（WebView 不能直接读工作区文件）；加载失败显示占位。
 * 点击按来源打开：本地 → 侧边栏图片预览，外链 → 宿主浏览器（无宿主时保持新窗口）。
 */
function InlineImage({
  src,
  alt,
  title,
}: {
  src: string
  alt: string
  title?: string
}) {
  const onOpenFile = React.useContext(FileRefContext)
  const host = React.useContext(LinkHostContext)
  const baseDir = React.useContext(LinkBaseContext)
  const remote = EXTERNAL_URL_RE.test(src) || INLINE_DATA_URL_RE.test(src)
  const attachId = host?.resolveImage ? attachmentIdFromToken(src) : null
  const localPath = !remote && !attachId ? localFileTarget(src, baseDir) : null
  const absolutePath = !remote && !attachId && !localPath ? absoluteFileTarget(src) : null
  // 宿主只按工作区相对路径解析内联图片；绝对路径点击可预览，但不做内联
  const resolveTarget = localPath ?? (attachId ? src : null)
  const resolvable = Boolean(resolveTarget) && Boolean(host?.resolveImage)
  // 解析结果按目标键控：流式输出中 src 截断变化时自然失效，effect 内不做同步 setState
  const [state, setState] = React.useState<{
    target: string | null
    dataUrl: string | null
    failed: boolean
  }>({ target: resolveTarget, dataUrl: null, failed: false })
  const fresh = state.target === resolveTarget
  const failed = fresh && state.failed
  const dataUrl = fresh ? state.dataUrl : null
  React.useEffect(() => {
    const resolve = host?.resolveImage
    if (!resolvable || !resolve || !resolveTarget) {
      return
    }
    let disposed = false
    void resolve(resolveTarget).then(
      (url) => {
        if (!disposed) {
          setState({ target: resolveTarget, dataUrl: url, failed: url === null })
        }
      },
      () => {
        if (!disposed) {
          setState({ target: resolveTarget, dataUrl: null, failed: true })
        }
      }
    )
    return () => {
      disposed = true
    }
  }, [resolveTarget, resolvable, host])
  if (failed) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-1.5 py-0.5 text-label text-subtle-foreground">
        <ImageOff className="size-3" />
        {alt || (localPath || absolutePath ? "图片无法预览" : "图片加载失败")}
      </span>
    )
  }
  const interactive =
    Boolean(attachId && host?.openAttachment) ||
    Boolean(localPath && onOpenFile) ||
    Boolean(absolutePath && onOpenFile) ||
    Boolean(remote && host?.openUrl && EXTERNAL_URL_RE.test(src))
  const displayTitle =
    title ||
    (attachId
      ? "点击预览附件"
      : localPath
        ? `点击在侧边栏预览：${localPath}`
        : absolutePath
          ? `点击在侧边栏预览：${absolutePath}`
          : host?.openUrl && remote
            ? `在应用内浏览器打开：${src}`
            : `${alt || "查看图片"}（点击在新窗口打开）`)
  return (
    <a
      href={src}
      {...(interactive
        ? {
            onClick: (event: React.MouseEvent<HTMLAnchorElement>) => {
              event.preventDefault()
              if (attachId) {
                host?.openAttachment?.(attachId, alt || "附件图片")
              } else if (localPath && onOpenFile) {
                onOpenFile(localPath)
              } else if (absolutePath && onOpenFile) {
                onOpenFile(absolutePath)
              } else if (remote) {
                host?.openUrl?.(src)
              }
            },
          }
        : { target: "_blank", rel: "noreferrer" })}
      className="inline-block align-middle outline-none"
      title={displayTitle}
    >
      {!remote && !dataUrl ? (
        // 本地图片源在解析完成前 / 无法解析（流式截断、非图片扩展名、超限）时
        // WebView 加载不了相对路径，直接给占位而不是破图
        <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-1.5 py-0.5 text-label text-subtle-foreground">
          {alt || (resolvable ? "图片加载中…" : "图片")}
        </span>
      ) : (
        <img
          src={dataUrl ?? src}
          alt={alt}
          loading="lazy"
          onError={() => setState({ target: resolveTarget, dataUrl: null, failed: true })}
          className="inline-block max-h-72 max-w-full rounded-lg border border-border"
        />
      )}
    </a>
  )
}

/**
 * 行内渲染：基础标记（公式 / 删除线 / 加粗 / 行内代码）与链接候选按出现
 * 位置交错处理——
 * - 粗体 / 删除线内部递归解析，`**[文件](路径)**` 既保留粗体、链接也可点；
 * - 公式与行内代码内部不解析链接（反引号里的整条链接由文件 chip 接管）；
 * - 链接在标记之前时整体成链（`[**x**](url)` 的 label 不做二次排版）。
 */
function renderInline(
  text: string,
  keyPrefix: string,
  basePath: string | null
): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  const base = [...text.matchAll(INLINE_PATTERN)]
  let baseCursor = 0
  let textStart = 0
  let cursor = 0
  let index = 0

  const pushText = (until: number) => {
    if (until > textStart) {
      nodes.push(text.slice(textStart, until))
    }
    textStart = until
  }

  while (cursor < text.length) {
    const linkStart = findInlineLinkStart(text, cursor)
    const baseMatch = baseCursor < base.length ? base[baseCursor] : null
    const baseStart = baseMatch ? baseMatch.index : Number.POSITIVE_INFINITY
    if (baseMatch && baseStart < cursor) {
      // 已被前一个链接 / 标记覆盖（防御重复扫描）
      baseCursor += 1
      continue
    }

    if (baseMatch && (linkStart === -1 || baseStart < linkStart)) {
      pushText(baseStart)
      const key = `${keyPrefix}-${index++}`
      const [raw, math, parenMath, del, bold, code] = baseMatch
      if (math !== undefined) {
        nodes.push(<InlineMath key={key} tex={math} />)
      } else if (parenMath !== undefined) {
        nodes.push(<InlineMath key={key} tex={parenMath} />)
      } else if (del !== undefined) {
        nodes.push(
          <del key={key} className="text-subtle-foreground">
            {renderInline(del, `${key}-del`, basePath)}
          </del>
        )
      } else if (bold !== undefined) {
        nodes.push(
          <strong key={key} className="font-semibold text-foreground">
            {renderInline(bold, `${key}-b`, basePath)}
          </strong>
        )
      } else if (code !== undefined) {
        nodes.push(<InlineCodeToken key={key} code={code} />)
      } else {
        nodes.push(raw)
      }
      const end = baseStart + raw.length
      textStart = end
      cursor = end
      baseCursor += 1
      continue
    }

    if (linkStart === -1) {
      break
    }
    const link = parseInlineLinkAt(text, linkStart)
    if (!link || !isRenderableInlineLink(link, basePath)) {
      cursor = linkStart + 1
      continue
    }
    pushText(linkStart)
    const key = `${keyPrefix}-${index++}`
    nodes.push(
      link.image ? (
        <InlineImage key={key} src={link.href} alt={link.label} title={link.title} />
      ) : (
        <InlineLink key={key} text={link.label} url={link.href} title={link.title} />
      )
    )
    textStart = link.end
    cursor = link.end
    // label 内部的基础标记已整体作为链接文字，不再单独排版
    while (baseCursor < base.length && base[baseCursor].index < link.end) {
      baseCursor += 1
    }
  }
  pushText(text.length)
  return nodes
}

/**
 * 纯文本承载面（过程「说明」/思考等）的行内链接：只提升链接与文件 chip，
 * 其余排版保持原样（不引入标题 / 列表等块级语义）。反引号代码按出现位置
 * 与链接交错处理——`` `[文件](路径)` `` 整体走文件 chip，不残留孤立反引号。
 */
function renderInlineLinksPlain(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  const codes = [...text.matchAll(/`([^`\n]+)`/g)]
  let codeCursor = 0
  let textStart = 0
  let cursor = 0
  let index = 0

  const pushText = (until: number) => {
    if (until > textStart) {
      nodes.push(text.slice(textStart, until))
    }
    textStart = until
  }

  while (cursor < text.length) {
    const linkStart = findInlineLinkStart(text, cursor)
    const codeMatch = codeCursor < codes.length ? codes[codeCursor] : null
    const codeStart = codeMatch ? codeMatch.index : Number.POSITIVE_INFINITY
    if (codeMatch && codeStart < cursor) {
      codeCursor += 1
      continue
    }

    if (codeMatch && (linkStart === -1 || codeStart < linkStart)) {
      pushText(codeStart)
      nodes.push(
        <InlineCodeToken
          key={`${keyPrefix}-c${index++}`}
          code={codeMatch[1]}
          preserveMarks
        />
      )
      const end = codeStart + codeMatch[0].length
      textStart = end
      cursor = end
      codeCursor += 1
      continue
    }

    if (linkStart === -1) {
      break
    }
    const link = parseInlineLinkAt(text, linkStart)
    if (!link || !isRenderableInlineLink(link, null)) {
      cursor = linkStart + 1
      continue
    }
    pushText(linkStart)
    const key = `${keyPrefix}-${index++}`
    nodes.push(
      link.image ? (
        <InlineImage key={key} src={link.href} alt={link.label} title={link.title} />
      ) : (
        <InlineLink key={key} text={link.label} url={link.href} title={link.title} />
      )
    )
    textStart = link.end
    cursor = link.end
    while (codeCursor < codes.length && codes[codeCursor].index < link.end) {
      codeCursor += 1
    }
  }
  pushText(text.length)
  return nodes
}

/**
 * 纯文本承载面的行内链接渲染（过程「说明」/思考等）：链接与文件引用可点击，
 * 其余字符保持原样，避免改变过程条目的阅读形态。
 */
export function MdLinkText({
  text,
  onOpenFile,
  linkHost,
}: {
  text: string
  onOpenFile?: (path: string) => void
  linkHost?: MdLinkHost
}) {
  const nodes = React.useMemo(() => renderInlineLinksPlain(text, "lt"), [text])
  return (
    <FileRefContext.Provider value={onOpenFile ?? null}>
      <LinkHostContext.Provider value={linkHost ?? null}>
        {nodes}
      </LinkHostContext.Provider>
    </FileRefContext.Provider>
  )
}

/* ============ 块级渲染：代码 / Mermaid / HTML / 公式 ============ */

/** 块级头部：左侧标签，右侧操作区（预览切换 / 复制） */
function BlockHeader({
  label,
  actions,
}: {
  label: React.ReactNode
  actions?: React.ReactNode
}) {
  return (
    <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5">
      <span className="text-caption font-semibold text-subtle-foreground">
        {label}
      </span>
      <div className="flex items-center gap-1.5">{actions}</div>
    </div>
  )
}

/** 复制按钮（块头部通用操作；侧边栏面板头部复用，iconOnly 用于窄宽头部行） */
export function CopyAction({ code, iconOnly = false }: { code: string; iconOnly?: boolean }) {
  const { copied, copy } = useCopyToClipboard()
  const label = copied ? "已复制" : "复制"
  if (iconOnly) {
    return (
      <button
        type="button"
        onClick={() => void copy(code)}
        aria-label={label}
        title={label}
        className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        {copied ? <Check className="size-3.5 text-status-success" /> : <Copy className="size-3.5" />}
      </button>
    )
  }
  return (
    <button
      type="button"
      onClick={() => void copy(code)}
      className="flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-caption font-medium text-subtle-foreground transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
      {label}
    </button>
  )
}

/** 下载按钮（HTML 块专用：另存为 .html 文件；iconOnly 用于窄宽头部行） */
export function DownloadAction({
  code,
  title,
  iconOnly = false,
}: {
  code: string
  title: string
  iconOnly?: boolean
}) {
  if (iconOnly) {
    return (
      <button
        type="button"
        onClick={() => downloadHtml(code, title)}
        aria-label="下载"
        title="下载"
        className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Download className="size-3.5" />
      </button>
    )
  }
  return (
    <button
      type="button"
      onClick={() => downloadHtml(code, title)}
      className="flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-caption font-medium text-subtle-foreground transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Download className="size-3" />
      下载
    </button>
  )
}

/** 会话内 HTML 块引用：宿主（聊天页）据此打开 / 聚焦侧边栏预览页签 */
export type HtmlBlockRef = {
  /** 块在本条消息内的稳定标识（围栏序号；宿主拼上消息 id 构成全局 key） */
  key: string
  /** 从源码提取的页面标题（<title> / <h1>，取不到为空串） */
  title: string
  code: string
}

/** 从 HTML 源码提取展示名：<title> → <h1> → <h2>/<h3> → 空（容忍未闭合与标签内噪声） */
export function deriveHtmlTitle(code: string): string {
  const strip = (raw: string) => raw.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim()
  const fromTag = (tag: string) => strip(code.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i"))?.[1] ?? "")
  for (const tag of ["title", "h1", "h2", "h3"]) {
    const found = fromTag(tag)
    if (found) {
      return found.slice(0, 80)
    }
  }
  return ""
}

/** 扩展名 → 下载 MIME（未知按 text/plain） */
const DOWNLOAD_MIME: Record<string, string> = {
  html: "text/html", htm: "text/html", xhtml: "application/xhtml+xml",
  md: "text/markdown", markdown: "text/markdown", mdx: "text/markdown",
  svg: "image/svg+xml",
  csv: "text/csv", tsv: "text/tab-separated-values",
  json: "application/json", txt: "text/plain", log: "text/plain",
}

/** 以文件下载（过滤文件名非法字符；标题自带扩展名则原样命名——产出文件预览，
 *  否则补 .html——HTML 内容块场景） */
export function downloadHtml(code: string, title: string): void {
  const safe = (title || "page").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 80)
  const fileName = /\.[A-Za-z0-9]{1,8}$/.test(safe) ? safe : `${safe}.html`
  const extension = (fileName.split(".").pop() ?? "").toLowerCase()
  const blob = new Blob([code], {
    type: `${DOWNLOAD_MIME[extension] ?? "text/plain"};charset=utf-8`,
  })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = fileName
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** 代码块：语言标签 + 复制按钮（长代码限高内滚，不把消息流无限撑高） */
function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  return (
    <div className="my-1 overflow-hidden rounded-lg border border-border bg-field">
      <BlockHeader label={lang || "代码"} actions={<CopyAction code={code} />} />
      <pre className="max-h-[24rem] overflow-auto p-3 font-mono text-body-sm leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  )
}

/**
 * 把 mermaid 渲染出的 svg 固定为 viewBox 尺寸（去掉 width="100%" 与 max-width），
 * 使画布层的平移/缩放以确定像素坐标计算；无法解析 viewBox 时返回 null 走原样渲染。
 */
function prepareMermaidSvg(svg: string): { html: string; width: number; height: number } | null {
  const match = svg.match(/viewBox="([^"]+)"/)
  if (!match) {
    return null
  }
  const parts = match[1].trim().split(/[\s,]+/).map(Number)
  if (parts.length < 4 || !parts[2] || !parts[3]) {
    return null
  }
  const width = parts[2]
  const height = parts[3]
  const html = svg
    .replace(/width="100%"/, `width="${width}" height="${height}"`)
    .replace(/style="max-width:[^"]*"/, "")
  return { html, width, height }
}

/**
 * 校正 Mermaid 的 viewBox：
 * v12 在 htmlLabels: false 下算出的 viewBox 可能小于实际内容，右侧与底部的节点 /
 * 边标签会被 SVG 自身视口裁掉（表现为「渲染结果被截断」）。把 SVG 离屏挂载后读取
 * getBBox()，与实际 viewBox 取并集并留出内边距，保证整张图完整可见。
 * host 必须用 try/finally 清理：innerHTML 注入异常内容抛错时，残留的 fixed 元素
 * 会留在 body 里（虽然不占文档流，但其中的图片等资源仍会被加载）。
 */
function fitMermaidViewBox(svg: string): string {
  const parts = svg.match(/viewBox="([^"]+)"/)?.[1]?.trim().split(/[\s,]+/).map(Number)
  if (!parts || parts.length < 4) {
    return svg
  }
  const host = document.createElement("div")
  host.style.cssText =
    "position:fixed;left:-100000px;top:0;width:1600px;visibility:hidden;pointer-events:none;"
  let element: SVGSVGElement | null = null
  let bbox: { x: number; y: number; width: number; height: number } | null = null
  try {
    host.innerHTML = svg
    document.body.appendChild(host)
    element = host.querySelector("svg")
    const box = element?.getBBox()
    if (box) {
      bbox = { x: box.x, y: box.y, width: box.width, height: box.height }
    }
  } catch {
    bbox = null
  } finally {
    host.remove()
  }
  if (!element || !bbox || bbox.width <= 0 || bbox.height <= 0) {
    return svg
  }
  const [vx, vy, vw, vh] = parts
  const padding = 16
  const left = Math.floor(Math.min(vx, bbox.x - padding))
  const top = Math.floor(Math.min(vy, bbox.y - padding))
  const right = Math.ceil(Math.max(vx + vw, bbox.x + bbox.width + padding))
  const bottom = Math.ceil(Math.max(vy + vh, bbox.y + bbox.height + padding))
  return svg.replace(
    /viewBox="[^"]+"/,
    `viewBox="${left} ${top} ${right - left} ${bottom - top}"`
  )
}

/** 折叠态视口最大高度：长图只在框内拖拽/滚动查看，不把消息流撑得极长 */
const MERMAID_VIEWPORT_MAX_HEIGHT = "min(60vh, 26rem)"
/** 会话卡片内缩放范围（100% = 适应宽度） */
const MERMAID_MIN_ZOOM = 0.25
const MERMAID_MAX_ZOOM = 4
/** 侧边栏画布缩放范围（100% = 图的原始尺寸） */
const MERMAID_CANVAS_MIN_SCALE = 0.05
const MERMAID_CANVAS_MAX_SCALE = 4

/** 会话内 Mermaid 块的侧边栏引用：块标识 + Mermaid 源码 */
export type MermaidBlockRef = { key: string; code: string }

/** 解析后的 Mermaid SVG（固定为 viewBox 尺寸，供容器按比例缩放） */
type PreparedMermaidSvg = { html: string; width: number; height: number }

/**
 * Mermaid 渲染（懒加载 + 防抖），会话卡片与侧边栏查看器共用：
 * - 流式期间 800ms 防抖并保留上一帧，避免卡片在「占位 / 成品」之间跳动；
 * - 围栏闭合（或整条消息已结束）后立即渲染；
 * - 渲染 id 全局唯一、initialize + render 串行：历史会话一次挂载多张图时，
 *   mermaid 按 id 删除 / 选择 DOM 才不会碰掉别的块（否则会整块空白）；
 * - 失败先自动重试一次，仍失败才暴露错误，且可手动重试。
 */
function useMermaidSvg(code: string, settled: boolean) {
  const [svg, setSvg] = React.useState("")
  const [error, setError] = React.useState("")
  /** 手动重试通过递增 attempt 重新跑 effect（自动重试在 effect 内完成） */
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    if (!code.trim()) {
      // effect 体内不直接 setState（会触发级联渲染）；下一 tick 清掉上一张图
      const resetTimer = window.setTimeout(() => {
        setSvg("")
        setError("")
      }, 0)
      return () => window.clearTimeout(resetTimer)
    }
    let cancelled = false
    let retryTimer = 0

    const timer = window.setTimeout(
      () => {
        setError("")
        const run = async (attemptIndex: number) => {
          if (cancelled) {
            return
          }
          const renderId = nextMermaidRenderId()
          try {
            // initialize 与 render 必须在同一个串行任务里执行：mermaid 的
            // theme/config 是全局状态，同批图表在别的图 render 途中初始化会
            // 让当前图拿到另一份配置。
            const rendered = await enqueueMermaidRender(async () => {
              if (cancelled) {
                return ""
              }
              const mermaid = await loadMermaid()
              if (cancelled) {
                return ""
              }
              const rootStyle = getComputedStyle(document.documentElement)
              const token = (name: string, fallback: string) =>
                rootStyle.getPropertyValue(name).trim() || fallback
              const dark = document.documentElement.classList.contains("dark")
              // 关键：顶层 htmlLabels: false（v12 中 flowchart.htmlLabels 已弃用且被忽略）。
              // v12 的 HTML 标签路径会把 foreignObject 初始的 10×宽度 高度（1200px）当作
              // 节点高度参与排版，导致每个节点被撑成 1200px 高、整图拉成上万像素的稀疏巨图
              // ——这正是「节点七零八落」的根因。改用 SVG <text> 标签后布局恢复正常。
              // flowchart 段同时覆盖 v12 的大尺寸默认值（minNodeWidth 120 / wrappingWidth 120）。
              mermaid.default.initialize({
                startOnLoad: false,
                securityLevel: "strict",
                htmlLabels: false,
                // 渲染失败时让 mermaid 自行清理临时元素再抛出：默认行为会把错误图
                // 渲染进挂在 body 下的临时 div 后直接 throw（removeTempElements 不执行），
                // 残留元素会撑高页面并在底部露出 mermaid 的错误图
                suppressErrorRendering: true,
                theme: "base",
                themeVariables: {
                  darkMode: dark,
                  background: "transparent",
                  primaryColor: token("--card", "#1c1c1c"),
                  primaryTextColor: token("--foreground", "#f2f2f2"),
                  primaryBorderColor: token("--input", "#949494"),
                  lineColor: token("--subtle-foreground", "#949494"),
                  textColor: token("--foreground", "#f2f2f2"),
                  secondaryColor: token("--muted", "#242424"),
                  tertiaryColor: token("--muted", "#242424"),
                  edgeLabelBackground: token("--card", "#1c1c1c"),
                  clusterBkg: token("--muted", "#242424"),
                  clusterBorder: token("--border", "#949494"),
                },
                flowchart: {
                  minNodeWidth: 0,
                  wrappingWidth: 200,
                  nodeSpacing: 50,
                  rankSpacing: 50,
                  padding: 15,
                },
              })
              const { svg: next } = await mermaid.default.render(renderId, code)
              return next
            })
            if (cancelled) {
              return
            }
            if (!rendered) {
              throw new Error("Mermaid 未返回 SVG")
            }
            let fitted = rendered
            try {
              fitted = fitMermaidViewBox(rendered)
            } catch {
              // 离屏测量失败时退回原始 SVG：图本身已经渲染成功，不能误报语法错误
            }
            setSvg(fitted)
            setError("")
          } catch (cause) {
            if (cancelled) {
              return
            }
            // 兜底清理 mermaid 的临时渲染元素（id 为 d{renderId}）：suppressErrorRendering
            // 已让库自行清理，这里防不同版本 / 异常路径的残留
            document.getElementById(`d${renderId}`)?.remove()
            const message = cause instanceof Error ? cause.message : String(cause)
            // 流式生成中渲染失败属正常（语法未写完）：保持上一帧，完成后自然重试
            if (!settled) {
              return
            }
            if (attemptIndex === 0) {
              // 冷启动加载 chunk / 初始化偶发失败：自动重试一次再暴露错误
              retryTimer = window.setTimeout(() => {
                void run(1)
              }, 600)
              return
            }
            console.warn("[mermaid] 渲染失败", {
              renderId,
              message,
              code: code.slice(0, 500),
            })
            setSvg("")
            setError(message)
          }
        }
        void run(0)
      },
      settled ? 0 : 800
    )
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      window.clearTimeout(retryTimer)
    }
  }, [code, settled, attempt])

  const retry = React.useCallback(() => {
    setAttempt((current) => current + 1)
  }, [])

  return { svg, error, retry, streaming: !settled && !svg && !error }
}

/** Mermaid 卡片：限高视口内拖拽平移；「展开」交由会话右侧侧边栏 */
function MermaidBlock({
  code,
  settled,
  blockKey,
  onOpenInDrawer,
}: {
  code: string
  /** 围栏已闭合或整条消息已结束（中断留下的未闭合围栏也按完成处理） */
  settled: boolean
  blockKey: string
  /** 宿主提供的侧边栏展开入口；文档预览场景缺省 */
  onOpenInDrawer?: (mermaid: MermaidBlockRef) => void
}) {
  const { svg, error, retry, streaming } = useMermaidSvg(code, settled)
  const prepared = React.useMemo<PreparedMermaidSvg | null>(
    () => (svg ? prepareMermaidSvg(svg) : null),
    [svg]
  )

  const viewportRef = React.useRef<HTMLDivElement>(null)
  /** 相对「适应宽度」的缩放比例（1 = 恰好铺满可用宽度，但不放大） */
  const [zoom, setZoom] = React.useState(1)
  const [overflowing, setOverflowing] = React.useState(false)
  const [dragging, setDragging] = React.useState(false)
  const dragRef = React.useRef<{
    pointerId: number
    startX: number
    startY: number
    originLeft: number
    originTop: number
  } | null>(null)

  /** 内容是否超出视口（用于提示与 grab 光标，不随滚动位置变化） */
  const updateOverflow = React.useCallback(() => {
    const el = viewportRef.current
    if (!el) {
      return
    }
    setOverflowing(
      el.scrollWidth > el.clientWidth + 4 || el.scrollHeight > el.clientHeight + 4
    )
  }, [])

  React.useEffect(() => {
    updateOverflow()
  }, [zoom, prepared, updateOverflow])

  // 容器尺寸变化（侧栏折叠 / 窗口缩放 / 出现横向滚动条）时重算是否可拖拽
  React.useEffect(() => {
    const el = viewportRef.current
    if (!el) {
      return undefined
    }
    const observer = new ResizeObserver(updateOverflow)
    observer.observe(el)
    return () => observer.disconnect()
  }, [updateOverflow])

  const zoomBy = (factor: number) => {
    setZoom((current) =>
      Math.min(MERMAID_MAX_ZOOM, Math.max(MERMAID_MIN_ZOOM, current * factor))
    )
  }

  const resetZoom = () => {
    setZoom(1)
    viewportRef.current?.scrollTo({ top: 0, left: 0 })
  }

  /** 指针只在滚动画布内捕获，不与头部 / 底部按钮相交 */
  const beginPan = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return
    }
    const el = viewportRef.current
    if (!el) {
      return
    }
    if (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight) {
      return
    }
    event.preventDefault()
    el.setPointerCapture(event.pointerId)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originLeft: el.scrollLeft,
      originTop: el.scrollTop,
    }
    setDragging(true)
  }

  const movePan = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const el = viewportRef.current
    if (!drag || !el || drag.pointerId !== event.pointerId) {
      return
    }
    el.scrollLeft = drag.originLeft - (event.clientX - drag.startX)
    el.scrollTop = drag.originTop - (event.clientY - drag.startY)
  }

  const endPan = (event: React.PointerEvent<HTMLDivElement>) => {
    const el = viewportRef.current
    if (dragRef.current?.pointerId !== event.pointerId) {
      return
    }
    dragRef.current = null
    setDragging(false)
    if (el?.hasPointerCapture(event.pointerId)) {
      el.releasePointerCapture(event.pointerId)
    }
  }

  const percent = Math.round(zoom * 100)
  return (
    <figure className="lite my-1 overflow-hidden rounded-lg">
      <BlockHeader
        label={svg ? "Mermaid 图" : "Mermaid（渲染中…）"}
        actions={
          <>
            {prepared ? (
              <>
                <button
                  type="button"
                  aria-label="缩小图表"
                  title="缩小"
                  onClick={() => zoomBy(1 / 1.25)}
                  className="grid size-6 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ZoomOut className="size-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={`适应宽度（当前 ${percent}%）`}
                  title="适应宽度"
                  onClick={resetZoom}
                  className="min-w-10 cursor-pointer rounded-md px-1 py-0.5 text-center text-caption font-medium text-subtle-foreground tabular-nums outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {percent}%
                </button>
                <button
                  type="button"
                  aria-label="放大图表"
                  title="放大"
                  onClick={() => zoomBy(1.25)}
                  className="grid size-6 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ZoomIn className="size-3.5" />
                </button>
              </>
            ) : null}
            {/* 展开不依赖渲染成功：失败时也能去侧边栏用独立渲染器查看 / 导出 */}
            {onOpenInDrawer ? (
              <>
                {prepared ? (
                  <span className="mx-0.5 h-3.5 w-px bg-border" aria-hidden="true" />
                ) : null}
                <button
                  type="button"
                  aria-label="在侧边栏展开图表"
                  title="在侧边栏展开"
                  onClick={() => onOpenInDrawer({ key: blockKey, code })}
                  className="flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-caption font-medium text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <PanelRightOpen className="size-3" />
                  展开
                </button>
                <span className="mx-0.5 h-3.5 w-px bg-border" aria-hidden="true" />
              </>
            ) : null}
            <CopyAction code={code} />
          </>
        }
      />
      {svg ? (
        prepared ? (
          <>
            <div className="relative">
              {/*
                限高视口：图完整渲染在 DOM 中，默认按可用宽度等比缩放（calc），
                超出部分在视口内拖拽平移（滚轮滚动同样可用），不把会话撑长；
                指针捕获只在画布内，头部 / 底部按钮不受影响。
              */}
              <div
                ref={viewportRef}
                role="region"
                aria-label="Mermaid 图表，可拖拽平移查看"
                tabIndex={0}
                title={overflowing ? "按住拖拽平移查看" : undefined}
                onPointerDown={beginPan}
                onPointerMove={movePan}
                onPointerUp={endPan}
                onPointerCancel={endPan}
                style={{ maxHeight: MERMAID_VIEWPORT_MAX_HEIGHT }}
                className={cn(
                  "overflow-auto overscroll-contain bg-field/40 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  overflowing && "touch-none select-none",
                  overflowing && (dragging ? "cursor-grabbing" : "cursor-grab")
                )}
              >
                <div className="p-3">
                  {/* 宽高由容器按比例决定，SVG 填满容器：滚动范围与可见内容始终一致 */}
                  <div
                    className="mx-auto [&>svg]:block [&>svg]:h-full [&>svg]:w-full"
                    style={{
                      width: `calc(min(100%, ${prepared.width}px) * ${zoom})`,
                      aspectRatio: `${prepared.width} / ${prepared.height}`,
                    }}
                    dangerouslySetInnerHTML={{ __html: prepared.html }}
                  />
                </div>
              </div>
            </div>
            {overflowing ? (
              <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-1.5">
                <span className="text-caption text-subtle-foreground">图表较大，可拖拽查看</span>
                {onOpenInDrawer ? (
                  <button
                    type="button"
                    onClick={() => onOpenInDrawer({ key: blockKey, code })}
                    className="flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-caption font-medium text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <PanelRightOpen className="size-3" />
                    在侧边栏展开
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        ) : (
          // 极少数取不到 viewBox 的输出：原样渲染，仍限制高度
          <div
            className="overflow-auto bg-field/40 p-3"
            style={{ maxHeight: MERMAID_VIEWPORT_MAX_HEIGHT }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        )
      ) : error || streaming ? (
        <div className="px-3 py-6 text-center">
          {streaming ? (
            <span className="text-body-sm text-subtle-foreground">
              图表内容生成中，完成后自动渲染…
            </span>
          ) : (
            <div className="flex flex-col gap-1.5">
              <span className="text-body-sm text-status-warning">图表语法暂不可渲染</span>
              <pre className="max-h-60 overflow-auto text-left font-mono text-body-sm leading-relaxed text-subtle-foreground">
                <code>{code}</code>
              </pre>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={retry}
                  className="flex cursor-pointer items-center gap-1 rounded-md border border-border px-2 py-1 text-caption font-medium text-muted-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <RotateCcw className="size-3" />
                  重试
                </button>
                {onOpenInDrawer ? (
                  <button
                    type="button"
                    onClick={() => onOpenInDrawer({ key: blockKey, code })}
                    className="flex cursor-pointer items-center gap-1 rounded-md border border-border px-2 py-1 text-caption font-medium text-muted-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <PanelRightOpen className="size-3" />
                    在侧边栏展开
                  </button>
                ) : null}
              </div>
              <details className="mt-1 text-left">
                <summary className="cursor-pointer text-caption text-subtle-foreground">错误详情</summary>
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-caption leading-relaxed text-subtle-foreground">
                  {error}
                </pre>
              </details>
            </div>
          )}
        </div>
      ) : (
        <div className="px-3 py-6 text-center text-body-sm text-subtle-foreground">
          正在加载图表渲染器…
        </div>
      )}
    </figure>
  )
}

/* ============ 侧边栏 Mermaid 查看器 ============ */

/** 给导出的 SVG 铺一层主题底色：深色主题下文字为浅色，透明底导出后几乎不可见 */
function withMermaidBackground(svg: string): string {
  const prepared = prepareMermaidSvg(svg)
  const parts = svg.match(/viewBox="([^"]+)"/)?.[1]?.trim().split(/[\s,]+/).map(Number)
  if (!prepared || !parts || parts.length < 4) {
    return svg
  }
  const [x, y, width, height] = parts
  const fill =
    getComputedStyle(document.documentElement).getPropertyValue("--sidebar").trim() ||
    "#ffffff"
  return prepared.html.replace(
    /<svg[^>]*>/,
    (tag) => `${tag}<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${fill}" />`
  )
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** 导出矢量 SVG（带当前主题底色） */
function exportMermaidSvg(svg: string): void {
  downloadBlob(
    new Blob([withMermaidBackground(svg)], { type: "image/svg+xml;charset=utf-8" }),
    "mermaid-diagram.svg"
  )
}

/** 导出 PNG（2× 分辨率，带当前主题底色） */
async function exportMermaidPng(svg: string): Promise<void> {
  const source = withMermaidBackground(svg)
  const parts = source.match(/viewBox="([^"]+)"/)?.[1]?.trim().split(/[\s,]+/).map(Number)
  const width = parts?.[2] ?? 1200
  const height = parts?.[3] ?? 800
  const ratio = 2
  const url = URL.createObjectURL(
    new Blob([source], { type: "image/svg+xml;charset=utf-8" })
  )
  try {
    const image = new Image()
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error("SVG 解码失败"))
      image.src = url
    })
    const canvas = document.createElement("canvas")
    canvas.width = Math.max(1, Math.round(width * ratio))
    canvas.height = Math.max(1, Math.round(height * ratio))
    const context = canvas.getContext("2d")
    if (!context) {
      throw new Error("Canvas 不可用")
    }
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png")
    )
    if (!blob) {
      throw new Error("PNG 编码失败")
    }
    downloadBlob(blob, "mermaid-diagram@2x.png")
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** 导出菜单：SVG（矢量）/ PNG（2×） */
function MermaidExportAction({ svg }: { svg: string }) {
  const { toast } = useToast()
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="导出图表"
          title="导出图表"
          className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Download className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-44">
        <div className="flex flex-col gap-0.5">
          <PopoverClose asChild>
            <PopoverItem onClick={() => exportMermaidSvg(svg)}>
              导出 SVG（矢量）
            </PopoverItem>
          </PopoverClose>
          <PopoverClose asChild>
            <PopoverItem
              onClick={() => {
                void exportMermaidPng(svg).catch((cause) => {
                  toast(
                    "danger",
                    "导出 PNG 失败",
                    cause instanceof Error ? cause.message : String(cause)
                  )
                })
              }}
            >
              导出 PNG（2×）
            </PopoverItem>
          </PopoverClose>
        </div>
      </PopoverContent>
    </Popover>
  )
}

const clampMermaidCanvasScale = (value: number) =>
  Math.min(MERMAID_CANVAS_MAX_SCALE, Math.max(MERMAID_CANVAS_MIN_SCALE, value))

/** 侧边栏画布的初始视图：整图适应窗口（宽高都放下，最多 100%） */
function fitMermaidCanvas(el: HTMLElement, prepared: PreparedMermaidSvg) {
  const availableWidth = Math.max(120, el.clientWidth - 32)
  const availableHeight = Math.max(120, el.clientHeight - 32)
  const scale = Math.min(
    1,
    availableWidth / prepared.width,
    availableHeight / prepared.height
  )
  return {
    scale,
    x: Math.max(16, (el.clientWidth - prepared.width * scale) / 2),
    y: Math.max(16, (el.clientHeight - prepared.height * scale) / 2),
  }
}

/** 侧边栏画布：拖拽平移 + 滚轮缩放 + 双击适应窗口（与卡片共用同一份 SVG） */
function MermaidCanvas({ prepared }: { prepared: PreparedMermaidSvg }) {
  const viewportRef = React.useRef<HTMLDivElement>(null)
  const [view, setView] = React.useState({ scale: 1, x: 0, y: 0 })
  const [dragging, setDragging] = React.useState(false)
  const dragRef = React.useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
  } | null>(null)
  const fittedRef = React.useRef(false)
  /** 用户手动缩放 / 平移后，容器尺寸变化不再自动重置视图 */
  const userAdjustedRef = React.useRef(false)

  const fit = React.useCallback(() => {
    const el = viewportRef.current
    if (el) {
      userAdjustedRef.current = false
      setView(fitMermaidCanvas(el, prepared))
    }
  }, [prepared])

  /** 挂载时按「适应宽度」定位一次；之后由用户控制缩放与平移 */
  const attachViewport = React.useCallback(
    (el: HTMLDivElement | null) => {
      viewportRef.current = el
      if (!el || fittedRef.current) {
        return
      }
      fittedRef.current = true
      setView(fitMermaidCanvas(el, prepared))
    },
    [prepared]
  )

  // 抽屉拖宽 / 布局稳定后重新适应（用户手动调整过则保留其视图）
  React.useEffect(() => {
    const el = viewportRef.current
    if (!el) {
      return undefined
    }
    const observer = new ResizeObserver(() => {
      if (!userAdjustedRef.current) {
        setView(fitMermaidCanvas(el, prepared))
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [prepared])

  const zoomBy = (factor: number) => {
    const el = viewportRef.current
    const cx = el ? el.clientWidth / 2 : 0
    const cy = el ? el.clientHeight / 2 : 0
    userAdjustedRef.current = true
    setView((current) => {
      const scale = clampMermaidCanvasScale(current.scale * factor)
      const ratio = scale / current.scale
      return {
        scale,
        x: cx - (cx - current.x) * ratio,
        y: cy - (cy - current.y) * ratio,
      }
    })
  }

  // 滚轮缩放需 preventDefault：原生监听（React 的 wheel 监听是 passive）
  React.useEffect(() => {
    const el = viewportRef.current
    if (!el) {
      return undefined
    }
    const handleWheel = (event: WheelEvent) => {
      userAdjustedRef.current = true
      // 滚轮平移，Ctrl / ⌘ + 滚轮才缩放：避免在侧边栏里普通滚动时误触缩放
      if (!event.ctrlKey && !event.metaKey) {
        event.preventDefault()
        setView((current) => ({
          ...current,
          x: current.x - event.deltaX,
          y: current.y - event.deltaY,
        }))
        return
      }
      event.preventDefault()
      const rect = el.getBoundingClientRect()
      const px = event.clientX - rect.left
      const py = event.clientY - rect.top
      setView((current) => {
        const scale = clampMermaidCanvasScale(
          current.scale * Math.exp(-event.deltaY * 0.0015)
        )
        const ratio = scale / current.scale
        return {
          scale,
          x: px - (px - current.x) * ratio,
          y: py - (py - current.y) * ratio,
        }
      })
    }
    el.addEventListener("wheel", handleWheel, { passive: false })
    return () => el.removeEventListener("wheel", handleWheel)
  }, [])

  const beginPan = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return
    }
    event.preventDefault()
    userAdjustedRef.current = true
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: view.x,
      originY: view.y,
    }
    setDragging(true)
  }

  const movePan = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) {
      return
    }
    setView((current) => ({
      ...current,
      x: drag.originX + (event.clientX - drag.startX),
      y: drag.originY + (event.clientY - drag.startY),
    }))
  }

  const endPan = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) {
      return
    }
    dragRef.current = null
    setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const percent = Math.round(view.scale * 100)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={attachViewport}
        role="img"
        aria-label="Mermaid 图表（拖拽平移，滚轮缩放）"
        onPointerDown={beginPan}
        onPointerMove={movePan}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onDoubleClick={fit}
        className={cn(
          "relative min-h-0 flex-1 touch-none overflow-hidden bg-field/40 select-none",
          dragging ? "cursor-grabbing" : "cursor-grab"
        )}
      >
        <div
          className="pointer-events-none absolute top-0 left-0 origin-top-left"
          style={{
            width: prepared.width,
            height: prepared.height,
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
          }}
        >
          <div
            className="h-full w-full [&>svg]:block [&>svg]:h-full [&>svg]:w-full"
            dangerouslySetInnerHTML={{ __html: prepared.html }}
          />
        </div>
      </div>
      <div className="flex h-10 shrink-0 items-center gap-1 border-t border-border px-3">
        <span className="min-w-0 flex-1 truncate text-caption text-subtle-foreground">
          拖拽平移 · Ctrl + 滚轮缩放
        </span>
        <button
          type="button"
          aria-label="缩小图表"
          title="缩小"
          onClick={() => zoomBy(1 / 1.25)}
          className="grid size-6 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ZoomOut className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label={`适应窗口（当前 ${percent}%）`}
          title="适应窗口"
          onClick={fit}
          className="min-w-10 cursor-pointer rounded-md px-1 py-0.5 text-center text-caption font-medium text-subtle-foreground tabular-nums outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {percent}%
        </button>
        <button
          type="button"
          aria-label="放大图表"
          title="放大"
          onClick={() => zoomBy(1.25)}
          className="grid size-6 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ZoomIn className="size-3.5" />
        </button>
        <span className="mx-0.5 h-4 w-px bg-border" aria-hidden="true" />
        <button
          type="button"
          aria-label="适应窗口"
          title="适应窗口"
          onClick={fit}
          className="grid size-6 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Maximize2 className="size-3.5" />
        </button>
      </div>
    </div>
  )
}

/**
 * 侧边栏 Mermaid 页签：预览 / 源码切换 + 缩放拖拽 + 复制 / 导出。
 * 由会话卡片头部的「展开」或底部「在侧边栏展开」打开。
 */
export function MermaidPanel({ mermaid }: { mermaid: MermaidBlockRef }) {
  const [view, setView] = React.useState<"preview" | "source">("preview")
  const { svg, error, retry } = useMermaidSvg(mermaid.code, true)
  const prepared = React.useMemo<PreparedMermaidSvg | null>(
    () => (svg ? prepareMermaidSvg(svg) : null),
    [svg]
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
        <span className="min-w-0 flex-1 truncate text-body-sm font-semibold text-foreground">
          Mermaid 图
        </span>
        {/* 头部操作统一纯图标（含义走悬浮提示），与 FilePanel / HtmlPanel 一致 */}
        <div
          role="group"
          aria-label="切换源码与预览"
          className="flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-muted p-0.5"
        >
          {(["preview", "source"] as const).map((mode) => {
            const label = mode === "preview" ? "预览" : "源码"
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={view === mode}
                aria-label={label}
                title={label}
                onClick={() => setView(mode)}
                className={cn(
                  "flex size-[1.375rem] cursor-pointer items-center justify-center rounded text-caption font-semibold transition-colors duration-(--duration-instant) ease-glass outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  view === mode
                    ? "bg-accent-strong text-foreground shadow-sm"
                    : "text-subtle-foreground hover:text-foreground"
                )}
              >
                {mode === "preview" ? <Eye className="size-3" /> : <FileCode className="size-3" />}
              </button>
            )
          })}
        </div>
        <span className="h-4 w-px shrink-0 bg-border" aria-hidden="true" />
        <CopyAction code={mermaid.code} iconOnly />
        {svg ? <MermaidExportAction svg={svg} /> : null}
      </div>
      {view === "source" ? (
        <pre className="min-h-0 flex-1 overflow-auto bg-field/40 p-4 font-mono text-body-sm leading-relaxed whitespace-pre text-foreground">
          <code>{mermaid.code}</code>
        </pre>
      ) : svg ? (
        prepared ? (
          <MermaidCanvas prepared={prepared} />
        ) : (
          // 极少数取不到 viewBox 的输出：原样渲染，避免永久停在「图表渲染中…」
          <div
            className="min-h-0 flex-1 overflow-auto bg-field/40 p-4"
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        )
      ) : error ? (
        <div className="min-h-0 flex-1 overflow-auto p-4">
          <p className="text-body-sm text-status-warning">图表语法暂不可渲染</p>
          <pre className="mt-2 overflow-x-auto font-mono text-body-sm leading-relaxed text-subtle-foreground">
            <code>{mermaid.code}</code>
          </pre>
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={retry}
              className="flex cursor-pointer items-center gap-1 rounded-md border border-border px-2 py-1 text-caption font-medium text-muted-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RotateCcw className="size-3" />
              重试
            </button>
          </div>
          <details className="mt-2">
            <summary className="cursor-pointer text-caption text-subtle-foreground">错误详情</summary>
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-caption leading-relaxed text-subtle-foreground">
              {error}
            </pre>
          </details>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center text-body-sm text-subtle-foreground">
          图表渲染中…
        </div>
      )}
    </div>
  )
}

/**
 * HTML 块：会话内以「源码卡片」展示——绘制中只渲染纯文本源码（不挂 iframe，
 * 避免预览 iframe 随 token 反复重建导致闪烁），生成完成后才提供 预览 / 复制 / 下载；
 * 预览交由宿主（聊天页）在右侧抽屉打开渲染页签（A-14 起经 `preview://` 独立来源渲染）。
 */
function HtmlCard({
  code,
  closed,
  blockKey,
  onPreviewHtml,
}: {
  code: string
  /** 围栏已闭合且消息生成结束（完成后才允许预览 / 复制 / 下载） */
  closed: boolean
  blockKey: string
  onPreviewHtml?: (html: HtmlBlockRef) => void
}) {
  const title = React.useMemo(() => deriveHtmlTitle(code), [code])
  const preRef = React.useRef<HTMLPreElement>(null)
  // 生成中源码区跟随输出滚动到底（纯文本增量，无 iframe 重建）
  React.useEffect(() => {
    const el = preRef.current
    if (el && !closed) {
      el.scrollTop = el.scrollHeight
    }
  }, [code, closed])

  const openPreview = () => onPreviewHtml?.({ key: blockKey, title, code })
  const previewable = closed && Boolean(onPreviewHtml)
  return (
    <div className="lite my-1 overflow-hidden rounded-lg">
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
        <FileCode className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 text-caption font-semibold text-subtle-foreground">
          HTML 页面
        </span>
        {title ? (
          <span className="min-w-0 truncate text-caption font-medium text-muted-foreground" title={title}>
            {title}
          </span>
        ) : null}
        {closed ? (
          <span className="shrink-0 text-caption text-subtle-foreground">
            {code.split("\n").length} 行
          </span>
        ) : (
          <span className="flex shrink-0 items-center gap-1 text-caption text-subtle-foreground">
            <span className="size-1.5 animate-pulse rounded-full bg-accent" aria-hidden="true" />
            生成中…
          </span>
        )}
        <div className="flex-1" />
        {closed ? (
          <>
            {onPreviewHtml ? (
              <button
                type="button"
                onClick={openPreview}
                className="flex cursor-pointer items-center gap-1 rounded-md border border-input bg-card px-2 py-0.5 text-caption font-semibold text-muted-foreground transition-colors duration-(--duration-instant) ease-glass outline-none hover:bg-accent hover:text-foreground focus-visible:border-input focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Eye className="size-3" />
                预览
              </button>
            ) : null}
            <CopyAction code={code} />
            <DownloadAction code={code} title={title} />
          </>
        ) : null}
      </div>
      <pre
        ref={preRef}
        onClick={() => {
          // 用户正在手动选中源码（点击抬起落点在选区内）时不触发预览
          if (!previewable) {
            return
          }
          const selection = window.getSelection()
          if (selection && selection.toString().length > 0) {
            return
          }
          openPreview()
        }}
        title={previewable ? "点击在侧边栏预览" : undefined}
        className={cn(
          "max-h-56 overflow-auto p-3 font-mono text-body-sm leading-relaxed text-foreground",
          previewable && "cursor-pointer"
        )}
      >
        <code>{code || "…"}</code>
      </pre>
    </div>
  )
}

/** KaTeX 块级公式（头部带一键复制，复制 LaTeX 源码） */
function MathBlock({ tex, closed }: { tex: string; closed: boolean }) {
  const html = React.useMemo(() => {
    try {
      return katex.renderToString(tex, {
        displayMode: true,
        throwOnError: false,
        output: "html",
      })
    } catch {
      return null
    }
  }, [tex])
  return (
    <div className="lite my-1 overflow-hidden rounded-lg">
      <BlockHeader
        label={closed ? "公式" : "公式（生成中…）"}
        actions={<CopyAction code={tex} />}
      />
      <div className="overflow-x-auto overflow-y-hidden px-3 py-2.5 text-center">
        {html === null ? (
          <code className="font-mono text-body-sm text-foreground">{tex}</code>
        ) : (
          <span dangerouslySetInnerHTML={{ __html: html }} />
        )}
      </div>
    </div>
  )
}

/** 代码围栏内容按语言分派：mermaid / html / math 走专用渲染，其余为代码块 */
function FenceBlock({
  code,
  lang,
  closed,
  final,
  blockKey,
  onPreviewHtml,
  onPreviewMermaid,
}: {
  code: string
  lang?: string
  closed: boolean
  /** 整条消息已结束（中断留下的未闭合围栏也视为完成） */
  final: boolean
  blockKey: string
  onPreviewHtml?: (html: HtmlBlockRef) => void
  onPreviewMermaid?: (mermaid: MermaidBlockRef) => void
}) {
  const normalized = (lang ?? "").toLowerCase()
  if (normalized === "mermaid") {
    return (
      <MermaidBlock
        code={code}
        settled={closed || final}
        blockKey={blockKey}
        onOpenInDrawer={onPreviewMermaid}
      />
    )
  }
  if (normalized === "html" || normalized === "htm") {
    return (
      <HtmlCard
        code={code}
        closed={closed || final}
        blockKey={blockKey}
        onPreviewHtml={onPreviewHtml}
      />
    )
  }
  if (["math", "latex", "tex", "katex"].includes(normalized)) {
    return <MathBlock tex={code} closed={closed} />
  }
  return <CodeBlock code={code} lang={lang} />
}

/* ============ 块级渲染：普通文本 ============ */

/** KaTeX 块级公式（$$...$$，含流式未闭合的尾部） */
function displayMathSegments(text: string): { math: boolean; text: string; closed: boolean }[] {
  const segments: { math: boolean; text: string; closed: boolean }[] = []
  const marker = "$$"
  let rest = text
  for (;;) {
    const start = rest.indexOf(marker)
    if (start === -1) {
      if (rest) {
        segments.push({ math: false, text: rest, closed: true })
      }
      break
    }
    if (start > 0) {
      segments.push({ math: false, text: rest.slice(0, start), closed: true })
    }
    const end = rest.indexOf(marker, start + marker.length)
    if (end === -1) {
      // 流式中尚未闭合的公式：按已有内容渲染
      segments.push({ math: true, text: rest.slice(start + marker.length), closed: false })
      break
    }
    segments.push({ math: true, text: rest.slice(start + marker.length, end), closed: true })
    rest = rest.slice(end + marker.length)
  }
  return segments
}

/** LaTeX 括号块级公式（\[...\]，含流式未闭合的尾部） */
function bracketMathSegments(text: string): { math: boolean; text: string; closed: boolean }[] {
  const segments: { math: boolean; text: string; closed: boolean }[] = []
  const open = "\\["
  const close = "\\]"
  let rest = text
  for (;;) {
    const start = rest.indexOf(open)
    if (start === -1) {
      if (rest) {
        segments.push({ math: false, text: rest, closed: true })
      }
      break
    }
    if (start > 0) {
      segments.push({ math: false, text: rest.slice(0, start), closed: true })
    }
    const end = rest.indexOf(close, start + open.length)
    if (end === -1) {
      // 流式中尚未闭合的公式：按已有内容渲染
      segments.push({ math: true, text: rest.slice(start + open.length), closed: false })
      break
    }
    segments.push({ math: true, text: rest.slice(start + open.length, end), closed: true })
    rest = rest.slice(end + close.length)
  }
  return segments
}

/** GFM 表格：解析连续的管道行（含分隔行） */
type ParsedTable = { head: string[]; rows: string[][]; align: ("left" | "center" | "right")[] }

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "")
  return trimmed.split("|").map((cell) => cell.trim())
}

function isTableDivider(line: string): boolean {
  const cells = splitTableRow(line)
  if (cells.length === 0) {
    return false
  }
  // GFM 分隔行：每个单元格形如 --- / :--- / ---: / :---:（至少一个连字符）
  return cells.every((cell) => /^:?-+:?$/.test(cell))
}

function parseTable(lines: string[]): ParsedTable | null {
  if (lines.length < 2 || !lines[0].includes("|") || !isTableDivider(lines[1])) {
    return null
  }
  const head = splitTableRow(lines[0])
  const align = splitTableRow(lines[1]).map((cell) => {
    const left = cell.startsWith(":")
    const right = cell.endsWith(":")
    return left && right ? "center" : right ? "right" : "left"
  })
  const rows = lines.slice(2).map(splitTableRow)
  return { head, rows, align }
}

/** 表格（流式时分隔行已出现即渲染，尾行未完整也按已有单元格展示） */
function TableView({ table, basePath }: { table: ParsedTable; basePath: string | null }) {
  const alignClass = (align: "left" | "center" | "right") =>
    align === "center" ? "text-center" : align === "right" ? "text-right" : "text-left"
  return (
    <div className="my-2 overflow-x-auto rounded-lg border border-border">
      <table className="w-full border-collapse text-body-sm">
        <thead>
          <tr className="bg-muted">
            {table.head.map((cell, i) => (
              <th
                key={i}
                className={cn(
                  "border-b border-border px-2.5 py-1.5 text-left font-semibold text-foreground",
                  alignClass(table.align[i] ?? "left")
                )}
              >
                {renderInline(cell, `th-${i}`, basePath)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, r) => (
            <tr key={r} className="border-b border-border last:border-b-0">
              {table.head.map((_, c) => (
                <td
                  key={c}
                  className={cn(
                    "px-2.5 py-1.5 align-top text-muted-foreground",
                    alignClass(table.align[c] ?? "left")
                  )}
                >
                  {renderInline(row[c] ?? "", `td-${r}-${c}`, basePath)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/* ============ 列表（支持层级嵌套） ============ */

/** 每级列表的记号形态：ul disc→circle→square；ol decimal→alpha→roman（超过三级循环） */
const UL_MARKERS = ["list-disc", "list-[circle]", "list-[square]"]
const OL_MARKERS = ["list-decimal", "list-[lower-alpha]", "list-[lower-roman]"]

/** 一行列表条目的解析产物；depth 为缩进栈折算出的嵌套层级（0 = 顶层），导出供结构化块复用 */
export type MdListItem = {
  kind: "ul" | "ol" | "task"
  text: string
  checked?: boolean
  depth: number
}

/** 识别列表行（ul `-`/`*`/`+`、ol `1.`、task `- [x]`）；不处理缩进，由调用方测量 */
function matchListItem(trimmed: string): Omit<MdListItem, "depth"> | null {
  const bullet = trimmed.match(/^[-*+]\s+/)
  if (bullet) {
    const after = trimmed.slice(bullet[0].length)
    const taskMatch = after.match(/^\[([ xX])\]\s+(.*)$/)
    if (taskMatch) {
      return { kind: "task", text: taskMatch[2], checked: taskMatch[1] !== " " }
    }
    return { kind: "ul", text: after }
  }
  const ordered = trimmed.match(/^\d+\.\s+/)
  if (ordered) {
    return { kind: "ol", text: trimmed.slice(ordered[0].length) }
  }
  return null
}

/** 行首缩进宽度（空格 1、制表符按 4 折算） */
function indentWidth(line: string): number {
  const ws = /^[\t ]*/.exec(line)?.[0] ?? ""
  return ws.split("").reduce((sum, ch) => sum + (ch === "\t" ? 4 : 1), 0)
}

/**
 * 递归构建嵌套列表：同层连续条目按 ul/ol 族分组渲染成并列列表，
 * 更深条目挂进前一条目的 <li> 内（父项文本与子列表天然获得前置间隔）。
 * 返回渲染节点与消费到的下一个下标（depth 变浅时交回上层继续）。
 */
export function renderListLevel(
  items: MdListItem[],
  start: number,
  depth: number,
  keyBase: string,
  basePath: string | null = null
): { nodes: React.ReactNode[]; next: number } {
  const nodes: React.ReactNode[] = []
  const isOl = (kind: MdListItem["kind"]) => kind === "ol"
  let i = start
  while (i < items.length) {
    if (items[i].depth < depth) {
      break
    }
    if (items[i].depth > depth) {
      // 首条即比当前层更深（无父条目可挂）：容错跳过，不留悬空子列表
      i += 1
      continue
    }
    const olRun = isOl(items[i].kind)
    const entries: { item: MdListItem; children: React.ReactNode[] }[] = []
    while (i < items.length && items[i].depth === depth && isOl(items[i].kind) === olRun) {
      const item = items[i]
      i += 1
      let children: React.ReactNode[] = []
      if (i < items.length && items[i].depth > depth) {
        const sub = renderListLevel(items, i, depth + 1, `${keyBase}-${entries.length}`, basePath)
        children = sub.nodes
        i = sub.next
      }
      entries.push({ item, children })
    }
    const listKey = `${keyBase}-l${nodes.length}`
    const marker = (olRun ? OL_MARKERS : UL_MARKERS)[depth % 3]
    const listClass = cn(
      "flex flex-col pl-5",
      marker,
      depth === 0 ? "gap-1.5" : "mt-1.5 gap-1"
    )
    const body = entries.map(({ item, children }, j) => {
      const liKey = `${listKey}-${j}`
      if (item.kind === "task" && item.checked !== undefined) {
        return (
          <li key={liKey} className="list-none pl-0.5 leading-relaxed">
            <span className="flex items-start gap-2">
              <span
                aria-hidden="true"
                className={cn(
                  "mt-[0.2em] grid size-[0.9em] shrink-0 place-items-center rounded-sm border text-[0.7em] font-bold",
                  item.checked
                    ? "border-transparent bg-foreground text-background"
                    : "border-input"
                )}
              >
                {item.checked ? "✓" : ""}
              </span>
              <span className={cn(item.checked && "text-subtle-foreground line-through")}>
                {renderInline(item.text, liKey, basePath)}
              </span>
            </span>
            {children}
          </li>
        )
      }
      return (
        <li key={liKey} className="pl-0.5 leading-relaxed marker:text-subtle-foreground">
          {renderInline(item.text, liKey, basePath)}
          {children}
        </li>
      )
    })
    nodes.push(
      olRun ? (
        <ol key={listKey} className={listClass}>
          {body}
        </ol>
      ) : (
        <ul key={listKey} className={listClass}>
          {body}
        </ul>
      )
    )
  }
  return { nodes, next: i }
}

/** 非代码块的普通文本：标题 / 嵌套列表 / 任务列表 / 表格 / 引用 / 分隔线 / 段落（块级公式由外层拆出） */
function TextBlock({
  text,
  segKey,
  basePath,
}: {
  text: string
  segKey: string
  basePath: string | null
}) {
  const blocks: React.ReactNode[] = []
  const lines = text.split("\n")
  /** 当前聚合中的列表条目（含层级）与缩进栈（栈深即层级） */
  let listItems: MdListItem[] = []
  let listIndents: number[] = []
  let quoteLines: string[] = []

  const flush = () => {
    if (listItems.length > 0) {
      blocks.push(
        <div key={`${segKey}-ul${blocks.length}`} className="flex flex-col gap-1.5">
          {renderListLevel(listItems, 0, 0, `${segKey}-ul${blocks.length}`, basePath).nodes}
        </div>
      )
    }
    if (quoteLines.length > 0) {
      const key = `${segKey}-q${blocks.length}`
      blocks.push(
        <blockquote
          key={key}
          className="my-1 border-l-2 border-brand bg-muted py-2 pr-3 pl-3 leading-relaxed text-muted-foreground"
        >
          {quoteLines.map((line, i) => (
            <p key={`${key}-${i}`}>{renderInline(line, `${key}-${i}`, basePath)}</p>
          ))}
        </blockquote>
      )
    }
    listItems = []
    listIndents = []
    quoteLines = []
  }

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex]
    const line = rawLine.trimEnd()
    const trimmed = line.trim()
    if (!trimmed) {
      // 空行不立即截断列表：后一条仍是列表行时视为松散列表/跨空行嵌套，保持层级
      if (listItems.length > 0) {
        let probe = lineIndex + 1
        while (probe < lines.length && !lines[probe].trim()) {
          probe += 1
        }
        if (probe < lines.length && matchListItem(lines[probe].trim())) {
          continue
        }
      }
      flush()
      continue
    }

    // 分隔线：--- / *** / ___（至少 3 个，行内无其他字符）
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flush()
      blocks.push(
        <hr key={`${segKey}-hr-${blocks.length}`} className="my-3 border-border" />
      )
      continue
    }

    // 表格：当前行含 | 且下一行是分隔行
    if (trimmed.includes("|") && lineIndex + 1 < lines.length && isTableDivider(lines[lineIndex + 1])) {
      flush()
      const tableLines: string[] = []
      let cursor = lineIndex
      while (cursor < lines.length && lines[cursor].includes("|")) {
        tableLines.push(lines[cursor])
        cursor += 1
      }
      const table = parseTable(tableLines)
      if (table) {
        blocks.push(
          <TableView key={`${segKey}-tb-${blocks.length}`} table={table} basePath={basePath} />
        )
        lineIndex = cursor - 1
        continue
      }
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.*)$/)
    if (headingMatch) {
      flush()
      const level = headingMatch[1].length
      // 语义标题 + 宋体：页面本身无 h1，故 Markdown h1 映射到 h2，避免层级跳跃。
      // 字号阶梯必须始终大于等于正文（text-body 14px）且逐级递减，否则标题
      // 与正文无法区分（此前 h3 用 body-sm 13px，比正文还小）
      const Heading = level === 1 ? "h2" : level === 2 ? "h3" : "h4"
      blocks.push(
        <Heading
          key={`${segKey}-h${blocks.length}`}
          className={cn(
            "font-heading font-semibold leading-snug text-foreground",
            level === 1
              ? "mt-3 text-title-sm"
              : level === 2
                ? "mt-2.5 text-[0.9375rem]"
                : level === 3
                  ? "mt-2 text-body"
                  : "mt-1.5 text-body-sm"
          )}
        >
          {renderInline(headingMatch[2], `${segKey}-h${blocks.length}`, basePath)}
        </Heading>
      )
      continue
    }

    // 列表行（含嵌套）：缩进决定层级；引用/段落行先行截断
    const bullet = matchListItem(trimmed)
    if (bullet) {
      if (quoteLines.length > 0) {
        flush()
      }
      const indent = indentWidth(line)
      while (listIndents.length > 0 && listIndents[listIndents.length - 1] > indent) {
        listIndents.pop()
      }
      if (
        listIndents.length === 0 ||
        listIndents[listIndents.length - 1] < indent
      ) {
        listIndents.push(indent)
      }
      listItems.push({ ...bullet, depth: listIndents.length - 1 })
      continue
    }

    if (/^>\s?/.test(trimmed)) {
      if (listItems.length > 0) {
        flush()
      }
      quoteLines.push(trimmed.replace(/^>\s?/, ""))
      continue
    }

    // 普通段落行：截断列表/引用后成段
    flush()
    blocks.push(
      <p key={`${segKey}-${blocks.length}`} className="leading-relaxed">
        {renderInline(trimmed, `${segKey}-p${blocks.length}`, basePath)}
      </p>
    )
  }
  flush()

  return <div className="flex flex-col gap-2">{blocks}</div>
}

/* ============ 顶层：分段 ============ */

export function MdLite({
  text,
  final = false,
  onPreviewHtml,
  onPreviewMermaid,
  onOpenFile,
  linkHost,
  basePath,
}: {
  text: string
  /** 整条消息已生成结束（中断的未闭合 HTML 围栏也按完成处理） */
  final?: boolean
  /** 宿主提供的「在侧边栏预览 HTML」入口；缺省时卡片不出预览按钮（文档预览场景） */
  onPreviewHtml?: (html: HtmlBlockRef) => void
  /** 宿主提供的「在侧边栏展开 Mermaid」入口；缺省时卡片只保留限高拖拽查看 */
  onPreviewMermaid?: (mermaid: MermaidBlockRef) => void
  /** 宿主提供的「打开工作区文件」入口（A-27）：行内代码 / 本地链接中的文件引用可点击预览 */
  onOpenFile?: (path: string) => void
  /** 会话内跳转入口：外链 → 内置浏览器、附件引用 → 侧边栏预览、本地图片 → 内联预览；缺省保持新窗口 */
  linkHost?: MdLinkHost
  /** 当前文档的工作区相对路径（文档预览）：相对链接 / 图片按所在目录解析 */
  basePath?: string | null
}) {
  const segments = React.useMemo(() => {
    const parts = text.split("```")
    const nodes: React.ReactNode[] = []
    parts.forEach((part, i) => {
      if (i % 2 === 1) {
        // 代码块：首行可能是语言名（流式中未闭合的代码块也按代码块渲染）
        let lang = ""
        let code = part
        const newlineIndex = part.indexOf("\n")
        if (newlineIndex !== -1) {
          const first = part.slice(0, newlineIndex).trim()
          if (/^[\w+-]*$/.test(first)) {
            lang = first
            code = part.slice(newlineIndex + 1)
          }
        } else if (/^[\w+-]*$/.test(part.trim())) {
          lang = part.trim()
          code = ""
        }
        nodes.push(
          <FenceBlock
            key={`code-${i}`}
            code={code.replace(/\n$/, "")}
            lang={lang}
            closed={i < parts.length - 1}
            final={final}
            blockKey={`fence-${i}`}
            onPreviewHtml={onPreviewHtml}
            onPreviewMermaid={onPreviewMermaid}
          />
        )
        return
      }
      // 普通文本段：先拆出块级公式（$$...$$），再拆 LaTeX 括号公式（\[...\]，含未闭合尾部），剩余按行解析
      displayMathSegments(part).forEach((segment, j) => {
        if (segment.math) {
          nodes.push(
            <MathBlock
              key={`math-${i}-${j}`}
              tex={segment.text.trim()}
              closed={segment.closed}
            />
          )
          return
        }
        bracketMathSegments(segment.text).forEach((sub, k) => {
          if (sub.math) {
            nodes.push(
              <MathBlock
                key={`math-${i}-${j}-${k}`}
                tex={sub.text.trim()}
                closed={sub.closed}
              />
            )
          } else if (sub.text.trim()) {
            nodes.push(
              <TextBlock
                key={`text-${i}-${j}-${k}`}
                text={sub.text}
                segKey={`s${i}-${j}-${k}`}
                basePath={basePath ?? null}
              />
            )
          }
        })
      })
    })
    return nodes
  }, [text, final, onPreviewHtml, onPreviewMermaid, basePath])

  return (
    <LinkBaseContext.Provider value={basePath ?? null}>
      <FileRefContext.Provider value={onOpenFile ?? null}>
        <LinkHostContext.Provider value={linkHost ?? null}>
          <div className="flex flex-col gap-2 text-body leading-relaxed text-muted-foreground">
            {segments}
          </div>
        </LinkHostContext.Provider>
      </FileRefContext.Provider>
    </LinkBaseContext.Provider>
  )
}
