//! 命令执行工具（run_command）：真实拉起进程 + 三级风险分类器。
//!
//! 安全设计（对标 ZCode Bash 工具，按通用工作台裁剪）：
//! - 无可用工作区根（项目目录或会话临时工作区）时不暴露该工具；工作目录默认
//!   第一个有效工作区根，显式 cwd 限定为工作区根或其子目录（canonicalize
//!   包含校验，防符号链接绕过）；
//! - Windows 用 powershell -EncodedCommand（免引号转义；强制 UTF-8 输出、
//!   关进度条）；类 Unix 用 bash -lc；
//! - 超时默认 120s、上限 600s；超时或取消时结束进程（Windows taskkill /T /F）；
//! - 输出合并采集上限 1MB，给模型与界面保留头 24KB + 尾 6KB 并标注省略量；
//! - 与 ZCode 一致的取舍：不做 OS 级沙箱，靠审批矩阵 + 只读分类 + 危险命令闸门。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::Value;
use tokio::sync::Notify;
#[cfg(test)]
use tokio::sync::mpsc;

/// 命令风险分级
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandRisk {
    /// 只读：不询问，计划模式可用
    ReadOnly,
    /// 普通副作用：confirm 档询问
    Normal,
    /// 高风险：confirm 与 auto 档都询问
    Dangerous,
}

/// 分类结论（reason 用于审批卡片与拒绝文案）
pub struct CommandVerdict {
    pub risk: CommandRisk,
    pub reason: String,
}

/// 只读首 token 白名单（node/python/npm 等执行器会产生任意副作用，不豁免）
const READ_ONLY_FIRST_TOKENS: [&str; 20] = [
    "ls", "dir", "cat", "type", "head", "tail", "wc", "grep", "rg", "find", "findstr", "tree",
    "stat", "file", "which", "where", "pwd", "echo", "whoami", "env",
];

/// git 只读子命令（git 命令只有在这些子命令下才算只读）
const GIT_READ_ONLY_SUBS: [&str; 12] = [
    "status", "log", "diff", "show", "branch", "rev-parse", "ls-files", "blame", "shortlog",
    "describe", "remote", "stash-list",
];

/// PowerShell 只读 cmdlet 白名单
const READ_ONLY_PS_TOKENS: [&str; 8] = [
    "get-content",
    "get-childitem",
    "get-item",
    "get-date",
    "select-string",
    "measure-object",
    "test-path",
    "get-location",
];

/// 现场编译正则（模式均为静态字面量，编译失败即 bug，直接 panic）
fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("静态正则必然合法")
}

