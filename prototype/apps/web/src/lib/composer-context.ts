import {
  CheckCircle,
  Eye,
  FileArchive,
  FileCode,
  FileText,
  Folder,
  Lightbulb,
  Pencil,
  Route,
  Scissors,
  Target,
  Terminal,
  Workflow,
  Wrench,
  Zap,
  type LucideIcon,
} from "lucide-react"
import type { Project, ContextRefKind, MessageContextRef } from "./types"

/*
 * Composer 上下文数据层：@ 引用的项目文件（mock）、/ 触发的执行指令、
 * 上下文 chip 的图标元信息与输入触发解析。
 * 文件树为原型演示数据（按项目 id 静态映射 + 通用兜底），Tauri 阶段替换为真实工作区扫描。
 */

/** 项目文件条目（@ 面板数据；path 为相对项目主文件夹的路径，/ 分隔） */
export type ProjectFileEntry = {
  path: string
  kind: "file" | "folder"
}

/** 已 mock 文件树的项目（其余项目走通用兜底） */
const FILE_TREES: Record<string, ProjectFileEntry[]> = {
  "sanctum-pavilion": [
    { path: "docs", kind: "folder" },
    { path: "docs/design", kind: "folder" },
    { path: "docs/develop", kind: "folder" },
    { path: "prototype", kind: "folder" },
    { path: "resource", kind: "folder" },
    { path: "htmls", kind: "folder" },
    { path: "README.md", kind: "file" },
    { path: "package.json", kind: "file" },
    { path: "docs/design/design-language.md", kind: "file" },
    { path: "docs/design/homepage.md", kind: "file" },
    { path: "docs/develop/architecture.md", kind: "file" },
    { path: "prototype/apps/web/src/App.tsx", kind: "file" },
    { path: "prototype/apps/web/src/lib/types.ts", kind: "file" },
    { path: "prototype/apps/web/src/lib/store.tsx", kind: "file" },
    { path: "prototype/apps/web/src/lib/chat-service.ts", kind: "file" },
    { path: "prototype/apps/web/src/components/workbench/composer.tsx", kind: "file" },
    { path: "prototype/apps/web/src/components/workbench/sidebar.tsx", kind: "file" },
    { path: "prototype/apps/web/src/components/chat/chat-view.tsx", kind: "file" },
    { path: "resource/svgs/logo.svg", kind: "file" },
    { path: "resource/icons/settings.svg", kind: "file" },
    { path: "htmls/parallel_circuit_animation.html", kind: "file" },
    { path: "htmls/lithography_principle_animation.html", kind: "file" },
  ],
  "knowledge-base": [
    { path: "notes", kind: "folder" },
    { path: "notes/meetings", kind: "folder" },
    { path: "notes/drafts", kind: "folder" },
    { path: "inbox", kind: "folder" },
    { path: "archives", kind: "folder" },
    { path: "README.md", kind: "file" },
    { path: "notes/reading-notes.md", kind: "file" },
    { path: "notes/meetings/2026-Q4 规划.md", kind: "file" },
    { path: "notes/meetings/1128 复盘.md", kind: "file" },
    { path: "notes/drafts/知识图谱方案.md", kind: "file" },
    { path: "inbox/剪藏-知识图谱实践.md", kind: "file" },
    { path: "inbox/EAM 协议审核.md", kind: "file" },
    { path: "archives/2025 归档.zip", kind: "file" },
  ],
  "data-board": [
    { path: "src", kind: "folder" },
    { path: "src/charts", kind: "folder" },
    { path: "data", kind: "folder" },
    { path: "dashboard", kind: "folder" },
    { path: "sql", kind: "folder" },
    { path: "docs", kind: "folder" },
    { path: "README.md", kind: "file" },
    { path: "src/App.tsx", kind: "file" },
    { path: "src/charts/trend.tsx", kind: "file" },
    { path: "src/charts/funnel.tsx", kind: "file" },
    { path: "data/2026Q4 销售明细.csv", kind: "file" },
    { path: "data/用户增长.csv", kind: "file" },
    { path: "dashboard/index.html", kind: "file" },
    { path: "dashboard/realtime.html", kind: "file" },
    { path: "sql/daily_agg.sql", kind: "file" },
    { path: "docs/指标字典.md", kind: "file" },
  ],
  "life-checklist": [
    { path: "photos", kind: "folder" },
    { path: "旅行计划.md", kind: "file" },
    { path: "家庭开支预算.md", kind: "file" },
    { path: "健身打卡.md", kind: "file" },
    { path: "每周采购清单.md", kind: "file" },
    { path: "待读的书.md", kind: "file" },
    { path: "photos/露营-2026.zip", kind: "file" },
  ],
}

