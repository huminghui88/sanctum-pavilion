//! 轮内消息历史 → 双协议线上格式的纯投影。
//!
//! 形状对齐 ZCode 的 wire 断言（fake-provider-wire / bash-tool-result-wire 测试）：
//! - OpenAI 兼容：assistant 回放 `{role:"assistant", content: 文本|null, tool_calls:[...]}`，
//!   每个工具结果一条 `{role:"tool", tool_call_id, content}`（不带 name 字段）；
//! - Anthropic：assistant 的 tool_use 块排在 content 末尾，思考块带 signature 回放，
//!   连续工具结果折叠进同一条 user 消息（`tool_result` 块 + 紧随的 text 块）；
//! - 中途的 system 消息（压缩摘要）归并进 system 字符串。
//!
//! 缓存锚点（B-08，对标 ZCode `context/builder.ts` + `provider-request-messages.ts`）：
//! - system 拆稳定段 / 动态段 / 中途摘要：Anthropic 按 text 块发送，稳定段与动态段
//!   打 `ephemeral` 缓存断点；OpenAI 兼容按稳定段在前拼成单条字符串（前缀自然命中）；
//! - Anthropic 消息末尾打**滚动缓存断点**（最后一条非 system 消息的末尾块），
//!   下一轮 / 下一步复用整段前缀。
//!
//! 投影是纯函数：每次请求从同一份历史重建，历史本身永远保持 provider 无关形态。

use serde_json::{json, Value};

use crate::net::{ModelMessage, ToolSpec};

/// system 投影三部分（B-08）：稳定段 / 动态段 / 中途 system（压缩摘要等）
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SystemProjection {
    /// 稳定 system（跨轮字节一致；Anthropic 打缓存断点）
    pub stable: String,
    /// 动态 system（逐轮可变；Anthropic 打缓存断点）
    pub dynamic: String,
    /// 中途 system（压缩摘要；并入 system 尾部，不单独打缓存断点）
    pub mid: String,
}

impl SystemProjection {
    /// OpenAI 兼容：单条 system 字符串（稳定段在前，动态段 / 摘要追加在后，
    /// 供应商按前缀稳定性自然命中）。
    pub fn openai_text(&self) -> String {
        [&self.stable, &self.dynamic, &self.mid]
            .iter()
            .filter(|part| !part.trim().is_empty())
            .map(|part| part.as_str())
            .collect::<Vec<_>>()
            .join("\n\n")
    }

    /// Anthropic：system 数组。每段自带左边界（`\n\n`，对标 ZCode「每个后续
    /// block 自带左边界」），稳定 / 动态段带 `ephemeral` 缓存断点；中途摘要
    /// 不带断点（滚动断点已覆盖整段前缀，避免耗尽 4 个断点额度）。
    pub fn anthropic_blocks(&self) -> Vec<Value> {
        let mut blocks = Vec::new();
        if !self.stable.trim().is_empty() {
            blocks.push(json!({
                "type": "text",
                "text": self.stable,
                "cache_control": { "type": "ephemeral" },
            }));
        }
        if !self.dynamic.trim().is_empty() {
            blocks.push(json!({
                "type": "text",
                "text": format!("\n\n{}", self.dynamic),
                "cache_control": { "type": "ephemeral" },
            }));
        }
        if !self.mid.trim().is_empty() {
            blocks.push(json!({
                "type": "text",
                "text": format!("\n\n{}", self.mid),
            }));
        }
        blocks
    }

    pub fn is_empty(&self) -> bool {
        self.stable.trim().is_empty() && self.dynamic.trim().is_empty() && self.mid.trim().is_empty()
    }
}

