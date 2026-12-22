/**
 * 会话附件的视觉门槛：图片 / PDF 需要视觉模型转写（PDF 按产品口径一并归入，
 * 文本模型下只允许 Office 与纯文本附件）。与 Rust `attach.rs` 的
 * `vision_blocked_block` 同口径——前端在添加 / 发送时拦截，后端在轮首兜底。
 */

/** 需要视觉能力的附件扩展名（与 Rust ingest::detect_doc_type 的 Image / Pdf 清单对齐） */
export const VISION_ATTACHMENT_RE = /\.(png|jpe?g|gif|webp|bmp|ico|pdf)$/i

export function needsVisionAttachment(path: string): boolean {
  return VISION_ATTACHMENT_RE.test(path.trim())
}

/** 文本模型下图片 / PDF 附件被拒时的统一说明（modelLabel 为会话模型 modelId） */
export function visionAttachmentReason(modelLabel: string): string {
  return `当前会话模型「${modelLabel || "未选择"}」是文本模型，不支持图片 / PDF 附件；请切换到支持视觉的模型，或仅添加 Office / 纯文本附件`
}

export type AttachmentGate = {
  allowed: string[]
  rejected: { name: string; reason: string }[]
}

/** 按会话模型是否支持视觉拆分待导入路径；视觉模型全部放行 */
export function splitAttachmentsByVision(
  paths: string[],
  vision: boolean,
  modelLabel: string
): AttachmentGate {
  if (vision) {
    return { allowed: [...paths], rejected: [] }
  }
  const reason = visionAttachmentReason(modelLabel)
  const allowed: string[] = []
  const rejected: { name: string; reason: string }[] = []
  for (const path of paths) {
    if (needsVisionAttachment(path)) {
      rejected.push({ name: fileNameOf(path), reason })
    } else {
      allowed.push(path)
    }
  }
  return { allowed, rejected }
}

/** 附件 id 格式（与 Rust attach::valid_id 同口径）：att-<毫秒>-<序号> */
const ATTACHMENT_ID_RE = /^att-\d+-\d+$/

/** Markdown 链接 / 图片里的附件引用 `attach:<id>` → 附件 id；不是附件引用返回 null */
export function attachmentIdFromToken(src: string): string | null {
  const match = src.trim().match(/^attach:([A-Za-z0-9_-]+)$/)
  return match ? match[1] : null
}

/** 附件库相对路径 `att-<毫秒>-<序号>/<name>` → 附件 id；其它路径返回 null */
export function attachmentIdFromPath(path: string): string | null {
  const segments = path
    .split("/")
    .flatMap((segment) => segment.split(String.fromCharCode(92)))
    .filter((segment) => segment !== "" && segment !== ".")
  if (segments.length !== 2) {
    return null
  }
  const [id, name] = segments
  return ATTACHMENT_ID_RE.test(id) && name ? id : null
}

function fileNameOf(path: string): string {
  const normalized = path.split(String.fromCharCode(92)).join("/")
  return normalized.slice(normalized.lastIndexOf("/") + 1) || path
}
