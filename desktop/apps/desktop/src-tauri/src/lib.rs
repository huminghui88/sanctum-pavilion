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
mod browser;
mod checkpoints;
mod commands;
mod crash;
mod db;
mod doc;
mod error;
mod fsops;
mod fts;
mod ingest;
mod kb;
mod mcp;
mod net;
mod notifications;
mod paths;
mod permissions;
mod preview;
mod reasoning;
mod shell;
mod terminal;
mod vecs;

use std::collections::HashMap;
use std::sync::Arc;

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

/// 启动副作用装配（数据层初始化，见 run 内调用处注释）：
/// 全部推迟到 setup 钩子执行——插件初始化先于 setup，第二实例在 single-instance
/// 插件阶段即退出，绝不会重复打开 SQLite / Tantivy 锁或重放迁移。
fn bootstrap_state() -> (AppState, std::path::PathBuf) {
    // 数据目录约束：稳定数据落 <root>/data，可重建缓存落 <root>/cache（root 默认运行目录）
    let root = paths::storage_root();
    paths::fold_legacy_layout(&root); // 老单 cache 布局一次性折叠到 data / cache 分层
    // 消费迁移标记：Some(旧根) 表示本次启动紧跟在一次存储迁移之后
    let migrated_from = paths::take_just_migrated();
    // 数据备份恢复（A-25）：待恢复标记必须在打开任何 SQLite 句柄之前消费——
    // 上一进程已校验快照并写标记，这里替换主库并清空 FTS / 向量索引缓存；
    // 失败保留当前库继续启动，由下方审计记录原因
    let pending_restore = paths::backups_dir()
        .ok()
        .and_then(|dir| backup::take_pending_restore(&dir));
    let restored = pending_restore.as_ref().map(|pending| {
        let result = backup::apply_pending_restore(
            &paths::data_root(),
            &paths::cache_root(),
            pending,
        );
        if let Err(error) = &result {
            eprintln!("从备份恢复失败，继续使用当前数据库：{error}");
        }
        result
    });
    let restore_applied = matches!(restored, Some(Ok(_)));

    let conn =
        db::open(&paths::db_path().expect("无法定位数据库目录")).expect("数据库初始化失败");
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
    // 数据守护：每次启动先留一份启动前快照（保留最近 12 份）。
    // 全量镜像保存在空状态下会清空项目 / 删改会话——启动快照让任何误清都能
    // 回溯到丢失前的完整库（data/backups/startup-*.db），不可移除。
    if let Ok(backup_dir) = paths::backups_dir() {
        db::backup_snapshot(&conn, &backup_dir, "startup", 12);
    }
    // 启动收口：上个进程遗留的 running 处理运行记录都是退出 / 崩溃断尾（A-19）
    kb::sweep_stale_runs(&conn).expect("处理运行记录收口失败");
    // 附件库清扫（A-05）：无消息引用的附件目录（删轮遗留 / 崩溃断尾）启动时回收
    let _ = attach::sweep_stale(&conn);
    // 检查点清扫（B-05）：会话行已不存在的孤儿检查点（崩溃 / fork 半成品）
    checkpoints::sweep_orphans(&conn);
    let fts_dir = paths::fts_dir().expect("无法创建全文索引目录");
    let mut fts = fts::FtsIndex::open(&fts_dir).expect("全文索引初始化失败");
    if migrated_from.is_some() || restore_applied {
        // 新位置 / 恢复后的 cache 为空（或索引与库不一致），库里版本标记却可能仍是
        // 最新：强制按库重建全文索引，否则会对着空索引检索返回空结果
        // （monavec 缓存已在恢复时删除，首次检索按库自愈重建）
        kb::rebuild_index_now(&conn, &mut fts).expect("迁移 / 恢复后全文索引重建失败");
    } else {
        // FTS 索引口径升级（分词 / 字段语义变化）后自动按库里切片重建一次
        kb::ensure_index_version(&conn, &mut fts).expect("全文索引版本校验失败");
    }
    let vector_dir = paths::vector_dir().expect("无法创建向量索引目录");
    let vectors = vecs::VectorStore::new(vector_dir);

    // 迁移收尾：清理旧位置的 data / cache 子树（不动旧根本身，可能是运行目录）
    if let Some(old) = &migrated_from {
        paths::cleanup_migrated_root(old);
    }

    let webview_dir = paths::webview_dir().expect("无法创建 webview 数据目录");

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
    (state, webview_dir)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // B-23：panic hook 必须先于任何启动副作用（数据层 / 窗口构建）安装，
    // bootstrap 里的 `.expect` 才能被捕获成崩溃记录
    crash::install_hooks();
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
        .register_uri_scheme_protocol(preview::PREVIEW_SCHEME, preview::handle)
        .invoke_handler(tauri::generate_handler![
            commands::db_load_all,
            commands::db_save_projects,
            commands::db_save_sessions,
            commands::db_delete_session,
            commands::db_save_providers,
            commands::kv_get,
            commands::kv_set,
            commands::permission_rules,
            commands::permission_rule_delete,
            commands::web_engines,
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
            commands::agent_send_to_subagent,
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
        // B-21：按三态策略放行 / 隐藏 / 通知前端弹确认框
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                shell::handle_close_requested(window, api);
            }
        })
        .setup(move |app| {
            // B-23：本次运行标记（检测上次异常退出）必须在任何数据层副作用
            // 之前写入；setup 只会在单实例插件放行首实例后执行
            let _ = crash::begin_session();
            // 数据层副作用（storage 根折叠 / 迁移 / SQLite / Tantivy / MonaVec）
            // 全部在本钩子执行——插件初始化已在此之前完成单实例拦截
            let (state, webview_dir) = bootstrap_state();
            // 关闭策略：先读 kv（含旧布尔迁移）初始化运行时缓存，后续关窗只读内存
            let close_behavior = {
                let conn = state.db.lock();
                shell::load_close_behavior(&conn)
            };
            // B-26：浏览器桥需要主窗口句柄（截图 / 导航事件都经主 WebView）
            state.browser.attach(app.handle().clone());
            // B-15：会话控制桥同样经主 WebView 执行目标会话轮次
            state.session_control.attach(app.handle().clone());
            // B-07：子代理事件广播需要 AppHandle；后台任务完成回调把 parked
            // 子代理唤醒（闭包持运行时切片，独立于 AppState 借用）
            state.subagents.attach(app.handle().clone());
            {
                let runtime = state.turn_runtime();
                state.background.set_on_finished(Arc::new(move |info| {
                    let hub = runtime.subagents.clone();
                    hub.resume_from_background(&hub, &runtime, info);
                }));
            }
            app.manage(state);
            app.manage(shell::ShellState::new(close_behavior));
            // B-22：通知去重状态 + 点击回调；注册失败只记录日志（通知仍可展示，仅点击不导航）
            app.manage(notifications::NotificationState::default());
            if let Err(error) = notifications::install(app.handle()) {
                eprintln!("系统通知点击回调注册失败：{error}");
            }
            // B-24：前端定时任务调度器的唤醒 tick（真正的到期判定 / 执行在渲染层）
            automation_tick::spawn(app.handle().clone());

            // 主窗口代码创建：webview 数据目录（localStorage 等）指向存储根下的 cache/webview
            let mut builder =
                tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                    .title("方寸阁 · 个人工作台")
                    .inner_size(1280.0, 800.0)
                    // 最小宽 930 = 会话页保底 610 + 侧边栏抽屉下限 320（窄区侧栏本就悬浮折叠）
                    .min_inner_size(930.0, 600.0)
                    .decorations(false)
                    .center();
            builder = builder.data_directory(webview_dir);
            builder.build()?;

            // B-26 调试探针（默认关闭）：验证 unstable 多 webview 可在主窗口创建
            #[cfg(debug_assertions)]
            if std::env::var("FANGCUN_BROWSER_PROBE").ok().as_deref() == Some("1") {
                browser::probe_child_webview(app.handle().clone());
            }

            // B-21：托盘常驻；创建失败只记录日志，tray_ready=false 时关窗走默认退出
            let shell_state = app.state::<shell::ShellState>();
            if let Err(error) = shell::build_tray(app.handle(), shell_state.inner()) {
                eprintln!("系统托盘初始化失败：{error}");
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
            let state = app_handle.state::<AppState>();
            state.background.shutdown_all();
            state.subagents.shutdown_all();
            // A-07：常驻 PTY shell 随应用退出结束（关窗隐藏到托盘时继续保留）
            state.terminal.shutdown_all();
        }
    });
}
