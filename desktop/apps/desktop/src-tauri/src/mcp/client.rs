//! rmcp 客户端封装（A-01）：stdio 子进程 / Streamable HTTP 两种传输的真实握手、
//! 工具清单映射、调用转发与错误分类。
//!
//! 安全边界（与 Mimosa 审查对齐）：
//! - `command` 仅接受**单个 token**（无空白）且字符集限定 `[A-Za-z0-9._\-/:]`、
//!   拒绝 `..`——配置里塞不进 shell 元字符或整条命令；
//! - 参数经 `args` 列表以 argv 直传子进程（argv 数组构造，**不经 shell 解释**）；
//! - 子进程 `kill_on_drop(true)`：连接释放（配置变更 / 禁用 / 删除 / 退出）即回收；
//! - 工具结果文本钳制 20K 字符，防单工具撑爆上下文。

use std::collections::HashMap;
use std::time::Duration;

use rmcp::model::{CallToolRequestParams, CallToolResult, Tool};
use rmcp::service::{RoleClient, RunningService, ServiceError};
use rmcp::transport::{StreamableHttpClientTransport, TokioChildProcess};
use rmcp::ServiceExt;
use serde_json::{json, Map, Value};

use super::config::{McpServerConfig, McpToolEntry};
use crate::net::ToolSpec;

/// 握手（initialize 往返）超时
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// tools/list 超时
const LIST_TIMEOUT: Duration = Duration::from_secs(30);
/// tools/call 超时（外部工具可能做真实工作，给足余量）
const CALL_TIMEOUT: Duration = Duration::from_secs(120);
/// 单个工具结果返回给模型的文本上限（字符）
const MAX_RESULT_TEXT: usize = 20_000;
/// 模型可见工具名长度上限（多数供应商 schema 名约束）
const MAX_TOOL_NAME_LEN: usize = 64;

/// 分类后的 MCP 错误（user_text 直接进 toast / 工具报错文本）
#[derive(Debug)]
pub enum McpError {
    /// 配置校验失败（命令非法、缺目标等）
    Config(String),
    /// stdio 子进程启动失败
    Spawn(String),
    /// initialize 握手失败 / 超时
    Handshake(String),
    /// tools/list 失败
    List(String),
    /// tools/call 失败
    Call(String),
}

impl McpError {
    /// 面向用户的中文诊断（按失败阶段分类）
    pub fn user_text(&self) -> String {
        match self {
            McpError::Config(m) => format!("配置无效：{m}"),
            McpError::Spawn(m) => format!("无法启动 MCP 服务进程：{m}"),
            McpError::Handshake(m) => format!("MCP 握手失败：{m}"),
            McpError::List(m) => format!("获取工具列表失败：{m}"),
            McpError::Call(m) => format!("工具调用失败：{m}"),
        }
    }
}

/// 一条活跃连接：stdio 子进程或 Streamable HTTP 会话。
/// Drop 即断开——服务循环退出，子进程经 `kill_on_drop` 回收。
pub struct Conn {
    service: RunningService<RoleClient, ()>,
    /// 服务器显示名（诊断文本用）
    label: String,
}

impl Conn {
    /// 按配置的传输类型建立连接并完成 initialize 握手
    pub async fn connect(server: &McpServerConfig) -> Result<Self, McpError> {
        match server.transport.as_str() {
            "stdio" => Self::connect_stdio(server).await,
            // 旧 sse 标记同样走 Streamable HTTP（rmcp 客户端不提供旧版 SSE 传输）
            "http" | "sse" => Self::connect_http(server).await,
            other => Err(McpError::Config(format!("未知的连接方式：{other}"))),
        }
    }

    async fn connect_stdio(server: &McpServerConfig) -> Result<Self, McpError> {
        let program = server.command.clone().unwrap_or_default();
        validate_program(&program)?;
        // argv 数组直传：args 逐条作为进程参数，不拼接、不经 shell
        // 统一经 PATH 解析绝对路径：Windows 上 Command::new 找不到 npx.cmd 一类 shim
        let mut command = rmcp::transport::which_command(&program)
            .map_err(|e| McpError::Spawn(format!("找不到 `{program}`：{e}")))?;
        command.args(&server.args);
        for (key, value) in &server.env {
            command.env(key, value);
        }
        command.kill_on_drop(true);
        let transport = TokioChildProcess::new(command)
            .map_err(|e| McpError::Spawn(format!("启动 `{program}` 失败：{e}")))?;
        let service = tokio::time::timeout(CONNECT_TIMEOUT, ().serve(transport))
            .await
            .map_err(|_| {
                McpError::Handshake(format!(
                    "`{program}` 在 {}s 内未完成 initialize 握手（进程无响应）",
                    CONNECT_TIMEOUT.as_secs()
                ))
            })?
            .map_err(|e| McpError::Handshake(format!("`{program}`：{e}")))?;
        Ok(Self { service, label: server.name.clone() })
    }

