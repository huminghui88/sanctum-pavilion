/**
 * 会话主列宽度（A-? 大宽度容器自适应）。
 *
 * 以会话主区（`<main>` 上的 `@container`）为查询容器分三档：
 * - 常规：46rem（736px）；
 * - 主区 ≥72rem：52rem（832px）；
 * - 主区 ≥88rem：56rem（896px）。
 * 消息流、排队条与输入框共用同一口径，右侧栏开合时按主区实际宽度重排，
 * 窄主区仍保持 `w-full` 不溢出。主页草稿态外层 42.5rem 容器不受影响。
 */
export const CONVERSATION_COLUMN_CLASS =
  "w-full max-w-[46rem] @min-[72rem]:max-w-[52rem] @min-[88rem]:max-w-[56rem]"

/* ============ 设置页大屏适配（A-32） ============ */

/**
 * 设置内容列宽：外层 `main` 为 `@container`，内层内容列用这些分档类查询主区宽度。
 * - 表单类（常规 / 外观 / 关于）：保持易读宽度，45 → 52 → 56rem；
 * - 列表 / 详情 / 卡片类：62 → 72 → 84 → 92 → 104rem；
 * - 知识文档（文件管理器）：62 → 76 → 88 → 96 → 108rem。
 * 内层内容列自身也是 `@container`，面板的 `@min-[...]` 以实际列宽为准。
 */
export const SETTINGS_FORM_COLUMN_CLASS =
  "mx-auto w-full max-w-[45rem] @min-[72rem]:max-w-[52rem] @min-[96rem]:max-w-[56rem]"

export const SETTINGS_WIDE_COLUMN_CLASS =
  "mx-auto w-full max-w-[62rem] @min-[76rem]:max-w-[72rem] @min-[100rem]:max-w-[84rem] @min-[130rem]:max-w-[92rem] @min-[170rem]:max-w-[104rem]"

export const SETTINGS_DOC_COLUMN_CLASS =
  "mx-auto w-full max-w-[62rem] @min-[76rem]:max-w-[76rem] @min-[100rem]:max-w-[88rem] @min-[130rem]:max-w-[96rem] @min-[170rem]:max-w-[108rem]"

/**
 * 设置内部双栏 / 资源管理器高度：随窗口高度伸缩（扣除标题栏、设置页头部与内边距的
 * 经验值），大屏更高、窄屏仍保留可用下限；页面整体滚动兜底。
 */
export const SETTINGS_MODEL_PANE_HEIGHT_CLASS =
  "@xl:h-[clamp(22rem,calc(100dvh_-_18rem),56rem)]"

export const SETTINGS_DOC_PANE_HEIGHT_CLASS =
  "h-[clamp(24rem,calc(100dvh_-_19rem),64rem)]"
