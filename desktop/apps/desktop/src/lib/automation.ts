/**
 * 定时任务领域模型、持久化容错与运行策略（B-24，Node 可测）。
 *
 * 设计边界：
 * - 定义与运行历史存 kv `fangcun-automations`（前端单源 store），因为会话/消息的
 *   唯一权威在前端镜像；Rust 只发 `automation-tick` 唤醒事件（见 automation_tick.rs）。
 * - 计划模型见 `automation-schedule.ts`：可视化频率 / 仅一次 / 锚点间隔 / 高级
 *   cron；固定频率最终编译为 5 段 cron（本地时区）交给 croner。
 * - 错过的触发沿用 ZCode 口径：晚于计划 >5 分钟视为错过，记 skipped 不补跑；
 *   ≤5 分钟（短暂重启 / 休眠恢复）仍执行一次；一次性任务错过即终结。
 */

import {
  normalizeSchedule,
  scheduleFromCron,
  type AutomationSchedule,
} from "./automation-schedule"
import { resolveAutoThinking, THINKING_AUTO } from "./model-thinking"
import { isGenerativeModel, type Provider, type ModelConfig } from "./types"

export {
  DEFAULT_AUTOMATION_SCHEDULE,
  describeSchedule,
  formatClock,
  formatScheduleAt,
  formatWeekday,
  nextRunAt,
  nextScheduleRunAt,
  scheduleKey,
  scheduleToCron,
  toDateInputValue,
  combineLocalDateTime,
  validateCronExpr,
  validateSchedule,
  validateScheduleForForm,
  type AutomationFixedRule,
  type AutomationIntervalRule,
  type AutomationSchedule,
  type AutomationVisualRule,
} from "./automation-schedule"

export const AUTOMATION_SETTINGS_KEY = "fangcun-automations"
export const AUTOMATION_SETTINGS_VERSION = 2
/** 对齐 ZCode：全局最多 20 条定时任务定义 */
export const AUTOMATION_MAX = 20
/** 运行历史上限（按 scheduledAt 保留最新） */
export const RUN_HISTORY_MAX = 200
/** 错过宽限：超过则记为 skipped，不补跑（ZCode MISFIRE_GRACE_MS） */
export const MISSED_GRACE_MS = 5 * 60_000
/** 并发槽位等待上限：超时记 skipped，避免无限挂起 */
export const RUN_WAIT_MAX_MS = 10 * 60_000

export type AutomationRunStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "skipped"

export type AutomationRunTrigger = "schedule" | "manual"

export type Automation = {
  id: string
  name: string
  /** 可视化频率 / 仅一次 / 高级 cron（v2；v1 的 cron 在装载时迁移） */
  schedule: AutomationSchedule
  prompt: string
  /** null = 无项目（使用会话临时工作区 A-26） */
  projectId: string | null
  /** ModelConfig.id（配置 id，不是线上 modelId）；到点运行时必须仍可用 */
  modelId: string | null
  /** 推理强度（取所选模型 reasoningLevels 原文档位；"auto" = 执行时按提示词
   *  自动选档；空串 = 模型未配置档位）。空串直接下发会让部分模型返回 400。 */
  thinking: string
  enabled: boolean
  createdAt: number
  updatedAt: number
  /** 下一次计划触发时刻（epoch ms）；停用时 null */
  nextRunAt: number | null
  /** 一次性任务终结时刻（已派发 / 已错过）；周期任务无此字段 */
  finishedAt?: number
}

export type AutomationRun = {
  id: string
  automationId: string
  /** 执行成功后关联的会话 id（历史「打开会话」） */
  sessionId?: string
  trigger: AutomationRunTrigger
  status: AutomationRunStatus
  /** 计划触发时刻（定时=nextRunAt；手动=点击时刻） */
  scheduledAt: number
  startedAt?: number
  endedAt?: number
  error?: string
}

export type AutomationSettings = {
  version: 2
  automations: Automation[]
  runs: AutomationRun[]
}

export const DEFAULT_AUTOMATION_SETTINGS: AutomationSettings = {
  version: AUTOMATION_SETTINGS_VERSION,
  automations: [],
  runs: [],
}

const RUN_STATUSES: AutomationRunStatus[] = [
  "pending",
  "running",
  "completed",
  "failed",
  "interrupted",
  "skipped",
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function optionalTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined
}

function normalizeAutomation(
  value: unknown,
  version: 1 | 2
): Automation | null {
  if (!isRecord(value)) {
    return null
  }
  const id = optionalString(value.id)
  const name = optionalString(value.name)
  const prompt = optionalString(value.prompt)
  if (!id || !name || !prompt) {
    return null
  }
  let schedule: AutomationSchedule | null
  if (version === 1) {
    const cron = optionalString(value.cron)
    if (!cron) {
      return null
    }
    schedule = scheduleFromCron(cron)
  } else {
    schedule = normalizeSchedule(value.schedule)
  }
  if (!schedule) {
    return null
  }
  const projectId =
    typeof value.projectId === "string" && value.projectId.trim()
      ? value.projectId.trim()
      : null
  const modelId =
    typeof value.modelId === "string" && value.modelId.trim()
      ? value.modelId.trim()
      : null
  const createdAt = optionalNumber(value.createdAt)
  const updatedAt = optionalNumber(value.updatedAt)
  if (createdAt === undefined || updatedAt === undefined) {
    return null
  }
  const nextRunAt = optionalTimestamp(value.nextRunAt)
  const finishedAt =
    schedule.kind === "once" ? optionalTimestamp(value.finishedAt) : undefined
  const thinking =
    typeof value.thinking === "string" ? value.thinking.trim() : ""
  return {
    id,
    name,
    schedule,
    prompt,
    projectId,
    modelId,
    thinking,
    enabled:
      value.enabled !== false &&
      !(schedule.kind === "once" && finishedAt !== undefined),
    createdAt,
    updatedAt,
    nextRunAt: nextRunAt ?? null,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  }
}

