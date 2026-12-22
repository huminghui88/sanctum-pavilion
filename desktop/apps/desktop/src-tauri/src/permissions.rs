//! 项目级权限规则（B-13）：审批卡「始终允许（本项目）」的持久化 allow 规则。
//!
//! 对标 ZCode（方寸阁按单机个人工作台裁剪）：
//! - 规则形状 `{ toolName, ruleContent? }`，项目级持久化、同一项目的所有会话共享
//!   （`permission-rules-persistence.ts`）；
//! - 匹配语义 `service.ts::matchesRuleContent`：`ruleContent` 以 `:*` 结尾按命令
//!   token 边界前缀匹配；含 `*` 走整串锚定通配符；否则精确相等。WebFetch 的规则
//!   主体归一化为 `domain:<host>`（完整 URL 规则不会命中）；
//! - 命令规则建议 `bash-command-permission-policy.ts`：能得出稳定前缀时存
//!   `<前缀>:*`，复合 / 重定向 / 动态词 / 无法得出前缀时回退整条命令精确匹配；
//! - 危险命令在一切 allow 之前强制询问（ZCode `guarded` 的 `user-once`）：
//!   本模块对 `command::classify == Dangerous` 直接返回 None，既不给「始终允许」
//!   按钮，也不会被任何规则命中（loop 侧另有 `Risk::High` 二次拦截）。
//!
//! 方寸阁增量：规则带确定性 id（ZCode 没有规则管理入口）；设置页据此查看 / 删除。
//! 存储为 kv 单键 JSON（`fangcun-permission-rules`），与 `fangcun-experts` /
//! `fangcun-mcp-servers` 同构——后端为权威读写方，前端经 IPC 查看 / 删除。

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::agent::tools::command::{self, CommandRisk};
use crate::db;
use crate::error::AppResult;

/// 前端 / 存储共用键名（kv 表）
pub const RULES_KEY: &str = "fangcun-permission-rules";
/// 结构版本（为后续 deny / ask 规则预留；当前只有 allow 语义）
pub const RULES_VERSION: u64 = 1;

/// 规则族：`write_file` 与 `edit_file` 共用（用户心智都是「写入这个路径」）
pub const TOOL_COMMAND: &str = "run_command";
pub const TOOL_FILE_WRITE: &str = "file_write";
pub const TOOL_WEB_FETCH: &str = "web_fetch";
/// 浏览器面板截图（B-26）：域名规则独立于 web_fetch（两种能力分别授权）
pub const TOOL_BROWSER: &str = "browser_snapshot";

/// 一条项目级 allow 规则（与前端 lib/types.ts PermissionRule 对齐）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRule {
    /// 确定性 id：`<projectId>::<tool>::<ruleContent|*>`（去重键 + 设置页删除键）
    pub id: String,
    pub project_id: String,
    /// 规则族（run_command / file_write / web_fetch / MCP 工具全名）
    pub tool: String,
    /// 匹配主体；缺省 = 整个工具放行（当前只有 MCP 使用）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_content: Option<String>,
    /// 用户可读说明（审批卡提示与设置页展示）
    #[serde(default)]
    pub label: String,
    /// 毫秒时间戳（仅展示 / 排序）
    #[serde(default)]
    pub created_at: i64,
}

/// 审批请求里携带的规则提示（卡片据此显示「将记住：…」并放行 Always 结论）
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRuleHint {
    pub tool: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_content: Option<String>,
    pub label: String,
}

/// 一次工具调用的候选规则（guard 判定与「始终允许」落盘共用）。
///
/// 注意 `subject` 与 `rule_content` 的分工（ZCode `ruleSubjects` vs
/// `suggestedPermissionUpdates` 同构）：
/// - `subject` = **本次调用**的匹配主体（命令原文 / 相对路径 / `domain:host`）；
/// - `rule_content` = 建议**持久化**的规则主体（可宽于本次调用，如 `git status:*`、
///   `src/*`）。落盘写后者，判定用前者。
#[derive(Debug, Clone)]
pub struct RuleCandidate {
    pub tool: String,
    pub subject: Option<String>,
    pub rule_content: Option<String>,
    pub label: String,
}

impl RuleCandidate {
    pub fn hint(&self) -> PermissionRuleHint {
        PermissionRuleHint {
            tool: self.tool.clone(),
            rule_content: self.rule_content.clone(),
            label: self.label.clone(),
        }
    }

