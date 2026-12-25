/**
 * 模型思考强度预设：按模型家族给出默认的推理等级与「统一推理参数映射」。
 * 参数口径以《大模型思考强度配置速查表》/《推理强度.md》为准（2026-12 核对），
 * 覆盖 GLM / Qwen / DeepSeek / Kimi / MiniMax / 豆包 / 混元 / OpenAI / Claude / Gemini
 * 十个家族；模型弹窗中由用户在「思考配置」下拉里显式选择，选择后预填、可继续调整。
 *
 * 映射只有一份请求体模板（reasoningMapping），所有档位共用，支持 {{level}} 占位符
 * （请求时替换为档位原文）——档位名就是参数值，因此不再为每个档位单独落一份映射。
 * 「无思考」语义档位不注入任何参数（走端点默认行为）；需要显式关断的端点请在
 * 端点侧关闭思考，或使用「不配置」让模型保持默认。
 *
 * 预设按映射模板的字段形态自动分组（见 summarizeReasoningMapping）：分组名是
 * JSON 顶层叶子路径的摘要（如 thinking.type + reasoning_effort），下拉里据此归类。
 */

/** 「自动」档位哨兵：发送时按任务特征解析为模型实际档位（不落请求参数） */
export const THINKING_AUTO = "auto"

/** 家族预设：档位表（从低到高）+ 一份统一映射模板 */
export type ThinkingPreset = {
  /** 家族标识 */
  family: string
  /** 家族展示名 */
  label: string
  /** 默认档位（从低到高；档位名即 {{level}} 的取值） */
  levels: string[]
  /** 该家族的统一推理参数映射（请求体 JSON 模板，支持 {{level}}） */
  mapping: string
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

/** 多档 effort 家族共用的模板：开启思考 + 顶层 reasoning_effort 取档位原文 */
const gateEnabledEffort = mappingJson({
  thinking: { type: "enabled" },
  reasoning_effort: "{{level}}",
})

/** Qwen 云端（百炼 / 魔搭）：enable_thinking 布尔开关；档位名即 true / false */
const qwenCloudMapping = '{\n  "enable_thinking": {{level}}\n}'

/** Qwen 本地推理栈（vLLM / SGLang / llama.cpp）：chat template kwargs 开关 */
const qwenLocalMapping =
  '{\n  "chat_template_kwargs": {\n    "enable_thinking": {{level}}\n  }\n}'

/**
 * 家族预设清单。思考默认开启的模型（GLM / DeepSeek / Kimi K3 等）统一映射会
 * 注入开启字段 + 档位；统一映射无法按档改字段，因此「关闭思考」不再作为档位提供。
 */
export const THINKING_PRESETS: ThinkingPreset[] = [
  {
    family: "glm-forced",
    label: "智谱 GLM（5.4 / 5.3）",
    levels: ["low", "high", "max"],
    mapping: gateEnabledEffort,
    note: "GLM-5.4 / 5.3 为强制思考，传 disabled 直接报错；仅支持档位调节（max 默认）。",
  },
  {
    family: "glm-dynamic",
    label: "智谱 GLM（5.2 及以下）",
    levels: ["low", "medium", "high", "max"],
    mapping: gateEnabledEffort,
    note: "动态思考模型；5.2 的 minimal / xhigh 等档位由端点映射为 low / max。统一映射不为无思考档注入参数，关闭思考请在端点侧设置。",
  },
  {
    family: "qwen-cloud",
    label: "阿里 Qwen（百炼 / 魔搭）",
    levels: ["false", "true"],
    mapping: qwenCloudMapping,
    note: "混合思考模型：档位名即布尔参数值（false = 关闭 / true = 开启），OpenAI 兼容接口的非标参数经顶层合并传入。",
  },
  {
    family: "qwen-local",
    label: "阿里 Qwen（本地推理栈）",
    levels: ["false", "true"],
    mapping: qwenLocalMapping,
    note: "vLLM / SGLang / llama.cpp 通过 chat_template_kwargs 控制思考开关；档位名即布尔参数值。",
  },
  {
    family: "deepseek",
    label: "DeepSeek V4",
    levels: ["low", "medium", "high", "max"],
    mapping: gateEnabledEffort,
    note: "思考默认开启（effort 默认 high）；思考模式不支持 temperature。关闭思考请在端点侧设置。",
  },
  {
    family: "kimi-forced",
    label: "Kimi K3 / K3.1",
    levels: ["low", "high", "max"],
    mapping: mappingJson({ reasoning_effort: "{{level}}" }),
    note: "强制思考且禁止传入 thinking 字段；默认 max，建议 max_tokens ≥ 16000。",
  },
  {
    family: "kimi-k2",
    label: "Kimi K2.6",
    levels: ["enabled"],
    mapping: mappingJson({ thinking: { type: "enabled" } }),
    note: "K2.6 支持 thinking.type 开关；统一映射只保留开启档，关闭思考请选「不配置」或在端点侧设置。",
  },
  {
    family: "minimax-forced",
    label: "MiniMax M4 / M3.1-Flash",
    levels: ["low", "medium", "high", "xhigh", "max"],
    mapping: mappingJson({
      thinking: { type: "adaptive" },
      reasoning_effort: "{{level}}",
    }),
    note: "强制思考，传 disabled 返回 400（错误码 2013）；默认 max，不支持 none。",
  },
  {
    family: "minimax-m3",
    label: "MiniMax M3",
    levels: ["low", "medium", "high", "xhigh", "max"],
    mapping: mappingJson({
      thinking: { type: "adaptive" },
      reasoning_effort: "{{level}}",
    }),
    note: "M3 可关闭思考，但统一映射无法按档关断；需要关闭时请选「不配置」或在端点侧设置。",
  },
  {
    family: "doubao",
    label: "字节豆包（火山方舟）",
    levels: ["low", "medium", "high", "xhigh", "max"],
    mapping: gateEnabledEffort,
    note: "effort 档位按模型映射；1.6 / 1.8 / 2.0 默认 medium，evolving 默认 high。统一映射不再把 none / minimal 映射为关闭。",
  },
  {
    family: "hunyuan",
    label: "腾讯混元（TokenHub）",
    levels: ["low", "medium", "high"],
    mapping: mappingJson({
      thinking: { type: "enabled", budget_tokens: 8192 },
      reasoning_effort: "{{level}}",
    }),
    note: "budget_tokens 未指定时自动补 8192（软上限）；统一映射使用固定预算 8192。",
  },
  {
    family: "openai",
    label: "OpenAI GPT",
    levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
    mapping: mappingJson({ reasoning_effort: "{{level}}" }),
    note: "reasoning_effort 档位；GPT-6 Astra 不支持 none（400），GPT-6.1 Sol 不支持 none / minimal；多数型号默认 medium。",
  },
  {
    family: "claude-adaptive",
    label: "Anthropic Claude（4.7+ 自适应）",
    levels: ["low", "medium", "high", "xhigh", "max"],
    mapping: mappingJson({
      thinking: { type: "adaptive" },
      output_config: { effort: "{{level}}" },
    }),
    note: "4.7+ 禁止手动扩展思考（type: enabled 会 400），改为 adaptive + effort。",
  },
  {
    family: "claude-manual",
    label: "Anthropic Claude（4.6 及更早）",
    levels: ["low", "medium", "high", "max"],
    mapping: mappingJson({
      thinking: { type: "enabled", budget_tokens: 8192 },
    }),
    note: "手动扩展思考：budget_tokens 必须小于 max_tokens；统一映射使用固定预算 8192，4.7+ 请改用自适应预设。",
  },
  {
    family: "gemini",
    label: "Google Gemini",
    levels: ["MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH"],
    mapping: mappingJson({
      generationConfig: {
        thinkingConfig: { thinkingLevel: "{{level}}", includeThoughts: true },
      },
    }),
    note: "Gemini 3+ 用 thinkingLevel 档位；XHIGH 仅 Gemini 4 Neon / Hydrogen 支持；2.5 及更早使用 thinkingBudget。",
  },
]

/** 按 family id 取家族预设；未找到返回 null */
export function thinkingPresetById(family: string): ThinkingPreset | null {
  return THINKING_PRESETS.find((preset) => preset.family === family) ?? null
}

/* ============ 映射摘要与分组 ============ */

/** 摘要最多展开的层级与叶子数量（避免把整份 JSON 塞进下拉分组标题） */
const MAX_SUMMARY_DEPTH = 3
const MAX_SUMMARY_LEAVES = 4

function collectMappingLeaves(
  value: unknown,
  prefix: string,
  depth: number,
  out: string[]
): void {
  if (value && typeof value === "object" && !Array.isArray(value) && depth < MAX_SUMMARY_DEPTH) {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      collectMappingLeaves(child, prefix ? `${prefix}.${key}` : key, depth + 1, out)
    }
    return
  }
  if (prefix) {
    out.push(prefix)
  }
}

