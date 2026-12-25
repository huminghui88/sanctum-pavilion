//! 上下文卡（Context Card）：为每个分段生成「来源 + 主题 + 实体 + 消歧 +
//! 适用范围」摘要文本，与分段绑定后参与全文索引、向量嵌入与重排。
//!
//! 设计要点（检索增强方案 §4.3）：
//! - **分段粒度**：卡片按 `doc_segments` 一行生成一次；子切片在索引 / 嵌入时
//!   继承所属分段的卡（注入单元与卡片粒度一致，成本为每分段一次调用）；
//! - **离线补偿**：常驻任务低频扫描，不阻塞 run_doc_steps 主管线；单段失败
//!   置 `context_status=2` 下一轮重试（进程内有重试上限，不无限烧 Key）；
//! - **幂等与复用**：`context_hash = sha256(文档名 + 标题 + 正文 + 邻块标题 +
//!   prompt 版本)`，正文 / 路径 / 文档名未变时跨版本直接复用旧卡；
//! - **忠实原文**：prompt 强约束只写原文可验证信息；卡片只作检索信号，
//!   不进入最终答案注入正文。

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use serde_json::Value;

use crate::error::AppResult;
use crate::ingest;

/// 上下文卡生成器版本（参与 context_hash：升级 prompt 后旧卡自动失效重刷）
pub const CONTEXT_PROMPT_VERSION: &str = "v1";

/// 卡片正文硬上限（字符）：公共前缀不应过长，避免多子切片重复放大 token
pub const CARD_MAX_CHARS: usize = 400;

/// 生成输入的 token 预算（分段正文按此截断，沿用 ingest 的估算口径）
pub const CARD_INPUT_MAX_TOKENS: usize = 4096;

/// kv 配置键：上下文卡开关（默认 off——不生成、不参与索引）
pub const CONTEXTUAL_KV_KEY: &str = "fangcun-kb-contextual";

/// 补偿扫描的轮询间隔：本地单用户场景下 30s 足够及时，且天然限速
const WORKER_INTERVAL_SECS: u64 = 30;

/// 单轮最多生成的卡片数（批量合批留给后续优化；逐段请求让失败隔离到段）
const DEFAULT_BATCH_SIZE: usize = 4;

/// 单段失败重试上限（进程内存计数，重启重置）：持续失败的段（如模型持续
/// 超时）不再逐轮空烧 API Key
const MAX_ATTEMPTS_PER_SEGMENT: u8 = 3;

/// 上下文卡生成的 System 提示词（后端单一事实源）：要求结构化 JSON 输出，
/// 解析失败时调用方回退裸文本。与 agent_aux_request 的通道约束一致：
/// 不调用工具、直接输出正文。
pub const CARD_SYSTEM_PROMPT: &str = r#"你是知识库检索的上下文重建助手。你会收到一份文档切片（分段），以及它所在的文档名、章节标题路径、前后相邻分段的标题。请为该分段生成一张「上下文卡」，用途是帮助检索系统在没有全文上下文时仍能正确匹配与理解该分段。你不回答问题、不做评价、不调用任何工具，只输出卡片。

输出要求（严格 JSON 对象，五个键全部保留，无内容的键给空字符串）：
{"source":"出自《文档名》的哪个章节","topic":"该分段核心内容的一句话概括","entities":["原文出现的关键实体：产品/人物/指标/编号/时间等"],"coreference":"分段中代词或指代表述的消歧，如「它」指××；没有指代则留空","scope":"该分段结论的适用范围或前提条件；没有则留空"}

硬性约束：
1. 忠实原文：只写原文与给定上下文中可验证的信息，严禁编造任何实体、数字或结论。
2. source 必须使用给定的文档名与章节路径原文，不要改写、不要省略。
3. entities 只收原文实际出现的实体；原文没有的不得出现。
4. 用分段原文的相同语言输出；不要输出 JSON 以外的任何文字（包括代码块围栏）。"#;

