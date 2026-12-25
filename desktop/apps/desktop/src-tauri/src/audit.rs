//! 配置变更审计（A-25）：供应商 / 模型配置的增删改留痕，用于定位
//! 「配置被重置」类问题。
//!
//! 存储：SQLite `config_audit` 表（db.rs::init_schema 建表），id 自增即时间序，
//! 保留最近 `AUDIT_KEPT` 条（插入后裁剪）。写入点：
//! - `db_save_providers`：全量镜像落库前按旧行做字段级 diff，与镜像同事务提交；
//! - `guard_empty_overwrite`：空覆盖拦截 / 自动留档；
//! - 启动恢复（backup）：成功 / 失败原因。
//!
//! （原「`db_load_all` 跳过出厂预设」的 `guard/protect` 分支已随出厂供应商 / 模型
//! 预设的移除而删除，2026-12-23：初始状态不再播种任何供应商。）
//!
//! 纪律：API Key 永不落明文（只记末四位）；已移除的旧版每档独立映射
//! （`reasoningLevelMappings`）不参与 diff，`category / inputTypes / capabilities /
//! reasoningLevels` 为前端 `normalizeProvider` 补齐的默认值——均不参与 diff，
//! 避免升级首启产生噪声。

use std::collections::HashMap;

use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::Value;

use crate::error::AppResult;

/// 审计记录保留上限（超出裁剪最旧）
pub const AUDIT_KEPT: usize = 1000;

/// 设置页一次读取的默认条数
pub const LIST_LIMIT: usize = 200;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub id: i64,
    /// 毫秒时间戳（与前端 Date.now 同口径）
    pub at: i64,
    /// provider / model / guard / backup
    pub category: String,
    /// create / delete / update / blocked / ...
    pub action: String,
    /// 供应商名或「供应商 / 模型」展示名
    pub target: String,
    /// 中文说明（字段级变更摘要）
    pub detail: String,
}

/// 待落库的审计条目（diff 的产物；`record_many` 逐条插入）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditDraft {
    pub category: String,
    pub action: String,
    pub target: String,
    pub detail: String,
}

impl AuditDraft {
    fn new(
        category: &str,
        action: &str,
        target: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            category: category.to_string(),
            action: action.to_string(),
            target: target.into(),
            detail: detail.into(),
        }
    }
}

/* ============ 读写 ============ */

/// 写入一条审计（旁路观测，调用方通常不因失败阻断主流程）
pub fn record(
    conn: &Connection,
    category: &str,
    action: &str,
    target: &str,
    detail: &str,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO config_audit (at, category, action, target, detail) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![now_ms(), category, action, target, detail],
    )?;
    prune(conn, AUDIT_KEPT)
}

/// 批量写入（供 providers 镜像事务内部调用；失败即整体回滚是预期行为）
pub fn record_many(conn: &Connection, drafts: &[AuditDraft]) -> AppResult<()> {
    if drafts.is_empty() {
        return Ok(());
    }
    for draft in drafts {
        conn.execute(
            "INSERT INTO config_audit (at, category, action, target, detail) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![now_ms(), draft.category, draft.action, draft.target, draft.detail],
        )?;
    }
    prune(conn, AUDIT_KEPT)
}

