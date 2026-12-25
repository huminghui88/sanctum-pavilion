import * as React from "react"

import { uiPrefsSave } from "@/lib/tauri"

type Theme = "dark" | "light" | "system"
type ResolvedTheme = "dark" | "light"

/** 个性化配色方案 */
export type Palette = "caramel" | "mono" | "forest"
const PALETTE_VALUES: Palette[] = ["caramel", "mono", "forest"]
const PALETTE_KEY = "fangcun-palette"

/** 界面缩放档位 */
export type UiScale = 0.5 | 0.75 | 1 | 1.25 | 1.5
const UI_SCALE_VALUES: UiScale[] = [0.5, 0.75, 1, 1.25, 1.5]
const UI_SCALE_KEY = "fangcun-scale"

function isUiScale(value: number): value is UiScale {
  return (UI_SCALE_VALUES as number[]).includes(value)
}

export type { Theme }

function isPalette(value: string | null): value is Palette {
  return value !== null && PALETTE_VALUES.includes(value as Palette)
}

type ThemeProviderProps = {
  children: React.ReactNode
  defaultTheme?: Theme
  storageKey?: string
}

type ThemeProviderState = {
  theme: Theme
  resolvedTheme: ResolvedTheme
  setTheme: (theme: Theme) => void
  /** 个性化配色 */
  palette: Palette
  setPalette: (palette: Palette) => void
  /** 界面缩放（作用于 html 的 CSS zoom，影响全局布局与视口单位） */
  uiScale: UiScale
  setUiScale: (scale: UiScale) => void
}

const COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)"
const THEME_VALUES: Theme[] = ["dark", "light", "system"]

const ThemeProviderContext = React.createContext<
  ThemeProviderState | undefined
>(undefined)

function isTheme(value: string | null): value is Theme {
  if (value === null) {
    return false
  }

  return THEME_VALUES.includes(value as Theme)
}

function getSystemTheme(): ResolvedTheme {
  if (window.matchMedia(COLOR_SCHEME_QUERY).matches) {
    return "dark"
  }

  return "light"
}

function resolveTheme(theme: Theme): ResolvedTheme {
  return theme === "system" ? getSystemTheme() : theme
}

/** 主题切换瞬间禁用过渡，避免全页闪烁 */
function disableTransitionsTemporarily() {
  const style = document.createElement("style")
  style.appendChild(
    document.createTextNode(
      "*,*::before,*::after{-webkit-transition:none!important;transition:none!important;animation:none!important}"
    )
  )
  document.head.appendChild(style)

  return () => {
    window.getComputedStyle(document.body)
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        style.remove()
      })
    })
  }
}