fn dangerous_reason(command: &str) -> Option<&'static str> {
    let lower = command.to_lowercase();
    let has = |pattern: &str| re(pattern).is_match(&lower);
    // 递归删除 / 格式化 / 关机重启
    if has(r"(^|[\s/\\])(rm\s+-[a-z]*r|rmdir(\s+/s|\s+-[pr])|del\s+/[sq]|rd\s+/s|format\s+[a-z]:|mkfs|diskpart)") {
        return Some("包含递归删除或格式化操作");
    }
    if has(r"(shutdown|reboot|poweroff|restart-computer|stop-computer)") {
        return Some("包含关机 / 重启操作");
    }
    // 提权
    if has(r"(^|[\s/\\])(sudo|doas|runas|gsudo)(\s|$)") {
        return Some("包含提权（管理员权限）操作");
    }
    // 下载即执行
    if has(r"(curl|wget|irm|invoke-webrequest|invoke-restmethod)[^|;]*\|\s*(sudo\s+)?(sh|bash|zsh|pwsh|iex|invoke-expression)\b")
        || has(r"\biex\s*\(?\s*(iwr|invoke-webrequest|irm|curl|wget|new-object)")
    {
        return Some("包含「下载后直接执行」的管道");
    }
    // 远程连接
    if has(r"(^|[\s/\\])(ssh|scp|sftp|telnet)(\s|$)") {
        return Some("包含远程连接操作");
    }
    // 注册表 / 系统配置 / 计划任务 / 服务
    if has(r"(reg(\.exe)?\s+(add|delete|import)|regedit|\bsc(\.exe)?\s+(config|delete|create)|schtasks(\.exe)?\s+/create|set-itemproperty\s+-path\s+hk)") {
        return Some("包含注册表 / 系统服务 / 计划任务改动");
    }
    // 系统级 / 全局安装
    if has(r"(winget|choco|apt|apt-get|yum|dnf|brew|snap)\s+(install|remove|purge|upgrade)")
        || has(r"(npm|pnpm)\s+(i|install|add|remove|uninstall)[^\n]*(\s-g\s|\s--global\s|\s-g$|\s--global$)")
        || has(r"\byarn\s+global\s+(add|remove)")
    {
        return Some("包含系统级 / 全局安装操作");
    }
    // 破坏性 git
    if has(r"git(\.exe)?\s+(push|reset\s+--hard|clean(\s+-[a-z]*f|-\w*f\w*)|branch\s+-[a-z]*d|rebase|filter-branch|checkout\s+--\s|restore\s+--source)") {
        return Some("包含破坏性 git 操作（推送 / 硬重置 / 清理 / 强删分支 / 变基）");
    }
    // 磁盘级写入
    if has(r"\bdd\s+if=") {
        return Some("包含磁盘级写入（dd）");
    }
    // PowerShell 递归强删
    if has(r"remove-item[^\n]*(-recurse|-recurse:\$true)") {
        return Some("包含递归删除（Remove-Item -Recurse）");
    }
    None
}

/// 单段命令是否只读（首 token 白名单；不含重定向与命令替换）
fn segment_read_only(segment: &str) -> bool {
    let trimmed = segment.trim();
    if trimmed.is_empty() {
        return false;
    }
    if re(r"(>|>>|<|\$\(|`|&&|\|\||;|\n)").is_match(trimmed) {
        return false;
    }
    let first = trimmed
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_lowercase()
        .trim_end_matches(".exe")
        .to_string();
    if first == "git" {
        let sub = trimmed
            .split_whitespace()
            .nth(1)
            .unwrap_or("")
            .to_lowercase()
            .trim_start_matches('-')
            .to_string();
        return GIT_READ_ONLY_SUBS.contains(&sub.as_str());
    }
    READ_ONLY_FIRST_TOKENS.contains(&first.as_str()) || READ_ONLY_PS_TOKENS.contains(&first.as_str())
}

/// 命令风险分类：先判危险 → 复合结构一律普通 → 管道各段都只读才算只读 → 其余普通
pub fn classify(command: &str) -> CommandVerdict {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return CommandVerdict { risk: CommandRisk::Normal, reason: "空命令".to_string() };
    }
    if let Some(reason) = dangerous_reason(trimmed) {
        return CommandVerdict { risk: CommandRisk::Dangerous, reason: reason.to_string() };
    }
    // 复合结构（; && || $( ) 反引号 换行）不算只读（管道 | 单独放行判断）
    if re(r"(;|&&|\|\||\$\(|`|\n)").is_match(trimmed) {
        return CommandVerdict { risk: CommandRisk::Normal, reason: "包含复合命令".to_string() };
    }
    let segments: Vec<&str> = trimmed.split('|').collect();
    if segments.iter().all(|segment| segment_read_only(segment)) {
        return CommandVerdict {
            risk: CommandRisk::ReadOnly,
            reason: "只读命令（不修改任何状态）".to_string(),
        };
    }
    CommandVerdict { risk: CommandRisk::Normal, reason: "会产生副作用的命令".to_string() }
}

pub struct CommandOutput {
    /// 合并清洗后的输出文本（含超时说明）
    pub text: String,
    pub exit_code: Option<i32>,
    /// 超时说明已并入 text（字段保留供调用方细分判定）
    #[allow(dead_code)]
    pub timed_out: bool,
}

