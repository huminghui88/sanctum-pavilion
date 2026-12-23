//! 终端面板完整 PTY（A-07）：portable-pty 常驻 shell + 前端 xterm。
//!
//! 对标 ZCode `packages/services/src/terminal/terminalService.ts`：
//! - `terminal_open / write / resize / close` 四条 IPC（对应 ZCode 的
//!   create / write / resize / dispose）+ started / data / exit / error 事件；
//! - shell 候选链（Windows pwsh → powershell → ComSpec → cmd；Unix $SHELL → zsh → bash → sh）；
//! - `TERM=xterm-256color` / `COLORTERM=truecolor`，PTY 原始字节以 base64 直送前端，
//!   由 xterm 自行解码（跨 chunk UTF-8 安全，不做 ANSI 剥离）；
//! - 终端是用户直接操作，不走智能体审批；cwd 在启动时限定项目根 / 会话 scratch；
//! - 常驻会话：关闭抽屉不结束（前端保持挂载隐藏），仅关终端页签 / 删除会话 / 退出应用终止。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use parking_lot::Mutex;
use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::AppState;

/// 单次 stdin 写入上限（字节）：容纳整段粘贴；防止把超大载荷塞进单条 IPC
const MAX_INPUT_BYTES: usize = 1024 * 1024;
const MIN_COLS: u16 = 2;
const MAX_COLS: u16 = 1_000;
const MIN_ROWS: u16 = 1;
const MAX_ROWS: u16 = 1_000;
const READ_CHUNK_BYTES: usize = 16 * 1024;
/// shell 退出后等待读端收尾的上限（避免子进程占着 PTY 导致 exit 事件迟到）
const READER_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpenInput {
    pub session_id: String,
    #[serde(default)]
    pub workspace_roots: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TerminalEvent {
    /// 必须在任何 Data 之前送达：前端要立刻拿到 id 才能把 xterm 的应答
    /// （如 DSR `ESC[6n` 的 CPR 回复）写回 PTY，否则 PowerShell 会一直等光标位置。
    Started {
        id: String,
        cwd: String,
        shell: String,
    },
    /// PTY 原始输出（base64）：xterm 自行处理 UTF-8 / ANSI / 光标
    Data { data: String },
    Exit {
        #[serde(rename = "exitCode")]
        exit_code: Option<i32>,
        signal: Option<String>,
    },
    Error { message: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpenResult {
    pub id: String,
    pub cwd: String,
    pub shell: String,
    pub pid: Option<u32>,
    /// "windows" / "unix"：前端据此设置 xterm 的 ConPTY 行为
    pub platform: &'static str,
}

static SESSION_SEQUENCE: AtomicU64 = AtomicU64::new(1);

fn next_session_id() -> String {
    format!(
        "pty-{}-{}",
        std::process::id(),
        SESSION_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    )
}

fn clamp_terminal_size(cols: u16, rows: u16) -> (u16, u16) {
    (cols.clamp(MIN_COLS, MAX_COLS), rows.clamp(MIN_ROWS, MAX_ROWS))
}

/// Windows `canonicalize()` 返回 `\\?\D:\...`（verbatim）形式；直接作为 PTY 的
/// 启动目录会让 PowerShell 提示符 / `Get-Location` 显示扩展路径前缀。
/// 调用方已完成 canonicalize 包含校验，这里只做展示 / 启动用的普通化。
fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        use std::ffi::OsString;
        use std::os::windows::ffi::{OsStrExt, OsStringExt};

        const VERBATIM: &[u16] = &[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
        const UNC: &[u16] = &[b'U' as u16, b'N' as u16, b'C' as u16, b'\\' as u16];
        let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        if let Some(rest) = wide.strip_prefix(VERBATIM) {
            if let Some(unc) = rest.strip_prefix(UNC) {
                let mut normalized = vec![b'\\' as u16, b'\\' as u16];
                normalized.extend_from_slice(unc);
                return PathBuf::from(OsString::from_wide(&normalized));
            }
            return PathBuf::from(OsString::from_wide(rest));
        }
    }
    path.to_path_buf()
}

/// 一个常驻 PTY 会话：shell 进程 + 读写端 + 前端事件通道。
struct PtySession {
    id: String,
    session_id: String,
    pid: Option<u32>,
    /// Unix 进程组 / 会话首进程（portable-pty 的 `process_group_leader`）
    process_group: Option<u32>,
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    /// 前端事件通道；关闭时置 None，之后不再向已销毁的面板发送
    output: Mutex<Option<Channel<TerminalEvent>>>,
    alive: AtomicBool,
}

impl PtySession {
    fn emit(&self, event: TerminalEvent) -> bool {
        let channel = self.output.lock();
        match channel.as_ref() {
            Some(channel) => channel.send(event).is_ok(),
            None => false,
        }
    }

    fn push_data(&self, bytes: &[u8]) -> bool {
        if bytes.is_empty() {
            return true;
        }
        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
        self.emit(TerminalEvent::Data { data })
    }

    fn write_input(&self, data: &str) -> Result<(), String> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err("终端已退出，请点击「重启」开启新会话".to_string());
        }
        let mut writer = self.writer.lock();
        writer
            .write_all(data.as_bytes())
            .map_err(|error| format!("写入终端失败：{error}"))?;
        writer
            .flush()
            .map_err(|error| format!("写入终端失败：{error}"))
    }

    fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        self.master
            .lock()
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| format!("调整终端尺寸失败：{error}"))
    }

    /// shell 自然退出：先等读端排空再通知前端，保证最后一屏输出先于 exit 到达。
    fn finish(&self, exit_code: Option<i32>, signal: Option<String>) {
        if !self.alive.swap(false, Ordering::SeqCst) {
            return;
        }
        if !self.emit(TerminalEvent::Exit { exit_code, signal }) {
            // 前端已销毁：摘掉通道，下一次 terminal_open 的 prune 可回收
            self.output.lock().take();
        }
    }

    /// 结束进程树：Windows 走 taskkill /T，Unix 优先按 PTY 进程组 killpg。
    fn kill(&self) {
        if !self.alive.swap(false, Ordering::SeqCst) {
            return;
        }
        let target = self.process_group.or(self.pid);
        crate::agent::tools::command::kill_tree_sync(target, true);
        let _ = self.killer.lock().kill();
    }

    fn shutdown(&self) {
        // 先摘掉通道：面板已关闭 / 会话被删除，后续输出不再需要排队
        self.output.lock().take();
        self.kill();
    }
}

