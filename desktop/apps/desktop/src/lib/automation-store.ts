/**
 * 定时任务单源 store（B-24）。
 *
 * 设置面板与调度执行器共享同一份内存状态（`useSyncExternalStore`），
 * 避免 `useLocalStateWith` 各持副本导致「停用后调度器仍按旧值触发」。
 * 持久化到 kv `fangcun-automations`；装载失败时不回写（A-25 空覆盖纪律）。
 */

import * as React from "react"

import { kvGet, kvSet } from "./tauri"
import { nextId } from "./local-store"
import {
  AUTOMATION_MAX,
  AUTOMATION_SETTINGS_KEY,
  AUTOMATION_SETTINGS_VERSION,
  DEFAULT_AUTOMATION_SETTINGS,
  loadAutomationSettings,
  pruneRuns,
  type Automation,
  type AutomationRun,
} from "./automation"
import {
  nextScheduleRunAt,
  normalizeScheduleAnchor,
  scheduleKey,
  type AutomationSchedule,
} from "./automation-schedule"

export type AutomationSnapshot = {
  hydrated: boolean
  /** kv 读取 / 解析失败：保持默认空态但禁止回写，避免清空用户配置 */
  loadFailed: boolean
  automations: Automation[]
  runs: AutomationRun[]
}

let snapshot: AutomationSnapshot = {
  hydrated: false,
  loadFailed: false,
  automations: [],
  runs: [],
}

const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) {
    listener()
  }
}

function setState(patch: Partial<AutomationSnapshot>) {
  snapshot = { ...snapshot, ...patch }
  emit()
}

let persistTimer: ReturnType<typeof setTimeout> | null = null

function schedulePersist() {
  if (!snapshot.hydrated || snapshot.loadFailed) {
    return
  }
  if (persistTimer) {
    clearTimeout(persistTimer)
  }
  persistTimer = setTimeout(() => {
    persistTimer = null
    const payload = JSON.stringify({
      version: AUTOMATION_SETTINGS_VERSION,
      automations: snapshot.automations,
      runs: snapshot.runs,
    })
    void kvSet(AUTOMATION_SETTINGS_KEY, payload).catch(() => {
      // 持久化失败保留内存态；下次变更重试，不打断调度
    })
  }, 250)
}

let hydratePromise: Promise<void> | null = null

/** 幂等装载：修复上次进程遗留的 pending / running 运行为 skipped（应用退出中断） */
export function ensureAutomationsLoaded(): Promise<void> {
  if (hydratePromise) {
    return hydratePromise
  }
  hydratePromise = (async () => {
    try {
      const stored = await kvGet(AUTOMATION_SETTINGS_KEY)
      const parsed = stored
        ? loadAutomationSettings(JSON.parse(stored))
        : DEFAULT_AUTOMATION_SETTINGS
      const now = Date.now()
      let repaired = false
      const runs = parsed.runs.map((run) => {
        if (run.status !== "pending" && run.status !== "running") {
          return run
        }
        repaired = true
        return {
          ...run,
          status: "skipped" as const,
          endedAt: now,
          error: "应用退出中断，未执行",
        }
      })
      // 一次性任务已认领（nextRunAt=null）但进程在开跑前退出：pending run 已
      // 修复为 skipped，这里同步补终结标记，避免任务永远停在“启用但无下次”。
      const automations = parsed.automations.map((automation) => {
        if (
          automation.schedule.kind === "once" &&
          automation.enabled &&
          automation.nextRunAt === null &&
          automation.schedule.at <= now &&
          automation.finishedAt === undefined
        ) {
          repaired = true
          return {
            ...automation,
            enabled: false,
            finishedAt: now,
          }
        }
        return automation
      })
      setState({
        hydrated: true,
        loadFailed: false,
        automations,
        runs,
      })
      if (repaired) {
        schedulePersist()
      }
    } catch {
      // 读取 / JSON 解析失败：保持空态并禁止回写，等下次启动重试
      setState({ hydrated: true, loadFailed: true })
    }
  })()
  return hydratePromise
}

