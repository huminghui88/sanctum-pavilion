/**
 * 检索命中定位：证据卡 / 检索调试面板 → 设置页「知识文档」抽屉「切片管理」。
 *
 * 口径单一事实源：
 * - 去重键 = `segmentId ?? chunkId`（与后端装配阶段、工具层、多轮合并一致）；
 * - 位置标签 = `#分片序号 · 段 分段序号`（与诊断候选的 `chunkPositionLabel` 同格式）。
 *
 * 纯函数（无 React / 无后端依赖），便于单测。
 */
import type { DocChunk, DocSegment, RetrievalHit } from "./types"

/** 旧数据（无分段归属）在抽屉里归入的虚拟分组键（与切片页签分组口径一致） */
export const LEGACY_SEGMENT_KEY = "__legacy__"

/** 命中分段的去重键：分段优先，旧数据无分段回退子切片，再回退文档 + 标题 + 正文前缀 */
export function retrievalHitKey(hit: Pick<RetrievalHit, "segmentId" | "chunkId" | "docId" | "title" | "content">): string {
  if (hit.segmentId) {
    return hit.segmentId
  }
  if (hit.chunkId) {
    return hit.chunkId
  }
  return `${hit.docId}:${hit.title || ""}:${(hit.content ?? "").slice(0, 48)}`
}

/** 命中位置标签：缺序号（旧会话消息）时返回空串，调用方不展示 */
export function positionLabel(
  chunkSeq?: number | null,
  segmentSeq?: number | null
): string {
  if (chunkSeq === undefined || chunkSeq === null) {
    return ""
  }
  const chunk = `#${chunkSeq}`
  return segmentSeq === undefined || segmentSeq === null ? chunk : `${chunk} · 段 ${segmentSeq}`
}

/** 定位目标（设置页文档抽屉用）：文档 id 必填，分段 / 子切片可能缺省 */
export type DocLocateTarget = {
  docId: string
  segmentId?: string
  chunkId?: string
  /** 分段标题（抽屉里用于兜底选中） */
  title?: string
}

/** 由检索命中构造定位目标 */
export function resolveLocateTarget(hit: RetrievalHit): DocLocateTarget | null {
  if (!hit.docId) {
    return null
  }
  return {
    docId: hit.docId,
    segmentId: hit.segmentId,
    chunkId: hit.chunkId,
    title: hit.title?.trim() || undefined,
  }
}

/**
 * 命中应落在哪个分段分组：分段仍在当前文档里 → 分段 id；
 * 旧数据（无 segmentId）或分段已重切不存在 → 虚拟「未分段」组。
 * 与文档抽屉的 `groups` 派生口径一致（`knowledge-docs-panel.tsx`）。
 */
export function resolveSegmentKey(
  target: DocLocateTarget,
  segments: DocSegment[],
  chunks: DocChunk[]
): string {
  const segmentId = target.segmentId
  if (segmentId && segments.some((segment) => segment.id === segmentId)) {
    return segmentId
  }
  // 有 chunkId 时用切片归属兜底（命中的子切片可能比命中记录更可信）
  const chunk = target.chunkId
    ? chunks.find((item) => item.id === target.chunkId)
    : undefined
  if (chunk?.segmentId && segments.some((segment) => segment.id === chunk.segmentId)) {
    return chunk.segmentId
  }
  // 命中分段标题匹配（重切后 id 变了但标题常保留）
  if (target.title) {
    const byTitle = segments.find((segment) => segment.title === target.title)
    if (byTitle) {
      return byTitle.id
    }
  }
  return LEGACY_SEGMENT_KEY
}