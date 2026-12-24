//! HTML 预览独立来源（A-14）。
//!
//! 会话 / 文件 / 知识库的 HTML 预览需要跑内联脚本与 CDN 资源，而主文档 CSP
//! 刻意保持 `script-src 'self'`（IPC 暴露全部后端能力，注入脚本即等于本机代码执行）。
//! `srcDoc` 按 HTML 规范克隆父文档 policy container，会继承主文档 CSP，无法两全；
//! 因此预览改由本模块的自定义协议 `preview://`（Windows 经 wry 映射为
//! `http://preview.localhost`）承载：独立来源 + 自有 CSP + iframe sandbox，
//! 对齐 ZCode「不可信 HTML 用独立 origin，而不是在同源文档里放行内联」的口径
//! （`packages/desktop/src/main/pluginSandbox/csp.ts`）。
//!
//! 生命周期：前端把待预览的 HTML 经 `html_preview_publish` 放进进程内存储，
//! 拿到 token 后用 `convertFileSrc(token, "preview")` 作为 iframe 地址。存储有
//! 条数 / 单条 / 合计三重上限并按插入顺序淘汰——预览页签重新挂载会重新发布，
//! 不跨应用重启持久化。

use std::collections::{HashMap, VecDeque};
use std::fmt::Write as _;

use parking_lot::Mutex;
use tauri::http::{header, Request, Response, StatusCode};
use tauri::Manager;

use crate::error::{AppError, AppResult};

/// 预览协议名。与 `tauri.conf.json` 的 `frame-src` 手工同步：
/// Windows 一律 `http://preview.localhost`，macOS / Linux 为 `preview:`。
pub const PREVIEW_SCHEME: &str = "preview";

/// 单条预览上限（HTML 产物通常几百 KB，12 MiB 覆盖超大图表页）
const MAX_ENTRY_BYTES: usize = 12 * 1024 * 1024;
/// 进程内合计上限（超出按插入顺序淘汰最旧条目）
const MAX_TOTAL_BYTES: usize = 48 * 1024 * 1024;
/// 条目数上限（页签反复切换会覆盖同 key 条目，不再累积）
const MAX_ENTRIES: usize = 64;
/// 来源标识长度上限（转义后 token 只会更长）
const MAX_KEY_CHARS: usize = 512;

/// 预览文档策略：独立来源里允许内联 / eval / CDN 资源（不可信 HTML 的常态），
/// 但禁止一切网络外发（`connect-src 'none'`，用户决策），且用 `sandbox allow-scripts`
/// 让文档保持不透明 origin——与改造前的 `srcDoc + sandbox="allow-scripts"` 等价，
/// 不新增存储 / 同源能力。不写 `frame-ancestors`：无法可移植地表达「只允许主应用
/// origin」，边界由 sandbox 与「只有一个 webview」保证。
pub const PREVIEW_CSP: &str = concat!(
    "default-src 'none'; ",
    "script-src 'unsafe-inline' 'unsafe-eval' 'self' data: blob: https:; ",
    "style-src 'unsafe-inline' 'self' data: https:; ",
    "img-src 'self' data: blob: https: http:; ",
    "font-src 'self' data: https:; ",
    "media-src 'self' data: blob: https:; ",
    "connect-src 'none'; ",
    "frame-src 'none'; ",
    "worker-src 'self' blob: data:; ",
    "object-src 'none'; ",
    "base-uri 'none'; ",
    "form-action 'none'; ",
    "sandbox allow-scripts"
);

/// 预览条目存储（进程内，按需淘汰）。
#[derive(Default)]
pub struct PreviewStore {
    inner: Mutex<PreviewInner>,
}

#[derive(Default)]
struct PreviewInner {
    entries: HashMap<String, String>,
    /// 插入顺序（同 key 重新发布会移到队尾）
    order: VecDeque<String>,
    bytes: usize,
}

