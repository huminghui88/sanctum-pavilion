# 方寸阁 · 开发文档

> 本目录是项目的**持久开发记忆**：只维护最新版的架构与技术方案，不记录逐次修改过程。
> 设计侧文档见 [docs/design](../design/README.md)。

## 文件导览

| 文件 | 内容 |
| --- | --- |
| [architecture.md](./architecture.md) | 最新版架构：技术栈、monorepo 结构、目录约定、状态管理、服务层、图标管道、主题系统、UI 适配规范、桌面端（Tauri 2）架构与命令 |
| [commands.md](./commands.md) | 会话 `/` 执行指令表：触发、行为模板、示例与维护约定（A-06） |
| [todo.md](./todo.md) | 开发任务清单：自身欠账（表 A）与对标 ZCode 的待开发项（表 B），按阶段排序、带验收标准 |

## 快速开始

### 桌面端（`desktop/`，当前主战场）

```bash
cd desktop
npm install            # 首次安装（npm workspaces：apps/desktop + packages/ui）
npm run tauri:dev      # 开发运行（自动拉起 vite 5183 + cargo run，热重载）
npm run build          # 仅前端构建（tsc -b + vite build）
npm run typecheck      # 类型检查
npm test               # 前端纯函数单测（Vitest，Node 环境）
npm run tauri:build    # 打包 NSIS 安装包
```

数据落位：应用运行目录下的 `cache/`（SQLite / Tantivy / MonaVec / 文档副本 / webview），详见 [architecture.md §6.2](./architecture.md#62-数据与目录约束)。

### 原型 web 版（`prototype/`，UI 权威参考）

```bash
cd prototype
npm install
npm run dev            # 启动 web 原型（turbo → vite，默认 http://localhost:5173）
npm run icons          # 清洗 resource/icons → apps/web/src/assets/brand-icons
```

> 注意：vite dev server 有进程锁（同项目仅允许一个 dev 进程）；桌面端 dev 端口为 5183，可与原型 5173 并行。

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run tauri:dev`（desktop/） | 桌面端开发运行（vite HMR + Rust 增量编译） |
| `npm run typecheck`（desktop/） | 前端类型检查（ui + desktop 两包，与 CI 同命令） |
| `npm run lint`（desktop/） | 前端 ESLint（ui + desktop 两包，与 CI 同命令） |
| `npm test`（desktop/） | 前端纯函数单测（Vitest Node 环境，6 文件 / 52 项，与 CI 同命令） |
| `npm run build`（desktop/） | 前端构建（含类型检查） |
| `cargo test`（desktop/apps/desktop/src-tauri/） | 后端单元测试（分词 / 索引 / 切片） |
| `npm run dev`（prototype/） | 原型 web 版（turbo 编排，端口 5173） |
| `node scripts/clean-icons.mjs --only a,b`（prototype/） | 只清洗指定图标 |

CI 门禁：`.github/workflows/ci.yml` —— main 分支 push / PR 自动执行四件套（typecheck / lint / test / build 在 ubuntu-latest，`cargo test` 在 windows-latest），docs / prototype 改动不触发。
