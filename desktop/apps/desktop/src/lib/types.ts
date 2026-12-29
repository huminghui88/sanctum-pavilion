import type { BrandIconId } from "@/components/brand"
import type {
  ContextBreakdownItem,
  MessageProcess,
} from "@/lib/process-flow/types"

/** 项目（工作目录集合） */
export type ProjectFolder = {
  path: string
  primary: boolean
}

export type Project = {
  id: string
  name: string
  icon: BrandIconId
  folders: ProjectFolder[]
  /** 关联的知识库 id：会话进行时可检索这些知识库（缺省视为未关联） */
  knowledgeBaseIds?: string[]
}

/** 任务（一次会话） */
export type SessionStatus = "idle" | "running"

/** 会话消息角色 */
export type ChatRole = "user" | "assistant"

/** 消息状态：pending 等待首包 / streaming 生成中 / done 完成 / error 失败 */
export type MessageStatus = "pending" | "streaming" | "done" | "error"

/** 单条消息的 tokens 统计（API usage 优先，缺失时估算并标 approx） */
export type MessageStats = {
  /** 本次请求的完整 prompt tokens（API usage，含全部历史；上下文用量锚点） */
  inputTokens: number
  outputTokens: number
  /**
   * 单轮输入 tokens（本轮新增内容估算：用户消息含随行引用 + 工作流注入的知识
   * 上下文）；消息用量 chip 按此口径展示，inputTokens 保留全会话口径供上下文用量
   */
  roundInputTokens?: number
  /** 首 token 延迟（ms） */
  latencyMs?: number
  /** 生成总耗时（ms） */
  durationMs?: number
  /** 输出吞吐量（tokens/s） */
  throughput?: number
  /** 缓存命中输入 tokens（B-08：Anthropic cache_read_input_tokens /
   *  OpenAI prompt_tokens_details.cached_tokens；未上报时缺省） */
  cacheReadTokens?: number
  /** 写入缓存的输入 tokens（Anthropic cache_creation_input_tokens；其它协议缺省） */
  cacheWriteTokens?: number
  /** tokens 为估算值（API 未返回 usage） */
  approx: boolean
  /** 生成被用户中断 */
  interrupted?: boolean
  /** 上下文构成分解（B-20；锚点轮的最后一个模型步） */
  breakdown?: ContextBreakdownItem[]
}

export type ChatMessage = {
  id: string
  role: ChatRole
  content: string
  status: MessageStatus
  createdAt: number
  /** 思考过程文本（模型返回 reasoning_content / thinking_delta 时记录） */
  reasoning?: string
  /** 生成该消息的模型展示名 */
  modelLabel?: string
  /** 生成该消息的供应商名（用量明细展示） */
  modelProvider?: string
  stats?: MessageStats
  /** 失败原因（status === "error" 时展示） */
  error?: string
  /** 本轮知识库检索记录（挂在助手消息上：证据来源卡展示注入的分段） */
  retrieval?: RetrievalRecord
  /** 发送时附带的上下文引用（仅 user 消息携带） */
  contextRefs?: MessageContextRef[]
  /** 上下文压缩摘要（存在即为摘要消息：替代被压缩的历史，以 system 轮参与请求） */
  compaction?: ContextCompaction
  /** 本轮工作过程（对标 ZCode：思考/工具/技能/命令等步骤序列，随消息持久化，内联渲染在回复上方） */
  process?: MessageProcess
  /**
   * 本轮工作过程中用户追加的要求（B-04 guide）：按注入时刻记入过程时间线
   * （`process` 里的 steer 步骤）；这里保留原文供下一轮历史回放使用。
   */
  steers?: string[]
  /**
   * 子代理运行消息（B-07）：存在即为「父会话里的一次子代理运行」——
   * role 固定 assistant、content 为子代理最终报告。它只属于展示层：子代理结果
   * 由后端以任务通知注入父轮，父 assistant 回放时已含结论，所以本消息不进
   * 请求上下文（buildTurns / 上下文估算 / 压缩均跳过）。
   */
  subagent?: SubagentRunMeta
  /**
   * 消息来源（B-15）：会话控制投递的 user 消息标记来源会话；只影响展示层
   * （目标模型看到的仍是正文），不改变请求历史回放口径。
   */
  source?: SessionMessageSource
}

/** 跨会话投递的来源元数据（B-15，对标 ZCode App `source: {kind:"session"}`） */
export type SessionMessageSource = {
  kind: "session"
  sessionId: string
  /** 来源会话标题（展示用；标题后续改名不回写历史消息） */
  title: string
}

/* ============ 子代理（B-07：父智能体经 agent 工具委派的后台子任务） ============ */

/** 子代理状态（与 Rust subagent::SubagentStatus::as_str 对齐） */
export type SubagentRunStatus =
  | "running"
  /** 首轮结束但自己的后台任务仍在跑：后台任务结束后自动续轮（ZCode parked） */
  | "parked"
  | "completed"
  | "failed"
  | "cancelled"

/** 子代理身份色（与 Rust `SUBAGENT_COLORS` / ZCode AgentColor 同枚举） */
export type SubagentColor =
  | "yellow"
  | "red"
  | "orange"
  | "green"
  | "cyan"
  | "blue"
  | "purple"
  | "pink"