impl PreviewStore {
    /// 落一条预览并返回 token；同 key 覆盖（页签重复打开不复制内容）。
    pub fn publish(&self, key: &str, html: String) -> AppResult<String> {
        let token = token_for(key)?;
        if html.len() > MAX_ENTRY_BYTES {
            return Err(AppError::msg(format!(
                "预览内容过大（{:.1} MB），上限 {} MB；请下载后用浏览器打开",
                html.len() as f64 / (1024.0 * 1024.0),
                MAX_ENTRY_BYTES / (1024 * 1024)
            )));
        }
        self.inner.lock().insert(&token, html);
        Ok(token)
    }

    fn get(&self, token: &str) -> Option<String> {
        self.inner.lock().entries.get(token).cloned()
    }

    #[cfg(test)]
    fn stats(&self) -> (usize, usize) {
        let inner = self.inner.lock();
        (inner.entries.len(), inner.bytes)
    }
}

impl PreviewInner {
    fn insert(&mut self, token: &str, html: String) {
        if let Some(previous) = self.entries.remove(token) {
            self.bytes = self.bytes.saturating_sub(previous.len());
            self.order.retain(|item| item != token);
        }
        self.bytes += html.len();
        self.order.push_back(token.to_string());
        self.entries.insert(token.to_string(), html);
        // 保留刚插入的条目：上限只会淘汰更旧的
        while (self.order.len() > MAX_ENTRIES || self.bytes > MAX_TOTAL_BYTES)
            && self.order.len() > 1
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.bytes = self.bytes.saturating_sub(removed.len());
            }
        }
    }
}

/// 来源标识 → URL 路径 token：`[A-Za-z0-9-]` 原样保留，其余字节（含 `_` 自身）
/// 编码为 `_<两位小写 hex>`。确定性且单射，不会把 `a/b` 与 `a-b` 混成同一条。
fn token_for(key: &str) -> AppResult<String> {
    if key.trim().is_empty() {
        return Err(AppError::msg("预览来源标识为空"));
    }
    if key.chars().count() > MAX_KEY_CHARS {
        return Err(AppError::msg("预览来源标识过长"));
    }
    let mut token = String::with_capacity(key.len());
    for byte in key.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' => token.push(*byte as char),
            other => {
                let _ = write!(token, "_{other:02x}");
            }
        }
    }
    Ok(token)
}

/// 发布预览内容（IPC）：前端只用它拿 token，不改渲染路径。
#[tauri::command]
pub fn html_preview_publish(
    store: tauri::State<'_, PreviewStore>,
    key: String,
    html: String,
) -> AppResult<String> {
    store.publish(&key, html)
}

/// 自定义协议入口。wry 在 Windows 已把 `http://preview.localhost/<token>`
/// 还原成 `preview://localhost/<token>`，这里只取 path。
pub fn handle<R: tauri::Runtime>(
    ctx: tauri::UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let Some(store) = ctx.app_handle().try_state::<PreviewStore>() else {
        return plain(StatusCode::SERVICE_UNAVAILABLE, "预览存储尚未就绪");
    };
    respond(request.method().as_str(), request.uri().path(), &store)
}

/// 协议响应主体（独立成函数以便单测覆盖状态码与响应头）。
fn respond(method: &str, path: &str, store: &PreviewStore) -> Response<Vec<u8>> {
    if method != "GET" && method != "HEAD" {
        return plain(StatusCode::METHOD_NOT_ALLOWED, "仅支持 GET / HEAD");
    }
    let token = path.trim_matches('/');
    if token.is_empty() {
        return plain(StatusCode::NOT_FOUND, "预览条目不存在");
    }
    let Some(html) = store.get(token) else {
        return plain(StatusCode::NOT_FOUND, "预览条目不存在");
    };
    let body = if method == "HEAD" {
        Vec::new()
    } else {
        html.into_bytes()
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header("Content-Security-Policy", PREVIEW_CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .body(body)
        .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "预览响应构造失败"))
}

