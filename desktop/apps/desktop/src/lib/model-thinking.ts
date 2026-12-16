import type { ModelConfig } from "./types"

/**
 * 模型思考强度预设：按模型家族给出默认的推理等级与各档位的请求参数映射。
 * 参数口径以《大模型思考强度配置速查表》为准（2026-12-09 核对），
 * 覆盖 GLM / Qwen / DeepSeek / Kimi / MiniMax / 豆包 / 混元 / OpenAI / Claude / Gemini
 * 十个家族；模型弹窗中由用户在「思考配置」下拉里显式选择，选择后预填、可继续调整。
 *
 * 映射为 JSON 原文，支持 {{level}} 占位符（请求时替换为档位原文）；
 * 每个档位独立映射（reasoningLevelMappings 落库），因此可以表达「关闭思考」
 * 与「按档位调强」两类语义——GLM / Qwen / DeepSeek 等思考默认开启的模型，
 * 靠 disabled 档的显式映射才能真正关闭思考（仅「不注入」是关不掉的）。
 */

/** 「自动」档位哨兵：发送时按任务特征解析为模型实际档位（不落请求参数） */
export const THINKING_AUTO = "auto"

/** 单档位的请求参数映射（JSON 原文） */
export type ThinkingLevelSpec = {
  /** 档位标识（从低到高；作为 reasoningLevels 与档位映射的键） */
  value: string
  /** 该档位发请求时合并进请求体的 JSON（支持 {{level}} 占位符） */
  mapping: string
}

export type ThinkingPreset = {
  /** 家族标识 */
  family: string
  /** 家族展示名 */
  label: string
  /** 识别规则（对 modelId 做不区分大小写匹配） */
  match: RegExp
  /** 默认档位与映射（从低到高） */
  levels: ThinkingLevelSpec[]
  /** 识别说明（UI 中展示的口径备注） */
  note: string
}

/** 「无思考」语义档位判定（与 Rust reasoning::is_no_think_level 同口径） */
export function isNoThinkLevel(level?: string | null): boolean {
  if (!level) {
    return false
  }
  const trimmed = level.trim()
  return ["disabled", "off", "none", "nothink"].includes(trimmed.toLowerCase())
    || ["无思考", "关闭", "无"].includes(trimmed)
}

const JSON_INDENT = 2

/** 组装档位映射 JSON 原文（统一缩进，便于在 UI 中直接阅读编辑） */
function mappingJson(value: unknown): string {
  return JSON.stringify(value, null, JSON_INDENT)
}

/** GLM 强制思考旗舰（5.4 / 5.3）：仅档位调节，不能关闭 */
const glmForcedLevels: ThinkingLevelSpec[] = (
  ["low", "high", "max"] as const
).map((level) => ({
  value: level,
  mapping: mappingJson({ thinking: { type: "enabled" }, reasoning_effort: "{{level}}" }),
}))

/** GLM 5.2 及以下（动态思考可关闭）：disabled 关闭，其余档走 reasoning_effort */
const glmDynamicLevels: ThinkingLevelSpec[] = [
  { value: "disabled", mapping: mappingJson({ thinking: { type: "disabled" } }) },
  ...(["low", "medium", "high", "max"] as const).map((level) => ({
    value: level,
    mapping: mappingJson({ thinking: { type: "enabled" }, reasoning_effort: "{{level}}" }),
  })),
]

/** Qwen 混合思考（百炼 / 魔搭等云端）：enable_thinking 开关 */
const qwenCloudLevels: ThinkingLevelSpec[] = [
  { value: "disabled", mapping: mappingJson({ enable_thinking: false }) },
  { value: "enabled", mapping: mappingJson({ enable_thinking: true }) },
]

/** Qwen 本地推理栈（vLLM / SGLang / llama.cpp）：chat template kwargs 开关 */
const qwenLocalLevels: ThinkingLevelSpec[] = [
  { value: "disabled", mapping: mappingJson({ chat_template_kwargs: { enable_thinking: false } }) },
  { value: "enabled", mapping: mappingJson({ chat_template_kwargs: { enable_thinking: true } }) },
]

/** DeepSeek V4：thinking.type 开关 + reasoning_effort 档位（可关闭） */
const deepseekLevels: ThinkingLevelSpec[] = [
  { value: "disabled", mapping: mappingJson({ thinking: { type: "disabled" } }) },
  ...(["low", "medium", "high", "max"] as const).map((level) => ({
    value: level,
    mapping: mappingJson({ thinking: { type: "enabled" }, reasoning_effort: "{{level}}" }),
  })),
]

