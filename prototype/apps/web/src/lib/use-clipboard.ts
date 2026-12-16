import * as React from "react"

import { useToast } from "@/components/toast"

/**
 * 复制到剪贴板的统一实现：成功/失败都有反馈（失败 toast，不再静默），
 * copied 状态 1.6s 后自动复位。多处复制按钮共用，保证行为一致。
 * copy 返回是否成功，需要按条目记录完成态的调用方（如产出列表）据此自行管理。
 */
export function useCopyToClipboard(): {
  copied: boolean
  copy: (text: string) => Promise<boolean>
} {
  const { toast } = useToast()
  const [copied, setCopied] = React.useState(false)
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
      }
    }
  }, [])

  const copy = React.useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text)
        setCopied(true)
        if (timerRef.current) {
          clearTimeout(timerRef.current)
        }
        timerRef.current = setTimeout(() => setCopied(false), 1600)
        return true
      } catch {
        toast("warning", "复制失败", "当前环境不支持剪贴板访问")
        return false
      }
    },
    [toast]
  )

  return { copied, copy }
}
