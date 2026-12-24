# 设计语言 · 墨与朱

> 方寸阁的视觉语言。实现位于 `desktop/packages/ui/src/styles/globals.css`（单一事实源）。
> 前身「液态玻璃」已于 UI 改版时停用，取舍记录见 [README](./README.md) 的 ADR D5。

设计语言取自「方寸阁」自身的物件：印章的方寸、藏书阁、书画上的朱印与红格线（朱丝栏）。原则是**极简 + 精确**：层级靠排版、留白与表面高度表达，不靠装饰。装饰性的纹理、辉光、渐变一律不做。

## 1. 品牌

- **名称**：方寸阁（Sanctum Pavilion）——「方寸之间，掌控一切」。
- **Logo**：`resource/svgs/logo.svg`（方火：圆角方框 + 四角星芒），单色 `currentColor`。
- **方印**：朱砂实底的方火徽标（`BrandLogo`），圆角 8px，是品牌位与 favicon 的形态。全应用只有这一处品牌色块常驻。
- **强调色**：朱砂，取印泥色。只出现在三类位置——**选中标记、主操作、键盘焦点环**。每屏可见的朱砂不超过两处。
- **与危险色的区分**：朱砂偏橙（色相约 15°）且只做图标钮与标记；危险色「胭脂」偏粉（约 350°）且只出现在带文字和图标的按钮上。

## 2. 色彩系统

### 主题与配色

- **主题**（明暗）：`dark`（玄墨，默认）/ `light`（宣纸）/ `system`（跟随系统）。通过 `html` 元素 class 切换，`ThemeProvider` 持久化于 `localStorage`（`fangcun-theme`）。
- **个性化配色**：`caramel`（焦糖，默认）/ `mono`（纯色）/ `forest`（森林）。通过 `html` 的 `data-palette` 属性切换，持久化于 `localStorage`（`fangcun-palette`）。**三套配色各含明暗两套令牌**，与主题维度正交 —— 任意「主题 × 配色」组合均可使用。

| 配色 | 基调 | 强调色（暗 / 亮） | 说明 |
| --- | --- | --- | --- |
| 焦糖 `caramel` | 暖墨与朱砂 | `#ec6238` / `#b5371a` | 默认，呼应方印与藏书阁 |
| 纯色 `mono` | 黑白灰 | `#d8d8d8` / `#1f1f1f` | 极简，强调色去色相；纯黑 `#0a0a0a` / 纯白 `#ffffff` |
| 森林 `forest` | 松绿与苔色 | `#5cb98a` / `#1f6b46` | 自然，强调色为苔绿，状态色保持克制 |

三套配色的全部文字、状态色与强调色，在各自五级表面上均满足三级文字 ≥4.5:1、占位 ≥3:1、实底文字 ≥4.5:1。改色值后必须重新验算。

默认焦糖配色为暖调：暗色是带褐意的墨黑与宣纸白，亮色是暖白与墨色文字。纯色配色刻意使用纯黑纯白；森林配色使用冷绿灰。

### 暗黑 · 玄墨（默认）

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `--bg` | `#121010` | 主区底色 |
| `--surface-1` | `#1a1715` | 侧栏、设置页面板 |
| `--surface-2` | `#221e1a` | 输入框、独立卡片 |
| `--surface-3` | `#2a2520` | 弹层、弹窗、toast |
| `--surface-sunken` | `#141211` | 输入域（比所在面板暗一档） |
| `--text-1` | `#ece4d8` | 主文本 |
| `--text-2` | `#b5ab9d` | 次文本 |
| `--text-3` | `#948b7e` | 辅助文本（时间、快捷键、空态） |
| `--text-placeholder` | `#756d61` | 占位、禁用（仅此用途，不低于 3:1） |
| `--accent` | `#ec6238` | 朱砂：选中标记、链接、图标 |
| `--accent-fill` | `#b8401f` | 朱砂实底：发送钮、主按钮 |
| `--on-accent` | `#fff6ee` | 朱砂实底上的文字与图标 |

### 明亮 · 宣纸

| 令牌 | 值 |
| --- | --- |
| `--bg` | `#efeae1` |
| `--surface-1` | `#f6f2ea` |
| `--surface-2` | `#fdfaf4` |
| `--surface-3` | `#fffdf8` |
| `--surface-sunken` | `#f3eee5` |
| `--text-1` | `#231f1b` |
| `--text-2` | `#5a534b` |
| `--text-3` | `#6c645a` |
| `--text-placeholder` | `#8a8175` |
| `--accent` | `#b5371a` |
| `--accent-fill` | `#c2401f` |
| `--on-accent` | `#fff6ee` |