/** 子代理运行消息的元数据（ChatMessage.subagent） */
export type SubagentRunMeta = {
  agentId: string
  agentType: string
  description: string
  /** 身份色（8 色枚举；自定义子代理来自设置，内置为 blue / cyan） */
  color?: SubagentColor
  /** 运行模型展示名（modelId；跟随会话时即会话模型） */
  modelLabel?: string
  /** 委派提示词（首轮；续接消息在 subagentTurns） */
  prompt: string
  /** 发起委派的父 assistant 消息 id */
  parentMessageId: string
  status: SubagentRunStatus
  startedAt: number
  endedAt?: number
  /** 续接轮次（首轮为 1；send_to_subagent / 后台唤醒各 +1） */
  round: number
  toolUses?: number
  /** 累计 tokens（后端 settled 载荷） */
  totalTokens?: number
  /** 失败原因（status === "failed"） */
  error?: string
  /** 被停止 / 失败前的中间报告 */
  report?: string
  /** 逐轮报告（首轮在 index 0；续接 / 后台唤醒每轮追加，消息卡按轮展示） */
  reports?: string[]
  /** 续接对话（父模型经 send_to_subagent 追加的消息；随消息持久化） */
  subagentTurns?: SubagentTurn[]
}

/** 一次子代理续接（send_to_subagent） */
export type SubagentTurn = {
  message: string
  at: number
}

/** 子代理类型的专属模型规则（B-07，对标 ZCode AgentProfile.modelSelection） */
export type SubagentModelRule = {
  /** 模型配置 id（ModelConfig.id） */
  modelId: string
  /** 思考档位（空 = 跟随会话档位；非空必须是该模型档位表内的值） */
  thinking: string
}

/** 自定义子代理定义（设置 → 扩展管理 → 子代理；kv v3 的 agents[]） */
export type SubagentAgent = {
  /** 稳定 id（模型规则按它索引；重命名不丢模型） */
  id: string
  /** 模型可见类型名（agent 工具的 subagent_type；3–50 个 ASCII 字母/数字/连字符） */
  name: string
  /** 展示给模型的简短说明 */
  description: string
  /** 身份色 */
  color: SubagentColor
  /** 可用工具白名单；null = 默认所有权限（继承全部可委派工具） */
  tools: string[] | null
  /** 子代理系统提示词（注入子代理提示词的「角色说明」段） */
  prompt: string
}

/**
 * 子代理设置（kv 键 fangcun-subagents；与 Rust SubagentConfig 对齐，默认开启）。
 * models 按类型键（内置 general-purpose / explore；自定义子代理用稳定 id）
 * 配置专属模型；缺省 = 跟随会话模型。模型在设置层统一决定，不进 agent 工具入参
 * （ZCode 同口径）。agents 为自定义子代理定义。
 */
export type SubagentSettings = {
  version: 3
  enabled: boolean
  models: Record<string, SubagentModelRule>
  agents: SubagentAgent[]
}

/** 会话控制能力门控（B-15）：kv `fangcun-session-control`；默认关闭 */
export type SessionControlSettings = {
  version: 1
  enabled: boolean
}

/**
 * 排队等待执行的输入（B-04）：busy 时发送的后续消息先进入队列，不在当前轮
 * transcript 里出现（对标 ZCode TUI：排队输入先放输入框上方队列区，出队时才成为消息）。
 * 队列随会话镜像落库（`db_save_sessions` 的 session.data），刷新不丢。
 */
export type QueuedInput = {
  id: string
  /** 原文（含上下文 token，出队时重新解析为 refs） */
  text: string
  /** 发送时解析的上下文引用（附件 / 文件 / 技能 / 知识库） */
  refs: MessageContextRef[]
  createdAt: number
  /** queue = 下一轮执行；guide = 已请求注入当前轮，等待模型步边界 */
  mode: "queue" | "guide"
}

/** 一次上下文压缩的记录（写入摘要消息，用于消息流展示与追溯） */
export type ContextCompaction = {
  /** 被压缩的轮数 */
  rounds: number
  /** 被移出上下文的消息条数（含上一次摘要） */
  messages: number
  /** 压缩前后的上下文 tokens（估算） */
  tokensBefore: number
  tokensAfter: number
  /** 压缩时间 */
  at: number
  /** 触发方式：手动 / 达到阈值自动 */
  trigger: "manual" | "auto"
  /** 摘要来源：模型生成（A-04）→ 失败回退为确定性抽取（压缩永不失败阻断） */
  source?: "model" | "fallback"
  /** 摘要请求本身的用量（压缩请求单独计入用量，与主任务消息的 stats 区分） */
  usage?: { inputTokens: number; outputTokens: number; approx: boolean }
}

/** 一次知识库检索的记录：注入了哪些分段，以及受上下文余量限制的情况 */
export type RetrievalRecord = {
  /** 检索触发方式：用户显式指定知识库 / 模型自行判定 */
  mode: "explicit" | "auto"
  /** 参与检索的知识库名称 */
  bases: string[]
  /** 业务逻辑传入的重排保留条数 */
  topN: number
  /** 上下文余量中允许用于召回的 tokens */
  budgetTokens: number
  /** 模型未配置上下文窗口，预算为保守默认值 */
  budgetApprox: boolean
  /** 实际注入的分段（每个分段一条，同段多子切片已合并） */
  hits: RetrievalHit[]
  /** 相关性达标但因余量不足未注入的条数 */
  dropped: number
}

