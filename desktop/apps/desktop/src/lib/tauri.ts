import { invoke as tauriInvoke } from "@tauri-apps/api/core"
import { Channel } from "@tauri-apps/api/core"
import type { PreviewPayload } from "./doc-view"
import type {
  MemoryAddOutcome,
  MemoryKind,
  MemoryMergeOutcome,
  MemorySnapshot,
} from "./memory"
import type {
  AttachmentImportResult,
  BackupOverview,
  ConfigAuditEntry,
  DocFile,
  DocImageSummary,
  DocProcessEvent,
  DocProcessRun,
  ModelConfig,
  PermissionRule,
  Provider,
  WebEngineInfo,
} from "./types"

/**
 * Tauri IPC 桥：前端唯一的后端调用出口。
 * 桌面端由 Rust 后端承担持久化（SQLite）、检索（Tantivy + MonaVec）、
 * 供应商 HTTP（模型列表 / 流式对话 / Embedding / 重排）与文档解析
 * （doc 核心：docx / xlsx / pptx / pdf / 图片）。
 */

/** 统一 invoke：错误对象带 { code, message }，展平为 Error(message)（原始错误挂 cause 保留 code 供排查） */
export async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await tauriInvoke<T>(command, args)
  } catch (error) {
    if (error && typeof error === "object" && "message" in error) {
      throw new Error(String((error as { message: unknown }).message), { cause: error })
    }
    throw error
  }
}

/* ============ 元数据（SQLite 镜像） ============ */

export type BootPayload = {
  projects: unknown[]
  sessions: unknown[]
  providers: unknown[]
  composer: unknown
}

export function dbLoadAll(): Promise<BootPayload> {
  return invoke<BootPayload>("db_load_all")
}

export function dbSaveProjects(projects: unknown[]): Promise<void> {
  return invoke("db_save_projects", { projects })
}

export function dbSaveSessions(sessions: unknown[]): Promise<void> {
  return invoke("db_save_sessions", { sessions })
}

export function dbDeleteSession(id: string): Promise<void> {
  return invoke("db_delete_session", { id })
}

export function dbSaveProviders(providers: unknown[]): Promise<void> {
  return invoke("db_save_providers", { providers })
}

export function kvGet(key: string): Promise<string | null> {
  return invoke<string | null>("kv_get", { key })
}

export function kvSet(key: string, value: string | null): Promise<void> {
  return invoke("kv_set", { key, value })
}

/* ============ 记忆（B-14：kv 条目 + 键控注入 + 辅模型自动提取） ============ */

/** 记忆快照（开关 + 全部条目） */
export function memorySnapshot(): Promise<MemorySnapshot> {
  return invoke<MemorySnapshot>("memory_snapshot")
}

/** 手动新增一条记忆（设置页 / 消息「记住这一点」）；重复时 duplicate=true */
export function memoryAdd(input: {
  text: string
  kind?: MemoryKind
  projectId?: string | null
}): Promise<MemoryAddOutcome> {
  return invoke<MemoryAddOutcome>("memory_add", {
    text: input.text,
    kind: input.kind ?? null,
    projectId: input.projectId ?? null,
  })
}

/** 删除一条记忆（不可恢复） */
export function memoryDelete(id: string): Promise<boolean> {
  return invoke<boolean>("memory_delete", { id })
}

/** 清空全部记忆（开关保持不变） */
export function memoryClear(): Promise<void> {
  return invoke<void>("memory_clear")
}

/** 保存开关（注入总开关 / 自动提取） */
export function memorySaveSettings(input: {
  enabled: boolean
  autoExtract: boolean
}): Promise<MemorySnapshot> {
  return invoke<MemorySnapshot>("memory_save_settings", {
    enabled: input.enabled,
    autoExtract: input.autoExtract,
  })
}

/**
 * 自动提取（B-14 后置）：辅模型分析一轮成功问答，产出新记忆并原子落库。
 * 开关关闭时后端直接返回空结果（不发起模型请求）。
 */
export function memoryExtract(input: {
  provider: Provider
  model: ModelConfig
  userText: string
  assistantText: string
  projectId?: string | null
}): Promise<MemoryMergeOutcome> {
  return invoke<MemoryMergeOutcome>("memory_extract", {
    provider: input.provider,
    model: input.model,
    userText: input.userText,
    assistantText: input.assistantText,
    projectId: input.projectId ?? null,
  })
}

