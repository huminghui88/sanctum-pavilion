import { describe, expect, it } from "vitest"

import { defaultComposer } from "./mock"

describe("defaultComposer", () => {
  it("初始状态不预置供应商与模型", () => {
    // 回归背景：首个发布包的初始状态自带 BigModel 等 5 个供应商与演示模型；
    // 供应商 / 模型属于用户自己的接入配置，默认必须是空，由「设置 → 模型」自行添加。
    expect(defaultComposer.providerId).toBeNull()
    expect(defaultComposer.modelId).toBeNull()
  })

  it("权限模式默认「变更前确认」、计划模式关闭", () => {
    expect(defaultComposer.mode).toBe("confirm")
    expect(defaultComposer.plan).toBe(false)
    expect(defaultComposer.thinking).toBe("")
  })
})
