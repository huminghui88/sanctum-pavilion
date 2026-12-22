/**
 * 定时任务计划模型与纯函数（B-24 验收前修订）。
 *
 * 参考 ZCode `packages/ui/src/settings/AutomationEditView.tsx` 与
 * `automationFormat.ts`：管理页只暴露可视化频率（每小时 / 每天 / 工作日 /
 * 每周 / 每月 / 自定义），不把 5 段 cron 作为普通用户的输入方式。方寸阁在此
 * 基础上增加：
 * - `once`：指定本地日期时间执行一次，派发成功即结束；
 * - `everyMinutes / everyHours / everyDays`：按锚点的真实间隔（避免 `* / N`
 *   在整点 / 跨月边界的相位漂移）；
 * - `cron`：仅作为高级入口与 v1 旧数据兜底。
 *
 * 本文件不 import `automation.ts`，避免循环依赖；`automation.ts` 反向引用这里。
 */

import { Cron } from "croner"

export const AUTOMATION_INTERVAL_MIN = 1
/** 与 ZCode Custom Repeat 的输入上限一致 */
export const AUTOMATION_INTERVAL_MAX = 200

/** 固定频率规则（可编译为 5 段 cron） */
export type AutomationFixedRule =
  | { unit: "hourly"; minute: number }
  | { unit: "daily"; hour: number; minute: number }
  | { unit: "weekdays"; hour: number; minute: number }
  | {
      unit: "weekly"
      /** 0=周日 … 6=周六（与 cron / JS Date.getDay 同口径） */
      weekdays: number[]
      hour: number
      minute: number
    }
  | { unit: "monthly"; day: number; hour: number; minute: number }

/** 锚点间隔规则（不能精确编译为 cron） */
export type AutomationIntervalRule =
  | { unit: "everyMinutes"; every: number; anchorAt: number }
  | { unit: "everyHours"; every: number; minute: number; anchorAt: number }
  | {
      unit: "everyDays"
      every: number
      hour: number
      minute: number
      anchorAt: number
    }

export type AutomationVisualRule = AutomationFixedRule | AutomationIntervalRule

export type AutomationSchedule =
  | { kind: "once"; at: number }
  | { kind: "visual"; rule: AutomationVisualRule }
  | { kind: "cron"; expression: string }

/** 新建任务的默认计划：每天 09:00 */
export const DEFAULT_AUTOMATION_SCHEDULE: AutomationSchedule = {
  kind: "visual",
  rule: { unit: "daily", hour: 9, minute: 0 },
}

export type ScheduleValidationOptions = {
  /** 启用状态下一次性时间必须晚于当前（关闭状态下允许保留过去时间） */
  requireFuture?: boolean
}

const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
/** 展示顺序：周一 … 周日 */
export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isInt(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  )
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function normalizeWeekdays(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    return null
  }
  const days: number[] = []
  for (const item of value) {
    if (!isInt(item, 0, 6)) {
      return null
    }
    if (!days.includes(item)) {
      days.push(item)
    }
  }
  return days.sort((a, b) => a - b)
}

function normalizeVisualRule(value: unknown): AutomationVisualRule | null {
  if (!isRecord(value)) {
    return null
  }
  const unit = value.unit
  if (unit === "hourly") {
    return isInt(value.minute, 0, 59) ? { unit, minute: value.minute } : null
  }
  if (unit === "daily" || unit === "weekdays") {
    return isInt(value.hour, 0, 23) && isInt(value.minute, 0, 59)
      ? { unit, hour: value.hour, minute: value.minute }
      : null
  }
  if (unit === "weekly") {
    const weekdays = normalizeWeekdays(value.weekdays)
    return weekdays && isInt(value.hour, 0, 23) && isInt(value.minute, 0, 59)
      ? { unit, weekdays, hour: value.hour, minute: value.minute }
      : null
  }
  if (unit === "monthly") {
    return isInt(value.day, 1, 31) &&
      isInt(value.hour, 0, 23) &&
      isInt(value.minute, 0, 59)
      ? { unit, day: value.day, hour: value.hour, minute: value.minute }
      : null
  }
  if (unit === "everyMinutes") {
    return isInt(value.every, AUTOMATION_INTERVAL_MIN, AUTOMATION_INTERVAL_MAX) &&
      isFinitePositive(value.anchorAt)
      ? { unit, every: value.every, anchorAt: value.anchorAt }
      : null
  }
  if (unit === "everyHours") {
    return isInt(value.every, AUTOMATION_INTERVAL_MIN, AUTOMATION_INTERVAL_MAX) &&
      isInt(value.minute, 0, 59) &&
      isFinitePositive(value.anchorAt)
      ? {
          unit,
          every: value.every,
          minute: value.minute,
          anchorAt: value.anchorAt,
        }
      : null
  }
  if (unit === "everyDays") {
    return isInt(value.every, AUTOMATION_INTERVAL_MIN, AUTOMATION_INTERVAL_MAX) &&
      isInt(value.hour, 0, 23) &&
      isInt(value.minute, 0, 59) &&
      isFinitePositive(value.anchorAt)
      ? {
          unit,
          every: value.every,
          hour: value.hour,
          minute: value.minute,
          anchorAt: value.anchorAt,
        }
      : null
  }
  return null
}