/** Kimi K3 / K3.1：强制思考，禁止传 thinking 字段，仅顶层 reasoning_effort */
const kimiForcedLevels: ThinkingLevelSpec[] = (
  ["low", "high", "max"] as const
).map((level) => ({
  value: level,
  mapping: mappingJson({ reasoning_effort: "{{level}}" }),
}))

/** Kimi K2.6：thinking.type 开关（含 keep 保留策略的空间） */
const kimiK2Levels: ThinkingLevelSpec[] = [
  { value: "disabled", mapping: mappingJson({ thinking: { type: "disabled" } }) },
  { value: "enabled", mapping: mappingJson({ thinking: { type: "enabled" } }) },
]

/** MiniMax 自适应思考：adaptive + reasoning_effort（不支持 none，disabled 返回 400） */
const minimaxForcedLevels: ThinkingLevelSpec[] = (
  ["low", "medium", "high", "xhigh", "max"] as const
).map((level) => ({
  value: level,
  mapping: mappingJson({ thinking: { type: "adaptive" }, reasoning_effort: "{{level}}" }),
}))

/** MiniMax M3：可关闭（disabled 跳过思考，M3 忽略 effort） */
const minimaxM3Levels: ThinkingLevelSpec[] = [
  { value: "disabled", mapping: mappingJson({ thinking: { type: "disabled" } }) },
  ...minimaxForcedLevels,
]

/** 豆包（火山方舟）：七档 none→max；minimal 映射为关闭思考 */
const doubaoEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const

const doubaoLevels: ThinkingLevelSpec[] = doubaoEfforts.map((level) => ({
  value: level,
  mapping:
    level === "none" || level === "minimal"
      ? mappingJson({ thinking: { type: "disabled" } })
      : mappingJson({ thinking: { type: "enabled" }, reasoning_effort: "{{level}}" }),
}))

/** 混元（TokenHub）：thinking + budget_tokens（enabled 未指定自动补 8192） */
const hunyuanLevels: ThinkingLevelSpec[] = [
  { value: "disabled", mapping: mappingJson({ thinking: { type: "disabled" } }) },
  ...(["low", "medium", "high"] as const).map((level) => ({
    value: level,
    mapping: mappingJson({
      thinking: { type: "enabled", budget_tokens: 8192 },
      reasoning_effort: "{{level}}",
    }),
  })),
]

/** OpenAI GPT：reasoning_effort 七档（部分型号不支持 none / minimal） */
const openaiLevels: ThinkingLevelSpec[] = doubaoEfforts.map((level) => ({
  value: level,
  mapping: mappingJson({ reasoning_effort: "{{level}}" }),
}))

/** Claude 4.7+（自适应思考）：adaptive + output_config.effort，低档可跳过思考 */
const claudeAdaptiveLevels: ThinkingLevelSpec[] = (
  ["low", "medium", "high", "xhigh", "max"] as const
).map((level) => ({
  value: level,
  mapping: mappingJson({ thinking: { type: "adaptive" }, output_config: { effort: "{{level}}" } }),
}))

/** Claude 4.6 及更早（手动扩展思考）：budget_tokens 预算，按档位给默认预算 */
const claudeManualBudgets = { low: 2048, medium: 4096, high: 8192, max: 16000 } as const

const claudeManualLevels: ThinkingLevelSpec[] = [
  { value: "disabled", mapping: "{}" },
  ...(Object.keys(claudeManualBudgets) as (keyof typeof claudeManualBudgets)[]).map((level) => ({
    value: level,
    mapping: mappingJson({ thinking: { type: "enabled", budget_tokens: claudeManualBudgets[level] } }),
  })),
]

/** Gemini 3+：thinkingLevel 档位（XHIGH 仅 Gemini 4 Neon / Hydrogen） */
const geminiLevelNames = ["minimal", "low", "medium", "high", "xhigh"] as const

const geminiLevels: ThinkingLevelSpec[] = geminiLevelNames.map((level) => ({
  value: level.toUpperCase(),
  mapping: mappingJson({
    generationConfig: { thinkingConfig: { thinkingLevel: level.toUpperCase(), includeThoughts: true } },
  }),
}))

/**
 * 家族预设清单：靠前的规则优先匹配（GLM / Kimi / MiniMax 的强制思考型号
 * 先于同家族的可关闭兜底规则）。
 *
 * 预设不再用于自动识别预填，而是作为模型弹窗中「思考配置」下拉的选项来源：
 * 由用户根据接入端点的参数口径显式选择（每个家族的 note 说明其适用场景）。
 */
