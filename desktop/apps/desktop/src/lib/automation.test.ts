import { describe, expect, it } from "vitest"

import type { Provider } from "./types"

import {
  AUTOMATION_MAX,
  automationSessionTitle,
  classifyDue,
  hasActiveRun,
  loadAutomationSettings,
  nextRunAt,
  pruneRuns,
  resolveAutomationModel,
  resolveAutomationThinking,
  RUN_HISTORY_MAX,
  validateCronExpr,
  type Automation,
  type AutomationRun,
  type AutomationSchedule,
} from "./automation"

function at(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0
): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}

const DAILY_NINE: AutomationSchedule = {
  kind: "visual",
  rule: { unit: "daily", hour: 9, minute: 0 },
}

function automation(extra: Partial<Automation> = {}): Automation {
  return {
    id: "auto-1",
    name: "每日进展",
    schedule: DAILY_NINE,
    prompt: "总结今天的进展",
    projectId: null,
    modelId: "model-1",
    thinking: "",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    nextRunAt: null,
    ...extra,
  }
}

/** v1 形状（cron 字段） */
function legacyAutomation(extra: Record<string, unknown> = {}) {
  return {
    id: "auto-1",
    name: "每日进展",
    cron: "0 9 * * *",
    prompt: "总结今天的进展",
    projectId: null,
    modelId: "model-1",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    nextRunAt: null,
    ...extra,
  }
}

function run(extra: Partial<AutomationRun> = {}): AutomationRun {
  return {
    id: "run-1",
    automationId: "auto-1",
    trigger: "schedule",
    status: "completed",
    scheduledAt: 1,
    ...extra,
  }
}

describe("automation settings loader", () => {
  it("缺省 / 未知版本回默认", () => {
    expect(loadAutomationSettings(null).automations).toEqual([])
    expect(loadAutomationSettings({ version: 3, automations: [automation()] }).automations).toEqual(
      []
    )
  })

  it("v1 → v2：cron 迁移为可视化计划，版本升到 2", () => {
    const settings = loadAutomationSettings({
      version: 1,
      automations: [legacyAutomation()],
      runs: [run()],
    })
    expect(settings.version).toBe(2)
    expect(settings.automations[0].schedule).toEqual({
      kind: "visual",
      rule: { unit: "daily", hour: 9, minute: 0 },
    })
    // v1 没有推理强度字段，迁移后为空串，执行时按模型档位回退自动
    expect(settings.automations[0].thinking).toBe("")
    expect(settings.runs.map((item) => item.id)).toEqual(["run-1"])
  })

  it("坏条目跳过、有效条目保留，孤儿运行丢弃", () => {
    const settings = loadAutomationSettings({
      version: 2,
      automations: [
        automation(),
        { id: "bad" },
        automation({ id: "auto-2", name: "第二项" }),
      ],
      runs: [run(), run({ id: "run-2", automationId: "missing" })],
    })
    expect(settings.automations.map((item) => item.id)).toEqual(["auto-1", "auto-2"])
    expect(settings.runs.map((item) => item.id)).toEqual(["run-1"])
  })

  it("v2 计划非法的任务单条跳过", () => {
    const settings = loadAutomationSettings({
      version: 2,
      automations: [
        automation(),
        automation({
          id: "auto-bad",
          schedule: { kind: "visual", rule: { unit: "weekly", weekdays: [] } } as never,
        }),
      ],
      runs: [],
    })
    expect(settings.automations.map((item) => item.id)).toEqual(["auto-1"])
  })

  it("保留推理强度；旧 v2 数据缺字段时为空串", () => {
    const settings = loadAutomationSettings({
      version: 2,
      automations: [
        automation({ thinking: " high " }),
        { ...automation({ id: "auto-2" }), thinking: undefined },
      ],
      runs: [],
    })
    expect(settings.automations[0].thinking).toBe("high")
    expect(settings.automations[1].thinking).toBe("")
  })

  it("一次性任务带 finishedAt 时强制停用", () => {
    const settings = loadAutomationSettings({
      version: 2,
      automations: [
        automation({
          schedule: { kind: "once", at: 1_800_000_000_000 },
          enabled: true,
          finishedAt: 1_800_000_000_001,
        }),
      ],
      runs: [],
    })
    expect(settings.automations[0].enabled).toBe(false)
    expect(settings.automations[0].finishedAt).toBe(1_800_000_000_001)
  })

  it(`最多保留 ${AUTOMATION_MAX} 条定义`, () => {
    const automations = Array.from({ length: AUTOMATION_MAX + 3 }, (_, index) =>
      automation({ id: `auto-${index}` })
    )
    expect(
      loadAutomationSettings({ version: 2, automations, runs: [] }).automations
    ).toHaveLength(AUTOMATION_MAX)
  })
})

