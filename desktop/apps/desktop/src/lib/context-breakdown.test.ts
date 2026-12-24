import { describe, expect, it } from "vitest"

import {
  allocateBreakdownTokens,
  applyTrailingToBreakdown,
  breakdownRows,
  normalizeBreakdown,
  sumBreakdownTokens,
} from "./context-breakdown"
import type { ContextBreakdownItem } from "./process-flow/types"

function item(
  source: ContextBreakdownItem["source"],
  chars: number,
  tokens: number
): ContextBreakdownItem {
  return { source, chars, tokens }
}

describe("normalizeBreakdown", () => {
  it("按固定顺序排列并合并同类", () => {
    const items = normalizeBreakdown([
      item("messages", 100, 30),
      item("system", 50, 10),
      item("messages", 20, 5),
    ])
    expect(items.map((entry) => entry.source)).toEqual(["system", "messages"])
    expect(items[1].chars).toBe(120)
    expect(items[1].tokens).toBe(35)
  })

  it("丢弃未知分类与非法数值", () => {
    const items = normalizeBreakdown([
      item("system", 10, 2),
      { source: "unknown" as ContextBreakdownItem["source"], chars: 99, tokens: 99 },
      { source: "messages", chars: -1, tokens: 3 },
      { source: "skills", chars: Number.NaN, tokens: 1 },
    ])
    expect(items).toHaveLength(1)
    expect(items[0].source).toBe("system")
  })

  it("空输入返回空数组", () => {
    expect(normalizeBreakdown(undefined)).toEqual([])
    expect(normalizeBreakdown([])).toEqual([])
  })
})

describe("applyTrailingToBreakdown", () => {
  it("把锚点之后的增量并入消息类并保持其它类不变", () => {
    const items = [item("system", 400, 100), item("messages", 200, 50)]
    const next = applyTrailingToBreakdown(items, 25)
    const messages = next.find((entry) => entry.source === "messages")!
    expect(messages.tokens).toBe(75)
    // 按整体平均字符 / token 比补字符权重（600 / 150 = 4）
    expect(messages.chars).toBe(300)
    expect(next.find((entry) => entry.source === "system")).toEqual(items[0])
  })

  it("无增量时原样返回", () => {
    const items = [item("messages", 10, 2)]
    expect(applyTrailingToBreakdown(items, 0)).toBe(items)
  })
})

describe("allocateBreakdownTokens", () => {
  it("最大余数法保证分项之和严格等于已用量", () => {
    const items = [
      item("system", 333, 90),
      item("skills", 111, 30),
      item("tool_schema", 222, 60),
      item("messages", 334, 91),
    ]
    const allocated = allocateBreakdownTokens(items, 1000)
    expect(allocated.reduce((sum, value) => sum + value, 0)).toBe(1000)
  })

  it("没有字符权重时回落到 tokens 权重", () => {
    const items = [item("system", 0, 0), item("messages", 0, 10)]
    const allocated = allocateBreakdownTokens(items, 100)
    expect(allocated).toEqual([0, 100])
  })

  it("全空分类把总量记到消息类", () => {
    const items = [item("system", 0, 0), item("messages", 0, 0)]
    const allocated = allocateBreakdownTokens(items, 42)
    expect(allocated.reduce((sum, value) => sum + value, 0)).toBe(42)
    expect(allocated[1]).toBe(42)
  })

  it("used 为 0 时全 0", () => {
    const items = [item("system", 10, 2)]
    expect(allocateBreakdownTokens(items, 0)).toEqual([0])
  })
})

describe("breakdownRows", () => {
  it("行百分比与折算 tokens 同源，合计等于 used", () => {
    const items = [
      item("system", 300, 80),
      item("skills", 200, 55),
      item("messages", 500, 140),
      item("kb", 100, 25),
    ]
    const used = 1234
    const rows = breakdownRows(items, used)
    expect(rows.map((row) => row.source)).toEqual([
      "system",
      "skills",
      "messages",
      "kb",
    ])
    expect(rows.reduce((sum, row) => sum + row.tokens, 0)).toBe(used)
    const percent = rows.reduce((sum, row) => sum + row.percent, 0)
    expect(percent).toBeCloseTo(1, 6)
    expect(rows.every((row) => row.label.length > 0 && row.color.startsWith("var(--chart-"))).toBe(
      true
    )
  })

  it("空分解返回空行（调用方回退两行）", () => {
    expect(breakdownRows([], 100)).toEqual([])
  })

  it("sumBreakdownTokens 汇总估算值", () => {
    expect(
      sumBreakdownTokens([item("system", 1, 2), item("messages", 3, 4)])
    ).toBe(6)
  })
})
