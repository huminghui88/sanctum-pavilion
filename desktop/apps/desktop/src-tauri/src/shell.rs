//! 桌面壳行为（B-21）：系统托盘 + 三态关闭策略（每次询问 / 隐藏到托盘 / 退出应用）。
//!
//! 对标 ZCode Electron `desktopTray.ts` / `desktopWindowLifecycle.ts`：
//! - 托盘常驻，关闭设置只决定关窗行为；
//! - 托盘未就绪（创建失败）时绝不拦截关闭，避免用户失联；
//! - 托盘菜单「新建任务」先显示窗口再通知前端，退出走强制退出；
//! - 「每次询问」由前端弹确认框，用户可记住选择；设置页展示三态权威值。
//!
//! 方寸阁是 Tauri 2：托盘在 Rust `setup` 创建；关闭事件经
//! `tauri::Builder::on_window_event` 拦截；关闭策略用 Mutex/AtomicBool 缓存，
//! 避免主线程关窗时抢 SQLite 锁。

use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::Mutex;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::db;
use crate::error::{AppError, AppResult};
use crate::AppState;

/// 三态关闭策略（kv；值为 JSON 字符串 `"ask"` / `"hide"` / `"exit"`）
pub const CLOSE_BEHAVIOR_KEY: &str = "fangcun-close-behavior";
/// B-21 基础版旧键（裸布尔 `true`/`false`）：仅用于迁移
pub const LEGACY_CLOSE_TO_TRAY_KEY: &str = "fangcun-close-to-tray";

