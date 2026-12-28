//! 子代理（B-07，对标 ZCode `subagent/` + `runtime/methods/subagent.ts`）：
//! `agent` 工具在本会话内启动**后台独立子循环**——独立历史 / 工具面 / 权限收敛，
//! 完成后报告经 `<task-notification>` 注入父会话下一轮（model-only）。
//!
//! 不变量（移植自 ZCode，不可走样）：
//! - `agent` 永不出现在子代理工具面（防递归，`tool-policy.ts` +
//!   `subagents.enabled=false` 同义）；`enter/exit_plan_mode` 一并强制剔除
//!   （子代理没有计划审批恢复面，等待会卡死）；
//! - 权限模式继承父会话（省略即 parentMode，`resolveSubagentPermissionMode`）；
//!   审批经 confirm 通道路由回父会话界面（`deriveChildClientPorts`——UI 只认识
//!   父会话），子代理请求带 `origin` 来源标注；
//! - 启动回执 = 占位符 + 「通知到达前对结果一无所知」防预测声明（`agent.ts:205`）；
//! - 完成通知 claim-once（`task.notified`）；同一子代理可多轮通知（续接 /
//!   parked → resume，ZCode「the same task-id may notify more than once」）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, Notify};

use super::protocol::{AgentRunInput, ConfirmResponse, SubagentOrigin, TurnResult, TurnUsage};
use crate::agent::TurnRuntime;
use crate::db;

/* ============ 配置 ============ */

/// kv 键（设置 → 扩展管理 → 子代理；默认开启，对齐 ZCode includeAgent 主路径）
pub const CONFIG_KEY: &str = "fangcun-subagents";

/// 子代理类型的专属模型规则（B-07，对标 ZCode `AgentProfile.modelSelection`：
/// 模型 + 推理档位绑在同一个 selection 里；省略 = 跟随会话）
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentModelRule {
    /// 供应商下的模型 id（前端 ModelConfig.id；请求与用量都走它）
    pub model_id: String,
    /// 思考档位（空 = 跟随会话档位；配置档位不在该模型 reasoningLevels 时归一为空）
    #[serde(default)]
    pub thinking: String,
}

/// 自定义子代理定义（设置 → 扩展管理 → 子代理 → 新建 / 编辑）。
/// 存 kv `fangcun-subagents` v3 的 `agents` 数组；后端每次启动子代理时现读，
/// 修改从下一次 `agent` 调用生效（已运行的子代理持有注册时快照）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentAgentDef {
    /// 稳定 id（前端生成；`models` 规则按它索引，重命名不丢模型）
    #[serde(default)]
    pub id: String,
    /// 模型可见的类型名（也是 `agent` 工具的 subagent_type；3–50 个 ASCII 字母/数字/连字符）
    #[serde(default)]
    pub name: String,
    /// 展示给模型的简短说明
    #[serde(default)]
    pub description: String,
    /// 身份色（[`SUBAGENT_COLORS`]；非法值读取时回退 blue）
    #[serde(default)]
    pub color: String,
    /// 可用工具白名单；None / 空 = 默认所有权限（继承全部可委派工具）
    #[serde(default)]
    pub tools: Option<Vec<String>>,
    /// 子代理系统提示词（必填；注入子代理提示词的「角色说明」段）
    #[serde(default)]
    pub prompt: String,
}

/// 身份色枚举（对标 ZCode `AgentColor`；顺序即设置页色板顺序）
pub const SUBAGENT_COLORS: &[&str] = &[
    "yellow", "red", "orange", "green", "cyan", "blue", "purple", "pink",
];

/// 自定义子代理上限（防单个 kv 值无限膨胀）
pub const MAX_CUSTOM_AGENTS: usize = 50;
/// 自定义系统提示词上限（防御手改 kv；前端同样校验）
pub const MAX_AGENT_PROMPT_CHARS: usize = 20_000;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentConfig {
    /// 读取时统一归一到当前版本（旧库无该字段也不影响反序列化）
    #[serde(default = "current_config_version")]
    pub version: u8,
    /// 缺字段视为开启（与无数据默认一致；坏形状不整体失效）
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// 模型规则键 → 专属模型（内置类型用类型名；自定义子代理用稳定 id；
    /// 缺省 = 跟随会话）。对齐 ZCode：模型在设置 / profile 层统一决定，
    /// 不进 Agent 工具入参——「若把调用级 model 暴露给父模型，历史 tool call
    /// 会持续生成旧 override 并覆盖当前配置」（contracts/tools/agent.ts:27）。
    #[serde(default)]
    pub models: std::collections::BTreeMap<String, SubagentModelRule>,
    /// 自定义子代理定义（v3 新增；v1 / v2 读取时补空数组）
    #[serde(default)]
    pub agents: Vec<SubagentAgentDef>,
}

impl Default for SubagentConfig {
    fn default() -> Self {
        Self {
            version: 3,
            enabled: true,
            models: Default::default(),
            agents: Vec::new(),
        }
    }
}

fn current_config_version() -> u8 {
    3
}

fn default_true() -> bool {
    true
}

/// 读子代理配置：无数据 = 默认开启；坏 JSON / 坏形状回退默认（不整体失效）；
/// 旧 v1 / v2（无 agents）按空列表补齐；自定义定义逐条归一（见 `normalize_agents`）
pub fn load_config(conn: &rusqlite::Connection) -> SubagentConfig {
    let Ok(Some(raw)) = db::kv_get(conn, CONFIG_KEY) else {
        return SubagentConfig::default();
    };
    let mut config: SubagentConfig = serde_json::from_str(&raw).unwrap_or_default();
    config.version = 3;
    config.agents = normalize_agents(std::mem::take(&mut config.agents));
    config
}

/// 描述压成单行（父提示词按「- name: desc」逐行列出，换行会破坏格式）
fn single_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 自定义子代理归一（后端防御手改 kv；前端保存前已做同样校验）：
/// - 丢弃 name / description / prompt 为空或名称非法的条目；
/// - 名称拒绝内置保留名与重复（大小写不敏感，先到先得）；
/// - id 缺失用 `custom-<name>` 兜底，重复 id 先到先得；
/// - 颜色非法回退 blue；tools 去空去重、空数组合并为 None；prompt 超长截断。
fn normalize_agents(agents: Vec<SubagentAgentDef>) -> Vec<SubagentAgentDef> {
    let mut out: Vec<SubagentAgentDef> = Vec::new();
    let mut names: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for mut agent in agents {
        agent.name = agent.name.trim().to_string();
        agent.description = single_line(&agent.description);
        agent.prompt = agent.prompt.trim().to_string();
        if agent.name.is_empty() || agent.description.is_empty() || agent.prompt.is_empty() {
            continue;
        }
        if agent.name.len() < 3
            || agent.name.len() > 50
            || !agent
                .name
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
        {
            eprintln!(
                "[subagent] 忽略名称非法的自定义子代理「{}」（只允许 3–50 个字母 / 数字 / 连字符）",
                agent.name
            );
            continue;
        }
        let lower = agent.name.to_ascii_lowercase();
        if matches!(lower.as_str(), "general-purpose" | "explore") || !names.insert(lower) {
            eprintln!(
                "[subagent] 忽略与内置/其它自定义子代理重名的条目「{}」",
                agent.name
            );
            continue;
        }
        agent.id = agent.id.trim().to_string();
        if agent.id.is_empty() {
            agent.id = format!("custom-{}", agent.name.to_ascii_lowercase());
        }
        if !ids.insert(agent.id.to_ascii_lowercase()) {
            eprintln!(
                "[subagent] 忽略重复 id「{}」的自定义子代理「{}」",
                agent.id, agent.name
            );
            continue;
        }
        if !SUBAGENT_COLORS.contains(&agent.color.as_str()) {
            agent.color = "blue".to_string();
        }
        let tools = agent.tools.take().map(|tools| {
            let mut seen = std::collections::HashSet::new();
            tools
                .into_iter()
                .map(|tool| tool.trim().to_string())
                .filter(|tool| !tool.is_empty() && seen.insert(tool.clone()))
                .collect::<Vec<_>>()
        });
        // 空数组与 None 同义：默认所有权限
        agent.tools = tools.filter(|tools| !tools.is_empty());
        if agent.prompt.chars().count() > MAX_AGENT_PROMPT_CHARS {
            agent.prompt = truncate_chars(&agent.prompt, MAX_AGENT_PROMPT_CHARS);
        }
        out.push(agent);
        if out.len() >= MAX_CUSTOM_AGENTS {
            break;
        }
    }
    out
}

/* ============ Profile（内建两种 + 自定义） ============ */

/// 子代理类型解析结果（对标 ZCode `AgentProfile` 的方寸阁子集）
#[derive(Debug, Clone)]
pub struct SubagentProfile {
    /// 模型可见类型名（内置 general-purpose / explore；自定义 = 定义名）
    pub name: String,
    /// 展示给父模型的简短说明
    pub description: String,
    /// 专属模型规则的配置键（内置类型 = 类型名；自定义 = 定义 id；
    /// `fangcun-subagents` kv 的 `models` 表按它查找；无规则 = 跟随会话）
    pub model_key: String,
    /// 身份色（8 色枚举；设置页与聊天摘要用）
    pub color: String,
    /// 工具白名单；None = 继承全部可委派工具（递归 / 计划 / 会话控制仍强制剔除）
    pub tools: Option<Vec<String>>,
    /// 自定义系统提示词（自定义子代理必填；内置为 None）
    pub system_prompt: Option<String>,
    /// explore 只读类型（工具白名单 + 只读纪律段）
    pub read_only: bool,
}

fn general_purpose_profile() -> SubagentProfile {
    SubagentProfile {
        name: "general-purpose".to_string(),
        description: "通用子代理：继承当前会话工具面（计划与递归启动除外），适合多步调研、跨文件分析与执行类子任务".to_string(),
        model_key: "general-purpose".to_string(),
        color: "blue".to_string(),
        tools: None,
        system_prompt: None,
        read_only: false,
    }
}

fn explore_profile() -> SubagentProfile {
    SubagentProfile {
        name: "explore".to_string(),
        description:
            "只读探索：快速检索文件 / 代码 / 知识库与联网查询，绝不写入或执行有副作用的命令"
                .to_string(),
        model_key: "explore".to_string(),
        color: "cyan".to_string(),
        tools: Some(EXPLORE_TOOLS.iter().map(|tool| tool.to_string()).collect()),
        system_prompt: None,
        read_only: true,
    }
}

/// 内建类型清单（对标 ZCode `profile.ts::normalizeAgentProfiles` 的内建两条）
pub fn builtin_profiles() -> Vec<SubagentProfile> {
    vec![general_purpose_profile(), explore_profile()]
}

/// 可用类型清单：内置两种 + 配置中的自定义子代理（设置页 / 父提示词 / 启动解析共用）
pub fn available_profiles(config: &SubagentConfig) -> Vec<SubagentProfile> {
    let mut profiles = builtin_profiles();
    profiles.extend(config.agents.iter().map(|agent| SubagentProfile {
        name: agent.name.clone(),
        description: agent.description.clone(),
        model_key: agent.id.clone(),
        color: agent.color.clone(),
        tools: agent.tools.clone(),
        system_prompt: Some(agent.prompt.clone()),
        read_only: false,
    }));
    profiles
}

/// 解析 subagent_type：内置名 / 自定义名（均大小写不敏感）→ profile；
/// 未知类型报错并列出可用类型（ZCode UNKNOWN_AGENT_TYPE 口径）。
/// 名称由前端与 `normalize_agents` 双重约束（ASCII 字母 / 数字 / 连字符），
/// 不存在空白注入提示词行的路径。
pub fn resolve_profile(
    config: &SubagentConfig,
    subagent_type: &str,
) -> Result<SubagentProfile, String> {
    let wanted = subagent_type.trim();
    if wanted.is_empty() {
        return Ok(general_purpose_profile());
    }
    let profiles = available_profiles(config);
    if let Some(profile) = profiles
        .iter()
        .find(|profile| profile.name.eq_ignore_ascii_case(wanted))
    {
        return Ok(profile.clone());
    }
    let known: Vec<String> = profiles.into_iter().map(|profile| profile.name).collect();
    Err(format!(
        "未知的子代理类型「{wanted}」。可用类型：{}。",
        known.join(" / ")
    ))
}


/* ============ 专属模型解析 ============ */

/// 专属模型解析产物：provider / model 配置（JSON，形状与父轮入参同源）+ 归一后的思考档位
#[derive(Debug, Clone)]
pub struct ModelOverride {
    pub provider: Value,
    pub model: Value,
    pub thinking: String,
}

/// 模型 JSON 的生成类判定（与前端 `isGenerativeModel` 同口径：llm / vlm）
fn is_generative_model(model: &Value) -> bool {
    matches!(
        model.get("category").and_then(Value::as_str),
        Some("llm") | Some("vlm")
    )
}

/// 档位归一：模型配置了 reasoningLevels 时，空值 / 失效值回退默认最高档
/// （空值只会在父轮也没有档位时出现；正常「跟随会话」由调用方先取父档位）；
/// 未配置档位表时保留原值（与旧映射兼容，由注入层决定是否发送）。
fn normalize_thinking(thinking: &str, model: &Value) -> String {
    let levels = crate::reasoning::levels_of(model);
    if levels.is_empty() {
        return thinking.to_string();
    }
    let wanted = thinking.trim();
    if wanted.is_empty() {
        return crate::reasoning::default_level(model);
    }
    if levels.iter().any(|level| level == wanted) {
        wanted.to_string()
    } else {
        let fallback = crate::reasoning::default_level(model);
        eprintln!(
            "[reasoning] 子代理档位「{wanted}」不在模型档位表（{}）内，已回退默认最高档「{fallback}」",
            levels.join(" / ")
        );
        fallback
    }
}

