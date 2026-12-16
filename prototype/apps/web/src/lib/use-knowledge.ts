import { readStored, useLocalStateWith } from "./local-store"
import {
  CHUNK_POLICY_KEY,
  DOC_CHUNKS_KEY,
  DOC_MODELS_KEY,
  DOC_NODES_KEY,
  DEFAULT_DOC_MODELS,
  KB_KEY,
  loadDocChunks,
  loadDocNodes,
  loadKnowledgeBases,
  loadRecallPolicies,
  initialChunkPolicies,
  RECALL_POLICY_KEY,
} from "./knowledge-data"
import type {
  ChunkPolicy,
  DocChunk,
  DocModelSettings,
  DocNode,
  KnowledgeBase,
  RecallPolicy,
} from "./types"

/**
 * 知识大脑数据的读取入口（统一走带格式迁移的读取函数）。
 * 各页面各自持有同一 localStorage 键的状态；只在数据变化时写回，不会用旧值覆盖其他页面的修改。
 */

/** 已存知识库的 id → 名称（文档树从「挂在知识库下」迁移时用来命名文件夹） */
function legacyBaseNames(): Map<string, string> {
  const stored = readStored(KB_KEY)
  const names = new Map<string, string>()
  if (Array.isArray(stored)) {
    for (const item of stored) {
      if (item && typeof item.id === "string" && typeof item.name === "string") {
        names.set(item.id, item.name)
      }
    }
  }
  return names
}

export function useKnowledgeBases() {
  return useLocalStateWith<KnowledgeBase[]>(KB_KEY, loadKnowledgeBases)
}

export function useDocNodes() {
  return useLocalStateWith<DocNode[]>(DOC_NODES_KEY, (stored) =>
    loadDocNodes(stored, legacyBaseNames())
  )
}

/** 读取文档切片：过滤已删除文档；enabled 缺失的旧数据补为启用 */
export function useDocChunks() {
  return useLocalStateWith<DocChunk[]>(DOC_CHUNKS_KEY, (stored) => {
    const nodes = readStored(DOC_NODES_KEY)
    const docIds = new Set(
      (Array.isArray(nodes) ? nodes : [])
        .filter((node) => node && typeof node === "object" && node.kind === "file")
        .map((node) => String((node as { id: unknown }).id))
    )
    return loadDocChunks(stored, docIds)
  })
}

export function useChunkPolicies() {
  return useLocalStateWith<ChunkPolicy[]>(CHUNK_POLICY_KEY, (stored) =>
    Array.isArray(stored) ? (stored as ChunkPolicy[]) : initialChunkPolicies
  )
}

export function useRecallPolicies() {
  return useLocalStateWith<RecallPolicy[]>(RECALL_POLICY_KEY, loadRecallPolicies)
}

export function useDocModelSettings() {
  return useLocalStateWith<DocModelSettings>(DOC_MODELS_KEY, (stored) =>
    stored && typeof stored === "object" ? (stored as DocModelSettings) : DEFAULT_DOC_MODELS
  )
}