pub const TRAY_SHOW_ID: &str = "tray-show";
pub const TRAY_NEW_TASK_ID: &str = "tray-new-task";
pub const TRAY_QUIT_ID: &str = "tray-quit";
/// 前端 `listen` 的托盘事件名（Rust → WebView）
pub const TRAY_NEW_TASK_EVENT: &str = "tray-new-task";
/// 关闭窗口时 Rust → WebView 的确认请求
pub const CLOSE_REQUESTED_EVENT: &str = "close-requested";
/// 弹窗「记住我的选择」后通知设置页刷新
pub const CLOSE_BEHAVIOR_CHANGED_EVENT: &str = "close-behavior-changed";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CloseBehavior {
    /// 每次关闭都询问（默认）
    Ask,
    /// 直接隐藏到托盘
    Hide,
    /// 直接退出应用
    Exit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CloseChoice {
    Hide,
    Exit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseDecision {
    /// 放行默认关闭（进程退出）
    Exit,
    /// 拦截关闭并隐藏窗口
    Hide,
    /// 拦截关闭并通知前端弹确认框
    Prompt,
}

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

/// 桌面壳运行时状态：关闭策略用 Mutex 缓存，关窗路径不碰数据库锁。
pub struct ShellState {
    close_behavior: Mutex<CloseBehavior>,
    tray_ready: AtomicBool,
    force_quit: AtomicBool,
    /// 前端关闭确认监听是否已就绪；未就绪时询问模式回退退出，避免关不掉窗口
    frontend_ready: AtomicBool,
    /// Tauri `TrayIcon` 是引用计数资源：必须持有到应用退出，Drop 会把图标移出系统托盘。
    _tray: Mutex<Option<TrayIcon>>,
}

impl ShellState {
    pub fn new(close_behavior: CloseBehavior) -> Self {
        Self {
            close_behavior: Mutex::new(close_behavior),
            tray_ready: AtomicBool::new(false),
            force_quit: AtomicBool::new(false),
            frontend_ready: AtomicBool::new(false),
            _tray: Mutex::new(None),
        }
    }

    pub fn close_behavior(&self) -> CloseBehavior {
        *self.close_behavior.lock()
    }

    pub fn tray_ready(&self) -> bool {
        self.tray_ready.load(Ordering::Relaxed)
    }

    pub fn set_close_behavior(&self, behavior: CloseBehavior) {
        *self.close_behavior.lock() = behavior;
    }

    pub fn mark_frontend_ready(&self) {
        self.frontend_ready.store(true, Ordering::Relaxed);
    }

    /// 托盘「退出」/ 弹窗「退出」共用：强制退出不再走关闭拦截。
    pub fn request_quit(&self) {
        self.force_quit.store(true, Ordering::Relaxed);
    }

    pub fn close_decision(&self) -> CloseDecision {
        decide_close(
            self.close_behavior(),
            self.tray_ready(),
            self.force_quit.load(Ordering::Relaxed),
            self.frontend_ready.load(Ordering::Relaxed),
        )
    }

    fn attach_tray(&self, tray: TrayIcon) {
        *self._tray.lock() = Some(tray);
        self.tray_ready.store(true, Ordering::Relaxed);
    }
}

/// 旧键只接受裸布尔或字符串 `"true"` / `"false"`；区分「缺键」与显式 false。
fn parse_legacy_close_to_tray(raw: Option<&str>) -> Option<bool> {
    match serde_json::from_str::<serde_json::Value>(raw?).ok()? {
        serde_json::Value::Bool(value) => Some(value),
        serde_json::Value::String(text) if text == "true" => Some(true),
        serde_json::Value::String(text) if text == "false" => Some(false),
        _ => None,
    }
}

/// 新键优先；新键缺失/坏值时回退旧布尔（true→hide、false→exit）；都缺失→ask。
pub fn parse_close_behavior(new_raw: Option<&str>, legacy_raw: Option<&str>) -> CloseBehavior {
    if let Some(behavior) = new_raw.and_then(|raw| serde_json::from_str::<CloseBehavior>(raw).ok())
    {
        return behavior;
    }
    match parse_legacy_close_to_tray(legacy_raw) {
        Some(true) => CloseBehavior::Hide,
        Some(false) => CloseBehavior::Exit,
        None => CloseBehavior::Ask,
    }
}

pub fn load_close_behavior(conn: &Connection) -> CloseBehavior {
    let new_raw = db::kv_get(conn, CLOSE_BEHAVIOR_KEY).ok().flatten();
    let legacy_raw = db::kv_get(conn, LEGACY_CLOSE_TO_TRAY_KEY).ok().flatten();
    parse_close_behavior(new_raw.as_deref(), legacy_raw.as_deref())
}

/// 关闭决策：托盘不可用 / 前端监听未就绪 / 强制退出时一律放行退出，避免失联。
pub fn decide_close(
    behavior: CloseBehavior,
    tray_ready: bool,
    force_quit: bool,
    frontend_ready: bool,
) -> CloseDecision {
    if force_quit {
        return CloseDecision::Exit;
    }
    match behavior {
        CloseBehavior::Exit => CloseDecision::Exit,
        CloseBehavior::Hide => {
            if tray_ready {
                CloseDecision::Hide
            } else {
                CloseDecision::Exit
            }
        }
        CloseBehavior::Ask => {
            if tray_ready && frontend_ready {
                CloseDecision::Prompt
            } else {
                CloseDecision::Exit
            }
        }
    }
}

/// 单实例唤起 / 托盘点击 / 「显示窗口」共用：隐藏窗口必须先 show 再 focus。
pub fn reveal_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// `CloseRequested` 的唯一处理入口：决定放行 / 隐藏 / 询问。
pub fn handle_close_requested(window: &tauri::Window, api: &tauri::CloseRequestApi) {
    // 启动极早期（数据层还在工作线程里初始化）ShellState 可能尚未 manage：
    // 此时没有托盘 / 前端监听可依赖，直接放行退出，避免 state() panic。
    let Some(state) = window.try_state::<ShellState>() else {
        return;
    };
    match state.close_decision() {
        CloseDecision::Exit => {}
        CloseDecision::Hide => {
            api.prevent_close();
            let _ = window.hide();
        }
        CloseDecision::Prompt => {
            api.prevent_close();
            // 关闭可能来自任务栏 / Alt+F4：先把窗口带回前台，再让前端弹确认框
            reveal_main_window(window.app_handle());
            let _ = window.emit(CLOSE_REQUESTED_EVENT, ());
        }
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
            app.state::<ShellState>().request_quit();
            app.exit(0);
        }
    }
}

/// 创建托盘（常驻，与关闭策略无关）。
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
pub struct CloseBehaviorState {
    pub behavior: CloseBehavior,
    pub tray_ready: bool,
}

#[tauri::command]
pub fn close_behavior_state(state: State<'_, ShellState>) -> CloseBehaviorState {
    CloseBehaviorState {
        behavior: state.close_behavior(),
        tray_ready: state.tray_ready(),
    }
}

fn persist_close_behavior(state: &AppState, behavior: CloseBehavior) -> AppResult<()> {
    let raw = serde_json::to_string(&behavior)?;
    let conn = state.db.lock();
    db::kv_set(&conn, CLOSE_BEHAVIOR_KEY, Some(&raw))
}

/// 设置页三选一：先写库再改运行时缓存，写失败不改变当前行为。
#[tauri::command]
pub fn set_close_behavior(
    state: State<'_, AppState>,
    shell: State<'_, ShellState>,
    behavior: CloseBehavior,
) -> AppResult<()> {
    persist_close_behavior(state.inner(), behavior)?;
    shell.set_close_behavior(behavior);
    Ok(())
}

/// 前端关闭确认监听注册完成后调用；未就绪时询问模式回退退出。
#[tauri::command]
pub fn shell_frontend_ready(shell: State<'_, ShellState>) {
    shell.mark_frontend_ready();
}

/// 关闭确认弹窗的选择：记住时先落库并通知设置页，再隐藏或退出。
#[tauri::command]
pub fn resolve_close_request(
    app: AppHandle,
    state: State<'_, AppState>,
    shell: State<'_, ShellState>,
    choice: CloseChoice,
    remember: bool,
) -> AppResult<()> {
    if remember {
        let behavior = match choice {
            CloseChoice::Hide => CloseBehavior::Hide,
            CloseChoice::Exit => CloseBehavior::Exit,
        };
        persist_close_behavior(state.inner(), behavior)?;
        shell.set_close_behavior(behavior);
        let _ = app.emit(CLOSE_BEHAVIOR_CHANGED_EVENT, behavior);
    }
    match choice {
        CloseChoice::Hide => {
            // 托盘不可用时不能隐藏，否则用户无法恢复窗口；回退退出
            if !shell.tray_ready() {
                shell.request_quit();
                app.exit(0);
                return Ok(());
            }
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| AppError::msg("主窗口不存在，无法隐藏到托盘"))?;
            window
                .hide()
                .map_err(|error| AppError::msg(format!("隐藏窗口失败：{error}")))?;
        }
        CloseChoice::Exit => {
            shell.request_quit();
            app.exit(0);
        }
    }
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
    fn parse_close_behavior_prefers_new_key_and_migrates_legacy_bool() {
        assert_eq!(
            parse_close_behavior(Some("\"ask\""), Some("true")),
            CloseBehavior::Ask
        );
        assert_eq!(
            parse_close_behavior(Some("\"hide\""), None),
            CloseBehavior::Hide
        );
        assert_eq!(
            parse_close_behavior(Some("\"exit\""), None),
            CloseBehavior::Exit
        );
        assert_eq!(
            parse_close_behavior(None, Some("true")),
            CloseBehavior::Hide
        );
        assert_eq!(
            parse_close_behavior(None, Some("false")),
            CloseBehavior::Exit
        );
        assert_eq!(
            parse_close_behavior(None, Some("\"true\"")),
            CloseBehavior::Hide
        );
        assert_eq!(parse_close_behavior(None, None), CloseBehavior::Ask);
        assert_eq!(
            parse_close_behavior(None, Some("bad-json")),
            CloseBehavior::Ask
        );
        assert_eq!(
            parse_close_behavior(Some("bad-json"), Some("false")),
            CloseBehavior::Exit
        );
    }

    #[test]
    fn decide_close_matrix() {
        assert_eq!(
            decide_close(CloseBehavior::Ask, true, false, true),
            CloseDecision::Prompt
        );
        assert_eq!(
            decide_close(CloseBehavior::Ask, false, false, true),
            CloseDecision::Exit
        );
        assert_eq!(
            decide_close(CloseBehavior::Ask, true, false, false),
            CloseDecision::Exit
        );
        assert_eq!(
            decide_close(CloseBehavior::Hide, true, false, true),
            CloseDecision::Hide
        );
        assert_eq!(
            decide_close(CloseBehavior::Hide, false, false, true),
            CloseDecision::Exit
        );
        assert_eq!(
            decide_close(CloseBehavior::Exit, true, false, true),
            CloseDecision::Exit
        );
        assert_eq!(
            decide_close(CloseBehavior::Ask, true, true, true),
            CloseDecision::Exit
        );
        assert_eq!(
            decide_close(CloseBehavior::Hide, true, true, true),
            CloseDecision::Exit
        );
    }

    #[test]
    fn load_close_behavior_prefers_new_key_and_migrates_legacy() {
        let conn = conn();
        assert_eq!(load_close_behavior(&conn), CloseBehavior::Ask);
        db::kv_set(&conn, LEGACY_CLOSE_TO_TRAY_KEY, Some("true")).unwrap();
        assert_eq!(load_close_behavior(&conn), CloseBehavior::Hide);
        db::kv_set(&conn, LEGACY_CLOSE_TO_TRAY_KEY, Some("false")).unwrap();
        assert_eq!(load_close_behavior(&conn), CloseBehavior::Exit);
        db::kv_set(&conn, CLOSE_BEHAVIOR_KEY, Some("\"ask\"")).unwrap();
        assert_eq!(load_close_behavior(&conn), CloseBehavior::Ask);
        db::kv_set(&conn, CLOSE_BEHAVIOR_KEY, Some("\"bad\"")).unwrap();
        assert_eq!(load_close_behavior(&conn), CloseBehavior::Exit);
    }

    #[test]
    fn close_behavior_serializes_lowercase() {
        assert_eq!(
            serde_json::to_string(&CloseBehavior::Ask).unwrap(),
            "\"ask\""
        );
        assert_eq!(
            serde_json::to_string(&CloseBehavior::Hide).unwrap(),
            "\"hide\""
        );
        assert_eq!(
            serde_json::to_string(&CloseBehavior::Exit).unwrap(),
            "\"exit\""
        );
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
}