/// 分离 system 消息（稳定段 / 动态段 / 中途摘要；返回剩余非 system 消息）
pub fn split_system(messages: &[ModelMessage]) -> (SystemProjection, Vec<ModelMessage>) {
    let mut parts = SystemProjection::default();
    let mut stable_parts: Vec<String> = Vec::new();
    let mut dynamic_parts: Vec<String> = Vec::new();
    let mut mid_parts: Vec<String> = Vec::new();
    let mut rest = Vec::new();
    for message in messages {
        match message {
            ModelMessage::StableSystem { content } if !content.trim().is_empty() => {
                stable_parts.push(content.clone());
            }
            ModelMessage::DynamicSystem { content } if !content.trim().is_empty() => {
                dynamic_parts.push(content.clone());
            }
            ModelMessage::System { content } if !content.trim().is_empty() => {
                mid_parts.push(content.clone());
            }
            ModelMessage::StableSystem { .. }
            | ModelMessage::DynamicSystem { .. }
            | ModelMessage::System { .. } => {}
            other => rest.push(other.clone()),
        }
    }
    parts.stable = stable_parts.join("\n\n");
    parts.dynamic = dynamic_parts.join("\n\n");
    parts.mid = mid_parts.join("\n\n");
    (parts, rest)
}

/// 给最后一条消息的末尾内容块打 `ephemeral` 缓存断点（Anthropic 滚动断点）。
/// 字符串 content 提升为 text 块数组；思考块不接受 `cache_control`（Anthropic
/// 仅支持 text / image / document / tool_use / tool_result），遇到时向前找
/// 最近一个可标记块；找不到可标记块则本请求不打断点。
pub fn apply_rolling_cache_breakpoint(messages: &mut [Value]) {
    let Some(last) = messages.last_mut() else {
        return;
    };
    match last.get_mut("content") {
        Some(Value::String(text)) => {
            let text = text.clone();
            last["content"] = json!([{
                "type": "text",
                "text": text,
                "cache_control": { "type": "ephemeral" },
            }]);
        }
        Some(Value::Array(blocks)) => {
            if let Some(block) = blocks
                .iter_mut()
                .rev()
                .find(|block| block.is_object() && cache_control_supported(block))
            {
                block["cache_control"] = json!({ "type": "ephemeral" });
            }
        }
        _ => {}
    }
}

/// Anthropic 允许 `cache_control` 的块类型（思考块 / 红思块不允许）
fn cache_control_supported(block: &Value) -> bool {
    !matches!(
        block.get("type").and_then(Value::as_str),
        Some("thinking") | Some("redacted_thinking")
    )
}

/* ============ 工具配对修复（严格端点兜底） ============ */

/// 工具结果缺失时的补位文案（明确告知模型该调用没有成功）
const MISSING_TOOL_RESULT_TEXT: &str =
    "<tool_use_error>工具未返回结果（执行被中断或历史缺失），请勿假设该调用已成功。</tool_use_error>";

/// 一条等待结果的工具调用（original_id 为空串 = 上游未提供 id）
struct PendingCall {
    original_id: String,
    effective_id: String,
    filled: bool,
}

fn flush_unfilled_calls(out: &mut Vec<ModelMessage>, pending: &mut Vec<PendingCall>) {
    for slot in pending.drain(..) {
        if !slot.filled {
            out.push(ModelMessage::Tool {
                tool_call_id: slot.effective_id,
                content: MISSING_TOOL_RESULT_TEXT.to_string(),
                is_error: true,
            });
        }
    }
}

/// 扫描历史是否违反工具配对约束（空 id / 孤立结果 / 缺失结果）
fn pairing_needs_repair(messages: &[ModelMessage]) -> bool {
    let mut pending: Vec<PendingCall> = Vec::new();
    for message in messages {
        match message {
            ModelMessage::Assistant { tool_calls, .. } => {
                if pending.iter().any(|slot| !slot.filled) {
                    return true;
                }
                if tool_calls.iter().any(|call| {
                    call.id.trim().is_empty() || call.name.trim().is_empty()
                }) {
                    return true;
                }
                // 同批重复 id 需要重命名（严格端点要求 id 唯一）
                let mut seen: Vec<&str> = Vec::new();
                for call in tool_calls {
                    if seen.contains(&call.id.as_str()) {
                        return true;
                    }
                    seen.push(call.id.as_str());
                }
                pending = tool_calls
                    .iter()
                    .map(|call| PendingCall {
                        original_id: call.id.clone(),
                        effective_id: call.id.clone(),
                        filled: false,
                    })
                    .collect();
            }
            ModelMessage::Tool { tool_call_id, .. } => {
                if tool_call_id.trim().is_empty() {
                    return true;
                }
                match pending.iter_mut().find(|slot| {
                    !slot.filled
                        && (slot.effective_id == *tool_call_id
                            || slot.original_id == *tool_call_id)
                }) {
                    Some(slot) => slot.filled = true,
                    None => return true,
                }
            }
            _ => {
                if pending.iter().any(|slot| !slot.filled) {
                    return true;
                }
                pending.clear();
            }
        }
    }
    pending.iter().any(|slot| !slot.filled)
}

