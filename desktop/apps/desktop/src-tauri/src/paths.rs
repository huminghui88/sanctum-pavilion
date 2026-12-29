//! 数据目录布局：全部数据落在「存储根目录」下的两个子目录，按可重建性分层。
//!
//!   <storage_root>/
//!   ├── data/                     # 稳定数据（丢失后果严重，迁移时复制走）
//!   │   ├── sanctum.db            #   SQLite：项目 / 会话 / 消息 / 供应商 / 知识库配置
//!   │   │                         #   + 切片内容 / 提取文本 / 向量 BLOB（重建需调模型）
//!   │   ├── docs/                 #   导入文档的原件副本（丢失需重新找文件 + 重新导入）
//!   │   └── skills/               #   zip 技能包全量解包（A-28：scripts / references 等）
//!   └── cache/                    # 可重建缓存（迁移时不复制，到新位置自动重建）
//!       ├── agent-scratch/        #   无项目会话临时工作区（A-26，每会话一子目录）
//!       ├── tantivy/              #   全文索引（从 data 里的切片内容无模型重建）
//!       ├── monavec/              #   向量索引（从 data 里的向量 BLOB 无模型重建）
//!       └── webview/              #   WebView2 用户数据目录（localStorage 等 UI 偏好）
//!
//! 存储根默认即「应用程序运行目录」（exe 所在目录）；用户可在设置里改到别处，
//! 改动需做数据迁移（复制 data、在新位置重建 cache、清理旧位置）并重启应用。
//!
//! 「当前根目录」本身记在一个固定不动的锚点文件 `<exe_dir>/storage.root` 里，
//! 解决「路径存哪里」的鸡生蛋：锚点永远贴着可执行文件、不随迁移移动。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// 应用程序可执行文件所在目录（锚点、迁移标记的固定栖息地）
pub fn exe_dir() -> std::io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    exe.parent()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| std::io::Error::other("无法定位可执行文件目录"))
}

fn exe_dir_or_cwd() -> PathBuf {
    exe_dir().unwrap_or_else(|_| {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
    })
}

/// 锚点文件：记录「当前存储根」；缺省即运行目录
fn anchor_path() -> PathBuf {
    exe_dir_or_cwd().join("storage.root")
}

/// 迁移标记文件：迁移完成后写入，记录旧根目录，供下次启动强制重建缓存 + 清理旧位置
fn migrated_path() -> PathBuf {
    exe_dir_or_cwd().join("storage.just-migrated")
}

/// 解析当前存储根：读锚点（且目录确实存在）→ 回落运行目录。
/// 进程内只解析一次并缓存（迁移后会重启，新进程重新解析）。
static STORAGE_ROOT: OnceLock<PathBuf> = OnceLock::new();

pub fn storage_root() -> PathBuf {
    STORAGE_ROOT
        .get_or_init(|| {
            let anchor = std::fs::read_to_string(anchor_path()).ok();
            if let Some(raw) = anchor {
                let path = PathBuf::from(raw.trim());
                // 锚点指向的目录仍可用才生效；被外部删除则回落运行目录，避免起不来
                if path.is_dir() {
                    let _ = ensure_dir(&path.join("data"));
                    let _ = ensure_dir(&path.join("cache"));
                    return path;
                }
            }
            let dir = exe_dir_or_cwd();
            let _ = ensure_dir(&dir.join("data"));
            let _ = ensure_dir(&dir.join("cache"));
            dir
        })
        .clone()
}

/// 稳定数据根目录（sanctum.db / docs 挂在其下）
pub fn data_root() -> PathBuf {
    let dir = storage_root().join("data");
    let _ = ensure_dir(&dir);
    dir
}

/// 可重建缓存根目录（tantivy / monavec / webview 挂在其下）
pub fn cache_root() -> PathBuf {
    let dir = storage_root().join("cache");
    let _ = ensure_dir(&dir);
    dir
}

/// SQLite 数据库文件路径
pub fn db_path() -> std::io::Result<PathBuf> {
    Ok(data_root().join("sanctum.db"))
}

/// Tantivy 全文索引目录
pub fn fts_dir() -> std::io::Result<PathBuf> {
    let dir = cache_root().join("tantivy");
    ensure_dir(&dir)?;
    Ok(dir)
}

