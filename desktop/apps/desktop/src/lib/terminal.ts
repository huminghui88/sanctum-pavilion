/** 终端面板（A-07）前端纯函数：尺寸钳制 / PTY 数据解码 / 状态文案。 */

export type TerminalSize = { cols: number; rows: number }

export const TERMINAL_MIN_COLS = 2
export const TERMINAL_MAX_COLS = 1000
export const TERMINAL_MIN_ROWS = 1
export const TERMINAL_MAX_ROWS = 1000

/** 与后端 `terminal.rs::clamp_terminal_size` 同口径：0 / NaN 也落到最小值 */
export function clampTerminalSize(cols: number, rows: number): TerminalSize {
  const safeCols = Number.isFinite(cols) ? Math.floor(cols) : TERMINAL_MIN_COLS
  const safeRows = Number.isFinite(rows) ? Math.floor(rows) : TERMINAL_MIN_ROWS
  return {
    cols: Math.min(TERMINAL_MAX_COLS, Math.max(TERMINAL_MIN_COLS, safeCols)),
    rows: Math.min(TERMINAL_MAX_ROWS, Math.max(TERMINAL_MIN_ROWS, safeRows)),
  }
}

/** PTY 输出是 base64 原始字节：交给 xterm 按流解码（跨 chunk UTF-8 安全） */
export function decodeTerminalData(data: string): Uint8Array {
  if (!data) {
    return new Uint8Array(0)
  }
  try {
    const binary = atob(data)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes
  } catch {
    // 非法 base64 不打断终端：丢掉这一块，后续输出继续
    return new Uint8Array(0)
  }
}

/** shell 退出状态栏文案 */
export function formatTerminalExit(
  exitCode: number | null,
  signal: string | null
): string {
  if (signal) {
    return `进程被终止（${signal}）`
  }
  if (exitCode === null) {
    return "进程已退出"
  }
  return `进程已退出（退出码 ${exitCode}）`
}

/** `C:\Program Files\PowerShell\7\pwsh.exe` → `pwsh`；`/bin/bash` → `bash` */
export function shellDisplayName(shell: string): string {
  const name = shell.split(/[\\/]/).pop()?.trim() ?? ""
  const bare = name.replace(/\.exe$/i, "")
  return bare || "shell"
}

export type TerminalResizeQueue = {
  push: (cols: number, rows: number) => void
  dispose: () => void
}

/**
 * PTY resize 队列（对齐 ZCode `queueTerminalServiceResize`）：
 * 同尺寸去重、同一时刻只允许一个 resize 在途、完成后补发最新值。
 */
export function createTerminalResizeQueue(
  send: (size: TerminalSize) => Promise<unknown>
): TerminalResizeQueue {
  let disposed = false
  let inFlight = false
  let pending: TerminalSize | null = null
  let lastSent: TerminalSize | null = null

  const drain = async (): Promise<void> => {
    if (disposed || inFlight) {
      return
    }
    const next = pending
    pending = null
    if (!next) {
      return
    }
    if (lastSent && lastSent.cols === next.cols && lastSent.rows === next.rows) {
      return
    }
    inFlight = true
    lastSent = next
    try {
      await send(next)
    } catch {
      // 尺寸同步失败不阻断终端；清掉去重标记，让下一次 push 可以重试
      lastSent = null
    } finally {
      inFlight = false
    }
    if (!disposed && pending) {
      void drain()
    }
  }

  return {
    push(cols, rows) {
      if (disposed) {
        return
      }
      const next = { cols, rows }
      if (
        !pending &&
        lastSent &&
        lastSent.cols === next.cols &&
        lastSent.rows === next.rows
      ) {
        return
      }
      pending = next
      void drain()
    },
    dispose() {
      disposed = true
      pending = null
    },
  }
}
