import { describe, expect, it } from "vitest"

import {
  DEFAULT_SUBAGENT_COLOR,
  SUBAGENT_COLORS,
  loadSubagentSettings,
  normalizeSubagentAgent,
  resolveSubagentColor,
  subagentToolsLabel,
  validateSubagentDraft,
} from "./subagent-agents"
import type { Provider, SubagentAgent, SubagentModelRule } from "./types"

const BASE_AGENT: SubagentAgent = {
  id: "agt-1",
  name: "code-reviewer",
  description: "代码审查",
  color: "yellow",
  tools: ["read_file", "grep"],
  prompt: "你是审查员",
}

const PROVIDERS: Provider[] = [
  {
    id: "p1",
    name: "P1",
    color: "#000000",
    enabled: true,
    models: [
      { id: "m-a", modelId: "a", category: "llm", enabled: true },
      { id: "m-off", modelId: "off", category: "llm", enabled: false },
      { id: "m-emb", modelId: "emb", category: "embedding", enabled: true },
    ],
  },
]

function validate(
  agent: SubagentAgent,
  options: { modelId?: string | null; existing?: SubagentAgent[] } = {}
) {
  return validateSubagentDraft({
    agent,
    modelId: options.modelId ?? null,
    existing: options.existing ?? [agent],
    providers: PROVIDERS,
  })
}

describe("loadSubagentSettings", () => {
  it("无数据默认开启、v3 空 agents", () => {
    expect(loadSubagentSettings(null)).toEqual({
      version: 3,
      enabled: true,
      models: {},
      agents: [],
    })
  })

  it("v2 配置保留 models，agents 补空数组", () => {
    const settings = loadSubagentSettings({
      version: 2,
      enabled: false,
      models: { explore: { modelId: "m-a", thinking: "high" } },
    })
    expect(settings).toEqual({
      version: 3,
      enabled: false,
      models: { explore: { modelId: "m-a", thinking: "high" } },
      agents: [],
    })
  })

  it("v3：丢弃非法条目、去重、颜色/工具归一", () => {
    const settings = loadSubagentSettings({
      version: 3,
      enabled: true,
      agents: [
        {
          id: "agt-1",
          name: "code-reviewer",
          description: "  代码审查\n第二行  ",
          color: "pink",
          tools: ["read_file", "read_file", " ", "grep"],
          prompt: "  你是审查员  ",
        },
        { id: "agt-2", name: "general-purpose", description: "撞内置", prompt: "x" },
        { id: "agt-3", name: "Code-Reviewer", description: "重名", prompt: "x" },
        { id: "agt-4", name: "bad name", description: "非法名", prompt: "x" },
        { id: "agt-5", name: "no-prompt", description: "空提示词", prompt: " " },
        { id: "agt-1", name: "dup-id", description: "重复 id", prompt: "x" },
        { id: "agt-6", name: "colorless", description: "颜色非法", color: "#fff", prompt: "x" },
      ],
    })
    expect(settings.agents.map((agent) => agent.name)).toEqual([
      "code-reviewer",
      "colorless",
    ])
    expect(settings.agents[0]).toEqual({
      id: "agt-1",
      name: "code-reviewer",
      description: "代码审查 第二行",
      color: "pink",
      tools: ["read_file", "grep"],
      prompt: "你是审查员",
    })
    expect(settings.agents[1].color).toBe("blue")
  })

  it("空工具数组归一为 null（默认所有权限）", () => {
    expect(
      normalizeSubagentAgent({
        name: "agent-x",
        description: "说明",
        prompt: "提示词",
        tools: [],
      })?.tools
    ).toBeNull()
  })
})

describe("validateSubagentDraft", () => {
  it("合法草稿无错误（继承默认模型）", () => {
    expect(validate(BASE_AGENT)).toEqual({})
  })

  it("名称：长度 / 字符 / 保留名 / 重名", () => {
    expect(validate({ ...BASE_AGENT, name: "ab" }).name).toContain("3–50")
    expect(validate({ ...BASE_AGENT, name: "a".repeat(51) }).name).toContain("3–50")
    expect(validate({ ...BASE_AGENT, name: "code reviewer" }).name).toContain("字母")
    expect(validate({ ...BASE_AGENT, name: "Explore" }).name).toContain("保留名")
    expect(
      validate(
        { ...BASE_AGENT, id: "agt-new", name: "code-reviewer" },
        { existing: [BASE_AGENT] }
      ).name
    ).toContain("同名")
    // 编辑自己不算重名
    expect(validate(BASE_AGENT, { existing: [BASE_AGENT] }).name).toBeUndefined()
  })

  it("描述 / 提示词必填；工具自定义时至少 1 个", () => {
    expect(validate({ ...BASE_AGENT, description: " " }).description).toContain("描述")
    expect(validate({ ...BASE_AGENT, prompt: "" }).prompt).toContain("提示词")
    expect(validate({ ...BASE_AGENT, tools: [] }).tools).toContain("至少")
  })

  it("模型：停用 / 删除 / 非生成类都阻止保存", () => {
    expect(validate(BASE_AGENT, { modelId: "m-a" }).model).toBeUndefined()
    expect(validate(BASE_AGENT, { modelId: "m-off" }).model).toContain("停用")
    expect(validate(BASE_AGENT, { modelId: "missing" }).model).toContain("停用")
    expect(validate(BASE_AGENT, { modelId: "m-emb" }).model).toContain("停用")
  })
})

describe("身份色与工具口径", () => {
  it("8 色枚举齐全，默认黄色", () => {
    expect(SUBAGENT_COLORS).toHaveLength(8)
    expect(DEFAULT_SUBAGENT_COLOR).toBe("yellow")
  })

  it("合法配置优先；内置固定色；其余按名称 hash（稳定）", () => {
    expect(resolveSubagentColor("pink", "anything").id).toBe("pink")
    expect(resolveSubagentColor(undefined, "general-purpose").id).toBe("blue")
    expect(resolveSubagentColor(undefined, "Explore").id).toBe("cyan")
    const first = resolveSubagentColor(undefined, "code-reviewer").id
    expect(resolveSubagentColor(undefined, "code-reviewer").id).toBe(first)
  })

  it("工具 badge：null / 空 = 全部工具", () => {
    expect(subagentToolsLabel(null)).toBe("全部工具")
    expect(subagentToolsLabel([])).toBe("全部工具")
    expect(subagentToolsLabel(["read_file"])).toBe("1 个工具")
  })
})

describe("模型规则", () => {
  it("类型形状（编译期守护）", () => {
    const rule: SubagentModelRule = { modelId: "m-a", thinking: "" }
    expect(rule.modelId).toBe("m-a")
  })
})
