import type {
  ContextBreakdownItem,
  ContextBreakdownSource,
} from "./process-flow/types"

/**
 * 上下文构成分解（B-20）：后端按每个模型步的真实请求给出 6 类字符数 /
 * 估算 tokens；前端只负责归一化、把锚点之后的增量并入「消息」类，并把
 * 分项折算到环上的真实已用量。
 *
 * 为什么折算：环上的 used 是供应商返回的真实 inputTokens（可能含缓存 /
 * 分词差异），分项是字符系数估算。按字符占比把 used 分摊到 6 类，保证
 * 「各项之和 = 总数」，同时不掩盖分项本身是估算（UI 有脚注）。
 */

/** 固定顺序与中文标签（与 Rust `agent::breakdown::SOURCES` 同序） */
export const CONTEXT_BREAKDOWN_META: ReadonlyArray<{
  source: ContextBreakdownSource
  label: string
  color: string
}> = [
  { source: "system", label: "系统提示词", color: "var(--chart-1)" },
  { source: "skills", label: "技能", color: "var(--chart-2)" },
  { source: "tool_schema", label: "工具定义", color: "var(--chart-3)" },
  { source: "mcp_schema", label: "MCP 工具", color: "var(--chart-4)" },
  { source: "messages", label: "消息与工具往返", color: "var(--chart-5)" },
  { source: "kb", label: "知识库注入", color: "var(--chart-6)" },
]

const SOURCE_ORDER = new Map<string, number>(
  CONTEXT_BREAKDOWN_META.map((meta, index) => [meta.source, index])
)

const MESSAGES_SOURCE: ContextBreakdownSource = "messages"

function isFiniteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/**
 * 归一化后端载荷：丢掉未知分类 / 非法数值，同类合并，按固定顺序排列。
 * 后端恒输出 6 项，但旧消息 / 手工数据可能缺项——调用方按返回值是否为空
 * 决定是否回退两行展示。
 */
export function normalizeBreakdown(
  items: ContextBreakdownItem[] | undefined | null
): ContextBreakdownItem[] {
  if (!items || items.length === 0) {
    return []
  }
  const merged = new Map<ContextBreakdownSource, ContextBreakdownItem>()
  for (const item of items) {
    if (!item || typeof item.source !== "string") {
      continue
    }
    if (!SOURCE_ORDER.has(item.source)) {
      continue
    }
    if (!isFiniteCount(item.chars) || !isFiniteCount(item.tokens)) {
      continue
    }
    const existing = merged.get(item.source)
    if (existing) {
      existing.chars += item.chars
      existing.tokens += item.tokens
    } else {
      merged.set(item.source, {
        source: item.source,
        chars: item.chars,
        tokens: item.tokens,
      })
    }
  }
  return [...merged.values()].sort(
    (left, right) => SOURCE_ORDER.get(left.source)! - SOURCE_ORDER.get(right.source)!
  )
}

export function sumBreakdownTokens(items: ContextBreakdownItem[]): number {
  return items.reduce((sum, item) => sum + item.tokens, 0)
}

/**
 * 锚点之后新增的消息（锚点回复正文 + 后续消息）并入「消息与工具往返」：
 * 后端分解只覆盖锚点请求，尾随内容尚未进入任何请求。
 *
 * 字符数按当前分项的平均字符 / token 比换算，让后续按字符占比分摊时
 * 尾随增量也占相应权重。
 */
export function applyTrailingToBreakdown(
  items: ContextBreakdownItem[],
  extraTokens: number
): ContextBreakdownItem[] {
  if (!Number.isFinite(extraTokens) || extraTokens <= 0 || items.length === 0) {
    return items
  }
  const totalTokens = sumBreakdownTokens(items)
  const totalChars = items.reduce((sum, item) => sum + item.chars, 0)
  const charsPerToken = totalTokens > 0 ? totalChars / totalTokens : 3
  return items.map((item) =>
    item.source === MESSAGES_SOURCE
      ? {
          ...item,
          tokens: item.tokens + extraTokens,
          chars: item.chars + Math.round(extraTokens * charsPerToken),
        }
      : item
  )
}

/**
 * 把 6 类估算按字符占比分摊到 `used`（环上的真实已用 tokens）。
 * 最大余数法取整，6 项之和严格等于 `used`（used 为 0 / 非法时全 0）。
 */
export function allocateBreakdownTokens(
  items: ContextBreakdownItem[],
  used: number
): number[] {
  const total = Math.max(0, Math.round(Number.isFinite(used) ? used : 0))
  if (items.length === 0) {
    return []
  }
  if (total === 0) {
    return items.map(() => 0)
  }
  const weights = items.map((item) => (item.chars > 0 ? item.chars : item.tokens))
  let weightSum = weights.reduce((sum, weight) => sum + weight, 0)
  let active = weights.map((weight) => weight > 0)
  if (weightSum <= 0) {
    // 全空（理论上只有 system 为空且无消息）：全部记到消息类，保证总和
    active = items.map((item) => item.source === MESSAGES_SOURCE)
    if (!active.some(Boolean)) {
      active = items.map(() => false)
      active[items.length - 1] = true
    }
    weightSum = active.filter(Boolean).length
  }
  const exact = weights.map((weight, index) =>
    active[index] ? (total * weight) / weightSum : 0
  )
  const allocated = exact.map((value) => Math.floor(value))
  let remainder = total - allocated.reduce((sum, value) => sum + value, 0)
  const order = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .filter(({ index }) => active[index])
    .sort((left, right) => right.fraction - left.fraction || left.index - right.index)
  for (let cursor = 0; remainder > 0 && order.length > 0; cursor += 1) {
    allocated[order[cursor % order.length].index] += 1
    remainder -= 1
  }
  return allocated
}

export type ContextBreakdownRow = {
  source: ContextBreakdownSource
  label: string
  color: string
  /** 0-1，按分摊后的 tokens 占比 */
  percent: number
  /** 折算到真实已用量的 tokens（各行之和 = used） */
  tokens: number
}

/** 生成 UI 行：固定 6 类，百分比与折算 tokens 同源（分摊值）。 */
export function breakdownRows(
  items: ContextBreakdownItem[],
  used: number
): ContextBreakdownRow[] {
  const normalized = normalizeBreakdown(items)
  if (normalized.length === 0) {
    return []
  }
  const allocated = allocateBreakdownTokens(normalized, used)
  const total = allocated.reduce((sum, value) => sum + value, 0)
  return normalized.map((item, index) => {
    const meta = CONTEXT_BREAKDOWN_META.find((entry) => entry.source === item.source)
    const tokens = allocated[index] ?? 0
    return {
      source: item.source,
      label: meta?.label ?? item.source,
      color: meta?.color ?? "var(--subtle-foreground)",
      percent: total > 0 ? tokens / total : 0,
      tokens,
    }
  })
}

/** 有实际内容的分类（分段条只画 >0 的段，图例仍列全 6 类） */
export function positiveBreakdownRows(
  rows: ContextBreakdownRow[]
): ContextBreakdownRow[] {
  return rows.filter((row) => row.tokens > 0)
}
