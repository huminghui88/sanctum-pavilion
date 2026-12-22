import { describe, expect, it } from "vitest"

import {
  baseLinksFromSelection,
  canMoveTo,
  collectMoveTargets,
  docPath,
  folderCheckState,
  isDocSelected,
  selectionFromBase,
  toggleFolder,
} from "./doc-tree"
import { DOC_ROOT, type DocFile, type DocFolder, type DocNode, type KnowledgeBase } from "./types"

function folder(id: string, parentId: string, name = id): DocFolder {
  return { kind: "folder", id, name, parentId, createdAt: 0 }
}

function file(id: string, parentId: string, name = `${id}.md`): DocFile {
  return {
    kind: "file",
    id,
    name,
    type: "md",
    size: 0,
    parentId,
    chunkPolicyId: "policy-1",
    status: "ready",
    createdAt: 0,
  }
}

const nodes: DocNode[] = [
  folder("f1", DOC_ROOT, "文档"),
  folder("f2", "f1", "子目录"),
  folder("f3", DOC_ROOT, "归档"),
  file("d1", "f1"),
  file("d2", "f2"),
  file("d3", DOC_ROOT),
]

describe("移动合法性", () => {
  it("不能移动到自身或自身的后代，根目录与其它文件夹可移动", () => {
    expect(canMoveTo(nodes, "f1", "f1")).toBe(false)
    expect(canMoveTo(nodes, "f1", "f2")).toBe(false)
    expect(canMoveTo(nodes, "f2", "f1")).toBe(true)
    expect(canMoveTo(nodes, "d1", DOC_ROOT)).toBe(true)
    expect(canMoveTo(nodes, "d1", "f3")).toBe(true)
  })

  it("可移动目标排除自身与后代，并按树形顺序展开", () => {
    const targets = collectMoveTargets(nodes, "f1", "全部文档")
    expect(targets.map((target) => target.id)).toEqual([DOC_ROOT, "f3"])

    const docTargets = collectMoveTargets(nodes, "d3", "全部文档")
    expect(docTargets.map((target) => target.id)).toEqual([
      DOC_ROOT,
      "f3",
      "f1",
      "f2",
    ])
  })

  it("docPath 返回从根到节点的完整名称链", () => {
    expect(docPath(nodes, "d2")).toEqual(["文档", "子目录", "d2.md"])
    expect(docPath(nodes, "missing")).toEqual([])
  })
})

describe("树形勾选", () => {
  it("文件夹三态：整体选中 / 部分选中 / 未选；空文件夹为 none", () => {
    const empty = [...nodes, folder("empty", DOC_ROOT)]

    expect(folderCheckState(new Set(["f1"]), nodes, "f1")).toBe("all")
    expect(folderCheckState(new Set(["d1"]), nodes, "f1")).toBe("some")
    expect(folderCheckState(new Set(["d2"]), nodes, "f1")).toBe("some")
    expect(folderCheckState(new Set(["d2"]), nodes, "f2")).toBe("all")
    expect(folderCheckState(new Set(), nodes, "f1")).toBe("none")
    expect(folderCheckState(new Set(), empty, "empty")).toBe("none")
  })

  it("文件夹选中后后代文档继承选中；未覆盖的根文档不选中", () => {
    expect(isDocSelected(new Set(["f1"]), nodes, "d2")).toBe(true)
    expect(isDocSelected(new Set(["f1"]), nodes, "d3")).toBe(false)
    expect(isDocSelected(new Set(["d1"]), nodes, "d1")).toBe(true)
  })

  it("toggleFolder 整体选中会清除后代单独选择；再次点击取消", () => {
    const selected = toggleFolder(new Set(["d1"]), nodes, "f1")
    expect(selected.has("f1")).toBe(true)
    expect(selected.has("d1")).toBe(false)
    expect(selected.has("d2")).toBe(false)

    const cleared = toggleFolder(selected, nodes, "f1")
    expect(cleared.size).toBe(0)
  })

  it("逐个选满后点击文件夹按取消处理", () => {
    const cleared = toggleFolder(new Set(["d1", "d2"]), nodes, "f1")
    expect(cleared.size).toBe(0)
  })

  it("取消子文件夹时拆开整体选中的上级，不影响兄弟项", () => {
    const tree: DocNode[] = [
      folder("fa", DOC_ROOT, "A"),
      folder("fb", "fa", "B"),
      folder("fc", "fa", "C"),
      file("db", "fb", "b.md"),
      file("dc", "fc", "c.md"),
    ]

    const next = toggleFolder(new Set(["fa"]), tree, "fb")
    expect(next.has("fa")).toBe(false)
    expect(next.has("fb")).toBe(false)
    expect(next.has("fc")).toBe(true)
    expect(next.has("db")).toBe(false)
    expect(next.has("dc")).toBe(false)
  })

  it("selectionFromBase 清理已删除节点，baseLinksFromSelection 去掉冗余文档", () => {
    const base: KnowledgeBase = {
      id: "kb1",
      name: "知识库",
      desc: "",
      recallPolicyId: null,
      docIds: ["d1", "d3", "deleted"],
      folderIds: ["f1"],
      createdAt: 0,
    }

    const selection = selectionFromBase(base, nodes)
    expect([...selection].sort()).toEqual(["d1", "d3", "f1"])

    const links = baseLinksFromSelection(new Set(["f1", "d2", "d3"]), nodes)
    expect(links).toEqual({ docIds: ["d3"], folderIds: ["f1"] })
  })
})
