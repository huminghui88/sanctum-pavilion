//! 检索评测设施（检索增强方案 §5）：ground truth 载体 + 指标计算 + 离线评测 harness。
//!
//! 现状：`cargo test` 只有检索行为单测（红线 / 融合 / 分词），没有 ground truth
//! 评测——上下文卡这类索引侧增强无法量化收益。本模块补齐最小评测设施：
//!
//! - **指标**（[`recall_at_k`] / [`precision_at_k`] / [`mrr`] / [`EvalReport`]）：
//!   以分段为粒度（注入单元即分段，天然规避重切后 chunk id 失效）；
//! - **ground truth 载体**：JSON 文件，`cases[].relevantSegments` 按分段 id 标注
//!   （真实语料、切片策略固定时），或 `relevantTitles` 按分段标题标注（语料
//!   重新切片后仍可用）；`relevantSegments` / `relevantTitles` 均为空的用例
//!   视为负例（红线验证：期望零命中）；
//! - **harness**：`#[ignore]` 测试读取 `eval/retrieval/` 固定语料 + ground truth，
//!   走与线上一致的切片 → 索引 → 五阶段检索链路（无向量通道，词法 + 红线口径），
//!   输出 Recall@K / Precision@5 / MRR / 失败率 / 负例误注率报告：
//!   `cargo test retrieval_eval_from_fixtures -- --ignored --nocapture`。
//!
//! 语义指标（端到端一致性、向量通道召回）需要真实 Embedding / Reranker 端点，
//! 不在离线 harness 范围内；上下文卡收益评测建议：同一 ground truth 在
//! `fangcun-kb-contextual` off / on 两种配置下各跑一轮，对比报告。

use std::collections::HashSet;

use serde::Deserialize;

/* ============ 指标（分段粒度） ============ */

/// Recall@K：前 K 条命中中相关分段占比（|relevant ∩ top-k| / |relevant|）；
/// relevant 为空返回 1.0（负例不计入召回分母）
pub fn recall_at_k(relevant: &[String], ranked: &[String], k: usize) -> f32 {
    if relevant.is_empty() {
        return 1.0;
    }
    let relevant_set: HashSet<&String> = relevant.iter().collect();
    let hit = ranked.iter().take(k).filter(|id| relevant_set.contains(id)).count();
    hit as f32 / relevant.len() as f32
}

/// Precision@K：前 K 条中相关条目占比；relevant 为空（负例）返回 None（不参与均值）
pub fn precision_at_k(relevant: &[String], ranked: &[String], k: usize) -> Option<f32> {
    if relevant.is_empty() {
        return None;
    }
    let relevant_set: HashSet<&String> = relevant.iter().collect();
    let top: Vec<&String> = ranked.iter().take(k).collect();
    if top.is_empty() {
        return Some(0.0);
    }
    let hit = top.iter().filter(|id| relevant_set.contains(*id)).count();
    Some(hit as f32 / top.len() as f32)
}

/// MRR：首个相关命中的倒数排名（未命中计 0）；relevant 为空返回 None
pub fn mrr(relevant: &[String], ranked: &[String]) -> Option<f32> {
    if relevant.is_empty() {
        return None;
    }
    let relevant_set: HashSet<&String> = relevant.iter().collect();
    for (index, id) in ranked.iter().enumerate() {
        if relevant_set.contains(id) {
            return Some(1.0 / (index + 1) as f32);
        }
    }
    Some(0.0)
}

/// 单用例是否失败：正例 = Recall@10 未命中任何相关分段；
/// 负例 = 检索返回了任何命中（无关查询拼凑注入即失败）
fn case_failed(relevant: &[String], ranked: &[String]) -> bool {
    if relevant.is_empty() {
        !ranked.is_empty()
    } else {
        recall_at_k(relevant, ranked, 10) == 0.0
    }
}

/// 单条评测用例（ground truth JSON 的 cases[] 元素，camelCase）
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalCase {
    pub query: String,
    #[serde(default)]
    pub base_ids: Vec<String>,
    #[serde(default)]
    pub relevant_segments: Vec<String>,
    #[serde(default)]
    pub relevant_titles: Vec<String>,
    /// 用例类型标注（章节定位 / 文档定位 / 指代消解 / 无关查询…；自由文本）
    #[serde(default)]
    pub kind: String,
}

