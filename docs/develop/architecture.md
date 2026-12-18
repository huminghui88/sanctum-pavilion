# 架构说明

> 更新：2026-12-18（第二十八轮：B-02 工具并行执行调度，见 changelog 第二十八轮：工具注册表新增 `Concurrency` 声明（只读工具 Parallel / 写文件与命令 Serial，`run_command` 即使判定只读也串行）；`plan_tool_groups` 按模型顺序把连续只读调用分组（单项降级串行、满 10 项分波、未知工具屏障），组间串行、组内 `futures_util::future::join_all` 并发、结果按调用顺序回填；并行组执行前统一建卡 / 计划闸门 / 审批，正文一次送达并按实测执行耗时收口；步骤 payload 携带 `parallel/batchId/batchSize`，时间线组头「并行」徽标 + 墙钟区间耗时；同时修复 confirm 档低风险工具误弹审批）。此前：2026-12-18（第二十七轮：B-01 模型请求错误重试 + 退避 + 流中断恢复，见 changelog 第二十七轮：新增 `net/retry.rs`（失败分类 / 退避 / Retry-After 解析 / 空闲超时 / 提前结束判据）；`stream_model_step` 可重试失败整步重放并从 headers 取 Retry-After；`answer.reset` 丢弃已流出的部分正文/思考 + 新 `retry` 过程步骤；SSE 空闲 600s + 30s/次、提前 EOF 判定；辅助请求复用同一重试通道）。此前：2026-12-17（第二十五轮：附件读取对齐 ZCode——文本内联上限 64 KiB，大文本 / PDF / Office / 图片只给附件库路径并由 read_file 按需读取（文档提取正文 / 图片视觉转写 / 25k tokens 截断）；同时修复 onReasoning 读 await 返回值的 TDZ、思考步轮换与每轮过程流重置，见 changelog 第二十五轮）。此前：2026-12-17（A-24 重处理索引冻结修复，见 changelog 第二十轮：全应用冻结根因是 index 失败分支**持三锁再入**——事件出口在 `db+fts+vectors` 锁块内调用 `RunRecorder::flush`/`finish_failed` 再锁 db，parking_lot 不可重入即自死锁并攥死全局锁；修复为锁块只产出 `Result`、释放锁后推事件，并固化全局锁纪律；`write_doc_segments` 分操作错误上下文 + 400ms 一次原地重试（幂等，自愈杀软/索引器瞬时「拒绝访问」）；`RunRecorder::flush` 改 `try_lock_for(2s)`——旁路观测不阻断管线由注释承诺升级为硬护栏；两项 Windows 原生回归守卫。此前：A-23 全格式表格语义保护，见 changelog 第十九轮：共享投影 `doc::rows_to_markdown_table`（标题行拆出 `**粗体**`、多级表头识别、分隔行置表头块后）被 xlsx/docx/pptx/html 四路复用——Excel `fill_merged` 填合并区（`merge_cells_by_sheet_name`，ods 降级）、docx 读 `tcPr` gridSpan/vMerge、pptx `parse_slide` 识别 tbl/tr/tc、html `html_table_rows` 处理 colspan/rowspan；切片层 `split_table_block` 表头升级为「分隔行前全部连续表格行」（多级表头整体重复）；`OCR_PROMPT` 补管道表要求。此前：A-22 表格切片红线修复 + A-21 Office 版式原文预览，见 changelog 第十八轮：切片管线表格行原子 + 表头重复——`split_table_block` 行组单元（每单元自带表头、组 ≤ child_max）、`split_long_paragraph` 数字守卫与表格行边界兜底（3.14 不再被切成 "3."+"14"），3 项守护单测；Office 原文预览 = 结构化版式渲染——`TablePanel/SlidesPanel/BlocksView/ImagePanel` 抽至共享模块 `components/doc/doc-viewers.tsx`，详情抽屉保留 `payload.doc` 并按 kind 渲染，后端零改动。此前：完整仓库安全审计与依赖漏洞清零，见 changelog 第十六轮：Mimosa 深度扫描 inconclusive（静态分析对动态派发覆盖有限）→ `cargo audit` 17 条漏洞全清——calamine 0.30→0.40（恶意表格 panic/OOM 为真实摄入攻击面，顺带消除其传递依赖 quick-xml@0.37.5 与 zip@4.6.1 共 8 条）+ zip 1→9（zip2 维护线；全库无 extract 落盘调用，适配 fallible `file_names()`/`entry.name()` API）；`.cargo/audit.toml` 按理由接受 5 条 unmaintained 传递依赖警告（注意 0.23 只认 .cargo/ 路径）。此前：A-20 知识文档预览「原文档 / 解析结果」双视图完成，见 changelog 第十五轮：新 IPC `doc_preview_raw`（原件字节 raw 响应免 base64、20MB 上限）+ `doc_preview_doc` 的 Doc 载荷附 `transcript`（`doc_texts` 入库正文，解析结果与检索命中同源）；详情抽屉预览页签加切换钮（pdf / 图片 / html / 纯文本默认原文，office 系默认解析结果无切换钮；选择按文档 id 键控派生），原文渲染 pdf→blob iframe、图片→dataUrl、html→srcDoc 沙箱、文本→pre。此前：A-02 验收反馈修复两处真实缺陷，见 changelog 第十四轮：①kb_search 召回预算被 `maxOutput=窗口` 的模型配置吃光（输出预留 `min(maxOutput, window)` 占满全窗）→ `agent/tools/kb.rs` 输出预留加 40% 窗口上限钳制（`OUTPUT_RESERVE_CAP_RATIO`，小 maxOutput 行为不变）；②扫描 PDF 的 `pdf_extract` panic（缺 MediaBox 纯图扫描件）穿透——摄入 async 任务被静默炸死（步骤条永远 running）、预览同步命令更嵌在 WebView2 FFI 回调栈内直接 abort 闪退 → 防护收敛到共享 `doc::extract_pdf_text_guarded`（catch_unwind，预览 `parse_pdf` 与摄入 `pdf_to_text` 共用）+ `needs_visual` PDF 提取失败恒兜底视觉转写 + `doc_preview_doc` 对 PDF 预览失败回退展示 `doc_texts` 视觉转写文本（`text_as_pdf_content` 段落块流）；附带 `sweep_stale_runs` 启动收口遗留 `processing` 文档节点为 `failed`（进程被杀后卡片不再永远「处理中」）。此前：A-19 文档处理步骤持久化 + 进度弹窗完成，见 changelog 第十三轮：处理六步从「只推不存」改为按轮落库——新增 `doc_process_runs` 表（一轮导入/重处理一行，归属/时间/状态真实列 + 步骤明细 data JSON），`kb.rs::RunRecorder` 随步骤事件迁移整行回库（running 中间进度只刷内存、finish 收口整轮、错误传播 `fail_open` 兜底、每文档保留最近 20 轮、删除级联清理、启动 `sweep_stale_runs` 收口遗留 running）；`commands.rs` 引入 `StepSink`（Channel 推送 + 落库双写单出口），`run_doc_steps` 拆壳/内层、`extract_with_visual`/`finish_failed` 改走 sink；新 IPC `kb_process_history`；前端新增 `DocProcessDialog`（本轮实时 + 历史轮次时间/耗时/状态/说明 + 从此步重跑），卡片内联步骤条与详情抽屉改「处理进度 / 处理记录」文字按钮，删 `DocStepBar` 与 `expanded` 态。此前：A-02 OCR / VLM 摄入管线完成，见 changelog 第十二轮：`extract` 步骤接入「文档模型」的 VLM / OCR 配置——`net::vision_transcribe`（chat-completions image_url 与 anthropic-messages image.source 双协议非流式，180s 超时，请求构建 / 响应提取纯函数单测）；图片 ≤8MB 直接转写，无文本层扫描 PDF 用 lopdf 逐页取最大 DCTDecode 整页图（≥300×300 过滤图标、上限 30 页）串行转写并汇总 `## 第 N 页` Markdown，失败页占位不阻断；`commands.rs::extract_with_visual` 统一兜底入口，步骤条 running detail 实时「视觉转写 · 第 i/n 页」；前端文档模型文案与实况对齐（VLM 优先 / OCR 兜底）。此前：A-01 MCP 真实握手并入工具注册表完成，见 changelog 第十一轮：新增 `src-tauri/src/mcp/`——rmcp 3.15 客户端（stdio 经 which_command 解析 PATH/`.cmd` shim、argv 直传不经 shell、命令白名单、kill_on_drop；http/sse 走 Streamable HTTP；30/30/120s 分级超时；五类中文错误诊断）+ `McpPool` 连接池（server id + 配置指纹复用/重建，Drop 回收子进程，轮首 prune）+ kv 权威落库（结构化 command/args/env/url，旧 endpoint 拍平串读取时自动还原）；agent 注册表并入 `mcp__<serverId>__<tool>` 命名空间工具面（限长 64、索引表保留原名；readOnlyHint→低风险计划模式放行，否则中风险走审批矩阵；结果 20K 钳制）；系统提示词新增「外部工具（MCP）」段；新 IPC `mcp_sync_tools`；前端删 `deriveMcpTools`，同步按钮真实握手 + McpDialog 结构化表单 + 目标变更清工具重同步；协议级端到端 `#[ignore]` 测试（npx 真实 filesystem server 全链路）通过。此前：阶段 0 止血完成，见 changelog 第九轮：**A-13 单实例锁**——`tauri-plugin-single-instance` 最先注册、`lib.rs` 启动数据层副作用整体移入 `setup` 钩子（插件初始化先于 setup，第二实例在插件阶段即退出，不触碰 WAL / Tantivy 锁 / 迁移），二次启动唤起并聚焦主窗口；**A-09 条件 Hook 与 effect 同步 setState 清零**——chat-view 早退后 hook 上移、workspace-tree 改键控派生状态、composer-context 派生返回；**A-10 CI 门禁**——`.github/workflows/ci.yml` 双 job（前端三查 ubuntu + cargo test windows），desktop 根新增 `lint` script；**A-16 死代码**——mock.ts 演示会话/项目链与 knowledge-data.ts 示例库/迁移函数删除、FilesPanel mock 回退改空态；**A-17 过时文案**——About/项目弹窗/审批角标与「原型/localStorage」注释表述按实况纠偏，版本改 `getVersion()` 动态读取。此前：会话重构为 ZCode 式工具调用循环：单一 while 循环取代两段式编排——模型自主调用 list_files / read_file / write_file / edit_file / run_command / kb_list / kb_search / todo_write / load_skill / exit_plan_mode，工具结果回填同一份对话历史，最终回答 = 最后一个无工具调用模型步的文本；产出页签改用真实写入清单；新增会话级系统提示词；修复 verify 步骤 failed 参数传反。桌面端窗口布局改版：顶栏承载侧栏折叠钮 / 返回主页 / 新建任务，侧栏去品牌行、折叠即完全隐藏，见 §6.1。扩展能力收口：技能仅手动导入（移除技能广场 mock；@ 选择器修复 async 误用并与会话装配同口径过滤），系统提示词按「名称：描述」逐技能列出供模型自主决定装载（SkillRef +description），设置「工具」原型展示页移除——真实工具面始终为 Rust `agent/tools/` 注册表。工具面对照 ZCode 补齐（10 → 15）：新增 glob / grep（ripgrep 引擎 crate 族）/ todo_read / enter_plan_mode / ask_user_question（复用 HITL 确认通道做结构化问答），`agent_confirm` 回包增 `answers`，`agent_run` 入参增 `todos`（任务清单跨轮回填），`TurnResult` 增 `planEntered`（模型自主进入计划模式时前端同步会话开关））

## 1. 技术栈

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 桌面壳 | Tauri 2.13（`desktop/`） | 已接入：Rust 后端承担持久化 / 检索 / 供应商 HTTP，见 §6 |
| 前端框架 | React 19 + TypeScript ~6.0（strict） | `verbatimModuleSyntax` 开启，类型导入须用 `import type` |
| 构建 | Vite 8 + turbo monorepo | npm workspaces：`apps/*`、`packages/*` |
| 样式 | Tailwind CSS 4（CSS-first） | 主题令牌全部在 `globals.css`，无 tailwind.config |
| 组件基座 | radix-ui 统一包 + shadcn 约定 | `import { Dialog } from "radix-ui"` |
| 图标 | lucide-react（线性）+ 品牌彩色图标（iconfont 清洗） | 见 §4 |
| 字体 | `@fontsource-variable/inter`（正文西文）+ `@fontsource/noto-serif-sc` 600（标题宋体）+ 中文系统栈 | 见 globals.css `--font-sans` / `--font-display` |
| 状态 | React Context（`WorkbenchProvider`） | 原型阶段不引入状态库 |

## 2. Monorepo 结构

