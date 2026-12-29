# 设计语言 · 墨与朱

> 方寸阁的视觉语言。实现位于 `desktop/packages/ui/src/styles/globals.css`（单一事实源）。
> 前身「液态玻璃」已于 UI 改版时停用，取舍记录见 [README](./README.md) 的 ADR D5。

设计语言取自「方寸阁」自身的物件：印章的方寸、藏书阁、书画上的朱印与红格线（朱丝栏）。原则是**极简 + 精确**：层级靠排版、留白与表面高度表达，不靠装饰。装饰性的纹理、辉光、渐变一律不做。

## 1. 品牌

- **名称**：方寸阁（Sanctum Pavilion）——「方寸之间，掌控一切」。
- **Logo**：`resource/svgs/logo.svg`（方火：圆角方框 + 四角星芒），单色 `currentColor`。
- **方印**：朱砂实底的方火徽标（`BrandLogo`），圆角 8px，是品牌位与 favicon 的形态。工作区只有标题栏这一处常驻品牌色块；关于页的品牌块只在设置页可见。
- **液态方印**：同一「方火」几何的距离场着色器版本（WebGL2，实现见 `src/lib/liquid-logo/`，移植自 Inspira UI 的 Liquid Logo，MIT）。用于启动层与关于页：启动层的液态动画是启动期唯一的装饰性循环；关于页常驻缓慢流动（`IDLE_SPEED`），指针悬停时加速（`HOVER_SPEED`），离开后回落。窗口切到后台时引擎自行暂停。颜色从 `--splash-accent*` / `--primary` / `--primary-foreground` 读取，跟随三套配色；WebGL2 不可用时回落到静态 SVG。
- **强调色**：朱砂，取印泥色。只出现在三类位置——**选中标记、主操作、键盘焦点环**。每屏可见的朱砂不超过两处。
- **与危险色的区分**：朱砂偏橙（色相约 15°）且只做图标钮与标记；危险色「胭脂」偏粉（约 350°）且只出现在带文字和图标的按钮上。

## 2. 色彩系统

### 主题与配色

- **主题**（明暗）：`dark`（玄墨，默认）/ `light`（宣纸）/ `system`（跟随系统）。通过 `html` 元素 class 切换，`ThemeProvider` 持久化于 `localStorage`（`fangcun-theme`）。
- **个性化配色**：`caramel`（焦糖，默认）/ `mono`（纯色）/ `forest`（森林）。通过 `html` 的 `data-palette` 属性切换，持久化于 `localStorage`（`fangcun-palette`）。**配色只覆盖强调色令牌**（`--brand` / `--primary` / `--brand-hover` / `--primary-foreground` / `--shadow-accent`），只作用于主按钮、选中标记、键盘焦点环、链接与图标等强调色组件；背景、表面、文字、边框、状态色、图表分类色板（`--chart-*`）与投影始终由明暗主题决定（背景、表面与文字使用原「纯色」配色的中性基座：纯白 / 纯黑 + 灰阶），切换配色不换纸面。与主题维度正交 —— 任意「主题 × 配色」组合均可使用。

| 配色 | 基调 | 强调色（暗 / 亮） | 说明 |
| --- | --- | --- | --- |
| 焦糖 `caramel` | 朱砂 | `#ec6238` / `#b5371a` | 默认，呼应方印与藏书阁 |
| 纯色 `mono` | 黑白灰 | `#d8d8d8` / `#1f1f1f` | 极简，强调色去色相 |
| 森林 `forest` | 苔绿 | `#5cb98a` / `#1f6b46` | 自然，强调色为苔绿 |

