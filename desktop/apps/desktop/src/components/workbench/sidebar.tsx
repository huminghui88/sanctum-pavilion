import { useMemo, useState, type ReactNode } from "react"
import { cn } from "cn"
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Ellipsis,
  Folder,
  Mail,
  MailOpen,
  MessageSquarePlus,
  Pencil,
  Pin,
  PinOff,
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
import {
  orphanSessions as deriveOrphanSessions,
  partitionSessions,
  sessionsForProject,
} from "@/lib/session-list"
import type { Project, Session } from "@/lib/types"

/** 任务行文字的左缩进：与项目行的项目名对齐 */
const TASK_INDENT = "pl-12"
/** 「已归档」折叠态的 localStorage 键（默认隐藏） */
const SHOW_ARCHIVED_KEY = "fangcun-show-archived"

/** 任务行：选中 / 双击重命名 + 行尾「⋯」操作菜单，互不嵌套 */
function SessionRow({ session }: { session: Session }) {
  const {
    selectedSessionId,
    selectSession,
    deleteSession,
    pinSession,
    archiveSession,
    markSessionUnread,
    markSessionRead,
  } = useWorkbench()
  const { toast } = useToast()
  const [menuOpen, setMenuOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const selected = selectedSessionId === session.id
  const running = session.status === "running"
  const unread = !session.archived && session.unreadAt !== undefined

  const closeMenu = () => {
    setMenuOpen(false)
    setConfirmDelete(false)
  }

  /** 先收起菜单再执行；打开弹窗的动作要等弹层退场、焦点归还后再触发 */
  const run = (action: () => void) => {
    closeMenu()
    action()
  }
  const runAfterClose = (action: () => void) => {
    closeMenu()
    window.setTimeout(action, 240)
  }

  const remove = () => {
    deleteSession(session.id)
    toast("info", "任务已删除", `「${session.title}」已从任务列表移除`)
  }

  const togglePin = () =>
    run(() => {
      const next = !session.pinned
      pinSession(session.id, next)
      toast("info", next ? "已置顶任务" : "已取消置顶", `「${session.title}」`)
    })

  const toggleArchive = () =>
    run(() => {
      const next = !session.archived
      archiveSession(session.id, next)
      toast(
        "info",
        next ? "任务已归档" : "已取消归档",
        next
          ? `可在侧栏「已归档」中查看「${session.title}」`
          : `「${session.title}」已回到任务列表`
      )
    })

  const toggleUnread = () =>
    run(() => {
      if (session.unreadAt !== undefined) {
        markSessionRead(session.id)
        toast("info", "已标记为已读", `「${session.title}」`)
      } else {
        markSessionUnread(session.id)
        toast("info", "已标记为未读", `「${session.title}」`)
      }
    })

  return (
    // 行容器不带交互语义；选中态 = 左侧朱砂线 + 轻底
    <div
      className={cn(
        "group/row relative flex h-[1.875rem] items-center rounded-md transition-colors duration-(--duration-instant) ease-glass",
        selected ? "bg-accent-strong" : "hover:bg-accent"
      )}
    >
      {selected ? (
        <span
          aria-hidden="true"
          className="absolute inset-y-1 left-0 w-[3px] rounded-full bg-accent"
        />
      ) : null}
      {/* 状态点（B-17）：未读优先于运行中（ZCode error > unread > loading 的无 error 版）；
          归档行不显示未读点 */}
      {unread ? (
        <span
          aria-hidden="true"
          title="未读"
          className="absolute left-[1.875rem] size-1.5 shrink-0 rounded-full bg-status-info"
        />
      ) : running ? (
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
              ? "text-foreground"
              : "text-muted-foreground group-hover/row:text-foreground"
          )}
        >
          {session.title}
        </span>
      </button>
      {/* 行尾槽位：时间 + 「⋯」操作菜单（时间在悬停 / 聚焦时淡出，槽位宽度不变） */}
      <div className="group/tail relative flex h-6 w-12 shrink-0 items-center">
        <span className="ml-auto pr-1.5 text-label text-subtle-foreground transition-opacity duration-(--duration-instant) ease-glass group-hover/row:opacity-0 group-focus-within/row:opacity-0">
          {formatRelativeTime(session.updatedAt)}
        </span>
        <Popover
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open)
            if (!open) {
              setConfirmDelete(false)
            }
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={`${session.title} 的任务操作`}
              className={cn(
                "absolute top-1/2 right-0 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-[opacity,color,background-color] duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground",
                "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 aria-expanded:bg-accent-strong aria-expanded:text-foreground aria-expanded:opacity-100"
              )}
            >
              <Ellipsis className="size-4" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-52">
            {confirmDelete ? (
              <div className="flex flex-col gap-2.5 px-1.5 py-1">
                <p className="text-body-sm font-semibold text-foreground">
                  删除该任务？
                </p>
                <p className="text-label leading-relaxed text-muted-foreground">
                  「{session.title}」及其全部对话记录将被删除，操作不可恢复。
                </p>
                <div className="flex justify-end gap-1.5">
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setConfirmDelete(false)}
                  >
                    取消
                  </Button>
                  <Button
                    variant="destructive"
                    size="xs"
                    onClick={() => {
                      closeMenu()
                      remove()
                    }}
                  >
                    删除
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {!session.archived ? (
                  <PopoverItem onClick={togglePin}>
                    {session.pinned ? (
                      <PinOff className="size-4" />
                    ) : (
                      <Pin className="size-4" />
                    )}
                    {session.pinned ? "取消置顶" : "置顶"}
                  </PopoverItem>
                ) : null}
                <PopoverItem onClick={() => runAfterClose(() => setRenameOpen(true))}>
                  <Pencil className="size-4" />
                  重命名
                </PopoverItem>
                <PopoverItem
                  disabled={!session.archived && running}
                  title={
                    !session.archived && running
                      ? "运行中的任务不能归档，请先停止"
                      : undefined
                  }
                  onClick={toggleArchive}
                >
                  {session.archived ? (
                    <ArchiveRestore className="size-4" />
                  ) : (
                    <Archive className="size-4" />
                  )}
                  {session.archived ? "取消归档" : "归档"}
                </PopoverItem>
                {!session.archived ? (
                  <PopoverItem onClick={toggleUnread}>
                    {session.unreadAt !== undefined ? (
                      <MailOpen className="size-4" />
                    ) : (
                      <Mail className="size-4" />
                    )}
                    {session.unreadAt !== undefined
                      ? "标记为已读"
                      : "标记为未读"}
                  </PopoverItem>
                ) : null}
                <PopoverSeparator />
                <PopoverItem
                  className="text-status-danger hover:text-status-danger"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 className="size-4" />
                  删除
                </PopoverItem>
              </>
            )}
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
  hasPinnedOnly,
  onNewSession,
  onShowFiles,
  onEditProject,
}: {
  project: Project
  sessions: Session[]
  /** 任务全部被置顶（项目分组为空但置顶区还有本项目任务） */
  hasPinnedOnly: boolean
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
      <div className="group/head relative flex h-8 items-center rounded-md transition-colors duration-(--duration-instant) ease-glass hover:bg-accent">
        <button
          type="button"
          aria-expanded={open}
          onClick={toggle}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left outline-none"
        >
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-subtle-foreground transition-transform duration-(--duration-fast) ease-spring",
              open && "rotate-90"
            )}
          />
          <BrandIcon id={project.icon} />
          <span className="min-w-0 flex-1 truncate text-body-sm font-medium text-foreground">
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
                "mr-1 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-[opacity,color,background-color] duration-(--duration-instant) ease-glass hover:bg-accent-strong hover:text-foreground",
                "opacity-50 group-hover/head:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 aria-expanded:bg-accent-strong aria-expanded:text-foreground"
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
              "flex h-7 items-center gap-1.5 text-label text-subtle-foreground",
              TASK_INDENT
            )}
          >
            {hasPinnedOnly ? (
              "任务已置顶"
            ) : (
              <>
                暂无任务
                <button
                  type="button"
                  onClick={() => onNewSession(project.id)}
                  className="cursor-pointer rounded-sm text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                >
                  新建
                </button>
              </>
            )}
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