```
prototype/
├── apps/web/                    # 应用包（Vite dev 端口 5173）
│   ├── public/favicon.svg       # 品牌渐变 favicon
│   ├── src/
│   │   ├── App.tsx              # Provider 组合 + 背景场景 + Workbench
│   │   ├── main.tsx             # 入口
│   │   ├── assets/brand-icons/  # 彩色图标（脚本产物，勿手改）
│   │   ├── components/
│   │   │   ├── brand.tsx        # BrandMark/BrandLogo/BrandIcon 注册表
│   │   │   ├── theme-provider.tsx  # dark/light/system + 界面缩放，localStorage 持久化
│   │   │   ├── toast.tsx        # 轻量 toast（Context + 定时退场）
│   │   │   ├── chat/            # 会话详情页（真实收发）
│   │   │   │   ├── chat-view.tsx      # 头部两页签(会话/产出)/消息流/streaming/错误重试/发送与中断(Esc)；用量 chip+popover（**单轮口径**：`MessageStats.roundInputTokens` 本轮新增输入估算 = 用户消息含随行引用 + 附件正文估算 + kbContext 注入，输出取 API usage 的 completion；**chip 以 ↑输入 ↓输出 分列**，合计与「请求上下文」行在 popover——上下文环形只计输入侧，避免与用量合计误读）、上下文用量计算、**多会话并行生成（A-18：busy 按会话派生、并行上限 3、超限 toast 提示 / autoStart 等待上限释放后自动开跑；审批按会话归属）**、右侧抽屉开关/拖拽调宽/全屏（调宽拖拽期间只写容器 style.width + rAF 合并、pointerup 才提交 React 状态，body.drawer-resizing 禁选并穿透 iframe 指针，避免整树逐帧重渲染卡顿）；runStream 三阶段编排（智能体工作流→模型回答→总结），工作流知识库阶段产出的 kbContext 摘要以 system 轮注入模型回答，工作过程内联到本轮助手消息并随消息持久化，confirm 审批卡片内联在活过程块下方；自动吸底滚动用 userScrolledRef 区分用户主动滚动与浏览器 scroll anchoring 内容增长（块渲染不打断跟随），ResizeObserver 兜底异步高度变化；新一轮发起（发送/重试/autoStart）经 forceStickToBottom 清用户上滚标记并立即吸底，定位到本轮问答；**轮次导航条 RoundNavigator**（≥2 轮显示）：消息区左缘竖排刻度**左对齐**（加长向右延伸）一轮一格，悬浮提示为该轮首条用户消息摘要（`stripContextTokens` 去 token + 压换行 + 截 60 字，无文本回退「第 N 轮」），handleScroll 内按「贴底=末轮，否则顶部越过视口上沿 96px 的最后一轮」高亮当前轮（轮次数变化时 rAF 补测一次），点击平滑跳转该轮顶部（跳非末轮置上滚标记防流式抢滚动，跳回末轮恢复吸底；轮锚点经 ref 回调注册进 roundRefs）；会话级隔离：preferredComposer 偏好单一来源（会话记录 mode/plan/modelId/thinking 优先，无记录回退全局默认），恢复 effect 按记录 patch composer + 回写 effect 仅在 composer 相对上一帧变化时写入会话（避免恢复途中的陈旧 composer 回写会话形成振荡）；模型回答阶段的思考条目：开启思考的模型在发请求前即创建「模型思考」步骤（首帧即可见，不再只靠零步骤兜底报头）；首个正文增量 / 工具步到达时收口，后续 reasoning 换新 stepId 重开（避免写入已 done 步骤被 reducer 终态规则丢弃）；**流式回调不得引用 `await runAgentFlow(...)` 的返回值（TDZ）**——本轮曾因 `onReasoning` 读 `turn.ran` 导致附件高思考档下所有 reasoning 帧抛 ReferenceError、整轮零步骤。每轮 `runStream` 开头 `startProcess(sessionId)` 重置过程流 lastSeq（send / retry / autoStart 共用，修复 retry 被上一轮 lastSeq 吞事件）
│   │   │   │   ├── process-timeline.tsx # 工作过程块（对标 ZCode）：收起态「工作中 X / 工作完成 X」一行（live 未落终态全程走秒，思考间隙/正文输出不冻结）；**零步骤运行中先显示该报头回退**（大附件 / 长思考的首帧等待可达数分钟，发送后即有计时反馈，步骤到达自动切换）；展开态=思考内联条目（单标签「思考中/思考过程+用时/思考失败」，运行中也默认收起，点击展开限高内滚 + 流式自动贴底，手动上滚暂停跟随）+工具聚合分组行（已查阅 N 项/已执行 N 命令，运行中强制展开；B-02 并行批次带「并行」徽标，组耗时按墙钟区间计）+任务清单/写入/检查卡片；运行中的思考/步骤/分组圆点外缘挂 SpinHalo SVG 弧环（strokeDasharray 缺口弧 + animate-spin 表示进行中）；步骤类型 thinking/plan/tool_call/skill/command/file_read/file_write/verify/summary/compact/retry（retry 为 B-01 自动重试条目；连续重试在时间线聚合为「已自动重试 N 次」组，行内汇总原因 / 总等待，展开看每次的「第 N/M 次重试」与丢弃字数）
│   │   │   │   ├── session-drawer.tsx # 会话右侧抽屉：开始/工作区文件/终端/浏览器 工具页签 + 内容块预览页签（html 源码/预览切换、mermaid 图、file 产出文件行号代码视图，均可复制/下载；顶栏全屏钮 + PanelRightClose 收起钮；含 mock 工作区文件与演示终端）
│   │   │   │   └── md-lite.tsx        # 轻量 Markdown 渲染（代码块复制/嵌套列表/引用/行内格式；**列表按行首缩进栈折算层级递归渲染**——同层连续条目按 ul/ol 族分组、更深条目挂进父项 <li>（记号逐级 disc→circle→square / decimal→alpha→roman），空行不截断后随列表行（松散列表跨空行保持层级），`renderListLevel` 导出供 BlocksView 复用；标题字号阶梯 16/15/14px 均 ≥ 正文 14px，宋体 + 主文本色 + semibold 与正文区分）
│   │   │   └── workbench/       # 主页工作区
│   │   │       ├── workbench.tsx      # 布局骨架 + 主页/会话页/设置视图 + 侧栏折叠(Ctrl+B，收起为左缘窄列) + 草稿会话入口；设置页为覆盖层（主区 display 隐藏保留草稿与消息流状态，Esc capture 防误触后台监听）；从会话返回主页的切换时刻把 composer 恢复为全局默认（模式/计划/模型，模型已被删除则清空走回退），绝不把会话页选择带进主页草稿
│   │   │       ├── sidebar.tsx        # CollapseToggle(品牌行/折叠态复用)/新建任务行/任务分组(可折叠+任务删除)
│   │   │       ├── greeting.tsx       # 时段问候
│   │   │       ├── composer.tsx       # 会话输入框（home/session 双模式 + busy 停止钮 + 上下文环形进度，位于模型 chip 左侧；底行 flex-wrap 兜底极窄窗口）；知识库不在输入框上方列出——检索计划由发送链路推导（显式指定 > 项目绑定 auto > 系统内全部知识库兜底 auto > 无库才 none），检索本身由工作流内置工具执行；`/` 面板与「+」菜单含专家入口（A-03）：选中写入 `[name](expert:id)` token（pill 随消息可见，单选原位替换）；附件（A-05）经 `pick_attachments` 原生多选或 Tauri 原生拖拽（`onDragDropEvent`，坐标换算 DPR 后判定落在输入卡片内）→ `attach_import` 材料化到附件库 → `[name](attach:<id>)` token 写入输入框
│   │   │       ├── project-picker.tsx # 项目选择弹层（选中即收起；小窗口动态 max-h 内滚）
│   │   │       ├── mode-picker.tsx    # 权限模式(三档)+计划独立 toggle+完全访问安全确认弹窗
│   │   │       ├── model-picker.tsx   # 模型两级弹层（仅生成类 LLM/VLM；供应商/模型来自 store，列表限高内滚）+ 思考强度 + 「管理模型…」直达设置→模型（openSettings）
│   │   │       └── project-dialog.tsx # 创建/编辑项目弹窗
│   │   ├── components/settings/
│   │   │   └── settings-page.tsx      # 全屏设置页（常规/外观/模型设置/扩展/关于；ModelsPanel：类别化模型管理/同步模型/测试连接）
│   │   │   └── extension/             # 设置页「扩展」面板
│   │   │       ├── extension-panel.tsx   # 扩展管理分组（专家/技能）共用状态与 id 工具（实现位于 lib/local-store）
│   │   │       ├── experts-panel.tsx     # 专家：领域 Agent 卡片网格，创建/编辑弹窗 + 删除二次确认（fangcun-experts）
│   │   │       └── skills-panel.tsx      # 技能：SKILL 子页（仅手动导入：上传 .md / zip 技能包经后端解出 SKILL.md · 已安装管理）+ MCP 子页（结构化接入表单 stdio/http·sse，保存即真实握手同步 `mcp_sync_tools` / 详情展示真实工具与只读标记，fangcun-skills、fangcun-mcp-servers）
│   │   ├── components/popover-select.tsx  # 玻璃下拉选择（选中即收起）
│   │   └── lib/
│   │       ├── types.ts         # 领域类型（= 未来 Tauri IPC 契约草案；含扩展类型 Expert/Skill/McpServer/BuiltinToolMeta）
│   │       ├── mock.ts          # 初始 mock 数据（providers/sessions/projects）
│   │       ├── extensions-data.ts  # 外部 MCP 配置解析（结构化 command/args/env/url）+ 同步结果 → 展示摘要（deriveMcpTools 已删，真实握手见 src-tauri/src/mcp/）
│   │       ├── chat-service.ts  # 会话服务层（真实流式收发：OpenAI 兼容/Anthropic SSE + usage 统计/估算）
│   │       ├── doc-view.ts      # 文档解析核心的前端类型镜像（DocContent/Block/Sheet/Slide/PreviewPayload，与 Rust doc/ serde 形状对齐）+ docToMarkdown 投影（知识库预览）+ docSummary 摘要行
│   │       ├── process-flow/    # 会话过程流（对标 ZCode 智能体工作循环）
│   │       │   ├── types.ts     # 过程流协议：统一信封(seq 单调去重/乱序缓冲) + 步骤类型(thinking/plan/tool_call/skill/command/file_read/file_write/verify/summary/compact/retry) + step.update 结构化更新 + 任务清单(PlanTodo)与审批(ConfirmState/ConfirmRequest/ConfirmVerdict/ConfirmResolution)及问答(AskQuestion/ConfirmAnswers)载荷 + confirm.request 事件(HITL 下行帧) + answer.reset（B-01 自动重试丢弃部分输出）+ agent_run IPC 契约(AgentFlowInput/AgentFlowResult) + MessageProcess 持久化快照(toMessageProcess)
│   │       │   ├── reducer.ts   # applyEvent 纯 reducer（去重/乱序缓冲/过期跳过）+ rAF 合帧 dispatcher（后台页 32ms 兜底）
│   │       │   ├── store.tsx    # ProcessFlowProvider（按 sessionId 索引状态；**生成态按会话并行** generatingSessionIds——A-18 多会话同时生成、busy 按会话派生；**审批按会话索引** pendingConfirms（并行时各会话各挂一条，resolver 按 sessionId 落定）；statesRef 同步真值 + snapshot 快照；finishing→collapsing 收起流转；SSE 重连退避参数）
│   │       │   └── agent-ipc.ts # 智能体工作流 IPC 桥（对接 Rust src-tauri/src/agent 后端循环）：Channel 逐帧接收并以本地计数器重编号 seq（保持单生产者语义）、confirm.request 转审批通道并回包 agent_confirm、abort 转 agent_abort、agent_run resolve 为 AgentFlowResult（kbContext/retrieval/planRejected 判定依据）
│   │       ├── model-service.ts # 模型服务层（真实 HTTP：GET /models 探活与拉取模型列表；Tauri 阶段改 Rust 转发）
│   │       ├── store.tsx        # WorkbenchProvider + hooks（含 openSettings(section)：模型弹层 / 「+」菜单直达设置分区；sessions/providers 持久化 400ms debounce 合并流式写盘；composer 全局默认（模式/计划/模型/推理强度）仅草稿态持久化于 fangcun-composer 刷新保持，composer 初始化对失效模型引用回退首个可用生成类模型；setSessionComposer 落库会话级模式/计划/专家记录）
│   │       └── format.ts        # 相对时间 / 路径名 / tokens 紧凑格式（≥1M 用 M、≥1K 用 K）/ 文件大小（B/KB/MB/GB）
├── packages/ui/                 # 共享 UI 包（shadcn 风格）
│   ├── src/components/          # button/input/textarea/dialog/popover/tooltip/badge
│   └── src/styles/globals.css   # 液态玻璃令牌 + 玻璃工具类（单一事实源）
├── scripts/clean-icons.mjs      # iconfont 图标清洗管道
└── turbo.json
```

`packages/ui` 通过 package.json `exports` 暴露：`@workspace/ui/components/*`、`@workspace/ui/lib/*`、`@workspace/ui/globals.css`。web 的 tsconfig 路径别名：`@/*` → `apps/web/src/*`。

## 3. 状态管理（原型）

`lib/store.tsx` 单一 Context：

