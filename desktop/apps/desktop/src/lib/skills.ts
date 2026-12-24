/**
 * 已启用技能装载（后台轮次共用）。
 *
 * 技能列表由设置页写入 kv `fangcun-skills`（Rust 无读取方）；交互式轮次由
 * ChatView 从 store 随请求携带，后台执行器（定时任务 / 子代理续轮 / 会话控制）
 * 统一经本函数读取，避免三处重复实现。
 */
import { readStored } from "./local-store"
import type { SkillRef } from "./process-flow/types"

type StoredSkill = {
  id: string
  name: string
  description?: string
  enabled: boolean
  content?: string
}

export async function loadEnabledSkills(): Promise<SkillRef[]> {
  try {
    const stored = (await readStored("fangcun-skills")) as StoredSkill[] | null
    return (stored ?? [])
      .filter((skill) => skill.enabled && skill.content)
      .map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description ?? "",
        content: skill.content ?? "",
      }))
  } catch {
    // 技能读取失败不影响后台轮次（与交互式轮次一致：无技能态继续）
    return []
  }
}
