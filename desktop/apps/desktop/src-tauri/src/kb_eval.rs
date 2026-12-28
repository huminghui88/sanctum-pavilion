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
//!
//! 阶段 2 增补：**批量诊断导出 → 阈值扫描**（`threshold_sweep_from_export`）。
//! 调试面板的批量模式把每个用例的诊断候选导出为 JSON；本模块在原有用例数据上
//! 重新模拟不同「覆盖率门槛 × 余弦门槛 × 向量口径」下的红线与范围收敛结果，
//! 输出正例保留率 / 负例误注率与推荐值（纯计算，不需要重新检索或真实端点）：
//! `KB_DIAG_EXPORT=/abs/path/export.json cargo test threshold_sweep_from_export -- --ignored --nocapture`。

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::kb::{RecallThresholds, VectorCaliber};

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

/* ============ 批量诊断导出（阶段 2.2） ============ */

/// 调试面板批量模式导出的 JSON（前端 `buildDiagnosisExport` 产出，camelCase）。
/// 解析保持宽容：旧导出缺字段时回退缺省，避免格式演进导致扫描不可用。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosisExport {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub exported_at: Option<i64>,
    #[serde(default)]
    pub base_ids: Vec<String>,
    #[serde(default)]
    pub base_names: Vec<String>,
    #[serde(default)]
    pub top_n: usize,
    #[serde(default)]
    pub budget_tokens: usize,
    /// 导出时实际生效的阈值（推荐值的参照点）
    #[serde(default)]
    pub thresholds: ExportThresholds,
    pub cases: Vec<ExportCase>,
}

/// 导出时的阈值快照（缺省 = 代码常量）
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportThresholds {
    pub coverage_floor: f32,
    pub vector_floor: f32,
    pub vector_floor_card: f32,
    pub convergence_trigger: f32,
    pub convergence_ratio: f32,
}

impl Default for ExportThresholds {
    fn default() -> Self {
        let defaults = RecallThresholds::default();
        Self {
            coverage_floor: defaults.coverage_floor,
            vector_floor: defaults.vector_floor,
            vector_floor_card: defaults.vector_floor_card,
            convergence_trigger: defaults.convergence_trigger,
            convergence_ratio: defaults.convergence_ratio,
        }
    }
}

impl ExportThresholds {
    /// 按候选向量口径取当前生效的余弦门槛
    fn vector_floor_for(&self, caliber: VectorCaliber) -> f32 {
        match caliber {
            VectorCaliber::Card => self.vector_floor_card,
            VectorCaliber::Legacy | VectorCaliber::None => self.vector_floor,
        }
    }
}

/// 单条批量用例（标签用于人工辨识；`negative` 由前端按标签约定解析）
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCase {
    #[serde(default)]
    pub label: String,
    pub query: String,
    #[serde(default)]
    pub negative: bool,
    /// 该用例检索失败（无诊断可模拟，跳过并计入 skipped）
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub diagnosis: Option<ExportDiagnosis>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportDiagnosis {
    #[serde(default)]
    pub relevance_terms: Vec<String>,
    #[serde(default)]
    pub bases: Vec<ExportBase>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportBase {
    #[serde(default)]
    pub base_name: String,
    #[serde(default)]
    pub candidates: Vec<ExportCandidate>,
}

/// 候选信号快照（只保留重放红线 / 收敛所需字段）
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCandidate {
    #[serde(default)]
    pub coverage: f32,
    #[serde(default)]
    pub title_phrase_hit: bool,
    #[serde(default)]
    pub doc_name_phrase_hit: bool,
    /// 文件夹路径整串命中查询意图片段（开关打开时才有值）
    #[serde(default)]
    pub folder_phrase_hit: bool,
    /// 有效查询词在上下文卡中的覆盖率（X3 统计用）
    #[serde(default)]
    pub card_coverage: f32,
    #[serde(default)]
    pub card_phrase_hit: bool,
    #[serde(default)]
    pub vector_score: f32,
    #[serde(default)]
    pub vector_caliber: VectorCaliber,
}

/// 扫描的向量口径范围：余弦门槛作用于全部候选，或只作用于某一口径
/// （另一口径沿用导出时的现值，便于分别标定新旧口径）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VectorScope {
    All,
    Legacy,
    Card,
}

impl VectorScope {
    pub const ALL: [VectorScope; 3] = [VectorScope::All, VectorScope::Legacy, VectorScope::Card];

    fn label(self) -> &'static str {
        match self {
            VectorScope::All => "全部口径",
            VectorScope::Legacy => "仅旧口径",
            VectorScope::Card => "仅卡片口径",
        }
    }

    fn applies(self, caliber: VectorCaliber) -> bool {
        match self {
            VectorScope::All => true,
            VectorScope::Legacy => caliber == VectorCaliber::Legacy,
            VectorScope::Card => caliber == VectorCaliber::Card,
        }
    }
}