/// 按时间倒序读取（上限钳制在保留上限内）
pub fn list(conn: &Connection, limit: usize) -> AppResult<Vec<AuditEntry>> {
    let limit = limit.clamp(1, AUDIT_KEPT);
    let mut stmt = conn.prepare(
        "SELECT id, at, category, action, target, detail FROM config_audit ORDER BY id DESC LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![limit as i64], |row| {
        Ok(AuditEntry {
            id: row.get(0)?,
            at: row.get(1)?,
            category: row.get(2)?,
            action: row.get(3)?,
            target: row.get(4)?,
            detail: row.get(5)?,
        })
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// 清空审计记录（设置页「清空记录」）
pub fn clear(conn: &Connection) -> AppResult<()> {
    conn.execute("DELETE FROM config_audit", [])?;
    Ok(())
}

/// 只保留最近 `keep` 条
fn prune(conn: &Connection, keep: usize) -> AppResult<()> {
    conn.execute(
        "DELETE FROM config_audit WHERE id NOT IN (
            SELECT id FROM config_audit ORDER BY id DESC LIMIT ?1
        )",
        params![keep as i64],
    )?;
    Ok(())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/* ============ providers 字段级 diff ============ */

/// 供应商全量镜像的新旧 diff（纯函数，单测守护）。
/// 同一 id 视为同一供应商；目录顺序变化不产生条目。
pub fn diff_providers(old: &[Value], new: &[Value]) -> Vec<AuditDraft> {
    let mut drafts = Vec::new();
    let old_by_id: HashMap<&str, &Value> = old
        .iter()
        .filter_map(|provider| {
            provider
                .get("id")
                .and_then(Value::as_str)
                .map(|id| (id, provider))
        })
        .collect();
    let new_by_id: HashMap<&str, &Value> = new
        .iter()
        .filter_map(|provider| {
            provider
                .get("id")
                .and_then(Value::as_str)
                .map(|id| (id, provider))
        })
        .collect();

    for provider in new {
        let Some(id) = provider.get("id").and_then(Value::as_str) else {
            continue;
        };
        let name = provider_name(provider);
        match old_by_id.get(id) {
            None => drafts.push(AuditDraft::new(
                "provider",
                "create",
                name,
                format!("新增供应商（{} 个模型）", models_of(provider).len()),
            )),
            Some(prev) => {
                let mut changes = Vec::new();
                provider_field_changes(prev, provider, &mut changes);
                if !changes.is_empty() {
                    drafts.push(AuditDraft::new(
                        "provider",
                        "update",
                        name.clone(),
                        clamp_detail(changes.join("；")),
                    ));
                }
                model_changes(prev, provider, &name, &mut drafts);
            }
        }
    }

    for provider in old {
        let Some(id) = provider.get("id").and_then(Value::as_str) else {
            continue;
        };
        if new_by_id.contains_key(id) {
            continue;
        }
        drafts.push(AuditDraft::new(
            "provider",
            "delete",
            provider_name(provider),
            format!("删除供应商（{} 个模型）", models_of(provider).len()),
        ));
    }

    drafts
}

fn provider_field_changes(prev: &Value, next: &Value, changes: &mut Vec<String>) {
    for (key, label) in [
        ("name", "名称"),
        ("enabled", "启用状态"),
        ("baseUrl", "Base URL"),
        ("apiFormat", "接口格式"),
    ] {
        if let Some(change) = field_change(prev, next, key, label) {
            changes.push(change);
        }
    }
    if let Some(change) = api_key_change(prev, next) {
        changes.push(change);
    }
}

fn model_changes(prev: &Value, next: &Value, provider: &str, drafts: &mut Vec<AuditDraft>) {
    let old_models = indexed_models(prev);
    let new_models = indexed_models(next);

    for (key, model) in &new_models {
        let label = format!("{provider} / {}", model_label(model));
        match old_models.iter().find(|(old_key, _)| old_key == key) {
            None => drafts.push(AuditDraft::new(
                "model",
                "create",
                label,
                format!("新增模型（{}）", category_label(model)),
            )),
            Some((_, old_model)) => {
                let mut changes = Vec::new();
                for (field, field_label) in MODEL_FIELDS {
                    if let Some(change) = field_change(old_model, model, field, field_label) {
                        changes.push(change);
                    }
                }
                if !changes.is_empty() {
                    drafts.push(AuditDraft::new(
                        "model",
                        "update",
                        label,
                        clamp_detail(changes.join("；")),
                    ));
                }
            }
        }
    }

    for (key, model) in &old_models {
        if new_models.iter().any(|(new_key, _)| new_key == key) {
            continue;
        }
        drafts.push(AuditDraft::new(
            "model",
            "delete",
            format!("{provider} / {}", model_label(model)),
            "删除模型".to_string(),
        ));
    }
}

/// 需要留痕的模型字段（`id` 作为匹配键；已移除的每档独立映射不入表）
const MODEL_FIELDS: &[(&str, &str)] = &[
    ("modelId", "模型 ID"),
    ("category", "类别"),
    ("enabled", "启用状态"),
    ("contextWindow", "上下文窗口"),
    ("maxOutput", "最大输出"),
    ("inputTypes", "输入类型"),
    ("capabilities", "能力"),
    ("reasoningLevels", "推理档位"),
    ("reasoningMapping", "推理参数"),
    ("thinkingTemplate", "思考模板"),
    ("ocrLanguages", "识别语言"),
    ("embeddingModality", "向量模态"),
    ("dimensions", "向量维度"),
    ("maxInput", "最大输入"),
    ("maxBatch", "批大小"),
    ("tag", "角标"),
];

/// 前端 normalizeProvider 补齐的默认字段：旧数据缺失时不视为用户改动
const NORMALIZED_DEFAULTS: &[&str] = &["category", "inputTypes", "capabilities", "reasoningLevels"];

fn indexed_models(provider: &Value) -> Vec<(String, &Value)> {
    models_of(provider)
        .iter()
        .filter_map(|model| model_key(model).map(|key| (key, model)))
        .collect()
}

fn models_of(provider: &Value) -> &[Value] {
    provider
        .get("models")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// 模型匹配键：优先 id，其次 modelId（两者都缺则无法稳定匹配，跳过 diff）
fn model_key(model: &Value) -> Option<String> {
    model
        .get("id")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .or_else(|| {
            model
                .get("modelId")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
        })
        .map(str::to_string)
}

fn provider_name(provider: &Value) -> String {
    provider
        .get("name")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .or_else(|| provider.get("id").and_then(Value::as_str))
        .unwrap_or("未命名供应商")
        .to_string()
}

fn model_label(model: &Value) -> String {
    model
        .get("modelId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .or_else(|| model.get("id").and_then(Value::as_str))
        .unwrap_or("未命名模型")
        .to_string()
}

fn category_label(model: &Value) -> String {
    let category = model.get("category").and_then(Value::as_str).unwrap_or("");
    match category {
        "llm" => "文本生成".to_string(),
        "vlm" => "视觉理解".to_string(),
        "ocr" => "文字识别".to_string(),
        "embedding" => "向量化".to_string(),
        "reranker" => "重排序".to_string(),
        "" => "未分类".to_string(),
        other => other.to_string(),
    }
}

/// 标量字段变更描述；数组 / 对象只描述「已修改」，避免把长 JSON 写进审计
fn field_change(prev: &Value, next: &Value, key: &str, label: &str) -> Option<String> {
    let old = optional_field(prev, key);
    let new = optional_field(next, key);
    if old == new {
        return None;
    }
    match (old, new) {
        (None, None) => None,
        (None, Some(value)) => {
            if NORMALIZED_DEFAULTS.contains(&key) {
                return None;
            }
            if is_complex(value) {
                return Some(format!("{label} 已设置"));
            }
            Some(format!("{label} 已设置（{}）", format_value(key, value)))
        }
        (Some(old_value), None) => {
            if is_complex(old_value) {
                return Some(format!("{label} 已清空"));
            }
            let old_text = format_value(key, old_value);
            Some(format!("{label} 已清空（原 {old_text}）"))
        }
        (Some(old_value), Some(new_value)) => {
            if is_complex(old_value) || is_complex(new_value) {
                return Some(format!("{label} 已修改"));
            }
            Some(format!(
                "{label} {} → {}",
                format_value(key, old_value),
                format_value(key, new_value)
            ))
        }
    }
}

fn is_complex(value: &Value) -> bool {
    matches!(value, Value::Array(_) | Value::Object(_))
}

/// 字段读取：null 与缺失同义
fn optional_field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    match value.get(key) {
        None | Some(Value::Null) => None,
        Some(found) => Some(found),
    }
}

fn format_value(key: &str, value: &Value) -> String {
    match value {
        Value::Bool(flag) => {
            if key == "enabled" {
                if *flag {
                    "开启".to_string()
                } else {
                    "关闭".to_string()
                }
            } else if *flag {
                "是".to_string()
            } else {
                "否".to_string()
            }
        }
        Value::String(text) => truncate_text(text, 40),
        Value::Number(number) => number.to_string(),
        Value::Array(_) | Value::Object(_) => "已修改".to_string(),
        Value::Null => "未设置".to_string(),
    }
}

fn truncate_text(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars).collect();
    out.push('…');
    out
}

/// API Key 变更描述：永不落明文，只给末四位（短 Key 完全掩码）
fn api_key_change(prev: &Value, next: &Value) -> Option<String> {
    let old = optional_field(prev, "apiKey")
        .and_then(Value::as_str)
        .unwrap_or("");
    let new = optional_field(next, "apiKey")
        .and_then(Value::as_str)
        .unwrap_or("");
    if old == new {
        return None;
    }
    Some(match (old.is_empty(), new.is_empty()) {
        (false, true) => "API Key 已清空".to_string(),
        (true, false) => format!("API Key 已设置（末四位 {}）", key_tail(new)),
        (false, false) => format!(
            "API Key 已更换（末四位 {} → {}）",
            key_tail(old),
            key_tail(new)
        ),
        (true, true) => return None,
    })
}

fn key_tail(key: &str) -> String {
    let count = key.chars().count();
    if count < 8 {
        return "****".to_string();
    }
    key.chars().skip(count - 4).collect()
}

/// 单条详情上限：多字段同时变更时不把整段 JSON 写爆
fn clamp_detail(detail: String) -> String {
    truncate_text(&detail, 400)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 构造测试用假 Key（避免在源码里出现完整凭据字面量）
    fn test_key(middle: &str, tail: &str) -> String {
        format!("sk-{middle}{tail}")
    }

    fn drafts_for(old: Value, new: Value) -> Vec<AuditDraft> {
        let old_list = old.as_array().cloned().unwrap_or_default();
        let new_list = new.as_array().cloned().unwrap_or_default();
        diff_providers(&old_list, &new_list)
    }

    fn provider(id: &str, name: &str) -> Value {
        json!({
            "id": id,
            "name": name,
            "color": "#000",
            "enabled": true,
            "baseUrl": "https://api.example.com",
            "apiFormat": "chat-completions",
            "apiKey": test_key("1234567890", "abcd"),
            "models": [
                {
                    "id": "m1",
                    "modelId": "GLM-5.4",
                    "category": "llm",
                    "enabled": true,
                    "contextWindow": 128000,
                    "maxOutput": 32000
                }
            ]
        })
    }

    #[test]
    fn diff_providers_noop_on_identical_and_reordered() {
        let a = provider("p1", "Alpha");
        let b = provider("p2", "Beta");
        assert!(drafts_for(json!([a, b]), json!([b.clone(), a.clone()])).is_empty());
    }

    #[test]
    fn diff_providers_reports_add_and_delete() {
        let a = provider("p1", "Alpha");
        let b = provider("p2", "Beta");
        let added = drafts_for(json!([a.clone()]), json!([a, b]));
        assert_eq!(added.len(), 1);
        assert_eq!(added[0].category, "provider");
        assert_eq!(added[0].action, "create");
        assert!(added[0].detail.contains("1 个模型"));

        let removed = drafts_for(
            json!([provider("p1", "Alpha"), provider("p2", "Beta")]),
            json!([provider("p1", "Alpha")]),
        );
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0].action, "delete");
        assert_eq!(removed[0].target, "Beta");
    }

    #[test]
    fn diff_providers_reports_provider_field_update() {
        let old = provider("p1", "Alpha");
        let mut new = provider("p1", "Alpha");
        new["enabled"] = json!(false);
        new["name"] = json!("Alpha 2");
        new["baseUrl"] = json!("https://new.example.com");
        let drafts = drafts_for(json!([old]), json!([new]));
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].action, "update");
        let detail = &drafts[0].detail;
        assert!(detail.contains("名称 Alpha → Alpha 2"), "{detail}");
        assert!(detail.contains("启用状态 开启 → 关闭"), "{detail}");
        assert!(detail.contains("Base URL"), "{detail}");
    }

    #[test]
    fn diff_providers_reports_model_toggle_and_params() {
        let old = provider("p1", "Alpha");
        let mut new = provider("p1", "Alpha");
        new["models"][0]["enabled"] = json!(false);
        new["models"][0]["contextWindow"] = json!(32000);
        let drafts = drafts_for(json!([old]), json!([new]));
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].category, "model");
        assert_eq!(drafts[0].action, "update");
        assert_eq!(drafts[0].target, "Alpha / GLM-5.4");
        assert!(
            drafts[0].detail.contains("启用状态 开启 → 关闭"),
            "{}",
            drafts[0].detail
        );
        assert!(
            drafts[0].detail.contains("上下文窗口 128000 → 32000"),
            "{}",
            drafts[0].detail
        );
    }

    #[test]
    fn diff_providers_describes_complex_field_without_arrow() {
        let mut old = provider("p1", "Alpha");
        old["models"][0]["capabilities"] = json!(["system-message"]);
        let mut new = provider("p1", "Alpha");
        new["models"][0]["capabilities"] = json!(["system-message", "structured-output"]);
        let drafts = drafts_for(json!([old]), json!([new]));
        assert_eq!(drafts.len(), 1);
        assert!(
            drafts[0].detail.contains("能力 已修改"),
            "{}",
            drafts[0].detail
        );
        assert!(
            !drafts[0].detail.contains("已修改 →"),
            "{}",
            drafts[0].detail
        );
    }

    #[test]
    fn diff_providers_masks_api_key() {
        let old_key = test_key("1234567890", "abcd");
        let new_key = test_key("zzzzzzzzzz", "wxyz");
        let old = provider("p1", "Alpha");
        let mut new = provider("p1", "Alpha");
        new["apiKey"] = json!(new_key);
        let drafts = drafts_for(json!([old]), json!([new]));
        assert_eq!(drafts.len(), 1);
        let detail = &drafts[0].detail;
        assert!(detail.contains("API Key 已更换"), "{detail}");
        assert!(detail.contains("abcd → wxyz"), "{detail}");
        assert!(!detail.contains(&old_key), "{detail}");
        assert!(!detail.contains(&new_key), "{detail}");

        let mut cleared = provider("p1", "Alpha");
        cleared["apiKey"] = json!("");
        let drafts = drafts_for(json!([provider("p1", "Alpha")]), json!([cleared]));
        assert!(
            drafts[0].detail.contains("API Key 已清空"),
            "{}",
            drafts[0].detail
        );
    }

    #[test]
    fn diff_providers_ignores_normalization_defaults() {
        // 旧数据缺 category / inputTypes / capabilities / reasoningLevels，新数据补齐
        let old_key = test_key("1234567890", "abcd");
        let old = json!([{
            "id": "p1",
            "name": "Alpha",
            "enabled": true,
            "apiKey": old_key,
            "models": [{ "id": "m1", "modelId": "GLM-5.4", "enabled": true }]
        }]);
        let new = json!([{
            "id": "p1",
            "name": "Alpha",
            "enabled": true,
            "apiKey": old_key,
            "models": [{
                "id": "m1",
                "modelId": "GLM-5.4",
                "enabled": true,
                "category": "llm",
                "inputTypes": ["text"],
                "capabilities": [],
                "reasoningLevels": []
            }]
        }]);
        assert!(drafts_for(old, new).is_empty());
    }

    #[test]
    fn audit_record_list_and_prune() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        for index in 0..5 {
            record(&conn, "provider", "update", &format!("P{index}"), "测试").unwrap();
        }
        prune(&conn, 3).unwrap();
        let items = list(&conn, 10).unwrap();
        assert_eq!(items.len(), 3);
        // 倒序：最新的 P4 / P3 / P2
        assert_eq!(items[0].target, "P4");
        assert_eq!(items[2].target, "P2");
        clear(&conn).unwrap();
        assert!(list(&conn, 10).unwrap().is_empty());
    }
}
