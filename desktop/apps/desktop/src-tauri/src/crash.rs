//! 崩溃捕获与恢复（B-23）。
//!
//! 分三层，互不依赖：
//! 1. **Rust panic hook**：进程内任何线程 panic 都写一份 `cache/crash/panic-*.json`
//!    （时间 / 线程 / message / location / 短 backtrace）。hook 内绝不碰 SQLite，
//!    路径解析与写文件包 `catch_unwind`，失败静默——诊断绝不能把崩溃放大成死锁
//!    或二次 panic。
//! 2. **运行标记**：`setup` 第一行写 `session.json`（`cleanExit:false`）；正常退出
//!    （`RunEvent::Exit`）与主动重启（恢复 / 迁移）前写 `cleanExit:true`。下次启动
//!    读上次标记 + 晚于其结束时刻的 panic 记录，判定「上次异常退出」。
//! 3. **IPC**：`crash_status` 把上次运行报告与最近 panic 交给前端；前端写进
//!    boot-log 并在工作台顶部提示。`debug_crash` 仅调试构建真正 abort（验收用）。
//!
//! 为什么标记放在 `setup` 而不是 `run()` 开头：单实例插件在 setup 之前拦截第二
//! 实例，若第二实例也写标记，会把首实例的运行状态覆盖成「未清理退出」。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

/// panic 记录保留份数（超过按时间删最旧）
const PANIC_RETAIN: usize = 10;
/// backtrace 最多保留行数 / 单行长度
const BACKTRACE_LINES: usize = 20;
const BACKTRACE_LINE_LIMIT: usize = 400;
const SESSION_FILE: &str = "session.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PanicRecord {
    /// epoch 毫秒（前端格式化为本地时间）
    pub at_ms: i64,
    pub thread: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    /// 已裁剪的 backtrace 行（空 = 未捕获到）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub backtrace: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMarker {
    pub pid: u32,
    pub started_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<i64>,
    #[serde(default)]
    pub clean_exit: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviousRunReport {
    /// 上次进程没有走干净退出，或留下了崩溃记录
    pub unclean: bool,
    pub started_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<i64>,
    pub panics: Vec<PanicRecord>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashStatus {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous: Option<PreviousRunReport>,
    /// 最近 panic 记录（最多 5 条，最新在前）
    pub panics: Vec<PanicRecord>,
}

/// 上次运行报告（进程内单次写入；前端启动时读取）
static PREVIOUS: Mutex<Option<PreviousRunReport>> = Mutex::new(None);
/// panic hook 重入保护（hook 内写文件失败 / panic 时不再递归）
static IN_HOOK: AtomicBool = AtomicBool::new(false);

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn crash_dir() -> PathBuf {
    let dir = crate::paths::cache_root().join("crash");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn session_path() -> PathBuf {
    crash_dir().join(SESSION_FILE)
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    {
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.flush()?;
    }
    // Windows 上 rename 不能覆盖已存在文件
    let _ = std::fs::remove_file(path);
    std::fs::rename(&tmp, path)
}

fn panic_files() -> Vec<PathBuf> {
    let dir = crash_dir();
    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .map(|name| name.starts_with("panic-") && name.ends_with(".json"))
                .unwrap_or(false)
        })
        .collect();
    files.sort();
    files
}

fn prune_panics() {
    let files = panic_files();
    if files.len() <= PANIC_RETAIN {
        return;
    }
    for path in &files[..files.len() - PANIC_RETAIN] {
        let _ = std::fs::remove_file(path);
    }
}

fn read_panics_newer_than(since_ms: Option<i64>) -> Vec<PanicRecord> {
    let mut records: Vec<PanicRecord> = panic_files()
        .iter()
        .rev()
        .filter_map(|path| read_json::<PanicRecord>(path))
        .collect();
    if let Some(since) = since_ms {
        records.retain(|record| record.at_ms >= since);
    }
    records.sort_by(|left, right| right.at_ms.cmp(&left.at_ms));
    records
}