/// 常驻 PTY 注册表（AppState 持有）；按应用会话 id 支持删除会话时批量清理。
#[derive(Default)]
pub struct PtyHub {
    sessions: Mutex<HashMap<String, Arc<PtySession>>>,
}

impl PtyHub {
    pub fn new() -> Self {
        Self::default()
    }

    fn insert(&self, session: Arc<PtySession>) {
        let previous = { self.sessions.lock().insert(session.id.clone(), session) };
        if let Some(previous) = previous {
            previous.shutdown();
        }
    }

    fn get(&self, id: &str) -> Option<Arc<PtySession>> {
        self.sessions.lock().get(id).cloned()
    }

    fn close(&self, id: &str) -> bool {
        let session = self.sessions.lock().remove(id);
        let Some(session) = session else {
            return false;
        };
        session.shutdown();
        true
    }

    /// 清理已结束且通道已摘除的会话（WebView reload 后旧 Channel 失效留下的空壳）
    fn prune_closed(&self) {
        self.sessions.lock().retain(|_, session| {
            session.alive.load(Ordering::SeqCst) || session.output.lock().is_some()
        });
    }

    /// 删除会话：结束该会话的全部终端（每个会话通常只有一个）
    pub fn shutdown_session(&self, session_id: &str) {
        let removed: Vec<Arc<PtySession>> = {
            let mut sessions = self.sessions.lock();
            let ids: Vec<String> = sessions
                .iter()
                .filter(|(_, session)| session.session_id == session_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| sessions.remove(&id))
                .collect()
        };
        for session in removed {
            session.shutdown();
        }
    }

    /// 应用退出：结束全部常驻 shell（Drop 兜底再调一次，幂等）
    pub fn shutdown_all(&self) {
        let sessions: Vec<Arc<PtySession>> =
            self.sessions.lock().drain().map(|(_, session)| session).collect();
        for session in sessions {
            session.shutdown();
        }
    }
}

impl Drop for PtyHub {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}

