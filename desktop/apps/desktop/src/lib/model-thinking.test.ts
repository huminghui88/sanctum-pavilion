import { describe, expect, it } from "vitest"

import {
  renderReasoningMapping,
  summarizeReasoningMapping,
  THINKING_PRESETS,
  thinkingPresetById,
  thinkingPresetGroups,
  validateReasoningMapping,
} from "./model-thinking"

describe("summarizeReasoningMapping", () => {
  it("按叶子路径生成摘要（最多 3 层）", () => {
    expect(
      summarizeReasoningMapping('{"thinking":{"type":"enabled"},"reasoning_effort":"{{level}}"}')
    ).toBe("thinking.type + reasoning_effort")
    expect(summarizeReasoningMapping('{"enable_thinking": {{level}}}')).toBe(
      "enable_thinking"
    )
    expect(
      summarizeReasoningMapping('{"chat_template_kwargs":{"enable_thinking":{{level}}}}')
    ).toBe("chat_template_kwargs.enable_thinking")
    expect(
      summarizeReasoningMapping(
        '{"generationConfig":{"thinkingConfig":{"thinkingLevel":"HIGH","includeThoughts":true}}}'
      )
    ).toBe(
      "generationConfig.thinkingConfig.thinkingLevel + generationConfig.thinkingConfig.includeThoughts"
    )
  })

  it("非法 / 空映射回退为「自定义」「无参数」", () => {
    expect(summarizeReasoningMapping("")).toBe("自定义")
    expect(summarizeReasoningMapping("{ not json")).toBe("自定义")
    expect(summarizeReasoningMapping("[1,2]")).toBe("自定义")
    expect(summarizeReasoningMapping("{}")).toBe("无参数")
  })
})

describe("thinkingPresetGroups", () => {
  it("覆盖全部预设，分组名来自映射摘要", () => {
    const groups = thinkingPresetGroups()
    const families = groups.flatMap((group) => group.presets.map((preset) => preset.family))
    expect(new Set(families).size).toBe(THINKING_PRESETS.length)
    for (const group of groups) {
      for (const preset of group.presets) {
        expect(group.group).toBe(summarizeReasoningMapping(preset.mapping))
      }
    }
  })

  it("同一参数形态的家族归到同一组", () => {
    const effortGroup = thinkingPresetGroups().find((group) =>
      group.presets.some((preset) => preset.family === "deepseek")
    )
    expect(effortGroup?.group).toBe("thinking.type + reasoning_effort")
    expect(effortGroup?.presets.map((preset) => preset.family)).toContain("glm-forced")
  })
})

describe("预设完整性", () => {
  it("每个预设的映射对每个档位都能渲染成 JSON 对象", () => {
    for (const preset of THINKING_PRESETS) {
      expect(preset.levels.length).toBeGreaterThan(0)
      expect(
        validateReasoningMapping(preset.mapping, preset.levels),
        `${preset.family} 的映射应按档位可渲染`
      ).toBeNull()
    }
  })

  it("thinkingPresetById 命中 / 未命中", () => {
    expect(thinkingPresetById("qwen-cloud")?.levels).toEqual(["false", "true"])
    expect(thinkingPresetById("missing")).toBeNull()
  })
})

describe("renderReasoningMapping / validateReasoningMapping", () => {
  it("替换全部 {{level}}；无占位符原样返回", () => {
    expect(
      renderReasoningMapping('{"a":"{{level}}","b":"{{level}}"}', "low")
    ).toBe('{"a":"low","b":"low"}')
    expect(renderReasoningMapping('{"thinking":{"type":"enabled"}}', "low")).toBe(
      '{"thinking":{"type":"enabled"}}'
    )
  })

  it("布尔模板要求档位名是 JSON 字面量", () => {
    const mapping = '{"enable_thinking": {{level}}}'
    expect(validateReasoningMapping(mapping, ["false", "true"])).toBeNull()
    expect(validateReasoningMapping(mapping, ["关闭", "开启"])).toEqual({
      level: "关闭",
      error: "渲染结果不是合法 JSON",
    })
  })

  it("空映射与空档位表视为通过（不注入）", () => {
    expect(validateReasoningMapping("", [])).toBeNull()
    // 没有档位时用空串渲染一次，字符串占位仍是合法 JSON
    expect(validateReasoningMapping('{"reasoning_effort":"{{level}}"}', [])).toBeNull()
  })
})
