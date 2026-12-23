import { describe, expect, it } from "vitest"

import { formatDuration } from "./format"

describe("formatDuration", () => {
  it("按毫秒换算秒数，不足 1 秒保留一位小数", () => {
    expect(formatDuration(0)).toBe("0秒")
    expect(formatDuration(-5)).toBe("0秒")
    expect(formatDuration(500)).toBe("0.5秒")
    expect(formatDuration(12_300)).toBe("12.3秒")
  })

  it("满 60 秒拆成分秒，边界不出现「1分60秒」", () => {
    expect(formatDuration(83_000)).toBe("1分23秒")
    expect(formatDuration(120_000)).toBe("2分")
    expect(formatDuration(119_600)).toBe("2分")
  })
})
