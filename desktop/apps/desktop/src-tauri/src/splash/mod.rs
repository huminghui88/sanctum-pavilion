//! 原生启动窗：WebView2 初始化期间也能显示品牌动画。
//!
//! 主窗口仍然「建窗即可见」（隐藏窗口会让 WebView2 渲染器晚启动），但它在
//! 启动阶段被这个无边框、置顶、不可激活的普通窗口完全盖住。启动窗由
//! `WindowBuilder`（无 WebView）创建，16ms 定时器驱动 GDI+ 绘制；wry 在
//! 创建 WebView2 环境时会泵消息，所以 WebView2 初始化期间动画不会冻结。
//!
//! 生命周期：
//! - `setup` 里先 `show()`，再建主窗口，最后 `attach_to_main()` 把 owner 设为主
//!   窗口并按物理 rect 对齐（避免顶层窗口在用户切到别的应用时仍然盖住屏幕）；
//! - `public/boot.js` 在 HTML 启动层首帧 invoke `splash_handoff`（不依赖主
//!   bundle），启动窗 220ms 淡出，把等待 / 收束 / 停留 / 淡出交给 HTML 时间轴；
//!   主 bundle 的调用是幂等兜底，旧路径 `splash_ready` 只在交棒丢失时走原生
//!   收束段（入场走完 → 收束 600ms → 停留 1s → 淡出 220ms）；
//! - 后端失败 `splash_fail` 立即淡出，把 HTML 失败态（原因 + 退出按钮）露出来；
//! - 任何创建失败都只记日志，HTML 启动层按同一时间轴兜底。

mod paint;
mod theme;
mod timeline;

pub use theme::UiPrefs;

use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

use tauri::{AppHandle, Manager, State};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, EndPaint, InvalidateRect, UpdateWindow, PAINTSTRUCT,
};
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    DestroyWindow, GetClientRect, GetWindowLongPtrW, GetWindowRect, IsWindowVisible, KillTimer,
    PostMessageW, SetLayeredWindowAttributes, SetTimer, SetWindowLongPtrW, SetWindowPos,
    ShowWindow, GWLP_HWNDPARENT, GWL_EXSTYLE, HWND_NOTOPMOST, LWA_ALPHA, SWP_FRAMECHANGED,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_SHOWNOACTIVATE, WM_APP, WM_CLOSE,
    WM_ERASEBKGND, WM_LBUTTONUP, WM_NCDESTROY, WM_PAINT, WM_TIMER, WS_EX_LAYERED, WS_EX_NOACTIVATE,
};

use paint::PaintEngine;
use timeline::{Phase, TIMEOUT_MS};

const SPLASH_LABEL: &str = "splash";
/// 启动窗相对主窗口 1280×800 的外扩量（逻辑像素）：覆盖主窗口不可见的缩放边框。
const COVER_PAD: f64 = 24.0;
const SUBCLASS_ID: usize = 0x5a17;
const TIMER_ID: usize = 1;
const WM_SPLASH_READY: u32 = WM_APP + 1;
const WM_SPLASH_FAIL: u32 = WM_APP + 2;
const WM_SPLASH_DISMISS: u32 = WM_APP + 3;
const WM_SPLASH_HANDOFF: u32 = WM_APP + 4;

/// 启动窗创建结果（写进 boot 诊断日志）。
#[derive(Debug, Clone, Copy)]
pub struct SplashMetrics {
    pub splash_ms: u64,
}

/// 跨线程共享的 HWND。命令只 PostMessage，不直接触碰窗口对象。
#[derive(Default)]
pub struct SplashShared {
    hwnd: AtomicIsize,
}

impl SplashShared {
    fn set_hwnd(&self, hwnd: HWND) {
        self.hwnd.store(hwnd.0 as isize, Ordering::SeqCst);
    }

    fn clear_hwnd(&self) {
        self.hwnd.store(0, Ordering::SeqCst);
    }

