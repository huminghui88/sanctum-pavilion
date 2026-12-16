//! MonaVec 向量检索：按 embedding 模型分库；向量以 f32 LE BLOB 存于 SQLite
//! （作为可重建的事实源），MonaVec 索引作为检索引擎落盘 cache/monavec/<model>.mvec。
//!
//! MonaVec 不支持删除单条向量：变更后按模型从 SQLite 重建索引（个人规模下重建
//! 开销可忽略），并同步重建 chunk_id ↔ u64 的 id 映射。

use std::collections::HashMap;
use std::path::PathBuf;

use monavec_core::{Config, Metric, MonaVec};
use rusqlite::{params, Connection, Row};

use crate::error::{AppError, AppResult};

/// 每个模型一份在内存中的索引与其 id 映射
struct ModelIndex {
    mona: MonaVec,
    id_to_chunk: HashMap<u64, String>,
    chunk_to_id: HashMap<String, u64>,
    /// 原始向量（按 mona id）：量化分失真时用精确余弦重排与打分
    raw: HashMap<u64, Vec<f32>>,
}

pub struct VectorStore {
    dir: PathBuf,
    indexes: HashMap<String, ModelIndex>,
}

/// 模型索引的落盘路径
fn model_path(dir: &PathBuf, model_id: &str) -> PathBuf {
    // 模型配置 id 由前端生成（字母数字与连字符），可安全作为文件名；
    // 仍做一次净化避免意外字符。
    let safe: String = model_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    dir.join(format!("{safe}.mvec"))
}

/// 从 SQLite 读取该模型的全部向量行
fn load_rows(conn: &Connection, model_id: &str) -> AppResult<Vec<(String, usize, Vec<u8>)>> {
    let mut stmt = conn.prepare(
        "SELECT chunk_id, dim, vector FROM doc_vectors WHERE model_id = ?1 ORDER BY chunk_id",
    )?;
    let rows = stmt.query_map(params![model_id], |row: &Row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as usize, row.get::<_, Vec<u8>>(2)?))
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

