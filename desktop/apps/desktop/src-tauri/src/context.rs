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

/// Tauri 事件名：补偿任务每轮有产出时推送轻量计数（设置页「索引增强」进度）
pub const CONTEXT_PROGRESS_EVENT: &str = "kb-context-progress";

/// 补偿扫描的轮询间隔：本地单用户场景下 30s 足够及时，且天然限速
const WORKER_INTERVAL_SECS: u64 = 30;

/// 单轮最多生成的卡片数（一轮扫描的上限；单文档内可合批减少请求数）
const DEFAULT_BATCH_SIZE: usize = 4;

/// 合批上限：单次请求最多合并的同文档分段数（输入按段数放大，输出预算与超时
/// 同步放大；超过则拆成多次请求）
const CARD_BATCH_MAX_SEGMENTS: usize = 4;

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

/// 合批生成的 System 提示词：同文档多段一次请求，输出带 label 的卡片数组。
/// 五字段语义与单段提示词一致（卡片口径不变，`CONTEXT_PROMPT_VERSION` 不升级）；
/// label 必须原样回填——缺卡 / 重复 / 多余一律由调用方按段回退，绝不按数组位置猜。
pub const CARD_BATCH_SYSTEM_PROMPT: &str = r#"你是知识库检索的上下文重建助手。用户会给出同一文档的多个分段，每个分段以「【分段 S序号】」开头。请为每个分段各生成一张「上下文卡」，用途是帮助检索系统在没有全文上下文时仍能正确匹配与理解该分段。你不回答问题、不做评价、不调用任何工具，只输出卡片。

输出要求（严格 JSON 对象，cards 数组与输入分段一一对应）：
{"cards":[{"label":"S1","source":"出自《文档名》的哪个章节","topic":"该分段核心内容的一句话概括","entities":["原文出现的关键实体：产品/人物/指标/编号/时间等"],"coreference":"分段中代词或指代表述的消歧，如「它」指××；没有指代则留空","scope":"该分段结论的适用范围或前提条件；没有则留空"}]}

硬性约束：
1. label 必须原样使用输入里的 S序号；不得新增、遗漏、重复或合并分段。
2. 每张卡只写它自己那个分段的内容，不得把相邻分段的信息混进来。
3. 忠实原文：只写原文与给定上下文中可验证的信息，严禁编造任何实体、数字或结论。
4. source 必须使用给定的文档名与章节路径原文，不要改写、不要省略。
5. entities 只收原文实际出现的实体；原文没有的不得出现。
6. 用分段原文的相同语言输出；不要输出 JSON 以外的任何文字（包括代码块围栏）。"#;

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
    /// 同文档多分段合批一次请求（按标签对齐；批量失败 / 缺卡回退逐段生成）。
    /// 只改变请求组织方式，卡片语义不变，因此不参与 `card_hash`（切换不重刷旧卡）
    pub use_batch_generation: bool,
    /// 回填暂停：生成与补齐都暂停（配置持久化，重启后保持；不影响检索现有索引）
    pub paused: bool,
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
            use_batch_generation: true,
            paused: false,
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
    /// 由已读出的知识库 / 文档归属构造（批量与预演共用）
    fn from_parts(
        config: &ContextualConfig,
        bases: &[Value],
        owners: &HashMap<String, Vec<String>>,
        global_mode: &str,
    ) -> Self {
        let base_modes = base_mode_map(bases);
        let mut by_doc = HashMap::with_capacity(owners.len());
        for (doc_id, base_ids) in owners {
            let overrides: Vec<&str> = base_ids
                .iter()
                .filter_map(|id| base_modes.get(id.as_str()).copied())
                .collect();
            by_doc.insert(doc_id.clone(), effective_mode(global_mode, &overrides));
        }
        Self { config: config.clone(), global: global_mode.to_string(), by_doc }
    }

    /// 批量装载：读全部知识库与文档树，反查文档归属（配置变更置脏 / 补齐 / 统计）。
    /// 快速路径：没有任何知识库设置覆盖时所有文档跟随全局，无需装载文档树
    pub fn load(conn: &Connection, config: &ContextualConfig) -> AppResult<Self> {
        let bases: Vec<Value> =
            crate::db::read_json_list(conn, "SELECT data FROM kb_bases", params![])?;
        if base_mode_map(&bases).is_empty() {
            return Ok(Self {
                config: config.clone(),
                global: config.global_mode().to_string(),
                by_doc: HashMap::new(),
            });
        }
        let nodes: Vec<Value> =
            crate::db::read_json_list(conn, "SELECT data FROM doc_nodes", params![])?;
        let owners = crate::kb::bases_by_doc(&bases, &nodes);
        Ok(Self::from_parts(config, &bases, &owners, config.global_mode()))
    }

    /// 预演装载：按假设的全局模式解析各文档生效模式（切 on 前的预计影响）
    pub fn load_projected(
        conn: &Connection,
        config: &ContextualConfig,
        global_mode: &str,
    ) -> AppResult<Self> {
        let bases: Vec<Value> =
            crate::db::read_json_list(conn, "SELECT data FROM kb_bases", params![])?;
        let nodes: Vec<Value> =
            crate::db::read_json_list(conn, "SELECT data FROM doc_nodes", params![])?;
        let owners = crate::kb::bases_by_doc(&bases, &nodes);
        Ok(Self::from_parts(config, &bases, &owners, global_mode))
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
    let mut ids: std::collections::HashSet<String> =
        before.file_ids().into_iter().collect();
    ids.extend(after.file_ids());
    let mut changed: Vec<String> = ids
        .into_iter()
        .filter(|doc_id| {
            before.gate(doc_id, &before_owners) != after.gate(doc_id, &after_owners)
        })
        .collect();
    changed.sort();
    changed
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
                 WHERE doc_id IN ({placeholders}) AND {INDEX_FOOTPRINT_WHERE}"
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
    // 正文按预算截断：头部元信息（文档名 / 标题 / 邻块）固定开销先扣除。
    // `kbimg:` URL 在进入卡片提示词前清洗（图片处理阶段 3）：alt 与图片解读
    // 保留，避免文档 id / 图片 id 混入卡片；card_hash 仍用原始正文，指纹口径不变。
    let raw_content = input.segment_content.trim();
    let content = crate::ingest::kb_image::clean_image_refs(raw_content);
    let head_tokens = ingest::estimate_tokens(&text);
    let budget = max_input_tokens.saturating_sub(head_tokens).max(256);
    let truncated = truncate_by_tokens(&content, budget);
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
    card_from_value(&value)
}

