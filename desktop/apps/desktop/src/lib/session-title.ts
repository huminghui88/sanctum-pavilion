import { agentAuxRequest } from "./tauri"

/**
 * 会话标题生成（B-12，对标 ZCode `session-title.ts` / `title-generation-sidecar.ts`）：
 * 首轮正常完成后异步请求辅助模型生成 ≤16 字标题；失败 / 超时 / 输出无效时保留
 * 首条消息截断标题（不打扰用户）。是否允许改写（标题来源 / 首条消息未变）由
 * store 的 `applyGeneratedTitle` 做 CAS 兜底。
 */

/** 标题输入上限（字符，与后端 `TITLE_MAX_INPUT_CHARS` 对齐） */
export const SESSION_TITLE_MAX_INPUT_CHARS = 1_200
/** 标题输出上限（字符，与后端 `TITLE_MAX_CHARS` 对齐） */
export const SESSION_TITLE_MAX_CHARS = 16
/** 首条输入过短时不做改写（ZCode 口径：短输入本身已是可读标题） */
export const SESSION_TITLE_MIN_INPUT_CHARS = 10
/** 标题 sidecar 超时（ZCode 默认 60s） */
export const SESSION_TITLE_TIMEOUT_MS = 60_000
/** 标题输出 token 上限：需覆盖「默认思考」模型的推理 + 正文（ZCode 关闭思考；
 *  未识别关闭字段的端点靠该预算兜底） */
export const SESSION_TITLE_MAX_OUTPUT_TOKENS = 1_024

/** 归一化标题输入：折叠空白并截断到 1200 字符（按码点，不切断代理对） */
export function normalizeSessionTitleInput(input: string): string {
  const normalized = input.replace(/\s+/g, " ").trim()
  return Array.from(normalized).slice(0, SESSION_TITLE_MAX_INPUT_CHARS).join("")
}

/** 是否满足自动标题的输入门槛（首轮 / 标题来源 / 首条消息校验在调用方） */
export function canGenerateSessionTitle(input: string): boolean {
  return (
    Array.from(normalizeSessionTitleInput(input)).length >=
    SESSION_TITLE_MIN_INPUT_CHARS
  )
}

/** 请求辅助模型生成标题；返回 null 表示无可采用结果（调用方保留现有标题） */
export async function generateSessionTitle(input: {
  provider: unknown
  model: unknown
  text: string
}): Promise<string | null> {
  const text = normalizeSessionTitleInput(input.text)
  if (!text) {
    return null
  }
  const result = await agentAuxRequest({
    provider: input.provider,
    model: input.model,
    operation: "session_title",
    text,
    maxOutputTokens: SESSION_TITLE_MAX_OUTPUT_TOKENS,
    timeoutMs: SESSION_TITLE_TIMEOUT_MS,
  })
  const title = (result.title ?? "").trim()
  if (!title) {
    return null
  }
  // 后端已清洗 / 截断；前端再按码点兜底，保证 UI 侧不超 16 字
  return Array.from(title).slice(0, SESSION_TITLE_MAX_CHARS).join("")
}
