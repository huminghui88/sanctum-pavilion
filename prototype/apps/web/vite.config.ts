import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

import { providerRelay } from "./vite/plugins/provider-relay.js"

// https://vite.dev/config/
export default defineConfig({
  plugins: [providerRelay(), react(), tailwindcss()],
  resolve: {
    alias: [
      {
        find: "@",
        replacement: resolve(import.meta.dirname, "./src"),
      },
      // cn 经包装导出：语义字号类（text-body-sm 等）不在 tailwind-merge 默认
      // 字号组内，会被误判为颜色类而与 text-text-N 冲突消解（实测
      // "text-body-sm text-text-1" → "text-text-1"）。包装层在合并前暂存字号
      // 占位、合并后还原；正则精确匹配裸名 "cn"，包内子路径导入不受影响。
      {
        find: /^cn$/,
        replacement: resolve(import.meta.dirname, "./src/lib/cn-shim.ts"),
      },
    ],
  },
})
