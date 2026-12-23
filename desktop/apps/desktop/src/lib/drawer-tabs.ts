/**
 * 右侧抽屉页签的纯函数（B-07 子代理独立页签）。
 *
 * 子代理页签以 `agentId` 去重：同一子代理重复点击摘要行 / 胶囊列表项时聚焦已开页签，
 * 而不是再开一个；子代理被回退 / 删除后对应页签随消息一起清理。
 * 只依赖页签的最小形状，避免 lib 反向依赖组件类型。
 */

/** 子代理会话页签的最小形状（`session-drawer.tsx` 的 `DrawerTab` 满足） */
export type SubagentTabShape = {
  tool: string
  subagentAgentId?: string
}

/** 按子代理 id 查找已打开的会话页签 */
export function findSubagentTab<T extends SubagentTabShape>(
  tabs: readonly T[],
  agentId: string
): T | undefined {
  return tabs.find(
    (tab) => tab.tool === "subagent" && tab.subagentAgentId === agentId
  )
}

/**
 * 移除已不存在的子代理页签（回退 / 删除轮次后消息消失）。
 * 其它工具页签原样保留；没有变化时返回原数组，避免无意义的状态更新。
 */
export function pruneSubagentTabs<T extends SubagentTabShape>(
  tabs: T[],
  liveAgentIds: ReadonlySet<string>
): T[] {
  const next = tabs.filter(
    (tab) =>
      tab.tool !== "subagent" ||
      (tab.subagentAgentId !== undefined && liveAgentIds.has(tab.subagentAgentId))
  )
  return next.length === tabs.length ? tabs : next
}
