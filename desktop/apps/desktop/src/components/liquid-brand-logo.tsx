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

/** 常驻流动速度：慢到不抢注意力，只作为品牌印记的呼吸 */
const IDLE_SPEED = 0.2
/** 悬停加速：约为常驻的 2.75 倍，指针离开后回落 */
const HOVER_SPEED = 0.55

/**
 * 关于页的「液态方印」：朱砂方底 + 液态方火。
 *
 * 常驻缓慢流动（唯一常驻装饰动效，见设计语言 §1）；指针悬停时加速，
 * 离开后回到常驻速度。减少动态效果时始终只渲染静态帧。
 */
export function LiquidBrandLogo({ className }: { className?: string }) {
  const canvasRef = React.useRef<HTMLCanvasElement>(null)
  const handleRef = React.useRef<LiquidLogoHandle | null>(null)
  const [ready, setReady] = React.useState(false)

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) {
      return
    }
    let cancelled = false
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
      speed: IDLE_SPEED,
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
        // 常驻流动：窗口切到后台时引擎会自行暂停，回到前台继续
        handle.start()
      })
      .catch((error: unknown) => {
        console.warn("[brand] 液态方印不可用，保留静态方印", error)
      })

    return () => {
      cancelled = true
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
      onPointerEnter={() => handleRef.current?.setSpeed(HOVER_SPEED)}
      onPointerLeave={() => handleRef.current?.setSpeed(IDLE_SPEED)}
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
