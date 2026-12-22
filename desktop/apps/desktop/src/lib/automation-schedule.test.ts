import { describe, expect, it } from "vitest"

import {
  combineLocalDateTime,
  describeSchedule,
  formatScheduleAt,
  nextScheduleRunAt,
  normalizeSchedule,
  normalizeScheduleAnchor,
  sameIntervalConfig,
  scheduleFromCron,
  scheduleKey,
  scheduleToCron,
  validateSchedule,
  validateScheduleForForm,
  type AutomationSchedule,
} from "./automation-schedule"

function at(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
  second = 0
): number {
  return new Date(year, month - 1, day, hour, minute, second, 0).getTime()
}

const dailyNine: AutomationSchedule = {
  kind: "visual",
  rule: { unit: "daily", hour: 9, minute: 0 },
}

describe("nextScheduleRunAt", () => {
  it("仅一次：未来触发、过去 / 当前无下一次", () => {
    const now = at(2026, 12, 22, 10)
    expect(nextScheduleRunAt({ kind: "once", at: now + 60_000 }, now)).toBe(
      now + 60_000
    )
    expect(nextScheduleRunAt({ kind: "once", at: now }, now)).toBeNull()
    expect(nextScheduleRunAt({ kind: "once", at: now - 1 }, now)).toBeNull()
  })

  it("每小时 / 每天 / 工作日 / 每周 / 每月", () => {
    const now = at(2026, 12, 22, 10)
    expect(
      nextScheduleRunAt(
        { kind: "visual", rule: { unit: "hourly", minute: 30 } },
        now
      )
    ).toBe(at(2026, 12, 22, 10, 30))
    expect(nextScheduleRunAt(dailyNine, at(2026, 12, 23, 9))).toBe(
      at(2026, 12, 24, 9)
    )
    expect(
      nextScheduleRunAt(
        {
          kind: "visual",
          rule: { unit: "weekdays", hour: 9, minute: 0 },
        },
        at(2026, 12, 25, 10)
      )
    ).toBe(at(2026, 12, 28, 9))
    expect(
      nextScheduleRunAt(
        {
          kind: "visual",
          rule: { unit: "weekly", weekdays: [1, 3], hour: 9, minute: 0 },
        },
        at(2026, 12, 22, 10)
      )
    ).toBe(at(2026, 12, 23, 9))
    // 周日的 cron 语义（0=周日）
    expect(
      nextScheduleRunAt(
        {
          kind: "visual",
          rule: { unit: "weekly", weekdays: [0], hour: 9, minute: 0 },
        },
        at(2026, 12, 26, 10)
      )
    ).toBe(at(2026, 12, 27, 9))
    expect(
      nextScheduleRunAt(
        { kind: "visual", rule: { unit: "monthly", day: 15, hour: 9, minute: 0 } },
        at(2026, 12, 15, 10)
      )
    ).toBe(at(2027, 1, 15, 9))
    // 短月不存在 31 日：自动跳到下一个有 31 日的月份
    expect(
      nextScheduleRunAt(
        { kind: "visual", rule: { unit: "monthly", day: 31, hour: 9, minute: 0 } },
        at(2026, 1, 31, 10)
      )
    ).toBe(at(2026, 3, 31, 9))
  })

  it("间隔分钟保留锚点秒级相位", () => {
    const anchor = at(2026, 12, 22, 10, 0, 30)
    const schedule: AutomationSchedule = {
      kind: "visual",
      rule: { unit: "everyMinutes", every: 5, anchorAt: anchor },
    }
    expect(nextScheduleRunAt(schedule, anchor)).toBe(anchor + 5 * 60_000)
    expect(nextScheduleRunAt(schedule, anchor + 5 * 60_000)).toBe(
      anchor + 10 * 60_000
    )
    expect(nextScheduleRunAt(schedule, anchor + 5 * 60_000 - 1)).toBe(
      anchor + 5 * 60_000
    )
  })

  it("间隔小时以锚点小时 + 第 M 分起算", () => {
    const anchor = at(2026, 12, 22, 10, 37)
    const schedule: AutomationSchedule = {
      kind: "visual",
      rule: { unit: "everyHours", every: 2, minute: 0, anchorAt: anchor },
    }
    expect(nextScheduleRunAt(schedule, anchor)).toBe(at(2026, 12, 22, 12))
    expect(
      nextScheduleRunAt(
        {
          kind: "visual",
          rule: { unit: "everyHours", every: 2, minute: 45, anchorAt: anchor },
        },
        anchor
      )
    ).toBe(at(2026, 12, 22, 10, 45))
    expect(nextScheduleRunAt(schedule, at(2026, 12, 22, 12))).toBe(
      at(2026, 12, 22, 14)
    )
  })

  it("间隔天按本地日历加天", () => {
    const anchor = at(2026, 12, 22, 10)
    const schedule: AutomationSchedule = {
      kind: "visual",
      rule: { unit: "everyDays", every: 2, hour: 9, minute: 0, anchorAt: anchor },
    }
    expect(nextScheduleRunAt(schedule, anchor)).toBe(at(2026, 12, 24, 9))
    expect(
      nextScheduleRunAt(
        {
          kind: "visual",
          rule: { unit: "everyDays", every: 2, hour: 18, minute: 0, anchorAt: anchor },
        },
        anchor
      )
    ).toBe(at(2026, 12, 22, 18))
    expect(nextScheduleRunAt(schedule, at(2026, 12, 24, 19))).toBe(
      at(2026, 12, 26, 9)
    )
  })
})

