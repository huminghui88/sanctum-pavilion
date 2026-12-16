import type {
  ChunkPolicy,
  DocChunk,
  DocNode,
  KnowledgeBase,
  MessageContextRef,
  ModeId,
  RecallPolicy,
  RetrievalPlan,
  RetrievalRecord,
} from "../types"
import { docsInBase } from "../doc-tree"
import { formatTokensCompact } from "../format"
import { computeRecallBudget, recallFromBases, sharesTextFragment } from "../retrieval"
import type {
  PlanTodo,
  ProcessEventType,
  RiskLevel,
  StepKind,
  StepPayload,
} from "./types"

/**
 * 智能体工作流模拟器（原型）：对标 ZCode 的智能体工作循环，把一次
 * 「发送 → 回复」拆解为可视的工作过程 ——
 *
 *   思考分析 → 制定任务清单（TodoWrite）→ 并行工具调用（搜索 / 浏览结构）
 *   → 文件读取与知识库检索 → 技能装载 → 文件修改（按权限模式审批）
 *   → 指令执行（终端命令）→ 检查验证 → 总结
 *
 * - 全部步骤都以过程流协议推送真实事件帧，UI 不感知数据来自模拟还是真实链路；
 * - HITL 决策矩阵：执行类步骤按「操作风险 × 权限模式」走审批通道 —— confirm 逐次询问，
 *   auto 对低 / 中风险放行、高风险（删除 / 安装 / 网络 / 提权）询问，full 直接执行；
 * - 计划模式：只读探索 + 方案设计，产出计划后必须交人批准（不受权限模式影响），
 *   批准后才进入执行阶段，拒绝则本轮结束；
 * - 中断（AbortSignal）随时生效：未闭合的步骤立即收敛，已产生的结论保留。
 *
 * 场景与文案由用户输入派生（关键词 / 指令引用），原型阶段不接入真实工具执行；
 * 步骤内容均标注「原型模拟」，正式版由真实智能体循环产生同样的事件序列。
 */

export type ScenarioId =
  "build" | "fix" | "refactor" | "research" | "docs" | "ops" | "chat"

/** 审批请求类型：change = 变更前确认（写文件 / 命令），plan = 计划模式产出计划后的批准 */
export type ConfirmKind = "change" | "plan"

/** 审批通道的一条请求（confirm / auto 的高风险操作；计划审批不受权限模式影响） */
export type ConfirmRequest = {
  stepId: string
  kind: ConfirmKind
  title: string
  detail: string
  /** 操作风险分级（change 类请求携带；计划审批固定为 high 语义，由卡片文案体现） */
  risk?: RiskLevel
}

/** 知识库检索工具（kb_list / kb_docs / kb_search）的数据源 */
export type KnowledgeSource = {
  /** 全部可用知识库（含关联文档；kb_list / kb_docs 取材） */
  bases: KnowledgeBase[]
  /** 项目绑定的知识库 id（auto 模式的可检索范围） */
  projectBaseIds: string[]
  /** 召回策略（kb_search 执行检索用） */
  policies: RecallPolicy[]
  /** 文档树节点（kb_search 执行检索用） */
  nodes: DocNode[]
  /** 切片策略（kb_search 执行检索用） */
  chunkPolicies: ChunkPolicy[]
  /** 全部文档切片（含停用；kb_search 过滤候选用） */
  docChunks: DocChunk[]
  /** 上下文窗口（kb_search 计算召回预算用；未配置为 undefined） */
  contextWindow?: number
  /** 最大输出（kb_search 计算召回预算用） */
  maxOutput?: number
  /** 当前已用上下文 tokens（kb_search 计算召回预算用） */
  usedTokens: number
}

export type AgentFlowInput = {
  sessionId: string
  /** 本轮用户输入（原文，含内联上下文标记亦可） */
  message: string
  /** 随消息携带的上下文引用（文件 / 技能 / 指令） */
  refs: MessageContextRef[]
  /** 权限模式（决定审批行为） */
  mode: ModeId
  /** 计划模式：只读探索 + 方案设计 */
  planMode: boolean
  /** 本轮的知识库检索计划：由输入文本与项目绑定推导，模型按计划执行内置工具 */
  retrievalPlan: RetrievalPlan
  /** 知识库检索工具的数据源（未启用知识库时 bases 为空数组） */
  knowledge: KnowledgeSource
  /** 项目文件树（相对路径；读取 / 写入步骤从中取材） */
  projectFiles: string[]
  /** 过程流事件出口（seq 由调用方维护） */
  emit: (type: ProcessEventType, data: unknown) => void
  signal: AbortSignal
  /** 审批通道（confirm / auto 的风险操作；实现方负责「本轮不再询问」记忆） */
  requestConfirm: (req: ConfirmRequest) => Promise<"approved" | "skipped" | "rejected">
}

export type AgentFlowResult = {
  scenario: ScenarioId
  /** false = 问答型输入未触发工作流（直接进入模型回答） */
  ran: boolean
  todos: PlanTodo[]
  durationMs: number
  interrupted: boolean
  /** 计划模式：产出计划后被用户拒绝，本轮结束（不进入执行与模型回答） */
  planRejected?: boolean
  /** 本轮知识库检索记录（kb_search 工具执行生成；供消息持久化，UI 由过程步骤呈现） */
  retrieval?: RetrievalRecord | null
  /** 知识库阶段产出的摘要（可用知识库 / 文档清单 / 检索命中），供最终回答注入上下文 */
  kbContext?: string
}

/** 空结果：问答场景 / 异常兜底时使用 */
export function idleAgentResult(
  scenario: ScenarioId = "chat"
): AgentFlowResult {
  return {
    scenario,
    ran: false,
    todos: [],
    durationMs: 0,
    interrupted: false,
  }
}

/* ============ 场景推导 ============ */

/** 指令引用 → 场景（显式指令优先于文本启发式，对标 ZCode 的 slash command 语义） */
const COMMAND_SCENARIOS: Record<string, ScenarioId> = {
  "cmd-fix": "fix",
  "cmd-refactor": "refactor",
  "cmd-test": "build",
  "cmd-review": "research",
  "cmd-summary": "research",
  "cmd-goal": "research",
  "cmd-workflow": "build",
  "cmd-doc": "docs",
  "cmd-polish": "docs",
  "cmd-commit": "ops",
  "cmd-run": "ops",
}

/** 文本启发式规则（按顺序命中） */
const TEXT_RULES: [RegExp, ScenarioId][] = [
  [/(修复|报错|异常|崩溃|排查|定位问题|bug|fix)/i, "fix"],
  [/(重构|优化结构|整理代码|技术债)/, "refactor"],
  [
    /(实现|开发|新增|添加|写一个|做一个|接入|支持|搭建|创建|生成|配置|功能)/,
    "build",
  ],
  [/(文档|README|readme|说明|纪要|大纲|润色|文案|指南|教程)/, "docs"],
  [
    /(分析|调研|对比|评估|总结|梳理|方案|规划|计划|审查|评审|了解|介绍|是什么|怎么样)/,
    "research",
  ],
]

