/**
 * 侧栏会话分区（B-17）：置顶 / 常规 / 归档。
 *
 * 对标 ZCode tasks-index（`queryTaskList` / `selectProjectRows`）：
 * - 置顶集合 = `pinned && !archived`，在侧栏最上方的独立分区渲染；
 * - 项目分组与「任务」区只渲染非置顶、非归档会话，避免同一任务出现两次；
 * - 归档集合 = `archived`（置顶与归档可同时为真；归档优先隐藏，取消归档后
 *   回到置顶区）；
 * - 排序只按 `updatedAt` 降序；置顶 / 归档 / 未读都不改排序时间。
 */
import type { Project, Session } from "@/lib/types"

export type SessionPartition = {
  pinned: Session[]
  active: Session[]
  archived: Session[]
}

function byUpdatedAtDesc(left: Session, right: Session): number {
  return right.updatedAt - left.updatedAt
}

export function partitionSessions(sessions: Session[]): SessionPartition {
  const pinned: Session[] = []
  const active: Session[] = []
  const archived: Session[] = []
  for (const session of sessions) {
    if (session.archived) {
      archived.push(session)
    } else if (session.pinned) {
      pinned.push(session)
    } else {
      active.push(session)
    }
  }
  return {
    pinned: pinned.sort(byUpdatedAtDesc),
    active: active.sort(byUpdatedAtDesc),
    archived: archived.sort(byUpdatedAtDesc),
  }
}

export function sessionsForProject(
  active: Session[],
  projectId: string
): Session[] {
  return active.filter((session) => session.projectId === projectId)
}

/** 不在任何现存项目中的任务（含项目已被删除的任务），挂到「任务」分区 */
export function orphanSessions(
  active: Session[],
  projects: Pick<Project, "id">[]
): Session[] {
  const projectIds = new Set(projects.map((project) => project.id))
  return active.filter(
    (session) =>
      session.projectId === null || !projectIds.has(session.projectId)
  )
}