/// 一次评测的汇总报告
#[derive(Debug, Default)]
pub struct EvalReport {
    /// 参与召回指标的正例数 / 负例数
    pub positive_cases: usize,
    pub negative_cases: usize,
    pub recall_at_1: f32,
    pub recall_at_3: f32,
    pub recall_at_5: f32,
    pub recall_at_10: f32,
    pub precision_at_5: f32,
    pub mrr: f32,
    /// 失败率：正例 Recall@10 = 0 或负例误注入的用例占比
    pub failure_rate: f32,
    /// 负例误注率：负例中返回了命中的占比（红线回归信号）
    pub negative_hit_rate: f32,
    /// 逐用例明细（query, kind, ranked 命中数, 是否失败）
    pub details: Vec<(String, String, usize, bool)>,
}

impl EvalReport {
    /// 汇总逐用例结果（`results`：用例 → 按分数降序的分段 id 列表；
    /// `relevant_resolved`：与 results 对齐的相关分段集合——titles 已解析为 id）
    pub fn aggregate(results: &[(EvalCase, Vec<String>, Vec<String>)]) -> EvalReport {
        let total = results.len().max(1) as f32;
        let mut report = EvalReport::default();
        let mut positives = 0usize;
        let mut negatives = 0usize;
        let mut negative_hits = 0usize;
        let mut failures = 0usize;
        let mut recall = [0.0f32; 4];
        let mut precision5 = 0.0f32;
        let mut mrr_sum = 0.0f32;
        for (case, ranked, relevant) in results {
            let failed = case_failed(relevant, ranked);
            if relevant.is_empty() {
                negatives += 1;
                if !ranked.is_empty() {
                    negative_hits += 1;
                }
            } else {
                positives += 1;
                recall[0] += recall_at_k(relevant, ranked, 1);
                recall[1] += recall_at_k(relevant, ranked, 3);
                recall[2] += recall_at_k(relevant, ranked, 5);
                recall[3] += recall_at_k(relevant, ranked, 10);
                precision5 += precision_at_k(relevant, ranked, 5).unwrap_or(0.0);
                mrr_sum += mrr(relevant, ranked).unwrap_or(0.0);
            }
            if failed {
                failures += 1;
            }
            report.details.push((
                case.query.clone(),
                case.kind.clone(),
                ranked.len(),
                failed,
            ));
        }
        let positive_denom = positives.max(1) as f32;
        report.positive_cases = positives;
        report.negative_cases = negatives;
        report.recall_at_1 = recall[0] / positive_denom;
        report.recall_at_3 = recall[1] / positive_denom;
        report.recall_at_5 = recall[2] / positive_denom;
        report.recall_at_10 = recall[3] / positive_denom;
        report.precision_at_5 = precision5 / positive_denom;
        report.mrr = mrr_sum / positive_denom;
        report.failure_rate = failures as f32 / total;
        report.negative_hit_rate = if negatives == 0 {
            0.0
        } else {
            negative_hits as f32 / negatives as f32
        };
        report
    }

    /// 可读报告（评测输出 / 验收记录用）
    pub fn render(&self) -> String {
        let mut lines = vec![
            "检索评测报告（分段粒度，词法 + 红线口径）".to_string(),
            format!(
                "用例：{} 正例 / {} 负例",
                self.positive_cases, self.negative_cases
            ),
            format!(
                "Recall@1 {:.3} · @3 {:.3} · @5 {:.3} · @10 {:.3}",
                self.recall_at_1, self.recall_at_3, self.recall_at_5, self.recall_at_10
            ),
            format!(
                "Precision@5 {:.3} · MRR {:.3}",
                self.precision_at_5, self.mrr
            ),
            format!(
                "失败率 {:.3} · 负例误注率 {:.3}",
                self.failure_rate, self.negative_hit_rate
            ),
            "— 明细 —".to_string(),
        ];
        for (query, kind, hits, failed) in &self.details {
            lines.push(format!(
                "[{}] {} → 命中 {hits} 段{}",
                if *failed { "FAIL" } else { "PASS" },
                query,
                if kind.is_empty() { String::new() } else { format!("（{kind}）") },
            ));
        }
        lines.join("\n")
    }
}

