import { useCallback, useEffect, useState } from "react"
import { Archive, RefreshCw, Trash2 } from "lucide-react"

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
import { cn } from "cn"

import { GroupTitle, PanelTitle } from "@/components/settings/settings-page"
import { AnimatedNumber } from "@/components/animated-number"
import { useToast } from "@/components/toast"
import { formatMessageTime, formatTokensCompact } from "@/lib/format"
import {
  fetchUsageSnapshot,
  pruneUsageLedger,
  USAGE_PRUNE_WINDOW_MS,
  type UsageModelRow,
  type UsageRangeDays,
  type UsageSnapshot,
} from "@/lib/usage-stats"

const RANGES: UsageRangeDays[] = [7, 30]

const formatCount = (value: number) => String(Math.round(value))
const formatPercent = (value: number) => `${Math.round(value)}%`
const formatDays = (value: number) => `${Math.round(value)} 天`

/** 指标卡数据（值 + 格式化 + 辅助说明） */
function summaryCards(snapshot: UsageSnapshot): {
  label: string
  value: number
  format: (value: number) => string
  hint?: string
}[] {
  const { summary } = snapshot
  const hints: string[] = []
  if (summary.approxRequests > 0) {
    hints.push(`${summary.approxRequests} 条估算`)
  }
  if (summary.failedRequests > 0) {
    hints.push(`${summary.failedRequests} 条失败`)
  }
  return [
    {
      label: "总 Tokens",
      value: summary.totalTokens,
      format: formatTokensCompact,
      hint: "输入 + 输出",
    },
    {
      label: "输入",
      value: summary.inputTokens,
      format: formatTokensCompact,
    },
    {
      label: "输出",
      value: summary.outputTokens,
      format: formatTokensCompact,
    },
    {
      label: "请求数",
      value: summary.requests,
      format: formatCount,
      hint: hints.length > 0 ? hints.join(" · ") : undefined,
    },
    {
      label: "缓存命中率",
      value: summary.cacheHitRate,
      format: formatPercent,
      hint: summary.cacheReadTokens > 0 ? `${formatTokensCompact(summary.cacheReadTokens)} 命中` : undefined,
    },
    {
      label: "活跃天数",
      value: summary.activeDays,
      format: formatDays,
    },
  ]
}

/** 模型展示名：一侧缺失时只显示另一侧，避免「未知供应商 / 未知模型」过长 */
function formatModelName(row: Pick<UsageModelRow, "provider" | "model">): string {
  if (row.provider === "未知供应商") {
    return row.model
  }
  if (row.model === "未知模型") {
    return row.provider
  }
  return `${row.provider} / ${row.model}`
}

