//! 模型请求失败分类与重试退避（B-01）。
//!
//! 对标 ZCode `packages/adapters/src/model/retry-policy.ts` + `runner-retry.ts` +
//! `failure-classifier.ts` + `failure-inspection.ts`，按方寸阁的「纯函数 + 单测」风格
//! 收敛到本模块：
//! - 失败分类：HTTP 状态 / 传输层错误 / 流内 error 事件各自的「可重试 / 不可重试」；
//! - 退避：默认 10 次重试、2s 基础 ×2、60s 封顶、equal jitter（50%~100%）；
//! - `Retry-After` 优先：`retry-after-ms` > `retry-after`（秒 / HTTP-date），
//!   合理上界 5 分钟，且只加正向抖动（≤20%、≤5s）；
//! - 流空闲超时：默认 600s，每次重试 +30s（ZCode `stream-idle-timeout.ts`）。
//!
//! 说明：ZCode 的分类器还包含厂商业务码映射（1302 / 1261 等）、鉴权刷新、
//! off-peak 排队等商业产品分支；方寸阁不引入这些，只保留通用 HTTP / 传输 / 流内
//! 错误形态（契约见 todo B-01）。

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::header::HeaderMap;

/// 默认重试次数（不含首次请求；与 ZCode `DEFAULT_MAX_RETRIES` 一致）
pub const DEFAULT_MAX_RETRIES: u32 = 10;
/// 首次重试的基础等待
pub const DEFAULT_BASE_DELAY_MS: u64 = 2_000;
/// 指数退避倍率
pub const DEFAULT_BACKOFF_FACTOR: f64 = 2.0;
/// 本地指数退避封顶（Retry-After 不受此上限约束）
pub const DEFAULT_MAX_DELAY_MS: u64 = 60_000;
/// 可接受的 Retry-After 上界（超过则退回本地退避）
pub const RETRY_AFTER_MAX_MS: u64 = 5 * 60_000;
/// Retry-After 正向抖动比例
pub const RETRY_AFTER_JITTER_RATIO: f64 = 0.2;
/// Retry-After 正向抖动绝对上限
pub const RETRY_AFTER_JITTER_MAX_MS: u64 = 5_000;

/// 流空闲超时：基础 600s（ZCode `DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS`）
pub const STREAM_IDLE_TIMEOUT_MS: u64 = 600_000;
/// 每次重试递增 30s（ZCode `MODEL_STREAM_IDLE_TIMEOUT_RETRY_INCREMENT_MS`）
pub const STREAM_IDLE_TIMEOUT_RETRY_INCREMENT_MS: u64 = 30_000;

/// 重试策略（字段公开以便测试覆盖为 0 延迟）
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RetryPolicy {
    /// 重试次数（不含首次请求）
    pub max_retries: u32,
    /// 首次重试等待
    pub base_delay_ms: u64,
    /// 指数倍率
    pub backoff_factor: f64,
    /// 本地退避封顶
    pub max_delay_ms: u64,
    /// 是否启用抖动
    pub jitter: bool,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_retries: DEFAULT_MAX_RETRIES,
            base_delay_ms: DEFAULT_BASE_DELAY_MS,
            backoff_factor: DEFAULT_BACKOFF_FACTOR,
            max_delay_ms: DEFAULT_MAX_DELAY_MS,
            jitter: true,
        }
    }
}

/// 失败语义分类（决定是否重试 + 过程流里的中文原因）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    /// 请求 / 流读取超时（408、ETIMEDOUT、空闲超时以外的 timeout）
    Timeout,
    /// 限流（429）
    RateLimited,
    /// 服务过载（529 / overloaded_error）
    Overloaded,
    /// 服务端错误（5xx）
    ServerError,
    /// 网络中断（连接重置 / 拒绝 / DNS / 读流中断）
    Network,
    /// 流在完成标记之前结束（提前 EOF）
    StreamInterrupted,
    /// SSE 长时间无任何数据（空闲超时）
    StreamIdleTimeout,
    /// 上下文超窗：不在这里重试，交给轮内 reactive compact
    ContextExceeded,
    /// 鉴权失败（401/403 等）
    Auth,
    /// 请求无效（400/422/404 等）
    InvalidRequest,
    /// 内容安全策略拦截
    ContentPolicy,
    /// TLS 校验失败
    Tls,
    /// 未知失败（默认不可重试，避免无意义重放）
    Unknown,
}

