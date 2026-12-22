//! 桌面壳行为（B-21）：系统托盘 + 关闭窗口隐藏到托盘。
//!
//! 对标 ZCode Electron `desktopTray.ts` / `desktopWindowLifecycle.ts`：
//! - 托盘常驻，设置只决定关窗后是否隐藏；
//! - Windows 默认 `closeToTrayOnWindows = true`；
//! - 托盘未就绪（创建失败）时绝不拦截关闭，避免用户失联；
//! - 托盘菜单「新建任务」先显示窗口再通知前端，退出走强制退出。
//!
//! 方寸阁是 Tauri 2：托盘在 Rust `setup` 创建；关闭事件经
//! `tauri::Builder::on_window_event` 拦截；设置值用 AtomicBool 缓存，
//! 避免主线程关窗时抢 SQLite 锁。

use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::Mutex;
use rusqlite::Connection;
use serde::Serialize;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::db;
use crate::error::AppResult;
use crate::AppState;

/// 关闭行为设置键（kv；值为 JSON bool）
pub const CLOSE_TO_TRAY_KEY: &str = "fangcun-close-to-tray";
/// 默认开启：与 ZCode Windows 默认一致，长任务不因点 X 被中断
pub const DEFAULT_CLOSE_TO_TRAY: bool = true;

pub const TRAY_SHOW_ID: &str = "tray-show";
pub const TRAY_NEW_TASK_ID: &str = "tray-new-task";
pub const TRAY_QUIT_ID: &str = "tray-quit";
/// 前端 `listen` 的托盘事件名（Rust → WebView）
pub const TRAY_NEW_TASK_EVENT: &str = "tray-new-task";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    Show,
    NewTask,
    Quit,
}

impl TrayAction {
    pub fn from_id(id: &str) -> Option<Self> {
        match id {
            TRAY_SHOW_ID => Some(Self::Show),
            TRAY_NEW_TASK_ID => Some(Self::NewTask),
            TRAY_QUIT_ID => Some(Self::Quit),
            _ => None,
        }
    }
}

/// 桌面壳运行时状态：关闭行为用原子量缓存，关窗路径不碰数据库锁。
pub struct ShellState {
    close_to_tray: AtomicBool,
    tray_ready: AtomicBool,
    force_quit: AtomicBool,
    /// Tauri `TrayIcon` 是引用计数资源：必须持有到应用退出，Drop 会把图标移出系统托盘。
    _tray: Mutex<Option<TrayIcon>>,
}

impl ShellState {
    pub fn new(close_to_tray: bool) -> Self {
        Self {
            close_to_tray: AtomicBool::new(close_to_tray),
            tray_ready: AtomicBool::new(false),
            force_quit: AtomicBool::new(false),
            _tray: Mutex::new(None),
        }
    }

    pub fn close_to_tray(&self) -> bool {
        self.close_to_tray.load(Ordering::Relaxed)
    }

    pub fn tray_ready(&self) -> bool {
        self.tray_ready.load(Ordering::Relaxed)
    }

    pub fn set_close_to_tray(&self, enabled: bool) {
        self.close_to_tray.store(enabled, Ordering::Relaxed);
    }

    /// 关窗时是否隐藏到托盘：设置开启 + 托盘就绪 + 非强制退出。
    pub fn should_hide_on_close(&self) -> bool {
        should_minimize_to_tray(
            self.close_to_tray(),
            self.tray_ready(),
            self.force_quit.load(Ordering::Relaxed),
        )
    }

    fn attach_tray(&self, tray: TrayIcon) {
        *self._tray.lock() = Some(tray);
        self.tray_ready.store(true, Ordering::Relaxed);
    }
}

/// 只接受 JSON bool（前端写 `"true"` / `"false"`）；缺键 / 坏值回默认 true。
pub fn parse_close_to_tray(raw: Option<&str>) -> bool {
    raw.and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
        .and_then(|value| value.as_bool())
        .unwrap_or(DEFAULT_CLOSE_TO_TRAY)
}

pub fn load_close_to_tray(conn: &Connection) -> bool {
    parse_close_to_tray(
        db::kv_get(conn, CLOSE_TO_TRAY_KEY)
            .ok()
            .flatten()
            .as_deref(),
    )
}

/// 关窗时是否隐藏到托盘：托盘未创建成功 / 正在强制退出时一律放行退出。
pub fn should_minimize_to_tray(
    close_to_tray: bool,
    tray_ready: bool,
    force_quit: bool,
) -> bool {
    close_to_tray && tray_ready && !force_quit
}

