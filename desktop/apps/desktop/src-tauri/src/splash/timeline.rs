//! 启动层时间轴（纯函数，原生窗与单元测试共用）。
//!
//! 与 `public/boot.js` 的 `STAGE1_MS / STAGE2_MS / HOLD_MS / FADE_MS` 手工同步：
//! 入场 1000ms → 就绪后收束 600ms → 停留 1000ms → 淡出 220ms。就绪早于入场
//! 结束时，收束等入场走完再开始；就绪晚于入场时，入场结束后进入 idle 循环。

/// 入场段：方印描边（120–820）/ 星火（380–800）/ 字标（520–820）/ 进度线（700–1000）
pub const STAGE1_MS: u64 = 1_000;
/// 收束段：进度走满 + 方印轻脉冲
pub const STAGE2_MS: u64 = 600;
/// 收束完成后停留，给品牌动画一个明确的收拍
pub const HOLD_MS: u64 = 1_000;
/// 整窗透明度淡出
pub const FADE_MS: u64 = 220;
/// 启动时间较长提示
pub const STALL_MS: u64 = 20_000;
/// 启动超时提示（点击退出）
pub const TIMEOUT_MS: u64 = 45_000;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Phase {
    /// 入场段（elapsed 从首次绘制起算）
    Stage1 { elapsed_ms: u64 },
    /// 入场已走完、还没收到就绪信号：进度线循环 + 方印呼吸
    Idle { elapsed_ms: u64 },
    /// 收束段，progress 0..=1
    Stage2 { progress: f32 },
    /// 收束完成后的停留
    Hold,
    /// 淡出，alpha 1..=0
    Fading { alpha: f32 },
    /// 已淡出，窗口应销毁
    Finished,
}

/// 就绪后的收束起点：不等入场提前结束。
pub fn stage2_start_ms(ready_at_ms: u64) -> u64 {
    ready_at_ms.max(STAGE1_MS)
}

/// 根据「启动层首帧 → now」的毫秒数、就绪/失败/交棒发生的相对毫秒数计算当前阶段。
pub fn phase(
    elapsed_ms: u64,
    ready_at_ms: Option<u64>,
    failed_at_ms: Option<u64>,
    handoff_at_ms: Option<u64>,
) -> Phase {
    // 失败优先：给启动层 220ms 淡出，把错误屏 / HTML 失败态露出来
    if let Some(failed_at) = failed_at_ms {
        let since = elapsed_ms.saturating_sub(failed_at);
        if since >= FADE_MS {
            return Phase::Finished;
        }
        return Phase::Fading {
            alpha: 1.0 - since as f32 / FADE_MS as f32,
        };
    }

    // 交棒：主 bundle 已在 HTML 启动层首帧后接管，原生窗立即淡出，
    // 之后的入场 / 等待 / 收束全部由 HTML 层负责（液态方印在那里）。
    if let Some(handoff_at) = handoff_at_ms {
        if elapsed_ms >= handoff_at {
            let since = elapsed_ms - handoff_at;
            if since >= FADE_MS {
                return Phase::Finished;
            }
            return Phase::Fading {
                alpha: 1.0 - since as f32 / FADE_MS as f32,
            };
        }
    }

    if let Some(ready_at) = ready_at_ms {
        let stage2_start = stage2_start_ms(ready_at);
        if elapsed_ms >= stage2_start {
            let since = elapsed_ms - stage2_start;
            if since < STAGE2_MS {
                return Phase::Stage2 {
                    progress: since as f32 / STAGE2_MS as f32,
                };
            }
            let after_stage2 = since - STAGE2_MS;
            if after_stage2 < HOLD_MS {
                return Phase::Hold;
            }
            let fade_elapsed = after_stage2 - HOLD_MS;
            if fade_elapsed >= FADE_MS {
                return Phase::Finished;
            }
            return Phase::Fading {
                alpha: 1.0 - fade_elapsed as f32 / FADE_MS as f32,
            };
        }
    }

    if elapsed_ms < STAGE1_MS {
        Phase::Stage1 { elapsed_ms }
    } else {
        Phase::Idle { elapsed_ms }
    }
}

