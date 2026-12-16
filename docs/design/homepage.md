# 主页工作区 · 信息架构与交互设计

> 视觉语言见 [design-language.md](./design-language.md)（墨与朱）。布局骨架沿用「侧栏任务列表 / 问候语 / 会话输入框」三段式。
> 范围：主页原型（web）。会话详情页、Tauri 壳为后续迭代。

## 1. 布局总览

```
┌──────────────┬──────────────────────────────────────────────────┐
│ [印] 方寸阁 ⇤│  主区（方格点阵 + 颗粒之上）                        │
│ ＋ 新建任务 ⌃N│                                                  │
│              │              问候语（时段化 · 宋体）                 │
│ 项目        ＋│        「晚上好，今晚想做点什么？」                  │
│ ▾ ▦ 项目 A  ⋯│             方寸之间 · 掌控一切                      │
│     · 任务 1 │                                                  │
│ ▸ ▦ 项目 B   │        ┌────────────────────────────┐            │
│              │        │ ▦ 选择项目 ▾                │            │
│ 任务        ＋│        │  向方寸阁提问…              │            │
│     · 任务 2 │        │ [+] [变更前确认 ▾]    [GLM▾] [↑] │         │
│              │        └────────────────────────────┘            │
│ ⚙ 设置       │         Enter 发送 · Shift+Enter 换行              │
└──────────────┴──────────────────────────────────────────────────┘

折叠态：侧栏收起为 48px 窄栏（面板表面 + 右缘 1px 分隔线），
自上而下为「展开侧栏」「新建任务」「设置」三个图标钮，主区占满。
```

- 侧栏与窗口融为一体：面板表面（`--surface-1`）+ 右缘 1px 分隔线，没有外边距与圆角浮卡；主区直接置于背景场景上。
- 背景场景：全屏颗粒（纸纹）+ 仅主页空白区可见的方格点阵。会话页与设置页的内容面板是实色，不透出点阵。
- 桌面窗口控制（最小化/关闭等）属 Tauri 阶段，原型不模拟。

## 2. 侧栏

| 区块 | 内容 | 交互 |
| --- | --- | --- |
| 品牌行 | 方印（朱砂底的方火徽标）+「方寸阁」+ 小字 `SANCTUM PAVILION · 原型`；**行尾是独立的折叠按钮**（PanelLeft 图标） | 点击折叠按钮或 `Ctrl+B` 折叠侧栏。折叠按钮常驻可见，不再用「悬停 logo 原位替换」 |
| 折叠态 | 48px 窄栏，自上而下：展开侧栏（方印图标）、新建任务、底部设置 | 点击或 `Ctrl+B` 展开 |
| **窄窗口（<1024px）** | 加载/拖入窄窗口时**自动折叠**；展开时侧栏以**悬浮抽屉**呈现：左侧 fixed 定位 + 半透明遮罩 + 强阴影，**不挤压会话区域** | 点击遮罩、Esc（无其他弹层时）或折叠按钮关闭抽屉；恢复宽窗口后侧栏回到常规形态 |
| 新建任务 | **行式操作**：`+` 图标 + 文字 + 行尾快捷键提示 `<kbd>Ctrl+N</kbd>` | 点击开启**草稿会话**：不创建任务，清空项目关联（默认不在项目中）并聚焦输入；**发送第一条消息后才真正创建任务** |
| **「项目」分区** | 分区标题（12px 辅助色，可折叠）+ 行尾 **`+` 新建项目**按钮 | 点击标题折叠/展开整个分区 |
| ├ 项目行 | chevron + 彩色 avatar + 项目名 + 行尾「⋯」按钮 | **点击行主体 → 折叠/展开**该项目（chevron 旋转）；**点击「⋯」→ 菜单：在此项目中新建任务 / 查看源文件夹 / 编辑项目**；无任务时显示带下一步的空状态 |
| **「任务」分区** | 分区标题 + 行尾 **`+` 新建任务**按钮；收纳**不在项目中的任务**（含项目被删除的任务） | 点击标题折叠/展开；空时显示带快捷键提示的空状态 |
| 底部 | 带文字的「设置」行 | 点击进入**全屏设置页** |

任务项（行高 30px，缩进对齐项目名）：标题单行截断 + 行尾相对时间（刚刚 / n 分钟 / 2 小时 / 1 天，等宽数字）；运行中的任务左侧带呼吸光点。**行尾是固定宽度的槽位**：默认显示时间，悬停或键盘聚焦时切换为删除按钮（图标钮 24×24），切换不引起布局跳动。**选中态为左侧 2px 朱砂线 + 文字提亮**，不加整块彩色底。

任务行由两个并列控件组成——「选中」按钮占满整行，「删除」按钮绝对定位在行尾槽位，两者是兄弟节点而非嵌套（可访问性要求：不嵌套交互元素）。点击删除弹 Popover 二次确认（「删除该任务？×××及其全部对话记录将被删除，操作不可恢复」取消 / 删除）。

## 3. 主区（视图：主页 / 会话详情页 / 全屏设置页）

### 3.1 问候语

时段文案（取本机时间）：

| 时段 | 文案 |
| --- | --- |
| 05–11 | 早上好，今天从哪件事开始？ |
| 11–13 | 中午好，午休前要安排点什么？ |
| 13–18 | 下午好，交给我吧 |
| 18–23 | 晚上好，今晚想做点什么？ |
| 23–05 | 夜深了，注意休息 |

副文本（口号落款，`text-label` 12px、`--text-3`、字距 0.08em）：`方寸之间 · 掌控一切`。主文案用标题宋体 28px / 600（`font-heading text-display`）。

输入框下方有一行居中的快捷键提示（`--text-3`）：`Enter 发送 · Shift + Enter 换行`。

### 3.2 会话输入框（Composer）

卡片表面容器（`.surface-card`，圆角 12px；编辑器聚焦时边框转 `--border-strong`；**宽度与会话消息流一致（max-w 46rem）**，主页草稿态由外层 42.5rem 容器收窄），内部三行：

