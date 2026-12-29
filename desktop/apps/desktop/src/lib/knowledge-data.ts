import type {
  ChunkPolicy,
  DocFileType,
  DocModelSettings,
  RecallPolicy,
} from "./types"

/**
 * 知识大脑的静态初始数据与文档类型工具：初始切片 / 召回策略、文档处理模型
 * 缺省配置、类型展示元数据与扩展名推断。桌面端数据本体经后端 SQLite 持久化，
 * 本文件只承载「首次装配」所需的内置默认值。
 */

const DAY = 86_400_000

export const initialChunkPolicies: ChunkPolicy[] = [
  {
    id: "chunk-default",
    name: "通用文档切片",
    desc: "适用于手册、说明类文档：按标题分段，分块 256",
    parentMaxTokens: 1024,
    childMaxTokens: 256,
    embeddingModelId: null,
    createdAt: Date.now() - 40 * DAY,
  },
  {
    id: "chunk-long",
    name: "长文档切片",
    desc: "适用于白皮书、报告：4K 分段保持章节完整",
    parentMaxTokens: 4096,
    childMaxTokens: 512,
    embeddingModelId: null,
    createdAt: Date.now() - 33 * DAY,
  },
]

export const initialRecallPolicies: RecallPolicy[] = [
  {
    id: "recall-default",
    name: "默认召回",
    desc: "向量召回 20 条候选，不重排时按相似度返回",
    topK: 20,
    rerankerModelId: null,
    createdAt: Date.now() - 40 * DAY,
  },
  {
    id: "recall-wide",
    name: "宽召回",
    desc: "需要更全上下文时使用：向量召回 50 条候选",
    topK: 50,
    rerankerModelId: null,
    createdAt: Date.now() - 18 * DAY,
  },
]

/** 文档处理模型的初始设置（均未选择；图片选项与后端 DocImageConfig 默认值一致） */
export const DEFAULT_DOC_MODELS: DocModelSettings = {
  llmModelId: null,
  vlmModelId: null,
  ocrModelId: null,
  imageEnabled: true,
  imageMaxPerDoc: 40,
  imageMinSide: 120,
}

/**
 * 归一化后端回读的文档模型设置：旧配置缺图片字段（阶段 0 前的存量 JSON）时
 * 补默认值，字段类型不符也取默认——保证前端拿到的对象字段完整，避免
 * `undefined` 混入保存载荷把配置冲坏。与后端 DocImageConfig::parse 同口径。
 */
export function normalizeDocModels(raw: unknown): DocModelSettings {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const boolOf = (key: string, fallback: boolean): boolean =>
    typeof source[key] === "boolean" ? (source[key] as boolean) : fallback
  const numOf = (key: string, fallback: number, min: number, max: number): number => {
    const value = typeof source[key] === "number" ? (source[key] as number) : fallback
    return Math.min(Math.max(Math.round(value), min), max)
  }
  const stringIdOf = (key: string): string | null =>
    typeof source[key] === "string" && (source[key] as string).trim().length > 0
      ? (source[key] as string)
      : null
  return {
    llmModelId: stringIdOf("llmModelId"),
    vlmModelId: stringIdOf("vlmModelId"),
    ocrModelId: stringIdOf("ocrModelId"),
    imageEnabled: boolOf("imageEnabled", DEFAULT_DOC_MODELS.imageEnabled),
    imageMaxPerDoc: numOf(
      "imageMaxPerDoc",
      DEFAULT_DOC_MODELS.imageMaxPerDoc,
      1,
      200,
    ),
    imageMinSide: numOf("imageMinSide", DEFAULT_DOC_MODELS.imageMinSide, 32, 1024),
  }
}

/** 文档类型的展示元数据：图标方块内的缩写与配色（配色引用 globals.css 的 --file-* 令牌） */
export const DOC_TYPE_META: Record<DocFileType, { label: string; color: string }> = {
  pdf: { label: "PDF", color: "var(--file-pdf)" },
  md: { label: "MD", color: "var(--file-md)" },
  docx: { label: "DOC", color: "var(--file-doc)" },
  xlsx: { label: "XLS", color: "var(--file-sheet)" },
  pptx: { label: "PPT", color: "var(--file-slides)" },
  txt: { label: "TXT", color: "var(--file-txt)" },
  html: { label: "HTML", color: "var(--file-html)" },
  image: { label: "IMG", color: "var(--file-image)" },
  file: { label: "FILE", color: "var(--file-generic)" },
}

/** 按扩展名推断文档类型 */
export function detectDocType(fileName: string): DocFileType {
  const extension = fileName.split(".").pop()?.toLowerCase() ?? ""
  if (extension === "pdf") {
    return "pdf"
  }
  if (extension === "md" || extension === "markdown") {
    return "md"
  }
  if (extension === "doc" || extension === "docx") {
    return "docx"
  }
  if (extension === "xlsx" || extension === "xls" || extension === "ods") {
    return "xlsx"
  }
  if (extension === "pptx") {
    return "pptx"
  }
  if (extension === "txt") {
    return "txt"
  }
  if (extension === "html" || extension === "htm") {
    return "html"
  }
  if (["png", "jpg", "jpeg", "webp", "gif", "bmp"].includes(extension)) {
    return "image"
  }
  return "file"
}
