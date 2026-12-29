//! 推理强度（思考档位）核心：档位归一、映射选取与请求注入决策。
//!
//! 设计（对标 ZCode 的 `optionSpecs.reasoningLevel` + Model Option Map）：
//! - 档位是模型声明的字符串数组（reasoningLevels，从低到高），顺序即强度；
//!   默认档取最后一项（最高档），失效档位归一为默认档；
//! - 映射由前端保存时按表达式逐档展开为 `reasoningMaps`（档位 → 请求体 JSON 文本），
//!   后端直接按档消费，避免在 TS / Rust 两侧维护两套表达式引擎；
//! - 兼容旧数据：优先 `reasoningLevelMappings`（旧每档映射），最后回退
//!   `reasoningMapping`（旧单模板，渲染 `{{level}}`）；子代理在首次前端迁移落库前
//!   仍可能读到旧字段；
//! - 注入只允许模型参数：请求体保留字段（model / messages / tools / max_tokens 等）
//!   一律丢弃并记 warning，防止映射改写框架字段；
//! - 辅助调用（标题 / 摘要）优先选无思考档，其次最低档。

use serde_json::{Map, Value};

/// 请求体保留字段：由框架管理，映射不得覆盖。
pub const RESERVED_REQUEST_FIELDS: &[&str] = &[
    "model",
    "messages",
    "stream",
    "stream_options",
    "tools",
    "tool_choice",
    "system",
    "max_tokens",
    "max_completion_tokens",
];

/// 映射留空时的默认表达式：按档位下发 OpenAI 兼容推理强度字段。
/// 与前端 `DEFAULT_REASONING_MAP`（lib/reasoning-map.ts）保持同口径。
pub const DEFAULT_REASONING_MAP: &str = r#"{ "reasoning_effort": reasoningLevel }"#;

/// 「无思考」语义档位判定（与前端口径一致）。仅用于辅助调用选档与旧模板兼容，
/// 不再直接决定是否注入——新映射可以给 disabled 档显式关闭字段。
pub fn is_no_think_level(level: &str) -> bool {
    let trimmed = level.trim();
    let lowered = trimmed.to_lowercase();
    matches!(
        lowered.as_str(),
        "disabled" | "off" | "none" | "nothink" | "no-think" | "no_think" | "no" | "false"
    ) || matches!(trimmed, "无思考" | "关闭" | "无")
}

/// 模型声明的档位表（trim、去空，保持顺序）
pub fn levels_of(model: &Value) -> Vec<String> {
    model
        .get("reasoningLevels")
        .and_then(Value::as_array)
        .map(|levels| {
            levels
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|level| !level.is_empty())
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 默认档 = 最高档（数组最后一项）
pub fn default_level(model: &Value) -> String {
    levels_of(model).pop().unwrap_or_default()
}

/// 模型是否配置了任何映射（含旧字段）；用于「无档位表时是否保留档位原文」
fn has_any_mapping(model: &Value) -> bool {
    ["reasoningMaps", "reasoningLevelMappings"]
        .iter()
        .any(|key| {
            model
                .get(*key)
                .and_then(Value::as_object)
                .is_some_and(|map| !map.is_empty())
        })
        || model
            .get("reasoningMapping")
            .and_then(Value::as_str)
            .is_some_and(|text| !text.trim().is_empty())
}

/// 档位归一：
/// - 有档位表：合法值原样；空值 / 失效值回退最高档（失效时给 warning）；
/// - 无档位表：有旧映射时保留原文（兼容旧会话），否则空串（不注入）。
pub fn normalize_level(model: &Value, requested: &str) -> (String, Option<String>) {
    let levels = levels_of(model);
    let wanted = requested.trim();
    if levels.is_empty() {
        if has_any_mapping(model) {
            return (wanted.to_string(), None);
        }
        return (String::new(), None);
    }
    if !wanted.is_empty() && levels.iter().any(|level| level == wanted) {
        return (wanted.to_string(), None);
    }
    let fallback = levels.last().cloned().unwrap_or_default();
    let warning = if wanted.is_empty() || wanted == fallback {
        None
    } else {
        Some(format!(
            "推理档位「{wanted}」不在模型档位表（{}）内，已回退默认最高档「{fallback}」",
            levels.join(" / ")
        ))
    };
    (fallback, warning)
}

/// 映射来源：材料化映射可表达按档字段，旧单模板不能。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MappingSource {
    /// reasoningMaps / reasoningLevelMappings：该档已展开
    Materialized,
    /// reasoningMapping：旧单模板，渲染 {{level}}
    LegacyTemplate,
}

fn object_entry_text(map: &Map<String, Value>, level: &str) -> Option<String> {
    match map.get(level) {
        Some(Value::String(text)) => Some(text.clone()),
        Some(value @ Value::Object(_)) => serde_json::to_string(value).ok(),
        _ => None,
    }
}

fn mapping_for(model: &Value, level: &str) -> Option<(String, MappingSource)> {
    if let Some(map) = model.get("reasoningMaps").and_then(Value::as_object) {
        if let Some(text) = object_entry_text(map, level) {
            return Some((text, MappingSource::Materialized));
        }
    }
    if let Some(map) = model
        .get("reasoningLevelMappings")
        .and_then(Value::as_object)
    {
        if let Some(text) = object_entry_text(map, level) {
            return Some((render_template(&text, level), MappingSource::Materialized));
        }
    }
    let template = model
        .get("reasoningMapping")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())?;
    Some((
        render_template(template, level),
        MappingSource::LegacyTemplate,
    ))
}