配色的背景、表面与文字统一使用原「纯色」配色的中性基座：明亮主题为纯白 `#ffffff`、灰阶分层与中性文字 `#111111`，暗黑主题为纯黑 `#0a0a0a`、灰阶分层与中性文字 `#f2f2f2`；不带暖色偏，也不随配色切换。边框与状态色同样取该中性主题的取值，图表分类色板保留分类所需的色相。因此明暗主题的对比度基线不随配色变化；强调色需在对应主题的各级表面上单独验算：强调色文字（链接、图标）≥4.5:1，实底文字（`--primary-foreground` 叠 `--primary`）≥4.5:1。改色值后必须重新验算。

默认焦糖配色即为「墨与朱」的朱砂强调色；纯色把强调色降为黑白灰，森林把强调色换成苔绿。三套配色的差别只在组件着色，不影响纸面与版面。

### 暗黑 · 玄墨（默认）

颜色一律 OKLCH，由原 hex / rgba 精确换算（观感与换算前一致）。

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `--background` | `oklch(0.1448 0 0)` | 主区底色 |
| `--sidebar` | `oklch(0.1913 0 0)` | 侧栏、标题栏、设置页面板 |
| `--card` | `oklch(0.2264 0 0)` | 输入框、独立卡片 |
| `--popover` | `oklch(0.2603 0 0)` | 弹层、弹窗、toast |
| `--field` | `oklch(0.173 0 0)` | 输入域（比所在面板暗一档） |
| `--foreground` | `oklch(0.9612 0 0)` | 主文本 |
| `--muted-foreground` | `oklch(0.7826 0 0)` | 次文本 |
| `--subtle-foreground` | `oklch(0.6665 0 0)` | 辅助文本（时间、快捷键、空态） |
| `--placeholder` | `oklch(0.5795 0 0)` | 占位、禁用（仅此用途，不低于 3:1） |
| `--brand` | `oklch(0.6645 0.1801 37.22)` | 朱砂：选中标记、链接、图标 |
| `--primary` | `oklch(0.5366 0.1616 35.74)` | 朱砂实底：发送钮、主按钮 |
| `--primary-foreground` | `oklch(0.978 0.0144 64.35)` | 朱砂实底上的文字与图标 |

### 明亮 · 宣纸

| 令牌 | 值 |
| --- | --- |
| `--background` | `oklch(1 0 0)` |
| `--sidebar` | `oklch(0.9761 0 0)` |
| `--card` | `oklch(1 0 0)` |
| `--popover` | `oklch(1 0 0)` |
| `--field` | `oklch(0.9612 0 0)` |
| `--foreground` | `oklch(0.1776 0 0)` |
| `--muted-foreground` | `oklch(0.4532 0 0)` |
| `--subtle-foreground` | `oklch(0.5278 0 0)` |
| `--placeholder` | `oklch(0.6368 0 0)` |
| `--brand` | `oklch(0.5207 0.1673 34.06)` |
| `--primary` | `oklch(0.5533 0.172 34.93)` |
| `--primary-foreground` | `oklch(0.978 0.0144 64.35)` |

### 状态色与品类色（双主题各自的值见 globals.css）

状态色取矿物颜料的色感，饱和度克制：成功「石绿」、警告「赭黄」、危险「胭脂」、信息「黛青」。均以「彩色文字 / 图标 + 约 12% 透明底」出现，不整块铺色（危险按钮的实底除外）。透明底一律用透明度修饰符（`bg-status-success/12`、`border-status-success/40`），不写 `color-mix` 任意值。

品类色用于给图标分类着色，不作强调：技能「紫藤」、文件夹「赭石」、Markdown「黛蓝」、压缩包「褐」。

**对比度**：三级文字、朱砂文字与全部状态色在五级表面上均不低于 4.5:1；朱砂实底上的文字不低于 4.86:1；占位文字不低于 3.2:1。改色值后必须重新验算。

### shadcn 语义变量映射

`--background` / `--foreground` / `--card` / `--popover` / `--primary` / `--muted` / `--accent` / `--border` / `--input` / `--ring` / `--sidebar-*` / `--chart-*` 为 shadcn 标准令牌，直接用 `bg-background`、`text-muted-foreground` 等语义类。