/// 网格：覆盖率门槛 × 余弦门槛（与调试面板导出的候选信号重放）
pub const SWEEP_COVERAGE_FLOORS: [f32; 6] = [0.15, 0.2, 0.25, 0.3, 0.35, 0.4];
pub const SWEEP_VECTOR_FLOORS: [f32; 6] = [0.35, 0.4, 0.45, 0.5, 0.55, 0.6];

/// 单行扫描结果（正例保留率 = 至少保留一个候选的正例占比；
/// 负例误注率 = 仍保留任何候选的负例占比，与评测 harness 的失败口径一致）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepRow {
    pub scope: String,
    pub coverage_floor: f32,
    pub vector_floor: f32,
    pub positive_cases: usize,
    pub positive_kept: usize,
    pub positive_retention: f32,
    pub negative_cases: usize,
    pub negative_hits: usize,
    pub negative_injection: f32,
}

/// 推荐值（每个口径范围一条）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepRecommendation {
    pub scope: String,
    pub coverage_floor: f32,
    pub vector_floor: f32,
    pub positive_retention: f32,
    pub negative_injection: f32,
    /// 与导出时现值的距离（越小越接近现状，用于同分推荐）
    pub distance: f32,
}

/// X3 决策辅助：卡片字段能召回（卡片覆盖率 > 0）、其余信号均不达标而被红线
/// 剔除的候选，按用例极性计数——正例占多数时再考虑把卡片短语加入放行信号。
/// `phrase_*` 是其中「查询意图片段整串命中卡片」的子集（即计划拟增加的最窄信号）。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardSignalStats {
    pub dropped_positive: usize,
    pub dropped_negative: usize,
    pub phrase_positive: usize,
    pub phrase_negative: usize,
}

/// 阈值扫描报告
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThresholdSweepReport {
    pub exported_at: Option<i64>,
    pub bases: Vec<String>,
    pub top_n: usize,
    pub budget_tokens: usize,
    pub case_count: usize,
    pub skipped_cases: usize,
    pub defaults: ExportThresholds,
    pub rows: Vec<SweepRow>,
    pub recommendations: Vec<SweepRecommendation>,
    pub card_signal: CardSignalStats,
}

/// 单个用例在给定阈值下的模拟结果
struct SimulatedCase {
    kept: bool,
    /// 卡片字段可召回但被红线拒绝的候选数
    card_only_dropped: usize,
    /// 其中查询意图片段整串命中的子集
    card_phrase_dropped: usize,
}

