import { describe, expect, it } from "vitest"

import {
  isWideSettingsSection,
  settingsColumnClass,
} from "./settings-layout"
import {
  SETTINGS_DOC_COLUMN_CLASS,
  SETTINGS_FORM_COLUMN_CLASS,
  SETTINGS_WIDE_COLUMN_CLASS,
} from "./layout"
import type { SettingsSectionId } from "./store"

const ALL_SECTIONS: SettingsSectionId[] = [
  "general",
  "appearance",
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
  "automations",
  "subagents",
  "session-control",
  "memory",
  "about",
]

describe("settingsColumnClass", () => {
  it("表单类分区保持易读列宽", () => {
    for (const section of ["general", "appearance", "session-control", "about"] as const) {
      expect(isWideSettingsSection(section)).toBe(false)
      expect(settingsColumnClass(section)).toBe(SETTINGS_FORM_COLUMN_CLASS)
    }
  })

  it("知识文档使用单独放宽的列宽", () => {
    expect(isWideSettingsSection("knowledge-docs")).toBe(true)
    expect(settingsColumnClass("knowledge-docs")).toBe(SETTINGS_DOC_COLUMN_CLASS)
  })

  it("列表 / 详情 / 卡片类分区使用宽列", () => {
    const wide = ALL_SECTIONS.filter(
      (section) =>
        section !== "general" &&
        section !== "appearance" &&
        section !== "session-control" &&
        section !== "about" &&
        section !== "knowledge-docs"
    )
    expect(wide).toHaveLength(13)
    for (const section of wide) {
      expect(isWideSettingsSection(section)).toBe(true)
      expect(settingsColumnClass(section)).toBe(SETTINGS_WIDE_COLUMN_CLASS)
    }
  })

  it("18 个分区都有确定的列宽口径", () => {
    expect(ALL_SECTIONS).toHaveLength(18)
    for (const section of ALL_SECTIONS) {
      expect(settingsColumnClass(section)).toBeTruthy()
    }
  })
})
