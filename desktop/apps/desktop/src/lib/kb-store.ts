import * as React from "react"

import {
  DEFAULT_DOC_MODELS,
  initialChunkPolicies,
  initialRecallPolicies,
} from "./knowledge-data"
import type {
  ChunkPolicy,
  DocChunk,
  DocFile,
  DocModelSettings,
  DocNode,
  DocProcessEvent,
  DocProcessStepState,
  DocSegment,
  KnowledgeBase,
  RecallPolicy,
} from "./types"
import { DOC_PROCESS_STEPS } from "./types"
import { kbSaveConfig, kbState } from "./tauri"

/**
 * 知识大脑状态（桌面端）：单一模块级 store，后端（SQLite + Tantivy + MonaVec）
 * 是切片内容 / 向量 / 索引的唯一事实源；前端维护配置镜像并 debounce 回写
 * kb_save_config（diff 驱动后端级联：节点删除清理索引、切片启停同步检索）。
 */

/** 单个文档的处理进度（步骤条数据源） */
export type DocProcessState = {
  /** 步骤节点状态（固定 6 步，按 DOC_PROCESS_STEPS 顺序） */
  steps: DocProcessStepState[]
  /** 处理是否进行中（进行中禁止点击节点重跑） */
  running: boolean
  /** 步骤条是否展开（卡片上可折叠） */
  expanded: boolean
  /** 本轮处理从哪一步开始（用于区分「点击重跑」的起点） */
  fromStep?: string
}

export type KbStore = {
  loaded: boolean
  bases: KnowledgeBase[]
  chunkPolicies: ChunkPolicy[]
  recallPolicies: RecallPolicy[]
  docNodes: DocNode[]
  docSegments: DocSegment[]
  docChunks: DocChunk[]
  docModels: DocModelSettings
  /** 文档处理步骤状态（docId → 步骤条） */
  docProcess: Record<string, DocProcessState>
}

let state: KbStore = {
  loaded: false,
  bases: [],
  chunkPolicies: [],
  recallPolicies: [],
  docNodes: [],
  docSegments: [],
  docChunks: [],
  docModels: DEFAULT_DOC_MODELS,
  docProcess: {},
}

/** 初始步骤条：全部 pending */
export function initialProcessSteps(): DocProcessStepState[] {
  return DOC_PROCESS_STEPS.map((step) => ({ step: step.id, status: "pending" }))
}

/** 应用一条步骤事件（纯函数：返回新步骤条，不改原数组） */
export function applyProcessEvent(
  current: DocProcessState | undefined,
  event: DocProcessEvent
): DocProcessState {
  const steps = (current?.steps ?? initialProcessSteps()).map((item) =>
    item.step === event.step
      ? {
          ...item,
          status: event.status as DocProcessStepState["status"],
          detail: event.detail,
        }
      : item
  )
  // finish 事件即本轮结束；其余步骤事件（含 done / skipped）说明处理仍在推进中
  return {
    steps,
    running: event.step !== "finish",
    expanded: current?.expanded ?? true,
    fromStep: current?.fromStep,
  }
}

/** 开始一轮处理：从 fromStep 起重置为 pending（前面步骤保留完成态） */
export function startProcessFrom(fromStep: string): DocProcessStepState[] {
  const order = DOC_PROCESS_STEPS.map((s) => s.id)
  const startIndex = order.indexOf(fromStep as (typeof order)[number])
  return DOC_PROCESS_STEPS.map((step, index) => ({
    step: step.id,
    status: index < startIndex ? "done" : "pending",
  }))
}

const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) {
    listener()
  }
}