fn repair_tool_pairing_owned(messages: &[ModelMessage]) -> Vec<ModelMessage> {
    let mut out: Vec<ModelMessage> = Vec::with_capacity(messages.len() + 4);
    let mut pending: Vec<PendingCall> = Vec::new();
    let mut synth_seq: usize = 0;
    for message in messages {
        match message {
            ModelMessage::Assistant { text, thinking, tool_calls } => {
                // 进入新的模型步前，上一步缺失的结果先补齐（tool 消息必须紧跟声明它的 assistant）
                flush_unfilled_calls(&mut out, &mut pending);
                let mut calls = tool_calls.clone();
                let existing: Vec<String> = calls
                    .iter()
                    .filter(|call| !call.id.trim().is_empty())
                    .map(|call| call.id.clone())
                    .collect();
                let mut used: Vec<String> = Vec::new();
                for index in 0..calls.len() {
                    let id = calls[index].id.clone();
                    if !id.trim().is_empty() && !used.contains(&id) {
                        used.push(id);
                    } else {
                        // 空 id / 同批重复 id：生成请求内唯一的兜底 id
                        loop {
                            synth_seq += 1;
                            let candidate = format!("call_synth_{synth_seq}");
                            if !existing.iter().any(|entry| entry == &candidate)
                                && !used.contains(&candidate)
                            {
                                calls[index].id = candidate.clone();
                                used.push(candidate);
                                break;
                            }
                        }
                    }
                    // 空函数名回放会被严格端点拒绝；未知工具执行层会给出明确错误
                    if calls[index].name.trim().is_empty() {
                        calls[index].name = "unknown_tool".to_string();
                    }
                }
                pending = calls
                    .iter()
                    .enumerate()
                    .map(|(index, call)| PendingCall {
                        original_id: tool_calls[index].id.clone(),
                        effective_id: call.id.clone(),
                        filled: false,
                    })
                    .collect();
                out.push(ModelMessage::Assistant {
                    text: text.clone(),
                    thinking: thinking.clone(),
                    tool_calls: calls,
                });
            }
            ModelMessage::Tool { tool_call_id, content, is_error } => {
                let slot_index = if tool_call_id.trim().is_empty() {
                    // 上游没给调用 id：按顺序关联到第一个同样缺 id 的待完成调用
                    pending
                        .iter()
                        .position(|slot| !slot.filled && slot.original_id.trim().is_empty())
                } else {
                    pending.iter().position(|slot| {
                        !slot.filled
                            && (slot.effective_id == *tool_call_id
                                || slot.original_id == *tool_call_id)
                    })
                };
                if let Some(index) = slot_index {
                    pending[index].filled = true;
                    out.push(ModelMessage::Tool {
                        tool_call_id: pending[index].effective_id.clone(),
                        content: content.clone(),
                        is_error: *is_error,
                    });
                }
                // 孤立 / 重复的工具结果直接丢弃：严格端点会因找不到声明的调用拒绝整条历史
            }
            other => {
                flush_unfilled_calls(&mut out, &mut pending);
                out.push(other.clone());
            }
        }
    }
    flush_unfilled_calls(&mut out, &mut pending);
    out
}

