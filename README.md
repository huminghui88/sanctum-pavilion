# 方寸阁 · Sanctum Pavilion

简体中文 | [English](./README.en.md)

> 一间只占方寸的个人 AI 工作台。地方不大，能装下综合能力；名字很雅，代码和承诺都尽量严谨。

方寸阁是一款**以「任务（会话）」为中心**的个人 AI 桌面工作台（Tauri 2 + React 19 + Rust）：把大模型对话、智能体工具调用、本地知识库检索与文件 / 命令执行收进同一个对话循环——模型自己决定读哪个文件、跑哪条命令、检索哪些知识库，每一步都可审计、可审批、可中断。数据全部留在本地。

## ✨ 核心特性

- 💬 **真实流式对话** —— OpenAI 兼容与 Anthropic 双协议 SSE，思考过程实时呈现；每档独立推理强度映射（GLM / Qwen / DeepSeek 等的思考开关真正可控），token 用量与上下文进度统计。
- 🤖 **智能体工具循环** —— 单一 while 循环：模型自主调用文件读写、命令执行、知识库检索、技能装载、任务清单、计划模式等工具，工具结果回填同一份对话历史；三级风险分类 + HITL 审批闸门（确认 / 自动 / 完全访问三档权限模式）。
- 📚 **本地知识库（知识大脑）** —— 多格式摄入（md / txt / html / docx / xlsx / pptx / pdf），父子两级切片；中文双元分词全文检索（Tantivy）+ 向量检索（MonaVec）加权 RRF 融合，可选 Reranker 重排；无关查询零命中的相关性红线。
- 🧩 **扩展体系** —— 专家（领域 Agent）、技能（SKILL.md，手动导入 .md / zip 技能包，会话内由模型按需装载）、MCP 服务器管理。
- 🎨 **「墨与朱」设计语言** —— 暗黑「玄墨」/ 明亮「宣纸」/ 跟随系统三态主题，叠加焦糖 / 纯色 / 森林三套个性化配色；宋体标题、朱砂点缀、液态玻璃令牌体系。
- 💾 **本地优先** —— 全部数据落在可迁移的「存储根」（SQLite + 文件副本 + 可重建缓存），不依赖任何云端账号；改存储路径即一次完整数据迁移。

## 🧱 技术栈

| 层 | 选型 |
| --- | --- |
| 桌面壳 | Tauri 2（Rust 后端：持久化 / 检索 / 供应商 HTTP 的唯一执行者） |
| 前端 | React 19 + TypeScript（strict） |
| 构建 | Vite + npm workspaces + Turborepo（monorepo） |
| 样式 | Tailwind CSS 4（CSS-first）+ radix-ui / shadcn 组件约定 |
| 存储与检索 | SQLite（WAL）+ Tantivy（全文）+ MonaVec（向量） |
| 图标与字体 | lucide-react + iconfont 品牌图标；Inter + 思源宋体 |

## 📁 仓库结构

```
sanctum-pavilion/
├── desktop/              # 桌面端（Tauri 2，当前主力开发）
│   ├── apps/desktop/     #   应用包（React 前端 + src-tauri Rust 后端）
│   └── packages/ui/      #   共享 UI 包（shadcn 风格组件 + 设计令牌单一事实源）
├── prototype/            # Web 原型（UI 与交互的权威参考，保持不动）
│   ├── apps/web/         #   原型应用（Vite dev 端口 5173）
│   └── packages/ui/
├── docs/
│   ├── design/           # 设计文档：「墨与朱」设计语言、主页工作区设计
│   └── develop/          # 开发文档：完整架构说明、开发变更记录
└── resource/             # 品牌图标源文件（iconfont 清洗管道的输入）
```

## 🚀 快速开始

### 环境要求

- [Node.js](https://nodejs.org/) ≥ 20.19
- [Rust](https://www.rust-lang.org/tools/install)（桌面端需要；Windows 需 MSVC 构建工具与 WebView2）

### 桌面端（`desktop/`）

```bash
cd desktop
npm install
npm run tauri:dev      # 开发运行（自动拉起 Vite 5183 + cargo run，热重载）
npm run build          # 仅前端构建（tsc + vite build）
npm run typecheck      # 类型检查
npm run tauri:build    # 打包 NSIS 安装包
```

> 在 `desktop/apps/desktop/src-tauri/` 下可运行 `cargo test` 执行后端单元测试（分词 / 索引 / 切片）。

### Web 原型（`prototype/`）

```bash
cd prototype
npm install
npm run dev            # turbo → vite，默认 http://localhost:5173（与桌面端 5183 可并行）
```

## 📖 文档

| 文档 | 内容 |
| --- | --- |
| [架构说明](./docs/develop/architecture.md) | 技术栈、monorepo 结构、状态管理、检索管线、Tauri IPC 契约、UI 适配规范 |
| [设计语言](./docs/design/design-language.md) | 「墨与朱」：品牌、色彩、表面层次、排印、动效、图标体系 |
| [开发变更记录](./docs/develop/changelog.md) | 逐轮开发的目标、变更清单与验证结论 |

## 🗺️ 路线图

- [ ] 图片与扫描件 PDF 的 OCR / VLM 摄入
- [ ] MCP 真实握手并入工具注册表
- [ ] 轮内上下文压缩（长会话自动管理）

完整已知限制与下一步候选见 [架构说明 §8](./docs/develop/architecture.md#8-已知限制--遗留)。

## 🤝 参与贡献

1. Fork 本仓库，新建特性分支（如 `feat/xxx`、`fix/xxx`）
2. 提交代码（提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/)，如 `feat(web): 新增轻量 Markdown 渲染组件`）
3. 提 PR 前自查：`npm run typecheck` 通过；新增 UI 对照[架构说明 §7](./docs/develop/architecture.md#7-ui-开发注意要点窗口尺寸适配规范)的窗口适配清单逐条核对
4. 新建 Pull Request

## 📄 许可证

[MIT](./LICENSE) © 2026 胡明辉

---

简体中文 | [English](./README.en.md)