/// 上下文卡配置（§4.6；存于 kv 的 JSON，前端可在设置页维护，后端只读）。
/// 未知字段忽略，缺省字段走默认值——形状演进不要求迁移。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ContextualConfig {
    /// 总开关（false 时全部能力关闭）
    pub enabled: bool,
    /// off=不生成不改索引 / shadow=只生成落库与统计（不参与检索）/ on=参与索引与检索
    pub mode: String,
    /// 嵌入文本是否携带文档名 + 上下文卡（on 模式下生效；开启会改变余弦分布，
    /// 需按评测重标定 VECTOR_SIMILARITY_FLOOR 后再开）
    pub use_in_embedding: bool,
    /// 全文索引是否写入 context 字段（on 模式下生效；doc_name 字段恒写入，不受此开关约束）
    pub use_in_keyword_index: bool,
    /// 重排送审文本是否携带上下文卡（on 模式下生效）
    pub use_in_rerank: bool,
    /// 卡片正文硬上限（字符）
    pub max_chars: usize,
    /// 生成输入 token 预算
    pub max_input_tokens: usize,
    /// 单轮补偿扫描最多生成的卡片数
    pub batch_size: usize,
}

impl Default for ContextualConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: "off".to_string(),
            use_in_embedding: true,
            use_in_keyword_index: true,
            use_in_rerank: true,
            max_chars: CARD_MAX_CHARS,
            max_input_tokens: CARD_INPUT_MAX_TOKENS,
            batch_size: DEFAULT_BATCH_SIZE,
        }
    }
}

impl ContextualConfig {
    /// 从 kv 读取配置（缺键 / 解析失败回退默认 off）
    pub fn load(conn: &Connection) -> Self {
        crate::db::kv_get(conn, CONTEXTUAL_KV_KEY)
            .ok()
            .flatten()
            .and_then(|text| serde_json::from_str::<ContextualConfig>(&text).ok())
            .unwrap_or_default()
    }

    fn mode_on(&self) -> bool {
        self.enabled && self.mode == "on"
    }

    /// 嵌入文本是否启用新构造（文档名 + 卡片 + 正文）
    pub fn use_in_embedding(&self) -> bool {
        self.mode_on() && self.use_in_embedding
    }

    /// FTS 是否写入 context 字段
    pub fn use_in_keyword_index(&self) -> bool {
        self.mode_on() && self.use_in_keyword_index
    }

    /// 重排送审是否携带卡片
    pub fn use_in_rerank(&self) -> bool {
        self.mode_on() && self.use_in_rerank
    }

    /// 补偿任务是否需要生成（off 模式不生成）
    pub fn generating(&self) -> bool {
        self.enabled && self.mode != "off"
    }

    pub fn batch_size(&self) -> usize {
        self.batch_size.clamp(1, 32)
    }

    pub fn max_chars(&self) -> usize {
        self.max_chars.clamp(80, 2000)
    }

    pub fn max_input_tokens(&self) -> usize {
        self.max_input_tokens.clamp(512, 32_768)
    }
}

/* ============ 输入指纹（幂等 + 跨版本复用） ============ */

/// 单个分段的卡片生成输入（含邻块短信息，用于「这段在全文中承接什么」）
pub struct CardInput<'a> {
    pub doc_name: &'a str,
    pub segment_title: &'a str,
    pub segment_content: &'a str,
    /// 前一个分段的标题（首段为空）
    pub prev_title: &'a str,
    /// 后一个分段的标题（末段为空）
    pub next_title: &'a str,
}

/// 卡片输入指纹：`sha256(文档名 + 标题 + 正文 + 邻块标题 + prompt 版本)`。
/// 正文 / 路径 / 文档名 / prompt 任一变化即视为新输入（旧卡自动失效重刷），
/// 完全一致则跨处理版本直接复用旧卡。
pub fn card_hash(input: &CardInput<'_>) -> String {
    let mut hasher = Sha256::new();
    for part in [
        input.doc_name,
        input.segment_title,
        input.segment_content,
        input.prev_title,
        input.next_title,
        CONTEXT_PROMPT_VERSION,
    ] {
        hasher.update(part.as_bytes());
        hasher.update([0x1f]); // 字段分隔（防拼接歧义）
    }
    format!("{:x}", hasher.finalize())
}