/**
 * 按推理参数映射 JSON 的字段形态生成分组摘要：
 * 展开顶层叶子路径（最多 3 层 / 4 个），如 `thinking.type + reasoning_effort`；
 * 非法 JSON / 非对象 / 空映射返回 `自定义`。
 */
export function summarizeReasoningMapping(mapping: string): string {
  const text = mapping.trim()
  if (!text) {
    return "自定义"
  }
  // 模板里的 {{level}} 可能出现在引号内（"{{level}}"）或裸值位置（{{level}}）：
  // 摘要只关心字段形态，统一替换为数字 0 后解析，两种位置都仍是合法 JSON。
  const normalized = text.replaceAll("{{level}}", "0")
  let parsed: unknown
  try {
    parsed = JSON.parse(normalized)
  } catch {
    return "自定义"
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "自定义"
  }
  const leaves: string[] = []
  collectMappingLeaves(parsed, "", 0, leaves)
  if (leaves.length === 0) {
    return "无参数"
  }
  const shown = leaves.slice(0, MAX_SUMMARY_LEAVES)
  const more = leaves.length > shown.length ? ` +${leaves.length - shown.length}` : ""
  return `${shown.join(" + ")}${more}`
}

export type ThinkingPresetGroup = {
  /** 分组名（映射 JSON 摘要） */
  group: string
  presets: ThinkingPreset[]
}

