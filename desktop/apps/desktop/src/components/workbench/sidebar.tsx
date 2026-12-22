import { useMemo, useState, type ReactNode } from "react"
import { cn } from "cn"
import {
  ChevronRight,
  Ellipsis,
  Folder,
  MessageSquarePlus,
  Pencil,
  Plus,
  Search,
  Settings,
  Trash2,
} from "lucide-react"

import { BrandIcon } from "@/components/brand"
import { SessionRenameDialog } from "@/components/workbench/session-rename-dialog"
import { Button } from "@workspace/ui/components/button"
import {
  Popover,
  PopoverContent,
  PopoverItem,
  PopoverSeparator,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { useToast } from "@/components/toast"
import { useWorkbench } from "@/lib/store"
import { formatRelativeTime } from "@/lib/format"
import type { Project, Session } from "@/lib/types"

/** 任务行文字的左缩进：与项目行的项目名对齐 */
const TASK_INDENT = "pl-12"

/** 任务行：选中 / 双击重命名 + 行尾重命名·删除操作，互不嵌套 */
function SessionRow({ session }: { session: Session }) {
  const { selectedSessionId, selectSession, deleteSession } = useWorkbench()
  const { toast } = useToast()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const selected = selectedSessionId === session.id

  const remove = () => {
    deleteSession(session.id)
    toast("info", "任务已删除", `「${session.title}」已从任务列表移除`)
  }

  return (
    // 行容器不带交互语义；选中态 = 左侧朱砂线 + 轻底
    <div
      className={cn(
        "group/row relative flex h-[1.875rem] items-center rounded-md transition-colors duration-(--duration-instant) ease-glass",
        selected ? "bg-surface-selected" : "hover:bg-surface-hover"
      )}
    >
      {selected ? (
        <span
          aria-hidden="true"
          className="absolute inset-y-1 left-0 w-[3px] rounded-full bg-accent"
        />
      ) : null}
      {session.status === "running" ? (
        <span className="breathe-dot absolute left-[1.875rem] size-1.5 shrink-0 rounded-full bg-status-info" />
      ) : null}
      <button
        type="button"
        onClick={() => selectSession(session.id)}
        onDoubleClick={() => setRenameOpen(true)}
        title="双击重命名"
        aria-current={selected ? "true" : undefined}
        className={cn(
          "flex h-full min-w-0 flex-1 cursor-pointer items-center pr-1 text-left outline-none",
          TASK_INDENT
        )}
      >
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-body-sm transition-colors duration-(--duration-instant) ease-glass",
            selected
              ? "text-text-1"
              : "text-text-2 group-hover/row:text-text-1"
          )}
        >
          {session.title}
        </span>
      </button>
      {/* 行尾槽位：固定两个按钮宽度（时间在下方，悬停淡出）；重命名 / 删除绝对定位覆盖，
          行宽与标题宽度都不变 */}
      <div className="group/tail relative flex h-6 w-12 shrink-0 items-center">
        <span className="ml-auto pr-1.5 text-label text-text-3 transition-opacity duration-(--duration-instant) ease-glass group-hover/row:opacity-0 group-focus-within/row:opacity-0">
          {formatRelativeTime(session.updatedAt)}
        </span>
        <button
          type="button"
          aria-label={`重命名任务 ${session.title}`}
          title="重命名任务"
          onClick={() => setRenameOpen(true)}
          className={cn(
            "absolute top-1/2 right-6 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded-md text-text-3 outline-none transition-[opacity,color,background-color] duration-(--duration-instant) ease-glass hover:bg-surface-hover hover:text-text-1",
            "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100"
          )}
        >
          <Pencil className="size-3.5" />
        </button>
        <Popover open={confirmOpen} onOpenChange={setConfirmOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={`删除任务 ${session.title}`}
              className={cn(
                "absolute top-1/2 right-0 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded-md text-text-3 outline-none transition-[opacity,color,background-color] duration-(--duration-instant) ease-glass hover:bg-surface-hover hover:text-status-danger",
                "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 aria-expanded:text-status-danger"
              )}
            >
              <Trash2 className="size-3.5" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-52">
            <div className="flex flex-col gap-2.5">
              <p className="text-body-sm font-semibold text-text-1">
                删除该任务？
              </p>
              <p className="text-label leading-relaxed text-text-2">
                「{session.title}」及其全部对话记录将被删除，操作不可恢复。
              </p>
              <div className="flex justify-end gap-1.5">
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setConfirmOpen(false)}
                >
                  取消
                </Button>
                <Button
                  variant="destructive"
                  size="xs"
                  onClick={() => {
                    setConfirmOpen(false)
                    remove()
                  }}
                >
                  删除
                </Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
      <SessionRenameDialog
        session={renameOpen ? session : null}
        onClose={() => setRenameOpen(false)}
      />
    </div>
  )
}

