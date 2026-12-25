import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { MdLinkText, MdLite } from "./md-lite"

/** 服务端静态渲染：验证行内语法最终产出的 DOM，不依赖 jsdom */
const render = (element: Parameters<typeof renderToStaticMarkup>[0]) =>
  renderToStaticMarkup(element)

const opened: string[] = []
const onOpenFile = (path: string) => {
  opened.push(path)
}

describe("MdLite 链接渲染", () => {
  it("渲染标准半角文件链接", () => {
    const html = render(
      createElement(MdLite, {
        text: "流程图已生成：[储能项目立项流程图.svg](储能项目立项流程图.svg)（可点击查看）",
        onOpenFile,
      })
    )
    expect(html).toContain("点击预览文件：储能项目立项流程图.svg")
    expect(html).toContain("（可点击查看）")
    expect(html).not.toContain("](储能项目立项流程图.svg)")
  })

  it("渲染中文全角括号链接（截图场景）", () => {
    const html = render(
      createElement(MdLite, {
        text: "流程图已生成：[储能项目立项流程图.svg]（储能项目立项流程图.svg）",
        onOpenFile,
      })
    )
    expect(html).toContain("点击预览文件：储能项目立项流程图.svg")
    expect(html).not.toContain("]（储能项目立项流程图.svg）")
  })

  it("渲染文件名含空格与尖括号包裹的链接", () => {
    const spaced = render(
      createElement(MdLite, { text: "[流程图](储能 项目.svg)", onOpenFile })
    )
    expect(spaced).toContain("点击预览文件：储能 项目.svg")
    const angled = render(
      createElement(MdLite, { text: "[流程图](<储能 项目.svg>)", onOpenFile })
    )
    expect(angled).toContain("点击预览文件：储能 项目.svg")
  })

  it("加粗 / 删除线内部的链接也会解析", () => {
    const bold = render(
      createElement(MdLite, { text: "**见 [图](a.svg)**", onOpenFile })
    )
    expect(bold).toContain("<strong")
    expect(bold).toContain("点击预览文件：a.svg")
    const del = render(
      createElement(MdLite, { text: "~~见 [图](a.svg)~~", onOpenFile })
    )
    expect(del).toContain("<del")
    expect(del).toContain("点击预览文件：a.svg")
  })

  it("反引号包住的单条链接解析为文件 chip", () => {
    const html = render(
      createElement(MdLite, {
        text: "`[储能项目立项流程图.svg](储能项目立项流程图.svg)`",
        onOpenFile,
      })
    )
    expect(html).toContain("点击预览文件：储能项目立项流程图.svg")
    expect(html).toContain('role="link"')
  })

  it("文档预览按 basePath 解析相对链接", () => {
    const html = render(
      createElement(MdLite, {
        text: "[图](img/a.svg)",
        onOpenFile,
        basePath: "docs/guide.md",
      })
    )
    expect(html).toContain("点击预览文件：docs/img/a.svg")
  })

  it("中文正文里的全角说明不会被误判成链接", () => {
    const html = render(
      createElement(MdLite, {
        text: "详见 [说明]（注释）与 [注] (备注)",
        onOpenFile,
      })
    )
    expect(html).not.toContain("点击预览文件")
    expect(html).toContain("[说明]（注释）")
    expect(html).toContain("[注] (备注)")
  })

  it("绝对路径链接透传给宿主换算工作区归属", () => {
    const html = render(
      createElement(MdLite, {
        text: "[图](file:///D:/Work/SP/a.svg)",
        onOpenFile,
      })
    )
    expect(html).toContain("点击预览文件：D:/Work/SP/a.svg")
  })
})

describe("MdLinkText（过程说明）", () => {
  it("提升链接与文件 chip，其余原样", () => {
    const html = render(
      createElement(MdLinkText, {
        text: "流程图已生成：[储能项目立项流程图.svg](储能项目立项流程图.svg)（可点击查看）",
        onOpenFile,
      })
    )
    expect(html).toContain("点击预览文件：储能项目立项流程图.svg")
    expect(html).toContain("（可点击查看）")
  })

  it("全角链接与反引号路径都可点", () => {
    const html = render(
      createElement(MdLinkText, {
        text: "已完成：[图]（a.svg），产物 `b.svg`",
        onOpenFile,
      })
    )
    expect(html).toContain("点击预览文件：a.svg")
    expect(html).toContain("点击预览文件：b.svg")
  })

  it("未命中文件的行内代码保留反引号原文", () => {
    const html = render(
      createElement(MdLinkText, { text: "执行 `npm run dev` 后查看", onOpenFile })
    )
    expect(html).toContain("`npm run dev`")
    expect(html).not.toContain("点击预览文件")
  })
})
