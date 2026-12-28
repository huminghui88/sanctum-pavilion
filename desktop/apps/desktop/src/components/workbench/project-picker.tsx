import { useMemo, useState } from "react"
import { cn } from "cn"
import { CircleSlash, FolderPlus, Folder, Search, X } from "lucide-react"

import { BrandIcon } from "@/components/brand"
import { CheckIcon } from "@workspace/ui/components/check-icon"
import { Input } from "@workspace/ui/components/input"
import {
  Popover,
  PopoverContent,
  PopoverItem,
  PopoverSeparator,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { useWorkbench } from "@/lib/store"

/** Composer 顶行（题签行）的项目选择触发器 */
export function ProjectPickerTrigger({ onCreateProject }: { onCreateProject: () => void }) {
  const { projects, composer, setComposer } = useWorkbench()
  const [open, setOpen] = useState(false)
  const project = projects.find((item) => item.id === composer.projectId)

  return (
    <div className="flex min-w-0 items-center gap-1">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          className={cn(
            "flex h-7 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-md px-2 text-body-sm font-medium outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent aria-expanded:bg-accent",
            project ? "text-foreground" : "text-muted-foreground hover:text-foreground aria-expanded:text-foreground"
          )}
        >
          {project ? (
            <BrandIcon id={project.icon} className="size-4 shrink-0" />
          ) : (
            <Folder className="size-4 shrink-0 text-subtle-foreground" />
          )}
          <span className="min-w-0 truncate">{project ? project.name : "选择项目"}</span>
        </PopoverTrigger>
        <PopoverContent className="w-80 p-0">
          <ProjectPickerBody
            onCreateProject={() => {
              setOpen(false)
              onCreateProject()
            }}
            onPick={() => setOpen(false)}
          />
        </PopoverContent>
      </Popover>
      {project ? (
        <button
          type="button"
          aria-label="取消关联项目"
          title="取消关联项目"
          onClick={() => setComposer({ projectId: null })}
          className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      ) : null}
    </div>
  )
}

function ProjectPickerBody({
  onCreateProject,
  onPick,
}: {
  onCreateProject: () => void
  onPick: () => void
}) {
  const { projects, composer, setComposer } = useWorkbench()
  const [keyword, setKeyword] = useState("")

  const rows = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return projects
      .filter(
        (project) =>
          !kw ||
          project.name.toLowerCase().includes(kw) ||
          project.folders.some((folder) => folder.path.toLowerCase().includes(kw))
      )
      .map((project) => {
        const primary = project.folders.find((folder) => folder.primary)
        return { project, sub: primary?.path ?? "未关联文件夹" }
      })
  }, [projects, keyword])

  return (
    // Radix 可用高度变量：搜索框与底部固定项始终可见，列表区弹性收缩内滚
    <div className="flex max-h-[min(380px,var(--radix-popover-content-available-height,380px))] min-h-0 flex-col">
      <div className="shrink-0 p-2 pb-1">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle-foreground" />
          <Input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索项目"
            aria-label="搜索项目"
            className="h-8 rounded-md pl-8 text-label"
          />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1">
        {projects.length === 0 ? (
          <p className="px-2.5 py-5 text-center text-label leading-relaxed text-subtle-foreground">
            还没有项目，可在下方「创建项目」新建
          </p>
        ) : rows.length === 0 ? (
          <p className="px-2.5 py-5 text-center text-label leading-relaxed text-subtle-foreground">
            没有找到「{keyword.trim()}」
          </p>
        ) : (
          rows.map(({ project, sub }) => {
            const active = composer.projectId === project.id
            return (
              <PopoverItem
                key={project.id}
                active={active}
                onClick={() => {
                  setComposer({ projectId: project.id })
                  onPick()
                }}
              >
                <BrandIcon id={project.icon} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-foreground">{project.name}</span>
                  <span className="block truncate text-label text-subtle-foreground">{sub}</span>
                </span>
                {active ? <CheckIcon /> : null}
              </PopoverItem>
            )
          })
        )}
      </div>
      <PopoverSeparator className="mx-2 my-1" />
      <div className="px-1.5 pb-1.5">
        <PopoverItem onClick={onCreateProject}>
          <FolderPlus className="size-4 text-muted-foreground" />
          创建项目
        </PopoverItem>
        <PopoverItem
          active={composer.projectId === null}
          onClick={() => {
            setComposer({ projectId: null })
            onPick()
          }}
        >
          <CircleSlash className="size-4 text-muted-foreground" />
          <span className="flex-1">不在项目中工作</span>
          {composer.projectId === null ? <CheckIcon /> : null}
        </PopoverItem>
      </div>
    </div>
  )
}