function normalizeRun(value: unknown): AutomationRun | null {
  if (!isRecord(value)) {
    return null
  }
  const id = optionalString(value.id)
  const automationId = optionalString(value.automationId)
  const scheduledAt = optionalNumber(value.scheduledAt)
  const trigger = value.trigger === "manual" ? "manual" : value.trigger === "schedule" ? "schedule" : null
  const status = RUN_STATUSES.includes(value.status as AutomationRunStatus)
    ? (value.status as AutomationRunStatus)
    : null
  if (!id || !automationId || scheduledAt === undefined || !trigger || !status) {
    return null
  }
  return {
    id,
    automationId,
    ...(optionalString(value.sessionId) ? { sessionId: optionalString(value.sessionId) } : {}),
    trigger,
    status,
    scheduledAt,
    ...(optionalNumber(value.startedAt) !== undefined
      ? { startedAt: optionalNumber(value.startedAt) }
      : {}),
    ...(optionalNumber(value.endedAt) !== undefined
      ? { endedAt: optionalNumber(value.endedAt) }
      : {}),
    ...(optionalString(value.error) ? { error: optionalString(value.error) } : {}),
  }
}

/** 缺省 / 未知版本整体回默认；v1 迁移到 v2；单条坏数据跳过 */
export function loadAutomationSettings(stored: unknown): AutomationSettings {
  if (!isRecord(stored) || (stored.version !== 1 && stored.version !== 2)) {
    return DEFAULT_AUTOMATION_SETTINGS
  }
  const version = stored.version
  const rawAutomations = Array.isArray(stored.automations) ? stored.automations : []
  const automations = rawAutomations
    .map((item) => normalizeAutomation(item, version))
    .filter((item): item is Automation => item !== null)
    .slice(0, AUTOMATION_MAX)
  const knownIds = new Set(automations.map((item) => item.id))
  const rawRuns = Array.isArray(stored.runs) ? stored.runs : []
  const runs = rawRuns
    .map(normalizeRun)
    .filter((item): item is AutomationRun => item !== null && knownIds.has(item.automationId))
  return {
    version: AUTOMATION_SETTINGS_VERSION,
    automations,
    runs: pruneRuns(runs),
  }
}

export type DueDecision = "none" | "fire" | "missed"

/** 到期判定：未来 none；晚于 grace missed（不补跑）；否则 fire */
export function classifyDue(
  nextRunAtMs: number | null,
  now: number,
  graceMs = MISSED_GRACE_MS
): DueDecision {
  if (nextRunAtMs === null) {
    return "none"
  }
  if (nextRunAtMs > now) {
    return "none"
  }
  return now - nextRunAtMs > graceMs ? "missed" : "fire"
}

/** 同一任务是否已有待执行 / 正在执行的运行（single-flight） */
export function hasActiveRun(
  runs: AutomationRun[],
  automationId: string
): boolean {
  return runs.some(
    (run) =>
      run.automationId === automationId &&
      (run.status === "pending" || run.status === "running")
  )
}

/** 按计划时刻保留最新 RUN_HISTORY_MAX 条（同刻按 id 稳定排序） */
export function pruneRuns(runs: AutomationRun[]): AutomationRun[] {
  return [...runs]
    .sort(
      (a, b) =>
        b.scheduledAt - a.scheduledAt ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
    )
    .slice(0, RUN_HISTORY_MAX)
}

/**
 * 按 ModelConfig.id 解析可用的生成模型；不做「回退到其它模型」——
 * 定时任务必须按配置执行，模型被删除 / 停用时给出明确失败。
 */
export function resolveAutomationModel(
  providers: Provider[],
  modelId: string | null
): { provider: Provider; model: ModelConfig } | null {
  if (!modelId) {
    return null
  }
  for (const provider of providers) {
    if (!provider.enabled) {
      continue
    }
    const model = provider.models.find(
      (item) =>
        item.id === modelId && item.enabled && isGenerativeModel(item)
    )
    if (model) {
      return { provider, model }
    }
  }
  return null
}

/**
 * 定时任务实际下发的推理档位：
 * - 模型无 reasoningLevels → 空串（后端不注入思考参数）；
 * - 已存值是模型合法档位 → 原样使用；
 * - "auto" / 空串 / 换模型后的失效值 → 按提示词复杂度自动选档。
 *
 * 空串直接下发会让需要 reasoning_effort / thinking 等参数的模型返回 400，
 * 因此旧任务（v2 之前无 thinking 字段）也必须在执行前归一化到合法档位。
 */
export function resolveAutomationThinking(
  levels: string[] | undefined,
  stored: string,
  prompt: string
): string {
  const available = Array.from(
    new Set((levels ?? []).map((level) => level.trim()).filter(Boolean))
  )
  if (available.length === 0) {
    return ""
  }
  const current = stored.trim()
  if (current && current !== THINKING_AUTO && available.includes(current)) {
    return current
  }
  return resolveAutoThinking(available, {
    message: prompt,
    planMode: false,
    hasContextRefs: false,
  })
}

/** 定时任务会话标题：名称 · MM-DD HH:mm
 *  名称最多 9 字：store 的 createSession 会在 24 字处截断，先收短名称可保住时间戳
 *  （任务全名在设置页与运行记录里仍完整可见）。 */
export function automationSessionTitle(name: string, now: number): string {
  const date = new Date(now)
  const pad = (value: number) => String(value).padStart(2, "0")
  const stamp = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
  const shortName =
    Array.from(name.trim() || "定时任务").slice(0, 9).join("") || "定时任务"
  return `${shortName} · ${stamp}`
}