shadcn 没有对应层级的保留为扩展令牌：`--subtle-foreground`（第三级文字）、`--placeholder`、`--brand`（朱砂强调色；shadcn 的 `--accent` 是悬停底色，不可混用）、`--accent-strong` / `--accent-strong-hover`（选中态）、`--field`（内凹输入域）、`--status-*`、`--chart-*`、`--file-*`、`--on-solid`、`--preview-paper`。

## 3. 表面层次

实色分层，高度越高越亮、边框越实、投影越深。**不再使用半透明底与顶部高光层**；背景模糊只保留在浮层，作为聚焦手段。

| 层 | 类名 | 构成 | 用途 |
| --- | --- | --- | --- |
| 底 | 无 | `--background` | 主区 |
| 面板 | `bg-sidebar` + `border-border` 组合类（`.surface-panel` 已删） | `--sidebar` + 1px `--border` | 侧栏、设置页面板 |
| 卡片 | `.surface-card` | `--card` + 1px `--border` + `--shadow-card` | 输入框、独立卡片 |
| 浮层 | `.surface-overlay` | `--popover` + 1px `--input` + `--shadow-overlay` + `blur(20px)` | 弹层、弹窗、tooltip、toast |
| 输入域 | `field-surface` | `--field` + 内凹阴影 | 输入框、textarea |
| 轻底 | `lite` | `--muted` + 1px `--border` | 行内块、徽章 |

交互底色：悬停 `--accent`（文字色 6%），选中 `--accent-strong`（文字色 9%）。**选中一律用中性底 + 朱砂标记**（对勾、左缘线、图标）；不用朱砂色铺底——淡红底既与危险态混淆，也会让朱砂失去稀缺性。

**勾选与开关**：复选框选中态为「实心深色块 + 反白对勾」（`bg-foreground` / `text-background`），开关开启态为深色轨道；徽章、图标选择器、分段页签的选中态同样用中性底，不用朱砂。

**背景场景**：全屏极淡颗粒（纸纹）；主页空白区另有一层方格点阵（「方寸」的格，间距 1.5rem，透明度约 5%），只出现在主页，不出现在阅读区。

## 4. 形状

小圆角的方正形态，对应「方寸」。全圆只留给状态点与进度环。

| 档位 | 值 | 用途 |
| --- | --- | --- |
| `rounded-sm` | 4px | 内联标签、勾选框、快捷键提示 |
| `rounded-md` | 6px | 按钮、弹层选项行、芯片 |
| `rounded-lg` | 8px | 图标钮、输入框、方印 |
| `rounded-xl` | 10px | 浮层 |
| `rounded-2xl` | 12px | 输入框容器、行卡 |
| `rounded-3xl` | 16px | 弹窗 |

- 圆角种子 `--radius: 0.5rem`，各档为其倍率，改种子即全局缩放。
- 芯片、徽章、页签一律小圆角标签，不再使用胶囊形。
- 侧栏宽 **17rem**；composer 最大宽 **42.5rem** 居中。
- 触达高度：标准控件 32~36px，行项 30~32px，图标钮不小于 24×24px。

## 5. 字体排印

两族字体：**标题用宋体，正文与界面用无衬线**。

| 角色 | 字体栈 | 用途 |
| --- | --- | --- |
| 标题 `--font-display` | `"Noto Serif SC", "Source Han Serif SC", "Songti SC", "SimSun", serif`（仅 600 字重，经 `@fontsource/noto-serif-sc` 自托管） | 问候语、弹窗标题、页面标题 |
| 正文 `--font-sans` | `"Inter Variable", -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", sans-serif` | 其余全部文字 |

### 字号阶梯（8 级，语义工具类）

