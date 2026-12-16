/**
 * 设置页「扩展管理」分组（专家 / 技能 / 工具）共用的状态与 id 工具。
 * 实现位于 lib/local-store，这里保留原导出名供三个页面使用。
 */
export { useLocalList, nextId as nextExtensionId, nowStamp } from "@/lib/local-store"
