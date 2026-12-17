/**
 * 产出页分类：区分「有效产出」与「过程文件」。
 *
 * 背景：智能体干完一件事常在过程中落盘辅助脚本（如生成 xlsx 前的 .py）、
 * 中间数据与调试文件，它们全部进产出页会让页面充斥无效条目。本模块在
 * 渲染期对真实写入记录做判定（历史会话即时生效，无需数据迁移）：
 *
 * 1. 显式声明：write_file / edit_file 的 temporary=true 直接判为过程（最优先）；
 * 2. 临时特征：temp/tmp 等路径段、temp_ 调试_ 等文件名前缀 → 过程；
 * 3. 文档 / 媒体扩展名白名单 → 产出（对齐 session-drawer 的查看器类目口径）；
 * 4. 其余（脚本类扩展名与未知类型）：被本轮回答正文引用 → 产出（用户点名要
 *    的脚本），未引用 → 过程。
 */

export type ArtifactRole = "artifact" | "process"

/** 规范化路径分隔符：步骤 payload 里 Windows / POSIX 两种写法都可能出现 */
function toSegments(path: string): string[] {
  return path.split(/[\\/]+/).filter(Boolean)
}

/** 临时目录段（大小写不敏感）：位于任意层级即判过程 */
const TEMP_SEGMENT_RE = /^(temp|tmp|temporary|cache|scratch|scratchpad|intermediate|node_modules|\.cache)$/i

/** 临时文件名前缀：常见于模型自建的辅助 / 调试脚本 */
const TEMP_NAME_PREFIX_RE = /^(temp_|tmp_|debug_|check_|scratch_|~\$)/i

/** 临时文件名后缀：编辑器 / 进程的中间残留 */
const TEMP_NAME_SUFFIX_RE = /\.(tmp|bak|orig|swp|swo|part|crdownload|lock|pid)$/i

/** 有效产出扩展名白名单：文档 / 表格 / 演示 / PDF / 图像 / 音视频 / 归档 */
const DELIVERABLE_EXTS = new Set([
  "md", "markdown", "mdx",
  "html", "htm", "xhtml",
  "txt", "rtf",
  "doc", "docx", "odt",
  "xls", "xlsx", "ods",
  "csv", "tsv",
  "ppt", "pptx", "odp",
  "pdf", "epub",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff", "svg",
  "mp3", "wav", "mp4", "mov",
  "zip", "rar", "7z", "tar", "gz",
])

/**
 * 引用检测：文件名或路径是否出现在本轮最终回答正文中。
 * 边界约束防止 data.py 误中 mydata.py：文件名前不允许字母 / 数字 /
 * 下划线 / 连字符 / 点 / 斜杠（路径字符），后不允许字母 / 数字 / 下划线 / 点
 * （中文与标点都是合法分隔）。
 */
function isReferenced(text: string, path: string): boolean {
  const name = toSegments(path).pop() ?? path
  const candidates = [path, name].filter((candidate) => candidate.length > 0)
  return candidates.some((candidate) => {
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
    const re = new RegExp(`(^|[^A-Za-z0-9_\\-.\\\\/~])${escaped}($|[^A-Za-z0-9_.])`)
    return re.test(text)
  })
}

export function classifyWrittenArtifact(input: {
  /** 工作区相对路径（步骤 payload.path） */
  path: string
  /** 后端显式声明的临时标记（旧消息缺省） */
  temporary?: boolean
  /** 本轮最终回答正文（引用兜底的判定素材；缺省视为无引用） */
  finalText?: string
}): ArtifactRole {
  if (input.temporary === true) {
    return "process"
  }
  const segments = toSegments(input.path)
  const name = segments[segments.length - 1] ?? ""
  if (
    segments.some((segment) => TEMP_SEGMENT_RE.test(segment)) ||
    TEMP_NAME_PREFIX_RE.test(name) ||
    TEMP_NAME_SUFFIX_RE.test(name)
  ) {
    return "process"
  }
  const ext = name.includes(".") ? (name.split(".").pop() ?? "").toLowerCase() : ""
  if (DELIVERABLE_EXTS.has(ext)) {
    return "artifact"
  }
  // 脚本 / 数据 / 未知类型：被本轮回答显式引用才算交付（如「帮我写个脚本」）
  const text = input.finalText?.trim()
  if (text && isReferenced(text, input.path)) {
    return "artifact"
  }
  return "process"
}
