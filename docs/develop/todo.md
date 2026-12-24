# 开发任务清单（TODO）

> 建立：2026-12-16 · 来源：桌面端全量代码走查（前端 + Rust 后端逐文件通读、构建/测试/lint 实测）+ ZCode v4.2.0 源码功能对比。
> 口径：方寸阁 = **个人、本地优先、以任务（会话）为中心的 AI 桌面工作台**；超出该定位的能力明确不做（见 §3）。
> 使用：每项含「现状 / 动作 / 验收」，完成一条勾选一条；整项完成后在 [changelog.md](./changelog.md) 记一轮，并同步 [architecture.md](./architecture.md) 对应章节。编号为稳定标识，新增任务续编（A-19+ / B-28+）。

## 0. 执行顺序总览

| 阶段 | 主题 | 任务 | 说明 |
| --- | --- | --- | --- |
| 0 | 止血 | A-09 → A-13 → A-10 → A-16 → A-17 | ✅ 2026-12-17 全部完成（CI 首跑两 job 全绿）；先消除真实缺陷与工程空白 |
| 1 | 补齐已承诺能力 | A-01 → A-02 → A-03 → A-05 → A-04+B-03 | ✅ 全部完成（A-01/02/03 2026-12-17；A-05、A-04+B-03 2026-12-18，含 GUI 验收；数据守护 A-25 于 2026-12-23 补齐备份 / 恢复入口与配置变更审计，含 GUI 验收） |
| 2 | 智能体循环强化 | B-01 → B-02 → B-04 → A-26 → A-27 | ✅ 2026-12-21 阶段收尾：五项全部完成且含 GUI 验收（B-01 / B-02 / B-04；A-26 无项目会话临时工作区；A-27 过程时间线空白 + 交付文件契约/引用预览；均 2026-12-18） |
| 3 | 体验扩展 | B-10 → B-05 → B-12 → B-13 → A-06~A-08、A-11、A-12、A-18 → B-16/B-18 | ✅ A-19（2026-12-17，处理步骤持久化 + 进度弹窗）、A-20（2026-12-17，预览原文/解析双视图）、A-21（2026-12-17，Office 版式原文）、A-22（2026-12-17，表格切片红线修复）、A-23（2026-12-17，全格式表格语义保护）、A-24（2026-12-17，索引冻结：锁重入死锁修复）、A-18（2026-12-17 实现，2026-12-22 含 GUI 验收）、B-10（2026-12-18 实现 WebFetch/WebSearch；2026-12-21 两次修订：移除付费搜索源 → 联网检索改由技能驱动 → 再改为应用原生多引擎搜索）、A-28（2026-12-21，技能包 scripts/references 全量落盘 + base directory ✅ 含 GUI 验收）、A-29（2026-12-21，原生多引擎搜索 + 联网总开关默认关闭 + 联网页重做 ✅ 含 GUI 验收）、A-30（2026-12-21，工具结果全部即时呈现 + 技能步摘要 + 串行耗时实测 ✅ 含 GUI 验收）、A-31（2026-12-21，产出卡行数修复 + 命令/脚本生成交付文件轮末登记 ✅ 含 GUI 验收）、B-05（2026-12-21，文件检查点 / 回退 / 会话 fork ✅ 含 GUI 验收）、B-12（2026-12-21，会话标题模型生成 + 标题来源 CAS + 手动改名入口 ✅ 含 GUI 验收）、B-13（2026-12-21，项目级权限规则持久化 + 始终允许 + 设置页管理 ✅ 含 GUI 验收）、A-06（2026-12-21，执行指令语义化：11 条后端模板 + compact 本地 + 指令表文档 ✅ 含 GUI 验收）、A-07 轻量档（2026-12-21，真实终端 IPC + 流式输出 + 进程树终止 + Ctrl + 反引号 ✅ 含 GUI 验收）、A-07 完整 PTY（2026-12-23，portable-pty 常驻 shell + xterm + stdin / resize / 交互式程序 + 关闭抽屉保活 ✅ 含 GUI 验收）、A-08（2026-12-21，PDF 换页分页 + lopdf 书签目录 + 「章节 · 第 N 页」切片标题 + 7MB 预览卡死修复 ✅ 含 GUI 验收）、A-11（2026-12-22，前端 Vitest 从 0 到 1：6 个纯函数测试文件 / 52 项断言 + CI 接入 ✅ 含 GUI 验收）、A-12（2026-12-22，根 / ChatView / 设置内容 ErrorBoundary + 有界 boot-log 诊断日志 + 关于页查看入口 ✅ 含 GUI 验收）、B-16（2026-12-22，侧栏任务搜索 + Ctrl+F + 命中片段高亮 + 结果定位命中消息；纯内存零后端改动 ✅ 含 GUI 验收）、B-18（2026-12-22，消息编辑重发：仅最后一条真实用户消息，确认后截断本轮 + 检查点删除，composer 回填含附件元数据，首条编辑标题重置；复用 session_rewind 零后端改动 ✅ 含 GUI 验收）；A-32（2026-12-23，设置页大屏适配：分档列宽 + 宽屏多栏 + 高度伸缩 + 弹窗档位，✅ 含 GUI 验收）；B-08（2026-12-23，system prompt 稳定段缓存锚点：稳定段 / 动态段双 system + 后置 user 附件 + Anthropic ephemeral 断点与滚动断点 + 用量缓存明细，并修复 Anthropic 端点归一化，✅ 含 GUI 验收）；阶段 3 全部完成（阶段 4 进展见下行） |
| 4 | 平台化（按需） | B-21/B-22 → B-24 → B-06 → 其余 P3 | B-21（2026-12-22 托盘 + 关闭三态（每次询问 / 隐藏 / 退出）✅ 含 GUI 验收）；B-22（2026-12-22 系统通知：Rust `tauri-plugin-notification` + 前端文案 / 偏好，轮次终态 / 审批等待 / 队列出队轮次触发，点击唤起并定位会话 ✅ 含 GUI 验收）；B-24（2026-12-22 实现 + 可视化修订：前端单源调度 + Rust 20s `automation-tick`、kv v2 可视化频率 / 锚点间隔 / 仅一次 / 高级 cron（v1 自动迁移）、5 分钟错过跳过、一次性派发即终结与手动运行消耗、20 条任务 / 200 条历史、后台会话复用 `runAgentFlow` + 无人值守审批、可视化编辑器 / 推理强度 / 立即运行确认 / 运行历史 ✅ 含 GUI 验收）；B-06（2026-12-22 实现：显式 `run_in_background` + 内存注册表 / 256 KiB 环形缓冲、`task_output`（block 等待）/ `task_stop` 进程树、终态通知下一轮注入、每会话 4 / 全局 8 上限、Unix 进程组 ✅ 含 GUI 验收）；B-07（2026-12-22 实现：后台子代理 + 审批透传 + parked / 续接 / 抽屉面板 + 类型专属模型（默认跟随会话）+ 主会话等待期间「工作中」；2026-12-23 呈现重构（单行摘要 + 抽屉 + 活动条）与缺陷修复（时长 / 叙述归位 / 过程步骤补全），✅ 含 GUI 验收；2026-12-23 呈现二次优化（每子代理独立会话页签、无总览页签 + 底部浮动胶囊 + 摘要行下折叠回写 + 会话 / 输入框宽度分档与窄态），✅ 含 GUI 验收）；A-14（2026-12-23，生产白名单 CSP + HTML 预览独立来源，✅ 含 GUI 验收）；B-15（2026-12-23 实现：会话控制起步三件 list_sessions / send_to_session / wait_sessions + 默认关闭门控 + 事件桥渲染层执行 + operation 排队 / any-all 等待 / 无人值守跳过审批，✅ 含 GUI 验收（2026-12-24））；B-17（2026-12-24 实现：`pinned` / `archived` / `unreadAt` 会话字段 + 侧栏全局置顶区 / 已归档折叠区 / 行操作菜单 / 后台终态未读点 + 搜索与会话控制过滤归档，✅ 含 GUI 验收（2026-12-24））；B-19（2026-12-24 实现：设置「用量」分区——7/30 天指标卡 + 每日堆叠柱状 + 模型分布 + 30 天外统计手动清理，消息 stats 前端聚合、无 Rust 改动，✅ 含 GUI 验收（2026-12-24））；B-20（2026-12-24 实现：后端 6 类上下文构成分解 + 前端分段条 / 图例 + approx 口径修复，✅ 含 GUI 验收）；B-23（2026-12-24 实现：Rust panic hook + 异常退出标记 + 启动横幅 + 运行期错误面包屑，✅ 含 GUI 验收）；B-26 后置（2026-12-24 实现：Tauri unstable 原生子 WebView + CDP 截图 / 渲染文本 + 遮挡守卫 + CSP 收紧，✅ 含 GUI 验收）；B-09（2026-12-24 实现：同批重复调用第 5 次拦截 / 只读重复合并 + 轮内 token 预算提醒，✅ 含 GUI 验收）；B-14（2026-12-24 实现：kv 记忆条目 + 动态段注入 + remember 工具 + 消息「记住这一点」+ 设置页管理 + 辅模型自动提取（脱敏 / 去重 / 原子落库），✅ 含 GUI 验收）；其余按需 |

优先级标记：`P1` 尽快做 · `P2` 排期做 · `P3` 有需要再做。

---

## 1. 表 A：项目自身欠账（应实现未开发）

### A-09 修复 ESLint 8 errors（含条件 Hook 真实缺陷）`P1`·阶段 0 ✅ 2026-12-17

**现状**：`chat-view.tsx:2546-2564` 的 `filesRequestSeqRef`（useRef）与对应 useEffect 位于 `if (!session)` 早退 return（2295 行）**之后**，违反本文件 2133 行注释自己立下的规矩——session 空→非空切换时 hook 数量不一致，React 状态槽位错位崩溃。另有 `react-hooks/set-state-in-effect` ×4（`workbench.tsx`、`workspace-tree.tsx` ×2、`composer-context.ts:44`）、失效 eslint-disable 注释 ×2。

**动作**：
- [x] 把 `filesRequestSeqRef` 与该 useEffect 迁到早退 return 之前（连带 `openDrawerTool` 上移，roots 写入并入其 `tabPatch` 参数保持单次批更新；实测行号 2603-2623/2354）
- [x] 处理 4 处 `set-state-in-effect`（实测报错点：`workbench.tsx:205` closeFilesDrawer → queueMicrotask；`workspace-tree.tsx:105/250/262` → 扫描键派生 / root 键控状态 / useMemo 祖先派生；`composer-context.ts:44` → 派生返回）
- [x] 清理 2 处失效的 eslint-disable 注释（`workspace-tree.tsx:132`、`workbench.tsx:208`）

**验收**：
- [x] `npx eslint .` 0 errors 0 warnings；「主页→会话→返回→再进会话」反复切换无崩溃；typecheck + build 通过（条件 Hook 根因经 lint 清零结构性消除；应用启动与页面渲染实测正常）

### A-13 单实例锁 `P1`·阶段 0 ✅ 2026-12-17

**现状**：无 single-instance 处理，多开会导致 SQLite WAL / `storage.root` 文件句柄竞争，有数据损坏风险。

**动作**：
- [x] 接入 tauri-plugin-single-instance（最先注册；启动数据层副作用整体后移进 `setup`，第二实例在插件初始化阶段即退出、绝不触碰 WAL / Tantivy 锁 / 迁移）
- [x] 第二实例启动时唤起并聚焦已有主窗口（首实例回调 show + unminimize + set_focus）

**验收**：
- [x] 双击两次 exe 仅一个窗口；第二实例触发已有窗口聚焦；任务管理器单进程（以 debug exe 双开实测：第二实例 exit 0、前台切至「方寸阁 · 个人工作台」、单进程）

### A-10 CI 门禁 `P1`·阶段 0 ✅ 2026-12-17

**现状**：无 `.github` 目录，typecheck / eslint / cargo test 回归全靠手跑。

**动作**：
- [x] GitHub Actions：npm ci → typecheck → eslint → cargo test（`ci.yml` 双 job：前端三查 ubuntu-latest、cargo test windows-latest 与开发环境一致；dist 以 artifact 传递满足 `generate_context!` 编译期要求）
- [x] 缓存 node_modules 与 cargo target（setup-node `cache: npm` + swatinem/rust-cache 按 Cargo.lock 键）

**验收**：
- [x] 本地三件套命令与 CI 完全一致（desktop/ 根：`npm run typecheck` / `npm run lint`（新增根 script）/ `npm run build` + src-tauri/ `cargo test`，均已本地跑通）
- [x] push / PR 自动执行三件套，任一失败标红（首跑已确认：run 49945576848 前端 + Windows cargo test 两 job 全绿，约 10 分钟）

### A-16 死代码清理 `P2`·阶段 0 ✅ 2026-12-17

**现状**：`mock.ts` 的 `initialSessions`（6 条演示会话）/ `initialProjects` / `demoMessages` / `richFormatDemo` 在桌面端已无人引用；`knowledge-data.ts` 约 **900 行**示例库/示例文档/切片生成器与 localStorage 迁移函数已无调用方（仅部分初始策略与 `detectDocType` 等仍被消费）；`session-drawer.tsx` FilesPanel 无 roots 时回退 `MOCK_WORKSPACE_ENTRIES` 假文件清单。

**动作**：
- [x] 删除 mock.ts / knowledge-data.ts 中已无调用方的演示数据与迁移函数（保留仍被消费的部分；knowledge-data 实测 607 行、删后 104 行，保留 `initialChunkPolicies` / `initialRecallPolicies` / `DEFAULT_DOC_MODELS` / `DOC_TYPE_META` / `detectDocType`）
- [x] FilesPanel 无 roots 时改空态提示，移除 `MOCK_WORKSPACE_ENTRIES`（TerminalPanel 的 ls 改用真实工作区条目 prop，未关联时提示）

**验收**：
- [x] typecheck / build / cargo test 通过；全仓库 grep 无 `MOCK_WORKSPACE_ENTRIES`；未关联项目的会话抽屉文件页签显示空态（代码路径：无 roots → 条目派生为空 → 空态卡片渲染）

### A-17 过时文案与注释清理 `P3`·阶段 0 ✅ 2026-12-17

**现状**：实现已真实但文案自嘲「原型」：About 页「桌面端个人工作台 · 原型阶段」「当前原型版本 v0.1.0」；`project-dialog.tsx` 头注释「原型阶段文件夹选择为 mock」+ 按钮「原型为模拟路径」（实际已是真实 `pickDirectory`）；`local-store.ts` / `store.tsx` 注释仍写「localStorage」（实际已迁 SQLite kv）；审批卡角标「对应 ZCode 计划审批（原型模拟）」。

**动作**：
- [x] About 更正版本描述（版本改 `getVersion()` 动态读取，去硬编码）；project-dialog 注释与文案更正；localStorage 注释改为 SQLite kv（核实：过时注释真身在 `lib/types.ts:250`（providers 实为 SQLite providers 表）与 `local-store.ts` 头部，`process-flow/store.tsx` 本无过时注释；侧栏/主题等真实 localStorage 用法保留）；移除审批卡「（原型模拟）」角标 ×2
- [x] 其余「原型」表述按实况纠偏（MCP 推导 / 上下文压缩指向 A-01 / A-04、演示终端去「原型」前缀改指向 A-07、占位预览文案改可操作提示等）

**验收**：
- [x] grep「原型」仅剩有意保留的边界说明（workbench 对原型 web 版的对比注释、store 启动边界说明共 2 处）；UI 无「模拟 / 演示」自嘲字样（过程流「模拟」角标为持久化快照兼容字段，模型不可用回退时属实显示）

### A-01 MCP 真实握手并入工具注册表 `P1`·阶段 1 ✅ 2026-12-17

**现状**：README 路线图第 2 项。前端 MCP 子页 UI 完整（接入/导入/详情），但 `extensions-data.ts` 的 `deriveMcpTools` 用种子哈希伪造工具列表（700ms setTimeout 假装同步）；后端零 MCP 代码；**已同步的「工具」完全不进 agent 循环**——「接入 MCP 三步」承诺缺第三步。

**动作**：
- [x] Rust 侧 MCP 客户端：选型定案官方 rmcp SDK（3.15，client + stdio/Streamable HTTP 传输 + which-command 解析 Windows .cmd shim）；新增 `mcp/client.rs`（连接/握手/工具映射/调用转发/错误分类，命令白名单校验、argv 直传不经 shell）、`mcp/mod.rs` 连接池（按配置指纹复用/重建，Drop 回收子进程）、`mcp/config.rs`（kv 键 `fangcun-mcp-servers` 结构化 command/args/env/url + 旧 endpoint 拍平数据迁移）
- [x] MCP 配置以后端为权威落库：agent 轮次循环直接读 kv 装配外部工具面；前端 `parseMcpConfig` 保留导入解析职责并升级为结构化输出
- [x] agent/tools 注册表按「已启用 MCP 服务器」动态并入外部工具：命名空间 `mcp__<serverId>__<tool>`（限长 64、索引表保留原名）、能力门控（未启用/无工具不进面）、readOnlyHint→低风险计划模式可用否则中风险走审批矩阵、结果文本 20K 钳制；新 IPC `mcp_sync_tools` + 系统提示词「外部工具（MCP）」段
- [x] 前端删除 `deriveMcpTools`，同步按钮改真实握手（`mcpSyncTools` → 后端 initialize → tools/list），失败按 配置/进程/握手/列表 分类给诊断 toast；McpDialog 拆结构化表单（命令单 token + 参数逐行 + env KEY=VALUE / URL 校验），编辑连接目标变更自动清工具重同步

**验收**：
- [x] 协议级端到端测试（`mcp/client.rs::e2e_filesystem_stdio_roundtrip`，`--ignored` 本机跑）：npx 真实拉起 `@modelcontextprotocol/server-filesystem` → initialize 握手 → tools/list 列出真实工具（read_file 的 readOnlyHint=true 正确映射）→ tools/call 读回真实文件内容；cargo test 115 项全绿
- [x] `grep deriveMcpTools` 无结果（源码内；`.mimosa/hook-state` 基线快照除外）；eslint 0/0 + typecheck + build 全绿
- [x] GUI 人工确认（2026-12-17 用户实测）：设置页接入 filesystem server 同步真实工具 → 会话内模型调用返回真实结果 → 禁用后下一轮工具面即时收缩 ✅

### A-02 OCR / VLM 摄入管线 `P1`·阶段 1 ✅ 2026-12-17

**现状**：README 路线图第 1 项。设置页文档模型 UI 与 `kb_state` 的 `ocrModelId` / `vlmModelId` 字段已就绪（`kb.rs`），但 `ingest.rs` 对图片直接拒绝（「桌面端暂未接入」），后端无任何 OCR/VLM 调用路径——只差消费端。

**动作**：
- [x] 摄入管线 `extract` 步骤分支：图片（png/jpg/jpeg/gif/webp/bmp，≤8MB）→ VLM 转写；扫描 PDF（无文本层）→ lopdf 逐页取最大 DCTDecode 内嵌图（≥300×300 过滤图标印章，上限 30 页）→ 逐页串行转写 → `## 第 N 页` Markdown 汇总，失败页留占位说明不阻断
- [x] 遵循现有六步管线语义（prepare/extract/chunk/index/embed/finish）与「失败不阻断其他文档」；`extract_with_visual` 统一兜底（chunk 回退路径同口径）；无 VLM/OCR 配置、所配模型删除 / 停用、无扫描图等场景均给具体中文原因
- [x] VLM 调用走 `net.rs` 新增 `vision_transcribe`（chat-completions `image_url` dataURL 与 anthropic-messages `image.source.base64` 双协议非流式，`temperature:0` + maxOutput 缺省 8192，180s 超时；请求体构建 / 响应提取为纯函数单测守护）；模型选择 VLM 优先、OCR 兜底（prompt 区分版式转写 / 逐字识别）
- [x] 前端处理步骤条视觉转写子状态：`extract` running 事件携带「视觉转写 · 第 i/n 页（页 N）」detail 逐步推进（`applyProcessEvent` 原生支持）；文档模型弹窗与解析步骤文案与实况对齐

