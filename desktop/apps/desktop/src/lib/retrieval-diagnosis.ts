/**
 * 检索诊断（`kb_search` 的 diagnose 模式）类型与容错解析。
 *
 * 后端只在 `diagnose=true` 时返回 `diagnosis`（0.3）：每个候选的覆盖率、
 * 标题 / 文档名短语信号、精确余弦、融合分、命中分片序号，以及终态
 * （保留 / 红线 / 范围收敛 / 数量截断 / 预算）。调试面板只读展示，不改索引。
 */

export type DropReason = "redline" | "convergence" | "topK" | "budget"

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
  /** 精确余弦（无向量通道时为 0） */
  vectorScore: number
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
}

export const DROP_REASON_HINTS: Record<DropReason, string> = {
  redline: "有效词覆盖率不足、无标题 / 文档名短语命中且余弦低于门槛",
  convergence: "整库存在更强命中，弱命中被剔除",
  topK: "超出每库 topK 或全局 topN",
  budget: "上下文预算放不下",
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
  return value === "redline" || value === "convergence" || value === "topK" || value === "budget"
    ? value
    : null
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
    vectorScore: asNumber(value.vectorScore),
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
