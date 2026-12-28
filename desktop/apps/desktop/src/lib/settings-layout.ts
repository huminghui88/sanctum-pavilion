/**
 * 设置页分区的宽度分档（A-32 大屏适配）。
 *
 * 表单类页面保持易读列宽；列表 / 详情 / 卡片类页面使用宽列；知识文档的文件
 * 管理器再放宽一档。纯映射，便于测试与后续新增分区时保持口径一致。
 */
import type { SettingsSectionId } from "@/lib/store"
import {
  SETTINGS_DOC_COLUMN_CLASS,
  SETTINGS_FORM_COLUMN_CLASS,
  SETTINGS_WIDE_COLUMN_CLASS,
} from "@/lib/layout"

/** 使用宽列的分区（列表 / 详情 / 卡片密集页） */
const WIDE_SECTIONS: ReadonlySet<SettingsSectionId> = new Set([
  "models",
  "usage",
  "knowledge-bases",
  "knowledge-docs",
  "chunk-policies",
  "recall-policies",
  "index-enhance",
  "retrieval-debug",
  "skills",
  "web",
  "permissions",
  "subagents",
  "automations",
  "memory",
])

export function isWideSettingsSection(section: SettingsSectionId): boolean {
  return WIDE_SECTIONS.has(section)
}

/** 分区 → 内容列宽类（知识文档单独放宽，表单类保持 45→56rem） */
export function settingsColumnClass(section: SettingsSectionId): string {
  if (section === "knowledge-docs") {
    return SETTINGS_DOC_COLUMN_CLASS
  }
  return isWideSettingsSection(section)
    ? SETTINGS_WIDE_COLUMN_CLASS
    : SETTINGS_FORM_COLUMN_CLASS
}
