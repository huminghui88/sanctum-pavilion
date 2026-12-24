import { describe, expect, it } from "vitest"

import type { ProcessStep } from "@/lib/process-flow/types"
import { buildEntries } from "./process-timeline"

/** 构造最小步骤（只关心 kind / stepId / payload，其余字段不影响分组） */
function step(
  kind: ProcessStep["kind"],
  stepId: string,
  payload: ProcessStep["payload"] = {}
): ProcessStep {
  return {
    stepId,
    kind,
    title: stepId,
    payload,
    text: "",
    status: "done",
    durationMs: 1,
    startedAt: 0,
  }
}

describe("buildEntries（轮内压缩分割线的位置）", () => {
  it("压缩步骤独立成条，前后同类工具组不被跨线合并", () => {
    const entries = buildEntries([
      step("file_read", "r1"),
      step("file_read", "r2"),
      step("compact", "k1", { trigger: "microcompact", tokensBefore: 90_000, tokensAfter: 40_000 }),
      step("file_read", "r3"),
      step("file_read", "r4"),
    ])
    // 压缩线把过程流切成两段：线前组 / 线后组各自只含本段步骤
    expect(entries.map((entry) => entry.type)).toEqual(["group", "compact", "group"])
    const [before, divider, after] = entries
    expect(before).toMatchObject({ type: "group", kind: "read" })
    expect(after).toMatchObject({ type: "group", kind: "read" })
    if (before.type !== "group" || divider.type !== "compact" || after.type !== "group") {
      throw new Error("分组结构不符")
    }
    expect(before.steps.map((item) => item.stepId)).toEqual(["r1", "r2"])
    expect(divider.step.stepId).toBe("k1")
    expect(after.steps.map((item) => item.stepId)).toEqual(["r3", "r4"])
  })

  it("多次压缩按真实步骤顺序保留（microcompact / reactive 各就各位）", () => {
    const entries = buildEntries([
      step("command", "c1"),
      step("compact", "k1", { trigger: "microcompact" }),
      step("command", "c2"),
      step("compact", "k2", { trigger: "reactive" }),
      step("command", "c3"),
    ])
    expect(entries.map((entry) => entry.type)).toEqual([
      "group",
      "compact",
      "group",
      "compact",
      "group",
    ])
    expect(
      entries
        .filter((entry) => entry.type === "compact")
        .map((entry) => entry.step.payload.trigger)
    ).toEqual(["microcompact", "reactive"])
  })

  it("无压缩时保持既有聚合行为", () => {
    const entries = buildEntries([
      step("file_read", "r1"),
      step("command", "c1"),
      step("file_read", "r2"),
      step("file_write", "w1"),
      step("file_write", "w2"),
    ])
    expect(entries.map((entry) => entry.type)).toEqual(["group", "group", "group", "group"])
    expect(entries.map((entry) => (entry.type === "group" ? entry.kind : "")).join(",")).toBe(
      "read,command,read,write"
    )
  })
})