export const THINKING_PRESETS: ThinkingPreset[] = [
  {
    family: "glm-forced",
    label: "智谱 GLM（5.4 / 5.3）",
    match: /glm[\w.-]*(5[._-]?[34])/i,
    levels: glmForcedLevels,
    note: "GLM-5.4 / 5.3 为强制思考，传 disabled 直接报错；仅支持档位调节（max 默认）。",
  },
  {
    family: "glm-dynamic",
    label: "智谱 GLM（5.2 及以下）",
    match: /glm/i,
    levels: glmDynamicLevels,
    note: "动态思考模型，可关闭；5.2 的 minimal / xhigh 等档位由端点映射为 low / max。",
  },
  {
    family: "qwen-cloud",
    label: "阿里 Qwen（百炼 / 魔搭）",
    match: /qwen/i,
    levels: qwenCloudLevels,
    note: "混合思考模型，新系列默认开启；OpenAI 兼容接口的非标参数经 extra_body 传入。",
  },
  {
    family: "deepseek",
    label: "DeepSeek V4",
    match: /deepseek/i,
    levels: deepseekLevels,
    note: "思考默认开启（effort 默认 high）；minimal→low、xhigh→high 自动映射；思考模式不支持 temperature。",
  },
  {
    family: "kimi-forced",
    label: "Kimi K3 / K3.1",
    match: /kimi[\w.-]*k3|k3[\w.-]*pro/i,
    levels: kimiForcedLevels,
    note: "强制思考且禁止传入 thinking 字段；默认 max，建议 max_tokens ≥ 16000。",
  },
  {
    family: "kimi-k2",
    label: "Kimi K2.6",
    match: /kimi/i,
    levels: kimiK2Levels,
    note: "K2.6 支持 thinking.type 开关与 keep 保留策略；K3 系列请使用强制思考预设。",
  },
  {
    family: "minimax-forced",
    label: "MiniMax M4 / M3.1-Flash",
    match: /minimax[\w.-]*(m4|m3[._-]1)/i,
    levels: minimaxForcedLevels,
    note: "强制思考，传 disabled 返回 400（错误码 2013）；默认 max，不支持 none。",
  },
  {
    family: "minimax-m3",
    label: "MiniMax M3",
    match: /minimax/i,
    levels: minimaxM3Levels,
    note: "M3 可关闭思考；M4 与 M3.1-Flash 强制思考，请使用对应预设。",
  },
  {
    family: "doubao",
    label: "字节豆包（火山方舟）",
    match: /doubao|seed[\w.-]*\d/i,
    levels: doubaoLevels,
    note: "七档 none→max 按模型映射；1.6 / 1.8 / 2.0 默认 medium，evolving 默认 high；minimal 视为关闭思考。",
  },
  {
    family: "hunyuan",
    label: "腾讯混元（TokenHub）",
    match: /hunyuan|^hy\d/i,
    levels: hunyuanLevels,
    note: "budget_tokens 未指定时自动补 8192（软上限）；档位有内部映射。",
  },
  {
    family: "openai",
    label: "OpenAI GPT",
    match: /gpt|^o[34]($|[-_])/i,
    levels: openaiLevels,
    note: "reasoning_effort 七档；GPT-6 Astra 不支持 none（400），GPT-6.1 Sol 不支持 none / minimal；多数型号默认 medium。",
  },
  {
    family: "claude-adaptive",
    label: "Anthropic Claude（4.7+ 自适应）",
    match: /claude[\w.-]*(opus[._-]?5|sonnet[._-]?5|haiku[._-]?5|fable|4[._-]7)/i,
    levels: claudeAdaptiveLevels,
    note: "4.7+ 禁止手动扩展思考（type: enabled 会 400），改为 adaptive + effort；低档可完全跳过思考。",
  },
  {
    family: "claude-manual",
    label: "Anthropic Claude（4.6 及更早）",
    match: /claude/i,
    levels: claudeManualLevels,
    note: "手动扩展思考：budget_tokens ≥ 1024 且必须小于 max_tokens；4.7+ 请改用自适应预设。",
  },
  {
    family: "gemini",
    label: "Google Gemini",
    match: /gemini/i,
    levels: geminiLevels,
    note: "Gemini 3+ 用 thinkingLevel 档位；XHIGH 仅 Gemini 4 Neon / Hydrogen 支持；2.5 及更早使用 thinkingBudget。",
  },
]

/** 判断端点是否为本地 / 内网部署（本地推理栈的思考开关走 chat template kwargs） */
export function isLocalEndpoint(baseUrl?: string): boolean {
  if (!baseUrl) {
    return false
  }
  try {
    const host = new URL(baseUrl).hostname
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.endsWith(".local")
    )
  } catch {
    return false
  }
}