/// 安装 panic hook：写崩溃记录后继续走默认 hook（保留 stderr 输出）。
pub fn install_hooks() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if IN_HOOK.swap(true, Ordering::SeqCst) {
            default_hook(info);
            return;
        }
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let message = panic_message(info);
            let location = info.location().map(|location| {
                format!(
                    "{}:{}:{}",
                    location.file(),
                    location.line(),
                    location.column()
                )
            });
            let record = PanicRecord {
                at_ms: now_ms(),
                thread: std::thread::current()
                    .name()
                    .unwrap_or("unnamed")
                    .to_string(),
                message: truncate(&message, 2000),
                location,
                backtrace: capture_backtrace(),
            };
            if let Ok(bytes) = serde_json::to_vec_pretty(&record) {
                let path = crash_dir().join(format!(
                    "panic-{:013}-{}.json",
                    record.at_ms,
                    std::process::id()
                ));
                let _ = write_atomic(&path, &bytes);
                prune_panics();
            }
        }));
        IN_HOOK.store(false, Ordering::SeqCst);
        default_hook(info);
    }));
}

fn panic_message(info: &std::panic::PanicHookInfo<'_>) -> String {
    if let Some(value) = info.payload().downcast_ref::<&str>() {
        return (*value).to_string();
    }
    if let Some(value) = info.payload().downcast_ref::<String>() {
        return value.clone();
    }
    "panic（payload 不是字符串）".to_string()
}

fn truncate(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut out: String = text.chars().take(limit).collect();
    out.push_str("…（已截断）");
    out
}

fn capture_backtrace() -> Vec<String> {
    let backtrace = std::backtrace::Backtrace::force_capture().to_string();
    backtrace
        .lines()
        .filter(|line| !line.trim().is_empty())
        .take(BACKTRACE_LINES)
        .map(|line| truncate(line.trim(), BACKTRACE_LINE_LIMIT))
        .collect()
}

/// 启动时调用（`setup` 第一行）：判定上次运行是否异常，随后写入本次运行标记。
pub fn begin_session() -> Option<PreviousRunReport> {
    let marker: Option<SessionMarker> = read_json(&session_path());
    let since = marker.as_ref().map(|marker| {
        // 上次干净退出：只看退出之后产生的 panic（例如退出阶段崩溃）；
        // 上次未清理退出：本轮运行期间（标记写入之后）的 panic 才算
        if marker.clean_exit {
            marker.finished_at_ms.unwrap_or(i64::MAX)
        } else {
            marker.started_at_ms
        }
    });
    let panics = read_panics_newer_than(since);
    let previous = match &marker {
        Some(marker) if !marker.clean_exit || !panics.is_empty() => Some(PreviousRunReport {
            unclean: true,
            started_at_ms: marker.started_at_ms,
            finished_at_ms: marker.finished_at_ms,
            panics,
        }),
        None if !panics.is_empty() => Some(PreviousRunReport {
            unclean: true,
            started_at_ms: panics
                .first()
                .map(|record| record.at_ms)
                .unwrap_or_else(now_ms),
            finished_at_ms: None,
            panics,
        }),
        _ => None,
    };
    *PREVIOUS.lock() = previous.clone();

    let current = SessionMarker {
        pid: std::process::id(),
        started_at_ms: now_ms(),
        finished_at_ms: None,
        clean_exit: false,
    };
    if let Ok(bytes) = serde_json::to_vec_pretty(&current) {
        let _ = write_atomic(&session_path(), &bytes);
    }
    previous
}

/// 正常退出 / 主动重启前调用：把本次运行标记为干净退出。
pub fn mark_clean_exit() {
    let marker: Option<SessionMarker> = read_json(&session_path());
    let Some(mut marker) = marker else {
        return;
    };
    if marker.clean_exit {
        return;
    }
    marker.clean_exit = true;
    marker.finished_at_ms = Some(now_ms());
    if let Ok(bytes) = serde_json::to_vec_pretty(&marker) {
        let _ = write_atomic(&session_path(), &bytes);
    }
}

