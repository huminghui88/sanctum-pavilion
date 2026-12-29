//! 会话过程流协议（Rust 侧镜像，与前端 `lib/process-flow/types.ts` 一一对应）。
//!
//! 统一信封 `{v, sid, seq, t, type, data}`：seq 由后端维护（单调递增），
//! 前端桥接层按本地计数器重新编号后交给 reducer（单生产者语义不变）。
//! 序列化形状靠本文件末尾的 serde 单测守护（与 net.rs 的 StreamEvent 先例一致）。

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::kb::HitImage;
use crate::permissions::PermissionRuleHint;

/* ============ 事件信封 ============ */

/// 下行事件信封（v1）。data 按事件类型取不同形状，见各 *Data 说明。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope {
    pub v: u8,
    pub sid: String,
    /// 单调递增；前端 reducer 按 seq 去重 / 缓冲乱序
    pub seq: i64,
    /// 毫秒时间戳
    pub t: i64,
    #[serde(rename = "type")]
    pub ev_type: &'static str,
    pub data: Value,
}

/// 下行事件类型（后端产生的子集；session.start / session.end / session.resume
/// 等边界事件仍由前端发出）
pub mod event {
    pub const STEP_CREATED: &str = "step.created";
    pub const STEP_DELTA: &str = "step.delta";
    pub const STEP_UPDATE: &str = "step.update";
    pub const STEP_STATUS: &str = "step.status";
    /// HITL 审批请求：后端循环挂起等待前端 `agent_confirm` 落定
    pub const CONFIRM_REQUEST: &str = "confirm.request";
    /// 模型某一步的思考增量（前端累积进 message.reasoning 并驱动「思考」条目）
    pub const ANSWER_REASONING: &str = "answer.reasoning";
    /// 模型某一步的正文增量（最终回答或工具步前的说明；前端流式写入消息正文）
    pub const ANSWER_DELTA: &str = "answer.delta";
    /// 模型本步既有正文又有工具调用：已流出的正文折进过程块「说明」条目，
    /// 消息正文清空重新累积（对标 ZCode：中间步文本不丢弃，但不是最终回答）
    pub const ANSWER_RETRACT: &str = "answer.retract";
    /// 模型步自动重试（B-01）：上一次尝试失败，已流出的部分正文 / 思考须丢弃，
    /// 前端清空本轮累积后重放（data: { discardedChars }）
    pub const ANSWER_RESET: &str = "answer.reset";
    /// 运行中追加输入已注入（B-04 guide）：data: { items: [{ id, text }] }。
    /// 前端据此把排队项移出队列，并在当前轮内插入带「本轮追加」标记的用户消息。
    pub const STEER_DRAINED: &str = "steer.drained";
}

/// 单条运行中追加输入的字节上限（对标 ZCode `MAX_TURN_STEER_INPUT_BYTES`）
pub const MAX_STEER_INPUT_BYTES: usize = 200_000;

/* ============ 步骤与载荷 ============ */

/// 步骤类型（与 types.ts StepKind 对齐；verify 仅存在于旧持久化数据，后端不再产生）
pub mod step_kind {
    pub const THINKING: &str = "thinking";
    pub const PLAN: &str = "plan";
    pub const TOOL_CALL: &str = "tool_call";
    pub const SKILL: &str = "skill";
    pub const COMMAND: &str = "command";
    pub const FILE_READ: &str = "file_read";
    pub const FILE_WRITE: &str = "file_write";
    /// 上下文压缩（A-04/B-03：轮内 microcompact / reactive 超窗恢复）
    pub const COMPACT: &str = "compact";
    /// 自动重试（B-01：请求失败，第 N 次重试）
    pub const RETRY: &str = "retry";
    /// 后台任务（B-06：run_command 后台启动 / task_output / task_stop）
    pub const BACKGROUND: &str = "background";
    /// 子代理（B-07：agent 工具启动卡 / 终态结果卡）
    pub const SUBAGENT: &str = "subagent";
}

/// 审批请求来源（B-07 子代理透传）：存在时前端把审批卡渲染到对应的子代理
/// 消息上，回包 `agent_confirm` 携带 `target` 路由回子代理循环（对标 ZCode
/// `interaction-origin.ts`——UI 只认识父会话，交互必须能在父界面响应并带来源）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentOrigin {
    pub agent_id: String,
    pub agent_type: String,
    pub description: String,
}

