#!/usr/bin/env node
/**
 * 清洗 iconfont 彩色图标 → 应用内品牌图标。
 *
 * 用法：npm run icons  （在 prototype/ 下）
 * 或： node scripts/clean-icons.mjs [--src <dir>] [--dest <dir>] [--only a,b,c]
 *
 * - 源：仓库根 resource/icons/*.svg（iconfont 下载原件）
 * - 出：apps/web/src/assets/brand-icons/<name>.svg
 *
 * 处理内容：
 *  - 去除 XML 声明、DOCTYPE、t= / p-id= / class= / width / height 等冗余
 *  - 保留 viewBox、path 的 d / fill / fill-rule 等绘制属性（彩色原样保留）
 *  - 输出统一格式化的独立 SVG 文件，供 <img> 引用
 */
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, "../..")
const defaultSrc = resolve(repoRoot, "resource/icons")
const defaultDest = resolve(
  scriptDir,
  "../apps/web/src/assets/brand-icons"
)

function parseArgs(argv) {
  const args = { src: defaultSrc, dest: defaultDest, only: null }
  for (let i = 2; i < argv.length; i++) {
    const flag = argv[i]
    const value = argv[i + 1]
    if (flag === "--src") args.src = resolve(value)
    if (flag === "--dest") args.dest = resolve(value)
    if (flag === "--only") args.only = value.split(",").map((s) => s.trim())
    if (flag === "--help" || flag === "-h") args.help = true
  }
  return args
}

/** 清洗单个 SVG 文本 */
function cleanSvg(source, { name }) {
  let svg = source
    // 去 XML 声明与 DOCTYPE
    .replace(/<\?xml[\s\S]*?\?>\s*/g, "")
    .replace(/<!DOCTYPE[\s\S]*?]\s*>/gi, "")
    .replace(/<!DOCTYPE[^>]*>/gi, "")

  // 根节点去冗余属性（保留 xmlns / viewBox / fill）
  svg = svg
    .replace(/\st="[^"]*"/g, "")
    .replace(/\sp-id="[^"]*"/g, "")
    .replace(/\sclass="icon"/g, "")
    .replace(/\swidth="[^"]*"/g, "")
    .replace(/\sheight="[^"]*"/g, "")
    .replace(/\sxmlns:xlink="[^"]*"/g, "")

  // path / ellipse / circle 等子节点去 p-id
  svg = svg.replace(/\sp-id="[^"]*"/g, "")

  // 根节点补 aria-hidden（装饰用途，由 <img alt> 提供语义）
  svg = svg.replace(/<svg /, '<svg aria-hidden="true" focusable="false" ')

  // 收敛空白
  svg = svg.replace(/>\s+</g, "><").trim()

  if (!svg.startsWith("<svg")) {
    throw new Error(`${name}: 输出不含 <svg> 根节点，内容异常`)
  }
  return svg + "\n"
}

const args = parseArgs(process.argv)
if (args.help) {
  console.log("参见文件头注释")
  process.exit(0)
}
if (!existsSync(args.src)) {
  console.error(`源目录不存在：${args.src}`)
  process.exit(1)
}

await mkdir(args.dest, { recursive: true })
const files = await readdir(args.src)
const svgFiles = files.filter(
  (f) => f.endsWith(".svg") && (!args.only || args.only.includes(f.replace(/\.svg$/, "")))
)

let ok = 0
for (const file of svgFiles) {
  const name = file.replace(/\.svg$/, "")
  const source = await readFile(resolve(args.src, file), "utf8")
  try {
    const cleaned = cleanSvg(source, { name })
    await writeFile(resolve(args.dest, file), cleaned, "utf8")
    ok++
  } catch (error) {
    console.error(`✗ ${file}: ${error.message}`)
  }
}

console.log(`已清洗 ${ok}/${svgFiles.length} 个图标 → ${args.dest}`)
