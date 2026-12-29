# 方寸阁 · 功能手册与架构说明

> 适用版本：0.1.0 · 更新：2026-12-28
> 本文档是桌面端（`desktop/`）的功能与架构权威说明：既描述用户可见的能力与入口，也记录关键实现机制、数据契约与边界。设计侧文档见 [docs/design/](./design/README.md)。

## 目录

1. [项目概览](#1-项目概览)
2. [总体架构](#2-总体架构)
3. [会话与任务工作台](#3-会话与任务工作台)
4. [智能体运行时](#4-智能体运行时)
5. [工具面](#5-工具面)
6. [知识库与文档](#6-知识库与文档)
7. [扩展体系](#7-扩展体系)
8. [桌面壳与平台能力](#8-桌面壳与平台能力)
9. [设置分区](#9-设置分区)
10. [数据与存储](#10-数据与存储)
11. [安全与可靠性](#11-安全与可靠性)
12. [开发与验证](#12-开发与验证)
13. [已知限制与非目标](#13-已知限制与非目标)
- [附录 A：前端模块索引](#附录-a前端模块索引)
- [附录 B：Rust 模块索引](#附录-brust-模块索引)

---

## 1. 项目概览

方寸阁（Sanctum Pavilion）是一款**以「任务（会话）」为中心**的个人 AI 桌面工作台。它把大模型对话、智能体工具调用、本地知识库检索与文件 / 命令执行收进同一个对话循环：模型自主决定读哪个文件、跑哪条命令、检索哪些知识库，每一步都可见、可审批、可中断。所有数据留在本地可迁移的存储根内，不依赖云端账号。

### 1.1 核心特性

- **真实流式对话**：OpenAI 兼容与 Anthropic 双协议 SSE，思考过程实时呈现；统一推理表达式映射（档位可拖拽排序 / 点击改名），token 用量与上下文进度可查。
- **智能体工具循环**：单一 while 循环驱动模型 ↔ 工具往返，工具结果回填同一份历史；三级风险分类 + 三档权限模式（确认 / 自动 / 完全访问）+ 计划模式。
- **本地知识库**：md / txt / html / docx / xlsx / pptx / pdf 与图片摄入，父子两级切片，中文双元全文检索 + 向量检索加权融合，可选重排。
- **扩展体系**：技能包（SKILL.md + scripts / references）、MCP 服务器、项目级权限规则、子代理、定时任务、记忆、会话控制、原生多引擎联网。
- **桌面级能力**：托盘与关闭三态、系统通知、完整 PTY 终端、原生子 WebView 浏览器面板、数据备份 / 恢复 / 配置审计、崩溃捕获。
- **本地优先**：SQLite + 文件副本 + 可重建缓存分层；改存储路径即一次完整数据迁移。

### 1.2 仓库结构

```text
sanctum-pavilion/
├── desktop/                    # 桌面端（Tauri 2，当前唯一在维护的实现）
│   ├── apps/desktop/           #   应用包：React 前端 + src-tauri Rust 后端
│   └── packages/ui/            #   共享 UI 包（shadcn 风格组件 + 设计令牌 globals.css）
├── docs/
│   ├── manual.md               #   本文档：功能手册与架构说明
│   └── design/                 #   设计文档：「墨与朱」设计语言、主页工作区设计
├── resource/                   # 品牌图标源文件（logo 与彩色图标原件）
├── .github/workflows/ci.yml    # CI：前端四查 + cargo test
└── LICENSE
```

### 1.3 技术栈

| 层 | 选型 |
| --- | --- |
| 桌面壳 | Tauri 2.13（Rust 后端：持久化 / 检索 / 供应商 HTTP 的唯一执行者） |
| 前端 | React 19 + TypeScript（strict，`verbatimModuleSyntax`） |
| 构建 | Vite 8 + npm workspaces（`apps/*` + `packages/*`） |
| 样式 | Tailwind CSS 4（CSS-first，令牌集中在 `globals.css`）+ radix-ui / shadcn 约定 |
| 状态 | React Context（`WorkbenchProvider` / `ProcessFlowProvider`），不引入状态库 |
| 存储与检索 | SQLite（WAL）+ Tantivy（全文）+ MonaVec（向量） |
| 协议 | OpenAI 兼容 chat-completions / Anthropic messages；MCP 走官方 rmcp 3.15 |
| 文档解析 | pdf-extract + lopdf（PDF）、quick-xml（docx / pptx）、calamine（xlsx / xls / ods） |
| 终端 | portable-pty + xterm |
| 前端测试 | Vitest 4.1（Node 环境，纯函数单测，不引入 jsdom） |

### 1.4 快速开始

环境要求：Node.js ≥ 20.19；Rust（Windows 需 MSVC 构建工具与 WebView2）。

```bash
cd desktop
npm install
npm run tauri:dev      # 开发运行：Vite 5183 + cargo run，热重载
npm run typecheck      # 类型检查（ui + app 两包）
npm run lint           # ESLint（ui + app 两包）
npm test               # 前端纯函数单测（Vitest）
npm run build          # 前端构建（tsc -b + vite build）
npm run tauri:build    # 打包 NSIS 安装包
# 后端测试（desktop/apps/desktop/src-tauri/）：cargo test
```

---

## 2. 总体架构

### 2.1 进程与职责划分

- **渲染进程**（React + WebView2）：界面、状态编排、过程流呈现、审批卡片、Markdown 渲染。不直接访问文件系统、数据库或供应商网络。
- **Rust 进程内后端**（Tauri）：通过 Tauri 命令（IPC）向前端暴露能力；负责 SQLite、Tantivy / MonaVec 索引、文档解析、供应商 HTTP、PTY、子 WebView、托盘 / 通知、备份恢复、崩溃捕获。
- **数据流**：前端 `lib/tauri.ts` 是唯一 IPC 出口；命令返回 Promise，流式内容经 Tauri `Channel` 或全局事件推送（如 `agent_run` 的过程流、PTY 终端的 `data`、定时任务的 `automation-tick`）。
- **会话权威在前端 store**：会话与消息以渲染层 store 为唯一权威，经 `db_save_sessions` 差异镜像写库（只写脏会话，消息增量 upsert + 差异删除）；Rust 不主动造会话。定时任务、会话控制、子代理都在这个前提下通过前端链路执行。

### 2.2 前端状态管理

- `lib/store.tsx`（`WorkbenchProvider`）：projects / sessions / messages / providers / models / composer / 视图路由 / 侧栏折叠；会话 CRUD、fork / rewind、队列、置顶 / 归档 / 未读、持久化 effect。启动由 `bootWorkbenchOnce` 装载 `db_load_all`（幂等，StrictMode 双跑不会重复拉全量），BootGate 在装载失败时显示错误屏且不挂载 Provider；知识域 `bootKbOnce` 不再门禁进入工作台，后台装载完成后经 `useSyncExternalStore` 自动刷新。
- `lib/process-flow/store.tsx`（`ProcessFlowProvider`）：按会话索引的轮次过程流、审批（按会话 `pendingConfirms`）、生成态（`generatingSessionIds`，支持多会话并行）、SSE / 事件重连策略。
- `lib/process-flow/reducer.ts`：过程流事件纯 reducer（seq 去重 / 乱序缓冲 / 终态丢弃 / rAF 合帧）。
- `lib/automation-store.ts`：定时任务模块级单源 store（`useSyncExternalStore`）。
- 持久化分层：`sessions / projects / providers` 镜像到 SQLite；扩展配置、记忆、权限规则等写 kv；主题 / 缩放 / 侧栏折叠等纯 UI 偏好留在 localStorage（`cache/webview`，迁移不复制）。

### 2.3 IPC 契约

`desktop/apps/desktop/src/lib/tauri.ts` 是前端唯一 IPC 出口，Rust 侧 102 个 `#[tauri::command]`。按能力分组：

- **持久化与启动**：`db_load_all`、`db_save_projects`、`db_save_sessions`、`db_delete_session`、`db_save_providers`、`kv_get`、`kv_set`、`usage_query`（用量账本聚合）、`usage_prune`（清理 30 天外账本记录）。启动门闩：`boot_state`（不取 `AppState`，数据层就绪前即可轮询）、`boot_exit`（启动层「退出应用」）；原生启动窗：`splash_handoff`（HTML 首帧后交棒、原生窗淡出）、`splash_ready`（回退路径：工作台首帧前触发收束）、`splash_fail`（失败时尽快淡出）、`ui_prefs_save`（下次启动的主题 / 配色预置）。
- **智能体轮次**：`agent_run`、`agent_confirm`、`agent_abort`、`agent_steer`、`agent_aux_request`、`agent_send_to_subagent`、`agent_stop_subagent`、`subagent_list`、`session_control_reply`。
- **知识库**：`kb_state`、`kb_save_config`、`kb_import`、`kb_reprocess`、`kb_search`、`kb_chunks`、`kb_process_history`、`kb_context_stats`、`kb_context_configure`、`kb_context_preview`、`kb_context_retry_failed`、`kb_context_reconcile_now`、`kb_retrieval_state`、`kb_retrieval_configure`、`doc_preview_doc`、`doc_preview_raw`、`doc_image_raw`、`doc_images_list`。
- **文件与附件**：`fs_list_files`、`fs_read_file`、`fs_write_file`、`fs_edit_file`、`fs_delete_file`、`fs_preview_file`、`fs_reveal_file`、`scratch_preview_file`、`pick_files`、`pick_directory`、`pick_attachments`、`attach_import`、`attachment_preview`、`attach_delete`、`checkpoint_preview`、`session_rewind`、`session_fork`。
- **供应商与模型**：`provider_list_models`、`provider_test_connection`。
- **扩展**：`mcp_sync_tools`、`pick_skill_zip`、`skill_delete`、`permission_rules`、`permission_rule_delete`、`web_engines`、`subagent_catalog`、`memory_snapshot`、`memory_add`、`memory_delete`、`memory_clear`、`memory_save_settings`、`memory_extract`。
- **终端与浏览器**：`terminal_open`、`terminal_write`、`terminal_resize`、`terminal_close`、`browser_panel_attach`、`browser_panel_bounds`、`browser_panel_navigate`、`browser_panel_reload`、`browser_panel_history`、`browser_panel_reset`、`browser_panel_ready`。
- **桌面与数据守护**：`storage_info`、`storage_migrate`、`backup_*`（概览 / 创建 / 导出 / 删除 / 恢复）、`config_audit_list`、`config_audit_clear`、`crash_status`、`debug_crash`（调试构建）、`show_task_notification`、`close_behavior_state`、`set_close_behavior`、`resolve_close_request`、`shell_frontend_ready`、`html_preview_publish`。

命令与参数的完整 TypeScript 类型以 `lib/tauri.ts` 为准；新增 IPC 时前端只在该文件封装。

### 2.4 存储根与目录布局

数据按可重建性分两层，落在「存储根」R 下的 `data/`（稳定）与 `cache/`（可重建缓存）。R 默认为程序运行目录 `<exe_dir>`，可在设置 → 常规改到别处。

```text
<R>/
├── data/                      # 稳定数据（迁移时复制）
│   ├── sanctum.db             #   SQLite（WAL）：元数据 + 切片 + 提取文本 + 向量 BLOB
│   ├── docs/<doc_id>/         #   导入文档的原始副本（images/ 子目录存抽取的内嵌图片，
│   │                          #     随文档删除一并清理；不进入数据库快照）
│   ├── attachments/<id>/      #   会话附件材料化副本
│   ├── skills/<id>/           #   zip 技能包全量解包（SKILL.md + scripts / references）
│   └── backups/               #   数据快照（startup-* / manual-* / pre-restore-* / 空覆盖留档）
└── cache/                     # 可重建缓存（迁移不复制）
    ├── agent-scratch/<session>/ # 无项目会话临时工作区
    ├── tantivy/               #   全文索引
    ├── monavec/               #   向量索引
    ├── webview/               #   WebView2 用户数据（localStorage 等）
    ├── browser/               #   浏览器面板子 WebView 数据目录
    └── crash/                 #   panic 记录与运行标记
```

「当前存储根」记在 `<exe_dir>/storage.root` 锚点文件。改路径即一次迁移：WAL checkpoint → 复制 `data/` 到新根 → 写锚点与迁移标记 → 重启 → 新根强制重建全文索引、清理旧根数据子树。`storage_migrate` 同时复制 `backups` 与 `skills`。

### 2.5 数据库与镜像协议

SQLite 表：`projects`、`sessions`、`messages`、`usage_events`、`providers`、`config_audit`、`kv`、`kb_bases`、`kb_chunk_policies`、`kb_recall_policies`、`doc_nodes`、`doc_chunks`、`doc_segments`、`doc_texts`、`doc_vectors`、`doc_images`、`doc_process_runs`、`file_checkpoints`、`meta`。

镜像协议：projects / providers 全量镜像（400ms debounce）；sessions 只写脏会话，消息按 payload 增量 upsert + 差异删除；删除会话即时调用 `db_delete_session`。数据守护见 §11.4。

### 2.6 供应商 HTTP 与协议适配

- **双协议**：OpenAI 兼容 `/chat/completions` 与 Anthropic `/v1/messages`；流式 SSE 在 Rust 侧逐行解析，增量经 Channel 推送。Anthropic Base URL 自动归一化 `/v1/messages` 与 `/v1/models`（根地址或已带 `/v1` 都可）。
- **模型发现**：`provider_list_models` 兼容 `data / models / items / results` 与 `id / name / model_id / model` 字段形状；`provider_test_connection` 做真实连通性测试。
- **推理强度**：档位表（从低到高，拖拽手柄排序 / 点击改名 / Alt+←→ 移动）+ 一份受限表达式映射（`reasoningMap`，变量 `reasoningLevel`，保存时逐档展开为 `reasoningMaps`）；默认使用最高档，失效档位自动归一，不再有 `auto` 哨兵；「无思考」是否真正关闭由该档映射决定（可显式发送 `thinking.type=disabled` 等字段），请求体保留字段（model / messages / tools / max_tokens 等）禁止覆盖。标题 / 摘要等辅助调用优先选无思考档，否则取最低档；Anthropic 预算 `budget_tokens < max_tokens` 自动抬升。未配置上下文 / 输出时按 128K / 64K 生效；智能配置可从端点 `/models` 尽力补全上下文、输出与输入模态。
- **辅助请求**：`agent_aux_request`（压缩摘要 / 会话标题）复用同一流式通道的双协议与重试，无工具面，超时由调用方指定（摘要 120s / 标题 60s）。
- **重试与流恢复**：见 §4.3；嵌入（`/embeddings`）与重排（`/rerank`）走独立路径。

---

## 3. 会话与任务工作台

### 3.1 项目与工作区

- 项目由「名称 + 一个或多个根目录」组成，创建 / 编辑走 `project-dialog.tsx`（原生文件夹选择）。侧栏按项目分组展示会话。
- 工作区工具（读写 / 列目录 / glob / grep / 命令）以项目根为边界：路径必须是根内相对路径，经 `normalize_rel` + canonicalize 包含校验防符号链接绕过。
- **无项目会话**：轮首自动在 `cache/agent-scratch/<session>` 创建临时工作区并作为完整工作区根（文件 / 命令 / 技能脚本工具照常可用）；会话删除时清理。临时产物不跨迁移保留，长期文件应写入项目或另存。
- 抽屉「工作区文件」页签展示真实条目（深度 ≤ 8、条目 ≤ 600，跳过隐藏与 `node_modules / target / dist`），点击可预览；无项目时展示 scratch 空态说明。

### 3.2 会话生命周期

- **新建任务**：顶栏「+」、侧栏「新建任务」、托盘「新建任务」都进入草稿态（不落库，选中项目 / 模型后再发送）。
- **标题**：首轮正常完成后异步由辅助模型生成 ≤16 字标题（输入剥离上下文 token、<10 字符跳过、60s 超时、失败保留首条消息截断标题）；标题来源 `titleSource`（`first_input` / `generated` / `custom`）+ `titleMessageId` CAS，AI 标题只能覆盖 `first_input`，手动改名写 `custom` 后永久保留；fork 继承 `custom`。
- **手动改名**：会话页头部铅笔 / 标题双击、侧栏双击与行尾菜单 → `SessionRenameDialog`。
- **删除**：二次确认；`db_delete_session` 同步清理消息、附件引用、检查点、scratch 与知识库关联数据。
- **切换**：打开会话即清除未读；离开会话页时恢复全局 composer 默认（模式 / 计划 / 模型），不把会话级选择带进主页草稿。

### 3.3 侧栏组织：置顶 / 归档 / 未读

- 会话可选字段 `pinned` / `archived` / `unreadAt` 随 `sessions.data` 落库，三者都不修改 `updatedAt`（排序时间只由对话活动决定）。
- **置顶**：侧栏顶部全局「置顶」区独立渲染；项目 / 任务区只显示非置顶、非归档会话，避免重复。
- **归档**：默认隐藏，侧栏底部「已归档 · N」展开为扁平列表，可取消归档；归档不清置顶与未读；运行中禁止归档；归档当前选中会话回主页。
- **未读**：非选中会话的 assistant 消息从 `pending / streaming` 进入 `done / error`（且非用户中断）时写 `unreadAt`；打开会话即清除；也可手动标记未读 / 已读。未读指示优先于运行中呼吸点，归档行不显示未读点。
- 行尾「⋯」菜单：置顶 / 重命名 / 归档 / 标记未读·已读 / 删除（二次确认）；双击重命名保留。

### 3.4 任务搜索

- 入口：侧栏「搜索任务」与全局 `Ctrl+F`（设置页打开时不抢键）。
- 纯内存搜索：标题 + 用户可见正文（跳过压缩摘要、思考、工具过程），整段查询词大小写不敏感子串匹配，`updatedAt` 降序，最多 30 条；空查询显示最近 8 个任务。
- 片段前 20 / 后 72 字符、单条 ≤140；命中高亮按空白拆词、合并重叠区间。
- 结果点击 / Enter 打开会话并滚动到命中消息块（先切回会话页签，再解除吸底）；↑↓ 循环、Esc 关闭，输入法组字期间不拦截。

### 3.5 消息操作与文件回退

- **编辑重发**：仅最后一条真实用户消息可编辑（footer 铅笔）。确认后调用 `session_rewind(restoreFiles:false)` 同事务截断本轮提问 / 回答并删除本轮检查点，工作区文件保留；内容与附件元数据回填 composer，修改后重发。首条提问编辑会把标题来源重置为 `first_input`，下一轮重新生成标题。生成中禁止编辑。
- **回退到此处**：任意 assistant 轮 footer 的回退入口。`checkpoint_preview` 对涉及文件做连续性 / 外部修改 / 工作区包含预检：无缺口、相邻检查点首尾相接、当前文件等于最后一笔 `after`、路径仍在当前根内才可恢复文件；任一不安全则只允许「仅截断历史」。恢复按逆序 journal 补偿，消息与检查点同事务删除。
- **检查点**：`write_file` / `edit_file` 落盘前后各存一份原始字节到 SQLite `file_checkpoints`（按 assistant 消息归属；无改动不入库；>8MB 或读取失败记 `gap`）；每会话保留 500 条 / 128MB。`run_command` 与 MCP 的改动不进入检查点，回退弹窗会明确告警。
- **会话 fork**：从任意轮复制出新会话（消息重新生成 id，标题末尾递增 `(N)`，不复制检查点）；无项目会话复制 scratch，项目会话共享工作区。
- **产出页签**：从 `file_write` 步骤与回答中的文件引用收集交付文件；`write_file` / `edit_file` 返回真实总行数与行级 diff，旧消息无行数时按 `lineDelta` 累加回退；脚本生成的 SVG / PNG / PDF 等由 `agent/produced.rs` 在轮末登记（本轮新生成、工作区存在、未走 `write_file`）。
- **过程时间线**：思考、说明、工具、技能、命令、文件读写、检查、压缩、重试、后台任务、并行组按真实发生顺序呈现；工具结果一次送达（不逐字动画），串行耗时按执行实测。

### 3.6 队列与运行中追加

- 生成中发送 = 排队：`Session.queue` 随会话镜像落库（刷新不丢），本轮**正常完成**后自动出队开新轮；中断 / 出错 / 计划被拒 / 刷新不自动。
- 生成中 `Ctrl/Cmd+Enter` 或队列条「立即追加」= guide：后端 `agent_steer` 投递，循环在「完整工具批次之后 / 纯文本收尾之前」注入，并在过程时间线生成「用户追加要求」步骤；无法内联时原地降级为排队。
- 队列条最多可见 3 条 + 计数，支持编辑回填 / 立即发送（生成中为立即追加）/ 删除。

### 3.7 多会话并行

- 生成态按会话判定（`generatingSessionIds`），最多同时 3 个会话生成；超限时本会话提示等待，autoStart（主页发送）保持等待并在槽位释放后自动开始；审批按会话索引互不覆盖。
- 同一会话内仍严格串行；停止按钮只中断当前会话。

### 3.8 上下文与用量呈现

- composer 上下文环显示已用 / 窗口与占比；popover 提供 6 类构成分解（系统提示词 / 技能 / 内置工具 schema / MCP schema / 消息与工具往返 / 知识库注入），分项之和等于真实已用量；旧会话无分解时回退两行估算。
- 每条 assistant 消息带 token chip（输入 / 输出）与缓存命中明细；设置 → 用量看板聚合 7 / 30 天（数据来自轮末实时写入的用量账本 `usage_events`，删除会话 / 轮次、回退、fork 不影响统计；见 §9）。

### 3.9 右侧抽屉

- 工具页签：开始（快捷卡）、工作区文件、终端、浏览器；内容预览页签：HTML 源码 / 预览、Mermaid 图、产出文件代码视图、图片、Office 版式、PDF 原文。
- 抽屉可拖拽调宽、全屏；宽度按主区容器分档；关闭抽屉不终止终端 PTY（仅关闭终端页签才结束）。

---

## 4. 智能体运行时

### 4.1 轮次循环

- `agent_run` 运行单一 while 循环：构造请求（系统提示词 + 历史 + 工具面）→ 模型步（流式）→ 若有工具调用则执行工具批次并回填结果 → 重复；最后一个无工具调用的文本步即最终回答。
- 软上限 64 模型步、硬上限 70 步兜底；`agent_abort` 置取消标记并唤醒等待；中断保留已产出内容。
- 事件经 `Channel<Envelope>` 推送（seq 单调、去重 / 乱序缓冲在前端 reducer），审批经 `confirm.request` 下行、`agent_confirm` 回包。
- 轮末 `TurnResult` 返回用于前端收口（usage、planEntered、toolsUnsupported 等）。

### 4.2 系统提示词与缓存锚点

- `prompt.rs` 把系统提示词拆为三段：**稳定段**（身份 / 环境 / 工作方式 / 交付契约 / 技能清单 / MCP / 子代理类型）、**动态段**（知识库范围与作答纪律 / 执行指令 / 计划模式 / 记忆）、**后置 user 附件**（日期、任务清单、运行中后台任务与子代理）。
- 历史投影：Anthropic 发送双 system 块（稳定 + 动态）并打 `ephemeral` 缓存断点，消息末尾再加滚动断点（单请求最多 3 个断点）；OpenAI 兼容拼成「稳定 → 动态 → 摘要」单条字符串，靠稳定前缀自然命中缓存。
- 动态注入统一放在本轮 user 消息之后的 `<system-reminder>` 附件里，下一轮历史在此截断，不破坏更早的稳定前缀。

### 4.3 错误重试与流中断恢复

- 可重试：HTTP 408 / 429 / 529 / 5xx、传输层超时 / 连接 / 断流、流内限流 / 过载 / 服务端 / 超时 marker；不可重试：401 / 403、400 / 422、上下文超窗（交给 reactive 压缩）、TLS、内容策略与未知错误。
- 默认 10 次重试、2s 基础 ×2 退避、60s 封顶、equal jitter；`Retry-After` 优先（≤5min）；`x-should-retry:false` 只抑制等待。
- 失败步不写入历史，整步重放；已流出的部分正文 / 思考由 `answer.reset` 丢弃，过程流生成 `retry` 步骤（连续重试聚合为「已自动重试 N 次」）。SSE 空闲 600s + 30s/次；缺少 `[DONE]` / `finish_reason` / `message_stop` 视为提前结束并重试。

### 4.4 工具调度

- 注册表为每个工具声明风险（Low / Medium / High）与并发性（Parallel / Serial）。
- 同一批 tool call 线性分组：连续只读并行工具成组、组内 `join_all` 并发、组间串行；单只读调用降级串行、满 10 项分波、未知工具作为屏障；结果按模型调用顺序回填。
- 并行组执行前统一建卡 / 计划闸门 / 审批；步骤 payload 带 `parallel / batchId / batchSize`，时间线显示「并行」徽标与墙钟耗时。
- `run_command`（无论是否只读）、写文件、控制类、`load_skill` 始终串行。

### 4.5 上下文压缩

- **阈值**为扣减式：`窗口 − min(maxOutput, max(min(25%窗口, 21K), 8%窗口)) − buffer(6.5%窗口，1K~13K)`，下限为窗口 50%。前端与后端同公式；窗口 / maxOutput 未配置时分别按 128K / 64K 兜底。
- **microcompact（轮内）**：每个模型步前检查 token 压力；按「assistant(tool_calls) + 其全部 tool result」分组保留最近 3 组，更早组替换为占位行（保留 `tool_call_id`）；节省 <256 tokens 放弃；过程流出现 `compact` 步骤。
- **reactive（超窗恢复）**：超窗错误 → 先 microcompact → 不够则辅助模型摘要早前历史（保留开头 System 前缀 + 最近 2 组）→ 重试本步；每模型步限 1 次、每轮摘要限 2 次。
- **跨轮 auto 压缩**：前端在发送预检与轮末按阈值触发模型摘要；保留轮从最新往回累加至窗口 50% 预算（至少 1 轮、最多 3 轮）；失败回退确定性抽取（`compaction.source = model | fallback`）永不阻断；压缩后仍超阈值给「压缩已到极限」提示。
- **熔断**：距上次压缩 <2 轮再触阈值计一次快速回填，连续 3 次停止自动压缩并提示；手动 `/compact` 成功重置计数（按会话隔离）。
- 压缩展示为消息块级分隔线（展开看摘要与压缩请求用量）；轮内压缩从过程步骤提升为常显。

### 4.6 循环守卫与 token 预算

- 同批重复调用签名 = 工具名 + 规范化入参（对象键递归排序），同一模型步内累计：第 5 次起拦截不执行，回 `<tool_use_error>` 要求换路径；第 2–4 次且为只读并行工具、首个结果已结算、中间无写 / 命令穿插时合并（只回指首个 `tool_call_id`）；控制类与轮询类（`task_output` / `task_stop` / `wait_sessions` / `list_sessions` / `kb_list`）豁免。
- 拦截 / 合并在建卡与审批之前判定，步骤带「重复拦截 / 重复合并」徽标。
- 跨步连续相同调用只在刚好第 3 次提醒一次。
- 轮内 token 预算 `2,000,000`（累计 input + output）：每次请求前在历史末尾维护唯一一条 `<total_tokens>` 提示，剩余 ≤20% 追加「优先收尾」；端点不报 usage 时估算。

### 4.7 权限模式、计划模式与审批

- 三档权限：`confirm`（中 / 高风险逐次询问）、`auto`（仅高风险询问）、`full`（全放行）；计划模式是独立闸门（只读探索 + 计划审批），不受权限模式影响。
- 危险命令（递归删除 / 提权 / 下载即执行 / 系统级安装 / 破坏性 git / 注册表服务改动 / 关机重启）在 confirm 与 auto 都询问；只读命令在计划模式可用。
- **项目级 allow 规则**（设置 → 扩展管理 → 权限）：审批卡「始终允许（本项目）」写入 kv `fangcun-permission-rules`；匹配支持命令稳定前缀 `git status:*`、路径前缀 `src/*`、`web_fetch` 的 `domain:<host>`、MCP 整个工具；判定链为「危险命令强制询问 → 项目 allow → 逐次询问」；危险命令不生成规则、也不会被规则放行。无项目会话不提供持久化。
- 审批卡还承载计划审批（`exit_plan_mode` 的计划正文）与结构化问答（`ask_user_question`，回包 `answers`）。

### 4.8 执行指令

`/` 指令在输入框解析为 command ref，后端轮首读最后一条 user 消息的 refs，把「# 当前执行指令」段注入系统提示词（只影响当前轮）。

| 指令 | 行为要点 |
| --- | --- |
| `/review [范围]` | 只读审查；默认看未提交改动；按「严重级别｜文件:行号｜问题｜修复建议」输出，不修改文件 |
| `/fix [问题]` | 复现 / 确认根因 → 最小修复 → 运行相关验证；信息不足才询问 |
| `/test [目标]` | 读现有测试框架与风格 → 覆盖正常 / 边界 / 错误 / 回归 → 运行并如实报告 |
| `/refactor [目标]` | 先建行为基线 → 小步重构（不混功能变更）→ 跑基线验证 |
| `/doc [目标]` | 只写代码可证实的行为：用途 / 用法 / 参数 / 边界 / 示例，写入 docs 并引用路径 |
| `/summary [材料]` | 结论 → ≤7 条要点 → 决策 / 待办 → 未决问题，不补充材料外事实 |
| `/polish [文本]` | 保事实 / 数字 / 链接 / 结构，优化表达，默认只输出润色后正文 |
| `/commit [补充]` | 查看 git status / diff → 只暂存相关文件 → Conventional Commits 中文信息 → `git commit`（不 push） |
| `/run <命令>` | 直接 `run_command` 执行并保留 stdout / stderr / 退出码；未给命令先询问 |
| `/goal <目标>` | 复述可验收目标 → `todo_write` 清单（≤7 项）→ 写完成标准并推进 |
| `/workflow <任务>` | 拆有序步骤 → `todo_write` → 逐步执行与验证；不启动子代理 / 动态工作流 |
| `/compact` | 前端本地压缩历史（模型摘要），可与剩余文本组合发送 |

参数取第一个指令 token 之后的文本（剔除其它指令 token）；多指令按 ref 顺序全部渲染并共享参数。模板只补充工作方式，不覆盖安全 / 审批 / 计划模式 / 交付契约；指令不能绕过权限规则。新增 / 删除指令需同步 `lib/composer-context.ts`、`agent/commands.rs` 与本文档表格（模板必须含 `{args}` 占位，单测守护）。

### 4.9 子代理

- `agent` 工具启动独立子循环（独立历史 / 工具面 / 权限收敛），**总在后台**；父轮几秒内结束，报告经 `<task-notification>` 注入父会话下一轮（model-only），前端防抖发起汇总续轮。
- 子代理不能唤起子代理；`enter_plan_mode` / `exit_plan_mode` 不进子代理面；explore 类型只读白名单；权限模式继承父会话，审批透传到父会话并标注 `origin`。
- **类型**：内置 `general-purpose`（全部可委派工具）与 `explore`（只读白名单），另有设置中创建的自定义子代理（名称 / 描述 / 颜色 / 工具白名单 / 系统提示词 / 专属模型）。自定义系统提示词以「# 角色说明」段注入子代理提示词；工具面 = 白名单 ∩ registry − 递归 / 计划 / 会话控制，explore 再收缩为只读白名单。自定义类型缺省继承会话工具面（省略 `tools` = 默认所有权限）。
- 续接三态：Running → steer 进当前轮；Parked → 下一轮；终态 → 带历史后台恢复。parked 表示子代理启动的后台命令仍在运行，轮末发中间报告与通知，任务完成后自动 resume。
- 呈现：会话内单行摘要（类型 + 描述 + 状态 + 耗时，类型带身份色，失败在行下补原因），点击打开该子代理的独立会话页签（委派任务、过程、逐轮报告、续接输入、停止）；消息区底部浮动胶囊显示活跃中子代理，全部结束即消失；完成 / parked 在摘要行下提供默认收起的「子代理结果」折叠块。
- 类型专属模型：设置 → 扩展管理 → 子代理按类型 / 自定义子代理配置模型与思考档位（自定义规则按稳定 id 索引，重命名不丢），缺省跟随会话；解析失败不静默回退（工具错误告知配置失效）。
- 侧栏「工作中」：running / parked 的子代理也算会话运行中，呼吸点持续到子代理结束。

### 4.10 后台命令与后台任务

- `run_command` 显式 `run_in_background=true`（默认前台，超时 120s / 上限 600s）；后台进程跨轮存活，无超时，输出保留每任务 256 KiB 尾部环形缓冲。
- `task_output` 读取尾部（`block` 默认 true、`timeout_ms` 默认 30s / 上限 600s，用户停止本轮立即中断）；`task_stop` 结束进程树（最多等 6s）。
- 上限：每会话运行 4 / 全局 8；终态任务每会话保留 10 / 全局 50。任务 ID `bg-<pid>-<seq>`，不跨应用重启。
- 终态生成 `<task-notification>`，下一轮以 model-only user 消息注入（明确「不是用户授权」）；系统提示词轮首列出本会话运行中任务。
- 会话删除 / 应用退出结束进程树；关窗隐藏到托盘不触发退出，后台任务继续。

### 4.11 会话控制工具面

- 默认关闭，设置 → 扩展管理 → 会话控制开启（kv `fangcun-session-control`）。
- 三件工具：`list_sessions`（标题子串过滤、`updatedAt` 倒序、分页，默认 50 / 上限 200）、`send_to_session`（异步回执 `accepted/queued` + operation，目标忙或全局 3 并发满时每目标最多排队 8 条）、`wait_sessions`（按 operation 等待 `any` / `all`，默认 30s / 上限 300s，完成快照附目标最后回复）。
- 会话权威在前端：Rust 发 `session-control-request` 事件，渲染层执行并 `session_control_reply` 回包；目标轮次固定 `confirm` + 非计划模式 + 无人值守跳过审批，跨会话消息在目标气泡显示「来自会话「X」」。
- `self_wait` 双重硬拒绝；子代理不注入三件；计划模式只放行读取类；operation 仅内存保留（重启后 wait 返回 `unknown`）。

### 4.12 记忆注入

- 记忆条目按 `projectId` 过滤注入动态 system 段「# 记忆」：全局条目处处可见，项目条目只在对应项目会话可见。
- 段内声明「记忆是背景参考、与本轮要求冲突以本轮为准、引用其中文件 / 命令前先核实」；自动提取可随时新增，因此不写稳定段（避免破坏缓存前缀）。子代理不注入、不注册 `remember`。
- 数据模型与三路来源（手动 / 模型 `remember` / 辅模型自动提取）见 §7.7。

### 4.13 交付文件契约与产出登记

- 文本交付物必须走 `write_file`；禁止用 shell 重定向伪造交付；只有写入成功才能声称已生成，未写入要明确说「尚未生成文件」。
- 确需脚本生成的二进制 / 矢量交付物（PNG / PDF / SVG / 图表）允许 `run_command`，但必须在最终回答中用行内代码或 Markdown 链接引用工作区相对路径；轮末 `agent/produced.rs` 据此登记产出并补 `file_write` 步骤。
- 回答声明与真实写入不一致时，前端在消息下方给出「声称已生成但未写入」警告。

---

## 5. 工具面

### 5.1 门控规则

工具面按运行条件动态装配：无工作区（且无附件）不注册文件 / 命令工具；知识库关闭不注册 `kb_list / kb_search`；未启用技能不注册 `load_skill`；联网总开关关闭不注册 `web_fetch / web_search / browser_snapshot`；子代理关闭不注册 `agent / send_to_subagent`；会话控制默认关闭；记忆关闭不注册 `remember`；子代理内部强制剔除 `agent / send_to_subagent / 计划工具 / 会话控制三件`。自定义子代理再按设置的工具白名单求交（`null` = 默认所有权限）；explore 固定只读白名单。MCP 工具按已启用服务器动态并入，命名空间 `mcp__<serverId>__<tool>`（不在自定义工具候选中单独勾选）。

### 5.2 工具清单

| 工具 | 作用 | 风险 | 并发 |
| --- | --- | --- | --- |
| `list_files` | 列出工作区文件（子目录 / 包含过滤） | 低 | 并行 |
| `glob` | 按 glob 模式查找文件（mtime 降序，上限 100） | 低 | 并行 |
| `grep` | 正则搜索内容（ripgrep 引擎，30s 软截止） | 低 | 并行 |
| `read_file` | 读工作区 / 附件 / 技能文件（文本、文档提取、图片视觉转写，单次 25k tokens 截断） | 低 | 并行 |
| `write_file` | 新建 / 覆盖文件（原子写、换行保真、2MB 上限） | 中 | 串行 |
| `edit_file` | 精确字符串替换（唯一性校验、行号前缀降级匹配） | 中 | 串行 |
| `run_command` | 执行命令（前台 120s / 上限 600s，或显式后台） | 分级：只读低 / 普通中 / 危险高 | 串行 |
| `task_output` | 读取后台任务输出（可 block 等待） | 低 | 并行 |
| `task_stop` | 停止后台任务进程树 | 低 | 并行 |
| `kb_list` | 查看可用知识库 | 低 | 并行 |
| `kb_search` | 知识库检索（全文 + 向量融合） | 低 | 并行 |
| `load_skill` | 装载技能全文与技能目录 | 低 | 串行 |
| `todo_write` / `todo_read` | 更新 / 读取任务清单 | 低 | 串行 |
| `enter_plan_mode` / `exit_plan_mode` | 进入计划模式 / 提交计划审批 | 低 | 串行 |
| `ask_user_question` | 结构化提问（1–4 题） | 低 | 串行 |
| `agent` | 启动后台子代理 | 低 | 并行 |
| `send_to_subagent` | 续接子代理（Running / Parked / 终态） | 低 | 串行 |
| `list_sessions` | 列出会话（标题过滤、分页） | 低 | 并行 |
| `send_to_session` | 向其他会话异步投递消息 | 中 | 串行 |
| `wait_sessions` | 等待会话操作完成（any / all） | 低 | 并行 |
| `remember` | 写入记忆条目 | 中 | 串行 |
| `web_fetch` | 抓取网页转 Markdown | 中 | 并行 |
| `web_search` | 多引擎聚合搜索（内置 + 自定义） | 低 | 并行 |
| `browser_snapshot` | 浏览器面板截图识别 / 渲染文本 | 中 | 串行 |
| `mcp__*` | MCP 外部工具（按 `readOnlyHint` 定风险） | 低 / 中 | 只读并行 |

### 5.3 文件与搜索工具

- 路径一律为工作区根内相对路径（`..` / 绝对路径拒绝 + canonicalize 包含校验）；`read_file` 也可读附件库与已装载技能的只读别名。
- `write_file`：父目录自动创建且创建后仍在根内；同目录临时文件 + rename 原子替换；既有 CRLF 文件统一到 CRLF。
- `edit_file`：`replace_all=false` 时要求唯一命中（多命中报「找到 N 处」、零命中报可操作错误）；匹配降级支持剥离 `cat -n` 行号前缀；CRLF 在 LF 归一化视图匹配后还原。
- 写入结果返回 `path / created / size / lineDelta / lines / patch`，行级 diff 供过程卡展示。
- `grep` 使用 ripgrep 引擎 crate 族（不依赖外部 `rg`），支持文件列表 / 内容 / 计数三种输出模式；`glob` 不含 `/` 的模式按文件名匹配任意层级。
- 无项目但带附件时，`read_file / grep` 仍可用（附件库作为只读附加根）。

### 5.4 命令执行

- Windows 用 PowerShell `-EncodedCommand`（UTF-16LE base64，免引号转义）+ 强制 UTF-8 输出；类 Unix 用 `bash -lc`。
- cwd 限定工作区根（无项目会话默认 scratch），审批卡展示实际工作目录；shell 内 `cd` 不受根约束。
- 输出采集上限 1MB，清洗 ANSI 后保留头 24KB + 尾 6KB；超时结束进程树（Windows `taskkill /T /F`，Unix 进程组）。
- 三级风险分类器带正反用例单测：只读（无复合结构且首 token 与管道各段都在白名单，git 仅 status / log / diff 等）不询问且计划模式可用；危险（递归删除 / 提权 / 下载即执行 / 系统级安装 / 破坏性 git / 注册表服务改动 / 关机重启）confirm 与 auto 都询问；其余普通副作用 confirm 档询问。
- 终端面板（用户手输命令）不走智能体审批，也不做命令级沙箱。

### 5.5 联网工具

- **总开关**：kv `fangcun-web-tools` v2（`{version, enabled, engines}`，默认关闭），统管抓取与搜索；后端轮首读取，改动下一轮生效；执行入口二次校验。引擎开关 map 对自定义引擎 id 同样生效。
- **引擎可维护（增删改查）**：kv `fangcun-web-engine-store` v1（`{version, deleted, overrides, custom}`，前端设置页写、后端轮首现读，与 MCP 配置同构）。运行时目录 = 出厂表（`BUILTIN_DEFS`，20 引擎）→ 剔除 `deleted`（内置物理删除，恢复唯一途径是前端「恢复出厂」）→ 叠加 `overrides`（内置编辑补丁，字段级、未覆盖字段继续随出厂表升级）→ 追加 `custom`（自定义引擎，id 强制 `custom-` 前缀、上限 20、解析固定全页锚点兜底 + GET 抓取、不支持 `time` 参数）。新增 / 编辑校验与后端 `validate_engine_url` 同口径：https、恰好一个 `{q}` 且在查询串、无凭据、host 非字面 IP / localhost、长度 ≤2000；同名引擎在前端保存时拦截。恢复出厂 = 清空该存储并把逐项开关重置为目录默认（联网总开关保留）。
- **`web_fetch`**：URL ≤2000、仅 http/https 且 HTTP 升级 HTTPS；拒绝凭据、localhost / `*.local` / 单标签主机、非公网字面 IP（含 IPv4-mapped / NAT64 变体）；手动重定向 ≤10 跳且只自动跟随「无凭据 + https + 公网 + host 仅差 www. + 端口一致」；60s 超时、10MiB 流式上限；text-like MIME 门 + `encoding_rs` 按 charset 解码；HTML→Markdown 手写管道；15 分钟 URL 缓存（50MB）；输出 20KB 钳制。
- **`web_search`**：引擎目录 = 出厂 20 引擎（16 通用：国内 7 必应中国 / 必应国际 / 百度 / 360 / 搜狗 / 微信 / 神马；国际 9 DuckDuckGo / Google / Google 香港 / Ecosia / Yahoo / Startpage / Brave / Qwant / WolframAlpha；4 垂直：GitHub / 知乎 / 百度学术 / Google 学术，默认关闭）+ 用户维护（见上）。`query` 必填，`engines` 1–4，`time` h/d/w/m/y，`limit` 1–10（默认 8）；默认组合 `bing-cn + baidu + duckduckgo` 按开关顺延（内置删除后自动跳过，自定义引擎按目录顺序兜底）；单引擎 12s 超时、组内并发 3；解析支持 Bing / H3 系 / DDG / Google / 微信 / GitHub + 全页锚点兜底，中转还原、噪声过滤、URL 规范化后跨引擎去重（多源命中优先，最多 30 条）；5 分钟 / 5MB 缓存；请求 host / path 取目录静态基础地址，查询词只经参数编码；白名单 = 出厂静态域名 ∪ 当前目录全部引擎 host（用户显式添加 / 编辑即授权，执行前全量刷新；锁中毒按拒绝处理），重定向只允许白名单域名 https（≤5 跳）；结果 URL 只展示、不抓取。
- **`browser_snapshot`**：通过原生子 WebView 打开公网页面；视觉模型走 CDP 截图 + 视觉转写，文本模型走 CDP `Runtime.evaluate` 读取渲染文本，失败回退 `web_fetch`。只读、无点击 / 输入 / 登录；详见 §8.6。

### 5.6 知识库与技能工具

- `kb_list` 返回可用知识库与文档规模；`kb_search` 走与设置页「检索调试」面板相同的五阶段编排（见 §6.4），注入以分段为单位，召回预算有下限保护与输出预留上限钳制；零命中区分「未命中」与「预算不足全部裁减」。
- `load_skill` 返回 SKILL.md 全文（16k 上限）+ 技能目录绝对路径 + 只读附件别名 `<id>/<相对路径>`；模型可 `run_command` 跑 `scripts/`、`read_file` 读 `references/`。过程流只显示摘要（名称 / 字数 / 目录），不把技能全文塞进时间线。

### 5.7 控制类工具

- `todo_write` / `todo_read`：任务清单全量替换 / 读取，清单随轮次跨轮延续并注入后置附件。
- `enter_plan_mode` / `exit_plan_mode`：计划模式只读探索 → 提交实施计划卡等待批准；计划模式与权限模式相互独立。
- `ask_user_question`：复用审批通道做结构化问答（1–4 题、2–4 选项、可多选，界面自动附加自由输入）。

### 5.8 结果呈现

- 所有工具结果一次送达（不做逐字动画）；串行步骤耗时按工具执行实测，不含审批等待与呈现。
- 长结果钳制：联网 20KB、grep / read_file 单次 25k tokens、MCP 20K 字符、命令输出头 24KB + 尾 6KB。
- 步骤类型覆盖 thinking / plan / tool_call / skill / command / file_read / file_write / verify / summary / compact / retry / steer / background / subagent，前端按类型聚合与折叠。

---

## 6. 知识库与文档

### 6.1 摄入管线

- `kb_import` 选中文件后立即插入 `processing` 文档节点（卡片即刻出现），每个文档独立跑六步：**prepare → extract → chunk → index → embed → finish**；失败不阻断其他文档。
- 每步状态经 Channel 逐帧推送，同时经 `StepSink` 双写 `doc_process_runs`（一轮一行，步骤明细存 data JSON）；running 中间进度只刷内存，finish / failed 收口整轮；每文档保留最近 20 轮，启动清扫遗留 running。
- `kb_reprocess(docId, fromStep)` 支持手动重处理与节点重跑：`extract` 复用已保存副本、`chunk` 复用 `doc_texts` 提取文本、`index / embed` 复用已落库分段；同一文档处理中拒绝再次触发。
- 支持格式：md / txt / html / docx / xlsx / pptx / pdf / 图片（png / jpg / jpeg / gif / webp / bmp，≤8MB）。旧版 .doc / .ppt 提示另存为新格式。
- **内嵌图片抽取**（extract 步骤内）：docx（rels + `word/media`，`a:blip` / `v:imagedata`）、pptx（slide rels + `p:pic`，key 带页序）、xlsx（sheet→drawing 锚点映射，失败附录兜底）、有文本层 PDF（`get_page_images`：JPEG 直存，Flate RGB/Gray 8bpc 转 PNG，JPX/CCITT/JBIG2/CMYK 跳过并标注）、md/html（本地相对路径图片，远程 / data URI 保留原样；未下载数量在解析结果页提示，抽取跳过原因按类汇总进 extract 步骤 detail）。抽取在 `spawn_blocking` 中流式落盘到 `data/docs/<doc_id>/images/`（SHA-256 去重，`img-<hash16>.<ext>`），写入 `doc_images`（status 0 未解读 / 1 成功 / 2 失败）；正文插入 `![图 N](kbimg:<docId>/<imageId>)` 占位符。抽取完成后按文档模型配置解读内嵌图片（见 §6.2）：占位符后紧邻「图片解读：…」写入正文与 `doc_images.text`，单图 ≤1200 字、每文档总预算 12000 字；按 `(doc_id, sha256, prompt_version)` 继承缓存，重处理不重复调用；单图失败只在该图块标注，不阻断文档。每文档上限 / 最小边长由「文档模型」配置（`imageEnabled / imageMaxPerDoc / imageMinSide`，默认开 / 40 / 120）；重处理按 `(doc_id, sha256)` 继承行、旧图 stale 清理；md/html 重处理副本目录缺兄弟图时按 `source_key` 复用。EMF/WMF/TIFF 经 Windows GDI+ 转 PNG（失败跳过并标注）。关闭 `imageEnabled` 不抽取内嵌图片（扫描 PDF / 纯图片整页转写不受影响），并按空集合 stale 清理旧 `doc_images` 行与 `images/` 文件，位置 token 静默剥离。
- 落库：`doc_nodes`（文档节点）、`doc_texts`（提取文本缓存）、`doc_segments`（父分段，上下文卡相关列：`context_text / context_hash / context_prompt_version / context_status / context_attempts / context_tokens / context_reused`，索引对齐列：`fts_card_hash / index_dirty`）、`doc_chunks`（子切片）、`doc_vectors`（向量 BLOB）、`doc_images`（内嵌图片资源：哈希 / 尺寸 / 页位 / 解读状态）、`doc_process_runs`（处理记录）。`write_doc_segments` 幂等替换（先清旧数据再写入，按受影响模型重建向量索引；删除前按 `context_hash` 收走旧卡，输入未变的分段跨处理版本直接继承卡片，正文 / 章节路径 / 文档名变化的分段自动失效重新生成）。

### 6.2 视觉转写（OCR / VLM）

- 图片、无文本层扫描 PDF 与文档内嵌图片走视觉转写：VLM / OCR 各自独立校验可用性（设置 → 模型 → 文档模型配置 `vlmModelId / ocrModelId`）；只配一个也能工作，双配时先 OCR、把 OCR 文本作为参考注入 VLM 提示词校正（以图片为准），VLM 失败回退 OCR 文本、OCR 失败则 VLM 单独跑；未配置或模型停用时给出具体中文原因，不阻断其他文档。
- 内嵌图片解读（extract 步骤内、抽取落盘之后）：逐图串行（进度「图片解读 · i/n」），VLM 输出即正文「图片解读：…」；单图 ≤1200 字、每文档 ≤12000 字，超出预算的图片仍落盘但不再写入解读（新图也不再调用模型）并在首张旁标注；`doc_images` 记录 status / engine / prompt_version / ocr_text / vlm_text / text / error / tokens，按 hash + 提示词版本继承缓存，status=2 重处理时重试，成功清零失败计数。
- 扫描 PDF / 独立图片的整页转写同样支持双配 OCR→VLM；页图 / 原图落盘与占位符逻辑不变，页级失败保留页内说明，全部页失败仍按原逻辑判失败；命中 `doc_images` 缓存（同 hash + 提示词版本）时不再调用模型。
- 扫描 PDF 用 lopdf 逐页取最大 DCTDecode 整页图（≥300×300 过滤图标印章，上限 30 页），串行转写并汇总为 `## 第 N 页` Markdown；失败页留占位。
- 图片 ≤8MB 直接转写（chat-completions `image_url` 与 anthropic-messages `image.source` 双协议非流式，180s 超时）。
- 转写产物同时落盘：扫描页图 / 独立图片原图登记到 `images/<image_id>` 并在正文挂 `kbimg:` 占位符（页图占位符在 `## 第 N 页` 页末、独立图片在正文开头），供会话渲染回显原图。
- 进度经 extract 步骤 detail「视觉转写 · 第 i/n 页」/「图片解读 · i/n」推进；extract 收口时并入最近一次图片抽取 / 解读统计（处理记录可回看）；OCR_PROMPT 要求管道表输出，转写文本同样享受表格语义保护。

### 6.3 切片策略

- **父子两级**：`chunk_text` 产出 `SegmentChunk { content（分段全文，注入单元）, children（检索单元） }`；parent_max 装箱得分段，child_max 在段内装箱得子切片（带 `segment_id`）；旧数据 `segment_id` 为 NULL 时注入回退子切片自身。
- **标题**：有章节标题时用父链路径（如「范围与边界 · 覆盖范围」），续段加「（续 N）」且不叠加；无标题兜底段从正文首个实义行提炼短标题（24 字）。分段标题原文优先、提炼兜底。
- **表格**：`split_table_block` 按行组拆独立装箱单元，每单元重复表头（多级表头整体重复），单行超限整行原子；`split_long_paragraph` 增加数字守卫（`3.14` / `1,234` 不被切开）与表格行边界切分。
- **列表**：`split_list_block` 按列表项装箱，不在项中间切开。
- **图片块**：`![alt](kbimg:...)` 占位符与紧邻「图片解读：…」整块原子——不参与表格 / 列表拆分，`split_long_paragraph` 也不按句切分；允许超出 `child_max`（原子性优先），由单图 1200 字上限约束最大尺寸。
- 切片 / 分段在设置页可逐项启停，停用级联退出召回；启停采用 diff 回写（`kb_save_config`）。

### 6.4 索引与检索

- **全文索引**（Tantivy）：CJK 双元分词（连续汉字 bigram + 拉丁整词小写化，数字 / 字母字面整词保留；拉丁 / 数字词遇 CJK 显式断开——「2024服务器维保合同」不再被吞成单个整词）；字段加权 `标题^3 / 文档名^3 / 上下文卡^2 / 内容^1 / 文件夹路径^0.8`；索引版本（v4）升级自动按库内启用切片重建。`folder_path` 仅在全局开关打开时写入（默认关），关闭时字段为空、口径与 v3 等价。
- **查询递进**：查询词先剥疑问 / 口语功能词再分词（AND / OR / 区分词与短语通道、红线覆盖率同一口径）；① AND 全词作为候选池起点（命中后仍并入短语与区分词结果，不命中即返回的旧行为已移除）；② 展开 4→2 个 bigram 的连续子短语，短语覆盖标题 + 文档名 + 文件夹路径 + 内容；③ AND 池不足 topK 时剔除文档频率 ≥30% 的高频词，按区分词命中数优先、加权 BM25 次之（全被剔时 OR 全词兜底）；④ 短语命中置顶、词法候选跟随。
- **相关性红线**：候选须满足任一信号才保留——有效查询词覆盖率 ≥ 策略覆盖率门槛（缺省 25%；haystack = 文档名 + 分段标题 + 正文）、标题整串短语命中、文档名整串短语命中（「XX 报告说了什么」）、文件夹路径整串短语命中（「XX 文件夹里的制度」；开关关闭时无此信号）、原向量精确余弦 ≥ 按口径分档的门槛（旧口径 / 卡片口径缺省均 0.50；`embed_card_hash` 非空走卡片档）。全库零候选时明确告知「知识库中没有找到相关信息」；整库最高覆盖率 ≥ 收敛触发线时剔除覆盖率不足其比例（缺省 50%×50%）的弱命中（标题 / 文档名 / 文件夹短语与语义达标信号豁免）。文档名 / 文件夹短语默认只放行不加排序分；检索调试面板的「元数据短语加成」实验开关（kv `fangcun-kb-retrieval` 的 `metadataPhraseBonus`，默认关）打开后按 `0.006`（预重排）/ `0.08`（重排后）叠加小幅加成，只改排序、不改红线。卡片是模型生成物，不进红线 haystack（`cardCoverage` / `cardPhraseHit` 仅作诊断统计）。
- **阈值可配（阶段 2.3）**：召回策略可选覆盖 `coverageFloor` / `vectorFloor`（旧口径）/ `vectorFloorCard`（卡片口径），缺省 = 后端代码常量，越界 clamp；策略弹窗展示并可逐项调整，列表徽章标出自定义项。`on` 口径与 `embed_card_hash` 缺失的旧向量分别走各自余弦门槛，便于按实测数据分档标定。
- **检索诊断**：`kb_search` 入参 `diagnose=true` 时随结果返回 `diagnosis`——各库保留 / 被剔除候选的覆盖率、标题 / 文档名 / 文件夹短语、卡片覆盖率与卡片短语、精确余弦与向量口径、融合分、命中分片序号与终态原因（红线 / 范围收敛 / topK 与 topN 数量截断 / 预算 / 跨库重复分段），并回带有效查询词、意图片段与本库实际阈值；关闭诊断时零开销、结果不含该字段。设置 → 知识大脑 → 检索调试面板用它逐候选查看信号与剔除原因（阈值标定与灰度验收），候选行可直接「在切片中定位」。回答下方的证据来源卡同样展示命中分片位置（`分片 #N · 段 M`，旧会话消息缺序号时不显示），行尾「定位」按钮经定位信号打开知识文档抽屉的切片管理页签，选中并高亮命中分片；抽屉关闭 / 离开设置页即清除请求。
- **批量诊断与阈值扫描（阶段 2.2）**：检索调试面板「批量」模式按行解析「标签 | query」（负例标签以 `-` / `负例` / `neg` 开头），逐条串行检索并可导出 JSON（含每例诊断候选与导出时阈值）。后端 `cargo test threshold_sweep_from_export -- --ignored --nocapture`（`KB_DIAG_EXPORT=<文件>`）重放「覆盖率门槛 × 余弦门槛 × 向量口径」网格，输出正例保留率 / 负例误注率、按口径推荐值，以及「仅卡片短语命中却被红线剔除」的 X3 决策统计；报告同时写入 `<导出名>.sweep.json`。
- **文件夹路径语义（阶段 2.4，可选 / 实验性）**：全局开关 kv `fangcun-kb-retrieval`（`folderPathEnabled`，默认关；同键的 `metadataPhraseBonus` 是元数据短语加成开关，见相关性红线），写入口 `kb_retrieval_configure`；`folderPathEnabled` 切换立即重建全文索引（`metadataPhraseBonus` 只改排序、不重建）。开启后 `folder_path` 低权重参与召回与短语放行；文档 / 文件夹移动或改名会按前后路径 diff 刷新受影响文档的 FTS 条目（不改嵌入与卡片）。根目录文档路径为空，不产生任何信号。
- **向量检索**：SQLite BLOB 为事实源，MonaVec（Cosine + 4bit 量化）只做候选召回，排序与得分改用原始向量精确余弦；MonaVec 不支持删除，变更后按模型重建。
- **融合与重排**：全文 + 向量加权 RRF（k=60，向量 0.7 / 词法 0.3；查询含数字字面时 0.6 / 0.4）→ 可选 Reranker（`/rerank`，失败回退）→「0.7 × 归一召回分 + 0.3 × 重排分」混合（标题整串命中 +0.15；实验开关打开时文档名 / 文件夹短语再 +0.08）→ 候选装配为所属分段全文 → 跨库按 `segmentId ?? chunkId` 去重（重复分段以更高分者代表，诊断记为「重复分段」）→ 按预算装载。重排送审文本在卡片可用时升级为「文档名 + 标题 + 上下文卡 + 正文」。
- 未配置 Embedding 模型时全文通道照常工作，向量通道静默降级。
- **图片渲染（阶段 4）**：`doc_segments` / `doc_chunks` 原始 Markdown 保留 `![alt](kbimg:<docId>/<imageId>)`，索引 / 向量 / 上下文卡 / 重排只清洗 URL、保留 alt 与图片解读。检索命中的分段若含图片，证据来源卡展示最多 3 张缩略图（行尾「还有 N 张」，加载失败显示占位；旧会话消息无结构化清单时回退解析分段正文）。分段预览、设置页解析结果 / 切片预览与助手正文里的 `kbimg:` 经 `doc_image_raw` 取原始字节转 blob 内联渲染；点击图片打开大图查看器（复用 `ImagePanel`，适应窗口 / 1:1，Esc 关闭）。文档或图片文件缺失时显示「图片无法预览」，不阻塞阅读。用户消息气泡仍不渲染 Markdown。

### 6.5 上下文卡（Context Card）

- **是什么**：为每个分段生成「来源 + 主题 + 关键实体 + 指代消歧 + 适用范围」的摘要卡（≤400 字），与分段绑定后参与全文索引 / 向量嵌入 / 重排，解决切片脱离文档语义、文档名不参与召回的问题。卡片只作检索信号，不进入答案注入正文。
- **生成**：文档模型 `llmModelId` 指向的「内容整理模型」（category 为 llm 或 vlm，与模型设置弹窗口径一致）离线生成，复用辅助请求通道（思考关闭、单段 90s 超时）；模型未选 / 已删除 / 已停用 / 类别不符时统计回显 `modelIssue`（unset / missing / disabled / unsupported），索引增强面板据此给出对应指引；同一文档的多个待生成分段默认合批为一次请求（单批上限 4 段，输出预算与超时按段数放大），按「【分段 S序号】」标签对齐输出 `{"cards":[...]}`，批量传输失败或漏卡自动回退逐段——标签缺失 / 重复一律不猜，绝不按数组位置兜底。输出 JSON 五字段拼接为卡片正文，解析失败回退裸文本。默认 **off** 不生成；`shadow` 只生成落库不参与检索（评估成本 / 质量）；`on` 参与检索。配置存 kv `fangcun-kb-contextual`（enabled / mode / useInEmbedding / useInKeywordIndex / useInRerank / maxChars / maxInputTokens / batchSize / useBatchGeneration / paused），唯一写入口是 `kb_context_configure`（校验 mode、clamp 数值、归一 enabled，并按文档比较写前后索引口径置脏）。
- **灰度**：全局模式 + 知识库覆盖（`KnowledgeBase.contextMode`，设置 → 知识库行内选择）；多库归属取最宽松者（off < shadow < on），未关联库的文档跟随全局。库覆盖 / 关联范围 / 文档移动只置脏受影响库中已有索引足迹的分段，其他库索引不变。
- **幂等与调度**：输入指纹 `context_hash = sha256(文档名 + 标题 + 正文 + 邻块标题 + prompt 版本)`；常驻补偿任务每 30s（或收到「立即补齐」唤醒信号）扫描待生成（未生成 / 失败重试 / 指纹失配）分段，文档按 `created_at` 倒序（新文档优先），单轮限量生成（按文档合批，`useBatchGeneration` 可关回逐段），失败置 `context_status=2`（`context_attempts` 持久化累计，上限 3 次，重启不清零），不阻塞处理主管线。`paused` 暂停生成与补齐并保留脏标记；「重试失败」清零失败计数重新入队。
- **观测**：`kb_context_stats` 返回配置回显、总数 / 已生成 / 待生成 / 失败 / 待补齐、累计 tokens 与缓存命中（重新处理继承卡；合批请求的 tokens 按各段输入估算权重分摊，余数归最后一段，SUM 等于请求总量；端点未回传 usage 时按输入 / 输出估算）、预计重嵌入子切片数、待重写 FTS 分段数，以及按库统计与「未关联知识库」桶；`kb_context_preview(mode)` 在切 on 前预演影响面；补偿任务每轮有产出时推送 `kb-context-progress` 轻量计数（设置页「索引增强」实时进度）。
- **索引侧**：索引只采用 hash 与当前输入一致的卡片——`context_status=1 ∧ context_hash == 当前指纹`（`kb::load_segment_cards` 统一重算，改名 / 重切 / prompt 升级后的旧卡自动退出索引），`doc_segments.fts_card_hash` / `doc_chunks.embed_card_hash` 记录索引当前携带的卡片。卡随子切片写入 FTS `context` 字段（`useInKeywordIndex` 门控）；嵌入文本为「文档名 + 章节路径 + 卡片 + 子切片正文」（`useInEmbedding` 门控），卡片缺失时回退旧口径「标题 + 正文」字节级不变，余弦门槛分布不漂移。文档名恒入 FTS `doc_name` 字段（不受配置约束）。
- **索引补齐**：卡片就绪（`on` 模式）、配置子开关翻转（`index_dirty` 置脏）、手动触发后，补偿任务的补齐阶段按文档把 FTS 与向量对齐到当前卡片与配置（每轮限量文档数、每模型攒成一次向量写入；无 Embedding 模型只补 FTS；失败保持脏下一轮重试）。文档的卡片未生成完不补齐，因此每文档只发生一次；`on→off / shadow` 切换同样经补齐把卡片移出索引。
- **生命周期**：重新处理时指纹未变的分段继承旧卡；改名刷新 FTS `doc_name` 并因指纹失配自动重刷卡（向量侧接受异步延迟），同时同步 `fts_card_hash`；切片启停走即时刷新并同步 hash；改名 / 移动 / 重处理 / 启停均不需要手工清理卡片。
- **评测**：`cargo test retrieval_eval_from_fixtures -- --ignored --nocapture` 读取 `src-tauri/eval/retrieval/`（语料 + ground truth），按分段粒度输出 Recall@1/3/5/10、Precision@5、MRR、失败率、负例误注率（相关性红线回归）；上下文卡收益评测 = 同一 ground truth 在 off / on 两种配置下各跑一轮对比。

### 6.6 文档管理与处理记录

- 设置 → 知识大脑：知识库（新建 / 编辑 / 关联文档 / 绑定召回策略 / 索引增强覆盖）、知识文档（文件树 / 导入 / 重处理 / 删除 / 切片管理 / 图片状态 / 预览 / 模型设置）、切片策略（分段 / 子片大小、重叠、标题处理、Embedding 模型）、召回策略（topK、重排模型、相关性阈值：覆盖率与按向量口径分档的余弦门槛）、索引增强（上下文卡模式与子开关、合批生成开关、回填进度与成本、暂停 / 重试失败 / 立即补齐、按库生效模式、高级参数）、检索调试（单条 / 批量诊断、候选信号与剔除原因、候选行「在切片中定位」、批量导出 JSON、文件夹路径检索与元数据短语加成实验开关）。
- 文档详情抽屉提供「原文档 / 解析结果」双视图：原件可内嵌渲染（PDF 走 WebView2 内置查看器、图片 dataUrl、HTML 沙箱、文本 pre），Office（docx / xlsx / pptx）用结构化版式渲染（块流 / 多 sheet 表格 / 分页幻灯片）；解析结果优先展示 `doc_texts` 入库正文（与检索命中同源）。
- 「图片」页签只读展示内嵌图片：数量与解读状态汇总（已解读 / 失败 / 未解读）、逐图缩略图 / 说明 / 页位 / 尺寸 / 估算 tokens / 采用的模型 / 失败原因（数据来自 `doc_images_list`）；历史文档需「重新处理 → 从解析开始」才会产生图片。设置页不接大图查看器，原图在会话与预览链路点击放大。
- 处理进度 / 处理记录弹窗：本轮实时步骤 + 历史轮次（起止时间、耗时、状态、说明），节点支持「从此步重跑」；错误原因逐轮留档。
- 规模约束：解析结果 blocks ≤4000、sheet ≤500×50、slides ≤200，超出标记 `meta.truncated`。
- 预览与摄入共享解析路径（`blocks → blocks_to_markdown` 喂 `chunk_text`）；7MB 级 PDF 的预览为 async + `spawn_blocking`，不占 Tauri 主线程，「原文档」按需加载解析结果。

### 6.7 PDF 结构化

- 按 pdf-extract 换页符 `\u{c}` 分页；多页 PDF 每页注入 `## {章节标签} · 第 N 页`（无新书签沿用上一节，标签截 20 字让页码留在标题尾段），单页不插页号。
- 书签用 lopdf 读 `/Outlines`（直接目标 / `/A /D` / 命名目标，深度 ≤8、≤200 条、环检测）；无换页符退化为单页，不猜测页边界。
- 扫描件（无文本层）继续走 §6.2 视觉转写。

### 6.8 文档模型

设置 → 模型 → 文档模型可分别配置：LLM（上下文卡生成，见 §6.5）、VLM（图片解读与整页转写）、OCR（逐字识别；与 VLM 双配时先 OCR 再交给 VLM 校正）、Embedding（切片向量化）、Reranker（召回重排）。模型删除或停用后，相关步骤给出明确原因；浏览器面板的视觉识别只认当前会话模型，不使用文档模型。

同一弹窗提供内嵌图片选项（存 kv `fangcun-doc-models`，与模型字段整段回写）：

- **解读内嵌图片**（`imageEnabled`，默认开）：关闭后不抽取文档内嵌图片；扫描 PDF / 纯图片文档的整页转写不受影响。已有图片与解读不会立即删除，重新处理（从解析开始）时按 stale 清理移除。
- **每文档图片上限**（`imageMaxPerDoc`，档位 20 / 40 / 80 / 120 / 200，默认 40）：超出上限的图片不抽取、不落盘。
- **最小边长**（`imageMinSide`，档位 64 / 120 / 200 / 300 px，默认 120）：小于该值的图标 / 装饰图跳过。

VLM 与 OCR 都配置时结合使用（OCR 文本作为 VLM 的参考）；只配置一个也能工作。

---

## 7. 扩展体系

### 7.1 供应商与模型

- 供应商字段：名称、类别（生成 / 嵌入 / 重排 / 视觉等）、Base URL、接口格式（OpenAI 兼容 / Anthropic messages）、API Key、启停。模型字段：模型 ID、类别、上下文窗口、最大输出、推理等级（`reasoningLevels`）、推理映射表达式（`reasoningMap`）及其逐档展开结果（`reasoningMaps`，派生字段）、启停。
- **初始状态为空**：不再有出厂预设供应商 / 模型；全新库启动后由用户在设置 → 模型自行接入。初始为空是有意设计（避免假配置误导）。
- 设置 → 模型的「添加 / 编辑模型」为设置内二级页面（面包屑返回供应商详情）：类别、智能配置、上下文 / 输出与折叠的高级配置（输入类型、模型能力、推理档位、映射表达式）在同一页展开，长表单底栏吸底；同步模型、供应商重命名 / 删除仍为弹窗。
- 「同步模型」调用真实 `GET /models` 拉取并分类，尽力解析端点返回的上下文 / 输出 / 输入模态并随模型入库；「智能配置」开关的「从端点识别」复用同一探测；「测试连接」做真实连通性测试；模型选择器只展示启用且属于生成类的模型，支持图片输入的模型带「视觉」徽章。
- 上下文 / 输出缺省口径：未配置时按 128K / 64K 生效（上下文环、自动压缩、请求 `max_tokens` 同一口径）；设置页模型列表的上下文徽章标注「默认」。
- 推理强度：模型可配置档位表（从低到高，拖拽手柄排序 / 点击改名 / `Alt+←→` 移动，只剩一档时不可删除）+ 一份表达式映射。表达式使用受限 CEL 子集（变量 `reasoningLevel`，支持对象 / 数组 / 三元 / 比较 / 逻辑运算，禁止函数调用与成员访问），必须返回 JSON 对象；保存时逐档求值并写入 `reasoningMaps`，后端按所选档位直接消费。示例：`{ "reasoning_effort": reasoningLevel }`；需要按档关断思考时用三元表达式返回不同的 `thinking` / `enable_thinking` 字段。选择模型默认使用最高档，空值 / 失效档位自动归一；聊天、定时任务、子代理与会话控制共用同一归一规则。
- 文档模型（LLM / VLM / OCR / Embedding / Reranker）在「设置 → 模型」下方单独配置，详见 §6.8。

### 7.2 技能

- 仅手动导入：`.md`（单个 SKILL.md）或 `.zip` 技能包；zip 全量解包到 `data/skills/<id>/`（SKILL.md + scripts / references），跳过 `__MACOSX` 与目录项，拒绝绝对路径 / `..` / 盘符（整包拒绝并清理半成品），单文件 ≤4MiB、合计 ≤10MiB、文件数 ≤300。
- 安装后记录附件数；会话内模型通过 `load_skill` 按需装载（SKILL.md 16k 上限 + 技能目录 + 只读别名）；`read_file / grep` 在当轮有启用技能时把技能目录加入只读附加根，`run_command` 可执行技能脚本。
- 删除技能同步清理目录；会话只携带「已启用技能」的名称与描述，未装载前不注入全文。

### 7.3 MCP

- 基于官方 rmcp 3.15：stdio（`which_command` 解析 PATH / Windows `.cmd` shim、argv 直传不经 shell、命令白名单）与 Streamable HTTP。
- 配置以 kv `fangcun-mcp-servers` 为权威（结构化 `command / args / env / url`，旧 endpoint 拍平串读取时自动还原）；连接池按「server id + 配置指纹」复用，配置变更即淘汰重建，禁用 / 删除下一轮生效。
- 同步（`mcp_sync_tools`）执行真实 initialize 握手 + `tools/list`，失败按「配置 / 进程 / 握手 / 列表」分类给出中文诊断。
- 工具并入注册表：命名空间 `mcp__<serverId>__<tool>`（限长 64、保留原名索引）；`readOnlyHint` → 低风险（计划模式可用），否则中风险走审批；结果 20K 字符钳制。
- 设置 → 扩展管理 → 技能 → MCP 的「接入 / 编辑」为设置内二级页面：stdio 的启动命令 / 参数 / 环境变量或远程端点在同一页填写，保存后回列表并自动握手同步；连接目标变更时旧工具清单作废并重连。移除服务器统一二次确认。

### 7.4 权限规则

项目级 allow 规则与审批判定链详见 §4.7。要点：危险命令永不生成规则、也永不被规则放行；规则按项目隔离，无项目会话不落盘；设置 → 扩展管理 → 权限可查看 / 删除，删除后下一次审批恢复询问。

### 7.5 子代理类型

- 内置两种：`general-purpose`（全部可委派工具、blue）与 `explore`（只读白名单、cyan）。内置定义不可改，只开放模型 / 思考档位覆盖。
- 自定义子代理存 kv `fangcun-subagents` v3 的 `agents[]`：`{id, name, description, color, tools, prompt}`。
  - `name` 3–50 个 ASCII 字母 / 数字 / 连字符，禁止内置保留名与重名（大小写不敏感）；保存后即 `agent` 工具的 `subagent_type`。
  - `color` 为 8 色身份色（yellow / red / orange / green / cyan / blue / purple / pink），设置页、摘要行、浮动胶囊、右侧面板共用。
  - `tools` 为 `null`（默认所有权限）或 14 个候选工具的白名单：`read_file / grep / glob / run_command / edit_file / write_file / web_fetch / web_search / kb_search / load_skill / todo_write / todo_read / task_output / task_stop`（目录由 `subagent_catalog` IPC 输出，与运行时同一事实源）。
  - `prompt` 必填（≤20000 字），以「# 角色说明」段注入子代理系统提示词；不改变权限、审批与安全约束。
- 模型规则按 `models` 键索引：内置用类型名，自定义用稳定 `id`（重命名不丢）；缺省跟随会话，解析失败不静默回退。运行中的子代理持有注册时快照，修改 / 删除定义从下一次 `agent` 调用生效。
- **不支持 AGENTS.md 注入**：本项目没有主会话级的项目约定文件机制，只给子代理加开关会形成半套行为，因此不提供该字段；角色与项目约定请写入自定义系统提示词。

### 7.6 定时任务

- 数据：kv `fangcun-automations` v2（任务 ≤20 条、运行历史 ≤200 条）；任务字段含名称、计划、提示词、项目、模型、思考档位、启停、下次运行时间、一次性完成标记。
- 计划类型：仅一次、每小时 / 每天 / 工作日 / 每周 / 每月（可视化）、按锚点的每 N 分钟 / 小时 / 天、高级 5 段 cron（本地时区）；旧 v1 cron 自动迁移为可视化规则或保留高级 cron。
- 调度：渲染层单源 `automation-store` + `AutomationRunner`；Rust `automation_tick` 每 20s 发 `automation-tick` 作为 WebView 隐藏时的保险，前端另有 60s 兜底。启动 hydration 后立即评估一次（触发时刻后 ≤5 分钟仍执行）。
- 语义：错过 >5 分钟记 skipped 不补跑；同任务 single-flight；到期先推进 `nextRunAt` 再入队；串行队列 + 全局 3 并发上限（等待超 10 分钟记 skipped）；一次性任务派发成功即终结、手动运行消耗唯一机会。
- 执行：后台创建会话（不切换视图），复用正常 `runAgentFlow`；固定 confirm 档但无人值守审批一律 skipped（低风险与项目 allow 规则仍放行），因此需要审批的写操作会被拒绝并告知模型。
- UI：设置 → 自动化 → 定时任务（任务列表；新建 / 编辑为设置内二级页面，可视化排程、项目 / 模型 / 推理强度在同一页配置；立即运行确认、运行记录、删除确认仍为弹窗）。

### 7.7 记忆

- 存储：kv `fangcun-memory` v1 `{enabled, autoExtract, entries:[{id,text,kind,source,projectId,createdAt}]}`；条目上限 200、单条 500 字、注入预算约 8000 字；`kind` ∈ user / feedback / project / reference，`source` ∈ manual / model / auto。
- 三路来源：① 消息 footer「记住这一点」（手动，可改类型与「仅本项目生效」）；② 模型 `remember` 工具（中风险审批、计划模式拒绝）；③ 成功轮次后辅助模型自动提取（默认关闭，同一会话 30 秒节流、问答长度门控）。
- 落库前统一脱敏（API Key 前缀 / Bearer / 键值 / 中文标签 / 长 token），自动提取再做去重与容量挤占（满时先挤最旧的 auto 条目）；所有变更为单次持锁「读 → 改 → 写」原子完成。
- 注入与子代理边界见 §4.12；设置 → 扩展管理 → 记忆可开关、手动添加、按全局 / 项目分组查看、逐条删除、清空。

### 7.8 会话控制

默认关闭的跨会话工具面，详见 §4.11。适合「把 A 会话的结论同步到 B 会话」类协作场景；关闭时工具从工具面移除，执行入口二次校验。

### 7.9 联网配置

设置 → 扩展管理 → 联网：联网总开关（默认关闭）+ 国内 / 国际 / 垂直三组引擎清单（名称、id、自定义 / 已修改 / 反爬 / 需国际网络徽章、逐项开关、全开全关）+ 引擎手动维护（「新增引擎」表单：名称 / 分组 / URL 模板 / 需国际网络 / 默认启用 / 备注；每行编辑与删除图标按钮；「恢复出厂」二次确认）。引擎目录由 `web_engines` IPC 输出（出厂表 + `fangcun-web-engine-store` 的合并结果，含 url 供编辑回填），与后端同一事实源。搜索能力与安全守卫见 §5.5。

---

## 8. 桌面壳与平台能力

### 8.1 窗口与布局

- 无边框窗口 + 自绘标题栏（`TitleBar`，`decorations: false`）；窗口在 Rust 侧代码创建，标题「方寸阁 · 个人工作台」，默认 1280×800，最小 930×600；WebView 数据目录 `<R>/cache/webview`。
- 启动顺序（B-27）：`setup` 先做轻量路径解析 → 读取 `<R>/data/ui-prefs.json` 的启动主题 → 创建原生启动窗（`WindowBuilder`，无 WebView；比主窗口四周各大 24px、无边框、置顶、skip_taskbar、NOACTIVATE；隐藏创建 → 设 `WS_EX_LAYERED` 后透明显示 → 画出首帧再恢复不透明，避免首帧闪烁；GDI+ 首帧 + 16ms 定时器）→ 建主窗口（底色按上次主题；建窗即可见——隐藏窗口会让 WebView2 渲染器晚启动，实测「等加载完成再 show」反而多出约 1s 纯黑窗口）→ 把启动窗 owner 设为主窗口、去掉全局置顶（仍在主窗口之上）；启动窗已完整覆盖主窗口外框时不做任何移动/缩放，否则按物理 rect 兜底对齐 → 数据层初始化交给工作线程。启动窗在 WebView2 环境创建期间靠消息泵继续绘制；HTML 启动层首帧后，`public/boot.js` 直接调用 `splash_handoff`（不依赖主 bundle；`src/main.tsx` 再调一次幂等兜底），原生窗 220ms 淡出、把液态方印与剩余时间轴交给 HTML 层；命令不可用时回退旧路径（前端 `splash_ready` 后播收束段 + 停留 1s + 220ms 淡出）。`FANGCUN_NATIVE_SPLASH=0` 可关闭原生窗，回落到 HTML 启动层。启动各阶段耗时随 `boot.done` 写入诊断日志（`launchMs / pathsMs / windowMs / splashMs / nativeSplash / dbOpenMs / ftsMs / totalMs` + 前端 `bootBeginMs / backendReadyMs / dbLoadMs / shellMs` 与启动层首帧 `splash`）。
- 启动层（两段式）：原生启动窗由 Rust + GDI+ 绘制，在 WebView2 就绪前显示方印描边 → 星火 → 字标 + 进度线；HTML 启动层首帧后由 `public/boot.js` 交棒（`splash_handoff`，不依赖主 bundle），HTML 层的液态方印（WebGL2，实现见 `src/lib/liquid-logo/` 与 `src/splash-liquid.ts`）接管入场、等待、收束、停留与淡出。原生窗只在交棒失败时走完自己的时间轴。HTML 层标记在 `index.html`，样式在 `public/splash.css` 外链（内联 `<style>` 会被 Vite 提取成 html-proxy CSS 并触发 Tailwind 编译，dev 下可能阻塞 HTML 响应），同一时间轴，遵循 `prefers-reduced-motion`；`public/boot.js` 在首帧之前预置主题 / 配色 / 缩放并暴露 `window.__appSplash`；原生窗存在时注入 `__FGC_NATIVE_SPLASH__`，首帧后直接入场并请求交棒（加 `is-handoff` 提前字标 / 进度入场，与原生窗 220ms 淡出重叠），不再等 React / App 模块图。WebGL2 不可用或着色器失败时保留静态方印。`ThemeProvider` 在启动层存在时跳过全局过渡/动画冻结，避免取消并重播启动动画。内联脚本被 CSP 禁止，`boot.js` 必须保持同源外部文件。
- 启动主题预置：`ThemeProvider` 每次主题 / 配色变化把**原始主题**（含 `system`）与配色写入 `<R>/data/ui-prefs.json`；Rust 启动时读取，`system` 用注册表 `AppsUseLightTheme` 解析，供原生启动窗与主窗口 `background_color` 使用，避免浅色主题先黑后白。首次升级没有该文件时按默认暗色，下一次启动修正。
- 开发启动（`npm run tauri:dev`）：Vite 不配置 `server.warmup`（预转译整个工作台模块图会占满事件循环、压住首屏请求）；`optimizeDeps.entries` 只保留 `index.html`（避免扫描 `src-tauri/target` 与导入文档里的 HTML）；`server.watch.ignored` 排除 `src-tauri/target`、`data`、`cache`、`dist`（chokidar 默认会递归监听数十 GB 的 Rust 构建产物，启动期 CPU 几乎全耗在 `fs.watch` 上）；`server.preTransformRequests: false` 避免返回 HTML 时连带预编译 Tailwind CSS。启动层样式必须放 `public/splash.css` 外链——内联 `<style>` 会被 Vite 提取成 html-proxy CSS 模块交给 Tailwind 编译，可阻塞 HTML 响应数十秒。交棒由 `public/boot.js` 在启动层 DOM 一插入就初始化（MutationObserver，不等 DOMContentLoaded / 主 bundle），HTML 首帧即请求 `splash_handoff`。实测原生窗停留（`nativeHandoffMs`）暖缓存约 1.1s、依赖缓存冷启动约 1.4s；工作台首帧暖缓存约 4s、冷缓存约 9.5s（由 HTML 启动层覆盖）。改造前 dev 冷启动原生窗可达 78–92s。
- 品牌收敛为顶栏 logo（同时是侧栏折叠钮，`Ctrl+B` 等价）；顶栏含新建任务、返回主页（经侧栏未选中态 / 草稿态）。
- 侧栏断点 `max-width: 1023px`：窄窗口自动折叠，展开以悬浮抽屉呈现（遮罩 + Esc 关闭）；折叠状态持久化 localStorage `fangcun-sidebar`。
- 界面缩放 50% / 75% / 100% / 125% / 150%（`document.documentElement.style.fontSize`），禁止 CSS `zoom`；主题三态（暗黑 / 明亮 / 跟随系统）+ 三套个性化配色（焦糖 / 纯色 / 森林，只覆盖按钮、图标等强调色组件；背景、表面与文字统一为中性纯白 / 纯黑基座），见设计文档。

### 8.2 单实例

`tauri-plugin-single-instance` 最先注册；第二实例在插件初始化阶段（先于 `setup`）即退出，并把请求转给首实例唤起聚焦主窗口，因此不会出现第二个原生启动窗。启动数据层副作用（迁移标记 / SQLite / Tantivy / MonaVec）在 `setup` 拉起的工作线程内执行（路径解析、启动窗与建窗在先）；单实例拦截仍先于 `setup`，因此不会多开竞争 WAL 与索引锁。前端以 `boot_state` 为门闩：数据层未就绪前只轮询该命令（不取 `AppState`），就绪后才发 `db_load_all` / `kb_state`。

### 8.3 托盘与关闭行为

- 托盘常驻：显示窗口 / 新建任务 / 退出；左键恢复窗口。托盘创建失败时关闭即退出（避免失联）。
- 关闭三态（kv `fangcun-close-behavior`，默认「每次询问」）：`ask` 弹确认框（可勾选「记住我的选择」）、`hide` 隐藏到托盘、`exit` 退出应用；旧 bool 设置自动迁移。托盘未就绪 / 前端监听未就绪 / 强制退出一律放行退出。
- 只拦截关闭，不拦截最小化；关窗隐藏到托盘不触发进程退出，后台任务与 PTY 继续运行。

### 8.4 系统通知

- 前端按文案规则生成标题（≤64）/ 正文（≤200）与归属会话；Rust 校验非空 → 主窗口聚焦时不打扰 → 3 秒去重（`${status}:${dedupeId}`）→ 系统通知携带 `extra.taskId`。
- 触发点：轮次终态（成功 / 失败；用户中断与计划被拒不通知）、审批等待（变更 / 计划 / 提问）、队列出队轮次、定时任务完成 / 出错。
- 点击通知：唤起窗口 → `notification-click` → 关闭设置覆盖层并定位归属会话。设置 → 常规 → 通知单开关（默认开启）。
- 边界：窗口聚焦时一律不弹；Windows 仅在 toast 仍显示时可点击；开发模式 toast 来源可能显示 PowerShell（无 AUMID）；统一系统提示音，无声音开关。

### 8.5 终端面板（完整 PTY）

- 前端 xterm 5.5 + FitAddon；后端 `portable-pty` 常驻 shell，事件 `started / data（base64 原始字节）/ exit / error`，IPC `terminal_open / write / resize / close`。
- shell 候选链：Windows `pwsh → powershell → %ComSpec% → cmd`，Unix `$SHELL → zsh → bash → sh`；`TERM=xterm-256color`、`COLORTERM=truecolor`；cwd 限定项目根 / scratch，启动时校验一次（shell 内 `cd` 不受约束）。
- 前端先 open + fit 再创建 PTY；ResizeObserver + 尾随节流 + resize 单飞；主题跟随明暗切换；`Ctrl+反引号` 打开 / 聚焦终端，Ctrl+C 有选区复制、无选区发中断。
- 生命周期：关闭抽屉只隐藏（PTY 与滚动历史保活）；关闭终端页签 / 切换会话 / 离开会话页 / 删除会话 / 退出应用结束进程树。
- 边界：单会话单终端；无多终端页签、shell 选择、SSH、链接 addon、WebGL renderer；用户手输命令不走审批。

### 8.6 浏览器面板

- 面板为原生子 WebView（Tauri `unstable` `Window::add_child`），不受 X-Frame-Options 限制；数据目录 `cache/browser` 与主应用隔离。
- 导航守卫：仅公网 http/https（复用 `web_fetch` 的 URL 校验）；`window.open` 改为同页导航；`NewWindowRequested / PermissionRequested / DownloadStarting / ProcessFailed` 全部接管（取消或提示重开）。
- 几何与显隐：前端占位容器 `getBoundingClientRect` + ResizeObserver 持续同步；弹层 / 设置页 / 页签切走时隐藏（原生层永远在 HTML 之上）。
- 工具 `browser_snapshot`：视觉模型走 CDP 截图 + 视觉转写；文本模型走 `Runtime.evaluate` 读取渲染文本（20KB 钳制），失败回退 `web_fetch`；历史前进 / 后退走 `Runtime.evaluate`，刷新走 `Webview::reload`。
- 只读：不提供点击 / 输入 / 登录 / DOM 写操作；截图不落盘、不塞进主模型上下文，只交当前会话模型识别。
- 文本模型限制：附件添加时拒收图片 / PDF（提示切换模型），后端在队列 / 编辑重发绕过时兜底为「无法处理」说明块。
- 会话内外链点击在面板打开；本地图片 `![](路径)` 内联并可放大 / 保存原图。

### 8.7 HTML 预览与内容安全策略

- 生产包主文档 CSP（`tauri.conf.json`）：`script-src 'self'` 严格、`style-src 'self' 'unsafe-inline'`（KaTeX / Mermaid / 主题切换需要）、`img-src` 放行 `data:/blob:`、`connect-src` 放行 `ipc:`、`frame-src 'self' blob: preview: http://preview.localhost`、`frame-ancestors 'none'`；`dangerousDisableAssetCspModification: ["style-src"]` 防止 nonce 让 `'unsafe-inline'` 失效。CSP 变更由 `preview.rs::tauri_conf_keeps_strict_main_csp` 守护。
- HTML 预览走独立来源 `preview://`（Windows 映射 `http://preview.localhost`）：前端经 `html_preview_publish(key, html)` 发布（64 条 / 单条 12MiB / 合计 48MiB，超限淘汰最旧），iframe 使用带 token 的预览地址；响应头带自有 CSP（允许内联脚本与 CDN，但 `connect-src 'none'` 禁止外联、`sandbox allow-scripts` 保持不透明 origin）。
- 预览页不能使用 localStorage / IndexedDB、不能联网、不能嵌 iframe / 提交表单；新预览不允许退回 `srcDoc`，也不允许加 `allow-same-origin`。
- CSP 违规经 `securitypolicyviolation` 写 boot-log（`csp.violation`），设置 → 关于 → 诊断日志可查。

### 8.8 崩溃捕获

- Rust panic hook 写 `cache/crash/panic-*.json`（时间 / 线程 / message / location / 裁剪 backtrace，保留 10 份；hook 内不碰 SQLite）；`setup` 第一行写运行标记，正常退出置 `cleanExit`。
- 下次启动按「未清理退出或退出后有 panic」判定上次异常，`crash_status` 返回报告与 panic 列表；前端 `CrashNotice` 在标题栏下方显示「上次运行异常退出」，可查看诊断日志或关闭。
- 运行期 `window.error` / `unhandledrejection` 写 `runtime.error` 面包屑（5 秒去重、每次运行 ≤20 条、忽略 ResizeObserver 等噪声）。调试构建提供 `debug_crash` 供验收。
- 边界：不接管 WebView2 渲染进程崩溃；不做远端上报。

### 8.9 数据备份、恢复与配置审计

- 启动快照：每次启动在 `db::open` 成功后由后台线程用独立连接 `VACUUM INTO data/backups/startup-<ts>.db`（保留 12 份）。不再挡在建窗 / 启动层之前，但仍每次启动都做、且早于前端任何写入（门闩未放行时前端不会发命令）；启动清扫（遗留 running 处理记录 / 无引用附件 / 孤儿检查点）保留在门闩放行前同步执行——它们没有宽限期，与前端新写入并行会误删。手动备份 `manual-*` 保留 20 份，恢复前自动生成 `pre-restore-*`。
- 设置 → 常规 → 数据备份：列出快照（类型 / 时间 / 大小）、立即创建、原生另存为导出、删除、恢复。恢复拒绝生成中轮次与活跃子代理；先校验快照（`quick_check` + 必备表），写 `.restore-pending.json` 后重启；下次启动在 `db::open` 前替换主库、删 WAL 边车、清空 Tantivy / MonaVec 并强制重建全文索引。快照只含 SQLite 数据库，不含 docs / attachments / skills 文件（UI 明示）。
- 空覆盖守护：projects / providers 从「有」覆盖成「空」前强制留档，留档失败拒绝写入。
- 配置审计：`config_audit` 表（保留 1000 条）记录供应商 / 模型字段级 diff（API Key 只记末四位）、空覆盖拦截 / 留档、备份恢复结果；设置页「配置变更记录」可查看 / 清空。

### 8.10 存储迁移

`storage_migrate`：WAL checkpoint → 复制 `data/`（含 backups、skills）到新根、建空 `cache/` → 写锚点与迁移标记 → 重启 → 新根强制重建全文索引、清理旧根数据子树。目标位置非空 / 与当前根互相嵌套 / 相同则拒绝；旧平铺布局在启动时一次性折叠到 `data` / `cache` 分层。

---

## 9. 设置分区

设置页为全屏覆盖层，左侧导航分 5 组共 16 个分区：

| 分组 | 分区 | 内容 |
| --- | --- | --- |
| 基础设置 | 常规 | 数据存储路径（查看 / 迁移）、数据备份（创建 / 导出 / 恢复 / 删除 / 配置变更记录）、通知开关、关闭行为三选一 |
| 基础设置 | 外观 | 主题（暗黑 / 明亮 / 跟随系统）、个性化配色（焦糖 / 纯色 / 森林，只改强调色，背景与文字为中性纯白 / 纯黑）、界面缩放 50%–150% |
| 基础设置 | 模型 | 供应商接入（Base URL / 接口格式 / API Key）、模型同步与分类、推理等级与表达式映射、智能配置（128K / 64K 兜底 + 端点能力探测）、文档模型（VLM / OCR / Embedding / Reranker）、测试连接 |
| 基础设置 | 用量 | 7 / 30 天指标卡、每日输入 / 输出堆叠柱状、模型分布 Top 6、30 天外账本记录清理 |
| 知识大脑 | 知识库 | 知识库 CRUD、关联项目、绑定切片 / 召回策略 |
| 知识大脑 | 知识文档 | 文件树、导入 / 重处理 / 删除、切片管理、原文 / 解析预览、处理进度与记录 |
| 知识大脑 | 切片策略 | 分段 / 子片大小、重叠、标题处理等策略 CRUD |
| 知识大脑 | 召回策略 | topK、重排模型、相关性阈值（覆盖率 / 旧口径余弦 / 卡片口径余弦） |
| 知识大脑 | 索引增强 | 上下文卡模式与子开关、回填进度与成本、暂停 / 重试 / 立即补齐、按库生效模式 |
| 知识大脑 | 检索调试 | 单条 / 批量诊断检索、候选信号与剔除原因、导出 JSON 做阈值扫描、文件夹路径检索开关 |
| 扩展管理 | 技能 | 手动导入 .md / zip、已安装管理、删除 |
| 扩展管理 | 联网 | 总开关（默认关闭）、引擎分组清单与逐项开关、引擎增删改查与恢复出厂 |
| 扩展管理 | 权限 | 项目级 allow 规则查看 / 删除 |
| 扩展管理 | 子代理 | 能力开关、已安装自定义子代理（新建 / 编辑 / 删除 / 搜索：名称、颜色、描述、工具白名单、系统提示词、模型与档位）、内置类型模型覆盖、运行约定 |
| 扩展管理 | 会话控制 | 跨会话工具面开关（默认关闭） |
| 扩展管理 | 记忆 | 注入 / 自动提取开关、手动添加、分组查看与删除、清空 |
| 自动化 | 定时任务 | 任务列表、可视化排程编辑器、立即运行、运行记录、删除 |
| 系统 | 关于 | 版本、诊断日志（boot-log / 崩溃 / CSP 违规）、许可信息 |

设置页布局按容器宽度分档：表单列 34–48rem、宽列 52–64rem、知识文档 62rem；模型双栏与文档资源管理器高度随 `100dvh` 伸缩；列表类分区在宽屏展开 2–3 列；弹窗宽度 34–64rem、内部列表 `min(50–70dvh, 24–52rem)`。

列表类分区（模型编辑、MCP 接入 / 编辑、定时任务新建 / 编辑、子代理新建 / 编辑）统一使用设置内二级页面：面包屑返回、标题与说明、单卡片表单、底栏左侧删除 / 右侧取消与保存；长表单底栏吸底，进入与返回时复位内容区滚动。弹窗只保留确认、导入、同步、运行记录等动作。

---

## 10. 数据与存储

### 10.1 SQLite 表职责

| 表 | 职责 |
| --- | --- |
| `projects` / `sessions` / `messages` | 项目、会话、消息（可查询字段真实列 + 完整对象 JSON） |
| `usage_events` | 用量账本：每轮模型消耗一条，轮末后端实时写入（独立事实源，与会话 / 消息删除解耦；输入为各步完整请求上下文之和的计费口径） |
| `providers` | 供应商与模型配置 |
| `kv` | 扩展配置、偏好、boot-log 等键值 |
| `kb_bases` / `kb_chunk_policies` / `kb_recall_policies` | 知识库与切片 / 召回策略 |
| `doc_nodes` / `doc_chunks` / `doc_segments` / `doc_texts` / `doc_vectors` / `doc_images` | 文档节点、子切片、分段、提取文本、向量 BLOB、内嵌图片元数据与解读状态 |
| `doc_process_runs` | 每轮导入 / 重处理的步骤明细与状态 |
| `file_checkpoints` | 文件写入前后快照（before / after BLOB + gap） |
| `config_audit` | 供应商 / 模型配置变更审计（保留 1000 条） |
| `meta` | 索引版本等元信息 |

### 10.2 kv 键清单

后端权威键：`fangcun-mcp-servers`、`fangcun-web-tools`、`fangcun-memory`、`fangcun-permission-rules`、`fangcun-session-control`、`fangcun-subagents`（v3：`{version, enabled, models, agents[]}`）、`fangcun-close-behavior`（旧 `fangcun-close-to-tray` 仅迁移用）、`fangcun-doc-models`、`boot-log`。

前端写入的扩展 / 偏好键：`fangcun-skills`、`fangcun-automations`、`fangcun-notifications`、`fangcun-composer`。

### 10.3 localStorage 键清单

纯 UI 偏好（存在 `cache/webview`，迁移不复制）：`fangcun-theme`、`fangcun-palette`、`fangcun-scale`、`fangcun-sidebar`、`fangcun-drawer-width`、`fangcun-show-archived`、`fangcun-auto-compact`。

### 10.4 生命周期与回收

- **备份**：启动快照保留 12 份、手动 20 份、恢复前 12 份；恢复前快照只含数据库。
- **检查点**：每会话 500 条 / 128MB，按 id 倒序裁剪；会话删除 / 镜像孤儿清理 / 启动清扫三处回收。
- **附件**：会话删除即时清理引用目录；启动 `sweep_stale` 回收无引用附件。
- **知识库**：文档删除级联清理切片 / 全文索引 / 向量 / 提取文本 / 处理记录 / `doc_images` 行与 `docs/<id>/images/` 目录；每文档处理记录保留 20 轮；启动清扫遗留 `processing` 节点为 `failed`、收口遗留 running 记录，并清理 `doc_nodes` 已不存在的 `doc_images` 孤儿行及其图片文件（只触碰孤儿行记录的路径，不扫描其他文档目录）。
- **技能**：删除技能同步清理 `data/skills/<id>`。
- **scratch**：会话删除清理；`cache` 迁移不复制。
- **崩溃日志**：panic 记录保留 10 份；boot-log 20 条。
- **用量账本**：轮末由 Rust 实时写入，随会话 / 消息删除保留（审计口径的独立事实源）；看板「数据维护」可清理 30 天前记录；旧版本只存在消息 `stats` 里的历史用量由启动一次性回填（kv `usage-backfill-v1` 防重，失败下轮启动自动重试）。

### 10.5 索引一致性

索引可从库内数据重建：Tantivy 由启用切片 `rebuild_all`（无模型）、MonaVec 由 SQLite 向量 BLOB 自愈重建；索引版本升级启动时自动重建一次；恢复备份 / 迁移存储根后强制重建全文索引。`write_doc_segments` 先删后写幂等，失败等 400ms 原地重试一次。

### 10.6 文件持久化清单与保留理由

业务与可查询数据全部落在 SQLite（镜像表 / kv / 用量账本 / 知识库域 / 检查点 / 审计）；仍以文件存在的持久化点均有机制性理由，不迁 SQLite：

| 文件 / 位置 | 内容 | 保留理由 |
| --- | --- | --- |
| `<exe_dir>/storage.root` | 当前存储根锚点 | 启动最早期读取（先于任何数据库），存储根迁移机制依赖 |
| `<root>/storage.just-migrated` | 迁移标记 | 重启后一次性消费，先于数据库可用 |
| `<root>/data/ui-prefs.json` | 主题 / 配色预置 | 原生启动窗在 SQLite 就绪前绘制首帧时读取；前端主题变化时同步写 |
| `<root>/data/backups/.restore-pending.json` | 恢复状态机标记 | 下次启动在 `db::open` 之前消费 |
| `<root>/cache/crash/*.json` | 运行标记 / panic 记录 | panic hook 内禁止触碰 SQLite（防二次崩溃）；崩溃时数据库可能不可用 |
| `<root>/data/docs|attachments|skills/` | 文档原件 / 附件 / 技能包二进制副本 | 大二进制不入库：避免主库与 `VACUUM INTO` 快照膨胀；SQLite 存元数据与引用 |
| `<root>/cache/agent-scratch/` | 无项目会话临时工作区 | 工具直接读写的目录，随会话删除整目录清理 |
| WebView localStorage（`cache/webview`） | 纯 UI 偏好（§10.3） | 平台设施；「迁移不复制」是有意决策（换机不带走个人偏好） |

---

## 11. 安全与可靠性

### 11.1 风险分级与审批矩阵

| 情形 | confirm | auto | full | 计划模式 |
| --- | --- | --- | --- | --- |
| 低风险（只读文件 / 检索 / 只读命令 / 联网搜索） | 放行 | 放行 | 放行 | 放行（只读工具） |
| 中风险（写文件、普通命令、web_fetch、send_to_session、remember） | 逐次询问 | 放行 | 放行 | 写操作拒绝 / 抓取放行 |
| 高风险（危险命令） | 询问 | 询问 | 放行 | 拒绝 |
| 项目 allow 规则命中 | 放行（危险命令除外） | 放行 | 放行 | 不适用（写操作仍拒绝） |

- 计划模式是独立闸门：进入后工具面收敛为只读清单，写文件 / 副作用命令被拒绝，最终以 `exit_plan_mode` 提交计划等待批准。
- 审批卡展示工具、参数、工作目录、风险等级；`ask_user_question` 与计划审批复用同一通道。
- 无项目会话的「本轮不再询问」只存在于当前前端内存，不落盘。

### 11.2 网络与内容安全

- 主文档 CSP 严格 `script-src 'self'`；前端零 `eval / new Function / 动态 <script>`，Markdown 不渲染原始 HTML（KaTeX `trust:false`、Mermaid `securityLevel:"strict"` + DOMPurify 是仅有的字符串 HTML 渲染路径）。
- `web_fetch` / `web_search` / 浏览器面板共用 URL 公网守卫（私网 / localhost / 字面 IP / 凭据拒绝；DNS 不做预解析，与 ZCode 同构）；浏览器面板额外拦截弹窗、权限请求、下载与页面进程失败。
- HTML 预览使用独立 origin + 自有 CSP（`connect-src 'none'`、`sandbox allow-scripts`），不继承主文档 CSP，不能访问存储或联网。
- 技能 zip 解包拒绝路径穿越与超限；MCP stdio 命令白名单 + argv 直传不经 shell。

### 11.3 密钥与隐私

- API Key 只存本地 SQLite；配置审计只记录末四位。
- 记忆落库前统一脱敏（API Key 前缀 / Bearer / 键值 / 中文标签 / 长 token）。
- 浏览器面板截图不落盘，只交当前会话模型识别；网页内容在提示词中明确标注为不可信数据。
- 无遥测、无远端上报（崩溃与诊断日志仅本地有界保存）。

### 11.4 数据守护（持久化红线）

改动镜像保存链路时必须保留：

1. 启动 `VACUUM INTO` 快照（保留 12 份）；
2. projects / providers 空覆盖前强制留档，留档失败拒绝写入；
3. 前端四个持久化 effect 在 `bootData` 未装载完成时跳过；
4. BootGate 装载失败不挂载 Provider；
5. 备份 / 恢复入口与配置审计（§8.9）。

### 11.5 并发与锁纪律

- `db / fts / vectors` 三把全局锁均为不可重入 `parking_lot::Mutex`：持锁作用域内禁止调用会再入这些锁的出口（事件推送、失败收口、处理记录 flush）；锁块内只产出 `Result`，释放锁后再推事件。
- `RunRecorder::flush` 使用 `try_lock_for(2s)`，旁路观测超时跳过而不阻塞管线。
- 前端多会话并发生成上限 3；同一会话串行；审批按会话索引。

### 11.6 错误处理与诊断

- 请求失败自动重试与流恢复（§4.3）；流式部分输出丢弃后重放。
- 前端三级 ErrorBoundary（根 / ChatView / 设置内容），兜底卡片提供重试、重载、复制错误。
- Rust panic hook + 运行标记 + 启动横幅；运行期 JS 错误面包屑。
- 诊断日志（设置 → 关于）：boot-log、上次异常退出、panic 详情、CSP 违规。

### 11.7 事务与一致性

- 供应商镜像与配置审计同一事务提交；消息 / 检查点回退与截断同事务；文件恢复失败按 journal 逆序补偿。
- 知识库写入幂等替换 + 重试；索引重建可恢复。
- 会话删除、项目删除级联清理关联数据；孤儿清理在启动时执行。

---

## 12. 开发与验证

### 12.1 常用命令

工作目录 `desktop/`：

```bash
npm ci                                   # 按 lockfile 安装
npm run typecheck                        # @workspace/ui + apps/desktop 类型检查
npm run lint                             # 两包 ESLint
npm test                                 # Vitest 纯函数单测
npm run build                            # tsc -b + vite build → apps/desktop/dist
npm run tauri:dev                        # 开发运行（Vite 5183 + cargo run）
npm run tauri:build                      # 打包 NSIS
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml   # 后端单测
```

注意：`src-tauri/lib.rs` 的 `tauri_build::generate_context!` 在编译期要求 `apps/desktop/dist` 存在，单独构建 Rust 前先执行 `npm run build`。

### 12.2 测试构成

- **前端**：Vitest 4.1（Node 环境），覆盖 `src/**/*.test.ts` 纯函数——过程流 reducer、上下文用量与构成、文档树、会话搜索 / 编辑 / 未读 / 列表、用量统计、自动化排程、备份格式、通知文案、终端尺寸、子代理视图、记忆、设置布局、索引增强配置归一、召回阈值归一、检索诊断解析与批量导出、命中定位键与分段回退、`kbimg:` 占位符解析 / 去重与证据卡图片清单回退、文档视图控制字符 token 剥离、远程图片提示计数等。不引入 jsdom / Testing Library / E2E，组件行为由 GUI 验收覆盖。
- **后端**：`src-tauri/src` 内 54 个文件含测试模块，`cargo test --lib` 当前 **588 passed / 6 ignored**；`#[ignore]` 项为本机真实网络 / 外部进程协议级验收（MCP filesystem、真实网页抓取、扫描 PDF 夹具、诊断导出阈值扫描等）。数据库测试使用真实 SQLite 文件与临时目录；EMF/WMF/TIFF 转换以程序化 TIFF 基线夹具覆盖（非 Windows 校验降级路径），EMF/WMF 真实语料仍待人工抽检。
- 测试职责互补：前端验证纯函数与协议形状，后端验证存储 / 检索 / 解析 / 工具 / 进程 / 安全守卫。

### 12.3 CI

`.github/workflows/ci.yml` 两个 job：

- **frontend**（ubuntu-latest）：`npm ci` → `typecheck` → `lint` → `test` → `build`，并上传 `dist` artifact；
- **rust**（windows-latest，依赖 frontend）：下载 dist → `swatinem/rust-cache` → `cargo test --locked`。

push / PR 到 main 触发；`docs/**`、`resource/**`、`README*.md` 变更不触发。

### 12.4 UI 窗口尺寸适配规范

原有问题：笔记本 / 小窗口（如 900×600）下弹层超出视口、弹窗随内容无限增高。**所有新增 UI 必须遵守以下规则，PR 自查逐条核对。**

1. **浮层高度**：一律用 `max-h-[var(--radix-popover-content-available-height,85dvh)]`，禁止 `calc(100dvh - 估算值)`；PopoverContent 默认 `flex flex-col + overflow-y-auto`，`collisionPadding` 顶部预留 `4rem` 避开自绘标题栏。需要固定头尾的弹层，内部用 `flex flex-col` + 列表 `flex-1 min-h-0 overflow-y-auto` + 固定区 `shrink-0`。
2. **弹窗高度**：`DialogContent` 全局 `max-h-[calc(100dvh-6rem)]` + `flex flex-col`；中间内容包 `<DialogBody>`（`flex-1 min-h-0 overflow-y-auto`），保证标题与底部按钮固定。
3. **长列表内滚**：数量不可控的列表必须有滚动容器，flex 链每层 `min-h-0`；弹窗内动态子列表自身限高（如 `max-h-[200px] overflow-y-auto`）。
4. **宽度约束**：弹窗 `w-[min(480px,calc(100vw-32px))]`；固定宽度组件在小窗口允许压缩主区，主区 `min-w-0` 保证 truncate；chip / 按钮行允许 wrap 或截断。
5. **侧栏响应式**：`max-width:1023px` 自动折叠，展开为悬浮抽屉（遮罩 + Esc 关闭），恢复宽窗口回到挤压式。
6. **界面缩放**：rem 基准（`fontSize = 16 × scale`）；禁止 CSS `zoom`（与 Radix / floating-ui 测量坐标系不一致）；新增 UI 一律用 rem 任意值，不用 px（1px 边框 / 阴影偏移除外）。
7. **语义令牌**：字号只用 `text-caption/label/body-sm/body/title-sm/title/display`，字重 400/500/600，圆角只用标准档位；表面用 `surface-panel/card/overlay/field-surface/lite`，颜色用 `--text-* / --accent / --status-* / --border`；朱砂只用于选中标记、主操作与键盘焦点环。
8. **大屏适配**：主区宽度用容器查询（`@container` + `@min-[...]`），不用视口断点；`@container` 与 `max-w` 不能放在同一盒子（外层查询、内层设 `max-w` 并再设为容器）；高度用 `clamp(下限, 100dvh − 固定 chrome, 上限)`；宽列下列表改 2–3 列网格，卡片补 `min-w-0`。
9. **提交前验证清单**：
   - [ ] 1600×1000 正常显示；
   - [ ] 900×600 下无溢出，该滚动的能滚动；
   - [ ] 连续添加文件夹 / 项目 / 任务不会撑破容器；
   - [ ] 圆角不被滚动条裁切；
   - [ ] 窄窗口（<1024px）侧栏自动折叠、抽屉展开 / 遮罩关闭正常；
   - [ ] 50% / 125% 缩放下布局无溢出、弹层定位正确；
   - [ ] 1920×1080 / 2560×1440 / 3440×1440 下内容列按档展开、无大面积空置。

### 12.5 代码约定

- TypeScript strict + `verbatimModuleSyntax`：类型导入必须 `import type`。
- 前端 IPC 只经 `lib/tauri.ts`，不在组件里直接 `invoke`。
- 新增 IPC / 工具 / 命令 / 指令需同步测试与本文档对应表格；模板必须可观察、不空承诺。
- 数据镜像链路改动必须保留 §11.4 五道防线；持全局锁时不得调用会再入锁的出口。
- 新增 UI 默认遵守 §12.4；颜色 / 圆角 / 字号不得自造值。
- 提交信息遵循 Conventional Commits（如 `feat(desktop): ...`）。

---

## 13. 已知限制与非目标

### 13.1 明确不做

超出「个人、本地优先、以任务为中心」定位的能力不做：

- 账号 / OAuth 登录、套餐计费与支付、闲时任务取号；
- Bots 第三方聊天渠道（飞书 / Telegram / 微信）；
- SSH / WSL / Docker 远程执行、Source Server 守护进程、手机远控 relay；
- 插件市场 / UI Plugin 沙箱、动态工作流（DWF）；
- Computer Use（桌面操作自动化）；
- 会话公开分享、managed worktrees、Telemetry / 遥测上报。

**多语言（i18n）不做**：界面语言固定简体中文，不提供语言切换；设置页不再显示语言选项。新增文案保持中文，不预留 key-value 语言包结构。

### 13.2 功能边界摘要

- **模型与协议**：OpenAI 兼容端点的 `reasoning_content` 不回放历史（DeepSeek 类「思考 + 多轮工具」可能需按供应商补）；端点不支持 tools 时降级纯对话；重试只用通用分类，无厂商业务码映射表。
- **循环与压缩**：保留 64 / 70 软硬步数上限；reactive 摘要与 microcompact 使用模型上下文窗口（未配置按 128K 兜底）；`run_command` / MCP 的文件改动不进检查点。
- **并行**：同批只并行连续只读工具（`run_command` 即使只读也串行）；同批 >10 个只读调用分波；多会话并发生成上限 3，超限为提示等待 / autoStart 自动开始。
- **会话**：编辑只覆盖最后一条真实用户消息；回退对不安全文件只允许截断历史；fork 不复制检查点与项目工作区。
- **搜索**：会话搜索是内存子串匹配（不拆词 / 不模糊，每会话 200K 字符上限）；知识库零命中明确说明，不做跨库语义联想。
- **知识库**：PDF 无换页符退化为单页；加密 / 非常规书签静默空目录；MonaVec 不支持删除（变更后重建）；扫描件依赖视觉模型配置。
- **终端**：单会话单终端，无多页签 / shell 选择 / SSH；cwd 只在启动时限定，shell 内 `cd` 不受约束；用户手输命令不走审批。
- **后台任务 / 子代理**：内存注册表，不跨重启恢复；后台输出只保留尾部 256 KiB；子代理禁止递归、无前台同步等待。
- **浏览器面板**：只读（无点击 / 输入 / 登录），无下载管理 / 权限弹窗 / 登录态 UI；截图仅 Windows 且需主窗口可见；`unstable` API 可能随 Tauri minor 变化。
- **桌面壳**：通知窗口聚焦时不弹、无声音开关 / 通知中心 / 角标；托盘事件不缓冲；Windows 关机时拦截 close 可能延迟关机。
- **定时任务**：依赖进程存活，退出期间不调度，错过 >5 分钟不补跑；无人值守时需审批的写操作会被拒绝。
- **数据**：备份快照只含数据库，不含 docs / attachments / skills 文件；诊断日志有界且仅本地，不做远端上报。
- **测试**：前端只覆盖 Node 可执行纯函数，组件渲染由 GUI 验收；无 E2E / 覆盖率阈值。

### 13.3 版本

当前版本 **0.1.0**（`desktop/package.json`、`apps/desktop/package.json`、`src-tauri/Cargo.toml`、`tauri.conf.json` 一致）。

---

## 附录 A：前端模块索引

路径前缀 `desktop/apps/desktop/src/`。

### A.1 状态与过程流

| 模块 | 职责 |
| --- | --- |
| `lib/store.tsx` | `WorkbenchProvider` 全局 store：项目 / 会话 / 消息 / 供应商 / composer / 路由 / 持久化 |
| `lib/process-flow/store.tsx` | 按会话的过程流、审批、生成态、事件重连 |
| `lib/process-flow/reducer.ts` | 过程流事件纯 reducer（seq 去重 / 乱序 / 终态） |
| `lib/process-flow/types.ts` | 过程流协议、步骤类型、审批 / 问答载荷、IPC 契约 |
| `lib/process-flow/agent-ipc.ts` | `runAgentFlow` 轮次 IPC 桥 |
| `lib/local-store.ts` | localStorage / kv 读写 hook |
| `lib/automation-store.ts` | 定时任务单源 store |

### A.2 会话与消息

| 模块 | 职责 |
| --- | --- |
| `lib/session-list.ts` | 侧栏分组（置顶 / 归档 / 项目） |
| `lib/session-search.ts` | 会话搜索与片段生成 |
| `lib/session-edit.ts` | 末轮编辑计划（截断范围 / 附件 / 标题） |
| `lib/session-unread.ts` | 未读判定 |
| `lib/session-title.ts` | 标题长度与触发条件 |
| `lib/session-abort.ts` | 会话 AbortController 注册表 |
| `lib/session-control.ts` | 会话控制请求事件与列表过滤 |
| `lib/subagent-continuation.ts` | 子代理续跑目标 |
| `lib/subagent-events.ts` | 子代理事件协议 |
| `lib/subagent-view.ts` | 子代理历史过程 / 报告 / 流式三源派生 |
| `lib/drawer-tabs.ts` | 抽屉页签查找与子代理页签清理 |
| `lib/file-ref.ts` | 文件引用解析与「声称已生成」判定 |
| `lib/artifact-classify.ts` | 交付物 vs 过程产物分类 |

### A.3 上下文、用量与模型

| 模块 | 职责 |
| --- | --- |
| `lib/context-usage.ts` | 上下文占用量与锚点 |
| `lib/context-compact.ts` | 压缩阈值、范围选择、模型摘要计划 |
| `lib/context-breakdown.ts` | 6 类上下文构成归一与分摊 |
| `lib/usage-stats.ts` | 用量看板视图组装（账本聚合载荷 → 补 0 日桶 / 占比 / 命中率）与账本查询 / 清理封装 |
| `lib/chat-service.ts` | token 估算、端点构造、消息转换 |
| `lib/model-service.ts` | 远端模型拉取（含 /models 能力探测）与连通性测试 |
| `lib/model-limits.ts` | 上下文 / 输出缺省口径（128K / 64K）与生效值解析 |
| `lib/model-reasoning.ts` | 档位归一 / 默认最高档 / 旧数据迁移 / 保存校验 |
| `lib/reasoning-map.ts` | 推理映射受限表达式（编译、求值、逐档展开、保留字段校验） |

### A.4 知识库与文档

| 模块 | 职责 |
| --- | --- |
| `lib/kb-store.ts` | 知识库内存镜像 |
| `lib/use-knowledge.ts` | 知识库 hooks |
| `lib/doc-tree.ts` | 文档树排序 / 移动 / 三态勾选 |
| `lib/doc-view.ts` | 文档预览载荷类型与 Markdown 投影 |
| `lib/knowledge-data.ts` | 默认切片 / 召回策略与文档类型元信息 |
| `lib/attach-policy.ts` | 视觉附件判定（文本模型拒收图片 / PDF） |
| `lib/attach-limits.ts` | 附件内联大小上限 |

### A.5 扩展与桌面能力

| 模块 | 职责 |
| --- | --- |
| `lib/skills.ts` | 启用技能加载 |
| `lib/extensions-data.ts` | MCP 配置解析与展示摘要 |
| `lib/memory.ts` | 记忆类型 / 快照 / 预填清洗 |
| `lib/automation.ts` / `lib/automation-schedule.ts` | 定时任务模型、v2 迁移、排程编译与摘要 |
| `lib/automation-events.ts` | `automation-tick` 事件名 |
| `lib/notification-copy.ts` / `lib/notifications.ts` | 通知文案 / 偏好 / 派发 |
| `lib/backup-format.ts` | 备份类型元信息 |
| `lib/browser-panel.ts` | 浏览器面板几何 |
| `lib/native-overlay.ts` | 原生子 WebView 遮挡观察 |
| `lib/html-preview.ts` | HTML 预览发布 URL |
| `lib/csp-report.ts` | CSP 违规上报 |
| `lib/crash-status.ts` | 崩溃状态读取 / 订阅 |
| `lib/runtime-errors.ts` | 全局 JS 错误面包屑 |
| `lib/boot.ts` | 启动门闩轮询 / 原生启动窗信号（`splash_ready` / `splash_fail`）/ HTML 启动层交接 |
| `lib/liquid-logo/` | 液态方印：`shader.ts` 着色器、`distance-field.ts` 距离场、`engine.ts` WebGL2 生命周期、`color.ts` 配色、`brand-mark.ts` 品牌贴图 |
| `splash-liquid.ts` | HTML 启动层液态方印挂载入口（不依赖 React，按 `is-entering` / `is-idle` / `is-complete` 启停） |
| `lib/boot-log.ts` | 启动 / 诊断日志（20 条上限） |
| `lib/shell-events.ts` | 托盘 / 关窗 / 通知事件名 |
| `lib/terminal.ts` | 终端尺寸 / base64 / resize 单飞 |

### A.6 通用

| 模块 | 职责 |
| --- | --- |
| `lib/tauri.ts` | 唯一 IPC 出口与类型 |
| `lib/types.ts` | 领域类型（会话 / 消息 / 供应商 / 模型 / 技能 / MCP 等） |
| `lib/composer-context.ts` | `/` 指令与 `@` 文件引用 / 附件 token 解析 |
| `lib/format.ts` | 时间 / 路径 / token / 字节格式化 |
| `lib/layout.ts` / `lib/settings-layout.ts` | 版式与设置分区列宽常量 |
| `lib/mock.ts` | 默认 composer / 权限模式常量 |
| `lib/cn-shim.ts` | Tailwind 类名合并包装 |
| `lib/mermaid-render.ts` | Mermaid 懒加载与串行渲染 |
| `lib/use-clipboard.ts` | 复制 hook |

> 前端组件按 `components/{workbench,chat,settings,doc}` 分组；组件清单见各目录文件。完整文件级职责见源码头部注释。

## 附录 B：Rust 模块索引

路径前缀 `desktop/apps/desktop/src-tauri/src/`。

### B.1 入口与基础设施

| 模块 | 职责 |
| --- | --- |
| `lib.rs` | Tauri 壳装配、`AppState`（TurnRuntime / PtyHub / BackgroundHub / SubagentHub）、bootstrap、窗口创建、IPC 注册 |
| `main.rs` | 进程入口 |
| `boot.rs` | 启动门闩（`boot_state` / `boot_exit`）与启动阶段耗时指标 |
| `splash/` | 原生启动窗：`mod.rs` 生命周期 / owner / 命令（含 `splash_handoff` 交棒），`paint.rs` GDI+ 绘制，`timeline.rs` 两段时间轴 + 交棒淡出，`theme.rs` 启动主题预置 |
| `commands.rs` | 主要 Tauri 命令（持久化 / 知识库 / 文件 / 附件 / 压缩 / 技能 / 备份 / 会话回退等） |
| `db.rs` | SQLite 建表、读写、快照、KV |
| `error.rs` | 统一错误类型 |
| `paths.rs` | 存储根、data / cache 目录、scratch / skills 目录与安全清洗 |
| `permissions.rs` | 项目级 allow 规则 |
| `audit.rs` | 配置变更审计 |
| `crash.rs` | panic / 运行标记 / 崩溃报告 |
| `backup.rs` | 快照创建 / 导出 / 恢复 / 清理 |
| `net.rs` / `net/retry.rs` | 供应商 HTTP、双协议流式、推理注入、错误分类与退避 |
| `fsops.rs` | 工作区文件读写 / 编辑 / 删除、原子写、diff |
| `reasoning.rs` | 推理档位归一 / 按档选取映射 / 保留字段过滤 / 辅助调用选档 |
| `model_defaults.rs` | 模型能力缺省口径（128K 上下文 / 64K 输出） |
| `checkpoints.rs` | 文件检查点与回退 |
| `preview.rs` | HTML 预览独立协议与 CSP |
| `shell.rs` | 托盘与关闭三态 |
| `notifications.rs` | 系统通知与点击回传 |
| `terminal.rs` | PTY 常驻 shell |
| `browser.rs` | 原生子 WebView 与 CDP |
| `automation_tick.rs` | 定时任务 20s tick |

### B.2 智能体

| 模块 | 职责 |
| --- | --- |
| `agent/mod.rs` | 模块门面与 TurnRuntime |
| `agent/loop.rs` | 轮次循环、工具批次调度、重复守卫、token 预算、交付物登记 |
| `agent/protocol.rs` | 过程流事件信封、AgentRunInput / TurnResult |
| `agent/prompt.rs` | 系统提示词三段构建（稳定 / 动态 / 附件） |
| `agent/history.rs` | 双协议线上历史投影与缓存断点 |
| `agent/compact.rs` | 轮内 microcompact / reactive 压缩 |
| `agent/breakdown.rs` | 上下文构成 6 类分解 |
| `agent/commands.rs` | `/` 执行指令模板与注入 |
| `agent/title.rs` | 会话标题生成与清洗 |
| `agent/produced.rs` | 脚本生成交付物登记 |
| `agent/memory.rs` | 记忆存储 / 脱敏 / 自动提取 |
| `agent/background.rs` | 后台任务注册表与环形缓冲 |
| `agent/subagent.rs` | 子代理运行与续接 |
| `agent/session_control.rs` | 跨会话工具面与请求桥 |
| `agent/tools/mod.rs` | 工具注册表、门控、风险 / 并发声明、执行调度 |
| `agent/tools/workspace.rs` | 文件读写 / 编辑工具 |
| `agent/tools/search.rs` | glob / grep（ripgrep 引擎） |
| `agent/tools/command.rs` | 命令执行与三级风险分类 |
| `agent/tools/kb.rs` | kb_list / kb_search 工具 |
| `agent/tools/web.rs` | web_fetch 与 SSRF 守卫 |
| `agent/tools/web_search.rs` | 搜索引擎出厂表、用户维护存储与解析（引擎可维护） |

### B.3 知识库

| 模块 | 职责 |
| --- | --- |
| `kb.rs` | 知识库编排（树 / 切片 / 检索 / 处理记录 / 镜像） |
| `ingest.rs` | 摄入六步管线、切片、表格 / 列表保护 |
| `fts.rs` | Tantivy 全文索引（CJK bigram、字段加权、相关性门槛） |
| `vecs.rs` | MonaVec 向量索引与精确余弦 |
| `attach.rs` | 会话附件库与 GC |
| `doc/mod.rs` | 文档解析核心、共享表格投影、PDF guarded 提取 |
| `doc/ooxml.rs` | docx / pptx 解析 |
| `doc/pdf.rs` | PDF 分页与书签目录 |
| `doc/spreadsheet.rs` | xlsx / xls / ods 解析与合并单元格 |

### B.4 MCP

| 模块 | 职责 |
| --- | --- |
| `mcp/mod.rs` | 连接池（配置指纹复用 / prune） |
| `mcp/client.rs` | rmcp 客户端、工具映射、调用转发、错误分类 |
| `mcp/config.rs` | MCP 配置落库与旧数据迁移 |