/// 单实例唤起 / 托盘点击 / 「显示窗口」共用：隐藏窗口必须先 show 再 focus。
pub fn reveal_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn handle_menu_action(app: &AppHandle, action: TrayAction) {
    match action {
        TrayAction::Show => reveal_main_window(app),
        TrayAction::NewTask => {
            // 先显示窗口再通知，避免事件发到隐藏 / 未聚焦的 webview（ZCode 同口径）
            reveal_main_window(app);
            let _ = app.emit(TRAY_NEW_TASK_EVENT, ());
        }
        TrayAction::Quit => {
            app.state::<ShellState>()
                .force_quit
                .store(true, Ordering::Relaxed);
            app.exit(0);
        }
    }
}

/// 创建托盘（常驻，与 close-to-tray 设置无关）。
/// 图标缺失视为失败：没有可见托盘时绝不能拦截关闭，否则用户会失联。
pub fn build_tray(app: &AppHandle, state: &ShellState) -> Result<(), String> {
    let show = MenuItem::with_id(app, TRAY_SHOW_ID, "显示窗口", true, None::<&str>)
        .map_err(|error| error.to_string())?;
    let new_task = MenuItem::with_id(app, TRAY_NEW_TASK_ID, "新建任务", true, None::<&str>)
        .map_err(|error| error.to_string())?;
    let separator = PredefinedMenuItem::separator(app).map_err(|error| error.to_string())?;
    let quit = MenuItem::with_id(app, TRAY_QUIT_ID, "退出", true, None::<&str>)
        .map_err(|error| error.to_string())?;
    let menu = Menu::with_items(app, &[&show, &new_task, &separator, &quit])
        .map_err(|error| error.to_string())?;

    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| "默认窗口图标缺失，无法创建系统托盘".to_string())?;

    let builder = TrayIconBuilder::with_id("main-tray")
        .tooltip("方寸阁")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            if let Some(action) = TrayAction::from_id(event.id.as_ref()) {
                handle_menu_action(app, action);
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                reveal_main_window(tray.app_handle());
            }
        })
        .icon(icon);

    let tray = builder.build(app).map_err(|error| error.to_string())?;
    state.attach_tray(tray);
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseToTrayState {
    pub close_to_tray: bool,
    pub tray_ready: bool,
}

#[tauri::command]
pub fn close_to_tray_state(state: State<'_, ShellState>) -> CloseToTrayState {
    CloseToTrayState {
        close_to_tray: state.close_to_tray(),
        tray_ready: state.tray_ready(),
    }
}

/// 持久化 + 立即更新运行时缓存；先写库再改内存，写失败不改变当前行为。
#[tauri::command]
pub fn set_close_to_tray(
    state: State<'_, AppState>,
    shell: State<'_, ShellState>,
    enabled: bool,
) -> AppResult<()> {
    let raw = if enabled { "true" } else { "false" };
    let conn = state.db.lock();
    db::kv_set(&conn, CLOSE_TO_TRAY_KEY, Some(raw))?;
    shell.set_close_to_tray(enabled);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        db::init_schema(&conn).unwrap();
        conn
    }

    #[test]
    fn parse_close_to_tray_defaults_true_when_missing_or_invalid() {
        assert!(parse_close_to_tray(None));
        assert!(parse_close_to_tray(Some("")));
        assert!(parse_close_to_tray(Some("1")));
        assert!(parse_close_to_tray(Some("{}")));
        assert!(parse_close_to_tray(Some("\"true\"")));
    }

    #[test]
    fn parse_close_to_tray_reads_json_bool() {
        assert!(parse_close_to_tray(Some("true")));
        assert!(!parse_close_to_tray(Some("false")));
    }

    #[test]
    fn should_minimize_only_when_enabled_ready_and_not_forced() {
        assert!(should_minimize_to_tray(true, true, false));
        assert!(!should_minimize_to_tray(false, true, false));
        assert!(!should_minimize_to_tray(true, false, false));
        assert!(!should_minimize_to_tray(true, true, true));
    }

    #[test]
    fn tray_action_maps_known_menu_ids_only() {
        assert_eq!(TrayAction::from_id(TRAY_SHOW_ID), Some(TrayAction::Show));
        assert_eq!(
            TrayAction::from_id(TRAY_NEW_TASK_ID),
            Some(TrayAction::NewTask)
        );
        assert_eq!(TrayAction::from_id(TRAY_QUIT_ID), Some(TrayAction::Quit));
        assert_eq!(TrayAction::from_id("unknown"), None);
    }

    #[test]
    fn load_close_to_tray_falls_back_to_default() {
        let conn = conn();
        assert!(load_close_to_tray(&conn));
        db::kv_set(&conn, CLOSE_TO_TRAY_KEY, Some("false")).unwrap();
        assert!(!load_close_to_tray(&conn));
        db::kv_set(&conn, CLOSE_TO_TRAY_KEY, Some("bad-json")).unwrap();
        assert!(load_close_to_tray(&conn));
    }
}