1. **顶行（题签行）**：比容器暗一档的工具行，下接 1px 分隔线。项目 chip（项目 avatar 或文件夹图标 + `选择项目`/已选项目名 + chevron）→ 打开项目选择弹层；chip 右侧可出现 ✕ 清除关联。
2. **输入行**：`contenteditable` 富文本输入区自适应增高（max ~7 行），placeholder：`向方寸阁提问，使用 @ 添加上下文，/ 选择命令或能力`。输入 `@` 唤起**项目文件浮层**、`/` 唤起**技能与指令浮层**（见 §4.6 / §4.7）。**引用内联在文本中**：选中项以 token 原文留在光标处（文件 `[名称](相对路径)`、附件 `[名称](attach:名称)`、技能 `[名称](skill:id)`、知识库 `[名称](kb:id)`、指令 `/token`），并在输入区内直接渲染为行内 **pill**（图标按类别着色 + 浅色底，hover 显示完整路径）；删除 pill 即删除其原文 token。**pill 为紧凑 chip**（宽度不随原文增长，上限 11rem）：超长文件名按「保留头尾 + 中间省略」压缩并保留扩展名（`knowledge-grap…tsx`），完整路径在 `title` 中，CSS `truncate` 兜底（label 需 `min-w-0` 才能收缩）。

**输入区排版（为何不用「透明 textarea + 镜像层」）**：镜像层与 textarea 是两套排版 —— pill 比 token 原文窄，会导致光标、选区、点击落点与看到的文字错位。因此输入区改为 `contenteditable`：文本节点存原文、pill 为 `contenteditable=false` 的 `span[data-raw]`，DOM 与原文可无损互转（`serialize` / `renderValue`），光标与选区由浏览器按可见内容计算，天然一致。约束：程序写入（勾选 token）时不设置 DOM 选区（否则会抢焦点使 Radix 弹层关闭），仅记录偏移；输入法组字期间不介入 DOM。
3. **底行**：
   - 左：`+` 附加钮（旋转 45° 反馈）→ **附加菜单**（附件 / 技能 / 知识库，见 §4.5）；
   - 左中：**模式 chip**（带 1px 边框的小圆角标签；图标随模式变化 + 模式名 + chevron）→ 模式选择弹层；处于「完全访问」时文字与边框转警告色；
   - 右：**上下文环形进度**（仅会话页，见 §3.3，位于模型 chip 左侧）；
   - 右：**模型 chip**（供应商点标 + 模型名 + 思考档位 + chevron）→ 模型选择弹层；
   - 最右：发送钮（朱砂实底的方形圆角钮，ArrowUp；按下有下沉回弹的「落印」反馈）；输入为空时禁用。
   - ❌ 无语音按钮、无「电脑操作」chip、下方无快捷卡片。

Enter 发送 / Shift+Enter 换行。主页模式发送 → 创建任务并进入会话详情页；会话页模式发送 → 追加消息并流式生成。生成中发送钮切换为胭脂描边的停止钮（Esc 亦可停止；`@` / `/` 浮层打开时 Esc 优先收起浮层）。

**上下文引用随消息入库**：发送时从输入文本解析 token 写入 user 消息（`contextRefs`），消息正文保留 token 原文，会话页用户气泡用同一套 pill 样式（`PILL_CLASS` + `PillContent`）把 token 显示为内联 pill；请求模型时在正文后追加「本轮上下文」说明行（附件 / 引用文件 / 启用技能 / 额外知识库 / 执行指令分组）。**知识库检索计划**：发送时由输入文本与项目绑定推导 —— 显式指定（`+` 菜单 / `[名称](kb:id)` 引用，仅从这些知识库检索，未命中也不越权查询其它库）> 项目绑定（交由模型自行判定是否检索、检索哪些）> 未绑定且未指定（不触发检索；用户要求检索时由模型提示需要指定或绑定）。检索本身是**工作流内的一项工作项**：由内置工具序列执行（`kb_list` 查看可用知识库 → `kb_docs` 查看文档 → `kb_search` 检索），以工具步骤呈现在工作过程中，不再挂在输入框下；检索注入量受上下文余量约束，余量不足时裁减并提示。**列举意图与检索意图分流**：输入带「查看/查询/有哪些/能用的…知识库/文档」等列举意图时，工作流只逐个库 `kb_docs` 列文档清单、不执行 `kb_search`，最终回答基于清单作答；`kb_list` 始终列出系统内全部知识库（含文档数），不因项目绑定收窄。**检索结果注入最终回答**：工作流知识库阶段产出的摘要（可用知识库 / 文档清单 / 检索命中）以 system 轮注入本轮模型上下文，回答基于实际检索数据，而不是凭空猜测。

### 3.3 会话详情页（真实收发 + tokens 统计）

选中任务后主区进入会话详情页（草稿态 `selectedSessionId === null` 仍为主页问候视图）。

**头部**（与窗口融为一体的 `surface-1` 实色条，48px 高 + 1px 底分隔线，无浮卡外边距，左→右）：**视图页签** —— `会话`（MessagesSquare）/ `轨迹`（Route）/ `产出`（Package），当前页签用**底部 2px 朱砂线**标记（呼应主页任务行选中态），非当前为辅助色；分隔线；任务标题（**宋体 14px**，truncate）+ 项目 chip + 「n 轮对话」（按轮分组计数，非消息条数）；右侧 **批量管理按钮**（ListChecks，进入按轮勾选删除模式，仅会话页签生效，切离自动退出）与 **侧边栏开关**（PanelRight / PanelRightClose，开合右侧抽屉）——两者开启态用中性选中底，不用朱砂。会话发起后**项目不可变更**：会话页 Composer 隐藏项目选择行（项目选择仅存在于主页草稿态）。

**消息流**：内容列最大宽 46rem（较原 42.5rem 加宽），轮间距 24px；滚动容器独立约束高度，长消息流内部滚动，页面本身不溢出。底部 Composer 区为与头部对称的 `surface-1` 实色条。空态（无消息）为「图标 + 标题 + 下一步」三段式，不再是单行灰字。

**轨迹页签**：按轮时间线（圆点 + 连接线，失败轮红点），每轮卡片：`第 n 轮` + 时间 + 提问摘要（line-clamp 2），下方逐条 assistant 状态行 —— 状态（已完成 / 生成中 / 失败 / 已中断）+ 模型名 + 输入/输出 tokens + 用时。