    async fn connect_http(server: &McpServerConfig) -> Result<Self, McpError> {
        let url = server.url.clone().unwrap_or_default();
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return Err(McpError::Config("端点必须为 http(s) 地址".to_string()));
        }
        // rmcp 的 transport 泛型锚定 reqwest 0.13（rmcp-reqwest 别名，见 Cargo.toml）
        let transport =
            StreamableHttpClientTransport::<rmcp_reqwest::Client>::from_uri(url.clone());
        let service = tokio::time::timeout(CONNECT_TIMEOUT, ().serve(transport))
            .await
            .map_err(|_| {
                McpError::Handshake(format!(
                    "{url} 在 {}s 内未完成 initialize 握手",
                    CONNECT_TIMEOUT.as_secs()
                ))
            })?
            .map_err(|e| McpError::Handshake(format!("{url}：{e}")))?;
        Ok(Self { service, label: server.name.clone() })
    }

    /// tools/list 全量分页 → 前端 / 注册表共用的工具清单
    pub async fn list_tools(&self) -> Result<Vec<McpToolEntry>, McpError> {
        let tools = tokio::time::timeout(LIST_TIMEOUT, self.service.list_all_tools())
            .await
            .map_err(|_| {
                McpError::List(format!("「{}」响应超时", self.label))
            })?
            .map_err(|e| McpError::List(classify_service_error(&e)))?;
        Ok(tools.iter().map(tool_to_entry).collect())
    }

    /// tools/call：返回（文本化结果, 服务端是否报错）
    pub async fn call_tool(
        &self,
        tool: &str,
        arguments: &Value,
    ) -> Result<(String, bool), McpError> {
        let mut params = CallToolRequestParams::new(tool.to_string());
        if let Value::Object(map) = arguments {
            params = params.with_arguments(map.clone());
        }
        let result = tokio::time::timeout(CALL_TIMEOUT, self.service.call_tool(params))
            .await
            .map_err(|_| {
                McpError::Call(format!(
                    "「{}」调用 {tool} 超时（{}s）",
                    self.label,
                    CALL_TIMEOUT.as_secs()
                ))
            })?
            .map_err(|e| McpError::Call(classify_service_error(&e)))?;
        let is_error = result.is_error.unwrap_or(false);
        Ok((project_result_text(&result), is_error))
    }
}

/// 命令白名单校验：单 token、字符集受限、禁路径穿越
fn validate_program(program: &str) -> Result<(), McpError> {
    let trimmed = program.trim();
    if trimmed.is_empty() {
        return Err(McpError::Config("启动命令不能为空".to_string()));
    }
    if trimmed.chars().any(char::is_whitespace) {
        return Err(McpError::Config(
            "命令须为单个可执行文件名，参数填到参数列表".to_string(),
        ));
    }
    if trimmed.contains("..") {
        return Err(McpError::Config("命令不能包含 `..`".to_string()));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | ':'))
    {
        return Err(McpError::Config(
            "命令含非法字符（仅允许字母、数字与 . _ - / :）".to_string(),
        ));
    }
    Ok(())
}

/// rmcp Tool → 落库条目（inputSchema 直通 + readOnlyHint 提取）
fn tool_to_entry(tool: &Tool) -> McpToolEntry {
    // rmcp 的 input_schema 即完整 JSON Schema 对象；空对象时补最小骨架
    let mut schema: Map<String, Value> = tool.input_schema.as_ref().clone();
    if schema.is_empty() {
        schema.insert("type".to_string(), json!("object"));
        schema.insert("properties".to_string(), json!({}));
    }
    McpToolEntry {
        name: tool.name.to_string(),
        description: tool
            .description
            .as_ref()
            .map(|d| d.to_string())
            .unwrap_or_default(),
        input_schema: Value::Object(schema),
        read_only: tool
            .annotations
            .as_ref()
            .and_then(|a| a.read_only_hint)
            .unwrap_or(false),
    }
}

