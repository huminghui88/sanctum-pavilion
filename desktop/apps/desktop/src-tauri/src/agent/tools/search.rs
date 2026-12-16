//! 工作区检索工具：glob（文件名模式查找）/ grep（内容搜索）。
//!
//! 对标 ZCode：Glob 用 ignore 遍历（gitignore 感知）+ globset 匹配，结果按
//! mtime 降序、上限 100；Grep 用 ripgrep 引擎 crate 族（grep-regex /
//! grep-searcher / grep-printer 0.3：line_number / context / multi_line 均在
//! SearcherBuilder 层配置），参数面与 rg 语义对齐（output_mode / -A/-B/-C /
//! head_limit / offset / multiline）。不依赖外部 rg 二进制。
//! 两者均为只读低风险工具（计划模式白名单成员）；遍历与搜索是同步重活，
//! 放 spawn_blocking 执行，并以软截止时间在文件间隙检查、提前收口。

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use globset::{GlobBuilder, GlobMatcher};
use grep_printer::{StandardBuilder, SummaryBuilder, SummaryKind};
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{Searcher, SearcherBuilder};
use ignore::overrides::{Override, OverrideBuilder};
use ignore::WalkBuilder;
use serde_json::Value;

use crate::commands;

use super::ToolOutcome;

/// Glob 返回给模型的结果上限（对标 ZCode MAX_GLOB_RESULTS）
const GLOB_MAX_RESULTS: usize = 100;
/// Glob 遍历的候选收集上限（防止超大仓库把排序撑爆）
const GLOB_COLLECT_CAP: usize = 20_000;
/// Grep 单次检索的文件数上限
const GREP_FILE_CAP: usize = 20_000;
/// Grep 输出给模型的字节上限（对标 ZCode MAX_GREP_MODEL_BYTES）
const GREP_MODEL_BYTES: usize = 20_000;
/// 检索软截止时间：文件间隙检查，超时返回部分结果
const SEARCH_DEADLINE: Duration = Duration::from_secs(30);
/// Grep 默认输出行上限（对标 ZCode head_limit 默认值）
const GREP_DEFAULT_HEAD_LIMIT: usize = 250;

/* ============ 公共入参辅助 ============ */

/// path 入参 → 各根下的搜索基点（不存在则跳过该根）+ 根归属（展示路径的
/// 剥离基准与多根前缀来源）。展示路径一律相对根目录（多根带「根名/」前缀，
/// 与 commands::fs_entries 口径一致），保证模型能把结果路径直接喂给 read_file。
fn scope_bases(roots: &[String], path_arg: Option<&str>) -> Result<Vec<(PathBuf, PathBuf)>, String> {
    let mut bases: Vec<(PathBuf, PathBuf)> = Vec::new();
    if let Some(raw) = path_arg.filter(|s| !s.trim().is_empty()) {
        let rel = commands::normalize_rel(raw.trim()).map_err(|e| e.to_string())?;
        for root in roots {
            let candidate = Path::new(root).join(&rel);
            if candidate.exists() {
                bases.push((PathBuf::from(root), candidate));
            }
        }
        if bases.is_empty() {
            return Err(format!("路径不存在：{rel}"));
        }
    } else {
        bases = roots.iter().map(|root| (PathBuf::from(root), PathBuf::from(root))).collect();
    }
    Ok(bases)
}

/// 文件 → 展示用相对路径（相对根目录；多根带根名前缀）；越出根则跳过
fn display_rel(root: &Path, file: &Path, multi_root: bool) -> Option<String> {
    let rel = file.strip_prefix(root).ok()?.to_string_lossy().replace('\\', "/");
    if !multi_root {
        return Some(rel);
    }
    let root_name = root.file_name()?.to_string_lossy().to_string();
    Some(format!("{root_name}/{rel}"))
}

