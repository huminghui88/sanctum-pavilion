//! 执行指令（A-06）：`/` 指令 → 本轮系统提示词里的工作方式模板。
//!
//! 对标 ZCode 的两类指令（`docs/design/v2/commands.md` / `custom-commands.md`）：
//! - 内置 prompt 型命令（`/init`、`/workflow`）由 bootstrap 展开成完整提示词后进入
//!   普通 runtime turn（`$ARGUMENTS` 替换）；
//! - 自定义命令是 Markdown prompt 模板，正文作为「hidden model-visible command
//!   context」影响下一轮，权限 / 计划模式 / 审批规则不被命令绕过。
//!
//! 方寸阁裁剪：不引入用户自定义命令文件，先把内置 `/` 指令收敛为**后端权威模板**
//! （前端只维护展示元数据）。本轮最后一条 user 消息携带 command ref 时，循环把它
//! 渲染为系统提示词「# 当前执行指令」段；`/compact` 是前端本地压缩，不进本表。

use serde_json::Value;

/// 一条执行指令的模板定义（id 与前端 `EXEC_COMMANDS` 对齐）
pub struct CommandSpec {
    /// 前端稳定 id（`cmd-review` 等，随消息 refs 跨 IPC）
    pub id: &'static str,
    /// 输入 token（`/review` 的 `review`）
    pub token: &'static str,
    /// 中文展示名（与前端一致）
    pub title: &'static str,
    /// 模板正文；`{args}` 在渲染时替换为用户参数（未提供时为「（未提供）」）
    pub template: &'static str,
}

