/**
 * 会话过程流协议（与《前端原型会话过程流优化方案》第 4 章一致）。
 * 传输层为 SSE：服务端/本地适配器把每条事件帧作为 `data: {...}` 推送，
 * 前端只看统一信封，不关心数据来自 Mock 回放还是真实模型。
 *
 * 步骤类型对标 ZCode 的智能体工作循环：
 * thinking（思考分析）→ plan（任务清单，TodoWrite）→ tool_call（搜索/读取等工具）
 * → skill（技能装载）→ command（终端命令）→ file_read / file_write（文件读写）
 * → verify（检查验证）→ summary（总结）。
 */

/** 九类步骤；summary 不进过程流，收起后单独渲染为总结卡片 */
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

export type StepStatus = "created" | "streaming" | "done" | "failed"

/** 会话状态机：idle → running → finishing → collapsing → summarized；异常 error */
export type SessionPhase =
  | "idle"
  | "running"
  | "finishing"
  | "collapsing"
  | "summarized"
  | "error"

/** 事件类型（十类下行 + 心跳）；step.update 整体替换步骤的 payload / text，驱动任务清单等结构化推进 */
export type ProcessEventType =
  | "session.start"
  | "step.created"
  | "step.delta"
  | "step.update"
  | "step.status"
  /** 正文（结论）首个增量到达：工作过程视为完成，进入 finishing 触发自动收起 */
  | "session.answer.start"
  | "session.summary"
  | "session.end"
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

export type StepPayload = {
  /** 命令类步骤的命令行 */
  command?: string
  /** 文件类步骤的路径 */
  path?: string
  /** 写入类步骤的行数变化（+12 / -3） */
  lineDelta?: string
  /** 工具调用的入参摘要 */
  args?: string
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
    startedAt: 0,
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
  return {
    steps: state.steps.map((step) => ({ ...step, payload: { ...step.payload } })),
    startedAt: state.startedAt,
    endedAt: state.endedAt ?? Date.now(),
    interrupted,
  }
}
