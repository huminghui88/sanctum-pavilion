/**
 * 液态方印的贴图预处理。
 *
 * 着色器把纹理的 R 通道当作「反距离场」使用：
 *   背景 / logo 外缘 = 255（edge≈1，透明）
 *   logo 内部越深越黑（edge≈0，越不透明）
 *
 * Inspira UI 的原版用 300 次 Jacobi 迭代解泊松方程，1000px 画布要跑
 * 数亿次运算。这里改成精确欧氏距离变换（Felzenszwalb & Huttenlocher，
 * O(N)），再按固定半径归一化：
 *   gray = 255 * clamp(1 - d / R, 0, 1)
 * R 取画布边长的 3.2%。这样粗细不同的部件（方框描边与星芒）都能得到
 * 正确的边缘衰减，不会出现「细线被最粗部件的最大距离归一化后整体透明」
 * 的问题；同时也把预处理从几十毫秒降到几毫秒。
 */

export type DistanceField = {
  width: number
  height: number
  /** RGBA，白底 + 灰度 logo；alpha 恒为 255 */
  data: Uint8ClampedArray
}

const CACHE = new Map<string, Promise<DistanceField>>()

/** 默认贴图边长。64px 的启动层方印在 2× DPR 下也只需要 128px。 */
export const DEFAULT_FIELD_SIZE = 192

export function loadDistanceField(
  source: string,
  size = DEFAULT_FIELD_SIZE
): Promise<DistanceField> {
  const key = `${size}:${source}`
  const cached = CACHE.get(key)
  if (cached) {
    return cached
  }
  const pending = buildDistanceField(source, size)
  CACHE.set(key, pending)
  // 失败不缓存，下次挂载可以重试
  pending.catch(() => CACHE.delete(key))
  return pending
}

async function buildDistanceField(
  source: string,
  size: number
): Promise<DistanceField> {
  const image = await loadImage(source)
  const canvas = document.createElement("canvas")
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) {
    throw new Error("液态方印：无法创建 2D 画布")
  }
  ctx.clearRect(0, 0, size, size)
  // contain：任意比例的 logo 都完整落在画布内，并保留一点边距
  const inset = size * 0.02
  const scale = Math.min(
    (size - inset * 2) / Math.max(1, image.naturalWidth),
    (size - inset * 2) / Math.max(1, image.naturalHeight)
  )
  const width = Math.max(1, image.naturalWidth * scale)
  const height = Math.max(1, image.naturalHeight * scale)
  ctx.drawImage(image, (size - width) / 2, (size - height) / 2, width, height)

  const pixels = ctx.getImageData(0, 0, size, size).data
  const mask = buildMask(pixels, size)
  if (!mask.some((value) => value === 1)) {
    throw new Error("液态方印：logo 遮罩为空")
  }

  const distance = distanceToBackground(mask, size)
  // 3.2% → 4%：方框描边只有 1.7/24 画布宽，半径太小时细线中心也会落进
  // 半透明带（32px 的关于页方印会只剩星芒）。4% 让细线中心保持实心。
  const radius = Math.max(1.5, size * 0.04)
  const out = new Uint8ClampedArray(size * size * 4)
  for (let i = 0; i < size * size; i++) {
    const px = i * 4
    out[px] = 255
    out[px + 1] = 255
    out[px + 2] = 255
    out[px + 3] = 255
    if (mask[i] === 1) {
      const gray = Math.round(255 * Math.max(0, 1 - distance[i] / radius))
      out[px] = gray
      out[px + 1] = gray
      out[px + 2] = gray
    }
  }

  return { width: size, height: size, data: out }
}

function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.decoding = "async"
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error("液态方印：logo 加载失败"))
    image.src = source
  })
}

/**
 * 生成二值遮罩。透明底（SVG / PNG）用 alpha；不透明图按原版规则把纯白
 * 当作背景。描边图与实底图都支持。
 */
function buildMask(pixels: Uint8ClampedArray, size: number): Uint8Array {
  const total = size * size
  const mask = new Uint8Array(total)
  let hasTransparency = false
  for (let i = 0; i < total; i++) {
    if (pixels[i * 4 + 3] < 250) {
      hasTransparency = true
      break
    }
  }
  for (let i = 0; i < total; i++) {
    const px = i * 4
    const r = pixels[px]
    const g = pixels[px + 1]
    const b = pixels[px + 2]
    const a = pixels[px + 3]
    mask[i] = hasTransparency
      ? a > 96
        ? 1
        : 0
      : r < 248 || g < 248 || b < 248
        ? 1
        : 0
  }
  return mask
}

/**
 * 每个前景像素到最近背景像素的欧氏距离（像素）。背景像素为 0。
 * 精确距离变换：先按列、再按行做一维抛物线下包络。
 */
function distanceToBackground(mask: Uint8Array, size: number): Float32Array {
  const INF = 1e20
  const grid = new Float64Array(size * size)
  for (let i = 0; i < size * size; i++) {
    grid[i] = mask[i] === 1 ? INF : 0
  }

  const f = new Float64Array(size)
  const d = new Float64Array(size)
  const v = new Int32Array(size)
  const z = new Float64Array(size + 1)

  // 列方向
  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) {
      f[y] = grid[y * size + x]
    }
    distanceTransform1d(f, size, d, v, z)
    for (let y = 0; y < size; y++) {
      grid[y * size + x] = d[y]
    }
  }

  // 行方向
  for (let y = 0; y < size; y++) {
    const row = y * size
    for (let x = 0; x < size; x++) {
      f[x] = grid[row + x]
    }
    distanceTransform1d(f, size, d, v, z)
    for (let x = 0; x < size; x++) {
      grid[row + x] = d[x]
    }
  }

  const result = new Float32Array(size * size)
  for (let i = 0; i < size * size; i++) {
    result[i] = Math.sqrt(grid[i])
  }
  return result
}

/** Felzenszwalb & Huttenlocher 一维平方距离变换 */
function distanceTransform1d(
  f: Float64Array,
  n: number,
  d: Float64Array,
  v: Int32Array,
  z: Float64Array
): void {
  let k = 0
  v[0] = 0
  z[0] = -Infinity
  z[1] = Infinity

  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
    while (s <= z[k]) {
      k--
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
    }
    k++
    v[k] = q
    z[k] = s
    z[k + 1] = Infinity
  }

  k = 0
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) {
      k++
    }
    const delta = q - v[k]
    d[q] = delta * delta + f[v[k]]
  }
}
