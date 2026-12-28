import * as React from "react"
import { AlertTriangle, Copy, RefreshCw } from "lucide-react"
import { cn } from "cn"

import { Button } from "@workspace/ui/components/button"
import { appendBootLog } from "@/lib/boot-log"

type ErrorBoundaryVariant = "page" | "panel"

type ErrorBoundaryProps = {
  children: React.ReactNode
  /** 诊断作用域：app / chat / settings …（写入 boot-log 与复制文本） */
  scope: string
  /** 这些值变化时自动清空错误（切换会话 / 设置分区） */
  resetKeys?: readonly unknown[]
  /** page 占满视口（根边界）；panel 在局部区域内居中（聊天 / 设置内容） */
  variant?: ErrorBoundaryVariant
  className?: string
  onReset?: () => void
  /** 可选的离开入口（如 ChatView 崩溃后返回主页） */
  onDismiss?: () => void
  dismissLabel?: string
}

type ErrorBoundaryState = {
  error: Error | null
  componentStack: string
}

function normalizeError(error: unknown): Error {
  if (error instanceof Error) {
    return error
  }
  if (typeof error === "string" && error.trim()) {
    return new Error(error)
  }
  return new Error("未知渲染错误")
}

function haveResetKeysChanged(
  previousKeys: readonly unknown[] = [],
  nextKeys: readonly unknown[] = []
): boolean {
  if (previousKeys.length !== nextKeys.length) {
    return true
  }
  return previousKeys.some(
    (previousKey, index) => !Object.is(previousKey, nextKeys[index])
  )
}