/// 无工作区的统一拒绝（检索工具在入口调用）
fn require_workspace(roots: &[String]) -> Result<(), ToolOutcome> {
    if roots.is_empty() {
        return Err(ToolOutcome::error("未关联项目工作区，检索工具不可用"));
    }
    Ok(())
}

/// 遍历器的公共姿态：gitignore 感知、跳隐藏与产物目录、限深 12
fn configure_walk(builder: &mut WalkBuilder) {
    builder
        .hidden(true)
        .parents(true)
        .git_ignore(true)
        .ignore(true)
        .require_git(false)
        .max_depth(Some(12))
        .filter_entry(|entry| {
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            !(is_dir && commands::FS_SKIP_DIRS.contains(&entry.file_name().to_string_lossy().as_ref()))
        });
}

/* ============ Glob ============ */

pub async fn glob_tool(roots: Vec<String>, args: Value) -> ToolOutcome {
    match tokio::task::spawn_blocking(move || glob_impl(&roots, &args)).await {
        Ok(outcome) => outcome,
        Err(error) => ToolOutcome::error(format!("检索任务执行失败：{error}")),
    }
}

fn glob_impl(roots: &[String], args: &Value) -> ToolOutcome {
    if let Err(outcome) = require_workspace(roots) {
        return outcome;
    }
    let Some(pattern) = args.get("pattern").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return ToolOutcome::error("缺少必填参数 pattern（glob 模式，如 **/*.tsx）");
    };
    // Windows 文件系统不区分大小写，glob 匹配随之不区分
    let matcher: GlobMatcher = match GlobBuilder::new(pattern).case_insensitive(cfg!(windows)).build() {
        Ok(glob) => glob.compile_matcher(),
        Err(error) => return ToolOutcome::error(format!("glob 模式不合法：{error}")),
    };
    // 不含 / 的模式按文件名匹配任意层级（**/*.tsx 与 *.tsx 都好写）
    let match_by_name = !pattern.contains('/');
    let scope = match scope_bases(roots, args.get("path").and_then(Value::as_str)) {
        Ok(bases) => bases,
        Err(message) => return ToolOutcome::error(message),
    };
    let multi_root = roots.len() > 1;
    let deadline = Instant::now() + SEARCH_DEADLINE;

    let mut hits: Vec<(SystemTime, String)> = Vec::new();
    let mut stopped_early = false;
    'outer: for (root, base) in &scope {
        // path 直指单文件：只比对它自己
        if base.is_file() {
            let name = base.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            let raw_rel = base.strip_prefix(root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or(name.clone());
            let target = if match_by_name { name.as_str() } else { raw_rel.as_str() };
            if matcher.is_match(target) {
                if let Some(rel) = display_rel(root, base, multi_root) {
                    let mtime = std::fs::metadata(base).ok().and_then(|m| m.modified().ok()).unwrap_or(SystemTime::UNIX_EPOCH);
                    hits.push((mtime, rel));
                }
            }
            continue;
        }
        let mut builder = WalkBuilder::new(base);
        configure_walk(&mut builder);
        for entry in builder.build().flatten() {
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            // 模式匹配相对搜索基点（path 子目录）；展示路径相对根（可回喂 read_file）
            let raw_rel = match entry.path().strip_prefix(base) {
                Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
                Err(_) => continue,
            };
            let name = entry.file_name().to_string_lossy().to_string();
            let target = if match_by_name { name.as_str() } else { raw_rel.as_str() };
            if !matcher.is_match(target) {
                continue;
            }
            if let Some(rel) = display_rel(root, entry.path(), multi_root) {
                let mtime = entry.metadata().ok().and_then(|m| m.modified().ok()).unwrap_or(SystemTime::UNIX_EPOCH);
                hits.push((mtime, rel));
            }
            if hits.len() >= GLOB_COLLECT_CAP || Instant::now() > deadline {
                stopped_early = true;
                break 'outer;
            }
        }
    }

    if hits.is_empty() {
        return ToolOutcome::simple(format!("没有找到匹配「{pattern}」的文件。"));
    }
    // mtime 降序，同 mtime 按路径字典序（对标 ZCode 排序口径）
    hits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let total = hits.len();
    let shown: Vec<String> = hits.iter().take(GLOB_MAX_RESULTS).map(|(_, path)| path.clone()).collect();
    let mut text = format!("找到 {total} 个文件（按修改时间降序）：\n{}", shown.join("\n"));
    if total > GLOB_MAX_RESULTS || stopped_early {
        let mut notes = Vec::new();
        if total > GLOB_MAX_RESULTS {
            notes.push(format!("已按 {GLOB_MAX_RESULTS} 上限截断（共 {total} 个），请收窄模式或限定 path"));
        }
        if stopped_early {
            notes.push("候选文件过多或搜索超时，结果可能不完整".to_string());
        }
        text.push_str(&format!("\n（{}）", notes.join("；")));
    }
    ToolOutcome::simple(text)
}

