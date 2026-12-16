//! 推理强度（思考档位）核心：档位名称归一 + 每档独立映射的注入决策。
//!
//! 设计（对标 ZCode 的 Model Option Map 思想，简化为「档位 → JSON 映射」）：
//! - 档位是模型声明的字符串数组（reasoningLevels，从低到高），名称只是语义标签；
//! - 每个档位可有一条独立映射（reasoningLevelMappings：档位 → 请求体 JSON 原文，
//!   支持 {{level}} 占位符），由「思考配置」预设生成或用户手写——GLM/Qwen/DeepSeek
//!   等「思考默认开启」的模型靠 disabled 档的显式映射（如 `thinking.type: disabled`、
//!   `enable_thinking: false`）才能真正关闭思考；档位名判空不再是不注入的唯一依据；
//! - 单一映射模板（reasoningMapping）保留为兼容回退：mappings 缺该档时按旧口径
//!   渲染（{{level}} 替换、关闭档不注入）。
//! 注入决策供流式对话（net.rs）与非流式辅助调用共用。

use serde_json::{Map, Value};

/// 「无思考」语义档位判定（与前端口径一致）：仅用于旧口径（单一映射模板）下
/// 的「关闭档不注入」判定；独立映射存在时以映射为准。
pub fn is_no_think_level(level: &str) -> bool {
    let trimmed = level.trim();
    let lowered = trimmed.to_lowercase();
    matches!(lowered.as_str(), "disabled" | "off" | "none" | "nothink")
        || matches!(trimmed, "无思考" | "关闭" | "无")
}

/// 档位键归一化（映射字典匹配用）：trim + 小写。
/// 各家端点的档位原文大小写不一（Gemini 的 HIGH、GLM 的 Max），归一后匹配
/// 避免预设键与 reasoningLevels 原文因大小写差异错配。
fn level_key(level: &str) -> String {
    level.trim().to_lowercase()
}