/// 纯函数：按给定门槛重放一个用例的红线 + 范围收敛。
/// `terms_empty` 与线上一致——有效查询词为空时所有候选视为相关。
fn simulate_case(
    case: &ExportCase,
    coverage_floor: f32,
    vector_floor: f32,
    scope: VectorScope,
    defaults: &ExportThresholds,
) -> SimulatedCase {
    let Some(diagnosis) = &case.diagnosis else {
        return SimulatedCase { kept: false, card_only_dropped: 0, card_phrase_dropped: 0 };
    };
    let terms_empty = diagnosis.relevance_terms.is_empty();
    let mut card_only_dropped = 0usize;
    let mut card_phrase_dropped = 0usize;
    let mut kept = false;
    // 与运行时一致：红线与范围收敛都是「按知识库」执行的，跨库不共享最高覆盖率
    for base in &diagnosis.bases {
        let mut survivors: Vec<&ExportCandidate> = Vec::new();
        for candidate in &base.candidates {
            let floor = if scope.applies(candidate.vector_caliber) {
                vector_floor
            } else {
                defaults.vector_floor_for(candidate.vector_caliber)
            };
            let passes = terms_empty
                || candidate.coverage >= coverage_floor
                || candidate.title_phrase_hit
                || candidate.doc_name_phrase_hit
                || candidate.folder_phrase_hit
                || candidate.vector_score >= floor;
            // X3：卡片字段是唯一潜在相关信号、却仍被红线拒绝的候选
            if !passes
                && (candidate.card_coverage > 0.0 || candidate.card_phrase_hit)
                && !candidate.title_phrase_hit
                && !candidate.doc_name_phrase_hit
                && !candidate.folder_phrase_hit
                && candidate.coverage < coverage_floor
                && candidate.vector_score < floor
            {
                card_only_dropped += 1;
                if candidate.card_phrase_hit {
                    card_phrase_dropped += 1;
                }
            }
            if passes {
                survivors.push(candidate);
            }
        }
        let best_coverage = survivors.iter().map(|c| c.coverage).fold(0.0f32, f32::max);
        let cutoff = (best_coverage >= defaults.convergence_trigger)
            .then(|| (best_coverage * defaults.convergence_ratio).max(coverage_floor));
        let base_kept = survivors.iter().any(|candidate| {
            let floor = if scope.applies(candidate.vector_caliber) {
                vector_floor
            } else {
                defaults.vector_floor_for(candidate.vector_caliber)
            };
            match cutoff {
                None => true,
                Some(cutoff) => {
                    candidate.coverage >= cutoff
                        || candidate.title_phrase_hit
                        || candidate.doc_name_phrase_hit
                        || candidate.folder_phrase_hit
                        || candidate.vector_score >= floor
                }
            }
        });
        kept |= base_kept;
    }
    SimulatedCase { kept, card_only_dropped, card_phrase_dropped }
}

impl ThresholdSweepReport {
    /// 扫描全部网格并汇总（纯计算）
    pub fn build(export: &DiagnosisExport) -> ThresholdSweepReport {
        let defaults = export.thresholds;
        let mut rows = Vec::new();
        let mut card_signal = CardSignalStats::default();
        let mut skipped_cases = 0usize;
        for case in &export.cases {
            if case.error.is_some() || case.diagnosis.is_none() {
                skipped_cases += 1;
            }
        }
        for scope in VectorScope::ALL {
            for coverage_floor in SWEEP_COVERAGE_FLOORS {
                for vector_floor in SWEEP_VECTOR_FLOORS {
                    let mut positive_cases = 0usize;
                    let mut positive_kept = 0usize;
                    let mut negative_cases = 0usize;
                    let mut negative_hits = 0usize;
                    for case in &export.cases {
                        if case.error.is_some() || case.diagnosis.is_none() {
                            continue;
                        }
                        let simulated =
                            simulate_case(case, coverage_floor, vector_floor, scope, &defaults);
                        if case.negative {
                            negative_cases += 1;
                            if simulated.kept {
                                negative_hits += 1;
                            }
                        } else {
                            positive_cases += 1;
                            if simulated.kept {
                                positive_kept += 1;
                            }
                        }
                    }
                    rows.push(SweepRow {
                        scope: scope.label().to_string(),
                        coverage_floor,
                        vector_floor,
                        positive_cases,
                        positive_kept,
                        positive_retention: if positive_cases == 0 {
                            0.0
                        } else {
                            positive_kept as f32 / positive_cases as f32
                        },
                        negative_cases,
                        negative_hits,
                        negative_injection: if negative_cases == 0 {
                            0.0
                        } else {
                            negative_hits as f32 / negative_cases as f32
                        },
                    });
                }
            }
        }
        // X3 统计按导出时的实际阈值口径
        let legacy_scope = VectorScope::Legacy;
        for case in &export.cases {
            if case.error.is_some() || case.diagnosis.is_none() {
                continue;
            }
            let simulated = simulate_case(
                case,
                defaults.coverage_floor,
                defaults.vector_floor,
                legacy_scope,
                &defaults,
            );
            if case.negative {
                card_signal.dropped_negative += simulated.card_only_dropped;
                card_signal.phrase_negative += simulated.card_phrase_dropped;
            } else {
                card_signal.dropped_positive += simulated.card_only_dropped;
                card_signal.phrase_positive += simulated.card_phrase_dropped;
            }
        }
        let mut report = ThresholdSweepReport {
            exported_at: export.exported_at,
            bases: if export.base_names.is_empty() {
                export.base_ids.clone()
            } else {
                export.base_names.clone()
            },
            top_n: export.top_n,
            budget_tokens: export.budget_tokens,
            case_count: export.cases.len(),
            skipped_cases,
            defaults,
            rows,
            recommendations: Vec::new(),
            card_signal,
        };
        report.recommendations = VectorScope::ALL
            .iter()
            .filter_map(|scope| report.recommend(*scope))
            .collect();
        report
    }

