/**
 * 附件内联口径（与 Rust `attach::INLINE_TEXT_MAX_BYTES` 对齐）。
 *
 * 参考 ZCode `INLINE_TEXT_ATTACHMENT_MAX_BYTES = 64 * 1024`：小文本随消息内联，
 * 大文本 / 文档 / 图片只给附件库路径，由模型用 read_file 按需读取：
 * - 大文本避免首帧被超长 prompt 拖慢，也避免模型无需工具、过程流空白；
 * - PDF / Office / 图片由 read_file 提取正文或触发视觉转写，读取步骤可见。
 */
export const ATTACH_INLINE_MAX_BYTES = 64 * 1024

/** 达到该大小即提示用户本轮的读取策略（避免误判卡死） */
export const ATTACH_NOTICE_BYTES = 32 * 1024

/** 与后端 `ingest::detect_doc_type` 的非文本分支对齐：这些扩展名不会内联 */
const BINARY_DOC_OR_IMAGE_EXT =
  /\.(pdf|docx?|xlsx?|pptx?|ods|png|jpe?g|webp|gif|bmp)$/i

/**
 * 该附件是否会由后端内联正文（用于前端上下文估算与提示）。
 * 与后端一致：仅纯文本类且不超过 64 KiB；文档 / 图片走路径引用。
 */
export function isInlineTextAttachment(ref: {
  kind: string
  name: string
  size?: number
}): boolean {
  if (ref.kind !== "attach") {
    return false
  }
  const size = ref.size ?? 0
  if (size <= 0 || size > ATTACH_INLINE_MAX_BYTES) {
    return false
  }
  return !BINARY_DOC_OR_IMAGE_EXT.test(ref.name)
}