/// 在 providers 配置里查找指定模型 id 的启用生成模型（供应商与模型都需启用）
fn find_model_config<'a>(providers: &'a [Value], model_id: &str) -> Option<(&'a Value, &'a Value)> {
    for provider in providers {
        let enabled = provider
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !enabled {
            continue;
        }
        let Some(models) = provider.get("models").and_then(Value::as_array) else {
            continue;
        };
        for model in models {
            if model.get("id").and_then(Value::as_str) == Some(model_id)
                && model
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                && is_generative_model(model)
            {
                return Some((provider, model));
            }
        }
    }
    None
}

/// 解析子代理类型的专属模型（B-07，对标 ZCode `resolveSubagentSelection`）：
/// - 无规则 → `Ok(None)`：跟随会话模型（默认）；
/// - 有规则 → 从 providers 表解析（供应商 / 模型都需启用且为生成类）；
///   **解析失败不静默回退**（ZCode subagent-selection.ts:100「解析失败不能落回
///   父模型」），返回 Err 由调用方转为工具错误，让父模型 / 用户知道配置已失效。
/// 思考档位：规则空 = 跟随会话档位；档位不在新模型档位表时归一为空。
pub fn resolve_profile_model(
    conn: &rusqlite::Connection,
    profile: &SubagentProfile,
    parent_thinking: &str,
) -> Result<Option<ModelOverride>, String> {
    let config = load_config(conn);
    let Some(rule) = config.models.get(&profile.model_key) else {
        return Ok(None);
    };
    let providers: Vec<Value> =
        db::read_json_list(conn, "SELECT data FROM providers ORDER BY position", [])
            .map_err(|error| format!("读取模型配置失败：{error}"))?;
    let Some((provider, model)) = find_model_config(&providers, &rule.model_id) else {
        return Err(format!(
            "子代理类型「{}」配置的专属模型已不可用（被删除或停用）。请在设置 → 扩展管理 → 子代理中重新选择，或改回「跟随会话」。",
            profile.name
        ));
    };
    let wanted_thinking = if rule.thinking.is_empty() {
        parent_thinking
    } else {
        &rule.thinking
    };
    Ok(Some(ModelOverride {
        provider: provider.clone(),
        model: model.clone(),
        thinking: normalize_thinking(wanted_thinking, model),
    }))
}

/// 类型显示名 → 专属模型展示名（modelId）映射（父会话系统提示词的类型清单
/// 标注用；未配置或配置不可用的类型不出现）。内置与自定义统一按 profile.model_key。
pub fn model_labels_by_name(
    conn: &rusqlite::Connection,
) -> std::collections::HashMap<String, String> {
    let config = load_config(conn);
    if config.models.is_empty() {
        return Default::default();
    }
    let providers: Vec<Value> =
        db::read_json_list(conn, "SELECT data FROM providers ORDER BY position", [])
            .unwrap_or_default();
    let mut labels = std::collections::HashMap::new();
    for profile in available_profiles(&config) {
        if let Some(rule) = config.models.get(&profile.model_key) {
            if let Some((_, model)) = find_model_config(&providers, &rule.model_id) {
                let name = model
                    .get("modelId")
                    .and_then(Value::as_str)
                    .unwrap_or(&rule.model_id);
                labels.insert(profile.name, name.to_string());
            }
        }
    }
    labels
}

/* ============ 工具面裁剪 ============ */

/// 子代理工具白名单（explore 只读面）：文件检索 / 读取 / 知识库 / 任务清单 /
/// 技能装载 / 后台输出读取 / 联网——不含写入、命令与 MCP（对齐 ZCode Explore
/// 固定 tools 列表语义）
pub const EXPLORE_TOOLS: &[&str] = &[
    "list_files",
    "glob",
    "grep",
    "read_file",
    "kb_list",
    "kb_search",
    "todo_write",
    "todo_read",
    "load_skill",
    "task_output",
    "web_fetch",
    "web_search",
    "browser_snapshot",
];

/// 子代理强制剔除：递归启动 + 计划审批（ZCode `isSubagentDispatchToolName` +
/// `SUBAGENT_CHILD_FORCED_DISALLOWED_TOOLS`）
pub fn is_disallowed_in_child(name: &str) -> bool {
    // ZCode `subagent/tool-policy.ts` isSubagentDispatchToolName：子代理不能再派发
    // 子代理，也不能续接别的子代理；计划模式的进入 / 退出一并剔除；
    // 会话控制（B-15）同样不注入子代理，防跨会话递归与权限绕过
    matches!(
        name,
        "agent"
            | "send_to_subagent"
            | "enter_plan_mode"
            | "exit_plan_mode"
            | "list_sessions"
            | "send_to_session"
            | "wait_sessions"
    )
}

/// 按子代理 profile 裁剪工具面（registry 产物 → 子代理可用面）：
/// 强制剔除递归 / 计划 / 会话控制 → explore 只读白名单 → 自定义工具白名单
/// （None = 默认所有权限）。未知工具名（如知识库关闭时的 kb_search）不会存在于
/// registry，自然被忽略。
pub fn filter_child_tools(
    specs: Vec<crate::net::ToolSpec>,
    child: &super::r#loop::ChildContext,
) -> Vec<crate::net::ToolSpec> {
    specs
        .into_iter()
        .filter(|spec| {
            if is_disallowed_in_child(&spec.name) {
                return false;
            }
            if child.read_only && !EXPLORE_TOOLS.contains(&spec.name.as_str()) {
                return false;
            }
            match &child.tools {
                Some(allowed) => allowed.iter().any(|name| name == &spec.name),
                None => true,
            }
        })
        .collect()
}

/* ============ 设置页工具目录（自定义子代理） ============ */

/// 自定义子代理可选工具目录（设置页 UI 与运行时白名单同一事实源）：
/// ZCode 同款 9 个核心工具（Read / Grep / Glob / Bash / Edit / Write /
/// WebFetch / WebSearch / TodoWrite）+ 知识库 / 技能 / 任务清单读取 /
/// 后台任务输出控制。MCP 工具不在此列（随「默认所有权限」动态并入）。
/// 元组：工具名 / 中文标签 / 分组 / 风险。
pub const CUSTOM_TOOL_CATALOG: &[(&str, &str, &str, &str)] = &[
    ("read_file", "读取文件", "文件", "low"),
    ("grep", "内容检索", "文件", "low"),
    ("glob", "文件匹配", "文件", "low"),
    ("run_command", "执行命令", "执行", "medium"),
    ("edit_file", "编辑文件", "写入", "medium"),
    ("write_file", "写入文件", "写入", "medium"),
    ("web_fetch", "抓取网页", "联网", "medium"),
    ("web_search", "联网搜索", "联网", "low"),
    ("kb_search", "知识库检索", "知识", "low"),
    ("load_skill", "装载技能", "知识", "low"),
    ("todo_write", "更新任务清单", "任务", "low"),
    ("todo_read", "读取任务清单", "任务", "low"),
    ("task_output", "读取后台输出", "任务", "low"),
    ("task_stop", "停止后台任务", "任务", "low"),
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentToolInfo {
    pub name: String,
    pub label: String,
    pub group: String,
    pub risk: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentBuiltinInfo {
    pub name: String,
    pub description: String,
    pub color: String,
    /// None = 全部工具（general-purpose）；Some = 固定白名单（explore）
    pub tools: Option<Vec<String>>,
    pub read_only: bool,
}

/// 设置页目录：工具候选 + 内置子智能体展示信息（名称 / 描述 / 颜色 / 工具口径）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentCatalog {
    pub tools: Vec<SubagentToolInfo>,
    pub builtin: Vec<SubagentBuiltinInfo>,
}

pub fn tool_catalog() -> Vec<SubagentToolInfo> {
    CUSTOM_TOOL_CATALOG
        .iter()
        .map(|(name, label, group, risk)| SubagentToolInfo {
            name: name.to_string(),
            label: label.to_string(),
            group: group.to_string(),
            risk: risk.to_string(),
        })
        .collect()
}

pub fn catalog() -> SubagentCatalog {
    SubagentCatalog {
        tools: tool_catalog(),
        builtin: builtin_profiles()
            .into_iter()
            .map(|profile| SubagentBuiltinInfo {
                name: profile.name,
                description: profile.description,
                color: profile.color,
                tools: profile.tools,
                read_only: profile.read_only,
            })
            .collect(),
    }
}

/* ============ 状态与注册表 ============ */

/// 任务 ID 序列（进程内全局；ID 形如 `sub-<pid>-<seq>`）
static SUBAGENT_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// 容量上限（仿 B-06 BackgroundHub）
pub const MAX_RUNNING_PER_SESSION: usize = 4;
pub const MAX_RUNNING_TOTAL: usize = 8;
/// 终态保留（供通知 drain / 面板回看；未领取通知的不裁剪）
pub const MAX_TERMINAL_PER_SESSION: usize = 10;
pub const MAX_TERMINAL_TOTAL: usize = 30;
/// 系统提示词列出的运行中子代理上限
pub const MAX_SESSION_LINES: usize = 8;
/// 每轮 seq / stepId 的偏移基数（跨轮唯一：round 递增后互不重叠）
const ROUND_SEQ_BASE: i64 = 100_000;
const ROUND_STEP_BASE: i64 = 1_000;

/// 子代理状态。parked = 本轮已产出中间报告，但子代理自己启动的后台命令仍在
/// 运行（ZCode `waitForChildRunEnd`：有后台工作不终态，任务完成自动 resume）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubagentStatus {
    Running,
    Parked,
    Completed,
    Failed,
    Cancelled,
}

impl SubagentStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            SubagentStatus::Running => "running",
            SubagentStatus::Parked => "parked",
            SubagentStatus::Completed => "completed",
            SubagentStatus::Failed => "failed",
            SubagentStatus::Cancelled => "cancelled",
        }
    }

    /// 时间线 / 通知用的中文短词
    pub fn label_cn(self) -> &'static str {
        match self {
            SubagentStatus::Running => "运行中",
            SubagentStatus::Parked => "等待后台任务",
            SubagentStatus::Completed => "已完成",
            SubagentStatus::Failed => "失败",
            SubagentStatus::Cancelled => "已停止",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            SubagentStatus::Completed | SubagentStatus::Failed | SubagentStatus::Cancelled
        )
    }
}

/// `send_to_subagent` 的投递方式（对齐 ZCode `SubagentSendMessageResult` 的
/// steered / queued(new_turn) / resumed_background；前端面板据此决定是追加
/// 到当前轮还是开新轮）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SendDelivery {
    /// 运行中：steer 进当前轮
    Steered,
    /// parked：带着消息起下一轮
    NewTurn,
    /// 已结束（含已停止）：带着消息在后台恢复
    Resumed,
}

impl SendDelivery {
    pub fn as_str(self) -> &'static str {
        match self {
            SendDelivery::Steered => "steered",
            SendDelivery::NewTurn => "new_turn",
            SendDelivery::Resumed => "resumed",
        }
    }
}

/// 一条待注入的子代理通知（结构化 + XML 文本双轨：结构化给父时间线结果卡，
/// XML 文本进 `<task-notification>` 注入消息）
#[derive(Debug, Clone)]
pub struct SubagentNotice {
    pub agent_id: String,
    pub agent_type: String,
    pub description: String,
    pub parent_tool_call_id: String,
    pub status: SubagentStatus,
    pub duration_ms: u64,
    pub tool_uses: u32,
    pub total_tokens: Option<i64>,
    pub report: Option<String>,
    pub error: Option<String>,
    pub text: String,
}

struct SubagentState {
    status: SubagentStatus,
    started_at: Instant,
    finished_at: Option<Instant>,
    /// 最近一轮报告（续接 / parked → resume 逐轮覆盖为最新）
    report: Option<String>,
    /// 累计轮次报告（前端消息正文按轮拼接展示）
    reports: Vec<String>,
    error: Option<String>,
    usage: Option<TurnUsage>,
    tool_uses: u32,
    notice: Option<SubagentNotice>,
    notified: bool,
    /// 已完成的子循环轮数（下一轮 round = 该值 + 1；seq / stepId 偏移基数）
    round: u32,
    /// 上一轮结束时保存的对话历史（去 System 段，含工具往返；续接时随
    /// `resume_history` 重进循环）
    history: Vec<crate::net::ModelMessage>,
}

/// 注册表条目：子循环控制通道 + 状态
pub struct SubagentTask {
    pub id: String,
    /// 归属会话（父会话 id：审批路由 / 通知归属 / 会话删除清理都按它）
    pub session_id: String,
    pub agent_type: String,
    pub description: String,
    pub parent_tool_call_id: String,
    /// 身份色（注册时 profile 快照；事件 / 列表 / 聊天摘要用）
    pub color: String,
    /// 自定义系统提示词（注册时快照；续接轮沿用）
    pub instructions: Option<String>,
    /// 工具白名单（注册时快照；None = 默认所有权限）
    pub tools: Option<Vec<String>>,
    /// explore 只读类型（注册时快照）
    pub read_only: bool,
    pub cancel: Arc<std::sync::atomic::AtomicBool>,
    pub notify: Arc<Notify>,
    /// 当前活动子循环的审批通道发送端（每次 start_child_turn 替换；前端
    /// agent_confirm(target) 经 hub.confirm 投递到当前循环）
    confirm_tx: Mutex<mpsc::UnboundedSender<ConfirmResponse>>,
    /// 当前活动子循环的运行中追加通道发送端（每次 start_child_turn 替换）：
    /// Running 时 send_to_subagent 经它 steer 进当前轮（ZCode messageSink.send）
    steer_tx: Mutex<mpsc::UnboundedSender<crate::agent::SteerInput>>,
    /// 当前活动子循环的接收端：start_child_turn 建新通道后 take 移交给循环
    ///（测试经它验证 Running 投递确实进了当前轮）
    steer_rx: Mutex<Option<mpsc::UnboundedReceiver<crate::agent::SteerInput>>>,
    /// 首轮子轮入参快照（build_child_input 产物）：续接轮的执行上下文来源
    /// ——权限模式 / 工作区 / 模型 / 技能等继承「启动时收敛」的父会话状态
    base_input: AgentRunInput,
    state: Mutex<SubagentState>,
}

