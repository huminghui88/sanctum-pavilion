import { DOC_ROOT, type DocFile, type DocFolder, type DocNode, type KnowledgeBase } from "./types"

/**
 * 知识文档树的纯函数：遍历、移动合法性、知识库与文档的多对多关联、树形勾选。
 * 不依赖 React，便于单独验证。
 */

/** 中文友好的名称排序 */
export function byName<T extends { name: string }>(a: T, b: T): number {
  return a.name.localeCompare(b.name, "zh-Hans-CN")
}

export function isFolder(node: DocNode): node is DocFolder {
  return node.kind === "folder"
}

/** 某位置（DOC_ROOT 或文件夹）下的直接子项：文件夹在前，名称排序 */
export function childrenOf(nodes: DocNode[], parentId: string): DocNode[] {
  return nodes
    .filter((node) => node.parentId === parentId)
    .sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === "folder" ? -1 : 1
      }
      return byName(a, b)
    })
}

/** 某节点的祖先链（自下而上，不含自身）；根目录下的节点返回 [DOC_ROOT] */
export function ancestorsOf(nodes: DocNode[], id: string): string[] {
  const chain: string[] = []
  let cursor = nodes.find((node) => node.id === id)?.parentId
  const seen = new Set<string>()
  while (cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor)
    chain.push(cursor)
    cursor = nodes.find((node) => node.id === cursor)?.parentId
  }
  return chain
}

/** 某节点下的全部后代 id（子文件夹与文档） */
export function collectDescendants(nodes: DocNode[], rootId: string): string[] {
  const ids: string[] = []
  const queue = [rootId]
  for (;;) {
    const parentId = queue.shift()
    if (parentId === undefined) {
      break
    }
    for (const node of nodes) {
      if (node.parentId === parentId) {
        ids.push(node.id)
        queue.push(node.id)
      }
    }
  }
  return ids
}

/** 节点能否移动到目标位置：不能是自身，也不能是自身的子文件夹 */
export function canMoveTo(nodes: DocNode[], nodeId: string, targetId: string): boolean {
  if (nodeId === targetId) {
    return false
  }
  if (targetId === DOC_ROOT) {
    return true
  }
  return !ancestorsOf(nodes, targetId).includes(nodeId)
}

/** 「移动到」的可选位置：根目录 + 按树形顺序排列的全部可接收文件夹 */
export function collectMoveTargets(
  nodes: DocNode[],
  nodeId: string,
  rootLabel: string
): { id: string; name: string; depth: number; isRoot: boolean }[] {
  const targets = [{ id: DOC_ROOT, name: rootLabel, depth: 0, isRoot: true }]
  const walk = (parentId: string, depth: number) => {
    for (const folder of childrenOf(nodes, parentId).filter(isFolder)) {
      if (!canMoveTo(nodes, nodeId, folder.id)) {
        continue
      }
      targets.push({ id: folder.id, name: folder.name, depth, isRoot: false })
      walk(folder.id, depth + 1)
    }
  }
  walk(DOC_ROOT, 1)
  return targets
}

/** 文档的完整路径（各层名称，不含虚拟根） */
export function docPath(nodes: DocNode[], id: string): string[] {
  const node = nodes.find((item) => item.id === id)
  if (!node) {
    return []
  }
  const names = [...ancestorsOf(nodes, id)]
    .reverse()
    .flatMap((parentId) => {
      const parent = nodes.find((item) => item.id === parentId)
      return parent ? [parent.name] : []
    })
  return [...names, node.name]
}

/* ============ 知识库 ↔ 文档 的多对多关联 ============ */

/** 文档是否属于某知识库：被直接关联，或位于被关联的文件夹（含子文件夹）内 */
export function isDocInBase(base: KnowledgeBase, nodes: DocNode[], docId: string): boolean {
  if (base.docIds.includes(docId)) {
    return true
  }
  if (base.folderIds.length === 0) {
    return false
  }
  return ancestorsOf(nodes, docId).some((ancestor) => base.folderIds.includes(ancestor))
}