/** 一轮对话的知识库检索计划：由输入文本与项目绑定关系推导，交给模型按计划执行 */
export type RetrievalPlan = {
  /** explicit：仅检索用户指定的知识库；auto：模型自行判定是否检索；none：不触发检索 */
  mode: "explicit" | "auto" | "none"
  /** 允许检索的知识库 id（explicit 为用户指定；auto 为项目绑定） */
  baseIds: string[]
  /** 用户要求检索但项目未绑定且未指定知识库，模型应告知需要指定或绑定 */
  requestedButUnavailable: boolean
}

/** 命中分段内的图片（检索结果图片清单，图片处理阶段 3；渲染在阶段 4） */
export type HitImage = {
  /** doc_images.id（即落盘文件名，形如 img-<sha256 前 16 位>.png） */
  imageId: string
  /** 图片说明（alt；可能为空串） */
  alt: string
  /** PDF 页码 / PPTX 页序 / XLSX sheet 序（DOCX / MD / HTML 缺省） */
  pageNo?: number
  mime: string
  width?: number
  height?: number
}

/** 注入上下文的一个分段命中（检索粒度为子切片，注入单元为所属分段全文） */
export type RetrievalHit = {
  docId: string
  docName: string
  /** 分段全文的 tokens（预算口径） */
  tokens: number
  /** 相关性得分（0-1，越高越相关） */
  score: number
  /** 命中的子切片 id（检索粒度；旧会话消息可能缺省） */
  chunkId?: string
  /** 所属分段 id（检索命中子切片 → 注入分段全文；旧数据无分段时缺省） */
  segmentId?: string
  /** 命中子切片的序号（文档内从 1 起；旧会话消息缺省） */
  chunkSeq?: number
  /** 所属分段的序号（旧数据无分段 / 旧会话消息缺省） */
  segmentSeq?: number
  /** 分段标题（桌面端后端检索返回） */
  title?: string
  /** 分段全文（桌面端后端检索返回；注入模型上下文用） */
  content?: string
  /** 命中分段内的图片清单（图片处理阶段 3；旧消息无该字段时回退解析 content） */
  images?: HitImage[]
}

/* ============ Composer 上下文引用（附件 / 项目文件 / 技能 / 知识库 / 执行指令） ============ */

/** 上下文引用类别 */
export type ContextRefKind = "attach" | "file" | "skill" | "kb" | "command"

/** 用户随消息携带的一条上下文引用：气泡内展示为 chip，请求时注入上下文说明 */
export type MessageContextRef = {
  kind: ContextRefKind
  /** 展示名（附件 / 文件为路径，技能 / 知识库为名称，指令为中文名） */
  name: string
  /** 数据标识（技能 / 知识库 / 附件 id；用于去重与检索合并） */
  id?: string
  /** 辅助说明（指令描述 / 技能简介），tooltip 用 */
  desc?: string
  /** 附件字节大小（A-05：前端上下文估算与展示用；后端按 id 自行 stat） */
  size?: number
}

/** 会话附件库元信息（A-05：attach_import 返回，token 以 id 定位附件） */
export type AttachmentMeta = {
  id: string
  name: string
  size: number
  kind: "text" | "image" | "other"
}

export type AttachmentImportResult = {
  attachments: AttachmentMeta[]
  errors: { name: string; reason: string }[]
}

/** 会话标题来源（B-12）：AI 标题只能覆盖首条消息截断标题，不能覆盖用户手动标题。 */
export type SessionTitleSource = "first_input" | "generated" | "custom"

export type Session = {
  id: string
  title: string
  /** 标题来源（B-12）：first_input = 首条消息截断（可被模型标题覆盖）；
   * generated = 辅助模型生成；custom = 用户手动改名 / fork 继承（永不自动覆盖）。 */
  titleSource?: SessionTitleSource
  /** 生成标题所依据的首条用户消息 id（迟到结果防覆盖校验） */
  titleMessageId?: string
  projectId: string | null
  updatedAt: number
  status: SessionStatus
  /** 会话消息（真实收发后随会话落库） */
  messages: ChatMessage[]
  /** 发起对话时使用的模型配置 id（切换会话 / 刷新后恢复该会话的模型选择；未发起对话为 null） */
  modelId?: string | null
  /** 发起对话时使用的推理强度档位（与 modelId 一同恢复；模型未配置档位为空串） */
  thinking?: string
  /** 会话的权限模式（会话级隔离：切换会话互不影响；无记录回退全局默认） */
  mode?: ModeId
  /** 会话的计划模式开关（会话级隔离；计划批准 / 拒绝后自动关闭并落库） */
  plan?: boolean
  /** 首条消息待自动生成：主页发送创建会话时置位，首轮启动后清除（持久化数据读取时归为 false） */
  autoStart?: boolean
  /** 运行中追加的排队输入（B-04）：随会话镜像落库，刷新 / 切换后仍在 */
  queue?: QueuedInput[]
  /**
   * 置顶（B-17）：侧栏最上方「置顶」分区；不改变 updatedAt（排序时间只由对话活动决定）。
   * 归档状态优先于置顶：archived 为 true 时只出现在「已归档」区。
   */
  pinned?: boolean
  /**
   * 归档（B-17）：默认从项目 /「任务」区隐藏，「已归档」折叠区可查看并取消归档。
   * 归档不清 pinned，也不清 unreadAt（对齐 ZCode：取消归档后恢复原置顶与未读）。
   */
  archived?: boolean
  /**
   * 未读 marker（B-17）：非当前选中会话走到轮次终态（完成 / 失败，用户中断不算）时写入；
   * 打开该会话即清除。用时间戳而非布尔值，便于后续追溯与手动标记。
   */
  unreadAt?: number
}

