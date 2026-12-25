//! 联网抓取工具（B-10 修订，对标 ZCode WebFetch）。
//!
//! - `web_fetch`：抓取公开网页 → 正文提取为 Markdown 返回。安全口径对标 ZCode：
//!   仅 http/https 公网地址（HTTP 一律升级 HTTPS）、拒绝凭据内嵌 / localhost /
//!   无点单标签主机 / 私网与保留段字面 IP（IPv4-mapped 与 NAT64 先解包再判定，
//!   对域名不做 DNS 预解析）；重定向手动逐跳跟随 ≤10 次，跨站 / 降级 / 非公网
//!   目的地一律不自动跟随、把重定向 URL 回呈给模型；响应体 10MiB 上限、单跳
//!   60s 超时；HTML → Markdown 为手写正则管道（无第三方解析库，与 ZCode 同构）；
//!   结果按 URL 缓存 15 分钟（进程内，50MB 容量）；模型可见输出 20KB 钳制（对齐
//!   grep 口径）。
//!
//! 联网检索为应用原生能力（A-29）：`web_search` 内置多引擎聚合搜索（引擎注册表
//! 与解析器见 `web_search.rs`），本模块只负责抓取单个公开网页。二者共用同一联网
//! 总开关（默认关闭）与同一套 HTML 文本处理 / 响应体钳制工具。
//!
//! 与 ZCode 的裁剪差异（todo 口径）：不做「小型模型按 prompt 提炼」的二级调用
//! （正文直接交给主模型）；无预批准域名免审批清单——抓取任意 URL 统一标中风险，
//! confirm 档逐次询问（外发查询需知情），auto / full 档放行。搜索目的地是用户
//! 已开启的固定引擎集合，标低风险（总开关即授权），与 ZCode `WebSearch` 低风险
//! / `WebFetch` 中风险的分离同构。
//!
//! 门控：kv 键 `fangcun-web-tools`（v2 结构：`{ version, enabled, engines }`，
//! 前端设置 → 联网写入）；关闭则 web_fetch / web_search 均不进工具面，执行入口
//! 也会二次拒绝（防模型幻觉调用）。旧版配置无 version，一次性迁移为关闭。

use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::web_search::EngineStore;
use super::ToolOutcome;

/* ============ 配置（kv 为权威，与 MCP 同构） ============ */

pub const WEB_KEY: &str = "fangcun-web-tools";
/// 设置结构版本：旧版（无 version）一次性迁移为关闭，不沿用旧默认 true
pub const WEB_SETTINGS_VERSION: u64 = 2;

/// 前端 设置 → 联网 写入的 JSON：`{ version, enabled, engines }`
#[derive(Debug, Clone, Default)]
pub struct WebConfig {
    /// 总开关：关闭则 web_fetch / web_search 均不注册
    pub enabled: bool,
    /// 引擎 id → 显式开关；缺失时由引擎目录的 default_on 决定
    ///（含自定义引擎 id——目录由 `fangcun-web-engine-store` 构建）
    pub engines: HashMap<String, bool>,
    /// 用户维护的引擎存储（内置删除 / 编辑补丁 + 自定义引擎），见
    /// `web_search::EngineStore`；与开关配置分开存、轮首一并现读
    pub store: EngineStore,
}

pub fn load_web_config(conn: &rusqlite::Connection) -> WebConfig {
    let stored = crate::db::kv_get(conn, WEB_KEY).ok().flatten();
    let mut config = parse_web_config(stored.as_deref());
    let store_raw = crate::db::kv_get(conn, super::web_search::ENGINE_STORE_KEY)
        .ok()
        .flatten();
    config.store = crate::agent::tools::web_search::parse_engine_store(store_raw.as_deref());
    config
}

/// 纯解析（单测锚定）：v2 才读取 enabled / engines；旧结构一律回默认关闭
fn parse_web_config(raw: Option<&str>) -> WebConfig {
    let value: Value = raw
        .and_then(|stored| serde_json::from_str(stored).ok())
        .unwrap_or(Value::Null);
    // 旧版配置没有 version：旧默认 true 是面板自动落库的，不代表用户选择——
    // 统一按新默认（关闭）处理，用户重新开启后写入 v2。
    let version = value.get("version").and_then(Value::as_u64).unwrap_or(0);
    if version < WEB_SETTINGS_VERSION {
        return WebConfig::default();
    }
    let enabled = value
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut engines = HashMap::new();
    if let Some(map) = value.get("engines").and_then(Value::as_object) {
        for (id, flag) in map {
            if let Some(on) = flag.as_bool() {
                engines.insert(id.clone(), on);
            }
        }
    }
    WebConfig {
        enabled,
        engines,
        // store 由 load_web_config 单独读 `fangcun-web-engine-store`（纯解析函数不涉 kv）
        store: EngineStore::default(),
    }
}

/* ============ 常量（对标 ZCode webfetch-constants.ts） ============ */

/// URL 最大长度
pub const MAX_URL_CHARS: usize = 2_000;
/// 单跳请求超时
pub const FETCH_TIMEOUT_SECS: u64 = 60;
/// 响应体上限
pub const MAX_BODY_BYTES: usize = 10 * 1024 * 1024;
/// 模型可见输出字节上限（对齐 grep 的 20KB 口径，todo 明确）
pub const WEB_MODEL_BYTES: usize = 20_000;
/// 重定向手动跟随上限
pub const MAX_REDIRECTS: usize = 10;
/// URL 结果缓存 TTL
pub const CACHE_TTL_SECS: u64 = 15 * 60;
/// 缓存容量上限
const CACHE_MAX_BYTES: usize = 50 * 1024 * 1024;

