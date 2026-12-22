import { describe, expect, it } from "vitest"

import { defaultInputTypes } from "./types"

describe("defaultInputTypes", () => {
  it("VLM 必含图片（兼容旧数据只有 text）", () => {
    expect(defaultInputTypes("vlm")).toEqual(["text", "image"])
    expect(defaultInputTypes("vlm", ["text"])).toEqual(["text", "image"])
    expect(defaultInputTypes("vlm", ["image"])).toEqual(["text", "image"])
    expect(defaultInputTypes("vlm", ["text", "image", "video"])).toEqual([
      "text",
      "image",
      "video",
    ])
  })

  it("OCR 至少含图片；缺失按 image + pdf 归一", () => {
    expect(defaultInputTypes("ocr")).toEqual(["image", "pdf"])
    expect(defaultInputTypes("ocr", ["text"])).toEqual(["image", "pdf"])
    expect(defaultInputTypes("ocr", ["text", "image"])).toEqual(["text", "image"])
  })

  it("其他类别缺省文本，已有类型原样保留", () => {
    expect(defaultInputTypes("llm")).toEqual(["text"])
    expect(defaultInputTypes("embedding")).toEqual(["text"])
    expect(defaultInputTypes("llm", ["text", "pdf"])).toEqual(["text", "pdf"])
  })
})