fn render_template(template: &str, level: &str) -> String {
    if template.contains("{{level}}") {
        template.replace("{{level}}", level)
    } else {
        template.to_string()
    }
}

/// 一次推理注入决策：请求体顶层要合并的字段 + 实际档位 + 诊断信息
pub struct ReasoningInjection {
    /// 归一后的实际档位（空 = 未选择 / 模型无档位）
    pub level: String,
    /// 注入请求体顶层的字段（空 = 不注入任何推理参数）
    pub fields: Map<String, Value>,
    /// 诊断信息（档位回退 / 映射解析失败 / 保留字段被丢弃；请求侧只记录，不阻断）
    pub warnings: Vec<String>,
}

impl ReasoningInjection {
    fn empty(level: String, warnings: Vec<String>) -> Self {
        Self {
            level,
            fields: Map::new(),
            warnings,
        }
    }
}

/// 计算推理注入体（OpenAI 兼容口径：映射留空时默认 `reasoning_effort`）。
pub fn build_injection(model: &Value, requested: &str) -> ReasoningInjection {
    build_injection_with_default(model, requested, true)
}

/// 协议感知版本：Anthropic messages 不接受 `reasoning_effort`，
/// 映射留空时不注入（需用户显式配置 `thinking` 映射）。
pub fn build_injection_for_format(
    model: &Value,
    requested: &str,
    api_format: &str,
) -> ReasoningInjection {
    build_injection_with_default(model, requested, api_format != "anthropic-messages")
}

/// 默认注入：映射留空时按档位下发 `reasoning_effort`。
/// 「无思考」语义档位（disabled / none / 关闭…）不下发——该字段没有
/// 这些取值，下发必被端点 400；这与旧模板对 disabled 档的处理一致。
fn default_injection(level: String, warnings: Vec<String>) -> ReasoningInjection {
    if is_no_think_level(&level) {
        return ReasoningInjection::empty(level, warnings);
    }
    let mut fields = Map::new();
    fields.insert("reasoning_effort".to_string(), Value::String(level.clone()));
    ReasoningInjection {
        level,
        fields,
        warnings,
    }
}

fn build_injection_with_default(
    model: &Value,
    requested: &str,
    allow_default: bool,
) -> ReasoningInjection {
    let mut warnings: Vec<String> = Vec::new();
    let (level, level_warning) = normalize_level(model, requested);
    if let Some(warning) = level_warning {
        warnings.push(warning);
    }
    if level.is_empty() {
        return ReasoningInjection::empty(level, warnings);
    }
    let Some((text, source)) = mapping_for(model, &level) else {
        return if allow_default {
            default_injection(level, warnings)
        } else {
            ReasoningInjection::empty(level, warnings)
        };
    };
    if text.trim().is_empty() {
        return if allow_default {
            default_injection(level, warnings)
        } else {
            ReasoningInjection::empty(level, warnings)
        };
    }
    // 旧单模板无法按档改字段：保留旧行为，无思考档不注入（需要显式关断请迁移到新表达式）
    if source == MappingSource::LegacyTemplate && is_no_think_level(&level) {
        return ReasoningInjection::empty(level, warnings);
    }

    let parsed = serde_json::from_str::<Value>(&text);
    let mut fields = match parsed {
        Ok(Value::Object(map)) => map,
        Ok(_) => {
            warnings.push(format!(
                "推理参数映射结果不是 JSON 对象（档位「{level}」），已跳过注入"
            ));
            return ReasoningInjection::empty(level, warnings);
        }
        Err(_) => {
            warnings.push(format!(
                "推理参数映射 JSON 解析失败（档位「{level}」），已跳过注入"
            ));
            return ReasoningInjection::empty(level, warnings);
        }
    };

    let mut dropped: Vec<&str> = Vec::new();
    for key in RESERVED_REQUEST_FIELDS {
        if fields.remove(*key).is_some() {
            dropped.push(key);
        }
    }
    if !dropped.is_empty() {
        warnings.push(format!(
            "推理参数映射包含请求体保留字段 {}，已忽略（档位「{level}」）",
            dropped.join(" / ")
        ));
    }

    ReasoningInjection {
        level,
        fields,
        warnings,
    }
}