/// 组装发往模型的用户侧输入文本：文档名 / 章节路径 / 邻块短信息齐全，
/// 分段正文按 token 预算截断（保头部——切片装箱本就按头部语义完整切分）。
pub fn card_input_text(input: &CardInput<'_>, max_input_tokens: usize) -> String {
    let mut text = String::new();
    text.push_str("【文档名】");
    text.push_str(if input.doc_name.is_empty() { "（未知）" } else { input.doc_name });
    text.push_str("\n【章节路径】");
    text.push_str(if input.segment_title.is_empty() { "（无标题）" } else { input.segment_title });
    if !input.prev_title.is_empty() {
        text.push_str("\n【上一分段标题】");
        text.push_str(input.prev_title);
    }
    if !input.next_title.is_empty() {
        text.push_str("\n【下一分段标题】");
        text.push_str(input.next_title);
    }
    // 正文按预算截断：头部元信息（文档名 / 标题 / 邻块）固定开销先扣除
    let content = input.segment_content.trim();
    let head_tokens = ingest::estimate_tokens(&text);
    let budget = max_input_tokens.saturating_sub(head_tokens).max(256);
    let truncated = truncate_by_tokens(content, budget);
    text.push_str("\n【分段正文】\n");
    text.push_str(&truncated);
    if truncated.chars().count() < content.chars().count() {
        text.push_str("\n（正文超长，已按预算截断）");
    }
    text
}

/// 按 token 预算截断（近似口径：逐字符累计，估算超预算即停）
fn truncate_by_tokens(text: &str, budget_tokens: usize) -> String {
    let mut out = String::new();
    let mut used = 0usize;
    for ch in text.chars() {
        let cost = if matches!(ch as u32,
            0x4E00..=0x9FFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
        ) { 1 } else { 0 };
        // CJK 按 0.6 token/字（2 字≈1.2，逐字计 1 保守）；其余按 4 字符/token
        let weight = if cost == 1 { 0.6 } else { 0.25 };
        used = (used as f32 + weight).ceil() as usize;
        if used > budget_tokens {
            break;
        }
        out.push(ch);
    }
    out
}

/* ============ 输出解析 ============ */

/// 解析模型输出为卡片正文：优先按 JSON 五字段拼接为可读文本；
/// 解析失败回退裸文本（剥代码围栏）。统一按 max_chars 截断（UTF-8 安全）。
pub fn parse_card_text(raw: &str, max_chars: usize) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let card = parse_card_json(trimmed).unwrap_or_else(|| strip_fences(trimmed).trim().to_string());
    let card = card.trim().to_string();
    if card.is_empty() {
        return None;
    }
    Some(truncate_chars(&card, max_chars))
}

/// 尝试按 JSON 解析并拼接（source / topic / entities / coreference / scope）。
/// 兼容模型输出被代码围栏或前后缀包裹的形态：取首个 `{` 到末个 `}` 之间。
fn parse_card_json(text: &str) -> Option<String> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end < start {
        return None;
    }
    let value: Value = serde_json::from_str(&text[start..=end]).ok()?;
    if !value.is_object() {
        return None;
    }
    let field = |key: &str| -> String {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string()
    };
    let source = field("source");
    let topic = field("topic");
    let coreference = field("coreference");
    let scope = field("scope");
    let entities: Vec<String> = value
        .get("entities")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    // 五要素拼为可读卡片（JSON 键名不入索引；空字段整句跳过）
    let mut parts: Vec<String> = Vec::new();
    if !source.is_empty() {
        parts.push(source);
    }
    if !topic.is_empty() {
        parts.push(topic);
    }
    if !entities.is_empty() {
        parts.push(format!("关键实体：{}", entities.join("、")));
    }
    if !coreference.is_empty() {
        parts.push(coreference);
    }
    if !scope.is_empty() {
        parts.push(format!("适用范围：{scope}"));
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("。") + "。")
}