/// 子代理列表项（抽屉「子代理」页签 / `subagent_list` IPC）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentListItem {
    pub agent_id: String,
    pub agent_type: String,
    pub description: String,
    /// 身份色（8 色枚举；前端摘要 / 面板着色）
    pub color: String,
    /// 运行模型展示名（modelId；跟随会话时即会话模型）
    pub model_label: Option<String>,
    pub status: &'static str,
    pub status_label: &'static str,
    /// 起始时刻（毫秒，前端格式化）
    pub started_at_ms: i64,
    pub duration_ms: u64,
    pub round: u32,
    pub tool_uses: u32,
    pub total_tokens: Option<i64>,
    pub report: Option<String>,
    pub error: Option<String>,
}

/// 后台任务完成回调载荷（BackgroundHub → SubagentHub 的 parked 唤醒）
#[derive(Debug, Clone)]
pub struct BackgroundFinishedInfo {
    pub task_id: String,
    pub session_id: String,
    pub owner_agent_id: Option<String>,
    pub status: &'static str,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
    /// 输出尾部（注入子代理续轮）
    pub output_tail: String,
}

impl SubagentTask {
    /// 当前状态的快照。调用方必须已持有 `state` 锁：`std::sync::Mutex` 不可重入，
    /// 这里不再取锁——settle / suspend_parked / stop 都在临界区内生成通知
    fn view_locked(&self, state: &SubagentState) -> SubagentNotice {
        SubagentNotice {
            agent_id: self.id.clone(),
            agent_type: self.agent_type.clone(),
            description: self.description.clone(),
            parent_tool_call_id: self.parent_tool_call_id.clone(),
            status: state.status,
            duration_ms: state
                .finished_at
                .unwrap_or_else(Instant::now)
                .duration_since(state.started_at)
                .as_millis() as u64,
            tool_uses: state.tool_uses,
            total_tokens: state
                .usage
                .as_ref()
                .map(|u| u.input_tokens + u.output_tokens),
            report: state.report.clone(),
            error: state.error.clone(),
            text: String::new(),
        }
    }

    fn list_item(&self) -> SubagentListItem {
        let state = self.state.lock();
        SubagentListItem {
            agent_id: self.id.clone(),
            agent_type: self.agent_type.clone(),
            description: self.description.clone(),
            color: self.color.clone(),
            model_label: self
                .base_input
                .model
                .as_ref()
                .and_then(|model| model.get("modelId"))
                .and_then(Value::as_str)
                .map(str::to_string),
            status: state.status.as_str(),
            status_label: state.status.label_cn(),
            started_at_ms: now_ms() - state.started_at.elapsed().as_millis() as i64,
            duration_ms: state
                .finished_at
                .unwrap_or_else(Instant::now)
                .duration_since(state.started_at)
                .as_millis() as u64,
            round: state.round,
            tool_uses: state.tool_uses,
            total_tokens: state
                .usage
                .as_ref()
                .map(|u| u.input_tokens + u.output_tokens),
            report: state.report.clone(),
            error: state.error.clone(),
        }
    }

    /// 续接轮入参：首轮快照为基底 + 新指令（单条 user）+ 上轮历史（resume_history）
    fn resume_input(&self, message: &str) -> AgentRunInput {
        let state = self.state.lock();
        let base = &self.base_input;
        AgentRunInput {
            session_id: base.session_id.clone(),
            message_id: base.message_id.clone(),
            project_id: base.project_id.clone(),
            mode: base.mode.clone(),
            plan_mode: base.plan_mode,
            retrieval_plan: base.retrieval_plan.clone(),
            workspace_roots: base.workspace_roots.clone(),
            context_window: base.context_window,
            max_output: base.max_output,
            used_tokens: 0,
            provider: base.provider.clone(),
            model: base.model.clone(),
            thinking: base.thinking.clone(),
            turns: vec![json!({ "role": "user", "content": message })],
            skills: base.skills.clone(),
            todos: Vec::new(),
            auto_continue: false,
            owner_agent_id: Some(self.id.clone()),
            resume_history: Some(state.history.clone()),
        }
    }

