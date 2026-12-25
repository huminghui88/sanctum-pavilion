import { describe, expect, it } from "vitest"

import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT,
  effectiveContextWindow,
  effectiveMaxOutput,
  usesDefaultContextWindow,
  usesDefaultMaxOutput,
} from "./model-limits"

describe("effectiveContextWindow / effectiveMaxOutput", () => {
  it("未配置 / 0 / 负数时按 128K、64K 兜底", () => {
    expect(DEFAULT_CONTEXT_WINDOW).toBe(128_000)
    expect(DEFAULT_MAX_OUTPUT).toBe(64_000)
    expect(effectiveContextWindow(undefined)).toBe(128_000)
    expect(effectiveContextWindow(null)).toBe(128_000)
    expect(effectiveContextWindow({})).toBe(128_000)
    expect(effectiveContextWindow({ contextWindow: 0 })).toBe(128_000)
    expect(effectiveContextWindow({ contextWindow: -1 })).toBe(128_000)
    expect(effectiveMaxOutput(undefined)).toBe(64_000)
    expect(effectiveMaxOutput({ maxOutput: 0 })).toBe(64_000)
  })

  it("显式配置优先", () => {
    expect(effectiveContextWindow({ contextWindow: 32_000 })).toBe(32_000)
    expect(effectiveMaxOutput({ maxOutput: 8192 })).toBe(8192)
  })

  it("usesDefault* 只对缺失 / 非正值判真", () => {
    expect(usesDefaultContextWindow({})).toBe(true)
    expect(usesDefaultContextWindow({ contextWindow: 0 })).toBe(true)
    expect(usesDefaultContextWindow({ contextWindow: 128_000 })).toBe(false)
    expect(usesDefaultMaxOutput({})).toBe(true)
    expect(usesDefaultMaxOutput({ maxOutput: 64_000 })).toBe(false)
  })
})