const WEBFETCH_USER_AGENT: &str = "fangcun-webfetch/0.1 (personal-local-agent)";

/// URL 展示摘要（步骤卡标题 / args 用）：剥协议前缀 + 换行折叠 + 截断
pub fn short_url(url: &str, max: usize) -> String {
    let cleaned = url.trim().replace(['\n', '\r', '\t'], " ");
    let stripped = cleaned
        .strip_prefix("https://")
        .or_else(|| cleaned.strip_prefix("http://"))
        .unwrap_or(&cleaned)
        .to_string();
    if stripped.chars().count() <= max {
        stripped
    } else {
        format!("{}…", stripped.chars().take(max).collect::<String>())
    }
}

/* ============ URL 校验与 SSRF 守卫 ============ */

/// 校验并归一化抓取目标：长度 / 协议白名单 / HTTP 升级 HTTPS / 凭据拒绝 /
/// localhost 与内网主机名拒绝 / 字面 IP 必须公网 / 无点单标签主机拒绝。
/// （对标 ZCode webfetch-url.ts + webfetch-egress-guard.ts；对域名不做 DNS
/// 预解析——ZCode 同样不做，企业内网 DNS 慢会把公网 URL 挡在 fetch 之前）
pub fn validate_url(raw: &str) -> Result<reqwest::Url, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("缺少 URL".to_string());
    }
    if raw.chars().count() > MAX_URL_CHARS {
        return Err(format!("URL 过长（上限 {MAX_URL_CHARS} 字符）"));
    }
    let mut url = reqwest::Url::parse(raw).map_err(|_| "URL 无法解析，请检查格式".to_string())?;
    match url.scheme() {
        "http" => {
            // HTTP 一律升级 HTTPS（ZCode 同构；降级重定向会被重定向守卫拦回）
            url.set_scheme("https")
                .map_err(|_| "无法将 http 升级为 https".to_string())?;
        }
        "https" => {}
        other => return Err(format!("仅支持 http/https 地址（收到 {other}）")),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("不支持带用户名 / 密码的 URL".to_string());
    }
    require_public_host(&url)?;
    Ok(url)
}

/// 主机形态守卫：字面 IP 必须公网；域名不得为 localhost / *.localhost / *.local
/// / 无点单标签。`ip_or_host` 为 host_str 原文（IPv6 序列化可能带方括号）。
fn require_public_host(url: &reqwest::Url) -> Result<(), String> {
    let host_raw = url.host_str().unwrap_or("");
    let host = host_raw.trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() {
        return Err("URL 缺少主机名".to_string());
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return require_public_ip(&ip);
    }
    let lowered = host.to_lowercase();
    if lowered == "localhost" || lowered.ends_with(".localhost") || lowered.ends_with(".local") {
        return Err("不支持 localhost / 内网主机名；本地服务请改用 run_command 执行 curl".to_string());
    }
    if !lowered.contains('.') {
        return Err("无效主机名（缺少域名后缀）".to_string());
    }
    Ok(())
}

/// 字面 IP 公网判定（IPv4 黑名单对标 ZCode `public-egress-ip.ts` 共享段表）
fn require_public_ip(ip: &IpAddr) -> Result<(), String> {
    let public = match ip {
        IpAddr::V4(v4) => is_public_v4(*v4),
        IpAddr::V6(v6) => is_public_v6(*v6),
    };
    if public {
        Ok(())
    } else {
        Err("不支持私有 / 内网 / 保留 IP 地址".to_string())
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    !(
        // 0.0.0.0/8「本网络」段
        o[0] == 0
        // 10/8 私有
        || o[0] == 10
        // 127/8 回环
        || o[0] == 127
        // 100.64/10 CGNAT
        || (o[0] == 100 && (64..=127).contains(&o[1]))
        // 169.254/16 链路本地
        || (o[0] == 169 && o[1] == 254)
        // 172.16/12 私有
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        // 192.168/16 私有
        || (o[0] == 192 && o[1] == 168)
        // 192.0.0/24 IETF 协议保留
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        // 198.18/15 基准测试
        || (o[0] == 198 && o[1] == 18 || (o[0] == 198 && o[1] == 19))
        // 224/4 组播 + 240/4 保留 + 广播
        || o[0] >= 224
    )
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    // IPv4-mapped（::ffff:a.b.c.d）与 NAT64 well-known 前缀（64:ff9b::/96）
    // 先解包低 32 位，再套同一套 v4 规则（ZCode 同构，可拦 `::ffff:7f00:1` 变体）
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_v4(v4);
    }
    let seg = ip.segments();
    if seg[0] == 0x64 && seg[1] == 0xff9b && seg[2..6] == [0, 0, 0, 0] {
        let v4 = Ipv4Addr::new(
            (seg[6] >> 8) as u8,
            seg[6] as u8,
            (seg[7] >> 8) as u8,
            seg[7] as u8,
        );
        return is_public_v4(v4);
    }
    !(
        ip.is_unspecified() // ::
        || ip.is_loopback() // ::1
        // fc00::/7 ULA
        || (seg[0] & 0xfe00) == 0xfc00
        // fe80::/10 链路本地
        || (seg[0] & 0xffc0) == 0xfe80
        // ff00::/8 组播
        || (seg[0] & 0xff00) == 0xff00
        // 64:ff9b:1::/48 本地使用前缀
        || (seg[0] == 0x64 && seg[1] == 0xff9b && seg[2] == 0x0001)
        // 100::/64 丢弃段
        || (seg[0] == 0x0100 && seg[1] == 0)
        // 2001:2::/48 基准测试
        || (seg[0] == 0x2001 && seg[1] == 0x0002)
        // 2001:10::/28 与 2001:20::/28 保留段
        || (seg[0] == 0x2001 && (seg[1] & 0xfff0) == 0x0010)
        || (seg[0] == 0x2001 && (seg[1] & 0xfff0) == 0x0020)
    )
}

