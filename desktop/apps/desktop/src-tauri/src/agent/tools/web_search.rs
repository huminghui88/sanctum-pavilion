//! 原生多引擎搜索（A-29，对标 ZCode `WebSearch` 的工具契约与结果口径）。
//!
//! 为什么不是 provider-native：ZCode 的 `WebSearch` 依赖 Anthropic 兼容端点的
//! 服务端 `web_search`，而方寸阁用户可使用任意 OpenAI / Anthropic 兼容端点，
//! 不能假设供应商提供搜索。因此这里自建 client-side 引擎注册表：固定引擎 URL
//! 模板 + 抓公开结果页 HTML + 手工解析（无第三方 HTML 解析库，与 web_fetch 的
//! 正则管道同构）。
//!
//! 安全与边界：
//! - 请求目标的主机一律取自注册表里的 `&'static str` 基础地址；查询词只通过
//!   `.query()` / `.form()` 作为参数传入，不能改变 scheme / host / path。
//!   请求前另有 `validate_search_target`（注册表域名白名单 + 公网字面 IP 守卫）
//!   作第二道校验，重定向也只允许白名单域名的 https 地址。
//! - 结果 URL 只展示、不在这里抓取；需要正文时由 `web_fetch` 走完整 SSRF 守卫。
//! - 不做验证码规避：命中 captcha / 人机校验立即把该引擎记为失败；不自动重试。
//! - 并发上限 3、默认 3 个引擎、5 分钟缓存，控制对搜索引擎的请求压力。

use base64::engine::general_purpose::URL_SAFE;
use base64::Engine as _;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::{web, ToolOutcome};

/* ============ 常量 ============ */

/// 单引擎请求超时（技能脚本默认 10s；这里留 2s 余量）
pub const SEARCH_TIMEOUT_SECS: u64 = 12;
/// 每引擎结果条数默认值
pub const DEFAULT_LIMIT: usize = 8;
/// 每引擎结果条数上限（百度 rn=10 / Google num=10 的页大小）
pub const MAX_LIMIT: usize = 10;
/// 默认组合的引擎数
pub const DEFAULT_ENGINE_COUNT: usize = 3;
/// 模型显式指定引擎时的上限（技能建议单次 2–4 个）
pub const MAX_EXPLICIT_ENGINES: usize = 4;
/// 跨引擎合并后的结果上限
pub const MAX_TOTAL_RESULTS: usize = 30;
/// 搜索缓存 TTL（与 web_fetch 的 15 分钟 URL 缓存分开）
const CACHE_TTL_SECS: u64 = 5 * 60;
const CACHE_MAX_BYTES: usize = 5 * 1024 * 1024;
/// 同时请求的引擎数
const SEARCH_CONCURRENCY: usize = 3;
/// 查询词长度上限（防止构造超长 URL）
const MAX_QUERY_CHARS: usize = 400;
/// 重定向上限
const MAX_SEARCH_REDIRECTS: usize = 5;

const SEARCH_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/// 搜索请求允许的目标域名（严格白名单；重定向同样只允许这些域的 https 地址）。
/// 与 `ENGINES` 的 URL 模板一一对应；新增引擎时必须同步。
const SEARCH_ALLOWED_DOMAINS: &[&str] = &[
    "bing.com",
    "baidu.com",
    "so.com",
    "sogou.com",
    "sm.cn",
    "duckduckgo.com",
    "google.com",
    "google.com.hk",
    "ecosia.org",
    "yahoo.com",
    "startpage.com",
    "brave.com",
    "qwant.com",
    "wolframalpha.com",
    "github.com",
    "zhihu.com",
];

/* ============ 引擎注册表 ============ */

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineGroup {
    Cn,
    Global,
    Vertical,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Antibot {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    Direct,
    Intl,
}

/// 结果解析器种类（注册表按技能 v3.0.4 的 `_EXTRACTORS` 对应关系移植）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Extract {
    /// `<h2><a href>标题</a>`（必应）
    Bing,
    /// `<h3><a href>标题</a></h3>`（百度 / 360 / 搜狗 / Yahoo）
    H3,
    /// `class="result__a"` + `class="result__snippet"`（DuckDuckGo）
    Ddg,
    /// `<a href><h3>标题</h3></a>`（Google 基础版）
    Google,
    /// 只收 `mp.weixin.qq.com` 链接（微信搜索）
    Weixin,
    /// GitHub 仓库结果（三套新旧结构回退）
    Github,
    /// 全页锚点兜底
    Anchor,
    /// 不解析结果列表（WolframAlpha 计算型入口）
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FetchMode {
    Get,
    /// DuckDuckGo 走 POST 表单，失败回退 lite GET
    DdgPost,
}

pub struct EngineSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub group: EngineGroup,
    /// GET 搜索页模板（`{q}` 为查询占位；供输出链接与注册表校验）
    pub url: &'static str,
    fetch: FetchMode,
    extract: Extract,
    pub antibot: Antibot,
    pub access: Access,
    pub default_on: bool,
    pub note: &'static str,
}

/// 前端「联网」页的引擎目录（IPC `web_engines`）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfo {
    pub id: &'static str,
    pub name: &'static str,
    pub group: EngineGroup,
    pub note: &'static str,
    pub antibot: Antibot,
    pub access: Access,
    pub default_on: bool,
}

