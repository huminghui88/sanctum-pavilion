//! 方寸阁桌面端（Tauri 2 壳 + Rust 后端）。
//!
//! 职责：持久化（SQLite 元数据）、全文检索（Tantivy）、向量检索（MonaVec）、
//! 供应商 HTTP（模型列表 / 连通性 / 流式对话 / Embedding / 重排）。
//! 前端只承担 UI 与过程流呈现。

mod agent;
mod attach;
mod audit;
mod automation_tick;
mod backup;
mod boot;
mod browser;
mod checkpoints;
mod commands;
mod context;
mod crash;
mod db;
mod doc;
mod error;
mod fsops;
mod fts;
mod ingest;
mod kb;
// 检索评测设施（ground truth + 指标 + harness）：目前仅由 #[ignore] 评测用例
// 消费，独立评测命令接入前 dead_code 属预期
#[allow(dead_code)]
mod kb_eval;
mod mcp;
mod model_defaults;
mod net;
mod notifications;
mod paths;
mod permissions;
mod preview;
mod reasoning;
mod shell;
mod splash;
mod terminal;
mod vecs;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use parking_lot::Mutex;
use tauri::Manager;

/// 子代理事件名（Rust → 前端 SubagentRunner；与 `lib/subagent-events.ts` 手工同步）
pub const SUBAGENT_EVENT: &str = "subagent-event";

pub struct AppState {
    /// 智能体轮次 / 工具执行共用的运行时切片（子代理后台轮按值克隆，B-07）
    runtime: agent::TurnRuntime,
    /// 常驻 PTY 终端注册表（A-07；终端面板专属，不进子代理切片）。
    /// Arc 使 `terminal_open` 能在读线程启动前把会话登记进注册表，
    /// 避免前端收到 started 后立刻写回 DSR 应答时查不到会话。
    pub terminal: Arc<terminal::PtyHub>,
}

impl std::ops::Deref for AppState {
    type Target = agent::TurnRuntime;
    fn deref(&self) -> &Self::Target {
        &self.runtime
    }
}

/// 数据层初始化结果：在工作线程里装配，回到主线程 manage。
struct BackendBoot {
    state: AppState,
    /// 关闭策略缓存在 ShellState 里；数据层就绪后回填（见 finish_startup）
    close_behavior: shell::CloseBehavior,
    metrics: boot::BootMetrics,
}

fn elapsed_ms(from: Instant) -> u64 {
    from.elapsed().as_millis() as u64
}

/// 路径准备（轻量，主线程）：存储根解析 + 旧布局折叠 + 迁移标记消费。
/// 建主窗口只需要这一段的产物（webview 数据目录），所以放在最前面——
/// 让窗口与启动层先出来，数据层初始化随后在工作线程里跑（见 bootstrap_backend）。
fn prepare_paths() -> Option<std::path::PathBuf> {
    // 数据目录约束：稳定数据落 <root>/data，可重建缓存落 <root>/cache（root 默认运行目录）
    let root = paths::storage_root();
    // 老单 cache 布局一次性折叠到 data / cache 分层
    paths::fold_legacy_layout(&root);
    // 消费迁移标记：Some(旧根) 表示本次启动紧跟在一次存储迁移之后
    paths::take_just_migrated()
}

/// 数据守护 + 迁移收尾：开库后立刻在后台线程执行，不再挡在建窗之前。
/// 全量镜像保存在空状态下会清空项目 / 删改会话——启动快照让任何误清都能
/// 回溯到丢失前的完整库（data/backups/startup-*.db），不可移除，因此仍然
/// 每次启动都留一份，且早于前端任何写入（门闩未放行时前端不会发命令）。
fn spawn_startup_maintenance(
    db_path: std::path::PathBuf,
    backup_dir: Option<std::path::PathBuf>,
    cleanup_root: Option<std::path::PathBuf>,
) {
    std::thread::spawn(move || {
        if let Some(dir) = backup_dir {
            match db::open_for_maintenance(&db_path) {
                Ok(conn) => {
                    // 与主连接 / 启动清扫并发，遇到锁等待失败（返回 None）时隔一会儿重试一次
                    if db::backup_snapshot(&conn, &dir, "startup", 12).is_none() {
                        std::thread::sleep(std::time::Duration::from_millis(800));
                        db::backup_snapshot(&conn, &dir, "startup", 12);
                    }
                }
                Err(error) => eprintln!("启动快照跳过：{error}"),
            }
        }
        // 迁移收尾：清理旧位置的 data / cache 子树（不动旧根本身，可能是运行目录）
        if let Some(old) = cleanup_root {
            paths::cleanup_migrated_root(&old);
        }
    });
}

