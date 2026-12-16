import type {
  ChatMessage,
  Mode,
  Project,
  Provider,
  Session,
} from "./types"
import { applyThinkingPreset } from "./model-thinking"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** 富格式演示回复：覆盖公式 / 表格 / 任务列表 / Mermaid / HTML 预览 / 图片等会话支持的格式 */
const richFormatDemo = [
  "已完成检索方案的整理，以下是**完整设计**（含公式、图表与页面示意）：",
  "",
  "## 1. 召回质量评估",
  "",
  "相关性的量化口径：当 $T \\ll T_{max}$ 时按截断秩统计，整体召回率定义为：",
  "",
  "$$R = \\frac{TP}{TP + FN} \\approx \\sum_{k=1}^{K} \\frac{rel(k)}{N}$$",
  "",
  "括号定界符同样支持：行内 \\(a^2 + b^2 = c^2\\) 与块级 \\[…\\]，例如：",
  "",
  "\\[ \\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2} \\]",
  "",
  "~~旧版按 topK 直接截断~~ 已改为受上下文余量约束的动态装载。",
  "",
  "## 2. 切片策略对比",
  "",
  "| 策略 | 父切片上限 | 子切片上限 | 适用场景 |",
  "| --- | --- | --- | --- |",
  "| 通用文档切片 | 1K | 256 | 手册、说明类 |",
  "| 长文档切片 | 4K | 512 | 白皮书、报告 |",
  "",
  "## 3. 检索流程",
  "",
  "```mermaid",
  "graph TD",
  "  A[文档导入] --> B{自动解析}",
  "  B -->|成功| C[父子切片]",
  "  B -->|失败| D[标记失败并重试]",
  "  C --> E[向量化入库]",
  "  E --> F[会话召回]",
  "```",
  "",
  "## 4. 落地页面示意",
  "",
  "```html",
  "<!DOCTYPE html>",
  "<html><body style='font-family:sans-serif;background:#f2f5fb;margin:0'>",
  "  <div style='padding:16px'>",
  "    <h2 style='margin:0 0 8px;color:#2b3350'>切片管理</h2>",
  "    <p style='margin:0;color:#5a6480'>486 个切片已全部启用，参与知识库召回</p>",
  "    <div style='margin-top:10px;display:inline-block;background:#5f8dff;color:#fff;padding:6px 14px;border-radius:999px;font-size:13px'>预览切片</div>",
  "  </div>",
  "</body></html>",
  "```",
  "",
  "## 5. 待办清单",
  "",
  "- [x] 实体抽取与关系建模",
  "- [x] 召回预算动态计算",
  "- [ ] 多跳推理（放到 P1）",
  "- [ ] 可视化编辑",
  "",
  "> 架构总览见下图：![架构示意](data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='160'%20height='72'%3E%3Crect%20width='160'%20height='72'%20rx='12'%20fill='%235f8dff'/%3E%3Crect%20x='16'%20y='16'%20width='128'%20height='40'%20rx='8'%20fill='%23ffffff'%20opacity='0.28'/%3E%3C/svg%3E)",
  "",
  "详细设计文档参考 [知识大脑白皮书](https://modelscope.cn)。",
].join("\n")

/** 演示消息（仅初始 mock；真实对话的消息随会话持久化于 localStorage） */
const demoMessages: Record<string, ChatMessage[]> = {
  "s-101": [
    {
      id: "m-101-1",
      role: "user",
      content: "知识图谱的 P0 阶段应该包含哪些能力？帮我列一个最小可用清单。",
      status: "done",
      createdAt: Date.now() - 2 * HOUR - 320_000,
    },
    {
      id: "m-101-2",
      role: "assistant",
      modelLabel: "GLM-5.4",
      modelProvider: "BigModel",
      content:
        "P0 阶段建议聚焦「能用」而非「全面」，最小可用清单如下：\n\n1. **实体抽取**：从 Markdown 文档中识别人物、组织、概念等实体\n2. **关系建模**：先定义 3~5 种核心关系（属于 / 引用 / 关联）\n3. **图存储**：用 SQLite 邻接表起步，不上图数据库\n4. **基础查询**：一跳邻居查询 + 全文检索\n\n> 暂不建议做的：多跳推理、可视化编辑、自动本体学习 —— 这些放到 P1。\n\n需要我基于这个清单拆分开发任务吗？",
      status: "done",
      createdAt: Date.now() - 2 * HOUR - 300_000,
      stats: {
        inputTokens: 213,
        outputTokens: 186,
        latencyMs: 1240,
        durationMs: 4820,
        throughput: 38.6,
        approx: false,
      },
    },
    {
      id: "m-101-3",
      role: "assistant",
      modelLabel: "GLM-5.4",
      modelProvider: "BigModel",
      content: richFormatDemo,
      status: "done",
      createdAt: Date.now() - 2 * HOUR - 240_000,
      stats: {
        inputTokens: 402,
        outputTokens: 683,
        latencyMs: 1520,
        durationMs: 8930,
        throughput: 76.5,
        approx: false,
      },
    },
  ],
  "s-401": [
    {
      id: "m-401-1",
      role: "user",
      content: "用 React + Tailwind 做桌面端主页，侧栏和会话区的布局怎么分配比较合理？",
      status: "done",
      createdAt: Date.now() - 30 * MINUTE - 90_000,
    },
    {
      id: "m-401-2",
      role: "assistant",
      modelLabel: "GLM-5.4",
      modelProvider: "BigModel",
      content:
        "推荐「固定侧栏 + 弹性主区」的两栏结构：\n\n- 侧栏固定 `272px`，收起后保留 48px 窄条\n- 主区 `flex-1 min-w-0`，内容居中限宽\n\n```css\n.workbench { display: flex; gap: 12px; padding: 12px; }\n.sidebar { width: 272px; flex-shrink: 0; }\n.main { flex: 1; min-width: 0; }\n```\n\n关键点是主区内容记得加 `min-w-0`，否则长标题会把侧栏挤出窗口。",
      status: "done",
      createdAt: Date.now() - 30 * MINUTE - 60_000,
      stats: {
        inputTokens: 156,
        outputTokens: 142,
        latencyMs: 890,
        durationMs: 3150,
        throughput: 45.1,
        approx: false,
      },
    },
  ],
}