    /// 报告正文（多轮以 `---` 分隔拼接；面板 / 续接回显用）
    #[allow(dead_code)]
    fn reports_joined(state: &SubagentState) -> Option<String> {
        if state.reports.is_empty() {
            return None;
        }
        Some(state.reports.join("\n\n---\n\n"))
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 子代理注册表（挂在 AppState；内存态，与进程同生命周期——不持久化、
/// 不跨重启恢复，与 B-06 后台命令同口径）
pub struct SubagentHub {
    tasks: Mutex<HashMap<String, Arc<SubagentTask>>>,
    /// 会话级审批闸门（父轮与所有子代理共用；前端审批槽位每会话单条，
    /// 并发子代理的审批必须逐个出现）
    confirm_gates: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// 子代理状态变化唤醒（settle / parked / stop → emit_settled）。
    /// 父轮 join barrier 用它结束等待，避免轮询。
    settled: Notify,
    app: std::sync::OnceLock<AppHandle>,
}

impl SubagentHub {
    pub fn new() -> Self {
        Self {
            tasks: Mutex::new(HashMap::new()),
            confirm_gates: Mutex::new(HashMap::new()),
            settled: Notify::new(),
            app: std::sync::OnceLock::new(),
        }
    }

    /// setup 阶段挂上主窗口句柄（事件 emit 用；B-26 BrowserBridge 同模式）
    pub fn attach(&self, handle: AppHandle) {
        let _ = self.app.set(handle);
    }

    /// 会话级审批闸门（不存在则创建；生命周期归 hub，轮次结束不释放）
    pub fn confirm_gate(&self, session_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut gates = self.confirm_gates.lock();
        gates
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// 注册新子代理（调用方保证容量检查已通过）。`base_input` 是首轮子轮
    /// 入参（build_child_input 产物），续接轮以此为执行上下文基底；
    /// `profile` 的提示词 / 工具白名单 / 身份色 / 只读纪律落成任务快照。
    pub fn register(
        &self,
        id: String,
        session_id: String,
        profile: &SubagentProfile,
        description: String,
        parent_tool_call_id: String,
        base_input: AgentRunInput,
    ) -> (Arc<std::sync::atomic::AtomicBool>, Arc<Notify>) {
        let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let notify = Arc::new(Notify::new());
        let (confirm_tx, _rx) = mpsc::unbounded_channel(); // 占位；首轮 start_child_turn 替换
        let (steer_tx, steer_rx) = mpsc::unbounded_channel();
        let task = Arc::new(SubagentTask {
            id: id.clone(),
            session_id,
            agent_type: profile.name.clone(),
            description,
            parent_tool_call_id,
            color: profile.color.clone(),
            instructions: profile.system_prompt.clone(),
            tools: profile.tools.clone(),
            read_only: profile.read_only,
            cancel: cancel.clone(),
            notify: notify.clone(),
            confirm_tx: Mutex::new(confirm_tx),
            steer_tx: Mutex::new(steer_tx),
            steer_rx: Mutex::new(Some(steer_rx)),
            base_input,
            state: Mutex::new(SubagentState {
                status: SubagentStatus::Running,
                started_at: Instant::now(),
                finished_at: None,
                report: None,
                reports: Vec::new(),
                error: None,
                usage: None,
                tool_uses: 0,
                notice: None,
                notified: false,
                round: 0,
                history: Vec::new(),
            }),
        });
        self.tasks.lock().insert(id.clone(), task);
        // 注册后立即广播 started（前端建子代理运行消息）
        self.emit_started(&id, false);
        (cancel, notify)
    }

    /// 容量检查：超上限返回中文原因（工具错误）
    pub fn check_capacity(&self, session_id: &str) -> Result<(), String> {
        let tasks = self.tasks.lock();
        let mut running_session = 0usize;
        let mut running_total = 0usize;
        for task in tasks.values() {
            let status = task.state.lock().status;
            if status == SubagentStatus::Running || status == SubagentStatus::Parked {
                running_total += 1;
                if task.session_id == session_id {
                    running_session += 1;
                }
            }
        }
        if running_session >= MAX_RUNNING_PER_SESSION {
            return Err(format!(
                "本会话同时运行的子代理已达上限（{MAX_RUNNING_PER_SESSION} 个）。请等待现有子代理完成后再启动新的。"
            ));
        }
        if running_total >= MAX_RUNNING_TOTAL {
            return Err(format!(
                "全局同时运行的子代理已达上限（{MAX_RUNNING_TOTAL} 个）。请等待现有子代理完成后再启动新的。"
            ));
        }
        Ok(())
    }

    fn get_for_session(
        &self,
        session_id: &str,
        agent_id: &str,
    ) -> Result<Arc<SubagentTask>, String> {
        let task = self.tasks.lock().get(agent_id).cloned();
        let Some(task) = task else {
            return Err(format!(
                "没有找到子代理 {agent_id}（可能已被清理，仅保留最近的子代理）"
            ));
        };
        if task.session_id != session_id {
            return Err(format!("没有找到子代理 {agent_id}（不属于当前会话）"));
        }
        Ok(task)
    }

    /// 审批回包路由（agent_confirm 带 target 时）：校验归属后投递到当前活动循环
    pub fn confirm(&self, session_id: &str, agent_id: &str, response: ConfirmResponse) -> bool {
        let task = self.tasks.lock().get(agent_id).cloned();
        let Some(task) = task else {
            return false;
        };
        if task.session_id != session_id {
            return false;
        }
        let sender = task.confirm_tx.lock();
        let sent = sender.send(response).is_ok();
        drop(sender);
        sent
    }

    /// 用户 / 模型停止子代理：活动循环置取消并唤醒（下个检查点收敛，settle 由
    /// 循环自身调用）；parked 状态没有活动循环，直接终态化并通知。
    /// Running 任务的重复停止幂等拒绝（取消标记已置位，终态尚未提交）
    pub fn stop(&self, session_id: &str, agent_id: &str) -> Result<(), String> {
        let task = self.get_for_session(session_id, agent_id)?;
        let parked = {
            let mut state = task.state.lock();
            match state.status {
                SubagentStatus::Running => {
                    if task.cancel.load(Ordering::Relaxed) {
                        return Err(format!("子代理 {agent_id} 正在停止中。"));
                    }
                    false
                }
                SubagentStatus::Parked => {
                    state.status = SubagentStatus::Cancelled;
                    state.finished_at = Some(Instant::now());
                    true
                }
                other => {
                    return Err(format!(
                        "子代理 {agent_id} 已结束（{}），无需停止。",
                        other.label_cn()
                    ))
                }
            }
        };
        if parked {
            let notice = {
                let mut state = task.state.lock();
                let mut notice = task.view_locked(&state);
                notice.text = format_notice(&notice);
                state.notice = Some(notice.clone());
                notice
            };
            self.emit_settled(&notice, &task.session_id);
            return Ok(());
        }
        task.cancel
            .store(true, std::sync::atomic::Ordering::Relaxed);
        task.notify.notify_waiters();
        Ok(())
    }

    /// 子循环收尾：写终态 + 保存续接历史 + 生成待注入通知（幂等；claim-once
    /// 语义见 take_notices）。`tool_uses` 为本轮执行的工具次数（ctx 统计）。
    pub fn settle(
        &self,
        agent_id: &str,
        result: &TurnResult,
        history: &[crate::net::ModelMessage],
        tool_uses: u32,
        error: Option<String>,
    ) {
        let task = {
            let tasks = self.tasks.lock();
            tasks.get(agent_id).cloned()
        };
        let Some(task) = task else { return };
        let notice = {
            let mut state = task.state.lock();
            if state.status != SubagentStatus::Running {
                return; // 已收敛（parked / 重复 settle 防护）
            }
            state.status = if result.interrupted {
                SubagentStatus::Cancelled
            } else if let Some(error) = &error {
                state.error = Some(error.clone());
                SubagentStatus::Failed
            } else {
                SubagentStatus::Completed
            };
            state.tool_uses += tool_uses;
            if error.is_none() {
                if !result.content.trim().is_empty() {
                    state.report = Some(result.content.clone());
                    state.reports.push(result.content.clone());
                }
                state.usage = Some(result.usage.clone());
            }
            state.finished_at = Some(Instant::now());
            state.round += 1;
            // 保存历史供续接（剥离首部连续 System——续接轮重建最新提示词）
            state.history = history
                .iter()
                .skip_while(|message| {
                    matches!(
                        message,
                        crate::net::ModelMessage::StableSystem { .. }
                            | crate::net::ModelMessage::DynamicSystem { .. }
                            | crate::net::ModelMessage::System { .. }
                    )
                })
                .cloned()
                .collect();
            let mut notice = task.view_locked(&state);
            notice.text = format_notice(&notice);
            state.notice = Some(notice.clone());
            notice
        };
        self.prune_terminal();
        // 广播终态（前端收口子代理消息 + 调度续轮）
        self.emit_settled(&notice, &task.session_id);
    }

    /// 子代理轮末 parked（ZCode `waitForChildRunEnd`）：本轮有中间报告但自己
    /// 启动的后台命令仍在运行——标 parked + 中间通知，不终态；后台任务完成
    /// 时经 `resume_from_background` 自动续轮。返回 false 表示条件不满足
    /// （调用方按正常 settle 处理）。
    pub fn suspend_parked(
        &self,
        agent_id: &str,
        interim_report: &str,
        usage: &TurnUsage,
        tool_uses: u32,
        history: &[crate::net::ModelMessage],
    ) -> bool {
        let task = {
            let tasks = self.tasks.lock();
            tasks.get(agent_id).cloned()
        };
        let Some(task) = task else { return false };
        let notice = {
            let mut state = task.state.lock();
            if state.status != SubagentStatus::Running {
                return false;
            }
            state.status = SubagentStatus::Parked;
            state.tool_uses += tool_uses;
            if !interim_report.trim().is_empty() {
                state.report = Some(interim_report.to_string());
                state.reports.push(interim_report.to_string());
            }
            state.usage = Some(usage.clone());
            state.finished_at = Some(Instant::now());
            state.round += 1;
            state.history = history
                .iter()
                .skip_while(|message| {
                    matches!(
                        message,
                        crate::net::ModelMessage::StableSystem { .. }
                            | crate::net::ModelMessage::DynamicSystem { .. }
                            | crate::net::ModelMessage::System { .. }
                    )
                })
                .cloned()
                .collect();
            let mut notice = task.view_locked(&state);
            notice.text = format_notice(&notice);
            state.notice = Some(notice.clone());
            notice
        };
        self.emit_settled(&notice, &task.session_id);
        true
    }

    /// Running 子代理的 steer 投递（ZCode `deliverMessageToRunningAgent` 的
    /// 「steer 进当前这一轮」分支）：`Some` = 已按 Running 处理（成功 / 失败），
    /// `None` = 非 Running，调用方走 resume 路径。通道随活动子循环存在，发送
    /// 失败 = 恰在轮次切换（ZCode「Nothing was queued; send it again in a moment」）。
    pub(crate) fn steer_running(
        &self,
        session_id: &str,
        agent_id: &str,
        message: &str,
    ) -> Option<Result<SendDelivery, String>> {
        let task = self.get_for_session(session_id, agent_id).ok()?;
        if task.state.lock().status != SubagentStatus::Running {
            return None;
        }
        let sent = task
            .steer_tx
            .lock()
            .send(crate::agent::SteerInput {
                id: format!(
                    "submsg-{}-{}",
                    std::process::id(),
                    SUBAGENT_SEQUENCE.fetch_add(1, Ordering::Relaxed)
                ),
                text: message.to_string(),
            })
            .is_ok();
        Some(if sent {
            Ok(SendDelivery::Steered)
        } else {
            Err(format!(
                "子代理 {agent_id} 此刻无法接收消息（恰在轮次切换中），没有排队。请稍后重发；若那时它已结束，重发会带着这条消息恢复它。"
            ))
        })
    }

    /// 续接入口（`send_to_subagent` 工具），三分支对齐 ZCode
    /// `runner.ts:1353-1400`：
    /// - Running → steer 进当前轮（`deliverMessageToRunningAgent`：下个模型步
    ///   边界注入，不起第二轮）；
    /// - Parked → 带着历史起下一轮（`new_turn`：这一轮结束一定再通知一次）；
    /// - terminal（含已停止）→ 带着历史在后台恢复
    ///   （`resumeTerminalAgentInBackground`）。
    pub fn send_message(
        &self,
        hub: &Arc<SubagentHub>,
        runtime: &TurnRuntime,
        session_id: &str,
        agent_id: &str,
        message: &str,
    ) -> Result<SendDelivery, String> {
        if let Some(result) = self.steer_running(session_id, agent_id, message) {
            return result;
        }
        let task = self.get_for_session(session_id, agent_id)?;
        let delivery = {
            let mut state = task.state.lock();
            let was_parked = state.status == SubagentStatus::Parked;
            // parked / terminal → 回到 Running；清待注入通知（新循环结束时
            // 生成新通知）与终态时刻
            state.status = SubagentStatus::Running;
            state.finished_at = None;
            state.notice = None;
            state.notified = false;
            state.error = None;
            if was_parked {
                SendDelivery::NewTurn
            } else {
                SendDelivery::Resumed
            }
        };
        let child_input = task.resume_input(message);
        let round = task.state.lock().round;
        start_child_turn(hub, runtime, &task, child_input, round + 1);
        self.emit_started(agent_id, true);
        Ok(delivery)
    }

    /// parked 子代理的后台任务完成回调（BackgroundHub on_finished → resume）：
    /// 把任务终态注入子代理继续（ZCode「后台 Bash 结束 → 通知进 child 命令队列
    /// → startTurnIfParked」的通知驱动版）。子代理已不是 parked（被续接 / 停止）
    /// 时忽略——输出可经 task_output 读取。
    pub fn resume_from_background(
        &self,
        hub: &Arc<SubagentHub>,
        runtime: &TurnRuntime,
        info: &BackgroundFinishedInfo,
    ) {
        let Some(agent_id) = info.owner_agent_id.as_deref() else {
            return;
        };
        let task = {
            let tasks = self.tasks.lock();
            tasks.get(agent_id).cloned()
        };
        let Some(task) = task else { return };
        {
            let mut state = task.state.lock();
            if state.status != SubagentStatus::Parked {
                return;
            }
            state.status = SubagentStatus::Running;
            state.finished_at = None;
            state.notice = None;
            state.notified = false;
        }
        let status_note = match info.status {
            "completed" => format!("已完成（退出码 {}）", info.exit_code.unwrap_or(0)),
            "failed" => format!(
                "失败（{}）",
                info.error
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("退出码 {}", info.exit_code.unwrap_or(-1)))
            ),
            _ => "已停止".to_string(),
        };
        let message = format!(
            "[后台任务已结束]\n你之前启动的后台命令{}。请基于其输出继续完成你的任务；持续服务类命令结束时请调整方案（换端口 / 重试 / 放弃该路径）。\n\n<task-notification>\n<task-id>{}</task-id>\n<status>{}</status>\n<output>\n{}\n</output>\n</task-notification>",
            status_note,
            xml_escape(&info.task_id),
            info.status,
            info.output_tail.trim()
        );
        let round = task.state.lock().round;
        start_child_turn(hub, runtime, &task, task.resume_input(&message), round + 1);
        self.emit_started(agent_id, true);
    }

    /// 指定子代理的取消标记（task_output 的 block 等待中断用：子代理轮里读
    /// 后台任务输出时，停止子代理可立即打断等待）
    pub fn cancel_of(&self, agent_id: &str) -> Option<Arc<std::sync::atomic::AtomicBool>> {
        self.tasks.lock().get(agent_id).map(|t| t.cancel.clone())
    }

    /// 指定子代理的唤醒句柄（与 cancel_of 配套）
    pub fn notify_of(&self, agent_id: &str) -> Option<Arc<Notify>> {
        self.tasks.lock().get(agent_id).map(|t| t.notify.clone())
    }

    /// 取走本会话待注入的子代理通知（按完成时间排序；每任务每轮只取一次）。
    /// 与 B-06 `BackgroundHub::take_notices` 同构的 claim-once。
    pub fn take_notices(&self, session_id: &str) -> Vec<SubagentNotice> {
        let tasks: Vec<Arc<SubagentTask>> = {
            let tasks = self.tasks.lock();
            tasks
                .values()
                .filter(|task| task.session_id == session_id)
                .cloned()
                .collect()
        };
        let mut notices: Vec<(Instant, SubagentNotice)> = Vec::new();
        for task in tasks {
            let mut state = task.state.lock();
            if let Some(mut notice) = state.notice.take() {
                state.notified = true;
                let at = state.finished_at.unwrap_or_else(Instant::now);
                notice.text = format_notice(&notice);
                notices.push((at, notice));
            }
        }
        notices.sort_by_key(|(at, _)| *at);
        notices.into_iter().map(|(_, notice)| notice).collect()
    }

    /// 系统提示词用：本会话运行中 / parked 的子代理（最多 `max` 条）
    pub fn running_lines(&self, session_id: &str, max: usize) -> Vec<String> {
        let tasks = self.tasks.lock();
        let mut running: Vec<(Instant, String)> = Vec::new();
        for task in tasks.values() {
            if task.session_id != session_id {
                continue;
            }
            let state = task.state.lock();
            let (status, parked_note) = match state.status {
                SubagentStatus::Running => ("运行中", ""),
                SubagentStatus::Parked => ("等待自己的后台任务", "（任务完成后自动继续）"),
                _ => continue,
            };
            let elapsed = state.started_at.elapsed().as_millis().min(u64::MAX as u128) as u64;
            running.push((
                state.started_at,
                format!(
                    "{}：「{}」（{}，{}，已运行 {}）{}",
                    task.id,
                    task.description,
                    task.agent_type,
                    status,
                    crate::agent::background::format_duration_cn_pub(elapsed),
                    parked_note
                ),
            ));
        }
        running.sort_by_key(|(at, _)| *at);
        running
            .into_iter()
            .take(max.max(1))
            .map(|(_, line)| line)
            .collect()
    }

    /// 会话是否有运行中 / parked 的子代理（session_rewind / fork 前置守卫）
    pub fn has_running(&self, session_id: &str) -> bool {
        let tasks = self.tasks.lock();
        tasks.values().any(|task| {
            task.session_id == session_id && {
                let status = task.state.lock().status;
                status == SubagentStatus::Running || status == SubagentStatus::Parked
            }
        })
    }

    /// 父轮 join barrier：本会话中由 `parent_message_id` 启动、仍活动
    /// （Running/Parked）的子代理是否存在。
    /// `base_input.message_id` 由 `build_child_input` 从父入参继承，等价于
    /// 「本轮（这条父消息）委派的子代理」；更早轮次的子代理不阻塞本轮。
    pub fn has_active_spawned_by(&self, session_id: &str, parent_message_id: &str) -> bool {
        let tasks = self.tasks.lock();
        tasks.values().any(|task| {
            task.session_id == session_id
                && task.base_input.message_id.as_deref() == Some(parent_message_id)
                && {
                    let status = task.state.lock().status;
                    status == SubagentStatus::Running || status == SubagentStatus::Parked
                }
        })
    }

    /// 本轮委派的子代理是否已有完成通知尚未被领取。
    /// 覆盖「子代理先完成、父模型随后才走到收尾分支」的路径——只看活动状态会漏掉
    /// 这批报告，导致最终回答仍然不含它们。
    pub fn has_unclaimed_notice_from(&self, session_id: &str, parent_message_id: &str) -> bool {
        let tasks = self.tasks.lock();
        tasks.values().any(|task| {
            task.session_id == session_id
                && task.base_input.message_id.as_deref() == Some(parent_message_id)
                && task.state.lock().notice.is_some()
        })
    }

    /// 等待任一次 settle / parked / stop 广播（父轮 join barrier 使用）。
    /// 调用方应同时保留短超时兜底，避免检查与等待之间的唤醒丢失。
    pub async fn wait_state_change(&self) {
        self.settled.notified().await
    }

    /// 全局是否有运行中 / parked 的子代理（A-25 恢复备份前置守卫：
    /// 恢复会替换库并重启，先拒绝仍在后台运行的子代理）
    pub fn has_any_active(&self) -> bool {
        let tasks = self.tasks.lock();
        tasks.values().any(|task| {
            let status = task.state.lock().status;
            status == SubagentStatus::Running || status == SubagentStatus::Parked
        })
    }

    /// 本会话全部子代理（抽屉面板；started_at 降序）
    pub fn list(&self, session_id: &str, max: usize) -> Vec<SubagentListItem> {
        let tasks = self.tasks.lock();
        let mut items: Vec<SubagentListItem> = tasks
            .values()
            .filter(|task| task.session_id == session_id)
            .map(|task| task.list_item())
            .collect();
        items.sort_by(|a, b| b.started_at_ms.cmp(&a.started_at_ms));
        items.truncate(max.max(1));
        items
    }

    /// 会话删除：终止全部子代理并清空注册表——活动子循环在下个检查点退出，
    /// settle 时注册表已无条目，通知自然丢弃；parked 子代理直接消失
    pub fn shutdown_session(&self, session_id: &str) {
        let tasks: Vec<Arc<SubagentTask>> = {
            let tasks = self.tasks.lock();
            tasks
                .values()
                .filter(|task| task.session_id == session_id)
                .cloned()
                .collect()
        };
        for task in &tasks {
            task.cancel
                .store(true, std::sync::atomic::Ordering::Relaxed);
            task.notify.notify_waiters();
        }
        self.tasks
            .lock()
            .retain(|_, task| task.session_id != session_id);
    }

    /// 应用退出：终止全部（Drop 兜底再调一次，幂等）
    pub fn shutdown_all(&self) {
        let tasks: Vec<Arc<SubagentTask>> = self.tasks.lock().values().cloned().collect();
        for task in &tasks {
            task.cancel
                .store(true, std::sync::atomic::Ordering::Relaxed);
            task.notify.notify_waiters();
        }
        self.tasks.lock().clear();
    }

    /* ---------- 事件广播 ---------- */

    fn emit_raw(&self, payload: Value) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(crate::SUBAGENT_EVENT, payload);
        }
    }

    /// started 广播（首启 / 续接 resume 共用；前端按 seqBase 初始化步骤流）。
    /// 调用时机在 start_child_turn 之后、settle 之前：state.round 仍是「已完成
    /// 轮数」，本轮号 = round + 1，与 sink 的 seq 基数 `round_seq_base(round + 1)` 同源。
    fn emit_started(&self, agent_id: &str, resumed: bool) {
        let payload = {
            let tasks = self.tasks.lock();
            let Some(task) = tasks.get(agent_id) else {
                return;
            };
            let round = task.state.lock().round;
            json!({
                "sessionId": task.session_id,
                "kind": "started",
                "resumed": resumed,
                "round": round + 1,
                "seqBase": (round + 1) as i64 * ROUND_SEQ_BASE,
                "parentMessageId": task.base_input.message_id,
                "agent": {
                    "agentId": task.id,
                    "agentType": task.agent_type,
                    "description": task.description,
                    // 身份色（设置页配置；内置为 blue / cyan）
                    "color": task.color,
                    // 运行模型（跟随会话时即会话模型；专属模型时为配置的模型）
                    "modelLabel": task
                        .base_input
                        .model
                        .as_ref()
                        .and_then(|model| model.get("modelId"))
                        .and_then(Value::as_str),
                    // 委派提示词（首轮 user 轮；续接 / 后台唤醒轮不改写）
                    "prompt": task
                        .base_input
                        .turns
                        .first()
                        .and_then(|turn| turn.get("content"))
                        .and_then(Value::as_str)
                        .map(|content| truncate_chars(content, 600)),
                },
            })
        };
        self.emit_raw(payload);
    }

