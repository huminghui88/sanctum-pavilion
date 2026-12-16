import { useState } from "react"
import { CircleHelp, Play, Wrench } from "lucide-react"

import { useToast } from "@/components/toast"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogCloseButton,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import { estimateTokens } from "@/lib/chat-service"
import { BUILTIN_TOOLS } from "@/lib/extensions-data"
import type { BuiltinToolMeta } from "@/lib/types"
import { useWorkbench } from "@/lib/store"
import { PanelTitle } from "../settings-page"

/** current-time 试用实现（模块级，事件回调中调用） */
function currentTimeTrial(tzOffsetRaw: string | undefined): string {
  const offset = tzOffsetRaw
    ? Number(tzOffsetRaw)
    : -new Date().getTimezoneOffset() / 60
  const date = new Date(Date.now() + offset * 3_600_000)
  const weekdays = ["日", "一", "二", "三", "四", "五", "六"]
  const stamp = date.toISOString().slice(0, 19).replace("T", " ")
  return `${stamp} · 星期${weekdays[date.getUTCDay()]}（UTC${offset >= 0 ? "+" : ""}${offset}）`
}

/** text-stats 试用实现（模块级） */
function textStatsTrial(text: string): string {
  const chars = text.length
  const words = text.split(/\s+/).filter(Boolean).length
  const lines = text ? text.split("\n").length : 0
  return `字符 ${chars} · 词 ${words} · 行 ${lines}`
}

/**
 * 工具页：系统内置工具的只读预览 —— 仅可查看详情（名称、描述、入参、出参）与试用。
 * 试用为本地确定性执行（事件回调中运行）。
 */
