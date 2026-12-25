import * as React from "react"
import { useEffect, useMemo, useState } from "react"
import { getVersion } from "@tauri-apps/api/app"
import { listen } from "@tauri-apps/api/event"
import { cn } from "cn"
import {
  AlertTriangle,
  ArrowLeft,
  Blocks,
  Brain,
  BookOpen,
  Boxes,
  CalendarClock,
  ChartColumn,
  Check,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  Globe,
  GripVertical,
  Info,
  Loader2,
  Lock,
  MessagesSquare,
  Network,
  Palette,
  Pencil,
  Plus,
  Radar,
  RefreshCw,
  Scissors,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
  Zap,
} from "lucide-react"

import { AutomationsPanel } from "@/components/settings/automation/automations-panel"
import { DataBackupSection } from "@/components/settings/data-backup"
import { MemoryPanel } from "@/components/settings/extension/memory-panel"
import { PermissionsPanel } from "@/components/settings/extension/permissions-panel"
import { SessionControlPanel } from "@/components/settings/extension/session-control-panel"
import { SkillsPanel } from "@/components/settings/extension/skills-panel"
import { SubagentsPanel } from "@/components/settings/extension/subagents-panel"
import { WebPanel } from "@/components/settings/extension/web-panel"
import { KnowledgeBasesPanel } from "@/components/settings/knowledge/knowledge-bases-panel"
import { KnowledgeDocsPanel } from "@/components/settings/knowledge/knowledge-docs-panel"
import { ChunkPoliciesPanel } from "@/components/settings/knowledge/chunk-policies-panel"
import { RecallPoliciesPanel } from "@/components/settings/knowledge/recall-policies-panel"
import { UsagePanel } from "@/components/settings/usage-panel"

import { LiquidBrandLogo } from "@/components/liquid-brand-logo"
import { ErrorBoundary } from "@/components/error-boundary"
import { readBootLog, type BootLogEntry } from "@/lib/boot-log"
import { SETTINGS_MODEL_PANE_HEIGHT_CLASS } from "@/lib/layout"
import { settingsColumnClass } from "@/lib/settings-layout"
import { useTheme, type Palette as PaletteId, type Theme, type UiScale } from "@/components/theme-provider"
import { useToast } from "@/components/toast"
import {
  PopoverSelect,
  type PopoverSelectOption,
} from "@/components/popover-select"
import { Button } from "@workspace/ui/components/button"
import { Badge } from "@workspace/ui/components/badge"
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
import { Input } from "@workspace/ui/components/input"
import { Popover, PopoverContent, PopoverItem, PopoverTrigger } from "@workspace/ui/components/popover"
import { Switch } from "@workspace/ui/components/switch"
import { fetchRemoteModels, testModelConnection } from "@/lib/model-service"
import type { RemoteModel } from "@/lib/model-service"
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT,
  effectiveContextWindow,
  usesDefaultContextWindow,
} from "@/lib/model-limits"
import {
  renderReasoningMapping,
  thinkingPresetById,
  thinkingPresetGroups,
  validateReasoningMapping,
} from "@/lib/model-thinking"
import { useWorkbench, type SettingsSectionId } from "@/lib/store"
import {
  closeBehaviorState,
  pickDirectory,
  setCloseBehavior,
  storageInfo,
  storageMigrate,
  type CloseBehavior,
  type StorageInfo,
} from "@/lib/tauri"
import { CLOSE_BEHAVIOR_CHANGED_EVENT } from "@/lib/shell-events"
import { useLocalStateWith } from "@/lib/local-store"
import {
  loadNotificationSettings,
  NOTIFICATION_SETTINGS_KEY,
  type NotificationSettings,
} from "@/lib/notification-copy"
import { isGenerativeModel } from "@/lib/types"
import type {
  EmbeddingModality,
  ModelCategory,
  ModelConfig,
  OcrLanguage,
  Provider,
} from "@/lib/types"

const SECTIONS: {
  group: string
  items: { id: SettingsSectionId; name: string; icon: typeof Settings2 }[]
}[] = [
  {
    group: "基础设置",
    items: [
      { id: "general", name: "常规", icon: Settings2 },
      { id: "appearance", name: "外观", icon: Palette },
      { id: "models", name: "模型", icon: Boxes },
      { id: "usage", name: "用量", icon: ChartColumn },
    ],
  },
  {
    group: "知识大脑",
    items: [
      { id: "knowledge-bases", name: "知识库", icon: BookOpen },
      { id: "knowledge-docs", name: "知识文档", icon: FolderOpen },
      { id: "chunk-policies", name: "切片策略", icon: Scissors },
      { id: "recall-policies", name: "召回策略", icon: Radar },
    ],
  },
  {
    group: "扩展管理",
    items: [
      { id: "skills", name: "技能", icon: Blocks },
      { id: "web", name: "联网", icon: Globe },
      { id: "permissions", name: "权限", icon: ShieldCheck },
      { id: "subagents", name: "子代理", icon: Network },
      { id: "session-control", name: "会话控制", icon: MessagesSquare },
      { id: "memory", name: "记忆", icon: Brain },
    ],
  },
  {
    group: "自动化",
    items: [{ id: "automations", name: "定时任务", icon: CalendarClock }],
  },
  {
    group: "系统",
    items: [{ id: "about", name: "关于", icon: Info }],
  },
]

const THEME_OPTIONS: PopoverSelectOption<Theme>[] = [
  { value: "dark", label: "暗黑", desc: "默认主题" },
  { value: "light", label: "明亮", desc: "纯白纸面" },
  { value: "system", label: "跟随系统", desc: "自动切换" },
]

const UI_SCALE_OPTIONS: PopoverSelectOption<string>[] = [
  { value: "0.5", label: "50%" },
  { value: "0.75", label: "75%" },
  { value: "1", label: "100%（默认）" },
  { value: "1.25", label: "125%" },
  { value: "1.5", label: "150%" },
]

const CLOSE_BEHAVIOR_OPTIONS: PopoverSelectOption<CloseBehavior>[] = [
  { value: "ask", label: "每次询问", desc: "关闭时选择隐藏或退出" },
  { value: "hide", label: "隐藏到托盘", desc: "后台继续运行，任务不中断" },
  { value: "exit", label: "退出应用", desc: "关闭窗口即结束进程" },
]

/** 设置页：占满屏幕（无侧栏），左侧导航 + 右侧内容，「返回工作区」回主页。
 * initialSection：从其他视图直达时定位到的分区（模型选择 / 附加菜单入口）。 */