| 类名 | 值 | 行高 | 用途 |
| --- | --- | --- | --- |
| `text-caption` | 11px | 1.45 | 仅快捷键提示、角标 |
| `text-label` | 12px | 1.5 | 辅助信息、时间、分区标题 |
| `text-body-sm` | 13px | 1.55 | 密集行、次级正文 |
| `text-body` | 14px | 1.7 | 正文、输入 |

> 实现现状：主页输入框与设置页表单控件多数仍为 13px（`text-body-sm`），会话正文 13.5px。统一到 14px 属于里程碑三的清理项。
| `text-title-sm` | 16px | 1.4 | 小标题 |
| `text-title` | 20px | 1.3 | 页面标题 |
| `text-display` | 28px | 1.3 | 问候语 |

- **字重三档**：400 读、500 界面标签、600 标题与按钮。不使用 700 以上。
- **字距**：正文 0；小字 0.02em；全大写拉丁不低于 0.08em；标题 0.01em（中文宋体字面较疏，不用负字距）。
- 数字（时间、计数）用 `font-variant-numeric: tabular-nums`。

## 6. 动效

动效只服务于状态变化与空间移动，工作区内不做装饰性动画。

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `--duration-instant` | 80ms | 悬停、按下 |
| `--duration-fast` | 150ms | 状态确认（开关、勾选、选中） |
| `--duration-enter` | 220ms | 弹层、弹窗入场 |
| `--duration-shift` | 300ms | 侧栏折叠、页面切换 |
| `--ease-out` | `cubic-bezier(.22,1,.36,1)` | 透明度、颜色、位移 |
| `--ease-spring` | `cubic-bezier(.34,1.56,.64,1)` | 仅限开关滑块、折叠箭头旋转、发送钮按下 |

规则：

- 按钮悬停**提亮**，不上浮；按下 `scale(.97)`。
- 弹层 `translateY(-4px) → 0` 淡入；弹窗 `scale(.97) + fade`。
- 任务项与消息**不做**入场动画。
- **启动层是唯一允许的装饰性动效**：仅覆盖「进程启动 → 工作台首帧」这段加载态。原生启动窗（Rust + GDI+，Windows）在 WebView2 就绪前即可绘制；HTML 内联层（非 Windows / 原生关闭 / 创建失败）是同一时间轴的兜底。
  - **交棒**：HTML 启动层首帧后，`public/boot.js` 直接调用 `splash_handoff`（不依赖主 bundle；`src/main.tsx` 再调一次幂等兜底）；原生窗 220ms 淡出，HTML 层接管剩余时间轴。原生窗只负责覆盖 WebView2 初始化空白，不在 GDI+ 里模拟着色器。
  - **液态方印**：HTML 层的 WebGL2 液态方火（参数：速度 0.3、斜纹周期 2、折射 0.018、边缘 0.2、液态扰动 0.075）。颜色取启动层强调色 + 高光色；减少动态效果时只渲染静态首帧。
  - 时间轴：第一段入场 0–1000ms（液态方印 0–320ms 交叉淡入；字标 520–820ms，交棒路径提前到 120ms 起；进度线/状态 700–1000ms，交棒路径提前到 260ms 起。WebGL2 不可用时退回静态 SVG：方印描边 120–820ms → 星火 380–800ms）→ 等待段进度线 1.2s 往复（液态方印持续流动；静态兜底方印 1.8s 呼吸）→ 第二段收束 600ms（进度走满；静态兜底方印以中心为轴 1→1.05→1 轻脉冲）→ 停留 1000ms → 220ms 透明度淡出。就绪早于第一段结束时收束等入场走完再开始；交接阶段只做透明度淡出，不做窗口级缩放 / 位移。它不是界面元素，不进入工作区。
- 数据刷新允许数值缓动：用量统计的指标卡从旧值滚动到新值（700ms，ease-out），只做数字缓动，不做柱状图入场动画；减少动态效果时直接跳到终值。
- 关于页的液态方印只作交互反馈：首次出现播放 1.6s，之后仅在指针悬停时流动；它不是工作区常驻装饰。
- 全部位移动画响应 `prefers-reduced-motion: reduce`（只保留透明度过渡）。
- 主题切换时临时禁用全局过渡避免闪烁（`ThemeProvider` 已实现）。