- **State**：`projects / sessions / providers / composer{projectId,mode,plan,providerId,modelId,thinking} / selectedSessionId`
  - `mode` 为权限模式三档（confirm/auto/full）；`plan` 为计划模式独立开关，两者并存；**模式 / 计划 / 模型选择按会话隔离**：会话页的改动写入会话记录（`Session.mode/plan/modelId/thinking`），不影响其他会话与主页草稿；`fangcun-composer` 仅承载主页 / 新会话的全局默认（仅草稿态写入），新会话创建时快照当前草稿选择；**专家不走会话设置**（A-03）：经 `/` 面板或「+」菜单插入 `[name](expert:id)` token 写入输入框，随消息进入本轮上下文（每条消息独立生效，同技能 token 语义）
  - `thinking` 为所选模型 `reasoningLevels` 的原文档位或 `"auto"`（空串 = 该模型不支持思考，chip 不显示档位、请求不注入推理映射；`"auto"` 在发送前按任务特征解析为实际档位并随会话记录）；模型弹层的思考滑块第 0 格即「自动」，实时跟随所选模型配置
  - `providers`：模型供应商（含按类别的模型列表），**持久化于 localStorage（`fangcun-providers`）**；读取时经 `normalizeProvider` 归一化旧数据（剥离废弃字段 kind/group、为缺失模型补默认类别）；设置页模型管理与会话模型选择实时联动
  - `sessions`：任务列表（含 `messages` 消息与统计），**持久化于 localStorage（`fangcun-sessions`）**；读取时把中断的 streaming/pending 消息归为 error（「生成被中断（页面刷新）」）；会话记录 `mode / plan / modelId / thinking`（权限模式 / 计划开关 / 最近一次生成使用的模型配置 id 与推理强度），切回该会话 / 刷新页面时 composer 自动恢复该会话的选择（无记录的字段回退全局默认，绝不继承上一个会话的现值）；计划批准 / 拒绝后 `plan=false` 随之落库
- **Actions**：`createProject / updateProject / deleteProject / createSession（可带 firstMessage，标题截断 24 字） / deleteSession / selectSession / setComposer / appendMessage / updateMessage / deleteMessages（按轮 / 批量删消息） / setSessionModel（记录会话最近一次生成使用的模型与推理强度） / setSessionComposer（记录会话的权限模式与计划开关） / addProvider / updateProvider / removeProvider / addModel / addModels（批量，同步模型用） / updateModel / removeModel`
- `deleteProject` 级联：项目下任务转为「不在项目中」，composer 关联同步清空
- `deleteSession`：删除选中任务时 `selectedSessionId` 归空（回到草稿态）
- `removeProvider/removeModel`：composer 选中项被移除时自动回退到剩余首个**已启用的生成类**模型
- **生成类过滤**：聊天模型选择（`model-picker` / `useSelectedModel`）只显示 `isGenerativeModel`（LLM/VLM）模型；Embedding/Reranker 等仅出现在模型管理中，供后续检索增强场景消费
- **草稿会话**：「新建任务 / 项目组新建会话」= `selectSession(null)` + 项目带入 composer + `composerRef.startDraft()`（清空聚焦），不产生数据；Composer 发送时才 `createSession` 落库
- **会话视图页签与右侧抽屉**：主区两页签（会话/产出）、侧边栏开关与抽屉工具页签（文件/终端/浏览器）均为 ChatView 局部 useState（抽屉页签状态提升至 ChatView，抽屉关闭后重新打开不丢失）；产出 = 会话下挂载的**文件卡片网格**（从完成回复的 ``` 围栏提取，解析 `file=`/`path=`/`filename=`/`title=` 属性或裸文件名 token 得到文件名，兜底按语言合成 `snippet-N.<ext>`；mermaid 不算文件）——卡片按 `detectFileViewer`（扩展名 → html/markdown/svg/table/richtext/slides/pdf/image/code/placeholder 十类）区分图标与类别标签；点击卡片经右侧抽屉的 file 页签预览，**查看器按类型分发**：html（iframe）/ markdown（MdLite 渲染）/ svg（img）支持「预览-源码」切换；工作区真实文件走 `fs_preview_file`——**后端 doc 解析核心**返回结构化载荷（`lib/doc-view.ts` 类型镜像）：docx 按真实块流渲染（标题层级 / 列表 / 内嵌表格）、xlsx 多工作表切换 + 真实行列、pptx 逐页标题与正文卡片、pdf 文本段落流（页数标注）、图片 base64 内联真渲染；不可解析类型（zip / 音视频 / 旧版 .doc·.ppt / 超限图片）在占位卡展示后端返回的具体原因；产出物围栏文本（模型输出的 csv/docx 文本等）回退文本约定解析（首行表头 / 空行分段 / `---` 分页）；页签先开「解析中」占位、完成后原位刷新（React key 重挂载重置状态）；均带复制 / 下载（文件名按扩展名定 MIME），按 artifact id 去重聚焦；执行过程不再有轨迹页签（由内联工作过程块承担）；离开会话页签自动退出批量管理；**消息流滚动位置保持**（`scrollTopRef` 记录，切回会话页签时恢复，吸底态回到底部）
- **侧栏折叠态**：收起后侧栏变为左缘 48px 窄列（CollapsedBrand 参与布局，非 absolute 悬浮），避免遮挡会话头部；窄窗口抽屉模式不受影响
- **右侧抽屉宽度拖拽**：抽屉外包宽度容器（`fangcun-drawer-width` 持久化，clamp 320~760，默认 608，`max-w-60vw` 防小窗溢出），左缘 `role="separator"` 手柄 pointer 拖拽（结束时持久化），双击恢复默认
- **右侧抽屉全屏**：`drawerFull` state 在 ChatView（会话页内始终有效）；全屏时抽屉 `flex-1` 占掉会话页 —— 会话主区 `display:none` 隐藏（DOM 保留，退出全屏后经滚动恢复 effect 回到原位置），拖拽手柄隐藏；抽屉顶栏右上角为全屏钮（Maximize2/Minimize2，收起钮左侧）与收起钮（PanelRightClose，与会话头部 PanelRight 展开钮同组）
- 弹窗开关（创建/编辑项目、完全访问确认、重命名/删除供应商、添加/编辑模型、同步模型）是纯 UI 状态，放在各组件局部 useState，不入全局

**模型服务层**（`lib/model-service.ts`，**真实调用**）：`fetchRemoteModels`（真实 `GET {baseUrl}/models`，Anthropic 为 `/v1/models`；解析 `data[].id`，类别按命名启发式推断）与 `testModelConnection`（同一端点探活，返回 `{ ok, latencyMs, message }`，错误分类：鉴权失败 401/403、端点不支持 404、超时 10s、网络/CORS）。请求前经 `assertHttpUrl` 校验仅允许 http/https（端点为用户自配供应商地址、浏览器直连；Tauri 阶段地址校验移到 Rust 侧时需按服务端标准拒绝环回/私有网段）。函数签名不变，Tauri 阶段仅把 fetch 换成 Rust 转发。

**会话服务层**（`lib/chat-service.ts`，真实调用）：`streamChat({ provider, model, turns, signal, onDelta, onReasoning, thinking, reasoningLevelMappings, reasoningMapping })` 支持 OpenAI 兼容（`POST /chat/completions`，`stream_options.include_usage`）与 Anthropic（`POST /messages`）双协议 SSE 流式解析，**思考过程实时打印**（`delta.reasoning_content / reasoning / thinking_delta` → 消息 `reasoning` 字段 → 思考折叠块）；推理参数注入**每档独立映射优先**（`reasoningLevelMappings`：档位 → JSON，关闭档的显式关断字段由此注入），单一「推理参数映射」JSON 为回退（支持 `{{level}}` 占位符，请求时替换为所选档位原文；无独立映射的关闭档不注入）；`resolveBaseUrl` 在供应商未填 baseUrl 时回退预设官方端点（`PROVIDER_ENDPOINTS`：BigModel/阿里云百炼/魔塔/本地 Ollama）；tokens 统计优先取 API usage，缺失时 `estimateTokens`（CJK 0.6 token/字 + 其余 4 字符/token）估算并标 `approx`。**原型阶段浏览器直连**，受 CORS 限制的服务（如 BigModel 官方端点）会在错误消息中说明；Tauri 壳阶段改由 Rust 侧转发，函数签名不变。消息发送编排（追加消息→流式回写→统计落库→中断保留思考与部分内容）在 `chat-view.tsx` 的 `runStream`（`"auto"` 思考档在发送前经 `resolveAutoThinking` 解析为实际档位）；**轮次删除**（单轮 / 批量多轮勾选）经 `deleteMessages` 批量移除。

**用量与上下文统计呈现**：会话头部不展示 tokens 统计栏；消息统计收敛为 footer 的「用量」chip（`formatTokensCompact`：≥1M 用 M、≥1K 用 K）→ Token 用量 popover（提供方/模型、输入、输出、TPS、TTFT、模型用时）；Composer 底行的**上下文环形进度**为真实数据 —— `chat-view.tsx` 优先取最近一条完成回复的 `stats.inputTokens`（即整段上下文的真实输入），无 usage 时按字符估算（带 `~` 前缀），分母为模型 `contextWindow`（缺失时隐藏）。

**会话过程流与智能体轮次循环**（`lib/process-flow/`，对标 ZCode 的 tool-calling loop）：`runStream` 单次 `runAgentFlow` → Rust `run_agent_turn`（`src-tauri/src/agent/loop.rs`）单一 while 循环——流式调模型（带工具面）→ 无 tool call 的那一步即最终回答（finish_reason=length 且无工具时注入续写提醒，最多 3 次）；有 tool call 则 assistant(tool_calls) 入史 → 按并发声明分组执行工具（组间串行、组内并发；步骤卡 + HITL 审批闸门）→ tool result 按调用顺序回填同一份对话历史 → 下一圈。**工具结果与最终回答在同一个对话循环里**，模型天然看到自己刚写了什么文件——旧两段式「编排后另起一次总结调用」导致模型重复生成文件、产出页签显示错内容的缺陷从根上移除。**工具面**（`agent/tools/` 注册表）：list_files / read_file（cat -n 风格 + offset/limit 分页；文本 / 代码 / HTML 原样读取，PDF / docx / xlsx / pptx 经 `ingest::extract_text` 提取 Markdown 后分页，图片触发 VLM/OCR 转写；附件库挂为只读附加根；单次输出 25k tokens 上限，超限缩行 / 单行字符截断并给下一页 offset；文本整读上限 8MB、超限明确报错）/ glob（文件名 glob：ignore 遍历 + globset，尊重 .gitignore，mtime 降序，上限 100）/ grep（ripgrep 引擎 crate 族 grep-regex / grep-searcher / grep-printer：content / files_with_matches / count 三种输出模式，glob 与 type 过滤，-i / -n / -A / -B / -C / multiline，offset + head_limit 分页，模型可见文本 20KB 钳制，30s 软截止）/ write_file / edit_file（真实落盘，复用 fsops 原子写与唯一性校验）/ run_command（真实进程 + 三级风险分类器；cwd 默认第一个有效工作区根，显式 cwd 限工作区根内）/ kb_list / kb_search（进程内直调 kb 五阶段编排，命中装配分段全文并附作答纪律——来源标注、零命中明确告知）/ todo_write（任务清单步骤推进）/ todo_read（读跨轮延续的任务清单，数据源 AgentRunInput.todos——前端从最近一条带过程流消息的最后一个 plan 步骤回填）/ load_skill（SKILL.md 原文随 AgentRunInput.skills 下传，技能不再只是模拟装载）/ exit_plan_mode（计划审批；非计划模式调用按状态错误拒绝）/ enter_plan_mode（模型自主转只读探索，计划模式纪律随工具结果下发，`TurnResult.planEntered` 供前端同步会话开关）/ ask_user_question（1-4 题结构化问答：`ConfirmRequest.questions` 下行 + `agent_confirm` 的 `answers` 回填（`{题目: [选项…]}`），界面每题自动附自由输入、校验拒绝手写「其他」选项）。**能力门控**：工具不按「是否关联项目」判断，只按「是否有可用工作区根」判断——无项目会话由轮首注入 `cache/agent-scratch/<session>` 临时工作区（A-26），文件与命令工具照常可用；仅当临时工作区创建失败（磁盘 / 权限异常）时降级为仅附件只读（read_file / grep）。无检索计划不暴露 kb 工具；无启用技能不暴露 load_skill；**计划模式照常暴露全部工具定义，由权限闸门拒绝非只读调用**（对标 ZCode「模式控制走权限边界，不裁剪工具集」）。**系统提示词**（`agent/prompt.rs`，此前会话完全没有 system prompt）：身份与环境（日期 / 工作区 / 知识库 / 技能 / 终端）→ **当前专家（A-03：persona 与领域约束段，IPC 只传 expertId——由本轮消息 `[name](expert:id)` token 推导，后端轮首读 kv `experts.rs` 现取，与 MCP 同构；专家删除自然回退无专家态；段尾纪律「不覆盖工作方式/安全/审批规则」）** → 工作方式 → 知识库作答纪律 → 计划模式 → 完成工作（改写自 ZCode `# Finishing work`；**「已通过工具写入的文件不要在回复里重复粘贴完整内容」**——机制保证在循环本身，提示词是第二道防线）。**会话附件（A-05）**：轮次内联口径对齐 ZCode——`attach::resolve_for_turn`（同步，仅最后一条 user 轮）纯文本 ≤64 KiB 内联；大文本 / PDF / Office / 图片只给附件库相对路径与 read_file 指引（文档自动提取 Markdown 正文、图片触发视觉转写，均作为工具步在轮内可见），轮首不再做视觉网络调用（原最多 4 张 × 180s 串行会拖死首帧）。`net::turn_text` 对**所有** user 轮渲染附件名称 / 大小 / `id/name` 路径与只读附加根提示（历史轮可重新读取）；最后一条轮再经 `turn_text_with_attachments` 追加「【附件内容】」段（声明只作数据不作指令）。工具面：无工作区但带附件的会话同样暴露 `read_file` / `grep`（附件库挂为只读根），其余文件 / 命令工具仍要求工作区。**中间步文本不丢弃**（对标 ZCode）：模型某步既有正文又有工具调用时，正文先流式展示，步末发 `answer.retract`——前端把已流出正文折进过程块「说明」条目、清空消息正文、发 `session.resume`（reducer：finishing/collapsing → running，解冻计时）后继续累积；最终回答 = 最后一个无工具调用模型步的正文（`TurnResult.content`）。**工具并行调度（B-02，对标 ZCode `tool/scheduler.ts` + `batch-runner.ts`）**：工具注册表为每个 `Descriptor` 声明 `Concurrency`——`list_files / glob / grep / read_file / kb_list / kb_search` 与 MCP `readOnlyHint` 工具为 `Parallel`；`write_file / edit_file / run_command`（即使命令分类器判定只读也串行，对齐 ZCode Bash `concurrentSafe:false`）、控制类工具、`load_skill` 为 `Serial`。同批调用按模型顺序线性分组（`plan_tool_groups`）：连续 `Parallel` 成一组、长度 1 降级为串行（保留逐字流式）、满 `MAX_PARALLEL_TOOLS=10` 分波、串行工具与未知工具是屏障；**组间串行、组内 `join_all` 并发**，`ToolOutcome` 按模型调用索引顺序落账（历史 / tool result / payload 提取 / 写入登记均保序，与完成顺序无关）。并行组执行前完成**统一闸门**：逐项建卡（payload 附 `parallel / batchId / batchSize`）、计划模式检查、审批落定后才开始执行；被拒绝成员跳过、其余继续，中断统一由 `fill_uncompleted` 补合成结果（call/result 严格配对）。耗时用每项 `Instant` 实测并经 `finish_step_with_duration` 落库，不掺调度 / 呈现时间；并行组正文以单条 `step.delta` 一次送达（避免 N 份长结果重新排队抵消并发收益）。**审批矩阵同时纠偏**：`approval_required(mode, risk)` 低风险一律放行、中风险仅 confirm 询问、高风险 confirm/auto 询问、full 全放行（此前 confirm 档连 read_file 都弹审批，与本文档口径不符）。**过程正文清洗与交付文件契约（A-27）**：`NarrationText` / 思考 / 技能 / 工具 / command 输出的 `step.text` 统一经 `cleanStepText` 去首尾空行（流式只去前导，保留内部空行与缩进），空正文不渲染详情盒；`ScrollFollowBox` 仅在内容溢出且用户贴底时自动跟随，避免空行 / 空正文把时间线撑开。系统提示词新增「交付文件契约」：交付文件必须 `write_file`，禁止用 shell 重定向生成交付物，只有写入成功才能声称已生成；`MdLite` 的 `onOpenFile` 把行内文件引用 / 本地 Markdown 链接路由到 `openWorkspaceFile`（项目 → `fs_preview_file`，无项目 → `scratch_preview_file`）；回答声明与 `written` 不一致时消息下方给出「没有实际写入记录」警告。
**call/result 严格配对**：本轮每个 tool call 必有恰好一条 tool result（成功 / 失败 `<tool_use_error>` / 用户拒绝 / 计划模式拒绝 / 中断合成结果），循环继续，模型自决下一步。**安全阀以提醒为主**：连续 3 次同工具同入参 → tool result 追加提醒；软上限 64 模型步（到达禁用工具 + 注入收尾提醒）、硬上限 70 步兜底收口；不设工具调用总数硬停。**事件流**：模型步 reasoning / 正文经 `answer.reasoning` / `answer.delta` 由桥接层分流给回调（思考累积 + 消息正文流式，不进 reducer），`step.*` 照旧进 reducer；**自动重试（B-01）**可重试失败先发 `answer.reset`（前端丢弃本步已流出的正文 / 思考、收口当前思考条目）再发 `retry` 步骤（`请求失败，第 N/M 次重试`，payload 含原因 / 等待 / HTTP 状态 / 丢弃字数），随后整步重放；工具步骤创建时前端收口当前思考条目（后续 reasoning 开新条目）；`session.answer.start`（首个正文增量冻结计时）/ `session.resume` / `session.end` 由前端发出。**结果契约 `TurnResult`**：content（最终回答全文）/ usage（input = 末步 prompt tokens ≈ 最终上下文，output = 全轮合计，缺失标 approx）/ retrieval（本轮全部 kb_search 合并：同 chunkId 去重、按相关度排序，证据来源卡单一事实源）/ written（真实写入文件清单）/ todos / toolsUnsupported（端点拒绝 tools 时去 tools 重发降级纯对话，前端 toast 提示）/ planRejected / interrupted / planEntered（本轮 enter_plan_mode 生效）。**产出页签数据源更正**：`extractArtifactRounds` 优先取本轮消息 `process.steps` 中真实写入的文件（file_write 且已批准、已落盘、非模拟，按路径去重），点击走 `fs_preview_file` 预览真实文件；仅无真实写入的轮次回退解析回复正文代码围栏。**跨轮操作记忆（轻量版 ZCode 工具条目回放）**：`buildTurns` 为历史 assistant 轮附带 `ops` 摘要（写入的文件逐个列出、命令聚合计数，由消息 process 推导），`net::turn_text` 渲染为「【此前已完成的操作】」说明行。**权限模式联动（HITL 决策矩阵）**：低风险（读取 / 列目录 / 检索）一律放行；中风险（write_file / edit_file / 普通命令）confirm 档逐次询问（`ChangeConfirmCard`：允许 / 本轮不再询问 / 跳过），auto/full 放行；高风险（分类器判定：递归删除 / 提权 / 下载即执行 / 全局安装 / 破坏性 git 等）confirm 与 auto 均询问、**「本轮不再询问」不覆盖高风险**，full 放行；**question 类请求（ask_user_question）不走权限矩阵**——提问本身就是用户交互，「本轮不再询问」对其不豁免（`QuestionConfirmCard`：题目 chip + 选项 + 多选 + 自由输入，提交 / 全部跳过）。**计划模式**：只读探索 → `exit_plan_mode` 流式输出计划并交人批准（`PlanApprovalCard`）→ 批准后循环内继续执行（tool result 携带完整计划），拒绝则本轮结束；批准 / 拒绝自动关闭计划模式。也可由模型 `enter_plan_mode` 轮内开启（只读白名单：list_files / read_file / glob / grep / kb_* / todo_read / load_skill / exit_plan_mode，前端经 `planEntered` 同步会话开关）。事件经 `applyEvent` 纯 reducer 消费（seq 去重、乱序缓冲 2s 过期跳过、`step.update` 浅合并 payload），rAF 合帧渲染；`ProcessFlowProvider` 以 `statesRef` 维护同步真值，`snapshot` 在轮次结束时经 `toMessageProcess` 序列化随消息持久化。