/** 桌面壳（B-21）：三态关闭策略与托盘可用状态 */
export type CloseBehavior = "ask" | "hide" | "exit"

export type CloseBehaviorState = {
  behavior: CloseBehavior
  trayReady: boolean
}

export type CloseChoice = "hide" | "exit"

export function closeBehaviorState(): Promise<CloseBehaviorState> {
  return invoke<CloseBehaviorState>("close_behavior_state")
}

export function setCloseBehavior(behavior: CloseBehavior): Promise<void> {
  return invoke("set_close_behavior", { behavior })
}

/** 关闭确认监听注册完成后调用；未就绪时「每次询问」回退退出，避免关不掉窗口 */
export function shellFrontendReady(): Promise<void> {
  return invoke("shell_frontend_ready")
}

/** 关闭确认弹窗的选择；remember 时后端同时更新三态设置 */
export function resolveCloseRequest(
  choice: CloseChoice,
  remember: boolean
): Promise<void> {
  return invoke("resolve_close_request", { choice, remember })
}

/* ============ 系统通知（B-22） ============ */

/** 与 Rust `notifications::NotificationStatus` 对齐（snake_case 线上值） */
export type TaskNotificationStatus =
  | "completed"
  | "failed"
  | "permission_request"
  | "elicitation_request"

export type TaskNotificationPayload = {
  /** 归属会话 id（点击通知后前端据此切换会话） */
  taskId: string
  status: TaskNotificationStatus
  /** 去重判别：审批为 stepId、轮次为 assistantId；缺省由后端回退 taskId */
  dedupeId?: string
  title: string
  body: string
}

/** 展示一条系统通知；返回是否真正弹出（窗口聚焦 / 去重命中时 false） */
export function showTaskNotification(payload: TaskNotificationPayload): Promise<boolean> {
  return invoke<boolean>("show_task_notification", { payload })
}

/** 项目级权限规则清单（B-13）：设置页读取；按项目分组由前端完成 */
export function permissionRules(): Promise<PermissionRule[]> {
  return invoke<PermissionRule[]>("permission_rules")
}

/** 删除一条项目级权限规则；返回删除后的最新列表（设置页一次往返更新） */
export function permissionRuleDelete(id: string): Promise<PermissionRule[]> {
  return invoke<PermissionRule[]>("permission_rule_delete", { id })
}

/** 联网搜索引擎目录（A-29）：出厂表 + 用户维护存储（fangcun-web-engine-store）
 *  的合并结果；设置页按此渲染分组清单，url / custom 供引擎编辑回填与徽章 */
export function webEngines(): Promise<WebEngineInfo[]> {
  return invoke<WebEngineInfo[]>("web_engines")
}

/* ============ 知识大脑 ============ */

export function kbState(): Promise<{
  bases: unknown[]
  chunkPolicies: unknown[]
  recallPolicies: unknown[]
  docNodes: unknown[]
  docModels: unknown
  docSegments: unknown[]
  docChunks: unknown[]
}> {
  return invoke("kb_state")
}

export function kbSaveConfig(config: Record<string, unknown>): Promise<void> {
  return invoke("kb_save_config", { config })
}

export type KbSearchInput = {
  query: string
  baseIds: string[]
  topN: number
  budgetTokens: number
  mode: "explicit" | "auto"
  /** 诊断模式：随结果返回保留 / 被剔除候选的信号与原因（调试面板用，零开销） */
  diagnose?: boolean
}

export function kbSearch(input: KbSearchInput): Promise<Record<string, unknown>> {
  return invoke("kb_search", { input })
}

export function kbImport(
  paths: string[],
  parentId: string,
  chunkPolicyId: string,
  onEvent: (event: DocProcessEvent) => void
): Promise<DocFile[]> {
  const channel = new Channel<DocProcessEvent>()
  channel.onmessage = onEvent
  return invoke<DocFile[]>("kb_import", {
    paths,
    parentId,
    chunkPolicyId,
    onEvent: channel,
  })
}