**验收**：
- [x] 协议级：lopdf 程序化构造双页扫描 PDF 夹具测试（DCTDecode 整页图命中、FlateDecode / 小图标过滤）+ 125 项 cargo test 全绿；`e2e_scan_pdf_fixture`（`--ignored`）生成验收资产 `D:\Cache\ZCode\vision-acceptance\`（截图 PNG/JPEG + 两页扫描 PDF）
- [x] GUI 人工确认（2026-12-17 用户实测）：导入 `acceptance-shot.png` 与 `acceptance-scan.pdf`，切片包含转写文本且 `kb_search` 可命中「QZ-9F4K-X2」；未配置视觉模型时步骤条给出具体原因而非静默 ✅
- [x] 验收反馈修复（2026-12-17 第十四轮）：①扫描 PDF 卡「解析」——`pdf_extract` 对缺 MediaBox 扫描件 panic 穿透（摄入 async 任务静默炸死管线；预览同步命令更在 WebView2 FFI 回调栈内直接 abort 闪退），防护收敛到共享 `doc::extract_pdf_text_guarded`（catch_unwind）+ `needs_visual` PDF 恒兜底视觉转写，扫描 PDF 预览失败回退展示 `doc_texts` 转写文本；②kb_search 恒报「余量不足（预留 0 tokens）」——maxOutput=窗口 时输出预留吃光预算，加 40% 窗口上限钳制；附带 sweep 启动收口遗留 processing 文档节点（详见 changelog 第十四轮，131 项测试全绿）

### A-03 专家（领域 Agent）接入会话 `P1`·阶段 1 ✅ 2026-12-17（⚠️ 2026-12-23 专家功能已全量移除，本条仅存历史，见 changelog 第五十三轮）

**现状**：设置页专家 CRUD 真实落 kv（`fangcun-experts`），但会话侧零消费：无切换入口、prompt 不进系统提示词——功能孤岛，「可在会话中切换」的承诺未接通。

**动作**：
- [x] 专家沿用技能入口（验收改造 2026-12-17）：`/` 面板与「+」菜单列出专家，选中写入 `[name](expert:id)` 输入框 token（pill 随消息可见），底栏常驻 chip 已移除；单条消息只保留一个专家（选择即原位替换，同项再选即取消）
- [x] `AgentRunInput` 增加专家字段；`prompt.rs` 注入专家 persona 与约束段（携带口径与 A-01 MCP 同构：IPC 只传 `expertId`——前端从本轮消息 refs 推导，后端轮首读 kv `experts.rs::load_expert` 取 persona 全文，专家删除下一轮即时失效；`# 当前专家` 段插在身份段后、工作方式段前，尾附「不覆盖工作方式/安全/审批规则」纪律）
- [x] 生效范围：专家 token 随消息走（每条消息独立，同技能 token 语义）——消息气泡内以 pill 回显，后续消息不带 token 即回默认人格；会话切换无需额外状态（token 在消息文本中天然持久化）

**验收**：
- [x] 创建「翻译专家」，`/` 或「+」选入后输入框出现专家 pill，发送后系统提示词包含其名称与描述（单测 `prompt_injects_expert_persona` 守护注入与段序）；下一条消息不带 token 恢复默认人格；删除专家后消息 token 不再注入（2026-12-17 用户实测通过）

### A-05 附件（attach）落地 `P1`·阶段 1

**现状**：composer 附件仅把 `[name](attach:name)` token 插入文本，**文件本体不读、不进模型上下文**，模型看不到附件内容。

**动作**：
- [x] 附件选择（`pick_attachments` 原生多选 + Tauri 原生拖拽 `onDragDropEvent`）→ `attach_import` 材料化到 `data/attachments/<id>/<name>`，token 改 `[name](attach:<id>)`（旧 `attach:name` 兼容降级为仅名称）；读内容：纯文本 ≤256KB 内联；超限走路径引用并提示 `read_file`（附件库挂为只读附加根，`read_file` 上限提至 8MB 修复原 256KB 死路）；图片复用 A-02 视觉转写（VLM 优先 / OCR 兜底，未配模型给明确说明不阻断）
- [x] `turn_text` 渲染附件块（`turn_text_with_attachments`：文件名 + 大小 + 正文 / 路径引用 / 视觉转写 / 占位说明；随本轮 user 消息入史，历史轮次只留名字行）
- [x] 会话恢复后附件引用仍可预览（气泡附件 pill 点击 → `attachment_preview` 按 id 复用 `build_preview`（office / pdf / 图片 / 文本）；附件 GC：会话删除即时清理 + 启动 `sweep_stale` 回收无引用目录）
- [x] 第二十五轮修订（2026-12-17，ZCode 对齐 + 过程流修复）：文本内联上限 256 KiB → **64 KiB**；大文本 / PDF / Office / 图片只给附件库路径，由 `read_file` 按需读取（PDF/Office 提取 Markdown 正文、图片触发视觉转写、单次 25k tokens 截断并给下一页 offset）；轮首不再做视觉转写；`turn_text` 所有历史轮渲染附件大小与 `id/name` 路径。前端修复 `onReasoning` 读 `turn.ran` 的 TDZ（附件高思考档下 reasoning 帧全抛 ReferenceError → 零步骤）、开启思考时首帧即建思考条目、工具步后思考条目轮换、`startProcess` 移入 `runStream`（retry / autoStart 不再被上一轮 lastSeq 吞事件）

**验收**：
- [x] 拖入一个 ts 文件提问「这个文件有什么问题」，回答引用真实内容；超大文件自动降级路径引用；刷新后会话内附件可再预览（2026-12-18 用户实测通过）
- [x] 第二十五轮场景：小文档附件发送即出现思考/读取步骤；74 KB HTML 首帧明显加快且过程流出现 read_file 步骤；docx/pdf 可读；图片按需转写（未配 VLM 给明确提示）；重试步骤从 0 开始（2026-12-18 用户实测通过）

### A-04 + B-03 上下文压缩体系（模型摘要 + 三层防线）`P1`·阶段 1 ✅ 2026-12-18（GUI 验收通过）

**现状**：已有手动 /compact + 85% 阈值自动触发，但摘要为**确定性抽取式拼接**（`context-compact.ts` 自述「原型阶段不额外调用模型」）；无 microcompact、无超窗补偿、无熔断。

**动作**：
- [x] 摘要改模型生成：后端新 IPC `agent_aux_request`（复用 `stream_model_step` 流式通道：双协议 / SSE 聚合 / 签名重试；独立轻量通道不进 agent 注册表，120s 超时），提示词由后端按 operation 单一事实源提供（`agent/compact.rs` 中文 5 节结构，对标 ZCode prompt.ts 精简版，用户指令逐字保留）；前端 `planCompaction` 拆「范围选择（纯同步）+ 异步模型摘要」，失败 / 输出无效自动回退确定性抽取（`compaction.source` 标注 model / fallback，压缩永不失败阻断），输入超窗 60% 从最早轮丢弃重试 ≤2 次；压缩请求用量记入摘要消息 `compaction.usage` 单独记账
- [x] microcompact：后端 `agent/compact.rs` + `loop.rs` 轮内实现——每模型步请求前检查 token 压力（真实 usage 与历史估算取大者 ≥ 窗口 85%，与前端 COMPACT_THRESHOLD 同口径），按「assistant(tool_calls)+其全部 tool result」分组保留最近 3 组，更早组 Tool 消息整体替换占位行 `[旧工具结果已清理] 工具名(入参摘要)·原结果约 N tokens`（tool_call_id 保留，协议配对不破坏）；节省 <256 tokens 整体放弃；ctx.history 轮末即丢弃故直接替换无需投影层（方寸阁跨轮历史本就不含工具全文，主战场即轮内）；过程流新增 `compact` 步骤 kind 实时可见
- [x] reactive：`loop.rs` 超窗错误拦截（`net::is_context_exceeded` 对标 ZCode MODEL_CONTEXT_EXCEEDED_MARKERS 双语 markers）→ 先 microcompact 再辅助请求摘要早前历史（保留 System 前缀 + 最近 2 组，摘要以 user 消息回填）→ 重试本步；每模型步限 1 次 + 每轮摘要限 2 次，恢复失败原错误照常上抛
- [x] 熔断：前端 rapid-refill breaker——auto 压缩触发时距上次压缩不足 2 轮再触阈值 = 快速回填，连续 3 次 → 停止自动压缩 + toast 提示（手动 /compact 或新会话）；手动压缩成功即重置计数（对标「手动不经过 breaker」）；计数按会话隔离（A-18 并行），CompactionCard 展示来源与压缩请求用量

**验收**：
- [x] `cargo test --lib` 178 项全绿（新增 11 项：microcompact 分组 / 占位 / 门槛 / 压力判定 ×4、reactive 保留起点 / 渲染截断 ×4、超窗 markers 分类、aux usage 口径）；`cargo check` 0 警告；前端 eslint 0/0 + typecheck + build ✅
- [x] 长会话自动压缩后模型仍记得早期关键结论；上下文环显示下降；压缩请求单独计入用量；连续塞满场景触发熔断提示而非死循环（2026-12-18 用户实测通过）

### A-06 执行指令语义化 `P2`·阶段 3 ✅ 2026-12-21（含 GUI 验收）

**现状**：`composer-context.ts` 的 12 条 `/` 指令中仅 `/compact` 有真实前端行为，review/fix/test/run 等 11 条只是把指令名拼进请求文案，无前后端语义。
**ZCode 依据**：内置 prompt 型命令（`/init`、`/workflow`）由 bootstrap 展开成完整提示词后进入普通 runtime turn（`builtin-prompt-command.ts`，`$ARGUMENTS` 替换）；自定义指令是 Markdown prompt 模板，正文作为 hidden model-visible command context，权限 / 计划模式 / 审批不被命令绕过（`docs/design/v2/custom-commands.md`）。

**动作**：
- [x] 逐条裁决：12 条全部保留——11 条映射为后端模板（review / fix / test / refactor / doc / summary / polish / commit / run / goal / workflow），`/compact` 保持前端本地压缩；goal 明确映射到 todo 清单 + 完成标准，workflow 明确是「分步执行」而非动态工作流 / 子代理，避免空承诺（2026-12-21）
- [x] 新 `agent/commands.rs`：内置模板表（每条含 `{args}` 占位）+ 最后一条 user 消息 command refs 解析 + 多指令合并 + token 边界与参数提取；`prompt.rs` 注入「# 当前执行指令」段（身份段后、工作方式段前；模板内声明不覆盖安全 / 审批 / 计划模式 / 交付文件契约）；`loop.rs` 轮首渲染（2026-12-21）
- [x] 指令表文档化：新 [commands.md](./commands.md)（12 条触发 / 行为 / 示例 + 机制 + ZCode 依据 + 维护约定），README 索引同步（2026-12-21）

**验收**：
- [x] 自动化：`cargo test --lib` 279 项全绿（新增 commands 6 项：模板表完整性 / 末条 user 才注入 / 参数提取与多指令 / token 边界 / 未提供参数占位 / compact 不入表；prompt 注入 1 项：段位与空白段）；`cargo check` 0 警告；前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-21）
- [x] GUI 验收（2026-12-21 用户实测通过）：`/review` 只读审查并列出发现；`/run git status` 真实执行；`/fix` 走「根因 → 最小修复 → 验证」；`/commit` 查看 diff 后直接提交（不 push）；`/goal` / `/workflow` 建立并推进任务清单；无「只拼文案」的指令

### A-07 终端面板真实化 `P2`·阶段 3 ✅ 2026-12-23（轻量档 + 完整 PTY，含 GUI 验收）

**现状**：`session-drawer.tsx` TerminalPanel 原为「原型演示终端」（仅 ls / clear / help），Ctrl + 反引号 快捷键未绑定；真实命令执行能力后端已有（run_command）。

**动作**（两档，先轻后重）：
- [x] 轻量：新增受控 `terminal_run` / `terminal_kill` IPC（一命令一进程；cwd 限定项目根 / 无项目会话 scratch，复用 canonicalize 包含校验）；stdout/stderr 经 Tauri `Channel` 流式推送（增量 UTF-8 解码 + 有状态去 ANSI；单路 2MB 上限），停止按钮 / Ctrl+C 结束进程树；终端面板在页签切换时保持挂载（保留输出历史），关闭抽屉 / 切换会话时终止运行；`Ctrl + 反引号` 打开 / 聚焦终端页签（设置页打开时不抢快捷键）；命令历史上下键、clear / help 本地命令保留（2026-12-21）
- [x] 完整：PTY 常驻会话（portable-pty + xterm，支持 stdin / resize / 交互式程序）——按 ZCode `terminalService.ts / TerminalSession.tsx` 口径落地：Rust `terminal.rs` 重写为 `PtyHub` + `terminal_open / write / resize / close`，`started` 先于任何 data（保证 xterm 能回 DSR）、原始字节 base64 直通、shell 候选链（pwsh → powershell → cmd）、先 fit 再 create、ResizeObserver + resize 单飞、主题跟随、关闭抽屉保活 / 关页签才杀进程（2026-12-23）

**验收**：
- [x] 自动化：`run_streaming` 输出 / 退出码、取消终止进程、UTF-8 跨块、ANSI 跨块单测通过（2026-12-21）
- [x] 完整档自动化（2026-12-23）：`cargo check` 0 警告、`cargo test --lib` 362 passed / 4 ignored（terminal 新增尺寸钳制 / Windows verbatim cwd 前缀剥离 / PowerShell 重绘跨块 / shell 候选链 / shell 可用性 / PTY 冒烟含 DSR 应答）；前端 `npm test` 24 files / 194 passed（`lib/terminal.test.ts` 10 项：尺寸钳制 / base64 解码 / 退出文案 / shell 名 / resize 单飞队列）、typecheck / lint / build 通过
- [x] 完整档 GUI 验收（2026-12-23 用户实测通过）：PowerShell 提示符与颜色正常；`cd` / 环境变量跨命令保留；`python` / `node` REPL 与交互式程序可用；Ctrl+C 中断、有选区复制；拖拽抽屉宽度与全屏切换后列宽同步；关闭抽屉后 `npm run dev` 继续、重开历史仍在；关闭终端页签 / 切换会话 / 删除会话后进程树结束；明暗主题跟随；中文输出正常；`\\?\` 路径前缀修复后提示符 / 状态栏显示 `D:\Work\SP`
- [x] 轻量档 GUI 验收（2026-12-21 用户实测通过）：`Ctrl + 反引号` 打开终端；面板内 `git status` 返回真实输出；`npm run dev` 持续流式输出且停止按钮 / Ctrl+C 可终止进程树；切到文件页签再切回历史仍在；关闭抽屉 / 切换会话会清理运行中命令

### A-08 PDF 结构化解析增强 `P2`·阶段 3 ✅ 2026-12-21（含 GUI 验收）

**现状**：`pdf-extract` 仅纯文本 + 空行分段，无标题层级/表格识别，切片质量依赖正文提炼标题兜底。

**动作**：
- [x] 评估升级路径：不引入 pdfium / mupdf / pdf.js；正文继续用 pdf-extract，按换页符 `\u{c}` 分页，书签用已有 lopdf 读 `/Outlines`（直接目标 / `/A /D` / 命名目标，深度 ≤8、≤200 条、环检测；扫描件继续走 A-02 视觉转写）（2026-12-21）
- [x] 页码元数据进切片标题：多页每页注入 `## {章节标签} · 第 N 页`（无新书签沿用上一节；标签截 20 字保证页码留在标题尾段），预览块流同步显示页 / 章节标题；单页 PDF 不插页号，避免污染正文提炼标题（2026-12-21）
- [x] 验收反馈修复（2026-12-21）：知识库 7MB PDF 打开「原文档」不再预取解析结果（前端按需加载），后端预览解析全部移出主线程（async + spawn_blocking）；PDF 已有 transcript 时直接构造解析块流，不再打开原件重解析；`doc_preview_raw` 异步读字节

**验收**：
- [x] 自动化：分页 / 尾空页 / 单页 / 标签截断 / 页内沿用 / 嵌套与命名书签解析 + `chunk_text` 标题同时含章节与「第 N 页」、续段保留页码（2026-12-21）
- [x] GUI 验收（2026-12-21 用户实测通过）：导入带书签的多页 PDF，切片标题含「章节 · 第 N 页」；检索「第 N 页」或节号可命中；解析结果预览显示页 / 章节标题；单页 PDF 标题不被页号污染；扫描 PDF 仍按页视觉转写；7MB PDF 打开「原文档」不卡死、切「解析结果」不冻界面

### A-11 前端测试从 0 到 1 `P2`·阶段 3

**现状**：Rust 有 107 个单测，前端 **0 个测试文件**；多个高价值纯函数裸奔。

**动作**：
- [x] 引入 vitest；优先覆盖：`process-flow/reducer.ts`（seq 去重 / 乱序 / 缺口超时）、`context-usage.ts`（锚点失效）、`doc-tree.ts`（移动合法性 / 三态勾选）、`chat-service.ts`（tokens 估算）、`composer-context.ts`（触发解析 / token 编解码）；另补 `boot-log.ts` 旧格式兼容 / 20 条上限
- [x] npm scripts：`test` / `test:watch`；并入 CI（A-10）

**验收**：
- [x] 上述纯函数有含边界情况的断言；`npm test` 本地通过（6 files / 52 tests；2026-12-22），CI 前端 job 已加入同命令（推送后生效）

### A-12 React ErrorBoundary `P2`·阶段 3

**现状**：全局无 `componentDidCatch`，任何渲染异常 = 白屏，只能重启。

**动作**：
- [x] AppShell 外层全局边界 + ChatView / 设置页局部边界（ChatView 按会话 id、设置内容按分区 resetKeys 自动复位）
- [x] 兜底 UI：「复制错误 + 重载」；错误摘要写 kv 面包屑（boot-log 改有界 20 条数组，兼容旧单对象；关于页可查看 / 刷新 / 复制）

**验收**：
- [x] 手动抛错场景显示兜底卡片而非白屏；重载后应用可用、面包屑可查（2026-12-22 用户验收通过；自测覆盖 settings / chat / app 三类 scope、复制错误、诊断日志可见 render.error）

### A-18 多会话并行生成 `P2`·阶段 3 ✅ 2026-12-22（含 GUI 验收）

**现状**：`chat-view.tsx` 自述「原型阶段同一时间只允许一条生成」（`anyGenerating` 全局守卫），多任务只能串行等待；后端 agent 注册表本身按 sessionId 索引，已支持并发。

**动作**：
- [x] 生成态从全局单值改按 sessionId 判定（拆 anyGenerating 守卫与 composer busy 源）——`ProcessFlowProvider.generatingSessionIds` 数组 + 启停按会话；chat-view busy / autoStart / 重试守卫全部按会话派生
- [x] 并发上限（2~3）+ 超限排队提示；侧栏多会话呼吸点并行——上限 3：本会话生成中提示等待、达上限 toast；autoStart（主页发送）在上限满时保持等待并提示「其它会话完成后自动开始」；审批改为按会话索引 `pendingConfirms`（并行时互不覆盖、归属正确会话）；侧栏呼吸点本就按会话消息状态派生，多会话并行自然同时显示