export const initialSessions: Session[] = [
  {
    id: "s-101",
    title: "知识图谱 P0 阶段开发",
    projectId: "knowledge-base",
    updatedAt: Date.now() - 2 * HOUR,
    status: "idle",
    messages: demoMessages["s-101"] ?? [],
  },
  {
    id: "s-102",
    title: "MarkdownChunker 拆分器边界问题",
    projectId: "knowledge-base",
    updatedAt: Date.now() - 26 * HOUR,
    status: "idle",
    messages: [],
  },
  {
    id: "s-103",
    title: "规划知识库知识图谱实现方案",
    projectId: "knowledge-base",
    updatedAt: Date.now() - 3 * DAY,
    status: "idle",
    messages: [],
  },
  {
    id: "s-201",
    title: "ECharts 暗黑主题玻璃质感适配",
    projectId: "data-board",
    updatedAt: Date.now() - 5 * HOUR,
    status: "idle",
    messages: [],
  },
  {
    id: "s-301",
    title: "整理本月待办与阅读清单",
    projectId: "life-checklist",
    updatedAt: Date.now() - 12 * MINUTE,
    status: "idle",
    messages: [],
  },
  {
    id: "s-401",
    title: "主页工作区原型搭建",
    projectId: null,
    updatedAt: Date.now() - 30 * MINUTE,
    status: "idle",
    messages: demoMessages["s-401"] ?? [],
  },
]

/** 原型 mock 数据：数据契约见 docs/design/homepage.md §7 */
export const initialProjects: Project[] = [
  {
    id: "sanctum-pavilion",
    name: "sanctum-pavilion",
    icon: "project",
    folders: [{ path: "D:\\projects\\gitee\\sanctum-pavilion", primary: true }],
  },
  {
    id: "knowledge-base",
    name: "个人知识库",
    icon: "knowledge_base",
    folders: [
      { path: "D:\\workspace\\knowledge-base", primary: true },
      { path: "D:\\workspace\\knowledge-notes", primary: false },
    ],
    /** 关联知识库：会话检索「产品资料库」（切片停用/启用的召回联动演示） */
    knowledgeBaseIds: ["kb-product"],
  },
  {
    id: "data-board",
    name: "数据看板",
    icon: "echart",
    folders: [{ path: "D:\\workspace\\data-board", primary: true }],
  },
  {
    id: "life-checklist",
    name: "生活清单",
    icon: "checklist",
    folders: [{ path: "D:\\workspace\\life", primary: true }],
  },
]

export const permissionModes: Mode[] = [
  { id: "confirm", name: "变更前确认", desc: "改文件前先问我" },
  { id: "auto", name: "自主模式", desc: "有风险时才询问" },
  { id: "full", name: "完全访问", desc: "减少确认次数" },
]

/**
 * 为模型配置附加按家族识别的默认思考强度配置与映射（识别不到时原样返回）。
 * 泛型保留调用处的完整模型字段（含 id）。
 */
function withThinkingPreset<M extends { modelId: string }>(model: M, baseUrl?: string): M {
  return { ...model, ...applyThinkingPreset(model.modelId, baseUrl) }
}

