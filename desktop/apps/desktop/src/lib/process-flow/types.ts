/**
 * 会话过程流协议：统一信封（seq 去重）+ 九类步骤 + 审批 / 问答载荷。
 * 传输层：桌面端由 Rust agent 循环经 Tauri Channel 逐帧推送（agent_run 的
 * onEvent），协议不变——「真实智能体循环产生同样的事件序列，前端消费零改动」。
 * 前端只看统一信封，不关心数据来自后端循环还是其它适配器。
 *
 * 步骤类型对标 ZCode 的智能体工作循环：
 * thinking（思考分析）→ plan（任务清单，TodoWrite）→ tool_call（搜索/读取等工具）
 * → skill（技能装载）→ command（终端命令）→ file_read / file_write（文件读写）
 * → verify（检查验证）→ summary（总结）。
 */

import type { ChatTurn } from "../chat-service"
import type {
  ModeId,
  ModelConfig,
  PermissionRuleHint,
  Provider,
  RetrievalPlan,
  RetrievalRecord,
} from "../types"

/** 九类步骤 + compact（A-04：轮内上下压缩步骤，瞬时即收口）+ retry（B-01：请求失败自动重试）
 *  ；summary 不进过程流，收起后单独渲染为总结卡片 */
export type StepKind =
  | "thinking"
  | "plan"
  | "tool_call"
  | "skill"
  | "command"
  | "file_read"
  | "file_write"
  | "verify"
  | "summary"
  | "compact"
  | "retry"
  /** 后台任务（B-06）：run_command 后台启动 / task_output / task_stop */
  | "background"
  /** 运行中追加的用户要求（B-04 guide）：按注入时刻插进工作过程时间线 */
  | "steer"
  /** 子代理（B-07）：父轮里 agent / send_to_subagent 的启动回执与完成通知结果卡 */
  | "subagent"

export type StepStatus = "created" | "streaming" | "done" | "failed"

/** 会话状态机：idle → running → finishing → collapsing → summarized；异常 error */
export type SessionPhase =
  | "idle"
  | "running"
  | "finishing"
  | "collapsing"
  | "summarized"
  | "error"

/** 事件类型（下行 + 心跳 + HITL 审批请求）；step.update 整体替换步骤的 payload / text，驱动任务清单等结构化推进。
 *  answer.* 三类由桥接层分流给回调（不进 reducer）：模型步的思考 / 正文增量，以及
 *  「本步既有正文又有工具调用」时把已流出的正文折回过程块。session.resume 由前端
 *  在 retract 后发出：过程块从 finishing/collapsing 回到 running 继续走秒。 */
export type ProcessEventType =
  | "session.start"
  | "session.resume"
  | "step.created"
  | "step.delta"
  | "step.update"
  | "step.status"
  /** 正文首个增量到达：工作过程视为完成，进入 finishing 触发自动收起 */
  | "session.answer.start"
  | "session.summary"
  | "session.end"
  /** 模型某一步的思考增量（前端累积进 message.reasoning 并驱动「思考」条目） */
  | "answer.reasoning"
  /** 模型某一步的正文增量（最终回答或工具步前的说明） */
  | "answer.delta"
  /** 本步正文折回过程块：消息正文清空重新累积 */
  | "answer.retract"
  /** 模型步自动重试（B-01）：上一次尝试失败，已流出的正文 / 思考整段丢弃 */
  | "answer.reset"
  /** 运行中追加输入已注入（B-04 guide）：桥接层消费，出队并在工作过程时间线展示 */
  | "steer.drained"
  /** 后端循环挂起等待人工审批（HITL）：data 为 ConfirmRequest，由桥接层消费并回包 */
  | "confirm.request"
  | "error"
  | "ping"
  | "pong"

/** 统一信封 */
export type ProcessEnvelope<T = unknown> = {
  v: 1
  sid: string
  /** 单调递增；seq ≤ lastSeq 丢弃，乱序入缓冲 */
  seq: number
  /** 毫秒时间戳 */
  t: number
  type: ProcessEventType
  data: T
}

