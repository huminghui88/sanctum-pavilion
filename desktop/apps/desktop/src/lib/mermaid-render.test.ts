import { beforeEach, describe, expect, it } from "vitest"

import {
  enqueueMermaidRender,
  nextMermaidRenderId,
  resetMermaidRenderStateForTests,
} from "./mermaid-render"

describe("mermaid-render", () => {
  beforeEach(() => {
    resetMermaidRenderStateForTests()
  })

  it("同一毫秒内生成的渲染 id 全部唯一", () => {
    const ids = Array.from({ length: 50 }, () => nextMermaidRenderId(1_700_000_000_000))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("队列串行执行，且前一个任务失败不阻断后续任务", async () => {
    const events: string[] = []
    const run = (name: string, fail = false) =>
      enqueueMermaidRender(async () => {
        events.push(`${name}:start`)
        await new Promise((resolve) => setTimeout(resolve, 5))
        events.push(`${name}:end`)
        if (fail) {
          throw new Error(name)
        }
        return name
      })

    const results = await Promise.allSettled([run("a"), run("b", true), run("c")])
    expect(events).toEqual([
      "a:start",
      "a:end",
      "b:start",
      "b:end",
      "c:start",
      "c:end",
    ])
    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
    ])
  })
})