/// 16 个通用引擎（7 国内 + 9 国际）+ 4 个精选垂直站点（默认关闭）
pub static ENGINES: &[EngineSpec] = &[
    // ---- 国内（默认开） ----
    EngineSpec {
        id: "bing-cn",
        name: "必应中国",
        group: EngineGroup::Cn,
        url: "https://cn.bing.com/search?q={q}&ensearch=0",
        fetch: FetchMode::Get,
        extract: Extract::Bing,
        antibot: Antibot::Low,
        access: Access::Direct,
        default_on: true,
        note: "结果稳定，默认首选",
    },
    EngineSpec {
        id: "bing-int",
        name: "必应国际版",
        group: EngineGroup::Cn,
        url: "https://cn.bing.com/search?q={q}&ensearch=1",
        fetch: FetchMode::Get,
        extract: Extract::Bing,
        antibot: Antibot::Low,
        access: Access::Direct,
        default_on: true,
        note: "国内入口，英文 / 国际结果",
    },
    EngineSpec {
        id: "baidu",
        name: "百度",
        group: EngineGroup::Cn,
        url: "https://www.baidu.com/s?wd={q}&rn=10",
        fetch: FetchMode::Get,
        extract: Extract::H3,
        antibot: Antibot::High,
        access: Access::Direct,
        default_on: true,
        note: "中文通用，反爬较强",
    },
    EngineSpec {
        id: "so360",
        name: "360 搜索",
        group: EngineGroup::Cn,
        url: "https://www.so.com/s?q={q}",
        fetch: FetchMode::Get,
        extract: Extract::H3,
        antibot: Antibot::Medium,
        access: Access::Direct,
        default_on: true,
        note: "中文通用，可还原真实地址",
    },
    EngineSpec {
        id: "sogou",
        name: "搜狗",
        group: EngineGroup::Cn,
        url: "https://www.sogou.com/web?query={q}",
        fetch: FetchMode::Get,
        extract: Extract::H3,
        antibot: Antibot::Medium,
        access: Access::Direct,
        default_on: true,
        note: "中文通用，偶发验证码",
    },
    EngineSpec {
        id: "weixin",
        name: "微信搜索",
        group: EngineGroup::Cn,
        url: "https://weixin.sogou.com/weixin?type=2&query={q}",
        fetch: FetchMode::Get,
        extract: Extract::Weixin,
        antibot: Antibot::High,
        access: Access::Direct,
        default_on: true,
        note: "公众号文章，易触发验证码",
    },
    EngineSpec {
        id: "shenma",
        name: "神马搜索",
        group: EngineGroup::Cn,
        url: "https://m.sm.cn/s?q={q}",
        fetch: FetchMode::Get,
        extract: Extract::Anchor,
        antibot: Antibot::Medium,
        access: Access::Direct,
        default_on: true,
        note: "移动端中文结果",
    },
    // ---- 国际（默认开） ----
    EngineSpec {
        id: "duckduckgo",
        name: "DuckDuckGo",
        group: EngineGroup::Global,
        url: "https://html.duckduckgo.com/html/?q={q}",
        fetch: FetchMode::DdgPost,
        extract: Extract::Ddg,
        antibot: Antibot::Low,
        access: Access::Intl,
        default_on: true,
        note: "需国际网络，结果含摘要",
    },
    EngineSpec {
        id: "google",
        name: "Google",
        group: EngineGroup::Global,
        url: "https://www.google.com/search?q={q}&gbv=1&num=10",
        fetch: FetchMode::Get,
        extract: Extract::Google,
        antibot: Antibot::Medium,
        access: Access::Intl,
        default_on: true,
        note: "需国际网络",
    },
    EngineSpec {
        id: "google-hk",
        name: "Google 香港",
        group: EngineGroup::Global,
        url: "https://www.google.com.hk/search?q={q}&gbv=1&num=10",
        fetch: FetchMode::Get,
        extract: Extract::Google,
        antibot: Antibot::Medium,
        access: Access::Intl,
        default_on: true,
        note: "需国际网络，中文权重略高",
    },
    EngineSpec {
        id: "ecosia",
        name: "Ecosia",
        group: EngineGroup::Global,
        url: "https://www.ecosia.org/search?q={q}",
        fetch: FetchMode::Get,
        extract: Extract::Anchor,
        antibot: Antibot::Low,
        access: Access::Intl,
        default_on: true,
        note: "需国际网络，Bing 索引",
    },
    EngineSpec {
        id: "yahoo",
        name: "Yahoo",
        group: EngineGroup::Global,
        url: "https://search.yahoo.com/search?p={q}",
        fetch: FetchMode::Get,
        extract: Extract::H3,
        antibot: Antibot::Medium,
        access: Access::Intl,
        default_on: true,
        note: "需国际网络",
    },
    EngineSpec {
        id: "startpage",
        name: "Startpage",
        group: EngineGroup::Global,
        url: "https://www.startpage.com/sp/search?query={q}",
        fetch: FetchMode::Get,
        extract: Extract::Anchor,
        antibot: Antibot::High,
        access: Access::Intl,
        default_on: true,
        note: "需国际网络，常被拦截",
    },
    EngineSpec {
        id: "brave",
        name: "Brave",
        group: EngineGroup::Global,
        url: "https://search.brave.com/search?q={q}",
        fetch: FetchMode::Get,
        extract: Extract::Anchor,
        antibot: Antibot::High,
        access: Access::Intl,
        default_on: true,
        note: "需国际网络，成功率较低",
    },
    EngineSpec {
        id: "qwant",
        name: "Qwant",
        group: EngineGroup::Global,
        url: "https://www.qwant.com/?q={q}",
        fetch: FetchMode::Get,
        extract: Extract::Anchor,
        antibot: Antibot::High,
        access: Access::Intl,
        default_on: true,
        note: "需国际网络，成功率较低",
    },
    EngineSpec {
        id: "wolframalpha",
        name: "WolframAlpha",
        group: EngineGroup::Global,
        url: "https://www.wolframalpha.com/input?i={q}",
        fetch: FetchMode::Get,
        extract: Extract::None,
        antibot: Antibot::Medium,
        access: Access::Intl,
        default_on: true,
        note: "计算 / 知识入口，只给直达链接",
    },
    // ---- 精选垂直（默认关） ----
    EngineSpec {
        id: "github",
        name: "GitHub",
        group: EngineGroup::Vertical,
        url: "https://github.com/search?q={q}&type=repositories",
        fetch: FetchMode::Get,
        extract: Extract::Github,
        antibot: Antibot::Medium,
        access: Access::Intl,
        default_on: false,
        note: "开源仓库检索",
    },
    EngineSpec {
        id: "zhihu",
        name: "知乎",
        group: EngineGroup::Vertical,
        url: "https://www.zhihu.com/search?type=content&q={q}",
        fetch: FetchMode::Get,
        extract: Extract::Anchor,
        antibot: Antibot::High,
        access: Access::Direct,
        default_on: false,
        note: "反爬较强，建议用 site: 走通用引擎",
    },
    EngineSpec {
        id: "baiduxs",
        name: "百度学术",
        group: EngineGroup::Vertical,
        url: "https://xueshu.baidu.com/s?wd={q}",
        fetch: FetchMode::Get,
        extract: Extract::Anchor,
        antibot: Antibot::Low,
        access: Access::Direct,
        default_on: false,
        note: "中文学术检索",
    },
    EngineSpec {
        id: "scholar",
        name: "Google 学术",
        group: EngineGroup::Vertical,
        url: "https://scholar.google.com/scholar?q={q}",
        fetch: FetchMode::Get,
        extract: Extract::Anchor,
        antibot: Antibot::Medium,
        access: Access::Intl,
        default_on: false,
        note: "需国际网络，英文学术检索",
    },
];

/// 默认组合优先级（不足 3 个启用引擎时按此补齐）
const DEFAULT_PRIORITY: &[&str] = &[
    "bing-cn",
    "baidu",
    "duckduckgo",
    "bing-int",
    "google",
    "so360",
    "sogou",
    "ecosia",
    "yahoo",
    "shenma",
    "google-hk",
    "weixin",
    "startpage",
    "brave",
    "qwant",
    "wolframalpha",
    "github",
    "zhihu",
    "baiduxs",
    "scholar",
];

pub fn engine_catalog() -> Vec<EngineInfo> {
    ENGINES
        .iter()
        .map(|spec| EngineInfo {
            id: spec.id,
            name: spec.name,
            group: spec.group,
            note: spec.note,
            antibot: spec.antibot,
            access: spec.access,
            default_on: spec.default_on,
        })
        .collect()
}

pub fn engine_by_id(id: &str) -> Option<&'static EngineSpec> {
    ENGINES.iter().find(|spec| spec.id == id)
}

/// 引擎是否开启：显式配置优先，缺失回落注册表默认
pub fn engine_enabled(config: &web::WebConfig, spec: &EngineSpec) -> bool {
    config
        .engines
        .get(spec.id)
        .copied()
        .unwrap_or(spec.default_on)
}

pub fn enabled_engines(config: &web::WebConfig) -> Vec<&'static EngineSpec> {
    ENGINES
        .iter()
        .filter(|spec| engine_enabled(config, spec))
        .collect()
}

pub fn any_enabled(config: &web::WebConfig) -> bool {
    ENGINES.iter().any(|spec| engine_enabled(config, spec))
}

/// 默认组合：必应中国 → 百度 → DuckDuckGo，按开关过滤后按优先级补齐到 3 个
fn default_engines(config: &web::WebConfig) -> Vec<&'static EngineSpec> {
    let enabled = enabled_engines(config);
    let mut out: Vec<&'static EngineSpec> = Vec::new();
    for id in DEFAULT_PRIORITY {
        if out.len() >= DEFAULT_ENGINE_COUNT {
            break;
        }
        if let Some(spec) = enabled.iter().find(|spec| spec.id == *id) {
            if !out.iter().any(|item| item.id == spec.id) {
                out.push(*spec);
            }
        }
    }
    for spec in enabled {
        if out.len() >= DEFAULT_ENGINE_COUNT {
            break;
        }
        if !out.iter().any(|item| item.id == spec.id) {
            out.push(spec);
        }
    }
    out
}

/// 系统提示词用：已启用引擎 id / 名称 + 默认组合
pub fn prompt_note(config: &web::WebConfig) -> String {
    let enabled = enabled_engines(config);
    if enabled.is_empty() {
        return "搜索引擎：未启用任何引擎（web_search 不可用）。".to_string();
    }
    let list = enabled
        .iter()
        .map(|spec| format!("{}（{}）", spec.name, spec.id))
        .collect::<Vec<_>>()
        .join("、");
    let defaults = default_engines(config)
        .iter()
        .map(|spec| spec.name)
        .collect::<Vec<_>>()
        .join(" / ");
    format!(
        "搜索引擎（已启用）：{list}；web_search 省略 engines 时默认查 {defaults}（单次最多 {MAX_EXPLICIT_ENGINES} 个）。"
    )
}

/* ============ 目标校验（白名单 + 公网守卫） ============ */

