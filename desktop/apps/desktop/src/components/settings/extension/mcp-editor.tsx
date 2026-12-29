/**
 * 接入 / 编辑外部 MCP 服务器（设置 → 扩展管理 → 技能 → MCP）。
 *
 * 原 38rem 弹窗改为设置内二级页：stdio 的启动命令 / 参数 / 环境变量、
 * 远程端点地址在整列宽度内展开。保存由技能页负责（写入 kv 并触发握手同步）。
 */
import { useState } from "react"

import { Input } from "@workspace/ui/components/input"
import { Switch } from "@workspace/ui/components/switch"
import { Textarea } from "@workspace/ui/components/textarea"

import { PopoverSelect } from "@/components/popover-select"
import {
  DetailField,
  SettingsDetailPage,
} from "@/components/settings/detail-page"
import { mcpServerTarget } from "@/lib/types"
import type { McpServer, McpTransport } from "@/lib/types"

import {
  TRANSPORT_LABELS,
  TRANSPORT_OPTIONS,
  type McpDraft,
} from "./mcp-shared"

export function McpEditor({
  initial,
  onSave,
  onBack,
  onDelete,
}: {
  /** null = 新建 */
  initial: McpServer | null
  onSave: (draft: McpDraft) => void
  onBack: () => void
  onDelete?: () => void
}) {
  const [name, setName] = useState(initial?.name ?? "")
  const [transport, setTransport] = useState<McpTransport>(
    initial?.transport ?? "stdio"
  )
  const [command, setCommand] = useState(initial?.command ?? "")
  const [argsText, setArgsText] = useState((initial?.args ?? []).join("\n"))
  const [envText, setEnvText] = useState(
    Object.entries(initial?.env ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join("\n")
  )
  const [url, setUrl] = useState(initial?.url ?? "")
  const [enabled, setEnabled] = useState(initial?.enabled ?? true)

  const nameTrimmed = name.trim()
  const commandTrimmed = command.trim()
  // 与后端 client.rs 的校验对齐：单个 token、不含空白（参数走 args 列表）
  const commandValid = commandTrimmed.length > 0 && !/\s/.test(commandTrimmed)
  const urlValid = /^https?:\/\//i.test(url.trim())
  const targetValid = transport === "stdio" ? commandValid : urlValid
  const canSave = nameTrimmed.length > 0 && targetValid

  /** 参数：每行一个（直传给子进程 argv，不经 shell 拆分） */
  const args = argsText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  /** 环境变量：KEY=VALUE 每行一个 */
  const env: Record<string, string> = {}
  for (const line of envText.split(/\r?\n/)) {
    const eq = line.indexOf("=")
    if (eq > 0) {
      env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
    }
  }

  const save = () => {
    if (!canSave) {
      return
    }
    onSave(
      transport === "stdio"
        ? {
            name: nameTrimmed,
            transport,
            command: commandTrimmed,
            ...(args.length > 0 ? { args } : {}),
            ...(Object.keys(env).length > 0 ? { env } : {}),
            url: undefined,
            enabled,
          }
        : {
            name: nameTrimmed,
            transport,
            url: url.trim(),
            command: undefined,
            args: undefined,
            env: undefined,
            enabled,
          }
    )
  }

  return (
    <SettingsDetailPage
      parent="MCP"
      current={initial ? initial.name : "新建服务器"}
      title={initial ? "编辑 MCP 服务器" : "接入 MCP 服务器"}
      description="填写外部 MCP 服务提供的连接信息，保存后自动连接并同步工具列表。连接目标变更时旧工具清单会作废并重新同步。"
      meta={
        initial
          ? `${TRANSPORT_LABELS[initial.transport]} · ${mcpServerTarget(initial)}`
          : "新建服务器"
      }
      onBack={onBack}
      onSubmit={save}
      saveDisabled={!canSave}
      onDelete={onDelete}
    >
      <div className="grid grid-cols-1 gap-x-5 gap-y-4 @min-[48rem]:grid-cols-2">
        <DetailField label="名称" required>
          <Input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="如：团队知识库"
          />
        </DetailField>

        <DetailField label="连接方式">
          <PopoverSelect
            value={transport}
            options={TRANSPORT_OPTIONS}
            onChange={setTransport}
            className="w-full"
            triggerClassName="h-9 w-full"
          />
        </DetailField>
      </div>

      {transport === "stdio" ? (
        <>
          <DetailField
            label="启动命令"
            required
            hint="只填可执行文件本身，在本机启动外部 MCP 服务进程；参数填到下面。"
            error={
              commandTrimmed && !commandValid
                ? "命令不能含空格，请把参数逐行填到「命令参数」。"
                : undefined
            }
          >
            <Input
              value={command}
              onChange={(event) => setCommand(event.target.value)}
              placeholder="如：npx、uvx 或 node"
              className="h-9 rounded-lg font-mono text-body-sm"
            />
          </DetailField>

          <div className="grid grid-cols-1 gap-4 @min-[52rem]:grid-cols-2">
            <DetailField
              label="命令参数"
              hint="每行一个参数，直传给进程（不经 shell 拆分）。"
            >
              <Textarea
                value={argsText}
                onChange={(event) => setArgsText(event.target.value)}
                rows={4}
                placeholder={
                  "-y\n@modelcontextprotocol/server-filesystem\nD:\\shared-docs"
                }
                className="min-h-0 rounded-lg font-mono text-body-sm"
              />
            </DetailField>

            <DetailField
              label="环境变量（可选）"
              hint="每行 KEY=VALUE，附加给子进程环境。"
            >
              <Textarea
                value={envText}
                onChange={(event) => setEnvText(event.target.value)}
                rows={4}
                placeholder={"API_KEY=..."}
                className="min-h-0 rounded-lg font-mono text-body-sm"
              />
            </DetailField>
          </div>
        </>
      ) : (
        <DetailField
          label="服务地址"
          required
          hint="外部 MCP 服务提供的端点地址，须为 http(s) 地址。"
          error={
            url.trim() && !urlValid ? "端点必须为 http(s) 地址" : undefined
          }
        >
          <Input
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://mcp.example.com/mcp"
            className="h-9 rounded-lg font-mono text-body-sm"
          />
        </DetailField>
      )}

      <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
        <span className="text-body-sm font-semibold text-foreground">
          接入后启用
        </span>
        <Switch
          checked={enabled}
          onCheckedChange={setEnabled}
          aria-label="接入后启用"
        />
      </div>
    </SettingsDetailPage>
  )
}