/// 重定向自动跟随判据（对标 ZCode `isPermittedRedirect`）：目的地无凭据、协议
/// 仍为 https、主机公网、host 仅差 www. 前缀、端口一致——任一不满足则把重定向
/// 回呈给模型，绝不自动跟随。
fn is_permitted_redirect(base: &reqwest::Url, target: &reqwest::Url) -> bool {
    if !target.username().is_empty() || target.password().is_some() {
        return false;
    }
    if target.scheme() != "https" || base.scheme() != "https" {
        return false;
    }
    if require_public_host(target).is_err() {
        return false;
    }
    let same_host = strip_www(base.host_str().unwrap_or("")) == strip_www(target.host_str().unwrap_or(""));
    let same_port = base.port_or_known_default() == target.port_or_known_default();
    same_host && same_port
}

fn strip_www(host: &str) -> &str {
    let lowered = host.to_lowercase();
    if let Some(rest) = lowered.strip_prefix("www.") {
        return host.get(host.len() - rest.len()..).unwrap_or(host);
    }
    host
}

/* ============ HTML → Markdown（手写正则管道，对标 ZCode webfetch-content.ts） ============ */

static RE_COMMENT: OnceLock<regex::Regex> = OnceLock::new();
static RE_HIDDEN_OPEN: OnceLock<regex::Regex> = OnceLock::new();
static RE_HEADING: OnceLock<regex::Regex> = OnceLock::new();
static RE_LINK: OnceLock<regex::Regex> = OnceLock::new();
static RE_LIST_ITEM: OnceLock<regex::Regex> = OnceLock::new();
static RE_BREAK: OnceLock<regex::Regex> = OnceLock::new();
static RE_BLOCK_TAG: OnceLock<regex::Regex> = OnceLock::new();
static RE_ANY_TAG: OnceLock<regex::Regex> = OnceLock::new();
static RE_SPACE_RUN: OnceLock<regex::Regex> = OnceLock::new();
static RE_LINE_END_SPACES: OnceLock<regex::Regex> = OnceLock::new();
static RE_BLANK_RUN: OnceLock<regex::Regex> = OnceLock::new();