/// ServiceError → 中文分类描述
fn classify_service_error(error: &ServiceError) -> String {
    match error {
        ServiceError::McpError(inner) => format!("服务端返回协议错误：{inner}"),
        ServiceError::TransportClosed => "连接已关闭（服务进程可能已退出）".to_string(),
        ServiceError::Timeout { timeout } => {
            format!("响应超时（{}s）", timeout.as_secs())
        }
        ServiceError::Cancelled { .. } => "请求已取消".to_string(),
        ServiceError::ResponseDecode { .. } | ServiceError::UnexpectedResponse => {
            format!("协议响应无法解析：{error}")
        }
        ServiceError::TransportSend(_) => format!("传输错误：{error}"),
        other => other.to_string(),
    }
}

/// CallToolResult → 纯文本（content 块归并 + 结构化结果附注 + 20K 钳制）
fn project_result_text(result: &CallToolResult) -> String {
    let mut parts: Vec<String> = Vec::new();
    for block in &result.content {
        let value = serde_json::to_value(block).unwrap_or(Value::Null);
        match value.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = value.get("text").and_then(Value::as_str) {
                    parts.push(text.to_string());
                }
            }
            Some("image") => parts.push("[图片内容，已省略]".to_string()),
            Some("audio") => parts.push("[音频内容，已省略]".to_string()),
            Some("resource_link") => {
                let name = value.get("name").and_then(Value::as_str).unwrap_or("");
                let uri = value.get("uri").and_then(Value::as_str).unwrap_or("");
                parts.push(format!("[资源链接] {name} {uri}"));
            }
            Some("resource") => {
                let resource =
                    value.get("resource").cloned().unwrap_or(Value::Null);
                parts.push(format!("[内嵌资源] {resource}"));
            }
            _ => parts.push(value.to_string()),
        }
    }
    if let Some(structured) = &result.structured_content {
        parts.push(format!("[结构化结果] {structured}"));
    }
    if parts.is_empty() {
        return "（无输出）".to_string();
    }
    clamp_chars(&parts.join("\n"), MAX_RESULT_TEXT)
}

/// 按字符（非字节）截断，超长加省略标记
fn clamp_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let head: String = text.chars().take(max_chars).collect();
    format!("{head}…（已截断，共 {} 字）", text.chars().count())
}

/// 外部工具引用：agent 注册表把 `mcp__…` 名反解回（服务器配置, 原始工具名）
#[derive(Debug, Clone)]
pub struct McpToolRef {
    pub server: McpServerConfig,
    pub tool: String,
    pub read_only: bool,
}

/// 装配本轮外部工具面：命名空间 `mcp__<serverId>__<tool>`，索引表保留原始名。
/// 命名冲突（sanitize 后撞名）先到先得，后来者跳过。
pub fn build_tool_surface(
    servers: &[McpServerConfig],
) -> (Vec<ToolSpec>, HashMap<String, McpToolRef>) {
    let mut specs: Vec<ToolSpec> = Vec::new();
    let mut index: HashMap<String, McpToolRef> = HashMap::new();
    for server in servers {
        for entry in &server.tools {
            let name = namespaced_name(&server.id, &entry.name);
            if index.contains_key(&name) {
                continue;
            }
            index.insert(
                name.clone(),
                McpToolRef {
                    server: server.clone(),
                    tool: entry.name.clone(),
                    read_only: entry.read_only,
                },
            );
            let description = if entry.description.trim().is_empty() {
                format!("外部 MCP 工具（服务器 {}）", server.name)
            } else {
                entry.description.clone()
            };
            specs.push(ToolSpec {
                name,
                description,
                input_schema: entry.input_schema.clone(),
            });
        }
    }
    (specs, index)
}

/// 片段清洗：仅保留 ASCII 字母数字与 `_` `-`，其余替换为 `_`
fn sanitize_fragment(input: &str) -> String {
    input
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect()
}