/// 辅助调用（标题 / 摘要）使用的档位：优先显式无思考档，否则最低档。
/// 无档位表返回空串（不注入）。
pub fn aux_reasoning_level(model: &Value) -> String {
    let levels = levels_of(model);
    if levels.is_empty() {
        return String::new();
    }
    if let Some(off) = levels.iter().find(|level| is_no_think_level(level)) {
        return off.clone();
    }
    levels[0].clone()
}

/// 辅助调用的输出预算兜底：模型声明了档位且无法关闭思考时，至少给 4096，
/// 避免 lowest / adaptive 推理把 1024 预算吃光、正文为空；能关闭或无档位时保持调用方预算。
pub fn aux_max_output(model: &Value, base: i64) -> i64 {
    if levels_of(model).is_empty() {
        return base;
    }
    let level = aux_reasoning_level(model);
    if is_no_think_level(&level) {
        base
    } else {
        base.max(4_096)
    }
}

/// Anthropic 协议的 max_tokens 兜底：手动扩展思考的 budget_tokens 必须
/// 严格小于 max_tokens（Anthropic 硬约束），映射给了大预算而 maxOutput
/// 未显式配置或偏小时，把 max_tokens 抬到 budget + 1024，避免必 400。
pub fn anthropic_max_tokens_with_budget(max_tokens: i64, injection: &ReasoningInjection) -> i64 {
    let budget = injection
        .fields
        .get("thinking")
        .and_then(|t| t.get("budget_tokens"))
        .and_then(Value::as_i64);
    match budget {
        Some(b) if b >= 1024 && max_tokens <= b => b + 1024,
        _ => max_tokens,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn model_with_levels(levels: &[&str]) -> Value {
        json!({ "reasoningLevels": levels })
    }

    fn map_model(levels: &[&str], maps: Value) -> Value {
        json!({ "reasoningLevels": levels, "reasoningMaps": maps })
    }

    #[test]
    fn materialized_mapping_is_used_for_selected_level() {
        let model = map_model(
            &["disabled", "high"],
            json!({
                "disabled": "{\"thinking\":{\"type\":\"disabled\"}}",
                "high": "{\"thinking\":{\"type\":\"enabled\"},\"reasoning_effort\":\"high\"}"
            }),
        );
        let off = build_injection(&model, "disabled");
        assert_eq!(off.level, "disabled");
        assert_eq!(
            off.fields.get("thinking").unwrap(),
            &json!({ "type": "disabled" })
        );
        assert!(off.warnings.is_empty());

        let high = build_injection(&model, "high");
        assert_eq!(high.fields.get("reasoning_effort").unwrap(), "high");
    }

    #[test]
    fn empty_or_invalid_level_falls_back_to_highest() {
        let model = model_with_levels(&["low", "medium", "high"]);
        let (level, warning) = normalize_level(&model, "");
        assert_eq!(level, "high");
        assert!(warning.is_none());

        let (level, warning) = normalize_level(&model, "bogus");
        assert_eq!(level, "high");
        assert!(warning.unwrap().contains("bogus"));
    }

    #[test]
    fn model_without_levels_or_mapping_injects_nothing() {
        let model = json!({});
        let injection = build_injection(&model, "high");
        assert!(injection.level.is_empty());
        assert!(injection.fields.is_empty());
        assert!(injection.warnings.is_empty());
    }

    /// 映射留空：OpenAI 兼容默认按档下发 reasoning_effort；
    /// 无思考档位不下发（该字段没有这些取值）；Anthropic 不注入。
    #[test]
    fn empty_mapping_defaults_to_reasoning_effort() {
        let model = model_with_levels(&["low", "high"]);
        let high = build_injection(&model, "high");
        assert_eq!(high.fields.get("reasoning_effort").unwrap(), "high");
        assert!(high.warnings.is_empty());

        let off = build_injection(&model_with_levels(&["disabled", "high"]), "disabled");
        assert!(off.fields.is_empty(), "无思考档位不应下发 reasoning_effort");

        let anthropic = build_injection_for_format(&model, "high", "anthropic-messages");
        assert_eq!(anthropic.level, "high");
        assert!(anthropic.fields.is_empty(), "Anthropic 不接受 reasoning_effort");

        // 显式映射优先于默认
        let explicit = map_model(
            &["high"],
            json!({ "high": "{\"thinking\":{\"type\":\"enabled\"}}" }),
        );
        let injected = build_injection(&explicit, "high");
        assert!(injected.fields.get("reasoning_effort").is_none());
        assert!(injected.fields.get("thinking").is_some());
    }

    #[test]
    fn legacy_single_template_renders_level_placeholder() {
        let model = json!({
            "reasoningLevels": ["low", "high"],
            "reasoningMapping": "{\"reasoning_effort\":\"{{level}}\"}"
        });
        let injection = build_injection(&model, "low");
        assert_eq!(injection.fields.get("reasoning_effort").unwrap(), "low");
    }

    #[test]
    fn legacy_single_template_skips_no_think_level() {
        let model = json!({
            "reasoningLevels": ["disabled", "high"],
            "reasoningMapping": "{\"reasoning_effort\":\"{{level}}\"}"
        });
        let injection = build_injection(&model, "disabled");
        assert!(injection.fields.is_empty());
        assert!(injection.warnings.is_empty());
    }

    #[test]
    fn legacy_per_level_mapping_can_disable_thinking() {
        let model = json!({
            "reasoningLevels": ["disabled", "high"],
            "reasoningLevelMappings": {
                "disabled": "{\"thinking\":{\"type\":\"disabled\"}}",
                "high": "{\"thinking\":{\"type\":\"enabled\"},\"reasoning_effort\":\"{{level}}\"}"
            }
        });
        let injection = build_injection(&model, "disabled");
        assert_eq!(
            injection.fields.get("thinking").unwrap(),
            &json!({ "type": "disabled" })
        );
    }

    #[test]
    fn reserved_fields_are_dropped_with_warning() {
        let model = map_model(
            &["high"],
            json!({ "high": "{\"max_tokens\":128,\"reasoning_effort\":\"high\"}" }),
        );
        let injection = build_injection(&model, "high");
        assert!(injection.fields.get("max_tokens").is_none());
        assert_eq!(injection.fields.get("reasoning_effort").unwrap(), "high");
        assert_eq!(injection.warnings.len(), 1);
        assert!(injection.warnings[0].contains("max_tokens"));
    }

    #[test]
    fn broken_mapping_yields_warning_and_no_fields() {
        let model = map_model(&["high"], json!({ "high": "{ not json" }));
        let injection = build_injection(&model, "high");
        assert!(injection.fields.is_empty());
        assert_eq!(injection.warnings.len(), 1);
    }

    #[test]
    fn no_think_word_list_covers_boolean_and_alias_values() {
        for level in [
            "disabled",
            "OFF",
            "none",
            "nothink",
            "no-think",
            "no_think",
            "no",
            "false",
            "无思考",
            "关闭",
            "无",
        ] {
            assert!(is_no_think_level(level), "{level} 应视为无思考档");
        }
        assert!(!is_no_think_level("minimal"));
        assert!(!is_no_think_level("max"));
    }

    #[test]
    fn aux_budget_boosts_only_when_thinking_cannot_be_disabled() {
        assert_eq!(aux_max_output(&json!({}), 1_024), 1_024);
        assert_eq!(
            aux_max_output(&model_with_levels(&["disabled", "high"]), 1_024),
            1_024
        );
        assert_eq!(
            aux_max_output(&model_with_levels(&["low", "high"]), 1_024),
            4_096
        );
        assert_eq!(
            aux_max_output(&model_with_levels(&["low", "high"]), 8_192),
            8_192
        );
    }

    #[test]
    fn aux_level_prefers_explicit_off_then_lowest() {
        assert_eq!(
            aux_reasoning_level(&model_with_levels(&["low", "disabled", "high"])),
            "disabled"
        );
        assert_eq!(
            aux_reasoning_level(&model_with_levels(&["low", "high"])),
            "low"
        );
        assert_eq!(aux_reasoning_level(&json!({})), "");
    }

    #[test]
    fn anthropic_budget_lifts_max_tokens() {
        let injection = ReasoningInjection {
            level: "high".to_string(),
            fields: json!({ "thinking": { "type": "enabled", "budget_tokens": 16000 } })
                .as_object()
                .unwrap()
                .clone(),
            warnings: Vec::new(),
        };
        // maxOutput 未配置（缺省 64K）远大于预算 → 不抬升
        assert_eq!(anthropic_max_tokens_with_budget(64_000, &injection), 64_000);
        // 显式配置偏小时抬到预算 + 1024
        assert_eq!(anthropic_max_tokens_with_budget(4096, &injection), 17024);
    }
}