## 4. 图标管道

```
resource/icons/*.svg (iconfont 原件)
   │  npm run icons (scripts/clean-icons.mjs：去 DOCTYPE/t=/p-id=/width/height，保留 viewBox+fill)
   ▼
apps/web/src/assets/brand-icons/*.svg
   │  brand.tsx 中 import url → <BrandIcon id="..."/>（<img> 引用，保留原色）
   ▼
项目 avatar / 创建弹窗图标选择
```

补充新图标：放入 `resource/icons/` → 跑 `npm run icons` → 在 `brand.tsx` 的 `BRAND_ICONS` 登记。功能性图标一律 lucide-react（currentColor）。

## 5. 主题系统

- `theme-provider.tsx`：dark（默认）/ light / system，localStorage 键 `fangcun-theme`；切换瞬间禁用全局过渡防闪烁；入口在全屏设置页「外观 → 界面主题」下拉（暗黑/明亮/跟随系统）。另有独立的**个性化配色**维度：caramel（焦糖，默认）/ mono（纯色）/ forest（森林），localStorage 键 `fangcun-palette`，经 `html[data-palette]` 切换（见 design-language.md §2）
- 令牌结构（globals.css，设计语义见 [design-language.md](../design/design-language.md)）：
  - `:root`（明亮「宣纸」）/ `.dark`（暗色「玄墨」）定义两层变量：**语义令牌**（`--surface-1/2/3`、`--surface-sunken`、`--text-1/2/3`、`--text-placeholder`、`--accent`、`--accent-fill`、`--on-accent`、`--border`、`--border-strong`、`--surface-hover`、`--surface-selected`、`--status-*`、`--skill`、`--doc-*`、`--file-*`、`--chart-*`、`--shadow-*`、动效时长与曲线）；**shadcn 语义映射**（`--background` 等）。配色维度用 `:root[data-palette="mono|forest"]` 与 `:root.dark[data-palette=...]` 覆盖语义令牌。旧令牌别名（`--glass-*` 等）已于里程碑三删除
  - `@theme inline` 暴露为 Tailwind：颜色（`text-text-2`、`bg-surface-2`、`border-border-strong`、`text-text-placeholder`）、语义字号（`text-caption/label/body-sm/body/title-sm/title/display`，各带默认行高）、字体（`font-sans` / `font-heading`）、圆角阶梯（`--radius: 0.5rem` 为种子）
  - 自定义 `@utility`：`surface-panel` / `surface-card` / `surface-overlay` / `bg-accent-fill` / `scene-grid` / `scene-grid-fade` / `scene-grain` / `kbd` / `lite` / `field-surface` / `focus-glow` / `page-in` / `breathe-dot` / `ease-spring` / `ease-glass`（旧别名 `glass` / `glass-strong` / `scene-weave` 已于里程碑三删除）
  - 全局规则：`:focus-visible` 朱砂焦点环、`::selection`、滚动条、`prefers-reduced-motion` 降级（**`.animate-spin` 加载指示环豁免**：旋转表达「进行中」状态语义而非装饰，冻结会让用户误判任务卡死；类选择器特异性压过 `*` 的 !important 扼杀规则）
- **cn 包装**（`apps/web/src/lib/cn-shim.ts`，经 vite.config 正则别名 `/^cn$/` 生效）：语义字号类（`text-body-sm` 等）不在 tailwind-merge 默认字号组内，会被误判为颜色类、与同串 `text-text-N` 冲突消解；包装层在合并前暂存字号占位、合并后还原

## 6. 桌面端（Tauri 2 · 已实现）

> 桌面端代码位于仓库根的 `desktop/`（npm workspaces：`apps/desktop` + `packages/ui`）。
> 原型（`prototype/`）保持不动，继续作为 UI 与交互的权威参考。

### 6.1 技术栈与职责划分

| 层 | 选型 | 职责 |
| --- | --- | --- |
| 壳 | Tauri 2.13 | 无边框窗口 + 自绘标题栏（`TitleBar`，decorations: false，挂在 Provider 链内以复用 store 与 Tooltip）；**窗口布局（本轮改版）**：品牌收敛为顶栏 logo 一处——logo 即侧栏折叠钮（悬浮浮现 PanelLeftClose/Open 覆盖层，Ctrl+B 等价），其右依次为分隔线、新建任务（store `requestNewTask()` 信号 → 工作台消费 `newTaskRequest` 走 startDraft 链路）；顶栏「返回主页」钮已移除（回主页经侧栏点击未选中态 / 新建任务草稿态）；侧栏不再有 h-14 品牌行（顶部直接「新建任务」），折叠即完全隐藏（CollapsedRail 窄栏已移除，主区全幅），折叠态收敛于 store（`sidebarCollapsed/toggleSidebar`，持久化 localStorage `fangcun-sidebar`，无记录时窄窗自动折叠）；webview 数据目录指向 `<R>/cache/webview`（R 为可迁移的存储根）；**单实例（A-13）**：`tauri-plugin-single-instance` 最先注册，第二实例在插件初始化阶段（先于 `setup` 钩子）即退出，并把请求转给首实例回调唤起聚焦主窗口 `main`；启动数据层副作用（存储根折叠 / 迁移标记 / SQLite / Tantivy / MonaVec / AppState 装配，`bootstrap_state()`）全部在 `setup` 内执行——多开不再竞争 WAL / 索引锁，也不会重放迁移 |
| 前端 | React 19 + Vite 8（dev 端口 5183） | 只做 UI 与过程流呈现：组件、状态编排、审批卡片、Markdown 渲染 |
| 后端 | Rust（`apps/desktop/src-tauri`） | 持久化、检索、供应商 HTTP 的唯一执行者 |

前端服务层签名与原型一致（`chat-service` / `model-service` / `retrieval`），实现改为 IPC 调用；UI 组件零改动。

### 6.2 数据与目录约束

**数据按可重建性分两层，落在「存储根」R 下的 `data/`（稳定）与 `cache/`（可重建缓存）两个子目录；R 默认为程序运行目录 `<exe_dir>`，可在设置 → 常规里改到别处（不在系统盘用户目录建任何缓存）**：

```
<R>/
├── data/                 # 稳定数据：丢失后果严重，迁移时复制走
│   ├── sanctum.db        #   SQLite（WAL）：元数据 + 切片内容 + 提取文本 + 向量 BLOB（重建需调模型）
│   ├── docs/<doc_id>/    #   导入文档的原始副本（丢失需重新找文件 + 重新导入）
│   ├── attachments/<id>/ #   会话附件材料化副本（A-05：轮次内联 / read_file / 恢复后预览共用）
│   └── backups/          #   数据守护快照（启动 startup-*.db 保留 12 份；清空型保存前留档）
└── cache/                # 可重建缓存：迁移时不复制，到新位置自动重建
    ├── agent-scratch/<session>/ # 无项目会话临时工作区（A-26：文件 + 命令工具；会话删除时清理）
    ├── tantivy/          #   全文索引（从 data 切片内容无模型 rebuild_all）
    ├── monavec/          #   向量索引（从 data 向量 BLOB 无模型自愈重建）
    └── webview/          #   WebView2 用户数据目录（localStorage 等 UI 偏好）
```

