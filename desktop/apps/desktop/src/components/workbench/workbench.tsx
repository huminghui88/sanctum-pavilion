import { useCallback, useEffect, useRef, useState } from "react"
import { Plus, Settings } from "lucide-react"
import { cn } from "cn"

import { ChatView } from "@/components/chat/chat-view"
import { Composer, type ComposerHandle } from "./composer"
import { CollapseToggle } from "./sidebar"
import { Greeting } from "./greeting"
import { ProjectDialog, type ProjectDialogState } from "./project-dialog"
import { Sidebar } from "./sidebar"
import { SettingsPage } from "@/components/settings/settings-page"
import { useToast } from "@/components/toast"
import { loadComposerPrefs, useWorkbench } from "@/lib/store"
import { Button } from "@workspace/ui/components/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

/** 窄窗口断点：低于该宽度时侧栏自动折叠，展开时以悬浮抽屉呈现 */
const NARROW_QUERY = "(max-width: 1023px)"

/** 侧栏折叠后的左缘窄栏：展开 / 新建任务 / 设置三个入口常驻 */
function CollapsedRail({
  onExpand,
  onNewTask,
  onOpenSettings,
}: {
  onExpand: () => void
  onNewTask: () => void
  onOpenSettings: () => void
}) {
  return (
    <div className="flex w-12 flex-none flex-col items-center gap-1 border-r border-border bg-surface-1 py-3">
      <CollapseToggle
        onToggle={onExpand}
        label="展开侧边栏 Ctrl+B"
        ariaLabel="展开侧边栏"
      />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="新建任务"
            onClick={onNewTask}
          >
            <Plus />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">新建任务 Ctrl+N</TooltipContent>
      </Tooltip>
      <div className="flex-1" />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="设置"
            onClick={onOpenSettings}
          >
            <Settings />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">设置</TooltipContent>
      </Tooltip>
    </div>
  )
}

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
    openSettings,
    closeSettings,
  } = useWorkbench()
  const { toast } = useToast()
  /** 设置页开关直接取 store 的分区请求：侧栏入口与弹层直达共用一条路径 */
  const settingsOpen = settingsSection !== null
  /** 视口是否处于窄窗口 */
  const [narrow, setNarrow] = useState(
    () => window.matchMedia(NARROW_QUERY).matches
  )
  /** 侧栏折叠状态：窄窗口进入时自动置为折叠 */
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => window.matchMedia(NARROW_QUERY).matches
  )
  const [projectDialog, setProjectDialog] = useState<ProjectDialogState | null>(
    null
  )
  const composerRef = useRef<ComposerHandle>(null)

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

  const toggleSidebar = () => {
    setSidebarCollapsed((current) => !current)
  }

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
  }, [])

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
  }, [narrow, sidebarCollapsed])

  /** 开启草稿会话：不落库，项目带入 composer，发送时才创建任务 */
  const startDraft = (projectId: string | null, projectName?: string) => {
    setComposer({ projectId })
    selectSession(null)
    composerRef.current?.startDraft()
    if (projectName) {
      toast("info", `已带入项目「${projectName}」`, "发送第一条消息后任务才会创建")
    }
  }

  /** Ctrl+B 切换侧边栏（设置页打开时不响应） */
  useEffect(() => {
    if (settingsOpen) {
      return undefined
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === "b") {
        event.preventDefault()
        setSidebarCollapsed((current) => !current)
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [settingsOpen])

  const sidebarProps = {
    onToggleCollapsed: toggleSidebar,
    onNewTask: () => startDraft(null),
    onNewSession: (projectId: string) =>
      startDraft(
        projectId,
        projects.find((project) => project.id === projectId)?.name
      ),
    onEditProject: (projectId: string) =>
      setProjectDialog({ type: "edit", projectId }),
    onCreateProject: () => setProjectDialog({ type: "create" }),
    onOpenSettings: () => openSettings("general"),
  }

  return (
    // 侧栏与窗口融为一体（面板表面 + 右缘分隔线），不再用带外边距的浮卡。
    // 桌面端高度填满 AppShell 主区（标题栏之下）；原型 web 版此处为 h-svh
    <div className="relative flex h-full">
      {/* 主区包装：display:contents 让子元素直接参与 flex 布局；
          设置页打开时整体隐藏 —— 主页 / 会话页组件实例保留，输入草稿与消息流状态不丢失 */}
      <div className={cn("contents min-h-0 min-w-0", settingsOpen && "hidden")}>
        {!sidebarCollapsed ? (
          narrow ? (
            <>
              {/* 悬浮抽屉：遮罩 + 左缘固定定位，不挤压会话区域 */}
              <div
                aria-hidden
                onClick={toggleSidebar}
                className="fixed inset-0 z-30 bg-(--scrim) animate-in fade-in duration-300"
              />
              <div className="fixed inset-y-0 left-0 z-40 flex animate-in fade-in slide-in-from-left-4 duration-300 ease-glass">
                <Sidebar
                  {...sidebarProps}
                  className="border border-border-strong shadow-(--shadow-overlay)"
                />
              </div>
            </>
          ) : (
            <Sidebar {...sidebarProps} />
          )
        ) : (
          <CollapsedRail
            onExpand={toggleSidebar}
            onNewTask={() => startDraft(null)}
            onOpenSettings={() => openSettings("general")}
          />
        )}

        {selectedSession ? (
          <ChatView
            sessionId={selectedSession.id}
            onCreateProject={() => setProjectDialog({ type: "create" })}
          />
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
                <p className="flex items-center gap-1.5 text-label text-text-3">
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
    </div>
  )
}