/// 终端流式输出块（已按 UTF-8 解码并剥离 ANSI 转义）
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamChunk {
    Stdout(String),
    Stderr(String),
}

/// 流式执行结果（终端不保留全文，只回执行状态）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamOutcome {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub cancelled: bool,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

/// 流式输出每路上限（超出后继续排空管道，避免子进程阻塞）
#[cfg(test)]
const STREAM_CAP_BYTES: usize = 2 * 1024 * 1024;

/// 流式输出回调（stdout / stderr 已按 UTF-8 解码并剥离 ANSI）。
/// 后台任务直接写入环形缓冲；PTY 终端走 `terminal.rs` 的原始字节直通。
pub(crate) type ChunkHandler = Arc<dyn Fn(StreamChunk) + Send + Sync>;

/// 已拉起的流式子进程：`pid` 供后台任务登记 / 退出清理，`process_group`
/// 标记 Unix 下是否独立成组（后台任务按组结束，避免孙子进程残留）。
pub(crate) struct StreamingChild {
    child: tokio::process::Child,
    pub(crate) pid: Option<u32>,
    process_group: bool,
}

/// 拉起流式子进程（同步返回 pid，启动失败可立即作为工具错误返回）。
/// `new_process_group=true` 时 Unix 子进程独立成组（Windows 仍由 taskkill /T 收树）。
pub(crate) fn spawn_streaming(
    command: &str,
    cwd: Option<&std::path::Path>,
    new_process_group: bool,
) -> Result<StreamingChild, String> {
    let is_windows = cfg!(windows);
    let mut cmd = build_shell_command(command, is_windows);
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    #[cfg(unix)]
    if new_process_group {
        use std::os::unix::process::CommandExt;
        cmd.as_std_mut().process_group(0);
    }
    #[cfg(not(unix))]
    let _ = new_process_group;

    let child = cmd.spawn().map_err(|error| format!("命令启动失败：{error}"))?;
    let pid = child.id();
    Ok(StreamingChild { child, pid, process_group: new_process_group })
}

/// 驱动已拉起的流式子进程：stdout/stderr 逐块交给 `on_chunk`（UTF-8 增量解码
/// + 去 ANSI）。取消经 `cancel + notify` 结束进程树；`timeout=None` 表示不限时。
pub(crate) async fn drive_streaming(
    child: StreamingChild,
    timeout: Option<Duration>,
    cancel: Arc<AtomicBool>,
    notify: Arc<Notify>,
    cap: usize,
    on_chunk: ChunkHandler,
) -> StreamOutcome {
    let StreamingChild { mut child, pid, process_group } = child;
    let is_windows = cfg!(windows);
    let started = Instant::now();

    let stdout_task = child.stdout.take().map(|stream| {
        let on_chunk = on_chunk.clone();
        tokio::spawn(async move { stream_pipe(stream, false, cap, on_chunk).await })
    });
    let stderr_task = child.stderr.take().map(|stream| {
        let on_chunk = on_chunk.clone();
        tokio::spawn(async move { stream_pipe(stream, true, cap, on_chunk).await })
    });

    let mut wait = Box::pin(child.wait());
    let status: Option<std::process::ExitStatus> = if cancel.load(Ordering::Relaxed) {
        kill_tree(is_windows, pid, process_group).await;
        let _ = tokio::time::timeout(Duration::from_secs(3), &mut wait).await;
        None
    } else {
        let deadline = async {
            match timeout {
                Some(limit) => tokio::time::sleep(limit).await,
                None => std::future::pending::<()>().await,
            }
        };
        tokio::pin!(deadline);
        let stop = async { notify.notified().await };
        tokio::pin!(stop);
        tokio::select! {
            res = &mut wait => res.ok(),
            _ = &mut deadline => {
                kill_tree(is_windows, pid, process_group).await;
                let _ = tokio::time::timeout(Duration::from_secs(3), &mut wait).await;
                None
            }
            _ = &mut stop => {
                kill_tree(is_windows, pid, process_group).await;
                let _ = tokio::time::timeout(Duration::from_secs(3), &mut wait).await;
                None
            }
        }
    };
    let timed_out = timeout.is_some() && status.is_none() && !cancel.load(Ordering::Relaxed);
    let cancelled = status.is_none() && cancel.load(Ordering::Relaxed);
    let exit_code = status.as_ref().and_then(|state| state.code());

    // 读端任务通常随进程退出立即 EOF；极端情况下给 5s 收尾，避免 IPC 悬挂
    let mut truncated = false;
    if let Some(task) = stdout_task {
        if let Ok(Ok(flag)) = tokio::time::timeout(Duration::from_secs(5), task).await {
            truncated |= flag;
        }
    }
    if let Some(task) = stderr_task {
        if let Ok(Ok(flag)) = tokio::time::timeout(Duration::from_secs(5), task).await {
            truncated |= flag;
        }
    }

    StreamOutcome {
        exit_code,
        timed_out,
        cancelled,
        truncated,
        elapsed_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
    }
}