`cache/agent-scratch` 是**临时数据**：无项目会话在轮首按会话 id 创建子目录并作为完整工作区根（与项目工作区同权：read_file / write_file / edit_file / glob / grep / run_command），提示词明确「临时产物仅在本会话有效」；删除会话时 `db_delete_session` 同步清理。它随 `cache` 在迁移时不复制，需要长期保留的产物应写入项目工作区或另存。目录名对会话 id 做安全清洗（仅字母数字 / `-` / `_`，上限 80），防路径穿越。

「当前存储根」记在固定不动的锚点文件 `<exe_dir>/storage.root`（缺省即 `<exe_dir>`）——解决「路径本身存哪」的鸡生蛋，锚点贴着可执行文件、不随迁移移动。**改存储路径 = 一次数据迁移**（`storage_migrate`）：先把 WAL 落盘（`wal_checkpoint(TRUNCATE)`）→ 复制 `data/` 到新根、在新根建空 `cache/` → 写锚点 + 迁移标记 `<exe_dir>/storage.just-migrated` → **重启应用**（Windows 上 SQLite / WebView2 持有文件句柄，唯一切换全部句柄的方式是重启）→ 下次启动消费迁移标记：对新空 `cache` **强制重建全文索引**（`rebuild_index_now`，否则库中版本标记仍最新会对着空索引检索返回空；monavec 首次检索自愈）、清理旧根的 `data` / `cache` 子树（绝不动旧根本身，可能是运行目录）。老布局（全部平铺 `cache/`）在启动时一次性折叠到 `data` / `cache` 分层（`fold_legacy_layout`）。选择新路径经原生文件夹对话框（`pick_directory`，即系统资源管理器）。目标位置非空 / 与当前根互相嵌套 / 与当前相同 → 拒绝。

SQLite 存储策略：可查询字段（id / 归属 / 时间 / 状态）提取为真实列 + 完整对象 JSON 存 `data` 列；切片内容、向量等后端自产数据为真实列。全部查询使用参数绑定。表：`projects / sessions / messages / providers / kv / kb_bases / kb_chunk_policies / kb_recall_policies / doc_nodes / doc_chunks / doc_segments / doc_texts / doc_vectors / doc_process_runs`。

前端镜像协议：projects / providers 全量镜像（debounce 400ms）；sessions 只落「脏」会话（流式期间仅写有变更的会话），消息按 payload 增量 upsert + 差异删除；`deleteSession` 即时调用 `db_delete_session`。composer 偏好、文档处理模型、扩展列表（专家 / 技能 / MCP）在 `kv` 表（键名沿用 `fangcun-*`）；纯 UI 偏好（主题 / 界面缩放 / 侧栏折叠 `fangcun-sidebar`）留在 localStorage——属 webview 缓存层（`cache/webview`），迁移存储根时不复制、丢了可接受。

**数据守护（持久化红线：改动镜像保存链路时必须保留）**：全量镜像的「`DELETE` + 重插」在空状态落库时会清空整表。四道防线：① `bootstrap_state` 每次启动先 `VACUUM INTO` 快照到 `data/backups/startup-<ts>.db`（保留 12 份，任何一次启动前状态可回溯）；② `guard_empty_overwrite`——projects / providers 从「有」覆盖成「空」前强制留档，留档失败拒绝写入；③ 前端四个持久化 effect（sessions / projects / providers / composer）在 `bootData` 未装载完成时一律跳过，空兜底状态不可能落库；④ BootGate 在启动装载失败时显示错误屏、不挂载 Provider（保存 effect 不启动）。

### 6.3 检索管线（知识大脑）

- **摄入 / 重新处理（步骤管线）**（`kb_import`、`kb_reprocess`，共用单文档步骤管线 `run_doc_steps`：**prepare → extract → chunk → index → embed → finish**；每步状态经 Tauri `Channel<ProcessStepEvent>` 逐帧推送，同时经 `StepSink` 双写**处理运行记录**落库 `doc_process_runs`（A-19：一轮导入/重处理一行，步骤含起止时间与耗时；running 中间进度只刷内存不落库，finish 事件收口整轮，错误传播路径 `fail_open` 兜底，每文档保留最近 20 轮、删除文档级联清理、启动 `sweep_stale_runs` 收口遗留 running）；前端卡片与详情抽屉以「处理进度 / 处理记录」文字按钮打开 `DocProcessDialog`——本轮实时步骤 + 历史轮次（时间 / 耗时 / 状态 / 说明，节点支持从此步重跑），新 IPC `kb_process_history`）：
  - `kb_import`：阶段一 `import_prepare` 即插入 `processing` 文档节点，并随首个 `prepare` 步骤事件携带文档节点 JSON——**文档卡片在导入开始立即出现**（不再等处理完成）；每个文档独立跑完 6 步，失败不阻断其他文档。
  - `kb_reprocess(docId, fromStep)`：**手动「重新处理」**与**节点重跑**共用；`fromStep` 为任意节点（默认 `extract` 完整重处理），从该步起依次重跑后续全部步骤：`extract` 复用已保存副本不再复制；`chunk` 复用 `doc_texts` 持久化的提取文本（无需重新解析文件）；`index` / `embed` 复用库中已落库分段。同一文档处理中由后端 `processing_set`（`HashSet<doc_id>` 互斥）与前端步骤条禁用共同**拒绝/禁止再次触发**，处理中禁止点击任意节点重新执行。
  - 落库表：新增 `doc_texts(doc_id, text, updated_at)` 缓存提取文本（删除文档级联清理）；`doc_process_runs(id, doc_id, kind, from_step, status, started_at, ended_at, data)` 处理运行记录（步骤明细数组存 data JSON，`trigger` 为 SQL 保留字故列名 `kind`）；`write_doc_segments` 幂等替换（先清旧 `doc_segments`/`doc_chunks`/FTS 条目/向量行并按受影响模型重建向量索引再写入新数据）。
  - **全局锁纪律**（A-24，见 changelog 第二十轮——重处理索引死锁复盘固化）：`db / fts / vectors` 三把全局锁均为**不可重入** parking_lot Mutex，任何持锁作用域内**禁止**调用会再入这些锁的出口——事件出口（`StepSink::send/send_event` → `RunRecorder::flush`）、`finish_failed`、`mark_doc_failed` 等一律在**释放全部锁之后**调用（安全模式：锁块内只做纯写入并返回 `Result`，块外推事件收尾）。双保险：`RunRecorder::flush` 用 `try_lock_for(2s)` 取代硬锁——旁路观测绝不阻塞管线，超时跳过落库（内存态仍正确、启动清扫兜底）；`write_doc_segments` 分操作错误上下文 + 400ms 一次原地重试（幂等设计使重试安全，自愈杀软/系统索引器对新建索引文件的瞬时「拒绝访问」占用）。
  - 既有管线细节：原生文件多选 → 原始副本存 `data/docs/<doc_id>/` → 正文提取（md / txt / html / docx / xlsx / pptx / pdf；docx/xlsx/pptx 走 **doc 解析核心**（`src-tauri/src/doc/`，quick-xml 事件流 + calamine）投影为 Markdown——标题 / 表格 / 列表结构保留，chunk_text 按 # 切节恢复章节标题；图片与无文本层扫描 PDF 走**视觉转写**（A-02：`net::vision_transcribe` 双协议非流式，VLM 优先 / OCR 兜底；扫描 PDF 用 lopdf 逐页取最大 DCTDecode 整页图（≥300×300 过滤图标、30 页止损）→ `## 第 N 页` Markdown 汇总，失败页留占位不阻断；进度经 extract 步骤 detail「视觉转写 · 第 i/n 页」推进），旧版 .doc / .ppt 给转存提示，失败标 `failed` 并提示）→ **父子切片两级落库**（`chunk_text` 产出 `SegmentChunk{content=分段全文, children}`：parent_max 装箱的分段持久化到 `doc_segments`（注入单元），child_max 在段内装箱的子切片落 `doc_chunks` 并带 `segment_id`（检索单元，进 FTS / 向量）——旧数据（分段功能上线前导入）`segment_id` 为 NULL，注入回退子切片自身；**分段标题原文优先、提炼兜底**：有章节标题用**父链路径**（`chunk_text` 维护标题层级栈——「范围与边界 · 覆盖范围」，父标题的词参与子节分段检索，否则「1.4 范围与边界」的子节只能被目录段代表、正文永远检不到；续号加在路径末段、超长按「 · 」层级边界裁前缀——保留整段标题而非截成「1 章 引言」这类残片），无标题的兜底段（「概述 / 未命名章节」）从各段正文提炼首个实义行（剥列表 / 序号标记、跳过表格与围栏、24 字截断）作短标题——PDF 纯文本 / DOCX 封面页等无标题文档不再整篇「概述（续 N）」，提炼失败回退原节名）→ 父子切片（按标题分段 + 段落装箱，tokens 估算口径与前端一致；**表格与列表块行级原子**（A-22，见 changelog 第十八轮）：`split_table_block` 把表格块按行组拆独立装箱单元、每单元自带表头（组 ≤ child_max，跨分段/分片表头重复、行绝不拦腰切、单行超限整行保留），`split_long_paragraph` 双兜底——数字守卫（`.` `,` `，` 两侧均为数字不算句边界，3.14 / 1,234 不被切开）+ 表格段落只在行边界切；列表块经 `split_list_block` 按项拆单元）→ 切片入 SQLite → Tantivy 索引 → 按切片策略绑定的 Embedding 模型批量向量化 → MonaVec 入库。
- **全文检索**（`fts.rs`）：CJK 双元分词（连续汉字 bigram + 拉丁整词小写化，索引与查询共用同一实现；**token offset 为各窗口真实字节区间**；**数字 / 字母字面整词保留**——`1.4 / V1.0 / UC-05` 不拆成散词，标题「1.4 范围与边界」才能被节编号定位；口径升级由 `INDEX_VERSION` + 启动 `ensure_index_version` 按库里启用切片自动重建一次索引，无需重新导入文档），查询为「标题 ∨ 内容」的**字段加权**子查询（对齐 eBot FtsConstants 的 `heading^3 / content^1` 口径：标题含章节父链，命中标题是高权重信号，`BoostQuery` ×3 / ×1）+ 切片白名单（`TermSetQuery`）过滤，BM25 排序。**递进（词间关系从紧到宽）**：① AND 全词（短查询精准共现）——**不再「命中即返回」**：长查询的 AND 唯一命中往往是封面 / 目录等泛段落（如问「权限细化 范围与边界」时封面目录段命中全部词），独占候选会把标题短语命中的真正目标段（1.4.1 / 1.4.2 / 1.4.3）挡在候选之外，AND 命中只作为候选池起点；② **短语命中**——查询剥疑问功能词（哪些/什么…，补空格断口）后按连续段展开 4→2 个 bigram 的**连续子短语**（长优先；字面 token 自成单 token 短语、单 token 走字段加权单 term 查询），PhraseQuery **覆盖标题(^3) + 内容**（标题字段带位置索引——章节路径标题里的「不涵盖范围 / 1.4 范围与边界」只查正文永远短语不中）命中集；③ **OR 区分词协调**——剔除文档频率 ≥30% 的高频词（df 取标题 + 内容之和）后按「命中区分词个数」优先、加权 BM25 次之重排（coord 因子），AND 候选不足 topK 时并入、全被剔/空回退 OR 全词；④ **合并：短语命中置顶（按短语 BM25），词法候选池跟随**——短语是置顶排序信号而非过滤器。agent 工作流的 kb_search 查询串用**检索专用关键词**（`retrieval_query` → `extract_retrieval_terms`：与思考文案的关键词同切分过滤，但**原序全量、上限 8 个、不截断**，且**数字 / 字母字面（1.4 / 5.9 / V1.0 / UC-05）整词保留**；关键词串 2-40 字区间外回退原句，检索词为空回退场景关键词）。**相关性门槛（红线：无关查询零命中）**：`search_execute` 装配候选后按三信号任一达标才保留——① **有效查询词覆盖率**（`meaningful_query_terms`：剥疑问 / 口语词后分词，单字剔除；命中词数 / 有效词数 ≥ 25%）；② **标题整串短语命中**（`query_phrase_runs` ≥2 字意图片段出现在分段标题，如「范围与边界」「记录表单格式」）；③ **原向量精确余弦 ≥ 0.5**（`exact_cosine`，MonaVec 量化分因 4bit 失真与 clamp 不可作门槛）。三者全不达标候选丢弃、不计入预算裁减；全库零候选走零命中分支——agent 必须明确告知「知识库中没有找到相关信息」，回答来自模型推理。**跨文档范围收敛**：整库最高覆盖率 ≥50% 时，覆盖率低于其一半且无标题短语 / 语义达标信号的弱命中候选剔除（问「记录表单格式」时权限文档里只偶然共享「记录 / 格式」bigram 的段不再混入）。
- **向量检索**（`vecs.rs`）：向量事实源为 SQLite BLOB（`doc_vectors`），MonaVec（Cosine + 4bit 量化）为检索引擎——量化分只负责候选召回，**返回排序与得分改用原始向量精确余弦**（`cosine_similarity`）；MonaVec 不支持删除，变更后按模型从 SQLite 重建索引并落盘。
- **融合**（`kb_search`，五阶段编排）：per-base 召回策略取 topK —— 全文通道 + 向量通道**加权 RRF 融合**（k=60，子切片粒度；通道权重对齐 eBot RankFusion：**向量 0.7 / 词法 0.3**，查询含数字字面 token 时词法抬升为 0.6 / 0.4——`resolve_fusion_weights`）→ 召回策略绑定的 Reranker 可选重排（`/rerank`，失败回退融合排序）——**重排混合不再覆盖召回分**：`0.7 × 归一召回分 + 0.3 × 重排分`（对齐 eBot，Reranker 分数无绝对刻度、对无关短文本给噪声高分，直接覆盖会把标题强命中段挤出前列；标题整串命中加 0.15 加成）→ 全局合并、得分归一 → **候选装配为所属分段全文**（命中子切片 → `segment_id` → `doc_segments` 全文；同分段多子片命中合并取最高分，旧数据无分段回退子切片自身）→ 上下文预算按分段 tokens 装载。检索白名单按「子切片 enabled ∧ 所属分段 enabled」JOIN 过滤（分段停用级联退出召回）；`SearchHit` 携带 `segmentId` 供证据来源追溯。知识库抽屉切片页签为双栏主从：左分段卡片（限高滚动预览 + 启停）、右选中分段的分片列表（限高滚动 + 启停），启停经 `kb_save_config` 的 `chunkFlags`/`segmentFlags` diff 回写。
- 切片 / 提取质量（本轮加固）：**续号不叠加**（`title_with_continuation` 替换末段已有「（续 N）」而非追加）；续段与续片标题附加正文**提炼标题**（首实义行 24 字截断），不再只有「（续 N）」编号；**列表块（无空行分隔的列表项）按列表项装箱**（`split_list_block`），分段不在列表项中间切开；xlsx 摄入补读 **drawing 文本框文本**（`xlsx_drawing_text`：`xl/drawings/drawingN.xml` 的 `<a:t>`——Excel 模板的「设计说明 / 填写说明」常写在这里，calamine 只读单元格会漏掉，此前该类文档切出来只有一张空表）并**过滤全空行**（空模板行不再输出 `|  |  |  |` 噪声）。**全格式表格语义保护**（A-23，见 changelog 第十九轮）：共享投影 `doc::rows_to_markdown_table`（前导单一值行拆为 `**标题**` 文本行脱离表格块、多级表头识别、分隔行置于表头块后）被 xlsx/docx/pptx/html 四路复用——Excel `fill_merged` 填合并区（calamine 只在合并区左上给值：纵向→分类列每行自包含、横向→修列错位并呈现全列同值供标题识别）、docx 读 `tcPr` gridSpan（补空列）/vMerge（延续格填上一行值）、pptx `parse_slide` 识别 tbl/tr/tc 投影管道表（不再散成段落）、html `html_table_rows` 处理 colspan/rowspan；切片层 `split_table_block` 表头 = 分隔行前全部连续表格行（多级表头整体重复）+ `split_long_paragraph` 数字守卫与表格行边界兜底（A-22）；`OCR_PROMPT` 要求管道表输出（与 VLM 对齐，转写文本才能被表格保护命中）。
- **镜像同步**（`kb_save_config`，diff 驱动）：节点删除级联清理切片 / 全文索引 / 向量；切片启停即时更新索引；配置实体 upsert。
- 未配置 Embedding 模型时：全文通道照常工作，向量通道静默降级。

