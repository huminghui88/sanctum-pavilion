//! 轮内上下文压缩（A-04/B-03，对标 ZCode microcompact + reactive compact）。
//!
//! 方寸阁的跨轮历史不含工具往返全文（每轮请求由前端传 turns，轮内历史轮末丢弃），
//! 因此压缩的主战场是轮内 `ctx.history`：
//! - **microcompact**：每模型步请求前检查 token 压力，把较早步的工具结果全文替换
//!   为占位行（tool_call_id 保留，协议配对不破坏）——见效则免整轮压缩；
//! - **reactive**：模型报超窗错误时，先 microcompact、不够再做一次辅助请求摘要
//!   早前历史并重试（每模型步限一次，每轮摘要限两次）。
//!
//! ctx.history 轮末即丢弃，无需保留原文——ZCode 的「投影层替换、原始存储不动」
//! 在此架构下天然成立，直接替换内存历史即可。

use serde_json::Value;

use crate::net::{estimate_tokens, ModelMessage};

/* ============ 共享常量 ============ */

/// 保留最近 N 组工具往返（assistant(tool_calls) + 其全部 tool result 为一组）
pub const MICROCOMPACT_KEEP_RECENT_GROUPS: usize = 3;
/// 最小节省门槛（tokens）：清理收益低于该值时整体放弃，避免无意义替换
pub const MICROCOMPACT_MIN_SAVINGS: i64 = 256;
/// 工具入参摘要（占位行内）的字符上限
pub const MICROCOMPACT_ARG_SUMMARY_CHARS: usize = 60;
/// reactive 恢复中「早前历史」的摘要请求，每轮最多次数
pub const MAX_REACTIVE_SUMMARIES: usize = 2;
/// reactive 摘要后保留的最近组数（对标 ZCode 保留尾轮原文）
pub const REACTIVE_KEEP_RECENT_GROUPS: usize = 2;
/// 摘要输入中单条消息的渲染截断（字符）
pub const SUMMARY_RENDER_CLIP_CHARS: usize = 2000;
/// 摘要请求输出上限的硬顶（tokens）
pub const SUMMARY_MAX_OUTPUT_TOKENS: i64 = 8192;
/// 摘要请求输出上限的窗口占比（小窗口按比例收紧）
pub const SUMMARY_OUTPUT_WINDOW_RATIO: f64 = 0.1;

/// 轮内压缩阈值（tokens，与前端 `compactThresholdRatio` 同公式同口径）：
/// 阈值 = 窗口 − 输出预留 − buffer。窗口是输入 + 输出共享的，必须给模型输出让位；
/// 输出预留缺省 32K、最多占窗口 25%（16K 等小窗口不被最小预留吃光）；buffer 窗口 6.5%
/// 钳制 1K~13K（覆盖系统提示 / 工具面 / 估算误差）；阈值下限钳到窗口 50%
/// （极小窗口防阈值塌到 0 后每步都清理）。
pub fn compact_threshold_tokens(context_window: usize, max_output: Option<usize>) -> i64 {
    if context_window == 0 {
        return 0;
    }
    let window = context_window as f64;
    let window_reserve = ((window * 0.25).floor().min(21_000.0)).max((window * 0.08).floor());
    let reserve = (max_output.filter(|value| *value > 0).unwrap_or(32_000) as f64)
        .min(window_reserve)
        .min(window);
    let buffer = (window * 0.065).floor().clamp(1_024.0, 13_000.0);
    let threshold = (window - reserve - buffer).max(0.0);
    threshold.max(window * 0.5) as i64
}

/// 摘要请求输出上限（tokens）：min(8192, max(1024, 窗口 10%))
pub fn summary_max_output_tokens(context_window: usize) -> i64 {
    SUMMARY_MAX_OUTPUT_TOKENS.min(
        ((context_window as f64) * SUMMARY_OUTPUT_WINDOW_RATIO).floor().max(1_024.0) as i64,
    )
}

/// 摘要提示词（单一事实源：前端 auto compact 经 agent_aux_request 复用，
/// 后端 reactive 恢复直接引用）。对标 ZCode 9 节结构按方寸阁对话形态精简为 5 节；
/// 用户指令要求逐字保留（安全约束不因压缩丢失），与 ZCode prompt.ts 同纪律。
pub const COMPACT_SUMMARY_SYSTEM_PROMPT: &str = r#"你是会话压缩助手。请将提供的对话历史压缩为一份结构化摘要，供后续对话延续上下文。直接输出摘要正文，不要调用任何工具，不要输出分析过程或寒暄。