/* ============ Grep ============ */

pub async fn grep_tool(roots: Vec<String>, args: Value) -> ToolOutcome {
    match tokio::task::spawn_blocking(move || grep_impl(&roots, &args)).await {
        Ok(outcome) => outcome,
        Err(error) => ToolOutcome::error(format!("检索任务执行失败：{error}")),
    }
}

#[derive(PartialEq, Eq, Clone, Copy)]
enum OutputMode {
    Content,
    FilesWithMatches,
    Count,
}

/// type 入参 → 扩展名 glob 组（对标 rg --type 的常用子集）
fn type_globs(name: &str) -> Option<&'static [&'static str]> {
    Some(match name {
        "rust" => &["*.rs"],
        "js" => &["*.js", "*.jsx", "*.mjs", "*.cjs"],
        "ts" => &["*.ts", "*.tsx", "*.mts", "*.cts"],
        "py" => &["*.py"],
        "java" => &["*.java"],
        "go" => &["*.go"],
        "c" => &["*.c", "*.h"],
        "cpp" => &["*.cpp", "*.cc", "*.cxx", "*.hpp", "*.hh", "*.hxx"],
        "cs" => &["*.cs"],
        "rb" => &["*.rb"],
        "php" => &["*.php"],
        "swift" => &["*.swift"],
        "kt" => &["*.kt", "*.kts"],
        "sh" => &["*.sh", "*.bash", "*.zsh"],
        "ps" => &["*.ps1"],
        "json" => &["*.json"],
        "yaml" => &["*.yaml", "*.yml"],
        "toml" => &["*.toml"],
        "xml" => &["*.xml"],
        "md" => &["*.md"],
        "html" => &["*.html", "*.htm"],
        "css" => &["*.css", "*.scss", "*.less"],
        "sql" => &["*.sql"],
        "vue" => &["*.vue"],
        "txt" => &["*.txt"],
        _ => return None,
    })
}

