/**
 * 子代理完成后的自动续轮（B-07）——纯函数部分，Node 可测。
 *
 * 子代理总在后台运行（ZCode ALWAYS_BACKGROUND_AGENT_HANDLER）：父轮往往在子代理
 * 结束前就已返回。子代理报告由后端以待注入通知保存，下一次父轮轮首 drain 时
 * 以 `<task-notification>` 注入。前端在 `subagent settled` 后防抖发起一次
 * **model-only 续轮**：不带新的用户消息、`autoContinue: true`——后端若发现没有
 * 待注入通知（父轮自己在跑时已消费）直接返回 `ran:false`，不请求模型。
 */
import type { KnowledgeBase, ModeId, ModelConfig, Project, Provider, Session } from "@/lib/types"
import { isGenerativeModel } from "@/lib/types"

/** A-18 全局并行生成上限（与 ChatView 的 MAX_PARALLEL_GENERATIONS 同口径） */
export const MAX_PARALLEL_GENERATIONS = 3

export type ContinuationTarget = {
  sessionId: string
  provider: Provider
  model: ModelConfig
  mode: ModeId
  planMode: boolean
  thinking: string
  workspaceRoots: string[]
  projectId: string | null
}

/**
 * 续轮的执行配置：模型按 session.modelId 找供应商（回退首个可用模型），
 * 模式 / 计划 / 思考强度取会话记录（回退全局偏好），工作区取会话项目。
 * 与 ChatView.resolveTurnTarget 同口径——续轮必须沿用发起委派那一轮的配置。
 */
export function resolveContinuationTarget(
  session: Session,
  providers: Provider[],
  projects: Project[],
  prefs: {
    mode: ContinuationTarget["mode"]
    plan: boolean
    modelId?: string | null
    thinking?: string
  }
): ContinuationTarget | null {
  const wantedModelId = session.modelId ?? prefs.modelId ?? null
  // 停用的供应商整体不可选（与 store 回退口径一致）
  const candidates = providers
    .filter((provider) => provider.enabled)
    .flatMap((provider) =>
      provider.models.map((config) => ({ provider, model: config }))
    )
  const picked =
    candidates.find(
      ({ model }) => model.id === wantedModelId && model.enabled && isGenerativeModel(model)
    ) ??
    candidates.find(({ model }) => model.enabled && isGenerativeModel(model)) ??
    null
  if (!picked) {
    return null
  }
  const project = projects.find((item) => item.id === session.projectId) ?? null
  return {
    sessionId: session.id,
    provider: picked.provider,
    model: picked.model,
    mode: session.mode ?? prefs.mode,
    planMode: typeof session.plan === "boolean" ? session.plan : prefs.plan,
    thinking: session.modelId ? session.thinking ?? "" : prefs.thinking ?? "",
    workspaceRoots: (project?.folders ?? [])
      .map((folder) => folder.path)
      .filter((path) => path.trim().length > 0),
    projectId: session.projectId,
  }
}

/** 检索计划：项目绑定优先，未绑定 / 无项目时用全部知识库；无任何知识库不检索 */
export function continuationRetrievalPlan(
  project: Project | null,
  knowledgeBases: KnowledgeBase[]
): { mode: "auto" | "none"; baseIds: string[]; requestedButUnavailable: boolean } {
  const bound = (project?.knowledgeBaseIds ?? []).filter((id) =>
    knowledgeBases.some((base) => base.id === id)
  )
  const scope = bound.length > 0 ? bound : knowledgeBases.map((base) => base.id)
  if (scope.length > 0) {
    return { mode: "auto", baseIds: scope, requestedButUnavailable: false }
  }
  return { mode: "none", baseIds: [], requestedButUnavailable: false }
}

/**
 * 续轮能否开跑：目标会话自身不能在生成（父轮在跑 = 它自己会消费通知），
 * 且全局并发槽位未满（A-18 口径）。
 */
export function canStartContinuation(
  generatingSessionIds: readonly string[],
  sessionId: string,
  maxParallel: number = MAX_PARALLEL_GENERATIONS
): boolean {
  return (
    !generatingSessionIds.includes(sessionId) &&
    generatingSessionIds.length < maxParallel
  )
}
