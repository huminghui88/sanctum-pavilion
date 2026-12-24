//! 记忆系统（B-14，对标 ZCode Project Memory 的轻量适配版）。
//!
//! ZCode 的记忆是「工作区 memory 目录 + MEMORY.md 索引 + 事实文件 frontmatter」：
//! 主智能体在用户要求时用 Write / Edit 写文件，成功轮次后由后台提取子代理整理；
//! 没有数据库表、没有手动命令，也没有内容脱敏。方寸阁是单机个人工作台，按
//! todo B-14 的口径适配为：
//!
//! - **存储**：SQLite kv（[`MEMORY_KEY`] v1），条目为
//!   `{id, text, kind, source, projectId, createdAt}`——单次读改写由调用方持锁
//!   完成（原子落库），不引入文件树与 frontmatter（设置页直接管理）；
//! - **注入**：动态 system 段「# 记忆」（按项目过滤），不写稳定段——自动提取
//!   会随时新增条目，写稳定段会频繁破坏 B-08 的 prompt 缓存前缀；
//! - **来源**：消息操作 / 设置页手动保存（manual）、模型 `remember` 工具（model）、
//!   成功轮次后辅模型自动提取（auto，默认关闭）；
//! - **脱敏**：自动提取与模型保存落库前抹掉疑似凭据（ZCode 不做；方寸阁的记忆
//!   会跨会话注入，按 todo 口径加一道）。
//!
//! 「用户要求记住一件事」的两条路径与 ZCode 同构：模型自己判断并调用工具
//! （ZCode 是 Write 记忆文件，这里是 `remember`），或用户在消息 / 设置页手动保存。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// kv 键（前端 `lib/memory.ts` 与 Rust 同源）
pub const MEMORY_KEY: &str = "fangcun-memory";
/// 配置版本（只作演进标记；解析按宽松口径，避免版本升级丢用户记忆）
pub const CONFIG_VERSION: u64 = 1;
/// 条目数上限
pub const MAX_ENTRIES: usize = 200;
/// 单条正文上限（字符）
pub const MAX_ENTRY_CHARS: usize = 500;
/// 注入提示词的正文总预算（字符）；超出按「新条目优先」截断并标注剩余条数
pub const MAX_PROMPT_CHARS: usize = 8_000;
/// 自动提取单次最多新增条数
pub const MAX_EXTRACTED: usize = 5;
/// 自动提取输入上限（字符）
pub const MAX_EXTRACT_INPUT_CHARS: usize = 6_000;

/// 一条长期记忆
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    pub id: String,
    pub text: String,
    /// user / feedback / project / reference
    #[serde(default = "default_kind")]
    pub kind: String,
    /// manual（设置页 / 消息操作）| model（remember 工具）| auto（自动提取）
    #[serde(default = "default_source")]
    pub source: String,
    /// 归属项目（缺省 = 全局；项目记忆只在该项目的会话注入）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub created_at: i64,
}

fn default_kind() -> String {
    "user".to_string()
}

fn default_source() -> String {
    "manual".to_string()
}

/// 记忆配置（kv 的唯一形状）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryConfig {
    pub version: u64,
    /// 总开关：关闭后不注入提示词、不注册 remember 工具
    pub enabled: bool,
    /// 自动提取（成功轮次后辅模型分析会话；默认关闭，避免隐性 token 成本）
    pub auto_extract: bool,
    pub entries: Vec<MemoryEntry>,
}

impl Default for MemoryConfig {
    fn default() -> Self {
        Self {
            version: CONFIG_VERSION,
            enabled: true,
            auto_extract: false,
            entries: Vec::new(),
        }
    }
}

/// 新增结果：新增 / 命中重复（重复时返回已有条目，供前端提示）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddOutcome {
    pub entry: MemoryEntry,
    pub duplicate: bool,
}

/// 一次自动提取的合并结果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeOutcome {
    pub added: Vec<MemoryEntry>,
    /// 重复 / 超限 / 脱敏后为空而跳过的候选数
    pub skipped: usize,
}

/* ============ 读取 / 写入 ============ */

