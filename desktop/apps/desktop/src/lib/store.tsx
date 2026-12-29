import * as React from "react"

import { nextId } from "./local-store"
import { appendBootLog } from "./boot-log"
import type { DocLocateTarget } from "./kb-locate"
import { defaultComposer } from "./mock"
import {
  defaultReasoningLevel,
  normalizeModelReasoning,
  normalizeReasoningLevel,
} from "./model-reasoning"
import { shouldMarkUnread } from "./session-unread"
import {
  attachDelete,
  dbDeleteSession,
  dbLoadAll,
  dbSaveProjects,
  dbSaveProviders,
  dbSaveSessions,
  kvSet,
  sessionFork,
} from "./tauri"

import {
  defaultInputTypes,
  isGenerativeModel,
  type ChatMessage,
  type ComposerState,
  type ModelConfig,
  type Project,
  type Provider,
  type QueuedInput,
  type Session,
  type SessionStatus,
} from "./types"

/** 收集消息里引用的附件 id（A-05：删除会话后清理附件库；后端对仍有引用者跳过） */
export function collectAttachIds(messages: ChatMessage[]): string[] {
  const ids = new Set<string>()
  for (const message of messages) {
    for (const ref of message.contextRefs ?? []) {
      if (ref.kind === "attach" && ref.id) {
        ids.add(ref.id)
      }
    }
  }
  return Array.from(ids)
}

/**
 * fork 标题（对标 ZCode `builders.ts::buildForkedSessionInput`）：只递增末尾 `(N)`，
 * 无编号则追加 `(2)`（父标题保持不变，连续 fork 不堆叠前缀）。
 * 方寸阁会话标题按 24 字展示，超长时截断正文并保留编号后缀。
 */
function forkedTitle(title: string): string {
  const next = title.replace(/(?:\((\d+)\))?$/, (_suffix, number: string | undefined) =>
    `(${Number(number ?? 1) + 1})`
  )
  if (next.length <= 24) {
    return next
  }
  const suffix = next.match(/\(\d+\)$/)?.[0] ?? ""
  return `${next.slice(0, Math.max(0, 24 - suffix.length))}${suffix}`
}

/** Composer 全局默认的持久化键（kv 表） */
const COMPOSER_KEY = "fangcun-composer"
/** 窄窗口断点：低于该宽度侧栏自动折叠、展开以悬浮抽屉呈现（store 初始化与工作台共用） */
export const NARROW_QUERY = "(max-width: 1023px)"
/** 侧栏折叠偏好的持久化键（localStorage，与主题 / 缩放同类：同步读取、低频直写） */
const SIDEBAR_KEY = "fangcun-sidebar"
/** 持久化写盘的 debounce 窗口（ms） */
const SAVE_DEBOUNCE_MS = 400

/* ============ 启动装载（模块级，Provider 挂载前完成） ============ */

type BootData = {
  projects: Project[]
  sessions: Session[]
  providers: Provider[]
  composer: Partial<ComposerState> | null
}

let bootData: BootData | null = null

/**
 * 从后端装载持久化状态（App 在挂载 Provider 前调用）。
 * 初始状态不播种任何出厂数据：供应商 / 模型 / 项目 / 会话为空，由用户自行配置。
 * 原型的演示会话 / 项目 / 文档 / 供应商预设都不进入桌面端——正式版从真实数据起步。
 */
export async function bootWorkbench(): Promise<void> {
  const payload = await dbLoadAll().catch(async (error) => {
    await appendBootLog("db_load_all.failed", String(error))
    throw error
  })
  // 诊断面包屑不在关键路径上等：它内部是串行的 kv_get + kv_set，
  // 挡住 onBooted 会直接推迟工作台首帧
  void appendBootLog("db_load_all.ok", { providers: payload.providers?.length })
  bootData = {
    projects: (payload.projects as Project[]) ?? [],
    sessions: ((payload.sessions as Session[]) ?? []).map(normalizeSession),
    providers: ((payload.providers as Provider[]) ?? []).map(normalizeProvider),
    composer:
      payload.composer && typeof payload.composer === "object"
        ? (payload.composer as Partial<ComposerState>)
        : null,
  }
}

/** 幂等启动：React StrictMode 在 dev 下会把 BootGate 的 effect 跑两遍，
 *  没有这层缓存时 db_load_all（全量会话 + 消息）会重复执行一次。 */
let bootWorkbenchPromise: Promise<void> | null = null

export function bootWorkbenchOnce(): Promise<void> {
  bootWorkbenchPromise ??= bootWorkbench()
  return bootWorkbenchPromise
}

/** 兼容旧版本持久化数据：剥离已废弃字段，为缺失的类别字段补默认值 */
function normalizeProvider(raw: Provider): Provider {
  const legacy = raw as Provider & { kind?: unknown; group?: unknown }
  return {
    id: legacy.id,
    name: legacy.name ?? "供应商",
    color: legacy.color ?? "var(--brand)",
    enabled: legacy.enabled ?? true,
    baseUrl: legacy.baseUrl,
    apiFormat: legacy.apiFormat,
    apiKey: legacy.apiKey,
    models: (legacy.models ?? []).map((model) => {
      const partial = model as Partial<ModelConfig> & Record<string, unknown>
      // 旧版推理字段一次性迁移（每档映射 / 单模板 / 思考模板）：
      // 新口径是「档位表 + 表达式 + 保存时展开结果」，迁移后不再保留旧字段。
      const clean: Record<string, unknown> = { ...partial }
      delete clean.reasoningLevelMappings
      delete clean.reasoningMapping
      delete clean.reasoningMap
      delete clean.reasoningMaps
      delete clean.thinkingTemplate
      return {
        ...clean,
        category: partial.category ?? "llm",
        inputTypes: defaultInputTypes(partial.category ?? "llm", partial.inputTypes),
        capabilities: partial.capabilities ?? [],
        ...normalizeModelReasoning(partial),
      } as ModelConfig
    }),
  }
}

/**
 * 会话运行态由消息推导：仍有等待首包 / 流式生成中的消息才视为运行中。
 * B-07：本会话还有运行中 / parked 的子代理时同样算「工作中」——主会话在等待
 * 子代理结果的过程仍处于工作状态（侧栏呼吸点继续呼吸），即使父轮已经结束。
 */
function deriveSessionStatus(messages: ChatMessage[]): SessionStatus {
  return messages.some(
    (message) =>
      message.status === "pending" ||
      message.status === "streaming" ||
      message.subagent?.status === "running" ||
      message.subagent?.status === "parked"
  )
    ? "running"
    : "idle"
}

/** 排队输入的形状归一（B-04）：丢弃非法项、guide 等待态在刷新后按 queue 处理
 * （页面刷新时没有可注入的进行中轮次），最多保留 20 条防止异常数据拖慢镜像。 */
