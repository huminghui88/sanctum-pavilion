import * as React from "react"
import {
  AlertTriangle,
  Download,
  FolderTree,
  Loader2,
  LocateFixed,
  Play,
  Search,
  Sparkles,
  Square,
} from "lucide-react"

import { useToast } from "@/components/toast"
import { PopoverSelect, type PopoverSelectOption } from "@/components/popover-select"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Textarea } from "@workspace/ui/components/textarea"
import { PanelTitle } from "../settings-page"
import { ConfirmDialog } from "./shared"
import {
  DROP_REASON_HINTS,
  DROP_REASON_LABELS,
  VECTOR_CALIBER_HINTS,
  VECTOR_CALIBER_LABELS,
  buildDiagnosisExport,
  chunkPositionLabel,
  countCandidates,
  formatRatio,
  formatScore,
  normalizeSearchOutcome,
  parseBatchCases,
  splitCandidates,
  summarizeBatch,
  type BaseDiagnosis,
  type BatchCaseResult,
  type CandidateDiagnosis,
  type DropReason,
  type SearchOutcomeView,
} from "@/lib/retrieval-diagnosis"
import { DEFAULT_RECALL_THRESHOLDS, formatCosine, formatPercent } from "@/lib/recall-thresholds"
import { docsInBase } from "@/lib/doc-tree"
import { useWorkbench } from "@/lib/store"
import { useDocNodes, useKnowledgeBases } from "@/lib/use-knowledge"
import {
  kbRetrievalConfigure,
  kbRetrievalState,
  kbSearch,
  type KbRetrievalConfig,
} from "@/lib/tauri"

/** 调试检索固定参数：足够大的预算（只观察召回与红线，不受上下文余量影响） */
const DEBUG_TOP_N = 8
const DEBUG_BUDGET_TOKENS = 240_000

const REASON_VARIANT: Record<DropReason, "danger" | "warning" | "default"> = {
  redline: "danger",
  convergence: "warning",
  topK: "default",
  budget: "default",
  duplicate: "default",
}

const BATCH_EXAMPLE = [
  "住宿标准 | 住宿标准是每晚多少钱",
  "负例-天气 | 今天天气怎么样",
  "文档定位 | 差旅管理办法说了什么",
].join("\n")

/**
 * 设置 → 知识大脑 → 检索调试：直接调用 `kb_search` 的诊断模式，展示每个候选
 * 的覆盖率 / 余弦 / 短语信号 / 命中分片序号，以及被剔除的候选与原因。
 * 单条模式只读（不写索引、不改配置）；批量模式把多个用例的诊断结果导出 JSON，
 * 供后端阈值扫描（阶段 2.2）重放不同门槛下的正例保留率 / 负例误注率。
 */
