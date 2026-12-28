import { useState } from "react"

import { Input } from "@workspace/ui/components/input"
import { Switch } from "@workspace/ui/components/switch"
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
import { Button } from "@workspace/ui/components/button"

import { PopoverSelect, type PopoverSelectOption } from "@/components/popover-select"
import {
  validateWebEngineUrl,
  type WebEngineAccess,
  type WebEngineGroup,
} from "@/lib/types"

/** 引擎表单草稿（内置引擎保存为字段补丁，自定义引擎整体保存） */
export type WebEngineDraft = {
  name: string
  group: WebEngineGroup
  url: string
  note: string
  access: WebEngineAccess
  defaultOn: boolean
}

/** 表单回填用：当前生效值 + 是否自定义（决定保存去向，由 WebPanel 处理） */
export type WebEngineFormTarget = {
  id: string
  custom: boolean
  draft: WebEngineDraft
}

const GROUP_OPTIONS: PopoverSelectOption<WebEngineGroup>[] = [
  { value: "cn", label: "国内引擎", desc: "直连可用，中文结果优先" },
  { value: "global", label: "国际引擎", desc: "需可访问国际网络" },
  { value: "vertical", label: "垂直站点", desc: "适合站内 / 学术检索" },
]

/** 搜索引擎新增 / 编辑弹窗（A-29 引擎可维护）：本地草稿 + 与后端
 *  validate_engine_url 同口径的派生校验 + 内联红字提示。 */
export function WebEngineDialog({
  mode,
  target,
  onSave,
  onClose,
}: {
  mode: "create" | "edit"
  target: WebEngineFormTarget | null
  onSave: (draft: WebEngineDraft) => void
  onClose: () => void
}) {
  const draft = target?.draft
  const [name, setName] = useState(draft?.name ?? "")
  const [group, setGroup] = useState<WebEngineGroup>(draft?.group ?? "vertical")
  const [url, setUrl] = useState(draft?.url ?? "")
  const [note, setNote] = useState(draft?.note ?? "")
  const [intl, setIntl] = useState(draft?.access === "intl")
  const [defaultOn, setDefaultOn] = useState(draft?.defaultOn ?? true)

  const nameTrimmed = name.trim()
  const urlTrimmed = url.trim()
  // 与后端同口径：https、恰好一个 {q} 且在查询串、公网域名、长度上限
  const urlError = urlTrimmed ? validateWebEngineUrl(urlTrimmed) : null
  const noteTooLong = note.trim().length > 120
  const valid = nameTrimmed.length > 0 && nameTrimmed.length <= 60 && !urlError && !noteTooLong

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(38rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>
            {mode === "create" ? "新增搜索引擎" : `编辑引擎 · ${target?.id ?? ""}`}
          </DialogTitle>
          <DialogClose asChild>
            <DialogCloseButton />
          </DialogClose>
        </DialogHeader>
        <DialogBody className="gap-3">
          {mode === "create" ? (
            <p className="text-body-sm leading-relaxed text-subtle-foreground">
              搜索会把查询词填入 URL 模板的 {"{q}"} 占位后抓取公开结果页，
              用全页锚点兜底解析（无需适配特定站点结构）。
            </p>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-muted-foreground">名称</span>
            <Input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="如：SearXNG 聚合"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-muted-foreground">所属分组</span>
            <PopoverSelect
              value={group}
              options={GROUP_OPTIONS}
              onChange={setGroup}
              className="w-full"
              triggerClassName="h-9 w-full"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-muted-foreground">URL 模板</span>
            <Input
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://searx.example.com/search?q={q}"
              className="h-9 rounded-lg font-mono text-body-sm"
            />
            <span className="text-label leading-relaxed text-subtle-foreground">
              https 地址，{"{q}"} 为查询占位符（必须放在 ? 之后的查询串里）。
              该域名将加入搜索白名单，请只添加可信站点。
            </span>
            {urlError ? (
              <span className="text-label text-status-danger">{urlError}</span>
            ) : null}
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-body-sm font-semibold text-muted-foreground">备注（可选）</span>
            <Input
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="展示在引擎名下方，如：自建聚合站"
            />
            {noteTooLong ? (
              <span className="text-label text-status-danger">备注过长（上限 120 字符）</span>
            ) : null}
          </div>
          <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
            <div className="min-w-0">
              <p className="text-body-sm font-semibold text-foreground">需要国际网络</p>
              <p className="mt-0.5 text-label leading-relaxed text-subtle-foreground">
                仅作提示徽章（不可达时该引擎记为失败），不改变请求行为。
              </p>
            </div>
            <Switch checked={intl} onCheckedChange={setIntl} aria-label="需要国际网络" />
          </div>
          <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
            <div className="min-w-0">
              <p className="text-body-sm font-semibold text-foreground">默认启用</p>
              <p className="mt-0.5 text-label leading-relaxed text-subtle-foreground">
                开关缺省时的状态（已有显式开关的用户配置不受影响）。
              </p>
            </div>
            <Switch checked={defaultOn} onCheckedChange={setDefaultOn} aria-label="默认启用" />
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            disabled={!valid}
            onClick={() =>
              onSave({
                name: nameTrimmed,
                group,
                url: urlTrimmed,
                note: note.trim(),
                access: intl ? "intl" : "direct",
                defaultOn,
              })
            }
          >
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
