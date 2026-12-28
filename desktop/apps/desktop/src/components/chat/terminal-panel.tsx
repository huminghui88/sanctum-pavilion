import * as React from "react"
import { Eraser, RotateCcw, Square } from "lucide-react"
import { FitAddon } from "@xterm/addon-fit"
import { Terminal, type ITheme } from "@xterm/xterm"
import { cn } from "cn"

import { Button } from "@workspace/ui/components/button"
import {
  terminalClose,
  terminalOpen,
  terminalResize,
  terminalWrite,
  type TerminalEvent,
} from "@/lib/tauri"
import {
  clampTerminalSize,
  createTerminalResizeQueue,
  decodeTerminalData,
  formatTerminalExit,
  shellDisplayName,
} from "@/lib/terminal"

/** 与 ZCode 默认终端字体栈一致（Windows 优先 Consolas / Cascadia Mono） */
const TERMINAL_FONT_FAMILY =
  "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Monaco, Consolas, 'Cascadia Mono', 'JetBrains Mono', monospace"

/** 隐藏 / 不可见时 fit 得到 0 尺寸，需要跳过 */
const FIT_THROTTLE_MS = 200

type TerminalPhase = "idle" | "starting" | "running" | "exited" | "error"
type ResizeQueue = ReturnType<typeof createTerminalResizeQueue>

function normalizeCssColor(value: string, fallback: string): string {
  const canvas = document.createElement("canvas")
  const context = canvas.getContext("2d")
  if (!context) {
    return fallback
  }
  context.fillStyle = fallback
  context.fillStyle = value
  const resolved = context.fillStyle
  return typeof resolved === "string" ? resolved : fallback
}

function cssVarColor(name: string, fallback: string): string {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return raw ? normalizeCssColor(raw, fallback) : fallback
}

/** 主题色从全局 CSS 变量读取：明暗切换时由 MutationObserver 重设 */
function readTerminalTheme(): ITheme {
  const background = cssVarColor("--sidebar", "#f7f7f7")
  return {
    background,
    foreground: cssVarColor("--foreground", "#111111"),
    cursor: cssVarColor("--brand", "#b5371a"),
    cursorAccent: background,
    selectionBackground: cssVarColor("--selection", "rgba(181, 55, 26, 0.26)"),
  }
}

/** 终端面板（A-07）：完整 PTY 常驻 shell + xterm。
 *  关闭抽屉 / 切页签时保持挂载（PTY 与滚动历史保活），仅关终端页签 / 切会话时销毁。 */