/** 初始供应商（原型阶段不区分内置/自定义，接入配置按需填写） */
export const initialProviders: Provider[] = [
  {
    id: "bigmodel",
    name: "BigModel",
    color: "#7c92ff",
    enabled: true,
    models: [
      withThinkingPreset(
        {
          id: "glm-5.4",
          modelId: "GLM-5.4",
          category: "vlm" as const,
          tag: "旗舰" as const,
          contextWindow: 128_000,
          maxOutput: 32_000,
          enabled: true,
          inputTypes: ["text", "image"],
          capabilities: ["structured-output", "system-message"],
        },
        "https://open.bigmodel.cn/api/paas/v4"
      ),
      withThinkingPreset(
        {
          id: "glm-5-turbo",
          modelId: "GLM-5-Turbo",
          category: "llm" as const,
          contextWindow: 128_000,
          enabled: true,
          inputTypes: ["text"],
          capabilities: ["system-message"],
        },
        "https://open.bigmodel.cn/api/paas/v4"
      ),
      withThinkingPreset(
        {
          id: "glm-4.6",
          modelId: "GLM-4.6",
          category: "llm" as const,
          contextWindow: 128_000,
          enabled: false,
          inputTypes: ["text"],
          capabilities: [],
        },
        "https://open.bigmodel.cn/api/paas/v4"
      ),
      {
        id: "embedding-4",
        modelId: "Embedding-4",
        category: "embedding" as const,
        enabled: false,
        embeddingModality: "text" as const,
        dimensions: 2048,
        maxInput: 8192,
        maxBatch: 64,
      },
      {
        id: "rerank-2",
        modelId: "Rerank-2.0",
        category: "reranker" as const,
        enabled: false,
        maxInput: 8192,
        maxBatch: 32,
      },
    ],
  },
  {
    id: "aliyun",
    name: "阿里云百炼",
    color: "#ff7845",
    enabled: true,
    models: [
      withThinkingPreset(
        {
          id: "qwen3.8-flash-next",
          modelId: "Qwen/Qwen3.8-Flash-Next",
          category: "vlm" as const,
          tag: "最新" as const,
          contextWindow: 1_000_000,
          enabled: true,
          inputTypes: ["text", "image", "video"],
          capabilities: ["structured-output", "system-message"],
        },
        "https://dashscope.aliyuncs.com/compatible-mode/v1"
      ),
      withThinkingPreset(
        {
          id: "qwen3.5-72b",
          modelId: "Qwen/Qwen3.5-72B",
          category: "llm" as const,
          contextWindow: 128_000,
          enabled: true,
          inputTypes: ["text"],
          capabilities: ["system-message"],
        },
        "https://dashscope.aliyuncs.com/compatible-mode/v1"
      ),
      {
        id: "gte-rerank-v2",
        modelId: "GTE-Rerank-V2",
        category: "reranker" as const,
        enabled: false,
        maxInput: 8192,
        maxBatch: 16,
      },
    ],
  },
  {
    id: "modelscope",
    name: "魔塔部署",
    color: "#8f6bff",
    enabled: true,
    models: [
      withThinkingPreset({
        id: "qwen3.5-4b-kimi",
        modelId: "hyb0429/Qwen3.5-4B-KIMI-Deep",
        category: "llm" as const,
        contextWindow: 64_000,
        enabled: true,
        inputTypes: ["text"],
        capabilities: [],
      }),
    ],
  },
  {
    id: "local",
    name: "本地模型",
    color: "#3ddc97",
    enabled: true,
    models: [
      withThinkingPreset({
        id: "ollama-llama4",
        modelId: "ollama/llama4-8b",
        category: "llm" as const,
        contextWindow: 32_000,
        enabled: true,
        inputTypes: ["text"],
        capabilities: [],
      }),
    ],
  },
  {
    id: "ai-server",
    name: "AI 生产服务器",
    color: "#54c1ff",
    enabled: true,
    // 演示地址用 RFC5737 保留网段（192.0.2.0/24），避免 mock 带真实内网地址
    baseUrl: "http://192.0.2.10:11020/v1",
    apiFormat: "chat-completions" as const,
    apiKey: "",
    models: [
      withThinkingPreset(
        {
          id: "qwen3.5",
          modelId: "Qwen3.5",
          category: "vlm" as const,
          contextWindow: 32_768,
          maxOutput: 16_000,
          enabled: true,
          inputTypes: ["text", "image", "video"],
          capabilities: ["structured-output"],
        },
        "http://192.0.2.10:11020/v1"
      ),
    ],
  },
]

export const defaultComposer = {
  projectId: null,
  // 出厂默认「手动确认」：完全访问涉及文件 / 命令 / 网络风险，应由用户显式开启
  mode: "confirm" as const,
  plan: false,
  providerId: "bigmodel",
  modelId: "glm-5.4",
  thinking: "",
}
