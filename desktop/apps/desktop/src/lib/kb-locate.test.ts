import { describe, expect, it } from "vitest"

import {
  LEGACY_SEGMENT_KEY,
  positionLabel,
  resolveLocateTarget,
  resolveSegmentKey,
  retrievalHitKey,
} from "./kb-locate"
import type { DocChunk, DocSegment, RetrievalHit } from "./types"

const hit = (overrides: Partial<RetrievalHit> = {}): RetrievalHit => ({
  docId: "d1",
  docName: "制度.md",
  tokens: 120,
  score: 0.9,
  chunkId: "c1",
  segmentId: "s1",
  chunkSeq: 3,
  segmentSeq: 2,
  title: "住宿标准",
  content: "正文",
  ...overrides,
})

const segment = (id: string, title: string): DocSegment => ({
  id,
  docId: "d1",
  seq: 1,
  title,
  content: "正文",
  tokens: 100,
  enabled: true,
})

const chunk = (id: string, segmentId: string | null): DocChunk => ({
  id,
  docId: "d1",
  seq: 1,
  title: "切片",
  content: "正文",
  tokens: 20,
  enabled: true,
  segmentId,
})

describe("retrievalHitKey", () => {
  it("优先分段 id，其次子切片，最后回退文档 + 标题 + 正文前缀", () => {
    expect(retrievalHitKey(hit())).toBe("s1")
    expect(retrievalHitKey(hit({ segmentId: undefined }))).toBe("c1")
    expect(retrievalHitKey(hit({ segmentId: undefined, chunkId: undefined }))).toBe(
      "d1:住宿标准:正文"
    )
  })
})

describe("positionLabel", () => {
  it("缺分片序号（旧会话）不展示", () => {
    expect(positionLabel(undefined, 2)).toBe("")
    expect(positionLabel(null, null)).toBe("")
  })

  it("有分片序号时带分段序号", () => {
    expect(positionLabel(3, 2)).toBe("#3 · 段 2")
    expect(positionLabel(3, undefined)).toBe("#3")
  })
})

describe("resolveLocateTarget", () => {
  it("缺 docId 时不可定位", () => {
    expect(resolveLocateTarget(hit({ docId: "" }))).toBeNull()
  })

  it("透传分段 / 子切片与标题", () => {
    expect(resolveLocateTarget(hit())).toEqual({
      docId: "d1",
      segmentId: "s1",
      chunkId: "c1",
      title: "住宿标准",
    })
  })
})

describe("resolveSegmentKey", () => {
  const segments = [segment("s1", "住宿标准"), segment("s2", "交通与审批")]
  const chunks = [chunk("c1", "s1"), chunk("c9", null)]

  it("分段仍在文档里 → 直接用分段 id", () => {
    expect(resolveSegmentKey({ docId: "d1", segmentId: "s1" }, segments, chunks)).toBe("s1")
  })

  it("分段已重切 → 按子切片归属兜底", () => {
    expect(
      resolveSegmentKey({ docId: "d1", segmentId: "gone", chunkId: "c1" }, segments, chunks)
    ).toBe("s1")
  })

  it("分段与切片都失效 → 按标题兜底", () => {
    expect(
      resolveSegmentKey({ docId: "d1", segmentId: "gone", title: "交通与审批" }, segments, chunks)
    ).toBe("s2")
  })

  it("旧数据无分段 → 归入未分段虚拟组", () => {
    expect(resolveSegmentKey({ docId: "d1", chunkId: "c9" }, segments, chunks)).toBe(
      LEGACY_SEGMENT_KEY
    )
    expect(resolveSegmentKey({ docId: "d1" }, segments, chunks)).toBe(LEGACY_SEGMENT_KEY)
  })
})