/** kv 读取时的计划容错解析（v2）；非法返回 null，由调用方跳过该任务 */
export function normalizeSchedule(raw: unknown): AutomationSchedule | null {
  if (!isRecord(raw)) {
    return null
  }
  if (raw.kind === "once") {
    return isFinitePositive(raw.at) ? { kind: "once", at: raw.at } : null
  }
  if (raw.kind === "cron") {
    const expression =
      typeof raw.expression === "string" ? raw.expression.trim() : ""
    return expression ? { kind: "cron", expression } : null
  }
  if (raw.kind === "visual") {
    const rule = normalizeVisualRule(raw.rule)
    return rule ? { kind: "visual", rule } : null
  }
  return null
}

export function isIntervalRule(
  rule: AutomationVisualRule
): rule is AutomationIntervalRule {
  return (
    rule.unit === "everyMinutes" ||
    rule.unit === "everyHours" ||
    rule.unit === "everyDays"
  )
}

/** 5 段 cron 校验（分 时 日 月 周，本地时区）；返回中文错误或 null */
export function validateCronExpr(expression: string): string | null {
  const trimmed = expression.trim()
  if (!trimmed) {
    return "请填写 cron 表达式"
  }
  if (trimmed.split(/\s+/).length !== 5) {
    return "cron 需要 5 段：分 时 日 月 周"
  }
  const result = Cron.validate(trimmed)
  if (!result.valid) {
    return "cron 表达式无效"
  }
  return null
}

/** 严格下一次触发时刻（不含 from 本身）；非法 / 无下一次返回 null */
export function nextRunAt(expression: string, fromMs: number): number | null {
  if (validateCronExpr(expression)) {
    return null
  }
  try {
    const next = new Cron(expression).nextRun(new Date(fromMs))
    return next ? next.getTime() : null
  } catch {
    return null
  }
}

/** 固定 visual 规则 → 5 段 cron；间隔 / 非法规则返回 null */
export function fixedRuleToCron(rule: AutomationFixedRule): string | null {
  switch (rule.unit) {
    case "hourly":
      return isInt(rule.minute, 0, 59) ? `${rule.minute} * * * *` : null
    case "daily":
      return isInt(rule.hour, 0, 23) && isInt(rule.minute, 0, 59)
        ? `${rule.minute} ${rule.hour} * * *`
        : null
    case "weekdays":
      return isInt(rule.hour, 0, 23) && isInt(rule.minute, 0, 59)
        ? `${rule.minute} ${rule.hour} * * 1-5`
        : null
    case "weekly": {
      const days = normalizeWeekdays(rule.weekdays)
      if (!days || !isInt(rule.hour, 0, 23) || !isInt(rule.minute, 0, 59)) {
        return null
      }
      return `${rule.minute} ${rule.hour} * * ${days.join(",")}`
    }
    case "monthly":
      return isInt(rule.day, 1, 31) &&
        isInt(rule.hour, 0, 23) &&
        isInt(rule.minute, 0, 59)
        ? `${rule.minute} ${rule.hour} ${rule.day} * *`
        : null
  }
}

export function scheduleToCron(schedule: AutomationSchedule): string | null {
  if (schedule.kind === "cron") {
    return schedule.expression
  }
  if (schedule.kind !== "visual" || isIntervalRule(schedule.rule)) {
    return null
  }
  return fixedRuleToCron(schedule.rule)
}

function parseCronNumber(raw: string, min: number, max: number): number | null {
  if (!/^\d{1,2}$/.test(raw)) {
    return null
  }
  const value = Number(raw)
  return isInt(value, min, max) ? value : null
}

function parseCronWeekdays(raw: string): number[] | null {
  if (!/^[\d,]+$/.test(raw)) {
    return null
  }
  const days: number[] = []
  for (const token of raw.split(",")) {
    const day = parseCronNumber(token, 0, 7)
    if (day === null) {
      return null
    }
    // cron 的 0 与 7 都是周日；统一存 0
    const normalized = day === 7 ? 0 : day
    if (!days.includes(normalized)) {
      days.push(normalized)
    }
  }
  return days.length > 0 ? days.sort((a, b) => a - b) : null
}