/**
 * 重新处理文档：从指定步骤起重新执行后续全部步骤（默认 extract）。
 * 步骤事件经 Channel 逐帧推送；同一文档处理中时后端拒绝（抛错）。
 */
export function kbReprocess(
  docId: string,
  fromStep: string | null,
  onEvent: (event: DocProcessEvent) => void
): Promise<DocFile> {
  const channel = new Channel<DocProcessEvent>()
  channel.onmessage = onEvent
  return invoke<DocFile>("kb_reprocess", {
    docId,
    fromStep,
    onEvent: channel,
  })
}

/** 文档处理运行历史（时间倒序，每文档保留最近 20 轮；「处理进度」弹窗数据源） */
export function kbProcessHistory(docId: string): Promise<DocProcessRun[]> {
  return invoke<DocProcessRun[]>("kb_process_history", { docId })
}

/* ---------- 索引增强（上下文卡） ---------- */

/** 上下文卡生成进度与成本统计（设置页「索引增强」页签数据源） */
export function kbContextStats(): Promise<Record<string, unknown>> {
  return invoke("kb_context_stats")
}

/** 保存上下文卡配置（校验 mode / clamp 数值 / 按文档置脏，返回最新统计） */
export function kbContextConfigure(config: Record<string, unknown>): Promise<Record<string, unknown>> {
  return invoke("kb_context_configure", { config })
}

/** 模式预演：预计重嵌入子切片数与需重写 FTS 的分段数（不改配置） */
export function kbContextPreview(mode: string): Promise<Record<string, unknown>> {
  return invoke("kb_context_preview", { mode })
}

/** 重试失败的分段（清零失败计数重新入队），返回最新统计 */
export function kbContextRetryFailed(): Promise<Record<string, unknown>> {
  return invoke("kb_context_retry_failed")
}

/** 立即补齐（全部置脏并唤醒补偿任务），返回最新统计 */
export function kbContextReconcileNow(): Promise<Record<string, unknown>> {
  return invoke("kb_context_reconcile_now")
}

/** 检索增强全局开关（阶段 2.4 / 3.2；默认关） */
export type KbRetrievalConfig = {
  /** 文件夹路径写入全文索引并参与短语放行（切换会重建全文索引） */
  folderPathEnabled: boolean
  /** 文档名 / 文件夹名短语命中叠加融合分（实验性，仅影响排序，不重建索引） */
  metadataPhraseBonus: boolean
}

export function kbRetrievalState(): Promise<KbRetrievalConfig> {
  return invoke("kb_retrieval_state")
}

export function kbRetrievalConfigure(config: KbRetrievalConfig): Promise<KbRetrievalConfig> {
  return invoke("kb_retrieval_configure", { config })
}

/** 原生文件选择（多选；返回绝对路径列表） */
export function pickFiles(): Promise<string[] | null> {
  return invoke<string[] | null>("pick_files")
}

/** 原生文件夹选择（单选；返回绝对路径） */
export function pickDirectory(): Promise<string | null> {
  return invoke<string | null>("pick_directory")
}

/* ============ 会话附件（A-05） ============ */

/** 附件选择（多选；文本与代码 / Office 文档 / 图片 / 所有文件）——返回绝对路径，随后调 attachImport。
 *  vision=false（会话模型不支持图片输入）时对话框不提供图片过滤器。 */
export function pickAttachments(vision: boolean): Promise<string[] | null> {
  return invoke<string[] | null>("pick_attachments", { vision })
}

/** 附件材料化：复制到附件库（data/attachments/<id>/<name>），返回元信息（逐条失败不整体失败） */
export function attachImport(paths: string[]): Promise<AttachmentImportResult> {
  return invoke<AttachmentImportResult>("attach_import", { paths })
}

/** 附件预览（附件库内按 id 定位；复用 doc 解析核心：office / pdf / 图片结构化） */
export function attachmentPreview(id: string): Promise<PreviewPayload> {
  return invoke<PreviewPayload>("attachment_preview", { id })
}

/** 附件清理（删除会话 / 轮次后调用；后端对仍被消息引用的 id 跳过） */
export function attachDelete(ids: string[]): Promise<void> {
  return invoke<void>("attach_delete", { ids })
}

