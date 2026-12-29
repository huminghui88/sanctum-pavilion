/**
 * 索引增强（上下文卡）配置：后端 kv `fangcun-kb-contextual` 的 TS 镜像与归一化。
 *
 * 后端是唯一事实源（`context::save_config` 校验 mode、clamp 数值、归一 enabled）；
 * 这里只做「读回来的脏数据兜底」与「面板显示用的生效模式推导」，便于单测。
 * 数值边界与 Rust 侧 clamp 保持一致：maxChars 80~2000、maxInputTokens 512~32768、
 * batchSize 1~32。
 */
import type { ContextMode } from "./types"

export type ContextualConfig = {
  enabled: boolean
  mode: ContextMode
  useInEmbedding: boolean
  useInKeywordIndex: boolean
  useInRerank: boolean
  maxChars: number
  maxInputTokens: number
  batchSize: number
  /** 同文档多分段合批一次请求（失败 / 缺卡自动回退逐段；默认开） */
  useBatchGeneration: boolean
  paused: boolean
}

export type ContextCounts = {
  segments: number
  generated: number
  pending: number
  failed: number
  indexDirty: number
  tokens: number
  reused: number
}

export type ContextBaseStats = ContextCounts & {
  id: string
  name: string
  docs: number
  override: ContextMode | null
  effective: ContextMode
}

/** 生成模型不可用的原因（与后端 `CardModelStatus::issue` 对齐） */
export type ContextModelIssue = "unset" | "missing" | "disabled" | "unsupported"

export type ContextStats = {
  config: ContextualConfig
  promptVersion: string
  modelReady: boolean
  /** 不可用原因；ready 或旧后端缺字段时为 null */
  modelIssue: ContextModelIssue | null
  paused: boolean
  total: number
  generated: number
  pending: number
  failed: number
  indexDirty: number
  tokensTotal: number
  cardsReused: number
  pendingEmbedChunks: number
  pendingFtsSegments: number
  bases: ContextBaseStats[]
  unassigned: ContextCounts & { docs: number }
}

/** 模式预演（切 on 前的确认弹窗） */
export type ContextPreview = {
  mode: ContextMode
  reembedChunks: number
  ftsSegments: number
  dirtySegments: number
}

/** 进度事件载荷（`kb-context-progress`，轻量计数，不含成本预演） */
export type ContextProgressPayload = {
  generated: number
  pending: number
  failed: number
  indexDirty: number
  tokensTotal: number
  at: number
}

export const CONTEXT_MODES: readonly ContextMode[] = ["off", "shadow", "on"]

export const CONTEXT_MODE_LABELS: Record<ContextMode, string> = {
  off: "关闭",
  shadow: "影子",
  on: "启用",
}

export const CONTEXT_MODE_DESCS: Record<ContextMode, string> = {
  off: "不生成卡片，索引保持原口径",
  shadow: "只生成卡片与统计，不改变索引与检索结果",
  on: "卡片参与全文索引 / 向量嵌入 / 重排",
}

export const DEFAULT_CONTEXT_CONFIG: ContextualConfig = {
  enabled: false,
  mode: "off",
  useInEmbedding: true,
  useInKeywordIndex: true,
  useInRerank: true,
  maxChars: 400,
  maxInputTokens: 4096,
  batchSize: 4,
  useBatchGeneration: true,
  paused: false,
}

/** 数值档位（与后端 clamp 区间一致；面板下拉用） */
export const MAX_CHARS_OPTIONS = [200, 400, 800, 1200] as const
export const MAX_INPUT_TOKENS_OPTIONS = [2048, 4096, 8192, 16384] as const
export const BATCH_SIZE_OPTIONS = [2, 4, 8, 16] as const

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function asModelIssue(value: unknown): ContextModelIssue | null {
  return value === "unset" ||
    value === "missing" ||
    value === "disabled" ||
    value === "unsupported"
    ? value
    : null
}

function asInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(parsed)) {
    return fallback
  }
  return Math.min(max, Math.max(min, Math.round(parsed)))
}

export function asContextMode(value: unknown): ContextMode | null {
  return value === "off" || value === "shadow" || value === "on" ? value : null
}

/**
 * 配置归一：缺键 / 坏值回默认，mode 非法回 off，enabled 由 mode 推导
 * （与后端「enabled = mode != off」一致，避免读到互相矛盾的旧值）。
 */
export function normalizeContextConfig(raw: unknown): ContextualConfig {
  const value = asRecord(raw)
  const mode = asContextMode(typeof value.mode === "string" ? value.mode.toLowerCase() : value.mode)
  const resolved = mode ?? "off"
  return {
    enabled: resolved !== "off",
    mode: resolved,
    useInEmbedding: asBool(value.useInEmbedding, DEFAULT_CONTEXT_CONFIG.useInEmbedding),
    useInKeywordIndex: asBool(
      value.useInKeywordIndex,
      DEFAULT_CONTEXT_CONFIG.useInKeywordIndex
    ),
    useInRerank: asBool(value.useInRerank, DEFAULT_CONTEXT_CONFIG.useInRerank),
    maxChars: asInt(value.maxChars, DEFAULT_CONTEXT_CONFIG.maxChars, 80, 2000),
    maxInputTokens: asInt(
      value.maxInputTokens,
      DEFAULT_CONTEXT_CONFIG.maxInputTokens,
      512,
      32768
    ),
    batchSize: asInt(value.batchSize, DEFAULT_CONTEXT_CONFIG.batchSize, 1, 32),
    useBatchGeneration: asBool(
      value.useBatchGeneration,
      DEFAULT_CONTEXT_CONFIG.useBatchGeneration
    ),
    paused: asBool(value.paused, false),
  }
}