export function ToolsPanel() {
  const { sessions, projects } = useWorkbench()
  const [detail, setDetail] = useState<BuiltinToolMeta | null>(null)
  const [trialTool, setTrialTool] = useState<BuiltinToolMeta | null>(null)

  /** 内置工具的试用实现（确定性；任务/项目类直接读取本地数据） */
  const runTrial = (tool: BuiltinToolMeta, args: Record<string, string>): string => {
    switch (tool.id) {
      case "current-time":
        return currentTimeTrial(args.tzOffset)
      case "token-estimate": {
        const tokens = estimateTokens(args.text ?? "")
        return `${tokens} tok（CJK ≈0.6 token/字，其余 ≈4 字符/token）`
      }
      case "text-stats":
        return textStatsTrial(args.text ?? "")
      case "session-search": {
        const keyword = (args.keyword ?? "").trim()
        if (!keyword) {
          return "关键词为空，未执行检索。"
        }
        const matches = sessions.filter(
          (session) =>
            session.title.includes(keyword) ||
            session.messages.some((message) => message.content.includes(keyword))
        )
        if (matches.length === 0) {
          return `未找到包含「${keyword}」的任务。`
        }
        return `匹配 ${matches.length} 个任务：\n${matches
          .map((session) => `· ${session.title}（${session.messages.length} 条消息）`)
          .join("\n")}`
      }
      case "project-overview": {
        const lines = projects.map((project) => {
          const count = sessions.filter((session) => session.projectId === project.id).length
          return `· ${project.name} → ${count} 个任务`
        })
        const orphan = sessions.filter(
          (session) =>
            session.projectId === null ||
            !projects.some((project) => project.id === session.projectId)
        ).length
        return lines.length > 0
          ? `${lines.join("\n")}\n· 不在项目中的任务 → ${orphan} 个`
          : `暂无项目；不在项目中的任务 ${orphan} 个`
      }
      default:
        return "该工具暂未提供试用实现。"
    }
  }

  return (
    <>
      <PanelTitle
        title="工具"
        desc="以下为系统内置工具（只读预览），可查看入参出参并试用；会话与专家可直接调用。"
      />

      <div className="mb-3 flex items-center justify-end">
        <span className="flex shrink-0 items-center gap-1 rounded-full border border-border bg-surface-tint px-2 py-0.5 text-caption font-semibold text-text-3">
          <Wrench className="size-3" />
          共 {BUILTIN_TOOLS.length} 个
        </span>
      </div>

      <div className="flex flex-col gap-1.5">
        {BUILTIN_TOOLS.map((tool) => (
          <div
            key={tool.id}
            className="lite flex min-h-11 items-center gap-2.5 rounded-lg px-3 py-2"
          >
            <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-surface-selected text-text-2">
              <Wrench className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-body-sm font-semibold text-text-1">
                {tool.name}
              </p>
              <p className="mt-0.5 truncate text-label text-text-3">
                {tool.description}
              </p>
            </div>
            <span className="shrink-0 rounded-full border border-border px-1.5 py-0.5 text-caption font-semibold text-text-2">
              {tool.inputs.length} 入参
            </span>
            <div className="flex shrink-0 items-center gap-0.5">
              <Button variant="ghost" size="xs" onClick={() => setDetail(tool)}>
                查看详情
              </Button>
              <Button variant="secondary" size="xs" onClick={() => setTrialTool(tool)}>
                <Play className="size-3" />
                试用
              </Button>
            </div>
          </div>
        ))}
      </div>

      {/* 详情弹窗：入参出参表 */}
      {detail ? (
        <Dialog open onOpenChange={(open) => !open && setDetail(null)}>
          <DialogContent aria-describedby={undefined} className="w-[min(32rem,calc(100vw-2rem))]">
            <DialogHeader>
              <DialogTitle>工具详情 · {detail.name}</DialogTitle>
              <DialogClose asChild>
                <DialogCloseButton />
              </DialogClose>
            </DialogHeader>
            <DialogBody className="gap-3">
              <p className="text-body-sm leading-relaxed text-text-2">
                {detail.description}
              </p>
              <div className="flex flex-col gap-1.5">
                <span className="flex items-center gap-1 text-body-sm font-semibold text-text-1">
                  <CircleHelp className="size-3.5 text-accent" />
                  入参
                </span>
                {detail.inputs.length === 0 ? (
                  <p className="text-body-sm text-text-3">无入参。</p>
                ) : (
                  <div className="lite overflow-hidden rounded-lg">
                    {detail.inputs.map((input, index) => (
                      <div
                        key={input.name}
                        className={cnRow(index)}
                      >
                        <span className="w-28 shrink-0 truncate font-mono text-body-sm font-semibold text-text-1">
                          {input.name}
                        </span>
                        <span className="w-16 shrink-0 text-caption text-accent">
                          {input.type}
                        </span>
                        <span
                          className={cnRequired(input.required)}
                        >
                          {input.required ? "必填" : "可选"}
                        </span>
                        <span className="min-w-0 flex-1 text-left text-caption leading-relaxed text-text-3">
                          {input.desc}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-1">出参</span>
                <p className="lite rounded-lg px-3 py-2 text-body-sm leading-relaxed text-text-2">
                  {detail.output}
                </p>
              </div>
            </DialogBody>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="ghost">关闭</Button>
              </DialogClose>
              <Button
                onClick={() => {
                  setDetail(null)
                  setTrialTool(detail)
                }}
              >
                <Play className="size-3.5" />
                试用
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {/* 试用弹窗 */}
      {trialTool ? (
        <TrialDialog
          tool={trialTool}
          onRun={(args) => runTrial(trialTool, args)}
          onClose={() => setTrialTool(null)}
        />
      ) : null}
    </>
  )
}

function cnRow(index: number): string {
  return `flex items-center gap-2.5 px-3 py-2 ${index > 0 ? "border-t border-border" : ""}`
}

function cnRequired(required: boolean): string {
  return `w-8 shrink-0 text-caption font-semibold ${required ? "text-status-warning" : "text-text-3"}`
}

/** 试用弹窗：填入参 → 本地执行 → 展示输出 */
function TrialDialog({
  tool,
  onRun,
  onClose,
}: {
  tool: BuiltinToolMeta
  onRun: (args: Record<string, string>) => string
  onClose: () => void
}) {
  const { toast } = useToast()
  const [args, setArgs] = useState<Record<string, string>>({})
  const [result, setResult] = useState<string | null>(null)

  const run = () => {
    const missing = tool.inputs.find(
      (input) => input.required && !(args[input.name] ?? "").trim()
    )
    if (missing) {
      toast("warning", "缺少必填参数", `「${missing.name}」为必填项`)
      return
    }
    try {
      setResult(onRun(args))
    } catch (error) {
      setResult(`执行失败：${error instanceof Error ? error.message : "未知错误"}`)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(32rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>试用 · {tool.name}</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          {tool.inputs.length === 0 ? (
            <p className="text-body-sm text-text-3">该工具无入参，直接运行。</p>
          ) : (
            tool.inputs.map((input) => (
              <label key={input.name} className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">
                  {input.name}
                  {input.required ? <span className="ml-1 text-status-warning">*</span> : null}
                  <span className="ml-1.5 font-normal text-text-3">{input.desc}</span>
                </span>
                <Input
                  value={args[input.name] ?? ""}
                  onChange={(event) =>
                    setArgs((current) => ({ ...current, [input.name]: event.target.value }))
                  }
                  placeholder={input.type}
                />
              </label>
            ))
          )}
          {result === null ? (
            <p className="text-body-sm text-text-3">
              点击「运行」后，输出会显示在这里。
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              <span className="text-body-sm font-semibold text-text-1">输出</span>
              <pre className="field-surface max-h-48 overflow-auto rounded-lg p-3 font-mono text-body-sm leading-relaxed whitespace-pre-wrap text-text-1">
                {result}
              </pre>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost">关闭</Button>
          </DialogClose>
          <Button onClick={run}>
            <Play className="size-3.5" />
            运行
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