/** 任务清单条目（plan 步骤；对标 ZCode 的 TodoWrite：边执行边推进状态） */
export type PlanTodo = {
  text: string
  status: "pending" | "in_progress" | "completed"
}

/** 变更前确认状态：confirm 权限模式下写文件 / 执行命令需要用户审批 */
export type ConfirmState = "pending" | "approved" | "skipped"

/** 操作风险分级：决定 HITL 是否由人决策（低风险自动放行，高风险按模式询问） */
export type RiskLevel = "low" | "medium" | "high"

/** 行级 diff 的一个 hunk（unified 风格；与 Rust fsops::DiffHunk 对齐） */
export type DiffHunk = {
  /** 旧文件起始行（1-based） */
  oldStart: number
  oldLines: number
  /** 新文件起始行（1-based） */
  newStart: number
  newLines: number
  /** 行内容（行首前缀 " " 上下文 / "-" 删除 / "+" 新增） */
  lines: string[]
}

export type StepPayload = {
  /** 命令类步骤的命令行 */
  command?: string
  /** 文件类步骤的路径 */
  path?: string
  /** 写入类步骤的行数变化（+12 / -3） */
  lineDelta?: string
  /** 写入后的文件总行数（A-31：产出卡行数；旧消息缺省） */
  lines?: number
  /** 由命令 / 脚本生成的交付文件（A-31：轮末补登记，非 write_file 工具步骤） */
  generated?: boolean
  /** 写入类操作（create / overwrite / edit；真实写入步骤携带） */
  action?: string
  /** 是否新建文件（真实写入步骤） */
  created?: boolean
  /** 模型显式声明的临时文件（辅助脚本 / 中间数据；不进产出页） */
  temporary?: boolean
  /** 真实写入的行级 diff（写入后由后端返回，可展开查看改动内容） */
  patch?: DiffHunk[]
  /** 模拟步骤标记（模型不可用时的确定性回退，未真实落盘） */
  simulated?: boolean
  /** 工具调用的入参摘要 */
  args?: string
  /** 同批并行执行标记（B-02：只读工具组内并发；批内步骤共享 batchId） */
  parallel?: boolean
  /** 并行批次 id（同一次组内并发的步骤相同；随消息持久化） */
  batchId?: string
  /** 并行批次的步骤数（组内并发规模） */
  batchSize?: number
  /** 检查类步骤的结果摘要 */
  result?: string
  /** 失败步骤的错误摘要 */
  error?: string
  /** 命令退出码 */
  exitCode?: number
  /** 任务清单条目（plan 步骤） */
  todos?: PlanTodo[]
  /** 技能 id（skill 步骤） */
  skillId?: string
  /** 变更前确认状态（file_write / command 在 confirm 模式下等待审批） */
  confirm?: ConfirmState
  /** 操作风险分级（HITL 决策依据；随步骤创建 / 审批状态更新推送） */
  risk?: RiskLevel
  /** 命中项目级权限规则自动放行（B-13）：规则可读说明（时间线「规则放行」归因） */
  permissionRule?: string
  /** 「始终允许」落盘失败（B-13）：本次操作未执行的原因 */
  permissionRuleError?: string
  /** 同批重复调用（B-09）：被拦截未执行（当前固定 "duplicate"） */
  blocked?: string
  /** 同批重复调用（B-09）：与首个相同调用合并，未重复执行 */
  deduplicated?: boolean
  /** 同批第几次相同调用（B-09 归因；含被拦截 / 合并的那次） */
  duplicateCount?: number
  /** 首个相同调用的 tool_call_id（B-09 归因） */
  duplicateOf?: string
  /** 压缩触发方式（compact 步骤）：microcompact 清旧工具结果 / reactive 超窗恢复 */
  trigger?: string
  /** 压缩前后的上下文 tokens 估算（compact 步骤） */
  tokensBefore?: number
  tokensAfter?: number
  /** 清理的工具结果条数（compact 步骤；摘要恢复为 0） */
  cleared?: number
  /** 自动重试：第几次重试 / 总重试预算（retry 步骤，B-01） */
  attempt?: number
  maxAttempts?: number
  /** 自动重试：本次退避等待毫秒数 */
  delayMs?: number
  /** 自动重试：已丢弃的本轮部分输出字符数（>0 时正文/思考已重置） */
  discardedChars?: number
  /** 自动重试：失败原因短标签（网络中断 / 被限流 …） */
  reason?: string
  /** 自动重试：HTTP 状态码（供应商返回时） */
  status?: number
  /** 后台命令启动（B-06）：run_command 的 run_in_background=true */
  background?: boolean
  /** 后台任务 ID（run_command / task_output / task_stop 步骤） */
  taskId?: string
  /** 后台任务状态：running / completed / failed / cancelled */
  taskStatus?: string
  /** 后台任务累计输出字节数 */
  outputBytes?: number
  /** 环形缓冲已丢弃的字节数 */
  droppedBytes?: number
  /** task_output 检索状态：success / not_ready / timeout / aborted */
  retrieval?: string
  /** 子代理 ID（subagent 步骤；完成通知结果卡据此定位子代理运行消息） */
  agentId?: string
  /** 子代理类型（general-purpose / explore） */
  agentType?: string
  /** 任务短描述 */
  description?: string
  /** 委派提示词摘要（启动回执卡） */
  prompt?: string
  /** send_to_subagent 的投递方式：steered / new_turn / resumed */
  delivery?: string
  /** 子代理终态（完成通知卡）：completed / failed / cancelled / parked */
  subagentStatus?: string
  /** 子代理累计工具调用次数（完成通知卡） */
  toolUses?: number
  /** 子代理是否仍在等自己的后台任务（完成通知卡为 parked 时） */
  hasBackground?: boolean
}