**验收**：
- [x] 两个会话同时流式生成互不干扰；超上限时提示排队；审批弹窗归属正确会话（2026-12-22 用户实测通过；上限行为为提示等待 + autoStart 自动开始，未做显式排队队列）

### A-19 文档处理步骤持久化 + 进度弹窗 `P2`·阶段 3 ✅ 2026-12-17

**现状**：文档处理六步（prepare→extract→chunk→index→embed→finish）状态仅经 Tauri `Channel` 逐帧推送给前端内存态 `docProcess`，**本身不落库**——应用重启 / 切页后步骤条丢失，无法回看「什么时间做了哪一步、成败、耗时」。展示方式差：步骤条内联在卡片下方占位、详情抽屉另起一块，窄卡片里逐节点堆叠可读性差。

**动作**：
- [x] 后端新增 `doc_process_runs` 表（一轮导入 / 重新处理一行：归属 / 时间 / 状态提真实列，步骤明细数组存 data JSON）；`RunRecorder` 随步骤事件迁移整行回库，running 中间进度只刷内存不落库、finish 收口整轮、错误传播路径 `fail_open` 兜底；每文档保留最近 20 轮、文档删除级联清理、启动 `sweep_stale_runs` 收口上个进程遗留的 running 断尾
- [x] `commands.rs` 引入 `StepSink`（Channel 推送 + 落库双写），`run_doc_steps` 拆壳 / 内层、`extract_with_visual` / `finish_failed` 改走 sink；新 IPC `kb_process_history`
- [x] 前端 `DocProcessDialog`：本轮实时步骤（Channel 驱动）+ 持久化历史（每轮起止时间 / 总耗时 / 各步时刻·耗时·状态·说明，历史节点支持「从此步重跑」）；卡片内联步骤条改「处理进度 / 处理记录」文字按钮、详情抽屉同入口，删 `DocStepBar` 与 `expanded` 态

**验收**：
- [x] `cargo test --lib` 129 项全绿（新增 4 项：落库收口 / fail_open / 启动清扫 / 保留轮数裁剪）；`npx eslint .` 0/0、`npm run typecheck`、`npm run build` ✅、`cargo check` 0 警告
- [x] GUI 人工确认（2026-12-17 用户实测）：导入 / 重新处理后重启应用，卡片「处理记录」与详情抽屉仍能回看各轮步骤、时间、耗时与失败原因 ✅

### A-20 知识文档预览「原文档 / 解析结果」双视图 `P2`·阶段 3 ✅ 2026-12-17

**现状**：文档详情抽屉只有解析结果一个视图（DocContent → markdown 投影）；PDF / 图片 / HTML 看不到原件版式——扫描 PDF 尤其（转写文本丢失版式），与产出面板 HTML 预览「预览 / 源码」切换的体验不对齐。

**动作**：
- [x] 后端：新 IPC `doc_preview_raw`（原件字节 raw 响应免 base64 膨胀，20MB 上限超限引导外部打开）；`doc_preview_doc` 的 Doc 载荷附 `transcript`（doc_texts 入库正文——解析结果视图与检索命中同源，图片 / 扫描 PDF 的转写文本由此而来）
- [x] 前端：详情抽屉预览页签加「原文档 / 解析结果」切换（原件可内嵌渲染的 pdf / 图片 / html / 纯文本默认原文，office 系默认解析结果；选择按文档键控派生，遵守 A-09 口径无 setState-in-effect）；原文渲染 pdf→blob iframe（WebView2 内置查看器）、图片→复用 dataUrl、html→srcDoc 沙箱、txt/md→pre；blob URL 重加载 / 卸载回收

**验收**：
- [x] cargo test 131 全绿（wire 形状测试覆盖 transcript）；eslint 0/0 + typecheck + build ✅
- [x] GUI 人工确认（2026-12-17 用户实测）：图片 / PDF / HTML 原文与解析切换正常 ✅；Office（docx/xlsx/pptx）原文预览当时未做——拆出 A-21 补齐

### A-21 Office 文档版式原文预览 `P2`·阶段 3 ✅ 2026-12-17

**现状**（A-20 遗留）：详情抽屉 office 系只有「解析结果」（markdown 文本）一个视图；WebView2 无法渲染 OOXML 二进制原件，但后端 `DocContent` 的 blocks/sheets/slides 结构化数据完整——缺的只是前端版式渲染。

**动作**：
- [x] `TablePanel` / `SlidesPanel` / `BlocksView` / `ImagePanel` 从 session-drawer 抽到共享模块 `components/doc/doc-viewers.tsx`（导出；`code` 参数改可选），session-drawer 改 import（无循环依赖）
- [x] 详情抽屉：`previewState` 保留 `payload.doc`；`supportsRawPreview` 放行 office（出切换钮、默认「原文档」）；原文渲染 xlsx→TablePanel（多 sheet 切换 + 边框表格）、pptx→SlidesPanel（分页卡片）、docx→BlocksView（标题层级/列表/表格块流）

**验收**：
- [x] 三件套全绿（typecheck / eslint 0/0 / build）；后端零改动
- [x] GUI 人工确认（2026-12-17 用户实测）：docx / xlsx / pptx 详情抽屉「原文档」显示版式化结构（表格有边框、多 sheet 可切、幻灯片分页），切「解析结果」回 markdown 文本

### A-22 表格切片行完整性 + 表头重复 `P1`·阶段 3（红线修复）✅ 2026-12-17

**现状**：大表格行被切断分到两个分段、数字按小数点切开（`3.14` → `3.`+`14`）导致知识库数据异常——根因：表格投影行间无空行被当成一个巨型段落，超限走 `split_long_paragraph` 逐字符硬切，`SENTENCE_BOUNDARIES` 含 `.`/`，` 且无数字守卫；列表有 `split_list_block` 行级保护而表格没有，单测零覆盖。

**动作**：
- [x] `split_table_block`（仿列表判定）：表格块按行组拆独立装箱单元，每单元 = 表头（首行+分隔行）+ 行组（≤ child_max）；单行超限整行独立成单元（行原子）
- [x] `split_long_paragraph` 双兜底：数字守卫（`.` `,` `;` `，` `、` 两侧均为数字不算边界，保护 3.14/1,234）；表格段落只在 `\n` 行边界切
- [x] 3 项守护单测：表格行完整 + 表头重复 + 数据行不丢不重、小数守卫、表格行原子

**验收**：
- [x] `cargo test --lib` 135 项全绿；chunk_text 表格场景从此有守护
- [x] GUI 人工确认（2026-12-17 用户实测）：导入大表格 xlsx → 切片管理各分段/分片表格行完整、均带表头；数值单元格无 `3.`+`14` 类碎片

### A-23 全格式表格语义保护（合并单元格 + 多级表头）`P1`·阶段 3（红线修复）✅ 2026-12-17

**现状**（A-22 后用户实测遗留）：①「订单跟踪表」首行为跨列合并标题，`sheets_to_markdown` 固定「首非空行=表头」→ 切片每段只重复标题行、真实表头沦为数据行；②calamine 只在合并区左上给值——纵向合并的分类列后续行为空、横向合并列错位；③docx 表格 gridSpan/vMerge 未处理（参差行 + 空串）、pptx 表格被拆散成段落、html 表格被剥标签拍平。用户口径：**不限文档类型，任何来源的表格都要保证表头/标题语义、合并语义、行完整性**。

**动作**：
- [x] 共享投影 `doc::rows_to_markdown_table`（全格式单一事实源）：前导单一值行拆为 `**标题**` 文本行脱离表格块；首行相邻重复（大类横向合并）+ 次行多样 → 两行多级表头；分隔行置于表头块后
- [x] Excel：`parse_spreadsheet` 按扩展名手动打开（xlsx/xls 读 `merge_cells_by_sheet_name()`）+ 新增 `fill_merged`（合并区左上值填充区格，纵→分类列每行自包含、横→修列错位）
- [x] docx：`tcPr` 读 `gridSpan`（补空列对齐）与 `vMerge`（continue 填上一行同列值）；pptx：`parse_slide` 识别 tbl/tr/tc 投影管道表（含 gridSpan/vMerge），不再散成段落
- [x] html：`html_to_text` 表格块先经 `html_table_rows`（colspan/rowspan 处理）转共享投影；OCR_PROMPT 补管道表要求（与 VLM 对齐）
- [x] 切片层 `split_table_block`：表头 = 分隔行前全部连续表格行（多级表头整体重复）

**验收**：
- [x] `cargo test --lib` 144 项全绿（新增 9 项：fill_merged×2、共享投影×2、多行表头重复、html colspan/rowspan、docx/pptx 合并 fixture、端到端「订单跟踪表」场景）；三件套 ✅、后端零 IPC 改动
- [x] GUI 人工确认（2026-12-17 用户实测）：「订单跟踪表」xlsx 从提取重跑 → 分段带真实表头无标题孤行；合并列表格每行分类列有值；含表格 pptx/html 导入后切片同样完整

### A-24 重处理索引冻结修复（锁重入死锁 + 瞬时文件占用自愈） `P1`·阶段 3（红线修复）✅ 2026-12-17

**现象**（用户实测）：重新处理文档卡在「索引」步骤并弹「拒绝访问」，随后整个应用无响应冻结。

**根因**（两层）：
- **冻结红线**：index 失败分支在持有 `db + fts + vectors` 三把锁时调用事件出口（`send` → `RunRecorder::flush` 再锁 db；`finish_failed` 再锁 db）——parking_lot 互斥锁不可重入 → 自死锁，死锁线程攥着全部全局锁 → 后续所有命令（含主线程同步命令）阻塞 → 全应用冻结。库证据：运行记录停 `index: running` 无 ended_at——failed 事件推到了前端却永远没能落库
- **拒绝访问触发**：同进程「embed 落盘 → 检索 → 重跑 index」路径在 Windows 原生复现干净通过（守护测试证明库代码无句柄问题）→ 归因环境性瞬时占用（杀软实时扫描、系统索引器、残留实例）

**动作**：
- [x] `commands.rs` index 步骤锁纪律重排：锁作用域内只产出 `Result`，释放全部锁后再 `send` / `finish_failed`；`finish_failed` 文档写明「调用方不得持锁」
- [x] `kb.rs` `write_doc_segments` 拆分：once 版每操作加错误上下文（清理旧全文索引 / 清理旧向量索引 / 全文索引写入失败）；外层失败等 400ms 原地重试一次（函数先删后写幂等设计，重试安全），二次失败合并上报含首错
- [x] `RunRecorder::flush` 硬护栏：`try_lock_for(2s)` 取代硬锁——旁路观测绝不允许阻塞管线（本就该如此，死锁违反了它自己的设计注释）
- [x] 回归守卫测试×2：`reprocess_index_after_embed_and_search_windows`（双写 + 检索穿插全链路）、`run_recorder_flush_survives_reentrant_db_lock`（持锁再入：等待→超时→跳过→恢复不死锁）

**验收**：
- [x] `cargo test --lib` 146 项全绿（新增 2 项）；`cargo check` 0 警告；前端与 IPC 零改动
- [x] GUI 人工确认（2026-12-17 用户实测）：对之前冻结的文档重新处理——即使索引再遇文件占用，重试自愈或明确报错，应用始终可交互；重启后历史可见失败轮次收口

### A-25 数据守护：启动快照 + 空覆盖留档 + 前端 boot 守卫 + 备份入口 / 配置审计 `P1`·阶段 1 ✅ 2026-12-18（2026-12-23 补齐备份入口与配置审计，含 GUI 验收）

**红线（后续开发改动持久化链路时必须保留）**：projects / providers 的保存是「`DELETE` 全表 + 按前端内存重插」的全量镜像，任何空状态落库都会清空整表；`db_save_sessions` 会按 payload 差异删除消息。因此镜像链路必须同时具备：启动快照、空覆盖留档、boot 完成前不写。

**动作**：
- [x] `db::backup_snapshot`（`VACUUM INTO` 一致性快照）；`bootstrap_state` 每次启动留档 `data/backups/startup-<ts>.db`（保留 12 份）
- [x] `commands::guard_empty_overwrite`：projects / providers 从「有」覆盖成「空」前强制留档，留档失败拒绝写入
- [x] 前端四个持久化 effect（sessions / projects / providers / composer）增加 `bootData` 判空守卫；BootGate 既有（启动失败不挂载 Provider）
- [x] 设置 → 常规「数据备份」入口（2026-12-23）：新 `src-tauri/src/backup.rs`——`backup_overview` / `backup_create`（manual-* 保留 20 份）/ `backup_export`（原生另存为）/ `backup_delete` / `backup_restore`（拒绝生成中轮次与活跃子代理；校验快照 `quick_check` + 必备表 → 建 `pre-restore-*` 安全留档 → 写 `data/backups/.restore-pending.json` → `app.restart()`；下次启动在 `db::open` 前替换主库、删除 WAL 边车并清空 FTS / 向量索引缓存，随后强制重建全文索引）；前端 `components/settings/data-backup.tsx` 提供列表（类型 / 时间 / 大小）、立即创建、逐条导出 / 恢复 / 删除与恢复中遮罩
- [x] 供应商 / 模型配置变更写审计留痕（2026-12-23）：新 `src-tauri/src/audit.rs` + `config_audit` 表（保留最近 1000 条）——`db_save_providers` 落库前按旧行做字段级 diff（供应商增删改 / 模型增删改 / 参数「旧 → 新」；API Key 只记末四位；忽略 normalize 默认字段噪声），与镜像同事务提交；`guard_empty_overwrite` 记录拦截 / 留档；启动装载 `first_run` 加固为「标记缺失且供应商为空」，标记缺失但已有供应商时跳过出厂预设并记 `guard/protect`（⚠️ 2026-12-23 第五十八轮：出厂供应商 / 模型预设整体移除，初始状态为空，`first_run` / `db_mark_bootstrapped` / `guard/protect` 随之删除；A-25 其余守护不受影响，见 changelog 第五十八轮）；恢复成功 / 失败写 `backup/restore` / `restore_failed`；设置页「配置变更记录」查看 / 清空
- [x] 伴随修复（2026-12-23）：`storage_migrate` 复制 `data/backups` 与 `data/skills`（此前迁盘后备份列表为空、技能包丢失，与 paths.rs 注释承诺不符）

**验收**：
- [x] 自动化（2026-12-23）：`cargo test --lib` **347 passed / 4 ignored**（新增 15 项：audit 8 + backup 6 + first_run 1）；`cargo check` 0 警告；前端 `npm test` **19 files / 165 passed**（新增 backup-format 6）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过
- [x] GUI 验收（2026-12-23 用户实测通过）：常规 → 数据备份列出启动快照；立即创建 / 导出 / 删除正常；恢复较早快照后应用自动重启、数据回到快照时刻、恢复前状态多出 pre-restore 留档、知识库检索仍可用；生成中发起恢复被拒绝；修改供应商 / 模型配置后「配置变更记录」出现字段级条目且 API Key 仅末四位；删除 kv `bootstrapped` 后重启不再覆盖已有供应商并留下「跳过出厂预设」记录；迁移存储根后新位置备份列表与技能包仍在


### A-26 无项目会话临时工作区（SKILL / 命令工具去项目门控）`P1`·阶段 2 ✅ 2026-12-18（含 GUI 验收）

**现状**：无项目会话 `workspaceRoots=[]` → `has_workspace=false` → 文件 / 命令工具不注册（`tools/mod.rs:186-242、316-330`），`run_command_tool` 还有第二道空工作区守卫，系统提示词直接写「不可用」；用户装载 `multi-search-engine` 技能时模型据此拒绝执行。`load_skill` 本身不受工作区限制，受限制的是技能需要的文件 / 命令能力。ZCode 核实：内置工具无条件注册（`core/src/tool/handlers/index.ts:243-360`），无项目时仍提供真实 conversation workspace 作为 cwd（`packages/services/src/paths.ts:94-97`、`packages/desktop/src/main/startupWorkspace.ts:136-144`），Bash 默认 cwd = 会话 workingDirectory（`core/src/tool/handlers/bash.ts:549-552`）。

**动作**：
- [x] `paths.rs`：`cache/agent-scratch/<sanitized session>` helper（清洗 / 创建 / 删除）+ 单测
- [x] `loop.rs`：无项目（含空白根）轮首注入 scratch 为完整工作区根；`PromptContext.scratch_workspace`；按值接收 `AgentRunInput` + 注入三态单测
- [x] `tools/mod.rs`：`resolve_command_cwd`——未传 cwd 默认第一个有效根，显式 cwd 仍走 `normalize_rel` + canonicalize 包含校验；审批卡显示工作目录；工具描述 / `command.rs` 注释同步
- [x] `prompt.rs`：临时工作区文案 + 终端行分口径 + 技能脚本 / 联网执行说明；scratch 与降级文案测试
- [x] `commands.rs` / `lib.rs`：`scratch_preview_file`（复用 `preview_file_in`）+ `db_delete_session` 清理 scratch + IPC 注册
- [x] 前端：`scratchPreviewFile`、`openWorkspaceFile` 无 roots 时走 scratch 预览、抽屉空态与 `/run` 文案
- [x] 文档：changelog 第三十轮 / architecture §6.2 / 工具面 / IPC / todo

**验收**：
- [x] `cargo test --lib` 204 项全绿；`cargo check` 0 警告；前端 typecheck / lint / build 通过
- [x] GUI 人工确认（2026-12-18 用户实测）：无项目会话技能 `load_skill` → `run_command` 在 scratch 执行、写脚本 / 产出预览正常；删除会话清理 scratch；有项目会话默认 cwd / 审批卡回归；计划模式与附件会话回归

### A-27 过程时间线正文空白 + 交付文件契约/引用预览 `P1`·阶段 2 ✅ 2026-12-18（含 GUI 验收）

**现状**（A-26 GUI 验收反馈）：① 工作过程时间线的思考 / 说明 / 工具 / 技能 / 命令正文被大段空白撑开；根因是 `ScrollFollowBox` 限高盒 + 正文直接渲染 `step.text`，空串 / 纯空白 / 首尾空行仍占详情区，流式贴底把前导空行顶到视口上方。② 无项目会话模型声称生成 `今日大事件速览_2026-12-18.md`，运行库证明只写了 `temp/*.py` 等 `temporary=true` 文件；回答里的文件名是行内代码（非链接），`MdLite` 无文件打开入口，`extractArtifactRounds` 又因 `written.length > 0` 跳过回答兜底，导致不可预览、产出为空。**该文件客观上不存在，不能从旧会话恢复。**

**动作**：
- [x] `process-timeline.tsx`：`cleanStepText`（去首尾空行，流式只去前导）+ `NarrationText` / 思考 / 技能工具 / command 输出 / `SteerNote` 空正文守卫；`ScrollFollowBox` 仅内容溢出且贴底时跟随
- [x] `agent/prompt.rs`：新增 `# 交付文件契约`（交付文件必须 `write_file`；禁止 shell 重定向；只有写入成功才能声称已生成；未写入明确说「尚未生成文件」）+ 单测
- [x] 新增 `lib/file-ref.ts`（`fileRefPath` / `extractFileRefs` / `hasFileClaim` / `normalizeFileRef`）
- [x] `md-lite.tsx`：`FileRefContext` + 行内代码 / 本地 Markdown 链接的 `onOpenFile`（有项目走 `fs_preview_file`，无项目走 `scratch_preview_file`；外部链接不变）
- [x] `chat-view.tsx`：`MessageRow` 的「声称已生成但未写入」警告 + `extractArtifactRounds` 纯临时写入轮次的围栏兜底
- [x] 文档：changelog 第三十一轮 / architecture / todo

