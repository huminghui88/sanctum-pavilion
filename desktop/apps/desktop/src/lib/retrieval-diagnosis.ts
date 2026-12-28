/**
 * 检索诊断（`kb_search` 的 diagnose 模式）类型与容错解析。
 *
 * 后端只在 `diagnose=true` 时返回 `diagnosis`（0.3）：每个候选的覆盖率、
 * 标题 / 文档名短语信号、精确余弦、融合分、命中分片序号，以及终态
 * （保留 / 红线 / 范围收敛 / 数量截断 / 预算）。调试面板只读展示，不改索引。
 *
 * 阶段 2 增补：候选的向量口径（卡片 / 旧口径 / 无向量）与本库实际阈值回显；
 * 批量模式把多个用例的诊断结果打包成导出 JSON，供后端 `kb_eval` 的
 * `threshold_sweep_from_export` 重放不同阈值下的正例保留率 / 负例误注率。
 */
import {
  DEFAULT_RECALL_THRESHOLDS,
  normalizeThresholds,
  type RecallThresholds,
} from "./recall-thresholds"

export type DropReason = "redline" | "convergence" | "topK" | "budget" | "duplicate"

/** 候选向量口径：card = 嵌入携带卡片；legacy = 旧口径；none = 无可用向量 */
export type VectorCaliber = "card" | "legacy" | "none"

export type CandidateDiagnosis = {
  chunkId: string
  chunkSeq: number
  segmentId: string | null
  segmentSeq: number | null
  docId: string
  docName: string
  title: string
  tokens: number
  /** 有效查询词覆盖率（文档名 + 标题 + 正文） */
  coverage: number
  titlePhraseHit: boolean
  docNamePhraseHit: boolean
  /** 文件夹路径整串命中查询意图片段（全局开关打开时才有值） */
  folderPhraseHit: boolean
  /** 有效查询词在上下文卡中的覆盖率（仅诊断统计，不参与红线放行） */
  cardCoverage: number
  /** 查询意图片段整串命中上下文卡（仅诊断统计，不参与红线放行） */
  cardPhraseHit: boolean
  /** 精确余弦（无向量通道时为 0） */
  vectorScore: number
  /** 该候选向量的口径（决定采用哪一档余弦门槛） */
  vectorCaliber: VectorCaliber
  /** 剔除前的融合分（预算截断时尚未归一） */
  fusedScore: number
  kept: boolean
  dropReason: DropReason | null
}

export type BaseDiagnosis = {
  baseName: string
  candidates: CandidateDiagnosis[]
  /** 整库最高覆盖率 */
  bestCoverage: number
  /** 收敛启用时的弱命中剔除线（未启用为 null） */
  convergenceCutoff: number | null
  /** 本库实际采用的阈值（召回策略缺省 = 代码常量） */
  thresholds: RecallThresholds
}

export type SearchDiagnosis = {
  /** 覆盖率的分母口径：剥疑问词后的有效查询词 */
  relevanceTerms: string[]
  /** 查询意图片段（标题 / 文档名短语命中的判定单位） */
  phraseRuns: string[]
  bases: BaseDiagnosis[]
}

export type SearchHitView = {
  docId: string
  docName: string
  chunkId: string
  /** 命中分片序号 / 分段序号（旧后端可能缺省） */
  chunkSeq: number | null
  segmentSeq: number | null
  title: string
  tokens: number
  score: number
}

export type SearchOutcomeView = {
  bases: string[]
  topN: number
  budgetTokens: number
  hits: SearchHitView[]
  dropped: number
  skippedBases: string[]
  diagnosis: SearchDiagnosis | null
}

export const DROP_REASON_LABELS: Record<DropReason, string> = {
  redline: "红线剔除",
  convergence: "范围收敛",
  topK: "数量截断",
  budget: "预算不足",
  duplicate: "重复分段",
}

export const DROP_REASON_HINTS: Record<DropReason, string> = {
  redline: "有效词覆盖率不足、无标题 / 文档名短语命中且余弦低于门槛",
  convergence: "整库存在更强命中，弱命中被剔除",
  topK: "超出每库 topK 或全局 topN",
  budget: "上下文预算放不下",
  duplicate: "跨库合并时同一分段已有更高分候选（去重口径 segmentId ?? chunkId）",
}

export const VECTOR_CALIBER_LABELS: Record<VectorCaliber, string> = {
  card: "卡片",
  legacy: "旧口径",
  none: "—",
}