export type SessionStartData = { sessionId: string; seqBase: number }
export type StepCreatedData = {
  stepId: string
  kind: StepKind
  title: string
  payload?: StepPayload
}
export type StepDeltaData = { stepId: string; text: string }
/** 整体替换步骤的 text / payload（任务清单状态推进、审批状态流转等结构化更新） */
export type StepUpdateData = {
  stepId: string
  text?: string
  payload?: StepPayload
}
export type StepStatusData = {
  stepId: string
  status: "done" | "failed"
  durationMs: number
  exitCode?: number
  error?: string
}
export type SummaryBlock = { kind: "done" | "file" | "check" | "note"; text: string }
export type SessionMetrics = {
  steps: number
  files: number
  commands: number
  checks: number
  durationMs: number
}
export type SessionSummaryData = {
  blocks: SummaryBlock[]
  metrics: SessionMetrics
}
export type SessionEndData = { reason: string; metrics?: SessionMetrics }
export type ProcessErrorData = {
  code: string
  message: string
  /** 可恢复错误重连后可继续；不可恢复显示失败态与重试入口 */
  recoverable: boolean
}
export type PingData = { t: number }

/** 单个步骤的聚合状态 */
export type ProcessStep = {
  stepId: string
  kind: StepKind
  title: string
  payload: StepPayload
  /** 增量文本累积（thinking 为思考全文，command 为输出，其余为详情） */
  text: string
  status: StepStatus
  durationMs: number
  startedAt: number
}

/** 一段会话的过程流状态 */
export type ProcessState = {
  sessionId: string
  phase: SessionPhase
  lastSeq: number
  /** 乱序到达、等待缺口填充的事件 */
  buffer: Map<number, ProcessEnvelope>
  steps: ProcessStep[]
  summary: SessionSummaryData | null
  error: ProcessErrorData | null
  startedAt: number
  endedAt: number | null
}