    fn rows_for(&self, scope: VectorScope) -> impl Iterator<Item = &SweepRow> {
        self.rows.iter().filter(move |row| row.scope == scope.label())
    }

    /// 推荐：负例误注率最低 → 正例保留率最高 → 与现值距离最近
    fn recommend(&self, scope: VectorScope) -> Option<SweepRecommendation> {
        let default_vector = match scope {
            VectorScope::Card => self.defaults.vector_floor_card,
            VectorScope::All | VectorScope::Legacy => self.defaults.vector_floor,
        };
        let row = self.rows_for(scope).min_by(|a, b| {
            a.negative_injection
                .partial_cmp(&b.negative_injection)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    b.positive_retention
                        .partial_cmp(&a.positive_retention)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| {
                    let distance = |row: &SweepRow| {
                        (row.coverage_floor - self.defaults.coverage_floor).abs()
                            + (row.vector_floor - default_vector).abs()
                    };
                    distance(a)
                        .partial_cmp(&distance(b))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
        })?;
        Some(SweepRecommendation {
            scope: row.scope.clone(),
            coverage_floor: row.coverage_floor,
            vector_floor: row.vector_floor,
            positive_retention: row.positive_retention,
            negative_injection: row.negative_injection,
            distance: (row.coverage_floor - self.defaults.coverage_floor).abs()
                + (row.vector_floor - default_vector).abs(),
        })
    }

    /// 可读报告（--nocapture 输出 / 归档用）
    pub fn render(&self) -> String {
        let mut lines = vec![
            "检索阈值扫描报告（批量诊断导出重放）".to_string(),
            format!(
                "用例 {}（跳过 {}：检索失败或无诊断）· topN {} · 预算 {}",
                self.case_count, self.skipped_cases, self.top_n, self.budget_tokens
            ),
            format!(
                "知识库：{}",
                if self.bases.is_empty() { "—".to_string() } else { self.bases.join("、") }
            ),
            format!(
                "导出时阈值：覆盖率 {:.2} · 余弦 {:.2}（旧口径）/ {:.2}（卡片口径）· 收敛 {:.2}×{:.2}",
                self.defaults.coverage_floor,
                self.defaults.vector_floor,
                self.defaults.vector_floor_card,
                self.defaults.convergence_trigger,
                self.defaults.convergence_ratio
            ),
            format!(
                "X3 卡片字段召回被红线剔除：正例 {} / 负例 {}（其中整串短语命中 正 {} / 负 {}；正例占多数才考虑放行卡片短语）",
                self.card_signal.dropped_positive,
                self.card_signal.dropped_negative,
                self.card_signal.phrase_positive,
                self.card_signal.phrase_negative
            ),
            "— 推荐值 —".to_string(),
        ];
        for recommendation in &self.recommendations {
            lines.push(format!(
                "[{}] 覆盖率 {:.2} · 余弦 {:.2} → 正例保留 {:.1}% · 负例误注 {:.1}%（距现值 {:.2}）",
                recommendation.scope,
                recommendation.coverage_floor,
                recommendation.vector_floor,
                recommendation.positive_retention * 100.0,
                recommendation.negative_injection * 100.0,
                recommendation.distance
            ));
        }
        for scope in VectorScope::ALL {
            lines.push(format!("— {} —", scope.label()));
            lines.push("覆盖率  余弦   正例保留       负例误注".to_string());
            for row in self.rows_for(scope) {
                lines.push(format!(
                    "{:.2}    {:.2}   {:>3}/{:<3} {:>5.1}%   {:>2}/{:<2} {:>5.1}%",
                    row.coverage_floor,
                    row.vector_floor,
                    row.positive_kept,
                    row.positive_cases,
                    row.positive_retention * 100.0,
                    row.negative_hits,
                    row.negative_cases,
                    row.negative_injection * 100.0
                ));
            }
        }
        lines.join("\n")
    }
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

    /* ============ 阈值扫描（阶段 2.2） ============ */

    fn export_candidate(
        coverage: f32,
        vector_score: f32,
        caliber: VectorCaliber,
        card_phrase_hit: bool,
    ) -> ExportCandidate {
        ExportCandidate {
            coverage,
            title_phrase_hit: false,
            doc_name_phrase_hit: false,
            folder_phrase_hit: false,
            card_coverage: if card_phrase_hit { 1.0 } else { 0.0 },
            card_phrase_hit,
            vector_score,
            vector_caliber: caliber,
        }
    }

    fn export_case(
        query: &str,
        negative: bool,
        candidates: Vec<ExportCandidate>,
    ) -> ExportCase {
        ExportCase {
            label: query.to_string(),
            query: query.to_string(),
            negative,
            error: None,
            diagnosis: Some(ExportDiagnosis {
                relevance_terms: vec!["查询".to_string()],
                bases: vec![ExportBase {
                    base_name: "测试库".to_string(),
                    candidates,
                }],
            }),
        }
    }

    fn export_with(cases: Vec<ExportCase>) -> DiagnosisExport {
        DiagnosisExport {
            kind: "sanctum-kb-diagnosis-export".to_string(),
            exported_at: Some(1),
            base_ids: vec!["b1".to_string()],
            base_names: vec!["测试库".to_string()],
            top_n: 8,
            budget_tokens: 240_000,
            thresholds: ExportThresholds::default(),
            cases,
        }
    }

    fn row_for<'a>(
        report: &'a ThresholdSweepReport,
        scope: &str,
        coverage: f32,
        vector: f32,
    ) -> &'a SweepRow {
        report
            .rows
            .iter()
            .find(|row| {
                row.scope == scope
                    && (row.coverage_floor - coverage).abs() < 1e-6
                    && (row.vector_floor - vector).abs() < 1e-6
            })
            .expect("扫描行存在")
    }

    #[test]
    fn sweep_recommends_floor_that_rejects_negative_and_keeps_positive() {
        let export = export_with(vec![
            // 正例：覆盖率 0.3
            export_case("正例", false, vec![export_candidate(0.3, 0.0, VectorCaliber::Legacy, false)]),
            // 负例：覆盖率 0.2，低门槛会误注
            export_case("负例", true, vec![export_candidate(0.2, 0.0, VectorCaliber::Legacy, false)]),
        ]);
        let report = ThresholdSweepReport::build(&export);
        // 0.15 门槛：负例误注 100%
        assert_eq!(row_for(&report, "全部口径", 0.15, 0.5).negative_injection, 1.0);
        // 0.25 门槛：正例保留、负例零误注
        let row = row_for(&report, "全部口径", 0.25, 0.5);
        assert_eq!(row.positive_retention, 1.0);
        assert_eq!(row.negative_injection, 0.0);
        // 0.35 门槛：正例也丢失
        assert_eq!(row_for(&report, "全部口径", 0.35, 0.5).positive_retention, 0.0);
        let recommendation = report
            .recommendations
            .iter()
            .find(|item| item.scope == "全部口径")
            .expect("有推荐值");
        assert_eq!(recommendation.negative_injection, 0.0);
        assert_eq!(recommendation.positive_retention, 1.0);
        assert!((recommendation.coverage_floor - 0.25).abs() < 1e-6, "同分优先贴近现值");
    }

    #[test]
    fn sweep_vector_scope_only_applies_to_selected_caliber() {
        let export = export_with(vec![export_case(
            "卡片口径正例",
            false,
            vec![export_candidate(0.0, 0.55, VectorCaliber::Card, false)],
        )]);
        let report = ThresholdSweepReport::build(&export);
        // 卡片口径被提高到 0.6：余弦 0.55 不再达标，正例丢失
        assert_eq!(row_for(&report, "仅卡片口径", 0.25, 0.6).positive_retention, 0.0);
        // 只扫旧口径时卡片候选沿用导出时的卡片门槛（0.5），仍保留
        assert_eq!(row_for(&report, "仅旧口径", 0.25, 0.6).positive_retention, 1.0);
        // 全部口径同样作用于卡片候选
        assert_eq!(row_for(&report, "全部口径", 0.25, 0.6).positive_retention, 0.0);
    }

    #[test]
    fn sweep_counts_card_only_dropped_signals_by_polarity() {
        let export = export_with(vec![
            export_case(
                "正例",
                false,
                vec![export_candidate(0.1, 0.0, VectorCaliber::None, true)],
            ),
            export_case(
                "负例",
                true,
                vec![export_candidate(0.1, 0.0, VectorCaliber::None, true)],
            ),
        ]);
        let report = ThresholdSweepReport::build(&export);
        assert_eq!(report.card_signal.dropped_positive, 1);
        assert_eq!(report.card_signal.dropped_negative, 1);
        assert_eq!(report.card_signal.phrase_positive, 1, "整串短语命中是子集");
        assert_eq!(report.card_signal.phrase_negative, 1);
    }

    #[test]
    fn diagnosis_export_parse_tolerates_missing_fields() {
        let export: DiagnosisExport =
            serde_json::from_str(r#"{"cases":[{"query":"制度"}]}"#).expect("宽容解析");
        assert!(export.kind.is_empty());
        assert_eq!(export.cases.len(), 1);
        assert_eq!(export.cases[0].query, "制度");
        assert!(export.cases[0].diagnosis.is_none());
        assert_eq!(export.thresholds.coverage_floor, 0.25, "缺省阈值 = 代码常量");
        // 无诊断 / 检索失败的用例计入 skipped
        let report = ThresholdSweepReport::build(&export);
        assert_eq!(report.skipped_cases, 1);
    }

    /// 阈值扫描入口（手动运行）：
    /// `KB_DIAG_EXPORT=/abs/path/export.json cargo test threshold_sweep_from_export -- --ignored --nocapture`
    /// 未设置时回退 `eval/retrieval/diagnosis-export.json`。扫描报告同时写入
    /// 导出文件旁的 `<name>.sweep.json`，便于归档标定结论。
    #[test]
    #[ignore = "阈值扫描：需调试面板批量导出的 JSON（KB_DIAG_EXPORT）"]
    fn threshold_sweep_from_export() {
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let path = std::env::var("KB_DIAG_EXPORT")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| manifest.join("eval/retrieval/diagnosis-export.json"));
        assert!(
            path.exists(),
            "诊断导出文件不存在：{}\n请先在「设置 → 知识大脑 → 检索调试」批量模式导出 JSON，\
             或用 KB_DIAG_EXPORT 指定路径",
            path.display()
        );
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("读取导出失败 {}：{error}", path.display()));
        let export: DiagnosisExport = serde_json::from_str(&text)
            .unwrap_or_else(|error| panic!("导出解析失败（确认来自调试面板批量导出）：{error}"));
        assert!(!export.cases.is_empty(), "导出没有任何用例");
        let report = ThresholdSweepReport::build(&export);
        println!("\n{}", report.render());
        let stem = path.file_stem().and_then(|value| value.to_str()).unwrap_or("export");
        let output = path.with_file_name(format!("{stem}.sweep.json"));
        std::fs::write(
            &output,
            serde_json::to_string_pretty(&report).expect("报告序列化"),
        )
        .unwrap_or_else(|error| panic!("写入扫描报告失败 {}：{error}", output.display()));
        println!("扫描报告已写入 {}", output.display());
    }
}
