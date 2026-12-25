/**
 * HTML 启动层的液态方印挂载点。
 *
 * 这是 index.html 里的独立模块入口，不依赖 React：DOM 解析后立刻接管
 * `.splash-liquid` 画布。动画启停由 boot.js 维护的状态类驱动：
 *   is-entering / is-idle / is-complete → 播放
 *   is-native（原生窗接管中）/ is-leaving / is-failed → 暂停
 *
 * 颜色从启动层 CSS 变量读取，跟随明暗主题与 caramel / mono / forest 配色。
 */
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

const FALLBACK_ACCENT: Rgb = [236, 98, 56]
const FALLBACK_FOREGROUND: Rgb = [242, 242, 242]
const FALLBACK_BACKGROUND: Rgb = [10, 10, 10]

const splash = document.getElementById("app-splash")
const canvas = splash?.querySelector<HTMLCanvasElement>(".splash-liquid")

if (splash && canvas) {
  void mountSplashLiquid(splash, canvas)
}

async function mountSplashLiquid(
  splashEl: HTMLElement,
  canvasEl: HTMLCanvasElement
): Promise<void> {
  const styles = getComputedStyle(document.documentElement)
  const accent = readColor(styles, "--splash-accent", FALLBACK_ACCENT)
  const accentBright = readColor(styles, "--splash-accent-bright", accent)
  const foreground = readColor(styles, "--splash-fg", FALLBACK_FOREGROUND)
  const background = readColor(styles, "--splash-bg", FALLBACK_BACKGROUND)
  // 第二色是斜纹高光：默认往更亮的纸面 / 文字色混合，强调色本身已很亮时反向
  const color2 = pickHighlight(accent, background, foreground)
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches

  let handle: LiquidLogoHandle
  try {
    handle = await mountLiquidLogo(canvasEl, {
      imageUrl: BRAND_MARK_DATA_URL,
      color1: accentBright,
      color2,
      speed: 0.3,
      patternScale: 2,
      // 方印只有 64px，折射和边缘比默认值略收一点，小尺寸下更清晰
      refraction: 0.018,
      edge: 0.2,
      patternBlur: 0.008,
      liquid: 0.075,
      reducedMotion: reduced,
      onReady: () => splashEl.classList.add("is-liquid-ready"),
    })
  } catch (error) {
    // WebGL2 不可用 / 着色器编译失败：保留 index.html 里的静态方印
    console.warn("[splash] 液态方印不可用，保留静态方印", error)
    return
  }

  let observer: MutationObserver | null = null

  const sync = () => {
    if (!splashEl.isConnected) {
      observer?.disconnect()
      handle.destroy()
      return
    }
    const running =
      splashEl.classList.contains("is-entering") ||
      splashEl.classList.contains("is-idle") ||
      splashEl.classList.contains("is-complete")
    if (running) {
      handle.start()
    } else {
      handle.stop()
    }
  }

  observer = new MutationObserver(sync)
  observer.observe(splashEl, { attributes: true, attributeFilter: ["class"] })
  // 启动层淡出后整个节点会被移除：class 观察不会触发，单独盯 body 的
  // childList，移除时立刻释放 WebGL 资源，避免 rAF 空转。
  const removalObserver = new MutationObserver(() => {
    if (splashEl.isConnected) {
      return
    }
    removalObserver.disconnect()
    observer?.disconnect()
    handle.destroy()
  })
  removalObserver.observe(document.body, { childList: true })
  sync()
}

function readColor(
  styles: CSSStyleDeclaration,
  name: string,
  fallback: Rgb
): Rgb {
  const raw = styles.getPropertyValue(name).trim()
  if (!raw) {
    return fallback
  }
  return parseColor(raw) ?? fallback
}
