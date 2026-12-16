import { networkFailureMessage, providerFetch } from "./provider-http"
import type {
  ChatMessage,
  ChatRole,
  ContextRefKind,
  ModelConfig,
  MessageContextRef,
  Provider,
} from "./types"

/**
 * 会话服务层：真实调用模型供应商的 OpenAI 兼容 / Anthropic 接口，流式收发。
 * 请求统一走 providerFetch（开发 / 预览服务器由本地转发中间件代发，避开浏览器直连的
 * CORS 限制；静态构建产物下退回浏览器直连），本层函数签名不变。
 */

/** 预设供应商的官方端点（用户未填 baseUrl 时使用） */
export const PROVIDER_ENDPOINTS: Record<string, string> = {
  bigmodel: "https://open.bigmodel.cn/api/paas/v4",
  aliyun: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  modelscope: "https://api-inference.modelscope.cn/v1",
  local: "http://localhost:11434/v1",
}

/** 解析供应商的实际接入端点（去尾部斜杠；无可用端点返回 null） */
export function resolveBaseUrl(provider: Provider): string | null {
  const base = (provider.baseUrl ?? "").trim() || PROVIDER_ENDPOINTS[provider.id] || ""
  const cleaned = base.replace(/\/+$/, "")
  return cleaned || null
}

/**
 * 近似 tokens 估算：CJK 字符约 0.6 token/字，其余文本约 4 字符/token。
 * 仅在 API 未返回 usage 时使用（结果会标记 approx）。
 */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0
  }
  const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length
  const rest = text.length - cjk
  return Math.max(1, Math.ceil(cjk * 0.6 + rest / 4))
}

let localMessageSeed = 0

/** 本地消息工厂（事件回调中调用）：生成 id 与时间戳 */
export function createLocalMessage(
  role: ChatRole,
  content: string,
  extra?: Partial<Omit<ChatMessage, "id" | "role" | "content" | "createdAt">>
): ChatMessage {
  localMessageSeed += 1
  return {
    id: `m-${Date.now().toString(36)}-${localMessageSeed}`,
    role,
    content,
    status: "done",
    createdAt: Date.now(),
    ...extra,
  }
}

export type ChatTurn = {
  role: "system" | "user" | "assistant"
  content: string
  /** 发送时附带的上下文引用（附件 / 文件 / 技能 / 知识库 / 指令）；请求时拼为说明文本 */
  refs?: MessageContextRef[]
}

/** 上下文引用类别的请求文案（原型阶段以说明行注入；Tauri 阶段替换为真实内容装载） */
const REF_LABELS: Record<ContextRefKind, string> = {
  attach: "附件",
  file: "引用文件",
  skill: "启用技能",
  kb: "额外知识库",
  command: "执行指令",
}

/** 渲染一条消息的发送文本：有上下文引用时在正文后追加说明 */
export function turnText(turn: ChatTurn): string {
  if (!turn.refs || turn.refs.length === 0) {
    return turn.content
  }
  const grouped = (Object.keys(REF_LABELS) as ContextRefKind[])
    .map((kind) => {
      const names = turn.refs!.filter((ref) => ref.kind === kind).map((ref) => ref.name)
      return names.length > 0 ? `- ${REF_LABELS[kind]}：${names.join("、")}` : null
    })
    .filter((line): line is string => line !== null)
  return `${turn.content}\n\n【本轮上下文】\n${grouped.join("\n")}`
}

export type StreamChatResult = {
  content: string
  /** 思考过程文本（模型返回 reasoning_content / thinking_delta 时累计） */
  reasoning: string
  inputTokens: number
  outputTokens: number
  /** tokens 为估算值（接口未返回 usage） */
  approx: boolean
  /** 首 token 延迟（ms） */
  latencyMs: number
  /** 生成总耗时（ms） */
  durationMs: number
}

/** 组装带鉴权的请求头 */
function buildHeaders(provider: Provider, apiFormat: Provider["apiFormat"]): HeadersInit {
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (provider.apiKey) {
    if (apiFormat === "anthropic-messages") {
      headers["x-api-key"] = provider.apiKey
      headers["anthropic-version"] = "2023-06-01"
    } else {
      headers.Authorization = `Bearer ${provider.apiKey}`
    }
  }
  return headers
}

