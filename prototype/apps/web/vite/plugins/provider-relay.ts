import type { IncomingMessage, ServerResponse } from "node:http"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { Plugin } from "vite"

/**
 * 供应商接口转发中间件（原型阶段）。
 *
 * 原型是浏览器直连模型供应商，但不少真实端点（例如魔搭的专属部署域名）不返回
 * Access-Control-Allow-Origin，浏览器会把响应拦下，前端表现为「同步模型 / 测试连接 /
 * 会话请求」全部失败。这里在本地开发服务器上加一个同源转发入口：前端把目标地址放在
 * X-Sanctum-Relay-Target 请求头里交给本地服务器，由 Node 侧发出真实请求并把响应原样
 * 流回浏览器，因此不受浏览器同源策略限制。
 *
 * 这一层正是未来 Tauri 壳里 Rust 侧 HTTP 转发所占据的位置：前端只改 providerFetch 的
 * 实现，业务代码与函数签名不变。
 *
 * 只代理 http/https 端点；请求体与响应体都不落盘、不打印（其中含用户的 API Key）。
 */

/** 转发入口路径（同源，前端直接请求这个路径） */
export const RELAY_PATH = "/__sanctum-relay"

/** 目标端点所在的请求头 */
export const RELAY_TARGET_HEADER = "x-sanctum-relay-target"

/** 响应头与响应体中的标识，前端据此判断转发入口是否可用（构建产物里没有本中间件） */
export const RELAY_ID = "sanctum-provider-relay"

/** 逐跳（hop-by-hop）响应头不能透传给浏览器 */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  // Node 已解压，长度与编码需由本地重新决定
  "content-encoding",
  "content-length",
])

/** 请求方向需要去掉的头：由 Node 重新计算 */
const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "accept-encoding",
  RELAY_TARGET_HEADER,
])

/** 请求体上限：会话请求体远小于此，超出视为异常请求拒绝 */
const MAX_BODY_BYTES = 16 * 1024 * 1024

/** 上游请求超时：与前端 10 秒探活同量级，另留出生成时间 */
const UPSTREAM_TIMEOUT_MS = 120_000

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader("content-type", "application/json; charset=utf-8")
  res.setHeader("cache-control", "no-store")
  res.setHeader("x-sanctum-relay", RELAY_ID)
  res.end(body)
}

/** 读取请求体（无请求体时返回 undefined） */
async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "DELETE") {
    return undefined
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) {
      throw new Error(`请求体超过 ${MAX_BODY_BYTES} 字节上限`)
    }
    chunks.push(chunk as Buffer)
  }
  return size > 0 ? Buffer.concat(chunks) : undefined
}

/** 从 undici 的 fetch 失败中提取可读原因（带网络错误码） */
function upstreamReason(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause
  const code = cause?.code ?? (error as { code?: string })?.code
  const detail = cause?.message ?? (error instanceof Error ? error.message : String(error))
  return code ? `${code}${detail && detail !== code ? `（${detail}）` : ""}` : detail
}

async function handleRelay(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // 可用性探测：GET 且未带目标头
  if (req.method === "GET" && !req.headers[RELAY_TARGET_HEADER]) {
    sendJson(res, 200, { relay: RELAY_ID, ok: true })
    return
  }

  const target = req.headers[RELAY_TARGET_HEADER]
  const raw = Array.isArray(target) ? target[0] : target
  if (!raw) {
    sendJson(res, 400, { error: "缺少 X-Sanctum-Relay-Target 请求头" })
    return
  }

  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    sendJson(res, 400, { error: `无效的目标地址：${raw}` })
    return
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    sendJson(res, 400, { error: `不支持的目标协议：${parsed.protocol}` })
    return
  }

  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) {
      continue
    }
    if (typeof value === "string") {
      headers[name] = value
    } else if (Array.isArray(value)) {
      headers[name] = value.join(", ")
    }
  }

  let body: Buffer | undefined
  try {
    body = await readBody(req)
  } catch (error) {
    sendJson(res, 413, { error: error instanceof Error ? error.message : "请求体过大" })
    return
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
  // 浏览器侧断开（停止生成 / 关闭弹窗）时同步断开上游
  const onClientClose = () => {
    if (!res.writableEnded) {
      controller.abort()
    }
  }
  req.on("aborted", () => controller.abort())
  res.on("close", onClientClose)

  try {
    const upstream = await fetch(parsed.href, {
      method: req.method ?? "GET",
      headers,
      body,
      signal: controller.signal,
    })

    res.statusCode = upstream.status
    res.statusMessage = upstream.statusText
    upstream.headers.forEach((value, name) => {
      if (!HOP_BY_HOP.has(name.toLowerCase())) {
        res.setHeader(name, value)
      }
    })
    res.setHeader("cache-control", "no-store")
    res.setHeader("x-sanctum-relay", RELAY_ID)

    if (!upstream.body || req.method === "HEAD") {
      res.end()
      return
    }
    // 原样流回，SSE 分片不被缓冲
    await pipeline(Readable.fromWeb(upstream.body as never), res)
  } catch (error) {
    const aborted = controller.signal.aborted
    if (res.headersSent || res.writableEnded) {
      res.destroy()
      return
    }
    sendJson(res, aborted ? 504 : 502, {
      error: aborted
        ? `上游请求超时（${UPSTREAM_TIMEOUT_MS / 1000} 秒）：${parsed.host}`
        : `无法连接到 ${parsed.host}：${upstreamReason(error)}`,
    })
  } finally {
    clearTimeout(timeout)
    res.off("close", onClientClose)
  }
}

export function providerRelay(): Plugin {
  const middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    // 不依赖 connect 剥前缀后的 req.url（会被剥成 /），取原始 URL 自行比对
    // （connect 会挂载 originalUrl，但其类型声明未包含该字段）
    const raw =
      (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? ""
    if (raw.split("?")[0] !== RELAY_PATH) {
      next()
      return
    }
    handleRelay(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "转发处理异常" })
      }
    })
  }
  return {
    name: "sanctum-provider-relay",
    configureServer(server) {
      server.middlewares.use(middleware)
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware)
    },
  }
}
