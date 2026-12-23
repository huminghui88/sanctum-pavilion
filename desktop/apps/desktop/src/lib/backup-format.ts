import type { BackupKind, ConfigAuditAction, ConfigAuditCategory } from "./types"

/** 徽标配色（与 @workspace/ui Badge variant 对齐） */
export type MetaBadgeVariant = "default" | "brand" | "success" | "warning" | "danger" | "info"

type KindMeta = { label: string; variant: MetaBadgeVariant }

const BACKUP_KIND_META: Record<BackupKind, KindMeta> = {
  startup: { label: "启动快照", variant: "info" },
  manual: { label: "手动快照", variant: "brand" },
  "pre-restore": { label: "恢复前留档", variant: "warning" },
  "projects-empty": { label: "清空留档 · 项目", variant: "warning" },
  "providers-empty": { label: "清空留档 · 供应商", variant: "warning" },
  other: { label: "快照", variant: "default" },
}

/** 快照类型徽标；后端新增未知类型时回退「快照」 */
export function backupKindMeta(kind: string): KindMeta {
  return BACKUP_KIND_META[kind as BackupKind] ?? BACKUP_KIND_META.other
}

/** 字节数 → 人类可读大小（1024 进制；0 值不显示为 0.0 KB） */
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) {
    return "—"
  }
  if (size < 1024) {
    return `${Math.round(size)} B`
  }
  const units = ["KB", "MB", "GB", "TB"]
  let value = size / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`
}

/** 快照时间：本地时间 YYYY-MM-DD HH:mm:ss（毫秒时间戳） */
export function formatBackupTime(at: number): string {
  if (!Number.isFinite(at) || at <= 0) {
    return "时间未知"
  }
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

const AUDIT_CATEGORY_META: Record<ConfigAuditCategory, KindMeta> = {
  provider: { label: "供应商", variant: "brand" },
  model: { label: "模型", variant: "info" },
  guard: { label: "数据守护", variant: "warning" },
  backup: { label: "备份", variant: "success" },
}

/** 审计分类徽标；未知分类回退「配置」 */
export function auditCategoryMeta(category: string): KindMeta {
  return AUDIT_CATEGORY_META[category as ConfigAuditCategory] ?? {
    label: "配置",
    variant: "default",
  }
}

const AUDIT_ACTION_LABELS: Record<ConfigAuditAction, string> = {
  create: "新增",
  delete: "删除",
  update: "修改",
  blocked: "已拦截",
  protect: "已保护",
  snapshot: "留档",
  restore: "恢复",
  restore_failed: "恢复失败",
}

/** 动作中文（展示在分类徽标后） */
export function auditActionLabel(action: string): string {
  return AUDIT_ACTION_LABELS[action as ConfigAuditAction] ?? action
}
