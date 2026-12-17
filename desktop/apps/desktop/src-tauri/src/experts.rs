//! 专家（领域 Agent）配置读取：kv 落库（键 `fangcun-experts`，后端为权威读取方
//! ——agent 轮次循环轮首按 expert_id 读本表装配系统提示词的 persona 段），与
//! A-01 MCP 的 `mcp/config.rs` 同构：前端设置页 CRUD 写 kv，循环只带轻量 id，
//! persona 全文不逐轮跨 IPC 重复传输。
//!
//! 容错口径（同 load_servers）：解析失败的单条跳过，不因脏数据整体失效；
//! id 找不到（专家已删除）返回 None——会话自然回退无专家态。

use rusqlite::Connection;
use serde::Deserialize;
use serde_json::Value;

use crate::db;

/// 前端 / 存储共用的键名（kv 表，形状与 lib/types.ts 的 Expert 对齐）
pub const EXPERTS_KEY: &str = "fangcun-experts";

/// 一条专家配置（desc / prompt 缺省容错为空串；createdAt 等附加字段不参与反序列化）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpertConfig {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub desc: String,
    /// 人格与领域约束文本（注入系统提示词「当前专家」段）
    #[serde(default)]
    pub prompt: String,
}

/// 从 kv 读取专家列表；整体 JSON 坏 / 单条形状坏均跳过（不整体失效）
pub fn load_experts(conn: &Connection) -> Vec<ExpertConfig> {
    let Ok(Some(raw)) = db::kv_get(conn, EXPERTS_KEY) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(items) = parsed.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| serde_json::from_value::<ExpertConfig>(item.clone()).ok())
        .collect()
}

/// 按 id 取单个专家（轮首现读：删除 / 编辑即时生效）；找不到返回 None
pub fn load_expert(conn: &Connection, id: &str) -> Option<ExpertConfig> {
    load_experts(conn).into_iter().find(|expert| expert.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        db::init_schema(&conn).unwrap();
        conn
    }

    #[test]
    fn loads_expert_by_id() {
        let c = conn();
        let raw = json!([
            { "id": "ex-1", "name": "翻译专家", "desc": "中英互译", "prompt": "回答一律中英对照", "createdAt": 1 },
            { "id": "ex-2", "name": "缺字段专家" }
        ])
        .to_string();
        db::kv_set(&c, EXPERTS_KEY, Some(&raw)).unwrap();
        let expert = load_expert(&c, "ex-1").expect("命中");
        assert_eq!(expert.name, "翻译专家");
        assert_eq!(expert.prompt, "回答一律中英对照");
        // desc / prompt 缺省容错为空串（旧数据 / 半成品不炸）
        let sparse = load_expert(&c, "ex-2").expect("缺字段条目仍加载");
        assert!(sparse.desc.is_empty() && sparse.prompt.is_empty());
        // id 不存在（专家已删除）→ None → 会话回退无专家态
        assert!(load_expert(&c, "ex-missing").is_none());
    }

    #[test]
    fn dirty_entries_skip_without_failing_all() {
        let c = conn();
        // 混合形状：合法条目 + 缺 id 的坏条目 + 非对象条目
        let raw = json!([
            { "id": "ok", "name": "正常", "desc": "", "prompt": "p" },
            { "name": "没有 id" },
            "not-an-object"
        ])
        .to_string();
        db::kv_set(&c, EXPERTS_KEY, Some(&raw)).unwrap();
        let experts = load_experts(&c);
        assert_eq!(experts.len(), 1);
        assert_eq!(experts[0].id, "ok");
    }

    #[test]
    fn empty_or_broken_kv_yields_no_experts() {
        let c = conn();
        assert!(load_experts(&c).is_empty(), "键不存在");
        db::kv_set(&c, EXPERTS_KEY, Some("{ 坏 JSON")).unwrap();
        assert!(load_experts(&c).is_empty(), "整体坏 JSON 返回空不 panic");
        db::kv_set(&c, EXPERTS_KEY, Some("{\"id\":\"x\"}")).unwrap();
        assert!(load_experts(&c).is_empty(), "非数组形状返回空");
    }
}