    pub fn hwnd(&self) -> Option<HWND> {
        let raw = self.hwnd.load(Ordering::SeqCst);
        if raw == 0 {
            None
        } else {
            Some(HWND(raw as *mut std::ffi::c_void))
        }
    }

    fn post(&self, message: u32) {
        if let Some(hwnd) = self.hwnd() {
            unsafe {
                let _ = PostMessageW(Some(hwnd), message, WPARAM(0), LPARAM(0));
            }
        }
    }

    pub fn notify_ready(&self) {
        self.post(WM_SPLASH_READY);
    }

    pub fn notify_fail(&self) {
        self.post(WM_SPLASH_FAIL);
    }

    /// WebView2 首帧已画出 HTML 启动层：原生窗立即淡出，把画面交给 HTML 层。
    pub fn handoff(&self) {
        self.post(WM_SPLASH_HANDOFF);
    }

    /// 主窗口关闭 / 托盘隐藏时立即撤掉启动窗，避免顶层窗口残留。
    pub fn dismiss(&self) {
        self.post(WM_SPLASH_DISMISS);
    }
}

#[tauri::command]
pub fn splash_ready(shared: State<'_, Arc<SplashShared>>) {
    shared.notify_ready();
}

#[tauri::command]
pub fn splash_fail(shared: State<'_, Arc<SplashShared>>) {
    shared.notify_fail();
}

/// HTML 启动层首帧就绪后调用：原生窗淡出，液态方印动画接管。
/// 主调用点是 `public/boot.js`（不依赖主 bundle）；`src/main.tsx` 会再调一次兜底，
/// `handoff_at` 只认第一次。
#[tauri::command]
pub fn splash_handoff(shared: State<'_, Arc<SplashShared>>) {
    shared.handoff();
}

#[tauri::command]
pub fn ui_prefs_save(theme: String, palette: String) -> Result<(), String> {
    theme::save(&theme, &palette)
}

