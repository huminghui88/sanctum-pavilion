/**
 * 子代理设置派生（B-07 扩展：自定义子智能体）。
 *
 * 数据源：kv `fangcun-subagents` v3（SQLite kv 表；Rust `SubagentConfig` 镜像）。
 * 这里集中放纯函数，供设置页 / 聊天摘要共用，并用单测守住：
 * - v1 / v2 → v3 装载（自定义定义补空数组，models 原样保留）；
 * - 自定义定义归一（名称 / 描述 / 提示词 / 工具 / 颜色）；
 * - 表单校验（名称规则、保留名、重名、工具空选、失效模型）；
 * - 身份色解析（内置固定色，其余按名称 hash 兜底，和 ZCode 同口径）。
 */
import type {
  Provider,
  SubagentAgent,
  SubagentColor,
  SubagentModelRule,
  SubagentSettings,
} from "@/lib/types"

/** kv 键（与 Rust `subagent::CONFIG_KEY` 一致）：后端每次启动子代理时现读 */
export const SUBAGENTS_SETTINGS_KEY = "fangcun-subagents"

/** 内置类型名（大小写不敏感保留，不能被自定义定义占用） */
export const BUILTIN_AGENT_NAMES = ["general-purpose", "explore"] as const

/** 名称同时是模型可见的 subagent_type：只允许 ASCII 字母 / 数字 / 连字符 */
export const SUBAGENT_NAME_PATTERN = /^[a-zA-Z0-9-]+$/
export const SUBAGENT_NAME_MIN = 3
export const SUBAGENT_NAME_MAX = 50
export const SUBAGENT_DESCRIPTION_MAX = 200
export const SUBAGENT_PROMPT_MAX = 20_000
/** 自定义子代理上限（与 Rust `MAX_CUSTOM_AGENTS` 一致） */
export const MAX_CUSTOM_AGENTS = 50

export type SubagentColorMeta = {
  id: SubagentColor
  /** 中文色名（设置页 aria-label / 提示） */
  label: string
  /** 身份色 CSS 变量名（对应 globals.css 的 --subagent-*，明暗主题通用） */
  varName: string
}

/** 8 个身份色（顺序即设置页色板顺序；对标 ZCode SUBAGENT_COLORS） */
export const SUBAGENT_COLORS: readonly SubagentColorMeta[] = [
  { id: "yellow", label: "琥珀", varName: "--subagent-yellow" },
  { id: "red", label: "朱红", varName: "--subagent-red" },
  { id: "orange", label: "橘", varName: "--subagent-orange" },
  { id: "green", label: "翠绿", varName: "--subagent-green" },
  { id: "cyan", label: "青", varName: "--subagent-cyan" },
  { id: "blue", label: "靛蓝", varName: "--subagent-blue" },
  { id: "purple", label: "紫", varName: "--subagent-purple" },
  { id: "pink", label: "品红", varName: "--subagent-pink" },
]

const COLOR_IDS = new Set<string>(SUBAGENT_COLORS.map((color) => color.id))

export function isSubagentColor(value: unknown): value is SubagentColor {
  return typeof value === "string" && COLOR_IDS.has(value)
}

/** 新子代理默认色（ZCode 同口径：yellow） */
export const DEFAULT_SUBAGENT_COLOR: SubagentColor = "yellow"

export function isBuiltinAgentName(name: string): boolean {
  const lower = name.trim().toLowerCase()
  return BUILTIN_AGENT_NAMES.some((builtin) => builtin === lower)
}

/** 内置类型固定身份色（避免按名称 hash 把 general-purpose 显示成红色） */
export function builtinAgentColor(name: string): SubagentColor | null {
  const lower = name.trim().toLowerCase()
  if (lower === "general-purpose") {
    return "blue"
  }
  if (lower === "explore") {
    return "cyan"
  }
  return null
}

/**
 * 身份色解析：合法配置优先 → 内置固定色 → 名称 31 进制 hash 兜底。
 * 老消息没有 color 字段时也不会让同一子代理在不同轮次换色。
 */
export function resolveSubagentColor(
  color: string | undefined | null,
  name: string
): SubagentColorMeta {
  if (isSubagentColor(color)) {
    return SUBAGENT_COLORS.find((item) => item.id === color) ?? SUBAGENT_COLORS[5]
  }
  const builtin = builtinAgentColor(name)
  if (builtin) {
    return SUBAGENT_COLORS.find((item) => item.id === builtin) ?? SUBAGENT_COLORS[5]
  }
  let hash = 0
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 31 + name.charCodeAt(index)) >>> 0
  }
  return SUBAGENT_COLORS[hash % SUBAGENT_COLORS.length] ?? SUBAGENT_COLORS[5]
}

/** 工具口径文案（列表 badge / 父提示词同口径） */
export function subagentToolsLabel(tools: readonly string[] | null | undefined): string {
  if (!tools || tools.length === 0) {
    return "全部工具"
  }
  return `${tools.length} 个工具`
}

function singleLine(text: string): string {
  return text.split(/\s+/u).filter(Boolean).join(" ")
}

function normalizeTools(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null
  }
  const seen = new Set<string>()
  const tools: string[] = []
  for (const item of value) {
    if (typeof item !== "string") {
      continue
    }
    const name = item.trim()
    if (!name || seen.has(name)) {
      continue
    }
    seen.add(name)
    tools.push(name)
  }
  return tools.length > 0 ? tools : null
}

