import * as React from "react"

/**
 * 数字滚动（Inspira UI / Magic UI 的 Number Ticker 思路）。
 *
 * 只用于「数据刷新 / 页面首次出现」这类状态变化：从当前显示值缓动到新值，
 * 不改变布局宽度（tabular-nums 由调用方保证）。减少动态效果时直接跳到终值。
 */
export function AnimatedNumber({
  value,
  format = String,
  durationMs = 700,
}: {
  value: number
  format?: (value: number) => string
  durationMs?: number
}) {
  const reduced = usePrefersReducedMotion()
  const formatRef = React.useRef(format)

  React.useEffect(() => {
    formatRef.current = format
  }, [format])

  const [display, setDisplay] = React.useState(() =>
    reduced ? format(value) : format(0)
  )
  const fromRef = React.useRef(reduced ? value : 0)

  React.useEffect(() => {
    if (reduced) {
      fromRef.current = value
      setDisplay(formatRef.current(value))
      return
    }
    const from = fromRef.current
    if (from === value) {
      setDisplay(formatRef.current(value))
      return
    }
    const startedAt = performance.now()
    let raf = 0
    const tick = (now: number) => {
      const progress = Math.min(1, (now - startedAt) / durationMs)
      const eased = 1 - Math.pow(1 - progress, 3)
      const current = from + (value - from) * eased
      fromRef.current = current
      setDisplay(formatRef.current(current))
      if (progress < 1) {
        raf = requestAnimationFrame(tick)
      } else {
        fromRef.current = value
      }
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [value, durationMs, reduced])

  return <>{display}</>
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = React.useState(() => {
    if (typeof window === "undefined" || !window.matchMedia) {
      return false
    }
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches
  })

  React.useEffect(() => {
    if (!window.matchMedia) {
      return
    }
    const query = window.matchMedia("(prefers-reduced-motion: reduce)")
    const onChange = () => setReduced(query.matches)
    query.addEventListener("change", onChange)
    return () => query.removeEventListener("change", onChange)
  }, [])

  return reduced
}