/// 审批结论（与 store.tsx ConfirmVerdict 对齐）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConfirmVerdict {
    Approved,
    Skipped,
    Rejected,
    /// 「始终允许（本项目）」：先落项目级 allow 规则，再按允许执行（B-13）；
    /// 仅 change 类审批卡提供，plan / question 按拒绝兜底。
    Always,
}

/// 确认通道的一次回包：verdict + 可选答案（ask_user_question 的 question 类请求携带）。
/// answers 形状：`{ "<题目原文>": ["选项A", "自由输入"] }`，缺键 / 空数组 = 该题跳过。
#[derive(Debug, Clone)]
pub struct ConfirmResponse {
    pub verdict: ConfirmVerdict,
    pub answers: Option<Value>,
}

/// 任务清单条目（plan 步骤；对标 TodoWrite）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanTodo {
    pub text: String,
    /// "pending" | "in_progress" | "completed"
    pub status: String,
}

/// 审批通道的一条请求（与 types.ts ConfirmRequest 对齐）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmRequest {
    pub step_id: String,
    /// "change"（写文件 / 命令）| "plan"（计划审批）| "question"（结构化追问）
    pub kind: &'static str,
    pub title: String,
    pub detail: String,
    /// change 类请求携带风险分级；计划审批固定 high
    #[serde(skip_serializing_if = "Option::is_none")]
    pub risk: Option<&'static str>,
    /// 项目级 allow 规则提示（B-13）：存在时审批卡显示「始终允许（本项目）」。
    /// 危险命令 / 无项目会话 / 无法生成规则主体时为 None。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule: Option<PermissionRuleHint>,
    /// question 类请求的问题载荷（ask_user_question 校验后的 questions 数组）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub questions: Option<Value>,
    /// 请求来源（B-07 子代理透传）：None = 当前会话自己的轮次
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<SubagentOrigin>,
}

/* ============ 检索记录（与 lib/types.ts Retrieval* 对齐） ============ */

/// 注入上下文的一个切片
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrievalHit {
    pub doc_id: String,
    pub doc_name: String,
    pub tokens: usize,
    pub score: f64,
    /// 命中的子切片 id（检索粒度）；content/title 为其所属分段（注入单元）
    pub chunk_id: String,
    /// 所属分段 id（旧数据无分段时为 None）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segment_id: Option<String>,
    /// 命中子切片的序号（文档内，从 1 起；证据卡展示与「在切片中定位」用）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_seq: Option<usize>,
    /// 所属分段的序号（旧数据无分段 / 旧会话消息时为 None）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segment_seq: Option<usize>,
    pub title: String,
    pub content: String,
    /// 命中分段内的图片清单（图片处理阶段 3；旧消息无该字段，前端回退解析
    /// content 中的 `kbimg:` 标记）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<HitImage>,
}

/// 一轮检索记录（随消息持久化）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrievalRecord {
    /// "explicit" | "auto"
    pub mode: String,
    pub bases: Vec<String>,
    pub top_n: usize,
    pub budget_tokens: usize,
    pub budget_approx: bool,
    pub hits: Vec<RetrievalHit>,
    pub dropped: usize,
}

/* ============ agent_run 输入 / 输出契约 ============ */

/// 已启用技能（load_skill 工具消费 SKILL.md 原文；description 进系统提示词清单，
/// 供模型自主判断任务与技能是否匹配）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRef {
    /// 技能 id（A-28：zip 技能包按 id 落盘到 data/skills/<id>/，load_skill 据此
    /// 返回 base directory；旧输入 / .md 技能可能缺省为空串）
    #[serde(default)]
    pub id: String,
    pub name: String,
    /// 技能一句话描述（旧输入可能缺省为空串）
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub content: Option<String>,
}

/// 本轮知识库检索计划（与 RetrievalPlan 对齐）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrievalPlan {
    /// "explicit" | "auto" | "none"
    pub mode: String,
    #[serde(default)]
    pub base_ids: Vec<String>,
    /// 前端契约字段（用户要求检索但无可检索范围）；后端以实际库名清单判定
    #[serde(default)]
    #[allow(dead_code)]
    pub requested_but_unavailable: bool,
}