**验收**：
- [x] `cargo test --lib` 205 项全绿；`cargo check` 0 警告；前端 typecheck / lint / build 通过
- [x] GUI 人工确认（2026-12-18 用户实测）：过程正文无大段空白；文件引用可点击预览（缺失时明确「文件不存在」）；回答声明与 `written` 不一致时出现警告；只有临时写入 + 回答含围栏的轮次产出可回退展示；外部链接 / 知识库预览不受影响

### A-28 技能包附件落盘（scripts / references + base directory）`P1`·阶段 3 ✅ 2026-12-21（含 GUI 验收）

**现状**：zip 技能导入只保留 SKILL.md（`commands.rs::read_skill_zip` 仅读一个条目），技能包自带的 `scripts/` / `references/` 全部丢弃；`load_skill` 只返回正文、不返回技能目录——`multi-search-engine` 的「方式 B：运行内置 multi_search.py」不可用（A-26 时已记录「技能包内的附属文件不会自动落盘」）。
**ZCode 依据**：技能装载返回 `<skill_content>` + `Base directory for this skill: <abs>`（`core/src/tool/handlers/skill.ts:141-154`）；`references/scripts` 由模型按需 Read / Bash 执行（`docs/design/v2/skill.md:52-89、378-386`）；导入技能保留整个目录（`docs/external-agent-skills-import.md:30-44`）。

**动作**：
- [x] `paths.rs`：`skills_dir()`（`data/skills/`，稳定数据随迁移复制）+ `sanitize_skill_id`（`[A-Za-z0-9-_]`、≤80、空回落，防穿越）+ 单测（2026-12-21）
- [x] `commands.rs`：`pick_skill_zip(id)`（前端先生成 skill id）→ `read_skill_zip(path, dest)` 定位 SKILL.md 后**全量解包**到 `data/skills/<id>/`——跳过 `__MACOSX`/目录项，条目路径拒绝绝对路径 / `..` / `.` / 空段 / 盘符（整包拒绝并清理半成品目录），单文件 ≤4MiB、合计 ≤10MiB、文件数 ≤300；新增 IPC `skill_delete(id)`；3 项解包测试（scripts/references 落盘 / 穿越拒绝 / 超限拒绝）（2026-12-21）
- [x] `protocol.rs::SkillRef` 增 `id`（chat-view 映射带上）；`load_skill` 按 id 定位目录并返回：技能目录绝对路径（run_command 跑脚本）+ 只读附件别名 `<id>/<相对路径>`（read_file 读取）；SKILL.md 截断上限 12,000 → 16,000；`read_file` / `grep` 的只读附加根增加 `data/skills/`（仅本轮有启用技能时）（2026-12-21）
- [x] 前端：`pickSkillZip(id)` / `skillDelete`；导入 toast 显示「SKILL.md 与 N 个附件」，`Skill.attachments` 记录落盘数，删除技能时同步清理目录（2026-12-21）

**验收**：
- [x] 重新导入 `multi-search-engine-3.0.4.zip` → `data/skills/<id>/scripts/multi_search.py` 与 references 真实存在；会话 load_skill 后方式 B 可运行、references 可 read_file 读取；删除技能后目录清理（2026-12-21 用户实测通过；自动化部分：`cargo test --lib` 218 项全绿含 3 项解包测试 + 1 项 id 清洗测试）

### A-29 原生多引擎搜索（16 通用 + 4 垂直，联网总开关默认关闭）`P1`·阶段 3 ✅ 2026-12-21（含 GUI 验收）

**现状**：B-10 两次修订后，联网只剩 `web_fetch` 单开关（默认开启），搜索必须先导入 `multi-search-engine` 技能、再让模型 `load_skill` 后按技能说明抓搜索页或运行 Python 脚本；技能包不导入则完全没有搜索能力。用户要求把搜索升级为应用基本能力：一个联网总开关（默认关闭）统管抓取与搜索，搜索引擎内置并逐项开关（通用引擎默认开启），不再依赖导入技能，同时重做「扩展管理 → 联网」页。
**ZCode 依据**：ZCode `WebSearch` 是 provider-native（Anthropic 服务端 `web_search`），没有多引擎 / 引擎列表 / API Key 配置，`WebSearch` 低风险免审批、`WebFetch` 中风险 + egress guard，结果统一为 query/results/sources + 固定 Sources 引用提醒（最多 20 条）。方寸阁用户端点不统一，不能假设 provider 提供搜索，因此自建 client-side 引擎注册表；沿用其「单一模型可见工具 + 归一化结果 + 单一输出预算 + 低 / 中风险分离」，并补上引擎来源标注（ZCode 工具卡不展示来源）。
**用户决策（2026-12-21）**：16 通用 + 精选垂直 4（GitHub / 知乎 / 百度学术 / Google 学术，垂直默认关闭）；默认组合 `bing-cn + baidu + duckduckgo`（按开关过滤后顺延）；联网页用「总控 + 国内 / 国际 / 垂直分组清单」。

**动作**：
- [x] 配置 v2（`agent/tools/web.rs`）：kv `fangcun-web-tools` 改为 `{ version: 2, enabled, engines }`；总开关默认关闭；旧结构无 version 一次性迁移为关闭（旧默认 true 是面板自动落库）；引擎缺失回落注册表 `default_on`；抽出 `clamp_model_text` 供抓取 / 搜索共用 20KB 钳制（2026-12-21）
- [x] 新模块 `agent/tools/web_search.rs`：20 引擎静态注册表（国内 7 / 国际 9 / 垂直 4），逐项带 id / 名称 / 分组 / URL 模板 / 解析器 / 反爬等级 / 是否需国际网络 / 默认开关 / UI 说明；`web_engines` IPC 输出同一事实源（2026-12-21）
- [x] 搜索管线：`query` 必填 + `engines`（1–4）+ `time`（h/d/w/m/y）+ `limit`（1–10，默认 8）；默认组合按开关过滤后顺延；查询词保留 `:` / `=` 操作符；独立 Chrome UA + gzip；单引擎 12s 超时、组内并发 3；不重试 / 不规避验证码；DuckDuckGo POST → lite GET 回退；WolframAlpha 只给直达链接（2026-12-21）
- [x] 解析与合并：Bing / H3 系（百度 / 360 data-mdurl / 搜狗 / Yahoo）/ DuckDuckGo（摘要按序配对）/ Google / 微信 / GitHub 三套结构回退 + 全页锚点兜底；中转还原（DDG / Bing / Google / Yahoo）；噪声 / 站内导航 / tracker 过滤；URL 规范化（去 `www.`、tracking 参数、fragment、尾斜杠，query 排序）；跨引擎去重、多源命中优先、其次引擎内排名，最多 30 条；结果 ≤20KB（2026-12-21）
- [x] 安全：请求 host / path 一律来自注册表静态基础地址，查询词只通过 `.query()` / `.form()` 传入；请求前 `validate_search_target`（域名白名单 + `web::validate_url` 公网守卫）；重定向只允许白名单域名的 https 地址（最多 5 跳）；结果 URL 只展示不抓取（2026-12-21）
- [x] 门控与审批：`registry` 增加 `web_search_enabled`（总开关 + 至少一个引擎）；`execute` 对 `web_fetch` / `web_search` 二次校验（小作用域取锁，不跨 await 持锁），修复「只裁工具面、执行仍放行」；`web_search` Risk::Low（固定引擎集合，总开关即授权）+ Parallel；`web_fetch` 保持 Medium；计划模式两者放行（2026-12-21）
- [x] 提示词：环境行说明 `web_search` 多引擎聚合 + 默认组合 + 已启用引擎 id / 名称；技能段改为「优先内置 web_search，需要正文再 web_fetch」；关闭时保留脚本兜底；计划只读清单动态加入 `web_search` / `web_fetch`（2026-12-21）
- [x] 前端：`WebToolsSettings` v2 + `useLocalStateWith` 迁移；新增 `WebEngineInfo` / `webEngines()`；联网页重做为「总控卡 + 国内 / 国际 / 垂直分组清单」（名称 + id + 反爬 / 国际网络 Badge + 逐项 Switch + 全开 / 全关；总开关关闭时引擎区禁用并提示；目录加载 / 失败重试态；脚注说明低风险搜索与中风险抓取、非系统级断网）（2026-12-21）
- [x] 附带呈现修复（初版，A-30 已统一）：串行工具正文 >2000 字符改一次送达，解决 12KB 技能全文 36 秒 / 20KB 搜索结果 60 秒的打字机等待（短结果当时仍逐字）；A-30 进一步取消全部合成打字机，`body_mode_for` 阈值已移除（2026-12-21）

**验收**：
- [x] 自动化：`cargo test --lib` 235 项全绿（覆盖配置迁移 / 查询编码 / 时间参数 / 解析器 fixtures / 中转还原 / 噪声过滤 / URL 规范化 / 合并排序 / 20KB 钳制 / 注册表与 describe / prompt / 计划模式 / `search_tool` future Send / IPC 目录序列化 / 长工具正文即时呈现（A-30 收口）等）；`cargo check` 0 警告；前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-21）
- [x] GUI 验收（用户实测 2026-12-21）：内置多引擎搜索 / 联网总开关 / 引擎逐项开关 / 联网页总控分组清单验证通过——清空 kv 后总开关关闭、20 引擎（7/9/4）、垂直 4 关闭其余开启；打开总开关后会话提问触发 `web_search`（默认三引擎）且回答带来源链接；confirm 档搜索不弹审批、web_fetch 仍弹；关闭引擎后默认组合顺延；全关 / 关闭总开关时工具面与 execute 双重拒绝；重启后开关保留

### A-30 技能装载与工具结果呈现修复（全部即时 + 技能步摘要 + 真实耗时）`P1`·阶段 3 ✅ 2026-12-21（含 GUI 验收）

**现状**：`loop.rs::stream_into` 以固定 2 字 / 6ms（≈333 字/秒）合成打字机效果，串行工具在 `settle_tool_execution` 里 await 它，动画不结束智能体循环不继续；`load_skill` 把 SKILL.md 全文同时作为模型文本与步骤正文，12k 文本进入时间线并随消息过程快照持久化；串行步骤耗时用建卡到收口的墙钟差，把呈现（与审批等待）算进 `durationMs`。开发库实测：`load_skill` 12,610 字 36–38s，串行 `read_file` 48,248 字 144.7s，同批并行 73,924 字 14ms。A-29 的 >2000 字 Instant 兜底只解决最坏情况：1,999 字仍要 6s，计划正文 16ms/2 字更慢（3k 字计划约 24s 才弹审批卡），耗时口径与技能步全文仍在。
**ZCode 依据**：工具结果没有逐字渲染——TUI 的 `tool_call_result` 只把 tool part 置 completed 并附有界 display（正文不参与 live 渲染，恢复时最多取 8 行），桌面端一次 `row.upserted`；`Skill` 的 `<skill_content>` 全文原样进模型上下文（工具预算约 200KB + 外壳，不落 artifact），TUI 只显示名称 / args，桌面摘要行也只有名称 / args（展开后是有界滚动框）；执行 / 持久化与绘制解耦（事件入库与模型历史先落定，UI 由 30fps / 30–150ms flush 驱动），没有把最终 tool result 分 chunk 回放的机制。
**用户决策（2026-12-21）**：工具结果一律即时（不要逐字动画）；技能步展开显示摘要行，模型仍收 SKILL.md 全文。

**动作**：
- [x] `loop.rs`：删除 `STREAM_TICK_MS` / `FAST_TICK_MS` / `INSTANT_BODY_CHARS` / `BodyMode` / `body_mode_for` / `TurnCtx::stream_into`；`settle_tool_execution` 改同步，非空正文单条 `step.delta` 一次送达，保留执行期间取消的中断语义（2026-12-21）
- [x] `loop.rs`：串行 `tools::execute` 用 `std::time::Instant` 实测，经 `finish_step_with_duration` 落 `durationMs`（不含审批等待与呈现；并行同口径）；未知工具错误、`exit_plan_mode` 计划正文改为单条 `step.delta`（审批卡立即出现）（2026-12-21）
- [x] `tools/mod.rs::load_skill`：`model_text` 仍为 16k 上限全文 + 截断提示 + 技能目录 / 脚本 / 附件指引；步骤正文改摘要（`已装载技能「X」全文 N 字，模型已读取。` + 技能目录；截断时注明原文 / 上限），不再把 SKILL.md 塞进时间线与消息快照（2026-12-21）
- [x] 单测：`load_skill_keeps_full_text_for_model_and_summary_for_timeline` / `load_skill_summary_marks_truncation`；移除 `large_tool_body_bypasses_typewriter_pacing`（2026-12-21）

**不做**：跨轮工具结果回放（`buildTurns` 仍不回放）与每轮随行 `skills` 全文 IPC 属上下文协议 / 存储设计，本轮不动；模型上下文仍需 SKILL.md 全文，12k 主要来自技能文件本身（含营销段），必要时可精简技能文件。

**验收**：
- [x] 自动化：`cargo test --lib` 236 项全绿（4 ignored）；`cargo check` 0 警告；前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-21）
- [x] GUI 验收（用户实测 2026-12-21）：装载 `multi-search-engine`（12,178 字）→ 步骤立即完成、耗时毫秒级、展开只显示摘要，模型继续按技能执行；大文件 `read_file` / `run_command` 输出 / `web_search` 结果均一次出现；计划模式计划正文立即显示、审批卡立即出现；刷新会话后技能步骤仍为摘要、消息快照不含 12k 文本

### A-31 产出卡行数修复 + 命令 / 脚本生成交付文件登记 `P1`·阶段 3 ✅ 2026-12-21（含 GUI 验收）

**现状**：
1. 产出页卡片的文件行数由前端 `collectWrittenFiles` 固定写死为 `lines: 0`；后端 `FsWriteOutcome` 只有 `lineDelta`（增量），没有写入后的总行数 → 所有真实写入文件都显示「0 行」（内容与预览正常）。
2. 产出页只从 `file_write` 步骤收集文件；由 `run_command` / 脚本生成的交付物（典型：Python 脚本生成的 SVG / PNG / PDF）不产生 `file_write` 步骤，即使最终回答明确列为交付物也不显示。用户实测会话 `s-mxwoocbg-1`：`mllm-training-flow.svg` 由 `python temp/gen_svg.py` 生成并在回答中列为交付物，产出页只有 `mllm-training-flow.md` / `mllm-training-demo.html`；生成脚本位于 `temp/` 属过程文件，SVG 本身不是临时文件。

**动作**：
- [x] `fsops::FsWriteOutcome` 新增 `lines`（写入后的总行数，按 `\n` 计，与文件预览口径一致），`write_file` / `edit_file` 均计算；`agent/tools/workspace.rs` 的写入载荷携带 `lines`（2026-12-21）
- [x] 前端 `StepPayload.lines` + `collectWrittenFiles` 使用真实总行数；旧消息没有 `lines` 时按「首次创建 `+N`，后续 `+A / -R` 累加」回退（新建 / 覆盖 / 编辑同路径，兼容历史会话）（2026-12-21）
- [x] 新模块 `agent/produced.rs`：从最终回答的行内代码 / Markdown 本地链接提取工作区相对文件引用；跳过代码围栏、URL / 盘符 / 绝对路径 / `..` / 隐藏文件 / 临时路径；只认「本轮 mtime 之后 + 工作区真实存在 + 未在 `write_file` 登记」的文件；文本类交付物读出总行数，二进制记 0（2026-12-21）
- [x] `loop::register_generated_files`：轮末在 `answer.start` 之前补一条 `file_write` 步骤（payload 带 `path / lines / lineDelta / generated: true`）并 `record_written`，产出页、跨轮 `written` 与「已生成」声明校验同时收口（2026-12-21）
- [x] 提示词交付契约：文本交付物仍必须 `write_file`；确需脚本生成的二进制 / 矢量交付物（PNG / PDF / SVG / 图表）允许 `run_command`，但命令成功后必须在最终回答中用行内代码 / Markdown 链接引用工作区相对路径（系统据此登记产出页），且确认产物文件真实存在（2026-12-21）
- [x] 单测：`produced` 4 组（引用提取 / 路径拒绝 / 临时路径 / 新文件发现 + 去重 + 未引用 + temp 过滤）；prompt 契约断言更新（2026-12-21）

**验收**：
- [x] 自动化：`cargo test --lib` 241 项全绿（4 ignored）；`cargo check` 0 警告；前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-21）
- [x] GUI 验收（用户实测 2026-12-21）：产出页文件行数与预览一致；脚本生成的 SVG 已登记进产出页并可打开预览，回答不再触发「没有实际写入记录」误报；`temp/` 下的生成脚本仍不进产出页；旧会话 md / html 行数回退不为 0

### A-32 设置页大屏适配（分档列宽 / 宽屏多栏 / 高度伸缩）`P2`·阶段 3 ✅ 2026-12-23（含 GUI 验收）

**现状**：设置页只做了「小宽度降级」——内容列硬性封顶 45rem（知识文档 62rem），唯一的大屏判断是视口 `min-[900px]`（只影响导航宽度与内边距）；模型双栏 `18~26rem`、知识文档资源管理器 `clamp(14rem, 100dvh−19rem, 27rem)` 高度锁死；知识库 / 策略 / 技能 / 联网 / 权限 / 子代理 / 定时任务几乎都是单列卡片。1920×1080、2560×1440、3440×1440 下 60% 以上空间空置，内部双栏仍只有约 400px 高。

**动作**：
- [x] 骨架两级容器：`main` 外层 `@container` + 内层 `@container` 内容列（修复「`@container` 与 `max-w` 同盒导致大断点不可达」）；内边距补 `@min-[100rem]:px-9 @min-[100rem]:py-9`（2026-12-23）
- [x] `lib/layout.ts` 新增 `SETTINGS_FORM/WIDE/DOC_COLUMN_CLASS` 与模型 / 文档高度常量；新 `lib/settings-layout.ts::settingsColumnClass` + 4 项单测覆盖 13 分区（2026-12-23）
- [x] 高度伸缩：模型双栏 `clamp(22rem, 100dvh−18rem, 56rem)`、知识文档 `clamp(24rem, 100dvh−19rem, 64rem)`；窄窗口保底下限、页面整体滚动（2026-12-23）
- [x] 宽屏多栏：知识库 1/2/3 列、策略 2 列、技能 / MCP 2 列、联网 3 组、权限 2 组、子代理类型 2 列 + 运行约定 3 列、定时任务 2 列；卡片补 `min-w-0`（2026-12-23）
- [x] 详情两列：供应商接入配置（Base URL / API 格式并排、API Key 通栏）+ 数据路径行弹性 + 外观窄屏单列 + `ModelSelect` 可选 `className`（2026-12-23）
- [x] 弹窗档位：表单 34–48rem（模型 42 / 同步 48 / 任务 44 / 策略 38 / 知识库 34 / 文档树 40 / MCP 38–40）；列表预览 52–64rem（SKILL 52 / 文档处理 56 / 任务历史 56 / 快照 56 / 配置审计 60 / 日志 64）；内部列表 `min(50–70dvh, 24–52rem)`（2026-12-23）
- [x] 知识文档文件区：瓦片 7.5/8.5rem、树栏 12→14rem、详情抽屉 52/60rem、切片左栏 15→18rem（2026-12-23）