### 6.4 供应商 HTTP（`net.rs`）

- 模型列表 / 连通性测试：与原型同口径的端点解析、字段探测（`data/models/items/results` × `id/name/model_id/model`）与中文错误分类。
- **推理强度注入（`reasoning.rs`，流式与非流式共用同一决策口）**：档位名称归一（trim + 小写匹配、`disabled/off/none/nothink/无思考/关闭/无` 判定关闭语义）+ **每档独立映射优先**（`reasoningLevelMappings`：档位 → JSON 原文，支持 `{{level}}` 占位符）——GLM / Qwen / DeepSeek 等思考默认开启的模型靠 disabled 档的显式关断字段（`thinking.type: disabled`、`enable_thinking: false`）真正关闭思考（旧口径「关闭档不注入」关不掉）；单一映射模板 `reasoningMapping` 保留为回退（mappings 缺该档时按占位符渲染、关闭档不注入）。映射 JSON 解析失败不再静默（诊断告警 + 跳过注入）。**Anthropic 硬约束兜底**：手动扩展思考的 `budget_tokens` 必须 < `max_tokens`，映射给了大预算而 maxOutput 未配置（4096 兜底）或偏小时抬到预算 + 1024。
- **自动思考强度**：composer 的 `thinking` 支持 `"auto"` 哨兵——发送前前端 `resolveAutoThinking` 按任务特征启发式选档（计划模式 / 长输入 / 上下文引用 / 任务动词 → 最高档；疑问短句 → 最低档；其余中档；最低档为关闭语义时上移一档——auto 不等于关思考），会话记录**实际档位**（恢复显示上次真实使用值，全局草稿默认保持 auto）；模型滑块第 0 格即「自动」。预设落库改为每档映射（`applyThinkingPreset` 返回 `reasoningLevelMappings`），设置页模型弹窗新增「每档独立映射」编辑器（逐档 JSON 输入 + 保存前 JSON 校验），统一映射降级为「统一回退」。
- 流式对话（`chat_stream`）：OpenAI 兼容与 Anthropic 双协议；SSE 在 Rust 侧逐行解析（含 HTTP 200 + 流内 error 事件的识别），**空 content 增量不转发**（防前端把思考阶段的 `content:""` 帧误判为正文开始），增量经 Tauri `Channel` 推送（delta / reasoning / done / error），`chat_abort` 经取消标记中断。上游 200 + 流内错误不再静默。
- **非流式辅助调用已并入轮次循环**：模型请求统一走 `stream_model_step`（工具调用循环的每一步），推理注入与错误分类共用同一决策口。
- **错误重试与流中断恢复（B-01，`net/retry.rs` + `stream_model_step`）**：对标 ZCode `retry-policy.ts` / `failure-classifier.ts` / `streaming-recovery.ts`。**分类**：HTTP 408/429/529/5xx、传输层 timeout/connect/body/decode、流内 error 的限流/过载/服务端/超时/网络 marker 可重试；401/403、400/422、上下文超窗、TLS 校验失败、内容策略与未知错误不重试（超窗仍由 A-04 reactive compact 接管；`error_detail` 补读 `code/type`，只给 code 的供应商也能命中）。**退避**：默认 10 次重试、2s 基础 ×2、60s 封顶、equal jitter（50%~100%）；`Retry-After` 优先（`retry-after-ms` > 秒 / HTTP-date，≤5min，正向抖动 ≤20% 且 ≤5s；`x-should-retry: false/0` 只抑制等待、不禁用重试）；Anthropic 思考签名修复不占重试预算。**恢复锚点**：方寸阁无流式工具执行，工具只在模型步成功后执行，失败步不写入 `ctx.history`——整步重放同一份 `request.messages` 即「从最近已提交工具结果锚点重开」，无需快照；失败尝试已流出的部分正文/思考由 `answer.reset` 让前端丢弃（对标 `stream_recovery_tail_discarded`），随后 `retry` 步骤记录第 N/M 次重试（连续重试在过程流聚合为一行「已自动重试 N 次」，展开看逐次明细）。**流完整性**：SSE 空闲超时 600s + 30s/次（`Notify` 即时打断读取与退避）；OpenAI 无 `[DONE]` 且无 `finish_reason`、Anthropic 无 `message_stop` 视为提前结束并重试；耗尽返回「已自动重试 N 次仍失败」，既有错误卡片「重试」按钮兜底。辅助请求（压缩摘要）复用同一通道（无 Notify，外层 120s 超时不变）。不引入厂商业务码映射表 / 鉴权刷新 / off-peak / empty-completion 重试。
- **辅助模型请求（A-04）**：`aux_model_request`（System+User 两消息、无工具面、整体 120s 超时）复用 `stream_model_step` 的双协议 / SSE 聚合 / 签名修复 / 网络重试（无 Notify，退避不可被中断），供压缩摘要等非主任务用途；`agent_aux_request` IPC 按 operation 白名单路由（当前仅 `compact`），system 提示词由后端按 operation 提供（单一事实源 `agent/compact.rs::COMPACT_SUMMARY_SYSTEM_PROMPT`），usage（含 approx 标记）随结果返回——前端把压缩请求用量记入摘要消息 `compaction.usage` 单独记账（与主任务消息 stats 区分，上下文锚点排除 compaction 消息防误锚）；后续辅助用途（B-12 会话标题）在此续编。`is_context_exceeded`（14 个双语 markers）供轮内 reactive 超窗恢复判定。
- Embedding（OpenAI 兼容 `/embeddings`，支持数组与 base64 两种向量编码）与 Rerank（Jina / SiliconFlow 风格 `/rerank`）。

### 6.5 IPC 契约（`lib/tauri.ts` 为唯一出口）

`db_load_all / db_save_projects / db_save_sessions / db_delete_session / db_save_providers / db_mark_bootstrapped / kv_get / kv_set / kb_state / kb_save_config / kb_search / kb_import / kb_reprocess / kb_chunks / kb_process_history / pick_files / pick_directory / pick_attachments / attach_import / attachment_preview / attach_delete / pick_skill_zip / storage_info / storage_migrate / provider_list_models / provider_test_connection / agent_run / agent_confirm / agent_abort / agent_steer / agent_aux_request / app_cache_dir / storage_info / storage_migrate / fs_list_files / fs_read_file / fs_write_file / fs_edit_file / fs_delete_file / fs_preview_file / scratch_preview_file / doc_preview_doc / doc_preview_raw / mcp_sync_tools`（独立的 `chat_stream / chat_abort` 已删除——模型请求全部并入 agent 轮次循环；`agent_aux_request` 为辅助请求轻量通道，见 §6.4）

**文件落盘（`fsops.rs`，智能体真实写入能力）**：`fs_write_file`（新建 / 覆盖：路径校验复用 `normalize_rel` + `resolve_workspace_file` 的 canonicalize 包含校验防符号链接绕过；父目录自动创建且创建后仍在根内；**原子写**——同目录临时文件 + rename（Windows MoveFileExW 覆盖语义），失败清理临时文件；2MB 上限；换行保真——既有 CRLF 文件把内容统一到 CRLF）与 `fs_edit_file`（**唯一性校验**：非 replaceAll 时多命中报「找到 N 处匹配」、零命中报可操作错误；**匹配降级**：精确 → cat -n 行号前缀剥离（`12\t` / `12: `）——模型常把 Read 输出原样当 oldString 回传；CRLF 文件在 LF 归一化视图匹配后统一还原主导换行）与 `fs_delete_file`（仅普通文件，目录不开放；高风险审批）。三者均返回 `FsWriteResult {path, created, size, lineDelta, patch}`——**行级 diff**（公共同前缀 / 后缀剥离后 LCS，上下文 3 行 hunk，间隙行丢弃切分；>4000 行退化整删整插）供过程流 file_write 卡片展示（前端 `WritePatchView` 可展开 diff、`+N/-N` 统计）与最终回答引用。

**文档解析核心（`src-tauri/src/doc/`）**：`blocks.rs` 语义之外的统一 IR（`DocContent {kind, blocks/sheets/slides/dataUrl, meta}`，serde 形状单测守护）；`ooxml.rs` 用 quick-xml 事件流解析 docx（**标题识别同时查 `word/styles.xml`**：内部 `styleId` 可为数字 / 短 id（中文版 Word 常见 `2` = `heading 2`、`a3` = `Title`），解析 `styleId → name / outlineLvl / basedOn 继承链` 映射；段落级 `pPr/outlineLvl`（0..=5→1..=6）兜底——只认 `HeadingN` 字面名会把整篇章节标题降级成普通段落，chunk_text 切不了节，全部内容被压进「概述」硬切续段；pStyle Heading→标题、numPr→列表相邻合并 + **ilvl→条目 depth 嵌套层级**（`ListItem {text, depth}`，投影 Markdown 时缩进两空格、前端按层级还原）、tbl/tr/tc→表格）与 pptx（slideN.xml 按编号排序、ph title 占位→页标题）；`spreadsheet.rs` 用 calamine 解析 xlsx/xls/ods（Data→字符串投影：整数浮点去 `.0`、日期 `yyyy-MM-dd`、错误/空→空串）；pdf 走 pdf-extract 文本分段、图片 ≤4MB 转 base64 dataURL。规模上限钳制（blocks 4000 / sheet 500×50 / slides 200）+ `meta.truncated`。`fs_preview_file`（工作区文件，`PreviewPayload {mode: text|doc|unsupported, …}`，与 `fs_read_file` 共享路径校验 helpers）与 `doc_preview_doc`（知识库 `data/docs/<doc_id>/` 副本，`doc` 变体附 `transcript` = `doc_texts` 入库正文，A-20）走同一 `build_preview` 分发；预览与摄入共享解析路径（`blocks → blocks_to_markdown` 喂 chunk_text）。**知识文档详情抽屉为「原文档 / 解析结果」双视图**（A-20，见 changelog 第十五轮；A-21 补齐 office，见第十八轮）：原件可内嵌渲染（pdf / 图片 / html / 纯文本）默认原文；**office 系（docx/xlsx/pptx）原文 = 结构化版式渲染**——WebView2 无法渲染 OOXML 二进制，改用共享组件模块 `components/doc/doc-viewers.tsx`（`TablePanel` 多 sheet 切换+边框表格 / `SlidesPanel` 分页卡片 / `BlocksView` 块流层级 / `ImagePanel`，自 session-drawer 抽出导出，两边共用）渲染解析载荷 `DocContent` 的 blocks/sheets/slides（后端零改动）；切换钮全格式出现、选择按文档 id 键控派生（无 setState-in-effect）；原文经 `doc_preview_raw`（IPC raw 响应 → ArrayBuffer 免 base64，20MB 上限）转 blob URL 渲染——pdf 走 WebView2 内置查看器 iframe、html 走 srcDoc 沙箱、图片复用解析载荷 dataUrl、纯文本 pre；解析结果优先 `transcript`（与检索命中同源，图片 / 扫描 PDF 的视觉转写文本即在此）。依赖新增 quick-xml / calamine(dates) / base64。