/// MonaVec 向量索引目录
pub fn vector_dir() -> std::io::Result<PathBuf> {
    let dir = cache_root().join("monavec");
    ensure_dir(&dir)?;
    Ok(dir)
}

/// 导入文档的原件副本目录
pub fn docs_dir() -> std::io::Result<PathBuf> {
    let dir = data_root().join("docs");
    ensure_dir(&dir)?;
    Ok(dir)
}

/// 文档图片目录：`data/docs/<doc_id>/images/`（图片处理阶段 0）。
/// 与原件副本同住文档目录，随文档删除一起被 `remove_dir_all` 清理。
/// 阶段 1 抽取落盘接入调用点后移除 allow。
#[allow(dead_code)]
pub fn doc_images_dir(doc_id: &str) -> std::io::Result<PathBuf> {
    let dir = docs_dir()?.join(doc_id).join("images");
    ensure_dir(&dir)?;
    Ok(dir)
}

/// 校验 `doc_images.path` 的形状并规范化：必须是相对路径、位于 `images/` 一级
/// 之下、无 `..` / `.` / 空 / 盘符成分。手工按分隔符分段校验（不依赖 Path::
/// components 对 `.` 的静默规范化，跨平台语义一致）。只做字符串形状校验，
/// 不触碰文件系统（可单测）。
pub fn validate_doc_image_rel_path(rel_path: &str) -> std::io::Result<PathBuf> {
    let invalid = |why: &str| std::io::Error::other(format!("非法的图片路径：{why}"));
    if rel_path.is_empty() {
        return Err(invalid("路径为空"));
    }
    let segments: Vec<&str> = rel_path.split(['/', '\\']).collect();
    if segments.first() != Some(&"images") {
        return Err(invalid("必须位于 images/ 目录下"));
    }
    if segments.len() < 2 {
        return Err(invalid("缺少文件名"));
    }
    let mut out = PathBuf::from("images");
    for segment in &segments[1..] {
        if segment.is_empty() {
            return Err(invalid("存在空段"));
        }
        if *segment == "." || *segment == ".." {
            return Err(invalid("不允许 . / .. 段"));
        }
        out.push(segment);
    }
    if out.file_name().is_none() {
        return Err(invalid("缺少文件名"));
    }
    Ok(out)
}

/// 解析 `doc_images.path`（相对 `docs/<doc_id>/`）到绝对路径。先查形状，
/// 再对 base 与目标各自 canonicalize：base 必须仍在 docs/ 内（防 doc_id 穿越），
/// 目标必须仍在 base 内（防符号链接逃逸）；任何一步越界即拒绝。
/// 阶段 1 落盘 / 启动清扫接入调用点后移除 allow（doc_image_raw 走 resolve_under_base）。
#[allow(dead_code)]
pub fn resolve_doc_image_path(doc_id: &str, rel_path: &str) -> std::io::Result<PathBuf> {
    let docs = docs_dir()?;
    resolve_under_base(&docs, &docs.join(doc_id), rel_path)
}

/// 越界校验核心（可测）：`root` 为数据根（docs/），`base` 为文档目录。
pub fn resolve_under_base(root: &Path, base: &Path, rel_path: &str) -> std::io::Result<PathBuf> {
    let rel = validate_doc_image_rel_path(rel_path)?;
    let canonical_root = root
        .canonicalize()
        .map_err(|error| std::io::Error::other(format!("文档目录不可用：{error}")))?;
    let canonical_base = base
        .canonicalize()
        .map_err(|_| std::io::Error::other("文档目录缺失，图片已随文档删除"))?;
    if canonical_base == canonical_root || !canonical_base.starts_with(&canonical_root) {
        return Err(std::io::Error::other("非法的文档标识"));
    }
    let canonical_target = base
        .join(rel)
        .canonicalize()
        .map_err(|_| std::io::Error::other("图片文件缺失，请重新处理文档"))?;
    if !canonical_target.starts_with(&canonical_base) {
        return Err(std::io::Error::other("图片路径越界"));
    }
    Ok(canonical_target)
}

/// 会话附件库目录（A-05）：选中附件材料化复制到 `attachments/<id>/<name>`，
/// 供轮次内联 / 读文件工具附加根 / 会话恢复后预览共用
pub fn attachments_dir() -> std::io::Result<PathBuf> {
    let dir = data_root().join("attachments");
    ensure_dir(&dir)?;
    Ok(dir)
}

