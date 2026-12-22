import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/tauri", () => ({
  kvGet: vi.fn(),
  kvSet: vi.fn(),
}))

import { BOOT_LOG_LIMIT, parseBootLog } from "./boot-log"

describe("parseBootLog", () => {
  it("空值 / 坏 JSON 返回空数组", () => {
    expect(parseBootLog(null)).toEqual([])
    expect(parseBootLog("")).toEqual([])
    expect(parseBootLog("{bad json")).toEqual([])
  })

  it("兼容旧版单个对象格式", () => {
    const legacy = JSON.stringify({
      at: "2026-12-21T00:00:00.000Z",
      stage: "boot.done",
      detail: { providers: 2 },
    })

    expect(parseBootLog(legacy)).toEqual([
      {
        at: "2026-12-21T00:00:00.000Z",
        stage: "boot.done",
        detail: { providers: 2 },
      },
    ])
  })

  it("跳过非法条目，缺省 at 回落空串", () => {
    const raw = JSON.stringify([
      { stage: "boot.begin" },
      { at: "x" },
      null,
      "nope",
      { at: "2026-12-21T00:00:01.000Z", stage: "render.error", detail: "boom" },
    ])

    expect(parseBootLog(raw)).toEqual([
      { at: "", stage: "boot.begin" },
      {
        at: "2026-12-21T00:00:01.000Z",
        stage: "render.error",
        detail: "boom",
      },
    ])
  })

  it("只保留最新 20 条且顺序不变", () => {
    const raw = JSON.stringify(
      Array.from({ length: BOOT_LOG_LIMIT + 5 }, (_, index) => ({
        at: `t-${index}`,
        stage: `e-${index}`,
      }))
    )

    const entries = parseBootLog(raw)
    expect(entries).toHaveLength(BOOT_LOG_LIMIT)
    expect(entries[0].stage).toBe("e-5")
    expect(entries[entries.length - 1].stage).toBe(`e-${BOOT_LOG_LIMIT + 4}`)
  })
})
