import { describe, expect, it } from "vitest"
import { docToMarkdown, stripImageTokens, type DocContent } from "./doc-view"

/** 图片处理阶段 1：工作区 / 知识库预览剥离位置 token（Rust 解析器写入的
 * `\u{1}IMG:<key>\u{1}` 只服务摄入替换，不得外泄到预览） */
describe("stripImageTokens", () => {
  it("剥离段内与表格单元格里的 token，保留正文", () => {
    const token = (key: string) => `\u0001IMG:${key}\u0001`
    const text = `开头段落\n\n${token("rId4")}\n\n| 列A | ${token("rId5")} |\n| --- | --- |\n| 1 | 2 |\n结尾`
    expect(stripImageTokens(text)).toBe("开头段落\n\n\n\n| 列A |  |\n| --- | --- |\n| 1 | 2 |\n结尾")
  })

  it("多 token 连排与含冒号 key（pptx / pdf / xlsx 键形）", () => {
    const text = `\u0001IMG:s3:rId2\u0001\u0001IMG:p3:1\u0001\u0001IMG:x2:0\u0001`
    expect(stripImageTokens(text)).toBe("")
  })

  it("未闭合 token 与后端扫描同规则（原样保留，不误删后续正文）", () => {
    expect(stripImageTokens("前文\u0001IMG:open 后文")).toBe("前文\u0001IMG:open 后文")
  })

  it("无 token 文本原样返回", () => {
    const text = "纯文本 ![图](https://a/b.png)"
    expect(stripImageTokens(text)).toBe(text)
  })
})

describe("docToMarkdown strips image tokens", () => {
  it("docx 块文本里的 token 在投影结果中不出现", () => {
    const doc: DocContent = {
      kind: "docx",
      blocks: [
        { type: "heading", level: 1, text: "标题\u0001IMG:rId4\u0001" },
        { type: "paragraph", text: "见图\u0001IMG:rId4\u0001说明" },
        { type: "list", ordered: false, items: [{ text: "条目\u0001IMG:rId9\u0001", depth: 0 }] },
        { type: "table", rows: [["列A", "\u0001IMG:rId5\u0001"]] },
      ],
      meta: { pages: null, truncated: false },
    }
    const markdown = docToMarkdown(doc)
    expect(markdown).not.toContain("\u0001")
    expect(markdown).toContain("# 标题")
    expect(markdown).toContain("见图说明")
    expect(markdown).toContain("- 条目")
    expect(markdown).toContain("| 列A |  |")
  })

  it("pptx 页内 token 段落在投影结果中被剥离", () => {
    const doc: DocContent = {
      kind: "pptx",
      slides: [
        { title: "封面", paragraphs: ["正文", "\u0001IMG:s1:rId2\u0001\u0001IMG:s1:rId3\u0001"] },
      ],
      meta: { pages: 1, truncated: false },
    }
    const markdown = docToMarkdown(doc)
    expect(markdown).not.toContain("\u0001")
    expect(markdown).toContain("# 第 1 页")
    expect(markdown).toContain("正文")
  })
})
