//! 知识库工具：kb_list / kb_search。检索走进程内直调 kb 五阶段编排
//! （commands::run_search 与 kb_search 命令共用实现），召回预算沿用
//! 上下文余量口径（原 flow.rs 的 compute_recall_budget 迁入此处）。

use std::collections::HashSet;

use serde_json::{json, Value};

use crate::kb;
use crate::agent::TurnRuntime;
use crate::commands;

use crate::agent::protocol::{RetrievalHit, RetrievalRecord};

use super::ToolOutcome;

/// 模型未配置上下文窗口时的保守召回预算（tokens）
const FALLBACK_RECALL_BUDGET: usize = 8000;
/// 模型未配置最大输出时，按上下文窗口的该比例预留输出
const OUTPUT_RESERVE_RATIO: f64 = 0.15;
/// 输出预留的上限比例：私有部署网关常把 maxOutput 填成与窗口同量级（甚至相等），
/// 不设上限时输出预留会吃光整个窗口——召回预算恒为 0，表现为「明明余量充足
/// 却一直报上下文余量不足、检索结果无法注入」。
const OUTPUT_RESERVE_CAP_RATIO: f64 = 0.4;
/// 预留给后续步骤的上下文比例
const STEP_RESERVE_RATIO: f64 = 0.2;
/// 召回预算的下限（tokens）：会话临近上下文上限时仍保留最小证据窗口，
/// 否则预算归零会把全部命中裁掉——表现为「有切片却永远检索不到」。
/// 取值需容得下两条默认 parent_max（1024）分段：注入粒度是分段全文。
const RECALL_FLOOR_TOKENS: usize = 2400;

/// 单次 kb_search 注入的最大条数
const KB_SEARCH_TOP_N: usize = 5;

pub struct RecallBudget {
    pub recall: usize,
    /// 未配置窗口时的保守预算标记（kb_search 的 mode 固定 auto，标记由 SearchOutcome 承载）
    #[allow(dead_code)]
    pub approx: bool,
}

pub fn compute_recall_budget(
    context_window: Option<usize>,
    max_output: Option<usize>,
    used_tokens: usize,
) -> RecallBudget {
    let Some(window) = context_window.filter(|w| *w > 0) else {
        return RecallBudget { recall: FALLBACK_RECALL_BUDGET, approx: true };
    };
    let used = used_tokens;
    let output_reserve = match max_output.filter(|m| *m > 0) {
        // 配置值超出窗口按窗口截断之外，再钳到窗口比例上限（防 maxOutput=窗口 吃光预算）
        Some(m) => m
            .min(window)
            .min(((window as f64) * OUTPUT_RESERVE_CAP_RATIO).ceil() as usize),
        None => ((window as f64) * OUTPUT_RESERVE_RATIO).ceil() as usize,
    };
    let step_reserve = ((window as f64) * STEP_RESERVE_RATIO).ceil() as usize;
    let recall = window
        .saturating_sub(used)
        .saturating_sub(output_reserve)
        .saturating_sub(step_reserve);
    // 下限保护：常规预留耗尽时，允许吃掉步骤预留（不碰输出预留）
    let hard_room = window.saturating_sub(used).saturating_sub(output_reserve);
    let recall = if recall < RECALL_FLOOR_TOKENS {
        recall.max(hard_room.min(RECALL_FLOOR_TOKENS))
    } else {
        recall
    };
    RecallBudget { recall, approx: false }
}

/* ============ Value 读取助手（kb 快照为 serde_json::Value） ============ */

fn vstr<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn vstr_array<'a>(v: &'a Value, key: &str) -> Vec<&'a str> {
    v.get(key)
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

