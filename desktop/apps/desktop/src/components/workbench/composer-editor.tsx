import * as React from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import { cn } from "cn"
import type { LucideIcon } from "lucide-react"

import { tokenizeContext } from "@/lib/composer-context"
import {
  PILL_CLASS,
  PILL_ICON_CLASS,
  PILL_ICON_WRAP_CLASS,
  PILL_LABEL_CLASS,
  pillMeta,
  type PillSegment,
} from "./composer-inline"

/**
 * 富文本输入框（contenteditable）：token 直接以 pill 形式存在于文本流中。
 *
 * 取代原先的「透明 textarea + 镜像层」：镜像层与 textarea 是两套排版，pill 比 token
 * 原文窄，导致光标 / 选区 / 点击落点与看到的文字错位。改为单一排版源后，
 * 光标、选区、换行、点击定位全部由浏览器按可见内容计算，天然一致。
 *
 * DOM 约定：文本节点存原文，pill 为 `contenteditable=false` 的 span（`data-raw` 存 token
 * 原文）。因此「DOM → 原文」= 文本节点拼接 + pill 的 data-raw 拼接，编辑后仍可无损序列化。
 */

/** 原文偏移 ↔ DOM 点 的换算 */

const isPillNode = (node: Node): node is HTMLElement =>
  node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).dataset.raw !== undefined

/** 节点贡献的「原文」长度（pill 取 data-raw 长度；BR 为占位不产生字符） */
function rawLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.nodeValue ?? "").length
  }
  if (isPillNode(node)) {
    return (node.dataset.raw ?? "").length
  }
  if ((node as HTMLElement).nodeName === "BR") {
    return 0
  }
  let sum = 0
  node.childNodes.forEach((child) => {
    sum += rawLength(child)
  })
  return sum
}

/** 向上找到 node 所属的 pill（不在 pill 内返回 null） */
function closestPill(root: HTMLElement, node: Node): HTMLElement | null {
  let current: Node | null = node
  while (current && current !== root) {
    if (isPillNode(current)) {
      return current
    }
    current = current.parentNode
  }
  return null
}

/** root 中 target 之前的原文长度 */
function offsetBefore(root: HTMLElement, target: Node): number {
  let acc = 0
  let found = false
  const walk = (parent: Node) => {
    for (const child of Array.from(parent.childNodes)) {
      if (found) {
        return
      }
      if (child === target) {
        found = true
        return
      }
      if (child.contains(target)) {
        walk(child)
        return
      }
      acc += rawLength(child)
    }
  }
  walk(root)
  return acc
}

/** (node, offset) → 原文偏移 */
function offsetOfPoint(root: HTMLElement, node: Node, offset: number): number {
  const pill = closestPill(root, node)
  if (pill) {
    const start = offsetBefore(root, pill)
    return offset > 0 ? start + (pill.dataset.raw ?? "").length : start
  }
  if (node === root) {
    const children = Array.from(root.childNodes)
    let acc = 0
    for (let index = 0; index < Math.min(offset, children.length); index += 1) {
      acc += rawLength(children[index])
    }
    return acc
  }
  return offsetBefore(root, node) + offset
}

/** 原文偏移 → DOM 点（落在 pill 内时贴到 pill 的前 / 后边界） */
function pointAtOffset(root: HTMLElement, offset: number): { node: Node; offset: number } {
  const children = Array.from(root.childNodes)
  let acc = 0
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]
    const length = rawLength(child)
    if (offset <= acc + length) {
      if (child.nodeType === Node.TEXT_NODE) {
        return { node: child, offset: Math.max(0, offset - acc) }
      }
      return { node: root, offset: offset - acc === 0 ? index : index + 1 }
    }
    acc += length
  }
  return { node: root, offset: children.length }
}

/** 图标 SVG 标记缓存：每个图标只渲染一次（避免为内联 pill 引入 react-dom/server） */
const iconMarkupCache = new Map<LucideIcon, string>()

function iconMarkup(Icon: LucideIcon): string {
  const cached = iconMarkupCache.get(Icon)
  if (cached) {
    return cached
  }
  const host = document.createElement("div")
  const root = createRoot(host)
  flushSync(() => root.render(<Icon className={PILL_ICON_CLASS} />))
  const markup = host.innerHTML
  root.unmount()
  iconMarkupCache.set(Icon, markup)
  return markup
}

/** 标签文本转义（文件名可能含 & < > 等字符） */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

/** 由 token 分段创建可编辑区里的 pill 节点（与气泡共用同一份样式与内容） */
function createPillNode(segment: PillSegment): HTMLSpanElement {
  const { Icon, label, title, color, tint } = pillMeta(segment)
  const span = document.createElement("span")
  span.className = cn(PILL_CLASS, color, tint)
  span.dataset.raw = segment.value
  span.setAttribute("contenteditable", "false")
  span.setAttribute("title", title)
  span.innerHTML =
    `<span class="${PILL_ICON_WRAP_CLASS}">${iconMarkup(Icon)}</span>` +
    `<span class="${PILL_LABEL_CLASS}">${escapeHtml(label)}</span>`
  return span
}

