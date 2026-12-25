/** 液态方印用到的颜色工具：CSS 颜色解析与 sRGB 混合。 */

export type Rgb = readonly [number, number, number]

let probe: CanvasRenderingContext2D | null | undefined

/**
 * 把浏览器能识别的 CSS 颜色（#rgb / #rrggbb / rgb() / 命名色）解析为
 * 0–255 的 RGB。CSS 变量需要调用方先用 getComputedStyle 取成具体值。
 */
export function parseColor(value: string): Rgb | null {
  if (probe === undefined) {
    probe = document.createElement("canvas").getContext("2d")
  }
  if (!probe) {
    return null
  }
  probe.fillStyle = "#000000"
  probe.fillStyle = value
  const normalized = probe.fillStyle
  if (normalized.startsWith("#")) {
    const hex = normalized.slice(1)
    if (hex.length === 6) {
      return [
        Number.parseInt(hex.slice(0, 2), 16),
        Number.parseInt(hex.slice(2, 4), 16),
        Number.parseInt(hex.slice(4, 6), 16),
      ]
    }
    if (hex.length === 3) {
      return [
        Number.parseInt(hex[0] + hex[0], 16),
        Number.parseInt(hex[1] + hex[1], 16),
        Number.parseInt(hex[2] + hex[2], 16),
      ]
    }
    return null
  }
  const match = normalized.match(/rgba?\(([^)]+)\)/)
  if (!match) {
    return null
  }
  const parts = match[1].split(/[,/\s]+/).filter(Boolean)
  if (parts.length < 3) {
    return null
  }
  return [
    Number.parseFloat(parts[0]),
    Number.parseFloat(parts[1]),
    Number.parseFloat(parts[2]),
  ]
}

/** sRGB 空间线性混合：t=0 取 a，t=1 取 b。 */
export function mixColor(a: Rgb, b: Rgb, t: number): Rgb {
  const k = Math.min(1, Math.max(0, t))
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ]
}

/** 0–255 的 RGB → WebGL uniform3f 需要的 0–1 归一化分量。 */
export function toUniformColor(color: Rgb): [number, number, number] {
  return [color[0] / 255, color[1] / 255, color[2] / 255]
}

/** 感知亮度（0–255），用于挑高光方向。 */
export function luminance(color: Rgb): number {
  return 0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2]
}

/**
 * 液态方印的第二色（斜纹高光）。
 *
 * 默认往「更亮的纸面 / 文字色」混合，得到玻璃高光；强调色本身已经接近
 * 白色（mono 暗色）时反向压向背景，避免高光和基色糊成一片。
 */
export function pickHighlight(
  accent: Rgb,
  background: Rgb,
  foreground: Rgb
): Rgb {
  const target =
    luminance(accent) > 180
      ? background
      : luminance(background) >= luminance(foreground)
        ? background
        : foreground
  return mixColor(accent, target, 0.4)
}