    fn emit_settled(&self, notice: &SubagentNotice, session_id: &str) {
        let (round, color) = {
            let tasks = self.tasks.lock();
            tasks
                .get(&notice.agent_id)
                .map(|task| (task.state.lock().round, task.color.clone()))
                .unwrap_or((0, "blue".to_string()))
        };
        let payload = json!({
            "sessionId": session_id,
            "kind": "settled",
            "agent": {
                "agentId": notice.agent_id,
                "agentType": notice.agent_type,
                "description": notice.description,
                "color": color,
            },
            "status": notice.status.as_str(),
            "round": round,
            "report": notice.report,
            "error": notice.error,
            "durationMs": notice.duration_ms,
            "toolUses": notice.tool_uses,
            "totalTokens": notice.total_tokens,
        });
        self.emit_raw(payload);
        // 唤醒父轮 join barrier：settle / suspend_parked / stop(parked) 都经这里
        self.settled.notify_waiters();
    }

    /// 子代理过程流信封广播（loop 的 EventSink::Subagent 分支调用）：
    /// `{sessionId, kind:"envelope", envelope}`，前端按 sessionId 路由到
    /// 父会话的子代理消息
    pub fn emit_envelope(&self, agent_id: &str, envelope: &super::protocol::Envelope) {
        let session_id = {
            let tasks = self.tasks.lock();
            tasks.get(agent_id).map(|task| task.session_id.clone())
        };
        let Some(session_id) = session_id else { return };
        let payload = json!({
            "sessionId": session_id,
            "agentId": agent_id,
            "kind": "envelope",
            "envelope": envelope,
        });
        self.emit_raw(payload);
    }

    /// 裁剪终态任务（settle 后调用；未领取通知的不裁剪）
    fn prune_terminal(&self) {
        let mut tasks = self.tasks.lock();
        for session in tasks
            .values()
            .map(|t| t.session_id.clone())
            .collect::<std::collections::BTreeSet<_>>()
        {
            prune_locked(
                &mut tasks,
                |task| task.session_id == session,
                MAX_TERMINAL_PER_SESSION,
            );
        }
        prune_locked(&mut tasks, |_| true, MAX_TERMINAL_TOTAL);
    }
}

/// 在已锁定的表内裁剪终态且无待注入通知的条目（按 finished_at 越旧越先淘汰）
fn prune_locked(
    tasks: &mut HashMap<String, Arc<SubagentTask>>,
    scope: impl Fn(&SubagentTask) -> bool,
    max: usize,
) {
    let mut terminal: Vec<(String, u128)> = Vec::new();
    for (id, task) in tasks.iter() {
        if !scope(task) {
            continue;
        }
        let state = task.state.lock();
        if state.status.is_terminal() && state.notice.is_none() {
            terminal.push((
                id.clone(),
                state
                    .finished_at
                    .map(|t| t.elapsed().as_millis())
                    .unwrap_or(0),
            ));
        }
    }
    if terminal.len() > max {
        terminal.sort_by_key(|(_, age)| *age);
        let excess = terminal.len() - max;
        for (id, _) in terminal.into_iter().take(excess) {
            tasks.remove(&id);
        }
    }
}

/* ============ spawn / 续接的子循环启动 ============ */

/// 启动（或续接）一轮子循环：克隆运行时切片 spawn，独立 cancel/notify，
/// 新建 confirm 通道替换 task 的当前通道；settle / parked 由任务收尾负责。
#[allow(clippy::too_many_arguments)]
fn start_child_turn(
    hub: &Arc<SubagentHub>,
    runtime: &TurnRuntime,
    task: &Arc<SubagentTask>,
    child_input: AgentRunInput,
    round: u32,
) {
    // 新审批通道：替换 task 的当前发送端（旧循环已结束，旧 rx 随之丢弃）
    let (confirm_tx, confirm_rx) = mpsc::unbounded_channel();
    *task.confirm_tx.lock() = confirm_tx;
    // 运行中追加通道：send_to_subagent 对 Running 子代理经它 steer 进当前轮
    let (steer_tx, steer_rx) = mpsc::unbounded_channel();
    *task.steer_tx.lock() = steer_tx;
    // 旧接收端（上一轮已结束）随之丢弃；新接收端移交本轮循环
    let steer_rx = {
        let mut slot = task.steer_rx.lock();
        *slot = Some(steer_rx);
        slot.take().expect("刚放入")
    };
    let cancel = task.cancel.clone();
    let notify = task.notify.clone();

    let child = super::r#loop::ChildContext {
        agent_id: task.id.clone(),
        agent_type: task.agent_type.clone(),
        description: task.description.clone(),
        read_only: task.read_only,
        round,
        instructions: task.instructions.clone(),
        tools: task.tools.clone(),
    };
    let sink = super::r#loop::EventSink::for_subagent(hub.clone(), &task.id, round);
    let rt = runtime.clone();
    let hub_for_task = hub.clone();
    let settle_id = task.id.clone();
    // 用 Tauri 的全局运行时句柄而不是 tokio::spawn：子代理的启动 / 续接可能发生在
    // 不保证当前线程挂着 Tokio reactor 的调用点上，裸 tokio::spawn 会 panic
    // "there is no reactor running" 并把主线程带走（整窗闪退）。
    tauri::async_runtime::spawn(async move {
        let result = super::r#loop::run_turn_with_sink(
            &rt,
            child_input,
            sink,
            cancel,
            notify,
            confirm_rx,
            steer_rx,
            Some(child),
        )
        .await;
        match result {
            Ok(output) if output.parked => { /* hub 已置 parked，不再 settle */ }
            Ok(output) => hub_for_task.settle(
                &settle_id,
                &output.result,
                &output.history,
                output.tool_uses,
                None,
            ),
            Err(error) => hub_for_task.settle(
                &settle_id,
                &super::protocol::idle_turn_result(),
                &[],
                0,
                Some(error.to_string()),
            ),
        }
    });
}

/// `agent` 工具入参校验与后台启动（对标 ZCode ALWAYS_BACKGROUND_AGENT_HANDLER）。
/// 同步返回启动回执（占位符 + 防预测声明），子循环在独立任务里运行。
pub fn spawn_tool(
    state: &TurnRuntime,
    input: &AgentRunInput,
    args: &Value,
    parent_tool_call_id: &str,
) -> super::tools::ToolOutcome {
    // 开关（执行入口二次校验；工具面已按开关裁剪）
    let config = {
        let conn = state.db.lock();
        load_config(&conn)
    };
    if !config.enabled {
        return super::tools::ToolOutcome::error(
            "子代理功能已在设置中关闭（设置 → 扩展管理 → 子代理）。",
        );
    }
    // 参数
    let description = args
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if description.is_empty() {
        return super::tools::ToolOutcome::error(
            "缺少必填参数 description（3-5 个词的任务短描述）",
        );
    }
    let prompt = args
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if prompt.is_empty() {
        return super::tools::ToolOutcome::error("缺少必填参数 prompt（交给子代理的完整任务说明）");
    }
    let subagent_type = args
        .get("subagent_type")
        .and_then(Value::as_str)
        .unwrap_or("general-purpose");
    let profile = match resolve_profile(&config, subagent_type) {
        Ok(profile) => profile,
        Err(message) => return super::tools::ToolOutcome::error(message),
    };
    // 类型专属模型（设置 → 扩展管理 → 子代理）：解析失败不静默回退父模型
    //（ZCode subagent-selection.ts 口径），以工具错误告知配置失效
    let model_override = {
        let conn = state.db.lock();
        match resolve_profile_model(&conn, &profile, &input.thinking) {
            Ok(over) => over,
            Err(message) => return super::tools::ToolOutcome::error(message),
        }
    };
    // 容量
    if let Err(message) = state.subagents.check_capacity(&input.session_id) {
        return super::tools::ToolOutcome::error(message);
    }

    let agent_id = format!(
        "sub-{}-{}",
        std::process::id(),
        SUBAGENT_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    );
    let child_input =
        build_child_input(input, &prompt, &agent_id, model_override.as_ref());
    state.subagents.register(
        agent_id.clone(),
        input.session_id.clone(),
        &profile,
        description.clone(),
        parent_tool_call_id.to_string(),
        child_input.clone(),
    );
    state.subagents.prune_terminal_pub();

    // 后台子循环：克隆运行时切片，脱离父轮任务生命周期
    let hub = state.subagents.clone();
    let task = hub.task_arc(&agent_id).expect("刚注册的子代理必然存在");
    start_child_turn(&hub, state, &task, child_input, 1);

    // 启动回执（ZCode agent.ts:205-224 中文镜像）：内部元数据不贴给用户、
    // 通知到达前对结果一无所知、不得预测；本轮会在子代理完成后继续
    let text = [
        "子代理已成功在后台启动。（此工具结果是内部元数据——不要把其中的任何部分，包括下面的 agentId，复述进面向用户的回复。）",
        &format!("agentId: {agent_id}（内部 ID，不要向用户提及。本轮委派的子代理完成后，系统会把最终报告注入给你；用户在会话里也会看到该子代理的工作过程。）"),
        "本轮不会在你委派的子代理完成前结束：系统会等待它们（含等待自己后台任务的）全部收敛，然后让你基于报告汇总回答。在通知到达之前，你对结果一无所知——不要报告、假设或预测，也不要先给用户一份「稍后通知」的答案。",
        "等待期间可以继续处理其他工具工作，但不要重复该子代理的工作——避免与它正在处理的相同文件或主题。",
        "如果用户在通知到达前询问进度，请如实说子代理仍在运行（本轮会在它完成后继续）。",
    ]
    .join("\n");
    let body = format!(
        "子代理「{}」（{}）已在后台启动，完成后自动汇总。",
        description, profile.name
    );
    super::tools::ToolOutcome::simple(text)
        .with_payload(json!({
            "agentId": agent_id,
            "agentType": profile.name,
            "description": description,
            "prompt": truncate_chars(&prompt, 200),
            "background": true,
        }))
        .with_body(body)
}

/// `send_to_subagent` 工具（父模型续接子代理）
pub fn send_to_subagent_tool(
    state: &TurnRuntime,
    input: &AgentRunInput,
    args: &Value,
) -> super::tools::ToolOutcome {
    let config = {
        let conn = state.db.lock();
        load_config(&conn)
    };
    if !config.enabled {
        return super::tools::ToolOutcome::error(
            "子代理功能已在设置中关闭（设置 → 扩展管理 → 子代理）。",
        );
    }
    let agent_id = args
        .get("agent_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if agent_id.is_empty() {
        return super::tools::ToolOutcome::error(
            "缺少必填参数 agent_id（子代理启动回执或完成通知中的任务 ID）",
        );
    }
    let message = args
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if message.is_empty() {
        return super::tools::ToolOutcome::error("缺少必填参数 message（发给子代理的新指令）");
    }
    let hub = state.subagents.clone();
    match hub.send_message(&hub, state, &input.session_id, &agent_id, &message) {
        Ok(delivery) => {
            // 回执按投递方式分流（ZCode createSendMessageSuccess 三种 providerMessage
            // 的中文镜像）
            let (receipt, body) = match delivery {
                SendDelivery::Steered => (
                    format!("消息已送达运行中的子代理 {agent_id} 的当前轮（它会在下个模型步边界读到，不会另起一轮）。"),
                    format!("已向运行中的子代理 {agent_id} 追加指令。"),
                ),
                SendDelivery::NewTurn => (
                    format!(
                        "消息已排入子代理 {agent_id} 的下一轮（它正在等待自己的后台任务）。这一轮结束后它一定会再次通知；如果它先结束了，会带着这条消息恢复并再次通知——等那次通知到达再决定是否重发。"
                    ),
                    format!("已向等待后台任务的子代理 {agent_id} 排入新指令。"),
                ),
                SendDelivery::Resumed => (
                    format!(
                        "子代理 {agent_id} 已在后台带着你的消息恢复运行。完成时你会再次收到通知。"
                    ),
                    format!("已在后台恢复子代理 {agent_id} 并送达新指令。"),
                ),
            };
            let text = [
                &receipt,
                "（此工具结果是内部元数据——不要把 agentId 等复述进面向用户的回复。）",
                &format!("agentId: {agent_id}（内部 ID）"),
                "在收到下一次完成通知之前，不要预测它的进展；若它属于本轮刚委派的子代理，本轮会等它收敛并把报告注入汇总。",
            ]
            .join("\n");
            super::tools::ToolOutcome::simple(text)
                .with_payload(json!({
                    "agentId": agent_id,
                    "background": true,
                    "delivery": delivery.as_str(),
                }))
                .with_body(body)
        }
        Err(message) => super::tools::ToolOutcome::error(message),
    }
}

/// 子代理轮入参派生（对标 ZCode child runtime 构造：单条 user 起始、
/// 执行配置继承父会话快照、任务清单不继承）。
/// `model_override` 是类型专属模型（设置层配置；None = 跟随会话模型）：
/// 覆盖 provider / model / 思考档位与推理映射，上下文窗口按新模型取值。
fn build_child_input(
    parent: &AgentRunInput,
    prompt: &str,
    agent_id: &str,
    model_override: Option<&ModelOverride>,
) -> AgentRunInput {
    let (provider, model, thinking, context_window, max_output) = match model_override {
        Some(over) => {
            let context_window = over
                .model
                .get("contextWindow")
                .and_then(Value::as_u64)
                .map(|value| value as usize);
            let max_output = over
                .model
                .get("maxOutput")
                .and_then(Value::as_u64)
                .map(|value| value as usize);
            (
                Some(over.provider.clone()),
                Some(over.model.clone()),
                over.thinking.clone(),
                // 覆盖模型未配置窗口 / 输出时按 128K / 64K 兜底（不继承父模型口径）
                crate::model_defaults::context_window_of(context_window),
                crate::model_defaults::max_output_of(max_output.map(|value| value as i64)) as usize,
            )
        }
        None => (
            parent.provider.clone(),
            parent.model.clone(),
            parent.thinking.clone(),
            crate::model_defaults::context_window_of(parent.context_window),
            crate::model_defaults::max_output_of(parent.max_output.map(|value| value as i64)) as usize,
        ),
    };
    AgentRunInput {
        session_id: parent.session_id.clone(),
        message_id: parent.message_id.clone(),
        project_id: parent.project_id.clone(),
        mode: parent.mode.clone(),
        plan_mode: parent.plan_mode,
        retrieval_plan: parent.retrieval_plan.clone(),
        workspace_roots: parent.workspace_roots.clone(),
        context_window: Some(context_window),
        max_output: Some(max_output),
        used_tokens: 0,
        provider,
        model,
        thinking,
        turns: vec![json!({ "role": "user", "content": prompt })],
        skills: parent.skills.clone(),
        todos: Vec::new(),
        auto_continue: false,
        owner_agent_id: Some(agent_id.to_string()),
        resume_history: None,
    }
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let head: String = text.chars().take(max.saturating_sub(1)).collect();
    format!("{head}…")
}

