import * as React from "react"

/** 读取 localStorage 中该键的 JSON（缺失或解析失败时返回 null） */
export function readStored(key: string): unknown {
  try {
    const stored = localStorage.getItem(key)
    return stored ? (JSON.parse(stored) as unknown) : null
  } catch {
    return null
  }
}

/** localStorage 持久化的列表状态（读写同一键，写回异步；无有效数据时为空列表） */
export function useLocalList<T>(key: string) {
  const [items, setItems] = React.useState<T[]>(() => {
    const stored = readStored(key)
    return Array.isArray(stored) ? (stored as T[]) : []
  })
  React.useEffect(() => {
    localStorage.setItem(key, JSON.stringify(items))
  }, [key, items])
  return [items, setItems] as const
}

/** localStorage 持久化的单个状态（读写同一键，写回异步；无有效数据时取初始值） */
export function useLocalState<T>(key: string, initial: T) {
  const [value, setValue] = React.useState<T>(() => {
    const stored = readStored(key)
    return stored === null ? initial : (stored as T)
  })
  React.useEffect(() => {
    localStorage.setItem(key, JSON.stringify(value))
  }, [key, value])
  return [value, setValue] as const
}

/**
 * localStorage 持久化的单个状态，初始值由 load 根据（可能缺失的）已存数据计算，
 * 用于需要在读取时做格式迁移的数据。
 */
export function useLocalStateWith<T>(key: string, load: (stored: unknown) => T) {
  const [value, setValue] = React.useState<T>(() => load(readStored(key)))
  React.useEffect(() => {
    localStorage.setItem(key, JSON.stringify(value))
  }, [key, value])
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