describe("cron", () => {
  it("只接受 5 段表达式", () => {
    expect(validateCronExpr("0 9 * * *")).toBeNull()
    expect(validateCronExpr("0 0 9 * * *")).toBe("cron 需要 5 段：分 时 日 月 周")
    expect(validateCronExpr("bad")).toBe("cron 需要 5 段：分 时 日 月 周")
    expect(validateCronExpr("99 9 * * *")).toBe("cron 表达式无效")
    expect(validateCronExpr("")).toBe("请填写 cron 表达式")
  })

  it("每天 9 点：严格下一次（整点不重复当天）", () => {
    expect(nextRunAt("0 9 * * *", at(2026, 12, 22, 10))).toBe(at(2026, 12, 23, 9))
    expect(nextRunAt("0 9 * * *", at(2026, 12, 23, 9))).toBe(at(2026, 12, 24, 9))
  })

  it("工作日 / 每小时", () => {
    // 2026-12-25（周五）10:00 → 下一个工作日周一 09:00
    expect(nextRunAt("0 9 * * 1-5", at(2026, 12, 25, 10))).toBe(at(2026, 12, 28, 9))
    expect(nextRunAt("0 * * * *", at(2026, 12, 22, 10, 30))).toBe(
      at(2026, 12, 22, 11)
    )
  })

  it("非法表达式无下一次", () => {
    expect(nextRunAt("bad", at(2026, 12, 22, 10))).toBeNull()
  })
})

describe("due / single-flight", () => {
  it("未来 none；宽限内 fire；超过宽限 missed", () => {
    const now = at(2026, 12, 22, 9, 0)
    expect(classifyDue(now + 60_000, now)).toBe("none")
    expect(classifyDue(now - 60_000, now)).toBe("fire")
    // 恰好在 5 分钟宽限边界内仍执行（ZCode MISFIRE_GRACE_MS 口径）
    expect(classifyDue(now - 5 * 60_000, now)).toBe("fire")
    expect(classifyDue(now - 6 * 60_000, now)).toBe("missed")
    expect(classifyDue(null, now)).toBe("none")
  })

  it("同任务 pending / running 视为活动运行", () => {
    const runs = [
      run({ id: "r1", status: "running" }),
      run({ id: "r2", automationId: "auto-2", status: "pending" }),
    ]
    expect(hasActiveRun(runs, "auto-1")).toBe(true)
    expect(hasActiveRun(runs, "auto-2")).toBe(true)
    expect(hasActiveRun(runs, "auto-3")).toBe(false)
  })
})

describe("run pruning", () => {
  it(`保留最新 ${RUN_HISTORY_MAX} 条`, () => {
    const runs = Array.from({ length: RUN_HISTORY_MAX + 5 }, (_, index) =>
      run({ id: `run-${index}`, scheduledAt: index })
    )
    const pruned = pruneRuns(runs)
    expect(pruned).toHaveLength(RUN_HISTORY_MAX)
    expect(pruned[0].scheduledAt).toBe(RUN_HISTORY_MAX + 4)
  })
})

describe("model resolution", () => {
  const provider = (enabled: boolean, models: Provider["models"]): Provider => ({
    id: "prov-1",
    name: "测试供应商",
    color: "#000",
    enabled,
    models,
  })
  const model = {
    id: "model-1",
    modelId: "deepseek-chat",
    name: "DeepSeek",
    category: "llm" as const,
    enabled: true,
  }

  it("只解析启用供应商下的启用生成模型", () => {
    expect(
      resolveAutomationModel([provider(true, [model])], "model-1")?.model.id
    ).toBe("model-1")
    expect(resolveAutomationModel([provider(false, [model])], "model-1")).toBeNull()
    expect(
      resolveAutomationModel([provider(true, [{ ...model, enabled: false }])], "model-1")
    ).toBeNull()
    expect(resolveAutomationModel([provider(true, [model])], null)).toBeNull()
    // 不静默回退到其它模型
    expect(resolveAutomationModel([provider(true, [model])], "model-2")).toBeNull()
  })
})

describe("thinking resolution", () => {
  const levels = ["disabled", "low", "high", "max"]

  it("模型无档位时为空串；合法档位原样使用", () => {
    expect(resolveAutomationThinking(undefined, "auto", "总结进展")).toBe("")
    expect(resolveAutomationThinking([], "high", "总结进展")).toBe("")
    expect(resolveAutomationThinking(levels, "high", "总结进展")).toBe("high")
    expect(resolveAutomationThinking([" high "], "high", "总结进展")).toBe(
      "high"
    )
  })

  it("auto / 空串 / 失效档位按提示词自动选档", () => {
    const longPrompt =
      "请整理工作区昨天修改过的全部文件，分析变更原因、影响范围与潜在风险，并输出一份包含结论、证据、验证步骤和后续建议的详细报告，方便我直接转发给团队"
    expect(resolveAutomationThinking(levels, "auto", longPrompt)).toBe("max")
    expect(resolveAutomationThinking(levels, "", "请解释一下这个函数")).toBe(
      "low"
    )
    expect(resolveAutomationThinking(levels, "bogus", "请解释一下这个函数")).toBe(
      "low"
    )
  })

  it("自动档不会落在无思考档", () => {
    expect(
      resolveAutomationThinking(["disabled", "enabled"], "auto", "短问答")
    ).toBe("enabled")
  })
})

describe("session title", () => {
  it("名称 + 本地时间（MM-DD HH:mm）", () => {
    expect(automationSessionTitle("每日进展", at(2026, 12, 22, 9, 5))).toBe(
      "每日进展 · 12-22 09:05"
    )
    expect(automationSessionTitle("  ", at(2026, 1, 2, 3, 4))).toBe(
      "定时任务 · 01-02 03:04"
    )
  })

  it("超长名称先收短，保住时间戳（createSession 24 字截断前）", () => {
    const title = automationSessionTitle("每日自动整理全部工作进展", at(2026, 12, 22, 9, 5))
    expect(title).toBe("每日自动整理全部工 · 12-22 09:05")
    expect(Array.from(title).length).toBeLessThanOrEqual(24)
  })
})
