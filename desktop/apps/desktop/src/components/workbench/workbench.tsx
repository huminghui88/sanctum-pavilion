import { useCallback, useEffect, useRef, useState } from "react"
import { listen } from "@tauri-apps/api/event"
import { cn } from "cn"

import { ChatView } from "@/components/chat/chat-view"
import { ErrorBoundary } from "@/components/error-boundary"
import {
  nextDrawerTabId,
  SessionDrawer,
  type DrawerTab,
  type DrawerTool,
  type FilePreviewRef,
} from "@/components/chat/session-drawer"
import { Composer, type ComposerHandle } from "./composer"
import { CloseConfirmDialog } from "./close-confirm-dialog"
import { Greeting } from "./greeting"
import { ProjectDialog, type ProjectDialogState } from "./project-dialog"
import { SessionSearchDialog } from "./session-search-dialog"
import { Sidebar } from "./sidebar"
import { SettingsPage } from "@/components/settings/settings-page"
import { useToast } from "@/components/toast"
import { loadComposerPrefs, NARROW_QUERY, useWorkbench } from "@/lib/store"
import {
  CLOSE_REQUESTED_EVENT,
  NOTIFICATION_CLICK_EVENT,
  TRAY_NEW_TASK_EVENT,
} from "@/lib/shell-events"
import type { SessionSearchHit } from "@/lib/session-search"
import { absoluteFileTarget, workspaceRelFromAbsolute } from "@/lib/file-ref"
import { fsPreviewFile, shellFrontendReady } from "@/lib/tauri"
import type { Project } from "@/lib/types"