/// 读取配置（缺键 / 坏值回默认；条目按形状宽松过滤，坏条目丢弃不阻断）
pub fn load(conn: &rusqlite::Connection) -> MemoryConfig {
    let stored = crate::db::kv_get(conn, MEMORY_KEY).ok().flatten();
    parse_config(stored.as_deref())
}

/// 纯解析（单测锚定）：enabled 缺省 true、autoExtract 缺省 false；
/// entries 逐条按必需字段校验，坏条目丢弃。
fn parse_config(raw: Option<&str>) -> MemoryConfig {
    let value: Value = raw
        .and_then(|stored| serde_json::from_str(stored).ok())
        .unwrap_or(Value::Null);
    if !value.is_object() {
        return MemoryConfig::default();
    }
    let enabled = value.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let auto_extract = value
        .get("autoExtract")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let entries = value
        .get("entries")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(parse_entry)
                .take(MAX_ENTRIES)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    MemoryConfig {
        version: value
            .get("version")
            .and_then(Value::as_u64)
            .unwrap_or(CONFIG_VERSION),
        enabled,
        auto_extract,
        entries,
    }
}

fn parse_entry(value: &Value) -> Option<MemoryEntry> {
    let text = normalize_text(value.get("text")?.as_str()?)?;
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(next_id);
    Some(MemoryEntry {
        id,
        text,
        kind: normalize_kind(value.get("kind").and_then(Value::as_str)),
        source: normalize_source(value.get("source").and_then(Value::as_str)),
        project_id: value
            .get("projectId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string),
        created_at: value.get("createdAt").and_then(Value::as_i64).unwrap_or(0),
    })
}

/// 写回配置（调用方持 db 锁：本文件的全部变更都是「读 → 改 → 写」单次完成）
fn save(conn: &rusqlite::Connection, config: &MemoryConfig) -> Result<(), String> {
    let raw = serde_json::to_string(config).map_err(|error| format!("记忆序列化失败：{error}"))?;
    crate::db::kv_set(conn, MEMORY_KEY, Some(&raw)).map_err(|error| error.to_string())
}

/// 保存开关（不动条目）
pub fn save_settings(
    conn: &rusqlite::Connection,
    enabled: bool,
    auto_extract: bool,
) -> Result<MemoryConfig, String> {
    let mut config = load(conn);
    config.enabled = enabled;
    config.auto_extract = auto_extract;
    save(conn, &config)?;
    Ok(config)
}

/// 手动 / 模型新增一条记忆：归一化 + 脱敏 + 去重 + 容量约束后原子写回。
/// 重复时返回已有条目（`duplicate: true`），不新增。
pub fn add_entry(
    conn: &rusqlite::Connection,
    text: &str,
    kind: Option<&str>,
    source: &str,
    project_id: Option<&str>,
) -> Result<AddOutcome, String> {
    let Some(text) = normalize_text(&redact_secrets(text)) else {
        return Err("记忆内容为空（脱敏后没有可保存的内容）".to_string());
    };
    let mut config = load(conn);
    if let Some(existing) = find_duplicate(&config.entries, &text) {
        return Ok(AddOutcome {
            entry: existing.clone(),
            duplicate: true,
        });
    }
    if config.entries.len() >= MAX_ENTRIES && !evict_one_auto(&mut config.entries) {
        return Err(format!(
            "记忆条目已达上限（{MAX_ENTRIES} 条），请先在 设置 → 记忆 中删除不再需要的内容"
        ));
    }
    let entry = MemoryEntry {
        id: next_id(),
        text,
        kind: normalize_kind(kind),
        source: normalize_source(Some(source)),
        project_id: project_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string),
        created_at: now_ms(),
    };
    config.entries.push(entry.clone());
    save(conn, &config)?;
    Ok(AddOutcome {
        entry,
        duplicate: false,
    })
}

/// 删除一条（返回是否命中）
pub fn delete_entry(conn: &rusqlite::Connection, id: &str) -> Result<bool, String> {
    let mut config = load(conn);
    let before = config.entries.len();
    config.entries.retain(|entry| entry.id != id);
    let removed = config.entries.len() != before;
    if removed {
        save(conn, &config)?;
    }
    Ok(removed)
}