**MCP 集成层（`src-tauri/src/mcp/`，A-01 起真实握手）**：基于官方 **rmcp** SDK（3.15，仅开 client + `transport-child-process` + `transport-streamable-http-client-reqwest` + `which-command`）。`config.rs`：kv 键 `fangcun-mcp-servers` 为**权威数据源**（agent 轮次循环直接读它装配外部工具面），结构化字段 `command/args/env/url`（旧「endpoint 拍平串」读取时自动还原——stdio 按空格拆分、http(s) 前缀识别、sse 语义保留）+ 连接指纹。`client.rs`：stdio 子进程经 `which_command` 解析 PATH（Windows `npx.cmd` shim）+ **argv 直传不经 shell** + 命令白名单校验（单 token、字符集 `[A-Za-z0-9._\-/:]`、禁 `..`）+ `kill_on_drop`；http/sse 走 Streamable HTTP；握手/列表/调用 30/30/120s 分级超时；错误按 配置/进程/握手/列表/调用 五类中文诊断；`tools/list` 映射 `inputSchema` 与 `annotations.readOnlyHint`；`tools/call` 结果 content 块归并 + 20K 字符钳制。`mod.rs`：`McpPool` 连接池（server id + 配置指纹复用，变更即淘汰重建、Arc 释放由 Drop 回收子进程；同服务器请求 `Mutex` 串行、不同服务器互不阻塞；轮首 `prune` 让禁用/删除即时生效）。**并入注册表**：`run_agent_turn` 装配 `mcp_specs`/`mcp_index`（命名空间 `mcp__<serverId>__<tool>`、限长 64、sanitize 撞名先到先得），`registry` 追加、`describe` 反解（标题 `MCP · 服务器 · 工具`，readOnly→Low 计划模式放行否则 Medium 走审批矩阵）、`execute` 前置 mcp 分支转发；系统提示词「外部工具（MCP）」段列服务器与工具数并要求结果仅作数据。前端 `mcpSyncTools` → `mcp_sync_tools`（先 evict 强制新握手）。端到端守护：`mcp/client.rs::e2e_filesystem_stdio_roundtrip`（`#[ignore]` 本机跑，npx 真实 filesystem server 全链路）。

**智能体轮次循环（`src-tauri/src/agent/`，对标 ZCode tool-calling loop，两段式编排已整体移除）**：`agent_run(input, onEvent: Channel<Envelope>)` 运行单一 while 循环并 await 返回 `TurnResult`；`agent_confirm(sessionId, verdict, answers?)` 落定挂起的 HITL 审批 / 问答（question 类回传 `{题目: [选中选项…]}`）；`agent_abort(sessionId)` 置取消标记并 Notify 唤醒。模块分层：`protocol.rs`（信封 / 事件 / `AgentRunInput{turns, skills, todos（任务清单跨轮回填）, thinking, 推理映射, provider, model,…}` / `TurnResult`，serde 形状单测守护）、`history.rs`（provider 无关历史 → OpenAI 兼容 / Anthropic 双协议线上格式的纯投影：assistant tool_calls 回放 `{content:null, tool_calls:[…]}`、Anthropic tool_use 块后置 + thinking 带签名回放 + 连续 tool_result 折叠进同一条 user 消息；双协议投影线上形状单测守护）、`prompt.rs`（系统提示词分段构建）、`compact.rs`（**轮内上下文压缩，A-04/B-03**——见下段）、`tools/`（mod.rs 注册表 + schema + 步骤描述 + 审批风险、workspace.rs 文件工具、search.rs 检索工具（glob / grep，spawn_blocking + 30s 软截止）、kb.rs 检索工具 + 召回预算、command.rs 命令执行 + 三级风险分类器）、`loop.rs`（轮次循环：模型步 → 工具批次 → 结果回填 → 收口）。依赖新增 ignore / globset / grep-regex / grep-searcher / grep-printer / grep-matcher（ripgrep 引擎 crate 族，不依赖外部 rg 二进制）。

**运行中追加输入（B-04，对标 ZCode `runtime/methods/steering.ts` 的 guide / queue 双通道）**：`AgentEntry` 增 `steer_tx`（`mpsc::UnboundedSender<SteerInput{id,text}>`，与 confirm 通道同构、轮末随注册表回收）；IPC `agent_steer(sessionId, id, text) -> bool`（无进行中轮次 / 已取消 / 空内容 / 超 200K 字节返回 false）。循环 `TurnCtx.steer_rx` 在**两个合法边界**消费：① 完整工具批次之后（`turn-tools.ts:352` 同义），tool result 已全部入史、guide 作为 `ModelMessage::User` 紧随其后（Anthropic 投影把它并入同一条 user 消息的 text 块，OpenAI 兼容为独立 user 消息）；② text-only 收尾之前（`turn-stop.ts:207` 同义）——有等待 guide 时不结束本轮，先 `answer.retract` 折起已流式正文、assistant 入史，再注入 guide 继续请求。注入文案 `steer_prompt` 中文镜像 ZCode `user_steer` 的「工作期间收到用户新消息」前缀/后缀；注入后发 `steer.drained` 事件（`{items:[{id,text}]}`），前端据此出队并在**工作过程时间线**里按注入时刻创建 `steer` 步骤（`用户追加要求`：品牌色虚线块直接展示原文，不另起用户气泡；步骤随 `process` 快照持久化），原文同时记到消息 `steers`，`buildTurns` 下一轮回放时按真实时序补 user 轮（`messageTokens` 同步计入估算）。流重试 / 输出续写（length）/ 上下文超限恢复都不经过上述边界，结构性保证「重试不出队」。**队列（queue）由前端持有**：`Session.queue: QueuedInput[]` 随 `db_save_sessions` 的 session.data 镜像落库（刷新不丢、随会话删除级联；ZCode 队列不落库，此处为 todo 要求的增强）；`runTurn(target, …)` 把目标会话 / 模型 / 模式 / 计划 / 思考 / 工作区显式化，轮次**正常完成**后在 `finally` 里 `queueMicrotask → pumpQueue`（先等消息状态提交、按最新并发数判断上限、发送前做与手动发送同口径的压缩预检）自动出队开新轮；中断 / 出错 / 空回复 / 计划被拒 / 刷新不自动（对齐 ZCode stop/error 暂停队列语义）。未注入的 guide 在轮末原地降级 queue。UI：composer 上方 `QueueBar`（最多 3 条可见 + 计数、内部滚动；编辑回填 / 立即发送（生成中为立即追加）/ 删除）。

**轮内上下文压缩（`agent/compact.rs` + `loop.rs`，A-04/B-03 对标 ZCode microcompact + reactive compact）**：方寸阁跨轮历史不含工具往返全文（每轮请求由前端传 turns，轮内 `ctx.history` 轮末丢弃），故压缩主战场是轮内 Tool 消息、直接替换内存历史无需投影层。**阈值扣减式**（对标 ZCode `compact/policy.ts`，按小窗口缩放；前端 `compactThresholdRatio` 与后端 `compact_threshold_tokens` 同公式）：`阈值 = 窗口 − min(maxOutput ?? 32K, max(min(25%窗口, 21K), 8%窗口)) − buffer(6.5%窗口 钳制 1K~13K)`，下限钳窗口 50%——窗口是输入 + 输出共享的，16K 窗口 + 8K 输出预留时固定 85% 会发送即超窗；16K+8K → 68.5%、200K+32K → 83%、1M+32K → 95.5%（后两者与 ZCode 一致；ZCode 公式对 <84K 窗口退化为 0，故按 25% 缩放）。三层防线：① **microcompact**——每模型步请求前检查 token 压力（真实 `last_prompt_tokens` 与 `estimate_history_tokens` 取大者 ≥ 扣减式阈值；无 context_window 跳过），按「assistant(tool_calls)+其全部 tool result」分组保留最近 3 组，更早组 Tool 消息整体替换占位行 `[旧工具结果已清理] 工具名(入参摘要)·原结果约 N tokens`（tool_call_id 保留，协议配对不破坏），节省 <256 tokens 整体放弃；② **reactive 超窗恢复**——`StepError::Failed` 且 `is_context_exceeded` 时：先 microcompact（不占摘要次数）→ 不够则 `aux_model_request` 摘要早前历史（保留开头连续 System 前缀 + 最近 2 组，摘要以 user 消息回填，输出上限按窗口 10% 收紧）→ 重试本步；每模型步限 1 次（请求成功重置）+ 每轮摘要限 2 次，恢复失败原错误照常上抛；③ 压缩动作发 `compact` 步骤卡（payload：trigger / tokensBefore·After / cleared，即开即收，过程流可见）。**跨轮 auto 压缩与熔断在前端**（`context-compact.ts` + `chat-view.tsx`）：扣减式阈值触发（发送预检 + 轮末 effect）→ 摘要经 `agent_aux_request` 模型生成（失败回退确定性抽取，`compaction.source` 标注 model/fallback，永不阻断；输出上限 `min(8192, max(1024, 窗口 10%))`）；**保留轮按预算收敛**（对标 ZCode compact-selection：从最新轮往回累加至窗口 50% 预算，至少 1 轮 = 当前任务永不丢弃、最多 3 轮；可压缩下限 2 轮）——固定「保留 2 轮」在 16K 窗口下会残留大部分上下文；压缩后 `tokensAfter` 仍 ≥ 阈值（保留轮本身含大附件 / 长回复）→ warning toast「压缩已到极限」解释原因；rapid-refill 熔断——距上次压缩 <2 轮再触阈值 streak+1、连续 3 次停 auto 压缩并提示（手动 /compact 可用且重置计数，按会话隔离）。**压缩展示**（对标 ZCode 桌面 UI 的 timeline 分隔线：两侧 1px 横线 + 居中 Archive 图标 + 文本）：`CompactionDivider` 统一呈现压缩事件——① 前端摘要消息按 `compaction.at` 与轮首消息 `createdAt`（`>=` 判定防同毫秒边界）分界插在保留轮次之后（真实位置；数据层摘要消息仍在数组首位，投影时 `split_system` 合并全部 System 轮），auto「上下文已自动压缩」/ manual「上下文已压缩」，展开看摘要正文与压缩请求用量（ZCode 分隔线不可展开、摘要不进 UI，此处为方寸阁增强）；② **轮内压缩（compact 步骤）从 `process.steps` 提到消息块级常显**（过程块收起也可见），microcompact / reactive 分别标注「清理旧工具结果 / 超窗恢复」与 tokens 前后，活工作流实时出现、持久化步骤刷新重现（ZCode 仅对 auto/reactive compact 显示分隔线、microcompact 无 UI）；③ 轮内压缩经 `liveEvent` 拦截即时 toast。

**模型步客户端（`net.rs::stream_model_step`）**：provider 无关消息模型（System/User/Assistant{text,thinking,tool_calls}/Tool）双协议投影；OpenAI 兼容流按 `delta.tool_calls[].index` 聚合入参（部分 JSON 拼接，解析失败保留 `_unparsed` 由工具层回 InputValidationError 让模型自修），Anthropic 流解析 `content_block_start(tool_use)` / `input_json_delta` / `signature_delta` / `stop_reason`；**tools 被拒降级**：HTTP 4xx 且报文指向 tool/function → `StepError::ToolsUnsupported`（循环去 tools 重发，`TurnResult.toolsUnsupported` 供前端提示）；**思考签名重试**：Anthropic 思考签名被 400 拒绝时去掉思考块重试一次。推理注入（每档映射优先 + 单一模板回退 + budget_tokens 抬升 max_tokens）沿用 reasoning.rs，流式与非流式同口径。

**命令执行（`tools/command.rs`）**：Windows PowerShell `-EncodedCommand`（UTF-16LE base64 免引号转义；强制 UTF-8 输出、关进度条），类 Unix `bash -lc`；cwd 限定工作区内（normalize_rel + canonicalize 包含校验）；超时默认 120s、上限 600s，超时结束进程树（taskkill /T /F）；输出采集上限 1MB、清洗 ANSI 后头 24KB + 尾 6KB 有界保留；**三级风险分类器**（带正反用例单测）：只读（无复合结构且首 token 在白名单，管道各段都只读才算；git 仅 status/log/diff 等只读子命令）不询问、计划模式可用；危险（递归删除 / 提权 / 下载即执行 / 系统级安装 / 破坏性 git / 注册表服务改动 / 关机重启）confirm 与 auto 都询问；其余普通副作用 confirm 档询问。