function ProjectGroup({
  project,
  sessions,
  onNewSession,
  onShowFiles,
  onEditProject,
}: {
  project: Project
  sessions: Session[]
  onNewSession: (projectId: string) => void
  onShowFiles: (projectId: string) => void
  onEditProject: (projectId: string) => void
}) {
  const [open, setOpen] = useState(true)
  const [menuOpen, setMenuOpen] = useState(false)

  const toggle = () => {
    setOpen((current) => !current)
  }

  /** 先收起菜单再执行；打开弹窗的动作要等弹层退场、焦点归还后再触发 */
  const run = (action: () => void) => {
    setMenuOpen(false)
    action()
  }
  const runAfterClose = (action: () => void) => {
    setMenuOpen(false)
    window.setTimeout(action, 240)
  }

  return (
    <section className="mt-0.5">
      <div className="group/head relative flex h-8 items-center rounded-md transition-colors duration-(--duration-instant) ease-glass hover:bg-surface-hover">
        <button
          type="button"
          aria-expanded={open}
          onClick={toggle}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left outline-none"
        >
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-text-3 transition-transform duration-(--duration-fast) ease-spring",
              open && "rotate-90"
            )}
          />
          <BrandIcon id={project.icon} />
          <span className="min-w-0 flex-1 truncate text-body-sm font-medium text-text-1">
            {project.name}
          </span>
        </button>
        {/* 「⋯」常驻淡显，悬停 / 聚焦 / 打开时提亮；占位固定，项目名宽度不跳动 */}
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={`${project.name} 的更多操作`}
              className={cn(
                "mr-1 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-text-3 outline-none transition-[opacity,color,background-color] duration-(--duration-instant) ease-glass hover:bg-surface-selected hover:text-text-1",
                "opacity-50 group-hover/head:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 aria-expanded:bg-surface-selected aria-expanded:text-text-1"
              )}
            >
              <Ellipsis className="size-4" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-44">
            <PopoverItem onClick={() => run(() => onNewSession(project.id))}>
              <MessageSquarePlus className="size-4" />
              在此新建任务
            </PopoverItem>
            <PopoverItem onClick={() => run(() => onShowFiles(project.id))}>
              <Folder className="size-4" />
              查看源文件夹
            </PopoverItem>
            <PopoverSeparator />
            <PopoverItem
              onClick={() => runAfterClose(() => onEditProject(project.id))}
            >
              <Pencil className="size-4" />
              编辑项目
            </PopoverItem>
          </PopoverContent>
        </Popover>
      </div>
      {open ? (
        sessions.length === 0 ? (
          <p
            className={cn(
              "flex h-7 items-center gap-1.5 text-label text-text-3",
              TASK_INDENT
            )}
          >
            暂无任务
            <button
              type="button"
              onClick={() => onNewSession(project.id)}
              className="cursor-pointer rounded-sm text-text-2 outline-none hover:text-text-1 hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              新建
            </button>
          </p>
        ) : (
          <div className="flex flex-col">
            {sessions.map((session) => (
              <SessionRow key={session.id} session={session} />
            ))}
          </div>
        )
      ) : null}
    </section>
  )
}

/** 分区标题（「项目」/「任务」）：可折叠，行尾带新建按钮（悬停 / 聚焦时出现） */
function SectionHeader({
  label,
  open,
  onToggle,
  action,
}: {
  label: string
  open: boolean
  onToggle: () => void
  action?: ReactNode
}) {
  return (
    <div className="group/section mt-3 flex h-7 items-center pr-0.5 first:mt-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md px-1.5 text-left text-label font-medium tracking-[0.02em] text-text-3 outline-none transition-colors duration-(--duration-instant) ease-glass hover:text-text-1 focus-visible:text-text-1"
      >
        <ChevronRight
          className={cn(
            "size-3 shrink-0 transition-transform duration-(--duration-fast) ease-spring",
            open && "rotate-90"
          )}
        />
        <span>{label}</span>
      </button>
      {action ? (
        <div className="opacity-0 transition-opacity duration-(--duration-instant) ease-glass group-hover/section:opacity-100 focus-within:opacity-100">
          {action}
        </div>
      ) : null}
    </div>
  )
}

