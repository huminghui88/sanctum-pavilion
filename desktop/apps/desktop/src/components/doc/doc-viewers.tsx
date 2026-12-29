/**
 * 文档结构化渲染组件（共享）：表格 / 幻灯片 / 块流 / 图片四类版式视图。
 * 从 session-drawer 抽出（A-21）：产出文件查看器与知识库详情抽屉共用——
 * 后端 doc 解析核心的 DocContent（blocks/sheets/slides/dataUrl）在这里
 * 渲染为「版式忠实」视图（真实表格边框、多 sheet 切换、分页卡片、块流层级）。
 */
import { Button } from "@workspace/ui/components/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@workspace/ui/components/table"
import * as React from "react"
import { cn } from "cn"
import { renderListLevel, type MdListItem } from "@/components/chat/md-lite"
import { stripImageTokens, type Block, type Sheet, type Slide } from "@/lib/doc-view"

/** 表格视图：有后端解析的 sheets 时按真实行列渲染（多 sheet 切换）；
 *  无则回退文本约定（首行表头，每行按制表符或逗号切分——产出物 csv/tsv 文本路径） */
export function TablePanel({ code, sheets }: { code?: string; sheets?: Sheet[] }) {
  const [active, setActive] = React.useState(0)
  if (sheets && sheets.length > 0) {
    const sheet = sheets[Math.min(active, sheets.length - 1)]
    const [header, ...body] = sheet.rows
    const columnCount = Math.max(...sheet.rows.map((row) => row.length), 1)
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {sheets.length > 1 ? (
          <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-border px-2 py-1.5">
            {sheets.map((item, index) => (
              <Button
                key={item.name}
                variant="bare"
                onClick={() => setActive(index)}
                className={cn(
                  "shrink-0 rounded-md px-2 py-0.5 text-caption transition-colors duration-(--duration-instant) ease-glass focus-visible:ring-2 focus-visible:ring-ring",
                  index === Math.min(active, sheets.length - 1)
                    ? "bg-accent-strong font-semibold text-foreground"
                    : "text-subtle-foreground hover:text-foreground"
                )}
              >
                {item.name}
              </Button>
            ))}
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-auto p-3">
          <Table>
            <TableHeader>
              <TableRow className="border-border bg-muted hover:bg-muted">
                {Array.from({ length: columnCount }, (_, i) => (
                  <TableHead
                    key={i}
                    className="sticky top-0 border border-border bg-muted px-2.5 py-1.5 text-left font-semibold text-foreground"
                  >
                    {header?.[i] ?? `列 ${i + 1}`}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {body.map((row, r) => (
                <TableRow key={r} className="border-border odd:bg-muted/40">
                  {Array.from({ length: columnCount }, (_, c) => (
                    <TableCell key={c} className="border border-border px-2.5 py-1.5 text-muted-foreground">
                      {row[c] ?? ""}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {sheet.truncated ? (
            <p className="mt-2 text-caption text-subtle-foreground">超出预览上限，行列已截断</p>
          ) : null}
        </div>
      </div>
    )
  }
  const rows = (code ?? "")
    .replace(/\n$/, "")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => line.split(line.includes("\t") ? "\t" : ",").map((cell) => cell.trim()))
  const [header, ...body] = rows
  const columnCount = Math.max(...rows.map((row) => row.length), 1)
  return (
    <div className="min-h-0 flex-1 overflow-auto p-3">
      <Table>
        <TableHeader>
          <TableRow className="border-border bg-muted hover:bg-muted">
            {Array.from({ length: columnCount }, (_, i) => (
              <TableHead
                key={i}
                className="sticky top-0 border border-border bg-muted px-2.5 py-1.5 text-left font-semibold text-foreground"
              >
                {header?.[i] ?? `列 ${i + 1}`}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {body.map((row, r) => (
            <TableRow key={r} className="border-border odd:bg-muted/40">
              {Array.from({ length: columnCount }, (_, c) => (
                <TableCell key={c} className="border border-border px-2.5 py-1.5 text-muted-foreground">
                  {row[c] ?? ""}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

/** 幻灯片视图：有后端解析的 slides 时按真实分页渲染（标题 + 正文）；
 *  无则回退文本约定（按 `---` 分页，单页时按一级标题分节——产出物文本路径） */
export function SlidesPanel({ code, slides }: { code?: string; slides?: Slide[] }) {
  if (slides && slides.length > 0) {
    return (
      <div className="min-h-0 flex-1 overflow-auto px-3 py-3">
        <div className="flex flex-col gap-3">
          {slides.map((slide, i) => (
            <div key={i} className="lite rounded-xl p-4">
              <div className="mb-2 flex items-center gap-2 text-caption text-subtle-foreground">
                <span className="rounded-md border border-border bg-muted px-1.5 py-0.5 font-medium">
                  第 {i + 1} 页
                </span>
                <span>{slide.paragraphs.length} 段</span>
              </div>
              {slide.title ? (
                <p className="font-heading text-body font-semibold text-foreground">{slide.title}</p>
              ) : null}
              {slide.paragraphs.map((paragraph, j) => (
                <p key={j} className="mt-1.5 text-body-sm leading-relaxed whitespace-pre-wrap text-muted-foreground">
                  {paragraph}
                </p>
              ))}
            </div>
          ))}
        </div>
      </div>
    )
  }
  const trimmed = (code ?? "").replace(/\n$/, "")
  let slides2 = trimmed.split(/\n---+\n/).map((s) => s.trim()).filter(Boolean)
  if (slides2.length <= 1) {
    slides2 = trimmed
      .split(/\n(?=#\s)/)
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return (
    <div className="min-h-0 flex-1 overflow-auto px-3 py-3">
      <div className="flex flex-col gap-3">
        {slides2.map((slide, i) => (
          <div key={i} className="lite rounded-xl p-4">
            <div className="mb-2 flex items-center gap-2 text-caption text-subtle-foreground">
              <span className="rounded-md border border-border bg-muted px-1.5 py-0.5 font-medium">
                第 {i + 1} 页
              </span>
              <span>{slide.split("\n").length} 行</span>
            </div>
            <div className="text-body-sm leading-relaxed whitespace-pre-wrap text-foreground">
              {stripImageTokens(slide)}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

/** 块流渲染（docx / pdf 真实结构：标题层级 / 段落 / 列表 / 表格） */
export function BlocksView({ blocks }: { blocks: Block[] }) {
  return (
    <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
      {blocks.map((block, i) => {
        if (block.type === "heading") {
          const size =
            block.level <= 1 ? "text-body" : block.level === 2 ? "text-body-sm" : "text-label"
          return (
            <p
              key={i}
              className={cn(
                "mt-3 first:mt-0 font-heading font-semibold text-foreground",
                size
              )}
            >
              {stripImageTokens(block.text)}
            </p>
          )
        }
        if (block.type === "list") {
          // 复用 MdLite 的嵌套列表渲染：ilvl 折算的 depth 还原真实层级
          // （此前整表拍平到同一层，多级列表不可读）
          const items: MdListItem[] = block.items.map((item) => ({
            kind: block.ordered ? "ol" : "ul",
            text: stripImageTokens(item.text),
            depth: item.depth,
          }))
          return (
            <div
              key={i}
              className="mt-1.5 flex flex-col gap-1.5 text-body-sm text-muted-foreground"
            >
              {renderListLevel(items, 0, 0, `bv-${i}`).nodes}
            </div>
          )
        }
        if (block.type === "table") {
          const [header, ...body] = block.rows
          return (
            <div key={i} className="mt-2 overflow-x-auto">
              <Table className="text-caption">
                {header ? (
                  <TableHeader>
                    <TableRow className="border-border bg-muted hover:bg-muted">
                      {header.map((cell, c) => (
                        <TableHead
                          key={c}
                          className="border border-border bg-muted px-2 py-1 text-left font-semibold text-foreground"
                        >
                          {stripImageTokens(cell)}
                        </TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                ) : null}
                <TableBody>
                  {body.map((row, r) => (
                    <TableRow key={r} className="border-border odd:bg-muted/40">
                      {row.map((cell, c) => (
                        <TableCell key={c} className="border border-border px-2 py-1 text-muted-foreground">
                          {stripImageTokens(cell)}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )
        }
        return (
          <p key={i} className="mt-1.5 text-body-sm leading-relaxed whitespace-pre-wrap text-muted-foreground">
            {stripImageTokens(block.text)}
          </p>
        )
      })}
    </div>
  )
}

/** 图片预览（后端 base64 dataURL 内联）：默认适应面板；点击图片或右上按钮切换
 *  实际大小（1:1，溢出可滚动），便于看截图 / 图表细节 */
export function ImagePanel({ src, name }: { src: string; name: string }) {
  const [actual, setActual] = React.useState(false)
  const toggle = () => setActual((current) => !current)
  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-field">
      <Button
        variant="bare"
        aria-pressed={actual}
        aria-label={actual ? "适应窗口" : "实际大小"}
        title={actual ? "适应窗口" : "实际大小（1:1）"}
        onClick={toggle}
        className="absolute top-2 right-2 z-10 size-6 place-items-center rounded-md border border-border bg-sidebar text-muted-foreground transition-colors duration-(--duration-instant) ease-glass hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        {actual ? <span className="text-caption font-semibold">适应</span> : <span className="text-caption font-semibold">1:1</span>}
      </Button>
      <div
        role="button"
        tabIndex={0}
        aria-label={`${name}（点击切换适应窗口 / 实际大小）`}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault()
            toggle()
          }
        }}
        className={cn(
          "min-h-0 flex-1 cursor-zoom-in overflow-auto p-4 outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          actual ? "flex items-start justify-start" : "flex items-center justify-center"
        )}
      >
        <img
          src={src}
          alt={name}
          draggable={false}
          className={cn(actual ? "max-w-none" : "max-h-full max-w-full", "select-none rounded-md")}
        />
      </div>
    </div>
  )
}