## 7. 图标体系（三层）

| 层 | 来源 | 着色 | 用途 |
| --- | --- | --- | --- |
| 线性 UI 图标 | `lucide-react` | `currentColor` | 全部功能性图标 |
| 品牌 logo | `resource/svgs/logo.svg`（`BrandMark`） | `currentColor` | 方印、favicon、关于页 |
| 彩色面性图标 | `resource/icons/*`（`BrandIcon`） | 自带彩色 | **项目 avatar**；不作功能图标 |

彩色图标管道：iconfont 原件存放在 `resource/icons/`，清洗后的产物位于 `desktop/apps/desktop/src/assets/brand-icons/`，在 `brand.tsx` 的 `BRAND_ICONS` 登记。新增图标：放入 `resource/icons/` 清洗后按现有命名落位并登记（原型的清洗脚本已随 prototype 移除）。

## 8. 组件规范要点

- **按钮**：`primary`（朱砂实底）/ `secondary`（中性描边）/ `ghost` / `danger`（胭脂实底）；尺寸 `xs|sm|default|icon-*`。实底按钮带 1px 内高光与短投影。
- **输入域**：凹陷表面；聚焦时边框转 `--input` 并提亮，不用彩色辉光；键盘进入才有朱砂焦点环。
- **弹层**：一律 `.surface-overlay`，6px 内边距，选项行 6px 圆角、悬停 `--accent`；选中行 `--accent-strong` + 文字提亮 + 右侧朱砂对勾（`CheckIcon`）。
- **芯片 / 触发器**：小圆角标签，图标 + 文本 + chevron。权限模式芯片带 1px 边框，处于「完全访问」时文字与边框转警告色。
- **快捷键提示**：`<kbd>` + `.kbd`，11px、1px 边框、4px 圆角。
- **任务项**：标题单行截断 + 行尾时间；悬停时时间让位给删除钮（共用固定槽位，不跳动）。选中态为左侧 2px 朱砂线，不加整块彩色底。
- **空状态**：一句话说明 + 可执行的下一步（快捷键提示或操作按钮），不使用孤零零的一行灰字。
- **弹窗**：居中 `.surface-overlay`，宽 480px；标题行用宋体 + 关闭钮；底部右侧取消 / 主操作，危险操作放左下。
- **通知（toast）**：右上角、头部之下（`top: 4.25rem`，宽 340px），从上方滑入。放右上而非右下，是为了不遮挡输入框与发送钮。悬停或聚焦时暂停计时。**结果已在界面上可见的操作（列表增删改、表单保存、会话/项目创建删除等）不弹成功 toast**——界面变化即反馈；toast 只用于错误、警告、后台进度与不可见结果（如导出路径）。
- **关于页品牌块**：48px 朱砂方底 + 32px 液态方火（首帧静止，首次出现播放 1.6s，之后悬停流动）；右侧应用名与英文名保持两行。
- **用量指标卡**：数值用 `AnimatedNumber` 从旧值缓动到新值（700ms），`tabular-nums` 保持宽度稳定；提示行高度固定，数字滚动不引起卡片跳动。

## 9. 可访问性

- 焦点环：全局 `:focus-visible` 2px 朱砂，偏移 2px。icon-only 按钮一律带 `aria-label`。
- 文字对比度：三级文字全部不低于 4.5:1；`--text-placeholder` 只用于占位与禁用。
- 不嵌套交互元素：行内有多个操作时，行容器用无语义元素，操作各自为独立按钮。
- 可折叠的行头使用原生 `<button>` 并带 `aria-expanded`。
- 弹层遵循 Radix 焦点陷阱与 Esc 关闭；toast 悬停或聚焦时暂停自动关闭。