export function subscribeKb(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getKbState(): KbStore {
  return state
}

/** 直接更新内存状态（不经镜像回写；用于导入等后端权威写入后的刷新） */
export function setKbStateQuiet(next: Partial<KbStore>) {
  state = { ...state, ...next }
  emit()
}

/* ============ 文档处理步骤条状态（不经镜像回写） ============ */

/** 应用步骤事件并同步文档卡片状态（仅 finish 事件携带 docStatus/chunkCount） */
export function applyDocProcessEvent(event: DocProcessEvent) {
  const current = state.docProcess[event.docId]
  const nextProcess = applyProcessEvent(current, event)
  let docNodes = state.docNodes
  if (event.docNode) {
    // 首次导入的 prepare 事件：卡片在导入开始即出现
    const exists = docNodes.some((node) => node.id === event.docNode!.id)
    docNodes = exists
      ? docNodes.map((node) => (node.id === event.docNode!.id ? event.docNode! : node))
      : [...docNodes, event.docNode]
  }
  if (event.step === "finish" && event.docStatus) {
    docNodes = docNodes.map((node) =>
      node.kind === "file" && node.id === event.docId
        ? {
            ...node,
            status: event.docStatus!,
            chunkCount: event.chunkCount ?? node.chunkCount,
          }
        : node
    )
  }
  state = {
    ...state,
    docNodes,
    docProcess: { ...state.docProcess, [event.docId]: nextProcess },
  }
  emit()
}

/** 开始一轮处理：重置该文档步骤条（fromStep 之前保留完成态、之后 pending，running=true） */
export function beginDocProcess(docId: string, fromStep: string) {
  state = {
    ...state,
    docNodes: state.docNodes.map((node) =>
      node.kind === "file" && node.id === docId ? { ...node, status: "processing" } : node
    ),
    docProcess: {
      ...state.docProcess,
      [docId]: {
        steps: startProcessFrom(fromStep),
        running: true,
        expanded: true,
        fromStep,
      },
    },
  }
  emit()
}

/** 结束一轮处理（命令失败 / 抛错时兜底收敛 running） */
export function finishDocProcess(docId: string, failedDetail?: string) {
  const current = state.docProcess[docId]
  if (!current) {
    return
  }
  const steps = current.steps.map((item) =>
    item.status === "running"
      ? { ...item, status: "failed" as const, detail: failedDetail }
      : item
  )
  state = {
    ...state,
    docProcess: { ...state.docProcess, [docId]: { ...current, steps, running: false } },
  }
  emit()
}

/** 打开 / 收起步骤条（持久化在 store；导入 / 重新处理期间默认展开） */
export function setDocProcessExpanded(docId: string, expanded: boolean) {
  const current = state.docProcess[docId]
  if (!current) {
    return
  }
  state = {
    ...state,
    docProcess: { ...state.docProcess, [docId]: { ...current, expanded } },
  }
  emit()
}

/** 该文档是否正在处理（前端禁用节点点击与重新处理按钮的依据） */
export function isDocProcessing(docId: string): boolean {
  return state.docProcess[docId]?.running ?? false
}

/** 将文档节点合并进 store（导入 prepare 后立即显示出 processing 卡片） */
export function upsertDocNode(node: DocFile) {
  const exists = state.docNodes.some((item) => item.id === node.id)
  state = {
    ...state,
    docNodes: exists
      ? state.docNodes.map((item) => (item.id === node.id ? node : item))
      : [...state.docNodes, node],
  }
  emit()
}

/* ============ 镜像回写（debounce 600ms） ============ */

let saveTimer: ReturnType<typeof setTimeout> | null = null

function scheduleSaveConfig() {
  if (saveTimer !== null) {
    clearTimeout(saveTimer)
  }
  saveTimer = setTimeout(() => {
    saveTimer = null
    const current = state
    void kbSaveConfig({
      bases: current.bases,
      chunkPolicies: current.chunkPolicies,
      recallPolicies: current.recallPolicies,
      docNodes: current.docNodes,
      docModels: current.docModels,
      chunkFlags: current.docChunks.map((chunk) => ({
        id: chunk.id,
        enabled: chunk.enabled,
      })),
      segmentFlags: current.docSegments.map((segment) => ({
        id: segment.id,
        enabled: segment.enabled,
      })),
    }).catch((error) => {
      console.error("[sanctum] 知识配置保存失败", error)
    })
  }, 600)
}

/** 更新状态并调度镜像回写（面板交互的唯一入口） */
export function updateKb(patch: Partial<KbStore>) {
  state = { ...state, ...patch }
  emit()
  scheduleSaveConfig()
}

/* ============ 启动装载 ============ */

export async function bootKb(): Promise<void> {
  const payload = await kbState()
  const bases = Array.isArray(payload.bases) ? (payload.bases as KnowledgeBase[]) : []
  const chunkPolicies = Array.isArray(payload.chunkPolicies)
    ? (payload.chunkPolicies as ChunkPolicy[])
    : []
  const recallPolicies = Array.isArray(payload.recallPolicies)
    ? (payload.recallPolicies as RecallPolicy[])
    : []
  state = {
    loaded: true,
    bases,
    // 出厂默认策略：后端无存数据时写入默认切片 / 召回策略并回存
    chunkPolicies: chunkPolicies.length > 0 ? chunkPolicies : initialChunkPolicies,
    recallPolicies: recallPolicies.length > 0 ? recallPolicies : initialRecallPolicies,
    docNodes: Array.isArray(payload.docNodes) ? (payload.docNodes as DocNode[]) : [],
    docSegments: Array.isArray(payload.docSegments)
      ? (payload.docSegments as DocSegment[])
      : [],
    docChunks: Array.isArray(payload.docChunks) ? (payload.docChunks as DocChunk[]) : [],
    docModels:
      payload.docModels &&
      typeof payload.docModels === "object" &&
      "llmModelId" in payload.docModels
        ? (payload.docModels as DocModelSettings)
        : DEFAULT_DOC_MODELS,
    docProcess: state.docProcess,
  }
  emit()
  // 首次启动（后端无策略数据）时回存出厂默认
  if (chunkPolicies.length === 0 || recallPolicies.length === 0) {
    scheduleSaveConfig()
  }
}

/* ============ React 绑定 ============ */

/** 订阅知识域状态（useSyncExternalStore 语义） */
export function useKb(): KbStore {
  return React.useSyncExternalStore(subscribeKb, getKbState, getKbState)
}