fn host_matches_allowed(host: &str) -> bool {
    let host = host.to_lowercase();
    SEARCH_ALLOWED_DOMAINS
        .iter()
        .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

/// 搜索请求目标校验：只允许 https、注册表引擎域名、无凭据；复用 web_fetch 的
/// 公网字面 IP / localhost / 单标签主机守卫（对域名不做 DNS 预解析）。
/// 请求实际使用的 host 仍是注册表里的静态基础地址，这里作第二道白名单防线。
fn validate_search_target(raw: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(raw).map_err(|_| "搜索目标 URL 无法解析".to_string())?;
    if parsed.scheme() != "https" {
        return Err("搜索目标必须是 https 地址".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("搜索目标不支持带用户名 / 密码的 URL".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "搜索目标缺少主机名".to_string())?;
    if !host_matches_allowed(host) {
        return Err(format!("搜索目标主机不在白名单：{host}"));
    }
    // 公网守卫：拒绝 localhost / 私网与保留字面 IP（域名放行，不做 DNS 预解析）
    web::validate_url(raw)?;
    Ok(parsed)
}

/* ============ 参数解析 ============ */

struct SearchArgs {
    query: String,
    engines: Vec<String>,
    time: Option<String>,
    limit: usize,
}

fn parse_args(args: &Value) -> Result<SearchArgs, String> {
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "缺少必填参数 query".to_string())?
        .to_string();
    if query.chars().count() > MAX_QUERY_CHARS {
        return Err(format!("查询词过长（上限 {MAX_QUERY_CHARS} 字符）"));
    }
    let mut engines = Vec::new();
    if let Some(list) = args.get("engines").and_then(Value::as_array) {
        for item in list.iter().filter_map(Value::as_str) {
            let id = item.trim().to_lowercase();
            if !id.is_empty() && !engines.contains(&id) {
                engines.push(id);
            }
        }
    }
    engines.truncate(MAX_EXPLICIT_ENGINES);
    let time = match args.get("time").and_then(Value::as_str).map(str::trim) {
        None | Some("") => None,
        Some(code @ ("h" | "d" | "w" | "m" | "y")) => Some(code.to_string()),
        Some(other) => {
            return Err(format!(
                "不支持的 time 参数：{other}（可选 h / d / w / m / y）"
            ))
        }
    };
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|value| (value as usize).clamp(1, MAX_LIMIT))
        .unwrap_or(DEFAULT_LIMIT);
    Ok(SearchArgs {
        query,
        engines,
        time,
        limit,
    })
}

/* ============ URL 构造 / 编码 ============ */

/// 查询词编码：保留 `:` 与 `=`（`site:` / `filetype:` 等操作符），空格用 `%20`，
/// 其余按 UTF-8 字节百分号编码（与技能脚本 `quote(query, safe=":=")` 同构）。
/// 仅用于输出展示的搜索链接；实际请求走 `.query()`，由 reqwest 负责编码。
fn encode_query(query: &str) -> String {
    let mut out = String::with_capacity(query.len() * 3);
    for byte in query.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b':' | b'=' => {
                out.push(*byte as char)
            }
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// 展示用搜索页 URL（含时间过滤；仅 Google 系 / 搜狗 / DuckDuckGo 有稳定参数）
fn build_url(spec: &EngineSpec, query: &str, time: Option<&str>) -> String {
    let mut url = spec.url.replace("{q}", &encode_query(query));
    if let Some(code) = time {
        match spec.id {
            "google" | "google-hk" => url.push_str(&format!("&tbs=qdr:{code}")),
            "sogou" => {
                let tsn = match code {
                    "d" => Some("1"),
                    "w" => Some("2"),
                    "m" => Some("3"),
                    "y" => Some("4"),
                    _ => None,
                };
                if let Some(tsn) = tsn {
                    url.push_str(&format!("&tsn={tsn}"));
                }
            }
            "duckduckgo" => url.push_str(&format!("&df={code}")),
            _ => {}
        }
    }
    url
}

fn template_base(template: &'static str) -> &'static str {
    template
        .split_once('?')
        .map(|(base, _)| base)
        .unwrap_or(template)
}

/// 单个引擎的实际请求参数：基础地址来自注册表静态模板，查询词只作为查询参数。
/// 返回 `(静态 base, 参数列表)`，保证 host / path 不受查询词影响。
fn engine_request_parts(
    spec: &'static EngineSpec,
    query: &str,
    time: Option<&str>,
) -> (&'static str, Vec<(&'static str, String)>) {
    let base = template_base(spec.url);
    let mut params: Vec<(&'static str, String)> = Vec::new();
    if let Some((_, rest)) = spec.url.split_once('?') {
        for part in rest.split('&') {
            if part.is_empty() {
                continue;
            }
            let (key, value) = part.split_once('=').unwrap_or((part, ""));
            if value == "{q}" {
                params.push((key, query.to_string()));
            } else {
                params.push((key, value.to_string()));
            }
        }
    }
    if let Some(code) = time {
        match spec.id {
            "google" | "google-hk" => params.push(("tbs", format!("qdr:{code}"))),
            "sogou" => {
                let tsn = match code {
                    "d" => Some("1"),
                    "w" => Some("2"),
                    "m" => Some("3"),
                    "y" => Some("4"),
                    _ => None,
                };
                if let Some(tsn) = tsn {
                    params.push(("tsn", tsn.to_string()));
                }
            }
            "duckduckgo" => params.push(("df", code.to_string())),
            _ => {}
        }
    }
    (base, params)
}

/// 防御性断言：请求基础地址必须来自注册表（静态字符串）
fn assert_registered_base(base: &str) -> Result<(), String> {
    if ENGINES.iter().any(|spec| template_base(spec.url) == base) {
        Ok(())
    } else {
        Err("搜索基础地址不在注册表中".to_string())
    }
}

/* ============ 抓取 ============ */

fn search_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(SEARCH_USER_AGENT)
            // 重定向只允许白名单引擎域名（https）；跨域 / 内网 / 降级一律停止。
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= MAX_SEARCH_REDIRECTS {
                    attempt.stop()
                } else if validate_search_target(attempt.url().as_str()).is_ok() {
                    attempt.follow()
                } else {
                    attempt.stop()
                }
            }))
            .timeout(Duration::from_secs(SEARCH_TIMEOUT_SECS))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn http_error_text(status: reqwest::StatusCode) -> String {
    match status.as_u16() {
        401 | 403 | 418 => format!("HTTP {status}（被拒绝或需要人机校验）"),
        429 => "HTTP 429（引擎限流）".to_string(),
        503 => "HTTP 503（服务暂不可用）".to_string(),
        _ => format!("HTTP {status}"),
    }
}

fn request_error_text(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        format!("请求超时（{SEARCH_TIMEOUT_SECS}s）")
    } else if error.is_connect() {
        "无法连接（网络不可达或被拒绝）".to_string()
    } else {
        error.to_string()
    }
}

fn looks_like_captcha(page: &str) -> bool {
    let lower = page.to_lowercase();
    let hit = lower.contains("captcha")
        || lower.contains("/sorry/")
        || lower.contains("验证码")
        || lower.contains("人机校验");
    hit && lower.len() < 6_000
}