    fn rule_id(&self, project_id: &str) -> String {
        rule_id(project_id, &self.tool, self.rule_content.as_deref())
    }
}

/// 规则 id 工厂（确定性：同一项目 + 工具 + 主体只会有一条）
pub fn rule_id(project_id: &str, tool: &str, rule_content: Option<&str>) -> String {
    format!(
        "{project_id}::{tool}::{}",
        rule_content.unwrap_or("*")
    )
}

/* ============ 候选生成（「始终允许」记住什么） ============ */

/// 从工具名与入参生成候选规则：
/// - run_command：危险命令 → None；否则稳定前缀 / 整条精确（见 `command_rule_content`）
/// - write_file / edit_file：目录前缀 `dir/*`，根目录文件精确
/// - web_fetch / browser_snapshot：`domain:<host>`（tool 名各自独立）
/// - MCP 工具：整个工具（ruleContent 缺省）
pub fn candidate_for(name: &str, args: &Value) -> Option<RuleCandidate> {
    match name {
        "run_command" => {
            let command_line = args.get("command").and_then(Value::as_str)?.trim();
            if command_line.is_empty() {
                return None;
            }
            // 危险命令强制询问：不给持久化入口（与 ZCode guarded user-once 同口径）
            if command::classify(command_line).risk == CommandRisk::Dangerous {
                return None;
            }
            let rule_content = command_rule_content(command_line)?;
            Some(RuleCandidate {
                tool: TOOL_COMMAND.to_string(),
                subject: Some(command_line.to_string()),
                label: format!("运行命令「{}」", short_text(command_line, 40)),
                rule_content: Some(rule_content),
            })
        }
        "write_file" | "edit_file" => {
            let path = normalize_path(args.get("path").and_then(Value::as_str)?);
            if !is_safe_relative_path(&path) {
                return None;
            }
            let (rule_content, label) = match path.rsplit_once('/') {
                Some((dir, _)) if !dir.is_empty() => (
                    format!("{dir}/*"),
                    format!("写入「{dir}/」下的文件"),
                ),
                _ => (path.clone(), format!("写入文件「{path}」")),
            };
            Some(RuleCandidate {
                tool: TOOL_FILE_WRITE.to_string(),
                subject: Some(path),
                rule_content: Some(rule_content),
                label,
            })
        }
        "web_fetch" | "browser_snapshot" => {
            let url = args.get("url").and_then(Value::as_str)?.trim();
            let host = reqwest::Url::parse(url)
                .ok()?
                .host_str()?
                .trim_end_matches('.')
                .to_lowercase();
            if host.is_empty() {
                return None;
            }
            let (tool, label) = if name == TOOL_BROWSER {
                (TOOL_BROWSER, format!("浏览「{host}」"))
            } else {
                (TOOL_WEB_FETCH, format!("抓取「{host}」"))
            };
            Some(RuleCandidate {
                tool: tool.to_string(),
                subject: Some(format!("domain:{host}")),
                rule_content: Some(format!("domain:{host}")),
                label,
            })
        }
        // 外部 MCP 工具：整个工具授权（入参形态不可控，不做字段级主体提取）
        _ if name.starts_with("mcp__") => Some(RuleCandidate {
            tool: name.to_string(),
            subject: None,
            rule_content: None,
            label: format!("调用 MCP 工具「{name}」"),
        }),
        _ => None,
    }
}

/// 命令规则主体：能得出稳定前缀 → `<前缀>:*`；否则整条命令精确匹配。
/// 与 ZCode `buildSuggestedUpdates` 同口径：复合 / 重定向 / 动态词一律 exact，
/// 无法归入稳定前缀表的可执行文件也 exact（解释器不按首 token 放行）。
fn command_rule_content(command: &str) -> Option<String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    if is_compound(trimmed) {
        return Some(trimmed.to_string());
    }
    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    match stable_prefix(&tokens) {
        Some(prefix) => Some(format!("{prefix}:*")),
        None => Some(trimmed.to_string()),
    }
}

/// 复合结构 / 重定向 / 动态替换：不做前缀建议（ZCode isAnalysisSafeForPrefix 同义）
fn is_compound(command: &str) -> bool {
    command.contains(';')
        || command.contains('&')
        || command.contains('|')
        || command.contains('$')
        || command.contains('`')
        || command.contains('\n')
        || command.contains('>')
        || command.contains('<')
}