/// 五字段对象 → 可读卡片正文（单卡与批量解析共用）。空对象 / 全空字段返回 None。
fn card_from_value(value: &Value) -> Option<String> {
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

/* ============ 合批生成（阶段 3.3） ============ */

/// 分段在批量请求里的标签：文档内序号（seq 唯一且稳定；标题可能重复，不能做标签）
fn card_label(seq: usize) -> String {
    format!("S{seq}")
}

/// 按文档连续分组：扫描顺序已保证文档优先、段内 seq 升序，组内不跨文档，
/// 每组最多 `cap` 段。返回每组的 `due` 下标。
fn batch_groups(due: &[DueCard], cap: usize) -> Vec<Vec<usize>> {
    let cap = cap.max(1);
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut current: Vec<usize> = Vec::new();
    for (index, item) in due.iter().enumerate() {
        let same_doc = current
            .last()
            .map(|&last| due[last].doc_id == item.doc_id)
            .unwrap_or(true);
        if !current.is_empty() && (!same_doc || current.len() >= cap) {
            groups.push(std::mem::take(&mut current));
        }
        current.push(index);
    }
    if !current.is_empty() {
        groups.push(current);
    }
    groups
}

/// 批量生成的用户输入：各段以「【分段 S序号】」分隔，段内直接复用 `card_input_text`
/// （含文档名 / 章节路径 / 邻块标题 / 正文），保证批量与逐段的卡片输入口径一致。
fn card_batch_input_text(items: &[&DueCard]) -> String {
    let mut text = String::new();
    text.push_str(&format!(
        "以下为同一文档的 {} 个分段，请为每个分段各生成一张上下文卡，label 原样回填。\n",
        items.len()
    ));
    for item in items {
        text.push_str(&format!("\n【分段 {}】\n", card_label(item.seq)));
        text.push_str(&item.input_text);
        text.push('\n');
    }
    text
}

/// 解析模型输出为批量卡片：接受 `{"cards":[...]}` 或裸数组，label 取自
/// `label` / `segment` / `seq`；重复 label 以首个为准，缺 label 的条目丢弃。
/// 调用方按 label 严格映射回分段——**不按数组位置兜底**（错配会把错卡写成有效卡）。
fn parse_batch_cards(raw: &str, max_chars: usize) -> HashMap<String, String> {
    let mut cards: HashMap<String, String> = HashMap::new();
    let Some(value) = parse_json_envelope(raw) else {
        return cards;
    };
    let items = value
        .get("cards")
        .and_then(Value::as_array)
        .or_else(|| value.as_array())
        .cloned()
        .unwrap_or_default();
    for item in items {
        let label = item
            .get("label")
            .or_else(|| item.get("segment"))
            .or_else(|| item.get("seq"))
            .and_then(card_label_of);
        let Some(label) = label else { continue };
        let Some(card) = card_from_value(&item) else { continue };
        cards.entry(label).or_insert_with(|| truncate_chars(&card, max_chars));
    }
    cards
}

/// 模型给的 label → 规范形式 `S{n}`：接受 `S3` / `s3` / `#3` / `3`
fn card_label_of(value: &Value) -> Option<String> {
    let raw = match value {
        Value::String(text) => text.trim().to_string(),
        Value::Number(number) => number.to_string(),
        _ => return None,
    };
    let digits: String = raw
        .trim_start_matches(['#', 's', 'S', ' '])
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        return None;
    }
    Some(format!("S{digits}"))
}

/// 从可能带围栏 / 前后说明的文本里截取 JSON 主体（对象或数组）
fn parse_json_envelope(text: &str) -> Option<Value> {
    let trimmed = strip_fences(text).trim().to_string();
    let object_start = trimmed.find('{');
    let array_start = trimmed.find('[');
    let (start, end) = match (object_start, array_start) {
        // 数组先出现（裸数组）或只有数组
        (Some(object), Some(array)) if array < object => (array, trimmed.rfind(']')?),
        (None, Some(array)) => (array, trimmed.rfind(']')?),
        (Some(object), _) => (object, trimmed.rfind('}')?),
        (None, None) => return None,
    };
    if end < start {
        return None;
    }
    serde_json::from_str(&trimmed[start..=end]).ok()
}

/// 把一次批量请求的总 tokens 按各段输入估算权重分摊：余数归最后一段，
/// 保证 `sum(分摊) == total`——每段都写 total 会让成本统计翻 N 倍。
/// 权重全为 0 时平均分；`total <= 0` 或空列表返回全 0。
fn allocate_batch_tokens(total: i64, weights: &[usize]) -> Vec<i64> {
    if weights.is_empty() {
        return Vec::new();
    }
    if total <= 0 {
        return vec![0; weights.len()];
    }
    let sum: usize = weights.iter().sum();
    if sum == 0 {
        let each = total / weights.len() as i64;
        let mut out = vec![each; weights.len()];
        if let Some(last) = out.last_mut() {
            *last += total - each * weights.len() as i64;
        }
        return out;
    }
    let mut out: Vec<i64> = weights
        .iter()
        .map(|&weight| total * weight as i64 / sum as i64)
        .collect();
    let allocated: i64 = out.iter().sum();
    if let Some(last) = out.last_mut() {
        *last += total - allocated;
    }
    out
}

/// 一次请求的实际计费 tokens：端点未回传 usage（approx）时按输入 / 输出估算，
/// 避免成本统计恒为 0（批量与逐段共用）
fn request_tokens(usage: &crate::net::AuxUsage, input: &str, output: &str) -> i64 {
    if usage.approx {
        (crate::ingest::estimate_tokens(input) + crate::ingest::estimate_tokens(output)) as i64
    } else {
        usage.input_tokens + usage.output_tokens
    }
}

/* ============ 补偿扫描 Worker（常驻） ============ */

/// 手动唤醒补偿任务（「立即补齐」不必等 30s 轮询）。`notify_one` 在 worker
/// 正忙时保留一次许可，本轮结束后立即再跑一轮。
static WORKER_WAKE: std::sync::OnceLock<tokio::sync::Notify> = std::sync::OnceLock::new();

fn wake_handle() -> &'static tokio::sync::Notify {
    WORKER_WAKE.get_or_init(tokio::sync::Notify::new)
}

/// 立即触发一轮补偿（设置页「立即补齐」/ 配置变更后可选加速）
pub fn wake_worker() {
    wake_handle().notify_one();
}

/// 启动常驻补偿任务（finish_startup 阶段调用一次）：每 30s 或收到唤醒信号时
/// 扫描一轮 `doc_segments`，为「未生成 / 失败重试 / 输入已变化」的启用分段生成
/// 上下文卡，随后把已生成完毕的文档的 FTS / 向量对齐到当前卡片与配置。
/// 每轮有产出时推送 `kb-context-progress` 轻量计数（设置页进度用）。
/// 锁纪律：与全局 db 锁一致——锁作用域内只做同步读写，HTTP 调用在锁外。
pub fn spawn_worker(runtime: crate::agent::TurnRuntime, app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(WORKER_INTERVAL_SECS));
        // 休眠恢复后不补发积压 tick（卡片生成慢一轮无碍）
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = ticker.tick() => {}
                _ = wake_handle().notified() => {}
            }
            match process_due_batch(&runtime).await {
                Ok((generated, reconciled)) if generated > 0 || reconciled > 0 => {
                    let payload = {
                        let conn = runtime.db.lock();
                        context_progress(&conn).unwrap_or(Value::Null)
                    };
                    let _ = tauri::Emitter::emit(&app, CONTEXT_PROGRESS_EVENT, payload);
                }
                Ok(_) => {}
                Err(error) => {
                    eprintln!("[sanctum] 上下文卡补偿任务异常（下一轮重试）：{error}");
                }
            }
        }
    });
}

/// 扫描到的待生成分段（锁内产出，锁外消费）
struct DueCard {
    segment_id: String,
    /// 所属文档（合批分组键）
    doc_id: String,
    /// 文档名（批量输入只写一次公共头）
    doc_name: String,
    /// 文档内分段序号（批量请求的稳定标签 `S{seq}`；标题可能重复，不做标签）
    seq: usize,
    input_text: String,
    /// 输入文本的 token 估算（批量成本分摊权重）
    input_tokens: usize,
    expected_hash: String,
    /// 该文档的卡片会进索引（on + 任一子开关开）→ 生成后置脏
    affects_index: bool,
}