/** 知识库关联的全部文档（已删除的文档、文件夹自动失效） */
export function docsInBase(base: KnowledgeBase, nodes: DocNode[]): DocFile[] {
  return nodes.filter(
    (node): node is DocFile => node.kind === "file" && isDocInBase(base, nodes, node.id)
  )
}

/* ============ 树形勾选（知识库选择文档） ============ */

/** 树形勾选的当前选择：文档 id 与文件夹 id 的集合 */
export type TreeSelection = Set<string>

/** 文档是否被选中：自身被选中，或任一上级文件夹被选中 */
export function isDocSelected(selection: TreeSelection, nodes: DocNode[], docId: string): boolean {
  if (selection.has(docId)) {
    return true
  }
  return ancestorsOf(nodes, docId).some((ancestor) => selection.has(ancestor))
}

/** 文件夹的勾选状态：整体选中，或其下文档已全部被选中 → 全部；部分文档被选中 → 部分；否则未选 */
export function folderCheckState(
  selection: TreeSelection,
  nodes: DocNode[],
  folderId: string
): "all" | "some" | "none" {
  if (selection.has(folderId)) {
    return "all"
  }
  const descendantDocs = collectDescendants(nodes, folderId).filter((id) =>
    nodes.some((node) => node.id === id && node.kind === "file")
  )
  if (descendantDocs.length === 0) {
    return "none"
  }
  const covered = descendantDocs.map((id) => isDocSelected(selection, nodes, id))
  return covered.every(Boolean) ? "all" : covered.some(Boolean) ? "some" : "none"
}

/**
 * 点击文件夹：其下内容已全部选中（整体选中或逐个选满）则取消本文件夹，否则整体选中本文件夹。
 * 取消时，若上级文件夹处于整体选中状态，先把上级拆成“对其他子项的逐个选中”，
 * 这样才能在不影响兄弟项的前提下单独取消本文件夹。
 * 整体选中文件夹后，原先对其下内容的单独选择成为冗余，一并清除。
 */
export function toggleFolder(selection: TreeSelection, nodes: DocNode[], folderId: string): TreeSelection {
  const next = new Set(selection)
  const descendantIds = collectDescendants(nodes, folderId)
  if (folderCheckState(selection, nodes, folderId) !== "all") {
    next.add(folderId)
    for (const id of descendantIds) {
      next.delete(id)
    }
    return next
  }
  // 沿路径自顶向下，把处于整体选中状态的上级文件夹拆成对其子项的逐个选中，
  // 这样取消本文件夹时不会影响兄弟项
  for (const ancestor of [...ancestorsOf(nodes, folderId)].reverse()) {
    if (next.has(ancestor)) {
      next.delete(ancestor)
      for (const child of childrenOf(nodes, ancestor)) {
        next.add(child.id)
      }
    }
  }
  next.delete(folderId)
  for (const id of descendantIds) {
    next.delete(id)
  }
  return next
}

/** 点击文档：选中或取消单个文档（直接命中其 id） */
export function toggleDoc(selection: TreeSelection, docId: string): TreeSelection {
  const next = new Set(selection)
  if (next.has(docId)) {
    next.delete(docId)
  } else {
    next.add(docId)
  }
  return next
}

/** 知识库 → 树形勾选的初始选择（清理已不存在的条目） */
export function selectionFromBase(base: KnowledgeBase, nodes: DocNode[]): TreeSelection {
  const existing = new Set(nodes.map((node) => node.id))
  return new Set([...base.docIds, ...base.folderIds].filter((id) => existing.has(id)))
}

/** 树形勾选 → 知识库的关联字段（去除被所选文件夹覆盖的冗余文档项） */
export function baseLinksFromSelection(
  selection: TreeSelection,
  nodes: DocNode[]
): { docIds: string[]; folderIds: string[] } {
  const folderIds: string[] = []
  const docIds: string[] = []
  for (const node of nodes) {
    if (!selection.has(node.id)) {
      continue
    }
    if (isFolder(node)) {
      folderIds.push(node.id)
    } else if (!ancestorsOf(nodes, node.id).some((ancestor) => selection.has(ancestor))) {
      docIds.push(node.id)
    }
  }
  return { docIds, folderIds }
}
