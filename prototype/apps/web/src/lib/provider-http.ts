/**
 * 供应商接口的请求出口。
 *
 * 原型阶段浏览器直连供应商，遇到不提供 CORS 头的真实端点（例如魔搭的专属部署域名）时，
 * 响应会被浏览器拦下，前端只能看到 Failed to fetch。开发 / 预览服务器上挂了同源转发
 * 中间件（vite/plugins/provider-relay.ts），本模块负责发现它并把请求交给它转发；
 * 找不到转发入口时（生产静态部署）退回浏览器直连。
 *
 * 未来 Tauri 壳阶段由 Rust 侧承担同一职责，调用方（model-service / chat-service）不变。
 */

/** 与 vite/plugins/provider-relay.ts 中的常量保持一致 */
const RELAY_PATH = "/__sanctum-relay"
const RELAY_TARGET_HEADER = "X-Sanctum-Relay-Target"
const RELAY_ID = "sanctum-provider-relay"

/** 探测结果只取一次；null 表示尚未探测 */
let relayCheck: Promise<boolean> | null = null
/** 探测完成后的结论（未探测时为 false） */
let relaying = false

/** 探测本地是否提供了转发入口（构建产物里没有该中间件） */
export function relayAvailable(): Promise<boolean> {
  relayCheck ??= (async () => {
    try {
      const response = await fetch(RELAY_PATH, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(3000),
      })
      // 静态服务器的 SPA 兜底也会返回 200，因此以响应体中的标识为准
      relaying = response.ok && (await response.text()).includes(RELAY_ID)
    } catch {
      relaying = false
    }
    return relaying
  })()
  return relayCheck
}

/**
 * 发起一次供应商请求：优先交给本地转发，否则浏览器直连。
 * 目标地址通过请求头传给转发中间件，其余（方法 / 头 / 请求体 / 取消信号）原样传递。
 */
export async function providerFetch(
  url: string,
  init?: RequestInit
): Promise<Response> {
  if (await relayAvailable()) {
    const headers = new Headers(init?.headers)
    headers.set(RELAY_TARGET_HEADER, url)
    return fetch(RELAY_PATH, { ...init, headers })
  }
  return fetch(url, init)
}

/**
 * 网络层失败的统一说明：已经走本地转发时不再提 CORS，
 * 否则指出浏览器直连可能被跨域策略拦截。
 */
export function networkFailureMessage(baseUrl: string): string {
  return relaying
    ? `无法连接到 ${baseUrl} —— 本地转发也未能送达，请检查端点地址与网络可达性`
    : `无法连接到 ${baseUrl} —— 网络不可达，或服务不允许浏览器直连（CORS）`
}