/// 历史 → 可安全投影的工具配对（健康历史零拷贝）。
///
/// 严格端点（vLLM / ModelScope 的 OpenAI 兼容面、Anthropic messages）对
/// `assistant.tool_calls` 与 `tool` 消息做硬校验：每个调用必须有非空 id、
/// 且必须有一一对应的结果消息，否则整条请求 400。这些不变量在中断、恢复
/// 旧会话、子代理续接等路径上可能被破坏，投影前统一修复。
pub fn repair_tool_pairing(messages: &[ModelMessage]) -> std::borrow::Cow<'_, [ModelMessage]> {
    if pairing_needs_repair(messages) {
        std::borrow::Cow::Owned(repair_tool_pairing_owned(messages))
    } else {
        std::borrow::Cow::Borrowed(messages)
    }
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
    let repaired = repair_tool_pairing(messages);
    let messages: &[ModelMessage] = repaired.as_ref();
    let mut out = Vec::new();
    for message in messages {
        match message {
            ModelMessage::StableSystem { .. }
            | ModelMessage::DynamicSystem { .. }
            | ModelMessage::System { .. } => {}
            ModelMessage::User { content } => {
                // 严格端点拒绝空 content 的 user 消息；空内容无信息量，直接跳过
                if content.trim().is_empty() {
                    continue;
                }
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
                let mut message = json!({ "role": "assistant", "content": content });
                // 空 tool_calls 字段会被部分 OpenAI 兼容服务（如 ModelScope / vLLM）
                // 以 400「Empty tool_calls is not supported」拒绝，仅在非空时输出
                if !calls.is_empty() {
                    message["tool_calls"] = Value::Array(calls);
                }
                out.push(message);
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

/// Anthropic 要求 user / assistant 交替且 content 非空：
/// 空 user 文本跳过，连续 user 合并为同一条消息的多个 text 块。
fn push_anthropic_user_text(out: &mut Vec<Value>, text: &str) {
    if text.trim().is_empty() {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.get("role").and_then(Value::as_str) == Some("user") {
            let merged = match last.get("content") {
                Some(Value::String(prev)) => json!([
                    { "type": "text", "text": prev },
                    { "type": "text", "text": text },
                ]),
                Some(Value::Array(blocks)) => {
                    let mut merged = blocks.clone();
                    merged.push(json!({ "type": "text", "text": text }));
                    Value::Array(merged)
                }
                _ => json!([{ "type": "text", "text": text }]),
            };
            last["content"] = merged;
            return;
        }
    }
    out.push(json!({ "role": "user", "content": text }));
}

/// 连续 assistant（中间无可折叠的 user / tool 结果）合并成一条消息的块数组，
/// 避免 Anthropic「roles must alternate」400。
fn push_anthropic_assistant_blocks(out: &mut Vec<Value>, blocks: Vec<Value>) {
    if let Some(last) = out.last_mut() {
        if last.get("role").and_then(Value::as_str) == Some("assistant") {
            let mut merged = match last.get("content") {
                Some(Value::Array(existing)) => existing.clone(),
                Some(Value::String(text)) => vec![json!({ "type": "text", "text": text.clone() })],
                _ => Vec::new(),
            };
            merged.extend(blocks);
            last["content"] = Value::Array(merged);
            return;
        }
    }
    out.push(json!({ "role": "assistant", "content": blocks }));
}

/// 消息历史 → `messages` 字段。
/// 规则（对齐 ZCode assistant-block-order）：
/// - assistant：思考块（带签名）+ 文本块在前，tool_use 块整体后移到末尾；
/// - 连续 tool 结果折叠进同一条 user 消息；紧随其后的 user 文本并入同一消息；
/// - 空白 assistant（无思考/文本/工具）整条跳过；空白 user 文本跳过；
/// - 连续同角色消息合并（Anthropic 强制角色交替）。
pub fn project_messages_anthropic(messages: &[ModelMessage]) -> Vec<Value> {
    let repaired = repair_tool_pairing(messages);
    let messages: &[ModelMessage] = repaired.as_ref();
    let mut out: Vec<Value> = Vec::new();
    let mut index = 0usize;
    while index < messages.len() {
        match &messages[index] {
            ModelMessage::StableSystem { .. }
            | ModelMessage::DynamicSystem { .. }
            | ModelMessage::System { .. } => {
                index += 1;
            }
            ModelMessage::User { content } => {
                push_anthropic_user_text(&mut out, content);
                index += 1;
            }
            ModelMessage::Assistant { text, thinking, tool_calls } => {
                let mut blocks: Vec<Value> = Vec::new();
                if let Some(block) = thinking {
                    // 思考块回放必须带非空签名；无签名的块发出去必被 400，直接省略
                    // （正文仍作为 text 块发送）
                    if let Some(signature) =
                        block.signature.as_deref().filter(|s| !s.is_empty())
                    {
                        if !block.text.trim().is_empty() {
                            blocks.push(json!({
                                "type": "thinking",
                                "thinking": block.text,
                                "signature": signature,
                            }));
                        }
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
                    push_anthropic_assistant_blocks(&mut out, blocks);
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
                // B-04 同一工具批次后可能排队多条 guide，也在这里一次折叠）。
                // 空白文本会变成非法空 text 块，直接忽略。
                while let Some(ModelMessage::User { content }) = messages.get(index) {
                    if !content.trim().is_empty() {
                        result_blocks.push(json!({ "type": "text", "text": content }));
                    }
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

    /// ModelScope / vLLM 对带 `tool_calls` 字段但数组为空的消息回 400
    /// 「Empty tool_calls is not supported in message」，纯文本回复不得输出该字段。
    #[test]
    fn openai_text_only_assistant_omits_tool_calls() {
        let messages = vec![ModelMessage::Assistant {
            text: Some("直接回答".into()),
            thinking: None,
            tool_calls: vec![],
        }];
        let wire = project_messages_openai(&messages);
        assert_eq!(wire[0]["role"], "assistant");
        assert_eq!(wire[0]["content"], "直接回答");
        assert!(wire[0].get("tool_calls").is_none(), "{wire:?}");
    }

    /// 严格端点要求每个 tool_call 都有非空 id 与一一对应的结果：
    /// 空 id 补主、孤立结果丢弃、空 id 结果按顺序关联。
    #[test]
    fn openai_repairs_tool_pairing() {
        let messages = vec![
            ModelMessage::Assistant {
                text: None,
                thinking: None,
                tool_calls: vec![
                    call("call-1", "read_file", json!({})),
                    call("", "write_file", json!({})),
                ],
            },
            ModelMessage::Tool {
                tool_call_id: "call-1".into(),
                content: "ok".into(),
                is_error: false,
            },
            ModelMessage::Tool {
                tool_call_id: "ghost".into(),
                content: "孤立结果".into(),
                is_error: false,
            },
            ModelMessage::Tool {
                tool_call_id: "".into(),
                content: "第二个结果".into(),
                is_error: false,
            },
            ModelMessage::User { content: "继续".into() },
        ];
        let wire = project_messages_openai(&messages);
        assert_eq!(wire.len(), 4, "{wire:?}");
        assert_eq!(wire[0]["tool_calls"][0]["id"], "call-1");
        assert_eq!(wire[0]["tool_calls"][1]["id"], "call_synth_1");
        assert_eq!(wire[1]["tool_call_id"], "call-1");
        // 孤立结果被丢弃，空 id 结果关联到兜底 id
        assert_eq!(wire[2]["tool_call_id"], "call_synth_1");
        assert_eq!(wire[2]["content"], "第二个结果");
        assert_eq!(wire[3]["role"], "user");
    }

    /// 旧历史里可能残留同批重复 id / 空函数名（部分模型并行调用时产生），
    /// 严格端点要求 id 唯一且 function.name 非空。
    #[test]
    fn openai_repairs_duplicate_ids_and_empty_names() {
        let messages = vec![
            ModelMessage::Assistant {
                text: None,
                thinking: None,
                tool_calls: vec![
                    call("call_0", "read_file", json!({})),
                    call("call_0", "", json!({})),
                ],
            },
            ModelMessage::Tool {
                tool_call_id: "call_0".into(),
                content: "第一个".into(),
                is_error: false,
            },
            ModelMessage::Tool {
                tool_call_id: "call_0".into(),
                content: "第二个".into(),
                is_error: false,
            },
        ];
        let wire = project_messages_openai(&messages);
        let first_id = wire[0]["tool_calls"][0]["id"].as_str().unwrap().to_string();
        let second_id = wire[0]["tool_calls"][1]["id"].as_str().unwrap().to_string();
        assert_eq!(first_id, "call_0");
        assert_ne!(first_id, second_id, "重复 id 应被重命名");
        assert_eq!(
            wire[0]["tool_calls"][1]["function"]["name"],
            "unknown_tool"
        );
        // 两个结果按顺序分别对到重命名后的 id
        assert_eq!(wire[1]["tool_call_id"], first_id);
        assert_eq!(wire[2]["tool_call_id"], second_id);
    }

    /// 中断 / 历史缺失导致调用没有结果时，投影前补一条中断文案，
    /// 保证 assistant(tool_calls) 后紧跟同 id 的 tool 消息。
    #[test]
    fn openai_inserts_missing_tool_result_before_next_message() {
        let messages = vec![
            ModelMessage::Assistant {
                text: Some("先读文件".into()),
                thinking: None,
                tool_calls: vec![call("c1", "read_file", json!({}))],
            },
            ModelMessage::User { content: "算了".into() },
        ];
        let wire = project_messages_openai(&messages);
        assert_eq!(wire.len(), 3, "{wire:?}");
        assert_eq!(wire[1]["role"], "tool");
        assert_eq!(wire[1]["tool_call_id"], "c1");
        assert!(wire[1]["content"].as_str().unwrap().contains("未返回结果"));
        assert_eq!(wire[2]["role"], "user");
    }

    /// Anthropic 强制角色交替与非空内容：连续 assistant / user 合并，
    /// 空白文本跳过；缺失的 tool_result 补进紧跟的 user 消息。
    #[test]
    fn anthropic_repairs_pairing_and_merges_same_roles() {
        let messages = vec![
            ModelMessage::Assistant {
                text: Some("说明一".into()),
                thinking: None,
                tool_calls: vec![],
            },
            ModelMessage::Assistant {
                text: Some("说明二".into()),
                thinking: None,
                tool_calls: vec![],
            },
            ModelMessage::User { content: "追加一".into() },
            ModelMessage::User { content: "  ".into() },
            ModelMessage::User { content: "追加二".into() },
            ModelMessage::Assistant {
                text: None,
                thinking: None,
                tool_calls: vec![call("c1", "read_file", json!({}))],
            },
            ModelMessage::User { content: "继续".into() },
        ];
        let wire = project_messages_anthropic(&messages);
        assert_eq!(wire.len(), 4, "{wire:?}");
        // 连续 assistant 合并
        assert_eq!(wire[0]["role"], "assistant");
        assert_eq!(wire[0]["content"].as_array().unwrap().len(), 2);
        // 连续 user 合并，空白丢弃
        assert_eq!(wire[1]["role"], "user");
        assert_eq!(wire[1]["content"].as_array().unwrap().len(), 2);
        // 缺失的 tool_result 由修复补入，紧随的 user 文本并入同一消息
        assert_eq!(wire[2]["role"], "assistant");
        assert_eq!(wire[2]["content"][0]["type"], "tool_use");
        assert_eq!(wire[3]["role"], "user");
        assert_eq!(wire[3]["content"][0]["type"], "tool_result");
        assert!(wire[3]["content"][0]["content"]
            .as_str()
            .unwrap()
            .contains("未返回结果"));
        assert_eq!(wire[3]["content"].as_array().unwrap()[1]["text"], "继续");
    }

    /// 无签名的思考块不能回放（Anthropic 必 400），只保留正文。
    #[test]
    fn anthropic_omits_thinking_block_without_signature() {
        let messages = vec![ModelMessage::Assistant {
            text: Some("正文".into()),
            thinking: Some(crate::net::ThinkingBlock {
                text: "思考".into(),
                signature: None,
            }),
            tool_calls: vec![],
        }];
        let wire = project_messages_anthropic(&messages);
        let blocks = wire[0]["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 1, "{blocks:?}");
        assert_eq!(blocks[0]["type"], "text");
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
        assert_eq!(system.mid, "压缩摘要");
        assert!(system.stable.is_empty());
        assert!(system.dynamic.is_empty());
        assert_eq!(rest.len(), 1);
    }

    /// B-08：稳定段 / 动态段 / 中途摘要分开投影；Anthropic 只给前两段打缓存断点，
    /// OpenAI 兼容按稳定段在前的顺序拼成单条字符串。
    #[test]
    fn system_projection_splits_cache_segments() {
        let messages = vec![
            ModelMessage::StableSystem { content: "稳定".into() },
            ModelMessage::DynamicSystem { content: "动态".into() },
            ModelMessage::User { content: "你好".into() },
            ModelMessage::System { content: "压缩摘要".into() },
        ];
        let (system, rest) = split_system(&messages);
        assert_eq!(system.stable, "稳定");
        assert_eq!(system.dynamic, "动态");
        assert_eq!(system.mid, "压缩摘要");
        assert_eq!(rest.len(), 1, "非 system 消息原序保留");

        // OpenAI：单条字符串，稳定段在最前（前缀稳定 → 供应商自然命中）
        assert_eq!(system.openai_text(), "稳定\n\n动态\n\n压缩摘要");

        // Anthropic：三块均自带左边界；稳定 / 动态带 ephemeral，摘要有边界无断点
        let blocks = system.anthropic_blocks();
        assert_eq!(blocks.len(), 3);
        assert_eq!(blocks[0]["text"], "稳定");
        assert_eq!(blocks[0]["cache_control"], json!({ "type": "ephemeral" }));
        assert_eq!(blocks[1]["text"], "\n\n动态");
        assert_eq!(blocks[1]["cache_control"], json!({ "type": "ephemeral" }));
        assert_eq!(blocks[2]["text"], "\n\n压缩摘要");
        assert!(blocks[2].get("cache_control").is_none());

        // 空段不产生空 block
        let (only_stable, _) = split_system(&[ModelMessage::StableSystem { content: "只有稳定".into() }]);
        assert_eq!(only_stable.anthropic_blocks().len(), 1);
        assert_eq!(only_stable.openai_text(), "只有稳定");
        assert!(SystemProjection::default().anthropic_blocks().is_empty());
        assert!(SystemProjection::default().is_empty());
    }

    /// B-08：滚动缓存断点挂在最后一条消息的末尾块——字符串 content 提升为
    /// text 块数组，块数组则在最后一个块上打标记；空消息不动。
    #[test]
    fn rolling_cache_breakpoint_moves_to_last_block() {
        let mut wire = vec![
            json!({ "role": "user", "content": "第一条" }),
            json!({ "role": "assistant", "content": [{ "type": "text", "text": "回答" }] }),
            json!({ "role": "user", "content": "最后一条" }),
        ];
        apply_rolling_cache_breakpoint(&mut wire);
        // 前面的消息不受影响
        assert_eq!(wire[0]["content"], "第一条");
        assert!(wire[1]["content"][0].get("cache_control").is_none());
        // 最后一条提升为块数组并带断点
        assert_eq!(wire[2]["content"].as_array().unwrap().len(), 1);
        assert_eq!(wire[2]["content"][0]["text"], "最后一条");
        assert_eq!(wire[2]["content"][0]["cache_control"], json!({ "type": "ephemeral" }));

        // 最后一条本来就是块数组：断点落在末尾块（如 tool_result 折叠消息）
        let mut folded = vec![json!({
            "role": "user",
            "content": [
                { "type": "tool_result", "tool_use_id": "c1", "content": "结果" },
                { "type": "text", "text": "追加" },
            ],
        })];
        apply_rolling_cache_breakpoint(&mut folded);
        assert!(folded[0]["content"][0].get("cache_control").is_none());
        assert_eq!(folded[0]["content"][1]["cache_control"], json!({ "type": "ephemeral" }));

        // 空数组 / 空历史不 panic
        let mut empty = vec![json!({ "role": "user", "content": [] })];
        apply_rolling_cache_breakpoint(&mut empty);
        let mut none: Vec<Value> = Vec::new();
        apply_rolling_cache_breakpoint(&mut none);

        // 思考块不接受 cache_control：断点前移到最近的可标记块（无则跳过）
        let mut thinking_tail = vec![json!({
            "role": "assistant",
            "content": [
                { "type": "text", "text": "说明" },
                { "type": "thinking", "thinking": "思考", "signature": "s" },
            ],
        })];
        apply_rolling_cache_breakpoint(&mut thinking_tail);
        assert_eq!(
            thinking_tail[0]["content"][0]["cache_control"],
            json!({ "type": "ephemeral" })
        );
        assert!(thinking_tail[0]["content"][1].get("cache_control").is_none());
        let mut thinking_only = vec![json!({
            "role": "assistant",
            "content": [{ "type": "thinking", "thinking": "思考", "signature": "s" }],
        })];
        apply_rolling_cache_breakpoint(&mut thinking_only);
        assert!(thinking_only[0]["content"][0].get("cache_control").is_none());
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
