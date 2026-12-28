//! 上下文卡（Context Card）：为每个分段生成「来源 + 主题 + 实体 + 消歧 +
//! 适用范围」摘要文本，与分段绑定后参与全文索引、向量嵌入与重排。
//!
//! 设计要点（检索增强方案 §4.3）：
//! - **分段粒度**：卡片按 `doc_segments` 一行生成一次；子切片在索引 / 嵌入时
//!   继承所属分段的卡（注入单元与卡片粒度一致，成本为每分段一次调用）；
//! - **离线补偿**：常驻任务低频扫描，不阻塞 run_doc_steps 主管线；单段失败
//!   置 `context_status=2` 下一轮重试（失败计数持久化，有上限，不无限烧 Key）；
//! - **幂等与复用**：`context_hash = sha256(文档名 + 标题 + 正文 + 邻块标题 +
//!   prompt 版本)`，正文 / 路径 / 文档名未变时跨版本直接复用旧卡；
//! - **索引补齐**（阶段 0）：卡片就绪后由同一任务的第二阶段把 FTS 条目与向量
//!   对齐到当前卡片与配置（`index_dirty` 标记，按文档在生成完毕后一次性补齐）；
//! - **忠实原文**：prompt 强约束只写原文可验证信息；卡片只作检索信号，
//!   不进入最终答案注入正文。

use std::collections::HashMap;

