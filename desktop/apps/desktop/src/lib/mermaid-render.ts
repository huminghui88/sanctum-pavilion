/**
 * Mermaid 渲染的进程级基础设施。
 *
 * mermaid 内部按传入的 id 做全局 DOM 操作：
 * - render 前 `removeExistingElements(document, id, …)` 会删除文档中同 id 的
 *   已存在元素，返回的 SVG 根节点也带同一个 id；
 * - 多个渲染器用 `selectSvgElement(id)`（等价于 `body.select("#id")`）取文档里
 *   第一个同 id 的 SVG。
 *
 * 因此 id 必须在整个页面生命周期内唯一：同一批历史消息一次挂载多张图时，
 * 若各块都生成 `mermaid-<同一毫秒>-<各自从 1 开始的序号>`，后渲染的图会删掉
 * 或画进前一张图，表现为「只剩最后一张 / 空白块 / 语法不可渲染」。
 */

let renderSeq = 0

/** 生成一次性的 Mermaid 渲染 id（模块级自增，跨组件 / 聊天与侧边栏都唯一） */
export function nextMermaidRenderId(now = Date.now()): string {
  renderSeq += 1
  return `mermaid-${now.toString(36)}-${renderSeq.toString(36)}`
}

type MermaidModule = typeof import("mermaid")

let mermaidModule: Promise<MermaidModule> | null = null

/** 按需加载 mermaid；失败时清空缓存，让下一次（重试）重新发起 import */
export function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidModule) {
    mermaidModule = import("mermaid").catch((error: unknown) => {
      mermaidModule = null
      throw error
    })
  }
  return mermaidModule
}

/**
 * 串行执行 mermaid 的 initialize + render。
 *
 * mermaid 的配置是全局状态：同批挂载多张图时，若某张图在另一张图 render
 * 途中调用 initialize，后者会拿到被替换的配置。队列保证每个 block 的
 * 「初始化 → 渲染」原子执行；前一个任务失败不会阻断后续任务。
 */
let renderChain: Promise<unknown> = Promise.resolve()

export function enqueueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
  const run = renderChain.then(
    () => task(),
    () => task()
  )
  // 队列自身必须始终 resolve：失败由调用方通过 run 处理，不能卡住后面的图
  renderChain = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/** 仅测试用：重置模块级计数 / 加载缓存 / 队列 */
export function resetMermaidRenderStateForTests(): void {
  renderSeq = 0
  mermaidModule = null
  renderChain = Promise.resolve()
}