export function RetrievalDebugPanel() {
  const { toast } = useToast()
  const [bases] = useKnowledgeBases()
  const [nodes] = useDocNodes()
  const [baseId, setBaseId] = React.useState("")
  const [mode, setMode] = React.useState<"single" | "batch">("single")
  const [query, setQuery] = React.useState("")
  const [running, setRunning] = React.useState(false)
  const [outcome, setOutcome] = React.useState<SearchOutcomeView | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [batchText, setBatchText] = React.useState("")
  const [batchRunning, setBatchRunning] = React.useState(false)
  const [batchTotal, setBatchTotal] = React.useState(0)
  const [batchResults, setBatchResults] = React.useState<BatchCaseResult[]>([])
  const stopRef = React.useRef(false)
  const [retrieval, setRetrieval] = React.useState<KbRetrievalConfig | null>(null)
  const [retrievalBusy, setRetrievalBusy] = React.useState(false)
  const [retrievalConfirm, setRetrievalConfirm] = React.useState(false)
  const [metadataBusy, setMetadataBusy] = React.useState(false)

  React.useEffect(() => {
    let alive = true
    kbRetrievalState()
      .then((config) => {
        if (alive) {
          setRetrieval(config)
        }
      })
      .catch(() => {
        // 回显失败不阻塞调试（开关按钮保持禁用，检索仍可用）
      })
    return () => {
      alive = false
    }
  }, [])

  const toggleFolderPath = () => {
    if (!retrieval) {
      return
    }
    setRetrievalBusy(true)
    kbRetrievalConfigure({
      ...retrieval,
      folderPathEnabled: !retrieval.folderPathEnabled,
    })
      .then((config) => {
        setRetrieval(config)
        toast(
          "success",
          config.folderPathEnabled ? "文件夹路径检索已开启" : "文件夹路径检索已关闭",
          "全文索引已按新口径重建"
        )
      })
      .catch((reason: unknown) => {
        toast("danger", "切换失败", String((reason as Error).message ?? reason))
      })
      .finally(() => {
        setRetrievalBusy(false)
        setRetrievalConfirm(false)
      })
  }

  /** 元数据短语加成：只影响排序，不重建索引，切换无需确认弹窗 */
  const toggleMetadataBonus = () => {
    if (!retrieval) {
      return
    }
    setMetadataBusy(true)
    kbRetrievalConfigure({
      ...retrieval,
      metadataPhraseBonus: !retrieval.metadataPhraseBonus,
    })
      .then((config) => {
        setRetrieval(config)
        toast(
          "success",
          config.metadataPhraseBonus ? "元数据短语加成已开启" : "元数据短语加成已关闭",
          "仅影响排序（文档名 / 文件夹名整串命中），不重建索引"
        )
      })
      .catch((reason: unknown) => {
        toast("danger", "切换失败", String((reason as Error).message ?? reason))
      })
      .finally(() => setMetadataBusy(false))
  }

  const baseOptions: PopoverSelectOption<string>[] = [
    {
      value: "",
      label: "全部知识库",
      desc: bases.length > 0 ? `共 ${bases.length} 个` : "尚未创建知识库",
    },
    ...bases.map((base) => ({
      value: base.id,
      label: base.name,
      desc: `${docsInBase(base, nodes).length} 个文档`,
    })),
  ]

  /** 当前选择的目标库；没有可用知识库时提示并返回 null */
  const resolveBaseIds = (): string[] | null => {
    const ids = baseId ? [baseId] : bases.map((base) => base.id)
    if (ids.length === 0) {
      toast("warning", "没有可检索的知识库", "请先在「知识库」页创建并关联文档")
      return null
    }
    return ids
  }

  const run = () => {
    const trimmed = query.trim()
    if (!trimmed) {
      return
    }
    const baseIds = resolveBaseIds()
    if (!baseIds) {
      return
    }
    setRunning(true)
    setError(null)
    kbSearch({
      query: trimmed,
      baseIds,
      topN: DEBUG_TOP_N,
      budgetTokens: DEBUG_BUDGET_TOKENS,
      mode: "explicit",
      diagnose: true,
    })
      .then((raw) => setOutcome(normalizeSearchOutcome(raw)))
      .catch((reason: unknown) => {
        setOutcome(null)
        setError(String((reason as Error).message ?? reason))
      })
      .finally(() => setRunning(false))
  }

  const runBatch = async () => {
    const cases = parseBatchCases(batchText)
    if (cases.length === 0) {
      toast("warning", "没有可运行的用例", "每行格式为「标签 | query」，空行与 # 注释会忽略")
      return
    }
    const baseIds = resolveBaseIds()
    if (!baseIds) {
      return
    }
    stopRef.current = false
    setBatchRunning(true)
    setBatchTotal(cases.length)
    setBatchResults([])
    const collected: BatchCaseResult[] = []
    for (const item of cases) {
      if (stopRef.current) {
        break
      }
      try {
        const raw = await kbSearch({
          query: item.query,
          baseIds,
          topN: DEBUG_TOP_N,
          budgetTokens: DEBUG_BUDGET_TOKENS,
          mode: "explicit",
          diagnose: true,
        })
        collected.push({ ...item, outcome: normalizeSearchOutcome(raw), error: null })
      } catch (reason: unknown) {
        collected.push({
          ...item,
          outcome: null,
          error: String((reason as Error).message ?? reason),
        })
      }
      setBatchResults([...collected])
    }
    setBatchRunning(false)
    toast(
      "success",
      stopRef.current ? "批量检索已停止" : "批量检索完成",
      `已完成 ${collected.length}/${cases.length} 条`
    )
  }

  const exportBatch = () => {
    if (batchResults.length === 0) {
      return
    }
    const selected = baseId ? bases.filter((base) => base.id === baseId) : bases
    const json = buildDiagnosisExport(batchResults, {
      exportedAt: Date.now(),
      baseIds: selected.map((base) => base.id),
      baseNames: selected.map((base) => base.name),
      topN: DEBUG_TOP_N,
      budgetTokens: DEBUG_BUDGET_TOKENS,
    })
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    downloadJson(`retrieval-diagnosis-${stamp}.json`, json)
    toast(
      "success",
      "诊断数据已导出",
      "用 KB_DIAG_EXPORT=<文件> cargo test threshold_sweep_from_export -- --ignored --nocapture 生成阈值扫描报告"
    )
  }

  return (
    <>
      <PanelTitle
        title="检索调试"
        desc="用诊断模式跑检索，逐候选查看相关性信号与终态原因。单条只读；批量结果可导出 JSON 做阈值扫描。"
      />

      <div className="lite mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-3">
        <div className="flex items-start gap-2">
          <FolderTree className="mt-0.5 size-4 shrink-0 text-subtle-foreground" />
          <div>
            <p className="text-body-sm font-semibold text-foreground">
              文件夹路径参与检索（实验性）
            </p>
            <p className="mt-0.5 text-caption leading-relaxed text-subtle-foreground">
              开启后文件夹路径写入全文索引（低权重），「XX 文件夹里的制度」类提问可召回并豁免红线；
              切换会重建全文索引。默认关闭。
            </p>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant={retrieval?.folderPathEnabled ? "secondary" : "ghost"}
          disabled={!retrieval || retrievalBusy}
          onClick={() => setRetrievalConfirm(true)}
        >
          {retrievalBusy ? <Loader2 className="size-4 animate-spin" /> : null}
          {retrieval?.folderPathEnabled ? "已开启" : "已关闭"}
        </Button>
      </div>

      <div className="lite mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-3">
        <div className="flex items-start gap-2">
          <Sparkles className="mt-0.5 size-4 shrink-0 text-subtle-foreground" />
          <div>
            <p className="text-body-sm font-semibold text-foreground">
              元数据短语加成（实验性）
            </p>
            <p className="mt-0.5 text-caption leading-relaxed text-subtle-foreground">
              文档名 / 文件夹名整串命中意图片段时，在融合分上叠加小幅加成（只影响排序，
              不放宽红线；切换不重建索引）。默认关闭，待实测数据确认后再定默认值。
            </p>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant={retrieval?.metadataPhraseBonus ? "secondary" : "ghost"}
          disabled={!retrieval || metadataBusy}
          onClick={toggleMetadataBonus}
        >
          {metadataBusy ? <Loader2 className="size-4 animate-spin" /> : null}
          {retrieval?.metadataPhraseBonus ? "已开启" : "已关闭"}
        </Button>
      </div>

      <div className="lite mb-3 flex flex-col gap-1.5 rounded-xl px-3.5 py-3">
        <p className="text-body-sm font-semibold text-foreground">怎么读结果</p>
        <ul className="flex flex-col gap-1 text-body-sm leading-relaxed text-subtle-foreground">
          <li>
            · 覆盖率 = 有效查询词（剥疑问词后的二元词 / 字面词）在「文档名 + 标题 +
            正文」中的命中比例。
          </li>
          <li>
            · 保留需满足其一：覆盖率 ≥ {formatPercent(DEFAULT_RECALL_THRESHOLDS.coverageFloor)}、标题 /
            文档名整串命中意图片段、精确余弦 ≥ 门槛（按向量口径分档，缺省{" "}
            {formatCosine(DEFAULT_RECALL_THRESHOLDS.vectorFloor)} / 卡片口径{" "}
            {formatCosine(DEFAULT_RECALL_THRESHOLDS.vectorFloorCard)}）。
          </li>
          <li>
            · 整库最高覆盖率达标时启用范围收敛，剔除弱命中；数量截断与预算不足发生在装配阶段。
            召回策略可覆盖阈值，下表按库显示实际采用值。
          </li>
        </ul>
      </div>

      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant={mode === "single" ? "secondary" : "ghost"}
          onClick={() => setMode("single")}
        >
          单条
        </Button>
        <Button
          type="button"
          size="sm"
          variant={mode === "batch" ? "secondary" : "ghost"}
          onClick={() => setMode("batch")}
        >
          批量
        </Button>
        <span className="ml-auto text-caption text-subtle-foreground">
          {mode === "batch"
            ? "每行「标签 | query」；负例标签以 - / 负例 / neg 开头"
            : "逐候选查看信号与剔除原因"}
        </span>
      </div>

      {mode === "single" ? (
        <form
          className="lite flex flex-wrap items-end gap-2 rounded-xl px-3.5 py-3"
          onSubmit={(event) => {
            event.preventDefault()
            run()
          }}
        >
          <label className="flex min-w-[10rem] flex-col gap-1.5">
            <span className="text-caption font-semibold text-muted-foreground">知识库</span>
            <PopoverSelect
              value={baseId}
              options={baseOptions}
              onChange={setBaseId}
              className="w-52"
              triggerClassName="h-8 w-full text-body-sm"
              ariaLabel="选择调试检索的知识库"
            />
          </label>
          <label className="flex min-w-[16rem] flex-1 flex-col gap-1.5">
            <span className="text-caption font-semibold text-muted-foreground">查询</span>
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="如：差旅住宿标准是多少"
            />
          </label>
          <Button type="submit" disabled={running || !query.trim()}>
            {running ? <Loader2 className="size-4 animate-spin" /> : <Search className="size-4" />}
            检索
          </Button>
        </form>
      ) : (
        <form
          className="lite flex flex-col gap-2 rounded-xl px-3.5 py-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (!batchRunning) {
              void runBatch()
            }
          }}
        >
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-[10rem] flex-col gap-1.5">
              <span className="text-caption font-semibold text-muted-foreground">知识库</span>
              <PopoverSelect
                value={baseId}
                options={baseOptions}
                onChange={setBaseId}
                className="w-52"
                triggerClassName="h-8 w-full text-body-sm"
                ariaLabel="选择批量检索的知识库"
              />
            </label>
            <Button type="submit" disabled={batchRunning || !batchText.trim()}>
              {batchRunning ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
              {batchRunning ? `运行中 ${batchResults.length}/${batchTotal}` : "运行批量"}
            </Button>
            {batchRunning ? (
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  stopRef.current = true
                }}
              >
                <Square className="size-4" />
                停止
              </Button>
            ) : null}
            <Button
              type="button"
              variant="secondary"
              disabled={batchRunning || batchResults.length === 0}
              onClick={exportBatch}
            >
              <Download className="size-4" />
              导出 JSON
            </Button>
          </div>
          <label className="flex flex-col gap-1.5">
            <span className="text-caption font-semibold text-muted-foreground">用例</span>
            <Textarea
              value={batchText}
              onChange={(event) => setBatchText(event.target.value)}
              rows={6}
              placeholder={BATCH_EXAMPLE}
              spellCheck={false}
            />
          </label>
          <p className="text-caption leading-relaxed text-subtle-foreground">
            逐条串行检索（避免并发抢索引）；单条失败不中断，失败原因写入导出 JSON。负例用于阈值扫描的
            「负例误注率」，请按标签约定标注。
          </p>
        </form>
      )}

      {mode === "single" && error ? (
        <div className="lite mt-3 flex items-start gap-2 rounded-xl px-3.5 py-3">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-danger" />
          <div>
            <p className="text-body-sm font-semibold text-foreground">检索失败</p>
            <p className="mt-1 text-body-sm leading-relaxed text-subtle-foreground">{error}</p>
          </div>
        </div>
      ) : null}

      {mode === "single" && outcome ? <OutcomeSection outcome={outcome} /> : null}
      {mode === "single" && !outcome && !error && !running ? (
        <div className="lite mt-3 rounded-xl px-4 py-10 text-center text-body-sm text-subtle-foreground">
          输入查询后回车即可查看候选信号与被剔除原因。
        </div>
      ) : null}

      {mode === "batch" ? (
        batchResults.length > 0 ? (
          <BatchResultSection
            results={batchResults}
            total={batchTotal}
            running={batchRunning}
            onExport={exportBatch}
          />
        ) : (
          !batchRunning && (
            <div className="lite mt-3 rounded-xl px-4 py-10 text-center text-body-sm text-subtle-foreground">
              粘贴多行用例后运行批量检索，结果可导出 JSON 交给阈值扫描。
            </div>
          )
        )
      ) : null}

      {retrievalConfirm && retrieval ? (
        <ConfirmDialog
          title={retrieval.folderPathEnabled ? "关闭文件夹路径检索" : "开启文件夹路径检索"}
          message={
            retrieval.folderPathEnabled
              ? "关闭后文件夹路径不再写入全文索引，检索立即回到旧口径。切换会重建全文索引，文档较多时可能短暂卡顿。"
              : "开启后文件夹路径会写入全文索引（低权重），「XX 文件夹里的制度」类提问可召回并豁免红线。切换会重建全文索引，文档较多时可能短暂卡顿。"
          }
          confirmLabel={retrieval.folderPathEnabled ? "关闭并重建" : "开启并重建"}
          confirmVariant="default"
          onConfirm={toggleFolderPath}
          onClose={() => setRetrievalConfirm(false)}
        />
      ) : null}
    </>
  )
}