/** 读取 SSE 响应体：按行解析 "data: {...}" 事件，[DONE] 结束 */
async function readSSE(
  body: ReadableStream<Uint8Array>,
  onData: (payload: string) => void
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    buffer += decoder.decode(value, { stream: true })
    let newlineIndex = buffer.indexOf("\n")
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim()
      buffer = buffer.slice(newlineIndex + 1)
      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim()
        if (payload && payload !== "[DONE]") {
          onData(payload)
        }
      }
      newlineIndex = buffer.indexOf("\n")
    }
  }
}

/** 发起流式聊天请求，逐段回调增量文本；统计信息从 usage 读取，缺失时估算 */
export async function streamChat(opts: {
  provider: Provider
  model: ModelConfig
  /** 完整对话上下文（含刚发送的这条 user 消息） */
  turns: ChatTurn[]
  signal: AbortSignal
  onDelta: (chunk: string) => void
  /** 思考强度档位（所选模型 reasoningLevels 原文；仅用于语义标记） */
  thinking?: string
  /** 推理参数映射 JSON（配置于模型高级配置，请求时合并进请求体） */
  reasoningMapping?: string
  /** 思考过程增量回调（reasoning_content / thinking_delta） */
  onReasoning?: (chunk: string) => void
}): Promise<StreamChatResult> {
  const { provider, model, turns, signal, onDelta, onReasoning } = opts
  const baseUrl = resolveBaseUrl(provider)
  if (!baseUrl) {
    throw new Error("该供应商未配置接入端点（Base URL），请在设置 → 模型中填写")
  }
  const apiFormat = provider.apiFormat ?? "chat-completions"
  const startedAt = performance.now()
  let firstTokenAt = 0
  let content = ""
  let reasoning = ""
  let usage: { input?: number; output?: number } | null = null

  // 推理参数映射：统一走「推理参数映射」单字段（JSON 原文，支持 {{level}} 占位符，
  // 请求时替换为所选档位原文；原型阶段用占位符替换代替 CEL 求值，Tauri 阶段替换为
  // 按档位求值的 CEL 表达式结果）。「无思考」档不注入，保持既有行为。
  let reasoningExtra: Record<string, unknown> = {}
  const level = opts.thinking ?? ""
  const thinkingDisabled =
    /^(disabled|off|none)$/i.test(level) || ["无思考", "关闭", "无"].includes(level)
  const parseMapping = (raw: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  if (opts.reasoningMapping && !thinkingDisabled) {
    reasoningExtra = parseMapping(opts.reasoningMapping.replaceAll("{{level}}", level)) ?? {}
  }

  let url: string
  let requestBody: string
  if (apiFormat === "anthropic-messages") {
    const system = turns
      .filter((turn) => turn.role === "system")
      .map((turn) => turn.content)
      .join("\n\n")
    url = `${baseUrl}/messages`
    requestBody = JSON.stringify({
      model: model.modelId,
      max_tokens: model.maxOutput ?? 4096,
      ...(system ? { system } : {}),
      messages: turns
        .filter((turn) => turn.role !== "system")
        .map((turn) => ({ role: turn.role, content: turnText(turn) })),
      stream: true,
      ...reasoningExtra,
    })
  } else {
    url = `${baseUrl}/chat/completions`
    requestBody = JSON.stringify({
      model: model.modelId,
      messages: turns.map((turn) => ({ role: turn.role, content: turnText(turn) })),
      stream: true,
      stream_options: { include_usage: true },
      ...reasoningExtra,
    })
  }

  if (import.meta.env.DEV) {
    // 开发期打印实际发出的请求体（不含鉴权信息，密钥在请求头）便于核对思考参数口径
    console.debug("[sanctum] chat request →", url, requestBody)
  }

  let response: Response
  try {
    response = await providerFetch(url, {
      method: "POST",
      headers: buildHeaders(provider, apiFormat),
      body: requestBody,
      signal,
    })
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    throw new Error(networkFailureMessage(baseUrl), { cause: error })
  }

  if (!response.ok) {
    let detail = ""
    try {
      const text = await response.text()
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
        detail =
          (typeof parsed.error === "string" ? parsed.error : parsed.error?.message) ??
          parsed.message ??
          text.slice(0, 200)
      } catch {
        detail = text.slice(0, 200)
      }
    } catch {
      // 忽略错误体读取失败
    }
    throw new Error(
      `请求失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}${
        response.status === 401 || response.status === 403
          ? "\n请检查 API Key 是否已配置且有效"
          : ""
      }`
    )
  }

  if (!response.body) {
    throw new Error("服务未返回响应体，无法流式读取")
  }

  await readSSE(response.body, (payload) => {
    let chunk: {
      choices?: {
        delta?: { content?: string; reasoning_content?: string; reasoning?: string }
      }[]
      usage?: { prompt_tokens?: number; completion_tokens?: number } | null
      type?: string
      delta?: { text?: string; thinking?: string }
      message?: { usage?: { input_tokens?: number; output_tokens?: number } }
      usage_delta?: { output_tokens?: number }
      error?: { message?: string; type?: string } | string
    }
    try {
      chunk = JSON.parse(payload) as typeof chunk
    } catch {
      return
    }

    // 上游可能以 HTTP 200 + 流内 error 事件拒绝请求（vLLM 系网关与部分兼容网关
    // 的常见行为）：不解析的话错误被静默忽略，消息以空内容收场，表现为「无反应」
    if (chunk.error) {
      throw new Error(
        `上游在流式返回中报错：${
          typeof chunk.error === "string"
            ? chunk.error
            : (chunk.error.message ?? JSON.stringify(chunk.error).slice(0, 200))
        }`
      )
    }

    if (apiFormat === "anthropic-messages") {
      if (chunk.type === "error") {
        throw new Error("上游在流式返回中报错（Anthropic error 事件）")
      }
      if (chunk.type === "content_block_delta") {
        // thinking_delta：思考过程；text_delta：正文
        if (chunk.delta?.thinking) {
          reasoning += chunk.delta.thinking
          onReasoning?.(chunk.delta.thinking)
        } else if (chunk.delta?.text) {
          if (!firstTokenAt) {
            firstTokenAt = performance.now()
          }
          content += chunk.delta.text
          onDelta(chunk.delta.text)
        }
      } else if (chunk.type === "message_start" && chunk.message?.usage) {
        usage = {
          input: chunk.message.usage.input_tokens,
          output: chunk.message.usage.output_tokens,
        }
      } else if (chunk.type === "message_delta") {
        const out = chunk.usage_delta?.output_tokens
        if (out) {
          usage = { input: usage?.input, output: out }
        }
      }
      return
    }

    // OpenAI 兼容（chat/completions）：reasoning_content / reasoning 为思考过程
    const choice = chunk.choices?.[0]
    const reasoningDelta = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning
    if (reasoningDelta) {
      reasoning += reasoningDelta
      onReasoning?.(reasoningDelta)
    }
    const delta = choice?.delta?.content
    if (delta) {
      if (!firstTokenAt) {
        firstTokenAt = performance.now()
      }
      content += delta
      onDelta(delta)
    }
    if (chunk.usage) {
      usage = {
        input: chunk.usage.prompt_tokens,
        output: chunk.usage.completion_tokens,
      }
    }
  })

  const durationMs = Math.round(performance.now() - startedAt)
  const latencyMs = firstTokenAt ? Math.round(firstTokenAt - startedAt) : durationMs
  const inputText = turns.map((turn) => turn.content).join("\n")
  // usage 在 SSE 回调闭包内赋值，读取时显式还原类型
  const resolvedUsage = usage as { input?: number; output?: number } | null
  const inputTokens = resolvedUsage?.input ?? estimateTokens(inputText)
  const outputTokens = resolvedUsage?.output ?? estimateTokens(content)

  return {
    content,
    reasoning,
    inputTokens,
    outputTokens,
    approx: !usage,
    latencyMs,
    durationMs,
  }
}
