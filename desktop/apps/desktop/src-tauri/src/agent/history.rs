//! 轮内消息历史 → 双协议线上格式的纯投影。
//!
//! 形状对齐 ZCode 的 wire 断言（fake-provider-wire / bash-tool-result-wire 测试）：
//! - OpenAI 兼容：assistant 回放 `{role:"assistant", content: 文本|null, tool_calls:[...]}`，
//!   每个工具结果一条 `{role:"tool", tool_call_id, content}`（不带 name 字段）；
//! - Anthropic：assistant 的 tool_use 块排在 content 末尾，思考块带 signature 回放，
//!   连续工具结果折叠进同一条 user 消息（`tool_result` 块 + 紧随的 text 块）；
//! - 中途的 system 消息（压缩摘要）归并进 system 字符串。
//!
//! 投影是纯函数：每次请求从同一份历史重建，历史本身永远保持 provider 无关形态。

use serde_json::{json, Value};

use crate::net::{ModelMessage, ToolSpec};

/// 分离 system 消息（前置 prompt + 中途压缩摘要合并；返回剩余非 system 消息）
pub fn split_system(messages: &[ModelMessage]) -> (String, Vec<ModelMessage>) {
    let mut system_parts: Vec<String> = Vec::new();
    let mut rest = Vec::new();
    for message in messages {
        match message {
            ModelMessage::System { content } if !content.trim().is_empty() => {
                system_parts.push(content.clone());
            }
            other => rest.push(other.clone()),
        }
    }
    (system_parts.join("\n\n"), rest)
}

/* ============ OpenAI 兼容（chat/completions） ============ */

/// 工具契约 → `tools` 字段
pub fn project_tools_openai(tools: &[ToolSpec]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            json!({
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.input_schema,
                },
            })
        })
        .collect()
}

/// 消息历史 → `messages` 字段（system 已由调用方合并进 system 字符串）
pub fn project_messages_openai(messages: &[ModelMessage]) -> Vec<Value> {
    let mut out = Vec::new();
    for message in messages {
        match message {
            ModelMessage::System { .. } => {}
            ModelMessage::User { content } => {
                out.push(json!({ "role": "user", "content": content }));
            }
            ModelMessage::Assistant { text, thinking: _, tool_calls } => {
                if text.as_deref().map(str::trim).unwrap_or("").is_empty() && tool_calls.is_empty() {
                    continue;
                }
                let content = text
                    .as_deref()
                    .filter(|t| !t.trim().is_empty())
                    .map(Value::from)
                    .unwrap_or(Value::Null);
                let calls: Vec<Value> = tool_calls
                    .iter()
                    .map(|call| {
                        json!({
                            "id": call.id,
                            "type": "function",
                            "function": {
                                "name": call.name,
                                "arguments": serde_json::to_string(&call.arguments)
                                    .unwrap_or_else(|_| "{}".to_string()),
                            },
                        })
                    })
                    .collect();
                out.push(json!({ "role": "assistant", "content": content, "tool_calls": calls }));
            }
            ModelMessage::Tool { tool_call_id, content, .. } => {
                // 每个结果单独一条 tool 消息、按调用顺序排列（OpenAI 无 is_error 字段，
                // 失败语义由内容承载：<tool_use_error> 包裹或拒绝文案）
                out.push(json!({
                    "role": "tool",
                    "tool_call_id": tool_call_id,
                    "content": content,
                }));
            }
        }
    }
    out
}

/* ============ Anthropic（messages） ============ */

/// 工具契约 → `tools` 字段
pub fn project_tools_anthropic(tools: &[ToolSpec]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            json!({
                "name": tool.name,
                "description": tool.description,
                "input_schema": tool.input_schema,
            })
        })
        .collect()
}

