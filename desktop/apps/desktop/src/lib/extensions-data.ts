import type {
  BuiltinToolMeta,
  HubSkill,
  McpImportEntry,
  McpImportResult,
  McpToolMeta,
  McpTransport,
} from "./types"

/**
 * 扩展功能的静态数据：技能广场目录（原型 mock，下载即保存 SKILL.md）、
 * MCP 工具列表的确定性推导（原型阶段无法真实握手 MCP 协议）、外部 MCP 配置解析、系统内置工具元数据。
 */

/** 技能广场目录（Agent Skills 风格：name + description 的 SKILL.md） */
export const HUB_SKILLS: HubSkill[] = [
  {
    id: "hub-mermaid-diagram",
    name: "mermaid-diagram",
    description: "把流程描述渲染为 Mermaid 图（流程图、时序图、架构图），用于方案讲解与文档配图。",
    author: "sanctum",
    content: "---\nname: mermaid-diagram\ndescription: 把流程描述渲染为 Mermaid 图（流程图、时序图、架构图）\n---\n\n# Mermaid 图生成\n\n1. 从用户描述中提取参与者、步骤与分支条件。\n2. 选择最合适的图类型：流程（graph）、时序（sequence）、状态（state）。\n3. 输出代码块，语言标记为 mermaid，节点 id 使用英文，标签使用中文。\n4. 分支超过 5 个时建议拆分为多张图。",
  },
  {
    id: "hub-code-review",
    name: "code-review",
    description: "按团队规范审查代码：命名、边界条件、错误处理与测试覆盖，输出分级建议。",
    author: "sanctum",
    content: "---\nname: code-review\ndescription: 按团队规范审查代码并输出分级建议\n---\n\n# 代码审查\n\n按优先级输出问题清单（P0 阻断 / P1 应修 / P2 建议），每条包含：位置、问题、修改建议与示例片段。",
  },
  {
    id: "hub-docs-outline",
    name: "docs-outline",
    description: "根据主题生成技术文档大纲：背景、术语、架构、接口、边界与 FAQ。",
    author: "sanctum",
    content: "---\nname: docs-outline\ndescription: 生成技术文档大纲\n---\n\n# 文档大纲生成\n\n固定章节：背景与目标、术语表、整体架构、接口说明、边界与限制、FAQ。按主题填充要点。",
  },
  {
    id: "hub-sql-explain",
    name: "sql-explain",
    description: "解释 SQL 的执行计划与索引命中情况，并给出改写建议。",
    author: "sanctum",
    content: "---\nname: sql-explain\ndescription: 解释 SQL 执行计划并给出改写建议\n---\n\n# SQL 解释\n\n1. 识别查询模式（点查 / 范围 / 聚合 / 连接）。\n2. 指出可能的索引命中与全表扫描风险。\n3. 输出改写建议与预期收益。",
  },
  {
    id: "hub-meeting-notes",
    name: "meeting-notes",
    description: "把会议记录整理为结论、待办与风险三段式，自动标注负责人与截止时间。",
    author: "sanctum",
    content: "---\nname: meeting-notes\ndescription: 会议记录整理为结论 / 待办 / 风险\n---\n\n# 会议纪要\n\n输出三段：结论（一致同意的决策）、待办（负责人 + 截止）、风险（未达成一致或外部依赖）。",
  },
  {
    id: "hub-i18n-check",
    name: "i18n-check",
    description: "检查文案中的硬编码字符串并输出多语言 key 命名建议。",
    author: "sanctum",
    content: "---\nname: i18n-check\ndescription: 检查硬编码文案并给出 i18n key 建议\n---\n\n# 文案国际化检查\n\n扫描组件中的中文与英文提示文案，输出 key 命名（模块.位置.语义）与默认翻译。",
  },
]

let mcpSeedBase = 0

/** 确定性派生 MCP 工具列表（原型阶段无法真实握手 MCP 协议；同参数结果稳定） */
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

/** 系统内置工具元数据（只读预览；试用执行见工具页的 TRIAL 实现） */
export const BUILTIN_TOOLS: BuiltinToolMeta[] = [
  {
    id: "current-time",
    name: "当前时间",
    description: "获取当前本地日期时间与星期，支持指定 UTC 偏移。",
    inputs: [
      {
        name: "tzOffset",
        type: "number",
        required: false,
        desc: "UTC 偏移小时数，如 8（缺省使用本机时区）",
      },
    ],
    output: "格式化日期时间（YYYY-MM-DD HH:mm:ss · 星期X）",
  },
  {
    id: "token-estimate",
    name: "Token 估算",
    description: "按 CJK 与字符混合规则估算文本 token 数，与会话统计使用同一实现。",
    inputs: [{ name: "text", type: "string", required: true, desc: "待估算的文本" }],
    output: "估算 token 数（整数）",
  },
  {
    id: "text-stats",
    name: "文本统计",
    description: "统计文本的字符数、词数与行数。",
    inputs: [{ name: "text", type: "string", required: true, desc: "待统计的文本" }],
    output: "字符数 / 词数 / 行数 汇总",
  },
  {
    id: "session-search",
    name: "任务检索",
    description: "在本地任务列表中按关键词检索标题与消息内容。",
    inputs: [{ name: "keyword", type: "string", required: true, desc: "检索关键词" }],
    output: "匹配的任务标题列表",
  },
  {
    id: "project-overview",
    name: "项目概览",
    description: "汇总所有项目及其下的任务数量。",
    inputs: [],
    output: "「项目名 → 任务数」列表",
  },
]