/** 原生选择 zip 技能包：解出 SKILL.md 并全量解包到 data/skills/<id>/
 *（A-28；name / description / content / fileName / extractedFiles） */
export type ParsedSkillZip = {
  name: string
  description: string
  content: string
  fileName: string
  /** 落盘文件数（含 SKILL.md；0 = 仅解析未落盘时不会出现） */
  extractedFiles: number
}

/** 选择并导入 zip 技能包；id 由前端生成（与 kv 记录一致，附件目录按 id 命名） */
export function pickSkillZip(id: string): Promise<ParsedSkillZip | null> {
  return invoke<ParsedSkillZip | null>("pick_skill_zip", { id })
}

/** 删除技能包落盘目录（A-28；不存在视为成功） */
export function skillDelete(id: string): Promise<void> {
  return invoke("skill_delete", { id })
}

/* ============ 存储路径 ============ */

export type StorageInfo = {
  /** 当前存储根目录（其下有 data/ 与 cache/） */
  root: string
  /** 默认存储根（应用程序运行目录） */
  defaultRoot: string
  /** 是否为自定义路径 */
  isCustom: boolean
}

/** 读取当前存储路径信息 */
export function storageInfo(): Promise<StorageInfo> {
  return invoke<StorageInfo>("storage_info")
}

/**
 * 迁移存储根到新目录：后端复制稳定数据、写锚点与迁移标记，随后重启应用。
 * 成功后进程会重启，Promise 通常不会 resolve；失败（路径非法 / 目标非空等）才抛错。
 */
export function storageMigrate(newRoot: string): Promise<void> {
  return invoke<void>("storage_migrate", { newRoot })
}

/* ============ 数据备份与配置审计（A-25） ============ */

/** 备份概览：data/backups 目录 + 快照列表（时间倒序） */
export function backupOverview(): Promise<BackupOverview> {
  return invoke<BackupOverview>("backup_overview")
}

/** 立即创建一份手动快照（manual-*，保留最近 20 份），返回最新列表 */
export function backupCreate(): Promise<BackupOverview> {
  return invoke<BackupOverview>("backup_create")
}

/** 导出快照到用户选择的位置；取消另存为返回 null */
export function backupExport(name: string): Promise<string | null> {
  return invoke<string | null>("backup_export", { name })
}

/** 删除一份快照，返回最新列表 */
export function backupDelete(name: string): Promise<BackupOverview> {
  return invoke<BackupOverview>("backup_delete", { name })
}

/**
 * 恢复快照：后端校验 → 建 pre-restore 留档 → 写待恢复标记 → 重启应用。
 * 成功后进程重启，Promise 通常不会 resolve；生成中 / 子代理运行中 / 快照无效才抛错。
 */
export function backupRestore(name: string): Promise<void> {
  return invoke<void>("backup_restore", { name })
}

/** 配置变更审计（时间倒序；默认后端取最近 200 条） */
export function configAuditList(limit?: number): Promise<ConfigAuditEntry[]> {
  return invoke<ConfigAuditEntry[]>("config_audit_list", { limit })
}

/** 清空配置变更记录（不可恢复；不影响配置本身） */
export function configAuditClear(): Promise<void> {
  return invoke<void>("config_audit_clear")
}

/* ============ 供应商网络 ============ */

export function providerListModels(provider: unknown): Promise<unknown[]> {
  return invoke("provider_list_models", { provider })
}

export function providerTestConnection(
  provider: unknown,
  model: unknown
): Promise<{ ok: boolean; latencyMs?: number; message: string }> {
  return invoke("provider_test_connection", { provider, model })
}

/* ============ 辅助模型请求（A-04：压缩摘要等非主任务请求） ============ */

export type AuxRequestResult = {
  text: string
  /** 仅 session_title：清洗后的标题；null = 模型输出不可解析（调用方保留首条消息标题） */
  title?: string | null
  usage: { inputTokens: number; outputTokens: number; approx: boolean; latencyMs: number }
}

/** 辅助模型请求：独立轻量通道（不走轮次循环、不带工具面）；system 提示词由后端按
 * operation 提供（单一事实源），usage 随结果返回供「压缩请求单独计入用量」。
 * `timeoutMs` 由调用方指定（标题 60s；摘要缺省 120s）。 */