fn blob_to_vec(dim: usize, blob: &[u8]) -> Option<Vec<f32>> {
    if blob.len() != dim * 4 {
        return None;
    }
    let mut vector = Vec::with_capacity(dim);
    for chunk in blob.chunks_exact(4) {
        vector.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Some(vector)
}

fn vec_to_blob(vector: &[f32]) -> Vec<u8> {
    let mut blob = Vec::with_capacity(vector.len() * 4);
    for value in vector {
        blob.extend_from_slice(&value.to_le_bytes());
    }
    blob
}

impl VectorStore {
    pub fn new(dir: PathBuf) -> VectorStore {
        VectorStore {
            dir,
            indexes: HashMap::new(),
        }
    }

    /// 惰性加载（或创建）模型索引：优先读 .mvec，缺失时从 SQLite 重建
    fn ensure_index(
        &mut self,
        conn: &Connection,
        model_id: &str,
    ) -> AppResult<Option<&mut ModelIndex>> {
        if self.indexes.contains_key(model_id) {
            return Ok(self.indexes.get_mut(model_id));
        }
        let rows = load_rows(conn, model_id)?;
        if rows.is_empty() {
            return Ok(None);
        }
        let dim = rows[0].1;
        let path = model_path(&self.dir, model_id);
        let mut id_to_chunk = HashMap::new();
        let mut chunk_to_id = HashMap::new();
        let mut ids: Vec<u64> = Vec::with_capacity(rows.len());
        let mut vectors: Vec<Vec<f32>> = Vec::with_capacity(rows.len());
        for (position, (chunk_id, row_dim, blob)) in rows.into_iter().enumerate() {
            if row_dim != dim {
                continue; // 维度不一致的脏行跳过（模型维度变更后的残留）
            }
            let mona_id = position as u64;
            ids.push(mona_id);
            vectors.push(blob_to_vec(dim, &blob).ok_or_else(|| {
                AppError::Index(format!("向量数据长度异常（chunk {chunk_id}）"))
            })?);
            id_to_chunk.insert(mona_id, chunk_id.clone());
            chunk_to_id.insert(chunk_id, mona_id);
        }
        let mona = if path.exists() {
            MonaVec::load(path.to_string_lossy().as_ref())?
        } else {
            let mut mona = MonaVec::new(Config::new(dim, Metric::Cosine, 4))?;
            mona.add(&ids, &vectors)?;
            mona.build()?;
            mona.save(path.to_string_lossy().as_ref())?;
            mona
        };
        let mut raw = HashMap::new();
        for (id, vector) in ids.iter().zip(vectors) {
            raw.insert(*id, vector);
        }
        self.indexes.insert(
            model_id.to_string(),
            ModelIndex { mona, id_to_chunk, chunk_to_id, raw },
        );
        Ok(self.indexes.get_mut(model_id))
    }

    /// 写入（覆盖）一批向量并落盘索引
    pub fn upsert_vectors(
        &mut self,
        conn: &Connection,
        model_id: &str,
        items: &[(String, Vec<f32>)],
    ) -> AppResult<()> {
        if items.is_empty() {
            return Ok(());
        }
        let dim = items[0].1.len();
        for (chunk_id, vector) in items {
            if vector.len() != dim {
                return Err(AppError::Index(format!(
                    "向量维度不一致（chunk {chunk_id}：{}/{dim}）",
                    vector.len()
                )));
            }
            conn.execute(
                "INSERT INTO doc_vectors (chunk_id, model_id, dim, vector) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(chunk_id) DO UPDATE SET model_id = excluded.model_id,
                   dim = excluded.dim, vector = excluded.vector",
                params![chunk_id, model_id, dim as i64, vec_to_blob(vector)],
            )?;
        }
        // 重建该模型索引（含落盘）
        self.rebuild_model(conn, model_id)
    }

    /// 从 SQLite 重建某模型的内存索引并落盘
    pub fn rebuild_model(&mut self, conn: &Connection, model_id: &str) -> AppResult<()> {
        self.indexes.remove(model_id);
        let result = self.ensure_index(conn, model_id)?;
        // 行全被删除时 ensure_index 返回 None（索引清空），此时移除落盘文件
        if result.is_none() {
            let path = model_path(&self.dir, model_id);
            if path.exists() {
                std::fs::remove_file(path)?;
            }
        }
        Ok(())
    }

    /// 删除切片的向量（含索引重建）
    pub fn delete_chunks(&mut self, conn: &Connection, chunk_ids: &[String]) -> AppResult<()> {
        if chunk_ids.is_empty() {
            return Ok(());
        }
        // 先找出受影响的模型，再删除行（切片量小，逐条查询足够）
        let mut affected: Vec<String> = Vec::new();
        for chunk_id in chunk_ids {
            let mut stmt = conn
                .prepare("SELECT DISTINCT model_id FROM doc_vectors WHERE chunk_id = ?1")?;
            let rows = stmt.query_map(params![chunk_id], |row| row.get::<_, String>(0))?;
            for row in rows {
                let model_id = row?;
                if !affected.contains(&model_id) {
                    affected.push(model_id);
                }
            }
            conn.execute("DELETE FROM doc_vectors WHERE chunk_id = ?1", params![chunk_id])?;
        }
        for model_id in affected {
            self.rebuild_model(conn, &model_id)?;
        }
        Ok(())
    }

    /// 向量检索：返回 (chunk_id, 相似度 0~1)，按相似度降序。
    /// allowlist 为允许参与的切片 id（停用 / 范围外切片不参与）。
    pub fn search(
        &mut self,
        conn: &Connection,
        model_id: &str,
        query: &[f32],
        top_k: usize,
        allowlist: &[String],
    ) -> AppResult<Vec<(String, f32)>> {
        if allowlist.is_empty() {
            return Ok(Vec::new());
        }
        let Some(index) = self.ensure_index(conn, model_id)? else {
            return Ok(Vec::new());
        };
        let allow_u64: Option<Vec<u64>> = if allowlist.len() == index.chunk_to_id.len() {
            None // 全量时无需 allowlist
        } else {
            Some(
                allowlist
                    .iter()
                    .filter_map(|id| index.chunk_to_id.get(id).copied())
                    .collect(),
            )
        };
        if let Some(list) = &allow_u64 {
            if list.is_empty() {
                return Ok(Vec::new());
            }
        }
        let references = allow_u64.as_deref();
        let results = index.mona.search(query, top_k, references)?;
        // MonaVec 4bit 量化分受量化误差影响（实测会出现超界/失真值），
        // 排序与得分改用原始向量的精确余弦——量化引擎只负责提供候选集
        let mut hits: Vec<(String, f32)> = Vec::with_capacity(results.len());
        for hit in results {
            let Some(chunk_id) = index.id_to_chunk.get(&hit.id).cloned() else { continue };
            let cosine = index
                .raw
                .get(&hit.id)
                .map(|vector| cosine_similarity(vector, query))
                .unwrap_or(0.0);
            hits.push((chunk_id, cosine));
        }
        hits.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        hits.truncate(top_k);
        Ok(hits)
    }

    /// 丢弃全部内存索引（应用关闭 / 大规模变更后调用）
    pub fn clear_memory(&mut self) {
        self.indexes.clear();
    }
}

/// 精确余弦相似度：用 SQLite `doc_vectors` 里的原始向量与查询向量计算。
/// MonaVec 的量化检索分只用于排序近似（受 4bit 量化与 clamp 影响，值域
/// 不能作绝对门槛）；相关性判定需要真实余弦作语义相似度门槛。
/// 缺向量 / 维度不符返回 0。
pub fn exact_cosine(conn: &Connection, model_id: &str, chunk_id: &str, query: &[f32]) -> f32 {
    let row: Option<(usize, Vec<u8>)> = conn
        .query_row(
            "SELECT dim, vector FROM doc_vectors WHERE chunk_id = ?1 AND model_id = ?2",
            params![chunk_id, model_id],
            |row| Ok((row.get::<_, i64>(0)? as usize, row.get::<_, Vec<u8>>(1)?)),
        )
        .ok();
    let Some((dim, blob)) = row else { return 0.0 };
    if dim != query.len() {
        return 0.0;
    }
    let Some(vector) = blob_to_vec(dim, &blob) else { return 0.0 };
    cosine_similarity(&vector, query)
}

/// 两个等长 f32 向量的余弦相似度（维度不符返回 0）
fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0f32;
    let mut norm_a = 0.0f32;
    let mut norm_b = 0.0f32;
    for (x, y) in a.iter().zip(b.iter()) {
        dot += x * y;
        norm_a += x * x;
        norm_b += y * y;
    }
    if norm_a <= f32::EPSILON || norm_b <= f32::EPSILON {
        return 0.0;
    }
    (dot / (norm_a.sqrt() * norm_b.sqrt())).clamp(-1.0, 1.0)
}