export const VECTOR_CALIBER_HINTS: Record<VectorCaliber, string> = {
  card: "嵌入携带文档名 + 上下文卡，采用卡片口径余弦门槛",
  legacy: "嵌入只含标题 + 正文，采用旧口径余弦门槛",
  none: "该切片没有可用向量，余弦不参与判定",
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function asInt(value: unknown, fallback = 0): number {
  return Math.round(asNumber(value, fallback))
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null
}

function asBool(value: unknown): boolean {
  return value === true
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

export function asDropReason(value: unknown): DropReason | null {
  return value === "redline" ||
    value === "convergence" ||
    value === "topK" ||
    value === "budget" ||
    value === "duplicate"
    ? value
    : null
}

export function asVectorCaliber(value: unknown): VectorCaliber {
  return value === "card" || value === "legacy" ? value : "none"
}

function normalizeCandidate(raw: unknown): CandidateDiagnosis | null {
  const value = asRecord(raw)
  const chunkId = asString(value.chunkId)
  if (!chunkId) {
    return null
  }
  return {
    chunkId,
    chunkSeq: asInt(value.chunkSeq),
    segmentId: asStringOrNull(value.segmentId),
    segmentSeq: asNumberOrNull(value.segmentSeq),
    docId: asString(value.docId),
    docName: asString(value.docName),
    title: asString(value.title),
    tokens: asInt(value.tokens),
    coverage: asNumber(value.coverage),
    titlePhraseHit: asBool(value.titlePhraseHit),
    docNamePhraseHit: asBool(value.docNamePhraseHit),
    folderPhraseHit: asBool(value.folderPhraseHit),
    cardCoverage: asNumber(value.cardCoverage),
    cardPhraseHit: asBool(value.cardPhraseHit),
    vectorScore: asNumber(value.vectorScore),
    vectorCaliber: asVectorCaliber(value.vectorCaliber),
    fusedScore: asNumber(value.fusedScore),
    kept: asBool(value.kept),
    dropReason: asDropReason(value.dropReason),
  }
}

function normalizeBase(raw: unknown): BaseDiagnosis {
  const value = asRecord(raw)
  const candidates = Array.isArray(value.candidates)
    ? value.candidates
        .map(normalizeCandidate)
        .filter((item): item is CandidateDiagnosis => item !== null)
    : []
  return {
    baseName: asString(value.baseName, "知识库"),
    candidates,
    bestCoverage: asNumber(value.bestCoverage),
    convergenceCutoff: asNumberOrNull(value.convergenceCutoff),
    thresholds: normalizeThresholds(value.thresholds),
  }
}

/** 诊断字段的容错解析；非对象返回 null（后端未开启诊断 / 旧版本） */
export function normalizeDiagnosis(raw: unknown): SearchDiagnosis | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null
  }
  const value = asRecord(raw)
  return {
    relevanceTerms: asStringArray(value.relevanceTerms),
    phraseRuns: asStringArray(value.phraseRuns),
    bases: Array.isArray(value.bases) ? value.bases.map(normalizeBase) : [],
  }
}

function normalizeHit(raw: unknown): SearchHitView | null {
  const value = asRecord(raw)
  const chunkId = asString(value.chunkId)
  if (!chunkId) {
    return null
  }
  return {
    docId: asString(value.docId),
    docName: asString(value.docName),
    chunkId,
    chunkSeq: asNumberOrNull(value.chunkSeq),
    segmentSeq: asNumberOrNull(value.segmentSeq),
    title: asString(value.title),
    tokens: asInt(value.tokens),
    score: asNumber(value.score),
  }
}

/** `kb_search` 返回值的容错解析（面板只消费只读字段） */
export function normalizeSearchOutcome(raw: unknown): SearchOutcomeView {
  const value = asRecord(raw)
  return {
    bases: asStringArray(value.bases),
    topN: asInt(value.topN, 6),
    budgetTokens: asInt(value.budgetTokens),
    hits: Array.isArray(value.hits)
      ? value.hits.map(normalizeHit).filter((item): item is SearchHitView => item !== null)
      : [],
    dropped: asInt(value.dropped),
    skippedBases: asStringArray(value.skippedBases),
    diagnosis: normalizeDiagnosis(value.diagnosis),
  }
}

/** 候选按终态分组（保留在前，各自按融合分降序） */
export function splitCandidates(candidates: readonly CandidateDiagnosis[]): {
  kept: CandidateDiagnosis[]
  dropped: CandidateDiagnosis[]
} {
  const byScore = (a: CandidateDiagnosis, b: CandidateDiagnosis) => b.fusedScore - a.fusedScore
  return {
    kept: candidates.filter((candidate) => candidate.kept).sort(byScore),
    dropped: candidates.filter((candidate) => !candidate.kept).sort(byScore),
  }
}

/** 单个库的保留 / 剔除计数 */
export function countCandidates(candidates: readonly CandidateDiagnosis[]): {
  kept: number
  dropped: number
  total: number
} {
  const kept = candidates.filter((candidate) => candidate.kept).length
  return { kept, dropped: candidates.length - kept, total: candidates.length }
}

