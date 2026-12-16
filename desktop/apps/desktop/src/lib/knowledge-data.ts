import {
  DOC_ROOT,
  type ChunkPolicy,
  type DocChunk,
  type DocFile,
  type DocFileType,
  type DocModelSettings,
  type DocNode,
  type KnowledgeBase,
  type RecallPolicy,
} from "./types"

/**
 * 知识大脑的静态数据：localStorage 键、示例数据（原型 mock）、文档类型的展示元数据，
 * 以及带格式迁移的读取函数。
 */

export const KB_KEY = "fangcun-knowledge-bases"
export const DOC_NODES_KEY = "fangcun-doc-nodes"
export const CHUNK_POLICY_KEY = "fangcun-chunk-policies"
export const RECALL_POLICY_KEY = "fangcun-recall-policies"
export const DOC_MODELS_KEY = "fangcun-doc-models"
export const DOC_CHUNKS_KEY = "fangcun-doc-chunks"

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR

/** 示例知识库：通过文档 / 文件夹关联「知识文档」中的内容；同一文档可被多个知识库关联 */
export const initialKnowledgeBases: KnowledgeBase[] = [
  {
    id: "kb-product",
    name: "产品资料库",
    desc: "产品手册、白皮书、竞品分析与常见问题",
    recallPolicyId: "recall-default",
    docIds: ["doc-whitepaper", "doc-faq", "doc-interview"],
    folderIds: ["folder-manuals", "folder-rivals"],
    createdAt: Date.now() - 40 * DAY,
  },
  {
    id: "kb-rd",
    name: "研发规范库",
    desc: "研发流程、代码规范与客户需求来源",
    recallPolicyId: null,
    docIds: ["doc-interview"],
    folderIds: ["folder-rd"],
    createdAt: Date.now() - 21 * DAY,
  },
]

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

/** 示例文档树：独立的文件夹结构，与知识库无隶属关系 */
export const initialDocNodes: DocNode[] = [
  {
    kind: "folder",
    id: "folder-manuals",
    name: "产品手册",
    parentId: DOC_ROOT,
    createdAt: Date.now() - 30 * DAY,
  },
  {
    kind: "folder",
    id: "folder-rivals",
    name: "竞品分析",
    parentId: DOC_ROOT,
    createdAt: Date.now() - 22 * DAY,
  },
  {
    kind: "folder",
    id: "folder-rivals-q4",
    name: "2026 Q4",
    parentId: "folder-rivals",
    createdAt: Date.now() - 9 * DAY,
  },
  {
    kind: "folder",
    id: "folder-rd",
    name: "研发规范",
    parentId: DOC_ROOT,
    createdAt: Date.now() - 20 * DAY,
  },
  {
    kind: "file",
    id: "doc-whitepaper",
    name: "方寸阁产品白皮书.pdf",
    type: "pdf",
    size: 2_516_582,
    parentId: DOC_ROOT,
    chunkPolicyId: "chunk-long",
    status: "ready",
    chunkCount: 486,
    createdAt: Date.now() - 6 * DAY,
  },
  {
    kind: "file",
    id: "doc-faq",
    name: "常见问题.md",
    type: "md",
    size: 18_204,
    parentId: DOC_ROOT,
    chunkPolicyId: "chunk-default",
    status: "ready",
    chunkCount: 36,
    createdAt: Date.now() - 4 * DAY,
  },
  {
    kind: "file",
    id: "doc-interview",
    name: "客户访谈纪要.docx",
    type: "docx",
    size: 426_330,
    parentId: DOC_ROOT,
    chunkPolicyId: "chunk-default",
    status: "ready",
    chunkCount: 57,
    createdAt: Date.now() - 26 * HOUR,
  },
  {
    kind: "file",
    id: "doc-release-notes",
    name: "版本发布说明.docx",
    type: "docx",
    size: 864_120,
    parentId: "folder-manuals",
    chunkPolicyId: "chunk-default",
    status: "ready",
    chunkCount: 214,
    createdAt: Date.now() - 3 * DAY,
  },
  {
    kind: "file",
    id: "doc-ui-screenshot",
    name: "工作台界面截图.png",
    type: "image",
    size: 1_286_000,
    parentId: "folder-manuals",
    chunkPolicyId: "chunk-default",
    status: "ready",
    chunkCount: 4,
    createdAt: Date.now() - 50 * MINUTE,
  },
  {
    kind: "file",
    id: "doc-rival-notes",
    name: "竞品功能对比.md",
    type: "md",
    size: 42_900,
    parentId: "folder-rivals-q4",
    chunkPolicyId: "chunk-default",
    status: "ready",
    chunkCount: 68,
    createdAt: Date.now() - 2 * HOUR,
  },
  {
    kind: "file",
    id: "doc-rival-web",
    name: "竞品官网摘录.html",
    type: "html",
    size: 96_400,
    parentId: "folder-rivals",
    chunkPolicyId: "chunk-default",
    status: "ready",
    chunkCount: 52,
    createdAt: Date.now() - 8 * DAY,
  },
  {
    kind: "file",
    id: "doc-dev-process",
    name: "研发流程.md",
    type: "md",
    size: 12_050,
    parentId: "folder-rd",
    chunkPolicyId: "chunk-default",
    status: "ready",
    chunkCount: 18,
    createdAt: Date.now() - 15 * DAY,
  },
  {
    kind: "file",
    id: "doc-code-style",
    name: "代码规范.pdf",
    type: "pdf",
    size: 734_003,
    parentId: "folder-rd",
    chunkPolicyId: "chunk-long",
    status: "ready",
    chunkCount: 93,
    createdAt: Date.now() - 14 * DAY,
  },
]

