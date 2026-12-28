import { describe, expect, it } from "vitest"

import {
  buildDiagnosisExport,
  chunkPositionLabel,
  countCandidates,
  DROP_REASON_HINTS,
  DROP_REASON_LABELS,
  formatRatio,
  formatScore,
  isNegativeLabel,
  normalizeDiagnosis,
  normalizeSearchOutcome,
  parseBatchCases,
  splitCandidates,
  summarizeBatch,
  VECTOR_CALIBER_LABELS,
  type BatchCaseResult,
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
  folderPhraseHit: false,
  cardCoverage: 0,
  cardPhraseHit: false,
  vectorScore: 0,
  vectorCaliber: "none",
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
      folderPhraseHit: false,
      cardCoverage: 0,
      cardPhraseHit: false,
      vectorCaliber: "none",
    })
    // 诊断未带阈值时回代码缺省
    expect(diagnosis.bases[0].thresholds).toEqual({
      coverageFloor: 0.25,
      vectorFloor: 0.5,
      vectorFloorCard: 0.5,
      convergenceTrigger: 0.5,
      convergenceRatio: 0.5,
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

  it("向量口径文案齐全", () => {
    expect(VECTOR_CALIBER_LABELS.card).toBe("卡片")
    expect(VECTOR_CALIBER_LABELS.legacy).toBe("旧口径")
    expect(VECTOR_CALIBER_LABELS.none).toBe("—")
  })
})

describe("批量诊断与导出", () => {
  it("负例标签约定：- / 负例 / neg 开头", () => {
    expect(isNegativeLabel("-无关")).toBe(true)
    expect(isNegativeLabel("负例-天气")).toBe(true)
    expect(isNegativeLabel("neg weather")).toBe(true)
    expect(isNegativeLabel("Negative: 天气")).toBe(true)
    expect(isNegativeLabel("住宿标准")).toBe(false)
    expect(isNegativeLabel("")).toBe(false)
  })

  it("解析批量输入：注释 / 空行 / 无分隔符 / 负例", () => {
    const cases = parseBatchCases(
      [
        "# 注释行",
        "",
        "住宿标准 | 住宿标准是每晚多少钱",
        "没有分隔符的查询",
        "负例-天气 | 今天天气怎么样",
        "  - | 公司年报什么时候发布  ",
        "空查询 |   ",
      ].join("\r\n")
    )
    expect(cases).toEqual([
      { label: "住宿标准", query: "住宿标准是每晚多少钱", negative: false },
      { label: "没有分隔符的查询", query: "没有分隔符的查询", negative: false },
      { label: "负例-天气", query: "今天天气怎么样", negative: true },
      { label: "-", query: "公司年报什么时候发布", negative: true },
    ])
  })

  const outcome = (hitCount: number) =>
    normalizeSearchOutcome({
      hits: Array.from({ length: hitCount }, (_, index) => ({
        chunkId: `c${index}`,
        docId: "d1",
        docName: "样本.md",
        title: "安装",
        tokens: 10,
        score: 1,
      })),
      diagnosis: {
        relevanceTerms: ["安装"],
        phraseRuns: ["安装"],
        bases: [
          {
            baseName: "制度库",
            bestCoverage: 1,
            convergenceCutoff: null,
            thresholds: {
              coverageFloor: 0.3,
              vectorFloor: 0.45,
              vectorFloorCard: 0.55,
              convergenceTrigger: 0.5,
              convergenceRatio: 0.5,
            },
            candidates: [
              {
                chunkId: "c0",
                chunkSeq: 1,
                docId: "d1",
                docName: "样本.md",
                title: "安装",
                coverage: 1,
                cardPhraseHit: true,
                vectorScore: 0.6,
                vectorCaliber: "card",
                fusedScore: 0.1,
                kept: true,
              },
            ],
          },
        ],
      },
    })

  const result = (
    label: string,
    negative: boolean,
    hitCount: number,
    error: string | null = null
  ): BatchCaseResult => ({
    label,
    query: `${label}查询`,
    negative,
    outcome: error ? null : outcome(hitCount),
    error,
  })

  it("批量汇总：正例保留 / 负例误注 / 失败", () => {
    const results = [
      result("正例-有命中", false, 2),
      result("正例-未命中", false, 0),
      result("负例-干净", true, 0),
      result("负例-误注", true, 1),
      result("失败", false, 0, "超时"),
    ]
    expect(summarizeBatch(results)).toEqual({
      positive: 3,
      positiveKept: 1,
      negative: 2,
      negativeInjected: 1,
      failed: 1,
    })
  })

  it("导出 JSON：含阈值快照、极性、诊断与失败原因", () => {
    const results = [
      result("住宿标准", false, 1),
      result("负例-天气", true, 0),
      result("失败", false, 0, "超时"),
    ]
    const payload = JSON.parse(
      buildDiagnosisExport(results, {
        exportedAt: 123,
        baseIds: ["b1"],
        baseNames: ["制度库"],
        topN: 8,
        budgetTokens: 240000,
      })
    )
    expect(payload.kind).toBe("sanctum-kb-diagnosis-export")
    expect(payload.exportedAt).toBe(123)
    expect(payload.thresholds).toMatchObject({
      coverageFloor: 0.3,
      vectorFloor: 0.45,
      vectorFloorCard: 0.55,
    })
    expect(payload.cases).toHaveLength(3)
    expect(payload.cases[0]).toMatchObject({
      label: "住宿标准",
      negative: false,
      diagnosis: { bases: [{ baseName: "制度库" }] },
    })
    expect(payload.cases[1].negative).toBe(true)
    expect(payload.cases[2]).toMatchObject({ error: "超时", diagnosis: null })
  })

  it("诊断候选的向量口径容错：非法值回 none", () => {
    const diagnosis = normalizeDiagnosis({
      relevanceTerms: [],
      phraseRuns: [],
      bases: [
        {
          baseName: "库",
          candidates: [
            { chunkId: "a", vectorCaliber: "card" },
            { chunkId: "b", vectorCaliber: "legacy" },
            { chunkId: "c", vectorCaliber: "weird" },
          ],
        },
      ],
    })
    expect(diagnosis?.bases[0].candidates.map((item) => item.vectorCaliber)).toEqual([
      "card",
      "legacy",
      "none",
    ])
  })
})