/** 权限模式（三档；计划模式独立于权限模式，可与任一档并存） */
export type ModeId = "confirm" | "auto" | "full"

/**
 * 项目级权限规则（B-13）：审批卡「始终允许（本项目）」的持久化 allow 规则。
 * 与 Rust `permissions::PermissionRule` 对齐；kv 键 `fangcun-permission-rules`。
 * 规则主体语义（对标 ZCode）：`:*` 为命令 token 边界前缀，`*` 为整串通配，
 * 其余精确匹配；`ruleContent` 缺省 = 整个工具（MCP）。
 */
export type PermissionRule = {
  /** 确定性 id：`<projectId>::<tool>::<ruleContent|*>` */
  id: string
  projectId: string
  /** 规则族：run_command / file_write / web_fetch / MCP 工具全名 */
  tool: string
  ruleContent?: string
  /** 用户可读说明（设置页展示） */
  label: string
  createdAt: number
}

/** 审批请求携带的规则提示（卡片显示「将记住：…」并回传 always） */
export type PermissionRuleHint = {
  tool: string
  ruleContent?: string
  label: string
}

export type Mode = {
  id: ModeId
  name: string
  desc: string
}

/** 模型供应商接入格式 */
export type ApiFormat = "chat-completions" | "anthropic-messages"

/** 模型输入类型 */
export type ModelInputType = "text" | "image" | "video" | "pdf"

/** 模型能力（生成类模型） */
export type ModelCapability = "structured-output" | "web-search" | "system-message"

/** 模型类别：决定模型的参数结构（生成类 / OCR / 向量检索类的参数互不相同） */
export type ModelCategory = "llm" | "vlm" | "ocr" | "embedding" | "reranker"

/** 输入类型的类别默认值 / 旧数据归一：VLM 必含图片，OCR 至少含图片，其余默认文本。
 *  同步模型只返回 id + category，旧数据归一不能一律给 ["text"]（会把 VLM 标成纯文本）。 */
export function defaultInputTypes(
  category: ModelCategory,
  existing?: ModelInputType[]
): ModelInputType[] {
  if (category === "vlm") {
    // 显式标注：条件表达式里的数组字面量会被拓宽成 string[]，`tsc -b` 下无法赋给 ModelInputType[]
    const base: ModelInputType[] = existing && existing.length > 0 ? existing : ["text"]
    const withImage: ModelInputType[] = base.includes("image")
      ? base
      : [...base, "image"]
    return withImage.includes("text") ? withImage : ["text", ...withImage]
  }
  if (category === "ocr") {
    if (existing?.some((type) => type === "image" || type === "pdf")) {
      return existing
    }
    return ["image", "pdf"]
  }
  return existing && existing.length > 0 ? existing : ["text"]
}

/** Embedding 向量化模态：纯文本，或文本 + 视觉（跨模态检索） */
export type EmbeddingModality = "text" | "text-image"

/** OCR 识别语言 */
export type OcrLanguage = "中文" | "英文" | "日文" | "韩文" | "手写体" | "表格"

/** 聊天可用的生成类模型（Embedding/Reranker 等仅用于知识检索增强等场景，不出现在聊天模型选择中） */
export function isGenerativeModel(model: Pick<ModelConfig, "category">): boolean {
  return model.category === "llm" || model.category === "vlm"
}

/** 模型是否支持图片输入（与 Rust net::vision_capable 同口径）：VLM 类别，或 inputTypes 含 image。
 *  聊天侧的视觉能力（截图识别 / 读图 / 图片附件）只看会话模型，不回退知识库文档模型。 */
export function supportsImageInput(
  model: Pick<ModelConfig, "category" | "inputTypes"> | null | undefined
): boolean {
  if (!model) {
    return false
  }
  if (model.category === "vlm") {
    return true
  }
  return model.inputTypes?.includes("image") ?? false
}

/** 模型配置（供应商下的一个模型；不同类别拥有不同参数组） */
export type ModelConfig = {
  id: string
  /** 模型 ID（请求时使用的标识，如 Qwen3.5） */
  modelId: string
  /** 模型类别 */
  category: ModelCategory
  enabled: boolean
  /** 展示角标 */
  tag?: "旗舰" | "最新"
  /** —— 生成类（LLM/VLM）参数 —— */
  /** 上下文窗口（tokens） */
  contextWindow?: number
  /** 最大输出 Token */
  maxOutput?: number
  /** 输入类型（OCR 为 image/pdf；Embedding/Reranker 不涉及） */
  inputTypes?: ModelInputType[]
  capabilities?: ModelCapability[]
  /** 可选推理等级（从低到高；顺序即强度，最后一项是默认最高档） */
  reasoningLevels?: string[]
  /** 推理参数映射表达式（受限 CEL 子集，变量 reasoningLevel，返回请求体 JSON 对象） */
  reasoningMap?: string
  /** 保存时逐档展开的请求体 JSON（派生字段；后端按档位直接消费，前端保存时重建） */
  reasoningMaps?: Record<string, string>
  /** —— OCR 参数 —— */
  /** 支持的识别语言 */
  ocrLanguages?: OcrLanguage[]
  /** —— Embedding 参数 —— */
  /** 向量化模态 */
  embeddingModality?: EmbeddingModality
  /** 向量维度 */
  dimensions?: number
  /** —— Embedding / Reranker 参数 —— */
  /** 单条输入的最大 token 数 */
  maxInput?: number
  /** 单次批量处理的输入条数上限 */
  maxBatch?: number
  /**
   * —— Reranker ——
   * 重排后保留的条数（Top N）不是模型参数：由调用方的业务逻辑在请求时传入。
   */
}