fn re_cell(cell: &'static OnceLock<regex::Regex>, pattern: &str) -> &'static regex::Regex {
    cell.get_or_init(|| regex::Regex::new(pattern).expect("web.rs 静态正则编译失败"))
}

/// 网页 HTML → Markdown 正文。只保留标题 / 链接 / 列表结构（ZCode 同构）：
/// 注释剥除 → script/style/noscript 等成对块整段剥除 → h1-h6 转 `#` →
/// `<a href>` 转行内链接 → `<li>` 转列表项 → `<br>` 转换行 → 块级标签转换行 →
/// 残余标签剥除 → 实体解码 → 空白压缩（连续空白归一，3+ 换行折成 1 个空行）。
pub fn html_to_markdown(html: &str) -> String {
    let s = re_cell(&RE_COMMENT, r"<!--.*?-->").replace_all(html, "");
    let s = remove_paired_blocks(&s);
    let s = re_cell(&RE_HEADING, r"(?is)<h([1-6])\b[^>]*>(.*?)</h\s*[1-6]\s*>").replace_all(&s, |caps: &regex::Captures| {
        let level = "#".repeat(caps[1].parse::<usize>().unwrap_or(1));
        format!("\n{level} {}\n", caps[2].trim())
    });
    let s = re_cell(
        &RE_LINK,
        r#"(?is)<a\b[^>]*href\s*=\s*["']([^"']*)["'][^>]*>(.*?)</a\s*>"#,
    )
    .replace_all(&s, |caps: &regex::Captures| {
        let text = caps[2].trim();
        let href = caps[1].trim();
        if text.is_empty() {
            String::new()
        } else if href.is_empty() {
            format!(" {text} ")
        } else {
            format!(" [{text}]({href}) ")
        }
    });
    let s = re_cell(&RE_LIST_ITEM, r"(?i)<li\b[^>]*>")
        .replace_all(&s, "\n- ");
    let s = re_cell(&RE_BREAK, r"(?i)<br\s*/?>").replace_all(&s, "\n");
    let s = re_cell(
        &RE_BLOCK_TAG,
        r"(?i)</?(p|div|section|article|header|footer|main|nav|aside|ul|ol|table|thead|tbody|tfoot|tr|td|th|blockquote|pre|figure|figcaption|h[1-6]|li|dl|dt|dd|form|fieldset|hr|title)\b[^>]*>",
    )
    .replace_all(&s, "\n");
    let s = re_cell(&RE_ANY_TAG, r"<[^>]*>").replace_all(&s, "");
    let s = decode_html_entities(&s);
    let s = re_cell(&RE_SPACE_RUN, r"[ \t\r\f]+").replace_all(&s, " ");
    let s = re_cell(&RE_LINE_END_SPACES, r"(?m)[ ]+$").replace_all(&s, "");
    let s = re_cell(&RE_BLANK_RUN, r"\n{3,}").replace_all(&s, "\n\n");
    s.trim().to_string()
}

/// 剥除成对块级元素（script / style / noscript / template / svg / head）：
/// regex crate 不支持反向引用（`</\1>`），无法用一个正则匹配「同名开闭标签」，
/// 故先定位开标签（捕获组给出标签名），再为该标签临时构造闭标签正则向后查找，
/// 连同内容整段移除；无闭标签时剥到文末（容错残缺页面）。
fn remove_paired_blocks(html: &str) -> String {
    const HIDDEN_TAGS: &str = "script|style|noscript|template|svg|head";
    let open_re = re_cell(
        &RE_HIDDEN_OPEN,
        &format!(r"(?i)<({HIDDEN_TAGS})\b[^>]*>"),
    );
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    loop {
        let Some(caps) = open_re.captures(rest) else {
            break;
        };
        let open = caps.get(0).unwrap();
        let tag = caps.get(1).unwrap().as_str();
        out.push_str(&rest[..open.start()]);
        let close_pattern = format!(r"(?i)</{}\s*>", regex::escape(tag));
        let consumed = match regex::Regex::new(&close_pattern)
            .ok()
            .and_then(|re| re.find(&rest[open.end()..]))
        {
            Some(close) => open.end() + close.end(),
            None => rest.len(),
        };
        out.push('\n');
        rest = &rest[consumed..];
    }
    out.push_str(rest);
    out
}

/// HTML 实体解码（ZCode 同构集合：命名实体 + 十进制 / 十六进制数字实体）
pub fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'&' {
            // 按 UTF-8 字符复制（非 ASCII 直接透传）
            let ch_len = utf8_len(bytes[i]);
            out.push_str(&input[i..i + ch_len]);
            i += ch_len;
            continue;
        }
        let rest = &input[i..];
        if let Some(mapped) = try_decode_entity(rest) {
            let (text, consumed) = mapped;
            out.push_str(&text);
            i += consumed;
        } else {
            out.push('&');
            i += 1;
        }
    }
    out
}

/// 从 `&...` 起尝试解码一个实体；返回 (替换文本, 消费字节数)
fn try_decode_entity(rest: &str) -> Option<(String, usize)> {
    let semi = rest.find(';')?;
    if semi > 32 {
        return None;
    }
    let name = &rest[1..semi];
    let decoded = match name {
        "nbsp" => "\u{00a0}",
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "#39" => "'",
        _ => {
            if let Some(hex) = name.strip_prefix("#x").or_else(|| name.strip_prefix("#X")) {
                if hex.len() <= 6 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
                    if let Ok(code) = u32::from_str_radix(hex, 16) {
                        return char_from_code(code, semi + 1);
                    }
                }
                return None;
            }
            if let Some(dec) = name.strip_prefix('#') {
                if dec.len() <= 7 && dec.chars().all(|c| c.is_ascii_digit()) {
                    if let Ok(code) = dec.parse::<u32>() {
                        return char_from_code(code, semi + 1);
                    }
                }
            }
            return None;
        }
    };
    Some((decoded.to_string(), semi + 1))
}

fn char_from_code(code: u32, consumed: usize) -> Option<(String, usize)> {
    // 控制区字符（除常用空白）直接丢弃，防注入
    let ch = if (0x20..=0x10FFFF).contains(&code) && !matches!(code, 0x7F..=0x9F) {
        char::from_u32(code)?
    } else {
        return Some((String::new(), consumed));
    };
    Some((ch.to_string(), consumed))
}

fn utf8_len(first: u8) -> usize {
    match first {
        b if b < 0x80 => 1,
        b if b >> 5 == 0b110 => 2,
        b if b >> 4 == 0b1110 => 3,
        _ => 4,
    }
}

/// MIME 是否文本类（ZCode 同构：text/*、application/json|xml|javascript 与
/// +json / +xml 后缀；图片 / PDF 等二进制类型直接失败）
pub fn is_text_like_mime(content_type: &str) -> bool {
    let ct = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if ct.is_empty() {
        // 无 Content-Type 时按文本处理（多数静态服务器缺省时是文本）
        return true;
    }
    if ct.starts_with("text/") {
        return true;
    }
    if ct.ends_with("+json") || ct.ends_with("+xml") {
        return true;
    }
    matches!(
        ct.as_str(),
        "application/json" | "application/xml" | "application/javascript" | "application/x-javascript"
    )
}

/* ============ 结果缓存（进程内，15 分钟 TTL + 50MB 容量） ============ */

#[derive(Clone)]
struct CacheEntry {
    final_url: String,
    content_type: String,
    body: String,
    at: Instant,
}

static FETCH_CACHE: OnceLock<Mutex<HashMap<String, CacheEntry>>> = OnceLock::new();

