import * as React from "react"

import { nextId } from "./local-store"
import { defaultComposer, initialProjects, initialProviders, initialSessions } from "./mock"
import {
  isGenerativeModel,
  type ChatMessage,
  type ComposerState,
  type ModelConfig,
  type Project,
  type Provider,
  type Session,
  type SessionStatus,
} from "./types"

const PROVIDERS_KEY = "fangcun-providers"
const SESSIONS_KEY = "fangcun-sessions"
/** Composer 模式偏好（权限模式 / 计划模式）：刷新后保持用户选择，不回退默认值 */
const COMPOSER_KEY = "fangcun-composer"

/**
 * 从 localStorage 读取 Composer 全局默认（主页 / 新会话的初始配置：模式 / 计划 / 模型选择）；
 * 无有效数据时回退出厂默认。会话页内的改动属于该会话自己（会话级隔离），不回写这里。
 */
export function loadComposerPrefs(): Pick<ComposerState, "mode" | "plan"> &
  Partial<Pick<ComposerState, "providerId" | "modelId" | "thinking">> {
  try {
    const stored = localStorage.getItem(COMPOSER_KEY)
    if (stored) {
      const parsed = JSON.parse(stored) as Partial<ComposerState>
      const mode = parsed.mode
      const modelId = typeof parsed.modelId === "string" ? parsed.modelId : null
      return {
        mode: mode === "confirm" || mode === "auto" || mode === "full" ? mode : "confirm",
        plan: typeof parsed.plan === "boolean" ? parsed.plan : false,
        ...(modelId
          ? {
              providerId:
                typeof parsed.providerId === "string" ? parsed.providerId : null,
              modelId,
              thinking: typeof parsed.thinking === "string" ? parsed.thinking : "",
            }
          : {}),
      }
    }
  } catch {
    // 解析失败时回退默认值
  }
  return { mode: "confirm", plan: false }
}

/** 兼容旧版本持久化数据：剥离已废弃字段，为缺失的类别字段补默认值 */
function normalizeProvider(raw: Provider): Provider {
  const legacy = raw as Provider & { kind?: unknown; group?: unknown }
  return {
    id: legacy.id,
    name: legacy.name ?? "供应商",
    color: legacy.color ?? "#7c92ff",
    enabled: legacy.enabled ?? true,
    baseUrl: legacy.baseUrl,
    apiFormat: legacy.apiFormat,
    apiKey: legacy.apiKey,
    models: (legacy.models ?? []).map((model) => {
      const partial = model as Partial<ModelConfig>
      // 剥离旧版「各档位独立映射」字段：映射已归一到 reasoningMapping 单字段
      const clean: Record<string, unknown> = { ...model }
      delete clean.reasoningLevelMappings
      return {
        ...clean,
        category: partial.category ?? "llm",
        inputTypes: partial.inputTypes ?? ["text"],
        capabilities: partial.capabilities ?? [],
        reasoningLevels: partial.reasoningLevels ?? [],
      } as ModelConfig
    }),
  }
}

/** 从 localStorage 读取已保存的供应商配置；无有效数据时回退 mock 初始值 */
function loadProviders(): Provider[] {
  try {
    const stored = localStorage.getItem(PROVIDERS_KEY)
    if (stored) {
      const parsed = JSON.parse(stored) as unknown
      if (Array.isArray(parsed) && parsed.length > 0) {
        return (parsed as Provider[]).map(normalizeProvider)
      }
    }
  } catch {
    // 解析失败时回退初始值
  }
  return initialProviders
}

/** 会话运行态由消息推导：仍有等待首包 / 流式生成中的消息才视为运行中 */
function deriveSessionStatus(messages: ChatMessage[]): SessionStatus {
  return messages.some(
    (message) => message.status === "pending" || message.status === "streaming"
  )
    ? "running"
    : "idle"
}

/** 兼容旧版本会话数据：补齐 messages 数组、中断的生成态归为错误，并按消息重算运行态。
 * autoStart 强制归为 false：持久化数据里的待自动首轮不跨页面刷新重发。 */
function normalizeSession(raw: Session): Session {
  const messages = (Array.isArray(raw.messages) ? raw.messages : []).map((message) => ({
    ...message,
    status:
      message.status === "streaming" || message.status === "pending"
        ? ("error" as const)
        : message.status,
    ...(message.status === "streaming" || message.status === "pending"
      ? { error: "生成被中断（页面刷新）" }
      : {}),
  }))
  return { ...raw, messages, status: deriveSessionStatus(messages), autoStart: false }
}

/** 从 localStorage 读取会话列表；无有效数据时回退 mock 初始值 */
function loadSessions(): Session[] {
  try {
    const stored = localStorage.getItem(SESSIONS_KEY)
    if (stored) {
      const parsed = JSON.parse(stored) as unknown
      if (Array.isArray(parsed) && parsed.length > 0) {
        return (parsed as Session[]).map(normalizeSession)
      }
    }
  } catch {
    // 解析失败时回退初始值
  }
  return initialSessions.map(normalizeSession)
}