/// zip 技能包附件目录（A-28）：导入时全量解包到 `skills/<id>/`，SKILL.md 声明的
/// `scripts/` / `references/` 与技能目录同址落盘；与 docs / attachments 同属稳定
/// 数据（迁移时随 data 复制走）。
pub fn skills_dir() -> std::io::Result<PathBuf> {
    let dir = data_root().join("skills");
    ensure_dir(&dir)?;
    Ok(dir)
}

/// 技能 id → 安全目录名（A-28）：只保留 ASCII 字母数字 / `-` / `_`，其余替换为
/// `_`；最长 80 字符；空 id 回落 `skill`。防路径穿越，同时作为 load_skill 的
/// 只读附件别名（`<id>/references/…`）前缀。
pub fn sanitize_skill_id(skill_id: &str) -> String {
    let mut name: String = skill_id
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .take(80)
        .collect();
    if name.is_empty() {
        name.push_str("skill");
    }
    name
}

/// 数据守护备份目录：启动快照与「清空型保存」前的自动留档。
/// 与 docs / attachments 同属稳定数据（迁移时随 data 复制走）。
pub fn backups_dir() -> std::io::Result<PathBuf> {
    let dir = data_root().join("backups");
    ensure_dir(&dir)?;
    Ok(dir)
}

/// WebView2 用户数据目录（经 builder.data_directory 注入，见 lib.rs::run）
pub fn webview_dir() -> std::io::Result<PathBuf> {
    let dir = cache_root().join("webview");
    ensure_dir(&dir)?;
    Ok(dir)
}

/// 浏览器面板原生子 WebView 的用户数据目录（B-26）：与主 WebView 隔离，
/// 网页 Cookie / 缓存不污染应用 localStorage；属于可重建缓存区，迁移不复制。
pub fn browser_dir() -> std::io::Result<PathBuf> {
    let dir = cache_root().join("browser");
    ensure_dir(&dir)?;
    Ok(dir)
}

/// 无项目会话的临时工作区根（A-26）：`cache/agent-scratch`。
/// 每个会话一个子目录，随会话删除清理；属于可重建缓存区。
pub fn agent_scratch_dir(session_id: &str) -> std::io::Result<PathBuf> {
    let dir = cache_root()
        .join("agent-scratch")
        .join(scratch_dir_name(session_id));
    ensure_dir(&dir)?;
    Ok(dir)
}

/// 删除会话临时工作区（不存在视为成功）。只删会话子目录，不碰 `agent-scratch` 根。
pub fn remove_agent_scratch(session_id: &str) -> std::io::Result<()> {
    let dir = cache_root()
        .join("agent-scratch")
        .join(scratch_dir_name(session_id));
    match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

/// 会话 id → 安全目录名：只保留 ASCII 字母数字 / `-` / `_`，其余替换为 `_`；
/// 最长 80 字符；空 id 回落 `session`。防路径分隔符与 `..` 逃逸。
fn scratch_dir_name(session_id: &str) -> String {
    let mut name: String = session_id
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .take(80)
        .collect();
    if name.is_empty() {
        name.push_str("session");
    }
    name
}

/* ============ 迁移辅助：锚点读写 / 目录工具 ============ */

/// 写入锚点（把「当前存储根」固定下来）
pub fn write_storage_anchor(root: &Path) -> std::io::Result<()> {
    std::fs::write(anchor_path(), root.to_string_lossy().as_ref())
}

/// 写入迁移标记（记录旧根目录，供下次启动消费）
pub fn write_just_migrated(old_root: &Path) -> std::io::Result<()> {
    std::fs::write(migrated_path(), old_root.to_string_lossy().as_ref())
}

/// 消费迁移标记：返回 Some(旧根) 表示本次启动紧跟在一次迁移之后；同时删除标记
pub fn take_just_migrated() -> Option<PathBuf> {
    let raw = std::fs::read_to_string(migrated_path()).ok()?;
    let _ = std::fs::remove_file(migrated_path());
    let path = PathBuf::from(raw.trim());
    if path.as_os_str().is_empty() {
        None
    } else {
        Some(path)
    }
}

/// 判断两个路径是否指向同一目录（能 canonicalize 就比真实路径，否则比规范化字符串）
pub fn same_dir(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => {
            let norm = |p: &Path| -> String {
                let s = p.to_string_lossy().to_lowercase().replace('\\', "/");
                s.trim_end_matches('/').to_string()
            };
            norm(a) == norm(b)
        }
    }
}

