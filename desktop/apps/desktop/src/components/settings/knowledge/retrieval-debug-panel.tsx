import * as React from "react"
import { AlertTriangle, Loader2, Search } from "lucide-react"

import { useToast } from "@/components/toast"
import { PopoverSelect, type PopoverSelectOption } from "@/components/popover-select"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { PanelTitle } from "../settings-page"
import {
  DROP_REASON_HINTS,
  DROP_REASON_LABELS,
  chunkPositionLabel,
  countCandidates,
  formatRatio,
  formatScore,
  normalizeSearchOutcome,
  splitCandidates,
  type BaseDiagnosis,
  type CandidateDiagnosis,
  type DropReason,
  type SearchOutcomeView,
} from "@/lib/retrieval-diagnosis"
import { docsInBase } from "@/lib/doc-tree"
import { useDocNodes, useKnowledgeBases } from "@/lib/use-knowledge"
import { kbSearch } from "@/lib/tauri"

/** 调试检索固定参数：足够大的预算（只观察召回与红线，不受上下文余量影响） */
const DEBUG_TOP_N = 8
const DEBUG_BUDGET_TOKENS = 240_000

const REASON_VARIANT: Record<DropReason, "danger" | "warning" | "default"> = {
  redline: "danger",
  convergence: "warning",
  topK: "default",
  budget: "default",
}

/**
 * 设置 → 知识大脑 → 检索调试：直接调用 `kb_search` 的诊断模式，展示每个候选
 * 的覆盖率 / 余弦 / 短语信号 / 命中分片序号，以及被剔除的候选与原因。
 * 只读（不写索引、不改配置），用于阈值标定与灰度验收。
 */
export function RetrievalDebugPanel() {
  const { toast } = useToast()
  const [bases] = useKnowledgeBases()
  const [nodes] = useDocNodes()
  const [baseId, setBaseId] = React.useState("")
  const [query, setQuery] = React.useState("")
  const [running, setRunning] = React.useState(false)
  const [outcome, setOutcome] = React.useState<SearchOutcomeView | null>(null)
  const [error, setError] = React.useState<string | null>(null)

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

  const run = () => {
    const trimmed = query.trim()
    if (!trimmed) {
      return
    }
    const baseIds = baseId ? [baseId] : bases.map((base) => base.id)
    if (baseIds.length === 0) {
      toast("warning", "没有可检索的知识库", "请先在「知识库」页创建并关联文档")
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

  return (
    <>
      <PanelTitle
        title="检索调试"
        desc="用诊断模式跑一次检索，逐候选查看相关性信号与终态原因。只读，不改索引与配置。"
      />

      <div className="lite mb-3 flex flex-col gap-1.5 rounded-xl px-3.5 py-3">
        <p className="text-body-sm font-semibold text-text-1">怎么读结果</p>
        <ul className="flex flex-col gap-1 text-body-sm leading-relaxed text-text-3">
          <li>· 覆盖率 = 有效查询词（剥疑问词后的二元词 / 字面词）在「文档名 + 标题 + 正文」中的命中比例。</li>
          <li>· 保留需满足其一：覆盖率 ≥ 25%、标题 / 文档名整串命中意图片段、精确余弦 ≥ 0.5。</li>
          <li>· 整库最高覆盖率 ≥ 50% 时启用范围收敛，剔除不足其一半的弱命中；数量截断与预算不足发生在装配阶段。</li>
        </ul>
      </div>

      <form
        className="lite flex flex-wrap items-end gap-2 rounded-xl px-3.5 py-3"
        onSubmit={(event) => {
          event.preventDefault()
          run()
        }}
      >
        <label className="flex min-w-[10rem] flex-col gap-1.5">
          <span className="text-caption font-semibold text-text-2">知识库</span>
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
          <span className="text-caption font-semibold text-text-2">查询</span>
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

      {error ? (
        <div className="lite mt-3 flex items-start gap-2 rounded-xl px-3.5 py-3">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-danger" />
          <div>
            <p className="text-body-sm font-semibold text-text-1">检索失败</p>
            <p className="mt-1 text-body-sm leading-relaxed text-text-3">{error}</p>
          </div>
        </div>
      ) : null}

      {outcome ? (
        <OutcomeSection outcome={outcome} />
      ) : !error && !running ? (
        <div className="lite mt-3 rounded-xl px-4 py-10 text-center text-body-sm text-text-3">
          输入查询后回车即可查看候选信号与被剔除原因。
        </div>
      ) : null}
    </>
  )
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
        <p className="mt-2 text-caption text-text-3">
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
              <div className="lite rounded-xl px-4 py-6 text-center text-body-sm text-text-3">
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
        <div className="lite mt-3 rounded-xl px-4 py-3 text-body-sm text-text-3">
          本次结果未携带诊断信息（后端未返回 diagnosis）。
        </div>
      )}
    </>
  )
}