fn previous_report() -> Option<PreviousRunReport> {
    PREVIOUS.lock().clone()
}

#[tauri::command]
pub fn crash_status() -> CrashStatus {
    CrashStatus {
        previous: previous_report(),
        panics: read_panics_newer_than(None).into_iter().take(5).collect(),
    }
}

/// 调试构建验收入口：在后台线程 panic 后直接 abort（模拟未捕获崩溃，
/// 不写 cleanExit）。发布构建只返回错误，绝不让 IPC 触发进程退出。
#[tauri::command]
pub fn debug_crash() -> Result<(), String> {
    #[cfg(debug_assertions)]
    {
        std::thread::spawn(|| {
            let _ = std::panic::catch_unwind(|| {
                panic!("B-23 崩溃捕获验收：debug_crash 主动触发");
            });
            std::process::abort();
        });
        Ok(())
    }
    #[cfg(not(debug_assertions))]
    {
        Err("debug_crash 仅在调试构建可用".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "fangcun-crash-test-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn marker_roundtrip_and_clean_exit() {
        let dir = temp_dir("marker");
        let path = dir.join(SESSION_FILE);
        let marker = SessionMarker {
            pid: 42,
            started_at_ms: 1000,
            finished_at_ms: None,
            clean_exit: false,
        };
        write_atomic(&path, &serde_json::to_vec(&marker).unwrap()).unwrap();
        let read: SessionMarker = read_json(&path).unwrap();
        assert_eq!(read, marker);

        let mut clean = marker.clone();
        clean.clean_exit = true;
        clean.finished_at_ms = Some(2000);
        write_atomic(&path, &serde_json::to_vec(&clean).unwrap()).unwrap();
        let read: SessionMarker = read_json(&path).unwrap();
        assert!(read.clean_exit);
        assert_eq!(read.finished_at_ms, Some(2000));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn panic_wire_shape_is_camel_case() {
        let record = PanicRecord {
            at_ms: 1,
            thread: "main".into(),
            message: "boom".into(),
            location: Some("src/lib.rs:1:1".into()),
            backtrace: vec!["frame".into()],
        };
        let value = serde_json::to_value(&record).unwrap();
        assert_eq!(value["atMs"], 1);
        assert_eq!(value["message"], "boom");
        assert_eq!(value["backtrace"][0], "frame");

        let report = PreviousRunReport {
            unclean: true,
            started_at_ms: 10,
            finished_at_ms: None,
            panics: vec![record],
        };
        let value = serde_json::to_value(&report).unwrap();
        assert_eq!(value["unclean"], true);
        assert_eq!(value["startedAtMs"], 10);
        assert!(value.get("finishedAtMs").is_none());
    }

    #[test]
    fn panic_records_are_pruned_to_limit() {
        // 直接验证文件名排序 + 裁剪逻辑（不触碰真实 crash 目录）
        let dir = temp_dir("prune");
        for index in 0..(PANIC_RETAIN + 3) {
            let name = format!("panic-{:013}-1.json", index);
            std::fs::write(dir.join(name), b"{}").unwrap();
        }
        let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.path())
            .collect();
        files.sort();
        for path in &files[..files.len() - PANIC_RETAIN] {
            std::fs::remove_file(path).unwrap();
        }
        let remaining = std::fs::read_dir(&dir).unwrap().count();
        assert_eq!(remaining, PANIC_RETAIN);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn truncate_keeps_prefix_and_marks_overflow() {
        let text = "崩".repeat(10);
        let result = truncate(&text, 4);
        assert!(result.starts_with("崩崩崩崩"));
        assert!(result.ends_with("（已截断）"));
    }
}
