import * as React from "react"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import {
  AlertTriangle,
  ChevronDown,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
} from "lucide-react"
import { cn } from "cn"

import { useToast } from "@/components/toast"
import { PopoverSelect, type PopoverSelectOption } from "@/components/popover-select"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Switch } from "@workspace/ui/components/switch"
import { GroupCard, PanelTitle, SettingRow } from "../settings-page"
import { ConfirmDialog } from "./shared"
import {
  BATCH_SIZE_OPTIONS,
  CONTEXT_MODES,
  CONTEXT_MODE_DESCS,
  CONTEXT_MODE_LABELS,
  MAX_CHARS_OPTIONS,
  MAX_INPUT_TOKENS_OPTIONS,
  generationPercent,
  normalizeContextPreview,
  normalizeContextStats,
  type ContextModelIssue,
  type ContextPreview,
  type ContextStats,
  type ContextualConfig,
} from "@/lib/kb-context-config"
import { CONTEXT_PROGRESS_EVENT } from "@/lib/kb-context-events"
import { useWorkbench } from "@/lib/store"
import {
  kbContextConfigure,
  kbContextPreview,
  kbContextReconcileNow,
  kbContextRetryFailed,
  kbContextStats,
} from "@/lib/tauri"
import type { ContextMode } from "@/lib/types"

const MODE_OPTIONS: PopoverSelectOption<ContextMode>[] = CONTEXT_MODES.map((mode) => ({
  value: mode,
  label: CONTEXT_MODE_LABELS[mode],
  desc: CONTEXT_MODE_DESCS[mode],
}))

const numberOptions = (values: readonly number[], suffix: string) =>
  values.map((value) => ({ value: String(value), label: `${value} ${suffix}` }))

const MAX_CHARS_SELECT = numberOptions(MAX_CHARS_OPTIONS, "字")
const MAX_INPUT_TOKENS_SELECT = numberOptions(MAX_INPUT_TOKENS_OPTIONS, "tokens")
const BATCH_SIZE_SELECT = numberOptions(BATCH_SIZE_OPTIONS, "段 / 轮")

function formatNumber(value: number): string {
  return value.toLocaleString("zh-CN")
}

/** 生成模型不可用时的提示：按后端返回的原因区分，避免「配了却显示未配置」 */
function modelIssueCopy(issue: ContextModelIssue | null): { title: string; desc: string } {
  switch (issue) {
    case "missing":
      return {
        title: "生成模型已被删除",
        desc: "「知识文档 → 模型设置」里选中的内容整理模型已不在供应商模型列表中（模型或供应商被移除），请重新选择；恢复前补偿任务不会发起请求。",
      }
    case "disabled":
      return {
        title: "生成模型已停用",
        desc: "选中的内容整理模型或其供应商当前处于停用状态，启用后补偿任务才会生成卡片。Embedding 模型在「切片策略」中按文档绑定。",
      }
    case "unsupported":
      return {
        title: "生成模型类别不符",
        desc: "内容整理模型需为 LLM 或 VLM；当前选中的不是这两类（例如 Embedding / OCR 模型），请在「知识文档 → 模型设置」重新选择。",
      }
    default:
      return {
        title: "尚未配置生成模型",
        desc: "上下文卡由「知识文档 → 模型设置」中的 LLM 生成；未配置时补偿任务不会发起请求，已开启的模式也不会产生卡片。Embedding 模型在「切片策略」中按文档绑定。",
      }
  }
}

/**
 * 设置 → 知识大脑 → 索引增强：上下文卡的模式 / 子开关 / 回填管控 / 成本观测。
 * 配置写入走后端 `kb_context_configure`（校验 + 按文档置脏），进度经
 * `kb-context-progress` 事件推进；切「启用」前先预演重嵌入量并确认。
 */