/// 剥掉 ``` 围栏（模型无视「不要围栏」约束时的兜底）
fn strip_fences(text: &str) -> String {
    let trimmed = text.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let rest = rest.trim_start_matches(|c: char| c.is_ascii_alphanumeric());
        let rest = rest.strip_prefix('\n').unwrap_or(rest);
        return rest.strip_suffix("```").unwrap_or(rest).to_string();
    }
    trimmed.to_string()
}

/// 按字符数截断（UTF-8 安全，不切半个字符）
fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars).collect();
    out.push('…');
    out
}

/* ============ 补偿扫描 Worker（常驻） ============ */

/// 启动常驻补偿任务（finish_startup 阶段调用一次）：每 30s 扫描一轮
/// `doc_segments`，为「未生成 / 失败重试 / 输入已变化」的启用分段生成上下文卡。
/// 锁纪律：与全局 db 锁一致——锁作用域内只做同步读写，HTTP 调用在锁外。
pub fn spawn_worker(runtime: crate::agent::TurnRuntime) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(WORKER_INTERVAL_SECS));
        // 休眠恢复后不补发积压 tick（卡片生成慢一轮无碍）
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // 进程内失败计数：达到上限的段本轮生命周期内不再重试（重启重置）
        let mut attempts: std::collections::HashMap<String, u8> = std::collections::HashMap::new();
        loop {
            ticker.tick().await;
            if let Err(error) = process_due_batch(&runtime, &mut attempts).await {
                eprintln!("[sanctum] 上下文卡补偿任务异常（下一轮重试）：{error}");
            }
        }
    });
}

/// 扫描到的待生成分段（锁内产出，锁外消费）
struct DueCard {
    segment_id: String,
    input_text: String,
    expected_hash: String,
}

/// 一轮补偿：锁库取待生成清单 → 锁外逐段请求 → 锁库回写结果。
/// 返回本轮处理的段数（0 = 无待生成或配置关闭）。
async fn process_due_batch(
    runtime: &crate::agent::TurnRuntime,
    attempts: &mut std::collections::HashMap<String, u8>,
) -> AppResult<usize> {
    // —— 锁库：读配置 + 解析模型 + 扫描待生成清单 ——
    let (config, plan, due) = {
        let conn = runtime.db.lock();
        let config = ContextualConfig::load(&conn);
        if !config.generating() {
            return Ok(0);
        }
        let plan = resolve_card_model(&conn);
        let Some(plan) = plan else { return Ok(0) };
        let due = scan_due_segments(&conn, &config, attempts)?;
        (config, plan, due)
    };
    if due.is_empty() {
        return Ok(0);
    }

    // —— 锁外：逐段生成（失败隔离到段；不阻断其他段与主管线） ——
    let mut processed = 0usize;
    for item in &due {
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let outcome = crate::net::aux_model_request(
            &runtime.client,
            &plan.provider,
            &plan.model,
            CARD_SYSTEM_PROMPT,
            &item.input_text,
            Some(crate::reasoning::aux_max_output(&plan.model, 1_024)),
            std::time::Duration::from_secs(90),
            crate::net::AuxReasoning {
                thinking: crate::reasoning::aux_reasoning_level(&plan.model),
            },
            &cancelled,
            None,
        )
        .await;
                let entry = attempts.entry(item.segment_id.clone()).or_insert(0);
                match outcome {
                    Ok(output) => {
                        let card = parse_card_text(&output.text, config.max_chars());
                        let guard = runtime.db.lock();
                        match card {
                            Some(card) => {
                                write_card(
                                    &guard,
                                    &item.segment_id,
                                    &card,
                                    &item.expected_hash,
                                )?;
                                *entry = 0;
                            }
                            None => {
                                // 空输出 / 不可解析：按失败记（重试上限内下一轮再试）
                                mark_card_failed(&guard, &item.segment_id)?;
                                *entry += 1;
                            }
                        }
                    }
                    Err(error) => {
                        let guard = runtime.db.lock();
                        mark_card_failed(&guard, &item.segment_id)?;
                *entry += 1;
                eprintln!(
                    "[sanctum] 上下文卡生成失败（segment {}，重试 {entry}/{}）：{error:?}",
                    item.segment_id, MAX_ATTEMPTS_PER_SEGMENT
                );
            }
        }
        processed += 1;
    }
    Ok(processed)
}

