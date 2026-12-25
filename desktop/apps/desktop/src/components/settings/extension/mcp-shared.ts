/**
 * MCP 接入 / 编辑的共享常量与草稿类型。
 * 列表（skills-panel）与二级页（mcp-editor）共用，避免传输方式标签漂移。
 */
import type { PopoverSelectOption } from "@/components/popover-select"
import type { McpTransport } from "@/lib/types"

export const TRANSPORT_OPTIONS: PopoverSelectOption<McpTransport>[] = [
  { value: "stdio", label: "stdio（本机启动外部服务）" },
  { value: "sse", label: "SSE（远程端点）" },
  { value: "http", label: "HTTP（远程端点）" },
]

export const TRANSPORT_LABELS: Record<McpTransport, string> = {
  stdio: "stdio",
  sse: "SSE",
  http: "HTTP",
}

/** 接入 / 编辑的保存草稿：与后端 McpServerConfig 的结构化字段对齐 */
export type McpDraft = {
  name: string
  transport: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  enabled: boolean
}