/// 稳定前缀表（严格白名单）：
/// - `git <sub>` / `cargo <sub>` / `npm test` 这类「可执行文件 + 子命令」；
/// - `npm/pnpm/yarn/bun/deno run <script>`；
/// - `python -m <module>`（裸 python 脚本不按首 token 放行）；
/// - `docker compose <sub>`。
/// 令牌不足两个、选项开头、可执行名像路径 / URL 时返回 None（调用方回退 exact）。
fn stable_prefix(tokens: &[&str]) -> Option<String> {
    let first = tokens.first()?;
    if looks_like_path_or_url(first) {
        return None;
    }
    let executable = executable_name(first);
    match executable.as_str() {
        "git" | "cargo" => {
            let sub = tokens.get(1)?;
            if sub.starts_with('-') {
                return None;
            }
            Some(format!("{} {}", first, sub))
        }
        "npm" | "pnpm" | "yarn" | "bun" | "deno" => {
            let sub = tokens.get(1)?;
            if sub.starts_with('-') {
                return None;
            }
            if matches!(*sub, "run" | "run-script") {
                let script = tokens.get(2)?;
                if script.starts_with('-') {
                    return None;
                }
                Some(format!("{} {} {}", first, sub, script))
            } else {
                Some(format!("{} {}", first, sub))
            }
        }
        "python" | "python3" | "py" => {
            if *tokens.get(1)? != "-m" {
                return None;
            }
            let module = tokens.get(2)?;
            if module.starts_with('-') {
                return None;
            }
            Some(format!("{} -m {}", first, module))
        }
        "docker" => {
            if *tokens.get(1)? != "compose" {
                return None;
            }
            let sub = tokens.get(2)?;
            if sub.starts_with('-') {
                return None;
            }
            Some(format!("{} compose {}", first, sub))
        }
        _ => None,
    }
}

/// 可执行名（去目录、去 .exe、小写）；仅用于匹配前缀表，不改变展示用原文
fn executable_name(token: &str) -> String {
    let normalized = token.replace('\\', "/");
    normalized
        .rsplit('/')
        .next()
        .unwrap_or(normalized.as_str())
        .trim_end_matches(".exe")
        .to_lowercase()
}

fn looks_like_path_or_url(token: &str) -> bool {
    token.contains("://")
        || token.starts_with("./")
        || token.starts_with("../")
        || token.starts_with('/')
        || token.starts_with('~')
        || token.starts_with('.')
        || token.as_bytes().get(1) == Some(&b':')
}

/// 工作区相对路径归一化（规则主体与前端展示一致）
fn normalize_path(raw: &str) -> String {
    let mut path = raw.trim().replace('\\', "/");
    while let Some(rest) = path.strip_prefix("./") {
        path = rest.to_string();
    }
    while path.contains("//") {
        path = path.replace("//", "/");
    }
    path.trim_end_matches('/').to_string()
}

/// 只给「工作区相对路径」提供持久化规则：绝对路径 / 盘符 / `..` / `~` 一律不记。
/// 工具执行层本来就会拒绝这些路径，这里避免把无效主体写进设置页。
fn is_safe_relative_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.starts_with('~')
        && path.as_bytes().get(1) != Some(&b':')
        && !path
            .split('/')
            .any(|segment| segment == ".." || segment == "." || segment.is_empty())
}

fn short_text(text: &str, limit: usize) -> String {
    let head: String = text.chars().take(limit).collect();
    if head.chars().count() < text.chars().count() {
        format!("{head}…")
    } else {
        head
    }
}

/* ============ 匹配 ============ */

/// 在某项目的规则集中找命中候选的第一条规则（命中即放行；`None` 表示未命中）
pub fn matching_rule<'a>(
    rules: &'a [PermissionRule],
    project_id: &str,
    candidate: &RuleCandidate,
) -> Option<&'a PermissionRule> {
    rules.iter().find(|rule| rule.project_id == project_id && rule_matches(rule, candidate))
}

fn rule_matches(rule: &PermissionRule, candidate: &RuleCandidate) -> bool {
    if rule.tool != candidate.tool {
        return false;
    }
    match rule.rule_content.as_deref() {
        // 无主体 = 整个工具放行（MCP）
        None => true,
        Some(content) => candidate
            .subject
            .as_deref()
            .map(|subject| matches_rule_content(subject, content))
            .unwrap_or(false),
    }
}