/// PTY 进程的底层句柄（生产路径与单测共用）
struct PtyProcess {
    reader: Box<dyn Read + Send>,
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
    process_group: Option<u32>,
}

fn open_pty_process(
    shell: &Path,
    args: &[&str],
    cwd: &Path,
    cols: u16,
    rows: u16,
) -> Result<PtyProcess, String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| format!("创建 PTY 失败：{error}"))?;

    let mut command = CommandBuilder::new(shell);
    command.args(args);
    command.cwd(cwd);
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    // ZCode `resolveTerminalEnv` 同口径：C / POSIX locale 下补 UTF-8，
    // 避免中文输出在 Unix 终端里乱码
    #[cfg(unix)]
    {
        let lang = std::env::var("LANG").unwrap_or_default();
        if lang.trim().is_empty() || lang == "C" || lang == "POSIX" {
            command.env("LANG", "C.UTF-8");
        }
    }

    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| format!("启动 shell 失败：{error}"))?;
    drop(pair.slave);

    let killer = child.clone_killer();
    let pid = child.process_id();
    #[cfg(unix)]
    let process_group = pair
        .master
        .process_group_leader()
        .and_then(|pgid| u32::try_from(pgid).ok());
    #[cfg(not(unix))]
    let process_group = None;
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|error| format!("读取终端输出失败：{error}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|error| format!("写入终端失败：{error}"))?;

    Ok(PtyProcess {
        reader,
        writer,
        master: pair.master,
        child,
        killer,
        pid,
        process_group,
    })
}

fn shell_candidates() -> Vec<String> {
    #[cfg(windows)]
    {
        let mut candidates = vec!["pwsh.exe".to_string(), "powershell.exe".to_string()];
        if let Some(comspec) = std::env::var_os("ComSpec") {
            let value = comspec.to_string_lossy().trim().to_string();
            if !value.is_empty() {
                candidates.push(value);
            }
        }
        candidates.push("cmd.exe".to_string());
        candidates
    }
    #[cfg(unix)]
    {
        let mut candidates = Vec::new();
        if let Some(shell) = std::env::var_os("SHELL") {
            let value = shell.to_string_lossy().trim().to_string();
            if !value.is_empty() {
                candidates.push(value);
            }
        }
        candidates.extend([
            "/bin/zsh".to_string(),
            "/bin/bash".to_string(),
            "/bin/sh".to_string(),
        ]);
        candidates
    }
    #[cfg(not(any(windows, unix)))]
    {
        Vec::new()
    }
}

fn resolve_shell() -> Result<(PathBuf, String), String> {
    let candidates = shell_candidates();
    for candidate in &candidates {
        if let Some(path) = find_executable(candidate) {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(candidate)
                .to_string();
            return Ok((path, name));
        }
    }
    Err(format!(
        "未找到可用的 shell（已尝试：{}）",
        candidates.join("、")
    ))
}

fn find_executable(candidate: &str) -> Option<PathBuf> {
    let candidate = candidate.trim();
    if candidate.is_empty() {
        return None;
    }
    let path = Path::new(candidate);
    let looks_like_path = path.is_absolute()
        || candidate.contains(std::path::MAIN_SEPARATOR)
        || candidate.contains('/');
    if looks_like_path {
        return is_executable(path).then(|| path.to_path_buf());
    }

    let mut names = vec![candidate.to_string()];
    #[cfg(windows)]
    {
        if path.extension().is_none() {
            let pathext =
                std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
            for ext in pathext.split(';') {
                let ext = ext.trim();
                if !ext.is_empty() {
                    names.push(format!("{candidate}{ext}"));
                }
            }
        }
    }

    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in &names {
            let full = dir.join(name);
            if is_executable(&full) {
                return Some(full);
            }
        }
    }
    None
}