export function agentAuxRequest(input: {
  provider: unknown
  model: unknown
  operation: "compact" | "session_title"
  text: string
  maxOutputTokens?: number
  timeoutMs?: number
}): Promise<AuxRequestResult> {
  return invoke<AuxRequestResult>("agent_aux_request", input)
}

/** 运行中追加输入（B-04 guide）：投递给当前会话正在执行的轮次，循环在下一个
 * 模型步边界注入并回发 steer.drained。返回 false = 无法内联（已结束 / 已取消 /
 * 超长），调用方保留为下一轮排队项。 */
export function agentSteer(input: {
  sessionId: string
  id: string
  text: string
}): Promise<boolean> {
  return invoke<boolean>("agent_steer", input)
}

/* ============ 子代理（B-07：父智能体经 agent 工具委派的后台子任务） ============ */

/** 子代理列表项（IPC `subagent_list`；与 Rust SubagentListItem camelCase 对齐。
 *  当前 UI 以会话消息为数据源，此封装保留给诊断 / 后续能力） */
export type SubagentListItem = {
  agentId: string
  agentType: string
  description: string
  /** 身份色（8 色枚举；后端 profile 快照） */
  color: string
  status: "running" | "parked" | "completed" | "failed" | "cancelled"
  statusLabel: string
  startedAtMs: number
  durationMs: number
  round: number
  toolUses: number
  totalTokens: number | null
  report: string | null
  error: string | null
}

/** 设置页子代理目录（IPC `subagent_catalog`；与 Rust SubagentCatalog 对齐） */
export type SubagentToolInfo = {
  name: string
  label: string
  group: string
  risk: "low" | "medium" | "high"
}

export type SubagentBuiltinInfo = {
  name: string
  description: string
  color: string
  /** null = 全部工具；数组 = 固定白名单 */
  tools: string[] | null
  readOnly: boolean
}

export type SubagentCatalog = {
  tools: SubagentToolInfo[]
  builtin: SubagentBuiltinInfo[]
}

/** 自定义子代理可用工具目录 + 内置类型信息（设置 → 扩展管理 → 子代理） */
export function subagentCatalog(): Promise<SubagentCatalog> {
  return invoke<SubagentCatalog>("subagent_catalog")
}

/** 停止一个子代理：活动循环在检查点收敛；parked 直接终态化 */
export function agentStopSubagent(sessionId: string, agentId: string): Promise<void> {
  return invoke<void>("agent_stop_subagent", { sessionId, agentId })
}

/** 列出本会话的子代理（后端注册表；应用重启后清空） */
export function subagentList(sessionId: string): Promise<SubagentListItem[]> {
  return invoke<SubagentListItem[]>("subagent_list", { sessionId })
}

/* ============ 终端面板（A-07：完整 PTY 常驻 shell + xterm） ============ */

export type TerminalEvent =
  /** 会话已启动：保证先于任何 data 到达，前端据此把 xterm 应答写回 PTY */
  | { kind: "started"; id: string; cwd: string; shell: string }
  /** PTY 原始输出（base64）：xterm 自行处理 UTF-8 / ANSI / 光标 */
  | { kind: "data"; data: string }
  | { kind: "exit"; exitCode: number | null; signal: string | null }
  | { kind: "error"; message: string }

export type TerminalOpenInput = {
  sessionId: string
  workspaceRoots: string[]
  cwd?: string
  cols: number
  rows: number
}

export type TerminalOpenResult = {
  id: string
  cwd: string
  shell: string
  pid: number | null
  platform: "windows" | "unix"
}

/** 启动常驻 PTY：事件经 Channel 持续推送，Promise 在 shell 启动后返回会话信息 */
export function terminalOpen(
  input: TerminalOpenInput,
  onEvent: (event: TerminalEvent) => void
): Promise<TerminalOpenResult> {
  const channel = new Channel<TerminalEvent>()
  channel.onmessage = onEvent
  return invoke<TerminalOpenResult>("terminal_open", { input, onEvent: channel })
}

/** 写入 stdin（xterm onData 原样转发） */
export function terminalWrite(id: string, data: string): Promise<void> {
  return invoke<void>("terminal_write", { id, data })
}

