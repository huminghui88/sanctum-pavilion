import type { Mode, Provider } from "./types"
import { applyThinkingPreset } from "./model-thinking"

export const permissionModes: Mode[] = [
  { id: "confirm", name: "变更前确认", desc: "改文件前先问我" },
  { id: "auto", name: "自主模式", desc: "有风险时才询问" },
  { id: "full", name: "完全访问", desc: "减少确认次数" },
]

/**
 * 为模型配置附加按家族识别的默认思考强度配置与映射（识别不到时原样返回）。
 * 泛型保留调用处的完整模型字段（含 id）。
 */
function withThinkingPreset<M extends { modelId: string }>(model: M, baseUrl?: string): M {
  return { ...model, ...applyThinkingPreset(model.modelId, baseUrl) }
}

/** 初始供应商（内置种子配置，接入配置按需填写） */
export const initialProviders: Provider[] = [
  {
    id: "bigmodel",
    name: "BigModel",
    color: "#7c92ff",
    enabled: true,
    models: [
      withThinkingPreset(
        {
          id: "glm-5.4",
          modelId: "GLM-5.4",
          category: "vlm" as const,
          tag: "旗舰" as const,
          contextWindow: 128_000,
          maxOutput: 32_000,
          enabled: true,
          inputTypes: ["text", "image"],
          capabilities: ["structured-output", "system-message"],
        },
        "https://open.bigmodel.cn/api/paas/v4"
      ),
      withThinkingPreset(
        {
          id: "glm-5-turbo",
          modelId: "GLM-5-Turbo",
          category: "llm" as const,
          contextWindow: 128_000,
          enabled: true,
          inputTypes: ["text"],
          capabilities: ["system-message"],
        },
        "https://open.bigmodel.cn/api/paas/v4"
      ),
      withThinkingPreset(
        {
          id: "glm-4.6",
          modelId: "GLM-4.6",
          category: "llm" as const,
          contextWindow: 128_000,
          enabled: false,
          inputTypes: ["text"],
          capabilities: [],
        },
        "https://open.bigmodel.cn/api/paas/v4"
      ),
      {
        id: "embedding-4",
        modelId: "Embedding-4",
        category: "embedding" as const,
        enabled: false,
        embeddingModality: "text" as const,
        dimensions: 2048,
        maxInput: 8192,
        maxBatch: 64,
      },
      {
        id: "rerank-2",
        modelId: "Rerank-2.0",
        category: "reranker" as const,
        enabled: false,
        maxInput: 8192,
        maxBatch: 32,
      },
    ],
  },
  {
    id: "aliyun",
    name: "阿里云百炼",
    color: "#ff7845",
    enabled: true,
    models: [
      withThinkingPreset(
        {
          id: "qwen3.8-flash-next",
          modelId: "Qwen/Qwen3.8-Flash-Next",
          category: "vlm" as const,
          tag: "最新" as const,
          contextWindow: 1_000_000,
          enabled: true,
          inputTypes: ["text", "image", "video"],
          capabilities: ["structured-output", "system-message"],
        },
        "https://dashscope.aliyuncs.com/compatible-mode/v1"
      ),
      withThinkingPreset(
        {
          id: "qwen3.5-72b",
          modelId: "Qwen/Qwen3.5-72B",
          category: "llm" as const,
          contextWindow: 128_000,
          enabled: true,
          inputTypes: ["text"],
          capabilities: ["system-message"],
        },
        "https://dashscope.aliyuncs.com/compatible-mode/v1"
      ),
      {
        id: "gte-rerank-v2",
        modelId: "GTE-Rerank-V2",
        category: "reranker" as const,
        enabled: false,
        maxInput: 8192,
        maxBatch: 16,
      },
    ],
  },
  {
    id: "modelscope",
    name: "魔塔部署",
    color: "#8f6bff",
    enabled: true,
    models: [
      withThinkingPreset({
        id: "qwen3.5-4b-kimi",
        modelId: "hyb0429/Qwen3.5-4B-KIMI-Deep",
        category: "llm" as const,
        contextWindow: 64_000,
        enabled: true,
        inputTypes: ["text"],
        capabilities: [],
      }),
    ],
  },
  {
    id: "local",
    name: "本地模型",
    color: "#3ddc97",
    enabled: true,
    models: [
      withThinkingPreset({
        id: "ollama-llama4",
        modelId: "ollama/llama4-8b",
        category: "llm" as const,
        contextWindow: 32_000,
        enabled: true,
        inputTypes: ["text"],
        capabilities: [],
      }),
    ],
  },
  {
    id: "ai-server",
    name: "AI 生产服务器",
    color: "#54c1ff",
    enabled: true,
    // 演示地址用 RFC5737 保留网段（192.0.2.0/24），避免 mock 带真实内网地址
    baseUrl: "http://192.0.2.10:11020/v1",
    apiFormat: "chat-completions" as const,
    apiKey: "",
    models: [
      withThinkingPreset(
        {
          id: "qwen3.5",
          modelId: "Qwen3.5",
          category: "vlm" as const,
          contextWindow: 32_768,
          maxOutput: 16_000,
          enabled: true,
          inputTypes: ["text", "image", "video"],
          capabilities: ["structured-output"],
        },
        "http://192.0.2.10:11020/v1"
      ),
    ],
  },
]

export const defaultComposer = {
  projectId: null,
  // 出厂默认「手动确认」：完全访问涉及文件 / 命令 / 网络风险，应由用户显式开启
  mode: "confirm" as const,
  plan: false,
  providerId: "bigmodel",
  modelId: "glm-5.4",
  thinking: "",
  expertId: null,
}