export const STEP_KIND_LABEL: Record<StepKind, string> = {
  thinking: "思考",
  plan: "任务清单",
  tool_call: "工具调用",
  skill: "技能调用",
  command: "命令",
  file_read: "读取文件",
  file_write: "写入文件",
  verify: "检查",
  summary: "总结",
  compact: "上下文压缩",
  retry: "自动重试",
  background: "后台任务",
  steer: "用户追加",
  subagent: "子代理",
}

/** 新建一段空的过程流状态 */
export function createProcessState(sessionId: string, seqBase = 0): ProcessState {
  return {
    sessionId,
    phase: "idle",
    lastSeq: seqBase,
    buffer: new Map(),
    steps: [],
    summary: null,
    error: null,
    // 起点默认取创建时刻：父轮随后会由 session.start 覆盖为事件时刻；
    // 子代理流与汇总续轮不发 session.start，没有这个默认值时长会算成「1970 年至今」
    startedAt: Date.now(),
    endedAt: null,
  }
}

/* ============ 持久化：随消息入库的工作过程 ============ */

/**
 * 已完成轮次的工作过程快照（对标 ZCode：工作过程是本轮消息的一部分，
 * 内联渲染在回复正文上方，随会话持久化，刷新后仍可展开回看）。
 * 仅含可 JSON 序列化的字段（不含 buffer / lastSeq 等传输态）。
 */
export type MessageProcess = {
  steps: ProcessStep[]
  startedAt: number
  endedAt: number
  /** 本轮被用户中断 */
  interrupted: boolean
}

/** 从一段活过程流状态中提取可持久化的工作过程快照 */
export function toMessageProcess(state: ProcessState, interrupted = false): MessageProcess {
  // 起点兜底：极端情况下（旧版本 / 外部适配器）状态没有 startedAt 时回退到最早步骤，
  // 避免把 startedAt=0 固化进消息（时长会被算成「1970 年至今」）
  const stepStart = state.steps.reduce(
    (min, step) =>
      step.startedAt > 0 && (min === 0 || step.startedAt < min) ? step.startedAt : min,
    0
  )
  return {
    steps: state.steps.map((step) => ({ ...step, payload: { ...step.payload } })),
    startedAt: state.startedAt > 0 ? state.startedAt : stepStart,
    endedAt: state.endedAt ?? Date.now(),
    interrupted,
  }
}

/* ============ HITL 审批（协议层：后端循环 → 桥接层 → 审批卡片） ============ */

/** 审批结论：允许 / 跳过（中断或本轮不再询问的变更类操作）/ 拒绝（计划审批）/
 *  始终允许（B-13：落项目级 allow 规则后再执行） */
export type ConfirmVerdict = "approved" | "skipped" | "rejected" | "always"

/** 审批请求类型：change = 变更前确认（写文件 / 命令），plan = 计划批准，
 *  question = ask_user_question 的结构化追问（答案经 answers 回传） */
export type ConfirmKind = "change" | "plan" | "question"

/** ask_user_question 的选项（与 Rust validate_questions 归一化输出对齐） */
export type AskOption = {
  label: string
  description: string
}

/** ask_user_question 的一道题（confirm.request 载荷；界面自动附自由输入，模型不得手写「其他」） */
export type AskQuestion = {
  question: string
  /** 短标签（≤12 字，chip 展示） */
  header: string
  options: AskOption[]
  multiSelect?: boolean
}

/** 问答回包：题目原文 → 选中的选项（含自由输入文本）；缺键 / 空数组 = 该题跳过 */
export type ConfirmAnswers = Record<string, string[]>

/** 确认通道的一次落定：verdict + question 类请求附带的答案 */
export type ConfirmResolution = {
  verdict: ConfirmVerdict
  answers?: ConfirmAnswers
}

