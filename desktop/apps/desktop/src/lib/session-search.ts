/**
 * 任务搜索（B-16）：内存过滤会话标题与用户可见消息正文。
 *
 * 对标 ZCode（当前 HEAD 的 TaskSearchDialog 已无挂载，实际全局搜索是
 * CommandCenterDialog + taskIndexRepo）：
 * - 标题 / 正文整段查询词大小写不敏感子串匹配（`LIKE '%query%'` 同口径，
 *   不拆词、不模糊）；
 * - 命中即入选，按 `updatedAt` 降序，无相关度重排；
 * - 片段取命中点前 20 / 后 72 字符、单条 ≤140；标题命中但正文未命中时
 *   回退首段可见正文前 140 字；
 * - 只搜索用户可见正文（跳过 compaction 摘要 / reasoning / 工具过程），
 *   每会话上限 200,000 字符。
 */
import type { ChatMessage, Session } from "@/lib/types"

export type SearchRange = {
  start: number
  end: number
}

export type SessionSearchSnippet = {
  text: string
  /** 高亮区间（相对 text，按空白拆词，合并重叠 / 相邻区间） */
  ranges: SearchRange[]
}

export type SessionSearchHit = {
  sessionId: string
  title: string
  titleRanges: SearchRange[]
  snippet: SessionSearchSnippet | null
  /** 命中的消息 id（打开会话后定位用；仅标题命中时为 null） */
  messageId: string | null
  projectId: string | null
  updatedAt: number
}

export const SEARCH_RESULT_LIMIT = 30
export const SEARCH_RECENT_LIMIT = 8
/** 每会话参与搜索的正文上限（对齐 ZCode TASK_SEARCH_TEXT_MAX_CHARS） */
export const SEARCH_TEXT_MAX_CHARS = 200_000
/** 片段窗口：命中点前 20 / 后 72，单条不超过 140 字符 */
export const SEARCH_SNIPPET_BEFORE = 20
export const SEARCH_SNIPPET_AFTER = 72
export const SEARCH_SNIPPET_MAX = 140

/**
 * 消息参与搜索的可见正文：compaction 摘要 / 空正文不参与；
 * 用户消息把内联上下文 token（`[名称](attach:id)` 等）还原为气泡上可见的名称。
 */
export function messageSearchText(message: ChatMessage): string {
  if (message.compaction || !message.content) {
    return ""
  }
  if (message.role !== "user") {
    return message.content
  }
  // 与气泡 tokenizer 同口径：外部链接保持原文，上下文 token 只留可见名称
  return message.content.replace(
    /\[([^\]\n]+)\]\(([^)\n]*)\)/g,
    (token: string, name: string, href: string) =>
      /^(https?|mailto|file):/i.test(href) ? token : name
  )
}

function mergeRanges(ranges: SearchRange[]): SearchRange[] {
  if (ranges.length <= 1) {
    return ranges
  }
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: SearchRange[] = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end)
    } else {
      merged.push({ ...range })
    }
  }
  return merged
}

/** 查询按空白拆词、去重、小写化（高亮与片段定位共用） */
function queryTerms(query: string): string[] {
  return Array.from(
    new Set(
      query
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
    )
  )
}

/**
 * 结果高亮区间：查询按空白拆词、去重、大小写不敏感 `indexOf` 匹配，
 * 合并重叠 / 相邻区间（对标 ZCode `HighlightedMatchText`；仅用于高亮，
 * 比整段匹配更宽松）。
 */
export function searchRanges(text: string, query: string): SearchRange[] {
  if (!text) {
    return []
  }
  const terms = queryTerms(query)
  if (terms.length === 0) {
    return []
  }
  const haystack = text.toLowerCase()
  const ranges: SearchRange[] = []
  for (const term of terms) {
    let from = 0
    while (from <= haystack.length) {
      const index = haystack.indexOf(term, from)
      if (index < 0) {
        break
      }
      ranges.push({ start: index, end: index + term.length })
      from = index + term.length
    }
  }
  return mergeRanges(ranges)
}