/** 单条自定义定义归一（后端 `normalize_agents` 的前端镜像；坏条目返回 null 丢弃） */
export function normalizeSubagentAgent(value: unknown): SubagentAgent | null {
  if (!value || typeof value !== "object") {
    return null
  }
  const obj = value as Record<string, unknown>
  const name = typeof obj.name === "string" ? obj.name.trim() : ""
  const description = typeof obj.description === "string" ? obj.description.trim() : ""
  const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : ""
  if (!name || !description || !prompt) {
    return null
  }
  if (
    name.length < SUBAGENT_NAME_MIN ||
    name.length > SUBAGENT_NAME_MAX ||
    !SUBAGENT_NAME_PATTERN.test(name) ||
    isBuiltinAgentName(name)
  ) {
    return null
  }
  const id =
    typeof obj.id === "string" && obj.id.trim()
      ? obj.id.trim()
      : `custom-${name.toLowerCase()}`
  return {
    id,
    name,
    description: singleLine(description),
    color: isSubagentColor(obj.color) ? obj.color : "blue",
    tools: normalizeTools(obj.tools),
    prompt: prompt.slice(0, SUBAGENT_PROMPT_MAX),
  }
}

/**
 * 读子代理设置：无数据 = 默认开启；v1 / v2（无 agents）补空数组；
 * models 按现有形状兼容；自定义定义逐条归一、按名称 / id 去重并限量。
 */
export function loadSubagentSettings(stored: unknown): SubagentSettings {
  if (!stored || typeof stored !== "object") {
    return { version: 3, enabled: true, models: {}, agents: [] }
  }
  const obj = stored as Record<string, unknown>
  const rawModels = obj.models
  const models: Record<string, SubagentModelRule> = {}
  if (rawModels && typeof rawModels === "object") {
    for (const [key, value] of Object.entries(rawModels as Record<string, unknown>)) {
      if (!value || typeof value !== "object") {
        continue
      }
      const rule = value as Record<string, unknown>
      if (typeof rule.modelId === "string" && rule.modelId) {
        models[key] = {
          modelId: rule.modelId,
          thinking: typeof rule.thinking === "string" ? rule.thinking : "",
        }
      }
    }
  }
  const agents: SubagentAgent[] = []
  const names = new Set<string>()
  const ids = new Set<string>()
  if (Array.isArray(obj.agents)) {
    for (const raw of obj.agents) {
      const agent = normalizeSubagentAgent(raw)
      if (!agent) {
        continue
      }
      const lowerName = agent.name.toLowerCase()
      const lowerId = agent.id.toLowerCase()
      if (names.has(lowerName) || ids.has(lowerId)) {
        continue
      }
      names.add(lowerName)
      ids.add(lowerId)
      agents.push(agent)
      if (agents.length >= MAX_CUSTOM_AGENTS) {
        break
      }
    }
  }
  return { version: 3, enabled: obj.enabled !== false, models, agents }
}

export type SubagentDraftErrors = {
  name?: string
  description?: string
  prompt?: string
  tools?: string
  model?: string
}

/** 在 providers 里找启用供应商下的启用生成模型（与后端 is_generative_model 同口径） */
function findEnabledModel(
  providers: Provider[],
  modelId: string
): { modelId: string; category: string } | null {
  for (const provider of providers) {
    if (!provider.enabled) {
      continue
    }
    for (const model of provider.models) {
      if (model.id === modelId && model.enabled && (model.category === "llm" || model.category === "vlm")) {
        return model
      }
    }
  }
  return null
}

/**
 * 表单校验（提交时调用；返回空对象 = 可保存）。
 * 名称字符 / 重名实时提示，长度、描述、提示词、工具、模型错误在首次提交后展示。
 */
export function validateSubagentDraft(args: {
  agent: SubagentAgent
  /** 编辑器里的模型选择（null = 继承默认） */
  modelId: string | null
  /** 当前已安装的自定义子代理（编辑时包含自己，用 id 排除） */
  existing: readonly SubagentAgent[]
  providers: Provider[]
}): SubagentDraftErrors {
  const { agent, modelId, existing, providers } = args
  const errors: SubagentDraftErrors = {}
  const name = agent.name.trim()
  if (!name) {
    errors.name = "请填写名称"
  } else if (name.length < SUBAGENT_NAME_MIN || name.length > SUBAGENT_NAME_MAX) {
    errors.name = `名称长度需在 ${SUBAGENT_NAME_MIN}–${SUBAGENT_NAME_MAX} 个字符之间`
  } else if (!SUBAGENT_NAME_PATTERN.test(name)) {
    errors.name = "名称只能包含字母、数字和连字符"
  } else if (isBuiltinAgentName(name)) {
    errors.name = "该名称是内置子代理的保留名"
  } else if (
    existing.some(
      (item) => item.id !== agent.id && item.name.toLowerCase() === name.toLowerCase()
    )
  ) {
    errors.name = "已有同名子代理"
  }
  if (!agent.description.trim()) {
    errors.description = "请填写描述"
  } else if (agent.description.length > SUBAGENT_DESCRIPTION_MAX) {
    errors.description = `描述不能超过 ${SUBAGENT_DESCRIPTION_MAX} 字`
  }
  if (!agent.prompt.trim()) {
    errors.prompt = "请填写系统提示词"
  } else if (agent.prompt.length > SUBAGENT_PROMPT_MAX) {
    errors.prompt = `系统提示词不能超过 ${SUBAGENT_PROMPT_MAX} 字`
  }
  if (agent.tools && agent.tools.length === 0) {
    errors.tools = "自定义工具至少选择 1 个"
  }
  if (modelId && !findEnabledModel(providers, modelId)) {
    errors.model = "该模型已停用或删除，请重新选择，或改为「继承默认」"
  }
  return errors
}