/** 文档处理模型的初始设置（均未选择） */
export const DEFAULT_DOC_MODELS: DocModelSettings = {
  llmModelId: null,
  vlmModelId: null,
  ocrModelId: null,
}

/* ============ 文档预览与切片（原型 mock：不读取真实文件） ============ */

/**
 * 示例文档的演示正文（Markdown）。原型阶段导入的文档不读取真实内容，
 * 详情抽屉的「文档预览」按文档 id 提供演示正文，其余文档用通用模板生成。
 */
const DOC_PREVIEW_CONTENT: Record<string, string> = {
  "doc-whitepaper": [
    "# 方寸阁产品白皮书",
    "",
    "## 1. 产品定位",
    "",
    "方寸阁是面向个人与团队的 AI 工作台，围绕「会话、知识、扩展」三个核心场景组织能力。",
    "产品目标可以用一个公式概括：$P = K \\times A$，其中 $K$ 为知识密度，$A$ 为自动化程度。",
    "",
    "## 2. 核心能力",
    "",
    "- **多模型会话**：接入 OpenAI 兼容与 Anthropic 供应商，流式输出与思考过程可视化",
    "- **知识大脑**：文档导入 → 解析 → 父子切片 → 向量化 → 会话召回",
    "- **扩展体系**：专家、技能（Agent Skills）、MCP 工具",
    "",
    "## 3. 知识检索质量",
    "",
    "召回质量以命中率与上下文利用率为主要指标：",
    "",
    "$$R = \\frac{TP}{TP + FN}, \\quad U = \\frac{\\text{used tokens}}{\\text{budget tokens}}$$",
    "",
    "## 4. 版本路线",
    "",
    "| 阶段 | 交付内容 | 状态 |",
    "| --- | --- | --- |",
    "| P0 | 会话 + 知识库基础链路 | 已交付 |",
    "| P1 | 知识图谱与多跳推理 | 规划中 |",
    "| P2 | 多模态知识（图片 / 音频） | 规划中 |",
    "",
    "> 白皮书数据截至 2026 年 11 月，具体功能以实际版本为准。",
  ].join("\n"),
  "doc-faq": [
    "# 常见问题",
    "",
    "## 导入的文档支持哪些格式？",
    "",
    "目前支持 PDF、Markdown、Word（docx）、纯文本、HTML 与图片，导入后自动解析切片。",
    "",
    "## 切片停用后还会被检索到吗？",
    "",
    "不会。切片管理中停用的切片将立即退出召回候选，重新启用后下次检索恢复参与。",
    "",
    "## 思考强度如何影响回复？",
    "",
    "思考强度越高，模型消耗的思考 Token 越多、回复越深入，但首包延迟也越大。",
    "",
    "## 数据保存在哪里？",
    "",
    "原型阶段全部数据保存在浏览器 localStorage 中，后续桌面端将迁移到本地数据目录。",
  ].join("\n"),
  "doc-interview": [
    "# 客户访谈纪要（节选）",
    "",
    "## 受访对象",
    "",
    "- 某券商信息技术部 · 知识管理负责人",
    "- 某制造业集团 · 数字化推进办公室",
    "",
    "## 关键反馈",
    "",
    "1. 文档导入后希望**自动识别章节结构**，不需要手工标注",
    "2. 检索结果要能**追溯到原文切片**，方便核查",
    "3. 权限上要求知识库按部门隔离",
    "",
    "## 待跟进事项",
    "",
    "- [x] 提供切片追溯演示",
    "- [ ] 输出部门级知识库隔离方案",
    "- [ ] 二轮访谈确认采购流程",
  ].join("\n"),
  "doc-rival-notes": [
    "# 竞品功能对比（2026 Q4）",
    "",
    "## 对比维度",
    "",
    "| 能力 | 方寸阁 | 竞品 A | 竞品 B |",
    "| --- | --- | --- | --- |",
    "| 多供应商接入 | ✔ | ✔ | 单一供应商 |",
    "| 知识切片管理 | 父子切片 + 停用控制 | 普通切片 | 父子切片 |",
    "| 本地部署 | 计划中 | 不支持 | 支持 |",
    "",
    "## 结论",
    "",
    "差异点集中在**切片可控性**与**供应商中立性**；下一步补齐本地部署能力。",
    "",
    "```mermaid",
    "graph LR",
    "  A[供应商中立] --> B[切片可控]",
    "  B --> C[本地部署]",
    "```",
  ].join("\n"),
  "doc-dev-process": [
    "# 研发流程",
    "",
    "## 分支模型",
    "",
    "主干分支 `master` 保护，功能开发走短生命周期分支，合并前必须通过类型检查与 Lint。",
    "",
    "## 评审要点",
    "",
    "- 数据契约变更需同步更新设计文档",
    "- 涉及持久化结构的改动必须提供格式迁移",
    "- 原型阶段 UI 文案统一中文，技术术语保留原文",
    "",
    "## 发布节奏",
    "",
    "| 环节 | 频率 | 责任人 |",
    "| --- | --- | --- |",
    "| 主干构建 | 每日 | 轮值 |",
    "| 原型评审 | 每周 | 产品 |",
  ].join("\n"),
}

