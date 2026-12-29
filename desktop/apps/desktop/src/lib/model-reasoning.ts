/**
 * 模型推理档位的纯函数层：档位归一、默认档、旧数据迁移与保存校验。
 *
 * 新口径（对标 ZCode）：
 * - `reasoningLevels` 从低到高排列，顺序即强度；默认档取最后一项（最高档）。
 * - `reasoningMap` 是受限表达式（见 reasoning-map.ts），变量 reasoningLevel。
 * - `reasoningMaps` 是保存时逐档展开的请求体 JSON（派生字段，后端直接消费）。
 *
 * 旧数据（每档独立映射 reasoningLevelMappings / 单模板 reasoningMapping /
 * thinkingTemplate）在这里一次性迁移为「表达式 + 展开结果」，迁移是幂等的。
 */

import {
  compileReasoningMap,
  DEFAULT_REASONING_MAP,
  formatReasoningMap,
  isJsonObject,
  reservedReasoningFields,
  type ReasoningMapObject,
} from "./reasoning-map";

/** 「无思考」语义档位：只影响展示与辅助调用选档，不改变注入内容（映射说了算） */
const NO_THINK_LEVELS = new Set([
  "disabled",
  "off",
  "none",
  "nothink",
  "no-think",
  "no_think",
  "no",
  "false",
]);

/** 与 Rust reasoning::is_no_think_level 同口径 */
export function isNoThinkLevel(level?: string | null): boolean {
  if (!level) {
    return false;
  }
  const trimmed = level.trim();
  return (
    NO_THINK_LEVELS.has(trimmed.toLowerCase()) ||
    ["无思考", "关闭", "无"].includes(trimmed)
  );
}

/** 档位清洗：trim、去空、按原顺序去重（保留首次出现） */
export function normalizeReasoningLevels(
  levels?: readonly string[] | null,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of levels ?? []) {
    if (typeof raw !== "string") {
      continue;
    }
    const value = raw.trim();
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    result.push(value);
  }
  return result;
}

/** 默认档 = 最高档（数组最后一项）；无档位返回空串 */
export function defaultReasoningLevel(
  levels?: readonly string[] | null,
): string {
  const available = normalizeReasoningLevels(levels);
  return available.length > 0 ? available[available.length - 1]! : "";
}

/**
 * 档位归一：合法值原样返回；空值 / 换模型后的失效值回退默认最高档；
 * 模型没有档位表时返回空串（不注入思考参数）。
 */
export function normalizeReasoningLevel(
  levels: readonly string[] | undefined | null,
  level: string | undefined | null,
): string {
  const available = normalizeReasoningLevels(levels);
  if (available.length === 0) {
    return "";
  }
  const wanted = typeof level === "string" ? level.trim() : "";
  return wanted && available.includes(wanted)
    ? wanted
    : defaultReasoningLevel(available);
}

/** 移动档位（拖拽与 Alt+方向键共用）；越界返回原数组副本 */
export function moveReasoningLevel(
  levels: readonly string[],
  from: number,
  to: number,
): string[] {
  const next = [...levels];
  if (
    from === to ||
    from < 0 ||
    to < 0 ||
    from >= next.length ||
    to >= next.length
  ) {
    return next;
  }
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

/* ============ 旧数据迁移 ============ */

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isJsonObject(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}

/** 旧模板 / 旧每档映射里的 {{level}} 替换 */
function renderLegacyMapping(template: string, level: string): string {
  return template.includes("{{level}}")
    ? template.replaceAll("{{level}}", level)
    : template;
}

/** 解析映射文本为对象，并剥掉会改写框架请求体的保留字段 */
function parseMappingText(text: string): ReasoningMapObject | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isJsonObject(parsed)) {
      return null;
    }
    return stripReservedFields(parsed);
  } catch {
    return null;
  }
}

function stripReservedFields(mapping: ReasoningMapObject): ReasoningMapObject {
  const next = { ...mapping };
  for (const key of reservedReasoningFields(next)) {
    delete next[key];
  }
  return next;
}

/** 键顺序无关的 JSON 文本（用于判断各档映射是否完全相同） */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isJsonObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * 由「档位 → 展开结果」反向生成可读表达式：
 * - 各档请求体完全一致 → 常量 JSON（最简）；
 * - 不一致 → 嵌套三元，逐档返回对应对象。
 * 调用方需保证每个档位都有合法展开结果。
 */
export function expressionFromReasoningMaps(
  levels: readonly string[],
  maps: Readonly<Record<string, string>>,
): string {
  const objects = levels.map((level) => parseMappingText(maps[level] ?? ""));
  const first = objects[0];
  if (!first) {
    return "";
  }
  if (
    objects.every(
      (object) => object && canonicalJson(object) === canonicalJson(first),
    )
  ) {
    return formatReasoningMap(first);
  }

  const lastIndex = levels.length - 1;
  let expression = formatReasoningMap(objects[lastIndex] ?? first);
  for (let index = lastIndex - 1; index >= 0; index -= 1) {
    const mapping = objects[index];
    if (!mapping) {
      continue;
    }
    expression = `reasoningLevel == ${JSON.stringify(levels[index])} ? ${formatReasoningMap(
      mapping,
    )} : ${expression}`;
  }
  return expression;
}

/** 只保留模型当前档位内的展开结果 */
function pickMapsForLevels(
  levels: readonly string[],
  maps: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const level of levels) {
    const text = maps[level];
    if (typeof text !== "string") {
      continue;
    }
    const parsed = parseMappingText(text);
    if (parsed) {
      result[level] = formatReasoningMap(parsed);
    }
  }
  return result;
}

export type NormalizedModelReasoning = {
  reasoningLevels: string[];
  reasoningMap?: string;
  reasoningMaps?: Record<string, string>;
};

