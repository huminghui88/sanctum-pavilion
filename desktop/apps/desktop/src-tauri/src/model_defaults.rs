//! 模型能力缺省口径（智能配置的运行时兜底）。
//!
//! 未配置上下文窗口 / 最大输出时按 128K / 64K 生效：主循环的上下文压力检查、
//! 子代理覆盖模型、请求侧 max_tokens 全部走同一份缺省值，与前端
//! `src/lib/model-limits.ts` 保持同口径（128_000 / 64_000，界面展示为 128K / 64K）。

/// 未配置上下文窗口时的生效值（128K）
pub const DEFAULT_CONTEXT_WINDOW: usize = 128_000;

/// 未配置最大输出时的生效值（64K）
pub const DEFAULT_MAX_OUTPUT: i64 = 64_000;

/// 生效的上下文窗口：显式值 > 0 优先，否则 128K 兜底
pub fn context_window_of(window: Option<usize>) -> usize {
    window.filter(|value| *value > 0).unwrap_or(DEFAULT_CONTEXT_WINDOW)
}

/// 生效的最大输出：显式值 > 0 优先，否则 64K 兜底
pub fn max_output_of(output: Option<i64>) -> i64 {
    output.filter(|value| *value > 0).unwrap_or(DEFAULT_MAX_OUTPUT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn falls_back_to_defaults_only_when_missing_or_zero() {
        assert_eq!(context_window_of(None), 128_000);
        assert_eq!(context_window_of(Some(0)), 128_000);
        assert_eq!(context_window_of(Some(32_000)), 32_000);
        assert_eq!(max_output_of(None), 64_000);
        assert_eq!(max_output_of(Some(0)), 64_000);
        assert_eq!(max_output_of(Some(8192)), 8192);
    }
}
