import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"

// 桌面端构建配置：前端只做 UI，供应商请求与持久化全部由 src-tauri 后端承担，
// 因此不再需要原型 web 版的同源转发中间件（vite/plugins/provider-relay.ts）。
export default defineConfig({
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 5183,
    strictPort: true,
    // 文件监听的根是 apps/desktop，src-tauri/target（Rust 构建产物可达数十 GB）
    // 和运行期 data/cache 都在它下面。默认忽略规则只覆盖 node_modules / .git，
    // 启动时 chokidar 会递归遍历 target，CPU 采样几乎全耗在 fs.watch 上，
    // index.html / boot.js 请求被压住数秒到数十秒。这里显式排除。
    watch: {
      ignored: [
        "**/src-tauri/target/**",
        "**/src-tauri/gen/**",
        "**/data/**",
        "**/cache/**",
        "**/dist/**",
      ],
    },
    // 不在返回 index.html 时预转译入口模块：预转译会连带编译 globals.css，
    // Tailwind 首次 Setup compiler（含 fontsource 的 CJK @font-face）可达
    // 10s 以上，且会拖住 HTML 响应；启动层与 boot.js 都不依赖主 bundle，
    // 让 HTML 立即返回、模块在启动层背后按浏览器节奏加载。
    preTransformRequests: false,
    // 不配置 server.warmup：工作台模块图（App → store → workbench → chat /
    // settings / mermaid …）体积很大，服务启动时预转译会把 Vite 的 Node 事件
    // 循环占满数十秒，首个 index.html / boot.js 请求被压住，原生启动窗只能
    // 一直停在静态画面等交棒。启动层本身就是为「主 bundle 还没到」设计的：
    // 让首屏请求优先返回，App 仍由 main.tsx 动态 import，在 HTML 启动层后面
    // 装载即可。
  },
  optimizeDeps: {
    // 只把 index.html 作为依赖扫描入口。默认行为会扫描根目录下所有 .html，
    // 包括 src-tauri/target 里的 Tauri codegen 产物和用户导入的文档副本——
    // 冷启动时要多花时间遍历这些与首屏无关的文件。
    entries: ["index.html"],
    // 首屏必需依赖提前预打包，不吃「首个请求才发现」的瀑布。
    // 注意不要把 mermaid 加进 exclude：它依赖 cytoscape 等 CJS 包，绕过预打包
    // 会在首次渲染图时现转译、触发页面重载（dev 体验回归）。
    include: [
      "react",
      "react-dom",
      "react-dom/client",
      "@tauri-apps/api/core",
      "@tauri-apps/api/event",
      "@tauri-apps/api/window",
    ],
  },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  plugins: [react(), tailwindcss()],
  build: {
    target: "chrome115",
    minify: "esbuild",
    sourcemap: false,
  },
  test: {
    // 只测 Node 可执行的纯函数；React 渲染行为由 GUI 验收覆盖，不引入 jsdom
    environment: "node",
    include: ["src/**/*.test.ts"],
    restoreMocks: true,
  },
  resolve: {
    alias: [
      {
        find: "@",
        replacement: resolve(import.meta.dirname, "./src"),
      },
      // cn 经包装导出：语义字号类（text-body-sm 等）不在 tailwind-merge 默认
      // 字号组内，会被误判为颜色类而与 text-text-N 冲突消解（实测
      // "text-body-sm text-text-1" → "text-text-1"）。包装层 tauri 阶段不再
      // 需要改动；正则精确匹配裸名 "cn"，包内子路径导入不受影响。
      {
        find: /^cn$/,
        replacement: resolve(import.meta.dirname, "./src/lib/cn-shim.ts"),
      },
    ],
  },
})
