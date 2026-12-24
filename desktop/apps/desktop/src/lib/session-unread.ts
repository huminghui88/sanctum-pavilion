/**
 * 会话未读判定（B-17）。
 *
 * 对标 ZCode 的终态未读口径（`resolveTerminalUnreadSignal`）：
 * - 只有「后台正常完成」与「失败」产生未读；用户主动停止 / 打断不算；
 * - 用户正在看的会话不产生未读（ZCode 前台完成只在离开窗口时补写，
 *   方寸阁是单窗口本地应用，简化为「当前选中即视为在看」）；
 * - 已有未读 marker 时不重复写入（打开会话才会清除）。
 *
 * 判定挂在 store `updateMessage` 的消息状态转换上：所有轮次入口
 * （主会话 / 定时任务 / 会话控制 / 子代理续轮）最终都会把 assistant
 * 消息从 pending / streaming 推到 done / error。
 */
import type { MessageStatus } from "@/lib/types"

export type ShouldMarkUnreadInput = {
  /** 更新前的消息状态（消息不存在时为 undefined） */
  fromStatus?: MessageStatus
  /** 本次 patch 写入的状态（未写状态时为 undefined） */
  toStatus?: MessageStatus
  /** 本轮是否被用户中断（`stats.interrupted`） */
  interrupted?: boolean
  /** 会话是否是当前选中（正在查看） */
  viewed: boolean
  /** 是否已经有未读 marker */
  alreadyUnread: boolean
}

export function shouldMarkUnread(input: ShouldMarkUnreadInput): boolean {
  if (input.viewed || input.alreadyUnread || input.interrupted) {
    return false
  }
  if (input.toStatus !== "done" && input.toStatus !== "error") {
    return false
  }
  return input.fromStatus === "pending" || input.fromStatus === "streaming"
}