impl FailureKind {
    /// 可重试集合（对标 ZCode `isRetryableFailure`：Cancelled 不在本枚举中，
    /// 取消在调用侧先行短路）
    pub fn is_retryable(self) -> bool {
        matches!(
            self,
            Self::Timeout
                | Self::RateLimited
                | Self::Overloaded
                | Self::ServerError
                | Self::Network
                | Self::StreamInterrupted
                | Self::StreamIdleTimeout
        )
    }

    /// 过程流「自动重试」步骤里展示的短原因
    pub fn label(self) -> &'static str {
        match self {
            Self::Timeout => "请求超时",
            Self::RateLimited => "被限流",
            Self::Overloaded => "服务过载",
            Self::ServerError => "服务端错误",
            Self::Network => "网络中断",
            Self::StreamInterrupted => "流意外中断",
            Self::StreamIdleTimeout => "流空闲超时",
            Self::ContextExceeded => "上下文超窗",
            Self::Auth => "鉴权失败",
            Self::InvalidRequest => "请求无效",
            Self::ContentPolicy => "内容策略拦截",
            Self::Tls => "TLS 校验失败",
            Self::Unknown => "请求失败",
        }
    }
}

/// 单次失败的分类结果
#[derive(Debug, Clone)]
pub struct Failure {
    pub message: String,
    pub kind: FailureKind,
    pub status: Option<u16>,
    pub retry_after: Option<Duration>,
}

impl Failure {
    pub fn new(kind: FailureKind, message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind,
            status: None,
            retry_after: None,
        }
    }

    pub fn retryable(&self) -> bool {
        self.kind.is_retryable()
    }
}

/// HTTP 非 2xx 分类（顺序对齐 ZCode `classifyModelFailure`）
pub fn classify_http_failure(status: u16, detail: &str, retry_after: Option<Duration>) -> Failure {
    let kind = if status == 408 {
        FailureKind::Timeout
    } else if status == 429 {
        FailureKind::RateLimited
    } else if status == 529 {
        FailureKind::Overloaded
    } else if status == 401 || status == 403 {
        FailureKind::Auth
    } else if status == 400 || status == 422 {
        if is_context_exceeded_text(detail) {
            FailureKind::ContextExceeded
        } else {
            FailureKind::InvalidRequest
        }
    } else if is_context_exceeded_text(detail) {
        // 先于 5xx：供应商把超窗包在 500 里时仍交给 reactive compact
        FailureKind::ContextExceeded
    } else if status >= 500 {
        FailureKind::ServerError
    } else if status == 404 {
        FailureKind::InvalidRequest
    } else {
        FailureKind::Unknown
    };
    Failure {
        message: default_http_message(kind),
        kind,
        status: Some(status),
        retry_after,
    }
}

/// 传输层错误分类（`reqwest::Error`：连接 / 读流 / 超时 / TLS）
pub fn classify_transport_error(error: &reqwest::Error) -> Failure {
    let message = error.to_string();
    let kind = if error.is_timeout() {
        FailureKind::Timeout
    } else if is_tls_text(&message) {
        FailureKind::Tls
    } else if error.is_connect() || error.is_body() || error.is_decode() {
        FailureKind::Network
    } else if error.is_request() {
        // 请求构建 / 发送前失败，重放同一请求没有意义
        FailureKind::Unknown
    } else {
        FailureKind::Network
    };
    Failure::new(kind, message)
}

/// 流内 error 事件分类（HTTP 200 + `data: {"error": …}` / Anthropic `type:"error"`）。
/// `code` 取 `error.code` / `error.type`（数字或字符串均可）。
pub fn classify_stream_failure(message: &str, code: Option<&str>) -> Failure {
    let kind = if is_context_exceeded_text(message)
        || code.map(is_context_exceeded_text).unwrap_or(false)
    {
        FailureKind::ContextExceeded
    } else if code_matches(
        code,
        &[
            "rate_limit",
            "rate_limit_reached",
            "too_many_requests",
            "429",
        ],
    ) || contains_any(
        message,
        &[
            "rate limit",
            "rate_limit",
            "ratelimit",
            "too many requests",
            "限流",
            "频率限制",
        ],
    ) {
        FailureKind::RateLimited
    } else if code_matches(code, &["overloaded", "engine_overloaded", "529"])
        || contains_any(
            message,
            &["overloaded", "server is overloaded", "服务过载", "过载"],
        )
    {
        FailureKind::Overloaded
    } else if is_auth_text(message)
        || code_matches(code, &["invalid_api_key", "authentication", "auth_failed"])
    {
        FailureKind::Auth
    } else if is_content_policy_text(message)
        || code_matches(code, &["content_filter", "content_policy", "sensitive"])
    {
        FailureKind::ContentPolicy
    } else if is_server_text(message)
        || code_matches(code, &["api_error", "server_error", "internal_error"])
    {
        FailureKind::ServerError
    } else if is_timeout_text(message)
        || code_matches(
            code,
            &[
                "timeout",
                "etimedout",
                "und_err_headers_timeout",
                "und_err_body_timeout",
            ],
        )
    {
        FailureKind::Timeout
    } else if is_network_text(message)
        || code_matches(
            code,
            &[
                "econnreset",
                "econnrefused",
                "epipe",
                "enotfound",
                "eai_again",
                "und_err_socket",
            ],
        )
    {
        FailureKind::Network
    } else {
        FailureKind::Unknown
    };
    Failure::new(kind, message)
}