function normalizeQueue(raw: unknown): QueuedInput[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined
  }
  const items = raw
    .filter(
      (item): item is QueuedInput =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as QueuedInput).id === "string" &&
        typeof (item as QueuedInput).text === "string"
    )
    .slice(0, 20)
    .map((item) => ({
      ...item,
      refs: Array.isArray(item.refs) ? item.refs : [],
      createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
      mode: "queue" as const,
    }))
  return items.length > 0 ? items : undefined
}

/** 兼容旧版本会话数据：补齐 messages 数组、中断的生成态归为错误，并按消息重算运行态。
 * autoStart 强制归为 false：持久化数据里的待自动首轮不跨页面刷新重发。 */
function normalizeSession(raw: Session): Session {
  const messages = (Array.isArray(raw.messages) ? raw.messages : []).map((message) => {
    // 子代理注册表只存在于后端内存（B-07）：重启后运行态子代理不可能恢复，
    // 归为已停止——否则消息卡会永远停在「运行中」
    if (
      message.subagent &&
      (message.subagent.status === "running" || message.subagent.status === "parked")
    ) {
      return {
        ...message,
        status: "done" as const,
        subagent: {
          ...message.subagent,
          status: "cancelled" as const,
          error: "应用重启，子代理已中断（需要时重新启动）",
        },
      }
    }
    return {
      ...message,
      status:
        message.status === "streaming" || message.status === "pending"
          ? ("error" as const)
          : message.status,
      ...(message.status === "streaming" || message.status === "pending"
        ? { error: "生成被中断（页面刷新）" }
        : {}),
    }
  })
  const {
    queue: rawQueue,
    titleSource: rawTitleSource,
    pinned: rawPinned,
    archived: rawArchived,
    unreadAt: rawUnreadAt,
    ...rest
  } = raw
  const queue = normalizeQueue(rawQueue)
  // 标题来源（B-12）：旧数据没有该字段 → 视为首条消息截断（可被模型标题覆盖）；
  // 非法值一并丢弃，避免持久化脏数据让自动标题永久失效。
  const titleSource =
    rawTitleSource === "first_input" ||
    rawTitleSource === "generated" ||
    rawTitleSource === "custom"
      ? rawTitleSource
      : undefined
  // 列表组织态（B-17）：只认显式 true / 正数时间戳，丢弃旧数据或手工编辑产生的脏值。
  const pinned = rawPinned === true ? true : undefined
  const archived = rawArchived === true ? true : undefined
  const unreadAt =
    typeof rawUnreadAt === "number" && rawUnreadAt > 0
      ? rawUnreadAt
      : undefined
  return {
    ...rest,
    messages,
    ...(titleSource ? { titleSource } : {}),
    ...(pinned ? { pinned } : {}),
    ...(archived ? { archived } : {}),
    ...(unreadAt ? { unreadAt } : {}),
    status: deriveSessionStatus(messages),
    autoStart: false,
    ...(queue ? { queue } : {}),
  }
}

/** 流式生成期间消息逐 token 更新，全量写盘会造成可感知开销：
 * 仅落「脏」会话（有变更的），后端按 upsert + 差异删除同步消息 */
const dirtySessionIds = new Set<string>()

function markSessionDirty(id: string) {
  dirtySessionIds.add(id)
}

/** 全局 composer 偏好的同步快照：boot 装载，持久化 effect 保存时同步更新
 * （桌面端 kv 为异步，由快照提供同步读取口） */
let composerPrefsSnapshot: Partial<ComposerState> | null = null

/**
 * 读取 Composer 全局默认（主页 / 新会话的初始配置：模式 / 计划 / 模型选择）；
 * 无有效数据时回退出厂默认。会话页内的改动属于该会话自己（会话级隔离），不回写这里。
 */
export function loadComposerPrefs(): Pick<ComposerState, "mode" | "plan"> &
  Partial<Pick<ComposerState, "providerId" | "modelId" | "thinking">> {
  const stored = composerPrefsSnapshot
  if (stored) {
    const mode = stored.mode
    const modelId = typeof stored.modelId === "string" ? stored.modelId : null
    return {
      mode: mode === "confirm" || mode === "auto" || mode === "full" ? mode : "confirm",
      plan: typeof stored.plan === "boolean" ? stored.plan : false,
      ...(modelId
        ? {
            providerId:
              typeof stored.providerId === "string" ? stored.providerId : null,
            modelId,
            thinking: typeof stored.thinking === "string" ? stored.thinking : "",
          }
        : {}),
    }
  }
  return { mode: "confirm", plan: false }
}

type WorkbenchState = {
  projects: Project[]
  sessions: Session[]
  /** 模型供应商（含模型列表；持久化于 SQLite） */
  providers: Provider[]
  composer: ComposerState
  /** 侧栏当前选中的任务 */
  selectedSessionId: string | null
  /** 请求直达的设置分区（非空时工作台切入设置页；进入后可清除） */
  settingsSection: SettingsSectionId | null
  /** 设置页直达请求计数：每次 openSettings 自增（同分区重复请求也要触发
   *  设置页重挂载——页内导航只改局部 active，不比对该计数就会「点了没反应」） */
  settingsRequest: number
  /** 侧栏折叠态：顶栏 logo 折叠钮 / Ctrl+B / 窄窗自动折叠共用入口（持久化于 fangcun-sidebar） */
  sidebarCollapsed: boolean
  /** 新建任务请求信号（顶栏入口触发自增计数，工作台消费后进入草稿态） */
  newTaskRequest: number
  /** 「查看源文件夹」请求信号（侧栏入口发出；会话中由 ChatView 开自己抽屉的
   *  files 页签，主页由工作台开右侧抽屉——seq 自增支持同项目重复请求触发） */
  filesRequest: { projectId: string; seq: number } | null
  /** 「在切片中定位」请求信号（证据卡 / 检索调试面板发出；知识文档面板消费后
   *  打开文档抽屉的切片页签并定位到目标分片） */
  docLocateRequest: (DocLocateTarget & { seq: number }) | null
  /** 「去配置模型」请求计数：索引发启面板的模型未配置指引发出，知识文档面板
   *  消费后打开「模型设置」弹窗（计数而非布尔，便于重复请求） */
  docsModelsRequest: number
}