/// 一轮补偿：阶段一生成卡片 → 阶段二索引补齐。返回 (生成数, 补齐段数)
async fn process_due_batch(runtime: &crate::agent::TurnRuntime) -> AppResult<(usize, usize)> {
    let (generated, pending_docs) = generate_due_cards(runtime).await?;
    let reconciled = reconcile_dirty(runtime, &pending_docs).await?;
    Ok((generated, reconciled))
}

/// 本轮是否值得扫描：暂停 / 全部文档生效 off 时补偿任务空转（不扫库不联网）
pub fn should_run(config: &ContextualConfig, modes: &DocModes) -> bool {
    !config.paused && modes.any_generating()
}

/// 阶段一（生成）：锁库取待生成清单 → 锁外按文档合批 / 逐段请求 → 锁库回写。
/// 返回 (生成数, 仍有待生成分段的文档集合)——后者交给补齐阶段门控：
/// 文档的卡片没生成完就不补齐，补齐因此每文档只发生一次。
async fn generate_due_cards(
    runtime: &crate::agent::TurnRuntime,
) -> AppResult<(usize, std::collections::HashSet<String>)> {
    let empty = std::collections::HashSet::new();
    // —— 锁库：读配置（暂停 / 无任何库开启则空转）+ 解析模型 + 扫描待生成清单 ——
    let (config, plan, due, pending_docs) = {
        let conn = runtime.db.lock();
        let config = ContextualConfig::load(&conn);
        let modes = DocModes::load(&conn, &config)?;
        if !should_run(&config, &modes) {
            return Ok((0, empty));
        }
        let Some(plan) = resolve_card_model(&conn) else { return Ok((0, empty)) };
        let (due, pending_docs) = scan_due_segments(&conn, &config, &modes)?;
        (config, plan, due, pending_docs)
    };
    if due.is_empty() {
        return Ok((0, pending_docs));
    }

    // —— 锁外：按文档分组生成。多段一组时先试合批；批量整体失败 / 缺卡回退逐段，
    //    失败只由逐段请求记账（批量层失败不额外消耗每段重试预算） ——
    let mut processed = 0usize;
    for group in batch_groups(&due, CARD_BATCH_MAX_SEGMENTS) {
        let mut pending = group;
        if config.use_batch_generation && pending.len() > 1 {
            let missing = generate_batch_cards(runtime, &plan, &config, &due, &pending).await?;
            processed += pending.len().saturating_sub(missing.len());
            pending = missing;
        }
        for index in pending {
            generate_one_card(runtime, &plan, &config, &due[index]).await?;
            processed += 1;
        }
    }
    Ok((processed, pending_docs))
}

