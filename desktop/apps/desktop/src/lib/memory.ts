/**
 * 记忆系统（B-14）契约与纯函数。
 *
 * 对标 ZCode Project Memory 的轻量适配：
 * - ZCode 用「工作区 memory 目录 + MEMORY.md 索引 + 事实文件 frontmatter」，
 *   由主智能体按用户要求写文件，成功轮次后由后台提取子代理整理；没有数据库表、
 *   没有手动命令，也没有内容脱敏。
 * - 方寸阁存 SQLite kv（`fangcun-memory` v1，Rust `agent/memory.rs` 为权威），
 *   条目 `{id, text, kind, source, projectId, createdAt}`；注入在动态 system 段
 *   「# 记忆」（自动提取会随时新增，写稳定段会破坏 B-08 缓存前缀）。
 *
 * 本文件只放前端契约类型与可单测的纯函数（分组 / 自动提取门控 / 文案）。
 * 存储读写全部经 IPC（`lib/tauri.ts`），手动保存与自动提取都由 Rust 原子落库。
 */

/** 记忆类型（与 Rust `normalize_kind` 对齐） */
export type MemoryKind = "user" | "feedback" | "project" | "reference"

/** 记忆来源：设置页 / 消息操作手动保存、模型 remember 工具、成功轮次自动提取 */
export type MemorySource = "manual" | "model" | "auto"

export type MemoryEntry = {
  id: string
  text: string
  kind: MemoryKind
  source: MemorySource
  /** 归属项目（缺省 = 全局；项目记忆只在该项目的会话注入） */
  projectId?: string | null
  createdAt: number
}

export type MemorySnapshot = {
  version: number
  /** 总开关：关闭后不注入提示词、不注册 remember 工具 */
  enabled: boolean
  /** 自动提取（成功轮次后辅模型分析会话；默认关闭） */
  autoExtract: boolean
  entries: MemoryEntry[]
}

export type MemoryAddOutcome = {
  entry: MemoryEntry
  /** true = 已有相同记忆（未新增） */
  duplicate: boolean
}

export type MemoryMergeOutcome = {
  added: MemoryEntry[]
  skipped: number
}

/** 单条正文上限（字符；与 Rust `MAX_ENTRY_CHARS` 同步） */
export const MEMORY_MAX_ENTRY_CHARS = 500
/** 条目数上限（与 Rust `MAX_ENTRIES` 同步） */
export const MEMORY_MAX_ENTRIES = 200
/** 自动提取的最小问答长度（助手正文；太短的轮次没有长期价值） */
export const MEMORY_EXTRACT_MIN_ASSISTANT_CHARS = 40
/** 自动提取的最小用户输入长度 */
export const MEMORY_EXTRACT_MIN_USER_CHARS = 10
/** 同一会话自动提取的最小间隔（长会话里避免每轮都调辅模型） */
export const MEMORY_EXTRACT_THROTTLE_MS = 30_000
/** 消息「记住这一点」预填内容上限（对话框里可再改） */
export const MEMORY_DRAFT_CHARS = 500

export const MEMORY_KIND_META: Record<
  MemoryKind,
  { label: string; desc: string }
> = {
  user: { label: "用户", desc: "用户是谁：身份、环境、稳定偏好" },
  feedback: { label: "协作", desc: "如何与用户协作：表达 / 流程偏好" },
  project: { label: "项目", desc: "进行中的目标、约束与决定" },
  reference: { label: "参考", desc: "外部资源的指引（链接 / 文档位置）" },
}

export const MEMORY_SOURCE_LABEL: Record<MemorySource, string> = {
  manual: "手动",
  model: "模型",
  auto: "自动",
}

/** 记忆类型归一（脏数据 / 未知值回 user；与 Rust 同口径） */
export function normalizeMemoryKind(value: unknown): MemoryKind {
  return value === "feedback" || value === "project" || value === "reference"
    ? value
    : "user"
}

