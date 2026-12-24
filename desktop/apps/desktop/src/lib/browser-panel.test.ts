import { describe, expect, it } from "vitest"

import { panelBounds, panelRect, panelVisible } from "./browser-panel"

const rect = { x: 100, y: 50, width: 640, height: 480 }

describe("panelRect", () => {
  it("四舍五入到两位并钳制负值与非法值", () => {
    expect(panelRect({ x: -10, y: 20.456, width: 300.789, height: Number.NaN })).toEqual({
      x: 0,
      y: 20.46,
      width: 300.79,
      height: 0,
    })
  })
})

describe("panelVisible", () => {
  it("已创建 + 尺寸足够 + 无遮挡才可见", () => {
    expect(
      panelVisible({
        attached: true,
        rect: panelRect(rect),
        settingsOpen: false,
        overlayOccluded: false,
      })
    ).toBe(true)
  })

  it("未创建 / 设置页 / 弹层 / 文档隐藏 / 尺寸过小时隐藏", () => {
    const base = {
      attached: true,
      rect: panelRect(rect),
      settingsOpen: false,
      overlayOccluded: false,
    }
    expect(panelVisible({ ...base, attached: false })).toBe(false)
    expect(panelVisible({ ...base, settingsOpen: true })).toBe(false)
    expect(panelVisible({ ...base, overlayOccluded: true })).toBe(false)
    expect(panelVisible({ ...base, documentHidden: true })).toBe(false)
    expect(
      panelVisible({
        ...base,
        rect: panelRect({ x: 0, y: 0, width: 63, height: 480 }),
      })
    ).toBe(false)
  })
})

describe("panelBounds", () => {
  it("透传几何并附带 visible", () => {
    const normalized = panelRect(rect)
    expect(panelBounds(normalized, false)).toEqual({ ...normalized, visible: false })
  })
})
