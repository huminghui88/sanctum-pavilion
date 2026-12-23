import { describe, expect, it } from "vitest"

import { createViolationGate, describeViolation, CSP_VIOLATION_LIMIT } from "./csp-report"

describe("describeViolation", () => {
  it("优先取 effectiveDirective，缺失时回落 violatedDirective / unknown", () => {
    expect(
      describeViolation({
        effectiveDirective: "script-src-elem",
        violatedDirective: "script-src",
        blockedURI: "inline",
        sourceFile: "preview",
        lineNumber: 12,
      })
    ).toEqual({
      directive: "script-src-elem",
      blockedURI: "inline",
      sourceFile: "preview",
      line: 12,
    })
    expect(describeViolation({ violatedDirective: "img-src" }).directive).toBe("img-src")
    expect(describeViolation({}).directive).toBe("unknown")
    expect(describeViolation({ lineNumber: undefined }).line).toBe(0)
  })

  it("地址与来源文件截断，避免一条违规撑大诊断条目", () => {
    const violation = describeViolation({
      effectiveDirective: "img-src",
      blockedURI: `https://example.com/${"a".repeat(500)}`,
      sourceFile: `blob:${"b".repeat(500)}`,
    })
    expect(violation.blockedURI).toHaveLength(300)
    expect(violation.sourceFile).toHaveLength(300)
  })
})

describe("createViolationGate", () => {
  it("同一指令 + 同一被拦地址只放行一次", () => {
    const gate = createViolationGate()
    const violation = { directive: "img-src", blockedURI: "https://a", sourceFile: "", line: 0 }
    expect(gate(violation)).toBe(true)
    expect(gate(violation)).toBe(false)
    expect(gate({ ...violation, blockedURI: "https://b" })).toBe(true)
  })

  it("不同指令分别计一次，超过上限全部丢弃", () => {
    const gate = createViolationGate(3)
    expect(gate({ directive: "a", blockedURI: "x", sourceFile: "", line: 0 })).toBe(true)
    expect(gate({ directive: "b", blockedURI: "x", sourceFile: "", line: 0 })).toBe(true)
    expect(gate({ directive: "c", blockedURI: "x", sourceFile: "", line: 0 })).toBe(true)
    expect(gate({ directive: "d", blockedURI: "x", sourceFile: "", line: 0 })).toBe(false)
    expect(CSP_VIOLATION_LIMIT).toBe(10)
  })
})