**验收**：
- [x] 自动化：`npm test` **23 files / 184 passed**（新增 `settings-layout` 4 项）；`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm run build` 通过，产物 CSS 确认生成 `@container (width>=40/48/56/64/68/76/80/100/130/170rem)` 与 `calc(100dvh - 18rem / 19rem)`；`cargo test --lib` 356 passed / 4 ignored（2026-12-23）
- [x] GUI 验收（2026-12-23 用户实测通过）：1920×1080 / 2560×1440 / 3440×1440 下各分区内容列与多栏按档位展开、模型 / 知识文档高度随窗口增长；各弹窗变宽变高且内部滚动正常；930×600 窄窗全部回落单列、无横向溢出

### A-14 Tauri CSP 收口 `P2`·阶段 4（发布前必做）✅ 2026-12-23（含 GUI 验收）

**现状**：`tauri.conf.json` `"csp": null`（开发方便），发布前应收口。

**动作**：
- [x] 生产 profile 注入白名单 CSP（self + asset 协议；梳理 inline 样式与 iframe 沙箱需求）（2026-12-23：`script-src 'self'` 严格、`style-src 'unsafe-inline'`（KaTeX / Mermaid / 主题切换）、`img-src` / `font-src` 放行 `data:`、`connect-src` 放行 `ipc: http://ipc.localhost`、`frame-src` 放行 PDF blob 与浏览器面板 http(s)；`dangerousDisableAssetCspModification: ["style-src"]` 防 nonce 让 `'unsafe-inline'` 失效；asset 协议未启用故不加 `asset:`；dev 不设 CSP——devCsp 在 devUrl 模式下无效）
- [x] HTML 预览改独立来源（2026-12-23）：`srcDoc` 按规范继承父文档 CSP → 新 `src-tauri/src/preview.rs` 自定义协议 `preview://`（Windows `http://preview.localhost`）+ `html_preview_publish`（64 条 / 单条 12 MiB / 合计 48 MiB，token 确定性转义）+ 自有 CSP（`connect-src 'none'` 禁外联、`sandbox allow-scripts`）；前端 `lib/html-preview.ts` / `html-preview-frame.tsx` 替换三处 srcDoc；`lib/csp-report.ts` 把违规写诊断日志

**验收**：
- [x] 生产包 CSP 生效且全部功能正常（含 HTML 预览 iframe、Mermaid、KaTeX）（2026-12-23 用户实测通过）；自动化已绿（`cargo test --lib` 356 / `npm test` 20 files·169），发布包 CDP 取证确认「内联脚本被拦 + connect-src 违规事件 + IPC 正常 + 预览 http://preview.localhost 可跑内联脚本且外联被拒 + blob/远程 iframe 放行」（详见 changelog 第五十七轮）

---

## 2. 表 B：对标 ZCode 的待开发项

### B1 智能体循环强化（对标 `apps/zcode-cli/packages/core`）

#### B-01 模型请求错误重试 + 退避 `P1`·阶段 2 ✅ 2026-12-18

**现状**：仅 Anthropic 思考签名被拒重试一次（`net.rs`）；网络抖动 / 限流 / 5xx 直接把错误抛给用户——长任务中途一次抖动即报废。
**ZCode 依据**：`retry-policy.ts`（默认 10 次、2s 基础 ×2 退避、60s 上限、jitter、Retry-After 优先）+ `failure-classifier.ts`（可重试：超时/限流/5xx/网络 vs 不可重试：鉴权/内容策略）。

**动作**：
- [x] `net.rs` 错误分类：可重试 / 不可重试（新模块 `net/retry.rs`：HTTP 408/429/529/5xx、传输层 timeout/connect/body、流内 error 事件；401/403、400/422、超窗、TLS、内容策略、未知不重试；`error_detail` 补读 code/type 供超窗判定）
- [x] 重试策略：默认 10 次、2s ×2 退避、60s 上限、equal jitter（50%~100%）；Retry-After 优先（`retry-after-ms` > 秒 / HTTP-date，≤5min，正向抖动 ≤20% 且 ≤5s；`x-should-retry: false/0` 只抑制等待）；签名修复不占预算
- [x] 流中断恢复：整步重放同一份 `request.messages`（`ctx.history` 只在成功步 / 工具结果后追加，锚点即最近已提交工具结果）；提前 EOF（无 `[DONE]`/`finish_reason`、Anthropic 无 `message_stop`）与 SSE 空闲超时（600s + 30s/次）均按可重试处理；耗尽返回「已自动重试 N 次仍失败」；中断经 `Notify` 立即打断退避/等待
- [x] 过程流呈现「请求失败，第 N 次重试」：新步骤 kind `retry`（原因 / 等待 / HTTP 状态 / 已丢弃部分输出字符数，连续重试在时间线聚合为「已自动重试 N 次」组、展开看逐次明细）+ `answer.reset` 丢弃已流出的部分正文/思考；耗尽后沿用既有错误卡片与手动「重试」按钮

**验收**：
- [x] 断网 5s 内恢复，进行中轮次自动续跑；429 按 Retry-After 等待；鉴权错误不重试直接报错（2026-12-18 用户实测通过）
- [x] 协议级自动化验收：`net/retry.rs` 纯函数 7 项（分类 / 退避 / Retry-After / 空闲超时 / 提前结束）+ `net.rs` 本地假端点 4 项（429+Retry-After 重试成功、部分输出丢弃后重试成功、401 不重试、中断打断退避）；`cargo test --lib` 192 项全绿

#### B-02 工具并行执行调度 `P1`·阶段 2 ✅ 2026-12-18

**现状**：循环内逐个**串行**执行 tool call；模型一次发多个独立 read_file/grep 时延迟线性叠加。
**ZCode 依据**：`tool/scheduler.ts`——按工具元数据（readOnly / concurrentSafe / destructive）拓扑分组，组内并发，内置只读白名单；`batch-runner.ts` 按组串行、组内并发。

**动作**：
- [x] 工具注册表补充并发性声明（只读 / 并发安全 / 有副作用）——`Descriptor.concurrency`：`list_files / glob / grep / read_file / kb_list / kb_search` 与 MCP `readOnlyHint` 工具为 `Parallel`；`write_file / edit_file / run_command`（即使命令判定只读，对齐 ZCode Bash `concurrentSafe:false`）、控制类工具、`load_skill` 为 `Serial`
- [x] 同批 tool call 按声明分组：只读组并行执行，副作用组保持串行——`plan_tool_groups` 线性分组（连续只读成组、单只读降级串行、满 10 项分波、未知工具屏障），组间串行、组内 `join_all` 并发，结果按模型调用顺序回填（与完成顺序无关）；并行步骤实测执行耗时显式收口
- [x] 审批闸门在并行组执行前统一询问；步骤卡支持并行呈现——并行组先逐项建卡 / 计划闸门 / 审批（全部落定后才执行）；步骤 payload 携带 `parallel / batchId / batchSize`，时间线组头显示「并行」徽标并按墙钟区间计耗时；另修复 `guard_confirm` 与文档矩阵不一致（confirm 档低风险工具也弹审批 → 恢复「低风险一律放行」）

**验收**：
- [x] 3 个 read_file + 1 个 grep 同批总耗时 ≈ 最慢一个；含 write_file 的批次仍串行且审批顺序正确（2026-12-18 用户实测通过）

#### B-04 运行中追加输入（steering / 排队）`P1`·阶段 2 ✅ 2026-12-18（含 GUI 验收）

**现状**：busy 时输入框只有停止钮，想补充约束只能中断重来。
**ZCode 依据**：`core/runtime/methods/steering.ts`——guide（回合内插入当前请求）与 queue（排队独立新轮）双通道，`delivery` 是唯一车道判据；guide 只在「完整 tool batch 之后 / text-only 收尾之前」两个边界消费（流重试 / 输出续写 / 超窗恢复结构性不出队）；轮末未消费的 guide 原地降级 queue；queue 自动提升唯一闸门为 `autoDrain && queued && !busy`，stop / error 均暂停并保留队列。TUI `app-submit.ts` / `app-queued-inputs.tsx`：排队输入不进 transcript，先放输入框上方队列条。

**动作**：
- [x] busy 时发送 = 「排队」：队列存 `Session.queue` 随会话镜像落库（刷新不丢、随会话删除级联），本轮**正常完成**后自动出队开新轮；中断 / 出错 / 计划被拒 / 刷新不自动（对齐 ZCode stop/error 暂停语义）
- [x] 「追加强调」（guide）：busy 时 Ctrl/Cmd+Enter 或队列条「立即追加」→ 后端 `agent_steer` 投递，循环在 tool batch 后 / text-only 收尾前注入；注入时刻在工作过程时间线生成 `steer` 步骤（「用户追加要求」，前后步骤顺序即真实发生顺序），原文随消息 `steers` 供下一轮回放；无法内联（带引用 / 轮次收尾 / 已取消）原地降级排队
- [x] 队列 UI：composer 上方排队条（最多 3 条 + 计数、内部滚动），可编辑回填 / 立即发送（生成中为立即追加）/ 删除；`runTurn` 参数化使后台会话也能自动出队

**验收**：
- [x] 生成中追加「改用中文注释」→ 本轮结束后自动执行；中断 / 刷新后队列仍在（2026-12-18 用户实测通过）

#### B-05 检查点 / 回溯 / 会话 fork `P1`·阶段 3 ✅ 2026-12-21（含 GUI 验收）

**现状**：有行级 diff 展示与删轮，但**删轮不恢复文件**、无 fork。
**ZCode 依据**：文件变更自动 checkpoint（before/after + structuredPatch，失败打缺口标记）；`rewindToMessage` 三 scope（截历史 / 恢复文件 / both）；fork 出新会话原会话保留。

**动作**：
- [x] write/edit 落盘前存 before 内容检查点（SQLite `file_checkpoints` 表，BLOB 保真；每会话 500 条 / 128MB 上限清理；delete 无独立工具，命令 / MCP 改动按 ZCode bash-ignored 语义不计入并在回退弹窗告警）
- [x] 消息级「回退到此处」：截断历史 + 可选恢复文件（恢复前 diff 确认；任一文件 unsafe 则只允许仅截断历史）
- [x] 会话 fork：从任意轮复制出新会话（消息重新生成 id；不复制检查点；无项目会话复制 scratch）

**验收**：
- [x] 模型改文件 → 回退该轮 → 文件恢复原内容且历史截断；fork 后两会话互不影响（2026-12-21 用户实测通过）

#### B-06 后台命令 + 后台任务 `P2`·阶段 3/4 ✅ 2026-12-22（含 GUI 验收）

**现状**：`run_command` 同步阻塞（默认 120s 超时），跑不了 dev server / watch / 长构建。
**ZCode 依据**：Bash `run_in_background` + `TaskOutput` / `TaskStop` 工具 + 终态通知排队；`BackgroundTaskTracker` 生命周期钩子收敛为一张 provider 表。ZCode 当前 HEAD 主会话已不注册 `TaskOutput`（改用输出文件 + 完成通知）；方寸阁按 todo 口径保留 `task_output`（支持 block 等待），沿用其 block/timeout、状态、claim、通知包装语义。
**用户口径**：后台仅显式 `run_in_background=true`，不做前台超时自动转后台；输出只保留尾部环形缓冲；任务不跨应用重启。

**动作**：
- [x] `run_command` 增加 `run_in_background` 参数：新 `agent/background.rs` 内存注册表（任务 ID `bg-<pid>-<seq>`、状态 running/completed/failed/cancelled、每会话 4 / 全局 8 运行上限、终态任务每会话 10 / 全局 50 条裁剪）+ 每任务 256 KiB 输出环形缓冲（字符边界裁剪，记录累计 / 丢弃字节）；后台进程无超时、跨轮存活，`task_output` 读取尾部、`task_stop` 结束进程树；会话删除 / 应用退出（`RunEvent::Exit` + `Drop` 兜底）同步清理（2026-12-22）
- [x] `task_output`（`block` 默认 true、`timeout_ms` 默认 30s / 上限 600s、100ms 轮询，等待期间用户停止本轮可立即中断）/ `task_stop` 工具入注册表：仅 `has_workspace` 时暴露，会话归属校验（不能读别的会话），`task_output` 读到终态 / `task_stop` 主动停止会 claim，避免与完成通知重复；步骤 kind 新增 `background`（2026-12-22）
- [x] 终态通知：任务结束生成 `<task-notification>`（状态 / 退出码 / 摘要 / 输出提示），下一轮首个模型步前以 model-only user 消息注入（外包 `[SYSTEM NOTIFICATION - NOT USER INPUT]`，明确不是用户授权）；系统提示词轮首列出本会话运行中任务（ID / 命令 / 已运行时长），模型跨轮可 `task_output` / `task_stop`（2026-12-22）
- [x] `command.rs` 复用拆分：`spawn_streaming`（同步返回 pid，启动失败即工具错误）+ `drive_streaming`（UTF-8 / ANSI / 取消 / 进程树终止不变）+ `ChunkHandler` 回调（后台直接写环形缓冲，避免无界 channel 积压）；Unix 后台进程独立进程组按组 SIGKILL，Windows 继续 `taskkill /T /F`；前台 `run_command` / 终端行为与超时语义不变（2026-12-22）
- [x] 前端：`StepKind` 新增 `background` + `StepPayload` 任务字段；时间线新增后台任务卡（任务 ID / 状态 / 输出尾部 / 退出码 / 输出字节），命令卡在后台启动时显示「后台」徽标（2026-12-22）

**验收**：
- [x] 自动化：`cargo test --lib` **313 passed / 4 ignored**（新增 12 项：环形缓冲 ×2 / 通知包装 / 输出截断 / 时长格式 / 命令预览 / 真实进程 echo 读取 + claim / 通知只取一次 / stop 取消 / 会话隔离 / 运行中列表 / 提示词后台段）；`cargo check` 0 警告；`rustfmt --check src/agent/background.rs` 通过；`npm test` 11 files / 125 passed；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-22）
- [x] GUI 实测（2026-12-22 用户实测通过）：后台启动 `npm run dev`（或 `python -m http.server`）→ 本轮立即结束且进程存活 → 下一轮继续对话 / `task_output(block=false)` 读到日志 → `task_stop` 停止且端口释放；快速后台命令下一轮收到完成通知；前台命令 / 审批 / 计划模式 / 无项目 scratch / 定时任务回归；退出应用 / 删除会话结束进程树

#### B-07 子代理（subagent）`P2`·阶段 4（2026-12-22 实现，含专属模型；2026-12-23 呈现重构与缺陷修复、呈现二次优化，均含 GUI 验收）

**现状**：大范围检索 / 多方案探索无法并发分流（专家功能已于 2026-12-23 全量移除，changelog 第五十三轮）。
**ZCode 依据**：每个 subagent = 完整子 runtime（独立上下文 / 工具池 / 权限收敛），后台 join + parked 状态 + 完成通知 + 事件镜像父会话；`AgentProfile.modelSelection`（模型 + 推理档位）在设置 / profile 层统一决定，**不进 Agent 工具入参**（`contracts/tools/agent.ts:27`：「若把调用级 model 暴露给父模型，历史 tool call 会持续生成旧 override 并覆盖当前配置」）；省略 = 跟随父会话模型；解析失败不静默回退（`subagent-selection.ts:100`）；`waitForChildRunEnd` parked 仍算 running、可停止；SendMessage 三态（Running steer / Parked new_turn / terminal resumed_background）。
**边界（用户确认 2026-12-22）**：明确不做子代理唤起子代理（递归禁止）；前台同步等待不做（总在后台）；主会话等待子代理期间依旧算「工作中」（用户特殊口径，侧栏呼吸点持续）。

**动作**：
- [x] `agent` 工具：启动独立子循环（独立历史 / 工具面 / 权限收敛），总在后台（对齐 ZCode ALWAYS_BACKGROUND_AGENT_HANDLER）；`send_to_subagent` 续接（Running → steer 进当前轮 / parked → 排下一轮 / 终态 → 后台恢复，ZCode `runner.ts:1353-1400` 三态）；子代理启动的后台命令归属该子代理，轮末 parked（中间报告 + 中间通知）+ 任务完成自动 resume（2026-12-22）
- [x] 权限 / 工具面收敛：权限模式继承父会话，审批经 confirm 通道路由回父会话（per-session 闸门串行 + `origin` 来源标注）；子代理工具面强制剔除 `agent` / `send_to_subagent` / 计划工具（防递归），explore 只读白名单；完成通知 claim-once、同一子代理可多轮通知；结果卡 + `<task-notification>` 注入父会话下一轮（2026-12-22）
- [x] 过程流呈现：子代理事件经全局事件 `subagent-event` 广播（父轮 Channel 之外），`SubagentRunner` 按 sessionId 路由；抽屉新增「子代理」页签（进行中 / 已结束分区列表 + 详情大视图 + 续接输入 + 停止）；`subagent_list` IPC；设置 → 扩展管理 → 子代理（能力开关）（2026-12-22）
- [x] **呈现重构（2026-12-23，对齐 ZCode Agent 行边界）**：会话内子代理收敛为**单行摘要**（类型 + 描述 + 状态 + 耗时，点击打开右侧「子代理」抽屉并选中；失败 / 停止在行下显示原因；审批卡仍挂行下）——过程、逐轮报告、续接输入全部移入抽屉详情，不再内联撑长会话；新增 composer 上方**活动条**（「N 个子代理运行中 · 查看详情」，对齐 ZCode Activity 胶囊）；抽屉列表按「进行中 / 已结束」分区 + 相对时间，详情补起止时间；完成通知结果卡只保留报告首行（完整报告在右侧面板）；`groupRounds` 把子代理消息挂回发起委派轮（跨轮运行不漂移）；`lib/subagent-view.ts` 纯函数统一「历史过程 / 逐轮报告 / 当前轮流式」三源派生（修复续接轮流式正文被历史报告挤掉、过程历史丢失）
- [x] **呈现缺陷修复（2026-12-23，changelog 第五十五轮）**：过程流起点 `createProcessState.startedAt` 默认创建时刻（子代理 / 汇总续轮不发 `session.start` 导致 0 起点 → 时长算出「1970 年至今」）；渲染层对 `startedAt=0` 历史数据回退最早步骤起点 / 0 秒；子代理中间叙述在工具步开始或 `answer.retract` 时折进「说明」条目（`foldNarration`），运行中报告区不再混入处理叙述；`NarrationText` 加「说明」小标与左侧细线；子代理信封（含 `answer.*` / `steer.drained`）全部推进 reducer `lastSeq`（修工具步因 seq 缺口被丢弃）；抽屉详情过程块默认收起、头部不再重复耗时、列表行模型名可截断不再竖排
- [x] 类型专属模型（2026-12-22）：kv `fangcun-subagents` v2 按类型键（内建类型名；2026-12-23 起专家 id 键随专家功能移除）配置 `modelId + thinking`，默认「跟随会话」；后端 `resolve_profile_model` 从 providers 表解析（供应商 / 模型都需启用且生成类），**解析失败不静默回退**（工具错误告知配置失效）；思考档位不在新模型档位表时归一；续接 / 后台唤醒轮沿用首轮收敛的模型；设置面板为每个类型配置（模型 + 档位下拉）；事件与面板展示运行模型；父会话提示词类型清单标注「专属模型 X」
- [x] 主会话「工作中」口径（2026-12-22，用户特殊要求）：`deriveSessionStatus` 把 running / parked 子代理消息也算运行中——子代理后台运行期间侧栏呼吸点持续（父轮结束后会话不回 idle）
- [x] **呈现二次优化（2026-12-23，对齐 ZCode 截图）**：每个子代理一个**独立会话页签**（`DrawerTab.subagentAgentId`，标题 = 描述，按 agentId 去重；回退 / 删除轮次后渲染期自动清理，`lib/drawer-tabs.ts`），面板为单栏会话视图（委派任务气泡 + 过程 + 逐轮报告 / 追加指令 + 工作中 / 停止 + 续接）；**不再提供「子代理」总览页签**（抽屉「开始」工具卡 / `+` 菜单已移除，唯一入口是摘要行 / 浮动胶囊）；完成 / parked 回写改为摘要行下**默认收起的「子代理结果 / 阶段报告」折叠块**（参考思考过程，`latestSubagentReport` / `shouldShowSubagentResult` + `MdLite` 限高内滚），过程流过滤子代理步骤（不再重复报告、不暴露内部 agentId）；composer 上方活动条改为消息区底部居中**浮动胶囊**（活跃中 N + 列表 / 已运行时长 / 停止 / 打开页签，全部结束即消失）；消息流与输入框按主区容器分档 **46 → 52 → 56rem**（`lib/layout.ts`），输入框 `@container` 窄于 36rem 时权限 / 模型 / 上下文收成纯图标单行