/// 清空全部条目（开关保持不变）
pub fn clear(conn: &rusqlite::Connection) -> Result<(), String> {
    let mut config = load(conn);
    config.entries.clear();
    save(conn, &config)
}

/// 合并自动提取的候选（脱敏 + 去重 + 容量约束，单次原子写回）
pub fn merge_extracted(
    conn: &rusqlite::Connection,
    candidates: &[MemoryCandidate],
    project_id: Option<&str>,
) -> Result<MergeOutcome, String> {
    let mut config = load(conn);
    let mut added = Vec::new();
    let mut skipped = 0usize;
    for candidate in candidates.iter().take(MAX_EXTRACTED) {
        let Some(text) = normalize_text(&redact_secrets(&candidate.text)) else {
            skipped += 1;
            continue;
        };
        if find_duplicate(&config.entries, &text).is_some() {
            skipped += 1;
            continue;
        }
        if config.entries.len() >= MAX_ENTRIES && !evict_one_auto(&mut config.entries) {
            skipped += 1;
            continue;
        }
        let entry = MemoryEntry {
            id: next_id(),
            text,
            kind: normalize_kind(Some(&candidate.kind)),
            source: "auto".to_string(),
            project_id: project_id
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_string),
            created_at: now_ms(),
        };
        config.entries.push(entry.clone());
        added.push(entry);
    }
    if !added.is_empty() {
        save(conn, &config)?;
    }
    Ok(MergeOutcome { added, skipped })
}

/// 容量满时丢掉最旧的一条自动记忆（手动 / 模型记忆永不自动丢弃）
fn evict_one_auto(entries: &mut Vec<MemoryEntry>) -> bool {
    let oldest_auto = entries
        .iter()
        .enumerate()
        .filter(|(_, entry)| entry.source == "auto")
        .min_by_key(|(_, entry)| entry.created_at)
        .map(|(index, _)| index);
    match oldest_auto {
        Some(index) => {
            entries.remove(index);
            true
        }
        None => false,
    }
}

/* ============ 归一化 / 脱敏 / 去重 ============ */

/// 正文归一化：折叠空白为单个空格（条目按单行注入）、截断到上限
pub fn normalize_text(raw: &str) -> Option<String> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let mut chars = collapsed.chars();
    let mut out: String = chars.by_ref().take(MAX_ENTRY_CHARS).collect();
    if chars.next().is_some() {
        out.push('…');
    }
    Some(out)
}

fn normalize_kind(raw: Option<&str>) -> String {
    match raw.map(str::trim).unwrap_or("") {
        "feedback" => "feedback".to_string(),
        "project" => "project".to_string(),
        "reference" => "reference".to_string(),
        _ => "user".to_string(),
    }
}

fn normalize_source(raw: Option<&str>) -> String {
    match raw.map(str::trim).unwrap_or("") {
        "auto" => "auto".to_string(),
        "model" => "model".to_string(),
        _ => "manual".to_string(),
    }
}

/// 凭据脱敏（自动提取与模型保存落库前必经）：
/// - 常见 Key 前缀（OpenAI / GitHub / Slack / AWS）；
/// - `Bearer <token>`；
/// - `api_key=… / password: …` 等键值形态（保留键名，值替换为 ***）；
/// - 32 字符以上、同时含字母与数字的长串（哈希 / base64 token）。
pub fn redact_secrets(text: &str) -> String {
    let mut out = text.to_string();
    for pattern in redaction_patterns() {
        out = pattern.replace_all(&out, "***").into_owned();
    }
    redact_long_tokens(&out)
}

fn redaction_patterns() -> &'static [Regex] {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        [
            r"(?i)\bsk-[A-Za-z0-9_-]{8,}",
            r"(?i)\bgh[pousr]_[A-Za-z0-9]{8,}",
            r"(?i)\bxox[baprs]-[A-Za-z0-9-]{8,}",
            r"\bAKIA[0-9A-Z]{16}\b",
            r"(?i)\bbearer\s+[A-Za-z0-9._~+/-]{8,}=*",
            // 键值形态：值只取到空白或常见标点为止（不能吞掉后半句）
            r"(?i)\b(api[_-]?key|access[_-]?token|secret[_-]?key|password|passwd)\s*[:=：]\s*[^\s，。；;、,]{4,}",
            // 中文标签不加 \b：Rust regex 的中文属 \w，前后都是汉字时没有词边界
            r"(密码|口令|密钥|秘钥|令牌)\s*[:=：]\s*[^\s，。；;、,]{4,}",
        ]
        .iter()
        .map(|pattern| Regex::new(pattern).expect("valid redaction regex"))
        .collect()
    })
}

