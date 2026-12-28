import * as React from "react"
import { Search, X } from "lucide-react"
import { cn } from "cn"

import {
  Dialog,
  DialogBody,
  DialogCloseButton,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"

import { formatRelativeTime } from "@/lib/format"
import {
  recentSessions,
  searchSessions,
  type SearchRange,
  type SessionSearchHit,
} from "@/lib/session-search"
import { useWorkbench } from "@/lib/store"

/** 命中高亮：中性字重 + 下划线，不占用朱砂强调色 */
function HighlightedText({
  text,
  ranges,
}: {
  text: string
  ranges: SearchRange[]
}) {
  if (ranges.length === 0) {
    return <>{text}</>
  }
  const parts: React.ReactNode[] = []
  let cursor = 0
  ranges.forEach((range, index) => {
    if (range.start > cursor) {
      parts.push(text.slice(cursor, range.start))
    }
    parts.push(
      <mark
        key={`${range.start}-${index}`}
        className="bg-transparent font-semibold text-foreground underline decoration-input underline-offset-2"
      >
        {text.slice(range.start, range.end)}
      </mark>
    )
    cursor = range.end
  })
  if (cursor < text.length) {
    parts.push(text.slice(cursor))
  }
  return <>{parts}</>
}

/**
 * 任务搜索弹窗（B-16）：侧栏入口 / Ctrl+F 打开，内存过滤标题与消息正文。
 * 关闭即卸载，关键词与当前项自然重置；结果点击交给父组件打开会话并定位。
 */
export function SessionSearchDialog({
  onClose,
  onSelect,
}: {
  onClose: () => void
  onSelect: (hit: SessionSearchHit) => void
}) {
  const { sessions, projects } = useWorkbench()
  const [query, setQuery] = React.useState("")
  /**
   * 搜索数据快照：打开与每次输入时取最新 sessions。
   * 不用 sessions 直接做 useMemo 依赖——流式生成每个 token 都会换新数组，
   * 弹窗开着的整段时间会被无意义地全量重扫。
   */
  const [dataset, setDataset] = React.useState(sessions)
  const [activeIndex, setActiveIndex] = React.useState(0)
  const deferredQuery = React.useDeferredValue(query)
  const trimmed = deferredQuery.trim()
  const results = React.useMemo(
    () => (trimmed ? searchSessions(dataset, trimmed) : recentSessions(dataset)),
    [dataset, trimmed]
  )
  const active =
    results.length === 0 ? -1 : Math.min(activeIndex, results.length - 1)
  const activeRowRef = React.useRef<HTMLButtonElement | null>(null)
  const inputRef = React.useRef<HTMLInputElement>(null)

  // 当前项始终留在列表可视区内（键盘上下键 / 鼠标悬停 / 换关键词后回顶）
  React.useEffect(() => {
    activeRowRef.current?.scrollIntoView({ block: "nearest" })
  }, [active, results.length, trimmed])

  const projectName = (projectId: string | null) => {
    if (!projectId) {
      return "不在项目中"
    }
    return projects.find((project) => project.id === projectId)?.name ?? "不在项目中"
  }

  const updateQuery = (next: string) => {
    setDataset(sessions)
    setQuery(next)
    setActiveIndex(0)
  }

  const select = (hit: SessionSearchHit | undefined) => {
    if (hit) {
      onSelect(hit)
    }
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // 输入法组字期间 ↑↓ / Enter 属于候选词操作，整体避让（与 Composer 同口径）
    const composing =
      event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
    if (composing) {
      return
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (results.length === 0) {
        return
      }
      event.preventDefault()
      const delta = event.key === "ArrowDown" ? 1 : -1
      setActiveIndex((current) => {
        const base = Math.min(current, results.length - 1)
        return (base + delta + results.length) % results.length
      })
      return
    }
    if (event.key === "Enter") {
      if (results.length === 0) {
        return
      }
      event.preventDefault()
      select(results[active])
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) {
          onClose()
        }
      }}
    >
      <DialogContent
        className="w-[min(560px,calc(100vw-32px))] gap-3"
        // 头部关闭钮先于输入框出现在 DOM，显式把打开焦点交给搜索框
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          inputRef.current?.focus()
        }}
      >
        <DialogHeader>
          <div className="min-w-0">
            <DialogTitle>搜索任务</DialogTitle>
            <DialogDescription>搜索任务标题与消息内容</DialogDescription>
          </div>
          <DialogCloseButton />
        </DialogHeader>

        <div className="relative shrink-0">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle-foreground" />
          <Input
            ref={inputRef}
            autoFocus
            value={query}
            onChange={(event) => updateQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="搜索任务标题与消息内容"
            aria-label="搜索任务"
            aria-keyshortcuts="Control+F"
            className="h-9 pr-9 pl-8"
          />
          {query ? (
            <button
              type="button"
              aria-label="清空搜索"
              // 不抢输入框焦点：清空后可直接继续输入
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                updateQuery("")
                inputRef.current?.focus()
              }}
              className="absolute top-1/2 right-2 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>

        <DialogBody className="min-h-[12rem] gap-0.5">
          {results.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 py-8 text-center">
              <span className="grid size-9 place-items-center rounded-lg border border-border bg-card text-subtle-foreground">
                <Search className="size-4" />
              </span>
              <p className="text-body-sm font-medium text-muted-foreground">
                {trimmed ? `没有找到「${trimmed}」` : "还没有任务"}
              </p>
              <p className="text-label text-subtle-foreground">
                {trimmed
                  ? "换个关键词，或检查消息内容"
                  : "新建任务后即可在这里搜索"}
              </p>
            </div>
          ) : (
            results.map((hit, index) => {
              const selected = index === active
              return (
                <button
                  key={hit.sessionId}
                  type="button"
                  ref={selected ? activeRowRef : undefined}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => select(hit)}
                  className={cn(
                    "flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left outline-none transition-colors duration-(--duration-instant) ease-glass",
                    selected ? "bg-accent-strong" : "hover:bg-accent"
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-body-sm font-medium text-foreground">
                      <HighlightedText text={hit.title} ranges={hit.titleRanges} />
                    </span>
                    <span className="max-w-[45%] shrink-0 truncate text-label text-subtle-foreground">
                      {projectName(hit.projectId)} ·{" "}
                      {formatRelativeTime(hit.updatedAt)}
                    </span>
                  </span>
                  {hit.snippet ? (
                    <span className="line-clamp-2 text-label leading-relaxed text-subtle-foreground">
                      <HighlightedText
                        text={hit.snippet.text}
                        ranges={hit.snippet.ranges}
                      />
                    </span>
                  ) : trimmed ? (
                    <span className="text-label text-subtle-foreground">标题命中</span>
                  ) : null}
                </button>
              )
            })
          )}
        </DialogBody>

        <div className="flex shrink-0 items-center justify-between gap-2 text-caption text-subtle-foreground">
          <span>{trimmed ? `${results.length} 个结果` : "最近任务"}</span>
          <span className="flex items-center gap-1.5">
            <span>
              <kbd className="kbd">↑↓</kbd> 选择
            </span>
            <span>
              <kbd className="kbd">Enter</kbd> 打开
            </span>
            <span>
              <kbd className="kbd">Esc</kbd> 关闭
            </span>
          </span>
        </div>
      </DialogContent>
    </Dialog>
  )
}
