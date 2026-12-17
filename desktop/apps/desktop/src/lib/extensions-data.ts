import type {
  McpImportEntry,
  McpImportResult,
  McpToolMeta,
  McpTransport,
} from "./types"

/**
 * 扩展功能的数据层（A-01 起）：外部 MCP 配置（mcpServers JSON）解析。
 * 工具列表不再本地推导——真实握手由后端 mcp_sync_tools（rmcp SDK）完成；
 * 本文件仅保留导入解析与「JSON Schema → 展示摘要」的纯函数。
 * 技能已收口为手动导入（SKILL.md / zip），不再有内置广场目录。
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * 单条外部配置：command / args → 本机进程（stdio，含 env 透传）；
 * url → 远程端点（type 为 sse 标记旧 SSE，否则 http；后端统一按
 * Streamable HTTP 优先 + 旧 SSE 兼容处理）。
 */
function parseMcpEntry(
  entry: Record<string, unknown>
): Omit<McpImportEntry, "name"> | null {
  const command = typeof entry.command === "string" ? entry.command.trim() : ""
  if (command) {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((arg): arg is string => typeof arg === "string")
      : []
    const env: Record<string, string> = {}
    const rawEnv = asRecord(entry.env)
    if (rawEnv) {
      for (const [key, value] of Object.entries(rawEnv)) {
        if (typeof value === "string") {
          env[key] = value
        }
      }
    }
    return {
      transport: "stdio" as McpTransport,
      command,
      args,
      ...(Object.keys(env).length > 0 ? { env } : {}),
    }
  }
  const url = typeof entry.url === "string" ? entry.url.trim() : ""
  if (/^https?:\/\//i.test(url)) {
    return {
      transport: (entry.type === "sse" ? "sse" : "http") as McpTransport,
      url,
    }
  }
  return null
}

/**
 * 解析外部 MCP 配置文本：兼容 `{ mcpServers: { 名称: 配置 } }` 与
 * 裸 `{ 名称: 配置 }` 两种顶层形状；缺命令 / 地址的条目计入 skipped。
 */
export function parseMcpConfig(text: string): McpImportResult {
  if (!text.trim()) {
    return { ok: true, entries: [], skipped: 0 }
  }
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "JSON 解析失败" }
  }
  const rootRecord = asRecord(root)
  const table = (rootRecord ? asRecord(rootRecord.mcpServers) : null) ?? rootRecord
  if (!table) {
    return {
      ok: false,
      error: "未识别到服务器配置：需要 mcpServers 对象，或「名称 → 配置」形式的对象。",
    }
  }

  const entries: McpImportEntry[] = []
  let skipped = 0
  for (const [key, value] of Object.entries(table)) {
    const entry = asRecord(value)
    if (!entry) {
      skipped += 1
      continue
    }
    const parsed = parseMcpEntry(entry)
    const explicitName = typeof entry.name === "string" ? entry.name.trim() : ""
    const name = explicitName || key.trim()
    if (!parsed || !name) {
      skipped += 1
      continue
    }
    entries.push({ name, ...parsed })
  }
  return { ok: true, entries, skipped }
}

/**
 * 后端同步结果（McpToolEntry 形状：name/description/inputSchema/readOnly）
 * → 前端 McpToolMeta：补 `名称: 类型` 展示摘要。
 */
export function toMcpToolMeta(raw: {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  readOnly?: boolean
}): McpToolMeta {
  return {
    name: raw.name,
    description: raw.description ?? "",
    params: summarizeSchema(raw.inputSchema),
    inputSchema: raw.inputSchema,
    readOnly: raw.readOnly,
  }
}

/** JSON Schema properties → `名称: 类型` 摘要（无 properties 时返回空） */
export function summarizeSchema(schema: unknown): string[] {
  const record = asRecord(schema)
  const properties = record ? asRecord(record.properties) : null
  if (!properties) {
    return []
  }
  const required = Array.isArray(record?.required) ? (record!.required as unknown[]) : []
  return Object.entries(properties).map(([key, value]) => {
    const entry = asRecord(value)
    const type =
      (entry?.type as string | undefined) ??
      (Array.isArray(entry?.anyOf) ? "any" : entry ? "object" : "any")
    const optional = required.includes(key) ? "" : "?"
    return `${key}${optional}: ${type}`
  })
}