/** 模型供应商（含其模型列表；持久化于 SQLite providers 表） */
export type Provider = {
  id: string
  name: string
  /** 品牌点标色 */
  color: string
  enabled: boolean
  /** 接入配置（托管/本地服务可留空 baseUrl） */
  baseUrl?: string
  apiFormat?: ApiFormat
  apiKey?: string
  models: ModelConfig[]
}

/** Composer（会话输入区）的组合状态 */
export type ComposerState = {
  projectId: string | null
  /** 权限模式 */
  mode: ModeId
  /** 计划模式（独立开关，可与权限模式并存） */
  plan: boolean
  /** 供应商 id */
  providerId: string | null
  /** 模型配置 id */
  modelId: string | null
  /** 思考强度（取所选模型 reasoningLevels 中的原文档位；空串 = 该模型未配置档位） */
  thinking: string
}

/** 上下文用量（Composer 环形进度；used 优先取最近一轮真实 usage，否则估算并标 approx） */
export type ContextUsageInfo = {
  used: number
  approx: boolean
  total: number
  /** 对话消息本身的 tokens（估算值；用于明细展示） */
  messageTokens: number
  /** 上下文构成分解（B-20；锚点轮的真实请求分类 + 尾随消息，缺省 = 旧会话） */
  breakdown?: ContextBreakdownItem[]
}

/* ============ 扩展（设置页：技能 / 工具） ============ */

/** 技能来源：本地上传 SKILL.md / 本地上传 zip 包（技能广场已下线；存量 "hub" 数据在 UI 兜底为「导入技能」） */
export type SkillSource = "local-md" | "local-zip"

/** 已安装技能（Agent Skills；SKILL.md 为唯一事实来源） */
export type Skill = {
  id: string
  name: string
  description: string
  source: SkillSource
  /** SKILL.md 原文（本地 .md 上传 / zip 技能包解压时保存） */
  content?: string
  /** 本地 zip 包的原始文件名（导入时后端已解出 SKILL.md，存于 content） */
  fileName?: string
  /** zip 技能包落盘文件数（A-28：scripts / references 全量解包到 data/skills/<id>/） */
  attachments?: number
  enabled: boolean
  installedAt: number
}

/** MCP 传输方式 */
export type McpTransport = "stdio" | "sse" | "http"

/** MCP 工具（同步后展示在卡片与详情中；inputSchema 为服务器声明的 JSON Schema） */
export type McpToolMeta = {
  name: string
  description: string
  /** 入参摘要（`名称: 类型` 形式，由 inputSchema.properties 推导展示） */
  params: string[]
  /** 原始 JSON Schema（后端落库与 agent 工具面使用） */
  inputSchema?: Record<string, unknown>
  /** 服务器声明 annotations.readOnlyHint（低风险、计划模式可用） */
  readOnly?: boolean
}

/** 外部 MCP 服务器的接入配置（接入后连接并同步其工具列表；A-01 真实握手） */
export type McpServer = {
  id: string
  name: string
  transport: McpTransport
  /** stdio：可执行文件（单 token，参数放 args） */
  command?: string
  /** stdio：命令参数 */
  args?: string[]
  /** stdio：附加环境变量 */
  env?: Record<string, string>
  /** sse / http：端点 URL */
  url?: string
  enabled: boolean
  /** 最近一次同步到的工具列表 */
  tools: McpToolMeta[]
  syncedAt?: number
}

/** 服务器连接目标的展示串（卡片与详情共用） */
export function mcpServerTarget(server: {
  transport: McpTransport
  command?: string
  args?: string[]
  url?: string
}): string {
  if (server.transport === "stdio") {
    return [server.command ?? "", ...(server.args ?? [])].filter(Boolean).join(" ")
  }
  return server.url ?? ""
}

/** 从外部 MCP 配置中解析出的一条待接入信息（结构化，不再拍平命令行） */
export type McpImportEntry = {
  name: string
  transport: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
}

/** 外部 MCP 配置（mcpServers JSON）的解析结果 */
export type McpImportResult =
  | { ok: true; entries: McpImportEntry[]; /** 缺少启动命令或服务地址而跳过的条目数 */ skipped: number }
  | { ok: false; error: string }

/* ============ 联网（A-29：抓取 + 原生多引擎搜索） ============ */

/** 设置 → 联网 的持久化配置（kv 键 fangcun-web-tools，后端轮首现读）。
 *  v2 结构：旧版无 version 的配置在前后端都一次性迁移为关闭（旧默认 true
 *  是面板自动落库的，不代表用户选择）。引擎缺失时按目录的 defaultOn 回落。 */
export type WebToolsSettings = {
  version: 2
  /** 总开关（默认关闭）：关闭则 web_fetch / web_search 都从工具面移除 */
  enabled: boolean
  /** 引擎 id → 显式开关；未出现的 id 用引擎目录的 defaultOn */
  engines: Record<string, boolean>
}

export const WEB_TOOLS_VERSION = 2 as const

export const DEFAULT_WEB_TOOLS_SETTINGS: WebToolsSettings = {
  version: WEB_TOOLS_VERSION,
  enabled: false,
  engines: {},
}

