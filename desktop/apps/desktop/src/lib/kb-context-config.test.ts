import { describe, expect, it } from "vitest"

import {
  DEFAULT_CONTEXT_CONFIG,
  effectiveMode,
  generationPercent,
  normalizeContextConfig,
  normalizeContextPreview,
  normalizeContextStats,
} from "./kb-context-config"

describe("normalizeContextConfig", () => {
  it("空值 / 非对象回默认 off", () => {
    for (const raw of [null, undefined, 42, "x", []]) {
      const config = normalizeContextConfig(raw)
      expect(config.mode).toBe("off")
      expect(config.enabled).toBe(false)
      expect(config.maxChars).toBe(DEFAULT_CONTEXT_CONFIG.maxChars)
      expect(config.paused).toBe(false)
    }
  })

  it("enabled 由 mode 推导（读到互相矛盾的旧值以 mode 为准）", () => {
    expect(normalizeContextConfig({ enabled: false, mode: "on" }).enabled).toBe(true)
    expect(normalizeContextConfig({ enabled: true, mode: "off" }).enabled).toBe(false)
    expect(normalizeContextConfig({ mode: "SHADOW" }).mode).toBe("shadow")
  })

  it("非法 mode 回 off，子开关缺省为开", () => {
    const config = normalizeContextConfig({
      mode: "bogus",
      useInEmbedding: false,
      useInKeywordIndex: "yes",
    })
    expect(config.mode).toBe("off")
    expect(config.useInEmbedding).toBe(false)
    expect(config.useInKeywordIndex).toBe(true)
    expect(config.useInRerank).toBe(true)
  })

  it("数值按后端 clamp 区间收敛", () => {
    const config = normalizeContextConfig({
      mode: "on",
      maxChars: 5,
      maxInputTokens: 999999,
      batchSize: 0,
      paused: true,
    })
    expect(config.maxChars).toBe(80)
    expect(config.maxInputTokens).toBe(32768)
    expect(config.batchSize).toBe(1)
    expect(config.paused).toBe(true)
    expect(normalizeContextConfig({ maxChars: "800" }).maxChars).toBe(800)
  })

  it("合批开关缺省为开，显式 false 才关闭", () => {
    expect(normalizeContextConfig({ mode: "on" }).useBatchGeneration).toBe(true)
    expect(normalizeContextConfig({ useBatchGeneration: false }).useBatchGeneration).toBe(false)
    expect(normalizeContextConfig({ useBatchGeneration: "no" }).useBatchGeneration).toBe(true)
  })
})

describe("effectiveMode", () => {
  it("无覆盖跟随全局", () => {
    expect(effectiveMode("shadow", [])).toBe("shadow")
    expect(effectiveMode("off", [null, undefined, ""])).toBe("off")
  })

  it("库覆盖优先，多库取最宽松", () => {
    expect(effectiveMode("on", ["off"])).toBe("off")
    expect(effectiveMode("off", ["shadow"])).toBe("shadow")
    expect(effectiveMode("off", ["off", "on"])).toBe("on")
    expect(effectiveMode("shadow", ["shadow", "bogus"])).toBe("shadow")
  })
})

describe("normalizeContextStats", () => {
  it("缺字段回零，未知字段忽略", () => {
    const stats = normalizeContextStats({ total: 3, generated: 1, extra: true })
    expect(stats.total).toBe(3)
    expect(stats.generated).toBe(1)
    expect(stats.failed).toBe(0)
    expect(stats.bases).toEqual([])
    expect(stats.config.mode).toBe("off")
    expect(stats.unassigned.docs).toBe(0)
    expect(stats.modelIssue).toBeNull()
  })

  it("生成模型不可用原因按已知键归一，未知值回 null", () => {
    expect(normalizeContextStats({ modelReady: false, modelIssue: "unset" }).modelIssue).toBe(
      "unset"
    )
    expect(normalizeContextStats({ modelIssue: "disabled" }).modelIssue).toBe("disabled")
    expect(normalizeContextStats({ modelIssue: "unsupported" }).modelIssue).toBe("unsupported")
    expect(normalizeContextStats({ modelIssue: "missing" }).modelIssue).toBe("missing")
    expect(normalizeContextStats({ modelIssue: "bogus" }).modelIssue).toBeNull()
  })

  it("按库统计逐项归一（含未关联桶）", () => {
    const stats = normalizeContextStats({
      config: { mode: "on", maxChars: 400 },
      modelReady: true,
      paused: false,
      total: 10,
      generated: 6,
      pending: 3,
      failed: 1,
      indexDirty: 2,
      tokensTotal: 1234,
      cardsReused: 5,
      pendingEmbedChunks: 7,
      pendingFtsSegments: 8,
      bases: [
        {
          id: "kb-1",
          name: "制度库",
          docs: 2,
          override: "shadow",
          effective: "shadow",
          segments: 4,
          generated: 2,
          pending: 1,
          failed: 1,
          indexDirty: 1,
          tokens: 100,
          reused: 3,
        },
      ],
      unassigned: { docs: 1, segments: 2, generated: 1 },
    })
    expect(stats.modelReady).toBe(true)
    expect(stats.tokensTotal).toBe(1234)
    expect(stats.pendingEmbedChunks).toBe(7)
    expect(stats.bases[0]).toMatchObject({
      id: "kb-1",
      override: "shadow",
      effective: "shadow",
      docs: 2,
      reused: 3,
    })
    expect(stats.unassigned).toMatchObject({ docs: 1, segments: 2, generated: 1, failed: 0 })
  })
})

describe("normalizeContextPreview", () => {
  it("预演缺字段回零，mode 缺省 on", () => {
    expect(normalizeContextPreview({})).toEqual({
      mode: "on",
      reembedChunks: 0,
      ftsSegments: 0,
      dirtySegments: 0,
    })
    expect(
      normalizeContextPreview({ mode: "ON", reembedChunks: 12.6, ftsSegments: 3, dirtySegments: 4 })
    ).toEqual({ mode: "on", reembedChunks: 13, ftsSegments: 3, dirtySegments: 4 })
  })
})

describe("generationPercent", () => {
  it("生成进度按比例取整并限制在 0~100", () => {
    expect(generationPercent(0, 0)).toBe(0)
    expect(generationPercent(1, 3)).toBe(33)
    expect(generationPercent(5, 5)).toBe(100)
    expect(generationPercent(9, 5)).toBe(100)
  })
})