/// 解析 `Retry-After`（`retry-after-ms` 优先；`retry-after` 支持秒与 HTTP-date）。
/// `x-should-retry: false|0` 时返回 None（ZCode 语义：只禁用等待提示，不禁用重试）。
pub fn parse_retry_after(headers: &HeaderMap, now: SystemTime) -> Option<Duration> {
    if header_str(headers, "x-should-retry")
        .map(|value| {
            let value = value.trim().to_ascii_lowercase();
            value == "false" || value == "0"
        })
        .unwrap_or(false)
    {
        return None;
    }
    if let Some(ms) = header_str(headers, "retry-after-ms").and_then(parse_millis) {
        return Some(ms);
    }
    let raw = header_str(headers, "retry-after")?.trim().to_string();
    if raw.is_empty() {
        return None;
    }
    if let Ok(seconds) = raw.parse::<f64>() {
        if seconds.is_finite() {
            return Some(Duration::from_millis(
                (seconds.max(0.0) * 1000.0).round() as u64
            ));
        }
    }
    // HTTP-date（RFC 7231 IMF-fixdate 与旧格式）
    httpdate::parse_http_date(&raw)
        .ok()
        .map(|at| at.duration_since(now).unwrap_or(Duration::ZERO))
}

/// 计算第 `retry_number` 次重试的等待（retry_number 从 1 起）。
/// - Retry-After 合理（≤5min 或小于当前未封顶退避）时优先，且只加正向抖动；
/// - 否则本地指数退避 `min(base × factor^(n-1), 60s)`，抖动取 50%~100%（equal jitter）。
pub fn retry_delay(
    policy: &RetryPolicy,
    retry_number: u32,
    retry_after: Option<Duration>,
    jitter_sample: f64,
) -> Duration {
    let sample = jitter_sample.clamp(0.0, 1.0);
    let exponent = retry_number.saturating_sub(1) as i32;
    let uncapped_ms = policy.base_delay_ms as f64 * policy.backoff_factor.powi(exponent);
    if let Some(retry_after) = retry_after {
        let retry_after_ms = retry_after.as_millis() as f64;
        if retry_after_ms <= RETRY_AFTER_MAX_MS as f64 || retry_after_ms < uncapped_ms {
            if !policy.jitter {
                return retry_after;
            }
            let spread =
                (retry_after_ms * RETRY_AFTER_JITTER_RATIO).min(RETRY_AFTER_JITTER_MAX_MS as f64);
            return Duration::from_millis((retry_after_ms + sample * spread).round() as u64);
        }
    }
    let capped_ms = uncapped_ms.min(policy.max_delay_ms as f64);
    if !policy.jitter || capped_ms <= 0.0 {
        return Duration::from_millis(capped_ms.round() as u64);
    }
    Duration::from_millis((capped_ms * (0.5 + sample * 0.5)).round() as u64)
}