/// agent_run 入参。注意：知识库快照与项目文件清单不跨 IPC——后端自 SQLite
/// 装载知识域、自 workspace_roots 扫描文件；完整请求上下文（含历史与本轮
/// user 消息）由前端 turns 传入，工具调用循环直接以它为对话历史。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunInput {
    pub session_id: String,
    /// 本轮对应的前端 assistant 消息 id（B-05 检查点归属；旧前端 / 无消息场景缺省，
    /// 此时写文件仍正常，只是不产生可回退检查点）
    #[serde(default)]
    pub message_id: Option<String>,
    /// 会话所属项目 id（B-13 项目级权限规则）：无项目会话为 None——不读写持久规则，
    /// 审批卡也不提供「始终允许（本项目）」。
    #[serde(default)]
    pub project_id: Option<String>,
    /// 权限模式："confirm" | "auto" | "full"
    pub mode: String,
    pub plan_mode: bool,
    pub retrieval_plan: RetrievalPlan,
    /// 项目关联的工作区根目录（绝对路径）
    #[serde(default)]
    pub workspace_roots: Vec<String>,
    #[serde(default)]
    pub context_window: Option<usize>,
    #[serde(default)]
    pub max_output: Option<usize>,
    /// 当前已用上下文 tokens（kb_search 召回预算计算锚点）
    #[serde(default)]
    pub used_tokens: usize,
    /// 供应商配置（baseUrl / apiFormat / apiKey）
    #[serde(default)]
    pub provider: Option<Value>,
    /// 模型配置（modelId / reasoningLevels / maxOutput…）
    #[serde(default)]
    pub model: Option<Value>,
    /// 本轮思考档位（模型档位原文；映射由 model.reasoningMaps 按档读取）
    #[serde(default)]
    pub thinking: String,
    /// 完整请求上下文（ChatTurn 形状：{role, content, refs?, ops?}；
    /// system 轮由后端 prompt 重建，这里的历史不含 system）
    #[serde(default)]
    pub turns: Vec<Value>,
    /// 已启用技能（SKILL.md 原文随行）
    #[serde(default)]
    pub skills: Vec<SkillRef>,
    /// 上一轮任务清单快照（前端从最近一条带过程流的消息回填；todo_read 的跨轮数据源）
    #[serde(default)]
    pub todos: Vec<PlanTodo>,
    /// 自动续轮标记（B-07 子代理汇总轮）：true 时轮首 drain 未取到任何通知
    /// 即直接返回 `ran:false`（无内容可汇总，不空跑模型请求）
    #[serde(default)]
    pub auto_continue: bool,
    /// 子代理归属（B-07）：本子代理轮启动的后台命令（run_in_background）归该
    /// 子代理所有——轮末 parked 判定与任务完成自动 resume 都按它路由。
    /// 前端不传；`subagent::build_child_input` 从子代理上下文填入。
    #[serde(default)]
    pub owner_agent_id: Option<String>,
    /// 子代理续接历史（B-07 `send_to_subagent`）：上次子循环的完整对话历史
    /// （去 System 段，含工具往返），续接轮在其后追加新指令继续。普通轮为 None。
    #[serde(default)]
    pub resume_history: Option<Vec<crate::net::ModelMessage>>,
}

/// 本轮真实写入的文件（产出页签与跨轮操作摘要的数据源）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WrittenFile {
    pub path: String,
    /// true = 新建；false = 覆盖 / 修改
    pub created: bool,
    /// 行数变化摘要（"+12 / -3"；新建为 "+N"）
    pub line_delta: String,
    /// 模型显式声明的过程文件（辅助脚本 / 中间数据；不进产出页）
    #[serde(default)]
    pub temporary: bool,
}

/// 本轮 tokens 用量（input 取最后一步的 prompt tokens ≈ 最终上下文；
/// output 为全轮各步之和）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsage {
    pub input_tokens: i64,
    pub output_tokens: i64,
    /// 最后一步的缓存命中输入 tokens（B-08：Anthropic `cache_read_input_tokens` /
    /// OpenAI `prompt_tokens_details.cached_tokens`；未上报为 0）
    pub cache_read_tokens: i64,
    /// 最后一步写入缓存的输入 tokens（Anthropic `cache_creation_input_tokens`；
    /// 其它协议为 0）
    pub cache_write_tokens: i64,
    /// usage 缺失走估算
    pub approx: bool,
    /// 首步首 token 延迟（毫秒）
    pub latency_ms: i64,
    /// 上下文构成分解（B-20）：按最后一个模型步的真实请求估算；
    /// 旧端点 / 空轮次为空数组（前端回退两行展示）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub breakdown: Vec<super::breakdown::ContextBreakdownItem>,
}

