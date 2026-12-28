import { parseColor, toUniformColor, type Rgb } from "./color"
import { loadDistanceField } from "./distance-field"
import { LIQUID_LOGO_FRAGMENT, LIQUID_LOGO_VERTEX } from "./shader"

export type LiquidLogoOptions = {
  /** logo 图片地址；透明底 SVG/PNG，或不透明图（纯白视为背景） */
  imageUrl: string
  /** 斜纹基色，默认近白 */
  color1?: string | Rgb
  /** 斜纹对比色，默认近黑 */
  color2?: string | Rgb
  /** 动画速度，默认 0.3 */
  speed?: number
  /** 条纹周期，默认 2 */
  patternScale?: number
  /** 折射强度，默认 0.015 */
  refraction?: number
  /** 边缘衰减，默认 0.4 */
  edge?: number
  /** 条纹模糊，默认 0.005 */
  patternBlur?: number
  /** 液态扰动，默认 0.07 */
  liquid?: number
  /** 距离场贴图边长，默认 192 */
  fieldSize?: number
  /** 设备像素比上限，默认 2（小尺寸 logo 不必吃满 3×/4×） */
  maxDpr?: number
  /** 未指定时读取 prefers-reduced-motion */
  reducedMotion?: boolean
  onReady?: () => void
}

export type LiquidLogoHandle = {
  start: () => void
  stop: () => void
  /** 立即按当前时间绘制一帧（暂停状态也有效） */
  render: () => void
  /** 运行中调整流动速度（悬停加速等），下一帧生效 */
  setSpeed: (next: number) => void
  resize: () => void
  destroy: () => void
}

type Uniforms = {
  image: WebGLUniformLocation | null
  time: WebGLUniformLocation | null
  ratio: WebGLUniformLocation | null
  imgRatio: WebGLUniformLocation | null
  patternScale: WebGLUniformLocation | null
  refraction: WebGLUniformLocation | null
  edge: WebGLUniformLocation | null
  patternBlur: WebGLUniformLocation | null
  liquid: WebGLUniformLocation | null
  color1: WebGLUniformLocation | null
  color2: WebGLUniformLocation | null
}

const DEFAULT_COLOR1: Rgb = [242, 242, 242]
const DEFAULT_COLOR2: Rgb = [10, 10, 10]
/** 设备像素比上限内，画布最大边长；防止意外的大尺寸容器吃满显存 */
const MAX_CANVAS_SIDE = 1024

