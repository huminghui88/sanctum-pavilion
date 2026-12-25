//! 推理强度（思考档位）核心：统一推理参数映射的注入决策。
//!
//! 设计（对标 ZCode 的 Model Option Map 思想，简化为「档位 + 一份模板」）：
//! - 档位是模型声明的字符串数组（reasoningLevels，从低到高），名称只是语义标签，
//!   同时是映射模板里 `{{level}}` 的替换值（档位名即参数值）；
//! - 统一推理参数映射（reasoningMapping）是一份请求体 JSON 模板，所有档位共用，
//!   解析后按顶层字段合并进请求体（同名字段覆盖）；
//! - 「无思考」档（disabled / off / none / nothink / 无思考 / 关闭 / 无）不注入，
//!   由模型走默认行为（统一映射无法按档改字段，需要关断请在端点侧设置）。
//! 注入决策供流式对话（net.rs）与非流式辅助调用共用。

use serde_json::{Map, Value};

/// 「无思考」语义档位判定（与前端口径一致）：该档不注入任何推理参数。
pub fn is_no_think_level(level: &str) -> bool {
    let trimmed = level.trim();
    let lowered = trimmed.to_lowercase();
    matches!(lowered.as_str(), "disabled" | "off" | "none" | "nothink")
        || matches!(trimmed, "无思考" | "关闭" | "无")
}

/// 渲染统一映射 JSON 原文：{{level}} 占位符替换 + 解析为顶层对象。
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

/// 计算推理注入体。
///
/// 规则：
/// 1. 映射为空 → 不注入；
/// 2. 「无思考」档 → 不注入（走端点默认行为）；
/// 3. 其余档位 → 渲染 `{{level}}` 后解析为 JSON 对象，顶层字段合并进请求体。
///
/// 解析失败只记 warning，不注入——不静默当成空映射，便于用户从日志定位配置错误。
pub fn build_injection(level: &str, mapping: &str) -> ReasoningInjection {
    let mut warnings: Vec<String> = Vec::new();
    if mapping.trim().is_empty() || is_no_think_level(level) {
        return ReasoningInjection {
            fields: Map::new(),
            warnings,
        };
    }
    match render_mapping_json(mapping, level) {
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

    #[test]
    fn template_renders_level_placeholder() {
        let mapping = r#"{"thinking":{"type":"enabled"},"reasoning_effort":"{{level}}"}"#;
        let low = build_injection("low", mapping);
        assert_eq!(low.fields.get("reasoning_effort").unwrap(), "low");
        assert_eq!(
            low.fields.get("thinking").unwrap(),
            &json!({ "type": "enabled" })
        );
        assert!(low.warnings.is_empty());
    }

    #[test]
    fn mapping_without_placeholder_is_injected_as_is() {
        // Claude 4.6 手动预算：一份固定预算模板，所有档位共用
        let mapping = r#"{"thinking":{"type":"enabled","budget_tokens":8192}}"#;
        let high = build_injection("high", mapping);
        assert_eq!(
            high.fields.get("thinking").unwrap(),
            &json!({ "type": "enabled", "budget_tokens": 8192 })
        );
    }

    #[test]
    fn no_think_levels_skip_injection() {
        let mapping = r#"{"reasoning_effort":"{{level}}"}"#;
        for level in ["disabled", "off", "none", "nothink", "无思考", "关闭", "无"] {
            let got = build_injection(level, mapping);
            assert!(got.fields.is_empty(), "{level} 档不应注入");
            assert!(got.warnings.is_empty());
        }
    }

    #[test]
    fn empty_mapping_skips_injection() {
        let got = build_injection("low", "  ");
        assert!(got.fields.is_empty());
        assert!(got.warnings.is_empty());
    }

    #[test]
    fn broken_mapping_json_yields_warning_and_no_fields() {
        let got = build_injection("high", "{ not json");
        assert!(got.fields.is_empty());
        assert_eq!(got.warnings.len(), 1);
    }

    #[test]
    fn level_name_can_render_boolean_parameter() {
        // Qwen 云端：档位名即布尔字面量（false / true）
        let mapping = r#"{"enable_thinking": {{level}}}"#;
        let off = build_injection("false", mapping);
        assert_eq!(off.fields.get("enable_thinking").unwrap(), &json!(false));
        let on = build_injection("true", mapping);
        assert_eq!(on.fields.get("enable_thinking").unwrap(), &json!(true));
    }

    #[test]
    fn non_object_mapping_is_rejected() {
        // 顶层数组 / 标量不是请求体字段集合
        let got = build_injection("low", r#"[1,2,3]"#);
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
        // maxOutput 未配置（缺省 64K）远大于预算 → 不抬升
        assert_eq!(anthropic_max_tokens_with_budget(64_000, &injection), 64_000);
        // 显式配置偏小时抬到预算 + 1024
        assert_eq!(anthropic_max_tokens_with_budget(4096, &injection), 17024);
    }
}