/// 单段生成（原有逐段路径）：请求 → 解析 → 回写 / 记失败。失败隔离到段。
async fn generate_one_card(
    runtime: &crate::agent::TurnRuntime,
    plan: &CardModelPlan,
    config: &ContextualConfig,
    item: &DueCard,
) -> AppResult<()> {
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
            let tokens = request_tokens(&output.usage, &item.input_text, &output.text);
            let guard = runtime.db.lock();
            match card {
                Some(card) => {
                    write_card(
                        &guard,
                        &item.segment_id,
                        &card,
                        &item.expected_hash,
                        item.affects_index,
                        tokens,
                    )?;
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
    Ok(())
}

/// 同文档多段合批：一次请求生成多张卡，按 label 严格映射回分段。
/// 返回需要逐段回退的下标（批量失败 = 全组；部分缺卡 = 缺失的那些）。
/// 卡片写回沿用各段自己的 `expected_hash`——标签错配的卡不会被 `current_card` 采信。
async fn generate_batch_cards(
    runtime: &crate::agent::TurnRuntime,
    plan: &CardModelPlan,
    config: &ContextualConfig,
    due: &[DueCard],
    group: &[usize],
) -> AppResult<Vec<usize>> {
    let items: Vec<&DueCard> = group.iter().map(|&index| &due[index]).collect();
    let input = card_batch_input_text(&items);
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    // 输出 / 超时按段数放大（单段 1024 tokens / 90s 是单卡预算）
    let segments = items.len() as i64;
    let timeout = std::time::Duration::from_secs((90 * segments as u64).min(300));
    let outcome = crate::net::aux_model_request(
        &runtime.client,
        &plan.provider,
        &plan.model,
        CARD_BATCH_SYSTEM_PROMPT,
        &input,
        Some(crate::reasoning::aux_max_output(&plan.model, 1_024 * segments)),
        timeout,
        crate::net::AuxReasoning {
            thinking: crate::reasoning::aux_reasoning_level(&plan.model),
        },
        &cancelled,
        None,
    )
    .await;
    let Ok(output) = outcome else {
        // 传输层失败：整组回退逐段（逐段请求自己记 attempts）
        return Ok(group.to_vec());
    };
    let cards = parse_batch_cards(&output.text, config.max_chars());
    if cards.is_empty() {
        return Ok(group.to_vec());
    }
    let mut missing: Vec<usize> = Vec::new();
    let mut written: Vec<usize> = Vec::new();
    for &index in group {
        if cards.contains_key(&card_label(due[index].seq)) {
            written.push(index);
        } else {
            missing.push(index);
        }
    }
    if written.is_empty() {
        return Ok(group.to_vec());
    }
    if !missing.is_empty() {
        let labels: Vec<String> = missing.iter().map(|&index| card_label(due[index].seq)).collect();
        eprintln!(
            "[sanctum] 上下文卡合批缺卡（{}，段 {}），缺失段回退逐段生成",
            due[group[0]].doc_name,
            labels.join(" / ")
        );
    }
    // 批量请求的 tokens 只分摊给真正由批量写回的段（回退段记自己的请求成本）
    let weights: Vec<usize> = written.iter().map(|&index| due[index].input_tokens.max(1)).collect();
    let total = request_tokens(&output.usage, &input, &output.text);
    let allocation = allocate_batch_tokens(total, &weights);
    let guard = runtime.db.lock();
    for (slot, &index) in written.iter().enumerate() {
        let item = &due[index];
        let label = card_label(item.seq);
        if let Some(card) = cards.get(&label) {
            write_card(
                &guard,
                &item.segment_id,
                card,
                &item.expected_hash,
                item.affects_index,
                allocation.get(slot).copied().unwrap_or(0),
            )?;
        }
    }
    Ok(missing)
}

/// 阶段二（补齐）：为「已无待生成分段」的 ready 文档把 FTS / 向量对齐到当前卡片
/// 与配置（off 模式也要跑——处理 on→off / on→shadow 切换后的索引回退）。
/// 锁纪律：计划（db）→ FTS 写入（db → fts）→ 向量化（无锁 HTTP）→ 向量落库
/// （db → vectors）；持锁作用域内只做同步读写，guard 不跨 await。
async fn reconcile_dirty(
    runtime: &crate::agent::TurnRuntime,
    busy_docs: &std::collections::HashSet<String>,
) -> AppResult<usize> {
    // 暂停回填：置脏保留，恢复后继续（配置 / 手动置脏不因暂停丢失）
    let paused = {
        let conn = runtime.db.lock();
        ContextualConfig::load(&conn).paused
    };
    if paused {
        return Ok(0);
    }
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
#[derive(Debug)]
pub struct CardModelPlan {
    pub provider: Value,
    pub model: Value,
}

/// 「内容整理模型」解析结果：失败时区分原因，避免把「配了但不可用」也显示成
/// 「未配置」（用户看到的是模型已选，却没有任何可操作提示）
#[derive(Debug)]
pub enum CardModelStatus {
    Ready(CardModelPlan),
    /// 文档模型里未选择内容整理模型
    Unset,
    /// 选择的模型 id 已不在供应商模型列表里（模型被删除 / 供应商被移除）
    Missing,
    /// 模型或所属供应商已停用
    Disabled,
    /// 类别不是 LLM / VLM（例如误选了 Embedding / OCR）
    Unsupported,
}

impl CardModelStatus {
    /// 统计回显用的原因键（Ready 为 None）
    pub fn issue(&self) -> Option<&'static str> {
        match self {
            CardModelStatus::Ready(_) => None,
            CardModelStatus::Unset => Some("unset"),
            CardModelStatus::Missing => Some("missing"),
            CardModelStatus::Disabled => Some("disabled"),
            CardModelStatus::Unsupported => Some("unsupported"),
        }
    }
}

/// 在供应商模型列表里按配置 id 查找（不过滤启用状态与类别，供原因诊断用）
fn locate_doc_model<'a>(providers: &'a [Value], model_id: &str) -> Option<(&'a Value, &'a Value)> {
    for provider in providers {
        if let Some(models) = provider.get("models").and_then(Value::as_array) {
            for model in models {
                if model.get("id").and_then(Value::as_str) == Some(model_id) {
                    return Some((provider, model));
                }
            }
        }
    }
    None
}

/// 从「文档模型」配置解析卡片生成用的内容整理模型。与「知识文档 → 模型设置」
/// 的「内容整理模型（LLM / VLM）」口径一致：LLM 优先，VLM 亦可。
pub fn card_model_status(conn: &Connection) -> CardModelStatus {
    let models = crate::db::kv_get(conn, "fangcun-doc-models")
        .ok()
        .flatten()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    let Some(model_id) = models
        .get("llmModelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
    else {
        return CardModelStatus::Unset;
    };
    let Ok(providers) =
        crate::db::read_json_list(conn, "SELECT data FROM providers ORDER BY position", params![])
    else {
        return CardModelStatus::Missing;
    };
    let Some((provider, model)) = locate_doc_model(&providers, model_id) else {
        return CardModelStatus::Missing;
    };
    let provider_enabled = provider.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let model_enabled = model.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    if !provider_enabled || !model_enabled {
        return CardModelStatus::Disabled;
    }
    let category = model.get("category").and_then(Value::as_str).unwrap_or("");
    if category != "llm" && category != "vlm" {
        return CardModelStatus::Unsupported;
    }
    CardModelStatus::Ready(CardModelPlan {
        provider: provider.clone(),
        model: model.clone(),
    })
}

/// 生成用的模型计划：不可用（未选 / 已删除 / 已停用 / 类别不符）返回 None——
/// 补偿任务跳过本轮且不标记失败，配置问题不该烧重试次数
pub fn resolve_card_model(conn: &Connection) -> Option<CardModelPlan> {
    match card_model_status(conn) {
        CardModelStatus::Ready(plan) => Some(plan),
        _ => None,
    }
}

/// 扫描待生成卡片分段：启用 ∧ 所属文档 ready ∧ 生效模式非 off ∧ 无当前有效
/// 卡片（未生成 / 失败 / 指纹与当前输入不一致）∧ 失败次数未达上限。
/// 指纹经 `kb::load_segment_cards` 在 Rust 侧重算（改名 / 重切 / prompt 升级都会
/// 在此显形），与索引装配共用同一口径。文档按 created_at 倒序（新文档优先），
/// 同文档内按 seq 整批推进；返回全部「仍有待生成分段」的文档集合供补齐门控。
fn scan_due_segments(
    conn: &Connection,
    config: &ContextualConfig,
    modes: &DocModes,
) -> AppResult<(Vec<DueCard>, std::collections::HashSet<String>)> {
    let ready_docs: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT id FROM doc_nodes WHERE status = 'ready' ORDER BY created_at DESC, id")?;
        let rows = stmt.query_map(params![], |row| row.get::<_, String>(0))?;
        rows.filter_map(Result::ok).collect()
    };
    let states = crate::kb::load_segment_cards(conn, Some(&ready_docs))?;
    let mut due = Vec::new();
    let mut pending_docs = std::collections::HashSet::new();
    for doc_id in &ready_docs {
        // 全 off 的库内文档不生成（库覆盖优先于全局）
        if !modes.generating(doc_id) {
            continue;
        }
        let doc_config = modes.config_for(doc_id);
        // 卡片进索引（on 且任一子开关开）才需要置脏；shadow 只落库不触发补齐
        let affects_index = doc_config.use_in_keyword_index() || doc_config.use_in_embedding();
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
            let input_text = card_input_text(&input, config.max_input_tokens());
            due.push(DueCard {
                segment_id: segment.id.clone(),
                doc_id: doc_id.clone(),
                doc_name: segment.doc_name.clone(),
                seq: segment.seq,
                input_tokens: crate::ingest::estimate_tokens(&input_text),
                input_text,
                expected_hash: segment.current_hash.clone(),
                affects_index,
            });
        }
    }
    Ok((due, pending_docs))
}

