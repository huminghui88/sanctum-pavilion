import { describe, expect, it } from "vitest"

import { estimateTokens, resolveBaseUrl, turnText } from "./chat-service"

describe("estimateTokens", () => {
  it("空文本为 0，短文本至少 1", () => {
    expect(estimateTokens("")).toBe(0)
    expect(estimateTokens("a")).toBe(1)
    expect(estimateTokens("abcd")).toBe(1)
    expect(estimateTokens("abcde")).toBe(2)
  })

  it("CJK 按 0.6 token/字、其余按 4 字符/token 估算", () => {
    expect(estimateTokens("你好")).toBe(2)
    expect(estimateTokens("你好世界")).toBe(3)
    expect(estimateTokens("你好abcd")).toBe(3)
  })
})

describe("resolveBaseUrl", () => {
  it("自定义端点优先并去掉尾部斜杠", () => {
    expect(
      resolveBaseUrl({ id: "bigmodel", baseUrl: "  https://x.test/v1///  " })
    ).toBe("https://x.test/v1")
  })

  it("未填端点时回退内置供应商端点", () => {
    expect(resolveBaseUrl({ id: "bigmodel" })).toBe(
      "https://open.bigmodel.cn/api/paas/v4"
    )
    expect(resolveBaseUrl({ id: "local", baseUrl: "   " })).toBe(
      "http://localhost:11434/v1"
    )
  })

  it("未知供应商且无自定义端点返回 null", () => {
    expect(resolveBaseUrl({ id: "unknown" })).toBeNull()
    expect(resolveBaseUrl({ id: "unknown", baseUrl: "/" })).toBeNull()
  })
})

describe("turnText", () => {
  it("无上下文引用与操作摘要时原样返回正文", () => {
    expect(turnText({ role: "user", content: "你好" })).toBe("你好")
    expect(turnText({ role: "user", content: "你好", refs: [], ops: [] })).toBe(
      "你好"
    )
  })

  it("上下文按固定类别顺序分组，名称用顿号连接", () => {
    const text = turnText({
      role: "user",
      content: "看看",
      refs: [
        { kind: "kb", name: "资料库" },
        { kind: "file", name: "src/a.ts" },
        { kind: "attach", name: "notes.txt" },
        { kind: "file", name: "src/b.ts" },
      ],
    })

    expect(text).toBe(
      [
        "看看",
        "",
        "【本轮上下文】",
        "- 附件：notes.txt",
        "- 引用文件：src/a.ts、src/b.ts",
        "- 额外知识库：资料库",
      ].join("\n")
    )
  })

  it("操作摘要单独成段，与上下文用空行分隔", () => {
    const text = turnText({
      role: "assistant",
      content: "完成",
      refs: [{ kind: "skill", name: "审查" }],
      ops: ["写入 a.md", "执行命令 2 次"],
    })

    expect(text).toBe(
      [
        "完成",
        "",
        "【本轮上下文】",
        "- 启用技能：审查",
        "",
        "【此前已完成的操作】",
        "- 写入 a.md",
        "- 执行命令 2 次",
      ].join("\n")
    )
  })
})