/**
 * v1 旧 cron → v2 计划。只识别可视化构建器会生成的简单形状；
 * 范围 / 列表 / 月份等复杂表达式保留为高级 cron，避免误改用户意图。
 */
export function scheduleFromCron(expression: string): AutomationSchedule {
  const trimmed = expression.trim()
  const parts = trimmed.split(/\s+/)
  if (parts.length !== 5) {
    return { kind: "cron", expression: trimmed }
  }
  const [minuteRaw, hourRaw, dayRaw, monthRaw, weekdayRaw] = parts
  const minute = parseCronNumber(minuteRaw, 0, 59)
  const hour = parseCronNumber(hourRaw, 0, 23)
  if (minute === null) {
    return { kind: "cron", expression: trimmed }
  }
  if (hourRaw === "*" && dayRaw === "*" && monthRaw === "*" && weekdayRaw === "*") {
    return { kind: "visual", rule: { unit: "hourly", minute } }
  }
  if (hour === null) {
    return { kind: "cron", expression: trimmed }
  }
  if (dayRaw === "*" && monthRaw === "*" && weekdayRaw === "*") {
    return { kind: "visual", rule: { unit: "daily", hour, minute } }
  }
  if (dayRaw === "*" && monthRaw === "*" && weekdayRaw === "1-5") {
    return { kind: "visual", rule: { unit: "weekdays", hour, minute } }
  }
  if (dayRaw === "*" && monthRaw === "*") {
    const weekdays = parseCronWeekdays(weekdayRaw)
    if (weekdays) {
      return {
        kind: "visual",
        rule: { unit: "weekly", weekdays, hour, minute },
      }
    }
  }
  if (monthRaw === "*" && weekdayRaw === "*") {
    const day = parseCronNumber(dayRaw, 1, 31)
    if (day !== null) {
      return { kind: "visual", rule: { unit: "monthly", day, hour, minute } }
    }
  }
  return { kind: "cron", expression: trimmed }
}

/**
 * 间隔计划的下一次触发（严格晚于 from）：
 * - 分钟：从 anchorAt 起按固定步长（保留秒级相位）；
 * - 小时：anchor 所在小时的第 M 分起，按固定小时步长；
 * - 天：anchor 所在日期的 HH:MM 起，按本地日历加天（跨 DST 不丢日）。
 */
function nextIntervalRunAt(
  rule: AutomationIntervalRule,
  from: number
): number | null {
  if (
    !isInt(rule.every, AUTOMATION_INTERVAL_MIN, AUTOMATION_INTERVAL_MAX) ||
    !isFinitePositive(rule.anchorAt)
  ) {
    return null
  }
  if (rule.unit === "everyMinutes") {
    const step = rule.every * 60_000
    if (from < rule.anchorAt) {
      return rule.anchorAt + step
    }
    const steps = Math.floor((from - rule.anchorAt) / step) + 1
    return rule.anchorAt + steps * step
  }
  if (rule.unit === "everyHours") {
    if (!isInt(rule.minute, 0, 59)) {
      return null
    }
    const anchor = new Date(rule.anchorAt)
    let candidate = new Date(
      anchor.getFullYear(),
      anchor.getMonth(),
      anchor.getDate(),
      anchor.getHours(),
      rule.minute,
      0,
      0
    ).getTime()
    const step = rule.every * 3_600_000
    if (candidate < rule.anchorAt) {
      const steps = Math.ceil((rule.anchorAt - candidate) / step)
      candidate += steps * step
    }
    if (candidate <= from) {
      const steps = Math.floor((from - candidate) / step) + 1
      candidate += steps * step
    }
    return candidate
  }
  if (!isInt(rule.hour, 0, 23) || !isInt(rule.minute, 0, 59)) {
    return null
  }
  const anchor = new Date(rule.anchorAt)
  let candidate = new Date(
    anchor.getFullYear(),
    anchor.getMonth(),
    anchor.getDate(),
    rule.hour,
    rule.minute,
    0,
    0
  )
  const addStep = () =>
    new Date(
      candidate.getFullYear(),
      candidate.getMonth(),
      candidate.getDate() + rule.every,
      rule.hour,
      rule.minute,
      0,
      0
    )
  while (candidate.getTime() < rule.anchorAt) {
    candidate = addStep()
  }
  while (candidate.getTime() <= from) {
    candidate = addStep()
  }
  return candidate.getTime()
}