/** 从输入文本与引用推导任务场景与检索关键词 */
export function deriveScenario(
  message: string,
  refs: MessageContextRef[]
): { scenario: ScenarioId; keywords: string[] } {
  let scenario: ScenarioId | null = null
  for (const ref of refs) {
    if (ref.kind === "command" && ref.id && COMMAND_SCENARIOS[ref.id]) {
      scenario = COMMAND_SCENARIOS[ref.id]
      break
    }
  }
  const keywords = extractKeywords(message)
  // 输入带检索 / 列举知识库意图（「检索」「知识库」「查一下…文档」等）：
  // 检索本身是工作项，必须优先于「文档」等写作文案规则（否则「查一下我能使用的
  // 知识库和文档」会被误判为文档撰写任务并凭空写文件），统一走调研场景 ——
  // 由 phaseKnowledge 按检索计划执行内置工具，未绑定且未指定时给出
  // 「需要指定或绑定知识库」的提示（否则问答场景直接跳过，提示无处呈现）
  if (/(检索|查一下|查一查|查资料|知识库|资料库|白皮书|查文档|文档里)/.test(message)) {
    scenario = "research"
  } else if (!scenario) {
    for (const [pattern, id] of TEXT_RULES) {
      if (pattern.test(message)) {
        scenario = id
        break
      }
    }
  }
  // 显式引用了技能但消息没有任务动词：技能是「按既定流程产出」的工作，走调研场景
  // （只读探索 + 技能装载 + 梳理），不凭空写入文件
  if (!scenario && refs.some((ref) => ref.kind === "skill")) {
    scenario = "research"
  }
  return { scenario: scenario ?? "chat", keywords }
}

/** 停用词：代词 / 助词 / 口语泛词，不作为检索关键词 */
const STOPWORDS = new Set([
  "我们",
  "你们",
  "他们",
  "这个",
  "那个",
  "一个",
  "一下",
  "怎么",
  "怎样",
  "如何",
  "为什么",
  "可以",
  "需要",
  "想要",
  "帮忙",
  "帮我",
  "请帮",
  "谢谢",
  "现在",
  "应该",
  "或者",
  "并且",
  "但是",
  "然后",
  "还有",
  "就是",
  "看看",
  "试试",
  "查一下",
  "查一查",
  "查一",
  "我能",
  "我能使",
  "我能用",
  "目前",
  "关于",
  "问题",
  "东西",
  "事情",
  "时候",
  "地方",
  "内容",
  "相关",
  "进行",
  "使用",
  "通过",
  "如果",
  "因为",
  "所以",
  "而且",
  "比如",
  "示例",
  "例子",
  "所有",
  "这些",
  "那些",
  "哪些",
  "什么",
  "有没有",
  "是不是",
  "能不能",
  "行不行",
  "一下下",
  "这里",
  "那里",
  "给我",
  "一下",
  "刚刚",
  "刚才",
  "最好",
  "尽量",
  "可能",
  "大概",
  "考虑",
  "觉得",
])

/**
 * 关键词提取：剥离内联上下文标记与指令 token 后按非文字分段；
 * 无标点的长中文句再按虚词二次切分（「…在大数据量下的性能问题」→ 性能问题），
 * 取长度适中的段落作为检索词（原型口径：最长优先，最多 2 个）。
 */
export function extractKeywords(message: string): string[] {
  const cleaned = stripContextTokens(message)
  const segments = cleaned
    .split(/[^\p{L}\p{N}]+/u)
    .flatMap((segment) =>
      segment.split(
        /的|了|着|在|下|中|上|里|与|和|对|把|被|向|从|到|用|以|等|是|使用/
      )
    )
    .map((segment) => segment.trim())
    .filter((segment) => segment.length >= 2 && segment.length <= 16)
    .filter((segment) => !STOPWORDS.has(segment))
  const unique = [...new Set(segments)]
  unique.sort((a, b) => b.length - a.length)
  if (unique.length === 0) {
    // 长句且没有可切分的虚词：截取前 12 字作为检索词，避免空关键词回退
    const fallback = cleaned.replace(/\s+/g, "").slice(0, 12)
    return fallback ? [fallback] : []
  }
  return unique.slice(0, 2)
}

/** 剥离内联上下文 token（[name](href)）与指令 token（/token），得到干净的需求文本 */
export function stripContextTokens(message: string): string {
  return message
    .replace(/\[[^\]\n]*\]\([^)\n]*\)/g, " ")
    .replace(/(^|\s)\/[a-z][a-z0-9-]*(?=$|[\s])/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
}

/* ============ 场景文案与任务清单模板 ============ */

type ScenarioSpec = {
  /** 是否包含实施（写文件）与验证阶段 */
  execute: boolean
  thinking: (kw: string, planMode: boolean) => string
  /** 基础任务清单（buildTodos 会按输入特征追加条目） */
  todos: string[]
}

const SCENARIOS: Record<Exclude<ScenarioId, "chat">, ScenarioSpec> = {
  build: {
    execute: true,
    thinking: (kw) =>
      `需求清楚了：${kw}。动手前先看清现场——确认相关模块的现有结构与命名约定，避免新代码自成一派。\n\n推进思路：并行检索相关代码与文档 → 阅读核心文件确定改动方案 → 实现并接入主流程 → 运行检查验证无回归。`,
    todos: [
      "检索相关代码与文档，确认现有结构",
      "阅读核心文件，实现改动并接入主流程",
      "运行检查，验证无回归",
    ],
  },
  fix: {
    execute: true,
    thinking: (kw) =>
      `这是一个修复任务：${kw}。修复先定位根因再动手，直接补丁容易治标不治本。\n\n推进思路：检索问题相关的代码路径 → 阅读上下文确认根因 → 最小化修复 → 运行检查确认无回归。`,
    todos: [
      "定位问题相关的代码路径",
      "确认根因并完成最小化修复",
      "运行检查，确认修复无回归",
    ],
  },
  refactor: {
    execute: true,
    thinking: (kw) =>
      `重构任务：${kw}。重构的第一约束是行为不变——先摸清调用面，再动结构。\n\n推进思路：梳理现有结构与调用点 → 等价变换调整结构 → 运行检查确认行为一致。`,
    todos: [
      "梳理现有结构与全部调用点",
      "执行等价重构，保持行为不变",
      "运行检查，确认行为一致",
    ],
  },
  research: {
    execute: false,
    thinking: (kw, planMode) =>
      planMode
        ? `已开启计划模式：本轮只做只读探索与方案设计，不改文件、不执行命令。\n\n任务：${kw}。我先收集项目内的材料与相关代码，整理要点后产出一份可执行的实施计划，确认后再进入执行。`
        : `任务：${kw}。这类任务以信息梳理为主——先收集项目内的材料，再对比整理成结构化结论。\n\n推进思路：检索文档与知识库 → 通读关键文件提取要点 → 整理对比，输出结论与后续建议。`,
    todos: [
      "检索文档与知识库材料",
      "通读关键文件，提取要点与约束",
      "整理对比，输出结论与建议",
    ],
  },
  docs: {
    execute: true,
    thinking: (kw) =>
      `文档任务：${kw}。先明确读者与范围再动笔——结构比辞藻重要。\n\n推进思路：检索现有材料确定口径 → 拟定大纲并撰写 → 通读校对结构与错漏。`,
    todos: [
      "检索现有材料，确定范围与口径",
      "撰写或更新文档内容",
      "通读校对结构与错漏",
    ],
  },
  ops: {
    execute: false,
    thinking: (kw) =>
      `执行类任务：${kw}。先确认目标命令与工作目录，再执行并核对输出；有副作用或退出码异常时立即停手报告。`,
    todos: ["确认目标命令与工作目录", "执行命令并核对输出"],
  },
}

