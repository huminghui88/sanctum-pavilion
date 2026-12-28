import { describe, expect, it } from "vitest"

import {
  DEFAULT_RECALL_THRESHOLDS,
  describeThresholds,
  formatCosine,
  formatPercent,
  hasCustomThresholds,
  normalizeThresholds,
  policyThresholds,
} from "./recall-thresholds"

describe("召回策略阈值归一", () => {
  it("缺字段 / 非法值回代码缺省", () => {
    expect(policyThresholds(null)).toEqual(DEFAULT_RECALL_THRESHOLDS)
    expect(policyThresholds({})).toEqual(DEFAULT_RECALL_THRESHOLDS)
    expect(
      normalizeThresholds({ coverageFloor: "高", vectorFloor: Number.NaN })
    ).toEqual(DEFAULT_RECALL_THRESHOLDS)
  })

  it("合法值透传、越界 clamp（与后端同口径）", () => {
    const thresholds = normalizeThresholds({
      coverageFloor: 0.3,
      vectorFloor: 0.45,
      vectorFloorCard: 0.55,
      convergenceTrigger: 0.6,
      convergenceRatio: 0.4,
    })
    expect(thresholds).toEqual({
      coverageFloor: 0.3,
      vectorFloor: 0.45,
      vectorFloorCard: 0.55,
      convergenceTrigger: 0.6,
      convergenceRatio: 0.4,
    })
    expect(
      normalizeThresholds({
        coverageFloor: 1.5,
        vectorFloor: -2,
        vectorFloorCard: 3,
        convergenceTrigger: 0.01,
        convergenceRatio: 2,
      })
    ).toEqual({
      coverageFloor: 0.95,
      vectorFloor: 0,
      vectorFloorCard: 0.95,
      convergenceTrigger: 0.1,
      convergenceRatio: 1,
    })
  })

  it("只认数值字段：0 是有效覆盖而不是缺省", () => {
    expect(normalizeThresholds({ vectorFloor: 0 }).vectorFloor).toBe(0)
    expect(hasCustomThresholds({ vectorFloor: 0 })).toBe(true)
    expect(hasCustomThresholds({})).toBe(false)
    expect(hasCustomThresholds({ coverageFloor: Number.NaN })).toBe(false)
  })

  it("摘要只列与缺省不同的项", () => {
    expect(describeThresholds(DEFAULT_RECALL_THRESHOLDS)).toBe("")
    expect(
      describeThresholds({
        ...DEFAULT_RECALL_THRESHOLDS,
        coverageFloor: 0.3,
        vectorFloorCard: 0.55,
      })
    ).toBe("覆盖率 30% · 卡片余弦 0.55")
  })

  it("格式化", () => {
    expect(formatPercent(0.333)).toBe("33%")
    expect(formatCosine(0.5)).toBe("0.50")
  })
})