fn ensure_dir(path: &Path) -> std::io::Result<()> {
    if !path.exists() {
        std::fs::create_dir_all(path)?;
    }
    Ok(())
}

/// 递归复制目录（目标已存在的同名文件覆盖）。用于迁移 data/。
pub fn copy_dir_all(from: &Path, to: &Path) -> std::io::Result<()> {
    ensure_dir(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let src = entry.path();
        let dst = to.join(entry.file_name());
        if src.is_dir() {
            copy_dir_all(&src, &dst)?;
        } else {
            std::fs::copy(&src, &dst)?;
        }
    }
    Ok(())
}

/// 老布局（sanctum.db 直接躺在 cache/ 下、docs 也在 cache/）一次性折叠到新分层。
/// 仅当新分层尚未成形（data/sanctum.db 不存在）且老 cache 顶层有 db 时执行。
pub fn fold_legacy_layout(root: &Path) {
    let legacy_db = root.join("cache").join("sanctum.db");
    let new_db = root.join("data").join("sanctum.db");
    if new_db.exists() || !legacy_db.exists() {
        return;
    }
    let _ = ensure_dir(&root.join("data"));
    // 搬数据库主文件及 WAL / SHM 边车
    for name in ["sanctum.db", "sanctum.db-wal", "sanctum.db-shm"] {
        let src = root.join("cache").join(name);
        if src.exists() {
            let _ = std::fs::rename(&src, root.join("data").join(name));
        }
    }
    // 搬原件副本目录 cache/docs → data/docs
    let legacy_docs = root.join("cache").join("docs");
    if legacy_docs.exists() {
        let _ = std::fs::rename(&legacy_docs, root.join("data").join("docs"));
    }
    // tantivy / monavec / webview 留在 cache 原位，仍按可重建缓存对待
}