/**
 * 命中片段：整段查询词定位（ZCode `indexOf(search)` 同口径），
 * 截取前 20 / 后 72 字符、单条 ≤140，前后补省略号后在最终文本上重算高亮区间。
 */
export function buildSnippet(
  text: string,
  query: string
): SessionSearchSnippet | null {
  const term = query.trim()
  if (!term || !text) {
    return null
  }
  const index = text.toLowerCase().indexOf(term.toLowerCase())
  if (index < 0) {
    return null
  }
  const start = Math.max(0, index - SEARCH_SNIPPET_BEFORE)
  let end = Math.min(text.length, index + term.length + SEARCH_SNIPPET_AFTER)
  if (end - start > SEARCH_SNIPPET_MAX) {
    end = Math.min(text.length, start + SEARCH_SNIPPET_MAX)
  }
  const prefix = start > 0 ? "…" : ""
  const suffix = end < text.length ? "…" : ""
  const snippet = (prefix + text.slice(start, end) + suffix).trim()
  if (!snippet) {
    return null
  }
  return { text: snippet, ranges: searchRanges(snippet, query) }
}

/** 标题命中但正文未命中：取首段可见正文前 140 字作为摘要（对齐 ZCode 回退） */
function fallbackSnippet(messages: ChatMessage[]): SessionSearchSnippet | null {
  let text = ""
  for (const message of messages) {
    const part = messageSearchText(message).trim()
    if (!part) {
      continue
    }
    text = text ? `${text}\n${part}` : part
    if (text.length >= SEARCH_SNIPPET_MAX) {
      break
    }
  }
  const trimmed = text.trim()
  if (!trimmed) {
    return null
  }
  return {
    text:
      trimmed.length > SEARCH_SNIPPET_MAX
        ? `${trimmed.slice(0, SEARCH_SNIPPET_MAX)}…`
        : trimmed,
    ranges: [],
  }
}

/** 搜索任务：标题或消息正文整段命中；按更新时间降序，最多 `limit` 条 */
export function searchSessions(
  sessions: Session[],
  rawQuery: string,
  limit = SEARCH_RESULT_LIMIT
): SessionSearchHit[] {
  const query = rawQuery.trim()
  if (!query || limit <= 0) {
    return []
  }
  const needle = query.toLowerCase()
  const hits: SessionSearchHit[] = []
  // 归档会话默认在侧栏隐藏（B-17），搜索不返回幽灵结果
  const ordered = sessions
    .filter((session) => !session.archived)
    .sort((a, b) => b.updatedAt - a.updatedAt)

  for (const session of ordered) {
    const titleRanges = searchRanges(session.title, query)
    const titleMatched = session.title.toLowerCase().includes(needle)
    let matchedId: string | null = null
    let matchedText: string | null = null
    let remaining = SEARCH_TEXT_MAX_CHARS

    for (const message of session.messages) {
      if (remaining <= 0) {
        break
      }
      const text = messageSearchText(message)
      if (!text) {
        continue
      }
      const slice = text.length > remaining ? text.slice(0, remaining) : text
      remaining -= slice.length
      if (slice.toLowerCase().includes(needle)) {
        matchedId = message.id
        matchedText = slice
        break
      }
    }

    if (!titleMatched && !matchedText) {
      continue
    }

    hits.push({
      sessionId: session.id,
      title: session.title,
      titleRanges,
      snippet: matchedText
        ? buildSnippet(matchedText, query)
        : fallbackSnippet(session.messages),
      messageId: matchedText ? matchedId : null,
      projectId: session.projectId,
      updatedAt: session.updatedAt,
    })
    if (hits.length >= limit) {
      break
    }
  }
  return hits
}

/** 空查询时的最近任务（对齐 ZCode CommandCenter 的 recentTaskList） */
export function recentSessions(
  sessions: Session[],
  limit = SEARCH_RECENT_LIMIT
): SessionSearchHit[] {
  if (limit <= 0) {
    return []
  }
  return sessions
    .filter((session) => !session.archived)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
    .map((session) => ({
      sessionId: session.id,
      title: session.title,
      titleRanges: [],
      snippet: null,
      messageId: null,
      projectId: session.projectId,
      updatedAt: session.updatedAt,
    }))
}
