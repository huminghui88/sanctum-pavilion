import { describe, expect, it } from "vitest"

import type { ConfirmRequest } from "@/lib/process-flow/types"

import {
  confirmNotificationPayload,
  DEFAULT_NOTIFICATION_SETTINGS,
  loadNotificationSettings,
  turnNotificationPayload,
} from "./notification-copy"

function request(extra: Partial<ConfirmRequest> = {}): ConfirmRequest {
  return {
    stepId: "step-1",
    kind: "change",
    title: "执行命令",
    detail: "git status\n工作目录：D:\\repo",
    ...extra,
  }
}

describe("notification settings", () => {
  it("缺省 / 坏值回默认开启", () => {
    expect(loadNotificationSettings(null)).toEqual(DEFAULT_NOTIFICATION_SETTINGS)
    expect(loadNotificationSettings({ version: 1, enabled: "no" })).toEqual(
      DEFAULT_NOTIFICATION_SETTINGS
    )
  })

  it("版本不符整体回默认（不做跨版本猜测）", () => {
    expect(loadNotificationSettings({ version: 2, enabled: false })).toEqual(
      DEFAULT_NOTIFICATION_SETTINGS
    )
  })

  it("读取关闭状态", () => {
    expect(loadNotificationSettings({ version: 1, enabled: false })).toEqual({
      version: 1,
      enabled: false,
    })
  })
})

describe("turn notification copy", () => {
  it("完成：标题 / 会话正文 / 轮次去重键", () => {
    const payload = turnNotificationPayload({
      taskId: "s-1",
      turnId: "m-9",
      sessionTitle: "整理部署清单",
      failed: false,
    })
    expect(payload).toEqual({
      taskId: "s-1",
      status: "completed",
      dedupeId: "m-9",
      title: "任务已完成",
      body: "任务：整理部署清单",
    })
  })

  it("失败与队列出队用不同标题", () => {
    expect(
      turnNotificationPayload({ taskId: "s-1", failed: true }).title
    ).toBe("任务出错")
    const queued = turnNotificationPayload({
      taskId: "s-1",
      failed: false,
      queued: true,
    })
    expect(queued.title).toBe("排队任务已完成")
    expect(queued.status).toBe("completed")
  })

  it("定时任务用独立标题（完成 / 失败）", () => {
    expect(
      turnNotificationPayload({ taskId: "s-1", failed: false, scheduled: true })
        .title
    ).toBe("定时任务已完成")
    expect(
      turnNotificationPayload({ taskId: "s-1", failed: true, scheduled: true })
        .title
    ).toBe("定时任务出错")
  })

  it("无会话标题时正文回退标题文案", () => {
    expect(
      turnNotificationPayload({ taskId: "s-1", sessionTitle: "  ", failed: false }).body
    ).toBe("任务已完成")
  })

  it("超长标题折叠空白并按字数裁切（含省略号）", () => {
    const payload = turnNotificationPayload({
      taskId: "s-1",
      sessionTitle: "长".repeat(300),
      failed: false,
    })
    const bodyChars = Array.from(payload.body)
    expect(bodyChars.length).toBeLessThanOrEqual(200)
    expect(bodyChars.at(-1)).toBe("…")
  })
})

describe("confirm notification copy", () => {
  it("change：权限确认 + detail 首行 + stepId 去重", () => {
    const payload = confirmNotificationPayload({ taskId: "s-1", req: request() })
    expect(payload).toMatchObject({
      taskId: "s-1",
      status: "permission_request",
      dedupeId: "step-1",
      title: "需要你的确认",
      body: "git status",
    })
  })

  it("change：detail 为空回退请求标题", () => {
    const payload = confirmNotificationPayload({
      taskId: "s-1",
      req: request({ detail: "" }),
    })
    expect(payload.body).toBe("执行命令")
  })

  it("plan：elicitation + 固定文案", () => {
    const payload = confirmNotificationPayload({
      taskId: "s-1",
      req: request({ stepId: "plan-1", kind: "plan", title: "计划审批" }),
    })
    expect(payload).toMatchObject({
      status: "elicitation_request",
      dedupeId: "plan-1",
      title: "计划等待确认",
      body: "请确认计划后继续执行",
    })
  })

  it("question：取首题提问，缺失时给兜底说明", () => {
    const withQuestion = confirmNotificationPayload({
      taskId: "s-1",
      req: request({
        kind: "question",
        title: "向用户提问",
        questions: [
          { question: "选哪个方案？", header: "方案", options: [] },
        ],
      }),
    })
    expect(withQuestion).toMatchObject({
      status: "elicitation_request",
      title: "需要你的回复",
      body: "选哪个方案？",
    })
    const empty = confirmNotificationPayload({
      taskId: "s-1",
      req: request({ kind: "question", questions: [] }),
    })
    expect(empty.body).toBe("请回答问题后继续执行")
  })
})
