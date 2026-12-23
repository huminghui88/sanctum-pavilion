import type { Mode } from "./types"

export const permissionModes: Mode[] = [
  { id: "confirm", name: "变更前确认", desc: "改文件前先问我" },
  { id: "auto", name: "自主模式", desc: "有风险时才询问" },
  { id: "full", name: "完全访问", desc: "减少确认次数" },
]

/**
 * Composer 初始状态。
 *
 * 初始状态**不预置任何供应商 / 模型**：供应商与模型属于用户自己的接入配置，
 * 首次启动应为空，由用户到「设置 → 模型」自行添加（此前内置的 BigModel /
 * 阿里云百炼 / 魔塔部署 / 本地模型 / AI 生产服务器 种子配置已移除，2026-12-23）。
 */
export const defaultComposer = {
  projectId: null,
  // 出厂默认「手动确认」：完全访问涉及文件 / 命令 / 网络风险，应由用户显式开启
  mode: "confirm" as const,
  plan: false,
  providerId: null,
  modelId: null,
  thinking: "",
}
