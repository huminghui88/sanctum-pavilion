import { describe, expect, it } from "vitest"

import {
  auditActionLabel,
  auditCategoryMeta,
  backupKindMeta,
  formatBackupTime,
  formatBytes,
} from "./backup-format"

describe("formatBytes", () => {
  it("按 1024 进制换算并保留一位小数", () => {
    expect(formatBytes(0)).toBe("0 B")
    expect(formatBytes(512)).toBe("512 B")
    expect(formatBytes(1024)).toBe("1.0 KB")
    expect(formatBytes(1536)).toBe("1.5 KB")
    expect(formatBytes(10 * 1024 * 1024)).toBe("10 MB")
    expect(formatBytes(3.5 * 1024 * 1024 * 1024)).toBe("3.5 GB")
  })

  it("非法值显示占位符", () => {
    expect(formatBytes(-1)).toBe("—")
    expect(formatBytes(Number.NaN)).toBe("—")
  })
})

describe("formatBackupTime", () => {
  it("毫秒时间戳格式化为本地时间", () => {
    const text = formatBackupTime(new Date(2026, 11, 23, 9, 5, 7).getTime())
    expect(text).toBe("2026-12-23 09:05:07")
  })

  it("缺失时间显示未知", () => {
    expect(formatBackupTime(0)).toBe("时间未知")
    expect(formatBackupTime(Number.NaN)).toBe("时间未知")
  })
})

describe("徽标文案映射", () => {
  it("快照类型与未知类型回退", () => {
    expect(backupKindMeta("startup").label).toBe("启动快照")
    expect(backupKindMeta("pre-restore").label).toBe("恢复前留档")
    expect(backupKindMeta("providers-empty").label).toContain("供应商")
    expect(backupKindMeta("future-kind").label).toBe("快照")
  })

  it("审计分类与动作文案，未知值原样回退", () => {
    expect(auditCategoryMeta("guard").label).toBe("数据守护")
    expect(auditCategoryMeta("unknown").label).toBe("配置")
    expect(auditActionLabel("restore_failed")).toBe("恢复失败")
    expect(auditActionLabel("custom")).toBe("custom")
  })
})