fn cache_map() -> &'static Mutex<HashMap<String, CacheEntry>> {
    FETCH_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get_with(now: Instant, key: &str) -> Option<CacheEntry> {
    let mut guard = cache_map().lock().ok()?;
    // 顺手清过期
    guard.retain(|_, entry| now.duration_since(entry.at).as_secs() < CACHE_TTL_SECS);
    guard.get(key).cloned()
}

fn cache_put_with(now: Instant, key: String, entry: CacheEntry) {
    let Ok(mut guard) = cache_map().lock() else {
        return;
    };
    guard.retain(|_, item| now.duration_since(item.at).as_secs() < CACHE_TTL_SECS);
    guard.insert(key, entry);
    // 容量淘汰：超限时按插入序丢弃最旧条目（HashMap 无序，够用的近似 LRU）
    let mut total: usize = guard.values().map(|item| item.body.len()).sum();
    while total > CACHE_MAX_BYTES && !guard.is_empty() {
        let Some(oldest) = guard
            .iter()
            .min_by_key(|(_, item)| item.at)
            .map(|(key, _)| key.clone())
        else {
            break;
        };
        if let Some(removed) = guard.remove(&oldest) {
            total = total.saturating_sub(removed.body.len());
        }
    }
}

/* ============ web_fetch ============ */

/// 专用 HTTP 客户端：重定向策略手动（守卫逐跳判定）+ 工具 UA。与供应商请求
/// 的全局 client 隔离，避免全局默认「自动跟随 10 跳」绕过跨站守卫。
fn web_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(WEBFETCH_USER_AGENT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

pub async fn fetch_tool(args: &Value) -> ToolOutcome {
    let Some(url) = args.get("url").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return ToolOutcome::error("缺少必填参数 url");
    };
    let key = match validate_url(url) {
        Ok(parsed) => parsed.to_string(),
        Err(error) => return ToolOutcome::error(error),
    };
    let now = Instant::now();
    if let Some(hit) = cache_get_with(now, &key) {
        let text = format_fetch_text(&hit.body, &hit.final_url, &hit.content_type, true, hit.body.len());
        return ToolOutcome::simple(text).with_payload(json!({
            "url": hit.final_url,
            "cached": true,
        }));
    }
    match fetch_flow(&key).await {
        Ok(output) => {
            cache_put_with(
                Instant::now(),
                key,
                CacheEntry {
                    final_url: output.final_url.clone(),
                    content_type: output.content_type.clone(),
                    body: output.body.clone(),
                    at: Instant::now(),
                },
            );
            let text = format_fetch_text(&output.body, &output.final_url, &output.content_type, false, output.bytes);
            ToolOutcome::simple(text).with_payload(json!({
                "url": output.final_url,
                "bytes": output.bytes,
            }))
        }
        Err(error) => ToolOutcome::error(error),
    }
}

struct FlowOutput {
    body: String,
    final_url: String,
    content_type: String,
    bytes: usize,
}

async fn fetch_flow(raw_url: &str) -> Result<FlowOutput, String> {
    let mut current = validate_url(raw_url)?;
    let mut redirects: usize = 0;
    let (content_type, bytes) = loop {
        let response = web_client()
            .get(current.clone())
            .header(reqwest::header::ACCEPT, "text/markdown, text/html, */*")
            .timeout(Duration::from_secs(FETCH_TIMEOUT_SECS))
            .send()
            .await
            .map_err(|error| format!("抓取失败：{}", web_error_text(&error)))?;
        let status = response.status();
        if status.is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| format!("重定向（HTTP {status}）缺少 Location 头"))?;
            let target = current
                .join(location.trim())
                .map_err(|_| format!("重定向地址无法解析：{location}"))?;
            if redirects >= MAX_REDIRECTS {
                return Err(format!("重定向次数超过上限（{MAX_REDIRECTS}），已中止"));
            }
            if is_permitted_redirect(&current, &target) {
                current = target;
                redirects += 1;
                continue;
            }
            // 跨站 / 降级 / 非公网目的地：回呈模型（ZCode REDIRECT DETECTED 同构）
            return Err(format!(
                "检测到重定向（HTTP {status}），目标与当前地址不同站，未自动跟随。\n原 URL：{current}\n重定向 URL：{target}\n如需访问重定向目标，请直接用该 URL 重新调用本工具。"
            ));
        }
        if !status.is_success() {
            return Err(match status.as_u16() {
                401 | 403 => format!("抓取失败：HTTP {status}（该页面需要登录或禁止访问）"),
                404 | 410 => format!("抓取失败：HTTP {status}（页面不存在）"),
                429 => format!("抓取失败：HTTP 429（目标站点限流），请稍后再试"),
                _ => format!("抓取失败：HTTP {status}"),
            });
        }
        if let Some(length) = response.content_length() {
            if length as usize > MAX_BODY_BYTES {
                return Err(format!("响应体超过 {}MB 上限，已中止", MAX_BODY_BYTES / 1024 / 1024));
            }
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string();
        let bytes = read_body_capped(response).await?;
        break (content_type, bytes);
    };
    if !is_text_like_mime(&content_type) {
        let head = content_type.split(';').next().unwrap_or("未知").trim();
        return Err(format!(
            "不支持的内容类型：{head}（仅支持文本类网页；PDF / 图片请下载后作为附件导入）"
        ));
    }
    let raw_text = decode_body(&bytes, &content_type);
    let final_url = current.to_string();
    let body = if content_type.to_lowercase().contains("html") {
        html_to_markdown(&raw_text)
    } else {
        raw_text.trim().to_string()
    };
    if body.trim().is_empty() {
        return Err("页面没有可提取的正文（可能整页由脚本渲染）".to_string());
    }
    Ok(FlowOutput { body, final_url, content_type, bytes: bytes.len() })
}