fn grep_impl(roots: &[String], args: &Value) -> ToolOutcome {
    if let Err(outcome) = require_workspace(roots) {
        return outcome;
    }
    let Some(pattern) = args.get("pattern").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return ToolOutcome::error("缺少必填参数 pattern（正则表达式）");
    };
    let case_insensitive = args.get("-i").and_then(Value::as_bool).unwrap_or(false);
    let multiline = args.get("multiline").and_then(Value::as_bool).unwrap_or(false);
    // content 模式行号默认开（对标 rg -n / ZCode 默认）
    let line_number = args.get("-n").and_then(Value::as_bool).unwrap_or(true);
    let mode = match args.get("output_mode").and_then(Value::as_str).unwrap_or("files_with_matches") {
        "content" => OutputMode::Content,
        "count" => OutputMode::Count,
        _ => OutputMode::FilesWithMatches,
    };
    // 上下文行数：-C 统配，-A/-B 分项覆盖（content 模式专用）
    let ctx_common = args.get("-C").and_then(Value::as_u64).unwrap_or(0) as usize;
    let context_before = args.get("-B").and_then(Value::as_u64).map(|v| v as usize).unwrap_or(ctx_common);
    let context_after = args.get("-A").and_then(Value::as_u64).map(|v| v as usize).unwrap_or(ctx_common);
    let head_limit = args.get("head_limit").and_then(Value::as_u64).map(|v| v as usize).unwrap_or(GREP_DEFAULT_HEAD_LIMIT);
    let offset = args.get("offset").and_then(Value::as_u64).map(|v| v as usize).unwrap_or(0);

    // 文件名过滤：glob 逗号/空格分隔 + type 扩展名组 → 每根一个 Override
    let mut extra_globs: Vec<String> = Vec::new();
    if let Some(glob_arg) = args.get("glob").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        for piece in glob_arg.split([',', ' ']).map(str::trim).filter(|s| !s.is_empty()) {
            extra_globs.push(piece.to_string());
        }
    }
    if let Some(type_arg) = args.get("type").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        match type_globs(&type_arg.to_lowercase()) {
            Some(globs) => extra_globs.extend(globs.iter().map(|g| g.to_string())),
            None => {
                return ToolOutcome::error(format!(
                    "未知文件类型「{type_arg}」。支持：rust js ts py java go c cpp cs rb php swift kt sh ps json yaml toml xml md html css sql vue txt"
                ));
            }
        }
    }

    let matcher = match RegexMatcherBuilder::new()
        .case_insensitive(case_insensitive)
        .multi_line(multiline)
        .build(pattern)
    {
        Ok(matcher) => matcher,
        Err(error) => {
            return ToolOutcome::error(format!(
                "正则编译失败（Rust regex 语法，不支持环视与反向引用）：{error}"
            ));
        }
    };

    let scope = match scope_bases(roots, args.get("path").and_then(Value::as_str)) {
        Ok(bases) => bases,
        Err(message) => return ToolOutcome::error(message),
    };
    let multi_root = roots.len() > 1;
    let deadline = Instant::now() + SEARCH_DEADLINE;

    // grep-printer 0.3 一代：行号 / 上下文 / 多行是 searcher 级配置
    let mut builder = SearcherBuilder::new();
    builder.multi_line(multiline);
    if mode == OutputMode::Content {
        builder.line_number(line_number).before_context(context_before).after_context(context_after);
    }
    let mut searcher = builder.build();

    // 输出行（files/count 模式一文件一行；content 模式逐行）
    let mut lines: Vec<String> = Vec::new();
    let mut matched_files = 0usize;
    let mut total_matches = 0usize;
    let mut files_searched = 0usize;
    let mut stopped_early = false;

    'outer: for (root, base) in &scope {
        // path 直指单文件：只搜它自己
        if base.is_file() {
            grep_one_file(&mut searcher, &matcher, mode, root, base, multi_root, &mut lines, &mut matched_files, &mut total_matches);
            files_searched = 1;
            continue;
        }
        let mut walk = WalkBuilder::new(base);
        configure_walk(&mut walk);
        if let Some(overrides) = build_overrides(base, &extra_globs) {
            walk.overrides(overrides);
        }
        for entry in walk.build().flatten() {
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            grep_one_file(&mut searcher, &matcher, mode, root, entry.path(), multi_root, &mut lines, &mut matched_files, &mut total_matches);
            files_searched += 1;
            if files_searched >= GREP_FILE_CAP || Instant::now() > deadline {
                stopped_early = true;
                break 'outer;
            }
        }
    }

    if lines.is_empty() {
        let empty = if mode == OutputMode::Content || mode == OutputMode::Count {
            format!("没有找到匹配「{pattern}」的内容。（已搜索 {files_searched} 个文件）")
        } else {
            format!("没有文件内容匹配「{pattern}」。")
        };
        return ToolOutcome::simple(empty);
    }

    // 分页：先跳 offset 再截 head_limit（rg | tail | head 语义），0 = 不限
    let total_lines = lines.len();
    let visible_all: &[String] = if offset < total_lines { &lines[offset..] } else { &[] };
    let limited = head_limit > 0 && visible_all.len() > head_limit;
    let visible: &[String] = if head_limit > 0 { &visible_all[..visible_all.len().min(head_limit)] } else { visible_all };
    if visible.is_empty() {
        return ToolOutcome::simple(format!("已跳过全部 {total_lines} 行结果（offset={offset} 过大），把 offset 调小即可看到结果。"));
    }

    let mut text = match mode {
        OutputMode::Content => visible.join("\n"),
        OutputMode::FilesWithMatches => format!("找到 {matched_files} 个匹配文件：\n{}", visible.join("\n")),
        OutputMode::Count => {
            format!("合计 {total_matches} 处命中，分布于 {matched_files} 个文件：\n{}", visible.join("\n"))
        }
    };
    if offset > 0 || limited || stopped_early {
        let mut notes = Vec::new();
        if offset > 0 {
            notes.push(format!("已跳过前 {offset} 行"));
        }
        if limited {
            notes.push(format!("按 head_limit={head_limit} 截断（共 {total_lines} 行）"));
        }
        if stopped_early {
            notes.push(format!("已达文件上限或 30s 截止（搜索 {files_searched} 个文件），结果可能不完整"));
        }
        text.push_str(&format!("\n[{}] 可调整 offset / head_limit 查看更多。", notes.join("；")));
    }
    // 模型可见文本字节钳制（content 模式输出可能很长）
    if text.len() > GREP_MODEL_BYTES {
        let mut cut = GREP_MODEL_BYTES;
        while cut > 0 && !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text = format!("{}\n…（输出超过 20KB 已截断，请用更精确的 pattern 或限定 path/glob）", &text[..cut]);
    }
    ToolOutcome::simple(text)
}