export function subscribeAutomations(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getAutomationSnapshot(): AutomationSnapshot {
  return snapshot
}

/** React 绑定（设置面板 / 调度器共用） */
export function useAutomations(): AutomationSnapshot {
  return React.useSyncExternalStore(
    subscribeAutomations,
    getAutomationSnapshot,
    getAutomationSnapshot
  )
}

export function findAutomation(id: string): Automation | null {
  return snapshot.automations.find((item) => item.id === id) ?? null
}

function canEnableSchedule(
  schedule: AutomationSchedule,
  finishedAt: number | undefined,
  now: number
): boolean {
  return (
    schedule.kind !== "once" ||
    (finishedAt === undefined && schedule.at > now)
  )
}

export function createAutomation(input: {
  name: string
  schedule: AutomationSchedule
  prompt: string
  projectId: string | null
  modelId: string | null
  thinking: string
  enabled: boolean
}): Automation | null {
  if (snapshot.automations.length >= AUTOMATION_MAX) {
    return null
  }
  const now = Date.now()
  const schedule = normalizeScheduleAnchor(input.schedule, null, now)
  const enabled =
    input.enabled && canEnableSchedule(schedule, undefined, now)
  const item: Automation = {
    id: nextId("auto"),
    name: input.name.trim(),
    schedule,
    prompt: input.prompt.trim(),
    projectId: input.projectId,
    modelId: input.modelId,
    thinking: input.thinking.trim(),
    enabled,
    createdAt: now,
    updatedAt: now,
    nextRunAt: enabled ? nextScheduleRunAt(schedule, now) : null,
  }
  setState({ automations: [item, ...snapshot.automations] })
  schedulePersist()
  return item
}

export function updateAutomation(
  id: string,
  patch: {
    name?: string
    schedule?: AutomationSchedule
    prompt?: string
    projectId?: string | null
    modelId?: string | null
    thinking?: string
    enabled?: boolean
  }
): Automation | null {
  const current = snapshot.automations.find((item) => item.id === id)
  if (!current) {
    return null
  }
  const now = Date.now()
  const schedule = patch.schedule
    ? normalizeScheduleAnchor(patch.schedule, current.schedule, now)
    : current.schedule
  const scheduleChanged = patch.schedule
    ? scheduleKey(schedule) !== scheduleKey(current.schedule)
    : false
  // 一次性任务改到未来时间 = 重新安排，清除终结标记；仅改提示词 / 模型
  // 时保留 finishedAt，任务仍是已结束状态。
  let finishedAt = current.finishedAt
  if (schedule.kind !== "once") {
    finishedAt = undefined
  } else if (scheduleChanged && schedule.at > now) {
    finishedAt = undefined
  }
  const requestedEnabled = patch.enabled ?? current.enabled
  const enabled =
    requestedEnabled && canEnableSchedule(schedule, finishedAt, now)
  const enabledChanged = enabled !== current.enabled
  const nextRunAt =
    !enabled
      ? null
      : scheduleChanged || enabledChanged || current.nextRunAt === null
        ? nextScheduleRunAt(schedule, now)
        : current.nextRunAt
  const updated: Automation = {
    ...current,
    ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
    schedule,
    ...(patch.prompt !== undefined ? { prompt: patch.prompt.trim() } : {}),
    ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
    ...(patch.modelId !== undefined ? { modelId: patch.modelId } : {}),
    ...(patch.thinking !== undefined
      ? { thinking: patch.thinking.trim() }
      : {}),
    enabled,
    nextRunAt,
    updatedAt: now,
    finishedAt,
  }
  setState({
    automations: snapshot.automations.map((item) => (item.id === id ? updated : item)),
  })
  schedulePersist()
  return updated
}

/**
 * 调度器专用：推进 / 回填下一次触发时刻（不改 updatedAt——这是调度状态，
 * 不是用户编辑）。与 updateAutomation 分开避免误触发「重算 nextRunAt」。
 */
export function setAutomationNextRunAt(id: string, next: number | null): void {
  let found = false
  const automations = snapshot.automations.map((item) => {
    if (item.id !== id) {
      return item
    }
    found = true
    return item.nextRunAt === next ? item : { ...item, nextRunAt: next }
  })
  if (!found) {
    return
  }
  setState({ automations })
  schedulePersist()
}

/**
 * 一次性任务终结（派发成功 / 错过 / 手动运行消耗）：关闭调度并记 finishedAt。
 * 保留记录与运行历史，不自动删除；不改 updatedAt（属于调度状态而非用户编辑）。
 */
export function finishOneTimeAutomation(id: string): void {
  const current = snapshot.automations.find((item) => item.id === id)
  if (!current || current.schedule.kind !== "once") {
    return
  }
  if (
    current.finishedAt !== undefined &&
    !current.enabled &&
    current.nextRunAt === null
  ) {
    return
  }
  const now = Date.now()
  const automations = snapshot.automations.map((item) =>
    item.id === id
      ? {
          ...item,
          enabled: false,
          nextRunAt: null,
          finishedAt: item.finishedAt ?? now,
        }
      : item
  )
  setState({ automations })
  schedulePersist()
}

export function deleteAutomation(id: string): void {
  setState({
    automations: snapshot.automations.filter((item) => item.id !== id),
    runs: snapshot.runs.filter((run) => run.automationId !== id),
  })
  schedulePersist()
}

/** 停用即时生效：下一次 tick 起不再触发；尚未开始的定时运行记 skipped。
 *  返回更新后的任务（含重算的 nextRunAt），供 UI 展示下次运行。 */
export function setAutomationEnabled(
  id: string,
  enabled: boolean
): Automation | null {
  const updated = updateAutomation(id, { enabled })
  if (!updated) {
    return null
  }
  if (enabled) {
    // 已过执行时间的一次性任务无法再启用；顺手终结，列表状态从「已停用」
    // 变为「已结束」，避免留下永远无法启用的开关。
    if (!updated.enabled && updated.schedule.kind === "once") {
      finishOneTimeAutomation(id)
    }
    return updated
  }
  const now = Date.now()
  const skippedOnceRun =
    updated.schedule.kind === "once" &&
    snapshot.runs.some(
      (run) =>
        run.automationId === id &&
        run.trigger === "schedule" &&
        run.status === "pending"
    )
  const runs = snapshot.runs.map((run) =>
    run.automationId === id && run.trigger === "schedule" && run.status === "pending"
      ? {
          ...run,
          status: "skipped" as const,
          endedAt: now,
          error: "已停用，本次运行取消",
        }
      : run
  )
  setState({ runs })
  schedulePersist()
  // 一次性任务已到点认领后才会有 pending 定时运行；取消即消耗唯一机会
  if (skippedOnceRun) {
    finishOneTimeAutomation(id)
  }
  return updated
}

export function addRun(run: AutomationRun): void {
  setState({ runs: pruneRuns([run, ...snapshot.runs]) })
  schedulePersist()
}

export function updateRun(id: string, patch: Partial<AutomationRun>): void {
  let found = false
  const runs = snapshot.runs.map((run) => {
    if (run.id !== id) {
      return run
    }
    found = true
    return { ...run, ...patch }
  })
  if (!found) {
    return
  }
  setState({ runs: pruneRuns(runs) })
  schedulePersist()
}