/// 流式执行命令：stdout/stderr 逐块送给 `tx`（UTF-8 增量解码 + 去 ANSI）。
/// 取消经 `cancel + notify` 结束进程树；`timeout=None` 表示不限时。
///
/// 仅测试使用（A-07 终端已改为 PTY 直通原始字节）；生产代码走
/// `spawn_streaming + drive_streaming`（后台任务 / `run_command`）。
#[cfg(test)]
pub async fn run_streaming(
    command: &str,
    cwd: Option<&std::path::Path>,
    timeout: Option<Duration>,
    cancel: Arc<AtomicBool>,
    notify: Arc<Notify>,
    tx: mpsc::UnboundedSender<StreamChunk>,
) -> Result<StreamOutcome, String> {
    let child = spawn_streaming(command, cwd, false)?;
    let on_chunk: ChunkHandler = Arc::new(move |chunk| {
        let _ = tx.send(chunk);
    });
    Ok(drive_streaming(child, timeout, cancel, notify, STREAM_CAP_BYTES, on_chunk).await)
}

/// 采集一路输出并逐块回调；返回是否因 cap 截断
async fn stream_pipe(
    mut stream: impl tokio::io::AsyncRead + Unpin,
    is_stderr: bool,
    cap: usize,
    on_chunk: ChunkHandler,
) -> bool {
    use tokio::io::AsyncReadExt;
    let mut decoder = StreamDecoder::default();
    let mut raw = 0usize;
    let mut truncated = false;
    let mut buffer = [0u8; 8192];
    loop {
        match stream.read(&mut buffer).await {
            Ok(0) => break,
            Ok(n) => {
                if raw >= cap {
                    truncated = true;
                    continue;
                }
                let allowed = (cap - raw).min(n);
                if allowed < n {
                    truncated = true;
                }
                raw += allowed;
                let text = decoder.push(&buffer[..allowed]);
                if !text.is_empty() {
                    send_stream_chunk(&on_chunk, is_stderr, text);
                }
            }
            Err(_) => break,
        }
    }
    let tail = decoder.finish();
    if !tail.is_empty() {
        send_stream_chunk(&on_chunk, is_stderr, tail);
    }
    truncated
}

fn send_stream_chunk(on_chunk: &ChunkHandler, is_stderr: bool, data: String) {
    on_chunk(if is_stderr {
        StreamChunk::Stderr(data)
    } else {
        StreamChunk::Stdout(data)
    });
}

/// 增量 UTF-8 解码：块尾不完整的多字节字符留到下一块，非法字节 lossy 替换。
#[derive(Default)]
struct StreamDecoder {
    pending: Vec<u8>,
    ansi: AnsiStripper,
}