fn long_token_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(r"[A-Za-z0-9_+=]{32,}").expect("valid long token regex"))
}

fn redact_long_tokens(text: &str) -> String {
    let pattern = long_token_pattern();
    let mut out = String::with_capacity(text.len());
    let mut last = 0usize;
    for matched in pattern.find_iter(text) {
        let token = matched.as_str();
        let digits = token.chars().any(|c| c.is_ascii_digit());
        let letters = token.chars().any(|c| c.is_ascii_alphabetic());
        // 纯字母长词（如长英文术语）不当作凭据；含数字的长串才脱敏
        if !(digits && letters) {
            continue;
        }
        out.push_str(&text[last..matched.start()]);
        out.push_str("***");
        last = matched.end();
    }
    out.push_str(&text[last..]);
    out
}

fn dedupe_key(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// 重复判定：规范化后相等，或长句完整包含短句（两侧都按 ≥8 字符的较短一侧
/// 判定，避免「部署」这类短词误命中）
pub fn find_duplicate<'a>(entries: &'a [MemoryEntry], text: &str) -> Option<&'a MemoryEntry> {
    let key = dedupe_key(text);
    if key.is_empty() {
        return None;
    }
    entries.iter().find(|entry| {
        let existing = dedupe_key(&entry.text);
        if existing == key {
            return true;
        }
        let key_long = key.chars().count() >= 8;
        let existing_long = existing.chars().count() >= 8;
        (key_long && existing.contains(&key)) || (existing_long && key.contains(&existing))
    })
}

/* ============ 提示词注入 ============ */

/// 按项目过滤后的注入行（`"[user] 正文"`）与未注入条数。
/// 预算内「新条目优先」；项目记忆只在对应项目会话注入，全局条目处处可见。
pub fn prompt_lines(config: &MemoryConfig, project_id: Option<&str>) -> (Vec<String>, usize) {
    let mut filtered: Vec<&MemoryEntry> = config
        .entries
        .iter()
        .filter(|entry| match entry.project_id.as_deref() {
            None => true,
            Some(owner) => Some(owner) == project_id,
        })
        .collect();
    filtered.sort_by(|left, right| right.created_at.cmp(&left.created_at));
    let mut lines = Vec::new();
    let mut used = 0usize;
    let mut skipped = 0usize;
    for entry in filtered {
        let line = format!("  - [{}] {}", entry.kind, entry.text);
        let cost = line.chars().count() + 1;
        if used + cost > MAX_PROMPT_CHARS {
            skipped += 1;
            continue;
        }
        used += cost;
        lines.push(line);
    }
    (lines, skipped)
}

/* ============ 自动提取（辅模型） ============ */

/// 自动提取的系统提示词（单一事实源：`agent_aux_request` 的 `memory_extract`
/// 操作与后端直连提取共用）。只在「有长期价值」时输出条目；宁缺毋滥。
pub const MEMORY_EXTRACT_SYSTEM_PROMPT: &str = r#"You are a memory extraction sidecar for a personal AI desktop workspace.

Analyze the conversation excerpt and extract only durable, long-lived facts or preferences worth remembering across future sessions.

What to save:
- The user's stable facts and preferences (role, environment, tools, conventions, language).
- Ongoing project goals, constraints, or decisions that will still matter later.
- Explicit requests to remember something.

What NOT to save:
- Transient task details, one-off commands, intermediate results, or anything only useful in this conversation.
- Content already present in the "Existing memories" list, or obvious duplicates of it.
- Secrets: API keys, tokens, passwords, credentials, private keys. If a fact can only be stated with a secret, skip it.
- The assistant's own reasoning, apologies, or generic advice.