export type WebEngineGroup = "cn" | "global" | "vertical"
export type WebEngineAntibot = "low" | "medium" | "high"
export type WebEngineAccess = "direct" | "intl"

/** 引擎可维护（增删改查）的存储（kv 键 fangcun-web-engine-store，后端轮首现读）：
 *  内置引擎可编辑（字段级补丁，未覆盖字段以出厂表为基准）与物理删除；
 *  自定义引擎固定锚点兜底解析 + GET 抓取，恢复出厂 = 清空本存储。 */
export type WebEngineStore = {
  version: 1
  /** 已物理删除的内置引擎 id */
  deleted: string[]
  /** 内置引擎编辑补丁（id → 字段补丁） */
  overrides: Record<string, WebEnginePatch>
  /** 自定义引擎（id 强制 custom- 前缀，上限 20） */
  custom: WebCustomEngine[]
}

export const WEB_ENGINE_STORE_VERSION = 1 as const

/** 自定义引擎数量上限（后端 parse 同口径截断） */
export const MAX_CUSTOM_WEB_ENGINES = 20

export const DEFAULT_WEB_ENGINE_STORE: WebEngineStore = {
  version: WEB_ENGINE_STORE_VERSION,
  deleted: [],
  overrides: {},
  custom: [],
}

/** 内置引擎编辑补丁（全字段可选） */
export type WebEnginePatch = {
  name?: string
  group?: WebEngineGroup
  url?: string
  note?: string
  access?: WebEngineAccess
  defaultOn?: boolean
}

/** 用户自定义引擎定义 */
export type WebCustomEngine = {
  /** custom- 前缀 + 小写字母 / 数字 / 连字符 */
  id: string
  name: string
  group: WebEngineGroup
  /** https GET 搜索页模板，{q} 恰好一个且在查询串 */
  url: string
  note: string
  access: WebEngineAccess
  defaultOn: boolean
  createdAt: string
}

/** 后端引擎目录（IPC web_engines）：出厂表 + 用户维护存储的合并结果，
 *  设置页分组清单的唯一显示数据源；url 供编辑回填，custom 供徽章与操作 */
export type WebEngineInfo = {
  id: string
  name: string
  group: WebEngineGroup
  url: string
  note: string
  antibot: WebEngineAntibot
  access: WebEngineAccess
  defaultOn: boolean
  custom: boolean
}

/** 引擎 URL 模板校验（与后端 validate_engine_url 同口径）：
 *  https、恰好一个 {q} 且在查询串、无凭据、host 非字面 IP / localhost、长度上限。 */
export function validateWebEngineUrl(raw: string): string | null {
  const value = raw.trim()
  if (!value) return "URL 模板不能为空"
  if (value.length > 2000) return "URL 过长（上限 2000 字符）"
  const qIndex = value.indexOf("{q}")
  if (qIndex < 0) return "URL 模板必须包含 {q} 查询占位符"
  if (value.indexOf("{q}", qIndex + 1) >= 0) return "URL 模板只能包含一个 {q} 查询占位符"
  const qMark = value.indexOf("?")
  if (qMark >= 0 && value.slice(0, qMark).includes("{q}")) {
    return "{q} 必须放在查询串（? 之后），路径需保持静态"
  }
  if (qMark < 0) return "{q} 必须放在查询串（URL 需带 ? 查询参数）"
  let parsed: URL
  try {
    parsed = new URL(value.slice(0, qMark))
  } catch {
    return "URL 无法解析，请检查格式"
  }
  if (parsed.protocol !== "https:") return "URL 必须是 https 地址"
  if (parsed.username || parsed.password) return "URL 不支持带用户名 / 密码的地址"
  const host = parsed.hostname.toLowerCase()
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return "不支持 localhost / 内网主机名"
  }
  if (/^\[[0-9a-f:]+\]$/.test(host) || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return "URL 主机必须是公网域名"
  }
  if (!host.includes(".")) return "无效主机名（缺少域名后缀）"
  return null
}

/** 校验用户提交的自定义引擎字段；返回错误文案即拒绝入库（后端同口径终审） */
export function validateWebCustomEngine(
  id: string,
  name: string,
  url: string,
  note: string,
): string | null {
  if (!id.startsWith("custom-") || !/^custom-[a-z0-9-]+$/.test(id) || id.length > 64) {
    return "引擎 id 必须以 custom- 开头且只含小写字母 / 数字 / 连字符"
  }
  const trimmedName = name.trim()
  if (!trimmedName) return "引擎名称不能为空"
  if (trimmedName.length > 60) return "引擎名称过长（上限 60 字符）"
  const urlError = validateWebEngineUrl(url)
  if (urlError) return urlError
  if (note.trim().length > 120) return "备注过长（上限 120 字符）"
  return null
}


/* ============ 知识大脑（知识库 / 知识文档 / 切片策略 / 召回策略） ============ */

/** 上下文卡模式（宽严等级 off < shadow < on）：全局配置与知识库覆盖共用 */
export type ContextMode = "off" | "shadow" | "on"

/** 知识库：关联若干知识文档的逻辑集合，绑定一个召回策略；一个文档可被多个知识库关联 */
export type KnowledgeBase = {
  id: string
  name: string
  desc: string
  /** 绑定的召回策略 id（未绑定为 null） */
  recallPolicyId: string | null
  /** 关联的文档 id */
  docIds: string[]
  /** 关联的文件夹 id：文件夹内（含子文件夹）的全部文档均属于该知识库 */
  folderIds: string[]
  /** 索引增强模式覆盖（缺省 = 跟随全局；多库归属取最宽松者） */
  contextMode?: ContextMode
  createdAt: number
}

