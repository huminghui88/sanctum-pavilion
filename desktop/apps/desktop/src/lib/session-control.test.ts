import { describe, expect, it } from "vitest"

import {
  buildSessionPage,
  canStartQueuedOperation,
  decodeListCursor,
  MAX_PARALLEL_GENERATIONS,
  parseSessionControlSettings,
  truncateSessionReply,
  waitOverallStatus,
  waitReached,
  type WaitSnapshot,
} from "./session-control"
import type { Project, Session } from "./types"

function session(
  id: string,
  title: string,
  updatedAt: number,
  extra: Partial<Session> = {}
): Session {
  return {
    id,
    title,
    projectId: null,
    updatedAt,
    status: "idle",
    messages: [],
    ...extra,
  }
}

const project: Project = {
  id: "p-1",
  name: "方寸阁",
  icon: "project",
  folders: [],
}

const NOW = new Date(2026, 11, 23, 17, 20).getTime()

function snapshot(
  sessionId: string,
  status: WaitSnapshot["status"]
): WaitSnapshot {
  return {
    operation: { sessionId, commandId: `cmd-${sessionId}` },
    status,
  }
}

describe("parseSessionControlSettings", () => {
  it("缺省 / 坏值 / 旧版本一律关闭", () => {
    for (const stored of [
      null,
      undefined,
      "not-json",
      {},
      { version: 0, enabled: true },
      { version: 1 },
      { version: 1, enabled: "true" },
    ]) {
      expect(parseSessionControlSettings(stored).enabled).toBe(false)
    }
  })

  it("v1 enabled=true 才开启", () => {
    expect(parseSessionControlSettings({ version: 1, enabled: true })).toEqual({
      version: 1,
      enabled: true,
    })
  })
})

describe("buildSessionPage", () => {
  const sessions = [
    session("s-1", "Alpha 调研", NOW - 3_000, { projectId: "p-1" }),
    session("s-2", "beta 结论", NOW - 1_000, { status: "running" }),
    session("s-3", "gamma 纪要", NOW - 2_000),
  ]

  it("标题子串过滤 + updatedAt 倒序 + 当前会话 / 可用动作", () => {
    const page = buildSessionPage({
      sessions,
      projects: [project],
      callerSessionId: "s-1",
      generatingSessionIds: ["s-3"],
      now: NOW,
    })
    expect(page.sessions.map((item) => item.sessionId)).toEqual([
      "s-2",
      "s-3",
      "s-1",
    ])
    expect(page.sessions[0].status).toBe("running")
    expect(page.sessions[1].status).toBe("running")
    expect(page.sessions[1].updatedLabel).toBe("17:19")
    expect(page.sessions[2]).toMatchObject({
      current: true,
      projectName: "方寸阁",
      availableActions: ["send_to_session"],
    })
    expect(page.sessions[0].availableActions).toEqual([
      "send_to_session",
      "wait_sessions",
    ])
    expect(page.nextCursor).toBeNull()
  })

  it("归档会话不出现在列表（B-17）", () => {
    const page = buildSessionPage({
      sessions: [
        ...sessions,
        session("s-archived", "归档结论", NOW + 1_000, { archived: true }),
      ],
      projects: [],
      callerSessionId: "s-1",
      generatingSessionIds: [],
      now: NOW,
    })
    expect(page.sessions.map((item) => item.sessionId)).not.toContain(
      "s-archived"
    )
  })

  it("分页 cursor 为 offset 且末页返回 null", () => {
    const first = buildSessionPage({
      sessions,
      projects: [],
      callerSessionId: "s-1",
      generatingSessionIds: [],
      limit: 2,
      now: NOW,
    })
    expect(first.sessions).toHaveLength(2)
    expect(first.nextCursor).toBe("offset:2")
    const second = buildSessionPage({
      sessions,
      projects: [],
      callerSessionId: "s-1",
      generatingSessionIds: [],
      limit: 2,
      cursor: first.nextCursor,
      now: NOW,
    })
    expect(second.sessions.map((item) => item.sessionId)).toEqual(["s-1"])
    expect(second.nextCursor).toBeNull()
  })

  it("查询大小写不敏感，非法 cursor 拒绝", () => {
    const page = buildSessionPage({
      sessions,
      projects: [],
      callerSessionId: "s-1",
      generatingSessionIds: [],
      query: "BETA",
      now: NOW,
    })
    expect(page.sessions.map((item) => item.sessionId)).toEqual(["s-2"])
    expect(() => decodeListCursor("2")).toThrow("cursor")
    expect(decodeListCursor("offset:4")).toBe(4)
  })
})

describe("wait 状态机", () => {
  it("any 任一终态即满足，all 需要全部终态", () => {
    const mixed = [snapshot("s-b", "completed"), snapshot("s-c", "running")]
    expect(waitReached(mixed, "any")).toBe(true)
    expect(waitReached(mixed, "all")).toBe(false)
    expect(waitReached([], "any")).toBe(false)
    expect(waitReached([snapshot("s-b", "failed")], "all")).toBe(true)
  })

  it("unknown 优先收口；未完成记 timed_out", () => {
    expect(
      waitOverallStatus(
        [snapshot("s-b", "completed"), snapshot("s-c", "unknown")],
        "any"
      )
    ).toBe("unknown")
    expect(waitOverallStatus([snapshot("s-b", "queued")], "all")).toBe(
      "timed_out"
    )
    expect(waitOverallStatus([snapshot("s-b", "completed")], "all")).toBe(
      "completed"
    )
  })
})

describe("队列与截断", () => {
  it("目标生成中或全局槽位满时不出队", () => {
    expect(canStartQueuedOperation("s-b", ["s-a"])).toBe(true)
    expect(canStartQueuedOperation("s-b", ["s-b"])).toBe(false)
    const full = Array.from(
      { length: MAX_PARALLEL_GENERATIONS },
      (_, index) => `s-${index}`
    )
    expect(canStartQueuedOperation("s-b", full)).toBe(false)
  })

  it("按字符截断（不切开代理对）", () => {
    expect(truncateSessionReply("短", 10)).toBe("短")
    const text = truncateSessionReply("😀😀😀😀", 2)
    expect(text.startsWith("😀😀")).toBe(true)
    expect(text).toContain("已截断")
  })
})
