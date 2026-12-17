//! MCP 集成层（A-01）：配置落库（[`config`]）、rmcp 客户端封装（[`client`]）
//! 与连接池（[`McpPool`]）。
//!
//! 连接池按 server id 键控、以配置指纹判重建：stdio 子进程常驻复用（避免每次
//! 工具调用重启 npx 级启动开销）；配置变更 / 服务器删除 / 禁用即从池中移除，
//! RunningService 随 Arc 释放 Drop——服务循环退出、子进程经 kill_on_drop 回收。
//! 同一服务器的请求经 Arc<Mutex> 串行（MCP 连接为请求-响应对号入座模型）；
//! 不同服务器互不阻塞。

pub mod client;
pub mod config;

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use tokio::sync::Mutex;

use client::{Conn, McpError};
use config::{McpServerConfig, McpToolEntry};

struct PoolEntry {
    fingerprint: String,
    conn: Arc<Mutex<Conn>>,
}

/// AppState 持有的 MCP 连接池
#[derive(Default)]
pub struct McpPool {
    entries: Mutex<HashMap<String, PoolEntry>>,
}

impl McpPool {
    pub fn new() -> Self {
        Self::default()
    }

    /// 取或建立连接（指纹不匹配时先淘汰旧连接再重建）
    pub async fn get_or_connect(
        &self,
        server: &McpServerConfig,
    ) -> Result<Arc<Mutex<Conn>>, McpError> {
        let mut guard = self.entries.lock().await;
        let fingerprint = server.fingerprint();
        if let Some(entry) = guard.get(&server.id) {
            if entry.fingerprint == fingerprint {
                return Ok(entry.conn.clone());
            }
        }
        // 配置已变更：移除旧连接（Arc 释放后由 Drop 回收子进程）
        guard.remove(&server.id);
        let conn = Conn::connect(server).await?;
        let arc = Arc::new(Mutex::new(conn));
        guard.insert(
            server.id.clone(),
            PoolEntry {
                fingerprint,
                conn: arc.clone(),
            },
        );
        Ok(arc)
    }

    /// 按当前可用服务器清单裁剪连接池（禁用 / 删除 / 配置变更即时生效）
    pub async fn prune(&self, servers: &[McpServerConfig]) {
        let valid: HashMap<&str, String> = servers
            .iter()
            .map(|server| (server.id.as_str(), server.fingerprint()))
            .collect();
        let mut guard = self.entries.lock().await;
        guard.retain(|id, entry| {
            valid
                .get(id.as_str())
                .is_some_and(|fp| *fp == entry.fingerprint)
        });
    }

    /// 淘汰单个连接（强制重连 / 删除）
    pub async fn evict(&self, server_id: &str) {
        self.entries.lock().await.remove(server_id);
    }

    /// 全部连接回收（应用退出路径；Drop 本身已兜底）
    pub async fn shutdown_all(&self) {
        self.entries.lock().await.clear();
    }
}

/* ============ 高层操作（commands / agent 循环共用） ============ */

/// 同步工具列表：强制新建连接（旧连接先淘汰），返回真实工具清单。
/// 每次同步都是全新握手——启动失败 / 超时 / 协议错误如实暴露。
pub async fn sync_tools(
    pool: &McpPool,
    server: &McpServerConfig,
) -> Result<Vec<McpToolEntry>, McpError> {
    pool.evict(&server.id).await;
    let conn = pool.get_or_connect(server).await?;
    let guard = conn.lock().await;
    guard.list_tools().await
}

/// 调用外部工具（agent 注册表 execute 分支）
pub async fn call_tool(
    pool: &McpPool,
    server: &McpServerConfig,
    tool: &str,
    arguments: &Value,
) -> Result<(String, bool), McpError> {
    let conn = pool.get_or_connect(server).await?;
    let guard = conn.lock().await;
    guard.call_tool(tool, arguments).await
}