/** 同步 PTY 尺寸（xterm FitAddon 计算出的 cols/rows） */
export function terminalResize(id: string, cols: number, rows: number): Promise<void> {
  return invoke<void>("terminal_resize", { id, cols, rows })
}

/** 结束 shell 与子进程树；false = 会话已不存在 */
export function terminalClose(id: string): Promise<boolean> {
  return invoke<boolean>("terminal_close", { id })
}

/* ============ 项目工作区（真实文件清单 / 内容预览） ============ */

export type FsEntry = { path: string; kind: "file" | "folder" }

export type FsFileContent = {
  name: string
  path: string
  content: string
  truncated: boolean
  size: number
}

/** 扫描项目关联根目录（后端限深/限量/跳过依赖与隐藏目录） */
export function fsListFiles(roots: string[]): Promise<FsEntry[]> {
  return invoke<FsEntry[]>("fs_list_files", { roots })
}

/** 读取工作区内文件内容（后端校验路径包含关系、二进制拒绝、256KB 截断） */
export function fsReadFile(
  roots: string[],
  relPath: string
): Promise<FsFileContent> {
  return invoke<FsFileContent>("fs_read_file", { roots, relPath })
}

/** 行级 diff 的一个 hunk（unified 风格；与 Rust fsops::DiffHunk 对齐） */
export type FsDiffHunk = {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  /** 行内容（行首前缀 " " 上下文 / "-" 删除 / "+" 新增） */
  lines: string[]
}

/** 写入 / 编辑的执行结果（真实落盘的行数变化与 diff） */
export type FsWriteResult = {
  path: string
  created: boolean
  size: number
  /** 行数变化摘要（"+12 / -3"；新建为 "+N"） */
  lineDelta: string
  patch: FsDiffHunk[]
}

/** 工作区内写入文件（新建 / 覆盖）：路径必须落在根内，父目录自动创建，原子写 + 换行保真 */
export function fsWriteFile(
  roots: string[],
  relPath: string,
  content: string,
  createOnly = false
): Promise<FsWriteResult> {
  return invoke<FsWriteResult>("fs_write_file", { roots, relPath, content, createOnly })
}

/** 工作区内字符串替换编辑：oldString 唯一性校验（多命中要求 replaceAll），行号前缀降级匹配 */
export function fsEditFile(
  roots: string[],
  relPath: string,
  oldString: string,
  newString: string,
  replaceAll = false
): Promise<FsWriteResult> {
  return invoke<FsWriteResult>("fs_edit_file", { roots, relPath, oldString, newString, replaceAll })
}

/** 删除工作区文件（仅普通文件；高风险操作，调用方需走审批） */
export function fsDeleteFile(roots: string[], relPath: string): Promise<void> {
  return invoke<void>("fs_delete_file", { roots, relPath })
}

/** 在系统文件管理器中定位文件（对标 ZCode reveal：资源管理器 / Finder 选中态） */
export function fsRevealFile(roots: string[], relPath: string): Promise<void> {
  return invoke<void>("fs_reveal_file", { roots, relPath })
}

/** 工作区文件预览：文档格式走后端解析核心返回结构化载荷，其余按文本返回 */
export function fsPreviewFile(roots: string[], relPath: string): Promise<PreviewPayload> {
  return invoke<PreviewPayload>("fs_preview_file", { roots, relPath })
}

/** 无项目会话临时工作区文件预览（A-26）：后端按会话 id 定位 cache/agent-scratch/<session> */
export function scratchPreviewFile(sessionId: string, relPath: string): Promise<PreviewPayload> {
  return invoke<PreviewPayload>("scratch_preview_file", { sessionId, relPath })
}

/* ============ 检查点回退 / 会话 fork（B-05） ============ */

/** 可安全恢复的文件：restore = 恢复到 before；delete = 回到「原不存在」 */
export type CheckpointSafeFile = {
  path: string
  /** 同一文件的其他相对路径写法（与过程步骤路径匹配用） */
  aliases: string[]
  action: "restore" | "delete"
  /** 区间内该文件被工具写入的次数（同轮 / 多轮合并） */
  writes: number
  /** 当前内容 → before 的行级 diff（二进制为空） */
  patch: FsDiffHunk[]
  binary: boolean
  sizeBefore: number
}