export function TerminalPanel({
  sessionId,
  workspaceRoots,
  path,
  active = true,
  visible = true,
  focusSeq = 0,
}: {
  /** 会话 id（无项目会话用它定位 scratch）；项目级文件抽屉为空时仅在项目根内执行 */
  sessionId?: string
  workspaceRoots: string[]
  /** 启动目录提示（项目主目录；无项目时为空，后端使用会话 scratch） */
  path: string | null
  /** 页签可见（抽屉内的 display 切换） */
  active?: boolean
  /** 抽屉本身可见（关闭抽屉时仍挂载但隐藏，保活 PTY） */
  visible?: boolean
  /** Ctrl + 反引号 打开的聚焦信号（递增触发） */
  focusSeq?: number
}) {
  const [phase, setPhase] = React.useState<TerminalPhase>("idle")
  const [shell, setShell] = React.useState<string | null>(null)
  const [cwd, setCwd] = React.useState<string | null>(null)
  const [exitText, setExitText] = React.useState<string | null>(null)
  const [errorText, setErrorText] = React.useState<string | null>(null)

  const containerRef = React.useRef<HTMLDivElement>(null)
  const hostRef = React.useRef<HTMLDivElement>(null)
  const termRef = React.useRef<Terminal | null>(null)
  const fitRef = React.useRef<FitAddon | null>(null)
  const ptyIdRef = React.useRef<string | null>(null)
  const aliveRef = React.useRef(false)
  /** 正在启动 open 的挂载代际：StrictMode 双挂载时允许新代际立即重新启动 */
  const openingLifecycleRef = React.useRef<number | null>(null)
  /** 本次 open 是否已收到 exit / error（shell 秒退时避免 open 结果把状态改回 running） */
  const sawExitRef = React.useRef(false)
  const sawErrorRef = React.useRef(false)
  /** 挂载代际：StrictMode 双挂载 / 关闭后晚到的 open 结果按代际丢弃 */
  const lifecycleRef = React.useRef(0)
  const resizeQueueRef = React.useRef<ResizeQueue | null>(null)
  const lastFocusSeqRef = React.useRef(0)
  const fitTimerRef = React.useRef<number | null>(null)
  const fitRafRef = React.useRef<number | null>(null)

  const fitIfVisible = React.useCallback(() => {
    const host = hostRef.current
    const fit = fitRef.current
    if (!host || !fit || host.clientWidth <= 0 || host.clientHeight <= 0) {
      return
    }
    try {
      fit.fit()
    } catch {
      // 隐藏瞬间 / 字体未就绪时 fit 可能抛错，下一次 ResizeObserver 会重试
    }
  }, [])

  const scheduleFit = React.useCallback(() => {
    if (fitTimerRef.current !== null) {
      window.clearTimeout(fitTimerRef.current)
    }
    fitTimerRef.current = window.setTimeout(() => {
      fitTimerRef.current = null
      if (fitRafRef.current !== null) {
        window.cancelAnimationFrame(fitRafRef.current)
      }
      fitRafRef.current = window.requestAnimationFrame(() => {
        fitRafRef.current = null
        fitIfVisible()
        const term = termRef.current
        if (term) {
          resizeQueueRef.current?.push(term.cols, term.rows)
        }
      })
    }, FIT_THROTTLE_MS)
  }, [fitIfVisible])

  // xterm 实例与 DOM / 主题 / 尺寸观察（只在挂载时创建一次）
  React.useEffect(() => {
    const host = hostRef.current
    if (!host) {
      return
    }
    lifecycleRef.current += 1
    const term = new Terminal({
      fontSize: 13,
      fontFamily: TERMINAL_FONT_FAMILY,
      cursorBlink: true,
      scrollback: 5000,
      rightClickSelectsWord: true,
      theme: readTerminalTheme(),
      // ConPTY 下的 reflow / 光标行为与普通 PTY 不同；Windows 固定 ConPTY
      windowsPty: navigator.userAgent.toLowerCase().includes("windows")
        ? { backend: "conpty" }
        : undefined,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    termRef.current = term
    fitRef.current = fit

    const dataDisposable = term.onData((data) => {
      const id = ptyIdRef.current
      if (id && aliveRef.current) {
        void terminalWrite(id, data).catch(() => {})
      }
    })

    // Ctrl/Cmd+C 有选区时复制；无选区交给 xterm 发 \x03（SIGINT）
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") {
        return true
      }
      const modifier = event.ctrlKey || event.metaKey
      // Ctrl + 反引号是全局「打开 / 聚焦终端」：不把它当输入发给 shell
      if (modifier && (event.key === "`" || event.code === "Backquote")) {
        return false
      }
      if (modifier && event.key.toLowerCase() === "c" && term.hasSelection()) {
        void navigator.clipboard.writeText(term.getSelection()).catch(() => {})
        return false
      }
      return true
    })

    resizeQueueRef.current = createTerminalResizeQueue(async (size) => {
      const id = ptyIdRef.current
      if (!id) {
        return
      }
      await terminalResize(id, size.cols, size.rows)
    })

    const applyTheme = () => {
      term.options.theme = readTerminalTheme()
    }
    const themeObserver = new MutationObserver(applyTheme)
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    })

    const resizeObserver = new ResizeObserver(scheduleFit)
    const container = containerRef.current
    if (container) {
      resizeObserver.observe(container)
    }
    fitIfVisible()

    return () => {
      lifecycleRef.current += 1
      themeObserver.disconnect()
      resizeObserver.disconnect()
      dataDisposable.dispose()
      resizeQueueRef.current?.dispose()
      resizeQueueRef.current = null
      if (fitTimerRef.current !== null) {
        window.clearTimeout(fitTimerRef.current)
        fitTimerRef.current = null
      }
      if (fitRafRef.current !== null) {
        window.cancelAnimationFrame(fitRafRef.current)
        fitRafRef.current = null
      }
      const id = ptyIdRef.current
      ptyIdRef.current = null
      aliveRef.current = false
      if (id) {
        void terminalClose(id).catch(() => {})
      }
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [fitIfVisible, scheduleFit])

  const openSession = React.useCallback(async () => {
    const term = termRef.current
    const fit = fitRef.current
    const lifecycle = lifecycleRef.current
    if (!term || !fit || ptyIdRef.current) {
      return
    }
    if (openingLifecycleRef.current === lifecycle) {
      return
    }
    openingLifecycleRef.current = lifecycle
    sawExitRef.current = false
    sawErrorRef.current = false
    setPhase("starting")
    setExitText(null)
    setErrorText(null)

    // 对齐 ZCode：先 fit 再 create，避免首屏按默认 80x24 重排
    fitIfVisible()
    const size = clampTerminalSize(term.cols, term.rows)

    const handleEvent = (event: TerminalEvent) => {
      if (lifecycleRef.current !== lifecycle) {
        return
      }
      if (event.kind === "started") {
        // 必须先拿到 id：xterm 收到 DSR 查询会立刻在 onData 里回 CPR
        ptyIdRef.current = event.id
        aliveRef.current = true
        setShell(event.shell)
        setCwd(event.cwd)
        setPhase("running")
        return
      }
      if (event.kind === "data") {
        term.write(decodeTerminalData(event.data))
        return
      }
      if (event.kind === "error") {
        sawErrorRef.current = true
        aliveRef.current = false
        setPhase("error")
        setErrorText(event.message)
        term.writeln(`\r\n\x1b[31m${event.message}\x1b[0m`)
        return
      }
      sawExitRef.current = true
      aliveRef.current = false
      setPhase("exited")
      setExitText(formatTerminalExit(event.exitCode, event.signal))
      const id = ptyIdRef.current
      ptyIdRef.current = null
      if (id) {
        void terminalClose(id).catch(() => {})
      }
    }

    try {
      const result = await terminalOpen(
        {
          sessionId: sessionId ?? "",
          workspaceRoots,
          cols: size.cols,
          rows: size.rows,
        },
        handleEvent
      )
      if (lifecycleRef.current !== lifecycle) {
        // StrictMode 首次挂载 / 面板已销毁：晚到的会话立即回收
        void terminalClose(result.id).catch(() => {})
        return
      }
      if (sawExitRef.current || sawErrorRef.current) {
        // shell 在 open 返回前已退出 / 读端报错：exit / error 分支已收口
        return
      }
      if (!ptyIdRef.current) {
        ptyIdRef.current = result.id
      }
      aliveRef.current = true
      setShell(result.shell)
      setCwd(result.cwd)
      setPhase("running")
      // shell 启动后按真实尺寸再同步一次（首帧字体 / 滚动条宽度可能有差异）
      window.requestAnimationFrame(() => {
        if (lifecycleRef.current !== lifecycle) {
          return
        }
        fitIfVisible()
        const current = termRef.current
        if (current) {
          resizeQueueRef.current?.push(current.cols, current.rows)
        }
      })
    } catch (error) {
      if (lifecycleRef.current !== lifecycle) {
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      setPhase("error")
      setErrorText(message)
      term.writeln(`\r\n\x1b[31m终端启动失败：${message}\x1b[0m`)
    } finally {
      if (openingLifecycleRef.current === lifecycle) {
        openingLifecycleRef.current = null
      }
    }
  }, [sessionId, workspaceRoots, fitIfVisible])

  // 首次可见 + 聚焦该页签时才启动；启动后隐藏 / 切页签都不结束
  React.useEffect(() => {
    if (!visible || !active) {
      return
    }
    if (ptyIdRef.current || openingLifecycleRef.current === lifecycleRef.current) {
      return
    }
    void openSession()
  }, [visible, active, openSession])

  // 抽屉重新展开 / 切回终端页签：按新尺寸重排并聚焦
  React.useEffect(() => {
    if (!visible || !active) {
      return undefined
    }
    const timer = window.setTimeout(() => {
      fitIfVisible()
      termRef.current?.focus()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [visible, active, fitIfVisible])

  // Ctrl + 反引号：抽屉已打开且终端页签已激活时，仅聚焦
  React.useEffect(() => {
    if (focusSeq <= lastFocusSeqRef.current) {
      return
    }
    lastFocusSeqRef.current = focusSeq
    if (!visible || !active) {
      return
    }
    fitIfVisible()
    termRef.current?.focus()
  }, [focusSeq, visible, active, fitIfVisible])

  const clear = () => {
    termRef.current?.clear()
    termRef.current?.focus()
  }

  const stop = React.useCallback(() => {
    const id = ptyIdRef.current
    ptyIdRef.current = null
    aliveRef.current = false
    if (id) {
      void terminalClose(id).catch(() => {})
    }
    setPhase("exited")
    setExitText("已手动停止")
    termRef.current?.writeln("\r\n\x1b[2m[终端已停止]\x1b[0m")
  }, [])

  const restart = React.useCallback(() => {
    if (openingLifecycleRef.current === lifecycleRef.current) {
      return
    }
    const id = ptyIdRef.current
    ptyIdRef.current = null
    aliveRef.current = false
    if (id) {
      void terminalClose(id).catch(() => {})
    }
    termRef.current?.reset()
    setExitText(null)
    setErrorText(null)
    // 等 reset 写入队列后再启动，避免旧会话的换行 / 清屏混进新提示符
    window.requestAnimationFrame(() => {
      termRef.current?.focus()
      void openSession()
    })
  }, [openSession])

  const statusText =
    phase === "starting"
      ? "正在启动…"
      : phase === "running"
        ? "运行中"
        : phase === "error"
          ? (errorText ?? "启动失败")
          : phase === "exited"
            ? (exitText ?? "已退出")
            : "待启动"
  const busy = phase === "starting" || phase === "running"
  const location = cwd ?? path ?? "临时工作区"

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col" data-terminal-panel="">
      <div className="min-h-0 flex-1 overflow-hidden bg-sidebar px-2 pt-2">
        <div ref={hostRef} className="h-full w-full" aria-label="终端" />
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-1.5 text-label text-subtle-foreground">
        <span className="shrink-0 font-medium text-muted-foreground">
          {shell ? shellDisplayName(shell) : "终端"}
        </span>
        <span
          className="min-w-0 flex-1 truncate"
          title={`终端启动目录：${location}（shell 内 cd 不更新此显示）`}
        >
          {location}
        </span>
        <span
          className={cn(
            "min-w-0 max-w-[45%] shrink-0 truncate",
            phase === "error" ? "text-warning" : "text-subtle-foreground"
          )}
          title={statusText}
        >
          {statusText}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="清屏"
          title="清屏（只清当前视图，history 仍在向上滚动）"
          onClick={clear}
          className="text-muted-foreground"
        >
          <Eraser className="size-3.5" />
        </Button>
        {busy ? (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="结束终端"
            title="结束 shell 与子进程树"
            onClick={stop}
            disabled={phase === "starting"}
            className="text-muted-foreground"
          >
            <Square className="size-3.5" />
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="重启终端"
            title="开启新的 shell 会话"
            onClick={restart}
            className="text-muted-foreground"
          >
            <RotateCcw className="size-3.5" />
          </Button>
        )}
      </div>
    </div>
  )
}