/// 单根的文件名过滤（glob + type 合并；无过滤或全非法返回 None）
fn build_overrides(base: &Path, globs: &[String]) -> Option<Override> {
    if globs.is_empty() {
        return None;
    }
    let mut builder = OverrideBuilder::new(base);
    for glob in globs {
        let _ = builder.add(glob);
    }
    builder.build().ok()
}

/// 搜索单个文件：按 output_mode 分发 printer，输出行累加进 lines，命中数累加。
/// 不可读文件 / 二进制（searcher 自动跳过）静默忽略。
fn grep_one_file(
    searcher: &mut Searcher,
    matcher: &RegexMatcher,
    mode: OutputMode,
    root: &Path,
    file: &Path,
    multi_root: bool,
    lines: &mut Vec<String>,
    matched_files: &mut usize,
    total_matches: &mut usize,
) {
    // 展示路径相对根目录（sink 只把它当标签打印，实际搜索走真实路径）
    let Some(display) = display_rel(root, file, multi_root) else { return };
    let mut buf: Vec<u8> = Vec::new();
    match mode {
        OutputMode::Content => {
            let mut printer = StandardBuilder::new().heading(false).max_columns(Some(500)).build_no_color(&mut buf);
            let mut sink = printer.sink_with_path(matcher, &display);
            let _ = searcher.search_path(matcher, file, &mut sink);
            let had = sink.has_match();
            drop(sink);
            drop(printer);
            let text = String::from_utf8_lossy(&buf);
            for line in text.lines().map(|l| l.strip_suffix('\r').unwrap_or(l)) {
                if !line.is_empty() {
                    lines.push(line.to_string());
                }
            }
            if had {
                *matched_files += 1;
            }
        }
        OutputMode::FilesWithMatches => {
            let mut printer = SummaryBuilder::new().kind(SummaryKind::PathWithMatch).build_no_color(&mut buf);
            let mut sink = printer.sink_with_path(matcher, &display);
            let _ = searcher.search_path(matcher, file, &mut sink);
            let had = sink.has_match();
            if had {
                lines.push(display);
                *matched_files += 1;
            }
        }
        OutputMode::Count => {
            let mut printer = SummaryBuilder::new().kind(SummaryKind::Count).build_no_color(&mut buf);
            let mut sink = printer.sink_with_path(matcher, &display);
            let _ = searcher.search_path(matcher, file, &mut sink);
            drop(sink);
            drop(printer);
            let text = String::from_utf8_lossy(&buf);
            // Count 输出「display:count」，取末段数字（display 已相对根目录）
            let count = text.trim().rsplit(':').next().and_then(|n| n.trim().parse::<usize>().ok()).unwrap_or(0);
            if count == 0 {
                return;
            }
            lines.push(format!("{display}:{count}"));
            *matched_files += 1;
            *total_matches += count;
        }
    }
}