export function Sidebar({
  className,
  onNewTask,
  onNewSession,
  onEditProject,
  onCreateProject,
  onOpenSearch,
  onOpenSettings,
  onShowProjectFiles,
}: {
  className?: string
  /** 开启草稿会话（不落库）：清空项目关联并聚焦输入 */
  onNewTask: () => void
  /** 在指定项目中开启草稿会话（项目带入 composer，发送时才落库） */
  onNewSession: (projectId: string) => void
  onEditProject: (projectId: string) => void
  onCreateProject: () => void
  /** 打开任务搜索（B-16：标题 + 消息内容内存过滤） */
  onOpenSearch: () => void
  onOpenSettings: () => void
  /** 查看源文件夹：右侧边栏打开文件树（多根先选根；预览走页签） */
  onShowProjectFiles: (project: Project) => void
}) {
  const { projects, sessions } = useWorkbench()
  const [projectsOpen, setProjectsOpen] = useState(true)
  const [tasksOpen, setTasksOpen] = useState(true)

  const projectGroups = useMemo<{ project: Project; items: Session[] }[]>(
    () =>
      projects.map((project) => ({
        project,
        items: sessions
          .filter((session) => session.projectId === project.id)
          .sort((a, b) => b.updatedAt - a.updatedAt),
      })),
    [projects, sessions]
  )

  // 不在项目中的任务（含项目已被删除的任务），挂到「任务」分区
  const orphanSessions = useMemo(
    () =>
      sessions
        .filter(
          (session) =>
            session.projectId === null ||
            !projects.some((project) => project.id === session.projectId)
        )
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [projects, sessions]
  )

  // 查看源文件夹：交给工作台在右侧边栏打开（文件树 + 页签预览）
  const handleShowFiles = (projectId: string) => {
    const project = projects.find((item) => item.id === projectId)
    if (project) {
      onShowProjectFiles(project)
    }
  }

  return (
    <aside
      className={cn(
        "flex w-[17rem] shrink-0 flex-col overflow-hidden border-r border-border bg-surface-1",
        className
      )}
    >
      {/* 顶部直接是「新建任务」：品牌与折叠开关已收口到顶栏（logo 悬浮即折叠钮） */}
      <div className="shrink-0 px-2 pt-2 pb-1">
        <button
          type="button"
          onClick={onNewTask}
          className="group/nav flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-surface-hover focus-visible:bg-surface-hover"
        >
          <Plus className="size-4 shrink-0 text-text-2 transition-colors duration-(--duration-instant) ease-glass group-hover/nav:text-text-1" />
          <span className="flex-1 text-body-sm font-medium text-text-1">
            新建任务
          </span>
          <kbd className="kbd">Ctrl N</kbd>
        </button>
        <button
          type="button"
          onClick={onOpenSearch}
          aria-label="搜索任务"
          aria-keyshortcuts="Control+F"
          className="group/nav flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-surface-hover focus-visible:bg-surface-hover"
        >
          <Search className="size-4 shrink-0 text-text-2 transition-colors duration-(--duration-instant) ease-glass group-hover/nav:text-text-1" />
          <span className="flex-1 text-body-sm font-medium text-text-2 group-hover/nav:text-text-1">
            搜索任务
          </span>
          <kbd className="kbd">Ctrl F</kbd>
        </button>
      </div>

      {/* 两级分区：项目（含新建项目）/ 任务（不在项目中的任务） */}
      <nav
        aria-label="任务列表"
        className="min-h-0 flex-1 overflow-y-auto px-2 pb-2"
      >
        <SectionHeader
          label="项目"
          open={projectsOpen}
          onToggle={() => setProjectsOpen((open) => !open)}
          action={
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="新建项目"
                  onClick={onCreateProject}
                >
                  <Plus />
                </Button>
              </TooltipTrigger>
              <TooltipContent>新建项目</TooltipContent>
            </Tooltip>
          }
        />
        {projectsOpen ? (
          projectGroups.length === 0 ? (
            <p className="flex h-7 items-center gap-1.5 pl-[1.125rem] text-label text-text-3">
              还没有项目
              <button
                type="button"
                onClick={onCreateProject}
                className="cursor-pointer rounded-sm text-text-2 outline-none hover:text-text-1 hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                新建一个
              </button>
            </p>
          ) : (
            projectGroups.map(({ project, items }) => (
              <ProjectGroup
                key={project.id}
                project={project}
                sessions={items}
                onNewSession={onNewSession}
                onShowFiles={handleShowFiles}
                onEditProject={onEditProject}
              />
            ))
          )
        ) : null}

        <SectionHeader
          label="任务"
          open={tasksOpen}
          onToggle={() => setTasksOpen((open) => !open)}
          action={
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="新建任务"
                  onClick={onNewTask}
                >
                  <Plus />
                </Button>
              </TooltipTrigger>
              <TooltipContent>新建任务</TooltipContent>
            </Tooltip>
          }
        />
        {tasksOpen ? (
          orphanSessions.length === 0 ? (
            <p className="flex h-7 items-center gap-1.5 pl-[1.125rem] text-label text-text-3">
              暂无任务，按
              <kbd className="kbd">Ctrl N</kbd>
              新建
            </p>
          ) : (
            <div className="flex flex-col">
              {orphanSessions.map((session) => (
                <SessionRow key={session.id} session={session} />
              ))}
            </div>
          )
        ) : null}
      </nav>

      {/* 底部：设置 */}
      <div className="shrink-0 border-t border-border p-2">
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-surface-hover focus-visible:bg-surface-hover"
        >
          <Settings className="size-4 shrink-0 text-text-2" />
          <span className="flex-1 text-body-sm font-medium text-text-2">
            设置
          </span>
        </button>
      </div>
    </aside>
  )
}