/// 智能体轮次执行结果（agent_run 的返回值）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnResult {
    /// false = 循环未产生任何模型步（进入前已中断等）
    pub ran: bool,
    pub interrupted: bool,
    /// 计划模式：计划被拒绝，本轮结束
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_rejected: Option<bool>,
    /// 任务清单终态（todo_write 推进）
    pub todos: Vec<PlanTodo>,
    pub duration_ms: i64,
    /// 最终回答全文（最后一个无工具调用模型步的正文）
    pub content: String,
    pub usage: TurnUsage,
    /// 本轮全部 kb_search 记录的合并（证据来源卡）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retrieval: Option<RetrievalRecord>,
    /// 本轮真实写入的工作区文件
    pub written: Vec<WrittenFile>,
    /// 端点不支持工具调用，已降级为纯对话
    pub tools_unsupported: bool,
    /// 本轮模型自主调用了 enter_plan_mode（前端据此把会话计划开关置真）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_entered: Option<bool>,
}

/// 空结果（进入前已中断等异常兜底；serde 形状单测亦复用）
#[allow(dead_code)]
pub fn idle_turn_result() -> TurnResult {
    TurnResult {
        ran: false,
        interrupted: false,
        plan_rejected: None,
        todos: Vec::new(),
        duration_ms: 0,
        content: String::new(),
        usage: TurnUsage {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            approx: true,
            latency_ms: 0,
            breakdown: Vec::new(),
        },
        retrieval: None,
        written: Vec::new(),
        tools_unsupported: false,
        plan_entered: None,
    }
}

