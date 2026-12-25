import { describe, expect, it } from "vitest"

import {
  absoluteFileTarget,
  extractFileRefs,
  fileRefFromCode,
  fileRefPath,
  workspaceRelFromAbsolute,
} from "./file-ref"

describe("fileRefPath", () => {
  it("识别工作区相对路径与中文文件名", () => {
    expect(fileRefPath("储能项目立项流程图.svg")).toBe("储能项目立项流程图.svg")
    expect(fileRefPath("./docs/guide.md")).toBe("docs/guide.md")
    expect(fileRefPath("a.svg#anchor")).toBe("a.svg")
    expect(fileRefPath("a.svg?v=1")).toBe("a.svg")
  })

  it("解码 URL 编码", () => {
    expect(fileRefPath("%E5%9B%BE.svg")).toBe("图.svg")
    expect(fileRefPath("my%20file.svg", { allowSpaces: true })).toBe("my file.svg")
  })

  it("默认拒绝空白与未知扩展名，链接场景可放宽", () => {
    expect(fileRefPath("my file.svg")).toBeNull()
    expect(fileRefPath("my file.svg", { allowSpaces: true })).toBe("my file.svg")
    expect(fileRefPath("main.vue")).toBeNull()
    expect(fileRefPath("main.vue", { lenient: true })).toBe("main.vue")
    expect(fileRefPath("Makefile", { lenient: true })).toBe("Makefile")
  })

  it("拒绝协议、盘符绝对路径、越界路径与隐藏文件", () => {
    expect(fileRefPath("https://example.com/a.svg")).toBeNull()
    expect(fileRefPath("attach:att-1-2")).toBeNull()
    expect(fileRefPath("file:///D:/a.svg")).toBeNull()
    expect(fileRefPath("D:/a.svg")).toBeNull()
    expect(fileRefPath("/abs/a.svg")).toBeNull()
    expect(fileRefPath("../a.svg")).toBeNull()
    expect(fileRefPath(".env")).toBeNull()
  })

  it("按文档目录解析相对路径", () => {
    expect(fileRefPath("img/a.svg", { baseDir: "docs/guide.md" })).toBe("docs/img/a.svg")
    expect(fileRefPath("../a.svg", { baseDir: "docs/guide.md" })).toBe("a.svg")
    expect(fileRefPath("../../a.svg", { baseDir: "docs/guide.md" })).toBeNull()
  })
})

describe("absoluteFileTarget", () => {
  it("识别 file:// 与盘符路径", () => {
    expect(absoluteFileTarget("file:///D:/Work/SP/a.svg")).toBe("D:/Work/SP/a.svg")
    expect(absoluteFileTarget("D:\\Work\\SP\\a.svg")).toBe("D:\\Work\\SP\\a.svg")
    expect(absoluteFileTarget("/home/user/a.svg")).toBe("/home/user/a.svg")
    expect(absoluteFileTarget("file://server/share/a.svg")).toBeNull()
    expect(absoluteFileTarget("a.svg")).toBeNull()
  })
})

describe("workspaceRelFromAbsolute", () => {
  it("落在工作区根内时转相对路径", () => {
    expect(workspaceRelFromAbsolute("D:/Work/SP/a.svg", ["D:\\Work\\SP"])).toBe("a.svg")
    expect(workspaceRelFromAbsolute("file:///D:/Work/SP/docs/a.svg", ["D:/Work/SP"])).toBe(
      "docs/a.svg"
    )
  })

  it("大小写不敏感但保留原始大小写", () => {
    expect(workspaceRelFromAbsolute("d:/work/sp/图.SVG", ["D:/Work/SP"])).toBe("图.SVG")
  })

  it("根外 / 根目录本身返回 null", () => {
    expect(workspaceRelFromAbsolute("D:/Other/a.svg", ["D:/Work/SP"])).toBeNull()
    expect(workspaceRelFromAbsolute("D:/Work/SP", ["D:/Work/SP"])).toBeNull()
    expect(workspaceRelFromAbsolute("a.svg", ["D:/Work/SP"])).toBeNull()
  })
})

describe("fileRefFromCode / extractFileRefs", () => {
  it("行内代码为单条 Markdown 链接时取目标", () => {
    expect(fileRefFromCode("[储能项目立项流程图.svg](储能项目立项流程图.svg)")).toBe(
      "储能项目立项流程图.svg"
    )
    expect(fileRefFromCode("docs/a.svg")).toBe("docs/a.svg")
  })

  it("提取全角与标准链接，支持加粗内的链接", () => {
    expect(extractFileRefs("已生成：[图]（储能 项目.svg）")).toEqual(["储能 项目.svg"])
    expect(extractFileRefs("**见 [图](a.svg)**")).toEqual(["a.svg"])
    expect(extractFileRefs("`a.svg` 与 [b](b.svg)")).toEqual(["a.svg", "b.svg"])
  })
})