/** 未配置专属文件树的项目：按项目名生成通用兜底树（确定性） */
function genericTree(project: Project): ProjectFileEntry[] {
  const name = project.name || "workspace"
  return [
    { path: "src", kind: "folder" },
    { path: "docs", kind: "folder" },
    { path: "assets", kind: "folder" },
    { path: "README.md", kind: "file" },
    { path: "package.json", kind: "file" },
    { path: "src/index.ts", kind: "file" },
    { path: "src/app.tsx", kind: "file" },
    { path: `docs/${name}-笔记.md`, kind: "file" },
    { path: "docs/requirements.md", kind: "file" },
    { path: "assets/logo.svg", kind: "file" },
  ]
}

/** 取项目文件 mock 树（未关联项目返回空列表） */
export function mockProjectFiles(project: Project | null): ProjectFileEntry[] {
  if (!project) {
    return []
  }
  return FILE_TREES[project.id] ?? genericTree(project)
}

/* ============ 执行指令（/ 面板；中文名 + 精简描述；原文以内联 token `/token` 留在输入文本中） ============ */

export type ExecCommand = {
  id: string
  /** 输入文本中的内联标识（/token） */
  token: string
  name: string
  desc: string
  icon: LucideIcon
}

export const EXEC_COMMANDS: ExecCommand[] = [
  { id: "cmd-review", token: "review", name: "审查代码", desc: "检查改动，指出风险与改进建议", icon: Eye },
  { id: "cmd-fix", token: "fix", name: "修复问题", desc: "定位根因并修复描述的问题", icon: Wrench },
  { id: "cmd-test", token: "test", name: "生成测试", desc: "为目标代码补齐覆盖边界的单测", icon: Zap },
  { id: "cmd-refactor", token: "refactor", name: "重构代码", desc: "保持行为不变，优化结构与命名", icon: Route },
  { id: "cmd-doc", token: "doc", name: "编写文档", desc: "生成接口与用法说明", icon: FileText },
  { id: "cmd-summary", token: "summary", name: "总结要点", desc: "提炼长文核心结论与待办", icon: Lightbulb },
  { id: "cmd-polish", token: "polish", name: "润色文案", desc: "改写草稿，优化语气与表达", icon: Pencil },
  { id: "cmd-commit", token: "commit", name: "生成提交", desc: "归纳改动并撰写提交信息", icon: CheckCircle },
  { id: "cmd-run", token: "run", name: "运行命令", desc: "在工作区执行终端命令", icon: Terminal },
  { id: "cmd-compact", token: "compact", name: "压缩上下文", desc: "摘要压缩会话历史，释放上下文余量", icon: Scissors },
  { id: "cmd-goal", token: "goal", name: "设定目标", desc: "明确本轮任务目标并跟踪达成", icon: Target },
  { id: "cmd-workflow", token: "workflow", name: "工作流", desc: "按预设流程分步执行任务", icon: Workflow },
]

export const COMMAND_BY_TOKEN: Map<string, ExecCommand> = new Map(
  EXEC_COMMANDS.map((cmd) => [cmd.token, cmd])
)

/* ============ 上下文 chip 元信息 ============ */

export const CONTEXT_REF_META: Record<
  ContextRefKind,
  { label: string; icon: LucideIcon; color: string }