function clip(value: string, limit = 4_000): string {
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

function buildErrorReport(
  scope: string,
  error: Error,
  componentStack: string
): string {
  const sections = [
    "方寸阁渲染错误",
    `范围：${scope}`,
    `时间：${new Date().toISOString()}`,
    `地址：${typeof window === "undefined" ? "" : window.location.href}`,
    `错误：${error.name}: ${error.message}`,
  ]
  if (error.stack) {
    sections.push(`堆栈：\n${clip(error.stack)}`)
  }
  if (componentStack.trim()) {
    sections.push(`组件堆栈：\n${clip(componentStack.trim())}`)
  }
  return sections.join("\n\n")
}

function ErrorFallback({
  error,
  componentStack,
  scope,
  variant = "panel",
  className,
  onReset,
  onReload,
  onDismiss,
  dismissLabel,
}: {
  error: Error
  componentStack: string
  scope: string
  variant?: ErrorBoundaryVariant
  className?: string
  onReset: () => void
  onReload: () => void
  onDismiss?: () => void
  dismissLabel?: string
}) {
  const [copyState, setCopyState] = React.useState<"idle" | "copied" | "failed">(
    "idle"
  )
  const report = React.useMemo(
    () => buildErrorReport(scope, error, componentStack),
    [scope, error, componentStack]
  )
  const isPage = variant === "page"

  const copyError = async () => {
    try {
      if (!navigator.clipboard) {
        throw new Error("clipboard unavailable")
      }
      await navigator.clipboard.writeText(report)
      setCopyState("copied")
    } catch {
      setCopyState("failed")
    }
  }

  return (
    <div
      role="alert"
      className={cn(
        "flex min-h-0 w-full items-center justify-center overflow-y-auto bg-sidebar p-6",
        isPage ? "h-dvh" : "h-full",
        className
      )}
    >
      <div className="lite w-full max-w-xl rounded-2xl p-6 shadow-(--shadow-overlay)">
        <div className="flex items-start gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-status-danger/10 text-status-danger">
            <AlertTriangle className="size-5" />
          </div>
          <div className="min-w-0">
            <h1 className="font-heading text-title-sm font-semibold text-foreground">
              {isPage ? "界面遇到问题" : "这个区域暂时无法显示"}
            </h1>
            <p className="mt-1 text-body-sm leading-relaxed text-muted-foreground">
              {isPage
                ? "应用界面渲染时发生异常。可以先重试；如果仍然失败，请重载应用。"
                : "该区域渲染时发生异常，其他功能仍可继续使用。可以重试或切换到别的区域。"}
            </p>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2 text-label text-subtle-foreground">
          <span className="rounded-full border border-border px-2 py-0.5 font-mono">
            scope: {scope}
          </span>
          <span>错误记录已写入本地诊断日志</span>
        </div>

        <div className="mt-3 rounded-lg border border-border bg-sidebar px-3 py-2 font-mono text-body-sm leading-5 break-words text-muted-foreground">
          {error.name}: {error.message.trim() || "未知渲染错误"}
        </div>

        {componentStack.trim() ? (
          <details className="mt-3 rounded-lg border border-border bg-sidebar px-3 py-2">
            <summary className="cursor-pointer text-body-sm font-medium text-muted-foreground">
              查看组件堆栈
            </summary>
            <pre className="mt-2 max-h-[28vh] overflow-auto text-label leading-5 whitespace-pre-wrap break-words text-subtle-foreground">
              {componentStack.trim()}
            </pre>
          </details>
        ) : null}

        <details className="mt-3 rounded-lg border border-border bg-sidebar px-3 py-2">
          <summary className="cursor-pointer text-body-sm font-medium text-muted-foreground">
            完整错误报告
          </summary>
          <pre className="mt-2 max-h-[28vh] overflow-auto text-label leading-5 whitespace-pre-wrap break-words text-subtle-foreground">
            {report}
          </pre>
        </details>

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <Button onClick={onReset}>重试</Button>
          <Button variant="secondary" onClick={onReload}>
            <RefreshCw />
            重载
          </Button>
          <Button variant="secondary" onClick={() => void copyError()}>
            <Copy />
            {copyState === "copied"
              ? "已复制"
              : copyState === "failed"
                ? "复制失败"
                : "复制错误"}
          </Button>
          {onDismiss ? (
            <Button variant="ghost" onClick={onDismiss}>
              {dismissLabel ?? "返回"}
            </Button>
          ) : null}
        </div>

        {copyState === "failed" ? (
          <p className="mt-3 text-label text-status-danger">
            剪贴板不可用，请展开「完整错误报告」手动选择复制。
          </p>
        ) : (
          <p className="mt-3 text-label text-subtle-foreground">
            重载后可到「设置 → 关于 → 诊断日志」查看本次错误。
          </p>
        )}
      </div>
    </div>
  )
}

/**
 * React 渲染错误边界：根边界兜住白屏，局部边界把故障收敛到聊天 / 设置内容区。
 * 只捕获 render / lifecycle 异常；事件处理器与异步 Promise 的异常仍由
 * BootGate 的 window.error 面包屑记录。
 */
export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    error: null,
    componentStack: "",
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      error: normalizeError(error),
      componentStack: "",
    }
  }

  override componentDidCatch(error: unknown, errorInfo: React.ErrorInfo) {
    const normalized = normalizeError(error)
    const componentStack = errorInfo.componentStack ?? ""
    console.error(
      `[sanctum] <${this.props.scope}> 渲染失败`,
      normalized,
      componentStack
    )
    void appendBootLog("render.error", {
      scope: this.props.scope,
      name: normalized.name,
      message: normalized.message,
      stack: normalized.stack ? clip(normalized.stack) : undefined,
      componentStack: componentStack ? clip(componentStack) : undefined,
    })
    this.setState({ componentStack })
  }

  override componentDidUpdate(previousProps: ErrorBoundaryProps) {
    if (
      this.state.error &&
      haveResetKeysChanged(previousProps.resetKeys, this.props.resetKeys)
    ) {
      this.setState({ error: null, componentStack: "" })
    }
  }

  private handleReset = () => {
    this.setState({ error: null, componentStack: "" })
    this.props.onReset?.()
  }

  private handleReload = () => {
    if (typeof window !== "undefined") {
      window.location.reload()
    }
  }

  private handleDismiss = () => {
    this.setState({ error: null, componentStack: "" })
    this.props.onDismiss?.()
  }

  override render() {
    if (!this.state.error) {
      return this.props.children
    }

    return (
      <ErrorFallback
        error={this.state.error}
        componentStack={this.state.componentStack}
        scope={this.props.scope}
        variant={this.props.variant}
        className={this.props.className}
        onReset={this.handleReset}
        onReload={this.handleReload}
        onDismiss={this.props.onDismiss ? this.handleDismiss : undefined}
        dismissLabel={this.props.dismissLabel}
      />
    )
  }
}
