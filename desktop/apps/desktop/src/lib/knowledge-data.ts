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

/** 文档处理模型的初始设置（均未选择） */
export const DEFAULT_DOC_MODELS: DocModelSettings = {
  llmModelId: null,
  vlmModelId: null,
  ocrModelId: null,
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