/** 分区标题（「置顶」/「项目」/「任务」）：可折叠，行尾带操作按钮 */
function SectionHeader({
  label,
  icon,
  open,
  onToggle,
  action,
}: {
  label: string
  icon?: ReactNode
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
        className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md px-1.5 text-left text-label font-medium tracking-[0.02em] text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:text-foreground focus-visible:text-foreground"
      >
        <ChevronRight
          className={cn(
            "size-3 shrink-0 transition-transform duration-(--duration-fast) ease-spring",
            open && "rotate-90"
          )}
        />
        {icon ? (
          <span aria-hidden="true" className="text-subtle-foreground">
            {icon}
          </span>
        ) : null}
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
  const [pinnedOpen, setPinnedOpen] = useState(true)
  const [projectsOpen, setProjectsOpen] = useState(true)
  const [tasksOpen, setTasksOpen] = useState(true)
  // 「已归档」默认隐藏（B-17）；折叠态持久化在 localStorage
  const [showArchived, setShowArchived] = useState(
    () => localStorage.getItem(SHOW_ARCHIVED_KEY) === "1"
  )

  const { pinned, active, archived } = useMemo(
    () => partitionSessions(sessions),
    [sessions]
  )

  const projectGroups = useMemo<
    { project: Project; items: Session[]; hasPinnedOnly: boolean }[]
  >(
    () =>
      projects.map((project) => {
        const items = sessionsForProject(active, project.id)
        return {
          project,
          items,
          hasPinnedOnly:
            items.length === 0 &&
            pinned.some((session) => session.projectId === project.id),
        }
      }),
    [projects, active, pinned]
  )

  // 不在项目中的任务（含项目已被删除的任务），挂到「任务」分区
  const orphanActive = useMemo(
    () => deriveOrphanSessions(active, projects),
    [active, projects]
  )
  const orphanHasPinnedOnly = useMemo(
    () =>
      orphanActive.length === 0 &&
      pinned.some(
        (session) =>
          session.projectId === null ||
          !projects.some((project) => project.id === session.projectId)
      ),
    [orphanActive.length, pinned, projects]
  )

  const toggleArchived = () => {
    setShowArchived((current) => {
      const next = !current
      localStorage.setItem(SHOW_ARCHIVED_KEY, next ? "1" : "0")
      return next
    })
  }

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
        "flex w-[17rem] shrink-0 flex-col overflow-hidden border-r border-border bg-sidebar",
        className
      )}
    >
      {/* 顶部直接是「新建任务」：品牌与折叠开关已收口到顶栏（logo 悬浮即折叠钮） */}
      <div className="shrink-0 px-2 pt-2 pb-1">
        <button
          type="button"
          onClick={onNewTask}
          className="group/nav flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent focus-visible:bg-accent"
        >
          <Plus className="size-4 shrink-0 text-muted-foreground transition-colors duration-(--duration-instant) ease-glass group-hover/nav:text-foreground" />
          <span className="flex-1 text-body-sm font-medium text-foreground">
            新建任务
          </span>
          <kbd className="kbd">Ctrl N</kbd>
        </button>
        <button
          type="button"
          onClick={onOpenSearch}
          aria-label="搜索任务"
          aria-keyshortcuts="Control+F"
          className="group/nav flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent focus-visible:bg-accent"
        >
          <Search className="size-4 shrink-0 text-muted-foreground transition-colors duration-(--duration-instant) ease-glass group-hover/nav:text-foreground" />
          <span className="flex-1 text-body-sm text-muted-foreground group-hover/nav:text-foreground">
            搜索任务
          </span>
          <kbd className="kbd">Ctrl F</kbd>
        </button>
      </div>

      {/* 置顶区（B-17）→ 项目分组 → 任务（孤儿）→ 已归档（默认隐藏） */}
      <nav
        aria-label="任务列表"
        className="min-h-0 flex-1 overflow-y-auto px-2 pb-2"
      >
        {pinned.length > 0 ? (
          <>
            <SectionHeader
              label="置顶"
              icon={<Pin className="size-3" />}
              open={pinnedOpen}
              onToggle={() => setPinnedOpen((open) => !open)}
            />
            {pinnedOpen ? (
              <div className="flex flex-col">
                {pinned.map((session) => (
                  <SessionRow key={session.id} session={session} />
                ))}
              </div>
            ) : null}
          </>
        ) : null}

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
            <p className="flex h-7 items-center gap-1.5 pl-[1.125rem] text-label text-subtle-foreground">
              还没有项目
              <button
                type="button"
                onClick={onCreateProject}
                className="cursor-pointer rounded-sm text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                新建一个
              </button>
            </p>
          ) : (
            projectGroups.map(({ project, items, hasPinnedOnly }) => (
              <ProjectGroup
                key={project.id}
                project={project}
                sessions={items}
                hasPinnedOnly={hasPinnedOnly}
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
          orphanActive.length === 0 ? (
            <p className="flex h-7 items-center gap-1.5 pl-[1.125rem] text-label text-subtle-foreground">
              {orphanHasPinnedOnly ? (
                "任务已置顶"
              ) : (
                <>
                  暂无任务，按
                  <kbd className="kbd">Ctrl N</kbd>
                  新建
                </>
              )}
            </p>
          ) : (
            <div className="flex flex-col">
              {orphanActive.map((session) => (
                <SessionRow key={session.id} session={session} />
              ))}
            </div>
          )
        ) : null}

        {archived.length > 0 ? (
          <>
            <SectionHeader
              label={`已归档 · ${archived.length}`}
              icon={<Archive className="size-3" />}
              open={showArchived}
              onToggle={toggleArchived}
            />
            {showArchived ? (
              <div className="flex flex-col">
                {archived.map((session) => (
                  <SessionRow key={session.id} session={session} />
                ))}
              </div>
            ) : null}
          </>
        ) : null}
      </nav>

      {/* 底部：设置 */}
      <div className="shrink-0 border-t border-border p-2">
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent focus-visible:bg-accent"
        >
          <Settings className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex-1 text-body-sm font-medium text-muted-foreground">
            设置
          </span>
        </button>
      </div>
    </aside>
  )
}