type WorkbenchActions = {
  createProject: (input: Omit<Project, "id">) => Project
  updateProject: (id: string, patch: Partial<Omit<Project, "id">>) => void
  deleteProject: (id: string) => void
  /** 创建会话（可携带第一条消息，由 Composer 发送时调用） */
  createSession: (input: {
    title: string
    projectId: string | null
    firstMessage?: ChatMessage
    /** 主页发送时置位：进入会话页后自动发起首轮生成（启动后清除） */
    autoStart?: boolean
    /** 后台创建（B-24 定时任务）：不切换侧栏当前选中会话 */
    select?: boolean
    /** 标题来源覆盖：定时任务用 custom，避免 B-12 自动标题覆盖任务名 */
    titleSource?: "first_input" | "custom"
    /** 显式会话配置（定时任务）：缺省沿用 composer 快照 */
    config?: {
      modelId?: string | null
      thinking?: string
      mode?: ComposerState["mode"]
      plan?: boolean
    }
  }) => Session
  deleteSession: (id: string) => void
  /**
   * 会话 fork（B-05，对标 ZCode stable fork）：把给定消息前缀克隆为新会话，
   * 每条消息重新生成 id；后端复制会话私有 scratch，不复制检查点、不碰项目工作区。
   * 失败抛错且不产生半成品会话。
   */
  forkSession: (input: {
    sourceSessionId: string
    messages: ChatMessage[]
    title: string
  }) => Promise<Session>
  /** 回退（B-05）：整轮及之后的消息被移除，替换为 keptMessages 并清空排队输入 */
  rewindSession: (sessionId: string, keptMessages: ChatMessage[]) => void
  selectSession: (id: string | null) => void
  setComposer: (patch: Partial<ComposerState>) => void
  /** 清除会话的待自动首轮标记（首轮启动后调用） */
  clearAutoStart: (sessionId: string) => void
  /** 向会话追加一条消息 */
  appendMessage: (sessionId: string, message: ChatMessage) => void
  /** 更新会话内一条消息（流式内容 / 状态 / 统计） */
  updateMessage: (sessionId: string, messageId: string, patch: Partial<ChatMessage>) => void
  /** 批量删除会话内消息（按轮删除 / 批量多轮删除） */
  deleteMessages: (sessionId: string, messageIds: string[]) => void
  /** 整体替换会话消息（上下文压缩：摘要置顶 + 保留最近轮次） */
  replaceMessages: (sessionId: string, messages: ChatMessage[]) => void
  /**
   * 应用一次压缩计划（A-04）：移除被压缩消息 + 摘要置首，期间新增的消息保留
   * （摘要请求异步数秒~百秒，全量替换发起时的快照会抹掉用户在等待期间的新轮次）
   */
  applyCompaction: (
    sessionId: string,
    plan: { summary: ChatMessage; removedIds: string[] }
  ) => void
  /** 读取最新会话快照（B-04 队列泵 / guide 落点：异步轮次结束时不能用渲染闭包快照） */
  getSession: (id: string) => Session | null
  /** 入队一条待执行输入（busy 时的排队发送 / 追加强调） */
  enqueueInput: (sessionId: string, item: QueuedInput) => void
  /** 移出队首 / 指定排队项（出队、guide 已注入、删除、编辑回填） */
  removeQueuedInput: (sessionId: string, id: string) => void
  /** 修改排队项的投递语义（guide 请求失败 / 轮末未注入时降级为 queue） */
  setQueuedInputMode: (sessionId: string, id: string, mode: QueuedInput["mode"]) => void
  /** 记录会话发起对话时使用的模型配置与推理强度（首次生成时写入，供切换 / 刷新后恢复） */
  setSessionModel: (sessionId: string, modelId: string, thinking: string) => void
  /** 写入会话级 Composer 偏好（权限模式 / 计划模式）：模式与模型选择按会话隔离，互不影响 */
  setSessionComposer: (
    sessionId: string,
    patch: Partial<Pick<ComposerState, "mode" | "plan">>
  ) => void
  /** 重命名会话（B-12）：手动标题标记 custom，后续自动标题不再覆盖 */
  renameSession: (sessionId: string, title: string) => void
  /** 应用模型生成的标题（B-12 CAS）：仅首条消息截断来源且首条用户消息未变时写入 */
  applyGeneratedTitle: (sessionId: string, title: string, messageId: string) => void
  /** 编辑首条（唯一）提问后重置标题来源，允许 B-12 按新首条重新生成（custom 保留） */
  resetSessionTitleForEdit: (sessionId: string, title: string) => void
  /** 置顶 / 取消置顶（B-17）：不改 updatedAt；归档会话不可置顶 */
  pinSession: (sessionId: string, pinned: boolean) => void
  /** 归档 / 取消归档（B-17）：运行中禁止归档；归档不清置顶 / 未读 */
  archiveSession: (sessionId: string, archived: boolean) => void
  /** 手动标记未读（B-17）：归档会话 no-op；打开会话时自动清除 */
  markSessionUnread: (sessionId: string) => void
  /** 手动清除未读（菜单「标记为已读」；打开会话走 selectSession 自动清除） */
  markSessionRead: (sessionId: string) => void
  /** 新增自定义供应商并返回其 id */
  addProvider: () => string
  updateProvider: (id: string, patch: Partial<Omit<Provider, "id">>) => void
  removeProvider: (id: string) => void
  addModel: (providerId: string, model: Omit<ModelConfig, "id">) => ModelConfig
  /** 批量添加模型（同步模型弹窗使用） */
  addModels: (providerId: string, models: Omit<ModelConfig, "id">[]) => void
  updateModel: (providerId: string, configId: string, patch: Partial<Omit<ModelConfig, "id">>) => void
  removeModel: (providerId: string, configId: string) => void
  /** 从任意视图直达设置页的指定分区（模型选择 / 附加菜单等入口使用） */
  openSettings: (section: SettingsSectionId) => void
  /** 离开设置页时清除直达请求 */
  closeSettings: () => void
  /** 折叠 / 展开侧栏（写入 localStorage 偏好） */
  setSidebarCollapsed: (collapsed: boolean) => void
  /** 切换侧栏折叠态 */
  toggleSidebar: () => void
  /** 从顶栏入口请求新建任务（newTaskRequest 自增，工作台消费进入草稿态） */
  requestNewTask: () => void
  /** 请求打开「查看源文件夹」右侧边栏（filesRequest 自增；会话中 ChatView
   *  消费开自己抽屉的 files 页签，主页工作台消费开自身抽屉） */
  requestFilesDrawer: (projectId: string) => void
  /** 请求在「知识文档」抽屉里定位到某分段 / 分片（docLocateRequest 自增） */
  requestDocLocate: (target: DocLocateTarget) => void
  /** 消费方处理完定位请求后清除（避免切回分组时重复打开抽屉） */
  clearDocLocate: () => void
  /** 请求打开知识文档的「模型设置」弹窗（索引增强的模型未配置指引） */
  requestDocsModels: () => void
  /** 模型设置弹窗关闭后清除请求 */
  clearDocsModels: () => void
}

const WorkbenchContext = React.createContext<
  (WorkbenchState & WorkbenchActions) | undefined
>(undefined)

/** 设置页分区 id（供 openSettings 从任意视图直达对应分区） */
export type SettingsSectionId =
  | "general"
  | "appearance"
  | "models"
  | "usage"
  | "knowledge-bases"
  | "knowledge-docs"
  | "chunk-policies"
  | "recall-policies"
  | "index-enhance"
  | "retrieval-debug"
  | "skills"
  | "web"
  | "permissions"
  | "automations"
  | "subagents"
  | "session-control"
  | "memory"
  | "about"