/** 计划模式的任务清单：所有执行型场景统一收敛为「调研 → 梳理 → 计划」 */
const PLAN_TODOS = [
  "检索相关材料与代码",
  "梳理要点与约束",
  "产出实施计划（确认后再执行）",
]

/* ============ 动态任务清单（按输入特征追加条目） ============ */

/** 输入特征 → 追加的任务清单条目（按顺序匹配，命中即追加） */
const TODO_FEATURES: [RegExp, string][] = [
  [/(测试|用例|单测|test)/i, "补充或更新测试用例并运行"],
  [/(性能|瓶颈|延迟|吞吐|优化速度)/, "分析并定位性能瓶颈"],
  [/(接口|api|契约|联调)/i, "核对接口契约与调用方"],
  [/(数据库|存储|表结构|schema|数据模型)/i, "核对数据模型与迁移"],
  [/(安全|权限|校验|注入|越权)/, "检查权限控制与输入校验"],
  [/(样式|界面|ui|交互|视觉)/i, "核对界面样式与交互细节"],
  [/(写|更新|修改|完善|补充|同步|维护|整理).{0,4}(文档|注释)|readme/i, "同步更新相关文档与注释"],
  [/(部署|上线|构建|打包|发布)/, "核对构建与部署配置"],
  [/(重构|整理|清理|冗余)/, "清理冗余代码与依赖"],
]

/**
 * 动态任务清单：场景基础条目 + 按输入特征追加的条目。
 * 追加条目插在「运行检查 / 执行命令」之前，体现「先做补充、再统一验证」；
 * 与基础条目重复时跳过，最多追加 2 条。
 */
function buildTodos(
  scenario: Exclude<ScenarioId, "chat">,
  message: string
): string[] {
  const base = [...SCENARIOS[scenario].todos]
  const extras = TODO_FEATURES.filter(([pattern]) => pattern.test(message))
    .map(([, text]) => text)
    .filter((text) => !base.includes(text))
    .slice(0, 2)
  if (extras.length === 0) {
    return base
  }
  const checkIndex = base.findIndex((text) => /检查|执行|命令/.test(text))
  if (checkIndex === -1) {
    return [...base, ...extras]
  }
  return [...base.slice(0, checkIndex), ...extras, ...base.slice(checkIndex)]
}

/** 计划模式清单同样按输入特征追加条目（追加项作为计划的一部分呈现） */
function buildPlanTodos(message: string): string[] {
  const extras = TODO_FEATURES.filter(([pattern]) => pattern.test(message))
    .map(([, text]) => text)
    .filter((text) => !PLAN_TODOS.includes(text))
    .slice(0, 2)
  if (extras.length === 0) {
    return PLAN_TODOS
  }
  return [...PLAN_TODOS.slice(0, 2), ...extras, PLAN_TODOS[2]]
}

/* ============ 模拟节奏 ============ */

/** 正文流式的节奏（毫秒 / 2 字符） */
const STREAM_TICK_MS = 16
/** 终端输出 / 工具结果的快速流式节奏 */
const FAST_TICK_MS = 6
/** 步骤之间的留白 */
const STEP_GAP_MS = 150
/** 工具执行的感知时长 */
const TOOL_MS = 300

/* ============ 编排 ============ */