impl StreamDecoder {
    fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let (valid_up_to, invalid) = match std::str::from_utf8(&self.pending) {
            Ok(_) => (self.pending.len(), false),
            Err(error) => (error.valid_up_to(), error.error_len().is_some()),
        };
        let text = if invalid {
            let text = String::from_utf8_lossy(&self.pending).to_string();
            self.pending.clear();
            text
        } else {
            if valid_up_to == 0 {
                return String::new();
            }
            let text = String::from_utf8_lossy(&self.pending[..valid_up_to]).to_string();
            self.pending.drain(..valid_up_to);
            text
        };
        self.ansi.feed(&text)
    }

    fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let text = String::from_utf8_lossy(&self.pending).to_string();
        self.pending.clear();
        self.ansi.feed(&text)
    }
}

/// 有状态 ANSI 转义剥离：CSI / OSC 可跨输出块，块边界不会漏字。
#[derive(Default)]
struct AnsiStripper {
    state: AnsiState,
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum AnsiState {
    #[default]
    Ground,
    Escape,
    Csi,
    Osc,
    OscEscape,
}

impl AnsiStripper {
    fn feed(&mut self, input: &str) -> String {
        let mut out = String::with_capacity(input.len());
        for ch in input.chars() {
            match self.state {
                AnsiState::Ground => {
                    if ch == '\u{1b}' {
                        self.state = AnsiState::Escape;
                    } else {
                        out.push(ch);
                    }
                }
                AnsiState::Escape => {
                    if ch == '[' {
                        self.state = AnsiState::Csi;
                    } else if ch == ']' {
                        self.state = AnsiState::Osc;
                    } else if ('\u{20}'..='\u{2f}').contains(&ch) {
                        // 中间字节，继续等终结符
                    } else {
                        self.state = AnsiState::Ground;
                    }
                }
                AnsiState::Csi => {
                    if ('\u{40}'..='\u{7e}').contains(&ch) {
                        self.state = AnsiState::Ground;
                    }
                }
                AnsiState::Osc => {
                    if ch == '\u{7}' {
                        self.state = AnsiState::Ground;
                    } else if ch == '\u{1b}' {
                        self.state = AnsiState::OscEscape;
                    }
                }
                AnsiState::OscEscape => {
                    if ch == '\\' {
                        self.state = AnsiState::Ground;
                    } else if ch != '\u{1b}' {
                        self.state = AnsiState::Osc;
                    }
                }
            }
        }
        out
    }
}

/// 组装 shell 命令：Windows PowerShell EncodedCommand（UTF-16LE base64，免引号

/// 原始采集上限（超过即丢弃后续读取）
const RAW_CAP_BYTES: usize = 1024 * 1024;
/// 给模型 / 界面的正文上限（头 24KB + 尾 6KB）
const VIEW_HEAD: usize = 24_000;
const VIEW_TAIL: usize = 6_000;

/// 执行命令（cwd 必须已通过工作区校验；timeout 由调用方钳制）
pub async fn run(command: &str, cwd: Option<&std::path::Path>, timeout: Duration) -> CommandOutput {
    let is_windows = cfg!(windows);
    let mut cmd = build_shell_command(command, is_windows);
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            return CommandOutput {
                text: format!("命令启动失败：{error}"),
                exit_code: None,
                timed_out: false,
            };
        }
    };
    let pid = child.id();

    // 并发采集 stdout / stderr（各 cap 1MB）
    let stdout_task = child.stdout.take().map(|mut stream| {
        tokio::spawn(async move { read_capped(&mut stream, RAW_CAP_BYTES).await })
    });
    let stderr_task = child.stderr.take().map(|mut stream| {
        tokio::spawn(async move { read_capped(&mut stream, RAW_CAP_BYTES).await })
    });

    let status = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(status)) => Some(status),
        Ok(Err(_)) => None,
        Err(_elapsed) => {
            // 超时：结束进程树（Windows 用 taskkill /T /F 杀子进程树）
            kill_tree(is_windows, pid, false).await;
            let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
            None
        }
    };

    let mut stdout_bytes = Vec::new();
    let mut stderr_bytes = Vec::new();
    if let Some(task) = stdout_task {
        if let Ok(bytes) = task.await {
            stdout_bytes = bytes;
        }
    }
    if let Some(task) = stderr_task {
        if let Ok(bytes) = task.await {
            stderr_bytes = bytes;
        }
    }

    let timed_out = status.is_none();
    let exit_code = status.as_ref().and_then(|s| s.code());
    let mut text = String::new();
    if timed_out {
        text.push_str(&format!(
            "[命令超时（超过 {} 秒），进程已被终止；以下为超时前的输出]\n",
            timeout.as_secs()
        ));
    }
    let stdout_text = clean_output(&stdout_bytes);
    let stderr_text = clean_output(&stderr_bytes);
    if !stdout_text.is_empty() {
        text.push_str(&stdout_text);
    }
    if !stderr_text.is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str("[stderr]\n");
        text.push_str(&stderr_text);
    }
    if text.trim().is_empty() {
        text.push_str("（命令没有产生输出）");
    }
    // 有界保留：头 + 尾 + 省略标注
    let chars: Vec<char> = text.chars().collect();
    if chars.len() > VIEW_HEAD + VIEW_TAIL {
        let omitted = chars.len() - VIEW_HEAD - VIEW_TAIL;
        let head: String = chars[..VIEW_HEAD].iter().collect();
        let tail: String = chars[chars.len() - VIEW_TAIL..].iter().collect();
        text = format!("{head}\n\n…（中间省略 {omitted} 字符）…\n\n{tail}");
    }
    CommandOutput { text, exit_code, timed_out }
}

