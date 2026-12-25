import { useMemo, useState } from "react"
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
import { useWorkbench } from "@/lib/store"
import {
  collectUsage,
  countPrunableUsage,
  type UsageDailyBucket,
  type UsageModelRow,
  type UsageRangeDays,
} from "@/lib/usage-stats"

const DAY_MS = 86_400_000
const RANGES: UsageRangeDays[] = [7, 30]

const formatCount = (value: number) => String(Math.round(value))
const formatPercent = (value: number) => `${Math.round(value)}%`
const formatDays = (value: number) => `${Math.round(value)} 天`

/** 指标卡数据（值 + 格式化 + 辅助说明） */
function summaryCards(
  snapshot: ReturnType<typeof collectUsage>
): {
  label: string
  value: number
  format: (value: number) => string
  hint?: string
}[] {
  const { summary } = snapshot
  return [
    {
      label: "总 Tokens",
      value: summary.totalTokens,
      format: formatTokensCompact,
      hint: "输入 + 输出",
    },
    {
      label: "输入（本轮）",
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
      hint: summary.approxRequests > 0 ? `${summary.approxRequests} 条估算` : undefined,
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
  buckets: UsageDailyBucket[]
  days: UsageRangeDays
}) {
  const max = buckets.reduce((peak, bucket) => Math.max(peak, bucket.totalTokens), 0)
  if (max <= 0) {
    return (
      <div className="lite flex h-40 items-center justify-center rounded-xl px-5 text-body-sm text-text-3">
        该时间范围内还没有用量记录
      </div>
    )
  }
  return (
    <div className="lite rounded-xl p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-body-sm font-semibold text-text-1">每日 Tokens</p>
        <div className="flex items-center gap-3 text-label text-text-3">
          <span className="flex items-center gap-1.5">
            <span aria-hidden="true" className="size-2 rounded-full bg-[var(--chart-1)]" />
            输入
          </span>
          <span className="flex items-center gap-1.5">
            <span aria-hidden="true" className="size-2 rounded-full bg-[var(--chart-2)]" />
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
                    className="bg-[var(--chart-1)]"
                    style={{ height: `${inputPercent}%` }}
                  />
                  <div
                    className="bg-[var(--chart-2)]"
                    style={{ height: `${100 - inputPercent}%` }}
                  />
                </div>
              </div>
              <span className="h-3 text-[10px] leading-none whitespace-nowrap text-text-3">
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
      <div className="lite flex h-28 items-center justify-center rounded-xl px-5 text-body-sm text-text-3">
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
              <span className="min-w-0 truncate text-body-sm text-text-1" title={formatModelName(row)}>
                {formatModelName(row)}
              </span>
              <span className="shrink-0 text-label tabular-nums text-text-3">
                {formatTokensCompact(row.totalTokens)} · {Math.round(row.share * 100)}%
              </span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-surface-2">
              <div
                className="h-full rounded-full bg-[var(--chart-3)]"
                style={{ width: `${Math.max(row.share * 100, row.totalTokens > 0 ? 1 : 0)}%` }}
              />
            </div>
          </div>
        ))}
        {rest.length > 0 ? (
          <div className="min-w-0 border-t border-border pt-3">
            <div className="flex items-baseline justify-between gap-3">
              <span className="truncate text-body-sm text-text-2">
                其他 {rest.length} 个模型
              </span>
              <span className="shrink-0 text-label tabular-nums text-text-3">
                {formatTokensCompact(other.tokens)} · {Math.round(other.share * 100)}%
              </span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-surface-2">
              <div
                className="h-full rounded-full bg-[var(--chart-3)] opacity-50"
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
 * 设置 → 基础设置 →「用量」（B-19）。
 *
 * 数据源是当前会话历史里 assistant 消息的 `stats`，与消息用量 chip 同源；
 * 用打开面板时的 sessions 快照聚合（避免后台流式 token 每个都重扫全部历史），
 * 右上角「刷新」重新取快照。设置页关闭后重新打开也会重新取。
 */
export function UsagePanel() {
  const { sessions, pruneUsageBefore } = useWorkbench()
  const { toast } = useToast()
  const [dataset, setDataset] = useState<{ sessions: typeof sessions; at: number }>(
    () => ({ sessions, at: Date.now() })
  )
  const [days, setDays] = useState<UsageRangeDays>(7)
  const [confirmOpen, setConfirmOpen] = useState(false)

  const snapshot = useMemo(
    () => collectUsage(dataset.sessions, { days, now: dataset.at }),
    [dataset, days]
  )
  const cutoff = dataset.at - 30 * DAY_MS
  const prunable = useMemo(
    () => countPrunableUsage(dataset.sessions, cutoff),
    [dataset, cutoff]
  )
  const cards = summaryCards(snapshot)

  const refresh = () => {
    setDataset({ sessions, at: Date.now() })
  }

  const confirmPrune = () => {
    const result = pruneUsageBefore(cutoff)
    setDataset({ sessions: result.sessions, at: dataset.at })
    setConfirmOpen(false)
    if (result.messages === 0 && result.compactions === 0) {
      toast("info", "没有可清理的统计", "30 天前没有用量数据")
      return
    }
    toast(
      "info",
      "已清理旧用量统计",
      `移除 ${result.messages} 条消息统计、${result.compactions} 条压缩摘要`
    )
  }

  return (
    <>
      <PanelTitle
        title="用量"
        desc="按日 / 按模型汇总本机会话的 tokens 统计，数据来自每条回答的用量记录（与消息用量 chip 同源）。"
      />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex w-fit items-center gap-0.5 rounded-full border border-border bg-surface-tint p-0.5">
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
                    ? "bg-surface-selected text-text-1"
                    : "text-text-3 hover:text-text-2"
                )}
              >
                近 {range} 天
              </button>
            )
          })}
        </div>
        <div className="flex items-center gap-2 text-label text-text-3">
          <span>统计截至 {formatMessageTime(dataset.at)}</span>
          <Button variant="ghost" size="sm" onClick={refresh}>
            <RefreshCw className="size-3.5" />
            刷新
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 @min-[40rem]:grid-cols-3 @min-[52rem]:grid-cols-6">
        {cards.map((card) => (
          <div key={card.label} className="lite rounded-xl px-4 py-3">
            <p className="text-label text-text-3">{card.label}</p>
            <p className="mt-1 font-heading text-title-sm font-semibold tabular-nums text-text-1">
              <AnimatedNumber value={card.value} format={card.format} />
            </p>
            <p className="mt-0.5 h-4 text-caption text-text-3">{card.hint ?? ""}</p>
          </div>
        ))}
      </div>

      <GroupTitle title="每日用量" desc="按本地日历日汇总；空白日期补 0。" />
      <DailyBars buckets={snapshot.daily} days={days} />

      <GroupTitle title="模型分布" desc="按消息记录的供应商 + 模型展示名分组。" />
      <ModelBars models={snapshot.models} />

      <GroupTitle
        title="数据维护"
        desc="用量统计存在消息数据里；30 天外的旧统计可以手动清理，正文与历史保留。"
      />
      <div className="lite rounded-xl px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="min-w-[12rem] flex-1">
            <p className="flex items-center gap-1.5 text-body-sm font-semibold text-text-1">
              <Archive className="size-4 text-text-2" />
              清理 30 天前的用量统计
            </p>
            <p className="mt-1 text-body-sm leading-relaxed text-text-3">
              可清理 {prunable.messages} 条消息统计、{prunable.compactions} 条压缩摘要
              {prunable.tokens > 0
                ? `（约 ${formatTokensCompact(prunable.tokens)} tokens）`
                : ""}
              。
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={prunable.messages === 0 && prunable.compactions === 0}
            onClick={() => setConfirmOpen(true)}
          >
            <Trash2 className="size-3.5" />
            清理
          </Button>
        </div>
      </div>

      <div className="mt-5 space-y-1.5 text-label leading-relaxed text-text-3">
        <p>
          输入按消息用量 chip 的「本轮输入」口径（roundInputTokens 优先，缺失时回退请求上下文）；
          缓存命中率 = 缓存读取 / 请求上下文（inputTokens）。
        </p>
        <p>
          压缩、回退 / 编辑、删除轮次或会话会物理删除消息，其用量随之从看板消失；fork
          复制的历史消息会重复计入；中断 / 计划拒绝 / 接口未返回 usage 的轮次按本地估算记录。
        </p>
      </div>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="w-[min(34rem,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>清理 30 天前的用量统计？</DialogTitle>
            <DialogCloseButton />
          </DialogHeader>
          <DialogBody>
            <p className="text-body-sm leading-relaxed text-text-2">
              将移除 {prunable.messages} 条旧消息的 tokens 统计与 {prunable.compactions}{" "}
              条压缩摘要用量。消息正文、思考过程与历史记录都会保留，但旧消息的用量 chip
              将不再显示。操作不可撤销。
            </p>
            <p className="text-label leading-relaxed text-text-3">
              看板只统计最近 30 天，因此清理不会改变当前范围内的数字；这是一项可选的数据减负操作。
            </p>
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost" size="sm">
                取消
              </Button>
            </DialogClose>
            <Button variant="destructive" size="sm" onClick={confirmPrune}>
              清理
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
