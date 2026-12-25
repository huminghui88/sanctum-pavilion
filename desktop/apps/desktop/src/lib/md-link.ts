/**
 * Markdown 行内链接词法（MdLite 与文件引用检测共用）。
 *
 * 标准 Markdown 只认紧邻的半角 `[text](url)`，且 url 不含空白；中文模型经常
 * 输出全角括号 `[text]（url）`、带空格的文件名、`] (` 之间的空白、`<url>` 与
 * title 等变体，整段会回退成纯文本。这里放宽词法，但「目标是否可渲染」交给
 * 调用方判定——避免把中文正文里 `[说明]（注释）` 这类写法误判成链接。
 */

export type ParsedInlineLink = {
  /** 结束位置（不含） */
  end: number
  /** 图片语法 ![alt](src) */
  image: boolean
  /** 链接文字（已去转义，未解析行内标记） */
  label: string
  /** 目标（已去 title / 尖括号 / 首尾空白与转义） */
  href: string
  /** 可选 title（`"标题"` / `'标题'`） */
  title?: string
  /** 原文片段，供不识别目标时原样回退 */
  raw: string
  /** 分隔符是否为全角括号 */
  fullWidth: boolean
  /** `]` 与分隔符之间是否有空白（中文里 `[1] (注释)` 这类写法需额外校验目标） */
  spaced: boolean
}

const isSpace = (ch: string) => ch === " " || ch === "\t" || ch === "\u3000"

function isEscaped(text: string, index: number): boolean {
  let slashes = 0
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    slashes += 1
  }
  return slashes % 2 === 1
}

function unescapeMarkdown(text: string): string {
  return text.replace(/\\([\\[\]()<>])/g, "$1")
}

/** 拆出 URL 末尾的可选 title（`url "标题"` / `url '标题'`） */
function splitHrefTitle(raw: string): { href: string; title?: string } {
  const text = raw.trim()
  if (!text) {
    return { href: "" }
  }
  const quote = text[text.length - 1]
  if (quote === '"' || quote === "'") {
    const start = text.lastIndexOf(quote, text.length - 2)
    if (start > 0 && isSpace(text[start - 1])) {
      return {
        href: text.slice(0, start).trim(),
        title: text.slice(start + 1, text.length - 1),
      }
    }
  }
  return { href: text }
}

/**
 * 从 `start`（指向 `[` 或 `![` 的 `!`）解析一条行内链接。
 * 解析失败返回 null，调用方按普通文本输出。
 */
export function parseInlineLinkAt(text: string, start: number): ParsedInlineLink | null {
  if (start < 0 || start >= text.length || isEscaped(text, start)) {
    return null
  }
  let cursor = start
  let image = false
  if (text[cursor] === "!") {
    if (text[cursor + 1] !== "[") {
      return null
    }
    image = true
    cursor += 1
  }
  if (text[cursor] !== "[") {
    return null
  }

  // 链接文字 / 图片 alt：到未转义的 ] 为止，不允许跨行
  let index = cursor + 1
  let label = ""
  while (index < text.length) {
    const ch = text[index]
    if (ch === "\\" && index + 1 < text.length) {
      label += text[index] + text[index + 1]
      index += 2
      continue
    }
    if (ch === "]") {
      break
    }
    if (ch === "\n" || ch === "\r") {
      return null
    }
    label += ch
    index += 1
  }
  if (text[index] !== "]") {
    return null
  }

  // 分隔符：允许 `] (` / 全角括号（中文标点习惯）
  let open = index + 1
  while (open < text.length && isSpace(text[open])) {
    open += 1
  }
  const spaced = open > index + 1
  const opener = text[open]
  if (opener !== "(" && opener !== "（") {
    return null
  }
  const fullWidth = opener === "（"
  const closer = fullWidth ? "）" : ")"

  let body = open + 1
  while (body < text.length && isSpace(text[body])) {
    body += 1
  }

  // 尖括号包裹：`(<路径 含空格.svg>)`，内部允许空白
  let angleWrapped = false
  let hrefRaw = ""
  if (text[body] === "<") {
    angleWrapped = true
    body += 1
    let closed = false
    while (body < text.length) {
      const ch = text[body]
      if (ch === "\n" || ch === "\r") {
        return null
      }
      if (ch === ">") {
        closed = true
        body += 1
        break
      }
      hrefRaw += ch
      body += 1
    }
    if (!closed) {
      return null
    }
  }

  // 其余部分：URL 主体 + 可选 title，同种括号按嵌套计数（如 foo(1).svg）
  let depth = 0
  let tail = ""
  while (body < text.length) {
    const ch = text[body]
    if (ch === "\n" || ch === "\r") {
      return null
    }
    if (ch === "\\" && body + 1 < text.length) {
      tail += text[body] + text[body + 1]
      body += 2
      continue
    }
    if (!fullWidth && ch === "(") {
      depth += 1
      tail += ch
      body += 1
      continue
    }
    if (fullWidth && ch === "（") {
      depth += 1
      tail += ch
      body += 1
      continue
    }
    if (ch === closer) {
      if (depth === 0) {
        break
      }
      depth -= 1
      tail += ch
      body += 1
      continue
    }
    tail += ch
    body += 1
  }
  if (depth !== 0 || text[body] !== closer) {
    return null
  }

  let href: string
  let title: string | undefined
  if (angleWrapped) {
    const trimmedTail = tail.trim()
    if (trimmedTail) {
      const titleMatch = trimmedTail.match(/^(["'])(.*)\1$/)
      if (!titleMatch) {
        return null
      }
      title = unescapeMarkdown(titleMatch[2])
    }
    href = hrefRaw.trim()
  } else {
    const parsed = splitHrefTitle(hrefRaw + tail)
    href = parsed.href
    title = parsed.title
  }
  if (!href) {
    return null
  }

  const end = body + 1
  return {
    end,
    image,
    label: unescapeMarkdown(label),
    href: unescapeMarkdown(href),
    title: title ? unescapeMarkdown(title) : undefined,
    raw: text.slice(start, end),
    fullWidth,
    spaced,
  }
}

/** 从 from 起找到下一个可作为链接起点的 `[` / `![`（跳过反斜杠转义） */
export function findInlineLinkStart(text: string, from: number): number {
  for (let i = Math.max(0, from); i < text.length; i += 1) {
    const ch = text[i]
    if (ch === "[" && !isEscaped(text, i)) {
      return i
    }
    if (ch === "!" && text[i + 1] === "[" && !isEscaped(text, i)) {
      return i
    }
  }
  return -1
}

/**
 * 文档内相对链接 → 工作区相对路径：以 `baseDir` 所在目录为基准归一并允许
 * `../`（越出工作区根返回 null）。绝对路径 / 协议目标不参与拼接。
 */
export function resolveDocRelative(
  baseDir: string | null | undefined,
  href: string
): string | null {
  const target = href.replace(/\\/g, "/")
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) {
    return null
  }
  const segments = (baseDir ?? "").replace(/\\/g, "/").split("/").filter(Boolean)
  // 去掉当前文件名，得到所在目录
  if (segments.length > 0) {
    segments.pop()
  }
  for (const part of target.split("/")) {
    if (!part || part === ".") {
      continue
    }
    if (part === "..") {
      if (segments.length === 0) {
        return null
      }
      segments.pop()
      continue
    }
    segments.push(part)
  }
  return segments.length > 0 ? segments.join("/") : null
}