/**
 * 模型推理配置归一 / 迁移：
 * 1. 新字段 `reasoningMap` 存在时优先按它逐档展开（展开失败保留已有 maps，交给 UI 报错）；
 * 2. 否则从旧 `reasoningLevelMappings`（每档映射）或旧 `reasoningMapping`（单模板）迁移；
 * 3. 生成表达式与展开结果，删除旧字段（由调用方负责 delete）。
 */
export function normalizeModelReasoning(
  raw: Readonly<Record<string, unknown>>,
): NormalizedModelReasoning {
  const levels = normalizeReasoningLevels(
    Array.isArray(raw.reasoningLevels) ? (raw.reasoningLevels as string[]) : [],
  );
  if (levels.length === 0) {
    return { reasoningLevels: [] };
  }

  const storedMap =
    typeof raw.reasoningMap === "string" ? raw.reasoningMap.trim() : "";
  const storedMaps = isStringRecord(raw.reasoningMaps)
    ? pickMapsForLevels(levels, raw.reasoningMaps)
    : {};

  if (storedMap) {
    try {
      const program = compileReasoningMap(storedMap);
      const expanded: Record<string, string> = {};
      for (const level of levels) {
        expanded[level] = formatReasoningMap(
          stripReservedFields(program.evaluate(level)),
        );
      }
      return {
        reasoningLevels: levels,
        reasoningMap: storedMap,
        ...(Object.keys(expanded).length > 0
          ? { reasoningMaps: expanded }
          : {}),
      };
    } catch {
      // 保留用户原文与已有展开结果，让模型弹窗显示编译错误
      return {
        reasoningLevels: levels,
        reasoningMap: storedMap,
        ...(Object.keys(storedMaps).length > 0
          ? { reasoningMaps: storedMaps }
          : {}),
      };
    }
  }

  // 旧版每档独立映射优先；旧模板作为回退
  const legacyMaps = isStringRecord(raw.reasoningLevelMappings)
    ? raw.reasoningLevelMappings
    : {};
  const legacyTemplate =
    typeof raw.reasoningMapping === "string" ? raw.reasoningMapping.trim() : "";

  const migrated: Record<string, string> = {};
  for (const level of levels) {
    const source = legacyMaps[level] ?? legacyTemplate;
    if (!source) {
      continue;
    }
    const mapping = parseMappingText(renderLegacyMapping(source, level));
    if (mapping) {
      migrated[level] = formatReasoningMap(mapping);
    }
  }

  const merged = Object.keys(migrated).length > 0 ? migrated : storedMaps;
  if (Object.keys(merged).length === 0) {
    return { reasoningLevels: levels };
  }

  const complete = levels.every((level) => Boolean(merged[level]));
  const expression = complete
    ? expressionFromReasoningMaps(levels, merged)
    : "";
  return {
    reasoningLevels: levels,
    ...(expression ? { reasoningMap: expression } : {}),
    reasoningMaps: merged,
  };
}

/* ============ 保存校验 ============ */

export type ReasoningConfigValidation =
  | {
      ok: true;
      levels: string[];
      map: string;
      maps: Record<string, string>;
    }
  | {
      ok: false;
      field: "levels" | "map";
      message: string;
    };

/**
 * 保存前校验：档位非空/唯一；表达式可编译；每个档位求值必须是 JSON 对象且
 * 不含请求体保留字段。表达式留空时，OpenAI 兼容协议默认使用
 * `DEFAULT_REASONING_MAP`；Anthropic 不接受 reasoning_effort，仍需显式填写
 * （thinking 映射）。
 */
export function validateReasoningConfig(
  rawLevels: readonly string[],
  rawMap: string,
  apiFormat: string = "chat-completions",
): ReasoningConfigValidation {
  const levels = normalizeReasoningLevels(rawLevels);
  const supportsDefault = apiFormat !== "anthropic-messages";
  const typed = rawMap.trim();
  const map =
    typed || (levels.length > 0 && supportsDefault ? DEFAULT_REASONING_MAP : "");

  if (levels.length === 0 && !map) {
    return { ok: true, levels: [], map: "", maps: {} };
  }
  if (levels.length === 0) {
    return {
      ok: false,
      field: "levels",
      message: "已填写推理参数映射，请先添加至少一个推理等级",
    };
  }
  if (levels.length !== rawLevels.length) {
    return {
      ok: false,
      field: "levels",
      message: "推理等级不能为空或重复（大小写不同也视为不同档位）",
    };
  }
  if (!map) {
    return {
      ok: false,
      field: "map",
      message:
        apiFormat === "anthropic-messages"
          ? "Anthropic 协议不支持默认的 reasoning_effort，请显式填写映射（如 thinking）"
          : "请填写推理参数映射表达式",
    };
  }

  let program;
  try {
    program = compileReasoningMap(map);
  } catch (error) {
    return {
      ok: false,
      field: "map",
      message: error instanceof Error ? error.message : "推理参数映射无法编译",
    };
  }

  const maps: Record<string, string> = {};
  for (const level of levels) {
    let mapping: ReasoningMapObject;
    try {
      mapping = program.evaluate(level);
    } catch (error) {
      return {
        ok: false,
        field: "map",
        message: `档位「${level}」求值失败：${
          error instanceof Error ? error.message : "未知错误"
        }`,
      };
    }
    const reserved = reservedReasoningFields(mapping);
    if (reserved.length > 0) {
      return {
        ok: false,
        field: "map",
        message: `映射包含请求体保留字段：${reserved.join(" / ")}。这些字段由框架管理，请移除`,
      };
    }
    maps[level] = formatReasoningMap(mapping);
  }

  return { ok: true, levels, map, maps };
}