export function IndexEnhancePanel() {
  const { toast } = useToast()
  const { openSettings, requestDocsModels } = useWorkbench()
  const [stats, setStats] = React.useState<ContextStats | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [advancedOpen, setAdvancedOpen] = React.useState(false)
  const [pendingMode, setPendingMode] = React.useState<ContextPreview | null>(null)

  const load = React.useCallback(() => {
    kbContextStats()
      .then((raw) => {
        setStats(normalizeContextStats(raw))
        setLoadError(null)
      })
      .catch((error: unknown) => {
        setLoadError(String((error as Error).message ?? error))
      })
  }, [])

  React.useEffect(() => {
    load()
  }, [load])

  // 进度事件只更新轻量计数（成本预演是重查询，只在挂载 / 操作后拉）
  React.useEffect(() => {
    let disposed = false
    let unlisten: UnlistenFn | undefined
    void listen<{
      generated?: number
      pending?: number
      failed?: number
      indexDirty?: number
      tokensTotal?: number
    }>(CONTEXT_PROGRESS_EVENT, (event) => {
      if (disposed) {
        return
      }
      const payload = event.payload ?? {}
      setStats((current) =>
        current
          ? {
              ...current,
              generated: payload.generated ?? current.generated,
              pending: payload.pending ?? current.pending,
              failed: payload.failed ?? current.failed,
              indexDirty: payload.indexDirty ?? current.indexDirty,
              tokensTotal: payload.tokensTotal ?? current.tokensTotal,
            }
          : current
      )
    })
      .then((stop) => {
        if (disposed) {
          stop()
        } else {
          unlisten = stop
        }
      })
      .catch(() => {})
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  const apply = React.useCallback(
    async (
      patch: Partial<ContextualConfig>,
      key: string,
      successTitle: string
    ): Promise<boolean> => {
      const current = stats
      if (!current) {
        return false
      }
      setBusy(key)
      try {
        const next = { ...current.config, ...patch }
        setStats(normalizeContextStats(await kbContextConfigure(next)))
        toast("success", successTitle)
        return true
      } catch (error) {
        toast("danger", "配置保存失败", String((error as Error).message ?? error))
        return false
      } finally {
        setBusy(null)
      }
    },
    [stats, toast]
  )

  const requestMode = React.useCallback(
    async (mode: ContextMode) => {
      if (!stats || mode === stats.config.mode) {
        return
      }
      if (mode !== "on") {
        await apply({ mode }, "mode", `索引增强已切换为「${CONTEXT_MODE_LABELS[mode]}」`)
        return
      }
      setBusy("mode")
      try {
        setPendingMode(normalizeContextPreview(await kbContextPreview("on")))
      } catch (error) {
        toast("danger", "预演失败", String((error as Error).message ?? error))
      } finally {
        setBusy(null)
      }
    },
    [apply, stats, toast]
  )

  const retryFailed = async () => {
    setBusy("retry")
    try {
      setStats(normalizeContextStats(await kbContextRetryFailed()))
      toast("info", "失败分段已重新入队", "补偿任务会在下一轮重试，最多 3 次")
    } catch (error) {
      toast("danger", "重试失败", String((error as Error).message ?? error))
    } finally {
      setBusy(null)
    }
  }

  const reconcileNow = async () => {
    setBusy("reconcile")
    try {
      setStats(normalizeContextStats(await kbContextReconcileNow()))
      toast("info", "已触发补齐", "全部分段已置脏，补偿任务将在后台逐文档对齐索引")
    } catch (error) {
      toast("danger", "补齐触发失败", String((error as Error).message ?? error))
    } finally {
      setBusy(null)
    }
  }

  if (loadError) {
    return (
      <>
        <PanelTitle title="索引增强" desc="为文档分段生成上下文卡，让检索命中脱离上下文的切片。" />
        <div className="lite flex flex-col items-center gap-2 rounded-xl px-4 py-10 text-center">
          <AlertTriangle className="size-5 text-status-danger" />
          <p className="text-body-sm text-muted-foreground">读取索引增强状态失败</p>
          <p className="max-w-lg text-caption leading-relaxed text-subtle-foreground">{loadError}</p>
          <Button variant="secondary" size="sm" onClick={() => void load()}>
            重试
          </Button>
        </div>
      </>
    )
  }

  if (!stats) {
    return (
      <>
        <PanelTitle title="索引增强" desc="为文档分段生成上下文卡，让检索命中脱离上下文的切片。" />
        <div className="lite rounded-xl px-4 py-10 text-center text-body-sm text-subtle-foreground">
          正在读取索引增强状态…
        </div>
      </>
    )
  }

  const config = stats.config
  const modeOn = config.mode === "on"
  const percent = generationPercent(stats.generated, stats.total)

  return (
    <>
      <PanelTitle
        title="索引增强"
        desc="为每个文档分段生成「来源 + 主题 + 实体 + 消歧」的上下文卡，与分段绑定后参与全文索引、向量嵌入与重排。卡片由文档模型中的 LLM 离线生成，不阻塞导入与检索。"
      />

      {/* 模型未配置指引 */}
      {stats.modelReady ? null : (
        <div className="lite mb-3 flex flex-wrap items-start gap-2.5 rounded-xl px-4 py-3.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-warning" />
          <div className="min-w-[12rem] flex-1">
            <p className="text-body-sm font-semibold text-foreground">
              {modelIssueCopy(stats.modelIssue).title}
            </p>
            <p className="mt-1 text-body-sm leading-relaxed text-subtle-foreground">
              {modelIssueCopy(stats.modelIssue).desc}
            </p>
          </div>
          <Button
            variant="secondary"
            size="xs"
            onClick={() => {
              // 直达「知识文档 → 模型设置」弹窗（只切分区还要用户再找一次入口）
              requestDocsModels()
              openSettings("knowledge-docs")
            }}
          >
            去配置模型
          </Button>
        </div>
      )}

      {/* 模式与开关 */}
      <GroupCard>
        <SettingRow
          label="索引模式"
          desc="关闭不生成；影子只生成与统计，不改变索引与检索；启用后卡片参与全文索引 / 向量 / 重排。切到启用前会先预演重嵌入量。"
        >
          <div className="flex items-center gap-2">
            {config.paused ? <Badge variant="warning">已暂停</Badge> : null}
            <PopoverSelect
              value={config.mode}
              options={MODE_OPTIONS}
              onChange={(mode) => void requestMode(mode)}
              disabled={busy === "mode"}
              className="w-40"
              ariaLabel="索引模式"
            />
          </div>
        </SettingRow>
        <SettingRow
          label="参与全文索引"
          desc="卡片写入 FTS 的 context 字段（文档名恒写入，不受此开关约束）。"
        >
          <Switch
            checked={config.useInKeywordIndex}
            disabled={!modeOn || busy === "keyword"}
            aria-label="卡片参与全文索引"
            onCheckedChange={(checked) =>
              void apply(
                { useInKeywordIndex: checked },
                "keyword",
                checked ? "卡片将写入全文索引" : "卡片已退出全文索引"
              )
            }
          />
        </SettingRow>
        <SettingRow
          label="参与向量嵌入"
          desc="嵌入文本升级为「文档名 + 章节路径 + 卡片 + 正文」；开启会改变余弦分布，阈值需按评测重标定。"
        >
          <Switch
            checked={config.useInEmbedding}
            disabled={!modeOn || busy === "embedding"}
            aria-label="卡片参与向量嵌入"
            onCheckedChange={(checked) =>
              void apply(
                { useInEmbedding: checked },
                "embedding",
                checked ? "嵌入将携带上下文卡" : "嵌入回退为「标题 + 正文」"
              )
            }
          />
        </SettingRow>
        <SettingRow
          label="参与重排送审"
          desc="重排模型的送审文本在卡片可用时升级为「文档名 + 标题 + 卡片 + 正文」。"
        >
          <Switch
            checked={config.useInRerank}
            disabled={!modeOn || busy === "rerank"}
            aria-label="卡片参与重排送审"
            onCheckedChange={(checked) =>
              void apply({ useInRerank: checked }, "rerank", "重排送审口径已更新")
            }
          />
        </SettingRow>
        <SettingRow
          label="合批生成"
          desc="同一文档的多个待生成分段合并为一次请求（按分段序号对齐；请求失败或漏卡自动回退逐段）。只改变请求组织方式，卡片口径不变，默认开启。"
        >
          <Switch
            checked={config.useBatchGeneration}
            disabled={config.mode === "off" || busy === "batch"}
            aria-label="同文档多分段合批生成"
            onCheckedChange={(checked) =>
              void apply(
                { useBatchGeneration: checked },
                "batch",
                checked ? "后续生成按文档合批" : "后续生成恢复逐段请求"
              )
            }
          />
        </SettingRow>
      </GroupCard>

      {/* 进度与成本 */}
      <div className="mb-2 mt-7 flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-title-sm font-bold text-foreground">回填进度与成本</h2>
          <p className="mt-1 text-body-sm text-subtle-foreground">
            补偿任务每轮按新文档优先逐段生成，卡片就绪的文档一次性补齐索引。
          </p>
        </div>
        <Badge variant="brand">
          <Sparkles className="size-3" />
          {CONTEXT_MODE_LABELS[config.mode]}模式
        </Badge>
      </div>
      <div className="lite rounded-xl px-4 py-4">
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-body-sm font-semibold text-foreground">
            已生成 {formatNumber(stats.generated)} / {formatNumber(stats.total)} 段
          </p>
          <p className="text-caption text-subtle-foreground">{percent}%</p>
        </div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-accent-strong">
          <div
            className="h-full rounded-full bg-muted-foreground transition-[width] duration-(--duration-shift) ease-glass"
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="mt-3 grid grid-cols-2 gap-2 @min-[40rem]:grid-cols-4">
          <StatTile label="待生成" value={stats.pending} />
          <StatTile label="失败" value={stats.failed} tone={stats.failed > 0 ? "warning" : "normal"} />
          <StatTile label="待补齐" value={stats.indexDirty} />
          <StatTile label="缓存命中" value={stats.cardsReused} />
          <StatTile label="累计 tokens" value={stats.tokensTotal} />
          <StatTile label="预计重嵌入" value={stats.pendingEmbedChunks} unit="条" />
          <StatTile label="待重写 FTS" value={stats.pendingFtsSegments} unit="段" />
          <StatTile label="提示词版本" value={stats.promptVersion} raw />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            disabled={busy !== null}
            onClick={() =>
              void apply(
                { paused: !config.paused },
                "pause",
                config.paused ? "回填已继续" : "回填已暂停"
              )
            }
          >
            {config.paused ? <Play className="size-4" /> : <Pause className="size-4" />}
            {config.paused ? "继续回填" : "暂停回填"}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy !== null || stats.failed === 0}
            onClick={() => void retryFailed()}
          >
            <RotateCcw className="size-4" />
            重试失败
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy !== null}
            onClick={() => void reconcileNow()}
          >
            <RefreshCw className="size-4" />
            立即补齐
          </Button>
          {config.paused ? (
            <span className="text-caption text-subtle-foreground">
              暂停只停止生成与补齐，已生成的卡片与现有索引保持不变。
            </span>
          ) : null}
        </div>
      </div>

      {/* 按库生效模式 */}
      <div className="mb-2 mt-7">
        <h2 className="text-title-sm font-bold text-foreground">按库生效模式</h2>
        <p className="mt-1 text-body-sm text-subtle-foreground">
          知识库可单独覆盖全局模式（在「知识库」页设置），同一文档属于多个库时取最宽松者；
          未关联库的文档跟随全局。
        </p>
      </div>
      <div className="lite overflow-hidden rounded-xl">
        <table className="w-full border-collapse text-body-sm">
          <thead>
            <tr className="border-b border-border text-left text-caption text-subtle-foreground">
              <th className="px-3.5 py-2 font-medium">知识库</th>
              <th className="px-2 py-2 font-medium">覆盖</th>
              <th className="px-2 py-2 font-medium">生效</th>
              <th className="px-2 py-2 text-right font-medium">文档</th>
              <th className="px-2 py-2 text-right font-medium">生成</th>
              <th className="px-2 py-2 text-right font-medium">待生成</th>
              <th className="px-2 py-2 text-right font-medium">失败</th>
              <th className="px-3.5 py-2 text-right font-medium">待补齐</th>
            </tr>
          </thead>
          <tbody>
            {stats.bases.map((base) => (
              <tr key={base.id} className="border-b border-border last:border-b-0">
                <td className="max-w-[14rem] truncate px-3.5 py-2 text-foreground">{base.name}</td>
                <td className="px-2 py-2 text-subtle-foreground">
                  {base.override ? CONTEXT_MODE_LABELS[base.override] : "跟随全局"}
                </td>
                <td className="px-2 py-2">
                  <ModeBadge mode={base.effective} />
                </td>
                <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">{base.docs}</td>
                <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">
                  {base.generated}
                </td>
                <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">{base.pending}</td>
                <td
                  className={cn(
                    "px-2 py-2 text-right tabular-nums",
                    base.failed > 0 ? "text-status-warning" : "text-muted-foreground"
                  )}
                >
                  {base.failed}
                </td>
                <td className="px-3.5 py-2 text-right tabular-nums text-muted-foreground">
                  {base.indexDirty}
                </td>
              </tr>
            ))}
            {stats.unassigned.docs > 0 ? (
              <tr>
                <td className="px-3.5 py-2 text-subtle-foreground">未关联知识库</td>
                <td className="px-2 py-2 text-subtle-foreground">跟随全局</td>
                <td className="px-2 py-2">
                  <ModeBadge mode={config.mode} />
                </td>
                <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">
                  {stats.unassigned.docs}
                </td>
                <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">
                  {stats.unassigned.generated}
                </td>
                <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">
                  {stats.unassigned.pending}
                </td>
                <td
                  className={cn(
                    "px-2 py-2 text-right tabular-nums",
                    stats.unassigned.failed > 0 ? "text-status-warning" : "text-muted-foreground"
                  )}
                >
                  {stats.unassigned.failed}
                </td>
                <td className="px-3.5 py-2 text-right tabular-nums text-muted-foreground">
                  {stats.unassigned.indexDirty}
                </td>
              </tr>
            ) : null}
            {stats.bases.length === 0 && stats.unassigned.docs === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-6 text-center text-subtle-foreground">
                  还没有可统计的文档。导入文档并完成处理后，这里会显示各知识库的生成进度。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {/* 高级参数 */}
      <div className="mt-7">
        <button
          type="button"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((open) => !open)}
          className="flex cursor-pointer items-center gap-1.5 rounded-md text-body-sm font-semibold text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:text-foreground"
        >
          <ChevronDown
            className={cn(
              "size-3.5 transition-transform duration-(--duration-fast) ease-spring",
              advancedOpen && "rotate-180"
            )}
          />
          高级参数
        </button>
        {advancedOpen ? (
          <div className="lite mt-2 rounded-lg px-4 py-3.5">
            <p className="mb-2 text-caption leading-relaxed text-subtle-foreground">
              改动即时生效：数值只影响后续生成，不会重算已有卡片；卡片字数变化会让指纹失配，
              受影响的分段会在下一轮重新生成。
            </p>
            <div className="grid grid-cols-1 gap-x-6 gap-y-3 @min-[44rem]:grid-cols-3">
              <ParamField label="卡片字数上限">
                <PopoverSelect
                  value={String(config.maxChars)}
                  options={MAX_CHARS_SELECT}
                  onChange={(value) =>
                    void apply({ maxChars: Number(value) }, "maxChars", "卡片字数上限已保存")
                  }
                  className="w-full"
                  triggerClassName="w-full"
                  ariaLabel="卡片字数上限"
                />
              </ParamField>
              <ParamField label="输入 token 预算">
                <PopoverSelect
                  value={String(config.maxInputTokens)}
                  options={MAX_INPUT_TOKENS_SELECT}
                  onChange={(value) =>
                    void apply(
                      { maxInputTokens: Number(value) },
                      "maxInputTokens",
                      "输入预算已保存"
                    )
                  }
                  className="w-full"
                  triggerClassName="w-full"
                  ariaLabel="输入 token 预算"
                />
              </ParamField>
              <ParamField label="单轮生成分段数">
                <PopoverSelect
                  value={String(config.batchSize)}
                  options={BATCH_SIZE_SELECT}
                  onChange={(value) =>
                    void apply({ batchSize: Number(value) }, "batchSize", "单轮批量已保存")
                  }
                  className="w-full"
                  triggerClassName="w-full"
                  ariaLabel="单轮生成分段数"
                />
              </ParamField>
            </div>
          </div>
        ) : null}
      </div>

      {/* 切 on 的确认：预演重嵌入量 */}
      {pendingMode ? (
        <ConfirmDialog
          title="启用上下文卡索引"
          confirmLabel="启用"
          confirmVariant="default"
          message={
            <>
              确认切换为「启用」？将按当前卡片重写全文索引约 {pendingMode.ftsSegments} 个分段，
              并重嵌入约 {formatNumber(pendingMode.reembedChunks)} 条子切片（共置脏{" "}
              {pendingMode.dirtySegments} 个分段）。
              <br />
              任务在后台逐文档补齐，可随时暂停；按知识库单独设置了模式的文档不受本次全局切换影响。
            </>
          }
          onConfirm={() => {
            const preview = pendingMode
            setPendingMode(null)
            void apply({ mode: "on" }, "mode", "索引增强已启用").then((ok) => {
              if (ok && preview.reembedChunks > 0) {
                toast(
                  "info",
                  "后台补齐已开始",
                  `约 ${formatNumber(preview.reembedChunks)} 条子切片将在补偿任务中重嵌入`
                )
              }
            })
          }}
          onClose={() => setPendingMode(null)}
        />
      ) : null}
    </>
  )
}

function StatTile({
  label,
  value,
  unit,
  tone = "normal",
  raw = false,
}: {
  label: string
  value: number | string
  unit?: string
  tone?: "normal" | "warning"
  raw?: boolean
}) {
  return (
    <div className="rounded-lg bg-muted px-2.5 py-2">
      <p className="text-caption text-subtle-foreground">{label}</p>
      <p
        className={cn(
          "mt-0.5 text-body-sm font-semibold tabular-nums",
          tone === "warning" ? "text-status-warning" : "text-foreground"
        )}
      >
        {raw || typeof value === "string" ? value : formatNumber(value)}
        {unit ? <span className="ml-0.5 text-caption font-normal text-subtle-foreground">{unit}</span> : null}
      </p>
    </div>
  )
}

function ModeBadge({ mode }: { mode: ContextMode }) {
  if (mode === "on") {
    return <Badge variant="brand">{CONTEXT_MODE_LABELS[mode]}</Badge>
  }
  return <Badge>{CONTEXT_MODE_LABELS[mode]}</Badge>
}

function ParamField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-caption font-semibold text-muted-foreground">{label}</span>
      {children}
    </label>
  )
}
