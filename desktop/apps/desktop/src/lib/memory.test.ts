import { describe, expect, it } from "vitest"

import {
  MEMORY_DRAFT_CHARS,
  MEMORY_EXTRACT_MIN_ASSISTANT_CHARS,
  MEMORY_MAX_ENTRY_CHARS,
  groupMemoryEntries,
  isMemoryTextValid,
  memoryDraftFromMessage,
  normalizeMemoryKind,
  normalizeMemorySnapshot,
  shouldExtractMemory,
  type MemoryEntry,
} from "./memory"

function entry(overrides: Partial<MemoryEntry> & { id: string }): MemoryEntry {
  return {
    text: "一条记忆",
    kind: "user",
    source: "manual",
    projectId: null,
    createdAt: 0,
    ...overrides,
  }
}

describe("normalizeMemorySnapshot", () => {
  it("容忍脏数据：缺字段回默认、坏条目丢弃", () => {
    const snapshot = normalizeMemorySnapshot({
      version: 1,
      entries: [
        { id: "a", text: "  保留  ", kind: "project", source: "auto", projectId: "p-1" },
        { id: "b", text: "   " },
        { text: "没有 id" },
        "坏条目",
      ],
    })
    expect(snapshot.enabled).toBe(true)
    expect(snapshot.autoExtract).toBe(false)
    expect(snapshot.entries).toHaveLength(1)
    expect(snapshot.entries[0].text).toBe("保留")
    expect(snapshot.entries[0].kind).toBe("project")
    expect(snapshot.entries[0].source).toBe("auto")
    expect(snapshot.entries[0].projectId).toBe("p-1")
    // 非对象 / 空值：默认开启 + 空列表
    expect(normalizeMemorySnapshot(null)).toEqual({
      version: 1,
      enabled: true,
      autoExtract: false,
      entries: [],
    })
  })

  it("关闭开关与未知 kind / source 归一", () => {
    const snapshot = normalizeMemorySnapshot({
      enabled: false,
      autoExtract: true,
      entries: [{ id: "a", text: "事实", kind: "weird", source: "other" }],
    })
    expect(snapshot.enabled).toBe(false)
    expect(snapshot.autoExtract).toBe(true)
    expect(snapshot.entries[0].kind).toBe("user")
    expect(snapshot.entries[0].source).toBe("manual")
    expect(normalizeMemoryKind("feedback")).toBe("feedback")
    expect(normalizeMemoryKind("reference")).toBe("reference")
    expect(normalizeMemoryKind(undefined)).toBe("user")
  })
})

describe("groupMemoryEntries", () => {
  it("全局在前、项目按名称排序、未知项目归「已删除的项目」", () => {
    const groups = groupMemoryEntries(
      [
        entry({ id: "g1", text: "全局", createdAt: 1 }),
        entry({ id: "b1", text: "项目 B", projectId: "p-b", createdAt: 2 }),
        entry({ id: "a1", text: "项目 A", projectId: "p-a", createdAt: 3 }),
        entry({ id: "x1", text: "已删项目", projectId: "p-x", createdAt: 4 }),
      ],
      [
        { id: "p-a", name: "甲项目" },
        { id: "p-b", name: "乙项目" },
      ]
    )
    expect(groups.map((group) => group.label)).toEqual([
      "全局记忆（所有会话可见）",
      "甲项目",
      "乙项目",
      "已删除的项目",
    ])
    // 组内新条目在前
    const groupA = groups.find((group) => group.projectId === "p-a")
    expect(groupA?.entries[0].id).toBe("a1")
    // 空列表
    expect(groupMemoryEntries([], [])).toEqual([])
  })
})

describe("memoryDraftFromMessage", () => {
  it("去掉上下文 token、折叠空白并截断", () => {
    const draft = memoryDraftFromMessage(
      "我的部署目标是   staging\n\n[报告.md](file:src/报告.md) 环境"
    )
    expect(draft).toBe("我的部署目标是 staging 环境")
    const long = "字".repeat(MEMORY_DRAFT_CHARS + 50)
    const clipped = memoryDraftFromMessage(long)
    expect(Array.from(clipped).length).toBe(MEMORY_DRAFT_CHARS + 1)
    expect(clipped.endsWith("…")).toBe(true)
  })
})

describe("shouldExtractMemory", () => {
  const user = "我的部署目标是 staging 环境"
  const assistant = "已记录。".repeat(20)
  it("问答都够长才提取", () => {
    expect(shouldExtractMemory({ userText: user, assistantText: assistant })).toBe(true)
    expect(shouldExtractMemory({ userText: "短", assistantText: assistant })).toBe(false)
    expect(
      shouldExtractMemory({
        userText: user,
        assistantText: "好".repeat(MEMORY_EXTRACT_MIN_ASSISTANT_CHARS - 1),
      })
    ).toBe(false)
    expect(shouldExtractMemory({ userText: user, assistantText: assistant.trim() })).toBe(true)
  })
})

describe("isMemoryTextValid", () => {
  it("非空且不超过上限", () => {
    expect(isMemoryTextValid("   ")).toBe(false)
    expect(isMemoryTextValid("我的部署目标是 staging")).toBe(true)
    expect(isMemoryTextValid("字".repeat(MEMORY_MAX_ENTRY_CHARS + 1))).toBe(false)
  })
})