function downloadJson(filename: string, text: string) {
  const blob = new Blob([text], { type: "application/json;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

function OutcomeSection({ outcome }: { outcome: SearchOutcomeView }) {
  const diagnosis = outcome.diagnosis
  const tokens = outcome.hits.reduce((sum, hit) => sum + hit.tokens, 0)
  return (
    <>
      <div className="mt-3 grid grid-cols-2 gap-2 @min-[44rem]:grid-cols-4">
        <SummaryTile label="最终注入" value={`${outcome.hits.length} 条`} hint={`${tokens} tokens`} />
        <SummaryTile label="装配剔除" value={`${outcome.dropped} 条`} hint="topN / 预算" />
        <SummaryTile
          label="参与检索"
          value={outcome.bases.length > 0 ? `${outcome.bases.length} 个库` : "—"}
          hint={outcome.bases.join("、") || "无"}
        />
        <SummaryTile
          label="参数"
          value={`topN ${outcome.topN}`}
          hint={`预算 ${outcome.budgetTokens.toLocaleString("zh-CN")}`}
        />
      </div>

      {outcome.skippedBases.length > 0 ? (
        <p className="mt-2 text-caption text-subtle-foreground">
          跳过（无 ready 文档）：{outcome.skippedBases.join("、")}
        </p>
      ) : null}

      {diagnosis ? (
        <>
          <div className="lite mt-3 flex flex-col gap-2 rounded-xl px-3.5 py-3">
            <SignalRow label="有效查询词" values={diagnosis.relevanceTerms} />
            <SignalRow label="意图片段" values={diagnosis.phraseRuns} />
          </div>
          <div className="mt-3">
            {diagnosis.bases.length === 0 ? (
              <div className="lite rounded-xl px-4 py-6 text-center text-body-sm text-subtle-foreground">
                没有知识库参与本次检索。
              </div>
            ) : (
              diagnosis.bases.map((base, index) => (
                <BaseSection key={`${base.baseName}-${index}`} base={base} />
              ))
            )}
          </div>
        </>
      ) : (
        <div className="lite mt-3 rounded-xl px-4 py-3 text-body-sm text-subtle-foreground">
          本次结果未携带诊断信息（后端未返回 diagnosis）。
        </div>
      )}
    </>
  )
}

function BatchResultSection({
  results,
  total,
  running,
  onExport,
}: {
  results: BatchCaseResult[]
  total: number
  running: boolean
  onExport: () => void
}) {
  const summary = summarizeBatch(results)
  return (
    <section className="mt-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-body-sm font-semibold text-foreground">
          批量结果（{results.length}/{total}）
        </p>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={running || results.length === 0}
          onClick={onExport}
        >
          <Download className="size-4" />
          导出 JSON
        </Button>
      </header>
      <div className="mt-2 grid grid-cols-2 gap-2 @min-[44rem]:grid-cols-4">
        <SummaryTile
          label="正例保留"
          value={`${summary.positiveKept}/${summary.positive}`}
          hint="至少命中一段"
        />
        <SummaryTile
          label="负例误注"
          value={`${summary.negativeInjected}/${summary.negative}`}
          hint="期望零命中"
        />
        <SummaryTile label="失败" value={String(summary.failed)} hint="检索异常" />
        <SummaryTile
          label="导出"
          value={running ? "运行中…" : "可扫描"}
          hint="阈值扫描：正例保留 / 负例误注"
        />
      </div>
      <div className="lite mt-2 overflow-x-auto rounded-xl px-3.5 py-3">
        <table className="w-full border-collapse text-body-sm">
          <thead>
            <tr className="border-b border-border text-left text-caption text-subtle-foreground">
              <th className="py-1.5 pr-2 font-medium">状态</th>
              <th className="px-2 py-1.5 font-medium">标签</th>
              <th className="px-2 py-1.5 font-medium">查询</th>
              <th className="px-2 py-1.5 text-right font-medium">最终注入</th>
              <th className="px-2 py-1.5 text-right font-medium">候选</th>
              <th className="py-1.5 pl-2 font-medium">说明</th>
            </tr>
          </thead>
          <tbody>
            {results.map((result, index) => {
              const candidates =
                result.outcome?.diagnosis?.bases.flatMap((base) => base.candidates) ?? []
              const counts = countCandidates(candidates)
              const injected = result.outcome?.hits.length ?? 0
              return (
                <tr key={`${result.label}-${index}`} className="border-b border-border last:border-b-0">
                  <td className="py-1.5 pr-2">
                    <BatchStatus result={result} injected={injected} />
                  </td>
                  <td className="max-w-[12rem] truncate px-2 py-1.5 text-muted-foreground">{result.label}</td>
                  <td className="max-w-[18rem] truncate px-2 py-1.5 text-foreground">{result.query}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">{injected}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-subtle-foreground">
                    {counts.total === 0 ? "—" : `${counts.kept}/${counts.total}`}
                  </td>
                  <td className="max-w-[20rem] truncate py-1.5 pl-2 text-subtle-foreground">
                    {result.error ?? (result.negative ? "期望零命中" : "期望至少命中一段")}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function BatchStatus({ result, injected }: { result: BatchCaseResult; injected: number }) {
  if (result.error) {
    return <Badge variant="danger">失败</Badge>
  }
  if (result.negative) {
    return injected > 0 ? <Badge variant="danger">误注</Badge> : <Badge variant="success">通过</Badge>
  }
  return injected > 0 ? <Badge variant="success">命中</Badge> : <Badge variant="warning">未命中</Badge>
}

function BaseSection({ base }: { base: BaseDiagnosis }) {
  const counts = countCandidates(base.candidates)
  const { kept, dropped } = splitCandidates(base.candidates)
  return (
    <section className="lite mb-3 rounded-xl px-3.5 py-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-body-sm font-semibold text-foreground">{base.baseName}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="success">保留 {counts.kept}</Badge>
          <Badge>剔除 {counts.dropped}</Badge>
          <Badge>最高覆盖 {formatRatio(base.bestCoverage)}</Badge>
          <span title="覆盖率门槛 · 旧口径余弦 / 卡片口径余弦（召回策略可覆盖）">
            <Badge>
              阈值 {formatRatio(base.thresholds.coverageFloor)} ·{" "}
              {formatScore(base.thresholds.vectorFloor)}/{formatScore(base.thresholds.vectorFloorCard)}
            </Badge>
          </span>
          {base.convergenceCutoff === null ? (
            <Badge>未启用收敛</Badge>
          ) : (
            <Badge variant="warning">收敛线 {formatRatio(base.convergenceCutoff)}</Badge>
          )}
        </div>
      </header>
      <CandidateTable title="保留候选" candidates={kept} />
      <CandidateTable title="被剔除候选" candidates={dropped} showReason />
    </section>
  )
}

function CandidateTable({
  title,
  candidates,
  showReason = false,
}: {
  title: string
  candidates: CandidateDiagnosis[]
  showReason?: boolean
}) {
  // 「在切片中定位」：与证据来源卡同一请求信号，跳到知识文档抽屉的切片页签
  const { requestDocLocate, openSettings } = useWorkbench()
  const locate = (candidate: CandidateDiagnosis) => {
    if (!candidate.docId) {
      return
    }
    requestDocLocate({
      docId: candidate.docId,
      segmentId: candidate.segmentId ?? undefined,
      chunkId: candidate.chunkId,
      title: candidate.title || undefined,
    })
    openSettings("knowledge-docs")
  }
  if (candidates.length === 0) {
    return <p className="mt-2 text-caption text-subtle-foreground">{title}：无</p>
  }
  return (
    <div className="mt-2">
      <p className="text-caption font-semibold text-subtle-foreground">{title}</p>
      <div className="mt-1 overflow-x-auto">
        <table className="w-full border-collapse text-body-sm">
          <thead>
            <tr className="border-b border-border text-left text-caption text-subtle-foreground">
              <th className="py-1.5 pr-2 font-medium">文档</th>
              <th className="px-2 py-1.5 font-medium">标题</th>
              <th className="px-2 py-1.5 font-medium">分片</th>
              <th className="px-2 py-1.5 text-right font-medium">覆盖率</th>
              <th className="px-2 py-1.5 text-right font-medium">余弦</th>
              <th className="px-2 py-1.5 font-medium">短语</th>
              <th className="px-2 py-1.5 text-right font-medium">融合分</th>
              <th className="py-1.5 pl-2 font-medium">{showReason ? "原因" : "状态"}</th>
            </tr>
          </thead>
          <tbody>
            {candidates.map((candidate) => (
              <tr key={candidate.chunkId} className="border-b border-border last:border-b-0">
                <td className="max-w-[11rem] truncate py-1.5 pr-2 text-muted-foreground">
                  {candidate.docName || candidate.docId}
                </td>
                <td className="max-w-[14rem] truncate px-2 py-1.5 text-foreground">
                  {candidate.title || "（无标题）"}
                </td>
                <td className="whitespace-nowrap px-2 py-1.5 tabular-nums text-subtle-foreground">
                  {chunkPositionLabel(candidate)}
                </td>
                <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">
                  {formatRatio(candidate.coverage)}
                </td>
                <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums text-muted-foreground">
                  <span title={VECTOR_CALIBER_HINTS[candidate.vectorCaliber]}>
                    {formatScore(candidate.vectorScore)}
                    <span className="ml-1 text-caption text-subtle-foreground">
                      {VECTOR_CALIBER_LABELS[candidate.vectorCaliber]}
                    </span>
                  </span>
                </td>
                <td className="whitespace-nowrap px-2 py-1.5">
                  <div className="flex items-center gap-1">
                    {candidate.titlePhraseHit ? <Badge variant="brand">标题</Badge> : null}
                    {candidate.docNamePhraseHit ? <Badge variant="info">文档名</Badge> : null}
                    {candidate.folderPhraseHit ? <Badge variant="info">文件夹</Badge> : null}
                    {candidate.cardPhraseHit || candidate.cardCoverage > 0 ? (
                      <span
                        title={`卡片词覆盖 ${formatRatio(candidate.cardCoverage)}${
                          candidate.cardPhraseHit ? " · 整串短语命中" : ""
                        }`}
                      >
                        <Badge variant="warning">卡片</Badge>
                      </span>
                    ) : null}
                    {!candidate.titlePhraseHit &&
                    !candidate.docNamePhraseHit &&
                    !candidate.folderPhraseHit &&
                    !candidate.cardPhraseHit &&
                    candidate.cardCoverage === 0 ? (
                      <span className="text-subtle-foreground">—</span>
                    ) : null}
                  </div>
                </td>
                <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">
                  {formatScore(candidate.fusedScore)}
                </td>
                <td className="py-1.5 pl-2">
                  <div className="flex items-center gap-1.5">
                    {showReason && candidate.dropReason ? (
                      <span title={DROP_REASON_HINTS[candidate.dropReason]}>
                        <Badge variant={REASON_VARIANT[candidate.dropReason]}>
                          {DROP_REASON_LABELS[candidate.dropReason]}
                        </Badge>
                      </span>
                    ) : (
                      <Badge variant="success">保留</Badge>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        locate(candidate)
                      }
                      title="在文档切片中定位该候选"
                      aria-label={`在文档切片中定位「${candidate.docName || candidate.docId}」的命中分片`}
                      className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-subtle-foreground outline-none transition-colors duration-(--duration-instant) ease-glass hover:bg-accent-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <LocateFixed className="size-3.5" />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function SummaryTile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="lite rounded-lg px-3 py-2">
      <p className="text-caption text-subtle-foreground">{label}</p>
      <p className="mt-0.5 text-body-sm font-semibold text-foreground">{value}</p>
      {hint ? <p className="mt-0.5 truncate text-caption text-subtle-foreground">{hint}</p> : null}
    </div>
  )
}

function SignalRow({ label, values }: { label: string; values: string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-caption font-semibold text-subtle-foreground">{label}</span>
      {values.length === 0 ? (
        <span className="text-caption text-subtle-foreground">（空）</span>
      ) : (
        values.map((value, index) => (
          <span
            key={`${value}-${index}`}
            className="rounded-md border border-border bg-accent-strong px-1.5 py-0.5 text-caption font-semibold text-muted-foreground"
          >
            {value}
          </span>
        ))
      )}
    </div>
  )
}
