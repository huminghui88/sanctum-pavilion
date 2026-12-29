import { useState } from "react"
import { cn } from "cn"
import type { LucideIcon } from "lucide-react"
import {
  AlertTriangle,
  ChevronDown,
  Folder,
  Globe,
  Hand,
  Lightbulb,
  ShieldCheck,
  Terminal,
  Bot,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Checkbox } from "@workspace/ui/components/checkbox"
import { CheckIcon } from "@workspace/ui/components/check-icon"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogCloseButton,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import {
  Popover,
  PopoverContent,
  PopoverItem,
  PopoverSeparator,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { permissionModes } from "@/lib/mock"
import { useWorkbench } from "@/lib/store"
import type { ModeId } from "@/lib/types"

export const MODE_ICONS: Record<ModeId, LucideIcon> = {
  confirm: Hand,
  auto: Bot,
  full: ShieldCheck,
}

/** Composer 底行的权限模式 chip + 计划模式 chip */
export function ModePicker() {
  const { composer, setComposer } = useWorkbench()
  const [open, setOpen] = useState(false)
  const [fullAccessOpen, setFullAccessOpen] = useState(false)
  const current =
    permissionModes.find((mode) => mode.id === composer.mode) ??
    permissionModes[2]
  const CurrentIcon = MODE_ICONS[current.id]
  // 完全访问是最高风险档：chip 本身就用警告色提示
  const risky = current.id === "full"

  const pickPermission = (mode: ModeId) => {
    if (mode === composer.mode) {
      setOpen(false)
      return
    }
    if (mode === "full") {
      // 完全访问需要安全确认后再启用
      setOpen(false)
      setFullAccessOpen(true)
      return
    }
    setComposer({ mode })
    setOpen(false)
  }

  const togglePlan = () => {
    setComposer({ plan: !composer.plan })
    setOpen(false)
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          className={cn(
            "group/chip flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-label font-medium outline-hidden transition-colors duration-(--duration-instant) ease-glass aria-expanded:bg-accent-strong",
            risky
              ? "border-status-warning/40 bg-status-warning/8 text-status-warning"
              : "border-border text-muted-foreground hover:border-input hover:bg-accent hover:text-foreground aria-expanded:border-input aria-expanded:text-foreground"
          )}
          aria-label="会话权限模式"
          title={`权限模式：${current.name}`}
        >
          <CurrentIcon className="size-4 shrink-0" />
          <span className="shrink-0 whitespace-nowrap @max-[36rem]:hidden">{current.name}</span>
          <ChevronDown
            className={cn(
              "size-3.5 opacity-70 transition-transform duration-(--duration-fast) ease-spring group-data-[state=open]/chip:rotate-180 @max-[36rem]:hidden",
              !risky && "text-subtle-foreground"
            )}
          />
        </PopoverTrigger>
        <PopoverContent className="w-64" side="top">
          {/* 计划模式：独立开关，可与权限模式并存 */}
          <PopoverItem active={composer.plan} onClick={togglePlan}>
            <Lightbulb className="size-4 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="block text-foreground">计划模式</span>
              <span className="block text-label text-subtle-foreground">
                编辑前先出计划，可与任何权限模式同时开启
              </span>
            </span>
            {composer.plan ? <CheckIcon /> : null}
          </PopoverItem>

          <PopoverSeparator className="mx-2 my-1" />

          {/* 权限模式：三选一 */}
          {permissionModes.map((mode) => {
            const Icon = MODE_ICONS[mode.id]
            const active = composer.mode === mode.id
            return (
              <PopoverItem
                key={mode.id}
                active={active}
                onClick={() => pickPermission(mode.id)}
              >
                <Icon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="block text-foreground">{mode.name}</span>
                  <span className="block text-label text-subtle-foreground">{mode.desc}</span>
                </span>
                {active ? <CheckIcon /> : null}
              </PopoverItem>
            )
          })}
        </PopoverContent>
      </Popover>

      {/* 计划开启后的独立 chip（点击关闭） */}
      {composer.plan ? (
        <Button
          variant="bare"
          onClick={() => setComposer({ plan: false })}
          title="点击关闭计划模式"
          aria-label="关闭计划模式"
          className="flex h-7 items-center gap-1.5 rounded-md border border-input bg-accent-strong px-2 text-label font-medium text-foreground transition-colors duration-(--duration-instant) ease-glass hover:bg-accent-strong-hover focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Lightbulb className="size-4" />
          <span className="@max-[36rem]:hidden">计划</span>
        </Button>
      ) : null}

      <FullAccessDialog
        open={fullAccessOpen}
        onOpenChange={setFullAccessOpen}
        onConfirm={() => {
          setComposer({ mode: "full" })
          setFullAccessOpen(false)
        }}
      />
    </>
  )
}

/** 启用完全访问前的安全确认弹窗 */
function FullAccessDialog({
  open,
  onOpenChange,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  const [acknowledged, setAcknowledged] = useState(false)

  const close = (next: boolean) => {
    onOpenChange(next)
    if (!next) {
      // 关闭时复位勾选，下次打开重新确认
      setTimeout(() => setAcknowledged(false), 200)
    }
  }

  const RISKS = [
    {
      icon: Folder,
      title: "文件和文件夹",
      desc: "读取、创建、修改和删除可访问的文件。",
    },
    {
      icon: Terminal,
      title: "终端命令",
      desc: "运行命令、安装软件或修改系统配置。",
    },
    {
      icon: Globe,
      title: "网络和应用",
      desc: "访问网络、发送数据，以及调用已连接的应用。",
    },
  ]

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          close(false)
        }
      }}
    >
      <DialogContent aria-describedby={undefined} className="w-[min(500px,calc(100vw-32px))]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <AlertTriangle className="size-[1.125rem] shrink-0 text-status-warning" />
            要启用完全访问吗？
          </DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>

        <DialogBody className="-mt-1">
          <p className="text-body-sm leading-relaxed text-muted-foreground">
            启用后，任务可以直接执行以下操作，无需逐次请求你确认。
          </p>

          <div className="lite divide-y divide-border overflow-hidden rounded-xl">
            {RISKS.map((risk) => {
              const Icon = risk.icon
              return (
                <div key={risk.title} className="flex items-start gap-3 px-4 py-3">
                  <Icon className="mt-0.5 size-[1.125rem] shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <p className="text-body-sm font-semibold text-foreground">
                      {risk.title}
                    </p>
                    <p className="mt-0.5 text-label leading-relaxed text-muted-foreground">
                      {risk.desc}
                    </p>
                  </div>
                </div>
              )
            })}
          </div>

          <p className="text-label leading-relaxed text-muted-foreground">
            这些操作可能造成数据丢失或泄露。请仅在信任任务内容时启用。你可以随时切回其他权限模式。
          </p>

          <label className="flex cursor-pointer items-center gap-2.5 text-body-sm text-foreground select-none">
            {/* 勾选框用中性实底（Checkbox 默认），朱砂只留给「确认启用」主操作 */}
            <Checkbox
              checked={acknowledged}
              // Radix 的 CheckedState 还包含 indeterminate，这里只认「已勾选」
              onCheckedChange={(checked) => setAcknowledged(checked === true)}
              className="shrink-0 cursor-pointer"
            />
            我已了解风险，并对自己的数据安全负责。
          </label>
        </DialogBody>

        <DialogFooter className="border-t-0 pt-0">
          <Button variant="ghost" onClick={() => close(false)}>
            取消
          </Button>
          <Button variant="destructive" disabled={!acknowledged} onClick={onConfirm}>
            确认启用
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
