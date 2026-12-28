import { MessagesSquare, ShieldAlert } from "lucide-react"

import { Switch } from "@workspace/ui/components/switch"
import { useLocalStateWith } from "@/lib/local-store"
import {
  parseSessionControlSettings,
  SESSION_CONTROL_SETTINGS_KEY,
} from "@/lib/session-control"
import type { SessionControlSettings } from "@/lib/types"
import { GroupTitle, PanelTitle } from "../settings-page"

/**
 * 设置页「会话控制」面板（B-15）：能力门控默认关闭。
 * 开启后模型工具面出现 list_sessions / send_to_session / wait_sessions，
 * 系统提示词同步增加「# 会话控制」段；关闭后新轮次立即移除。
 */
export function SessionControlPanel() {
  const [settings, setSettings] = useLocalStateWith<SessionControlSettings>(
    SESSION_CONTROL_SETTINGS_KEY,
    parseSessionControlSettings
  )
  return (
    <>
      <PanelTitle
        title="会话控制"
        desc="允许智能体查看其它会话、向目标会话投递消息并等待结果（对标 ZCode session-control）。工具默认关闭；开启后模型仍受权限模式与审批约束。"
      />

      <GroupTitle title="能力开关" />
      <div className="lite overflow-hidden rounded-xl">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-4">
          <div className="min-w-[10rem] flex-1">
            <p className="flex items-center gap-1.5 text-body-sm font-semibold text-foreground">
              <MessagesSquare className="size-4 text-muted-foreground" />
              允许智能体操作其它会话
            </p>
            <p className="mt-1 text-body-sm leading-relaxed text-subtle-foreground">
              开启后模型可使用 list_sessions（标题子串列会话）、send_to_session（投递消息，
              中风险操作按权限模式审批）、wait_sessions（按 operation 等待，完成快照带最后回复）；
              关闭后三个工具从工具面移除，已投递的目标轮次不受影响。
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              checked={settings.enabled}
              onCheckedChange={(checked) =>
                setSettings((prev) => ({ ...prev, enabled: checked }))
              }
              aria-label="允许智能体操作其它会话"
            />
          </div>
        </div>
      </div>

      <GroupTitle title="运行边界" />
      <div className="lite flex gap-3 rounded-xl px-5 py-4">
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-status-warning" />
        <div className="min-w-0 text-body-sm leading-relaxed text-subtle-foreground">
          <p className="font-semibold text-foreground">目标会话无人值守运行</p>
          <ul className="mt-1.5 list-disc space-y-1 pl-4">
            <li>
              目标轮次固定按 confirm 模式执行且不弹审批卡：低风险工具与项目已允许规则放行，
              需要审批的命令 / 写入会被跳过，并在 wait 结果中标记 attention。
            </li>
            <li>
              目标会话使用自己的模型与工作区，但不继承当前轮的计划模式；跨会话同步适合
              结论、摘要与只读分析，不适合依赖交互审批的写操作。
            </li>
            <li>
              不能等待当前会话自己（self_wait）；取消等待不会停止目标会话。操作表仅在
              本次应用运行期间保留，重启后 wait 会返回 unknown。
            </li>
          </ul>
        </div>
      </div>
    </>
  )
}