/// 回写生成的卡片（status=1；重复回写幂等）。失败计数归零，记录生成消耗
/// tokens（成本统计）；`mark_dirty`（卡片会进索引）时置脏，交由补齐阶段把
/// FTS / 向量跟上
fn write_card(
    conn: &Connection,
    segment_id: &str,
    card: &str,
    hash: &str,
    mark_dirty: bool,
    tokens: i64,
) -> AppResult<()> {
    conn.execute(
        "UPDATE doc_segments
         SET context_text = ?2, context_hash = ?3,
             context_prompt_version = ?4, context_status = 1,
             context_attempts = 0, context_tokens = ?6, context_reused = 0,
             index_dirty = CASE WHEN ?5 THEN 1 ELSE index_dirty END
         WHERE id = ?1",
        params![segment_id, card, hash, CONTEXT_PROMPT_VERSION, mark_dirty, tokens.max(0)],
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

/// 分段「已有索引足迹」的判定（置脏与预演共用）：已有卡片（进入索引）或
/// 索引里带卡片（退出索引）才需要补齐，超集无害
const INDEX_FOOTPRINT_WHERE: &str = "((context_status = 1 AND context_text IS NOT NULL AND context_text != '')
     OR fts_card_hash IS NOT NULL
     OR EXISTS (
         SELECT 1 FROM doc_chunks c
         WHERE c.segment_id = doc_segments.id AND c.embed_card_hash IS NOT NULL
     ))";

/// 手动置脏（设置页「立即补齐」用；`doc_ids = None` 为全部文档）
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

/// 失败重试：把失败分段重新入队（清零失败计数），下一轮补偿任务重试。
/// 返回重置的分段数（「重试失败」按钮）
pub fn retry_failed(conn: &Connection) -> AppResult<usize> {
    Ok(conn.execute(
        "UPDATE doc_segments SET context_status = 0, context_attempts = 0
         WHERE context_status = 2",
        params![],
    )?)
}

/// 单个文档的卡片计数（按库聚合的输入）
#[derive(Debug, Default, Clone, Copy)]
struct DocCounts {
    total: i64,
    generated: i64,
    pending: i64,
    failed: i64,
    dirty: i64,
    tokens: i64,
    reused: i64,
}

impl DocCounts {
    fn add(&mut self, other: &DocCounts) {
        self.total += other.total;
        self.generated += other.generated;
        self.pending += other.pending;
        self.failed += other.failed;
        self.dirty += other.dirty;
        self.tokens += other.tokens;
        self.reused += other.reused;
    }

    fn json(&self) -> Value {
        serde_json::json!({
            "segments": self.total,
            "generated": self.generated,
            "pending": self.pending,
            "failed": self.failed,
            "indexDirty": self.dirty,
            "tokens": self.tokens,
            "reused": self.reused,
        })
    }
}

/// 按文档聚合的启用分段计数（一条 SQL，避免逐库多次查询）。
/// 待生成 / 失败只统计「生效模式非 off」的文档——off 库的待生成分段不会入队，
/// 计进进度会让人误以为还有回填任务在跑；总数 / 已生成 / 待补齐仍是全量口径。
fn doc_counts(conn: &Connection, modes: &DocModes) -> AppResult<HashMap<String, DocCounts>> {
    let mut stmt = conn.prepare(
        "SELECT doc_id,
                COUNT(*),
                COALESCE(SUM(CASE WHEN context_status = 1 AND context_text IS NOT NULL
                                        AND context_text != '' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN context_status = 0 OR context_status IS NULL THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN context_status = 2 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(index_dirty), 0),
                COALESCE(SUM(context_tokens), 0),
                COALESCE(SUM(context_reused), 0)
           FROM doc_segments WHERE enabled = 1 GROUP BY doc_id",
    )?;
    let rows = stmt.query_map(params![], |row| {
        Ok((
            row.get::<_, String>(0)?,
            DocCounts {
                total: row.get(1)?,
                generated: row.get(2)?,
                pending: row.get(3)?,
                failed: row.get(4)?,
                dirty: row.get(5)?,
                tokens: row.get(6)?,
                reused: row.get(7)?,
            },
        ))
    })?;
    let mut map = HashMap::new();
    for row in rows {
        let (doc_id, mut counts) = row?;
        if !modes.generating(&doc_id) {
            counts.pending = 0;
            counts.failed = 0;
        }
        map.insert(doc_id, counts);
    }
    Ok(map)
}

/// 预计需要重嵌入的子切片数与需重写 FTS 的分段数（给定生效口径）。
/// 精确口径：逐段重算当前卡片指纹，与索引记录的 hash 比对（面板切 on 前预演）
pub fn preview_reembed(conn: &Connection, modes: &DocModes) -> AppResult<(usize, usize)> {
    let states = crate::kb::load_segment_cards(conn, None)?;
    let embed_docs = crate::kb::docs_with_embedding_model(conn)?;
    let mut carried: HashMap<String, Vec<Option<String>>> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT c.segment_id, c.embed_card_hash FROM doc_chunks c
             WHERE c.enabled = 1 AND c.segment_id IS NOT NULL",
        )?;
        let rows =
            stmt.query_map(params![], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))?;
        for row in rows {
            let (segment_id, hash) = row?;
            carried.entry(segment_id).or_default().push(hash);
        }
    }
    let mut reembed = 0usize;
    let mut fts_segments = 0usize;
    for (doc_id, segments) in &states {
        let config = modes.config_for(doc_id);
        let has_embedding = embed_docs.contains(doc_id);
        for segment in segments.iter().filter(|segment| segment.enabled) {
            if segment.fts_card_hash.as_deref() != segment.expected_fts_hash(&config) {
                fts_segments += 1;
            }
            if !has_embedding {
                continue;
            }
            let expected = segment.expected_embed_hash(&config);
            if let Some(hashes) = carried.get(&segment.id) {
                reembed += hashes.iter().filter(|hash| hash.as_deref() != expected).count();
            }
        }
    }
    Ok((reembed, fts_segments))
}

/// 指定文档中「已有索引足迹」的分段数（预演置脏范围）
fn index_footprint_segments(conn: &Connection, doc_ids: &[String]) -> AppResult<usize> {
    let mut total = 0usize;
    for batch in doc_ids.chunks(500) {
        let placeholders = std::iter::repeat("?").take(batch.len()).collect::<Vec<_>>().join(",");
        total += conn.query_row(
            &format!(
                "SELECT COUNT(*) FROM doc_segments WHERE doc_id IN ({placeholders}) AND {INDEX_FOOTPRINT_WHERE}"
            ),
            rusqlite::params_from_iter(batch.iter()),
            |row| row.get::<_, i64>(0),
        )? as usize;
    }
    Ok(total)
}

/// 模式预演（切 on 前的确认弹窗）：以假设的全局模式重算需要重嵌入的子切片数、
/// 需重写 FTS 的分段数与置脏分段数
pub fn preview_mode(conn: &Connection, mode: &str) -> AppResult<Value> {
    let mode = mode.trim().to_ascii_lowercase();
    if mode_rank(&mode).is_none() {
        return Err(AppError::msg(format!(
            "非法的上下文卡模式：{mode}（可选 off / shadow / on）"
        )));
    }
    let config = ContextualConfig::load(conn);
    let projected_config = config.for_mode(&mode);
    let modes = DocModes::load_projected(conn, &config, projected_config.global_mode())?;
    let (reembed_chunks, fts_segments) = preview_reembed(conn, &modes)?;
    let current = ContextSnapshot::capture(conn)?;
    let after = ContextSnapshot { config: projected_config, ..current.clone() };
    let changed = docs_with_gate_change(&current, &after);
    let dirty_segments = index_footprint_segments(conn, &changed)?;
    Ok(serde_json::json!({
        "mode": mode,
        "reembedChunks": reembed_chunks,
        "ftsSegments": fts_segments,
        "dirtySegments": dirty_segments,
    }))
}

/// 轻量进度计数（`kb-context-progress` 事件载荷；不含成本预演等重查询）。
/// 待生成 / 失败与 `context_stats` 同口径（只统计生效模式非 off 的文档）
pub fn context_progress(conn: &Connection) -> AppResult<Value> {
    let config = ContextualConfig::load(conn);
    let modes = DocModes::load(conn, &config)?;
    let counts = doc_counts(conn, &modes)?;
    let mut totals = DocCounts::default();
    for counts in counts.values() {
        totals.add(counts);
    }
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0);
    Ok(serde_json::json!({
        "generated": totals.generated,
        "pending": totals.pending,
        "failed": totals.failed,
        "indexDirty": totals.dirty,
        "tokensTotal": totals.tokens,
        "at": at,
    }))
}