/// 渲染一段映射 JSON 原文：{{level}} 占位符替换 + 解析为顶层对象。
/// 解析失败返回 None（调用方记录诊断，不静默当成空映射）。
fn render_mapping_json(mapping: &str, level: &str) -> Option<Map<String, Value>> {
    let rendered = if mapping.contains("{{level}}") {
        mapping.replace("{{level}}", level)
    } else {
        mapping.to_string()
    };
    match serde_json::from_str::<Value>(&rendered) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

/// 一次推理注入决策：请求体顶层要合并的字段 + 诊断信息
pub struct ReasoningInjection {
    /// 注入请求体顶层的字段（空 = 不注入任何推理参数）
    pub fields: Map<String, Value>,
    /// 诊断信息（映射解析失败等；请求侧仅记录，不阻断）
    pub warnings: Vec<String>,
}

/// 从模型配置中取出档位映射字典（reasoningLevelMappings：档位 → JSON 原文）。
/// 非 Object 或值为非字符串的条目忽略。
pub fn level_mappings_of(model: &Value) -> Map<String, Value> {
    let mut map = Map::new();
    if let Some(Value::Object(entries)) = model.get("reasoningLevelMappings") {
        for (key, value) in entries {
            if let Some(raw) = value.as_str() {
                map.insert(key.clone(), Value::String(raw.to_string()));
            }
        }
    }
    map
}

/// 计算推理注入体。
///
/// 匹配顺序（首个生效）：
/// 1. `level_mappings` 有该档（归一化匹配）→ 渲染该档映射（关闭档也能显式注入关断字段）；
/// 2. `fallback_mapping` 非空且非关闭档 → 渲染单一模板（旧口径：{{level}} 替换）；
/// 3. 其余情况不注入。
///
/// `levels` 为该模型声明的 reasoningLevels（原文档位）：档位原文与映射键都经
/// 归一化匹配；档位不在 levels 里不拒绝（用户自定义档位仍按同规则渲染），
/// 与「档位非法报错」的严格校验相比，这里选择宽容——端点会报出具体参数错误。
pub fn build_injection(
    level: &str,
    levels: &[String],
    level_mappings: &Map<String, Value>,
    fallback_mapping: &str,
) -> ReasoningInjection {
    let _ = levels; // 预留：后续可做「档位不在声明集合」的警告
    let mut warnings: Vec<String> = Vec::new();
    let key = level_key(level);

    // 1) 每档独立映射（归一化键匹配）
    if !key.is_empty() && !level_mappings.is_empty() {
        let matched = level_mappings
            .iter()
            .find(|(k, _)| level_key(k) == key)
            .map(|(_, v)| v.as_str().unwrap_or(""));
        if let Some(raw) = matched {
            if !raw.trim().is_empty() {
                return match render_mapping_json(raw, level) {
                    Some(fields) => ReasoningInjection { fields, warnings },
                    None => {
                        warnings.push(format!("档位「{level}」的映射 JSON 解析失败，已跳过注入"));
                        ReasoningInjection {
                            fields: Map::new(),
                            warnings,
                        }
                    }
                };
            }
        }
    }

    // 2) 旧口径：单一映射模板，关闭档不注入
    if !fallback_mapping.trim().is_empty() && !is_no_think_level(level) {
        return match render_mapping_json(fallback_mapping, level) {
            Some(fields) => ReasoningInjection { fields, warnings },
            None => {
                warnings.push(format!(
                    "推理参数映射 JSON 解析失败（档位「{level}」），已跳过注入"
                ));
                ReasoningInjection {
                    fields: Map::new(),
                    warnings,
                }
            }
        };
    }

    ReasoningInjection {
        fields: Map::new(),
        warnings,
    }
}

/// Anthropic 协议的 max_tokens 兜底：手动扩展思考的 budget_tokens 必须
/// 严格小于 max_tokens（Anthropic 硬约束），映射给了大预算而 maxOutput
/// 未显式配置或偏小时，把 max_tokens 抬到 budget + 1024，避免必 400。
/// 返回调整后的 max_tokens。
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

    fn mappings(entries: &[(&str, &str)]) -> Map<String, Value> {
        let mut map = Map::new();
        for (key, value) in entries {
            map.insert((*key).to_string(), Value::String((*value).to_string()));
        }
        map
    }

    #[test]
    fn per_level_mapping_wins_including_disabled() {
        // GLM 动态思考：disabled 档有显式关断映射 → 必须注入（思考默认开启的模型
        // 靠「不注入」是关不掉的——旧口径缺陷，本测试守护修复行为）
        let map = mappings(&[
            ("disabled", r#"{"thinking":{"type":"disabled"}}"#),
            ("low", r#"{"thinking":{"type":"enabled"},"reasoning_effort":"{{level}}"}"#),
        ]);
        let off = build_injection("disabled", &[], &map, "");
        assert_eq!(
            off.fields.get("thinking").unwrap(),
            &json!({ "type": "disabled" })
        );
        let low = build_injection("low", &[], &map, "");
        assert_eq!(low.fields.get("reasoning_effort").unwrap(), "low");
        assert_eq!(
            low.fields.get("thinking").unwrap(),
            &json!({ "type": "enabled" })
        );
    }

    #[test]
    fn mapping_key_matches_case_insensitively() {
        // Gemini thinkingLevel 原文大写（HIGH），预设键小写 → 归一匹配
        let map = mappings(&[("high", r#"{"generationConfig":{"thinkingConfig":{"thinkingLevel":"HIGH"}}}"#)]);
        let got = build_injection("HIGH", &[], &map, "");
        assert_eq!(
            got.fields
                .get("generationConfig")
                .unwrap()
                .get("thinkingConfig")
                .unwrap()
                .get("thinkingLevel")
                .unwrap(),
            "HIGH"
        );
    }

    #[test]
    fn fallback_used_only_for_non_disabled_levels() {
        // 只有单一模板时：关闭档不注入（旧口径），普通档 {{level}} 替换
        let got = build_injection(
            "low",
            &[],
            &Map::new(),
            r#"{"reasoning_effort":"{{level}}"}"#,
        );
        assert_eq!(got.fields.get("reasoning_effort").unwrap(), "low");
        for level in ["disabled", "off", "none", "无思考", "关闭"] {
            let got = build_injection(level, &[], &Map::new(), r#"{"reasoning_effort":"{{level}}"}"#);
            assert!(got.fields.is_empty(), "{level} 档不应注入");
        }
    }

    #[test]
    fn per_level_mapping_takes_priority_over_fallback() {
        let map = mappings(&[("medium", r#"{"reasoning_effort":"medium"}"#)]);
        let got = build_injection(
            "medium",
            &[],
            &map,
            r#"{"reasoning_effort":"{{level}}"}"#,
        );
        assert_eq!(got.fields.get("reasoning_effort").unwrap(), "medium");
    }

    #[test]
    fn broken_mapping_json_yields_warning_and_no_fields() {
        let map = mappings(&[("high", "{ not json")]);
        let got = build_injection("high", &[], &map, "");
        assert!(got.fields.is_empty());
        assert_eq!(got.warnings.len(), 1);
    }

    #[test]
    fn no_think_word_list_covers_chinese_and_nothink() {
        assert!(is_no_think_level("Disabled"));
        assert!(is_no_think_level(" nothink "));
        assert!(!is_no_think_level("minimal"));
        assert!(!is_no_think_level("max"));
    }

    #[test]
    fn anthropic_budget_lifts_max_tokens() {
        let injection = ReasoningInjection {
            fields: json!({ "thinking": { "type": "enabled", "budget_tokens": 16000 } })
                .as_object()
                .unwrap()
                .clone(),
            warnings: Vec::new(),
        };
        // maxOutput 未配置（4096 兜底）小于预算 → 抬到预算 + 1024
        assert_eq!(anthropic_max_tokens_with_budget(4096, &injection), 17024);
        // 已配置更大 max_tokens 时不回退
        assert_eq!(anthropic_max_tokens_with_budget(32000, &injection), 32000);
    }

    #[test]
    fn level_mappings_of_reads_model_config() {
        let model = json!({
            "reasoningLevelMappings": {
                "disabled": "{}",
                "high": 123 // 非字符串条目忽略
            }
        });
        let map = level_mappings_of(&model);
        assert_eq!(map.len(), 1);
        assert_eq!(map.get("disabled").unwrap(), "{}");
    }
}
