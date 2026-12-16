import * as React from "react"

import { kvGet, kvSet } from "./tauri"

/**
 * 轻量状态的持久化基座（桌面端）：原型阶段读写浏览器 localStorage，
 * 桌面端改为读写 SQLite kv 表（经 IPC）。键名保持不变（fangcun-*）。
 *
 * 注意：与原型一致，各组件持有同一键的独立状态副本，仅在自己的数据变化时写回。
 * hook 在完成异步装载前不回写（防止空值覆盖已存数据）。
 *
 * 「装载中」标记不做成独立 state：数据与「已装载的 key」合并为单一 state，
 * hydrated 由 loaded.key === key 派生——key 切换时无需（也不应）在 effect 里
 * 同步 setState 复位标记（级联渲染；react-hooks/set-state-in-effect）。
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
  const [loaded, setLoaded] = React.useState<{ key: string; items: T[] }>(() => ({
    key,
    items: [],
  }))
  const hydrated = loaded.key === key
  const items = loaded.items
  React.useEffect(() => {
    let cancelled = false
    kvGet(key)
      .then((stored) => {
        if (cancelled) {
          return
        }
        let parsed: T[] | null = null
        if (stored) {
          try {
            const value = JSON.parse(stored) as unknown
            if (Array.isArray(value)) {
              parsed = value as T[]
            }
          } catch {
            // 解析失败按空列表处理
          }
        }
        // 解析失败/无存量时保留当前值（与原实现一致：只翻装载标记，不动数据）
        setLoaded((prev) => ({ key, items: parsed ?? prev.items }))
      })
      .catch(() => {
        if (!cancelled) {
          setLoaded((prev) => ({ key, items: prev.items }))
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
  const setItems = React.useCallback(
    (updater: React.SetStateAction<T[]>) => {
      setLoaded((prev) => ({
        key,
        items: typeof updater === "function" ? updater(prev.items) : updater,
      }))
    },
    [key]
  )
  return [items, setItems] as const
}

/** kv 持久化的单个状态（异步装载；无有效数据时取初始值） */
export function useLocalState<T>(key: string, initial: T) {
  const [loaded, setLoaded] = React.useState<{ key: string; value: T }>(() => ({
    key,
    value: initial,
  }))
  const hydrated = loaded.key === key
  const value = loaded.value
  React.useEffect(() => {
    let cancelled = false
    kvGet(key)
      .then((stored) => {
        if (cancelled) {
          return
        }
        // 用包装对象区分「解析出 null」与「解析失败」，与原实现 setValue(parse) 语义一致
        let parsed: { value: T } | null = null
        if (stored) {
          try {
            parsed = { value: JSON.parse(stored) as T }
          } catch {
            // 解析失败保持初始值
          }
        }
        setLoaded((prev) =>
          parsed ? { key, value: parsed.value } : { key, value: prev.value }
        )
      })
      .catch(() => {
        if (!cancelled) {
          setLoaded((prev) => ({ key, value: prev.value }))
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
  const setValue = React.useCallback(
    (updater: React.SetStateAction<T>) => {
      setLoaded((prev) => ({
        key,
        value:
          typeof updater === "function"
            ? (updater as (current: T) => T)(prev.value)
            : updater,
      }))
    },
    [key]
  )
  return [value, setValue] as const
}

/**
 * kv 持久化的单个状态，初始值由 load 根据（可能缺失的）已存数据计算，
 * 用于需要在读取时做格式迁移的数据。
 */
export function useLocalStateWith<T>(key: string, load: (stored: unknown) => T) {
  const [loaded, setLoaded] = React.useState<{ key: string; value: T }>(() => ({
    key,
    value: load(null),
  }))
  const hydrated = loaded.key === key
  const value = loaded.value
  // latest-ref：装载 promise 回调里用最新的 load，不把 load 放进装载 effect 的
  // deps（否则每次渲染都重读 kv）。渲染期不写 ref，提交后同步。
  const loadRef = React.useRef(load)
  React.useEffect(() => {
    loadRef.current = load
  })
  React.useEffect(() => {
    let cancelled = false
    kvGet(key)
      .then((stored) => {
        if (cancelled) {
          return
        }
        try {
          setLoaded({
            key,
            value: loadRef.current(stored ? (JSON.parse(stored) as unknown) : null),
          })
        } catch {
          // load 失败保持现值，仅结束装载（与原实现一致）
          setLoaded((prev) => ({ key, value: prev.value }))
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoaded((prev) => ({ key, value: prev.value }))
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
  const setValue = React.useCallback(
    (updater: React.SetStateAction<T>) => {
      setLoaded((prev) => ({
        key,
        value:
          typeof updater === "function"
            ? (updater as (current: T) => T)(prev.value)
            : updater,
      }))
    },
    [key]
  )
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
