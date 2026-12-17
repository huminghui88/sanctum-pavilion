//! MCP 服务器配置：kv 落库（键 `fangcun-mcp-servers`，后端为权威读取方——
//! agent 轮次循环直接读本表装配外部工具面）与旧数据迁移。
//!
//! 存储沿革：前端扩展页早期把 stdio 命令行拍平成空格分隔串塞进 `endpoint`
//! 字段（args 边界丢失）。本模块读取时兼容两种形状：新形状为结构化
//! `command` / `args` / `env` / `url`；旧形状按空格拆分还原（首个 token 为
//! 命令，其余为参数；URL 形状以 http(s):// 前缀识别）。

use std::collections::BTreeMap;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::db;

/// 前端 / 存储共用的键名（kv 表）
pub const MCP_KEY: &str = "fangcun-mcp-servers";

/// 一条 MCP 服务器的接入配置
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    /// "stdio" | "http" | "sse"
    pub transport: String,
    /// stdio：启动命令（argv[0]）
    #[serde(default)]
    pub command: Option<String>,
    /// stdio：命令参数
    #[serde(default)]
    pub args: Vec<String>,
    /// stdio：附加环境变量
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// http / sse：端点 URL
    #[serde(default)]
    pub url: Option<String>,
    pub enabled: bool,
    /// 最近一次成功同步的工具清单（inputSchema 直通模型）
    #[serde(default)]
    pub tools: Vec<McpToolEntry>,
    #[serde(default)]
    pub synced_at: Option<i64>,
}

/// 同步落库的单个工具（agent 注册表与前端详情共用）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolEntry {
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// 工具 JSON Schema（object；缺省补空对象 schema）
    #[serde(default = "default_input_schema")]
    pub input_schema: Value,
    /// server 声明 annotations.readOnlyHint = true（审批降为只读、计划模式可用）
    #[serde(default)]
    pub read_only: bool,
}

fn default_input_schema() -> Value {
    serde_json::json!({ "type": "object", "properties": {} })
}

impl McpServerConfig {
    /// 连接指纹：命令 / 端点 / 环境变化即触发连接池重建
    pub fn fingerprint(&self) -> String {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        self.transport.hash(&mut hasher);
        self.command.hash(&mut hasher);
        for arg in &self.args {
            arg.hash(&mut hasher);
        }
        self.url.hash(&mut hasher);
        let mut env: Vec<(&String, &String)> = self.env.iter().collect();
        env.sort();
        for (k, v) in env {
            k.hash(&mut hasher);
            v.hash(&mut hasher);
        }
        format!("{:x}", hasher.finish())
    }

    /// 传输目标是否配置完整（stdio 需 command；http/sse 需 url）
    pub fn has_target(&self) -> bool {
        match self.transport.as_str() {
            "stdio" => self
                .command
                .as_deref()
                .map(str::trim)
                .is_some_and(|c| !c.is_empty()),
            "http" | "sse" => self
                .url
                .as_deref()
                .map(str::trim)
                .is_some_and(|u| u.starts_with("http://") || u.starts_with("https://")),
            _ => false,
        }
    }
}

/// 从 kv 读取服务器列表；解析失败的单条跳过（不因脏数据整体失效）。
/// 兼容旧形状：只有 `endpoint`（拍平命令行或 URL）而无 command / url。
pub fn load_servers(conn: &Connection) -> Vec<McpServerConfig> {
    let raw: Option<String> = match db::kv_get(conn, MCP_KEY) {
        Ok(value) => value,
        Err(_) => return Vec::new(),
    };
    let Some(raw) = raw else { return Vec::new() };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(items) = parsed.as_array() else {
        return Vec::new();
    };
    items.iter().filter_map(legacy_normalize).collect()
}

/// 逐条解析：先按新形状反序列化；失败或字段不全时按旧 endpoint 形状还原
fn legacy_normalize(item: &Value) -> Option<McpServerConfig> {
    let mut config: McpServerConfig = serde_json::from_value(item.clone()).ok()?;
    if config.has_target() {
        return Some(config);
    }
    let endpoint = item.get("endpoint").and_then(Value::as_str)?.trim();
    if endpoint.is_empty() {
        return None;
    }
    if endpoint.starts_with("http://") || endpoint.starts_with("https://") {
        // 保留原传输语义（http / sse 客户端统一走「Streamable 优先 + 旧 SSE 回退」探测）
        if config.transport != "sse" {
            config.transport = "http".to_string();
        }
        config.url = Some(endpoint.to_string());
    } else {
        let mut parts = endpoint.split_whitespace();
        config.command = parts.next().map(str::to_string);
        config.args = parts.map(str::to_string).collect();
        config.transport = "stdio".to_string();
    }
    Some(config)
}

/// 已启用且配置完整、且已有同步工具的服务器（agent 工具面的数据源）
pub fn load_usable_servers(conn: &Connection) -> Vec<McpServerConfig> {
    load_servers(conn)
        .into_iter()
        .filter(|server| server.enabled && server.has_target() && !server.tools.is_empty())
        .collect()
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
    fn loads_structured_config() {
        let c = conn();
        let raw = json!([{
            "id": "mcp-1", "name": "fs", "transport": "stdio",
            "command": "npx", "args": ["-y", "server-fs", "D:/tmp"],
            "env": {"KEY": "V"}, "enabled": true,
            "tools": [{"name": "read", "description": "d", "inputSchema": {"type": "object"}, "readOnly": true}]
        }])
        .to_string();
        db::kv_set(&c, MCP_KEY, Some(&raw)).unwrap();
        let servers = load_servers(&c);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].args, vec!["-y", "server-fs", "D:/tmp"]);
        assert_eq!(servers[0].env.get("KEY").map(String::as_str), Some("V"));
        assert!(servers[0].tools[0].read_only);
        assert!(!servers[0].fingerprint().is_empty());
    }

    #[test]
    fn migrates_legacy_flattened_endpoint() {
        let c = conn();
        let raw = json!([
            {"id": "a", "name": "A", "transport": "stdio", "endpoint": "npx -y fs-server D:/x", "enabled": true, "tools": []},
            {"id": "b", "name": "B", "transport": "sse", "endpoint": "https://example.com/sse", "enabled": true, "tools": []},
            {"id": "c", "name": "C", "transport": "stdio", "endpoint": "", "enabled": true, "tools": []}
        ])
        .to_string();
        db::kv_set(&c, MCP_KEY, Some(&raw)).unwrap();
        let servers = load_servers(&c);
        // 两条旧记录还原成功，空 endpoint 的跳过
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[0].command.as_deref(), Some("npx"));
        assert_eq!(servers[0].args, vec!["-y", "fs-server", "D:/x"]);
        assert_eq!(servers[1].url.as_deref(), Some("https://example.com/sse"));
        assert_eq!(servers[1].transport, "sse"); // 原传输语义保留
    }

    #[test]
    fn usable_requires_enabled_target_and_tools() {
        let c = conn();
        let raw = json!([
            {"id": "a", "name": "A", "transport": "stdio", "command": "x", "enabled": true,
             "tools": [{"name": "t"}]},
            {"id": "b", "name": "B", "transport": "stdio", "command": "y", "enabled": false,
             "tools": [{"name": "t"}]},
            {"id": "c", "name": "C", "transport": "stdio", "command": "z", "enabled": true, "tools": []}
        ])
        .to_string();
        db::kv_set(&c, MCP_KEY, Some(&raw)).unwrap();
        let usable = load_usable_servers(&c);
        assert_eq!(usable.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), vec!["a"]);
    }
}