/** 审批请求的来源子代理（B-07：子代理的 HITL 透传到父会话，卡片标注「来自子代理 X」） */
export type ConfirmOrigin = {
  agentId: string
  agentType: string
  description: string
}

/** 审批通道的一条请求（confirm.request 事件的 data 载荷；与 Rust ConfirmRequest 对齐） */
export type ConfirmRequest = {
  stepId: string
  kind: ConfirmKind
  title: string
  detail: string
  /** 操作风险分级（change 类请求携带；计划审批固定为 high 语义，由卡片文案体现） */
  risk?: RiskLevel
  /** 项目级 allow 规则提示（B-13）：存在时卡片显示「始终允许（本项目）」并回传 always。
   *  危险命令 / 无项目会话 / 无法生成规则主体时不出现。 */
  rule?: PermissionRuleHint
  /** question 类请求的问题载荷（1-4 题，后端已校验归一化） */
  questions?: AskQuestion[]
  /** 来源子代理（存在 = 这条审批来自父会话的某个子代理，回包需带 target） */
  origin?: ConfirmOrigin
}

/* ============ agent_run IPC 契约（与 Rust AgentRunInput / TurnResult 对齐） ============ */

/** 已启用技能（SKILL.md 原文随行，load_skill 工具消费；description 进系统提示词清单） */
export type SkillRef = {
  /** 技能 id（A-28：后端按 id 定位 data/skills/<id>/ 技能包目录，返回 base directory） */
  id: string
  name: string
  description?: string
  content?: string
}

/** 本轮真实写入的工作区文件（产出页签与跨轮操作摘要的数据源） */
export type WrittenFile = {
  path: string
  /** true = 新建；false = 覆盖 / 修改 */
  created: boolean
  /** 行数变化摘要（"+12 / -3"；新建为 "+N"） */
  lineDelta: string
  /** 模型显式声明的临时文件（不进产出页，跨轮记忆仍保留） */
  temporary?: boolean
}

/** 上下文构成分类（B-20；与 Rust `agent::breakdown::SOURCES` 一一对应） */
export type ContextBreakdownSource =
  | "system"
  | "skills"
  | "tool_schema"
  | "mcp_schema"
  | "messages"
  | "kb"

/** 单个分类的字符数 / 估算 tokens（后端按真实请求计算） */
export type ContextBreakdownItem = {
  source: ContextBreakdownSource
  chars: number
  tokens: number
}

/** 本轮 tokens 用量 */
export type TurnUsage = {
  /** 最后一步的 prompt tokens ≈ 最终上下文；缺失时为估算并标 approx */
  inputTokens: number
  /** 全轮各模型步之和 */
  outputTokens: number
  /** 最后一步的缓存命中输入 tokens（B-08：Anthropic cache_read_input_tokens /
   *  OpenAI prompt_tokens_details.cached_tokens；未上报为 0） */
  cacheReadTokens: number
  /** 最后一步写入缓存的输入 tokens（Anthropic cache_creation_input_tokens；其它协议为 0） */
  cacheWriteTokens: number
  approx: boolean
  /** 首 token 延迟（毫秒） */
  latencyMs: number
  /** 上下文构成分解（最后一个模型步；旧端点 / 空轮次缺省） */
  breakdown?: ContextBreakdownItem[]
}

/**
 * 一轮智能体对话的入参（工具调用循环）。知识库快照与项目文件清单不跨 IPC——
 * 后端循环自 SQLite 装载知识域、自 workspaceRoots 扫描文件；完整请求上下文
 * （历史 + 本轮 user 消息）由 turns 传入，循环以它为对话历史。
 */