/// 内置指令表（不含 `/compact`：它在发送前由前端本地执行并从文本中移除）。
///
/// 裁决口径（A-06）：每条都对应一种可观察的工作方式，不保留「只把指令名拼进
/// 文案」的空指令；`goal` / `workflow` 明确映射到 todo 清单与分步执行，不承诺
/// 本应用不存在的会话目标状态或动态工作流能力。
pub const COMMANDS: &[CommandSpec] = &[
    CommandSpec {
        id: "cmd-review",
        token: "review",
        title: "审查代码",
        template: "- 目标：审查指定范围（默认当前未提交改动），输出可执行的问题清单，不修改文件。\n- 范围：{args}（未提供时，有工作区就先运行 git status / git diff（只读）查看未提交改动，没有改动则审查最近对话涉及的文件）。\n- 检查维度：正确性与边界、错误处理、安全风险、并发与资源、性能、可维护性与测试缺口。\n- 每条发现按「严重级别（高/中/低）｜文件:行号｜问题｜修复建议」输出；无法确认的标「待确认」，不要编造代码事实。\n- 默认只读；除非用户明确要求，不写文件、不改代码。",
    },
    CommandSpec {
        id: "cmd-fix",
        token: "fix",
        title: "修复问题",
        template: "- 目标：定位根因并完成最小修复，然后验证。\n- 问题：{args}（未提供时从最近对话 / 报错 / 未提交改动中确定；仍无法确定就用 ask_user_question 询问，不要猜）。\n- 先复现或确认问题（读代码、看报错、必要时运行只读命令），用证据收敛根因，不要直接猜改。\n- 修改前先 read_file；改动保持最小范围，不做顺手重构；根因确实在别处时先说明再扩大范围。\n- 修复后运行最相关的验证（测试 / 构建 / 复现命令）；失败继续诊断，不要把未验证的改动说成已修复。\n- 汇报：根因、改动文件、验证方式与结果、剩余风险。",
    },
    CommandSpec {
        id: "cmd-test",
        token: "test",
        title: "生成测试",
        template: "- 目标：为 {args}（未提供时取最近改动或当前对话涉及的目标）补齐有价值的测试并运行。\n- 先读被测代码与现有测试，确认框架与运行命令（package.json / Cargo.toml / 现有测试文件），遵循既有风格。\n- 覆盖正常路径、边界条件、错误路径与本次改动的回归点；不要写只断言实现细节的脆弱测试。\n- 用项目既有命令运行测试；失败时区分「测试写错」与「代码有 bug」，如实报告。\n- 汇报新增 / 修改的测试文件与运行结果。",
    },
    CommandSpec {
        id: "cmd-refactor",
        token: "refactor",
        title: "重构代码",
        template: "- 目标：在不改变外部行为的前提下，优化 {args}（未提供时取最近改动或当前对话涉及的目标）的结构、命名与重复。\n- 先建立行为基线：运行现有测试或最相关的验证命令；没有覆盖时先补最小守护测试，或明确标注风险。\n- 小步修改，每一步保持可编译 / 可运行；不混入功能变更与无意义的格式化噪声。\n- 完成后运行基线验证，说明结构调整与「行为不变」的依据。",
    },
    CommandSpec {
        id: "cmd-doc",
        token: "doc",
        title: "编写文档",
        template: "- 目标：为 {args}（未提供时取当前对话涉及的模块或入口）编写或更新文档。\n- 先读源码与现有 docs 结构，只写代码中能证实的 API、参数、返回值与行为；不编造不存在的接口。\n- 结构：用途 → 快速开始 / 用法 → 参数与返回 → 边界与错误 → 示例；示例必须可运行，伪代码要明确标注。\n- 文档写入合适的文件（遵循仓库现有 docs 布局），并在回答中引用路径。",
    },
    CommandSpec {
        id: "cmd-summary",
        token: "summary",
        title: "总结要点",
        template: "- 目标：把 {args}（未提供时取最近提供的材料 / 附件 / 对话）压缩成可行动的摘要。\n- 结构：一句话结论 → 关键要点（≤7 条）→ 决策与待办（有则列；原文给出负责人 / 截止时间时保留）→ 未决问题。\n- 只基于给定材料，不补充材料中没有的事实；数字、日期、专有名词保持原文。\n- 用户指定长度或格式时优先遵从。",
    },
    CommandSpec {
        id: "cmd-polish",
        token: "polish",
        title: "润色文案",
        template: "- 目标：润色 {args}（未提供时用 ask_user_question 请用户粘贴文本，不要自行编造）。\n- 保持事实、数字、日期、链接、专有名词与原有结构层级不变；不新增论点，不删减关键信息。\n- 优化语句通顺、逻辑衔接与语气一致，去除冗余；用户指定受众或语气时遵从。\n- 默认只输出润色后的正文；需要说明时在正文后用「改动说明」列出关键替换。",
    },
    CommandSpec {
        id: "cmd-commit",
        token: "commit",
        title: "生成提交",
        template: "- 目标：把当前改动整理成一次清晰的提交。\n- 先运行 git status 与 git diff（需要时 git diff --staged）看清范围；只暂存与本任务相关的文件，不夹带无关改动。\n- 提交信息用 Conventional Commits：type(scope): 摘要（中文摘要，与仓库历史一致），正文说明动机与影响。\n- 用户补充说明：{args}（未提供时按改动归纳，不要追问）。\n- 执行 git commit（不要 push、不要改写历史）；完成后报告提交 hash 与文件清单。\n- 没有可提交改动时明确告知，不要创建空提交；发现密钥 / 凭据 / 大体积无关文件时停下告知，不要提交。",
    },
    CommandSpec {
        id: "cmd-run",
        token: "run",
        title: "运行命令",
        template: "- 目标：执行用户给出的终端命令并汇报结果。\n- 命令：{args}\n- 未提供命令时用 ask_user_question 询问要执行什么，不要猜测或执行危险命令。\n- 直接调用 run_command 执行（不要只回答「你可以运行 …」）；工作目录遵循工具默认（第一个工作区根 / 会话临时工作区），用户指定 cwd 时按相对路径传入。\n- 保留关键输出（stdout / stderr / 退出码）；失败时给出下一步建议，不要静默重试有副作用的命令。\n- 危险命令仍按审批规则征求确认；被拒绝时按用户拒绝处理。",
    },
    CommandSpec {
        id: "cmd-goal",
        token: "goal",
        title: "设定目标",
        template: "- 目标：把用户本轮任务锚定为一个可验收的目标，并用任务清单跟踪。\n- 目标描述：{args}（未提供时从用户本轮正文中提炼；仍无法确定就用 ask_user_question 询问）。\n- 先用 todo_write 建立任务清单：每项是可验证的动作，最多 7 项；把第一项标为 in_progress。\n- 写明完成标准（什么算做完）与不做范围（避免扩张）；然后在工具面内开始推进第一项，随进度更新清单状态。\n- 每完成一项用 todo_write 更新；结束时逐项核对完成标准，未完成项如实说明。",
    },
    CommandSpec {
        id: "cmd-workflow",
        token: "workflow",
        title: "工作流",
        template: "- 目标：把任务拆成有序、可验证的步骤并逐步执行（不启动子代理 / 动态工作流，本应用不提供该能力）。\n- 任务：{args}（未提供时从用户本轮正文提炼；仍无法确定就用 ask_user_question 询问）。\n- 先用 todo_write 写出步骤清单（依赖顺序、每步的验证方式），再按清单顺序执行；一次只推进一项。\n- 每步完成后用最轻量的方式验证（读回文件 / 运行相关测试 / 检查输出），失败就修正再继续。\n- 最终汇报：完成步骤、产出文件路径、验证结果、未完成项与原因。",
    },
];