export async function mountLiquidLogo(
  canvas: HTMLCanvasElement,
  options: LiquidLogoOptions
): Promise<LiquidLogoHandle> {
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: false,
  })
  if (!gl) {
    throw new Error("液态方印：当前环境不支持 WebGL2")
  }

  const field = await loadDistanceField(options.imageUrl, options.fieldSize)
  const reduced =
    options.reducedMotion ??
    window.matchMedia("(prefers-reduced-motion: reduce)").matches

  const vertex = compileShader(gl, gl.VERTEX_SHADER, LIQUID_LOGO_VERTEX)
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, LIQUID_LOGO_FRAGMENT)
  const program = gl.createProgram()
  if (!program) {
    gl.deleteShader(vertex)
    gl.deleteShader(fragment)
    throw new Error("液态方印：无法创建着色器程序")
  }
  gl.attachShader(program, vertex)
  gl.attachShader(program, fragment)
  gl.linkProgram(program)
  gl.deleteShader(vertex)
  gl.deleteShader(fragment)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(`液态方印：着色器链接失败${log ? `：${log}` : ""}`)
  }

  const uniforms: Uniforms = {
    image: gl.getUniformLocation(program, "u_image_texture"),
    time: gl.getUniformLocation(program, "u_time"),
    ratio: gl.getUniformLocation(program, "u_ratio"),
    imgRatio: gl.getUniformLocation(program, "u_img_ratio"),
    patternScale: gl.getUniformLocation(program, "u_patternScale"),
    refraction: gl.getUniformLocation(program, "u_refraction"),
    edge: gl.getUniformLocation(program, "u_edge"),
    patternBlur: gl.getUniformLocation(program, "u_patternBlur"),
    liquid: gl.getUniformLocation(program, "u_liquid"),
    color1: gl.getUniformLocation(program, "u_color1"),
    color2: gl.getUniformLocation(program, "u_color2"),
  }

  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW
  )
  gl.useProgram(program)
  const position = gl.getAttribLocation(program, "a_position")
  gl.enableVertexAttribArray(position)
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0)

  const texture = gl.createTexture()
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    field.width,
    field.height,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    field.data
  )
  gl.uniform1i(uniforms.image, 0)

  gl.disable(gl.DEPTH_TEST)
  gl.enable(gl.BLEND)
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)

  const color1 = toUniformColor(
    resolveColor(options.color1, DEFAULT_COLOR1)
  )
  const color2 = toUniformColor(
    resolveColor(options.color2, DEFAULT_COLOR2)
  )
  gl.uniform3f(uniforms.color1, color1[0], color1[1], color1[2])
  gl.uniform3f(uniforms.color2, color2[0], color2[1], color2[2])
  gl.uniform1f(uniforms.patternScale, options.patternScale ?? 2)
  gl.uniform1f(uniforms.refraction, options.refraction ?? 0.015)
  gl.uniform1f(uniforms.edge, options.edge ?? 0.4)
  gl.uniform1f(uniforms.patternBlur, options.patternBlur ?? 0.005)
  gl.uniform1f(uniforms.liquid, options.liquid ?? 0.07)
  gl.uniform1f(uniforms.time, 0)
  gl.uniform1f(uniforms.imgRatio, field.width / Math.max(1, field.height))

  let speed = options.speed ?? 0.3
  const maxDpr = options.maxDpr ?? 2
  let totalTime = 0
  let lastFrame = 0
  let raf = 0
  let looping = false
  let wanted = false
  let destroyed = false
  let ready = false

  const draw = () => {
    if (destroyed) {
      return
    }
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    if (!ready) {
      ready = true
      options.onReady?.()
    }
  }

  const resize = () => {
    if (destroyed) {
      return
    }
    const rect = canvas.getBoundingClientRect()
    // 用布局尺寸而不是 getBoundingClientRect：入场时 canvas 带 scale(0.97)
    // 过渡，rect 会量到缩放后的值，导致缓冲区比 CSS 尺寸小一圈。
    const cssWidth = canvas.clientWidth || rect.width || 64
    const cssHeight = canvas.clientHeight || rect.height || 64
    const dpr = Math.min(window.devicePixelRatio || 1, maxDpr)
    const width = Math.min(
      MAX_CANVAS_SIDE,
      Math.max(1, Math.round(cssWidth * dpr))
    )
    const height = Math.min(
      MAX_CANVAS_SIDE,
      Math.max(1, Math.round(cssHeight * dpr))
    )
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    gl.viewport(0, 0, width, height)
    gl.uniform1f(uniforms.ratio, width / Math.max(1, height))
    draw()
  }

  const tick = (now: number) => {
    if (!looping) {
      return
    }
    if (lastFrame === 0) {
      lastFrame = now
    }
    // 窗口被遮挡 / 切回前台时 rAF 间隔可能很大：限制单帧步长，
    // 避免条纹瞬移
    const delta = Math.min(Math.max(0, now - lastFrame), 64)
    lastFrame = now
    totalTime += delta * speed
    gl.uniform1f(uniforms.time, totalTime)
    draw()
    raf = requestAnimationFrame(tick)
  }

  const ensureLoop = () => {
    if (looping || reduced || destroyed || document.hidden) {
      return
    }
    looping = true
    lastFrame = 0
    raf = requestAnimationFrame(tick)
  }

  const pauseLoop = () => {
    looping = false
    if (raf) {
      cancelAnimationFrame(raf)
      raf = 0
    }
  }

  const start = () => {
    if (destroyed) {
      return
    }
    wanted = true
    if (reduced) {
      draw()
      return
    }
    ensureLoop()
  }

  const stop = () => {
    wanted = false
    pauseLoop()
  }

  const onVisibility = () => {
    if (document.hidden) {
      pauseLoop()
    } else if (wanted) {
      ensureLoop()
    }
  }
  document.addEventListener("visibilitychange", onVisibility)

  let observer: ResizeObserver | null = null
  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver(() => resize())
    observer.observe(canvas)
  } else {
    window.addEventListener("resize", resize)
  }

  // 首帧：先画一帧静止画面，避免 canvas 在动画开始前是空白的
  resize()

  return {
    start,
    stop,
    render: draw,
    setSpeed: (next: number) => {
      if (Number.isFinite(next) && next > 0) {
        speed = next
      }
    },
    resize,
    destroy: () => {
      if (destroyed) {
        return
      }
      destroyed = true
      wanted = false
      pauseLoop()
      document.removeEventListener("visibilitychange", onVisibility)
      if (observer) {
        observer.disconnect()
      } else {
        window.removeEventListener("resize", resize)
      }
      gl.deleteTexture(texture)
      gl.deleteBuffer(buffer)
      gl.deleteProgram(program)
    },
  }
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string
): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) {
    throw new Error("液态方印：无法创建着色器")
  }
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader)
    gl.deleteShader(shader)
    throw new Error(`液态方印：着色器编译失败${log ? `：${log}` : ""}`)
  }
  return shader
}

function resolveColor(value: string | Rgb | undefined, fallback: Rgb): Rgb {
  if (value === undefined) {
    return fallback
  }
  if (typeof value !== "string") {
    return value
  }
  return parseColor(value) ?? fallback
}
