import { describe, expect, it } from "vitest"

import {
  clampTerminalSize,
  createTerminalResizeQueue,
  decodeTerminalData,
  formatTerminalExit,
  shellDisplayName,
  type TerminalSize,
} from "./terminal"

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("clampTerminalSize", () => {
  it("将 0 / NaN / 越界尺寸钳制到可启动范围", () => {
    expect(clampTerminalSize(0, 0)).toEqual({ cols: 2, rows: 1 })
    expect(clampTerminalSize(Number.NaN, Number.NaN)).toEqual({ cols: 2, rows: 1 })
    expect(clampTerminalSize(-10, -20)).toEqual({ cols: 2, rows: 1 })
    expect(clampTerminalSize(9_999, 9_999)).toEqual({ cols: 1000, rows: 1000 })
  })

  it("正常尺寸原样保留（小数向下取整）", () => {
    expect(clampTerminalSize(120, 40)).toEqual({ cols: 120, rows: 40 })
    expect(clampTerminalSize(80.9, 24.2)).toEqual({ cols: 80, rows: 24 })
  })
})

describe("decodeTerminalData", () => {
  it("base64 还原为原始字节（含中文 UTF-8）", () => {
    const source = "终端 pty\r\n"
    const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(source)))
    expect(new TextDecoder().decode(decodeTerminalData(base64))).toBe(source)
  })

  it("空串 / 非法 base64 返回空字节而不是抛错", () => {
    expect(decodeTerminalData("").length).toBe(0)
    expect(decodeTerminalData("***").length).toBe(0)
  })
})

describe("formatTerminalExit", () => {
  it("按退出码与信号给出状态文案", () => {
    expect(formatTerminalExit(0, null)).toBe("进程已退出（退出码 0）")
    expect(formatTerminalExit(1, null)).toBe("进程已退出（退出码 1）")
    expect(formatTerminalExit(null, "SIGKILL")).toBe("进程被终止（SIGKILL）")
    expect(formatTerminalExit(null, null)).toBe("进程已退出")
  })
})

describe("shellDisplayName", () => {
  it("取可执行文件名并去掉 .exe", () => {
    expect(shellDisplayName("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe("pwsh")
    expect(shellDisplayName("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe(
      "powershell"
    )
    expect(shellDisplayName("/bin/bash")).toBe("bash")
    expect(shellDisplayName("")).toBe("shell")
  })
})

describe("createTerminalResizeQueue", () => {
  it("相同尺寸只发送一次", async () => {
    const calls: TerminalSize[] = []
    const queue = createTerminalResizeQueue(async (size) => {
      calls.push(size)
    })
    queue.push(80, 24)
    queue.push(80, 24)
    await tick()
    queue.push(80, 24)
    await tick()
    expect(calls).toEqual([{ cols: 80, rows: 24 }])
  })

  it("在途期间只保留最新尺寸，完成后补发", async () => {
    const calls: TerminalSize[] = []
    let releaseFirst!: () => void
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const queue = createTerminalResizeQueue((size) => {
      calls.push(size)
      return calls.length === 1 ? first : Promise.resolve()
    })
    queue.push(80, 24)
    queue.push(100, 30)
    queue.push(120, 40)
    expect(calls).toEqual([{ cols: 80, rows: 24 }])
    releaseFirst()
    await tick()
    expect(calls).toEqual([
      { cols: 80, rows: 24 },
      { cols: 120, rows: 40 },
    ])
  })

  it("发送失败后允许同尺寸重试", async () => {
    let attempts = 0
    const queue = createTerminalResizeQueue(async () => {
      attempts += 1
      if (attempts === 1) {
        throw new Error("ipc unavailable")
      }
    })
    queue.push(80, 24)
    await tick()
    queue.push(80, 24)
    await tick()
    expect(attempts).toBe(2)
  })

  it("dispose 后不再发送", async () => {
    const calls: TerminalSize[] = []
    const queue = createTerminalResizeQueue(async (size) => {
      calls.push(size)
    })
    queue.push(80, 24)
    queue.dispose()
    queue.push(120, 40)
    await tick()
    expect(calls).toEqual([{ cols: 80, rows: 24 }])
  })
})