/* ============ 通知 ============ */

/// 通知 XML（对标 ZCode `formatLocalAgentTaskNotification`：task-id /
/// tool-use-id / status / summary / note / result / usage；XML 转义同 B-06）。
/// parked 用中间通知 note（不占用终态语义，同一任务可能再次通知）。
pub fn format_notice(notice: &SubagentNotice) -> String {
    let description = xml_escape(&truncate_chars(&notice.description, 120));
    let status = notice.status.as_str();
    let duration = crate::agent::background::format_duration_cn_pub(notice.duration_ms.max(1));
    let summary = match notice.status {
        SubagentStatus::Completed => format!("子代理「{description}」已完成（用时 {duration}）"),
        SubagentStatus::Failed => {
            let reason = notice
                .error
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| xml_escape(&truncate_chars(s, 200)))
                .unwrap_or_else(|| "未知错误".to_string());
            format!("子代理「{description}」失败：{reason}（用时 {duration}）")
        }
        SubagentStatus::Cancelled => format!("子代理「{description}」已被停止（用时 {duration}）"),
        SubagentStatus::Parked => format!(
            "子代理「{description}」产出了阶段性报告，仍在等待自己的后台任务（任务完成后会自动继续并再次通知）"
        ),
        SubagentStatus::Running => format!("子代理「{description}」正在运行"),
    };
    // note 两条常量的中文镜像（ZCode notification.ts:145-150）：parked 是中间通知
    let note = match notice.status {
        SubagentStatus::Parked => "该子代理停下时仍有自己的后台工作在运行。那些工作完成或报告时它可能自行恢复，届时同一 task-id 会再次通知；下面的 result 可能是阶段性结果。".to_string(),
        _ => "该子代理每次停下且没有自己的存活后台工作时都会发一条 task-notification。用户可以再给它发消息并恢复它，因此同一 task-id 可能通知多次。".to_string(),
    };
    let mut lines = vec![
        "<task-notification>".to_string(),
        format!("<task-id>{}</task-id>", xml_escape(&notice.agent_id)),
        format!(
            "<tool-use-id>{}</tool-use-id>",
            xml_escape(&notice.parent_tool_call_id)
        ),
        format!("<status>{status}</status>"),
        format!("<summary>{summary}</summary>"),
        format!("<note>{note}</note>"),
    ];
    // result：completed / parked / failed 带报告正文；被停止（killed）不带
    //（ZCode createBackgroundStoppedTask 不传 result）
    if let Some(report) = notice
        .report
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .filter(|_| notice.status != SubagentStatus::Cancelled)
    {
        lines.push(format!("<result>{}</result>", xml_escape(report)));
    } else if notice.status == SubagentStatus::Completed {
        lines.push("<result>（子代理已完成，但没有返回报告正文。）</result>".to_string());
    }
    if let Some(error) = notice.error.as_deref().filter(|s| !s.trim().is_empty()) {
        lines.push(format!("<error>{}</error>", xml_escape(error)));
    }
    // usage：completed / parked 才带（failed / cancelled 的用量不可信，ZCode 同口径）
    if matches!(
        notice.status,
        SubagentStatus::Completed | SubagentStatus::Parked
    ) {
        let mut usage_lines = vec![format!("tool_uses: {}", notice.tool_uses)];
        if let Some(tokens) = notice.total_tokens {
            usage_lines.push(format!("subagent_tokens: {tokens}"));
        }
        usage_lines.push(format!("duration_ms: {}", notice.duration_ms));
        lines.push(format!("<usage>{}</usage>", usage_lines.join("\n")));
    }
    lines.push("</task-notification>".to_string());
    lines.join("\n")
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// 审批卡来源标注
pub fn origin_of(agent_id: &str, agent_type: &str, description: &str) -> SubagentOrigin {
    SubagentOrigin {
        agent_id: agent_id.to_string(),
        agent_type: agent_type.to_string(),
        description: description.to_string(),
    }
}

impl SubagentHub {
    /// 取注册表条目（spawn_tool 启动首轮用）
    pub fn task_arc(&self, agent_id: &str) -> Option<Arc<SubagentTask>> {
        self.tasks.lock().get(agent_id).cloned()
    }

    /// prune 的公开包装（注册新任务后调用）
    pub fn prune_terminal_pub(&self) {
        self.prune_terminal();
    }

    /// 下一轮的 seq 基数（round * ROUND_SEQ_BASE；前端 started 事件同源）
    pub fn round_seq_base(round: u32) -> i64 {
        round as i64 * ROUND_SEQ_BASE
    }

    /// 下一轮的 stepId 基数（round * ROUND_STEP_BASE）
    pub fn round_step_base(round: u32) -> i64 {
        round as i64 * ROUND_STEP_BASE
    }
}

/* ============ AppState 桥 ============ */

impl crate::AppState {
    /// 运行时切片（子代理后台轮 spawn 用）
    pub fn turn_runtime(&self) -> TurnRuntime {
        TurnRuntime {
            db: self.db.clone(),
            fts: self.fts.clone(),
            vectors: self.vectors.clone(),
            client: self.client.clone(),
            agents: self.agents.clone(),
            background: self.background.clone(),
            browser: self.browser.clone(),
            mcp: self.mcp.clone(),
            subagents: self.subagents.clone(),
            session_control: self.session_control.clone(),
        }
    }
}

