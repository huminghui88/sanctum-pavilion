import type {
  ChunkPolicy,
  DocChunk,
  DocFile,
  DocNode,
  KnowledgeBase,
  RecallPolicy,
  RetrievalHit,
  RetrievalRecord,
} from "./types"
import { docsInBase } from "./doc-tree"

/**
 * 知识召回的上下文余量控制。
 *
 * 召回策略只决定「召回多少候选、是否重排」；最终注入多少内容必须服从当前上下文的可用余量：
 *   余量 = 上下文窗口 − 已用 − 输出预留 − 后续步骤预留
 * 余量不足时按相关性从高到低装入能放下的切片，其余丢弃，保证模型仍有空间执行后续步骤和输出。
 */

/** 模型未配置最大输出时，按上下文窗口的该比例预留输出 */
export const OUTPUT_RESERVE_RATIO = 0.15

/** 预留给后续步骤（工具结果、本轮内的多步调用）的上下文比例 */
export const STEP_RESERVE_RATIO = 0.2

/** 模型未配置上下文窗口时的保守召回预算（tokens） */
export const FALLBACK_RECALL_BUDGET = 8000

/** 单个切片注入上下文时的包装开销（来源标注、分隔符，tokens） */
export const HIT_WRAPPER_TOKENS = 24

export type RecallBudget = {
  /** 允许用于知识召回的 tokens */
  recall: number
  /** 模型未配置上下文窗口，预算为保守默认值 */
  approx: boolean
  /** 预算的各组成部分（approx 时为 null） */
  parts: {
    contextWindow: number
    used: number
    outputReserve: number
    stepReserve: number
  } | null
}

/** 计算当前上下文中可用于知识召回的 tokens */
export function computeRecallBudget(input: {
  contextWindow?: number
  maxOutput?: number
  usedTokens: number
}): RecallBudget {
  const window = input.contextWindow
  if (!window || window <= 0) {
    return { recall: FALLBACK_RECALL_BUDGET, approx: true, parts: null }
  }
  const used = Math.max(0, input.usedTokens)
  const outputReserve =
    input.maxOutput && input.maxOutput > 0
      ? Math.min(input.maxOutput, window)
      : Math.ceil(window * OUTPUT_RESERVE_RATIO)
  const stepReserve = Math.ceil(window * STEP_RESERVE_RATIO)
  const recall = Math.max(0, window - used - outputReserve - stepReserve)
  return {
    recall,
    approx: false,
    parts: { contextWindow: window, used, outputReserve, stepReserve },
  }
}

/**
 * 在预算内从已排序的候选中选取要注入的切片。
 * 最多取 topN 条（由调用方的业务逻辑传入）；放不下的条目跳过并计入 dropped，
 * 继续尝试后面更小的切片，以尽量利用余量。
 */
export function selectHitsWithinBudget(
  candidates: RetrievalHit[],
  options: { topN: number; budgetTokens: number; wrapperTokens?: number }
): { hits: RetrievalHit[]; dropped: number; usedTokens: number } {
  const wrapper = options.wrapperTokens ?? HIT_WRAPPER_TOKENS
  const hits: RetrievalHit[] = []
  let usedTokens = 0
  let dropped = 0
  for (const candidate of candidates.slice(0, Math.max(0, options.topN))) {
    const cost = candidate.tokens + wrapper
    if (usedTokens + cost <= options.budgetTokens) {
      hits.push(candidate)
      usedTokens += cost
    } else {
      dropped += 1
    }
  }
  return { hits, dropped, usedTokens }
}

/** 由字符串生成稳定的伪随机数（0 到 1），使原型 mock 的检索结果可复现 */
function seededUnit(seed: string): number {
  let hash = 2166136261
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return (hash % 1000) / 1000
}

/**
 * 两个文本是否共享连续片段（关键词提取会切掉「对/与」等连接词，
 * 如「对比竞品功能」→「比竞品功能」，与文档名「竞品功能对比.md」互为包含
 * 但方向相反，单向 includes 会漏判）。
 * 最小片段长度随关键词长度动态：≥5 字要求共享 3 字片段（避免「功能」这类
 * 常见 2 字词造成误报），短词回退 2 字。
 */
export function sharesTextFragment(a: string, b: string): boolean {
  const minLen = a.length >= 5 ? 3 : 2
  for (let i = 0; i <= a.length - minLen; i += 1) {
    if (b.includes(a.slice(i, i + minLen))) {
      return true
    }
  }
  return false
}

