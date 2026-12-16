# Sanctum Pavilion · 方寸阁

[简体中文](./README.md) | English

> A personal AI workbench that takes up no more than a square inch. Small room, full-range capability; an elegant name, with code and promises kept rigorous.

Sanctum Pavilion (方寸阁) is a personal AI desktop workbench organized around **tasks (sessions)** — built on Tauri 2 + React 19 + Rust. It folds LLM chat, agentic tool calling, local knowledge-base retrieval, and file / command execution into a single conversation loop: the model itself decides which file to read, which command to run, and which knowledge bases to search — every step auditable, approvable, and interruptible. All data stays on your machine.

## ✨ Features

- 💬 **Real streaming chat** — OpenAI-compatible and Anthropic dual-protocol SSE with live reasoning output; per-level reasoning-intensity mappings (so the thinking switch really works for GLM / Qwen / DeepSeek, etc.), token usage and context-window progress stats.
- 🤖 **Agentic tool loop** — a single while loop: the model autonomously calls file read/write, command execution, knowledge-base search, skill loading, task lists, and plan mode; results are fed back into the same conversation history. Three-tier risk classification plus a HITL approval gate (confirm / auto / full-access permission modes).
- 📚 **Local knowledge base** — multi-format ingestion (md / txt / html / docx / xlsx / pptx / pdf) with two-level parent-child chunking; CJK bigram full-text search (Tantivy) + vector search (MonaVec) fused via weighted RRF, optional reranker, and a relevance red line that returns zero hits for irrelevant queries instead of noise.
- 🧩 **Extensions** — experts (domain agents), skills (SKILL.md, manual import of .md / zip packages, loaded on demand by the model in sessions), and MCP server management.
- 🎨 **"Ink & Vermilion" design language** — dark "Ink" / light "Rice Paper" / system themes, layered with three accent palettes (Caramel / Mono / Forest); serif display type, vermilion accents, and a liquid-glass design-token system.
- 💾 **Local-first** — everything lives under a portable storage root (SQLite + file copies + rebuildable caches); no cloud account required, and changing the storage path performs a full data migration.

## 🧱 Tech Stack

| Layer | Choice |
| --- | --- |
| Desktop shell | Tauri 2 (Rust backend as the sole executor of persistence / retrieval / provider HTTP) |
| Frontend | React 19 + TypeScript (strict) |
| Build | Vite + npm workspaces + Turborepo (monorepo) |
| Styling | Tailwind CSS 4 (CSS-first) + radix-ui / shadcn component conventions |
| Storage & retrieval | SQLite (WAL) + Tantivy (full-text) + MonaVec (vector) |
| Icons & fonts | lucide-react + iconfont brand icons; Inter + Noto Serif SC |

## 📁 Repository Layout

```
sanctum-pavilion/
├── desktop/              # Desktop app (Tauri 2, primary development)
│   ├── apps/desktop/     #   App package (React frontend + src-tauri Rust backend)
│   └── packages/ui/      #   Shared UI package (shadcn-style components + design tokens)
├── prototype/            # Web prototype (authoritative UI/interaction reference, kept stable)
│   ├── apps/web/         #   Prototype app (Vite dev server on port 5173)
│   └── packages/ui/
├── docs/
│   ├── design/           # Design docs: "Ink & Vermilion" design language, homepage workspace
│   └── develop/          # Development docs: full architecture, changelog
└── resource/             # Brand icon sources (input of the iconfont cleaning pipeline)
```

## 🚀 Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) ≥ 20.19
- [Rust](https://www.rust-lang.org/tools/install) (required for the desktop app; on Windows you also need the MSVC build tools and WebView2)

### Desktop app (`desktop/`)

```bash
cd desktop
npm install
npm run tauri:dev      # Dev run (spawns Vite on 5183 + cargo run, with hot reload)
npm run build          # Frontend build only (tsc + vite build)
npm run typecheck      # Type checking
npm run tauri:build    # Package the NSIS installer
```

> Run `cargo test` in `desktop/apps/desktop/src-tauri/` for backend unit tests (tokenization / indexing / chunking).

### Web prototype (`prototype/`)

```bash
cd prototype
npm install
npm run dev            # turbo → vite, http://localhost:5173 by default (can run alongside the desktop dev port 5183)
```

## 📖 Documentation

| Doc | Contents |
| --- | --- |
| [Architecture](./docs/develop/architecture.md) | Tech stack, monorepo layout, state management, retrieval pipeline, Tauri IPC contract, UI adaptation rules |
| [Design language](./docs/design/design-language.md) | "Ink & Vermilion": brand, color, surface layers, typography, motion, iconography |
| [Development changelog](./docs/develop/changelog.md) | Per-round goals, change lists, and verification results |

> Note: the docs are currently written in Chinese; this README serves as the English overview.

## 🗺️ Roadmap

- [ ] OCR / VLM ingestion for images and scanned PDFs
- [ ] Real MCP handshake wired into the tool registry
- [ ] In-round context compression (automatic long-session management)

See [Architecture §8](./docs/develop/architecture.md#8-已知限制--遗留) for the full list of known limitations and next-step candidates.

## 🤝 Contributing

1. Fork the repository and create a feature branch (e.g. `feat/xxx`, `fix/xxx`)
2. Commit your changes (commit messages follow [Conventional Commits](https://www.conventionalcommits.org/), e.g. `feat(web): add lightweight Markdown renderer`)
3. Before opening a PR: `npm run typecheck` must pass; for new UI, check every item of the window-adaptation checklist in [Architecture §7](./docs/develop/architecture.md#7-ui-开发注意要点窗口尺寸适配规范)
4. Create a Pull Request

## 📄 License

[MIT](./LICENSE) © 2026 胡明辉

---

[简体中文](./README.md) | English