/// 上下文卡生成进度与成本统计（运维观测：shadow 模式评估成本 / 失败率用）：
/// 总量 / 生成 / 失败 / 待补齐、累计 tokens 与缓存命中、预计重嵌入量、按库统计
pub fn context_stats(conn: &Connection) -> AppResult<Value> {
    let config = ContextualConfig::load(conn);
    let modes = DocModes::load(conn, &config)?;
    let counts = doc_counts(conn, &modes)?;
    let mut totals = DocCounts::default();
    for counts in counts.values() {
        totals.add(counts);
    }
    let (pending_embed, pending_fts) = preview_reembed(conn, &modes).unwrap_or((0, 0));
    let model_status = card_model_status(conn);
    let model_ready = matches!(model_status, CardModelStatus::Ready(_));
    let model_issue = model_status.issue();

    // 按库聚合：文档归属来自知识库镜像（忽略文档状态，与生效模式判定一致）
    let snapshot = ContextSnapshot::capture(conn)?;
    let owners = snapshot.owners();
    let mut base_docs: HashMap<String, Vec<String>> = HashMap::new();
    for (doc_id, base_ids) in &owners {
        for base_id in base_ids {
            base_docs.entry(base_id.clone()).or_default().push(doc_id.clone());
        }
    }
    let mut bases: Vec<Value> = Vec::new();
    for base in &snapshot.bases {
        let Some(id) = base.get("id").and_then(Value::as_str) else { continue };
        let name = base.get("name").and_then(Value::as_str).unwrap_or(id);
        let override_mode = base
            .get("contextMode")
            .and_then(Value::as_str)
            .filter(|mode| mode_rank(mode).is_some());
        let overrides: Vec<&str> = override_mode.into_iter().collect();
        let docs = base_docs.get(id).cloned().unwrap_or_default();
        let mut aggregate = DocCounts::default();
        for doc_id in &docs {
            if let Some(counts) = counts.get(doc_id) {
                aggregate.add(counts);
            }
        }
        let mut row = aggregate.json();
        row["id"] = serde_json::json!(id);
        row["name"] = serde_json::json!(name);
        row["docs"] = serde_json::json!(docs.len());
        row["override"] = serde_json::json!(override_mode);
        let effective =
            effective_mode(modes.global(), &overrides);
        row["effective"] = serde_json::json!(effective);
        bases.push(row);
    }
    bases.sort_by(|a, b| {
        a["name"].as_str().unwrap_or("").cmp(b["name"].as_str().unwrap_or(""))
    });

    // 未关联任何知识库的文档单独成桶
    let mut unassigned = DocCounts::default();
    let mut unassigned_docs = 0usize;
    for doc_id in snapshot.file_ids() {
        if owners.contains_key(&doc_id) {
            continue;
        }
        unassigned_docs += 1;
        if let Some(counts) = counts.get(&doc_id) {
            unassigned.add(counts);
        }
    }
    let mut unassigned_row = unassigned.json();
    unassigned_row["docs"] = serde_json::json!(unassigned_docs);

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
            "useBatchGeneration": config.use_batch_generation,
            "paused": config.paused,
        },
        "promptVersion": CONTEXT_PROMPT_VERSION,
        "modelReady": model_ready,
        "modelIssue": model_issue,
        "paused": config.paused,
        "total": totals.total,
        "generated": totals.generated,
        "pending": totals.pending,
        "failed": totals.failed,
        "indexDirty": totals.dirty,
        "tokensTotal": totals.tokens,
        "cardsReused": totals.reused,
        "pendingEmbedChunks": pending_embed,
        "pendingFtsSegments": pending_fts,
        "bases": bases,
        "unassigned": unassigned_row,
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
    fn input_text_cleans_kbimg_refs_but_keeps_alt_and_reading() {
        // 图片处理阶段 3：卡片输入不含 kbimg URL；alt 与「图片解读」保留
        let content =
            "![图 1 · 第 3 页 · 架构图](kbimg:doc-1/img-a.png)\n图片解读：网关与存储两层。\n正文";
        let text = card_input_text(&input("手册.md", "2.1 架构", content, "", ""), 4_096);
        assert!(!text.contains("kbimg:"), "{text}");
        assert!(text.contains("图 1 · 第 3 页 · 架构图"), "{text}");
        assert!(text.contains("图片解读：网关与存储两层。"), "{text}");
        // 纯文本输入不受影响
        let plain = card_input_text(&input("手册.md", "2.1 登录", "下载后解压", "", ""), 4_096);
        assert!(plain.contains("【分段正文】\n下载后解压"), "{plain}");
    }

    #[test]
    fn config_defaults_to_off_and_flags_require_on() {
        let config = ContextualConfig::default();
        assert!(!config.enabled);
        assert_eq!(config.mode, "off");
        assert_eq!(config.global_mode(), "off", "默认 off 不生成");
        assert!(!config.use_in_embedding(), "默认不参与嵌入");

        // shadow：只生成落库，不参与索引 / 嵌入 / 重排
        let shadow = ContextualConfig { enabled: true, mode: "shadow".into(), ..Default::default() };
        assert_eq!(shadow.global_mode(), "shadow");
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
        let modes = DocModes::load(&conn, &config).unwrap();

        let (due, pending) = scan_due_segments(&conn, &config, &modes).unwrap();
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
        let (due, pending) = scan_due_segments(&conn, &config, &modes).unwrap();
        assert!(due.iter().all(|item| item.segment_id == "d2-seg-0"));
        assert_eq!(pending, ["d2".to_string()].into_iter().collect());

        // 已有有效卡片的段不再生成
        conn.execute("UPDATE doc_segments SET context_attempts = 0 WHERE doc_id = 'd1'", params![]).unwrap();
        write_card(&conn, "d1-seg-0", "卡", &current_hash(&conn, "d1-seg-0"), true, 42).unwrap();
        let (due, _) = scan_due_segments(&conn, &config, &modes).unwrap();
        assert!(due.iter().all(|item| item.segment_id != "d1-seg-0"));

        // 停用分段不生成
        conn.execute("UPDATE doc_segments SET enabled = 0 WHERE id = 'd2-seg-0'", params![]).unwrap();
        let (due, pending) = scan_due_segments(&conn, &config, &modes).unwrap();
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

        write_card(&conn, "d1-seg-0", "卡", &hash, true, 42).unwrap();
        assert_eq!(column(&conn, "context_status", "d1-seg-0"), 1);
        assert_eq!(column(&conn, "context_attempts", "d1-seg-0"), 0, "成功归零失败计数");
        assert_eq!(column(&conn, "index_dirty", "d1-seg-0"), 1, "卡片进索引 → 置脏");
        assert_eq!(column(&conn, "context_tokens", "d1-seg-0"), 42, "记录生成消耗 tokens");
        assert_eq!(column(&conn, "context_reused", "d1-seg-0"), 0, "新生成不是缓存命中");
        let stored: String = conn
            .query_row("SELECT context_hash FROM doc_segments WHERE id = 'd1-seg-0'", params![], |row| row.get(0))
            .unwrap();
        assert_eq!(stored, hash);

        // 不影响索引（shadow）：重复回写不改变脏标记
        conn.execute("UPDATE doc_segments SET index_dirty = 0 WHERE id = 'd1-seg-0'", params![]).unwrap();
        write_card(&conn, "d1-seg-0", "卡", &hash, false, 42).unwrap();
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
        assert_eq!(stats["total"], 2, "总数是启用分段全量口径");
        assert_eq!(stats["pending"], 0, "off 模式下的待生成不入队，不计入进度");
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
        assert_eq!(off.global_mode(), "off");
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

    /* ============ 回填管控 / 成本 / 预演（阶段 1 · 1.2） ============ */

    fn seed_chunk(conn: &Connection, chunk_id: &str, doc_id: &str, segment_id: &str, seq: usize) {
        conn.execute(
            "INSERT INTO doc_chunks (id, doc_id, seq, title, content, tokens, enabled, segment_id)
             VALUES (?1, ?2, ?3, '切片', '正文', 10, 1, ?4)",
            params![chunk_id, doc_id, seq as i64, segment_id],
        )
        .unwrap();
    }

    /// 为文档绑定可解析的 embedding 模型（成本预演只统计这些文档的子切片）
    fn bind_embedding(conn: &Connection, doc_id: &str) {
        conn.execute(
            "INSERT INTO providers (id, name, position, data) VALUES ('p1', 'P', 0, ?1)",
            params![
                serde_json::json!({
                    "id": "p1", "name": "P", "enabled": true,
                    "models": [{ "id": "emb-1", "modelId": "text-emb", "category": "embedding", "enabled": true }],
                })
                .to_string()
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_chunk_policies (id, name, data) VALUES ('cp1', '默认', ?1)",
            params![
                serde_json::json!({ "id": "cp1", "name": "默认", "embeddingModelId": "emb-1" })
                    .to_string()
            ],
        )
        .unwrap();
        conn.execute(
            "UPDATE doc_nodes SET data = json_set(data, '$.chunkPolicyId', 'cp1') WHERE id = ?1",
            params![doc_id],
        )
        .unwrap();
    }

    #[test]
    fn worker_skips_paused_and_all_off() {
        let conn = test_db();
        seed_file_doc(&conn, "d1", "甲.md", 10, "root", &["一"]);
        let paused = ContextualConfig {
            enabled: true,
            mode: "shadow".into(),
            paused: true,
            ..Default::default()
        };
        let modes = DocModes::load(&conn, &paused).unwrap();
        assert!(!should_run(&paused, &modes), "暂停时补偿任务空转");
        let resumed = ContextualConfig { paused: false, ..paused };
        assert!(should_run(&resumed, &modes), "恢复后继续回填");

        let off = ContextualConfig::default();
        let off_modes = DocModes::load(&conn, &off).unwrap();
        assert!(!should_run(&off, &off_modes), "全局 off 且无库覆盖时空转");
    }

    #[test]
    fn scan_prefers_newest_docs() {
        let conn = test_db();
        seed_file_doc(&conn, "d-old", "旧.md", 10, "root", &["一", "二"]);
        seed_file_doc(&conn, "d-new", "新.md", 20, "root", &["一", "二"]);
        let config =
            ContextualConfig { enabled: true, mode: "on".into(), batch_size: 2, ..Default::default() };
        let modes = DocModes::load(&conn, &config).unwrap();
        let (due, _) = scan_due_segments(&conn, &config, &modes).unwrap();
        assert_eq!(due.len(), 2, "本轮批量上限");
        assert!(due.iter().all(|item| item.segment_id.starts_with("d-new")), "新文档优先");
    }

    #[test]
    fn retry_failed_requeues_exhausted_segments() {
        let conn = test_db();
        seed_file_doc(&conn, "d1", "甲.md", 10, "root", &["一", "二"]);
        conn.execute(
            "UPDATE doc_segments SET context_status = 2, context_attempts = 3 WHERE id = 'd1-seg-0'",
            params![],
        )
        .unwrap();
        conn.execute(
            "UPDATE doc_segments SET context_status = 1, context_text = '卡' WHERE id = 'd1-seg-1'",
            params![],
        )
        .unwrap();
        assert_eq!(retry_failed(&conn).unwrap(), 1);
        assert_eq!(column(&conn, "context_status", "d1-seg-0"), 0);
        assert_eq!(column(&conn, "context_attempts", "d1-seg-0"), 0, "重试清零失败计数");
        assert_eq!(column(&conn, "context_status", "d1-seg-1"), 1, "已生成的分段不受影响");
    }

    #[test]
    fn context_stats_aggregates_costs_and_bases() {
        let conn = test_db();
        seed_folder(&conn, "f1", "制度");
        seed_file_doc(&conn, "d1", "甲.md", 10, "f1", &["一", "二"]);
        seed_file_doc(&conn, "d2", "乙.md", 20, "root", &["一"]);
        seed_base(&conn, "kb-1", Some("on"), &[], &["f1"]);
        conn.execute(
            "UPDATE doc_segments SET context_status = 1, context_text = '卡', context_hash = 'h',
                context_tokens = 100
             WHERE id = 'd1-seg-0'",
            params![],
        )
        .unwrap();
        conn.execute(
            "UPDATE doc_segments SET context_status = 2, context_attempts = 1 WHERE id = 'd1-seg-1'",
            params![],
        )
        .unwrap();
        conn.execute(
            "UPDATE doc_segments SET context_status = 1, context_text = '旧卡', context_hash = 'h',
                context_reused = 1
             WHERE id = 'd2-seg-0'",
            params![],
        )
        .unwrap();

        let stats = context_stats(&conn).unwrap();
        assert_eq!(stats["total"], 3);
        assert_eq!(stats["generated"], 2);
        assert_eq!(stats["failed"], 1);
        assert_eq!(stats["tokensTotal"], 100);
        assert_eq!(stats["cardsReused"], 1);
        assert_eq!(stats["pendingEmbedChunks"], 0, "无 embedding 模型的库不产生重嵌");
        let bases = stats["bases"].as_array().unwrap();
        assert_eq!(bases.len(), 1);
        assert_eq!(bases[0]["id"], "kb-1");
        assert_eq!(bases[0]["docs"], 1, "文件夹子树的文档计入");
        assert_eq!(bases[0]["segments"], 2);
        assert_eq!(bases[0]["generated"], 1);
        assert_eq!(bases[0]["failed"], 1);
        assert_eq!(bases[0]["tokens"], 100);
        assert_eq!(bases[0]["override"], "on");
        assert_eq!(bases[0]["effective"], "on");
        assert_eq!(stats["unassigned"]["docs"], 1);
        assert_eq!(stats["unassigned"]["reused"], 1);

        let progress = context_progress(&conn).unwrap();
        assert_eq!(progress["generated"], 2);
        assert_eq!(progress["failed"], 1);
        assert_eq!(progress["tokensTotal"], 100);
    }

    #[test]
    fn preview_mode_counts_reembed_and_dirty_scope() {
        let conn = test_db();
        seed_file_doc(&conn, "d1", "甲.md", 10, "root", &["一"]);
        bind_embedding(&conn, "d1");
        seed_chunk(&conn, "c1", "d1", "d1-seg-0", 1);
        let hash = current_hash(&conn, "d1-seg-0");
        conn.execute(
            "UPDATE doc_segments SET context_text = '卡', context_hash = ?1,
                context_prompt_version = 'v1', context_status = 1
             WHERE id = 'd1-seg-0'",
            params![&hash],
        )
        .unwrap();
        let shadow = ContextualConfig { enabled: true, mode: "shadow".into(), ..Default::default() };
        crate::db::kv_set(&conn, CONTEXTUAL_KV_KEY, Some(&serde_json::to_string(&shadow).unwrap()))
            .unwrap();

        let preview = preview_mode(&conn, "on").unwrap();
        assert_eq!(preview["mode"], "on");
        assert_eq!(preview["reembedChunks"], 1, "启用子切片需要按带卡口径重嵌");
        assert_eq!(preview["ftsSegments"], 1);
        assert_eq!(preview["dirtySegments"], 1, "已有卡片的分段置脏");

        // 模拟补齐完成：索引已带卡 → 再预演无差异
        conn.execute(
            "UPDATE doc_segments SET fts_card_hash = ?1, index_dirty = 0 WHERE id = 'd1-seg-0'",
            params![&hash],
        )
        .unwrap();
        conn.execute(
            "UPDATE doc_chunks SET embed_card_hash = ?1 WHERE id = 'c1'",
            params![&hash],
        )
        .unwrap();
        let preview = preview_mode(&conn, "on").unwrap();
        assert_eq!(preview["reembedChunks"], 0);
        assert_eq!(preview["ftsSegments"], 0);

        assert!(preview_mode(&conn, "bogus").is_err(), "非法模式拒绝预演");
    }

    /* ============ 合批生成（阶段 3.3） ============ */

    fn due_card(doc_id: &str, seq: usize) -> DueCard {
        DueCard {
            segment_id: format!("{doc_id}-seg-{seq}"),
            doc_id: doc_id.to_string(),
            doc_name: format!("{doc_id}.md"),
            seq,
            input_text: format!("【文档名】{doc_id}.md\n【分段正文】\n第 {seq} 段"),
            input_tokens: 10,
            expected_hash: format!("hash-{seq}"),
            affects_index: true,
        }
    }

    #[test]
    fn batch_groups_stay_within_doc_and_cap() {
        let due = vec![
            due_card("d1", 0),
            due_card("d1", 1),
            due_card("d1", 2),
            due_card("d2", 0),
            due_card("d2", 1),
        ];
        assert_eq!(
            batch_groups(&due, 2),
            vec![vec![0, 1], vec![2], vec![3, 4]],
            "组内不跨文档，且不超过单次请求上限"
        );
        assert_eq!(batch_groups(&due, 4), vec![vec![0, 1, 2], vec![3, 4]]);
        assert!(batch_groups(&[], 4).is_empty());
    }

    #[test]
    fn batch_input_carries_stable_labels() {
        let due = vec![due_card("d1", 0), due_card("d1", 1)];
        let text = card_batch_input_text(&[&due[0], &due[1]]);
        assert!(text.starts_with("以下为同一文档的 2 个分段"), "{text}");
        assert!(text.contains("【分段 S0】"), "{text}");
        assert!(text.contains("【分段 S1】"), "{text}");
        // 段内仍带自己的文档名（与逐段输入同口径）
        assert_eq!(text.matches("【文档名】d1.md").count(), 2, "{text}");
    }

    #[test]
    fn parse_batch_cards_maps_by_label_only() {
        // 围栏 + 对象包裹 + label 大小写 / 纯数字 / 重复：重复以首个为准
        let raw = "```json\n{\"cards\":[\
            {\"label\":\"S1\",\"source\":\"《A》\",\"topic\":\"甲\"},\
            {\"label\":\"s2\",\"topic\":\"乙\"},\
            {\"label\":3,\"topic\":\"丙\"},\
            {\"label\":\"S1\",\"topic\":\"重复\"}]}\n```";
        let cards = parse_batch_cards(raw, 400);
        assert_eq!(cards.len(), 3, "重复 label 只保留第一条");
        assert!(cards["S1"].contains("甲"));
        assert!(!cards["S1"].contains("重复"));
        assert!(cards.contains_key("S2"));
        assert!(cards.contains_key("S3"));

        // 缺 label 的条目丢弃——绝不按数组位置兜底
        assert!(parse_batch_cards("{\"cards\":[{\"topic\":\"无标签\"}]}", 400).is_empty());
        // 裸数组与不可解析输入
        assert!(parse_batch_cards("[{\"label\":\"S1\",\"topic\":\"甲\"}]", 400).contains_key("S1"));
        assert!(parse_batch_cards("模型跑偏了", 400).is_empty());
    }

    #[test]
    fn allocate_batch_tokens_preserves_total() {
        assert_eq!(allocate_batch_tokens(100, &[1, 1, 1]), vec![33, 33, 34]);
        assert_eq!(allocate_batch_tokens(100, &[10, 30, 60]), vec![10, 30, 60]);
        assert_eq!(allocate_batch_tokens(7, &[0, 0]), vec![3, 4], "权重全 0 平均分");
        assert_eq!(allocate_batch_tokens(0, &[1]), vec![0]);
        assert!(allocate_batch_tokens(10, &[]).is_empty());
        let total: i64 = allocate_batch_tokens(999, &[3, 5, 7, 11]).iter().sum();
        assert_eq!(total, 999, "余数归最后一段，SUM 等于请求总量");
    }

    #[test]
    fn request_tokens_estimates_when_usage_missing() {
        let approx = crate::net::AuxUsage {
            input_tokens: 0,
            output_tokens: 0,
            approx: true,
            latency_ms: 0,
        };
        assert!(request_tokens(&approx, "住宿标准为每晚四百元", "卡片正文") > 0);
        let real = crate::net::AuxUsage {
            input_tokens: 30,
            output_tokens: 20,
            approx: false,
            latency_ms: 1,
        };
        assert_eq!(request_tokens(&real, "任意", "任意"), 50);
    }

    #[test]
    fn batch_generation_defaults_on_for_old_configs() {
        let old: ContextualConfig =
            serde_json::from_str("{\"mode\":\"on\",\"enabled\":true}").unwrap();
        assert!(old.use_batch_generation, "旧配置缺字段 → 默认开启合批");
        assert!(ContextualConfig::default().use_batch_generation);
    }

    /// 生成模型解析：LLM / VLM 都算可用；未选 / 已删除 / 已停用 / 类别不符
    /// 分别给出原因（统计面板据此显示可操作提示，而不是一律「未配置」）
    #[test]
    fn card_model_status_accepts_llm_and_vlm_and_explains_failures() {
        let conn = test_db();
        let save_models = |id: &str| {
            crate::db::kv_set(
                &conn,
                "fangcun-doc-models",
                Some(&format!("{{\"llmModelId\":\"{id}\"}}")),
            )
            .unwrap();
        };
        let insert_provider = |enabled: bool| {
            conn.execute(
                "INSERT OR REPLACE INTO providers (id, name, position, data) VALUES ('p1', 'P', 0, ?1)",
                params![serde_json::json!({
                    "id": "p1", "name": "P", "enabled": enabled,
                    "models": [
                        { "id": "m-llm", "modelId": "chat", "category": "llm", "enabled": true },
                        { "id": "m-vlm", "modelId": "vl", "category": "vlm", "enabled": true },
                        { "id": "m-emb", "modelId": "emb", "category": "embedding", "enabled": true },
                        { "id": "m-off", "modelId": "off", "category": "llm", "enabled": false },
                    ],
                })
                .to_string()],
            )
            .unwrap();
        };

        assert!(matches!(card_model_status(&conn), CardModelStatus::Unset), "未选择");
        insert_provider(true);

        save_models("m-llm");
        assert!(matches!(card_model_status(&conn), CardModelStatus::Ready(_)));
        save_models("m-vlm");
        assert!(
            matches!(card_model_status(&conn), CardModelStatus::Ready(_)),
            "VLM 也可作「内容整理模型」（与模型设置弹窗口径一致）"
        );
        save_models("m-emb");
        assert!(matches!(card_model_status(&conn), CardModelStatus::Unsupported));
        save_models("m-off");
        assert!(matches!(card_model_status(&conn), CardModelStatus::Disabled));
        save_models("deleted");
        assert!(matches!(card_model_status(&conn), CardModelStatus::Missing));

        // 供应商停用：模型本身可用也视为不可用
        insert_provider(false);
        save_models("m-llm");
        assert!(matches!(card_model_status(&conn), CardModelStatus::Disabled));

        assert_eq!(CardModelStatus::Unset.issue(), Some("unset"));
        assert_eq!(CardModelStatus::Missing.issue(), Some("missing"));
        assert_eq!(CardModelStatus::Disabled.issue(), Some("disabled"));
        assert_eq!(CardModelStatus::Unsupported.issue(), Some("unsupported"));
    }
}
