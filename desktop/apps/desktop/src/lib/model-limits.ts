import type { ModelConfig } from "./types"

/**
 * 模型能力缺省口径（智能配置的运行时兜底）：
 * 未配置上下文窗口 / 最大输出时，按 128K / 64K 生效——上下文环、自动压缩、
 * 子代理与定时任务、请求侧 max_tokens 全部走同一份生效值，避免「没填配置就
 * 没有上下文统计、也不触发压缩」的旧行为。
 *
 * 数值取 128_000 / 64_000（而不是 131_072 / 65_536）：界面按千进位展示为
 * 128K / 64K，与供应商规格书的写法一致。
 */

export const DEFAULT_CONTEXT_WINDOW = 128_000
export const DEFAULT_MAX_OUTPUT = 64_000

function positive(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

/** 生效的上下文窗口：显式配置优先，否则 128K 兜底 */
export function effectiveContextWindow(
  model?: Pick<ModelConfig, "contextWindow"> | null
): number {
  return positive(model?.contextWindow) ?? DEFAULT_CONTEXT_WINDOW
}

/** 生效的最大输出：显式配置优先，否则 64K 兜底 */
export function effectiveMaxOutput(model?: Pick<ModelConfig, "maxOutput"> | null): number {
  return positive(model?.maxOutput) ?? DEFAULT_MAX_OUTPUT
}

/** 是否使用了缺省值（设置页据此标注「默认」） */
export function usesDefaultContextWindow(
  model?: Pick<ModelConfig, "contextWindow"> | null
): boolean {
  return positive(model?.contextWindow) === undefined
}

export function usesDefaultMaxOutput(
  model?: Pick<ModelConfig, "maxOutput"> | null
): boolean {
  return positive(model?.maxOutput) === undefined
}