describe("cron 编译与反解析", () => {
  it("固定频率编译为 5 段 cron", () => {
    expect(
      scheduleToCron({ kind: "visual", rule: { unit: "hourly", minute: 5 } })
    ).toBe("5 * * * *")
    expect(scheduleToCron(dailyNine)).toBe("0 9 * * *")
    expect(
      scheduleToCron({
        kind: "visual",
        rule: { unit: "weekdays", hour: 17, minute: 30 },
      })
    ).toBe("30 17 * * 1-5")
    expect(
      scheduleToCron({
        kind: "visual",
        rule: { unit: "weekly", weekdays: [3, 1], hour: 9, minute: 0 },
      })
    ).toBe("0 9 * * 1,3")
    expect(
      scheduleToCron({
        kind: "visual",
        rule: { unit: "monthly", day: 15, hour: 9, minute: 0 },
      })
    ).toBe("0 9 15 * *")
    expect(
      scheduleToCron({
        kind: "visual",
        rule: { unit: "everyMinutes", every: 5, anchorAt: 1 },
      })
    ).toBeNull()
    expect(scheduleToCron({ kind: "once", at: 1 })).toBeNull()
  })

  it("v1 常见 cron 迁移为可视化", () => {
    expect(scheduleFromCron("0 * * * *")).toEqual({
      kind: "visual",
      rule: { unit: "hourly", minute: 0 },
    })
    expect(scheduleFromCron("0 9 * * *")).toEqual(dailyNine)
    expect(scheduleFromCron("30 17 * * 1-5")).toEqual({
      kind: "visual",
      rule: { unit: "weekdays", hour: 17, minute: 30 },
    })
    expect(scheduleFromCron("0 9 * * 1,3")).toEqual({
      kind: "visual",
      rule: { unit: "weekly", weekdays: [1, 3], hour: 9, minute: 0 },
    })
    expect(scheduleFromCron("0 9 * * 7")).toEqual({
      kind: "visual",
      rule: { unit: "weekly", weekdays: [0], hour: 9, minute: 0 },
    })
    expect(scheduleFromCron("0 9 15 * *")).toEqual({
      kind: "visual",
      rule: { unit: "monthly", day: 15, hour: 9, minute: 0 },
    })
    expect(scheduleFromCron("*/5 * * * *")).toEqual({
      kind: "cron",
      expression: "*/5 * * * *",
    })
    expect(scheduleFromCron("0 9 1 1 *")).toEqual({
      kind: "cron",
      expression: "0 9 1 1 *",
    })
  })

  it("可视化编译出的 cron 可反解析回等价规则", () => {
    const rules = [
      { unit: "hourly" as const, minute: 5 },
      { unit: "daily" as const, hour: 9, minute: 0 },
      { unit: "weekdays" as const, hour: 17, minute: 30 },
      { unit: "weekly" as const, weekdays: [1, 3], hour: 9, minute: 0 },
      { unit: "monthly" as const, day: 15, hour: 9, minute: 0 },
    ]
    for (const rule of rules) {
      const expression = scheduleToCron({ kind: "visual", rule })
      expect(expression).not.toBeNull()
      expect(scheduleFromCron(expression!)).toEqual({ kind: "visual", rule })
    }
  })
})