/** 归一化快照（旧数据 / 缺字段兜底；后端已是权威，这里只防渲染异常） */
export function normalizeMemorySnapshot(value: unknown): MemorySnapshot {
  const obj = (value && typeof value === "object" ? value : {}) as Record<
    string,
    unknown
  >
  const entries = Array.isArray(obj.entries)
    ? obj.entries
        .map((item) => normalizeMemoryEntry(item))
        .filter((entry): entry is MemoryEntry => entry !== null)
    : []
  return {
    version: typeof obj.version === "number" ? obj.version : 1,
    enabled: obj.enabled !== false,
    autoExtract: obj.autoExtract === true,
    entries,
  }
}

function normalizeMemoryEntry(value: unknown): MemoryEntry | null {
  const obj = (value && typeof value === "object" ? value : {}) as Record<
    string,
    unknown
  >
  const text = typeof obj.text === "string" ? obj.text.trim() : ""
  const id = typeof obj.id === "string" ? obj.id : ""
  if (!text || !id) {
    return null
  }
  return {
    id,
    text,
    kind: normalizeMemoryKind(obj.kind),
    source:
      obj.source === "auto" || obj.source === "model" ? obj.source : "manual",
    projectId:
      typeof obj.projectId === "string" && obj.projectId.trim()
        ? obj.projectId
        : null,
    createdAt: typeof obj.createdAt === "number" ? obj.createdAt : 0,
  }
}

/** 分组（设置页列表）：全局在前，项目按项目名排序；未知项目归「已删除的项目」 */
export type MemoryGroup = {
  /** null = 全局 */
  projectId: string | null
  label: string
  entries: MemoryEntry[]
}

export function groupMemoryEntries(
  entries: MemoryEntry[],
  projects: { id: string; name: string }[]
): MemoryGroup[] {
  const names = new Map(projects.map((project) => [project.id, project.name]))
  const global: MemoryEntry[] = []
  const byProject = new Map<string, MemoryEntry[]>()
  for (const entry of entries) {
    if (!entry.projectId) {
      global.push(entry)
      continue
    }
    const list = byProject.get(entry.projectId) ?? []
    list.push(entry)
    byProject.set(entry.projectId, list)
  }
  const groups: MemoryGroup[] = []
  if (global.length > 0) {
    groups.push({ projectId: null, label: "全局记忆（所有会话可见）", entries: sortMemory(global) })
  }
  for (const projectId of [...byProject.keys()].sort((left, right) =>
    (names.get(left) ?? left).localeCompare(names.get(right) ?? right, "zh-CN")
  )) {
    groups.push({
      projectId,
      label: names.get(projectId) ?? "已删除的项目",
      entries: sortMemory(byProject.get(projectId) ?? []),
    })
  }
  return groups
}

/** 设置页排序：新条目在前（同一时刻按 id 稳定） */
export function sortMemory(entries: MemoryEntry[]): MemoryEntry[] {
  return [...entries].sort(
    (left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id)
  )
}

/** 消息操作预填：折叠空白并截断到对话框上限 */
export function memoryDraftFromMessage(content: string): string {
  const collapsed = content
    .replace(/\[[^\]]*\]\((?:attach|kb|skill|file):[^)]*\)/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .trim()
  const chars = Array.from(collapsed)
  if (chars.length <= MEMORY_DRAFT_CHARS) {
    return collapsed
  }
  return `${chars.slice(0, MEMORY_DRAFT_CHARS).join("")}…`
}

/**
 * 自动提取门控（纯函数）：用户输入与助手正文都够长才值得请求辅模型。
 * 开关（enabled / autoExtract）由后端在 IPC 入口二次校验，这里只判内容。
 */
export function shouldExtractMemory(input: {
  userText: string
  assistantText: string
}): boolean {
  const user = input.userText.trim()
  const assistant = input.assistantText.trim()
  return (
    Array.from(user).length >= MEMORY_EXTRACT_MIN_USER_CHARS &&
    Array.from(assistant).length >= MEMORY_EXTRACT_MIN_ASSISTANT_CHARS
  )
}

/** 条目正文长度（字符）校验：对话框保存按钮的禁用条件 */
export function isMemoryTextValid(text: string): boolean {
  const chars = Array.from(text.trim())
  return chars.length > 0 && chars.length <= MEMORY_MAX_ENTRY_CHARS
}