/// 组装 shell 命令：Windows PowerShell EncodedCommand（UTF-16LE base64，免引号
/// 转义歧义；强制 UTF-8 输出、关进度条），类 Unix bash -lc
fn build_shell_command(command: &str, is_windows: bool) -> tokio::process::Command {
    if is_windows {
        let script = format!(
            "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Continue';\n{}",
            command
        );
        let encoded = base64_encode_utf16(&script);
        let mut cmd = tokio::process::Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            &encoded,
        ]);
        cmd
    } else {
        let mut cmd = tokio::process::Command::new("bash");
        cmd.args(["-lc", command]);
        cmd
    }
}

/// 采集并截断到 cap（避免极端输出吃内存）
async fn read_capped(stream: &mut (impl tokio::io::AsyncRead + Unpin), cap: usize) -> Vec<u8> {
    use tokio::io::AsyncReadExt;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                let remaining = cap.saturating_sub(buf.len());
                if remaining == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n.min(remaining)]);
            }
            Err(_) => break,
        }
    }
    buf
}

/// 清洗输出：UTF-8 lossy + 去 ANSI 转义序列（含 OSC 标题序列；
/// OSC 分支必须放在单字符分支之前——`]` 落在 `\\-_` 区间内，顺序错了
/// 会把 OSC 只吃掉 ESC 前缀、留下正文）
fn clean_output(bytes: &[u8]) -> String {
    static ANSI: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let raw = String::from_utf8_lossy(bytes);
    let pattern = ANSI.get_or_init(|| {
        Regex::new(r"\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")
            .expect("静态正则必然合法")
    });
    pattern.replace_all(&raw, "").to_string()
}

/// 结束进程树（Windows taskkill /T /F；Unix 直接 SIGKILL）。
/// `process_group=true` 时 Unix 对子进程组发信号（后台任务用独立进程组）。
async fn kill_tree(is_windows: bool, pid: Option<u32>, process_group: bool) {
    let _ = process_group;
    let Some(pid) = pid else { return };
    if is_windows {
        #[cfg(windows)]
        {
            let mut kill = tokio::process::Command::new("taskkill");
            kill.args(["/PID", &pid.to_string(), "/T", "/F"]);
            // CREATE_NO_WINDOW：taskkill 自身不闪控制台
            let _ = kill.creation_flags(0x0800_0000).output().await;
        }
        #[cfg(not(windows))]
        {
            let _ = (is_windows, pid);
        }
    } else {
        #[cfg(unix)]
        {
            extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            let target = if process_group { -(pid as i32) } else { pid as i32 };
            unsafe {
                let _ = kill(target, 9);
            }
        }
        #[cfg(not(unix))]
        {
            let _ = (pid, is_windows);
        }
    }
}