**产出页签**：自动汇总所有完成回复中的代码块（``` 围栏，split 解析规避正则），**按对话轮次分组** —— 分组头一行展示该轮**用户输入原文**（剥离内联上下文 token 后 truncate 单行，超长省略）+ 右侧 meta（`n 个文件 · 时间`）+ chevron（展开旋转，`ease-spring`）；默认**仅最新一轮展开**，历史轮收起为一行标题，点击分组头切换展开 / 收起（用户显式状态优先于默认）。组内卡片含序号、语言徽章、行数、前 10 行等宽预览与复制按钮；无产出时显示空态说明。

**右侧抽屉侧边栏**（`session-drawer.tsx`，`aside[aria-label="会话侧边栏"]`，右缘 `surface-panel` 面板）：默认宽 608px，**左缘手柄可拖拽调宽**（`320 ~ 760px`，localStorage `fangcun-drawer-width` 持久化，双击恢复默认；`max-w-60vw` 防小窗溢出）。顶栏为工具页签条 —— 无页签时显示「开始」chip（Compass 图标）；打开工具后变成可切换 / 可关闭（×）的页签（`文件` / `powershell` / `浏览器`），`+` 弹出工具菜单（工作区文件 / 新建终端 / 浏览器）；**右上角**为全屏按钮（Maximize2，全屏时变 Minimize2 = 退出，位于收起按钮左侧）与收起按钮（**PanelRightClose**，与会话头部展开按钮 PanelRight 同组图标）；页签状态提升于 ChatView，关闭抽屉后重新打开不丢失。**全屏态**抽屉 `flex-1` 占掉会话页（会话主区 `display:none` 隐藏，退出后恢复消息流滚动位置），拖拽手柄隐藏。内容：

- **开始**：居中三张工具卡 —— 工作区文件（浏览会话工作区的文件 · Ctrl + P）、新建终端（在会话工作区运行命令 · Ctrl + `）、浏览器（浏览网页 · Ctrl + T）；❌ 无「会话数据诊断」「更多工具」。
- **工作区文件**：路径行（项目主文件夹路径；无项目显示「未关联项目工作区」）+ 刷新 / 搜索（展开内联过滤输入框）+ mock 文件列表（文件夹 / .md / .zip / .html 彩色图标）。
- **终端**：`PS {工作区路径}>` 演示终端，支持 `ls` / `clear` / `help`，其余命令输出「无法识别」提示（原型演示）。
- **浏览器**：地址栏（后退 / 前进 / 刷新 / 外链按钮；无协议自动补 `https://`；历史栈支持前进后退）+ sandbox iframe 内嵌预览（部分站点禁内嵌时提示外链打开）；空态「输入 HTTP(S) 地址开始浏览」。

**消息流**（居中限宽 46rem，自动吸底、用户上滚暂停跟随；切到 `轨迹` / `产出` 再切回时**滚动位置保持** —— 原本吸底的回到底部，其余回到离开前的位置；**离开底部时右下角悬浮「回到底部」圆形按钮**（ArrowDown + tooltip，点击平滑回底并恢复吸底，回到底部后自动隐藏））：

| 消息 | 呈现 |
| --- | --- |
| user | 右对齐中性气泡（`--surface-2` + 中性描边，12px 圆角、右下小圆角）；正文中的上下文 token 渲染为内联 pill（见 §3.2）。不用朱砂底——每条消息一块淡红会让朱砂失去标记作用 |
| assistant pending | 三点跳动加载 |
| assistant streaming | 思考过程折叠块（**实时输出中**）+ 正文增量渲染 + 品牌色闪烁光标 |
| assistant done | 正文 + **思考过程折叠块**（Brain 图标，完成态默认收起、生成中默认展开，内容限高内滚）+ footer 操作行 |
| assistant error | 红色卡片：错误原因（网络/CORS、HTTP 状态与 API 报错、鉴权提示）+「重试」按钮（沿用原消息位置重建上下文） |

**Markdown 排版**（`md-lite.tsx`）：正文 14px / 行高 1.7；标题用**语义标签 + 宋体**（Markdown `#`→`h2`、`##`→`h3`、`###/####`→`h4`，避免页面层级跳跃），字号阶梯 **16/15/14px 三档，全部 ≥ 正文 14px**（此前 `###` 用 13px 比正文还小、难与正文区分），统一 semibold + 主文本色，靠字号 / 字重 / 颜色 / 宋体与正文区分；代码块与表格用凹陷表面 + 8px 圆角，块头语言标签为 11px 辅助色；**Mermaid 图为限高拖拽画布 + 右侧侧边栏查看器**：卡片内视口最大高度为 `min(60vh, 26rem)`（约 416px），完整 SVG 始终渲染在 DOM 中；默认按可用宽度等比缩放（宽度 `calc(min(100%, 原宽) × 缩放)`，100% = 适应宽度且不放大），超出部分可在视口内按住拖拽平移（原生滚动条同时可用），不把会话撑到极长。渲染完成后用离屏 `getBBox()` 校正 mermaid v12 偏小的 viewBox——否则右侧节点与底部节点会被 SVG 自身视口裁掉（实测右侧越界约 56 单位、底部约 39 单位），校正后整图完整。头部提供缩小 / 百分比 / 放大 / 复制与「展开」：展开在右侧会话侧边栏打开 Mermaid 页签，查看器打开时整图适应窗口，支持拖拽平移、滚轮平移、Ctrl/⌘ + 滚轮缩放、百分比适应、双击适应窗口，以及源码 | 预览切换、复制、导出 SVG（矢量）/ PNG（2×，带当前主题底色）。卡片底部在内容超出时提示「图表较大，可拖拽查看」并提供侧边栏展开入口。**Mermaid 配置固定为「顶层 `htmlLabels: false` + `flowchart: { minNodeWidth: 0, wrappingWidth: 200, nodeSpacing/rankSpacing: 50 }`」**——mermaid v12 的 HTML 标签路径会把 foreignObject 初始的 10×宽度 高度（约 1200px）当成节点高度参与排版，导致每个节点被撑成上千像素高、整图变成上万像素的稀疏巨图（节点七零八落）；同时 v12 默认 `minNodeWidth/wrappingWidth = 120` 会把小节点强行撑宽。改用 SVG `<text>` 标签并覆盖尺寸默认值后，节点尺寸与画布恢复 v11 风格；配色绑定设计令牌（base 主题 + themeVariables 读取 `--surface-*/--text-*/--border-*` 实际值，双主题下节点、连线与边标签文字均为语义色而非内置灰）；流式生成期间防抖 800ms 重渲染、围栏闭合后立即渲染；引用块为朱砂左缘线 + 中性淡底；链接朱砂下划线、行内代码中性底；任务列表勾选态为中性实心（非朱砂）。轨迹页状态点：失败胭脂、生成中黛青、完成石绿、已中断赭黄；时间线圆点用中性色，不用朱砂。