/** 父切片（分段）最大 tokens 的可选档位 */
export const PARENT_CHUNK_SIZES = [512, 1024, 2048, 4096, 8192] as const

/** 子切片（分块）最大 tokens 的可选档位 */
export const CHILD_CHUNK_SIZES = [128, 256, 512] as const

export type ParentChunkSize = (typeof PARENT_CHUNK_SIZES)[number]

export type ChildChunkSize = (typeof CHILD_CHUNK_SIZES)[number]

/** 切片策略：父子切片（父切片保持语义完整，子切片保证检索精确） */
export type ChunkPolicy = {
  id: string
  name: string
  desc: string
  /** 父切片（分段）最大 tokens：尽量保持语义完整 */
  parentMaxTokens: ParentChunkSize
  /** 子切片（分块）最大 tokens：足够小，使语义检索更精确 */
  childMaxTokens: ChildChunkSize
  /** 向量化使用的 Embedding 模型（模型配置 id；未选择为 null） */
  embeddingModelId: string | null
  createdAt: number
}

/** 召回策略：向量召回 + 可选的重排。重排后保留的条数（Top N）由调用方的业务逻辑传入，不属于策略配置 */
export type RecallPolicy = {
  id: string
  name: string
  desc: string
  /** 向量召回条数 */
  topK: number
  /** 重排使用的 Reranker 模型（模型配置 id；未选择则不重排，直接按向量相似度排序） */
  rerankerModelId: string | null
  /** 相关性红线：有效查询词覆盖率门槛（0~1；缺省 = 后端代码常量 0.25） */
  coverageFloor?: number
  /** 相关性红线：旧口径（标题 + 正文嵌入）余弦门槛（缺省 = 0.5） */
  vectorFloor?: number
  /** 相关性红线：卡片口径（文档名 + 卡片 + 正文嵌入）余弦门槛（缺省 = 0.5） */
  vectorFloorCard?: number
  createdAt: number
}

/** 知识文档的文件类型 */
export type DocFileType = "pdf" | "md" | "docx" | "xlsx" | "pptx" | "txt" | "html" | "image" | "file"

/** 文档处理状态 */
export type DocFileStatus = "processing" | "ready" | "failed"

/** 文档处理步骤（与后端 kb::PROCESS_STEPS 一一对应，顺序即执行顺序） */
export type DocProcessStepId = "prepare" | "extract" | "chunk" | "index" | "embed" | "finish"

/** 处理步骤的展示元数据（步骤条 / 进度弹窗文案） */
export const DOC_PROCESS_STEPS: { id: DocProcessStepId; label: string; desc: string }[] = [
  { id: "prepare", label: "准备", desc: "创建/定位文档记录，绑定切片策略" },
  { id: "extract", label: "解析", desc: "读取文件并提取正文；图片与扫描 PDF 交视觉模型逐页转写" },
  { id: "chunk", label: "切片", desc: "按标题分段并装箱为分段与分片" },
  { id: "index", label: "索引", desc: "分段/分片落库并更新全文索引" },
  { id: "embed", label: "向量化", desc: "按切片策略绑定的 Embedding 模型生成向量" },
  { id: "finish", label: "完成", desc: "写入并标记文档就绪" },
]

/** 步骤状态 */
export type DocProcessStepStatus = "pending" | "running" | "done" | "failed" | "skipped"

/** 单个步骤节点的运行状态（前端实时进度展示） */
export type DocProcessStepState = {
  step: DocProcessStepId
  status: DocProcessStepStatus
  detail?: string
}

/** 后端经 Channel 推送的步骤事件（与 kb::ProcessStepEvent 对齐） */
export type DocProcessEvent = {
  docId: string
  step: DocProcessStepId
  status: Exclude<DocProcessStepStatus, "pending">
  detail?: string
  /** 仅 finish 步骤携带：文档最终状态 */
  docStatus?: DocFileStatus
  /** 仅 finish 步骤携带：切片数 */
  chunkCount?: number
  /** 仅首次导入的 prepare 步骤携带：文档节点记录（卡片立即出现） */
  docNode?: DocFile
}

/** 单步执行记录（与 kb::RunStepRecord 对齐；时间均为毫秒时间戳） */
export type DocRunStepRecord = {
  step: DocProcessStepId
  status: Exclude<DocProcessStepStatus, "pending">
  detail?: string
  startedAt?: number
  endedAt?: number
  durationMs?: number
}

/** 一轮处理运行（导入 / 重新处理各计一轮；与 kb::ProcessRun 对齐，doc_process_runs 持久化） */
export type DocProcessRun = {
  id: string
  docId: string
  /** import / reprocess */
  kind: "import" | "reprocess"
  /** 本轮起点步骤 */
  fromStep: DocProcessStepId
  /** running（进行中）/ success / failed */
  status: "running" | "success" | "failed"
  startedAt: number
  endedAt?: number
  steps: DocRunStepRecord[]
}

/** 知识文档树的虚拟根目录（文件夹与文档的 parentId 可为此值） */
export const DOC_ROOT = "root"

