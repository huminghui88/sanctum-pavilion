# 执行指令（`/` 指令）

> 适用范围：会话输入框的 `/` 指令（A-06）。目标是让每条指令都有**可观察的工作方式**，
> 而不是只把指令名拼进请求文案。

## 机制

1. 输入框选中（或手打）`/token` 后，`composer-context.ts` 把它解析成消息 ref
   （`kind: "command"`，携带稳定 id，如 `cmd-review`）并随消息持久化。
2. 发送时前端只做两件事：把 ref 渲染成「执行指令：审查代码」上下文行；
   `/compact` 在发送前本地执行并从文本移除（先压缩，再发送剩余文本）。
3. 后端轮首读取**最后一条 user 消息**的 command refs：命中
   `agent/commands.rs` 的内置模板时，把渲染好的「# 当前执行指令」段注入本轮系统
   提示词（只影响当前轮，历史轮不重复注入）。
4. 用户参数 = 第一个指令 token 之后的文本（剔除其它指令 token）；未提供时为
   「（未提供）」，模板会给出默认范围或要求用 `ask_user_question` 询问。
5. 模板只补充工作方式，**不覆盖**安全、审批、计划模式与交付文件契约；指令不能
   绕过权限规则（与 ZCode 自定义指令的权限边界一致）。

### ZCode 依据

- 内置 prompt 型命令（`/init`、`/workflow`）由 bootstrap 展开成完整提示词后进入
  普通 runtime turn，`$ARGUMENTS` 替换用户参数（
  `apps/zcode-cli/packages/bootstrap/src/builtin-prompt-command.ts`）。
- 自定义指令是 Markdown prompt 模板：正文作为 hidden model-visible command
  context 影响下一轮，`$ARGUMENTS` / `$1` / `$2` 替换；权限、计划模式、审批不被
  命令绕过（`docs/design/v2/custom-commands.md`）。
- 方寸阁裁剪：不引入用户自定义指令文件 / `allowed-tools` / 模型覆盖；内置模板由
  后端权威维护（`agent/commands.rs`），前端只保留展示元数据（名称 / 描述 / 图标）。

## 指令表

| 指令 | 触发 | 行为（模板要点） | 示例 |
| --- | --- | --- | --- |
| `/review` | `/review [范围]` | 只读审查；默认看未提交改动；按「严重级别｜文件:行号｜问题｜修复建议」输出，不修改文件 | `/review src/agent/` |
| `/fix` | `/fix [问题]` | 复现 / 确认根因 → 最小修复 → 运行相关验证；未描述时从对话 / 报错 / 改动推断，仍无法确定才询问 | `/fix Windows 下索引偶发拒绝访问` |
| `/test` | `/test [目标]` | 读现有测试框架与风格 → 覆盖正常 / 边界 / 错误 / 回归 → 运行并如实报告 | `/test src/lib/composer-context.ts` |
| `/refactor` | `/refactor [目标]` | 先建行为基线 → 小步重构（不混功能变更）→ 跑基线验证 | `/refactor 权限规则匹配` |
| `/doc` | `/doc [目标]` | 只写代码可证实的行为；用途 / 用法 / 参数 / 边界 / 示例；写入 docs 并引用路径 | `/doc permissions.rs` |
| `/summary` | `/summary [材料]` | 结论 → ≤7 条要点 → 决策 / 待办 → 未决问题；不补充材料外事实 | `/summary 这份会议纪要` |
| `/polish` | `/polish [文本]` | 保事实 / 数字 / 链接 / 结构；优化表达；默认只输出润色后正文 | `/polish 这段发布说明` |
| `/commit` | `/commit [补充]` | 查看 git status/diff → 只暂存相关文件 → Conventional Commits 中文信息 → `git commit`（不 push） | `/commit 修复权限规则竞态` |
| `/run` | `/run <命令>` | 直接 `run_command` 执行并保留 stdout/stderr/退出码；未给命令先询问 | `/run cargo test --lib permissions` |
| `/goal` | `/goal <目标>` | 复述可验收目标 → `todo_write` 清单（≤7 项，首项 in_progress）→ 写完成标准并推进 | `/goal 完成 B-13 收口` |
| `/workflow` | `/workflow <任务>` | 拆有序步骤 → `todo_write` → 逐步执行与验证；明确不启动子代理 / 动态工作流 | `/workflow 迁移设置页到新组件` |
| `/compact` | `/compact`（后随文本可继续发送） | 前端本地压缩历史（模型摘要），不进入本轮指令模板；可与剩余文本组合 | `/compact 继续优化登录页` |

## 示例

```text
/review src/agent/loop.rs
→ 注入「/review 审查代码」模板：先跑 git status / git diff（未提交时），
  按严重级别输出发现；默认不写文件。

/run git status --short
→ 注入「/run 运行命令」模板：直接调用 run_command，汇报输出与退出码。

/fix 测试在 Windows 上偶发超时
→ 注入「/fix 修复问题」模板：复现 / 定位根因 → 最小修复 → 跑相关测试。

/commit 修复权限规则竞态
→ 注入「/commit 生成提交」模板：看 diff → 只暂存相关文件 → 写提交信息 →
  执行 git commit（不 push），报告 hash。
```

## 维护约定

- 新增 / 删除指令时同时改三处：`lib/composer-context.ts`（展示元数据）、
  `agent/commands.rs`（模板 + 单测）、本文档表格。
- `/compact` 是前端本地行为，不进入 `agent/commands.rs`；新增本地指令同理。
- 模板必须包含 `{args}` 占位（单测守护），并写明未提供参数时的默认范围或
  询问策略；不允许出现「只把指令名拼进请求文案」的空指令。
- 指令长度：系统提示词每轮重建，模板应保持精炼（一事一模板，不写百科）。