/// 模型可见文本统一钳制：按字符边界截到 `WEB_MODEL_BYTES` 内并追加说明。
/// web_fetch / web_search 共用，保持「一个工具只有一个权威输出上限」。
pub(crate) fn clamp_model_text(mut text: String, note: &str) -> String {
    if text.len() <= WEB_MODEL_BYTES {
        return text;
    }
    let mut cut = WEB_MODEL_BYTES;
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    text.truncate(cut);
    format!("{text}\n\n…（{note}）")
}

fn format_fetch_text(body: &str, final_url: &str, content_type: &str, cached: bool, bytes: usize) -> String {
    let head = content_type.split(';').next().unwrap_or("text/plain").trim();
    let cache_note = if cached { "，缓存命中" } else { "" };
    let mut text = format!(
        "已抓取 {final_url}（{head}，{:.1} KB{cache_note}）：\n\n",
        bytes as f64 / 1024.0
    );
    text.push_str(body);
    clamp_model_text(text, "正文超过 20KB 已截断；如需更多细节请搜索该站点的具体页面或分节访问")
}

/// 流式累计读取响应体，超限即中止（防 content-length 缺失 / 撒谎）。
/// web_search 复用同一守卫。
pub(crate) async fn read_body_capped(response: reqwest::Response) -> Result<Vec<u8>, String> {
    use futures_util::StreamExt;
    let mut stream = response.bytes_stream();
    let mut buffer: Vec<u8> = Vec::with_capacity(64 * 1024);
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| format!("读取响应失败：{}", web_error_text(&error)))?;
        if buffer.len() + chunk.len() > MAX_BODY_BYTES {
            return Err(format!("响应体超过 {}MB 上限，已中止", MAX_BODY_BYTES / 1024 / 1024));
        }
        buffer.extend_from_slice(&chunk);
    }
    Ok(buffer)
}

/// 按 Content-Type charset 解码（reqwest 默认只认 UTF-8；中文站点常见 GBK 需显式处理）。
/// web_search 的搜索页同样可能声明 GBK，复用同一解码。
pub(crate) fn decode_body(bytes: &[u8], content_type: &str) -> String {
    let charset = content_type
        .split(';')
        .filter_map(|part| part.trim().strip_prefix("charset="))
        .next()
        .map(|c| c.trim_matches('"').trim().to_string())
        .unwrap_or_default();
    if charset.is_empty() || charset.eq_ignore_ascii_case("utf-8") {
        // UTF-8 校验失败时退 lossy（不打断流程），多数现代站点为 UTF-8
        return String::from_utf8_lossy(bytes).into_owned();
    }
    if let Some(encoding) = encoding_rs::Encoding::for_label(charset.as_bytes()) {
        let (decoded, _, had_errors) = encoding.decode(bytes);
        if !had_errors {
            return decoded.into_owned();
        }
    }
    String::from_utf8_lossy(bytes).into_owned()
}

fn web_error_text(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        format!("请求超时（{FETCH_TIMEOUT_SECS}s）")
    } else if error.is_connect() {
        "无法连接目标主机（网络不可达或被拒绝）".to_string()
    } else {
        error.to_string()
    }
}

/* ============ 单测 ============ */

#[cfg(test)]
mod tests {
    use super::*;

    /* ---- validate_url / SSRF 守卫 ---- */

    #[test]
    fn validate_url_enforces_public_http_https() {
        // http 升级 https
        let upgraded = validate_url("http://example.com/page").unwrap();
        assert_eq!(upgraded.scheme(), "https");
        assert_eq!(upgraded.as_str(), "https://example.com/page");

        assert!(validate_url("https://docs.example.com/a?b=1").is_ok());

        // 长度上限
        let long = format!("https://example.com/{}", "a".repeat(2_100));
        let error = validate_url(&long).unwrap_err();
        assert!(error.contains("过长"), "{error}");

        // 协议白名单
        for raw in ["ftp://example.com/x", "file:///C:/x", "javascript:alert(1)"] {
            assert!(validate_url(raw).is_err(), "{raw} 应被拒绝");
        }

        // 凭据拒绝
        let error = validate_url("https://user:pass@example.com/").unwrap_err();
        assert!(error.contains("用户名"), "{error}");

        // localhost / 内网主机名 / 单标签
        for raw in [
            "https://localhost/x",
            "https://api.localhost/x",
            "https://printer.local/x",
            "https://intranet/x",
        ] {
            let error = validate_url(raw).unwrap_err();
            assert!(
                error.contains("localhost") || error.contains("主机名"),
                "{raw} → {error}"
            );
        }

        // 私网 / 保留字面 IP（v4）
        for raw in [
            "http://127.0.0.1/x",
            "http://10.0.0.5/x",
            "http://172.16.0.9/x",
            "http://192.168.1.1/x",
            "http://169.254.1.1/x",
            "http://0.0.0.0/x",
            "http://100.64.0.1/x",
            "http://224.0.0.1/x",
            "http://198.18.0.1/x",
            "http://192.0.0.1/x",
        ] {
            let error = validate_url(raw).unwrap_err();
            assert!(error.contains("IP"), "{raw} → {error}");
        }
        // 公网字面 IP 放行
        assert!(validate_url("https://8.8.8.8/x").is_ok());
        assert!(validate_url("https://1.1.1.1/").is_ok());

        // IPv6 特殊段与 mapped / NAT64 变体
        for raw in [
            "http://[::1]/x",
            "http://[::]/x",
            "http://[fe80::1]/x",
            "http://[fc00::1]/x",
            "http://[ff02::1]/x",
            "http://[::ffff:127.0.0.1]/x",
            "http://[::ffff:7f00:1]/x",
            "http://[64:ff9b::7f00:1]/x",
            "http://[64:ff9b:1::1]/x",
            "http://[2001:2::1]/x",
            "http://[100::1]/x",
        ] {
            let error = validate_url(raw).unwrap_err();
            assert!(error.contains("IP"), "{raw} → {error}");
        }
        assert!(validate_url("http://[2606:4700::1111]/").is_ok());
    }

