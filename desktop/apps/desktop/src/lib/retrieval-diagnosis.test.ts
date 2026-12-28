import { describe, expect, it } from "vitest"

import {
  chunkPositionLabel,
  countCandidates,
  DROP_REASON_HINTS,
  DROP_REASON_LABELS,
  formatRatio,
  formatScore,
  normalizeDiagnosis,
  normalizeSearchOutcome,
  splitCandidates,
  type CandidateDiagnosis,
} from "./retrieval-diagnosis"

const candidate = (
  chunkId: string,
  overrides: Partial<CandidateDiagnosis> = {}
): CandidateDiagnosis => ({
  chunkId,
  chunkSeq: 1,
  segmentId: null,
  segmentSeq: null,
  docId: "d1",
  docName: "样本.md",
  title: "安装",
  tokens: 10,
  coverage: 0.5,
  titlePhraseHit: false,
  docNamePhraseHit: false,
  vectorScore: 0,
  fusedScore: 0.1,
  kept: true,
  dropReason: null,
  ...overrides,
})

describe("normalizeSearchOutcome", () => {
  it("缺字段回默认，未知字段忽略", () => {
    const outcome = normalizeSearchOutcome({ hits: [{ chunkId: "c1" }] })
    expect(outcome.bases).toEqual([])
    expect(outcome.topN).toBe(6)
    expect(outcome.dropped).toBe(0)
    expect(outcome.hits).toHaveLength(1)
    expect(outcome.hits[0]).toMatchObject({ chunkId: "c1", docName: "", score: 0 })
    expect(outcome.diagnosis).toBeNull()
  })

  it("容错解析诊断：候选无 chunkId 丢弃，原因非法为 null", () => {
    const outcome = normalizeSearchOutcome({
      bases: ["制度库"],
      topN: 8,
      budgetTokens: 240000,
      dropped: 1,
      skippedBases: ["空库"],
      diagnosis: {
        relevanceTerms: ["报销", "流程", 42],
        phraseRuns: ["报销流程"],
        bases: [
          {
            baseName: "制度库",
            bestCoverage: 0.83,
            convergenceCutoff: 0.42,
            candidates: [
              {
                chunkId: "c1",
                chunkSeq: 2,
                segmentId: "s1",
                segmentSeq: 1,
                coverage: 0.83,
                titlePhraseHit: true,
                vectorScore: 0.61,
                fusedScore: 0.032,
                kept: true,
                dropReason: "bogus",
              },
              { chunkSeq: 3 },
            ],
          },
        ],
      },
    })
    expect(outcome.bases).toEqual(["制度库"])
    expect(outcome.budgetTokens).toBe(240000)
    expect(outcome.skippedBases).toEqual(["空库"])
    const diagnosis = outcome.diagnosis!
    expect(diagnosis.relevanceTerms).toEqual(["报销", "流程"])
    expect(diagnosis.bases[0].candidates).toHaveLength(1)
    expect(diagnosis.bases[0].candidates[0]).toMatchObject({
      chunkId: "c1",
      segmentId: "s1",
      segmentSeq: 1,
      dropReason: null,
      kept: true,
    })
    expect(diagnosis.bases[0].convergenceCutoff).toBe(0.42)
  })

  it("非对象诊断返回 null", () => {
    expect(normalizeDiagnosis(null)).toBeNull()
    expect(normalizeDiagnosis([])).toBeNull()
    expect(normalizeDiagnosis("x")).toBeNull()
    expect(normalizeDiagnosis({})).toEqual({ relevanceTerms: [], phraseRuns: [], bases: [] })
  })
})

describe("候选分组与计数", () => {
  it("保留在前、各自按融合分降序", () => {
    const { kept, dropped } = splitCandidates([
      candidate("low", { fusedScore: 0.01 }),
      candidate("drop-high", { kept: false, fusedScore: 0.3, dropReason: "redline" }),
      candidate("high", { fusedScore: 0.5 }),
      candidate("drop-low", { kept: false, fusedScore: 0.02, dropReason: "topK" }),
    ])
    expect(kept.map((item) => item.chunkId)).toEqual(["high", "low"])
    expect(dropped.map((item) => item.chunkId)).toEqual(["drop-high", "drop-low"])
  })

  it("计数含总数", () => {
    expect(
      countCandidates([
        candidate("a"),
        candidate("b", { kept: false }),
        candidate("c", { kept: false }),
      ])
    ).toEqual({ kept: 1, dropped: 2, total: 3 })
    expect(countCandidates([])).toEqual({ kept: 0, dropped: 0, total: 0 })
  })
})

describe("展示辅助", () => {
  it("原因文案与提示齐全", () => {
    expect(DROP_REASON_LABELS.redline).toBe("红线剔除")
    expect(DROP_REASON_LABELS.convergence).toBe("范围收敛")
    expect(DROP_REASON_LABELS.topK).toBe("数量截断")
    expect(DROP_REASON_LABELS.budget).toBe("预算不足")
    for (const hint of Object.values(DROP_REASON_HINTS)) {
      expect(hint.length).toBeGreaterThan(0)
    }
  })

  it("百分比与分数格式化", () => {
    expect(formatRatio(0.833)).toBe("83%")
    expect(formatRatio(1.2)).toBe("100%")
    expect(formatRatio(0)).toBe("0%")
    expect(formatScore(0.0324)).toBe("0.032")
  })

  it("命中分片序号带上所属分段", () => {
    expect(chunkPositionLabel(candidate("c1", { chunkSeq: 3, segmentSeq: 2 }))).toBe("#3 · 段 2")
    expect(chunkPositionLabel(candidate("c1", { chunkSeq: 3 }))).toBe("#3")
  })
})
