/**
 * 会话回答里的文件引用识别（A-27）：MdLite 的行内代码 / 本地链接与
 * 消息级「声称已生成但未写入」提示共用同一套判定。
 *
 * 只认工作区相对路径 + 已知扩展名，显式拒绝外部 URL、协议、盘符绝对路径、
 * 绝对路径与 `..` 段；正则不追求完整 Markdown 语义，目标是低误报。
 */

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

/**
 * 把一段候选文本归一成工作区相对文件路径；不是工作区文件引用返回 null。
 * 支持 `file.md`、`docs/file.md`、`file.md#anchor` 这类形式。
 */
export function fileRefPath(raw: string): string | null {
  let text = raw.trim().replace(/^<|>$/g, "")
  if (!text) return null
  // 行内代码里常见「python temp/fetch.py」这类命令：内部空白直接不认，
  // 换取更低误报（带空格的文件名走 Markdown 链接同样不支持）。
  if (/\s/.test(text)) return null
  // http(s) / mailto / file / 盘符（C:）等协议或绝对路径一律不认
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return null
  text = text.split("#")[0].split("?")[0].trim()
  if (!text) return null
  const normalized = text.replace(/\\/g, "/").replace(/^\.\//, "")
  if (
    normalized.startsWith("/") ||
    normalized.split("/").some((segment) => segment === "..")
  ) {
    return null
  }
  const name = normalized.split("/").pop() ?? ""
  if (!name || name.startsWith(".")) return null
  const dot = name.lastIndexOf(".")
  if (dot <= 0 || dot === name.length - 1) return null
  const ext = name.slice(dot + 1).toLowerCase()
  return FILE_EXTENSIONS.has(ext) ? normalized : null
}

/** 行内代码 / Markdown 本地链接中的文件引用（去重，按出现顺序） */
export function extractFileRefs(text: string): string[] {
  // 代码围栏里的内容不是「回答引用的文件」，先整段剥掉（未闭合围栏留待流式结束）
  const withoutFences = text.replace(/```[\s\S]*?```/g, "")
  const refs: string[] = []
  const seen = new Set<string>()
  const push = (raw: string) => {
    const path = fileRefPath(raw)
    if (path && !seen.has(path)) {
      seen.add(path)
      refs.push(path)
    }
  }
  for (const match of withoutFences.matchAll(/`([^`\n]+)`/g)) {
    push(match[1])
  }
  for (const match of withoutFences.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    push(match[1])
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