/// 数据层初始化（工作线程）：SQLite → 启动清扫 → 全文索引 → 向量库 → AppState。
///
/// 全部失败路径返回错误而不是 panic：本函数运行在工作线程里，panic 不会被
/// Tauri 捕获，窗口会永远停在启动层（错误经 boot::BootGate 交回前端展示）。
fn bootstrap_backend(
    migrated_from: Option<std::path::PathBuf>,
    metrics: &mut boot::BootMetrics,
) -> crate::error::AppResult<BackendBoot> {
    let total_started = Instant::now();
    let restore_started = Instant::now();
    // 数据备份恢复（A-25）：待恢复标记必须在打开任何 SQLite 句柄之前消费——
    // 上一进程已校验快照并写标记，这里替换主库并清空 FTS / 向量索引缓存；
    // 失败保留当前库继续启动，由下方审计记录原因
    let pending_restore = paths::backups_dir()
        .ok()
        .and_then(|dir| backup::take_pending_restore(&dir));
    let restored = pending_restore.as_ref().map(|pending| {
        let result =
            backup::apply_pending_restore(&paths::data_root(), &paths::cache_root(), pending);
        if let Err(error) = &result {
            eprintln!("从备份恢复失败，继续使用当前数据库：{error}");
        }
        result
    });
    let restore_applied = matches!(restored, Some(Ok(_)));
    metrics.restore_ms = elapsed_ms(restore_started);

    let db_started = Instant::now();
    let db_path = paths::db_path()?;
    let conn = db::open(&db_path)?;
    metrics.db_open_ms = elapsed_ms(db_started);
    // 恢复结果留痕（失败也不影响启动；成功时审计落在恢复后的库里）
    match &restored {
        Some(Ok(applied)) => {
            let detail = if applied.pre_restore.is_empty() {
                format!("已从快照 {} 恢复数据库", applied.source)
            } else {
                format!(
                    "已从快照 {} 恢复数据库；恢复前状态已留档 {}",
                    applied.source, applied.pre_restore
                )
            };
            let _ = audit::record(&conn, "backup", "restore", &applied.source, &detail);
        }
        Some(Err(error)) => {
            let _ = audit::record(
                &conn,
                "backup",
                "restore_failed",
                "待恢复快照",
                &format!("恢复未完成，继续使用当前数据库：{error}"),
            );
        }
        None => {}
    }
    // 数据守护（见 spawn_startup_maintenance 注释）：快照 + 迁移旧根清理在
    // 后台线程执行，这里只负责立即出发，早于前端任何写入。
    spawn_startup_maintenance(db_path, paths::backups_dir().ok(), migrated_from.clone());
    metrics.snapshot_deferred = true;

    let swept_started = Instant::now();
    // 下面这些清扫保留在门闩之前——它们没有宽限期（attach / checkpoints 会删
    // 「没有引用」的数据），与前端新写入并行会误删刚导入的附件 / 新建的检查点。
    // 启动收口：上个进程遗留的 running 处理运行记录都是退出 / 崩溃断尾（A-19）
    kb::sweep_stale_runs(&conn)?;
    // 图片孤儿清扫（图片处理阶段 5）：doc_nodes 已不存在的 doc_images 行与文件
    let _ = kb::sweep_orphan_doc_images(&conn);
    // 附件库清扫（A-05）：无消息引用的附件目录（删轮遗留 / 崩溃断尾）启动时回收
    let _ = attach::sweep_stale(&conn);
    // 检查点清扫（B-05）：会话行已不存在的孤儿检查点（崩溃 / fork 半成品）
    checkpoints::sweep_orphans(&conn);
    // 用量账本一次性回填：旧版本的用量只存于消息 stats（随会话删除丢失），
    // 升级后首轮启动迁入 usage_events（kv 标记防重；失败下轮启动自动重试）
    let _ = db::backfill_usage_events(&conn);
    let fts_dir = paths::fts_dir()?;
    let mut fts = fts::FtsIndex::open(&fts_dir)?;
    if migrated_from.is_some() || restore_applied {
        // 新位置 / 恢复后的 cache 为空（或索引与库不一致），库里版本标记却可能仍是
        // 最新：强制按库重建全文索引，否则会对着空索引检索返回空结果
        // （monavec 缓存已在恢复时删除，首次检索按库自愈重建）
        kb::rebuild_index_now(&conn, &mut fts)?;
    } else {
        // FTS 索引口径升级（分词 / 字段语义变化）后自动按库里切片重建一次
        kb::ensure_index_version(&conn, &mut fts)?;
    }
    let vector_dir = paths::vector_dir()?;
    let vectors = vecs::VectorStore::new(vector_dir);
    metrics.fts_ms = elapsed_ms(swept_started);

    let state_started = Instant::now();
    let close_behavior = shell::load_close_behavior(&conn);
    let state = AppState {
        runtime: agent::TurnRuntime {
            db: Arc::new(Mutex::new(conn)),
            fts: Arc::new(Mutex::new(fts)),
            vectors: Arc::new(Mutex::new(vectors)),
            client: reqwest::Client::new(),
            agents: Arc::new(Mutex::new(HashMap::new())),
            background: Arc::new(agent::background::BackgroundHub::new()),
            browser: Arc::new(browser::BrowserBridge::new()),
            mcp: Arc::new(mcp::McpPool::new()),
            subagents: Arc::new(agent::subagent::SubagentHub::new()),
            session_control: Arc::new(agent::session_control::SessionControlBridge::new()),
        },
        terminal: Arc::new(terminal::PtyHub::new()),
    };
    metrics.state_ms = elapsed_ms(state_started);
    metrics.total_ms = elapsed_ms(total_started);
    Ok(BackendBoot {
        state,
        close_behavior,
        metrics: metrics.clone(),
    })
}