/** 按模型 ID（与可选的端点地址）识别家族预设；未识别返回 null */
export function resolveThinkingPreset(modelId: string, baseUrl?: string): ThinkingPreset | null {
  const preset = THINKING_PRESETS.find((item) => item.match.test(modelId))
  // 本地部署的 Qwen 走 chat template kwargs（vLLM / SGLang / llama.cpp 通用）
  if (preset?.family === "qwen-cloud" && isLocalEndpoint(baseUrl)) {
    return { ...preset, family: "qwen-local", label: "Qwen（本地推理栈）", levels: qwenLocalLevels, note: "本地推理栈（vLLM / SGLang / llama.cpp）通过 chat_template_kwargs 控制思考开关。" }
  }
  return preset ?? null
}

/** 预设推导出的模型思考配置（供模型弹窗选择模板时填充） */
export type ThinkingPresetConfig = Pick<
  ModelConfig,
  "reasoningLevels" | "reasoningMapping" | "reasoningLevelMappings" | "thinkingTemplate"
>

/** 按 family id 取家族预设；未找到返回 null */
export function thinkingPresetById(family: string): ThinkingPreset | null {
  return THINKING_PRESETS.find((preset) => preset.family === family) ?? null
}

/**
 * 将预设转换为模型配置片段；未识别家族时返回 null（不覆盖现有配置）。
 * 每档独立映射写入 reasoningLevelMappings（档位 → JSON 原文）——disabled 档的
 * 显式关断字段由此保留（GLM / Qwen / DeepSeek 等思考默认开启的模型靠它关掉思考）；
 * reasoningMapping 保留最高档映射作为单一模板回退（后端 mappings 缺档时的兜底口径）。
 */
export function applyThinkingPreset(modelId: string, baseUrl?: string): ThinkingPresetConfig | null {
  const preset = resolveThinkingPreset(modelId, baseUrl)
  if (!preset) {
    return null
  }
  const levels = preset.levels.map((level) => level.value)
  const mappings: Record<string, string> = {}
  for (const level of preset.levels) {
    mappings[level.value] = level.mapping
  }
  const mapping = preset.levels[preset.levels.length - 1]?.mapping ?? ""
  return {
    reasoningLevels: levels,
    reasoningLevelMappings: mappings,
    reasoningMapping: mapping || undefined,
    thinkingTemplate: preset.family,
  }
}

/* ============ 自动思考强度 ============ */

/** 任务复杂度特征（自动选档的启发式因子） */
export type AutoThinkingContext = {
  /** 本轮用户输入 */
  message: string
  /** 是否计划模式（产出方案需要更深的推理） */
  planMode?: boolean
  /** 是否挂载了知识库 / 文件 / 技能等上下文引用 */
  hasContextRefs?: boolean
}

/**
 * 自动思考强度解析：「auto」档在发送前按任务特征映射为模型实际档位。
 * 启发式（与 Rust planner 的场景推导互不依赖）：
 * - 计划模式 / 长输入 / 多上下文引用 / 任务动词 → 高复杂度 → 取最高档；
 * - 短问答（疑问词开头、无任务动词）→ 低复杂度 → 取最低档；
 * - 其余取中档。
 * 最低档为「关闭思考」语义时自动档上移一档：auto 不等于关思考（用户选自动
 * 仍期待有思考参与；真想关思考请显式选关闭档）。
 * 返回实际档位原文（reasoningLevels 之一）；模型无档位时返回空串。
 */
export function resolveAutoThinking(
  levels: string[] | undefined,
  context: AutoThinkingContext
): string {
  if (!levels || levels.length === 0) {
    return ""
  }
  const message = context.message.trim()
  const chars = [...message].length
  const taskVerb =
    /写|建|改|修|重构|分析|整理|总结|报告|方案|规划|调研|检索|对比|翻译|生成|实现|开发|处理|拆分|核对|排查/.test(
      message
    )
  const questionOnly =
    chars <= 40 &&
    /^(什么|为什么|怎么|如何|哪|是否|可不可以|explain|what|why|how)/i.test(message)
  const longOrComplex =
    context.planMode || context.hasContextRefs || chars > 200 || (taskVerb && chars > 60)
  const pick = (index: number) => levels[Math.min(Math.max(index, 0), levels.length - 1)]
  let index: number
  if (longOrComplex) {
    index = levels.length - 1 // 高档
  } else if (questionOnly && !taskVerb) {
    index = 0 // 低档
  } else {
    index = Math.floor((levels.length - 1) / 2) // 中档
  }
  if (index === 0 && isNoThinkLevel(levels[0]) && levels.length > 1) {
    index = 1
  }
  return pick(index)
}