export function nextScheduleRunAt(
  schedule: AutomationSchedule,
  from: number
): number | null {
  if (schedule.kind === "once") {
    return isFinitePositive(schedule.at) && schedule.at > from
      ? schedule.at
      : null
  }
  if (schedule.kind === "cron") {
    return nextRunAt(schedule.expression, from)
  }
  if (isIntervalRule(schedule.rule)) {
    return nextIntervalRunAt(schedule.rule, from)
  }
  const expression = fixedRuleToCron(schedule.rule)
  return expression ? nextRunAt(expression, from) : null
}

export function formatScheduleAt(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return "—"
  }
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(
    date.getDate()
  )} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

export function formatClock(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`
}

export function formatWeekday(ms: number): string {
  return Number.isFinite(ms) ? WEEKDAY_LABELS[new Date(ms).getDay()] : "—"
}

/** 一次性日期输入的本地 YYYY-MM-DD */
export function toDateInputValue(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** 合并本地日期（YYYY-MM-DD）与时分；非法 / 被 Date 归一化的日期返回 null */
export function combineLocalDateTime(
  dateValue: string,
  hour: number,
  minute: number
): number | null {
  const match = dateValue.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match || !isInt(hour, 0, 23) || !isInt(minute, 0, 59)) {
    return null
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(year, month - 1, day, hour, minute, 0, 0)
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null
  }
  return date.getTime()
}

export function describeSchedule(schedule: AutomationSchedule): string {
  if (schedule.kind === "once") {
    return `仅一次 · ${formatScheduleAt(schedule.at)}`
  }
  if (schedule.kind === "cron") {
    return "自定义计划"
  }
  const rule = schedule.rule
  switch (rule.unit) {
    case "hourly":
      return rule.minute === 0
        ? "每小时整点"
        : `每小时第 ${rule.minute} 分`
    case "daily":
      return `每天 ${formatClock(rule.hour, rule.minute)}`
    case "weekdays":
      return `工作日 ${formatClock(rule.hour, rule.minute)}`
    case "weekly": {
      const days = WEEKDAY_ORDER.filter((day) =>
        rule.weekdays.includes(day)
      )
      if (days.length === 7) {
        return `每天 ${formatClock(rule.hour, rule.minute)}`
      }
      if (
        days.length === 5 &&
        days.every((day, index) => day === index + 1)
      ) {
        return `工作日 ${formatClock(rule.hour, rule.minute)}`
      }
      return `每${days.map((day) => WEEKDAY_LABELS[day]).join("、")} ${formatClock(
        rule.hour,
        rule.minute
      )}`
    }
    case "monthly":
      return `每月 ${rule.day} 日 ${formatClock(rule.hour, rule.minute)}`
    case "everyMinutes":
      return rule.every === 1 ? "每分钟" : `每 ${rule.every} 分钟`
    case "everyHours":
      return rule.every === 1
        ? rule.minute === 0
          ? "每小时整点"
          : `每小时第 ${rule.minute} 分`
        : `每 ${rule.every} 小时第 ${rule.minute} 分`
    case "everyDays":
      return rule.every === 1
        ? `每天 ${formatClock(rule.hour, rule.minute)}`
        : `每 ${rule.every} 天 ${formatClock(rule.hour, rule.minute)}`
  }
}

export function validateSchedule(
  schedule: AutomationSchedule,
  now: number,
  options: ScheduleValidationOptions = {}
): string | null {
  if (schedule.kind === "once") {
    if (!isFinitePositive(schedule.at)) {
      return "执行时间格式无效"
    }
    if (options.requireFuture && schedule.at <= now) {
      return "执行时间必须晚于当前时间"
    }
    return null
  }
  if (schedule.kind === "cron") {
    return validateCronExpr(schedule.expression)
  }
  const rule = schedule.rule
  if (isIntervalRule(rule)) {
    if (!isInt(rule.every, AUTOMATION_INTERVAL_MIN, AUTOMATION_INTERVAL_MAX)) {
      return `间隔需为 ${AUTOMATION_INTERVAL_MIN}–${AUTOMATION_INTERVAL_MAX} 的整数`
    }
    if (!isFinitePositive(rule.anchorAt)) {
      return "间隔起点无效，请重新保存计划"
    }
  }
  switch (rule.unit) {
    case "hourly":
      return isInt(rule.minute, 0, 59) ? null : "分钟需在 0–59 之间"
    case "daily":
    case "weekdays":
    case "everyHours":
    case "everyDays":
      if (rule.unit !== "everyHours" && !isInt(rule.hour, 0, 23)) {
        return "小时需在 0–23 之间"
      }
      return isInt(rule.minute, 0, 59) ? null : "分钟需在 0–59 之间"
    case "weekly":
      if (!isInt(rule.hour, 0, 23)) {
        return "小时需在 0–23 之间"
      }
      if (!isInt(rule.minute, 0, 59)) {
        return "分钟需在 0–59 之间"
      }
      return rule.weekdays.length > 0 &&
        rule.weekdays.every((day) => isInt(day, 0, 6))
        ? null
        : "请至少选择一个星期"
    case "monthly":
      if (!isInt(rule.day, 1, 31)) {
        return "每月日期需在 1–31 之间"
      }
      if (!isInt(rule.hour, 0, 23)) {
        return "小时需在 0–23 之间"
      }
      return isInt(rule.minute, 0, 59) ? null : "分钟需在 0–59 之间"
    case "everyMinutes":
      return null
  }
}

/**
 * 表单级校验：在基础校验上补「一次性任务已结束且时间未改」。
 * 关闭状态下允许保留过去时间（只改提示词不应被强迫改计划）。
 */
export function validateScheduleForForm(
  schedule: AutomationSchedule,
  context: {
    now: number
    enabled: boolean
    finishedAt?: number
    originalSchedule?: AutomationSchedule | null
  }
): string | null {
  const base = validateSchedule(schedule, context.now, {
    requireFuture: context.enabled,
  })
  if (base) {
    return base
  }
  if (
    context.enabled &&
    schedule.kind === "once" &&
    context.finishedAt !== undefined &&
    context.originalSchedule?.kind === "once" &&
    context.originalSchedule.at === schedule.at
  ) {
    return "该一次性任务已结束，请选择新的执行时间"
  }
  return null
}

export function scheduleKey(schedule: AutomationSchedule): string {
  if (schedule.kind === "once") {
    return `once:${schedule.at}`
  }
  if (schedule.kind === "cron") {
    return `cron:${schedule.expression.trim()}`
  }
  const rule = schedule.rule
  switch (rule.unit) {
    case "hourly":
      return `v:hourly:${rule.minute}`
    case "daily":
      return `v:daily:${rule.hour}:${rule.minute}`
    case "weekdays":
      return `v:weekdays:${rule.hour}:${rule.minute}`
    case "weekly":
      return `v:weekly:${[...rule.weekdays].sort((a, b) => a - b).join(",")}:${rule.hour}:${rule.minute}`
    case "monthly":
      return `v:monthly:${rule.day}:${rule.hour}:${rule.minute}`
    case "everyMinutes":
      return `v:everyMinutes:${rule.every}:${rule.anchorAt}`
    case "everyHours":
      return `v:everyHours:${rule.every}:${rule.minute}:${rule.anchorAt}`
    case "everyDays":
      return `v:everyDays:${rule.every}:${rule.hour}:${rule.minute}:${rule.anchorAt}`
  }
}

/** 两个间隔规则除锚点外是否完全一致（用于判断是否要重新起算） */
export function sameIntervalConfig(
  a: AutomationVisualRule,
  b: AutomationVisualRule
): boolean {
  if (!isIntervalRule(a) || !isIntervalRule(b) || a.unit !== b.unit) {
    return false
  }
  if (a.unit === "everyMinutes") {
    return b.unit === "everyMinutes" && a.every === b.every
  }
  if (a.unit === "everyHours") {
    return (
      b.unit === "everyHours" &&
      a.every === b.every &&
      a.minute === b.minute
    )
  }
  return (
    b.unit === "everyDays" &&
    a.every === b.every &&
    a.hour === b.hour &&
    a.minute === b.minute
  )
}

/**
 * 新计划若为间隔规则：配置变化 / 新建时以 now 重新起算；配置未变时沿用旧
 * 锚点，避免只改提示词就改变节奏。
 */
export function normalizeScheduleAnchor(
  schedule: AutomationSchedule,
  previous: AutomationSchedule | null,
  now: number
): AutomationSchedule {
  if (schedule.kind !== "visual" || !isIntervalRule(schedule.rule)) {
    return schedule
  }
  const previousRule =
    previous?.kind === "visual" ? previous.rule : null
  if (
    previousRule &&
    isIntervalRule(previousRule) &&
    isFinitePositive(previousRule.anchorAt) &&
    sameIntervalConfig(previousRule, schedule.rule)
  ) {
    return {
      ...schedule,
      rule: { ...schedule.rule, anchorAt: previousRule.anchorAt },
    }
  }
  return { ...schedule, rule: { ...schedule.rule, anchorAt: now } }
}
