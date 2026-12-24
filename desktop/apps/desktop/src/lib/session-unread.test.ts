import { describe, expect, it } from "vitest"

import { shouldMarkUnread } from "./session-unread"

const base = {
  fromStatus: "streaming" as const,
  toStatus: "done" as const,
  interrupted: false,
  viewed: false,
  alreadyUnread: false,
}

describe("shouldMarkUnread", () => {
  it("非选中会话从流式到完成 / 失败时置未读", () => {
    expect(shouldMarkUnread(base)).toBe(true)
    expect(shouldMarkUnread({ ...base, fromStatus: "pending" })).toBe(true)
    expect(shouldMarkUnread({ ...base, toStatus: "error" })).toBe(true)
  })

  it("用户中断不置未读", () => {
    expect(shouldMarkUnread({ ...base, interrupted: true })).toBe(false)
  })

  it("当前选中（正在看）的会话不置未读", () => {
    expect(shouldMarkUnread({ ...base, viewed: true })).toBe(false)
  })

  it("已有未读 marker 时不重复写入", () => {
    expect(shouldMarkUnread({ ...base, alreadyUnread: true })).toBe(false)
  })

  it("非终态或非生成态转换不置未读", () => {
    expect(
      shouldMarkUnread({ ...base, toStatus: "streaming" })
    ).toBe(false)
    expect(shouldMarkUnread({ ...base, fromStatus: "done" })).toBe(false)
    expect(shouldMarkUnread({ ...base, toStatus: undefined })).toBe(false)
  })
})
