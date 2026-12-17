import type {
  ChatMessage,
  ChatRole,
  ContextRefKind,
  MessageContextRef,
} from "./types"

/**
 * 会话服务层共享件：消息工厂 / tokens 估算 / 请求上下文渲染。
 * 模型请求全部经智能体轮次循环（agent_run，Rust 工具调用循环）完成——
 * 原独立的 streamChat 通道已并入循环（工具结果与最终回答在同一个对话
 * 循环里，模型能看到自己刚写了什么文件）。
 */

/** 预设供应商的官方端点（用户未填 baseUrl 时使用；供应商管理界面展示用） */
export const PROVIDER_ENDPOINTS: Record<string, string> = {
  bigmodel: "https://open.bigmodel.cn/api/paas/v4",
  aliyun: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  modelscope: "https://api-inference.modelscope.cn/v1",
  local: "http://localhost:11434/v1",
}

/** 解析供应商的实际接入端点（去尾部斜杠；无可用端点返回 null） */
export function resolveBaseUrl(provider: { baseUrl?: string; id: string }): string | null {
  const base = (provider.baseUrl ?? "").trim() || PROVIDER_ENDPOINTS[provider.id] || ""
  const cleaned = base.replace(/\/+$/, "")
  return cleaned || null
}

/**
 * 近似 tokens 估算：CJK 字符约 0.6 token/字，其余文本约 4 字符/token。
 * 仅在 API 未返回 usage 时使用（结果会标记 approx）。
 */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0
  }
  const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length
  const rest = text.length - cjk
  return Math.max(1, Math.ceil(cjk * 0.6 + rest / 4))
}

let localMessageSeed = 0

/** 本地消息工厂（事件回调中调用）：生成 id 与时间戳 */
export function createLocalMessage(
  role: ChatRole,
  content: string,
  extra?: Partial<Omit<ChatMessage, "id" | "role" | "content" | "createdAt">>
): ChatMessage {
  localMessageSeed += 1
  return {
    id: `m-${Date.now().toString(36)}-${localMessageSeed}`,
    role,
    content,
    status: "done",
    createdAt: Date.now(),
    ...extra,
  }
}

export type ChatTurn = {
  role: "system" | "user" | "assistant"
  content: string
  /** 发送时附带的上下文引用（附件 / 文件 / 技能 / 知识库 / 指令）；请求时拼为说明文本 */
  refs?: MessageContextRef[]
  /** 该轮智能体实际完成的操作摘要（写入的文件 / 执行的命令；跨轮记忆用） */
  ops?: string[]
}

/** 上下文引用类别的请求文案（与 Rust net::turn_text 同口径） */
const REF_LABELS: Record<ContextRefKind, string> = {
  attach: "附件",
  file: "引用文件",
  skill: "启用技能",
  expert: "专家",
  kb: "额外知识库",
  command: "执行指令",
}

/** 渲染一条消息的发送文本：有上下文引用 / 操作记录时在正文后追加说明 */
export function turnText(turn: ChatTurn): string {
  const sections: string[] = []
  if (turn.refs && turn.refs.length > 0) {
    const grouped = (Object.keys(REF_LABELS) as ContextRefKind[])
      .map((kind) => {
        const names = turn.refs!.filter((ref) => ref.kind === kind).map((ref) => ref.name)
        return names.length > 0 ? `- ${REF_LABELS[kind]}：${names.join("、")}` : null
      })
      .filter((line): line is string => line !== null)
    if (grouped.length > 0) {
      sections.push(`【本轮上下文】\n${grouped.join("\n")}`)
    }
  }
  if (turn.ops && turn.ops.length > 0) {
    sections.push(`【此前已完成的操作】\n${turn.ops.map((op) => `- ${op}`).join("\n")}`)
  }
  if (sections.length === 0) {
    return turn.content
  }
  return `${turn.content}\n\n${sections.join("\n\n")}`
}