/// 消息历史 → `messages` 字段。
/// 规则（对齐 ZCode assistant-block-order）：
/// - assistant：思考块（带签名）+ 文本块在前，tool_use 块整体后移到末尾；
/// - 连续 tool 结果折叠进同一条 user 消息；紧随其后的 user 文本并入同一消息；
/// - 空白 assistant（无思考/文本/工具）整条跳过。
pub fn project_messages_anthropic(messages: &[ModelMessage]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut index = 0usize;
    while index < messages.len() {
        match &messages[index] {
            ModelMessage::System { .. } => {
                index += 1;
            }
            ModelMessage::User { content } => {
                out.push(json!({ "role": "user", "content": content }));
                index += 1;
            }
            ModelMessage::Assistant { text, thinking, tool_calls } => {
                let mut blocks: Vec<Value> = Vec::new();
                if let Some(block) = thinking {
                    if !block.text.trim().is_empty() {
                        blocks.push(json!({
                            "type": "thinking",
                            "thinking": block.text,
                            "signature": block.signature.clone().unwrap_or_default(),
                        }));
                    }
                }
                if let Some(body) = text.as_deref().filter(|t| !t.trim().is_empty()) {
                    blocks.push(json!({ "type": "text", "text": body }));
                }
                for call in tool_calls {
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": call.id,
                        "name": call.name,
                        "input": call.arguments,
                    }));
                }
                if !blocks.is_empty() {
                    out.push(json!({ "role": "assistant", "content": blocks }));
                }
                index += 1;
            }
            ModelMessage::Tool { .. } => {
                // 折叠连续 tool 结果（+ 紧随的 user 文本）进一条 user 消息
                let mut result_blocks: Vec<Value> = Vec::new();
                while let Some(ModelMessage::Tool { tool_call_id, content, is_error }) =
                    messages.get(index)
                {
                    let mut block = json!({
                        "type": "tool_result",
                        "tool_use_id": tool_call_id,
                        "content": content,
                    });
                    if *is_error {
                        block["is_error"] = json!(true);
                    }
                    result_blocks.push(block);
                    index += 1;
                }
                // 紧随的连续 user 文本全部并入同一消息（提醒折叠语义；
                // B-04 同一工具批次后可能排队多条 guide，也在这里一次折叠）
                while let Some(ModelMessage::User { content }) = messages.get(index) {
                    result_blocks.push(json!({ "type": "text", "text": content }));
                    index += 1;
                }
                out.push(json!({ "role": "user", "content": result_blocks }));
            }
        }
    }
    out
}

/* ============ 思考块处理 ============ */

/// 历史中是否存在思考块（签名被 400 拒绝时判断是否可重试）
pub fn has_thinking_blocks(messages: &[ModelMessage]) -> bool {
    messages.iter().any(
        |message| matches!(message, ModelMessage::Assistant { thinking: Some(_), .. }),
    )
}