/** 知识文档（文件）：位于根目录或某个文件夹下；与知识库是多对多关联 */
export type DocFile = {
  kind: "file"
  id: string
  name: string
  type: DocFileType
  /** 文件大小（字节） */
  size: number
  /** 所在位置：DOC_ROOT 或所在文件夹 id */
  parentId: string
  /** 导入时绑定的切片策略 id */
  chunkPolicyId: string
  status: DocFileStatus
  /** 切片数量（处理完成后写入） */
  chunkCount?: number
  createdAt: number
}

/** 知识文档树中的文件夹（可嵌套） */
export type DocFolder = {
  kind: "folder"
  id: string
  name: string
  /** 所在位置：DOC_ROOT 或上级文件夹 id */
  parentId: string
  createdAt: number
}

export type DocNode = DocFile | DocFolder

/** 知识文档分段（父子切片的父级）：检索命中子切片后注入模型上下文的是分段全文 */
export type DocSegment = {
  id: string
  /** 所属文档 id */
  docId: string
  /** 文档内序号（从 1 开始） */
  seq: number
  /** 分段标题（章节名，超长章节的续段带「（续 N）」） */
  title: string
  /** 分段全文（Markdown） */
  content: string
  /** 分段 tokens */
  tokens: number
  /** 是否启用：停用后其下全部子切片退出知识库召回（解析完成时初始为启用） */
  enabled: boolean
}

/** 知识文档切片：文档解析父子切片后的检索单元（子切片） */
export type DocChunk = {
  id: string
  /** 所属文档 id */
  docId: string
  /** 文档内序号（从 1 开始） */
  seq: number
  /** 切片标题（取章节路径或首行摘要） */
  title: string
  /** 切片内容（Markdown） */
  content: string
  /** 切片 tokens */
  tokens: number
  /** 是否启用：停用后不参与知识库召回（解析完成时初始为启用） */
  enabled: boolean
  /** 所属分段 id；分段功能上线前的旧数据为 null（注入回退子切片自身） */
  segmentId?: string | null
}

/** 知识文档内嵌图片状态（`doc_images_list`；设置 → 知识文档 → 文档详情「图片」页签）。
 *  只读元数据，不含字节与解读全文；渲染原图走 `kbimg:` / `doc_image_raw` */
export type DocImageSummary = {
  /** doc_images.id（落盘文件名，自带扩展名） */
  id: string
  /** 抽取时记录的原始图片说明 */
  alt: string
  mime: string
  byteSize: number
  width?: number
  height?: number
  /** 文档内首次出现顺序（1 起） */
  seq: number
  /** PDF 页码 / PPTX 页序 / XLSX sheet 序（DOCX / MD / HTML 缺省） */
  pageNo?: number
  /** 0 未解读 / 1 成功 / 2 失败 */
  status: number
  /** 解读采用的模型：`vlm=<model>;ocr=<model>`（未解读为空串） */
  engine: string
  /** 最近一次失败 / 跳过原因 */
  error?: string
  /** 解读估算 token */
  tokens: number
}

/** 知识文档处理所用的模型与图片选项（模型配置 id；null 表示未设置）。
 *  后端按缺字段取默认（kb.rs DocImageConfig），旧配置装载时经 kb-store 归一化补齐 */
export type DocModelSettings = {
  /** 内容整理与清洗（可选 LLM 或 VLM） */
  llmModelId: string | null
  /** 图片理解（VLM） */
  vlmModelId: string | null
  /** 图片文字识别（OCR） */
  ocrModelId: string | null
  /** 图片解读开关：关闭后不抽取文档内嵌图片；不影响扫描 PDF / 纯图片整页转写（图片处理阶段 0） */
  imageEnabled: boolean
  /** 每文档最多抽取 / 落盘的图片数（1–200，默认 40） */
  imageMaxPerDoc: number
  /** 图片最小边长 px（32–1024，默认 120；小于该值视为图标跳过） */
  imageMinSide: number
}

/* ============ 数据备份与配置审计（A-25） ============ */

/** 备份快照来源：启动 / 手动 / 恢复前留档 / 空覆盖留档（项目 / 供应商）/ 其它 */
export type BackupKind =
  | "startup"
  | "manual"
  | "pre-restore"
  | "projects-empty"
  | "providers-empty"
  | "other"

/** data/backups 下的一份数据库快照（仅 SQLite 数据库，不含 docs / attachments / skills 文件） */
export type BackupEntry = {
  name: string
  kind: BackupKind
  /** 文件修改时间（毫秒时间戳） */
  createdAt: number
  /** 字节数 */
  size: number
}

export type BackupOverview = {
  /** 备份目录绝对路径 */
  dir: string
  /** 时间倒序 */
  entries: BackupEntry[]
}

/** 配置变更审计分类：供应商 / 模型 / 数据守护 / 备份操作 */
export type ConfigAuditCategory = "provider" | "model" | "guard" | "backup"

/** 配置变更审计动作（恢复失败用 restore_failed） */
export type ConfigAuditAction =
  | "create"
  | "delete"
  | "update"
  | "blocked"
  | "protect"
  | "snapshot"
  | "restore"
  | "restore_failed"

/** 一条配置变更记录（供应商 / 模型改动、空覆盖拦截、备份恢复） */
export type ConfigAuditEntry = {
  id: number
  /** 毫秒时间戳 */
  at: number
  category: ConfigAuditCategory
  action: ConfigAuditAction
  /** 供应商名或「供应商 / 模型」展示名 */
  target: string
  /** 中文说明（字段级变更摘要，API Key 只含末四位） */
  detail: string
}