/// 已解析的卡片生成模型（复用 VisionPlan 形态：provider + model 原文 Value）
pub struct CardModelPlan {
    pub provider: Value,
    pub model: Value,
}

/// 从「文档模型」配置解析上下文卡生成用的 LLM（llmModelId，category=llm）。
/// 未配置 / 已停用返回 None（本轮跳过，不标记失败——配置问题不该烧重试次数）。
pub fn resolve_card_model(conn: &Connection) -> Option<CardModelPlan> {
    let models = crate::db::kv_get(conn, "fangcun-doc-models")
        .ok()
        .flatten()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    let model_id = models.get("llmModelId").and_then(Value::as_str)?;
    if model_id.trim().is_empty() {
        return None;
    }
    let providers: Vec<Value> = crate::db::read_json_list(
        conn,
        "SELECT data FROM providers ORDER BY position",
        params![],
    )
    .ok()?;
    let (provider, model) =
        crate::kb::find_model(&providers, model_id, true, Some("llm"))?;
    Some(CardModelPlan {
        provider: provider.clone(),
        model: model.clone(),
    })
}

/// 扫描待生成卡片分段：启用 ∧ 所属文档 ready ∧
/// （status≠1 ∨ hash 与当前输入不一致 ∨ 卡片文本为空）。
/// hash 在 Rust 侧重算（改名 / 重切 / prompt 升级都会在此显形），SQL 只做粗筛。
fn scan_due_segments(
    conn: &Connection,
    config: &ContextualConfig,
    attempts: &std::collections::HashMap<String, u8>,
) -> AppResult<Vec<DueCard>> {
    // 文档名表（ready 文档才值得生成卡片）
    let doc_names: std::collections::HashMap<String, String> = {
        let mut stmt = conn.prepare("SELECT id, name FROM doc_nodes WHERE status = 'ready'")?;
        let rows = stmt.query_map(params![], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.filter_map(Result::ok).collect()
    };
    // 全部启用分段（按 doc_id, seq 排序——邻块标题按序取）
    #[derive(Clone)]
    struct Row {
        id: String,
        doc_id: String,
        title: String,
        content: String,
        hash: Option<String>,
        text: Option<String>,
    }
    let rows: Vec<Row> = {
        let mut stmt = conn.prepare(
            "SELECT s.id, s.doc_id, s.title, s.content, s.context_hash, s.context_text
             FROM doc_segments s
             JOIN doc_nodes n ON n.id = s.doc_id AND n.status = 'ready'
             WHERE s.enabled = 1
             ORDER BY s.doc_id, s.seq",
        )?;
        let mapped = stmt.query_map(params![], |row| {
            Ok(Row {
                id: row.get(0)?,
                doc_id: row.get(1)?,
                title: row.get(2)?,
                content: row.get(3)?,
                hash: row.get(4)?,
                text: row.get(5)?,
            })
        })?;
        mapped.filter_map(Result::ok).collect()
    };

    let mut due = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let Some(doc_name) = doc_names.get(&row.doc_id) else {
            continue;
        };
        // 邻块标题：同文档内前后一段（物理顺序，含停用段——位置语境不随启停变化）
        let prev_title = index
            .checked_sub(1)
            .and_then(|i| rows.get(i))
            .filter(|prev| prev.doc_id == row.doc_id)
            .map(|prev| prev.title.as_str())
            .unwrap_or("");
        let next_title = rows
            .get(index + 1)
            .filter(|next| next.doc_id == row.doc_id)
            .map(|next| next.title.as_str())
            .unwrap_or("");
        let input = CardInput {
            doc_name,
            segment_title: &row.title,
            segment_content: &row.content,
            prev_title,
            next_title,
        };
        let expected_hash = card_hash(&input);
        let up_to_date = row.hash.as_deref() == Some(expected_hash.as_str())
            && row.text.as_deref().is_some_and(|text| !text.trim().is_empty());
        if up_to_date {
            continue;
        }
        if attempts.get(&row.id).copied().unwrap_or(0) >= MAX_ATTEMPTS_PER_SEGMENT {
            continue;
        }
        let input_text = card_input_text(&input, config.max_input_tokens());
        due.push(DueCard {
            segment_id: row.id.clone(),
            input_text,
            expected_hash,
        });
        if due.len() >= config.batch_size() {
            break;
        }
    }
    Ok(due)
}