/// 创建启动窗并同步画出第一帧。返回 None 表示禁用 / 创建失败，调用方继续启动。
pub fn show(app: &AppHandle, shared: &Arc<SplashShared>, prefs: &UiPrefs) -> Option<SplashMetrics> {
    if env_flag_disabled() {
        eprintln!("[splash] FANGCUN_NATIVE_SPLASH=0，使用 HTML 启动层");
        return None;
    }

    let started = Instant::now();
    let colors = prefs.colors();
    let engine = PaintEngine::new(colors)?;

    let window = match tauri::window::WindowBuilder::new(app, SPLASH_LABEL)
        .title("方寸阁")
        // 比主窗口（1280×800）四周各大 24px：主窗口即使带不可见的缩放边框，
        // 启动窗也从头到尾完整覆盖它。交接时若已覆盖就不再移动/缩放——可见窗口
        // 做任何几何变化都会整窗重绘，动画会跳一下。
        .inner_size(1280.0 + COVER_PAD * 2.0, 800.0 + COVER_PAD * 2.0)
        .center()
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .shadow(false)
        // 不抢主窗口的焦点；点击由 NOACTIVATE + 自行处理
        .focused(false)
        .skip_taskbar(true)
        .always_on_top(true)
        // 先隐藏创建：等分层窗口、子类化和首帧都就绪后再显示，避免
        // 「已可见窗口再切 WS_EX_LAYERED」时 DWM 重建表面造成的启动闪烁。
        .visible(false)
        .background_color(colors.tauri_bg())
        .build()
    {
        Ok(window) => window,
        Err(error) => {
            eprintln!("[splash] 启动窗创建失败：{error}");
            return None;
        }
    };

    let hwnd = match window.hwnd() {
        Ok(hwnd) => hwnd,
        Err(error) => {
            eprintln!("[splash] 取启动窗 HWND 失败：{error}");
            let _ = window.destroy();
            return None;
        }
    };

    unsafe {
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(
            hwnd,
            GWL_EXSTYLE,
            ex_style | WS_EX_LAYERED.0 as isize | WS_EX_NOACTIVATE.0 as isize,
        );
        // 此时窗口仍隐藏：刷新一次非客户区，确保 DWM 在首次显示前就按分层窗口
        // 处理。可见窗口再切 WS_EX_LAYERED 会重建表面、闪一帧，隐藏时无副作用。
        let _ = SetWindowPos(
            hwnd,
            None,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    }

    let reduced = !animations_enabled();
    let state = Box::new(SplashWindowState {
        app: app.clone(),
        shared: shared.clone(),
        engine,
        started,
        ready_at: None,
        failed_at: None,
        handoff_at: None,
        dismissed: false,
        reduced,
    });
    let state_ptr = Box::into_raw(state);

    if !unsafe {
        SetWindowSubclass(hwnd, Some(splash_wndproc), SUBCLASS_ID, state_ptr as usize).as_bool()
    } {
        eprintln!("[splash] 窗口子类化失败");
        unsafe {
            drop(Box::from_raw(state_ptr));
        }
        let _ = window.destroy();
        return None;
    }

    unsafe {
        // 先以全透明显示、画完首帧再恢复不透明：第一帧可见内容就是启动层，
        // 不会出现窗口默认底色 / 空内容的一帧闪烁。
        if SetLayeredWindowAttributes(hwnd, COLORREF(0), 0, LWA_ALPHA).is_err() {
            eprintln!("[splash] 分层窗口透明属性设置失败");
        }
        if SetTimer(Some(hwnd), TIMER_ID, 16, None) == 0 {
            eprintln!("[splash] 启动窗定时器创建失败");
            let _ = window.destroy();
            return None;
        }
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = InvalidateRect(Some(hwnd), None, true);
        let _ = UpdateWindow(hwnd);
        if !IsWindowVisible(hwnd).as_bool() {
            eprintln!("[splash] 启动窗显示失败");
            let _ = window.destroy();
            return None;
        }
        let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
    }

    shared.set_hwnd(hwnd);
    let splash_ms = started.elapsed().as_millis() as u64;
    eprintln!("[splash] 原生启动窗首帧完成：{splash_ms}ms");
    Some(SplashMetrics { splash_ms })
}

/// 主窗口建好后：启动窗设 owner、去掉全局 topmost；已覆盖主窗口时不做几何调整。
pub fn attach_to_main(app: &AppHandle, shared: &Arc<SplashShared>) {
    let Some(splash_hwnd) = shared.hwnd() else {
        return;
    };
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    let Ok(main_hwnd) = main.hwnd() else {
        return;
    };

    unsafe {
        SetWindowLongPtrW(splash_hwnd, GWLP_HWNDPARENT, main_hwnd.0 as isize);
        // 去掉全局 topmost，但 HWND_NOTOPMOST 会把窗口放到所有非 topmost 窗口
        // 之上：它仍在主窗口上方，z-order 相对主窗口不变，不会露出空白 WebView；
        // 用户切换到别的应用时也不会继续压在对方窗口上。
        let _ = SetWindowPos(
            splash_hwnd,
            Some(HWND_NOTOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
    if !covers_main(splash_hwnd, &main) {
        align_to_main(splash_hwnd, &main);
    }
}

/// 启动窗是否已完整覆盖主窗口外框（覆盖时交接不做任何几何调整）。
fn covers_main(splash_hwnd: HWND, main: &tauri::WebviewWindow) -> bool {
    let (Ok(position), Ok(size)) = (main.outer_position(), main.outer_size()) else {
        return false;
    };
    let mut splash = RECT::default();
    unsafe {
        if GetWindowRect(splash_hwnd, &mut splash).is_err() {
            return false;
        }
    }
    splash.left <= position.x
        && splash.top <= position.y
        && splash.right >= position.x + size.width as i32
        && splash.bottom >= position.y + size.height as i32
}

fn align_to_main(splash_hwnd: HWND, main: &tauri::WebviewWindow) {
    let (Ok(position), Ok(size)) = (main.outer_position(), main.outer_size()) else {
        return;
    };
    let (x, y) = (position.x, position.y);
    let (width, height) = (size.width as i32, size.height as i32);
    unsafe {
        // 几何已经一致时不做 SetWindowPos：启动窗可见后再移动/改尺寸会整窗重绘，
        // 首帧动画会闪一下。正常路径下启动窗已外扩 24px 完整覆盖主窗口，
        // 这里只在 DPI / 多显示器取整导致覆盖不足时兜底修正。
        let mut current = RECT::default();
        if GetWindowRect(splash_hwnd, &mut current).is_ok()
            && current.left == x
            && current.top == y
            && current.right - current.left == width
            && current.bottom - current.top == height
        {
            return;
        }
        let _ = SetWindowPos(
            splash_hwnd,
            None,
            x,
            y,
            width,
            height,
            SWP_NOACTIVATE | SWP_NOZORDER,
        );
    }
}

fn env_flag_disabled() -> bool {
    matches!(
        std::env::var("FANGCUN_NATIVE_SPLASH").as_deref(),
        Ok("0") | Ok("false") | Ok("off")
    )
}

/// Windows「减少动画」开关；失败按开启动画处理。
fn animations_enabled() -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPI_GETCLIENTAREAANIMATION, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
    };
    let mut enabled = windows::core::BOOL(1);
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_GETCLIENTAREAANIMATION,
            0,
            Some(&mut enabled as *mut _ as *mut std::ffi::c_void),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
    };
    ok.is_ok() && enabled.as_bool()
}

struct SplashWindowState {
    app: AppHandle,
    shared: Arc<SplashShared>,
    engine: PaintEngine,
    started: Instant,
    ready_at: Option<Instant>,
    failed_at: Option<Instant>,
    handoff_at: Option<Instant>,
    /// 托盘关闭 / Alt+F4 主动撤掉启动窗：不要在主窗口已隐藏时抢焦点
    dismissed: bool,
    reduced: bool,
}

impl SplashWindowState {
    fn elapsed_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn ready_ms(&self) -> Option<u64> {
        self.ready_at
            .map(|at| at.saturating_duration_since(self.started).as_millis() as u64)
    }

    fn failed_ms(&self) -> Option<u64> {
        self.failed_at
            .map(|at| at.saturating_duration_since(self.started).as_millis() as u64)
    }

    fn handoff_ms(&self) -> Option<u64> {
        self.handoff_at
            .map(|at| at.saturating_duration_since(self.started).as_millis() as u64)
    }

    fn phase(&self) -> Phase {
        timeline::phase(
            self.elapsed_ms(),
            self.ready_ms(),
            self.failed_ms(),
            self.handoff_ms(),
        )
    }

    fn paint(&mut self, hwnd: HWND) {
        let mut paint = PAINTSTRUCT::default();
        let hdc = unsafe { BeginPaint(hwnd, &mut paint) };
        // 不在这里擦背景：先 FillRect 窗口表面再 BitBlt 内容，在分层窗口上可能
        // 被 DWM 分两帧合成，内容会随刷新率闪掉一帧。内容区由 engine.draw 的
        // 单次 BitBlt 完整覆盖；内容区之外交给 WM_ERASEBKGND（只在首次显示 /
        // 尺寸变化时发生）。
        let phase = self.phase();
        self.engine
            .draw(hwnd, hdc, phase, self.failed_at.is_some(), self.reduced);
        unsafe {
            let _ = EndPaint(hwnd, &paint);
        }
    }

    fn tick(&mut self, hwnd: HWND) {
        let phase = self.phase();
        match phase {
            Phase::Finished => unsafe {
                let _ = DestroyWindow(hwnd);
            },
            Phase::Fading { alpha } => {
                let value = (alpha.clamp(0.0, 1.0) * 255.0).round() as u8;
                unsafe {
                    let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), value, LWA_ALPHA);
                }
            }
            _ => {
                let rect = self.engine.content_rect(hwnd);
                unsafe {
                    let _ = InvalidateRect(Some(hwnd), Some(&rect), false);
                }
            }
        }
    }
}

