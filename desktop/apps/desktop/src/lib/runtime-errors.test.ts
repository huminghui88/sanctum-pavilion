import { describe, expect, it } from "vitest"

import {
  createRuntimeErrorGate,
  errorText,
  normalizeUnhandledRejection,
  normalizeWindowError,
  shouldIgnoreRuntimeError,
} from "./runtime-errors"

describe("errorText", () => {
  it("覆盖 Error / 字符串 / 普通对象", () => {
    expect(errorText(new Error("boom"))).toBe("boom")
    expect(errorText("plain")).toBe("plain")
    expect(errorText({ message: "obj" })).toBe("obj")
    expect(errorText(undefined)).toBe("undefined")
  })
})

describe("shouldIgnoreRuntimeError", () => {
  it("忽略 ResizeObserver 循环 / 跨域脚本错误 / abort", () => {
    expect(shouldIgnoreRuntimeError("ResizeObserver loop completed with undelivered notifications.")).toBe(
      true
    )
    expect(shouldIgnoreRuntimeError("Script error.")).toBe(true)
    expect(shouldIgnoreRuntimeError("AbortError: The user aborted a request.")).toBe(true)
    expect(shouldIgnoreRuntimeError("真实错误")).toBe(false)
    expect(shouldIgnoreRuntimeError("   ")).toBe(true)
  })
})

describe("normalizeWindowError", () => {
  it("保留来源 / 行列 / 堆栈", () => {
    const error = new Error("渲染事件失败")
    const entry = normalizeWindowError({
      message: "ignored",
      error,
      filename: "app.js",
      lineno: 12,
      colno: 4,
    })
    expect(entry).not.toBeNull()
    expect(entry!.stage).toBe("runtime.error")
    expect(entry!.detail.message).toBe("渲染事件失败")
    expect(entry!.detail.source).toBe("app.js")
    expect(entry!.detail.line).toBe(12)
    expect(entry!.detail.column).toBe(4)
    expect(entry!.detail.stack).toContain("渲染事件失败")
  })

  it("应忽略的错误返回 null", () => {
    expect(normalizeWindowError({ message: "Script error." })).toBeNull()
  })
})

describe("normalizeUnhandledRejection", () => {
  it("Promise reason 归一化为面包屑", () => {
    const entry = normalizeUnhandledRejection(new Error("后台任务未处理"))
    expect(entry!.stage).toBe("runtime.unhandledrejection")
    expect(entry!.detail.message).toBe("后台任务未处理")
    expect(entry!.detail.stack).toBeTruthy()
  })

  it("abort 类 rejection 忽略", () => {
    expect(normalizeUnhandledRejection(new Error("AbortError: aborted"))).toBeNull()
  })
})

describe("createRuntimeErrorGate", () => {
  it("同类错误在去重窗口内只放行一次", () => {
    let now = 1000
    const gate = createRuntimeErrorGate({ dedupeMs: 5000, now: () => now })
    expect(gate.accept("boom")).toBe(true)
    expect(gate.accept("boom")).toBe(false)
    now += 5000
    expect(gate.accept("boom")).toBe(true)
    expect(gate.accept("other")).toBe(true)
  })

  it("达到总量上限后不再放行", () => {
    let now = 0
    const gate = createRuntimeErrorGate({ limit: 3, dedupeMs: 1, now: () => now })
    for (let index = 0; index < 3; index += 1) {
      now += 10
      expect(gate.accept(`e${index}`)).toBe(true)
    }
    now += 10
    expect(gate.accept("overflow")).toBe(false)
  })
})
