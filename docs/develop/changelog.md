# 开发变更记录

> 格式：日期 → 目标 → 变更清单 → 验证 → 待办。

## 2026-12-24 · 第七十三轮：历史会话 Mermaid 渲染异常（重启后空白 / 语法不可渲染）

**现象**（用户实测反馈）：重启应用加载历史会话后，Mermaid 图出现多种异常——部分正常、部分聊天内空白但可在侧边栏查看、部分显示「图表语法暂不可渲染」、部分只剩空块和复制按钮；首次进入时整批报错，切换会话后异常分布又变化。运行时逐条流式输出全部正常。

**根因**：
1. `md-lite.tsx` 的 renderId 是 `mermaid-${Date.now().toString(36)}-${seedRef.current}`；`seedRef` 是每个 MermaidBlock 实例自己的计数器且从 0 开始。历史会话一次挂载多张图时，各 effect 几乎在同一毫秒执行，全部拿到相同 id。
2. mermaid 12.4.1 按这个 id 做全局 DOM 操作：render 前 `removeExistingElements(document, id, …)` 删除文档中同 id 的已插入 SVG；多个渲染器用 `selectSvgElement(id)`（等价 `body.select("#id")`）取「文档中第一个」同 id SVG。于是后渲染的图会删掉或画进前一张图——聊天内只剩最后一张、其余空白；侧边栏用新 id 独立渲染仍正常；渲染器选错结构时抛错，显示「图表语法暂不可渲染」。切换会话会重新挂载并重算时间戳，幸存图集合随之变化。
3. 失败态没有恢复路径：`import("mermaid")` 无 catch、渲染失败只 `setError` 不重试、真实错误被隐藏；冷启动一次偶发失败会永久停留在错误态。另外 `FenceBlock` 只给 Mermaid 传 `closed`（HTML 传 `closed || final`），历史 error 消息的未闭合围栏会永远停在「生成中」。

**变更**：
1. 新增 `lib/mermaid-render.ts`：`nextMermaidRenderId` 模块级自增（同毫秒也唯一，跨卡片 / 侧边栏）；`enqueueMermaidRender` 把 initialize + render 串行原子执行（mermaid 配置是全局状态，避免同批图交叉初始化）；`loadMermaid` 缓存动态 import、失败时清缓存以便重试。
2. `md-lite.tsx`：`useMermaidSvg` 改用唯一 id / 串行队列；`initialize` 移入队列、执行时读取主题令牌；失败先自动重试 1 次（600ms），仍失败才清图并暴露错误；新增 `retry()`；`fitMermaidViewBox` 单独兜底，离屏测量异常不再误报语法错误；控制台记录 renderId / 错误 / 代码前缀。
3. 错误态 UI 增加「重试」与可折叠「错误详情」；头部「展开」不再依赖渲染成功（失败也能去侧边栏用独立渲染器查看）；侧边栏补无 viewBox 的原样渲染兜底与重试。
4. `FenceBlock` 的 Mermaid 分支改传 `settled={closed || final}`；`chat-view` 的 `final` 覆盖 `done | error`，历史中断消息的未闭合围栏按终态处理，不再无限「生成中」。
5. 新增 `lib/mermaid-render.test.ts` 2 项：同毫秒连续生成 50 个 id 全部唯一；队列严格串行且中间任务失败不阻断后续。

**验证**：
- `npm test` **34 files / 257 passed**（新增 2 项）；`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm run build` 通过。
- GUI 2026-12-24 用户确认验收通过：重启后含多图的历史会话渲染、反复切换会话、侧边栏展开、未闭合围栏与非法语法重试均正常。

**待办**：已收口。

## 2026-12-24 · 第七十二轮：B-09 重复循环守卫 + B-14 记忆系统

**目标**：按 todo 口径完成 B-09（重复循环守卫）与 B-14（记忆系统），参考 ZCode 源码但按方寸阁「整步返回后执行 + kv 存储 + 单机个人工作台」适配，不照搬其流式重发 / 文件式记忆目录。

**变更**：
1. **B-09 同批重复调用守卫**（`agent/loop.rs`）：`canonical_args` 改为对象键递归排序（对齐 ZCode `stableJson`）；新增 `plan_batch_duplicates` / `duplicate_action` / `settle_batch_duplicate`——同一模型步内按「工具名 + 规范化入参」**累计**（中间插别的调用不清零），第 5 次起拦截不执行并回 `<tool_use_error>` 要求换路径；第 2–4 次且为只读并行工具、首个结果已结算且两次调用之间**没有写 / 命令穿插**时**合并**（只回指首个 `tool_call_id`，不重复执行也不重复占上下文；`[read X, write X, read X]` 的第二次 read 仍真实执行，避免复用过期结果）；控制类与轮询类（task_output / task_stop / wait_sessions / list_sessions / kb_list）豁免；拦截 / 合并都在建卡与审批之前判定。跨步连续相同调用提醒改为只在刚好第 3 次注入一次（ZCode §4.1 同口径）。步骤 payload 新增 `blocked / deduplicated / duplicateOf / duplicateCount`，时间线新增「重复拦截」/「重复合并」徽标（`process-timeline.tsx`、`process-flow/types.ts`）。
2. **B-09 轮内 token 预算提醒**：`TURN_TOKEN_BUDGET = 2,000,000`（按轮累计各步 input + output；usage 缺失时按请求历史与输出正文估算），`upsert_token_budget_notice` 在每次请求前维护**唯一一条** `<total_tokens>本轮累计已用 X / 2000000 tokens，剩余 Y tokens。…</total_tokens>`（删上一版再追加，不随步数累积；剩余 ≤20% 追加「优先收尾」；首步无用量不注入）。稳定段「工作方式」新增一行解释该标签。
3. **B-14 后端记忆**（新 `agent/memory.rs`）：kv `fangcun-memory` v1 `{version, enabled:true, autoExtract:false, entries:[{id,text,kind,source,projectId,createdAt}]}`（200 条 / 单条 500 字 / 注入约 8000 字，新条目优先）；全部变更是单次持锁「读 → 改 → 写」原子落库；`add_entry` / `merge_extracted` 落库前脱敏（Key 前缀 / Bearer / `api_key= / password: / 密码：` / 32+ 字母数字长串）并去重（规范化相等或长句包含）、容量满时先挤最旧 auto；`prompt_lines` 按项目过滤（全局 + 本项目）。辅模型提取提示词 / JSON 解析（兼容 think / fenced / 纯数组）/ 输入截断均在模块内，解析失败静默为空。
4. **B-14 接线**：`prompt.rs` 新增动态段「# 记忆」（背景参考、需核实、`remember` 用法；不写稳定段以保 B-08 缓存前缀）；`loop.rs` 轮首读 kv（子代理轮关闭）并注册工具；`tools/mod.rs` 新增 `remember` 工具（中风险审批、计划模式拒绝、执行入口二次校验开关）；`commands.rs` + `lib.rs` 新增 `memory_snapshot / memory_add / memory_delete / memory_clear / memory_save_settings / memory_extract` 六个 IPC，`memory_extract` 走 `aux_model_request` 同源通道并在 Rust 侧完成合并。
5. **B-14 前端**：新 `lib/memory.ts`（契约 / 快照归一 / 分组 / 预填清洗 / 自动提取门控）+ `lib/memory.test.ts`；`lib/tauri.ts` 六个封装；新 `components/chat/memory-save-dialog.tsx`（消息 footer 书签「记住这一点」：预填正文、类型、仅本项目）；新 `components/settings/extension/memory-panel.tsx`（总开关 / 自动提取 / 手动添加 / 分组列表 / 删除 / 清空）；`SettingsSectionId` 新增 `memory`、导航「记忆」、宽列档与测试同步（16 分区 / 11 宽列）；ChatView `runTurn` 成功收尾后异步自动提取（同会话 30 秒节流，失败只记诊断日志）。
6. 文档：architecture 新增 §6.25（记忆）/ §6.26（重复循环守卫与 token 预算）并同步 §6.5 IPC 清单；todo 勾选 B-09 / B-14 动作、自动化与 GUI 验收；本轮记录。

**验证**：
- `cargo test --lib` **420 passed / 4 ignored**（新增 22 项：loop 8 + memory 13 + prompt 1）；`cargo check --lib` 0 警告。
- `npm test` **33 files / 255 passed**（新增 `memory` 5 项）；`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm run build` 通过（同分支另含第七十三轮 Mermaid 修复，其 257 项口径见该轮）。
- 与 ZCode 的差异已在 §6.26 写明：不做流式提前执行 / 整条回复重发、不做相同结果提醒与工具总数提醒、预算按轮而非会话级 15M；保留 64/70 软硬上限兜底。

**待办**：已收口——GUI 验收 2026-12-24 用户实测通过（B-09 / B-14 全部验收项）。后续可选：token 预算数值若需按用户习惯调整，改为设置项；记忆语义检索按需另立任务。

## 2026-12-24 · 第七十一轮：阶段 4 三项验收收口 + feat/a07-full-pty 合并

**目标**：用户确认 B-20 / B-23 / B-26 后置与两项实测修复（魔塔端点 404、轮内压缩线位置）GUI 验收全部通过；同时把分叉的 `feat/a07-full-pty`（A-07 完整 PTY / B-08 提示词缓存 / B-15 会话控制 / B-17 组织态 / B-19 用量看板）合入 main 并推送。

**变更**：
1. 接受分支 3 个提交，合并冲突按「两套能力并存」处理：B-08 双 system（`StableSystem` / `DynamicSystem`）与 B-20 breakdown 共存——`SystemPrompt::full_text()` 作为 system 口径，breakdown 跳过 Stable / Dynamic 段防重复计入；`TurnUsage` 同时保留 `cacheRead / cacheWrite` 与 `breakdown`；`approx` 保留「任一步缺 usage 或没有真实 prompt tokens」的修复口径。
2. IPC 清单合并（`terminal_open / write / resize / close` + `session_control_reply` + `browser_panel_*` + `crash_status`）；`session-drawer` 采用 A-07 抽出的 `terminal-panel.tsx`，保留 B-26 原生 BrowserPanel；App 同时挂 `CrashNotice` / `SessionControlRunner`。
3. changelog 编号去重：分支保留第六十一~六十五轮（A-07 / B-08 / B-15 / B-17 / B-19），本轮之前的 B-20 / B-23 / B-26 / 404 / 压缩线顺延为第六十六~七十轮；architecture 的 B-20 / B-23 保持 §6.20 / §6.21，分支原 §6.20~6.22 顺延为 §6.22~6.24。
4. todo 勾选 B-20 / B-23 / B-26 全部验收项；§0 阶段 4 总览更新为含 GUI 验收。

**验证**（合并后全量回归）：
- `cargo test --lib` **398 passed / 4 ignored**；`cargo check --lib` 0 警告。
- `npm test` **32 files / 249 passed**；`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm run build` 通过。
- 分支核对：`feat/agent-compact-retry-parallel`、`feat/b16-task-search`、`feat/b18-message-edit`、`feat/b21-tray`、`feat/b21-close-dialog` 均为 main 祖先（0 ahead）；仅 `feat/a07-full-pty` 的 3 个提交待合，已合入。

**待办**：推送 main；`feat/a07-full-pty` 合并后保留，如需清理另行确认。

## 2026-12-24 · 第七十轮：轮内压缩分割线回到压缩发生的位置（对齐 ZCode）

**现象**（用户实测反馈）：会话进行中的轮内压缩（microcompact / reactive）会把「上下文已自动压缩」分割线画在助手消息块顶部。压缩实际发生在某两次工具批次之间，线却提前到过程块之上（用户描述为「往上提」），展开过程块后还能在中间看到一个重复的压缩步骤卡片；与 ZCode 在工具流中间落线（截图）不一致。

**根因**：A-04 为让「过程块收起时压缩也可见」，把 compact 步骤从过程流中 `filter` 出来统一渲染在消息块级（`ChatView` 助手消息头部），位置信息因此丢失；过程流展开时 compact 又按普通步骤卡渲染一次，形成重复。

**变更**：
1. 新增 `components/chat/compaction-divider.tsx`：把 `CompactionDivider`（两翼横线 + 图标 + 可展开详情）从 `chat-view.tsx` 抽出共用，跨轮摘要卡与轮内压缩线使用同一样式与交互。
2. `process-timeline.tsx`：`buildEntries` 将 `compact` 步骤独立成 timeline entry（`{ type: "compact" }`，不参与相邻工具组聚合），渲染为 `CompactStepDivider`——分割线按步骤真实顺序落位：microcompact 落在两次模型步（工具批次）之间，reactive 落在超窗恢复点；压缩线同时把前后同类工具组切段，不跨线合并。
3. `chat-view.tsx`：删除消息块级 compact 常显过滤与 `InlineCompactionDivider`（位置前移 + 重复的根因）；折叠态与 ZCode 一致——随过程块收起（展开后可见），压缩发生时的即时反馈仍由 toast 承担。
4. 新增 `components/chat/process-timeline.test.ts` 3 项：压缩线切段（前后同类工具组不被合并）/ 多次压缩按真实顺序保留 / 无压缩时既有聚合行为不变。

**验证**：
- `npm run typecheck` 0 错误；`npm run lint` 0/0；`npm test` **27 files / 211 passed**（新增 3 项）。
- GUI 验收（2026-12-24 用户实测通过）：长会话触发轮内压缩后展开过程块，压缩线位于压缩发生的那次工具批次之间（不再出现在消息顶部）；折叠态与压缩前一致。

**待办**：已收口；若希望折叠态也显示压缩线，需要另行设计折叠摘要分段（本轮按 ZCode 行为随过程块收起）。

## 2026-12-24 · 第六十九轮：魔塔社区 Anthropic 端点 404 修复（会话发起失败）

**现象**（用户实测反馈）：使用「魔塔社区」供应商的 `Qwen/Qwen3.8-27B` 发起会话再次 404。该供应商配置为 Base URL `https://api-inference.modelscope.cn`（根地址）+ `apiFormat: anthropic-messages`。

**根因**：Anthropic 协议的会话请求在 `net.rs` 里拼 `{base}/messages`，根地址会打到 `https://api-inference.modelscope.cn/messages` → 404；而模型列表拼 `{base}/v1/models` 恰好正确，所以「测试连接 / 同步模型」正常、只有发起会话失败。反向写法（Base URL 已带 `/v1`）则会让模型列表打到 `/v1/v1/models` 同样 404。B-08 曾在另一分支加过 `anthropic_endpoint` 归一化，但未合入 main。

**变更**：
1. `net.rs` 新增 `anthropic_endpoint(base, path)`：剥掉末尾 `/v1` 后统一拼 `{root}/v1/{path}`；会话（`/v1/messages`）、视觉转写（`/v1/messages`）与模型列表（`/v1/models`）三处共用。
2. HTTP 失败信息补实际请求地址：`请求失败（HTTP 404 · POST https://…/v1/messages）：…`，Base URL 写法问题可直接从错误卡定位。
3. 新增 2 组单测：根地址 / 带 `/v1` 两种 Base URL 的消息与模型列表路径；OpenAI 兼容保持原样。

**验证**：
- `cargo test --lib` **371 passed / 4 ignored**（新增 2 项端点归一化测试）；`cargo check` 0 警告；前端零改动。
- 直连实测（本地开发库中的魔塔 Key）：`POST https://api-inference.modelscope.cn/v1/messages` → 200（Qwen/Qwen3.8-27B 正常返回）；`POST https://api-inference.modelscope.cn/messages` → 404；`GET /v1/models` → 200 且目录含 `Qwen/Qwen3.8-27B`。
- GUI 验收（2026-12-24 用户实测通过）：同一会话重新发送不再 404。

**待办**：已收口；错误卡保留实际 POST URL，若后续再遇 404 可直接定位。

## 2026-12-24 · 第六十八轮：B-26 后置——原生子 WebView + CDP 只读

**目标**：收口 todo B-26 的「后置：Tauri 多 webview / CDP 深度集成」。轻量路线（沙箱 iframe + 主 WebView2 合成截图）在 X-Frame-Options / `frame-ancestors` 站点只能显示空白；本轮按用户确认的范围（原生子 WebView + CDP 只读，不做点击 / 输入）替换展示载体，并让文本模型读取渲染后的页面文本。

### 变更

1. **Tauri `unstable`**：`Cargo.toml` 的 `tauri` features 增加 `unstable`；`paths::browser_dir()`（`cache/browser`）隔离网页 Cookie / 缓存。先以环境变量探针验证 `app.get_window("main") + Window::add_child` 可在现有 `WebviewWindow` 主窗口上创建子 WebView（实测输出 `add_child 成功，当前 URL：https://example.com/`），无需把主窗口迁移到 `WindowBuilder`。
2. **`browser.rs` 重构**：`BrowserBridge` 持有 `browser-panel` 子 WebView 句柄 + 几何 + 显隐；`WebviewBuilder` 注入独立数据目录、`on_navigation` 公网守卫（复用 `web::validate_url`）、`window.open` → 同页导航的初始化脚本、`on_page_load` → `browser-panel-state {url,loading}`。新 IPC：`browser_panel_attach`（创建 / 复用 + 定位 + 导航；async 避免 Windows UI 线程死锁）、`browser_panel_bounds`（几何 / 显隐）、`browser_panel_navigate`、`browser_panel_reload`、`browser_panel_history`（CDP `Runtime.evaluate` 的 `history.back/forward`）；`browser_panel_ready` 简化为 `{requestId,url}`。
3. **截图与文本**：视觉模型等待就绪后对子 WebView 自身 CDP `Page.captureScreenshot`（无 clip / 坐标换算，保留 8 MiB、15s 与轮内中断语义）再交 `vision_transcribe`；文本模型改走 CDP `Runtime.evaluate` 读取 `title + location.href + body.innerText`（20KB 钳制），面板不可用 / 空文本 / 提取失败才回退 `web_fetch`；XFO 站点不再空白。
4. **WebView2 事件守卫**：子 WebView 创建后注册 `NewWindowRequested`（取消）、`PermissionRequested`（一律拒绝）、`DownloadStarting`（取消，避免静默落盘）、`ProcessFailed`（发 `browser-panel-failed`，前端显示「页面进程异常」并提供「重新打开」——`browser_panel_reset` 关闭并清空句柄后重新 attach）。
4. **前端面板**：`session-drawer.tsx::BrowserPanel` 改为地址栏 + 占位容器；`ResizeObserver` + rAF 节流持续上报几何（窗口 resize / 抽屉拖拽 / 全屏 / 界面缩放），监听 `browser-panel-state` 同步地址栏与历史，前进 / 后退 / 刷新走新 IPC；卸载与页签切换隐藏原生层。新 `lib/native-overlay.ts` 以 MutationObserver 观察 Radix 门户（`data-slot=dialog-content / popover-content`），弹层打开即隐藏（原生层永远盖在 HTML 之上）；设置页打开同样隐藏。新 `lib/browser-panel.ts` 纯函数负责几何归一化与可见性判定。
5. **CSP 收紧**：主文档 `frame-src` 移除任意 `https:` / `http:`（浏览器面板不再走 iframe），保留 `'self' blob: preview: http://preview.localhost`；`preview.rs::tauri_conf_keeps_strict_main_csp` 同步断言「不得出现独立 `http:` / `https:` token」。工具描述与系统提示词按实况更新（原生 WebView、不受内嵌限制、文本模型返回渲染文本）。
6. **调试探针**：`FANGCUN_BROWSER_PROBE=1` 启动调试构建时创建一次隐藏子 WebView 并打印 URL（`#[cfg(debug_assertions)]`，发布构建不编译），供后续升级快速验证多 webview 路径。

### 验证

- 后端：`cargo test --lib` **369 passed / 4 ignored**（browser 9 项：导航白名单 / 几何校验 / waiter / 截图 JSON / 页面文本解析 / 提示词与结果文案 / 事件序列化；preview CSP 测试同步更新）；`cargo check` 0 警告。
- 前端：`npm test` **26 files / 208 passed**（新增 `browser-panel` 4 项）；`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm run build` 通过。
- 运行时探针：`FANGCUN_BROWSER_PROBE=1 npm run tauri:dev` 输出「add_child 成功，当前 URL：https://example.com/」，确认 `unstable` 多 webview 可用且不死锁；同一探针安装 WebView2 新窗口 / 权限 / 下载 / 进程失败守卫，无安装错误日志。
- GUI 验收（2026-12-24 用户实测通过）：XFO 站点显示 / 视觉截图 / 文本模式渲染文本 / 弹层遮挡隐藏 / 拖拽与缩放跟随 / 930×600 与 50%·125% 缩放 / 后台会话回退。

### 待办

- 已收口。若 `unstable` API 在后续 Tauri minor 变化，先跑 `FANGCUN_BROWSER_PROBE=1` 探针再升级。

## 2026-12-24 · 第六十七轮：B-23 崩溃捕获与恢复

**目标**：Rust 无 panic hook、前端运行期无全局错误监听、没有「上次异常退出」提示。按 todo 口径补齐：panic hook + 前端 `window.onerror` 面包屑 + 启动检测与提示。ZCode 自身没有 unclean-exit 标记（只有 Crashpad dump 与 renderer 崩溃弹框），启动提示属方寸阁增量。

### 变更

1. **Rust `crash.rs`**：`std::panic::set_hook` 写 `cache/crash/panic-<epoch-ms>-<pid>.json`（时间 / 线程 / message / location / 裁剪 backtrace，保留 10 份）；hook 内不碰 SQLite、路径与写文件包 `catch_unwind` + 重入保护，最后仍调用默认 hook。`begin_session()` 在 `setup` 第一行写 `session.json`（放 setup 而非 run 开头，避免第二实例覆盖首实例标记）；`mark_clean_exit()` 挂在 `RunEvent::Exit` 与 `backup_restore` / `storage_migrate` 的 `app.restart()` 之前。检测规则：上次 `cleanExit != true` 或存在晚于 `finishedAt` 的 panic 文件即「上次异常退出」；无标记但有 panic 文件同样报告。
2. **IPC**：`crash_status` 返回 `{previous?, panics}`（camelCase / epoch 毫秒）；调试构建 `debug_crash` 在后台线程 panic 后 abort（发布构建返回错误），用于 GUI 验收。
3. **前端**：新 `lib/crash-status.ts`（模块级单次拉取 + `useSyncExternalStore`）；BootGate 与主装载并行拉取，异常报告写 `crash.previous_exit` 进 boot-log（设置 → 关于 → 诊断日志可查）；新 `CrashNotice` 在标题栏下方显示「上次运行异常退出（时间）· panic message」，可查看诊断日志或关闭。新 `lib/runtime-errors.ts` 在 `createRoot` 前安装 `window.error` + `unhandledrejection`，5s 去重 / 每次运行 20 条上限 / 忽略 ResizeObserver 等噪声；删除 BootGate 原有只覆盖启动期的 `window.error` 监听。
4. **验证辅助**：`debug_crash` 仅调试构建生效；干净退出与恢复 / 迁移重启不误报。

### 验证

- 后端：`cargo test --lib` **369 passed / 4 ignored**（crash 4 项：标记往返 / wire 形状 / 保留裁剪 / 文本截断）；`cargo check` 0 警告。
- 前端：`npm test` **26 files / 208 passed**（新增 `runtime-errors` 8 项）；`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm run build` 通过。
- GUI 验收（2026-12-24 用户实测通过）：`debug_crash` → 重启横幅 → 诊断日志含 panic 详情；干净退出 / 恢复重启不提示。

### 待办

- 已收口。

## 2026-12-24 · 第六十六轮：B-20 上下文构成分解

**目标**：上下文 popover 只有环形总数，用户无法判断 45K 里系统提示、工具 schema、技能、知识库与消息各占多少。按用户确认的 6 类口径（系统提示词 / 技能 / 内置工具 schema / MCP 工具 schema / 消息与工具往返 / 知识库注入）在后端按真实请求计算，前端只做占比展示。

### 变更

1. **后端 `agent/breakdown.rs`**：每个模型步构造请求前，按「系统提示词 + 本步工具面 + 完整历史」分类估算；工具结果按 assistant `tool_calls` 的 `tool_call_id → name` 归因（`load_skill` → skills、`kb_search` / `kb_list` → kb、其余 → messages），MCP 工具按 `mcp__` 前缀拆出；压缩占位行保留 tool_call_id，归因不因 microcompact 丢失；恒输出 6 项。字符数用 `chars().count()`，tokens 复用 `net::estimate_tokens`。
2. **协议**：`TurnUsage` 增加 `breakdown`（`#[serde(skip_serializing_if = "Vec::is_empty")]`）；wire 形状单测覆盖。
3. **近似口径修复**：`loop.rs` 的 `approx_usage` 原初始化为 true 且从不置回，真实 usage 也永远带 `~`；改为初始 false、某步缺 usage 才置 true，轮末 `approx = approx_usage || last_prompt_tokens <= 0`。
4. **前端**：`lib/context-breakdown.ts`（归一化 / 尾随消息并入 / 最大余数法把 6 类按字符占比分摊到真实 `used`，分项之和严格等于 used）；新 `components/workbench/context-breakdown.tsx` 分段条 + 6 行图例；`composer.tsx` 在 `ContextUsageChip` popover 中按有无 breakdown 切换；`globals.css` 四套主题补 `--chart-6`；`MessageStats` / `ContextUsageInfo` / `TurnUsage` 类型与 stats 映射同步。
5. **旧会话回退**：无 breakdown 时保留原「消息正文 / 工作过程与系统提示」两行与单色进度条。

### 验证

- 后端：`cargo test --lib` **369 passed / 4 ignored**（breakdown 7 项 + protocol wire）；`cargo check` 0 警告。
- 前端：`npm test` **26 files / 208 passed**（新增 `context-breakdown` 12 项）；`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm run build` 通过。
- GUI 验收（2026-12-24 用户实测通过）：6 类之和 = 已用；载入大技能后「技能」增长；旧会话两行回退；真实 usage 不再带 `~`。

### 待办

- 已收口。

## 2026-12-24 · 第六十五轮：B-19 用量统计看板（消息 stats 聚合 + 设置「用量」分区，含 GUI 验收）

**目标**：把消息级 token chip 扩展为跨会话的用量视角：按日 / 按模型聚合、7 / 30 天切换、指标卡 + 每日柱状 + 模型分布；30 天外统计可手动清理。口径对照 ZCode App Usage（`usage-stats-builder.ts` / `usage.ts`）：`cacheHitRate = cacheRead / inputTokens`（input 已含 cache）、7d/30d 是查询范围；核实当前 HEAD 已取消 30 天自动清理、用量事实永久保留，因此方寸阁不自动删除，只提供显式减负入口。

### 变更

1. **聚合纯函数（新 `lib/usage-stats.ts`）**：数据源为 assistant 消息 `stats`。7 / 30 天窗口按**本地日历日**（今天 + 前 N-1 天）生成连续日桶，缺失日补 0；单条输入与消息 chip 同口径 `roundInputTokens ?? inputTokens`，输出直接累计；汇总 total / input / output / requests / activeDays / approxRequests / interruptedRequests / contextTokens / cacheRead / cacheWrite / cacheHitRate；模型按 `modelProvider + modelLabel` 展示名分组并计算 share（Top 6 + 其他在 UI 聚合）。
2. **清理纯函数**：`countPrunableUsage` / `pruneUsageStats` 移除 `createdAt < cutoff` 的 assistant `stats` 与 `compaction.at < cutoff` 的 `compaction.usage`，只克隆变更会话 / 消息、保留正文与历史；store 新增 `pruneUsageBefore(cutoff)`，仅对变更会话 `markSessionDirty`（payload 仍为完整 Session，不触发消息差异删除）。
3. **设置 → 基础设置 →「用量」**（新 `components/settings/usage-panel.tsx`）：7 / 30 天 pill 切换 + 刷新；打开面板时取 sessions 快照（避免后台流式 token 每个都重扫全部历史），刷新重新取快照并显示统计时间；6 张指标卡（总 Tokens / 输入本轮 / 输出 / 请求数 / 缓存命中率 / 活跃天数）；每日输入 / 输出堆叠柱状（纯 CSS，无图表依赖）；模型分布水平条形 Top 6 + 其他；无数据空态；脚注标注压缩 / 回退 / 删除历史不计入、fork 重复计入、旧消息无 roundInput 回退偏大、估算轮次。
4. **数据维护**：显示 30 天前可清理的消息统计 / 压缩摘要条数与 tokens；确认 Dialog 说明只移除统计字段、正文保留、旧消息 chip 不再显示、不可撤销；清理后刷新面板快照。
5. **设置分区接入**：`SettingsSectionId` 新增 `usage`；导航「基础设置」模型后加入口（`ChartColumn`）；`settings-layout` 宽列映射与测试同步（15 分区 / 10 宽列）。

### 验证

- 前端：`npm test` **28 files / 222 passed**（新增 `usage-stats` 8 项：本地日 key / 7 天窗口边界 / roundInput 回退 / 模型分组与 share / 缓存分母 / approx·interrupted / 30 天桶数 / 清理保留正文）；`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm run build` 通过。
- 后端：无 Rust 改动，`cargo test --lib` 回归。
- **GUI 实测（2026-12-24 用户实测通过）**：看板数字与消息 chip 抽样一致；7 / 30 天切换桶数正确；模型分布与消息 model 标签一致；刷新 / 空态正常；清理 30 天外统计后旧消息 chip 消失、正文保留、当前范围数字不变。

### 待办

- 已知边界：无独立 usage 账本，压缩 / 回退 / 删除会丢历史用量、fork 复制会重复计入；如需严格审计账本另立任务（ZCode `model_usage` 口径）。

## 2026-12-24 · 第六十四轮：B-17 置顶 / 归档 / 未读（侧栏组织态 + 后台终态未读，含 GUI 验收）

**目标**：会话列表从「仅按时间排序 + 删除」升级为置顶 / 归档 / 未读三态。口径对照 ZCode tasks-index：`pinned` / `archived` 是列表 membership，置顶为独立分区（项目 / 时间线集合排除 pinned，避免重复出现），归档任务（ZCode 在设置「归档管理」）不清 pin、运行中禁止归档；未读只在后台 `completedSuccess` / `error` 终态产生、用户中断不产生，打开任务清除；指示器优先级 `error > unread > loading`。方寸阁为本地单写者、无多端并发，未读简化为 `unreadAt` 时间戳（不做 `last_unread_at` CAS）。

### 变更

1. **数据模型（`Session`）**：新增可选 `pinned` / `archived` / `unreadAt`，随 `sessions.data` JSON 自动落库（`db_save_sessions` 只剔除 messages），无 SQLite 迁移；`normalizeSession` 只保留显式 true / 正数时间戳，置顶 / 归档 / 未读均不修改 `updatedAt`。
2. **store 行为**：新增 `pinSession` / `archiveSession` / `markSessionUnread` / `markSessionRead`；归档运行中会话 no-op、不清置顶 / 未读（取消归档恢复原状态）、归档当前选中会话回主页；`selectSession` 打开即清未读。新增 `selectedSessionIdRef` + `setSelected` 同步镜像，保证 ChatView 卸载后的异步轮次仍能判断「当前是否在看」。`updateMessage` 在非选中会话 `pending|streaming → done|error`（`stats.interrupted` 除外、已未读不重复）时写 `unreadAt`，覆盖主会话 / 定时任务 / 会话控制 / 子代理续轮全部入口。
3. **侧栏（`sidebar.tsx` + 新 `lib/session-list.ts`）**：顶部新增全局「置顶」分区；项目分组与「任务」区只渲染非置顶、非归档会话，只有置顶任务的项目 / 孤儿区显示「任务已置顶」；nav 底部新增「已归档 · N」默认收起（localStorage `fangcun-show-archived`），展开为扁平列表可取消归档。任务行行尾「铅笔 + 垃圾桶」收口为「⋯」操作菜单（置顶 / 重命名 / 归档 / 标记未读·已读 / 删除二次确认），双击重命名保留；状态点未读优先于运行中、归档行不显示未读点。
4. **联动**：任务搜索 `searchSessions` / `recentSessions` 跳过归档（不返回侧栏不可见的幽灵结果）；会话控制 `buildSessionPage` 的 `list_sessions` 过滤归档。

### 验证

- 前端：`npm test` **28 files / 222 passed**（新增 `session-list` 4 项：三态互斥 / 归档优先 / 分区排序 / 项目与孤儿派生；`session-unread` 5 项：终态、中断、正在看、已未读、非终态；`session-search` 与 `session-control` 各增归档过滤）；`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm run build` 通过。
- 后端：无 Rust 改动，`cargo test --lib` 回归。
- **GUI 实测（2026-12-24 用户实测通过）**：并行生成切走后完成出现未读点、打开清除；手动标记未读 / 已读；置顶固定顶部且重启保留；归档隐藏 / 已归档区展开 / 取消归档恢复置顶；运行中归档置灰；搜索不返回归档会话。

### 待办

- 不做自动归档、置顶项目、未读筛选视图、项目级未读点（todo 未要求）；未读只看「是否当前选中」，不区分窗口失焦 / 设置页遮挡（ZCode 的离开补写 / 回来自动清除未移植）。

## 2026-12-23 · 第六十三轮：B-15 会话控制工具面（起步三件 + 默认关闭门控，含 GUI 验收）

**目标**：让模型能跨会话列清单 / 投递消息 / 等待结果。口径对照 ZCode `packages/session-control`：send 异步回执 `accepted/queued + operation {sessionId, commandId}`，wait 按 operation 有界等待（any / all、默认 30s / 上限 300s、self_wait 硬拒绝），写工具需审批、子代理不注入。架构沿用 B-24 裁决：会话 / 消息权威在前端 store，Rust 只做配置、工具面与请求桥。

### 变更

1. **Rust 会话控制模块（新 `agent/session_control.rs`）**：kv `fangcun-session-control` v1 `{version:1, enabled:false}`（缺省 / 坏值一律关闭）；`SessionControlBridge` 仿 `browser.rs`（AppHandle + oneshot + 请求 id + 超时 + 本轮取消通道），事件 `session-control-request`；三件工具 `list_sessions`（query / limit 1..200 / cursor，默认 50）、`send_to_session`（session_id / prompt 1..1,000,000 / retry_of 幂等，回执打印可原样回传的 operation）、`wait_sessions`（operations 1..100 去重 + camelCase 兼容、mode any/all 必填、timeout_ms 0..300000、self_wait 双重拒绝；完成快照带目标最后回复，每会话 8K / 整体约 30K 字符）。执行入口二次读配置。新增 IPC `session_control_reply`。
2. **Rust 接线**：`TurnRuntime.session_control`；setup 注入 AppHandle；`tools::registry` 新增 `session_control_enabled` 与三个 spec；`describe` 列表 / 等待 Low + Parallel、投递 Medium + Serial；`plan_mode_allowed` 仅放行 list / wait；`approval_detail` 显示目标会话 + 消息预览 + 无人值守说明；`PromptContext.session_control_enabled` 控制稳定段「# 会话控制」；`is_disallowed_in_child` 剔除三件，防子代理跨会话递归。
3. **前端执行器（新 `components/workbench/session-control-runner.tsx`）**：AppShell 级 `listen("session-control-request")`，经 `session_control_reply` 回包。list 走内存标题过滤 / updatedAt 倒序 / `offset:N` 分页；send 校验目标与模型、`retry_of` 幂等、每目标排队上限 8，目标忙或 A-18 全局 3 并发满时排队、1s 泵空闲后启动；目标轮次复用 `runAgentFlow`（目标模型 / 思考档位 / 项目工作区，固定 confirm + `requestConfirm` 返回 skipped 并记录 attention，`requestConfirm` 不弹卡），流式正文 / 思考 / 过程 / stats 与定时任务同口径；wait 200ms 轮询 any/all，unknown 优先收口，`timeoutMs=0` 只查快照；终态 operation 内存保留 30 分钟 / 200 条。
4. **来源与设置**：`ChatMessage.source` 记录跨会话来源，目标 user 气泡显示「来自会话「X」」（模型只见正文）；`lib/session-control.ts` 放契约与纯函数；新增 `lib/skills.ts::loadEnabledSkills` 供三个后台执行器复用；设置 → 扩展管理 →「会话控制」单开关（`SettingsSectionId` 新增 `session-control`，14 分区口径与布局测试同步）。
5. **测试**：Rust 新增 12 项（配置、桥回包幂等、wire camelCase、list/send/wait 渲染、self_wait / 重复 operation、timeout 归一化、截断、子代理禁用）；前端新增 `lib/session-control.test.ts` 9 项（设置装载、过滤分页、wait 状态机、队列槽位、截断）。

### 验证

- 后端：`cargo check --lib` 0 警告；`cargo test --lib` **383 passed / 4 ignored**。
- 前端：`npm test` **28 files / 222 passed**（B-15 新增 9 项；其余为 B-17/B-19 新增）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过。
- **GUI 实测（2026-12-24 用户实测通过）**：设置开启门控 → A 会话要求「把结论同步到 B」→ list / send 审批 / B 来源徽标与后台生成 / A wait 返回 completed + 回复；关闭后工具消失；B 生成中投递返回 queued 并在空闲后自动开始。

### 待办

- 起步三件之外的 ReadSession / CreateSession / ForkSession / InterruptSession 等按需再排期；目标轮次目前固定无人值守，若需要“目标会话打开时真实审批”另立任务。

## 2026-12-23 · 第六十二轮：B-08 system prompt 稳定段缓存锚点（双 system 段 + 后置 user 附件，含 GUI 验收）

**目标**：让供应商 prompt 缓存真正命中——此前每轮把日期 / 运行中后台任务 / 子代理运行时长 / 知识库范围 / 计划模式全量拼进同一条 system，任何一处变化都会改写前缀，成本与 TTFT 白付。口径对照 ZCode `context/builder.ts`（稳定段打 ephemeral、环境 / 日期走 meta_user）、`runtime/helpers/provider-request-messages.ts`（最后一条非 system 消息挂滚动缓存断点）与 `system-reminder/source.ts`（`<system-reminder>` 包裹的后置 user 附件）。

### 变更

1. **提示词分段（`agent/prompt.rs`）**：`build_system_prompt` 返回 `SystemPrompt { stable, dynamic, attachment }`。稳定段 = 身份 / 环境（日期已移除）/ 工作方式 / 交付文件契约 / 技能清单 / MCP 服务器 / 子代理类型与委派纪律 / 完成工作——同一会话内跨轮字节一致；动态段 = 知识库范围与作答纪律 / 「`/`」执行指令 / 计划模式——逐轮可变；后置附件 = 今日日期 / 任务清单 / 运行中后台任务（含 ID 与已运行时长）/ 运行中子代理。`PromptContext` 新增 `todos`；子代理变体走同一结构（全部内容进稳定段，日期进附件）。新增 `wrap_system_reminder`（`<system-reminder>` 包裹，嵌套标签中和为 `&lt;`）。
2. **历史与投影（`ModelMessage` / `agent/history.rs`）**：枚举拆 `StableSystem` / `DynamicSystem` / `System`（中途压缩摘要）三变体；`split_system` 返回 `SystemProjection { stable, dynamic, mid }`。Anthropic 投影：`system` 改为 text 块数组——稳定段 / 动态段各带 `cache_control: {"type":"ephemeral"}`，动态块自带 `\n\n` 左边界，摘要块在后不带断点（单请求 3 个断点，留出额度）；消息部分新增 `apply_rolling_cache_breakpoint`，最后一条非 system 消息的末尾块打 ephemeral（字符串 content 提升为 text 块数组，tool_result 折叠消息落在末尾块）。OpenAI 兼容：不写缓存字段，`openai_text()` 按「稳定 → 动态 → 摘要」拼成单条 system 字符串，稳定段是字节前缀。
3. **轮次拼接（`agent/loop.rs`）**：轮首压入稳定 / 动态两条 system；前端 turns 投影完之后再追加后置附件（`<system-reminder>` user 消息）——附件位于本轮请求末尾，下一轮历史在此截断，不会破坏更早的稳定前缀。reactive 超窗恢复的「保留 system 前缀」、消息 token 估算、`compact` 的 token / 摘要渲染同步覆盖三变体；`ModelStepRequest.system` 字段删除（system 只随历史首部携带）。
4. **用量缓存明细**：`ModelStep` 新增 `cache_read_tokens` / `cache_write_tokens`；Anthropic `message_start.usage` 读取 `cache_read_input_tokens` / `cache_creation_input_tokens`，并把总量归一化为 `input_tokens + 读 + 写`（ZCode `ModelUsage.inputTokens` 口径，上下文压力 / 压缩阈值继续按总量）；OpenAI 兼容读取 `prompt_tokens_details.cached_tokens`（兼容 DeepSeek `prompt_cache_hit_tokens`）。`TurnUsage` / 前端 `TurnUsage` / `MessageStats` 新增 `cacheReadTokens` / `cacheWriteTokens`（跟随最后一步），消息「用量」弹层新增「缓存命中（占请求上下文百分比）/ 缓存写入」两行。
5. **文档与测试**：新增/改写 Rust 单测 8 项——提示词稳定/动态/附件三分与跨轮稳定、`<system-reminder>` 标签中和、子代理无动态段、后台/子代理运行清单进附件、system 投影三分与断点位置、滚动断点提升 / 折叠 / 空历史、Anthropic wire（system 双块 + 断点 + usage 归一化）、OpenAI wire（稳定前缀 + cached_tokens）。
6. **验收反馈修复（2026-12-23，Anthropic 格式 404）**：用户把魔搭 `Qwen/Qwen3.8-27B` 改为 Anthropic 格式后会话发起报 404。实测魔搭 `POST https://api-inference.modelscope.cn/v1/messages` 存在（401 鉴权），而 `POST .../messages` 为 404；根因是端点拼接自相矛盾——消息 / 视觉请求用 `{base}/messages`（Anthropic 官方 SDK 的 `base_url` 是根地址，正确路径应是 `/v1/messages`），模型列表却用 `{base}/v1/models`（Base URL 带 `/v1` 时变成 `/v1/v1/models`）。新增 `anthropic_endpoint(base, path)`：Base URL 以 `/v1` 结尾时直接追加、否则补 `/v1`，消息 / 视觉 / 模型列表三处统一走它（根地址与带 `/v1` 两种写法都可用）；HTTP 失败信息补实际 `POST {url}`（视觉转写同步），404 可直接定位是端点还是配置问题；设置 → 模型 → 供应商详情在 Anthropic 格式下补 Base URL 提示；新增端点归一化单测 1 项。

### 验证

- 后端：`cargo check --lib` 0 警告；`cargo test --lib` **371 passed / 4 ignored**（新增 9 项，含两条 mock HTTP wire 断言与端点归一化）。
- 前端：`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm test` **24 files / 194 passed**；`npm run build` 通过。
- **GUI 验收（2026-12-23 用户实测通过）**：魔搭 Anthropic 格式（`Qwen/Qwen3.8-27B`，Base URL 填根地址或带 `/v1`）会话恢复正常；B-08 缓存锚点验收收口（Anthropic 第二轮缓存命中与 TTFT、OpenAI 兼容缓存命中、历史轮 / 压缩摘要 / 计划模式切换 / 后台任务与子代理运行期间缓存不异常失效均按实测通过）。

### 待办

- 已收口；附件内联（A-05）目前只对最后一条 user 轮内联正文，带附件会话的下一轮会在该 user 消息处出现一次前缀分叉（system 前缀仍命中），如需完全 append-only 另立任务。

## 2026-12-23 · 第六十一轮：A-07 完整 PTY 档（portable-pty 常驻 shell + xterm，含 GUI 验收）

**目标**：把 A-07 从「一命令一进程」轻量档升级为完整 PTY：常驻 shell、stdin、resize、交互式程序与真实 ANSI。实现口径对照 ZCode `packages/services/src/terminal/terminalService.ts` 与 `packages/ui/src/terminal/TerminalSession.tsx`；按用户决策采用「关闭抽屉保活、显式关终端页签才杀进程」的生命周期。

### 变更

1. **后端 PTY 核心（`terminal.rs` 重写）**：新增 `portable-pty 0.9`；删除轻量档 `terminal_run / terminal_kill / TerminalHandle / terminal_runs`，改为 `PtyHub`（id → `PtySession`：writer / master / killer / pid / Unix 进程组 / Channel）+ `terminal_open / terminal_write / terminal_resize / terminal_close` 四 IPC。`started` 事件先于任何 data（携带会话 id，且会话在发送前已登记进注册表），保证前端能及时回写 xterm 的 DSR（`ESC[6n`）应答，避免 PowerShell 等光标位置卡死；数据以 base64 原始字节直通，后端不剥 ANSI，由 xterm 按流解码。
2. **shell / env / 安全边界**：候选链对齐 ZCode——Windows `pwsh.exe → powershell.exe → %ComSpec% → cmd.exe`，Unix `$SHELL → /bin/zsh → /bin/bash → /bin/sh`（PATH / PATHEXT / 可执行位校验）；`TERM=xterm-256color`、`COLORTERM=truecolor`，Unix C/POSIX locale 补 `C.UTF-8`。cwd 复用 `resolve_cwd_in_roots`（项目根 / 无项目会话 scratch，canonicalize 包含校验），只校验启动目录；终端命令仍不走智能体审批。
3. **读线程与退出**：独立读线程 16 KiB 一块推送；`powershell.exe` 套 ZCode 同款 `ESC[40m → ESC[49m` 跨块修正；Channel 发送失败视为面板销毁，结束进程树；wait 线程在 shell 退出后最多等 5s 让读端排空再发 `exit`，避免最后一屏输出晚于退出事件；`terminal_close` 先 `taskkill /T`（Windows）/ 进程组 SIGKILL（Unix）再 `ChildKiller.kill`。`db_delete_session` 与 `RunEvent::Exit` 分别按会话 / 全量清理，`PtyHub::Drop` 兜底；下一次 `terminal_open` 清理 WebView reload 留下的空壳会话。
4. **前端 xterm（新 `components/chat/terminal-panel.tsx`）**：`@xterm/xterm 5.5` + `@xterm/addon-fit 0.10`；先 `term.open` + `fit` 再 open PTY，`onData → terminal_write`，data → base64 解码 → `term.write(Uint8Array)`；`ResizeObserver` + 200ms 尾随节流 + `lib/terminal.ts::createTerminalResizeQueue`（同尺寸去重 / 单飞 / 尾随最新值）同步 cols/rows；主题从 CSS 变量读取并用 canvas 规范化，`MutationObserver` 跟随明暗切换；Ctrl/Cmd+C 有选区复制、无选区交 xterm 发 `\x03`；状态栏含 shell / 启动目录 / 运行状态与清屏 / 停止 / 重启。
5. **抽屉生命周期与快捷键**：`chat-view.tsx` 合并全屏 / 常规两个抽屉分支（切换不重挂 `SessionDrawer`），有终端页签时关闭抽屉改为隐藏挂载 → PTY 与滚动历史保活；关闭终端页签 / 切换会话 / 离开会话页 / 删除会话 / 退出应用才结束。`Ctrl + 反引号` 递增 `terminalFocusSeq` 聚焦 xterm；终端聚焦时 Ctrl+T 不再抢浏览器页签；关闭抽屉同时退出全屏，修复全屏下关抽屉留下空白页。终端页签标题由「powershell」改为「终端」。
6. **测试**：Rust 新增 6 项（尺寸钳制 / Windows verbatim cwd 前缀剥离 / PowerShell 重绘跨块 / shell 候选链 / shell 可用性 / PTY 冒烟含 DSR 应答）；前端新增 `lib/terminal.test.ts` 10 项（尺寸钳制 / base64 解码 / 退出文案 / shell 名 / resize 队列去重与单飞）。轻量档专用的 `command::run_streaming` 收缩为 `#[cfg(test)]` 辅助，保留其输出 / 取消测试。
7. **验收反馈修复（2026-12-23）**：Windows `canonicalize()` 返回的 `\\?\` / `\\?\UNC\` 扩展路径前缀被直接当作 PTY 启动目录，PowerShell 提示符与状态栏显示 `Microsoft.PowerShell.Core\FileSystem::\\?\D:\...`。新增 `terminal.rs::strip_verbatim_prefix` 在启动前转为普通路径（cwd 已完成工作区包含校验），UNC 还原为 `\\server\share`；补单测覆盖 verbatim / UNC / 普通路径。

### 验证

- 后端：`cargo check --lib` 0 警告；`cargo test --lib` **362 passed / 4 ignored**（含新增 terminal 6 项与既有 `run_streaming` 2 项）。
- 前端：`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm test` **24 files / 194 passed**；`npm run build` 通过。
- **GUI 验收（2026-12-23 用户实测通过）**（`npm run tauri:dev`）：PowerShell 提示符 / 颜色正常且 `\\?\` 前缀已剥离（显示 `D:\Work\SP`）；`cd` / 环境变量跨命令保留；REPL 与交互式程序可用；Ctrl+C / 选区复制正常；抽屉拖拽与全屏 resize 同步；关闭抽屉保活、重开历史仍在；关页签 / 切会话 / 删会话的进程树清理正常；明暗主题跟随；中文输出正常。

### 待办

- 已收口；多终端页签 / shell 选择 / 远程 SSH 等增强按需另立任务。

## 2026-12-23 · 第六十轮：设置页大屏适配（分档列宽 / 宽屏多栏 / 高度伸缩 / 弹窗档位）

**目标**（用户实测反馈）：设置页各分区只按小高度 / 小宽度适配——内容列硬性封顶 45rem（知识文档 62rem），模型双栏 18~26rem、知识文档资源管理器 14~27rem，列表几乎全部单列；1920×1080 / 2560×1440 / 3440×1440 下大面积空置且内部区域局促。本轮把会话主区已验证的容器查询分档范式（`CONVERSATION_COLUMN_CLASS`）搬到设置页，纯前端改动、不改 Rust / IPC。

### 变更

1. **骨架两级容器**：`settings-page.tsx` 右侧 `<main>` 改为外层 `@container`（查询可用宽度），新增内层 `@container` 内容列承载 13 个分区；此前 `@container` 与 `max-w` 在同一个盒子上，导致大宽度容器断点永远不可达。外层内边距补 `@min-[100rem]:px-9 @min-[100rem]:py-9`。
2. **分档列宽**：`lib/layout.ts` 新增 `SETTINGS_FORM_COLUMN_CLASS`（45→52→56rem）、`SETTINGS_WIDE_COLUMN_CLASS`（62→72→84→92→104rem）、`SETTINGS_DOC_COLUMN_CLASS`（62→76→88→96→108rem）；新 `lib/settings-layout.ts::settingsColumnClass(section)` 纯映射（表单：常规 / 外观 / 关于；文档：知识文档；其余宽列），配 `lib/settings-layout.test.ts` 4 项覆盖 13 分区。
3. **高度伸缩**：模型双栏 `@xl:min-h-[18rem] @xl:max-h-[26rem]` → `SETTINGS_MODEL_PANE_HEIGHT_CLASS`（`clamp(22rem, 100dvh − 18rem, 56rem)`）；知识文档资源管理器 → `SETTINGS_DOC_PANE_HEIGHT_CLASS`（`clamp(24rem, 100dvh − 19rem, 64rem)`）；窄窗口保持下限、页面整体滚动兜底。
4. **宽屏多栏**：知识库卡片 `1 / 2 @48rem / 3 @80rem`；切片 / 召回策略 2 列 `@56rem`；已安装技能与 MCP 各 2 列 `@64rem`；联网三个引擎组 `@64rem` 3 列；权限按项目 2 列；子代理类型专属模型 2 列、运行约定 3 列；定时任务 2 列 `@68rem`；卡片补 `min-w-0`。
5. **详情与表单两列**：`ProviderDetail` 根加 `@container`，接入配置 Base URL / API 格式 `@min-[40rem]:grid-cols-2`、API Key 通栏，供应商左栏 `@min-[76rem]:w-[15rem]`；常规数据存储路径右侧控件改 `w-full @md:w-[24rem] @min-[48rem]:w-[26rem]`，路径框 `w-full`；外观配色卡窄屏单列、主题预览窄屏单列；`ModelSelect` 新增可选 `className`（子代理卡片传 `w-full`）。
6. **弹窗档位放宽**：模型新建 / 编辑 34→42rem（同时移除非法类 `w-max-[34rem]`）、同步模型 36→48、定时任务编辑 36→44 / 历史 40→56、切片 / 召回策略 30→38、知识库编辑 28→34、文档树选择 30→40、MCP 编辑 30→38 / 导入 34→40、SKILL.md 36→52、文档处理进度 46→56、数据库快照 46→56、配置变更 46→60、关于日志 44→64；弹窗内长列表高度统一 `max-h-[min(50–70dvh, 24–52rem)]`（移动 / 切片预览 / 文档树 / 备份 / 审计 / SKILL.md / 日志）。
7. **知识文档文件区**：瓦片最小宽 6.25→7.5rem（`@min-[80rem]` 8.5rem）、文件夹树 12→14rem、详情抽屉 42→52rem（`@min-[80rem]` 60rem）、切片分段左栏 15→18rem。

### 验证

- 前端：`npm test` **23 files / 184 passed**（新增 `settings-layout` 4 项）；`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm run build` 通过，产物 CSS 确认生成 `@container (width>=40/48/56/64/68/76/80/100/130/170rem)` 与 `calc(100dvh - 18rem / 19rem)` 规则。
- 后端：`cargo test --lib` **356 passed / 4 ignored**（本轮无 Rust 改动，回归）。
- **GUI 验收（2026-12-23 用户实测通过）**（`npm run tauri:dev`）：1920×1080 / 2560×1440 / 3440×1440 下常规 / 外观 / 关于内容列约 56rem 居中；模型双栏高度随窗口增长、详情接入配置两列；知识文档资源管理器更高、瓦片更大、详情抽屉 52–60rem；知识库 2–3 列、策略 2 列、技能 / MCP 2 列、联网 3 组、权限 2 组、子代理 2/3 列、定时任务 2 列；各弹窗按新档位变宽变高且内部滚动正常；930×600 窄窗全部回落单列、无横向溢出。

### 待办

- 已收口；下一项按需。

## 2026-12-23 · 第五十九轮：子智能体呈现二次优化（独立会话页签 / 浮动胶囊 / 折叠回写）+ 会话宽度自适应

**目标**：按用户提供的 ZCode 截图与 5 条要求收口子智能体 UI：① 会话内列出调用、真实运行在后台，点击在右侧查看**该子代理的独立会话**；② 完成后回写参考「思考过程」内嵌折叠，避免污染主会话；③ 底部**浮动胶囊**汇总活跃子代理，点开列表、点项进右侧会话；④ 输入框适配右侧栏打开后的窄主区；⑤ 消息流 / 输入框在大宽度容器下自适应加宽。

### 变更

1. **右侧独立子智能体会话页签**：`DrawerTool` 新增 `subagent`，`DrawerTab` 携带 `subagentAgentId / subagentTitle`；`SessionDrawer` 按 agentId 渲染 `SubagentSessionPanel`（`subagent-session-panel.tsx`）——元信息 + 委派任务用户气泡 + 过程时间线（默认收起）+ 逐轮「追加指令气泡 + 报告」+ 运行中流式报告 + 「工作中 X」/ 停止 + 续接输入。**按用户修订去掉「子代理」总览页签**：`DrawerTool` / `TOOL_ORDER` / 抽屉「开始」工具卡 / `+` 菜单均不再出现，`SubagentDrawerPanel` / `SubagentDetail` / `SubagentHeader` 一并删除；唯一入口是会话内摘要行 / 底部浮动胶囊，点击在右侧打开单个子代理的独立会话页签。`chat-view.tsx::openSubagentTab` 按 agentId 去重聚焦，页签被回退 / 删除后渲染期自动清理（`lib/drawer-tabs.ts` + 4 项单测）；移除原 `subagentFocus` 聚焦链路。
2. **完成回写折叠块**：`subagent-message.tsx::SubagentResultBlock` 在 completed / parked 时挂到摘要行下，`lite` 样式、默认收起、标题「子代理结果 / 阶段报告」+「共 N 轮」；展开用 `MdLite` 渲染最近一轮报告（`max-h-64` 内滚），底部「查看完整会话」跳独立页签。摘要行改为石绿 Bot 头像 + 类型 + 描述 + 状态 + 耗时，去掉左侧竖线。`lib/subagent-view.ts` 新增 `latestSubagentReport` / `shouldShowSubagentResult`（+5 项单测）。`process-timeline.tsx` 过滤全部 `subagent` 步骤（启动回执 / 续接投递 / 终态报告），不再重复报告、也不把内部 `agentId` 展示给用户。
3. **底部浮动胶囊**：新增 `subagent-capsule.tsx`，消息区底部居中悬浮（`absolute inset-x-0 bottom-3 z-20`）；仅 running / parked 时显示「活跃中 N」+ 叠放头像，Popover 向上列表给出描述 / 类型 / 状态 / 已运行时长 / 停止，整行点击打开独立页签；全部结束即消失（不保留「已结束」态）。删除 composer 上方整行活动条；消息滚动区 `pb-12` 预留胶囊空间。
4. **输入框窄容器适配**：Composer 卡片加 `@container`，底行改 `flex-nowrap`、右组 `min-w-0`（模型 chip 先截断）；`@max-[36rem]` 下权限模式名 / chevron / 「计划」文字隐藏、模型名与思考档位收成「供应商色点 + Box 图标」、上下文百分比隐藏只留圆环；各 chip 补完整 `title`。
5. **宽度自适应**：新增 `lib/layout.ts::CONVERSATION_COLUMN_CLASS`（46rem → 52rem @72rem → 56rem @88rem）；ChatView `<main>` 加 `@container`，消息内容列 / 排队条 / 产出列 / Composer 共用同一分档；主页草稿态外层 42.5rem 容器不受影响。

### 验证

- 前端：`npm test` **22 files / 180 passed**（新增 `drawer-tabs` 4 / `subagent-view` 5）；`npm run typecheck` 0 错误；`npm run lint` 0/0；`npm run build` 通过（构建产物确认生成 `@container (width>=72rem/88rem)` 与 `@container not (width>=36rem)` 规则）。
- 后端：`cargo test --lib` **356 passed / 4 ignored**（本轮无 Rust 改动，回归）。
- **GUI 验收（2026-12-23 用户实测通过）**（`npm run tauri:dev`）：并行两个 Explore 子代理 → 摘要行 / 胶囊列表打开独立页签；抽屉「开始」页只有文件 / 终端 / 浏览器三张工具卡，`+` 菜单无「子代理」，已打开的旧总览页签不再出现；胶囊活跃中 N / 列表停止 / 全部结束消失；完成后摘要行下折叠块默认收起、展开见报告；过程块无重复结果卡与 agentId；右侧栏打开时输入框单行紧凑；消息流 / 输入框在 1280 / 1920 下按 46→52→56rem 分档；回退 / 删除轮次后页签自动关闭。

### 待办

- 已收口；下一项按需。

## 2026-12-23 · 第五十八轮：初始状态修复——移除出厂供应商 / 模型预设

**现象**（用户实测反馈）：安装第一个发布包后，初始状态自带 5 个供应商与一批演示模型（BigModel / 阿里云百炼 / 魔塔部署 / 本地模型 / AI 生产服务器）。产品口径：供应商与模型属于用户自己的接入配置，初始状态必须为空。

**根因**：`lib/mock.ts::initialProviders` 是原型期遗留的种子配置；`bootWorkbench` 在 `db_load_all` 回报 `firstRun` 时把它播种并落库（`dbSaveProviders(initialProviders)` + `dbMarkBootstrapped()`）。后端 `derive_first_run = bootstrapped 标记缺失 && 供应商表为空` 恰好让「全新安装」命中播种。

### 变更

1. **删除出厂预设（前端）**：`lib/mock.ts` 仅保留 `permissionModes` 与 `defaultComposer`；`initialProviders`（含 `withThinkingPreset` helper）整体删除；`defaultComposer.providerId / modelId` 改为 `null`（不再指向已不存在的 `bigmodel / glm-5.4`）。
2. **停止首次启动播种**：`lib/store.tsx` 的 `bootWorkbench` 去掉 `firstRun` 分支，统一按库装载；`WorkbenchProvider` 的空兜底改为 `providers: []`；`dbMarkBootstrapped` 调用与导入删除；composer 初始化注释按实况纠偏（无可用模型时保持 `null`，由 UI 引导去设置里配置——`chat-view` 已有「请在输入框下方选择模型，或前往 设置 → 模型 配置供应商」提示）。
3. **后端移除首启机制**：`commands.rs` 删除 `derive_first_run`、`BootPayload.first_run`、`db_load_all` 内的 `bootstrapped` 判定与 `guard/protect` 审计分支，以及 `db_mark_bootstrapped` 命令（`lib.rs` 注册同步移除）；`db_load_all` 装载主体抽为 `load_boot_payload(&Connection)` 以便单测。`audit.rs` 模块注释同步说明该分支已删除。
4. **前端 IPC 类型**：`lib/tauri.ts` 的 `BootPayload` 去掉 `firstRun`，删除 `dbMarkBootstrapped` 包装。
5. **测试**：后端新增 `fresh_database_boots_without_providers`（内存库 + `init_schema` → 装载 `providers/projects/sessions` 全空、载荷无 `firstRun`、装载不写入供应商行），替换原 `first_run_requires_missing_marker_and_empty_providers`；前端新增 `lib/mock.test.ts`（默认不预置供应商 / 模型 + 权限模式默认「变更前确认」）。

### 验证

- 后端：`cargo test --lib` **356 passed / 4 ignored**；`cargo check` 0 警告。
- 前端：`npm test` **21 files / 171 passed**（新增 mock 2 项）；`npm run typecheck`、`npm run lint`（0/0）通过。
- **全新运行目录实测（发布包 + CDP）**：清空 `target/release/data|cache` 后启动新构建，`db_load_all` 返回 `providers / projects / sessions` 全为 0、载荷无 `firstRun`，composer 为 `{providerId:null, modelId:null, mode:"confirm"}`，输入框下方模型按钮显示「选择模型」，启动诊断 `db_load_all.ok {providers:0}`——初始状态不再自带任何供应商 / 模型。取证进程已结束、测试运行目录已清理。

### 边界

- **已有数据不自动删除**：早期构建播种的供应商若已落库（开发库 / 首次安装的安装目录数据），仍按用户数据保留，可在「设置 → 模型」手动删除；不做「识别出厂种子并自动清理」的迁移（用户可能已填入 API Key / 改过配置，自动删配置风险更高）。
- `resolveBaseUrl` 的官方端点回退表（`PROVIDER_ENDPOINTS`）保留：用户新建已知供应商时未填 baseUrl 仍可自动补全，不属于「预置供应商」。

### GUI 验收（2026-12-23 用户实测通过）

- [x] 全新运行目录启动后供应商 / 模型为空；「设置 → 模型」手动添加供应商后可正常对话
- [x] 已有库不受影响（会话 / 项目 / 已配置供应商仍在）

## 2026-12-23 · 第五十七轮：A-14 CSP 收口（生产白名单 CSP + HTML 预览独立来源）

**目标**：`tauri.conf.json` 长期 `"csp": null`，生产包无任何内容安全策略。本应用经 IPC 暴露 `run_command` / `fs_write_file` 等全量后端能力，主文档一旦被注入脚本即等于本机代码执行；而主文档确有「模型文本 → HTML 字符串 → innerHTML」路径（KaTeX、Mermaid）。本轮按「主文档严格、不可信 HTML 换独立来源」的口径收口。

### 变更

1. **主文档 CSP（严格）**：`src-tauri/tauri.conf.json` 注入
   `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; font-src 'self' data:; media-src 'none'; connect-src 'self' ipc: http://ipc.localhost; frame-src 'self' blob: https: http: preview: http://preview.localhost; worker-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'`。
   - `script-src` 保持 `'self'`（不放开 inline / eval）；`style-src` 放行 inline（KaTeX `style` 属性、Mermaid 注入 `<style>`、`theme-provider` 运行时 `<style>` 都不能加 nonce）；`img-src` / `font-src` 放行 `data:`（Vite 内联的品牌 SVG 与字体）；`connect-src` 放行 `http://ipc.localhost`（Tauri IPC 走 `fetch(convertFileSrc(cmd,'ipc'))`）。
   - `dangerousDisableAssetCspModification: ["style-src"]`：防止 Tauri 构建期给 HTML 内联 `<style>` 注入 nonce 后让 `'unsafe-inline'` 按 CSP3 失效（「加一行内联 CSS 就让 Mermaid / 主题样式静默失效」的地雷）。
   - 不配置 `devCsp`：desktop dev 内容由 Vite 提供，`devCsp` 在该模式下无效（仅发布包验收，用户决策）。
2. **HTML 预览独立来源（新 `src-tauri/src/preview.rs`）**：`srcDoc` 按规范继承父文档 CSP，内联脚本必被拦；改由自定义协议 `preview://`（Windows 为 `http://preview.localhost`）承载——`html_preview_publish(key, html)` 存入进程内 `PreviewStore`（64 条 / 单条 12 MiB / 合计 48 MiB，按插入顺序淘汰），token 由来源标识确定性转义（`[A-Za-z0-9-]` 原样、其余 `_<hex>`，单射）；协议响应带自有 CSP（允许内联 / eval / CDN，`connect-src 'none'` 禁止外联，`sandbox allow-scripts` 保持不透明 origin）+ `nosniff` / `no-store` / `no-referrer`。`lib.rs` 注册 `mod preview`、`manage(PreviewStore)`、`register_uri_scheme_protocol` 与命令。
3. **前端**：新 `lib/html-preview.ts`（发布缓存 + `useHtmlPreviewUrl`，A-09 口径）与 `components/doc/html-preview-frame.tsx`（`HtmlPreviewView` / `HtmlPreviewFrame`）；三处 `srcDoc` 全部替换——会话抽屉 `HtmlPanel`（刷新按钮改强制重发）、产出文件 `FilePanel`、知识库原文 HTML；`lib/tauri.ts` 增 `htmlPreviewPublish`。
4. **违规诊断**：新 `lib/csp-report.ts` 监听 `securitypolicyviolation`（按指令 + 被拦地址去重、每次运行最多 10 条），写 boot-log `csp.violation`；`main.tsx` 挂载前安装。
5. **测试**：`preview.rs` 9 项（token 单射与字符集 / 超长 key / 同 key 覆盖计字节 / 条数淘汰 / 字节预算淘汰 / 超限拒绝 / 200 头与 404·405 / `tauri.conf.json` 主 CSP 守护）；前端 `csp-report.test.ts` 4 项。
6. **伴随修复**：`eslint.config.js` 的 `globalIgnores` 补 `src-tauri/target`——release 构建会把前端资产重新编码成 `target/release/build/*/out/tauri-codegen-assets/*.js`，ESLint 扫到这些压缩 bundle 会报解析错误（本地跑过发布构建后 lint 必红）。

### 验证

- 后端：`cargo test --lib` **356 passed / 4 ignored**（新增 9 项：`preview.rs` 8 项 + `tauri.conf.json` 主 CSP 守护 1 项）；`cargo check` 0 警告；`rustfmt --check src/preview.rs` 通过。
- 前端：`npm test` **20 files / 169 passed**（新增 csp-report 4）；`npm run typecheck`、`npm run lint`（0/0）、`npm run build` 通过。
- 源码 `grep srcDoc` 零命中（仅 `.mimosa` 历史基线快照）。

### CSP 生效取证（2026-12-23，发布包 + WebView2 CDP）

发布包 `Sanctum Pavilion_0.1.0_x64-setup.exe`（15.82 MiB）以 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222` 启动后，在真实 WebView2 页面内取证（判据用「页面创建内联 script 元素 + `securitypolicyviolation` 事件」，不用 `new Function`——CDP 求值上下文本身可能绕过 CSP）：

- 主文档（`http://tauri.localhost`）：内联 script 未执行（`inlineScriptRan=false`），事件 `script-src-elem|inline`；`fetch('https://example.com')` 被拒并报 `connect-src|https://example.com/`；IPC `kv_get` 正常（`connect-src ipc: http://ipc.localhost` 生效）；`#root` 正常渲染，启动诊断只有 `boot.begin / db_load_all.ok / boot.done`（无任何资源违规）。
- 预览文档：iframe 地址为 `http://preview.localhost/cdp-preview-check`（`frame-src` 放行），内联脚本执行成功（预览自有 CSP 的 `'unsafe-inline'`），`fetch` 被拒并报 `connect-src`，`localStorage` 抛错（opaque origin）；子页经 `postMessage` 回传结果正常。
- 资源来源复核：blob PDF iframe（知识库原件路径）加载成功、blob SVG 图片（Mermaid 导出路径）加载成功、远程 `https://example.com` iframe（浏览器面板路径）加载成功，三者均无违规事件。
- 取证写入的 2 条 `csp.violation` 诊断已从 boot-log 清理，未污染用户诊断；取证进程已结束。

### GUI 验收（2026-12-23 用户实测通过）

- [x] 发布包启动无白屏；流式对话 / 审批 / 终端等 IPC 正常
- [x] KaTeX 行内与块级版式正确；Mermaid 主题色正确、缩放与导出 PNG 正常；主题切换正常
- [x] 会话 HTML 产物预览（含内联与 CDN 脚本）、产出文件 HTML 预览、知识库原文 HTML 预览正常
- [x] 知识库 PDF 原件 blob 预览正常；浏览器面板可打开公网站点；Markdown 远程图片与附件图片显示
- [x] 无项目会话临时工作区写入仍可用；「关于 → 诊断日志」无 `csp.violation`

### 待办

- A-14 已收口（2026-12-23 含 GUI 验收）；下一项按需（P3：B-08 / B-09 等）。

## 2026-12-23 · 第五十六轮：A-25 收口——数据备份入口 + 供应商 / 模型配置审计

**目标**：补完 A-25 剩余两项——① 设置 → 常规「数据备份」入口（列出 `data/backups/` 快照 + 一键导出 / 恢复）；② 供应商 / 模型配置变更审计留痕，用于定位「配置被重置」类问题。

### 变更

1. **备份与恢复（新 `src-tauri/src/backup.rs`）**
   - `backup_overview` 扫描 `data/backups/*.db`（kind 按前缀 `startup / manual / pre-restore / projects-empty / providers-empty / other`，mtime 倒序，附大小）；`backup_create` 生成 `manual-*`（保留 20 份）；`backup_export` 用原生另存为导出；`backup_delete` 删除单份；`backup_restore` 拒绝生成中轮次 / 活跃子代理。
   - 恢复走「重启切换」两段式（与 `storage_migrate` 同模式）：校验快照（只读 `quick_check` + 必备表）→ `wal_checkpoint(TRUNCATE)` → 建 `pre-restore-*` 安全留档（失败即取消）→ 原子写 `data/backups/.restore-pending.json` → `app.restart()`；下次启动在 `db::open` **之前** `apply_pending_restore`：复制快照到临时文件 → 删 WAL 边车 → 主库让位 / 临时文件落位（失败回滚）→ 清理 `cache/tantivy` 与 `cache/monavec`。启动时若恢复成功则强制 `kb::rebuild_index_now`（否则索引与恢复后的库不一致）；失败保留原库继续启动并留痕。
   - 顺带修复 `storage_migrate` 只复制 db/docs/attachments 的缺口：补上 `data/backups` 与 `data/skills`（此前迁盘后备份列表为空、技能包丢失）。
2. **配置变更审计（新 `src-tauri/src/audit.rs` + `config_audit` 表）**
   - 保留最近 1000 条；`db_save_providers` 落库前读旧行做字段级 diff，审计与镜像同一事务提交：供应商增删改（名称 / 启停 / Base URL / 接口格式 / API Key）、模型增删改（启停 / 模型 ID / 类别 / 上下文窗口 / 最大输出 / 推理参数等，标量显示「旧 → 新」）；API Key 永不落明文（只记末四位）；忽略 `normalizeProvider` 补齐的默认字段与已废弃的 `reasoningLevelMappings`，避免升级首启噪声。
   - `guard_empty_overwrite` 记录 `guard/blocked`（拦截）与 `guard/snapshot`（自动留档）；启动装载 `first_run` 加固为「`bootstrapped` 缺失 **且** 供应商为空」，标记缺失但已有供应商时不再播种出厂预设，并记 `guard/protect`——这正是「配置被重置」最常见的根因；恢复成功 / 失败写 `backup/restore` / `restore_failed`。
   - 新 IPC `config_audit_list` / `config_audit_clear`。
3. **前端**
   - 新 `lib/backup-format.ts`（字节格式化 / 快照类型与审计分类徽标 / 时间格式化，6 项单测）；`types.ts` 增 `BackupEntry` / `BackupOverview` / `ConfigAuditEntry`；`tauri.ts` 增 7 个 IPC 封装。
   - 新 `components/settings/data-backup.tsx`：常规页「数据备份」分组两行入口；快照弹窗（列表 + 立即创建 / 导出 / 恢复 / 删除，单弹窗内联确认避免 Dialog 嵌套，恢复中全屏遮罩）；配置变更记录弹窗（分类徽标 + 目标 + 详情 + 时间，刷新 / 清空）；恢复确认明确「只覆盖数据库、不动 docs / attachments / skills 文件、自动 pre-restore 留档、应用重启、运行中任务终止」。
   - `settings-page.tsx` 导出 `SettingRow` / `GroupCard` 供子组件复用，常规页挂载 `DataBackupSection`。

### 验证

- 后端：`cargo test --lib` **347 passed / 4 ignored**（新增 15 项：audit 8 / backup 6 / first_run 1）；`cargo check` 0 警告；`rustfmt --check` 通过。
- 前端：`npm test` **19 files / 165 passed**（新增 backup-format 6）；`npm run typecheck`、`npm run lint`（0/0）、`npm run build` 通过。

### GUI 验收（2026-12-23 用户实测通过）

- [x] 常规 → 数据备份：列表含启动快照；立即创建出现手动快照；导出生成本地 `.db`；删除后列表刷新。
- [x] 恢复较早快照：应用自动重启，会话 / 项目 / 供应商回到快照时刻；恢复前状态多出 `pre-restore-*`；知识库检索仍可用。
- [x] 生成中发起恢复被拒绝并提示先停止。
- [x] 修改供应商名称 / 启停模型 / 改上下文窗口 / 改 API Key / 删除供应商：配置变更记录出现字段级条目，Key 仅末四位；重启后仍在。
- [x] 删除 kv `bootstrapped` 后重启：不再被出厂预设覆盖，记录出现「跳过出厂预设」。
- [x] 迁移存储根后：新位置备份列表与技能包均存在。

### 待办

- A-25 已收口（2026-12-23）；下一项按需（P3：B-08 / B-09 / B-14 / B-15 / B-17 / B-19 / B-20 / B-23 / B-27、A-14 等）。

## 2026-12-23 · 第五十五轮：子代理 UI 缺陷修复（时长 / 叙述归位 / 过程步骤补全）（2026-12-23 含 GUI 验收）

**目标**：按用户实测反馈修复三件事——① 子代理使用时页面 UI 明显很脏；② 工作时长严重错误（过程块标题出现「工作完成 29966543分43秒」量级）；③ 子代理的内容处理叙述被放在正文输出而非工作过程。

### 根因与变更

1. **时长（根因：起点为 0）**：过程流起点 `startedAt` 只在收到 `session.start` 时写入（`reducer.ts`），而**子代理流**与「子代理完成后的**汇总续轮**」都不发该边界事件（`agent/protocol.rs:29-30` 注释确认边界事件由前端发出）→ `createProcessState` 的 `startedAt: 0` 一直保留到持久化 → 渲染层 `endedAt - startedAt` 变成 `Date.now() - 0`（约 57 年）→ `formatDuration` 输出亿级分钟。修复：
   - `lib/process-flow/types.ts`：`createProcessState` 默认 `startedAt: Date.now()`（父轮仍由 `session.start` 覆盖为事件时刻，语义不变）；`toMessageProcess` 对缺失起点回退到最早步骤起点，避免把 0 固化进消息。
   - `components/chat/process-timeline.tsx`：elapsed 计算加起点兜底——`startedAt=0` 的升级前历史数据回退到最早步骤起点、仍无则按 0 秒，不再显示天文数字。
   - `lib/format.ts::formatDuration`：修复 `119.6s →「1分60秒」` 的进位边界（先取整总秒数再拆分钟）。
   - `components/workbench/subagent-runner.tsx`：续接（resumed）轮重置 `live.startedAt`，写进 `MessageProcess.startedAt` 的本轮起点不再跨轮累计。
   - `components/chat/subagent-message.tsx`：摘要行 / 详情头部耗时统一 `elapsedOf`（起点缺失 → 0；`endedAt` 早于 `startedAt` 时回退）。
   - 新增 `lib/process-flow/types.test.ts`（4 项）与 `lib/format.test.ts`（2 项）。
2. **内容处理归位工作过程**：后端只在「同一模型步内既有正文又有工具调用」时发 `answer.retract`；**跨步的中间叙述**（length 续写、steer 注入后下一步才调工具等）没有 retract，前端 `live.acc` 持续累积进 `message.content`，运行中被详情当「报告」流式展示。修复：
   - `subagent-runner.tsx` 抽出 `foldNarration`（与 retract 同口径：已流出正文折进「说明」条目 + 清空正文），在 `answer.retract` 与**非 thinking 的 `step.created`**（工具步开始 = 上一叙述阶段结束）两处触发。父轮语义不变（父轮消息正文即回答，跨步叙述保留合法）。
   - `NarrationText` 增加「说明」小标 + 左侧细线（父轮同步受益），修掉「工作过程里的叙述与正文肉眼难辨」。
3. **子代理过程步骤补全（同源缺陷）**：`handleEvent` 对 `answer.*` / `steer.drained` 消费后直接 return，未推进 reducer 的 `lastSeq`；子代理信封与后端共用同一 seq 空间 → 后续 `step.*` 全部因缺口进缓冲、2s 后被丢弃（时间线几乎只剩前端合成的思考/说明条目）。修复：这些分支也 `getDispatcher(agentId).push(envelope)`（reducer `default` 只推进 `lastSeq`、不改变状态）。
4. **UI 收口**：
   - 抽屉详情过程块默认收起（`useState(false)`），首屏不再被长思考列表撑满；去掉 `label="子代理工作"`（详情语境已属子代理，标题回到「工作完成 X」）。
   - `SubagentHeader` 移除耗时（过程块标题与起止时间行已承载，消除同一个数字显示三次），不再走秒。
   - 抽屉列表行去掉「工具 N 次」（详情头部用量行已有）；模型名 `min-w-0 truncate` + title、轮次 / 相对时间 `whitespace-nowrap`，不再被挤成竖排。
   - 会话内摘要行「详情 ›」改为常驻占位 + hover / 键盘聚焦淡入，消除 hover 时整行左移抖动。

### 验证

- 前端：`npm test` **18 files / 159 passed**（新增 types 4 / format 2）；`npm run typecheck`（tsc -b）0 错误；`npm run lint` 0/0；`npm run build` 通过。
- 后端：`cargo test --lib` **332 passed / 4 ignored**（本轮无 Rust 改动，回归确认）。

### GUI 验收（2026-12-23 用户实测通过）

- [x] 发起子代理与它的汇总续轮：会话内过程块 / 抽屉详情耗时均为真实时长（分钟级，不再出现「29966543分43秒」）。
- [x] 子代理运行中：处理叙述出现在「说明」条目下（带小标 + 左侧细线），报告区只显示最终阶段文本；完成后详情报告为完整最终回答。
- [x] 抽屉首屏：过程块默认收起，无「状态 + 耗时」重复；列表行模型名截断、轮次 / 相对时间不竖排换行；摘要行 hover 不抖动。
- [x] 升级前的旧会话打开：不再显示巨大时长。
- [x] 覆盖第五十四轮未见问题项：子代理单行摘要 + 活动条 + 抽屉选中联动；并行两个子代理只出现两行摘要；失败行下原因与审批卡正常。

### 待办

- B-07 已收口（2026-12-23）。
- 下一项：按需（其余 P3：B-08 / B-09 / B-14 / B-15 / B-17 / B-19 / B-20 / B-23 / B-27、A-14 等）。

## 2026-12-23 · 第五十四轮：子代理 UI 重构（会话内单行摘要 + 抽屉详情 + 活动条）+ 专家移除残留收口

**目标**：按用户反馈「子代理 UI 开始、过程、输出全是乱的」重构前端呈现。经 ZCode 桌面端源码核实，其产品边界是：**父会话里 Agent 只保留一行身份摘要（`canToggle=false`、不可展开、不内联过程与报告），完整子代理时间线在右侧只读面板查看**（`packages/ui/src/ToolCallBlocks/renderers/agent.tsx:375-402` 注释原文「Agent/Task 在父对话中只保留单行摘要；完整 child timeline 统一从右侧 tab 查看，因此这里既不自动展开，也不提供手动展开入口」）；composer 上方另有 Activity 胶囊汇总运行中子代理。方寸阁此前把过程时间线 / 逐轮报告 / 续接输入全塞进会话流的一个大块——即「乱」的根源。

### 变更

1. **会话内收敛为单行摘要**（`components/chat/subagent-message.tsx::SubagentMessageBlock` 重写）：Bot 图标 + 类型徽标 + 描述（truncate）+ 状态图标/文案（running 旋转 / parked 计时器 / completed 对勾 / failed·cancelled 八角）+ 耗时（运行中走秒）；hover 出现「详情 ›」；点击整行打开右侧「子代理」抽屉并选中该子代理。失败 / 停止在行下补一行原因；审批卡仍按 origin 匹配挂在行下方。**移除**：内联过程时间线、逐轮报告 `MdLite`、续接输入、复制按钮、时间戳底栏、头部徽标堆叠（全部进抽屉）。
2. **抽屉联动**：`chat-view.tsx` 新增 `subagentFocus: {agentId, seq}`（seq 递增保证重复点击也重新聚焦）；`SessionDrawer` 透传；`SubagentDrawerPanel` 渲染期按 seq 消费（A-09 口径，无 setState-in-effect）。
3. **活动条**（`chat-view.tsx` footer，QueueBar 之上）：运行中 / parked 子代理 N>0 时显示「N 个子代理运行中 · 完成后自动汇总到本会话 · 查看详情 ›」，点击打开抽屉——对齐 ZCode Activity 胶囊，跨轮 / 上滚时也可感知后台任务。
4. **抽屉增强**（对齐 ZCode 子智能体目录）：列表按「进行中 · N / 已结束 · N」分区（进行中在前、粘性小标）；列表行补结束/开始相对时间（`formatRelativeTime`）与状态图标；详情补起止时间行（`formatMessageTime`）。
5. **呈现数据修复**：新 `lib/subagent-view.ts` 纯函数统一「历史过程快照 / 逐轮报告 / 当前轮流式正文」三源派生（5 项单测）——修复续接轮「历史 reports 非空把当前轮流式正文挤掉」与「续接轮过程历史丢失」；「追加指令」错位修复（报告 i 对应第 i-1 条追加指令，`turns[index-1]`）。`groupRounds`（`lib/context-usage.ts`）把子代理消息按 `parentMessageId` 挂回发起委派轮（跨轮运行不漂移到会话末尾；父消息缺失回退末尾轮），2 项单测。
6. **通知与提示词收口**：`loop.rs::emit_subagent_notice_card` 只输出报告首行 + 「完整报告见右侧子代理面板」（不再把全文重复贴进父轮时间线）；prompt.rs / tools 描述同步「报告展示在右侧子代理面板，转述结论不要整段复述」（同时修正此前「报告不会展示给用户」与实况矛盾）。
7. **专家移除残留收口**（承接第五十三轮）：`composer-context.ts` 把旧 `[名称](expert:id)` token 按纯文本保留（不再落入文件分支生成伪文件引用）+ 1 项单测；README.en 移除 experts 宣传；todo A-06 段序描述（「专家段后」→「身份段后」）与 B-07 现状前提更新。

### 验证

- 前端：`npm test` **16 files / 153 passed**（新增 expert legacy token 1 项）；`npm run typecheck`（tsc -b）0 错误；`npm run lint` 0/0；`npm run build` 通过。
- 后端：`cargo test --lib` **332 passed / 4 ignored**；`cargo check --lib` 0 警告。（`rustfmt --check src/agent/loop.rs` 仍有 62 处既有格式差异，历史遗留、本次未整体格式化。）

### 待办（下轮）

- GUI 验收（todo B-07）：并行两个子代理只出现两行摘要 + 活动条；点摘要行 → 抽屉选中并显示完整过程/报告；完成后行变「已完成 + 耗时」仍可回看；失败行下显示原因；审批卡仍在行下可见；续接后抽屉内逐轮累积正确。（2026-12-23 随第五十五轮 GUI 验收通过，B-07 已收口。）
- 下一项：按需（B-08 / B-09 / B-14 / B-15 / B-17 / B-19 / B-20 / B-23 / B-27、A-14 等）。

## 2026-12-23 · 第五十三轮：移除专家（领域 Agent）功能（全部前后端清理）

**目标**：按用户决策整体下线「专家」功能——不再保留设置页专家面板、会话内 `/` 与「+」菜单专家入口、`[name](expert:id)` token 协议，以及后端专家 persona 注入与子代理专家映射（含「翻译专家」示例路径）。专家能力由「技能 + 子代理（general-purpose / explore）」覆盖，避免两条并行的"人格注入"路径。

### 变更

1. **删除后端模块**：`src-tauri/src/experts.rs`（kv `fangcun-experts` 读取 / `ExpertConfig`）+ `lib.rs` 的 `mod experts;`。
2. **`agent/protocol.rs`**：`AgentRunInput.expert_id`（IPC `expertId`）字段移除；协议测试同步。
3. **`agent/prompt.rs`**：`PromptContext.expert` 字段与「# 当前专家」段（含段尾优先级纪律）移除；子代理变体「# 领域约束」段移除；`prompt_injects_expert_persona` / `prompt_expert_tolerates_empty_fields` 测试删除。
4. **`agent/loop.rs`**：轮首按 `expert_id` 读 kv 装配 persona 的逻辑删除。
5. **`agent/subagent.rs`**：`SubagentProfile.expert_id` 移除；`resolve_profile` 不再接受专家名 / 专家 id（只剩 general-purpose / explore，签名去掉 conn）；`available_profiles()` 只返回内建两种（签名去掉 conn）；`model_labels_by_name` 不再遍历专家；`build_child_input` 去掉 `profile` 参数；相关测试（`seed_expert` / `resolve_profile_builtin_expert_and_unknown` / 专家 profile 断言 / `ex-1` 专属模型用例）删除或改写。
6. **`net.rs`**：`ref_label` 与 `turn_text` 的 refs 类别清单去掉 `expert`；`turn_text_labels_expert_ref` 测试删除。**`permissions.rs`**：注释中 `fangcun-experts` 提及清理。
7. **删除前端面板**：`components/settings/extension/experts-panel.tsx`；`settings-page.tsx` 移除 ExpertsPanel 导入 / 导航项 / 渲染分支，`SettingsSectionId` 去掉 `"experts"`。
8. **前端协议层**：`lib/types.ts` 删除 `Expert` 类型、`ContextRefKind` 去掉 `"expert"`；`lib/composer-context.ts` 删除专家 meta / `[name](expert:id)` 构建与 tokenize / parse 分支（`ContextSegment` 同步）；`lib/chat-service.ts` `REF_LABELS` 去 expert。
9. **前端 UI**：`workbench/composer.tsx` 删除 `useComposerExperts` / `AddMenu` 专家二级视图 / `/` 面板专家候选 / `toggleExpert` 单选替换逻辑；`composer-inline.tsx` 删除专家 pill；`chat-view.tsx` 删除 `expertId` 提取与传参；`subagent-runner.tsx` / `automation-runner.tsx` 去掉 `expertId: null`；`process-flow/types.ts` 与 `agent-ipc.ts` 删除 `expertId` 字段。
10. **子代理设置面板**：`subagents-panel.tsx` 类型清单只剩 general-purpose / explore（不再合并 `fangcun-experts`），说明文案同步。
11. **原型目录**：`prototype/apps/web` 删除 `experts-panel.tsx`、设置导航 / 类型 / store 分区 / 文档与文案中的专家提及。
12. **文档**：README 核心特性、architecture 架构图与能力清单、homepage 设计稿的专家描述移除；todo A-03 标注「已移除，仅存历史」、B-07 专属模型 typeKey 注明不再含专家 id。

### 验证

- `cargo test`：**332 passed / 4 ignored**（较上轮少 6 项均为被移除的专家相关用例）；`cargo check --tests` 0 警告。
- 前端：`tsc -b` 通过；`vitest run` **16 files / 152 passed**（`composer-context.test.ts` 去掉专家 token 断言）。
- `grep -rn "专家|expert|Expert"` 对 `desktop/`、`prototype/`、README、architecture、homepage 零命中（仅 `.mimosa` 缓存基线与本变更记录 / todo 历史条目保留字样）。

### 待办

- GUI 回归：会话内 `/` 面板与「+」菜单不再出现专家视图；设置页扩展管理只剩技能 / 联网 / 权限 / 子代理；子代理设置类型清单只有两种内建类型。

## 2026-12-22 · 第五十二轮：子代理（B-07，含类型专属模型；GUI 验收待做）

**目标**：主智能体可以把可并行的调研、检索、实现工作委派给**后台子代理**——独立上下文与工具面、审批透传本会话、完成自动汇总；子代理类型可配置专属模型（默认跟随会话）；主会话等待子代理期间依旧显示「工作中」。

### ZCode 依据

- 每个 subagent = 完整子 runtime（独立历史 / 工具池 / 权限收敛）；方寸阁按用户决策**总在后台**（ZCode ALWAYS_BACKGROUND_AGENT_HANDLER），父轮几秒内结束，报告以 `<task-notification>` 注入父会话下一轮（model-only），前端防抖发起汇总续轮。
- **防递归**：`subagent/tool-policy.ts`——`agent` / `send_to_subagent` 永不进子代理工具面；计划工具一并剔除（子代理没有计划审批恢复面）。
- **权限收敛**：`resolveSubagentPermissionMode` 省略即继承父会话；审批经 `deriveChildClientPorts` 路由回父会话 UI，请求带来源标注。
- **SendMessage 三态**（`runner.ts:1353-1400`）：Running → steer 进当前轮（不是拒绝）；Parked → 排下一轮；terminal → 带历史后台恢复（不是拒绝）。
- **parked**（`waitForChildRunEnd`）：首轮结束后仍有自己的后台工作 → parked（中间报告 + 中间通知，不终态）；后台任务完成经通知驱动自动 resume；「parked 仍算 running、可停止」。
- **类型专属模型**（`AgentProfile.modelSelection` + `resolveSubagentSelection`）：模型 + 推理档位绑在同一个 selection；**在设置 / profile 层统一决定，不进 Agent 工具入参**（`contracts/tools/agent.ts:27` 注释：调用级 model 会让历史 tool call 持续生成旧 override 覆盖当前配置）；省略 = 跟随父会话；**解析失败不静默回退**（`subagent-selection.ts:100`「解析失败不能落回父模型」）。
- **通知 claim-once**：`task.notified`，同一 task-id 可多轮通知（续接 / parked→resume）。

### 架构裁决

- 子代理没有独立会话：一次运行以「子代理运行消息」（assistant + `message.subagent` 元数据）挂在父会话里，随会话持久化；重启后运行态归为已停止（内存注册表不跨重启，与 B-06 同口径）。
- 子循环事件不经父轮 Channel（父轮早已结束）：`SubagentHub` 经全局事件 `subagent-event` 广播，前端 AppShell 级 `SubagentRunner` 按 sessionId 路由——`started`（建消息 / 续轮重置过程流）、`envelope`（子代理过程流信封，stepId / seq 按轮偏移防撞号）、`settled`（收口 + 防抖汇总续轮）。
- 审批串行化：前端审批槽位每会话单条，并发子代理的审批在 Rust 侧按会话闸门（`confirm_gate`）逐个进入；回包 `agent_confirm(target=agentId)` 路由到当前子循环。
- 续接语义为 ZCode 冷恢复：终态保留完整对话历史（去 System、含工具往返），续接 = 历史 + 新指令重进子循环；执行上下文（权限 / 工作区 / **模型**）取「启动时收敛」的首轮快照，不随父会话漂移。
- 汇总续轮是前端 model-only 轮（`autoContinue: true`）：父轮在跑时后端返回 `ran:false` 不空跑；并发槽位与父轮占用等待同 A-18 口径。
- 专属模型解析在后端轮内现读 kv + providers 表（与 MCP / 联网开关同构），配置改动即时生效；思考档位与模型绑在一条规则里（对齐 ZCode modelSelection），档位失效归一而非报错。
- **主会话「工作中」口径**（用户特殊要求，ZCode 后台子代理派发后父会话回 idle，此处按用户口径偏离）：`deriveSessionStatus` 把 running / parked 子代理消息也算运行中，侧栏呼吸点在子代理运行期间持续。

### 变更

1. **新 `src-tauri/src/agent/subagent.rs`（约 2100 行）**：`SubagentConfig`（kv `fangcun-subagents` v2：开关 + 类型专属模型规则；v1 兼容）；`SubagentProfile`（general-purpose / explore 内建 + 专家按名 / id 映射，未知类型报错列可用清单）；`filter_child_tools`（递归 / 续接 / 计划工具强制剔除 + explore 只读白名单 13 项）；`SubagentHub` 内存注册表（任务 ID `sub-<pid>-<seq>`；每会话运行 4 / 全局 8 上限，终态保留 10/30；claim-once 通知、会话隔离、会话删除 / 退出清理）；`spawn_tool`（参数校验 → profile → 专属模型解析 → 容量 → 后台子循环 + 启动回执「内部元数据 / 防预测声明」）；`send_to_subagent_tool` 三态回执；`suspend_parked` / `resume_from_background`（后台任务终态注入子代理续轮）；`running_lines` / `list` / `stop`；`format_notice`（`<task-notification>` XML：task-id / tool-use-id / status / summary / result / usage，与 B-06 同构）。
2. **`agent/loop.rs`**：`ChildContext`（子代理轮上下文）+ `EventSink::for_subagent`（镜像出口：事件经 hub 全局广播，seq / stepId 按轮偏移 `round*100_000 / round*1_000`）；子代理轮口径收敛（工具面裁剪 / 提示词变体 / 更小步数上限 / 不消费会话通知 / 轮末 parked 判定 / 审批闸门透传 + origin 标注）；`emit_subagent_notice_card`（父时间线结果卡）；通知 drain 与 B-06 后台通知合并注入。
3. **`agent/background.rs`**：任务归属加 `owner_agent_id`（子代理启动的后台命令归子代理所有）+ 每任务 `on_finished` 回调（parked 唤醒）；`task_stop` / abort 获取优先子代理通道。
4. **`agent/prompt.rs`**：父会话 `# 子代理` 段（类型清单带「专属模型 X」标注 + 委派纪律 + 运行中清单）；子代理变体系统提示词（身份段替换 + 启动方消息纪律 + explore 只读纪律，段序对标 ZCode context-builder）。
5. **类型专属模型**：`SubagentConfig.models[typeKey] = {modelId, thinking}`（typeKey：内建类型名 / 专家 id）；`resolve_profile_model`（providers 表解析，供应商 / 模型都需启用且生成类；失败返回工具错误不静默回退；`normalize_thinking` 档位归一）；`build_child_input` 覆盖 provider / model / thinking / 推理映射 / 上下文窗口（None = 跟随会话）；`model_labels_by_name` 供提示词标注。
6. **IPC（`commands.rs` / `lib.rs`）**：`agent_confirm` 增 `target`（子代理路由）；新 `agent_send_to_subagent` / `agent_stop_subagent` / `subagent_list`；`SUBAGENT_EVENT` 全局事件。
7. **前端基础设施**：`lib/subagent-events.ts`（事件解析 + 形状守卫）、`lib/subagent-continuation.ts`（续轮目标解析 / 检索计划 / 槽位判定，供应商停用过滤）+ 两份 Vitest。
8. **`components/workbench/subagent-runner.tsx`（AppShell 级常驻）**：事件路由 → 消息写入 / 过程流（独立于父会话 store）/ 思考条目 / 审批透传（「本轮不再询问」同口径）/ steer 去重 / settled 收口（逐轮报告 + 用量 + 通知 + 防抖汇总续轮 + 等待父轮与槽位）。
9. **消息卡与抽屉**：`components/chat/subagent-message.tsx`（头部徽标：类型 / **模型** / 后台 / 状态 / 耗时 / 用量；过程时间线；逐轮报告 + 追加指令回显；续接输入 + 停止）；`components/chat/subagent-drawer-panel.tsx`（会话级子代理列表 + 详情大视图）；session-drawer 新「子代理」页签。
10. **设置面板**：`components/settings/extension/subagents-panel.tsx` 重做——能力开关 + **类型专属模型**（每个类型：模型下拉「跟随会话 / 各生成模型」+ 思考档位「跟随会话 / 各档位」，换模型失效档位自动归一，v1 数据兼容）+ 运行约定说明。
11. **「工作中」口径**：`lib/store.tsx::deriveSessionStatus` 把 `subagent.status === "running" | "parked"` 也算运行中（侧栏呼吸点持续）。
12. **附带修复**：`resolveTurnTarget`（chat-view）与 `resolveContinuationTarget` 补 `provider.enabled` 过滤（停用供应商整体不可选，两处同口径）；`subagent-continuation.test.ts` 的 `Project.icon` 类型错误（`"folder"` → `"project"`）。

### 验证

- `cargo test --lib`：**338 passed / 4 ignored**（子代理模块 15 项：配置 v1 兼容 / profile 三态解析 / 工具面裁剪 / child input 派生 / 通知格式 / settle claim-once 排序 / parked / steer 三态 / **专属模型 4 项**——无规则跟随会话、解析与档位归一、规则档位合法与父档位回退、override 覆盖字段）；`cargo check` 0 警告；`rustfmt` 通过。
- `npm test`：**15 files / 145 passed**（subagent-events 7 项含 modelLabel、subagent-continuation 6 项含供应商停用过滤）；`npm run typecheck`（tsc -b）/ `npm run lint`（0/0）/ `npm run build` 通过。

### 待办（下轮）

- GUI 验收（见 todo B-07）：并行调研 A/B 两库 → 两个子代理并发、父会话收到两份汇总；停止 / 续接 / parked / 审批透传 / 专属模型生效 / 等待期间侧栏呼吸点持续。
- 下一项：按需（B-08 / B-09 / B-14 / B-15 / B-17 / B-19 / B-20 / B-23 / B-27、A-14 等）。

## 2026-12-22 · 第五十一轮：浏览器面板真实化（B-26，2026-12-22 含 GUI 验收）

**目标**：浏览器面板不再只是「用户能看的 iframe」——模型可调用 `browser_snapshot` 打开指定网页，读取面板载入后的真实截图内容并回答 / 总结；满足「打开 example.com 并总结页面内容」。

### ZCode 依据

- Browser Use 是原生 BrowserView + CDP 控制；默认 DOM 快照，需要布局 / 图像判断时截图给模型。
- 方寸阁按 todo 轻量路线裁剪：不做点击 / 登录 / DOM 操作，只做「导航 + 截图 + VLM 文本」；主 WebView2 的合成截图已包含跨域 iframe 内容。

### 架构裁决

- 展示仍由现有沙箱 iframe 承担；不引入 Tauri `unstable` 子 WebView / 不做代理，避免推翻窗口架构。
- 模型导航经 Tauri 事件 `browser-navigate`（带 sessionId / requestId）→ 前端打开或聚焦浏览器页签 → iframe 加载后 `browser_panel_ready` 回传 CSS 像素几何 → Rust 用 CDP `Page.captureScreenshot` 的 `clip` 只截 iframe 区域 → A-02 `vision_transcribe` → 文本作为工具结果。截图不落盘、不直接进主模型上下文。
- 安全边界：复用 `web_fetch` 的公网 URL 守卫（http/https 升级、拒绝 localhost / 私网 / 凭据）；域名权限规则独立于 web_fetch；页面内容按不可信数据处理；计划模式放行（只读），中风险仍走审批矩阵。
- X-Frame-Options / CSP `frame-ancestors` 站点无法绕过：面板空白，VLM 明确说明并提示改用 `web_fetch`；原生多 webview 仍作为后续项。

### 变更

1. **新 `src-tauri/src/browser.rs`**：`BrowserBridge`（`OnceLock<AppHandle>` + requestId → oneshot waiter + 单调序号）；`browser_panel_ready` IPC；`browser-navigate` 事件；等待前端几何 15s（用户停止本轮可经 cancel/notify 立即中断）；`Clip` 偏移主页面滚动、按 viewport 钳制、最小 64×64；Windows 下 `with_webview` → `PlatformWebview::controller().CoreWebView2()` → `CallDevToolsProtocolMethod("Page.captureScreenshot", ...)`，异步 handler 经 oneshot 回传，不在 UI 线程阻塞；PNG ≤8 MiB。
2. **VLM 与工具**：视觉只认当前会话模型（`kb::session_vision_plan`：VLM / 声明 `image` 输入才算视觉模型），不回退「文档模型」；浏览器专用 prompt（中文、只依据截图、空白 / 禁止内嵌提示、不可信内容防护）；`browser_snapshot {url, question?}` 与 web_fetch 共用联网总开关，Risk::Medium + Serial，步骤卡「浏览网页 …」；执行入口再次校验联网开关与 URL；结果载荷带实际使用的视觉供应商 / 模型。
3. **权限**：`permissions.rs` 新增 `TOOL_BROWSER = "browser_snapshot"`，候选规则 `domain:<host>`、label「浏览「host」」，与 web_fetch 规则分开授权。
4. **计划模式 / 提示词**：`plan_mode_allowed` 与只读清单加入 `browser_snapshot`；联网环境说明补充「需要看实际渲染 / 截图内容时用 browser_snapshot，禁止内嵌改用 web_fetch」。
5. **前端**：`ChatView` 监听 `browser-navigate`（按 sessionId 过滤），复用 `openDrawerTool("browser")` 并递增 `browserNav.seq`；`SessionDrawer` / `BrowserPanel` 以 `initialUrl + requestId` 初始化，`onLoad` 后约 500ms 量 `getBoundingClientRect` 并回传（矩形过小重试、onLoad 不触发 6s 兜底、手动改地址后不回报）；顺手接通已展示的 `Ctrl+T` 浏览器页签快捷键。
6. **文档**：todo B-26 动作 / 现状；architecture 新增 §6.17 与 §8 限制；同步移除用户明确不做的后置条目（编号不复用）。
7. **验收反馈修复（视觉转写 400）**：新增 `net::vision_capable` / `is_unsupported_vision_error`；`vision_transcribe` 的 400 错误带「供应商 · 模型」与可操作提示。另修正同步模型 / 旧数据归一：VLM 输入类型必含 `image`（原逻辑把同步来的 VLM 一律落成 `["text"]`）。
8. **验收反馈修订（会话视觉口径 + 附件门槛 + 链接 / 图片预览）**：
   - 聊天侧视觉（`browser_snapshot` 截图识别、`read_file` 读图）**只用当前会话模型**，不再回退文档 VLM / OCR（`resolve_vision_candidates` 删除，改为 `kb::session_vision_plan`）；会话模型是文本模型时：`browser_snapshot` 仍打开浏览器面板（事件不带 `requestId`，不截图），正文改走 `web::fetch_tool`（同一 SSRF 守卫），结果首行标注「非视觉模式」并要求模型明确告知用户；`read_file` 读图直接返回「当前会话模型「X」是文本模型」的可操作错误。工具描述 / 提示词同步该口径。
   - 文本模型下的附件门槛：Composer 添加附件时拒收图片 / PDF（`lib/attach-policy.ts`，toast 指出模型名与切换入口），`pick_attachments(vision)` 对话框不再提供图片过滤器；发送前再拦一次（添加后切模型 / 队列 / 历史回填），同步返回保留输入；后端 `attach::resolve_for_turn(refs, vision)` 在文本模型下把图片 / PDF 附件渲染为「无法处理」说明块（不让模型去 read_file）。模型选择器给支持图片输入的模型加「视觉」徽章。
   - 会话内外链点击在内置浏览器打开：`MdLite` 新增 `linkHost`（`openUrl` / `openAttachment` / `resolveImage`）经 context 下发；`InlineLink` 的 http(s) 外链走 `ChatView.openLinkInBrowser`（与模型导航共用 `navigateBrowser`），`attach:<id>` 引用走附件预览；无宿主（知识库预览等）保持新窗口。
   - 侧边栏图片预览补齐：过程步骤 `file_read` 的路径 chip 若是附件库相对路径（`att-…/name.png`）改走 `openAttachmentPreview`（原先按工作区路径解析必报「文件不存在」）；正文 `![alt](本地路径)` 经 `resolveImage` 解析为 data URL 内联显示（工作区文件 / 附件），点击在侧边栏放大；`ImagePanel` 支持「适应窗口 / 1:1」切换，图片页签头部改为「保存原图」（原「下载」会把空正文存成 .png）。

### 验证

- `cargo test --lib`：**322 passed / 4 ignored**（新增：clip 偏移 / 钳制 / 非法几何、waiter 单次完成、prompt 防注入、截图 JSON 解析、视觉能力 / 400 特征、会话视觉模型判定、非视觉降级文案、导航事件省略 requestId、文本模型附件块）。
- `cargo check --lib`：0 警告；`rustfmt --edition 2021 --check src/browser.rs` 通过。
- `npm test`：**13 files / 132 passed**（新增 inputTypes 归一 3 项、附件视觉门槛 4 项）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` 通过（chunk 体积警告为既有构建提示）。
- 顺带修正两处既有问题：`typecheck` 脚本原为 `tsc --noEmit`（根 tsconfig 是 `files: []` 的 solution 配置，实际不检查任何源码），改为 `tsc -b` 与 build 同口径；该检查随即暴露 `defaultInputTypes` 里数组字面量被拓宽为 `string[]`（`tsc -b` 下报 TS2322），补显式 `ModelInputType[]` 标注。

### GUI 验收（2026-12-22 用户实测通过）

- [x] 在聊天中选择支持视觉的模型（模型列表带「视觉」徽章，如 Qwen3-VL），会话内「用浏览器面板打开 example.com 并总结页面内容」→ 面板自动打开并显示页面，时间线出现「浏览网页 example.com」，工具返回真实摘要。
- [x] 切到文本模型（无「视觉」徽章）再发同一句 → 面板仍打开页面，工具结果标注「非视觉模式」并给出网页抓取正文，模型明确告知当前模型不支持视觉；读取聊天附件图片（`read_file`）返回「当前会话模型「X」是文本模型」。
- [x] 文本模型下拖入 / 选择图片或 PDF → toast 拒收并指出模型名，其余 Office / 纯文本附件照常添加；附件添加后再切到文本模型发送 → 输入保留并提示；文件对话框不再出现「图片」过滤器。
- [x] 回复里的 http(s) 链接点击 → 右侧浏览器页签打开该地址；`[文件.png](相对路径)` / `![图](相对路径)` → 侧边栏图片预览（可切换 1:1、可保存原图）；过程里「读取 xxx.png」步骤的路径 chip 点击 → 显示图片而非「文件不存在」。
- [x] XFO 站点（如 github.com）→ 面板空白，工具明确提示改用 web_fetch，不崩溃。
- [x] 手动地址栏 / 前进后退 / 刷新 / 外链、Ctrl+T、切换会话与页签正常；关闭联网 / 窗口最小化时给出明确错误。

### 待办（下轮）

- 下一项：按需（其余 P3：B-07 / B-08 / B-09 / B-14 / B-15 / B-17 / B-19 / B-20 / B-23 / B-27、A-14 等）。

## 2026-12-22 · 第五十轮：后台命令 + 后台任务（B-06，2026-12-22 含 GUI 验收）

**目标**：`run_command` 不再只能同步阻塞（默认 120s / 上限 600s）——支持显式后台启动 dev server / watch / 长构建，进程跨轮存活；模型可用 `task_output` 读输出（支持等待）、`task_stop` 结束进程树；任务结束时在下一轮注入终态通知。

### ZCode 依据

- `Bash run_in_background`：显式后台请求变无超时，进程跨 turn 存活，返回任务 ID / 状态；方寸阁不做「前台超时自动转后台」。
- `TaskOutput`：`{task_id, block=true, timeout=30000(≤600000)}`，返回 `success / not_ready / timeout` + 状态 + 输出；终态读取 claim，抑制随后的完成通知。
- `TaskStop`：按任务 ID 停止，local Bash 真正结束进程树（Windows `taskkill /T /F`；POSIX 进程组）。
- `BackgroundTaskTracker` / `RuntimeTaskRegistry`：内存注册表、状态归一、终态通知入队；通知以 model-only synthetic user 消息注入，外包 `[SYSTEM NOTIFICATION - NOT USER INPUT]`。
- **适配**：ZCode 当前 HEAD 主会话已不注册 `TaskOutput`（改用输出文件 + 完成通知）；方寸阁按 todo 口径保留 `task_output`（block 等待），沿用其 block/timeout、状态、claim 与通知包装语义；输出不做文件持久化，改为每任务 256 KiB 环形缓冲。

### 架构裁决

- 后台任务注册表挂在 `AppState`（`Arc<BackgroundHub>`），与进程同生命周期；不读库、不新增 IPC、不跨重启恢复（ZCode 同为内存表）。
- 任务 / 输出只在应用进程内有效；应用退出（`RunEvent::Exit` + `Drop` 兜底）与会话删除时同步结束进程树；关窗隐藏到托盘不触发 Exit，后台任务继续运行。
- 终态通知是 model-only user 消息，仅在下一轮首个模型步前注入一次；系统提示词轮首列出本会话运行中任务（ID / 命令 / 已运行时长），保证跨轮仍能找到任务。
- 安全边界：后台不降低命令风险（危险命令仍按审批矩阵逐次询问）；`task_output` / `task_stop` 只能访问当前会话的任务；`task_output` 是只读（计划模式放行），`task_stop` 终止进程属副作用（计划模式拒绝）。

### 变更

1. **新 `src-tauri/src/agent/background.rs`**：`BackgroundHub` 内存注册表（任务 ID `bg-<pid>-<seq>`，状态 running / completed / failed / cancelled）；每任务 `Mutex<TaskState>` + 取消 `AtomicBool` / `Notify`；`OutputRing` 256 KiB 尾部环形缓冲（按 UTF-8 字符边界裁剪，记录累计 / 丢弃字节）；`start` 同步 spawn（启动失败即工具错误）、`read`（block/timeout + 用户中断感知）、`stop`（最多等 6s 收尾）、`take_notices`、`running_lines`、`shutdown_session / shutdown_all`；上限：每会话运行中 4 / 全局 8，终态每会话 10 / 全局 50（有未领取通知的不裁剪）；会话归属校验。
2. **`command.rs` 拆分复用**：`spawn_streaming`（同步返回 pid，Unix 后台可独立进程组）+ `drive_streaming`（保留 stdout/stderr 并发读取、增量 UTF-8、有状态 ANSI、取消 / 超时 select、kill tree、5s 读端收尾）+ `ChunkHandler` 回调；`run_streaming` 保持原 API（mpsc 包装），终端与现有测试零改动；新增 `kill_tree_sync` 供应用退出兜底；前台 `run` / `run_streaming` 超时语义不变。
3. **工具面**：`run_command` schema 增加 `run_in_background`（后台时 `timeout_ms` 不生效），描述补充 dev server / watch 用法；新增 `task_output { task_id, block=true, timeout_ms=30000(≤600000) }` 与 `task_stop { task_id }`（仅 `has_workspace` 时暴露）；`describe` 后台命令标题「后台执行命令」+ `background:true`（风险不变、Serial），`task_output / task_stop` 新 kind `background`、低风险、Parallel；`execute` 后台分支返回任务 ID / cwd / 使用提示，`task_output` 等待期间从 `state.agents` 取本轮 cancel/notify，用户停止时立即中断。
4. **终态通知**：任务结束生成 `<task-notification>`（状态 / 退出码 / 摘要 / 错误 / 输出提示）；`task_output` 读到终态或 `task_stop` 主动停止会 claim；`loop.rs` 在下一轮首个模型步前 drain 并压入一条 `ModelMessage::User`，前缀 `[SYSTEM NOTIFICATION - NOT USER INPUT]` + 「同一轮仍有真实用户消息」声明；多通知合并。
5. **提示词**：`PromptContext.background_tasks`（运行中任务预格式化行）；`# 后台任务` 段；`# 工作方式` 增加后台命令纪律（长任务用后台、持续服务用 `block=false`、结束用 `task_stop`）；计划模式只读清单加入 `task_output`；`plan_mode_allowed` 同步（`task_stop` 拒绝）。
6. **审批卡**：后台命令的审批详情增加「后台运行：是（进程不随本轮结束停止；任务结束后会在下一轮通知，可用 task_stop 停止）」。
7. **前端**：`StepKind` 新增 `background` + `STEP_KIND_LABEL` / `KIND_ICON`；`StepPayload` 增加 `background / taskId / taskStatus / outputBytes / droppedBytes / retrieval`；`process-timeline.tsx` 新增后台任务卡（状态徽标 / 输出尾部 / 输出字节 / 退出码），命令卡后台启动显示「后台」徽标。
8. **生命周期**：`AppState` 新增 `background: Arc<BackgroundHub>`；`lib.rs` 改为 `build` + `App::run`，`RunEvent::Exit` 调用 `shutdown_all`；`db_delete_session` 先 `shutdown_session`；`Drop for BackgroundHub` 兜底。
9. **文档**：todo B-06 动作 / 自动化验收勾选与 GUI 待实测；§0 阶段 4 更新；architecture 新增 §6.16、§6.9 交叉引用与 §8 限制。

### 验证

- `cargo test --lib`：**313 passed / 4 ignored**（新增 12 项：环形缓冲尾部 / UTF-8 边界 / 通知包装 / 输出截断标注 / 时长格式 / 命令预览 / 真实进程 echo 读取 + claim / 通知只取一次 / stop 取消 / 会话隔离 / 运行中列表 / 提示词后台段）。
- `cargo check --lib`：0 警告；`rustfmt --edition 2021 --check src/agent/background.rs` 通过。
- `npm test`：**11 files / 125 passed**（无前端纯函数改动，既有全绿）。
- `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。

### GUI 验收（2026-12-22 用户实测通过）

- [x] 后台启动 `npm run dev`（或 `python -m http.server 8123`）：本轮立即结束；时间线出现「后台执行命令」+ 任务 ID；下一轮进程仍存活。
- [x] 继续对话 / 新开一轮：系统提示词列出运行中任务；`task_output(block=false)` 读到真实日志；`task_output(block=true)` 等待 / 超时行为正确。
- [x] `task_stop`：进程树结束、端口释放；`task_output` 显示已停止。
- [x] 快速后台命令（如 `echo`）：下一轮收到 `<task-notification>`；如果本轮读过输出则不重复通知。
- [x] 回归：前台 `run_command` / 审批卡 / 危险命令 / 计划模式（`task_output` 可用、`task_stop` 被拒）/ 无项目 scratch / 定时任务会话。
- [x] 退出应用或删除会话时后台进程树被结束；应用重启后不显示旧后台任务。

### 待办（下轮）

- B-06 已收口（2026-12-22）。
- 下一项：按需（其余 P3：B-07 / B-08 / B-09 / B-14 / B-15 / B-17 / B-19 / B-20 / B-23 / B-27、A-14 等）。

## 2026-12-22 · 第四十九轮：定时任务（B-24，含可视化排程修订，2026-12-22 含 GUI 验收）

**目标**：个人工作台支持「每天 09:00 自动总结项目进展」类场景——设置页用可视化频率创建任务（支持仅一次），到点自动开新会话执行；运行历史可回查并跳转会话；错过的触发明确跳过不补跑；停用即时生效。普通用户不需要手写 cron。

### ZCode 依据

- `packages/desktop/src/scheduler/index.ts`：main 常驻 scheduler 每 20s 轮询，5 分钟 misfire 宽限（超时记 skipped，不补跑），single-flight 认领。
- `packages/desktop/src/automationService/*`：任务定义（cronExpr / prompt / 模型）+ 运行台账（独立 `automation_runs` 存 sessionId）；全局 20 条上限；croner 5 段本地时区。
- `packages/desktop/src/host/index.ts`：scheduler 不直接跑模型，而是走正常会话创建 + sendPrompt；因此运行结果天然是普通会话。

### 架构裁决

方寸阁的会话 / 消息唯一权威是前端 store（`db_save_sessions` 差异镜像，缺失消息会被删除）；Rust 后台造会话会与镜像、审批、通知链路冲突。因此：**调度与执行在渲染层**，Rust 只新增 `automation_tick.rs` 每 20s 发 `automation-tick`，作为 WebView 隐藏 / 最小化时 timer 被节流的保险（不读库、不加锁、不持状态）。定义与历史存 kv `fangcun-automations` v1，模块级单源 store 让设置页与调度器共享同一份真值（避免双副本导致停用不生效）。

### 变更

1. **依赖**：`apps/desktop` 新增 `croner ^11.2.0`（5 段本地时区解析）。
2. **新 `src/lib/automation.ts`**（纯函数）：`Automation` / `AutomationRun` / 状态与触发枚举；kv v1 容错解析（单条坏数据跳过、孤儿运行丢弃）；`AUTOMATION_MAX=20` / `RUN_HISTORY_MAX=200` / `MISSED_GRACE_MS=5min` / `RUN_WAIT_MAX_MS=10min`；`validateCronExpr`（严格 5 段 + croner 校验）、`nextRunAt`（严格下一次，整点不重复）、`classifyDue`（未来 none / 宽限内 fire / 超时 missed）、`hasActiveRun`（single-flight）、`pruneRuns`；`resolveAutomationModel`（只认启用供应商下的启用生成模型，不静默回退）、`automationSessionTitle`（名称 ≤9 字 + 本地时间，保住 createSession 24 字截断内的时间戳）。
3. **新 `src/lib/automation-store.ts`**：`useSyncExternalStore` 单源；幂等 hydrate，kv 读取 / JSON 失败标记 `loadFailed` 并禁止回写（A-25 空覆盖纪律）；启动把上次进程遗留的 pending / running 修复为 skipped「应用退出中断，未执行」；`create/update/delete/setEnabled/addRun/updateRun/setAutomationNextRunAt`，250ms debounce 写 kv；停用时把尚未开始的定时运行记 skipped「已停用，本次运行取消」。
4. **新 `src-tauri/src/automation_tick.rs`**：`tauri::async_runtime::spawn` + `tokio::time::interval(20s)`（`MissedTickBehavior::Skip`）发 `automation-tick`；`lib.rs` 在 setup 启动。无 DB / capability 改动。
5. **新 `src/lib/session-abort.ts`**：把 `chat-view.tsx` 的模块级 `abortControllers` 迁出并导出，ChatView 改为 import——定时任务会话在侧栏点开后可经既有停止按钮中断。
6. **新 `src/components/workbench/automation-runner.tsx`**（AppShell 挂载）：监听 Rust tick + 60s 兜底；hydrate 后与每次 tick 同步评估到期任务——错过 >5min 记 skipped 并推进下次时间；同任务已有 pending / running 记 skipped；到期先生成 pending 运行并**先推进 nextRunAt** 再入队；串行队列执行，全局生成数 ≥3 时每 5s 重试、超 10min 记 skipped（不绕过 A-18）。执行链路：解析模型 / 项目（缺失即失败并写明原因，不建空会话）→ `createSession({select:false,titleSource:"custom",config:{modelId,thinking:"",mode:"confirm",plan:false}})` → 追加 user + assistant 消息 → 共享 abort 表 + `startGeneratingSession` + `startProcess` → `runAgentFlow`（`buildTurns([], prompt, [])`、项目知识库 auto 检索、已启用技能、`requestConfirm` 一律 skipped、流式正文 / 思考 / 过程事件）→ 轮末 `snapshot` 持久化过程 + stats + `session.end` → `stopGeneratingSession` + 运行记录 completed/failed/interrupted/skipped → 通知。
7. **无人值守审批**（用户未选，取推荐默认）：固定 confirm 档，`requestConfirm` 一律 skipped——低风险工具与 B-13 项目「始终允许」规则由后端正常放行；写文件 / 命令 / 抓取等需审批操作本轮被拒绝并告知模型，绝不阻塞等待；允许无项目任务（A-26 scratch）。
8. **手动运行**：设置页「立即运行」不受 enabled 限制（ZCode 同口径），周期任务不推进 nextRunAt；同任务已有活动运行时返回 duplicate，面板提示等待。
9. **新 `src/components/settings/automation/automations-panel.tsx`**（初版，随后由「验收前修订」替换为可视化排程）+ 设置页分组「自动化 → 定时任务」：列表卡片（计划预设 / cron / 下次运行 / 项目 / 模型 / 最近运行 / 启停）；新建编辑 Dialog（名称、提示词、预设 + 5 段 cron + 下次运行预览与校验、项目含「无项目」、ModelSelect LLM/VLM、启用）；运行记录 Dialog（状态 / 触发 / 时间 / 耗时 / 错误 / 打开会话，会话已删则禁用）；删除 ConfirmDialog；顶部说明应用需保持运行 + 5 分钟错过跳过 + 3 并发排队。
10. **`src/lib/store.tsx`**：`SettingsSectionId` 增 `automations`；`createSession` 增 `select?: boolean` / `titleSource?: "first_input"|"custom"` / `config?: {modelId,thinking,mode,plan}`（缺省保持 composer 快照与原行为）。
11. **通知**：`notification-copy.ts` / `notifications.ts` 的轮次终态增 `scheduled?: boolean` →「定时任务已完成 / 定时任务出错」，dedupeId 仍用 assistantId，点击仍走 B-22 `notification-click` 定位会话。
12. **文档**：todo B-24 动作 / 自动化验收勾选、§0 阶段 4 更新；architecture 新增 §6.15、顶部摘要与 §8 限制同步。

### 验收前修订（可视化排程 / 仅一次 / 间隔）

**背景**：初版把 5 段 cron 直接暴露给普通用户，不符合 ZCode 的定时任务 UX；同时缺少「到指定日期时间只执行一次」。用户决策（2026-12-22）：① 一次性任务点「立即运行」消耗唯一机会并关闭（点击前确认）；② 保留「自定义 cron」但默认隐藏；③ 增加可视化「每 N 分钟 / 小时 / 天」间隔，按锚点计算避免整点对齐漂移。

1. **新 `src/lib/automation-schedule.ts`**（纯函数）：`AutomationSchedule` 判别联合 `once / visual / cron`；`AutomationVisualRule` 覆盖 hourly / daily / weekdays / weekly（0=周日多选）/ monthly（1–31 单日）/ everyMinutes / everyHours / everyDays；`nextScheduleRunAt`（once 未来、固定频率编译 croner、间隔从 `anchorAt` 真步进而非 `*/N`、严格晚于当前）；`scheduleToCron` / `scheduleFromCron`（v1 常见 cron 迁移，复杂表达式保留高级 cron）；`describeSchedule` 中文摘要；`validateSchedule` / `validateScheduleForForm`；`scheduleKey` / `sameIntervalConfig` / `normalizeScheduleAnchor`（新建或改间隔配置重置锚点，只改提示词 / 模型保留节奏）。19 项单测。
2. **`src/lib/automation.ts`**：`Automation.cron` 替换为 `schedule`，新增一次性 `finishedAt?`；kv 版本升到 2，装载接受 v1（`{cron}` 经 `scheduleFromCron` 迁移并保留 `nextRunAt` / runs）与 v2（坏 schedule 单条跳过）；一次性任务带 `finishedAt` 时强制停用；默认计划每天 09:00。
3. **`src/lib/automation-store.ts`**：CRUD 改为 `schedule`，用 `scheduleKey` 判断变化、`nextScheduleRunAt` 重算下次；新 `finishOneTimeAutomation`（`enabled=false` / `nextRunAt=null` / `finishedAt=now`，不自动删除、不改 `updatedAt`）；启用守卫拒绝已完成或时间已过的一次性任务；hydrate 修复「已认领但进程在开跑前退出」的一次性任务。
4. **`src/components/workbench/automation-runner.tsx`**：到期评估改用 `nextScheduleRunAt`；一次性 fire 先置 `nextRunAt=null` 入队，拿到并发槽、进入执行前终结（派发成功即结束，后续预检失败也不重触发）；missed / 同任务重叠 / 等待槽位超时记 skipped 并终结；`runNow` 对未结束的一次性任务先终结再入队手动运行（严格消耗），新增 `"finished"` 结果。
5. **新 `src/components/settings/automation/schedule-editor.tsx`**：频率下拉（仅一次 / 每小时 / 每天 / 工作日 / 每周 / 每月 / 自定义间隔 / 自定义 cron 高级）；参考 ZCode 两列滚动 `TimeOfDayPicker`、多选 `WeekdayPicker`（不可清空最后一天）、每月 1–31 单选；仅一次用原生日期 + 时间（默认明天 09:00，启用时必须未来）；间隔 `每 [1–200] [分钟/小时/天]`，小时选第 M 分、天选时间；cron 输入只在选择高级后出现；底部统一摘要 + 下次运行 + 内联校验。
6. **`src/components/settings/automation/automations-panel.tsx`**：列表改用 `describeSchedule`，可视化计划不再显示原始 cron（仅自定义计划附表达式）；一次性状态显示已触发 / 已执行 / 已错过 / 已结束，结束后禁用开关与「立即运行」；一次性「立即运行」增加消耗确认；编辑已完成任务改到未来时间可清除 `finishedAt` 并重新启用；新建默认计划每天 09:00。
7. **测试 / 文档**：`automation.test.ts` 更新 v1→v2 迁移、v2 坏 schedule、版本 3 回默认、finishedAt 强制停用；新增 `automation-schedule.test.ts` 19 项（once / 固定频率 / 周日 / 短月 / 间隔锚点 / cron 编译反解析 / describe / validate / key / 锚点归一化）；同步 todo / changelog / architecture。
8. **弹层 / 弹窗高度修复**（验收反馈）：`PopoverSelect` 统一限制 `max-height: min(20rem, var(--radix-popover-content-available-height, 70dvh))` 并保留内滚，选项较多时不再顶出窗口；`DialogContent` 全局最大高度从 `100dvh-48px` 收紧为 `100dvh-6rem`，上下各留 3rem 以避开 2.25rem 自绘标题栏，高弹窗（定时任务编辑）不再被标题栏裁切，内容仍由 `DialogBody` 内滚。
9. **推理强度选择**（验收反馈）：`Automation` 新增 `thinking`（v2 字段向后兼容，旧数据缺省空串）；模型配置有 `reasoningLevels` 时，编辑弹窗在模型下方显示「推理强度」下拉（自动 + 各档位，默认自动，换模型自动归一到合法档）；执行前 `resolveAutomationThinking` 归一化——合法档位原样使用，`auto` / 空串 / 换模型后的失效值按任务提示词复杂度自动选档，并同时写入后台会话 `config.thinking` 与 `runAgentFlow`，修复部分需要 `reasoning_effort` / `thinking` 参数的模型因空档位返回 400；列表模型行显示「推理 自动 / 高」等档位。

### 验证

- `cargo check` ✅ 0 警告；`cargo test --lib`：**301 passed / 4 ignored**（tick 为纯事件循环，无新增 Rust 单测）；`rustfmt --edition 2021 --check src/automation_tick.rs` 通过。
- `npm test`：**11 files / 125 passed**（新增 `automation-schedule.test.ts` 19 项；`automation.test.ts` 20 项，覆盖 v1→v2 迁移 / v2 坏计划 / finishedAt 强制停用 / 推理档位归一化；其余既有测试全绿）。
- `npm run typecheck` / `npm run lint`（0 / 0）/ `npm run build`（真实 `tsc -b`）✅。

### GUI 验收（2026-12-22 用户实测通过）

- [x] 可视化排程：新建「每天 09:00」「工作日 17:30」「每周一、三 09:00」「每月 15 日」→ 列表中文摘要与下次运行正确，界面无 cron 输入；每周多选不可清空最后一天。
- [x] 高级 cron：默认不可见，选择后才出现输入框；v1 的每日 / 工作日任务迁移为可视化，特殊表达式保持自定义。
- [x] 推理强度：选择带 `reasoningLevels` 的模型后出现「推理强度」下拉（自动 + 档位），默认自动；选择具体档位执行不再报 400；换模型后失效档位回到自动；旧任务缺字段时按提示词自动解析。
- [x] 弹层 / 弹窗：频率下拉选项过多时在窗口内滚动；定时任务编辑弹窗顶部不被标题栏裁切，内容区滚动、底部按钮固定。
- [x] 仅一次：新建明天 09:00 → 到点只执行一次，任务显示已执行 / 已结束且开关关闭，次日不再触发；错过 >5 分钟 → 历史 skipped、任务已结束；≤5 分钟重启仍执行一次。
- [x] 仅一次「立即运行」：确认后消耗并关闭，原定时间不再触发；已完成任务不能再次立即运行；编辑到未来时间后可重新启用。
- [x] 自定义间隔：每 1 分钟快速验证；每 2 小时第 30 分、每 2 天 09:00 的下次运行正确；只改提示词不改变节奏，改间隔后锚点重置。
- [x] 周期任务回归：每日 09:00「立即运行」→ 侧栏出现新会话、不切当前视图；流式完成后正文 / 过程 / 统计正常；运行记录 completed 且「打开会话」可跳转；托盘隐藏时弹「定时任务已完成」并可点击定位。
- [x] 触发边界回归：停用后不再触发；运行中再次到期记 skipped「上一次运行尚未结束」；退出应用 >6 分钟重启 → 该次触发记 skipped「已错过」，≤5 分钟仍执行一次。
- [x] 无人值守审批回归：提示词要求执行命令 / 写文件 → 需审批操作被跳过并告知模型；给项目加「始终允许」规则后可执行；无项目任务走 scratch；模型 / 项目被停用、删除 → 历史给明确失败原因；3 个会话生成中触发 → 等待槽位后执行；托盘退出 / 新建任务回归。

### 待办（下轮）

- B-24 已收口（2026-12-22）。
- 下一项：B-06 后台命令 + 后台任务。

## 2026-12-22 · 第四十八轮：系统通知（B-22，2026-12-22 含 GUI 验收）

**目标**：托盘化后长任务在后台继续运行，用户需要在不盯着窗口时知道「任务完成 / 出错 / 有审批在等」；通知点击回到归属会话，设置页可整体关闭。

### ZCode 依据

- `packages/desktop/src/main/desktopNotifications.ts`：renderer 只生成文案（main 无语言上下文，空标题 / 正文直接拒绝），main 收口「任意窗口聚焦不弹」「3 秒去重（审批用 requestId）」并在点击时 restore → show → focus 后把 taskId 回传 renderer。
- `packages/ui/src/hooks/useTaskNotifications.ts` + `lib/taskNotificationOrchestrator.ts`：会话终态边沿（completed / failed）与 pending interaction 新增才通知；文案「任务已完成 / 任务出错 / 需要你的确认 / 计划等待确认 / 需要你的回复」；点击只激活对应任务，不代审批、不滚动。
- 方寸阁为 Tauri 2：`tauri-plugin-notification` 桌面端 action 上报自 2.6.0 起（`Notification::on_action`，Windows/macOS 经 `wait_for_response`）；Rust 侧从通知 `extra.taskId` 精确关联会话。插件桌面端不消费 `silent`，因此不做声音开关，统一系统默认提示音（ZCode 的静音 + 应用内 mp3 需应用内音频，留待独立评估）。

### 变更

1. **`src-tauri/Cargo.toml`**：新增 `tauri-plugin-notification = "2.6"`（实解 2.8.1 / notify-rust 4.19）。
2. **新 `src-tauri/src/notifications.rs`**：`TaskNotificationPayload`（taskId / status / dedupeId / title / body，camelCase）与 `NotificationStatus`（completed / failed / permission_request / elicitation_request）；`NotificationState` 以 3 秒窗口去重（键 `${status}:${dedupeId ?? taskId}`，过期键顺带清理）；`show_task_notification` IPC 先拒绝空文案、再按主窗口 `is_focused()` 抑制，最后经插件展示并携带 `extra.taskId`；`install` 注册 `on_action`（仅 `tap`），点击时 `shell::reveal_main_window` 后 `emit("notification-click", taskId)`；3 项单测（去重窗口 / 过期放行 / wire 形状与 dedupe 键）。
3. **`src-tauri/src/lib.rs`**：注册 notification 插件、通知去重状态与命令；setup 中安装点击回调（失败仅记录日志）。
4. **新 `src/lib/notification-copy.ts`**（纯函数）：kv `fangcun-notifications` v1 `{enabled}` 解析（默认开启、坏值 / 版本不符回默认）；轮次终态文案（含「排队任务已完成 / 出错」与无标题回退）与审批文案（change 取 detail 首行、plan 固定说明、question 首题）；标题 ≤64 / 正文 ≤200 字符裁切。
5. **新 `src/lib/notifications.ts`**：读 kv 偏好后 fire-and-forget 调 `show_task_notification`，失败静默，不打断轮次收口 / 审批流程。
6. **触发点**：`chat-view.tsx` `runTurn` 增加 `origin` 参数（队列提升传 `queue`），finally 在非中断 / 非计划被拒时发终态通知（dedupeId 用 assistantId）；`process-flow/store.tsx` `requestSessionConfirm` 发审批等待通知（dedupeId 用 stepId）。
7. **导航与设置**：`workbench.tsx` 监听 `notification-click` → 关闭设置覆盖层与关闭确认框 + `selectSession(taskId)`；设置 → 常规新增「通知」分组单开关（`useLocalStateWith` 持久化，关闭后不再发 IPC）。
8. **文档**：todo B-22 动作 / 自动化验收勾选、§0 阶段 4 更新；architecture 新增 §6.14，顶部摘要与 §8 限制同步。

### 验证

- `cargo test --lib`：**301 passed / 4 ignored**（新增 notifications 3 项）；`cargo check` 0 警告。
- `npm test`：**9 files / 85 passed**（新增 notification-copy 11 项）；`npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。
- GUI 验收（2026-12-22 用户实测通过）：托盘隐藏后轮次完成 / 出错弹通知，点击唤起窗口并定位归属会话；审批等待通知点击后审批卡可见；队列出队轮次弹「排队任务已完成」；窗口聚焦时无通知；关闭设置开关后不再弹；托盘退出 / 新建任务无回归。

### 待办（下轮）

- 下一项：B-24 定时任务（automations）。

## 2026-12-22 · 第四十七轮：关闭三态 + 确认弹窗（B-21 交互修订，2026-12-22 含 GUI 验收）

**目标**：关闭窗口不再只有「隐藏 / 退出」二态——默认每次询问，弹窗选择隐藏到托盘或退出应用，可勾选记住；设置 → 常规 → 窗口改为三选一。

### 用户决策（2026-12-22 验收后反馈）

- 三态：**每次询问（默认）/ 隐藏到托盘 / 退出应用**；「每次询问」弹确认框，按钮「取消 / 退出应用 / 隐藏到托盘」，可勾选「记住我的选择」。
- 设置三选一即时生效；「记住」后写入对应三态值，下次不再询问。
- 旧 bool 设置迁移：缺省→每次询问、`true`→隐藏到托盘、`false`→退出应用。

### 变更

1. **`src-tauri/src/shell.rs`**：`CloseBehavior { Ask, Hide, Exit }` / `CloseChoice { Hide, Exit }` / `CloseDecision { Exit, Hide, Prompt }`；新 kv `fangcun-close-behavior`（JSON 字符串），回退旧 `fangcun-close-to-tray` 裸 bool（兼容 `"true"` / `"false"` 字符串）；`decide_close` 在强制退出 / 托盘不可用 / 前端监听未就绪时一律放行退出；`handle_close_requested` 统一处理放行 / 隐藏 / 发 `close-requested`；新命令 `close_behavior_state` / `set_close_behavior` / `shell_frontend_ready` / `resolve_close_request`（记住时落库并发 `close-behavior-changed`，隐藏/退出前校验托盘）；5 项单测覆盖解析迁移、决策矩阵、旧键优先、序列化、菜单 id。
2. **`src-tauri/src/lib.rs`**：注册四个新命令；setup 用 `load_close_behavior` 初始化；`CloseRequested` 收敛为 `shell::handle_close_requested`。
3. **前端**：`lib/tauri.ts` 增三态类型与四个调用；`lib/shell-events.ts` 增 `close-requested` / `close-behavior-changed`；新 `components/workbench/close-confirm-dialog.tsx`（记住勾选、隐藏/退出、失败回滚）；设置「窗口」组改为 `PopoverSelect` 三选一（托盘不可用时展示退出并说明），监听变更事件刷新；`workbench.tsx` 监听 `close-requested` 打开弹窗，监听注册成功后 `shellFrontendReady`，托盘新建任务时顺带关闭弹窗。
4. **文档**：todo B-21 交互修订；architecture §6.13 / 顶部摘要 / §8 限制。

### 验证

- `cargo test --lib`：**298 passed / 4 ignored**（shell 5 项改为三态解析迁移 / 决策矩阵 / 旧键优先 / 序列化 / 菜单 id）。
- `npm test`：8 files / **74 passed**（前端无新增纯函数）。
- `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。
- GUI 复测（2026-12-22 用户实测通过）：默认每次询问下 X / Alt+F4 弹窗；取消保留窗口；不记住仅本次生效；记住隐藏 / 退出后设置同步且下次不再询问；设置三选一即时生效；旧 bool 迁移；托盘不可用 / 启动早期回退退出。

### 待办（下轮）

- B-22 系统通知（依赖 B-21）。

## 2026-12-22 · 第四十六轮：系统托盘 + 关闭最小化（B-21，2026-12-22 含 GUI 验收）

**目标**：关闭窗口不再中断长任务；托盘常驻，提供显示窗口 / 新建任务 / 退出；「关闭窗口时隐藏到托盘」默认开启。

### ZCode 依据

- ZCode 桌面端是 Electron（`packages/desktop`）：`desktopTray.ts` 托盘常驻、菜单「新建任务」先 `showCurrentWindow()` 再发命令，退出走 `quitApp()`；`desktopWindowLifecycle.ts` 在 close 事件里按 `closeToTray && trayReady && !forceQuit` 决定 `preventDefault + hide()`，否则放行退出；`closeToTrayOnWindows` 默认 `true`（`validationAppSettings.ts`）。
- ZCode 明确托盘不挂未读角标（`docs/desktop/windows-taskbar-unread-badge.md`：未读由任务栏 overlay + 应用内蓝点承担）；方寸阁 B-17 尚未做未读状态，本轮不做托盘徽标。
- 方寸阁为 Tauri 2.13：`tray-icon` 不是默认 feature；`TrayIcon` 是引用计数资源，必须由状态持有；`tauri::Builder::on_window_event` 可拦截 `CloseRequested`；Tauri 无 tray badge / 任务栏 overlay API。

### 变更

1. **`src-tauri/Cargo.toml`**：`tauri` 启用 `tray-icon` feature。
2. **新 `src-tauri/src/shell.rs`**：`ShellState`（`close_to_tray / tray_ready / force_quit` AtomicBool + 持有 `TrayIcon`）；`parse_close_to_tray`（只接受 JSON bool，缺键 / 坏值默认 true）、`load_close_to_tray`、`should_minimize_to_tray`（托盘未就绪 / 强制退出必须放行关闭）、`TrayAction`、`reveal_main_window`；`build_tray` 建常驻托盘（默认窗口图标 + 显示窗口 / 新建任务 / 退出菜单，左键恢复窗口，新建任务先显示窗口再 `emit("tray-new-task")`，退出置 `force_quit` 后 `app.exit(0)`）；`close_to_tray_state` / `set_close_to_tray` IPC（先写 kv 再更新原子量）；5 项单测。
3. **`src-tauri/src/lib.rs`**：注册 `shell` 模块与命令；单实例回调复用 `shell::reveal_main_window`；setup 中从 kv 初始化 `ShellState`、创建窗口后建托盘（失败只记日志，`tray_ready=false` 时关窗走退出）；`on_window_event` 拦截 `CloseRequested`，`should_hide_on_close()` 为真时 `prevent_close + hide()`。
4. **前端**：`lib/tauri.ts` 增 `closeToTrayState` / `setCloseToTray`；新 `lib/shell-events.ts` 约定 `tray-new-task`；设置 → 常规新增「窗口」组开关（Rust 权威值、`trayReady=false` 置灰、失败回滚 + toast）；`workbench.tsx` 监听托盘事件后 `closeSettings() + requestNewTask()`，复用顶栏「+」链路。
5. **文档**：todo B-21 勾选自动化 + GUI 验收；architecture §6.13 / 顶部摘要 / §8 限制。

### 验证

- `cargo test --lib`：**298 passed / 4 ignored**（新增 shell 5 项：设置解析缺省 / true / false / 坏值、隐藏判定四象限、菜单 id、内存 SQLite kv 回退）。
- `npm test`：8 files / **74 passed**（前端无新增纯函数）。
- `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。
- GUI 验收（2026-12-22 用户实测通过）：托盘常驻与三项菜单；左键恢复窗口；默认开启下 X / Alt+F4 隐藏且长任务继续；托盘新建任务进入草稿；托盘退出真正退出；关闭设置后 X 直接退出；托盘隐藏时再次启动 exe 唤醒首实例。

### 待办（下轮）

- B-22 系统通知（依赖 B-21）。
- 同日用户验收后反馈关闭交互优化（三态 + 确认弹窗），见第四十七轮。

## 2026-12-22 · 第四十五轮：消息编辑重发（B-18，2026-12-22 含 GUI 验收）

**目标**：给用户消息补「编辑并重发」——仅最后一条真实用户消息可编辑；确认后截断本轮提问与回答（同事务删检查点，文件保留），内容与附件回填 composer，修改后重新生成；更早轮次与工作区文件不受影响。

### ZCode 依据（本轮核实与口径修订）

- 当前 HEAD 只允许编辑最后一条 real-user 消息：UI `ConversationTurnGroup.tsx` 只在 `row.actions.canEdit === true` 时给编辑入口，投影 `product-projection.ts` 用 `latestQueryEditOnly` 约束，命令层 `fork-edit-retry.ts` 对历史目标报 `V4EditTargetNotLatestError`；todo 原「任意历史用户消息编辑（fork 语义）」表述与实际实现不符。
- 编辑语义是同会话 **rewind + 原生 rerun**（`rewind-message.ts` 裁 active branch、`rebuildConversationDerivedState` 重建上下文派生状态；replacement 重新生成消息 id），并可选 `workspaceMode: "rewind"` 做文件回退（`file-rewind.ts`，任一 unsafe 阻断组合编辑）。
- 用户决策（2026-12-22）：仅最后一条（对齐 ZCode）；确认后立即截断（不移植 composer edit mode 的延迟裁切 / 独立草稿 scope）；保留工作区文件（不做 file rewind）。原验收「编辑第 2 轮」改为「编辑最后一轮」。

### 变更

1. **新 `apps/desktop/src/lib/session-edit.ts`**：`buildLastRoundEditPlan`（最后一条真实 user → removed/kept、未来压缩摘要按 `compaction.at >= 目标 createdAt` 一并移除、轮次号、是否首条）、`attachmentMetasFromRefs`（attach refs 去重、size 回填、kind 按扩展名补全）、`editTitleText`（剥 token + 24 字截断）；新增 8 项单测。
2. **`store.tsx`**：新增 `resetSessionTitleForEdit`——编辑首条（唯一）提问后标题回到 `first_input` 并写入新临时标题，下一轮 B-12 按实时首条 user id CAS 重新生成；custom 永久保留。
3. **`composer.tsx`**：`ComposerHandle.setDraft(text, attachments?)` 扩展为同时合并 `AttachmentMeta`，回填后 attach refs 保留 size（上下文估算 / 大附件提示不失真）；队列编辑旧调用不受影响。
4. **新 `components/chat/edit-message-dialog.tsx`**：确认弹窗展示原提问（token pill）、移除消息数、附件保留 / 排队清空 / 检查点与产出失效 / 首条标题重置提示；确认调用 `session_rewind({restoreFiles:false})`，loading / error；成功后交回 ChatView。
5. **`chat-view.tsx`**：最后一条 user 消息 footer 增加常显铅笔（与其他 footer 动作一致，`busy` 禁用、`manageMode` 隐藏）；`beginEdit` 定位并快照编辑计划；`handleEditApplied` 执行 `rewindSession` + `startProcess` + `clearSessionConfirm` + `exitManage` + `forceStickToBottom`，按需重置标题，`setDraft` 回填（含附件元数据）；不调用 `attachDelete`（最后一条提问的附件随草稿继续使用，未重发时由启动 sweep 兜底）。
6. **文档**：todo B-18 按新口径重写并勾选自动化 + GUI 验收；architecture §6.12 / 顶部摘要 / §8 限制；README 测试口径。

### 验证

- `npm test`：8 files / **74 passed**（新增 session-edit 8 项）。
- `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。
- `cargo test --lib`：**293 passed / 4 ignored**（无 Rust 改动，回归确认）。
- GUI 验收（2026-12-22 用户实测通过）：三轮回话仅最后一条 user 有常显编辑入口；取消不丢历史；确认后最后一轮回答消失、更早轮次不变、composer 回填可修改重发；重发后过程流 / 产出页签一致；附件回填可用；生成中禁用；首条编辑标题重新生成、custom 保留；900×600 弹窗不溢出。

### 待办（下轮）

- A-18 多会话并行生成 GUI 实测。

## 2026-12-22 · 第四十四轮：任务搜索（B-16，2026-12-22 含 GUI 验收）

**目标**：把早期移除的侧栏搜索补回来——按任务标题与消息内容在内存中即时过滤，结果显示命中片段并高亮；结果点击打开会话并定位到命中消息块。零后端 / DB / IPC 改动。

### ZCode 依据（本轮核实）

- 当前 HEAD 的 `packages/ui/src/TaskSearchDialog.tsx` 已无任何 import / 挂载 / 全局快捷键；实际全局会话搜索由 `packages/ui/src/command-center/CommandCenterDialog.tsx`（Cmd/Ctrl+K）承担——空查询展示最近任务，结果行为标题 + 片段两行，`HighlightedMatchText` 高亮。
- 搜索语义 `packages/services/src/session/taskIndexRepo.ts:1331-1441`：标题（用户改名优先）与 `searchable_text` 整段 `LIKE '%query%'`（大小写不敏感、不拆词、不模糊），按 `updated DESC` 排序 + `LIMIT`，无相关度重排。
- 片段 `taskIndexRepo.ts:106-111、233-294`：命中点前 20 / 后 72 字符、单条 ≤140，每任务最多 4 条；标题命中但正文未命中时回退首段正文前 140 字。
- 可搜索正文 `zcodeTaskIndexSyncer.ts:1947-1988`：只取用户可见消息正文，跳过思考 / 工具调用 / compaction 摘要，每任务上限 200,000 字符。
- 高亮 `packages/ui/src/quickpick/HighlightedMatchText.tsx`：查询按空白拆词、大小写不敏感 `indexOf`、合并重叠区间。
- 有意偏差：ZCode 全局入口是 Cmd/Ctrl+K 命令中心；方寸阁按 todo 既定口径用 `Ctrl+F`，不新增命令中心；结果上限 30（介于 TaskSearchDialog 9 与 CommandCenter 80）；本轮只定位到命中消息块，不移植 CommandCenter 的 3 秒 CSS Custom Highlight / 回答内字符级定位。

### 变更

1. **新 `apps/desktop/src/lib/session-search.ts`**：纯函数搜索层——`messageSearchText`（compaction / 空正文不参与；用户消息 token 还原为可见名称）、`searchRanges`（按空白拆词、大小写不敏感 `indexOf`、合并重叠 / 相邻区间）、`buildSnippet`（整段查询词定位、前 20 / 后 72、≤140、省略号后重算高亮）、`searchSessions`（标题或正文整段命中、`updated` 降序、每会话 200K 字符上限、最多 30 条、命中消息 id 供定位、标题命中正文未命中回退首段）、`recentSessions`（空查询最近 8 条）；不使用动态正则，查询词只经 `toLowerCase + indexOf`。
2. **新 `components/workbench/session-search-dialog.tsx`**：Radix Dialog + Input；`useDeferredValue` 让输入即时、列表延迟；打开与每次输入快照 `sessions`，避免流式 token 期间全量重扫；↑↓ 循环 / Enter 打开 / Esc 关闭，输入法组字（`isComposing` / keyCode 229）整体避让；鼠标悬停同步当前项并自动滚入可视区；标题与片段高亮用中性字重 + 下划线（不占朱砂强调色）；空查询显示最近任务，无结果 / 无任务给明确空态；关闭即卸载，天然重置。
3. **侧栏与工作台**：`sidebar.tsx` 顶部「新建任务」下新增「搜索任务」入口（`Search` 图标 + `Ctrl F` kbd）；`workbench.tsx` 新增 `searchOpen` / `searchJump` 状态、Ctrl+F 全局监听（设置页打开时不抢键、排除 Alt / Meta / Shift）与条件挂载弹窗；结果选择走 `handleSearchSelect`（有命中消息则写一次性定位目标、`selectSession`、关闭弹窗），`onSearchTargetHandled` 按 seq 清除目标，避免返回主页再进入时重复定位。
4. **ChatView 结果定位**：新增 `searchTarget{messageId,seq}` props；在 `if (!session)` 早退前新增 effect——产出页签先 `queueMicrotask` 切回会话并退出批量管理，随后 `requestAnimationFrame` 在 `scrollRef` 内按 `[data-message-id]` 计算容器内偏移平滑滚动到消息块；滚动前置 `userScrolledRef=true` / `stickToBottomRef=false` 防吸底逻辑拉回；`MessageRow` 的 user / assistant 根节点补 `data-message-id`。定位粒度为消息块（不做回答内部字符级定位）。
5. **文档**：todo B-16 动作 / 自动化验收勾选（GUI 保留待实测）、§0 阶段 3 行登记；architecture 新增 §6.11 与顶部摘要 / §8 限制；README 测试口径更新为 7 文件 / 66 项。

### 验证

- `npm test`：7 files / **66 passed**（新增 `session-search.test.ts` 14 项：token 显示名、大小写、片段截窗与高亮区间、整段查询、标题回退、compaction 跳过、updated 排序 / limit、200K 上限、中英混合、最近任务、重叠区间合并）。
- `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。
- `cargo test --lib`：**293 passed / 4 ignored**（本轮无 Rust 改动，回归确认）。
- GUI 验收（2026-12-22 用户实测通过）：侧栏「搜索任务」/ Ctrl+F 打开；中英文与多词查询即时出结果并高亮；点击 / Enter 打开会话并定位命中消息（当前会话、跨会话、从产出页签切换三种场景）；空查询显示最近任务；Esc / 遮罩关闭；设置页打开时 Ctrl+F 不抢键；900×600 无溢出；>500 条消息的会话输入不卡顿。

### 待办（下轮）

- A-18 多会话并行生成仍待 GUI 实测；后续候选 B-18 消息编辑重发。

## 2026-12-22 · 第四十三轮：前端测试从 0 到 1 + React ErrorBoundary（A-11 / A-12，2026-12-22 含 GUI 验收）

**目标**：给前端高价值纯函数补上可回归的单测并接入 CI；把渲染异常从「整窗白屏」收敛为可恢复的根 / 局部兜底，同时让启动与渲染错误有本地可查的面包屑。

### ZCode 依据（本轮核实）

- **错误边界** `packages/ui/src/ErrorBoundary.tsx`：`AppErrorBoundary` + `ScopedErrorBoundary` 用 `getDerivedStateFromError` / `componentDidCatch` 捕获渲染异常，错误序列化为 `{name,message,stack}` + componentStack；局部边界支持 `scope` / `resetKeys` 自动复位，fallback 提供重试 / 重载 / 堆栈详情。方寸阁照此实现中文兜底卡片，不接远端监控 / telemetry，改为把摘要写入本地 kv `boot-log`。
- **测试**：ZCode 各包 `vitest.config.ts` 采用显式测试清单与显式 `import { describe, it, expect } from "vitest"`，不注入全局。方寸阁沿用 Node 环境 + 显式 import，不引入 jsdom / Testing Library；组件渲染行为由 GUI 验收覆盖。

### 变更

1. **A-11 测试基建**：`apps/desktop` 引入 `vitest@^4.1.12`（支持 Vite 8 / Node 20+）；`vite.config.ts` 改从 `vitest/config` 导入并增加 `test.environment = "node"` / `include = ["src/**/*.test.ts"]` / `restoreMocks`；根与 `apps/desktop` 增加 `test` / `test:watch`；CI 前端 job 在 lint 后执行 `npm test`，job 名与本地等价命令同步更新。
2. **A-11 测试覆盖**：新增 6 个测试文件 / 52 项断言——`process-flow/reducer.test.ts`（seq 去重、乱序缓冲、2s 缺口超时、终态 delta / update 丢弃、轮次状态机）、`context-usage.test.ts`（阈值、轮次分组、turn 构建、压缩后锚点失效 / 新锚点、附件估算、比例钳制）、`doc-tree.test.ts`（移动合法性、三态勾选、上级拆分、关联去冗余）、`chat-service.test.ts`（tokens 估算、端点解析、上下文文案）、`composer-context.test.ts`（@ / 触发解析、token 编解码、排序）、`boot-log.test.ts`（旧单对象兼容、坏数据过滤、20 条上限）。
3. **A-12 boot-log**：新 `lib/boot-log.ts`，kv 键仍为 `boot-log`，改为有界 20 条数组；模块级 Promise 串行读改写避免启动阶段并发覆盖；`Error` 归一化为 message、详情递归安全化、stack / componentStack 截断约 4KB；读取兼容旧版单对象格式。`App.tsx` / `store.tsx` 的启动阶段面包屑全部改走 `appendBootLog`，`BootGate` 的 `window.error` 监听补 cleanup。
4. **A-12 错误边界**：新 `components/error-boundary.tsx`（class `ErrorBoundary`）——`scope` / `resetKeys` / `variant(page|panel)` / `className` / `onReset` / `onDismiss`；fallback 显示错误摘要、scope、可展开组件堆栈与完整报告，提供重试 / 重载 / 复制错误（失败时提示手动选择）；`componentDidCatch` 写 `render.error` 到 boot-log。`main.tsx` 在 ThemeProvider 外层包根边界；`workbench.tsx` 按 `selectedSession.id` 包 ChatView（崩溃后可返回主页）；`settings-page.tsx` 按活动分区包右侧内容（导航保留，切区自动复位）。
5. **A-12 诊断入口**：设置 → 关于新增「诊断日志」行，Dialog 展示最近 20 条记录，支持刷新 / 复制全部；旧启动日志与单对象格式在原位可见。

### 验证

- `npm test`：6 files / **52 passed**；`npm run typecheck`、`npm run lint`（0/0）、`npm run build` 通过。
- `cargo test --lib`：**293 passed / 4 ignored**（本轮无 Rust 改动，回归确认）。
- GUI 验收（2026-12-22 用户验收通过）：设置内容抛错 → 右侧兜底卡片且导航仍可用、切分区自动恢复；ChatView 抛错 → 聊天区兜底、标题栏 / 侧栏保留、「返回主页」可用；AppShell 抛错 → 整页兜底；「复制错误」显示已复制；诊断日志可见 settings / chat / app 三类 `render.error`。

### 待办（下轮）

- A-18 多会话并行生成仍待 GUI 实测；A-11 未引入 jsdom / E2E / 覆盖率阈值，React 渲染行为目前由 GUI 验收覆盖。

## 2026-12-21 · 第四十二轮：终端轻量档 + PDF 页码/书签目录（A-07 轻量 / A-08，2026-12-21 含 GUI 验收）

**目标**：把抽屉终端从演示壳换成真实命令执行（一命令一进程 + 流式输出 + 可终止），并让 PDF 正文在切片标题里同时携带章节线索与页码；A-07 完整 PTY 按用户决策留待后续，不改 DB / FTS schema。

### ZCode 依据（本轮核实）

- **终端** `packages/services/src/terminal/terminalService.ts`、`packages/ui/src/terminal/TerminalSession.tsx`：node-pty 常驻会话 + xterm，协议为 `create/write/resize/dispose + onData/onExit`，隐藏面板保活、显式关 tab 才杀进程，Ctrl+C 写 `0x03` 给 PTY。方寸阁是 Tauri 2：裁剪为「一命令一进程 + Channel 流式 + kill 进程树」，不做 PTY / stdin / resize / 颜色模拟。
- **PDF** `apps/zcode-cli/packages/office-runtime/src/adapters/parse/pdf.ts`：`outline[{at,label,level}] + units + read("## Page N") + search({at,snippet})`，书签经 `getOutline()` 映射页码。方寸阁知识库是 Rust 切片管线：正文用 pdf-extract + 换页符分页，书签用已有 lopdf 读 `/Outlines`，页码 / 章节标题直接进切片标题与正文，不引入 pdf.js / pdfium / mupdf。

### 变更

1. **A-07 后端（`terminal.rs` + `tools/command.rs`）**：新 `terminal_run` / `terminal_kill` IPC；`TerminalRunInput {sessionId, workspaceRoots, command, cwd?, timeoutMs?}`，roots 为空时用 `paths::agent_scratch_dir(session_id)`，否则限定项目根；cwd 复用 `resolve_cwd_in_roots`（从 `resolve_command_cwd` 抽出的 canonicalize 包含校验）。`run_streaming` 逐块推送 stdout/stderr：增量 UTF-8（跨块多字节安全）+ 有状态 ANSI 剥离（CSI / OSC 跨块），单路 2MB 上限；`Arc<AtomicBool> + Notify` 取消，停止 / 超时 `kill_tree` 结束进程树；默认不限时，显式超时钳制 5s–2h。`AppState.terminal_runs`（runId → 取消句柄）Drop 守卫清理；终端为用户主动输入，不走智能体审批。
2. **A-07 前端**：`lib/tauri.ts` 增 `TerminalEvent`（started/output/exit）、`terminalRun`（Channel）、`terminalKill`；`TerminalPanel` 重写为真实执行——实时输出、stderr 着色、运行中停止按钮 / Ctrl+C、退出码 / 耗时 / 超时 / 已停止 / 输出截断、命令历史上下键、512KB 渲染上限、吸底滚动；删演示 `ls` 分支，保留 `clear` / `help`。终端页签在抽屉内常驻挂载（切页签只隐藏），关闭抽屉 / 切换会话终止运行；`Ctrl + 反引号` 打开 / 聚焦终端（设置页打开时不抢快捷键）；无项目 / 无工作区的项目级文件抽屉给明确提示。
3. **A-08（新 `doc/pdf.rs`）**：`extract_pdf_document_guarded` 复用 pdf-extract 的 panic 防护，按换页符分页（去尾部空页）；lopdf 手写有界书签遍历（深度 ≤8、≤200 条、环检测），支持直接页引用、`/A /D` 动作、`/Dests` 与 `/Names /Dests` 命名目标，标题 UTF-16BE / PDFDocEncoding 解码；异常 / 加密 PDF 静默空目录。`compose_markdown` 多页每页输出 `## {章节标签} · 第 N 页`（无新书签沿用上一节；标签截 20 字保证页码位于标题尾段不被 `clamp_title_tail` 裁掉），单页不插页号；`to_blocks` 供预览显示同结构页 / 章节标题。`doc::parse_pdf` 与 `ingest::pdf_to_text` 共用该模块；扫描 PDF 仍走 `pages_to_markdown` 的 `## 第 N 页` 视觉转写口径。
4. **文档**：todo A-07 轻量档 / A-08 全部实现项勾选（A-07 完整 PTY 保留未勾并注明用户决策）；architecture 顶部、§6.3 PDF 管线、§6.5 IPC、新增 §6.9 终端面板与 §8 限制；README 索引无需变更。
5. **验收反馈修复（7MB PDF 预览卡死）**：知识库详情原先打开 PDF 即并行调用同步 `doc_preview_doc`（Tauri 主线程解析原件），7MB PDF 的 pdf-extract + lopdf 解析把 WebView 冻住约 30s。修复三处：① PDF 已有 `doc_texts` transcript 时 `doc_preview_doc` 直接用 `text_as_pdf_content` 构造解析结果，不再打开原件；② `doc_preview_doc` / `fs_preview_file` / `scratch_preview_file` / `attachment_preview` 改为 async + `spawn_blocking`，预览解析不再占主线程；`doc_preview_raw` 改用 `tokio::fs` 异步读；③ 前端「原文」视图默认不再预取解析结果（PDF / HTML / 文本按需切到「解析结果」才请求；office / 图片仍预取版式 / dataUrl）。`text_as_pdf_content` 同时识别 Markdown 标题，扫描件 / transcript 预览保留页标题结构。

### 验证

- `cargo test --lib` **293 passed / 4 ignored**（新增：流式输出 / 取消 / UTF-8 跨块 / ANSI 跨块 4 项；PDF 分页 / 标签截断 / 嵌套与命名书签 / 预览块 / 切片标题 / 续段页码 9 项；transcript Markdown 标题预览 1 项）；`cargo check` 0 警告。
- 前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。
- GUI 验收（2026-12-21 用户实测通过）：终端 `git status` 真实输出、`npm run dev` 流式 + 停止；带书签多页 PDF 的「章节 · 第 N 页」标题、页码 / 节号检索、预览标题；7MB PDF 打开「原文档」不卡死、切「解析结果」不冻界面；单页与扫描 PDF 回归。

### 待办（下轮）

- A-07 完整 PTY（portable-pty + xterm，交互式程序 / resize / 常驻 shell）独立排期。
- 后续候选：A-11 前端测试 / A-12 ErrorBoundary / A-18 验收收尾，或 B-16 / B-18。

## 2026-12-21 · 第四十一轮：执行指令语义化（A-06，2026-12-21 含 GUI 验收）

**目标**：12 条 `/` 指令不再只是把指令名拼进请求文案——保留全部指令，11 条映射为后端工作方式模板并在本轮系统提示词生效，`/compact` 保持前端本地压缩；指令表文档化，确保每条指令都有可观察行为。

### ZCode 依据（本轮核实）

- **内置 prompt 型命令** `apps/zcode-cli/packages/bootstrap/src/builtin-prompt-command.ts`：`/init`、`/workflow` 由 bootstrap 展开成完整提示词（任务 / 流程 / 输出要求）后进入普通 runtime turn，`$ARGUMENTS` 替换用户参数，命令正文与技能随 CLI 内置。
- **自定义指令** `apps/zcode-cli/docs/design/v2/custom-commands.md`：Markdown prompt 模板（frontmatter `description` / `argument-hint`），正文作为 hidden model-visible command context 影响下一轮；`$ARGUMENTS` / `$1` / `$2` 替换；命令不能绕过工具权限、计划模式与审批（`allowed-tools` 只做 invocation 级授权）。
- **方寸阁裁剪**：不引入用户自定义指令文件 / `allowed-tools` / 模型覆盖；内置模板由后端 `agent/commands.rs` 权威维护，前端只保留展示元数据（名称 / 描述 / 图标）；`/compact` 是本地控制命令，不进模板表。

### 变更

1. **新 `agent/commands.rs`**：11 条模板表（review / fix / test / refactor / doc / summary / polish / commit / run / goal / workflow），每条含 `{args}` 占位；`section_for_turn` 只读最后一条 user 消息的 command refs，支持多指令合并；`extract_args` 取第一个 token 之后的文本并剔除其它指令 token，token 前后边界与前端 tokenizer 同口径（`/reviewx`、URL 路径、邮箱不误判），连续空格折叠、保留换行。
2. **提示词注入（`prompt.rs` / `loop.rs`）**：`PromptContext.command_section` 在专家段后、工作方式段前注入「# 当前执行指令」；模板内与段首均声明只补充工作方式，不覆盖安全 / 审批 / 计划模式 / 交付文件契约；轮首由 `commands::section_for_turn(&input.turns)` 渲染，历史轮不重复注入。
3. **指令语义**：`/review` 默认只读审查未提交改动；`/fix` 根因 → 最小修复 → 验证；`/test` 遵循现有测试框架并覆盖边界；`/refactor` 先建行为基线；`/doc` 只写可证实行为；`/summary` / `/polish` 约束输出结构；`/commit` 检查 diff → 只暂存相关文件 → Conventional Commits 中文信息 → `git commit`（不 push）；`/run` 直接 `run_command`；`/goal` 建 todo 清单与完成标准；`/workflow` 分步执行并明确不启动子代理 / 动态工作流。
4. **前端展示元数据（`composer-context.ts`）**：commit / goal / workflow 描述按真实行为更新（「创建一次不推送的提交」「复述目标 + 任务清单」「分步执行」）。
5. **文档**：新 [commands.md](./commands.md)（机制 / ZCode 依据 / 12 条指令表 / 示例 / 维护约定）；README 索引、architecture §6.8、todo A-06 同步。

### 验证

- `cargo test --lib` **279 passed / 4 ignored**（新增 commands 6 项 + prompt 注入 1 项）；`cargo check` 0 警告。
- 前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。
- GUI 验收（2026-12-21 用户实测通过）：`/review` 只读审查并列出发现；`/run git status` 真实执行；`/fix` 走根因 → 最小修复 → 验证；`/commit` 查看 diff 后直接提交（不 push）；`/goal` / `/workflow` 建立并推进任务清单；无「只拼文案」的指令。

### 待办（下轮）

- 后续候选：A-07 终端面板真实化 / A-08 PDF 结构化解析、A-11 前端测试、A-12 ErrorBoundary、A-18 验收收尾，或 B-16 / B-18。

## 2026-12-21 · 第四十轮：项目级权限规则持久化（B-13，2026-12-21 含 GUI 验收）

**目标**：审批卡新增「始终允许（本项目）」——把用户的放行决定按项目维度落 kv，新会话 / 后续同类调用不再重复询问；审批链变为「危险命令强制询问 → 项目 allow 规则 → 逐次询问」；设置页可查看 / 删除规则。无项目会话不落盘（无稳定作用域，保留「本轮不再询问」）。

### ZCode 依据（本轮核实）

- **规则形状与项目级持久化** `packages/contracts/src/interfaces/permission.port.ts:10-39`、`packages/core/src/tool/executor/permission-rules-persistence.ts:19-76`：`{toolName, ruleContent?}` 存项目 ruleset，同一项目所有会话共享；写盘失败按工具失败返回（`:82-110`，记不住就不当作已记住）。
- **匹配语义** `packages/core/src/permission/service.ts:365-402`：`ruleContent` 以 `:*` 结尾按命令 token 边界前缀匹配（`npm run:*` 匹配 `npm run test`，不匹配 `npm runx`）；含 `*` 走整串锚定通配符（`rule-matching.ts:1-7`）；否则精确。WebFetch 主体归一化 `domain:<host>`，完整 URL 规则不命中。
- **命令建议** `packages/core/src/tool/handlers/bash-command-permission-policy.ts:143-175,195-246`：安全命令生成稳定前缀 + `:*`（`git push:*` / `npm run lint:*` / `python -m pytest:*`）；复合 / 重定向 / 动态词 / 无稳定前缀回退整条精确。
- **危险优先** `service.ts:147-149,495-509`：guarded 危险命令在一切 allow 之前强制单次询问，项目 allow 不能代批。方寸阁沿用既有 `command.rs::dangerous_reason` 正则作为强制询问层。
- **裁剪**：ZCode 无规则管理页（设计非目标）；本 todo 要求查看 / 删除，故规则带确定性 id（`<projectId>::<tool>::<ruleContent|*>`）支持撤销。ZCode 的复合命令多规则拆分为已知能力，本轮按 exactUpdate 回退（整条精确），不做 AST 级拆分。

### 变更

1. **新 `permissions.rs`（Rust）**：规则模型（`id / projectId / tool / ruleContent? / label / createdAt`）、kv `fangcun-permission-rules` v1（`{version, rules[]}`，坏条目单条跳过）、候选生成（run_command 稳定前缀 / 精确回退 / 危险无候选；file_write 目录前缀；web_fetch `domain:<host>`；MCP 整个工具）、ZCode 同口径匹配（`:*` 边界前缀 / `*` 通配 / 精确）、项目隔离、`add_rule`（load→合并→去重→save 同一 db 锁）与 `remove_rule`。
2. **审批协议**：`ConfirmVerdict::Always`；`ConfirmRequest.rule`（`{tool, ruleContent?, label}` 提示）；`AgentRunInput.projectId`（前端透传会话项目；无项目为 None）。
3. **审批链（`loop.rs::guard_confirm`）**：`approval_required` 之后、发卡之前——`Risk::High` / 无项目直接跳过规则；短作用域现读 kv（不跨 await 持锁）命中即写步骤 `permissionRule` 并放行；未命中发卡（携带规则提示）；回包 `always` 落盘后放行，落盘失败按拒绝收口并回传明确原因。串行与并行组两个闸门同口径。
4. **审批卡与时间线**：`ChangeConfirmCard` 在 `req.rule` 存在时显示「始终允许（本项目）」+「将记住：…（仅本项目；危险命令仍逐次询问）」；按钮行改换行自适应；`process-timeline.tsx` 对 `payload.permissionRule` 显示「规则放行」徽标（title 为规则说明）。
5. **设置页**：`SettingsPage` 新增「扩展管理 → 权限」分区，新 `PermissionsPanel` 经 IPC `permission_rules` / `permission_rule_delete` 读取与删除（按项目分组、项目已删除可单独清理、空态 / 失败重试）；不使用 `useLocalList` 直写该 kv，避免设置页旧副本 debounce 回写覆盖会话中刚记住的规则。
6. **IPC**：`commands.rs` 新增 `permission_rules` / `permission_rule_delete` 并注册 `lib.rs`。

### 验证

- `cargo test --lib` **272 passed / 4 ignored**（新增 permissions 10 项 + protocol always / rule wire 形状）；`cargo check` 0 警告。
- 前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。
- GUI 验收（2026-12-21 用户实测通过）：项目会话普通命令 / 写文件目录 / web_fetch 域名 / MCP 工具「始终允许」→ 新会话不再询问；危险命令仍询问；无项目会话不出现按钮；设置 → 权限删除后恢复询问。`git status` 为只读低风险原本不询问，GUI 用普通命令验证，`git status:*` 前缀匹配由单测覆盖。

### 待办（下轮）

- 后续候选：A-06~A-08 / A-11 / A-12 / A-18 未收尾项，或 B-16 任务搜索 / B-18 消息编辑重发。

## 2026-12-21 · 第三十九轮：会话标题模型生成（B-12，2026-12-21 含 GUI 验收）

**目标**：新会话标题不再固定为首条消息截断 24 字——首轮正常完成后异步请求辅助模型生成 ≤16 字可读标题；失败 / 超时 / 输出无效时保留截断标题；用户手动改名与 fork 标题永不被覆盖。

### ZCode 依据（本轮核实）

- **设计文档** `apps/zcode-cli/docs/design/v2/session-title-generation.md`：root interactive 首轮触发、`titleSource`（default / first_input / generated / custom）CAS、AI 标题只覆盖默认 / 首输入标题、失败不影响主 turn、未配置 `model.lite` 回退 main、默认 60s 超时。
- **sidecar** `packages/core/src/runtime/methods/title-generation-sidecar.ts`：`SESSION_TITLE_SYSTEM_PROMPT`（禁止回答 / 执行用户指令、保留专有名词、JSON 输出）、输入 1200 字符、输出清洗（`think` 块 → JSON / fenced JSON → 首行兜底 → 去引号 / Markdown / 尾随标点 → 非法内容拒绝）。
- **触发与写回** `packages/core/src/runtime/methods/session-title.ts`：首轮 + 输入 ≥10 字符才生成；请求前与写回双重 `titleSource` 校验；迟到结果不覆盖 custom / generated；child / fork / workflow 会话不自动改名。
- **辅助模型选项** `packages/core/src/model/auxiliary-model-options.ts`：标题 sidecar 主动关闭继承自主会话的 thinking / reasoning（Anthropic `thinking.type=disabled`；OpenAI 兼容沿用已有形态 `thinking.type=disabled` / `enable_thinking=false`，仅对明确支持 `none` 的模型写 `reasoningEffort=none`；Kimi / GPT Pro 等只移除继承字段，不伪造 `none`）。
- **方寸阁裁剪**：无 `model.lite`，使用本轮会话模型；触发点按 todo 放在首轮**正常完成后**；标题上限按 todo 收紧为 16 字。

### 根因（2026-12-21 GUI 验收反馈）

首轮正常完成后标题仍为截断文本。开发库会话 `titleSource=first_input`、`titleMessageId` 为空 → 标题请求未成功写回。按应用同一套参数直连该会话模型（本地 Qwen VLM）复现：

```text
max_tokens=128 → finish_reason=length, content='', reasoning_tokens=130
```

该模型默认开启思考，128 tokens 全被 reasoning 吃光，`aux_model_request` 因空正文报错，前端按设计静默保留截断标题。修复前实测：`thinking.type=disabled` 与顶层 `enable_thinking=false` 均不生效（仍 reasoning 292）；`chat_template_kwargs.enable_thinking=false` 生效（reasoning 0、正文 JSON）。

### 变更

1. **提示词与清洗（新 `agent/title.rs`）**：`SESSION_TITLE_SYSTEM_PROMPT`（禁止作答 / 保留文件名与 API / ≤16 字 / 单个 JSON 对象）+ `normalize_title_input`（折叠空白、1200 字符）+ `extract_title`（去 `think` 块、JSON / fenced JSON / 首行兜底、去 Markdown / 引号 / 尾随标点、CJK / 字母数字校验、超 16 字截断补 `…`）；12 项单测（含思考关闭字段推导 / disabled 档复用 / 单档映射包装 / 注入链路）。
2. **辅助通道与思考关闭（`net.rs` / `commands.rs` / `agent/title.rs`）**：`aux_model_request` 超时改为调用方传入（摘要 120s / 标题 60s），新增 `AuxReasoning` 透传推理注入参数；`agent_aux_request` 的 `session_title` 操作显式关闭思考——优先复用模型「每档独立映射」的 disabled 档，否则按 `reasoningMapping` 形状推导（`chat_template_kwargs` / `enable_thinking` / `thinking`；Qwen 私有部署补 `chat_template_kwargs.enable_thinking=false`；仅 `reasoning_effort` 的模型不伪造 `none`）；输出缺省放宽到 **1024 tokens**，即使关闭字段未被端点识别也覆盖推理 + 正文；返回 `title`（null = 无有效标题）；`compact` 行为不变。
3. **标题来源与 CAS（`types.ts` / `store.tsx`）**：`Session.titleSource` / `titleMessageId`；`createSession` 标 first_input、`forkSession` 标 custom；`renameSession` 标 custom；`applyGeneratedTitle` 仅在来源仍为 first_input 且首条用户消息 id 未变时写入（回退 / 编辑首条后的迟到结果丢弃）。
4. **触发与请求（`lib/session-title.ts` / `chat-view.tsx`）**：首轮正常完成（非中断 / 非失败）后异步触发，不阻塞队列出队；输入剥离上下文 token、<10 字符跳过；60s 超时 / 1024 输出 / 按会话去重；失败静默保留首条消息截断标题。
5. **重命名入口（新 `session-rename-dialog.tsx` + `chat-view.tsx` / `sidebar.tsx`）**：会话页头部铅笔与标题双击、侧栏行尾铅笔与标题双击；输入法 Enter 不提交、空标题禁用保存。
6. **测试清理**：删除 `checkpoints.rs` 测试中未使用的 `roots` 变量（编译 test 时的 unused 告警）。

### 验证

- `cargo test --lib` **261 passed / 4 ignored**（新增 title 12 项：JSON / fenced / think+引号+标点清洗 / 首行兜底 / 噪声拒绝 / 16 字截断 / 输入归一化 / 提示词契约 / 思考关闭字段推导 / disabled 档复用 / 单档映射包装 / 注入链路）；`cargo check` 0 警告。
- 前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。
- 端点实测（本地 Qwen VLM）：组合关闭字段 + 1024 tokens → `finish=stop`、`reasoning_tokens=0`、正文 `{"title":"国内AI厂商规划"}`。
- GUI 验收通过（2026-12-21 用户实测）：新会话首轮完成后标题变为模型生成的概括性短语；断网 / 超时保留首条消息截断标题；手动改名后不再被覆盖；fork 标题保持不变。

### 待办

- [x] GUI 人工验收（2026-12-21 用户实测通过）：新会话首轮完成后标题变为概括性短语；断网 / 超时保留首条消息截断标题；手动改名后不再被覆盖；fork 标题保持不变。
- 下一项：B-13 权限规则持久化。

## 2026-12-21 · 第三十八轮：阶段 2 收尾（B-11 移除 + README 路线图删除）

**目标**：阶段 2「智能体循环强化」五项（B-01 / B-02 / B-04 / A-26 / A-27）已全部完成并含 GUI 验收，本轮做阶段收尾；同时按用户决策移除 B-11（项目指令文件 / AGENTS.md 等价物）——对个人工作台价值低，直接通过对话补充约定更自然，不再实施。另删除中英文 README 的路线图段：三项均为已完成能力、列表长期未勾选且与 todo 重复，后续任务统一以 todo.md 为准。

### 变更

1. **todo §0 阶段 2**：标注 ✅ 2026-12-21 阶段收尾，移除混入该行的阶段 3 进展与 B-11 表述；阶段 3 行同步移除 B-11 引用。
2. **todo 表 B**：删除 B-11 条目（含「已取消」说明与未实施的动作 / 验收），任务清单从 B-10 直接续到 B-12。
3. **历史待办**：第二十九轮的「下一项」说明去掉 B-11，避免文档残留已废弃编号。
4. **维护约定**：编号稳定条款补充「用户明确要求删除的条目可直接移除，编号不复用」，与本次 B-11 删除口径一致。
5. **README**：删除中文 / 英文 README 的「路线图」段及其架构说明跳转（三项均已完成，不再维护重复列表）。

### 验证

- 文档改动，无代码变更；阶段 2 五项动作 / 验收核对无未勾选项（B-01 / B-02 / B-04 / A-26 / A-27 均 ✅ 且含 GUI 验收）。
- `grep -rn "B-11" docs/develop/todo.md` 无结果；architecture.md 已完成事项与「下一项：B-12 / B-13」表述一致。
- `grep -n "路线图\|Roadmap" README.md README.en.md` 无结果；`git diff --check` 通过。

### 待办

- [ ] 下一项：阶段 3 的 B-12 会话标题模型生成 / B-13 权限规则持久化。

## 2026-12-21 · 第三十七轮：文件检查点 / 回退 / 会话 fork（B-05）

**目标**：模型改过的文件可按轮回退——回退到某一轮之前时截断历史并可选择恢复文件；从任意轮 fork 出新会话，原会话保持不变。

### ZCode 依据（本轮核实）

- **检查点捕获**：`core/src/tool/executor/timeout.ts:262-310` 的 `performFileMutation` 统一在写盘操作前后记录 `FileMutationRecord{beforeContent, afterContent, existedBefore, structuredPatch, checkpointMissing}`；Write / Edit 在 `tool/handlers/write.ts:101-176`、`edit.ts:548-578` 捕获，删除 / 移动走 `apply-patch.ts:81-183`。**ZCode 没有独立 Delete 工具**，bash 文件改动明确不进入文件撤销（`docs/file-summary-safe-rewind.md:12-16`）。
- **回退语义**：`runtime/methods/rewind-message.ts:47-74` 三 scope（conversation / workspace / both），目标是 user prompt（assistant 锚点回溯到所属 user prompt），保留其之前的消息；workspace 恢复按 checkpoint 倒序回放（`rewind-message.ts:217-367`）。
- **安全预检**：`file-rewind.ts:498-547` 要求当前文件内容 == 该笔 checkpoint 的 `after`，否则判 `external_modified` 并整轮拒绝；写入失败用 journal 逆序补偿（`file-rewind.ts:84-258`）；缺口 / 外部修改 / 不可读等 unsafe 原因在 `ConversationFileRewindDialog.tsx` 分组展示，只提供「仅截断会话」兜底。
- **fork**：`session-fork.ts:318-446` 的 stable fork 只复制 transcript 前缀（消息重新生成 id、`forkOrigin` 溯源），**不碰工作区、不复制检查点**；标题按 `session-fork-commit/builders.ts:124-157` 把末尾 `(N)` 递增（无则 `(2)`）。

### 变更

1. **检查点归属（`AgentRunInput.messageId`）**：`agent/protocol.rs` 增 `message_id: Option<String>`（`#[serde(default)]`）；前端 `AgentFlowInput.messageId` → `agent-ipc.ts` → `chat-view.tsx::runTurn` 传本轮 assistant 消息 id。缺省时工具照常执行，只是不产生可回退检查点（老前端 / 非会话调用）。
2. **检查点存储（`checkpoints.rs` + `file_checkpoints` 表）**：写入前 `begin` 读 before 原始字节，工具执行后 `finish` 读回 after（即使工具报错也读回，覆盖「写盘后失败」）；内容与存在性均未变不入库。`before` / `after` 用 SQLite BLOB 保真（CRLF / 二进制），超过 8MB 或读取失败记 `gap`。选择 SQLite 而非规划中的 `data/checkpoints/<session>/`：复用既有备份 / 迁移 / 会话删除链路，无新目录；每会话保留最近 500 条且 ≤128MB，插入后按 id 倒序裁剪；`db_delete_session` / `db_save_sessions` 孤儿清理 / 启动 `sweep_orphans` 三处收口。
3. **回退预览与应用（`checkpoint_preview` / `session_rewind`）**：按 `abs_path` 分组检查点，安全条件对齐 ZCode——无 gap、同文件相邻检查点连续（`before == 上笔 after`）、当前文件存在性与字节 == 最后一笔 `after`、路径仍在当前工作区根内（无项目会话补 `cache/agent-scratch/<session>`）。任一 unsafe 即 `canApply=false`，不做部分恢复；面板同时给出「当前 → before」的行级 diff（二进制不给 patch）。
   - 应用时先完整读取全部 before，再逐个 `atomic_write`（原存在）或 `remove_file`（原不存在）；写前记录 journal，任一失败逆序补偿。文件成功后再在 DB 事务内删除该区间检查点与消息行；事务失败也补偿文件。
   - 会话正在生成时拒绝（运行中的工具可能还在写同一批文件）。
4. **会话 fork（`session_fork` + store `forkSession`）**：后端复制会话私有 scratch（项目工作区共享、不复制），不复制检查点；前端克隆消息前缀并为每条生成新 id（`messages.id` 是 SQLite 全局主键，复用会让 upsert 改不到 `session_id`），不复制 `queue` / `autoStart`；标题按 ZCode 规则递增末尾 `(N)`；成功后立即 `dbSaveSessions`，让 fork 消息的附件引用先登记，避免随后删除源会话时被引用计数误回收。
5. **前端入口（`chat-view.tsx` + `rewind-dialog.tsx`）**：消息 footer 新增 `Undo2`「回退到本轮之前」与 `GitBranch`「从本轮创建分支」（`busy` 时禁用，现有删除按钮保留——只删历史不恢复文件）。回退弹窗打开即预览：安全文件（可展开 diff）/ unsafe 原因（external_modified / checkpoint_missing / discontinuous / file_read_failed / outside_workspace）/ 前端补充缺口（过程流有真实写入但无检查点）/ 命令生成或临时文件 (ignored) / 命令步骤告警；按钮为取消、仅截断历史、截断并恢复文件。
6. **删除口径**：不新增 delete 工具（与 ZCode 一致）。当前删除只能经 `run_command` / MCP，按 ZCode 的 bash-ignored 语义不进入检查点，回退弹窗明确告警「命令 / 外部工具的文件修改无法自动回滚」。

### 验证

- `cargo test --lib` **249 项全绿**（新增 checkpoints 8 项：新建文件回退删除、编辑恢复、外部修改 / 不连续 / gap 判 unsafe、二进制往返、保留裁剪、scratch 根；4 ignored）；`cargo check` 0 警告。
- 前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。
- GUI 验收通过（2026-12-21 用户实测）：回退预览 diff、截断并恢复文件、仅截断历史、新建文件回退删除、外部修改拦截、任意轮 fork 后两会话历史互不影响均符合预期。

## 2026-12-21 · 第三十六轮：产出卡行数修复 + 命令生成交付文件登记（A-31）

**目标**：修复产出页「内容正确但行数全是 0」；把由命令 / 脚本生成、且被最终回答引用的交付文件（如 SVG）补登进产出页，同时不把 `temp/` 下的生成脚本当交付物。

### 根因

- 前端 `collectWrittenFiles` 对工作区文件固定写 `lines: 0`；后端 `FsWriteOutcome` 只有 `lineDelta`（`+N` / `+A / -R`）没有写入后的总行数，卡片无从显示真实行数。
- 产出页只收集 `file_write` 步骤。用户实测会话 `s-mxwoocbg-1` 的 `mllm-training-flow.svg` 由 `python temp/gen_svg.py` 生成（`run_command`），没有 `file_write` 步骤；最终回答虽列出该交付物，产出页只显示 md / html。生成脚本在 `temp/` 属过程文件，SVG 本身不是临时文件。

### 变更

1. **写入结果补总行数（`fsops` / `tools::workspace`）**：`FsWriteOutcome` 新增 `lines`（按 `\n` 计，与预览口径一致），`write_file` / `edit_file` 计算并经步骤 payload 的 `lines` 下发。
2. **产出卡行数（`chat-view.tsx`）**：`StepPayload.lines` + `collectWrittenFiles` 用后端总行数；旧消息没有 `lines` 时按「首次创建 `+N`、后续 `+A / -R` 累加」回退（历史 md / html 不再显示 0）。
3. **命令 / 脚本生成交付物登记（新 `agent/produced.rs` + `loop`）**：
   - 从最终回答的行内代码 / Markdown 本地链接提取工作区相对文件引用；跳过代码围栏、URL / 盘符 / 绝对路径 / `..` / 隐藏 / 临时路径。
   - 只登记「本轮 mtime 之后 + 工作区真实存在 + 未在 `write_file` 登记」的文件；文本类读总行数，二进制记 0。
   - 轮末在 `answer.start` 前补一条 `file_write` 步骤（`generated: true`）并 `record_written`，产出页 / 跨轮 `written` / 「已生成」声明校验同时收口。
4. **提示词交付契约**：文本交付物仍必须 `write_file`；确需脚本生成的二进制 / 矢量交付物（PNG / PDF / SVG / 图表）允许 `run_command`，但必须在最终回答中引用相对路径并确认产物存在。
5. **单测**：`produced` 4 组（引用提取 / 路径拒绝 / 临时路径 / 新文件发现 + 去重 + 未引用 + temp 过滤）；`prompt` 契约断言更新。

### 验证

- `cargo test --lib` **241 项全绿**（4 ignored）；`cargo check` 0 警告。
- 前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅。
- GUI 验收通过（2026-12-21 用户实测）：产出页文件行数与预览一致；脚本生成的 SVG 已登记进产出页并可打开预览，回答不再触发「没有实际写入记录」误报；`temp/` 下的生成脚本仍不进产出页；旧会话 md / html 行数回退不为 0。

## 2026-12-21 · 第三十五轮：技能装载与工具结果呈现修复（A-30，全部即时 + 技能步摘要 + 真实耗时）

**目标**：消除合成打字机对智能体循环的阻塞——工具结果（技能 / 文件 / 命令 / 搜索）一律单条 `step.delta` 一次送达；技能步在时间线只显示摘要，模型仍收 SKILL.md 全文；串行步骤耗时按真实执行统计。

### 根因（开发库实测）

- `loop.rs::stream_into` 固定 2 字 / 6ms（≈333 字/秒）逐帧合成 `step.delta`，串行工具在 `settle_tool_execution` 里 await 它：`load_skill` 12,610 字 36–38s；串行 `read_file` 48,248 字 144.7s；同批并行 73,924 字仅 14ms。
- `load_skill` 把 SKILL.md 全文同时作为 `model_text` 与步骤正文：12k 文本进入时间线，并随消息过程快照持久化。
- 串行步骤 `finish_step` 用建卡到收口的墙钟差作 `durationMs`，把呈现（与审批等待）算进耗时；并行组已用实测执行时间。
- A-29 的 >2000 字 Instant 兜底只解决最坏情况：1,999 字仍要 6s；计划正文 16ms/2 字，3k 字计划约 24s 才弹审批卡。

### ZCode 依据（本轮核实）

- 工具结果没有逐字渲染：TUI `tool_call_result` 只把 tool part 置 completed 并附有界 display（live 不显示正文，恢复最多 8 行），桌面端一次 `row.upserted`；逐字效果只用于 assistant 正文。
- `Skill` 的 `<skill_content>` 全文原样进模型上下文（工具预算约 200KB + 4KB 外壳，不落 artifact）；TUI 只显示名称 / args，桌面摘要行也只有名称 / args（展开后是有界滚动框）。
- 执行 / 持久化与绘制解耦：事件入库与模型历史先落定，UI 由 30fps / 30–150ms flush 驱动；没有把最终 tool result 分 chunk 回放的机制。
- 结果预算默认 100KB truncate；Bash 30KB artifact、Grep 20KB artifact、Read 256KB truncate——大输出在模型侧有预算、UI 侧有界，不靠逐字消费。

### 变更

1. **移除合成打字机（`agent/loop.rs`）**：删除 `STREAM_TICK_MS` / `FAST_TICK_MS` / `INSTANT_BODY_CHARS` / `BodyMode` / `body_mode_for` / `TurnCtx::stream_into`；`settle_tool_execution` 改同步，非空正文单条 `step.delta` 一次送达，保留执行期间取消的中断语义。
2. **真实耗时（`agent/loop.rs`）**：串行 `tools::execute` 用 `std::time::Instant` 实测，经 `finish_step_with_duration` 落 `durationMs`（不含审批等待与呈现；并行同口径）；未知工具错误、`exit_plan_mode` 计划正文改为单条 `step.delta`（审批卡立即出现）。
3. **技能步摘要（`agent/tools/mod.rs`）**：`load_skill` 的 `model_text` 仍为 16k 上限全文 + 截断提示 + 技能目录 / 脚本 / 附件指引；步骤正文改摘要（名称 + 字数 + 技能目录；截断时注明原文 / 上限），不再把 SKILL.md 塞进时间线与消息快照。
4. **测试**：新增 `load_skill_keeps_full_text_for_model_and_summary_for_timeline` / `load_skill_summary_marks_truncation`；移除 `large_tool_body_bypasses_typewriter_pacing`。
5. **兼容**：工具结果不再有逐字反馈（用户确认的产品行为变化）；跨轮 `buildTurns` 仍不回放工具结果，模型在新一轮需要技能时会再次 `load_skill`（渐进披露 + 无状态轮次的设计取舍）；每轮随行 `skills` 全文 IPC 未改。

### 验证

- `cargo test --lib` **236 项全绿**（4 ignored）；`cargo check` 0 警告。
- 前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅（无前端改动，回归）。
- GUI 验收通过（2026-12-21 用户实测）：装载 `multi-search-engine` → 步骤立即完成、耗时毫秒级、展开只显示摘要；大文件 / 命令 / 搜索结果一次出现；计划审批卡立即出现；刷新后技能步骤仍为摘要。

## 2026-12-21 · 第三十四轮：原生多引擎搜索（A-29，联网总开关默认关闭 + 联网页重做）

**目标**：搜索不再依赖导入 `multi-search-engine` 技能。把 16 个通用引擎（7 国内 + 9 国际）与 4 个精选垂直站点（GitHub / 知乎 / 百度学术 / Google 学术）内置为应用基本能力：一个联网总开关（**默认关闭**）统管 `web_fetch` 与 `web_search`，引擎逐项开关（通用默认开启、垂直默认关闭）；「扩展管理 → 联网」页重做为总控 + 分组清单。

### ZCode 依据（本轮核实）

- ZCode 的 `WebSearch` 是 **provider-native**（Anthropic 兼容端点的服务端 `web_search_20260209`），没有多引擎 / 引擎列表 / API Key 配置；是否暴露由模型 `supportsNativeWebSearch` 决定（`core/src/runtime/methods/config.ts:136-150`、`adapters/src/model/tool-transform.ts:250-283`）。
- 风险分离：`WebSearch` 低风险免审批（服务端搜索），`WebFetch` 中风险 + egress guard + 审批（`contracts/src/tools/websearch.ts:125-134`、`webfetch.ts:199-260`）。
- 结果契约：query/results/sources + 固定 `REMINDER: You MUST include the sources ...`，来源按小写 URL 去重、上限 20；单一输出预算。ZCode 工具卡不展示搜索来源（桌面 `SearchToolCallBlock` 只显示 query/status），本实现补上引擎来源标注。
- 方寸阁端点不统一，不能假设 provider 提供搜索 → 自建 client-side 引擎注册表；沿用「单一模型可见工具 + 归一化结果 + 单一 20KB 输出上限 + 低 / 中风险分离」。

### 变更

1. **配置 v2（默认关闭 + 一次性迁移）**：kv `fangcun-web-tools` 改为 `{ version: 2, enabled: false, engines: { <id>: bool } }`；`WebConfig` 增加引擎映射，缺失回落注册表 `default_on`。旧结构无 `version` 统一迁移为关闭（旧默认 true 是面板自动落库，不代表用户选择）；前后端迁移口径一致。
2. **新增 `agent/tools/web_search.rs`**：
   - 20 引擎注册表（国内 7 / 国际 9 / 垂直 4），带 id / 名称 / 分组 / URL 模板 / 解析器 / 反爬等级 / 是否需国际网络 / 默认开关 / UI 说明；`web_engines` IPC 输出同一事实源。
   - 搜索管线：`query` 必填，`engines`（1–4）、`time`（h/d/w/m/y）、`limit`（1–10，默认 8）；默认组合 `bing-cn + baidu + duckduckgo`，按开关过滤后按优先级顺延；查询词保留 `:` / `=` 操作符。
   - 抓取：Chrome UA + `Accept-Language: zh-CN` + gzip；单引擎 12s 超时、组内并发 3；不重试、不规避验证码；DuckDuckGo POST → lite GET 回退；WolframAlpha 只给直达链接。
   - 解析：Bing / H3 系（百度、360 `data-mdurl`、搜狗、Yahoo）/ DuckDuckGo（摘要先配对再过滤）/ Google / 微信 / GitHub 三套结构回退 + 全页锚点兜底；中转还原（DDG `uddg`、Bing `ck/a` base64、Google `/url?q=`、Yahoo `RU=`）；噪声 / tracker / 站内导航过滤。
   - 合并：URL 规范化（小写 host、去 `www.`、tracking 参数、fragment、尾斜杠，query 排序）后跨引擎去重；多源命中优先、其次引擎内排名；最多 30 条；输出 ≤20KB（与 web_fetch 共用 `clamp_model_text`）；5 分钟 / 5MB 搜索缓存。
3. **安全（Mimosa 首版拦截后收口）**：请求 host / path 一律取自注册表静态基础地址，查询词只通过 `.query()` / `.form()` 传入；请求前 `validate_search_target`（引擎域名白名单 + 复用 `web::validate_url` 公网字面 IP / localhost 守卫）；重定向 `Policy::custom` 只允许白名单域名的 https 地址（≤5 跳）；结果 URL 只展示、不抓取，正文由 `web_fetch` 走完整 SSRF 守卫。
4. **门控与提示词**：`registry` 增加 `web_search_enabled`（总开关开 + 至少一个引擎）；`execute` 对 `web_fetch` / `web_search` 二次校验（小作用域取锁、不跨 await），修复「只裁工具面、execute 仍放行」；`web_search` Risk::Low + Parallel（固定引擎集合，总开关即授权），`web_fetch` 保持 Medium；计划模式两者放行；系统提示词列出已启用引擎 id / 名称与默认组合，技能段改为「优先 web_search、需要正文再 web_fetch」。
5. **联网页重做（扩展管理 → 联网）**：总控卡（默认关闭；关闭时引擎区禁用并提示「暂不生效」）；国内 / 国际 / 垂直分组清单，每行名称 + 等宽 id + 描述 + 反爬高 / 需国际网络 Badge + Switch；计数 + 全开 / 全关；目录加载 / 失败重试态；脚注说明搜索低风险不逐次确认、web_fetch 中风险、总开关不是系统级断网。删除「联网检索走技能」整段文案；已导入技能数据不自动删除。
6. **兼容**：B-10 的 `web_fetch` 保留；技能驱动搜索口径由 A-29 取代（A-28 技能包附件落盘不受影响）。
7. **附带呈现修复（长工具正文，初版；A-30 已统一为全部即时）**：`settle_tool_execution` 在串行模式遇到 >2000 字符正文时改走 `BodyMode::Instant`（短结果仍保留逐字反馈）。此前 `stream_into` 固定 2 字 / 6ms ≈ 333 字/秒，12KB 技能全文要打 36 秒、20KB 搜索结果要打 60 秒且阻塞工具循环；本次让长结果一次送达，`body_mode_for` 单测锚定阈值（该阈值与单测已在 A-30 移除）。

### 验证

- `cargo test --lib` **235 项全绿**（本轮新增 / 改写的守护：v2 配置 / 旧结构迁移、引擎目录 20 项与分组默认值、IPC 目录序列化契约、白名单与公网守卫、静态 base + 查询参数、查询编码、时间参数、解析器 fixtures、DDG 摘要配对、中转还原、噪声 / 站内导航过滤、URL 规范化与合并排序、默认组合 / prompt note、参数校验、显式引擎解析、20KB 钳制、`search_tool` future Send、长工具正文即时呈现（A-30 已统一，`body_mode_for` 已移除））。
- `cargo check --lib` 0 警告；前端 `npm run typecheck`、`npm run lint`（0/0）、`npm run build` ✅。
- 真实网络 e2e `e2e_web_search_default_combo`（`--ignored`）可选执行：默认组合搜索 + 二次缓存命中。

### 待办

- [x] GUI 验收（用户实测 2026-12-21 通过）：① 清空 kv 后打开联网页 → 总开关关闭；20 引擎（7/9/4），垂直 4 关闭、其余开启；关闭态开关禁用；② 打开总开关 → 会话提问触发 `web_search`（默认三引擎），回答带来源链接；confirm 档搜索不弹审批、web_fetch 仍弹；③ 关闭百度 / DuckDuckGo → 默认组合顺延；全关 → `web_search` 从工具面消失；关闭总开关 → 两个工具都不可用（幻觉调用被 execute 拒绝）；④ 重启后开关状态保留；时间过滤仅在 Google 系 / 搜狗 / DuckDuckGo 的搜索链接上体现。

## 2026-12-21 · 第三十三轮：联网检索改由技能驱动（移除付费 web_search + 技能包附件落盘 A-28）

**目标**：B-10 的 `web_search` 依赖 Tavily / 博查的付费 API Key，与用户「用已导入的 `multi-search-engine` 技能联网」的诉求冲突。该技能 v3.0.4 明确**无需任何 API Key**：方式 A 直接 `web_fetch({url})` 抓 16 引擎搜索页（与方寸阁工具名/参数完全吻合），方式 B 运行技能自带零依赖 `scripts/multi_search.py`。同时修复既有缺陷：zip 技能导入只保留 SKILL.md，`scripts/` / `references/` 全被丢弃、`load_skill` 不返回技能目录 → 方式 B 不可用。

### ZCode 依据（本轮核实）

- 技能装载返回 `<skill_content>` + `Base directory for this skill: <abs path>`（`core/src/tool/handlers/skill.ts:141-154`）；`references/` / `scripts/` 由模型按需 Read / Bash 执行（`docs/design/v2/skill.md:52-89、378-386`）；ZCode 导入技能保留整个技能目录（`docs/external-agent-skills-import.md:30-44`）。
- 该技能不在 ZCode 仓库内（公开 17 引擎指令型血统：联网完全依赖宿主 `web_fetch`；本地库中的 3.0.4 版本另含 scripts/references，SKILL.md 自述）。

### 变更

1. **移除付费 web_search（全链路）**：`agent/tools/web.rs` 删除搜索半区（SearchConfig / Tavily·博查请求与解析 / 来源格式化 / 相关常量与测试），配置收敛为 `WebConfig { fetch_enabled }`（kv `fangcun-web-tools` 只读 `enabled`，历史 `searchApiKey` 字段保留在本地库但不再读取）；`registry` 去掉 `web_search_enabled` 门控与 spec；`describe` / `execute` / `approval_detail` / `plan_mode_allowed` / 系统提示词 / `web_search_test` IPC 全部移除；`web-panel.tsx` 只剩「启用 web_fetch」开关 + 「联网检索走技能」说明（无任何 API Key 输入）。
2. **web_fetch 保留为技能方式 A 的结构性依赖**：工具描述与系统提示词明确「无内置搜索工具——装载已启用的搜索类技能，按其说明用 web_fetch 抓各引擎搜索页 URL（或运行技能包自带聚合脚本）；引用须标注来源 URL」。技能段分口径：有 web_fetch 时按技能说明抓搜索页，无 web_fetch 时保留脚本抓取兜底。
3. **技能包附件落盘（A-28，对标 ZCode base directory）**：
   - `paths.rs` 新增 `skills_dir()`（`data/skills/`，稳定数据随迁移复制）+ `sanitize_skill_id`（`[A-Za-z0-9-_]`、≤80、空回落，防穿越）。
   - `commands.rs::read_skill_zip(path, dest)`：定位并读取 SKILL.md 后**全量解包**到 `data/skills/<id>/`——跳过 `__MACOSX`/目录项，条目路径拒绝绝对路径 / `..` / `.` / 空段 / 盘符（zip-slip 整包拒绝并清理半成品目录），单文件 ≤4MiB、合计 ≤10MiB、文件数 ≤300；`pick_skill_zip(id)` 由前端先生成 skill id 传入；新增 IPC `skill_delete(id)` 清理技能目录。
   - `protocol.rs::SkillRef` 增 `id`（chat-view 映射带上）；`load_skill` 按 id 定位目录，返回技能目录绝对路径（run_command 跑脚本用）与只读附件别名 `<id>/<相对路径>`（read_file 读取），SKILL.md 截断上限 12,000 → 16,000 字符。
   - `read_file` / `grep` 的只读附加根增加 `data/skills/`（仅本轮有启用技能时），复用附件库多根机制。
   - 前端：`pickSkillZip(id)` / `skillDelete`；技能卡片记录 `attachments`（解出文件数），导入 toast 显示「SKILL.md 与 N 个附件」，删除技能时同步清理目录；`Skill.attachments` 类型字段。
4. **兼容说明**：已导入的旧记录只有 SKILL.md（附件在导入时已被丢弃），方式 A 立即可用；方式 B 需重新导入一次 zip 获得脚本目录。

### 验证

- `cargo test --lib` **218 项全绿**（搜索测试移除；新增 zip 解包 3 项：scripts/references 全量落盘、`../evil.txt` 穿越整包拒绝并清理目录、单文件超限拒绝；paths `sanitize_skill_id` 1 项；prompt web 段与 registry/describe 断言按修订口径更新）；`e2e_fetch_public_page_roundtrip`（`--ignored`）仍绿；`cargo check` 0 警告。
- 前端 `npm run typecheck`、`npm run lint`（0 errors / 0 warnings）、`npm run build` ✅。

### 待办

- [x] GUI 验收（2026-12-21 用户实测通过）：① 设置 → 联网 只剩 web_fetch 开关、无 API Key 输入，关闭后下一轮工具面消失；② 重新导入 `multi-search-engine-3.0.4.zip` → `data/skills/<id>/scripts/multi_search.py` 与 references 真实存在，卡片/ toast 显示附件数；③ 会话「查一下 XX 并总结」：模型 load_skill → 方式 A（web_fetch 抓必应/百度搜索页）或方式 B（`python <技能目录>/scripts/multi_search.py ...`）→ 回答带真实来源链接；④ confirm 档 web_fetch 弹外发知情审批、auto/full 放行；⑤ 删除技能后 `data/skills/<id>/` 被清理。



## 2026-12-18 · 第三十二轮：WebFetch / WebSearch 联网工具（B-10）

**目标**：15 个工具全部本地、模型无法联网查资料——个人知识工作台高频场景缺失。新增 `web_fetch`（抓取公开网页转 Markdown）与 `web_search`（可配置搜索源），对标 ZCode WebFetch / WebSearch 的安全口径与结果契约；设置可整体关闭。

### ZCode 依据（本轮源码核实）

- `packages/core/src/tool/handlers/webfetch-*.ts`：URL ≤2000 字符、仅 http/https 且 **HTTP 一律升级 HTTPS**、凭据内嵌拒绝、localhost / `*.localhost` / `*.local` / 无点单标签主机拒绝；字面 IP 必须公网（共享 CIDR 黑名单：0/8、10/8、127/8、100.64/10、169.254/16、172.16/12、192.168/16、192.0.0/24、198.18/15、224/4、240/4 + IPv6 `::`、`::1`、fc00::/7、fe80::/10、ff00::/8、64:ff9b:1::/48、100::/64、2001:2::/48、2001:10::/28、2001:20::/28；IPv4-mapped 与 NAT64 well-known 前缀先解包低 32 位再判定）+ **对域名不做 DNS 预解析**（企业内网 DNS 慢会把公网 URL 挡在 fetch 之前）；重定向手动逐跳 ≤10，自动跟随仅限「无凭据 + https + 公网 + host 仅差 www. + 端口一致」，其余回呈 `REDIRECT DETECTED`；60s 超时、10MiB 上限、UA `*-WebFetch/0.1`、Accept `text/markdown, text/html, */*`、15 分钟 URL 缓存（50MB 容量）；HTML→Markdown 为**手写正则管道**（无 readability / 第三方解析库）：注释与 script/style/noscript 剥除 → h1-h6→`#` → `<a href>`→行内链接 → `<li>`→`- ` → `<br>`→换行 → 块级标签→换行 → 剥残余标签 → 实体解码 → 压空白；text-like MIME 之外失败（`text/*`、`application/json|xml|javascript`、`+json`、`+xml`）。
- `websearch.ts` + `websearch-results.ts`：`allowed_domains` / `blocked_domains` 互斥（同给报错）；输出 = 查询回显 + 结果明细 + 去重来源链接（上限 `MAX_SOURCE_LINKS = 20`）+ `REMINDER: You MUST include the sources above in your response using markdown hyperlinks`。
- 权限：ZCode WebFetch = medium + needsApproval（计划模式按原模式审批，`permission/service.ts:529-533`），WebSearch = low 免审批。
- **裁剪差异（todo 口径）**：① ZCode WebFetch 用小型模型按 `prompt` 提炼——方寸阁直接返回正文让主模型自读（todo 明确「URL→正文提取 markdown」）；② 不做预批准域名免审批清单——todo 明确两工具统一标中风险走审批矩阵（confirm 档逐次询问 = 外发知情，auto / full 放行）；③ ZCode search 走 provider 原生 `web_search_20260209`——仅极少数 anthropic 端点支持，方寸阁按 todo 走可配置搜索 API（Tavily / 博查）。

### 变更

1. **新增 `agent/tools/web.rs`**：
   - `web_fetch`：`validate_url`（上述全部守卫）→ 专用客户端（`redirect(Policy::none())` + UA `fangcun-webfetch/0.1`，与供应商全局 client 隔离防默认自动跟随绕过跨站守卫）→ 逐跳守卫跟随 ≤10 → Content-Length 预检 + **流式累计 10MiB 钳制**（防 length 缺失 / 撒谎）→ text-like MIME 门 → `encoding_rs` 按 charset 解码（GBK/GB2312 中文站点；reqwest 只认 UTF-8）→ HTML→Markdown 管道 → 结果行 `已抓取 {final_url}（{mime}，{KB}{缓存命中}）：` + 正文 → 20KB 钳制（is_char_boundary 回退 + 截断尾注，对齐 grep 口径）。缓存：进程内 `HashMap`，TTL 15min、容量 50MB 超限淘汰最旧，`cache_get/put_with(now)` 注入时钟可测。
   - `web_search`：`search_query` 为工具与设置页测试共用的单一实现——Tavily（`POST /search`，`max_results: 8`）与博查（`POST /v1/web-search`，`count: 8` + `summary: true`）双源，`Authorization: Bearer` 鉴权，`include_domains` / `exclude_domains` 透传（合计上限 16 项），60s 超时，HTTP 非 2xx / 非 JSON 给含响应头的中文诊断；解析为纯函数（Tavily `results[].content` + `answer`、博查 `data.webPages.value[]`，`summary` 优先于 `snippet`）；`format_search_results` 输出查询回显 + 摘要 + 结果明细（前 8 条，标题 / 400 字片段 / URL）+ 去重来源链接（≤20）+ 中文强制引用 REMINDER；整体 20KB 钳制。
   - **regex crate 无反向引用**（`</\1>` 编译期 panic）：script/style/noscript/template/svg/head 成对块剥除改为 `remove_paired_blocks`（开标签正则定位 + 按捕获的标签名临时构造闭标签正则向后配对，无闭标签剥到文末容错）；标题匹配用 `</h\s*[1-6]` 通配闭合层级（良构页面等价）。
2. **注册表接入（`tools/mod.rs` 三处）**：`registry()` 新增 `web_fetch_enabled` / `web_search_enabled` 门控参数（总开关关 → 双双不注册；搜索源未配 → 仅 fetch）；`describe` 两臂——步骤卡 `抓取网页 {host}` / `联网搜索 {query}`，**Risk::Medium + Concurrency::Parallel**（网络只读可并发，与 grep 同组调度；中风险 → B-02 并行组统一审批闸门逐项询问）；`execute` 两臂——web_search 配置现读且 **guard 为语句级作用域绝不跨 await 持 db 锁**（A-24 锁纪律）。
3. **审批与计划模式（`loop.rs`）**：`approval_detail` 新增外发知情卡（fetch：目标 URL + 「请求将发送到本地网络之外」；search：查询词 + 第三方搜索服务 + 域名过滤清单）；`plan_mode_allowed` 放行两工具（只读外发探索，仍受审批矩阵约束，对标 ZCode plan 按原模式审批）；`ENTER_PLAN_TEXT` 措辞去穷举（避免轮中进入计划模式时模型据旧清单误判 web 工具不可用）。
4. **系统提示词（`prompt.rs`）**：`PromptContext` 增 `web_fetch_enabled` / `web_search_enabled`；`# 环境` 增联网行（四态：双开 / 仅 fetch（注明 search 未配置）/ 仅 search / 无行）+ 「引用网络内容必须以 Markdown 链接标注来源 URL」纪律；技能段分口径——有专用网页工具时「优先 web_fetch / web_search」，否则保留「脚本抓取 + 不要因缺少专用网页工具拒绝执行技能流程」；计划模式只读清单按联网面动态补齐。
5. **设置 → 联网（新分区）**：`settings-page.tsx` SECTIONS 扩展管理组加 `{ id: "web", name: "联网", icon: Globe }`（`SettingsSectionId` 同步，`openSettings("web")` 直达可用）；新 `components/settings/extension/web-panel.tsx`——启用总开关（关闭后两工具移出工具面、搜索源配置保留）、搜索源 PopoverSelect（Tavily / 博查）、API Key、端点覆盖（自建代理）、「测试搜索」按钮（真实调用探针查询，镜像 MCP 同步按钮的「配置页真实握手」先例）；持久化 `useLocalState("fangcun-web-tools")`，**kv 为权威、后端轮首现读**（改动下一轮即时生效，与 MCP 同构）。
6. **新 IPC `web_search_test`**（`commands.rs` + `lib.rs` + `tauri.ts::webSearchTest`）：按当前配置真实搜索一次，返回 `{ ok, latencyMs, count, message }`；未配置给「请先填写搜索 API Key」。

### 验证

- `cargo test --lib` **218 项全绿**（新增 13 项：URL 守卫 11 组断言〔升级 / 长度 / 协议 / 凭据 / localhost / 单标签 / v4 私网 10 段 / v6 特殊段与 `::ffff:7f00:1`、`64:ff9b::7f00:1` 变体〕、重定向同站跟随跨站拒绝、HTML→Markdown 结构提取、实体解码含非法 / 控制字符、MIME 门、缓存 TTL + 容量淘汰、20KB 钳制多字节安全、域过滤互斥、Tavily / 博查解析 fixture、来源链接去重上限 20、配置门控三态）；`e2e_fetch_public_page_roundtrip`（`--ignored` 本机跑）：真实抓取 example.com（http→https 升级 + 正文提取 + 来源行）→ 第二次调用缓存命中 → `127.0.0.1` 在工具入口即被 SSRF 守卫拒绝（无网络请求）。
- `cargo check` 0 警告；前端 `npm run typecheck`、`npm run lint`（0 errors / 0 warnings）、`npm run build` ✅。
- 门控回归：`registry` 门控三态（仅 fetch / 仅 search / 全关）单测覆盖；`plan_mode_allowed` web 用例入既有矩阵测试。

### 待办

- [ ] GUI 验收：①「查一下 XX 官方文档并总结」回答引用真实网页且带来源 URL（时间线出现「联网搜索 / 抓取网页」步骤卡）；② confirm 档每次联网操作弹审批卡（含外发知情说明），auto / full 放行；③ 设置 → 联网 关闭总开关后下一轮工具面无 web_fetch / web_search，重新开启即恢复；④ 未配搜索源时 web_search 给「未配置搜索源」明确提示，web_fetch 不受影响；⑤ 「测试搜索」按钮在 Key 正确 / 错误两种情况下分别给成功与可操作错误 toast。

## 2026-12-18 · 第三十一轮：过程时间线空白 + 交付文件契约/引用预览

**目标**：修复 A-26 GUI 验收发现的两个问题：① 工作过程时间线的思考 / 说明 / 工具 / 技能 / 命令正文被空白撑开；② 无项目会话模型声称生成 `今日大事件速览_2026-12-18.md`，实际只写了 temp 脚本，文件不可预览、产出为空。

### 根因

1. **过程空白**：`process-timeline.tsx` 的 `ScrollFollowBox`（`max-h-[220px]`）+ `NarrationText` / 思考 / 技能 / 工具 / command 输出直接渲染 `step.text`，`whitespace-pre-wrap` 保留空串 / 纯空白 / 首尾空行；流式贴底把前导空行顶到视口上方，形成大段空白。布局本身没有 `justify-between` / `flex-1` / `min-h` 拉伸（已逐行核实）。
2. **缺失文件**：运行库（`target/debug/data/sanctum.db` + WAL）显示该轮 scratch 只有 `temp/probe.py`、`temp/fetch_news.py`、`temp/verify.py`、`temp/verify2.py`、`temp/news_out.txt`、`temp/news_raw.json`；5 个 `file_write` 步骤全部 `temporary=true`，**没有任何 `.md` 的 `write_file` 入参**，命令步骤也没有 shell 重定向。最终回答里的「完整带链接版：`今日大事件速览_2026-12-18.md`」是反引号行内代码，不是链接；`MdLite` 行内代码无点击语义，本地 Markdown 链接也只 `target="_blank"`。`extractArtifactRounds` 因 `written.length > 0` 直接跳过回答兜底，产出页为空。**该文件客观上不存在，模型是虚假声明。**

### 变更

1. **过程正文清洗**：新增 `cleanStepText`（去首尾空行，流式中只去前导；保留内部空行 / 首行缩进），应用到 `NarrationText`、思考、技能/工具、command 输出与 `SteerNote`；空正文不渲染详情盒；`ScrollFollowBox` 仅在内容溢出且 `stickRef` 贴底时跟随，effect 依赖 `[children, streaming]`。
2. **交付文件契约（`agent/prompt.rs`）**：新增 `# 交付文件契约`——交付文件必须用 `write_file` 写入工作区（相对路径，`temporary` 不设）；不要用 `run_command` 的 shell 重定向 / `Set-Content` / `Out-File` 生成交付文件；只有写入成功才能声称「已生成 / 已写入」；未实际写入时明确说「尚未生成文件」，不给出文件名或可点击引用。
3. **文件引用可点击**：新增 `desktop/apps/desktop/src/lib/file-ref.ts`（`fileRefPath` / `extractFileRefs` / `hasFileClaim` / `normalizeFileRef`）；`MdLite` 新增可选 `onOpenFile`，用 `FileRefContext` 把行内代码中的文件引用与本地 Markdown 链接路由到 `openWorkspaceFile`（有项目 → `fs_preview_file`，无项目 → `scratch_preview_file`）；无 `onOpenFile` 的知识库文档预览完全不变，外部链接仍新窗口打开。
4. **虚假声明提示**：`MessageRow` 对 completed assistant 消息解析回答中的文件引用，与 `process.steps` 的 `file_write` 路径比对；命中「已生成 / 已写入 / 已保存…」声明词且有缺失时，在回答下方显示事实警告「本轮回答提到的文件没有实际写入记录」，点击文件名会得到「文件不存在」。
5. **产出兜底**：`extractArtifactRounds` 在「全部写入被判为 process」时，只有存在非 `temporary` 真实文件才保持「不回退围栏」；纯临时脚本轮次落回回答代码围栏解析，避免整轮产出被吞掉。

### 验证

- `cargo test --lib` **205 项全绿**（新增交付文件契约单测）；`cargo check` 0 警告。
- 前端 `npm run typecheck`、`npm run lint`（0 errors / 0 warnings）、`npm run build` ✅。

### 待办

- [x] GUI 验收（2026-12-18 用户实测通过）：① 复现截图场景，思考 / 说明 / 工具 / 技能 / 命令含前导或尾部空行时不再出现上下大段空白；长输出仍限高内滚，流式贴底且用户上滚不被拽回。② 无项目会话要求生成 `README.md` → 模型走 `write_file`，产出页出现，最终回答的文件引用可点击并经 scratch 预览。③ 打开本次旧消息：点击缺失的 `.md` → 抽屉显示「文件不存在」，回答下方出现「没有实际写入记录」警告。④ 只有临时写入 + 回答含代码围栏的轮次，产出页能回退展示围栏；有真实非临时文件时仍只展示真实文件。⑤ 外部链接 / 知识库文档预览不受影响。
- 缺失的 `今日大事件速览_2026-12-18.md` **无法从旧会话恢复**（DB/WAL 证明从未写入）；可让模型基于仍保留在 scratch 的 `temp/news_out.txt` / `temp/news_raw.json`，用 `write_file` 重新生成。
- `run_command` 用 shell 写文件仍不会自动进入 `written`；本轮通过提示词禁止用 shell 写交付文件，工作区新增文件自动扫描留作后续增强。

## 2026-12-18 · 第三十轮：无项目会话临时工作区（SKILL / 命令工具去项目门控）

**目标**：修复无项目会话装载 `multi-search-engine` 等技能后，模型回答「本会话环境未关联项目工作区，文件与命令工具不可用」的问题。SKILL 装载本身从未受项目限制（`load_skill` 只看 `has_skills`，`tools/mod.rs:354-366、904-940`），被门控的是技能需要的文件 / 命令能力：无项目 → `workspaceRoots=[]` → `has_workspace=false`（`loop.rs:1465`）→ 文件 / 命令工具不注册（`tools/mod.rs:186-242、316-330`），`run_command_tool` 还有第二道空工作区守卫（`tools/mod.rs:850`），系统提示词直接写「不可用」（`prompt.rs:37-55`）。

### ZCode 依据（本轮核实）

- `core/src/tool/handlers/index.ts:243-360` `registerBuiltInTools` **无条件注册** Bash/Read/Write/Edit/Glob/Grep；全仓无 `hasWorkspace` / `toolAvailability` / `projectRequired` 门控（Skill 仅受 `includeSkill` 控制）。
- `core/src/runtime/agent-runtime.ts:381,400`：`workingDirectory = config.workingDirectory ?? "."`，`workspaceRoot = workingDirectory`；桌面端无项目时使用固定 conversation backing workspace `<dataBaseDir>/.zcode/workspace/default`（`packages/services/src/paths.ts:94-97`），启动注释明确「UI 可以没有项目，但 Agent 必须始终有真实 cwd」（`packages/desktop/src/main/startupWorkspace.ts:136-144`）。
- `core/src/tool/handlers/bash.ts:549-552`：Bash 默认 cwd = 会话 workingDirectory。
- `core/src/tool/handlers/skill.ts:144-150,218-221`：技能返回 base directory，脚本由模型用 Bash 执行。

### 设计与变更

1. **会话临时工作区（`paths.rs`）**：`agent_scratch_dir` 生成 `<R>/cache/agent-scratch/<sanitized>`（只保留 ASCII 字母数字 / `-` / `_`，上限 80，空 id 回落 `session`，防路径穿越）；`remove_agent_scratch` 在会话删除时清理，`db_delete_session` 的 DB 操作结束后调用（失败不阻塞删除）。
2. **轮首注入（`agent/loop.rs`，A-26 核心）**：`run_agent_turn` 改为按值接收 `AgentRunInput`（唯一调用方 `commands::agent_run` 传所有权）；`workspace_roots` 为空（含空白根）时创建会话临时工作区并 push 为完整工作区根，记 `scratch_workspace` 传给提示词。`has_workspace` 随之为 true，文件 / 命令工具按既有注册表自然恢复；注册条件仍是「存在可用工作区根」，scratch 创建失败时降级为仅附件只读，而不是暴露一个必然报错的命令工具。
3. **命令默认 cwd（`tools/mod.rs` + `loop.rs`）**：新增 `resolve_command_cwd`——显式 `cwd` 复用 `normalize_rel` + 「首个包含该子目录的根」+ `canonicalize` 包含校验；未传 `cwd` 时使用第一个有效工作区根，修复此前继承应用进程 cwd、与工具描述不符的既有缺陷。`run_command_tool` 删除重复校验；审批卡新增「工作目录」行（无项目会话即会话临时工作区）。
4. **系统提示词（`prompt.rs`）**：无项目会话改为「未关联项目工作区；已自动启用会话临时工作区：`<path>`（文件与命令工具均可用，路径用相对临时工作区的相对路径；临时产物仅在本会话有效…）」；终端行按 scratch / 项目 / 无目录三种情况分口径；技能段补充「脚本先用 `write_file` 在工作区落盘再 `run_command` 执行（curl / Invoke-WebRequest / python / node）；技能包附属文件不会自动落盘；不要因缺少专用网页工具而拒绝执行技能流程」。
5. **预览与会话清理（`commands.rs` / `lib.rs`）**：抽出 `preview_file_in`（`normalize_rel` + `resolve_workspace_file` + `build_preview`）；新增 IPC `scratch_preview_file(sessionId, relPath)`，只暴露该会话自己的 scratch。前端 `tauri.ts` 增 `scratchPreviewFile`；`openWorkspaceFile` 在项目 roots 为空时改走 scratch 预览（不再弹「未关联项目工作区」），有项目时行为不变；抽屉文件页签空态与 `/run` 指令文案同步补充「会话临时工作区」。
6. **裁剪说明**：ZCode 使用全局共享 conversation workspace；方寸阁按用户决策改为**每会话隔离**的 `cache/agent-scratch/<session>`，便于并行会话与删除清理。核心不变量与 ZCode 一致：**Agent 永远有真实 cwd，工具不按项目门控**。

### 验证

- `cargo test --lib` **204 项全绿**（新增 5 项：scratch 目录名清洗 / 注入三态 / 命令默认 cwd / scratch 提示词）；`cargo check` 0 警告。
- 前端 `npm run typecheck`、`npm run lint`（0 errors / 0 warnings）、`npm run build` ✅。

### 待办

- [x] GUI 验收（2026-12-18 用户实测通过）：① 无项目会话装载技能后 `load_skill` 成功、`run_command` 落在 `cache/agent-scratch/<sid>`、写脚本 / 执行 / 产出预览正常；② 删除会话后 scratch 目录消失；③ 有项目会话 `run_command` 不传 cwd 在项目根执行、审批卡显示工作目录；④ 计划模式（只读命令放行 / 写操作拒绝）与带附件会话回归；⑤ 队列 / steer 不受影响。
- 已知边界：不新增 WebFetch/WebSearch（B-10）；技能包 zip 仍只保留 SKILL.md，依赖包内脚本的技能需模型按正文用 `write_file` 重建；完整技能包材料化（ZCode 式技能目录 + baseDirectory）留作后续。

## 2026-12-18 · 第二十九轮：B-04 运行中追加输入（steering / 排队）

**目标**：todo B-04（阶段 2 第三项）。现状 busy 时发送被直接丢弃（`composer.tsx` 的 `send()` 开头 `if (busy) return`），想补充约束只能中断重来。对标 ZCode `core/runtime/methods/steering.ts`（`steerTurn` / `drainPendingInput` / `fallbackPendingGuidesToQueue`）、`prompt-admission.ts`（busy 路由）、`turn-tools.ts:352` / `turn-stop.ts:207`（guide 两个注入边界）、`bootstrap/src/zcode-protocol-v4/queue-auto-drain.ts`（队列自动提升闸门）与 TUI `app-submit.ts` / `app-queued-inputs.tsx`（排队输入不进 transcript、输入框上方队列条），落地「排队 + 追加强调」双通道。

### ZCode 依据与架构裁剪

- **双通道语义**：排队（queue）是「下一轮独立执行」，guide 是「注入当前轮下一个模型步」。ZCode 两者共用一个 `pendingInputs` 数组、`delivery` 是唯一车道判据；busy 时普通 Enter 缺省为 queue，显式 `queueDelivery:"guide"`（Desktop 由 Ctrl/Cmd+Enter 切换 followupMode）才走 guide。
- **guide 注入边界只有两处**：完整 tool batch 之后、text-only 收尾之前（有 guide 则不结束本轮，assistant 已送达、guide 以 user 轮续跑）。流重试 / 输出续写 / 上下文超限恢复不经过这两个点，结构性保证「重试不出队」。
- **guide 降级**：轮末仍未注入（已停止 / 无边界）时原地改投 queue，不丢输入（ZCode `guide.noToolBoundary` / `guide.turnInterrupted`）。
- **队列自动提升**：ZCode 唯一闸门 `autoDrain && queued && !busy`；`TurnComplete(cancelled)` / `TurnError` 都会把队列置为暂停（保留全部项）。本项据此定「仅正常完成自动出队；中断 / 出错 / 计划被拒 / 刷新不自动」。
- **裁剪 ①（有意增强）**：ZCode 队列本体不落库（进程死亡即丢，靠 session_input 账本对账）；方寸阁 todo 明确要求「队列随会话落库、刷新不丢」→ 队列存 `Session.queue`，随 `db_save_sessions` 的 session.data 镜像持久化，零 schema 迁移、随会话删除级联。
- **裁剪 ②**：不做 ZCode `sendQueuedNow` 的抢占（stop + 等 idle + 重发同一输入）——生成中点「立即发送」改为「立即追加」（guide，无内容损失）；空闲时「立即发送」才开新轮。
- **裁剪 ③**：带附件 / 引用的输入不走 guide（对齐 ZCode `canSteer` 要求 `attachments === undefined`），自动降级排队并提示。

### 变更清单

1. **后端 guide 通道**：`AgentEntry` 增 `steer_tx`（与 confirm 通道同构，轮末随注册表回收）；新 IPC `agent_steer(sessionId, id, text) -> bool`（无进行中轮次 / 已取消 / 空内容 / 超 200K 字节返回 false，调用方保留为排队）；`protocol.rs` 增 `steer.drained` 事件与 `MAX_STEER_INPUT_BYTES`。
2. **循环注入（`agent/loop.rs`）**：`TurnCtx` 增 `steer_rx` + `inject_steer_inputs()`（按到达顺序写入 `ModelMessage::User`，`steer_prompt` 中文镜像 ZCode `user_steer` 前缀/后缀，然后发 `steer.drained`）；两个边界——完整工具批次后、text-only 收尾前（后者先 `answer.retract` 折起已流式正文、assistant 入史、`continue` 续跑本轮）。
3. **投影**：Anthropic 投影把 tool result 之后**连续多条** user 文本全部折叠进同一 user 消息（原实现只折叠一条；同批次多条 guide 需要）；新增投影单测 `guide_after_tool_batch_projection`（Anthropic 两消息 / OpenAI 四条）。
4. **前端数据层**：`QueuedInput {id,text,refs,createdAt,mode}`、`Session.queue`、`ChatMessage.steer`；`normalizeSession` 归一排队项（刷新后 guide 等待态按 queue 处理、上限 20 条）；store 新增 `getSession`（最新快照）/ `enqueueInput` / `removeQueuedInput` / `setQueuedInputMode` / `insertMessageBefore`，全部走 sessions 脏标记镜像落库。
5. **前端 IPC / 事件**：`tauri.ts` 新增 `agentSteer`；`ProcessEventType` 增 `steer.drained`，桥接层分流给 `onSteerDrained`；`ProcessFlowProvider` 增 `generatingRef` / `getGeneratingSessionIds()`（队列泵读最新并发数，不依赖渲染闭包）。
6. **发送链路（`composer.tsx` + `chat-view.tsx`）**：去掉 busy 丢弃——Enter 排队、Ctrl/Cmd+Enter 追加强调；生成中有草稿时同时出现「排队发送」与停止钮；`ComposerHandle.setDraft` 供队列项编辑回填。`runStream` 重构为 `runTurn(target, ...)`：目标会话 / 供应商模型 / 模式 / 计划 / 思考 / 工作区全部显式化，后台会话也能发起轮次；上下文用量与 `lastTodos` 按目标会话现读。发送 / autoStart / 重试 / 队列出队四个入口统一走 `runTurn`。
7. **队列泵与轮末收口**：正常完成 → `queueMicrotask` 出队首（先等消息状态提交，避免用未落定的历史构建下一轮；并行上限按最新生成数判断；发送前做与手动发送同口径的压缩预检）；中断 / 出错 / 空回复 / 计划被拒 → 队列保留不自动。未注入的 guide 在轮末原地降级 queue（用本轮 drained id 集合兜底 store 提交时序）。
8. **guide 呈现（按验收反馈修订）**：`steer.drained` → 出队 + 在**工作过程时间线**里按注入时刻创建一个 `steer` 步骤（`用户追加要求`：品牌色虚线块直接展示原文，前后步骤顺序即真实发生顺序），不再另起「原提问下方」的用户气泡；原文同时记到消息 `steers`，`buildTurns` 在下一轮回放时按真实时序补一条 user 轮，`messageTokens` 计入上下文估算。新增 `StepKind = "steer"`（标签 / 图标 / 专用渲染）。
9. **队列条 UI**：新增 `components/chat/queue-bar.tsx`，位于 composer 上方（同 46rem 宽度、最多 3 条可见 + 计数、内部滚动）；行操作 = 编辑（回填输入框）/ 立即发送（生成中为「立即追加」）/ 删除；头部按状态提示「本轮结束后自动发送」或「队列已暂停」。

### 验证

- `cargo test --lib` **199 项全绿**（新增 `guide_after_tool_batch_projection`）；`cargo check` 0 警告。
- 前端 `npm run typecheck`、`npm run lint`（0 errors / 0 warnings）、`npm run build` ✅。

### 待办

- [x] GUI 人工验收（2026-12-18 用户实测通过）：① 生成中 Enter 发「改用中文注释」→ 队列条出现，本轮正常结束后自动开新轮并执行；② 生成中 Ctrl+Enter → 队列条「追加」→ 下一个工具步位置出现「用户追加要求」时间线条目（不出现新的用户气泡），回答纳入要求；③ 停止 / 出错后队列保留且不自动，刷新后队列条仍在、点「立即发送」可执行；④ 队列项可编辑回填 / 删除；⑤ 带附件 token 的输入在 busy 时 Ctrl+Enter 自动降级排队并提示；⑥ 两会话并行时后台会话正常完成后自动执行其队首。
- 下一项：阶段 3 的 B-05 检查点 / 回溯 / 会话 fork（或按需先做 B-10）。

## 2026-12-18 · 第二十八轮：B-02 工具并行执行调度（2026-12-18 验收通过）

**目标**：todo B-02（阶段 2 第二项）。现状 `execute_batch` 逐个串行执行 tool call，模型同批发多个独立 read_file / grep 时延迟线性叠加。对标 ZCode `tool/scheduler.ts` / `tool/executor/batch-runner.ts` / `runtime/methods/tools.ts`，在方寸阁落地「组间串行、组内并发、结果保序」。

### ZCode 依据与架构裁剪

- 分组：ZCode 按元数据 `destructive → concurrentSafe → readOnly → sideEffectScope:"none"` 判定 `canRunInParallel`；连续可并行项凑组，串行项单独成组，`maxConcurrency` 默认 10，组间串行、组内 `Promise.allSettled`，结果按输入顺序返回。当前工具调用无依赖边（ZCode `scheduleTools` 也恒传 `dependsOn: []`），故本项目不做拓扑排序，线性扫描即可。
- 工具声明：Read/Glob/Grep 并发安全；Bash/Edit/Write 串行（Bash 即使命令静态只读也不改变调度）；MCP `concurrentSafe = readOnlyHint || idempotentHint`。
- 裁剪：① 不新增 `batch_start/batch_complete` 事件——步骤 payload 携带 `parallel / batchId / batchSize`，前端按步聚合，避免 reducer 协议扩张；② ZCode 每调用独立审批（broker 按 toolCallId 路由），本项目是单会话单审批通道，故并行组改为「执行前统一闸门」（逐项建卡 + 计划闸门 + 审批，全部落定后才开始执行）；③ 并行组正文一次送达，不做逐字假流式（否则 N 份长结果重新排队，抵消并发收益）；④ `load_skill` 纯内存装载无收益且会打散时间线「查阅组」，定为串行。

### 变更清单

1. **工具注册表**（`agent/tools/mod.rs`）：新增 `Concurrency { Parallel, Serial }` 与 `Descriptor.concurrency`；逐工具声明（list_files / glob / grep / read_file / kb_list / kb_search / MCP readOnlyHint → Parallel；write_file / edit_file / run_command / 控制类 / load_skill → Serial）。
2. **批次调度**（`agent/loop.rs`）：`plan_tool_groups` 纯函数（连续只读成组、长度 1 降级串行、满 `MAX_PARALLEL_TOOLS = 10` 分波、未知工具屏障）；`execute_batch` 改为按组推进并维护 `completed` 位图，Abort 时统一 `fill_uncompleted` 补齐（严格配对）。新增 `execute_serial_call`（原逐调用逻辑）与 `execute_parallel_group`（统一闸门 → `futures_util::future::join_all` 组内并发 → 按模型顺序落 payload / 写入登记 / 正文 / 历史）；并行项用 `Instant` 单独计时，`finish_step_with_duration` 显式写实测耗时（不掺调度 / 呈现时间）。
3. **审批矩阵修复**：抽出 `approval_required(mode, risk)`——低风险一律放行（此前 confirm 档连 read_file 都弹审批，与 architecture §6.5 及 ZCode `needsApproval:false` 不一致）；中风险仅 confirm 询问，高风险 confirm/auto 询问，full 全放行。
4. **前端并行呈现**：`StepPayload` 增 `parallel / batchId / batchSize`（随消息持久化）；时间线组头显示「并行」徽标，含并行步骤的组按墙钟区间（最大结束 − 最小开始）计时而非求和；`liveActivity` 改为全部步骤文本长度之和 + 运行中步骤数，修复并行批次非末尾步骤增长时自动吸底不触发。
5. **自查修复**：分组 `flush` 长度 1 分支未清空游程（`[P,S,P,P]` 会生成 `Parallel([0,2,3])`）→ 补回归测试；并行组内部与 `execute_batch` 双重补结果 → 收敛为单一出口；分组预计算 describe 仅用于并发声明，执行时重算，避免同批前序写入影响 write_file 的「新建 / 重写」判定。

### 验证

- `cargo check --lib` 0 警告；`cargo test --lib` **198 项全绿**（新增 6 项：连续只读并行 / 单项降级 / 10 项分波 / 未知工具屏障 / 单项游程不泄漏 / 审批九宫格；`describe` 断言补充并发声明）。
- 前端 `npm run typecheck`、`npm run lint`（0/0）、`npm run build` ✅。

### 待办

- [x] GUI 人工验收：① 同批 3 个 read_file + 1 个 grep——组头出现「并行」，步骤同时运行，耗时 ≈ 最慢一项；刷新后徽标仍在；② 含 write_file 的批次只读部分并行、写入仍串行且审批顺序与模型调用顺序一致；③ confirm 档读取类工具不再逐次弹审批，写文件仍询问（2026-12-18 用户实测通过）。
- 下一项：阶段 2 第三项 B-04 运行中追加输入（本次未开始）。

## 2026-12-18 · 第二十七轮：B-01 模型请求错误重试 + 退避 + 流中断恢复（2026-12-18 验收通过）

**目标**：todo B-01（阶段 2 第一项）。现状除 Anthropic 思考签名的一次性特殊重试外没有任何重试：网络抖动 / 限流 / 5xx 直接把错误抛给用户；流被提前关闭（无 `[DONE]` / `message_stop`）甚至被当成正常结束；没有 `Retry-After` 处理。对标 ZCode `adapters/src/model/retry-policy.ts`、`runner-retry.ts`、`failure-classifier.ts`、`failure-inspection.ts`、`stream-idle-timeout.ts` 与 `core/runtime/methods/streaming-recovery.ts`，按方寸阁架构裁剪。

### 架构裁剪依据

- 方寸阁没有流式工具执行：工具只在模型步**成功结束**后执行，失败步从未写入 `ctx.history`——部分 tool_call 不会落盘。因此 ZCode 的「adapter 输出前重试」与「core 输出后丢弃 tail 重开」可合并为一层：任何失败都整步重放同一份 `request.messages`，锚点即历史末尾（最近已提交工具结果），无需额外快照。
- 已流出的部分正文 / 思考由后端计数，经 `answer.reset` 事件让前端整段丢弃后重放（对标 ZCode `stream_recovery_tail_discarded`）。
- 不引入 ZCode 的厂商业务码映射表（1302 / 1261 等）、鉴权刷新、off-peak 排队、empty-completion 重试、Selection fallback：超出个人本地工作台 B-01 范围。

### 变更清单

1. **后端 `net/retry.rs`（新模块）**：`RetryPolicy`（默认 10 次重试 / 2s 基础 ×2 / 60s 封顶 / equal jitter 50%~100%）；`FailureKind` + `classify_http_failure`（顺序对齐 ZCode：408→429→529→401/403→400/422（先查超窗）→通用超窗→≥500→其余不可重试）、`classify_transport_error`（timeout / TLS / connect-body-decode / request）、`classify_stream_failure`（超窗 / 限流 / 过载 / 鉴权 / 内容策略 / 服务端 / 超时 / 网络）；`parse_retry_after`（`retry-after-ms` 优先、秒与 HTTP-date、`x-should-retry: false|0` 只抑制等待）；`retry_delay`（Retry-After ≤5min 或小于未封顶退避时优先，正向抖动 ≤20% 且 ≤5s；本地退避抖动 50%~100%）；`resolve_stream_idle_timeout`（600s + 30s/次）；`stream_end_is_premature`（OpenAI 无 `[DONE]` 且无 `finish_reason`；Anthropic 无 `message_stop`）
2. **后端 `net.rs`**：`stream_model_step` 扩为真正重试循环（签名修复不占预算；每次 attempt 统计已流出字符；可取消退避；耗尽返回「已自动重试 N 次仍失败」）；`stream_attempt` 先读 headers 再消费 body 取 `Retry-After`，非 2xx / send 失败 / 流读取失败 / 流内 error 事件统一分类；`parse_sse_stream` 新增流空闲超时（`Notify` 即时打断读取）、`[DONE]` / `message_stop` 提前收口、提前 EOF 判定，Anthropic error 事件补提取 message/type；`error_detail` 补读 `code` / `type`（超窗只给 code 的供应商也能进 reactive 恢复）；新增 `notify` 参数（主循环传 ctx.notify，辅助请求为 None）
3. **后端 `loop.rs` + `protocol.rs`**：`StepStreamEvent::Retry` → `answer.reset`（丢弃部分输出）+ 新步骤 kind `retry`（`请求失败，第 N/M 次重试`，payload 含 attempt / delay / reason / status / discardedChars / error）；stepId 用轮级 `AtomicU32` 保证唯一（ToolsUnsupported 会回退模型步序号）
4. **前端**：`StepKind` 增 `retry`（标签「自动重试」/ 图标 RotateCw / 行式条目，展开显示原因、等待、HTTP 状态与已丢弃字数）；**连续重试在 `buildEntries` 聚合为「已自动重试 N 次」组**（行内汇总去重原因 + 总等待，展开逐条看「第 N/M 次重试」，避免同类行刷屏）；`ProcessEventType` 增 `answer.reset`，桥接层调 `onReset`；`runStream` 的 `onReset` 清空正文与 reasoning、收口当前思考条目并递增序号（后续 reasoning 另开条目）
5. **依赖**：新增 `httpdate = "1"`（Retry-After 的 HTTP-date 形态，无传递依赖），`Cargo.lock` 同步

### 验证

- `cargo test --lib` 192 项全绿（新增 11 项）：`net/retry.rs` 7 项纯函数（HTTP/流内分类、退避序列与封顶、Retry-After 优先级与正向抖动、秒/毫秒/HTTP-date/`x-should-retry` 解析、空闲超时递增、提前结束判据）；`net.rs` 4 项本地假端点（标准库 `TcpListener`，零新 dev-dependency）——429 + `Retry-After: 0` 后重试成功、部分输出 7 字丢弃后重试成功、401 只请求一次且无重试事件、退避被取消 Notify 立即打断
- `cargo check` 0 warning；前端 `npm run typecheck` / `npm run lint`（0/0）/ `npm run build` ✅

### 待办

- [x] GUI 人工验收：错误 API Key 直接错误卡（无 retry 步骤）；429 / 限流按 Retry-After 等待后继续；生成中断网约 5s 恢复且部分输出被清空后重放、无重复片段；自动重试耗尽后错误卡含「已自动重试 N 次仍失败」，既有「重试」按钮可用（2026-12-18 用户实测通过；连续重试已按「已自动重试 N 次」组收敛）
- [ ] B-01 收口后继续阶段 2：B-02 工具并行调度、B-04 运行中追加输入

---

## 2026-12-18 · 第二十六轮：A-04 + B-03 上下文压缩体系（模型摘要 + microcompact + 超窗重试 + 熔断）

**目标**：todo A-04+B-03（阶段 1 收尾）。现状摘要为确定性抽取式拼接、无轮内压力管理（超窗直接抛错）、无熔断。对标 ZCode（`packages/core/src/compact/*`、`runtime/methods/compact*`、`microcompact.ts`、`turn-loop.ts`、`model-errors.ts`）四机制复刻，按方寸阁架构裁剪。

### 架构裁剪依据

- 方寸阁跨轮历史不含工具往返全文（每轮 `agent_run` 由前端传 turns，轮内 `ctx.history` 轮末丢弃）→ ZCode 式「跨轮投影 microcompact」无对象，**主战场是轮内 Tool 消息**（对应 ZCode MidTurn phase）；直接替换内存历史，无需投影层
- 前端已无独立流式通道（streamChat 早已并入 agent 循环）→ 摘要辅助请求在后端发起，复用 `stream_model_step`（对标 `compact-summary-model-request.ts` + A-02 `vision_transcribe` 先例）
- 用户已确认：模型摘要失败（重试 1 次）回退确定性摘要，压缩永不失败阻断

### 变更清单

1. **后端 `net.rs`**：`aux_model_request`（System+User 两消息、无工具面、整体 120s 超时，`maxOutput` 经模型配置覆盖生效）；`AuxUsage`（camelCase serde）；`is_context_exceeded`（14 个双语 markers，只收录明确指向上下文长度的形态——裸「too large」等宽泛词不收录防误判）
2. **后端 `commands.rs` + `lib.rs`**：新 IPC `agent_aux_request`——operation 白名单（当前仅 `compact`），system 提示词由后端按 operation 提供（单一事实源，与 reactive 恢复共用 `agent/compact.rs` 常量）；usage 随结果返回供来源记账；后续 B-12 会话标题在此续编
3. **后端 `agent/compact.rs`（新模块）**：`COMPACT_SUMMARY_SYSTEM_PROMPT`（中文 5 节结构：任务与意图（用户指令逐字保留）/ 关键结论与决定 / 涉及文件与产物 / 错误与修复 / 未完成事项与下一步；对标 ZCode prompt.ts 9 节精简）；`microcompact_history`（压力 ≥ 窗口 85% 触发，assistant(tool_calls)+其全部 tool result 分组、保留最近 3 组、Tool 整体替换占位行 `[旧工具结果已清理] 工具名(入参摘要)·原结果约 N tokens`、tool_call_id 保留、节省 <256 tokens 放弃）；`reactive_keep_start`（保留最近 2 组工具往返，组不足退最后一条 User）；`render_history_for_summary`（全消息形状渲染、单条 2000 字符截断）
4. **后端 `loop.rs`**：每模型步请求前 microcompact 压力检查（真实 `last_prompt_tokens` 与历史估算取大者，宁多压不欠压）；`StepError::Failed` 且超窗时 reactive 恢复——先 microcompact（不占摘要次数）→ 辅助请求摘要早前历史（保留 System 前缀 + 摘要以 user 消息回填）→ 重试本步；每模型步限 1 次（对标 reactiveCompactAttemptedInCurrentModelStep，请求成功即重置）+ 每轮摘要限 2 次，恢复失败原错误照常上抛；压缩动作发 `compact` 步骤卡（kind=compact，payload 带触发方式 / 前后 tokens / 清理条数，即开即收）
5. **前端 `context-compact.ts`**：`planCompaction` 异步化——拆 `selectCompactionScope`（纯同步范围选择）+ `generateSummaryText`（`agentAuxRequest` 模型摘要；输入单条 2000 字符截断、整体超窗 60% 从最早轮丢弃重试 ≤2 次、输出 <60 字符视为无效）；失败回退 `buildSummaryText` 确定性摘要；`compaction.source`（model / fallback）+ `compaction.usage` 记账
6. **前端 `context-usage.ts`**：锚点查找排除 compaction 消息——摘要消息带 stats（压缩请求用量）后不排除会被误当上下文锚点导致用量爆表（关键坑点）
7. **前端 `chat-view.tsx`**：`compactContext` 异步化（手动 /compact 路径 await 模型摘要数秒；auto 路径 fire-and-forget）；熔断 rapid-refill breaker——触发时距上次压缩 <2 轮再触阈值 streak+1（否则归 0），连续 3 次 → 停 auto + warning toast（仅提示一次），手动压缩成功重置计数；计数 / 提示标记按会话隔离（A-18 并行）；CompactionCard 展示「模型摘要 / 回退摘要」+ 压缩请求用量（↑↓ 分列）
8. **前端 `process-flow/types.ts` + `process-timeline.tsx` + `tauri.ts`**：StepKind 增 `compact`（图标 Scissors，标签「上下文压缩」，行标签附 tokens 前后变化，独立条目不进读/写/命令组）；`agentAuxRequest` IPC 桥

### 修订（2026-12-18 用户实测反馈）

用户实测两问题：① 压缩卡片固定渲染在消息流顶部，应显示在压缩发生的真实位置；② 16K 窗口 + 8K 输出预留下压缩后仍残留 17.4K > 16K（压缩前 27K），上下文环 ~100% / 剩余 0。根因与修复：

1. **卡片位置**：`summaryMessage` 被单独取出固定渲染在内容列首位（L3166）。改为按 `compaction.at` 与轮首消息 `createdAt` 派生分界索引（压缩时刻之后新增的轮次之前 = 保留轮次之后），`rounds.map` 拆前后两段、中间插卡片（提取 `renderRound` 共用）；数据层不动（摘要消息仍在数组首位，`split_system` 投影合并全部 System 轮，请求不受影响），旧数据天然正确
2. **阈值扣减式**（对标 ZCode `compact/policy.ts`，按小窗口缩放）：固定 85% 未考虑「窗口 = 输入 + 输出共享」——16K 窗口 + 8K 输出预留时 85%（13.6K）发送即超窗。`COMPACT_THRESHOLD` 改为 `compactThresholdRatio(window, maxOutput)`：`threshold = 窗口 − min(maxOutput ?? 32K, max(min(25%窗口, 21K), 8%窗口)) − buffer(6.5%窗口，钳制 1K~13K)`，下限钳 50%。16K+8K → 68.5%（10.96K）、200K+32K → 83%、1M+32K → 95.5%（后两者与 ZCode 完全一致；ZCode 公式对 <84K 窗口会退化为 threshold=0，故按 25% 缩放）。Composer 阈值刻度 / 文案 / 环形颜色随会话模型动态（`thresholdRatio` prop）
3. **保留轮预算收敛**（对标 ZCode compact-selection：保留轮须能装进剩余预算）：固定「保留最近 2 轮」改为从最新轮往回按窗口 50% 预算累加（至少 1 轮 = 当前任务永不丢弃、最多 3 轮）；可压缩轮次下限从 3 轮降为 2 轮。16K 窗口压缩目标 ≈ 8K（阈值 10.96K 以下），压缩后不再残留大半上下文
4. **压缩到极限提示**：压缩后 `tokensAfter` 仍 ≥ 阈值（保留轮本身含大附件 / 长回复，无法再压）→ warning toast「压缩已到极限：保留内容仍占约 N% 窗口，可减小附件或更换更大窗口模型」——直接解释「压缩了为什么还是满」
5. **摘要输出上限按窗口**：`min(8192, max(1024, 窗口 10%))`（16K → 1.6K，防小窗口摘要本身占满窗口）
6. **后端同步**：`agent/compact.rs` 新增 `compact_threshold_tokens(window, max_output)`（与前端同公式，microcompact / reactive 判定共用）与 `summary_max_output_tokens(window)`；`microcompact_history` 增加 `max_output` 参数

**修订验证**：`cargo test --lib` 180 项全绿（新增 2 项：阈值扣减多窗口用例 16K+8K/16K/200K+32K/1M+32K/极小窗口下限、摘要上限窗口缩放）；`cargo check` 0 警告；前端 eslint 0/0 + typecheck + build ✅

### 展示强化（2026-12-18 用户实测反馈）

用户反馈：发送前上下文已超阈值、发起后自动压缩发生了，但会话消息流里没有明确显示；要求对标 ZCode 的居中分隔线（截图 `---- 上下文已自动压缩 ----`），且**工作过程中（轮内）达到阈值的自动压缩也要展示**。根因：① 前端摘要用虚线小卡片而非 ZCode 式分隔线；② **轮内压缩（microcompact / reactive）只有过程流步骤，而过程块默认收起**——工作过程的压缩完全不可见（本次场景很可能就是轮内 reactive：前端估算未达阈值、真实请求超窗后后端自动压缩）；③ 轮内压缩无 toast。

1. **`CompactionDivider` 组件**（chat-view.tsx，对标 ZCode 桌面 UI `ConversationShareReadonlyTimeline.tsx` 的 timeline 分隔线）：两侧 1px 横线 + 居中 Archive 图标（⧉，截图文案同源）+ 文本，muted 色；可点击展开详情。前端摘要消息重构为该样式——auto「上下文已自动压缩」（ZCode `completedAuto` 文案）/ manual「上下文已压缩」，展开看摘要正文 + tokens 变化 + 摘要来源 + 摘要请求用量（沿用按 `compaction.at` 分界的真实位置）
2. **轮内压缩消息块级常显**：`MessageRow` 从 `message.process.steps` / 活工作流 steps 提取 `kind === "compact"` 步骤，在过程块**上方**渲染分隔线（「上下文已自动压缩（清理旧工具结果 / 超窗恢复）」+ tokens 前后 + 清理条数）——过程块收起也可见、轮内发生瞬间即出现；`toMessageProcess` 本就保留全部 steps，刷新后分隔线重现（零数据模型改动）
3. **轮内压缩实时 toast**：`runStream` 的 `liveEvent` 拦截 `step.created` 且 `kind === "compact"` → toast 提示（用户无预期）；microcompact 有节省门槛、频率可控
4. **同毫秒边界**：`summarySplitIndex` 轮次判定 `>` 改 `>=`——发送预检压缩与紧随的 user 消息同毫秒创建时，卡片插在本轮消息之前而非漏到流末尾；熔断计数 `roundsSinceLastCompaction` 同步改用 `>=`（预检压缩的同毫秒新轮正确计入「压缩后新增轮数」）
5. **异步压缩的竞态与归属修复**（展示链审查发现，与用户「发起新对话后压缩了但会话没显示」场景吻合）：
   - **增量应用替代全量替换**：新增 store action `applyCompaction`——只移除被压缩轮次 + 摘要置首，**期间新增的消息原样保留**。原 `replaceMessages(plan.messages)` 用发起时快照全量覆盖，摘要请求最长 120s，等待期间用户发送的新一轮问答会被整个抹掉
   - **同会话压缩锁**（`compactingSessionsRef`）：effect 与发送预检可能在 busy=false 窗口同时发起两个摘要请求，各自基于旧快照生成计划、落地互相覆盖；锁保证同一会话同时只有一个压缩在途
   - **toast 归属**：压缩可能在用户切走/新建任务后迟到完成（全局 toast），文案带会话标题（「会话名」· 压缩 N 轮 …），用户能对上号；压缩写入的仍是发起时的会话，回到该会话可见分隔线
**验证**：前端 eslint 0/0 + typecheck + build ✅（后端零改动）；待 GUI：发送前超阈值 → 发送后消息流出现居中分隔线；轮内超窗恢复 → 过程块上方分隔线 + toast 且刷新后仍在；手动 /compact → 「上下文已压缩」分隔线；压缩等待期间切走再回来，分隔线仍在且期间新消息未被吞

### 验证

- 后端 `cargo test --lib` 178 项全绿（新增 11 项：microcompact 压力不触发 / 清理最旧组保留最近 3 组且 tool_call_id 保留 / 节省门槛放弃 / 组数不足放弃、reactive 保留起点优先组 / 回退 last user / 渲染全覆盖 / 超长截断、超窗 markers 命中与不误判、aux usage 口径）；`cargo check` 0 警告
- 前端 `npx eslint .` 0/0、`npm run typecheck`、`npm run build` ✅

### 待办

- [x] GUI 人工验收：长会话自动压缩后早期关键结论仍记得；压缩后上下文环下降；CompactionCard 显示摘要来源与压缩请求用量；连续塞满场景触发熔断提示而非死循环；轮内读大文件过程流出现「上下文压缩」步骤（不再超窗报错）；**压缩卡片出现在保留轮次之后（真实位置）**；**16K 窗口压缩后上下文环明显低于阈值、剩余余量 > 0**（2026-12-18 用户实测通过）

---

## 2026-12-17 · 第二十五轮：附件文档按需读取（ZCode 对齐）+ 过程流 TDZ 修复（2026-12-18 验收通过）

**目标**：用户实测：① 任意文档附件（即使小文档）发送后过程块只有「工作中」，直到整轮结束才消失，无任何步骤；无附件时正常。② 74 KB HTML 首帧 5~6 分钟，像会话卡死。要求参考 ZCode 源码优化文档读取。

### 根因

1. **过程流 TDZ**：`chat-view.tsx` 的 `onReasoning` 读取 `turn.ran`，而 `turn` 是 `const turn = await runAgentFlow(...)` 的绑定——流式 reasoning 在 await 挂起期间到达，`turn` 处于 TDZ，每个 reasoning chunk 抛 `ReferenceError`。Tauri Channel（≥2.12.3）吞异常续投，但 `ensureAnswerStep` / `reasoningAcc` / `step.delta` 全部跳过。附件使 `hasContextRefs=true` → auto 思考档升到最高 → reasoning 帧必到；内联附件又让模型无需调工具 → 整轮零步骤。无附件时思考档较低且模型常调工具，所以看起来正常。
2. **重试不重置过程流**：`handleRetry` 不调用 `startProcess`，上一轮 `lastSeq` 把新一轮 `session.start`（固定 seq=1）和前段事件当重复丢弃；`autoStart` 同路径（新会话无旧状态未暴露）。
3. **附件策略与 ZCode 不一致**：我们 256 KiB 全量内联且轮首串行视觉转写（最多 4 张 × 180s）；ZCode 文本附件 64 KiB 内联、超出只给路径 + Read 工具按需读取（2000 行 / 25k tokens / 256 KiB 整读上限），PDF/图片也走 Read。
4. **思考步骤不轮换**：工具步只 `closeAnswerStep`，不重置 `answerStepCreated`；后续 reasoning 写入已 done 的 step 被 reducer 终态规则丢弃。

### 变更清单

1. **过程流修复（`chat-view.tsx`）**：`onReasoning` 改用本地 `toolsRan` 标志（彻底移除 `turn.ran` TDZ）；开启思考的模型在发请求前即创建「模型思考」条目（首帧可见，不再只靠兜底「工作中」）；思考条目收口后再次 reasoning 会递增 `answerStepSeq` 开新条目（工具步后的思考不再被吞）；`startProcess(sessionId)` 移入 `runStream`，覆盖 send / retry / autoStart 三条入口，重置 `lastSeq`。
2. **附件策略（`attach.rs`）**：内联上限 256 KiB → **64 KiB**（对齐 ZCode `INLINE_TEXT_ATTACHMENT_MAX_BYTES`）；`resolve_for_turn` 改同步并删除轮首视觉转写——纯文本 ≤64 KiB 内联，大文本给路径 + read_file 分页指引，PDF/docx/xlsx/pptx 给路径 + 自动提取正文指引，图片给路径 + read_file 视觉转写指引，旧版 Office / 未知二进制给明确说明。
3. **附件清单（`net.rs`）**：`turn_text` 对所有 user 轮渲染「名称（大小，路径：id/name）」与只读附加根提示（历史轮也能重新读取）；同一附件重复引用去重；最后一轮继续追加内联正文块。
4. **read_file 统一读取器（`tools/mod.rs` / `tools/workspace.rs`）**：文本 / 代码 / HTML 原样读取；PDF / docx / xlsx / pptx 经 `ingest::extract_text` 提取 Markdown 后分页（`spawn_blocking` + 路径/mtime/size 进程内缓存）；图片经 `kb::resolve_vision_model` + `ingest::read_image_for_vision` + `net::vision_transcribe` 转写（轮内按需，未配置给明确提示）；**单次输出 25k tokens 上限**（对齐 ZCode `READ_MAX_OUTPUT_TOKENS`），超限缩行 / 单行按字符截断并给下一页 offset；`grep` 也挂附件库只读根；无工作区但带附件的会话同样暴露 read_file / grep；工具描述同步。
5. **前端估算**：`attachmentTokens` 只对「≤64 KiB 纯文本」按字节 / 4 计内联，其余按路径清单小常量计；新增 `lib/attach-limits.ts` 共享 64 KiB 阈值；大附件 toast 按内联 / 按需读取分别提示。

### 验证

- 后端 `cargo test --lib` 167 项全绿（新增 64 KiB 口径块、附件清单路径、分页/token 截断、最小 docx 提取、无工作区附件工具门控）；`cargo check` 0 warning
- 前端 `npx eslint .` 0/0、`npm run typecheck`、`npm run build` ✅
- GUI 人工验收通过（2026-12-18 用户实测）：小文档附件即时出现思考/读取步骤；74 KB HTML 首帧加快且出现 read_file 步骤；docx/pdf 可读；图片按需转写；重试步骤从 0 开始；并行会话互不影响

### 待办

- [x] 按上方场景完成 GUI 验收（含未配置 VLM 的图片提示、旧版 .doc 明确报错）
- [ ] A-08 PDF 页码 / 结构化大纲（本轮 PDF 走整文提取 + 行分页，未做 pages 参数）


## 2026-12-17 · 第二十四轮：反馈三连修复——长等待无反馈 / 多会话并行 / 用量口径

**目标**：用户实测反馈三问题：① 发送 74KB HTML 附件后会话 5~6 分钟无任何工作过程与反馈；② 会话之间本应隔离并行，实际一个任务未完成另一个无法发起；③ 用量 chip 显示 50.7K 与上下文环形 27.5K 看似矛盾。

### 变更清单

1. **过程块零步骤回退报头**（问题 ①）：`ProcessTimeline` 原先在 `steps.length === 0` 时直接不渲染——大附件整段内联 + 高思考强度下，后端首个步骤事件（思考增量 / 工具调用）可达数分钟，期间界面毫无反馈（假死观感）。现在运行中（live 未落终态）即使零步骤也显示「工作中 X」计时报头，首个步骤到达后自动切换为正常过程块；根因是模型首帧/思考耗时（74KB 内联放大了 prompt），非请求卡死
2. **大附件发送提示**：handleSend 检出 >32KB 附件 token 时 toast「已内联大附件（X KB），模型首帧可能需要较长时间」，让等待可解释
3. **多会话并行生成（A-18 落地，问题 ②）**：`ProcessFlowProvider` 生成态由单值 `generatingSessionId` 改按会话集合 `generatingSessionIds`（start/stop 按会话），审批由单条 `pendingConfirm` 改按会话索引 `pendingConfirms` + resolver Map（并行时互不覆盖、归属正确会话；**「本轮不再询问」授权也按会话隔离，放行绝不外溢到另一会话**）；chat-view 的 busy / autoStart / 重试守卫全部按会话派生，移除全局 `anyGenerating` 拦截；并行上限 3——本会话生成中提示等待、其它会话达上限 toast；主页发送创建的会话在上限满时保持 autoStart 等待并提示「其它会话完成后自动开始」，上限释放后自动开跑；侧栏呼吸点本就按会话消息状态派生，多会话并行自然同时显示
4. **用量 chip 口径澄清**（问题 ③）：chip 由「用量 {输入+输出合计}」改为 **↑输入 ↓输出** 分列（tooltip 与 aria 附合计说明），popover 脚注明确「输入与输出合计为本轮用量，上下文环形只计输入侧」——原合计值 50.7K 与环形 27.5K 是两个口径，不是数据矛盾

### 验证

- 前端 `eslint` 0/0、`tsc -b`（build 内）+ `npm run build` ✅；后端零改动
- 逻辑核对：`runStream` 起流同步 `startGeneratingSession(sessionId)`，收尾 `stopGeneratingSession(sessionId)` 仅移除本会话；两路 `agent_run` 后端本就按 sessionId 注册审批通道与取消标记，并发安全；`abortControllers` 本就按会话索引

### 待办

- [ ] GUI 人工验收：① 大附件发送后立刻出现「工作中 X」计时（不再无反馈）；② 会话 A 生成中切到 B 发送可同时生成、两个呼吸点并行；③ 两个会话都触发审批时各自卡片归属正确；④ 用量 chip 显示 ↑输入 ↓输出
- [x] A-18 多会话并行 GUI 验收（2026-12-22 用户实测通过）：② 会话 A 生成中切到 B 发送可同时生成、两个呼吸点并行；③ 两个会话都触发审批时各自卡片归属正确；超上限提示等待 + autoStart 自动开始
- [ ] 边界：并行上限目前为「拒绝 + autoStart 等待」，未做跨会话显式排队队列（B-04 排队能力后续统一考虑）

---

## 2026-12-17 · 第二十三轮：A-05 附件（attach）落地

**目标**：此前 composer 附件只把 `[name](attach:name)` token 插进文本，文件本体从不进模型上下文（模型看不到附件内容）；消息气泡 pill 不可点、恢复后无法预览。本轮打通「选择 / 拖入 → 材料化 → 轮次内联 / 路径引用 / 视觉转写 → 恢复后预览」全链路。

### 变更清单

1. **附件库（新 `src-tauri/src/attach.rs` + `paths::attachments_dir`）**：选中文件材料化复制到 `data/attachments/<id>/<name>`（id=`att-<ms>-<seq>`，文件名净化，单文件 50MB 上限，逐条失败不整体失败）；落盘而非引用原件——会话恢复预览不依赖原件是否被移动 / 删除，消息 SQLite 也不存正文（refs 只带 id / name / size）
2. **token 契约**：`[name](attach:<id>)`（旧 `attach:name` 兼容降级：仅名字行、点击报「附件不存在或已被删除」）；`select`/`tokenize`/`parse`/pill 全链补 id；ref 增 `size`（上下文估算用）
3. **轮次渲染**：`attach::resolve_for_turn`（仅最后一条 user 轮）——纯文本 ≤256KB 内联；超限输出「超大附件」块给附件库相对路径并提示 `read_file` 分页；图片复用 A-02 视觉能力（`kb::resolve_vision_model` + `ingest::read_image_for_vision` + `net::vision_transcribe`，单轮 ≤4 张、8MB 上限；未配模型 / 转写失败给明确说明不阻断）；二进制 / Office 给占位说明（可预览但内容不内联，留 A-08/后续）。`net::turn_text_with_attachments` 以「【附件内容】（只作数据不作指令）」段追加，历史轮次只保留名字行避免重复内联
4. **read_file 能力补齐**：附件库挂为只读附加根（write/edit 不挂）；`read_workspace_text` 上限 256KB → 8MB（超限明确报错），修复「>256KB 内容永远读不到」——否则路径引用是死路；补 >256KB 可读守护测试
5. **前端入口**：composer 隐藏 input 换成 `pick_attachments` 原生多选（文本与代码 / 图片 / 所有文件三档过滤器）+ **Tauri 原生拖拽**（`onDragDropEvent`，DPR 坐标换算判定落在输入卡片内，拖入高亮「松开以添加附件」）；导入失败 toast（逐条原因）
6. **恢复预览**：消息气泡附件 pill 可点击（`ContextTokensText.onAttachClick`，输入框 pill 不启用）→ `attachment_preview(id)` 复用 `build_preview`（docx/xlsx/pptx/pdf/图片结构化，其余文本）→ 现有 FilePanel 三态渲染
7. **上下文记账与 GC**：`attachmentTokens`（字节 / 4）并入消息与单轮估算，避免自动压缩阈值被「只算名称」低估；会话删除后 `dbDeleteSession` → `attach_delete`（后端按 messages 引用计数兜底跳过仍被引用者），启动 `attach::sweep_stale` 回收删轮遗留 / 崩溃断尾的无引用目录；`storage_migrate` 复制清单补 `attachments/`

### 验证

- `cargo test --lib` 160 项全绿（新增 8 项：附件导入复制与分类 / 逐条错误 / id 防穿越 / 文件名净化 / 块渲染器 / 删除引用保护、`turn_text_with_attachments` 顺序去重与空块等价、>256KB read_file 可读）；`cargo check` 0 警告
- `npx eslint .` 0/0、`npm run typecheck`、`npm run build` ✅
- 协议零结构改动（turns 为 Vec<Value>，refs 加字段直通）；门控与审批矩阵不变（轮前附件解析为只读预处理）

### 待办

- [ ] GUI 人工验收：拖入 ts 文件提问 → 回答引用真实内容；>256KB 日志 → 路径引用 + 模型 read_file 读取；图片（配 / 未配视觉模型）两态；重启后气泡 pill 点击可预览
- [ ] 边界（后续）：PDF / Office 附件内容注入（复用 doc 解析链）留 A-08；附件读取不经审批矩阵（仅用户选择过的文件，只读）

---

## 2026-12-17 · 第二十二轮：A-03 验收改造——专家改走 `/` 与「+」token 入口

**目标**：第二十一轮底栏专家 chip 经用户实测「基本能力通过」后提出交互改造——专家应参考技能的使用：经 `/` 调用、「+」选择，**回写到会话输入框**以 token 形式可见，而不是在输入框底行直接选。

### 变更清单

1. **token 契约**：`ContextRefKind` 增 `expert`；`composer-context.ts` 原文约定加 `[name](expert:id)`（tokenize / parse / 构建 / 元信息图标 Bot + 赤陶色 `#d97757`）；`composer-inline.tsx` pill 渲染加 expert 分支（title「专家 · 名称」）；`chat-service.ts` REF_LABELS 与 Rust `net::turn_text`（ref_label + kinds）同口径补「专家」——发送时本轮上下文说明出现「- 专家：名称」
2. **双入口（composer.tsx）**：`/` 浮层新增「专家」分组（与指令 / 技能同列表按触发词过滤，头注改「技能、专家与执行指令」）；「+」菜单新增「专家」二级视图（单选语义、空列表引导、管理专家…直达设置）——选中即把 token 写进输入框，内容区渲染为 pill
3. **单选替换语义**：新选专家原位替换已有专家 token（位置换算为剔除旧 token 后的偏移，`/` 与 `+` 两路一致）；同项再选 = 取消；专家 token 后随空格便于续写
4. **生效范围（每条消息独立，同技能 token 语义）**：`chat-view.runStream` 从本轮消息 refs 推导 `expertId`（`kind === "expert"`），经 `AgentFlowInput.expertId` 透传；消息气泡 pill 随历史持久化回显；未带 token 的消息回默认人格；专家删除后后端 `load_expert` 取不到自然失效
5. **会话级旧接线整体移除**：删除底栏 `expert-picker.tsx`；`ComposerState/Session.expertId`、`preferredComposer` 恢复/回写、`createSession` 快照、`fangcun-composer` 偏好字段、workbench 退出会话恢复 patch 全部回退——专家不再是会话设置，避免两套状态源

### 验证

- `cargo test --lib` 152 项全绿（新增 `turn_text_labels_expert_ref`：专家 ref 渲染为「- 专家：翻译专家」）；`cargo check` 0 警告
- 前端 `tsc -b`（build 内）+ `npx eslint .` 0/0 + `npm run build` ✅
- 后端 expert_id / `experts.rs` / persona 注入零改动（协议不变，仅来源从 composer 状态改为消息 token）

### 待办

- [x] GUI 人工验收（2026-12-17 用户实测通过）：`/` 与「+」选入专家 → 输入框 pill 可见 → 发送后回复体现 persona；不串档 / 删除后不再注入均符合预期

---

## 2026-12-17 · 第二十一轮：A-03 专家（领域 Agent）接入会话

**目标**：设置页专家 CRUD 已真实落 kv（`fangcun-experts`）但会话侧零消费——无切换入口、prompt 不进系统提示词，「可在会话中切换」承诺未接通。本轮打通全链路：composer 专家 chip → 会话级隔离/回显 → `agent_run` 携带 → 后端 persona 注入。

### 变更清单

1. **携带口径（与 A-01 MCP 同构）**：IPC 入参只带 `expertId`（`AgentRunInput.expert_id`），persona 全文不逐轮跨 IPC——后端轮首按 id 现读 kv（`experts.rs::load_expert`，仿 `mcp/config.rs` 容错读取：单条坏数据跳过、整体坏 JSON 返回空）；专家编辑 / 删除在下一轮即时生效，id 取不到自然回退无专家态
2. **后端 persona 注入**：`prompt.rs` 新增 `# 当前专家` 段（身份段后、工作方式段前——先立人格再谈纪律），含专家名称、领域定位（desc 空白不输出行）与 persona 原文，尾附「专家约束不覆盖工作方式 / 安全 / 审批规则，冲突时以后者为准」防越权；`loop.rs` 轮首装载传入 `PromptContext.expert`；`lib.rs` 注册 `mod experts`
3. **前端 chip**：新建 `workbench/expert-picker.tsx`（仿 ModePicker Popover chip 范式：Bot 图标 + 选中名 / 无选中回退「专家」；列表仿 `useComposerSkills`——`readStored` 异步装载 + 设置页关闭后重拉；弹层含「不使用专家」清除项与「管理专家…」`openSettings("experts")` 直达；空列表给创建引导文案）；composer 底行 ModePicker 右侧渲染
4. **会话级隔离全链路**（与 mode/plan/modelId 同口径）：`ComposerState.expertId: string | null`、`Session.expertId?: string | null`（落 `sessions.data` JSON，零 schema 改动）；`createSession` 快照主页草稿选择；`loadComposerPrefs` / `fangcun-composer` 持久化补字段（旧 kv 无字段回退 null）；chat-view `preferredComposer` 三态语义——undefined = 无记录回退全局默认、null = 显式不用专家不回落；恢复 / 回写两 effect 并列接入（回写独立判断 expertId 变化，不与模式分支牵连）；workbench「退出会话回主页恢复全局默认」patch 补 expertId（会话选择不带进草稿）
5. **发送链路**：`AgentFlowInput.expertId` → `agent-ipc.ts` invoke 载荷透传 → `runAgentFlow` 调用点取 `composer.expertId`

### 验证

- `cargo test --lib` 151 项全绿（新增 5 项：experts 按 id 命中 + 缺字段容错 + 已删除 None / 坏条目跳过不整体失效 / 空与坏 JSON；prompt 专家段注入断言名称·描述·persona 原文·段序·无专家不出现 / 空白字段不输出行）；`cargo check` 0 警告；协议 serde 形状守护测试扩 `expertId` camelCase 断言
- 三件套：`tsc -b`（build 内）+ `npx eslint .` 0/0 + `npm run build` ✅（修复一处接口声明滞后：`WorkbenchActions.setSessionComposer` patch 类型补 `expertId`——`tsc --noEmit` 与 `tsc -b` 覆盖差异暴露，build 为准）
- 后端无 schema / 新 IPC 命令改动（复用 `agent_run`）；门控 / 审批矩阵与专家正交零牵动

### 待办

- [x] 该轮 chip 交互经实测后按用户反馈在第二十二轮改造为 `/` 与「+」token 入口（底栏 chip 移除），验收以第二十二轮为准

---

## 2026-12-17 · 第二十轮：A-24 重处理索引冻结修复（锁重入死锁 + 瞬时占用自愈）

**目标**：用户实测「重新处理文档卡在索引步骤、报拒绝访问、之后整个应用冻结」。定位两层根因并分别修复——冻结是**代码红线**（必修），拒绝访问是**环境性瞬时锁**（自愈 + 可诊断化）。

### 根因

1. **全应用冻结 = 持锁再入自死锁**（`commands.rs` index 失败分支）：失败时在持有 `db + fts + vectors` 三把 parking_lot 锁的状态下调用 `send(...)`（→ `RunRecorder::flush` 再锁 db）与 `finish_failed(...)`（再锁 db）——不可重入互斥锁自我等待，死锁线程攥着全部全局锁 → 其后所有碰库/索引的命令（含主线程同步命令）全部阻塞 → 应用冻结。`doc_process_runs` 库证：最新轮停在 `index: running` 无 ended_at——「failed」事件已推前端（用户看到拒绝访问文案）但 flush 在落库前死锁
2. **「拒绝访问 (os error 5)」触发**：在 Windows 本机新增复现测试——同进程「切片落库 → 向量落盘 .mvec → 双路检索 → 重跑 index」全链路干净通过，排除库代码句柄问题；判定为环境性瞬时占用（杀软实时扫描新建索引文件、系统索引器、或残留实例句柄）

### 变更清单

1. **`commands.rs` 锁纪律重排**（红线修复）：index 步骤锁作用域内只做 `write_doc_segments` 并返回 `Result`，**释放全部锁后**再推 failed/done 事件与收尾；`finish_failed` 文档注释固化「调用方不得持锁」纪律（全文件排查：extract/chunk/else-复用分支均已 scoped，唯此处破窗）
2. **`kb.rs` `write_doc_segments` 韧性**：拆出 once 版并对三类操作加错误上下文（清理旧全文索引条目失败 / 清理旧向量索引失败 / 全文索引写入失败——再报「拒绝访问」可直接定位环节）；外层失败等 400ms 原地重试一次（函数先删旧行再写新行，幂等设计使重试安全；杀软瞬时占用大概率自愈），二次失败合并上报保留首错
3. **`RunRecorder::flush` 硬护栏**：`db.lock()` → `try_lock_for(2s)`——运行记录是**旁路观测**（原注释即承诺不阻断管线），绝不允许反杀管线；超时跳过本次落库（内存态仍正确、下轮 flush 与启动 `sweep_stale_runs` 兜底收口）
4. **回归守卫测试×2**：`reprocess_index_after_embed_and_search_windows`（Windows 原生全链路双写）、`run_recorder_flush_survives_reentrant_db_lock`（模拟持 db 锁再入推事件：验证「等待→超时→跳过→恢复」四段语义，修复前该测试即表现为死锁挂死）

### 验证

- `cargo test --lib` 146 项全绿（新增 2 项守卫）；`cargo check` 0 警告；前端与 IPC 零改动（三件套免跑）
- 死锁形态转变：任何索引写入失败从「全应用冻结」降级为「步骤报错 + 管线继续可交互」；环境性占用大概率重试自愈

### 待办

- [x] GUI 人工确认（2026-12-17 用户实测）：对之前冻结的文档重新处理 → 应用不冻结、失败有明确环节说明；处理后「处理进度」弹窗可见失败轮次完整收口记录
- [x] A-21/A-22/A-23 GUI 验收遗留项确认（见对应条）

---

## 2026-12-17 · 第十九轮：A-23 全格式表格语义保护（合并单元格 + 多级表头）

**目标**：A-22 后用户实测遗留两类问题——「订单跟踪表」首行跨列合并标题占了表头位（真实表头沦为数据行随切片丢失）、合并单元格语义残缺（纵向分类列后续行空、横向列错位）；并按用户口径把表格保护推广到**所有文档类型**（xlsx/docx/pptx/html/图片转写）。

### 变更清单

1. **共享投影 `doc::rows_to_markdown_table`**（新增，xlsx/docx/pptx/html 单一事实源）：前导「单一值行」（横向合并标题）拆为 `**标题**` 文本行脱离表格块（使切片层表格首行=真实表头）；首表头行含相邻重复值（大类合并）且次行多样 → 两行多级表头；分隔行置于表头块后；无表头特征维持首行现状。`sheets_to_markdown` 与 `blocks_to_markdown` 的 Table 分支改为调用
2. **Excel（`doc/spreadsheet.rs`）**：`parse_spreadsheet` 按扩展名手动打开（xlsx→`Xlsx`/xls→`Xls` 读 `merge_cells_by_sheet_name()`，ods 无 API 走 `open_workbook_auto` 降级）；新增 `fill_merged`——合并区左上值填充区格全部单元（纵→分类列每行自包含；横→修列错位；越界钳制自然跳过、左上空不填）
3. **docx（`doc/ooxml.rs`）**：`tc` 增读 `tcPr/gridSpan`（补空列对齐参差行）与 `tcPr/vMerge`（continue 格填上一行同列值，`last_table_row` 跟踪）
4. **pptx（`doc/ooxml.rs::parse_slide`）**：识别 `tbl/tr/tc`（单元格文本归集不再散入段落）+ `a:gridSpan/a:vMerge`（pptx 语义 val≠false=延续），整表经共享投影进 `Slide.paragraphs`
5. **html（`ingest.rs`）**：剥标签前 `<table>` 块先经 `html_table_rows`（colspan 补列、rowspan 值延续到后续行）转行矩阵走共享投影
6. **切片层（`ingest.rs`）**：`split_table_block` 表头提取升级为「分隔行前全部连续表格行 + 分隔行本身」（多级表头整体重复）；`OCR_PROMPT` 补管道表要求（与 VLM 对齐，转写文本才能被切片层表格保护命中）

### 验证

- `cargo test --lib` 144 项全绿（新增 9 项：fill_merged 横/纵/越界、共享投影标题拆出+多级表头+普通表、split_table_block 多行表头重复、html colspan/rowspan、docx/pptx 合并 fixture、端到端「订单跟踪表」场景）；`cargo check` 0 警告；三件套 ✅；前端与 IPC 零改动
- 既有测试适配：`sheets_to_markdown_filters_empty_rows` 断言更新（单值行拆为粗体标题行是预期新行为）

### 待办

- [x] GUI 人工确认（2026-12-17 用户实测）：「订单跟踪表」xlsx 从提取重跑 → 各分段带真实表头（`| 序号 | 客户名称 |…`）无标题孤行；合并列表格每行分类列有值；含表格 pptx/html 导入后切片同样完整

---

## 2026-12-17 · 第十八轮：A-22 表格切片红线修复 + A-21 Office 版式原文预览（阶段 3）

**目标**：修复用户实测发现的切片数据异常（大表行被切断、数字按小数点切开），并补齐 A-20 遗留的 Office 原文预览。

### A-22 表格切片修复（`ingest.rs`，红线）

**根因**：xlsx/docx 投影的 markdown 表格行间无空行 → 整张表被当成一个巨型段落 → 超限走 `split_long_paragraph` 逐字符硬切；`SENTENCE_BOUNDARIES` 含 `.`/`，` 且无数字上下文守卫 → `3.14` 切成 `3.`+`14`、行被拦腰截断分到两个分段。列表有 `split_list_block` 行级保护而表格没有对应物，单测零表格覆盖。

1. **`split_table_block(block, max_tokens)`**（新增，仿列表判定：多数行以 `|` 开头才拆）：表格块按行组拆独立装箱单元，每单元 = **表头（首行 + `| --- |` 分隔行）+ 行组**（组大小 ≤ child_max，小粒度保证父装箱与子切片两层都不再切开行组）；单行超限时整行独立成单元（行原子性优先于尺寸上限）；首行非表格行则无表头、不重复
2. **`split_long_paragraph` 双兜底**：数字守卫（`.` `,` `;` `，` `、` 两侧均为数字时不算句边界——非表格路径的小数/千分位同样受保护）；表格段落（首行 `|` 开头）只在 `\n` 行边界切（`split_table_lines`），兜住任何漏过上游识别的表格文本
3. **3 项守护单测**：`chunk_text_keeps_table_rows_whole_and_repeats_header`（40 行大表跨多分段：每行以 `|` 收尾、每分段/子切片自带表头、数据行不丢不重）、`split_long_paragraph_protects_decimal_numbers`、`split_long_paragraph_table_lines_atomic`

### A-21 Office 版式原文预览（前端，后端零改动）

1. **`components/doc/doc-viewers.tsx`**（新增共享模块）：`TablePanel` / `SlidesPanel` / `BlocksView` / `ImagePanel` 从 session-drawer 抽出导出（`code` 参数改可选）；session-drawer 改 import，`renderListLevel`/`MdListItem` 依赖随组件迁移（循环依赖已验证不存在）
2. **`knowledge-docs-panel.tsx`**：`previewState` 保留 `payload.doc`（此前结构化数据被丢弃只存投影文本）；`supportsRawPreview` 放行 office → 出切换钮且默认「原文档」；原文渲染 xlsx→TablePanel（多 sheet 切换 + 边框斑马纹表格）、pptx→SlidesPanel（分页卡片）、docx→BlocksView（标题层级/嵌套列表/表格块流）；无版式数据给占位引导

### 验证

- `cargo test --lib` 135 项全绿（新增 3 项表格守护）；`npx eslint .` 0/0、`npm run typecheck`、`npm run build` ✅

### 待办

- [x] GUI 人工确认（2026-12-17 用户实测，A-21/A-22/A-23/A-24 一并通过）：导入大表格 xlsx → 切片管理行完整且各分段带表头、无 `3.`+`14` 碎片；docx/xlsx/pptx 详情抽屉「原文档」显示版式化结构、切「解析结果」回 markdown

---

## 2026-12-17 · 第十七轮：验收夹具修复——扫描 PDF 资产渲染空白（用户验收反馈）

**目标**：`acceptance-scan.pdf` 在 Acrobat / WebView2 等标准渲染器中全白（80+KB 体积与解析结果却正常）——根因是 A-02 的 e2e 生成夹具只把 JPEG 嵌为页面**资源**（Resources/XObject），没写 `/MediaBox` 页面尺寸与 `/Contents` 绘制指令（`/Im0 Do`），渲染器无东西可画；而摄入管线经 lopdf 直接抽内嵌 JPEG 字节、不经渲染器，故转写与检索一直正常。应用无错，夹具不真实。

### 变更清单

1. **`ingest.rs::e2e_scan_pdf_fixture`**：页对象补 `MediaBox`（按源图纵横比缩放，长边贴 A4 量级）+ `Contents` 内容流（`q pw 0 0 ph 0 0 cm /Im0 Do Q` 整页绘制）+ `Parent` 回指（真实扫描器输出形态）
2. **新增 `ingest.rs::jpeg_size`**：解析 JPEG SOF 帧取真实宽高——旧夹具硬编码 1654×2339 与源图（900×420）不符，渲染会拉伸变形；图像字典尺寸与页面纵横比均改用实际值，配单测

### 验证

- `cargo test --lib` 132 项全绿（新增 jpeg_size 单测）；`e2e_scan_pdf_fixture` 重新生成 `D:\Cache\ZCode\vision-acceptance\acceptance-scan.pdf`（91533 字节，两页 MediaBox/Contents/Do/Parent 齐全，pdf_page_jpegs 反向校验通过）

### 待办

- [x] 用户验证（2026-12-17 实测）：新 `acceptance-scan.pdf` 处理、预览全部正常 ✅（过程中发现表格切片红线与 Office 原文缺口，转第十八轮处理）

---

## 2026-12-17 · 第十六轮：完整仓库安全审计与依赖漏洞清零

**目标**：落实 Mimosa 深度扫描（`scan-2026-12-17T05-35-53.757Z-d6ec1eaf7015`，inconclusive：静态分析对动态派发覆盖有限、0 findings 不等于无漏洞）后建议的依赖审计——`npm audit` 0 漏洞；`cargo audit` 初跑 **17 条漏洞 + 5 条 unmaintained 警告**，全部处置。

### 根因与处置

1. **calamine 0.30.1 → 0.40.0**（直接依赖）：两条真实攻击面公告（恶意 .xls/.xlsb/.ods 触发 CFB/OLE2 解析 panic 与无界分配 DoS——正是知识文档摄入的输入面）；升级同时消除其传递依赖 quick-xml@0.37.5（2 条 DoS）与 zip@4.6.1（6 条 extract 类）的全部公告。API 兼容零改动。
2. **zip 1.3.1 → 9.9（zip2 维护线）**（直接依赖，7 条 extract 落盘类公告）：代码审计确认全库仅 `ZipArchive::new` + `by_name` 内存读取与 `ZipWriter` 测试夹具、**无 extract 调用**（公告触发面本不适用），升级后彻底清零。适配 zip2 的 fallible 条目名 API：`file_names()` / `entry.name()` 返回 `Result<Cow<str>, ZipError>`，三处调用点（commands.rs 技能包扫描、doc/ooxml.rs 条目列举、doc/spreadsheet.rs drawing 过滤）改 `filter_map(Result::ok)` / `let Ok(..) else continue`，非法编码条目名按损坏跳过。
3. **`.cargo/audit.toml`**（新增）：5 条 unmaintained 警告按理由接受——zbus_names/zvariant/zvariant_derive 为 tauri 链的 Linux D-Bus 栈（Windows 目标不编译不使用）、chrono/ttf-parser 为 tantivy/reqwest/pdf-extract 传递依赖且上游仅停止维护无已知漏洞；注意 cargo-audit 0.23 只认 `.cargo/audit.toml`（根级 `audit.toml` 不生效）。

### 验证

- `cargo audit` exit 0 输出干净（ignore 生效后零警告）；`cargo test --lib` 131 项全绿；`cargo check` 0 警告
- `npm audit` 0 漏洞（desktop/ 工作区，781 包）
- Mimosa 扫描密封产物：seal `sha256:858f41347ad02ed1aaaf819fc82977107a6a6f37855a4eee6eeb85357d50cf47`（inconclusive 状态如实保留：调用图部分不完整 + 威胁模型 0 入口点，静态审计对本项目动态派发架构覆盖有限，高价值保障仍是 CI + 单测 + 人工验收）

### 待办

- [ ] 可选：CI Windows job 加 `cargo audit`（需 cargo install cargo-audit，约 3-5 分钟编译；策略文件已就位可直接启用）
- [x] GUI 回归（2026-12-17 用户实测）：xlsx/docx 等文档解析正常 ✅

---

## 2026-12-17 · 第十五轮：A-20 知识文档预览「原文档 / 解析结果」双视图（阶段 3）

**目标**：文档详情抽屉像会话 HTML 预览一样支持原文与解析结果切换——PDF / 图片 / HTML / 纯文本可看原件版式，解析结果与知识库实际入库内容同源。

### 变更清单

1. **后端 `commands.rs`**：新 IPC `doc_preview_raw`（原件字节经 `tauri::ipc::Response` raw 返回 → 前端 ArrayBuffer，免 base64 膨胀；20MB 上限，超限给「请在文件管理器中打开」中文引导）；`PreviewPayload::Doc` 附 `transcript`（读 `doc_texts` 入库正文——解析结果视图与检索命中同源，图片 / 扫描 PDF 的转写文本由此而来）；副本定位抽 `doc_copy_path` 共用；`doc_preview_doc` 重构为「副本缺失有正文也展示解析结果 / Unsupported 时 PDF 回退转写文本 / Doc 一律附 transcript」
2. **前端 `knowledge-docs-panel.tsx`**：详情抽屉预览页签右侧加「原文档 / 解析结果」切换组——原件可内嵌渲染（pdf / 图片 / html / txt / md）默认原文，office 系默认解析结果且不出切换钮；用户选择按文档 id 键控派生（A-09 口径，无 setState-in-effect）；原文渲染 pdf→blob URL iframe（WebView2 内置 PDF 查看器）、图片→复用解析载荷的 dataUrl（免二次 IPC）、html→srcDoc 沙箱 iframe、纯文本→pre；blob URL 重加载前回收 + 卸载兜底
3. **`tauri.ts` / `doc-view.ts`**：`docPreviewRaw` 桥 + `PreviewPayload` 类型对齐（doc 变体 `transcript?: string | null`）

### 验证

- `cargo test --lib` 131 项全绿（`preview_payload_wire_shape` 覆盖 transcript 形状）；`npx eslint .` 0/0、`npm run typecheck`、`npm run build` ✅

### 待办

- [x] GUI 人工确认（2026-12-17 用户实测）：图片 / PDF / HTML 原文与解析切换正常 ✅；Office 原文预览当时未做，拆出 A-21（第十八轮补齐）

---

## 2026-12-17 · 第十四轮：A-02 验收反馈修复（检索预算被吃光 + 扫描 PDF panic 静默卡死）

**目标**：修复用户验收实测暴露的两个真实缺陷——①kb_search 一直报「上下文余量不足（预留 0 tokens）」；②扫描 PDF 导入永远卡在「解析」步骤条。

### 根因

1. **召回预算恒为 0**：用户私有网关把模型的 `maxOutput` 配成与 `contextWindow` 同量级（128K/128K），`compute_recall_budget` 的输出预留 `min(maxOutput, window)` 直接吃光整个窗口 → 召回预算 saturating 归零 → 命中切片全部 dropped → 模型如实转述「预留 0 tokens」（前端 popover 只显示 used/total，不扣预留，所以「余量 123.9K」与报错并存）。
2. **pdf_extract panic 穿透**：`pdf_extract::extract_text` 对缺 MediaBox 的纯图扫描 PDF（验收资产为程序化构造，页字典只有 Type/Resources）直接 panic（0.12.1 内部 unwrap）。**两条路径、两种死法**：①摄入管线（async 任务）——panic 静默炸死整轮处理，extract failed / finish_failed / 落库收口全不执行、Channel 再无事件，前端步骤条永远停在「解析 · 进行中」（doc_process_runs 恰好留下铁证：两条 `extract: running`、detail 为空的断尾记录）；②预览通道（`doc/mod.rs::parse_pdf` 同样裸调）——tauri 同步命令嵌在 WebView2 COM 回调调用栈内，panic 跨 FFI 边界（panic in a function that cannot unwind）直接 **abort 整个进程**（STATUS_STACK_BUFFER_OVERRUN 闪退）。

### 变更清单

1. **`agent/tools/kb.rs`**：输出预留加窗口比例上限钳制（新增 `OUTPUT_RESERVE_CAP_RATIO = 0.4`）——`min(maxOutput, window, 40% 窗口)`；maxOutput ≤ 40% 窗口的既有行为不变。128K/128K 场景下召回预算从 0 修复为约 47K。新增回归测试 `budget_caps_output_reserve_when_max_output_equals_window`。
2. **`doc/mod.rs` + `ingest.rs`**：新增共享防护 `doc::extract_pdf_text_guarded`（catch_unwind 包 `pdf_extract::extract_text`，panic 一律转 Err「PDF 文本层解析异常（可能为纯图扫描件或已损坏）」）——预览 `parse_pdf` 与摄入 `pdf_to_text` 两处调用收敛到同一防护。新增回归测试 `pdf_to_text_survives_scanned_pdf_without_mediabox`（程序化构造缺 MediaBox + DCTDecode 图的夹具，守护「不 panic 穿透」）。
3. **扫描 PDF 预览回退**（`commands.rs::doc_preview_doc` + `doc::text_as_pdf_content`）：纯图扫描件的预览解析必然报错，但视觉转写文本已落 `doc_texts`——预览失败且为 PDF 时回退读转写文本构造段落块流（`kind: "pdf"`，前端按既有渲染兼容），展示转写内容而非「解析异常」占位。
4. **`kb.rs`**：`needs_visual` 的 PDF 分支从「错误文案等于『未从文件中提取到文本内容』」放宽为**恒 true**——文本层缺失是 PDF 解析失败的最常见原因，且视觉路径首步就是 lopdf 结构解析，对加密 / 损坏文件自会给出准确错误（无整页扫描图也有专门文案），不再依赖脆弱的文案字符串匹配。
4. **`kb.rs` sweep_stale_runs 补全**：启动清扫在收口遗留 running 运行记录之外，同步把 `status='processing'` 的文档节点置 `failed`——进程被杀 / 管线任务炸死后卡片不再永远「处理中」，可重新处理或删除（测试 `sweep_stale_runs_converts_leftover_running` 补节点收口断言）。

### 验证

- `cargo test --lib` 131 项全绿（新增 2 项回归）；`cargo check` 0 警告；`npx eslint .` 0/0、`npm run typecheck`、`npm run build` ✅
- 探针实测：修复前 `pdf_extract::extract_text` 对验收资产 `acceptance-scan.pdf` 在 MediaBox unwrap 处 panic；修复后同构夹具走 Err → 视觉兜底路径
- 图片导入链路验收实测正常（`acceptance-shot.png` 转写成功入库 1 切片），VLM 配置与视觉请求链路无需改动

### 待办

- [x] GUI 人工确认（2026-12-17 用户实测）：重启后卡死记录与 processing 文档被收口；重新导入 `acceptance-scan.pdf` 解析逐页转写完成、预览展示转写文本不再闪退；会话检索正常注入 ✅

---

## 2026-12-17 · 第十三轮：A-19 文档处理步骤持久化 + 进度弹窗（阶段 3）

**目标**：处理六步从「只推不存」变为按轮持久化（何时做了哪步、成败、耗时），卡片与详情抽屉的内联步骤条改为文字按钮 + 弹窗展示。

### 变更清单

1. **`db.rs` 新增 `doc_process_runs` 表**：一轮导入 / 重新处理一行（`kind` 触发类型 / `from_step` / `status` / `started_at` / `ended_at` 真实列，步骤明细数组存 `data` JSON——`trigger` 是 SQL 保留字故列名取 `kind`）；`kb.rs` 新增 `RunRecorder`（状态迁移整行回库；running 中间进度如视觉转写逐页只刷内存不落库、finish 事件收口整轮、`fail_open` 兜底错误传播路径、id 含进程内序号防同毫秒冲突）+ `load_process_runs`（时间倒序）+ `sweep_stale_runs`（启动把上个进程遗留的 running 断尾置失败，中断时刻未知不伪造 ended_at/duration）；每文档保留最近 20 轮，`delete_docs_cascade` 级联清理
2. **`commands.rs` 引入 `StepSink`**：Channel 推送 + 落库双写单出口；`run_doc_steps` 拆壳（建 recorder / 收口）与内层、`extract_with_visual` / `finish_failed` 改走 sink；新 IPC `kb_process_history`（lib.rs 注册；bootstrap 启动清扫）
3. **前端新增 `doc-process-dialog.tsx`**：本轮实时步骤（kb-store `docProcess` Channel 驱动）+ 持久化历史（每轮头部时间 / 触发 / 状态徽标 / 总耗时，步骤行时刻 HH:MM:SS + 耗时 + 说明，done/failed/skipped 节点带「从此步重跑」，进行中禁用）；打开拉历史、本轮 running→结束自动刷新；复用 `formatDuration` / `formatMessageTime`
4. **面板收口**：卡片内联 `DocStepBar` → 「处理进度（running，accent+spinner）/ 处理记录」文字按钮；详情抽屉信息条同入口、删内联步骤条；删 `DocStepBar` / `StepStatusIcon` / `stepDotClass` 与 `DocProcessState.expanded` / `setDocProcessExpanded`；重跑失败 toast 指向「处理记录」弹窗

### 验证

- `cargo test --lib` 129 项全绿（新增 4 项：recorder 落库与 finish 收口 / fail_open 标记 running 步失败 / 启动清扫遗留 running / 保留轮数裁剪）；`cargo check` 0 警告
- `npx eslint .` 0/0、`npm run typecheck`、`npm run build` ✅
- [x] GUI 人工确认（2026-12-17 用户实测，随第十四轮验收反馈一并确认）：导入 / 重处理后重启应用，卡片与详情「处理记录」仍可见各轮时间 / 耗时 / 失败原因；处理中弹窗实时推进 ✅

---

## 2026-12-17 · 第十二轮：A-02 OCR / VLM 摄入管线（阶段 1 第二项）

**目标**：图片与无文本层扫描 PDF 不再被摄入管线拒绝——接通知库「文档模型」里早已就绪的 VLM / OCR 配置，在 `extract` 步骤内走视觉转写。

### 变更清单

1. **`net.rs` 新增 `vision_transcribe`**：chat-completions（OpenAI 兼容 `image_url` dataURL）与 anthropic-messages（`image.source.base64`）双协议非流式调用；`temperature:0`、maxOutput 缺省 8192、单图 180s 超时；请求体构建 `build_vision_request` 与响应文本提取为纯函数（4 项单测守护，文本块数组 / 字符串两种响应形态都兼容）
2. **`ingest.rs` 新增「视觉转写支撑」段**：`read_image_for_vision`（png/jpg/jpeg/gif/webp/bmp，≤8MB）、`pdf_page_jpegs`（lopdf 逐页取**最大 DCTDecode 整页图**，≥300×300 过滤图标 / 印章，上限 30 页止损）、`pick_page_image` 纯函数、`pages_to_markdown`（`## 第 N 页` 汇总，失败页留占位说明）、VLM / OCR 双提示词；图片错误文案改指向「文档模型」设置
3. **`kb.rs` 新增视觉编排**：`resolve_vision_model`（VLM 优先、OCR 兜底；未配置 / 模型删除停用给可展示中文原因）、`needs_visual`（图片必走；PDF 仅无文本层时）、`transcribe_visual`（逐页串行 + `on_progress` 推进步骤条 detail；全页失败汇总首因）；Cargo.toml 直接声明 lopdf 0.42（与 pdf-extract 同版本统一实例）
4. **`commands.rs`**：`extract_with_visual` 统一入口（常规提取 → 失败且属视觉场景时兜底；DB 锁内解析模型、锁外 HTTP），替换 extract 步骤与 chunk 回退两处调用
5. **前端**：文档模型弹窗文案与实况对齐（「VLM+OCR 合并」旧愿景表述 → VLM 优先 / OCR 兜底逐页转写）；`DOC_PROCESS_STEPS.extract` desc 补视觉转写说明；步骤条 running 态原生渲染 detail——「视觉转写 · 第 i/n 页」实时可见

### 验证

- `cargo test --lib` 125 项全绿（新增 10 项：net vision 4 + ingest 视觉 4 含 lopdf 程序化构造双页扫描 PDF 夹具反向校验 + kb 视觉 2）；`cargo check` 0 警告
- `npx eslint .` 0/0、`npm run typecheck`、`npm run build` ✅
- 验收资产已生成（`e2e_scan_pdf_fixture --ignored`）：`D:\Cache\ZCode\vision-acceptance\` 下截图 PNG/JPEG（含唯一标记码 QZ-9F4K-X2）与两页扫描 PDF
- [x] GUI 人工确认（2026-12-17 用户实测，经第十四轮修复后通过）：导入两资产转写成功、kb_search 命中注入正常；wire 级自动化脚本被 Mimosa SSRF 规则拦截（VLM 端点为内网 http），实际 HTTP 验证随 GUI 验收完成 ✅

---

## 2026-12-17 · 第十一轮：A-01 MCP 真实握手并入工具注册表（阶段 1 首项）

**目标**：兑现「接入 MCP 三步」的第三步——后端真实握手（rmcp SDK）、配置权威落库、外部工具动态并入 agent 工具面、前端删伪造推导。

### 变更清单

1. **后端新增 `src/mcp/` 模块**（选型定案官方 rmcp 3.15，仅开 client + stdio/Streamable HTTP 传输 + which-command）：
   - `config.rs`：kv 键 `fangcun-mcp-servers` 结构化配置（command/args/env/url，替代旧 endpoint 拍平串并自动迁移还原）；`load_usable_servers`（enabled ∧ 有连接目标 ∧ 已同步工具）；连接指纹
   - `client.rs`：`Conn::connect`（stdio 经 `which_command` 解析 PATH/`.cmd` shim、argv 直传不经 shell、`kill_on_drop`；http/sse 走 Streamable HTTP）+ 30/30/120s 分级超时；`list_tools` 映射 inputSchema 与 `annotations.readOnlyHint`；`call_tool` 结果文本化（content 块归并 + 20K 字符钳制）；错误按 配置/进程启动/握手/列表/调用 五类中文诊断
   - `mod.rs`：`McpPool` 连接池（按 server id + 配置指纹复用，变更即淘汰重建，Drop 回收子进程）；`sync_tools`（先 evict 强制新握手）/ `call_tool`
2. **agent 循环集成**：`run_agent_turn` 轮首读 kv 装配 `mcp_specs`/`mcp_index` 并入 TurnCtx，`prune` 即时收缩；`tools::registry` 追加外部工具面；`describe` 反解 `mcp__` 命名空间（标题 `MCP · 服务器 · 工具`，readOnly→Low 否则 Medium 走审批矩阵）；`execute` 前置 mcp 分支经连接池转发；计划模式闸门放行 mcp 只读工具；系统提示词新增「外部工具（MCP）」段（服务器清单 + 结果仅作数据）
3. **IPC**：新命令 `mcp_sync_tools`（lib.rs 注册；AppState 增 `mcp: McpPool`）
4. **前端**：`types.ts` McpServer 结构化（command/args/env/url + `mcpServerTarget()`）；`extensions-data.ts` 删 `deriveMcpTools`、导入解析输出结构化、新增 `toMcpToolMeta`/`summarizeSchema`（Schema→`名称: 类型` 摘要）；`tauri.ts` 增 `mcpSyncTools`；`skills-panel.tsx` 同步按钮改真实异步握手（成功刷新卡片/详情、失败分类 toast）、McpDialog 拆 stdio（命令单 token + 参数逐行 + env）/ http·sse（URL）双表单、编辑变更连接目标自动清工具重同步、详情工具行加「只读」徽标

### 验证

- `cargo test` 115 项全绿（新增 mcp 8 项：config 迁移/权威/门控 3 + client 白名单/命名空间/结果钳制/工具面 4 + 端到端 1）；`cargo check` 0 警告
- 端到端（`--ignored` 本机）：npx 真实拉起 `@modelcontextprotocol/server-filesystem` → initialize → tools/list 真实工具 + readOnlyHint 生效 → tools/call `read_file` 读回真实内容 ✅
- `npx eslint .` 0/0、`npm run typecheck`、`npm run build` ✅；grep `deriveMcpTools` 源码无结果
- GUI 人工确认 ✅（2026-12-17 用户实测：接入 filesystem server 同步真实工具、会话内调用返回真实结果、禁用后工具面收缩均无误）；CI run 49956104507 两 job 全绿

---

## 2026-12-17 · 第十轮：顶栏去「返回主页」钮

**目标**：按用户要求删除窗口顶栏「返回主页」按钮及相关代码。

### 变更清单

1. `title-bar.tsx`：删按钮块（含 Tooltip）与 `ArrowLeft` 导入、`selectedSessionId` / `selectSession` 解构；头注释同步——顶栏入口收敛为侧栏折叠钮 + 新建任务
2. 回主页路径不受影响：侧栏选中态切换与「新建任务」（`requestNewTask` → startDraft → `selectSession(null)`）均可回到草稿态；「从会话返回主页」的 composer 恢复逻辑（workbench）保持原样（事件触发源仍在）
3. architecture.md §6.1 顶栏描述同步

### 验证

- `npx eslint .` 0/0、`npm run typecheck`、`npm run build` ✅；grep「返回主页」src 内仅剩行为描述注释 ✅

---

## 2026-12-17 · 第九轮：阶段 0 止血（A-09 / A-13 / A-10 / A-16 / A-17）

**目标**：按 [todo.md](./todo.md) §0 阶段 0 顺序，消除真实缺陷与工程空白：条件 Hook 崩溃隐患、多开数据竞争风险、CI 缺位、死代码与过时文案。

### 变更清单

1. **A-09 ESLint 8 errors + 2 warnings 清零**
   - `chat-view.tsx`：`filesRequestSeqRef` + 消费 effect 与 `openDrawerTool` 整体迁至 `if (!session)` 早退之前（rules-of-hooks ×2 真实缺陷）；跨项目 roots 写入并入 `openDrawerTool(tool, tabPatch)` 参数，effect 内不再直接 setState 且保持单次批更新
   - `workbench.tsx`：进会话收起主页抽屉的 `closeFilesDrawer()` 包 `queueMicrotask`（本仓库既定手法）
   - `workspace-tree.tsx`：`useWorkspaceEntries` 改「扫描键（root+nonce）派生 entries/loading」；切根重置改按 root 键控 `treeUi` 渲染期派生；预览文件祖先链展开改 `useMemo` 派生并集（effect 仅留 rAF 滚动定位）——行为微收紧：正在预览文件的祖先目录不能手动收起（保证活动可见）
   - `composer-context.ts`：`useProjectFiles` 空根改派生返回 `EMPTY_FILES`，effect 不再同步清空
   - 删 2 处失效 eslint-disable（`workspace-tree.tsx:132`、`workbench.tsx:208`）
2. **A-13 单实例锁**：接入 `tauri-plugin-single-instance` 并**最先注册**；`lib.rs` 把 run() 顶部全部数据层副作用（存储根折叠 / 迁移标记 / SQLite / Tantivy 重建 / 向量库 / AppState 装配）抽为 `bootstrap_state()` 移入 `setup` 钩子——Tauri 源码保证插件初始化先于 setup，第二实例在插件阶段即退出，绝不重复打开 WAL / Tantivy 锁或重放迁移；首实例回调 `show + unminimize + set_focus` 主窗口 `main`
3. **A-10 CI 门禁**：新增 `.github/workflows/ci.yml`——`frontend`（ubuntu-latest：npm ci → typecheck → lint → build，dist 走 artifact）+ `rust`（windows-latest：下载 dist 满足 `generate_context!` 编译期要求 → rust-cache → `cargo test --locked`）；docs/prototype/resource 改动不触发；concurrency 取消旧 run；desktop 根补 `lint` script（与 `typecheck` 对称），本地与 CI 命令字面一致
4. **A-16 死代码清理**：`mock.ts` 删 `initialSessions/initialProjects/demoMessages/richFormatDemo` 死链（422→178 行）；`knowledge-data.ts` 删 localStorage 键常量、示例知识库/文档树、演示正文与切片生成器、4 个格式迁移读取函数（607→104 行，todo 记「约 900 行」为旧规模）；`session-drawer.tsx` 删 `MOCK_WORKSPACE_ENTRIES`，FilesPanel 无 roots 改空态卡片、TerminalPanel `ls` 改真实条目 prop
5. **A-17 过时文案**：About 页去「原型阶段」且版本改 `getVersion()` 动态读取；`project-dialog.tsx` 注释与「（原型为模拟路径）」按真实 `pickDirectory` 更正；删审批卡两处「（原型模拟）」角标；`providers` 持久化注释改 SQLite providers 表、`local-store` 基座说明、MCP 推导与上下文压缩注释指向 todo A-01/A-04、演示终端措辞去「原型」指向 A-07 等——grep「原型」仅剩 2 处有意保留的边界说明

### 验证

- `npx eslint .` 0 errors 0 warnings（apps/desktop 与 packages/ui）✅；`npm run typecheck` / `npm run build` ✅；`cargo test` 107 项全过 ✅
- A-13 双开实测（tauri:dev + 二次启动 debug exe）：第二实例 exit 0 即退、任务管理器单进程、前台窗口切至「方寸阁 · 个人工作台」✅；应用启动渲染正常（主页 / 会话列表 / composer 实测截图）✅
- A-16/A-17 grep 核查：`MOCK_WORKSPACE_ENTRIES` 全仓无命中；「原型」剩余 2 处均为准确边界说明 ✅

### 待办

- [x] A-10 的 GitHub 首跑确认（2026-12-17：run 49945576848 两 job 全绿——前端 ubuntu 三查 + Windows `cargo test --locked` 107 项，约 10 分钟；后续轮次走 rust-cache 增量）
- [x] 「主页→会话→返回→再进会话」反复切换的人工回归（2026-12-17 用户实测无误；条件 Hook 根因已由 rules-of-hooks 清零结构性消除）
- [ ] 下一项按 §0 进入阶段 1：A-01 MCP 真实握手并入工具注册表

---

## 2026-12-05 · 第八轮：常规页排序与主题预览

**目标**：按用户反馈调整常规页设置顺序，完善外观页主题预览。

### 变更清单

1. **常规页排序**：「数据存储路径」移到常规页**最后一项**（顺序调整为 界面 → 数据）
2. **外观页新增「主题预览」**（参考 ZCode 截图结构，按方寸阁实际 UI 定制）：
   - 双卡片并排：明亮预览（Light Glass）/ 暗黑预览（Carbon Glass · 碳素）
   - 每卡含**迷你工作台缩影**：品牌渐变位、新建任务渐变按钮、完全访问 chip、选中/普通任务列表条、composer 输入条 + 渐变发送圆钮；缩影用**硬编码色板**（`THEME_PREVIEW_PALETTES`）绘制，始终呈现各自主题配色，不受全局主题影响
   - 当前主题卡片：品牌渐变「当前生效」角标 + accent 边框高亮；另一卡显示主题名灰角标
   - **点击卡片即切换对应主题**（与下拉联动）
3. 预览卡布局 `grid-cols-2`，卡片 `lite` 底 + min-w-0，遵循窗口适配规范

### 验证

- `npm run build` ✅
- 截图回归 ✅：常规页顺序（界面→数据）；外观页双预览卡渲染（暗黑生效态 accent 边框 + 渐变角标）；点击「明亮预览」→ 全局切明亮、角标互换、下拉同步「明亮」、缩影保持各自配色；切回暗黑正常

---

## 2026-12-05 · 第七轮：常规页签与数据存储路径

**目标**：按用户反馈补充常规设置、精简项目弹窗。

### 变更清单

1. **设置页默认选中「常规」**：`SettingsPage` 初始 `active` 由 `appearance` 改为 `general`
2. **常规 · 数据存储路径**（参考 ZCode 截图，zcode 相关替换为 sanctum-pavilion）：路径框（folder 图标 + truncate）+「选择文件夹 / 保存」按钮组；描述注明后缀 `.sanctum-pavilion/v2` 不可更改；原型交互：选择文件夹→更新草稿路径（mock `D:\sanctum-pavilion-data`），有改动时「保存」激活，保存后 toast 确认（实际迁移 Tauri 阶段接入）
3. **去掉项目弹窗「设备」选择**：创建/编辑弹窗删除设备行；`Project.device` 字段从类型/mock/创建逻辑/项目选择搜索中全部清理（单机应用无多设备场景）
4. **源文件夹列表限高降为 2.5 行**：`max-h-[200px]` → `max-h-[126px]`（44px×2 + gap×2 + 22px 半行，第三行露出一半提示还有内容）；创建/编辑弹窗同步

### 验证

- `npm run build` ✅、`npm run lint` ✅
- 截图回归 ✅：设置页进入即「常规」选中、数据存储路径行布局与参考一致（保存无改动时禁用）；选择文件夹→保存激活→保存 toast；编辑弹窗无设备字段、2 文件夹自然高度 96px、4 文件夹时列表 126px 截断（第三行露半）+ 内滚、弹窗无溢出

---

## 2026-12-05 · 第六轮：文件夹列表限高与窄窗口抽屉

**目标**：按用户反馈细化弹窗滚动策略与窄窗口侧栏形态。

### 变更清单

1. **项目弹窗源文件夹列表限高**：创建/编辑弹窗的文件夹列表容器 `max-h-[200px] min-h-11 overflow-y-auto`（最少显示 1 行、最多约 4 行，行 `shrink-0` 防压缩）—— 列表自身内滚，弹窗整体不再滑动，名称/图标等表单项不滚出视野；`DialogBody` 保留作为极小窗口兜底
2. **窄窗口自动折叠 + 悬浮抽屉**（断点 `max-width: 1023px`）：
   - `workbench.tsx` 以 matchMedia 监听断点：进入窄窗口自动折叠侧栏（含初始加载）
   - 窄窗口下展开时侧栏以**悬浮抽屉**呈现：`fixed inset-y-3 left-3` + 半透明遮罩 + 增强阴影 + 入场动效，不挤压会话区域
   - 关闭方式：点遮罩 / Esc（Radix 弹层打开时优先归其处理）/ 折叠按钮 / Ctrl+B
   - `Sidebar` 增加 `className` 透传（抽屉阴影）
   - 恢复宽窗口后侧栏回到常规挤压式（不自动展开，保持用户折叠状态）

### 验证

- `npm run build` ✅、`npm run lint` ✅
- 截图回归 ✅：900×700 加载即折叠 → 点击展开为抽屉（遮罩变暗、不挤压主区）→ 点遮罩关闭 → 抽屉内打开编辑弹窗连续添加 4 文件夹：列表内滚（弹窗内容区 `bodyScrollable=false`，列表 `folderListScrollable=true`）、弹窗 587px 无溢出、关闭钮有图标 → 恢复 1600×1000 展开为挤压式侧栏

---

## 2026-12-05 · 第五轮：侧栏两级分区与全 UI 尺寸治理

**目标**：按用户反馈重构侧栏分区结构，系统性治理所有组件/弹窗的窗口尺寸适配，并将适配规范沉淀为开发文档。

### 变更清单

1. **侧栏两级分区**（参考 ZCode 截图）：顶层「项目」分区（组头可折叠，右侧「+ 新建项目」按钮）收纳所有项目分组；「任务」分区（可折叠，右侧「+ 新建任务」）收纳不在项目中的任务（含项目被删除的任务）；新增 `TopGroupHeader` 组件（chevron 折叠 + 阻断冒泡的操作按钮区）；新建项目入口同时保留在项目选择弹层
2. **弹窗高度治理**（点名问题：编辑项目弹窗文件夹列表无限增高）：
   - `DialogContent` 改 `flex flex-col + max-h-[calc(100dvh-48px)]`
   - 新增 `DialogBody`（`flex-1 min-h-0 overflow-y-auto`）：标题与 footer 固定、内容区内滚；创建/编辑项目、完全访问确认弹窗均已套用
   - 实测：900×600 下连续添加 4 个文件夹，弹窗高度封顶 552px、内容内滚、footer 可见
   - 顺带修复：弹窗关闭按钮补上缺失的 X 图标
3. **设置侧栏去掉「搜索设置」**：删除搜索框与导航过滤逻辑
4. **900×600 弹层溢出修复**（用户点名：选择项目下拉完全超出窗口且无法滑动）：
   - 根因：固定公式 `calc(100dvh-120px)` 假设触发器位置失效（composer 居中位置随窗口变化）
   - 修复：`PopoverContent` 全局改用 Radix 定位变量 `max-h-[var(--radix-popover-content-available-height,85dvh)] + overflow-y-auto`（flip 后自动取当前侧可用空间，超限整层滚动）；项目弹层内部 max-h 同步改用该变量（搜索/底部固定、列表内滚）；模型弹层同步
   - 实测：900×600 弹层 bottom=588（留 12px 边距）、列表内滚、底部固定项可见
5. **UI 尺寸适配规范落档**：architecture.md 新增「§7 UI 开发注意要点」——浮层用 Radix 变量限高、弹窗内容用 DialogBody、长列表必须内滚（min-h-0 链）、宽度 min() 约束、提交前多尺寸核对清单

### 验证

- `npm run build` ✅、`npm run lint` ✅
- 截图回归 ✅：900×600 全页（两级分区/ composer 自适应/无变形）、项目弹层边界（溢出 -12px 即安全）、编辑项目弹窗 4 文件夹场景（高度封顶 552px、footer 固定）、设置页无搜索框

---

## 2026-12-05 · 第四轮：模式体系、草稿会话与小窗口适配

**目标**：按用户反馈调整模式选择逻辑、任务生命周期与折叠态形态。

### 变更清单

1. **模式体系重构**（参考 ZCode 截图）：计划模式从 `ModeId` 拆出，成为 `composer.plan` 独立开关，可与权限模式并存；权限模式三档（变更前确认/自主模式/完全访问）；模式下拉 = 计划 toggle + 分隔 + 三档单选；计划开启后 composer 底行出现「💡 计划」chip（点击关闭）；**切换到完全访问弹出安全确认弹窗**（风险条目/警示文案/风险勾选，勾选后「确认启用」才可用，关闭复位勾选）
2. **任务删除**：`store.deleteSession`（删除选中项时回到草稿态）；任务行 hover 时相对时间替换为删除按钮（红 hover），点击删除 + toast
3. **草稿会话机制**：「新建任务」不再直接 createSession —— 置空 `selectedSessionId`、清空项目关联、聚焦输入（Composer 暴露 `startDraft` ref 方法）；**发送第一条消息才真正创建任务**；项目组「新建会话」同机制并把项目带入 composer（toast 提示）
4. **折叠态形态**：删除 48px 玻璃窄条 `CollapsedSidebar`，折叠后整个侧栏消失，主区左上角仅浮动品牌按钮（方火 logo，hover 替换为展开图标）；`CollapseToggle` 抽为复用组件（品牌行/折叠态）
5. **小窗口适配**：`PopoverContent` 增加 `collisionPadding=12` 与 `max-h-[calc(100dvh-24px)]`；项目弹层改 `max-h-[min(380px,calc(100dvh-120px))]`（搜索/底部固定项 flex-none，列表弹性内滚）；模型弹层加 `max-h-[calc(100dvh-100px)]`

### 验证

- `npm run build` ✅、`npm run lint` ✅
- 截图回归 ✅：模式下拉结构、计划 chip 并存、安全确认弹窗全流程（勾选前禁用→勾选→启用）、任务 hover 删除 + toast、新建任务不落库（行数不变 + textarea 聚焦 + 项目重置）、发送落库至「不在项目中」、项目新建会话带入项目（chip 显示 + toast）、折叠态仅浮动 logo、1100×650 小窗口弹层完整无溢出

---

## 2026-12-05 · 第三轮：侧栏折叠与设置页全屏

**目标**：按用户反馈细化品牌区/项目分组交互，设置页对齐 ZCode 结构。

### 变更清单

1. **品牌区折叠**：hover logo 原位替换为 PanelLeft 折叠按钮（Tooltip「折叠侧边栏 Ctrl+B」）；新增 `CollapsedSidebar`（48px 玻璃窄条 + 展开按钮）；`workbench.tsx` 增加 `sidebarCollapsed` 状态与 `Ctrl+B` 快捷键（仅主页视图）
2. **项目分组折叠**：组头（含「不在项目中」）点击非按钮区域切换展开/折叠，chevron 旋转（spring）；操作按钮区 `stopPropagation` 不触发折叠
3. **主题命名**：设置页「碳素暗黑」改「暗黑」
4. **设置页全屏重构**：进入后不渲染侧栏，占满屏幕；左导航（返回工作区 / 搜索设置即时过滤 / 分组：基础设置→常规·外观、系统→关于）+ 右内容（大标题 + GroupCard 行式卡片）；新增 `components/popover-select.tsx` 玻璃下拉；外观主题改下拉选择（暗黑/明亮/跟随系统）
5. **弹层选中自动收起**（顺带修复）：PopoverSelect / 项目选择 / 模式选择改为受控 open，选中后关闭；项目弹层的「创建项目」点击时先收起再开弹窗

### 验证

- `npm run build` ✅、`npm run lint` ✅
- 截图回归 ✅：品牌 hover 替换、折叠窄条、项目折叠 chevron、全屏设置页（常规/外观/关于）、主题下拉「暗黑」选中态、明亮↔暗黑切换、返回工作区恢复主页

---

## 2026-12-05 · 第二轮：主页交互细化

**目标**：按用户反馈优化侧栏与弹层（参考 ZCode 截图的行式侧栏）。

### 变更清单

1. **去掉主区右上角悬浮 logo**：`App.tsx` 删除固定定位的 BrandLogo 装饰块（窗口装饰统一留给 Tauri 标题栏阶段）
2. **项目选择弹层高度约束**：`project-picker.tsx` 列表滚动区由 `flex-1` 改为固定 `max-h-[240px] overflow-y-auto`，项目多时内部滚动，搜索框与底部固定项始终可见
3. **任务列表去搜索**：`sidebar.tsx` 删除搜索按钮、行内搜索框与 keyword 过滤逻辑；「任务列表」头仅保留标题
4. **新建任务改行式**：参考 ZCode 截图，由全宽渐变大按钮改为侧栏行（`+` 图标 + 文字 + 右侧灰色 `Ctrl+N`），hover 轻底
5. **项目分组头新增操作按钮**（hover 显示，带 Tooltip）：新建会话（MessageSquarePlus，在该项目下创建会话）、查看文件（Folder，原型 toast 展示源文件夹路径，Tauri 阶段接系统文件管理器）、编辑项目（Pencil，原有）
6. **侧栏底部精简**：删除用户头像/名称/本地模式/主题切换，仅保留设置齿轮按钮；新增 `components/settings/settings-page.tsx`（返回 + 外观三选一主题卡片 + 关于卡片），主题切换入口移入设置页；`workbench.tsx` 增加 `view: home | settings` 视图切换
7. `theme-provider.tsx` 导出 `Theme` 类型供设置页使用

### 验证

- `npm run build` ✅、`npm run lint` ✅
- 截图回归 ✅：主页（行式新建任务、组头三按钮、底部仅设置、右上角无 logo）、设置页（主题卡片选中态）、项目弹层（列表 212px 未溢出、固定项可见；DOM 实测 max-h 生效）

---

## 2026-12-05 · 主页工作区原型

**目标**：摒弃脚手架初始化代码，完成主页工作区的搭建与改造（液态玻璃风格 + ZCode 参考布局的减法版）。

### 变更清单

**主题与令牌**
- `packages/ui/src/styles/globals.css`：整体重写 —— liquid-glass-ui.html 的设计令牌移植（碳素暗黑/明亮双主题、四级玻璃 `glass/glass-strong/lite/field`、品牌渐变、weave/grain 背景），shadcn 语义变量映射到玻璃令牌，新增 `@utility` 工具类与 `page-in`/`breathe` 动画
- `apps/web/src/components/theme-provider.tsx`：重写，去掉脚手架 demo 的 `d` 键切换彩蛋；默认 `dark`，保留 system 跟随与防闪烁过渡

**共享 UI 包**
- 重写 `button.tsx`：default=品牌渐变 / secondary=玻璃输入域 / ghost / destructive；spring 回弹动效
- 新增 `input.tsx`、`textarea.tsx`（聚焦辉光）、`dialog.tsx`（玻璃弹窗）、`popover.tsx`（玻璃弹层 + Item/Label/Separator）、`tooltip.tsx`、`badge.tsx`（7 种语义变体）

**品牌资产**
- 新增 `scripts/clean-icons.mjs`：iconfont 原件清洗管道（去 DOCTYPE/t=/p-id= 等冗余，保留彩色），`npm run icons` 一键执行
- 清洗产物 23 个图标 → `apps/web/src/assets/brand-icons/`
- 新增 `components/brand.tsx`：BrandMark（logo.svg 内联 currentColor）/ BrandLogo（渐变徽标）/ BrandIcon（彩色图标注册表，8 个）
- `apps/web/public/favicon.svg`：方火 + 品牌渐变

**应用层（apps/web）**
- `index.html`：中文 lang、标题「方寸阁 · 个人工作台」、favicon
- `lib/types.ts + mock.ts + store.tsx`：Project/Session/Mode/Model 领域模型，Context store（项目 CRUD、任务创建、composer 状态）
- `components/toast.tsx`：轻量玻璃 toast
- `components/workbench/*`：主页工作区全套
  - 侧栏：品牌行、新建任务（Ctrl+N）、任务列表搜索、按项目分组（彩色 avatar、运行中呼吸点、相对时间、hover 编辑入口）、不在项目分组、底部用户/设置/主题切换
  - 主区：时段问候语 + Composer（项目关联 chip、自适应 textarea、模式/模型/发送）
  - 弹层：项目选择（搜索 + 创建入口 + 不在项目中）、权限模式四档、模型两级选择（供应商→模型+思考强度滑块）
  - 弹窗：创建项目（名称/标识图标/设备/源文件夹 mock）、编辑项目（主要文件夹、删除二次确认）

### 验证

- `npm run typecheck` ✅、`npm run build` ✅（tsc + vite，产物 gzip JS 126KB / CSS 9KB）
- 浏览器截图回归 ✅：主页（暗黑）、项目弹层、模式弹层、模型两级弹层、创建/编辑项目弹窗、明亮主题切换、toast、新项目入库 + composer 自动关联

### 明确不做（本轮）

自动化/插件市场入口、输入框下方快捷卡片、语音输入、worktree、远程连接 —— 均未出现在代码与文案中（见 docs/design/README.md 边界）。

### 待办（下轮）

- [ ] Tauri2 壳接入（见 architecture.md §6）
- [ ] 会话详情页（消息流 + 流式输出，复用 liquid-glass-ui.html 会话页样式）
- [ ] 清理未使用的 `@radix-ui/themes`、`@radix-ui/react-icons` 依赖
- [ ] 设置页占位转正