**每条消息 footer**（顺序固定）：`复制 + 删除 + 用量 + 时间`（user 无用量项，整体右对齐）。**删除需二次确认** —— 单轮点击删除弹 popover（「删除该轮对话？将移除这一轮的全部 x 条消息」+ 取消 / 删除）；assistant 的**用量 chip 默认纯文字**（`用量 {n} tok`，无边框底色），悬浮或 popover 展开时才出现背景与边框，点击弹 Token 用量 popover：总用量、模型（提供方 / 模型名）、输入、输出、输出速度（TPS）、首 token（TTFT）、模型用时；中断标「已中断」，usage 缺失注明本地估算。**明细行排版**：label 固定单行不换行（`shrink-0 + whitespace-nowrap`，窄弹窗下不被值挤压换行），值超宽省略（`truncate`）+ 原生 `title` tooltip 看全量。tokens 紧凑格式：≥1M 用 M、≥1K 用 K。时间：当天 `HH:MM`，跨天 `M月D日 HH:MM`。

**轮次删除**：footer 删除按钮二次确认后**一次删除该轮**（user + 其后的 assistant）；头部「批量管理」进入勾选模式 —— 每轮左侧 checkbox，底部操作条（已选 n / m 轮 · 全选 / 清除 / **删除所选**（弹 popover 二次确认，不可恢复提示） / 完成），Composer 暂被操作条替换。

**思考过程**：模型返回 `reasoning_content / reasoning / thinking_delta` 时记录并实时打印；时间线中的模型思考步骤**惰性创建**（首个 reasoning 增量到达才建步骤，端点不返回思考时不会留下空的「思考 0.x 秒」块）；纯问答输入虽不触发工作流，但仍会生成一步确定性的「理解问题」思考（问句类型 + 作答策略），保证过程至少体现对用户的语义理解；请求时按所选档位合并**档位参数映射**（模型弹窗中由用户显式选择「思考配置」模板预填，不按模型 ID 自动识别；「无思考」档也有自己的关闭映射，档位真正生效）；思考强度档位来自所选模型的 `reasoningLevels` 配置（无配置则隐藏滑块、chip 不显示档位）。

正文用轻量 Markdown 渲染（`md-lite`，除 KaTeX / Mermaid 外无第三方依赖）：代码块（语言标签 + 复制）、标题、列表、任务列表、表格、引用、行内加粗/代码/链接/图片、Mermaid 图、HTML 预览与 **KaTeX 公式**（行内 `$…$` 与 `\(…\)`、块级 `$$…$$` 与 `\[…\]`、`math/latex/tex/katex` 围栏；流式中未闭合的公式按已有内容渲染）。公式排版约束：**行内公式必须是普通 inline 盒**（不加 overflow / 不做 inline-block）——`overflow-x:auto` 会按规范连带把 `overflow-y` 变为 auto，包裹层就成了纵向滚动容器，分式上下溢出时冒出 y 轴滚动条，且 overflow 非 visible 的 inline-block 基线退化为下边距边缘、公式下沉压住下一行；块级公式容器用 `overflow-x:auto + overflow-y:hidden`（KaTeX 官方样式曾用口径）。

**上下文构建**：历史 user 全带；assistant 仅带 done 且非空（error/中断截断内容不进上下文）；**仅生成类模型（LLM/VLM）可发起对话**，未选模型时发送提示配置。

**上下文环形进度**（Composer 底行，模型 chip 左侧）：SVG 圆环 + 百分比，**真实数据** —— 以「下一次请求实际会发送的内容」为准（锚点法：最近一条真实 usage 的 input + 该轮输出 + 其后新增消息；无 usage 时按字符估算，数值带 `~` 前缀；压缩后的旧 usage 失效，回退估算）；分母为所选模型的上下文窗口。点击弹 popover：「上下文已用 n%」+ `~x / y` + 水平进度条（带 **85% 阈值刻度**）+ 对话消息 / 上下文窗口 / 剩余余量 + 「压缩上下文」入口 + 「达到 85% 自动压缩」开关（localStorage `fangcun-auto-compact`）；进度 >70% 转橙、>85% 转红。模型无 contextWindow 时隐藏。

**上下文压缩（compaction）**：把较早的轮次替换为一条**摘要消息**（`ChatMessage.compaction`，摘要以 `system` 轮参与请求；保留最近 2 轮原文）。触发方式：① 手动 —— 上下文 popover 的「压缩上下文」或 `/compact` 指令（指令后仍可续写正文，先压缩再发送）；② 自动 —— 会话打开时历史已超阈值、发送前预检越阈值、每轮生成结束后越阈值（阈值 = 模型上下文窗口的 85%）。摘要消息在消息流顶部以虚线卡片渲染（触发方式 / 压缩轮数 / tokens 前后对比，可展开查看摘要正文），不参与轮次计数。原型阶段为确定性抽取式摘要（原始目标 + 逐轮要点 + 涉及的上下文引用），Tauri 阶段替换为模型生成摘要。

**真实调用**（`lib/chat-service.ts`）：OpenAI 兼容 `POST {baseUrl}/chat/completions`（`stream_options.include_usage`）与 Anthropic `POST {baseUrl}/messages` 双协议 SSE 流式解析；未填 baseUrl 的供应商走预设官方端点（BigModel/阿里云百炼/魔塔/本地 Ollama）；usage 缺失时用 CJK/字符混合估算。浏览器直连受 CORS 限制时在错误消息中说明（Tauri 壳阶段由本地转发解决）。

## 4. 弹层（Popover，浮层表面）

**约定：所有单选类弹层（项目/模式/模型/下拉选择）选中后自动收起。**

### 4.1 项目选择

- 顶部搜索框（即时过滤项目名）。
- 项目列表：彩色 avatar + 项目名 + 副文本（主文件夹名 · 此电脑）；当前关联项右侧 ✓；点击即关联并收起。
- 底部固定项（上边框分隔）：
  - `📁+ 创建项目` → 收起弹层并打开创建项目弹窗
  - `⊘ 不在项目中工作` → 清空关联并收起
- **小窗口适配**：弹层整体 `max-height: min(380px, 100dvh - 120px)`，列表区弹性收缩内滚；Radix `collisionPadding=12` 防止贴边溢出（笔记本/小窗口下底部固定项始终可见）。

### 4.2 模式选择（计划独立 + 权限三档）

**计划模式是独立开关**，可与任意权限模式并存；权限模式三选一。

**模式选择与模型选择按会话隔离**：会话页的改动只记录在该会话上（切换会话互不影响）；主页 / 新建任务使用全局默认（仅主页草稿态的改动会更新全局默认）；切回会话时恢复该会话自己的选择，无记录的字段回退全局默认，绝不继承上一个会话的现值。

