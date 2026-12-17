import { useKb, updateKb, type KbStore } from "./kb-store"
import type {
  ChunkPolicy,
  DocChunk,
  DocModelSettings,
  DocNode,
  DocSegment,
  KnowledgeBase,
  RecallPolicy,
} from "./types"
/**
 * 知识大脑数据的读取入口（桌面端：状态来自 kb-store 单一模块级 store）。
 * 各页面经同一 store 读写，写回统一走 kb_save_config 镜像（后端 diff 驱动级联）。
 */

type Setter<T> = (value: T | ((current: T) => T)) => void

/** 生成绑定 kb-store 某一字段的 [value, setter] 对（兼容面板既有的 setState 用法）。
 * 本质是 hook（内部调 useKb），仅供本文件的 use* hooks 调用 */
function useKbSlice<K extends keyof KbStore, T extends KbStore[K]>(
  slice: K
): [T, Setter<T>] {
  const kb = useKb()
  const value = kb[slice] as T
  const setValue: Setter<T> = (next) => {
    const resolved =
      typeof next === "function" ? (next as (current: T) => T)(value) : next
    updateKb({ [slice]: resolved } as unknown as Partial<KbStore>)
  }
  return [value, setValue]
}

export function useKnowledgeBases() {
  return useKbSlice<"bases", KnowledgeBase[]>("bases")
}

export function useDocNodes() {
  return useKbSlice<"docNodes", DocNode[]>("docNodes")
}

/** 文档切片（含内容；内容为后端自产，前端仅镜像启停状态） */
export function useDocChunks() {
  return useKbSlice<"docChunks", DocChunk[]>("docChunks")
}

/** 文档分段（父子切片的父级；检索命中子切片后注入的是分段全文） */
export function useDocSegments() {
  return useKbSlice<"docSegments", DocSegment[]>("docSegments")
}

export function useChunkPolicies() {
  return useKbSlice<"chunkPolicies", ChunkPolicy[]>("chunkPolicies")
}

export function useRecallPolicies() {
  return useKbSlice<"recallPolicies", RecallPolicy[]>("recallPolicies")
}

export function useDocModelSettings() {
  return useKbSlice<"docModels", DocModelSettings>("docModels")
}

/** 文档处理实时进度（docId → 本轮步骤列表 / 运行中；历史轮次经 kbProcessHistory 查询） */
export function useDocProcess() {
  return useKb().docProcess
}