摘要使用以下 Markdown 小节（按实际内容取舍，无内容的省略）：

## 任务与意图
用户最初与后续的核心诉求；用户消息中的关键指令、约束与偏好必须逐字保留（尤其是安全相关要求）。

## 关键结论与决定
已确认的结论、做出的决定、达成的一致意见。保留关键数字、路径、名称、版本号。

## 涉及文件与产物
创建或修改过的文件路径与要点、执行过的命令及其结果概述。

## 错误与修复
遇到过的问题、报错与最终解决方案。

## 未完成事项与下一步
尚未完成的任务、明确的下一步计划。

要求：忠实、具体、自包含（不依赖原文即可理解）；不要编造历史中不存在的内容；总长控制在 2000 字以内。"#;

/* ============ microcompact ============ */

/// 一次已计划的清理：目标 Tool 消息索引 + 替换占位行 + 原文 tokens
struct PlannedClear {
    tool_index: usize,
    placeholder: String,
    original_tokens: i64,
}

/// 清理轮内较早步的工具结果全文。返回 Some((tokensBefore, tokensAfter, 清理条数))
/// 表示已替换（history 被原地修改）；None 表示未触发（压力不足 / 可清理组不足 /
/// 节省低于门槛，history 保持不变）。
pub fn microcompact_history(
    history: &mut [ModelMessage],
    pressure_tokens: i64,
    context_window: usize,
    max_output: Option<usize>,
) -> Option<(i64, i64, usize)> {
    if context_window == 0 {
        return None;
    }
    if pressure_tokens < compact_threshold_tokens(context_window, max_output) {
        return None;
    }

    // 分组：每组 = assistant(tool_calls) 起点 + 其后连续 Tool 消息的索引列表
    let mut groups: Vec<(usize, Vec<usize>)> = Vec::new();
    let mut index = 0;
    while index < history.len() {
        if let ModelMessage::Assistant { tool_calls, .. } = &history[index] {
            if !tool_calls.is_empty() {
                let assistant_index = index;
                index += 1;
                let mut tool_indices = Vec::new();
                while matches!(history.get(index), Some(ModelMessage::Tool { .. })) {
                    tool_indices.push(index);
                    index += 1;
                }
                groups.push((assistant_index, tool_indices));
                continue;
            }
        }
        index += 1;
    }
    if groups.len() <= MICROCOMPACT_KEEP_RECENT_GROUPS {
        return None;
    }

    // 先收集替换计划（只读借用），再统一写入（可变借用），避免借用冲突
    let mut plan: Vec<PlannedClear> = Vec::new();
    for &(assistant_index, ref tool_indices) in
        &groups[..groups.len() - MICROCOMPACT_KEEP_RECENT_GROUPS]
    {
        let calls = match &history[assistant_index] {
            ModelMessage::Assistant { tool_calls, .. } => tool_calls.clone(),
            _ => continue,
        };
        for &tool_index in tool_indices {
            let ModelMessage::Tool { tool_call_id, content, .. } = &history[tool_index] else {
                continue;
            };
            let original_tokens = estimate_tokens(content);
            let Some(call) = calls.iter().find(|call| call.id == *tool_call_id) else {
                continue;
            };
            let placeholder = format!(
                "[旧工具结果已清理] {}({}) 原结果约 {} tokens",
                call.name,
                summarize_call_args(&call.arguments),
                original_tokens
            );
            plan.push(PlannedClear { tool_index, placeholder, original_tokens });
        }
    }
    if plan.is_empty() {
        return None;
    }
    let original_total: i64 = plan.iter().map(|item| item.original_tokens).sum();
    let placeholder_total: i64 = plan
        .iter()
        .map(|item| estimate_tokens(&item.placeholder))
        .sum();
    if original_total - placeholder_total < MICROCOMPACT_MIN_SAVINGS {
        return None;
    }

    let cleared = plan.len();
    for item in plan {
        if let ModelMessage::Tool { content, .. } = &mut history[item.tool_index] {
            *content = item.placeholder;
        }
    }
    let tokens_after: i64 = history
        .iter()
        .map(history_message_tokens)
        .sum();
    Some((pressure_tokens, tokens_after, cleared))
}