| 项 | lucide 图标 | 行为 |
| --- | --- | --- |
| 计划模式（toggle） | Lightbulb | 点击切换开/关；开启后 composer 底行出现独立「💡 计划」chip，点击 chip 可关闭 |
| 变更前确认 | Hand | 单选 |
| 自主模式 | Bot | 单选 |
| 完全访问 | ShieldCheck | 单选；**从其他档切换到完全访问时弹出安全确认弹窗** |

选中行中性底 + 朱砂 ✓，选择后弹层收起。

**HITL 决策矩阵**（操作风险 × 权限模式，决定是否由人决策）：

| 操作风险 | 变更前确认（confirm） | 自主模式（auto） | 完全访问（full） |
| --- | --- | --- | --- |
| 低（读取 / 搜索 / 检索） | 放行 | 放行 | 放行 |
| 中（修改 / 新建文件、普通命令） | 逐次询问 | 放行 | 放行 |
| 高（删除 / 格式化 / 全局安装 / 网络 / sudo 等） | 逐次询问 | 询问 | 放行 |
| **计划审批**（计划模式产出计划） | **始终交人批准**（不受权限模式影响） | 同左 | 同左 |

- 询问时对应步骤标记「等待确认」，消息流内联渲染审批卡片；「本轮不再询问」记忆每轮重置，中断时按「跳过」落定。
- 计划模式：探索完成后产出实施计划 → 内联**计划审批卡片**（info 色，与变更确认的警告色区分）→ 批准后任务清单切换为执行条目继续，拒绝则本轮结束（助手回复停止说明，不执行任何改动）；**批准 / 拒绝后自动关闭计划模式**（「💡 计划」chip 随之消失），中断本轮则保持开启。
- **任务清单与工作步骤按输入动态生成**（`agent-sim`）：清单 = 场景基础条目 + 按输入特征追加的条目（提到「测试 / 接口 / 数据库 / 性能 / 安全 / 样式 / 文档 / 部署 / 重构」等即追加对应条目，插在「运行检查」之前，最多 2 条）；新增文件按特征取材（测试 → `src/__tests__/*.test.ts`、接口 → `src/api/*.ts`、组件 → `src/components/*.tsx`、数据模型 → `src/models/*.ts`，默认模块文件）；验证命令按项目类型选择（package.json → lint、Python → pytest、Go → vet、Cargo → check）；探索读取数量随命中与指令动态（「快速 / 简单」精简为 1 个，「完整 / 全面」追加边界复核步骤）。

**完全访问安全确认弹窗**（参考 ZCode）：

- 标题：⚠ 要启用完全访问吗？
- 说明：启用后，任务可以直接执行以下操作，无需逐次请求你确认。
- 三个风险条目（lite 卡片分行）：
  - 文件和文件夹 —— 读取、创建、修改和删除可访问的文件。
  - 终端命令 —— 运行命令、安装软件或修改系统配置。
  - 网络和应用 —— 访问网络、发送数据，以及调用已连接的应用。
- 警示文案：这些操作可能造成数据丢失或泄露。请仅在信任任务内容时启用。你可以随时切回其他权限模式。
- 复选框「我已了解风险，并对自己的数据安全负责。」（勾选后「确认启用」危险按钮才可用）
- 取消 / 确认启用；关闭弹窗后勾选复位

### 4.3 模型选择（两级）

- 一级：供应商列表（品牌点标 + 名称 + `个人`/`API` 角标 + chevron）+ 底部「管理模型」占位。
- 二级（同面板内切换，带返回头）：模型搜索框、模型列表（名称 + 旗舰/最新角标 + 当前 ✓）、**思考强度滑块（档位实时取所选模型的 reasoningLevels 配置并映射中文展示；未配置则隐藏滑块）**、`选择模型` 主按钮确认并收起。

Mock 供应商：BigModel（个人）· 阿里云百炼（API）· 魔塔部署（API）· 本地模型（API）。

### 4.4 项目弹层的高度约束

列表滚动区固定 `max-height: 240px`，项目多时内部滚动；搜索框与底部固定项始终可见。

### 4.5 附加菜单（`+`，side=top）

一级三项；技能 / 知识库为**同面板二级视图**（带返回头，多选不收起，勾选态 CheckSquare）：

| 项 | 图标 | 行为 |
| --- | --- | --- |
| 附件 | Paperclip | 点击唤起系统文件选择（multiple），选中文件以 `[name](attach:name)` token 插入光标处；副文本 `图片 / 文档` |
| 技能 | Sparkles | 二级：已启用技能列表（`fangcun-skills`；无安装数据时回退技能广场前 4 条演示），勾选 = 插入 `[名称](skill:id)` token、取消 = 移除该 token；底部「管理技能…」→ toast 指引 设置 → 扩展 |
| 知识库 | BookOpen | 二级：全部知识库列表（`fangcun-knowledge-bases`），勾选/取消同样以内联 `[名称](kb:id)` token 增删；其 id 发送时并入本轮检索计划（显式指定，仅从这些库检索）；底部「管理知识库…」→ toast 指引 设置 → 知识大脑 |

菜单内不再放 `@` / `/` 用法提示行（空输入框 placeholder 已承载该提示，重复提示显冗余）。输入框再次输入时自动收起本菜单（避免双浮层叠放）。菜单勾选状态实时从输入文本 token 解析派生。

### 4.6 `@` 项目文件浮层

- 触发：`@` 位于行首或空白后；继续输入即按路径子串过滤（`@docs/` 支持子路径），换词 / 光标离开触发段即收起。
- 位置：锚定输入区上方（`bottom: 100%`，左对齐，宽 21rem，max-height 16.5rem 内滚），浮层表面。
- 列表：文件夹优先 + 文件（图标按扩展名着色，同工作区文件面板口径）；主文本为文件名，副文本为所在目录。
- 键盘：↑↓ 循环选择（鼠标 hover 同步焦点）、Enter / Tab 确认、Esc 收起（不触发停止生成）；无匹配 / 未关联项目时显示引导空态。
- 鼠标：选项 `mousedown` 阻止默认（不抢输入框焦点），因此点击即选中，不会因 textarea 失焦先收起浮层导致点击落空；列表滚动条不受影响。
- 选中：`@query` 段替换为 token 原文 `[文件名](相对路径)`（文件夹路径带尾斜杠），输入区即时渲染为 pill，光标停在 token 之后。
- 数据源：`lib/composer-context.ts` 按项目 id 的静态 mock 树（未配置项目走通用兜底树）；Tauri 阶段替换为真实工作区扫描。

### 4.7 `/` 技能与指令浮层