> = {
  attach: { label: "附件", icon: FileText, color: "text-[var(--text-2)]" },
  file: { label: "文件", icon: FileCode, color: "text-[#4c8bf5]" },
  skill: { label: "技能", icon: Zap, color: "text-[#b07df6]" },
  kb: { label: "知识库", icon: FileText, color: "text-[var(--status-success)]" },
  command: { label: "指令", icon: Terminal, color: "text-[var(--accent)]" },
}

/** 文件 / 文件夹条目图标（按扩展名着色，与工作区文件面板同一口径） */
export function entryIcon(path: string, isFolder: boolean): { Icon: LucideIcon; color: string } {
  if (isFolder) {
    return { Icon: Folder, color: "text-[#d9a343]" }
  }
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase()
  if (ext === "zip") {
    return { Icon: FileArchive, color: "text-[#c98a2d]" }
  }
  if (["md", "txt", "csv", "json", "yaml", "yml"].includes(ext)) {
    return { Icon: FileText, color: "text-[#4c8bf5]" }
  }
  return { Icon: FileCode, color: "text-[#b07df6]" }
}

/* ============ 输入触发解析（@ /） ============ */

export type ComposerTrigger = {
  kind: "@" | "/"
  /** 触发符在文本中的下标 */
  start: number
  /** 触发符与光标之间的检索词 */
  query: string
}

/**
 * 从光标位置向前回溯解析触发：
 * - `@`：前一字符为行首或空白即触发；段内 `/` 视为路径分隔符（支持输入子路径继续过滤），
 *   直到命中空白才收起；
 * - `/`：仅当位于行首或空白后（斜杠指令段起点）才触发；段中间的 `/`（如 a/b）不触发。
 * 触发符与光标之间不含空白（继续输入即过滤，换词即收起）。
 */
export function detectTrigger(text: string, caret: number): ComposerTrigger | null {
  for (let i = caret - 1; i >= 0; i--) {
    const ch = text[i]
    if (/\s/.test(ch)) {
      return null
    }
    if (ch === "@") {
      const prev = i === 0 ? "" : text[i - 1]
      if (prev === "" || /\s/.test(prev)) {
        return { kind: "@", start: i, query: text.slice(i + 1, caret) }
      }
      // @ 紧跟非空白字符（如邮箱）不算触发，但前面的空白段已扫过，继续向前找也无意义
      return null
    }
    if (ch === "/" && (i === 0 || /\s/.test(text[i - 1]))) {
      return { kind: "/", start: i, query: text.slice(i + 1, caret) }
    }
  }
  return null
}

/* ============ 内联上下文 token（引用留在输入文本中，镜像层渲染为 pill） ============
 * 原文约定：
 *   文件 / 文件夹  [basename](相对路径)（文件夹路径带尾斜杠）
 *   附件           [name](attach:name)
 *   技能           [name](skill:id)
 *   知识库         [name](kb:id)
 *   执行指令       /token（行首或空白后，后随空白或结尾）
 */

const MD_LINK_RE = /\[([^\]\n]+)\]\(([^)\n]*)\)/
const CMD_RE = /\/([a-z][a-z0-9-]*)(?=$|[\s])/

/** 外部链接（http 等）不作为文件 token */
const EXTERNAL_HREF_RE = /^(https?|mailto|file):/i

/** 文件夹 href：以 / 结尾 */
export function isFolderHref(href: string): boolean {
  return href.endsWith("/")
}

const sanitizeName = (name: string) => name.replace(/[[\]\n]/g, "")
const basename = (path: string) => {
  const clean = path.replace(/\/+$/, "")
  return clean.slice(clean.lastIndexOf("/") + 1)
}

/** 由上下文引用生成内联 token 原文 */
export function buildContextToken(ref: MessageContextRef): string {
  switch (ref.kind) {
    case "file":
      return `[${sanitizeName(basename(ref.name))}](${ref.name})`
    case "attach":
      return `[${sanitizeName(ref.name)}](attach:${sanitizeName(ref.name)})`
    case "skill":
      return `[${sanitizeName(ref.name)}](skill:${ref.id ?? ref.name})`
    case "kb":
      return `[${sanitizeName(ref.name)}](kb:${ref.id ?? ref.name})`
    case "command": {
      const cmd = EXEC_COMMANDS.find((item) => item.id === ref.id)
      return cmd ? `/${cmd.token}` : ref.name
    }
  }
}