/** 关键词相关性加成：命中文档名或切片标题的关键词越多，得分越高（上限 0.2） */
function keywordBoost(keywords: string[] | undefined, docName: string, title?: string): number {
  if (!keywords || keywords.length === 0) {
    return 0
  }
  const text = `${docName} ${title ?? ""}`.toLowerCase()
  const hits = keywords.filter((keyword) => {
    const kw = keyword.toLowerCase()
    return Boolean(kw) && (text.includes(kw) || sharesTextFragment(kw, text))
  }).length
  return Math.min(hits * 0.08, 0.2)
}

/**
 * 原型 mock：为文档生成已按相关性排序的候选切片。
 * 有切片数据时按启用切片逐条生成（停用切片不产生候选，即退出召回）；
 * 无切片数据的文档回退为固定 2 条候选，tokens 取父切片上限的一部分。
 * 基础得分用文档 id + 切片序号的稳定伪随机值模拟，保证结果可复现；
 * 传入 keywords 时按命中文档名 / 切片标题的关键词数量加成，模拟真实语义检索的相关性。
 */
export function mockCandidates(
  docs: DocFile[],
  parentMaxTokens: number,
  chunks?: DocChunk[],
  keywords?: string[]
): RetrievalHit[] {
  const hits: RetrievalHit[] = []
  docs.forEach((doc, docIndex) => {
    const docChunks = chunks?.filter((chunk) => chunk.docId === doc.id)
    if (docChunks && docChunks.length > 0) {
      for (const chunk of docChunks) {
        if (!chunk.enabled) {
          continue
        }
        const seed = `${chunk.id}`
        const base = 0.96 - docIndex * 0.03 - seededUnit(seed) * 0.12
        hits.push({
          docId: doc.id,
          docName: doc.name,
          tokens: chunk.tokens,
          score:
            Math.min(0.95, Math.round((base + keywordBoost(keywords, doc.name, chunk.title)) * 100) / 100),
        })
      }
      return
    }
    const count = 2
    for (let index = 0; index < count; index += 1) {
      const seed = `${doc.id}:${index}`
      const base = 0.96 - docIndex * 0.06 - index * 0.07 - seededUnit(seed) * 0.03
      hits.push({
        docId: doc.id,
        docName: doc.name,
        tokens: Math.round(parentMaxTokens * (0.55 + seededUnit(seed) * 0.4)),
        score:
          Math.min(0.95, Math.round((base + keywordBoost(keywords, doc.name)) * 100) / 100),
      })
    }
  })
  return hits.sort((a, b) => b.score - a.score)
}

export type RecallOutcome = {
  record: RetrievalRecord
  /** 因未绑定召回策略或没有可检索文档而跳过的知识库名称 */
  skippedBases: string[]
}

/**
 * 对一组知识库执行检索：每个知识库按其召回策略取 topK 条候选，合并后按相关性排序，
 * 再按业务传入的 topN 与上下文余量选取最终注入的切片。
 * 停用的切片不参与召回（传入 docChunks 时按启用切片生成候选）。
 */
export function recallFromBases(input: {
  bases: KnowledgeBase[]
  policies: RecallPolicy[]
  nodes: DocNode[]
  chunkPolicies: ChunkPolicy[]
  budget: RecallBudget
  topN: number
  /** 检索触发方式：用户显式指定 / 模型自行判定 */
  mode: "explicit" | "auto"
  /** 关键词：mock 中用于相关性加成（真实实现为向量查询） */
  keywords?: string[]
  /** 全部文档切片（含停用；用于过滤召回候选） */
  docChunks?: DocChunk[]
}): RecallOutcome {
  const skippedBases: string[] = []
  const candidates: RetrievalHit[] = []
  for (const base of input.bases) {
    const policy = input.policies.find((item) => item.id === base.recallPolicyId)
    const docs = docsInBase(base, input.nodes).filter((doc) => doc.status === "ready")
    if (!policy || docs.length === 0) {
      skippedBases.push(base.name)
      continue
    }
    // 真实实现按子切片向量相似度取前 topK 条候选；mock 中按启用切片生成候选后再按得分截取到 topK
    const baseCandidates = docs.flatMap((doc) => {
      const chunkPolicy = input.chunkPolicies.find((item) => item.id === doc.chunkPolicyId)
      return mockCandidates([doc], chunkPolicy?.parentMaxTokens ?? 1024, input.docChunks, input.keywords)
    })
    baseCandidates.sort((a, b) => b.score - a.score)
    candidates.push(...baseCandidates.slice(0, policy.topK))
  }
  candidates.sort((a, b) => b.score - a.score)
  const selected = selectHitsWithinBudget(candidates, {
    topN: input.topN,
    budgetTokens: input.budget.recall,
  })
  return {
    record: {
      mode: input.mode,
      bases: input.bases.map((base) => base.name),
      topN: input.topN,
      budgetTokens: input.budget.recall,
      budgetApprox: input.budget.approx,
      hits: selected.hits,
      dropped: selected.dropped,
    },
    skippedBases,
  }
}
