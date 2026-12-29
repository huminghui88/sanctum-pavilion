/**
 * 文档解析核心的前端类型镜像（与 Rust `src-tauri/src/doc/` 的 serde 形状一一对应）。
 * 预览链路：`fs_preview_file`（工作区文件）/ `doc_preview_doc`（知识库副本）→
 * PreviewPayload → FilePanel / 知识库预览页签消费。
 * 修改后端结构时同步此处，并跑 doc::protocol 侧的 serde 形状单测。
 */

/** 列表条目：depth 为嵌套层级（docx numPr/ilvl 折算；与 Rust doc::ListItem 对齐） */
export type ListItem = {
  text: string
  depth: number
}

/** 富文本块（tag 判别，与 Rust doc::Block 对齐） */
export type Block =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: ListItem[] }
  | { type: "table"; rows: string[][] }

/** 电子表格（与 Rust doc::Sheet 对齐） */
export type Sheet = {
  name: string
  rows: string[][]
  truncated: boolean
}

/** 幻灯片页（与 Rust doc::Slide 对齐） */
export type Slide = {
  title: string
  paragraphs: string[]
}

export type DocMeta = {
  pages: number | null
  truncated: boolean
}

/** 一次文档解析的结果（与 Rust doc::DocContent 对齐） */
export type DocContent = {
  kind: "docx" | "xlsx" | "pptx" | "pdf" | "image"
  blocks?: Block[]
  sheets?: Sheet[]
  slides?: Slide[]
  /** 图片预览的 data URL（base64 内联） */
  dataUrl?: string
  meta: DocMeta
}

/** 预览载荷（与 Rust commands::PreviewPayload 对齐，mode 判别）。
 *  doc.transcript = 入库正文（doc_texts，含视觉转写）——「解析结果」视图优先用它 */
export type PreviewPayload =
  | { mode: "text"; content: { name: string; path: string; content: string; truncated: boolean; size: number } }
  | { mode: "doc"; doc: DocContent; transcript?: string | null }
  | { mode: "unsupported"; name: string; reason: string }

/* ============ 展示投影助手 ============ */

/**
 * 剥离知识库图片位置 token（`\u{1}IMG:<key>\u{1}`，图片处理阶段 1）。
 * Rust 解析器把 token 写进块文本供摄入阶段替换（Rust blocks_to_markdown 保留）；
 * 工作区预览 / 知识库预览不经过替换，渲染前剥离避免控制字符外泄。
 * 与后端 `doc::media::strip_image_tokens` 同规则：成对 IMG 标记剥离，
 * 未闭合 / 非 IMG 标记原样保留（手写扫描，不用正则——控制字符在词法上合法）。
 */
export function stripImageTokens(text: string): string {
  if (!text.includes("\u0001")) return text
  let out = ""
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf("\u0001", cursor)
    if (start === -1) break
    const end = text.indexOf("\u0001", start + 1)
    if (end === -1) break
    if (text.startsWith("IMG:", start + 1) && end > start + 5) {
      out += text.slice(cursor, start)
      cursor = end + 1
    } else {
      // 非 IMG 标记（不应出现）：保留原文，从标记后继续扫
      out += text.slice(cursor, start + 1)
      cursor = start + 1
    }
  }
  out += text.slice(cursor)
  return out
}

/** DocContent → Markdown 文本（知识库预览用 MdLite 渲染；与 Rust blocks_to_markdown 同型） */
export function docToMarkdown(doc: DocContent): string {
  const out: string[] = []
  for (const block of doc.blocks ?? []) {
    switch (block.type) {
      case "heading":
        out.push(`${"#".repeat(Math.min(Math.max(block.level, 1), 6))} ${block.text}`, "")
        break
      case "paragraph":
        out.push(block.text, "")
        break
      case "list":
        // 层级缩进两空格（与 Rust blocks_to_markdown 同型，MdLite 按缩进还原嵌套）
        block.items.forEach((item, i) => {
          const indent = "  ".repeat(item.depth)
          out.push(block.ordered ? `${indent}${i + 1}. ${item.text}` : `${indent}- ${item.text}`)
        })
        out.push("")
        break
      case "table": {
        const [header, ...body] = block.rows
        if (header) {
          out.push(`| ${header.join(" | ")} |`)
          out.push(`| ${header.map(() => "---").join(" | ")} |`)
          for (const row of body) out.push(`| ${row.join(" | ")} |`)
          out.push("")
        }
        break
      }
    }
  }
  for (const sheet of doc.sheets ?? []) {
    out.push(`# ${sheet.name}`, "")
    const [header, ...body] = sheet.rows
    if (header) {
      out.push(`| ${header.join(" | ")} |`)
      out.push(`| ${header.map(() => "---").join(" | ")} |`)
      for (const row of body) out.push(`| ${row.join(" | ")} |`)
      out.push("")
    }
  }
  ;(doc.slides ?? []).forEach((slide, index) => {
    out.push(`# 第 ${index + 1} 页`, "")
    if (slide.title) out.push(slide.title, "")
    for (const paragraph of slide.paragraphs) out.push(paragraph, "")
  })
  let text = out.join("\n")
  while (text.endsWith("\n\n")) text = text.slice(0, -1)
  return stripImageTokens(text)
}

/** 预览载荷 → 摘要行（知识库抽屉预览页脚：规模与截断提示） */
export function docSummary(doc: DocContent): string {
  const notes: string[] = []
  if (doc.kind === "xlsx") notes.push(`${(doc.sheets ?? []).length} 个工作表`)
  if (doc.kind === "pptx") notes.push(`${(doc.slides ?? []).length} 页幻灯片`)
  if (doc.kind === "pdf") {
    if (doc.meta.pages) notes.push(`约 ${doc.meta.pages} 页`)
    notes.push(`${(doc.blocks ?? []).length} 段文本`)
  }
  if (doc.kind === "docx") notes.push(`${(doc.blocks ?? []).length} 个内容块`)
  if (doc.meta.truncated) notes.push("超出预览上限，已截断")
  return notes.join(" · ")
}