async fn read_search_response(response: reqwest::Response) -> Result<String, String> {
    let status = response.status();
    if !status.is_success() {
        return Err(http_error_text(status));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    if !web::is_text_like_mime(&content_type) {
        return Err("引擎返回了非文本内容".to_string());
    }
    let bytes = web::read_body_capped(response).await?;
    let text = web::decode_body(&bytes, &content_type);
    if looks_like_captcha(&text) {
        return Err("出现验证码 / 人机校验，已停止该引擎（不尝试规避）".to_string());
    }
    if text.trim().is_empty() {
        return Err("引擎返回空页面".to_string());
    }
    Ok(text)
}

fn with_headers(request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    request
        .header(
            reqwest::header::ACCEPT,
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        )
        .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9,en;q=0.8")
        .timeout(Duration::from_secs(SEARCH_TIMEOUT_SECS))
}

async fn fetch_duckduckgo(query: &str, time: Option<&str>) -> Result<String, String> {
    // POST 目标为编译期字面量；查询词只进表单字段
    validate_search_target("https://html.duckduckgo.com/html/")?;
    let mut form: Vec<(&str, &str)> = vec![("q", query)];
    if let Some(code) = time {
        form.push(("df", code));
    }
    let post = with_headers(search_client().post("https://html.duckduckgo.com/html/"))
        .header(reqwest::header::ORIGIN, "https://html.duckduckgo.com")
        .header(reqwest::header::REFERER, "https://html.duckduckgo.com/")
        .form(&form)
        .send()
        .await;
    if let Ok(response) = post {
        if response.status().is_success() {
            if let Ok(text) = read_search_response(response).await {
                return Ok(text);
            }
        }
    }
    // POST 失败回退 lite GET（技能同口径）；查询词只进查询参数
    validate_search_target("https://lite.duckduckgo.com/lite/")?;
    let mut params: Vec<(&str, String)> = vec![("q", query.to_string())];
    if let Some(code) = time {
        params.push(("df", code.to_string()));
    }
    let response = with_headers(search_client().get("https://lite.duckduckgo.com/lite/"))
        .query(&params)
        .send()
        .await
        .map_err(|error| request_error_text(&error))?;
    read_search_response(response).await
}

async fn fetch_engine_page(
    spec: &'static EngineSpec,
    query: &str,
    time: Option<&str>,
) -> Result<String, String> {
    if spec.fetch == FetchMode::DdgPost {
        return fetch_duckduckgo(query, time).await;
    }
    if spec.extract == Extract::None {
        return Err("该引擎只返回直达链接".to_string());
    }
    // 第二道校验：拼好的展示链接必须落在白名单域名
    validate_search_target(&build_url(spec, query, time))?;
    // 实际请求：host / path 来自注册表静态模板，查询词只作为 query 参数
    let (base, params) = engine_request_parts(spec, query, time);
    assert_registered_base(base)?;
    let response = with_headers(search_client().get(base))
        .query(&params)
        .send()
        .await
        .map_err(|error| request_error_text(&error))?;
    read_search_response(response).await
}

/* ============ HTML 解析 ============ */

#[derive(Debug, Clone)]
struct RawHit {
    title: String,
    url: String,
    snippet: String,
}

const NOISE_TITLES: &[&str] = &[
    "其他人还搜",
    "相关搜索",
    "进一步探索",
    "更多相关",
    "查看全部",
    "大家还在搜",
    "为您推荐",
];

const GENERIC_TITLES: &[&str] = &[
    "登录",
    "注册",
    "首页",
    "下一页",
    "上一页",
    "更多",
    "搜索",
    "帮助",
    "关于",
    "设置",
];

const TRACKER_HOSTS: &[&str] = &["e.so.com", "p.baidu.com", "pos.baidu.com", "e.baidu.com"];

const WRAPPER_PATHS: &[&str] = &["/link?", "/ck/a", "/url?", "/l/?", "/RU=", "/jump"];

const TRACKING_PARAMS: &[&str] = &[
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "fbclid",
    "gclid",
    "spm",
    "from",
    "isappinstalled",
    "ie",
    "f",
    "rsv_bp",
    "rsv_sug3",
    "oq",
];

fn compile(pattern: &str) -> Regex {
    Regex::new(pattern).expect("内置正则必须可编译")
}

fn strip_tags(raw: &str) -> String {
    static TAG: OnceLock<Regex> = OnceLock::new();
    let tag = TAG.get_or_init(|| compile(r"(?is)<[^>]+>"));
    tag.replace_all(raw, " ").to_string()
}

fn clean_text(raw: &str) -> String {
    let text = web::decode_html_entities(&strip_tags(raw));
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 标题清洗：去标签 / 实体 / 压缩空白，并去掉尾部的「— 站点域名」
fn clean_title(raw: &str) -> String {
    static TRAILING_DOMAIN: OnceLock<Regex> = OnceLock::new();
    let text = clean_text(raw);
    let re = TRAILING_DOMAIN.get_or_init(|| {
        compile(r"(?i)\s+[—–\-|]\s*(?:https?://)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#]\S*)?$")
    });
    re.replace(&text, "").trim().to_string()
}

fn attr_value(attrs: &str, name: &str) -> Option<String> {
    // 高频属性用静态正则（锚点兜底会对整页每个 <a> 调用，避免反复编译）
    static HREF: OnceLock<Regex> = OnceLock::new();
    static DATA_MDURL: OnceLock<Regex> = OnceLock::new();
    let re = match name {
        "href" => HREF.get_or_init(|| compile(r#"(?is)\bhref\s*=\s*"([^"]+)""#)),
        "data-mdurl" => DATA_MDURL.get_or_init(|| compile(r#"(?is)\bdata-mdurl\s*=\s*"([^"]+)""#)),
        _ => return None,
    };
    re.captures(attrs)
        .map(|cap| web::decode_html_entities(&cap[1]))
}

fn host_of(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(|host| host.to_lowercase()))
        .map(|host| host.strip_prefix("www.").unwrap_or(&host).to_string())
        .unwrap_or_default()
}

fn resolve_url(spec: &EngineSpec, href: &str) -> Option<String> {
    let href = web::decode_html_entities(href.trim());
    if href.is_empty() {
        return None;
    }
    let absolute = if href.starts_with("//") {
        format!("https:{href}")
    } else if href.starts_with("http://") || href.starts_with("https://") {
        href
    } else {
        let base = spec.url.replace("{q}", "q");
        reqwest::Url::parse(&base)
            .ok()?
            .join(&href)
            .ok()?
            .to_string()
    };
    let parsed = reqwest::Url::parse(&absolute).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    Some(absolute)
}

fn percent_decode(input: &str) -> String {
    let raw = input.as_bytes();
    let mut out = Vec::with_capacity(raw.len());
    let mut index = 0;
    while index < raw.len() {
        if raw[index] == b'%' && index + 2 < raw.len() {
            let hi = (raw[index + 1] as char).to_digit(16);
            let lo = (raw[index + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                index += 3;
                continue;
            }
        }
        out.push(raw[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_param(url: &str, key: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    parsed
        .query_pairs()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.into_owned())
}

fn unwrap_ddg(url: &str) -> String {
    if host_of(url).ends_with("duckduckgo.com") {
        if let Some(target) = query_param(url, "uddg") {
            return target;
        }
    }
    url.to_string()
}

fn unwrap_bing(url: &str) -> String {
    if !host_of(url).ends_with("bing.com") {
        return url.to_string();
    }
    let Some(raw) = query_param(url, "u") else {
        return url.to_string();
    };
    let Some(encoded) = raw.strip_prefix("a1") else {
        return url.to_string();
    };
    let padded = format!("{encoded}{}", "=".repeat((4 - encoded.len() % 4) % 4));
    match URL_SAFE.decode(padded) {
        Ok(bytes) => String::from_utf8(bytes).unwrap_or_else(|_| url.to_string()),
        Err(_) => url.to_string(),
    }
}

fn unwrap_google(url: &str) -> String {
    let host = host_of(url);
    if host == "google.com"
        || host == "google.com.hk"
        || host.ends_with(".google.com")
        || host.ends_with(".google.com.hk")
    {
        if let Some(target) = query_param(url, "q") {
            if target.starts_with("http://") || target.starts_with("https://") {
                return target;
            }
        }
    }
    url.to_string()
}

fn unwrap_yahoo(url: &str) -> String {
    if !host_of(url).contains("search.yahoo.com") {
        return url.to_string();
    }
    if let Some(start) = url.find("/RU=") {
        let rest = &url[start + 4..];
        let target = rest.split('/').next().unwrap_or(rest);
        return percent_decode(target);
    }
    url.to_string()
}

fn unwrap_url(url: &str) -> String {
    let url = unwrap_ddg(url);
    let url = unwrap_bing(&url);
    let url = unwrap_google(&url);
    let url = unwrap_yahoo(&url);
    web::decode_html_entities(&url)
}

/// 结果链接过滤：协议 / 标题长度 / 噪声 / 追踪主机 / 引擎站内导航
fn is_result_link(title: &str, url: &str, spec: &EngineSpec) -> bool {
    if title.chars().count() < 6 || url.trim().is_empty() {
        return false;
    }
    let lower = url.to_lowercase();
    if lower.starts_with("javascript:") || lower.starts_with('#') || lower.starts_with("mailto:") {
        return false;
    }
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let host = parsed.host_str().unwrap_or("").to_lowercase();
    if TRACKER_HOSTS.iter().any(|tracker| host == *tracker) {
        return false;
    }
    if NOISE_TITLES.iter().any(|noise| title.contains(noise)) {
        return false;
    }
    if GENERIC_TITLES.iter().any(|generic| title == *generic) {
        return false;
    }
    // 垂直站点（GitHub / 知乎 / 学术）的结果本来就在站内，不做站内导航过滤
    if spec.group == EngineGroup::Vertical {
        return true;
    }
    let engine_host = reqwest::Url::parse(&spec.url.replace("{q}", "q"))
        .ok()
        .and_then(|base| base.host_str().map(|host| host.to_lowercase()))
        .unwrap_or_default();
    if !engine_host.is_empty() {
        let internal = host == engine_host || host.ends_with(&format!(".{engine_host}"));
        let wrapper = WRAPPER_PATHS
            .iter()
            .any(|path| parsed.path().contains(path))
            || lower.contains("baidu.com/link?url=")
            || lower.contains("bing.com/ck/a");
        if internal && !wrapper {
            return false;
        }
    }
    true
}

fn push_hit(
    out: &mut Vec<RawHit>,
    spec: &EngineSpec,
    href: &str,
    title_html: &str,
    snippet: &str,
    limit: usize,
) {
    if out.len() >= limit {
        return;
    }
    let Some(url) = resolve_url(spec, href) else {
        return;
    };
    let url = unwrap_url(&url);
    let title = clean_title(title_html);
    if !is_result_link(&title, &url, spec) {
        return;
    }
    let snippet = clean_text(snippet);
    if out.iter().any(|hit| hit.url == url) {
        return;
    }
    out.push(RawHit {
        title,
        url,
        snippet,
    });
}

fn extract_bing(html: &str, spec: &EngineSpec, limit: usize) -> Vec<RawHit> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| compile(r"(?is)<h2[^>]*>\s*<a\b([^>]*)>(.*?)</a>"));
    let mut out = Vec::new();
    for cap in re.captures_iter(html) {
        if out.len() >= limit {
            break;
        }
        if let Some(href) = attr_value(&cap[1], "href") {
            push_hit(&mut out, spec, &href, &cap[2], "", limit);
        }
    }
    out
}

fn extract_h3(html: &str, spec: &EngineSpec, limit: usize) -> Vec<RawHit> {
    static BLOCK: OnceLock<Regex> = OnceLock::new();
    static ANCHOR: OnceLock<Regex> = OnceLock::new();
    let block = BLOCK.get_or_init(|| compile(r"(?is)<h3[^>]*>(.*?)</h3>"));
    let anchor = ANCHOR.get_or_init(|| compile(r"(?is)<a\b([^>]*)>(.*?)</a>"));
    let mut out = Vec::new();
    for caps in block.captures_iter(html) {
        if out.len() >= limit {
            break;
        }
        let Some(link) = anchor.captures(&caps[1]) else {
            continue;
        };
        let attrs = &link[1];
        // 360 优先 data-mdurl（真实地址），其余引擎用 href
        let href = attr_value(attrs, "data-mdurl")
            .filter(|value| value.starts_with("http"))
            .or_else(|| attr_value(attrs, "href"));
        if let Some(href) = href {
            push_hit(&mut out, spec, &href, &link[2], "", limit);
        }
    }
    out
}

fn extract_ddg(html: &str, spec: &EngineSpec, limit: usize) -> Vec<RawHit> {
    static ANCHOR: OnceLock<Regex> = OnceLock::new();
    static SNIPPET: OnceLock<Regex> = OnceLock::new();
    let anchor = ANCHOR.get_or_init(|| compile(r"(?is)<a\b([^>]*)>(.*?)</a>"));
    // 摘要按出现顺序与链接一一对应（先配对再过滤，避免过滤后错位）
    let snippet = SNIPPET
        .get_or_init(|| compile(r"(?is)<(?:a|div)\b([^>]*result__snippet[^>]*)>(.*?)</(?:a|div)>"));
    let mut links: Vec<(String, String)> = Vec::new();
    for cap in anchor.captures_iter(html) {
        if cap[1].contains("result__a") {
            if let Some(href) = attr_value(&cap[1], "href") {
                links.push((href, cap[2].to_string()));
            }
        }
    }
    let snippets: Vec<String> = snippet
        .captures_iter(html)
        .map(|cap| cap[2].to_string())
        .collect();
    let mut out = Vec::new();
    for (index, (href, title)) in links.iter().enumerate() {
        if out.len() >= limit {
            break;
        }
        let snippet_text = snippets.get(index).map(String::as_str).unwrap_or("");
        push_hit(&mut out, spec, href, title, snippet_text, limit);
    }
    out
}

fn extract_google(html: &str, spec: &EngineSpec, limit: usize) -> Vec<RawHit> {
    static ANCHOR: OnceLock<Regex> = OnceLock::new();
    static H3: OnceLock<Regex> = OnceLock::new();
    let anchor = ANCHOR.get_or_init(|| compile(r"(?is)<a\b([^>]*)>(.*?)</a>"));
    let h3 = H3.get_or_init(|| compile(r"(?is)<h3[^>]*>(.*?)</h3>"));
    let mut out = Vec::new();
    for cap in anchor.captures_iter(html) {
        if out.len() >= limit {
            break;
        }
        // 只收「锚点内部包含 h3」的链接（基础版结果结构）
        let Some(title) = h3.captures(&cap[2]) else {
            continue;
        };
        if let Some(href) = attr_value(&cap[1], "href") {
            push_hit(&mut out, spec, &href, &title[1], "", limit);
        }
    }
    out
}

fn extract_weixin(html: &str, spec: &EngineSpec, limit: usize) -> Vec<RawHit> {
    static ANCHOR: OnceLock<Regex> = OnceLock::new();
    let anchor = ANCHOR.get_or_init(|| compile(r"(?is)<a\b([^>]*)>(.*?)</a>"));
    let mut out = Vec::new();
    for cap in anchor.captures_iter(html) {
        if out.len() >= limit {
            break;
        }
        let Some(href) = attr_value(&cap[1], "href") else {
            continue;
        };
        if !href.contains("mp.weixin.qq.com/") {
            continue;
        }
        push_hit(&mut out, spec, &href, &cap[2], "", limit);
    }
    out
}

fn extract_github(html: &str, spec: &EngineSpec, limit: usize) -> Vec<RawHit> {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| {
        vec![
            compile(r#"(?is)class="search-title[^"]*"[^>]*>\s*<a\b([^>]*)>(.*?)</a>"#),
            compile(r#"(?is)<a\b([^>]*data-testid="results-list-item-title"[^>]*)>(.*?)</a>"#),
            compile(r#"(?is)<a\b([^>]*class="v-align-middle"[^>]*)>(.*?)</a>"#),
        ]
    });
    for pattern in patterns {
        let mut out = Vec::new();
        for cap in pattern.captures_iter(html) {
            if out.len() >= limit {
                break;
            }
            let Some(href) = attr_value(&cap[1], "href") else {
                continue;
            };
            let absolute = if href.starts_with("http") {
                href.clone()
            } else if href.starts_with('/') {
                format!("https://github.com{href}")
            } else {
                format!("https://github.com/{href}")
            };
            let Ok(parsed) = reqwest::Url::parse(&absolute) else {
                continue;
            };
            if parsed
                .host_str()
                .map(|host| host != "github.com")
                .unwrap_or(true)
            {
                continue;
            }
            if parsed.path().trim_matches('/').split('/').count() < 2 {
                continue;
            }
            push_hit(&mut out, spec, &href, &cap[2], "", limit);
        }
        if !out.is_empty() {
            return out;
        }
    }
    Vec::new()
}

fn extract_anchor(html: &str, spec: &EngineSpec, limit: usize) -> Vec<RawHit> {
    static ANCHOR: OnceLock<Regex> = OnceLock::new();
    let anchor = ANCHOR.get_or_init(|| compile(r"(?is)<a\b([^>]*)>(.*?)</a>"));
    let mut out = Vec::new();
    for cap in anchor.captures_iter(html) {
        if out.len() >= limit {
            break;
        }
        let Some(href) = attr_value(&cap[1], "href") else {
            continue;
        };
        push_hit(&mut out, spec, &href, &cap[2], "", limit);
    }
    out
}

fn parse_engine(html: &str, spec: &EngineSpec, limit: usize) -> Vec<RawHit> {
    match spec.extract {
        Extract::Bing => extract_bing(html, spec, limit),
        Extract::H3 => extract_h3(html, spec, limit),
        Extract::Ddg => extract_ddg(html, spec, limit),
        Extract::Google => extract_google(html, spec, limit),
        Extract::Weixin => extract_weixin(html, spec, limit),
        Extract::Github => extract_github(html, spec, limit),
        Extract::Anchor => extract_anchor(html, spec, limit),
        Extract::None => Vec::new(),
    }
}

/* ============ 规范化与合并 ============ */

fn normalize_url(raw: &str) -> Option<String> {
    let mut url = reqwest::Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    url.set_fragment(None);
    let host = url.host_str()?.to_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host).to_string();
    url.set_host(Some(&host)).ok()?;
    let mut pairs: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| !TRACKING_PARAMS.contains(&key.to_lowercase().as_str()))
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    url.set_query(None);
    if !pairs.is_empty() {
        pairs.sort_by(|left, right| left.0.cmp(&right.0));
        let mut query = url.query_pairs_mut();
        for (key, value) in pairs {
            query.append_pair(&key, &value);
        }
    }
    let path = url.path().trim_end_matches('/').to_string();
    url.set_path(if path.is_empty() { "/" } else { path.as_str() });
    Some(url.to_string())
}

#[derive(Debug, Clone)]
struct MergedHit {
    title: String,
    url: String,
    engines: Vec<&'static str>,
    best_rank: usize,
    snippet: String,
}

fn merge_results(results: &[(&'static EngineSpec, Vec<RawHit>)]) -> Vec<MergedHit> {
    let mut by_url: HashMap<String, MergedHit> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for (spec, hits) in results {
        for (rank, hit) in hits.iter().enumerate() {
            let Some(key) = normalize_url(&hit.url) else {
                continue;
            };
            if let Some(existing) = by_url.get_mut(&key) {
                if !existing.engines.iter().any(|id| *id == spec.id) {
                    existing.engines.push(spec.id);
                }
                existing.best_rank = existing.best_rank.min(rank + 1);
                if existing.snippet.is_empty() && !hit.snippet.is_empty() {
                    existing.snippet = hit.snippet.clone();
                }
            } else {
                by_url.insert(
                    key.clone(),
                    MergedHit {
                        title: hit.title.clone(),
                        // 输出使用规范化 URL（去 tracking / fragment / 尾斜杠），
                        // 与跨引擎去重键一致
                        url: key.clone(),
                        engines: vec![spec.id],
                        best_rank: rank + 1,
                        snippet: hit.snippet.clone(),
                    },
                );
                order.push(key);
            }
        }
    }
    let mut merged: Vec<MergedHit> = order
        .into_iter()
        .filter_map(|key| by_url.remove(&key))
        .collect();
    // 多引擎命中优先，其次引擎内排名（稳定排序保留首次出现顺序）
    merged.sort_by(|left, right| {
        right
            .engines
            .len()
            .cmp(&left.engines.len())
            .then(left.best_rank.cmp(&right.best_rank))
    });
    merged.truncate(MAX_TOTAL_RESULTS);
    merged
}

/* ============ 并发执行 ============ */

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EngineStatus {
    Ok,
    Failed,
    Skipped,
}

struct EngineOutcome {
    spec: &'static EngineSpec,
    status: EngineStatus,
    hits: Vec<RawHit>,
    error: Option<String>,
    elapsed_ms: u128,
}

async fn search_one(
    spec: &'static EngineSpec,
    query: &str,
    time: Option<&str>,
    limit: usize,
) -> EngineOutcome {
    let started = Instant::now();
    if spec.extract == Extract::None {
        return EngineOutcome {
            spec,
            status: EngineStatus::Skipped,
            hits: Vec::new(),
            error: None,
            elapsed_ms: started.elapsed().as_millis(),
        };
    }
    let page = match fetch_engine_page(spec, query, time).await {
        Ok(page) => page,
        Err(error) => {
            return EngineOutcome {
                spec,
                status: EngineStatus::Failed,
                hits: Vec::new(),
                error: Some(error),
                elapsed_ms: started.elapsed().as_millis(),
            }
        }
    };
    let hits = parse_engine(&page, spec, limit);
    if hits.is_empty() {
        return EngineOutcome {
            spec,
            status: EngineStatus::Failed,
            hits,
            error: Some("页面已返回但未解析到结果（结构变化或地区重定向）".to_string()),
            elapsed_ms: started.elapsed().as_millis(),
        };
    }
    EngineOutcome {
        spec,
        status: EngineStatus::Ok,
        hits,
        error: None,
        elapsed_ms: started.elapsed().as_millis(),
    }
}

async fn run_engines(
    selected: Vec<&'static EngineSpec>,
    query: &str,
    time: Option<&str>,
    limit: usize,
) -> Vec<EngineOutcome> {
    // 组内并发（最多 SEARCH_CONCURRENCY 个），任务持有 owned 查询词、
    // spec 为 'static 注册表引用，避免跨任务借用。
    let mut outcomes = Vec::new();
    for chunk in selected.chunks(SEARCH_CONCURRENCY) {
        let mut tasks = tokio::task::JoinSet::new();
        for &spec in chunk {
            let query = query.to_string();
            let time = time.map(str::to_string);
            tasks.spawn(async move { search_one(spec, &query, time.as_deref(), limit).await });
        }
        while let Some(result) = tasks.join_next().await {
            match result {
                Ok(outcome) => outcomes.push(outcome),
                Err(_) => {
                    // 任务 panic（工具实现缺陷）不应拖垮整轮；该引擎结果缺失，
                    // 最终按「未返回结果」呈现。spec 已随任务移动，无法在此补名。
                }
            }
        }
    }
    outcomes
}

/* ============ 结果格式化 ============ */

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        format!("{}…", text.chars().take(max).collect::<String>())
    }
}

fn format_search_text(
    query: &str,
    selected: &[&'static EngineSpec],
    outcomes: &[EngineOutcome],
    merged: &[MergedHit],
    time: Option<&str>,
    cached: bool,
    notes: &[String],
) -> String {
    let ok_count = outcomes
        .iter()
        .filter(|outcome| outcome.status == EngineStatus::Ok)
        .count();
    let attempted = outcomes
        .iter()
        .filter(|outcome| outcome.status != EngineStatus::Skipped)
        .count();
    let names = selected
        .iter()
        .map(|spec| spec.name)
        .collect::<Vec<_>>()
        .join("、");
    let mut text = format!(
        "搜索「{query}」：{ok_count}/{attempted} 个引擎返回结果（{names}）{}{}\n",
        if cached { "，缓存命中" } else { "" },
        if time.is_some() {
            "；时间过滤仅对 Google 系 / 搜狗 / DuckDuckGo 生效"
        } else {
            ""
        }
    );
    if merged.is_empty() {
        text.push_str("\n未解析到去重后的结果。\n");
    } else {
        for (index, hit) in merged.iter().enumerate() {
            let host = host_of(&hit.url);
            text.push_str(&format!(
                "\n{}. {} — {}\n   {}\n",
                index + 1,
                hit.title,
                host,
                hit.url
            ));
            let engine_names = hit
                .engines
                .iter()
                .filter_map(|id| engine_by_id(id).map(|spec| spec.name))
                .collect::<Vec<_>>()
                .join("、");
            text.push_str(&format!(
                "   来源：{engine_names}（引擎内排名 {best_rank}）\n",
                best_rank = hit.best_rank
            ));
            if !hit.snippet.is_empty() {
                text.push_str(&format!("   摘要：{}\n", truncate_chars(&hit.snippet, 200)));
            }
        }
    }
    let failed: Vec<&EngineOutcome> = outcomes
        .iter()
        .filter(|outcome| outcome.status == EngineStatus::Failed)
        .collect();
    if !failed.is_empty() {
        text.push_str("\n未返回结果：\n");
        for outcome in failed {
            text.push_str(&format!(
                "- {}：{}（{} ms）\n",
                outcome.spec.name,
                outcome.error.as_deref().unwrap_or("未知错误"),
                outcome.elapsed_ms
            ));
        }
    }
    let skipped: Vec<&EngineOutcome> = outcomes
        .iter()
        .filter(|outcome| outcome.status == EngineStatus::Skipped)
        .collect();
    if !skipped.is_empty() {
        text.push_str("\n直达入口（不解析结果列表）：\n");
        for outcome in skipped {
            text.push_str(&format!(
                "- {}：{}\n",
                outcome.spec.name,
                build_url(outcome.spec, query, time)
            ));
        }
    }
    text.push_str("\n搜索页链接：\n");
    for spec in selected {
        text.push_str(&format!(
            "- {}：{}\n",
            spec.name,
            build_url(spec, query, time)
        ));
    }
    text.push_str(
        "\n引用这些结果时必须用 Markdown 链接标注来源 URL；需要正文时用 web_fetch 打开具体结果页。",
    );
    if !notes.is_empty() {
        text.push_str(&format!("\n\n引擎选择说明：{}", notes.join("；")));
    }
    // 单工具单一输出上限：与 web_fetch 共用 20KB 字符边界钳制
    web::clamp_model_text(
        text,
        "搜索结果超过 20KB 已截断；请缩小查询范围或指定更少的引擎",
    )
}

/* ============ 搜索缓存 ============ */

struct SearchCacheEntry {
    text: String,
    payload: Value,
    at: Instant,
}

static SEARCH_CACHE: OnceLock<Mutex<HashMap<String, SearchCacheEntry>>> = OnceLock::new();

fn cache_map() -> &'static Mutex<HashMap<String, SearchCacheEntry>> {
    SEARCH_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get(now: Instant, key: &str) -> Option<(String, Value)> {
    let mut guard = cache_map().lock().ok()?;
    guard.retain(|_, entry| now.duration_since(entry.at).as_secs() < CACHE_TTL_SECS);
    guard
        .get(key)
        .map(|entry| (entry.text.clone(), entry.payload.clone()))
}

fn cache_put(now: Instant, key: String, text: String, payload: Value) {
    let Ok(mut guard) = cache_map().lock() else {
        return;
    };
    guard.retain(|_, entry| now.duration_since(entry.at).as_secs() < CACHE_TTL_SECS);
    guard.insert(
        key,
        SearchCacheEntry {
            text,
            payload,
            at: now,
        },
    );
    let mut total: usize = guard.values().map(|entry| entry.text.len()).sum();
    while total > CACHE_MAX_BYTES && !guard.is_empty() {
        let Some(oldest) = guard
            .iter()
            .min_by_key(|(_, entry)| entry.at)
            .map(|(key, _)| key.clone())
        else {
            break;
        };
        if let Some(removed) = guard.remove(&oldest) {
            total = total.saturating_sub(removed.text.len());
        }
    }
}

/* ============ 工具入口 ============ */

/// 步骤卡标题用的查询摘要
pub fn short_query(query: &str, max: usize) -> String {
    let cleaned = query.trim().replace(['\n', '\r', '\t'], " ");
    if cleaned.chars().count() <= max {
        cleaned
    } else {
        format!("{}…", cleaned.chars().take(max).collect::<String>())
    }
}

fn resolve_engines(
    config: &web::WebConfig,
    requested: &[String],
    notes: &mut Vec<String>,
) -> Vec<&'static EngineSpec> {
    if requested.is_empty() {
        return default_engines(config);
    }
    let mut selected: Vec<&'static EngineSpec> = Vec::new();
    for id in requested {
        match engine_by_id(id) {
            None => notes.push(format!("未识别的引擎 id：{id}")),
            Some(spec) if !engine_enabled(config, spec) => {
                notes.push(format!("引擎「{}」已关闭，已跳过", spec.name))
            }
            Some(spec) if selected.iter().any(|item| item.id == spec.id) => {}
            Some(spec) => {
                if selected.len() >= MAX_EXPLICIT_ENGINES {
                    notes.push(format!(
                        "单次最多 {MAX_EXPLICIT_ENGINES} 个引擎，已忽略「{}」",
                        spec.name
                    ));
                } else {
                    selected.push(spec);
                }
            }
        }
    }
    selected
}

pub async fn search_tool(config: &web::WebConfig, args: &Value) -> ToolOutcome {
    let parsed = match parse_args(args) {
        Ok(parsed) => parsed,
        Err(error) => return ToolOutcome::error(error),
    };
    let mut notes = Vec::new();
    let selected = resolve_engines(config, &parsed.engines, &mut notes);
    if selected.is_empty() {
        let available = enabled_engines(config)
            .iter()
            .map(|spec| format!("{}（{}）", spec.name, spec.id))
            .collect::<Vec<_>>()
            .join("、");
        let available = if available.is_empty() {
            "（没有已启用的引擎，请先在 设置 → 联网 中开启）".to_string()
        } else {
            available
        };
        return ToolOutcome::error(format!("没有可用的搜索引擎。可用引擎：{available}"));
    }

    let engine_ids: Vec<String> = selected.iter().map(|spec| spec.id.to_string()).collect();
    let mut sorted_ids = engine_ids.clone();
    sorted_ids.sort();
    let cache_key = format!(
        "{}|{}|{}|{}",
        parsed.query,
        sorted_ids.join(","),
        parsed.time.as_deref().unwrap_or("-"),
        parsed.limit
    );
    if let Some((text, mut payload)) = cache_get(Instant::now(), &cache_key) {
        // 命中标记按本次调用重写（缓存条目里存的是写入时的 false）
        payload["cached"] = json!(true);
        return ToolOutcome::simple(text).with_payload(payload);
    }

    let outcomes = run_engines(
        selected.clone(),
        &parsed.query,
        parsed.time.as_deref(),
        parsed.limit,
    )
    .await;
    let parsed_results: Vec<(&'static EngineSpec, Vec<RawHit>)> = outcomes
        .iter()
        .filter(|outcome| outcome.status == EngineStatus::Ok)
        .map(|outcome| (outcome.spec, outcome.hits.clone()))
        .collect();
    let merged = merge_results(&parsed_results);
    let text = format_search_text(
        &parsed.query,
        &selected,
        &outcomes,
        &merged,
        parsed.time.as_deref(),
        false,
        &notes,
    );
    let failed = outcomes
        .iter()
        .filter(|outcome| outcome.status == EngineStatus::Failed)
        .count();
    let payload = json!({
        "query": parsed.query,
        "engines": engine_ids,
        "results": merged.len(),
        "failed": failed,
        "cached": false,
    });
    cache_put(Instant::now(), cache_key, text.clone(), payload.clone());
    let attempted = outcomes
        .iter()
        .filter(|outcome| outcome.status != EngineStatus::Skipped)
        .count();
    if attempted > 0 && failed == attempted && merged.is_empty() {
        ToolOutcome::error(text).with_payload(payload)
    } else {
        ToolOutcome::simple(text).with_payload(payload)
    }
}

/* ============ 单测 ============ */

#[cfg(test)]
mod tests {
    use super::*;

    fn config(enabled: bool, engines: &[(&str, bool)]) -> web::WebConfig {
        web::WebConfig {
            enabled,
            engines: engines
                .iter()
                .map(|(id, on)| (id.to_string(), *on))
                .collect(),
        }
    }

    fn spec(id: &str) -> &'static EngineSpec {
        engine_by_id(id).unwrap()
    }

    #[test]
    fn search_tool_future_is_send() {
        // Tauri 的 async 命令要求整条 future 可跨线程调度；这里锚定搜索 future
        // 不持有非 Send 的锁守卫 / 借用（A-24 同一纪律）。
        fn assert_send<T: Send>(_: T) {}
        let config = config(true, &[]);
        let args = json!({ "query": "x" });
        assert_send(search_tool(&config, &args));
    }

    #[test]
    fn catalog_has_20_engines_with_expected_groups_and_defaults() {
        assert_eq!(ENGINES.len(), 20);
        let cn = ENGINES
            .iter()
            .filter(|spec| spec.group == EngineGroup::Cn)
            .count();
        let global = ENGINES
            .iter()
            .filter(|spec| spec.group == EngineGroup::Global)
            .count();
        let vertical = ENGINES
            .iter()
            .filter(|spec| spec.group == EngineGroup::Vertical)
            .count();
        assert_eq!((cn, global, vertical), (7, 9, 4));
        for spec in ENGINES {
            assert_eq!(
                spec.default_on,
                spec.group != EngineGroup::Vertical,
                "{} 的默认值不符合约定",
                spec.id
            );
        }
        let mut ids = std::collections::HashSet::new();
        for spec in ENGINES {
            assert!(ids.insert(spec.id), "重复 id：{}", spec.id);
        }
        assert_eq!(engine_catalog().len(), 20);
    }

    #[test]
    fn catalog_serializes_for_ipc_contract() {
        let value = serde_json::to_value(engine_catalog()).unwrap();
        let first = &value[0];
        assert_eq!(first["id"], "bing-cn");
        assert_eq!(first["group"], "cn");
        assert_eq!(first["antibot"], "low");
        assert_eq!(first["access"], "direct");
        assert_eq!(first["defaultOn"], true);
        assert!(first.get("note").is_some());
        // 垂直站点默认关闭（前端据此渲染初始开关）
        let vertical = value
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "github")
            .unwrap();
        assert_eq!(vertical["group"], "vertical");
        assert_eq!(vertical["defaultOn"], false);
    }

    #[test]
    fn search_targets_are_allowlisted_and_public() {
        assert!(validate_search_target("https://cn.bing.com/search?q=x").is_ok());
        assert!(validate_search_target("https://www.google.com/search?q=x").is_ok());
        assert!(validate_search_target("https://scholar.google.com/scholar?q=x").is_ok());
        assert!(validate_search_target("https://evil.example.com/").is_err());
        assert!(validate_search_target("https://127.0.0.1/").is_err());
        assert!(validate_search_target("http://cn.bing.com/search?q=x").is_err());
        // 子域名白名单（consent.google.com 等地区跳转）
        assert!(validate_search_target("https://consent.google.com/ml?continue=x").is_ok());
        assert!(host_matches_allowed("cn.bing.com"));
        assert!(!host_matches_allowed("bing.com.evil.example"));
    }

    #[test]
    fn request_parts_keep_host_static_and_query_parametric() {
        let (base, params) =
            engine_request_parts(spec("bing-cn"), "site:example.com 中文", Some("w"));
        assert_eq!(base, "https://cn.bing.com/search");
        assert!(params
            .iter()
            .any(|(key, value)| *key == "q" && value == "site:example.com 中文"));
        assert!(params
            .iter()
            .any(|(key, value)| *key == "ensearch" && value == "0"));
        // 所有注册表 base 都是静态 https 域名
        for engine in ENGINES {
            let base = template_base(engine.url);
            assert!(base.starts_with("https://"), "{base}");
            assert!(assert_registered_base(base).is_ok(), "{base}");
        }
    }

    #[test]
    fn encode_query_preserves_operators_and_encodes_cjk() {
        assert_eq!(
            encode_query("site:example.com a=b"),
            "site:example.com%20a=b"
        );
        assert_eq!(encode_query("中文"), "%E4%B8%AD%E6%96%87");
        assert_eq!(encode_query("a&b#c"), "a%26b%23c");
    }

    #[test]
    fn build_url_applies_time_filters_only_where_supported() {
        let google = engine_by_id("google").unwrap();
        let sogou = engine_by_id("sogou").unwrap();
        let bing = engine_by_id("bing-cn").unwrap();
        let ddg = engine_by_id("duckduckgo").unwrap();
        assert!(build_url(google, "ai", Some("w")).contains("&tbs=qdr:w"));
        assert!(build_url(sogou, "ai", Some("w")).contains("&tsn=2"));
        assert!(!build_url(bing, "ai", Some("w")).contains("qdr"));
        assert!(build_url(ddg, "ai", Some("h")).contains("&df=h"));
        // 搜狗不支持 h
        assert!(!build_url(sogou, "ai", Some("h")).contains("tsn"));
        // 请求参数与展示链接语义一致
        let (_, params) = engine_request_parts(google, "ai", Some("w"));
        assert!(params
            .iter()
            .any(|(key, value)| *key == "tbs" && value == "qdr:w"));
        let (_, params) = engine_request_parts(sogou, "ai", Some("w"));
        assert!(params
            .iter()
            .any(|(key, value)| *key == "tsn" && value == "2"));
    }

    #[test]
    fn parsers_extract_titles_and_urls() {
        let bing =
            r#"<li class="b_algo"><h2><a href="https://example.com/a">示例结果标题</a></h2></li>"#;
        let hits = parse_engine(bing, spec("bing-cn"), 8);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].url, "https://example.com/a");
        assert_eq!(hits[0].title, "示例结果标题");

        let baidu = r#"<h3><a href="http://www.baidu.com/link?url=abc">百度结果标题示例</a></h3>"#;
        let hits = parse_engine(baidu, spec("baidu"), 8);
        assert_eq!(hits.len(), 1);
        assert!(
            hits[0].url.contains("baidu.com/link?url="),
            "{}",
            hits[0].url
        );

        let so360 = r#"<h3><a href="https://www.so.com/link?x" data-mdurl="https://real.example.com/x">360 真实结果标题</a></h3>"#;
        let hits = parse_engine(so360, spec("so360"), 8);
        assert_eq!(hits[0].url, "https://real.example.com/x");

        let google =
            r#"<a href="/url?q=https://example.com/g&amp;sa=U"><h3>Google 结果标题</h3></a>"#;
        let hits = parse_engine(google, spec("google"), 8);
        assert_eq!(hits[0].url, "https://example.com/g");

        let weixin = r#"<a href="https://mp.weixin.qq.com/s/abc">公众号文章标题</a><a href="https://other.example.com/x">外站标题在这里</a>"#;
        let hits = parse_engine(weixin, spec("weixin"), 8);
        assert_eq!(hits.len(), 1);
        assert!(hits[0].url.contains("mp.weixin.qq.com"));

        let github =
            r#"<a data-testid="results-list-item-title" href="/owner/repo">owner/repo 项目</a>"#;
        let hits = parse_engine(github, spec("github"), 8);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].url, "https://github.com/owner/repo");
    }

    #[test]
    fn ddg_pairs_snippets_before_filtering() {
        let html = r#"
            <a class="result__a" href="https://example.com/a">第一个示例结果</a>
            <a class="result__a" href="https://example.com/b">第二个示例结果</a>
            <a class="result__snippet">第一段摘要</a>
            <a class="result__snippet">第二段摘要</a>
        "#;
        let hits = parse_engine(html, spec("duckduckgo"), 8);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].snippet, "第一段摘要");
        assert_eq!(hits[1].snippet, "第二段摘要");
    }

    #[test]
    fn link_unwrapping_restores_real_targets() {
        assert_eq!(
            unwrap_ddg("https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&rut=x"),
            "https://example.com/a"
        );
        assert_eq!(
            unwrap_google("https://www.google.com/url?q=https%3A%2F%2Fexample.com%2Fb&sa=U"),
            "https://example.com/b"
        );
        assert_eq!(
            unwrap_yahoo("https://r.search.yahoo.com/_ylt=x/RU=https%3A%2F%2Fexample.com%2Fc/RK=2"),
            "https://example.com/c"
        );
        let encoded = URL_SAFE.encode("https://example.com/d");
        let wrapped = format!("https://www.bing.com/ck/a?!&&p=x&u=a1{encoded}&ntb=1");
        assert_eq!(unwrap_bing(&wrapped), "https://example.com/d");
    }

    #[test]
    fn noise_and_internal_navigation_are_filtered() {
        assert!(!is_result_link(
            "这是站内导航标题",
            "https://cn.bing.com/images/search?q=x",
            spec("bing-cn")
        ));
        assert!(is_result_link(
            "百度结果标题示例",
            "https://www.baidu.com/link?url=abc",
            spec("baidu")
        ));
        assert!(!is_result_link(
            "其他人还搜相关词",
            "https://example.com/related",
            spec("bing-cn")
        ));
        assert!(is_result_link(
            "某个知乎问题标题",
            "https://www.zhihu.com/question/123",
            spec("zhihu")
        ));
    }

    #[test]
    fn normalize_and_merge_prefers_multi_engine_hits() {
        assert_eq!(
            normalize_url("https://www.Example.com/a/?utm_source=x&b=2&a=1#frag").unwrap(),
            "https://example.com/a?a=1&b=2"
        );
        let bing = spec("bing-cn");
        let baidu = spec("baidu");
        let results = vec![
            (
                bing,
                vec![
                    RawHit {
                        title: "独立结果标题一".into(),
                        url: "https://one.example.com/x".into(),
                        snippet: String::new(),
                    },
                    RawHit {
                        title: "共同结果标题".into(),
                        url: "https://shared.example.com/p?utm_source=bing".into(),
                        snippet: String::new(),
                    },
                ],
            ),
            (
                baidu,
                vec![RawHit {
                    title: "共同结果标题（百度）".into(),
                    url: "https://www.shared.example.com/p".into(),
                    snippet: "百度摘要".into(),
                }],
            ),
        ];
        let merged = merge_results(&results);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].url, "https://shared.example.com/p");
        assert_eq!(merged[0].engines.len(), 2);
        assert_eq!(merged[0].snippet, "百度摘要");
        assert_eq!(merged[1].engines.len(), 1);
    }

    #[test]
    fn default_combo_and_prompt_note_respect_switches() {
        let cfg = config(true, &[]);
        let defaults: Vec<&str> = default_engines(&cfg).iter().map(|spec| spec.id).collect();
        assert_eq!(defaults, vec!["bing-cn", "baidu", "duckduckgo"]);
        let cfg = config(true, &[("baidu", false), ("duckduckgo", false)]);
        let defaults: Vec<&str> = default_engines(&cfg).iter().map(|spec| spec.id).collect();
        assert_eq!(defaults[0], "bing-cn");
        assert!(!defaults.contains(&"baidu"));
        assert!(!defaults.contains(&"duckduckgo"));
        let all_off_engines: Vec<(&str, bool)> =
            ENGINES.iter().map(|spec| (spec.id, false)).collect();
        let all_off = config(true, &all_off_engines);
        assert!(!any_enabled(&all_off));
        assert!(prompt_note(&all_off).contains("未启用任何引擎"));
        let note = prompt_note(&config(true, &[]));
        assert!(note.contains("bing-cn"));
        assert!(note.contains("必应中国"));
        assert!(note.contains("默认查"));
    }

    #[test]
    fn args_validate_query_time_and_limit() {
        assert!(parse_args(&json!({})).is_err());
        assert!(parse_args(&json!({ "query": "  " })).is_err());
        assert!(parse_args(&json!({ "query": "x", "time": "z" })).is_err());
        let parsed = parse_args(&json!({
            "query": "x",
            "limit": 99,
            "engines": ["baidu", "baidu", "BING-CN"]
        }))
        .unwrap();
        assert_eq!(parsed.limit, MAX_LIMIT);
        assert_eq!(parsed.engines, vec!["baidu", "bing-cn"]);
    }

    #[test]
    fn explicit_engine_resolution_skips_disabled_and_unknown() {
        let cfg = config(true, &[("baidu", false)]);
        let mut notes = Vec::new();
        let selected = resolve_engines(
            &cfg,
            &["baidu".into(), "unknown".into(), "bing-cn".into()],
            &mut notes,
        );
        let ids: Vec<&str> = selected.iter().map(|spec| spec.id).collect();
        assert_eq!(ids, vec!["bing-cn"]);
        assert_eq!(notes.len(), 2);
    }

    #[test]
    fn search_text_is_clamped_to_20kb() {
        let outcomes = (0..40)
            .map(|index| EngineOutcome {
                spec: spec("bing-cn"),
                status: EngineStatus::Ok,
                hits: Vec::new(),
                error: None,
                elapsed_ms: index,
            })
            .collect::<Vec<_>>();
        let merged: Vec<MergedHit> = (0..30)
            .map(|index| MergedHit {
                title: "长标题".repeat(20),
                url: format!("https://example.com/{index}"),
                engines: vec!["bing-cn"],
                best_rank: index + 1,
                snippet: "摘要".repeat(100),
            })
            .collect();
        let selected: Vec<&'static EngineSpec> = vec![spec("bing-cn")];
        let text = format_search_text("查询", &selected, &outcomes, &merged, None, false, &[]);
        assert!(text.len() <= web::WEB_MODEL_BYTES + 200);
        assert!(text.contains("已截断"));
    }

    /* ---- 真实网络端到端（--ignored 本机跑） ---- */

    #[test]
    #[ignore = "真实网络端到端：cargo test --lib web_search:: --ignored 用默认组合搜索并验证缓存"]
    fn e2e_web_search_default_combo() {
        let cfg = config(true, &[]);
        let run = || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(search_tool(
                    &cfg,
                    &json!({ "query": "Rust programming language" }),
                ))
        };
        let first = run();
        assert!(!first.is_error, "{}", first.model_text);
        assert!(
            first
                .model_text
                .contains("搜索「Rust programming language」"),
            "{}",
            first.model_text
        );
        assert!(first.model_text.contains("http"), "{}", first.model_text);
        assert!(
            first
                .payload_extra
                .get("results")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                > 0,
            "至少一个引擎应解析出结果：{}",
            first.model_text
        );
        assert!(!first
            .payload_extra
            .get("cached")
            .and_then(Value::as_bool)
            .unwrap_or(true));
        let second = run();
        assert!(second
            .payload_extra
            .get("cached")
            .and_then(Value::as_bool)
            .unwrap_or(false));
    }
}
