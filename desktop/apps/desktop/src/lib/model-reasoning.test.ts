import { describe, expect, it } from "vitest";

import {
  defaultReasoningLevel,
  expressionFromReasoningMaps,
  isNoThinkLevel,
  moveReasoningLevel,
  normalizeModelReasoning,
  normalizeReasoningLevel,
  normalizeReasoningLevels,
  validateReasoningConfig,
} from "./model-reasoning";
import { DEFAULT_REASONING_MAP, evaluateReasoningMap } from "./reasoning-map";

describe("档位基础函数", () => {
  it("识别无思考语义档位", () => {
    for (const level of [
      "disabled",
      "OFF",
      "none",
      "nothink",
      "no-think",
      "no_think",
      "no",
      "false",
      "关闭",
      "无思考",
    ]) {
      expect(isNoThinkLevel(level)).toBe(true);
    }
    expect(isNoThinkLevel("low")).toBe(false);
    expect(isNoThinkLevel("")).toBe(false);
  });

  it("清洗档位：trim、去空、按原顺序去重", () => {
    expect(
      normalizeReasoningLevels([" low ", "", "high", "low", " high "]),
    ).toEqual(["low", "high"]);
    expect(normalizeReasoningLevels(undefined)).toEqual([]);
  });

  it("默认档取最高档；失效档位归一为默认档", () => {
    const levels = ["disabled", "low", "high"];
    expect(defaultReasoningLevel(levels)).toBe("high");
    expect(normalizeReasoningLevel(levels, "low")).toBe("low");
    expect(normalizeReasoningLevel(levels, "")).toBe("high");
    expect(normalizeReasoningLevel(levels, "bogus")).toBe("high");
    expect(normalizeReasoningLevel([], "high")).toBe("");
  });

  it("移动档位越界时保持原顺序", () => {
    expect(moveReasoningLevel(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveReasoningLevel(["a", "b", "c"], -1, 2)).toEqual(["a", "b", "c"]);
    expect(moveReasoningLevel(["a", "b", "c"], 1, 1)).toEqual(["a", "b", "c"]);
  });
});

describe("normalizeModelReasoning（旧数据迁移）", () => {
  it("新表达式优先，并按档位展开", () => {
    const result = normalizeModelReasoning({
      reasoningLevels: ["disabled", "high"],
      reasoningMap:
        'reasoningLevel == "disabled" ? { "thinking": { "type": "disabled" } } : { "reasoning_effort": reasoningLevel }',
    });
    expect(result.reasoningLevels).toEqual(["disabled", "high"]);
    expect(result.reasoningMap).toContain("reasoningLevel");
    expect(JSON.parse(result.reasoningMaps!.disabled!)).toEqual({
      thinking: { type: "disabled" },
    });
    expect(JSON.parse(result.reasoningMaps!.high!)).toEqual({
      reasoning_effort: "high",
    });
  });

  it("旧每档映射（含 {{level}}）迁移为表达式 + 展开结果", () => {
    const result = normalizeModelReasoning({
      reasoningLevels: ["disabled", "high"],
      reasoningLevelMappings: {
        disabled: '{ "thinking": { "type": "disabled" } }',
        high: '{ "thinking": { "type": "enabled" }, "reasoning_effort": "{{level}}" }',
      },
      thinkingTemplate: "glm-forced",
    });
    expect(result.reasoningLevels).toEqual(["disabled", "high"]);
    expect(result.reasoningMap).toContain('reasoningLevel == "disabled"');
    expect(JSON.parse(result.reasoningMaps!.high!)).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
    expect(result).not.toHaveProperty("thinkingTemplate");
    expect(result).not.toHaveProperty("reasoningLevelMappings");
  });

  it("旧单模板迁移：每档渲染 {{level}} 后生成展开结果", () => {
    const result = normalizeModelReasoning({
      reasoningLevels: ["low", "high"],
      reasoningMapping: '{ "reasoning_effort": "{{level}}" }',
    });
    expect(JSON.parse(result.reasoningMaps!.low!)).toEqual({
      reasoning_effort: "low",
    });
    expect(JSON.parse(result.reasoningMaps!.high!)).toEqual({
      reasoning_effort: "high",
    });
    expect(evaluateReasoningMap(result.reasoningMap!, "low")).toEqual({
      reasoning_effort: "low",
    });
  });

  it("各档展开结果一致时生成常量表达式", () => {
    const result = normalizeModelReasoning({
      reasoningLevels: ["low", "high"],
      reasoningMapping:
        '{ "thinking": { "type": "enabled", "budget_tokens": 8192 } }',
    });
    expect(result.reasoningMap).not.toContain("reasoningLevel");
    expect(evaluateReasoningMap(result.reasoningMap!, "low")).toEqual({
      thinking: { type: "enabled", budget_tokens: 8192 },
    });
  });

  it("迁移会剥离请求体保留字段", () => {
    const result = normalizeModelReasoning({
      reasoningLevels: ["high"],
      reasoningMapping:
        '{ "max_tokens": 128, "reasoning_effort": "{{level}}" }',
    });
    expect(JSON.parse(result.reasoningMaps!.high!)).toEqual({
      reasoning_effort: "high",
    });
  });

  it("迁移幂等：对迁移结果再跑一次不改变内容", () => {
    const first = normalizeModelReasoning({
      reasoningLevels: ["low", "high"],
      reasoningMapping: '{ "reasoning_effort": "{{level}}" }',
    });
    const second = normalizeModelReasoning(first as Record<string, unknown>);
    expect(second.reasoningMap).toBe(first.reasoningMap);
    expect(second.reasoningMaps).toEqual(first.reasoningMaps);
  });

  it("非法新表达式保留原文，不静默丢弃", () => {
    const result = normalizeModelReasoning({
      reasoningLevels: ["high"],
      reasoningMap: "{ not an expression",
      reasoningMaps: { high: '{ "reasoning_effort": "high" }' },
    });
    expect(result.reasoningMap).toBe("{ not an expression");
    expect(JSON.parse(result.reasoningMaps!.high!)).toEqual({
      reasoning_effort: "high",
    });
  });

  it("无档位时不保留映射", () => {
    const result = normalizeModelReasoning({
      reasoningLevels: [],
      reasoningMapping: '{ "reasoning_effort": "{{level}}" }',
    });
    expect(result).toEqual({ reasoningLevels: [] });
  });
});

describe("expressionFromReasoningMaps", () => {
  it("不同请求体生成三元表达式", () => {
    const expression = expressionFromReasoningMaps(["low", "high"], {
      low: '{ "thinking": { "type": "disabled" } }',
      high: '{ "thinking": { "type": "enabled" } }',
    });
    expect(expression).toContain('reasoningLevel == "low"');
    expect(evaluateReasoningMap(expression, "high")).toEqual({
      thinking: { type: "enabled" },
    });
  });

  it("相同请求体生成常量", () => {
    const expression = expressionFromReasoningMaps(["low", "high"], {
      low: '{ "a": 1 }',
      high: '{ "a": 1 }',
    });
    expect(expression).toBe('{\n  "a": 1\n}');
  });
});

describe("validateReasoningConfig", () => {
  it("空配置视为不支持思考", () => {
    expect(validateReasoningConfig([], "")).toEqual({
      ok: true,
      levels: [],
      map: "",
      maps: {},
    });
  });

  it("映射留空时 OpenAI 兼容默认 reasoning_effort，Anthropic 必须显式填写", () => {
    const auto = validateReasoningConfig(["high"], "");
    expect(auto).toMatchObject({ ok: true, map: DEFAULT_REASONING_MAP });
    if (auto.ok) {
      expect(JSON.parse(auto.maps.high!)).toEqual({ reasoning_effort: "high" });
    }
    expect(validateReasoningConfig(["high"], "", "anthropic-messages").ok).toBe(
      false,
    );
    expect(validateReasoningConfig([], '{ "a": 1 }').ok).toBe(false);
  });

  it("拒绝空档位与重复档位", () => {
    const result = validateReasoningConfig(
      [" low ", "low"],
      '{ "reasoning_effort": reasoningLevel }',
    );
    expect(result).toMatchObject({ ok: false, field: "levels" });
  });

  it("拒绝编译失败 / 求值失败 / 保留字段", () => {
    expect(validateReasoningConfig(["high"], "{ not json").ok).toBe(false);
    expect(
      validateReasoningConfig(
        ["high"],
        'reasoningLevel == "x" ? { "a": 1 } : { "b": 2 }',
      ),
    ).toMatchObject({ ok: true });
    expect(
      validateReasoningConfig(
        ["high"],
        '{ "max_tokens": 1, "reasoning_effort": reasoningLevel }',
      ),
    ).toMatchObject({ ok: false, field: "map" });
  });

  it("通过时返回逐档展开结果", () => {
    const result = validateReasoningConfig(
      ["disabled", "high"],
      'reasoningLevel == "disabled" ? { "thinking": { "type": "disabled" } } : { "reasoning_effort": reasoningLevel }',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(JSON.parse(result.maps.disabled!)).toEqual({
        thinking: { type: "disabled" },
      });
    }
  });
});