Rules:
- Each memory is one self-contained sentence in the user's primary language (keep technical terms, file names and APIs as-is).
- kind must be one of: user (who the user is), feedback (how to work with them), project (ongoing work / constraints), reference (pointers to external resources).
- At most 5 memories.
- Return exactly one valid JSON object with no surrounding text:
{"memories":[{"text":"...","kind":"user"}]}
- If nothing is worth saving, return {"memories":[]}."#;

/// 提取输入：用户消息 + 助手回答（按字符截断，保留结尾——结论通常在结尾）
pub fn extract_input(user_text: &str, assistant_text: &str) -> String {
    let mut text = format!(
        "## User message\n{}\n\n## Assistant reply\n{}",
        user_text.trim(),
        assistant_text.trim()
    );
    let count = text.chars().count();
    if count > MAX_EXTRACT_INPUT_CHARS {
        let tail: String = text
            .chars()
            .skip(count - MAX_EXTRACT_INPUT_CHARS)
            .collect();
        text = format!("…（前文已截断）\n{tail}");
    }
    text
}

/// 一条提取候选
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryCandidate {
    pub text: String,
    pub kind: String,
}

/// 解析辅模型输出（JSON，兼容 fenced / think 包裹 / 单独数组 / 逐行兜底）。
/// 解析不出任何候选时返回空列表（静默跳过，绝不让提取失败影响主流程）。
pub fn parse_extraction(raw: &str) -> Vec<MemoryCandidate> {
    let without_thinking = strip_think_blocks(raw);
    let value = find_json_value(&without_thinking);
    let mut candidates = Vec::new();
    match value {
        Some(Value::Object(map)) => {
            if let Some(items) = map.get("memories").and_then(Value::as_array) {
                for item in items {
                    push_candidate(&mut candidates, item);
                }
            }
        }
        Some(Value::Array(items)) => {
            for item in &items {
                push_candidate(&mut candidates, item);
            }
        }
        _ => {}
    }
    candidates.truncate(MAX_EXTRACTED);
    candidates
}

fn push_candidate(out: &mut Vec<MemoryCandidate>, item: &Value) {
    let text = item
        .as_str()
        .map(str::to_string)
        .or_else(|| item.get("text").and_then(Value::as_str).map(str::to_string));
    let Some(text) = text else {
        return;
    };
    if normalize_text(&text).is_none() {
        return;
    }
    out.push(MemoryCandidate {
        text,
        kind: normalize_kind(item.get("kind").and_then(Value::as_str)),
    });
}

fn strip_think_blocks(text: &str) -> String {
    static THINK_RE: OnceLock<Regex> = OnceLock::new();
    let re = THINK_RE.get_or_init(|| Regex::new(r"(?is) thinking.*?</think>").expect("valid regex"));
    re.replace_all(text, "").into_owned()
}

/// 从文本里找出第一个「记忆载荷」JSON（对象须含 `memories` 键，或本身就是数组；
/// 模型常在前后加说明文字，也可能被 fenced / think 包裹）
fn find_json_value(text: &str) -> Option<Value> {
    let trimmed = text.trim();
    let mut candidates: Vec<String> = vec![trimmed.to_string()];
    if let Some(inner) = fenced_body(trimmed) {
        candidates.push(inner);
    }
    for (open, close) in [('{', '}'), ('[', ']')] {
        if let (Some(start), Some(end)) = (trimmed.find(open), trimmed.rfind(close)) {
            if end > start {
                candidates.push(trimmed[start..=end].to_string());
            }
        }
    }
    for candidate in candidates {
        let Ok(value) = serde_json::from_str::<Value>(&candidate) else {
            continue;
        };
        let is_payload = match &value {
            Value::Object(map) => map.contains_key("memories"),
            Value::Array(_) => true,
            _ => false,
        };
        if is_payload {
            return Some(value);
        }
    }
    None
}

fn fenced_body(text: &str) -> Option<String> {
    let inner = text.strip_prefix("```")?.strip_suffix("```")?.trim();
    let inner = match inner.get(..4) {
        Some(prefix) if prefix.eq_ignore_ascii_case("json") => inner[4..].trim(),
        _ => inner,
    };
    (!inner.is_empty()).then(|| inner.to_string())
}

