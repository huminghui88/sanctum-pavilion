/**
 * cn 包装：语义字号类（text-caption / text-label / text-body-sm / ...）不在
 * tailwind-merge 的默认字号组里，会被误判为「颜色类」，从而被同串的 text-foreground
 * 等真正的颜色类冲突消解掉（实测 `twMerge("text-body-sm text-foreground")` →
 * `"text-foreground"`）。
 *
 * 处理：合并前把语义字号临时改名为无组别前缀的占位符，合并后还原——
 * 占位符不命中任何 class group，原样保留，字号与颜色得以共存。
 *
 * vite.config 通过正则别名 /^cn$/ 把裸导入 "cn" 指到本文件；
 * 本文件从 cn 包产物以相对路径导入（绕开 exports 白名单，也避免别名递归）。
 */
import { clsx, twMerge } from "../../../../node_modules/cn/dist/index.js"
import type { ClassValue } from "../../../../node_modules/cn/dist/index.js"

const SIZE_CLASSES = [
  "text-caption",
  "text-label",
  "text-body-xs",
  "text-body-sm",
  "text-body",
  "text-title-sm",
  "text-title",
  "text-display",
] as const

const SIZE_STASH = SIZE_CLASSES.map(
  (name, index) => [name, `sz-keep-${index}`] as const
)

function stashSizes(value: string): string {
  let result = value
  for (const [name, placeholder] of SIZE_STASH) {
    // 类边界替换：避免误伤同前缀类名
    result = result.replace(
      new RegExp(`(?<=^|\\s)${name}(?=$|\\s)`, "g"),
      placeholder
    )
  }
  return result
}

function restoreSizes(value: string): string {
  let result = value
  for (const [name, placeholder] of SIZE_STASH) {
    result = result.replace(
      new RegExp(`(?<=^|\\s)${placeholder}(?=$|\\s)`, "g"),
      name
    )
  }
  return result
}

export function cn(...inputs: ClassValue[]): string {
  const merged = twMerge(
    clsx(inputs)
      .split(" ")
      .map((token) => stashSizes(token))
      .join(" ")
  )
  return restoreSizes(merged)
}