/// 祖先链（对齐 doc-tree.ts ancestorsOf：parent 链、seen 防环、到根停止）
fn ancestors_of(nodes: &[Value], id: &str) -> Vec<String> {
    let mut chain: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut cursor = nodes
        .iter()
        .find(|n| vstr(n, "id") == id)
        .and_then(|n| n.get("parentId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    while let Some(current) = cursor {
        if !seen.insert(current.clone()) {
            break;
        }
        chain.push(current.clone());
        cursor = nodes
            .iter()
            .find(|n| vstr(n, "id") == current)
            .and_then(|n| n.get("parentId"))
            .and_then(Value::as_str)
            .map(str::to_string);
    }
    chain
}

/// 知识库快照中处理完成的文档名（docsInBase + folderIds + status ready）
fn ready_docs(nodes: &[Value], base: &Value) -> Vec<String> {
    let doc_ids: Vec<&str> = vstr_array(base, "docIds");
    let folder_ids: Vec<&str> = vstr_array(base, "folderIds");
    nodes
        .iter()
        .filter(|node| {
            if vstr(node, "kind") != "file" || vstr(node, "status") != "ready" {
                return false;
            }
            let id = vstr(node, "id");
            if doc_ids.contains(&id) {
                return true;
            }
            if folder_ids.is_empty() {
                return false;
            }
            ancestors_of(nodes, id)
                .iter()
                .any(|a| folder_ids.iter().any(|f| f == a))
        })
        .map(|node| vstr(node, "name").to_string())
        .collect()
}

/// kb_list：可用知识库清单（名称 + 文档数 + 描述）
pub fn kb_list(state: &TurnRuntime, roots_unused: &[String]) -> ToolOutcome {
    let _ = roots_unused;
    let snapshot = {
        let conn = state.db.lock();
        kb::load_state(&conn)
    };
    let Ok(snapshot) = snapshot else {
        return ToolOutcome::error("知识库状态读取失败");
    };
    if snapshot.bases.is_empty() {
        return ToolOutcome::simple("当前没有知识库。可在「知识文档」导入文档并关联知识库后使用检索。".to_string());
    }
    let mut lines = Vec::new();
    for base in &snapshot.bases {
        let count = ready_docs(&snapshot.doc_nodes, base).len();
        lines.push(format!(
            "- {}（{} 篇文档）：{}",
            vstr(base, "name"),
            count,
            vstr(base, "desc")
        ));
    }
    ToolOutcome::simple(format!(
        "可用知识库：\n{}\n\n检索范围以本轮会话的检索计划为准；用 kb_search(query) 执行检索。",
        lines.join("\n")
    ))
}

/// 命中分段的图片清单（模型可见）：独立于正文 4000 字截断之后输出，避免
/// 长分段把清单截掉。token 用清洗后的 alt 原样拼出，模型引用时直接复制。
fn segment_image_list(doc_id: &str, images: &[kb::HitImage]) -> String {
    let mut lines = String::new();
    for image in images {
        let mut alt = crate::ingest::kb_image::sanitize_alt_text(&image.alt);
        if alt.is_empty() {
            alt = "图片".to_string();
        }
        if alt.chars().count() > 40 {
            alt = alt.chars().take(40).collect();
        }
        let page = image
            .page_no
            .filter(|page| !alt.contains(&format!("第 {page} 页")))
            .map(|page| format!("（第 {page} 页）"))
            .unwrap_or_default();
        lines.push_str(&format!(
            "- {alt}{page}：![{alt}](kbimg:{doc_id}/{})\n",
            image.image_id
        ));
    }
    lines
}

/// kb_search：执行检索（受上下文余量约束），命中装配分段全文并附作答纪律
pub async fn kb_search(
    state: &TurnRuntime,
    plan_base_ids: &[String],
    used_tokens: usize,
    context_window: Option<usize>,
    max_output: Option<usize>,
    args: &Value,
) -> ToolOutcome {
    let Some(query) = args.get("query").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return ToolOutcome::error("缺少必填参数 query（检索词）");
    };
    let snapshot = {
        let conn = state.db.lock();
        kb::load_state(&conn)
    };
    let Ok(snapshot) = snapshot else {
        return ToolOutcome::error("知识库状态读取失败");
    };
    // 检索范围：工具入参指定库名（按名称匹配）> 检索计划的 baseIds
    let mut base_ids: Vec<String> = Vec::new();
    if let Some(names) = args.get("knowledge_bases").and_then(Value::as_array) {
        for name in names.iter().filter_map(Value::as_str) {
            for base in &snapshot.bases {
                if vstr(base, "name").contains(name) && !base_ids.iter().any(|id| id == vstr(base, "id")) {
                    base_ids.push(vstr(base, "id").to_string());
                }
            }
        }
    }
    if base_ids.is_empty() {
        base_ids = plan_base_ids.to_vec();
    }
    base_ids.retain(|id| snapshot.bases.iter().any(|base| vstr(base, "id") == id));
    if base_ids.is_empty() {
        return ToolOutcome::simple(
            "没有可检索的知识库范围：本轮检索计划未覆盖任何已配置的知识库。请如实告知用户需要先配置知识库范围，不要编造检索结果。".to_string(),
        );
    }

    let budget = compute_recall_budget(context_window, max_output, used_tokens);
    let search_input = kb::SearchInput {
        query: query.to_string(),
        base_ids: base_ids.clone(),
        top_n: KB_SEARCH_TOP_N,
        budget_tokens: budget.recall,
        mode: "auto".to_string(),
        diagnose: false,
    };
    let outcome = match commands::run_search(state, &search_input).await {
        Ok(outcome) => outcome,
        Err(error) => return ToolOutcome::error(error.to_string()),
    };

    // 分段去重：口径与装配阶段 / 多轮合并 / 前端证据卡一致——优先 segmentId，
    // 旧数据无分段时回退 chunkId（同分段重复注入既挤占预算，也让证据卡出现重复行）
    let mut seen_segments: HashSet<String> = HashSet::new();
    let hits: Vec<RetrievalHit> = outcome
        .hits
        .into_iter()
        .filter(|hit| {
            let key = hit.segment_id.clone().unwrap_or_else(|| hit.chunk_id.clone());
            seen_segments.insert(key)
        })
        .map(|hit| RetrievalHit {
            doc_id: hit.doc_id,
            doc_name: hit.doc_name,
            tokens: hit.tokens,
            score: hit.score as f64,
            chunk_id: hit.chunk_id,
            segment_id: hit.segment_id,
            chunk_seq: Some(hit.chunk_seq),
            segment_seq: hit.segment_seq,
            title: hit.title,
            content: hit.content,
            images: hit.images,
        })
        .collect();

    let record = RetrievalRecord {
        mode: outcome.mode,
        bases: outcome.bases.clone(),
        top_n: outcome.top_n,
        budget_tokens: outcome.budget_tokens,
        budget_approx: outcome.budget_approx,
        hits: hits.clone(),
        dropped: outcome.dropped,
    };

    // 模型可见结果：命中概览 + 分段全文 + 作答纪律；零命中区分三种情形
    let skipped_note = if outcome.skipped_bases.is_empty() {
        String::new()
    } else {
        format!(
            "\n以下知识库没有已处理完成的文档，未参与检索：{}（请检查文档是否已导入并关联）",
            outcome.skipped_bases.join("、")
        )
    };
    let mut text = String::new();
    if hits.is_empty() {
        let (situation, discipline) = if record.bases.is_empty() && !outcome.skipped_bases.is_empty() {
            (
                "本轮检索范围没有覆盖任何已处理完成的文档。".to_string(),
                "请如实告知用户：需要先在「知识文档」导入文档并关联知识库后再提问；不要编造任何知识库内容。".to_string(),
            )
        } else if record.dropped > 0 {
            (
                format!(
                    "检索命中 {} 条候选分段，但上下文余量不足（预算 {} tokens）全部未能注入。",
                    record.dropped, record.budget_tokens
                ),
                "请如实告知用户「检索到相关内容但上下文已满」，建议压缩上下文或开启新会话后重试——不要说知识库没有该内容，也不要凭记忆编造。".to_string(),
            )
        } else {
            (
                "知识库中没有找到与该问题相关的分段（已按关键词覆盖与语义相关性校验）。".to_string(),
                "必须明确告知用户「知识库中没有找到相关信息」；回答来自你的推理与通用知识并如实标注，不得虚构知识库来源。".to_string(),
            )
        };
        text.push_str(&format!("检索完成：{situation}\n{discipline}{skipped_note}"));
    } else {
        let hit_lines = hits
            .iter()
            .map(|hit| {
                let title = if hit.title.is_empty() {
                    String::new()
                } else {
                    format!(" · {}", hit.title)
                };
                // 命中位置（分片序号 / 所属分段序号）：模型引用出处时报得出位置，
                // 用户也能据此在文档切片里对号
                let position = match (hit.chunk_seq, hit.segment_seq) {
                    (Some(chunk), Some(segment)) => {
                        format!(" · 分片 #{chunk}（段 {segment}）")
                    }
                    (Some(chunk), None) => format!(" · 分片 #{chunk}"),
                    _ => String::new(),
                };
                let image_note = if hit.images.is_empty() {
                    String::new()
                } else {
                    format!(" · 含图片 {} 张", hit.images.len())
                };
                format!(
                    "- 「{}」{}{}{}（相关度 {}%，{} tokens）",
                    hit.doc_name,
                    title,
                    position,
                    image_note,
                    (hit.score * 100.0).round() as i64,
                    hit.tokens
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        // 分段全文注入（超长显式截断并标注，不做静默截断）
        const SEGMENT_INJECT_MAX_CHARS: usize = 4000;
        let mut bodies = String::new();
        for hit in &hits {
            let title = if hit.title.is_empty() { "（无标题）" } else { &hit.title };
            let content = hit.content.trim();
            let body = if content.chars().count() > SEGMENT_INJECT_MAX_CHARS {
                format!(
                    "{}\n（分段超长，已按 {SEGMENT_INJECT_MAX_CHARS} 字上限截断）",
                    content.chars().take(SEGMENT_INJECT_MAX_CHARS).collect::<String>()
                )
            } else {
                content.to_string()
            };
            bodies.push_str(&format!("\n【{} · {}】\n{}\n", hit.doc_name, title, body));
            // 图片清单独立于正文截断：长分段被截到 4000 字也不影响清单
            if !hit.images.is_empty() {
                bodies.push_str("【本分段图片】\n");
                bodies.push_str(&segment_image_list(&hit.doc_id, &hit.images));
                bodies.push('\n');
            }
        }
        let dropped_note = if record.dropped > 0 {
            format!("\n（另有 {} 条相关分段因上下文余量不足未注入）", record.dropped)
        } else {
            String::new()
        };
        let image_discipline = if hits.iter().any(|hit| !hit.images.is_empty()) {
            "若回答需要展示图片，请原样复制上面「本分段图片」中的 `![...](kbimg:...)` 标记，不要改写文档 id / 图片 id；前端会渲染原图。"
        } else {
            ""
        };
        text.push_str(&format!(
            "检索完成：命中 {} 条分段（相关度从高到低）：\n{hit_lines}{dropped_note}{skipped_note}\n\n以下是命中分段的全文：{bodies}\n作答纪律：引用以上内容时，来源一律按「知识库 · 文档名 · 分段标题」标注；未命中的内容不得写成知识库来源。{image_discipline}",
            hits.len()
        ));
    }

    let mut out = ToolOutcome::simple(text)
        .with_payload(json!({ "args": format!("query: {query}") }));
    out.retrieval = Some(record);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budget_fallback_and_floor() {
        // 未配置窗口 → 保守预算
        let budget = compute_recall_budget(None, None, 0);
        assert_eq!((budget.recall, budget.approx), (FALLBACK_RECALL_BUDGET, true));
        // 常规预留耗尽但硬余量尚可 → 下限保护
        let budget = compute_recall_budget(Some(10_000), Some(1_000), 8_000);
        assert_eq!(budget.recall, 1_000);
        // 硬余量 3000 > 下限 → 保到 2400
        let budget = compute_recall_budget(Some(32_000), Some(4_000), 25_000);
        assert_eq!(budget.recall, RECALL_FLOOR_TOKENS);
    }

    #[test]
    fn budget_caps_output_reserve_when_max_output_equals_window() {
        // 回归：maxOutput 配成与窗口同量级（私有网关常见 128K/128K）时，
        // 输出预留必须钳到窗口比例上限，否则召回预算恒为 0——
        // 表现为「余量充足却一直报上下文余量不足、检索结果无法注入」
        let window = 128_000;
        let budget = compute_recall_budget(Some(window), Some(window), 4_200);
        let cap = ((window as f64) * OUTPUT_RESERVE_CAP_RATIO).ceil() as usize;
        let expected = window - 4_200 - cap - ((window as f64) * STEP_RESERVE_RATIO).ceil() as usize;
        assert_eq!(budget.recall, expected);
        assert!(budget.recall > 40_000, "召回预算不应被输出预留吃光：{}", budget.recall);
        // 钳制不改变小 maxOutput 的既有行为
        let budget = compute_recall_budget(Some(32_000), Some(4_000), 0);
        assert_eq!(
            budget.recall,
            32_000 - 4_000 - ((32_000f64 * STEP_RESERVE_RATIO).ceil() as usize)
        );
    }

    #[test]
    fn segment_image_list_sanitizes_and_builds_tokens() {
        let images = vec![
            kb::HitImage {
                image_id: "img-a.png".into(),
                alt: "图 1 · 第 3 页 · 架构]图".into(),
                page_no: Some(3),
                mime: "image/png".into(),
                width: Some(1280),
                height: Some(720),
            },
            kb::HitImage {
                image_id: "img-b.jpg".into(),
                alt: "  ".into(),
                page_no: None,
                mime: "image/jpeg".into(),
                width: None,
                height: None,
            },
        ];
        let text = segment_image_list("doc-1", &images);
        // alt 清洗 `]`；alt 已含页码时不重复追加页后缀
        assert!(
            text.contains("- 图 1 · 第 3 页 · 架构 图：![图 1 · 第 3 页 · 架构 图](kbimg:doc-1/img-a.png)"),
            "{text}"
        );
        // 空 alt 回退「图片」
        assert!(text.contains("- 图片：![图片](kbimg:doc-1/img-b.jpg)"), "{text}");
        assert_eq!(text.lines().count(), 2, "{text}");
    }

    #[test]
    fn ready_docs_follows_folders() {
        let base = json!({ "id": "b1", "name": "库", "desc": "", "docIds": ["d1"], "folderIds": ["f1"] });
        let nodes = vec![
            json!({ "id": "d1", "kind": "file", "status": "ready", "name": "直接.md" }),
            json!({ "id": "d2", "kind": "file", "status": "ready", "name": "文件夹内.md", "parentId": "f1" }),
            json!({ "id": "d3", "kind": "file", "status": "processing", "name": "处理中.md" }),
            json!({ "id": "d4", "kind": "folder", "status": "ready", "name": "f1" }),
        ];
        let docs = ready_docs(&nodes, &base);
        assert_eq!(docs, vec!["直接.md".to_string(), "文件夹内.md".to_string()]);
    }
}