type WorkbenchState = {
  projects: Project[]
  sessions: Session[]
  /** 模型供应商（含模型列表；持久化于 localStorage） */
  providers: Provider[]
  composer: ComposerState
  /** 侧栏当前选中的任务 */
  selectedSessionId: string | null
  /** 请求直达的设置分区（非空时工作台切入设置页；进入后可清除） */
  settingsSection: SettingsSectionId | null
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
  }) => Session
  deleteSession: (id: string) => void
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
  /** 记录会话发起对话时使用的模型配置与推理强度（首次生成时写入，供切换 / 刷新后恢复） */
  setSessionModel: (sessionId: string, modelId: string, thinking: string) => void
  /** 写入会话级 Composer 偏好（权限模式 / 计划模式）：模式与模型选择按会话隔离，互不影响 */
  setSessionComposer: (
    sessionId: string,
    patch: Partial<Pick<ComposerState, "mode" | "plan">>
  ) => void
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
}

const WorkbenchContext = React.createContext<
  (WorkbenchState & WorkbenchActions) | undefined
>(undefined)

/** 设置页分区 id（供 openSettings 从任意视图直达对应分区） */
export type SettingsSectionId =
  | "general"
  | "appearance"
  | "models"
  | "knowledge-bases"
  | "knowledge-docs"
  | "chunk-policies"
  | "recall-policies"
  | "experts"
  | "skills"
  | "tools"
  | "about"

