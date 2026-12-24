//! 上下文构成分解（B-20，对标 ZCode `context-composition/classifier.ts`）。
//!
//! 后端是唯一同时看得见「系统提示词 + 工具 schema + 完整工具往返历史」的位置；
//! 每个模型步按**真实请求**做一次字符估算，随 `TurnUsage` 回传前端。前端只做
//! 占比与折算展示，不再自行猜测工具面大小。
//!
//! 归类口径（6 类，按方寸阁现有注入结构拆分）：
//! - `system`：系统提示词全文（身份 / 工作方式 / 交付契约 / 执行指令等）；
//! - `skills`：`load_skill` 工具结果（SKILL.md 全文；系统提示词里的技能清单独
//!   计入 system，避免与技能目录重复）；
//! - `tool_schema`：内置工具 schema（name + description + inputSchema 的 JSON）；
//! - `mcp_schema`：`mcp__` 命名空间的外部工具 schema；
//! - `messages`：用户 / 助手正文、工具入参、其余工具结果与压缩摘要；
//! - `kb`：`kb_search` / `kb_list` 工具结果（检索命中注入的正文）。
//!
//! 与 ZCode 的差异：ZCode 的线格式只有 chars（占比按字符）；这里同时给出
//! `tokens`（沿用 `net::estimate_tokens` 的字符系数），前端按占比折算到真实
//! 用量，保证各项之和 = 环上的已用值。

use std::collections::HashMap;

use serde::Serialize;

use crate::net::{estimate_tokens, ModelMessage, ToolSpec};

/// 系统提示词
pub const SOURCE_SYSTEM: &str = "system";
/// 已装载技能全文
pub const SOURCE_SKILLS: &str = "skills";
/// 内置工具 schema
pub const SOURCE_TOOL_SCHEMA: &str = "tool_schema";
/// MCP 外部工具 schema
pub const SOURCE_MCP_SCHEMA: &str = "mcp_schema";
/// 对话消息与工具往返
pub const SOURCE_MESSAGES: &str = "messages";
/// 知识库检索注入
pub const SOURCE_KB: &str = "kb";

