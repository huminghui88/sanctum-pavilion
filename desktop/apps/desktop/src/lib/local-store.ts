import * as React from "react"

import { kvGet, kvSet } from "./tauri"

/**
 * 轻量状态的持久化基座（桌面端）：原型阶段读写浏览器 localStorage，
 * 桌面端改为读写 SQLite kv 表（经 IPC）。键名保持不变（fangcun-*）。
 *
 * 注意：与原型一致，各组件持有同一键的独立状态副本，仅在自己的数据变化时写回。
 * hook 在完成异步装载前不回写（防止空值覆盖已存数据）。
 */

/** 读取 kv 中该键的 JSON（缺失或解析失败时返回 null；异步，仅迁移场景使用） */
export async function readStored(key: string): Promise<unknown> {
  try {
    const stored = await kvGet(key)
    return stored ? (JSON.parse(stored) as unknown) : null
  } catch {
    return null
  }
}

/** kv 持久化的列表状态（异步装载；装载完成前不回写） */
export function useLocalList<T>(key: string) {
  const [items, setItems] = React.useState<T[]>([])
  const [hydrated, setHydrated] = React.useState(false)
  React.useEffect(() => {
    let cancelled = false
    setHydrated(false)
    kvGet(key)
      .then((stored) => {
        if (cancelled) {
          return
        }
        if (stored) {
          try {
            const parsed = JSON.parse(stored) as unknown
            if (Array.isArray(parsed)) {
              setItems(parsed as T[])
            }
          } catch {
            // 解析失败按空列表处理
          }
        }
        setHydrated(true)
      })
      .catch(() => {
        if (!cancelled) {
          setHydrated(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [key])
  React.useEffect(() => {
    if (!hydrated) {
      return
    }
    const timer = setTimeout(() => {
      void kvSet(key, JSON.stringify(items))
    }, 250)
    return () => clearTimeout(timer)
  }, [key, items, hydrated])
  return [items, setItems] as const
}

/** kv 持久化的单个状态（异步装载；无有效数据时取初始值） */
export function useLocalState<T>(key: string, initial: T) {
  const [value, setValue] = React.useState<T>(initial)
  const [hydrated, setHydrated] = React.useState(false)
  React.useEffect(() => {
    let cancelled = false
    setHydrated(false)
    kvGet(key)
      .then((stored) => {
        if (cancelled) {
          return
        }
        if (stored) {
          try {
            setValue(JSON.parse(stored) as T)
          } catch {
            // 解析失败保持初始值
          }
        }
        setHydrated(true)
      })
      .catch(() => {
        if (!cancelled) {
          setHydrated(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [key])
  React.useEffect(() => {
    if (!hydrated) {
      return
    }
    const timer = setTimeout(() => {
      void kvSet(key, JSON.stringify(value))
    }, 250)
    return () => clearTimeout(timer)
  }, [key, value, hydrated])
  return [value, setValue] as const
}

/**
 * kv 持久化的单个状态，初始值由 load 根据（可能缺失的）已存数据计算，
 * 用于需要在读取时做格式迁移的数据。
 */
export function useLocalStateWith<T>(key: string, load: (stored: unknown) => T) {
  const [value, setValue] = React.useState<T>(() => load(null))
  const [hydrated, setHydrated] = React.useState(false)
  const loadRef = React.useRef(load)
  loadRef.current = load
  React.useEffect(() => {
    let cancelled = false
    setHydrated(false)
    kvGet(key)
      .then((stored) => {
        if (cancelled) {
          return
        }
        try {
          setValue(loadRef.current(stored ? (JSON.parse(stored) as unknown) : null))
        } catch {
          // load 失败保持初始值
        }
        setHydrated(true)
      })
      .catch(() => {
        if (!cancelled) {
          setHydrated(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [key])
  React.useEffect(() => {
    if (!hydrated) {
      return
    }
    const timer = setTimeout(() => {
      void kvSet(key, JSON.stringify(value))
    }, 250)
    return () => clearTimeout(timer)
  }, [key, value, hydrated])
  return [value, setValue] as const
}

let idSeed = 0

/** 本地条目的 id 工厂（事件回调中调用） */
export function nextId(prefix: string): string {
  idSeed += 1
  return `${prefix}-${Date.now().toString(36)}-${idSeed}`
}

/** 时间戳工厂（事件回调中调用，避免渲染期取时间） */
export function nowStamp(): number {
  return Date.now()
}