**验收**：
- [x] 自动化：`cargo test --lib` 全绿 **332 passed / 4 ignored**（含子代理模块 15 项：配置 / profile 解析 / 工具面裁剪 / child input 派生 / 通知格式 / settle claim / steer / **专属模型 4 项**）；`npm test` 全绿 **18 files / 159 passed**；三件套（typecheck / lint 0/0 / build）+ `cargo check` 0 警告（2026-12-23）
- [x] 「并行调研 A/B 两个库再汇总」实际并发跑两个子代理，父会话收到两份结果；停止 / 续接 / parked / 审批透传 / 专属模型生效（GUI 验收）
- [x] 呈现验收（2026-12-23 用户实测通过，随第五十五轮收口）：并行两个子代理只出现两行摘要 + 活动条；点摘要行 → 抽屉选中并显示完整过程 / 报告；耗时真实（子代理与汇总续轮均为分钟级，旧会话无巨大时长）；运行中处理叙述在「说明」、报告区只显示最终阶段文本；抽屉首屏过程收起、列表行不换行；失败行下原因与审批卡正常；续接后逐轮累积正确
- [x] 自动化（第五十九轮）：`npm test` **22 files / 180 passed**（新增 `drawer-tabs` 4 项、`subagent-view` 5 项）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过；`cargo test --lib` **356 passed / 4 ignored**（无 Rust 改动，回归）
- [x] 呈现二次验收（2026-12-23 用户实测通过）：并行两个子代理 → 点摘要行 / 胶囊列表项各自打开独立页签；抽屉「开始」只有三张工具卡（无「子代理」总览）、`+` 菜单无「子代理」；胶囊「活跃中 N」→ 列表停止 → 全部结束消失；完成后摘要行下折叠块默认收起、展开见报告；工作过程块无重复结果卡 / 内部 ID；右侧栏打开时输入框单行紧凑、消息流与输入框随主区分档加宽；回退 / 删除轮次后页签自动关闭

#### B-08 system prompt 稳定段缓存锚点 `P2`·阶段 3 ✅ 2026-12-23（含 GUI 验收）

**现状**：每轮全量重建 system；供应商 prompt 缓存命中差，成本与 TTFT 白付。
**ZCode 依据**：`context/builder.ts`——system 拆「稳定段（打 ephemeral cache control）+ 动态段（meta_user 附件）」两条消息；所有注入先落盘保恢复前缀稳定。

**动作**：
- [x] 历史投影拆分：稳定 system（身份/纪律/工具面）+ 动态段（日期/知识库命中/todos）按各协议缓存标记发送（Anthropic ephemeral cache_control；OpenAI 兼容端点按前缀稳定性自然命中）（2026-12-23：`prompt.rs::SystemPrompt{stable,dynamic,attachment}`——稳定段 = 身份 / 环境（不含日期）/ 工作方式 / 交付契约 / 技能 / MCP / 子代理类型 / 完成工作；动态段 = 知识库范围与作答纪律 / 「/」执行指令 / 计划模式；历史首部改为 `StableSystem` + `DynamicSystem` 两条消息，`history::split_system` 投影三分。Anthropic `system` 改 text 块数组：稳定段 / 动态段各打 `{"type":"ephemeral"}`、动态块自带 `\n\n` 左边界，压缩摘要块在后不带断点；消息部分新增**滚动缓存断点** `apply_rolling_cache_breakpoint`（最后一条非 system 消息末尾块打 ephemeral，字符串 content 提升为 text 块数组，对齐 ZCode `finalizeLatestNonSystemMessageCacheControl`），单请求断点 = 稳定 + 动态 + 滚动共 3 个（上限 4）。OpenAI 兼容不写任何缓存字段，system 按「稳定 → 动态 → 摘要」拼成单条字符串，稳定段是字节前缀）
- [x] 动态注入统一走「后置 user 附件」口径（2026-12-23：日期 / 任务清单 / 运行中后台任务 / 运行中子代理从 system 移出，包成 `<system-reminder>`（`wrap_system_reminder`，嵌套标签中和为 `&lt;`）**追加在本轮 user 消息之后**；附件在每轮请求末尾，下一轮历史在此截断，因此不破坏更早的稳定前缀。新 `PromptContext.todos` 让任务清单跨轮可见；后台 / 子代理的类型与纪律仍在稳定段，只有逐轮变化的运行中清单进附件）

**验收**：
- [x] Anthropic 响应 usage 出现 cache_read_input_tokens 命中；同会话第二轮起 TTFT 下降（自动化已覆盖 wire 形状与 usage 解析：`cargo test --lib` 371 passed / 4 ignored，含 anthropic wire 双 system 块 + 滚动断点、OpenAI 稳定前缀、`cache_read/cache_creation` 归一化入 input 总量与 `prompt_tokens_details.cached_tokens` 解析；同轮修复 Anthropic 端点拼接——根地址 / 带 `/v1` 两种 Base URL 均归一为 `/v1/messages` 与 `/v1/models`（此前会话请求 `{base}/messages`，根地址必 404，魔搭实测确认），HTTP 失败信息补实际请求 URL；UI 用量明细新增「缓存命中（占比）/ 缓存写入」行；2026-12-23 用户实测通过：魔搭 Anthropic 格式（`Qwen/Qwen3.8-27B`）会话恢复正常，B-08 验收收口）

#### B-09 重复循环守卫 `P3`·阶段 4 ✅ 2026-12-24（含 GUI 验收）

**现状**：已有「同工具同入参 3 次 → 提醒」+ 64/70 步软硬上限，思路与 ZCode 一致。
**ZCode 依据**：无硬步数上限，用「同一回复内第 5 个相同调用不再提前执行」+ token 总预算替代。
**适配口径（2026-12-24）**：ZCode 在流式接收第 5 个相同调用时抛错并整条重发；方寸阁是「整步返回后执行」、没有整条重发通道，因此落地为「第 5 个起不执行 + 把拦截原因作为工具结果回给模型」，另补 todo 的可选「同批只读重复合并」。预算改为按轮累计（ZCode 的 15M 是会话级且按上下文增长锚定，量级与口径都不适配本地工作台）。详见 architecture §6.26。

**动作**：
- [x] 同批重复调用守卫（`loop.rs`）：签名 = 工具名 + 规范化入参（对象键递归排序）；同一模型步内**累计**（中间插别的调用不清零）——第 5 次起拦截不执行，回 `<tool_use_error>` 要求换路径；第 2–4 次且为只读并行工具、首个结果已结算且中间无写 / 命令穿插时**合并**（不重复执行，只回指首个 `tool_call_id`，不重复占上下文；`[read X, write X, read X]` 仍真实执行）；控制类与轮询类（task_output / task_stop / wait_sessions / list_sessions / kb_list）豁免；拦截 / 合并都在建卡与审批之前判定，步骤 payload 携带 `blocked` / `deduplicated` / `duplicateOf` / `duplicateCount`，时间线显示「重复拦截」/「重复合并」徽标；跨步连续相同调用提醒改为只在刚好第 3 次注入一次（ZCode §4.1 同口径）
- [x] 总 token 预算提醒：`TURN_TOKEN_BUDGET = 2,000,000`（按轮累计 input + output，usage 缺失时估算），每次请求前在历史末尾维护**唯一一条** `<total_tokens>本轮累计已用 X / 2000000 tokens，剩余 Y tokens。…</total_tokens>`（删上一版再追加，不随步数累积）；剩余 ≤20% 追加「优先收尾」；稳定段「工作方式」新增一行解释该标签（2026-12-24）

**验收**：
- [x] 自动化：`cargo test --lib` **420 passed / 4 ignored**（新增 8 项：键排序签名 / 同批累计序号与第 5 次拦截 / 只读已结算且无写穿插才合并 / 写屏障识别 / 豁免清单 / 提醒只发一次 / 预算行格式与紧张提示 / 通知行识别）；`cargo check --lib` 0 警告；前端 `npm test` 33 files / 255 passed、typecheck / lint（0/0）/ build 通过（2026-12-24）
- [x] GUI 验收（2026-12-24 用户确认本轮代码验收通过）：重复调用拦截 / 合并与 `<total_tokens>` 预算提醒实测正常，正常长任务不受影响

### B2 工具面扩充

#### B-10 WebFetch / WebSearch 工具 `P1`·阶段 3 ✅ 2026-12-21（含 GUI 验收；2026-12-18 实现，2026-12-21 两次修订：移除付费搜索源 → 技能驱动 → 原生多引擎搜索归 A-29）

**现状**：15 个工具全部本地，模型无法联网查资料——个人知识工作台高频场景缺失。
**ZCode 依据**：WebFetch 抓网页转 markdown（缓存 + egress 守卫 + 预批准域名）；WebSearch 走支持原生搜索的 provider + 域 allowlist。
**修订口径（2026-12-21 用户决策）**：`web_search` 依赖 Tavily / 博查付费 API Key，与「用已导入的 `multi-search-engine` 技能联网」冲突——该技能明确无需 Key：方式 A 用 `web_fetch` 抓 16 引擎搜索页（工具名/参数与方寸阁完全吻合），方式 B 运行技能自带零依赖脚本。故移除 web_search 全链路，保留免费 web_fetch 作为技能方式 A 的结构性依赖；技能包附件落盘拆为 A-28。
**二次修订（2026-12-21，同日）**：用户进一步要求「不再导入技能，搜索作为应用基本能力」——A-29 把 20 个引擎内置为原生 `web_search`，联网改为单总开关（默认关闭）+ 引擎逐项开关；B-10 的 `web_fetch` 保留，技能驱动搜索口径由 A-29 取代。

**动作**：
- [x] Rust fetch 工具：URL → 正文提取 markdown，大小 / 超时钳制，仅 http/https，结果 20KB 钳制（对齐 grep 口径）（2026-12-18 实现为 `agent/tools/web.rs`：对标 ZCode webfetch 全套守卫——URL ≤2000、HTTP 升级 HTTPS、凭据 / localhost / `*.local` / 无点单标签拒绝、字面 IP 公网白名单（v4 十段黑名单 + IPv6 特殊段 + mapped/NAT64 解包）、重定向手动 ≤10 跳跨站回呈、60s 超时、10MiB 流式上限、text-like MIME 门、encoding_rs 按 charset 解码、HTML→Markdown 手写正则管道（regex 无反向引用 → 成对块手动配对）、15min URL 缓存 50MB、20KB 钳制）
- [x] search 工具：联网检索改由已启用的搜索类技能驱动（2026-12-21 修订：Tavily / 博查付费源整体移除——搜索半区代码 / `web_search` 注册与审批 / 设置页 API Key 表单 / `web_search_test` IPC 全部删除；工具描述与系统提示词改为「无内置搜索工具——装载搜索类技能，按说明用 web_fetch 抓各引擎搜索页 URL（或运行技能自带聚合脚本），引用须标注来源 URL」）
- [x] 能力门控：设置可整体关闭联网工具；审批矩阵标中风险（外发查询需知情）（2026-12-18 实现、2026-12-21 收敛：kv `fangcun-web-tools` 后端轮首现读（与 MCP 同构），关闭 → web_fetch 移出工具面；Risk::Medium + Parallel——confirm 档统一闸门逐项询问（外发知情卡：URL + 数据外发说明），auto / full 放行；计划模式放行（对标 ZCode plan 按原模式审批）；系统提示词环境行 / 技能段 / 计划只读清单分口径动态注入；设置分区「联网」改为单开关 + 「联网检索走技能」说明，无任何 API Key 输入）

**验收**：
- [x] 「查一下 XX 官方文档并总结」引用真实网页并标注来源 URL（技能方式 A 或方式 B）；关闭开关后工具面消失（2026-12-21 用户实测通过；自动化部分：`cargo test --lib` 218 项全绿含 URL / SSRF / 重定向 / HTML→md / MIME / 缓存 / 钳制 等 fetch 测试 + `e2e_fetch_public_page_roundtrip`（`--ignored`）真实抓取 example.com 含缓存命中与 SSRF 拒绝；typecheck / lint 0/0 / build ✅）

#### B-12 会话标题模型生成 `P2`·阶段 3 ✅ 2026-12-21（含 GUI 验收）

**现状**：标题 = 首条消息截断 24 字（`store.tsx:407`）。
**ZCode 依据**：`sessionTitle.ts` 辅助模型请求生成标题；`title-generation-sidecar.ts`（`SESSION_TITLE_SYSTEM_PROMPT` / 60s 超时 / 输入 1200 字 / JSON 优先清洗）+ `session-title.ts`（titleSource CAS、短输入门控、迟到结果不覆盖）。

**动作**：
- [x] 首轮正常完成后异步辅模型请求生成 ≤16 字标题；失败 / 超时回退截断逻辑；用户手动改名后不再覆盖（2026-12-21：新 `agent/title.rs` 提示词 + JSON / fenced / think 清洗与 16 字截断；`agent_aux_request` 新增 `session_title` 操作（输入 1200 字归一化、输出默认 1024 tokens、`timeout_ms` 默认 60s）；前端 `lib/session-title.ts` + `runTurn` finally 首轮成功触发，失败静默保留首条消息标题）
- [x] 标题请求显式关闭思考（2026-12-21，对标 ZCode `auxiliaryModelOptions`）：优先复用模型「每档独立映射」的关闭档；否则按映射形状推导（`chat_template_kwargs` / `enable_thinking` / `thinking`）；Qwen 私有部署补 `chat_template_kwargs.enable_thinking=false`；仅 `reasoning_effort` 的模型不伪造 `none`，靠 1024 输出预算兜底
- [x] 标题来源 CAS（2026-12-21）：`Session.titleSource`（first_input / generated / custom）+ `titleMessageId`；AI 标题仅可覆盖 first_input，写回前校验首条用户消息 id（回退 / 编辑首条后的迟到结果丢弃）；fork 继承 custom；旧数据缺省按 first_input
- [x] 手动改名入口（2026-12-21）：会话页头部铅笔 / 标题双击、侧栏双击与行尾铅笔 → `SessionRenameDialog`；手动标题写 custom 后自动标题永久不再覆盖
- [x] 短输入门控（2026-12-21，ZCode 口径）：首条输入剥上下文 token 后 <10 字符不改写；标题输入上限 1200 字符

**验收**：
- [x] 自动化：`cargo test --lib` 261 passed（4 ignored；新增 title 12 项：JSON / fenced / think+引号+标点清洗 / 首行兜底 / 噪声拒绝 / 16 字截断 / 输入归一化 / 提示词契约 / 思考关闭字段推导 / disabled 档复用 / 单档映射包装 / 注入链路）；`cargo check` 0 警告；前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-21）
- [x] GUI 验收（2026-12-21 用户实测通过）：新会话首轮完成后标题变为概括性短语；断网 / 超时保留首条消息截断标题；手动改名后不再被覆盖；fork 标题保持不变

#### B-13 权限规则持久化 `P2`·阶段 3 ✅ 2026-12-21（含 GUI 验收）

**现状**：「本轮不再询问」仅本轮生效**不落盘**——同类命令下个会话再问一遍。
**ZCode 依据**：`{allow[], ask[], deny[]}` 规则集 + 通配符匹配 + ruleId 归因；项目级规则持久化（`permission-rules-persistence.ts`）。
**用户决策（2026-12-21）**：仅关联项目的会话提供持久化（无 projectID 不落盘，对齐 ZCode）；「始终允许」覆盖 run_command / write_file+edit_file / web_fetch / MCP；危险命令永不生成规则、也永不被规则放行。

**动作**：
- [x] 审批卡新增「始终允许（本项目）」：新 `permissions.rs`（kv `fangcun-permission-rules` v1，规则 `{id, projectId, tool, ruleContent?, label, createdAt}`，确定性 id + 去重）；命令按 ZCode 稳定前缀（`git status:*` / `npm run build:*` / `python -m pytest:*`），复合 / 重定向 / 动态词 / 无稳定前缀回退整条精确；写文件按目录前缀 `dir/*`（根文件精确）；web_fetch 按 `domain:<host>`；MCP 整个工具（2026-12-21）
- [x] 审批判定链：危险正则（仍强制询问）→ 项目 allow → 逐次询问——`guard_confirm` 在 `approval_required` 之后、发卡之前现读 kv 规则（短作用域锁、不跨 await），`Risk::High` 直接跳过；命中写步骤 `permissionRule` 归因并放行；回包新增 `always`，落盘失败按拒绝收口（不静默放行）（2026-12-21）
- [x] 设置页可查看 / 清除已授权规则：`SettingsSectionId` 新增 `permissions`（扩展管理 →「权限」），新 `PermissionsPanel` 经 IPC `permission_rules` / `permission_rule_delete` 列取与删除（按项目分组、已删除项目可单独清理、删除后下一次审批恢复询问）；`AgentRunInput.projectId` 由前端透传，无项目会话不出持久化按钮（2026-12-21）
- [x] 归因与呈现：步骤 payload `permissionRule` + 时间线「规则放行」徽标；协议 `ConfirmVerdict::Always` / `ConfirmRequest.rule` 提示（卡片显示「将记住：…」）（2026-12-21）

**验收**：
- [x] 自动化：`cargo test --lib` 272 项全绿（新增 permissions 10 项：稳定前缀 / 精确回退 / 危险无候选 / 路径 / 域名 / MCP / `:*` 与 `*` 匹配 / 项目隔离 / kv roundtrip 与去重；protocol 新增 always 与 rule wire 形状）；`cargo check` 0 警告；前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-21）
- [x] GUI 验收（2026-12-21 用户实测通过）：项目会话对普通命令选「始终允许（本项目）」后新会话不再询问；写文件目录前缀、web_fetch 域名、MCP 工具同样生效；危险命令仍逐次询问；无项目会话不出现该按钮；设置 → 权限列出 / 删除规则后恢复询问。口径说明：`git status` 属只读低风险原本就不询问，GUI 以 `npm run build` 等普通命令验证持久化，`git status:*` 前缀匹配由单测覆盖

#### B-14 记忆系统 `P3`·阶段 4 ✅ 2026-12-24（含 GUI 验收）