循环内 kb 检索进程内直调 `kb_search` 五阶段编排（`commands::run_search` 与命令共用实现，免整库切片快照跨 IPC 搬运）；**注入以分段为单位**、**召回预算有下限保护**（`RECALL_FLOOR_TOKENS`）与**输出预留上限钳制**（`OUTPUT_RESERVE_CAP_RATIO=0.4`——防 `maxOutput≥窗口` 的配置把预算吃光，见 changelog 第十四轮）的口径不变；零命中区分「未命中」与「命中但预算不足全部裁减」两种表述。`AppState.agents` 注册进行中的轮次（命令结束经 Drop 守卫清理）。前端侧：`agent-ipc.ts` 桥接 Channel（`confirm.request` 走审批通道、`answer.*` 分流给回调、其余进 reducer）；`session.resume` 事件令过程块从 finishing/collapsing 回到 running。协议 serde 形状、双协议投影线上形状、命令风险分类器由单测守护。

工作区真实化（桌面端）：`fs_list_files` 递归扫描项目关联根目录（深度 ≤ 8、条目 ≤ 600、跳过隐藏与 node_modules/target/dist 等产物目录；多根路径带「根名/」前缀），`fs_read_file` 按根内相对路径读内容（`..`/绝对路径拒绝 + canonicalize 包含校验防符号链接绕过，二进制拒绝，256KB 截断）——真实 Office/PDF/图片预览改走 `fs_preview_file`（共享同一套路径校验 helpers，见上文文档解析核心）。轮次循环的工具（list_files / read_file / run_command 的 cwd 校验）进程内直调同一套 helpers。无项目会话由 loop 在轮首注入 `cache/agent-scratch/<session>` 作为完整工作区根（A-26），`run_command` 未显式传 cwd 时默认第一个有效工作区根（无项目即临时工作区），审批卡展示实际「工作目录」。过程块 file_read/file_write 的路径 chip 与抽屉「工作区文件」页签条目均可点击 → `openWorkspaceFile` 复用它：有项目 roots 走 `fs_preview_file`，无项目 roots 走 `scratch_preview_file(sessionId, relPath)`（后端按会话 id 定位 scratch，共用 `normalize_rel` / `resolve_workspace_file` / `build_preview`）——两者最终都复用产出文件的侧边栏预览页签（FilesPanel 接收可选 `entries`/`onOpenFile` props；无 roots / 无条目时空态提示「智能体仍可使用会话临时工作区」，mock 回退清单已随 A-16 移除）。

### 6.6 构建与运行

```bash
cd desktop
npm install
npm run tauri:dev        # 开发（vite 5183 + cargo run，锁同项目单 dev 进程）
npm run typecheck        # 类型检查（ui + desktop 两包）
npm run lint             # ESLint（ui + desktop 两包）
npm run build            # 前端构建（tsc -b + vite build → apps/desktop/dist）
npm run tauri:build      # 打包 NSIS 安装包
# cargo test             # 后端单测（desktop/apps/desktop/src-tauri/ 下执行）
```

三件套（typecheck / lint / cargo test，另加 build）由 GitHub Actions 门禁执行（A-10，`.github/workflows/ci.yml`：前端 ubuntu-latest + cargo test windows-latest，dist 以 artifact 传递；本地与 CI 命令一致，见 docs/develop/README.md）。

窗口在 Rust 侧代码创建（`WebviewWindowBuilder` + `data_directory(<R>/cache/webview)`）；应用图标由 `apps/web/public/favicon.svg` 经 `tauri icon` 生成。智能体已是真实工具调用循环（文件 / 命令 / 检索 / 技能装载 / 计划审批全真实），**MCP 真实握手并入工具注册表已完成（A-01，见上文 MCP 集成层）**，**图片与扫描 PDF 的 OCR / VLM 摄入已完成（A-02，见 §6.3 管线）**，**专家接入会话已完成（A-03：`/` 与「+」菜单以 `[name](expert:id)` token 写入输入框，persona 后端按 id 读 kv 注入系统提示词）**，**会话附件已完成（A-05：材料化到 `data/attachments`，文本 64 KiB 内联 / 大文本与文档图片按需 read_file 读取 / 气泡点击预览）**，**上下文压缩体系已完成（A-04+B-03：模型摘要辅助请求 + 轮内 microcompact + reactive 超窗重试 + rapid-refill 熔断，见上文轮内上下文压缩段）**，**错误重试已完成（B-01：`net/retry.rs` 分类 / 退避 / Retry-After / 流中断恢复）**，**工具并行调度已完成（B-02：并发声明 + 分组调度 + 并行呈现，见上文「工具并行调度」段；2026-12-18 验收通过）**，**运行中追加输入已完成（B-04：排队随会话落库 + 轮末自动出队 + guide 两个模型步边界注入 + 队列条，见上文同名段；2026-12-18 含 GUI 验收）**，**无项目会话临时工作区已完成（A-26：轮首注入 `cache/agent-scratch/<session>`，文件 / 命令工具与技能脚本执行不再受项目门控，见 §6.2 / 工具面段；2026-12-18 含 GUI 验收）**，**过程时间线空白 + 交付文件契约已完成（A-27：`cleanStepText` 空行清洗 / `MdLite` 文件引用路由 / 缺失声明警告，见上文；2026-12-18 含 GUI 验收）**——下一项：阶段 3（B-05 检查点 / 回溯 / 会话 fork，或按需先做 B-10 / B-11）。

## 7. UI 开发注意要点（窗口尺寸适配规范）

> 背景：笔记本/小窗口（如 900×600）下曾出现弹层超出视口、弹窗随内容无限增高等问题。**所有新增 UI 必须遵守以下规则，PR 自查时逐条核对。**

1. **浮层（Popover/弹层）高度约束**
   - 一律使用 Radix 定位变量限制高度：`max-h-[var(--radix-popover-content-available-height,85dvh)]`（PopoverContent 已全局内置），禁止用 `calc(100dvh - 估算值)` 之类的固定公式 —— 触发器位置随窗口变化，估算必然失效。
   - PopoverContent 已默认 `flex flex-col + overflow-y-auto`：内容超限时整层滚动兜底。
   - 需要「搜索/底部固定项始终可见」的弹层：内部用 `flex flex-col max-h-[min(期望高,var(--radix-popover-content-available-height,期望高))]` + 列表区 `flex-1 min-h-0 overflow-y-auto`，固定区 `shrink-0`（参考 `project-picker.tsx`）。
2. **弹窗（Dialog）高度约束**
   - `DialogContent` 已全局 `max-h-[calc(100dvh-48px)]` + `flex flex-col`。
   - 中间内容一律包 `<DialogBody>`（内部 `flex-1 min-h-0 overflow-y-auto`），保证**标题与底部按钮固定、内容区滚动**；禁止把长列表直接放在 Dialog 直子级（会把弹窗撑高甚至溢出屏幕）。参考 `project-dialog.tsx`。
3. **长列表必须内滚**
   - 任何数量不可控的列表（任务、文件夹、模型、项目）都要有确定的滚动容器：父级 `min-h-0`（flex 链上每一层都不能少）+ 自身 `flex-1 overflow-y-auto`。
   - 弹窗内的**动态子列表**（如项目源文件夹）应给列表容器自身限高（如 `max-h-[200px] min-h-11 overflow-y-auto`），让列表局部滚动而非撑高 DialogBody —— 保证弹窗其余区块（名称/图标等表单项）不随列表增长滚出视野。参考 `project-dialog.tsx`。
4. **宽度约束**
   - 弹窗宽度用 `w-[min(480px,calc(100vw-32px))]` 形式；固定宽度组件（侧栏 272px）在小窗口下允许压缩主区，主区内容用 `min-w-0` 保证 truncate 生效。
   - chip 行、按钮行要允许 wrap 或截断（`truncate`），避免横向溢出。
5. **响应式断点（侧栏）**
   - 断点 `max-width: 1023px`（`NARROW_QUERY`，见 `workbench.tsx`）：进入窄窗口**自动折叠**侧栏；窄窗口下展开以**悬浮抽屉**呈现（fixed + 遮罩 + Esc 关闭，不挤压主区）；恢复宽窗口回到常规挤压式。
6. **UI 缩放（rem 基准）**
   - 外观页「界面缩放」：50% / 75% / 100%（默认）/ 125% / 150%，localStorage 键 `fangcun-scale`。
   - 实现：`document.documentElement.style.fontSize = 16 * scale + "px"`（`theme-provider.tsx`）。Tailwind 间距/尺寸类与项目内 rem 任意值随比例缩放。
   - **注意：禁止使用 CSS `zoom` 实现缩放** —— 实测其与 Radix/floating-ui 定位测量坐标系不一致（gBCR 含 zoom、offsetWidth/视口尺寸不含），会导致弹层 flip 失效与位置偏移。
   - **规范：新增 UI 一律用 rem 任意值**（如 `text-[0.8125rem]`、`w-[17rem]`），不用 px —— px 值不随缩放变化；`shadow-[...]` 内偏移、1px 边框等效果参数可保留 px。
8. **字号与圆角走语义令牌（UI 改版后）**
   - 字号只用语义类：`text-caption`（11，仅快捷键与角标）/ `text-label`（12）/ `text-body-sm`（13）/ `text-body`（14）/ `text-title-sm`（16）/ `text-title`（20）/ `text-display`（28），或等值的 Tailwind 默认档（`text-xs` = 12、`text-sm` = 14）。不要再写 `text-[0.xxxxxrem]` 这种自定义值。
   - 字重只用 400 / 500 / 600（`font-normal` / `font-medium` / `font-semibold`）。
   - 圆角只用 `rounded-sm`…`rounded-3xl` 档位，不写 `rounded-[0.xxxxxrem]`；胶囊形（`rounded-full`）只用于状态点与进度环。
   - 表面用 `surface-panel` / `surface-card` / `surface-overlay` / `field-surface` / `lite`；颜色用 `--text-*`、`--accent`、`--accent-fill`、`--status-*`、`--border`、`--border-strong`、`--surface-hover`、`--surface-selected`。**带 `glass` 字样的旧类名与旧变量别名已删除**，代码中不得出现。
   - 朱砂（`--accent` / `--accent-fill`）只用于选中标记、主操作、键盘焦点环；选中/悬停底色用 `--surface-selected` / `--surface-hover`，不要用 `color-mix(var(--accent) N%)`。
7. **验证清单（新 UI 提交前）**
   - [ ] 1600×1000 正常显示
   - [ ] **900×600 下无溢出**：弹层/弹窗完全在视口内，该滚动的能滚动
   - [ ] 内容增多（如连续添加文件夹/项目/任务）不会撑破容器（弹窗内容区/子列表各自内滚）
   - [ ] 玻璃圆角不被滚动条裁切（滚动容器已带细滚动条样式）
   - [ ] 窄窗口（<1024px）下侧栏自动折叠、抽屉展开/遮罩关闭正常
   - [ ] 界面缩放 50%/125% 下布局无溢出、弹层定位正确

## 8. 已知限制 / 遗留

- `radix-ui` 统一包已装但 `@radix-ui/themes` 与 `@radix-ui/react-icons` 仍在 web 依赖中未使用，可在后续清理
- 项目搜索（picker）与模型搜索为即时过滤，无防抖（数据量小，暂不需要）
- 「测试连接 / 同步模型」为真实接口（GET /models 探活与拉取）；MCP 已接入**真实握手**并入工具注册表（A-01：rmcp 客户端 + 连接池 + `mcp__` 命名空间工具面 + 审批风险门控，见 §6.5 MCP 集成层）；技能已收口为手动导入（原技能广场目录与内置工具演示数据已移除）
- 会话真实收发为**浏览器直连**：允许 CORS 的服务（自建 OpenAI 兼容服务、本地 Ollama）可直接对话；不允许的服务（如 BigModel 官方端点）报 CORS 错误 —— Tauri 壳阶段由 Rust 侧 HTTP 转发根治
- toast/dialog 的 portal 层级：`z-50/60/70`，若新增覆盖层注意排序
- IAB 自动化环境下 locator click 受限，视觉回归用坐标/脚本点击（仅测试技巧，与产品无关）
- 轮内上下文已具备三层压缩防线（A-04+B-03：轮内 microcompact + reactive 超窗恢复 + 跨轮 auto 模型摘要 / 熔断，见 §6.5）；软上限 64 模型步 + 硬上限 70 步兜底保留；reactive 摘要与 microcompact 均要求模型配置了 contextWindow（缺失时防线静默跳过，与前端 auto compact 同口径）
- 工具调用循环的已知边界：OpenAI 兼容端点的 reasoning_content 不做历史回放（DeepSeek 类「思考 + 多轮工具」场景可能需按供应商补）；端点不支持 tools 时降级纯对话（不自动剥工具重试第二次以上）
- 错误重试（B-01）只用通用分类，无厂商业务码映射表：以 429 / 通用限流文案表达「配额耗尽 / 并发上限」的供应商会被当成可重试（最多 10 次后退避耗尽）；重试期间已流出的部分正文会被丢弃后重放（不做 SSE 连接级 resume，语义上等价 ZCode core recovery）
- 工具并行调度（B-02）只覆盖同批连续只读工具（list_files / glob / grep / read_file / kb_list / kb_search / MCP readOnlyHint）；`run_command` 无论是否只读、写文件与控制类工具始终串行；并行组结果正文一次送达（不逐字流式）；同批超过 10 个只读调用按波次推进。并发的真实收益集中在 `grep / glob / read_file（文档 / 图片）/ MCP`——纯文本读取与列表扫描是同步短操作，`kb_search` 仍受 db / fts / vectors 全局锁约束
- 自动思考强度为发送时启发式解析（`resolveAutoThinking`），不感知模型端点的真实意图理解能力；「按任务让模型自评强度」需一次先导调用，暂不做