export type AgentFlowInput = {
  sessionId: string
  /** 本轮对应的 assistant 消息 id（B-05：写文件检查点归属；缺省时本轮改动不可回退） */
  messageId?: string
  /** 会话所属项目 id（B-13 项目级权限规则）：无项目时不传，后端不读写持久规则 */
  projectId?: string | null
  /** 权限模式（决定审批行为） */
  mode: ModeId
  /** 计划模式：只读探索 + 方案设计 */
  planMode: boolean
  /** 本轮的知识库检索计划（决定 kb 工具是否暴露与检索范围） */
  retrievalPlan: RetrievalPlan
  /** 项目关联的工作区根目录（后端扫描文件清单） */
  workspaceRoots: string[]
  /** 上下文窗口（kb 检索计算召回预算用；未配置为 undefined） */
  contextWindow?: number
  /** 最大输出（kb 检索计算召回预算用） */
  maxOutput?: number
  /** 当前已用上下文 tokens（kb 检索计算召回预算用） */
  usedTokens: number
  /** 供应商配置（循环内的模型请求链路） */
  provider?: Provider | null
  /** 模型配置 */
  model?: ModelConfig | null
  /** 本轮思考档位（「自动」档已由前端解析为实际档位） */
  thinking: string
  /** 单一推理映射模板（回退口径） */
  reasoningMapping?: string
  /** 每档独立映射（优先于单一模板） */
  reasoningLevelMappings?: Record<string, string>
  /** 完整请求上下文（历史 + 本轮 user 消息；压缩摘要 system 轮随行） */
  turns: ChatTurn[]
  /** 已启用技能（SKILL.md 原文随行） */
  skills: SkillRef[]
  /** 上一轮任务清单快照（todo_read 的跨轮数据源；无清单时省略） */
  todos?: PlanTodo[]
  /** 自动续轮（B-07）：子代理完成后的 model-only 续轮——后台通知为空时不请求模型
   *  直接返回 ran:false（调用方据此移除占位消息） */
  autoContinue?: boolean
  /** 过程流事件出口（seq 由调用方维护；桥接层负责 confirm.request 分发） */
  emit: (type: ProcessEventType, data: unknown) => void
  signal: AbortSignal
  /** 审批通道（confirm / auto 的风险操作；实现方负责「本轮不再询问」记忆；question 类落定附带答案） */
  requestConfirm: (req: ConfirmRequest) => Promise<ConfirmResolution>
  /** 模型思考增量（message.reasoning 累积 + 「思考」条目展示） */
  onReasoning: (chunk: string) => void
  /** 模型正文增量（最终回答或工具步前的说明；流式写入消息正文） */
  onDelta: (chunk: string) => void
  /** 本步正文折回过程块（该步还有工具调用）：消息正文清空重新累积 */
  onRetract: () => void
  /** 模型步自动重试（B-01）：丢弃已流出的部分正文 / 思考，从头重放本步 */
  onReset: () => void
  /** 运行中追加输入已注入（B-04 guide）：出队并在工作过程时间线按注入时刻展示 */
  onSteerDrained: (items: SteerDrainedItem[]) => void
}

/** 一条已注入当前轮的追加输入（后端 steer.drained 事件载荷） */
export type SteerDrainedItem = {
  id: string
  text: string
}

/** 一轮智能体对话的执行结果（agent_run 的返回值） */
export type TurnResult = {
  /** false = 进入前已中断，循环未产生任何模型步 */
  ran: boolean
  interrupted: boolean
  /** 计划模式：产出计划后被用户拒绝，本轮结束 */
  planRejected?: boolean
  /** 任务清单终态（todo_write 推进） */
  todos: PlanTodo[]
  durationMs: number
  /** 最终回答全文（最后一个无工具调用模型步的正文） */
  content: string
  usage: TurnUsage
  /** 本轮全部 kb_search 记录的合并（证据来源卡） */
  retrieval?: RetrievalRecord | null
  /** 本轮真实写入的工作区文件 */
  written: WrittenFile[]
  /** 端点不支持工具调用，已降级为纯对话 */
  toolsUnsupported: boolean
  /** 本轮模型自主进入计划模式（enter_plan_mode）；前端据此同步会话计划开关 */
  planEntered?: boolean
}
