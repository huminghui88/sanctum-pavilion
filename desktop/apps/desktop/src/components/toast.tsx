import * as React from "react"
import { cn } from "cn"
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
} from "lucide-react"

type ToastKind = "success" | "warning" | "danger" | "info"

type ToastItem = {
  id: number
  kind: ToastKind
  title: string
  desc?: string
}

type ToastContextValue = {
  toast: (kind: ToastKind, title: string, desc?: string) => void
}

const ToastContext = React.createContext<ToastContextValue | undefined>(
  undefined
)

/** 自动关闭时长 */
const TOAST_DURATION = 3600

const TOAST_ICONS: Record<ToastKind, typeof Info> = {
  success: CheckCircle2,
  warning: AlertTriangle,
  danger: AlertCircle,
  info: Info,
}

const TOAST_COLORS: Record<ToastKind, string> = {
  success: "text-status-success",
  warning: "text-status-warning",
  danger: "text-status-danger",
  info: "text-status-info",
}

let toastSeed = 0

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = React.useState<ToastItem[]>([])
  /** 每条通知的计时器；悬停 / 聚焦时暂停并记下剩余时间 */
  const timers = React.useRef(
    new Map<
      number,
      {
        handle: ReturnType<typeof setTimeout>
        due: number
        remaining: number
      }
    >()
  )

  const clearTimer = React.useCallback((id: number) => {
    const entry = timers.current.get(id)
    if (entry) {
      clearTimeout(entry.handle)
      timers.current.delete(id)
    }
  }, [])

  const dismiss = React.useCallback(
    (id: number) => {
      setItems((current) => current.filter((item) => item.id !== id))
      clearTimer(id)
    },
    [clearTimer]
  )

  const schedule = React.useCallback(
    (id: number, delay: number) => {
      const entry = timers.current.get(id)
      if (!entry) {
        return
      }
      clearTimeout(entry.handle)
      entry.remaining = delay
      entry.due = Date.now() + delay
      entry.handle = setTimeout(() => dismiss(id), delay)
    },
    [dismiss]
  )

  const toast = React.useCallback(
    (kind: ToastKind, title: string, desc?: string) => {
      const id = ++toastSeed
      setItems((current) => [...current.slice(-3), { id, kind, title, desc }])
      timers.current.set(id, {
        handle: undefined as unknown as ReturnType<typeof setTimeout>,
        due: 0,
        remaining: TOAST_DURATION,
      })
      schedule(id, TOAST_DURATION)
    },
    [schedule]
  )

  /** 悬停或键盘聚焦时暂停全部计时，离开后从剩余时间继续 */
  const pauseAll = React.useCallback(() => {
    for (const entry of timers.current.values()) {
      clearTimeout(entry.handle)
      entry.remaining = Math.max(0, entry.due - Date.now())
    }
  }, [])
  const resumeAll = React.useCallback(() => {
    for (const [id, entry] of timers.current) {
      schedule(id, entry.remaining)
    }
  }, [schedule])

  React.useEffect(() => {
    const pending = timers.current
    return () => {
      for (const entry of pending.values()) {
        clearTimeout(entry.handle)
      }
      pending.clear()
    }
  }, [])

  const value = React.useMemo(() => ({ toast }), [toast])

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-label="通知"
        onMouseEnter={pauseAll}
        onMouseLeave={resumeAll}
        onFocus={pauseAll}
        onBlur={resumeAll}
        className="pointer-events-none fixed top-[4.25rem] right-4 z-70 flex w-[min(340px,calc(100vw-32px))] flex-col gap-2"
      >
        {items.map((item) => {
          const Icon = TOAST_ICONS[item.kind]
          return (
            <div
              key={item.id}
              role="status"
              className="surface-overlay pointer-events-auto flex items-start gap-2.5 rounded-xl p-3 animate-in fade-in slide-in-from-top-2 duration-(--duration-enter) ease-glass"
            >
              <Icon
                className={cn(
                  "mt-0.5 size-4 shrink-0",
                  TOAST_COLORS[item.kind]
                )}
              />
              <div className="min-w-0 flex-1">
                <p className="text-body-sm leading-snug font-semibold text-foreground">
                  {item.title}
                </p>
                {item.desc ? (
                  <p className="mt-1 text-label leading-relaxed whitespace-pre-line text-muted-foreground">
                    {item.desc}
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                aria-label="关闭通知"
                onClick={() => dismiss(item.id)}
                className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground transition-colors duration-(--duration-instant) ease-glass hover:bg-accent hover:text-foreground [&_svg]:size-3.5"
              >
                <X />
              </button>
            </div>
          )
        })}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  const context = React.useContext(ToastContext)

  if (context === undefined) {
    throw new Error("useToast must be used within ToastProvider")
  }

  return context
}
