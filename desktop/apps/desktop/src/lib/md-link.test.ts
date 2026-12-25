import { describe, expect, it } from "vitest"

import {
  findInlineLinkStart,
  parseInlineLinkAt,
  resolveDocRelative,
} from "./md-link"

describe("parseInlineLinkAt", () => {
  it("解析标准半角链接", () => {
    const text = "见 [储能项目立项流程图.svg](储能项目立项流程图.svg)（可点击查看）"
    const link = parseInlineLinkAt(text, text.indexOf("["))
    expect(link).not.toBeNull()
    expect(link?.href).toBe("储能项目立项流程图.svg")
    expect(link?.label).toBe("储能项目立项流程图.svg")
    expect(link?.fullWidth).toBe(false)
    expect(link?.spaced).toBe(false)
    expect(text.slice(link!.end)).toBe("（可点击查看）")
  })

  it("解析全角括号链接", () => {
    const text = "[储能项目立项流程图.svg]（储能项目立项流程图.svg）"
    const link = parseInlineLinkAt(text, 0)
    expect(link).not.toBeNull()
    expect(link?.href).toBe("储能项目立项流程图.svg")
    expect(link?.fullWidth).toBe(true)
    expect(link?.end).toBe(text.length)
  })

  it("允许文件名含空格", () => {
    const link = parseInlineLinkAt("[流程图](储能 项目 流程.svg)", 0)
    expect(link?.href).toBe("储能 项目 流程.svg")
  })

  it("解析尖括号包裹的含空格路径", () => {
    const link = parseInlineLinkAt('[x](<docs/my file.svg> "标题")', 0)
    expect(link?.href).toBe("docs/my file.svg")
    expect(link?.title).toBe("标题")
  })

  it("解析 title 与嵌套括号", () => {
    const titled = parseInlineLinkAt('[图](a.svg "说明")', 0)
    expect(titled?.href).toBe("a.svg")
    expect(titled?.title).toBe("说明")
    const nested = parseInlineLinkAt("[图](assets/图(1).svg)", 0)
    expect(nested?.href).toBe("assets/图(1).svg")
  })

  it("标记 ] 与括号之间的空白", () => {
    const link = parseInlineLinkAt("[1] (a.svg)", 0)
    expect(link?.spaced).toBe(true)
    expect(link?.href).toBe("a.svg")
  })

  it("解析图片语法与空 alt", () => {
    const link = parseInlineLinkAt("![](a.png)", 0)
    expect(link?.image).toBe(true)
    expect(link?.label).toBe("")
    expect(link?.href).toBe("a.png")
  })

  it("拒绝未闭合与跨行写法", () => {
    expect(parseInlineLinkAt("[x](a.svg", 0)).toBeNull()
    expect(parseInlineLinkAt("[x](a.svg)\n", 0)?.href).toBe("a.svg")
    expect(parseInlineLinkAt("[x\n](a.svg)", 0)).toBeNull()
    expect(parseInlineLinkAt("[x]（a.svg）", 0)?.fullWidth).toBe(true)
  })
})

describe("findInlineLinkStart", () => {
  it("跳过反斜杠转义的方括号", () => {
    expect(findInlineLinkStart("\\[x](a.svg)", 0)).toBe(-1)
    expect(findInlineLinkStart("\\[x](a.svg) [y](b.svg)", 0)).toBe(12)
  })

  it("识别图片起点", () => {
    expect(findInlineLinkStart("前文 ![alt](a.png)", 0)).toBe(3)
  })
})

describe("resolveDocRelative", () => {
  it("按当前文档目录拼接", () => {
    expect(resolveDocRelative("docs/guide.md", "img/a.svg")).toBe("docs/img/a.svg")
    expect(resolveDocRelative("docs/guide.md", "../a.svg")).toBe("a.svg")
    expect(resolveDocRelative("guide.md", "./a.svg")).toBe("a.svg")
  })

  it("越出工作区根时拒绝", () => {
    expect(resolveDocRelative("guide.md", "../a.svg")).toBeNull()
    expect(resolveDocRelative("docs/guide.md", "../../a.svg")).toBeNull()
  })

  it("不拼接绝对路径与协议目标", () => {
    expect(resolveDocRelative("docs/guide.md", "/abs/a.svg")).toBeNull()
    expect(resolveDocRelative("docs/guide.md", "D:/a.svg")).toBeNull()
    expect(resolveDocRelative("docs/guide.md", "https://a/b.svg")).toBeNull()
  })
})