/** 工作台：主页（问候语 + Composer）/ 会话详情页（真实收发）/ 设置页（覆盖层） */
export function Workbench() {
  const {
    projects,
    sessions,
    providers,
    composer,
    selectedSessionId,
    selectSession,
    setComposer,
    settingsSection,
    settingsRequest,
    openSettings,
    closeSettings,
    sidebarCollapsed,
    toggleSidebar,
    setSidebarCollapsed,
    newTaskRequest,
    requestNewTask,
    requestFilesDrawer,
  } = useWorkbench()
  const { toast } = useToast()
  /** 设置页开关直接取 store 的分区请求：侧栏入口与弹层直达共用一条路径 */
  const settingsOpen = settingsSection !== null
  /** 视口是否处于窄窗口（折叠态本身收敛到 store：顶栏折叠钮 / Ctrl+B / 窄窗自动折叠共用） */
  const [narrow, setNarrow] = useState(
    () => window.matchMedia(NARROW_QUERY).matches
  )
  const [projectDialog, setProjectDialog] = useState<ProjectDialogState | null>(
    null
  )
  /** 「查看源文件夹」右侧边栏：与会话抽屉同一 SessionDrawer——文件树页签 +
   *  预览按分页（页签）打开，不再用弹窗 */
  const [filesProject, setFilesProject] = useState<Project | null>(null)
  const [filesTabs, setFilesTabs] = useState<DrawerTab[]>([])
  const [filesActiveTabId, setFilesActiveTabId] = useState<string | null>(null)
  const [filesFull, setFilesFull] = useState(false)
  const composerRef = useRef<ComposerHandle>(null)
  /** 任务搜索（B-16）：Ctrl+F / 侧栏入口打开 */
  const [searchOpen, setSearchOpen] = useState(false)
  /** 关闭确认（B-21 修订）：Rust 在「每次询问」时发事件打开 */
  const [closePromptOpen, setClosePromptOpen] = useState(false)
  /** 搜索结果定位：带命中消息的结果选中后交给 ChatView 滚动一次 */
  const [searchJump, setSearchJump] = useState<{
    sessionId: string
    messageId: string
    seq: number
  } | null>(null)
  const searchJumpSeq = useRef(0)

  const selectedSession = sessions.find((item) => item.id === selectedSessionId) ?? null

  // 会话级隔离 —— 主页 / 草稿态显示全局默认：从会话返回主页时把 composer 恢复为
  // fangcun-composer 的默认配置，不携带该会话的模式 / 模型选择；草稿态内的用户
  // 改动不回退（仅「进入草稿态」的时刻恢复，避免与输入区实时编辑打架）
  const composerStateRef = useRef(composer)
  useEffect(() => {
    composerStateRef.current = composer
  }, [composer])
  const wasInSessionRef = useRef(false)
  useEffect(() => {
    if (selectedSessionId !== null) {
      wasInSessionRef.current = true
      return
    }
    if (!wasInSessionRef.current) {
      return
    }
    wasInSessionRef.current = false
    const prefs = loadComposerPrefs()
    const current = composerStateRef.current
    const patch: Partial<typeof composer> = {}
    if (current.mode !== prefs.mode) {
      patch.mode = prefs.mode
    }
    if (current.plan !== prefs.plan) {
      patch.plan = prefs.plan
    }
    // 模型仍存在于当前供应商配置才恢复；已失效（用户删除了该模型）则清空，
    // 绝不把会话页的模型选择带进主页草稿
    const recorded = prefs.modelId
      ? providers.flatMap((provider) => provider.models).find((model) => model.id === prefs.modelId)
      : undefined
    if (recorded && (current.modelId !== recorded.id || current.thinking !== prefs.thinking)) {
      patch.modelId = recorded.id
      patch.providerId =
        providers.find((provider) => provider.models.some((model) => model.id === recorded.id))?.id ??
        current.providerId
      patch.thinking = prefs.thinking ?? ""
    } else if (!recorded && current.modelId !== null) {
      patch.modelId = null
      patch.providerId = null
      patch.thinking = ""
    }
    if (Object.keys(patch).length > 0) {
      setComposer(patch)
    }
    // 仅在进入 / 离开会话的切换时刻生效；composer 与 prefs 变化不反向触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSessionId])

  /** 返回工作区：关闭设置页并清除直达请求 */
  const backToHome = useCallback(() => {
    closeSettings()
  }, [closeSettings])

  // 视口跨越窄窗口断点时：进入窄区自动折叠侧栏
  useEffect(() => {
    const mediaQuery = window.matchMedia(NARROW_QUERY)
    const handleChange = (event: MediaQueryListEvent) => {
      setNarrow(event.matches)
      if (event.matches) {
        setSidebarCollapsed(true)
      }
    }

    mediaQuery.addEventListener("change", handleChange)
    return () => mediaQuery.removeEventListener("change", handleChange)
  }, [setSidebarCollapsed])

  // 抽屉模式下 Esc 关闭（Radix 弹层/弹窗打开时交给它们处理）
  useEffect(() => {
    if (!(narrow && !sidebarCollapsed)) {
      return undefined
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return
      }
      const floatingOpen = document.querySelector(
        '[data-slot="popover-content"][data-state="open"], [data-slot="dialog-content"][data-state="open"]'
      )
      if (floatingOpen) {
        return
      }
      setSidebarCollapsed(true)
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [narrow, sidebarCollapsed, setSidebarCollapsed])

  /** 开启草稿会话：不落库，项目带入 composer，发送时才创建任务 */
  const startDraft = (projectId: string | null, projectName?: string) => {
    setComposer({ projectId })
    selectSession(null)
    composerRef.current?.startDraft()
    if (projectName) {
      toast("info", `已带入项目「${projectName}」`, "发送第一条消息后任务才会创建")
    }
  }

  /** 消费顶栏「新建任务」请求：复用 startDraft 链路（初始渲染跳过，避免启动即抢焦点） */
  const newTaskRequestRef = useRef(newTaskRequest)
  useEffect(() => {
    if (newTaskRequestRef.current === newTaskRequest) {
      return
    }
    newTaskRequestRef.current = newTaskRequest
    startDraft(null)
    // startDraft 读取的都是 ref / context 稳定引用，仅随请求信号变化触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newTaskRequest])

  /** 托盘「新建任务」（B-21）：先关闭设置覆盖层，再走与顶栏「+」相同的请求链路 */
  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    void listen(TRAY_NEW_TASK_EVENT, () => {
      setClosePromptOpen(false)
      closeSettings()
      requestNewTask()
    })
      .then((stop) => {
        if (disposed) {
          stop()
        } else {
          unlisten = stop
        }
      })
      .catch(() => {
        // 非 Tauri 环境 / 事件通道不可用时忽略；顶栏「+」仍可用
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [closeSettings, requestNewTask])

  /** 点击系统通知（B-22）：Rust 已唤起窗口，这里关闭设置覆盖层并切到归属会话 */
  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    void listen<string>(NOTIFICATION_CLICK_EVENT, (event) => {
      const sessionId =
        typeof event.payload === "string" ? event.payload.trim() : ""
      if (!sessionId) {
        return
      }
      setClosePromptOpen(false)
      closeSettings()
      selectSession(sessionId)
    })
      .then((stop) => {
        if (disposed) {
          stop()
        } else {
          unlisten = stop
        }
      })
      .catch(() => {
        // 非 Tauri 环境 / 事件通道不可用时忽略；通知点击仅在桌面壳内生效
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [closeSettings, selectSession])

  /**
   * 关闭确认（B-21 修订）：Rust 在「每次询问」时拦截 close 并发事件。
   * 监听注册成功后才标记 frontend ready；boot 期间 / 监听失败时后端回退退出，
   * 避免窗口被 prevent_close 后无人应答、关不掉。
   */
  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    void listen(CLOSE_REQUESTED_EVENT, () => setClosePromptOpen(true))
      .then((stop) => {
        if (disposed) {
          stop()
          return
        }
        unlisten = stop
        void shellFrontendReady().catch(() => {})
      })
      .catch(() => {})
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  /** ChatView 完成一次搜索定位（含目标消息缺失）后清除一次性目标 */
  const handleSearchTargetHandled = useCallback((seq: number) => {
    setSearchJump((current) =>
      current && current.seq === seq ? null : current
    )
  }, [])

  /** 任务搜索结果：有命中消息时携带定位目标，再选中会话并关闭弹窗 */
  const handleSearchSelect = useCallback(
    (hit: SessionSearchHit) => {
      if (hit.messageId) {
        searchJumpSeq.current += 1
        setSearchJump({
          sessionId: hit.sessionId,
          messageId: hit.messageId,
          seq: searchJumpSeq.current,
        })
      } else {
        setSearchJump(null)
      }
      selectSession(hit.sessionId)
      setSearchOpen(false)
    },
    [selectSession]
  )

  /** Ctrl+F 打开任务搜索（设置页打开时不抢快捷键） */
  useEffect(() => {
    if (settingsOpen) {
      return undefined
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
        return
      }
      if (event.key.toLowerCase() !== "f") {
        return
      }
      event.preventDefault()
      setSearchOpen(true)
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [settingsOpen])

  /** Ctrl+B 切换侧边栏（设置页打开时不响应） */
  useEffect(() => {
    if (settingsOpen) {
      return undefined
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === "b") {
        event.preventDefault()
        toggleSidebar()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [settingsOpen, toggleSidebar])

  /* ============ 「查看源文件夹」右侧边栏 ============ */

  const filesRoots = (filesProject?.folders ?? []).map((folder) => folder.path)

  const closeFilesDrawer = () => {
    setFilesProject(null)
    setFilesTabs([])
    setFilesActiveTabId(null)
    setFilesFull(false)
  }

  // 进入会话即收起主页文件抽屉：右侧边栏全局只允许一个实例
  useEffect(() => {
    if (selectedSessionId !== null) {
      // 微任务里执行，避免 effect 内同步 setState（react-hooks/set-state-in-effect）
      queueMicrotask(closeFilesDrawer)
    }
    // 仅在会话切换时刻生效；closeFilesDrawer 幂等
  }, [selectedSessionId])

  /**
   * 打开 / 聚焦文件树页签（单实例语义，对标 ZCode 已开则定位）：
   * - 会话中 → 交给 ChatView 开自己抽屉的 files 页签（store 信号）；
   * - 主页 → 复用自身抽屉：已有 files 页签则切 roots 聚焦，不重置其他页签。
   */
  const showProjectFiles = (project: Project) => {
    if (selectedSessionId !== null) {
      closeFilesDrawer()
      requestFilesDrawer(project.id)
      return
    }
    const tabRoots = project.folders.map((folder) => folder.path)
    const existing = filesTabs.find((tab) => tab.tool === "files")
    if (existing) {
      // 切项目清空旧预览（旧 path 在新 roots 下不存在），其余页签保留
      setFilesTabs((current) =>
        current.map((tab) =>
          tab.tool === "files"
            ? { ...tab, roots: tabRoots, file: undefined }
            : tab
        )
      )
      setFilesActiveTabId(existing.id)
    } else {
      const id = nextDrawerTabId()
      setFilesTabs((current) => [
        ...current,
        { id, tool: "files", roots: tabRoots },
      ])
      setFilesActiveTabId(id)
    }
    setFilesProject(project)
  }

  /** 抽屉内开工具页签（开始页卡片 / 「+」弹层） */
  const openFilesTool = (tool: DrawerTool) => {
    const existing = filesTabs.find((tab) => tab.tool === tool)
    if (existing) {
      setFilesActiveTabId(existing.id)
      return
    }
    const id = nextDrawerTabId()
    setFilesTabs((current) => [...current, { id, tool }])
    setFilesActiveTabId(id)
  }

  /**
   * 文件页签树点击 = 原地更新该页签预览（对标 ZCode navigateFileManagerSidePane：
   * 不新建页签、不改 id、不切激活）；pending 占位 → fs_preview_file 原位刷新。
   */
  const navigateFilesTab = (
    tabId: string,
    relPath: string,
    roots: string[]
  ) => {
    const normalized = relPath.replace(/\\/g, "/")
    const key = `fs:${normalized}`
    const name = normalized.split("/").pop() ?? normalized
    const language = name.includes(".") ? name.split(".").pop() ?? "" : ""
    const pending: FilePreviewRef = { key, name, language, code: "", path: normalized, pending: true }
    setFilesTabs((current) =>
      current.map((tab) => (tab.id === tabId ? { ...tab, file: pending } : tab))
    )
    void fsPreviewFile(roots, relPath)
      .then((payload) => {
        const file: FilePreviewRef =
          payload.mode === "text"
            ? {
                key,
                name: payload.content.name || name,
                language,
                path: normalized,
                code:
                  payload.content.content +
                  (payload.content.truncated
                    ? "\n\n…（内容超过 256KB，已截断预览）"
                    : ""),
              }
            : payload.mode === "doc"
              ? { key, name, language, path: normalized, code: "", doc: payload.doc }
              : { key, name, language, path: normalized, code: "", unsupportedReason: payload.reason }
        setFilesTabs((current) =>
          current.map((tab) => (tab.id === tabId ? { ...tab, file } : tab))
        )
      })
      .catch((error: unknown) => {
        setFilesTabs((current) =>
          current.map((tab) =>
            tab.id === tabId
              ? {
                  ...tab,
                  file: {
                    ...pending,
                    pending: false,
                    unsupportedReason:
                      error instanceof Error ? error.message : "无法读取该文件",
                  },
                }
              : tab
          )
        )
      })
  }

  /**
   * 文件点击 = 新开 / 聚焦「文件」页签（分页预览，对标 ZCode 顶部页签条）：
   * 先开 pending 占位页签，fs_preview_file 解析完成后原位刷新内容。
   */
  const openWorkspaceFile = (rawPath: string) => {
    if (filesRoots.length === 0) {
      return
    }
    let relPath = rawPath
    // 绝对路径（file:// / 盘符）：只接受工作区根内，换算成相对路径后走同一预览通道
    if (absoluteFileTarget(rawPath)) {
      const relative = workspaceRelFromAbsolute(rawPath, filesRoots)
      if (!relative) {
        return
      }
      relPath = relative
    }
    const normalized = relPath.replace(/\\/g, "/")
    const key = `fs:${normalized}`
    const name = normalized.split("/").pop() ?? normalized
    const language = name.includes(".") ? name.split(".").pop() ?? "" : ""
    const existing = filesTabs.find((tab) => tab.file?.key === key)
    const id = existing?.id ?? nextDrawerTabId()
    const pending: FilePreviewRef = { key, name, language, code: "", path: normalized, pending: true }
    setFilesTabs((current) => {
      const hit = current.find((tab) => tab.file?.key === key)
      if (hit) {
        return current.map((tab) =>
          tab.id === hit.id ? { ...tab, file: pending } : tab
        )
      }
      return [...current, { id, tool: "file", file: pending }]
    })
    setFilesActiveTabId(id)
    void fsPreviewFile(filesRoots, relPath)
      .then((payload) => {
        const file: FilePreviewRef =
          payload.mode === "text"
            ? {
                key,
                name: payload.content.name || name,
                language,
                path: normalized,
                code:
                  payload.content.content +
                  (payload.content.truncated
                    ? "\n\n…（内容超过 256KB，已截断预览）"
                    : ""),
              }
            : payload.mode === "doc"
              ? { key, name, language, path: normalized, code: "", doc: payload.doc }
              : { key, name, language, path: normalized, code: "", unsupportedReason: payload.reason }
        setFilesTabs((current) =>
          current.map((tab) => (tab.id === id ? { ...tab, file } : tab))
        )
      })
      .catch((error: unknown) => {
        setFilesTabs((current) =>
          current.map((tab) =>
            tab.id === id
              ? {
                  ...tab,
                  file: {
                    ...pending,
                    pending: false,
                    unsupportedReason:
                      error instanceof Error ? error.message : "无法读取该文件",
                  },
                }
              : tab
          )
        )
      })
  }

  const sidebarProps = {
    onNewTask: () => startDraft(null),
    onNewSession: (projectId: string) =>
      startDraft(
        projectId,
        projects.find((project) => project.id === projectId)?.name
      ),
    onEditProject: (projectId: string) =>
      setProjectDialog({ type: "edit", projectId }),
    onCreateProject: () => setProjectDialog({ type: "create" }),
    onOpenSearch: () => setSearchOpen(true),
    onOpenSettings: () => openSettings("general"),
    onShowProjectFiles: showProjectFiles,
  }

  return (
    // 侧栏与窗口融为一体（面板表面 + 右缘分隔线），不再用带外边距的浮卡。
    // 桌面端高度填满 AppShell 主区（标题栏之下）；原型 web 版此处为 h-svh
    <div className="relative flex h-full">
      {/* 主区包装：display:contents 让子元素直接参与 flex 布局；
          设置页打开时整体隐藏 —— 主页 / 会话页组件实例保留，输入草稿与消息流状态不丢失 */}
      <div className={cn("contents min-h-0 min-w-0", settingsOpen && "hidden")}>
        {/* 折叠即完全隐藏（无窄栏，主区全幅）；展开入口 = 顶栏 logo 折叠钮 / Ctrl+B */}
        {!sidebarCollapsed ? (
          narrow ? (
            <>
              {/* 悬浮抽屉：遮罩 + 左缘固定定位，不挤压会话区域 */}
              <div
                aria-hidden
                onClick={toggleSidebar}
                className="fixed inset-0 z-30 bg-scrim animate-in fade-in duration-300"
              />
              <div className="fixed inset-y-0 left-0 z-40 flex animate-in fade-in slide-in-from-left-4 duration-300 ease-glass">
                <Sidebar
                  {...sidebarProps}
                  className="border border-input shadow-(--shadow-overlay)"
                />
              </div>
            </>
          ) : (
            <Sidebar
              {...sidebarProps}
              className="animate-in fade-in slide-in-from-left-2 duration-200 ease-glass"
            />
          )
        ) : null}

        {selectedSession ? (
          <ErrorBoundary
            scope="chat"
            resetKeys={[selectedSession.id]}
            className="min-h-0 min-w-0 flex-1"
            onDismiss={backToHome}
            dismissLabel="返回主页"
          >
            <ChatView
              sessionId={selectedSession.id}
              onCreateProject={() => setProjectDialog({ type: "create" })}
              searchTarget={
                searchJump?.sessionId === selectedSession.id
                  ? { messageId: searchJump.messageId, seq: searchJump.seq }
                  : null
              }
              onSearchTargetHandled={handleSearchTargetHandled}
            />
          </ErrorBoundary>
        ) : (
          <main className="relative flex min-w-0 flex-1 flex-col items-center justify-center px-4 pb-24">
            {/* 方格点阵只出现在主页空白区，向四周渐隐 */}
            <div
              aria-hidden="true"
              className="scene-grid scene-grid-fade pointer-events-none absolute inset-0"
            />
            <div className="relative flex w-full max-w-[42.5rem] flex-col items-center gap-8">
              <Greeting />
              <div className="flex w-full flex-col items-center gap-3">
                <Composer
                  ref={composerRef}
                  onCreateProject={() => setProjectDialog({ type: "create" })}
                />
                <p className="flex items-center gap-1.5 text-label text-subtle-foreground">
                  <kbd className="kbd">Enter</kbd>
                  发送
                  <span aria-hidden="true">·</span>
                  <kbd className="kbd">Shift Enter</kbd>
                  换行
                </p>
              </div>
            </div>
          </main>
        )}

        {/* 「查看源文件夹」右侧边栏：文件树 + 分页预览（与会话抽屉同一组件） */}
        {filesProject ? (
          filesFull ? (
            <div className="relative flex min-w-0 flex-1">
              <SessionDrawer
                project={filesProject}
                tabs={filesTabs}
                activeTabId={filesActiveTabId}
                full
                workspaceRoots={filesRoots}
                onOpenWorkspaceFile={openWorkspaceFile}
                onNavigateFiles={navigateFilesTab}
                onOpenTool={openFilesTool}
                onCloseTab={(id) => {
                  setFilesTabs((current) => {
                    const next = current.filter((tab) => tab.id !== id)
                    if (filesActiveTabId === id) {
                      setFilesActiveTabId(next[next.length - 1]?.id ?? null)
                    }
                    return next
                  })
                }}
                onSelectTab={setFilesActiveTabId}
                onToggleFull={() => setFilesFull((full) => !full)}
                onClose={closeFilesDrawer}
                className="h-full w-full"
              />
            </div>
          ) : (
            <div className="flex w-[26rem] max-w-[60vw] flex-none animate-in fade-in slide-in-from-right-2 duration-200 ease-glass">
              <SessionDrawer
                project={filesProject}
                tabs={filesTabs}
                activeTabId={filesActiveTabId}
                workspaceRoots={filesRoots}
                onOpenWorkspaceFile={openWorkspaceFile}
                onNavigateFiles={navigateFilesTab}
                onOpenTool={openFilesTool}
                onCloseTab={(id) => {
                  setFilesTabs((current) => {
                    const next = current.filter((tab) => tab.id !== id)
                    if (filesActiveTabId === id) {
                      setFilesActiveTabId(next[next.length - 1]?.id ?? null)
                    }
                    return next
                  })
                }}
                onSelectTab={setFilesActiveTabId}
                onToggleFull={() => setFilesFull((full) => !full)}
                onClose={closeFilesDrawer}
                className="h-full w-full"
              />
            </div>
          )
        ) : null}
      </div>

      {/* 设置页覆盖层。Esc capture 拦截：设置页内无 Radix 弹层时不再放行到
          会话页 / 侧栏的全局监听（避免后台生成被误中断、抽屉被误收起） */}
      {settingsOpen ? (
        <div
          className="absolute inset-0 z-40 p-3"
          data-settings-overlay="true"
          onKeyDownCapture={(event) => {
            if (event.key !== "Escape") {
              return
            }
            const floatingOpen = document.querySelector(
              '[data-slot="popover-content"][data-state="open"], [data-slot="dialog-content"][data-state="open"]'
            )
            if (floatingOpen) {
              return
            }
            event.stopPropagation()
            event.preventDefault()
          }}
        >
          <div className="page-in h-full w-full">
            <SettingsPage
              // 每次直达请求都重挂载：只按分区值做 key 时，「页内切到别的分区后
              // 再点回原分区」的值与上次相同，React 会跳过更新（按钮看起来没反应）
              key={`${settingsSection ?? "general"}:${settingsRequest}`}
              onBack={backToHome}
              initialSection={settingsSection ?? undefined}
            />
          </div>
        </div>
      ) : null}

      <ProjectDialog
        state={projectDialog}
        onClose={() => setProjectDialog(null)}
      />

      {/* 任务搜索弹窗（B-16）：条件挂载，关闭即重置关键词与当前项 */}
      {searchOpen ? (
        <SessionSearchDialog
          onClose={() => setSearchOpen(false)}
          onSelect={handleSearchSelect}
        />
      ) : null}

      {/* 关闭确认（B-21 修订）：三态为「每次询问」时由 Rust 事件打开 */}
      {closePromptOpen ? (
        <CloseConfirmDialog onCancel={() => setClosePromptOpen(false)} />
      ) : null}
    </div>
  )
}