const EMPTY_ARGS: &str = "（未提供）";

/// 解析本轮最后一条 user 消息携带的执行指令，并渲染为系统提示词段落。
///
/// 只消费**本轮**（最后一条 user）的 command refs：指令随消息生效，历史轮不重复
/// 注入；`/compact` 由前端本地执行并在发送前移除，不会出现在这里。未知 id /
/// 无 refs / 非 user 消息均返回 None（旧前端天然兼容）。
pub fn section_for_turn(turns: &[Value]) -> Option<String> {
    let turn = turns.iter().rev().find(|turn| {
        turn.get("role").and_then(Value::as_str).unwrap_or("user") == "user"
    })?;
    let refs = turn.get("refs")?.as_array()?;
    let mut specs: Vec<&'static CommandSpec> = Vec::new();
    for item in refs {
        if item.get("kind").and_then(Value::as_str) != Some("command") {
            continue;
        }
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(spec) = COMMANDS.iter().find(|spec| spec.id == id) else {
            continue;
        };
        if !specs.iter().any(|seen| seen.id == spec.id) {
            specs.push(spec);
        }
    }
    if specs.is_empty() {
        return None;
    }

    let content = turn.get("content").and_then(Value::as_str).unwrap_or("");
    let args = extract_args(content, &specs);
    let args = if args.is_empty() {
        EMPTY_ARGS.to_string()
    } else {
        args
    };
    let mut sections = vec!["# 当前执行指令".to_string()];
    if specs.len() == 1 {
        sections.push(format!(
            "- 用户本轮通过 /{} 指令（{}）指定了工作方式；用户参数：{args}。\n- 本段只补充本轮工作方式，不覆盖安全、审批、计划模式与交付文件契约；冲突时以后者为准。",
            specs[0].token, specs[0].title
        ));
    } else {
        let names = specs
            .iter()
            .map(|spec| format!("/{}（{}）", spec.token, spec.title))
            .collect::<Vec<_>>()
            .join("、");
        sections.push(format!(
            "- 用户本轮指定了多个指令：{names}；按下列顺序协同执行，若彼此冲突以用户正文中的明确优先级为准。用户参数：{args}。\n- 本段只补充本轮工作方式，不覆盖安全、审批、计划模式与交付文件契约；冲突时以后者为准。"
        ));
    }
    for spec in specs {
        sections.push(format!(
            "## /{} {}\n{}",
            spec.token,
            spec.title,
            spec.template.replace("{args}", &args)
        ));
    }
    Some(sections.join("\n\n"))
}

/// 取第一个指令 token 之后的文本作为参数，并剔除其中其它指令 token。
/// token 必须位于行首 / 空白之后，且后随空白或结尾（与前端 tokenizer 同口径），
/// 避免把 `/reviewx`、URL 路径或邮箱误当成指令。
fn extract_args(content: &str, specs: &[&CommandSpec]) -> String {
    let Some((_, end)) = specs
        .iter()
        .filter_map(|spec| find_token(content, spec.token))
        .min_by_key(|(start, _)| *start)
    else {
        return String::new();
    };
    let mut tail = content[end..].to_string();
    loop {
        let hit = specs
            .iter()
            .filter_map(|spec| find_token(&tail, spec.token))
            .min_by_key(|(start, _)| *start);
        let Some((start, end)) = hit else {
            break;
        };
        tail.replace_range(start..end, "");
    }
    collapse_spaces(tail.trim())
}

/// 折叠连续空格 / Tab（保留换行结构）：剔除指令 token 后不留双空格
fn collapse_spaces(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last_space = false;
    for ch in text.chars() {
        if ch == ' ' || ch == '\t' {
            if !last_space {
                out.push(ch);
            }
            last_space = true;
        } else {
            out.push(ch);
            last_space = false;
        }
    }
    out
}