/// 工具入参摘要：字符串参数取原值（避免 JSON 转义噪声），其余序列化；压平空白后截断
fn summarize_call_args(arguments: &Value) -> String {
    let raw = match arguments {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    let flattened = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = flattened.trim().to_string();
    if trimmed.chars().count() > MICROCOMPACT_ARG_SUMMARY_CHARS {
        format!(
            "{}…",
            trimmed.chars().take(MICROCOMPACT_ARG_SUMMARY_CHARS).collect::<String>()
        )
    } else {
        trimmed
    }
}

/// 单条消息的近似 tokens（microcompact 前后对比口径）
pub fn history_message_tokens(message: &ModelMessage) -> i64 {
    match message {
        ModelMessage::StableSystem { content }
        | ModelMessage::DynamicSystem { content }
        | ModelMessage::System { content }
        | ModelMessage::User { content } => estimate_tokens(content),
        ModelMessage::Assistant { text, tool_calls, .. } => {
            let text_tokens = text.as_deref().map_or(0, estimate_tokens);
            let calls_tokens: i64 = tool_calls
                .iter()
                .map(|call| estimate_tokens(&call.arguments.to_string()) + 8)
                .sum();
            text_tokens + calls_tokens
        }
        ModelMessage::Tool { content, .. } => estimate_tokens(content),
    }
}

/* ============ reactive 摘要 ============ */

/// 找到 reactive 摘要的「保留起点」索引：保留最近 KEEP 组工具往返（assistant 起点）；
/// 组不足时保留最后一条 User 消息（本轮请求及其后的全部工具往返不动）。
/// history 首位是轮首 System（永远保留，不进入被摘要区间）。
pub fn reactive_keep_start(history: &[ModelMessage]) -> Option<usize> {
    let mut group_starts: Vec<usize> = Vec::new();
    let mut last_user: Option<usize> = None;
    for (index, message) in history.iter().enumerate() {
        match message {
            ModelMessage::Assistant { tool_calls, .. } if !tool_calls.is_empty() => {
                group_starts.push(index);
            }
            ModelMessage::User { .. } => last_user = Some(index),
            _ => {}
        }
    }
    if group_starts.len() > REACTIVE_KEEP_RECENT_GROUPS {
        return Some(group_starts[group_starts.len() - REACTIVE_KEEP_RECENT_GROUPS]);
    }
    // 组不足：保留最后一条 User 及其后内容；仅一条 User（历史极短）时不做摘要
    last_user.filter(|&index| index > 1)
}

/// 把被压缩区间渲染为摘要输入文本（每条消息一块，超长截断）。
/// System / User / Assistant 正文 / 工具调用与结果都纳入——摘要模型需要完整脉络。
pub fn render_history_for_summary(history: &[ModelMessage]) -> String {
    let mut sections: Vec<String> = Vec::new();
    for message in history {
        match message {
            ModelMessage::StableSystem { content }
            | ModelMessage::DynamicSystem { content }
            | ModelMessage::System { content } => {
                sections.push(format!("[系统]\n{}", clip_for_summary(content)));
            }
            ModelMessage::User { content } => {
                sections.push(format!("用户：\n{}", clip_for_summary(content)));
            }
            ModelMessage::Assistant { text, tool_calls, .. } => {
                let mut block = String::new();
                if let Some(text) = text {
                    if !text.trim().is_empty() {
                        block.push_str(&clip_for_summary(text));
                    }
                }
                for call in tool_calls {
                    if !block.is_empty() {
                        block.push('\n');
                    }
                    block.push_str(&format!(
                        "→ 调用工具 {}({})",
                        call.name,
                        summarize_call_args(&call.arguments)
                    ));
                }
                if !block.is_empty() {
                    sections.push(format!("助手：\n{block}"));
                }
            }
            ModelMessage::Tool { content, is_error, .. } => {
                let marker = if *is_error { "[工具报错]" } else { "[工具结果]" };
                sections.push(format!("{marker}\n{}", clip_for_summary(content)));
            }
        }
    }
    sections.join("\n\n")
}

/// 截断：超长以 … 收尾（按字符，避免切破 UTF-8）
fn clip_for_summary(text: &str) -> String {
    let text = text.trim();
    if text.chars().count() > SUMMARY_RENDER_CLIP_CHARS {
        format!(
            "{}…",
            text.chars().take(SUMMARY_RENDER_CLIP_CHARS).collect::<String>()
        )
    } else {
        text.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::net::ToolCall;
    use serde_json::json;

    fn assistant_with_calls(id: &str, name: &str) -> ModelMessage {
        ModelMessage::Assistant {
            text: None,
            thinking: None,
            tool_calls: vec![ToolCall {
                id: id.to_string(),
                name: name.to_string(),
                arguments: json!({ "path": format!("src/{name}.rs") }),
            }],
        }
    }

    fn tool_result(id: &str, body: &str) -> ModelMessage {
        ModelMessage::Tool {
            tool_call_id: id.to_string(),
            content: body.to_string(),
            is_error: false,
        }
    }

    fn big_history(groups: usize, body_chars: usize) -> Vec<ModelMessage> {
        let mut history = vec![ModelMessage::System { content: "系统提示词".to_string() }];
        for index in 0..groups {
            history.push(ModelMessage::User { content: format!("请求 {index}") });
            history.push(assistant_with_calls(&format!("call-{index}"), "read_file"));
            history.push(tool_result(&format!("call-{index}"), &"x".repeat(body_chars)));
        }
        history
    }

    #[test]
    fn microcompact_below_threshold_is_noop() {
        let mut history = big_history(5, 400);
        // 估算压力远低于阈值 → 不动
        let pressure = history.iter().map(history_message_tokens).sum::<i64>();
        assert_eq!(microcompact_history(&mut history, pressure, 1_000_000, None), None);
        assert!(matches!(&history[3], ModelMessage::Tool { content, .. } if content.len() == 400));
    }

    #[test]
    fn microcompact_clears_oldest_groups_and_keeps_recent() {
        let mut history = big_history(5, 40_000);
        let pressure = history.iter().map(history_message_tokens).sum::<i64>();
        let (before, after, cleared) =
            microcompact_history(&mut history, pressure, 40_000, None).expect("应触发清理");
        assert_eq!(cleared, 2, "5 组保留最近 3 组，清 2 组");
        assert!(after < before);
        // 被清组：占位行 + tool_call_id 保留
        if let ModelMessage::Tool { tool_call_id, content, .. } = &history[3] {
            assert_eq!(tool_call_id, "call-0");
            assert!(content.contains("[旧工具结果已清理]"), "{content}");
            assert!(content.contains("read_file"), "{content}");
            assert!(content.contains("src/read_file.rs"), "入参摘要应在占位行中：{content}");
        } else {
            panic!("第 4 条应为 Tool 消息");
        }
        // 保留组：最新 3 组的 Tool 结果仍是全文
        if let ModelMessage::Tool { content, .. } = &history[9] {
            assert_eq!(content.len(), 40_000);
        } else {
            panic!("第 10 条应为 Tool 消息");
        }
    }

    #[test]
    fn microcompact_aborts_below_min_savings() {
        // 结果很短（节省 < 256 tokens）→ 整体放弃
        let mut history = big_history(5, 200);
        let pressure = history.iter().map(history_message_tokens).sum::<i64>();
        assert_eq!(microcompact_history(&mut history, pressure, 500, None), None);
    }

    #[test]
    fn microcompact_needs_enough_groups() {
        // 3 组 = 保留下限，没有可清理对象
        let mut history = big_history(3, 40_000);
        let pressure = history.iter().map(history_message_tokens).sum::<i64>();
        assert_eq!(microcompact_history(&mut history, pressure, 500, None), None);
    }

    #[test]
    fn compact_threshold_deducts_output_reserve() {
        // 与前端 compactThresholdRatio 同公式（ZCode policy.ts 的小窗口安全版）
        // 16K + 8K 输出预留：预留按窗口 25% 缩放（4K），buffer 1K → 阈值 ≈ 10.96K
        assert_eq!(compact_threshold_tokens(16_000, Some(8_000)), 10_960);
        // 16K 未声明输出：缺省 32K 被窗口预留钳到 4K，结果同上
        assert_eq!(compact_threshold_tokens(16_000, None), 10_960);
        // 200K + 32K：reserve = min(32K, max(21K, 16K)) = 21K，buffer 13K → 166K（与 ZCode 一致）
        assert_eq!(compact_threshold_tokens(200_000, Some(32_000)), 166_000);
        // 1M + 32K：reserve = 32K（8% 窗口），buffer 13K → 955K（与 ZCode 一致）
        assert_eq!(compact_threshold_tokens(1_000_000, Some(32_000)), 955_000);
        // 极小窗口：阈值下限钳到窗口 50%，不会塌到 0
        assert_eq!(compact_threshold_tokens(2_000, Some(2_000)), 1_000);
        assert_eq!(compact_threshold_tokens(0, Some(8_000)), 0);
    }

    #[test]
    fn summary_max_output_scales_with_window() {
        // 小窗口按 10% 收紧，大窗口封顶 8192
        assert_eq!(summary_max_output_tokens(16_000), 1_600);
        assert_eq!(summary_max_output_tokens(200_000), 8_192);
        assert_eq!(summary_max_output_tokens(1_000_000), 8_192);
        // 极小窗口保底 1024
        assert_eq!(summary_max_output_tokens(4_000), 1_024);
    }

    #[test]
    fn reactive_keep_start_prefers_recent_groups() {
        let history = big_history(5, 40_000);
        // 每组占 3 条（User + Assistant + Tool），组起点 2/5/8/11/14 → 保留最近 2 组，起点 11
        assert_eq!(reactive_keep_start(&history), Some(11));
    }

    #[test]
    fn reactive_keep_start_falls_back_to_last_user() {
        // 组数 ≤ 保留上限：保留最后一条 user 及其后内容，摘要其前的更早历史
        let history = vec![
            ModelMessage::System { content: "系统提示词".to_string() },
            ModelMessage::User { content: "第一轮".to_string() },
            assistant_with_calls("call-0", "read_file"),
            tool_result("call-0", "x"),
            ModelMessage::User { content: "本轮请求".to_string() },
        ];
        assert_eq!(reactive_keep_start(&history), Some(4));
        // 仅一轮且 user 紧跟 system：无更早历史可摘要
        let minimal = vec![
            ModelMessage::System { content: "系统提示词".to_string() },
            ModelMessage::User { content: "本轮请求".to_string() },
        ];
        assert_eq!(reactive_keep_start(&minimal), None);
    }

    #[test]
    fn render_history_for_summary_covers_all_shapes() {
        let history = vec![
            ModelMessage::System { content: "系统提示词".to_string() },
            ModelMessage::User { content: "帮我读文件".to_string() },
            ModelMessage::Assistant {
                text: Some("我先读取该文件".to_string()),
                thinking: None,
                tool_calls: vec![ToolCall {
                    id: "call-0".to_string(),
                    name: "read_file".to_string(),
                    arguments: json!({ "path": "src/lib.rs" }),
                }],
            },
            ModelMessage::Tool {
                tool_call_id: "call-0".to_string(),
                content: "文件内容".to_string(),
                is_error: true,
            },
        ];
        let rendered = render_history_for_summary(&history[1..]);
        assert!(rendered.contains("用户："), "{rendered}");
        assert!(rendered.contains("帮我读文件"), "{rendered}");
        assert!(rendered.contains("助手："), "{rendered}");
        assert!(rendered.contains("调用工具 read_file"), "{rendered}");
        assert!(rendered.contains("[工具报错]"), "{rendered}");
        assert!(rendered.contains("文件内容"), "{rendered}");
    }

    #[test]
    fn render_history_for_summary_clips_long_messages() {
        let long = "y".repeat(SUMMARY_RENDER_CLIP_CHARS * 3);
        let history = vec![ModelMessage::User { content: long }];
        let rendered = render_history_for_summary(&history);
        assert!(rendered.chars().count() < SUMMARY_RENDER_CLIP_CHARS + 10);
        assert!(rendered.ends_with('…'));
    }

    #[test]
    fn summarize_call_args_flattens_and_clips() {
        assert_eq!(
            summarize_call_args(&json!({ "path": "src/lib.rs" })),
            r#"{"path":"src/lib.rs"}"#
        );
        let long = "a ".repeat(80);
        let clipped = summarize_call_args(&json!(long));
        assert!(clipped.chars().count() <= MICROCOMPACT_ARG_SUMMARY_CHARS + 1);
        assert!(clipped.ends_with('…'));
    }
}
