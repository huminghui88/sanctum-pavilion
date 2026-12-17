import type {
  McpImportEntry,
  McpImportResult,
  McpToolMeta,
  McpTransport,
} from "./types"

/**
 * 扩展功能的静态数据：MCP 工具列表的确定性推导（当前未接入真实 MCP 握手，
 * 见 docs/develop/todo.md A-01）与外部 MCP 配置解析。技能已收口为手动导入
 * （SKILL.md / zip），不再有内置广场目录。
 */

let mcpSeedBase = 0

/** 确定性派生 MCP 工具列表（当前未接入真实 MCP 握手；同参数结果稳定） */
export function deriveMcpTools(server: {
  name: string
  endpoint: string
}): McpToolMeta[] {
  let seed = mcpSeedBase
  mcpSeedBase = (mcpSeedBase + 1) % 97
  for (const ch of server.name + server.endpoint) {
    seed = (seed * 31 + ch.charCodeAt(0)) % 9973
  }
  const pool: McpToolMeta[] = [
    { name: "list_resources", description: "列出服务器暴露的资源清单", params: ["cursor?: string"] },
    { name: "query_database", description: "对已连接的数据库执行只读查询", params: ["sql: string", "limit?: number"] },
    { name: "fetch_page", description: "抓取网页并转为 Markdown", params: ["url: string", "timeoutMs?: number"] },
    { name: "search_files", description: "在工作区按名称与内容检索文件", params: ["pattern: string", "glob?: string"] },
    { name: "run_command", description: "在工作区运行命令并返回输出", params: ["command: string", "cwd?: string"] },
    { name: "get_schema", description: "读取数据表结构定义", params: ["table: string"] },
    { name: "memory_write", description: "写入长期记忆条目", params: ["key: string", "value: string"] },
    { name: "memory_read", description: "按 key 读取长期记忆", params: ["key: string"] },
  ]
  const count = 3 + (seed % 4)
  const start = seed % pool.length
  return Array.from({ length: count }, (_, index) => pool[(start + index) % pool.length])
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 单条外部配置：command / args → 本机进程（stdio）；url → 远程端点（type 为 sse 时走 SSE，否则 HTTP） */
function parseMcpEntry(
  entry: Record<string, unknown>
): { transport: McpTransport; endpoint: string } | null {
  const command = typeof entry.command === "string" ? entry.command.trim() : ""
  if (command) {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((arg): arg is string => typeof arg === "string")
      : []
    return { transport: "stdio", endpoint: [command, ...args].join(" ") }
  }
  const url = typeof entry.url === "string" ? entry.url.trim() : ""
  if (/^https?:\/\//i.test(url)) {
    return { transport: entry.type === "sse" ? "sse" : "http", endpoint: url }
  }
  return null
}

/**
 * 解析外部 MCP 配置（Claude Desktop / Cursor 等工具通用的 mcpServers JSON）。
 * 兼容两种写法：`{ "mcpServers": { 名称: 配置 } }`，或直接给出 `{ 名称: 配置 }` 的服务器表。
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