**现状**：无。
**ZCode 依据**：会话分析 → 持久化记忆 → 后续任务自动复用（可开关）。
**适配口径（2026-12-24）**：ZCode 用「工作区 memory 目录 + `MEMORY.md` 索引 + 事实文件 frontmatter」，由主智能体按用户要求写文件、成功轮次后跑后台提取子代理；没有数据库表、没有手动入口、也没有内容脱敏。方寸阁按 todo 口径取「kv 条目 + 设置页管理」，保留「类型 / 来源 / 项目范围」三个维度，注入走动态 system 段（自动提取随时新增，写稳定段会破坏 B-08 缓存前缀），并补一道凭据脱敏。详见 architecture §6.25。

**动作**：
- [x] 起步：手动「记住这一点」——消息 footer 书签按钮（user / 已完成 assistant，压缩摘要与子代理消息不提供）→ 弹窗预填正文（剥离上下文 token / 折叠空白 / 500 字截断）、可选类型与「仅本项目生效」；设置 → 扩展管理 →「记忆」可添加全局条目、按全局 / 项目分组查看、逐条删除、清空；Rust `agent/memory.rs` 以 kv `fangcun-memory` v1 为权威（`{enabled, autoExtract, entries:[{id,text,kind,source,projectId,createdAt}]}`，200 条 / 500 字 / 注入约 8000 字），全部变更是单次持锁「读 → 改 → 写」原子落库；另注册模型 `remember` 工具（中风险审批、计划模式拒绝、执行入口二次校验开关），子代理轮不注入也不注册（2026-12-24）
- [x] 后置：自动提取——成功轮次后前端异步调用 `memory_extract`（同会话 30 秒节流、用户 ≥10 字 / 助手 ≥40 字门控），后端 `agent_aux_request` 同源的辅模型通道分析本轮问答（6000 字截断保留结尾），解析 `{"memories":[{text,kind}]}`（兼容 think / fenced / 纯数组），落库前脱敏（Key 前缀 / Bearer / 键值 / 中文标签 / 长 token）+ 去重（规范化相等或长句包含）+ 容量约束（满时先挤最旧 auto），单次持锁原子写回；`autoExtract` 默认关闭，设置页可开（2026-12-24）

**验收**：
- [x] 自动化：`cargo test --lib` **420 passed / 4 ignored**（`memory` 13 项：宽松解析 / 归一化 / 脱敏 / 去重与容量挤占 / 删除清空 / 自动提取合并 / 项目过滤与预算 / JSON 三形态解析 / 截断保留结尾 / 提示词契约 / 开关保留条目；`prompt` 新增记忆段动态注入与开关）；`npm test` 33 files / 255 passed（`memory` 5 项：快照归一 / 分组排序 / 预填清洗 / 自动提取门控 / 长度校验）；typecheck / lint（0/0）/ build 通过（2026-12-24）
- [x] GUI 验收（2026-12-24 用户确认本轮代码验收通过）：手动记忆跨会话生效、设置页删除 / 分组 / 开关、项目记忆隔离、自动提取与脱敏实测正常

#### B-15 会话控制工具面 `P3`·阶段 4 ✅ 2026-12-24（含 GUI 验收）

**现状**：模型只能操作当前会话。
**ZCode 依据**：`session-control` 包——模型可调 ListSessions / ReadSession / SendToSession / ForkSession / WaitSessions 等 12 个工具；起步三件对照 `contract/observation.ts`（wait any/all、默认 30s / 上限 300s、operation 绑 commandId、self_wait 硬拒绝）、`contract/results.ts`（send 异步回执 admission/delivery/operation）与 `core/src/tool/session-control/index.ts`（写工具需审批、子代理不注入）。

**动作**：
- [x] 起步三件：list_sessions / send_to_session / wait_sessions（依赖 A-18 并发生成才有意义）（2026-12-23：新 `agent/session_control.rs` + 前端 `components/workbench/session-control-runner.tsx`。list 标题子串过滤 / updatedAt 倒序 / `offset:N` 分页，默认 50 上限 200；send 异步回执 `accepted/queued + operation {sessionId, commandId}`，`retry_of` 幂等，目标忙或全局 3 并发满时每会话最多排队 8 条、空闲后 1s 泵启动；wait 按 operation 等待 any/all、默认 30s 上限 300s、`timeout_ms=0` 只查快照，完成快照附带目标最后回复（8K/会话、约 30K 总长），self_wait 双重拒绝。会话权威仍在前端：Rust 经 `session-control-request` 事件请求渲染层执行，前端 `session_control_reply` 回包，Rust oneshot + 超时 + 本轮取消等待（同 `browser.rs`）。目标轮次固定 confirm + 无人值守跳过审批（attention 标记），跨会话消息带 `ChatMessage.source` 并在目标气泡显示「来自会话「X」」；子代理工具面剔除三件、计划模式仅放行 list/wait）
- [x] 能力门控默认关闭，设置开启（2026-12-23：kv `fangcun-session-control` v1 `{version:1, enabled:false}`；设置 → 扩展管理 →「会话控制」单开关，轮首读配置决定工具面与系统提示词「# 会话控制」段，执行入口二次校验；关闭时工具从工具面移除）

**验收**：
- [x] GUI 实测（2026-12-24 用户实测通过）：「把 A 会话的结论同步到 B 会话」由模型自主完成
- [x] 自动化：`cargo test --lib` 383 passed / 4 ignored（新增 12 项：配置默认关闭 / 坏值、桥回包幂等、wire camelCase、list/send/wait 渲染、self_wait 与重复 operation、timeout 归一化、字符截断、子代理禁用；`cargo check --lib` 0 警告）；`npm test` 28 files / 222 passed（B-15 新增 9 项：设置装载 / 过滤分页 / wait any-all 与 unknown / 队列槽位 / 截断；B-17 再扩展归档过滤）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-23）

### B3 会话管理

#### B-16 任务搜索 `P2`·阶段 3 ✅ 2026-12-22（含 GUI 验收）

**现状**：侧栏搜索在早期开发中被移除，会话一多找不到。
**ZCode 依据**：当前 HEAD 的 `TaskSearchDialog.tsx` 已无任何挂载 / 引用；实际全局会话搜索由 `CommandCenterDialog` 承担（`taskIndexRepo` 标题 + `searchable_text` 整段 `LIKE`、`updated DESC`；片段前 20 / 后 72、≤140，标题命中正文未命中回退首段；`HighlightedMatchText` 按空白分词高亮）。方寸阁按 todo 口径以 Ctrl+F 为入口，不引入 Cmd+K 命令中心。

**动作**：
- [x] 侧栏顶部搜索入口（Ctrl+F / 点击）：标题 + 消息内容内存过滤，命中高亮片段——新 `lib/session-search.ts`（整段查询大小写不敏感、跳过 compaction / 思考 / 工具过程、每会话 200K 字符上限、updated 降序、片段 20/72 ≤140、空查询最近 8 条）+ 新 `SessionSearchDialog`（↑↓ / Enter / Esc、输入法组字避让、结果数据快照防流式重扫）；侧栏「搜索任务」+ Workbench Ctrl+F（设置页打开时不抢键）（2026-12-22）
- [x] 结果定位：命中消息携带 `messageId`，选中后 ChatView 先在产出页签切回会话，再滚动到命中消息块并解除吸底；消费后清除一次性目标（2026-12-22）

**验收**：
- [x] 自动化：`npm test` 7 files / 66 passed（新增 session-search 14 项）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过；`cargo test --lib` 293 passed（无 Rust 改动回归）（2026-12-22）
- [x] GUI 实测（2026-12-22 用户实测通过）：输入关键词即时过滤出会话并显示匹配片段；大会话（>500 消息）不卡顿；点击 / Enter 打开会话并定位命中消息

#### B-17 置顶 / 归档 / 未读 `P3`·阶段 4 ✅ 2026-12-24（含 GUI 验收）

**现状**：仅按时间排序 + 删除。
**ZCode 依据**：tasks-index 独立索引 + 置顶 / 归档 / 未读三状态。`tasks` 表 `pinned` / `archived` 为 0/1 membership，`unread_at` NULL=已读；置顶是独立查询集合（项目 / 时间线集合显式排除 pinned，避免重复），归档在侧栏隐藏（ZCode 放在设置「归档管理」），归档不清 pin，运行中禁止归档；未读只在后台 `completedSuccess` / `error` 终态产生，用户中断不产生，打开任务按 marker 清除；指示器优先级 `error > unread > loading`。

**动作**：
- [x] 会话记录增 `pinned` / `archived` / `unreadAt` 可选字段（随 `sessions.data` JSON 落库，无 SQLite 迁移）；`normalizeSession` 归一脏值；置顶 / 归档 / 未读均不改 `updatedAt`
- [x] store 新增 `pinSession` / `archiveSession` / `markSessionUnread` / `markSessionRead`；归档运行中 no-op、不清 pin / 未读，归档当前选中会话回主页；`selectSession` 打开即清未读；`updateMessage` 在非选中会话 `pending|streaming → done|error`（非中断）时自动写 `unreadAt`，覆盖主会话 / 定时任务 / 会话控制 / 子代理续轮全部入口
- [x] 侧栏顶部新增全局「置顶」分区（项目 /「任务」区只渲染非置顶、非归档会话，只有置顶任务的项目显示「任务已置顶」）；nav 底部「已归档 · N」默认收起、可展开（localStorage `fangcun-show-archived`），行内可取消归档
- [x] 任务行行尾改为「⋯」操作菜单（置顶 / 重命名 / 归档 / 标记未读 / 删除二次确认，双击重命名保留）；状态点未读优先于运行中、归档行不显示未读点
- [x] 联动：任务搜索（`searchSessions` / `recentSessions`）与会话控制 `list_sessions` 过滤归档会话

**验收**：
- [x] 自动化：`npm test` **28 files / 222 passed**（新增 `session-list` 4 项、`session-unread` 5 项；`session-search` 增归档过滤、`session-control` 增列表排除归档）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过；`cargo test --lib` 无 Rust 改动回归（2026-12-24）
- [x] GUI 实测（2026-12-24 用户实测通过）：两个会话并行生成，切到 B 后 A 完成出现未读点、点开 A 清除；手动标记未读 / 已读；置顶固定在顶部且重启保留；归档从项目 / 任务区消失、「已归档 N」展开可见并可取消归档（原置顶恢复）；运行中归档项置灰；搜索不返回归档会话

#### B-18 消息编辑重发 `P2`·阶段 3 ✅ 2026-12-22（含 GUI 验收）

**现状**：只有错误重试（原样重发最后一轮），不能修改提问。
**ZCode 依据**：当前 HEAD 只允许编辑**最后一条真实用户消息**（`ConversationTurnGroup` 的 `canEdit` 门禁 / `product-projection` 的 `latestQueryEditOnly`），编辑走同会话 rewind + 原生 rerun，可选 workspace file rewind；原「任意历史用户消息」表述与实际实现不符。
**口径修订（2026-12-22 用户决策）**：仅最后一条真实用户消息可编辑（对齐 ZCode HEAD）；确认后立即截断本轮；工作区文件保留、不提供文件恢复。原验收「编辑第 2 轮」改为「编辑最后一轮」。

**动作**：
- [x] 用户消息「编辑」（仅最后一条真实用户消息，按钮与其他 footer 动作一致常显）→ 确认弹窗 → `session_rewind(restoreFiles:false)` 同事务截断本轮提问 / 回答并删除 `file_checkpoints` → 内容 + 附件元数据回填 composer → 修改后重发（2026-12-22）
- [x] 运行中禁止编辑（前端 `busy` / 同步生成态守卫 + 后端 `session_rewind` 拒绝）；编辑后检查点 / 产出页签随 messages 重算失效；首条（唯一）提问编辑重置 `titleSource` 为 first_input（custom 保留），下一轮 B-12 重新生成标题；更早轮次、工作区文件不受影响（2026-12-22）

**验收**：
- [x] 自动化：`npm test` 8 files / 74 passed（新增 session-edit 8 项：最后一条定位 / 保留更早轮次 / 未来压缩摘要 / 附件 meta / 标题截断等）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过；`cargo test --lib` 293 passed（无 Rust 改动回归）（2026-12-22）
- [x] GUI 实测（2026-12-22 用户实测通过）：三轮回话仅最后一条 user 有编辑入口且按钮常显；取消不丢历史；确认后最后一轮回答消失、更早轮次不变、composer 回填可修改重发；过程流与产出页签一致；带附件提问回填后附件可用；生成中入口禁用；首条编辑标题重新生成、custom 标题保留；900×600 弹窗不溢出

#### B-19 用量统计看板 `P3`·阶段 4 ✅ 2026-12-24（含 GUI 验收）

**现状**：仅消息级 token chip，无跨会话聚合视角。
**ZCode 依据**：App Usage 看板（7/30 天指标卡、热力图、模型柱图 / 饼图）。核实当前 HEAD：`model_usage` 是 token 唯一事实源，**30 天自动清理已取消、用量事实永久保留**，7d/30d 只是查询范围；`cacheHitRate = cacheRead / inputTokens`（input 已含 cache）。方寸阁按 todo 口径从消息 `stats` 聚合，不另建账本。

**动作**：
- [x] 新 `lib/usage-stats.ts`：按本地日历日开窗（7 / 30 天连续补 0）、按 provider + model 分组；单条输入与消息 chip 同口径（`roundInputTokens ?? inputTokens`），缓存命中率按请求上下文 `cacheRead / inputTokens`；汇总 total / input / output / requests / activeDays / approx / interrupted
- [x] 新 `lib/usage-stats.ts` 清理纯函数：`countPrunableUsage` / `pruneUsageStats` 移除 30 天前 assistant `stats` 与 `compaction.usage`，保留正文 / 历史；store 新增 `pruneUsageBefore`（仅变更会话标脏）
- [x] 设置页新增「基础设置 → 用量」分区（`SettingsSectionId` 增 `usage`，宽列档）：7 / 30 天切换 + 刷新（打开面板时 sessions 快照，避免流式 token 重扫）、6 张指标卡、每日输入 / 输出堆叠柱状、模型分布 Top 6 + 其他、无数据空态
- [x] 数据维护：显示 30 天前可清理条数 / tokens，确认弹窗说明「只移除统计、正文保留、旧消息 chip 不再显示、不可撤销」；脚注标注压缩 / 回退 / 删除历史不计入、fork 重复计入、旧消息回退口径与估算轮次
- [x] 无图表依赖：手写 CSS 柱状 / 条形图；`settings-layout` 宽列映射与测试同步（15 分区 / 10 宽列）

**验收**：
- [x] 自动化：`npm test` **28 files / 222 passed**（新增 `usage-stats` 8 项：日桶 / 窗口边界 / roundInput 回退 / 模型分组 share / 缓存分母 / approx·interrupted / 30 天桶数 / 清理保留正文）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-24）
- [x] GUI 实测（2026-12-24 用户实测通过）：看板数字与消息 chip 抽样一致；7 / 30 天切换桶数正确；模型分布与消息 model 标签一致；刷新与空态正常；对 >30 天旧数据清理后旧消息 chip 消失、正文保留、当前范围数字不变

#### B-20 上下文构成分解 `P3`·阶段 4（2026-12-24 实现并验收）

**现状**：仅环形进度总数。
**ZCode 依据**：按 7 类 contributor（System prompt / Skills / 工具 schema / Messages 等）明细分解。
**口径（2026-12-24 用户确认）**：方寸阁按现有注入结构拆 6 类——系统提示词 / 技能 / 内置工具 schema / MCP 工具 schema / 消息与工具往返 / 知识库注入；ZCode 的「元上下文 / 工具提示」与现有结构不对应，不硬套。

**动作**：
- [x] 后端新增 `agent/breakdown.rs`：每个模型步按真实请求分类估算（`system` / `skills`（load_skill 结果）/ `tool_schema` / `mcp_schema` / `messages` / `kb`（kb_search / kb_list 结果）），随 `TurnUsage.breakdown` 回传；顺带修复 `approx_usage` 恒为 true 的既有缺陷（`loop.rs`）
- [x] 上下文 popover 增分类明细：`lib/context-breakdown.ts` 纯函数（归一化 / 尾随消息并入 / 最大余数分摊到真实已用量）+ `components/workbench/context-breakdown.tsx` 分段条与 6 行图例；旧会话 / 无锚点时回退原「消息正文 / 工作过程与系统提示」两行（2026-12-24）

**验收**：
- [x] 自动化（2026-12-24，合并 feat/a07-full-pty 后回归）：`cargo test --lib` **398 passed / 4 ignored**（breakdown 7 项 + B-08 双 system 下的归因 / wire 形状）；`npm test` **32 files / 249 passed**（`context-breakdown` 12 项）；typecheck / lint 0/0 / build 通过
- [x] GUI 验收（2026-12-24 用户实测通过）：长会话 popover 6 类明细齐全、各分类之和 = 已用；载入大技能后「技能」明显增长；旧会话回退两行；真实 usage 下环形不再带 `~`

### B4 桌面壳与平台

#### B-21 系统托盘 + 关闭最小化 `P2`·阶段 4 ✅ 2026-12-22（含 GUI 验收）

**现状**：关闭即退出，长任务无法后台存活。
**ZCode 依据**：Electron 桌面端 `desktopTray.ts` 托盘常驻 + `desktopWindowLifecycle.ts` 关闭拦截后 `hide()`（forceQuit / 显式退出放行）；托盘创建失败（trayReady=false）时退回正常退出，避免失联；`closeToTrayOnWindows` 默认 `true`。ZCode 明确托盘不挂未读角标（任务栏 overlay 属 B-17 未读状态，另行考虑）。方寸阁用 Tauri 2 `tray-icon` feature 在 Rust 侧实现。
**交互修订（2026-12-22 用户验收后反馈）**：关闭改为三态——**每次询问（默认）/ 隐藏到托盘 / 退出应用**；「每次询问」弹确认框，可勾选「记住我的选择」；设置 → 常规 → 窗口三选一；旧 bool 设置迁移（缺省→询问、true→隐藏、false→退出）。

**动作**：
- [x] Rust `shell.rs`：托盘常驻（显示窗口 / 新建任务 / 退出）+ 默认窗口图标；`CloseRequested` 拦截后 `hide()`；`ShellState` 以 AtomicBool 缓存关闭设置 / 托盘就绪 / 强制退出，托盘未就绪不拦截；单实例唤起复用 `reveal_main_window`（show → unminimize → set_focus）（2026-12-22）
- [x] 设置 → 常规新增「窗口」组：关闭窗口时隐藏到托盘（默认开启；kv `fangcun-close-to-tray` 为权威，`trayReady=false` 时开关置灰）；托盘「新建任务」先显示窗口再发 `tray-new-task` 事件，前端关闭设置覆盖层并复用 `requestNewTask`（2026-12-22）
- [x] 关闭交互修订：Rust `CloseBehavior` / `decide_close` / `close-requested` 事件 / `resolve_close_request`；前端 `CloseConfirmDialog`（记住选择）+ 设置三选一 `PopoverSelect`；`frontend_ready` 守卫，启动早期 / 托盘不可用回退退出；旧 bool 迁移（2026-12-22）

