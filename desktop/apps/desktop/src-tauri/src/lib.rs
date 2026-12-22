//! 方寸阁桌面端（Tauri 2 壳 + Rust 后端）。
//!
//! 职责：持久化（SQLite 元数据）、全文检索（Tantivy）、向量检索（MonaVec）、
//! 供应商 HTTP（模型列表 / 连通性 / 流式对话 / Embedding / 重排）。
//! 前端只承担 UI 与过程流呈现。

mod agent;
mod attach;
mod automation_tick;
mod browser;
mod checkpoints;
mod commands;
mod db;
mod doc;
mod error;
mod experts;
mod fsops;
mod fts;
mod ingest;
mod kb;
mod mcp;
mod net;
mod notifications;
mod paths;
mod permissions;
mod reasoning;
mod shell;
mod terminal;
mod vecs;

use std::collections::HashMap;
use std::sync::Arc;

use parking_lot::Mutex;
use tauri::Manager;

pub struct AppState {
    /// SQLite 元数据（项目 / 会话 / 消息 / 供应商 / 知识库配置 / kv）
    pub db: Mutex<rusqlite::Connection>,
    /// Tantivy 全文索引
    pub fts: Mutex<fts::FtsIndex>,
    /// MonaVec 向量索引（按 embedding 模型分库）
    pub vectors: Mutex<vecs::VectorStore>,
    /// 供应商 HTTP 客户端
    pub client: reqwest::Client,
    /// 进行中的智能体轮次（sessionId → 取消标记 + 审批应答通道）
    pub agents: Mutex<HashMap<String, agent::AgentEntry>>,
    /// 进行中的终端命令（runId → 取消句柄；A-07）
    pub terminal_runs: Mutex<HashMap<String, terminal::TerminalHandle>>,
    /// 跨轮存活的后台命令注册表（run_in_background / task_output / task_stop；B-06）
    pub background: Arc<agent::background::BackgroundHub>,
    /// 浏览器面板桥（B-26：前端几何回传 + 主 WebView2 截图）
    pub browser: Arc<browser::BrowserBridge>,
    /// MCP 服务器连接池（serverId → 常驻连接；A-01）
    pub mcp: mcp::McpPool,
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

    let conn =
        db::open(&paths::db_path().expect("无法定位数据库目录")).expect("数据库初始化失败");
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
    if migrated_from.is_some() {
        // 新位置 cache 为空、库里版本标记却仍是最新：强制按库重建全文索引，
        // 否则会对着空索引检索返回空结果（monavec 会在首次检索时自愈，无需干预）
        kb::rebuild_index_now(&conn, &mut fts).expect("迁移后全文索引重建失败");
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
        db: Mutex::new(conn),
        fts: Mutex::new(fts),
        vectors: Mutex::new(vectors),
        client: reqwest::Client::new(),
        agents: Mutex::new(HashMap::new()),
        terminal_runs: Mutex::new(HashMap::new()),
        background: Arc::new(agent::background::BackgroundHub::new()),
        browser: Arc::new(browser::BrowserBridge::new()),
        mcp: mcp::McpPool::new(),
    };
    (state, webview_dir)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // 单实例锁必须最先注册：第二实例在插件初始化阶段即退出（不建窗口、不跑
        // setup 里的数据层副作用），并把请求转给首实例回调——唤起并聚焦已有主窗口
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            shell::reveal_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        // B-22：系统通知（桌面端点击上报要求 on_action handler 先于通知展示注册）
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            commands::db_load_all,
            commands::db_save_projects,
            commands::db_save_sessions,
            commands::db_delete_session,
            commands::db_save_providers,
            commands::db_mark_bootstrapped,
            commands::kv_get,
            commands::kv_set,
            commands::permission_rules,
            commands::permission_rule_delete,
            commands::web_engines,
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
            terminal::terminal_run,
            terminal::terminal_kill,
            commands::app_cache_dir,
            commands::storage_info,
            commands::storage_migrate,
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
        ])
        // B-21：按三态策略放行 / 隐藏 / 通知前端弹确认框
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                shell::handle_close_requested(window, api);
            }
        })
        .setup(move |app| {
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
    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            app_handle.state::<AppState>().background.shutdown_all();
        }
    });
}