export type ComposerEditorHandle = {
  focus: () => void
  /** 清空输入 */
  clear: () => void
  /** 用 text 替换原文的 [from, to) 区间（from 缺省为当前光标），光标停在替换文本之后 */
  insert: (text: string, options?: { from?: number; to?: number; focus?: boolean }) => void
  /** 当前光标在原文中的偏移 */
  getCaret: () => number
}

export type ComposerEditorProps = {
  /**
   * 内容变化（value 为原文；caret 为光标偏移）。
   * source：user = 键盘 / 输入法 / 粘贴；programmatic = 外部插入 token / 清空。
   * 调用方据此区分「用户回到输入」与「程序写入」，避免后者误收起「+」菜单。
   */
  onChange: (value: string, caret: number, source: "user" | "programmatic") => void
  /** 光标移动（方向键 / 点击），用于刷新 @ / 触发浮层 */
  onCaretChange: (caret: number) => void
  onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void
  onBlur: () => void
  placeholder: string
  ariaLabel: string
  /** 最大高度（px），超出后内部滚动 */
  maxHeight: number
}

export const ComposerEditor = React.forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  function ComposerEditor(
    { onChange, onCaretChange, onKeyDown, onBlur, placeholder, ariaLabel, maxHeight },
    ref
  ) {
    const editorRef = React.useRef<HTMLDivElement>(null)
    /** 最近一次已知的光标偏移：DOM 重建（程序写入）后选区会丢失，用它兜底 */
    const caretRef = React.useRef(0)
    /** 输入法组字中：DOM 里有临时文本，不能重建 DOM，也不能按最终文本处理 */
    const composingRef = React.useRef(false)
    const [empty, setEmpty] = React.useState(true)

    /** DOM → 原文 */
    const serialize = React.useCallback(() => {
      const el = editorRef.current
      if (!el) {
        return ""
      }
      let out = ""
      el.childNodes.forEach((node) => {
        if (node.nodeType === Node.TEXT_NODE) {
          out += node.nodeValue ?? ""
        } else if (isPillNode(node)) {
          out += node.dataset.raw ?? ""
        } else if ((node as HTMLElement).nodeName !== "BR") {
          out += node.textContent ?? ""
        }
      })
      return out
    }, [])

    const caretOffset = React.useCallback(() => {
      const el = editorRef.current
      const selection = window.getSelection()
      if (!el || !selection || selection.rangeCount === 0) {
        return caretRef.current
      }
      const range = selection.getRangeAt(0)
      if (!el.contains(range.startContainer)) {
        // 焦点在弹层里（如「+」菜单勾选）：沿用上次已知位置
        return caretRef.current
      }
      caretRef.current = offsetOfPoint(el, range.startContainer, range.startOffset)
      return caretRef.current
    }, [])

    const resize = React.useCallback(() => {
      const el = editorRef.current
      if (!el) {
        return
      }
      el.style.height = "auto"
      el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`
    }, [maxHeight])

    /** 内容变化：同步原文与光标，父级据此解析引用与触发符 */
    const emit = React.useCallback(
      (source: "user" | "programmatic") => {
        const raw = serialize()
        setEmpty(raw.length === 0)
        onChange(raw, caretOffset(), source)
        resize()
      },
      [caretOffset, onChange, resize, serialize]
    )

    /** 原文 → DOM（token 渲染为 pill） */
    const renderValue = React.useCallback(
      (raw: string) => {
        const el = editorRef.current
        if (!el) {
          return
        }
        el.textContent = ""
        for (const segment of tokenizeContext(raw)) {
          if (segment.type === "text") {
            if (segment.value) {
              el.append(document.createTextNode(segment.value))
            }
          } else {
            el.append(createPillNode(segment))
          }
        }
        setEmpty(raw.length === 0)
        resize()
      },
      [resize]
    )

    const setCaret = React.useCallback((offset: number) => {
      const el = editorRef.current
      const selection = window.getSelection()
      if (!el || !selection) {
        return
      }
      const point = pointAtOffset(el, offset)
      const range = document.createRange()
      range.setStart(point.node, point.offset)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }, [])

    /** 在光标处插入纯文本（换行 / 粘贴），token 会在重渲染时变成 pill */
    const insertPlain = React.useCallback(
      (text: string) => {
        const el = editorRef.current
        if (!el) {
          return
        }
        const raw = serialize()
        const from = caretOffset()
        const next = raw.slice(0, from) + text + raw.slice(from)
        el.focus()
        renderValue(next)
        setCaret(from + text.length)
        emit("user")
      },
      [caretOffset, emit, renderValue, serialize, setCaret]
    )

    React.useImperativeHandle(
      ref,
      () => ({
        focus: () => editorRef.current?.focus(),
        clear: () => {
          caretRef.current = 0
          renderValue("")
          onChange("", 0, "programmatic")
        },
        getCaret: caretOffset,
        insert: (text, options) => {
          const el = editorRef.current
          if (!el) {
            return
          }
          const raw = serialize()
          const from = Math.min(options?.from ?? caretOffset(), raw.length)
          const to = Math.min(options?.to ?? from, raw.length)
          const next = raw.slice(0, from) + text + raw.slice(to)
          if (options?.focus === false) {
            // 「+」菜单勾选：不碰 DOM 选区。给 contenteditable 设置选区会让它抢走
            // 焦点，Radix 弹层随即判定 focus outside 而关闭（多选就断了）。
            // 只记录位置，下一次插入接着往后排。
            renderValue(next)
            caretRef.current = from + text.length
          } else {
            el.focus()
            renderValue(next)
            setCaret(from + text.length)
          }
          emit("programmatic")
        },
      }),
      [caretOffset, emit, onChange, renderValue, serialize, setCaret]
    )

    // 首帧按内容排版（空内容时 placeholder 由 empty 控制）
    React.useEffect(() => {
      resize()
    }, [resize])

    const handleInput = (event: React.FormEvent<HTMLDivElement>) => {
      // 输入法组字期间不介入：DOM 交给浏览器，组字结束后由 compositionend 统一同步。
      // 不能只依赖 input 事件：Chrome / 微软拼音提交候选词时，收尾的 input 仍可能带
      // isComposing=true。若直接跳过，中文将永远同步不到父级（占位提示不消失、
      // 发送按钮保持禁用），再敲一个空格才被补同步 —— 这正是中文输入异常的根因。
      if ((event.nativeEvent as InputEvent).isComposing || composingRef.current) {
        // 组字中的拼音也已进入 DOM：至少让占位提示随内容让位（原文等提交后再同步）
        setEmpty(serialize().length === 0)
        return
      }
      emit("user")
    }

    const handleCompositionStart = () => {
      composingRef.current = true
    }

    const handleCompositionEnd = () => {
      composingRef.current = false
      // 提交候选词后立即同步一次，覆盖「收尾 input 被标为组字中」的浏览器差异；
      // 再补一帧同步，兼容部分浏览器在 compositionend 之后才写入提交文本的情况
      emit("user")
      requestAnimationFrame(() => {
        if (!composingRef.current) {
          emit("user")
        }
      })
    }

    /** 光标移动通知：组字中不回调（父级 value 尚未同步，用旧文本解析触发会误判） */
    const notifyCaret = () => {
      if (composingRef.current) {
        return
      }
      onCaretChange(caretOffset())
    }

    const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
      onKeyDown(event)
      if (event.defaultPrevented) {
        return
      }
      // 组字中（含 Windows IME 的 keyCode 229）：按键属于输入法（确认候选 / 翻页），
      // 不插入换行，也不做任何编辑干预
      if ((event.nativeEvent as KeyboardEvent).isComposing || event.nativeEvent.keyCode === 229) {
        return
      }
      // 父级未消费的 Enter（Shift+Enter）：插入换行而不是生成 <div>
      if (event.key === "Enter") {
        event.preventDefault()
        insertPlain("\n")
      }
    }

    const handlePaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
      event.preventDefault()
      const text = event.clipboardData.getData("text/plain")
      if (text) {
        insertPlain(text.replace(/\r\n?/g, "\n"))
      }
    }

    /** 拖入文本：先落到指针位置，再按纯文本插入（避免外部 HTML 混进编辑区） */
    const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault()
      const text = event.dataTransfer.getData("text/plain")
      const el = editorRef.current
      if (!text || !el) {
        return
      }
      // caretRangeFromPoint 为 Blink/WebKit 专有，Firefox 用 caretPositionFromPoint：
      // 做特性检测拿不到光标位置时（非 WebKit/Chromium WebView）退回默认插入行为
      const caret =
        document.caretRangeFromPoint?.(event.clientX, event.clientY) ??
        (() => {
          const pos = document.caretPositionFromPoint?.(event.clientX, event.clientY)
          if (!pos) {
            return null
          }
          const range = document.createRange()
          range.setStart(pos.offsetNode, pos.offset)
          range.collapse(true)
          return range
        })()
      if (caret && el.contains(caret.startContainer)) {
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(caret)
      }
      insertPlain(text.replace(/\r\n?/g, "\n"))
    }

    return (
      <div className="relative">
        {empty ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-2.5 truncate text-body text-placeholder"
          >
            {placeholder}
          </span>
        ) : null}
        <div
          ref={editorRef}
          role="textbox"
          aria-multiline="true"
          aria-label={ariaLabel}
          contentEditable
          suppressContentEditableWarning
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          onInput={handleInput}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onKeyDown={handleKeyDown}
          onKeyUp={notifyCaret}
          onMouseUp={notifyCaret}
          onSelect={notifyCaret}
          onPaste={handlePaste}
          onDrop={handleDrop}
          onBlur={onBlur}
          className={cn(
            "relative w-full min-h-[5.75rem] overflow-y-auto py-2.5 text-body break-words whitespace-pre-wrap text-foreground outline-hidden",
            "overscroll-contain [&::-webkit-scrollbar]:w-1.5"
          )}
          style={{ maxHeight }}
        />
      </div>
    )
  }
)