/// 规则主体匹配（移植 ZCode `matchesRuleContent`）：
/// - `:*` 结尾 = 命令 token 边界前缀（`git status:*` 匹配 `git status -s`，不匹配 `git statusx`）
/// - 含 `*` = 整串锚定通配符（仅 `*` 是通配符，其余字符按字面量）
/// - 否则精确相等
pub fn matches_rule_content(subject: &str, rule_content: &str) -> bool {
    if let Some(prefix) = rule_content.strip_suffix(":*") {
        return subject == prefix
            || subject
                .strip_prefix(prefix)
                .and_then(|rest| rest.chars().next())
                .map(|ch| ch == ' ' || ch == '\t')
                .unwrap_or(false);
    }
    if rule_content.contains('*') {
        return wildcard_regex(rule_content).is_match(subject);
    }
    subject == rule_content
}

fn wildcard_regex(pattern: &str) -> regex::Regex {
    let mut source = String::from("^");
    for (index, part) in pattern.split('*').enumerate() {
        if index > 0 {
            source.push_str(".*");
        }
        source.push_str(&regex::escape(part));
    }
    source.push('$');
    regex::Regex::new(&source).expect("通配规则正则必然合法")
}

/* ============ kv 读写（后端权威） ============ */

/// 读取全部项目的规则；整体 JSON / 单条形状坏均跳过（不整体失效）
pub fn load_rules(conn: &Connection) -> Vec<PermissionRule> {
    let Ok(Some(raw)) = db::kv_get(conn, RULES_KEY) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    // 未知版本不猜语义（当前只有 v1）；缺 version 视为 v1（与 experts 的容错口径一致）
    let version = parsed
        .get("version")
        .and_then(Value::as_u64)
        .unwrap_or(RULES_VERSION);
    if version != RULES_VERSION {
        return Vec::new();
    }
    let Some(items) = parsed.get("rules").and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| serde_json::from_value::<PermissionRule>(item.clone()).ok())
        .collect()
}

pub fn save_rules(conn: &Connection, rules: &[PermissionRule]) -> AppResult<()> {
    let value = serde_json::json!({ "version": RULES_VERSION, "rules": rules });
    db::kv_set(conn, RULES_KEY, Some(&value.to_string()))
}

/// 新增一条规则（同项目 + 工具 + 主体已存在则原样返回，不重复落盘）。
/// 调用方在同一 db 锁内完成 load → merge → save，多会话并发不会互相覆盖。
pub fn add_rule(
    conn: &Connection,
    project_id: &str,
    candidate: &RuleCandidate,
) -> AppResult<PermissionRule> {
    let mut rules = load_rules(conn);
    let id = candidate.rule_id(project_id);
    if let Some(existing) = rules.iter().find(|rule| rule.id == id) {
        return Ok(existing.clone());
    }
    let rule = PermissionRule {
        id,
        project_id: project_id.to_string(),
        tool: candidate.tool.clone(),
        rule_content: candidate.rule_content.clone(),
        label: candidate.label.clone(),
        created_at: now_ms(),
    };
    rules.push(rule.clone());
    save_rules(conn, &rules)?;
    Ok(rule)
}