export type CheckpointUnsafeFile = {
  path: string
  /** external_modified / checkpoint_missing / discontinuous / file_read_failed / outside_workspace */
  reason: string
  detail?: string | null
}

/** 回退预览：safe 只含可安全恢复项；任一 unsafe 时 canApply = false（不做部分恢复） */
export type CheckpointPreview = {
  safe: CheckpointSafeFile[]
  unsafeFiles: CheckpointUnsafeFile[]
  canApply: boolean
}

export type RewindInput = {
  sessionId: string
  /** 要移除的消息 id（目标轮及之后的完整后缀） */
  messageIds: string[]
  workspaceRoots: string[]
  /** false = 仅截断历史；true = 先恢复文件（预检不安全则整轮拒绝） */
  restoreFiles: boolean
}

export type RewindOutcome = {
  restored: string[]
  deleted: string[]
  removedMessages: number
  unsafeFiles: CheckpointUnsafeFile[]
}

/** 回退预览（只读）：返回可安全恢复的文件 diff 与不可恢复清单 */
export function checkpointPreview(
  sessionId: string,
  messageIds: string[],
  workspaceRoots: string[]
): Promise<CheckpointPreview> {
  return invoke<CheckpointPreview>("checkpoint_preview", {
    sessionId,
    messageIds,
    workspaceRoots,
  })
}

/** 回退：可选恢复文件 + 删除检查点与消息行（后端全有或全无） */
export function sessionRewind(input: RewindInput): Promise<RewindOutcome> {
  return invoke<RewindOutcome>("session_rewind", { input })
}

/** 会话 fork：复制会话私有 scratch（项目工作区共享，不复制检查点） */
export function sessionFork(sourceSessionId: string, targetSessionId: string): Promise<void> {
  return invoke<void>("session_fork", { sourceSessionId, targetSessionId })
}

/** 知识库文档预览：后端读 cache/docs/<doc_id>/ 原始副本（原件可能已被移动） */
export function docPreviewDoc(docId: string): Promise<PreviewPayload> {
  return invoke<PreviewPayload>("doc_preview_doc", { docId })
}

/** 知识库文档原件字节（原文预览：PDF / 图片 / HTML / 纯文本转 blob URL 渲染；
 *  后端 raw 响应 → ArrayBuffer，超上限报错引导外部打开） */
export function docPreviewRaw(docId: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("doc_preview_raw", { docId })
}

/** 知识库文档内嵌图片原始字节（渲染正文 / 证据卡里的 `kbimg:` 占位符；
 *  后端按 doc_images 行解析路径并做越界校验，前端按 imageId 扩展名转 blob） */
export function docImageRaw(docId: string, imageId: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("doc_image_raw", { docId, imageId })
}

/** 知识库文档内嵌图片状态清单（设置 → 知识文档 → 文档详情「图片」页签；
 *  数量 / 解读状态 / 失败原因，只读；不携带图片字节） */
export function docImagesList(docId: string): Promise<DocImageSummary[]> {
  return invoke<DocImageSummary[]>("doc_images_list", { docId })
}

/** HTML 预览发布（A-14）：把待预览 HTML 放进后端进程内存储，返回协议路径 token。
 *  预览 iframe 用 `convertFileSrc(token, "preview")` 指向独立来源（自有 CSP），
 *  不再用 srcDoc——srcDoc 会继承主文档 CSP，内联脚本会被 script-src 'self' 拦掉。 */
export function htmlPreviewPublish(key: string, html: string): Promise<string> {
  return invoke<string>("html_preview_publish", { key, html })
}

/** 浏览器面板就绪回传（B-26）：页面加载完成 / 兜底超时后交给后端截图或取文本 */
export type BrowserPanelReadyPayload = {
  requestId: string
  url: string
}

export function browserPanelReady(ready: BrowserPanelReadyPayload): Promise<void> {
  return invoke("browser_panel_ready", { ready })
}

/** 浏览器面板几何（相对主窗口客户区的 CSS / 逻辑像素） */
export type BrowserPanelBounds = {
  x: number
  y: number
  width: number
  height: number
  visible: boolean
}

