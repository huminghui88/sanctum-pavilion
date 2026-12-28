/**
 * 召回策略的相关性阈值（阶段 2.3）：覆盖率门槛 + 按向量口径分档的余弦门槛。
 *
 * 后端是唯一事实源（`kb::RecallThresholds`）：策略缺字段 = 代码常量，合法值
 * clamp 到安全区间，非法值回退缺省。这里只做前端展示与策略弹窗的取值归一，
 * 保证「缺省显示」与后端一致，便于单测。
 */
import type { RecallPolicy } from "./types"

export type RecallThresholds = {
  /** 有效查询词覆盖率门槛 */
  coverageFloor: number
  /** 旧口径（标题 + 正文嵌入）余弦门槛 */
  vectorFloor: number
  /** 卡片口径（文档名 + 卡片 + 正文嵌入）余弦门槛 */
  vectorFloorCard: number
  /** 跨文档收敛触发覆盖率 */
  convergenceTrigger: number
  /** 跨文档收敛剔除比例 */
  convergenceRatio: number
}

/** 与后端代码常量保持一致的缺省值 */
export const DEFAULT_RECALL_THRESHOLDS: RecallThresholds = {
  coverageFloor: 0.25,
  vectorFloor: 0.5,
  vectorFloorCard: 0.5,
  convergenceTrigger: 0.5,
  convergenceRatio: 0.5,
}

/** 策略弹窗可选档位（与后端 clamp 区间兼容） */
export const COVERAGE_FLOOR_CHOICES = [0.15, 0.2, 0.25, 0.3, 0.35, 0.4] as const
export const VECTOR_FLOOR_CHOICES = [0.35, 0.4, 0.45, 0.5, 0.55, 0.6] as const

function asFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * 阈值归一：缺字段 / 非法值回缺省，合法值 clamp（与后端
 * `RecallThresholds::from_policy` 同口径）。策略对象与诊断回显共用。
 */
export function normalizeThresholds(raw: unknown): RecallThresholds {
  const value = asRecord(raw)
  const pick = (key: string, fallback: number, min: number, max: number) => {
    const parsed = asFinite(value[key])
    return parsed === null ? fallback : clamp(parsed, min, max)
  }
  return {
    coverageFloor: pick(
      "coverageFloor",
      DEFAULT_RECALL_THRESHOLDS.coverageFloor,
      0.05,
      0.95
    ),
    vectorFloor: pick("vectorFloor", DEFAULT_RECALL_THRESHOLDS.vectorFloor, 0, 0.95),
    vectorFloorCard: pick(
      "vectorFloorCard",
      DEFAULT_RECALL_THRESHOLDS.vectorFloorCard,
      0,
      0.95
    ),
    convergenceTrigger: pick(
      "convergenceTrigger",
      DEFAULT_RECALL_THRESHOLDS.convergenceTrigger,
      0.1,
      1
    ),
    convergenceRatio: pick(
      "convergenceRatio",
      DEFAULT_RECALL_THRESHOLDS.convergenceRatio,
      0.1,
      1
    ),
  }
}

/**
 * 读取策略上的阈值：缺字段 / 非法值回缺省，合法值 clamp。
 */
export function policyThresholds(
  policy: Pick<
    RecallPolicy,
    "coverageFloor" | "vectorFloor" | "vectorFloorCard"
  > | null | undefined
): RecallThresholds {
  return normalizeThresholds(policy)
}

/** 策略是否自定义过任何阈值（用于列表徽章 / 保存提示） */
export function hasCustomThresholds(
  policy: Pick<
    RecallPolicy,
    "coverageFloor" | "vectorFloor" | "vectorFloorCard"
  > | null | undefined
): boolean {
  return (
    asFinite(policy?.coverageFloor) !== null ||
    asFinite(policy?.vectorFloor) !== null ||
    asFinite(policy?.vectorFloorCard) !== null
  )
}

/** 阈值摘要（策略列表徽章）：仅在有关键差异时展示 */
export function describeThresholds(
  thresholds: RecallThresholds,
  defaults: RecallThresholds = DEFAULT_RECALL_THRESHOLDS
): string {
  const parts: string[] = []
  if (Math.abs(thresholds.coverageFloor - defaults.coverageFloor) > 1e-6) {
    parts.push(`覆盖率 ${formatPercent(thresholds.coverageFloor)}`)
  }
  if (Math.abs(thresholds.vectorFloor - defaults.vectorFloor) > 1e-6) {
    parts.push(`余弦 ${formatCosine(thresholds.vectorFloor)}`)
  }
  if (Math.abs(thresholds.vectorFloorCard - defaults.vectorFloorCard) > 1e-6) {
    parts.push(`卡片余弦 ${formatCosine(thresholds.vectorFloorCard)}`)
  }
  return parts.join(" · ")
}

/** 0~1 → 百分比文案 */
export function formatPercent(value: number): string {
  return `${Math.round(value * 100)}%`
}

/** 余弦门槛文案（保留两位小数） */
export function formatCosine(value: number): string {
  return value.toFixed(2)
}