- 触发：`/` 位于行首或空白后（词中间的 `/` 如 `a/b` 不触发）；按名称、描述与 token 过滤。
- 分组：**执行指令**（中文名 + 精简描述）与**技能**（已启用技能，同 §4.5 数据源）两段，扁平化连续键盘导航。
- 执行指令 mock 清单（原文 token → 中文展示）：`/review` 审查代码、`/fix` 修复问题、`/test` 生成测试、`/refactor` 重构代码、`/doc` 编写文档、`/summary` 总结要点、`/polish` 润色文案、`/commit` 生成提交、`/run` 运行命令、`/compact` 压缩上下文、`/goal` 设定目标、`/workflow` 工作流。
- 选中：`/query` 段替换为 token 原文 —— 指令为 `/token`、技能为 `[名称](skill:id)`，后随一个空格便于续写；输入区渲染为 pill（指令赭黄、技能紫藤、文件/知识库中性底 + 图标）。`/compact` 为动作型指令：选中后回车即压缩上下文，指令后若还有正文则先压缩再发送。
- 底部快捷键提示行：`↑↓ 选择 · Enter 确认 · 点击选择 · Esc 收起`。

## 5. 设置页（全屏，侧栏底部 ⚙ 进入）

参考 ZCode 设置页结构：**占满整屏**（不渲染侧栏），左右两栏实色面板。

- **左导航**（236px）：
  - 顶部「← 返回工作区」行式按钮 → 回主页
  - 分组「基础设置」：常规（**默认选中**）、外观、模型、扩展；分组「系统」：关于
- **右内容**（滚动）：大标题 + 分组说明 + 行式设置卡片（label/desc 左、控件右，行间分隔线）

| 分区 | 设置行 |
| --- | --- |
| 常规 · 界面 | 界面语言（简体中文，单选项） |
| 常规 · 数据 | **数据存储路径**（常规页最后一项）：路径框（folder 图标 + truncate）+「选择文件夹 / 保存」按钮组；描述注明后缀 `.sanctum-pavilion/v2` 不可更改；原型 mock：选择文件夹→草稿路径，保存激活（有改动时）→toast 确认 |
| 外观 · 界面设置 | 界面主题（下拉：**暗黑** / 明亮 / 跟随系统），即时生效、localStorage 记忆 |
| 外观 · 界面缩放 | **50% / 75% / 100%（默认）/ 125% / 150%** 下拉；以根 `font-size`（rem 基准）缩放全局 UI，即时生效、localStorage 记忆 |
| 外观 · **主题预览** | 双卡片并排（宣纸 / 玄墨），各含**迷你工作台缩影**（方印、新建任务按钮、模式 chip、任务列表条、composer）—— 缩影始终以各自主题配色绘制，不受当前全局主题影响；当前主题卡片标记「当前生效」朱砂角标 + 朱砂描边，**点击卡片可快速切换主题** |
| **模型** | 双栏管理面板：左栏「供应商」**平铺列表**（色点 + 名称 + 启用状态点，不区分内置/自定义）；右栏详情 —— 头部（色点+名称+启用 Switch+⋯ 菜单：重命名/删除）、接入配置（Base URL / API 格式下拉 / API Key 密码框，托管/本地服务可留空）、模型列表（**类别徽章** + 名称 + 角标 + 上下文/维度/TopN 徽章 + **测试连接**（Zap，**真实 GET /models 探活**：成功含往返延迟与服务端模型数、模型是否在列表中；401/403 鉴权失败、404 端点不支持、超时 10s、CORS 提示）/ 编辑 / 删除 / 启用 Switch）；操作行「**同步模型**」（**真实拉取 GET /models**，解析 `data[].id` 映射为模型草稿，类别按命名启发式推断（embedding/rerank/ocr/vision 关键词），失败弹窗内红卡显示原因 + 重试；多选批量入库，**已存在的同 modelId 模型标记「已在列表」禁选，不被覆盖**）+「+ 添加模型」；添加/编辑模型弹窗含**类别 chips（LLM/VLM/OCR/Embedding/Reranker，参数组随类别切换）**：生成类（智能配置 toggle、模型 ID、上下文窗口、最大输出 Token、高级折叠：**思考配置模板下拉（用户自选口径：不配置 / 各家族预设 / 自定义，选中预填档位与映射，可继续编辑；不再按模型 ID 自动识别或预填）**/ 输入类型/模型能力/推理等级 chips/档位参数映射/推理参数映射 JSON，VLM 锁定 text+image）、OCR（输入类型 图片/PDF + 识别语言多选）、Embedding（向量化模态 文本 / 文本+视觉、向量维度、最大输入 Token、批量条数）、Reranker（最大输入 Token、批量条数、Top N）。数据持久化 localStorage（`fangcun-providers`），与会话模型选择**实时联动**（聊天仅显示生成类 LLM/VLM） |
| **扩展** | 面板顶部二级页签：**专家 / 技能 / 工具** —— 见下方「扩展面板」小节 |
| 关于 | 应用（方寸阁 · SANCTUM PAVILION）、版本（v0.1.0） |

### 5.1 扩展面板（专家 / 技能 / 工具）

- **专家**：专注于某一领域的 Agent。卡片网格（Bot 图标 + 名称 + 描述 + 系统提示词 line-clamp 预览），行尾「编辑 / 删除（二次确认）」；「新建专家」弹窗：名称（必填）、描述、系统提示词（textarea）。持久化 localStorage（`fangcun-experts`），会话中可切换使用。
- **技能**：面板内再分 **SKILL / MCP** 子页签。
  - **SKILL**（参考 Agent Skills 最新能力，SKILL.md 为唯一事实来源）：
    - **技能广场**：搜索框即时过滤 + 目录卡片（名称 / 描述 / 作者 / 「下载」按钮；已下载标记「已安装」），下载即把 SKILL.md 存入本地并默认启用；
    - **本地导入**：「上传 SKILL.md」（读取文本并解析 frontmatter 的 name/description，缺失回退文件名）与「上传技能包（zip）」（原型登记文件名，不解压）；
    - **已安装列表**：来源徽章（技能广场 / 本地 SKILL.md / 本地技能包）+ 启用 Switch + 查看（弹窗渲染 SKILL.md 原文）/ 编辑（名称与描述）/ 删除（二次确认）。持久化 localStorage（`fangcun-skills`）。
  - **MCP**：「新建 MCP」弹窗（名称、传输方式 stdio/SSE/HTTP 下拉、stdio 为启动命令 / SSE·HTTP 为端点 URL 并校验 http(s)、启用 Switch）；**创建保存后立即同步一次工具列表**，卡片上也可随时手动同步（刷新按钮 loading 态）。卡片展示：名称 + 传输徽章 + 端点 + **工具数徽章**（未同步显示「未同步」）+ 启用 Switch + 同步/编辑/删除（二次确认）；点击卡片弹**详情**：基本信息 + 工具列表（工具名、描述、入参 chips）。原型阶段工具列表为**确定性推导的演示数据**（同名称/端点结果稳定），Tauri 阶段替换为真实 MCP 握手。持久化 localStorage（`fangcun-mcp-servers`）。
