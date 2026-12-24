import { describe, expect, it } from "vitest"

import type { ChatMessage, Session } from "@/lib/types"

import {
  buildSnippet,
  messageSearchText,
  recentSessions,
  searchRanges,
  searchSessions,
  SEARCH_TEXT_MAX_CHARS,
} from "./session-search"

function message(
  id: string,
  role: ChatMessage["role"],
  content: string,
  extra: Partial<ChatMessage> = {}
): ChatMessage {
  return { id, role, content, status: "done", createdAt: 1, ...extra }
}

function session(
  id: string,
  title: string,
  messages: ChatMessage[],
  updatedAt = 1
): Session {
  return { id, title, projectId: null, updatedAt, status: "idle", messages }
}

const compaction = {
  rounds: 1,
  messages: 2,
  tokensBefore: 100,
  tokensAfter: 20,
  at: 1,
  trigger: "manual" as const,
}

describe("messageSearchText", () => {
  it("用户消息的上下文 token 还原为可见名称", () => {
    expect(
      messageSearchText(
        message("m1", "user", "[报告.docx](attach:att-1) 请总结")
      )
    ).toBe("报告.docx 请总结")
    expect(
      messageSearchText(message("m2", "user", "查看 [src/main.ts](src/main.ts)"))
    ).toBe("查看 src/main.ts")
    expect(
      messageSearchText(
        message("m2b", "user", "参考 [文档](https://example.com/doc)")
      )
    ).toBe("参考 [文档](https://example.com/doc)")
  })

  it("compaction 摘要与空正文不参与搜索", () => {
    expect(
      messageSearchText(message("m3", "assistant", "摘要正文", { compaction }))
    ).toBe("")
    expect(messageSearchText(message("m4", "assistant", ""))).toBe("")
  })
})

describe("searchRanges", () => {
  it("大小写不敏感并返回全部命中区间", () => {
    expect(searchRanges("部署与部署脚本", "部署")).toEqual([
      { start: 0, end: 2 },
      { start: 3, end: 5 },
    ])
    expect(searchRanges("FooBar", "foobar")).toEqual([{ start: 0, end: 6 }])
  })

  it("按空白拆词并合并重叠 / 相邻区间", () => {
    expect(searchRanges("foo bar", "foo bar")).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
    ])
    expect(searchRanges("aaa", "aa a")).toEqual([{ start: 0, end: 3 }])
  })
})

describe("buildSnippet", () => {
  it("命中点前后截窗并补省略号，高亮区间与片段对齐", () => {
    const text = "前".repeat(40) + "关键词" + "后".repeat(120)
    const snippet = buildSnippet(text, "关键词")

    expect(snippet).not.toBeNull()
    expect(snippet!.text.startsWith("…")).toBe(true)
    expect(snippet!.text.endsWith("…")).toBe(true)
    expect(snippet!.text.replaceAll("…", "").length).toBeLessThanOrEqual(140)
    const range = snippet!.ranges[0]
    expect(snippet!.text.slice(range.start, range.end)).toBe("关键词")
  })

  it("短文本不加省略号；未命中返回 null", () => {
    expect(buildSnippet("请部署到服务器", "部署")).toEqual({
      text: "请部署到服务器",
      ranges: [{ start: 1, end: 3 }],
    })
    expect(buildSnippet("请部署到服务器", "回滚")).toBeNull()
  })
})

describe("searchSessions", () => {
  it("标题命中（大小写不敏感），正文未命中时回退首段摘要", () => {
    const older = session(
      "s1",
      "Deploy Pipeline",
      [message("m1", "assistant", "正文")],
      10
    )
    const hits = searchSessions([older], "deploy")

    expect(hits.map((hit) => hit.sessionId)).toEqual(["s1"])
    expect(hits[0].titleRanges).toEqual([{ start: 0, end: 6 }])
    expect(hits[0].messageId).toBeNull()
    expect(hits[0].snippet?.text).toBe("正文")
    expect(hits[0].snippet?.ranges).toEqual([])
  })

  it("消息正文命中返回定位消息与高亮片段", () => {
    const target = session("s1", "任务", [
      message("m1", "user", "请部署到服务器"),
      message("m2", "assistant", "好的"),
    ])
    const hits = searchSessions([target], "部署")

    expect(hits).toHaveLength(1)
    expect(hits[0].messageId).toBe("m1")
    expect(hits[0].snippet?.text).toContain("部署")
    expect(hits[0].snippet?.ranges.length).toBeGreaterThan(0)
  })

  it("整段查询词匹配（不拆词、不模糊）", () => {
    const scattered = session("s1", "任务", [
      message("m1", "assistant", "foo xx bar"),
    ])
    const contiguous = session("s2", "任务", [
      message("m2", "assistant", "foo bar"),
    ])

    expect(searchSessions([scattered], "foo bar")).toHaveLength(0)
    expect(searchSessions([contiguous], "foo bar")).toHaveLength(1)
  })

  it("按更新时间降序并限制结果条数", () => {
    const older = session(
      "s1",
      "命中 A",
      [message("m1", "assistant", "命中")],
      10
    )
    const newer = session(
      "s2",
      "命中 B",
      [message("m2", "assistant", "命中")],
      20
    )

    expect(searchSessions([older, newer], "命中").map((hit) => hit.sessionId)).toEqual([
      "s2",
      "s1",
    ])
    expect(searchSessions([older, newer], "命中", 1).map((hit) => hit.sessionId)).toEqual([
      "s2",
    ])
  })

  it("跳过归档会话（B-17）", () => {
    const archived: Session = {
      ...session("s1", "归档任务", [message("m1", "assistant", "命中内容")]),
      archived: true,
    }
    const active = session("s2", "常规任务", [
      message("m2", "assistant", "命中内容"),
    ])

    expect(
      searchSessions([archived, active], "命中").map((hit) => hit.sessionId)
    ).toEqual(["s2"])
    expect(recentSessions([archived, active]).map((hit) => hit.sessionId)).toEqual([
      "s2",
    ])
  })

  it("跳过 compaction 摘要", () => {
    const compacted = session("s1", "任务", [
      message("m1", "assistant", "命中内容", { compaction }),
    ])
    expect(searchSessions([compacted], "命中")).toHaveLength(0)
  })

  it("每会话正文扫描上限 20 万字符", () => {
    const target = session("s1", "任务", [
      message("m1", "assistant", "a".repeat(SEARCH_TEXT_MAX_CHARS)),
      message("m2", "assistant", "命中"),
    ])
    expect(searchSessions([target], "命中")).toHaveLength(0)
  })

  it("中文与英文混合查询", () => {
    const target = session("s1", "任务", [
      message("m1", "assistant", "Hello 部署 World"),
    ])
    expect(searchSessions([target], "hello 部署")).toHaveLength(1)
  })
})

describe("recentSessions", () => {
  it("按更新时间降序并限制条数，不带片段 / 定位目标", () => {
    const first = session("s1", "A", [], 1)
    const second = session("s2", "B", [], 2)
    const hits = recentSessions([first, second], 1)

    expect(hits.map((hit) => hit.sessionId)).toEqual(["s2"])
    expect(hits[0].snippet).toBeNull()
    expect(hits[0].messageId).toBeNull()
  })
})
