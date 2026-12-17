import * as React from "react"
import { cn } from "cn"
import { Ban, Bot, ChevronDown, Settings2 } from "lucide-react"

import { CheckIcon } from "@workspace/ui/components/check-icon"
import {
  Popover,
  PopoverContent,
  PopoverItem,
  PopoverSeparator,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { readStored } from "@/lib/local-store"
import { useWorkbench } from "@/lib/store"
import type { Expert } from "@/lib/types"

/** 专家列表装载（A-03）：kv 持久化（async）；设置浮层关闭后重拉，保证设置页的
 * 增删改立即反映到 chip（仿 composer 的 useComposerSkills 范式） */
function useComposerExperts(): Expert[] {
  const settingsSection = useWorkbench().settingsSection
  const [experts, setExperts] = React.useState<Expert[]>([])
  React.useEffect(() => {
    let alive = true
    void readStored("fangcun-experts").then((stored) => {
      if (!alive) {
        return
      }
      setExperts(Array.isArray(stored) ? (stored as Expert[]) : [])
    })
    return () => {
      alive = false
    }
  }, [settingsSection])
  return experts
}

/**
 * Composer 底行的专家选择 chip（A-03）：选中态随会话记录（chat-view 隔离/回显链路）；
 * persona 由后端按 id 读 kv 注入系统提示词——专家被删除时后端取不到、chip 回退
 * 无专家文案，会话自然落回默认人格。
 */
export function ExpertPicker() {
  const { composer, setComposer, openSettings } = useWorkbench()
  const experts = useComposerExperts()
  const [open, setOpen] = React.useState(false)
  // 选中项按列表命中显示；未命中（专家已删除）回退「专家」无选中态
  const current = experts.find((expert) => expert.id === composer.expertId)
  const picked = (id: string | null) => {
    setComposer({ expertId: id })
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={cn(
          "group/chip flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-label font-medium outline-none transition-colors duration-(--duration-instant) ease-glass aria-expanded:bg-surface-selected",
          current
            ? "border-border-strong bg-surface-selected text-text-1"
            : "border-border text-text-2 hover:border-border-strong hover:bg-surface-hover hover:text-text-1 aria-expanded:border-border-strong aria-expanded:text-text-1"
        )}
        aria-label="选择专家"
      >
        <Bot className="size-4 shrink-0" />
        <span className="max-w-24 shrink-0 truncate whitespace-nowrap">
          {current?.name ?? "专家"}
        </span>
        <ChevronDown className="size-3.5 text-text-3 opacity-70 transition-transform duration-(--duration-fast) ease-spring group-data-[state=open]/chip:rotate-180" />
      </PopoverTrigger>
      <PopoverContent className="w-72" side="top" align="start">
        {experts.length === 0 ? (
          <div className="px-3 py-2 text-label text-text-3">
            还没有专家，在设置 → 扩展 → 专家里创建领域 Agent 后可在此选用
          </div>
        ) : (
          experts.map((expert) => {
            const active = composer.expertId === expert.id
            return (
              <PopoverItem key={expert.id} active={active} onClick={() => picked(expert.id)}>
                <Bot className="size-4 shrink-0 text-text-2" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-text-1">{expert.name}</span>
                  {expert.desc ? (
                    <span className="block truncate text-label text-text-3">
                      {expert.desc}
                    </span>
                  ) : null}
                </span>
                {active ? <CheckIcon /> : null}
              </PopoverItem>
            )
          })
        )}

        <PopoverSeparator className="mx-2 my-1" />

        {/* 清除项：回到「方寸阁通用助手」默认人格 */}
        <PopoverItem
          active={!composer.expertId}
          onClick={() => picked(null)}
        >
          <Ban className="size-4 shrink-0 text-text-3" />
          <span className="min-w-0 flex-1">
            <span className="block text-text-1">不使用专家</span>
          </span>
          {!composer.expertId ? <CheckIcon /> : null}
        </PopoverItem>

        <PopoverItem
          onClick={() => {
            setOpen(false)
            openSettings("experts")
          }}
        >
          <Settings2 className="size-4 shrink-0 text-text-3" />
          <span className="min-w-0 flex-1">
            <span className="block text-text-1">管理专家…</span>
          </span>
        </PopoverItem>
      </PopoverContent>
    </Popover>
  )
}
