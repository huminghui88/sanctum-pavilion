import { describe, expect, it } from "vitest"

import type { Session } from "@/lib/types"

import {
  orphanSessions,
  partitionSessions,
  sessionsForProject,
} from "./session-list"

function session(id: string, updatedAt: number, patch: Partial<Session> = {}): Session {
  return {
    id,
    title: id,
    projectId: null,
    updatedAt,
    status: "idle",
    messages: [],
    ...patch,
  }
}

describe("partitionSessions", () => {
  it("置顶 / 常规 / 归档三态互斥（归档优先于置顶）", () => {
    const pinned = session("pinned", 10, { pinned: true })
    const both = session("both", 20, { pinned: true, archived: true })
    const active = session("active", 30)
    const archived = session("archived", 40, { archived: true })

    const result = partitionSessions([pinned, both, active, archived])

    expect(result.pinned.map((item) => item.id)).toEqual(["pinned"])
    expect(result.active.map((item) => item.id)).toEqual(["active"])
    expect(result.archived.map((item) => item.id)).toEqual(["archived", "both"])
  })

  it("各分区按 updatedAt 降序，置顶不参与排序键", () => {
    const older = session("older", 10, { pinned: true })
    const newer = session("newer", 20, { pinned: true })
    const plainOlder = session("plain-older", 5)
    const plainNewer = session("plain-newer", 15)

    const result = partitionSessions([older, plainOlder, newer, plainNewer])

    expect(result.pinned.map((item) => item.id)).toEqual(["newer", "older"])
    expect(result.active.map((item) => item.id)).toEqual([
      "plain-newer",
      "plain-older",
    ])
  })
})

describe("sessionsForProject", () => {
  it("只返回指定项目的常规会话（置顶 / 归档已由分区排除）", () => {
    const items = [
      session("a", 1, { projectId: "p1" }),
      session("b", 2, { projectId: "p2" }),
      session("c", 3, { projectId: "p1", pinned: true }),
    ]
    const { active } = partitionSessions(items)

    expect(sessionsForProject(active, "p1").map((item) => item.id)).toEqual(["a"])
  })
})

describe("orphanSessions", () => {
  it("包含无项目与项目已删除的会话", () => {
    const items = [
      session("none", 1),
      session("missing", 2, { projectId: "gone" }),
      session("kept", 3, { projectId: "p1" }),
    ]
    const { active } = partitionSessions(items)

    expect(
      orphanSessions(active, [{ id: "p1" }]).map((item) => item.id)
    ).toEqual(["missing", "none"])
  })
})