/* ============ serde 形状单测（契约守护） ============ */

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn envelope_wire_shape_matches_typescript() {
        let envelope = Envelope {
            v: 1,
            sid: "s-1".into(),
            seq: 7,
            t: 1700000000000i64,
            ev_type: event::STEP_CREATED,
            data: json!({ "stepId": "thinking-1", "kind": "thinking", "title": "分析任务" }),
        };
        let value = serde_json::to_value(&envelope).unwrap();
        assert_eq!(
            value,
            json!({
                "v": 1,
                "sid": "s-1",
                "seq": 7,
                "t": 1700000000000i64,
                "type": "step.created",
                "data": { "stepId": "thinking-1", "kind": "thinking", "title": "分析任务" },
            })
        );
    }

    #[test]
    fn confirm_request_wire_shape() {
        let req = ConfirmRequest {
            step_id: "command-3".into(),
            kind: "change",
            title: "执行命令".into(),
            detail: "rm -rf dist".into(),
            risk: Some("high"),
            rule: None,
            questions: None,
            origin: None,
        };
        assert_eq!(
            serde_json::to_value(&req).unwrap(),
            json!({
                "stepId": "command-3",
                "kind": "change",
                "title": "执行命令",
                "detail": "rm -rf dist",
                "risk": "high",
            })
        );
        // risk / rule / questions / origin 缺省时键不出现在 JSON 里（与 JSON.stringify 的 undefined 行为一致）
        let req = ConfirmRequest { step_id: "x".into(), kind: "plan", title: "计划审批".into(), detail: String::new(), risk: None, rule: None, questions: None, origin: None };
        let value = serde_json::to_value(&req).unwrap();
        assert!(
            value.get("risk").is_none()
                && value.get("rule").is_none()
                && value.get("questions").is_none()
                && value.get("origin").is_none()
        );
        // change 类请求携带项目规则提示（B-13：前端卡片据此显示「始终允许（本项目）」）
        let req = ConfirmRequest {
            step_id: "command-4".into(),
            kind: "change",
            title: "执行命令".into(),
            detail: "npm run build".into(),
            risk: Some("medium"),
            rule: Some(PermissionRuleHint {
                tool: "run_command".into(),
                rule_content: Some("npm run build:*".into()),
                label: "运行命令「npm run build」".into(),
            }),
            questions: None,
            origin: None,
        };
        let value = serde_json::to_value(&req).unwrap();
        assert_eq!(value["rule"]["tool"], "run_command");
        assert_eq!(value["rule"]["ruleContent"], "npm run build:*");
        assert_eq!(value["rule"]["label"], "运行命令「npm run build」");
        // question 类请求携带问题载荷（前端 QuestionConfirmCard 消费）
        let req = ConfirmRequest {
            step_id: "t-1".into(),
            kind: "question",
            title: "向用户提问".into(),
            detail: String::new(),
            risk: None,
            rule: None,
            questions: Some(json!([{ "question": "选哪个方案？", "header": "方案", "options": [{ "label": "A", "description": "" }], "multiSelect": false }])),
            origin: None,
        };
        let value = serde_json::to_value(&req).unwrap();
        assert_eq!(value["questions"][0]["header"], "方案");
    }

    #[test]
    fn confirm_request_origin_wire_shape() {
        // B-07 子代理来源：origin 携带 agentId / agentType / description
        let req = ConfirmRequest {
            step_id: "command-9".into(),
            kind: "change",
            title: "写入文件".into(),
            detail: "report.md".into(),
            risk: Some("medium"),
            rule: None,
            questions: None,
            origin: Some(SubagentOrigin {
                agent_id: "sub-1-2".into(),
                agent_type: "general-purpose".into(),
                description: "调研 A 库".into(),
            }),
        };
        let value = serde_json::to_value(&req).unwrap();
        assert_eq!(value["origin"]["agentId"], "sub-1-2");
        assert_eq!(value["origin"]["agentType"], "general-purpose");
        assert_eq!(value["origin"]["description"], "调研 A 库");
    }

    #[test]
    fn confirm_verdict_accepts_always() {
        let verdict: ConfirmVerdict = serde_json::from_value(json!("always")).unwrap();
        assert_eq!(verdict, ConfirmVerdict::Always);
        assert_eq!(serde_json::to_value(verdict).unwrap(), json!("always"));
        // 既有三态不变
        assert_eq!(
            serde_json::from_value::<ConfirmVerdict>(json!("approved")).unwrap(),
            ConfirmVerdict::Approved
        );
    }

    #[test]
    fn agent_run_input_deserializes_camel_case() {
        let input: AgentRunInput = serde_json::from_value(json!({
            "sessionId": "s-1",
            "projectId": "p-1",
            "mode": "auto",
            "planMode": false,
            "retrievalPlan": { "mode": "auto", "baseIds": ["b1"], "requestedButUnavailable": false },
            "workspaceRoots": ["D:/proj"],
            "contextWindow": 128000,
            "maxOutput": null,
            "usedTokens": 1234,
            "thinking": "high",
            "reasoningMapping": "",
            "turns": [
                { "role": "user", "content": "修复登录报错", "refs": [{ "kind": "skill", "name": "commit", "id": "sk-1" }] }
            ],
            "skills": [{ "name": "commit", "content": "---\n说明" }]
        }))
        .unwrap();
        assert_eq!(input.session_id, "s-1");
        assert_eq!(input.project_id.as_deref(), Some("p-1"), "projectId 项目级权限规则归属");
        assert_eq!(input.retrieval_plan.base_ids, vec!["b1".to_string()]);
        assert_eq!(input.turns[0]["role"], "user");
        assert_eq!(input.skills[0].name, "commit");
        assert_eq!(input.thinking, "high");
        assert!(input.max_output.is_none());
        assert_eq!(input.used_tokens, 1234);
        assert!(input.todos.is_empty(), "todos 缺省为空（旧输入兼容）");
    }

    #[test]
    fn turn_result_wire_shape_optionals() {
        let result = TurnResult {
            ran: true,
            interrupted: false,
            plan_rejected: None,
            todos: vec![PlanTodo { text: "定位".into(), status: "completed".into() }],
            duration_ms: 4200,
            content: "已完成".into(),
            usage: TurnUsage {
                input_tokens: 1200,
                output_tokens: 340,
                cache_read_tokens: 1024,
                cache_write_tokens: 128,
                approx: false,
                latency_ms: 800,
                breakdown: vec![crate::agent::breakdown::ContextBreakdownItem {
                    source: crate::agent::breakdown::SOURCE_SYSTEM,
                    chars: 400,
                    tokens: 120,
                }],
            },
            retrieval: None,
            written: vec![WrittenFile {
                path: "index.html".into(),
                created: true,
                line_delta: "+938".into(),
                temporary: false,
            }],
            tools_unsupported: false,
            plan_entered: None,
        };
        let value = serde_json::to_value(&result).unwrap();
        assert_eq!(value["content"], "已完成");
        assert_eq!(value["todos"][0]["status"], "completed");
        assert_eq!(value["usage"]["inputTokens"], 1200);
        assert_eq!(value["usage"]["cacheReadTokens"], 1024);
        assert_eq!(value["usage"]["cacheWriteTokens"], 128);
        assert_eq!(value["usage"]["approx"], false);
        assert_eq!(value["usage"]["breakdown"][0]["source"], "system");
        assert_eq!(value["usage"]["breakdown"][0]["chars"], 400);
        assert_eq!(value["written"][0]["lineDelta"], "+938");
        assert_eq!(value["written"][0]["temporary"], false);
        assert!(value.get("planRejected").is_none());
        assert!(value.get("retrieval").is_none());
        assert!(value.get("planEntered").is_none(), "未进入计划模式时不产生 planEntered 键");

        // planRejected = Some(true) 时键必须出现（前端按真值分支）
        let rejected = TurnResult {
            plan_rejected: Some(true),
            ..idle_turn_result()
        };
        let value = serde_json::to_value(&rejected).unwrap();
        assert_eq!(value["planRejected"], true);
    }

    #[test]
    fn verdict_deserializes_lowercase() {
        assert_eq!(
            serde_json::from_value::<ConfirmVerdict>(json!("approved")).unwrap(),
            ConfirmVerdict::Approved
        );
        assert_eq!(
            serde_json::from_value::<ConfirmVerdict>(json!("skipped")).unwrap(),
            ConfirmVerdict::Skipped
        );
        assert_eq!(
            serde_json::from_value::<ConfirmVerdict>(json!("rejected")).unwrap(),
            ConfirmVerdict::Rejected
        );
    }

    #[test]
    fn retrieval_record_wire_shape() {
        let record = RetrievalRecord {
            mode: "auto".into(),
            bases: vec!["产品资料库".into()],
            top_n: 5,
            budget_tokens: 8000,
            budget_approx: true,
            hits: vec![RetrievalHit {
                doc_id: "d1".into(),
                doc_name: "白皮书.md".into(),
                tokens: 320,
                score: 0.87,
                chunk_id: "c1".into(),
                segment_id: Some("s1".into()),
                chunk_seq: Some(3),
                segment_seq: Some(2),
                title: "权限模型".into(),
                content: "……".into(),
                images: Vec::new(),
            }],
            dropped: 2,
        };
        let value = serde_json::to_value(&record).unwrap();
        assert_eq!(
            value["hits"][0],
            json!({
                "docId": "d1", "docName": "白皮书.md", "tokens": 320, "score": 0.87,
                "chunkId": "c1", "segmentId": "s1", "chunkSeq": 3, "segmentSeq": 2,
                "title": "权限模型", "content": "……",
            })
        );
        assert_eq!(value["budgetApprox"], true);
        assert_eq!(value["topN"], 5);
        // 旧数据（无分段）不产生 segmentId / 序号键
        let legacy = RetrievalHit {
            doc_id: "d1".into(),
            doc_name: "白皮书.md".into(),
            tokens: 320,
            score: 0.87,
            chunk_id: "c1".into(),
            segment_id: None,
            chunk_seq: None,
            segment_seq: None,
            title: "权限模型".into(),
            content: "……".into(),
            images: Vec::new(),
        };
        let legacy_value = serde_json::to_value(&legacy).unwrap();
        assert!(legacy_value.get("segmentId").is_none());
        assert!(legacy_value.get("chunkSeq").is_none());
        assert!(legacy_value.get("segmentSeq").is_none());
        assert!(legacy_value.get("images").is_none(), "空图片清单不产生键");
    }

    #[test]
    fn retrieval_hit_images_wire_shape() {
        let hit = RetrievalHit {
            doc_id: "d1".into(),
            doc_name: "白皮书.md".into(),
            tokens: 320,
            score: 0.87,
            chunk_id: "c1".into(),
            segment_id: None,
            chunk_seq: None,
            segment_seq: None,
            title: "架构".into(),
            content: "![图 1](kbimg:d1/img-a.png)".into(),
            images: vec![HitImage {
                image_id: "img-a.png".into(),
                alt: "图 1 · 第 3 页 · 架构图".into(),
                page_no: Some(3),
                mime: "image/png".into(),
                width: Some(1280),
                height: Some(720),
            }],
        };
        let value = serde_json::to_value(&hit).unwrap();
        assert_eq!(
            value["images"][0],
            json!({
                "imageId": "img-a.png", "alt": "图 1 · 第 3 页 · 架构图",
                "pageNo": 3, "mime": "image/png", "width": 1280, "height": 720,
            })
        );
        // 可空字段缺省时不出键
        let image = serde_json::to_value(HitImage {
            image_id: "img-b.jpg".into(),
            alt: "图 2".into(),
            page_no: None,
            mime: "image/jpeg".into(),
            width: None,
            height: None,
        })
        .unwrap();
        assert_eq!(image, json!({ "imageId": "img-b.jpg", "alt": "图 2", "mime": "image/jpeg" }));
    }
}
