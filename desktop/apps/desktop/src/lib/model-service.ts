import { invoke } from "@tauri-apps/api/core"

import { defaultInputTypes, type ModelCategory, type ModelConfig, type Provider } from "./types"

/**
 * 模型服务层：真实调用供应商接口（请求由 Rust 后端代发，不存在 CORS 限制）。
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

/** 后端返回的远端模型草稿（能力字段为端点 /models 的尽力解析，缺失表示端点未提供） */
type BackendRemoteModel = {
  modelId: string
  category: ModelCategory
  contextWindow?: number
  maxOutput?: number
  inputTypes?: ModelConfig["inputTypes"]
}

/** 拉取供应商的远端模型列表（Rust 侧 GET /models，按命名启发式推断类别，尽力解析能力字段） */
export async function fetchRemoteModels(provider: Provider): Promise<RemoteModel[]> {
  const models = await invoke<BackendRemoteModel[]>("provider_list_models", { provider })
  // 思考配置不再按模型 ID 自动预填：接入端点的参数口径由用户在模型弹窗中
  // 显式选择（设置 → 模型 → 编辑模型 → 思考配置），避免识别错误导致请求被拒。
  return models.map((model) => ({
    modelId: model.modelId,
    category: model.category,
    // 端点返回了输入模态就用它；否则按类别补默认，避免 VLM 被落成 ["text"]
    inputTypes:
      model.inputTypes && model.inputTypes.length > 0
        ? model.inputTypes
        : defaultInputTypes(model.category),
    ...(model.contextWindow && model.contextWindow > 0
      ? { contextWindow: model.contextWindow }
      : {}),
    ...(model.maxOutput && model.maxOutput > 0 ? { maxOutput: model.maxOutput } : {}),
  }))
}

/** 模型连通性测试（Rust 侧 GET /models 探活；返回结果而非抛错，UI 直接展示） */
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
    return await invoke<ConnectionTestResult>("provider_test_connection", {
      provider,
      model,
    })
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "连接失败，请稍后重试",
    }
  }
}