/** 覆盖率 / 余弦等 0~1 值的百分比展示 */
export function formatRatio(value: number): string {
  return `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%`
}

/** 融合分 / 余弦保留 3 位小数（tab 对齐展示） */
export function formatScore(value: number): string {
  return value.toFixed(3)
}

/** 命中分片序号展示：子切片 + 所属分段（旧数据无分段时只显示子切片） */
export function chunkPositionLabel(candidate: CandidateDiagnosis): string {
  const chunk = `#${candidate.chunkSeq}`
  return candidate.segmentSeq === null ? chunk : `${chunk} · 段 ${candidate.segmentSeq}`
}

/* ============ 批量诊断与导出（阶段 2.2） ============ */

/** 批量输入行解析结果 */
export type BatchCase = {
  /** 标签（人工辨识；负例以 `-` / `负例` / `neg` 开头） */
  label: string
  query: string
  negative: boolean
}

/** 批量运行结果（单条失败不阻断后续用例） */
export type BatchCaseResult = BatchCase & {
  outcome: SearchOutcomeView | null
  error: string | null
}

/** 导出 JSON 的元信息 */
export type DiagnosisExportMeta = {
  exportedAt: number
  baseIds: string[]
  baseNames: string[]
  topN: number
  budgetTokens: number
}

/**
 * 标签是否表示负例（期望零命中）。约定：以 `-` / `负` 开头，或 `neg` /
 * `negative` 开头（不区分大小写）——批量输入面向人工标注，约定尽量宽松。
 */
export function isNegativeLabel(label: string): boolean {
  const trimmed = label.trim()
  if (!trimmed) {
    return false
  }
  const lower = trimmed.toLowerCase()
  return (
    trimmed.startsWith("-") ||
    trimmed.startsWith("负") ||
    lower === "neg" ||
    lower === "negative" ||
    lower.startsWith("neg ") ||
    lower.startsWith("neg:") ||
    lower.startsWith("neg｜") ||
    lower.startsWith("negative ") ||
    lower.startsWith("negative:")
  )
}

/**
 * 解析批量输入：每行「标签 | query」，`#` 开头为注释、空行忽略；
 * 没有 `|` 时整行作为 query，标签同 query（最常见的人工快速输入）。
 */
export function parseBatchCases(text: string): BatchCase[] {
  const cases: BatchCase[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) {
      continue
    }
    const pipe = line.indexOf("|")
    const label = pipe >= 0 ? line.slice(0, pipe).trim() : line
    const query = pipe >= 0 ? line.slice(pipe + 1).trim() : line
    if (!query) {
      continue
    }
    cases.push({
      label: label || query,
      query,
      negative: isNegativeLabel(label),
    })
  }
  return cases
}

/** 批量汇总：正例保留 / 负例误注（以最终 hits 是否为空为准） */
export function summarizeBatch(results: readonly BatchCaseResult[]): {
  positive: number
  positiveKept: number
  negative: number
  negativeInjected: number
  failed: number
} {
  const positive = results.filter((result) => !result.negative)
  const negative = results.filter((result) => result.negative)
  return {
    positive: positive.length,
    positiveKept: positive.filter((result) => (result.outcome?.hits.length ?? 0) > 0).length,
    negative: negative.length,
    negativeInjected: negative.filter((result) => (result.outcome?.hits.length ?? 0) > 0).length,
    failed: results.filter((result) => result.error !== null || result.outcome === null).length,
  }
}

/** 导出时的阈值取首个带诊断的用例（同一批通常绑定同一知识库 / 策略） */
function exportThresholds(results: readonly BatchCaseResult[]): RecallThresholds {
  for (const result of results) {
    const base = result.outcome?.diagnosis?.bases[0]
    if (base) {
      return base.thresholds
    }
  }
  return DEFAULT_RECALL_THRESHOLDS
}

/**
 * 构造批量诊断导出 JSON（后端 `kb_eval::DiagnosisExport` 的输入）。
 * 只包含重放红线 / 收敛所需的字段，同时保留 hits / dropped 供人工核对。
 */
export function buildDiagnosisExport(
  results: readonly BatchCaseResult[],
  meta: DiagnosisExportMeta
): string {
  const payload = {
    kind: "sanctum-kb-diagnosis-export",
    version: 1,
    exportedAt: meta.exportedAt,
    baseIds: meta.baseIds,
    baseNames: meta.baseNames,
    topN: meta.topN,
    budgetTokens: meta.budgetTokens,
    thresholds: exportThresholds(results),
    cases: results.map((result) => ({
      label: result.label,
      query: result.query,
      negative: result.negative,
      error: result.error,
      hits: result.outcome?.hits ?? [],
      dropped: result.outcome?.dropped ?? 0,
      diagnosis: result.outcome?.diagnosis ?? null,
    })),
  }
  return JSON.stringify(payload, null, 2)
}