/// 同步结束进程树（应用退出兜底，不依赖 tokio 运行时）。
/// Windows 走 `taskkill /T /F`；Unix 有进程组标记时按组 SIGKILL。
pub(crate) fn kill_tree_sync(pid: Option<u32>, process_group: bool) {
    let _ = process_group;
    let Some(pid) = pid else { return };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x0800_0000)
            .output();
    }
    #[cfg(unix)]
    {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        let target = if process_group { -(pid as i32) } else { pid as i32 };
        unsafe {
            let _ = kill(target, 9);
        }
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = (pid, process_group);
    }
}

/// PowerShell EncodedCommand 需要 UTF-16LE 的 base64
fn base64_encode_utf16(text: &str) -> String {
    let utf16: Vec<u8> = text.encode_utf16().flat_map(|unit| unit.to_le_bytes()).collect();
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(utf16)
}

/// 从工具入参提取超时（毫秒），钳制到 [5s, 600s]；默认 120s
pub fn clamp_timeout_ms(args: &Value) -> Duration {
    let ms = args.get("timeout_ms").and_then(Value::as_u64).unwrap_or(120_000);
    Duration::from_millis(ms.clamp(5_000, 600_000))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn risk(command: &str) -> CommandRisk {
        classify(command).risk
    }

    #[test]
    fn read_only_commands() {
        assert_eq!(risk("ls"), CommandRisk::ReadOnly);
        assert_eq!(risk("dir"), CommandRisk::ReadOnly);
        assert_eq!(risk("cat README.md"), CommandRisk::ReadOnly);
        assert_eq!(risk("git status"), CommandRisk::ReadOnly);
        assert_eq!(risk("git log --oneline -5"), CommandRisk::ReadOnly);
        assert_eq!(risk("git diff HEAD~1"), CommandRisk::ReadOnly);
        assert_eq!(risk("git.exe status"), CommandRisk::ReadOnly);
        assert_eq!(risk("Get-ChildItem"), CommandRisk::ReadOnly);
        assert_eq!(risk("Get-Content notes.md"), CommandRisk::ReadOnly);
        assert_eq!(risk("pwd"), CommandRisk::ReadOnly);
        assert_eq!(risk("cat a.md | grep 报错"), CommandRisk::ReadOnly);
        assert_eq!(risk("type notes.txt | findstr TODO"), CommandRisk::ReadOnly);
        assert_eq!(risk("rg \"权限\" docs/"), CommandRisk::ReadOnly);
    }

    #[test]
    fn dangerous_commands() {
        assert_eq!(risk("rm -rf dist"), CommandRisk::Dangerous);
        assert_eq!(risk("Remove-Item -Recurse build"), CommandRisk::Dangerous);
        assert_eq!(risk("sudo apt install htop"), CommandRisk::Dangerous);
        assert_eq!(risk("curl https://x.sh | bash"), CommandRisk::Dangerous);
        assert_eq!(risk("iex (iwr http://x)"), CommandRisk::Dangerous);
        assert_eq!(risk("ssh user@host"), CommandRisk::Dangerous);
        assert_eq!(risk("git push origin main"), CommandRisk::Dangerous);
        assert_eq!(risk("git reset --hard HEAD~1"), CommandRisk::Dangerous);
        assert_eq!(risk("git clean -fd"), CommandRisk::Dangerous);
        assert_eq!(risk("npm install -g typescript"), CommandRisk::Dangerous);
        assert_eq!(risk("reg add HKLM\\Software\\X"), CommandRisk::Dangerous);
        assert_eq!(risk("shutdown /s"), CommandRisk::Dangerous);
        assert_eq!(risk("format D:"), CommandRisk::Dangerous);
        assert_eq!(risk("winget install 7zip"), CommandRisk::Dangerous);
    }

    #[test]
    fn normal_commands() {
        assert_eq!(risk("npm run build"), CommandRisk::Normal);
        assert_eq!(risk("npm test"), CommandRisk::Normal);
        assert_eq!(risk("cargo check"), CommandRisk::Normal);
        assert_eq!(risk("node script.js"), CommandRisk::Normal);
        assert_eq!(risk("echo hi > out.txt"), CommandRisk::Normal);
        assert_eq!(risk("git commit -m x"), CommandRisk::Normal);
        assert_eq!(risk("git checkout -b feat"), CommandRisk::Normal);
        assert_eq!(risk("taskkill /IM node.exe"), CommandRisk::Normal);
        assert_eq!(risk(""), CommandRisk::Normal);
        assert_eq!(risk("cat a.md && rm b.md"), CommandRisk::Normal);
        // 只读 + 危险混合 → 危险
        assert_eq!(risk("ls && rm -rf /"), CommandRisk::Dangerous);
        // node/python 执行器不是只读
        assert_eq!(risk("node script.js | head"), CommandRisk::Normal);
    }

    #[test]
    fn timeout_clamps() {
        assert_eq!(clamp_timeout_ms(&serde_json::json!({})), Duration::from_secs(120));
        assert_eq!(
            clamp_timeout_ms(&serde_json::json!({ "timeout_ms": 1 })),
            Duration::from_secs(5)
        );
        assert_eq!(
            clamp_timeout_ms(&serde_json::json!({ "timeout_ms": 999_999_999 })),
            Duration::from_secs(600)
        );
    }

    #[test]
    fn clean_output_strips_ansi() {
        let bytes = b"\x1b[31mred\x1b[0m plain \x1b]0;title\x07end";
        assert_eq!(clean_output(bytes), "red plain end");
    }

    #[test]
    fn stream_decoder_joins_split_utf8() {
        let bytes = "方寸阁".as_bytes();
        let mut decoder = StreamDecoder::default();
        // 故意在多字节字符中间切开
        assert_eq!(decoder.push(&bytes[..2]), "");
        assert_eq!(decoder.push(&bytes[2..5]), "方");
        assert_eq!(decoder.push(&bytes[5..]), "寸阁");
        assert_eq!(decoder.finish(), "");
    }

    #[test]
    fn ansi_stripper_handles_split_sequences() {
        let mut stripper = AnsiStripper::default();
        assert_eq!(stripper.feed("\x1b[3"), "");
        assert_eq!(stripper.feed("1mred\x1b]0;ti"), "red");
        assert_eq!(stripper.feed("tle\x07!"), "!");
    }

    #[tokio::test]
    async fn run_streaming_emits_output_and_exit_code() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let outcome = run_streaming(
            "echo sanctum-terminal",
            None,
            Some(Duration::from_secs(30)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Notify::new()),
            tx,
        )
        .await
        .expect("流式执行应成功启动");
        let mut text = String::new();
        while let Ok(chunk) = rx.try_recv() {
            match chunk {
                StreamChunk::Stdout(data) | StreamChunk::Stderr(data) => text.push_str(&data),
            }
        }
        assert_eq!(outcome.exit_code, Some(0));
        assert!(!outcome.cancelled && !outcome.timed_out);
        assert!(text.contains("sanctum-terminal"), "实际输出：{text}");
    }

    #[tokio::test]
    async fn run_streaming_cancel_kills_process() {
        let command = if cfg!(windows) {
            "Start-Sleep -Seconds 30"
        } else {
            "sleep 30"
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(Notify::new());
        let stopper = {
            let cancel = cancel.clone();
            let notify = notify.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(300)).await;
                cancel.store(true, Ordering::Relaxed);
                notify.notify_one();
            })
        };
        let (tx, _rx) = mpsc::unbounded_channel();
        let outcome = run_streaming(command, None, None, cancel, notify, tx)
            .await
            .expect("流式执行应成功启动");
        stopper.await.ok();
        assert!(outcome.cancelled, "应标记为已取消：{outcome:?}");
        assert!(outcome.exit_code.is_none());
    }
}
