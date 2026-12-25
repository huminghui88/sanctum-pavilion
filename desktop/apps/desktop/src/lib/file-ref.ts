/**
 * 会话回答里的文件引用识别（A-27）：MdLite 的行内代码 / 本地链接与
 * 消息级「声称已生成但未写入」提示共用同一套判定。
 *
 * 默认只认工作区相对路径 + 已知扩展名，显式拒绝外部 URL、协议、盘符绝对路径、
 * 绝对路径与 `..` 段；正则不追求完整 Markdown 语义，目标是低误报。
 * 明确写在 Markdown 链接里的目标可放宽（allowSpaces / lenient / baseDir）：
 * 用户意图已经由链接语法表达，文件名带空格、脚本类扩展名不应再被拦下。
 */

import { findInlineLinkStart, parseInlineLinkAt, resolveDocRelative } from "./md-link"

const FILE_EXTENSIONS = new Set([
  // 文档 / 表格 / 演示 / 文本
  "md",
  "markdown",
  "txt",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "html",
  "htm",
  "xml",
  "yaml",
  "yml",
  "pdf",
  "docx",
  "doc",
  "xlsx",
  "xls",
  "pptx",
  "ppt",
  // 图片
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "tif",
  "tiff",
  "svg",
  // 压缩包
  "zip",
  "rar",
  "7z",
  "tar",
  "gz",
  // 代码 / 脚本 / 配置
  "py",
  "js",
  "jsx",
  "ts",
  "tsx",
  "sh",
  "ps1",
  "bat",
  "sql",
  "css",
  "scss",
  "less",
  "go",
  "rs",
  "java",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "toml",
  "ini",
  "conf",
  "log",
])

/** 明确写在链接里时也认的无扩展名文件 */
const NO_EXTENSION_FILES = new Set([
  "makefile",
  "dockerfile",
  "containerfile",
  "procfile",
  "gemfile",
  "rakefile",
  "vagrantfile",
  "license",
  "readme",
  "changelog",
])

export type FileRefOptions = {
  /** 链接目标允许空白（文件名带空格）；行内代码保持拒绝，避免命令误判 */
  allowSpaces?: boolean
  /** 放宽扩展名白名单（明确写出的 Markdown 链接） */
  lenient?: boolean
  /** 当前文档的工作区相对路径：相对链接以它所在目录为基准 */
  baseDir?: string | null
}

