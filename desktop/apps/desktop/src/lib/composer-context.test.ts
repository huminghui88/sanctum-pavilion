import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/tauri", () => ({ fsListFiles: vi.fn() }))

import {
  buildContextToken,
  detectTrigger,
  parseContextTokens,
  rankProjectFiles,
  removeContextToken,
  tokenizeContext,
  type ProjectFileEntry,
} from "./composer-context"

describe("detectTrigger", () => {
  it("行首或空白后的 @ 触发，支持路径继续过滤", () => {
    expect(detectTrigger("@", 1)).toEqual({ kind: "@", start: 0, query: "" })
    expect(detectTrigger("hello @src/co", 13)).toEqual({
      kind: "@",
      start: 6,
      query: "src/co",
    })
  })

  it("邮箱内的 @ 不触发，触发段遇到空白即收起", () => {
    expect(detectTrigger("a@b.com", 7)).toBeNull()
    expect(detectTrigger("@a b", 4)).toBeNull()
  })

  it("/ 仅在行首或空白后触发，段内斜杠不触发", () => {
    expect(detectTrigger("/review", 7)).toEqual({
      kind: "/",
      start: 0,
      query: "review",
    })
    expect(detectTrigger("请 /fix 这个问题", 5)).toEqual({
      kind: "/",
      start: 2,
      query: "fi",
    })
    expect(detectTrigger("a/b", 3)).toBeNull()
  })
})

describe("buildContextToken", () => {
  it("文件使用 basename 展示，href 保留完整路径", () => {
    expect(buildContextToken({ kind: "file", name: "src/a.ts" })).toBe(
      "[a.ts](src/a.ts)"
    )
    expect(buildContextToken({ kind: "file", name: "src/docs/" })).toBe(
      "[docs](src/docs/)"
    )
  })

  it("附件 / 技能 / 知识库使用 id 协议", () => {
    expect(
      buildContextToken({ kind: "attach", name: "x.pdf", id: "att-1" })
    ).toBe("[x.pdf](attach:att-1)")
    expect(buildContextToken({ kind: "attach", name: "x.pdf" })).toBe(
      "[x.pdf](attach:x.pdf)"
    )
    expect(buildContextToken({ kind: "skill", name: "审查", id: "skill-1" })).toBe(
      "[审查](skill:skill-1)"
    )
    expect(buildContextToken({ kind: "kb", name: "资料库", id: "kb-1" })).toBe(
      "[资料库](kb:kb-1)"
    )
  })

  it("指令按 id 映射 token，未知指令回退展示名", () => {
    expect(buildContextToken({ kind: "command", name: "审查代码", id: "cmd-review" })).toBe(
      "/review"
    )
    expect(buildContextToken({ kind: "command", name: "自定义指令", id: "cmd-x" })).toBe(
      "自定义指令"
    )
  })
})

describe("tokenizeContext / parseContextTokens", () => {
  it("混合文本切出文件与指令 token", () => {
    const segments = tokenizeContext("看 [a](src/a.ts) 和 /review")

    expect(segments.map((segment) => segment.type)).toEqual([
      "text",
      "file",
      "text",
      "command",
    ])
    expect(segments[1]).toMatchObject({
      value: "[a](src/a.ts)",
      name: "a",
      href: "src/a.ts",
    })
    expect(segments[3]).toMatchObject({ value: "/review", cmd: { id: "cmd-review" } })
  })

  it("外部链接与未知指令保持普通文本", () => {
    const external = tokenizeContext("[x](https://example.com)")
    expect(external).toEqual([
      { type: "text", value: "[x](https://example.com)" },
    ])

    const unknown = tokenizeContext("/not-a-command")
    expect(unknown).toEqual([{ type: "text", value: "/not-a-command" }])
  })

  it("解析各类引用，文件 ref 的 name 为完整 href", () => {
    const refs = parseContextTokens(
      "[a](src/a.ts) [n](attach:att-1) [s](skill:skill-1) [k](kb:kb-1) /review"
    )

    expect(refs).toEqual([
      { kind: "file", name: "src/a.ts" },
      { kind: "attach", name: "n", id: "att-1", desc: "本地附件" },
      { kind: "skill", name: "s", id: "skill-1" },
      { kind: "kb", name: "k", id: "kb-1" },
      {
        kind: "command",
        name: "审查代码",
        id: "cmd-review",
        desc: "检查改动，指出风险与改进建议",
      },
    ])
  })

  it("同一 token 多次出现按多次计入，未知指令不产生 ref", () => {
    expect(parseContextTokens("[a](a.md) [a](a.md) /nope")).toEqual([
      { kind: "file", name: "a.md" },
      { kind: "file", name: "a.md" },
    ])
  })

  it("旧专家 token（expert:）按纯文本保留，不生成伪文件引用", () => {
    // 专家功能已移除（changelog 第五十三轮）；升级前的会话文本不应被解析成文件 ref
    expect(tokenizeContext("[翻译专家](expert:ex-1) 你好")).toEqual([
      { type: "text", value: "[翻译专家](expert:ex-1)" },
      { type: "text", value: " 你好" },
    ])
    expect(parseContextTokens("[翻译专家](expert:ex-1)")).toEqual([])
  })
})

describe("removeContextToken", () => {
  it("只移除首次出现；不存在时原样返回", () => {
    expect(removeContextToken("a [x](y) b [x](y)", "[x](y)")).toBe(
      "a  b [x](y)"
    )
    expect(removeContextToken("abc", "[x](y)")).toBe("abc")
  })
})

describe("rankProjectFiles", () => {
  const entries: ProjectFileEntry[] = [
    { path: "src/z.ts", kind: "file" },
    { path: "src", kind: "folder" },
    { path: "a.md", kind: "file" },
    { path: "src/a.ts", kind: "file" },
    { path: "docs", kind: "folder" },
  ]

  it("空检索词时文件夹优先，其次浅路径与名称", () => {
    expect(rankProjectFiles(entries, "").map((entry) => entry.path)).toEqual([
      "docs",
      "src",
      "a.md",
      "src/a.ts",
      "src/z.ts",
    ])
  })

  it("检索词命中 basename 前缀的排前，过滤不命中的条目", () => {
    expect(rankProjectFiles(entries, "a").map((entry) => entry.path)).toEqual([
      "a.md",
      "src/a.ts",
    ])
    expect(rankProjectFiles(entries, "ts").map((entry) => entry.path)).toEqual([
      "src/a.ts",
      "src/z.ts",
    ])
  })
})