export function WorkbenchProvider({ children }: { children: React.ReactNode }) {
  const [projects, setProjects] = React.useState<Project[]>(initialProjects)
  const [sessions, setSessions] = React.useState<Session[]>(loadSessions)
  const [providers, setProviders] = React.useState<Provider[]>(loadProviders)
  const [selectedSessionId, setSelectedSessionId] =
    React.useState<string | null>(null)
  const [composer, setComposerState] = React.useState<ComposerState>(() => {
    const initial = { ...defaultComposer, ...loadComposerPrefs() }
    // 模型引用失效（指向已删除 / 内置出厂供应商）时回退首个可用生成类模型，
    // 避免无效 id 流入请求与持久化
    const usable = (id: string | null) =>
      id !== null &&
      providers.some((provider) =>
        provider.enabled &&
        provider.models.some((model) => model.id === id && model.enabled && isGenerativeModel(model))
      )
    if (usable(initial.modelId)) {
      const owner = providers.find((provider) =>
        provider.models.some((model) => model.id === initial.modelId)
      )
      return { ...initial, providerId: owner?.id ?? initial.providerId }
    }
    const fallbackProvider = providers.find((provider) => provider.enabled) ?? null
    const fallbackModel =
      fallbackProvider?.models.find((model) => model.enabled && isGenerativeModel(model)) ?? null
    return {
      ...initial,
      providerId: fallbackProvider?.id ?? null,
      modelId: fallbackModel?.id ?? null,
      thinking: "",
    }
  })
  const [settingsSection, setSettingsSection] =
    React.useState<SettingsSectionId | null>(null)

  const openSettings = React.useCallback((section: SettingsSectionId) => {
    setSettingsSection(section)
  }, [])

  const closeSettings = React.useCallback(() => {
    setSettingsSection(null)
  }, [])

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
      current.map((session) =>
        session.projectId === id ? { ...session, projectId: null } : session
      )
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

  const createSession = React.useCallback(
    (input: {
      title: string
      projectId: string | null
      firstMessage?: ChatMessage
      /** 主页发送时置位：进入会话页后自动发起首轮生成（启动后清除） */
      autoStart?: boolean
    }) => {
      const fullTitle =
        input.title.length > 24 ? `${input.title.slice(0, 24)}…` : input.title
      const draft = composerRef.current
      const session: Session = {
        id: nextId("s"),
        title: fullTitle,
        projectId: input.projectId,
        updatedAt: Date.now(),
        status: deriveSessionStatus(input.firstMessage ? [input.firstMessage] : []),
        messages: input.firstMessage ? [input.firstMessage] : [],
        mode: draft.mode,
        plan: draft.plan,
        ...(draft.modelId ? { modelId: draft.modelId } : {}),
        thinking: draft.thinking,
        ...(input.autoStart ? { autoStart: true } : {}),
      }
      setSessions((current) => [session, ...current])
      setSelectedSessionId(session.id)
      return session
    },
    []
  )

  const appendMessage = React.useCallback(
    (sessionId: string, message: ChatMessage) => {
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
      setSessions((current) =>
        current.map((session) => {
          if (session.id !== sessionId) {
            return session
          }
          const messages = session.messages.map((message) =>
            message.id === messageId ? { ...message, ...patch } : message
          )
          // 消息状态变化即重算会话运行态：生成结束（完成 / 出错 / 中断）后回到 idle
          return { ...session, messages, status: deriveSessionStatus(messages) }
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

  /** 记录会话最近一次生成使用的模型与推理强度（切换 / 刷新后据此恢复） */
  const setSessionModel = React.useCallback(
    (sessionId: string, modelId: string, thinking: string) => {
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
      setSessions((current) =>
        current.map((session) =>
          session.id === sessionId ? { ...session, ...patch } : session
        )
      )
    },
    []
  )

  const selectSession = React.useCallback((id: string | null) => {
    setSelectedSessionId(id)
  }, [])

  const deleteSession = React.useCallback((id: string) => {
    setSessions((current) => current.filter((session) => session.id !== id))
    // 删除的是当前选中任务时，回到草稿态
    setSelectedSessionId((selected) => (selected === id ? null : selected))
  }, [])

  const setComposer = React.useCallback((patch: Partial<ComposerState>) => {
    setComposerState((current) => ({ ...current, ...patch }))
  }, [])

  /** 清除待自动首轮标记（首轮已启动，避免重入） */
  const clearAutoStart = React.useCallback((sessionId: string) => {
    setSessions((current) =>
      current.map((session) =>
        session.id === sessionId && session.autoStart
          ? { ...session, autoStart: false }
          : session
      )
    )
  }, [])

  /** 模型供应商 CRUD（持久化于 localStorage，供会话页后续消费） */
  const addProvider = React.useCallback(() => {
    const id = nextId("prov")
    setProviders((current) => [
      ...current,
      {
        id,
        name: "新供应商",
        color: "#7c92ff",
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
        return { ...current, providerId: null, modelId: null } as ComposerState
      }
      return {
        ...current,
        providerId: fallback.id,
        modelId: fallback.models.find((model) => isGenerativeModel(model) && model.enabled)?.id ?? null,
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

  const removeModel = React.useCallback((providerId: string, configId: string) => {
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
      return { ...current, modelId: remaining?.[0]?.id ?? null }
    })
  }, [providers])

  const value = React.useMemo(
    () => ({
      projects,
      sessions,
      providers,
      composer,
      selectedSessionId,
      settingsSection,
      createProject,
      updateProject,
      deleteProject,
      createSession,
      deleteSession,
      selectSession,
      setComposer,
      clearAutoStart,
      appendMessage,
      updateMessage,
      deleteMessages,
      replaceMessages,
      setSessionModel,
      setSessionComposer,
      addProvider,
      updateProvider,
      removeProvider,
      addModel,
      addModels,
      updateModel,
      removeModel,
      openSettings,
      closeSettings,
    }),
    [
      projects,
      sessions,
      providers,
      composer,
      selectedSessionId,
      settingsSection,
      createProject,
      updateProject,
      deleteProject,
      createSession,
      deleteSession,
      selectSession,
      setComposer,
      clearAutoStart,
      appendMessage,
      updateMessage,
      deleteMessages,
      replaceMessages,
      setSessionModel,
      setSessionComposer,
      addProvider,
      updateProvider,
      removeProvider,
      addModel,
      addModels,
      updateModel,
      removeModel,
      openSettings,
      closeSettings,
    ]
  )

  // 持久化 debounce：流式生成时消息逐 token 更新，全量序列化每帧执行会造成
  // 可感知卡顿 —— 合并到 400ms 窗口内一次写入；页面刷新最多丢最后 400ms 的
  // 增量（loadSessions 已把中断的流式消息归为「生成被中断」，可安全兜底）
  React.useEffect(() => {
    const timer = setTimeout(() => {
      localStorage.setItem(SESSIONS_KEY, JSON.stringify(sessions))
    }, 400)
    return () => clearTimeout(timer)
  }, [sessions])

  // 供应商配置持久化（低频变更，同样走 debounce 合并连续编辑）
  React.useEffect(() => {
    const timer = setTimeout(() => {
      localStorage.setItem(PROVIDERS_KEY, JSON.stringify(providers))
    }, 400)
    return () => clearTimeout(timer)
  }, [providers])

  // Composer 模式偏好持久化（权限模式 / 计划模式；模型选择由会话级记录恢复，不在此列）。
  // 仅主页 / 草稿态更新：会话页内切换属于该会话自己的记录（会话级隔离），
  // 不回写全局默认，避免「一个会话里改了模式 → 其它会话 / 新会话跟着变」
  React.useEffect(() => {
    if (selectedSessionId !== null) {
      return
    }
    const timer = setTimeout(() => {
      localStorage.setItem(
        COMPOSER_KEY,
        JSON.stringify({
          mode: composer.mode,
          plan: composer.plan,
          providerId: composer.providerId,
          modelId: composer.modelId,
          thinking: composer.thinking,
        })
      )
    }, 400)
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