### 状态色与品类色（双主题各自的值见 globals.css）

状态色取矿物颜料的色感，饱和度克制：成功「石绿」、警告「赭黄」、危险「胭脂」、信息「黛青」。均以「彩色文字 / 图标 + 约 12% 透明底」出现，不整块铺色（危险按钮的实底除外）。

品类色用于给图标分类着色，不作强调：技能「紫藤」、文件夹「赭石」、Markdown「黛蓝」、压缩包「褐」。

**对比度**：三级文字、朱砂文字与全部状态色在五级表面上均不低于 4.5:1；朱砂实底上的文字不低于 4.86:1；占位文字不低于 3.2:1。改色值后必须重新验算。

### shadcn 语义变量映射

shadcn 的 `--background/--foreground/--primary/...` 全部映射到上述令牌（见 globals.css），`bg-background`、`text-muted-foreground` 等语义类照常可用。`--primary` 即 `--accent-fill`。

## 3. 表面层次

实色分层，高度越高越亮、边框越实、投影越深。**不再使用半透明底与顶部高光层**；背景模糊只保留在浮层，作为聚焦手段。

| 层 | 类名 | 构成 | 用途 |
| --- | --- | --- | --- |
| 底 | 无 | `--bg` | 主区 |
| 面板 | `.surface-panel` | `--surface-1` + 1px `--border` | 侧栏、设置页面板 |
| 卡片 | `.surface-card` | `--surface-2` + 1px `--border` + `--shadow-card` | 输入框、独立卡片 |
| 浮层 | `.surface-overlay` | `--surface-3` + 1px `--border-strong` + `--shadow-overlay` + `blur(20px)` | 弹层、弹窗、tooltip、toast |
| 输入域 | `field-surface` | `--surface-sunken` + 内凹阴影 | 输入框、textarea |
| 轻底 | `lite` | `--surface-tint` + 1px `--border` | 行内块、徽章 |

交互底色：悬停 `--surface-hover`（文字色 6%），选中 `--surface-selected`（文字色 9%）。**选中一律用中性底 + 朱砂标记**（对勾、左缘线、图标）；不用朱砂色铺底——淡红底既与危险态混淆，也会让朱砂失去稀缺性。

**勾选与开关**：复选框选中态为「实心深色块 + 反白对勾」（`bg-text-1` / `text-background`），开关开启态为深色轨道；徽章、图标选择器、分段页签的选中态同样用中性底，不用朱砂。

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
- **输入域**：凹陷表面；聚焦时边框转 `--border-strong` 并提亮，不用彩色辉光；键盘进入才有朱砂焦点环。
- **弹层**：一律 `.surface-overlay`，6px 内边距，选项行 6px 圆角、悬停 `--surface-hover`；选中行 `--surface-selected` + 文字提亮 + 右侧朱砂对勾（`CheckIcon`）。
- **芯片 / 触发器**：小圆角标签，图标 + 文本 + chevron。权限模式芯片带 1px 边框，处于「完全访问」时文字与边框转警告色。
- **快捷键提示**：`<kbd>` + `.kbd`，11px、1px 边框、4px 圆角。
- **任务项**：标题单行截断 + 行尾时间；悬停时时间让位给删除钮（共用固定槽位，不跳动）。选中态为左侧 2px 朱砂线，不加整块彩色底。
- **空状态**：一句话说明 + 可执行的下一步（快捷键提示或操作按钮），不使用孤零零的一行灰字。
- **弹窗**：居中 `.surface-overlay`，宽 480px；标题行用宋体 + 关闭钮；底部右侧取消 / 主操作，危险操作放左下。
- **通知（toast）**：右上角、头部之下（`top: 4.25rem`，宽 340px），从上方滑入。放右上而非右下，是为了不遮挡输入框与发送钮。悬停或聚焦时暂停计时。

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
| `.glass` / `.glass-strong` | `.surface-panel` / `.surface-overlay` |
| `.text-brand-gradient` / `.scene-weave` / `.focus-glow` | `.text-accent` / `.scene-grid` / `focus-visible:ring-ring` |

**附加修复**：`cn`（tailwind-merge）会把语义字号类（`text-body-sm` 等）误判为颜色类、被同串 `text-text-N` 冲突消解（实测 `"text-body-sm text-text-1"` → `"text-text-1"`，全站 149 处受影响）。`vite.config.ts` 通过正则别名 `/^cn$/` 指向 `apps/web/src/lib/cn-shim.ts` 包装层：合并前暂存字号占位、合并后还原。

**新增界面只使用语义令牌与新类名**，不要再引用带 `glass` 字样的旧名。
