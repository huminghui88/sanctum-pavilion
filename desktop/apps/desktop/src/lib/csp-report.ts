import { appendBootLog } from "./boot-log"

/**
 * CSP 违规诊断（A-14）。
 *
 * 发布包没有 devtools，主文档 CSP 一旦误拒资源只能靠「功能静默失效」发现。
 * 这里把 `securitypolicyviolation` 收敛成一条有界诊断（写 boot-log，
 * 「设置 → 关于 → 诊断日志」可看），并按「指令 + 被拦地址」去重，
 * 避免一条违规刷屏把 20 条上限里的启动面包屑挤掉。
 */

/** 单次运行最多记录的不同违规条数（同一条违规只记一次） */
export const CSP_VIOLATION_LIMIT = 10

export type CspViolation = {
  directive: string
  blockedURI: string
  sourceFile: string
  line: number
}

/** 事件 → 可记录字段：地址截断到 300 字（内联脚本的 sourceFile 可能很长） */
export function describeViolation(event: {
  effectiveDirective?: string
  violatedDirective?: string
  blockedURI?: string
  sourceFile?: string | null
  lineNumber?: number
}): CspViolation {
  const blockedURI = (event.blockedURI ?? "").slice(0, 300)
  return {
    directive: event.effectiveDirective || event.violatedDirective || "unknown",
    blockedURI,
    sourceFile: (event.sourceFile ?? "").slice(0, 300),
    line: event.lineNumber ?? 0,
  }
}

/** 去重闸门：同一 (指令, 被拦地址) 只放行一次，累计到上限后全部丢弃 */
export function createViolationGate(limit = CSP_VIOLATION_LIMIT) {
  const seen = new Set<string>()
  return (violation: CspViolation): boolean => {
    if (seen.size >= limit) {
      return false
    }
    const key = `${violation.directive}|${violation.blockedURI}`
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  }
}

/** 安装全局监听（幂等；在应用挂载前调用一次） */
export function installCspReporter(): void {
  if (typeof document === "undefined") {
    return
  }
  const gate = createViolationGate()
  document.addEventListener("securitypolicyviolation", (event) => {
    const violation = describeViolation(event)
    if (!gate(violation)) {
      return
    }
    // 诊断写入静默失败（appendBootLog 自身保证 resolve），不能影响渲染
    void appendBootLog("csp.violation", violation)
  })
}