## 10. 令牌迁移说明

旧液态玻璃的变量名与工具类别名**已在里程碑三全部删除**（2026-12-11）：全部界面已迁移到语义令牌，`grep -r "var(--glass|--lite|--field|--hover-bg|--tabs|--tab-on"` 与 `glass` / `glass-strong` / `scene-weave` 工具类在应用代码中为 0 引用。`.bg-brand-gradient` 保留为 `.bg-accent-fill` 的同义类。

| 旧名（已删除） | 迁移去向 |
| --- | --- |
| `--glass-bg` / `--glass-strong-bg` | `--surface-1` / `--surface-3` |
| `--glass-border` / `--glass-border-strong` | `--border` / `--border-strong` |
| `--lite-bg` / `--lite-border` | `--surface-tint` / `--border` |
| `--field-bg` / `--field-border` / `--field-border-strong` | `--surface-sunken` / `--border` / `--border-strong` |
| `--hover-bg` / `--tabs-bg` / `--tab-on-bg` | `--surface-hover` / `--surface-tint` / `--surface-selected` |
| `--btn-shadow` / `--strong-shadow` / `--inset-field` | `--shadow-card` / `--shadow-overlay` / `--inset-shadow` |
| `.glass` / `.glass-strong` | `.surface-overlay`（面板层的 `.surface-panel` 后因无引用于第四批删除） |
| `.text-brand-gradient` / `.scene-weave` / `.focus-glow` | `.text-accent` / `.scene-grid` / `focus-visible:ring-ring` |

**附加修复**：`cn`（tailwind-merge）会把语义字号类（`text-body-sm` 等）误判为颜色类、被同串 `text-text-N` 冲突消解（实测 `"text-body-sm text-text-1"` → `"text-text-1"`，全站 149 处受影响）。`vite.config.ts` 通过正则别名 `/^cn$/` 指向 `apps/desktop/src/lib/cn-shim.ts` 包装层：合并前暂存字号占位、合并后还原。

**新增界面只使用语义令牌与新类名**，不要再引用带 `glass` 字样的旧名。

### 2026-12-28：迁移到 shadcn/ui 语义命名与 OKLCH

颜色值全部由 hex / rgba 精确换算为 OKLCH（观感不变），类名改用 shadcn 语义令牌；shadcn 无对应层级的保留为扩展令牌（见 §2「shadcn 语义变量映射」）。

| 旧名（已删除） | 新名 |
| --- | --- |
| `--bg` / `bg-surface-1` | `--background` / `bg-sidebar` |
| `--surface-2` / `bg-surface-2` | `--card` / `bg-card` |
| `--surface-3` / `bg-surface-3` | `--popover` / `bg-popover` |
| `--surface-sunken` / `bg-surface-sunken` | `--field` / `bg-field` |
| `--surface-hover` / `bg-surface-hover` | `--accent` / `bg-accent` |
| `--surface-selected` / `bg-surface-selected` | `--accent-strong` / `bg-accent-strong` |
| `--surface-selected-hover` | `--accent-strong-hover` |
| `--surface-tint` / `bg-surface-tint` | `--muted` / `bg-muted` |
| `--text-1` / `text-text-1` | `--foreground` / `text-foreground` |
| `--text-2` / `text-text-2` | `--muted-foreground` / `text-muted-foreground` |
| `--text-3` / `text-text-3` | `--subtle-foreground` / `text-subtle-foreground` |
| `--text-placeholder` | `--placeholder` |
| `--accent`（朱砂）/ `text-accent` | `--brand` / `text-brand` |
| `--accent-fill` / `bg-accent-fill` | `--primary` / `bg-primary` |
| `--on-accent` / `text-on-accent` | `--primary-foreground` / `text-primary-foreground` |
| `--border-strong` / `border-border-strong` | `--input` / `border-input` |
| `--danger-fill` / `bg-danger-fill` | `--destructive` / `bg-destructive` |