/* ============ 单测 ============ */

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn conn() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn
    }

    /// 测试用 profile：内置名解析（注册表测试只关心通道/状态，不关心白名单）。
    fn test_profile(name: &str) -> SubagentProfile {
        resolve_profile(&SubagentConfig::default(), name).unwrap()
    }

    #[test]
    fn session_control_tools_are_disallowed_in_child() {
        for name in ["list_sessions", "send_to_session", "wait_sessions"] {
            assert!(is_disallowed_in_child(name), "{name} 不应注入子代理");
        }
        assert!(!is_disallowed_in_child("read_file"));
        assert!(!is_disallowed_in_child("task_output"));
    }

    #[test]
    fn config_defaults_to_enabled_and_tolerates_bad_data() {
        let c = conn();
        assert_eq!(
            load_config(&c),
            SubagentConfig {
                version: 3,
                enabled: true,
                models: Default::default(),
                agents: Vec::new(),
            },
            "无数据默认开启"
        );
        db::kv_set(
            &c,
            CONFIG_KEY,
            Some(&json!({"version": 2, "enabled": false}).to_string()),
        )
        .unwrap();
        assert!(!load_config(&c).enabled, "显式关闭生效");
        // 旧 v1 / v2（无 agents 字段）兼容读取，版本号归一到 3
        db::kv_set(
            &c,
            CONFIG_KEY,
            Some(&json!({"version": 1, "enabled": true}).to_string()),
        )
        .unwrap();
        let migrated = load_config(&c);
        assert_eq!(migrated.version, 3);
        assert!(migrated.models.is_empty(), "v1 无专属模型规则");
        assert!(migrated.agents.is_empty(), "v1 无自定义子代理");
        db::kv_set(&c, CONFIG_KEY, Some("坏 JSON")).unwrap();
        assert!(load_config(&c).enabled, "坏 JSON 回退默认");
        // 部分字段缺失：version / enabled 取默认，agents 仍保留
        db::kv_set(
            &c,
            CONFIG_KEY,
            Some(
                &json!({
                    "agents": [{
                        "id": "agt-9",
                        "name": "code-reviewer",
                        "description": "代码审查",
                        "prompt": "你是审查员"
                    }]
                })
                .to_string(),
            ),
        )
        .unwrap();
        let partial = load_config(&c);
        assert_eq!(partial.version, 3);
        assert!(partial.enabled, "缺 enabled 视为开启");
        assert_eq!(partial.agents.len(), 1, "缺 version / enabled 不影响 agents");
    }

    #[test]
    fn custom_agents_are_normalized_and_reserved_names_dropped() {
        let c = conn();
        db::kv_set(
            &c,
            CONFIG_KEY,
            Some(
                &json!({
                    "version": 3,
                    "enabled": true,
                    "agents": [
                        {
                            "id": "agt-1",
                            "name": "code-reviewer",
                            "description": "代码审查\n第二行",
                            "color": "yellow",
                            "tools": ["read_file", "read_file", " ", "grep"],
                            "prompt": "  你是审查员  "
                        },
                        { "id": "agt-2", "name": "General-Purpose", "description": "撞内置", "prompt": "x" },
                        { "id": "agt-3", "name": "Code-Reviewer", "description": "重名", "prompt": "x" },
                        { "id": "agt-4", "name": "bad name", "description": "非法名", "prompt": "x" },
                        { "id": "agt-7", "name": "ab", "description": "名称太短", "prompt": "x" },
                        { "id": "agt-5", "name": "empty-prompt", "description": "空提示词", "prompt": "  " },
                        { "id": "agt-1", "name": "dup-id", "description": "重复 id", "prompt": "x" },
                        {}
                    ]
                })
                .to_string(),
            ),
        )
        .unwrap();
        let config = load_config(&c);
        assert_eq!(config.version, 3);
        assert_eq!(config.agents.len(), 1, "只保留合法且不重复的条目");
        let agent = &config.agents[0];
        assert_eq!(agent.id, "agt-1");
        assert_eq!(agent.name, "code-reviewer");
        assert_eq!(agent.description, "代码审查 第二行", "描述压成单行");
        assert_eq!(agent.prompt, "你是审查员");
        assert_eq!(
            agent.tools,
            Some(vec!["read_file".to_string(), "grep".to_string()]),
            "工具去空去重"
        );
        assert_eq!(agent.color, "yellow");
    }

    #[test]
    fn resolve_profile_builtin_custom_and_unknown() {
        let mut config = SubagentConfig::default();
        config.agents.push(SubagentAgentDef {
            id: "agt-review".to_string(),
            name: "code-reviewer".to_string(),
            description: "代码审查".to_string(),
            color: "pink".to_string(),
            tools: Some(vec!["read_file".to_string()]),
            prompt: "你是审查员".to_string(),
        });
        let general = resolve_profile(&config, "").unwrap();
        assert_eq!(general.name, "general-purpose");
        assert!(!general.read_only);
        assert!(general.system_prompt.is_none());
        let explore = resolve_profile(&config, "Explore").unwrap();
        assert!(explore.read_only, "explore 大小写不敏感且只读");
        assert_eq!(explore.color, "cyan");
        assert!(
            explore
                .tools
                .as_ref()
                .is_some_and(|tools| tools.contains(&"read_file".to_string())),
            "explore 固定只读白名单"
        );
        let custom = resolve_profile(&config, "CODE-REVIEWER").unwrap();
        assert_eq!(custom.name, "code-reviewer");
        assert_eq!(custom.model_key, "agt-review", "自定义模型规则按稳定 id");
        assert_eq!(custom.color, "pink");
        assert_eq!(custom.system_prompt.as_deref(), Some("你是审查员"));
        assert!(!custom.read_only);
        let error = resolve_profile(&config, "不存在").unwrap_err();
        assert!(
            error.contains("general-purpose")
                && error.contains("explore")
                && error.contains("code-reviewer"),
            "未知类型报错带可用清单（含自定义）：{error}"
        );
    }

    #[test]
    fn child_tools_strip_agent_and_plan_and_explore_readonly() {
        let names = |specs: Vec<crate::net::ToolSpec>| -> Vec<String> {
            specs.into_iter().map(|s| s.name).collect()
        };
        let spec = |name: &str| crate::net::ToolSpec {
            name: name.to_string(),
            description: String::new(),
            input_schema: Value::Null,
        };
        let full = vec![
            spec("list_files"),
            spec("read_file"),
            spec("write_file"),
            spec("run_command"),
            spec("web_search"),
            spec("agent"),
            spec("send_to_subagent"),
            spec("enter_plan_mode"),
            spec("exit_plan_mode"),
            spec("mcp__srv__tool"),
        ];
        let child = |read_only: bool, tools: Option<Vec<&str>>| crate::agent::r#loop::ChildContext {
            agent_id: "sub-1".to_string(),
            agent_type: "test".to_string(),
            description: "测试".to_string(),
            read_only,
            round: 1,
            instructions: None,
            tools: tools.map(|tools| tools.into_iter().map(str::to_string).collect()),
        };
        let general = names(filter_child_tools(full.clone(), &child(false, None)));
        assert!(general.contains(&"mcp__srv__tool".to_string()));
        assert!(general.contains(&"write_file".to_string()));
        assert!(!general.contains(&"agent".to_string()), "递归启动剔除");
        assert!(
            !general.contains(&"send_to_subagent".to_string()),
            "续接剔除"
        );
        assert!(!general.contains(&"enter_plan_mode".to_string()));
        assert!(!general.contains(&"exit_plan_mode".to_string()));
        let explore = names(filter_child_tools(full.clone(), &child(true, None)));
        assert!(explore.contains(&"read_file".to_string()));
        assert!(explore.contains(&"web_search".to_string()));
        assert!(!explore.contains(&"write_file".to_string()));
        assert!(!explore.contains(&"run_command".to_string()));
        assert!(!explore.contains(&"mcp__srv__tool".to_string()));
        // 自定义白名单：只保留勾选且不在强制剔除列表里的工具
        let custom = names(filter_child_tools(
            full,
            &child(false, Some(vec!["read_file", "run_command", "agent"])),
        ));
        assert_eq!(custom, vec!["read_file", "run_command"], "白名单求交");
    }

    #[test]
    fn custom_tool_catalog_is_subset_of_full_registry() {
        let registry = crate::agent::tools::registry(
            true, true, true, true, true, true, true, true, true, true, &[],
        );
        let names: std::collections::HashSet<&str> =
            registry.iter().map(|spec| spec.name.as_str()).collect();
        assert_eq!(CUSTOM_TOOL_CATALOG.len(), 14, "候选目录 14 项");
        for (name, label, group, risk) in CUSTOM_TOOL_CATALOG {
            assert!(names.contains(name), "目录工具 {name} 必须在 registry 中");
            assert!(!label.is_empty() && !group.is_empty(), "{name} 缺少标签/分组");
            assert!(
                matches!(*risk, "low" | "medium" | "high"),
                "{name} 风险级别非法"
            );
        }
    }

    #[test]
    fn subagent_catalog_serializes_camel_case_for_ipc() {
        let value = serde_json::to_value(catalog()).unwrap();
        assert_eq!(value["tools"].as_array().unwrap().len(), 14);
        assert!(value["tools"][0]["name"].is_string());
        assert!(value["tools"][0]["label"].is_string());
        assert!(value["tools"][0]["group"].is_string());
        assert!(value["tools"][0]["risk"].is_string());
        let builtin = value["builtin"].as_array().unwrap();
        assert_eq!(builtin.len(), 2);
        assert_eq!(builtin[0]["name"], "general-purpose");
        assert_eq!(builtin[0]["color"], "blue");
        assert!(builtin[0]["tools"].is_null(), "general-purpose = 全部工具");
        assert_eq!(builtin[0]["readOnly"], false);
        assert_eq!(builtin[1]["name"], "explore");
        assert_eq!(builtin[1]["color"], "cyan");
        assert!(builtin[1]["tools"].as_array().unwrap().len() >= 10);
        assert_eq!(builtin[1]["readOnly"], true);
    }

    #[test]
    fn child_input_derives_from_parent() {
        let parent: AgentRunInput = serde_json::from_value(json!({
            "sessionId": "s-1",
            "mode": "confirm",
            "planMode": true,
            "retrievalPlan": { "mode": "auto" },
            "workspaceRoots": ["/tmp/ws"],
            "contextWindow": 128000,
            "maxOutput": 8192,
            "usedTokens": 5000,
            "provider": { "id": "p" },
            "model": { "id": "m" },
            "thinking": "high",
            "turns": [{ "role": "user", "content": "历史" }],
            "skills": [{ "id": "sk", "name": "技能" }],
            "todos": [{ "text": "父任务", "status": "in_progress" }]
        }))
        .unwrap();
        let child = build_child_input(&parent, "调研 A 库", "sub-1-1", None);
        assert_eq!(child.session_id, "s-1", "归属父会话");
        assert_eq!(child.mode, "confirm", "权限模式继承父");
        assert!(child.plan_mode, "计划模式继承父");
        assert_eq!(child.workspace_roots, vec!["/tmp/ws"], "工作区继承父");
        assert_eq!(child.context_window, Some(128000));
        assert_eq!(child.thinking, "high");
        assert_eq!(child.turns.len(), 1, "单条 user 起始（无父历史）");
        assert_eq!(child.turns[0]["content"], "调研 A 库");
        assert!(child.todos.is_empty(), "任务清单不继承");
        assert_eq!(child.used_tokens, 0, "上下文锚点重置");
        assert_eq!(
            child.owner_agent_id.as_deref(),
            Some("sub-1-1"),
            "后台命令归属子代理"
        );
        assert!(child.resume_history.is_none());
        assert!(!child.auto_continue);
    }

    #[test]
    fn notice_formats_completed_failed_parked_and_cancelled() {
        let base = SubagentNotice {
            agent_id: "sub-1-1".to_string(),
            agent_type: "general-purpose".to_string(),
            description: "调研 A 库".to_string(),
            parent_tool_call_id: "call-9".to_string(),
            status: SubagentStatus::Completed,
            duration_ms: 65_000,
            tool_uses: 7,
            total_tokens: Some(1234),
            report: Some("结论：A 库采用 RRF 融合。".to_string()),
            error: None,
            text: String::new(),
        };
        let completed = format_notice(&base);
        assert!(completed.contains("<task-notification>"));
        assert!(completed.contains("<task-id>sub-1-1</task-id>"));
        assert!(completed.contains("<tool-use-id>call-9</tool-use-id>"));
        assert!(completed.contains("<status>completed</status>"));
        assert!(completed.contains("<result>结论：A 库采用 RRF 融合。</result>"));
        assert!(completed.contains("<usage>"));
        assert!(completed.contains("subagent_tokens: 1234"));
        assert!(completed.contains("tool_uses: 7"));
        assert!(
            completed.contains("同一 task-id 可能通知多次"),
            "终态 note（ZCode LOCAL_AGENT_NOTIFICATION_NOTE 镜像）"
        );

        let mut failed = base.clone();
        failed.status = SubagentStatus::Failed;
        failed.report = None;
        failed.error = Some("请求失败：<timeout>".to_string());
        let failed_text = format_notice(&failed);
        assert!(failed_text.contains("<status>failed</status>"));
        assert!(
            failed_text.contains("失败：请求失败：&lt;timeout&gt;"),
            "错误 XML 转义"
        );
        assert!(!failed_text.contains("<usage>"), "失败不带 usage");

        let mut parked = base.clone();
        parked.status = SubagentStatus::Parked;
        let parked_text = format_notice(&parked);
        assert!(parked_text.contains("<status>parked</status>"));
        assert!(parked_text.contains("阶段性报告"));
        assert!(
            parked_text.contains("自动继续并再次通知"),
            "parked 中间通知 summary"
        );
        assert!(
            parked_text.contains("result 可能是阶段性结果"),
            "parked note（ZCode INTERIM 镜像）"
        );
        assert!(
            parked_text.contains("<usage>"),
            "parked 也带 usage（ZCode 同口径）"
        );

        let mut cancelled = base;
        cancelled.status = SubagentStatus::Cancelled;
        let cancelled_text = format_notice(&cancelled);
        assert!(cancelled_text.contains("<status>cancelled</status>"));
        assert!(!cancelled_text.contains("<result>"), "取消不带报告");
        assert!(!cancelled_text.contains("<usage>"));
    }

    #[test]
    fn hub_capacity_confirm_stop_and_shutdown() {
        let hub = Arc::new(SubagentHub::new());
        let base_input: AgentRunInput = serde_json::from_value(json!({
            "sessionId": "s-1", "mode": "confirm", "planMode": false,
            "retrievalPlan": { "mode": "none" }
        }))
        .unwrap();
        let make = |hub: &SubagentHub, id: &str, session: &str| {
            let mut base = base_input.clone();
            base.session_id = session.to_string();
            hub.register(
                id.to_string(),
                session.to_string(),
                &test_profile("general-purpose"),
                format!("任务{id}"),
                "call-1".to_string(),
                base,
            );
        };
        for i in 0..MAX_RUNNING_PER_SESSION {
            make(&hub, &format!("sub-a-{i}"), "s-1");
        }
        assert!(hub.check_capacity("s-1").is_err(), "会话内满");
        assert!(hub.check_capacity("s-2").is_ok(), "其它会话仍可");
        make(&hub, "sub-b-0", "s-2");
        // 审批路由：首轮 start_child_turn 之前没有活动循环（占位通道的接收端已丢弃），
        // 回包被丢弃返回 false；归属校验先于发送——跨会话 / 不存在一律 false
        assert!(
            !hub.confirm(
                "s-1",
                "sub-a-0",
                ConfirmResponse {
                    verdict: super::super::protocol::ConfirmVerdict::Approved,
                    answers: None,
                }
            ),
            "无活动循环：回包丢弃"
        );
        assert!(
            !hub.confirm(
                "s-2",
                "sub-a-0",
                ConfirmResponse {
                    verdict: super::super::protocol::ConfirmVerdict::Approved,
                    answers: None,
                }
            ),
            "跨会话拒绝"
        );
        assert!(!hub.confirm(
            "s-1",
            "不存在",
            ConfirmResponse {
                verdict: super::super::protocol::ConfirmVerdict::Approved,
                answers: None,
            }
        ));
        // stop：归属校验 + 状态
        assert!(hub.stop("s-2", "sub-b-0").is_ok());
        assert!(hub.stop("s-1", "sub-b-0").is_err(), "跨会话停止拒绝");
        assert!(hub.stop("s-2", "sub-b-0").is_err(), "已取消的无需再停");
        // 运行中清单
        let lines = hub.running_lines("s-1", MAX_SESSION_LINES);
        assert_eq!(lines.len(), MAX_RUNNING_PER_SESSION);
        assert!(lines[0].contains("运行中"));
        assert!(hub.has_running("s-1"));
        // 列表（面板）
        let items = hub.list("s-1", 50);
        assert_eq!(items.len(), MAX_RUNNING_PER_SESSION);
        assert_eq!(items[0].status, "running");
        // 会话删除清理
        hub.shutdown_session("s-1");
        assert!(!hub.has_running("s-1"));
        assert!(hub.list("s-1", 50).is_empty());
        assert!(hub.has_running("s-2"));
        hub.shutdown_all();
        assert!(!hub.has_running("s-2"));
    }

    #[test]
    fn hub_settle_claim_once_sorted_and_parked() {
        let hub = Arc::new(SubagentHub::new());
        let base_input: AgentRunInput = serde_json::from_value(json!({
            "sessionId": "s-1", "mode": "confirm", "planMode": false,
            "retrievalPlan": { "mode": "none" }
        }))
        .unwrap();
        let make = |id: &str| {
            hub.register(
                id.to_string(),
                "s-1".to_string(),
                &test_profile("general-purpose"),
                format!("任务{id}"),
                "call-1".to_string(),
                base_input.clone(),
            );
        };
        make("sub-1");
        std::thread::sleep(std::time::Duration::from_millis(15));
        make("sub-2");
        let mut turn = super::super::protocol::idle_turn_result();
        turn.ran = true;
        turn.content = "报告正文".to_string();
        let history = vec![
            crate::net::ModelMessage::System {
                content: "sys".to_string(),
            },
            crate::net::ModelMessage::User {
                content: "调研".to_string(),
            },
            crate::net::ModelMessage::Assistant {
                text: Some("报告正文".to_string()),
                thinking: None,
                tool_calls: Vec::new(),
            },
        ];
        hub.settle("sub-1", &turn, &history, 3, None);
        std::thread::sleep(std::time::Duration::from_millis(15));
        hub.settle("sub-2", &turn, &history, 3, None);
        // 重复 settle 防护
        hub.settle("sub-1", &turn, &history, 3, Some("迟到错误".to_string()));
        let notices = hub.take_notices("s-1");
        assert_eq!(notices.len(), 2, "两份终态通知");
        assert_eq!(notices[0].agent_id, "sub-1", "按完成时间排序");
        assert_eq!(notices[1].agent_id, "sub-2");
        assert_eq!(notices[0].status, SubagentStatus::Completed);
        assert_eq!(notices[0].report.as_deref(), Some("报告正文"));
        assert!(
            notices[0].text.contains("<task-notification>"),
            "XML 文本随通知"
        );
        assert!(hub.take_notices("s-1").is_empty(), "claim-once");
        // 历史已保存（去 System）
        {
            let task = hub.task_arc("sub-1").unwrap();
            let state_approved = task_state_history(&task);
            assert_eq!(state_approved.len(), 2, "System 被剥离");
            assert!(matches!(
                state_approved[0],
                crate::net::ModelMessage::User { .. }
            ));
        }
        // 失败 settle
        make("sub-3");
        hub.settle("sub-3", &turn, &history, 1, Some("上游 429".to_string()));
        let notices = hub.take_notices("s-1");
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].status, SubagentStatus::Failed);
        assert_eq!(notices[0].error.as_deref(), Some("上游 429"));
        // parked → 终态化停止
        make("sub-4");
        let usage = TurnUsage {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            approx: false,
            latency_ms: 1,
            breakdown: Vec::new(),
        };
        assert!(
            hub.suspend_parked("sub-4", "中间报告", &usage, 2, &history),
            "parked 判定成立"
        );
        assert!(hub.has_running("s-1"), "parked 不算终态");
        assert!(hub.stop("s-1", "sub-4").is_ok(), "parked 可直接终态化停止");
        let notices = hub.take_notices("s-1");
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].status, SubagentStatus::Cancelled);
        assert!(
            notices[0].report.as_deref() == Some("中间报告"),
            "parked 停止通知带中间报告"
        );
        assert!(!hub.has_running("s-1"));
        // 其它会话取不到
        make("sub-5");
        hub.shutdown_session("s-1");
        assert!(hub.take_notices("s-1").is_empty(), "shutdown 后通知丢弃");
    }

    fn task_state_history(task: &Arc<SubagentTask>) -> Vec<crate::net::ModelMessage> {
        // 仅测试用：经由 resume_input 间接观察历史（避免直接暴露 state 字段）
        let input = task.resume_input("__probe__");
        input.resume_history.unwrap_or_default()
    }

    #[test]
    fn hub_join_barrier_tracks_parent_message_and_notice() {
        let hub = Arc::new(SubagentHub::new());
        let input = |message_id: &str| -> AgentRunInput {
            serde_json::from_value(json!({
                "sessionId": "s-9", "messageId": message_id,
                "mode": "confirm", "planMode": false,
                "retrievalPlan": { "mode": "none" }
            }))
            .unwrap()
        };
        let make = |id: &str, message_id: &str| {
            hub.register(
                id.to_string(),
                "s-9".to_string(),
                &test_profile("general-purpose"),
                format!("任务{id}"),
                "call-1".to_string(),
                input(message_id),
            );
        };
        make("sub-a", "m-1");
        make("sub-b", "m-2");
        assert!(hub.has_active_spawned_by("s-9", "m-1"));
        assert!(hub.has_active_spawned_by("s-9", "m-2"), "另一条父消息的子代理独立计数");
        assert!(!hub.has_active_spawned_by("s-other", "m-1"));
        assert!(
            !hub.has_active_spawned_by("s-9", "m-3"),
            "没有委派过的父消息不匹配"
        );
        assert!(!hub.has_unclaimed_notice_from("s-9", "m-1"));

        // settle 必须唤醒 join barrier；未领取的通知让 barrier 继续注入
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let waiter_hub = hub.clone();
            let waiter = tokio::spawn(async move { waiter_hub.wait_state_change().await });
            tokio::task::yield_now().await;
            let mut turn = super::super::protocol::idle_turn_result();
            turn.ran = true;
            turn.content = "报告".to_string();
            hub.settle("sub-a", &turn, &[], 1, None);
            tokio::time::timeout(std::time::Duration::from_secs(2), waiter)
                .await
                .expect("settle 应唤醒 join barrier")
                .unwrap();
        });

        assert!(!hub.has_active_spawned_by("s-9", "m-1"), "终态不再阻塞");
        assert!(
            hub.has_active_spawned_by("s-9", "m-2"),
            "另一条本轮子代理仍在运行"
        );
        assert!(hub.has_unclaimed_notice_from("s-9", "m-1"));
        assert_eq!(hub.take_notices("s-9").len(), 1);
        assert!(
            !hub.has_unclaimed_notice_from("s-9", "m-1"),
            "领取后不再触发注入"
        );
        hub.shutdown_all();
    }

    #[test]
    fn resume_input_carries_base_context_and_history() {
        let hub = Arc::new(SubagentHub::new());
        let base_input: AgentRunInput = serde_json::from_value(json!({
            "sessionId": "s-9",
            "mode": "auto",
            "planMode": true,
            "retrievalPlan": { "mode": "auto", "baseIds": ["kb-1"] },
            "workspaceRoots": ["/tmp/ws"],
            "contextWindow": 64000,
            "maxOutput": 4096,
            "provider": { "id": "p" },
            "model": { "id": "m" },
            "thinking": "mid",
            "skills": [{ "id": "sk", "name": "技能" }]
        }))
        .unwrap();
        hub.register(
            "sub-9".to_string(),
            "s-9".to_string(),
            &test_profile("explore"),
            "调研".to_string(),
            "call-1".to_string(),
            base_input,
        );
        let usage = TurnUsage {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            approx: true,
            latency_ms: 0,
            breakdown: Vec::new(),
        };
        let history = vec![
            crate::net::ModelMessage::System {
                content: "sys".to_string(),
            },
            crate::net::ModelMessage::User {
                content: "任务".to_string(),
            },
        ];
        assert!(hub.suspend_parked("sub-9", "", &usage, 1, &history));
        let task = hub.task_arc("sub-9").unwrap();
        let resume = task.resume_input("下一步做什么？");
        assert_eq!(resume.session_id, "s-9");
        assert_eq!(resume.mode, "auto", "执行上下文继承首轮快照");
        assert!(resume.plan_mode);
        assert_eq!(resume.workspace_roots, vec!["/tmp/ws"]);
        assert_eq!(resume.context_window, Some(64000));
        assert_eq!(resume.turns.len(), 1);
        assert_eq!(resume.turns[0]["content"], "下一步做什么？");
        assert_eq!(resume.owner_agent_id.as_deref(), Some("sub-9"));
        let history = resume.resume_history.expect("续接必须带历史");
        assert_eq!(history.len(), 1, "System 被剥离");
        assert!(
            matches!(history[0], crate::net::ModelMessage::User { ref content } if content == "任务")
        );
    }

    #[test]
    fn round_bases_are_disjoint() {
        assert_ne!(
            SubagentHub::round_seq_base(1),
            SubagentHub::round_seq_base(2)
        );
        assert_ne!(
            SubagentHub::round_step_base(1),
            SubagentHub::round_step_base(2)
        );
        assert_eq!(SubagentHub::round_seq_base(1), 100_000);
        assert_eq!(SubagentHub::round_step_base(1), 1_000);
    }

    #[test]
    fn origin_and_list_item_shape() {
        let origin = origin_of("sub-1", "explore", "调研");
        assert_eq!(origin.agent_id, "sub-1");
        assert_eq!(origin.agent_type, "explore");
    }

    #[test]
    fn send_message_steers_running_and_defers_other_statuses() {
        // ZCode runner.ts:1353：非 terminal → deliverMessageToRunningAgent（steer 进
        // 当前轮）；terminal → resume。这里覆盖 Running 分支与「非 Running 交给
        // resume 路径」的分界（resume 需要 runtime，见集成路径）。
        let hub = Arc::new(SubagentHub::new());
        let base_input: AgentRunInput = serde_json::from_value(json!({
            "sessionId": "s-1", "mode": "confirm", "planMode": false,
            "retrievalPlan": { "mode": "none" }
        }))
        .unwrap();
        hub.register(
            "sub-1".to_string(),
            "s-1".to_string(),
            &test_profile("general-purpose"),
            "任务".to_string(),
            "call-1".to_string(),
            base_input,
        );
        assert_eq!(
            hub.steer_running("s-1", "sub-1", "顺带检查 README"),
            Some(Ok(SendDelivery::Steered)),
            "Running：steer 进当前轮"
        );
        assert_eq!(
            hub.steer_running("s-2", "sub-1", "x"),
            None,
            "跨会话：交给 get_for_session 报归属错误"
        );
        assert_eq!(hub.steer_running("s-1", "不存在", "x"), None);
        let item = {
            let task = hub.task_arc("sub-1").unwrap();
            let mut slot = task.steer_rx.lock();
            slot.as_mut()
                .expect("接收端在首启前留在任务上")
                .try_recv()
                .unwrap()
        };
        assert_eq!(item.text, "顺带检查 README");
        assert!(item.id.starts_with("submsg-"), "追加项 id 可被前端出队");
        // 终态后不再 steer：交给 resume 路径（None）
        let turn = super::super::protocol::idle_turn_result();
        hub.settle("sub-1", &turn, &[], 0, None);
        assert_eq!(hub.steer_running("s-1", "sub-1", "再来"), None);
    }

    /* ---------- 专属模型（B-07，对标 ZCode modelSelection） ---------- */

    fn seed_providers(conn: &rusqlite::Connection, providers: Value) {
        conn.execute("DELETE FROM providers", []).unwrap();
        let Some(items) = providers.as_array() else {
            return;
        };
        for (position, provider) in items.iter().enumerate() {
            let id = provider.get("id").and_then(Value::as_str).unwrap_or("");
            let name = provider.get("name").and_then(Value::as_str).unwrap_or("");
            conn.execute(
                "INSERT INTO providers (id, name, position, data) VALUES (?1, ?2, ?3, ?4)",
                [
                    id,
                    name,
                    &(position as i64).to_string(),
                    &provider.to_string(),
                ],
            )
            .unwrap();
        }
    }

    #[test]
    fn profile_model_follows_session_when_unconfigured() {
        let c = conn();
        let profile = resolve_profile(&SubagentConfig::default(), "general-purpose").unwrap();
        assert!(
            resolve_profile_model(&c, &profile, "high")
                .unwrap()
                .is_none(),
            "无规则 = 跟随会话"
        );
    }

    #[test]
    fn custom_agent_model_rule_is_keyed_by_stable_id() {
        let c = conn();
        seed_providers(
            &c,
            json!([
                {
                    "id": "p1", "name": "P1", "enabled": true,
                    "models": [
                        { "id": "m-a", "modelId": "a", "category": "llm", "enabled": true,
                          "reasoningLevels": ["low", "high"] }
                    ]
                }
            ]),
        );
        db::kv_set(
            &c,
            CONFIG_KEY,
            Some(
                &json!({
                    "version": 3,
                    "enabled": true,
                    "models": { "agt-review": { "modelId": "m-a", "thinking": "low" } },
                    "agents": [{
                        "id": "agt-review",
                        "name": "code-reviewer",
                        "description": "代码审查",
                        "color": "pink",
                        "prompt": "你是审查员"
                    }]
                })
                .to_string(),
            ),
        )
        .unwrap();
        let config = load_config(&c);
        let profile = resolve_profile(&config, "code-reviewer").unwrap();
        let over = resolve_profile_model(&c, &profile, "high")
            .unwrap()
            .expect("按稳定 id 命中自定义模型规则");
        assert_eq!(over.model.get("id").and_then(Value::as_str), Some("m-a"));
        assert_eq!(over.thinking, "low");
        // 重命名不影响规则键（id 不变）
        let mut renamed = config;
        renamed.agents[0].name = "reviewer-2".to_string();
        let profile = resolve_profile(&renamed, "reviewer-2").unwrap();
        assert!(
            resolve_profile_model(&c, &profile, "high")
                .unwrap()
                .is_some(),
            "名称变化后仍按 id 命中模型规则"
        );
    }

    #[test]
    fn profile_model_resolves_provider_and_normalizes_thinking() {
        let c = conn();
        seed_providers(
            &c,
            json!([
                {
                    "id": "p1", "name": "P1", "enabled": true,
                    "models": [
                        { "id": "m-emb", "modelId": "emb", "category": "embedding", "enabled": true },
                        { "id": "m-a", "modelId": "a", "category": "llm", "enabled": true,
                          "contextWindow": 64000, "maxOutput": 4096,
                          "reasoningLevels": ["low", "high"],
                          "reasoningMaps": {
                            "low": "{\"reasoning_effort\":\"low\"}",
                            "high": "{\"reasoning_effort\":\"high\"}"
                          } }
                    ]
                },
                {
                    "id": "p2", "name": "P2", "enabled": false,
                    "models": [{ "id": "m-b", "modelId": "b", "category": "llm", "enabled": true }]
                }
            ]),
        );
        db::kv_set(
            &c,
            CONFIG_KEY,
            Some(
                &json!({
                    "version": 2,
                    "enabled": true,
                    "models": {
                        "explore": { "modelId": "m-a", "thinking": "mid" },
                        "general-purpose": { "modelId": "m-b", "thinking": "" }
                    }
                })
                .to_string(),
            ),
        )
        .unwrap();

        // explore → m-a：配置档位「mid」不在档位表 → 回退默认最高档
        let explore = resolve_profile(&SubagentConfig::default(), "explore").unwrap();
        let over = resolve_profile_model(&c, &explore, "high")
            .unwrap()
            .unwrap();
        assert_eq!(over.model.get("id").and_then(Value::as_str), Some("m-a"));
        assert_eq!(over.provider.get("id").and_then(Value::as_str), Some("p1"));
        assert_eq!(over.thinking, "high", "档位不在新模型档位表 → 默认最高档");

        // general-purpose → m-b 所在供应商停用 → 解析失败不静默回退（ZCode 口径）
        let general = resolve_profile(&SubagentConfig::default(), "general-purpose").unwrap();
        let error = resolve_profile_model(&c, &general, "high").unwrap_err();
        assert!(error.contains("general-purpose") && error.contains("不可用"));
    }

    #[test]
    fn profile_model_keeps_valid_thinking_and_follows_parent_when_rule_empty() {
        let c = conn();
        seed_providers(
            &c,
            json!([
                {
                    "id": "p1", "name": "P1", "enabled": true,
                    "models": [
                        { "id": "m-a", "modelId": "a", "category": "llm", "enabled": true,
                          "reasoningLevels": ["low", "high"] }
                    ]
                }
            ]),
        );
        db::kv_set(
            &c,
            CONFIG_KEY,
            Some(
                &json!({
                    "version": 2,
                    "enabled": true,
                    "models": { "explore": { "modelId": "m-a", "thinking": "high" } }
                })
                .to_string(),
            ),
        )
        .unwrap();
        let explore = resolve_profile(&SubagentConfig::default(), "explore").unwrap();
        // 规则档位合法 → 直接用（不看父档位）
        let over = resolve_profile_model(&c, &explore, "low").unwrap().unwrap();
        assert_eq!(over.thinking, "high");
        // 规则档位空 → 跟随父档位（仍按新模型档位表归一）
        db::kv_set(
            &c,
            CONFIG_KEY,
            Some(
                &json!({
                    "version": 2,
                    "enabled": true,
                    "models": { "explore": { "modelId": "m-a", "thinking": "" } }
                })
                .to_string(),
            ),
        )
        .unwrap();
        let follows_parent = resolve_profile_model(&c, &explore, "high")
            .unwrap()
            .unwrap();
        assert_eq!(follows_parent.thinking, "high");
        let falls_back = resolve_profile_model(&c, &explore, "ultra")
            .unwrap()
            .unwrap();
        assert_eq!(falls_back.thinking, "high", "父档位不在新模型表 → 默认最高档");
    }

    #[test]
    fn child_input_applies_model_override() {
        let parent: AgentRunInput = serde_json::from_value(json!({
            "sessionId": "s-1",
            "mode": "confirm",
            "planMode": false,
            "retrievalPlan": { "mode": "none" },
            "contextWindow": 128000,
            "maxOutput": 8192,
            "provider": { "id": "p0" },
            "model": { "id": "m0" },
            "thinking": "high",
            "turns": []
        }))
        .unwrap();
        let over = ModelOverride {
            provider: json!({ "id": "p1" }),
            model: json!({ "id": "m1", "contextWindow": 32000, "maxOutput": 2048,
                           "reasoningMaps": { "high": "{\"reasoning_effort\":\"high\"}" } }),
            thinking: "high".to_string(),
        };
        let child = build_child_input(&parent, "只读调研", "sub-1-2", Some(&over));
        assert_eq!(
            child
                .provider
                .as_ref()
                .and_then(|p| p.get("id"))
                .and_then(Value::as_str),
            Some("p1"),
            "供应商换专属"
        );
        assert_eq!(
            child
                .model
                .as_ref()
                .and_then(|m| m.get("id"))
                .and_then(Value::as_str),
            Some("m1")
        );
        assert_eq!(child.thinking, "high");
        assert_eq!(child.context_window, Some(32000), "上下文窗口按新模型");
        assert_eq!(child.max_output, Some(2048));

        // 覆盖模型未配置能力 → 按默认 128K / 64K 生效（不继承父模型）
        let bare = ModelOverride {
            provider: json!({ "id": "p2" }),
            model: json!({ "id": "m2" }),
            thinking: String::new(),
        };
        let child = build_child_input(&parent, "只读调研", "sub-1-3", Some(&bare));
        assert_eq!(child.context_window, Some(128_000));
        assert_eq!(child.max_output, Some(64_000));
    }
}
