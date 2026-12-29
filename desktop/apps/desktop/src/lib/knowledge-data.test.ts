import { describe, expect, it } from "vitest"

import { DEFAULT_DOC_MODELS, normalizeDocModels } from "./knowledge-data"

describe("normalizeDocModels", () => {
  it("DEFAULT_DOC_MODELS 字段完整且为默认值", () => {
    expect(DEFAULT_DOC_MODELS).toEqual({
      llmModelId: null,
      vlmModelId: null,
      ocrModelId: null,
      imageEnabled: true,
      imageMaxPerDoc: 40,
      imageMinSide: 120,
    })
  })

  it("旧配置（缺图片字段）补默认值；null / 缺失的模型 id 保持 null", () => {
    expect(normalizeDocModels({ llmModelId: "m-1", vlmModelId: null })).toEqual({
      llmModelId: "m-1",
      vlmModelId: null,
      ocrModelId: null,
      imageEnabled: true,
      imageMaxPerDoc: 40,
      imageMinSide: 120,
    })
    expect(normalizeDocModels(undefined)).toEqual(DEFAULT_DOC_MODELS)
    expect(normalizeDocModels(null)).toEqual(DEFAULT_DOC_MODELS)
    expect(normalizeDocModels("not-object")).toEqual(DEFAULT_DOC_MODELS)
  })

  it("新配置字段透传；数值越界 clamp（与后端 DocImageConfig 同口径）", () => {
    expect(
      normalizeDocModels({
        llmModelId: "m-1",
        vlmModelId: "m-2",
        ocrModelId: "m-3",
        imageEnabled: false,
        imageMaxPerDoc: 80,
        imageMinSide: 300,
      }),
    ).toEqual({
      llmModelId: "m-1",
      vlmModelId: "m-2",
      ocrModelId: "m-3",
      imageEnabled: false,
      imageMaxPerDoc: 80,
      imageMinSide: 300,
    })
    expect(normalizeDocModels({ imageMaxPerDoc: 0 }).imageMaxPerDoc).toBe(1)
    expect(normalizeDocModels({ imageMaxPerDoc: 9999 }).imageMaxPerDoc).toBe(200)
    expect(normalizeDocModels({ imageMinSide: 0 }).imageMinSide).toBe(32)
    expect(normalizeDocModels({ imageMinSide: 5000 }).imageMinSide).toBe(1024)
  })

  it("类型不符的字段取默认，不因单字段损坏放弃整段配置", () => {
    const normalized = normalizeDocModels({
      imageEnabled: "yes",
      imageMaxPerDoc: "很多",
      imageMinSide: true,
      llmModelId: 42,
    })
    expect(normalized.imageEnabled).toBe(true)
    expect(normalized.imageMaxPerDoc).toBe(40)
    expect(normalized.imageMinSide).toBe(120)
    expect(normalized.llmModelId).toBeNull()
  })
})
