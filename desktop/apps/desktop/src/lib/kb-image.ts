import { docImageRaw } from "./tauri"

/**
 * 知识库文档图片占位符（kbimg:）的解析与取图（图片处理阶段 0）。
 *
 * 正文占位符形如 `![图 1 · 第 3 页 · 销售趋势](kbimg:<docId>/<imageId>)`，
 * `imageId` 自带扩展名（即落盘文件名），据此确定 Blob MIME。
 * 解析规则必须与后端 `ingest.rs::parse_kb_image_ref` 共用同一套
 * （双端单测各自覆盖，禁止单端放宽）。
 */

/** `kbimg:` 引用允许的图片扩展名白名单（小写） */
const KB_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"])

/** id 段（docId / imageId）字符集：ASCII 字母数字与 `.` `_` `-` */
const KB_IMAGE_ID_PATTERN = /^[A-Za-z0-9._-]+$/

/** 已解析的 kbimg: 引用 */
export type KbImageRef = {
  docId: string
  imageId: string
  /** imageId 的扩展名（小写，来自白名单） */
  ext: string
}

/**
 * 解析 `kbimg:<docId>/<imageId>` 引用：
 * - 前缀 `kbimg:`；恰好一段 `docId/imageId`，两段均非空；
 * - 两段字符集均为 `[A-Za-z0-9._-]`（额外的 `/` / 空格 / `%` 编码因此被拒）；
 * - imageId 必须带已知图片扩展名（大小写不敏感，归一为小写）。
 * 非法输入返回 null（调用方按普通文本 / 破图占位处理）。
 */
export function parseKbImageToken(src: string): KbImageRef | null {
  if (!src.startsWith("kbimg:")) {
    return null
  }
  const rest = src.slice("kbimg:".length)
  const slash = rest.indexOf("/")
  if (slash <= 0 || slash === rest.length - 1) {
    return null
  }
  const docId = rest.slice(0, slash)
  const imageId = rest.slice(slash + 1)
  if (!KB_IMAGE_ID_PATTERN.test(docId) || !KB_IMAGE_ID_PATTERN.test(imageId)) {
    return null
  }
  const dot = imageId.lastIndexOf(".")
  if (dot <= 0 || dot === imageId.length - 1) {
    return null
  }
  const ext = imageId.slice(dot + 1).toLowerCase()
  if (!KB_IMAGE_EXTS.has(ext)) {
    return null
  }
  return { docId, imageId, ext }
}

/** 扩展名 → Blob MIME（未知扩展名返回空串；parse 已按白名单过滤，正常不会走到） */
export function mimeForExt(ext: string): string {
  switch (ext) {
    case "png":
      return "image/png"
    case "jpg":
    case "jpeg":
      return "image/jpeg"
    case "gif":
      return "image/gif"
    case "webp":
      return "image/webp"
    case "bmp":
      return "image/bmp"
    default:
      return ""
  }
}

/**
 * 从 Markdown 内容提取全部 `kbimg:` 引用：按出现顺序、同 (docId, imageId)
 * 去重。行内语法 `![alt](kbimg:...)` 的扫描口径与后端
 * `ingest.rs::extract_kb_image_refs` 一致：非法引用与远程 / data 图片不收。
 */
export function extractKbImageTokens(content: string): KbImageRef[] {
  const refs: KbImageRef[] = []
  const seen = new Set<string>()
  let cursor = 0
  while (cursor + 1 < content.length) {
    if (content[cursor] !== "!" || content[cursor + 1] !== "[") {
      cursor += 1
      continue
    }
    const altStart = cursor + 2
    const altEnd = content.indexOf("]", altStart)
    if (altEnd < 0) {
      break
    }
    if (content[altEnd + 1] !== "(") {
      cursor += 1
      continue
    }
    const urlStart = altEnd + 2
    const urlEnd = content.indexOf(")", urlStart)
    if (urlEnd < 0) {
      break
    }
    const ref = parseKbImageToken(content.slice(urlStart, urlEnd))
    if (ref) {
      const key = kbImageCacheKey(ref.docId, ref.imageId)
      if (!seen.has(key)) {
        seen.add(key)
        refs.push(ref)
      }
      cursor = urlEnd + 1
    } else {
      cursor += 1
    }
  }
  return refs
}

/** resolver 缓存键（会话内同一图片只取一次字节） */
export function kbImageCacheKey(docId: string, imageId: string): string {
  return `${docId}/${imageId}`
}

/** 已解析的 blob URL 缓存：键为 `docId/imageId`；图片数量受每文档上限约束，不做 LRU */
const resolveCache = new Map<string, Promise<string | null>>()

/** 清空 blob URL 缓存（测试重置用；正常会话不主动失效已渲染图片） */
export function clearKbImageCache(): void {
  resolveCache.clear()
}

/**
 * 解析 `kbimg:` 引用到 blob URL：`doc_image_raw` 取原始字节 → Blob →
 * URL.createObjectURL。成功结果缓存（会话切换不主动 revoke）；失败返回
 * null 且不缓存失败，下次渲染可重试。
 */
export async function resolveKbImage(src: string): Promise<string | null> {
  const ref = parseKbImageToken(src)
  if (!ref) {
    return null
  }
  const key = kbImageCacheKey(ref.docId, ref.imageId)
  const cached = resolveCache.get(key)
  if (cached) {
    return cached
  }
  const pending = (async () => {
    try {
      const bytes = await docImageRaw(ref.docId, ref.imageId)
      return URL.createObjectURL(new Blob([bytes], { type: mimeForExt(ref.ext) }))
    } catch {
      return null
    }
  })()
  resolveCache.set(key, pending)
  void pending.then((url) => {
    if (url === null) {
      resolveCache.delete(key)
    }
  })
  return pending
}