/// 回写生成的卡片（status=1；重复回写幂等）
fn write_card(
    conn: &Connection,
    segment_id: &str,
    card: &str,
    hash: &str,
) -> AppResult<()> {
    conn.execute(
        "UPDATE doc_segments
         SET context_text = ?2, context_hash = ?3,
             context_prompt_version = ?4, context_status = 1
         WHERE id = ?1",
        params![segment_id, card, hash, CONTEXT_PROMPT_VERSION],
    )?;
    Ok(())
}

/// 标记生成失败（status=2；下一轮在重试上限内再试）
fn mark_card_failed(conn: &Connection, segment_id: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE doc_segments SET context_status = 2 WHERE id = ?1",
        params![segment_id],
    )?;
    Ok(())
}

/// 上下文卡生成进度统计（运维观测：shadow 模式评估成本 / 失败率用）
pub fn context_stats(conn: &Connection) -> AppResult<Value> {
    let config = ContextualConfig::load(conn);
    let count = |sql: &str| -> i64 {
        conn.query_row(sql, params![], |row| row.get::<_, i64>(0))
            .unwrap_or(0)
    };
    let total = count("SELECT COUNT(*) FROM doc_segments WHERE enabled = 1");
    let generated = count("SELECT COUNT(*) FROM doc_segments WHERE enabled = 1 AND context_status = 1 AND context_text IS NOT NULL AND context_text != ''");
    let pending = count("SELECT COUNT(*) FROM doc_segments WHERE enabled = 1 AND (context_status = 0 OR context_status IS NULL)");
    let failed = count("SELECT COUNT(*) FROM doc_segments WHERE enabled = 1 AND context_status = 2");
    let model_ready = resolve_card_model(conn).is_some();
    Ok(serde_json::json!({
        "config": {
            "enabled": config.enabled,
            "mode": config.mode,
            "useInEmbedding": config.use_in_embedding,
            "useInKeywordIndex": config.use_in_keyword_index,
            "useInRerank": config.use_in_rerank,
        },
        "promptVersion": CONTEXT_PROMPT_VERSION,
        "modelReady": model_ready,
        "total": total,
        "generated": generated,
        "pending": pending,
        "failed": failed,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input<'a>(
        doc: &'a str,
        title: &'a str,
        content: &'a str,
        prev: &'a str,
        next: &'a str,
    ) -> CardInput<'a> {
        CardInput {
            doc_name: doc,
            segment_title: title,
            segment_content: content,
            prev_title: prev,
            next_title: next,
        }
    }

    #[test]
    fn card_hash_is_stable_and_input_sensitive() {
        let base = input("合同.pdf", "三、服务期限", "服务期限自2024年1月1日起。", "", "四、费用");
        let again = input("合同.pdf", "三、服务期限", "服务期限自2024年1月1日起。", "", "四、费用");
        assert_eq!(card_hash(&base), card_hash(&again), "同输入 hash 稳定（幂等键）");
        // 文档名 / 正文 / 邻块 / prompt 版本任一变化 → hash 变化（自动失效重刷）
        let renamed = input("2024服务器维保合同.pdf", "三、服务期限", "服务期限自2024年1月1日起。", "", "四、费用");
        assert_ne!(card_hash(&base), card_hash(&renamed), "文档名变化必须改变 hash");
        let edited = input("合同.pdf", "三、服务期限", "服务期限自2025年1月1日起。", "", "四、费用");
        assert_ne!(card_hash(&base), card_hash(&edited), "正文变化必须改变 hash");
        let resequenced = input("合同.pdf", "三、服务期限", "服务期限自2024年1月1日起。", "二、双方", "四、费用");
        assert_ne!(card_hash(&base), card_hash(&resequenced), "邻块变化（章节重排）必须改变 hash");
    }

    #[test]
    fn card_json_parses_into_readable_text() {
        let raw = r#"```json
{"source":"出自《2024服务器维保合同》第三章","topic":"约定维保服务期限与付款方式","entities":["华为技术有限公司","2024年1月1日","12万元"],"coreference":"「乙方」指华为技术有限公司","scope":"仅适用于2024年度维保服务"}
```"#;
        let card = parse_card_text(raw, 400).expect("应解析成功");
        assert!(card.contains("《2024服务器维保合同》"), "{card}");
        assert!(card.contains("关键实体：华为技术有限公司"), "{card}");
        assert!(card.contains("适用范围：仅适用于2024年度维保服务"), "{card}");
        assert!(!card.contains('"'), "JSON 键名与引号不应留在卡片里：{card}");
        assert!(card.ends_with('。'), "{card}");
    }

    #[test]
    fn card_falls_back_to_raw_text_without_json() {
        let card = parse_card_text("该片段出自《操作手册》第二章，描述登录流程。", 400).unwrap();
        assert_eq!(card, "该片段出自《操作手册》第二章，描述登录流程。");
        assert!(parse_card_text("  ```  ", 400).is_none(), "纯围栏应视为空输出");
        assert!(parse_card_text("", 400).is_none());
    }

    #[test]
    fn card_truncates_at_char_budget() {
        let long = "长".repeat(1000);
        let card = parse_card_text(&long, 400).unwrap();
        assert_eq!(card.chars().count(), 401, "400 字 + 省略号");
        assert!(card.ends_with('…'));
    }

    #[test]
    fn input_text_keeps_meta_and_truncates_content() {
        let content = "实".repeat(20_000);
        let text = card_input_text(
            &input("手册.md", "2.1 登录", &content, "1. 概述", "2.2 登出"),
            4_096,
        );
        assert!(text.starts_with("【文档名】手册.md"));
        assert!(text.contains("【上一分段标题】1. 概述"));
        assert!(text.contains("【下一分段标题】2.2 登出"));
        assert!(text.contains("已按预算截断"), "超长正文应有截断标注");
        assert!(
            ingest::estimate_tokens(&text) < 4_096 + 256,
            "输入应贴近预算（含兜底下限余量），实际 {}",
            ingest::estimate_tokens(&text)
        );
    }

    #[test]
    fn config_defaults_to_off_and_flags_require_on() {
        let config = ContextualConfig::default();
        assert!(!config.enabled);
        assert_eq!(config.mode, "off");
        assert!(!config.generating(), "默认 off 不生成");
        assert!(!config.use_in_embedding(), "默认不参与嵌入");

        // shadow：只生成落库，不参与索引 / 嵌入 / 重排
        let shadow = ContextualConfig { enabled: true, mode: "shadow".into(), ..Default::default() };
        assert!(shadow.generating());
        assert!(!shadow.use_in_embedding() && !shadow.use_in_keyword_index() && !shadow.use_in_rerank());

        // on：参与检索；子开关可以单独关闭
        let on = ContextualConfig { enabled: true, mode: "on".into(), ..Default::default() };
        assert!(on.use_in_embedding() && on.use_in_keyword_index() && on.use_in_rerank());
        let no_embed = ContextualConfig { enabled: true, mode: "on".into(), use_in_embedding: false, ..Default::default() };
        assert!(!no_embed.use_in_embedding());
        assert!(no_embed.use_in_keyword_index());

        // 非法 mode 一律视为未开启
        let weird = ContextualConfig { enabled: true, mode: "Oops".into(), ..Default::default() };
        assert!(!weird.use_in_embedding() && !weird.use_in_keyword_index());
    }
}