describe("describeSchedule", () => {
  it("周期 / 工作日 / 每周 / 每月", () => {
    expect(describeSchedule(dailyNine)).toBe("每天 09:00")
    expect(
      describeSchedule({
        kind: "visual",
        rule: { unit: "weekdays", hour: 17, minute: 30 },
      })
    ).toBe("工作日 17:30")
    expect(
      describeSchedule({
        kind: "visual",
        rule: { unit: "weekly", weekdays: [1, 3], hour: 9, minute: 0 },
      })
    ).toBe("每周一、周三 09:00")
    expect(
      describeSchedule({
        kind: "visual",
        rule: { unit: "monthly", day: 15, hour: 9, minute: 0 },
      })
    ).toBe("每月 15 日 09:00")
  })

  it("间隔 / 仅一次 / 自定义", () => {
    expect(
      describeSchedule({
        kind: "visual",
        rule: { unit: "everyMinutes", every: 5, anchorAt: 1 },
      })
    ).toBe("每 5 分钟")
    expect(
      describeSchedule({
        kind: "visual",
        rule: { unit: "everyHours", every: 2, minute: 30, anchorAt: 1 },
      })
    ).toBe("每 2 小时第 30 分")
    expect(
      describeSchedule({
        kind: "visual",
        rule: { unit: "everyDays", every: 2, hour: 9, minute: 0, anchorAt: 1 },
      })
    ).toBe("每 2 天 09:00")
    expect(
      describeSchedule({ kind: "once", at: at(2026, 12, 25, 9) })
    ).toBe("仅一次 · 2026-12-25 09:00")
    expect(
      describeSchedule({ kind: "cron", expression: "0 9 * * *" })
    ).toBe("自定义计划")
  })

  it("时间格式固定为 YYYY-MM-DD HH:mm", () => {
    expect(formatScheduleAt(at(2026, 1, 2, 3, 4))).toBe("2026-01-02 03:04")
    expect(formatScheduleAt(null)).toBe("—")
  })
})

describe("validateSchedule", () => {
  it("一次性启用时必须未来，关闭时允许过去", () => {
    const now = at(2026, 12, 22, 10)
    const past: AutomationSchedule = { kind: "once", at: now - 1 }
    expect(validateSchedule(past, now, { requireFuture: true })).toBe(
      "执行时间必须晚于当前时间"
    )
    expect(validateSchedule(past, now, { requireFuture: false })).toBeNull()
  })

  it("星期 / 每月 / 间隔 / cron 边界", () => {
    const now = 1
    expect(
      validateSchedule(
        {
          kind: "visual",
          rule: { unit: "weekly", weekdays: [], hour: 9, minute: 0 },
        },
        now
      )
    ).toBe("请至少选择一个星期")
    expect(
      validateSchedule(
        {
          kind: "visual",
          rule: { unit: "monthly", day: 32, hour: 9, minute: 0 },
        },
        now
      )
    ).toBe("每月日期需在 1–31 之间")
    expect(
      validateSchedule(
        {
          kind: "visual",
          rule: { unit: "everyMinutes", every: 0, anchorAt: now },
        },
        now
      )
    ).toBe("间隔需为 1–200 的整数")
    expect(
      validateSchedule({ kind: "cron", expression: "bad" }, now)
    ).toBe("cron 需要 5 段：分 时 日 月 周")
  })
})