/// 清理迁移后遗留的旧位置：只删旧根下的 data/ 与 cache/ 子树，
/// 绝不碰旧根本身（旧根若是运行目录，里面还躺着可执行文件与锚点）。
pub fn cleanup_migrated_root(old_root: &Path) {
    for sub in ["data", "cache"] {
        let dir = old_root.join(sub);
        if dir.exists() {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
    // 老布局折叠遗留的空 cache/sanctum.db 等已被 rename 走；此处无需额外处理
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scratch_dir_name_is_path_safe() {
        // 常规会话 id 原样保留
        assert_eq!(scratch_dir_name("sess_abc-123"), "sess_abc-123");
        // 路径分隔符 / 冒号 / 点全部替换，杜绝目录穿越与盘符语义
        assert_eq!(scratch_dir_name("../evil"), "___evil");
        let name = scratch_dir_name("a/b\\c:d");
        assert!(!name.contains('/'), "{name}");
        assert!(!name.contains('\\'), "{name}");
        assert!(!name.contains(':'), "{name}");
        // 空 id 回落固定名，避免落到 agent-scratch 根本身
        assert_eq!(scratch_dir_name(""), "session");
        // 超长 id 截断，防 Windows 路径过长
        let long = "x".repeat(200);
        assert_eq!(scratch_dir_name(&long).len(), 80);
    }

    #[test]
    fn sanitize_skill_id_is_path_safe() {
        // 常规技能 id 原样保留（前端 nextExtensionId 形如 skill-mxxx-1）
        assert_eq!(sanitize_skill_id("skill-mxpvbrsf-1"), "skill-mxpvbrsf-1");
        // 路径分隔符 / 冒号 / 点全部替换，杜绝目录穿越与盘符语义
        assert_eq!(sanitize_skill_id("../evil"), "___evil");
        let name = sanitize_skill_id("a/b\\c:d");
        assert!(!name.contains('/'), "{name}");
        assert!(!name.contains('\\'), "{name}");
        assert!(!name.contains(':'), "{name}");
        // 空 id 回落固定名（.md 技能无目录，load_skill 侧另有 id 非空守卫）
        assert_eq!(sanitize_skill_id(""), "skill");
        // 超长 id 截断
        assert_eq!(sanitize_skill_id(&"x".repeat(200)).len(), 80);
    }

    /// 图片处理阶段 0：`doc_images.path` 形状校验与越界拒绝。
    /// 验收口径：只能解析到 docs/<doc_id>/images/；`..` / 绝对路径 / 符号链接拒绝。
    #[test]
    fn validate_doc_image_rel_path_rejects_unsafe_shapes() {
        // 合法：images/ 一级之下的文件（正反斜杠都规范化）
        assert_eq!(
            validate_doc_image_rel_path("images/img-abc.png")
                .unwrap()
                .to_string_lossy(),
            if cfg!(windows) { "images\\img-abc.png" } else { "images/img-abc.png" }
        );
        // 拒绝：绝对路径（盘符 / POSIX 根）
        assert!(validate_doc_image_rel_path("C:\\data\\x.png").is_err());
        assert!(validate_doc_image_rel_path("/etc/x.png").is_err());
        // 拒绝：`..` 越界（首段 / 中段 / 尾段）与 `.` 段
        assert!(validate_doc_image_rel_path("../x.png").is_err());
        assert!(validate_doc_image_rel_path("images/../../x.png").is_err());
        assert!(validate_doc_image_rel_path("images/../secret.png").is_err());
        assert!(validate_doc_image_rel_path("images/./x.png").is_err());
        // 拒绝：不在 images/ 下（直指文档目录其他文件 / 其他子目录）
        assert!(validate_doc_image_rel_path("original.docx").is_err());
        assert!(validate_doc_image_rel_path("others/x.png").is_err());
        // 拒绝：空 / 缺文件名
        assert!(validate_doc_image_rel_path("").is_err());
        assert!(validate_doc_image_rel_path("images").is_err());
        assert!(validate_doc_image_rel_path("images/").is_err());
    }

    #[test]
    fn resolve_under_base_rejects_escape_and_missing() {
        let dir = std::env::temp_dir().join(format!(
            "sanctum-imgpath-test-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let docs = dir.join("docs");
        let base = docs.join("doc-1");
        let images = base.join("images");
        std::fs::create_dir_all(&images).unwrap();
        std::fs::write(images.join("img-abc.png"), b"png").unwrap();
        // 邻居目录：doc_id 穿越（../doc-2）时的落点；escape 供穿越断言使用
        // （canonicalize 需要目录真实存在，否则先报「文档目录缺失」）
        let sibling = docs.join("doc-2");
        std::fs::create_dir_all(&sibling).unwrap();
        std::fs::create_dir_all(dir.join("escape")).unwrap();

        // 合法：解析到 images/ 下的文件
        let resolved = resolve_under_base(&docs, &base, "images/img-abc.png").unwrap();
        assert!(resolved.starts_with(std::fs::canonicalize(&images).unwrap()));
        // 拒绝：目标文件缺失（区分「文档目录缺失」与「图片缺失」两种文案）
        let error = resolve_under_base(&docs, &base, "images/missing.png").unwrap_err();
        assert!(error.to_string().contains("图片文件缺失"), "{error}");
        // 拒绝：doc_id 穿越（canonicalize 后 base 不在 docs/ 内）
        let error = resolve_under_base(&docs, &docs.join("..").join("escape"), "images/x.png")
            .unwrap_err();
        assert!(error.to_string().contains("非法的文档标识"), "{error}");
        // 拒绝：doc_id 为空段时 base 即 docs/ 本身（不允许解析到目录级别）
        let error =
            resolve_under_base(&docs, &docs, "images/img-abc.png").unwrap_err();
        assert!(error.to_string().contains("非法的文档标识"), "{error}");
        // doc_id 指向邻居目录：文件不存在时按缺失报错（不因 doc_id 而误判穿越——
        // 邻居目录本身仍在 docs/ 内，真正的防线是 doc_id 只来自数据库登记）
        assert!(resolve_under_base(&docs, &sibling, "images/img-abc.png").is_err());
        // 形状非法在触碰文件系统前就拒绝
        assert!(resolve_under_base(&docs, &base, "secret.docx").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
