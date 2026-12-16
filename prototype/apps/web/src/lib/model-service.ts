import { resolveBaseUrl } from "./chat-service"
import { networkFailureMessage, providerFetch } from "./provider-http"
import type { ApiFormat, ModelCategory, ModelConfig, Provider } from "./types"

/**
 * 模型服务层：真实调用供应商接口（请求统一走 providerFetch：开发 / 预览服务器
 * 由本地转发中间件代发，避开浏览器直连的 CORS 限制；静态构建产物下退回浏览器直连）。
 * - 测试连接：GET {baseUrl}/models（Anthropic 为 {baseUrl}/v1/models）探活
 * - 拉取模型：同一端点，解析模型 id 列表映射为模型草稿
 */

export type RemoteModel = Pick<ModelConfig, "modelId" | "category"> &
  Partial<Omit<ModelConfig, "id" | "enabled" | "modelId" | "category">>

export type ConnectionTestResult = {
  ok: boolean
  /** 往返延迟（ms） */
  latencyMs?: number
  /** 展示给用户的结果说明 */
  message: string
}

/**
 * 端点校验：仅允许 http/https 协议。端点是用户自行配置的供应商地址、由浏览器
 * 直连（非服务端代表用户转发），本地与内网服务（如 Ollama）为产品明确支持的
 * 场景；Tauri 阶段地址校验移到 Rust 侧时需按服务端标准拒绝环回 / 私有网段。
 */
function assertHttpUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch (error) {
    throw new Error(`无效的端点地址：${raw}`, { cause: error })
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`不支持的端点协议「${parsed.protocol}」，仅允许 http/https`)
  }
  return raw
}