/** 渲染分段：普通文本与各类 token 交替（镜像层与消息气泡共用） */
export type ContextSegment =
  | { type: "text"; value: string }
  | { type: "file"; value: string; name: string; href: string }
  | { type: "skill"; value: string; name: string; id: string }
  | { type: "kb"; value: string; name: string; id: string }
  | { type: "attach"; value: string; name: string }
  | { type: "command"; value: string; cmd: ExecCommand }

/** 扫描文本，切分出可渲染的上下文 token 分段 */
export function tokenizeContext(text: string): ContextSegment[] {
  const segments: ContextSegment[] = []
  let rest = text
  let offset = 0
  while (rest.length > 0) {
    const link = MD_LINK_RE.exec(rest)
    const cmd = CMD_RE.exec(rest)
    // 取更靠前的候选；指令 token 需前一字符为空白或行首，且在 COMMAND_BY_TOKEN 中
    let match: RegExpExecArray | null = null
    let kind: "link" | "cmd" | null = null
    if (link && (!cmd || link.index <= cmd.index)) {
      match = link
      kind = "link"
    } else if (cmd) {
      const prev = cmd.index === 0 ? "" : rest[cmd.index - 1]
      const known = COMMAND_BY_TOKEN.has(cmd[1])
      if (known && (prev === "" || /\s/.test(prev))) {
        match = cmd
        kind = "cmd"
      }
    }
    if (!match || !kind) {
      break
    }
    if (match.index > 0) {
      segments.push({ type: "text", value: rest.slice(0, match.index) })
    }
    if (kind === "link") {
      const name = match[1]
      const href = match[2]
      if (href.startsWith("attach:")) {
        segments.push({ type: "attach", value: match[0], name })
      } else if (href.startsWith("skill:")) {
        segments.push({ type: "skill", value: match[0], name, id: href.slice(6) })
      } else if (href.startsWith("kb:")) {
        segments.push({ type: "kb", value: match[0], name, id: href.slice(3) })
      } else if (href && !EXTERNAL_HREF_RE.test(href)) {
        segments.push({ type: "file", value: match[0], name, href })
      } else {
        // 外部链接等保持原文
        segments.push({ type: "text", value: match[0] })
      }
    } else {
      const cmdDef = COMMAND_BY_TOKEN.get(match[1])!
      segments.push({ type: "command", value: match[0], cmd: cmdDef })
    }
    offset += match.index + match[0].length
    rest = text.slice(offset)
  }
  if (rest.length > 0 || segments.length === 0) {
    segments.push({ type: "text", value: rest })
  }
  return segments
}

/** 从输入文本解析全部上下文引用（发送时入库；同 token 多次出现按多次计） */
export function parseContextTokens(text: string): MessageContextRef[] {
  const refs: MessageContextRef[] = []
  for (const segment of tokenizeContext(text)) {
    switch (segment.type) {
      case "file":
        refs.push({ kind: "file", name: segment.href })
        break
      case "attach":
        refs.push({ kind: "attach", name: segment.name, desc: "本地附件" })
        break
      case "skill":
        refs.push({ kind: "skill", name: segment.name, id: segment.id })
        break
      case "kb":
        refs.push({ kind: "kb", name: segment.name, id: segment.id })
        break
      case "command":
        refs.push({
          kind: "command",
          name: segment.cmd.name,
          id: segment.cmd.id,
          desc: segment.cmd.desc,
        })
        break
    }
  }
  return refs
}

/** 从文本移除一个 token（首次出现；「+」菜单取消勾选时调用） */
export function removeContextToken(text: string, token: string): string {
  const index = text.indexOf(token)
  if (index === -1) {
    return text
  }
  return text.slice(0, index) + text.slice(index + token.length)
}