/// 去掉全部思考块（签名被拒后的重试请求副本；只改投影输入，不动历史）
pub fn strip_thinking_blocks(messages: &[ModelMessage]) -> Vec<ModelMessage> {
    messages
        .iter()
        .map(|message| match message {
            ModelMessage::Assistant { text, tool_calls, .. } => ModelMessage::Assistant {
                text: text.clone(),
                thinking: None,
                tool_calls: tool_calls.clone(),
            },
            other => other.clone(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(id: &str, name: &str, args: Value) -> crate::net::ToolCall {
        crate::net::ToolCall { id: id.into(), name: name.into(), arguments: args }
    }

    #[test]
    fn openai_projection_wire_shape() {
        let messages = vec![
            ModelMessage::User { content: "做个主页".into() },
            ModelMessage::Assistant {
                text: Some("好的，我来创建文件".into()),
                thinking: None,
                tool_calls: vec![call("call-1", "write_file", json!({"path":"index.html"}))],
            },
            ModelMessage::Tool {
                tool_call_id: "call-1".into(),
                content: "已新建文件：index.html".into(),
                is_error: false,
            },
        ];
        let wire = project_messages_openai(&messages);
        assert_eq!(
            wire,
            vec![
                json!({ "role": "user", "content": "做个主页" }),
                json!({
                    "role": "assistant",
                    "content": "好的，我来创建文件",
                    "tool_calls": [{
                        "id": "call-1",
                        "type": "function",
                        "function": { "name": "write_file", "arguments": "{\"path\":\"index.html\"}" },
                    }],
                }),
                json!({ "role": "tool", "tool_call_id": "call-1", "content": "已新建文件：index.html" }),
            ]
        );
    }

    #[test]
    fn openai_empty_assistant_content_is_null() {
        let messages = vec![ModelMessage::Assistant {
            text: None,
            thinking: None,
            tool_calls: vec![call("c1", "list_files", json!({}))],
        }];
        let wire = project_messages_openai(&messages);
        assert_eq!(wire[0]["content"], Value::Null);
        assert_eq!(wire[0]["tool_calls"][0]["function"]["arguments"], "{}");
    }

    #[test]
    fn openai_drops_blank_assistant_without_calls() {
        let messages = vec![ModelMessage::Assistant {
            text: Some("  ".into()),
            thinking: None,
            tool_calls: vec![],
        }];
        assert!(project_messages_openai(&messages).is_empty());
    }

    #[test]
    fn openai_tools_wire_shape() {
        let tools = vec![ToolSpec {
            name: "read_file".into(),
            description: "读取文件".into(),
            input_schema: json!({"type":"object","properties":{"path":{"type":"string"}}}),
        }];
        assert_eq!(
            project_tools_openai(&tools),
            vec![json!({
                "type": "function",
                "function": {
                    "name": "read_file",
                    "description": "读取文件",
                    "parameters": {"type":"object","properties":{"path":{"type":"string"}}},
                },
            })]
        );
    }

    #[test]
    fn anthropic_projection_folds_tool_results() {
        let messages = vec![
            ModelMessage::User { content: "做个主页".into() },
            ModelMessage::Assistant {
                text: None,
                thinking: Some(crate::net::ThinkingBlock {
                    text: "先建文件".into(),
                    signature: Some("sig-1".into()),
                }),
                tool_calls: vec![
                    call("call-1", "write_file", json!({"path":"a.html"})),
                    call("call-2", "write_file", json!({"path":"b.html"})),
                ],
            },
            ModelMessage::Tool {
                tool_call_id: "call-1".into(),
                content: "已新建文件：a.html".into(),
                is_error: false,
            },
            ModelMessage::Tool {
                tool_call_id: "call-2".into(),
                content: "<tool_use_error>路径非法</tool_use_error>".into(),
                is_error: true,
            },
            ModelMessage::User { content: "继续".into() },
        ];
        let wire = project_messages_anthropic(&messages);
        assert_eq!(wire.len(), 3, "tool 结果 + 紧随 user 文本折叠进一条消息：{wire:?}");
        // assistant：思考块在前（带签名），tool_use 排在末尾
        let assistant = &wire[1];
        assert_eq!(assistant["content"][0]["type"], "thinking");
        assert_eq!(assistant["content"][0]["signature"], "sig-1");
        assert_eq!(assistant["content"][1]["type"], "tool_use");
        assert_eq!(assistant["content"][2]["type"], "tool_use");
        assert_eq!(assistant["content"][2]["id"], "call-2");
        // 折叠消息：两个 tool_result + text
        let folded = &wire[2];
        assert_eq!(folded["role"], "user");
        assert_eq!(folded["content"].as_array().unwrap().len(), 3);
        assert_eq!(folded["content"][0]["type"], "tool_result");
        assert_eq!(folded["content"][0]["tool_use_id"], "call-1");
        // 成功结果不带 is_error；失败结果带 is_error: true
        assert!(folded["content"][0].get("is_error").is_none());
        assert_eq!(folded["content"][1]["is_error"], json!(true));
        assert_eq!(folded["content"][2]["type"], "text");
        assert_eq!(folded["content"][2]["text"], "继续");
    }

    /// B-04：同一工具批次后连续注入的多条 guide（user 消息）在 Anthropic 侧
    /// 全部折叠进 tool_result 所属的 user 消息；OpenAI 兼容侧保持独立 user 消息。
    #[test]
    fn guide_after_tool_batch_projection() {
        let messages = vec![
            ModelMessage::Assistant {
                text: None,
                thinking: None,
                tool_calls: vec![call("call-1", "read_file", json!({"path":"a.ts"}))],
            },
            ModelMessage::Tool {
                tool_call_id: "call-1".into(),
                content: "文件内容".into(),
                is_error: false,
            },
            ModelMessage::User { content: "用户追加一".into() },
            ModelMessage::User { content: "用户追加二".into() },
        ];
        let anthropic = project_messages_anthropic(&messages);
        assert_eq!(anthropic.len(), 2, "tool 结果 + 全部 guide 合并为一条 user 消息：{anthropic:?}");
        let folded = &anthropic[1];
        let blocks = folded["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 3);
        assert_eq!(blocks[0]["type"], "tool_result");
        assert_eq!(blocks[1], json!({"type":"text","text":"用户追加一"}));
        assert_eq!(blocks[2], json!({"type":"text","text":"用户追加二"}));

        let openai = project_messages_openai(&messages);
        assert_eq!(openai.len(), 4);
        assert_eq!(openai[2], json!({"role":"user","content":"用户追加一"}));
        assert_eq!(openai[3], json!({"role":"user","content":"用户追加二"}));
    }

    #[test]
    fn anthropic_tools_wire_shape() {
        let tools = vec![ToolSpec {
            name: "kb_search".into(),
            description: "检索知识库".into(),
            input_schema: json!({"type":"object"}),
        }];
        assert_eq!(
            project_tools_anthropic(&tools),
            vec![json!({
                "name": "kb_search",
                "description": "检索知识库",
                "input_schema": {"type":"object"},
            })]
        );
    }

    #[test]
    fn split_system_merges_and_filters() {
        let messages = vec![
            ModelMessage::System { content: "压缩摘要".into() },
            ModelMessage::User { content: "你好".into() },
        ];
        let (system, rest) = split_system(&messages);
        assert_eq!(system, "压缩摘要");
        assert_eq!(rest.len(), 1);
    }

    #[test]
    fn strip_thinking_keeps_text_and_calls() {
        let messages = vec![ModelMessage::Assistant {
            text: Some("正文".into()),
            thinking: Some(crate::net::ThinkingBlock { text: "思考".into(), signature: Some("s".into()) }),
            tool_calls: vec![call("c", "t", json!({}))],
        }];
        assert!(has_thinking_blocks(&messages));
        let stripped = strip_thinking_blocks(&messages);
        assert!(!has_thinking_blocks(&stripped));
        match &stripped[0] {
            ModelMessage::Assistant { text, thinking, tool_calls } => {
                assert_eq!(text.as_deref(), Some("正文"));
                assert!(thinking.is_none());
                assert_eq!(tool_calls.len(), 1);
            }
            _ => panic!("应为 assistant"),
        }
    }
}