/** 组装带鉴权的请求头（与 chat-service 的约定一致） */
function buildHeaders(provider: Provider, apiFormat: ApiFormat): HeadersInit {
  const headers: Record<string, string> = {}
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

/** 解析模型列表端点（OpenAI 兼容 GET /models；Anthropic GET /v1/models） */
function modelsEndpoint(provider: Provider): string {
  const baseUrl = resolveBaseUrl(provider)
  if (!baseUrl) {
    throw new Error("该供应商未配置接入端点（Base URL），且不在预设官方端点之列")
  }
  const apiFormat = provider.apiFormat ?? "chat-completions"
  const url =
    apiFormat === "anthropic-messages" ? `${baseUrl}/v1/models` : `${baseUrl}/models`
  return assertHttpUrl(url)
}

/** 模型 ID → 类别启发式（远端列表不携带类别时按命名推断） */
function guessCategory(modelId: string): ModelCategory {
  const lowered = modelId.toLowerCase()
  if (lowered.includes("embedding") || lowered.includes("embed")) {
    return "embedding"
  }
  if (lowered.includes("rerank")) {
    return "reranker"
  }
  if (lowered.includes("ocr")) {
    return "ocr"
  }
  if (/(vl|vision|image|mul)/.test(lowered)) {
    return "vlm"
  }
  return "llm"
}

/** 请求模型列表并解析 id 集合（含超时与错误分类） */
async function fetchModelIds(
  provider: Provider
): Promise<{ ids: string[]; latencyMs: number }> {
  const url = modelsEndpoint(provider)
  const startedAt = performance.now()
  let response: Response
  try {
    response = await providerFetch(url, {
      headers: buildHeaders(provider, provider.apiFormat ?? "chat-completions"),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new Error(`连接超时（10 秒）—— 请检查端点地址「${url}」与网络可达性`, { cause: error })
    }
    throw new Error(networkFailureMessage(url), { cause: error })
  }
  const latencyMs = Math.round(performance.now() - startedAt)
  if (!response.ok) {
    // 供应商自身的错误文案（如 BigModel 的「Header 中未收到 Authorization」）一并带出
    const detail = await errorDetail(response)
    const hint =
      response.status === 401 || response.status === 403
        ? "鉴权失败 —— 请检查 API Key 是否已配置且有效"
        : response.status === 404
          ? `端点未提供模型列表接口（${url} 返回 404）—— 部分专属部署只开放对话接口，可直接手动添加模型`
          : `HTTP ${response.status} ${response.statusText}`.trim()
    throw new Error(
      `请求失败：${hint}${detail && !hint.includes(detail) ? `（${detail.slice(0, 160)}）` : ""}`
    )
  }
  // 先取文本再解析：部分专属部署对 /models 返回 200 空体，直接 json() 只能得到
  // 「Unexpected end of JSON input」这种看不出原因的错误
  const text = await response.text()
  if (!text.trim()) {
    throw new Error(
      `端点返回了空响应（HTTP 200，无响应体）：${url} 未实际提供模型列表，可直接手动添加模型`
    )
  }
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch (error) {
    throw new Error(
      `端点返回的不是 JSON（${response.headers.get("content-type") ?? "未知类型"}）：${text.trim().slice(0, 120)}`,
      { cause: error }
    )
  }
  return { ids: parseModelIds(payload, url), latencyMs }
}

/** 从失败响应体中取供应商给出的错误说明（包括本地转发自身的错误） */
async function errorDetail(response: Response): Promise<string> {
  try {
    const parsed = JSON.parse(await response.text()) as {
      error?: { message?: string } | string
      message?: string
    }
    if (typeof parsed.error === "string") {
      return parsed.error
    }
    return parsed.error?.message ?? parsed.message ?? ""
  } catch {
    return ""
  }
}

/**
 * 解析模型列表响应。各家的字段名与包裹层级并不统一（OpenAI 为 data[]，
 * 部分网关为 models[] / items[]，也有直接返回数组的），id 字段也有 id / name / model 之分。
 */
function parseModelIds(payload: unknown, url: string): string[] {
  const list = Array.isArray(payload)
    ? payload
    : pickList(payload, ["data", "models", "items", "results"])
  if (!Array.isArray(list)) {
    throw new Error(`端点响应中没有模型数组（${url}）`)
  }
  return list
    .map((item) => {
      if (typeof item === "string") {
        return item
      }
      if (!item || typeof item !== "object") {
        return ""
      }
      const record = item as Record<string, unknown>
      const value = record.id ?? record.name ?? record.model_id ?? record.model
      return typeof value === "string" ? value : ""
    })
    .filter(Boolean)
}

/** 从对象中取第一个数组字段 */
function pickList(payload: unknown, keys: string[]): unknown[] | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined
  }
  const record = payload as Record<string, unknown>
  for (const key of keys) {
    if (Array.isArray(record[key])) {
      return record[key] as unknown[]
    }
  }
  return undefined
}

/** 拉取供应商的远端模型列表（真实 GET /models，按命名启发式推断类别） */
export async function fetchRemoteModels(provider: Provider): Promise<RemoteModel[]> {
  const { ids } = await fetchModelIds(provider)
  // 思考配置不再按模型 ID 自动预填：接入端点的参数口径由用户在模型弹窗中
  // 显式选择（设置 → 模型 → 编辑模型 → 思考配置），避免识别错误导致请求被拒。
  return ids.map((modelId) => ({
    modelId,
    category: guessCategory(modelId),
  }))
}

/** 模型连通性测试（真实 GET /models 探活；返回结果而非抛错，UI 直接展示） */
export async function testModelConnection(
  provider: Provider,
  model: ModelConfig
): Promise<ConnectionTestResult> {
  if (!provider.enabled) {
    return {
      ok: false,
      message: `供应商「${provider.name}」已停用，请先启用后再测试`,
    }
  }
  try {
    const { ids, latencyMs } = await fetchModelIds(provider)
    const known = ids.includes(model.modelId)
    return {
      ok: true,
      latencyMs,
      message: known
        ? `连接成功 · 模型「${model.modelId}」在服务端列表中 · 往返 ${latencyMs}ms`
        : `连接成功 · 服务提供 ${ids.length} 个模型（「${model.modelId}」未在列表中返回，仍可尝试调用）· 往返 ${latencyMs}ms`,
    }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "连接失败，请稍后重试",
    }
  }
}