    /* ---- 重定向守卫 ---- */

    #[test]
    fn redirect_policy_follows_only_same_site_https() {
        let base = validate_url("https://docs.python.org/3/").unwrap();
        // 同站（含 www. 差异）跟随
        let same = reqwest::Url::parse("https://docs.python.org/3/tutorial/").unwrap();
        assert!(is_permitted_redirect(&base, &same));
        let www = reqwest::Url::parse("https://www.docs.python.org/3/tutorial/").unwrap();
        assert!(is_permitted_redirect(&base, &www));
        // 跨站拒绝
        let cross = reqwest::Url::parse("https://evil.example.com/3/tutorial/").unwrap();
        assert!(!is_permitted_redirect(&base, &cross));
        // 降级 http 拒绝
        let downgrade = reqwest::Url::parse("http://docs.python.org/3/tutorial/").unwrap();
        assert!(!is_permitted_redirect(&base, &downgrade));
        // 带凭据拒绝
        let creds =
            reqwest::Url::parse("https://user:pass@docs.python.org/3/tutorial/").unwrap();
        assert!(!is_permitted_redirect(&base, &creds));
        // 目的地非公网拒绝
        let private = reqwest::Url::parse("https://192.168.1.1/x").unwrap();
        assert!(!is_permitted_redirect(&base, &private));
        // 端口不同拒绝
        let other_port = reqwest::Url::parse("https://docs.python.org:8443/3/").unwrap();
        assert!(!is_permitted_redirect(&base, &other_port));
    }

    /* ---- HTML → Markdown ---- */

    #[test]
    fn html_to_markdown_extracts_structure() {
        let html = r#"<!DOCTYPE html>
<html>
<head>
  <title>示例页面</title>
  <style>body { color: red }</style>
  <script>var x = "<div>不在正文</div>";</script>
</head>
<body>
  <!-- 注释 -->
  <h1>标题一</h1>
  <p>第一段，含 <a href="https://example.com/a">链接 A</a> 与 <b>加粗</b>。</p>
  <h2>标题二</h2>
  <ul><li>项目一</li><li>项目二</li></ul>
  <div>尾段<br/>换行内容</div>
</body>
</html>"#;
        let md = html_to_markdown(html);
        assert!(md.contains("# 标题一"), "{md}");
        assert!(md.contains("## 标题二"), "{md}");
        assert!(md.contains("[链接 A](https://example.com/a)"), "{md}");
        assert!(md.contains("- 项目一"), "{md}");
        assert!(md.contains("第一段，含"), "{md}");
        assert!(md.contains("加粗"), "{md}");
        // script / style / 注释 / title 不进正文
        assert!(!md.contains("var x"), "{md}");
        assert!(!md.contains("color: red"), "{md}");
        assert!(!md.contains("注释"), "{md}");
        assert!(!md.contains("示例页面"), "{md}");
        // 无残余标签
        assert!(!md.contains('<'), "{md}");
    }

    #[test]
    fn html_entities_decode_named_and_numeric() {
        assert_eq!(decode_html_entities("a&amp;b"), "a&b");
        assert_eq!(decode_html_entities("&lt;div&gt;"), "<div>");
        assert_eq!(decode_html_entities("5&nbsp;cm"), "5\u{00a0}cm");
        assert_eq!(decode_html_entities("&#39;quoted&#39;"), "'quoted'");
        assert_eq!(decode_html_entities("&#x4e2d;&#25991;"), "中文");
        // 非法实体原样保留
        assert_eq!(decode_html_entities("a & b"), "a & b");
        assert_eq!(decode_html_entities("&#999999999;"), "&#999999999;");
        // 控制字符实体被丢弃
        assert_eq!(decode_html_entities("a&#1;b"), "ab");
    }