export function WorkbenchProvider({ children }: { children: React.ReactNode }) {
  const boot = bootData ?? {
    projects: [],
    sessions: [],
    providers: [],
    composer: null,
  }
  const [projects, setProjects] = React.useState<Project[]>(boot.projects)
  const [sessions, setSessions] = React.useState<Session[]>(boot.sessions)
  const [providers, setProviders] = React.useState<Provider[]>(boot.providers)
  const [selectedSessionId, setSelectedSessionId] =
    React.useState<string | null>(null)
  // 选中态镜像（B-17）：ChatView 卸载后异步轮次仍会回写消息，闭包里的
  // selectedSessionId 可能过期；未读判定必须读最新值（是否正在查看）。
  const selectedSessionIdRef = React.useRef<string | null>(null)
  const setSelected = React.useCallback(
    (next: string | null | ((current: string | null) => string | null)) => {
      // 直接值先同步镜像，避免同一事件里紧随其后的异步轮次回调读到旧选中态；
      // 函数式更新只能在 updater 内拿到最新值（删除会话时用）。
      if (typeof next !== "function") {
        selectedSessionIdRef.current = next
      }
      setSelectedSessionId((current) => {
        const value = typeof next === "function" ? next(current) : next
        selectedSessionIdRef.current = value
        return value
      })
    },
    []
  )
  const [composer, setComposerState] = React.useState<ComposerState>(() => {
    const initial = { ...defaultComposer, ...(boot.composer ?? {}) }
    // 模型引用失效（指向已删除的供应商 / 模型）时回退首个可用生成类模型，
    // 避免无效 id 流入请求与持久化；无可用模型时保持 null（由 UI 引导去设置里配置）
    const usable = (id: string | null) =>
      id !== null &&
      boot.providers.some((provider) =>
        provider.enabled &&
        provider.models.some((model) => model.id === id && model.enabled && isGenerativeModel(model))
      )
    let next: ComposerState
    if (usable(initial.modelId)) {
      const owner = boot.providers.find((provider) =>
        provider.models.some((model) => model.id === initial.modelId)
      )
      const selected = owner?.models.find((model) => model.id === initial.modelId)
      next = {
        ...initial,
        providerId: owner?.id ?? initial.providerId,
        // 旧 localStorage 的 "auto" / 已删除档位统一归一为默认最高档
        thinking: normalizeReasoningLevel(selected?.reasoningLevels, initial.thinking),
      }
    } else {
      const fallbackProvider = boot.providers.find((provider) => provider.enabled) ?? null
      const fallbackModel =
        fallbackProvider?.models.find((model) => model.enabled && isGenerativeModel(model)) ??
        null
      next = {
        ...initial,
        providerId: fallbackProvider?.id ?? null,
        modelId: fallbackModel?.id ?? null,
        thinking: defaultReasoningLevel(fallbackModel?.reasoningLevels),
      }
    }
    composerPrefsSnapshot = next
    return next
  })
  const [settingsSection, setSettingsSection] =
    React.useState<SettingsSectionId | null>(null)
  // 每次直达请求自增：设置页以「分区 + 请求计数」为 key 重挂载，避免
  // 「已经打开过该分区 → 页内切到别的分区 → 再点回去」时状态值相同被 React 跳过
  const [settingsRequest, setSettingsRequest] = React.useState(0)

  // 「在切片中定位」请求信号：证据卡 / 检索调试面板发出，知识文档面板派生消费。
  // 状态先于 closeSettings 声明（离开设置页时清掉未消费的目标）
  const [docLocateRequest, setDocLocateRequest] = React.useState<
    (DocLocateTarget & { seq: number }) | null
  >(null)
  // 「去配置模型」请求：与定位信号同款消费式信号，避免把弹窗状态跨页传递
  const [docsModelsRequest, setDocsModelsRequest] = React.useState(0)

  const openSettings = React.useCallback((section: SettingsSectionId) => {
    setSettingsSection(section)
    setSettingsRequest((current) => current + 1)
  }, [])

  const closeSettings = React.useCallback(() => {
    setSettingsSection(null)
    // 离开设置页时清掉未消费的请求，避免下次进入复用旧目标
    setDocLocateRequest(null)
    setDocsModelsRequest(0)
  }, [])

  // 侧栏折叠态：偏好优先（fangcun-sidebar），无记录时窄窗口进入自动折叠；
  // 折叠变化即写盘（UI 偏好同步键，低频，不占 kv 表）
  const [sidebarCollapsed, setSidebarCollapsedState] = React.useState<boolean>(
    () => {
      const stored = localStorage.getItem(SIDEBAR_KEY)
      if (stored === "0") {
        return false
      }
      if (stored === "1") {
        return true
      }
      return window.matchMedia(NARROW_QUERY).matches
    }
  )
  React.useEffect(() => {
    localStorage.setItem(SIDEBAR_KEY, sidebarCollapsed ? "1" : "0")
  }, [sidebarCollapsed])
  const setSidebarCollapsed = React.useCallback((collapsed: boolean) => {
    setSidebarCollapsedState(collapsed)
  }, [])
  const toggleSidebar = React.useCallback(() => {
    setSidebarCollapsedState((current) => !current)
  }, [])

  // 新建任务请求信号：顶栏「+」与侧栏入口共用工作台既有的 startDraft 链路
  // （计数自增而非回调引用，避免跨 Provider 传递组件内部 ref）
  const [newTaskRequest, setNewTaskRequest] = React.useState(0)
  const requestNewTask = React.useCallback(() => {
    setNewTaskRequest((current) => current + 1)
  }, [])

  // 「查看源文件夹」请求信号：与 newTaskRequest 同款自增模式（seq 保证同项目
  // 重复点击也能触发消费方 effect）
  const [filesRequest, setFilesRequest] = React.useState<{
    projectId: string
    seq: number
  } | null>(null)
  const requestFilesDrawer = React.useCallback((projectId: string) => {
    setFilesRequest((current) => ({ projectId, seq: (current?.seq ?? 0) + 1 }))
  }, [])

  // 「在切片中定位」请求信号：与 filesRequest 同款自增模式（seq 保证同一分片
  // 重复点击也能刷新消费方；状态本身在 settingsSection 旁声明）
  const requestDocLocate = React.useCallback((target: DocLocateTarget) => {
    setDocLocateRequest((current) => ({ ...target, seq: (current?.seq ?? 0) + 1 }))
  }, [])
  const clearDocLocate = React.useCallback(() => setDocLocateRequest(null), [])
  const requestDocsModels = React.useCallback(() => {
    setDocsModelsRequest((current) => current + 1)
  }, [])
  const clearDocsModels = React.useCallback(() => setDocsModelsRequest(0), [])

  const createProject = React.useCallback((input: Omit<Project, "id">) => {
    const project: Project = { ...input, id: nextId("proj") }
    setProjects((current) => [...current, project])
    return project
  }, [])

  const updateProject = React.useCallback(
    (id: string, patch: Partial<Omit<Project, "id">>) => {
      setProjects((current) =>
        current.map((project) =>
          project.id === id ? { ...project, ...patch } : project
        )
      )
    },
    []
  )

  const deleteProject = React.useCallback((id: string) => {
    setProjects((current) => current.filter((project) => project.id !== id))
    // 项目删除后：其下任务转为「不在项目中」，composer 关联同步清空
    setSessions((current) =>
      current.map((session) => {
        if (session.projectId !== id) {
          return session
        }
        markSessionDirty(session.id)
        return { ...session, projectId: null }
      })
    )
    setComposerState((current) =>
      current.projectId === id ? { ...current, projectId: null } : current
    )
  }, [])

  // 创建会话时的 composer 快照源(避免 createSession 依赖 composer 频繁变化):
  // 主页草稿里选好的模式 / 模型随新会话落地,成为该会话自己的配置
  const composerRef = React.useRef(composer)
  React.useEffect(() => {
    composerRef.current = composer
  }, [composer])

  // 会话同步镜像：删除会话时同步读取该会话消息里的附件 id（回调保持稳定引用）
  const sessionsRef = React.useRef(sessions)
  React.useEffect(() => {
    sessionsRef.current = sessions
  }, [sessions])

  const createSession = React.useCallback(
    (input: {
      title: string
      projectId: string | null
      firstMessage?: ChatMessage
      /** 主页发送时置位：进入会话页后自动发起首轮生成（启动后清除） */
      autoStart?: boolean
      /** 后台创建（B-24 定时任务）：不切换侧栏当前选中会话 */
      select?: boolean
      /** 标题来源覆盖：定时任务用 custom，避免 B-12 自动标题覆盖任务名 */
      titleSource?: "first_input" | "custom"
      /** 显式会话配置（定时任务）：缺省沿用 composer 快照 */
      config?: {
        modelId?: string | null
        thinking?: string
        mode?: ComposerState["mode"]
        plan?: boolean
      }
    }) => {
      const fullTitle =
        input.title.length > 24 ? `${input.title.slice(0, 24)}…` : input.title
      const draft = composerRef.current
      const mode = input.config?.mode ?? draft.mode
      const plan = input.config?.plan ?? draft.plan
      const modelId =
        input.config?.modelId !== undefined
          ? input.config.modelId
          : draft.modelId
      // 会话快照同样归一档位：模型编辑后旧草稿不会把失效档位带进新会话
      const selectedModel = providers
        .flatMap((provider) => provider.models)
        .find((model) => model.id === modelId)
      const thinking = normalizeReasoningLevel(
        selectedModel?.reasoningLevels,
        input.config?.thinking ?? draft.thinking
      )
      const session: Session = {
        id: nextId("s"),
        title: fullTitle,
        titleSource: input.titleSource ?? "first_input",
        projectId: input.projectId,
        updatedAt: Date.now(),
        status: deriveSessionStatus(input.firstMessage ? [input.firstMessage] : []),
        messages: input.firstMessage ? [input.firstMessage] : [],
        mode,
        plan,
        ...(modelId ? { modelId } : {}),
        thinking,
        ...(input.autoStart ? { autoStart: true } : {}),
      }
      markSessionDirty(session.id)
      setSessions((current) => [session, ...current])
      if (input.select !== false) {
        setSelected(session.id)
      }
      return session
    },
    [providers, setSelected]
  )

  /** 最新会话快照（异步轮次 / 队列泵不依赖渲染闭包） */
  const getSession = React.useCallback(
    (id: string) => sessionsRef.current.find((session) => session.id === id) ?? null,
    []
  )

  /**
   * 会话 fork（B-05）：后端先复制会话私有 scratch（失败即中止），成功后克隆消息
   * 前缀并生成全新消息 id——`messages.id` 是 SQLite 全局主键，复用会让 upsert
   * 改不到 session_id。排队的追加输入 / autoStart 不复制（只继承会话配置）。
   */
  const forkSession = React.useCallback(
    async (input: { sourceSessionId: string; messages: ChatMessage[]; title: string }) => {
      const source = sessionsRef.current.find(
        (session) => session.id === input.sourceSessionId
      )
      if (!source) {
        throw new Error("源会话不存在")
      }
      const id = nextId("s")
      await sessionFork(source.id, id)
      const messages: ChatMessage[] = input.messages.map((message) => ({
        ...structuredClone(message),
        id: nextId("m"),
      }))
      const session: Session = {
        id,
        // fork 标题是用户可识别的分支标识（末尾递增 (N)），不参与自动标题改写
        title: forkedTitle(input.title),
        titleSource: "custom",
        projectId: source.projectId,
        updatedAt: Date.now(),
        status: deriveSessionStatus(messages),
        messages,
        mode: source.mode,
        plan: source.plan,
        ...(source.modelId ? { modelId: source.modelId } : {}),
        thinking: source.thinking ?? "",
      }
      markSessionDirty(id)
      setSessions((current) => [session, ...current])
      setSelected(id)
      // 立即落库：fork 消息引用的附件先登记，避免随后删除源会话时被引用计数误回收
      void dbSaveSessions([session]).catch((error) => {
        console.error("[sanctum] 分叉会话落库失败", error)
      })
      return session
    },
    [setSelected]
  )

  /** 入队（B-04）：上限 20 条与 normalizeQueue 同口径 */
  const enqueueInput = React.useCallback((sessionId: string, item: QueuedInput) => {
    markSessionDirty(sessionId)
    setSessions((current) =>
      current.map((session) =>
        session.id === sessionId
          ? { ...session, queue: [...(session.queue ?? []), item].slice(0, 20) }
          : session
      )
    )
  }, [])

  const removeQueuedInput = React.useCallback((sessionId: string, id: string) => {
    markSessionDirty(sessionId)
    setSessions((current) =>
      current.map((session) => {
        if (session.id !== sessionId || !session.queue) {
          return session
        }
        const queue = session.queue.filter((item) => item.id !== id)
        return { ...session, ...(queue.length > 0 ? { queue } : { queue: undefined }) }
      })
    )
  }, [])

  const setQueuedInputMode = React.useCallback(
    (sessionId: string, id: string, mode: QueuedInput["mode"]) => {
      markSessionDirty(sessionId)
      setSessions((current) =>
        current.map((session) =>
          session.id === sessionId && session.queue
            ? {
                ...session,
                queue: session.queue.map((item) =>
                  item.id === id ? { ...item, mode } : item
                ),
              }
            : session
        )
      )
    },
    []
  )

  const appendMessage = React.useCallback(
    (sessionId: string, message: ChatMessage) => {
      markSessionDirty(sessionId)
      setSessions((current) =>
        current.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                updatedAt: Date.now(),
                messages: [...session.messages, message],
                status: deriveSessionStatus([...session.messages, message]),
              }
            : session
        )
      )
    },
    []
  )

  const updateMessage = React.useCallback(
    (sessionId: string, messageId: string, patch: Partial<ChatMessage>) => {
      markSessionDirty(sessionId)
      setSessions((current) =>
        current.map((session) => {
          if (session.id !== sessionId) {
            return session
          }
          const previous = session.messages.find(
            (message) => message.id === messageId
          )
          const messages = session.messages.map((message) =>
            message.id === messageId ? { ...message, ...patch } : message
          )
          // 未读（B-17）：非选中会话从生成态走到终态时写入；用户中断 / 正在
          // 查看 / 已有未读均不写。所有轮次入口最终都经过这里。
          const markUnread =
            previous !== undefined &&
            shouldMarkUnread({
              fromStatus: previous.status,
              toStatus: patch.status,
              interrupted: patch.stats?.interrupted === true,
              viewed: selectedSessionIdRef.current === session.id,
              alreadyUnread: session.unreadAt !== undefined,
            })
          // 消息状态变化即重算会话运行态：生成结束（完成 / 出错 / 中断）后回到 idle
          return {
            ...session,
            messages,
            status: deriveSessionStatus(messages),
            ...(markUnread ? { unreadAt: Date.now() } : {}),
          }
        })
      )
    },
    []
  )

  const deleteMessages = React.useCallback(
    (sessionId: string, messageIds: string[]) => {
      if (messageIds.length === 0) {
        return
      }
      markSessionDirty(sessionId)
      const doomed = new Set(messageIds)
      setSessions((current) =>
        current.map((session) => {
          if (session.id !== sessionId) {
            return session
          }
          const messages = session.messages.filter((message) => !doomed.has(message.id))
          return {
            ...session,
            updatedAt: Date.now(),
            messages,
            status: deriveSessionStatus(messages),
          }
        })
      )
    },
    []
  )

  const replaceMessages = React.useCallback(
    (sessionId: string, messages: ChatMessage[]) => {
      markSessionDirty(sessionId)
      setSessions((current) =>
        current.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                updatedAt: Date.now(),
                messages,
                status: deriveSessionStatus(messages),
              }
            : session
        )
      )
    },
    []
  )

  /** 回退（B-05）：历史截断到 keptMessages；排队输入属于被移除的未来，一并清空 */
  const rewindSession = React.useCallback(
    (sessionId: string, keptMessages: ChatMessage[]) => {
      markSessionDirty(sessionId)
      setSessions((current) =>
        current.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                updatedAt: Date.now(),
                messages: keptMessages,
                queue: undefined,
                status: deriveSessionStatus(keptMessages),
              }
            : session
        )
      )
    },
    []
  )

  /**
   * 应用一次压缩计划（A-04）：只移除被压缩的消息、把摘要插到数组首位，
   * **期间新增的消息原样保留**——压缩请求是异步的（模型摘要最长 120s），
   * 用户可能在等待期间发送新一轮或切走再回来，用发起时的快照全量替换
   * 会抹掉这些新消息。渲染位置由 compaction.at 分界决定（数据层摘要
   * 置首的顺序不影响请求投影——split_system 会合并全部 System 轮）。
   */
  const applyCompaction = React.useCallback(
    (sessionId: string, plan: { summary: ChatMessage; removedIds: string[] }) => {
      markSessionDirty(sessionId)
      const removed = new Set(plan.removedIds)
      setSessions((current) =>
        current.map((session) => {
          if (session.id !== sessionId) {
            return session
          }
          const kept = session.messages.filter((message) => !removed.has(message.id))
          const messages = [plan.summary, ...kept]
          return {
            ...session,
            updatedAt: Date.now(),
            messages,
            status: deriveSessionStatus(messages),
          }
        })
      )
    },
    []
  )

  /** 记录会话最近一次生成使用的模型与推理强度（切换 / 刷新后据此恢复） */
  const setSessionModel = React.useCallback(
    (sessionId: string, modelId: string, thinking: string) => {
      markSessionDirty(sessionId)
      setSessions((current) =>
        current.map((session) =>
          session.id === sessionId ? { ...session, modelId, thinking } : session
        )
      )
    },
    []
  )

  /** 写入会话级权限 / 计划模式（会话隔离：一个会话内切换不影响其它会话） */
  const setSessionComposer = React.useCallback(
    (sessionId: string, patch: Partial<Pick<ComposerState, "mode" | "plan">>) => {
      markSessionDirty(sessionId)
      setSessions((current) =>
        current.map((session) =>
          session.id === sessionId ? { ...session, ...patch } : session
        )
      )
    },
    []
  )

  /** 重命名会话（B-12）：手动标题标记 custom，后续自动标题永不覆盖 */
  const renameSession = React.useCallback((sessionId: string, title: string) => {
    const normalized = title.trim()
    if (!normalized) {
      return
    }
    markSessionDirty(sessionId)
    setSessions((current) =>
      current.map((session) =>
        session.id === sessionId
          ? { ...session, title: normalized, titleSource: "custom" }
          : session
      )
    )
  }, [])

  /**
   * 应用模型生成的标题（B-12 CAS）：
   * - 仅 `titleSource` 仍为首条消息截断时写入（generated / custom 一律不覆盖）；
   * - 首条用户消息必须仍是生成时的同一条（回退 / 编辑首条提问后的迟到结果丢弃）；
   * - 与当前标题相同则 no-op。
   */
  const applyGeneratedTitle = React.useCallback(
    (sessionId: string, title: string, messageId: string) => {
      const normalized = title.trim().replace(/\s+/g, " ")
      if (!normalized) {
        return
      }
      markSessionDirty(sessionId)
      setSessions((current) =>
        current.map((session) => {
          if (session.id !== sessionId) {
            return session
          }
          if ((session.titleSource ?? "first_input") !== "first_input") {
            return session
          }
          const firstUserId = session.messages.find(
            (message) => message.role === "user"
          )?.id
          if (firstUserId !== messageId) {
            return session
          }
          if (session.title === normalized) {
            return session
          }
          return {
            ...session,
            title: normalized,
            titleSource: "generated",
            titleMessageId: messageId,
          }
        })
      )
    },
    []
  )

  /**
   * 消息编辑重发（B-18）：编辑首条（唯一）提问后标题回到首条消息来源，
   * 下一轮 B-12 生成可重新覆盖（CAS 依据实时首条 user id）；custom 永久保留。
   */
  const resetSessionTitleForEdit = React.useCallback(
    (sessionId: string, title: string) => {
      const normalized = title.trim()
      if (!normalized) {
        return
      }
      markSessionDirty(sessionId)
      setSessions((current) =>
        current.map((session) => {
          if (session.id !== sessionId) {
            return session
          }
          if ((session.titleSource ?? "first_input") === "custom") {
            return session
          }
          return {
            ...session,
            title: normalized,
            titleSource: "first_input",
            titleMessageId: undefined,
          }
        })
      )
    },
    []
  )

  /** 置顶 / 取消置顶（B-17）：归档会话不可置顶；不改变 updatedAt */
  const pinSession = React.useCallback((sessionId: string, pinned: boolean) => {
    const target = sessionsRef.current.find((session) => session.id === sessionId)
    if (!target || target.archived || Boolean(target.pinned) === pinned) {
      return
    }
    markSessionDirty(sessionId)
    setSessions((current) =>
      current.map((session) =>
        session.id === sessionId
          ? { ...session, pinned: pinned ? true : undefined }
          : session
      )
    )
  }, [])

  /** 归档 / 取消归档（B-17）：运行中禁止归档；归档不清置顶 / 未读（ZCode 口径） */
  const archiveSession = React.useCallback(
    (sessionId: string, archived: boolean) => {
      const target = sessionsRef.current.find((session) => session.id === sessionId)
      if (!target || Boolean(target.archived) === archived) {
        return
      }
      if (archived && target.status === "running") {
        return
      }
      markSessionDirty(sessionId)
      setSessions((current) =>
        current.map((session) =>
          session.id === sessionId
            ? { ...session, archived: archived ? true : undefined }
            : session
        )
      )
      // 归档当前正在看的会话：回到主页（会话从列表隐藏后不应继续占着主视图）
      if (archived && selectedSessionIdRef.current === sessionId) {
        setSelected(null)
      }
    },
    [setSelected]
  )

  /** 手动标记未读（B-17）：归档会话 no-op */
  const markSessionUnread = React.useCallback((sessionId: string) => {
    const target = sessionsRef.current.find((session) => session.id === sessionId)
    if (!target || target.archived) {
      return
    }
    markSessionDirty(sessionId)
    setSessions((current) =>
      current.map((session) =>
        session.id === sessionId
          ? { ...session, unreadAt: Date.now() }
          : session
      )
    )
  }, [])

  /** 清除未读（B-17）：打开会话 / 菜单「标记为已读」共用 */
  const markSessionRead = React.useCallback((sessionId: string) => {
    const target = sessionsRef.current.find((session) => session.id === sessionId)
    if (!target || target.unreadAt === undefined) {
      return
    }
    markSessionDirty(sessionId)
    setSessions((current) =>
      current.map((session) =>
        session.id === sessionId
          ? { ...session, unreadAt: undefined }
          : session
      )
    )
  }, [])

  const selectSession = React.useCallback(
    (id: string | null) => {
      setSelected(id)
      if (id !== null) {
        // 打开会话即清未读（B-17，对标 ZCode 查看任务后的已读清除）
        markSessionRead(id)
      }
    },
    [markSessionRead, setSelected]
  )

  const deleteSession = React.useCallback((id: string) => {
    const doomed = sessionsRef.current.find((session) => session.id === id)
    const attachIds = doomed ? collectAttachIds(doomed.messages) : []
    // 立即删除后端行（镜像保存只 upsert，删除须显式同步）
    dirtySessionIds.delete(id)
    void dbDeleteSession(id)
      .then(() => {
        // 行删除后再清理附件（后端按 messages 引用计数兜底：其它会话仍在用的跳过）
        if (attachIds.length > 0) {
          return attachDelete(attachIds)
        }
        return undefined
      })
      .catch((error) => {
        console.error("[sanctum] 删除会话 / 清理附件失败", error)
      })
    setSessions((current) => current.filter((session) => session.id !== id))
    // 删除的是当前选中任务时，回到草稿态
    setSelected((selected) => (selected === id ? null : selected))
  }, [setSelected])

  const setComposer = React.useCallback(
    (patch: Partial<ComposerState>) => {
      setComposerState((current) => {
        const next = { ...current, ...patch }
        // 模型切换 / 档位表变化时在写入点归一，避免 effect 里同步 setState
        const model = providers
          .flatMap((provider) => provider.models)
          .find((item) => item.id === next.modelId)
        const thinking = model
          ? normalizeReasoningLevel(model.reasoningLevels, next.thinking)
          : patch.modelId !== undefined
            ? ""
            : next.thinking
        return thinking === next.thinking ? next : { ...next, thinking }
      })
    },
    [providers]
  )

  /** 清除待自动首轮标记（首轮已启动，避免重入） */
  const clearAutoStart = React.useCallback((sessionId: string) => {
    markSessionDirty(sessionId)
    setSessions((current) =>
      current.map((session) =>
        session.id === sessionId && session.autoStart
          ? { ...session, autoStart: false }
          : session
      )
    )
  }, [])

  /** 模型供应商 CRUD（持久化于 SQLite，供会话页后续消费） */
  const addProvider = React.useCallback(() => {
    const id = nextId("prov")
    setProviders((current) => [
      ...current,
      {
        id,
        name: "新供应商",
        color: "var(--brand)",
        enabled: true,
        baseUrl: "",
        apiFormat: "chat-completions",
        apiKey: "",
        models: [],
      },
    ])
    return id
  }, [])

  const updateProvider = React.useCallback(
    (id: string, patch: Partial<Omit<Provider, "id">>) => {
      setProviders((current) =>
        current.map((provider) =>
          provider.id === id ? { ...provider, ...patch } : provider
        )
      )
    },
    []
  )

  const removeProvider = React.useCallback((id: string) => {
    setProviders((current) => current.filter((provider) => provider.id !== id))
    // composer 若选中该供应商，重置到剩余首个可用供应商
    setComposerState((current) => {
      if (current.providerId !== id) {
        return current
      }
      const remaining = providers.filter((provider) => provider.id !== id && provider.enabled)
      const fallback = remaining[0]
      if (!fallback) {
        return { ...current, providerId: null, modelId: null, thinking: "" } as ComposerState
      }
      const fallbackModel =
        fallback.models.find((model) => isGenerativeModel(model) && model.enabled) ?? null
      return {
        ...current,
        providerId: fallback.id,
        modelId: fallbackModel?.id ?? null,
        thinking: defaultReasoningLevel(fallbackModel?.reasoningLevels),
      }
    })
  }, [providers])

  const addModel = React.useCallback(
    (providerId: string, model: Omit<ModelConfig, "id">) => {
      const config: ModelConfig = { ...model, id: nextId("model") }
      setProviders((current) =>
        current.map((provider) =>
          provider.id === providerId
            ? { ...provider, models: [...provider.models, config] }
            : provider
        )
      )
      return config
    },
    []
  )

  const addModels = React.useCallback((providerId: string, models: Omit<ModelConfig, "id">[]) => {
    if (models.length === 0) {
      return
    }
    const configs: ModelConfig[] = models.map((model) => ({ ...model, id: nextId("model") }))
    setProviders((current) =>
      current.map((provider) =>
        provider.id === providerId
          ? { ...provider, models: [...provider.models, ...configs] }
          : provider
      )
    )
  }, [])

  const updateModel = React.useCallback(
    (providerId: string, configId: string, patch: Partial<Omit<ModelConfig, "id">>) => {
      setProviders((current) =>
        current.map((provider) =>
          provider.id === providerId
            ? {
                ...provider,
                models: provider.models.map((model) =>
                  model.id === configId ? { ...model, ...patch } : model
                ),
              }
            : provider
        )
      )
    },
    []
  )

  const removeModel = React.useCallback(
    (providerId: string, configId: string) => {
      setProviders((current) =>
        current.map((provider) =>
          provider.id === providerId
            ? { ...provider, models: provider.models.filter((model) => model.id !== configId) }
            : provider
        )
      )
      // 删除的是 composer 当前选中模型时，回退到该供应商剩余首个模型
      setComposerState((current) => {
        if (current.providerId !== providerId || current.modelId !== configId) {
          return current
        }
        const provider = providers.find((item) => item.id === providerId)
        const remaining = provider?.models.filter(
          (model) => model.id !== configId && model.enabled && isGenerativeModel(model)
        )
        const nextModel = remaining?.[0] ?? null
        return {
          ...current,
          modelId: nextModel?.id ?? null,
          thinking: defaultReasoningLevel(nextModel?.reasoningLevels),
        }
      })
    },
    [providers]
  )

  const value = React.useMemo(
    () => ({
      projects,
      sessions,
      providers,
      composer,
      selectedSessionId,
      settingsSection,
      settingsRequest,
      sidebarCollapsed,
      newTaskRequest,
      filesRequest,
      docLocateRequest,
      docsModelsRequest,
      createProject,
      updateProject,
      deleteProject,
      createSession,
      deleteSession,
      forkSession,
      rewindSession,
      selectSession,
      setComposer,
      clearAutoStart,
      appendMessage,
      updateMessage,
      deleteMessages,
      replaceMessages,
      applyCompaction,
      setSessionModel,
      setSessionComposer,
      renameSession,
      applyGeneratedTitle,
      resetSessionTitleForEdit,
      pinSession,
      archiveSession,
      markSessionUnread,
      markSessionRead,
      addProvider,
      getSession,
      enqueueInput,
      removeQueuedInput,
      setQueuedInputMode,
      updateProvider,
      removeProvider,
      addModel,
      addModels,
      updateModel,
      removeModel,
      openSettings,
      closeSettings,
      setSidebarCollapsed,
      toggleSidebar,
      requestNewTask,
      requestFilesDrawer,
      requestDocLocate,
      clearDocLocate,
      requestDocsModels,
      clearDocsModels,
    }),
    [
      projects,
      sessions,
      providers,
      composer,
      selectedSessionId,
      settingsSection,
      settingsRequest,
      sidebarCollapsed,
      newTaskRequest,
      filesRequest,
      docLocateRequest,
      docsModelsRequest,
      createProject,
      updateProject,
      deleteProject,
      createSession,
      deleteSession,
      forkSession,
      rewindSession,
      selectSession,
      setComposer,
      clearAutoStart,
      appendMessage,
      updateMessage,
      deleteMessages,
      replaceMessages,
      applyCompaction,
      setSessionModel,
      setSessionComposer,
      renameSession,
      applyGeneratedTitle,
      resetSessionTitleForEdit,
      pinSession,
      archiveSession,
      markSessionUnread,
      markSessionRead,
      addProvider,
      getSession,
      enqueueInput,
      removeQueuedInput,
      setQueuedInputMode,
      updateProvider,
      removeProvider,
      addModel,
      addModels,
      updateModel,
      removeModel,
      openSettings,
      closeSettings,
      setSidebarCollapsed,
      toggleSidebar,
      requestNewTask,
      requestFilesDrawer,
      requestDocLocate,
      clearDocLocate,
      requestDocsModels,
      clearDocsModels,
    ]
  )

  // 持久化（SQLite 镜像，debounce 合并）：流式生成时消息逐 token 更新，
  // 仅落「脏」会话；写盘失败只记录日志，不影响内存状态。
  // 数据守护：`bootData === null`（启动装载未完成 / 模块被 HMR 重置）时禁止一切
  // 镜像写入——空兜底状态一旦落库会清空项目、覆盖供应商。
  React.useEffect(() => {
    if (!bootData || dirtySessionIds.size === 0) {
      return
    }
    const timer = setTimeout(() => {
      const payload = sessions.filter((session) => dirtySessionIds.has(session.id))
      dirtySessionIds.clear()
      if (payload.length === 0) {
        return
      }
      void dbSaveSessions(payload).catch((error) => {
        console.error("[sanctum] 会话落库失败", error)
      })
    }, SAVE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [sessions])

  // 项目 / 供应商为低频小数据：整体镜像（boot 完成前禁止写入，见上方数据守护说明）
  React.useEffect(() => {
    if (!bootData) {
      return
    }
    const timer = setTimeout(() => {
      void dbSaveProjects(projects).catch((error) => {
        console.error("[sanctum] 项目落库失败", error)
      })
    }, SAVE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [projects])

  React.useEffect(() => {
    if (!bootData) {
      return
    }
    const timer = setTimeout(() => {
      void dbSaveProviders(providers).catch((error) => {
        console.error("[sanctum] 供应商落库失败", error)
      })
    }, SAVE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [providers])

  // Composer 模式偏好持久化（权限模式 / 计划模式；模型选择由会话级记录恢复，不在此列）。
  // 仅主页 / 草稿态更新：会话页内切换属于该会话自己的记录（会话级隔离），
  // 不回写全局默认，避免「一个会话里改了模式 → 其它会话 / 新会话跟着变」
  React.useEffect(() => {
    if (!bootData || selectedSessionId !== null) {
      return
    }
    // 同步快照：供 loadComposerPrefs 的同步读取（返回主页草稿 / 新会话默认）
    composerPrefsSnapshot = {
      mode: composer.mode,
      plan: composer.plan,
      providerId: composer.providerId,
      modelId: composer.modelId,
      thinking: composer.thinking,
    }
    const timer = setTimeout(() => {
      void kvSet(
        COMPOSER_KEY,
        JSON.stringify({
          mode: composer.mode,
          plan: composer.plan,
          providerId: composer.providerId,
          modelId: composer.modelId,
          thinking: composer.thinking,
        })
      ).catch((error) => {
        console.error("[sanctum] composer 偏好落库失败", error)
      })
    }, SAVE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [composer.mode, composer.plan, composer.providerId, composer.modelId, composer.thinking, selectedSessionId])

  return (
    <WorkbenchContext.Provider value={value}>
      {children}
    </WorkbenchContext.Provider>
  )
}

export function useWorkbench() {
  const context = React.useContext(WorkbenchContext)

  if (context === undefined) {
    throw new Error("useWorkbench must be used within a WorkbenchProvider")
  }

  return context
}

/** 解析 composer 当前选中的供应商与模型（带兜底：选中项被删除/禁用时回退首个可用项） */
export function useSelectedModel(): {
  provider: Provider | null
  model: ModelConfig | null
} {
  const { providers, composer } = useWorkbench()
  const provider =
    providers.find((item) => item.id === composer.providerId && item.enabled) ??
    providers.find((item) => item.enabled) ??
    null
  const model = provider
    ? provider.models.find(
        (item) => item.id === composer.modelId && item.enabled && isGenerativeModel(item)
      ) ??
      provider.models.find((item) => item.enabled && isGenerativeModel(item)) ??
      null
    : null

  return { provider, model }
}
