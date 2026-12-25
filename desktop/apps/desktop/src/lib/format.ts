/** 任务列表右对齐的紧凑相对时间：刚刚 / 12分钟 / 2小时 / 1天 */
export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const elapsed = Math.max(0, now - timestamp)
  const minutes = Math.floor(elapsed / 60_000)

  if (minutes < 5) {
    return "刚刚"
  }
  if (minutes < 60) {
    return `${minutes}分钟`
  }

  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return `${hours}小时`
  }

  const days = Math.floor(hours / 24)
  return `${days}天`
}

/** 文件大小展示：≥1G 用 G、≥1M 用 M、≥1K 用 K（去掉无意义的 .0） */
export function formatBytes(bytes: number): string {
  if (bytes >= 1_073_741_824) {
    return `${trimOne(bytes / 1_073_741_824)} GB`
  }
  if (bytes >= 1_048_576) {
    return `${trimOne(bytes / 1_048_576)} MB`
  }
  if (bytes >= 1024) {
    return `${trimOne(bytes / 1024)} KB`
  }
  return `${bytes} B`
}

/** 文件夹路径 → 展示名（取末段） */
export function folderName(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "")
  const segments = normalized.split(/[\\/]/)
  return segments[segments.length - 1] || normalized
}

/** 数字缩写（去无意义的 .0）：1.8M / 85.5K / 96 */
function trimOne(value: number): string {
  const fixed = value.toFixed(1)
  return fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed
}

/**
 * 剥离内联上下文 token（[name](href)）与指令 token（/token），得到干净的需求文本。
 * （自前端模拟器迁入：轮次导航悬浮文案等展示层复用；后端 scenario.rs 有同口径移植。）
 */
export function stripContextTokens(message: string): string {
  return message
    .replace(/\[[^\]\n]*\]\([^)\n]*\)/g, " ")
    .replace(/(^|\s)\/[a-z][a-z0-9-]*(?=$|[\s])/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
}

/** tokens 紧凑展示：≥1M 用 M、≥1K 用 K，其余原样 */
export function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) {
    return `${trimOne(n / 1_000_000)}M`
  }
  if (n >= 1000) {
    return `${trimOne(n / 1000)}K`
  }
  return String(n)
}

/** 毫秒时长的人类可读形式（分秒 / 秒 / 分秒秒），用于步骤与总结的耗时展示 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0秒"
  }
  if (ms < 1000) {
    return `${Math.round(ms / 100) / 10}秒`
  }
  const totalSeconds = ms / 1000
  if (totalSeconds < 60) {
    return `${Math.round(totalSeconds * 10) / 10}秒`
  }
  // 先取整总秒数再拆分钟数：避免 119.6s 这类边界被拆成「1分60秒」
  const whole = Math.round(totalSeconds)
  const minutes = Math.floor(whole / 60)
  const seconds = whole % 60
  return `${minutes}分${seconds > 0 ? `${seconds}秒` : ""}`
}

/** 思考强度档位的展示名（英文标识映射中文，未知值原样回显；大小写不敏感） */
const THINKING_LABELS: Record<string, string> = {
  disabled: "无思考",
  enabled: "深度思考",
  enable: "开启",
  adaptive: "自适应思考",
  off: "关闭",
  on: "开启",
  none: "无",
  nothink: "无思考",
  "no-think": "无思考",
  no_think: "无思考",
  no: "无思考",
  low: "低",
  medium: "中",
  high: "高",
  minimal: "最小",
  xhigh: "极高",
  "extra-high": "极高",
  extra_high: "极高",
  max: "最高",
  ultra: "极致",
  // Qwen 等布尔开关模型的档位名（true / false）
  true: "开启",
  false: "关闭",
}

export function thinkingLabel(level?: string | null): string {
  if (!level) {
    return ""
  }
  return THINKING_LABELS[level] ?? THINKING_LABELS[level.toLowerCase()] ?? level
}

/** 消息时间戳展示：当天 HH:MM，跨天 M月D日 HH:MM */
export function formatMessageTime(timestamp: number, now = Date.now()): string {
  const date = new Date(timestamp)
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
  const sameDay = new Date(now).toDateString() === date.toDateString()
  if (sameDay) {
    return time
  }
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`
}