/// 按 id 删除规则；返回删除后的最新列表（设置页一次往返更新）
pub fn remove_rule(conn: &Connection, id: &str) -> AppResult<Vec<PermissionRule>> {
    let mut rules = load_rules(conn);
    let before = rules.len();
    rules.retain(|rule| rule.id != id);
    if rules.len() != before {
        save_rules(conn, &rules)?;
    }
    Ok(rules)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn candidate(name: &str, args: Value) -> Option<RuleCandidate> {
        candidate_for(name, &args)
    }

    fn rule_content(name: &str, args: Value) -> String {
        candidate(name, args)
            .expect("应有候选规则")
            .rule_content
            .expect("主体存在")
    }

    fn call(tool: &str, subject: Option<&str>) -> RuleCandidate {
        RuleCandidate {
            tool: tool.to_string(),
            subject: subject.map(str::to_string),
            rule_content: None,
            label: String::new(),
        }
    }

    #[test]
    fn command_candidates_use_stable_prefix() {
        assert_eq!(
            rule_content("run_command", json!({ "command": "git status -s" })),
            "git status:*"
        );
        assert_eq!(
            rule_content("run_command", json!({ "command": "npm run build -- --mode prod" })),
            "npm run build:*"
        );
        assert_eq!(
            rule_content("run_command", json!({ "command": "npm test" })),
            "npm test:*"
        );
        assert_eq!(
            rule_content("run_command", json!({ "command": "python -m pytest tests/unit" })),
            "python -m pytest:*"
        );
        assert_eq!(
            rule_content("run_command", json!({ "command": "cargo test -- --nocapture" })),
            "cargo test:*"
        );
        assert_eq!(
            rule_content("run_command", json!({ "command": "docker compose up -d" })),
            "docker compose up:*"
        );
    }

    #[test]
    fn command_candidates_fall_back_to_exact() {
        // 复合 / 重定向 / 动态替换：整条命令精确匹配（ZCode exactUpdate 同口径）
        for command in [
            "npm run build > build.log",
            "git status && npm test",
            "python script.py",
            "node temp/gen.js",
            "chmod +x run.sh",
            "./build.sh release",
            "git -C repo status",
        ] {
            assert_eq!(
                rule_content("run_command", json!({ "command": command })),
                command,
                "{command}"
            );
        }
    }

    #[test]
    fn dangerous_commands_have_no_candidate() {
        for command in [
            "rm -rf dist",
            "git push origin main",
            "npm install -g typescript",
            "sudo apt install htop",
            "shutdown /s",
        ] {
            assert!(
                candidate("run_command", json!({ "command": command })).is_none(),
                "{command} 不应有「始终允许」候选"
            );
        }
    }

    #[test]
    fn path_candidates_use_directory_prefix() {
        assert_eq!(
            rule_content("write_file", json!({ "path": "src/components/a.ts" })),
            "src/components/*"
        );
        assert_eq!(
            rule_content("edit_file", json!({ "path": "./src\\a.ts" })),
            "src/*"
        );
        assert_eq!(
            rule_content("write_file", json!({ "path": "README.md" })),
            "README.md"
        );
        // 同族：写文件与编辑文件共用规则
        assert_eq!(
            candidate("write_file", json!({ "path": "src/a.ts" }))
                .unwrap()
                .tool,
            TOOL_FILE_WRITE
        );
        assert_eq!(
            candidate("edit_file", json!({ "path": "src/a.ts" }))
                .unwrap()
                .tool,
            TOOL_FILE_WRITE
        );
        // 绝对路径 / 盘符 / 越界路径不提供持久化规则（执行层本来也会拒绝）
        for path in ["../outside.txt", "C:/abs.txt", "/etc/hosts"] {
            assert!(
                candidate("write_file", json!({ "path": path })).is_none(),
                "{path}"
            );
        }
    }

    #[test]
    fn web_and_mcp_candidates() {
        assert_eq!(
            rule_content("web_fetch", json!({ "url": "https://Example.com/docs/x?q=1" })),
            "domain:example.com"
        );
        // B-26：浏览器截图按域名授权，但 tool 名独立于 web_fetch
        let browser = candidate(
            "browser_snapshot",
            json!({ "url": "https://Example.com/a", "question": "讲了什么" }),
        )
        .expect("浏览器候选");
        assert_eq!(browser.tool, TOOL_BROWSER);
        assert_eq!(browser.rule_content.as_deref(), Some("domain:example.com"));
        assert_eq!(browser.label, "浏览「example.com」");
        let mcp = candidate("mcp__fs__write", json!({ "path": "x" })).expect("MCP 候选");
        assert_eq!(mcp.tool, "mcp__fs__write");
        assert!(mcp.rule_content.is_none());
        // 其它低风险工具不提供持久化入口
        assert!(candidate("read_file", json!({ "path": "a" })).is_none());
    }

    #[test]
    fn rule_content_matching_mirrors_zcode() {
        // :* 是 token 边界前缀，不是路径前缀
        assert!(matches_rule_content("git status", "git status:*"));
        assert!(matches_rule_content("git status -s", "git status:*"));
        assert!(matches_rule_content("git status\t-s", "git status:*"));
        assert!(!matches_rule_content("git statusx", "git status:*"));
        assert!(!matches_rule_content("git status", "git statu:*"));
        // 通配符整串锚定（路径前缀用 *）
        assert!(matches_rule_content("src/a.ts", "src/*"));
        assert!(matches_rule_content("src/sub/a.ts", "src/*"));
        assert!(!matches_rule_content("src2/a.ts", "src/*"));
        assert!(!matches_rule_content("src", "src/*"));
        // 精确
        assert!(matches_rule_content("README.md", "README.md"));
        assert!(!matches_rule_content("docs/README.md", "README.md"));
    }

    #[test]
    fn matching_rule_is_project_scoped_and_tool_scoped() {
        let rules = vec![
            PermissionRule {
                id: "p-a::run_command::git status:*".into(),
                project_id: "p-a".into(),
                tool: TOOL_COMMAND.into(),
                rule_content: Some("git status:*".into()),
                label: "运行命令「git status」".into(),
                created_at: 1,
            },
            PermissionRule {
                id: "p-a::mcp__fs__write::*".into(),
                project_id: "p-a".into(),
                tool: "mcp__fs__write".into(),
                rule_content: None,
                label: "MCP".into(),
                created_at: 2,
            },
        ];
        let command = call(TOOL_COMMAND, Some("git status -s"));
        assert!(matching_rule(&rules, "p-a", &command).is_some());
        // 项目隔离
        assert!(matching_rule(&rules, "p-b", &command).is_none());
        // 工具隔离
        assert!(matching_rule(&rules, "p-a", &call(TOOL_WEB_FETCH, Some("domain:example.com"))).is_none());
        // 无主体规则 = 整个 MCP 工具
        assert!(matching_rule(&rules, "p-a", &call("mcp__fs__write", None)).is_some());
        // 无主体规则不命中带主体的候选之外的工具
        assert!(matching_rule(&rules, "p-a", &call("mcp__fs__read", None)).is_none());
    }

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        db::init_schema(&conn).unwrap();
        conn
    }

    #[test]
    fn add_load_remove_roundtrip() {
        let c = conn();
        assert!(load_rules(&c).is_empty(), "初始为空");
        let candidate = candidate("run_command", json!({ "command": "git status -s" })).unwrap();
        let first = add_rule(&c, "p-1", &candidate).unwrap();
        assert_eq!(first.id, "p-1::run_command::git status:*");
        assert_eq!(first.rule_content.as_deref(), Some("git status:*"));
        assert!(first.created_at > 0);

        // 重复添加去重（同 id 不新增）
        let again = add_rule(&c, "p-1", &candidate).unwrap();
        assert_eq!(again.id, first.id);
        assert_eq!(load_rules(&c).len(), 1);

        // 不同项目同规则各自一条
        add_rule(&c, "p-2", &candidate).unwrap();
        let rules = load_rules(&c);
        assert_eq!(rules.len(), 2);
        // 匹配用的是「本次调用的实际主体」（git status -s），不是候选里的规则模式
        let subject = candidate_for("run_command", &json!({ "command": "git status -s" })).unwrap();
        assert!(matching_rule(&rules, "p-2", &subject).is_some());
        assert!(matching_rule(&rules, "p-3", &subject).is_none());

        // 删除后返回最新列表
        let left = remove_rule(&c, &first.id).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].project_id, "p-2");
        // 再删不存在的 id 不报错、不重写
        assert_eq!(remove_rule(&c, "missing").unwrap().len(), 1);
    }

    #[test]
    fn dirty_kv_entries_skip_without_failing_all() {
        let c = conn();
        let raw = json!({
            "version": 1,
            "rules": [
                { "id": "ok", "projectId": "p", "tool": "run_command", "ruleContent": "git status:*", "label": "x", "createdAt": 1 },
                { "id": "bad" },
                "not-an-object"
            ]
        })
        .to_string();
        db::kv_set(&c, RULES_KEY, Some(&raw)).unwrap();
        let rules = load_rules(&c);
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].id, "ok");

        // 坏 JSON / 非对象 / 未知版本 → 空（不 panic）
        db::kv_set(&c, RULES_KEY, Some("{ 坏 JSON")).unwrap();
        assert!(load_rules(&c).is_empty());
        db::kv_set(&c, RULES_KEY, Some("[]")).unwrap();
        assert!(load_rules(&c).is_empty());
        db::kv_set(&c, RULES_KEY, Some("{\"version\":9,\"rules\":[]}")).unwrap();
        assert!(load_rules(&c).is_empty());
    }

    #[test]
    fn rule_id_is_deterministic() {
        assert_eq!(
            rule_id("p-1", TOOL_COMMAND, Some("git status:*")),
            "p-1::run_command::git status:*"
        );
        assert_eq!(rule_id("p-1", "mcp__fs__write", None), "p-1::mcp__fs__write::*");
    }
}