/* ============ ground truth 载体 ============ */

/// ground truth 文件（JSON）：cases 数组 + 可选说明
#[derive(Debug, Deserialize)]
pub struct GroundTruth {
    #[serde(default)]
    pub comment: String,
    pub cases: Vec<EvalCase>,
}

/// 解析用例的相关分段：`relevantSegments`（分段 id）直取；
/// `relevantTitles` 按分段标题**包含**匹配解析为 id——切片标题是父链路径
/// 形态（「费用报销制度 · 报销流程」），标注只写末段更稳健。
/// 返回 (相关分段 id 集合, 解析警告)。
pub fn resolve_relevant_segments(
    case: &EvalCase,
    segment_index: &[(String, String)], // (segment_id, title)
) -> (Vec<String>, Vec<String>) {
    let mut warnings = Vec::new();
    let mut relevant: Vec<String> = case.relevant_segments.clone();
    for title in &case.relevant_titles {
        let matches: Vec<&(String, String)> = segment_index
            .iter()
            .filter(|(_, segment_title)| segment_title.contains(title.as_str()))
            .collect();
        if matches.is_empty() {
            warnings.push(format!(
                "用例「{}」的 relevantTitles「{title}」在语料分段中不存在",
                case.query
            ));
        }
        for (segment_id, _) in matches {
            relevant.push(segment_id.clone());
        }
    }
    relevant.sort();
    relevant.dedup();
    (relevant, warnings)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(value: &str) -> String {
        value.to_string()
    }

    #[test]
    fn metrics_math() {
        let relevant = vec![id("s2"), id("s5")];
        let ranked = vec![id("s1"), id("s2"), id("s3"), id("s4"), id("s5"), id("s6")];
        assert_eq!(recall_at_k(&relevant, &ranked, 1), 0.0);
        assert!((recall_at_k(&relevant, &ranked, 2) - 0.5).abs() < 1e-6);
        assert_eq!(recall_at_k(&relevant, &ranked, 5), 1.0);
        assert!((precision_at_k(&relevant, &ranked, 5).unwrap() - 0.4).abs() < 1e-6);
        assert!((mrr(&relevant, &ranked).unwrap() - 0.5).abs() < 1e-6, "s2 排第 2 → 1/2");
        // 未命中 / 负例口径
        assert_eq!(mrr(&relevant, &[id("s9")]).unwrap(), 0.0);
        assert_eq!(recall_at_k(&[], &ranked, 5), 1.0, "负例不计入召回分母");
        assert!(precision_at_k(&[], &ranked, 5).is_none());
        assert!(mrr(&[], &ranked).is_none());
    }

    #[test]
    fn failure_semantics_split_positive_and_negative() {
        // 正例：Recall@10 = 0 即失败
        assert!(case_failed(&[id("s1")], &[id("s2"), id("s3")]));
        assert!(!case_failed(&[id("s1")], &[id("s2"), id("s1")]));
        // 负例（relevant 为空）：返回任何命中即失败（红线：无关查询零命中）
        assert!(case_failed(&[], &[id("s2")]));
        assert!(!case_failed(&[], &[]));
    }

    #[test]
    fn aggregate_reports_failure_and_negative_hit_rate() {
        let case = |query: &str, titles: Vec<String>| EvalCase {
            query: query.to_string(),
            base_ids: vec!["b1".to_string()],
            relevant_segments: Vec::new(),
            relevant_titles: titles,
            kind: String::new(),
        };
        let results = vec![
            // 正例命中：相关段排第 1
            (case("q1", vec!["s1".to_string()]), vec![id("s1"), id("s2")], vec![id("s1")]),
            // 正例完全未命中 → 失败
            (case("q2", vec!["s9".to_string()]), vec![id("s2")], vec![id("s9")]),
            // 负例零命中 → 通过
            (case("q3", Vec::new()), Vec::new(), Vec::new()),
            // 负例误注入 → 失败
            (case("q4", Vec::new()), vec![id("s2")], Vec::new()),
        ];
        let report = EvalReport::aggregate(&results);
        assert_eq!(report.positive_cases, 2);
        assert_eq!(report.negative_cases, 2);
        assert!((report.recall_at_1 - 0.5).abs() < 1e-6);
        assert!((report.recall_at_10 - 0.5).abs() < 1e-6);
        assert!((report.failure_rate - 0.5).abs() < 1e-6, "2/4 失败");
        assert!((report.negative_hit_rate - 0.5).abs() < 1e-6);
        assert!(report.render().contains("FAIL"));
    }

    #[test]
    fn titles_resolve_to_segment_ids() {
        let index = vec![
            ("d1-seg-1".to_string(), "费用报销".to_string()),
            ("d1-seg-2".to_string(), "不涵盖范围".to_string()),
        ];
        let case = EvalCase {
            query: "q".into(),
            base_ids: vec![],
            relevant_segments: vec!["d1-seg-2".to_string()],
            relevant_titles: vec!["费用报销".to_string(), "不存在的标题".to_string()],
            kind: String::new(),
        };
        let (relevant, warnings) = resolve_relevant_segments(&case, &index);
        assert!(relevant.contains(&"d1-seg-1".to_string()));
        assert!(relevant.contains(&"d1-seg-2".to_string()));
        assert_eq!(warnings.len(), 1, "缺失标题应给出警告");
    }

    /// 离线评测 harness（手动运行）：
    /// `cargo test retrieval_eval_from_fixtures -- --ignored --nocapture`
    ///
    /// 读取 `eval/retrieval/corpus/*.md` + `eval/retrieval/ground-truth.json`，
    /// 走与线上一致的切片 → 索引 → 五阶段检索（无向量通道），输出报告。
    /// 语料 / ground truth 缺失或 titles 失配时明确报错（防止 fixture 漂移）。
    #[test]
    #[ignore = "检索评测：需 eval/retrieval fixture，手动运行（--ignored --nocapture）"]
    fn retrieval_eval_from_fixtures() {
        use rusqlite::{params, Connection};

        let eval_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("eval/retrieval");
        let corpus_dir = eval_dir.join("corpus");
        let truth_path = eval_dir.join("ground-truth.json");
        let read_dir = std::fs::read_dir(&corpus_dir)
            .unwrap_or_else(|error| panic!("语料目录缺失 {}：{error}", corpus_dir.display()));
        let mut corpus: Vec<(String, String)> = Vec::new(); // (doc_id, 原文)
        for entry in read_dir.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("md") {
                continue;
            }
            let stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("doc")
                .to_string();
            let text = std::fs::read_to_string(&path)
                .unwrap_or_else(|error| panic!("读取语料失败 {}：{error}", path.display()));
            corpus.push((format!("eval-{stem}"), text));
        }
        assert!(!corpus.is_empty(), "语料目录没有 md 文件：{}", corpus_dir.display());
        let truth_text = std::fs::read_to_string(&truth_path)
            .unwrap_or_else(|error| panic!("ground truth 缺失 {}：{error}", truth_path.display()));
        let truth: GroundTruth = serde_json::from_str(&truth_text)
            .unwrap_or_else(|error| panic!("ground truth 解析失败：{error}"));

        // —— 与线上一致地建库：切片 → 落库 → FTS（统一写入路径）——
        let conn = Connection::open_in_memory().expect("内存库");
        crate::db::init_schema(&conn).expect("建表");
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let fts_dir = std::env::temp_dir().join(format!("sanctum-eval-fts-{stamp}"));
        let vectors_dir = std::env::temp_dir().join(format!("sanctum-eval-vecs-{stamp}"));
        std::fs::create_dir_all(&fts_dir).expect("创建临时目录");
        let mut fts = crate::fts::FtsIndex::open(&fts_dir).expect("打开 FTS");
        let mut vectors = crate::vecs::VectorStore::new(vectors_dir.clone());
        let mut doc_ids: Vec<String> = Vec::new();
        for (doc_id, text) in &corpus {
            let name = format!("{}.md", doc_id.trim_start_matches("eval-"));
            let node = serde_json::json!({
                "id": doc_id, "kind": "file", "name": name,
                "parentId": "root", "status": "ready", "createdAt": 0
            });
            conn.execute(
                "INSERT INTO doc_nodes (id, kind, name, parent_id, status, created_at, data)
                 VALUES (?1, 'file', ?2, 'root', 'ready', 0, ?3)",
                params![doc_id, name, node.to_string()],
            )
            .expect("插入文档节点");
            let segments = crate::ingest::chunk_text(text, 1024, 256);
            assert!(!segments.is_empty(), "{doc_id} 切片为空");
            crate::kb::write_doc_segments(&conn, &mut fts, &mut vectors, doc_id, &segments)
                .expect("落库 + 索引");
            doc_ids.push(doc_id.clone());
        }
        // 单库覆盖全部语料文档
        let base = serde_json::json!({
            "id": "eval-base", "name": "评测库",
            "docIds": doc_ids, "folderIds": [], "recallPolicyId": "eval-recall"
        });
        conn.execute(
            "INSERT INTO kb_bases (id, name, data) VALUES ('eval-base', '评测库', ?1)",
            params![base.to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_recall_policies (id, name, data) VALUES ('eval-recall', '评测', ?1)",
            params![serde_json::to_string(
                &serde_json::json!({ "id": "eval-recall", "name": "评测", "topK": 20 })
            )
            .unwrap()],
        )
        .unwrap();

        // 分段标题索引（relevantTitles 解析 + fixture 完整性检查）
        let segment_index: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare("SELECT id, title FROM doc_segments WHERE enabled = 1 ORDER BY doc_id, seq")
                .unwrap();
            let rows = stmt
                .query_map(params![], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .unwrap();
            rows.filter_map(Result::ok).collect()
        };

        // —— 逐用例执行五阶段检索（无向量通道：词法 + 红线口径）——
        let mut results: Vec<(EvalCase, Vec<String>, Vec<String>)> = Vec::new();
        let mut warnings: Vec<String> = Vec::new();
        for case in &truth.cases {
            let (relevant, mut case_warnings) = resolve_relevant_segments(case, &segment_index);
            warnings.append(&mut case_warnings);
            let base_ids = if case.base_ids.is_empty() {
                vec!["eval-base".to_string()]
            } else {
                case.base_ids.clone()
            };
            let input = crate::kb::SearchInput {
                query: case.query.clone(),
                base_ids,
                top_n: 10,
                budget_tokens: 240_000,
                mode: "eval".to_string(),
                diagnose: false,
            };
            let (plans, _skipped, _providers) =
                crate::kb::search_prepare(&conn, &input).expect("search_prepare");
            let query_vectors = std::collections::HashMap::new();
            let batches = crate::kb::search_execute(&conn, &fts, &mut vectors, &plans, &input, &query_vectors)
                .expect("search_execute");
            let outcome = crate::kb::search_finalize(&input, &plans, Vec::new(), batches);
            // 命中 → 分段 id（旧数据无分段回退 chunk_id 自身）；按分数降序去重
            let mut ranked: Vec<String> = Vec::new();
            for hit in &outcome.hits {
                let segment = hit
                    .segment_id
                    .clone()
                    .unwrap_or_else(|| hit.chunk_id.clone());
                if !ranked.contains(&segment) {
                    ranked.push(segment);
                }
            }
            results.push((EvalCase {
                query: case.query.clone(),
                base_ids: case.base_ids.clone(),
                relevant_segments: case.relevant_segments.clone(),
                relevant_titles: case.relevant_titles.clone(),
                kind: case.kind.clone(),
            }, ranked, relevant));
        }
        assert!(
            warnings.is_empty(),
            "ground truth 与语料漂移：\n{}",
            warnings.join("\n")
        );

        let report = EvalReport::aggregate(&results);
        println!("\n{}", report.render());
        assert!(
            report.positive_cases > 0,
            "ground truth 没有任何正例：评测无意义，请补充标注"
        );

        let _ = std::fs::remove_dir_all(&fts_dir);
        let _ = std::fs::remove_dir_all(&vectors_dir);
    }
}
