/**
 * 子代理设置目录（IPC `subagent_catalog`）：自定义可用工具候选 + 内置类型
 * 展示信息。与运行时白名单同一事实源（Rust `CUSTOM_TOOL_CATALOG` /
 * `builtin_profiles`），前端不硬编码工具名，避免两边漂移。
 *
 * 目录是静态数据：模块级 Promise 缓存，设置页反复挂载不重复 IPC；失败时清空
 * 缓存，由调用方「重试」重新拉取。
 */
import * as React from "react"

import {
  subagentCatalog,
  type SubagentBuiltinInfo,
  type SubagentCatalog,
  type SubagentToolInfo,
} from "@/lib/tauri"

export type { SubagentBuiltinInfo, SubagentCatalog, SubagentToolInfo }

let cached: Promise<SubagentCatalog> | null = null

export function loadSubagentCatalog(): Promise<SubagentCatalog> {
  if (!cached) {
    cached = subagentCatalog().catch((error: unknown) => {
      cached = null
      throw error
    })
  }
  return cached
}

/** 设置页目录（装载中 / 失败 / 重试） */
export function useSubagentCatalog(): {
  catalog: SubagentCatalog | null
  error: string | null
  reload: () => void
} {
  const [catalog, setCatalog] = React.useState<SubagentCatalog | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [nonce, setNonce] = React.useState(0)

  React.useEffect(() => {
    let cancelled = false
    loadSubagentCatalog()
      .then((next) => {
        if (!cancelled) {
          setCatalog(next)
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : String(reason))
        }
      })
    return () => {
      cancelled = true
    }
  }, [nonce])

  const reload = React.useCallback(() => {
    cached = null
    setCatalog(null)
    setError(null)
    setNonce((value) => value + 1)
  }, [])

  return { catalog, error, reload }
}