/* ============ 单测（以本 crate 目录为工作区自测） ============ */

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn roots() -> Vec<String> {
        vec![env!("CARGO_MANIFEST_DIR").to_string()]
    }

    #[test]
    fn glob_matches_by_name_and_scoped_path() {
        // 不含 / 的模式按文件名匹配任意层级（target 等产物目录被跳过）
        let outcome = glob_impl(&roots(), &json!({ "pattern": "lib.rs" }));
        assert!(!outcome.is_error);
        assert!(outcome.model_text.contains("src/lib.rs"), "{}", outcome.model_text);
        // path 限定子目录后，相对搜索基点匹配
        let scoped = glob_impl(&roots(), &json!({ "pattern": "*.rs", "path": "src/agent" }));
        assert!(scoped.model_text.contains("src/agent/loop.rs"), "{}", scoped.model_text);
        // 无命中给明确文案
        let none = glob_impl(&roots(), &json!({ "pattern": "不存在的文件名*.zzz" }));
        assert!(none.model_text.starts_with("没有找到匹配"), "{}", none.model_text);
    }

    #[test]
    fn grep_files_content_count_modes() {
        // 默认 files_with_matches：命中文件列表（相对根路径可回喂 read_file）
        let files = grep_impl(&roots(), &json!({ "pattern": "struct ToolOutcome" }));
        assert!(files.model_text.contains("src/agent/tools/mod.rs"), "{}", files.model_text);
        // content：行号 + path 前缀 + 上下文
        let content = grep_impl(
            &roots(),
            &json!({ "pattern": "fn require_workspace", "output_mode": "content", "-C": 1, "path": "src/agent/tools/search.rs" }),
        );
        assert!(content.model_text.contains("search.rs:"), "{}", content.model_text);
        // count：path:count 与合计行
        let count = grep_impl(&roots(), &json!({ "pattern": "ToolOutcome", "output_mode": "count", "glob": "*.rs" }));
        assert!(count.model_text.contains("合计"), "{}", count.model_text);
        assert!(count.model_text.contains("mod.rs:"), "{}", count.model_text);
    }

    #[test]
    fn grep_pagination_and_invalid_regex() {
        // head_limit=1 必有截断注记；offset 越过总数走空结果
        let paged = grep_impl(&roots(), &json!({ "pattern": "fn ", "head_limit": 1 }));
        assert!(paged.model_text.contains("head_limit=1 截断"), "{}", paged.model_text);
        let skipped = grep_impl(&roots(), &json!({ "pattern": "struct ToolOutcome", "offset": 9999 }));
        assert!(skipped.model_text.contains("offset"), "{}", skipped.model_text);
        // 非法正则回可操作错误
        let bad = grep_impl(&roots(), &json!({ "pattern": "(unclosed" }));
        assert!(bad.is_error && bad.model_text.contains("正则编译失败"), "{}", bad.model_text);
    }
}
