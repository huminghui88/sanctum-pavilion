import * as React from "react"

import { cn } from "cn"
import { BrandMark } from "@/components/brand"
import { BRAND_MARK_DATA_URL } from "@/lib/liquid-logo/brand-mark"
import {
  parseColor,
  pickHighlight,
  type Rgb,
} from "@/lib/liquid-logo/color"
import {
  mountLiquidLogo,
  type LiquidLogoHandle,
} from "@/lib/liquid-logo/engine"

const FALLBACK_ON_ACCENT: Rgb = [255, 246, 238]
const FALLBACK_ACCENT_FILL: Rgb = [184, 64, 31]

/**
 * 关于页的「液态方印」：朱砂方底 + 液态方火。
 *
 * 与启动层不同，这里默认静止（工作区不做常驻装饰动画）；首次出现播放
 * 1.6s 作为品牌揭示，之后只在指针悬停时继续流动。减少动态效果时始终
 * 只渲染静态帧。
 */
export function LiquidBrandLogo({ className }: { className?: string }) {
  const canvasRef = React.useRef<HTMLCanvasElement>(null)
  const handleRef = React.useRef<LiquidLogoHandle | null>(null)
  const hoveredRef = React.useRef(false)
  const [ready, setReady] = React.useState(false)

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) {
      return
    }
    let cancelled = false
    let boostTimer = 0
    const styles = getComputedStyle(canvas)
    const onAccent =
      parseColor(styles.getPropertyValue("--primary-foreground").trim()) ??
      FALLBACK_ON_ACCENT
    const accentFill =
      parseColor(styles.getPropertyValue("--primary").trim()) ??
      FALLBACK_ACCENT_FILL

    void mountLiquidLogo(canvas, {
      imageUrl: BRAND_MARK_DATA_URL,
      color1: onAccent,
      color2: pickHighlight(onAccent, accentFill, onAccent),
      speed: 0.34,
      patternScale: 2,
      refraction: 0.018,
      edge: 0.2,
      patternBlur: 0.008,
      liquid: 0.075,
      onReady: () => {
        if (!cancelled) {
          setReady(true)
        }
      },
    })
      .then((handle) => {
        if (cancelled) {
          handle.destroy()
          return
        }
        handleRef.current = handle
        handle.start()
        // 首屏揭示 1.6s 后停下；指针仍悬停时不要打断
        boostTimer = window.setTimeout(() => {
          if (!hoveredRef.current) {
            handle.stop()
          }
        }, 1600)
      })
      .catch((error: unknown) => {
        console.warn("[brand] 液态方印不可用，保留静态方印", error)
      })

    return () => {
      cancelled = true
      window.clearTimeout(boostTimer)
      const handle = handleRef.current
      handleRef.current = null
      handle?.destroy()
    }
  }, [])

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative grid size-12 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground shadow-(--shadow-accent)",
        className
      )}
      onPointerEnter={() => {
        hoveredRef.current = true
        handleRef.current?.start()
      }}
      onPointerLeave={() => {
        hoveredRef.current = false
        handleRef.current?.stop()
      }}
    >
      <canvas
        ref={canvasRef}
        width={32}
        height={32}
        className={cn(
          "size-8 transition-opacity duration-(--duration-enter) ease-glass",
          ready ? "opacity-100" : "opacity-0"
        )}
      />
      {ready ? null : (
        <BrandMark className="absolute size-[1.375rem]" />
      )}
    </span>
  )
}
