import * as React from "react"
import { ImageOff, Loader2 } from "lucide-react"

import {
  Dialog,
  DialogBody,
  DialogCloseButton,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"

import { kbImageCacheKey, kbImageSrc, resolveKbImage } from "@/lib/kb-image"
import { ImagePanel } from "./doc-viewers"

/** 大图查看器的目标：doc_images.id 即落盘文件名（自带扩展名） */
export type KbImageView = {
  docId: string
  imageId: string
  alt: string
}

/**
 * 知识库图片大图查看器：检索证据卡缩略图 / 分段预览 / 助手正文里的
 * `kbimg:` 点击后打开；内部复用 `ImagePanel`（适应窗口 / 实际大小 1:1）。
 * 图片经 `doc_image_raw` 取原始字节转 blob；文档或文件已删除时显示占位。
 */
export function KbImageViewer({
  view,
  onClose,
}: {
  view: KbImageView | null
  onClose: () => void
}) {
  const docId = view?.docId ?? ""
  const imageId = view?.imageId ?? ""
  // 解析结果按目标键控：切换图片时旧结果自然失效，effect 内不做同步 setState
  const key = view ? kbImageCacheKey(docId, imageId) : ""
  const [state, setState] = React.useState<{
    key: string
    url: string | null
    failed: boolean
  }>({ key: "", url: null, failed: false })
  React.useEffect(() => {
    if (!docId || !imageId) {
      return
    }
    const effectKey = kbImageCacheKey(docId, imageId)
    let disposed = false
    void resolveKbImage(kbImageSrc(docId, imageId)).then(
      (url) => {
        if (!disposed) {
          setState({ key: effectKey, url, failed: url === null })
        }
      },
      () => {
        if (!disposed) {
          setState({ key: effectKey, url: null, failed: true })
        }
      }
    )
    return () => {
      disposed = true
    }
  }, [docId, imageId])
  const fresh = state.key === key
  const url = fresh ? state.url : null
  const failed = fresh && state.failed
  const name = view?.alt.trim() || "图片"
  return (
    <Dialog
      open={view !== null}
      onOpenChange={(open) => {
        if (!open) {
          onClose()
        }
      }}
    >
      {view ? (
        <DialogContent
          aria-describedby={undefined}
          className="h-[min(80dvh,calc(100dvh-6rem))] w-[min(72rem,calc(100vw-32px))] gap-3"
        >
          <DialogHeader>
            <DialogTitle className="min-w-0 truncate pr-2">{name}</DialogTitle>
            <DialogCloseButton />
          </DialogHeader>
          <DialogBody>
            {failed ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-body-sm text-subtle-foreground">
                <ImageOff className="size-6" />
                <span>图片无法预览</span>
                <span className="text-caption">
                  文档可能已删除，或图片文件缺失；可重新处理文档后再试。
                </span>
              </div>
            ) : url ? (
              <ImagePanel src={url} name={name} />
            ) : (
              <div className="flex flex-1 items-center justify-center gap-2 text-body-sm text-subtle-foreground">
                <Loader2 className="size-4 animate-spin" />
                图片加载中…
              </div>
            )}
          </DialogBody>
        </DialogContent>
      ) : null}
    </Dialog>
  )
}
