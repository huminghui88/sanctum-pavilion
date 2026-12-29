import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  clearKbImageCache,
  countExternalImages,
  extractKbImageTokens,
  hitKbImages,
  kbImageCacheKey,
  kbImageSrc,
  mimeForExt,
  parseKbImageToken,
  resolveKbImage,
} from "./kb-image"

import { docImageRaw } from "./tauri"

// resolver 依赖 IPC：mock docImageRaw（纯函数测试不触真实后端）
vi.mock("./tauri", () => ({
  docImageRaw: vi.fn(),
}))

const docImageRawMock = vi.mocked(docImageRaw)

/** Node 环境没有 createObjectURL：测试里挂最小 stub */
const objectUrlStub = () => {
  let seq = 0
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: vi.fn(() => `blob:stub-${(seq += 1)}`),
  })
}

describe("parseKbImageToken", () => {
  it("合法引用解析出 docId / imageId / 扩展名（大小写归一）", () => {
    expect(parseKbImageToken("kbimg:doc-1730000000000-1/img-3f2a1c9e8b7d4a10.png")).toEqual({
      docId: "doc-1730000000000-1",
      imageId: "img-3f2a1c9e8b7d4a10.png",
      ext: "png",
    })
    expect(parseKbImageToken("kbimg:d1/i2.JPEG")?.ext).toBe("jpeg")
    expect(parseKbImageToken("kbimg:d1/x.webp")?.ext).toBe("webp")
    expect(parseKbImageToken("kbimg:d1/x.bmp")?.ext).toBe("bmp")
    expect(parseKbImageToken("kbimg:d1/x.gif")?.ext).toBe("gif")
  })

  it("非法引用拒绝：前缀 / 缺段 / 多段 / 空段", () => {
    expect(parseKbImageToken("kbimg-doc-1/img-1.png")).toBeNull()
    expect(parseKbImageToken("KBIMG:doc-1/img-1.png")).toBeNull()
    expect(parseKbImageToken("https://example.com/a.png")).toBeNull()
    expect(parseKbImageToken("kbimg:doc-1")).toBeNull()
    expect(parseKbImageToken("kbimg:doc-1/")).toBeNull()
    expect(parseKbImageToken("kbimg:/img-1.png")).toBeNull()
    expect(parseKbImageToken("kbimg:doc-1//img-1.png")).toBeNull()
    expect(parseKbImageToken("kbimg:doc-1/sub/img-1.png")).toBeNull()
  })

  it("非法引用拒绝：百分号编码 / 空格 / 中文 / 引号 / 越界段", () => {
    expect(parseKbImageToken("kbimg:doc-1/img%2F1.png")).toBeNull()
    expect(parseKbImageToken("kbimg:doc-1/img 1.png")).toBeNull()
    expect(parseKbImageToken("kbimg:doc-1/图片.png")).toBeNull()
    expect(parseKbImageToken('kbimg:doc-1/"img.png"')).toBeNull()
    expect(parseKbImageToken("kbimg:../escape/img-1.png")).toBeNull()
  })

  it("非法引用拒绝：未知扩展名 / 无扩展名 / 裸点", () => {
    expect(parseKbImageToken("kbimg:doc-1/img-1.txt")).toBeNull()
    expect(parseKbImageToken("kbimg:doc-1/img-1.svg")).toBeNull()
    expect(parseKbImageToken("kbimg:doc-1/img-1")).toBeNull()
    expect(parseKbImageToken("kbimg:doc-1/.png")).toBeNull()
  })
})

describe("mimeForExt", () => {
  it("白名单扩展名映射 Blob MIME", () => {
    expect(mimeForExt("png")).toBe("image/png")
    expect(mimeForExt("jpg")).toBe("image/jpeg")
    expect(mimeForExt("jpeg")).toBe("image/jpeg")
    expect(mimeForExt("gif")).toBe("image/gif")
    expect(mimeForExt("webp")).toBe("image/webp")
    expect(mimeForExt("bmp")).toBe("image/bmp")
    expect(mimeForExt("exe")).toBe("")
  })
})

describe("extractKbImageTokens", () => {
  it("从正文提取 kbimg: 引用：按序、去重、非法与远程不收", () => {
    const content = [
      "前文",
      "",
      "![图 1 · 第 3 页 · 销售趋势](kbimg:doc-1/img-a.png)",
      "",
      "![远程图](https://example.com/pic.jpg)",
      "",
      "![图 2](kbimg:doc-1/img-b.jpg)",
      "",
      "![重复](kbimg:doc-1/img-a.png)",
      "",
      "![非法](kbimg:doc-1/../evil.png)",
    ].join("\n")
    const refs = extractKbImageTokens(content)
    expect(refs).toHaveLength(2)
    expect(refs[0]).toEqual({ docId: "doc-1", imageId: "img-a.png", ext: "png" })
    expect(refs[1]).toEqual({ docId: "doc-1", imageId: "img-b.jpg", ext: "jpg" })
  })

  it("无引用内容返回空数组", () => {
    expect(extractKbImageTokens("纯文本 ![x](https://a/b.png) 原样")).toEqual([])
    expect(extractKbImageTokens("")).toEqual([])
  })
})