unsafe extern "system" fn splash_wndproc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _subclass_id: usize,
    ref_data: usize,
) -> LRESULT {
    if ref_data == 0 {
        return unsafe { DefSubclassProc(hwnd, message, wparam, lparam) };
    }

    if message == WM_NCDESTROY {
        let state = unsafe { Box::from_raw(ref_data as *mut SplashWindowState) };
        unsafe {
            let _ = KillTimer(Some(hwnd), TIMER_ID);
            let _ = RemoveWindowSubclass(hwnd, Some(splash_wndproc), SUBCLASS_ID);
        }
        state.shared.clear_hwnd();
        // 正常交接（就绪收束或 HTML 首帧交棒）后把焦点还给主窗口；
        // 失败 / 托盘关闭 / Alt+F4 撤掉启动窗时不能 show 主窗口，
        // 否则会把用户刚关掉的窗口又弹回来。
        if (state.ready_at.is_some() || state.handoff_at.is_some())
            && state.failed_at.is_none()
            && !state.dismissed
        {
            if let Some(main) = state.app.get_webview_window("main") {
                if main.is_visible().unwrap_or(false) {
                    let _ = main.set_focus();
                }
            }
        }
        drop(state);
        return unsafe { DefSubclassProc(hwnd, message, wparam, lparam) };
    }

    let handled = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let state = unsafe { &mut *(ref_data as *mut SplashWindowState) };
        handle_message(state, hwnd, message, wparam, lparam)
    }));

    match handled {
        Ok(Some(result)) => result,
        Ok(None) => unsafe { DefSubclassProc(hwnd, message, wparam, lparam) },
        Err(_) => {
            // 绘制 panic 不能穿过 FFI：直接销毁窗口，HTML 启动层仍会兜底
            eprintln!("[splash] 启动窗消息处理 panic，销毁窗口");
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
            LRESULT(0)
        }
    }
}

