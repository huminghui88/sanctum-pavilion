import { describe, expect, it } from "vitest"

import {
  canStartContinuation,
  continuationRetrievalPlan,
  resolveContinuationTarget,
} from "./subagent-continuation"
import type { KnowledgeBase, ModelConfig, Project, Provider, Session } from "./types"

const model = (id: string, extra: Partial<ModelConfig> = {}): ModelConfig => ({
  id,
  modelId: id,
  category: "llm",
  enabled: true,
  ...extra,
})

const provider = (id: string, models: ModelConfig[], enabled = true): Provider => ({
  id,
  name: id,
  color: "#000",
  enabled,
  models,
})

const project = (id: string, extra: Partial<Project> = {}): Project => ({
  id,
  name: id,
  icon: "project",
  folders: [{ path: "/ws/a", primary: true }],
  ...extra,
})

const session = (extra: Partial<Session> = {}): Session => ({
  id: "s-1",
  title: "任务",
  projectId: "p-1",
  updatedAt: 1,
  status: "idle",
  messages: [],
  ...extra,
})

const prefs = { mode: "confirm" as const, plan: false, modelId: "m-default", thinking: "high" }

describe("resolveContinuationTarget", () => {
  it("沿用会话记录的模型 / 模式 / 计划 / 思考强度与项目工作区", () => {
    const target = resolveContinuationTarget(
      session({ modelId: "m-2", thinking: "low", mode: "auto", plan: true }),
      [provider("p", [model("m-1"), model("m-2")])],
      [project("p-1")],
      prefs
    )
    expect(target).toEqual({
      sessionId: "s-1",
      provider: provider("p", [model("m-1"), model("m-2")]),
      model: model("m-2"),
      mode: "auto",
      planMode: true,
      thinking: "low",
      workspaceRoots: ["/ws/a"],
      projectId: "p-1",
    })
  })

  it("会话无记录时回退全局偏好；记录的模型已停用时回退首个可用生成模型", () => {
    const fallbackPrefs = resolveContinuationTarget(
      session(),
      [provider("p", [model("m-default")])],
      [project("p-1")],
      prefs
    )
    expect(fallbackPrefs?.model.id).toBe("m-default")
    expect(fallbackPrefs?.mode).toBe("confirm")
    expect(fallbackPrefs?.thinking).toBe("high")

    const disabled = resolveContinuationTarget(
      session({ modelId: "m-dead" }),
      [provider("p", [model("m-dead", { enabled: false }), model("m-live")])],
      [],
      prefs
    )
    expect(disabled?.model.id).toBe("m-live")
    expect(disabled?.workspaceRoots).toEqual([])
    expect(disabled?.projectId).toBe("p-1")
  })

  it("没有可用生成模型（只有向量模型 / 全部停用）返回 null", () => {
    expect(
      resolveContinuationTarget(
        session(),
        [provider("p", [model("emb", { category: "embedding" })])],
        [],
        prefs
      )
    ).toBeNull()
    expect(
      resolveContinuationTarget(session(), [provider("p", [model("m")], false)], [], prefs)
    ).toBeNull()
  })
})

describe("continuationRetrievalPlan", () => {
  const bases: KnowledgeBase[] = [
    { id: "kb-1", name: "一", desc: "", recallPolicyId: null, docIds: [], folderIds: [], createdAt: 1 },
    { id: "kb-2", name: "二", desc: "", recallPolicyId: null, docIds: [], folderIds: [], createdAt: 1 },
  ]

  it("项目绑定优先；未绑定用全部知识库；没有任何知识库不检索", () => {
    expect(continuationRetrievalPlan(project("p-1", { knowledgeBaseIds: ["kb-2", "kb-x"] }), bases)).toEqual({
      mode: "auto",
      baseIds: ["kb-2"],
      requestedButUnavailable: false,
    })
    expect(continuationRetrievalPlan(project("p-1"), bases)).toEqual({
      mode: "auto",
      baseIds: ["kb-1", "kb-2"],
      requestedButUnavailable: false,
    })
    expect(continuationRetrievalPlan(null, bases).baseIds).toEqual(["kb-1", "kb-2"])
    expect(continuationRetrievalPlan(project("p-1"), [])).toEqual({
      mode: "none",
      baseIds: [],
      requestedButUnavailable: false,
    })
  })
})

describe("canStartContinuation", () => {
  it("目标会话自己在生成时不开续轮（父轮会自己消费通知）", () => {
    expect(canStartContinuation(["s-1"], "s-1")).toBe(false)
    expect(canStartContinuation(["s-2"], "s-1")).toBe(true)
    expect(canStartContinuation([], "s-1")).toBe(true)
  })

  it("全局并发槽位按 A-18 口径（默认 3）", () => {
    expect(canStartContinuation(["s-2", "s-3"], "s-1")).toBe(true)
    expect(canStartContinuation(["s-2", "s-3", "s-4"], "s-1")).toBe(false)
    expect(canStartContinuation(["s-2", "s-3", "s-4"], "s-1", 4)).toBe(true)
  })
})