- **工具**：系统内置工具的**只读预览**页（`共 n 个`徽章）。每行：名称、描述、入参数徽章、「查看详情」「试用」。详情弹窗：描述 + 入参表（名称 / 类型 / 必填 / 说明）+ 出参说明；试用弹窗：按入参表单填写 → 本地执行 → 输出区展示结果（任务检索 / 项目概览直接读取本地真实数据，Token 估算与会话统计同一实现，当前时间 / 文本统计为本地即时计算）。

后续设置项（快捷键等）在此结构上扩展。

## 6. 弹窗（Dialog，浮层表面，480px）

### 6.1 创建项目

- 项目名称（必填，input）
- 标识图标（彩色图标九宫格单选）
- 源文件夹：虚线区「选择文件夹」→ 点击后（原型）追加 mock 路径，可移除；**文件夹列表自身限高约 2.5 行（126px，第三行露出一半提示还有内容），超出列表内滚，弹窗高度保持稳定**
- 底部：取消 · [创建项目]。**提交时校验**：名称或源文件夹为空时，在对应字段下方给出提示并把焦点移到首个出错字段（`aria-invalid` + `aria-describedby`）
- 成功后：新项目入列表，composer 自动关联，toast 确认。

### 6.2 编辑项目（侧栏分组头 hover ✏ 进入）

- 项目名称、标识图标
- 源文件夹列表：每行 = 📁 文件夹名 + [主要] 徽章或 [设为主要] + ✕ 移除；末行 `+ 添加文件夹`（mock）；**列表限高同上**
- 左下：`删除项目`（红字，二次确认）
- 底部：取消 · [保存]
- 删除项目：连带其下任务移除，composer 若关联该项目则清空。

> 设备选择已移除（单机应用无多设备场景，数据契约中 `device` 字段一并删除）。

## 7. 数据契约（mock，即未来 Tauri IPC 接口草案）

```ts
type Project = {
  id: string
  name: string
  icon: BrandIconId          // 彩色 avatar 标识
  folders: { path: string; primary: boolean }[]
}
/** 会话消息角色与状态 */
type ChatRole = "user" | "assistant"
type MessageStatus = "pending" | "streaming" | "done" | "error"

/** 单条消息的 tokens 统计（API usage 优先，缺失时估算并标 approx） */
type MessageStats = {
  inputTokens: number
  outputTokens: number
  latencyMs?: number         // 首 token 延迟
  durationMs?: number        // 生成总耗时
  throughput?: number        // 输出吞吐量 tokens/s
  approx: boolean            // tokens 为估算值
  interrupted?: boolean      // 被用户中断
}

type ChatMessage = {
  id: string
  role: ChatRole
  content: string
  status: MessageStatus
  createdAt: number
  modelLabel?: string        // 生成该消息的模型展示名
  modelProvider?: string     // 生成该消息的供应商名（用量明细）
  reasoning?: string         // 思考过程文本（reasoning_content / thinking_delta）
  stats?: MessageStats
  error?: string             // status === "error" 时的失败原因
}

/** 上下文用量（Composer 环形进度；used 优先取最近一轮真实 usage，否则估算并标 approx） */
type ContextUsageInfo = {
  used: number
  approx: boolean
  total: number              // 所选模型的上下文窗口
  messageTokens: number      // 对话消息本身的 tokens（估算，popover 明细用）
}

/** 上下文压缩记录（写在摘要消息上；摘要以 system 轮参与请求） */
type ContextCompaction = {
  rounds: number             // 被压缩的轮数
  messages: number           // 移出上下文的消息条数（含上一次摘要）
  tokensBefore: number       // 压缩前后上下文 tokens（估算）
  tokensAfter: number
  at: number
  trigger: "manual" | "auto" // 手动 / 达到 85% 阈值自动
}

type Session = {
  id: string
  title: string
  projectId: string | null
  updatedAt: number          // epoch ms，列表内格式化为相对时间
  status: "idle" | "running"
  messages: ChatMessage[]    // 会话消息（随会话持久化）
}
/** 权限模式三档；计划模式为 composer.plan 独立开关 */
type ModeId = "confirm" | "auto" | "full"
type Mode = { id: ModeId; name: string; desc: string }
type ThinkingLevel = "低" | "中" | "高" | "极高"

/** 供应商接入格式 */
type ApiFormat = "chat-completions" | "anthropic-messages"
type ModelInputType = "text" | "image" | "video" | "pdf"
type ModelCapability = "structured-output" | "web-search" | "system-message"

/** 模型类别：决定模型的参数组（生成类 / OCR / 向量检索类参数互不相同） */
type ModelCategory = "llm" | "vlm" | "ocr" | "embedding" | "reranker"
/** Embedding 向量化模态（文本，或文本+视觉跨模态检索） */
type EmbeddingModality = "text" | "text-image"
/** OCR 识别语言 */
type OcrLanguage = "中文" | "英文" | "日文" | "韩文" | "手写体" | "表格"

/** 聊天可用的生成类模型（Embedding/Reranker 等仅用于检索增强，不出现在聊天模型选择中） */
function isGenerativeModel(model: Pick<ModelConfig, "category">): boolean {
  return model.category === "llm" || model.category === "vlm"
}

/** 模型配置（供应商下的一个模型；不同类别拥有不同参数组） */
type ModelConfig = {
  id: string
  modelId: string              // 请求标识（如 Qwen3.5）
  category: ModelCategory
  enabled: boolean
  tag?: "旗舰" | "最新"
  /** —— 生成类（LLM/VLM）参数 —— */
  contextWindow?: number       // 上下文窗口（tokens）
  maxOutput?: number           // 最大输出 Token
  inputTypes?: ModelInputType[]  // OCR 为 image/pdf；Embedding/Reranker 不涉及
  capabilities?: ModelCapability[]
  reasoningLevels?: string[]   // 从低到高
  reasoningMapping?: string    // 推理参数映射（JSON 原文）
  /** —— OCR 参数 —— */
  ocrLanguages?: OcrLanguage[]
  /** —— Embedding 参数 —— */
  embeddingModality?: EmbeddingModality
  dimensions?: number          // 向量维度
  /** —— Embedding / Reranker 参数 —— */
  maxInput?: number            // 单条输入最大 token
  maxBatch?: number            // 批量条数上限
  /** —— Reranker 参数 —— */
  topN?: number                // 相关性排序返回条数上限
}

/** 模型供应商（含模型列表；持久化于 localStorage；不区分内置/自定义） */
type Provider = {
  id: string
  name: string
  color: string                // 品牌点标色
  enabled: boolean
  baseUrl?: string             // 托管/本地服务可留空
  apiFormat?: ApiFormat
  apiKey?: string              // 应用内填写，不入源码
  models: ModelConfig[]
}
```