    #[test]
    fn mime_gate_accepts_text_like_only() {
        for ct in [
            "text/html; charset=utf-8",
            "text/plain",
            "text/markdown",
            "application/json",
            "application/xml",
            "application/javascript",
            "application/ld+json",
            "image/svg+xml", // text/ 之外但 +xml 后缀
        ] {
            assert!(is_text_like_mime(ct), "{ct} 应放行");
        }
        for ct in ["image/png", "application/pdf", "application/octet-stream", "video/mp4"] {
            assert!(!is_text_like_mime(ct), "{ct} 应拒绝");
        }
        // 空按文本处理
        assert!(is_text_like_mime(""));
    }

    /* ---- 缓存 ---- */

    #[test]
    fn fetch_cache_respects_ttl_and_capacity() {
        let now = Instant::now();
        let key = "https://cache-test.example/".to_string();
        // 写入后命中
        cache_put_with(
            now,
            key.clone(),
            CacheEntry {
                final_url: key.clone(),
                content_type: "text/html".into(),
                body: "正文".into(),
                at: now,
            },
        );
        assert!(cache_get_with(now + Duration::from_secs(60), &key).is_some());
        // TTL 过期后不命中（并触发 retain 清理）
        assert!(cache_get_with(now + Duration::from_secs(CACHE_TTL_SECS + 1), &key).is_none());
        // 大容量淘汰：塞入超限字节后旧条目被挤出
        let big_key = "https://big.example/".to_string();
        cache_put_with(
            now,
            big_key.clone(),
            CacheEntry {
                final_url: big_key.clone(),
                content_type: "text/plain".into(),
                body: "x".repeat(60 * 1024 * 1024),
                at: now,
            },
        );
        let guard = cache_map().lock().unwrap();
        assert!(guard.len() <= 1, "超限后应淘汰至 1 条以内：{}", guard.len());
    }

    /* ---- 20KB 钳制 ---- */

    #[test]
    fn fetch_text_clamped_at_20kb() {
        let body = "字".repeat(30_000);
        let text = format_fetch_text(&body, "https://example.com/", "text/html", false, 90_000);
        assert!(text.len() > WEB_MODEL_BYTES - 200, "钳制前超限");
        assert!(text.contains("已截断"), "{:?}", &text[text.len() - 200..]);
        assert!(text.len() < WEB_MODEL_BYTES + 300, "钳制后应贴近上限：{}", text.len());
        // 中文多字节不产生切割符（is_char_boundary 回退）
        let clipped_head = &text[..WEB_MODEL_BYTES.min(text.len())];
        assert!(std::str::from_utf8(clipped_head.as_bytes()).is_ok());
    }

    /* ---- 配置解析 ---- */

    #[test]
    fn web_config_v2_defaults_off_and_migrates_legacy() {
        // 无记录：默认关闭
        assert!(!parse_web_config(None).enabled);
        // 旧结构（无 version）：即使 enabled=true 也迁移为关闭
        let legacy = parse_web_config(Some(
            r#"{ "enabled": true, "searchProvider": "bocha", "searchApiKey": "stale" }"#,
        ));
        assert!(!legacy.enabled);
        assert!(legacy.engines.is_empty());
        // v2 显式开启 + 引擎开关
        let v2 = parse_web_config(Some(
            r#"{ "version": 2, "enabled": true, "engines": { "baidu": false, "github": true } }"#,
        ));
        assert!(v2.enabled);
        assert_eq!(v2.engines.get("baidu"), Some(&false));
        assert_eq!(v2.engines.get("github"), Some(&true));
        // v2 缺 enabled：默认关闭；非法引擎值忽略
        let partial = parse_web_config(Some(
            r#"{ "version": 2, "engines": { "baidu": "on", "sogou": true } }"#,
        ));
        assert!(!partial.enabled);
        assert!(!partial.engines.contains_key("baidu"));
        assert_eq!(partial.engines.get("sogou"), Some(&true));
    }

    /* ---- 协议级端到端（--ignored 本机跑，A-01/A-02 惯例） ---- */

    #[test]
    #[ignore = "真实网络端到端：cargo test --lib web:: --ignored 抓取 example.com 验证提取 / 守卫 / 钳制全链路"]
    fn e2e_fetch_public_page_roundtrip() {
        let run = || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(fetch_tool(&json!({ "url": "http://example.com/" })))
        };
        // http 自动升级 https + 真实抓取 + MIME 放行 + 来源行
        // （页面文案可能变化，只断言稳定形状：来源行 + 内容类型 + 正文非空）
        let outcome = run();
        assert!(!outcome.is_error, "{}", outcome.model_text);
        assert!(outcome.model_text.contains("已抓取 https://example.com/"), "{}", outcome.model_text);
        assert!(outcome.model_text.contains("text/html"), "{}", outcome.model_text);
        let body_after_head = outcome
            .model_text
            .split("）：\n\n")
            .nth(1)
            .unwrap_or("")
            .trim()
            .to_string();
        assert!(!body_after_head.is_empty(), "正文不应为空：{}", outcome.model_text);
        // 缓存命中（同一 URL 第二次调用走进程内缓存）
        let cached = run();
        assert!(!cached.is_error, "{}", cached.model_text);
        assert!(cached.payload_extra.get("cached").and_then(Value::as_bool).unwrap_or(false));
        // SSRF 守卫在工具入口即拒绝（无网络请求）
        let blocked = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(fetch_tool(&json!({ "url": "http://127.0.0.1:8080/" })));
        assert!(blocked.is_error);
        assert!(blocked.model_text.contains("IP"), "{}", blocked.model_text);
    }
}