/** 未提供演示正文的文档：按类型生成通用模板 */
function defaultDocPreview(doc: DocFile): string {
  const typeName: Record<DocFileType, string> = {
    pdf: "PDF 文档",
    md: "Markdown 文档",
    docx: "Word 文档",
    xlsx: "电子表格",
    pptx: "演示文稿",
    txt: "纯文本",
    html: "网页文档",
    image: "图片",
    file: "文件",
  }
  return [
    `# ${doc.name}`,
    "",
    `该文档为 ${typeName[doc.type]}，已按切片策略完成解析。`,
    "",
    "## 内容摘要",
    "",
    `- 大小：约 ${Math.max(1, Math.round(doc.size / 1024))} KB`,
    `- 切片数：${doc.chunkCount ?? 0}`,
    "- 导入时间：处理完成后自动生成切片",
    "",
    "原型阶段不读取真实文件内容，此处为演示正文；",
    "正式版本将在此展示解析后的全文，并支持定位到切片。",
  ].join("\n")
}

/** 文档详情抽屉的预览正文（mock） */
export function buildDocPreview(doc: DocFile): string {
  return DOC_PREVIEW_CONTENT[doc.id] ?? defaultDocPreview(doc)
}

/** 近似 tokens 估算的最小实现（避免依赖会话服务层） */
function approxTokens(text: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length
  return Math.max(1, Math.ceil(cjk * 0.6 + (text.length - cjk) / 4))
}

/**
 * 按演示正文生成文档切片：以二级标题为界分段，超长段按固定行数再切；
 * 切片初始为启用状态（停用由用户在切片管理中手动控制）。
 */