describe("validateScheduleForForm", () => {
  const now = at(2026, 12, 22, 10)
  const future = at(2026, 12, 25, 9)

  it("已完成的一次性任务不能原时间重新启用", () => {
    const schedule: AutomationSchedule = { kind: "once", at: future }
    expect(
      validateScheduleForForm(schedule, {
        now,
        enabled: true,
        finishedAt: now,
        originalSchedule: schedule,
      })
    ).toBe("该一次性任务已结束，请选择新的执行时间")
  })

  it("改成未来新时间后可重新启用；关闭状态下保留过去时间不报错", () => {
    const schedule: AutomationSchedule = { kind: "once", at: future }
    const original: AutomationSchedule = { kind: "once", at: future + 60_000 }
    expect(
      validateScheduleForForm(schedule, {
        now,
        enabled: true,
        finishedAt: now,
        originalSchedule: original,
      })
    ).toBeNull()
    expect(
      validateScheduleForForm(
        { kind: "once", at: now - 1 },
        { now, enabled: false, finishedAt: now }
      )
    ).toBeNull()
  })
})

describe("scheduleKey / 锚点", () => {
  it("星期顺序不影响 key；间隔配置比较忽略锚点", () => {
    const a = {
      kind: "visual" as const,
      rule: { unit: "weekly" as const, weekdays: [3, 1], hour: 9, minute: 0 },
    }
    const b = {
      kind: "visual" as const,
      rule: { unit: "weekly" as const, weekdays: [1, 3], hour: 9, minute: 0 },
    }
    expect(scheduleKey(a)).toBe(scheduleKey(b))
    const intervalA = {
      unit: "everyMinutes" as const,
      every: 5,
      anchorAt: 100,
    }
    const intervalB = {
      unit: "everyMinutes" as const,
      every: 5,
      anchorAt: 200,
    }
    expect(sameIntervalConfig(intervalA, intervalB)).toBe(true)
    expect(
      sameIntervalConfig(intervalA, { ...intervalB, every: 6 })
    ).toBe(false)
  })

  it("新建 / 改配置重置锚点；只改提示词保留锚点", () => {
    const previous: AutomationSchedule = {
      kind: "visual",
      rule: { unit: "everyMinutes", every: 5, anchorAt: 100 },
    }
    expect(
      normalizeScheduleAnchor(
        { kind: "visual", rule: { unit: "everyMinutes", every: 5, anchorAt: 0 } },
        null,
        500
      )
    ).toEqual({
      kind: "visual",
      rule: { unit: "everyMinutes", every: 5, anchorAt: 500 },
    })
    expect(
      normalizeScheduleAnchor(
        { kind: "visual", rule: { unit: "everyMinutes", every: 5, anchorAt: 999 } },
        previous,
        500
      )
    ).toEqual(previous)
    expect(
      normalizeScheduleAnchor(
        { kind: "visual", rule: { unit: "everyMinutes", every: 10, anchorAt: 999 } },
        previous,
        500
      )
    ).toEqual({
      kind: "visual",
      rule: { unit: "everyMinutes", every: 10, anchorAt: 500 },
    })
  })
})

describe("normalizeSchedule / 本地日期时间", () => {
  it("容错解析 v2 计划", () => {
    expect(normalizeSchedule(dailyNine)).toEqual(dailyNine)
    expect(
      normalizeSchedule({ kind: "cron", expression: " 0 9 * * * " })
    ).toEqual({ kind: "cron", expression: "0 9 * * *" })
    expect(
      normalizeSchedule({ kind: "visual", rule: { unit: "weekly", weekdays: [] } })
    ).toBeNull()
    expect(normalizeSchedule({ kind: "cron", expression: " " })).toBeNull()
  })

  it("合并本地日期时间并拒绝被归一化的非法日期", () => {
    expect(combineLocalDateTime("2026-12-25", 9, 0)).toBe(
      at(2026, 12, 25, 9)
    )
    expect(combineLocalDateTime("2026-02-30", 9, 0)).toBeNull()
    expect(combineLocalDateTime("2026-12-25", 24, 0)).toBeNull()
    expect(combineLocalDateTime("bad", 9, 0)).toBeNull()
  })
})
