import { describe, expect, it } from "vitest";

import {
  compileReasoningMap,
  evaluateReasoningMap,
  expandReasoningMaps,
  reservedReasoningFields,
  ReasoningMapError,
} from "./reasoning-map";

describe("compileReasoningMap / evaluate", () => {
  it("常量对象原样返回", () => {
    expect(
      evaluateReasoningMap('{ "thinking": { "type": "disabled" } }', "high"),
    ).toEqual({
      thinking: { type: "disabled" },
    });
  });

  it("变量 reasoningLevel 渲染为档位原文", () => {
    expect(
      evaluateReasoningMap('{ "reasoning_effort": reasoningLevel }', "high"),
    ).toEqual({
      reasoning_effort: "high",
    });
  });

  it("三元表达式按档位切换字段", () => {
    const map = `
      reasoningLevel == "disabled"
        ? { "thinking": { "type": "disabled" } }
        : { "thinking": { "type": "enabled" }, "reasoning_effort": reasoningLevel }
    `;
    expect(evaluateReasoningMap(map, "disabled")).toEqual({
      thinking: { type: "disabled" },
    });
    expect(evaluateReasoningMap(map, "medium")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "medium",
    });
  });

  it("支持布尔 / 逻辑 / 比较 / 四则运算", () => {
    const map = `{
      "enable_thinking": reasoningLevel != "disabled" && reasoningLevel != "none",
      "score": 1 + 2 * 3,
      "nested": { "ok": "max" > "high" }
    }`;
    expect(evaluateReasoningMap(map, "high")).toEqual({
      enable_thinking: true,
      score: 7,
      nested: { ok: true },
    });
    expect(evaluateReasoningMap(map, "disabled")).toMatchObject({
      enable_thinking: false,
    });
  });

  it("支持数组与单引号字符串", () => {
    expect(
      evaluateReasoningMap(
        `{ 'levels': [reasoningLevel, 'max'], 'ok': true }`,
        "low",
      ),
    ).toEqual({ levels: ["low", "max"], ok: true });
  });

  it("编译结果必须返回 JSON 对象", () => {
    expect(() => compileReasoningMap("[1, 2]")).toThrow(ReasoningMapError);
    expect(() => compileReasoningMap('"high"')).toThrow(ReasoningMapError);
    expect(() =>
      compileReasoningMap('reasoningLevel == "x" ? { "a": 1 } : 2'),
    ).toThrow(/JSON 对象/);
  });

  it("拒绝空表达式、未知标识符、函数调用与成员访问", () => {
    expect(() => compileReasoningMap("")).toThrow(/不能为空/);
    expect(() => compileReasoningMap('{ "x": level }')).toThrow(/未知标识符/);
    expect(() => compileReasoningMap('{ "x": foo() }')).toThrow(/函数调用/);
    expect(() => compileReasoningMap('{ "x": reasoningLevel.length }')).toThrow(
      /成员访问/,
    );
  });

  it("语法错误带字符偏移", () => {
    try {
      compileReasoningMap('{ "x": reasoningLevel == }');
      throw new Error("应当抛错");
    } catch (error) {
      expect(error).toBeInstanceOf(ReasoningMapError);
      expect((error as ReasoningMapError).offset).toBeGreaterThan(0);
    }
  });
});

describe("expandReasoningMaps", () => {
  it("逐档展开为 JSON 文本", () => {
    const maps = expandReasoningMaps(
      ["disabled", "high"],
      'reasoningLevel == "disabled" ? { "thinking": { "type": "disabled" } } : { "reasoning_effort": reasoningLevel }',
    );
    expect(JSON.parse(maps.disabled!)).toEqual({
      thinking: { type: "disabled" },
    });
    expect(JSON.parse(maps.high!)).toEqual({ reasoning_effort: "high" });
  });

  it("空表达式或空档位返回空对象", () => {
    expect(expandReasoningMaps(["low"], "")).toEqual({});
    expect(expandReasoningMaps([], '{ "a": 1 }')).toEqual({});
  });
});

describe("reservedReasoningFields", () => {
  it("识别请求体保留字段", () => {
    expect(
      reservedReasoningFields({ max_tokens: 1, thinking: { type: "enabled" } }),
    ).toEqual(["max_tokens"]);
    expect(reservedReasoningFields({ reasoning_effort: "high" })).toEqual([]);
  });
});
