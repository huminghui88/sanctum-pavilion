import { describe, expect, it } from "vitest"

import {
  attachmentIdFromPath,
  attachmentIdFromToken,
  needsVisionAttachment,
  splitAttachmentsByVision,
  visionAttachmentReason,
} from "./attach-policy"

describe("attach-policy", () => {
  it("图片与 PDF 需要视觉，Office / 纯文本不需要", () => {
    expect(needsVisionAttachment("a.png")).toBe(true)
    expect(needsVisionAttachment("photo.JPG")).toBe(true)
    expect(needsVisionAttachment("D:\\docs\\scan.pdf")).toBe(true)
    expect(needsVisionAttachment("report.docx")).toBe(false)
    expect(needsVisionAttachment("data.xlsx")).toBe(false)
    expect(needsVisionAttachment("notes.txt")).toBe(false)
    expect(needsVisionAttachment("slide.pptx")).toBe(false)
  })

  it("视觉模型全部放行；文本模型只拒绝图片 / PDF 并给出模型名", () => {
    const paths = ["a.docx", "b.png", "c.txt", "d.pdf"]
    expect(splitAttachmentsByVision(paths, true, "qwen-vl")).toEqual({
      allowed: paths,
      rejected: [],
    })
    const gate = splitAttachmentsByVision(paths, false, "deepseek")
    expect(gate.allowed).toEqual(["a.docx", "c.txt"])
    expect(gate.rejected.map((item) => item.name)).toEqual(["b.png", "d.pdf"])
    expect(gate.rejected[0].reason).toBe(visionAttachmentReason("deepseek"))
    expect(gate.rejected[0].reason).toContain("「deepseek」")
    expect(gate.rejected[0].reason).toContain("Office / 纯文本")
  })

  it("附件库相对路径解析出附件 id（防目录穿越的严格格式）", () => {
    expect(attachmentIdFromPath("att-1734000000000-7/shot.png")).toBe("att-1734000000000-7")
    expect(attachmentIdFromPath("./att-1-2/a.jpg")).toBe("att-1-2")
    expect(attachmentIdFromPath("att-1-2\\a.jpg")).toBe("att-1-2")
    // 工作区路径 / 非法 id / 多级路径都不是附件
    expect(attachmentIdFromPath("docs/att-1-2/a.png")).toBeNull()
    expect(attachmentIdFromPath("att-x-2/a.png")).toBeNull()
    expect(attachmentIdFromPath("att-1-2/nested/a.png")).toBeNull()
    expect(attachmentIdFromPath("att-1-2/a.png/extra")).toBeNull()
  })

  it("Markdown 里的 attach:<id> 引用解析出附件 id", () => {
    expect(attachmentIdFromToken("attach:att-1-2")).toBe("att-1-2")
    expect(attachmentIdFromToken(" attach:att-1-2 ")).toBe("att-1-2")
    expect(attachmentIdFromToken("https://example.com/attach:att-1-2")).toBeNull()
    expect(attachmentIdFromToken("attach:")).toBeNull()
    expect(attachmentIdFromToken("attach:att-1-2/a.png")).toBeNull()
  })
})
