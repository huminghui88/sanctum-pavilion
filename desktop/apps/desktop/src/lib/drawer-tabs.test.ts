import { describe, expect, it } from "vitest"

import { findSubagentTab, pruneSubagentTabs } from "./drawer-tabs"

const tab = (
  id: string,
  tool: string,
  subagentAgentId?: string
): { id: string; tool: string; subagentAgentId?: string } => ({
  id,
  tool,
  ...(subagentAgentId ? { subagentAgentId } : {}),
})

describe("findSubagentTab", () => {
  it("只命中子代理页签，忽略其它工具页签", () => {
    const tabs = [tab("t1", "files"), tab("t2", "subagent", "sub-1")]
    expect(findSubagentTab(tabs, "sub-1")?.id).toBe("t2")
    expect(findSubagentTab(tabs, "sub-2")).toBeUndefined()
  })
})

describe("pruneSubagentTabs", () => {
  it("保留仍存在的子代理页签与全部非子代理页签", () => {
    const tabs = [
      tab("t1", "files"),
      tab("t2", "subagent", "sub-1"),
      tab("t3", "subagent", "sub-2"),
    ]
    const next = pruneSubagentTabs(tabs, new Set(["sub-2"]))
    expect(next.map((item) => item.id)).toEqual(["t1", "t3"])
  })

  it("没有变化时返回原数组（避免无意义的 state 更新）", () => {
    const tabs = [tab("t1", "files"), tab("t2", "subagent", "sub-1")]
    expect(pruneSubagentTabs(tabs, new Set(["sub-1"]))).toBe(tabs)
  })

  it("缺少 agentId 的子代理页签视为失效", () => {
    const tabs = [tab("t1", "subagent")]
    expect(pruneSubagentTabs(tabs, new Set(["sub-1"]))).toEqual([])
  })
})