**验收**：
- [x] 自动化：`cargo test --lib` 298 passed / 4 ignored（新增 shell 5 项：设置解析 / 隐藏判定 / 菜单 id 映射 / kv 回退）；`npm test` 8 files / 74 passed；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-22）
- [x] GUI 实测（2026-12-22 用户实测通过）：默认开启下点 X / Alt+F4 窗口隐藏、进程存活、长任务继续；托盘左键恢复窗口；托盘「新建任务」进入草稿；托盘「退出」真正退出；设置关闭后 X 直接退出；托盘隐藏时再次启动 exe 唤醒首实例
- [x] 修订自动化：`cargo test --lib` 298 passed / 4 ignored（shell 5 项改为三态解析 / 旧 bool 迁移 / 决策矩阵 / 序列化 / 菜单 id）；`npm test` 8 files / 74 passed；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-22）
- [x] 修订 GUI 实测（2026-12-22 用户实测通过）：默认「每次询问」下 X / Alt+F4 弹窗；取消保留窗口；不记住仅本次生效；记住隐藏 / 退出后设置同步且下次不再询问；设置三选一即时生效；旧 bool 迁移；托盘不可用 / 启动早期回退退出

#### B-22 系统通知 `P2`·阶段 4（依赖 B-21）✅ 2026-12-22（含 GUI 验收）

**现状**：无。
**ZCode 依据**：`desktopNotifications.ts`（main 收口：任意窗口聚焦不弹 / 标题正文 trim 空拒绝 / 3 秒去重（审批用 requestId）/ 点击恢复并聚焦窗口后把 taskId 回传 renderer）+ `useTaskNotifications.ts` / `taskNotificationOrchestrator.ts`（renderer 生成中文文案：完成「任务已完成」、失败「任务出错」、权限「需要你的确认」、计划「计划等待确认」、提问「需要你的回复」；点击只激活对应任务，不代操作）。方寸阁为 Tauri 2：`tauri-plugin-notification` 桌面端 action 上报自 2.6.0 起（`Notification::on_action`，Windows/macOS 走 `wait_for_response`），Rust 侧用通知 `extra.taskId` 精确关联会话；插件桌面端不消费 `silent`，故不做声音开关，统一系统默认提示音（ZCode 的静音 + 应用内 mp3 需应用内音频，另行评估）。

**动作**：
- [x] Rust 新 `notifications.rs`：`show_task_notification` IPC（title/body 空拒绝 → 主窗口 `is_focused()` 不打扰 → `${status}:${dedupeId}` 3 秒去重 → `tauri-plugin-notification` 展示并携带 `extra.taskId`）；`install` 注册 `on_action`，点击 `tap` 时经 `extra.taskId` 取归属会话 → `shell::reveal_main_window` → `emit("notification-click", taskId)`；`lib.rs` 注册插件 / 命令 / 去重状态（Rust 侧无 capability 改动）
- [x] 触发点：轮次终态（`runTurn` finally，成功 / 失败；用户中断与计划被拒不通知；队列出队轮次文案「排队任务已完成 / 出错」）、审批等待（`requestSessionConfirm`：change → 需要你的确认 + detail 首行、plan → 计划等待确认、question → 需要你的回复 + 首题）、队列任务完成（B-04 出队轮次同一路径）
- [x] 前端文案与偏好：新 `lib/notification-copy.ts`（标题 ≤64 / 正文 ≤200、设置解析默认开启）+ `lib/notifications.ts`（读 kv 后 fire-and-forget 派发，失败静默）；`lib/tauri.ts` / `shell-events.ts` 契约；`Workbench` 监听 `notification-click` → 关闭设置覆盖层 + 切到归属会话
- [x] 设置 → 常规 →「通知」分组单开关（kv `fangcun-notifications` v1，默认开启；关闭后前端不再发 IPC）

**验收**：
- [x] 自动化：`cargo test --lib` **301 passed / 4 ignored**（新增 notifications 3 项：去重窗口 / wire 形状 / dedupe 键）；`cargo check` 0 警告；`npm test` **9 files / 85 passed**（新增 notification-copy 11 项）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-22）
- [x] GUI 实测（2026-12-22 用户实测通过）：托盘化后轮次完成弹系统通知，点击聚焦对应窗口并定位会话；审批等待通知点击后审批卡可见；队列出队轮次弹「排队任务已完成」；窗口聚焦时无通知；关闭开关后不再弹；托盘退出 / 新建任务无回归（开发模式 toast 可能显示 PowerShell 来源；点击仅在 toast 仍显示时有效——进入操作中心后点击不会再回到本进程）

#### B-23 崩溃捕获与恢复 `P3`·阶段 4（2026-12-24 实现并验收）

**现状**：仅启动期 boot-log 面包屑（kv），运行期无捕获。
**ZCode 依据**：crash capture + 重启恢复。ZCode 自身只有 Crashpad dump 归档、renderer 崩溃弹框 + relaunch 与 ARMS 上报，**没有**「上次异常退出」标记与启动提示——该项的启动提示属方寸阁增量，按本项验收口径实现。

**动作**：
- [x] Rust 新 `crash.rs`：`std::panic::set_hook` 写 `cache/crash/panic-*.json`（时间 / 线程 / message / location / 裁剪 backtrace，保留 10 份，hook 内不碰 SQLite 且包 catch_unwind）；`setup` 第一行写本次运行标记，`RunEvent::Exit` 与恢复 / 迁移重启前落 `cleanExit`；下次启动按「未清理退出或退出后 panic」判定上次异常
- [x] IPC `crash_status`（上次运行报告 + 最近 panic）、调试构建 `debug_crash`（真实 panic 后 abort，供验收）；前端 `lib/crash-status.ts` 模块状态 + `CrashNotice` 启动横幅（查看诊断日志 / 关闭）+ `lib/runtime-errors.ts` 全局 `window.error` / `unhandledrejection` 面包屑（5s 去重 / 20 条上限 / 忽略 ResizeObserver 等噪声）；panic 详情经 `crash.previous_exit` 写入现有 boot-log（2026-12-24）

**验收**：
- [x] 自动化（2026-12-24，合并 feat/a07-full-pty 后回归）：`cargo test --lib` **398 passed / 4 ignored**（crash 4 项：标记往返 / wire 形状 / 裁剪 / 截断）；`npm test` **32 files / 249 passed**（`runtime-errors` 8 项）；typecheck / lint 0/0 / build 通过
- [x] GUI 验收（2026-12-24 用户实测通过）：`debug_crash` 后重启出现「上次运行异常退出」横幅；设置 → 关于 → 诊断日志可见 panic 详情；干净退出 / 恢复重启不再提示

### B5 自动化（可选）

#### B-24 定时任务（automations）`P3`·阶段 4（2026-12-22 完成，含 GUI 验收）

**现状**：无。个人工作台做「每天早上总结我的项目进展」类场景很契合。
**ZCode 依据**：`packages/desktop/src/scheduler/index.ts` + `automationService/Repo` + `host/index.ts`——main 常驻 scheduler 每 20s 轮询、5 分钟 misfire 宽限（错过跳过不补跑）、single-flight 认领；scheduler 不直接跑模型，而是走正常会话创建 + sendPrompt；`automation_runs` 独立台账存 sessionId；全局 20 条上限；croner 5 段本地时区。`packages/ui/src/settings/AutomationEditView.tsx` + `automationFormat.ts`——管理页只用可视化频率（每小时 / 每天 / 工作日 / 每周 / 每月 / 自定义），时间两列滚动、星期多选、每月 1–31，不暴露原始 cron；一次性用 `recurring=false` + `maxRuns=1` 表达，派发成功即 `completed / enabled=0 / nextRunAt=NULL`。

**架构裁决**：会话 / 消息唯一权威在前端 store（`db_save_sessions` 差异镜像），Rust 后台造会话会撞镜像删除、审批与通知桥；因此调度在渲染层，Rust 只加极薄 `automation_tick.rs`（20s `automation-tick` 事件）作为 WebView 隐藏时 timer 节流的保险，不读库 / 不加锁。

**动作**：
- [x] 数据与纯函数：新 `lib/automation.ts`（`Automation` / `AutomationRun` / kv `fangcun-automations` v1、20 条任务 / 200 条历史上限、croner 5 段本地时区校验与严格下一次、5 分钟 missed 判定、single-flight、模型 / 项目解析、会话标题）；13 项单测（2026-12-22）
- [x] 单源 store：新 `lib/automation-store.ts`（`useSyncExternalStore`，设置页与调度器共享；kv 装载失败不回写；启动修复遗留 pending / running 为 skipped；CRUD / 启停 / 运行记录 250ms debounce 落库）（2026-12-22）
- [x] 调度与执行：Rust 新 `automation_tick.rs` + `lib.rs` 启动；新 AppShell 级 `components/workbench/automation-runner.tsx` 监听 tick + 60s 兜底，到期先推进 nextRunAt 再入队；单飞 / 错过 / 并发超时落 skipped；串行队列 + A-18 全局 3 并发上限；后台 `createSession({select:false,titleSource:"custom"})` 复用 `runAgentFlow`，流式正文 / 思考 / 过程 / stats / 通知与会话历史全链路；共享 `lib/session-abort.ts` 支持 ChatView 停止（2026-12-22）
- [x] 无人值守审批（用户未选，取推荐默认）：固定 confirm 档，`requestConfirm` 一律 skipped——低风险工具与 B-13 项目「始终允许」规则正常放行，其余需审批操作被拒并告知模型，绝不阻塞；允许无项目任务（A-26 scratch）（2026-12-22）
- [x] 设置页「自动化 → 定时任务」：列表卡片（计划摘要 / 下次运行 / 项目 / 模型 / 最近运行 / 启停）、可视化排程编辑器（仅一次 / 每小时 / 每天 / 工作日 / 每周 / 每月 / 自定义间隔 / 隐藏高级 cron；两列滚动时间 + 多选星期 + 每月日期；摘要 / 下次运行 / 校验）、立即运行（一次性先确认消耗）、运行记录（状态 / 触发 / 耗时 / 错误 / 打开会话）、删除确认（2026-12-22，含可视化修订）
- [x] 可视化 / 仅一次 / 间隔修订（2026-12-22）：新 `lib/automation-schedule.ts`（`once / visual / cron` 判别联合、固定频率编译 cron、锚点间隔真步进、cron 反解析、中文摘要、表单校验、锚点归一化）；kv v2（v1 `{cron}` 自动迁移，复杂表达式保留高级 cron）；`Automation.finishedAt` 一次性终结；runner 派发成功即终结 / 错过与重叠记 skipped 并终结 / 手动运行先消耗；设置页重做为可视化编辑；新增 19 项排程单测，全部通过
- [x] 推理强度（2026-12-22 验收反馈）：`Automation` 新增 `thinking`（旧 v2 数据缺省空串兼容）；模型有 `reasoningLevels` 时编辑弹窗显示「推理强度」下拉（自动 + 模型档位，默认自动，换模型自动归一）；`resolveAutomationThinking` 在执行前把有效档位 / `auto` / 旧空值 / 换模型失效值归一为模型合法档位，同时写入后台会话 `config.thinking` 与 `runAgentFlow`，修复需要 `reasoning_effort` / `thinking` 参数的模型因空档位返回 400；列表显示推理档位；新增 3 项解析单测
- [x] 通知文案：`notifyTurnFinished` 增 `scheduled` →「定时任务已完成 / 出错」，点击仍走 B-22 定位会话（2026-12-22）

**验收**：
- [x] 自动化：`cargo test --lib` **301 passed / 4 ignored**（tick 无新单测）；`cargo check` 0 警告；`rustfmt --edition 2021 --check src/automation_tick.rs` 通过；`npm test` **11 files / 125 passed**（新增 automation-schedule 19 项；automation 20 项含 v1→v2 迁移 / v2 坏计划 / finishedAt 强制停用 / 推理档位解析）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（2026-12-22）
- [x] GUI 验收（2026-12-22 用户实测通过）：
- [x] GUI 实测（可视化）：新建每天 09:00 / 工作日 17:30 / 每周一、三 09:00 / 每月 15 日 → 列表中文摘要与下次运行正确、无 cron 输入；每周多选不可清空最后一天；高级 cron 默认隐藏、选择后出现；v1 每日 / 工作日任务迁移为可视化，特殊表达式保留自定义；频率下拉在 900×600 / 界面缩放下不超出窗口，选项过多时内滚；编辑弹窗顶部不被标题栏裁切，内容区可滚动、底部保存按钮始终可见
- [x] GUI 实测（推理强度）：选择带思考档位的模型 → 模型下方出现「推理强度」下拉（自动 + 各档位），默认自动；选择具体档位后立即运行不再报 400；换模型后失效档位自动回到自动；旧任务缺 thinking 时执行按提示词自动解析；列表模型行显示推理档位
- [x] GUI 实测（仅一次）：新建明天时间 → 到点只执行一次并显示已执行 / 已结束、开关关闭，次日不再触发；错过 >5 分钟记 skipped 并结束，≤5 分钟重启仍执行；「立即运行」确认后消耗并关闭，原定时间不再触发；已完成任务不能再次运行，编辑到未来时间后可重新启用
- [x] GUI 实测（间隔 + 回归）：每 1 分钟 / 每 2 小时第 30 分 / 每 2 天 09:00 下次运行正确；只改提示词不改节奏，改间隔后锚点重置；周期任务「立即运行」→ 侧栏出现新会话且不切当前视图、流式完成后过程 / 统计正常、历史 completed 且「打开会话」可跳转、托盘隐藏时弹「定时任务已完成」并可点击定位
- [x] GUI 实测（边界）：停用后不再触发；运行中再次到期记 skipped「上一次运行尚未结束」；退出应用 >6 分钟重启 → 该次触发记 skipped「已错过」（不补跑），≤5 分钟短暂重启仍执行一次；提示词要求执行命令 / 写文件 → 需审批操作被跳过并告知模型；给项目加「始终允许」规则后可执行；无项目任务走 scratch；模型 / 项目被停用、删除 → 历史给明确失败原因；3 个会话生成中触发 → 等待槽位后执行；托盘退出 / 新建任务回归

#### B-26 浏览器面板真实化 `P3`·阶段 4（后置项 2026-12-24 实现并验收）

**现状**：轻量路线（iframe + 主 WebView2 合成截图 + 会话模型视觉识别）已于 2026-12-22 验收；2026-12-24 完成「后置：Tauri 多 webview / CDP 深度集成」——面板改为原生子 WebView，X-Frame-Options 站点可正常显示。
**ZCode 依据**：内嵌 webview + CDP 控制 + 截图给模型（Browser Use）。ZCode 用 Electron `<webview>` guest + 主进程 `guest.debugger`；方寸阁对应 Tauri `unstable` 的 `Window::add_child` + 子 WebView `with_webview` 的 CoreWebView2。

**动作**：
- [x] 截图路线：系统 WebView 截图 → 会话视觉模型描述 → 作为工具结果（2026-12-22：新 `src-tauri/src/browser.rs` + `browser_snapshot` 工具；`browser-navigate` 事件驱动前端打开 / 导航 iframe，前端 `browser_panel_ready` 回传几何，主 WebView2 以 CDP `Page.captureScreenshot` 的 `clip` 只截面板区域，再交 `vision_transcribe`；**视觉只认当前会话模型**（`session_vision_plan`，不依赖知识库文档模型）：文本模型下面板照常打开、正文改走 web_fetch 并标注「非视觉模式」，read_file 读图直接报「当前会话模型是文本模型」；文本模型下 Composer 拒收图片 / PDF 附件；仅 Windows / 需主窗口可见；XFO 站点由模型识别为空白并提示改用 web_fetch）
- [x] 验收反馈补齐（2026-12-22）：会话内外链点击在内置浏览器打开；侧边栏图片预览（过程步骤附件路径 chip 改走附件预览、正文 `![](本地路径)` 内联 + 点击放大、1:1 切换 / 保存原图）
- [x] 后置：Tauri 多 webview / CDP 深度集成（2026-12-24）：启用 `tauri` `unstable`，`browser-panel` 原生子 WebView（`Window::add_child`，独立 `cache/browser` 数据目录 + 公网导航守卫 + `window.open` 拦截 + WebView2 新窗口 / 权限 / 下载 / 渲染进程失败守卫）；新 IPC `browser_panel_attach / bounds / navigate / reload / history / reset`，前端占位容器 + `ResizeObserver` 持续同步几何，弹层 / 设置页打开时隐藏（`lib/native-overlay.ts`）；截图改为对子 WebView 自身 CDP（无 clip），文本模型改走 CDP `Runtime.evaluate` 读取渲染文本、失败再回退 `web_fetch`；主文档 `frame-src` 收紧移除任意 http(s)

**验收**：
- [x] 会话内「打开 example.com 并总结页面内容」返回真实摘要；面板内可看到页面（2026-12-22）
- [x] 文本模型下同一请求：面板打开 + 非视觉模式抓取正文并明确告知；图片 / PDF 附件被拒收并提示切换模型（2026-12-22）
- [x] 回复外链在内置浏览器打开；图片附件 / 工作区图片可在侧边栏预览（2026-12-22）
- [x] 自动化（2026-12-24，合并 feat/a07-full-pty 后回归）：`cargo test --lib` **398 passed / 4 ignored**（browser 9 项：导航白名单 / 几何校验 / waiter / 截图 JSON / 页面文本解析 / 提示词与结果文案 / 事件序列化；`preview` CSP 断言同步收紧）；`npm test` **32 files / 249 passed**（`browser-panel` 4 项）；typecheck / lint 0/0 / build 通过
- [x] GUI 验收（2026-12-24 用户实测通过）：X-Frame-Options 站点（如 github.com）面板正常显示、视觉截图识别成功；文本模型拿到渲染后文本；弹窗 / 设置页打开时原生层不外露；抽屉拖拽 / 窗口缩放 / 页签切换不错位；930×600 与 50%/125% 缩放正常；后台会话文本模式仍兜底 web_fetch

#### B-27 i18n `P3`·阶段 4

**现状**：设置页语言下拉只有「简体中文」一项且 onChange 为空。
**ZCode 依据**：多语言体系 + 设置搜索。

**动作**：
- [ ] 选型轻量 key-value 语言包；先抽高频文案（工作台 / 会话 / 设置三大区）；英文包首个目标

**验收**：
- [ ] 切换语言后三大区界面即时切换；缺失 key 回退中文

---

## 3. 明确不做（超出个人本地优先定位）

以下为 ZCode 作为团队商业产品的骨架，照搬会稀释「方寸」定位；未来定位升级时再评估：

- 账号 / OAuth 登录、Coding Plan 套餐与支付、闲时任务取号（off-peak）
- Bots 第三方聊天渠道（飞书 / Telegram / 微信）
- SSH / WSL / Docker 远程执行 + Source Server 守护进程、手机远控 relay
- 插件市场 + UI Plugin 沙箱、动态工作流（DWF）
- Computer Use（CUA 桌面操作）
- 会话公开分享（分享服务）、managed worktrees、Telemetry / ARMS 遥测

---

## 4. 维护约定

1. **领取任务**：从 §0 阶段顺序取项（可穿插），开工前把该项「动作」首条勾选改为进行中标注（如追加「（进行中 2026-12-xx）」）。
2. **完成一项**：动作与验收全部勾选 → 在 [changelog.md](./changelog.md) 记一轮（目标 / 变更清单 / 验证 / 待办）→ 同步 [architecture.md](./architecture.md) 对应章节 → §0 总览表标注完成日期。
3. **编号稳定**：任务取消时默认保留编号并标注「已取消 + 原因」；用户明确要求删除的条目可直接移除，编号不复用；新增任务续编 A-19+ / B-28+。
4. **验收即测试**：验收条目应可实测（命令 / 操作步骤），能自动化的并入 CI（A-10）或单测（A-11）。