注意：shadcn 的 `--accent` 是**悬停底色**，与本项目旧名 `--accent`（朱砂强调色）同名不同义，故强调色改名 `--brand`。透明度一律用修饰符（`bg-status-success/12`），不再写 `color-mix` 任意值。
### 2026-12-28：第四批收口（原生元素清零 + 令牌清理）

原生 `<button>` 全量迁入 `Button`（130 处 / 28 文件，含新增 `chip` 变体与 `icon-3xs` 尺寸）；GFM / 文档 / 诊断共 7 张 `<table>` 迁入 shadcn `Table`（默认行 hover 与强制 nowrap 移除，需要时调用方加回）；md-lite 的 `<details>` 错误详情迁入 `Collapsible`（error-boundary 2 处保留原生，崩溃兜底路径不引 Radix）；自绘 `role=checkbox/radio` 收口为 `Checkbox`（含三态 `checked="indeterminate"`）/ 新装 `RadioGroup`；composer 弹层行 role 规范为 `menuitemcheckbox`。

| 项 | 处理 |
| --- | --- |
| `--sheen`（双主题） | 删除（0 引用） |
| `@utility surface-panel` | 删除（0 引用；面板层用 `bg-sidebar` + `border-border` 组合类） |
| `@source "../../../apps|components/**"` | 删除（路径不存在；类扫描由 @tailwindcss/vite 自动探测） |
| `outline-none` → `outline-hidden` | 150 处全量替换；交互元素必须自带 `focus-visible:ring-2 ring-ring`，本轮补齐约 31 处缺失焦点环 |
| 透明度档位白名单 | `/8 /10 /12 /20 /30 /40 /50 /60`；孤档归并 `/15→12 /18→20 /22→20 /28→30 /38→40 /55→50`，`/95 /85` 近实底改实底 |
| duration 硬编码 | `200→(--duration-enter)`、`300→(--duration-shift)`、`500→(--duration-slow)`（新增令牌） |
| `shadow-sm` | v3 尺寸残留改 `shadow-xs`（6 处） |
| 子代理身份 8 色 | 新增主题无关 `--subagent-{yellow..pink}`（hex 精确换算 OKLCH），头像/色板改 var + `color-mix`，不再拼 hex 透明后缀 |
| composer 附件图标 3 处 raw hex 类 | 改 `text-doc-md` / `text-doc-zip` |
| 供应商默认色 `#7c92ff` | 改 `var(--brand)` |
| `--secondary*` / `--destructive-foreground` / `--sidebar-*`（除 bg-sidebar） | 保留待用（shadcn 标准位，未来组件可能消费） |

canvas / 第三方渲染（mermaid、xterm、WebGL 方印）的「CSS var + hex 兜底」为解析值兜底，不属类名硬编码，保留；主题预览卡、图表分类色徽章（`CategoryBadge` 的动态混合文字色）与 splash 的双源镜像维持现状。

**收尾补充（同日）**：

| 项 | 处理 |
| --- | --- |
| UI 层 `font-bold` / `font-extrabold`（27 处） | 全量改 `font-semibold`，字重三档（400/500/600）全项目达成；md-lite 的 `<strong>` 早已是 semibold，对勾字符同步收口 |
| 透明度孤档 `/45` ×3、`/35` ×2 | 补归并到 `/40`（上一轮白名单归并的漏项） |
| composer pill 底色 `bg-[color-mix(...)]` | 改 `bg-current/12`（Tailwind v4 支持 currentColor 透明度修饰符，产物为 `color-mix(in oklab, …)`） |
| shadcn 组件 `"use client"`（6 处） | 删除：纯 CSR 的 Tauri 应用无 RSC，shadcn 最新模板已不带；其余 21 个组件本就没有 |
| `radio-group.tsx` | 补设计注释（选中圆点朱砂、中性描边，全圆形态为状态点豁免） |
