//! 知识大脑：文档树 / 切片 / 检索 / 镜像同步 / 摄入。
//!
//! 职责划分：前端知识面板维护内存镜像并经 kb_save_config 回写（debounce）；
//! 后端是检索与摄入的唯一执行者。kb_save_config 以 diff 驱动后端副作用：
//! 节点删除级联清理切片 / 索引 / 向量；切片启用状态变化即时更新全文索引。
//!
//! 并发约定：rusqlite Connection 非 Sync（持有其引用的 future 失去 Send），
//! 检索与摄入拆为阶段函数，由命令层按「锁库 → 无锁网络 → 锁库」编排；
//! 锁序恒为 db → fts → vectors。

use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::context::{ContextualConfig, DocModes};
use crate::error::{AppError, AppResult};
use crate::fts::{FtsDoc, FtsIndex};
use crate::ingest;
use crate::net;
use crate::vecs::VectorStore;

/* ============ 文档树解析 ============ */

fn node_kind(node: &Value) -> String {
    node.get("kind").and_then(|v| v.as_str()).unwrap_or("file").to_string()
}

fn node_id(node: &Value) -> String {
    node.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string()
}

/// 知识库覆盖的全部节点 id（docIds 直接关联 + folderIds 子树关联）。
/// 只做归属判定，不看文档状态——processing 中的新文档也要按所属库的生效配置
/// 写索引（检索侧的 ready 过滤在 [`docs_in_base`] 叠加）。
fn covered_ids(base: &Value, nodes: &[Value]) -> HashSet<String> {
    let doc_ids: Vec<String> = base
        .get("docIds")
        .and_then(|v| v.as_array())
        .map(|items| items.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let folder_ids: HashSet<String> = base
        .get("folderIds")
        .and_then(|v| v.as_array())
        .map(|items| items.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let mut covered: HashSet<String> = HashSet::new();
    covered.extend(doc_ids);
    let mut queue: Vec<String> = folder_ids.iter().cloned().collect();
    while let Some(parent) = queue.pop() {
        for node in nodes {
            let parent_id = node.get("parentId").and_then(|v| v.as_str()).unwrap_or("");
            if parent_id == parent {
                let id = node_id(node);
                if !covered.contains(&id) {
                    covered.insert(id.clone());
                    queue.push(id);
                }
            }
        }
    }
    covered
}

/// 知识库关联的全部可检索文档（docIds 直接关联 + folderIds 子树关联，仅 ready 文件）
fn docs_in_base(base: &Value, nodes: &[Value]) -> Vec<Value> {
    let covered = covered_ids(base, nodes);
    nodes
        .iter()
        .filter(|node| {
            node_kind(node) == "file"
                && covered.contains(&node_id(node))
                && node.get("status").and_then(|v| v.as_str()) == Some("ready")
        })
        .cloned()
        .collect()
}

/* ============ 文件夹路径语义（阶段 2.4，全局开关默认关） ============ */

/// kv 配置键：检索增强全局开关
pub const RETRIEVAL_KV_KEY: &str = "fangcun-kb-retrieval";

/// 检索增强全局开关（默认全关；配置存 kv，后端只读）
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RetrievalConfig {
    /// 文件夹路径写入全文索引并参与短语放行（实验性；切换会重建全文索引）
    pub folder_path_enabled: bool,
    /// 文档名 / 文件夹名短语命中的 RRF 加成（实验性，仅影响排序；不动红线、
    /// 不重建索引）。默认关：待 2.1 / 2.2 的实测数据确认后再决定是否开启
    pub metadata_phrase_bonus: bool,
}

impl Default for RetrievalConfig {
    fn default() -> Self {
        Self { folder_path_enabled: false, metadata_phrase_bonus: false }
    }
}

impl RetrievalConfig {
    /// 从 kv 读取配置（缺键 / 解析失败回退默认关）
    pub fn load(conn: &Connection) -> Self {
        crate::db::kv_get(conn, RETRIEVAL_KV_KEY)
            .ok()
            .flatten()
            .and_then(|text| serde_json::from_str::<RetrievalConfig>(&text).ok())
            .unwrap_or_default()
    }

    pub fn save(conn: &Connection, config: &RetrievalConfig) -> AppResult<()> {
        crate::db::kv_set(conn, RETRIEVAL_KV_KEY, Some(&serde_json::to_string(config)?))
    }
}

/// 由文档树节点（`doc_nodes.data`）计算每个文件的文件夹路径：
/// 自根向下的文件夹名以 ` / ` 连接；位于根目录、父链断裂或成环的文档为空串。
/// 纯函数（检索计划与配置 diff 共用）。
pub fn folder_paths(nodes: &[Value]) -> HashMap<String, String> {
    let mut folders: HashMap<String, (String, String)> = HashMap::new();
    for node in nodes {
        if node_kind(node) != "folder" {
            continue;
        }
        let parent = node.get("parentId").and_then(Value::as_str).unwrap_or("root").to_string();
        let name = node.get("name").and_then(Value::as_str).unwrap_or("").to_string();
        folders.insert(node_id(node), (name, parent));
    }
    let mut paths = HashMap::new();
    for node in nodes {
        if node_kind(node) != "file" {
            continue;
        }
        let mut parts: Vec<String> = Vec::new();
        let mut cursor = node.get("parentId").and_then(Value::as_str).unwrap_or("root").to_string();
        let mut seen: HashSet<String> = HashSet::new();
        for _ in 0..64 {
            if cursor == "root" || seen.contains(&cursor) {
                break;
            }
            seen.insert(cursor.clone());
            let Some((name, parent)) = folders.get(&cursor) else { break };
            if !name.is_empty() {
                parts.push(name.clone());
            }
            cursor = parent.clone();
        }
        parts.reverse();
        paths.insert(node_id(node), parts.join(" / "));
    }
    paths
}

/// 单文档文件夹路径（递归 CTE 只取父链，导入路径不装载整棵文档树）
fn folder_path_of_doc(conn: &Connection, doc_id: &str) -> AppResult<String> {
    let mut stmt = conn.prepare(
        "WITH RECURSIVE chain(name, parent_id, depth) AS (
            SELECT n.name, n.parent_id, 0
              FROM doc_nodes n JOIN doc_nodes d ON d.parent_id = n.id
             WHERE d.id = ?1
            UNION ALL
            SELECT n.name, n.parent_id, chain.depth + 1
              FROM doc_nodes n JOIN chain ON n.id = chain.parent_id
             WHERE chain.depth < 64
         ) SELECT name FROM chain ORDER BY depth DESC",
    )?;
    let names: Vec<String> = stmt
        .query_map(params![doc_id], |row| row.get::<_, String>(0))?
        .filter_map(Result::ok)
        .collect();
    Ok(names.join(" / "))
}

/// 全量文件夹路径映射（重建 / 配置 diff 用；读取 doc_nodes JSON 一次）
fn folder_path_map(conn: &Connection) -> AppResult<HashMap<String, String>> {
    let nodes: Vec<Value> =
        crate::db::read_json_list(conn, "SELECT data FROM doc_nodes", params![])?;
    Ok(folder_paths(&nodes))
}

/// 前后文档树之间「文件夹路径发生变化」的文档 id（移动 / 文件夹改名）。
/// 纯函数：只比较前后都存在的文件；删除 / 新增由各自的路径处理（级联删除 / 导入）。
pub fn docs_with_folder_path_change(before: &[Value], after: &[Value]) -> Vec<String> {
    let before_paths = folder_paths(before);
    let after_paths = folder_paths(after);
    let mut changed: Vec<String> = after_paths
        .iter()
        .filter(|(doc_id, path)| {
            before_paths.get(*doc_id).map(String::as_str) != Some(path.as_str())
        })
        .map(|(doc_id, _)| doc_id.clone())
        .collect();
    changed.sort();
    changed
}

/// 保存检索增强全局开关；文件夹路径口径变化时立即重建全文索引
/// （索引是派生数据，重建可保证开关切换后立即可检索）
pub fn save_retrieval_config(
    conn: &Connection,
    fts: &mut FtsIndex,
    config: RetrievalConfig,
) -> AppResult<RetrievalConfig> {
    let before = RetrievalConfig::load(conn);
    RetrievalConfig::save(conn, &config)?;
    if before.folder_path_enabled != config.folder_path_enabled {
        rebuild_index_now(conn, fts)?;
    }
    Ok(config)
}

/// 文档 → 所属知识库 id 列表（忽略文档状态）。批量场景（配置变更置脏 / 统计）
/// 一次装载文档树后反查，避免逐文档遍历。
pub fn bases_by_doc(bases: &[Value], nodes: &[Value]) -> HashMap<String, Vec<String>> {
    let kinds: HashMap<&str, &str> = nodes
        .iter()
        .filter_map(|node| {
            Some((node.get("id")?.as_str()?, node.get("kind")?.as_str()?))
        })
        .collect();
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for base in bases {
        let Some(base_id) = base.get("id").and_then(Value::as_str) else { continue };
        for id in covered_ids(base, nodes) {
            if kinds.get(id.as_str()).copied() != Some("file") {
                continue;
            }
            let owners = map.entry(id).or_default();
            if !owners.iter().any(|existing| existing == base_id) {
                owners.push(base_id.to_string());
            }
        }
    }
    map
}

/// 单文档所属知识库 id 列表：`docIds` 直接命中，或父链（递归 CTE，只取祖先）
/// 与 `folderIds` 相交。导入 / 嵌入路径按文档调用，不装载整棵文档树。
pub fn bases_of_doc_with(
    conn: &Connection,
    bases: &[Value],
    doc_id: &str,
) -> AppResult<Vec<String>> {
    if bases.is_empty() {
        return Ok(Vec::new());
    }
    let mut chain: HashSet<String> = HashSet::new();
    {
        let mut stmt = conn.prepare(
            "WITH RECURSIVE chain(id) AS (
                SELECT parent_id FROM doc_nodes WHERE id = ?1 AND parent_id IS NOT NULL
                UNION
                SELECT n.parent_id FROM doc_nodes n
                  JOIN chain c ON n.id = c.id
                 WHERE n.parent_id IS NOT NULL
             )
             SELECT id FROM chain",
        )?;
        let rows = stmt.query_map(params![doc_id], |row| row.get::<_, String>(0))?;
        for row in rows {
            chain.insert(row?);
        }
    }
    let mut owners = Vec::new();
    for base in bases {
        let direct = base
            .get("docIds")
            .and_then(Value::as_array)
            .map(|items| items.iter().any(|v| v.as_str() == Some(doc_id)))
            .unwrap_or(false);
        let in_folder = base
            .get("folderIds")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|folder| chain.contains(folder))
            })
            .unwrap_or(false);
        if direct || in_folder {
            if let Some(base_id) = base.get("id").and_then(Value::as_str) {
                if !owners.iter().any(|existing| existing == base_id) {
                    owners.push(base_id.to_string());
                }
            }
        }
    }
    Ok(owners)
}

/// 某文档的启用切片 id（分段停用时其下子切片一并退出检索）
fn enabled_chunk_ids(conn: &Connection, doc_id: &str) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT c.id FROM doc_chunks c
         LEFT JOIN doc_segments s ON s.id = c.segment_id
         WHERE c.doc_id = ?1 AND c.enabled = 1
           AND (c.segment_id IS NULL OR s.enabled = 1)
         ORDER BY c.seq",
    )?;
    let rows = stmt.query_map(params![doc_id], |row| row.get::<_, String>(0))?;
    Ok(rows.filter_map(Result::ok).collect())
}

/// 在供应商列表中查找指定 id 的模型（返回 provider 与 model 引用）
pub fn find_model<'a>(
    providers: &'a [Value],
    model_id: &str,
    require_enabled: bool,
    category: Option<&str>,
) -> Option<(&'a Value, &'a Value)> {
    for provider in providers {
        if require_enabled && !provider.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true) {
            continue;
        }
        if let Some(models) = provider.get("models").and_then(|v| v.as_array()) {
            for model in models {
                if model.get("id").and_then(|v| v.as_str()) != Some(model_id) {
                    continue;
                }
                if let Some(category) = category {
                    if model.get("category").and_then(|v| v.as_str()) != Some(category) {
                        continue;
                    }
                }
                if require_enabled
                    && !model.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false)
                {
                    continue;
                }
                return Some((provider, model));
            }
        }
    }
    None
}

/// 启动时校验 FTS 索引口径版本：分词规则 / 字段语义升级后旧索引不可继续
/// 复用（数字字面量 1.4 此前被拆成散词、标题短语缺失等），按库里启用切片
/// 全量重建一次——无需用户重新导入文档
pub fn ensure_index_version(conn: &Connection, fts: &mut FtsIndex) -> AppResult<()> {
    let version_ok =
        crate::db::kv_get(conn, "fts-index-version")?.as_deref() == Some(crate::fts::INDEX_VERSION);
    // schema 变更导致目录被重建时即便版本号相同也必须回填（空索引无法检索）。
    if version_ok && !fts.was_recreated() {
        return Ok(());
    }
    rebuild_index_now(conn, fts)
}

/* ============ 统一索引文本构造（检索增强 §4.4） ============ */

/// 纯装配：由已读出的行数据组装 FTS 文档。doc_name 恒写入（来源信息参与检索）；
/// folder_path 按全局开关门控（关闭时传空串）；context（所属分段的上下文卡）按
/// `use_cards` 门控——off / shadow 模式不参与检索。
/// 全部 FTS 写入点（重建 / 导入重处理 / 启停 / 改名刷新 / 移动刷新）都必须经此装配，
/// 防止新增字段后某处漏写。
fn assemble_fts_doc(
    chunk_id: &str,
    doc_id: &str,
    title: &str,
    content: &str,
    doc_name: &str,
    folder_path: &str,
    context_card: Option<String>,
    use_cards: bool,
) -> FtsDoc {
    // 索引侧清掉 `kbimg:` URL（图片处理阶段 3）：占位符只保留 alt，图片解读
    // 正文照常参与检索；doc_segments / doc_chunks 的原始 Markdown 不动。
    let title = ingest::kb_image::clean_image_refs(title);
    let content = ingest::kb_image::clean_image_refs(content);
    FtsDoc {
        chunk_id: chunk_id.to_string(),
        doc_id: doc_id.to_string(),
        title,
        content,
        doc_name: doc_name.to_string(),
        folder_path: folder_path.to_string(),
        context: match (context_card, use_cards) {
            (Some(card), true) => card,
            _ => String::new(),
        },
    }
}

/* ============ 卡片有效性（索引只采用 hash 与当前输入一致的卡片） ============ */

/// 分段的卡片状态：库中卡片 + 按当前输入重算的指纹 + 索引携带记录（[`load_segment_cards`] 产出）
#[derive(Debug, Clone)]
pub struct SegmentCardState {
    pub id: String,
    pub doc_id: String,
    /// 所属文档名（卡片输入的一部分；也是嵌入文本与 FTS doc_name 的来源）
    pub doc_name: String,
    /// 文件夹路径（自根向下；FTS folder_path 的来源，开关关闭时不写入索引）
    pub folder_path: String,
    pub seq: usize,
    pub title: String,
    pub enabled: bool,
    /// 0=未生成 1=已生成 2=失败
    pub context_status: i64,
    pub context_text: Option<String>,
    /// 生成时写入的输入指纹
    pub stored_hash: Option<String>,
    /// 按当前输入（文档名 / 标题 / 正文 / 邻块标题 / prompt 版本）重算的指纹
    pub current_hash: String,
    /// FTS 条目当前携带的卡片 hash（NULL = 未带）
    pub fts_card_hash: Option<String>,
    /// 待补齐标记
    pub index_dirty: bool,
    /// 生成失败计数（持久化）
    pub context_attempts: i64,
}

impl SegmentCardState {
    /// 当前有效卡片：已生成 ∧ 指纹与当前输入一致 ∧ 文本非空。
    /// 改名 / 重切 / prompt 升级后的旧卡在此显形，不会被任何索引采用
    pub fn current_card(&self) -> Option<&str> {
        if self.context_status != 1 || self.stored_hash.as_deref() != Some(self.current_hash.as_str())
        {
            return None;
        }
        self.context_text.as_deref().map(str::trim).filter(|text| !text.is_empty())
    }

    /// 期望 FTS 条目携带的卡片 hash（on 且子开关开才带）
    pub fn expected_fts_hash<'a>(&'a self, config: &ContextualConfig) -> Option<&'a str> {
        Self::expected_hash(config.use_in_keyword_index(), self)
    }

    /// 期望向量嵌入携带的卡片 hash（on 且子开关开才带）
    pub fn expected_embed_hash<'a>(&'a self, config: &ContextualConfig) -> Option<&'a str> {
        Self::expected_hash(config.use_in_embedding(), self)
    }

    fn expected_hash<'a>(enabled: bool, segment: &'a SegmentCardState) -> Option<&'a str> {
        if enabled && segment.current_card().is_some() {
            Some(&segment.current_hash)
        } else {
            None
        }
    }
}

/// `IN (?,?,…)` 占位符
fn placeholders(count: usize) -> String {
    std::iter::repeat("?").take(count).collect::<Vec<_>>().join(",")
}

/// 读取一组文档的全部分段卡片状态（按 doc_id, seq 升序；`doc_ids = None` 为全部文档）。
/// 邻块标题按同文档 seq 相邻取（含停用段——位置语境不随启停变化，与导入时
/// `write_doc_segments` 按全量 segments 算 hash 的口径一致）。
pub fn load_segment_cards(
    conn: &Connection,
    doc_ids: Option<&[String]>,
) -> AppResult<HashMap<String, Vec<SegmentCardState>>> {
    if matches!(doc_ids, Some(ids) if ids.is_empty()) {
        return Ok(HashMap::new());
    }
    // 可选的文档过滤：None 不过滤，Some 走 IN 列表（同一代码路径）
    let id_refs: Vec<&dyn rusqlite::ToSql> = doc_ids
        .map(|ids| ids.iter().map(|id| id as &dyn rusqlite::ToSql).collect())
        .unwrap_or_default();
    let column = |name: &str| match doc_ids {
        Some(_) => format!(" WHERE {name} IN ({})", placeholders(id_refs.len())),
        None => String::new(),
    };
    let mut names: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn.prepare(&format!("SELECT id, name FROM doc_nodes{}", column("id")))?;
        let rows = stmt.query_map(id_refs.as_slice(), |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        for row in rows {
            let (id, name) = row?;
            names.insert(id, name);
        }
    }
    // 文件夹路径（FTS folder_path 来源）：开关打开时才读取整棵树，默认关零开销
    let folder_paths = if RetrievalConfig::load(conn).folder_path_enabled {
        folder_path_map(conn)?
    } else {
        HashMap::new()
    };
    struct Raw {
        id: String,
        doc_id: String,
        seq: usize,
        title: String,
        content: String,
        enabled: bool,
        context_status: i64,
        context_text: Option<String>,
        stored_hash: Option<String>,
        fts_card_hash: Option<String>,
        index_dirty: bool,
        context_attempts: i64,
    }
    let mut raw: Vec<Raw> = Vec::new();
    {
        let mut stmt = conn.prepare(&format!(
            "SELECT id, doc_id, seq, title, content, enabled, context_status, context_text,
                    context_hash, fts_card_hash, index_dirty, context_attempts
             FROM doc_segments{} ORDER BY doc_id, seq",
            column("doc_id")
        ))?;
        let rows = stmt.query_map(id_refs.as_slice(), |row| {
            Ok(Raw {
                id: row.get(0)?,
                doc_id: row.get(1)?,
                seq: row.get::<_, i64>(2)? as usize,
                title: row.get(3)?,
                content: row.get(4)?,
                enabled: row.get::<_, i64>(5)? != 0,
                context_status: row.get(6)?,
                context_text: row.get(7)?,
                stored_hash: row.get(8)?,
                fts_card_hash: row.get(9)?,
                index_dirty: row.get::<_, i64>(10)? != 0,
                context_attempts: row.get(11)?,
            })
        })?;
        for row in rows {
            raw.push(row?);
        }
    }
    let mut result: HashMap<String, Vec<SegmentCardState>> = HashMap::new();
    for (index, row) in raw.iter().enumerate() {
        let doc_name = names.get(&row.doc_id).cloned().unwrap_or_default();
        // 邻块标题：同文档内前后一段（rows 已按 doc_id, seq 排序）
        let prev_title = index
            .checked_sub(1)
            .and_then(|i| raw.get(i))
            .filter(|prev| prev.doc_id == row.doc_id)
            .map(|prev| prev.title.as_str())
            .unwrap_or("");
        let next_title = raw
            .get(index + 1)
            .filter(|next| next.doc_id == row.doc_id)
            .map(|next| next.title.as_str())
            .unwrap_or("");
        let current_hash = crate::context::card_hash(&crate::context::CardInput {
            doc_name: &doc_name,
            segment_title: &row.title,
            segment_content: &row.content,
            prev_title,
            next_title,
        });
        result.entry(row.doc_id.clone()).or_default().push(SegmentCardState {
            id: row.id.clone(),
            doc_id: row.doc_id.clone(),
            doc_name,
            folder_path: folder_paths.get(&row.doc_id).cloned().unwrap_or_default(),
            seq: row.seq,
            title: row.title.clone(),
            enabled: row.enabled,
            context_status: row.context_status,
            context_text: row.context_text.clone(),
            stored_hash: row.stored_hash.clone(),
            current_hash,
            fts_card_hash: row.fts_card_hash.clone(),
            index_dirty: row.index_dirty,
            context_attempts: row.context_attempts,
        });
    }
    Ok(result)
}

/// 装配一组分段各自的 FTS 条目（启用子切片 × 期望卡片）。
/// 改名刷新 / 切片启停 / 全量重建 / 索引补齐共用；调用方写入索引后须经
/// [`sync_fts_card_hashes`] 回写，`fts_card_hash` 才是「FTS 当前携带的卡片」的可靠记录。
fn segments_fts_docs(
    conn: &Connection,
    segments: &[SegmentCardState],
    modes: &DocModes,
) -> AppResult<Vec<FtsDoc>> {
    let retrieval = RetrievalConfig::load(conn);
    let mut docs: Vec<FtsDoc> = Vec::new();
    for segment in segments {
        let config = modes.config_for(&segment.doc_id);
        let card = if config.use_in_keyword_index() {
            segment.current_card().map(String::from)
        } else {
            None
        };
        let folder_path = if retrieval.folder_path_enabled { segment.folder_path.as_str() } else { "" };
        let mut stmt = conn.prepare(
            "SELECT id, title, content FROM doc_chunks WHERE segment_id = ?1 AND enabled = 1 ORDER BY seq",
        )?;
        let rows = stmt.query_map(params![segment.id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
        })?;
        for row in rows {
            let (chunk_id, title, content) = row?;
            docs.push(assemble_fts_doc(
                &chunk_id,
                &segment.doc_id,
                &title,
                &content,
                &segment.doc_name,
                folder_path,
                card.clone(),
                true,
            ));
        }
    }
    Ok(docs)
}

/// 把各分段的 `fts_card_hash` 同步为期望值（索引写入成功后调用）
fn sync_fts_card_hashes(
    conn: &Connection,
    segments: &[SegmentCardState],
    modes: &DocModes,
) -> AppResult<()> {
    for segment in segments {
        let config = modes.config_for(&segment.doc_id);
        conn.execute(
            "UPDATE doc_segments SET fts_card_hash = ?2 WHERE id = ?1",
            params![segment.id, segment.expected_fts_hash(&config)],
        )?;
    }
    Ok(())
}

/// 统一嵌入文本构造器（替代 embed_doc 内联的「标题 + 正文」）：
/// 文档名 + 章节路径 + 上下文卡 + 子切片正文。卡片缺失时回退现有
/// 「标题 + 正文」口径（字节级不变——嵌入分布不漂移，相关性门槛无需重标定）。
/// 向量仍按子切片逐条生成；卡片与文档名是同段所有子切片的公共前缀
/// （卡片 ≤400 字，前缀不会过长而放大 token）。
pub fn build_embedding_text(
    doc_name: &str,
    title: &str,
    context: Option<&str>,
    content: &str,
) -> String {
    // 向量侧清掉 `kbimg:` URL（图片处理阶段 3）：alt 与图片解读保留，
    // 图片内容仍可通过语义检索命中；doc_chunks 原始内容不动。
    let content = ingest::kb_image::clean_image_refs(content);
    match context.map(str::trim).filter(|card| !card.is_empty()) {
        Some(card) => format!("{doc_name}\n{title}\n{card}\n{content}"),
        None => format!("{title}\n{content}"),
    }
}

/// 嵌入所需的上下文（锁库一次读出，随后的向量化无锁）
#[derive(Debug, Clone)]
pub struct EmbedContext {
    pub doc_name: String,
    /// 分段 seq → (卡片 hash, 卡片文本)。只含 on 且 hash 与当前输入一致的分段——
    /// 改名 / 重切后的旧卡不会被带上；缺失的分段回退旧口径「标题 + 正文」
    pub cards: HashMap<usize, (String, String)>,
}

pub fn load_embed_context(conn: &Connection, doc_id: &str) -> AppResult<EmbedContext> {
    let global = ContextualConfig::load(conn);
    let modes = DocModes::for_doc(conn, &global, doc_id)?;
    let doc_name: String = conn
        .query_row(
            "SELECT name FROM doc_nodes WHERE id = ?1",
            params![doc_id],
            |row| row.get(0),
        )
        .unwrap_or_default();
    let mut cards = HashMap::new();
    if modes.config_for(doc_id).use_in_embedding() {
        let states = load_segment_cards(conn, Some(&[doc_id.to_string()]))?;
        for segment in states.get(doc_id).into_iter().flatten() {
            if let Some(card) = segment.current_card() {
                cards.insert(segment.seq, (segment.current_hash.clone(), card.to_string()));
            }
        }
    }
    Ok(EmbedContext { doc_name, cards })
}

/// 无条件按库里启用切片全量重建全文索引，并写入版本标记。
/// 迁移到新存储根后 cache/tantivy 为空，但库里版本标记仍是最新——若不强制重建，
/// 检索会对着空索引返回空结果，故启动消费迁移标记时走这里。
pub fn rebuild_index_now(conn: &Connection, fts: &mut FtsIndex) -> AppResult<()> {
    // 卡片有效性经 load_segment_cards 统一判定（文档名 / 邻块标题 / hash 比对）；
    // 生效模式按文档解析（知识库覆盖优先）
    let global = ContextualConfig::load(conn);
    let modes = DocModes::load(conn, &global)?;
    let states = load_segment_cards(conn, None)?;
    let retrieval = RetrievalConfig::load(conn);
    let folder_paths = if retrieval.folder_path_enabled {
        folder_path_map(conn)?
    } else {
        HashMap::new()
    };
    let by_id: HashMap<&str, &SegmentCardState> =
        states.values().flatten().map(|segment| (segment.id.as_str(), segment)).collect();
    let mut docs: Vec<FtsDoc> = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT c.id, c.doc_id, c.title, c.content, COALESCE(n.name, ''), c.segment_id
             FROM doc_chunks c
             LEFT JOIN doc_nodes n ON n.id = c.doc_id
             WHERE c.enabled = 1",
        )?;
        let rows = stmt.query_map(params![], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })?;
        for row in rows {
            let (chunk_id, doc_id, title, content, doc_name, segment_id) = row?;
            let card = segment_id
                .as_deref()
                .and_then(|segment_id| by_id.get(segment_id))
                .and_then(|segment| {
                    if modes.config_for(&segment.doc_id).use_in_keyword_index() {
                        segment.current_card()
                    } else {
                        None
                    }
                })
                .map(String::from);
            let folder_path = folder_paths.get(&doc_id).map(String::as_str).unwrap_or("");
            docs.push(assemble_fts_doc(
                &chunk_id,
                &doc_id,
                &title,
                &content,
                &doc_name,
                folder_path,
                card,
                true,
            ));
        }
    }
    fts.rebuild_all(&docs)?;
    // 索引携带的卡片与期望对齐：按期望值回写，补齐阶段才不会误判差异
    let all: Vec<SegmentCardState> = states.into_values().flatten().collect();
    sync_fts_card_hashes(conn, &all, &modes)?;
    crate::db::kv_set(conn, "fts-index-version", Some(crate::fts::INDEX_VERSION))?;
    Ok(())
}

/* ============ 检索类型 ============ */

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchInput {
    pub query: String,
    #[serde(default)]
    pub base_ids: Vec<String>,
    #[serde(default = "default_top_n")]
    pub top_n: usize,
    #[serde(default)]
    pub budget_tokens: usize,
    #[serde(default)]
    pub mode: String,
    /// 诊断模式：返回保留 / 被剔除候选的信号与原因（调试面板与阈值标定用）；
    /// 关闭时零开销，不产出任何诊断记录
    #[serde(default)]
    pub diagnose: bool,
}

fn default_top_n() -> usize {
    6
}

/// 命中分段内的图片（检索结果图片清单，图片处理阶段 3）。只携带元数据与
/// `doc_images.id`，不携带字节；前端按 `kbimg:<doc_id>/<image_id>` 调用
/// `doc_image_raw` 取图（阶段 4）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HitImage {
    pub image_id: String,
    pub alt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_no: Option<usize>,
    pub mime: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub doc_id: String,
    pub doc_name: String,
    /// 命中的子切片 id（检索粒度）；注入/展示的内容是其所属分段
    pub chunk_id: String,
    /// 所属分段 id（旧数据无分段时为 None）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_id: Option<String>,
    /// 命中子切片的序号（文档内，从 1 起；证据卡与调试面板展示「命中分片序号」）
    pub chunk_seq: usize,
    /// 所属分段的序号（旧数据无分段时为 None）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_seq: Option<usize>,
    pub title: String,
    pub content: String,
    pub tokens: usize,
    pub score: f32,
    /// 命中分段正文中的图片清单（按出现顺序；`search_finalize` 纯内存装配时
    /// 为空，`attach_hit_images` 在读库阶段回填）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<HitImage>,
}

/// 候选被剔除的原因（诊断模式）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DropReason {
    /// 相关性红线：覆盖率 / 标题 / 文档名 / 文件夹短语 / 余弦信号均不达标
    Redline,
    /// 跨文档范围收敛：弱命中
    Convergence,
    /// 数量截断（每库 topK 或全局 topN）
    TopK,
    /// 上下文预算不足
    Budget,
    /// 跨库合并时同一分段已被更高分候选代表（去重口径：`segmentId ?? chunkId`）
    Duplicate,
}

/// 候选的向量口径：`card` = 嵌入时携带文档名 + 上下文卡（`embed_card_hash`
/// 非空）；`legacy` = 旧口径（标题 + 正文）；`none` = 该切片没有可用向量
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VectorCaliber {
    Card,
    Legacy,
    None,
}

impl Default for VectorCaliber {
    fn default() -> Self {
        VectorCaliber::None
    }
}

/// 单个候选的诊断记录（诊断模式才产出）：信号值 + 最终去向
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateDiagnosis {
    pub chunk_id: String,
    pub chunk_seq: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_seq: Option<usize>,
    pub doc_id: String,
    pub doc_name: String,
    pub title: String,
    pub tokens: usize,
    /// 有效查询词覆盖率（文档名 + 标题 + 正文）
    pub coverage: f32,
    pub title_phrase_hit: bool,
    pub doc_name_phrase_hit: bool,
    /// 文件夹路径整串命中查询意图片段（与文档名同级；开关关闭时恒为 false）
    pub folder_phrase_hit: bool,
    /// 有效查询词在上下文卡中的覆盖率（仅诊断信号；卡片不进红线 haystack，
    /// 用于「卡片字段召回但被剔除」的 X3 决策统计）
    pub card_coverage: f32,
    /// 查询意图片段整串命中上下文卡（仅诊断信号，不参与红线放行）
    pub card_phrase_hit: bool,
    /// 精确余弦（无向量通道时为 0）
    pub vector_score: f32,
    /// 该候选向量的口径（决定采用哪一档余弦门槛）
    pub vector_caliber: VectorCaliber,
    /// 剔除前的融合分（预算截断时尚未归一）
    pub fused_score: f32,
    /// 是否最终进入 hits
    pub kept: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drop_reason: Option<DropReason>,
}

/// 本库本次检索实际采用的相关性阈值（诊断 / 导出口径）
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosisThresholds {
    pub coverage_floor: f32,
    pub vector_floor: f32,
    pub vector_floor_card: f32,
    pub convergence_trigger: f32,
    pub convergence_ratio: f32,
}

/// 单个知识库的诊断汇总
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseDiagnosis {
    pub base_name: String,
    pub candidates: Vec<CandidateDiagnosis>,
    /// 整库最高覆盖率
    pub best_coverage: f32,
    /// 收敛启用时的弱命中剔除线（未启用为 None）
    pub convergence_cutoff: Option<f32>,
    /// 本库实际采用的阈值（召回策略缺省 = 代码常量）
    pub thresholds: DiagnosisThresholds,
}

/// 检索诊断（`SearchInput.diagnose = true` 时随结果返回）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchDiagnosis {
    /// 覆盖率的分母口径：剥疑问词后的有效查询词
    pub relevance_terms: Vec<String>,
    /// 查询意图片段（标题 / 文档名短语命中的判定单位）
    pub phrase_runs: Vec<String>,
    pub bases: Vec<BaseDiagnosis>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOutcome {
    pub mode: String,
    pub bases: Vec<String>,
    pub top_n: usize,
    pub budget_tokens: usize,
    pub budget_approx: bool,
    pub hits: Vec<SearchHit>,
    pub dropped: usize,
    pub skipped_bases: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnosis: Option<SearchDiagnosis>,
}

/// 单个知识库的检索计划（纯数据库读取的产物）
pub struct BasePlan {
    pub base_name: String,
    pub top_k: usize,
    pub allowlist: Vec<String>,
    pub doc_names: HashMap<String, String>,
    /// 文档 → 文件夹路径（全局开关关闭时为空；多库共享同一份）
    pub folder_paths: std::sync::Arc<HashMap<String, String>>,
    pub reranker_model_id: Option<String>,
    /// 该库文档涉及的全部 embedding 模型 id
    pub embedding_model_ids: Vec<String>,
    /// 本库采用的相关性阈值（召回策略缺省 = 代码常量）
    pub thresholds: RecallThresholds,
    /// 文档名 / 文件夹名短语命中是否叠加融合分（全局实验开关，默认关）
    pub metadata_phrase_bonus: bool,
}

/// 候选切片（含相关性信号）
pub(crate) struct Candidate {
    chunk_id: String,
    chunk_seq: usize,
    /// 所属分段（命中子切片 → 注入分段全文；NULL = 旧数据无分段，回退子切片自身）
    segment_id: Option<String>,
    segment_seq: Option<usize>,
    doc_id: String,
    doc_name: String,
    title: String,
    content: String,
    /// 所属分段的上下文卡（仅用于重排送审；空串 = 未启用或未生成）
    context: String,
    tokens: usize,
    fused_score: f32,
    /// 有效查询词覆盖率（0~1）：用于相关性判定与展示
    coverage: f32,
    /// 标题整串命中查询意图片段（最强相关信号）
    title_phrase_hit: bool,
    /// 文档名整串命中查询意图片段（「XX 报告说了什么」）：只放行不加成
    doc_name_phrase_hit: bool,
    /// 文件夹路径整串命中查询意图片段（「XX 文件夹里的制度」）：与文档名同级
    folder_phrase_hit: bool,
    /// 有效查询词在上下文卡中的覆盖率（仅诊断统计，不放行）
    card_coverage: f32,
    /// 查询意图片段整串命中上下文卡（仅诊断统计 / X3 决策用，不放行）
    card_phrase_hit: bool,
    /// 向量相似度绝对分（无向量通道时为 0）
    vector_score: f32,
    /// 向量口径（决定余弦门槛档位）
    vector_caliber: VectorCaliber,
}

/// 候选批次（对应一个知识库；重排在批次级执行）
pub struct CandidateBatch {
    pub items: Vec<Candidate>,
    pub reranker_model_id: Option<String>,
    /// 文档名 / 文件夹名短语命中是否叠加融合分（重排后在同一批次内再次叠加）
    pub metadata_phrase_bonus: bool,
    /// 诊断模式：本库保留 / 被剔除候选的记录（非诊断为 None）
    pub diagnosis: Option<BaseDiagnosis>,
}

/// RRF 融合常数
const RRF_K: f32 = 60.0;
/// 通道融合权重（对齐 eBot RankFusion：向量 0.7 / 词法 0.3——语义向量排序更稳，
/// 词法对精确术语更强）；查询含数字字面（型号 / 编号 / UC-05 类 token）时
/// 词法权重抬升为 0.6 / 0.4（字面检索对编号类问题更可靠）
const VECTOR_FUSION_WEIGHT: f32 = 0.7;
const FTS_FUSION_WEIGHT: f32 = 0.3;
const LITERAL_VECTOR_FUSION_WEIGHT: f32 = 0.4;
const LITERAL_FTS_FUSION_WEIGHT: f32 = 0.6;
/// 单条命中注入上下文时的包装开销（标题行 / 来源标注等固定成本；预算裁减口径）
const HIT_WRAPPER_TOKENS: usize = 24;
/// 相关性门槛（红线：知识库不存在相关内容的查询不得拼凑无关分段注入）：
/// 有效查询词（剥疑问词后的 CJK bigram / 字面词）在候选（文档名 + 分段标题 + 正文）
/// 中的覆盖率下限——低于此值说明候选只是碰巧共享少量通用词（如「格式」「记录」）
const RELEVANCE_COVERAGE_FLOOR: f32 = 0.25;
/// 余弦相似度绝对下限（旧口径：嵌入文本 = 标题 + 正文。Qwen3-Embedding 实测：
/// 无关查询余弦 0.2~0.33，相关 0.55+）——词法零命中时语义通道仍可召回同义
/// 改写的问题；低于此值不注入
const VECTOR_SIMILARITY_FLOOR: f32 = 0.5;
/// 余弦相似度绝对下限（卡片口径：嵌入文本 = 文档名 + 标题 + 卡片 + 正文）。
/// 携带上下文卡后余弦分布会整体偏移，必须单独标定——阶段 2.1 的实测数据出来前
/// 沿用旧口径的值（2.2 阈值扫描按 `vectorCaliber` 分档输出推荐值）
const VECTOR_SIMILARITY_FLOOR_CARD: f32 = 0.5;
/// 标题短语命中加成：连续意图片段（如「范围与边界」「记录表单格式」）整串
/// 出现在分段标题里是最强相关信号，在 RRF 基础上叠加（与 RRF 的 1/(k+rank) 同量级）
const TITLE_PHRASE_BONUS: f32 = 0.008;
/// 文档名 / 文件夹名短语命中的融合分加成（预重排）：元数据整串命中是放行级
/// 信号，弱于「标题直接表述问题」，取标题加成的低一档值。
/// 开关默认关（`RetrievalConfig.metadataPhraseBonus`），待 2.1 / 2.2 实测数据确认
const METADATA_PHRASE_BONUS: f32 = 0.006;
/// 重排混合后的同信号加成：重排分是 0~1 归一量（标题在重排后加 0.15），
/// 元数据短语取一半——不加的话预重排加成会被 `0.7 × 归一化召回` 抹平
const METADATA_PHRASE_RERANK_BONUS: f32 = 0.08;

/// 元数据短语加成（纯函数便于单测）：开关关闭或无命中时为 0
fn metadata_phrase_bonus(hit: bool, enabled: bool, after_rerank: bool) -> f32 {
    if !enabled || !hit {
        return 0.0;
    }
    if after_rerank {
        METADATA_PHRASE_RERANK_BONUS
    } else {
        METADATA_PHRASE_BONUS
    }
}
/// 重排混合权重（对齐 eBot：召回信号 0.7 + 重排 0.3）——此前重排分数直接
/// 覆盖召回分数，重排模型对无关短文本（版权行等）给出高噪声分时会压过标题强命中
const RERANK_RECALL_WEIGHT: f32 = 0.7;
const RERANK_SCORE_WEIGHT: f32 = 0.3;
/// 跨文档范围收敛：整库最高覆盖率 ≥ 此值时启用弱命中剔除，剔除线为最高覆盖率的
/// 这个比例（与红线门槛取大）——问「记录表单格式」时只命中「记录」「格式」的
/// 权限文档被剔除，不混进注入上下文
const CONVERGENCE_TRIGGER_COVERAGE: f32 = 0.5;
const CONVERGENCE_RATIO: f32 = 0.5;

/// 召回策略可覆盖的相关性阈值（阶段 2.3）。缺省 = 代码常量；策略里的字段
/// 可选、越界时 clamp，非法值回退缺省（旧配置无需迁移）。
#[derive(Debug, Clone, Copy)]
pub struct RecallThresholds {
    pub coverage_floor: f32,
    /// 旧口径（无卡片）余弦门槛
    pub vector_floor: f32,
    /// 卡片口径余弦门槛
    pub vector_floor_card: f32,
    pub convergence_trigger: f32,
    pub convergence_ratio: f32,
}

impl Default for RecallThresholds {
    fn default() -> Self {
        Self {
            coverage_floor: RELEVANCE_COVERAGE_FLOOR,
            vector_floor: VECTOR_SIMILARITY_FLOOR,
            vector_floor_card: VECTOR_SIMILARITY_FLOOR_CARD,
            convergence_trigger: CONVERGENCE_TRIGGER_COVERAGE,
            convergence_ratio: CONVERGENCE_RATIO,
        }
    }
}

impl RecallThresholds {
    /// 诊断口径快照
    pub fn diagnosis(&self) -> DiagnosisThresholds {
        DiagnosisThresholds {
            coverage_floor: self.coverage_floor,
            vector_floor: self.vector_floor,
            vector_floor_card: self.vector_floor_card,
            convergence_trigger: self.convergence_trigger,
            convergence_ratio: self.convergence_ratio,
        }
    }

    /// 按候选向量口径取余弦门槛
    pub fn vector_floor_for(&self, caliber: VectorCaliber) -> f32 {
        match caliber {
            VectorCaliber::Card => self.vector_floor_card,
            VectorCaliber::Legacy | VectorCaliber::None => self.vector_floor,
        }
    }

    /// 从召回策略 JSON 读取（缺省 / 非法 = 代码常量，合法值 clamp 到安全区间）
    fn from_policy(policy: Option<&Value>) -> Self {
        let defaults = Self::default();
        let field = |key: &str| {
            policy
                .and_then(|policy| policy.get(key))
                .and_then(Value::as_f64)
                .map(|value| value as f32)
                .filter(|value| value.is_finite())
        };
        Self {
            coverage_floor: field("coverageFloor")
                .map(|value| value.clamp(0.05, 0.95))
                .unwrap_or(defaults.coverage_floor),
            vector_floor: field("vectorFloor")
                .map(|value| value.clamp(0.0, 0.95))
                .unwrap_or(defaults.vector_floor),
            vector_floor_card: field("vectorFloorCard")
                .map(|value| value.clamp(0.0, 0.95))
                .unwrap_or(defaults.vector_floor_card),
            convergence_trigger: field("convergenceTrigger")
                .map(|value| value.clamp(0.1, 1.0))
                .unwrap_or(defaults.convergence_trigger),
            convergence_ratio: field("convergenceRatio")
                .map(|value| value.clamp(0.1, 1.0))
                .unwrap_or(defaults.convergence_ratio),
        }
    }
}

/// 相关性红线判定（纯函数）：有效词为空 / 覆盖率达标 / 标题、文档名或文件夹短语
/// 整串命中 / 语义达标，任一满足即视为「与问题相关」。`vector_floor` 已按候选
/// 向量口径取档
fn passes_redline(
    terms_empty: bool,
    coverage: f32,
    title_phrase_hit: bool,
    doc_name_phrase_hit: bool,
    folder_phrase_hit: bool,
    vector_score: f32,
    coverage_floor: f32,
    vector_floor: f32,
) -> bool {
    terms_empty
        || coverage >= coverage_floor
        || title_phrase_hit
        || doc_name_phrase_hit
        || folder_phrase_hit
        || vector_score >= vector_floor
}

/// 跨文档收敛的弱命中剔除线（纯函数）：整库最高覆盖率达标才启用，返回剔除线
fn convergence_cutoff(best_coverage: f32, thresholds: &RecallThresholds) -> Option<f32> {
    (best_coverage >= thresholds.convergence_trigger)
        .then(|| (best_coverage * thresholds.convergence_ratio).max(thresholds.coverage_floor))
}

/// 候选是否在跨文档收敛中存活（纯函数）：覆盖率过线，或持有标题 / 文档名 /
/// 文件夹短语 / 语义信号
fn survives_convergence(
    coverage: f32,
    title_phrase_hit: bool,
    doc_name_phrase_hit: bool,
    folder_phrase_hit: bool,
    vector_score: f32,
    vector_floor: f32,
    cutoff: f32,
) -> bool {
    coverage >= cutoff
        || title_phrase_hit
        || doc_name_phrase_hit
        || folder_phrase_hit
        || vector_score >= vector_floor
}

impl Candidate {
    /// 诊断记录（kept / 原因由调用方按剔除点填入）
    fn diagnosis(&self, kept: bool, drop_reason: Option<DropReason>) -> CandidateDiagnosis {
        CandidateDiagnosis {
            chunk_id: self.chunk_id.clone(),
            chunk_seq: self.chunk_seq,
            segment_id: self.segment_id.clone(),
            segment_seq: self.segment_seq,
            doc_id: self.doc_id.clone(),
            doc_name: self.doc_name.clone(),
            title: self.title.clone(),
            tokens: self.tokens,
            coverage: self.coverage,
            title_phrase_hit: self.title_phrase_hit,
            doc_name_phrase_hit: self.doc_name_phrase_hit,
            folder_phrase_hit: self.folder_phrase_hit,
            card_coverage: self.card_coverage,
            card_phrase_hit: self.card_phrase_hit,
            vector_score: self.vector_score,
            vector_caliber: self.vector_caliber,
            fused_score: self.fused_score,
            kept,
            drop_reason,
        }
    }
}

/// 按查询特征解析通道融合权重：查询含数字字面 token（如 LF314 / UC-05）时
/// 词法权重抬升（对齐 eBot ResolveFusionWeights 的口径）
fn resolve_fusion_weights(query_text: &str) -> (f32, f32) {
    let has_literal = crate::fts::tokenize(query_text)
        .iter()
        .any(|token| token.text.chars().any(|c| c.is_ascii_digit()));
    if has_literal {
        (LITERAL_VECTOR_FUSION_WEIGHT, LITERAL_FTS_FUSION_WEIGHT)
    } else {
        (VECTOR_FUSION_WEIGHT, FTS_FUSION_WEIGHT)
    }
}

/* ============ 检索阶段 ============ */

/// 阶段一（锁库）：读取检索所需的全部元数据
pub fn search_prepare(
    conn: &Connection,
    input: &SearchInput,
) -> AppResult<(Vec<BasePlan>, Vec<String>, Vec<Value>)> {
    let nodes: Vec<Value> = crate::db::read_json_list(
        conn,
        "SELECT data FROM doc_nodes ORDER BY created_at",
        params![],
    )?;
    let mut bases = Vec::new();
    for id in &input.base_ids {
        if let Some(base) =
            crate::db::read_json::<Value>(conn, "SELECT data FROM kb_bases WHERE id = ?1", params![id])?
        {
            bases.push(base);
        }
    }
    let recall_policies: Vec<Value> =
        crate::db::read_json_list(conn, "SELECT data FROM kb_recall_policies", params![])?;
    let chunk_policies: Vec<Value> =
        crate::db::read_json_list(conn, "SELECT data FROM kb_chunk_policies", params![])?;
    let providers: Vec<Value> =
        crate::db::read_json_list(conn, "SELECT data FROM providers ORDER BY position", params![])?;
    // 检索增强全局开关：文件夹路径（关时为空表，零额外开销）与元数据短语加成
    let retrieval_config = RetrievalConfig::load(conn);
    let document_folder_paths = if retrieval_config.folder_path_enabled {
        std::sync::Arc::new(folder_paths(&nodes))
    } else {
        std::sync::Arc::new(HashMap::new())
    };

    let mut plans = Vec::new();
    let mut skipped = Vec::new();
    for base in &bases {
        let base_name =
            base.get("name").and_then(|v| v.as_str()).unwrap_or("知识库").to_string();
        let docs = docs_in_base(base, &nodes);
        if docs.is_empty() {
            skipped.push(base_name);
            continue;
        }
        let recall_id = base.get("recallPolicyId").and_then(|v| v.as_str());
        let policy = recall_policies
            .iter()
            .find(|p| p.get("id").and_then(|v| v.as_str()) == recall_id);
        let top_k = policy
            .and_then(|p| p.get("topK").and_then(|v| v.as_u64()))
            .map(|v| v as usize)
            .unwrap_or(20)
            .max(1);
        let reranker_model_id = policy
            .and_then(|p| p.get("rerankerModelId"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from);
        // 相关性阈值可被召回策略覆盖（缺省 = 代码常量）；旧策略缺字段无需迁移
        let thresholds = RecallThresholds::from_policy(policy);

        let mut allowlist: Vec<String> = Vec::new();
        let mut doc_names = HashMap::new();
        let mut embedding_model_ids: Vec<String> = Vec::new();
        for doc in &docs {
            let id = node_id(doc);
            let name = doc.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            doc_names.insert(id.clone(), name);
            allowlist.extend(enabled_chunk_ids(conn, &id)?);
            // 文档绑定的切片策略 → embedding 模型
            let policy_id = doc.get("chunkPolicyId").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(chunk_policy) = chunk_policies
                .iter()
                .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(policy_id))
            {
                if let Some(model_id) = chunk_policy
                    .get("embeddingModelId")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    if !embedding_model_ids.iter().any(|existing| existing == model_id) {
                        embedding_model_ids.push(model_id.to_string());
                    }
                }
            }
        }
        plans.push(BasePlan {
            base_name,
            top_k,
            allowlist,
            doc_names,
            folder_paths: std::sync::Arc::clone(&document_folder_paths),
            reranker_model_id,
            embedding_model_ids,
            thresholds,
            metadata_phrase_bonus: retrieval_config.metadata_phrase_bonus,
        });
    }
    Ok((plans, skipped, providers))
}

/// 阶段二（无锁，async）：各 embedding 模型的查询向量化；失败则该模型无向量通道
pub async fn embed_queries(
    client: &reqwest::Client,
    providers: &[Value],
    plans: &[BasePlan],
    query: &str,
) -> HashMap<String, Vec<f32>> {
    let mut query_vectors = HashMap::new();
    let mut to_embed: Vec<String> = Vec::new();
    for plan in plans {
        for model_id in &plan.embedding_model_ids {
            if !to_embed.contains(model_id) {
                to_embed.push(model_id.clone());
            }
        }
    }
    for model_id in to_embed {
        if let Some((provider, model)) = find_model(providers, &model_id, true, Some("embedding")) {
            if let Ok(embedded) = net::embed_texts(client, provider, model, &[query.to_string()]).await
            {
                if let Some(vector) = embedded.into_iter().next() {
                    query_vectors.insert(model_id, vector);
                }
            }
        }
    }
    query_vectors
}

/// 切片行（含内容）
struct ChunkRow {
    doc_id: String,
    title: String,
    content: String,
    tokens: usize,
    segment_id: Option<String>,
    seq: usize,
    /// 向量嵌入时携带的卡片 hash（NULL = 旧口径或无向量）
    embed_card_hash: Option<String>,
}

fn load_chunk(conn: &Connection, chunk_id: &str) -> AppResult<Option<ChunkRow>> {
    let mut stmt = conn.prepare(
        "SELECT doc_id, title, content, tokens, segment_id, seq, embed_card_hash
         FROM doc_chunks WHERE id = ?1",
    )?;
    let mut rows = stmt.query(params![chunk_id])?;
    match rows.next()? {
        Some(row) => Ok(Some(ChunkRow {
            doc_id: row.get(0)?,
            title: row.get(1)?,
            content: row.get(2)?,
            tokens: row.get::<_, i64>(3)? as usize,
            segment_id: row.get(4)?,
            seq: row.get::<_, i64>(5)? as usize,
            embed_card_hash: row.get(6)?,
        })),
        None => Ok(None),
    }
}

/// 分段行（父级：上下文注入单元）
struct SegmentRow {
    title: String,
    content: String,
    tokens: usize,
    seq: usize,
    /// 上下文卡（仅用于重排送审文本；不进入注入正文——卡片是检索辅助，
    /// 不是答案内容）
    context: String,
}

fn load_segment(conn: &Connection, segment_id: &str) -> AppResult<Option<SegmentRow>> {
    let mut stmt = conn.prepare(
        "SELECT title, content, tokens, COALESCE(context_text, ''), seq FROM doc_segments WHERE id = ?1",
    )?;
    let mut rows = stmt.query(params![segment_id])?;
    match rows.next()? {
        Some(row) => Ok(Some(SegmentRow {
            title: row.get(0)?,
            content: row.get(1)?,
            tokens: row.get::<_, i64>(2)? as usize,
            context: row.get(3)?,
            seq: row.get::<_, i64>(4)? as usize,
        })),
        None => Ok(None),
    }
}

/// 阶段三（锁 db + fts + vectors，同步）：全文 + 向量双通道检索与 RRF 融合
pub fn search_execute(
    conn: &Connection,
    fts: &FtsIndex,
    vectors: &mut VectorStore,
    plans: &[BasePlan],
    input: &SearchInput,
    query_vectors: &HashMap<String, Vec<f32>>,
) -> AppResult<Vec<CandidateBatch>> {
    // 重排送审是否携带上下文卡按文档解析（知识库覆盖优先；卡片不改变融合与红线逻辑）
    let global = ContextualConfig::load(conn);
    let modes = DocModes::load(conn, &global)?;
    let mut batches: Vec<CandidateBatch> = Vec::new();
    for plan in plans {
        // —— 全文通道 ——
        let fts_hits = fts.search(&input.query, &plan.allowlist, plan.top_k)?;

        // —— 向量通道（按模型分别检索后合并） ——
        let mut vector_hits: Vec<(String, f32)> = Vec::new();
        for model_id in &plan.embedding_model_ids {
            let Some(query_vector) = query_vectors.get(model_id) else { continue };
            let hits = vectors.search(conn, model_id, query_vector, plan.top_k, &plan.allowlist)?;
            vector_hits.extend(hits);
        }
        vector_hits
            .sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

        // —— 加权 RRF 融合（对齐 eBot RankFusion：向量 0.7 / 词法 0.3，
        //    数字字面查询词法抬升）——
        let (vec_weight, fts_weight) = resolve_fusion_weights(&input.query);
        let mut fused: HashMap<String, f32> = HashMap::new();
        for (rank, (chunk_id, _)) in fts_hits.iter().enumerate() {
            *fused.entry(chunk_id.clone()).or_insert(0.0) += fts_weight / (RRF_K + rank as f32);
        }
        for (rank, (chunk_id, _)) in vector_hits.iter().enumerate() {
            *fused.entry(chunk_id.clone()).or_insert(0.0) += vec_weight / (RRF_K + rank as f32);
        }
        // 向量通道绝对相似度：对候选按原始向量精确算余弦（MonaVec 量化分只作排序
        // 近似，值域不能作绝对门槛）；对全部候选（不止向量 top20）都计算，
        // 保证词法召回的候选同样有语义分参与相关性判定与重排混合。
        // 返回 (最高余弦, 是否存在可用向量)——后者用于区分旧口径向量与无向量
        let exact_vector = |chunk_id: &str| -> (f32, bool) {
            let mut best = 0.0f32;
            let mut has_vector = false;
            for model_id in &plan.embedding_model_ids {
                if let Some(query_vector) = query_vectors.get(model_id) {
                    if let Some(cosine) =
                        crate::vecs::exact_cosine_opt(conn, model_id, chunk_id, query_vector)
                    {
                        has_vector = true;
                        if cosine > best {
                            best = cosine;
                        }
                    }
                }
            }
            (best, has_vector)
        };

        // —— 相关性判定前置信号：有效查询词 + 标题整串短语 ——
        // 词汇通道即使只命中通用 bigram（「什么」「是」等噪声已在有效词中剔除）
        // 也会返回候选；没有绝对相关门槛时，无关查询（如知识库里根本没有的
        // 「慢阻肺」）也会被拼进上下文并显示 100% 相关度——红线问题。
        let relevance_terms = crate::fts::meaningful_query_terms(&input.query);
        let phrase_runs = crate::fts::query_phrase_runs(&input.query);
        let term_count = relevance_terms.len().max(1) as f32;

        // —— 内容装配（子切片命中 → 分段全文注入单元）+ 同分段合并 + 截取 topK ——
        // RRF 融合在子切片级进行；同分段多个子切片命中时只保留一条候选
        //（分段全文），取最高融合分——避免同段重复占预算与名次
        let diagnose = input.diagnose;
        let mut dropped: Vec<CandidateDiagnosis> = diagnose.then(Vec::new).unwrap_or_default();
        let mut items: Vec<Candidate> = Vec::new();
        let mut seg_best: HashMap<String, usize> = HashMap::new();
        for (chunk_id, score) in &fused {
            let Some(chunk) = load_chunk(conn, chunk_id)? else { continue };
            let doc_id = chunk.doc_id.clone();
            let chunk_seq = chunk.seq;
            // 向量口径：嵌入时是否携带卡片（NULL = 旧口径或无向量；后者由 exact_vector 判定）
            let embed_card_hash = chunk.embed_card_hash.clone();
            let mut title = chunk.title;
            let mut content = chunk.content;
            let mut tokens = chunk.tokens;
            let mut context = String::new();
            let mut card_text = String::new();
            let mut segment_seq = None;
            let segment_id = chunk.segment_id.clone();
            let doc_config = modes.config_for(&doc_id);
            if let Some(seg_id) = &segment_id {
                if let Some(segment) = load_segment(conn, seg_id)? {
                    title = segment.title;
                    content = segment.content;
                    tokens = segment.tokens;
                    segment_seq = Some(segment.seq);
                    if doc_config.use_in_rerank() {
                        context = segment.context.clone();
                    }
                    // 卡片短语信号只在卡片真正进入全文索引时才有统计意义（X3 决策）
                    if doc_config.use_in_keyword_index() {
                        card_text = segment.context;
                    }
                }
            }
            let doc_name = plan.doc_names.get(&doc_id).cloned().unwrap_or_default();
            let folder_path = plan.folder_paths.get(&doc_id).cloned().unwrap_or_default();
            // 相关性信号：文档名 + 分段标题 + 正文（小写归一）中的有效词覆盖率、
            // 标题 / 文档名 / 文件夹路径整串短语命中。红线只认原文与用户自己的
            // 元数据（文档名、文件夹路径），卡片是模型生成物，不进 haystack
            //（卡片短语命中仅作诊断统计）。标题 / 正文先清掉 `kbimg:` URL：
            // 文档 id 与图片 id 不得参与覆盖率 / 短语命中（alt 与解读保留）
            let clean_title = ingest::kb_image::clean_image_refs(&title);
            let clean_content = ingest::kb_image::clean_image_refs(&content);
            let haystack = format!("{}\n{}\n{}", doc_name, clean_title, clean_content).to_lowercase();
            let matched = relevance_terms
                .iter()
                .filter(|term| haystack.contains(term.as_str()))
                .count();
            let coverage = (matched as f32 / term_count).min(1.0);
            let title_lower = clean_title.to_lowercase();
            let title_phrase_hit = phrase_runs.iter().any(|run| title_lower.contains(run.as_str()));
            // 查询意图片段整串命中文档名（「XX 报告说了什么」）：与标题短语同级的放行信号
            let doc_name_lower = doc_name.to_lowercase();
            let doc_name_phrase_hit =
                phrase_runs.iter().any(|run| doc_name_lower.contains(run.as_str()));
            // 文件夹路径整串命中（「XX 文件夹里的制度」）：只在开关打开（路径非空）时生效
            let folder_lower = folder_path.to_lowercase();
            let folder_phrase_hit = !folder_lower.is_empty()
                && phrase_runs.iter().any(|run| folder_lower.contains(run.as_str()));
            let card_lower = card_text.to_lowercase();
            let card_matched = relevance_terms
                .iter()
                .filter(|term| !card_lower.is_empty() && card_lower.contains(term.as_str()))
                .count();
            let card_coverage = (card_matched as f32 / term_count).min(1.0);
            let card_phrase_hit = phrase_runs
                .iter()
                .any(|run| !card_lower.is_empty() && card_lower.contains(run.as_str()));
            let (vector_score, has_vector) = exact_vector(chunk_id);
            let vector_caliber = if !has_vector {
                VectorCaliber::None
            } else if embed_card_hash.is_some() {
                VectorCaliber::Card
            } else {
                VectorCaliber::Legacy
            };
            let vector_floor = plan.thresholds.vector_floor_for(vector_caliber);

            // 相关性门槛：不相关的候选不进入上下文，也不计入预算裁减
            //（零命中分支在工具层 agent/tools/kb.rs 告知模型「知识库无相关内容」）
            if !passes_redline(
                relevance_terms.is_empty(),
                coverage,
                title_phrase_hit,
                doc_name_phrase_hit,
                folder_phrase_hit,
                vector_score,
                plan.thresholds.coverage_floor,
                vector_floor,
            ) {
                if diagnose {
                    dropped.push(Candidate {
                        chunk_id: chunk_id.clone(),
                        chunk_seq,
                        segment_id,
                        segment_seq,
                        doc_name,
                        doc_id,
                        title,
                        context,
                        content,
                        tokens,
                        fused_score: *score,
                        coverage,
                        title_phrase_hit,
                        doc_name_phrase_hit,
                        folder_phrase_hit,
                        card_coverage,
                        card_phrase_hit,
                        vector_score,
                        vector_caliber,
                    }
                    .diagnosis(false, Some(DropReason::Redline)));
                }
                continue;
            }
            // 标题命中整串短语：在 RRF 分数上叠加显著加成（与 RRF 同量级，
            // 让标题真正表述问题的分段排到碰巧共享通用词的泛描述段之前）。
            // 文档名 / 文件夹名短语命中：默认只放行不改排序；实验开关打开时叠加
            // 小幅加成（阶段 3.2，待实测数据决定默认值）
            let mut fused_score = *score;
            if title_phrase_hit {
                fused_score += TITLE_PHRASE_BONUS;
            }
            fused_score += metadata_phrase_bonus(
                doc_name_phrase_hit || folder_phrase_hit,
                plan.metadata_phrase_bonus,
                false,
            );
            let candidate = Candidate {
                chunk_id: chunk_id.clone(),
                chunk_seq,
                segment_id,
                segment_seq,
                doc_name,
                doc_id,
                title,
                context,
                content,
                tokens,
                fused_score,
                coverage,
                title_phrase_hit,
                doc_name_phrase_hit,
                folder_phrase_hit,
                card_coverage,
                card_phrase_hit,
                vector_score,
                vector_caliber,
            };
            // 同分段合并：已有该分段的候选则保留分高者
            if let Some(seg_id) = &candidate.segment_id {
                match seg_best.get(seg_id) {
                    Some(&index) => {
                        if items[index].fused_score < candidate.fused_score {
                            items[index] = candidate;
                        }
                        continue;
                    }
                    None => {
                        seg_best.insert(seg_id.clone(), items.len());
                    }
                }
            }
            items.push(candidate);
        }
        // 跨文档范围收敛：整库最高覆盖率明显高于某候选时，弱命中（碰巧共享
        // 通用词，如问「记录表单格式」时权限文档只命中「记录」/「格式」）剔除——
        // 否则其他无关文档会混进注入上下文
        let best_coverage = items.iter().map(|item| item.coverage).fold(0.0f32, f32::max);
        let cutoff = convergence_cutoff(best_coverage, &plan.thresholds);
        if let Some(cutoff) = cutoff {
            let survives = |item: &Candidate| {
                survives_convergence(
                    item.coverage,
                    item.title_phrase_hit,
                    item.doc_name_phrase_hit,
                    item.folder_phrase_hit,
                    item.vector_score,
                    plan.thresholds.vector_floor_for(item.vector_caliber),
                    cutoff,
                )
            };
            if diagnose {
                dropped.extend(
                    items
                        .iter()
                        .filter(|item| !survives(item))
                        .map(|item| item.diagnosis(false, Some(DropReason::Convergence))),
                );
            }
            items.retain(survives);
        }
        items.sort_by(|a, b| {
            b.fused_score.partial_cmp(&a.fused_score).unwrap_or(std::cmp::Ordering::Equal)
        });
        // 每库 topK 截断
        if items.len() > plan.top_k {
            let tail = items.split_off(plan.top_k);
            if diagnose {
                dropped.extend(tail.iter().map(|item| item.diagnosis(false, Some(DropReason::TopK))));
            }
        }

        let diagnosis = diagnose.then(|| BaseDiagnosis {
            base_name: plan.base_name.clone(),
            candidates: dropped
                .into_iter()
                .chain(items.iter().map(|item| item.diagnosis(true, None)))
                .collect(),
            best_coverage,
            convergence_cutoff: cutoff,
            thresholds: plan.thresholds.diagnosis(),
        });
        batches.push(CandidateBatch {
            items,
            reranker_model_id: plan.reranker_model_id.clone(),
            metadata_phrase_bonus: plan.metadata_phrase_bonus,
            diagnosis,
        });
    }
    Ok(batches)
}

/// 阶段四（无锁，async）：按批执行可选重排（HTTP；失败即保持融合排序）
pub async fn search_rerank(
    client: &reqwest::Client,
    providers: &[Value],
    query: &str,
    batches: &mut [CandidateBatch],
) {
    for batch in batches.iter_mut() {
        let Some(model_id) = &batch.reranker_model_id else { continue };
        let Some((provider, model)) = find_model(providers, model_id, false, None) else {
            continue;
        };
        // 重排输入带分段标题（问题意图常直接命中标题，如「1.4 范围与边界 · 1.4.2 不涵盖范围」）；
        // 有上下文卡时送审文本升级为「文档名 + 标题 + 卡片 + 正文」（§4.5）：
        // 重排模型同样需要来源与主题语义；无卡片时保持旧口径不变
        let documents: Vec<String> = batch
            .items
            .iter()
            .map(|c| {
                // 送审正文清掉 `kbimg:` URL（图片处理阶段 3）；alt 与解读保留，
                // 避免文档 id / 图片 id 干扰重排模型
                let content = ingest::kb_image::clean_image_refs(&c.content);
                if c.context.is_empty() {
                    format!("{}\n{}", c.title, content)
                } else {
                    format!("{}\n{}\n{}\n{}", c.doc_name, c.title, c.context, content)
                }
            })
            .collect();
        if let Ok(hits) =
            net::rerank_documents(client, provider, model, query, &documents, batch.items.len())
                .await
        {
            // 重排混合（对齐 eBot）：召回信号 0.7 + 重排分 0.3——不能再用重排
            // 分数直接覆盖召回分数：Reranker 分数没有绝对刻度，对无关短文本
            // （版权行等）会给噪声高分，覆盖后标题强命中（如 1.4.2 不涵盖范围）
            // 会被挤出前列。先把本批 RRF 召回分归一到 0~1，再与重排分混合。
            let recall_max = batch
                .items
                .iter()
                .map(|c| c.fused_score)
                .fold(0.0f32, f32::max)
                .max(f32::EPSILON);
            // 重排返回的 index → relevance_score
            let mut rerank_by_index: HashMap<usize, f32> = HashMap::new();
            for hit in hits {
                rerank_by_index.insert(hit.index, hit.score);
            }
            for (index, candidate) in batch.items.iter_mut().enumerate() {
                let recall = (candidate.fused_score / recall_max).clamp(0.0, 1.0);
                let rerank = rerank_by_index.get(&index).copied().unwrap_or(0.0).clamp(0.0, 1.0);
                candidate.fused_score = RERANK_RECALL_WEIGHT * recall + RERANK_SCORE_WEIGHT * rerank;
                // 标题整串命中查询意图：叠加显著加成（0.15），压过重排噪声
                if candidate.title_phrase_hit {
                    candidate.fused_score += 0.15;
                }
                // 文档名 / 文件夹名短语命中：同一实验开关在重排后再次叠加
                //（预重排的加成会被上面的归一化抹平）
                candidate.fused_score += metadata_phrase_bonus(
                    candidate.doc_name_phrase_hit || candidate.folder_phrase_hit,
                    batch.metadata_phrase_bonus,
                    true,
                );
            }
            batch.items.sort_by(|a, b| {
                b.fused_score.partial_cmp(&a.fused_score).unwrap_or(std::cmp::Ordering::Equal)
            });
        }
    }
}

/// 跨库去重键：分段优先、无分段的旧数据回退子切片。工具层、多轮合并与前端
/// 证据卡共用同一口径（`segmentId ?? chunkId`）
fn dedupe_key(candidate: &Candidate) -> String {
    candidate.segment_id.clone().unwrap_or_else(|| candidate.chunk_id.clone())
}

/// 诊断去向映射的键：库名 + 子切片 id。同一子切片可能被多个库命中，单用
/// chunk_id 会把真正保留的那条也误标成截断 / 预算不足
fn fate_key(base_name: &str, chunk_id: &str) -> (String, String) {
    (base_name.to_string(), chunk_id.to_string())
}

/// 阶段五（纯内存）：跨库合并去重 + 全局 topN 与预算装载（后端唯一实现）
pub fn search_finalize(
    input: &SearchInput,
    plans: &[BasePlan],
    skipped: Vec<String>,
    batches: Vec<CandidateBatch>,
) -> SearchOutcome {
    // 诊断模式：汇总各库记录，随后把全局 topN / 预算装载的结果回填到保留候选
    let mut diagnosis = input.diagnose.then(|| SearchDiagnosis {
        relevance_terms: crate::fts::meaningful_query_terms(&input.query),
        phrase_runs: crate::fts::query_phrase_runs(&input.query),
        bases: batches.iter().filter_map(|batch| batch.diagnosis.clone()).collect(),
    });
    let mut fate: Option<HashMap<(String, String), DropReason>> =
        input.diagnose.then(HashMap::new);

    // 跨库合并：同一分段可能在多个知识库分别命中不同子切片。按 `segmentId ?? chunkId`
    // 去重，只保留融合分最高的一条（已按分数降序，首次出现即最高）——否则同一分段
    // 会重复占用全局 topN 与上下文预算，工具层再按同一口径去重也只是亡羊补牢
    let mut merged: Vec<(Option<String>, Candidate)> = Vec::new();
    for batch in batches {
        let base_name = batch.diagnosis.as_ref().map(|diagnosis| diagnosis.base_name.clone());
        for item in batch.items {
            merged.push((base_name.clone(), item));
        }
    }
    merged.sort_by(|a, b| {
        b.1.fused_score.partial_cmp(&a.1.fused_score).unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut seen: HashSet<String> = HashSet::new();
    let mut candidates: Vec<(Option<String>, Candidate)> = Vec::with_capacity(merged.len());
    for (base_name, candidate) in merged {
        if seen.insert(dedupe_key(&candidate)) {
            candidates.push((base_name, candidate));
        } else if let (Some(fate), Some(base_name)) = (fate.as_mut(), base_name) {
            fate.insert(fate_key(&base_name, &candidate.chunk_id), DropReason::Duplicate);
        }
    }
    let max_score = candidates.first().map(|(_, candidate)| candidate.fused_score).unwrap_or(1.0);

    let mut hits: Vec<SearchHit> = Vec::new();
    let mut dropped = 0usize;
    let mut used_tokens = 0usize;
    let take = input.top_n.max(1);
    for (index, (base_name, candidate)) in candidates.iter().enumerate() {
        if index >= take {
            // 超出全局 topN：记为数量截断，不计入预算裁减
            if let (Some(fate), Some(base_name)) = (fate.as_mut(), base_name.as_ref()) {
                fate.insert(fate_key(base_name, &candidate.chunk_id), DropReason::TopK);
            }
            continue;
        }
        let cost = candidate.tokens + HIT_WRAPPER_TOKENS;
        if used_tokens + cost <= input.budget_tokens {
            used_tokens += cost;
            let score = if max_score > 0.0 { candidate.fused_score / max_score } else { 0.0 };
            hits.push(SearchHit {
                doc_id: candidate.doc_id.clone(),
                doc_name: candidate.doc_name.clone(),
                chunk_id: candidate.chunk_id.clone(),
                segment_id: candidate.segment_id.clone(),
                chunk_seq: candidate.chunk_seq,
                segment_seq: candidate.segment_seq,
                title: candidate.title.clone(),
                content: candidate.content.clone(),
                tokens: candidate.tokens,
                score: (score * 100.0).round() / 100.0,
                images: Vec::new(),
            });
        } else {
            dropped += 1;
            if let (Some(fate), Some(base_name)) = (fate.as_mut(), base_name.as_ref()) {
                fate.insert(fate_key(base_name, &candidate.chunk_id), DropReason::Budget);
            }
        }
    }
    if let (Some(diagnosis), Some(fate)) = (diagnosis.as_mut(), fate) {
        for base in &mut diagnosis.bases {
            let base_name = base.base_name.clone();
            for record in &mut base.candidates {
                if record.kept {
                    if let Some(reason) = fate.get(&fate_key(&base_name, &record.chunk_id)) {
                        record.kept = false;
                        record.drop_reason = Some(*reason);
                    }
                }
            }
        }
    }

    SearchOutcome {
        mode: input.mode.clone(),
        bases: plans.iter().map(|plan| plan.base_name.clone()).collect(),
        top_n: input.top_n,
        budget_tokens: input.budget_tokens,
        budget_approx: false,
        hits,
        dropped,
        skipped_bases: skipped,
        diagnosis,
    }
}

/* ============ 检索图片清单（图片处理阶段 3） ============ */

/// 按命中分段正文中的 `kbimg:` 标记回查 `doc_images`，填充 `SearchHit.images`。
/// 只处理含标记的命中（纯文本检索零额外查询）；按引用出现顺序、同图去重，
/// 库中缺失的行跳过。纯 DB 短查询，不做文件 IO。
pub fn attach_hit_images(conn: &Connection, outcome: &mut SearchOutcome) -> AppResult<()> {
    let refs_by_hit: Vec<Vec<ingest::kb_image::KbImageRef>> = outcome
        .hits
        .iter()
        .map(|hit| ingest::kb_image::extract_kb_image_refs(&hit.content))
        .collect();
    if refs_by_hit.iter().all(Vec::is_empty) {
        return Ok(());
    }
    // 按文档聚合 id：每篇文档一次 IN 查询；命中内顺序由各 hit 的 refs 回填保证
    let mut ids_by_doc: HashMap<String, HashSet<String>> = HashMap::new();
    for refs in &refs_by_hit {
        for reference in refs {
            ids_by_doc
                .entry(reference.doc_id.clone())
                .or_default()
                .insert(reference.image_id.clone());
        }
    }
    let mut rows: HashMap<(String, String), HitImage> = HashMap::new();
    for (doc_id, ids) in ids_by_doc {
        let ids: Vec<String> = ids.into_iter().collect();
        let sql = format!(
            "SELECT id, alt, page_no, mime, width, height FROM doc_images
             WHERE doc_id = ?1 AND id IN ({})",
            placeholders(ids.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(ids.len() + 1);
        params.push(&doc_id as &dyn rusqlite::ToSql);
        for id in &ids {
            params.push(id as &dyn rusqlite::ToSql);
        }
        let mapped = stmt.query_map(params.as_slice(), |row| {
            Ok(HitImage {
                image_id: row.get(0)?,
                alt: row.get(1)?,
                page_no: row.get::<_, Option<i64>>(2)?.map(|n| n.max(0) as usize),
                mime: row.get(3)?,
                width: row.get(4)?,
                height: row.get(5)?,
            })
        })?;
        for row in mapped {
            let image = row?;
            rows.insert((doc_id.clone(), image.image_id.clone()), image);
        }
    }
    for (hit, refs) in outcome.hits.iter_mut().zip(refs_by_hit) {
        let mut seen: HashSet<String> = HashSet::new();
        hit.images = refs
            .into_iter()
            .filter(|reference| seen.insert(reference.image_id.clone()))
            .filter_map(|reference| rows.get(&(reference.doc_id, reference.image_id)).cloned())
            .collect();
    }
    Ok(())
}

/* ============ 镜像同步（diff 驱动） ============ */

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KbConfigPayload {
    #[serde(default)]
    pub bases: Vec<Value>,
    #[serde(default)]
    pub chunk_policies: Vec<Value>,
    #[serde(default)]
    pub recall_policies: Vec<Value>,
    #[serde(default)]
    pub doc_nodes: Vec<Value>,
    #[serde(default)]
    pub doc_models: Option<Value>,
    /// 切片启用状态镜像（仅 id + enabled；内容与向量由后端自产自管）
    #[serde(default)]
    pub chunk_flags: Vec<ChunkFlag>,
    /// 分段启用状态镜像（分段停用 = 其下子切片退出检索，靠白名单 JOIN 生效）
    #[serde(default)]
    pub segment_flags: Vec<ChunkFlag>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkFlag {
    pub id: String,
    pub enabled: bool,
}

/// 应用前端镜像：配置 upsert + 节点删除级联 + 切片启用同步。
/// 知识库 `contextMode` / 关联范围或文档移动会改变文档的生效模式：写前写后
/// 各取一次配置快照，只置脏口径真的变化的文档（库级灰度的核心保证）
pub fn save_config(
    conn: &Connection,
    fts: &mut FtsIndex,
    vectors: &mut VectorStore,
    payload: &KbConfigPayload,
) -> AppResult<()> {
    let context_before = crate::context::ContextSnapshot::capture(conn)?;
    // 1) 配置实体 upsert
    upsert_named_rows(conn, "kb_bases", &payload.bases)?;
    upsert_named_rows(conn, "kb_chunk_policies", &payload.chunk_policies)?;
    upsert_named_rows(conn, "kb_recall_policies", &payload.recall_policies)?;

    // 2) 文档处理模型设置 → kv
    if let Some(models) = &payload.doc_models {
        crate::db::kv_set(conn, "fangcun-doc-models", Some(&serde_json::to_string(models)?))?;
    }

    // 3) 文档树 diff：payload 缺失的既有节点 = 删除（级联切片 / 索引 / 向量）；
    //    父链断裂的「孤儿」文档视为连带删除
    let existing: Vec<String> = {
        let mut stmt = conn.prepare("SELECT id FROM doc_nodes")?;
        let rows = stmt.query_map(params![], |row| row.get::<_, String>(0))?;
        rows.filter_map(Result::ok).collect()
    };
    let incoming: HashSet<String> = payload.doc_nodes.iter().map(node_id).collect();
    let mut deleted_docs: Vec<String> = Vec::new();
    let mut deleted_folders: Vec<String> = Vec::new();
    for id in &existing {
        if incoming.contains(id) {
            continue;
        }
        let kind = conn
            .query_row("SELECT kind FROM doc_nodes WHERE id = ?1", params![id], |row| {
                row.get::<_, String>(0)
            })
            .unwrap_or_default();
        if kind == "folder" {
            deleted_folders.push(id.clone());
            for descendant in descendants_in_db(conn, id)? {
                if !deleted_docs.contains(&descendant) {
                    deleted_docs.push(descendant);
                }
            }
        }
        if !deleted_docs.contains(id) {
            deleted_docs.push(id.clone());
        }
    }
    for node in &payload.doc_nodes {
        if node_kind(node) != "file" {
            continue;
        }
        if orphaned(&payload.doc_nodes, node) && !deleted_docs.contains(&node_id(node)) {
            deleted_docs.push(node_id(node));
        }
    }
    if !deleted_docs.is_empty() {
        delete_docs_cascade(conn, fts, vectors, &deleted_docs)?;
    }
    for folder in &deleted_folders {
        conn.execute("DELETE FROM doc_nodes WHERE id = ?1", params![folder])?;
    }

    // 4) 节点 upsert（检测文档改名 / 移动：doc_name 与文件夹路径已入全文索引，
    //    改名或路径变化需刷新该文档全部切片的索引条目；上下文卡的输入指纹含文档名，
    //    改名后补偿任务会自动重刷）
    let mut refresh_docs: Vec<String> = Vec::new();
    for node in &payload.doc_nodes {
        if node_kind(node) == "file" {
            let old_name: Option<String> = conn
                .query_row(
                    "SELECT name FROM doc_nodes WHERE id = ?1",
                    params![node_id(node)],
                    |row| row.get(0),
                )
                .ok();
            let new_name = node.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(old) = old_name {
                if old != new_name && !refresh_docs.contains(&node_id(node)) {
                    refresh_docs.push(node_id(node));
                }
            }
        }
        insert_doc_node(conn, node)?;
    }
    // 文件夹路径口径只在全局开关打开时进索引；移动文档 / 文件夹改名后刷新受影响文档
    if RetrievalConfig::load(conn).folder_path_enabled {
        for doc_id in docs_with_folder_path_change(&context_before.nodes, &payload.doc_nodes) {
            if !deleted_docs.contains(&doc_id) && !refresh_docs.contains(&doc_id) {
                refresh_docs.push(doc_id);
            }
        }
    }
    if !refresh_docs.is_empty() {
        refresh_docs_fts(conn, fts, &refresh_docs)?;
    }

    // 5) 切片启用状态同步（差异处更新索引）。启用时重写该切片所属分段的全部启用
    //    条目并同步 fts_card_hash——分段级记录必须与整段条目一致；旧数据无分段
    //    归属（或分段行缺失）的切片不带卡片，单独装配
    let global = ContextualConfig::load(conn);
    let modes = DocModes::load(conn, &global)?;
    for flag in &payload.chunk_flags {
        let enabled_now: Option<i64> = conn
            .query_row("SELECT enabled FROM doc_chunks WHERE id = ?1", params![flag.id], |row| {
                row.get::<_, i64>(0)
            })
            .ok();
        let Some(enabled_now) = enabled_now else { continue }; // 切片不存在（文档未导入等）
        if enabled_now == (flag.enabled as i64) {
            continue;
        }
        conn.execute(
            "UPDATE doc_chunks SET enabled = ?2 WHERE id = ?1",
            params![flag.id, flag.enabled as i64],
        )?;
        if flag.enabled {
            if let Some(chunk) = load_chunk(conn, &flag.id)? {
                let states = load_segment_cards(conn, Some(&[chunk.doc_id.clone()]))?;
                let segment = chunk.segment_id.as_deref().and_then(|segment_id| {
                    states
                        .get(&chunk.doc_id)
                        .and_then(|segments| segments.iter().find(|segment| segment.id == segment_id))
                });
                match segment {
                    Some(segment) => {
                        let segment = std::slice::from_ref(segment);
                        let docs = segments_fts_docs(conn, segment, &modes)?;
                        if !docs.is_empty() {
                            fts.upsert_chunks(&docs)?;
                        }
                        sync_fts_card_hashes(conn, segment, &modes)?;
                    }
                    None => {
                        let doc_name: String = conn
                            .query_row(
                                "SELECT name FROM doc_nodes WHERE id = ?1",
                                params![chunk.doc_id],
                                |row| row.get(0),
                            )
                            .unwrap_or_default();
                        let folder_path = if RetrievalConfig::load(conn).folder_path_enabled {
                            folder_path_of_doc(conn, &chunk.doc_id)?
                        } else {
                            String::new()
                        };
                        fts.upsert_chunks(&[assemble_fts_doc(
                            &flag.id,
                            &chunk.doc_id,
                            &chunk.title,
                            &chunk.content,
                            &doc_name,
                            &folder_path,
                            None,
                            false,
                        )])?;
                    }
                }
            }
        } else {
            fts.delete_chunks(&[flag.id.clone()])?;
        }
    }

    // 6) 分段启用状态同步（只改开关，FTS 不动——检索白名单按 JOIN 排除停用分段）
    for flag in &payload.segment_flags {
        let enabled_now: Option<i64> = conn
            .query_row(
                "SELECT enabled FROM doc_segments WHERE id = ?1",
                params![flag.id],
                |row| row.get::<_, i64>(0),
            )
            .ok();
        let Some(enabled_now) = enabled_now else { continue };
        if enabled_now == (flag.enabled as i64) {
            continue;
        }
        conn.execute(
            "UPDATE doc_segments SET enabled = ?2 WHERE id = ?1",
            params![flag.id, flag.enabled as i64],
        )?;
    }

    // 7) 生效模式变化 → 置脏受影响文档（库覆盖 / 关联范围 / 文档移动 / 改名后归属）
    let context_after = crate::context::ContextSnapshot::capture(conn)?;
    crate::context::mark_dirty_between(conn, &context_before, &context_after)?;
    Ok(())
}

/// 配置实体 upsert（表名来自代码内常量，非用户输入；值全部参数绑定）
fn upsert_named_rows(conn: &Connection, table: &str, rows: &[Value]) -> AppResult<()> {
    for row in rows {
        let id = row.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if id.is_empty() {
            continue;
        }
        let name = row.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let data = serde_json::to_string(row)?;
        let sql = format!(
            "INSERT INTO {table} (id, name, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data"
        );
        conn.execute(&sql, params![id, name, data])?;
    }
    Ok(())
}

/// 数据库中某文件夹的全部后代文档 id
fn descendants_in_db(conn: &Connection, folder_id: &str) -> AppResult<Vec<String>> {
    let mut docs: Vec<String> = Vec::new();
    let mut queue = vec![folder_id.to_string()];
    while let Some(parent) = queue.pop() {
        let mut stmt = conn.prepare("SELECT id, kind FROM doc_nodes WHERE parent_id = ?1")?;
        let rows = stmt.query_map(params![parent], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, kind) = row?;
            if kind == "folder" {
                queue.push(id);
            } else {
                docs.push(id);
            }
        }
    }
    Ok(docs)
}

/// 节点父链是否断裂（父 id 不在节点集合中且不是根）
fn orphaned(nodes: &[Value], node: &Value) -> bool {
    let mut parent = node.get("parentId").and_then(|v| v.as_str()).unwrap_or("root");
    let mut guard = 0;
    loop {
        if parent == "root" {
            return false;
        }
        match nodes.iter().find(|n| node_id(n) == parent) {
            Some(parent_node) => {
                parent = parent_node.get("parentId").and_then(|v| v.as_str()).unwrap_or("root");
            }
            None => return true,
        }
        guard += 1;
        if guard > 64 {
            return true; // 父链成环保护
        }
    }
}

/// 级联删除文档：切片行、向量、全文索引、处理运行记录、节点行、原始文件副本
fn delete_docs_cascade(
    conn: &Connection,
    fts: &mut FtsIndex,
    vectors: &mut VectorStore,
    doc_ids: &[String],
) -> AppResult<()> {
    let mut all_chunks: Vec<String> = Vec::new();
    for doc_id in doc_ids {
        let mut stmt = conn.prepare("SELECT id FROM doc_chunks WHERE doc_id = ?1")?;
        let rows = stmt.query_map(params![doc_id], |row| row.get::<_, String>(0))?;
        for row in rows {
            all_chunks.push(row?);
        }
        conn.execute("DELETE FROM doc_chunks WHERE doc_id = ?1", params![doc_id])?;
        conn.execute("DELETE FROM doc_segments WHERE doc_id = ?1", params![doc_id])?;
        conn.execute("DELETE FROM doc_texts WHERE doc_id = ?1", params![doc_id])?;
        conn.execute("DELETE FROM doc_images WHERE doc_id = ?1", params![doc_id])?;
        conn.execute("DELETE FROM doc_process_runs WHERE doc_id = ?1", params![doc_id])?;
        conn.execute("DELETE FROM doc_nodes WHERE id = ?1", params![doc_id])?;
        let doc_dir = crate::paths::docs_dir()?.join(doc_id);
        if doc_dir.exists() {
            let _ = std::fs::remove_dir_all(doc_dir);
        }
    }
    // 孤儿切片清理（文档行已删但切片残留的极端情况）
    {
        let mut stmt = conn.prepare(
            "DELETE FROM doc_chunks WHERE doc_id NOT IN (SELECT id FROM doc_nodes WHERE kind = 'file')",
        )?;
        let _ = stmt.execute(params![])?;
        let mut stmt = conn.prepare(
            "DELETE FROM doc_segments WHERE doc_id NOT IN (SELECT id FROM doc_nodes WHERE kind = 'file')",
        )?;
        let _ = stmt.execute(params![])?;
        let mut stmt = conn.prepare(
            "DELETE FROM doc_texts WHERE doc_id NOT IN (SELECT id FROM doc_nodes WHERE kind = 'file')",
        )?;
        let _ = stmt.execute(params![])?;
    }
    vectors.delete_chunks(conn, &all_chunks)?;
    fts.delete_chunks(&all_chunks)?;
    Ok(())
}

/// 文档改名后刷新其全部启用切片的全文索引条目并同步 fts_card_hash：
/// doc_name 字段即时更新；卡片输入含旧文档名，指纹失配后旧卡即刻退出索引
/// （补偿任务重刷新卡后再由补齐阶段带回）。向量侧内嵌的旧文档名接受异步延迟——
/// 本地单用户场景下 FTS 先行已覆盖「按文档名提问」的主要路径
fn refresh_docs_fts(
    conn: &Connection,
    fts: &mut FtsIndex,
    doc_ids: &[String],
) -> AppResult<()> {
    let global = ContextualConfig::load(conn);
    let modes = DocModes::load(conn, &global)?;
    let states = load_segment_cards(conn, Some(doc_ids))?;
    let segments: Vec<SegmentCardState> = states.into_values().flatten().collect();
    let docs = segments_fts_docs(conn, &segments, &modes)?;
    if !docs.is_empty() {
        fts.upsert_chunks(&docs)?;
    }
    sync_fts_card_hashes(conn, &segments, &modes)?;
    Ok(())
}

fn insert_doc_node(conn: &Connection, node: &Value) -> AppResult<()> {
    let created_at = node
        .get("createdAt")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    conn.execute(
        "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name,
           parent_id = excluded.parent_id, status = excluded.status,
           created_at = excluded.created_at, data = excluded.data",
        params![
            node_id(node),
            node_kind(node),
            node.get("name").and_then(|v| v.as_str()).unwrap_or(""),
            node.get("parentId").and_then(|v| v.as_str()).unwrap_or("root"),
            node.get("status").and_then(|v| v.as_str()),
            created_at,
            serde_json::to_string(node)?,
        ],
    )?;
    Ok(())
}

fn update_doc_status(
    conn: &Connection,
    doc_id: &str,
    status: &str,
    chunk_count: Option<usize>,
) -> AppResult<()> {
    let data: String = conn
        .query_row("SELECT data FROM doc_nodes WHERE id = ?1", params![doc_id], |row| {
            row.get::<_, String>(0)
        })
        .map_err(|_| AppError::msg(format!("文档节点不存在：{doc_id}")))?;
    let mut node: Value = serde_json::from_str(&data)?;
    node["status"] = json!(status);
    match chunk_count {
        Some(count) => node["chunkCount"] = json!(count),
        None => {
            if let Some(map) = node.as_object_mut() {
                map.remove("chunkCount");
            }
        }
    }
    conn.execute(
        "UPDATE doc_nodes SET status = ?2, data = ?3 WHERE id = ?1",
        params![doc_id, status, serde_json::to_string(&node)?],
    )?;
    Ok(())
}

/* ============ 文档处理步骤（导入 / 重新处理共用的步骤条模型） ============ */

/// 文档处理步骤 id（与前端步骤条节点一一对应，顺序即执行顺序）
pub const STEP_PREPARE: &str = "prepare";
pub const STEP_EXTRACT: &str = "extract";
pub const STEP_CHUNK: &str = "chunk";
pub const STEP_INDEX: &str = "index";
pub const STEP_EMBED: &str = "embed";
pub const STEP_FINISH: &str = "finish";

/// 全部步骤（按执行顺序）
pub const PROCESS_STEPS: [&str; 6] =
    [STEP_PREPARE, STEP_EXTRACT, STEP_CHUNK, STEP_INDEX, STEP_EMBED, STEP_FINISH];

/// 步骤序号（-1 = 非法步骤）
pub fn step_index(step: &str) -> i32 {
    PROCESS_STEPS.iter().position(|s| *s == step).map(|i| i as i32).unwrap_or(-1)
}

/// 某步骤之后的步骤（用于「前面节点重跑 → 后续节点收敛为待执行」）
pub fn steps_after(step: &str) -> &'static [&'static str] {
    match step_index(step) {
        0 => &PROCESS_STEPS[1..],
        1 => &PROCESS_STEPS[2..],
        2 => &PROCESS_STEPS[3..],
        3 => &PROCESS_STEPS[4..],
        4 => &PROCESS_STEPS[5..],
        _ => &[],
    }
}

/// 切片策略解析出的参数（父分段 / 子分片上限 + 绑定的 embedding 模型）
type ChunkPolicyConfig = (usize, usize, Option<(String, Value, Value, usize)>);

/// 单个文档向量化产物（model_id, [(chunk_id, vector)]）
/// 单个已向量化的子切片（含嵌入时携带的卡片 hash，落库时回写 embed_card_hash）
#[derive(Debug, Clone)]
pub struct EmbeddedChunk {
    pub chunk_id: String,
    pub vector: Vec<f32>,
    /// 嵌入时携带的卡片 hash（None = 旧口径「标题 + 正文」）
    pub card_hash: Option<String>,
}

/// 一篇文档的向量化结果：(embedding 模型 id, 各子切片向量)
#[derive(Debug, Clone)]
pub struct DocEmbeddings {
    pub model_id: String,
    pub chunks: Vec<EmbeddedChunk>,
}

/// 待向量化的条目（embed_doc 与索引补齐共用）
#[derive(Debug, Clone)]
pub(crate) struct EmbedItem {
    pub chunk_id: String,
    pub text: String,
    /// 嵌入文本携带的卡片 hash（None = 旧口径）
    pub card_hash: Option<String>,
}

/// 处理步骤事件（经 Tauri Channel 逐帧推给前端步骤条）。
/// 一个事件 = 一个节点的状态变化；`doc_status` / `chunk_count` 仅在 finish 步骤携带，
/// 前端据它更新文档卡片状态与切片数。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessStepEvent {
    pub doc_id: String,
    pub step: String,
    /// "running" | "done" | "failed" | "skipped"
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chunk_count: Option<usize>,
    /// 仅首次导入的 prepare 步骤携带：文档节点记录（卡片在导入开始即出现）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc_node: Option<Value>,
}

/// 步骤事件构造器（命令层推 Channel 用）
pub fn step_event(doc_id: &str, step: &str, status: &str, detail: Option<String>) -> ProcessStepEvent {
    ProcessStepEvent {
        doc_id: doc_id.to_string(),
        step: step.to_string(),
        status: status.to_string(),
        detail,
        doc_status: None,
        chunk_count: None,
        doc_node: None,
    }
}

/// 带最终状态的 finish 事件
pub fn finish_event(
    doc_id: &str,
    ok: bool,
    detail: String,
    doc_status: &str,
    chunk_count: Option<usize>,
) -> ProcessStepEvent {
    ProcessStepEvent {
        doc_id: doc_id.to_string(),
        step: STEP_FINISH.to_string(),
        status: if ok { "done" } else { "failed" }.to_string(),
        detail: Some(detail),
        doc_status: Some(doc_status.to_string()),
        chunk_count,
        doc_node: None,
    }
}

/* ============ 处理运行记录持久化（doc_process_runs） ============ */

/// 单步执行记录（存于运行行 data JSON 的 steps 数组；时间均为毫秒时间戳）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStepRecord {
    pub step: String,
    /// "running" | "done" | "failed" | "skipped"
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
}

/// 一轮处理运行（导入 / 重新处理各计一轮）；kb_process_history 按时间倒序返回
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessRun {
    pub id: String,
    pub doc_id: String,
    /// "import" | "reprocess"
    pub kind: String,
    /// 本轮起点步骤（重跑时前面步骤不再执行）
    pub from_step: String,
    /// "running" | "success" | "failed"
    pub status: String,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
    pub steps: Vec<RunStepRecord>,
}

/// 每文档保留的最近运行轮数（新一轮登记时截断更早的）
const RUNS_KEPT_PER_DOC: i64 = 20;

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 一轮运行的步骤记录器：状态迁移即整行回写 doc_process_runs（data JSON 含全部步骤）。
/// - running 的中间进度事件（如视觉转写逐页推进）只更新内存 detail、不落库；
/// - finish 步骤事件收口整轮（done → success / failed）；
/// - `fail_open` 供管线错误传播路径收口：进行中的步骤与整轮置失败（幂等）。
/// 内部用 parking_lot 原语（RefCell / Cell 非 Sync，会让持有它的 async future 失去 Send）。
pub struct RunRecorder<'a> {
    db: &'a parking_lot::Mutex<Connection>,
    run: parking_lot::Mutex<ProcessRun>,
    closed: std::sync::atomic::AtomicBool,
}

impl<'a> RunRecorder<'a> {
    /// 登记新一轮（插入 running 行 + 保留最近 RUNS_KEPT_PER_DOC 轮）。
    /// 落库失败不阻断处理（记录是旁路观测，管线正确性不依赖它）。
    pub fn start(
        db: &'a parking_lot::Mutex<Connection>,
        doc_id: &str,
        kind: &str,
        from_step: &str,
    ) -> Self {
        let started_at = now_millis();
        // 进程内序号防同毫秒 id 冲突（跨进程场景启动清扫已收口旧行，不会并存）
        static RUN_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let seq = RUN_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let run = ProcessRun {
            // doc_id 参与 id：同文档同毫秒也只可能有一轮（processing_set 互斥）
            id: format!("run-{started_at}-{seq}-{doc_id}"),
            doc_id: doc_id.to_string(),
            kind: kind.to_string(),
            from_step: from_step.to_string(),
            status: "running".to_string(),
            started_at,
            ended_at: None,
            steps: Vec::new(),
        };
        let conn = db.lock();
        let _ = conn.execute(
            "INSERT OR REPLACE INTO doc_process_runs
               (id, doc_id, kind, from_step, status, started_at, ended_at, data)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                run.id,
                run.doc_id,
                run.kind,
                run.from_step,
                run.status,
                run.started_at,
                run.ended_at,
                serde_json::to_string(&run).unwrap_or_default()
            ],
        );
        let _ = conn.execute(
            "DELETE FROM doc_process_runs WHERE doc_id = ?1 AND id NOT IN (
               SELECT id FROM doc_process_runs WHERE doc_id = ?1
               ORDER BY started_at DESC, rowid DESC LIMIT ?2
             )",
            params![doc_id, RUNS_KEPT_PER_DOC],
        );
        drop(conn);
        Self {
            db,
            run: parking_lot::Mutex::new(run),
            closed: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// 记录一次步骤状态迁移（在事件推给前端后调用）
    pub fn step(&self, step: &str, status: &str, detail: Option<&str>) {
        {
            let mut run = self.run.lock();
            let now = now_millis();
            if !run.steps.iter().any(|s| s.step == step) {
                // 按管线顺序插入：chunk 回退重提取等场景下，事件到达顺序可能乱序
                let index = step_index(step);
                let insert_at = run
                    .steps
                    .iter()
                    .position(|s| step_index(&s.step) > index)
                    .unwrap_or(run.steps.len());
                run.steps.insert(
                    insert_at,
                    RunStepRecord {
                        step: step.to_string(),
                        status: "pending".to_string(),
                        detail: None,
                        started_at: None,
                        ended_at: None,
                        duration_ms: None,
                    },
                );
            }
            let Some(entry) = run.steps.iter_mut().find(|s| s.step == step) else {
                return;
            };
            if status == "running" {
                if entry.started_at.is_some() {
                    // 中间进度：只刷新内存 detail（终态事件会带最终说明），不落库避免逐页写
                    if detail.is_some() {
                        entry.detail = detail.map(str::to_string);
                    }
                    return;
                }
                entry.status = "running".to_string();
                entry.started_at = Some(now);
                entry.detail = detail.map(str::to_string);
            } else {
                entry.status = status.to_string();
                entry.ended_at = Some(now);
                entry.duration_ms = entry.started_at.map(|started| now - started);
                if detail.is_some() {
                    entry.detail = detail.map(str::to_string);
                }
                if step == STEP_FINISH {
                    run.status = if status == "done" { "success" } else { "failed" }.to_string();
                    run.ended_at = Some(now);
                    self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
                }
            }
        }
        self.flush();
    }

    /// 管线异常退出收口：进行中的步骤与整轮置失败（finish 已收口时幂等跳过）
    pub fn fail_open(&self, message: &str) {
        if self.closed.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        {
            let mut run = self.run.lock();
            for entry in run.steps.iter_mut() {
                if entry.status == "running" {
                    entry.status = "failed".to_string();
                    entry.detail = Some(message.to_string());
                    // 中断时刻未知：不伪造 ended_at / duration（前端显示「—」）
                }
            }
            if !run.steps.iter().any(|s| s.step == STEP_FINISH) {
                run.steps.push(RunStepRecord {
                    step: STEP_FINISH.to_string(),
                    status: "failed".to_string(),
                    detail: Some(message.to_string()),
                    started_at: None,
                    ended_at: None,
                    duration_ms: None,
                });
            }
            run.status = "failed".to_string();
            self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        self.flush();
    }

    fn flush(&self) {
        let run = self.run.lock();
        let Ok(data) = serde_json::to_string(&*run) else {
            return;
        };
        // 旁路观测绝不允许阻塞管线：这里用限时 try_lock 而非硬锁——
        // 调用方若持 db 锁再入（parking_lot 不可重入），硬锁会自死锁并攥住全局锁冻结应用；
        // 超时视为异常竞争，跳过本次落库（内存态仍正确，下一次 flush / 启动清扫兜底收口）。
        let Some(conn) = self.db.try_lock_for(std::time::Duration::from_secs(2)) else {
            eprintln!("[sanctum] 运行记录落库跳过：db 锁 2s 内不可得（疑似持锁再入或重竞争）");
            return;
        };
        let _ = conn.execute(
            "UPDATE doc_process_runs SET status = ?2, ended_at = ?3, data = ?4 WHERE id = ?1",
            params![run.id, run.status, run.ended_at, data],
        );
    }
}

/// 某文档的运行历史（时间倒序；「处理进度」弹窗数据源）
pub fn load_process_runs(conn: &Connection, doc_id: &str) -> AppResult<Vec<ProcessRun>> {
    crate::db::read_json_list::<ProcessRun>(
        conn,
        "SELECT data FROM doc_process_runs WHERE doc_id = ?1 ORDER BY started_at DESC, rowid DESC",
        params![doc_id],
    )
}

/// 启动收口：上个进程遗留的 running 行都是退出 / 崩溃断尾（此刻尚无处理任务在跑），
/// 进行中的步骤与整轮标记为失败（中断时刻未知，不伪造 ended_at / duration）。
pub fn sweep_stale_runs(conn: &Connection) -> AppResult<()> {
    let rows: Vec<String> = {
        let mut stmt =
            conn.prepare("SELECT data FROM doc_process_runs WHERE status = 'running'")?;
        let mapped = stmt.query_map([], |row| row.get::<_, String>(0))?;
        mapped.filter_map(Result::ok).collect()
    };
    for text in rows {
        let Ok(mut run) = serde_json::from_str::<ProcessRun>(&text) else {
            continue;
        };
        for entry in run.steps.iter_mut() {
            if entry.status == "running" {
                entry.status = "failed".to_string();
                entry.detail = Some("应用退出，处理中断".to_string());
            }
        }
        run.status = "failed".to_string();
        conn.execute(
            "UPDATE doc_process_runs SET status = ?2, data = ?3 WHERE id = ?1",
            params![run.id, run.status, serde_json::to_string(&run)?],
        )?;
    }
    // 文档节点同样收口：进程中途退出（崩溃 / 断电 / 管线任务 panic）会留下
    // 永远「处理中」的卡片——置 failed 让用户可以重新处理或删除
    let stale_docs: Vec<(String, String)> = {
        let mut stmt = conn
            .prepare("SELECT id, data FROM doc_nodes WHERE kind = 'file' AND status = 'processing'")?;
        let mapped = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        mapped.filter_map(Result::ok).collect()
    };
    for (id, data) in stale_docs {
        let Ok(mut node) = serde_json::from_str::<Value>(&data) else {
            continue;
        };
        node["status"] = json!("failed");
        conn.execute(
            "UPDATE doc_nodes SET status = ?2, data = ?3 WHERE id = ?1",
            params![id, "failed", serde_json::to_string(&node)?],
        )?;
    }
    Ok(())
}

/// 启动孤儿清扫（图片处理阶段 5）：`doc_nodes` 已不存在的 `doc_images` 行
/// （文档删除断尾、仅数据库快照恢复后的残留）连同其图片文件一并清理。
/// 只触碰孤儿行记录的已知路径，不扫描其他文档目录；文件缺失 / 路径异常
/// 静默跳过（行是渲染事实源，文件缺失本就按占位降级）。
pub fn sweep_orphan_doc_images(conn: &Connection) -> AppResult<()> {
    let orphans: Vec<(String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT i.doc_id, i.path FROM doc_images i
             WHERE NOT EXISTS (SELECT 1 FROM doc_nodes n WHERE n.id = i.doc_id)",
        )?;
        let mapped = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        mapped.filter_map(Result::ok).collect()
    };
    if orphans.is_empty() {
        return Ok(());
    }
    conn.execute(
        "DELETE FROM doc_images
         WHERE NOT EXISTS (SELECT 1 FROM doc_nodes n WHERE n.id = doc_images.doc_id)",
        [],
    )?;
    let docs_root = crate::paths::docs_dir().ok();
    let mut touched: HashSet<&str> = HashSet::new();
    for (doc_id, rel_path) in &orphans {
        // 路径按与取图相同的越界校验解析；文档目录缺失 / 文件已不在都跳过
        if let Ok(path) = crate::paths::resolve_doc_image_path(doc_id, rel_path) {
            let _ = std::fs::remove_file(path);
        }
        touched.insert(doc_id.as_str());
    }
    // 图片目录已空（恰为这些孤儿行）：顺手移除空目录，保留文档原件副本目录
    if let Some(root) = docs_root {
        for doc_id in touched {
            let dir = root.join(doc_id).join("images");
            if std::fs::read_dir(&dir).is_ok_and(|mut entries| entries.next().is_none()) {
                let _ = std::fs::remove_dir(&dir);
            }
        }
    }
    Ok(())
}

/* ============ 文档处理管线（导入 / 重新处理 / 从任意步骤重跑共用） ============ */

/// 单个文档的处理任务：原件定位、切片策略参数与 embedding 配置
#[derive(Debug, Clone)]
pub struct DocJob {
    pub doc_id: String,
    pub kind: ingest::DocKind,
    /// 源文件路径（首次导入 = 用户选择路径；重新处理 = 已有副本路径）
    pub source_path: std::path::PathBuf,
    /// 副本落盘路径（首次导入时复制；重新处理与源相同）
    pub copy_path: std::path::PathBuf,
    /// 首次导入需要保存副本；重新处理直接解析已有副本
    pub store_copy: bool,
    pub parent_max: usize,
    pub child_max: usize,
    /// (model_id, provider, model, max_batch)——切片策略绑定的 embedding 模型
    pub embedding: Option<(String, Value, Value, usize)>,
}

/// 摄入任务的单个文件条目（阶段一产出 → 阶段二至五消费）
#[allow(dead_code)] // name / size / parent_id / chunk_policy_id 供后续任务日志与重试使用
pub struct ImportItem {
    pub doc_id: String,
    pub name: String,
    pub kind: ingest::DocKind,
    pub source_path: std::path::PathBuf,
    pub copy_path: std::path::PathBuf,
    pub size: i64,
    pub parent_id: String,
    pub chunk_policy_id: String,
}

/// 摄入任务上下文
pub struct ImportJob {
    pub items: Vec<ImportItem>,
    pub parent_max: usize,
    pub child_max: usize,
    pub embedding: Option<(String, Value, Value, usize)>,
}

/// 读取切片策略与 embedding 配置（公共解析；策略不存在时给明确错误）
fn load_chunk_policy(
    conn: &Connection,
    chunk_policy_id: &str,
) -> AppResult<ChunkPolicyConfig> {
    let policy: Value = crate::db::read_json(
        conn,
        "SELECT data FROM kb_chunk_policies WHERE id = ?1",
        params![chunk_policy_id],
    )?
    .ok_or_else(|| {
        AppError::msg("切片策略不存在，请先在设置 → 知识大脑 → 切片策略中创建")
    })?;
    let parent_max =
        policy.get("parentMaxTokens").and_then(|v| v.as_u64()).unwrap_or(1024) as usize;
    let child_max = policy.get("childMaxTokens").and_then(|v| v.as_u64()).unwrap_or(256) as usize;
    let providers: Vec<Value> =
        crate::db::read_json_list(conn, "SELECT data FROM providers ORDER BY position", params![])?;
    let embedding = resolve_policy_embedding(&policy, &providers);
    Ok((parent_max, child_max, embedding))
}

/// 切片策略 data → embedding 模型 (model_id, provider, model, max_batch)；
/// 策略未绑定 / 模型不存在或已停用返回 None
fn resolve_policy_embedding(policy: &Value, providers: &[Value]) -> Option<(String, Value, Value, usize)> {
    let embedding_model_id = policy
        .get("embeddingModelId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    embedding_model_id.and_then(|id| {
        find_model(providers, id, true, Some("embedding")).map(|(provider, model)| {
            let max_batch = model
                .get("maxBatch")
                .and_then(|v| v.as_u64())
                .map(|v| v as usize)
                .unwrap_or(64)
                .clamp(1, 128);
            (id.to_string(), provider.clone(), model.clone(), max_batch)
        })
    })
}

/// 文档绑定的 embedding 模型（doc_nodes.data.chunkPolicyId → 切片策略 → 模型）。
/// 索引补齐按文档解析；文档无节点 / 策略已删 / 模型未配置返回 None（只补 FTS）
pub(crate) fn doc_embedding_model(
    conn: &Connection,
    doc_id: &str,
) -> AppResult<Option<(String, Value, Value, usize)>> {
    let Some(node) = crate::db::read_json::<Value>(
        conn,
        "SELECT data FROM doc_nodes WHERE id = ?1",
        params![doc_id],
    )? else {
        return Ok(None);
    };
    let policy_id = node.get("chunkPolicyId").and_then(|v| v.as_str()).unwrap_or("");
    let Some(policy) = crate::db::read_json::<Value>(
        conn,
        "SELECT data FROM kb_chunk_policies WHERE id = ?1",
        params![policy_id],
    )? else {
        return Ok(None);
    };
    let providers: Vec<Value> =
        crate::db::read_json_list(conn, "SELECT data FROM providers ORDER BY position", params![])?;
    Ok(resolve_policy_embedding(&policy, &providers))
}

/// 全部「绑定了可解析 embedding 模型」的文档 id（成本预演用：只有这些文档的
/// 子切片会真正重嵌）。口径与 [`doc_embedding_model`] 一致（策略 + 模型启用）
pub fn docs_with_embedding_model(conn: &Connection) -> AppResult<HashSet<String>> {
    let providers: Vec<Value> =
        crate::db::read_json_list(conn, "SELECT data FROM providers ORDER BY position", params![])?;
    let policies: Vec<Value> =
        crate::db::read_json_list(conn, "SELECT data FROM kb_chunk_policies", params![])?;
    let resolvable: HashSet<&str> = policies
        .iter()
        .filter(|policy| resolve_policy_embedding(policy, &providers).is_some())
        .filter_map(|policy| policy.get("id").and_then(Value::as_str))
        .collect();
    if resolvable.is_empty() {
        return Ok(HashSet::new());
    }
    let nodes: Vec<Value> =
        crate::db::read_json_list(conn, "SELECT data FROM doc_nodes", params![])?;
    Ok(nodes
        .iter()
        .filter(|node| node.get("kind").and_then(Value::as_str) == Some("file"))
        .filter(|node| {
            node.get("chunkPolicyId")
                .and_then(Value::as_str)
                .map(|policy_id| resolvable.contains(policy_id))
                .unwrap_or(false)
        })
        .filter_map(|node| node.get("id").and_then(Value::as_str).map(String::from))
        .collect())
}

/// 阶段一（锁库）：读切片策略与 embedding 配置，插入 processing 文档节点。
/// 文档卡片在处理开始时就可见（status=processing），不必等处理完成才出现。
pub fn import_prepare(
    conn: &Connection,
    paths: &[String],
    parent_id: &str,
    chunk_policy_id: &str,
) -> AppResult<ImportJob> {
    let (parent_max, child_max, embedding) = load_chunk_policy(conn, chunk_policy_id)?;
    let docs_dir = crate::paths::docs_dir()?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;

    let mut items = Vec::new();
    for (index, raw_path) in paths.iter().enumerate() {
        let path = std::path::PathBuf::from(raw_path);
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| format!("文档-{index}"));
        let kind = ingest::detect_doc_type(&name);
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) as i64;
        let doc_id = format!("doc-{}-{}", now_ms, index + 1);
        let copy_path = docs_dir.join(&doc_id).join(&name);
        let doc = json!({
            "kind": "file",
            "id": doc_id,
            "name": name,
            "type": kind_label(kind),
            "size": size,
            "parentId": parent_id,
            "chunkPolicyId": chunk_policy_id,
            "status": "processing",
            "createdAt": now_ms + index as i64,
        });
        insert_doc_node(conn, &doc)?;
        items.push(ImportItem {
            doc_id,
            name,
            kind,
            source_path: path,
            copy_path,
            size,
            parent_id: parent_id.to_string(),
            chunk_policy_id: chunk_policy_id.to_string(),
        });
    }
    Ok(ImportJob { items, parent_max, child_max, embedding })
}

/// 导入任务中的某个文档 → 单文档处理任务
pub fn doc_job_for_import(job: &ImportJob, item_index: usize) -> DocJob {
    let item = &job.items[item_index];
    DocJob {
        doc_id: item.doc_id.clone(),
        kind: item.kind,
        source_path: item.source_path.clone(),
        copy_path: item.copy_path.clone(),
        store_copy: true,
        parent_max: job.parent_max,
        child_max: job.child_max,
        embedding: job.embedding.clone(),
    }
}

/// 重新处理已导入文档：按现有文档节点重建任务并把节点置为 processing。
/// 原件副本（data/docs/<doc_id>/）缺失时返回明确错误，提示重新导入。
pub fn reprocess_prepare(conn: &Connection, doc_id: &str) -> AppResult<DocJob> {
    let data: String = conn
        .query_row(
            "SELECT data FROM doc_nodes WHERE id = ?1 AND kind = 'file'",
            params![doc_id],
            |row| row.get(0),
        )
        .map_err(|_| AppError::msg("文档不存在（可能已被删除）"))?;
    let node: Value = serde_json::from_str(&data)?;
    let name = node.get("name").and_then(Value::as_str).unwrap_or("").to_string();
    let policy_id = node.get("chunkPolicyId").and_then(Value::as_str).unwrap_or("").to_string();
    let (parent_max, child_max, embedding) = load_chunk_policy(conn, &policy_id)
        .map_err(|_| AppError::msg("原切片策略已删除，无法重新处理；请重新导入文档并绑定切片策略"))?;

    // 原件副本：data/docs/<doc_id>/<name>（导入时保存的副本；兼容旧数据取目录内首个文件）
    let dir = crate::paths::docs_dir()?.join(doc_id);
    let preferred = dir.join(&name);
    let copy_path = if preferred.is_file() {
        preferred
    } else {
        std::fs::read_dir(&dir)
            .ok()
            .and_then(|entries| entries.flatten().map(|e| e.path()).find(|p| p.is_file()))
            .ok_or_else(|| AppError::msg("原始文档副本缺失，无法重新处理；请重新导入该文档"))?
    };
    let copy_name = copy_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| name.clone());
    update_doc_status(conn, doc_id, "processing", None)?;
    Ok(DocJob {
        doc_id: doc_id.to_string(),
        kind: ingest::detect_doc_type(&copy_name),
        source_path: copy_path.clone(),
        copy_path,
        store_copy: false,
        parent_max,
        child_max,
        embedding,
    })
}

/// 阶段二（无锁，纯计算）：副本落盘（首次导入）+ 正文提取。
/// 提取文本由调用方持久化到 doc_texts（供从切片 / 索引步骤重跑复用）。
pub fn extract_doc_text(job: &DocJob) -> Result<String, String> {
    if job.store_copy {
        if let Some(parent) = job.copy_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建文档目录失败：{e}"))?;
        }
        std::fs::copy(&job.source_path, &job.copy_path)
            .map_err(|e| format!("保存文件副本失败：{e}"))?;
    }
    let text = ingest::extract_text(&job.source_path, job.kind).map_err(|e| e.to_string())?;
    if text.trim().is_empty() {
        return Err("未从文件中提取到文本内容".to_string());
    }
    Ok(text)
}

/* ============ 视觉转写（A-02） ============ */

/// 文档图片处理配置（kv `fangcun-doc-models` 的扩展字段，图片处理阶段 0）。
/// 与 llmModelId / vlmModelId / ocrModelId 同存一个 JSON：后端按缺字段取默认、
/// 字段类型不符取默认、越界 clamp；前端 DocModelSettings / DEFAULT_DOC_MODELS
/// 同步维护同一组默认值。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocImageConfig {
    /// 图片解读开关：关闭后不抽取文档内嵌图片；不影响扫描 PDF / 纯图片整页转写
    pub image_enabled: bool,
    /// 每文档最多抽取 / 落盘的图片数（clamp 1..=200；超出不抽取）
    pub image_max_per_doc: i64,
    /// 图片最小边长 px（clamp 32..=1024；小于该值的视为图标 / 印章跳过）
    pub image_min_side: i64,
}

impl Default for DocImageConfig {
    fn default() -> Self {
        Self {
            image_enabled: true,
            image_max_per_doc: 40,
            image_min_side: 120,
        }
    }
}

impl DocImageConfig {
    /// 从 kv 读取（缺键 / JSON 损坏 → 全默认；缺字段 / 类型不符 → 该字段默认；
    /// 数值越界 → clamp 到合法区间）
    pub fn load(conn: &Connection) -> AppResult<Self> {
        let raw = crate::db::kv_get(conn, "fangcun-doc-models")?;
        Ok(Self::parse(raw.as_deref()))
    }

    /// 纯解析（可单测）：raw 为 kv 里的 JSON 文本（可能缺失 / 损坏 / 含旧字段）
    pub fn parse(raw: Option<&str>) -> Self {
        let value = raw.and_then(|text| serde_json::from_str::<Value>(text).ok());
        let field_bool = |key: &str, default: bool| -> bool {
            value
                .as_ref()
                .and_then(|v| v.get(key))
                .and_then(Value::as_bool)
                .unwrap_or(default)
        };
        let field_i64 = |key: &str, default: i64, min: i64, max: i64| -> i64 {
            value
                .as_ref()
                .and_then(|v| v.get(key))
                .and_then(Value::as_i64)
                .unwrap_or(default)
                .clamp(min, max)
        };
        let default = Self::default();
        Self {
            image_enabled: field_bool("imageEnabled", default.image_enabled),
            image_max_per_doc: field_i64("imageMaxPerDoc", default.image_max_per_doc, 1, 200),
            image_min_side: field_i64("imageMinSide", default.image_min_side, 32, 1024),
        }
    }
}

/// 已解析出的视觉模型（provider + model 原文 Value，供 net::vision_transcribe）
#[derive(Debug, Clone)]
pub struct VisionPlan {
    pub provider: Value,
    pub model: Value,
    /// "vlm"（图片理解，Markdown 结构转写）| "ocr"（逐字文字识别）
    pub kind: &'static str,
}

impl VisionPlan {
    pub fn provider_name(&self) -> &str {
        self.provider
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("未知供应商")
    }

    pub fn model_id(&self) -> &str {
        self.model.get("modelId").and_then(Value::as_str).unwrap_or("")
    }

    /// 错误 / 步骤展示用：「供应商 · 模型」
    pub fn label(&self) -> String {
        let provider = self.provider_name();
        let model = self.model_id();
        if model.is_empty() {
            provider.to_string()
        } else {
            format!("{provider} · {model}")
        }
    }
}

/// 视觉调用失败文案：HTTP 错误已自带「模型：…」时不重复前缀；
/// 网络 / 配置类错误补上实际目标，便于用户判断换的是哪个模型。
pub fn vision_failure(plan: &VisionPlan, message: &str) -> String {
    if message.contains("（模型：") {
        message.to_string()
    } else {
        format!("{}：{message}", plan.label())
    }
}

/// 文档模型的视觉能力解析结果（图片处理阶段 2）：VLM / OCR 各自独立校验，
/// 任一可用即可工作；配置了但不可用的原因进 `issues`（供步骤 detail 展示），
/// 不再因 VLM 失效而整体失败。
#[derive(Debug, Clone, Default)]
pub struct VisionPlans {
    pub vlm: Option<VisionPlan>,
    pub ocr: Option<VisionPlan>,
    /// 已配置但不可用的原因（已删除 / 停用 / 类别不符 / 读取失败）
    pub issues: Vec<String>,
}

impl VisionPlans {
    pub fn any(&self) -> bool {
        self.vlm.is_some() || self.ocr.is_some()
    }

    /// `doc_images.engine` 口径：`vlm=<model>;ocr=<model>`（只记可用模型）
    pub fn engine(&self) -> String {
        let mut parts = Vec::new();
        if let Some(vlm) = &self.vlm {
            parts.push(format!("vlm={}", vlm.model_id()));
        }
        if let Some(ocr) = &self.ocr {
            parts.push(format!("ocr={}", ocr.model_id()));
        }
        parts.join(";")
    }

    /// 步骤进度展示：「OCR→VLM」/「VLM」/「OCR」/「未配置」
    pub fn mode_label(&self) -> &'static str {
        match (self.vlm.is_some(), self.ocr.is_some()) {
            (true, true) => "OCR→VLM",
            (true, false) => "VLM",
            (false, true) => "OCR",
            (false, false) => "未配置",
        }
    }

    /// 扫描 PDF / 独立图片无可用模型时的错误文案（配置失效带具体原因，
    /// 未配置给设置指引）。
    pub fn unavailable_error(&self) -> String {
        if self.issues.is_empty() {
            "图片与扫描 PDF 需要视觉转写：请先在知识库「文档模型」设置 VLM 或 OCR 模型".to_string()
        } else {
            self.issues.join("；")
        }
    }

    /// 内嵌图片无可用模型时的跳过原因（None = 有可用模型）
    pub fn skip_reason(&self) -> Option<String> {
        if self.any() {
            return None;
        }
        if self.issues.is_empty() {
            Some("未配置 VLM / OCR 模型".to_string())
        } else {
            Some(self.issues.join("；"))
        }
    }
}

/// 分别解析 `vlmModelId` / `ocrModelId`：各自用 `find_model(..., Some(kind))`
/// 校验存在、供应商与模型启用、类别匹配。`issues` 只记录「配置了但不可用」，
/// 未配置不算错误（图片仍落盘、status=0）。
pub fn resolve_vision_plans(conn: &Connection) -> Result<VisionPlans, String> {
    let models = crate::db::kv_get(conn, "fangcun-doc-models")
        .map_err(|e| e.to_string())?
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| json!({}));
    let providers = crate::db::read_json_list(
        conn,
        "SELECT data FROM providers ORDER BY position",
        params![],
    )
    .map_err(|e| e.to_string())?;
    let mut plans = VisionPlans::default();
    for (field, kind, label) in [
        ("vlmModelId", "vlm", "视觉（VLM）"),
        ("ocrModelId", "ocr", "OCR"),
    ] {
        let Some(model_id) = models.get(field).and_then(Value::as_str) else {
            continue;
        };
        if model_id.trim().is_empty() {
            continue;
        }
        match find_model(&providers, model_id, true, Some(kind)) {
            Some((provider, model)) => {
                let plan = VisionPlan {
                    provider: provider.clone(),
                    model: model.clone(),
                    kind: if kind == "vlm" { "vlm" } else { "ocr" },
                };
                if kind == "vlm" {
                    plans.vlm = Some(plan);
                } else {
                    plans.ocr = Some(plan);
                }
            }
            None => plans.issues.push(format!(
                "文档模型里配置的{label}模型已删除、停用或类别不符，请在知识库「文档模型」重新选择"
            )),
        }
    }
    Ok(plans)
}

/// 单张图片的视觉解读结果（阶段 2）：`status` 1 成功 / 2 失败；
/// `ocr_text` / `vlm_text` 原样保留（诊断与后续换模型重合并），`text` 是当前采用
/// 的合并结果；`tokens` 按 OCR + VLM 原文估算。
#[derive(Debug, Clone)]
pub struct VisionReading {
    pub status: i64,
    pub ocr_text: Option<String>,
    pub vlm_text: Option<String>,
    pub text: Option<String>,
    pub error: Option<String>,
    pub engine: String,
    pub tokens: i64,
}

impl VisionReading {
    fn failure(message: String, engine: String) -> Self {
        Self {
            status: 2,
            ocr_text: None,
            vlm_text: None,
            text: None,
            error: Some(message),
            engine,
            tokens: 0,
        }
    }

    /// 解读结果 → doc_images 回写结构（不截断；调用方决定单图上限）
    pub fn into_interpretation(self) -> ImageInterpretation {
        ImageInterpretation {
            status: self.status,
            engine: self.engine,
            prompt_version: ingest::IMAGE_PROMPT_VERSION.to_string(),
            ocr_text: self.ocr_text,
            vlm_text: self.vlm_text,
            text: self.text,
            error: self.error,
            tokens: self.tokens,
        }
    }
}

/// 视觉输出规范化：trim 后为空按失败记（与现有扫描页「模型未返回文字内容」同口径）
fn normalized_vision_output(
    output: Option<Result<String, String>>,
) -> Option<Result<String, String>> {
    output.map(|result| match result {
        Ok(text) => {
            let text = text.trim().to_string();
            if text.is_empty() {
                Err("模型未返回文字内容".to_string())
            } else {
                Ok(text)
            }
        }
        Err(error) => Err(error),
    })
}

/// OCR / VLM 输出的合并规则（阶段 2 §3.5.2）：
/// - VLM 成功：`text = vlm_text`，OCR 失败只在 error 留因；
/// - VLM 失败、OCR 成功：`text = ocr_text`，status=1；
/// - 两者都失败：status=2，error 汇总；只配一个时单跑。
pub fn merge_vision_outputs(
    plans: &VisionPlans,
    ocr: Option<Result<String, String>>,
    vlm: Option<Result<String, String>>,
) -> VisionReading {
    let ocr = normalized_vision_output(ocr).filter(|_| plans.ocr.is_some());
    let vlm = normalized_vision_output(vlm).filter(|_| plans.vlm.is_some());
    let ocr_text = ocr.as_ref().and_then(|result| result.as_ref().ok()).cloned();
    let vlm_text = vlm.as_ref().and_then(|result| result.as_ref().ok()).cloned();
    let ocr_error = match (&ocr, &plans.ocr) {
        (Some(Err(error)), Some(plan)) => Some(vision_failure(plan, error)),
        _ => None,
    };
    let vlm_error = match (&vlm, &plans.vlm) {
        (Some(Err(error)), Some(plan)) => Some(vision_failure(plan, error)),
        _ => None,
    };
    let text = vlm_text.clone().or_else(|| ocr_text.clone());
    let status = if text.is_some() { 1 } else { 2 };
    let mut error = match (ocr_error, vlm_error) {
        (None, None) => None,
        (Some(ocr), None) => Some(ocr),
        (None, Some(vlm)) => Some(vlm),
        (Some(ocr), Some(vlm)) => Some(format!("{ocr}；{vlm}")),
    };
    if status == 2 && error.is_none() {
        error = Some("视觉模型未返回文字内容".to_string());
    }
    let mut combined = String::new();
    if let Some(text) = &ocr_text {
        combined.push_str(text);
        combined.push('\n');
    }
    if let Some(text) = &vlm_text {
        combined.push_str(text);
    }
    let tokens = if combined.is_empty() {
        0
    } else {
        ingest::estimate_tokens(&combined) as i64
    };
    VisionReading {
        status,
        ocr_text,
        vlm_text,
        text,
        error,
        engine: plans.engine(),
        tokens,
    }
}

/// 单图视觉调用：双配时先 OCR（`OCR_PROMPT`），把 OCR 文本截断后注入 VLM 提示词，
/// 再跑 VLM；只配一个时各自单跑。网络错误转字符串，合并语义见
/// [`merge_vision_outputs`]。
async fn read_image_with_plans(
    client: &reqwest::Client,
    plans: &VisionPlans,
    mime: &str,
    bytes: &[u8],
    vlm_base_prompt: &str,
) -> VisionReading {
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    let image = [(mime, b64)];
    let ocr = match &plans.ocr {
        Some(plan) => Some(
            crate::net::vision_transcribe(
                client,
                &plan.provider,
                &plan.model,
                ingest::OCR_PROMPT,
                &image,
            )
            .await
            .map_err(|error| error.to_string()),
        ),
        None => None,
    };
    let ocr_reference = ocr
        .as_ref()
        .and_then(|result| result.as_ref().ok())
        .map(String::as_str)
        .unwrap_or("");
    let vlm_prompt = if ocr_reference.trim().is_empty() {
        vlm_base_prompt.to_string()
    } else {
        ingest::wrap_with_ocr_reference(vlm_base_prompt, ocr_reference)
    };
    let vlm = match &plans.vlm {
        Some(plan) => Some(
            crate::net::vision_transcribe(client, &plan.provider, &plan.model, &vlm_prompt, &image)
                .await
                .map_err(|error| error.to_string()),
        ),
        None => None,
    };
    merge_vision_outputs(plans, ocr, vlm)
}

/// 聊天侧视觉（浏览器截图识别 / read_file 读图）只认当前会话模型，不回退
/// 「文档模型」：会话里选什么模型就用什么模型，用户换模型即生效。
/// 会话模型缺失 / 不支持图片输入时返回可直接展示的原因，由调用方决定
/// 降级方式（browser_snapshot 改走网页抓取；read_file 直接报错）。
pub fn session_vision_plan(
    provider: Option<&Value>,
    model: Option<&Value>,
) -> Result<VisionPlan, String> {
    let (Some(provider), Some(model)) = (provider, model) else {
        return Err("当前会话未选择模型，无法识别图片".to_string());
    };
    let model_id = model.get("modelId").and_then(Value::as_str).unwrap_or("");
    if !net::vision_capable(model) {
        return Err(format!(
            "当前会话模型「{}」是文本模型，不支持图片输入",
            if model_id.is_empty() { "未命名" } else { model_id }
        ));
    }
    Ok(VisionPlan {
        provider: provider.clone(),
        model: model.clone(),
        kind: "vlm",
    })
}

/// 常规提取失败后是否值得走视觉转写（图片必走；PDF 提取失败一律尝试——
/// 文本层缺失是解析失败的最常见原因，且视觉路径首步就是 lopdf 结构解析，
/// 对加密 / 损坏文件自会给出准确错误，无整页扫描图也有专门文案兜底）
pub fn needs_visual(job: &DocJob, extract_error: &str) -> bool {
    let _ = extract_error;
    matches!(job.kind, ingest::DocKind::Image | ingest::DocKind::Pdf)
}

/// 视觉转写产物（阶段 2 起携带逐图解读结果供落盘 / 缓存回写）
pub struct VisualTranscription {
    pub text: String,
    /// 参与转写的图片（扫描页 / 独立图片），落盘为 `images/<image_id>` 并挂占位符
    pub pages: Vec<VisualPage>,
}

/// 一张已转写图片：字节 + 解读结果（缓存命中时为继承结果）
#[derive(Debug, Clone)]
pub struct VisualPage {
    pub page_no: Option<usize>,
    pub mime: String,
    pub bytes: Vec<u8>,
    pub reading: VisionReading,
}

/// 视觉缓存条目（`doc_images` 中 status=1 且提示词版本一致的行）
#[derive(Debug, Clone)]
pub struct CachedVisualReading {
    text: String,
    ocr_text: Option<String>,
    vlm_text: Option<String>,
    error: Option<String>,
    engine: String,
    tokens: i64,
}

impl CachedVisualReading {
    fn to_reading(&self) -> VisionReading {
        VisionReading {
            status: 1,
            ocr_text: self.ocr_text.clone(),
            vlm_text: self.vlm_text.clone(),
            text: Some(self.text.clone()),
            error: self.error.clone(),
            engine: self.engine.clone(),
            tokens: self.tokens,
        }
    }
}

/// 读取扫描页 / 独立图片的可用缓存：同文档、status=1、提示词版本一致、文本非空，
/// 以 sha256 为键。失败行不进缓存（重处理会重试）。
pub fn load_visual_cache(
    conn: &Connection,
    doc_id: &str,
) -> AppResult<HashMap<String, CachedVisualReading>> {
    let mut stmt = conn.prepare(
        "SELECT sha256, text, ocr_text, vlm_text, error, engine, tokens
         FROM doc_images
         WHERE doc_id = ?1 AND status = 1 AND prompt_version = ?2
           AND text IS NOT NULL AND TRIM(text) != ''",
    )?;
    let rows = stmt.query_map(params![doc_id, ingest::IMAGE_PROMPT_VERSION], |row| {
        Ok((
            row.get::<_, String>(0)?,
            CachedVisualReading {
                text: row.get(1)?,
                ocr_text: row.get(2)?,
                vlm_text: row.get(3)?,
                error: row.get(4)?,
                engine: row.get(5)?,
                tokens: row.get(6)?,
            },
        ))
    })?;
    let mut cache = HashMap::new();
    for (hash, entry) in rows.flatten() {
        cache.insert(hash, entry);
    }
    Ok(cache)
}

fn mode_suffix(plans: &VisionPlans) -> String {
    format!(" · {}", plans.mode_label())
}

/// 视觉转写主流程：图片单张 / 扫描 PDF 逐页（串行，防打爆端点）。
/// 双配时每图先 OCR 再 VLM（OCR 文本作参考）；命中 `cache`（sha256）时直接继承，
/// 不再调用模型。on_progress 回调用于推进步骤条 detail。
pub async fn transcribe_visual(
    client: &reqwest::Client,
    job: &DocJob,
    plans: &VisionPlans,
    cache: &HashMap<String, CachedVisualReading>,
    on_progress: &mut (dyn FnMut(String) + Send),
) -> Result<VisualTranscription, String> {
    if !plans.any() {
        return Err(plans.unavailable_error());
    }
    if job.kind == ingest::DocKind::Image {
        let (mime, bytes) =
            ingest::read_image_for_vision(&job.source_path).map_err(|e| e.to_string())?;
        let hash = crate::doc::media::sha256_hex(&bytes);
        let reading = match cache.get(&hash) {
            Some(cached) => {
                on_progress("视觉转写中（缓存）…".to_string());
                cached.to_reading()
            }
            None => {
                on_progress(format!("视觉转写中（{}）…", plans.mode_label()));
                read_image_with_plans(client, plans, &mime, &bytes, ingest::VLM_PROMPT).await
            }
        };
        if reading.status != 1 {
            return Err(reading
                .error
                .clone()
                .unwrap_or_else(|| "视觉模型未识别出任何文字内容".to_string()));
        }
        let text = reading.text.clone().unwrap_or_default();
        return Ok(VisualTranscription {
            text,
            pages: vec![VisualPage {
                page_no: None,
                mime,
                bytes,
                reading,
            }],
        });
    }
    // 扫描 PDF：逐页取内嵌 JPEG → 转写 / 缓存 → Markdown 汇总
    let pages = ingest::pdf_page_jpegs(&job.source_path)?;
    let page_count = pages.len();
    let scannable: Vec<(usize, String, Vec<u8>)> = pages
        .into_iter()
        .filter_map(|(number, image)| image.map(|(mime, bytes)| (number, mime, bytes)))
        .collect();
    if scannable.is_empty() {
        return Err(
            "PDF 中没有找到可转写的整页扫描图（内嵌 JPEG）；若为矢量 / 特殊编码 PDF 请转图后导入".to_string(),
        );
    }
    let total = scannable.len();
    let mut results: Vec<(usize, Result<String, String>)> = Vec::with_capacity(total);
    let mut visual_pages: Vec<VisualPage> = Vec::with_capacity(total);
    for (done, (number, mime, bytes)) in scannable.into_iter().enumerate() {
        let hash = crate::doc::media::sha256_hex(&bytes);
        let reading = match cache.get(&hash) {
            Some(cached) => {
                on_progress(format!(
                    "视觉转写 · 第 {}/{total} 页（页 {number} · 缓存）",
                    done + 1
                ));
                cached.to_reading()
            }
            None => {
                on_progress(format!(
                    "视觉转写 · 第 {}/{total} 页（页 {number}{}）",
                    done + 1,
                    mode_suffix(plans)
                ));
                read_image_with_plans(client, plans, &mime, &bytes, ingest::VLM_PROMPT).await
            }
        };
        let result = match (&reading.status, &reading.text, &reading.error) {
            (1, Some(text), _) => Ok(text.clone()),
            (_, _, Some(error)) => Err(error.clone()),
            _ => Err("视觉模型未返回文字内容".to_string()),
        };
        results.push((number, result));
        visual_pages.push(VisualPage {
            page_no: Some(number),
            mime,
            bytes,
            reading,
        });
    }
    if let Some(summary) = ingest::all_pages_failed(&results) {
        return Err(summary);
    }
    let mut md = ingest::pages_to_markdown(&results);
    if page_count >= ingest::VISION_PDF_MAX_PAGES {
        md.push_str(&format!(
            "\n> ［页数上限 {} 页，超出部分未转写］\n",
            ingest::VISION_PDF_MAX_PAGES
        ));
    }
    Ok(VisualTranscription {
        text: md,
        pages: visual_pages,
    })
}

/* ============ 文档图片抽取与落盘（图片处理阶段 1） ============ */

pub use crate::doc::media::MediaFormat;

/// DocKind → 抽取器格式分派（依赖方向：media 不认 DocKind，映射留在 kb 层）。
/// DocLegacy / File / Txt 无图片路径。
pub fn media_format_for(kind: ingest::DocKind) -> Option<MediaFormat> {
    use crate::doc::media::MediaFormat;
    Some(match kind {
        ingest::DocKind::Docx => MediaFormat::Docx,
        ingest::DocKind::Pptx => MediaFormat::Pptx,
        ingest::DocKind::Xlsx => MediaFormat::Xlsx,
        ingest::DocKind::Pdf => MediaFormat::Pdf,
        ingest::DocKind::Md => MediaFormat::Md,
        ingest::DocKind::Html => MediaFormat::Html,
        ingest::DocKind::Image => MediaFormat::Image,
        ingest::DocKind::Txt => MediaFormat::Txt,
        ingest::DocKind::DocLegacy | ingest::DocKind::File => return None,
    })
}

/// DocImageConfig → 抽取参数（单图字节上限沿用送模上限）
pub fn image_extract_options(config: &DocImageConfig) -> crate::doc::media::ExtractOptions {
    crate::doc::media::ExtractOptions {
        min_side: config.image_min_side,
        max_per_doc: config.image_max_per_doc.max(1) as usize,
        max_bytes: ingest::VISION_IMAGE_MAX_BYTES,
        convert_vectors: true,
        page_text_chars: Vec::new(),
    }
}

/// 有文本层 PDF 的页文本字符数（按页组 token 切分）——近整页背景判定用。
/// token 挂在每页正文末尾，token 之间的文本即该页正文（首段还含页标题）。
pub fn pdf_page_text_chars(text: &str) -> Vec<(usize, usize)> {
    let spans = crate::doc::media::find_image_token_spans(text);
    let mut out = Vec::new();
    let mut cursor = 0usize;
    for (index, (start, end, key)) in spans.iter().enumerate() {
        let page = key
            .strip_prefix('p')
            .and_then(|number| number.parse::<usize>().ok())
            .unwrap_or(index + 1);
        let segment = &text[cursor..*start];
        out.push((page, segment.trim().chars().count()));
        cursor = *end;
    }
    out
}

/// 抽取后写入 doc_images 的一行（去重后；文件已落盘）
#[derive(Debug, Clone)]
pub struct ImageRow {
    pub image_id: String,
    pub sha256: String,
    pub mime: String,
    pub byte_size: i64,
    pub width: Option<i64>,
    pub height: Option<i64>,
    /// 文档内首次出现顺序（1 起）
    pub seq: usize,
    pub source_key: String,
    pub page_no: Option<usize>,
    /// 原始说明（docPr / cNvPr / 锚点 / md alt；占位符 alt 由替换阶段合成）
    pub alt_caption: String,
}

/// 抽取跳过记录（key 供复用匹配，reason 供步骤 detail 汇总与正文标注；
/// page_no 供组 token 归属诊断）
#[derive(Debug, Clone)]
pub struct SkippedImageEntry {
    pub key: String,
    #[allow(dead_code)]
    pub page_no: Option<usize>,
    pub reason: String,
    pub annotate: bool,
}

/// 抽取产出：落盘行 + 键表（含同哈希重复键）+ 跳过记录
#[derive(Debug, Default)]
pub struct ImageExtractOutcome {
    pub rows: Vec<ImageRow>,
    /// 源键 → 占位符数据（同哈希多键共享 image_id / seq）
    pub keys: HashMap<String, KeyImage>,
    pub skipped: Vec<SkippedImageEntry>,
}

/// 源键对应的占位符数据（替换阶段按 seq / page_no / caption 合成 alt）
#[derive(Debug, Clone)]
pub struct KeyImage {
    pub image_id: String,
    pub seq: usize,
    pub page_no: Option<usize>,
    pub alt_caption: String,
}

/// 抽取并落盘（spawn_blocking 内调用）：逐张哈希去重 → 原子写文件 → 收集行。
/// 只碰文件系统与字节，不碰 DB / 网络；文件写入失败按跳过记录（不阻断文档）。
pub fn extract_and_store_images(
    job: &DocJob,
    text: &str,
    options: &crate::doc::media::ExtractOptions,
) -> AppResult<ImageExtractOutcome> {
    use crate::doc::media::{ExtractedImage, SkippedImage};
    use std::collections::HashMap as StdHashMap;

    let format = media_format_for(job.kind)
        .ok_or_else(|| AppError::msg("该格式没有图片抽取路径"))?;
    let images_dir = crate::paths::doc_images_dir(&job.doc_id)?;

    struct Collector<'a> {
        outcome: ImageExtractOutcome,
        by_hash: StdHashMap<String, (String, usize)>,
        images_dir: &'a std::path::Path,
    }
    impl crate::doc::media::MediaSink for Collector<'_> {
        fn on_image(&mut self, image: ExtractedImage) {
            let hash = crate::doc::media::sha256_hex(&image.bytes);
            let (image_id, seq) = match self.by_hash.get(&hash) {
                Some((id, seq)) => (id.clone(), *seq),
                None => {
                    let image_id = crate::doc::media::image_id_for(&hash, &image.mime);
                    if let Err(error) =
                        crate::doc::media::write_image_file(self.images_dir, &image_id, &image.bytes)
                    {
                        self.outcome.skipped.push(SkippedImageEntry {
                            key: image.key.clone(),
                            page_no: image.page_no,
                            reason: format!("图片文件写入失败：{error}"),
                            annotate: false,
                        });
                        return;
                    }
                    let seq = self.outcome.rows.len() + 1;
                    self.outcome.rows.push(ImageRow {
                        image_id: image_id.clone(),
                        sha256: hash,
                        mime: image.mime.clone(),
                        byte_size: image.bytes.len() as i64,
                        width: image.width,
                        height: image.height,
                        seq,
                        source_key: image.key.clone(),
                        page_no: image.page_no,
                        alt_caption: image.alt.clone(),
                    });
                    (image_id, seq)
                }
            };
            self.outcome.keys.insert(
                image.key.clone(),
                KeyImage {
                    image_id,
                    seq,
                    page_no: image.page_no,
                    alt_caption: image.alt.clone(),
                },
            );
        }

        fn on_skip(&mut self, skip: SkippedImage) {
            self.outcome.skipped.push(SkippedImageEntry {
                key: skip.key,
                page_no: skip.page_no,
                reason: skip.reason,
                annotate: skip.annotate,
            });
        }
    }

    let mut collector = Collector {
        outcome: ImageExtractOutcome::default(),
        by_hash: StdHashMap::new(),
        images_dir: &images_dir,
    };
    // md/html 循环共享的「已接受计数」（offer_image 内做每文档上限判定）
    let mut accepted = 0usize;
    match format {
        crate::doc::media::MediaFormat::Md | crate::doc::media::MediaFormat::Html => {
            // md/html：按原文 `![alt](src)` span 逐张读取（远程 / data URI 保留原样）；
            // base_dir 取源文件目录（重处理 = 副本目录，兄弟图片缺失按 (doc_id,
            // source_key) 复用——在 build_image_token_values 里对齐现有行）
            let base_dir = job
                .source_path
                .parent()
                .map(std::path::Path::to_path_buf)
                .unwrap_or_else(|| std::path::PathBuf::from("."));
            for span in crate::doc::media::find_md_image_spans(text) {
                crate::doc::media::offer_text_image(
                    &base_dir,
                    &span.src,
                    span.alt,
                    options,
                    &mut accepted,
                    &mut collector,
                );
            }
        }
        _ => {
            crate::doc::media::for_each_media(&job.source_path, format, options, &mut collector)?;
        }
    }
    Ok(collector.outcome)
}

/// 已落库的 doc_images 行（md/html 复用、缓存判定与正文注解用）
#[derive(Debug, Clone)]
pub struct DocImageRow {
    pub id: String,
    pub source_key: String,
    pub mime: String,
    pub seq: usize,
    pub page_no: Option<usize>,
    pub alt: String,
    pub status: i64,
    pub prompt_version: String,
    pub text: Option<String>,
    pub error: Option<String>,
}

impl DocImageRow {
    /// 缓存可继承：成功、提示词版本一致、解读文本非空
    pub fn cache_valid(&self) -> bool {
        self.status == 1
            && self.prompt_version == ingest::IMAGE_PROMPT_VERSION
            && self
                .text
                .as_deref()
                .is_some_and(|text| !text.trim().is_empty())
    }
}

/// 读取文档的图片行（seq 升序）
pub fn load_doc_image_rows(conn: &Connection, doc_id: &str) -> AppResult<Vec<DocImageRow>> {
    let mut stmt = conn.prepare(
        "SELECT id, source_key, mime, seq, page_no, alt, status, prompt_version, text, error
         FROM doc_images
         WHERE doc_id = ?1 ORDER BY seq",
    )?;
    let rows = stmt.query_map(params![doc_id], |row| {
        Ok(DocImageRow {
            id: row.get(0)?,
            source_key: row.get(1)?,
            mime: row.get(2)?,
            seq: row.get::<_, i64>(3)?.max(0) as usize,
            page_no: row.get::<_, Option<i64>>(4)?.map(|n| n.max(0) as usize),
            alt: row.get(5)?,
            status: row.get(6)?,
            prompt_version: row.get(7)?,
            text: row.get(8)?,
            error: row.get(9)?,
        })
    })?;
    Ok(rows.flatten().collect())
}

/// 短事务写入抽取行：按 (doc_id, sha256) upsert（冲突保留既有 status / 解读
/// 文本等缓存字段，只更新位置与来源字段）。stale 清理由 [`cleanup_stale_doc_images`]
/// 在同一锁内随后执行。
pub fn persist_doc_images(conn: &Connection, doc_id: &str, rows: &[ImageRow]) -> AppResult<()> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    for row in rows {
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, width, height, sha256,
                                     seq, source_key, page_no, alt, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, ?13, ?13)
             ON CONFLICT(doc_id, sha256) DO UPDATE SET
               path = excluded.path, mime = excluded.mime, byte_size = excluded.byte_size,
               width = excluded.width, height = excluded.height, seq = excluded.seq,
               source_key = excluded.source_key, page_no = excluded.page_no, alt = excluded.alt,
               updated_at = excluded.updated_at",
            params![
                row.image_id,
                doc_id,
                format!("images/{}", row.image_id),
                row.mime,
                row.byte_size,
                row.width,
                row.height,
                row.sha256,
                row.seq as i64,
                row.source_key,
                row.page_no.map(|n| n as i64),
                row.alt_caption,
                now_ms,
            ],
        )?;
    }
    Ok(())
}

/// 跳过记录是否可复用（md/html 副本目录缺图；与 build_image_token_values
/// 的复用判定同口径：非标注、非超上限）
fn is_reusable_skip(skip: &SkippedImageEntry) -> bool {
    !skip.annotate && !skip.reason.contains("已达每文档图片上限")
}

/// stale 清理的保留集合：本轮新行 + 复用行（按 source_key 与现有行对齐——
/// 抽取成功键与可复用跳过键都会在替换阶段引用现有资源）
pub fn stale_keep_ids(outcome: &ImageExtractOutcome, existing: &[DocImageRow]) -> HashSet<String> {
    let mut keep: HashSet<String> = outcome.rows.iter().map(|row| row.image_id.clone()).collect();
    for row in existing {
        // 同一 source_key 只有内容未变（image_id 相同）才由新集合覆盖保留；
        // 内容变化（哈希变 → 新 image_id）时旧行不再引用，交给 stale 清理。
        let reused = outcome
            .keys
            .get(&row.source_key)
            .is_some_and(|key| key.image_id == row.id)
            || outcome
                .skipped
                .iter()
                .any(|skip| skip.key == row.source_key && is_reusable_skip(skip));
        if reused {
            keep.insert(row.id.clone());
        }
    }
    keep
}

/// stale 清理：删除保留集合之外的 doc_images 行与 images/ 目录里的孤儿文件。
/// 行删除先于文件删除（行是渲染事实源）；文件缺失不影响文本。
pub fn cleanup_stale_doc_images(
    conn: &Connection,
    doc_id: &str,
    keep_ids: &HashSet<String>,
) -> AppResult<()> {
    conn.execute(
        "DELETE FROM doc_images WHERE doc_id = ?1 AND id NOT IN (SELECT value FROM json_each(?2))",
        params![doc_id, serde_json::to_string(keep_ids)?],
    )?;
    // 孤儿文件：images/ 目录内不在保留集合的文件（含已删行的文件与 .part 残片）。
    // 直接拼路径而不经 doc_images_dir：关闭图片解读的文档可能从未有过 images/，
    // 清理不应顺手创建空目录；read_dir 失败（目录缺失）直接跳过。
    if let Ok(root) = crate::paths::docs_dir() {
        if let Ok(entries) = std::fs::read_dir(root.join(doc_id).join("images")) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if !keep_ids.contains(&name) {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
    }
    Ok(())
}

/// 正文图片块旁的注解（阶段 2）：成功解读或失败 / 预算说明
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageAnnotation {
    /// 成功解读（已清洗、按单图上限截断）
    Reading(String),
    /// 失败 / 预算说明（正文写作「图片解读：［…］」）
    Note(String),
}

impl ImageAnnotation {
    pub fn as_line(&self) -> &str {
        match self {
            Self::Reading(text) | Self::Note(text) => text,
        }
    }
}

/// 解读回写结构：`doc_images` 的 status / engine / prompt_version / ocr_text /
/// vlm_text / text / error / tokens；`attempts` 由 SQL 按成功清零、失败 +1 维护。
#[derive(Debug, Clone, Default)]
pub struct ImageInterpretation {
    pub status: i64,
    pub engine: String,
    pub prompt_version: String,
    pub ocr_text: Option<String>,
    pub vlm_text: Option<String>,
    pub text: Option<String>,
    pub error: Option<String>,
    pub tokens: i64,
}

/// 嵌入式图片解读产出：待回写行 + 正文注解 + 步骤汇总计数
#[derive(Debug, Default)]
pub struct ImageInterpretationOutcome {
    pub updates: Vec<(String, ImageInterpretation)>,
    pub annotations: HashMap<String, ImageAnnotation>,
    /// 本轮成功解读的图片数（不含缓存继承）
    pub interpreted: usize,
    /// 本轮失败的图片数
    pub failed: usize,
    /// 命中缓存并写入正文的图片数
    pub cached: usize,
    /// 因每文档解读预算耗尽而未解读的图片数
    pub budget_skipped: usize,
}

/// 单张读写下限（预算剩余低于此值不再发起模型调用；剩余不足时按剩余截断）
const IMAGE_READING_MIN_BUDGET: usize = 16;

/// 按预算取一段解读正文（供单测与编排共用）：
/// 清洗 + 截断到「单图上限」与「剩余预算」的较小值；返回注解与消耗字符数。
fn take_reading_with_budget(text: &str, spent: usize) -> Option<(ImageAnnotation, usize)> {
    let remaining = ingest::DOC_IMAGE_TEXT_BUDGET.saturating_sub(spent);
    if remaining < IMAGE_READING_MIN_BUDGET {
        return None;
    }
    let max = remaining.min(ingest::IMAGE_INTERPRETATION_MAX_CHARS);
    let cleaned = ingest::clean_image_reading(text, max);
    if cleaned.is_empty() {
        return None;
    }
    let consumed = cleaned.chars().count();
    Some((ImageAnnotation::Reading(cleaned), consumed))
}

fn failure_annotation(error: &str) -> ImageAnnotation {
    let text = error.replace(['\n', '\r'], " ");
    let text = ingest::clean_image_reading(&text, 300);
    let text = if text.is_empty() { "未知原因" } else { &text };
    ImageAnnotation::Note(format!("［解读失败：{text}］"))
}

fn budget_annotation() -> ImageAnnotation {
    ImageAnnotation::Note("［已达图片解读预算，未写入解读］".to_string())
}

/// 嵌入式图片解读编排（阶段 2）：按 seq 串行；缓存命中直接继承，status=0/2 或
/// 提示词版本失配在模型可用时重跑；预算按图序累计，耗尽后保留占位符并在首张
/// 未解读图旁留说明。单图失败只影响该图，不返回错误。
pub async fn interpret_doc_images(
    client: &reqwest::Client,
    job: &DocJob,
    plans: &VisionPlans,
    rows: &[DocImageRow],
    on_progress: &mut (dyn FnMut(String) + Send),
) -> ImageInterpretationOutcome {
    let mut outcome = ImageInterpretationOutcome::default();
    let work_total = if plans.any() {
        rows.iter().filter(|row| !row.cache_valid()).count()
    } else {
        0
    };
    let mut work_done = 0usize;
    let mut spent = 0usize;
    let mut budget_noted = false;
    let images_dir = crate::paths::doc_images_dir(&job.doc_id).ok();

    for row in rows {
        // 1) 有效缓存：直接进正文（仍计入总预算）
        if row.cache_valid() {
            let text = row.text.as_deref().unwrap_or("");
            match take_reading_with_budget(text, spent) {
                Some((annotation, consumed)) => {
                    spent += consumed;
                    outcome.cached += 1;
                    outcome.annotations.insert(row.id.clone(), annotation);
                }
                None => {
                    outcome.budget_skipped += 1;
                    if !budget_noted {
                        budget_noted = true;
                        outcome.annotations.insert(row.id.clone(), budget_annotation());
                    }
                }
            }
            continue;
        }
        // 2) 没有可用模型：不调用、不覆盖旧状态；旧失败仍给正文说明
        if !plans.any() {
            if row.status == 2 && row.prompt_version == ingest::IMAGE_PROMPT_VERSION {
                if let Some(error) = &row.error {
                    outcome.annotations.insert(row.id.clone(), failure_annotation(error));
                }
            }
            continue;
        }
        // 3) 预算耗尽：停止新调用，首张留说明
        if spent + IMAGE_READING_MIN_BUDGET > ingest::DOC_IMAGE_TEXT_BUDGET {
            outcome.budget_skipped += 1;
            if !budget_noted {
                budget_noted = true;
                outcome.annotations.insert(row.id.clone(), budget_annotation());
            }
            continue;
        }

        work_done += 1;
        on_progress(format!(
            "图片解读 · {work_done}/{work_total}（图 {}{}）",
            row.seq,
            mode_suffix(plans)
        ));
        let reading = match &images_dir {
            Some(dir) => match tokio::fs::read(dir.join(&row.id)).await {
                Ok(bytes) => {
                    read_image_with_plans(client, plans, &row.mime, &bytes, ingest::IMAGE_VLM_PROMPT)
                        .await
                }
                Err(error) => VisionReading::failure(
                    format!("读取图片文件失败：{error}"),
                    plans.engine(),
                ),
            },
            None => VisionReading::failure("图片目录不可用".to_string(), plans.engine()),
        };
        let mut interpretation = reading.clone().into_interpretation();
        let status = interpretation.status;
        if status == 1 {
            // 单图上限：入库与正文同一口径；ocr_text / vlm_text 保持原文
            interpretation.text = interpretation
                .text
                .map(|text| {
                    ingest::clean_image_reading(&text, ingest::IMAGE_INTERPRETATION_MAX_CHARS)
                })
                .filter(|text| !text.is_empty());
        }
        if status == 1 {
            outcome.interpreted += 1;
            if let Some(text) = interpretation.text.as_deref() {
                match take_reading_with_budget(text, spent) {
                    Some((annotation, consumed)) => {
                        spent += consumed;
                        outcome.annotations.insert(row.id.clone(), annotation);
                    }
                    None => outcome.budget_skipped += 1,
                }
            }
        } else {
            outcome.failed += 1;
            if let Some(error) = &interpretation.error {
                outcome
                    .annotations
                    .insert(row.id.clone(), failure_annotation(error));
            }
        }
        outcome.updates.push((row.id.clone(), interpretation));
    }
    outcome
}

/// 短事务回写解读结果：成功清零失败计数，失败 +1（与上下文卡重试语义一致）。
pub fn persist_doc_image_interpretations(
    conn: &Connection,
    doc_id: &str,
    updates: &[(String, ImageInterpretation)],
) -> AppResult<()> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    for (image_id, update) in updates {
        conn.execute(
            "UPDATE doc_images
             SET status = ?3, engine = ?4, prompt_version = ?5, ocr_text = ?6, vlm_text = ?7,
                 text = ?8, error = ?9, tokens = ?10,
                 attempts = CASE WHEN ?3 = 1 THEN 0 ELSE attempts + 1 END,
                 updated_at = ?11
             WHERE doc_id = ?1 AND id = ?2",
            params![
                doc_id,
                image_id,
                update.status,
                update.engine,
                update.prompt_version,
                update.ocr_text,
                update.vlm_text,
                update.text,
                update.error,
                update.tokens,
                now_ms,
            ],
        )?;
    }
    Ok(())
}

/// 构建替换映射：key → TokenValue。规则：
/// - 抽取成功的键（含同哈希重复键）→ 占位符块（alt = 图 N · 第 P 页 · 说明）+
///   可选「图片解读」行（`annotations` 按 image_id 命中）；
/// - 标注型跳过（格式不支持 / 解码失败）→ 行内说明；
/// - 超上限：首个键给「已达上限」说明，其余静默剥离；
/// - pdf 页组 token `p{n}` / xlsx sheet 组 token `x{n}` → 该组占位符块（按序）+
///   该组标注型跳过的说明块；
/// - md/html 跳过键：现有行 source_key 命中 → 按原行复用（重处理副本目录缺图）。
pub fn build_image_token_values(
    doc_id: &str,
    outcome: &ImageExtractOutcome,
    existing: &[DocImageRow],
    annotations: &HashMap<String, ImageAnnotation>,
) -> HashMap<String, ingest::image_token::TokenValue> {
    use ingest::image_token::TokenValue;
    let block_for = |image_id: &str, seq: usize, page_no: Option<usize>, caption: &str| {
        let alt = ingest::kb_image::kb_image_alt(seq, page_no, caption);
        let reading = annotations.get(image_id).map(ImageAnnotation::as_line);
        ingest::image_token::build_image_block_with_reading(doc_id, image_id, &alt, reading)
    };
    let mut values: HashMap<String, TokenValue> = HashMap::new();
    // 1) 抽取成功的键 → 占位符块
    for (key, entry) in &outcome.keys {
        if let Some(block) = block_for(&entry.image_id, entry.seq, entry.page_no, &entry.alt_caption)
        {
            values.insert(key.clone(), TokenValue::Block(block));
        }
    }
    // 2) pdf 页组 `p{n}` / xlsx sheet 组 `x{n}`：按 page_no 聚合键表中的块
    // （键形如 p3:0 / x2:1；pptx 的 s{n}:rId 与 docx rId / md src 不入组。
    //   xlsx 游离键 x0:{i}（sheet→drawing 映射失败）page_no=None → 归入 0 号组，
    //   挂文档末尾的 x0 组 token（表单图片附录兜底））
    let mut pdf_groups: HashMap<usize, Vec<(usize, String)>> = HashMap::new();
    let mut xlsx_groups: HashMap<usize, Vec<(usize, String)>> = HashMap::new();
    for (key, entry) in &outcome.keys {
        let is_xlsx = key.starts_with('x') && key.contains(':');
        let is_pdf = key.starts_with('p') && key.contains(':');
        if !is_xlsx && !is_pdf {
            continue;
        }
        let page = match entry.page_no {
            Some(page) => page,
            None if is_xlsx => 0, // 游离：x0 附录组
            None => continue,
        };
        let group = if is_xlsx { &mut xlsx_groups } else { &mut pdf_groups };
        if let Some(block) = block_for(&entry.image_id, entry.seq, entry.page_no, &entry.alt_caption)
        {
            group.entry(page).or_default().push((entry.seq, block));
        }
    }
    // 只有标注型跳过（无抽取图）的页 / 表也要产出组值，说明才能进入正文
    for skip in &outcome.skipped {
        if !skip.annotate {
            continue;
        }
        let Some((kind, number)) = parse_group_key(&skip.key) else {
            continue;
        };
        let group = match kind {
            'p' => &mut pdf_groups,
            _ => &mut xlsx_groups,
        };
        group.entry(number).or_default();
    }
    for (page, blocks) in pdf_groups {
        // HashMap 迭代无序：按 seq 排序保证占位符顺序稳定（与文档序一致）
        let mut ordered = blocks;
        ordered.sort_by_key(|(seq, _)| *seq);
        let mut ordered: Vec<String> = ordered.into_iter().map(|(_, block)| block).collect();
        append_group_notes(&mut ordered, &outcome.skipped, &format!("p{page}:"));
        values.insert(format!("p{page}"), TokenValue::Blocks(ordered));
    }
    for (sheet, blocks) in xlsx_groups {
        let mut ordered = blocks;
        ordered.sort_by_key(|(seq, _)| *seq);
        let mut ordered: Vec<String> = ordered.into_iter().map(|(_, block)| block).collect();
        append_group_notes(&mut ordered, &outcome.skipped, &format!("x{sheet}:"));
        values.insert(format!("x{sheet}"), TokenValue::Blocks(ordered));
    }
    // 3) 跳过键处理：标注型 → 说明；超上限 → 首键说明；md/html → source_key 复用
    let mut over_limit_noted = false;
    for skip in &outcome.skipped {
        if skip.annotate {
            values.insert(
                skip.key.clone(),
                TokenValue::Note(format!("［图片未处理：{}］", skip.reason)),
            );
            continue;
        }
        if skip.reason.contains("已达每文档图片上限") {
            if !over_limit_noted {
                over_limit_noted = true;
                values.insert(
                    skip.key.clone(),
                    TokenValue::Note("［已达每文档图片上限，其余图片未抽取］".to_string()),
                );
            }
            continue;
        }
        // md/html 复用：跳过原因多为「本地图片文件不存在」（副本目录缺兄弟图）
        if let Some(row) = existing.iter().find(|row| row.source_key == skip.key) {
            if let Some(block) = block_for(&row.id, row.seq, row.page_no, &row.alt) {
                values.insert(skip.key.clone(), TokenValue::Block(block));
            }
        }
    }
    values
}

/// 组键解析：`p3:0` / `x2:1` → ('p' | 'x', 组号)；docx rId / pptx `s{n}:` /
/// md src 不匹配（返回 None）
fn parse_group_key(key: &str) -> Option<(char, usize)> {
    let (prefix, tail) = key.split_once(':')?;
    let _ = tail;
    let mut chars = prefix.chars();
    let kind = chars.next()?;
    if !matches!(kind, 'p' | 'x') {
        return None;
    }
    // 组号 = 首字符之后的数字（p3:0 → 3）
    let number = chars.as_str().parse::<usize>().ok()?;
    Some((kind, number))
}

/// 组 token 的标注型跳过说明（页 / sheet 组尾部追加，独立块）
fn append_group_notes(
    blocks: &mut Vec<String>,
    skipped: &[SkippedImageEntry],
    key_prefix: &str,
) {
    for skip in skipped {
        if skip.annotate && skip.key.starts_with(key_prefix) {
            blocks.push(format!("［图片未处理：{}］", skip.reason));
        }
    }
}

/// 视觉转写产物落盘（扫描页图 / 独立图片原图）：哈希去重 → 原子写文件 →
/// 收集行与逐图解读（source_key `p{n}` / 空）。spawn_blocking 内调用（只碰文件系统）。
pub fn persist_visual_images(
    job: &DocJob,
    pages: &[VisualPage],
) -> Vec<(ImageRow, VisionReading)> {
    let Ok(images_dir) = crate::paths::doc_images_dir(&job.doc_id) else {
        return Vec::new();
    };
    let mut rows: Vec<(ImageRow, VisionReading)> = Vec::new();
    let mut by_hash: HashMap<String, ()> = HashMap::new();
    for page in pages {
        let hash = crate::doc::media::sha256_hex(&page.bytes);
        if by_hash.contains_key(&hash) {
            continue;
        }
        by_hash.insert(hash.clone(), ());
        // MIME 优先字节嗅探（独立图片可能扩展名与内容不符），回退转写用的 mime
        let mime = crate::doc::media::sniff_mime(&page.bytes).unwrap_or(page.mime.as_str());
        if !crate::doc::media::STORE_MIMES.contains(&mime) {
            continue;
        }
        let image_id = crate::doc::media::image_id_for(&hash, mime);
        if crate::doc::media::write_image_file(&images_dir, &image_id, &page.bytes).is_err() {
            continue;
        }
        let dims = crate::doc::media::image_dimensions(mime, &page.bytes);
        rows.push((
            ImageRow {
                image_id,
                sha256: hash,
                mime: mime.to_string(),
                byte_size: page.bytes.len() as i64,
                width: dims.map(|(w, _)| w),
                height: dims.map(|(_, h)| h),
                seq: rows.len() + 1,
                source_key: page
                    .page_no
                    .map(|number| format!("p{number}"))
                    .unwrap_or_default(),
                page_no: page.page_no,
                alt_caption: String::new(),
            },
            page.reading.clone(),
        ));
    }
    rows
}

/// 扫描 PDF / 独立图片的占位符插入：页图占位符放在「## 第 N 页」页末
/// （下一页标题之前），独立图片占位符放在正文开头。
pub fn insert_visual_placeholders(
    text: &str,
    blocks_per_page: &[(Option<usize>, Vec<String>)],
) -> String {
    if blocks_per_page.is_empty() {
        return text.to_string();
    }
    let push_blocks = |out: &mut String, blocks: &[String]| {
        for block in blocks {
            // 末页文本后可能没有空行（EOF）：补一个空行保证占位符独立成段
            if !out.is_empty() && !out.ends_with("\n\n") {
                out.push('\n');
            }
            out.push_str(block);
            out.push_str("\n\n");
        }
    };
    let per_page: HashMap<usize, Vec<&Vec<String>>> = blocks_per_page
        .iter()
        .filter_map(|(page, blocks)| page.map(|number| (number, blocks)))
        .fold(HashMap::new(), |mut map, (number, blocks)| {
            map.entry(number).or_insert_with(Vec::new).push(blocks);
            map
        });
    let mut out = String::new();
    // 独立图片：占位符在最前
    for (_, blocks) in blocks_per_page.iter().filter(|(page, _)| page.is_none()) {
        push_blocks(&mut out, blocks);
    }
    let mut current_page = 0usize;
    for line in text.lines() {
        if let Some(number) = scan_page_heading(line) {
            // 下一页标题前：先落前页的占位符（页末）
            if let Some(groups) = per_page.get(&current_page) {
                for group in groups {
                    push_blocks(&mut out, group);
                }
            }
            current_page = number;
        }
        out.push_str(line);
        out.push('\n');
    }
    // 末页占位符
    if let Some(groups) = per_page.get(&current_page) {
        for group in groups {
            push_blocks(&mut out, group);
        }
    }
    while out.ends_with("\n\n") {
        out.pop();
    }
    out
}

fn scan_page_heading(line: &str) -> Option<usize> {
    let trimmed = line.trim();
    let rest = trimmed.strip_prefix("## ")?.trim();
    rest.strip_prefix("第 ")
        .and_then(|tail| tail.split_once(" 页"))
        .and_then(|(number, _)| number.parse::<usize>().ok())
}

/// 读取已持久化的提取文本（供从切片步骤重跑）
pub fn load_doc_text(conn: &Connection, doc_id: &str) -> AppResult<Option<String>> {
    let mut stmt = conn.prepare("SELECT text FROM doc_texts WHERE doc_id = ?1")?;
    let mut rows = stmt.query(params![doc_id])?;
    match rows.next()? {
        Some(row) => Ok(Some(row.get(0)?)),
        None => Ok(None),
    }
}

pub fn save_doc_text(conn: &Connection, doc_id: &str, text: &str) -> AppResult<()> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    conn.execute(
        "INSERT INTO doc_texts (doc_id, text, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(doc_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at",
        params![doc_id, text, now_ms],
    )?;
    Ok(())
}

/// 阶段三：父子切片（纯计算；输入为提取文本）
pub fn chunk_doc_text(job: &DocJob, text: &str) -> Result<Vec<ingest::SegmentChunk>, String> {
    let segments = ingest::chunk_text(text, job.parent_max, job.child_max);
    if segments.is_empty() {
        return Err("切片结果为空".to_string());
    }
    Ok(segments)
}

/// 阶段四（锁库 + 索引 + 向量库）：用新分段 / 子切片替换文档旧数据并更新 FTS/向量。
/// 幂等：旧分段、切片、FTS 条目、向量行全部清掉再写入（重新处理 / 重导走同一路径）。
/// index 步骤全量替换写入（幂等：先删旧行再写新行）。
/// 失败原地等待 400ms 重试一次——Windows 上索引目录的刚写文件（tantivy 段 / .mvec）
/// 常被杀软实时扫描、系统索引器或残留实例瞬时占用，报「拒绝访问 (os error 5)」，
/// 短暂等待后重试基本自愈；持久性故障二次失败后合并上报（含首错便于诊断）。
pub fn write_doc_segments(
    conn: &Connection,
    fts: &mut FtsIndex,
    vectors: &mut VectorStore,
    doc_id: &str,
    segments: &[ingest::SegmentChunk],
) -> AppResult<()> {
    match write_doc_segments_once(conn, fts, vectors, doc_id, segments) {
        Ok(()) => Ok(()),
        Err(first) => {
            std::thread::sleep(std::time::Duration::from_millis(400));
            write_doc_segments_once(conn, fts, vectors, doc_id, segments).map_err(|second| {
                AppError::Index(format!("{second}（重试仍失败，首次错误：{first}）"))
            })
        }
    }
}

fn write_doc_segments_once(
    conn: &Connection,
    fts: &mut FtsIndex,
    vectors: &mut VectorStore,
    doc_id: &str,
    segments: &[ingest::SegmentChunk],
) -> AppResult<()> {
    // 清理旧切片与索引（重导同一 doc_id 或重新处理）
    let old_chunk_ids: Vec<String> = {
        let mut stmt = conn.prepare("SELECT id FROM doc_chunks WHERE doc_id = ?1")?;
        let rows = stmt.query_map(params![doc_id], |row| row.get::<_, String>(0))?;
        rows.filter_map(Result::ok).collect()
    };
    // 上下文卡跨版本复用：删除前先收走旧卡（hash → 卡片文本 + 生成器版本），
    // 新分段按当前输入重算 hash，一致则直接继承旧卡（不再等补偿任务重生成）。
    // 卡片输入含文档名：改名后 hash 必然失配 → 自动重刷，不会错拿旧名卡片。
    let old_cards: HashMap<String, (String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT context_hash, context_text, COALESCE(context_prompt_version, '')
             FROM doc_segments
             WHERE doc_id = ?1 AND context_status = 1
               AND context_text IS NOT NULL AND context_text != ''
               AND context_hash IS NOT NULL",
        )?;
        let rows = stmt.query_map(params![doc_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        let mut map = HashMap::new();
        for row in rows {
            let (hash, text, version) = row?;
            map.insert(hash, (text, version));
        }
        map
    };
    conn.execute("DELETE FROM doc_chunks WHERE doc_id = ?1", params![doc_id])?;
    conn.execute("DELETE FROM doc_segments WHERE doc_id = ?1", params![doc_id])?;
    if !old_chunk_ids.is_empty() {
        fts.delete_chunks(&old_chunk_ids)
            .map_err(|e| AppError::Index(format!("清理旧全文索引条目失败：{e}")))?;
        vectors
            .delete_chunks(conn, &old_chunk_ids)
            .map_err(|e| AppError::Index(format!("清理旧向量索引失败：{e}")))?;
    }
    let global = ContextualConfig::load(conn);
    let modes = DocModes::for_doc(conn, &global, doc_id)?;
    let config = modes.config_for(doc_id);
    let doc_name: String = conn
        .query_row(
            "SELECT name FROM doc_nodes WHERE id = ?1",
            params![doc_id],
            |row| row.get(0),
        )
        .unwrap_or_default();
    // 文件夹路径只在全局开关打开时写入索引（开关切换会重建，无需逐文档补偿）
    let folder_path = if RetrievalConfig::load(conn).folder_path_enabled {
        folder_path_of_doc(conn, doc_id)?
    } else {
        String::new()
    };

    // 写入新分段与子切片
    let mut fts_docs: Vec<FtsDoc> = Vec::new();
    for (index, segment) in segments.iter().enumerate() {
        let segment_id = format!("{doc_id}-seg-{}", segment.seq);
        // 邻块标题（同文档内前后一段；与补偿任务的扫描口径一致）
        let prev_title = index
            .checked_sub(1)
            .and_then(|i| segments.get(i))
            .map(|prev| prev.title.as_str())
            .unwrap_or("");
        let next_title = segments
            .get(index + 1)
            .map(|next| next.title.as_str())
            .unwrap_or("");
        let hash = crate::context::card_hash(&crate::context::CardInput {
            doc_name: &doc_name,
            segment_title: &segment.title,
            segment_content: &segment.content,
            prev_title,
            next_title,
        });
        let carried = old_cards.get(&hash);
        let (context_text, prompt_version, context_status) = match carried {
            Some((text, version)) => (Some(text.as_str()), Some(version.as_str()), 1),
            None => (None, None, 0),
        };
        // 继承的卡按当前指纹直接进 FTS：同步记录 fts_card_hash（补齐阶段据此判断差异）；
        // 向量尚未生成，embed_card_hash 留空由 finish 步回写
        let fts_card_hash: Option<&str> =
            if carried.is_some() && config.use_in_keyword_index() { Some(hash.as_str()) } else { None };
        conn.execute(
            "INSERT INTO doc_segments (id, doc_id, seq, title, content, tokens, enabled,
                context_text, context_hash, context_prompt_version, context_status,
                fts_card_hash, context_tokens, context_reused)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?9, ?10, ?11, 0, ?12)",
            params![
                segment_id,
                doc_id,
                segment.seq as i64,
                segment.title,
                segment.content,
                segment.tokens as i64,
                context_text,
                hash,
                prompt_version,
                context_status,
                fts_card_hash,
                carried.is_some() as i64,
            ],
        )?;
        for chunk in &segment.children {
            let chunk_id = format!("{doc_id}-chunk-{}", chunk.seq);
            conn.execute(
                "INSERT INTO doc_chunks (id, doc_id, seq, title, content, tokens, enabled, segment_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7)",
                params![
                    chunk_id,
                    doc_id,
                    chunk.seq as i64,
                    chunk.title,
                    chunk.content,
                    chunk.tokens as i64,
                    segment_id
                ],
            )?;
            fts_docs.push(assemble_fts_doc(
                &chunk_id,
                doc_id,
                &chunk.title,
                &chunk.content,
                &doc_name,
                &folder_path,
                carried.map(|(text, _)| text.clone()),
                config.use_in_keyword_index(),
            ));
        }
    }
    fts.upsert_chunks(&fts_docs)
        .map_err(|e| AppError::Index(format!("全文索引写入失败：{e}")))?;
    Ok(())
}

/// 读取库里该文档当前分段与子切片（从索引 / 向量化步骤重跑时复用）
pub fn load_doc_segments(
    conn: &Connection,
    doc_id: &str,
) -> AppResult<Vec<ingest::SegmentChunk>> {
    let mut segments: Vec<ingest::SegmentChunk> = {
        let mut stmt = conn.prepare(
            "SELECT seq, title, content, tokens FROM doc_segments WHERE doc_id = ?1 ORDER BY seq",
        )?;
        let rows = stmt.query_map(params![doc_id], |row| {
            Ok((
                row.get::<_, i64>(0)? as usize,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)? as usize,
            ))
        })?;
        let mut items = Vec::new();
        for row in rows {
            let (seq, title, content, tokens) = row?;
            items.push(ingest::SegmentChunk { seq, title, content, tokens, children: Vec::new() });
        }
        items
    };
    let mut stmt = conn.prepare(
        "SELECT seq, title, content, tokens, segment_id FROM doc_chunks WHERE doc_id = ?1 ORDER BY seq",
    )?;
    let rows = stmt.query_map(params![doc_id], |row| {
        Ok((
            row.get::<_, i64>(0)? as usize,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)? as usize,
            row.get::<_, Option<String>>(4)?,
        ))
    })?;
    for row in rows {
        let (seq, title, content, tokens, segment_id) = row?;
        let child = ingest::ChildChunk { seq, title, content, tokens };
        if let Some(segment) = segment_id
            .as_deref()
            .and_then(|sid| segments.iter_mut().find(|s| format!("{doc_id}-seg-{}", s.seq) == sid))
        {
            segment.children.push(child);
        } else {
            // 旧数据无分段归属：虚拟分段承载（保留旧数据可继续被嵌入重跑）
            segments.push(ingest::SegmentChunk {
                seq: 9000 + seq,
                title: String::new(),
                content: String::new(),
                tokens: 0,
                children: vec![child],
            });
        }
    }
    Ok(segments)
}

/// 按批调用 embedding 接口（embed_doc 与索引补齐共用）：任一批失败即停止，
/// 返回已成功的子切片与错误信息（全部成功时为 None）
pub(crate) async fn embed_texts_batched(
    client: &reqwest::Client,
    provider: &Value,
    model: &Value,
    max_batch: usize,
    items: &[EmbedItem],
) -> (Vec<EmbeddedChunk>, Option<String>) {
    let mut chunks: Vec<EmbeddedChunk> = Vec::new();
    for batch in items.chunks(max_batch.max(1)) {
        let texts: Vec<String> = batch.iter().map(|item| item.text.clone()).collect();
        match net::embed_texts(client, provider, model, &texts).await {
            Ok(vectors) => {
                chunks.extend(batch.iter().zip(vectors).map(|(item, vector)| EmbeddedChunk {
                    chunk_id: item.chunk_id.clone(),
                    vector,
                    card_hash: item.card_hash.clone(),
                }));
            }
            Err(error) => return (chunks, Some(error.to_string())),
        }
    }
    (chunks, None)
}

/// 阶段五（无锁，async）：按 embedding 模型分批向量化。
/// `context`（文档名 + 分段 seq → hash 一致的卡片）由调用方锁库一次读出
/// （[`load_embed_context`]）；缺失的分段回退旧口径「标题 + 正文」。
/// 返回 None = 无 embedding 配置或全部失败
pub async fn embed_doc(
    client: &reqwest::Client,
    job: &DocJob,
    segments: &[ingest::SegmentChunk],
    context: &EmbedContext,
) -> Option<DocEmbeddings> {
    let (model_id, provider, model, max_batch) = job.embedding.as_ref()?;
    let items: Vec<EmbedItem> = segments
        .iter()
        .flat_map(|segment| {
            let card = context.cards.get(&segment.seq);
            segment.children.iter().map(move |chunk| EmbedItem {
                chunk_id: format!("{}-chunk-{}", job.doc_id, chunk.seq),
                text: build_embedding_text(
                    &context.doc_name,
                    &chunk.title,
                    card.map(|(_, text)| text.as_str()),
                    &chunk.content,
                ),
                card_hash: card.map(|(hash, _)| hash.clone()),
            })
        })
        .collect();
    let (chunks, error) = embed_texts_batched(client, provider, model, *max_batch, &items).await;
    if let Some(error) = error {
        eprintln!("[sanctum] 向量化失败（全文检索仍可用）：{error}");
    }
    if chunks.is_empty() {
        return None;
    }
    Some(DocEmbeddings { model_id: model_id.clone(), chunks })
}

/// 阶段六（锁库 + 向量库）：向量落库 + 文档状态更新；返回文档节点 JSON。
/// `ok=false` 或 chunk_count 缺失时置 failed。
pub fn finish_doc(
    conn: &Connection,
    vectors: &mut VectorStore,
    job: &DocJob,
    embedded: Option<&DocEmbeddings>,
    ok: bool,
    chunk_count: Option<usize>,
) -> AppResult<Value> {
    if let Some(embedded) = embedded {
        let pairs: Vec<(String, Vec<f32>)> = embedded
            .chunks
            .iter()
            .map(|chunk| (chunk.chunk_id.clone(), chunk.vector.clone()))
            .collect();
        vectors.upsert_vectors(conn, &embedded.model_id, &pairs)?;
        // 回写向量携带的卡片 hash：补齐阶段据此判断哪些子切片需要重嵌
        for chunk in &embedded.chunks {
            conn.execute(
                "UPDATE doc_chunks SET embed_card_hash = ?2 WHERE id = ?1",
                params![chunk.chunk_id, chunk.card_hash],
            )?;
        }
    }
    match (ok, chunk_count) {
        (true, Some(count)) => update_doc_status(conn, &job.doc_id, "ready", Some(count))?,
        _ => update_doc_status(conn, &job.doc_id, "failed", None)?,
    }
    crate::db::read_json::<Value>(
        conn,
        "SELECT data FROM doc_nodes WHERE id = ?1",
        params![job.doc_id],
    )?
    .ok_or_else(|| AppError::msg(format!("文档节点不存在：{}", job.doc_id)))
}

/// 标记文档处理失败（清除 chunkCount；仅更新节点状态）
pub fn mark_doc_failed(conn: &Connection, doc_id: &str) -> AppResult<()> {
    update_doc_status(conn, doc_id, "failed", None)
}

fn kind_label(kind: ingest::DocKind) -> &'static str {
    match kind {
        ingest::DocKind::Pdf => "pdf",
        ingest::DocKind::Md => "md",
        ingest::DocKind::Docx => "docx",
        ingest::DocKind::Xlsx => "xlsx",
        ingest::DocKind::Pptx => "pptx",
        ingest::DocKind::Txt => "txt",
        ingest::DocKind::Html => "html",
        ingest::DocKind::Image => "image",
        // 旧版二进制 Office 无法解析：按通用文件归档（状态为 failed，错误文案说明原因）
        ingest::DocKind::DocLegacy => "file",
        ingest::DocKind::File => "file",
    }
}

/* ============ 索引补齐（检索增强阶段 0 · X1） ============ */
//
// 卡片由补偿任务在主管线之后生成，FTS 条目与向量必须事后跟上。补齐以
// 「索引当前携带的卡片 hash」（fts_card_hash / embed_card_hash）对比「期望值」
// （当前配置 ∧ hash 与当前输入一致的卡片）得出差异，分步执行：
//   计划（锁 db）→ FTS 写入（锁 db → fts）→ 向量化（无锁 HTTP）→ 向量落库（锁 db → vectors）
// 任一步失败保持脏，下一轮重试。

/// 同一 embedding 模型的一组待嵌条目
pub(crate) struct EmbedGroup {
    pub model_id: String,
    pub provider: Value,
    pub model: Value,
    pub max_batch: usize,
    pub items: Vec<EmbedItem>,
}

/// 本轮参与补齐的分段：向量落库后据此判断一致性并清脏
pub(crate) struct ReconcileSegment {
    pub id: String,
    /// 期望向量携带的卡片 hash
    pub expected_embed_hash: Option<String>,
    /// 文档绑定了 embedding 模型才需要向量步骤；未绑定则 FTS 写入后即可清脏
    pub embed_applicable: bool,
}

/// 补齐计划（锁 db 一次算出；索引写入与 HTTP 在计划之外执行）
pub(crate) struct ReconcilePlan {
    /// 需重写的 FTS 条目（所属分段的启用子切片）
    pub fts_docs: Vec<FtsDoc>,
    /// FTS 写入成功后要回写 (segment_id → 期望 hash) 的分段
    pub fts_segments: Vec<(String, Option<String>)>,
    /// 需重嵌的条目（按 embedding 模型分组；每组攒成一次 upsert_vectors）
    pub embed_groups: Vec<EmbedGroup>,
    pub segments: Vec<ReconcileSegment>,
}

impl ReconcilePlan {
    pub fn is_empty(&self) -> bool {
        self.segments.is_empty()
    }
}

/// 补齐计划：找出「ready ∧ 存在脏分段 ∧ 不在生成队列」的文档（每轮最多 `cap` 篇），
/// 按文档算出期望 hash 与索引携带 hash 的差异。只处理 ready 文档，避免与处理主管线并发。
pub(crate) fn reconcile_plan(
    conn: &Connection,
    busy_docs: &HashSet<String>,
    cap: usize,
) -> AppResult<ReconcilePlan> {
    let mut plan = ReconcilePlan {
        fts_docs: Vec::new(),
        fts_segments: Vec::new(),
        embed_groups: Vec::new(),
        segments: Vec::new(),
    };
    let doc_ids: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT s.doc_id FROM doc_segments s
             JOIN doc_nodes n ON n.id = s.doc_id AND n.status = 'ready'
             WHERE s.index_dirty = 1
             ORDER BY n.created_at DESC, s.doc_id",
        )?;
        let rows = stmt.query_map(params![], |row| row.get::<_, String>(0))?;
        rows.filter_map(Result::ok)
            .filter(|doc_id| !busy_docs.contains(doc_id))
            .take(cap)
            .collect()
    };
    if doc_ids.is_empty() {
        return Ok(plan);
    }
    let global = ContextualConfig::load(conn);
    let modes = DocModes::load(conn, &global)?;
    let states = load_segment_cards(conn, Some(&doc_ids))?;
    for doc_id in &doc_ids {
        let Some(segments) = states.get(doc_id) else { continue };
        let config = modes.config_for(doc_id);
        let embedding = doc_embedding_model(conn, doc_id)?;
        for segment in segments.iter().filter(|segment| segment.index_dirty) {
            // —— FTS：条目携带的卡片 ≠ 期望 → 重写该分段全部启用子切片 ——
            let expected_fts = segment.expected_fts_hash(&config);
            if segment.fts_card_hash.as_deref() != expected_fts {
                plan.fts_docs
                    .extend(segments_fts_docs(conn, std::slice::from_ref(segment), &modes)?);
                plan.fts_segments.push((segment.id.clone(), expected_fts.map(String::from)));
            }
            // —— 向量：子切片携带的卡片 ≠ 期望 → 重嵌（文档有 embedding 模型才适用）——
            let expected_embed = segment.expected_embed_hash(&config);
            if let Some((model_id, provider, model, max_batch)) = embedding.as_ref() {
                let mut stmt = conn.prepare(
                    "SELECT c.id, c.title, c.content, c.embed_card_hash
                     FROM doc_chunks c
                     WHERE c.segment_id = ?1 AND c.enabled = 1
                     ORDER BY c.seq",
                )?;
                let rows = stmt.query_map(params![segment.id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                    ))
                })?;
                let card =
                    if expected_embed.is_some() { segment.current_card().map(String::from) } else { None };
                let mut pending: Vec<EmbedItem> = Vec::new();
                for row in rows {
                    let (chunk_id, title, content, embed_card_hash) = row?;
                    if embed_card_hash.as_deref() == expected_embed {
                        continue;
                    }
                    pending.push(EmbedItem {
                        chunk_id,
                        text: build_embedding_text(&segment.doc_name, &title, card.as_deref(), &content),
                        card_hash: expected_embed.map(String::from),
                    });
                }
                if !pending.is_empty() {
                    match plan.embed_groups.iter_mut().find(|group| group.model_id == *model_id) {
                        Some(group) => group.items.extend(pending),
                        None => plan.embed_groups.push(EmbedGroup {
                            model_id: model_id.clone(),
                            provider: provider.clone(),
                            model: model.clone(),
                            max_batch: *max_batch,
                            items: pending,
                        }),
                    }
                }
            }
            plan.segments.push(ReconcileSegment {
                id: segment.id.clone(),
                expected_embed_hash: expected_embed.map(String::from),
                embed_applicable: embedding.is_some(),
            });
        }
    }
    Ok(plan)
}

/// FTS 写入：一次 upsert 全部待重写条目，成功后回写各分段的 fts_card_hash。
/// 锁序 db → fts；调用方持锁，作用域内只做同步读写
pub(crate) fn reconcile_apply_fts(
    conn: &Connection,
    fts: &mut FtsIndex,
    plan: &ReconcilePlan,
) -> AppResult<()> {
    if !plan.fts_docs.is_empty() {
        fts.upsert_chunks(&plan.fts_docs)
            .map_err(|e| AppError::Index(format!("补齐全文索引失败：{e}")))?;
    }
    for (segment_id, hash) in &plan.fts_segments {
        conn.execute(
            "UPDATE doc_segments SET fts_card_hash = ?2 WHERE id = ?1",
            params![segment_id, hash],
        )?;
    }
    Ok(())
}

/// 向量化（无锁 HTTP）：按模型分批请求；某批失败即停止该组，保留已成功部分
pub(crate) async fn reconcile_embed(
    client: &reqwest::Client,
    plan: &ReconcilePlan,
) -> Vec<(String, Vec<EmbeddedChunk>)> {
    let mut embedded = Vec::new();
    for group in &plan.embed_groups {
        let (chunks, error) =
            embed_texts_batched(client, &group.provider, &group.model, group.max_batch, &group.items)
                .await;
        if let Some(error) = error {
            eprintln!("[sanctum] 索引补齐向量化失败（保持脏，下一轮重试）：{error}");
        }
        if !chunks.is_empty() {
            embedded.push((group.model_id.clone(), chunks));
        }
    }
    embedded
}

/// 分段启用子切片当前携带的向量卡片 hash（补齐清脏前的一致性检查）
fn segment_embed_hashes(conn: &Connection, segment_id: &str) -> AppResult<Vec<Option<String>>> {
    let mut stmt =
        conn.prepare("SELECT embed_card_hash FROM doc_chunks WHERE segment_id = ?1 AND enabled = 1")?;
    let rows = stmt.query_map(params![segment_id], |row| row.get::<_, Option<String>>(0))?;
    Ok(rows.filter_map(Result::ok).collect())
}

/// 向量落库：每模型一次 upsert_vectors（MonaVec 按模型全量重建，攒批写入）并回写
/// 成功子切片的 embed_card_hash；分段的启用子切片全部与期望一致（或文档未绑定
/// embedding 模型）才清脏，否则保持脏下一轮重试。锁序 db → vectors
pub(crate) fn reconcile_apply_vectors(
    conn: &Connection,
    vectors: &mut VectorStore,
    plan: &ReconcilePlan,
    embedded: &[(String, Vec<EmbeddedChunk>)],
) -> AppResult<()> {
    for (model_id, chunks) in embedded {
        let pairs: Vec<(String, Vec<f32>)> = chunks
            .iter()
            .map(|chunk| (chunk.chunk_id.clone(), chunk.vector.clone()))
            .collect();
        vectors.upsert_vectors(conn, model_id, &pairs)?;
        for chunk in chunks {
            conn.execute(
                "UPDATE doc_chunks SET embed_card_hash = ?2 WHERE id = ?1",
                params![chunk.chunk_id, chunk.card_hash],
            )?;
        }
    }
    let mut aligned = 0usize;
    let mut pending = 0usize;
    for segment in &plan.segments {
        let consistent = if !segment.embed_applicable {
            true
        } else {
            let hashes = segment_embed_hashes(conn, &segment.id)?;
            hashes
                .iter()
                .all(|hash| hash.as_deref() == segment.expected_embed_hash.as_deref())
        };
        if consistent {
            conn.execute("UPDATE doc_segments SET index_dirty = 0 WHERE id = ?1", params![segment.id])?;
            aligned += 1;
        } else {
            pending += 1;
        }
    }
    eprintln!("[sanctum] 索引补齐：{aligned} 段已对齐，{pending} 段待下轮重试");
    Ok(())
}

/* ============ 状态读取 ============ */

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbState {
    pub bases: Vec<Value>,
    pub chunk_policies: Vec<Value>,
    pub recall_policies: Vec<Value>,
    pub doc_nodes: Vec<Value>,
    pub doc_models: Value,
    /// 分段（父级，注入单元；检索命中子切片后装配分段全文）
    pub doc_segments: Vec<Value>,
    pub doc_chunks: Vec<Value>,
}

/// 读取知识域全部状态（含切片内容；个人规模下一次性装载可接受）
pub fn load_state(conn: &Connection) -> AppResult<KbState> {
    let bases =
        crate::db::read_json_list(conn, "SELECT data FROM kb_bases ORDER BY name", params![])?;
    let chunk_policies = crate::db::read_json_list(
        conn,
        "SELECT data FROM kb_chunk_policies ORDER BY name",
        params![],
    )?;
    let recall_policies = crate::db::read_json_list(
        conn,
        "SELECT data FROM kb_recall_policies ORDER BY name",
        params![],
    )?;
    let doc_nodes =
        crate::db::read_json_list(conn, "SELECT data FROM doc_nodes ORDER BY created_at", params![])?;
    let doc_models = crate::db::kv_get(conn, "fangcun-doc-models")?
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| json!({ "llmModelId": null, "vlmModelId": null, "ocrModelId": null }));
    let doc_segments = {
        let mut stmt = conn.prepare(
            "SELECT id, doc_id, seq, title, content, tokens, enabled
             FROM doc_segments ORDER BY doc_id, seq",
        )?;
        let rows = stmt.query_map(params![], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "docId": row.get::<_, String>(1)?,
                "seq": row.get::<_, i64>(2)?,
                "title": row.get::<_, String>(3)?,
                "content": row.get::<_, String>(4)?,
                "tokens": row.get::<_, i64>(5)?,
                "enabled": row.get::<_, i64>(6)? != 0,
            }))
        })?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row?);
        }
        items
    };
    let doc_chunks = {
        let mut stmt = conn.prepare(
            "SELECT id, doc_id, seq, title, content, tokens, enabled, segment_id
             FROM doc_chunks ORDER BY doc_id, seq",
        )?;
        let rows = stmt.query_map(params![], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "docId": row.get::<_, String>(1)?,
                "seq": row.get::<_, i64>(2)?,
                "title": row.get::<_, String>(3)?,
                "content": row.get::<_, String>(4)?,
                "tokens": row.get::<_, i64>(5)?,
                "enabled": row.get::<_, i64>(6)? != 0,
                "segmentId": row.get::<_, Option<String>>(7)?,
            }))
        })?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row?);
        }
        items
    };
    Ok(KbState {
        bases,
        chunk_policies,
        recall_policies,
        doc_nodes,
        doc_models,
        doc_segments,
        doc_chunks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingest::{ChildChunk, SegmentChunk};

    fn test_db() -> Connection {
        let conn = Connection::open_in_memory().expect("内存库");
        crate::db::init_schema(&conn).expect("建表");
        conn
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-kb-{tag}-{stamp}"));
        std::fs::create_dir_all(&dir).expect("临时目录");
        dir
    }

    fn vision_job(kind: ingest::DocKind) -> DocJob {
        DocJob {
            doc_id: "doc-1".into(),
            kind,
            source_path: std::path::PathBuf::from("x.png"),
            copy_path: std::path::PathBuf::from("x.png"),
            store_copy: false,
            parent_max: 1024,
            child_max: 256,
            embedding: None,
        }
    }

    #[test]
    fn needs_visual_scoped_to_image_and_textless_pdf() {
        assert!(needs_visual(&vision_job(ingest::DocKind::Image), "任意原因"));
        // PDF 提取失败一律兜底视觉（含 panic 转出的解析异常、加密损坏等）
        assert!(needs_visual(&vision_job(ingest::DocKind::Pdf), "未从文件中提取到文本内容"));
        assert!(needs_visual(&vision_job(ingest::DocKind::Pdf), "PDF 结构解析失败"));
        // 其他格式不走视觉
        assert!(!needs_visual(&vision_job(ingest::DocKind::Docx), "未从文件中提取到文本内容"));
    }

    #[test]
    fn resolve_vision_plans_validates_vlm_and_ocr_independently() {
        let conn = test_db();
        // 空配置：无可用模型、无 issue；扫描页错误文案给设置指引
        let plans = resolve_vision_plans(&conn).unwrap();
        assert!(!plans.any());
        assert!(plans.issues.is_empty());
        assert!(plans.unavailable_error().contains("文档模型"));
        assert!(plans.skip_reason().unwrap().contains("未配置"));

        // 种子供应商：一个 vlm + 一个 ocr（均启用）
        let provider = json!({
            "id": "p1", "name": "P", "enabled": true, "baseUrl": "https://api.example.com/v1",
            "apiFormat": "chat-completions", "apiKey": "k",
            "models": [
                { "id": "m-vlm", "modelId": "qwen-vl", "category": "vlm", "enabled": true },
                { "id": "m-ocr", "modelId": "paddle-ocr", "category": "ocr", "enabled": true }
            ]
        });
        conn.execute(
            "INSERT INTO providers (id, name, position, data) VALUES ('p1', 'P', 0, ?1)",
            params![provider.to_string()],
        )
        .unwrap();
        crate::db::kv_set(
            &conn,
            "fangcun-doc-models",
            Some(&json!({ "vlmModelId": "m-vlm", "ocrModelId": "m-ocr" }).to_string()),
        )
        .unwrap();
        let plans = resolve_vision_plans(&conn).unwrap();
        assert_eq!(plans.vlm.as_ref().unwrap().kind, "vlm");
        assert_eq!(plans.ocr.as_ref().unwrap().kind, "ocr");
        assert!(plans.issues.is_empty());
        assert_eq!(plans.mode_label(), "OCR→VLM");
        assert_eq!(plans.engine(), "vlm=qwen-vl;ocr=paddle-ocr");
        assert!(plans.skip_reason().is_none());

        // 只配 OCR：VLM 缺失不算错误，OCR 独立可用
        crate::db::kv_set(
            &conn,
            "fangcun-doc-models",
            Some(&json!({ "vlmModelId": null, "ocrModelId": "m-ocr" }).to_string()),
        )
        .unwrap();
        let plans = resolve_vision_plans(&conn).unwrap();
        assert!(plans.vlm.is_none());
        assert_eq!(plans.ocr.as_ref().unwrap().kind, "ocr");
        assert!(plans.issues.is_empty());
        assert_eq!(plans.mode_label(), "OCR");

        // VLM 指向已删除模型 + OCR 可用：VLM 失效不拖垮 OCR（阶段 2 核心回归）
        crate::db::kv_set(
            &conn,
            "fangcun-doc-models",
            Some(&json!({ "vlmModelId": "gone", "ocrModelId": "m-ocr" }).to_string()),
        )
        .unwrap();
        let plans = resolve_vision_plans(&conn).unwrap();
        assert!(plans.vlm.is_none());
        assert!(plans.ocr.is_some());
        assert!(plans.any());
        assert_eq!(plans.issues.len(), 1);
        assert!(plans.issues[0].contains("已删除"), "{:?}", plans.issues);

        // VLM 指向 OCR 类别：类别不符 → issue，不误用
        crate::db::kv_set(
            &conn,
            "fangcun-doc-models",
            Some(&json!({ "vlmModelId": "m-ocr" }).to_string()),
        )
        .unwrap();
        let plans = resolve_vision_plans(&conn).unwrap();
        assert!(!plans.any());
        assert!(plans.issues[0].contains("类别不符"), "{:?}", plans.issues);
        assert!(plans.unavailable_error().contains("已删除"));
    }

    #[test]
    fn session_vision_plan_only_accepts_vision_chat_model() {
        let provider = json!({
            "id": "p1", "name": "P", "enabled": true, "baseUrl": "https://api.example.com/v1",
            "apiFormat": "chat-completions", "apiKey": "k"
        });
        // 会话模型是 VLM → 直接用会话模型
        let vlm = json!({ "id": "m-vlm", "modelId": "qwen-vl", "category": "vlm" });
        let plan = session_vision_plan(Some(&provider), Some(&vlm)).unwrap();
        assert_eq!(plan.kind, "vlm");
        assert_eq!(plan.model_id(), "qwen-vl");
        assert_eq!(plan.provider_name(), "P");

        // 多模态 LLM（category=llm 但声明 image 输入）同样可用
        let multimodal = json!({
            "id": "m-mm", "modelId": "gpt-4o", "category": "llm", "inputTypes": ["text", "image"]
        });
        assert!(session_vision_plan(Some(&provider), Some(&multimodal)).is_ok());

        // 纯文本模型 → 明确指出是哪个模型不支持，不回退文档模型
        let text_only = json!({
            "id": "m-text", "modelId": "deepseek", "category": "llm", "inputTypes": ["text"]
        });
        let err = session_vision_plan(Some(&provider), Some(&text_only)).unwrap_err();
        assert!(err.contains("「deepseek」"), "{err}");
        assert!(err.contains("不支持图片输入"), "{err}");
        assert!(!err.contains("文档模型"), "{err}");

        // 未选模型 / 缺供应商 → 明确原因
        assert!(session_vision_plan(None, Some(&vlm)).is_err());
        assert!(session_vision_plan(Some(&provider), None).is_err());
    }

    fn vision_plan(provider: &Value, kind: &'static str, model_id: &str) -> VisionPlan {
        VisionPlan {
            provider: provider.clone(),
            model: json!({ "id": model_id, "modelId": model_id, "category": kind }),
            kind,
        }
    }

    fn vision_http_ok(text: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
            json!({ "choices": [{ "message": { "content": text } }] })
        )
    }

    const VISION_HTTP_500: &str =
        "HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n{}";

    /// OCR / VLM 合并规则：VLM 优先、失败回退 OCR、都失败汇总
    #[test]
    fn merge_vision_outputs_prefers_vlm_and_falls_back() {
        let provider = json!({ "id": "p1", "name": "P" });
        let both = VisionPlans {
            vlm: Some(vision_plan(&provider, "vlm", "vlm-1")),
            ocr: Some(vision_plan(&provider, "ocr", "ocr-1")),
            issues: Vec::new(),
        };

        // 双成功：text = VLM，OCR 原文保留
        let reading = merge_vision_outputs(
            &both,
            Some(Ok("识别文字".into())),
            Some(Ok("结构化解读".into())),
        );
        assert_eq!(reading.status, 1);
        assert_eq!(reading.text.as_deref(), Some("结构化解读"));
        assert_eq!(reading.ocr_text.as_deref(), Some("识别文字"));
        assert_eq!(reading.vlm_text.as_deref(), Some("结构化解读"));
        assert!(reading.error.is_none(), "{:?}", reading.error);
        assert!(reading.engine.contains("vlm=vlm-1") && reading.engine.contains("ocr=ocr-1"));
        assert!(reading.tokens > 0);

        // VLM 失败：text 回退 OCR，status 仍 1，error 记 VLM 失败
        let reading =
            merge_vision_outputs(&both, Some(Ok("识别文字".into())), Some(Err("超时".into())));
        assert_eq!(reading.status, 1);
        assert_eq!(reading.text.as_deref(), Some("识别文字"));
        assert!(reading.error.as_deref().unwrap().contains("vlm-1"), "{:?}", reading.error);

        // OCR 失败：VLM 单独成功，error 记 OCR 失败
        let reading =
            merge_vision_outputs(&both, Some(Err("HTTP 500".into())), Some(Ok("解读".into())));
        assert_eq!(reading.status, 1);
        assert_eq!(reading.text.as_deref(), Some("解读"));
        assert!(reading.error.as_deref().unwrap().contains("ocr-1"), "{:?}", reading.error);

        // 双失败：status=2，error 汇总两者；空输出按失败记
        let reading = merge_vision_outputs(
            &both,
            Some(Err("OCR 超时".into())),
            Some(Err("VLM 400".into())),
        );
        assert_eq!(reading.status, 2);
        assert!(reading.text.is_none());
        let error = reading.error.unwrap();
        assert!(error.contains("ocr-1") && error.contains("vlm-1"), "{error}");

        let reading =
            merge_vision_outputs(&both, Some(Ok("  ".into())), Some(Ok("".into())));
        assert_eq!(reading.status, 2);
        assert!(reading.error.unwrap().contains("未返回文字内容"));

        // 单配：OCR / VLM 各自单跑
        let ocr_only = VisionPlans {
            vlm: None,
            ocr: Some(vision_plan(&provider, "ocr", "ocr-1")),
            issues: Vec::new(),
        };
        let reading = merge_vision_outputs(&ocr_only, Some(Ok("逐字".into())), None);
        assert_eq!(reading.status, 1);
        assert_eq!(reading.text.as_deref(), Some("逐字"));
        assert_eq!(reading.engine, "ocr=ocr-1");

        let vlm_only = VisionPlans {
            vlm: Some(vision_plan(&provider, "vlm", "vlm-1")),
            ocr: None,
            issues: Vec::new(),
        };
        let reading = merge_vision_outputs(&vlm_only, None, Some(Err("失败".into())));
        assert_eq!(reading.status, 2);
        assert!(reading.error.unwrap().contains("vlm-1"));
    }

    /// 单图调用：双配先 OCR 再 VLM（2 次请求），失败回退与单配请求次数
    #[tokio::test]
    async fn read_image_with_plans_runs_ocr_then_vlm_and_falls_back() {
        use crate::net::tests::{MockServer, mock_provider};

        // 双配成功：2 次请求，text 取 VLM
        let server = MockServer::new(vec![
            vision_http_ok("OCR 文字"),
            vision_http_ok("VLM 解读"),
        ]);
        let provider = mock_provider(&server);
        let plans = VisionPlans {
            vlm: Some(vision_plan(&provider, "vlm", "vlm-1")),
            ocr: Some(vision_plan(&provider, "ocr", "ocr-1")),
            issues: Vec::new(),
        };
        let reading = read_image_with_plans(
            &reqwest::Client::new(),
            &plans,
            "image/png",
            b"png-bytes",
            ingest::IMAGE_VLM_PROMPT,
        )
        .await;
        assert_eq!(
            server.requests.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "双配应发起 OCR + VLM 两次请求"
        );
        assert_eq!(reading.status, 1);
        assert_eq!(reading.text.as_deref(), Some("VLM 解读"));
        assert_eq!(reading.ocr_text.as_deref(), Some("OCR 文字"));

        // VLM 失败、OCR 成功：仍 status=1，text=OCR
        let server = MockServer::new(vec![vision_http_ok("OCR 文字"), VISION_HTTP_500.into()]);
        let provider = mock_provider(&server);
        let plans = VisionPlans {
            vlm: Some(vision_plan(&provider, "vlm", "vlm-1")),
            ocr: Some(vision_plan(&provider, "ocr", "ocr-1")),
            issues: Vec::new(),
        };
        let reading = read_image_with_plans(
            &reqwest::Client::new(),
            &plans,
            "image/png",
            b"png-bytes",
            ingest::IMAGE_VLM_PROMPT,
        )
        .await;
        assert_eq!(reading.status, 1);
        assert_eq!(reading.text.as_deref(), Some("OCR 文字"));
        assert!(reading.error.as_deref().unwrap().contains("vlm-1"));

        // 双失败：status=2
        let server = MockServer::new(vec![VISION_HTTP_500.into(), VISION_HTTP_500.into()]);
        let provider = mock_provider(&server);
        let plans = VisionPlans {
            vlm: Some(vision_plan(&provider, "vlm", "vlm-1")),
            ocr: Some(vision_plan(&provider, "ocr", "ocr-1")),
            issues: Vec::new(),
        };
        let reading = read_image_with_plans(
            &reqwest::Client::new(),
            &plans,
            "image/png",
            b"png-bytes",
            ingest::IMAGE_VLM_PROMPT,
        )
        .await;
        assert_eq!(
            server.requests.load(std::sync::atomic::Ordering::SeqCst),
            2
        );
        assert_eq!(reading.status, 2);
        assert!(reading.text.is_none());

        // 只配 OCR / 只配 VLM：各 1 次请求
        let server = MockServer::new(vec![vision_http_ok("逐字")]);
        let provider = mock_provider(&server);
        let plans = VisionPlans {
            vlm: None,
            ocr: Some(vision_plan(&provider, "ocr", "ocr-1")),
            issues: Vec::new(),
        };
        let reading = read_image_with_plans(
            &reqwest::Client::new(),
            &plans,
            "image/png",
            b"png-bytes",
            ingest::IMAGE_VLM_PROMPT,
        )
        .await;
        assert_eq!(server.requests.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(reading.text.as_deref(), Some("逐字"));

        let server = MockServer::new(vec![vision_http_ok("解读")]);
        let provider = mock_provider(&server);
        let plans = VisionPlans {
            vlm: Some(vision_plan(&provider, "vlm", "vlm-1")),
            ocr: None,
            issues: Vec::new(),
        };
        let reading = read_image_with_plans(
            &reqwest::Client::new(),
            &plans,
            "image/png",
            b"png-bytes",
            ingest::IMAGE_VLM_PROMPT,
        )
        .await;
        assert_eq!(server.requests.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(reading.text.as_deref(), Some("解读"));
    }

    /// 预算：单图 1200 截断、每文档 12000 封顶
    #[test]
    fn image_reading_budget_truncates_and_stops() {
        let long = "甲".repeat(ingest::IMAGE_INTERPRETATION_MAX_CHARS + 100);
        let (annotation, consumed) = take_reading_with_budget(&long, 0).expect("注解");
        assert_eq!(consumed, ingest::IMAGE_INTERPRETATION_MAX_CHARS);
        match annotation {
            ImageAnnotation::Reading(text) => {
                assert!(text.ends_with("（截断）"), "{text}");
            }
            other => panic!("应为解读文本：{other:?}"),
        }

        // 剩余预算不足时按剩余截断
        let (_, consumed) =
            take_reading_with_budget(&long, ingest::DOC_IMAGE_TEXT_BUDGET - 100).expect("剩余");
        assert_eq!(consumed, 100);

        // 预算耗尽：不再产生注解
        assert!(take_reading_with_budget("文本", ingest::DOC_IMAGE_TEXT_BUDGET).is_none());
    }


    /// 插入 file 节点（白名单 JOIN / 删除级联依赖 doc_nodes；data 带完整 JSON，
    /// 知识库归属判定读的是 data 列）
    fn insert_doc_row(conn: &Connection, doc_id: &str) {
        conn.execute(
            "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
             VALUES (?1, 'file', '样本.md', 'root', 'ready', 0, ?2)",
            params![
                doc_id,
                json!({
                    "id": doc_id, "kind": "file", "name": "样本.md",
                    "parentId": "root", "status": "ready", "createdAt": 0,
                })
                .to_string()
            ],
        )
        .expect("写入文档节点");
    }

    /// 两段样例：段 1 两个子切片、段 2 一个子切片
    fn sample_doc() -> Vec<ingest::SegmentChunk> {
        vec![
                SegmentChunk {
                    seq: 1,
                    title: "安装".into(),
                    content: "安装全文：下载后解压即可使用。".into(),
                    tokens: 20,
                    children: vec![
                        ChildChunk { seq: 1, title: "安装".into(), content: "下载后解压".into(), tokens: 8 },
                        ChildChunk { seq: 2, title: "安装（续 2）".into(), content: "即可使用".into(), tokens: 6 },
                    ],
                },
                SegmentChunk {
                    seq: 2,
                    title: "卸载".into(),
                    content: "卸载全文：删除目录即可。".into(),
                    tokens: 14,
                    children: vec![ChildChunk {
                        seq: 3,
                        title: "卸载".into(),
                        content: "删除目录即可".into(),
                        tokens: 8,
                    }],
                },
        ]
    }

    fn write_sample(conn: &Connection) -> (std::path::PathBuf, std::path::PathBuf) {
        insert_doc_row(conn, "d1");
        let dir = temp_dir("write");
        let fts_dir = temp_dir("fts");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let vectors_dir = temp_dir("write-vecs");
        let mut vectors = VectorStore::new(vectors_dir);
        write_doc_segments(conn, &mut fts, &mut vectors, "d1", &sample_doc()).expect("落库");
        (dir, fts_dir)
    }

    #[test]
    fn reprocess_prepare_locates_copy_and_marks_processing() {
        let conn = test_db();
        conn.execute(
            "INSERT INTO kb_chunk_policies (id, name, data) VALUES ('cp1', '默认', ?1)",
            params![serde_json::to_string(&json!({ "id": "cp1", "name": "默认", "parentMaxTokens": 512, "childMaxTokens": 128 })).unwrap()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
             VALUES ('d-re', 'file', '重处理.md', 'root', 'ready', 0, ?1)",
            params![serde_json::to_string(&json!({
                "id": "d-re", "kind": "file", "name": "重处理.md",
                "parentId": "root", "status": "ready", "chunkPolicyId": "cp1", "createdAt": 0
            }))
            .unwrap()],
        )
        .unwrap();
        // 不存在文档 → 明确错误
        assert!(reprocess_prepare(&conn, "missing").is_err());
        // 副本缺失 → 明确错误（不把节点错误置为 processing 后抛错）
        let err = reprocess_prepare(&conn, "d-re").unwrap_err().to_string();
        assert!(err.contains("原始文档副本缺失"), "{err}");

        // 放置原件副本 → 定位成功、节点置 processing、store_copy=false
        let dir = crate::paths::docs_dir().unwrap().join("d-re");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("重处理.md"), "# 标题

正文").unwrap();
        let job = reprocess_prepare(&conn, "d-re").expect("准备成功");
        assert_eq!(job.doc_id, "d-re");
        assert!(!job.store_copy, "重新处理不应重复复制副本");
        assert_eq!(job.parent_max, 512);
        let status: String = conn
            .query_row("SELECT status FROM doc_nodes WHERE id = 'd-re'", params![], |r| r.get(0))
            .unwrap();
        assert_eq!(status, "processing");
        // 提取可直接读副本
        let text = extract_doc_text(&job).expect("提取文本");
        assert!(text.contains("正文"), "{text}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn step_order_and_helpers() {
        // 步骤序号严格递增，steps_after 返回其后的全部步骤
        for (i, step) in PROCESS_STEPS.iter().enumerate() {
            assert_eq!(step_index(step), i as i32);
        }
        assert_eq!(steps_after(STEP_PREPARE).first().copied(), Some(STEP_EXTRACT));
        assert_eq!(steps_after(STEP_INDEX), &[STEP_EMBED, STEP_FINISH]);
        assert!(steps_after(STEP_FINISH).is_empty());
        assert_eq!(step_index("nope"), -1);
    }

    #[test]
    fn pipeline_extract_chunk_write_roundtrip() {
        // 文档处理管线（无文件 IO 部分）：提取文本持久化 → 切片 → 落库 → 从库读回重合，
        // 模拟「从切片 / 索引步骤重跑」的复用路径
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        let text = "# 安装\n\n下载后解压即可使用。\n\n# 卸载\n\n删除目录即可。";
        save_doc_text(&conn, "d1", text).expect("保存文本");
        assert_eq!(load_doc_text(&conn, "d1").unwrap().as_deref(), Some(text));

        let job = DocJob {
            doc_id: "d1".into(),
            kind: ingest::DocKind::Md,
            source_path: temp_dir("p").join("样本.md"),
            copy_path: temp_dir("p").join("样本.md"),
            store_copy: false,
            parent_max: 1024,
            child_max: 256,
            embedding: None,
        };
        let segments = chunk_doc_text(&job, &load_doc_text(&conn, "d1").unwrap().unwrap())
            .expect("切片");
        assert!(segments.len() >= 2, "两个章节应切成两段，实际 {}", segments.len());

        let fts_dir = temp_dir("p-fts");
        let vectors_dir = temp_dir("p-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &segments).expect("落库");

        // 从库读回的分段结构应能复原（children 归属 segment_id）
        let loaded = load_doc_segments(&conn, "d1").expect("读回分段");
        assert_eq!(loaded.len(), segments.len());
        assert_eq!(
            loaded.iter().map(|s| s.children.len()).sum::<usize>(),
            segments.iter().map(|s| s.children.len()).sum::<usize>()
        );
        assert!(loaded.iter().any(|s| s.title.contains("安装")));

        // 重复落库幂等（重新处理会再写一次：旧行清理后数量不变）
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &segments).expect("重复落库");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM doc_chunks WHERE doc_id = 'd1'", params![], |r| r.get(0))
            .unwrap();
        assert_eq!(count as usize, segments.iter().map(|s| s.children.len()).sum::<usize>());

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[test]
    fn reprocess_index_after_embed_and_search_windows() {
        // 复刻用户场景：导入（含 embed 向量落盘 .mvec）→ 检索（reader 存活）→
        // 重新处理再走 index（先删旧切片索引再写新）。Windows 上曾报「拒绝访问」：
        // 本测试在本机（win32）跑通即证明纯库内路径无共享句柄问题。
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        let fts_dir = temp_dir("reproc-fts");
        let vectors_dir = temp_dir("reproc-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());

        // 第一轮：切片落库 + 向量写入（模拟 embed 完成）
        let segments1 = sample_doc();
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &segments1).expect("首轮落库");
        let chunk_ids: Vec<String> = conn
            .prepare("SELECT id FROM doc_chunks WHERE doc_id = 'd1'")
            .unwrap()
            .query_map(params![], |r| r.get(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert!(!chunk_ids.is_empty());
        let vectors_in: Vec<(String, Vec<f32>)> = chunk_ids
            .iter()
            .map(|id| (id.clone(), vec![0.25f32, 0.5, -0.25, 1.0, 0.0, 0.125, -0.5, 0.75]))
            .collect();
        vectors.upsert_vectors(&conn, "m-repro", &vectors_in).expect("向量落盘");

        // 检索一轮（fts / vectors reader 均被实例化并留在状态里）
        let hits = fts.search("安装 解压", &chunk_ids, 5).expect("FTS 检索");
        assert!(!hits.is_empty(), "首轮检索应有命中");
        let _ = vectors
            .search(&conn, "m-repro", &[0.25f32, 0.5, -0.25, 1.0, 0.0, 0.125, -0.5, 0.75], 5, &chunk_ids)
            .expect("向量检索");

        // 第二轮（重新处理）：更少的新切片覆盖写
        let segments2 = vec![SegmentChunk {
            seq: 1,
            title: "安装（重跑）".into(),
            content: "重新处理后的单一分段。".into(),
            tokens: 10,
            children: vec![ChildChunk { seq: 1, title: "安装（重跑）".into(), content: "重新处理后的单一分片。".into(), tokens: 8 }],
        }];
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &segments2)
            .expect("重新处理 index 不应失败（拒绝访问回归守卫）");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM doc_chunks WHERE doc_id = 'd1'", params![], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let leftover: i64 = conn
            .query_row("SELECT COUNT(*) FROM doc_vectors", params![], |r| r.get(0))
            .unwrap();
        assert_eq!(leftover, 0, "旧向量行应已清空");

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[test]
    fn finish_doc_sets_status_and_chunk_count() {
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        let job = DocJob {
            doc_id: "d1".into(),
            kind: ingest::DocKind::Md,
            source_path: std::path::PathBuf::from("a.md"),
            copy_path: std::path::PathBuf::from("a.md"),
            store_copy: false,
            parent_max: 1024,
            child_max: 256,
            embedding: None,
        };
        let vectors_dir = temp_dir("finish-vecs");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        let ok_node = finish_doc(&conn, &mut vectors, &job, None, true, Some(5)).expect("成功收尾");
        assert_eq!(ok_node["status"], "ready");
        assert_eq!(ok_node["chunkCount"], 5);
        // 失败路径：清空 chunkCount、状态 failed
        let failed_node = finish_doc(&conn, &mut vectors, &job, None, false, None).expect("失败收尾");
        assert_eq!(failed_node["status"], "failed");
        assert!(failed_node.get("chunkCount").is_none());
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[test]
    fn fusion_weights_lift_for_literal_queries() {
        // 数字字面查询（型号 / 编号）词法权重抬升，普通语义查询向量优先
        assert_eq!(
            resolve_fusion_weights("权限细化设计中的边界"),
            (VECTOR_FUSION_WEIGHT, FTS_FUSION_WEIGHT)
        );
        assert_eq!(
            resolve_fusion_weights("UC-05 的权限合并规则"),
            (LITERAL_VECTOR_FUSION_WEIGHT, LITERAL_FTS_FUSION_WEIGHT)
        );
    }

    #[test]
    fn import_writes_segments_and_chunks_with_linkage() {
        let conn = test_db();
        let (dir, fts_dir) = write_sample(&conn);

        // 两段落库、三个子切片都挂上 segment_id
        let seg_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM doc_segments WHERE doc_id = 'd1'", params![], |r| r.get(0))
            .unwrap();
        assert_eq!(seg_count, 2);
        let linked: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM doc_chunks WHERE doc_id = 'd1' AND segment_id IS NOT NULL",
                params![],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(linked, 3);
        let seg_of_child: String = conn
            .query_row("SELECT segment_id FROM doc_chunks WHERE id = 'd1-chunk-2'", params![], |r| r.get(0))
            .unwrap();
        assert_eq!(seg_of_child, "d1-seg-1");

        // 默认全部启用 → 白名单 3 条
        assert_eq!(enabled_chunk_ids(&conn, "d1").unwrap().len(), 3);

        // 停用分段 1 → 其下两个子切片级联退出白名单
        conn.execute("UPDATE doc_segments SET enabled = 0 WHERE id = 'd1-seg-1'", params![]).unwrap();
        assert_eq!(
            enabled_chunk_ids(&conn, "d1").unwrap(),
            vec!["d1-chunk-3".to_string()]
        );

        // 恢复分段、单独停用子切片 2 → 白名单剩 2 条
        conn.execute("UPDATE doc_segments SET enabled = 1 WHERE id = 'd1-seg-1'", params![]).unwrap();
        conn.execute("UPDATE doc_chunks SET enabled = 0 WHERE id = 'd1-chunk-2'", params![]).unwrap();
        assert_eq!(enabled_chunk_ids(&conn, "d1").unwrap().len(), 2);

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&fts_dir);
    }

    #[test]
    fn load_state_includes_segments_and_linkage() {
        let conn = test_db();
        let (dir, fts_dir) = write_sample(&conn);
        let state = load_state(&conn).expect("读取状态");
        assert_eq!(state.doc_segments.len(), 2);
        assert_eq!(state.doc_segments[0]["title"], "安装");
        assert_eq!(state.doc_chunks.len(), 3);
        assert_eq!(state.doc_chunks[0]["segmentId"], "d1-seg-1");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&fts_dir);
    }

    #[test]
    fn segment_flags_diff_updates_enabled() {
        let conn = test_db();
        let (dir, fts_dir) = write_sample(&conn);
        let vectors_dir = temp_dir("vecs");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let payload: KbConfigPayload = serde_json::from_value(json!({
            "bases": [], "chunkPolicies": [], "recallPolicies": [],
            // 镜像语义：镜像里没有的节点会被级联删除，必须带上 d1 保住测试数据
            "docNodes": [
                { "id": "d1", "kind": "file", "name": "样本.md", "parentId": "root",
                  "status": "ready", "createdAt": 0, "data": {} }
            ],
            "docModels": null,
            "chunkFlags": [],
            "segmentFlags": [{ "id": "d1-seg-1", "enabled": false }]
        }))
        .expect("payload 合法");
        save_config(&conn, &mut fts, &mut vectors, &payload).expect("镜像回写");
        let enabled: i64 = conn
            .query_row("SELECT enabled FROM doc_segments WHERE id = 'd1-seg-1'", params![], |r| r.get(0))
            .unwrap();
        assert_eq!(enabled, 0);
        // 停用分段级联生效：白名单只剩段 2 的子切片
        assert_eq!(
            enabled_chunk_ids(&conn, "d1").unwrap(),
            vec!["d1-chunk-3".to_string()]
        );
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    /// 复现《权限细化设计文档》链路：知识库覆盖文档、多条权限分段中只有一条
    /// 写明「不涵盖范围」，提问「不涵盖哪些范围」必须把该分段全文注入上下文
    #[test]
    fn search_pipeline_recalls_negation_segment() {
        let conn = test_db();
        let dir = temp_dir("pipe");
        let fts_dir = temp_dir("pipe-fts");
        let vectors_dir = temp_dir("pipe-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());

        // 知识库（直接关联 d1）+ 召回策略 + 文档节点
        conn.execute(
            "INSERT INTO kb_bases (id, name, data) VALUES ('b1', '权限库', ?1)",
            params![serde_json::to_string(&json!({
                "id": "b1", "name": "权限库",
                "docIds": ["d1"], "folderIds": [],
                "recallPolicyId": "r1"
            }))
            .unwrap()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_recall_policies (id, name, data) VALUES ('r1', '标准', ?1)",
            params![serde_json::to_string(&json!({ "id": "r1", "name": "标准", "topK": 8 })).unwrap()],
        )
        .unwrap();
        // 切片策略绑定 embedding 模型 → 向量通道开启
        conn.execute(
            "INSERT INTO kb_chunk_policies (id, name, data) VALUES ('cp1', '默认', ?1)",
            params![serde_json::to_string(&json!({ "id": "cp1", "name": "默认", "embeddingModelId": "emb-1" })).unwrap()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
             VALUES ('d1', 'file', '权限细化设计文档.docx', 'root', 'ready', 0, ?1)",
            params![serde_json::to_string(&json!({
                "id": "d1", "kind": "file", "name": "权限细化设计文档.docx",
                "parentId": "root", "status": "ready", "chunkPolicyId": "cp1",
                "createdAt": 0
            }))
            .unwrap()],
        )
        .unwrap();

        // 三条权限相关分段，目标段写明「不涵盖范围」；其余段不含该词（模拟真实文档形态：
        // 大量分段共享「权限」「服务端」等高频词）
        let segments = [
            ("d1-seg-1", 1, "权限模型", "权限细化要求判定全部在服务端完成，前端菜单仅做展示控制。", vec![
                ("d1-chunk-1", "权限细化要求判定全部在服务端完成，前端菜单仅做展示控制。"),
            ]),
            ("d1-seg-2", 2, "角色授权", "系统内置管理员、审批人、普通员工三类角色，权限按角色分配。", vec![
                ("d1-chunk-2", "系统内置管理员、审批人、普通员工三类角色，权限按角色分配。"),
            ]),
            ("d1-seg-3", 3, "服务端兜底", "权限判定全部在服务端完成，前端菜单按钮仅做展示。本设计不涵盖范围：数据导出权限、外部系统对接权限由专项规范另行约束。", vec![
                ("d1-chunk-3", "权限判定全部在服务端完成，前端菜单按钮仅做展示。"),
                ("d1-chunk-4", "本设计不涵盖范围：数据导出权限、外部系统对接权限由专项规范另行约束。"),
            ]),
        ];
        let mut fts_docs: Vec<FtsDoc> = Vec::new();
        for (seg_id, seq, title, content, children) in segments {
            conn.execute(
                "INSERT INTO doc_segments (id, doc_id, seq, title, content, tokens, enabled)
                 VALUES (?1, 'd1', ?2, ?3, ?4, 60, 1)",
                params![seg_id, seq as i64, title, content],
            )
            .unwrap();
            for (chunk_id, chunk_content) in children {
                conn.execute(
                    "INSERT INTO doc_chunks (id, doc_id, seq, title, content, tokens, enabled, segment_id)
                     VALUES (?1, 'd1', 0, ?2, ?3, 30, 1, ?4)",
                    params![chunk_id, title, chunk_content, seg_id],
                )
                .unwrap();
                fts_docs.push(FtsDoc {
                    chunk_id: chunk_id.into(),
                    doc_id: "d1".into(),
                    title: title.into(),
                    content: chunk_content.into(),
                    doc_name: String::new(),
                    folder_path: String::new(),
                    context: String::new(),
                });
            }
        }
        // 填充片（无分段归属，模拟真实库的其他文档内容）：稀释「细化」等
        // 区分词的文档频率，使区分词轮与真实形态一致（df 比例 <30% 保留）
        let fillers = [
            ("d1-chunk-p1", "会议纪要", "周三例会讨论了季度目标与人员安排。"),
            ("d1-chunk-p2", "发布公告", "系统将于周末进行例行维护，期间服务短暂不可用。"),
            ("d1-chunk-p3", "培训通知", "新员工入职培训安排在下周一上午进行。"),
        ];
        for (chunk_id, title, content) in fillers {
            conn.execute(
                "INSERT INTO doc_chunks (id, doc_id, seq, title, content, tokens, enabled, segment_id)
                 VALUES (?1, 'd1', 0, ?2, ?3, 20, 1, NULL)",
                params![chunk_id, title, content],
            )
            .unwrap();
            fts_docs.push(FtsDoc {
                chunk_id: chunk_id.into(),
                doc_id: "d1".into(),
                title: title.into(),
                content: content.into(),
                doc_name: String::new(),
                folder_path: String::new(),
                context: String::new(),
            });
        }
        fts.upsert_chunks(&fts_docs).unwrap();

        // 向量通道数据：目标子片（chunk-4，即「不涵盖范围」所在片）注入与查询
        // 完全一致的向量 → 向量通道同排第 1，加权融合后目标分段稳居首位
        vectors
            .upsert_vectors(
                &conn,
                "emb-1",
                &[("d1-chunk-4".to_string(), vec![0.9f32, 0.1])],
            )
            .expect("写入向量");
        let mut query_vectors: HashMap<String, Vec<f32>> = HashMap::new();
        query_vectors.insert("emb-1".to_string(), vec![0.9, 0.1]);

        let input = SearchInput {
            query: "不涵盖哪些范围 权限细化设计".into(),
            base_ids: vec!["b1".into()],
            top_n: 5,
            budget_tokens: 2400,
            mode: "auto".into(),
            diagnose: false,
        };
        let (plans, skipped, _providers) = search_prepare(&conn, &input).expect("prepare");
        assert!(skipped.is_empty(), "范围应覆盖 d1");
        let batches =
            search_execute(&conn, &fts, &mut vectors, &plans, &input, &query_vectors).expect("execute");
        // 无 Reranker 绑定时跳过重排（search_rerank 保持融合排序）
        let outcome = search_finalize(&input, &plans, skipped, batches);
        assert!(!outcome.hits.is_empty(), "应注入命中分段");
        assert!(
            outcome.hits[0].content.contains("不涵盖"),
            "排名第 1 的注入分段应含「不涵盖范围」，实际 {}",
            outcome.hits[0].title
        );
        assert_eq!(outcome.hits[0].segment_id.as_deref(), Some("d1-seg-3"));
        // 双通道加权融合：向量命中的目标分段稳居第 1；词法池（区分词 coord）
        // 跟随注入——短语独中不再把其他候选全部挤掉（此前会从 5 条缩成 1 条）
        assert!(
            outcome.hits.len() >= 2,
            "目标分段置顶后词法候选应跟随注入，实际 {}",
            outcome.hits.len()
        );
        // 短语独中时只注入目标分段是预期行为；预算容纳多条另用宽查询验证——
        // 单词「权限」走 AND 命中全部分段，预算 2400 下应注入 ≥2 条
        // （此前预算下限 1200 配 1024-token 分段只装得下一条，排名第 2 的
        // 相关分段会被裁掉——表现为「明明有却找不到」）
        let wide = SearchInput {
            query: "权限".into(),
            base_ids: vec!["b1".into()],
            top_n: 5,
            budget_tokens: 2400,
            mode: "auto".into(),
            diagnose: false,
        };
        let (plans_wide, skipped_wide, _) = search_prepare(&conn, &wide).expect("prepare");
        let batches_wide =
            search_execute(&conn, &fts, &mut vectors, &plans_wide, &wide, &query_vectors)
                .expect("execute");
        let outcome_wide = search_finalize(&wide, &plans_wide, skipped_wide, batches_wide);
        assert!(
            outcome_wide.hits.len() >= 2,
            "预算 2400 应容纳多条分段注入，实际 {}",
            outcome_wide.hits.len()
        );

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    /// 元数据短语加成：默认关零变化；开启后预重排与重排后各用一档常数
    #[test]
    fn metadata_phrase_bonus_respects_switch_and_stage() {
        assert_eq!(metadata_phrase_bonus(true, false, false), 0.0, "默认关：不加分");
        assert_eq!(metadata_phrase_bonus(true, false, true), 0.0, "默认关：重排后也不加");
        assert_eq!(metadata_phrase_bonus(false, true, false), 0.0, "无短语命中不加分");
        assert_eq!(metadata_phrase_bonus(true, true, false), METADATA_PHRASE_BONUS);
        assert_eq!(metadata_phrase_bonus(true, true, true), METADATA_PHRASE_RERANK_BONUS);
        assert!(
            METADATA_PHRASE_BONUS < TITLE_PHRASE_BONUS,
            "元数据短语弱于标题短语（放行级信号）"
        );
    }

    /// 跨库合并按 `segmentId ?? chunkId` 去重：同一分段在两个库各命中不同子切片
    /// 时只注入一条（保留分高者），被合并的那条在诊断里标为「重复分段」
    #[test]
    fn search_finalize_dedupes_across_bases_by_segment() {
        fn candidate(chunk: &str, segment: Option<&str>, score: f32) -> Candidate {
            Candidate {
                chunk_id: chunk.into(),
                chunk_seq: 2,
                segment_id: segment.map(String::from),
                segment_seq: segment.map(|_| 1),
                doc_id: "d1".into(),
                doc_name: "文档.md".into(),
                title: "标题".into(),
                content: "正文".into(),
                context: String::new(),
                tokens: 10,
                fused_score: score,
                coverage: 1.0,
                title_phrase_hit: false,
                doc_name_phrase_hit: false,
                folder_phrase_hit: false,
                card_coverage: 0.0,
                card_phrase_hit: false,
                vector_score: 0.0,
                vector_caliber: VectorCaliber::None,
            }
        }
        fn batch(base_name: &str, items: Vec<Candidate>) -> CandidateBatch {
            let records = items.iter().map(|item| item.diagnosis(true, None)).collect();
            CandidateBatch {
                items,
                reranker_model_id: None,
                metadata_phrase_bonus: false,
                diagnosis: Some(BaseDiagnosis {
                    base_name: base_name.into(),
                    candidates: records,
                    best_coverage: 1.0,
                    convergence_cutoff: None,
                    thresholds: RecallThresholds::default().diagnosis(),
                }),
            }
        }
        let input = SearchInput {
            query: "权限".into(),
            base_ids: Vec::new(),
            top_n: 5,
            budget_tokens: 10_000,
            mode: "auto".into(),
            diagnose: true,
        };
        let outcome = search_finalize(
            &input,
            &[],
            Vec::new(),
            vec![
                batch("库A", vec![candidate("c1", Some("s1"), 0.9)]),
                batch(
                    "库B",
                    vec![candidate("c2", Some("s1"), 0.8), candidate("c3", Some("s2"), 0.6)],
                ),
            ],
        );
        assert_eq!(outcome.hits.len(), 2, "同分段只注入一条");
        assert_eq!(outcome.hits[0].chunk_id, "c1");
        assert_eq!(outcome.hits[0].chunk_seq, 2, "命中分片序号随 hit 下发");
        assert_eq!(outcome.hits[0].segment_seq, Some(1));
        assert_eq!(outcome.hits[1].chunk_id, "c3");
        let bases = outcome.diagnosis.expect("诊断").bases;
        assert!(bases[0].candidates[0].kept, "高分候选保留");
        let duplicate = bases[1]
            .candidates
            .iter()
            .find(|record| record.chunk_id == "c2")
            .expect("被合并候选仍在诊断里");
        assert!(!duplicate.kept);
        assert_eq!(duplicate.drop_reason, Some(DropReason::Duplicate));
    }

    /// 复现红线一：知识库中不存在相关内容的提问（「什么是慢阻肺」）不得
    /// 拼凑无关分段注入——词法零覆盖 + 向量低相似度 → 候选为空，走零命中分支
    #[test]
    fn unrelated_query_returns_no_hits() {
        let conn = test_db();
        let dir = temp_dir("gate");
        let fts_dir = temp_dir("gate-fts");
        let vectors_dir = temp_dir("gate-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        conn.execute(
            "INSERT INTO kb_bases (id, name, data) VALUES ('b1', '权限库', ?1)",
            params![serde_json::to_string(&json!({
                "id": "b1", "name": "权限库",
                "docIds": ["d1"], "folderIds": [], "recallPolicyId": "r1"
            }))
            .unwrap()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_recall_policies (id, name, data) VALUES ('r1', '标准', ?1)",
            params![serde_json::to_string(&json!({ "id": "r1", "name": "标准", "topK": 8 })).unwrap()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_chunk_policies (id, name, data) VALUES ('cp1', '默认', ?1)",
            params![serde_json::to_string(&json!({ "id": "cp1", "name": "默认", "embeddingModelId": "emb-1" })).unwrap()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
             VALUES ('d1', 'file', '权限细化设计文档.docx', 'root', 'ready', 0, ?1)",
            params![serde_json::to_string(&json!({
                "id": "d1", "kind": "file", "name": "权限细化设计文档.docx",
                "parentId": "root", "status": "ready", "chunkPolicyId": "cp1", "createdAt": 0
            }))
            .unwrap()],
        )
        .unwrap();
        let segments = [
            ("d1-seg-1", 1, "权限模型", "权限细化要求判定全部在服务端完成，前端菜单仅做展示控制。", vec![("d1-chunk-1", "权限细化要求判定全部在服务端完成，前端菜单仅做展示控制。")]),
            ("d1-seg-2", 2, "角色授权", "系统内置管理员、审批人、普通员工三类角色，权限按角色分配。", vec![("d1-chunk-2", "系统内置管理员、审批人、普通员工三类角色，权限按角色分配。")]),
            ("d1-seg-3", 3, "服务端兜底", "权限判定全部在服务端完成，前端菜单按钮仅做展示。本设计不涵盖范围：数据导出权限、外部系统对接权限由专项规范另行约束。", vec![("d1-chunk-3", "权限判定全部在服务端完成，前端菜单按钮仅做展示。"), ("d1-chunk-4", "本设计不涵盖范围：数据导出权限、外部系统对接权限由专项规范另行约束。")]),
        ];
        let mut fts_docs: Vec<FtsDoc> = Vec::new();
        for (seg_id, seq, title, content, children) in segments {
            conn.execute(
                "INSERT INTO doc_segments (id, doc_id, seq, title, content, tokens, enabled)
                 VALUES (?1, 'd1', ?2, ?3, ?4, 60, 1)",
                params![seg_id, seq as i64, title, content],
            )
            .unwrap();
            for (chunk_id, chunk_content) in children {
                conn.execute(
                    "INSERT INTO doc_chunks (id, doc_id, seq, title, content, tokens, enabled, segment_id)
                     VALUES (?1, 'd1', 0, ?2, ?3, 30, 1, ?4)",
                    params![chunk_id, title, chunk_content, seg_id],
                )
                .unwrap();
                fts_docs.push(FtsDoc {
                    chunk_id: chunk_id.into(),
                    doc_id: "d1".into(),
                    title: title.into(),
                    content: chunk_content.into(),
                    doc_name: String::new(),
                    folder_path: String::new(),
                    context: String::new(),
                });
            }
        }
        fts.upsert_chunks(&fts_docs).unwrap();
        // 向量通道：无关查询的查询向量与切片向量低相似度（近似正交 → 余弦接近 0）
        vectors
            .upsert_vectors(
                &conn,
                "emb-1",
                &[
                    ("d1-chunk-1".to_string(), vec![1.0f32, 0.0]),
                    ("d1-chunk-2".to_string(), vec![1.0f32, 0.0]),
                    ("d1-chunk-3".to_string(), vec![1.0f32, 0.0]),
                    ("d1-chunk-4".to_string(), vec![1.0f32, 0.0]),
                ],
            )
            .expect("写入向量");
        let mut query_vectors: HashMap<String, Vec<f32>> = HashMap::new();
        // 正交方向（与切片向量余弦 0 < 0.55），同时向量通道仍会返回最近邻候选
        query_vectors.insert("emb-1".to_string(), vec![0.0, 1.0]);

        let input = SearchInput {
            query: "什么是慢阻肺".into(),
            base_ids: vec!["b1".into()],
            top_n: 5,
            budget_tokens: 2400,
            mode: "auto".into(),
            diagnose: false,
        };
        let (plans, skipped, _) = search_prepare(&conn, &input).expect("prepare");
        let batches =
            search_execute(&conn, &fts, &mut vectors, &plans, &input, &query_vectors).expect("execute");
        let outcome = search_finalize(&input, &plans, skipped, batches);
        assert!(
            outcome.hits.is_empty(),
            "无关查询不得注入任何分段，实际命中 {:?}",
            outcome.hits.iter().map(|h| (&h.title, h.score)).collect::<Vec<_>>()
        );
        assert_eq!(outcome.dropped, 0, "无关查询不计入预算裁减（应走零命中分支）");

        // 对照：相关问题仍正常召回
        let related = SearchInput {
            query: "权限细化设计 范围与边界".into(),
            base_ids: vec!["b1".into()],
            top_n: 5,
            budget_tokens: 2400,
            mode: "auto".into(),
            diagnose: false,
        };
        let (plans2, skipped2, _) = search_prepare(&conn, &related).expect("prepare");
        let mut query_vectors2: HashMap<String, Vec<f32>> = HashMap::new();
        query_vectors2.insert("emb-1".to_string(), vec![1.0, 0.0]);
        let batches2 =
            search_execute(&conn, &fts, &mut vectors, &plans2, &related, &query_vectors2)
                .expect("execute");
        let outcome2 = search_finalize(&related, &plans2, skipped2, batches2);
        assert!(!outcome2.hits.is_empty(), "相关问题应正常召回");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    /* ============ 红线纳入文档名（阶段 0 · 0.2） ============ */

    /// 检索夹具：知识库 b1 → 若干文档，FTS 条目的 doc_name 字段按 `fts_doc_name`
    /// 写入（空串 = 旧口径未写文档名）；无向量通道
    struct FixtureDoc {
        doc_id: &'static str,
        name: &'static str,
        fts_doc_name: &'static str,
        /// (分段标题, [子切片正文])
        segments: Vec<(&'static str, Vec<&'static str>)>,
    }

    struct SearchFixture {
        conn: Connection,
        fts: FtsIndex,
        vectors: VectorStore,
        fts_dir: std::path::PathBuf,
        vectors_dir: std::path::PathBuf,
        /// 查询向量（按 embedding 模型；空 = 无向量通道）
        query_vectors: HashMap<String, Vec<f32>>,
    }

    fn search_fixture_with(docs: &[FixtureDoc]) -> SearchFixture {
        let conn = test_db();
        let fts_dir = temp_dir("doc-name-fts");
        let vectors_dir = temp_dir("doc-name-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        let doc_ids: Vec<&str> = docs.iter().map(|doc| doc.doc_id).collect();
        conn.execute(
            "INSERT INTO kb_bases (id, name, data) VALUES ('b1', '制度库', ?1)",
            params![json!({
                "id": "b1", "name": "制度库",
                "docIds": doc_ids, "folderIds": [], "recallPolicyId": "r1"
            })
            .to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_recall_policies (id, name, data) VALUES ('r1', '标准', ?1)",
            params![json!({ "id": "r1", "name": "标准", "topK": 8 }).to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_chunk_policies (id, name, data) VALUES ('cp1', '默认', ?1)",
            params![json!({ "id": "cp1", "name": "默认" }).to_string()],
        )
        .unwrap();
        let mut fts_docs: Vec<FtsDoc> = Vec::new();
        for doc in docs {
            conn.execute(
                "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
                 VALUES (?1, 'file', ?2, 'root', 'ready', 0, ?3)",
                params![doc.doc_id, doc.name, json!({
                    "id": doc.doc_id, "kind": "file", "name": doc.name,
                    "parentId": "root", "status": "ready", "chunkPolicyId": "cp1", "createdAt": 0
                })
                .to_string()],
            )
            .unwrap();
            for (seq, (title, contents)) in doc.segments.iter().enumerate() {
                let segment_id = format!("{}-seg-{}", doc.doc_id, seq + 1);
                conn.execute(
                    "INSERT INTO doc_segments (id, doc_id, seq, title, content, tokens, enabled)
                     VALUES (?1, ?2, ?3, ?4, ?5, 40, 1)",
                    params![segment_id, doc.doc_id, (seq + 1) as i64, title, contents.join("")],
                )
                .unwrap();
                for (index, content) in contents.iter().enumerate() {
                    let chunk_id = format!("{}-chunk-{}-{}", doc.doc_id, seq + 1, index + 1);
                    conn.execute(
                        "INSERT INTO doc_chunks (id, doc_id, seq, title, content, tokens, enabled, segment_id)
                         VALUES (?1, ?2, 0, ?3, ?4, 20, 1, ?5)",
                        params![chunk_id, doc.doc_id, title, content, segment_id],
                    )
                    .unwrap();
                    fts_docs.push(FtsDoc {
                        chunk_id,
                        doc_id: doc.doc_id.to_string(),
                        title: title.to_string(),
                        content: content.to_string(),
                        doc_name: doc.fts_doc_name.to_string(),
                        folder_path: String::new(),
                        context: String::new(),
                    });
                }
            }
        }
        fts.upsert_chunks(&fts_docs).unwrap();
        SearchFixture {
            conn,
            fts,
            vectors,
            fts_dir,
            vectors_dir,
            query_vectors: HashMap::new(),
        }
    }

    /// 单文档夹具：d1「差旅管理办法.md」，两段的标题与正文都不含文档名里的词
    fn travel_doc(fts_doc_name: &'static str) -> FixtureDoc {
        FixtureDoc {
            doc_id: "d1",
            name: "差旅管理办法.md",
            fts_doc_name,
            segments: vec![
                ("住宿标准", vec!["一线城市住宿标准为每晚四百元，二线城市三百元。"]),
                ("交通与审批", vec!["高铁一律二等座，飞机需提前三天审批。"]),
            ],
        }
    }

    fn reimbursement_doc() -> FixtureDoc {
        FixtureDoc {
            doc_id: "d2",
            name: "费用报销制度.md",
            fts_doc_name: "费用报销制度.md",
            segments: vec![(
                "报销流程",
                vec!["员工出差后需在十个工作日内提交报销单并附发票原件。"],
            )],
        }
    }

    /// 只与「报销流程需要哪些材料」共享「材料」一个词：被词法通道召回但覆盖率
    /// 不足红线（1/5 < 0.25），用于区分「未被召回」与「被红线剔除」两种情形
    fn lodging_doc() -> FixtureDoc {
        FixtureDoc {
            doc_id: "d3",
            name: "住宿规定.md",
            fts_doc_name: "住宿规定.md",
            segments: vec![("入住办理", vec!["办理入住需提交身份证件材料。"])],
        }
    }

    impl SearchFixture {
        fn run(&mut self, query: &str) -> SearchOutcome {
            self.run_with(query, false, 5, 2400)
        }

        /// 诊断模式 / 自定义 topN 与预算（诊断与阈值标定用）
        fn run_with(
            &mut self,
            query: &str,
            diagnose: bool,
            top_n: usize,
            budget_tokens: usize,
        ) -> SearchOutcome {
            let input = SearchInput {
                query: query.into(),
                base_ids: vec!["b1".into()],
                top_n,
                budget_tokens,
                mode: "auto".into(),
                diagnose,
            };
            let (plans, skipped, _) = search_prepare(&self.conn, &input).expect("prepare");
            let batches = search_execute(
                &self.conn,
                &mut self.fts,
                &mut self.vectors,
                &plans,
                &input,
                &self.query_vectors,
            )
            .expect("execute");
            search_finalize(&input, &plans, skipped, batches)
        }

        /// 打开向量通道：切片策略绑定 embedding 模型、写入切片向量与查询向量
        fn enable_vectors(&mut self, pairs: &[(&str, Vec<f32>)], query: Vec<f32>) {
            self.conn
                .execute(
                    "UPDATE kb_chunk_policies SET data = ?1 WHERE id = 'cp1'",
                    params![json!({ "id": "cp1", "name": "默认", "embeddingModelId": "emb-1" }).to_string()],
                )
                .unwrap();
            let provider = json!({
                "id": "p1", "name": "P", "enabled": true, "baseUrl": "https://api.example.com/v1",
                "apiFormat": "chat-completions", "apiKey": "k",
                "models": [
                    { "id": "emb-1", "modelId": "text-emb", "category": "embedding", "enabled": true }
                ]
            });
            self.conn
                .execute(
                    "INSERT INTO providers (id, name, position, data) VALUES ('p1', 'P', 0, ?1)",
                    params![provider.to_string()],
                )
                .unwrap();
            let owned: Vec<(String, Vec<f32>)> =
                pairs.iter().map(|(id, vector)| (id.to_string(), vector.clone())).collect();
            self.vectors.upsert_vectors(&self.conn, "emb-1", &owned).expect("写入向量");
            self.query_vectors.insert("emb-1".into(), query);
        }

        /// 改写召回策略的每库 topK（数量截断场景）
        fn set_top_k(&self, top_k: usize) {
            self.conn
                .execute(
                    "UPDATE kb_recall_policies SET data = ?1 WHERE id = 'r1'",
                    params![json!({ "id": "r1", "name": "标准", "topK": top_k }).to_string()],
                )
                .unwrap();
        }

        fn cleanup(self) {
            let _ = std::fs::remove_dir_all(&self.fts_dir);
            let _ = std::fs::remove_dir_all(&self.vectors_dir);
        }
    }

    /// 相关性红线（阶段 0 · 0.2）：纯文档名提问此前被红线剔除（X2）——
    /// haystack 不含文档名，正文覆盖率不足即丢弃。文档名进 haystack 后纯文档名
    /// 查询通过；无关查询仍零命中
    #[test]
    fn doc_name_query_passes_relevance_redline() {
        let mut fixture = search_fixture_with(&[travel_doc("差旅管理办法.md")]);
        let outcome = fixture.run("差旅管理办法说了什么");
        assert!(!outcome.hits.is_empty(), "纯文档名查询应通过红线，实际零命中");
        assert!(outcome
            .hits
            .iter()
            .all(|hit| hit.doc_id == "d1" && hit.doc_name == "差旅管理办法.md"));
        assert_eq!(outcome.dropped, 0);
        // 去掉文件扩展名 / 换个问法同样通过
        let outcome = fixture.run("差旅管理办法主要包括哪些内容");
        assert!(!outcome.hits.is_empty());

        // 无关查询仍零命中
        let outcome = fixture.run("什么是慢阻肺");
        assert!(outcome.hits.is_empty(), "无关查询不得放行：{:?}", outcome.hits);
        let outcome = fixture.run("公司年报什么时候发布");
        assert!(outcome.hits.is_empty(), "无关查询不得放行：{:?}", outcome.hits);

        // 对照：FTS 条目没写文档名 → 词法通道召不回（放行的候选来自 doc_name 字段召回）
        let mut legacy = search_fixture_with(&[travel_doc("")]);
        let outcome = legacy.run("差旅管理办法说了什么");
        assert!(outcome.hits.is_empty(), "无 doc_name 字段时纯文档名查询无候选：{:?}", outcome.hits);
        fixture.cleanup();
        legacy.cleanup();
    }

    /// 文档名短语命中是跨文档收敛的豁免信号：另一份文档覆盖率明显更高时，
    /// 只被文档名点名的文档不因正文覆盖率低而被剔除
    #[test]
    fn doc_name_phrase_hit_survives_cross_document_convergence() {
        let fixture = search_fixture_with(&[
            FixtureDoc {
                doc_id: "d1",
                name: "差旅.md",
                fts_doc_name: "差旅.md",
                segments: vec![("住宿标准", vec!["一线城市住宿标准为每晚四百元，二线城市三百元。"])],
            },
            FixtureDoc {
                doc_id: "d2",
                name: "费用报销制度.md",
                fts_doc_name: "费用报销制度.md",
                segments: vec![("报销流程", vec!["员工出差后需在十个工作日内提交报销单并附发票原件。"])],
            },
        ]);
        let mut fixture = fixture;
        let outcome = fixture.run("差旅 报销流程需要哪些材料");
        let docs: Vec<&str> = outcome.hits.iter().map(|hit| hit.doc_id.as_str()).collect();
        assert_eq!(docs, vec!["d2", "d1"], "报销文档覆盖率最高排前，被文档名点名的差旅文档豁免保留");
        // 对照：去掉「差旅」后 d1 只是碰巧共享「材料」类通用词的弱命中 → 被收敛剔除
        let outcome = fixture.run("报销流程需要哪些材料");
        assert!(outcome.hits.iter().all(|hit| hit.doc_id == "d2"), "实际 {:?}",
            outcome.hits.iter().map(|hit| &hit.doc_id).collect::<Vec<_>>());
        fixture.cleanup();
    }

    /* ============ 检索诊断输出（阶段 0 · 0.3） ============ */

    #[test]
    fn diagnose_reports_redline_and_kept_candidates() {
        let mut fixture = search_fixture_with(&[reimbursement_doc(), lodging_doc()]);
        let outcome = fixture.run_with("报销流程需要哪些材料", true, 5, 2400);
        let diagnosis = outcome.diagnosis.as_ref().expect("诊断模式必须返回 diagnosis");
        assert!(!diagnosis.relevance_terms.is_empty());
        assert_eq!(diagnosis.bases.len(), 1);
        let base = &diagnosis.bases[0];
        assert_eq!(base.base_name, "制度库");
        // d3 只共享「材料」（覆盖率 0.2 < 0.25）→ 被召回但被红线剔除；d2 保留
        let redline: Vec<&CandidateDiagnosis> = base
            .candidates
            .iter()
            .filter(|record| record.drop_reason == Some(DropReason::Redline))
            .collect();
        assert_eq!(redline.len(), 1, "{:?}", base.candidates);
        assert_eq!(redline[0].doc_id, "d3");
        assert!(!redline[0].kept);
        assert!(redline[0].coverage > 0.0 && redline[0].coverage < 0.25, "覆盖率 {}", redline[0].coverage);
        let kept: Vec<&CandidateDiagnosis> =
            base.candidates.iter().filter(|record| record.kept).collect();
        assert_eq!(kept.len(), 1);
        let record = kept[0];
        assert_eq!(record.doc_id, "d2");
        assert_eq!(record.segment_id.as_deref(), Some("d2-seg-1"));
        assert_eq!(record.segment_seq, Some(1), "命中分片序号");
        assert!(record.coverage >= 0.25);
        assert!(record.drop_reason.is_none());
        assert_eq!(outcome.hits.len(), 1);
        fixture.cleanup();
    }

    #[test]
    fn diagnose_reports_convergence_drops() {
        let fixture = search_fixture_with(&[
            FixtureDoc {
                doc_id: "d1",
                name: "记录表单格式.xlsx",
                fts_doc_name: "记录表单格式.xlsx",
                segments: vec![("记录表单格式", vec!["记录表单格式包括审批单与台账两部分。"])],
            },
            FixtureDoc {
                doc_id: "d2",
                name: "权限设计.docx",
                fts_doc_name: "权限设计.docx",
                segments: vec![("权限模型", vec!["系统记录操作日志，导出格式为 Excel。"])],
            },
        ]);
        let mut fixture = fixture;
        let outcome = fixture.run_with("记录表单格式是什么样的", true, 5, 2400);
        let base = &outcome.diagnosis.as_ref().expect("诊断").bases[0];
        assert_eq!(base.best_coverage, 1.0);
        assert_eq!(base.convergence_cutoff, Some(0.5), "收敛已启用");
        let weak = base
            .candidates
            .iter()
            .find(|record| record.doc_id == "d2")
            .expect("弱命中候选应出现在诊断里");
        assert!(!weak.kept);
        assert_eq!(weak.drop_reason, Some(DropReason::Convergence));
        // 只共享「记录」「格式」两个通用词，未被误判为红线剔除
        assert!(weak.coverage >= 0.25 && weak.coverage < 0.5);
        assert!(outcome.hits.iter().all(|hit| hit.doc_id == "d1"));
        fixture.cleanup();
    }

    #[test]
    fn diagnose_reports_topk_and_budget_drops() {
        // 每库 topK 截断：词法通道与向量通道各 top_k 条，命中不同切片时融合候选数
        // 超过 topK——截断一份。用确定性构造：A 的分段标题整串命中（BM25 最高，
        // 词法 rank 0），B 只在文档名命中但有与查询同向的向量（向量 rank 0）
        let mut fixture = search_fixture_with(&[
            FixtureDoc {
                doc_id: "d1",
                name: "差旅管理办法.md",
                fts_doc_name: "差旅管理办法.md",
                segments: vec![("差旅管理办法", vec!["一线城市住宿标准为每晚四百元。"])],
            },
            FixtureDoc {
                doc_id: "d2",
                name: "差旅管理办法附件.docx",
                fts_doc_name: "差旅管理办法附件.docx",
                segments: vec![("附件说明", vec!["附件包含台账模板。"])],
            },
        ]);
        fixture.enable_vectors(
            &[
                ("d1-chunk-1-1", vec![0.0, 1.0]),
                ("d2-chunk-1-1", vec![1.0, 0.0]),
            ],
            vec![1.0, 0.0],
        );
        fixture.set_top_k(1);
        let outcome = fixture.run_with("差旅管理办法", true, 5, 2400);
        let base = outcome.diagnosis.as_ref().expect("诊断").bases[0].clone();
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(
            base.candidates.iter().filter(|record| record.drop_reason == Some(DropReason::TopK)).count(),
            1,
            "{:?}",
            base.candidates
        );
        assert_eq!(base.candidates.iter().filter(|record| record.kept).count(), 1);

        // 全局 topN 截断（每库 8 条候选，topN = 1）
        fixture.set_top_k(8);
        let outcome = fixture.run_with("差旅管理办法", true, 1, 2400);
        let base = outcome.diagnosis.as_ref().expect("诊断").bases[0].clone();
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(
            base.candidates.iter().filter(|record| record.drop_reason == Some(DropReason::TopK)).count(),
            1,
            "超出 topN 的候选记为数量截断"
        );

        // 预算不足（每个分段 40 tokens + 24 包装 = 64，预算只够一条）
        let outcome = fixture.run_with("差旅管理办法", true, 5, 64);
        let base = outcome.diagnosis.as_ref().expect("诊断").bases[0].clone();
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(outcome.dropped, 1);
        assert_eq!(
            base.candidates.iter().filter(|record| record.drop_reason == Some(DropReason::Budget)).count(),
            1
        );
        fixture.cleanup();
    }

    #[test]
    fn diagnose_is_absent_without_flag() {
        let mut fixture = search_fixture_with(&[travel_doc("差旅管理办法.md")]);
        let outcome = fixture.run("差旅管理办法说了什么");
        assert!(outcome.diagnosis.is_none(), "非诊断路径不产出诊断记录");
        let value = serde_json::to_value(&outcome).expect("序列化");
        assert!(value.get("diagnosis").is_none(), "非诊断结果不携带 diagnosis 键（向后兼容）");
        fixture.cleanup();
    }

    #[test]
    fn redline_and_convergence_pure_functions() {
        let defaults = RecallThresholds::default();
        // 红线：任一路信号达标即相关（覆盖率 / 余弦门槛已成为参数）
        assert!(
            passes_redline(true, 0.0, false, false, false, 0.0, 0.25, 0.5),
            "有效词为空视为相关"
        );
        assert!(passes_redline(false, 0.25, false, false, false, 0.0, 0.25, 0.5), "覆盖率达标");
        assert!(!passes_redline(false, 0.249, false, false, false, 0.0, 0.25, 0.5), "覆盖率不足");
        assert!(passes_redline(false, 0.0, true, false, false, 0.0, 0.25, 0.5), "标题短语命中");
        assert!(passes_redline(false, 0.0, false, true, false, 0.0, 0.25, 0.5), "文档名短语命中");
        assert!(
            passes_redline(false, 0.0, false, false, true, 0.0, 0.25, 0.5),
            "文件夹路径短语命中"
        );
        assert!(passes_redline(false, 0.0, false, false, false, 0.5, 0.25, 0.5), "语义达标");
        assert!(!passes_redline(false, 0.0, false, false, false, 0.499, 0.25, 0.5), "语义不足");
        // 策略覆盖阈值：覆盖率 0.3 时 0.28 不再达标
        assert!(
            !passes_redline(false, 0.28, false, false, false, 0.0, 0.3, 0.5),
            "策略覆盖率门槛生效"
        );
        // 卡片口径余弦门槛独立：同一余弦在不同口径下结论可不同
        assert!(
            !passes_redline(false, 0.0, false, false, false, 0.55, 0.25, 0.6),
            "卡片口径门槛生效"
        );
        let card_thresholds = RecallThresholds { vector_floor_card: 0.6, ..defaults };
        assert_eq!(card_thresholds.vector_floor_for(VectorCaliber::Card), 0.6);
        assert_eq!(card_thresholds.vector_floor_for(VectorCaliber::Legacy), 0.5);
        assert_eq!(card_thresholds.vector_floor_for(VectorCaliber::None), 0.5);

        // 收敛截止线
        assert_eq!(convergence_cutoff(0.49, &defaults), None);
        assert_eq!(convergence_cutoff(0.5, &defaults), Some(0.25));
        assert!((convergence_cutoff(0.6, &defaults).unwrap() - 0.3).abs() < 1e-6);
        assert_eq!(convergence_cutoff(1.0, &defaults), Some(0.5));

        // 收敛存活：覆盖率过线，或标题 / 文档名 / 文件夹短语 / 语义信号豁免
        assert!(survives_convergence(0.3, false, false, false, 0.0, 0.5, 0.3));
        assert!(!survives_convergence(0.29, false, false, false, 0.0, 0.5, 0.3));
        assert!(survives_convergence(0.0, true, false, false, 0.0, 0.5, 0.3));
        assert!(survives_convergence(0.0, false, true, false, 0.0, 0.5, 0.3));
        assert!(survives_convergence(0.0, false, false, true, 0.0, 0.5, 0.3));
        assert!(survives_convergence(0.0, false, false, false, 0.5, 0.5, 0.3));
    }

    #[test]
    fn recall_thresholds_parse_policy_and_clamp() {
        // 缺字段 / 缺策略 = 代码常量
        assert_eq!(RecallThresholds::from_policy(None).coverage_floor, 0.25);
        assert_eq!(RecallThresholds::from_policy(Some(&json!({}))).vector_floor, 0.5);
        // 合法覆盖
        let policy = json!({
            "coverageFloor": 0.3,
            "vectorFloor": 0.45,
            "vectorFloorCard": 0.55,
            "convergenceTrigger": 0.6,
            "convergenceRatio": 0.4
        });
        let thresholds = RecallThresholds::from_policy(Some(&policy));
        assert!((thresholds.coverage_floor - 0.3).abs() < 1e-6);
        assert!((thresholds.vector_floor - 0.45).abs() < 1e-6);
        assert!((thresholds.vector_floor_card - 0.55).abs() < 1e-6);
        assert!((thresholds.convergence_trigger - 0.6).abs() < 1e-6);
        assert!((thresholds.convergence_ratio - 0.4).abs() < 1e-6);
        // 越界 clamp
        let clamped = RecallThresholds::from_policy(Some(&json!({
            "coverageFloor": 1.5,
            "vectorFloor": -2,
            "vectorFloorCard": 3,
            "convergenceTrigger": 0.01
        })));
        assert!((clamped.coverage_floor - 0.95).abs() < 1e-6);
        assert_eq!(clamped.vector_floor, 0.0);
        assert!((clamped.vector_floor_card - 0.95).abs() < 1e-6);
        assert!((clamped.convergence_trigger - 0.1).abs() < 1e-6);
        // 非法类型回退缺省
        let invalid = RecallThresholds::from_policy(Some(&json!({ "coverageFloor": "高" })));
        assert_eq!(invalid.coverage_floor, 0.25);
    }

    #[test]
    fn search_prepare_reads_thresholds_from_recall_policy() {
        let conn = test_db();
        conn.execute(
            "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
             VALUES ('d1', 'file', '制度.md', 'root', 'ready', 0, ?1)",
            params![json!({
                "id": "d1", "kind": "file", "name": "制度.md",
                "parentId": "root", "status": "ready", "createdAt": 0
            })
            .to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_bases (id, name, data) VALUES ('b1', '制度库', ?1)",
            params![json!({
                "id": "b1", "name": "制度库",
                "docIds": ["d1"], "folderIds": [], "recallPolicyId": "r1"
            })
            .to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_recall_policies (id, name, data) VALUES ('r1', '严格', ?1)",
            params![json!({
                "id": "r1", "name": "严格", "topK": 20,
                "coverageFloor": 0.35, "vectorFloor": 0.4, "vectorFloorCard": 0.6
            })
            .to_string()],
        )
        .unwrap();
        let input = SearchInput {
            query: "制度".into(),
            base_ids: vec!["b1".into()],
            top_n: 5,
            budget_tokens: 2400,
            mode: "auto".into(),
            diagnose: false,
        };
        let (plans, _, _) = search_prepare(&conn, &input).expect("prepare");
        let thresholds = plans[0].thresholds;
        assert!((thresholds.coverage_floor - 0.35).abs() < 1e-6);
        assert!((thresholds.vector_floor - 0.4).abs() < 1e-6);
        assert!((thresholds.vector_floor_card - 0.6).abs() < 1e-6);
    }

    #[test]
    fn search_input_diagnose_defaults_to_false() {
        let input: SearchInput = serde_json::from_str(r#"{"query":"制度"}"#).unwrap();
        assert!(!input.diagnose, "缺省关闭诊断（旧前端向后兼容）");
        let input: SearchInput = serde_json::from_str(r#"{"query":"制度","diagnose":true}"#).unwrap();
        assert!(input.diagnose);
    }

    /// 复现红线二：查询只针对其中一份文档（「记录表单格式是什么样的」）时，
    /// 其他文档仅碰巧共享通用词的弱命中候选应被范围收敛剔除
    #[test]
    fn cross_document_scope_convergence_drops_weak_matches() {
        let conn = test_db();
        let dir = temp_dir("scope");
        let fts_dir = temp_dir("scope-fts");
        let vectors_dir = temp_dir("scope-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        conn.execute(
            "INSERT INTO kb_bases (id, name, data) VALUES ('b1', '资料库', ?1)",
            params![serde_json::to_string(&json!({
                "id": "b1", "name": "资料库",
                "docIds": ["d1", "d2"], "folderIds": [], "recallPolicyId": "r1"
            }))
            .unwrap()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_recall_policies (id, name, data) VALUES ('r1', '标准', ?1)",
            params![serde_json::to_string(&json!({ "id": "r1", "name": "标准", "topK": 8 })).unwrap()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_chunk_policies (id, name, data) VALUES ('cp1', '默认', ?1)",
            params![serde_json::to_string(&json!({ "id": "cp1", "name": "默认", "embeddingModelId": "emb-1" })).unwrap()],
        )
        .unwrap();
        for (id, name) in [("d1", "附件3：Excel记录表单格式.xlsx"), ("d2", "权限细化设计文档.docx")] {
            conn.execute(
                "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
                 VALUES (?1, 'file', ?2, 'root', 'ready', 0, ?3)",
                params![id, name, serde_json::to_string(&json!({
                    "id": id, "kind": "file", "name": name,
                    "parentId": "root", "status": "ready", "chunkPolicyId": "cp1", "createdAt": 0
                })).unwrap()],
            )
            .unwrap();
        }
        // d1：真正的「记录表单格式」文档
        conn.execute(
            "INSERT INTO doc_segments (id, doc_id, seq, title, content, tokens, enabled)
             VALUES ('d1-seg-1', 'd1', 1, '记录表单格式', '设计说明：表单总标题黑体。填写说明：判定方式允许设置是/否、合格/不合格。', 60, 1)",
            params![],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO doc_chunks (id, doc_id, seq, title, content, tokens, enabled, segment_id)
             VALUES ('d1-chunk-1', 'd1', 1, '记录表单格式', '设计说明：表单总标题黑体。填写说明：判定方式允许设置是/否、合格/不合格。', 60, 1, 'd1-seg-1')",
            params![],
        )
        .unwrap();
        let mut fts_docs = vec![
            FtsDoc {
                chunk_id: "d1-chunk-1".into(),
                doc_id: "d1".into(),
                title: "记录表单格式".into(),
                content: "设计说明：表单总标题黑体。填写说明：判定方式允许设置是/否、合格/不合格。".into(),
                doc_name: String::new(),
                folder_path: String::new(),
                context: String::new(),
            },
        ];
        // d2：权限文档（只在正文里偶然提到「记录」「格式」）
        conn.execute(
            "INSERT INTO doc_segments (id, doc_id, seq, title, content, tokens, enabled)
             VALUES ('d2-seg-1', 'd2', 1, '第 2 章 现状分析 · 2.1 认证体系现状', '登录日志记录审计信息；接口返回统一格式。权限判定全部在服务端完成。', 60, 1)",
            params![],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO doc_chunks (id, doc_id, seq, title, content, tokens, enabled, segment_id)
             VALUES ('d2-chunk-1', 'd2', 1, '第 2 章 现状分析 · 2.1 认证体系现状', '登录日志记录审计信息；接口返回统一格式。权限判定全部在服务端完成。', 60, 1, 'd2-seg-1')",
            params![],
        )
        .unwrap();
        fts_docs.push(FtsDoc {
            chunk_id: "d2-chunk-1".into(),
            doc_id: "d2".into(),
            title: "第 2 章 现状分析 · 2.1 认证体系现状".into(),
            content: "登录日志记录审计信息；接口返回统一格式。权限判定全部在服务端完成。".into(),
            doc_name: String::new(),
            folder_path: String::new(),
            context: String::new(),
        });
        fts.upsert_chunks(&fts_docs).unwrap();
        // 向量通道关闭（不注入查询向量）→ 只靠词法 + 相关性门槛
        let input = SearchInput {
            query: "记录表单格式是什么样的".into(),
            base_ids: vec!["b1".into()],
            top_n: 5,
            budget_tokens: 2400,
            mode: "auto".into(),
            diagnose: false,
        };
        let (plans, skipped, _) = search_prepare(&conn, &input).expect("prepare");
        let query_vectors: HashMap<String, Vec<f32>> = HashMap::new();
        let batches =
            search_execute(&conn, &fts, &mut vectors, &plans, &input, &query_vectors).expect("execute");
        let outcome = search_finalize(&input, &plans, skipped, batches);
        assert!(!outcome.hits.is_empty(), "应命中记录表单文档");
        assert!(
            outcome.hits.iter().all(|h| h.doc_id == "d1"),
            "只应注入记录表单文档，实际 {:?}",
            outcome.hits.iter().map(|h| (&h.doc_name, h.score)).collect::<Vec<_>>()
        );

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[test]
    fn run_recorder_persists_steps_and_closes_on_finish() {
        let db = parking_lot::Mutex::new(test_db());
        let recorder = RunRecorder::start(&db, "doc-1", "import", "prepare");
        recorder.step(STEP_PREPARE, "done", Some("已创建 / 定位文档记录".into()));
        recorder.step(STEP_EXTRACT, "running", None);
        // 中间进度（视觉转写逐页）：只刷内存 detail，不落库、不重置 started_at
        recorder.step(STEP_EXTRACT, "running", Some("视觉转写 · 第 1/3 页".into()));
        recorder.step(STEP_EXTRACT, "done", Some("正文提取完成".into()));
        recorder.step(STEP_FINISH, "done", Some("文档处理完成".into()));
        // finish 已收口：fail_open 幂等跳过
        recorder.fail_open("不应覆盖");

        let runs = load_process_runs(&db.lock(), "doc-1").expect("查询历史");
        assert_eq!(runs.len(), 1);
        let run = &runs[0];
        assert_eq!(run.status, "success");
        assert!(run.ended_at.is_some());
        // 步骤按管线顺序、每步带终态与说明；extract 持久化的是终态 detail
        let steps: Vec<(&str, &str, Option<&str>)> = run
            .steps
            .iter()
            .map(|s| (s.step.as_str(), s.status.as_str(), s.detail.as_deref()))
            .collect();
        assert_eq!(
            steps,
            vec![
                ("prepare", "done", Some("已创建 / 定位文档记录")),
                ("extract", "done", Some("正文提取完成")),
                ("finish", "done", Some("文档处理完成")),
            ]
        );
        let extract = run.steps.iter().find(|s| s.step == STEP_EXTRACT).expect("extract 步骤");
        assert!(extract.started_at.is_some() && extract.ended_at.is_some());
        assert!(extract.duration_ms.is_some());
    }

    #[test]
    fn run_recorder_fail_open_marks_running_step_failed() {
        let db = parking_lot::Mutex::new(test_db());
        let recorder = RunRecorder::start(&db, "doc-2", "reprocess", "extract");
        recorder.step(STEP_EXTRACT, "running", None);
        recorder.fail_open("数据库写入失败");

        let runs = load_process_runs(&db.lock(), "doc-2").expect("查询历史");
        assert_eq!(runs.len(), 1);
        let run = &runs[0];
        assert_eq!(run.status, "failed");
        let extract = run.steps.iter().find(|s| s.step == STEP_EXTRACT).expect("extract 步骤");
        assert_eq!(extract.status, "failed");
        assert_eq!(extract.detail.as_deref(), Some("数据库写入失败"));
        // 中断时刻未知：不伪造 ended_at
        assert!(extract.ended_at.is_none());
        // 补记 finish 失败
        assert!(run.steps.iter().any(|s| s.step == STEP_FINISH && s.status == "failed"));
    }

    #[test]
    fn run_recorder_flush_survives_reentrant_db_lock() {
        // 第二十轮死锁回归：调用方持 db 锁再入 flush——若硬锁会自死锁，
        // 且死锁线程攥着 db/fts/vectors 三把全局锁，整个应用冻结。
        // 护栏语义：限时 try_lock，超时放弃落库立即返回（内存态仍正确，启动清扫兜底）。
        let db = parking_lot::Mutex::new(test_db());
        let recorder = RunRecorder::start(&db, "doc-reenter", "import", "prepare");
        recorder.step(STEP_EXTRACT, "running", None);
        // 模拟「持 db 锁时推 index/failed 事件」（旧版 index 失败分支的真实形态）
        let guard = db.lock();
        let began = std::time::Instant::now();
        recorder.step(STEP_INDEX, "failed", Some("拒绝访问 (os error 5)".into()));
        let elapsed = began.elapsed();
        drop(guard);
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "持锁再入不得死锁，实际阻塞 {elapsed:?}"
        );
        // 确实经历了「等待→超时→跳过」而非瞬间获得（锁一直被本线程握着）
        assert!(
            elapsed >= std::time::Duration::from_millis(1_500),
            "try_lock 应等待至超时后跳过，实际 {elapsed:?}"
        );
        // 释放锁后下一次 flush 恢复正常（旁路观测可丢一轮，不可永久哑）
        recorder.step(STEP_FINISH, "failed", Some("收口".into()));
        let runs = load_process_runs(&db.lock(), "doc-reenter").expect("查询历史");
        let run = &runs[0];
        assert_eq!(run.status, "failed");
        assert!(run.steps.iter().any(|s| s.step == STEP_FINISH && s.status == "failed"));
    }

    #[test]
    fn sweep_stale_runs_converts_leftover_running() {
        let db = parking_lot::Mutex::new(test_db());
        let recorder = RunRecorder::start(&db, "doc-3", "import", "prepare");
        recorder.step(STEP_EXTRACT, "running", None);
        // 模拟进程退出：recorder 直接丢弃，库里残留 running 行
        drop(recorder);
        assert_eq!(db.lock().query_row::<String, _, _>(
            "SELECT status FROM doc_process_runs WHERE doc_id = 'doc-3'", [], |r| r.get(0)
        ).expect("状态行"), "running");
        // 同时残留一个「处理中」的文档节点（管线任务被杀时的卡片状态）
        let conn = db.lock();
        conn.execute(
            "INSERT INTO doc_nodes (id, kind, name, parent_id, status, data, created_at) VALUES ('doc-3', 'file', 'a.pdf', '', 'processing', '{\"id\":\"doc-3\",\"kind\":\"file\",\"status\":\"processing\",\"name\":\"a.pdf\"}', 1)",
            [],
        ).expect("插入处理中节点");

        sweep_stale_runs(&conn).expect("清扫");

        let runs = load_process_runs(&conn, "doc-3").expect("查询历史");
        assert_eq!(runs[0].status, "failed");
        let extract = runs[0].steps.iter().find(|s| s.step == STEP_EXTRACT).expect("extract");
        assert_eq!(extract.status, "failed");
        assert_eq!(extract.detail.as_deref(), Some("应用退出，处理中断"));
        // 文档节点同步收口为 failed（否则卡片永远「处理中」）
        let node: Value = serde_json::from_str(&conn.query_row::<String, _, _>(
            "SELECT data FROM doc_nodes WHERE id = 'doc-3'", [], |r| r.get(0),
        ).expect("节点行")).expect("节点 JSON");
        assert_eq!(node["status"], json!("failed"));
    }

    #[test]
    fn run_history_prunes_to_kept_rounds() {
        let db = parking_lot::Mutex::new(test_db());
        for _ in 0..(RUNS_KEPT_PER_DOC + 5) {
            let recorder = RunRecorder::start(&db, "doc-4", "import", "prepare");
            recorder.step(STEP_FINISH, "done", Some("完成".into()));
        }
        let runs = load_process_runs(&db.lock(), "doc-4").expect("查询历史");
        assert_eq!(runs.len(), RUNS_KEPT_PER_DOC as usize);
    }

    #[test]
    fn build_embedding_text_upgrades_with_card_and_falls_back_without() {
        // 统一嵌入文本构造（§4.4.1）：有卡片 = 文档名 + 标题 + 卡片 + 正文；
        // 无卡片（未启用 / 未生成）= 旧口径「标题 + 正文」，字节级不变——
        // 嵌入分布不漂移，VECTOR_SIMILARITY_FLOOR 无需立即重标定
        assert_eq!(
            build_embedding_text("样本.md", "安装", None, "下载后解压"),
            "安装\n下载后解压"
        );
        assert_eq!(
            build_embedding_text("样本.md", "安装", Some("  "), "下载后解压"),
            "安装\n下载后解压",
            "空白卡片按缺失回退"
        );
        assert_eq!(
            build_embedding_text("样本.md", "安装", Some("出自《样本.md》第一章，描述安装步骤。"), "下载后解压"),
            "样本.md\n安装\n出自《样本.md》第一章，描述安装步骤。\n下载后解压"
        );
    }

    /// 图片处理阶段 3：FTS / 向量 / 卡片输入清洗 `kbimg:` URL，alt 与解读保留。
    #[test]
    fn index_texts_clean_kbimg_refs_but_keep_alt_and_reading() {
        let content = "![图 1 · 第 3 页 · 架构图](kbimg:doc-1/img-a.png)\n图片解读：网关与存储两层。";
        let clean = crate::ingest::kb_image::clean_image_refs(content);
        assert!(!clean.contains("kbimg:"), "{clean}");
        assert!(clean.contains("图 1 · 第 3 页 · 架构图"), "{clean}");
        assert!(clean.contains("图片解读：网关与存储两层。"), "{clean}");
        // FTS 装配（全部 FTS 写入的唯一入口）
        let doc = assemble_fts_doc(
            "c1",
            "doc-1",
            "![图 1](kbimg:doc-1/img-a.png)",
            content,
            "手册.md",
            "",
            None,
            false,
        );
        assert!(!doc.title.contains("kbimg:"), "{}", doc.title);
        assert!(!doc.content.contains("kbimg:"), "{}", doc.content);
        assert!(doc.content.contains("网关与存储两层"), "{}", doc.content);
        // 嵌入文本
        let text = build_embedding_text("手册.md", "架构", None, content);
        assert!(!text.contains("kbimg:"), "{text}");
        assert!(text.contains("图 1 · 第 3 页 · 架构图"), "{text}");
        // 纯文本逐字节不变
        assert_eq!(build_embedding_text("手册.md", "安装", None, "下载后解压"), "安装\n下载后解压");
    }

    #[test]
    fn write_doc_segments_carries_context_cards_by_hash() {
        // 上下文卡跨版本复用（§4.3 缓存）：重新处理（重复落库）时，输入指纹
        // 未变的分段直接继承旧卡（status=1，不等补偿任务）；正文变化的分段
        // 置 status=0 重新入队。on 模式下卡片的独有词必须能经 FTS context
        // 字段命中子切片。
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        crate::db::kv_set(
            &conn,
            crate::context::CONTEXTUAL_KV_KEY,
            Some(&serde_json::to_string(&json!({
                "enabled": true, "mode": "on",
                "useInEmbedding": true, "useInKeywordIndex": true, "useInRerank": true
            }))
            .unwrap()),
        )
        .unwrap();
        let fts_dir = temp_dir("card-fts");
        let vectors_dir = temp_dir("card-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());

        let segments = sample_doc();
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &segments).expect("首轮落库");

        // 模拟补偿任务已生成分段 1 的卡片（按当前输入算出指纹）
        let hash = crate::context::card_hash(&crate::context::CardInput {
            doc_name: "样本.md",
            segment_title: &segments[0].title,
            segment_content: &segments[0].content,
            prev_title: "",
            next_title: &segments[1].title,
        });
        conn.execute(
            "UPDATE doc_segments SET context_text = ?1, context_hash = ?2,
                context_prompt_version = 'v1', context_status = 1
             WHERE id = 'd1-seg-1'",
            params!["出自《样本.md》第一章，描述安装步骤与解压要求。关键实体：安装包。", &hash],
        )
        .unwrap();

        // 重写同内容（重新处理）：分段 1 继承卡片，分段 2 仍待生成
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &segments).expect("重复落库");
        let (text, status): (String, i64) = conn
            .query_row(
                "SELECT context_text, context_status FROM doc_segments WHERE id = 'd1-seg-1'",
                params![],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(status, 1, "指纹未变应继承旧卡");
        assert!(text.contains("关键实体：安装包"), "{text}");
        assert_eq!(
            column_i64(&conn, "SELECT context_reused FROM doc_segments WHERE id = ?1", "d1-seg-1"),
            1,
            "继承的卡片记为缓存命中"
        );
        let status2: i64 = conn
            .query_row(
                "SELECT context_status FROM doc_segments WHERE id = 'd1-seg-2'",
                params![],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status2, 0, "无旧卡的分段应回到待生成");
        assert_eq!(
            column_i64(&conn, "SELECT context_reused FROM doc_segments WHERE id = ?1", "d1-seg-2"),
            0,
            "新分段不是缓存命中"
        );

        // FTS context 字段：卡片独有词「安装包」命中该分段的子切片
        let allow: Vec<String> = conn
            .prepare("SELECT id FROM doc_chunks WHERE doc_id = 'd1' AND enabled = 1")
            .unwrap()
            .query_map(params![], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        let hits = fts.search("安装包", &allow, 5).unwrap();
        assert!(
            hits.iter().any(|(id, _)| id == "d1-chunk-1" || id == "d1-chunk-2"),
            "卡片独有词应经 context 字段召回，实际 {hits:?}"
        );

        // 正文变化 → 指纹失配 → 卡片失效回到待生成（不拿旧内容卡片污染新内容）
        let mut edited = segments.clone();
        edited[0].content = "安装全文：新版改为在线安装器，不再需要解压。".to_string();
        edited[0].children[0].content = "新版改为在线安装器".to_string();
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &edited).expect("变更后落库");
        let status: i64 = conn
            .query_row(
                "SELECT context_status FROM doc_segments WHERE id = 'd1-seg-1'",
                params![],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, 0, "正文变化后旧卡必须失效");

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    /* ============ 索引补齐（阶段 0 · 0.1） ============ */

    /// 写入上下文卡配置（kv）
    fn set_context_config(conn: &Connection, config: Value) {
        crate::db::kv_set(
            conn,
            crate::context::CONTEXTUAL_KV_KEY,
            Some(&config.to_string()),
        )
        .unwrap();
    }

    fn context_config(mode: &str) -> Value {
        json!({
            "enabled": true, "mode": mode,
            "useInEmbedding": true, "useInKeywordIndex": true, "useInRerank": true
        })
    }

    /// 样例卡（含原文没有的独有词「凤凰」）。注意 FTS 是 CJK 二元分词：
    /// 「安装包」会拆出「安装」命中标题，不能当卡片独有词用
    const CARD: &str = "出自《凤凰手册》的安装章节。关键实体：安装包。";
    const CARD_ONLY_TERM: &str = "凤凰";

    /// 模拟补偿任务为 `doc_id` 第 `index` 个分段写入按当前输入算出指纹的卡片
    /// （等价 `context::write_card` 的落库效果）；返回卡片 hash
    fn seed_card(conn: &Connection, doc_id: &str, index: usize, card: &str, dirty: bool) -> String {
        let states = load_segment_cards(conn, Some(&[doc_id.to_string()])).unwrap();
        let segment = &states[doc_id][index];
        conn.execute(
            "UPDATE doc_segments SET context_text = ?2, context_hash = ?3,
                context_prompt_version = 'v1', context_status = 1, index_dirty = ?4
             WHERE id = ?1",
            params![segment.id, card, segment.current_hash, dirty as i64],
        )
        .unwrap();
        segment.current_hash.clone()
    }

    /// 为文档绑定带 embedding 模型的切片策略（补齐的向量步骤需要）
    fn bind_embedding_model(conn: &Connection, doc_id: &str) {
        let provider = json!({
            "id": "p1", "name": "P", "enabled": true, "baseUrl": "https://api.example.com/v1",
            "apiFormat": "chat-completions", "apiKey": "k",
            "models": [
                { "id": "emb-1", "modelId": "text-emb", "category": "embedding", "enabled": true }
            ]
        });
        conn.execute(
            "INSERT INTO providers (id, name, position, data) VALUES ('p1', 'P', 0, ?1)",
            params![provider.to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_chunk_policies (id, name, data) VALUES ('cp1', '默认', ?1)",
            params![json!({ "id": "cp1", "name": "默认", "embeddingModelId": "emb-1" }).to_string()],
        )
        .unwrap();
        conn.execute(
            "UPDATE doc_nodes SET data = json_set(data, '$.chunkPolicyId', 'cp1') WHERE id = ?1",
            params![doc_id],
        )
        .unwrap();
    }

    fn column_i64(conn: &Connection, sql: &str, id: &str) -> i64 {
        conn.query_row(sql, params![id], |row| row.get(0)).unwrap()
    }

    fn column_text(conn: &Connection, sql: &str, id: &str) -> Option<String> {
        conn.query_row(sql, params![id], |row| row.get(0)).unwrap()
    }

    fn enabled_chunk_ids_of(conn: &Connection, doc_id: &str) -> Vec<String> {
        conn.prepare(&format!("SELECT id FROM doc_chunks WHERE doc_id = '{doc_id}' AND enabled = 1"))
            .unwrap()
            .query_map(params![], |row| row.get::<_, String>(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    }

    fn synthetic_vectors(hash: Option<&str>) -> Vec<EmbeddedChunk> {
        vec![
            EmbeddedChunk {
                chunk_id: "d1-chunk-1".into(),
                vector: vec![1.0, 0.0],
                card_hash: hash.map(String::from),
            },
            EmbeddedChunk {
                chunk_id: "d1-chunk-2".into(),
                vector: vec![0.0, 1.0],
                card_hash: hash.map(String::from),
            },
        ]
    }

    #[test]
    fn segment_cards_only_trust_hash_matching_cards() {
        // 索引只采用 hash 与当前输入一致的卡片：改名 / 失败状态的旧卡一律不算数；
        // 停用相邻分段不改变位置语境（邻块标题按 seq 物理顺序取）
        let conn = test_db();
        write_sample(&conn);
        let hash = seed_card(&conn, "d1", 0, CARD, false);
        let states = load_segment_cards(&conn, Some(&["d1".to_string()])).unwrap();
        let segments = &states["d1"];
        assert_eq!(segments.len(), 2);
        assert_eq!(segments[0].current_card(), Some(CARD));
        assert_eq!(segments[0].current_hash, hash);
        assert_eq!(segments[1].current_card(), None, "未生成分段无卡");

        conn.execute("UPDATE doc_nodes SET name = '改名.md' WHERE id = 'd1'", params![]).unwrap();
        let states = load_segment_cards(&conn, None).unwrap();
        let segment = &states["d1"][0];
        assert_eq!(segment.current_card(), None, "改名后的旧卡不得被索引采用");
        assert_eq!(segment.doc_name, "改名.md");
        assert_ne!(segment.current_hash, hash, "文档名是指纹输入");

        conn.execute("UPDATE doc_nodes SET name = '样本.md' WHERE id = 'd1'", params![]).unwrap();
        assert_eq!(load_segment_cards(&conn, None).unwrap()["d1"][0].current_card(), Some(CARD));

        conn.execute("UPDATE doc_segments SET context_status = 2 WHERE id = 'd1-seg-1'", params![]).unwrap();
        assert_eq!(
            load_segment_cards(&conn, None).unwrap()["d1"][0].current_card(),
            None,
            "失败状态即便文本与指纹都在也不采用"
        );
        conn.execute("UPDATE doc_segments SET context_status = 1 WHERE id = 'd1-seg-1'", params![]).unwrap();

        conn.execute("UPDATE doc_segments SET enabled = 0 WHERE id = 'd1-seg-2'", params![]).unwrap();
        let states = load_segment_cards(&conn, Some(&["d1".to_string()])).unwrap();
        assert_eq!(states["d1"][0].current_card(), Some(CARD), "停用邻段不得使卡片失效");
        assert!(!states["d1"][1].enabled);
        assert!(load_segment_cards(&conn, Some(&[] as &[String])).unwrap().is_empty());
    }

    #[test]
    fn load_embed_context_ignores_stale_card_after_rename() {
        // 「改名后从 embed 步骤重跑会带上旧名卡片」的隐患：嵌入上下文只给 hash 一致的卡
        let conn = test_db();
        set_context_config(&conn, context_config("on"));
        write_sample(&conn);
        let hash = seed_card(&conn, "d1", 0, CARD, false);
        let context = load_embed_context(&conn, "d1").unwrap();
        assert_eq!(context.doc_name, "样本.md");
        assert_eq!(
            context.cards.get(&1).map(|(hash, text)| (hash.as_str(), text.as_str())),
            Some((hash.as_str(), CARD))
        );

        conn.execute("UPDATE doc_nodes SET name = '改名.md' WHERE id = 'd1'", params![]).unwrap();
        let context = load_embed_context(&conn, "d1").unwrap();
        assert!(context.cards.is_empty(), "改名后旧名卡片不得进入嵌入文本");
        assert_eq!(context.doc_name, "改名.md");

        conn.execute("UPDATE doc_nodes SET name = '样本.md' WHERE id = 'd1'", params![]).unwrap();
        set_context_config(&conn, context_config("shadow"));
        assert!(load_embed_context(&conn, "d1").unwrap().cards.is_empty(), "shadow 不参与嵌入");
    }

    #[test]
    fn write_doc_segments_records_fts_card_hash_for_carried_cards() {
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        set_context_config(&conn, context_config("on"));
        let fts_dir = temp_dir("fts-hash");
        let vectors_dir = temp_dir("fts-hash-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &sample_doc()).expect("首轮落库");
        let hash = seed_card(&conn, "d1", 0, CARD, true);

        // 重处理：指纹未变继承卡片，FTS 条目带卡 → 记录 fts_card_hash；新行不脏、无向量 hash
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &sample_doc()).expect("重复落库");
        assert_eq!(
            column_text(&conn, "SELECT fts_card_hash FROM doc_segments WHERE id = ?1", "d1-seg-1")
                .as_deref(),
            Some(hash.as_str())
        );
        assert_eq!(
            column_text(&conn, "SELECT fts_card_hash FROM doc_segments WHERE id = ?1", "d1-seg-2"),
            None,
            "无卡分段不记录"
        );
        assert_eq!(column_i64(&conn, "SELECT index_dirty FROM doc_segments WHERE id = ?1", "d1-seg-1"), 0);
        assert_eq!(
            column_text(&conn, "SELECT embed_card_hash FROM doc_chunks WHERE id = ?1", "d1-chunk-1"),
            None
        );

        // shadow：卡片仍继承落库，但不进 FTS → fts_card_hash 为空
        set_context_config(&conn, context_config("shadow"));
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &sample_doc()).expect("shadow 落库");
        assert_eq!(
            column_text(&conn, "SELECT fts_card_hash FROM doc_segments WHERE id = ?1", "d1-seg-1"),
            None
        );
        assert_eq!(
            column_i64(&conn, "SELECT context_status FROM doc_segments WHERE id = ?1", "d1-seg-1"),
            1,
            "shadow 仍继承卡片"
        );

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[test]
    fn finish_doc_records_embed_card_hash() {
        let conn = test_db();
        let (dir, fts_dir) = write_sample(&conn);
        let vectors_dir = temp_dir("embed-hash");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        let job = DocJob {
            doc_id: "d1".into(),
            kind: ingest::DocKind::Md,
            source_path: std::path::PathBuf::from("x.md"),
            copy_path: std::path::PathBuf::from("x.md"),
            store_copy: false,
            parent_max: 1024,
            child_max: 256,
            embedding: None,
        };
        let embedded = DocEmbeddings {
            model_id: "emb-1".into(),
            chunks: vec![
                EmbeddedChunk {
                    chunk_id: "d1-chunk-1".into(),
                    vector: vec![1.0, 0.0],
                    card_hash: Some("card-a".into()),
                },
                EmbeddedChunk {
                    chunk_id: "d1-chunk-2".into(),
                    vector: vec![0.0, 1.0],
                    card_hash: None,
                },
            ],
        };
        finish_doc(&conn, &mut vectors, &job, Some(&embedded), true, Some(3)).expect("收尾");
        assert_eq!(
            column_text(&conn, "SELECT embed_card_hash FROM doc_chunks WHERE id = ?1", "d1-chunk-1"),
            Some("card-a".into())
        );
        assert_eq!(
            column_text(&conn, "SELECT embed_card_hash FROM doc_chunks WHERE id = ?1", "d1-chunk-2"),
            None
        );
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM doc_vectors WHERE model_id = 'emb-1'", params![], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 2);

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[test]
    fn reconcile_after_card_ready_updates_fts_and_clears_dirty() {
        // 卡片生成 → 置脏 → 补齐：无 embedding 模型的文档只补 FTS，卡片独有词可检索
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        set_context_config(&conn, context_config("on"));
        let fts_dir = temp_dir("reconcile-fts");
        let vectors_dir = temp_dir("reconcile-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &sample_doc()).expect("落库");
        let allow = enabled_chunk_ids_of(&conn, "d1");
        assert!(
            fts.search(CARD_ONLY_TERM, &allow, 5).unwrap().is_empty(),
            "卡片生成前索引里没有卡片独有词"
        );

        let hash = seed_card(&conn, "d1", 0, CARD, true);
        let plan = reconcile_plan(&conn, &HashSet::new(), 20).unwrap();
        assert_eq!(plan.fts_docs.len(), 2, "分段 1 的两个启用子切片都要重写");
        assert!(plan.fts_docs.iter().all(|doc| doc.context == CARD));
        assert_eq!(plan.fts_segments, vec![("d1-seg-1".to_string(), Some(hash.clone()))]);
        assert!(plan.embed_groups.is_empty(), "文档未绑定 embedding 模型：只补 FTS");

        reconcile_apply_fts(&conn, &mut fts, &plan).unwrap();
        let hits = fts.search(CARD_ONLY_TERM, &allow, 5).unwrap();
        assert_eq!(hits.len(), 2, "补齐后卡片独有词经 context 字段召回两个子切片：{hits:?}");
        assert_eq!(
            column_text(&conn, "SELECT fts_card_hash FROM doc_segments WHERE id = ?1", "d1-seg-1"),
            Some(hash)
        );
        reconcile_apply_vectors(&conn, &mut vectors, &plan, &[]).unwrap();
        assert_eq!(column_i64(&conn, "SELECT index_dirty FROM doc_segments WHERE id = ?1", "d1-seg-1"), 0);
        assert!(reconcile_plan(&conn, &HashSet::new(), 20).unwrap().is_empty(), "已对齐不再产生计划");

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[test]
    fn reconcile_reembeds_and_keeps_dirty_on_embedding_failure() {
        // 配了 embedding 模型：补齐要重嵌；向量化失败保持脏并在下一轮重试
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        bind_embedding_model(&conn, "d1");
        set_context_config(&conn, context_config("on"));
        let fts_dir = temp_dir("reembed-fts");
        let vectors_dir = temp_dir("reembed-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &sample_doc()).expect("落库");

        let hash = seed_card(&conn, "d1", 0, CARD, true);
        let plan = reconcile_plan(&conn, &HashSet::new(), 20).unwrap();
        assert_eq!(plan.embed_groups.len(), 1);
        let group = &plan.embed_groups[0];
        assert_eq!(group.model_id, "emb-1");
        assert_eq!(group.items.len(), 2, "分段 1 两个子切片都要重嵌");
        assert!(group.items.iter().all(|item| item.card_hash.as_deref() == Some(hash.as_str())));
        assert!(
            group.items[0].text.starts_with("样本.md\n安装\n"),
            "嵌入文本 = 文档名 + 标题 + 卡片 + 正文：{}",
            group.items[0].text
        );
        assert!(group.items[0].text.contains(CARD));

        reconcile_apply_fts(&conn, &mut fts, &plan).unwrap();
        // 向量化失败（无结果）：hash 不回写、保持脏；FTS 已对齐不回退
        reconcile_apply_vectors(&conn, &mut vectors, &plan, &[]).unwrap();
        assert_eq!(
            column_text(&conn, "SELECT embed_card_hash FROM doc_chunks WHERE id = ?1", "d1-chunk-1"),
            None
        );
        assert_eq!(
            column_i64(&conn, "SELECT index_dirty FROM doc_segments WHERE id = ?1", "d1-seg-1"),
            1,
            "embedding 失败保持脏"
        );
        assert_eq!(
            column_text(&conn, "SELECT fts_card_hash FROM doc_segments WHERE id = ?1", "d1-seg-1"),
            Some(hash.clone())
        );

        // 下一轮：FTS 无差异，只剩重嵌
        let plan = reconcile_plan(&conn, &HashSet::new(), 20).unwrap();
        assert!(plan.fts_docs.is_empty() && plan.fts_segments.is_empty());
        assert_eq!(plan.embed_groups[0].items.len(), 2);

        // 恢复：向量落库 → 回写 hash、清脏
        reconcile_apply_vectors(&conn, &mut vectors, &plan, &[("emb-1".to_string(), synthetic_vectors(Some(&hash)))])
            .unwrap();
        assert_eq!(
            column_text(&conn, "SELECT embed_card_hash FROM doc_chunks WHERE id = ?1", "d1-chunk-1"),
            Some(hash)
        );
        assert_eq!(column_i64(&conn, "SELECT index_dirty FROM doc_segments WHERE id = ?1", "d1-seg-1"), 0);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM doc_vectors WHERE model_id = 'emb-1'", params![], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 2);
        assert!(reconcile_plan(&conn, &HashSet::new(), 20).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[test]
    fn config_change_marks_dirty_and_reconcile_follows_mode() {
        // shadow↔on 切换：置脏范围 = 已有卡片的分段（→on）/ 索引里带卡片的分段（→off·shadow），
        // 补齐后 FTS 与向量口径随之切换
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        bind_embedding_model(&conn, "d1");
        set_context_config(&conn, context_config("shadow"));
        let fts_dir = temp_dir("mode-fts");
        let vectors_dir = temp_dir("mode-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &sample_doc()).expect("落库");
        let allow = enabled_chunk_ids_of(&conn, "d1");
        let hash = seed_card(&conn, "d1", 0, CARD, false);
        let shadow = crate::context::ContextualConfig { enabled: true, mode: "shadow".into(), ..Default::default() };
        let on = crate::context::ContextualConfig { enabled: true, mode: "on".into(), ..Default::default() };
        let dirty = |id: &str| column_i64(&conn, "SELECT index_dirty FROM doc_segments WHERE id = ?1", id);

        // 索引口径相关的子开关没变（shadow 下只改批量）→ 不动索引
        crate::context::mark_dirty_for_config_change(&conn, &shadow, &crate::context::ContextualConfig { batch_size: 8, ..shadow.clone() }).unwrap();
        assert_eq!(dirty("d1-seg-1"), 0);

        // shadow → on：只有已有卡片的分段置脏
        set_context_config(&conn, context_config("on"));
        crate::context::mark_dirty_for_config_change(&conn, &shadow, &on).unwrap();
        assert_eq!(dirty("d1-seg-1"), 1);
        assert_eq!(dirty("d1-seg-2"), 0, "无卡分段不置脏");
        let plan = reconcile_plan(&conn, &HashSet::new(), 20).unwrap();
        assert!(plan.fts_docs.iter().all(|doc| doc.context == CARD));
        assert!(plan.embed_groups[0].items.iter().all(|item| item.card_hash.as_deref() == Some(hash.as_str())));
        reconcile_apply_fts(&conn, &mut fts, &plan).unwrap();
        reconcile_apply_vectors(&conn, &mut vectors, &plan, &[("emb-1".to_string(), synthetic_vectors(Some(&hash)))])
            .unwrap();
        assert_eq!(fts.search(CARD_ONLY_TERM, &allow, 5).unwrap().len(), 2, "切 on 后卡片进入索引");
        assert_eq!(dirty("d1-seg-1"), 0);

        // on → shadow：索引里带卡片的分段置脏，补齐后卡片退出索引、向量回到旧口径
        set_context_config(&conn, context_config("shadow"));
        crate::context::mark_dirty_for_config_change(&conn, &on, &shadow).unwrap();
        assert_eq!(dirty("d1-seg-1"), 1);
        let plan = reconcile_plan(&conn, &HashSet::new(), 20).unwrap();
        assert_eq!(plan.fts_docs.len(), 2);
        assert!(plan.fts_docs.iter().all(|doc| doc.context.is_empty()), "退出索引：context 为空");
        let items = &plan.embed_groups[0].items;
        assert!(items.iter().all(|item| item.card_hash.is_none()));
        assert_eq!(items[0].text, "安装\n下载后解压", "重嵌为旧口径「标题 + 正文」");
        reconcile_apply_fts(&conn, &mut fts, &plan).unwrap();
        assert!(fts.search(CARD_ONLY_TERM, &allow, 5).unwrap().is_empty(), "回滚后卡片独有词不再命中");
        assert_eq!(column_text(&conn, "SELECT fts_card_hash FROM doc_segments WHERE id = ?1", "d1-seg-1"), None);
        reconcile_apply_vectors(&conn, &mut vectors, &plan, &[("emb-1".to_string(), synthetic_vectors(None))])
            .unwrap();
        assert_eq!(column_text(&conn, "SELECT embed_card_hash FROM doc_chunks WHERE id = ?1", "d1-chunk-1"), None);
        assert_eq!(dirty("d1-seg-1"), 0);

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[test]
    fn reconcile_plan_uses_per_doc_effective_mode() {
        // 知识库级灰度：全局 shadow，测试库覆盖 on → 只该库文档的卡片进索引；
        // 另一库覆盖 off（全局 on 时）→ 该库文档退出索引
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        insert_doc_row(&conn, "d2");
        let node_json = |id: &str, name: &str| {
            json!({
                "id": id, "kind": "file", "name": name,
                "parentId": "root", "status": "ready", "createdAt": 0,
            })
            .to_string()
        };
        conn.execute(
            "UPDATE doc_nodes SET name = '甲.md', data = ?1 WHERE id = 'd1'",
            params![node_json("d1", "甲.md")],
        )
        .unwrap();
        conn.execute(
            "UPDATE doc_nodes SET name = '乙.md', data = ?1 WHERE id = 'd2'",
            params![node_json("d2", "乙.md")],
        )
        .unwrap();
        let base = |id: &str, mode: &str, doc_ids: &[&str]| {
            json!({
                "id": id, "name": id, "docIds": doc_ids, "folderIds": [],
                "contextMode": mode,
            })
            .to_string()
        };
        conn.execute(
            "INSERT INTO kb_bases (id, name, data) VALUES ('kb-on', 'kb-on', ?1)",
            params![base("kb-on", "on", &["d1"])],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_bases (id, name, data) VALUES ('kb-off', 'kb-off', ?1)",
            params![base("kb-off", "off", &["d2"])],
        )
        .unwrap();

        let fts_dir = temp_dir("gray-fts");
        let vectors_dir = temp_dir("gray-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        set_context_config(&conn, context_config("shadow"));
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &sample_doc()).expect("落库");
        write_doc_segments(&conn, &mut fts, &mut vectors, "d2", &sample_doc()).expect("落库");
        seed_card(&conn, "d1", 0, CARD, true);
        seed_card(&conn, "d2", 0, CARD, true);

        // 全局 shadow：只有覆盖 on 的库内文档带卡进 FTS
        let plan = reconcile_plan(&conn, &HashSet::new(), 20).unwrap();
        assert!(plan.fts_docs.iter().all(|doc| doc.doc_id == "d1"));
        assert!(plan.fts_docs.iter().all(|doc| doc.context == CARD));
        assert_eq!(plan.fts_docs.len(), 2, "d1 两个启用子切片");
        reconcile_apply_fts(&conn, &mut fts, &plan).unwrap();
        assert_eq!(fts.search(CARD_ONLY_TERM, &enabled_chunk_ids_of(&conn, "d1"), 5).unwrap().len(), 2);
        assert!(fts.search(CARD_ONLY_TERM, &enabled_chunk_ids_of(&conn, "d2"), 5).unwrap().is_empty());

        // d2 所在库切换为 on：只 d2 补卡，d1 不动
        conn.execute(
            "UPDATE kb_bases SET data = ?1 WHERE id = 'kb-off'",
            params![base("kb-off", "on", &["d2"])],
        )
        .unwrap();
        conn.execute("UPDATE doc_segments SET index_dirty = 1", params![]).unwrap();
        let plan = reconcile_plan(&conn, &HashSet::new(), 20).unwrap();
        assert!(plan.fts_docs.iter().all(|doc| doc.doc_id == "d2"), "只有覆盖变化的库要补卡");
        assert!(plan.fts_docs.iter().all(|doc| doc.context == CARD));
        reconcile_apply_fts(&conn, &mut fts, &plan).unwrap();
        assert_eq!(fts.search(CARD_ONLY_TERM, &enabled_chunk_ids_of(&conn, "d2"), 5).unwrap().len(), 2);
        assert_eq!(fts.search(CARD_ONLY_TERM, &enabled_chunk_ids_of(&conn, "d1"), 5).unwrap().len(), 2);

        // d1 所在库回退 off：卡片退出索引，d2 保持
        conn.execute(
            "UPDATE kb_bases SET data = ?1 WHERE id = 'kb-on'",
            params![base("kb-on", "off", &["d1"])],
        )
        .unwrap();
        conn.execute("UPDATE doc_segments SET index_dirty = 1", params![]).unwrap();
        let plan = reconcile_plan(&conn, &HashSet::new(), 20).unwrap();
        assert!(plan.fts_docs.iter().all(|doc| doc.doc_id == "d1"), "只有回退库要退出");
        assert!(plan.fts_docs.iter().all(|doc| doc.context.is_empty()));
        reconcile_apply_fts(&conn, &mut fts, &plan).unwrap();
        assert!(fts.search(CARD_ONLY_TERM, &enabled_chunk_ids_of(&conn, "d1"), 5).unwrap().is_empty());
        assert_eq!(fts.search(CARD_ONLY_TERM, &enabled_chunk_ids_of(&conn, "d2"), 5).unwrap().len(), 2);
        assert_eq!(column_text(&conn, "SELECT fts_card_hash FROM doc_segments WHERE id = ?1", "d1-seg-1"), None);

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[test]
    fn reconcile_plan_skips_busy_docs_and_caps_docs_per_round() {
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        insert_doc_row(&conn, "d2");
        set_context_config(&conn, context_config("on"));
        let fts_dir = temp_dir("plan-fts");
        let vectors_dir = temp_dir("plan-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &sample_doc()).expect("落库");
        write_doc_segments(&conn, &mut fts, &mut vectors, "d2", &sample_doc()).expect("落库");
        seed_card(&conn, "d1", 0, CARD, true);
        seed_card(&conn, "d2", 0, CARD, true);

        // 仍在生成队列的文档不补齐（等卡片生成完一次性对齐）
        let busy: HashSet<String> = ["d1".to_string()].into();
        let plan = reconcile_plan(&conn, &busy, 20).unwrap();
        assert_eq!(plan.segments.len(), 1);
        assert!(plan.segments.iter().all(|segment| segment.id == "d2-seg-1"));
        // 每轮文档数上限
        let plan = reconcile_plan(&conn, &HashSet::new(), 1).unwrap();
        assert_eq!(plan.segments.len(), 1);
        // 非缺口
        assert!(reconcile_plan(&conn, &HashSet::new(), 0).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[tokio::test]
    async fn embed_texts_batched_stops_at_first_failed_batch() {
        use crate::net::tests::{MockServer, mock_provider};
        let embedding_response = |vectors: &[&[f32]]| {
            let data: Vec<Value> = vectors
                .iter()
                .enumerate()
                .map(|(index, vector)| json!({ "index": index, "embedding": vector }))
                .collect();
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
                json!({ "data": data })
            )
        };
        let items: Vec<EmbedItem> = (1..=4)
            .map(|index| EmbedItem {
                chunk_id: format!("c{index}"),
                text: format!("t{index}"),
                card_hash: (index % 2 == 1).then(|| "card-hash".to_string()),
            })
            .collect();
        let model = json!({ "modelId": "text-emb" });

        // 批 1 成功、批 2 失败即停：返回已成功部分 + 错误
        let server = MockServer::new(vec![
            embedding_response(&[&[0.1, 0.2], &[0.3, 0.4]]),
            "HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n{}".to_string(),
        ]);
        let (chunks, error) =
            embed_texts_batched(&reqwest::Client::new(), &mock_provider(&server), &model, 2, &items).await;
        assert_eq!(server.requests.load(std::sync::atomic::Ordering::SeqCst), 2, "失败后不再请求后续批次");
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].chunk_id, "c1");
        assert_eq!(chunks[0].vector, vec![0.1, 0.2]);
        assert_eq!(chunks[0].card_hash.as_deref(), Some("card-hash"));
        assert_eq!(chunks[1].chunk_id, "c2");
        assert_eq!(chunks[1].vector, vec![0.3, 0.4]);
        assert_eq!(chunks[1].card_hash, None);
        assert!(error.is_some());

        // 全部成功：分批请求、顺序与卡片 hash 原样带回
        let server = MockServer::new(vec![
            embedding_response(&[&[0.1, 0.2], &[0.3, 0.4]]),
            embedding_response(&[&[0.5, 0.6], &[0.7, 0.8]]),
        ]);
        let (chunks, error) =
            embed_texts_batched(&reqwest::Client::new(), &mock_provider(&server), &model, 2, &items).await;
        assert!(error.is_none());
        assert_eq!(chunks.len(), 4);
        assert_eq!(chunks[3].chunk_id, "c4");
        assert_eq!(chunks[3].vector, vec![0.7, 0.8]);
        assert_eq!(server.requests.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn save_config_rename_refreshes_fts_doc_name() {
        // 生命周期（§4.7）：文档改名后 FTS 的 doc_name 字段即时刷新——
        // 按新文档名提问立即可检；旧名不再命中
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        let fts_dir = temp_dir("rename-fts");
        let vectors_dir = temp_dir("rename-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        let segments = sample_doc();
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &segments).expect("落库");

        // 改名（前端镜像回写：同一节点 id，name 变化）
        let renamed = json!({
            "id": "d1", "kind": "file", "name": "部署手册.md",
            "parentId": "root", "status": "ready", "createdAt": 0
        });
        let payload = KbConfigPayload {
            bases: Vec::new(),
            chunk_policies: Vec::new(),
            recall_policies: Vec::new(),
            doc_nodes: vec![renamed],
            doc_models: None,
            chunk_flags: Vec::new(),
            segment_flags: Vec::new(),
        };
        save_config(&conn, &mut fts, &mut vectors, &payload).expect("保存配置");

        let allow: Vec<String> = conn
            .prepare("SELECT id FROM doc_chunks WHERE doc_id = 'd1' AND enabled = 1")
            .unwrap()
            .query_map(params![], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        let hits = fts.search("部署手册", &allow, 5).unwrap();
        assert!(
            !hits.is_empty(),
            "新文档名应经 doc_name 字段命中，实际 {hits:?}"
        );
        let hits_old = fts.search("样本", &allow, 5).unwrap();
        assert!(
            hits_old.is_empty(),
            "旧文档名不应再命中（doc_name 已刷新），实际 {hits_old:?}"
        );

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    #[test]
    fn save_config_base_context_mode_marks_dirty_only_affected_docs() {
        // 知识库级灰度（计划 1.4）：库覆盖 on/off 变化只置脏该库文档中
        // 已有索引足迹的分段；其他库与未关联文档不受影响
        let conn = test_db();
        insert_doc_row(&conn, "d1");
        insert_doc_row(&conn, "d2");
        let fts_dir = temp_dir("gray-save-fts");
        let vectors_dir = temp_dir("gray-save-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &sample_doc()).expect("落库");
        write_doc_segments(&conn, &mut fts, &mut vectors, "d2", &sample_doc()).expect("落库");
        seed_card(&conn, "d1", 0, CARD, false);
        seed_card(&conn, "d2", 0, CARD, false);
        let node = |id: &str| {
            json!({
                "id": id, "kind": "file", "name": "样本.md",
                "parentId": "root", "status": "ready", "createdAt": 0,
            })
        };
        let dirty = |id: &str| column_i64(&conn, "SELECT index_dirty FROM doc_segments WHERE id = ?1", id);
        let payload = |mode: &str| KbConfigPayload {
            bases: vec![json!({
                "id": "kb-1", "name": "测试库", "desc": "",
                "recallPolicyId": null, "docIds": ["d1"], "folderIds": [],
                "contextMode": mode, "createdAt": 0,
            })],
            chunk_policies: Vec::new(),
            recall_policies: Vec::new(),
            doc_nodes: vec![node("d1"), node("d2")],
            doc_models: None,
            chunk_flags: Vec::new(),
            segment_flags: Vec::new(),
        };

        // 首次创建库并覆盖 on：全局 off → d1 生效 on，只有 d1 的卡分段置脏
        save_config(&conn, &mut fts, &mut vectors, &payload("on")).expect("保存配置");
        assert_eq!((dirty("d1-seg-1"), dirty("d2-seg-1")), (1, 0));

        // 补齐完成（模拟清脏）后库覆盖改回 off：d1 再次置脏（退出索引），d2 不动
        conn.execute("UPDATE doc_segments SET index_dirty = 0", params![]).unwrap();
        save_config(&conn, &mut fts, &mut vectors, &payload("off")).expect("保存配置");
        assert_eq!((dirty("d1-seg-1"), dirty("d2-seg-1")), (1, 0));

        // 仅改库名 / 描述不改变生效模式 → 不置脏
        conn.execute("UPDATE doc_segments SET index_dirty = 0", params![]).unwrap();
        let mut renamed = payload("off");
        renamed.bases[0]["name"] = json!("改名后的测试库");
        save_config(&conn, &mut fts, &mut vectors, &renamed).expect("保存配置");
        assert_eq!(dirty("d1-seg-1"), 0);

        // 文档移出库（docIds 清空）：库覆盖仍为 on，d1 生效 on→off → 置脏
        save_config(&conn, &mut fts, &mut vectors, &payload("on")).expect("保存配置");
        conn.execute("UPDATE doc_segments SET index_dirty = 0", params![]).unwrap();
        let mut moved = payload("on");
        moved.bases[0]["docIds"] = json!([]);
        save_config(&conn, &mut fts, &mut vectors, &moved).expect("保存配置");
        assert_eq!((dirty("d1-seg-1"), dirty("d2-seg-1")), (1, 0));

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    /* ============ 文件夹路径语义（阶段 2.4） ============ */

    fn folder_node(id: &str, name: &str, parent: &str) -> Value {
        json!({
            "id": id, "kind": "folder", "name": name,
            "parentId": parent, "createdAt": 0
        })
    }

    fn file_node(id: &str, name: &str, parent: &str) -> Value {
        json!({
            "id": id, "kind": "file", "name": name,
            "parentId": parent, "status": "ready", "createdAt": 0
        })
    }

    #[test]
    fn folder_paths_nested_and_move_detection() {
        let nodes = vec![
            folder_node("f1", "制度", "root"),
            folder_node("f2", "人事制度", "f1"),
            file_node("d1", "员工手册.md", "f2"),
            file_node("d2", "根目录说明.md", "root"),
        ];
        let paths = folder_paths(&nodes);
        assert_eq!(paths.get("d1").map(String::as_str), Some("制度 / 人事制度"));
        assert_eq!(paths.get("d2").map(String::as_str), Some(""));

        // 文档移出文件夹 → 路径变化被检出；未变化的文档不刷新
        let mut moved = nodes.clone();
        moved[2]["parentId"] = json!("root");
        assert_eq!(docs_with_folder_path_change(&nodes, &moved), vec!["d1".to_string()]);

        // 文件夹改名 → 其下文档路径变化；根目录文档不刷新
        let mut renamed = nodes.clone();
        renamed[1]["name"] = json!("人力资源制度");
        assert_eq!(docs_with_folder_path_change(&nodes, &renamed), vec!["d1".to_string()]);
    }

    #[test]
    fn folder_path_of_doc_walks_parent_chain() {
        let conn = test_db();
        insert_doc_node(&conn, &folder_node("f1", "制度", "root")).unwrap();
        insert_doc_node(&conn, &folder_node("f2", "人事制度", "f1")).unwrap();
        insert_doc_node(&conn, &file_node("d1", "员工手册.md", "f2")).unwrap();
        insert_doc_node(&conn, &file_node("d2", "根目录说明.md", "root")).unwrap();
        assert_eq!(folder_path_of_doc(&conn, "d1").unwrap(), "制度 / 人事制度");
        assert_eq!(folder_path_of_doc(&conn, "d2").unwrap(), "");
    }

    /// 文件夹路径只在开关打开时进索引：关闭时「人事制度」无法召回（正文 /
    /// 标题 / 文档名都不含该词），开启后重建索引即可召回并豁免红线
    #[test]
    fn folder_path_recall_follows_global_switch() {
        let conn = test_db();
        let fts_dir = temp_dir("folder-switch-fts");
        let vectors_dir = temp_dir("folder-switch-vecs");
        let mut fts = FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        insert_doc_node(&conn, &folder_node("f1", "制度", "root")).unwrap();
        insert_doc_node(&conn, &folder_node("f2", "人事制度", "f1")).unwrap();
        insert_doc_node(&conn, &file_node("d1", "员工手册.md", "f2")).unwrap();
        conn.execute(
            "INSERT INTO kb_bases (id, name, data) VALUES ('b1', '制度库', ?1)",
            params![json!({
                "id": "b1", "name": "制度库",
                "docIds": ["d1"], "folderIds": [], "recallPolicyId": "r1"
            })
            .to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_recall_policies (id, name, data) VALUES ('r1', '标准', ?1)",
            params![json!({ "id": "r1", "name": "标准", "topK": 8 }).to_string()],
        )
        .unwrap();
        let segments = vec![ingest::SegmentChunk {
            seq: 1,
            title: "年假".into(),
            content: "员工每年享有十天带薪休假，需提前申请。".into(),
            tokens: 20,
            children: vec![ingest::ChildChunk {
                seq: 1,
                title: "年假".into(),
                content: "员工每年享有十天带薪休假，需提前申请。".into(),
                tokens: 20,
            }],
        }];
        write_doc_segments(&conn, &mut fts, &mut vectors, "d1", &segments).expect("落库");

        let run = |query: &str, fts: &FtsIndex, vectors: &mut VectorStore, diagnose: bool| {
            let input = SearchInput {
                query: query.to_string(),
                base_ids: vec!["b1".into()],
                top_n: 5,
                budget_tokens: 2400,
                mode: "auto".into(),
                diagnose,
            };
            let (plans, skipped, _) = search_prepare(&conn, &input).expect("prepare");
            let query_vectors: HashMap<String, Vec<f32>> = HashMap::new();
            let batches =
                search_execute(&conn, fts, vectors, &plans, &input, &query_vectors).expect("execute");
            search_finalize(&input, &plans, skipped, batches)
        };

        // 默认关闭：路径不进索引，正文 / 标题 / 文档名都不含「人事制度」→ 零命中
        assert!(
            run("人事制度", &fts, &mut vectors, false).hits.is_empty(),
            "关闭时不应命中"
        );

        // 开启：保存配置触发重建；文件夹路径短语召回并豁免红线（诊断可见）
        save_retrieval_config(&conn, &mut fts, RetrievalConfig { folder_path_enabled: true, ..Default::default() })
            .expect("开启文件夹路径");
        let outcome = run("人事制度", &fts, &mut vectors, true);
        assert!(!outcome.hits.is_empty(), "开启后应经文件夹路径召回");
        let candidate = outcome
            .diagnosis
            .as_ref()
            .and_then(|diagnosis| diagnosis.bases.first())
            .and_then(|base| base.candidates.iter().find(|item| item.chunk_id == "d1-chunk-1"));
        let candidate = candidate.expect("诊断应包含文件夹路径召回候选");
        assert!(candidate.folder_phrase_hit, "文件夹路径短语信号应为 true");
        // 文件夹路径进索引不放水：知识库中不存在的内容仍然零命中
        assert!(
            run("慢阻肺", &fts, &mut vectors, false).hits.is_empty(),
            "开启后无关查询仍应零命中"
        );

        // 关闭：重建后恢复旧口径，路径不再参与检索
        save_retrieval_config(&conn, &mut fts, RetrievalConfig { folder_path_enabled: false, ..Default::default() })
            .expect("关闭文件夹路径");
        assert!(
            run("人事制度", &fts, &mut vectors, false).hits.is_empty(),
            "关闭后应恢复零命中"
        );

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }
}

#[cfg(test)]
/// 图片处理阶段 0：DocImageConfig 解析。验收口径：缺字段取默认；
/// imageMaxPerDoc clamp 1–200；imageMinSide clamp 32–1024；类型不符取默认。
mod doc_image_config_tests {
    use super::*;

    #[test]
    fn doc_image_config_defaults_and_clamps() {
        // 缺键 / 损坏 JSON / 空对象 → 全默认
        assert_eq!(DocImageConfig::parse(None), DocImageConfig::default());
        assert_eq!(DocImageConfig::parse(Some("not-json{")), DocImageConfig::default());
        assert_eq!(DocImageConfig::parse(Some("{}")), DocImageConfig::default());
        // 只带旧字段（阶段 0 前的存量配置）→ 新字段取默认
        assert_eq!(
            DocImageConfig::parse(Some(r#"{"llmModelId":"m-1","vlmModelId":null}"#)),
            DocImageConfig::default()
        );
        // 合法值原样保留
        assert_eq!(
            DocImageConfig::parse(Some(
                r#"{"imageEnabled":false,"imageMaxPerDoc":80,"imageMinSide":300}"#
            )),
            DocImageConfig {
                image_enabled: false,
                image_max_per_doc: 80,
                image_min_side: 300,
            }
        );
        // 越界 clamp：imageMaxPerDoc 1–200、imageMinSide 32–1024（区间端点合法）
        let clamped = |raw: &str| DocImageConfig::parse(Some(raw));
        assert_eq!(clamped(r#"{"imageMaxPerDoc":0}"#).image_max_per_doc, 1);
        assert_eq!(clamped(r#"{"imageMaxPerDoc":1}"#).image_max_per_doc, 1);
        assert_eq!(clamped(r#"{"imageMaxPerDoc":200}"#).image_max_per_doc, 200);
        assert_eq!(clamped(r#"{"imageMaxPerDoc":10000}"#).image_max_per_doc, 200);
        assert_eq!(clamped(r#"{"imageMinSide":0}"#).image_min_side, 32);
        assert_eq!(clamped(r#"{"imageMinSide":32}"#).image_min_side, 32);
        assert_eq!(clamped(r#"{"imageMinSide":1024}"#).image_min_side, 1024);
        assert_eq!(clamped(r#"{"imageMinSide":5000}"#).image_min_side, 1024);
        // 类型不符 → 该字段取默认（不因单字段损坏放弃整段配置）
        let mixed = clamped(r#"{"imageMaxPerDoc":"很多","imageMinSide":true}"#);
        assert_eq!(mixed.image_max_per_doc, DocImageConfig::default().image_max_per_doc);
        assert_eq!(mixed.image_min_side, DocImageConfig::default().image_min_side);
        // load：与 parse 同路径，走 kv 读取
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        assert_eq!(DocImageConfig::load(&conn).unwrap(), DocImageConfig::default());
        crate::db::kv_set(&conn, "fangcun-doc-models", Some(r#"{"imageMaxPerDoc":500}"#)).unwrap();
        let loaded = DocImageConfig::load(&conn).unwrap();
        assert_eq!(loaded.image_max_per_doc, 200);
        assert!(loaded.image_enabled);
        assert_eq!(loaded.image_min_side, 120);
    }
}

#[cfg(test)]
/// 图片处理阶段 1：抽取落盘 / stale 清理 / 替换映射 / 视觉占位符。
/// 验收口径：重处理不重复文件；旧图清理；每文档上限生效；
/// 文件缺失不影响文本；组 token 顺序稳定。
mod doc_image_tests {
    use super::*;

    fn test_db() -> Connection {
        let conn = Connection::open_in_memory().expect("内存库");
        crate::db::init_schema(&conn).expect("建表");
        conn
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-kbimg-{tag}-{stamp}"));
        std::fs::create_dir_all(&dir).expect("临时目录");
        dir
    }

    /// 把存储根指到临时目录（环境变量口径与 paths::storage_root 一致时才生效——
    /// 进程内只解析一次，这里直接在 docs_dir 下建夹具目录并清理）
    fn doc_images_dir_for(doc_id: &str) -> std::path::PathBuf {
        let dir = crate::paths::doc_images_dir(doc_id).expect("图片目录");
        dir
    }

    fn tiny_png(width: u32, height: u32) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, width, height);
            encoder.set_color(png::ColorType::Rgb);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().expect("PNG 头");
            writer.write_image_data(&vec![9u8, 8, 7].repeat((width * height) as usize)).expect("PNG 数据");
        }
        out
    }

    /// 写 zip 夹具（media 条目二进制）
    fn write_zip_files(path: &std::path::Path, files: &[(&str, Vec<u8>)]) {
        use std::io::Write as IoWrite;
        let cursor = std::io::Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let options =
            zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (entry, content) in files {
            writer.start_file(*entry, options).expect("写入条目");
            writer.write_all(content).expect("写入内容");
        }
        std::fs::write(path, writer.finish().unwrap().into_inner()).unwrap();
    }

    /// 插入 file 型文档节点（级联删除夹具）
    fn insert_doc_node_fixture(conn: &Connection, doc_id: &str) {
        let node = json!({
            "kind": "file", "id": doc_id, "name": "夹具.docx",
            "parentId": "root", "status": "ready", "createdAt": 0,
        });
        conn.execute(
            "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
             VALUES (?1, 'file', ?2, 'root', 'ready', 0, ?3)",
            params![doc_id, "夹具.docx", serde_json::to_string(&node).unwrap()],
        )
        .unwrap();
    }

    fn job(doc_id: &str, kind: ingest::DocKind, source: std::path::PathBuf) -> DocJob {
        DocJob {
            doc_id: doc_id.into(),
            kind,
            source_path: source.clone(),
            copy_path: source,
            store_copy: false,
            parent_max: 1024,
            child_max: 256,
            embedding: None,
        }
    }

    /// 抽取 + 落盘 + 键表：同哈希只留一份文件、一个 seq；同键表覆盖重复键
    #[test]
    fn extract_and_store_images_dedups_and_persists_files() {
        let dir = temp_dir("extract");
        let doc_path = dir.join("sample.docx");
        let doc_id = format!("doc-extract-{}", dir.file_name().unwrap().to_string_lossy());
        // 夹具：两个 rId 指向同一内容（同哈希）+ 一个独立内容
        let png = tiny_png(160, 160);
        write_zip_files(
            &doc_path,
            &[
                ("word/document.xml", br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body><w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rIdA"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p><w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rIdB"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:body></w:document>"#.to_vec()),
                ("word/_rels/document.xml.rels", br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdA" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/a.png"/><Relationship Id="rIdB" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/b.png"/></Relationships>"#.to_vec()),
                ("word/media/a.png", png.clone()),
                ("word/media/b.png", tiny_png(170, 160)),
            ],
        );
        let job = job(&doc_id, ingest::DocKind::Docx, doc_path.clone());
        let outcome = extract_and_store_images(&job, "", &image_extract_options(&DocImageConfig::default()))
            .expect("抽取成功");
        // 两个键、两行（不同哈希）
        assert_eq!(outcome.keys.len(), 2, "{:?}", outcome.keys);
        assert_eq!(outcome.rows.len(), 2);
        // 文件落盘且 image_id 与键表一致
        let images_dir = doc_images_dir_for(&doc_id);
        for row in &outcome.rows {
            assert!(images_dir.join(&row.image_id).is_file(), "{} 缺失", row.image_id);
            assert_eq!(row.mime, "image/png");
            assert!(row.width.is_some());
        }
        // 重抽取（同内容）：同哈希同 image_id，文件不重复写
        let outcome2 = extract_and_store_images(&job, "", &image_extract_options(&DocImageConfig::default()))
            .expect("重抽取");
        let ids1: Vec<&str> = outcome.rows.iter().map(|row| row.image_id.as_str()).collect();
        let ids2: Vec<&str> = outcome2.rows.iter().map(|row| row.image_id.as_str()).collect();
        assert_eq!(ids1, ids2, "同内容重处理 image_id 稳定（hash+mime）");
        let files = std::fs::read_dir(&images_dir).unwrap().flatten().count();
        assert_eq!(files, 2, "文件数不因重处理翻倍");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(crate::paths::docs_dir().unwrap().join(&doc_id));
    }

    /// md/html：本地相对图片抽取、远程保留、越界拒绝；重处理按 source_key 复用
    #[test]
    fn extract_md_images_reuses_by_source_key_on_reprocess() {
        let dir = temp_dir("md");
        let doc_id = format!("doc-md-{}", dir.file_name().unwrap().to_string_lossy());
        let images_dir = doc_images_dir_for(&doc_id);
        std::fs::write(dir.join("pic.png"), tiny_png(160, 160)).unwrap();
        let text = "![图一](pic.png)\n\n![远程](https://a/b.png)\n";
        let job_first = job(&doc_id, ingest::DocKind::Md, dir.join("doc.md"));
        let outcome = extract_and_store_images(&job_first, text, &image_extract_options(&DocImageConfig::default()))
            .expect("首次抽取");
        assert_eq!(outcome.rows.len(), 1, "{:?}", outcome.skipped);
        assert!(outcome.keys.contains_key("pic.png"));
        assert!(outcome.skipped.iter().any(|skip| skip.key == "https://a/b.png" && !skip.annotate));

        // 首次落库
        let conn = test_db();
        persist_doc_images(&conn, &doc_id, &outcome.rows).unwrap();

        // 重处理：副本目录没有兄弟图片 → 跳过；source_key 对齐现有行复用
        let copy_dir = crate::paths::docs_dir().unwrap().join(&doc_id);
        std::fs::create_dir_all(&copy_dir).unwrap();
        std::fs::write(copy_dir.join("doc.md"), text).unwrap();
        let job_re = job(&doc_id, ingest::DocKind::Md, copy_dir.join("doc.md"));
        let outcome_re = extract_and_store_images(&job_re, text, &image_extract_options(&DocImageConfig::default()))
            .expect("重处理抽取");
        assert!(outcome_re.rows.is_empty(), "副本目录缺图不重抽：{:?}", outcome_re.rows);
        let existing = load_doc_image_rows(&conn, &doc_id).unwrap();
        let values = build_image_token_values(&doc_id, &outcome_re, &existing, &HashMap::new());
        let value = values.get("pic.png").expect("复用键应可解析");
        match value {
            ingest::image_token::TokenValue::Block(block) => {
                assert!(block.contains("kbimg:"), "{block}");
                assert!(block.contains(&format!("kbimg:{doc_id}/")), "{block}");
            }
            other => panic!("应解析为占位符块：{other:?}"),
        }
        // stale 保留集合包含复用行
        let keep = stale_keep_ids(&outcome_re, &existing);
        assert!(keep.contains(&existing[0].id), "{keep:?}");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&copy_dir);
        let _ = images_dir;
    }

    /// 同一 source_key 内容变化：旧 image_id 不保留（哈希变 → 新行，旧图 stale 清理）
    #[test]
    fn stale_keep_ids_drops_changed_source_key() {
        let outcome = ImageExtractOutcome {
            rows: vec![ImageRow {
                image_id: "img-new.png".into(),
                sha256: "h2".into(),
                mime: "image/png".into(),
                byte_size: 1,
                width: Some(120),
                height: Some(120),
                seq: 1,
                source_key: "rIdA".into(),
                page_no: None,
                alt_caption: "新图".into(),
            }],
            keys: [(
                "rIdA".to_string(),
                KeyImage {
                    image_id: "img-new.png".into(),
                    seq: 1,
                    page_no: None,
                    alt_caption: "新图".into(),
                },
            )]
            .into_iter()
            .collect(),
            skipped: Vec::new(),
        };
        let existing = vec![DocImageRow {
            id: "img-old.png".into(),
            source_key: "rIdA".into(),
            mime: "image/png".into(),
            seq: 1,
            page_no: None,
            alt: "旧图".into(),
            status: 1,
            prompt_version: ingest::IMAGE_PROMPT_VERSION.into(),
            text: Some("旧解读".into()),
            error: None,
        }];
        let keep = stale_keep_ids(&outcome, &existing);
        assert!(keep.contains("img-new.png"));
        assert!(!keep.contains("img-old.png"), "内容变化后旧图应被清理：{keep:?}");
    }

    /// 短事务 upsert + stale 清理：既有 status/解读字段保留；旧行旧文件删除
    #[test]
    fn persist_and_cleanup_stale_images() {
        let conn = test_db();
        let doc_id = format!("doc-stale-{}", temp_dir("stale").file_name().unwrap().to_string_lossy());
        let images_dir = doc_images_dir_for(&doc_id);
        std::fs::write(images_dir.join("img-old.png"), b"old").unwrap();

        // 旧行带解读缓存字段（模拟阶段 2 产物）
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq, source_key, status, text, created_at)
             VALUES ('img-old.png', ?1, 'images/img-old.png', 'image/png', 3, 'oldhash', 1, 'rIdOld', 1, '旧解读', 1)",
            params![doc_id],
        ).unwrap();

        // 本轮新集合：一张新图
        let rows = vec![ImageRow {
            image_id: "img-new.png".into(),
            sha256: "newhash".into(),
            mime: "image/png".into(),
            byte_size: 10,
            width: Some(10),
            height: Some(10),
            seq: 1,
            source_key: "rIdNew".into(),
            page_no: None,
            alt_caption: String::new(),
        }];
        persist_doc_images(&conn, &doc_id, &rows).unwrap();
        let keep: HashSet<String> = ["img-new.png".to_string()].into_iter().collect();
        cleanup_stale_doc_images(&conn, &doc_id, &keep).unwrap();

        // 旧行删除、新行存在、旧文件删除
        let old: Option<String> = conn
            .query_row("SELECT text FROM doc_images WHERE id = 'img-old.png'", params![], |r| r.get(0))
            .ok();
        assert!(old.is_none(), "旧行应被 stale 清理");
        let (status, source_key): (i64, String) = conn
            .query_row(
                "SELECT status, source_key FROM doc_images WHERE id = 'img-new.png'",
                params![],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((status, source_key), (0, "rIdNew".to_string()));
        assert!(!images_dir.join("img-old.png").exists(), "旧文件应被清理");
        assert!(!images_dir.join("img-new.png").exists(), "新行文件由抽取阶段落盘（此处只验证清理不误删逻辑）");

        // upsert 冲突保留缓存字段（模拟阶段 2 后重处理）
        conn.execute(
            "UPDATE doc_images SET status = 1, text = '已解读' WHERE id = 'img-new.png'",
            params![],
        ).unwrap();
        persist_doc_images(&conn, &doc_id, &rows).unwrap();
        let (status, text): (i64, Option<String>) = conn
            .query_row(
                "SELECT status, text FROM doc_images WHERE id = 'img-new.png'",
                params![],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(status, 1, "upsert 不得冲掉解读状态");
        assert_eq!(text.as_deref(), Some("已解读"), "upsert 不得冲掉解读文本");
        let _ = std::fs::remove_dir_all(crate::paths::docs_dir().unwrap().join(&doc_id));
    }

    /// 空保留集合（关闭图片解读后重新处理）：整文档图片行与文件全部清理
    #[test]
    fn cleanup_stale_doc_images_empty_keep_removes_all() {
        let conn = test_db();
        let doc_id = format!("doc-off-{}", temp_dir("off").file_name().unwrap().to_string_lossy());
        let images_dir = doc_images_dir_for(&doc_id);
        for name in ["img-a.png", "img-b.jpg"] {
            std::fs::write(images_dir.join(name), b"bytes").unwrap();
            conn.execute(
                "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq, source_key, status, text, created_at)
                 VALUES (?1, ?2, ?3, 'image/png', 5, ?1, 1, 'k', 1, '解读', 1)",
                params![name, doc_id, format!("images/{name}")],
            )
            .unwrap();
        }
        cleanup_stale_doc_images(&conn, &doc_id, &HashSet::new()).unwrap();
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM doc_images WHERE doc_id = ?1", params![doc_id], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 0, "关闭图片后重新处理应清空 doc_images 行");
        for name in ["img-a.png", "img-b.jpg"] {
            assert!(!images_dir.join(name).exists(), "旧图片文件应被清理：{name}");
        }
        let _ = std::fs::remove_dir_all(crate::paths::docs_dir().unwrap().join(&doc_id));
    }

    /// 替换映射：抽取键 → 占位符；组 token 聚合有序；超上限首键标注；
    /// 标注型跳过 → 行内说明
    #[test]
    fn build_image_token_values_groups_and_notes() {
        let outcome = ImageExtractOutcome {
            rows: vec![
                ImageRow {
                    image_id: "img-1.jpg".into(),
                    sha256: "h1".into(),
                    mime: "image/jpeg".into(),
                    byte_size: 1,
                    width: Some(300),
                    height: Some(200),
                    seq: 1,
                    source_key: "p3:0".into(),
                    page_no: Some(3),
                    alt_caption: "走势图".into(),
                },
                ImageRow {
                    image_id: "img-2.png".into(),
                    sha256: "h2".into(),
                    mime: "image/png".into(),
                    byte_size: 1,
                    width: Some(300),
                    height: Some(200),
                    seq: 2,
                    source_key: "p3:1".into(),
                    page_no: Some(3),
                    alt_caption: String::new(),
                },
            ],
            keys: [
                (
                    "p3:0".to_string(),
                    KeyImage { image_id: "img-1.jpg".into(), seq: 1, page_no: Some(3), alt_caption: "走势图".into() },
                ),
                (
                    "p3:1".to_string(),
                    KeyImage { image_id: "img-2.png".into(), seq: 2, page_no: Some(3), alt_caption: String::new() },
                ),
                (
                    "rId4".to_string(),
                    KeyImage { image_id: "img-1.jpg".into(), seq: 1, page_no: None, alt_caption: "徽标".into() },
                ),
            ].into_iter().collect(),
            skipped: vec![
                SkippedImageEntry { key: "p4:0".into(), page_no: Some(4), reason: "图片编码暂不支持（JPX）".into(), annotate: true },
                SkippedImageEntry { key: "rId9".into(), page_no: None, reason: "已达每文档图片上限（40 张）".into(), annotate: false },
                SkippedImageEntry { key: "rId10".into(), page_no: None, reason: "已达每文档图片上限（40 张）".into(), annotate: false },
            ],
        };
        let values = build_image_token_values("doc-1", &outcome, &[], &HashMap::new());
        // 组 token：p3 → 两块按 seq 排序
        match values.get("p3") {
            Some(ingest::image_token::TokenValue::Blocks(blocks)) => {
                assert_eq!(blocks.len(), 2);
                assert!(blocks[0].contains("img-1.jpg") && blocks[0].contains("图 1 · 第 3 页 · 走势图"), "{}", blocks[0]);
                assert!(blocks[1].contains("img-2.png") && blocks[1].contains("图 2 · 第 3 页"), "{}", blocks[1]);
            }
            other => panic!("p3 组 token 缺失：{other:?}"),
        }
        // 页 4 只有标注型跳过 → 组块含说明
        match values.get("p4") {
            Some(ingest::image_token::TokenValue::Blocks(blocks)) => {
                assert_eq!(blocks.len(), 1);
                assert!(blocks[0].contains("图片编码暂不支持（JPX）"), "{}", blocks[0]);
            }
            other => panic!("p4 组 token 缺失：{other:?}"),
        }
        // docx 单键 → 占位符块（无页号）
        match values.get("rId4") {
            Some(ingest::image_token::TokenValue::Block(block)) => {
                assert_eq!(block, "![图 1 · 徽标](kbimg:doc-1/img-1.jpg)");
            }
            other => panic!("rId4 缺失：{other:?}"),
        }
        // xlsx 游离键（sheet→drawing 映射失败）→ x0 附录组（page_no=None 归 0 号组）
        let mut with_orphan = ImageExtractOutcome {
            rows: vec![ImageRow {
                image_id: "img-3.png".into(),
                sha256: "h3".into(),
                mime: "image/png".into(),
                byte_size: 1,
                width: Some(150),
                height: Some(150),
                seq: 1,
                source_key: "x0:0".into(),
                page_no: None,
                alt_caption: "表单图片（未能定位工作表）".into(),
            }],
            keys: [(
                "x0:0".to_string(),
                KeyImage {
                    image_id: "img-3.png".into(),
                    seq: 1,
                    page_no: None,
                    alt_caption: "表单图片（未能定位工作表）".into(),
                },
            )]
            .into_iter()
            .collect(),
            skipped: Vec::new(),
        };
        with_orphan.rows[0].source_key = "x0:0".into();
        let orphan_values = build_image_token_values("doc-1", &with_orphan, &[], &HashMap::new());
        match orphan_values.get("x0") {
            Some(ingest::image_token::TokenValue::Blocks(blocks)) => {
                assert_eq!(blocks.len(), 1);
                assert!(blocks[0].contains("kbimg:doc-1/img-3.png"), "{}", blocks[0]);
                assert!(blocks[0].contains("未能定位工作表"), "{}", blocks[0]);
            }
            other => panic!("x0 附录组缺失：{other:?}"),
        }
        // 超上限：首键说明、后续键剥离
        match values.get("rId9") {
            Some(ingest::image_token::TokenValue::Note(note)) => {
                assert!(note.contains("已达每文档图片上限"), "{note}");
            }
            other => panic!("rId9 缺失：{other:?}"),
        }
        assert!(!values.contains_key("rId10"), "后续超上限键应剥离：{:?}", values.keys().collect::<Vec<_>>());
    }

    /// 视觉占位符：扫描页图挂页末、独立图片挂正文开头
    #[test]
    fn insert_visual_placeholders_page_and_standalone() {
        let text = "## 第 1 页\n\n第一页转写\n\n## 第 2 页\n\n第二页转写\n";
        let blocks = vec![
            (Some(1usize), vec!["![图 1 · 第 1 页](kbimg:doc-1/img-a.jpg)".to_string()]),
            (Some(2usize), vec![
                "![图 2 · 第 2 页](kbimg:doc-1/img-b.jpg)".to_string(),
                "![图 3 · 第 2 页](kbimg:doc-1/img-c.jpg)".to_string(),
            ]),
        ];
        let out = insert_visual_placeholders(text, &blocks);
        assert!(
            out.contains("第一页转写\n\n![图 1 · 第 1 页](kbimg:doc-1/img-a.jpg)\n\n## 第 2 页"),
            "{out}"
        );
        assert!(
            out.contains("第二页转写\n\n![图 2 · 第 2 页](kbimg:doc-1/img-b.jpg)\n\n![图 3 · 第 2 页](kbimg:doc-1/img-c.jpg)"),
            "{out}"
        );
        // 独立图片：占位符在正文开头
        let standalone = vec![(None, vec!["![图 1](kbimg:doc-1/img.png)".to_string()])];
        let out = insert_visual_placeholders("转写文本", &standalone);
        assert!(out.starts_with("![图 1](kbimg:doc-1/img.png)\n\n转写文本"), "{out}");
    }

    /// pdf 页文本字符数（近整页背景判定输入）
    #[test]
    fn pdf_page_text_chars_counts_segments() {
        use crate::doc::media::build_image_token;
        let text = format!(
            "## 第 1 页\n\n{}字。\n\n{}\n\n## 第 2 页\n\n{}{}\n\n{}",
            "一".repeat(210),
            build_image_token("p1"),
            "短",
            build_image_token("p2"),
            build_image_token("p3"),
        );
        let chars = pdf_page_text_chars(&text);
        assert_eq!(chars.len(), 3, "{chars:?}");
        assert_eq!(chars[0].0, 1);
        assert!(chars[0].1 > 200, "页 1 文本字符数：{:?}", chars[0]);
        assert!(chars[1].1 < 200, "页 2 文本字符数：{:?}", chars[1]);
        assert_eq!(chars[2].0, 3);
        assert_eq!(chars[2].1, 0, "页 3 无正文");
    }

    /// 级联删除：doc_images 行随文档删除
    #[test]
    fn delete_docs_cascade_removes_image_rows() {
        let conn = test_db();
        let doc_id = "doc-cascade-img";
        insert_doc_node_fixture(&conn, doc_id);
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq) VALUES ('img-x.png', ?1, 'images/img-x.png', 'image/png', 1, 'x', 1)",
            params![doc_id],
        ).unwrap();
        let dir = crate::paths::docs_dir().unwrap().join(doc_id);
        std::fs::create_dir_all(dir.join("images")).unwrap();
        std::fs::write(dir.join("images/img-x.png"), b"x").unwrap();
        let fts_dir = temp_dir("cascade-fts");
        let mut fts = FtsIndex::open(&fts_dir).expect("FTS");
        let vectors_dir = temp_dir("cascade-vecs");
        let mut vectors = VectorStore::new(vectors_dir.clone());
        delete_docs_cascade(&conn, &mut fts, &mut vectors, &[doc_id.to_string()]).expect("级联删除");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM doc_images WHERE doc_id = ?1", params![doc_id], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0, "doc_images 行应随文档删除");
        assert!(!dir.exists(), "文档目录（含 images/）应被删除");
        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }

    /// 启动孤儿清扫（阶段 5）：doc_nodes 不存在的行与文件被清；存活文档不受影响
    #[test]
    fn sweep_orphan_doc_images_removes_rows_and_files() {
        let conn = test_db();
        let alive = format!("doc-sweep-alive-{}", std::process::id());
        let gone = format!("doc-sweep-gone-{}", std::process::id());
        insert_doc_node_fixture(&conn, &alive);
        for (doc_id, image_id) in [(&alive, "img-alive.png"), (&gone, "img-gone.png")] {
            conn.execute(
                "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq)
                 VALUES (?1, ?2, ?3, 'image/png', 1, ?1, 1)",
                params![image_id, doc_id, format!("images/{image_id}")],
            )
            .unwrap();
            let dir = crate::paths::docs_dir().unwrap().join(doc_id).join("images");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(image_id), b"x").unwrap();
        }
        let alive_file = crate::paths::docs_dir().unwrap().join(&alive).join("images/img-alive.png");
        let gone_dir = crate::paths::docs_dir().unwrap().join(&gone).join("images");

        sweep_orphan_doc_images(&conn).expect("孤儿清扫");

        let alive_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM doc_images WHERE doc_id = ?1",
                params![alive],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(alive_rows, 1, "存活文档的图片行不得被清");
        assert!(alive_file.is_file(), "存活文档的图片文件不得被删");
        let gone_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM doc_images WHERE doc_id = ?1",
                params![gone],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(gone_rows, 0, "孤儿行应被清理");
        assert!(!gone_dir.exists(), "孤儿行的图片文件与空目录应被清理");

        // 幂等：再次启动清扫不报错、不误删存活行
        sweep_orphan_doc_images(&conn).expect("重复清扫");
        let alive_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM doc_images WHERE doc_id = ?1",
                params![alive],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(alive_rows, 1);

        let _ = std::fs::remove_dir_all(crate::paths::docs_dir().unwrap().join(&alive));
        let _ = std::fs::remove_dir_all(crate::paths::docs_dir().unwrap().join(&gone));
    }

    /* ============ 阶段 2：解读编排 / 缓存 / 回写 ============ */

    fn vision_ok_response(text: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
            json!({ "choices": [{ "message": { "content": text } }] })
        )
    }

    fn vlm_only_plans(provider: &Value) -> VisionPlans {
        VisionPlans {
            vlm: Some(VisionPlan {
                provider: provider.clone(),
                model: json!({ "id": "vlm-1", "modelId": "vlm-1", "category": "vlm" }),
                kind: "vlm",
            }),
            ocr: None,
            issues: Vec::new(),
        }
    }

    /// 图片夹具：写入 images/<image_id>，返回 (dir, image_id, hash, bytes)
    fn image_fixture(doc_id: &str) -> (std::path::PathBuf, String, String, Vec<u8>) {
        let images_dir = doc_images_dir_for(doc_id);
        let png = tiny_png(8, 8);
        let hash = crate::doc::media::sha256_hex(&png);
        let image_id = crate::doc::media::image_id_for(&hash, "image/png");
        std::fs::write(images_dir.join(&image_id), &png).unwrap();
        (images_dir, image_id, hash, png)
    }

    /// 有效缓存：不发起任何网络请求，直接产出正文注解
    #[tokio::test]
    async fn interpret_doc_images_reuses_cache_without_network() {
        use crate::net::tests::{MockServer, mock_provider};
        let conn = test_db();
        let doc_id = format!(
            "doc-img-cache-{}",
            temp_dir("cache").file_name().unwrap().to_string_lossy()
        );
        insert_doc_node_fixture(&conn, &doc_id);
        let (images_dir, image_id, hash, png) = image_fixture(&doc_id);
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq, status,
                                     prompt_version, text, tokens)
             VALUES (?1, ?2, ?3, 'image/png', ?4, ?5, 1, 1, ?6, '缓存解读', 12)",
            params![
                image_id,
                doc_id,
                format!("images/{image_id}"),
                png.len() as i64,
                hash,
                ingest::IMAGE_PROMPT_VERSION
            ],
        )
        .unwrap();
        let server = MockServer::new(Vec::new());
        let plans = vlm_only_plans(&mock_provider(&server));
        let rows = load_doc_image_rows(&conn, &doc_id).expect("读行");
        assert!(rows[0].cache_valid());
        let mut progress = |_detail: String| {};
        let outcome = interpret_doc_images(
            &reqwest::Client::new(),
            &job(&doc_id, ingest::DocKind::Docx, images_dir.join("x.docx")),
            &plans,
            &rows,
            &mut progress,
        )
        .await;
        assert_eq!(
            server.requests.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "缓存命中不得调用模型"
        );
        assert!(outcome.updates.is_empty());
        assert_eq!(outcome.cached, 1);
        assert_eq!(
            outcome.annotations.get(&image_id),
            Some(&ImageAnnotation::Reading("缓存解读".into()))
        );
        let _ = std::fs::remove_dir_all(crate::paths::docs_dir().unwrap().join(&doc_id));
    }

    /// status=2：重处理重试成功并回写文本 / 状态 / tokens / engine / attempts
    #[tokio::test]
    async fn interpret_doc_images_retries_failed_and_writes_back() {
        use crate::net::tests::{MockServer, mock_provider};
        let conn = test_db();
        let doc_id = format!(
            "doc-img-retry-{}",
            temp_dir("retry").file_name().unwrap().to_string_lossy()
        );
        insert_doc_node_fixture(&conn, &doc_id);
        let (images_dir, image_id, hash, png) = image_fixture(&doc_id);
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq, status,
                                     prompt_version, error, attempts)
             VALUES (?1, ?2, ?3, 'image/png', ?4, ?5, 1, 2, ?6, '旧失败', 1)",
            params![
                image_id,
                doc_id,
                format!("images/{image_id}"),
                png.len() as i64,
                hash,
                ingest::IMAGE_PROMPT_VERSION
            ],
        )
        .unwrap();
        let server = MockServer::new(vec![vision_ok_response("新解读")]);
        let plans = vlm_only_plans(&mock_provider(&server));
        let rows = load_doc_image_rows(&conn, &doc_id).expect("读行");
        assert!(!rows[0].cache_valid());
        let mut progress = |_detail: String| {};
        let outcome = interpret_doc_images(
            &reqwest::Client::new(),
            &job(&doc_id, ingest::DocKind::Docx, images_dir.join("x.docx")),
            &plans,
            &rows,
            &mut progress,
        )
        .await;
        assert_eq!(server.requests.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(outcome.interpreted, 1);
        assert_eq!(
            outcome.annotations.get(&image_id),
            Some(&ImageAnnotation::Reading("新解读".into()))
        );
        persist_doc_image_interpretations(&conn, &doc_id, &outcome.updates).expect("回写");
        let (status, text, error, attempts, tokens, engine): (
            i64,
            Option<String>,
            Option<String>,
            i64,
            i64,
            String,
        ) = conn
            .query_row(
                "SELECT status, text, error, attempts, tokens, engine FROM doc_images WHERE id = ?1",
                params![image_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(status, 1);
        assert_eq!(text.as_deref(), Some("新解读"));
        assert!(error.is_none(), "{error:?}");
        assert_eq!(attempts, 0, "成功应清零失败计数");
        assert!(tokens > 0);
        assert!(engine.contains("vlm=vlm-1"), "{engine}");
        let _ = std::fs::remove_dir_all(crate::paths::docs_dir().unwrap().join(&doc_id));
    }

    /// attempts 语义：失败累计 +1，成功清零（与上下文卡一致）
    #[test]
    fn persist_image_interpretations_tracks_attempts() {
        let conn = test_db();
        let doc_id = "doc-img-attempts";
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq, status)
             VALUES ('img-a.png', ?1, 'images/img-a.png', 'image/png', 1, 'h', 1, 0)",
            params![doc_id],
        )
        .unwrap();
        let failure = ImageInterpretation {
            status: 2,
            engine: "vlm=vlm-1".into(),
            prompt_version: ingest::IMAGE_PROMPT_VERSION.into(),
            error: Some("失败".into()),
            ..Default::default()
        };
        let updates = vec![("img-a.png".to_string(), failure.clone())];
        persist_doc_image_interpretations(&conn, doc_id, &updates).unwrap();
        persist_doc_image_interpretations(&conn, doc_id, &updates).unwrap();
        let attempts: i64 = conn
            .query_row(
                "SELECT attempts FROM doc_images WHERE id = 'img-a.png'",
                params![],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(attempts, 2, "连续失败累计");
        let success = ImageInterpretation {
            status: 1,
            text: Some("成功".into()),
            error: None,
            ..failure
        };
        persist_doc_image_interpretations(
            &conn,
            doc_id,
            &[("img-a.png".to_string(), success)],
        )
        .unwrap();
        let (attempts, status, text, error): (i64, i64, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT attempts, status, text, error FROM doc_images WHERE id = 'img-a.png'",
                params![],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(attempts, 0, "成功清零失败计数");
        assert_eq!(status, 1);
        assert_eq!(text.as_deref(), Some("成功"));
        assert!(error.is_none());
    }

    /// 独立图片视觉转写：首次调用落盘 + 回写；二次按 sha256 缓存命中 0 请求
    #[tokio::test]
    async fn transcribe_visual_standalone_reuses_hash_cache() {
        use crate::net::tests::{MockServer, mock_provider};
        let conn = test_db();
        let doc_id = format!(
            "doc-img-standalone-{}",
            temp_dir("standalone").file_name().unwrap().to_string_lossy()
        );
        insert_doc_node_fixture(&conn, &doc_id);
        let source_dir = temp_dir("standalone-src");
        let source = source_dir.join("source.png");
        std::fs::write(&source, tiny_png(32, 32)).unwrap();
        let doc_job = job(&doc_id, ingest::DocKind::Image, source);

        let server = MockServer::new(vec![vision_ok_response("整图转写")]);
        let plans = vlm_only_plans(&mock_provider(&server));
        let mut progress = |_detail: String| {};
        let transcription = transcribe_visual(
            &reqwest::Client::new(),
            &doc_job,
            &plans,
            &HashMap::new(),
            &mut progress,
        )
        .await
        .expect("独立图片转写");
        assert_eq!(server.requests.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(transcription.text, "整图转写");
        assert_eq!(transcription.pages.len(), 1);
        assert_eq!(transcription.pages[0].reading.status, 1);

        // 落盘 + 写行 + 写解读 → 缓存可读
        let stored = persist_visual_images(&doc_job, &transcription.pages);
        assert_eq!(stored.len(), 1);
        let rows: Vec<ImageRow> = stored.iter().map(|(row, _)| row.clone()).collect();
        persist_doc_images(&conn, &doc_id, &rows).unwrap();
        let updates: Vec<(String, ImageInterpretation)> = stored
            .iter()
            .map(|(row, reading)| {
                (row.image_id.clone(), reading.clone().into_interpretation())
            })
            .collect();
        persist_doc_image_interpretations(&conn, &doc_id, &updates).unwrap();
        let cache = load_visual_cache(&conn, &doc_id).unwrap();
        assert_eq!(cache.len(), 1, "成功行应进入视觉缓存");

        // 二次转写：空 mock 端点（0 预期请求），缓存命中复用文本
        let empty_server = MockServer::new(Vec::new());
        let cached_plans = vlm_only_plans(&mock_provider(&empty_server));
        let again = transcribe_visual(
            &reqwest::Client::new(),
            &doc_job,
            &cached_plans,
            &cache,
            &mut progress,
        )
        .await
        .expect("缓存转写");
        assert_eq!(
            empty_server.requests.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "缓存命中不得调用模型"
        );
        assert_eq!(again.text, "整图转写");

        let _ = std::fs::remove_dir_all(crate::paths::docs_dir().unwrap().join(&doc_id));
        let _ = std::fs::remove_dir_all(&source_dir);
    }

    /// 未配置模型：不发起网络、不改状态；已抽取图仅占位，旧失败仍显示说明
    #[tokio::test]
    async fn interpret_doc_images_without_models_does_not_call() {
        use crate::net::tests::MockServer;
        let conn = test_db();
        let doc_id = format!(
            "doc-img-nomodel-{}",
            temp_dir("nomodel").file_name().unwrap().to_string_lossy()
        );
        insert_doc_node_fixture(&conn, &doc_id);
        let (images_dir, image_id, hash, png) = image_fixture(&doc_id);
        // 第二张：不同内容，模拟上次失败
        let png2 = tiny_png(9, 9);
        let hash2 = crate::doc::media::sha256_hex(&png2);
        let image_id2 = crate::doc::media::image_id_for(&hash2, "image/png");
        std::fs::write(images_dir.join(&image_id2), &png2).unwrap();
        conn.execute(
            "INSERT INTO doc_images (id, doc_id, path, mime, byte_size, sha256, seq, status,
                                     prompt_version, error, attempts)
             VALUES (?1, ?2, ?3, 'image/png', ?4, ?5, 1, 0, '', NULL, 0),
                    (?6, ?2, ?7, 'image/png', ?8, ?9, 2, 2, ?10, '旧失败', 2)",
            params![
                image_id,
                doc_id,
                format!("images/{image_id}"),
                png.len() as i64,
                hash,
                image_id2,
                format!("images/{image_id2}"),
                png2.len() as i64,
                hash2,
                ingest::IMAGE_PROMPT_VERSION,
            ],
        )
        .unwrap();
        let server = MockServer::new(Vec::new());
        let rows = load_doc_image_rows(&conn, &doc_id).expect("读行");
        let mut progress = |_detail: String| {};
        let outcome = interpret_doc_images(
            &reqwest::Client::new(),
            &job(&doc_id, ingest::DocKind::Docx, images_dir.join("x.docx")),
            &VisionPlans::default(),
            &rows,
            &mut progress,
        )
        .await;
        assert_eq!(
            server.requests.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "无模型不得发起请求"
        );
        assert!(outcome.updates.is_empty());
        assert!(outcome.annotations.get(&image_id).is_none(), "status=0 不应有解读行");
        assert_eq!(
            outcome.annotations.get(&image_id2),
            Some(&ImageAnnotation::Note("［解读失败：旧失败］".into()))
        );
        let (status, text): (i64, Option<String>) = conn
            .query_row(
                "SELECT status, text FROM doc_images WHERE id = ?1",
                params![image_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(status, 0);
        assert!(text.is_none());
        let _ = std::fs::remove_dir_all(crate::paths::docs_dir().unwrap().join(&doc_id));
    }

    /// 正文块注入解读：占位符首行、解读第二行、无空行
    #[test]
    fn build_image_token_values_attaches_reading() {        let outcome = ImageExtractOutcome {
            rows: vec![ImageRow {
                image_id: "img-a.png".into(),
                sha256: "h".into(),
                mime: "image/png".into(),
                byte_size: 1,
                width: Some(160),
                height: Some(120),
                seq: 1,
                source_key: "rIdA".into(),
                page_no: None,
                alt_caption: "趋势图".into(),
            }],
            keys: [(
                "rIdA".to_string(),
                KeyImage {
                    image_id: "img-a.png".into(),
                    seq: 1,
                    page_no: None,
                    alt_caption: "趋势图".into(),
                },
            )]
            .into_iter()
            .collect(),
            skipped: Vec::new(),
        };
        let annotations = HashMap::from([(
            "img-a.png".to_string(),
            ImageAnnotation::Reading("销售额逐月上升".into()),
        )]);
        let values = build_image_token_values("doc-1", &outcome, &[], &annotations);
        match values.get("rIdA") {
            Some(ingest::image_token::TokenValue::Block(block)) => {
                assert_eq!(
                    block,
                    "![图 1 · 趋势图](kbimg:doc-1/img-a.png)\n图片解读：销售额逐月上升"
                );
            }
            other => panic!("rIdA 缺失：{other:?}"),
        }
    }

    /// 图片处理阶段 3：命中分段按 `kbimg:` 标记回查 doc_images——按出现顺序、
    /// 同图去重、缺失跳过、跨文档不串、纯文本命中不查图。
    #[test]
    fn attach_hit_images_fills_ordered_and_deduped_lists() {
        let conn = test_db();
        let rows = [
            ("img-a.png", "doc-1", "image/png", Some(3i64), Some(1280i64), Some(720i64)),
            ("img-b.jpg", "doc-1", "image/jpeg", None, None, None),
            ("img-c.png", "doc-2", "image/png", None, Some(64i64), None),
        ];
        for (id, doc_id, mime, page, width, height) in rows {
            conn.execute(
                "INSERT INTO doc_images
                   (id, doc_id, path, mime, byte_size, width, height, sha256, seq, source_key, page_no, alt, status)
                 VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7, 1, '', ?8, ?9, 0)",
                params![
                    id,
                    doc_id,
                    format!("images/{id}"),
                    mime,
                    width,
                    height,
                    id,
                    page,
                    format!("图 {}", id)
                ],
            )
            .expect("插入图片行");
        }
        let hit = |doc_id: &str, chunk_id: &str, content: &str| SearchHit {
            doc_id: doc_id.into(),
            doc_name: "手册.md".into(),
            chunk_id: chunk_id.into(),
            segment_id: None,
            chunk_seq: 1,
            segment_seq: None,
            title: "架构".into(),
            content: content.into(),
            tokens: 10,
            score: 1.0,
            images: Vec::new(),
        };
        let mut outcome = SearchOutcome {
            mode: "auto".into(),
            bases: vec!["库".into()],
            top_n: 6,
            budget_tokens: 8000,
            budget_approx: false,
            hits: vec![
                hit(
                    "doc-1",
                    "c1",
                    "![图 1](kbimg:doc-1/img-a.png)\n\
                     ![图 2](kbimg:doc-1/img-b.jpg)\n\
                     ![图 1 重复](kbimg:doc-1/img-a.png)",
                ),
                hit("doc-1", "c2", "![缺失](kbimg:doc-1/img-missing.png)"),
                hit("doc-2", "c3", "![图 1](kbimg:doc-2/img-c.png)"),
                hit("doc-2", "c4", "纯文本分段"),
            ],
            dropped: 0,
            skipped_bases: Vec::new(),
            diagnosis: None,
        };
        attach_hit_images(&conn, &mut outcome).expect("回查图片");

        let ids: Vec<&str> = outcome.hits[0].images.iter().map(|i| i.image_id.as_str()).collect();
        assert_eq!(ids, vec!["img-a.png", "img-b.jpg"], "按出现顺序且去重");
        assert_eq!(
            outcome.hits[0].images[0],
            HitImage {
                image_id: "img-a.png".into(),
                alt: "图 img-a.png".into(),
                page_no: Some(3),
                mime: "image/png".into(),
                width: Some(1280),
                height: Some(720),
            }
        );
        assert!(outcome.hits[1].images.is_empty(), "库中缺失的行跳过");
        assert_eq!(outcome.hits[2].images.len(), 1, "跨文档不串");
        assert_eq!(outcome.hits[2].images[0].image_id, "img-c.png");
        assert!(outcome.hits[3].images.is_empty(), "纯文本命中不产生图片");
    }
}