/// 模型可见的工具全名（限长 64；索引表是反查权威，截断不影响路由）
pub fn namespaced_name(server_id: &str, tool: &str) -> String {
    let full = format!(
        "mcp__{}__{}",
        sanitize_fragment(server_id),
        sanitize_fragment(tool)
    );
    if full.len() > MAX_TOOL_NAME_LEN {
        // 输出均为 ASCII，按字节切安全
        full[..MAX_TOOL_NAME_LEN].to_string()
    } else {
        full
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(tools: Vec<McpToolEntry>) -> McpServerConfig {
        McpServerConfig {
            tools,
            ..server_with(vec![])
        }
    }

    fn server_with(args: Vec<String>) -> McpServerConfig {
        McpServerConfig {
            id: "mcp-1".into(),
            name: "文件".into(),
            transport: "stdio".into(),
            command: Some("npx".into()),
            args,
            env: Default::default(),
            url: None,
            enabled: true,
            tools: vec![],
            synced_at: None,
        }
    }

    #[test]
    fn validate_program_whitelist() {
        assert!(validate_program("npx").is_ok());
        assert!(validate_program("node.exe").is_ok());
        assert!(validate_program("C:/tools/mcp-server").is_ok());
        // 整条命令行塞进 command：拒绝
        assert!(validate_program("npx -y pkg").is_err());
        // 空、穿越、非法字符：拒绝
        assert!(validate_program("  ").is_err());
        assert!(validate_program("../evil").is_err());
        assert!(validate_program("sh;rm").is_err());
        assert!(validate_program("a|b").is_err());
        assert!(validate_program("中文命令").is_err());
    }

    #[test]
    fn namespaced_name_sanitizes_and_limits() {
        assert_eq!(namespaced_name("mcp-1", "read"), "mcp__mcp-1__read");
        // 非 [A-Za-z0-9_-] 字符（含 . 与空白、中文）一律替换为下划线
        assert_eq!(namespaced_name("a.b/c", "读 取"), "mcp__a_b_c_____");
        // 超长钳制到 64
        let long = namespaced_name(&"s".repeat(40), &"t".repeat(40));
        assert_eq!(long.chars().count(), 64);
        assert!(long.starts_with("mcp__"));
    }

    #[test]
    fn result_text_projection_clamps_and_marks() {
        use rmcp::model::ContentBlock;
        // CallToolResult 为 #[non_exhaustive]，只能 Default + 字段赋值
        let mut result = CallToolResult::default();
        result.content = vec![
            ContentBlock::text("第一段"),
            ContentBlock::text("第二段"),
        ];
        assert_eq!(project_result_text(&result), "第一段\n第二段");
        // 20K 钳制
        let mut big = CallToolResult::default();
        big.content = vec![ContentBlock::text("字".repeat(25_000))];
        let text = project_result_text(&big);
        assert!(text.chars().count() < 20_200);
        assert!(text.ends_with('）'));
        // 空结果兜底
        let empty = CallToolResult::default();
        assert_eq!(project_result_text(&empty), "（无输出）");
    }

    #[test]
    fn build_tool_surface_registers_namespace() {
        let servers = vec![server(vec![
            McpToolEntry {
                name: "read_file".into(),
                description: "读取".into(),
                input_schema: json!({"type": "object"}),
                read_only: true,
            },
            McpToolEntry {
                name: "write".into(),
                description: "".into(),
                input_schema: json!({}),
                read_only: false,
            },
        ])];
        let (specs, index) = build_tool_surface(&servers);
        assert_eq!(specs.len(), 2);
        assert_eq!(specs[0].name, "mcp__mcp-1__read_file");
        // 空描述补默认文案；缺 schema 的原样直通（同步时已补默认）
        assert!(specs[1].description.contains("文件"));
        let reference = &index["mcp__mcp-1__write"];
        assert_eq!(reference.tool, "write");
        assert_eq!(reference.server.name, "文件");
        assert!(!reference.read_only);
    }

    /// A-01 验收（本机手动跑，CI 跳过）：真实启动官方 filesystem stdio server，
    /// 完成 initialize → tools/list → tools/call 全链路。
    /// `cargo test -- --ignored e2e_filesystem`
    #[tokio::test]
    #[ignore]
    async fn e2e_filesystem_stdio_roundtrip() {
        let dir = std::env::temp_dir().join(format!("fangcun-mcp-e2e-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("hello.txt"), b"fangcun mcp e2e").unwrap();
        let server = server_with(vec![
            "-y".into(),
            "@modelcontextprotocol/server-filesystem".into(),
            dir.to_string_lossy().into_owned(),
        ]);
        let conn = Conn::connect(&server).await.expect("连接 filesystem server 失败");
        let tools = conn.list_tools().await.unwrap();
        let names: Vec<&str> = tools.iter().map(|t| t.name.as_str()).collect();
        assert!(names.iter().any(|n| n.contains("read_file")), "未列出真实工具: {names:?}");
        let read_only = tools
            .iter()
            .find(|t| t.name == "read_file")
            .map(|t| t.read_only);
        // server-filesystem 将 read_file 标注 readOnlyHint = true
        assert_eq!(read_only, Some(true), "readOnlyHint 未生效");
        let path = dir.join("hello.txt").to_string_lossy().into_owned();
        let (text, is_error) = conn
            .call_tool("read_file", &json!({ "path": path }))
            .await
            .unwrap();
        assert!(!is_error, "调用返回错误: {text}");
        assert!(text.contains("fangcun mcp e2e"), "结果缺少真实内容: {text}");
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