/**
 * 生效模式：知识库覆盖优先，多库取最宽松者（on > shadow > off）；
 * 无有效覆盖跟随全局。与后端 `context::effective_mode` 同一口径（仅展示用）。
 */
export function effectiveMode(
  globalMode: ContextMode,
  overrides: readonly (string | null | undefined)[]
): ContextMode {
  const rank: Record<ContextMode, number> = { off: 0, shadow: 1, on: 2 }
  let best: ContextMode | null = null
  for (const override of overrides) {
    const mode = asContextMode(override)
    if (!mode) {
      continue
    }
    if (!best || rank[mode] > rank[best]) {
      best = mode
    }
  }
  return best ?? asContextMode(globalMode) ?? "off"
}

function normalizeCounts(raw: unknown): ContextCounts {
  const value = asRecord(raw)
  return {
    segments: asInt(value.segments, 0, 0, Number.MAX_SAFE_INTEGER),
    generated: asInt(value.generated, 0, 0, Number.MAX_SAFE_INTEGER),
    pending: asInt(value.pending, 0, 0, Number.MAX_SAFE_INTEGER),
    failed: asInt(value.failed, 0, 0, Number.MAX_SAFE_INTEGER),
    indexDirty: asInt(value.indexDirty, 0, 0, Number.MAX_SAFE_INTEGER),
    tokens: asInt(value.tokens, 0, 0, Number.MAX_SAFE_INTEGER),
    reused: asInt(value.reused, 0, 0, Number.MAX_SAFE_INTEGER),
  }
}

function normalizeBaseStats(raw: unknown): ContextBaseStats {
  const value = asRecord(raw)
  return {
    ...normalizeCounts(value),
    id: typeof value.id === "string" ? value.id : "",
    name: typeof value.name === "string" ? value.name : "知识库",
    docs: asInt(value.docs, 0, 0, Number.MAX_SAFE_INTEGER),
    override: asContextMode(value.override),
    effective: asContextMode(value.effective) ?? "off",
  }
}

/** `kb_context_stats` 返回值的容错解析（后端只增字段，未知字段忽略） */
export function normalizeContextStats(raw: unknown): ContextStats {
  const value = asRecord(raw)
  const bases = Array.isArray(value.bases) ? value.bases.map(normalizeBaseStats) : []
  const unassignedRaw = asRecord(value.unassigned)
  return {
    config: normalizeContextConfig(value.config),
    promptVersion: typeof value.promptVersion === "string" ? value.promptVersion : "v1",
    modelReady: asBool(value.modelReady, false),
    modelIssue: asModelIssue(value.modelIssue),
    paused: asBool(value.paused, false),
    total: asInt(value.total, 0, 0, Number.MAX_SAFE_INTEGER),
    generated: asInt(value.generated, 0, 0, Number.MAX_SAFE_INTEGER),
    pending: asInt(value.pending, 0, 0, Number.MAX_SAFE_INTEGER),
    failed: asInt(value.failed, 0, 0, Number.MAX_SAFE_INTEGER),
    indexDirty: asInt(value.indexDirty, 0, 0, Number.MAX_SAFE_INTEGER),
    tokensTotal: asInt(value.tokensTotal, 0, 0, Number.MAX_SAFE_INTEGER),
    cardsReused: asInt(value.cardsReused, 0, 0, Number.MAX_SAFE_INTEGER),
    pendingEmbedChunks: asInt(value.pendingEmbedChunks, 0, 0, Number.MAX_SAFE_INTEGER),
    pendingFtsSegments: asInt(value.pendingFtsSegments, 0, 0, Number.MAX_SAFE_INTEGER),
    bases,
    unassigned: { ...normalizeCounts(unassignedRaw), docs: asInt(unassignedRaw.docs, 0, 0, Number.MAX_SAFE_INTEGER) },
  }
}

/** 模式预演返回值的容错解析 */
export function normalizeContextPreview(raw: unknown): ContextPreview {
  const value = asRecord(raw)
  return {
    mode: asContextMode(value.mode) ?? "on",
    reembedChunks: asInt(value.reembedChunks, 0, 0, Number.MAX_SAFE_INTEGER),
    ftsSegments: asInt(value.ftsSegments, 0, 0, Number.MAX_SAFE_INTEGER),
    dirtySegments: asInt(value.dirtySegments, 0, 0, Number.MAX_SAFE_INTEGER),
  }
}

/** 生成进度 0~100（总数 0 时为 0，避免显示 NaN） */
export function generationPercent(generated: number, total: number): number {
  if (total <= 0) {
    return 0
  }
  return Math.min(100, Math.max(0, Math.round((generated / total) * 100)))
}