export function buildDocChunks(doc: DocFile): DocChunk[] {
  const preview = buildDocPreview(doc)
  const lines = preview.split("\n")
  const sections: { title: string; lines: string[] }[] = [{ title: "概述", lines: [] }]
  for (const line of lines) {
    const heading = line.match(/^##\s+(.*)$/)
    if (heading) {
      sections.push({ title: heading[1].trim(), lines: [] })
    } else {
      sections[sections.length - 1].lines.push(line)
    }
  }
  const chunks: DocChunk[] = []
  let seq = 0
  const maxLines = 10
  for (const section of sections) {
    const body = section.lines.join("\n").trim()
    if (!body) {
      continue
    }
    const bodyLines = body.split("\n")
    for (let start = 0; start < bodyLines.length; start += maxLines) {
      seq += 1
      const content = bodyLines.slice(start, start + maxLines).join("\n").trim()
      if (!content) {
        continue
      }
      chunks.push({
        id: `${doc.id}-chunk-${seq}`,
        docId: doc.id,
        seq,
        title: bodyLines.length > maxLines && start > 0 ? `${section.title}（续 ${Math.floor(start / maxLines) + 1}）` : section.title,
        content,
        tokens: approxTokens(content),
        enabled: true,
      })
    }
  }
  return chunks
}

/** 示例文档的初始切片（全部为启用状态） */
export const initialDocChunks: DocChunk[] = initialDocNodes.flatMap((node) =>
  node.kind === "file" && node.status === "ready" ? buildDocChunks(node) : []
)

/* ============ 读取时的格式迁移 ============ */

type StoredRecord = Record<string, unknown>

function isRecord(value: unknown): value is StoredRecord {
  return typeof value === "object" && value !== null
}

/**
 * 读取知识库：早期版本没有文档关联字段，补为空；非数组时取示例数据。
 */
export function loadKnowledgeBases(stored: unknown): KnowledgeBase[] {
  if (!Array.isArray(stored)) {
    return initialKnowledgeBases
  }
  return stored.filter(isRecord).map((item) => ({
    id: String(item.id),
    name: String(item.name),
    desc: typeof item.desc === "string" ? item.desc : "",
    recallPolicyId: typeof item.recallPolicyId === "string" ? item.recallPolicyId : null,
    docIds: Array.isArray(item.docIds) ? item.docIds.map(String) : [],
    folderIds: Array.isArray(item.folderIds) ? item.folderIds.map(String) : [],
    createdAt: typeof item.createdAt === "number" ? item.createdAt : 0,
  }))
}

/**
 * 读取文档树。早期版本的文档挂在知识库下（带 baseId 字段），
 * 迁移时按原知识库名称在根目录生成同名文件夹，并把其下内容移入，文档本身不丢失。
 */
export function loadDocNodes(stored: unknown, baseNames: Map<string, string>): DocNode[] {
  if (!Array.isArray(stored)) {
    return initialDocNodes
  }
  const records = stored.filter(isRecord)
  const legacyBases = new Set(
    records.filter((item) => typeof item.baseId === "string").map((item) => item.baseId as string)
  )
  const migratedId = (parentId: unknown): string => {
    const id = String(parentId)
    return legacyBases.has(id) ? `folder-${id}` : id
  }
  const nodes: DocNode[] = records.flatMap((item): DocNode[] => {
    if (typeof item.id !== "string" || typeof item.name !== "string") {
      return []
    }
    const common = {
      id: item.id,
      name: item.name,
      parentId: migratedId(item.parentId),
      createdAt: typeof item.createdAt === "number" ? item.createdAt : 0,
    }
    if (item.kind === "folder") {
      const folder: DocNode = { kind: "folder", ...common }
      return [folder]
    }
    if (item.kind === "file") {
      const file: DocNode = {
        kind: "file",
        ...common,
        type: (item.type as DocFileType) ?? "file",
        size: typeof item.size === "number" ? item.size : 0,
        chunkPolicyId: String(item.chunkPolicyId ?? ""),
        status: item.status === "processing" || item.status === "failed" ? item.status : "ready",
        ...(typeof item.chunkCount === "number" ? { chunkCount: item.chunkCount } : {}),
      }
      return [file]
    }
    return []
  })
  for (const baseId of legacyBases) {
    nodes.push({
      kind: "folder",
      id: `folder-${baseId}`,
      name: baseNames.get(baseId) ?? baseId,
      parentId: DOC_ROOT,
      createdAt: 0,
    })
  }
  return nodes
}

/** 读取召回策略：旧数据中的重排保留条数（topN）不再属于策略配置，读取时丢弃 */
export function loadRecallPolicies(stored: unknown): RecallPolicy[] {
  if (!Array.isArray(stored)) {
    return initialRecallPolicies
  }
  return stored.filter(isRecord).map((item) => ({
    id: String(item.id),
    name: String(item.name),
    desc: typeof item.desc === "string" ? item.desc : "",
    topK: typeof item.topK === "number" ? item.topK : 20,
    rerankerModelId: typeof item.rerankerModelId === "string" ? item.rerankerModelId : null,
    createdAt: typeof item.createdAt === "number" ? item.createdAt : 0,
  }))
}

/**
 * 读取文档切片：早期版本没有 enabled 字段，补为启用（初始解析即启用）；
 * 已删除文档的切片一并清除；无存数据时回退示例切片。
 */
export function loadDocChunks(stored: unknown, docIds: Set<string>): DocChunk[] {
  if (!Array.isArray(stored)) {
    return initialDocChunks
  }
  return stored
    .filter(isRecord)
    .filter((item) => typeof item.id === "string" && docIds.has(String(item.docId)))
    .map((item) => ({
      id: String(item.id),
      docId: String(item.docId),
      seq: typeof item.seq === "number" ? item.seq : 0,
      title: typeof item.title === "string" ? item.title : "",
      content: typeof item.content === "string" ? item.content : "",
      tokens: typeof item.tokens === "number" ? item.tokens : 0,
      enabled: item.enabled !== false,
    }))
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