type SimCtx = {
  input: AgentFlowInput
  stepSeed: number
  /** 未闭合步骤 → 开始时刻（并行步骤可能同时开放；中断时全部收敛） */
  open: Map<string, number>
  todos: PlanTodo[]
  planStepId: string | null
  /** 已读取的文件（梳理阶段的材料叙述用） */
  reads: string[]
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(
        signal.reason instanceof Error ? signal.reason : new Error("aborted")
      )
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(
        signal.reason instanceof Error ? signal.reason : new Error("aborted")
      )
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function createStep(
  ctx: SimCtx,
  kind: StepKind,
  title: string,
  payload?: StepPayload
): string {
  const stepId = `${kind}-${++ctx.stepSeed}`
  ctx.open.set(stepId, Date.now())
  ctx.input.emit("step.created", { stepId, kind, title, payload })
  return stepId
}

/**
 * 以流式节奏把文本推进给步骤（delta 粒度 2 字符，模拟 token 流）。
 * 按墙钟时间计算应发进度：后台标签页的定时器被节流（16ms → 1s）时，
 * 每次唤醒一次性补足落下的增量，保证流式速度不受可见性影响。
 */
async function streamInto(
  ctx: SimCtx,
  stepId: string,
  text: string,
  tick = STREAM_TICK_MS
): Promise<void> {
  const startedAt = Date.now()
  let emitted = 0
  for (;;) {
    ctx.input.signal.throwIfAborted()
    const target = Math.min(
      text.length,
      Math.floor((Date.now() - startedAt) / tick) * 2
    )
    if (target > emitted) {
      ctx.input.emit("step.delta", {
        stepId,
        text: text.slice(emitted, target),
      })
      emitted = target
    }
    if (emitted >= text.length) {
      return
    }
    await sleep(tick, ctx.input.signal)
  }
}

function finishStep(
  ctx: SimCtx,
  stepId: string,
  extra?: { failed?: boolean; exitCode?: number; error?: string }
): void {
  const startedAt = ctx.open.get(stepId) ?? Date.now()
  ctx.open.delete(stepId)
  ctx.input.emit("step.status", {
    stepId,
    status: extra?.failed ? "failed" : "done",
    durationMs: Math.max(1, Date.now() - startedAt),
    exitCode: extra?.exitCode,
    error: extra?.error,
  })
}

function updateStep(
  ctx: SimCtx,
  stepId: string,
  payload?: StepPayload,
  text?: string
): void {
  ctx.input.emit("step.update", {
    stepId,
    ...(payload ? { payload } : {}),
    ...(text !== undefined ? { text } : {}),
  })
}

async function setTodo(
  ctx: SimCtx,
  index: number,
  status: PlanTodo["status"]
): Promise<void> {
  if (!ctx.planStepId || !ctx.todos[index]) {
    return
  }
  ctx.todos = ctx.todos.map((todo, i) =>
    i === index ? { ...todo, status } : todo
  )
  updateStep(ctx, ctx.planStepId, { todos: ctx.todos })
}

/** 收束任务清单步骤（全部条目推进完毕后调用；中断时同样收敛，避免残留「运行中」） */
function closePlan(ctx: SimCtx): void {
  if (ctx.planStepId && ctx.open.has(ctx.planStepId)) {
    finishStep(ctx, ctx.planStepId)
  }
}

/* ---------- 阶段实现 ---------- */

async function phaseThink(
  ctx: SimCtx,
  spec: ScenarioSpec,
  keywords: string[]
): Promise<void> {
  const kw = keywords[0] ?? "本轮任务"
  const stepId = createStep(ctx, "thinking", "分析任务")
  await streamInto(ctx, stepId, spec.thinking(kw, ctx.input.planMode))
  finishStep(ctx, stepId)
  await sleep(STEP_GAP_MS, ctx.input.signal)
}

/**
 * 问答场景的确定性「理解问题」思考步骤：从提问主题与问句类型推导作答策略。
 * 纯问答不触发完整工作流，但过程块至少应体现对用户语义的理解，
 * 而不是只剩一个空「思考」块（该文本是模拟产出，非模型真实 reasoning）。
 */
async function phaseChatThink(ctx: SimCtx, message: string): Promise<void> {
  const topic = message.trim().replace(/\s+/g, " ").slice(0, 48)
  const kind = /(是什么|什么意思|何谓|定义|有哪些|包括哪些)/.test(message)
    ? "概念解释"
    : /(为什么|为何|原因|怎么会)/.test(message)
      ? "原因分析"
      : /(怎么|如何|怎样|流程|步骤|方法)/.test(message)
        ? "方法操作"
        : "开放咨询"
  const stepId = createStep(ctx, "thinking", "理解问题")
  await streamInto(
    ctx,
    stepId,
    `用户在问一个${kind}类问题：「${topic}」。属于纯问答，无需改动文件或执行命令；作答策略：先正面回应问题本身，再按${kind}的思路分层展开，最后以一句话收束要点，交由模型直接给出回答。`
  )
  finishStep(ctx, stepId)
}

async function phasePlan(ctx: SimCtx, items: string[]): Promise<void> {
  const todos = items.map((text) => ({ text, status: "pending" as const }))
  const stepId = createStep(ctx, "plan", "任务清单", { todos })
  ctx.planStepId = stepId
  ctx.todos = todos
  await sleep(STEP_GAP_MS, ctx.input.signal)
}

/* ---------- 知识库检索（内置工具序列） ---------- */

/** 单次 kb_search 最多注入的切片条数（业务口径，与调用方一致） */
const KB_SEARCH_TOP_N = 5

/**
 * 模拟模型判定：auto 模式下本轮是否需要检索。
 * 输入已带检索意图（「检索」「知识库」等词被提取为关键词）、调研 / 分析类任务、
 * 或关键词与任一知识库名 / 文档名相关时检索，否则不检索。
 * 相关性判定与检索得分的加成口径一致（sharesTextFragment：共享 ≥2 字片段）。
 */
function autoRetrievalRelevant(
  scenario: ScenarioId,
  keywords: string[],
  bases: { name: string; docs: string[] }[]
): boolean {
  if (keywords.some((keyword) => /(检索|知识库|资料库)/.test(keyword))) {
    return true
  }
  if (scenario === "research") {
    return true
  }
  return bases.some((base) =>
    [base.name, ...base.docs].some((name) =>
      keywords.some((keyword) => {
        const stem = name.replace(/\.[^.]+$/, "").toLowerCase()
        const kw = keyword.toLowerCase()
        return stem.includes(kw) || kw.includes(stem) || sharesTextFragment(kw, stem)
      })
    )
  )
}

/**
 * 执行一次 kb_search 工具调用：按上下文余量选取注入切片，输出命中与裁减情况。
 * extraUsedTokens 为已注入的检索内容（迭代检索时预算递减，体现余量收敛）。
 */
async function runKbSearch(
  ctx: SimCtx,
  keywords: string[],
  bases: KnowledgeBase[],
  label: string,
  mode: "explicit" | "auto",
  extraUsedTokens = 0
): Promise<RetrievalRecord | null> {
  const { input } = ctx
  const kb = input.knowledge
  const budget = computeRecallBudget({
    contextWindow: kb.contextWindow,
    maxOutput: kb.maxOutput,
    usedTokens: kb.usedTokens + extraUsedTokens,
  })
  const outcome = recallFromBases({
    bases,
    policies: kb.policies,
    nodes: kb.nodes,
    chunkPolicies: kb.chunkPolicies,
    budget,
    topN: KB_SEARCH_TOP_N,
    mode,
    keywords,
    docChunks: kb.docChunks,
  })
  const record = outcome.record
  const stepId = createStep(
    ctx,
    "tool_call",
    `${label}「${record.bases.join("、")}」`,
    {
      args: `topN: ${record.topN}, budget: ${formatTokensCompact(record.budgetTokens)} tokens`,
    }
  )
  await sleep(TOOL_MS, input.signal)
  const hitLines = record.hits
    .map(
      (hit) =>
        `  ${hit.docName} · 相关度 ${(hit.score * 100).toFixed(0)}% · ${formatTokensCompact(hit.tokens)} tok`
    )
    .join("\n")
  const budgetNote =
    extraUsedTokens > 0
      ? `\n上下文余量已收敛（已用 +${formatTokensCompact(extraUsedTokens)} tokens），仅注入高相关切片。`
      : ""
  const droppedNote =
    record.dropped > 0
      ? `\n上下文余量不足：${record.dropped} 条相关切片未注入。`
      : ""
  await streamInto(
    ctx,
    stepId,
    `向量召回 + 重排完成，注入 ${record.hits.length} 条切片（约 ${formatTokensCompact(record.budgetTokens)} tokens 预算）\n${hitLines}${budgetNote}${droppedNote}`,
    FAST_TICK_MS
  )
  finishStep(ctx, stepId)
  return record
}

/**
 * 知识库检索阶段：以内置工具序列呈现（kb_list 查看可用知识库 → kb_docs 查看文档
 * → kb_search 检索）。是否检索由模型（原型模拟）按检索计划判定：
 * - explicit：仅检索用户指定的知识库，未命中也不越权查询其它库；
 * - auto：项目已绑定知识库，按场景与关键词相关性判定是否检索；
 * - none：不触发检索；用户要求检索时输出失败提示（需指定知识库或给项目绑定）。
 * 检索注入量受上下文余量约束（computeRecallBudget），余量不足时裁减并提示；
 * 用户要求深入 / 详细时迭代检索，要求深度 / 彻底时展开 top 文档切片。
 * 用户意图是「查看有哪些知识库 / 文档」（列举）时只列清单不检索内容。
 * 返回的 kbContext 是知识库阶段产出的摘要，供最终回答注入模型上下文。
 */
type KnowledgePhaseResult = {
  retrieval: RetrievalRecord | null
  kbContext: string
}

/** 列举意图：查看有哪些知识库 / 文档（只列清单，不检索内容） */
const KB_LIST_INTENT =
  /(查看|查一下|查一查|查询|看看|有哪些|什么|能用的|可用的|清单|列表).{0,8}(知识库|文档|资料|白皮书)/

async function phaseKnowledge(
  ctx: SimCtx,
  scenario: ScenarioId,
  keywords: string[]
): Promise<KnowledgePhaseResult | null> {
  const { input } = ctx
  const plan = input.retrievalPlan
  const kb = input.knowledge

  // 不可用提示：用户要求检索，但项目未绑定且未指定知识库
  if (plan.mode === "none") {
    if (plan.requestedButUnavailable) {
      const stepId = createStep(ctx, "tool_call", "检索知识库", {
        args: "kb_search",
      })
      await sleep(TOOL_MS, input.signal)
      const text =
        "当前项目未绑定知识库，且本轮没有指定检索范围，无法执行检索。\n请为项目绑定知识库，或在输入中指定要检索的知识库（如「检索产品资料库」）。"
      await streamInto(ctx, stepId, text, FAST_TICK_MS)
      finishStep(ctx, stepId)
      return { retrieval: null, kbContext: text }
    }
    return null
  }

  const allowed = kb.bases.filter((base) => plan.baseIds.includes(base.id))
  if (allowed.length === 0) {
    return null
  }
  // none 分支已提前返回，此处模式必为 explicit / auto
  const mode: "explicit" | "auto" = plan.mode
  const readyDocs = (base: KnowledgeBase) =>
    docsInBase(base, kb.nodes).filter(
      (doc) => doc.kind === "file" && doc.status === "ready"
    )

  // 1) kb_list：查看可用知识库（列出全部库及其文档数；检索范围仍按计划限定）
  const listId = createStep(ctx, "tool_call", "查看可用知识库", {
    args: "kb_list",
  })
  await sleep(TOOL_MS, input.signal)
  const listLines = kb.bases
    .map((base) => `  ${base.name}（${readyDocs(base).length} 篇文档）：${base.desc}`)
    .join("\n")
  await streamInto(ctx, listId, `可用知识库：\n${listLines}`, FAST_TICK_MS)
  finishStep(ctx, listId)

  // 列举意图：查看有哪些知识库 / 文档 —— 逐个库列出文档清单，不检索内容
  if (KB_LIST_INTENT.test(input.message)) {
    const lines: string[] = []
    for (const base of kb.bases) {
      const docs = readyDocs(base)
      const docsId = createStep(ctx, "tool_call", `查看「${base.name}」文档`, {
        args: "kb_docs",
      })
      await sleep(TOOL_MS, input.signal)
      const docLines =
        docs.map((doc) => `  ${doc.name}`).join("\n") || "（暂无已处理完成的文档）"
      await streamInto(ctx, docsId, docLines, FAST_TICK_MS)
      finishStep(ctx, docsId)
      lines.push(`- ${base.name}（${docs.length} 篇文档）：${base.desc}`)
      for (const doc of docs) {
        lines.push(`  - ${doc.name}`)
      }
    }
    const kbContext = `【本轮知识库检索结果】\n可用知识库：\n${lines.join("\n")}`
    return { retrieval: null, kbContext }
  }

  // auto 模式：模型自行判定本轮是否需要检索
  if (
    plan.mode === "auto" &&
    !autoRetrievalRelevant(
      scenario,
      keywords,
      allowed.map((base) => ({
        name: base.name,
        docs: readyDocs(base).map((doc) => doc.name),
      }))
    )
  ) {
    const stepId = createStep(ctx, "tool_call", "检索知识库", {
      args: "kb_search",
    })
    await sleep(TOOL_MS, input.signal)
    const text =
      "本轮任务与知识库内容关联不大，无需检索；直接基于项目代码与既有约定推进。"
    await streamInto(ctx, stepId, text, FAST_TICK_MS)
    finishStep(ctx, stepId)
    return { retrieval: null, kbContext: text }
  }

  // 2) kb_docs：查看目标知识库的文档清单
  const target = allowed[0]
  const targetDocs = readyDocs(target)
  const docsId = createStep(ctx, "tool_call", `查看「${target.name}」文档`, {
    args: "kb_docs",
  })
  await sleep(TOOL_MS, input.signal)
  await streamInto(
    ctx,
    docsId,
    targetDocs.map((doc) => `  ${doc.name}`).join("\n") ||
      "（暂无已处理完成的文档）",
    FAST_TICK_MS
  )
  finishStep(ctx, docsId)

  // 3) kb_search：执行检索（受上下文余量约束）
  const record = await runKbSearch(ctx, keywords, allowed, "检索", mode)
  if (!record) {
    return null
  }

  // 迭代检索：用户要求深入 / 详细，或首轮因余量不足裁减 → 缩小范围再查一轮
  const iterate =
    /(深入|详细|完整|全面|更多|迭代)/.test(input.message) || record.dropped > 0
  if (iterate) {
    await runKbSearch(ctx, keywords, allowed, "迭代检索", mode, record.budgetTokens)
  }

  // 深度检索：展开 top 命中文档的切片标题
  if (/(深度|彻底)/.test(input.message) && record.hits.length > 0) {
    const top = record.hits[0]
    const chunks = kb.docChunks
      .filter((chunk) => chunk.docId === top.docId && chunk.enabled)
      .slice(0, 5)
    if (chunks.length > 0) {
      const deepId = createStep(
        ctx,
        "tool_call",
        `深度检索：展开「${top.docName}」切片`,
        { args: "kb_docs" }
      )
      await sleep(TOOL_MS, input.signal)
      await streamInto(
        ctx,
        deepId,
        chunks
          .map(
            (chunk) =>
              `  #${chunk.seq} ${chunk.title}（${formatTokensCompact(chunk.tokens)} tok）`
          )
          .join("\n"),
        FAST_TICK_MS
      )
      finishStep(ctx, deepId)
    }
  }

  // 摘要：可用知识库 + 目标库文档 + 检索命中（供最终回答基于实际数据作答）
  const hitLines = record.hits
    .map((hit) => `  - ${hit.docName}（相关度 ${(hit.score * 100).toFixed(0)}%）`)
    .join("\n")
  const kbContext =
    `【本轮知识库检索结果】\n可用知识库：\n${kb.bases
      .map((base) => `  - ${base.name}（${readyDocs(base).length} 篇文档）`)
      .join("\n")}\n本轮检索范围：${record.bases.join("、")}\n` +
    `「${target.name}」文档：\n${targetDocs
      .map((doc) => `  - ${doc.name}`)
      .join("\n")}\n检索命中（按相关度）：\n${hitLines}`

  return { retrieval: record, kbContext }
}

/**
 * 探索阶段：并行发出独立工具调用（对标 ZCode 的并行工具调用），
 * 搜索与结构浏览并发推进，随后按命中结果读取文件。
 * 知识库检索不在此处：它是独立工作项，由 phaseKnowledge 以内置工具序列执行。
 */
async function phaseExplore(ctx: SimCtx, keywords: string[]): Promise<void> {
  const kw = keywords[0] ?? "任务关键词"
  const { input } = ctx

  // 并行：内容检索 + 结构浏览
  const searchId = createStep(ctx, "tool_call", `搜索「${kw}」相关内容`, {
    args: `pattern: ${keywords.join("|") || kw}, output_mode: files_with_matches`,
  })
  const globId = createStep(ctx, "tool_call", "浏览项目结构", {
    args: "pattern: **/*.{ts,tsx,md}",
  })
  await sleep(TOOL_MS, input.signal)
  // 读取数量按现场情况动态决定：命中关键词的文件优先，精简指令少读、复杂任务多读
  const concise = /(快速|简单|尽快|粗略|小改)/.test(input.message)
  const files = input.projectFiles
  const readTargets = pickReadTargets(files, keywords, concise ? 1 : 3)
  // 按真实清单播报：空工作区明说「为空」，不虚构命中与数量
  const searchResult =
    files.length === 0
      ? "未命中：工作区当前没有项目文件"
      : readTargets.length > 0
        ? [`命中 ${readTargets.length} 处：`, ...readTargets.map((p) => `  ${p}`)].join("\n")
        : "未直接命中关键词；继续浏览项目结构定位相关模块。"
  await streamInto(ctx, searchId, searchResult, FAST_TICK_MS)
  finishStep(ctx, searchId)
  const globText =
    files.length === 0
      ? "工作区为空：未发现任何项目文件（可在项目中关联文件夹后重试）。"
      : `工作区共 ${files.length} 个文件；重点目录已按相关度排序，与「${kw}」相邻的模块优先读取。`
  await streamInto(ctx, globId, globText, FAST_TICK_MS)
  finishStep(ctx, globId)

  // 读取命中文件（并行读取，与 ZCode 的批量 Read 一致）
  const readIds = readTargets.map((path) =>
    createStep(ctx, "file_read", `读取 ${path}`, { path })
  )
  await sleep(TOOL_MS, input.signal)
  for (let i = 0; i < readIds.length; i += 1) {
    const path = readTargets[i]
    const lines = 80 + ((path.length * 37) % 260)
    await streamInto(
      ctx,
      readIds[i],
      `共 ${lines} 行，已通读关键段落：确认了模块边界与既有约定。`,
      FAST_TICK_MS
    )
    finishStep(ctx, readIds[i])
    ctx.reads.push(path)
  }
  await sleep(STEP_GAP_MS, input.signal)
}

/** 技能装载：读取 SKILL.md 的说明与输出约定（对标 ZCode 的 Skill 工具） */
async function phaseSkill(
  ctx: SimCtx,
  skillRefs: MessageContextRef[]
): Promise<void> {
  for (const ref of skillRefs) {
    const stepId = createStep(ctx, "skill", `装载技能 ${ref.name}`, {
      skillId: ref.id,
      args: "SKILL.md",
    })
    await sleep(200, ctx.input.signal)
    await streamInto(
      ctx,
      stepId,
      `已读取 SKILL.md：${ref.desc ?? "按技能说明组织本轮工作。"}\n后续输出将遵循该技能约定的流程与格式。`
    )
    finishStep(ctx, stepId)
  }
  await sleep(STEP_GAP_MS, ctx.input.signal)
}

/** 指令执行：终端命令（输出按终端节奏快速流出，附退出码；按风险分级走审批闸门） */
async function phaseCommand(ctx: SimCtx, command: string): Promise<boolean> {
  const risk: RiskLevel = dangerousCommand(command) ? "high" : "medium"
  const stepId = createStep(ctx, "command", "执行命令", { command, risk })
  const allowed = await guardConfirm(ctx, stepId, "执行命令", command, risk)
  if (!allowed) {
    updateStep(ctx, stepId, { confirm: "skipped" })
    finishStep(ctx, stepId)
    return false
  }
  updateStep(ctx, stepId, { confirm: "approved" })
  await sleep(420, ctx.input.signal)
  await streamInto(ctx, stepId, commandOutput(command), FAST_TICK_MS)
  const exitCode = 0
  finishStep(ctx, stepId, { exitCode })
  return true
}

/** 实施阶段：文件修改（按权限模式走审批；跳过的文件不进入统计） */
async function phaseImplement(
  ctx: SimCtx,
  scenario: ScenarioId,
  keywords: string[],
  message: string
): Promise<void> {
  const targets = writeTargets(scenario, keywords, ctx.input.projectFiles, message)
  for (const target of targets) {
    const stepId = createStep(
      ctx,
      "file_write",
      target.isNew ? `新建 ${target.path}` : `修改 ${target.path}`,
      {
        path: target.path,
        lineDelta: target.delta,
      }
    )
    const allowed = await guardConfirm(
      ctx,
      stepId,
      target.isNew ? "新建文件" : "修改文件",
      `${target.path}\n预计改动 ${target.delta} 行`,
      "medium"
    )
    if (!allowed) {
      updateStep(ctx, stepId, { confirm: "skipped" })
      finishStep(ctx, stepId)
      continue
    }
    updateStep(ctx, stepId, { confirm: "approved" })
    await sleep(320, ctx.input.signal)
    await streamInto(ctx, stepId, target.note, 8)
    finishStep(ctx, stepId)
  }
  await sleep(STEP_GAP_MS, ctx.input.signal)
}

/** 验证阶段：能跑检查命令则先跑命令，再落到检查步骤给出结论；完整模式追加边界复核 */
async function phaseVerify(ctx: SimCtx, thorough = false): Promise<void> {
  const command = verifyCommand(ctx.input.projectFiles)
  if (command) {
    const cmdId = createStep(ctx, "command", "运行检查", { command })
    await sleep(600, ctx.input.signal)
    await streamInto(ctx, cmdId, commandOutput(command), FAST_TICK_MS)
    finishStep(ctx, cmdId, { exitCode: 0 })
  }
  const stepId = createStep(ctx, "verify", "检查改动")
  await sleep(360, ctx.input.signal)
  const result = "检查通过：类型与构建无错误，改动覆盖需求要点"
  updateStep(ctx, stepId, { result })
  await streamInto(
    ctx,
    stepId,
    "逐项对比改动与需求：边界条件已覆盖，无遗漏的导入 / 导出。",
    8
  )
  finishStep(ctx, stepId)
  if (thorough) {
    const extraId = createStep(ctx, "verify", "复核边界条件")
    await sleep(280, ctx.input.signal)
    await streamInto(
      ctx,
      extraId,
      "补充核对：异常输入、空值与并发场景均已覆盖，无遗漏分支。",
      8
    )
    finishStep(ctx, extraId)
  }
}

/** 梳理阶段（调研 / 计划模式）：只读材料的收束思考 */
async function phaseDigest(ctx: SimCtx, keywords: string[]): Promise<void> {
  const kw = keywords[0] ?? "任务"
  const stepId = createStep(ctx, "thinking", "梳理要点")
  const material = ctx.reads.length > 0 ? ctx.reads.join("、") : "知识库切片"
  await streamInto(
    ctx,
    stepId,
    `材料齐了。「${kw}」的要点集中在 ${material}；结论按「现状 → 差距 → 建议」组织，最后附可执行的后续步骤。`
  )
  finishStep(ctx, stepId)
  await sleep(STEP_GAP_MS, ctx.input.signal)
}

/**
 * 计划模式：探索完成后生成实施计划并交人批准（HITL 决策点，不受权限模式影响）。
 * - 计划内容确定性生成（场景 + 关键词 + 已读材料），以思考步骤流式输出；
 * - 批准后返回 true，由主流程切换执行条目继续；拒绝返回 false，本轮结束。
 */
async function phasePlanApproval(
  ctx: SimCtx,
  scenario: Exclude<ScenarioId, "chat">,
  keywords: string[]
): Promise<boolean> {
  const kw = keywords[0] ?? "任务"
  const plan = buildPlanText(scenario, kw, ctx.reads)
  const stepId = createStep(ctx, "thinking", "制定实施计划")
  await streamInto(ctx, stepId, plan.text)
  finishStep(ctx, stepId)
  await sleep(STEP_GAP_MS, ctx.input.signal)
  const verdict = await ctx.input.requestConfirm({
    stepId,
    kind: "plan",
    title: "计划审批",
    detail: plan.detail,
    risk: "high",
  })
  ctx.input.signal.throwIfAborted()
  return verdict === "approved"
}

/**
 * 审批闸门（HITL 决策矩阵）：按「操作风险 × 权限模式」决定是否由人决策。
 * - full：全部放行（计划审批除外，由 phasePlanApproval 单独处理）；
 * - auto：低 / 中风险放行，高风险（删除、安装、网络、sudo 等）询问；
 * - confirm：所有变更类操作逐次询问。
 * 询问时先把步骤标记为 pending（卡片据此渲染等待态），结论由 requestConfirm 落定。
 */
async function guardConfirm(
  ctx: SimCtx,
  stepId: string,
  title: string,
  detail: string,
  risk: RiskLevel = "medium"
): Promise<boolean> {
  const { mode, requestConfirm, signal } = ctx.input
  if (mode === "full" || (mode === "auto" && risk !== "high")) {
    return true
  }
  updateStep(ctx, stepId, { confirm: "pending", risk })
  const verdict = await requestConfirm({ stepId, kind: "change", title, detail, risk })
  signal.throwIfAborted()
  return verdict === "approved"
}

/* ---------- 主入口 ---------- */

export async function runAgentFlow(
  input: AgentFlowInput
): Promise<AgentFlowResult> {
  const { scenario, keywords } = deriveScenario(input.message, input.refs)
  if (scenario === "chat") {
    // 问答不跑工作流，但仍生成一步「理解问题」思考（确定性语义理解，
    // 避免过程块里只剩模型侧的空思考）
    const startedAt = Date.now()
    const ctx: SimCtx = {
      input,
      stepSeed: 0,
      open: new Map(),
      todos: [],
      planStepId: null,
      reads: [],
    }
    try {
      await phaseChatThink(ctx, input.message)
    } catch {
      // 中断收尾：未闭合步骤标记完成
      for (const stepId of [...ctx.open.keys()]) {
        finishStep(ctx, stepId)
      }
    }
    return { ...idleAgentResult(scenario), durationMs: Date.now() - startedAt }
  }
  const spec = SCENARIOS[scenario]
  const startedAt = Date.now()
  const ctx: SimCtx = {
    input,
    stepSeed: 0,
    open: new Map(),
    todos: [],
    planStepId: null,
    reads: [],
  }

  try {
    // 1) 思考分析
    await phaseThink(ctx, spec, keywords)

    // 2) 任务清单（对标 ZCode 的 TodoWrite：多步骤任务先建清单，边执行边推进；
    //    条目按输入特征动态生成，不同任务呈现不同的清单与节奏）
    const todos = input.planMode ? buildPlanTodos(input.message) : buildTodos(scenario, input.message)
    await phasePlan(ctx, todos)
    await setTodo(ctx, 0, "in_progress")

    // 3) 知识库检索（独立工作项：内置 kb_list / kb_docs / kb_search 工具序列；
    //    是否检索由模型按检索计划判定，检索注入量受上下文余量约束）
    const kbPhase = await phaseKnowledge(ctx, scenario, keywords)
    const retrieval = kbPhase?.retrieval ?? null
    const kbContext = kbPhase?.kbContext

    // 4) 探索：并行工具调用 + 文件读取
    await phaseExplore(ctx, keywords)
    await setTodo(ctx, 0, "completed")

    // 5) 技能装载（在动笔前读取指令约定）
    const skillRefs = input.refs.filter((ref) => ref.kind === "skill")
    if (skillRefs.length > 0) {
      await phaseSkill(ctx, skillRefs)
    }

    // 6) 计划模式：产出计划交人批准（HITL 决策点，不受权限模式影响）。
    //    批准后任务清单切换为执行条目继续；拒绝则本轮结束，不进入执行。
    if (input.planMode) {
      const approved = await phasePlanApproval(ctx, scenario, keywords)
      if (!approved) {
        closePlan(ctx)
        return {
          scenario,
          ran: true,
          todos: ctx.todos,
          durationMs: Date.now() - startedAt,
          interrupted: false,
          planRejected: true,
          retrieval,
          kbContext,
        }
      }
      const execTodos = spec.todos.map((text) => ({
        text,
        status: "pending" as const,
      }))
      ctx.todos = execTodos
      updateStep(ctx, ctx.planStepId!, { todos: execTodos })
    }

    // 7) 指令执行 / 实施 / 梳理（按场景分流；计划模式已获批准，执行型场景照常实施）
    const thorough = /(完整|全面|彻底|详细|严谨)/.test(input.message)
    if (scenario === "ops") {
      // ops 清单同样可能带追加条目：先推进补充项，再执行命令
      const execIndex = todos.findIndex((todo) => /执行|命令/.test(todo))
      const extraIndexes = todos
        .map((_todo, i) => (i !== 0 && i !== execIndex ? i : -1))
        .filter((i) => i !== -1)
      for (const index of extraIndexes) {
        await setTodo(ctx, index, "in_progress")
        await sleep(STEP_GAP_MS, input.signal)
        await setTodo(ctx, index, "completed")
      }
      await setTodo(ctx, execIndex, "in_progress")
      await phaseCommand(ctx, deriveUserCommand(input.message))
      await setTodo(ctx, execIndex, "completed")
    } else if (spec.execute) {
      // 动态清单推进：实现完成后逐个推进追加条目（插在「检查」之前），
      // 最后统一验证 —— 清单随执行进度变化，而非固定三步
      const checkIndex = todos.findIndex((todo) => /检查|验证|校对/.test(todo))
      const extraIndexes = todos
        .map((_todo, i) => (i > 1 && i !== checkIndex ? i : -1))
        .filter((i) => i !== -1)
      await setTodo(ctx, 1, "in_progress")
      await phaseImplement(ctx, scenario, keywords, input.message)
      await setTodo(ctx, 1, "completed")
      for (const index of extraIndexes) {
        await setTodo(ctx, index, "in_progress")
        await sleep(STEP_GAP_MS, input.signal)
        await setTodo(ctx, index, "completed")
      }
      await setTodo(ctx, checkIndex, "in_progress")
      await phaseVerify(ctx, thorough)
      await setTodo(ctx, checkIndex, "completed")
    } else {
      // 调研：只读收束，产出结论与建议（由最终回答交付）
      const last = todos.length - 1
      await setTodo(ctx, 1, "in_progress")
      await phaseDigest(ctx, keywords)
      await setTodo(ctx, 1, "completed")
      for (let i = 2; i < last; i += 1) {
        await setTodo(ctx, i, "in_progress")
        await sleep(STEP_GAP_MS, input.signal)
        await setTodo(ctx, i, "completed")
      }
      await setTodo(ctx, last, "in_progress")
      await setTodo(ctx, last, "completed")
    }

    // 任务清单步骤收束（时长覆盖整个工作流，含审批等待）
    closePlan(ctx)

    return {
      scenario,
      ran: true,
      todos: ctx.todos,
      durationMs: Date.now() - startedAt,
      interrupted: false,
      retrieval,
      kbContext,
    }
  } catch (error) {
    if (input.signal.aborted) {
      // 中断收尾：所有未闭合的步骤标记完成，避免界面残留「运行中」
      for (const stepId of [...ctx.open.keys()]) {
        finishStep(ctx, stepId)
      }
      closePlan(ctx)
      return {
        scenario,
        ran: true,
        todos: ctx.todos,
        durationMs: Date.now() - startedAt,
        interrupted: true,
      }
    }
    throw error
  }
}

/* ============ 取材与派生（确定性，便于复现） ============ */

/** 读取目标：路径命中关键词优先，兜底取文档与首个代码文件（limit 按任务复杂度动态） */
function pickReadTargets(files: string[], keywords: string[], limit = 2): string[] {
  const scored = files.map((path) => {
    const lower = path.toLowerCase()
    const score = keywords.reduce(
      (sum, kw) =>
        kw && lower.includes(kw.toLowerCase()) ? sum + kw.length : sum,
      0
    )
    return { path, score }
  })
  scored.sort((a, b) => b.score - a.score)
  const hits = scored
    .filter((item) => item.score > 0)
    .slice(0, limit)
    .map((item) => item.path)
  if (hits.length >= limit) {
    return hits
  }
  // 兜底候选只从真实清单取：空清单返回空，绝不虚构路径
  const fallbacks = [
    files.find((path) => /(^|\/)readme(\.|$)/i.test(path)),
    files.find((path) => /\.(ts|tsx|js|py|go|java)$/i.test(path)),
    files[0],
  ].filter((path): path is string => Boolean(path))
  for (const fallback of fallbacks) {
    if (hits.length >= limit) {
      break
    }
    if (fallback && !hits.includes(fallback)) {
      hits.push(fallback)
    }
  }
  return hits.slice(0, limit)
}

/** 写入目标：既有文件的小步修改 + 按输入特征生成的新增文件（构建 / 文档场景） */
function writeTargets(
  scenario: ScenarioId,
  keywords: string[],
  files: string[],
  message: string
): { path: string; isNew: boolean; delta: string; note: string }[] {
  const kw = keywords[0] ?? "任务"
  const editPath = pickReadTargets(files, keywords)[0]
  const seed = kw.length
  // 空工作区没有「既有文件」可修改：只保留新建文件目标（从零建文件是合理动作）
  const targets: { path: string; isNew: boolean; delta: string; note: string }[] =
    editPath
      ? [
          {
            path: editPath,
            isNew: false,
            delta: `+${10 + (seed % 9)} / -${2 + (seed % 4)}`,
            note: `按既有模块边界落实「${kw}」：补齐导出与类型定义，接入调用方，保持与相邻模块一致的错误处理。`,
          },
        ]
      : []
  if (scenario === "build" || scenario === "docs") {
    targets.push(...newFileTargets(scenario, kw, message))
  }
  return targets.slice(0, 3)
}

/**
 * 新增文件按输入特征取材：提到测试就补测试文件、提到接口就建接口层、
 * 提到组件 / 数据模型就建对应骨架，默认建模块文件（文档场景固定文档）。
 */
function newFileTargets(
  scenario: ScenarioId,
  kw: string,
  message: string
): { path: string; isNew: boolean; delta: string; note: string }[] {
  const slug = asciiSlug(kw) ?? "feature"
  const seed = kw.length
  const targets: { path: string; isNew: boolean; delta: string; note: string }[] = []
  const push = (path: string, note: string) =>
    targets.push({ path, isNew: true, delta: `+${36 + (seed % 25)}`, note })
  if (/(测试|用例|单测|test)/i.test(message)) {
    push(
      `src/__tests__/${slug}.test.ts`,
      `围绕「${kw}」补充测试：覆盖主流程、边界与异常分支，与既有测试风格一致。`
    )
  }
  if (/(接口|api|契约|联调)/i.test(message)) {
    push(
      `src/api/${slug}.ts`,
      `按「${kw}」定义接口层：请求 / 响应类型与错误码约定，供调用方接入。`
    )
  } else if (/(组件|界面|ui|样式)/i.test(message)) {
    push(
      `src/components/${slug}.tsx`,
      `新建「${kw}」组件：结构与样式分离，交互状态与可访问性一并落实。`
    )
  } else if (/(数据库|存储|数据模型)/i.test(message)) {
    push(
      `src/models/${slug}.ts`,
      `按「${kw}」定义数据模型：字段、约束与索引，附迁移脚本。`
    )
  } else if (scenario === "docs") {
    push(
      `docs/${slug}.md`,
      `围绕「${kw}」新建文档：先给结论与用法，再展开细节与边界。`
    )
  } else {
    push(
      `src/modules/${slug}.ts`,
      `新建「${kw}」模块骨架：入口函数、类型与常量分离，供调用方按需引入。`
    )
  }
  return targets.slice(0, 2)
}

/** 验证命令：按项目类型选择（package.json 跑 lint，Python 跑 pytest，Go 跑 vet，其余人工核对） */
function verifyCommand(files: string[]): string | null {
  if (files.some((path) => path.endsWith("package.json"))) {
    return "npm run lint"
  }
  if (
    files.some((path) =>
      /(^|\/)(pyproject\.toml|requirements\.txt|setup\.py)$/.test(path)
    )
  ) {
    return "pytest"
  }
  if (files.some((path) => path.endsWith("go.mod"))) {
    return "go vet ./..."
  }
  if (files.some((path) => path.endsWith("Cargo.toml"))) {
    return "cargo check"
  }
  return null
}

/** 由用户输入派生要执行的命令（ops 场景）：像命令就用原文，否则给安全的演示命令 */
function deriveUserCommand(message: string): string {
  const firstLine = stripContextTokens(message).split("\n")[0]?.trim() ?? ""
  if (
    /^[a-z][\w./:-]*(\s[\w./:=-]+){0,5}$/i.test(firstLine) &&
    !/\p{Script=Han}/u.test(firstLine)
  ) {
    return firstLine
  }
  return "npm run build"
}

/**
 * 危险命令判定：删除 / 格式化 / 全局安装 / 网络 / 提权 / 破坏性 git 操作等
 * 标记为高风险（auto 模式也会询问，full 模式放行）。
 */
function dangerousCommand(command: string): boolean {
  const lower = command.trim().toLowerCase()
  return (
    /(^|\s)(rm|rmdir|del|format|mkfs|shutdown|reboot|sudo)(\s|$)/.test(lower) ||
    /(^|\s)(curl|wget|nc|ssh|scp)(\s|$)/.test(lower) ||
    /npm (i|install|uninstall|remove)(\s|$)[^\n]*-g(\s|$)/.test(lower) ||
    /(^|\s)(git push|git reset --hard|git clean -fdx)(\s|$)/.test(lower)
  )
}

/** 计划模式产出的实施计划（确定性生成，便于复现）：正文流式输出，detail 供审批卡片展示 */
function buildPlanText(
  scenario: Exclude<ScenarioId, "chat">,
  keyword: string,
  reads: string[]
): { text: string; detail: string } {
  const material = reads.length > 0 ? reads.join("、") : "项目内相关材料"
  const items = [
    `梳理「${keyword}」相关现状与约束（材料：${material}）`,
    "确定改动方案与影响面",
    "按方案实施，并运行检查验证无回归",
  ]
  const text = `已梳理完成，实施计划如下：\n\n${items
    .map((item) => `- ${item}`)
    .join("\n")}\n\n批准后我将按此计划执行；如需调整，可拒绝后补充要求再发送。`
  const detail = `场景：${SCENARIOS[scenario].execute ? "实施" : "调研"}\n\n${items
    .map((item) => `• ${item}`)
    .join("\n")}`
  return { text, detail }
}

/** 命令输出的示意文本（原型阶段不真实执行） */
function commandOutput(command: string): string {
  if (command.startsWith("npm run lint") || command.includes("eslint")) {
    return '> web@ lint\n> eslint "**/*.{ts,tsx}"\n\n✔ 所有文件检查通过，无错误与警告。'
  }
  if (command.startsWith("npm run build")) {
    return "> web@ build\n> tsc -b && vite build\n\n✓ 128 modules transformed in 1.42s\n✓ built in 2.05s"
  }
  if (command.startsWith("git ")) {
    if (command.includes("commit")) {
      return "[main 8f2a91c] 完成本轮改动\n 3 files changed, 42 insertions(+), 7 deletions(-)"
    }
    return "On branch main\nYour branch is up to date with 'origin/main'."
  }
  if (/^(ls|dir)\b/.test(command)) {
    return "apps  docs  packages  README.md  package.json"
  }
  if (/^(test|vitest|jest|pytest)/.test(command)) {
    return "PASS  42 passed (42)\nDuration 3.18s"
  }
  return `已执行：${command}\n退出码 0（原型模拟输出）`
}

/** 关键词 → ASCII 文件名片段（非 ASCII 关键词返回 null，走兜底命名） */
function asciiSlug(keyword?: string): string | null {
  if (!keyword) {
    return null
  }
  const slug = keyword
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return /^[a-z][a-z0-9-]*$/.test(slug) ? slug.slice(0, 24) : null
}