fn plain(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .body(message.as_bytes().to_vec())
        .expect("静态错误响应总能构造")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body_text(response: &Response<Vec<u8>>) -> String {
        String::from_utf8_lossy(response.body()).into_owned()
    }

    fn header_text(response: &Response<Vec<u8>>, name: &str) -> String {
        response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string()
    }

    #[test]
    fn token_is_url_safe_and_injective() {
        assert_eq!(token_for("chat-m1-2").unwrap(), "chat-m1-2");
        // `:` / `/` / `_` / 中文都必须转义，且互不碰撞
        let colon = token_for("m1:2").unwrap();
        let dash = token_for("m1-2").unwrap();
        let slash = token_for("a/b").unwrap();
        let underscore = token_for("a_b").unwrap();
        assert_ne!(colon, dash);
        assert_ne!(slash, underscore);
        assert_ne!(token_for("中文").unwrap(), token_for("__").unwrap());
        for token in [&colon, &dash, &slash, &underscore] {
            assert!(
                token
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'),
                "token 只应包含 URL 安全字符：{token}"
            );
        }
        assert_eq!(underscore, "a_5fb");
    }

    #[test]
    fn token_rejects_empty_and_overlong_keys() {
        assert!(token_for("   ").is_err());
        assert!(token_for(&"a".repeat(MAX_KEY_CHARS)).is_ok());
        assert!(token_for(&"a".repeat(MAX_KEY_CHARS + 1)).is_err());
    }

    #[test]
    fn publish_overwrites_same_key_without_double_counting() {
        let store = PreviewStore::default();
        let token = store.publish("k", "12345".to_string()).unwrap();
        assert_eq!(store.publish("k", "abc".to_string()).unwrap(), token);
        let (entries, bytes) = store.stats();
        assert_eq!(entries, 1);
        assert_eq!(bytes, 3);
        assert_eq!(store.get(&token).as_deref(), Some("abc"));
    }

    #[test]
    fn publish_evicts_oldest_over_entry_limit() {
        let store = PreviewStore::default();
        let oldest = store.publish("k0", "x".to_string()).unwrap();
        for index in 1..=MAX_ENTRIES {
            store
                .publish(&format!("k{index}"), "x".to_string())
                .unwrap();
        }
        assert_eq!(store.stats().0, MAX_ENTRIES);
        assert!(store.get(&oldest).is_none(), "最旧条目应被淘汰");
        assert!(store.get(&token_for("k1").unwrap()).is_some());
    }

    #[test]
    fn publish_evicts_when_total_bytes_exceed_budget() {
        let store = PreviewStore::default();
        let chunk = "x".repeat(MAX_ENTRY_BYTES);
        let oldest = store.publish("k0", chunk.clone()).unwrap();
        for index in 1..=4 {
            store.publish(&format!("k{index}"), chunk.clone()).unwrap();
        }
        let (entries, bytes) = store.stats();
        assert!(bytes <= MAX_TOTAL_BYTES, "字节预算不得超出：{bytes}");
        assert!(entries < 5, "应按插入顺序淘汰最旧条目");
        assert!(store.get(&oldest).is_none());
    }

    #[test]
    fn publish_rejects_oversized_entry() {
        let store = PreviewStore::default();
        let error = store
            .publish("k", "x".repeat(MAX_ENTRY_BYTES + 1))
            .unwrap_err();
        assert!(error.to_string().contains("预览内容过大"));
        assert_eq!(store.stats().0, 0, "超限内容不应入存储");
    }

    #[test]
    fn respond_serves_html_with_preview_policy() {
        let store = PreviewStore::default();
        let token = store.publish("k", "<p>hi</p>".to_string()).unwrap();
        let response = respond("GET", &format!("/{token}"), &store);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            header_text(&response, "content-type"),
            "text/html; charset=utf-8"
        );
        assert_eq!(header_text(&response, "x-content-type-options"), "nosniff");
        assert_eq!(header_text(&response, "cache-control"), "no-store");
        assert_eq!(header_text(&response, "referrer-policy"), "no-referrer");
        let csp = header_text(&response, "content-security-policy");
        assert_eq!(csp, PREVIEW_CSP);
        assert!(csp.contains("connect-src 'none'"), "预览页禁止外联");
        assert!(
            csp.contains("sandbox allow-scripts"),
            "预览页保持不透明 origin"
        );
        assert!(
            csp.contains("script-src 'unsafe-inline'"),
            "预览允许内联脚本"
        );
        assert_eq!(body_text(&response), "<p>hi</p>");
    }

    #[test]
    fn respond_head_status_codes() {
        let store = PreviewStore::default();
        let token = store.publish("k", "<p>hi</p>".to_string()).unwrap();
        let head = respond("HEAD", &format!("/{token}"), &store);
        assert_eq!(head.status(), StatusCode::OK);
        assert!(head.body().is_empty(), "HEAD 不带正文");
        assert_eq!(
            respond("GET", "/missing", &store).status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(respond("GET", "/", &store).status(), StatusCode::NOT_FOUND);
        assert_eq!(
            respond("POST", &format!("/{token}"), &store).status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
    }

    /// 主文档 CSP 是本任务的核心产物：任何人改动 tauri.conf.json 都要先过这条断言。
    #[test]
    fn tauri_conf_keeps_strict_main_csp() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json");
        let security = &config["app"]["security"];
        let csp = security["csp"].as_str().expect("csp 必须是字符串");
        let directives: Vec<&str> = csp.split(';').map(str::trim).collect();
        let directive = |name: &str| {
            directives
                .iter()
                .find(|item| item.starts_with(name))
                .copied()
                .unwrap_or_default()
        };

        assert_eq!(
            directive("script-src"),
            "script-src 'self'",
            "主文档禁止内联 / eval 脚本"
        );
        assert_eq!(
            directive("style-src"),
            "style-src 'self' 'unsafe-inline'",
            "KaTeX / Mermaid / 主题切换依赖内联样式"
        );
        assert_eq!(directive("font-src"), "font-src 'self' data:");
        assert_eq!(
            directive("connect-src"),
            "connect-src 'self' ipc: http://ipc.localhost",
            "Tauri IPC 走 http://ipc.localhost 的 fetch"
        );
        let frame_src = directive("frame-src");
        // B-26：浏览器面板改用原生子 WebView 后，主文档不再需要放行任意 http(s)
        // iframe；frame-src 只保留 PDF blob、HTML 预览独立来源与自身
        for source in ["'self'", "blob:", "preview:", "http://preview.localhost"] {
            assert!(
                frame_src.contains(source),
                "frame-src 缺少 {source}：{frame_src}"
            );
        }
        assert!(
            !frame_src
                .split_whitespace()
                .any(|token| token == "https:" || token == "http:"),
            "浏览器面板已改为原生子 WebView，frame-src 不应再放行任意网页：{frame_src}"
        );
        assert_eq!(directive("object-src"), "object-src 'none'");
        assert_eq!(directive("base-uri"), "base-uri 'self'");
        assert_eq!(
            security["dangerousDisableAssetCspModification"],
            serde_json::json!(["style-src"]),
            "style-src 不能被注入 nonce——nonce 会让 'unsafe-inline' 失效"
        );
        assert!(
            security.get("devCsp").is_none(),
            "desktop dev 由 Vite 提供内容，devCsp 无效，不配置以免误导"
        );
    }

    /// 启动层（index.html）不得使用内联脚本：发布包 CSP `script-src 'self'` 会拦掉
    /// 它，而 dev（Vite）不注入 CSP——这类错误只在打包后暴露，用测试守住。
    #[test]
    fn boot_splash_html_has_no_inline_script() {
        let html = include_str!("../../index.html");
        assert!(
            html.contains("id=\"app-splash\""),
            "启动层缺失（白屏期没有覆盖）"
        );
        assert!(
            html.contains("src=\"/boot.js\""),
            "启动预置脚本缺失（主题 / 启动层控制器）"
        );

        let mut rest = html;
        let mut scripts = 0;
        while let Some(start) = rest.find("<script") {
            let after = &rest[start..];
            let end = after
                .find("</script>")
                .map(|index| index + "</script>".len())
                .unwrap_or(after.len());
            let tag = &after[..end];
            assert!(
                tag.contains("src="),
                "index.html 不允许内联脚本（CSP script-src 'self'）：{tag}"
            );
            scripts += 1;
            rest = &after[end..];
        }
        assert!(scripts >= 1, "index.html 至少要有入口脚本");
    }
}
