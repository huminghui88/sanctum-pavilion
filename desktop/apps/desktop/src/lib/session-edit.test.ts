import { describe, expect, it } from "vitest"

import type { ChatMessage, MessageContextRef } from "@/lib/types"

import {
  attachmentMetasFromRefs,
  buildLastRoundEditPlan,
  editTitleText,
  EDIT_TITLE_MAX,
} from "./session-edit"

function message(
  id: string,
  role: ChatMessage["role"],
  content: string,
  createdAt: number,
  extra: Partial<ChatMessage> = {}
): ChatMessage {
  return { id, role, content, status: "done", createdAt, ...extra }
}

const compaction = {
  rounds: 1,
  messages: 2,
  tokensBefore: 100,
  tokensAfter: 20,
  at: 1,
  trigger: "manual" as const,
}

describe("buildLastRoundEditPlan", () => {
  it("只移除最后一轮提问及回答，保留更早轮次", () => {
    const messages = [
      message("u1", "user", "第一轮", 10),
      message("a1", "assistant", "回答一", 20),
      message("u2", "user", "第二轮", 30),
      message("a2", "assistant", "回答二", 40),
    ]
    const plan = buildLastRoundEditPlan(messages)

    expect(plan).not.toBeNull()
    expect(plan!.target.id).toBe("u2")
    expect(plan!.kept.map((item) => item.id)).toEqual(["u1", "a1"])
    expect(plan!.removed.map((item) => item.id)).toEqual(["u2", "a2"])
    expect(plan!.removedRounds).toBe(1)
    expect(plan!.roundNumber).toBe(2)
    expect(plan!.isFirstUser).toBe(false)
  })

  it("最后一轮尚无回答时只移除提问本身", () => {
    const messages = [
      message("u1", "user", "第一轮", 10),
      message("a1", "assistant", "回答一", 20),
      message("u2", "user", "第二轮", 30),
    ]
    const plan = buildLastRoundEditPlan(messages)!

    expect(plan.removed.map((item) => item.id)).toEqual(["u2"])
    expect(plan.kept.map((item) => item.id)).toEqual(["u1", "a1"])
  })

  it("单轮会话标记首条提问", () => {
    const messages = [
      message("u1", "user", "唯一的提问", 10),
      message("a1", "assistant", "回答", 20),
    ]
    const plan = buildLastRoundEditPlan(messages)!

    expect(plan.isFirstUser).toBe(true)
    expect(plan.roundNumber).toBe(1)
    expect(plan.removed).toHaveLength(2)
    expect(plan.kept).toHaveLength(0)
  })

  it("没有用户消息返回 null", () => {
    expect(buildLastRoundEditPlan([])).toBeNull()
    expect(
      buildLastRoundEditPlan([message("a1", "assistant", "回答", 10)])
    ).toBeNull()
  })

  it("时间上覆盖最后一轮的未来压缩摘要一并移除，更早摘要保留", () => {
    const pastSummary = message("s1", "assistant", "旧摘要", 1, {
      compaction: { ...compaction, at: 1 },
    })
    const futureSummary = message("s2", "assistant", "新摘要", 2, {
      compaction: { ...compaction, at: 200 },
    })
    const messages = [
      futureSummary,
      pastSummary,
      message("u1", "user", "第一轮", 10),
      message("a1", "assistant", "回答一", 20),
      message("u2", "user", "第二轮", 100),
      message("a2", "assistant", "回答二", 110),
    ]
    const plan = buildLastRoundEditPlan(messages)!

    expect(plan.removed.map((item) => item.id)).toEqual(["s2", "u2", "a2"])
    expect(plan.kept.map((item) => item.id)).toEqual(["s1", "u1", "a1"])
    expect(plan.roundNumber).toBe(2)
  })
})

describe("attachmentMetasFromRefs", () => {
  it("按 id 去重、保留 size 并按扩展名补全 kind", () => {
    const refs: MessageContextRef[] = [
      { kind: "attach", id: "att-1", name: "报告.docx", size: 2048 },
      { kind: "attach", id: "att-1", name: "报告.docx", size: 2048 },
      { kind: "attach", id: "att-2", name: "截图.PNG" },
      { kind: "attach", id: "att-3", name: "notes.md", size: 10 },
      { kind: "file", name: "src/main.ts" },
      { kind: "attach", name: "旧附件" },
    ]

    expect(attachmentMetasFromRefs(refs)).toEqual([
      { id: "att-1", name: "报告.docx", size: 2048, kind: "other" },
      { id: "att-2", name: "截图.PNG", size: 0, kind: "image" },
      { id: "att-3", name: "notes.md", size: 10, kind: "text" },
    ])
    expect(attachmentMetasFromRefs(undefined)).toEqual([])
  })
})

describe("editTitleText", () => {
  it("剥离上下文 token 并压缩空白", () => {
    expect(
      editTitleText("[报告.docx](attach:att-1) 帮我总结这份材料")
    ).toBe("帮我总结这份材料")
    expect(editTitleText("  a   b  ")).toBe("a b")
    expect(editTitleText("请 /review 代码")).toBe("请 代码")
  })

  it("超过 24 字截断并补省略号，空文本返回空串", () => {
    const long = "x".repeat(EDIT_TITLE_MAX + 6)
    expect(editTitleText(long)).toBe(`${"x".repeat(EDIT_TITLE_MAX)}…`)
    expect(editTitleText("   ")).toBe("")
  })
})