use rusqlite::{params, params_from_iter, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::ingest;

/// 上下文卡生成器版本（参与 context_hash：升级 prompt 后旧卡自动失效重刷）
pub const CONTEXT_PROMPT_VERSION: &str = "v1";

/// 卡片正文硬上限（字符）：公共前缀不应过长，避免多子切片重复放大 token
pub const CARD_MAX_CHARS: usize = 400;

/// 生成输入的 token 预算（分段正文按此截断，沿用 ingest 的估算口径）
pub const CARD_INPUT_MAX_TOKENS: usize = 4096;

/// kv 配置键：上下文卡开关（默认 off——不生成、不参与索引）
pub const CONTEXTUAL_KV_KEY: &str = "fangcun-kb-contextual";

/// 上下文卡模式（宽严等级 off < shadow < on）：全局与知识库覆盖共用同一组取值
pub const MODE_OFF: &str = "off";
pub const MODE_SHADOW: &str = "shadow";
pub const MODE_ON: &str = "on";

/// 补偿扫描的轮询间隔：本地单用户场景下 30s 足够及时，且天然限速
const WORKER_INTERVAL_SECS: u64 = 30;

/// 单轮最多生成的卡片数（批量合批留给后续优化；逐段请求让失败隔离到段）
const DEFAULT_BATCH_SIZE: usize = 4;

/// 单段失败重试上限（`context_attempts` 持久化，重启不清零）：持续失败的段
/// （如模型持续超时）不再逐轮空烧 API Key；输入变化（重切 / 改名后 hash 失配）
/// 或人工「重试」才重新计数
const MAX_ATTEMPTS_PER_SEGMENT: i64 = 3;

/// 补齐阶段每轮最多处理的文档数：全量置脏（如 on→off 切换）后分轮追平，
/// 避免一轮内重嵌全部子切片形成补齐风暴（优先级与新文档优先归 1.2）
const RECONCILE_MAX_DOCS_PER_TICK: usize = 20;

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

    /// 全局生效模式：总开关关闭 / 非法 mode 一律为 off
    pub fn global_mode(&self) -> &str {
        if self.enabled && mode_rank(&self.mode).is_some() {
            self.mode.as_str()
        } else {
            MODE_OFF
        }
    }

    /// 以指定生效模式派生的配置（知识库覆盖 / 全局共用同一组子开关与数值参数）
    pub fn for_mode(&self, mode: &str) -> Self {
        let mut config = self.clone();
        config.mode = if mode_rank(mode).is_some() { mode.to_string() } else { MODE_OFF.to_string() };
        config.enabled = config.mode != MODE_OFF;
        config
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

/* ============ 生效模式（全局 + 知识库覆盖） ============ */

/// 模式宽严等级：off < shadow < on；非法值返回 None
fn mode_rank(mode: &str) -> Option<u8> {
    match mode {
        MODE_OFF => Some(0),
        MODE_SHADOW => Some(1),
        MODE_ON => Some(2),
        _ => None,
    }
}

/// 某文档的生效模式：知识库覆盖优先，多库取最宽松者（on > shadow > off）；
/// 未关联库 / 覆盖值非法时跟随全局。全局非法同样回退 off（与 `generating` 一致）
pub fn effective_mode(global_mode: &str, overrides: &[&str]) -> String {
    let broadest = overrides
        .iter()
        .filter_map(|mode| mode_rank(mode).map(|rank| (*mode, rank)))
        .max_by_key(|(_, rank)| *rank);
    match broadest {
        Some((mode, _)) => mode.to_string(),
        None if mode_rank(global_mode).is_some() => global_mode.to_string(),
        None => MODE_OFF.to_string(),
    }
}

/// 文档 → 生效模式（批量 / 单文档两种装载方式）。索引侧所有「读全局配置」的
/// 位置改为按文档取配置：知识库灰度的最小单元是文档，库覆盖优先于全局。
#[derive(Debug, Clone)]
pub struct DocModes {
    /// 全局配置（子开关 / 数值参数）
    config: ContextualConfig,
    /// 未关联任何知识库（或覆盖值非法）时的生效模式
    global: String,
    by_doc: HashMap<String, String>,
}

impl DocModes {
    /// 批量装载：读全部知识库与文档树，反查文档归属（配置变更置脏 / 补齐 / 统计）
    pub fn load(conn: &Connection, config: &ContextualConfig) -> AppResult<Self> {
        let bases: Vec<Value> =
            crate::db::read_json_list(conn, "SELECT data FROM kb_bases", params![])?;
        let nodes: Vec<Value> =
            crate::db::read_json_list(conn, "SELECT data FROM doc_nodes", params![])?;
        let owners = crate::kb::bases_by_doc(&bases, &nodes);
        let global_mode = config.global_mode().to_string();
        let base_modes = base_mode_map(&bases);
        let mut by_doc = HashMap::with_capacity(owners.len());
        for (doc_id, base_ids) in owners {
            let overrides: Vec<&str> = base_ids
                .iter()
                .filter_map(|id| base_modes.get(id.as_str()).copied())
                .collect();
            by_doc.insert(doc_id, effective_mode(&global_mode, &overrides));
        }
        Ok(Self { config: config.clone(), global: global_mode, by_doc })
    }

    /// 单文档装载：只查父链与知识库配置，不装载整棵文档树（导入 / 嵌入路径）
    pub fn for_doc(conn: &Connection, config: &ContextualConfig, doc_id: &str) -> AppResult<Self> {
        let bases: Vec<Value> =
            crate::db::read_json_list(conn, "SELECT data FROM kb_bases", params![])?;
        let base_modes = base_mode_map(&bases);
        let owners = crate::kb::bases_of_doc_with(conn, &bases, doc_id)?;
        let global_mode = config.global_mode().to_string();
        let overrides: Vec<&str> = owners
            .iter()
            .filter_map(|id| base_modes.get(id.as_str()).copied())
            .collect();
        let mode = effective_mode(&global_mode, &overrides);
        let mut by_doc = HashMap::new();
        by_doc.insert(doc_id.to_string(), mode);
        Ok(Self { config: config.clone(), global: global_mode, by_doc })
    }

    pub fn base(&self) -> &ContextualConfig {
        &self.config
    }

    /// 文档生效模式（未登记的文档跟随全局）
    pub fn mode(&self, doc_id: &str) -> &str {
        self.by_doc.get(doc_id).map(String::as_str).unwrap_or(&self.global)
    }

    /// 文档生效配置（子开关 / 数值参数沿用全局，模式按文档覆盖）
    pub fn config_for(&self, doc_id: &str) -> ContextualConfig {
        self.config.for_mode(self.mode(doc_id))
    }

    /// 是否有任何文档需要生成卡片（全 off 时补偿任务空转，不扫库）
    pub fn any_generating(&self) -> bool {
        self.global != MODE_OFF || self.by_doc.values().any(|mode| mode != MODE_OFF)
    }

    /// 文档是否需要生成卡片（暂停由调用方另判）
    pub fn generating(&self, doc_id: &str) -> bool {
        self.mode(doc_id) != MODE_OFF
    }

    /// 全局生效模式（统计 / 面板展示用）
    pub fn global(&self) -> &str {
        &self.global
    }
}

/// 知识库 id → 覆盖模式（缺省 / 非法值不登记 = 跟随全局）
fn base_mode_map(bases: &[Value]) -> HashMap<&str, &str> {
    bases
        .iter()
        .filter_map(|base| {
            let id = base.get("id")?.as_str()?;
            let mode = base.get("contextMode")?.as_str()?;
            mode_rank(mode)?;
            Some((id, mode))
        })
        .collect()
}

/* ============ 配置快照与置脏范围 ============ */

/// 一次配置变更前后的世界状态（全局配置 + 知识库 + 文档树）。
/// 索引口径 = 生效模式 ∧ 子开关，按文档比较前后差异决定置脏范围：
/// 全局 shadow→on 不动「库覆盖 off」的文档；库覆盖变化只影响该库文档。
#[derive(Debug, Clone)]
pub struct ContextSnapshot {
    pub config: ContextualConfig,
    pub bases: Vec<Value>,
    pub nodes: Vec<Value>,
}

impl ContextSnapshot {
    pub fn capture(conn: &Connection) -> AppResult<Self> {
        Ok(Self {
            config: ContextualConfig::load(conn),
            bases: crate::db::read_json_list(conn, "SELECT data FROM kb_bases", params![])?,
            nodes: crate::db::read_json_list(conn, "SELECT data FROM doc_nodes", params![])?,
        })
    }

    /// 文档 → 知识库 id（快照内文档树）
    fn owners(&self) -> HashMap<String, Vec<String>> {
        crate::kb::bases_by_doc(&self.bases, &self.nodes)
    }

    /// 该文档的索引口径（FTS 是否带卡 / 向量是否带卡）
    fn gate(&self, doc_id: &str, owners: &HashMap<String, Vec<String>>) -> (bool, bool) {
        let overrides: Vec<&str> = owners
            .get(doc_id)
            .map(|ids| {
                ids.iter()
                    .filter_map(|id| {
                        self.bases
                            .iter()
                            .find(|base| base.get("id").and_then(Value::as_str) == Some(id.as_str()))
                            .and_then(|base| base.get("contextMode").and_then(Value::as_str))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let mode = effective_mode(self.config.global_mode(), &overrides);
        let config = self.config.for_mode(&mode);
        (config.use_in_keyword_index(), config.use_in_embedding())
    }

    fn file_ids(&self) -> Vec<String> {
        self.nodes
            .iter()
            .filter(|node| node.get("kind").and_then(Value::as_str) == Some("file"))
            .filter_map(|node| node.get("id").and_then(Value::as_str).map(String::from))
            .collect()
    }
}

/// 前后快照之间「索引口径发生变化」的文档 id（纯函数，可单测）
pub fn docs_with_gate_change(before: &ContextSnapshot, after: &ContextSnapshot) -> Vec<String> {
    let before_owners = before.owners();
    let after_owners = after.owners();
    let mut ids: Vec<String> = before.file_ids();
    for id in after.file_ids() {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids.into_iter()
        .filter(|doc_id| {
            before.gate(doc_id, &before_owners) != after.gate(doc_id, &after_owners)
        })
        .collect()
}

/// 置脏指定文档中「已有卡片 / FTS 带卡 / 向量带卡」的分段：指数口径变化后需要
/// 补齐的只是这些分段（超集无害，补齐阶段再算精确差异）
pub fn mark_dirty_docs(conn: &Connection, doc_ids: &[String]) -> AppResult<usize> {
    let mut total = 0usize;
    for batch in doc_ids.chunks(500) {
        let placeholders = std::iter::repeat("?").take(batch.len()).collect::<Vec<_>>().join(",");
        total += conn.execute(
            &format!(
                "UPDATE doc_segments SET index_dirty = 1
                 WHERE doc_id IN ({placeholders})
                   AND ((context_status = 1 AND context_text IS NOT NULL AND context_text != '')
                        OR fts_card_hash IS NOT NULL
                        OR EXISTS (
                            SELECT 1 FROM doc_chunks c
                            WHERE c.segment_id = doc_segments.id AND c.embed_card_hash IS NOT NULL
                        ))"
            ),
            params_from_iter(batch.iter()),
        )?;
    }
    Ok(total)
}

/// 配置变更（全局或知识库覆盖）后按文档口径差异置脏
pub fn mark_dirty_between(
    conn: &Connection,
    before: &ContextSnapshot,
    after: &ContextSnapshot,
) -> AppResult<usize> {
    let docs = docs_with_gate_change(before, after);
    mark_dirty_docs(conn, &docs)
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
/// `doc_segments`，为「未生成 / 失败重试 / 输入已变化」的启用分段生成上下文卡，
/// 随后把已生成完毕的文档的 FTS / 向量对齐到当前卡片与配置。
/// 锁纪律：与全局 db 锁一致——锁作用域内只做同步读写，HTTP 调用在锁外。
pub fn spawn_worker(runtime: crate::agent::TurnRuntime) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(WORKER_INTERVAL_SECS));
        // 休眠恢复后不补发积压 tick（卡片生成慢一轮无碍）
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            if let Err(error) = process_due_batch(&runtime).await {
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

/// 一轮补偿：阶段一生成卡片 → 阶段二索引补齐。
/// 返回本轮生成的卡片数（0 = 无待生成或配置关闭）。
async fn process_due_batch(runtime: &crate::agent::TurnRuntime) -> AppResult<usize> {
    let (generated, pending_docs) = generate_due_cards(runtime).await?;
    reconcile_dirty(runtime, &pending_docs).await?;
    Ok(generated)
}

/// 阶段一（生成）：锁库取待生成清单 → 锁外逐段请求 → 锁库回写结果。
/// 返回 (生成数, 仍有待生成分段的文档集合)——后者交给补齐阶段门控：
/// 文档的卡片没生成完就不补齐，补齐因此每文档只发生一次。
async fn generate_due_cards(
    runtime: &crate::agent::TurnRuntime,
) -> AppResult<(usize, std::collections::HashSet<String>)> {
    let empty = std::collections::HashSet::new();
    // —— 锁库：读配置 + 解析模型 + 扫描待生成清单 ——
    let (config, plan, due, pending_docs) = {
        let conn = runtime.db.lock();
        let config = ContextualConfig::load(&conn);
        if !config.generating() {
            return Ok((0, empty));
        }
        let Some(plan) = resolve_card_model(&conn) else { return Ok((0, empty)) };
        let (due, pending_docs) = scan_due_segments(&conn, &config)?;
        (config, plan, due, pending_docs)
    };
    if due.is_empty() {
        return Ok((0, pending_docs));
    }
    // 卡片进索引（on 且任一子开关开）才需要置脏；shadow 只落库，不触发补齐
    let affects_index = config.use_in_keyword_index() || config.use_in_embedding();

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
        match outcome {
            Ok(output) => {
                let card = parse_card_text(&output.text, config.max_chars());
                let guard = runtime.db.lock();
                match card {
                    Some(card) => {
                        write_card(&guard, &item.segment_id, &card, &item.expected_hash, affects_index)?;
                    }
                    None => {
                        // 空输出 / 不可解析：按失败记（重试上限内下一轮再试）
                        mark_card_failed(&guard, &item.segment_id)?;
                    }
                }
            }
            Err(error) => {
                let guard = runtime.db.lock();
                let attempts = mark_card_failed(&guard, &item.segment_id)?;
                drop(guard);
                eprintln!(
                    "[sanctum] 上下文卡生成失败（segment {}，已失败 {attempts}/{}）：{error:?}",
                    item.segment_id, MAX_ATTEMPTS_PER_SEGMENT
                );
            }
        }
        processed += 1;
    }
    Ok((processed, pending_docs))
}

/// 阶段二（补齐）：为「已无待生成分段」的 ready 文档把 FTS / 向量对齐到当前卡片
/// 与配置（off 模式也要跑——处理 on→off / on→shadow 切换后的索引回退）。
/// 锁纪律：计划（db）→ FTS 写入（db → fts）→ 向量化（无锁 HTTP）→ 向量落库
/// （db → vectors）；持锁作用域内只做同步读写，guard 不跨 await。
async fn reconcile_dirty(
    runtime: &crate::agent::TurnRuntime,
    busy_docs: &std::collections::HashSet<String>,
) -> AppResult<usize> {
    let plan = {
        let conn = runtime.db.lock();
        crate::kb::reconcile_plan(&conn, busy_docs, RECONCILE_MAX_DOCS_PER_TICK)?
    };
    if plan.is_empty() {
        return Ok(0);
    }
    {
        let conn = runtime.db.lock();
        let mut fts = runtime.fts.lock();
        crate::kb::reconcile_apply_fts(&conn, &mut fts, &plan)?;
    }
    let embedded = crate::kb::reconcile_embed(&runtime.client, &plan).await;
    {
        let conn = runtime.db.lock();
        let mut vectors = runtime.vectors.lock();
        crate::kb::reconcile_apply_vectors(&conn, &mut vectors, &plan, &embedded)?;
    }
    Ok(plan.segments.len())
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

/// 扫描待生成卡片分段：启用 ∧ 所属文档 ready ∧ 无当前有效卡片（未生成 / 失败 /
/// 指纹与当前输入不一致）∧ 失败次数未达上限。
/// 指纹经 `kb::load_segment_cards` 在 Rust 侧重算（改名 / 重切 / prompt 升级都会
/// 在此显形），与索引装配共用同一口径。按 doc_id, seq 顺序取前 `batch_size` 条
/// （同一文档的分段优先做完），并返回全部「仍有待生成分段」的文档集合供补齐门控。
fn scan_due_segments(
    conn: &Connection,
    config: &ContextualConfig,
) -> AppResult<(Vec<DueCard>, std::collections::HashSet<String>)> {
    let ready_docs: Vec<String> = {
        let mut stmt = conn.prepare("SELECT id FROM doc_nodes WHERE status = 'ready' ORDER BY id")?;
        let rows = stmt.query_map(params![], |row| row.get::<_, String>(0))?;
        rows.filter_map(Result::ok).collect()
    };
    let states = crate::kb::load_segment_cards(conn, Some(&ready_docs))?;
    let mut due = Vec::new();
    let mut pending_docs = std::collections::HashSet::new();
    for doc_id in &ready_docs {
        let Some(segments) = states.get(doc_id) else { continue };
        // segments 已按 seq 升序：邻块标题即列表前后一项，与指纹计算口径一致
        for (index, segment) in segments.iter().enumerate() {
            if !segment.enabled || segment.current_card().is_some() {
                continue;
            }
            // 达到重试上限的段不再入队，也不算「待生成」——文档其余分段照常补齐
            if segment.context_attempts >= MAX_ATTEMPTS_PER_SEGMENT {
                continue;
            }
            pending_docs.insert(doc_id.clone());
            if due.len() >= config.batch_size() {
                continue;
            }
            // 正文不入 SegmentCardState（避免状态读取膨胀），只对待生成段回查
            let content: String = conn.query_row(
                "SELECT content FROM doc_segments WHERE id = ?1",
                params![segment.id],
                |row| row.get(0),
            )?;
            let input = CardInput {
                doc_name: &segment.doc_name,
                segment_title: &segment.title,
                segment_content: &content,
                prev_title: index
                    .checked_sub(1)
                    .and_then(|i| segments.get(i))
                    .map(|prev| prev.title.as_str())
                    .unwrap_or(""),
                next_title: segments
                    .get(index + 1)
                    .map(|next| next.title.as_str())
                    .unwrap_or(""),
            };
            due.push(DueCard {
                segment_id: segment.id.clone(),
                input_text: card_input_text(&input, config.max_input_tokens()),
                expected_hash: segment.current_hash.clone(),
            });
        }
    }
    Ok((due, pending_docs))
}

/// 回写生成的卡片（status=1；重复回写幂等）。失败计数归零；
/// `mark_dirty`（卡片会进索引）时置脏，交由补齐阶段把 FTS / 向量跟上
fn write_card(
    conn: &Connection,
    segment_id: &str,
    card: &str,
    hash: &str,
    mark_dirty: bool,
) -> AppResult<()> {
    conn.execute(
        "UPDATE doc_segments
         SET context_text = ?2, context_hash = ?3,
             context_prompt_version = ?4, context_status = 1,
             context_attempts = 0,
             index_dirty = CASE WHEN ?5 THEN 1 ELSE index_dirty END
         WHERE id = ?1",
        params![segment_id, card, hash, CONTEXT_PROMPT_VERSION, mark_dirty],
    )?;
    Ok(())
}

/// 标记生成失败（status=2；失败计数 +1，达到上限前下一轮再试）。返回累计失败次数
fn mark_card_failed(conn: &Connection, segment_id: &str) -> AppResult<i64> {
    let attempts = conn.query_row(
        "UPDATE doc_segments
         SET context_status = 2, context_attempts = context_attempts + 1
         WHERE id = ?1
         RETURNING context_attempts",
        params![segment_id],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(attempts)
}

/// 全局配置变化 → 按文档口径差异置脏（命令层已改用 `mark_dirty_between`，
/// 此处保留 0.1 的入口供单测直接验证置脏口径）
#[cfg(test)]
pub fn mark_dirty_for_config_change(
    conn: &Connection,
    old: &ContextualConfig,
    new: &ContextualConfig,
) -> AppResult<()> {
    let current = ContextSnapshot::capture(conn)?;
    let before = ContextSnapshot { config: old.clone(), ..current.clone() };
    let after = ContextSnapshot { config: new.clone(), ..current };
    mark_dirty_between(conn, &before, &after)?;
    Ok(())
}

/// 校验并保存配置（设置页的唯一写入口）：非法 mode 拒绝；数值 clamp；
/// enabled 由 mode 归一。写前写后比较索引口径，只置脏受影响的文档
pub fn save_config(conn: &Connection, config: ContextualConfig) -> AppResult<Value> {
    let mode = config.mode.trim().to_ascii_lowercase();
    if mode_rank(&mode).is_none() {
        return Err(AppError::msg(format!(
            "非法的上下文卡模式：{}（可选 off / shadow / on）",
            config.mode
        )));
    }
    let before = ContextSnapshot::capture(conn)?;
    let mut next = config;
    next.mode = mode;
    next.enabled = next.mode != MODE_OFF;
    next.max_chars = next.max_chars();
    next.max_input_tokens = next.max_input_tokens();
    next.batch_size = next.batch_size();
    crate::db::kv_set(conn, CONTEXTUAL_KV_KEY, Some(&serde_json::to_string(&next)?))?;
    let after = ContextSnapshot::capture(conn)?;
    mark_dirty_between(conn, &before, &after)?;
    context_stats(conn)
}

/// 手动置脏（设置页「立即补齐」用；`doc_ids = None` 为全部文档）
#[allow(dead_code)] // 设置页接入前仅由单测消费（1.3「立即补齐」）
pub fn mark_dirty(conn: &Connection, doc_ids: Option<&[String]>) -> AppResult<()> {
    match doc_ids {
        None => {
            conn.execute("UPDATE doc_segments SET index_dirty = 1", params![])?;
        }
        Some(ids) if ids.is_empty() => {}
        Some(ids) => {
            let placeholders = std::iter::repeat("?").take(ids.len()).collect::<Vec<_>>().join(",");
            conn.execute(
                &format!("UPDATE doc_segments SET index_dirty = 1 WHERE doc_id IN ({placeholders})"),
                rusqlite::params_from_iter(ids.iter()),
            )?;
        }
    }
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
    let index_dirty = count("SELECT COUNT(*) FROM doc_segments WHERE index_dirty = 1");
    let model_ready = resolve_card_model(conn).is_some();
    Ok(serde_json::json!({
        "config": {
            "enabled": config.enabled,
            "mode": config.mode,
            "useInEmbedding": config.use_in_embedding,
            "useInKeywordIndex": config.use_in_keyword_index,
            "useInRerank": config.use_in_rerank,
            "maxChars": config.max_chars(),
            "maxInputTokens": config.max_input_tokens(),
            "batchSize": config.batch_size(),
        },
        "promptVersion": CONTEXT_PROMPT_VERSION,
        "modelReady": model_ready,
        "total": total,
        "generated": generated,
        "pending": pending,
        "failed": failed,
        "indexDirty": index_dirty,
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

    /* ============ 补偿任务与索引补齐（阶段 0 · 0.1） ============ */

    fn test_db() -> Connection {
        let conn = Connection::open_in_memory().expect("内存库");
        crate::db::init_schema(&conn).expect("建表");
        conn
    }

    /// 插入 ready 文档及其分段（正文固定，邻块标题按 seq 顺序）
    fn seed_doc(conn: &Connection, doc_id: &str, name: &str, status: &str, titles: &[&str]) {
        conn.execute(
            "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
             VALUES (?1, 'file', ?2, 'root', ?3, 0, ?4)",
            params![
                doc_id,
                name,
                status,
                serde_json::json!({
                    "id": doc_id, "kind": "file", "name": name,
                    "parentId": "root", "status": status, "createdAt": 0,
                })
                .to_string()
            ],
        )
        .unwrap();
        for (index, title) in titles.iter().enumerate() {
            conn.execute(
                "INSERT INTO doc_segments (id, doc_id, seq, title, content, tokens, enabled)
                 VALUES (?1, ?2, ?3, ?4, '正文', 10, 1)",
                params![format!("{doc_id}-seg-{index}"), doc_id, index as i64, title],
            )
            .unwrap();
        }
    }

    fn current_hash(conn: &Connection, segment_id: &str) -> String {
        let doc_id = segment_id.rsplit_once("-seg-").map(|(doc, _)| doc.to_string()).unwrap();
        let states = crate::kb::load_segment_cards(conn, Some(&[doc_id.clone()])).unwrap();
        states[&doc_id]
            .iter()
            .find(|segment| segment.id == segment_id)
            .map(|segment| segment.current_hash.clone())
            .unwrap()
    }

    fn column(conn: &Connection, column: &str, segment_id: &str) -> i64 {
        conn.query_row(&format!("SELECT {column} FROM doc_segments WHERE id = ?1"), params![segment_id], |row| {
            row.get(0)
        })
        .unwrap()
    }

    #[test]
    fn scan_skips_exhausted_segments_and_reports_pending_docs() {
        let conn = test_db();
        seed_doc(&conn, "d1", "甲.md", "ready", &["一", "二", "三"]);
        seed_doc(&conn, "d2", "乙.md", "ready", &["一"]);
        seed_doc(&conn, "d3", "丙.md", "processing", &["一"]);
        let config = ContextualConfig { enabled: true, mode: "on".into(), batch_size: 2, ..Default::default() };

        let (due, pending) = scan_due_segments(&conn, &config).unwrap();
        assert_eq!(due.len(), 2, "batch_size = 2");
        assert!(due.iter().all(|item| item.segment_id.starts_with("d1-seg-")), "同一文档的分段优先做完");
        assert_eq!(
            pending,
            ["d1".to_string(), "d2".to_string()].into_iter().collect(),
            "全部仍有待生成分段的文档（processing 文档不参与）"
        );
        assert!(due[0].input_text.contains("【文档名】甲.md"), "{}", due[0].input_text);
        assert!(due[0].input_text.contains("【下一分段标题】二"));
        assert!(!due[0].input_text.contains("上一分段标题"), "首段无上一分段");
        assert!(due[1].input_text.contains("【上一分段标题】一"));
        assert_eq!(due[0].expected_hash, current_hash(&conn, "d1-seg-0"), "指纹与索引装配同口径");

        // 失败达上限的段：不入队、也不算「待生成」
        conn.execute("UPDATE doc_segments SET context_attempts = 3 WHERE doc_id = 'd1'", params![]).unwrap();
        let (due, pending) = scan_due_segments(&conn, &config).unwrap();
        assert!(due.iter().all(|item| item.segment_id == "d2-seg-0"));
        assert_eq!(pending, ["d2".to_string()].into_iter().collect());

        // 已有有效卡片的段不再生成
        conn.execute("UPDATE doc_segments SET context_attempts = 0 WHERE doc_id = 'd1'", params![]).unwrap();
        write_card(&conn, "d1-seg-0", "卡", &current_hash(&conn, "d1-seg-0"), true).unwrap();
        let (due, _) = scan_due_segments(&conn, &config).unwrap();
        assert!(due.iter().all(|item| item.segment_id != "d1-seg-0"));

        // 停用分段不生成
        conn.execute("UPDATE doc_segments SET enabled = 0 WHERE id = 'd2-seg-0'", params![]).unwrap();
        let (due, pending) = scan_due_segments(&conn, &config).unwrap();
        assert!(due.iter().all(|item| item.segment_id != "d2-seg-0"));
        assert!(!pending.contains("d2"));
    }

    #[test]
    fn write_card_marks_dirty_only_when_index_affected_and_tracks_attempts() {
        let conn = test_db();
        seed_doc(&conn, "d1", "甲.md", "ready", &["一"]);
        conn.execute(
            "UPDATE doc_segments SET context_attempts = 2, context_status = 2 WHERE id = 'd1-seg-0'",
            params![],
        )
        .unwrap();
        let hash = current_hash(&conn, "d1-seg-0");

        write_card(&conn, "d1-seg-0", "卡", &hash, true).unwrap();
        assert_eq!(column(&conn, "context_status", "d1-seg-0"), 1);
        assert_eq!(column(&conn, "context_attempts", "d1-seg-0"), 0, "成功归零失败计数");
        assert_eq!(column(&conn, "index_dirty", "d1-seg-0"), 1, "卡片进索引 → 置脏");
        let stored: String = conn
            .query_row("SELECT context_hash FROM doc_segments WHERE id = 'd1-seg-0'", params![], |row| row.get(0))
            .unwrap();
        assert_eq!(stored, hash);

        // 不影响索引（shadow）：重复回写不改变脏标记
        conn.execute("UPDATE doc_segments SET index_dirty = 0 WHERE id = 'd1-seg-0'", params![]).unwrap();
        write_card(&conn, "d1-seg-0", "卡", &hash, false).unwrap();
        assert_eq!(column(&conn, "index_dirty", "d1-seg-0"), 0);

        // 失败计数持久累加
        assert_eq!(mark_card_failed(&conn, "d1-seg-0").unwrap(), 1);
        assert_eq!(mark_card_failed(&conn, "d1-seg-0").unwrap(), 2);
        assert_eq!(column(&conn, "context_status", "d1-seg-0"), 2);
        assert_eq!(column(&conn, "context_attempts", "d1-seg-0"), 2);
    }

    #[test]
    fn config_change_marks_dirty_only_for_index_relevant_scopes() {
        let conn = test_db();
        seed_doc(&conn, "d1", "甲.md", "ready", &["一", "二"]);
        seed_doc(&conn, "d2", "乙.md", "ready", &["一"]);
        // d1-seg-0 有卡片；d2-seg-0 索引里带卡（fts_card_hash）；其余无关
        conn.execute(
            "UPDATE doc_segments SET context_text = '卡', context_status = 1 WHERE id = 'd1-seg-0'",
            params![],
        )
        .unwrap();
        conn.execute("UPDATE doc_segments SET fts_card_hash = 'x' WHERE id = 'd2-seg-0'", params![]).unwrap();
        let off = ContextualConfig::default();
        let shadow = ContextualConfig { enabled: true, mode: "shadow".into(), ..Default::default() };
        let on = ContextualConfig { enabled: true, mode: "on".into(), ..Default::default() };
        let dirty = |id: &str| column(&conn, "index_dirty", id);

        // off → shadow：两个索引子开关的有效值都没变 → 不动索引
        mark_dirty_for_config_change(&conn, &off, &shadow).unwrap();
        assert_eq!((dirty("d1-seg-0"), dirty("d1-seg-1"), dirty("d2-seg-0")), (0, 0, 0));

        // shadow → on：已有卡片的 + 索引带卡片的分段置脏
        mark_dirty_for_config_change(&conn, &shadow, &on).unwrap();
        assert_eq!((dirty("d1-seg-0"), dirty("d1-seg-1"), dirty("d2-seg-0")), (1, 0, 1));

        // on → on（只关重排子开关）：不动索引
        conn.execute("UPDATE doc_segments SET index_dirty = 0", params![]).unwrap();
        let no_rerank = ContextualConfig { use_in_rerank: false, ..on.clone() };
        mark_dirty_for_config_change(&conn, &on, &no_rerank).unwrap();
        assert_eq!((dirty("d1-seg-0"), dirty("d2-seg-0")), (0, 0));

        // on → on（关关键词子开关）：有卡片的分段要退出 FTS
        let no_keyword = ContextualConfig { use_in_keyword_index: false, ..on.clone() };
        mark_dirty_for_config_change(&conn, &on, &no_keyword).unwrap();
        assert_eq!((dirty("d1-seg-0"), dirty("d1-seg-1"), dirty("d2-seg-0")), (1, 0, 1));

        // 手动置脏：按文档 / 全部
        conn.execute("UPDATE doc_segments SET index_dirty = 0", params![]).unwrap();
        mark_dirty(&conn, Some(&["d2".to_string()])).unwrap();
        assert_eq!((dirty("d1-seg-0"), dirty("d2-seg-0")), (0, 1));
        mark_dirty(&conn, None).unwrap();
        assert_eq!((dirty("d1-seg-0"), dirty("d1-seg-1"), dirty("d2-seg-0")), (1, 1, 1));
    }

    #[test]
    fn context_stats_reports_index_dirty() {
        let conn = test_db();
        seed_doc(&conn, "d1", "甲.md", "ready", &["一", "二"]);
        conn.execute("UPDATE doc_segments SET index_dirty = 1 WHERE id = 'd1-seg-0'", params![]).unwrap();
        let stats = context_stats(&conn).unwrap();
        assert_eq!(stats["indexDirty"], 1);
        assert_eq!(stats["pending"], 2);
        assert_eq!(stats["config"]["mode"], "off");
    }

    /* ============ 生效模式与按库灰度（阶段 1 · 1.1） ============ */

    /// 写入带完整 data 的文档节点（成员判定读 doc_nodes.data 的 kind / id）
    fn seed_file_doc(
        conn: &Connection,
        doc_id: &str,
        name: &str,
        created_at: i64,
        parent_id: &str,
        titles: &[&str],
    ) {
        conn.execute(
            "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
             VALUES (?1, 'file', ?2, ?3, 'ready', ?4, ?5)",
            params![
                doc_id,
                name,
                parent_id,
                created_at,
                serde_json::json!({
                    "id": doc_id, "kind": "file", "name": name,
                    "parentId": parent_id, "status": "ready", "createdAt": created_at,
                })
                .to_string()
            ],
        )
        .unwrap();
        for (index, title) in titles.iter().enumerate() {
            conn.execute(
                "INSERT INTO doc_segments (id, doc_id, seq, title, content, tokens, enabled)
                 VALUES (?1, ?2, ?3, ?4, '正文', 10, 1)",
                params![format!("{doc_id}-seg-{index}"), doc_id, index as i64, title],
            )
            .unwrap();
        }
    }

    fn seed_folder(conn: &Connection, folder_id: &str, name: &str) {
        conn.execute(
            "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
             VALUES (?1, 'folder', ?2, 'root', 'ready', 0, ?3)",
            params![
                folder_id,
                name,
                serde_json::json!({
                    "id": folder_id, "kind": "folder", "name": name, "parentId": "root",
                })
                .to_string()
            ],
        )
        .unwrap();
    }

    fn seed_base(
        conn: &Connection,
        base_id: &str,
        mode: Option<&str>,
        doc_ids: &[&str],
        folder_ids: &[&str],
    ) {
        let mut base = serde_json::json!({
            "id": base_id, "name": base_id, "desc": "",
            "recallPolicyId": null, "docIds": doc_ids, "folderIds": folder_ids,
            "createdAt": 0,
        });
        if let Some(mode) = mode {
            base["contextMode"] = serde_json::json!(mode);
        }
        conn.execute(
            "INSERT INTO kb_bases (id, name, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data",
            params![base_id, base_id, base.to_string()],
        )
        .unwrap();
    }

    fn write_card_rows(conn: &Connection, segment_id: &str) {
        conn.execute(
            "UPDATE doc_segments SET context_text = '卡', context_status = 1 WHERE id = ?1",
            params![segment_id],
        )
        .unwrap();
    }

    #[test]
    fn effective_mode_prefers_broadest_base_override() {
        assert_eq!(effective_mode("off", &[]), "off");
        assert_eq!(effective_mode("shadow", &[]), "shadow");
        assert_eq!(effective_mode("off", &["shadow"]), "shadow");
        assert_eq!(effective_mode("on", &["shadow"]), "shadow", "库覆盖优先于全局");
        assert_eq!(effective_mode("off", &["off", "on"]), "on", "多库取最宽松者");
        assert_eq!(effective_mode("on", &["bogus"]), "on", "非法覆盖值忽略");
        assert_eq!(effective_mode("bogus", &[]), "off", "非法全局回退 off");
        assert_eq!(effective_mode("on", &["off", "shadow", "on"]), "on");

        let config = ContextualConfig { enabled: true, mode: "shadow".into(), ..Default::default() };
        assert_eq!(config.global_mode(), "shadow");
        let on = config.for_mode("on");
        assert!(on.enabled && on.mode == "on");
        let off = config.for_mode("off");
        assert!(!off.enabled && off.mode == "off");
        assert!(!off.generating());
    }

    #[test]
    fn doc_modes_resolve_base_override_including_folders() {
        let conn = test_db();
        seed_folder(&conn, "f1", "制度");
        seed_file_doc(&conn, "d1", "甲.md", 10, "root", &["一"]);
        seed_file_doc(&conn, "d2", "乙.md", 20, "f1", &["一"]);
        seed_file_doc(&conn, "d3", "丙.md", 30, "root", &["一"]);
        seed_base(&conn, "kb-on", Some("on"), &["d1"], &[]);
        seed_base(&conn, "kb-shadow", Some("shadow"), &["d2"], &["f1"]);
        seed_base(&conn, "kb-inherit", None, &["d3"], &[]);
        let global = ContextualConfig { enabled: true, mode: "shadow".into(), ..Default::default() };

        let modes = DocModes::load(&conn, &global).unwrap();
        assert_eq!(modes.mode("d1"), "on", "docIds 直接关联");
        assert_eq!(modes.mode("d2"), "shadow", "folderIds 子树关联");
        assert_eq!(modes.mode("d3"), "shadow", "未设覆盖 → 跟随全局");
        assert_eq!(modes.mode("missing"), "shadow", "未登记文档跟随全局");
        assert!(modes.any_generating());

        for doc_id in ["d1", "d2", "d3"] {
            let single = DocModes::for_doc(&conn, &global, doc_id).unwrap();
            assert_eq!(single.mode(doc_id), modes.mode(doc_id), "单文档与批量口径一致");
        }
        // 多库归属取最宽松：同一文档再进一个 off 库不改变 on
        seed_base(&conn, "kb-off", Some("off"), &["d1"], &[]);
        let modes = DocModes::load(&conn, &global).unwrap();
        assert_eq!(modes.mode("d1"), "on");

        // 全部覆盖 off + 全局 off → 补偿任务空转
        let all_off = ContextualConfig::default();
        for (base_id, doc_ids, folder_ids) in [
            ("kb-on", vec!["d1"], vec![]),
            ("kb-shadow", vec![], vec!["f1"]),
            ("kb-inherit", vec!["d3"], vec![]),
        ] {
            seed_base(&conn, base_id, Some("off"), &doc_ids, &folder_ids);
        }
        let off_modes = DocModes::load(&conn, &all_off).unwrap();
        assert_eq!(off_modes.mode("d1"), "off");
        assert!(!off_modes.any_generating());
    }

    #[test]
    fn config_change_marks_dirty_only_where_effective_gate_changes() {
        let conn = test_db();
        seed_file_doc(&conn, "d1", "甲.md", 10, "root", &["一"]);
        seed_file_doc(&conn, "d2", "乙.md", 20, "root", &["一"]);
        seed_base(&conn, "kb-off", Some("off"), &["d1"], &[]);
        write_card_rows(&conn, "d1-seg-0");
        write_card_rows(&conn, "d2-seg-0");
        let dirty = |id: &str| column(&conn, "index_dirty", id);

        // shadow → on：覆盖 off 的 d1 口径不变，未关联的 d2 进入索引
        let shadow = ContextualConfig { enabled: true, mode: "shadow".into(), ..Default::default() };
        let on = ContextualConfig { enabled: true, mode: "on".into(), ..Default::default() };
        mark_dirty_for_config_change(&conn, &shadow, &on).unwrap();
        assert_eq!((dirty("d1-seg-0"), dirty("d2-seg-0")), (0, 1));

        // on → off：d1 仍不受影响（覆盖 off），d2 退出索引
        conn.execute("UPDATE doc_segments SET index_dirty = 0", params![]).unwrap();
        mark_dirty_for_config_change(&conn, &on, &ContextualConfig::default()).unwrap();
        assert_eq!((dirty("d1-seg-0"), dirty("d2-seg-0")), (0, 1));

        // 知识库覆盖变化：只影响该库文档（d1 从 off 改为 on）
        conn.execute("UPDATE doc_segments SET index_dirty = 0", params![]).unwrap();
        let before = ContextSnapshot::capture(&conn).unwrap();
        conn.execute(
            "UPDATE kb_bases SET data = ?2 WHERE id = ?1",
            params![
                "kb-off",
                serde_json::json!({
                    "id": "kb-off", "name": "kb-off", "docIds": ["d1"], "folderIds": [],
                    "contextMode": "on",
                })
                .to_string()
            ],
        )
        .unwrap();
        let after = ContextSnapshot::capture(&conn).unwrap();
        let changed = docs_with_gate_change(&before, &after);
        assert_eq!(changed, vec!["d1".to_string()], "仅覆盖变化的库内文档");
        mark_dirty_between(&conn, &before, &after).unwrap();
        assert_eq!((dirty("d1-seg-0"), dirty("d2-seg-0")), (1, 0));
    }

    #[test]
    fn mark_dirty_docs_skips_segments_without_index_footprint() {
        let conn = test_db();
        seed_file_doc(&conn, "d1", "甲.md", 10, "root", &["一", "二", "三"]);
        write_card_rows(&conn, "d1-seg-0");
        conn.execute("UPDATE doc_segments SET fts_card_hash = 'x' WHERE id = 'd1-seg-1'", params![]).unwrap();
        conn.execute(
            "INSERT INTO doc_chunks (id, doc_id, seq, title, content, tokens, enabled, segment_id)
             VALUES ('c3', 'd1', 3, '三', '正文', 10, 1, 'd1-seg-2')",
            params![],
        )
        .unwrap();
        conn.execute("UPDATE doc_chunks SET embed_card_hash = 'y' WHERE id = 'c3'", params![]).unwrap();
        let dirty = |id: &str| column(&conn, "index_dirty", id);

        let changed = mark_dirty_docs(&conn, &["d1".to_string()]).unwrap();
        assert_eq!(changed, 3, "有卡片 / FTS 带卡 / 向量带卡的三段都置脏");
        assert_eq!((dirty("d1-seg-0"), dirty("d1-seg-1"), dirty("d1-seg-2")), (1, 1, 1));

        conn.execute("UPDATE doc_segments SET index_dirty = 0", params![]).unwrap();
        mark_dirty_docs(&conn, &[]).unwrap();
        assert_eq!(dirty("d1-seg-0"), 0, "空集合不置脏");
    }

    #[test]
    fn save_config_validates_mode_and_clamps_numbers() {
        let conn = test_db();
        let stats = save_config(
            &conn,
            ContextualConfig { mode: "On".into(), ..Default::default() },
        )
        .unwrap();
        assert_eq!(stats["config"]["mode"], "on", "mode 归一为小写并接受合法值");
        assert_eq!(stats["config"]["enabled"], true);
        let stored = ContextualConfig::load(&conn);
        assert!(stored.enabled && stored.mode == "on");

        let stats = save_config(
            &conn,
            ContextualConfig {
                mode: "shadow".into(),
                max_chars: 5,
                max_input_tokens: 10,
                batch_size: 999,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(stats["config"]["maxChars"], 80);
        assert_eq!(stats["config"]["maxInputTokens"], 512);
        assert_eq!(stats["config"]["batchSize"], 32);

        let error = save_config(
            &conn,
            ContextualConfig { mode: "bogus".into(), ..Default::default() },
        )
        .unwrap_err();
        assert!(error.to_string().contains("非法的上下文卡模式"), "{error}");
        assert_eq!(ContextualConfig::load(&conn).mode, "shadow", "非法写入不落库");
    }
}