/** 每日柱状图：输入 / 输出堆叠，纯 CSS（不引入图表依赖） */
function DailyBars({
  buckets,
  days,
}: {
  buckets: UsageSnapshot["daily"]
  days: UsageRangeDays
}) {
  const max = buckets.reduce((peak, bucket) => Math.max(peak, bucket.totalTokens), 0)
  if (max <= 0) {
    return (
      <div className="lite flex h-40 items-center justify-center rounded-xl px-5 text-body-sm text-subtle-foreground">
        该时间范围内还没有用量记录
      </div>
    )
  }
  return (
    <div className="lite rounded-xl p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-body-sm font-semibold text-foreground">每日 Tokens</p>
        <div className="flex items-center gap-3 text-label text-subtle-foreground">
          <span className="flex items-center gap-1.5">
            <span aria-hidden="true" className="size-2 rounded-full bg-chart-1" />
            输入
          </span>
          <span className="flex items-center gap-1.5">
            <span aria-hidden="true" className="size-2 rounded-full bg-chart-2" />
            输出
          </span>
        </div>
      </div>
      <div className="flex h-40 items-end gap-1 overflow-x-auto overflow-y-hidden">
        {buckets.map((bucket, index) => {
          const totalPercent = (bucket.totalTokens / max) * 100
          const inputPercent =
            bucket.totalTokens > 0 ? (bucket.inputTokens / bucket.totalTokens) * 100 : 0
          const showLabel =
            days <= 7 || index === 0 || index === buckets.length - 1 || index % 5 === 0
          return (
            <div
              key={bucket.dateKey}
              className="flex h-full min-w-[6px] flex-1 flex-col items-center justify-end gap-1"
              title={`${bucket.dateKey}：输入 ${formatTokensCompact(bucket.inputTokens)} / 输出 ${formatTokensCompact(bucket.outputTokens)}（${bucket.requests} 次请求）`}
            >
              <div className="flex w-full flex-1 items-end justify-center">
                <div
                  className="flex w-full max-w-3 flex-col-reverse overflow-hidden rounded-t-sm opacity-90 transition-opacity hover:opacity-100"
                  style={{ height: `${totalPercent}%` }}
                >
                  <div
                    className="bg-chart-1"
                    style={{ height: `${inputPercent}%` }}
                  />
                  <div
                    className="bg-chart-2"
                    style={{ height: `${100 - inputPercent}%` }}
                  />
                </div>
              </div>
              <span className="h-3 text-[10px] leading-none whitespace-nowrap text-subtle-foreground">
                {showLabel ? bucket.label : ""}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** 模型分布：Top 6 + 其他聚合，水平条形图 */
function ModelBars({ models }: { models: UsageModelRow[] }) {
  if (models.length === 0) {
    return (
      <div className="lite flex h-28 items-center justify-center rounded-xl px-5 text-body-sm text-subtle-foreground">
        该时间范围内还没有模型调用
      </div>
    )
  }
  const top = models.slice(0, 6)
  const rest = models.slice(6)
  const other = rest.reduce(
    (acc, row) => ({
      tokens: acc.tokens + row.totalTokens,
      requests: acc.requests + row.requests,
      share: acc.share + row.share,
    }),
    { tokens: 0, requests: 0, share: 0 }
  )
  return (
    <div className="lite rounded-xl p-4">
      <div className="flex flex-col gap-3">
        {top.map((row) => (
          <div key={row.key} className="min-w-0">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate text-body-sm text-foreground" title={formatModelName(row)}>
                {formatModelName(row)}
              </span>
              <span className="shrink-0 text-label tabular-nums text-subtle-foreground">
                {formatTokensCompact(row.totalTokens)} · {Math.round(row.share * 100)}%
              </span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-card">
              <div
                className="h-full rounded-full bg-chart-3"
                style={{ width: `${Math.max(row.share * 100, row.totalTokens > 0 ? 1 : 0)}%` }}
              />
            </div>
          </div>
        ))}
        {rest.length > 0 ? (
          <div className="min-w-0 border-t border-border pt-3">
            <div className="flex items-baseline justify-between gap-3">
              <span className="truncate text-body-sm text-muted-foreground">
                其他 {rest.length} 个模型
              </span>
              <span className="shrink-0 text-label tabular-nums text-subtle-foreground">
                {formatTokensCompact(other.tokens)} · {Math.round(other.share * 100)}%
              </span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-card">
              <div
                className="h-full rounded-full bg-chart-3 opacity-50"
                style={{ width: `${other.share * 100}%` }}
              />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/**
 * 设置 → 基础设置 →「用量」（B-19 账本口径）。
 *
 * 数据源是后端 `usage_events` 账本（每轮结束由 Rust 实时写入，删除会话 / 轮次、
 * 回退、fork 都不影响统计），本面板只读聚合结果：打开 / 切换范围 / 刷新时
 * 调 usage_query。清理走 usage_prune（只删账本，消息与 chip 展示不受影响）。
 */
export function UsagePanel() {
  const { toast } = useToast()
  const [days, setDays] = useState<UsageRangeDays>(7)
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [pruning, setPruning] = useState(false)

  const load = useCallback((range: UsageRangeDays) => {
    fetchUsageSnapshot(range).then(setSnapshot)
  }, [])

  // 首次装载与切换范围时刷新（后端聚合，流式进行中的轮次末尾照常入账）
  useEffect(() => {
    load(days)
  }, [days, load])

  const cards = snapshot ? summaryCards(snapshot) : []
  const prunable = snapshot?.prunable ?? { rows: 0, tokens: 0 }

  const confirmPrune = () => {
    if (!snapshot) {
      return
    }
    setPruning(true)
    pruneUsageLedger(snapshot.endAt - USAGE_PRUNE_WINDOW_MS)
      .then((outcome) => {
        setConfirmOpen(false)
        if (outcome.rows === 0) {
          toast("info", "没有可清理的记录", "30 天前没有用量数据")
          return
        }
        toast(
          "info",
          "已清理旧用量记录",
          `移除 ${outcome.rows} 条记录（约 ${formatTokensCompact(outcome.tokens)} tokens）`
        )
      })
      .finally(() => {
        setPruning(false)
        load(days)
      })
  }

  return (
    <>
      <PanelTitle
        title="用量"
        desc="按日 / 按模型汇总本机的模型 token 消耗；每轮结束由后端实时写入独立用量账本，删除会话或轮次不影响统计。"
      />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex w-fit items-center gap-0.5 rounded-full border border-border bg-muted p-0.5">
          {RANGES.map((range) => {
            const active = days === range
            return (
              <button
                key={range}
                type="button"
                aria-pressed={active}
                onClick={() => setDays(range)}
                className={cn(
                  "flex h-7 cursor-pointer items-center rounded-full px-3 text-label font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-accent-strong text-foreground"
                    : "text-subtle-foreground hover:text-muted-foreground"
                )}
              >
                近 {range} 天
              </button>
            )
          })}
        </div>
        <div className="flex items-center gap-2 text-label text-subtle-foreground">
          {snapshot ? <span>统计截至 {formatMessageTime(snapshot.endAt)}</span> : null}
          <Button variant="ghost" size="sm" onClick={() => load(days)}>
            <RefreshCw className="size-3.5" />
            刷新
          </Button>
        </div>
      </div>

      {snapshot ? (
        <>
          <div className="grid grid-cols-2 gap-3 @min-[40rem]:grid-cols-3 @min-[52rem]:grid-cols-6">
            {cards.map((card) => (
              <div key={card.label} className="lite rounded-xl px-4 py-3">
                <p className="text-label text-subtle-foreground">{card.label}</p>
                <p className="mt-1 font-heading text-title-sm font-semibold tabular-nums text-foreground">
                  <AnimatedNumber value={card.value} format={card.format} />
                </p>
                <p className="mt-0.5 h-4 text-caption text-subtle-foreground">{card.hint ?? ""}</p>
              </div>
            ))}
          </div>

          <GroupTitle title="每日用量" desc="按本地日历日汇总；空白日期补 0。" />
          <DailyBars buckets={snapshot.daily} days={days} />

          <GroupTitle title="模型分布" desc="按账本记录的供应商 + 模型展示名分组。" />
          <ModelBars models={snapshot.models} />
        </>
      ) : (
        <div className="lite flex h-64 items-center justify-center rounded-xl text-body-sm text-subtle-foreground">
          正在读取用量账本…
        </div>
      )}

      <GroupTitle
        title="数据维护"
        desc="用量记录在独立账本表中；30 天外的旧记录可以手动清理，不影响会话历史与消息用量 chip。"
      />
      <div className="lite rounded-xl px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="min-w-[12rem] flex-1">
            <p className="flex items-center gap-1.5 text-body-sm font-semibold text-foreground">
              <Archive className="size-4 text-muted-foreground" />
              清理 30 天前的用量记录
            </p>
            <p className="mt-1 text-body-sm leading-relaxed text-subtle-foreground">
              可清理 {prunable.rows} 条记录
              {prunable.tokens > 0
                ? `（约 ${formatTokensCompact(prunable.tokens)} tokens）`
                : ""}
              。
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={prunable.rows === 0 || pruning}
            onClick={() => setConfirmOpen(true)}
          >
            <Trash2 className="size-3.5" />
            清理
          </Button>
        </div>
      </div>

      <div className="mt-5 space-y-1.5 text-label leading-relaxed text-subtle-foreground">
        <p>
          输入按各模型步完整请求上下文累加（计费口径，同轮内 token 预算提醒）；
          缓存命中率 = 缓存读取 / 最后一步请求上下文。
        </p>
        <p>
          用量在每轮结束时由后端实时写入账本：删除会话 / 轮次、回退 / 编辑、fork
          均不再影响统计；中断 / 接口未返回 usage 的轮次按本地估算记录（看板标注估算条数）。
        </p>
      </div>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="w-[min(34rem,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>清理 30 天前的用量记录？</DialogTitle>
            <DialogCloseButton />
          </DialogHeader>
          <DialogBody>
            <p className="text-body-sm leading-relaxed text-muted-foreground">
              将删除 {prunable.rows} 条账本记录（约{" "}
              {formatTokensCompact(prunable.tokens)} tokens）。会话历史、消息与消息用量
              chip 都不受影响；看板只统计最近 30 天，清理不会改变当前范围内的数字。
            </p>
            <p className="text-label leading-relaxed text-subtle-foreground">
              操作不可撤销。
            </p>
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost" size="sm">
                取消
              </Button>
            </DialogClose>
            <Button variant="destructive" size="sm" disabled={pruning} onClick={confirmPrune}>
              清理
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