export function ThemeProvider({
  children,
  // 桌面工作台默认碳素暗黑（见 docs/design/design-language.md）
  defaultTheme = "dark",
  storageKey = "fangcun-theme",
}: ThemeProviderProps) {
  const [theme, setThemeState] = React.useState<Theme>(() => {
    const storedTheme = localStorage.getItem(storageKey)
    if (isTheme(storedTheme)) {
      return storedTheme
    }

    return defaultTheme
  })

  const resolvedTheme = resolveTheme(theme)

  const setTheme = React.useCallback(
    (nextTheme: Theme) => {
      localStorage.setItem(storageKey, nextTheme)
      setThemeState(nextTheme)
    },
    [storageKey]
  )

  const [palette, setPaletteState] = React.useState<Palette>(() => {
    const stored = localStorage.getItem(PALETTE_KEY)
    return isPalette(stored) ? stored : "caramel"
  })

  const setPalette = React.useCallback((next: Palette) => {
    localStorage.setItem(PALETTE_KEY, next)
    setPaletteState(next)
  }, [])

  const [uiScale, setUiScaleState] = React.useState<UiScale>(() => {
    const stored = Number(localStorage.getItem(UI_SCALE_KEY))
    return isUiScale(stored) ? stored : 1
  })

  const setUiScale = React.useCallback((scale: UiScale) => {
    setUiScaleState(scale)
    localStorage.setItem(UI_SCALE_KEY, String(scale))
  }, [])

  // 缩放以根 font-size 实现（rem 基准缩放，浏览器无障碍缩放的标准做法）：
  // Tailwind 间距/尺寸与项目内 rem 任意值随比例缩放；避免 CSS zoom 与
  // Radix/floating-ui 定位测量的坐标系错乱（zoom 下 gBCR 与视口尺寸不同空间）
  React.useEffect(() => {
    document.documentElement.style.fontSize = `${16 * uiScale}px`
  }, [uiScale])

  React.useEffect(() => {
    const root = document.documentElement
    const next = resolveTheme(theme)
    // 启动层还在时不要注入 animation:none：那会取消并重播启动层的 CSS 动画
    // （B-27 实机表现为方印刚画到一半就从头再来）。首帧主题已由 boot.js 预置，
    // 这里的 class 切换本身没有可见过渡；等启动层移除后再恢复全局过渡冻结。
    const splashVisible = document.getElementById("app-splash") !== null
    const restoreTransitions = splashVisible
      ? null
      : disableTransitionsTemporarily()

    root.dataset.palette = palette
    root.classList.remove("light", "dark")
    root.classList.add(next)

    // 切换动作到此完成，立即恢复过渡 / 动画：早期实现只在非 system 分支恢复，
    // 「跟随系统」主题下 `animation:none!important` 会一直挂着，连启动层动画
    // 与 animate-pulse 等全局动画都被冻住。
    restoreTransitions?.()

    // 下次进程启动时原生启动窗 / 主窗口底色要用它（localStorage 早于 WebView 读不到）
    void uiPrefsSave(theme, palette).catch(() => undefined)

    if (theme !== "system") {
      return undefined
    }

    const mediaQuery = window.matchMedia(COLOR_SCHEME_QUERY)
    const handleChange = () => {
      // 跟随系统切换时同样临时禁用过渡，避免整页颜色过渡闪烁
      const restoreOnChange =
        document.getElementById("app-splash") === null
          ? disableTransitionsTemporarily()
          : null
      root.classList.remove("light", "dark")
      root.classList.add(getSystemTheme())
      restoreOnChange?.()
    }

    mediaQuery.addEventListener("change", handleChange)

    return () => {
      mediaQuery.removeEventListener("change", handleChange)
    }
  }, [theme, palette])

  React.useEffect(() => {
    const handleStorageChange = (event: StorageEvent) => {
      if (event.storageArea !== localStorage || event.key !== PALETTE_KEY) {
        return
      }
      if (isPalette(event.newValue)) {
        setPaletteState(event.newValue)
      }
    }
    window.addEventListener("storage", handleStorageChange)
    return () => window.removeEventListener("storage", handleStorageChange)
  }, [])

  React.useEffect(() => {
    const handleStorageChange = (event: StorageEvent) => {
      if (event.storageArea !== localStorage) {
        return
      }

      if (event.key !== storageKey) {
        return
      }

      if (isTheme(event.newValue)) {
        setThemeState(event.newValue)
        return
      }

      setThemeState(defaultTheme)
    }

    window.addEventListener("storage", handleStorageChange)

    return () => {
      window.removeEventListener("storage", handleStorageChange)
    }
  }, [defaultTheme, storageKey])

  const value = React.useMemo(
    () => ({
      theme,
      resolvedTheme,
      setTheme,
      palette,
      setPalette,
      uiScale,
      setUiScale,
    }),
    [theme, resolvedTheme, setTheme, palette, setPalette, uiScale, setUiScale]
  )

  return (
    <ThemeProviderContext.Provider value={value}>
      {children}
    </ThemeProviderContext.Provider>
  )
}

export const useTheme = () => {
  const context = React.useContext(ThemeProviderContext)

  if (context === undefined) {
    throw new Error("useTheme must be used within a ThemeProvider")
  }

  return context
}