/// 工作线程收尾：把装配好的状态交回 Tauri，并放行启动门闩。
fn finish_startup(handle: &tauri::AppHandle, booted: BackendBoot) {
    let BackendBoot {
        state,
        close_behavior,
        metrics,
    } = booted;
    // B-26 浏览器桥 / B-15 会话控制桥 / B-07 子代理广播都需要 AppHandle
    state.browser.attach(handle.clone());
    state.session_control.attach(handle.clone());
    state.subagents.attach(handle.clone());
    // 检索增强：上下文卡补偿任务（常驻低频扫描 + 手动唤醒；全 off 时空转，不读模型不联网）
    context::spawn_worker(state.turn_runtime(), handle.clone());
    {
        let runtime = state.turn_runtime();
        state.background.set_on_finished(Arc::new(move |info| {
            let hub = runtime.subagents.clone();
            hub.resume_from_background(&hub, &runtime, info);
        }));
    }
    handle.manage(state);
    // 关闭策略：数据层就绪后回填（此前用默认「询问」；托盘已就绪、前端未就绪时
    // decide_close 会退回退出，行为与改造前一致）
    if let Some(shell_state) = handle.try_state::<shell::ShellState>() {
        shell_state.set_close_behavior(close_behavior);
    }
    // 门闩放行：前端随后才会发起 db_load_all / kb_state
    if let Some(gate) = handle.try_state::<boot::BootGate>() {
        gate.mark_ready(metrics);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // B-23：panic hook 必须先于任何启动副作用（数据层 / 窗口构建）安装，
    // panic 才能被捕获成崩溃记录
    crash::install_hooks();
    let run_started = Instant::now();
    let app = tauri::Builder::default()
        // 单实例锁必须最先注册：第二实例在插件初始化阶段即退出（不建窗口、不跑
        // setup 里的数据层副作用），并把请求转给首实例回调——唤起并聚焦已有主窗口
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            shell::reveal_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        // B-22：系统通知（桌面端点击上报要求 on_action handler 先于通知展示注册）
        .plugin(tauri_plugin_notification::init())
        // A-14：HTML 预览独立来源（preview:// / Windows 为 http://preview.localhost）。
        // 必须在建窗之前注册；store 走 Builder 管理，首个预览请求时已就绪
        .manage(preview::PreviewStore::default())
        // 启动门闩：数据层在工作线程里初始化，就绪前前端只轮询 boot_state
        // （该命令不取 AppState，因此必须在这里提前 manage）
        .manage(boot::BootGate::default())
        // 原生启动窗的 HWND 共享状态：命令只 PostMessage，不阻塞数据层
        .manage(Arc::new(splash::SplashShared::default()))
        .register_uri_scheme_protocol(preview::PREVIEW_SCHEME, preview::handle)
        .invoke_handler(tauri::generate_handler![
            boot::boot_state,
            boot::boot_exit,
            splash::splash_ready,
            splash::splash_fail,
            splash::splash_handoff,
            splash::ui_prefs_save,
            commands::db_load_all,
            commands::db_save_projects,
            commands::db_save_sessions,
            commands::db_delete_session,
            commands::usage_query,
            commands::usage_prune,
            commands::db_save_providers,
            commands::kv_get,
            commands::kv_set,
            commands::permission_rules,
            commands::permission_rule_delete,
            commands::web_engines,
            commands::subagent_catalog,
            commands::memory_snapshot,
            commands::memory_add,
            commands::memory_delete,
            commands::memory_clear,
            commands::memory_save_settings,
            commands::memory_extract,
            commands::kb_state,
            commands::kb_save_config,
            commands::kb_search,
            commands::kb_import,
            commands::kb_reprocess,
            commands::kb_chunks,
            commands::kb_process_history,
            commands::kb_context_stats,
            commands::kb_context_configure,
            commands::kb_context_preview,
            commands::kb_context_retry_failed,
            commands::kb_context_reconcile_now,
            commands::kb_retrieval_state,
            commands::kb_retrieval_configure,
            commands::pick_files,
            commands::pick_directory,
            commands::pick_attachments,
            commands::attach_import,
            commands::attachment_preview,
            commands::attach_delete,
            commands::pick_skill_zip,
            commands::provider_list_models,
            commands::provider_test_connection,
            commands::agent_run,
            commands::agent_confirm,
            commands::agent_abort,
            commands::agent_steer,
            commands::agent_aux_request,
            commands::agent_stop_subagent,
            commands::subagent_list,
            terminal::terminal_open,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_close,
            commands::app_cache_dir,
            commands::storage_info,
            commands::storage_migrate,
            backup::backup_overview,
            backup::backup_create,
            backup::backup_export,
            backup::backup_delete,
            backup::backup_restore,
            commands::config_audit_list,
            commands::config_audit_clear,
            commands::fs_list_files,
            commands::fs_read_file,
            commands::fs_write_file,
            commands::fs_edit_file,
            commands::fs_delete_file,
            commands::fs_reveal_file,
            commands::fs_preview_file,
            commands::scratch_preview_file,
            commands::checkpoint_preview,
            commands::session_rewind,
            commands::session_fork,
            commands::doc_preview_doc,
            commands::doc_preview_raw,
            commands::doc_image_raw,
            commands::doc_images_list,
            commands::mcp_sync_tools,
            commands::skill_delete,
            shell::close_behavior_state,
            shell::set_close_behavior,
            shell::shell_frontend_ready,
            shell::resolve_close_request,
            notifications::show_task_notification,
            browser::browser_panel_ready,
            browser::browser_panel_attach,
            browser::browser_panel_bounds,
            browser::browser_panel_navigate,
            browser::browser_panel_reload,
            browser::browser_panel_history,
            browser::browser_panel_reset,
            agent::session_control::session_control_reply,
            preview::html_preview_publish,
            crash::crash_status,
            crash::debug_crash,
        ])
        // B-21：按三态策略放行 / 隐藏 / 通知前端弹确认框。
        // B-27：启动窗是独立普通窗口，不参与关窗策略；主窗口关闭时顺手撤掉它，
        // 避免「关到托盘」后顶层启动窗残留。
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if let Some(shared) = window.app_handle().try_state::<Arc<splash::SplashShared>>() {
                    shared.dismiss();
                }
                shell::handle_close_requested(window, api);
            }
        })
        .setup(move |app| {
            // B-23：本次运行标记（检测上次异常退出）必须在任何数据层副作用
            // 之前写入；setup 只会在单实例插件放行首实例后执行
            let _ = crash::begin_session();

            // 启动第 1 段（主线程，轻量）：路径解析 → 原生启动窗 → 主窗口。
            // 数据层初始化（SQLite / Tantivy / MonaVec）交给工作线程，主线程随即
            // 回到事件循环——窗口、启动动画与 IPC 都不再被它阻塞。
            let setup_started = Instant::now();
            let launch_ms = elapsed_ms(run_started);
            let migrated_from = prepare_paths();
            let paths_ms = elapsed_ms(setup_started);

            // 原生启动窗：必须在主窗口之前创建并画出第一帧。主窗口仍然「建窗即
            // 可见」让 WebView2 渲染器尽早启动，只是被这个置顶窗完全盖住；
            // WebView2 环境创建期间 wry 会泵消息，所以动画不会冻结。
            let prefs = splash::UiPrefs::load();
            let splash_shared = app.state::<Arc<splash::SplashShared>>().inner().clone();
            let splash_metrics = splash::show(app.handle(), &splash_shared, &prefs);
            let native_splash = splash_metrics.is_some();

            // 主窗口代码创建：webview 数据目录（localStorage 等）指向存储根下的 cache/webview
            let webview_dir = paths::webview_dir()?;

            // 主窗口：建窗即可见 + 上次主题底色；原生启动窗就绪时再注入标记，
            // 让 HTML 启动层进入静态兜底模式，避免两套动画叠加。
            let mut builder =
                tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                    .title("方寸阁 · 个人工作台")
                    .inner_size(1280.0, 800.0)
                    // 最小宽 930 = 会话页保底 610 + 侧边栏抽屉下限 320（窄区侧栏本就悬浮折叠）
                    .min_inner_size(930.0, 600.0)
                    .decorations(false)
                    .center()
                    // 建窗即可见 + 主题底色：隐藏窗口会让 WebView2 渲染器晚启动，
                    // 实测「等待加载完成再 show」反而多出约 1s 的纯黑窗口。
                    // 原生启动窗会完整盖住主窗口：显式关闭 Chromium 的遮挡降频，
                    // 否则被完全遮挡的窗口可能暂停 rAF / 定时器，启动层与 React
                    // 装载会被推迟到启动窗撤走之后（实机 48s 的假死）。
                    .additional_browser_args(
                        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
                         --disable-backgrounding-occluded-windows \
                         --disable-renderer-backgrounding \
                         --disable-background-timer-throttling",
                    )
                    .background_color(prefs.colors().tauri_bg());
            if native_splash {
                builder = builder.initialization_script("window.__FGC_NATIVE_SPLASH__ = true;");
            }
            builder = builder.data_directory(webview_dir);
            builder.build()?;
            let window_ms = elapsed_ms(setup_started);

            // 主窗口已可见：把启动窗 owner 指向它、去掉全局 topmost、按物理 rect 对齐
            splash::attach_to_main(app.handle(), &splash_shared);

            // 壳层状态（不依赖数据库的部分）先就绪：托盘可用，启动中也能退出
            app.manage(shell::ShellState::new(shell::CloseBehavior::Ask));
            // B-22：通知去重状态 + 点击回调；注册失败只记录日志（通知仍可展示，仅点击不导航）
            app.manage(notifications::NotificationState::default());
            if let Err(error) = notifications::install(app.handle()) {
                eprintln!("系统通知点击回调注册失败：{error}");
            }
            // B-24：前端定时任务调度器的唤醒 tick（真正的到期判定 / 执行在渲染层）
            automation_tick::spawn(app.handle().clone());
            // B-21：托盘常驻；创建失败只记录日志，tray_ready=false 时关窗走默认退出
            let shell_state = app.state::<shell::ShellState>();
            if let Err(error) = shell::build_tray(app.handle(), shell_state.inner()) {
                eprintln!("系统托盘初始化失败：{error}");
            }

            // 启动第 2 段（工作线程）：数据层初始化 → manage(state) → 门闩放行。
            // 失败写进门闩而不是 panic（子线程 panic 不会被 Tauri 捕获，窗口会一直
            // 停在启动层），由启动层 / BootGate 展示「启动失败」并允许退出。
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut metrics = boot::BootMetrics {
                    launch_ms,
                    paths_ms,
                    window_ms,
                    splash_ms: splash_metrics.map(|metrics| metrics.splash_ms).unwrap_or(0),
                    native_splash,
                    ..Default::default()
                };
                match bootstrap_backend(migrated_from, &mut metrics) {
                    Ok(booted) => finish_startup(&handle, booted),
                    Err(error) => {
                        let message = error.to_string();
                        eprintln!("后端初始化失败：{message}");
                        if let Some(gate) = handle.try_state::<boot::BootGate>() {
                            gate.mark_failed(message);
                        }
                    }
                }
            });

            // B-26 调试探针（默认关闭）：验证 unstable 多 webview 可在主窗口创建
            #[cfg(debug_assertions)]
            if std::env::var("FANGCUN_BROWSER_PROBE").ok().as_deref() == Some("1") {
                browser::probe_child_webview(app.handle().clone());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("方寸阁桌面端启动失败");

    // B-06：真正退出（含托盘「退出」）时结束全部后台任务进程树；关窗隐藏到托盘
    // 不触发 Exit，后台任务按设计继续运行。`BackgroundHub::Drop` 再兜底一次。
    // B-07：子代理注册表同步清空（活动子循环在下个检查点退出）。
    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            // B-23：正常退出（含托盘「退出」）落干净标记；强杀 / 崩溃不会走到这里
            crash::mark_clean_exit();
            // 启动极早期退出（数据层还在工作线程里）时 AppState 尚未 manage，
            // state() 会 panic；没有 state 也就没有要收的进程树
            let Some(state) = app_handle.try_state::<AppState>() else {
                return;
            };
            state.background.shutdown_all();
            state.subagents.shutdown_all();
            // A-07：常驻 PTY shell 随应用退出结束（关窗隐藏到托盘时继续保留）
            state.terminal.shutdown_all();
        }
    });
}