/// 无注入的抖动采样（std 时间 + splitmix64；非加密用途，仅避免同刻齐醒）
pub fn jitter_sample() -> f64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0);
    let mut value = nanos.wrapping_add(0x9E37_79B9_7F4A_7C15);
    value = (value ^ (value >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    value = (value ^ (value >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    value ^= value >> 31;
    value as f64 / u64::MAX as f64
}

/// 第 `retry_number` 次重试的流空闲超时（首次 600s，每次 +30s）
pub fn resolve_stream_idle_timeout(retry_number: u32) -> Duration {
    Duration::from_millis(
        STREAM_IDLE_TIMEOUT_MS + STREAM_IDLE_TIMEOUT_RETRY_INCREMENT_MS * retry_number as u64,
    )
}

/// 流是否在完成标记之前结束：
/// - OpenAI 兼容：未收到 `[DONE]` 且无 `finish_reason`；
/// - Anthropic：未收到 `message_stop`。
pub fn stream_end_is_premature(
    format: &str,
    saw_done: bool,
    finish_reason: Option<&str>,
    anthropic_stopped: bool,
) -> bool {
    if format == "anthropic-messages" {
        !anthropic_stopped
    } else {
        !saw_done && finish_reason.is_none()
    }
}

/* ============ 内部判定 ============ */

fn default_http_message(kind: FailureKind) -> String {
    match kind {
        FailureKind::Timeout => "请求超时".to_string(),
        FailureKind::RateLimited => "请求被限流".to_string(),
        FailureKind::Overloaded => "服务过载".to_string(),
        FailureKind::ServerError => "服务端错误".to_string(),
        FailureKind::ContextExceeded => "上下文超出模型窗口".to_string(),
        FailureKind::Auth => "鉴权失败".to_string(),
        FailureKind::InvalidRequest => "请求无效".to_string(),
        _ => "请求失败".to_string(),
    }
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

fn parse_millis(value: &str) -> Option<Duration> {
    let milliseconds = value.trim().parse::<f64>().ok()?;
    if !milliseconds.is_finite() {
        return None;
    }
    Some(Duration::from_millis(milliseconds.max(0.0).round() as u64))
}

fn contains_any(haystack: &str, needles: &[&str]) -> bool {
    let haystack = haystack.to_ascii_lowercase();
    needles.iter().any(|needle| haystack.contains(needle))
}

fn code_matches(code: Option<&str>, needles: &[&str]) -> bool {
    let Some(code) = code else { return false };
    let code = code.trim().to_ascii_lowercase();
    if code.is_empty() {
        return false;
    }
    needles
        .iter()
        .any(|needle| code == *needle || code.contains(needle))
}

fn is_context_exceeded_text(text: &str) -> bool {
    crate::net::is_context_exceeded(text)
}

fn is_tls_text(text: &str) -> bool {
    contains_any(
        text,
        &[
            "certificate",
            "tls",
            "ssl",
            "unable to verify the first certificate",
            "self-signed",
            "self signed",
        ],
    )
}

fn is_auth_text(text: &str) -> bool {
    contains_any(
        text,
        &[
            "invalid api key",
            "invalid_api_key",
            "invalid x-api-key",
            "incorrect api key",
            "authentication",
            "unauthorized",
            "permission denied",
            "auth failed",
            "鉴权",
            "认证失败",
        ],
    )
}

fn is_content_policy_text(text: &str) -> bool {
    contains_any(
        text,
        &[
            "content policy",
            "content_policy",
            "content filter",
            "content_filter",
            "sensitive content",
            "blocked by safety",
            "safety filter",
            "内容安全",
            "内容策略",
        ],
    )
}

fn is_server_text(text: &str) -> bool {
    contains_any(
        text,
        &[
            "internal server error",
            "internal error",
            "server error",
            "service unavailable",
            "bad gateway",
            "gateway timeout",
            "服务端错误",
            "服务器错误",
        ],
    )
}

fn is_timeout_text(text: &str) -> bool {
    contains_any(
        text,
        &[
            "timeout",
            "timed out",
            "etimedout",
            "und_err_connect_timeout",
            "und_err_headers_timeout",
            "und_err_body_timeout",
            "请求超时",
        ],
    )
}

fn is_network_text(text: &str) -> bool {
    contains_any(
        text,
        &[
            "econnreset",
            "econnrefused",
            "epipe",
            "enotfound",
            "eai_again",
            "enetunreach",
            "ehostunreach",
            "und_err_socket",
            "connection reset",
            "connection closed",
            "connection aborted",
            "premature close",
            "socket hang up",
            "network error",
            "网络不可达",
            "网络中断",
        ],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_policy() -> RetryPolicy {
        RetryPolicy {
            max_retries: 10,
            base_delay_ms: 2_000,
            backoff_factor: 2.0,
            max_delay_ms: 60_000,
            jitter: false,
        }
    }

    #[test]
    fn http_status_classification_matches_zcode_order() {
        assert_eq!(
            classify_http_failure(408, "", None).kind,
            FailureKind::Timeout
        );
        assert_eq!(
            classify_http_failure(429, "", None).kind,
            FailureKind::RateLimited
        );
        assert_eq!(
            classify_http_failure(529, "", None).kind,
            FailureKind::Overloaded
        );
        assert_eq!(
            classify_http_failure(500, "", None).kind,
            FailureKind::ServerError
        );
        assert_eq!(
            classify_http_failure(503, "", None).kind,
            FailureKind::ServerError
        );
        assert_eq!(classify_http_failure(401, "", None).kind, FailureKind::Auth);
        assert_eq!(classify_http_failure(403, "", None).kind, FailureKind::Auth);
        assert_eq!(
            classify_http_failure(404, "", None).kind,
            FailureKind::InvalidRequest
        );
        assert_eq!(
            classify_http_failure(422, "invalid tool arguments", None).kind,
            FailureKind::InvalidRequest
        );
        assert_eq!(
            classify_http_failure(400, "prompt is too long", None).kind,
            FailureKind::ContextExceeded
        );
        // 超窗包在 5xx 里也交给 reactive compact（先于 >=500 判定）
        assert_eq!(
            classify_http_failure(500, "maximum context length exceeded", None).kind,
            FailureKind::ContextExceeded
        );
        assert!(classify_http_failure(429, "", None).retryable());
        assert!(classify_http_failure(502, "", None).retryable());
        assert!(!classify_http_failure(401, "", None).retryable());
        assert!(!classify_http_failure(400, "context_length_exceeded", None).retryable());
    }

    #[test]
    fn stream_error_classification_covers_zcode_shapes() {
        assert_eq!(
            classify_stream_failure("Rate limit reached", Some("rate_limit_reached_error")).kind,
            FailureKind::RateLimited
        );
        assert_eq!(
            classify_stream_failure("overloaded_error", Some("overloaded_error")).kind,
            FailureKind::Overloaded
        );
        assert_eq!(
            classify_stream_failure("prompt is too long", None).kind,
            FailureKind::ContextExceeded
        );
        assert_eq!(
            classify_stream_failure("invalid api key", None).kind,
            FailureKind::Auth
        );
        assert_eq!(
            classify_stream_failure("blocked by content filter", None).kind,
            FailureKind::ContentPolicy
        );
        assert_eq!(
            classify_stream_failure("503 Service Unavailable", None).kind,
            FailureKind::ServerError
        );
        assert_eq!(
            classify_stream_failure("read ECONNRESET", None).kind,
            FailureKind::Network
        );
        assert_eq!(
            classify_stream_failure("request timed out", None).kind,
            FailureKind::Timeout
        );
        assert_eq!(
            classify_stream_failure("something odd happened", None).kind,
            FailureKind::Unknown
        );
        assert!(classify_stream_failure("rate limit", None).retryable());
        assert!(!classify_stream_failure("invalid api key", None).retryable());
        assert!(!classify_stream_failure("unknown", None).retryable());
    }

    #[test]
    fn backoff_sequence_and_cap_match_zcode() {
        let policy = test_policy();
        let delays: Vec<u64> = (1..=8)
            .map(|attempt| retry_delay(&policy, attempt, None, 0.5).as_millis() as u64)
            .collect();
        // 无抖动：2s→4s→8s→16s→32s→60s 封顶
        assert_eq!(
            delays,
            vec![2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]
        );
        // equal jitter：50%~100%（下界 / 上界）
        let jittered = RetryPolicy {
            jitter: true,
            ..test_policy()
        };
        assert_eq!(retry_delay(&jittered, 1, None, 0.0).as_millis(), 1_000);
        assert_eq!(retry_delay(&jittered, 1, None, 1.0).as_millis(), 2_000);
        assert_eq!(retry_delay(&jittered, 7, None, 1.0).as_millis(), 60_000);
    }

    #[test]
    fn retry_after_takes_priority_with_positive_jitter_only() {
        let jittered = RetryPolicy {
            jitter: true,
            ..test_policy()
        };
        // 10s 的 Retry-After：抖动采样 0 → 原值；采样 1 → +20%
        assert_eq!(
            retry_delay(&jittered, 1, Some(Duration::from_secs(10)), 0.0).as_millis(),
            10_000
        );
        assert_eq!(
            retry_delay(&jittered, 1, Some(Duration::from_secs(10)), 1.0).as_millis(),
            12_000
        );
        // 抖动上限 5s：60s → 65s
        assert_eq!(
            retry_delay(&jittered, 1, Some(Duration::from_secs(60)), 1.0).as_millis(),
            65_000
        );
        // 0 等待不抖动
        assert_eq!(
            retry_delay(&jittered, 1, Some(Duration::ZERO), 1.0).as_millis(),
            0
        );
        // 关闭抖动时原样返回
        assert_eq!(
            retry_delay(&test_policy(), 1, Some(Duration::from_secs(41)), 1.0).as_millis(),
            41_000
        );
        // 5 分钟整仍被接受
        assert_eq!(
            retry_delay(
                &test_policy(),
                1,
                Some(Duration::from_millis(RETRY_AFTER_MAX_MS)),
                0.0
            )
            .as_millis(),
            RETRY_AFTER_MAX_MS as u128
        );
        // 超过 5 分钟且大于未封顶退避 → 退回本地 2s
        assert_eq!(
            retry_delay(
                &test_policy(),
                1,
                Some(Duration::from_millis(RETRY_AFTER_MAX_MS + 1)),
                0.0
            )
            .as_millis(),
            2_000
        );
    }

    #[test]
    fn parses_retry_after_headers_like_zcode() {
        let mut headers = HeaderMap::new();
        headers.insert("retry-after", "2.5".parse().unwrap());
        assert_eq!(
            parse_retry_after(&headers, UNIX_EPOCH).unwrap().as_millis(),
            2_500
        );

        // retry-after-ms 优先于 retry-after
        headers.insert("retry-after-ms", "13".parse().unwrap());
        assert_eq!(
            parse_retry_after(&headers, UNIX_EPOCH).unwrap().as_millis(),
            13
        );

        // HTTP-date：now=1000s，date=1200s → 200s
        let mut date_headers = HeaderMap::new();
        date_headers.insert(
            "retry-after",
            "Thu, 01 Jan 1970 00:20:00 GMT".parse().unwrap(),
        );
        let now = UNIX_EPOCH + Duration::from_secs(1_000);
        assert_eq!(
            parse_retry_after(&date_headers, now).unwrap().as_secs(),
            200
        );

        // 过去的日期 → 0
        let past = UNIX_EPOCH + Duration::from_secs(10_000);
        assert_eq!(
            parse_retry_after(&date_headers, past).unwrap(),
            Duration::ZERO
        );

        // x-should-retry: false/0 抑制 Retry-After（但不影响是否重试）
        for value in ["false", "0"] {
            let mut blocked = HeaderMap::new();
            blocked.insert("retry-after", "3".parse().unwrap());
            blocked.insert("x-should-retry", value.parse().unwrap());
            assert!(parse_retry_after(&blocked, UNIX_EPOCH).is_none());
        }

        // 非法值忽略
        let mut invalid = HeaderMap::new();
        invalid.insert("retry-after", "not-a-date".parse().unwrap());
        assert!(parse_retry_after(&invalid, UNIX_EPOCH).is_none());
    }

    #[test]
    fn idle_timeout_grows_30s_per_retry() {
        assert_eq!(
            resolve_stream_idle_timeout(0).as_millis(),
            STREAM_IDLE_TIMEOUT_MS as u128
        );
        assert_eq!(
            resolve_stream_idle_timeout(1).as_millis(),
            (STREAM_IDLE_TIMEOUT_MS + STREAM_IDLE_TIMEOUT_RETRY_INCREMENT_MS) as u128
        );
        assert_eq!(
            resolve_stream_idle_timeout(3).as_millis(),
            (STREAM_IDLE_TIMEOUT_MS + STREAM_IDLE_TIMEOUT_RETRY_INCREMENT_MS * 3) as u128
        );
    }

    #[test]
    fn premature_stream_end_detection() {
        // OpenAI：无 [DONE]、无 finish_reason 即提前结束
        assert!(stream_end_is_premature(
            "chat-completions",
            false,
            None,
            false
        ));
        assert!(!stream_end_is_premature(
            "chat-completions",
            true,
            None,
            false
        ));
        assert!(!stream_end_is_premature(
            "chat-completions",
            false,
            Some("stop"),
            false
        ));
        // Anthropic：必须收到 message_stop
        assert!(stream_end_is_premature(
            "anthropic-messages",
            false,
            None,
            false
        ));
        assert!(!stream_end_is_premature(
            "anthropic-messages",
            false,
            Some("end_turn"),
            true
        ));
    }
}