/* ============ 小工具 ============ */

/// 记忆设置页 / 前端首屏用的紧凑快照（与 IPC `memory_snapshot` 同形状）
pub fn snapshot(config: &MemoryConfig) -> Value {
    json!({
        "version": config.version,
        "enabled": config.enabled,
        "autoExtract": config.auto_extract,
        "entries": config.entries,
    })
}

fn next_id() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(1);
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("mem-{}-{sequence}", now_ms())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/* ============ 单测 ============ */

#[cfg(test)]
mod tests {
    use super::*;

    fn memory_conn() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn
    }

    fn entry(id: &str, text: &str, source: &str, project: Option<&str>, created_at: i64) -> MemoryEntry {
        MemoryEntry {
            id: id.into(),
            text: text.into(),
            kind: "user".into(),
            source: source.into(),
            project_id: project.map(str::to_string),
            created_at,
        }
    }

    #[test]
    fn default_config_is_enabled_with_auto_extract_off() {
        let config = MemoryConfig::default();
        assert!(config.enabled);
        assert!(!config.auto_extract, "自动提取默认关闭（隐性模型成本）");
        assert!(config.entries.is_empty());
    }

    #[test]
    fn parse_config_is_lenient_but_filters_bad_entries() {
        let raw = r#"{
            "version": 1,
            "enabled": false,
            "entries": [
                {"id": "a", "text": "  我的部署目标是 staging  ", "kind": "project", "source": "manual"},
                {"id": "b", "text": "   "},
                {"id": "c", "text": "没有 kind 的条目"},
                "坏条目"
            ]
        }"#;
        let config = parse_config(Some(raw));
        assert!(!config.enabled);
        assert!(!config.auto_extract);
        assert_eq!(config.entries.len(), 2, "空白条目与非对象条目被丢弃");
        assert_eq!(config.entries[0].text, "我的部署目标是 staging", "空白折叠");
        assert_eq!(config.entries[0].kind, "project");
        assert_eq!(config.entries[1].kind, "user", "缺省 kind=user");
        // 无存量 / 坏 JSON：回默认（enabled=true、无条目）
        assert_eq!(parse_config(None), MemoryConfig::default());
        assert_eq!(parse_config(Some("not-json")), MemoryConfig::default());
    }

    #[test]
    fn normalize_text_collapses_whitespace_and_caps_length() {
        assert_eq!(normalize_text("   ".to_string().as_str()), None);
        assert_eq!(normalize_text("a\n\tb   c").unwrap(), "a b c");
        let long = "字".repeat(MAX_ENTRY_CHARS + 10);
        let normalized = normalize_text(&long).unwrap();
        assert_eq!(normalized.chars().count(), MAX_ENTRY_CHARS + 1, "上限 + 省略号");
        assert!(normalized.ends_with('…'));
    }

    #[test]
    fn redact_secrets_masks_credentials_but_keeps_normal_text() {
        let text = "我的 key 是 sk-abcdefgh12345678，token: ghp_abcdefgh1234，密码：hunter2xx，部署目标是 staging，长串 deadbeefdeadbeefdeadbeefdeadbeef99";
        let redacted = redact_secrets(text);
        assert!(!redacted.contains("sk-abcdefgh12345678"), "{redacted}");
        assert!(!redacted.contains("ghp_abcdefgh1234"), "{redacted}");
        assert!(!redacted.contains("hunter2xx"), "{redacted}");
        assert!(!redacted.contains("deadbeefdeadbeefdeadbeefdeadbeef99"), "{redacted}");
        assert!(redacted.contains("部署目标是 staging"), "正常内容保留：{redacted}");
        // 纯字母长词不是凭据
        let phrase = "supercalifragilisticexpialidociousword";
        assert_eq!(redact_secrets(phrase), phrase);
    }

    #[test]
    fn add_entry_dedupes_and_never_loses_manual_when_full() {
        let conn = memory_conn();
        let first = add_entry(&conn, "我的部署目标是 staging", Some("project"), "manual", None).unwrap();
        assert!(!first.duplicate);
        // 空白 / 大小写差异视为重复
        let again = add_entry(&conn, "我的部署目标是   STAGING", None, "manual", None).unwrap();
        assert!(again.duplicate);
        assert_eq!(again.entry.id, first.entry.id);
        // 模型把更长的句子写进来，包含已有条目也算重复
        let contained = add_entry(&conn, "记住：我的部署目标是 staging 环境", None, "model", None).unwrap();
        assert!(contained.duplicate);
        assert_eq!(load(&conn).entries.len(), 1);

        // 容量满：自动记忆可被挤掉，手动记忆保住上限
        let mut config = load(&conn);
        config.entries = (0..MAX_ENTRIES)
            .map(|index| {
                entry(
                    &format!("auto-{index}"),
                    &format!("自动记忆 {index}"),
                    "auto",
                    None,
                    index as i64,
                )
            })
            .collect();
        save(&conn, &config).unwrap();
        let added = add_entry(&conn, "一条新的手动记忆", None, "manual", Some("p-1")).unwrap();
        assert!(!added.duplicate);
        let after = load(&conn);
        assert_eq!(after.entries.len(), MAX_ENTRIES);
        assert!(!after.entries.iter().any(|item| item.id == "auto-0"), "最旧的自动记忆被挤掉");
        assert!(after.entries.iter().any(|item| item.id == added.entry.id));
        assert_eq!(added.entry.project_id.as_deref(), Some("p-1"));
    }

    #[test]
    fn add_entry_rejects_secret_only_content() {
        let conn = memory_conn();
        let outcome = add_entry(&conn, "sk-abcdefgh12345678", None, "model", None).unwrap();
        assert_eq!(outcome.entry.text, "***", "脱敏后仍可保存（不是空串）");
        assert!(load(&conn).entries.iter().all(|item| !item.text.contains("sk-")));
    }

    #[test]
    fn delete_and_clear_are_atomic_updates() {
        let conn = memory_conn();
        let first = add_entry(&conn, "第一条记忆内容", None, "manual", None).unwrap();
        let second = add_entry(&conn, "第二条记忆内容", None, "manual", None).unwrap();
        assert!(delete_entry(&conn, &first.entry.id).unwrap());
        assert!(!delete_entry(&conn, "missing").unwrap());
        assert_eq!(load(&conn).entries.len(), 1);
        assert_eq!(load(&conn).entries[0].id, second.entry.id);
        clear(&conn).unwrap();
        assert!(load(&conn).entries.is_empty());
    }

    #[test]
    fn merge_extracted_redacts_and_skips_duplicates() {
        let conn = memory_conn();
        add_entry(&conn, "我的部署目标是 staging", None, "manual", None).unwrap();
        let outcome = merge_extracted(
            &conn,
            &[
                MemoryCandidate { text: "我的部署目标是 STAGING".into(), kind: "project".into() },
                MemoryCandidate { text: "我的 key 是 sk-abcdefgh12345678".into(), kind: "user".into() },
                MemoryCandidate { text: "   ".into(), kind: "user".into() },
                MemoryCandidate { text: "我使用 Windows 11 与 PowerShell 7".into(), kind: "user".into() },
            ],
            Some("p-1"),
        )
        .unwrap();
        assert_eq!(outcome.added.len(), 2, "重复与空白候选被跳过");
        assert_eq!(outcome.skipped, 2);
        let stored = load(&conn).entries;
        assert!(stored.iter().all(|item| !item.text.contains("sk-abcdefgh")));
        assert!(stored
            .iter()
            .any(|item| item.text.contains("PowerShell 7") && item.source == "auto" && item.project_id.as_deref() == Some("p-1")));
    }

    #[test]
    fn prompt_lines_filter_by_project_and_respect_budget() {
        let mut config = MemoryConfig::default();
        config.entries = vec![
            entry("g1", "全局事实", "manual", None, 10),
            entry("p1", "项目事实", "manual", Some("p-1"), 20),
            entry("p2", "别的项目事实", "manual", Some("p-2"), 30),
            entry("n1", "最新事实", "auto", None, 40),
        ];
        let (lines, skipped) = prompt_lines(&config, Some("p-1"));
        assert_eq!(skipped, 0);
        assert_eq!(lines.len(), 3, "全局 + 本项目；别的项目不注入");
        assert!(lines[0].contains("最新事实"), "新条目优先");
        assert!(lines.iter().any(|line| line.contains("项目事实")));
        assert!(!lines.iter().any(|line| line.contains("别的项目")));
        // 无项目会话：只注入全局
        let (lines, _) = prompt_lines(&config, None);
        assert_eq!(lines.len(), 2);
        assert!(lines.iter().all(|line| !line.contains("项目事实")));

        // 预算：超过上限的旧条目被计入 skipped
        let mut big = MemoryConfig::default();
        big.entries = (0..40)
            .map(|index| entry(&format!("e{index}"), &"很长的记忆".repeat(60), "manual", None, index))
            .collect();
        let (lines, skipped) = prompt_lines(&big, None);
        assert!(skipped > 0, "超预算条目被跳过");
        assert!(lines.iter().map(|line| line.chars().count() + 1).sum::<usize>() <= MAX_PROMPT_CHARS);
    }

    #[test]
    fn parse_extraction_accepts_object_array_fenced_and_think() {
        let object = r#"{"memories":[{"text":"部署目标是 staging","kind":"project"},{"text":"喜欢简洁回答","kind":"feedback"}]}"#;
        let parsed = parse_extraction(object);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].kind, "project");
        assert_eq!(parsed[1].kind, "feedback");

        let fenced = format!("说明文字\n```json\n{object}\n```\n尾注");
        assert_eq!(parse_extraction(&fenced).len(), 2);

        let thinking = format!(" thinking分析一下</think>{object}");
        assert_eq!(parse_extraction(&thinking).len(), 2);

        // 单独数组 / 字符串条目 / 未知 kind
        let array = r#"[{"text":"数组里的记忆","kind":"weird"},{"text":"   "}]"#;
        let parsed = parse_extraction(array);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].kind, "user", "未知 kind 归一为 user");

        // 说明文字包裹的内嵌数组（没有对象形态时也要能解析）
        let prose_array = r#"结果如下： [{"text":"内嵌数组记忆","kind":"feedback"}] 以上。"#;
        let parsed = parse_extraction(prose_array);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].kind, "feedback");

        // 无候选：空数组 / 垃圾输出
        assert!(parse_extraction(r#"{"memories":[]}"#).is_empty());
        assert!(parse_extraction("Nothing to save.").is_empty());
        // 超过 5 条截断
        let many = json!({
            "memories": (0..8).map(|index| json!({ "text": format!("记忆 {index}") })).collect::<Vec<_>>()
        })
        .to_string();
        assert_eq!(parse_extraction(&many).len(), MAX_EXTRACTED);
    }

    #[test]
    fn extract_input_keeps_tail_when_truncated() {
        let user = "用户消息".repeat(2_000);
        let assistant = "助手回答结尾标记END";
        let input = extract_input(&user, &assistant);
        assert!(input.chars().count() <= MAX_EXTRACT_INPUT_CHARS + 20);
        assert!(input.contains("助手回答结尾标记END"), "保留结尾");
        assert!(input.contains("前文已截断"));
    }

    #[test]
    fn prompt_contract_keeps_extraction_guards() {
        let prompt = MEMORY_EXTRACT_SYSTEM_PROMPT;
        assert!(prompt.contains("At most 5 memories"));
        assert!(prompt.contains("Secrets"));
        assert!(prompt.contains("\"memories\":[]"));
        assert!(prompt.contains("user (who the user is)"));
    }

    #[test]
    fn settings_toggle_preserves_entries() {
        let conn = memory_conn();
        add_entry(&conn, "保留这条记忆", None, "manual", None).unwrap();
        let saved = save_settings(&conn, false, true).unwrap();
        assert!(!saved.enabled);
        assert!(saved.auto_extract);
        let reloaded = load(&conn);
        assert_eq!(reloaded.entries.len(), 1);
        assert_eq!(reloaded.entries[0].text, "保留这条记忆");
    }
}