fn is_executable(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// PowerShell 5.1 的 PSReadLine 在 ConPTY 下重绘会带黑底（ESC[40m）。
/// 与 ZCode `terminalDataTransform.ts` 同口径改成默认背景（ESC[49m）。
/// 序列可能跨读块，因此保留可能是前缀的尾部。
struct PwshRedrawFilter {
    pending: Vec<u8>,
}

impl PwshRedrawFilter {
    const SEQ: &'static [u8] = b"\x1b[40m";
    const REPLACEMENT: &'static [u8] = b"\x1b[49m";

    fn new() -> Self {
        Self { pending: Vec::new() }
    }

    fn feed(&mut self, bytes: &[u8]) -> Vec<u8> {
        self.pending.extend_from_slice(bytes);
        let mut output = Vec::with_capacity(self.pending.len());
        let mut index = 0;
        while index < self.pending.len() {
            let rest = &self.pending[index..];
            if rest.starts_with(Self::SEQ) {
                output.extend_from_slice(Self::REPLACEMENT);
                index += Self::SEQ.len();
                continue;
            }
            // 尾部可能是 SEQ 的前缀：留到下一块，避免拆开替换序列
            if rest.len() < Self::SEQ.len() && Self::SEQ.starts_with(rest) {
                break;
            }
            output.push(self.pending[index]);
            index += 1;
        }
        self.pending.drain(..index);
        output
    }
}

fn read_loop(
    session: Arc<PtySession>,
    mut reader: Box<dyn Read + Send>,
    powershell_redraw: bool,
    eof: std::sync::mpsc::Sender<()>,
    started: TerminalEvent,
) {
    // started 与后续 data 都在本线程串行发送：保证前端先拿到 id，
    // 否则 xterm 的 DSR（ESC[6n）应答会因 id 为空被丢弃，PowerShell 会挂起。
    if !session.emit(started) {
        session.shutdown();
        let _ = eof.send(());
        return;
    }
    let mut filter = powershell_redraw.then(PwshRedrawFilter::new);
    let mut buffer = vec![0u8; READ_CHUNK_BYTES];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => {
                let data = match filter.as_mut() {
                    Some(filter) => filter.feed(&buffer[..n]),
                    None => buffer[..n].to_vec(),
                };
                if !session.push_data(&data) {
                    // 前端面板已销毁：结束进程树，避免无主 shell
                    session.shutdown();
                    break;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => {
                // 读端已坏：先告知前端，再结束 shell（读线程退出后没有消费方）
                let _ = session.emit(TerminalEvent::Error {
                    message: format!("读取终端输出失败：{error}"),
                });
                session.shutdown();
                break;
            }
        }
    }
    let _ = eof.send(());
}

fn spawn_session(
    id: String,
    app_session_id: String,
    cwd: PathBuf,
    cols: u16,
    rows: u16,
    channel: Channel<TerminalEvent>,
    hub: Arc<PtyHub>,
) -> Result<TerminalOpenResult, String> {
    // canonicalize 的 \\?\ 前缀不适合作为 shell 的 cwd（PowerShell 会原样显示）
    let cwd = strip_verbatim_prefix(&cwd);
    let (shell_path, shell_name) = resolve_shell()?;
    let process = open_pty_process(&shell_path, &[], &cwd, cols, rows)?;
    let PtyProcess {
        reader,
        writer,
        master,
        mut child,
        killer,
        pid,
        process_group,
    } = process;

    let session = Arc::new(PtySession {
        id: id.clone(),
        session_id: app_session_id,
        pid,
        process_group,
        writer: Mutex::new(writer),
        master: Mutex::new(master),
        killer: Mutex::new(killer),
        output: Mutex::new(Some(channel)),
        alive: AtomicBool::new(true),
    });

    // 先登记再启动读线程：前端拿到 id 后可能立刻用 terminal_write 回 DSR 应答，
    // 必须保证 write 到达时注册表里已有该会话。
    hub.insert(session.clone());

    let cwd_text = cwd.to_string_lossy().to_string();
    let started = TerminalEvent::Started {
        id: id.clone(),
        cwd: cwd_text.clone(),
        shell: shell_name.clone(),
    };

    let (eof_tx, eof_rx) = std::sync::mpsc::channel::<()>();
    let reader_session = session.clone();
    let powershell_redraw = cfg!(windows) && shell_name.eq_ignore_ascii_case("powershell.exe");
    if let Err(error) = std::thread::Builder::new()
        .name(format!("pty-read-{id}"))
        .spawn(move || read_loop(reader_session, reader, powershell_redraw, eof_tx, started))
    {
        hub.close(&id);
        return Err(format!("启动终端读取线程失败：{error}"));
    }

    let waiter_session = session.clone();
    if let Err(error) = std::thread::Builder::new()
        .name(format!("pty-wait-{id}"))
        .spawn(move || {
            let status = child.wait().ok();
            // shell 退出后最多等 5s 让读端排空：保证最后一屏输出先于 exit 事件
            let _ = eof_rx.recv_timeout(READER_DRAIN_TIMEOUT);
            let (exit_code, signal) = match status {
                Some(status) => (
                    i32::try_from(status.exit_code()).ok(),
                    status.signal().map(str::to_string),
                ),
                None => (None, None),
            };
            waiter_session.finish(exit_code, signal);
        })
    {
        hub.close(&id);
        return Err(format!("启动终端等待线程失败：{error}"));
    }

    Ok(TerminalOpenResult {
        id,
        cwd: cwd_text,
        shell: shell_name,
        pid,
        platform: if cfg!(windows) { "windows" } else { "unix" },
    })
}

/// 启动终端：解析工作区 / cwd → 选择 shell → 打开 PTY → 返回会话 id。
#[tauri::command]
pub async fn terminal_open(
    state: State<'_, AppState>,
    input: TerminalOpenInput,
    on_event: Channel<TerminalEvent>,
) -> AppResult<TerminalOpenResult> {
    let (cols, rows) = clamp_terminal_size(input.cols, input.rows);
    // 项目会话用前端传入的当前工作区根；无项目会话使用会话私有 scratch。
    let roots = if input
        .workspace_roots
        .iter()
        .any(|root| !root.trim().is_empty())
    {
        input.workspace_roots.clone()
    } else {
        let session_id = input.session_id.trim();
        if session_id.is_empty() {
            return Err(AppError::msg(
                "当前没有可用的工作区目录，无法启动终端",
            ));
        }
        let scratch = crate::paths::agent_scratch_dir(session_id)?;
        vec![scratch.to_string_lossy().to_string()]
    };
    let cwd = crate::agent::tools::resolve_cwd_in_roots(&roots, input.cwd.as_deref())
        .map_err(AppError::msg)?;

    let id = next_session_id();
    let app_session_id = input.session_id.clone();
    let spawn_id = id.clone();
    // 顺手清掉 WebView reload 留下的已关闭会话，避免注册表随时间累积
    state.terminal.prune_closed();
    let hub = state.terminal.clone();
    tokio::task::spawn_blocking(move || {
        spawn_session(spawn_id, app_session_id, cwd, cols, rows, on_event, hub)
    })
    .await
    .map_err(|error| AppError::msg(format!("终端启动任务失败：{error}")))?
    .map_err(AppError::msg)
}

/// 写入 stdin（xterm `onData` 原样转发）。
#[tauri::command]
pub fn terminal_write(
    state: State<'_, AppState>,
    id: String,
    data: String,
) -> AppResult<()> {
    if data.len() > MAX_INPUT_BYTES {
        return Err(AppError::msg(format!(
            "终端输入过长（上限 {} KB）",
            MAX_INPUT_BYTES / 1024
        )));
    }
    let session = state
        .terminal
        .get(&id)
        .ok_or_else(|| AppError::msg("终端会话不存在或已结束"))?;
    session.write_input(&data).map_err(AppError::msg)
}

/// 同步 PTY 尺寸（xterm FitAddon 计算出的 cols/rows）。
#[tauri::command]
pub fn terminal_resize(
    state: State<'_, AppState>,
    id: String,
    cols: u16,
    rows: u16,
) -> AppResult<()> {
    let (cols, rows) = clamp_terminal_size(cols, rows);
    let session = state
        .terminal
        .get(&id)
        .ok_or_else(|| AppError::msg("终端会话不存在或已结束"))?;
    session.resize(cols, rows).map_err(AppError::msg)
}

/// 结束终端并移除注册表条目；返回 false 表示会话已不存在。
#[tauri::command]
pub fn terminal_close(state: State<'_, AppState>, id: String) -> bool {
    state.terminal.close(&id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_terminal_size() {
        assert_eq!(clamp_terminal_size(0, 0), (MIN_COLS, MIN_ROWS));
        assert_eq!(clamp_terminal_size(120, 40), (120, 40));
        assert_eq!(clamp_terminal_size(9_999, 9_999), (MAX_COLS, MAX_ROWS));
    }

    #[test]
    fn powershell_redraw_filter_handles_split_sequence() {
        let mut filter = PwshRedrawFilter::new();
        assert_eq!(filter.feed(b"a\x1b[4"), b"a");
        assert_eq!(filter.feed(b"0mb"), b"\x1b[49mb");
        // 完整序列与普通转义不受影响
        let mut filter = PwshRedrawFilter::new();
        assert_eq!(filter.feed(b"\x1b[40mok"), b"\x1b[49mok");
        let mut filter = PwshRedrawFilter::new();
        assert_eq!(filter.feed(b"\x1b[31mred"), b"\x1b[31mred");
    }

    #[test]
    fn shell_candidates_prefer_platform_defaults() {
        let candidates = shell_candidates();
        assert!(!candidates.is_empty());
        #[cfg(windows)]
        {
            assert_eq!(candidates.first().map(String::as_str), Some("pwsh.exe"));
            assert!(candidates.iter().any(|value| value == "cmd.exe"));
        }
        #[cfg(unix)]
        assert!(candidates.iter().any(|value| value == "/bin/sh"));
    }

    #[test]
    fn resolves_a_usable_shell() {
        let (path, name) = resolve_shell().expect("应能找到可用 shell");
        assert!(path.is_absolute(), "{}", path.display());
        assert!(!name.is_empty());
    }

    #[test]
    fn strips_windows_verbatim_cwd_prefix() {
        #[cfg(windows)]
        {
            assert_eq!(
                strip_verbatim_prefix(Path::new(r"\\?\D:\Work\SP")),
                PathBuf::from(r"D:\Work\SP")
            );
            assert_eq!(
                strip_verbatim_prefix(Path::new(r"\\?\UNC\server\share\dir")),
                PathBuf::from(r"\\server\share\dir")
            );
            // 普通路径与 UNC 原样保留
            assert_eq!(
                strip_verbatim_prefix(Path::new(r"D:\Work\SP")),
                PathBuf::from(r"D:\Work\SP")
            );
            assert_eq!(
                strip_verbatim_prefix(Path::new(r"\\server\share\dir")),
                PathBuf::from(r"\\server\share\dir")
            );
        }
        #[cfg(not(windows))]
        assert_eq!(
            strip_verbatim_prefix(Path::new("/tmp/work")),
            PathBuf::from("/tmp/work")
        );
    }

    #[test]
    fn pty_round_trip_smoke() {
        let cwd = std::env::temp_dir();
        #[cfg(windows)]
        let (shell, args) = {
            let (shell, _) = resolve_shell().expect("应能找到可用 shell");
            (
                shell,
                vec!["-NoLogo", "-NoProfile", "-Command", "Write-Output pty-ok"],
            )
        };
        #[cfg(unix)]
        let (shell, args) = (PathBuf::from("/bin/sh"), vec!["-c", "echo pty-ok"]);
        #[cfg(not(any(windows, unix)))]
        return;

        let process = open_pty_process(&shell, &args, &cwd, 80, 24).expect("打开 PTY 失败");
        // 读端放在独立线程；PowerShell / ConPTY 会发 DSR（ESC[6n）查询光标位置并
        // 等待终端回应，这里模拟 xterm 回 `ESC[1;1R`，否则 shell 会一直阻塞。
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let reader = process.reader;
        let mut writer = process.writer;
        std::thread::spawn(move || {
            let mut reader = reader;
            let mut buffer = [0u8; 4096];
            let mut output = Vec::new();
            let mut scan = Vec::new();
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(n) => {
                        let chunk = &buffer[..n];
                        output.extend_from_slice(chunk);
                        scan.extend_from_slice(chunk);
                        if scan.windows(4).any(|window| window == b"\x1b[6n") {
                            let _ = writer.write_all(b"\x1b[1;1R");
                            let _ = writer.flush();
                            scan.clear();
                        } else if scan.len() > 3 {
                            let keep = scan.len() - 3;
                            scan.drain(..keep);
                        }
                        if output.windows(6).any(|window| window == b"pty-ok") {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = tx.send(String::from_utf8_lossy(&output).to_string());
        });
        let output = rx
            .recv_timeout(Duration::from_secs(15))
            .expect("PTY 未在 15s 内输出");
        assert!(output.contains("pty-ok"), "PTY 实际输出：{output}");
    }
}