describe("kbImageSrc / hitKbImages", () => {
  it("构建占位符图片源", () => {
    expect(kbImageSrc("doc-1", "img-a.png")).toBe("kbimg:doc-1/img-a.png")
  })

  it("优先使用结构化 images：保留顺序、去重与 alt / pageNo", () => {
    const images = hitKbImages({
      docId: "doc-1",
      content: "![正文回退](kbimg:doc-1/img-fallback.png)",
      images: [
        { imageId: "img-a.png", alt: "销售趋势", mime: "image/png", pageNo: 3 },
        { imageId: "img-b.jpg", alt: "", mime: "image/jpeg" },
        { imageId: "img-a.png", alt: "重复", mime: "image/png" },
      ],
    })
    expect(images).toEqual([
      { docId: "doc-1", imageId: "img-a.png", ext: "png", alt: "销售趋势", pageNo: 3 },
      { docId: "doc-1", imageId: "img-b.jpg", ext: "jpg", alt: "" },
    ])
  })

  it("旧消息无 images 时回退解析分段正文，并按出现顺序去重", () => {
    const content = [
      "![图 1](kbimg:doc-1/img-a.png)",
      "图片解读：……",
      "![图 2](kbimg:doc-1/img-b.jpg)",
      "![重复](kbimg:doc-1/img-a.png)",
      "![非法](kbimg:doc-1/../evil.png)",
    ].join("\n")
    expect(hitKbImages({ docId: "doc-1", content })).toEqual([
      { docId: "doc-1", imageId: "img-a.png", ext: "png", alt: "" },
      { docId: "doc-1", imageId: "img-b.jpg", ext: "jpg", alt: "" },
    ])
  })

  it("结构化 images 全部非法时回退正文", () => {
    expect(
      hitKbImages({
        docId: "doc-1",
        content: "![图 1](kbimg:doc-1/img-a.png)",
        images: [{ imageId: "../evil.png", alt: "坏图", mime: "image/png" }],
      })
    ).toEqual([{ docId: "doc-1", imageId: "img-a.png", ext: "png", alt: "" }])
  })

  it("无图命中返回空数组", () => {
    expect(hitKbImages({ docId: "doc-1", content: "纯文本" })).toEqual([])
    expect(hitKbImages({ docId: "doc-1" })).toEqual([])
  })
})

describe("countExternalImages", () => {
  it("只统计远程 / data URI 图片，kbimg 与本地相对路径不计", () => {
    const content = [
      "![远程](https://example.com/a.png)",
      "![协议相对](//cdn.example.com/b.png)",
      "![data](data:image/png;base64,AAAA)",
      "![知识库](kbimg:doc-1/img-a.png)",
      "![本地](images/local.png)",
      '![带 title](https://example.com/c.png "标题")',
    ].join("\n")
    // 协议相对 //cdn 不在 http(s) / data 前缀内：首期只提示明确的远程 / data URI
    expect(countExternalImages(content)).toBe(3)
  })

  it("无图片与普通链接不受影响", () => {
    expect(countExternalImages("纯文本 [链接](https://a/b)")).toBe(0)
    expect(countExternalImages("")).toBe(0)
  })
})

describe("kbImageCacheKey / resolveKbImage", () => {
  beforeEach(() => {
    docImageRawMock.mockReset()
    clearKbImageCache()
  })

  it("缓存键为 docId/imageId", () => {
    expect(kbImageCacheKey("doc-1", "img-a.png")).toBe("doc-1/img-a.png")
  })

  it("同一引用只取一次字节；失败返回 null 且不缓存失败", async () => {
    objectUrlStub()
    const bytes = new Uint8Array([1, 2, 3]).buffer
    docImageRawMock.mockResolvedValueOnce(bytes)
    docImageRawMock.mockRejectedValue(new Error("missing"))

    // 首次解析：IPC 取字节 → blob URL
    const first = await resolveKbImage("kbimg:doc-1/img-a.png")
    expect(first).toMatch(/^blob:stub-/)
    expect(docImageRawMock).toHaveBeenCalledTimes(1)
    expect(docImageRawMock).toHaveBeenCalledWith("doc-1", "img-a.png")

    // 第二次：命中缓存，不再调用 IPC
    const second = await resolveKbImage("kbimg:doc-1/img-a.png")
    expect(second).toBe(first)
    expect(docImageRawMock).toHaveBeenCalledTimes(1)

    // 失败：返回 null；失败不缓存，重试会再次发起 IPC
    const failed = await resolveKbImage("kbimg:doc-1/img-missing.png")
    expect(failed).toBeNull()
    const retry = await resolveKbImage("kbimg:doc-1/img-missing.png")
    expect(docImageRawMock).toHaveBeenCalledTimes(3)
    expect(retry).toBeNull()
  })

  it("非法引用直接返回 null，不触 IPC", async () => {
    objectUrlStub()
    expect(await resolveKbImage("kbimg:doc-1/evil.png/../../x")).toBeNull()
    expect(await resolveKbImage("https://example.com/a.png")).toBeNull()
    expect(docImageRawMock).not.toHaveBeenCalled()
  })
})
