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
    // dev 冷启动：服务起来时就把首屏模块图转译一遍（与 cargo 编译并行），
    // 避免窗口加载时再逐个请求、逐层发现依赖
    warmup: {
      clientFiles: [
        "./index.html",
        "./src/main.tsx",
        "./src/App.tsx",
        "./src/lib/store.tsx",
        "./src/components/workbench/workbench.tsx",
      ],
    },
  },
  optimizeDeps: {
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