fn handle_message(
    state: &mut SplashWindowState,
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    _lparam: LPARAM,
) -> Option<LRESULT> {
    match message {
        WM_PAINT => {
            state.paint(hwnd);
            Some(LRESULT(0))
        }
        WM_ERASEBKGND => {
            let hdc = windows::Win32::Graphics::Gdi::HDC(wparam.0 as *mut std::ffi::c_void);
            let mut client = RECT::default();
            unsafe {
                let _ = GetClientRect(hwnd, &mut client);
            }
            state.engine.fill_background(hdc, &client);
            Some(LRESULT(1))
        }
        WM_TIMER => {
            if wparam.0 == TIMER_ID {
                state.tick(hwnd);
                Some(LRESULT(0))
            } else {
                None
            }
        }
        WM_SPLASH_READY => {
            if state.ready_at.is_none() {
                state.ready_at = Some(Instant::now());
            }
            Some(LRESULT(0))
        }
        WM_SPLASH_FAIL => {
            if state.failed_at.is_none() {
                state.failed_at = Some(Instant::now());
            }
            Some(LRESULT(0))
        }
        WM_SPLASH_HANDOFF => {
            // 交棒后立即进入 220ms 淡出；之后的阶段由 HTML 启动层负责。
            // 幂等：重复调用只认第一次。
            if state.handoff_at.is_none() {
                state.handoff_at = Some(Instant::now());
                eprintln!("[splash] HTML 首帧已就绪，原生启动窗交棒淡出");
            }
            Some(LRESULT(0))
        }
        WM_SPLASH_DISMISS => {
            state.dismissed = true;
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
            Some(LRESULT(0))
        }
        WM_LBUTTONUP => {
            // 超时逃生口：窗口是 NOACTIVATE 的，点击仍然能到这里
            if state.ready_at.is_none()
                && state.failed_at.is_none()
                && state.elapsed_ms() >= TIMEOUT_MS
            {
                state.app.exit(0);
            }
            Some(LRESULT(0))
        }
        WM_CLOSE => {
            state.dismissed = true;
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
            Some(LRESULT(0))
        }
        _ => None,
    }
}