Store（React Context）：`projects / sessions / providers / composer{projectId,mode,plan,providerId,modelId,thinking（所选模型 reasoningLevels 原文档位，空串=不支持思考）} / selectedSessionId` + 动作 `createProject / updateProject / deleteProject / createSession（可带 firstMessage 与 autoStart，主页发送时首条消息随任务入库、进入会话后自动发起首轮；标题截断 24 字） / deleteSession / selectSession / setComposer / clearAutoStart（首轮启动后清除标记） / appendMessage / updateMessage / deleteMessages（按轮 / 批量删消息） / setSessionModel（记录会话最近一次生成使用的模型配置 id 与推理强度） / addProvider / updateProvider / removeProvider / addModel / addModels（同步批量入库） / updateModel / removeModel`。providers 持久化于 localStorage（`fangcun-providers`，读取时经 `normalizeProvider` 归一化旧数据）；**sessions 持久化于 localStorage（`fangcun-sessions`，读取时把中断的 streaming/pending 消息归为 error，autoStart 强制归为 false 防刷新后重发）**；composer 的供应商/模型选择与设置页实时联动；**聊天模型选择只显示生成类（LLM/VLM）**；思考强度档位实时跟随所选模型的 reasoningLevels。**会话锁定模型**：会话发起对话后，其 `modelId / thinking` 随消息落库；切回该会话或刷新页面时，composer 自动恢复为该会话最近一次生成使用的模型与推理强度（未发起过对话的会话保持全局选择自由切换）。

**会话服务层**（`lib/chat-service.ts`）：`streamChat({ provider, model, turns, signal, onDelta })` 真实流式收发（OpenAI 兼容 / Anthropic 双协议 SSE），返回 content + usage 统计（缺失时估算）；**SSE 流内 error 事件会被解析并抛出**（部分网关以 HTTP 200 + 流内 error 拒绝请求，不解析则表现为空回复无反应），生成结束零内容也按失败处理；开发期 `console.debug` 输出完整请求体便于核对思考参数口径；`estimateTokens` CJK/字符混合估算；`resolveBaseUrl`（未填 baseUrl 时用预设官方端点）；`createLocalMessage` 本地消息工厂。

**模型服务层**（`lib/model-service.ts`，原型 mock、Tauri 阶段替换为真实 HTTP 调用）：`fetchRemoteModels(provider)` 返回远端模型目录（同步模型弹窗数据源，参数尽量完整预填）；`testModelConnection(provider, model)` 连通性测试（停用→失败；有 baseUrl 无 API Key→鉴权失败；否则模拟成功返回延迟）。

**草稿会话机制**：「新建任务 / 项目组新建会话」只把 `selectedSessionId` 置空、项目带入 `composer.projectId` 并聚焦输入（不产生数据）；Composer 发送时才调用 `createSession` 落库。`selectedSessionId === null` 即草稿态。

## 8. 视觉验收清单

> 扩展（专家 / 技能 / 工具）数据契约：`Expert`、`Skill`（source: hub / local-md / local-zip，SKILL.md 原文）、`McpServer`（transport + endpoint + 同步的 `McpToolMeta[]`）、`BuiltinToolMeta`（入参出参元数据）见 `lib/types.ts`；持久化键 `fangcun-experts` / `fangcun-skills` / `fangcun-mcp-servers`。

- [ ] 暗色「玄墨」下表面分层清晰（底 / 面板 / 卡片 / 浮层逐级变亮），颗粒与主页方格点阵可见但不干扰阅读；亮色「宣纸」同等成立
- [ ] 主按钮/发送钮为朱砂实底，悬停提亮、按下回缩；全屏朱砂只出现在选中标记、主操作与键盘焦点环
- [ ] 标题位（问候语、弹窗标题）为宋体，正文为无衬线；界面中不出现 700 以上字重
- [ ] 弹层均为浮层表面，出入场动效正确、Esc 可关；**单选后自动收起**
- [ ] 输入框聚焦时边框加强（无彩色辉光）；空输入时发送禁用
- [ ] 侧栏三级层级清晰：分区标题 → 项目行 → 任务行；**「项目」「任务」分区均可折叠**
- [ ] 任务选中态为左侧朱砂线；相对时间显示正确；**悬停或键盘聚焦任务行可删除，时间与删除钮切换时不跳动**
- [ ] 项目行悬停出现「⋯」菜单（新建任务 / 查看源文件夹 / 编辑项目）；**点击项目行主体可折叠**
- [ ] 折叠按钮常驻品牌行行尾；**折叠态为 48px 窄栏，含展开、新建任务、设置三个图标钮**；Ctrl+B 生效
- [ ] **「新建任务/项目新建会话/任务分区+」为草稿不落库，发送才创建任务**；项目带入 composer
- [ ] 模式下拉：**计划模式独立 toggle + 「计划」chip 并存显示**；切到完全访问弹安全确认（勾选后可确认）
- [ ] **编辑项目弹窗添加大量文件夹时高度封顶、内容区内滚、footer 固定**（见 architecture.md §7 适配规范）
- [ ] **900×600 小窗口下：弹层/弹窗完全在视口内且可滚动、主页无布局变形**
- [ ] 设置页占满屏幕、左导航可搜索过滤、「返回工作区」回主页；主题三选一即时生效
- [ ] **会话详情页**：选中任务进入会话页、草稿态回主页问候；真实流式回复渲染 markdown 与统计行（tok / tok/s / 耗时 / 首字）；中断保留部分内容并标记；错误卡片文案清晰且可重试；头部统计汇总随消息累积
- [ ] 明亮主题切换无布局漂移、无过渡闪烁
- [ ] 不出现：自动化/插件市场入口、快捷卡片、语音按钮、worktree 字样