/// 固定顺序（前端图例与配色按此稳定排列）
pub const SOURCES: [&str; 6] = [
    SOURCE_SYSTEM,
    SOURCE_SKILLS,
    SOURCE_TOOL_SCHEMA,
    SOURCE_MCP_SCHEMA,
    SOURCE_MESSAGES,
    SOURCE_KB,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdownItem {
    /// 类别 id（见 [`SOURCES`]）
    pub source: &'static str,
    /// 该类文本的字符数（Unicode 标量）
    pub chars: i64,
    /// 该类文本的估算 tokens
    pub tokens: i64,
}

#[derive(Default)]
struct Accumulator {
    chars: [i64; 6],
    tokens: [i64; 6],
}

impl Accumulator {
    fn index(source: &str) -> Option<usize> {
        SOURCES.iter().position(|item| *item == source)
    }

    fn add(&mut self, source: &str, text: &str) {
        let Some(index) = Self::index(source) else {
            return;
        };
        self.chars[index] += text.chars().count() as i64;
        self.tokens[index] += estimate_tokens(text);
    }

    fn finish(self) -> Vec<ContextBreakdownItem> {
        SOURCES
            .iter()
            .enumerate()
            .map(|(index, source)| ContextBreakdownItem {
                source,
                chars: self.chars[index],
                tokens: self.tokens[index],
            })
            .collect()
    }
}

/// 工具 schema 的线上文本口径（name + description + inputSchema 的 JSON）。
fn schema_text(spec: &ToolSpec) -> String {
    serde_json::json!({
        "name": spec.name,
        "description": spec.description,
        "inputSchema": spec.input_schema,
    })
    .to_string()
}

/// 工具调用的文本口径（名字 + 规范化参数），与 `loop::message_text` 同构。
fn call_text(call: &crate::net::ToolCall) -> String {
    let mut out = String::new();
    out.push_str(&call.name);
    out.push_str(&call.arguments.to_string());
    out
}

/// 按「即将发给模型的请求」计算构成分解。
///
/// - `system_prompt`：本轮系统提示词（历史首条 System 即它，遍历时跳过以免重复）；
/// - `specs`：本步实际下发的工具面（内置 + MCP 已合并，按 `mcp__` 前缀拆分）；
/// - `history`：本步完整历史（含系统提示词、工具往返与压缩摘要）。
pub fn compute(
    system_prompt: &str,
    specs: &[ToolSpec],
    history: &[ModelMessage],
) -> Vec<ContextBreakdownItem> {
    let mut acc = Accumulator::default();
    acc.add(SOURCE_SYSTEM, system_prompt);

    for spec in specs {
        let source = if spec.name.starts_with("mcp__") {
            SOURCE_MCP_SCHEMA
        } else {
            SOURCE_TOOL_SCHEMA
        };
        acc.add(source, &schema_text(spec));
    }

    // tool_call_id → 工具名：Tool 结果按发起它的工具归因（技术 / 知识库注入）
    let mut tool_names: HashMap<&str, &str> = HashMap::new();
    for message in history {
        if let ModelMessage::Assistant { tool_calls, .. } = message {
            for call in tool_calls {
                tool_names.insert(call.id.as_str(), call.name.as_str());
            }
        }
    }

    for (index, message) in history.iter().enumerate() {
        match message {
            // B-08：轮首稳定段 / 动态段就是 system_prompt（已按全文计入）；
            // 历史首条 System（旧形态）同样跳过，避免重复计数
            ModelMessage::StableSystem { .. } | ModelMessage::DynamicSystem { .. } => continue,
            ModelMessage::System { content } => {
                // 首条 System 就是 system_prompt，已单独计入
                if index == 0 {
                    continue;
                }
                acc.add(SOURCE_MESSAGES, content);
            }
            ModelMessage::User { content } => acc.add(SOURCE_MESSAGES, content),
            ModelMessage::Assistant {
                text, tool_calls, ..
            } => {
                if let Some(text) = text {
                    acc.add(SOURCE_MESSAGES, text);
                }
                for call in tool_calls {
                    acc.add(SOURCE_MESSAGES, &call_text(call));
                }
            }
            ModelMessage::Tool {
                tool_call_id,
                content,
                ..
            } => {
                let source = match tool_names.get(tool_call_id.as_str()).copied() {
                    Some("load_skill") => SOURCE_SKILLS,
                    Some("kb_search") | Some("kb_list") => SOURCE_KB,
                    _ => SOURCE_MESSAGES,
                };
                acc.add(source, content);
            }
        }
    }

    acc.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::net::ToolCall;
    use serde_json::json;

    fn spec(name: &str, description: &str) -> ToolSpec {
        ToolSpec {
            name: name.to_string(),
            description: description.to_string(),
            input_schema: json!({ "type": "object", "properties": {} }),
        }
    }

    fn item(items: &[ContextBreakdownItem], source: &str) -> ContextBreakdownItem {
        items
            .iter()
            .find(|item| item.source == source)
            .cloned()
            .unwrap_or_else(|| panic!("缺少分类 {source}"))
    }

    #[test]
    fn emits_all_six_sources_even_when_empty() {
        let items = compute("", &[], &[]);
        assert_eq!(items.len(), 6);
        let sources: Vec<&str> = items.iter().map(|item| item.source).collect();
        assert_eq!(sources, SOURCES.to_vec());
        assert!(items.iter().all(|item| item.chars == 0 && item.tokens == 0));
    }

    #[test]
    fn system_prompt_is_not_double_counted_from_history_head() {
        let system = "你是方寸阁助手。".repeat(10);
        let history = vec![ModelMessage::System {
            content: system.clone(),
        }];
        let items = compute(&system, &[], &history);
        let system_item = item(&items, SOURCE_SYSTEM);
        assert_eq!(system_item.tokens, estimate_tokens(&system));
        assert_eq!(item(&items, SOURCE_MESSAGES).tokens, 0);
    }

    #[test]
    fn splits_mcp_and_builtin_schemas() {
        let specs = vec![
            spec("read_file", "读取文件"),
            spec("mcp__fs__read_file", "外部文件系统读取"),
        ];
        let items = compute("", &specs, &[]);
        assert!(item(&items, SOURCE_TOOL_SCHEMA).tokens > 0);
        assert!(item(&items, SOURCE_MCP_SCHEMA).tokens > 0);
        // 两个 schema 之和等于逐项估算之和（不重不漏）
        let expected =
            estimate_tokens(&schema_text(&specs[0])) + estimate_tokens(&schema_text(&specs[1]));
        assert_eq!(
            item(&items, SOURCE_TOOL_SCHEMA).tokens + item(&items, SOURCE_MCP_SCHEMA).tokens,
            expected
        );
    }

    #[test]
    fn attributes_tool_results_by_tool_name() {
        let skill_body = "SKILL 正文".repeat(200);
        let kb_body = "知识库命中正文".repeat(200);
        let read_body = "普通工具结果".repeat(100);
        let history = vec![
            ModelMessage::System {
                content: "system".into(),
            },
            ModelMessage::User {
                content: "问题".into(),
            },
            ModelMessage::Assistant {
                text: Some("先查资料".into()),
                thinking: None,
                tool_calls: vec![
                    ToolCall {
                        id: "t-skill".into(),
                        name: "load_skill".into(),
                        arguments: json!({ "name": "demo" }),
                    },
                    ToolCall {
                        id: "t-kb".into(),
                        name: "kb_search".into(),
                        arguments: json!({ "query": "x" }),
                    },
                    ToolCall {
                        id: "t-read".into(),
                        name: "read_file".into(),
                        arguments: json!({ "path": "a.md" }),
                    },
                ],
            },
            ModelMessage::Tool {
                tool_call_id: "t-skill".into(),
                content: skill_body.clone(),
                is_error: false,
            },
            ModelMessage::Tool {
                tool_call_id: "t-kb".into(),
                content: kb_body.clone(),
                is_error: false,
            },
            ModelMessage::Tool {
                tool_call_id: "t-read".into(),
                content: read_body.clone(),
                is_error: false,
            },
            ModelMessage::Assistant {
                text: Some("答".into()),
                thinking: None,
                tool_calls: Vec::new(),
            },
        ];
        let items = compute("system", &[], &history);
        assert_eq!(
            item(&items, SOURCE_SKILLS).tokens,
            estimate_tokens(&skill_body)
        );
        assert_eq!(item(&items, SOURCE_KB).tokens, estimate_tokens(&kb_body));
        let messages = item(&items, SOURCE_MESSAGES).tokens;
        assert!(messages >= estimate_tokens(&read_body) + estimate_tokens("问题"));
        // messages 不应吞掉技能 / 知识库正文
        assert!(messages < estimate_tokens(&skill_body) + estimate_tokens(&kb_body));
    }

    #[test]
    fn compact_placeholder_keeps_attribution() {
        let placeholder = "[旧工具结果已清理] load_skill(demo)·原结果约 900 tokens";
        let history = vec![
            ModelMessage::System {
                content: "system".into(),
            },
            ModelMessage::Assistant {
                text: None,
                thinking: None,
                tool_calls: vec![ToolCall {
                    id: "t-skill".into(),
                    name: "load_skill".into(),
                    arguments: json!({ "name": "demo" }),
                }],
            },
            ModelMessage::Tool {
                tool_call_id: "t-skill".into(),
                content: placeholder.into(),
                is_error: false,
            },
        ];
        let items = compute("system", &[], &history);
        assert_eq!(
            item(&items, SOURCE_SKILLS).tokens,
            estimate_tokens(placeholder)
        );
        // 工具入参（assistant tool_calls）仍属于消息类，只有结果正文归技能
        let call_text = format!("load_skill{}", json!({ "name": "demo" }));
        assert_eq!(
            item(&items, SOURCE_MESSAGES).tokens,
            estimate_tokens(&call_text)
        );
    }

    #[test]
    fn stable_and_dynamic_system_are_not_double_counted() {
        let stable = "稳定段".repeat(50);
        let dynamic = "动态段".repeat(20);
        let system = format!("{stable}\n\n{dynamic}");
        let history = vec![
            ModelMessage::StableSystem {
                content: stable.clone(),
            },
            ModelMessage::DynamicSystem {
                content: dynamic.clone(),
            },
            ModelMessage::User {
                content: "问题".into(),
            },
        ];
        let items = compute(&system, &[], &history);
        assert_eq!(item(&items, SOURCE_SYSTEM).tokens, estimate_tokens(&system));
        assert_eq!(
            item(&items, SOURCE_MESSAGES).tokens,
            estimate_tokens("问题")
        );
    }

    #[test]
    fn compact_summary_system_message_counts_as_messages() {
        let history = vec![
            ModelMessage::System {
                content: "system".into(),
            },
            ModelMessage::System {
                content: "较早对话的摘要".into(),
            },
            ModelMessage::User {
                content: "继续".into(),
            },
        ];
        let items = compute("system", &[], &history);
        let messages = item(&items, SOURCE_MESSAGES).tokens;
        assert!(messages >= estimate_tokens("较早对话的摘要") + estimate_tokens("继续"));
    }

    #[test]
    fn wire_shape_is_camel_case() {
        let items = compute("系统", &[spec("read_file", "读")], &[]);
        let value = serde_json::to_value(&items).unwrap();
        assert_eq!(value[0]["source"], "system");
        assert!(value[0]["chars"].as_i64().unwrap() > 0);
        assert!(value[0]["tokens"].as_i64().unwrap() > 0);
    }
}
