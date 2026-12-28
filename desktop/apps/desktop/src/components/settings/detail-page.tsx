/**
 * 设置页二级页面外壳（列表 → 新建 / 编辑）。
 *
 * 版式来自「子代理」新建 / 编辑页：面包屑返回、标题 + 说明、单卡片表单、
 * 底栏删除 / 取消 / 保存。列表类分区把长表单从弹窗搬到这里，获得整列宽度
 * 与独立操作区；弹窗只保留确认、导入、同步、运行记录等动作。
 *
 * 本文件不依赖 settings-page，避免与各面板形成新的循环依赖。
 */
import * as React from "react"
import { ChevronRight, Monitor, Trash2 } from "lucide-react"
import { cn } from "cn"

import { Button } from "@workspace/ui/components/button"

/** 设置内容区的滚动容器标记（settings-page 的 <main>）。 */
const SCROLL_CONTAINER_SELECTOR = "[data-settings-scroll]"

/** 二级页进入 / 返回时复位设置内容区滚动位置。 */
export function scrollSettingsToTop() {
  const scroller = document.querySelector<HTMLElement>(
    SCROLL_CONTAINER_SELECTOR
  )
  if (scroller) {
    scroller.scrollTop = 0
  }
}

/** 「本机 · 用户」作用域 chip：列表工具栏与二级页共用。 */
export function ScopeChip({ withLabel = false }: { withLabel?: boolean }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-muted px-2 py-1 text-caption text-muted-foreground">
      <Monitor className="size-3.5 shrink-0 text-subtle-foreground" />
      {withLabel ? (
        <>
          作用域
          <span className="font-medium text-foreground">本机 · 用户</span>
        </>
      ) : (
        "本机 · 用户"
      )}
    </span>
  )
}

/** 表单字段标签：与子代理编辑器同一口径（必填星号 + 弱化说明色）。 */
export function DetailFieldLabel({
  children,
  required = false,
}: {
  children: React.ReactNode
  required?: boolean
}) {
  return (
    <span className="text-body-sm font-medium text-muted-foreground">
      {children}
      {required ? <span className="ml-0.5 text-status-danger">*</span> : null}
    </span>
  )
}

/** 表单字段错误：仅在存在错误时渲染。 */
export function DetailFieldError({ children }: { children?: string }) {
  return children ? (
    <p className="text-caption leading-relaxed text-status-danger">
      {children}
    </p>
  ) : null
}

/** 标准字段：标签 + 控件 + 错误 + 说明；字段多的页面直接复用。 */
export function DetailField({
  label,
  required = false,
  hint,
  error,
  className,
  children,
}: {
  label: string
  required?: boolean
  hint?: string
  error?: string
  className?: string
  children: React.ReactNode
}) {
  return (
    <label className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <DetailFieldLabel required={required}>{label}</DetailFieldLabel>
      {children}
      <DetailFieldError>{error}</DetailFieldError>
      {hint ? (
        <p className="text-caption leading-relaxed text-subtle-foreground">{hint}</p>
      ) : null}
    </label>
  )
}

/**
 * 设置二级页：面包屑 + 标题 + 卡片表单 + 底栏。
 *
 * 底栏 `sticky bottom-0`：表单超过一屏时（模型高级配置）保存按钮仍可见；
 * 短表单下与普通底栏无异。
 */
export function SettingsDetailPage({
  parent,
  current,
  title,
  description,
  meta,
  error,
  saving = false,
  saveLabel = "保存",
  saveDisabled = false,
  onBack,
  onSubmit,
  onDelete,
  footerStart,
  children,
}: {
  /** 面包屑父级（返回列表） */
  parent: string
  /** 面包屑当前项（任务名 / 模型 ID / 新建…） */
  current: string
  title: string
  description?: string
  /** 卡片首行左侧摘要（工具数 / 排程 / 供应商…） */
  meta?: React.ReactNode
  /** 保存失败提示（不带「保存失败：」前缀由本组件补） */
  error?: string | null
  saving?: boolean
  saveLabel?: string
  saveDisabled?: boolean
  onBack: () => void
  onSubmit?: () => void
  onDelete?: () => void
  /** 底栏左侧自定义操作（优先于 onDelete），如模型编辑的「重写表单」 */
  footerStart?: React.ReactNode
  children: React.ReactNode
}) {
  // 从列表中部进入二级页时复位滚动，避免直接落在表单中下部
  React.useEffect(() => {
    scrollSettingsToTop()
  }, [])

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        if (saving || saveDisabled) {
          return
        }
        onSubmit?.()
      }}
      onKeyDown={(event) => {
        // 单行输入里 Enter 不触发保存：填字段时避免误提交，保存走底栏按钮
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
          event.preventDefault()
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-caption text-subtle-foreground">
        <button
          type="button"
          onClick={onBack}
          className="cursor-pointer rounded outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {parent}
        </button>
        <ChevronRight className="size-3" />
        <span className="text-muted-foreground">{current}</span>
      </div>

      <div>
        <h1 className="text-title font-semibold text-foreground">{title}</h1>
        {description ? (
          <p className="mt-1 text-body-sm leading-relaxed text-subtle-foreground">
            {description}
          </p>
        ) : null}
      </div>

      <div className="lite flex flex-col gap-5 rounded-xl px-5 py-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="min-w-0 truncate text-caption text-subtle-foreground">
            {meta}
          </span>
          <ScopeChip withLabel />
        </div>

        {children}

        {error ? (
          <p className="rounded-lg border border-status-danger/30 bg-status-danger/10 px-3 py-2 text-caption leading-relaxed text-status-danger">
            保存失败：{error}
          </p>
        ) : null}

        <div className="sticky bottom-0 z-10 -mx-5 -mb-5 flex flex-wrap items-center justify-between gap-3 rounded-b-xl border-t border-border bg-sidebar px-5 py-4">
          <div>
            {footerStart ??
              (onDelete ? (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={onDelete}
                  disabled={saving}
                  className="text-status-danger hover:text-status-danger"
                >
                  <Trash2 className="size-3.5" />
                  删除
                </Button>
              ) : null)}
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={onBack}
              disabled={saving}
            >
              取消
            </Button>
            <Button type="submit" disabled={saving || saveDisabled}>
              {saving ? "保存中…" : saveLabel}
            </Button>
          </div>
        </div>
      </div>
    </form>
  )
}