/** URL 编码解码（非法序列保持原文，避免抛错） */
function decodeTarget(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** 去掉空段与 `.` 段（`..` 需在调用前判定越界） */
function collapseSegments(path: string): string {
  const segments: string[] = []
  for (const part of path.split("/")) {
    if (!part || part === ".") {
      continue
    }
    if (part === "..") {
      segments.pop()
      continue
    }
    segments.push(part)
  }
  return segments.join("/")
}

function stripTargetDecorations(raw: string): string {
  let text = raw.trim()
  if (text.startsWith("<") && text.endsWith(">")) {
    text = text.slice(1, -1).trim()
  }
  return text
}

/** 去掉 query / fragment（`%23` 属于文件名，先拆再解码） */
function stripQueryAndFragment(text: string): string {
  return text.split("#")[0].split("?")[0].trim()
}

/**
 * 把一段候选文本归一成工作区相对文件路径；不是工作区文件引用返回 null。
 * 支持 `file.md`、`docs/file.md`、`file.md#anchor`、`<my file.md>`。
 */
export function fileRefPath(raw: string, options: FileRefOptions = {}): string | null {
  let text = stripTargetDecorations(raw)
  if (!text) return null
  text = stripQueryAndFragment(text)
  text = decodeTarget(text)
  if (!text) return null
  // http(s) / mailto / file / attach / 盘符（C:）等协议或绝对路径一律不认
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return null
  // 行内代码里常见「python temp/fetch.py」这类命令：内部空白直接不认，
  // 换取更低误报；Markdown 链接允许文件名带空格（显式意图）。
  if (!options.allowSpaces && /\s/.test(text)) return null

  let normalized = text.replace(/\\/g, "/")
  if (options.baseDir) {
    const joined = resolveDocRelative(options.baseDir, normalized)
    if (!joined) return null
    normalized = joined
  } else {
    if (
      normalized.startsWith("/") ||
      normalized.split("/").some((segment) => segment === "..")
    ) {
      return null
    }
    normalized = collapseSegments(normalized)
  }
  if (!normalized || normalized.startsWith("/")) return null

  const name = normalized.split("/").pop() ?? ""
  if (!name || name.startsWith(".")) return null
  const dot = name.lastIndexOf(".")
  if (dot <= 0 || dot === name.length - 1) {
    return options.lenient && NO_EXTENSION_FILES.has(name.toLowerCase())
      ? normalized
      : null
  }
  const ext = name.slice(dot + 1).toLowerCase()
  if (options.lenient) {
    return /^[a-z0-9]{1,10}$/.test(ext) ? normalized : null
  }
  return FILE_EXTENSIONS.has(ext) ? normalized : null
}

/**
 * 识别 `file://` / 盘符 / 类 Unix 绝对路径，返回去掉协议后的原始绝对路径
 * （只做词法归一，不读文件、不校验工作区归属；归属转换见
 * `workspaceRelFromAbsolute`）。
 */
export function absoluteFileTarget(raw: string): string | null {
  let text = stripTargetDecorations(raw)
  if (!text) return null
  text = stripQueryAndFragment(text)
  text = decodeTarget(text)
  if (!text) return null
  const fileUrl = text.match(/^file:\/\/(.*)$/i)
  if (fileUrl) {
    const rest = fileUrl[1]
    // `file://server/share` 这类 UNC 主机名不处理
    if (!rest.startsWith("/")) return null
    const withoutRoot = rest.slice(1)
    return /^[A-Za-z]:[\\/]/.test(withoutRoot) ? withoutRoot : `/${withoutRoot}`
  }
  if (
    /^[A-Za-z]:[\\/]/.test(text) ||
    /^\\\\/.test(text) ||
    text.startsWith("/")
  ) {
    return text
  }
  return null
}

/** 绝对路径归一化：分隔符统一、折叠 `.`/`..`、保留盘符 / 根斜杠 */
function normalizeAbsolute(path: string): string {
  const unified = path.replace(/\\/g, "/")
  const driveMatch = unified.match(/^[A-Za-z]:\//)
  const drive = driveMatch ? driveMatch[0] : ""
  const body = drive
    ? unified.slice(drive.length)
    : unified.replace(/^\/+/, "")
  const segments: string[] = []
  for (const part of body.split("/")) {
    if (!part || part === ".") {
      continue
    }
    if (part === "..") {
      segments.pop()
      continue
    }
    segments.push(part)
  }
  const joined = segments.join("/")
  if (drive) {
    return joined ? `${drive}${joined}` : drive
  }
  return joined ? `/${joined}` : "/"
}

/**
 * 绝对路径 → 工作区相对路径：只接受落在某个根目录内部的文件（前缀匹配，
 * Windows 大小写不敏感）。根外返回 null，由调用方给出明确提示。
 */
export function workspaceRelFromAbsolute(raw: string, roots: string[]): string | null {
  const absolute = absoluteFileTarget(raw)
  if (!absolute || roots.length === 0) return null
  const target = normalizeAbsolute(absolute)
  const targetLower = target.toLowerCase()
  for (const root of roots) {
    const normalizedRoot = normalizeAbsolute(root).replace(/\/+$/, "")
    if (!normalizedRoot || normalizedRoot === "/") continue
    const rootLower = normalizedRoot.toLowerCase()
    if (targetLower === rootLower) continue
    if (targetLower.startsWith(`${rootLower}/`)) {
      return target.slice(normalizedRoot.length + 1) || null
    }
  }
  return null
}

/**
 * 行内代码里的文件引用：整段就是路径，或整段是一条 Markdown 链接
 * （模型把交付链接包进反引号的常见写法）。
 */
export function fileRefFromCode(code: string, baseDir?: string | null): string | null {
  const direct = fileRefPath(code, { baseDir })
  if (direct) return direct
  const trimmed = code.trim()
  const link = parseInlineLinkAt(trimmed, 0)
  if (link && !link.image && link.end === trimmed.length) {
    return fileRefPath(link.href, { allowSpaces: true, lenient: true, baseDir })
  }
  return null
}

/** 行内代码 / Markdown 本地链接中的文件引用（去重，按出现顺序） */
export function extractFileRefs(text: string): string[] {
  // 代码围栏里的内容不是「回答引用的文件」，先整段剥掉（未闭合围栏留待流式结束）
  const withoutFences = text.replace(/```[\s\S]*?```/g, "")
  const refs: string[] = []
  const seen = new Set<string>()
  const push = (path: string | null) => {
    if (path && !seen.has(path)) {
      seen.add(path)
      refs.push(path)
    }
  }
  for (const match of withoutFences.matchAll(/`([^`\n]+)`/g)) {
    push(fileRefFromCode(match[1]))
  }
  let cursor = 0
  while (cursor < withoutFences.length) {
    const start = findInlineLinkStart(withoutFences, cursor)
    if (start === -1) break
    const link = parseInlineLinkAt(withoutFences, start)
    if (!link) {
      cursor = start + 1
      continue
    }
    push(fileRefPath(link.href, { allowSpaces: true, lenient: true }))
    cursor = link.end
  }
  return refs
}

/** 回答是否出现「已生成 / 已写入 / 已保存」类交付声明 */
export function hasFileClaim(text: string): boolean {
  return /(已生成|已写入|已保存|已创建|生成(?:了)?(?:文档|文件|报告)|写入(?:了)?(?:文件|文档)|保存(?:到|为))/.test(
    text
  )
}

/** 与后端 written 路径同口径：`\` → `/`、去 `./` 前缀 */
export function normalizeFileRef(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "")
}