/** 预设按映射摘要分组（保持预设清单中的首次出现顺序） */
export function thinkingPresetGroups(): ThinkingPresetGroup[] {
  const groups = new Map<string, ThinkingPreset[]>()
  for (const preset of THINKING_PRESETS) {
    const key = summarizeReasoningMapping(preset.mapping)
    const current = groups.get(key)
    if (current) {
      current.push(preset)
    } else {
      groups.set(key, [preset])
    }
  }
  return [...groups.entries()].map(([group, presets]) => ({ group, presets }))
}

/** 渲染统一映射：替换 {{level}} 占位符（请求侧与 UI 预览同口径） */
export function renderReasoningMapping(mapping: string, level: string): string {
  return mapping.includes("{{level}}") ? mapping.replaceAll("{{level}}", level) : mapping
}

/**
 * 校验统一映射：对每个档位渲染后必须是 JSON 对象（档位名可能渲染出非法 JSON）。
 * 返回首个失败的档位；`null` = 通过（空映射视为不注入，直接通过）。
 */
export function validateReasoningMapping(
  mapping: string,
  levels: string[]
): { level: string; error: string } | null {
  const text = mapping.trim()
  if (!text) {
    return null
  }
  const candidates = levels.length > 0 ? levels : [""]
  for (const level of candidates) {
    const rendered = renderReasoningMapping(text, level)
    try {
      const parsed = JSON.parse(rendered) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { level, error: "渲染结果不是 JSON 对象" }
      }
    } catch {
      return { level, error: "渲染结果不是合法 JSON" }
    }
  }
  return null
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