export function SettingsPage({
  onBack,
  initialSection,
}: {
  onBack: () => void
  initialSection?: SettingsSectionId
}) {
  const [active, setActive] = useState<SettingsSectionId>(initialSection ?? "general")

  return (
    <div className="flex h-full min-h-0 w-full">
      {/* 左侧导航（窗口较窄时收窄为紧凑栏，把宽度让给内容） */}
      <aside className="relative flex w-[8.75rem] shrink-0 flex-col overflow-hidden border-r border-border bg-surface-1 min-[900px]:w-[14.75rem]">
        <div className="px-2 pt-3 pb-1">
          <button
            type="button"
            onClick={onBack}
            className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2 text-left transition-colors outline-none hover:bg-surface-hover focus-visible:bg-surface-hover"
          >
            <ArrowLeft className="size-4 shrink-0 text-text-2" />
            <span className="text-body-sm font-semibold text-text-1">
              返回工作区
            </span>
          </button>
        </div>

        <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {SECTIONS.map((group) => (
            <div key={group.group} className="mt-2">
              <p className="px-2 py-1.5 text-label font-semibold text-text-3">
                {group.group}
              </p>
              <div className="flex flex-col gap-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon
                  const isActive = active === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setActive(item.id)}
                      className={cn(
                        "flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2 text-left transition-colors outline-none hover:bg-surface-hover focus-visible:bg-surface-hover",
                        isActive && "bg-surface-selected hover:bg-surface-selected-hover"
                      )}
                    >
                      <Icon
                        className={cn(
                          "size-4 shrink-0",
                          isActive
                            ? "text-accent"
                            : "text-text-2"
                        )}
                      />
                      <span
                        className={cn(
                          "flex-1 text-body-sm font-semibold",
                          isActive
                            ? "text-text-1"
                            : "text-text-2"
                        )}
                      >
                        {item.name}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </nav>
      </aside>

      {/* 右侧内容：main 为外层查询容器（可用宽）/ 内层内容列为分档容器（面板列宽） */}
      <main className="@container relative min-w-0 flex-1 overflow-y-auto">
        <ErrorBoundary
          scope="settings"
          resetKeys={[active]}
          variant="panel"
          className="min-h-full"
        >
          <div className="mx-auto w-full px-5 py-5 min-[900px]:px-7 min-[900px]:py-8 @min-[100rem]:px-9 @min-[100rem]:py-9">
            <div className={cn("@container", settingsColumnClass(active))}>
              {active === "general" ? <GeneralPanel /> : null}
              {active === "appearance" ? <AppearancePanel /> : null}
              {active === "models" ? <ModelsPanel /> : null}
              {active === "usage" ? <UsagePanel /> : null}
              {active === "knowledge-bases" ? <KnowledgeBasesPanel /> : null}
              {active === "knowledge-docs" ? <KnowledgeDocsPanel /> : null}
              {active === "chunk-policies" ? <ChunkPoliciesPanel /> : null}
              {active === "recall-policies" ? <RecallPoliciesPanel /> : null}
              {active === "skills" ? <SkillsPanel /> : null}
              {active === "web" ? <WebPanel /> : null}
              {active === "permissions" ? <PermissionsPanel /> : null}
              {active === "subagents" ? <SubagentsPanel /> : null}
              {active === "session-control" ? <SessionControlPanel /> : null}
              {active === "memory" ? <MemoryPanel /> : null}
              {active === "automations" ? <AutomationsPanel /> : null}
              {active === "about" ? <AboutPanel /> : null}
            </div>
          </div>
        </ErrorBoundary>
      </main>
    </div>
  )
}

/* ============ 内容面板 ============ */

export function PanelTitle({ title, desc }: { title: string; desc?: string }) {
  return (
    <header className="mb-5">
      <h1 className="font-heading text-title font-semibold tracking-[0.01em] text-text-1">
        {title}
      </h1>
      {desc ? (
        <p className="mt-1.5 text-body-sm text-text-2">{desc}</p>
      ) : null}
    </header>
  )
}

export function GroupTitle({ title, desc }: { title: string; desc?: string }) {
  return (
    <div className="mb-2 mt-7 first:mt-0">
      <h2 className="text-title-sm font-bold text-text-1">{title}</h2>
      {desc ? (
        <p className="mt-1 text-body-sm text-text-3">{desc}</p>
      ) : null}
    </div>
  )
}

export function SettingRow({
  label,
  desc,
  children,
}: {
  label: string
  desc?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-border px-5 py-4 last:border-b-0">
      {/* 说明区保留最小宽度：空间不足时整行换行，而不是把文字挤没 */}
      <div className="min-w-[10rem] flex-1">
        <p className="text-body-sm font-semibold text-text-1">
          {label}
        </p>
        {desc ? (
          <p className="mt-1 text-body-sm leading-relaxed text-text-3">
            {desc}
          </p>
        ) : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

export function GroupCard({ children }: { children: React.ReactNode }) {
  return (
    <div className="lite overflow-hidden rounded-xl">{children}</div>
  )
}

function GeneralPanel() {
  const { toast } = useToast()
  const [info, setInfo] = React.useState<StorageInfo | null>(null)
  const [draftPath, setDraftPath] = useState("")
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [migrating, setMigrating] = useState(false)
  /** B-21：三态关闭策略（Rust 为权威值；trayReady=false 时仅展示退出应用） */
  const [closeBehavior, setCloseBehaviorValue] = useState<CloseBehavior>("ask")
  const [trayReady, setTrayReady] = useState(true)
  const [savingClose, setSavingClose] = useState(false)
  /** B-22：任务通知偏好（kv fangcun-notifications；默认开启） */
  const [notificationSettings, setNotificationSettings] =
    useLocalStateWith<NotificationSettings>(
      NOTIFICATION_SETTINGS_KEY,
      loadNotificationSettings
    )

  // 挂载时读取真实存储根；读取成功后同步草稿为当前路径
  React.useEffect(() => {
    let alive = true
    storageInfo()
      .then((res) => {
        if (!alive) return
        setInfo(res)
        setDraftPath(res.root)
      })
      .catch((error) => {
        if (!alive) return
        toast("danger", "读取存储路径失败", String((error as Error).message ?? error))
      })
    return () => {
      alive = false
    }
  }, [toast])

  // B-21：三态关闭策略由 Rust 持有；设置页只展示 / 写入权威值。
  // 弹窗「记住我的选择」后 Rust 发 close-behavior-changed，这里据此刷新。
  React.useEffect(() => {
    let alive = true
    let disposed = false
    let unlisten: (() => void) | undefined
    const load = () => {
      closeBehaviorState()
        .then((state) => {
          if (!alive) return
          setCloseBehaviorValue(state.behavior)
          setTrayReady(state.trayReady)
        })
        .catch(() => {
          // 非 Tauri 环境 / 旧后端：保留默认值，控件仍可展示
        })
    }
    load()
    void listen(CLOSE_BEHAVIOR_CHANGED_EVENT, load)
      .then((stop) => {
        if (disposed) {
          stop()
        } else {
          unlisten = stop
        }
      })
      .catch(() => {})
    return () => {
      alive = false
      disposed = true
      unlisten?.()
    }
  }, [])

  const changeCloseBehavior = async (next: CloseBehavior) => {
    if (savingClose) return
    const previous = closeBehavior
    setSavingClose(true)
    setCloseBehaviorValue(next)
    try {
      await setCloseBehavior(next)
    } catch (error) {
      setCloseBehaviorValue(previous)
      toast("danger", "保存窗口设置失败", String((error as Error).message ?? error))
    } finally {
      setSavingClose(false)
    }
  }

  const current = info?.root ?? ""
  const dirty = !!info && draftPath !== current

  /** 通过系统资源管理器选择新的存储根目录 */
  const pickFolder = async () => {
    try {
      const picked = await pickDirectory()
      if (picked) setDraftPath(picked)
    } catch (error) {
      toast("danger", "打开文件夹选择失败", String((error as Error).message ?? error))
    }
  }

  const restoreDefault = () => {
    if (info) setDraftPath(info.defaultRoot)
    setConfirmOpen(true)
  }

  const doMigrate = async () => {
    setConfirmOpen(false)
    setMigrating(true)
    try {
      // 成功后后端复制 data → 写锚点 → 重启应用；Promise 通常不 resolve
      await storageMigrate(draftPath)
    } catch (error) {
      setMigrating(false)
      toast("danger", "存储路径迁移失败", String((error as Error).message ?? error))
    }
  }

  return (
    <>
      <PanelTitle title="常规" desc="基础偏好与数据存储。" />

      <GroupTitle title="通知" />
      <GroupCard>
        <SettingRow
          label="任务通知"
          desc="任务完成、失败或等待确认时发送系统通知；窗口在前台时不打扰，点击通知回到对应任务。"
        >
          <Switch
            checked={notificationSettings.enabled}
            onCheckedChange={(enabled) =>
              setNotificationSettings((prev) => ({ ...prev, enabled }))
            }
            aria-label="任务通知"
          />
        </SettingRow>
      </GroupCard>

      <GroupTitle title="窗口" />
      <GroupCard>
        <SettingRow
          label="关闭窗口时"
          desc={
            trayReady
              ? "选择默认行为；隐藏到托盘后，进行中的任务会继续运行。"
              : "当前系统托盘不可用，关闭窗口将直接退出应用。"
          }
        >
          {trayReady ? (
            <PopoverSelect
              value={closeBehavior}
              options={CLOSE_BEHAVIOR_OPTIONS}
              onChange={(value) => void changeCloseBehavior(value)}
            />
          ) : (
            <div className="field-surface flex h-9 min-w-[9.375rem] items-center rounded-lg px-3 text-body-sm text-text-3">
              退出应用
            </div>
          )}
        </SettingRow>
      </GroupCard>

      <GroupTitle title="数据" />
      <GroupCard>
        <div className="@container flex flex-wrap items-start justify-between gap-x-6 gap-y-3 px-5 py-4">
          <div className="min-w-[11rem] max-w-[18.75rem] flex-1">
            <p className="text-body-sm font-bold text-text-1">
              数据存储路径
            </p>
            <p className="mt-1 text-body-sm leading-relaxed text-text-3">
              应用数据的根目录，默认为程序所在目录。其下
              <span className="text-text-2"> data/ </span>为稳定数据（会话、知识库、文档原件），
              <span className="text-text-2"> cache/ </span>为可重建缓存。修改后会把稳定数据复制到新位置、
              在新位置重建缓存并清理旧数据，<span className="text-text-2">需重启应用生效</span>。
            </p>
            {info?.isCustom && !migrating && (
              <button
                type="button"
                onClick={restoreDefault}
                className="mt-1.5 text-body-xs font-medium text-accent underline-offset-2 hover:underline"
              >
                恢复默认路径（程序目录）
              </button>
            )}
          </div>
          {/* 与说明并排时靠右对齐；换到下一行时改为靠左 */}
          <div className="flex w-full shrink-0 flex-col items-start gap-1.5 @md:w-[24rem] @md:items-end @min-[48rem]:w-[26rem]">
            <div className="field-surface flex h-9 w-full items-center gap-2 rounded-lg px-3">
              {migrating ? (
                <Loader2 className="size-4 shrink-0 animate-spin text-text-2" />
              ) : (
                <Folder className="size-4 shrink-0 text-text-2" />
              )}
              <span
                className="truncate text-body-sm text-text-1"
                title={draftPath || (info ? "" : "读取中…")}
              >
                {migrating
                  ? "迁移中，应用即将重启…"
                  : draftPath || (info ? "" : "读取中…")}
              </span>
            </div>
            <div className="flex w-full justify-start gap-1.5 @md:justify-end">
              <Button
                variant="secondary"
                size="xs"
                disabled={!info || migrating}
                onClick={pickFolder}
              >
                选择文件夹
              </Button>
              <Button
                size="xs"
                disabled={!dirty || migrating}
                onClick={() => setConfirmOpen(true)}
              >
                保存
              </Button>
            </div>
          </div>
        </div>
      </GroupCard>

      <DataBackupSection />

      {migrating && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/45">
          <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-popover px-8 py-6 text-center shadow-lg">
            <Loader2 className="size-6 animate-spin text-accent" />
            <p className="text-body-sm font-bold text-text-1">正在迁移数据…</p>
            <p className="max-w-[18rem] text-body-xs leading-relaxed text-text-3">
              稳定数据正在复制到新位置，完成后应用会自动重启。请勿关闭窗口。
            </p>
          </div>
        </div>
      )}

      {confirmOpen && info && (
        <Dialog open onOpenChange={(open) => !open && setConfirmOpen(false)}>
          <DialogContent aria-describedby={undefined} className="w-[min(26rem,calc(100vw-2rem))]">
            <DialogHeader>
              <DialogTitle>确认迁移存储路径</DialogTitle>
              <DialogClose asChild>
                <DialogCloseButton />
              </DialogClose>
            </DialogHeader>
            <DialogBody className="gap-3">
              <div className="flex items-start gap-2.5 rounded-lg bg-surface-2 px-3 py-2.5">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-warning" />
                <p className="text-body-sm leading-relaxed text-text-2">
                  将把稳定数据复制到新位置、在新位置重建缓存并清理旧数据，随后
                  <span className="font-bold text-text-1">重启应用</span>。迁移期间请勿关闭窗口。
                </p>
              </div>
              <div className="space-y-1 text-body-sm">
                <p className="text-text-3">当前路径</p>
                <p className="break-all text-text-1">{current}</p>
                <p className="mt-1.5 text-text-3">新路径</p>
                <p className="break-all text-accent">{draftPath}</p>
              </div>
            </DialogBody>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="ghost">取消</Button>
              </DialogClose>
              <Button onClick={doMigrate}>开始迁移</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}

/** 主题迷你预览色板（硬编码各明暗主题的关键色，不受当前全局主题影响） */
/** 纸面、文字与容器固定为原「纯色」配色的中性基座——配色不改动它们 */
const THEME_BASE_PREVIEWS: Record<"light" | "dark", Omit<PreviewPalette, "accent">> = {
  light: {
    name: "宣纸", sub: "明亮主题 · 纯白纸面", badge: "明亮",
    bg: "#ffffff", panel: "#f7f7f7", panelLine: "rgba(0,0,0,.11)",
    text: "rgba(17,17,17,.95)", text2: "rgba(86,86,86,.75)",
    chip: "#ffffff", field: "#f2f2f2", fieldLine: "rgba(0,0,0,.22)",
  },
  dark: {
    name: "玄墨", sub: "暗色主题 · 纯黑墨底", badge: "暗黑",
    bg: "#0a0a0a", panel: "#141414", panelLine: "rgba(255,255,255,.09)",
    text: "rgba(242,242,242,.95)", text2: "rgba(184,184,184,.7)",
    chip: "#1c1c1c", field: "#101010", fieldLine: "rgba(255,255,255,.18)",
  },
}

/** 各配色方案只决定强调色（按钮、图标等组件）：明暗两套取值 */
const PALETTE_ACCENTS: Record<PaletteId, { light: string; dark: string }> = {
  caramel: { light: "#b5371a", dark: "#ec6238" },
  mono: { light: "#1a1a1a", dark: "#e8e8e8" },
  forest: { light: "#226f4a", dark: "#2f7d57" },
}

/** 各配色方案下的主题预览色板：亮/暗两套，缩略图始终显示目标主题的样子 */
const PALETTE_PREVIEWS: Record<PaletteId, { light: PreviewPalette; dark: PreviewPalette }> = {
  caramel: {
    light: { ...THEME_BASE_PREVIEWS.light, accent: PALETTE_ACCENTS.caramel.light },
    dark: { ...THEME_BASE_PREVIEWS.dark, accent: PALETTE_ACCENTS.caramel.dark },
  },
  mono: {
    light: { ...THEME_BASE_PREVIEWS.light, accent: PALETTE_ACCENTS.mono.light },
    dark: { ...THEME_BASE_PREVIEWS.dark, accent: PALETTE_ACCENTS.mono.dark },
  },
  forest: {
    light: { ...THEME_BASE_PREVIEWS.light, accent: PALETTE_ACCENTS.forest.light },
    dark: { ...THEME_BASE_PREVIEWS.dark, accent: PALETTE_ACCENTS.forest.dark },
  },
}

type PreviewPalette = {
  name: string; sub: string; badge: string
  bg: string; panel: string; panelLine: string
  text: string; text2: string; chip: string; field: string; fieldLine: string; accent: string
}

const PALETTE_OPTIONS: PopoverSelectOption<PaletteId>[] = [
  { value: "caramel", label: "焦糖", desc: "朱砂强调色 · 默认" },
  { value: "mono", label: "纯色", desc: "黑白灰强调色 · 极简" },
  { value: "forest", label: "森林", desc: "苔绿强调色 · 自然" },
]

/** 单张主题预览卡：迷你工作台缩影（品牌位/渐变按钮/chip/列表/composer），点击切换主题 */
function ThemePreviewCard({
  palette,
  active,
  onSelect,
}: {
  palette: PreviewPalette
  active: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={active}
      className={cn(
        "lite flex min-w-0 cursor-pointer flex-col gap-3 rounded-xl p-3 text-left transition-all outline-none",
        active
          ? "border-[color-mix(in_srgb,var(--accent)_55%,transparent)] shadow-[0_0_0_1px_color-mix(in_srgb,var(--accent)_35%,transparent)]"
          : "hover:bg-surface-hover"
      )}
    >
      {/* 卡头：名称 + 角标 */}
      <div className="flex items-center justify-between gap-2 px-1">
        <div className="min-w-0 leading-tight">
          <p className="truncate text-body-sm font-bold text-text-1">
            {palette.name}
          </p>
          <p className="mt-0.5 truncate text-label text-text-3">
            {palette.sub}
          </p>
        </div>
        {active ? (
          <span className="shrink-0 rounded-md bg-accent-fill px-2 py-0.5 text-caption font-semibold text-on-accent">
            当前生效
          </span>
        ) : (
          <span className="shrink-0 rounded-md border border-border bg-surface-2 px-2 py-0.5 text-caption font-medium text-text-3">
            {palette.badge}
          </span>
        )}
      </div>

      {/* 迷你工作台缩影（该主题配色） */}
      <div
        className="rounded-lg p-2.5"
        style={{ background: palette.bg, border: `1px solid ${palette.panelLine}` }}
      >
        {/* 品牌行 */}
        <div className="flex items-center gap-1.5">
          <span className="size-4 rounded-sm" style={{ background: palette.accent }} />
          <span className="h-1.5 w-9 rounded-full" style={{ background: palette.text2 }} />
        </div>
        {/* 按钮行 */}
        <div className="mt-2 flex items-center gap-1.5">
          <span className="flex h-5 items-center rounded-md px-2 text-caption font-semibold text-white" style={{ background: palette.accent }}>
            新建任务
          </span>
          <span
            className="flex h-5 items-center rounded-full px-2 text-caption font-semibold"
            style={{ background: palette.chip, color: palette.text2 }}
          >
            完全访问
          </span>
        </div>
        {/* 列表条 */}
        <div className="mt-2 flex flex-col gap-1">
          <div
            className="flex items-center gap-1.5 rounded-md px-1.5 py-1"
            style={{ background: palette.panelLine }}
          >
            <span className="size-1 rounded-full" style={{ background: palette.accent }} />
            <span className="h-1.5 flex-1 rounded-full" style={{ background: palette.text }} />
          </div>
          <div
            className="flex items-center gap-1.5 rounded-md px-1.5 py-1"
            style={{ background: palette.panel, border: `1px solid ${palette.panelLine}` }}
          >
            <span className="h-1.5 flex-1 rounded-full" style={{ background: palette.text2 }} />
            <span className="h-1.5 w-4 rounded-full" style={{ background: palette.text2, opacity: 0.6 }} />
          </div>
        </div>
        {/* composer 缩影 */}
        <div
          className="mt-2 flex items-center gap-1.5 rounded-lg px-2 py-1.5"
          style={{ background: palette.field, border: `1px solid ${palette.fieldLine}` }}
        >
          <span className="h-1.5 flex-1 rounded-full" style={{ background: palette.text2, opacity: 0.5 }} />
          <span className="grid size-4 place-items-center rounded-sm" style={{ background: palette.accent }}>
            <svg viewBox="0 0 24 24" className="size-2.5 text-white" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </span>
        </div>
      </div>
    </button>
  )
}

function AppearancePanel() {
  const { theme, setTheme, resolvedTheme, palette, setPalette, uiScale, setUiScale } = useTheme()
  const previews = PALETTE_PREVIEWS[palette]

  return (
    <>
      <PanelTitle title="外观" desc="设置应用主题与界面外观。" />
      <GroupTitle title="界面设置" desc="设置应用主题、配色与显示比例。" />
      <GroupCard>
        <SettingRow
          label="界面主题"
          desc="选择暗黑、明亮或跟随系统主题。"
        >
          <PopoverSelect
            value={theme}
            options={THEME_OPTIONS}
            onChange={setTheme}
          />
        </SettingRow>
        <SettingRow
          label="个性化"
          desc="只更换按钮、图标等组件的强调色；背景使用纯白 / 纯黑中性纸面。"
        >
          <PopoverSelect
            value={palette}
            options={PALETTE_OPTIONS}
            onChange={(value) => setPalette(value as PaletteId)}
          />
        </SettingRow>
        <SettingRow
          label="界面缩放"
          desc="调整整个界面的显示比例，即时生效并本地记忆。"
        >
          <PopoverSelect
            value={String(uiScale)}
            options={UI_SCALE_OPTIONS}
            onChange={(value) => setUiScale(Number(value) as UiScale)}
          />
        </SettingRow>
      </GroupCard>

      <GroupTitle
        title="配色方案"
        desc="三套配色只改变强调色，不改动背景、表面与文字。点击卡片即时切换，本地记忆。"
      />
      <div className="grid grid-cols-1 gap-2.5 @min-[30rem]:grid-cols-3">
        {PALETTE_OPTIONS.map((option) => {
          const active = palette === option.value
          const sample = PALETTE_PREVIEWS[option.value]
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={active}
              onClick={() => setPalette(option.value)}
              className={cn(
                "lite flex min-w-0 cursor-pointer flex-col gap-2 rounded-lg p-2.5 text-left transition-all outline-none",
                active
                  ? "border-accent-fill shadow-[0_0_0_1px_var(--accent-fill)]"
                  : "hover:bg-surface-hover"
              )}
            >
              <div className="flex gap-1">
                {(["light", "dark"] as const).map((mode) => (
                  <div
                    key={mode}
                    className="flex h-10 min-w-0 flex-1 flex-col justify-center gap-1 rounded-md px-1.5"
                    style={{ background: sample[mode].bg, border: `1px solid ${sample[mode].panelLine}` }}
                  >
                    <span className="h-1 w-3/4 rounded-full" style={{ background: sample[mode].text }} />
                    <span className="h-1 w-1/2 rounded-full" style={{ background: sample[mode].accent }} />
                  </div>
                ))}
              </div>
              <div className="min-w-0 leading-tight">
                <p className="truncate text-body-sm font-bold text-text-1">{option.label}</p>
                <p className="mt-0.5 truncate text-label text-text-3">{option.desc}</p>
              </div>
            </button>
          )
        })}
      </div>

      <GroupTitle
        title="主题预览"
        desc="同时预览明亮与暗黑主题，当前界面使用的主题会标记为「当前生效」，点击卡片可快速切换。"
      />
      <div className="grid grid-cols-1 gap-3 @min-[36rem]:grid-cols-2">
        {(["light", "dark"] as const).map((mode) => {
          const preview = previews[mode]
          return (
            <ThemePreviewCard
              key={mode}
              palette={preview}
              active={theme === mode || (theme === "system" && resolvedTheme === mode)}
              onSelect={() => setTheme(mode)}
            />
          )
        })}
      </div>
    </>
  )
}

function formatBootLogDetail(detail: unknown): string {
  if (typeof detail === "string") {
    return detail
  }
  try {
    return JSON.stringify(detail, null, 2)
  } catch {
    return String(detail)
  }
}

function formatBootLog(entries: BootLogEntry[]): string {
  if (entries.length === 0) {
    return "（暂无诊断日志）"
  }
  return entries
    .map((entry) => {
      const parsed = new Date(entry.at)
      const time = Number.isNaN(parsed.getTime())
        ? entry.at || "未知时间"
        : parsed.toLocaleString("zh-CN")
      const detail =
        entry.detail === undefined ? "" : `\n${formatBootLogDetail(entry.detail)}`
      return `[${time}] ${entry.stage}${detail}`
    })
    .join("\n\n")
}

function AboutPanel() {
  // 版本读自打包配置（tauri.conf.json version），避免文案与真实版本漂移；读取失败回退内置版本
  const [version, setVersion] = useState("0.1.0")
  const [logOpen, setLogOpen] = useState(false)
  const [logEntries, setLogEntries] = useState<BootLogEntry[] | null>(null)
  const [logLoading, setLogLoading] = useState(false)
  const [logError, setLogError] = useState<string | null>(null)
  const [logCopied, setLogCopied] = useState(false)

  useEffect(() => {
    getVersion()
      .then((v) => {
        if (v) {
          setVersion(v)
        }
      })
      .catch(() => undefined)
  }, [])

  const loadLog = React.useCallback(async () => {
    setLogLoading(true)
    setLogError(null)
    setLogCopied(false)
    try {
      setLogEntries(await readBootLog())
    } catch (error) {
      setLogError(String((error as Error).message ?? error))
    } finally {
      setLogLoading(false)
    }
  }, [])

  const openLog = () => {
    setLogOpen(true)
    void loadLog()
  }

  const copyLog = async () => {
    try {
      if (!navigator.clipboard) {
        throw new Error("clipboard unavailable")
      }
      await navigator.clipboard.writeText(formatBootLog(logEntries ?? []))
      setLogCopied(true)
      setLogError(null)
    } catch {
      setLogError("复制失败，请手动选择日志文本。")
    }
  }

  return (
    <>
      <PanelTitle title="关于" desc="应用信息与版本。" />
      <GroupCard>
        <SettingRow label="应用" desc="桌面端个人工作台">
          <span className="flex items-center gap-3">
            <LiquidBrandLogo />
            <span className="leading-tight">
              <span className="block text-body-sm font-bold text-text-1">
                方寸阁
              </span>
              <span className="block text-label tracking-[0.08em] text-text-3">
                SANCTUM PAVILION
              </span>
            </span>
          </span>
        </SettingRow>
        <SettingRow label="版本" desc="应用版本号。">
          <span className="text-body-sm font-semibold text-text-2">
            v{version}
          </span>
        </SettingRow>
        <SettingRow
          label="诊断日志"
          desc="最近 20 条启动与渲染错误面包屑；重载后仍可查看。"
        >
          <Button variant="secondary" size="sm" onClick={openLog}>
            查看
          </Button>
        </SettingRow>
      </GroupCard>

      <Dialog open={logOpen} onOpenChange={setLogOpen}>
        <DialogContent
          aria-describedby={undefined}
          className="w-[min(64rem,calc(100vw-2rem))]"
        >
          <DialogHeader>
            <DialogTitle>启动与错误日志</DialogTitle>
            <DialogClose asChild>
              <DialogCloseButton />
            </DialogClose>
          </DialogHeader>
          <DialogBody className="gap-3">
            <p className="text-body-sm text-text-3">
              记录最近 20 条启动阶段与渲染错误；新记录追加在末尾，旧记录超过上限自动淘汰。
            </p>
            {logLoading ? (
              <p className="text-body-sm text-text-3">正在读取…</p>
            ) : logEntries && logEntries.length > 0 ? (
              <pre className="max-h-[min(70dvh,52rem)] overflow-auto rounded-lg border border-border bg-surface-1 p-3 text-label leading-5 whitespace-pre-wrap break-words text-text-2">
                {formatBootLog(logEntries)}
              </pre>
            ) : (
              <p className="rounded-lg border border-border bg-surface-1 p-3 text-body-sm text-text-3">
                暂无诊断日志。
              </p>
            )}
            {logError ? (
              <p className="text-body-sm text-status-danger">{logError}</p>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadLog()}
              disabled={logLoading}
            >
              <RefreshCw />
              刷新
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void copyLog()}
              disabled={!logEntries || logEntries.length === 0}
            >
              <Copy />
              {logCopied ? "已复制" : "复制全部"}
            </Button>
            <DialogClose asChild>
              <Button size="sm">关闭</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

/* ============ 模型设置 ============ */

const API_FORMAT_OPTIONS: PopoverSelectOption<NonNullable<Provider["apiFormat"]>>[] = [
  { value: "chat-completions", label: "Chat Completions (/chat/completions)" },
  { value: "anthropic-messages", label: "Anthropic Messages (/v1/messages)" },
]

const INPUT_TYPE_LABELS: Record<string, string> = {
  text: "文本",
  image: "图片",
  video: "视频",
  pdf: "PDF",
}

const CAPABILITY_LABELS: Record<string, string> = {
  "structured-output": "结构化输出",
  "web-search": "原生联网搜索",
  "system-message": "对话中系统消息",
}

/** 模型类别元数据（徽章配色 + 类别说明） */
const CATEGORY_META: Record<ModelCategory, { label: string; color: string; desc: string }> = {
  llm: {
    label: "LLM",
    color: "var(--chart-1)",
    desc: "通用对话 / 文本生成模型，支持上下文、能力与推理配置。",
  },
  vlm: {
    label: "VLM",
    color: "var(--chart-2)",
    desc: "视觉语言模型，在对话基础上支持图片、视频输入。",
  },
  ocr: {
    label: "OCR",
    color: "var(--chart-4)",
    desc: "文字识别模型，识别图片 / PDF 中的文字与表格。",
  },
  embedding: {
    label: "Embedding",
    color: "var(--chart-3)",
    desc: "向量化模型，把文本（或文本与图像）编码为向量用于检索。",
  },
  reranker: {
    label: "Reranker",
    color: "var(--chart-5)",
    desc: "重排序模型，对召回结果按相关性重新排序。",
  },
}

const OCR_LANGUAGES: OcrLanguage[] = ["中文", "英文", "日文", "韩文", "手写体", "表格"]

const EMBEDDING_MODALITY_LABELS: Record<EmbeddingModality, string> = {
  text: "文本",
  "text-image": "文本 + 视觉",
}

/** 类别徽章：文字色向正文色靠拢，保证双主题下均可读 */
function CategoryBadge({ category }: { category: ModelCategory }) {
  const meta = CATEGORY_META[category]
  return (
    <span
      className="shrink-0 rounded-md px-1.5 py-0.5 text-caption font-bold tracking-wide"
      style={{
        background: `color-mix(in srgb, ${meta.color} 16%, transparent)`,
        color: `color-mix(in srgb, ${meta.color} 70%, var(--text-1))`,
      }}
    >
      {meta.label}
    </span>
  )
}

/** token 数量展示：≥1000 显示 K 缩写 */
function formatTokens(n?: number): string | null {
  if (!n || n <= 0) {
    return null
  }
  return n >= 1000 ? `${Math.round(n / 1000)}K` : String(n)
}

function ModelsPanel() {
  const { providers, addProvider } = useWorkbench()
  const [selectedId, setSelectedId] = useState<string | null>(providers[0]?.id ?? null)
  const [renameId, setRenameId] = useState<string | null>(null)
  const [deleteId, setDeleteId] = useState<string | null>(null)

  const selected = providers.find((item) => item.id === selectedId) ?? providers[0] ?? null

  return (
    <>
      <PanelTitle title="模型" desc="管理模型供应商与模型，配置后可在聊天时选择使用。" />

      {/* 头部操作行 */}
      <div className="mb-2 flex items-center justify-end">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            const id = addProvider()
            setSelectedId(id)
          }}
        >
          <Plus className="size-4" />
          添加供应商
        </Button>
      </div>

      {/* 双栏面板：供应商列表 | 详情。内容区够宽时左右并排；较窄时供应商变为顶部横向切换条，详情排在下方。
          高度随窗口伸缩（大屏更高），不再固定 18~26rem。 */}
      <div
        className={cn(
          "flex flex-col overflow-hidden rounded-xl border border-border @xl:flex-row",
          SETTINGS_MODEL_PANE_HEIGHT_CLASS
        )}
      >
        {/* 供应商列表：窄容器为横向条，宽容器为左栏 */}
        <div className="flex shrink-0 flex-wrap gap-x-0 gap-y-0.5 border-b border-border bg-surface-tint p-1.5 @xl:w-[13rem] @xl:flex-col @xl:overflow-y-auto @xl:border-r @xl:border-b-0 @min-[76rem]:w-[15rem]">
          <p className="hidden w-full px-2 pt-1.5 pb-1 text-label font-semibold text-text-3 @xl:block">
            供应商
          </p>
          <div className="flex flex-wrap gap-0.5 @xl:flex-col">
            {providers.map((provider) => {
              const active = selected?.id === provider.id
              return (
                <button
                  key={provider.id}
                  type="button"
                  onClick={() => setSelectedId(provider.id)}
                  className={cn(
                    "flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-left transition-colors outline-none hover:bg-surface-hover focus-visible:bg-surface-hover @xl:w-full",
                    active && "bg-surface-selected"
                  )}
                >
                  <span
                    className="size-3 shrink-0 rounded-full ring-1 ring-border-strong"
                    style={{ background: provider.color }}
                  />
                  <span className="min-w-0 truncate text-body-sm font-semibold text-text-1 @xl:flex-1">
                    {provider.name}
                  </span>
                  <span
                    className="size-1.5 shrink-0 rounded-full"
                    style={{ background: provider.enabled ? "var(--status-success)" : "var(--status-warning)" }}
                    title={provider.enabled ? "已启用" : "已停用"}
                  />
                </button>
              )
            })}
          </div>
        </div>

        {/* 详情：宽容器时在栏内滚动；窄容器时随页面整体滚动 */}
        <div className="min-w-0 flex-1 p-4 @xl:overflow-y-auto">
          {selected ? (
            <ProviderDetail
              provider={selected}
              onRename={() => setRenameId(selected.id)}
              onDelete={() => setDeleteId(selected.id)}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-body-sm text-text-3">
              暂无供应商，点击右上角「添加供应商」开始配置。
            </div>
          )}
        </div>
      </div>

      {/* 重命名弹窗 */}
      {renameId ? (
        <ProviderRenameDialog
          provider={providers.find((item) => item.id === renameId) ?? null}
          onClose={() => setRenameId(null)}
        />
      ) : null}

      {/* 删除确认弹窗 */}
      {deleteId ? (
        <ProviderDeleteDialog
          provider={providers.find((item) => item.id === deleteId) ?? null}
          onClose={() => setDeleteId(null)}
        />
      ) : null}
    </>
  )
}

/** 右栏：供应商详情（接入配置 + 模型列表） */
function ProviderDetail({
  provider,
  onRename,
  onDelete,
}: {
  provider: Provider
  onRename: () => void
  onDelete: () => void
}) {
  const { updateProvider, removeModel, updateModel } = useWorkbench()
  const { toast } = useToast()
  const [showKey, setShowKey] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [modelDialog, setModelDialog] = useState<
    { mode: "create" } | { mode: "edit"; config: ModelConfig } | null
  >(null)
  const [syncOpen, setSyncOpen] = useState(false)
  /** 各模型的连通性测试状态（数秒后自动清除） */
  const [testStates, setTestStates] = useState<
    Record<string, { status: "testing" | "ok" | "fail"; message: string }>
  >({})

  const runTest = (model: ModelConfig) => {
    if (testStates[model.id]?.status === "testing") {
      return
    }
    setTestStates((current) => ({
      ...current,
      [model.id]: { status: "testing", message: "" },
    }))
    void testModelConnection(provider, model).then((result) => {
      setTestStates((current) => ({
        ...current,
        [model.id]: { status: result.ok ? "ok" : "fail", message: result.message },
      }))
      toast(result.ok ? "success" : "warning", result.ok ? "连接正常" : "连接失败", result.message)
      setTimeout(() => {
        setTestStates((current) => {
          const next = { ...current }
          delete next[model.id]
          return next
        })
      }, 3000)
    })
  }

  return (
    <div className="@container flex flex-col gap-4">
      {/* 头部：名称 + 启用开关 + 菜单 */}
      <div className="flex items-center gap-2.5">
        <span
          className="size-4 shrink-0 rounded-full ring-1 ring-border-strong"
          style={{ background: provider.color }}
        />
        <h2 className="min-w-0 flex-1 truncate text-body-sm font-bold text-text-1">
          {provider.name}
        </h2>
        <Switch
          checked={provider.enabled}
          onCheckedChange={(checked) => {
            updateProvider(provider.id, { enabled: checked })
            toast(
              checked ? "success" : "info",
              `${checked ? "已启用" : "已停用"}供应商「${provider.name}」`,
              checked ? "其模型已可在聊天中选择" : "聊天模型选择中将不再显示"
            )
          }}
          aria-label={`${provider.enabled ? "停用" : "启用"}供应商 ${provider.name}`}
        />
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="供应商操作菜单">
              <span className="flex flex-col gap-0.5">
                <span className="size-1 rounded-full bg-current" />
                <span className="size-1 rounded-full bg-current" />
                <span className="size-1 rounded-full bg-current" />
              </span>
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-36">
            <PopoverItem onClick={onRename}>
              <Pencil className="size-4" />
              重命名
            </PopoverItem>
            <PopoverItem
              className="text-status-danger"
              onClick={() => {
                setMenuOpen(false)
                onDelete()
              }}
            >
              <Trash2 className="size-4" />
              删除
            </PopoverItem>
          </PopoverContent>
        </Popover>
      </div>

      {/* 接入配置（所有供应商一致；托管 / 本地服务可留空） */}
      <div className="grid grid-cols-1 gap-3 @min-[40rem]:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-body-sm font-semibold text-text-2">Base URL</span>
          <Input
            value={provider.baseUrl ?? ""}
            onChange={(event) => updateProvider(provider.id, { baseUrl: event.target.value })}
            placeholder="https://api.example.com/v1（托管 / 本地服务可留空）"
          />
          {provider.apiFormat === "anthropic-messages" ? (
            <span className="text-label leading-relaxed text-text-3">
              Anthropic 协议可填根地址或带 /v1 的地址（请求自动补 /v1/messages、/v1/models）
            </span>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-body-sm font-semibold text-text-2">API 格式</span>
          <PopoverSelect
            value={provider.apiFormat ?? "chat-completions"}
            options={API_FORMAT_OPTIONS}
            onChange={(value) => updateProvider(provider.id, { apiFormat: value })}
            className="w-full"
            triggerClassName="h-9 w-full"
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1.5 @min-[40rem]:col-span-2">
          <span className="text-body-sm font-semibold text-text-2">API Key</span>
          <div className="relative">
            <Input
              type={showKey ? "text" : "password"}
              value={provider.apiKey ?? ""}
              onChange={(event) => updateProvider(provider.id, { apiKey: event.target.value })}
              placeholder="输入 API Key"
              className="h-9 rounded-lg pr-10 text-body-sm"
            />
            <button
              type="button"
              aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
              onClick={() => setShowKey((current) => !current)}
              className="absolute top-1/2 right-3 -translate-y-1/2 cursor-pointer text-text-3 transition-colors hover:text-text-1"
            >
              {showKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
        </div>
      </div>

      {/* 模型列表 */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-body-sm font-bold text-text-1">模型列表</span>
          <div className="flex items-center gap-0.5">
            <Button variant="ghost" size="xs" onClick={() => setSyncOpen(true)}>
              <RefreshCw className="size-3.5" />
              同步模型
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setModelDialog({ mode: "create" })}
            >
              <Plus className="size-3.5" />
              添加模型
            </Button>
          </div>
        </div>

        {provider.models.length === 0 ? (
          <div className="lite flex items-center gap-2 rounded-lg px-3.5 py-3 text-body-sm text-text-3">
            <Info className="size-3.5 shrink-0" />
            当前没有配置模型，添加模型后可在聊天中使用。
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {provider.models.map((model) => {
              const test = testStates[model.id]
              // 类别相关的摘要行：Embedding 显示向量化模态，OCR 显示识别语言
              const summary =
                model.category === "embedding"
                  ? EMBEDDING_MODALITY_LABELS[model.embeddingModality ?? "text"]
                  : model.category === "ocr"
                    ? (model.ocrLanguages ?? []).join(" / ")
                    : null
              return (
                <div
                  key={model.id}
                  className="lite flex min-h-10 items-center gap-2 rounded-lg px-3 py-1.5"
                >
                  <div className="flex min-w-0 flex-1 flex-col">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-body-sm font-semibold text-text-1">
                        {model.modelId}
                      </span>
                      {model.tag ? <Badge variant="brand">{model.tag}</Badge> : null}
                    </div>
                    {summary ? (
                      <span className="mt-0.5 truncate text-label text-text-3">
                        {summary}
                      </span>
                    ) : null}
                  </div>
                  <CategoryBadge category={model.category} />
                  {isGenerativeModel(model) ? (
                    <Badge
                      title={
                        usesDefaultContextWindow(model)
                          ? `未配置上下文窗口，按默认 ${formatTokens(DEFAULT_CONTEXT_WINDOW)} 生效`
                          : "上下文窗口"
                      }
                    >
                      {formatTokens(effectiveContextWindow(model))}
                      {usesDefaultContextWindow(model) ? " · 默认" : ""}
                    </Badge>
                  ) : null}
                  {model.category === "embedding" && model.dimensions ? (
                    <Badge>{model.dimensions} 维</Badge>
                  ) : null}
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`测试连接 ${model.modelId}`}
                      title={test?.message || `测试模型 ${model.modelId} 是否可用`}
                      className={cn(
                        test?.status === "ok" && "text-status-success",
                        test?.status === "fail" && "text-status-danger"
                      )}
                      onClick={() => runTest(model)}
                    >
                      {test?.status === "testing" ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : test?.status === "ok" ? (
                        <Check className="size-3.5" />
                      ) : test?.status === "fail" ? (
                        <X className="size-3.5" />
                      ) : (
                        <Zap className="size-3.5" />
                      )}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`编辑模型 ${model.modelId}`}
                      onClick={() => setModelDialog({ mode: "edit", config: model })}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`删除模型 ${model.modelId}`}
                      onClick={() => {
                        removeModel(provider.id, model.id)
                        toast("info", "模型已删除", `「${model.modelId}」已从「${provider.name}」移除`)
                      }}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                  <Switch
                    checked={model.enabled}
                    onCheckedChange={(checked) => {
                      updateModel(provider.id, model.id, { enabled: checked })
                      if (!checked) {
                        toast("info", "模型已停用", "聊天模型选择中将不再显示")
                      }
                    }}
                    aria-label={`${model.enabled ? "停用" : "启用"}模型 ${model.modelId}`}
                  />
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 同步模型弹窗 */}
      {syncOpen ? (
        <SyncModelsDialog provider={provider} onClose={() => setSyncOpen(false)} />
      ) : null}

      {/* 添加 / 编辑模型弹窗 */}
      {modelDialog ? (
        <ModelDialog
          provider={provider}
          mode={modelDialog.mode}
          config={modelDialog.mode === "edit" ? modelDialog.config : null}
          onClose={() => setModelDialog(null)}
        />
      ) : null}
    </div>
  )
}

/** 供应商重命名弹窗 */
function ProviderRenameDialog({
  provider,
  onClose,
}: {
  provider: Provider | null
  onClose: () => void
}) {
  const { updateProvider } = useWorkbench()
  const { toast } = useToast()
  const [name, setName] = useState(provider?.name ?? "")

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(24rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>重命名供应商</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <Input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="供应商名称"
            onKeyDown={(event) => {
              if (event.key === "Enter" && name.trim()) {
                updateProvider(provider!.id, { name: name.trim() })
                toast("success", "供应商已重命名", `名称已更新为「${name.trim()}」`)
                onClose()
              }
            }}
          />
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            disabled={!name.trim()}
            onClick={() => {
              updateProvider(provider!.id, { name: name.trim() })
              toast("success", "供应商已重命名", `名称已更新为「${name.trim()}」`)
              onClose()
            }}
          >
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 供应商删除确认弹窗 */
function ProviderDeleteDialog({
  provider,
  onClose,
}: {
  provider: Provider | null
  onClose: () => void
}) {
  const { removeProvider } = useWorkbench()
  const { toast } = useToast()

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(24rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>删除供应商</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <p className="text-body-sm leading-relaxed text-text-2">
            确认删除供应商「{provider?.name}」？其下 {provider?.models.length ?? 0}{" "}
            个模型配置将一并移除，聊天中的模型选择将不再显示。
          </p>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              removeProvider(provider!.id)
              toast("warning", "供应商已删除", `「${provider?.name}」及其模型配置已移除`)
              onClose()
            }}
          >
            确认删除
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 同步模型弹窗：拉取远端模型目录，多选后批量加入列表（已持久化模型不被覆盖） */
function SyncModelsDialog({
  provider,
  onClose,
}: {
  provider: Provider
  onClose: () => void
}) {
  const { addModels } = useWorkbench()
  const { toast } = useToast()
  const [loading, setLoading] = useState(true)
  const [remote, setRemote] = useState<RemoteModel[]>([])
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())

  // 挂载时真实拉取供应商的 GET /models（loading 初始即为 true，effect 内不重复置态）
  React.useEffect(() => {
    let cancelled = false
    fetchRemoteModels(provider)
      .then((list) => {
        if (!cancelled) {
          setRemote(list)
          setLoading(false)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setRemote([])
          setError(err instanceof Error ? err.message : "获取模型列表失败")
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [provider])

  /** 手动重试（事件回调中重置加载态） */
  const retry = () => {
    setLoading(true)
    setError(null)
    fetchRemoteModels(provider)
      .then((list) => {
        setRemote(list)
        setLoading(false)
      })
      .catch((err: unknown) => {
        setRemote([])
        setError(err instanceof Error ? err.message : "获取模型列表失败")
        setLoading(false)
      })
  }

  // 已在列表中的远端模型：展示但禁选，同步不会覆盖本地参数
  const existing = useMemo(
    () => new Set(provider.models.map((model) => model.modelId)),
    [provider]
  )
  const selectable = remote.filter((model) => !existing.has(model.modelId))

  const toggle = (modelId: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(modelId)) {
        next.delete(modelId)
      } else {
        next.add(modelId)
      }
      return next
    })
  }

  const sync = () => {
    const picked = remote.filter((model) => selected.has(model.modelId))
    if (picked.length === 0) {
      return
    }
    addModels(
      provider.id,
      picked.map((model) => ({ ...model, enabled: true }))
    )
    toast(
      "success",
      "模型同步完成",
      `已从「${provider.name}」同步 ${picked.length} 个模型，类别按命名自动推断，可在列表中继续编辑`
    )
    onClose()
  }

  /** 远端模型的关键参数摘要（按类别；远端列表仅返回 id 时显示类别兜底文案） */
  const summaryOf = (model: RemoteModel): string => {
    switch (model.category) {
      case "llm":
      case "vlm": {
        const parts = [
          model.contextWindow ? `上下文 ${formatTokens(model.contextWindow)}` : null,
          model.maxOutput ? `输出 ${formatTokens(model.maxOutput)}` : null,
        ].filter(Boolean)
        return parts.length > 0
          ? parts.join(" · ")
          : model.category === "vlm"
            ? "视觉语言模型"
            : "对话生成模型"
      }
      case "ocr":
        return (model.ocrLanguages ?? []).length > 0
          ? `识别：${(model.ocrLanguages ?? []).join(" / ")}`
          : "文字识别模型"
      case "embedding": {
        const parts = [
          model.embeddingModality
            ? EMBEDDING_MODALITY_LABELS[model.embeddingModality]
            : null,
          model.dimensions ? `${model.dimensions} 维` : null,
          model.maxInput ? `输入 ${formatTokens(model.maxInput)}` : null,
        ].filter(Boolean)
        return parts.length > 0 ? parts.join(" · ") : "向量化模型"
      }
      case "reranker": {
        const parts = [
          model.maxInput ? `输入 ${formatTokens(model.maxInput)}` : null,
        ].filter(Boolean)
        return parts.length > 0 ? parts.join(" · ") : "重排序模型"
      }
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(48rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>同步模型</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          <p className="text-body-sm leading-relaxed text-text-2">
            从「{provider.name}
           」获取远端模型列表，勾选要添加的模型（类别按命名自动推断，端点返回的上下文 /
           输出 / 输入模态会一并带入；思考参数口径需在添加后进入编辑弹窗自行选择「思考配置」模板）；已在列表中的模型不会被覆盖。
          </p>
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-body-sm text-text-3">
              <Loader2 className="size-4 animate-spin" />
              正在获取模型列表…
            </div>
          ) : error ? (
            <div className="flex flex-col items-start gap-2 rounded-lg border border-status-danger/35 bg-status-danger/8 px-3.5 py-3">
              <span className="flex items-center gap-1.5 text-body-sm font-bold text-status-danger">
                <AlertTriangle className="size-3.5 shrink-0" />
                获取失败
              </span>
              <span className="text-body-sm leading-relaxed text-text-2">
                {error}
              </span>
              <Button variant="secondary" size="xs" onClick={retry}>
                重试
              </Button>
            </div>
          ) : remote.length === 0 ? (
            <div className="lite flex items-center gap-2 rounded-lg px-3.5 py-3 text-body-sm text-text-3">
              <Info className="size-3.5 shrink-0" />
              未获取到该供应商的远端模型，请检查接入配置后重试。
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {remote.map((model) => {
                const exists = existing.has(model.modelId)
                const checked = selected.has(model.modelId)
                return (
                  <button
                    key={model.modelId}
                    type="button"
                    disabled={exists}
                    onClick={() => toggle(model.modelId)}
                    className={cn(
                      "flex items-center gap-2.5 rounded-lg border border-transparent px-2.5 py-2 text-left transition-colors outline-none",
                      exists
                        ? "cursor-default opacity-55"
                        : "cursor-pointer hover:bg-surface-hover focus-visible:bg-surface-hover",
                      checked && "border-border-strong bg-surface-selected"
                    )}
                  >
                    <span
                      className={cn(
                        "grid size-4 shrink-0 place-items-center rounded-md border transition-all",
                        checked
                          ? "border-transparent bg-text-1 text-background"
                          : "border-border-strong"
                      )}
                    >
                      {checked ? <Check className="size-3" /> : null}
                    </span>
                    <CategoryBadge category={model.category} />
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-body-sm font-semibold text-text-1">
                          {model.modelId}
                        </span>
                        {model.tag ? <Badge variant="brand">{model.tag}</Badge> : null}
                      </span>
                      <span className="mt-0.5 block truncate text-label text-text-3">
                        {summaryOf(model)}
                      </span>
                    </span>
                    {exists ? <Badge>已在列表</Badge> : null}
                  </button>
                )
              })}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <span className="mr-auto text-body-sm text-text-3">
            {loading ? "获取中…" : `已选 ${selected.size} / 可同步 ${selectable.length} 个模型`}
          </span>
          <DialogClose asChild>
            <Button variant="ghost">取消</Button>
          </DialogClose>
          <Button disabled={loading || selected.size === 0} onClick={sync}>
            同步{selected.size > 0 ? ` ${selected.size} 个模型` : "模型"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 添加 / 编辑模型弹窗（含高级配置） */
function ModelDialog({
  provider,
  mode,
  config,
  onClose,
}: {
  provider: Provider
  mode: "create" | "edit"
  config: ModelConfig | null
  onClose: () => void
}) {
  const { addModel, updateModel } = useWorkbench()
  const { toast } = useToast()
  const [category, setCategory] = useState<ModelCategory>(config?.category ?? "llm")
  // 智能配置：新建默认开启；编辑时上下文与输出都为空视为交给默认口径
  const [smart, setSmart] = useState(
    mode === "edit" ? !config?.contextWindow && !config?.maxOutput : true
  )
  const [modelId, setModelId] = useState(config?.modelId ?? "")
  const [contextWindow, setContextWindow] = useState(
    config?.contextWindow ? String(config.contextWindow) : ""
  )
  const [maxOutput, setMaxOutput] = useState(
    config?.maxOutput ? String(config.maxOutput) : ""
  )
  const [advancedOpen, setAdvancedOpen] = useState(
    mode === "edit" &&
      Boolean(
        config?.capabilities?.length ||
          config?.reasoningLevels?.length ||
          config?.reasoningMapping
      )
  )
  const [inputTypes, setInputTypes] = useState<string[]>(config?.inputTypes ?? ["text"])
  const [capabilities, setCapabilities] = useState<string[]>(config?.capabilities ?? [])
  const [reasoningLevels, setReasoningLevels] = useState<string[]>(
    config?.reasoningLevels ?? []
  )
  const [newLevel, setNewLevel] = useState("")
  const [mapping, setMapping] = useState(config?.reasoningMapping ?? "")
  /** 映射预览使用的档位（点击档位切换） */
  const [previewLevel, setPreviewLevel] = useState(config?.reasoningLevels?.[0] ?? "")
  /** 双击档位后的内联改名草稿（index + 当前输入值） */
  const [editingLevel, setEditingLevel] = useState<{ index: number; value: string } | null>(
    null
  )
  /** 原生 HTML5 拖拽排序状态（dragIndex 为拖起项，dragOverIndex 为落点高亮） */
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)
  const [probing, setProbing] = useState(false)
  const [ocrLanguages, setOcrLanguages] = useState<OcrLanguage[]>(
    config?.ocrLanguages ?? ["中文", "英文"]
  )
  const [embeddingModality, setEmbeddingModality] = useState<EmbeddingModality>(
    config?.embeddingModality ?? "text"
  )
  const [dimensions, setDimensions] = useState(
    config?.dimensions ? String(config.dimensions) : ""
  )
  const [maxInput, setMaxInput] = useState(config?.maxInput ? String(config.maxInput) : "")
  const [maxBatch, setMaxBatch] = useState(config?.maxBatch ? String(config.maxBatch) : "")

  const isGenerative = category === "llm" || category === "vlm"

  /** 用户显式选择的思考配置模板（"" = 不配置；"custom" = 自定义；其余为家族预设 id） */
  const [thinkingTemplate, setThinkingTemplate] = useState(config?.thinkingTemplate ?? "")

  /** 思考配置下拉：不配置 / 各家族预设（按映射 JSON 摘要分组）/ 自定义。
   *  预设只显示家族名（口径备注在选中后展示于下拉下方），避免 15 条长说明把弹层挤满。 */
  const thinkingTemplateOptions: PopoverSelectOption<string>[] = [
    {
      value: "",
      label: "不配置（不支持思考）",
      desc: "不发送思考参数，聊天中不显示思考强度滑块",
    },
    ...thinkingPresetGroups().flatMap(({ group, presets }) =>
      presets.map((preset) => ({
        value: preset.family,
        label: preset.label,
        group,
      }))
    ),
    { value: "custom", label: "自定义", desc: "手动维护下方推理等级与推理参数映射" },
  ]

  /** 应用所选模板：只填「档位表 + 一份统一映射」；「不配置」清空，「自定义」保留编辑内容 */
  const applyThinkingTemplate = (family: string) => {
    setThinkingTemplate(family)
    if (!family) {
      setReasoningLevels([])
      setMapping("")
      setPreviewLevel("")
      toast("info", "已清空思考配置", "该模型将不发送思考参数，聊天中不显示思考强度滑块")
      return
    }
    if (family === "custom") {
      return
    }
    const preset = thinkingPresetById(family)
    if (!preset) {
      return
    }
    setReasoningLevels([...preset.levels])
    setMapping(preset.mapping)
    setPreviewLevel(preset.levels[0] ?? "")
    toast(
      "success",
      "已应用思考配置模板",
      `「${preset.label}」的档位与统一映射已填入（{{level}} 在请求时替换为档位原文）`
    )
  }

  /** 移动档位（拖拽排序与 Alt+方向键共用） */
  const moveLevel = (from: number, to: number) => {
    if (from === to) {
      return
    }
    setReasoningLevels((current) => {
      if (from < 0 || from >= current.length || to < 0 || to >= current.length) {
        return current
      }
      const next = [...current]
      const [item] = next.splice(from, 1)
      next.splice(to, 0, item)
      return next
    })
  }

  /** 档位重名判定（大小写不敏感；改名时忽略自身） */
  const isDuplicateLevel = (value: string, ignoreIndex?: number) =>
    reasoningLevels.some(
      (level, index) => index !== ignoreIndex && level.toLowerCase() === value.toLowerCase()
    )

  /** 提交双击改名：档位名就是 {{level}} 的参数值 */
  const commitLevelEdit = () => {
    if (!editingLevel) {
      return
    }
    const value = editingLevel.value.trim()
    const index = editingLevel.index
    const previous = reasoningLevels[index]
    setEditingLevel(null)
    if (!value) {
      return
    }
    if (isDuplicateLevel(value, index)) {
      toast("danger", "档位重复", `「${value}」已存在于推理等级中，请换一个取值`)
      return
    }
    setReasoningLevels((current) => current.map((level, i) => (i === index ? value : level)))
    setPreviewLevel((current) => (current === previous ? value : current))
  }

  /** 追加档位（回车；重复值拦截） */
  const addLevel = () => {
    const value = newLevel.trim()
    if (!value) {
      return
    }
    if (isDuplicateLevel(value)) {
      toast("danger", "档位重复", `「${value}」已在推理等级中`)
      return
    }
    setReasoningLevels((current) => [...current, value])
    setNewLevel("")
  }

  /** 智能配置：从端点 /models 尽力补全上下文、输出与输入模态 */
  const probeCapabilities = async () => {
    const targetId = modelId.trim()
    if (!targetId) {
      toast("info", "先填写模型 ID", "识别端点能力需要先确定要匹配的模型")
      return
    }
    setProbing(true)
    try {
      const remote = await fetchRemoteModels(provider)
      const matched = remote.find(
        (item) => item.modelId.toLowerCase() === targetId.toLowerCase()
      )
      if (!matched) {
        toast(
          "warning",
          "端点未返回该模型",
          "无法识别能力信息，将按默认 128K 上下文 / 64K 输出生效"
        )
        return
      }
      const found: string[] = []
      if (matched.contextWindow) {
        setContextWindow(String(matched.contextWindow))
        found.push(`上下文 ${formatTokens(matched.contextWindow)}`)
      }
      if (matched.maxOutput) {
        setMaxOutput(String(matched.maxOutput))
        found.push(`输出 ${formatTokens(matched.maxOutput)}`)
      }
      if (matched.inputTypes?.length) {
        setInputTypes(matched.inputTypes)
      }
      if (found.length === 0) {
        toast(
          "warning",
          "端点未提供能力字段",
          "将按默认 128K 上下文 / 64K 输出生效，可关闭智能配置手动填写"
        )
        return
      }
      toast("success", "已从端点补全能力", `「${matched.modelId}」：${found.join(" · ")}`)
    } catch (error) {
      toast(
        "warning",
        "识别失败",
        error instanceof Error ? error.message : "端点暂不可达，仍按默认 128K / 64K 生效"
      )
    } finally {
      setProbing(false)
    }
  }

  /** 当前选中模板的口径说明 */
  const thinkingTemplateNote = !thinkingTemplate
    ? "选择该模型接入端点的思考参数口径；各端点写法不同，配错口径请求会被拒绝，不确定时可选「不配置」让模型走默认。"
    : thinkingTemplate === "custom"
      ? "自定义口径：直接编辑下方推理等级与推理参数映射。"
      : (thinkingPresetById(thinkingTemplate)?.note ?? "")

  /** 切换类别：仅对当前为空的字段预填该类别的合理默认值 */
  const switchCategory = (next: ModelCategory) => {
    setCategory(next)
    if (next === "vlm") {
      setInputTypes((current) => (current.includes("image") ? current : [...current, "image"]))
    }
    if (next === "ocr") {
      setInputTypes((current) =>
        current.some((item) => item === "image" || item === "pdf") ? current : ["image"]
      )
      setOcrLanguages((current) => (current.length > 0 ? current : ["中文", "英文"]))
    }
    if (next === "embedding") {
      if (!dimensions) {
        setDimensions("1024")
      }
      if (!maxInput) {
        setMaxInput("8192")
      }
    }
    if (next === "reranker") {
      if (!maxInput) {
        setMaxInput("8192")
      }
    }
  }

  const save = () => {
    const trimmed = modelId.trim()
    if (!trimmed) {
      return
    }
    // 档位表校验：重复档位会让 {{level}} 渲染歧义，保存前拦截
    if (new Set(reasoningLevels.map((level) => level.toLowerCase())).size !== reasoningLevels.length) {
      toast("danger", "推理等级存在重复档位", "请修改或删除重复的档位后再保存")
      return
    }
    // 统一映射校验：对每个档位渲染 {{level}} 后必须是 JSON 对象
    // （档位名可能渲染出非法 JSON，例如布尔模板配了中文档位）
    const mappingError = validateReasoningMapping(mapping, reasoningLevels)
    if (mappingError) {
      toast(
        "danger",
        mappingError.level
          ? `档位「${mappingError.level}」的映射${mappingError.error}`
          : `推理参数映射${mappingError.error}`,
        "统一映射对每个档位渲染 {{level}} 后必须是 JSON 对象；请调整映射模板或档位名"
      )
      return
    }
    // 按类别组装参数组，避免跨类别脏数据
    const base: Omit<ModelConfig, "id"> = {
      modelId: trimmed,
      category,
      enabled: config?.enabled ?? true,
      tag: config?.tag,
    }
    const draft: Omit<ModelConfig, "id"> = isGenerative
      ? {
          ...base,
          // 智能配置未识别到真实值时留空，由运行时按 128K / 64K 兜底生效
          contextWindow: contextWindow ? Number(contextWindow) : undefined,
          maxOutput: maxOutput ? Number(maxOutput) : undefined,
          inputTypes: (inputTypes.length > 0 ? inputTypes : ["text"]) as ModelConfig["inputTypes"],
          capabilities: capabilities as ModelConfig["capabilities"],
          reasoningLevels,
          reasoningMapping: mapping.trim() || undefined,
          thinkingTemplate: thinkingTemplate || undefined,
        }
      : category === "ocr"
        ? {
            ...base,
            inputTypes: (inputTypes.length > 0 ? inputTypes : ["image"]) as ModelConfig["inputTypes"],
            ocrLanguages,
          }
        : category === "embedding"
          ? {
              ...base,
              embeddingModality,
              dimensions: dimensions ? Number(dimensions) : undefined,
              maxInput: maxInput ? Number(maxInput) : undefined,
              maxBatch: maxBatch ? Number(maxBatch) : undefined,
            }
          : {
              ...base,
              maxInput: maxInput ? Number(maxInput) : undefined,
              maxBatch: maxBatch ? Number(maxBatch) : undefined,
            }
    if (mode === "create") {
      addModel(provider.id, draft)
      toast("success", "模型已添加", `「${trimmed}」已加入「${provider.name}」`)
    } else {
      updateModel(provider.id, config!.id, draft)
      toast("success", "模型配置已保存", `「${trimmed}」的配置已更新`)
    }
    onClose()
  }

  /** 映射预览：优先跟随选中的档位，档位被删/改名时回退首档 */
  const activePreviewLevel =
    previewLevel && reasoningLevels.includes(previewLevel)
      ? previewLevel
      : (reasoningLevels[0] ?? "")
  const previewText = mapping.trim()
    ? renderReasoningMapping(mapping, activePreviewLevel)
    : ""
  const previewError = (() => {
    if (!previewText) {
      return null
    }
    try {
      const parsed = JSON.parse(previewText) as unknown
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? null
        : "不是 JSON 对象"
    } catch {
      return "不是合法 JSON"
    }
  })()

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(42rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{mode === "create" ? "添加模型" : "编辑模型配置"}</DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>

        <DialogBody>
          {/* 模型类别（决定下方参数组） */}
          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">模型类别</span>
            <div className="flex flex-wrap gap-1.5">
              {(Object.keys(CATEGORY_META) as ModelCategory[]).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => switchCategory(key)}
                  className={cn(
                    "cursor-pointer rounded-lg border px-2.5 py-1.5 text-body-sm font-bold transition-all outline-none",
                    category === key
                      ? "border-border-strong bg-surface-selected text-text-1"
                      : "border-border bg-surface-tint text-text-2 hover:bg-surface-hover"
                  )}
                >
                  {CATEGORY_META[key].label}
                </button>
              ))}
            </div>
            <p className="text-label leading-relaxed text-text-3">
              {CATEGORY_META[category].desc}
            </p>
          </div>

          {/* 智能配置（仅生成类）：按端点能力补全；未识别时 128K / 64K 运行时兜底 */}
          {isGenerative ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2.5">
                <span className="text-body-sm font-bold text-text-1">智能配置</span>
                <span
                  className="grid size-4 place-items-center rounded-full border border-border text-caption text-text-3"
                  title="端点 /models 返回能力字段时自动补全；未返回时按默认口径生效"
                >
                  ?
                </span>
                <Switch checked={smart} onCheckedChange={setSmart} aria-label="智能配置" />
                <span className="text-body-sm text-text-3">
                  {smart ? "按端点能力自动补全上下文与输出" : "手动填写下方上下文与输出"}
                </span>
                {smart ? (
                  <Button
                    variant="secondary"
                    size="xs"
                    className="ml-auto"
                    disabled={probing || !modelId.trim()}
                    onClick={() => void probeCapabilities()}
                  >
                    {probing ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="size-3.5" />
                    )}
                    从端点识别
                  </Button>
                ) : null}
              </div>
              <p className="text-label leading-relaxed text-text-3">
                {smart
                  ? `未识别到能力时，上下文按默认 128K（${DEFAULT_CONTEXT_WINDOW}）、输出按默认 64K（${DEFAULT_MAX_OUTPUT}）生效；识别到的真实值随模型保存。`
                  : "手动模式：留空同样按默认 128K 上下文 / 64K 输出生效。"}
              </p>
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-text-2">模型 ID</span>
            <Input
              autoFocus
              value={modelId}
              onChange={(event) => setModelId(event.target.value)}
              placeholder="模型 ID"
              />
          </div>

          {isGenerative ? (
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">上下文窗口</span>
                <Input
                  value={contextWindow}
                  onChange={(event) => setContextWindow(event.target.value)}
                  readOnly={smart}
                  title={
                    smart
                      ? "智能配置开启：点「从端点识别」补全，未识别时按默认 128K 生效"
                      : undefined
                  }
                  placeholder={
                    smart ? `默认 ${formatTokens(DEFAULT_CONTEXT_WINDOW)}` : "如 64000"
                  }
                  className={smart ? "opacity-70" : undefined}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">最大输出 Token</span>
                <Input
                  value={maxOutput}
                  onChange={(event) => setMaxOutput(event.target.value)}
                  readOnly={smart}
                  title={
                    smart
                      ? "智能配置开启：点「从端点识别」补全，未识别时按默认 64K 生效"
                      : undefined
                  }
                  placeholder={
                    smart ? `默认 ${formatTokens(DEFAULT_MAX_OUTPUT)}` : "如 32000"
                  }
                  className={smart ? "opacity-70" : undefined}
                />
              </div>
            </div>
          ) : null}

          {isGenerative ? (
            <>
              {/* 高级配置（折叠） */}
              <button
                type="button"
                onClick={() => setAdvancedOpen((current) => !current)}
                aria-expanded={advancedOpen}
                className="group/adv flex w-full cursor-pointer items-center gap-1.5 text-left text-body-sm font-bold text-text-1 outline-none"
              >
                <ChevronDown
                  className={cn(
                    "size-4 text-text-3 transition-transform duration-300 ease-spring",
                    advancedOpen && "rotate-180"
                  )}
                />
                高级配置
              </button>

          {advancedOpen ? (
            <div className="flex flex-col gap-4 rounded-lg border border-border p-3.5">
              {/* 输入类型 */}
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">输入类型</span>
                <div className="flex flex-wrap gap-1.5">
                  {(Object.keys(INPUT_TYPE_LABELS) as (keyof typeof INPUT_TYPE_LABELS)[]).map(
                    (key) => {
                      const locked =
                        key === "text" || (category === "vlm" && key === "image")
                      const selected = inputTypes.includes(key)
                      return (
                        <ToggleBlock
                          key={key}
                          label={INPUT_TYPE_LABELS[key]}
                          selected={locked || selected}
                          locked={locked}
                          onClick={() =>
                            setInputTypes((current) =>
                              current.includes(key)
                                ? current.filter((item) => item !== key)
                                : [...current, key]
                            )
                          }
                        />
                      )
                    }
                  )}
                </div>
              </div>

              {/* 模型能力 */}
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">模型能力</span>
                <div className="flex flex-wrap gap-1.5">
                  {(Object.keys(CAPABILITY_LABELS) as (keyof typeof CAPABILITY_LABELS)[]).map(
                    (key) => (
                      <ToggleBlock
                        key={key}
                        label={CAPABILITY_LABELS[key]}
                        selected={capabilities.includes(key)}
                        onClick={() =>
                          setCapabilities((current) =>
                            current.includes(key)
                              ? current.filter((item) => item !== key)
                              : [...current, key]
                          )
                        }
                      />
                    )
                  )}
                </div>
              </div>

              {/* 思考配置：用户显式选择参数口径；选项按映射 JSON 摘要分组 */}
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">思考配置</span>
                <PopoverSelect
                  value={thinkingTemplate}
                  options={thinkingTemplateOptions}
                  onChange={applyThinkingTemplate}
                  className="w-80"
                  triggerClassName="w-full"
                />
                <p className="text-label leading-relaxed text-text-3">
                  {thinkingTemplateNote}
                </p>
              </div>

              {/* 推理等级：拖拽排序 / 双击改名（档位名即 {{level}} 的参数值） */}
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">
                  推理等级（从低到高）
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {reasoningLevels.map((level, index) => {
                    const editing = editingLevel?.index === index
                    return (
                      <span
                        key={`${level}-${index}`}
                        draggable={!editing}
                        onDragStart={(event) => {
                          setDragIndex(index)
                          event.dataTransfer.effectAllowed = "move"
                          event.dataTransfer.setData("text/plain", level)
                        }}
                        onDragOver={(event) => {
                          if (dragIndex === null) {
                            return
                          }
                          event.preventDefault()
                          event.dataTransfer.dropEffect = "move"
                          setDragOverIndex(index)
                        }}
                        onDragLeave={() =>
                          setDragOverIndex((current) => (current === index ? null : current))
                        }
                        onDrop={(event) => {
                          event.preventDefault()
                          if (dragIndex !== null) {
                            moveLevel(dragIndex, index)
                          }
                          setDragIndex(null)
                          setDragOverIndex(null)
                        }}
                        onDragEnd={() => {
                          setDragIndex(null)
                          setDragOverIndex(null)
                        }}
                        onClick={() => setPreviewLevel(level)}
                        onDoubleClick={() => {
                          if (!editing) {
                            setEditingLevel({ index, value: level })
                          }
                        }}
                        onKeyDown={(event) => {
                          if (editing) {
                            return
                          }
                          if (event.altKey && event.key === "ArrowLeft") {
                            event.preventDefault()
                            moveLevel(index, index - 1)
                          }
                          if (event.altKey && event.key === "ArrowRight") {
                            event.preventDefault()
                            moveLevel(index, index + 1)
                          }
                        }}
                        tabIndex={0}
                        title="拖拽调整顺序；双击修改参数值（Alt+←/→ 也可移动）"
                        className={cn(
                          "flex cursor-grab items-center gap-1 rounded-lg border bg-surface-tint px-2 py-1 text-body-sm text-text-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          activePreviewLevel === level
                            ? "border-border-strong"
                            : "border-border",
                          dragOverIndex === index &&
                            dragIndex !== null &&
                            dragIndex !== index &&
                            "ring-2 ring-ring",
                          dragIndex === index && "opacity-50"
                        )}
                      >
                        <GripVertical className="size-3 shrink-0 text-text-3" />
                        {editing ? (
                          <input
                            autoFocus
                            value={editingLevel.value}
                            onChange={(event) =>
                              setEditingLevel({ index, value: event.target.value })
                            }
                            onBlur={commitLevelEdit}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault()
                                commitLevelEdit()
                              }
                              if (event.key === "Escape") {
                                event.preventDefault()
                                setEditingLevel(null)
                              }
                            }}
                            aria-label={`修改档位 ${level} 的参数值`}
                            className="h-6 w-20 rounded-sm border border-border-strong bg-surface-sunken px-1 text-body-sm text-text-1 outline-none"
                          />
                        ) : (
                          <span>{level}</span>
                        )}
                        <button
                          type="button"
                          draggable={false}
                          aria-label={`移除推理等级 ${level}`}
                          onClick={(event) => {
                            event.stopPropagation()
                            setReasoningLevels((current) =>
                              current.filter((_, i) => i !== index)
                            )
                          }}
                          className="cursor-pointer text-text-3 transition-colors hover:text-status-danger"
                        >
                          ×
                        </button>
                      </span>
                    )
                  })}
                  <input
                    value={newLevel}
                    onChange={(event) => setNewLevel(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault()
                        addLevel()
                      }
                    }}
                    placeholder="输入等级，回车添加"
                    className="h-7 w-36 rounded-lg border border-border bg-surface-sunken px-2 text-body-sm text-text-1 outline-none placeholder:text-text-3"
                  />
                </div>
                <p className="text-label leading-relaxed text-text-3">
                  拖拽调整顺序，双击档位名修改参数值（即映射中 {"{{level}}"} 的取值）；必须按推理强度从低到高排列。
                </p>
              </div>

              {/* 推理参数映射（唯一映射：所有档位共用一份模板） */}
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">
                  推理参数映射（统一回退）
                </span>
                <textarea
                  value={mapping}
                  onChange={(event) => setMapping(event.target.value)}
                  placeholder='{ "thinking": { ... }, "reasoning_effort": "{{level}}" }'
                  className="field-surface min-h-20 w-full rounded-lg p-3 font-mono text-body-sm leading-relaxed text-text-1 outline-none placeholder:text-text-3"
                />
                <p className="text-label leading-relaxed text-text-3">
                  所有档位共用这一份映射（JSON，会覆盖请求体同名字段）；{"{{level}}"}{" "}
                  在请求时替换为所选档位原文；「无思考」档（disabled / off / none 等）不注入，由模型走默认行为。
                </p>
                <div className="flex flex-col gap-1 rounded-lg bg-surface-sunken px-3 py-2">
                  <span className="text-caption text-text-3">
                    请求预览
                    {activePreviewLevel ? `（档位 ${activePreviewLevel}）` : ""}
                  </span>
                  <code className="break-all font-mono text-label leading-relaxed text-text-2">
                    {previewText || "（空映射 = 不注入思考参数）"}
                  </code>
                  {previewError ? (
                    <span className="text-label text-status-danger">
                      渲染结果{previewError}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}
            </>
          ) : null}

          {/* OCR 参数：输入类型 + 识别语言 */}
          {category === "ocr" ? (
            <div className="flex flex-col gap-3.5 rounded-lg border border-border p-3.5">
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">输入类型</span>
                <div className="flex flex-wrap gap-1.5">
                  {(["image", "pdf"] as const).map((key) => (
                    <ToggleBlock
                      key={key}
                      label={key === "image" ? "图片" : "PDF"}
                      selected={inputTypes.includes(key)}
                      onClick={() =>
                        setInputTypes((current) =>
                          current.includes(key)
                            ? current.filter((item) => item !== key)
                            : [...current, key]
                        )
                      }
                    />
                  ))}
                </div>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">识别语言</span>
                <div className="flex flex-wrap gap-1.5">
                  {OCR_LANGUAGES.map((lang) => (
                    <ToggleBlock
                      key={lang}
                      label={lang}
                      selected={ocrLanguages.includes(lang)}
                      onClick={() =>
                        setOcrLanguages((current) =>
                          current.includes(lang)
                            ? current.filter((item) => item !== lang)
                            : [...current, lang]
                        )
                      }
                    />
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          {/* Embedding 参数：向量化模态 + 维度 + 输入/批量 */}
          {category === "embedding" ? (
            <div className="flex flex-col gap-3.5 rounded-lg border border-border p-3.5">
              <div className="flex flex-col gap-1.5">
                <span className="text-body-sm font-semibold text-text-2">向量化模态</span>
                <div className="flex gap-1.5">
                  {(Object.keys(EMBEDDING_MODALITY_LABELS) as EmbeddingModality[]).map((key) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setEmbeddingModality(key)}
                      className={cn(
                        "flex-1 cursor-pointer rounded-lg border px-2.5 py-2 text-body-sm font-medium transition-all outline-none",
                        embeddingModality === key
                          ? "border-border-strong bg-surface-selected text-text-1"
                          : "border-border bg-surface-tint text-text-2 hover:bg-surface-hover"
                      )}
                    >
                      {EMBEDDING_MODALITY_LABELS[key]}
                    </button>
                  ))}
                </div>
                <p className="text-label leading-relaxed text-text-3">
                  「文本 + 视觉」将图像与文本编码到同一向量空间，支持跨模态检索；两种模态的向量维度一致。
                </p>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div className="flex flex-col gap-1.5">
                  <span className="text-body-sm font-semibold text-text-2">向量维度</span>
                  <Input
                    value={dimensions}
                    onChange={(event) => setDimensions(event.target.value)}
                    placeholder="如 1024"
                          />
                </div>
                <div className="flex flex-col gap-1.5">
                  <span className="text-body-sm font-semibold text-text-2">最大输入 Token</span>
                  <Input
                    value={maxInput}
                    onChange={(event) => setMaxInput(event.target.value)}
                    placeholder="如 8192"
                          />
                </div>
                <div className="flex flex-col gap-1.5">
                  <span className="text-body-sm font-semibold text-text-2">批量条数</span>
                  <Input
                    value={maxBatch}
                    onChange={(event) => setMaxBatch(event.target.value)}
                    placeholder="如 32"
                          />
                </div>
              </div>
            </div>
          ) : null}

          {/* Reranker 参数：输入/批量；重排后返回的条数（Top N）由调用方的业务逻辑传入，不在此配置 */}
          {category === "reranker" ? (
            <div className="flex flex-col gap-3 rounded-lg border border-border p-3.5">
              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1.5">
                  <span className="text-body-sm font-semibold text-text-2">最大输入 Token</span>
                  <Input
                    value={maxInput}
                    onChange={(event) => setMaxInput(event.target.value)}
                    placeholder="如 8192"
                          />
                </div>
                <div className="flex flex-col gap-1.5">
                  <span className="text-body-sm font-semibold text-text-2">批量条数</span>
                  <Input
                    value={maxBatch}
                    onChange={(event) => setMaxBatch(event.target.value)}
                    placeholder="如 32"
                          />
                </div>
              </div>
              <p className="text-label leading-relaxed text-text-3">
                对召回的候选片段按与查询的相关性重新排序；保留多少条（Top
                N）由具体业务在调用时传入。最大输入为「查询 + 候选文档」拼接后的上限。
              </p>
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <button
            type="button"
            onClick={() => {
              setCategory(config?.category ?? "llm")
              setSmart(
                mode === "edit" ? !config?.contextWindow && !config?.maxOutput : true
              )
              setModelId(config?.modelId ?? "")
              setContextWindow(config?.contextWindow ? String(config.contextWindow) : "")
              setMaxOutput(config?.maxOutput ? String(config.maxOutput) : "")
              setInputTypes(config?.inputTypes ?? ["text"])
              setCapabilities(config?.capabilities ?? [])
              setReasoningLevels(config?.reasoningLevels ?? [])
              setThinkingTemplate(config?.thinkingTemplate ?? "")
              setMapping(config?.reasoningMapping ?? "")
              setNewLevel("")
              setEditingLevel(null)
              setPreviewLevel(config?.reasoningLevels?.[0] ?? "")
              setDragIndex(null)
              setDragOverIndex(null)
              setOcrLanguages(config?.ocrLanguages ?? ["中文", "英文"])
              setEmbeddingModality(config?.embeddingModality ?? "text")
              setDimensions(config?.dimensions ? String(config.dimensions) : "")
              setMaxInput(config?.maxInput ? String(config.maxInput) : "")
              setMaxBatch(config?.maxBatch ? String(config.maxBatch) : "")
            }}
            className="mr-auto cursor-pointer text-body-sm text-text-3 underline-offset-2 transition-colors hover:text-text-1 hover:underline"
          >
            重写表单
          </button>
          <DialogClose asChild>
            <Button variant="ghost">取消</Button>
          </DialogClose>
          <Button disabled={!modelId.trim()} onClick={save}>
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 高级配置里的可勾选方块（带锁定态） */
function ToggleBlock({
  label,
  selected,
  locked = false,
  onClick,
}: {
  label: string
  selected: boolean
  locked?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      disabled={locked}
      onClick={onClick}
      className={cn(
        "flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-body-sm font-medium transition-all outline-none",
        selected
          ? "border-border-strong bg-surface-selected text-text-1"
          : "border-border bg-surface-tint text-text-2 hover:bg-surface-hover",
        locked && "cursor-default opacity-80"
      )}
    >
      {locked ? (
        <Lock className="size-3 text-text-3" />
      ) : (
        <span
          className={cn(
            "grid size-3.5 place-items-center rounded-sm border transition-all",
            selected
              ? "border-transparent bg-text-1 text-background"
              : "border-border-strong"
          )}
        >
          {selected ? <Check className="size-2.5" /> : null}
        </span>
      )}
      {label}
    </button>
  )
}