/// 定位 `/{token}`（带前后边界），返回字节范围
fn find_token(content: &str, token: &str) -> Option<(usize, usize)> {
    let needle = format!("/{token}");
    let mut from = 0;
    while let Some(offset) = content[from..].find(&needle) {
        let start = from + offset;
        let end = start + needle.len();
        let prev_ok = start == 0
            || content[..start]
                .chars()
                .next_back()
                .map(|ch| ch.is_whitespace())
                .unwrap_or(true);
        let next_ok = content[end..]
            .chars()
            .next()
            .map(|ch| ch.is_whitespace())
            .unwrap_or(true);
        if prev_ok && next_ok {
            return Some((start, end));
        }
        from = end;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn user_turn(content: &str, refs: Value) -> Value {
        json!({ "role": "user", "content": content, "refs": refs })
    }

    fn cmd_ref(id: &str) -> Value {
        json!({ "kind": "command", "id": id, "name": "x", "desc": "x" })
    }

    #[test]
    fn registry_covers_all_prompt_commands() {
        // 前端 12 条中 11 条走后端模板；compact 是前端本地行为
        let mut ids: Vec<&str> = COMMANDS.iter().map(|spec| spec.id).collect();
        ids.sort_unstable();
        assert_eq!(
            ids,
            vec![
                "cmd-commit",
                "cmd-doc",
                "cmd-fix",
                "cmd-goal",
                "cmd-polish",
                "cmd-refactor",
                "cmd-review",
                "cmd-run",
                "cmd-summary",
                "cmd-test",
                "cmd-workflow",
            ]
        );
        assert!(COMMANDS.iter().all(|spec| spec.template.contains("{args}")));
        assert!(
            COMMANDS.iter().all(|spec| !spec.token.is_empty() && !spec.title.is_empty()),
            "指令表不能有空条目"
        );
    }

    #[test]
    fn renders_section_for_last_user_turn_only() {
        let turns = vec![
            user_turn("旧的 /review", json!([cmd_ref("cmd-review")])),
            json!({ "role": "assistant", "content": "好的" }),
            user_turn("/test src/a.ts", json!([cmd_ref("cmd-test")])),
        ];
        let section = section_for_turn(&turns).expect("应渲染指令段");
        assert!(section.contains("# 当前执行指令"), "{section}");
        assert!(section.contains("## /test 生成测试"), "{section}");
        assert!(section.contains("src/a.ts"), "{section}");
        assert!(!section.contains("## /review"), "历史轮指令不重复注入：{section}");
    }

    #[test]
    fn extracts_args_after_token_and_strips_other_commands() {
        let turns = vec![user_turn(
            "请 /review src/ 并 /test src/a.ts",
            json!([cmd_ref("cmd-review"), cmd_ref("cmd-test")]),
        )];
        let section = section_for_turn(&turns).unwrap();
        // 两个指令都渲染，参数为第一个 token 之后、剔除其它指令 token 的文本
        assert!(section.contains("## /review 审查代码"), "{section}");
        assert!(section.contains("## /test 生成测试"), "{section}");
        assert!(section.contains("src/ 并 src/a.ts"), "{section}");
        assert!(!section.contains("并 /test"), "{section}");
    }

    #[test]
    fn token_must_be_word_bounded() {
        assert_eq!(find_token("https://x/review", "review"), None);
        assert_eq!(find_token("/reviewx", "review"), None);
        assert_eq!(find_token("/reviewx 后续", "review"), None);
        assert_eq!(find_token("a/review", "review"), None);
        assert_eq!(find_token("请 /review 看看", "review"), Some((4, 11)));
        assert_eq!(extract_args("/reviewx", &[&COMMANDS[0]]), "");
        assert_eq!(extract_args("( /review )", &[&COMMANDS[0]]), ")".to_string());
    }

    #[test]
    fn missing_args_use_placeholder_and_unknown_ids_are_ignored() {
        let turns = vec![user_turn("/run", json!([cmd_ref("cmd-run")]))];
        let section = section_for_turn(&turns).unwrap();
        assert!(section.contains("命令：（未提供）"), "{section}");
        assert!(section.contains("ask_user_question"), "{section}");

        // 未知 id / 无 refs / 非 user 消息 → None
        assert!(section_for_turn(&[user_turn("/nope", json!([cmd_ref("cmd-nope")]))]).is_none());
        assert!(section_for_turn(&[json!({ "role": "user", "content": "/run" })]).is_none());
        assert!(section_for_turn(&[json!({ "role": "system", "content": "/run" })]).is_none());
    }

    #[test]
    fn compact_is_frontend_local_and_not_in_registry() {
        assert!(COMMANDS.iter().all(|spec| spec.id != "cmd-compact"));
    }
}