/** 创建或复用原生子 WebView（可同时导航）；attached=false 表示尚无页面 */
export type BrowserPanelAttachPayload = BrowserPanelBounds & {
  url?: string
}

export type BrowserPanelAttachResult = {
  attached: boolean
  url?: string
}

export function browserPanelAttach(
  panel: BrowserPanelAttachPayload
): Promise<BrowserPanelAttachResult> {
  return invoke("browser_panel_attach", { panel })
}

export function browserPanelBounds(bounds: BrowserPanelBounds): Promise<void> {
  return invoke("browser_panel_bounds", { bounds })
}

export function browserPanelNavigate(url: string): Promise<void> {
  return invoke("browser_panel_navigate", { url })
}

export function browserPanelReload(): Promise<void> {
  return invoke("browser_panel_reload")
}

/** 渲染进程失败后的重建（关闭并清空子 WebView，随后重新 attach） */
export function browserPanelReset(): Promise<void> {
  return invoke("browser_panel_reset")
}

export function browserPanelHistory(direction: "back" | "forward"): Promise<void> {
  return invoke("browser_panel_history", { direction })
}

/* ============ 启动门闩（B-27） ============ */

/** 启动各阶段耗时（毫秒，诊断日志用） */
export type BootMetrics = {
  /** 进程启动 → setup（插件初始化） */
  launchMs: number
  pathsMs: number
  /** 主窗口创建完成（WebView2 环境 + 窗口） */
  windowMs: number
  /** 原生启动窗创建 + 首帧（0 = 未启用，HTML 启动层兜底） */
  splashMs: number
  /** 本次是否使用原生启动窗 */
  nativeSplash: boolean
  restoreMs: number
  dbOpenMs: number
  ftsMs: number
  stateMs: number
  totalMs: number
  /** 启动快照是否已移出关键路径（后台线程执行） */
  snapshotDeferred: boolean
}

export type BootSnapshot = {
  ready: boolean
  error: string | null
  metrics: BootMetrics
}

/** 数据层就绪状态：命令不取 AppState，因此后端未就绪时也能轮询 */
export function bootState(): Promise<BootSnapshot> {
  return invoke("boot_state")
}

/** 工作台首帧前通知原生启动窗：走收束段 + 停留 + 淡出 */
export function splashReady(): Promise<void> {
  return invoke("splash_ready")
}

/** HTML 启动层已能接管：原生启动窗 220ms 淡出，液态方印与剩余时间轴交给 HTML */
export function splashHandoff(): Promise<void> {
  return invoke("splash_handoff")
}

/** 启动失败：让原生启动窗尽快淡出，露出错误屏 */
export function splashFail(): Promise<void> {
  return invoke("splash_fail")
}

/** 下次启动的空白帧预置：原始主题（含 system）与配色，供原生启动窗读取 */
export function uiPrefsSave(theme: string, palette: string): Promise<void> {
  return invoke("ui_prefs_save", { theme, palette })
}

/* ============ 崩溃捕获与恢复（B-23） ============ */

/** Rust panic 记录（epoch 毫秒；backtrace 已裁剪） */
export type CrashPanicRecord = {
  atMs: number
  thread: string
  message: string
  location?: string
  backtrace?: string[]
}

/** 上次运行报告：unclean = 没走干净退出或留下 panic 记录 */
export type CrashPreviousRun = {
  unclean: boolean
  startedAtMs: number
  finishedAtMs?: number
  panics: CrashPanicRecord[]
}

export type CrashStatusPayload = {
  previous?: CrashPreviousRun
  panics: CrashPanicRecord[]
}

/** 读取上次运行报告与最近 panic（启动横幅 / 诊断日志共用） */
export function crashStatus(): Promise<CrashStatusPayload> {
  return invoke("crash_status")
}

/** MCP 工具同步（A-01 真实握手）：后端 initialize → tools/list；
 *  失败按 进程启动 / 超时 / 协议 / 连接 分类返回中文诊断（invoke 已展平 message） */
export function mcpSyncTools(server: unknown): Promise<{
  tools: Array<{
    name: string
    description?: string
    inputSchema?: Record<string, unknown>
    readOnly?: boolean
  }>
  syncedAt: number
}> {
  return invoke("mcp_sync_tools", { server })
}