function BaseSection({ base }: { base: BaseDiagnosis }) {
  const counts = countCandidates(base.candidates)
  const { kept, dropped } = splitCandidates(base.candidates)
  return (
    <section className="lite mb-3 rounded-xl px-3.5 py-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-body-sm font-semibold text-text-1">{base.baseName}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="success">保留 {counts.kept}</Badge>
          <Badge>剔除 {counts.dropped}</Badge>
          <Badge>最高覆盖 {formatRatio(base.bestCoverage)}</Badge>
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
  if (candidates.length === 0) {
    return (
      <p className="mt-2 text-caption text-text-3">
        {title}：无
      </p>
    )
  }
  return (
    <div className="mt-2">
      <p className="text-caption font-semibold text-text-3">{title}</p>
      <div className="mt-1 overflow-x-auto">
        <table className="w-full border-collapse text-body-sm">
          <thead>
            <tr className="border-b border-border text-left text-caption text-text-3">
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
                <td className="max-w-[11rem] truncate py-1.5 pr-2 text-text-2">
                  {candidate.docName || candidate.docId}
                </td>
                <td className="max-w-[14rem] truncate px-2 py-1.5 text-text-1">
                  {candidate.title || "（无标题）"}
                </td>
                <td className="whitespace-nowrap px-2 py-1.5 tabular-nums text-text-3">
                  {chunkPositionLabel(candidate)}
                </td>
                <td className="px-2 py-1.5 text-right tabular-nums text-text-2">
                  {formatRatio(candidate.coverage)}
                </td>
                <td className="px-2 py-1.5 text-right tabular-nums text-text-2">
                  {formatScore(candidate.vectorScore)}
                </td>
                <td className="whitespace-nowrap px-2 py-1.5">
                  <div className="flex items-center gap-1">
                    {candidate.titlePhraseHit ? <Badge variant="brand">标题</Badge> : null}
                    {candidate.docNamePhraseHit ? <Badge variant="info">文档名</Badge> : null}
                    {!candidate.titlePhraseHit && !candidate.docNamePhraseHit ? (
                      <span className="text-text-3">—</span>
                    ) : null}
                  </div>
                </td>
                <td className="px-2 py-1.5 text-right tabular-nums text-text-2">
                  {formatScore(candidate.fusedScore)}
                </td>
                <td className="py-1.5 pl-2">
                  {showReason && candidate.dropReason ? (
                    <span title={DROP_REASON_HINTS[candidate.dropReason]}>
                      <Badge variant={REASON_VARIANT[candidate.dropReason]}>
                        {DROP_REASON_LABELS[candidate.dropReason]}
                      </Badge>
                    </span>
                  ) : (
                    <Badge variant="success">保留</Badge>
                  )}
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
      <p className="text-caption text-text-3">{label}</p>
      <p className="mt-0.5 text-body-sm font-semibold text-text-1">{value}</p>
      {hint ? <p className="mt-0.5 truncate text-caption text-text-3">{hint}</p> : null}
    </div>
  )
}

function SignalRow({ label, values }: { label: string; values: string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-caption font-semibold text-text-3">{label}</span>
      {values.length === 0 ? (
        <span className="text-caption text-text-3">（空）</span>
      ) : (
        values.map((value, index) => (
          <span
            key={`${value}-${index}`}
            className="rounded-md border border-border bg-surface-selected px-1.5 py-0.5 text-caption font-semibold text-text-2"
          >
            {value}
          </span>
        ))
      )}
    </div>
  )
}