/// 20s / 45s 状态文案阈值（原生与 HTML 共用）
pub fn status(elapsed_ms: u64) -> &'static str {
    if elapsed_ms >= TIMEOUT_MS {
        "启动超时，点击退出"
    } else if elapsed_ms >= STALL_MS {
        "启动时间较长，请稍候…"
    } else {
        "正在装载工作台…"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_for_stage1_when_ready_is_early() {
        assert_eq!(
            phase(500, Some(0), None, None),
            Phase::Stage1 { elapsed_ms: 500 }
        );
        assert_eq!(
            phase(999, Some(0), None, None),
            Phase::Stage1 { elapsed_ms: 999 }
        );
        assert_eq!(
            phase(1_000, Some(0), None, None),
            Phase::Stage2 { progress: 0.0 }
        );
    }

    #[test]
    fn stage2_hold_and_fade_are_exact() {
        // 就绪 400ms，收束从 1000ms 起：1000–1600 收束，1600–2600 停留，2600–2820 淡出
        match phase(1_300, Some(400), None, None) {
            Phase::Stage2 { progress } => assert!((progress - 0.5).abs() < 1e-6),
            other => panic!("expected stage2, got {other:?}"),
        }
        assert_eq!(phase(1_600, Some(400), None, None), Phase::Hold);
        assert_eq!(phase(2_599, Some(400), None, None), Phase::Hold);
        assert!(matches!(
            phase(2_600, Some(400), None, None),
            Phase::Fading { alpha } if (alpha - 1.0).abs() < 1e-6
        ));
        assert!(matches!(
            phase(2_710, Some(400), None, None),
            Phase::Fading { alpha } if (alpha - 0.5).abs() < 1e-6
        ));
        assert_eq!(phase(2_820, Some(400), None, None), Phase::Finished);
    }

    #[test]
    fn idle_until_late_ready() {
        assert!(matches!(
            phase(5_000, None, None, None),
            Phase::Idle { elapsed_ms: 5_000 }
        ));
        assert_eq!(
            phase(5_000, Some(5_000), None, None),
            Phase::Stage2 { progress: 0.0 }
        );
    }

    #[test]
    fn failure_starts_immediate_fade() {
        assert!(matches!(
            phase(600, Some(200), Some(500), None),
            Phase::Fading { alpha } if (alpha - (1.0 - 100.0 / FADE_MS as f32)).abs() < 1e-6
        ));
        assert_eq!(phase(720, Some(200), Some(500), None), Phase::Finished);
    }

    #[test]
    fn handoff_starts_immediate_fade() {
        // 交棒前仍按入场时间轴绘制，交棒后 220ms 内淡出并销毁
        assert_eq!(
            phase(299, None, None, Some(300)),
            Phase::Stage1 { elapsed_ms: 299 }
        );
        assert!(matches!(
            phase(300, None, None, Some(300)),
            Phase::Fading { alpha } if (alpha - 1.0).abs() < 1e-6
        ));
        assert!(matches!(
            phase(410, None, None, Some(300)),
            Phase::Fading { alpha } if (alpha - 0.5).abs() < 1e-6
        ));
        assert_eq!(phase(520, None, None, Some(300)), Phase::Finished);
        // 就绪信号晚于交棒时，交棒仍然优先（HTML 层接管）
        assert_eq!(phase(600, Some(900), None, Some(300)), Phase::Finished);
    }

    #[test]
    fn status_thresholds() {
        assert_eq!(status(0), "正在装载工作台…");
        assert_eq!(status(STALL_MS - 1), "正在装载工作台…");
        assert_eq!(status(STALL_MS), "启动时间较长，请稍候…");
        assert_eq!(status(TIMEOUT_MS), "启动超时，点击退出");
    }
}
