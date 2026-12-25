//! 原生启动窗的主题预置：读取上次运行写入的 ui-prefs，解析明暗与强调色。
//!
//! 启动窗必须早于 WebView2 显示，此时 localStorage 还读不到，因此
//! `ThemeProvider` 会把**原始**主题（dark / light / system）与配色写到
//! `<data>/ui-prefs.json`；这里在进程启动时读取。system 主题用 Windows
//! `AppsUseLightTheme` 注册表值解析，和 `boot.js` 的 `prefers-color-scheme`
//! 口径保持一致。

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolvedTheme {
    Dark,
    Light,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Palette {
    Caramel,
    Mono,
    Forest,
}

#[derive(Debug, Clone)]
pub struct UiPrefs {
    /// 原始主题：dark / light / system
    pub theme: String,
    /// caramel / mono / forest
    pub palette: String,
}

impl Default for UiPrefs {
    fn default() -> Self {
        Self {
            theme: "dark".into(),
            palette: "caramel".into(),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SplashColors {
    pub bg: u32,
    pub fg: u32,
    pub muted: u32,
    pub line: u32,
    pub accent: u32,
    pub accent_bright: u32,
}

impl SplashColors {
    /// 窗口底色（tauri::window::Color），同时用于主窗口 background_color。
    pub fn tauri_bg(&self) -> tauri::window::Color {
        let (r, g, b) = self.bg_rgb();
        tauri::window::Color(r, g, b, 255)
    }

    pub fn bg_rgb(&self) -> (u8, u8, u8) {
        (
            ((self.bg >> 16) & 0xff) as u8,
            ((self.bg >> 8) & 0xff) as u8,
            (self.bg & 0xff) as u8,
        )
    }

    /// GDI 的 COLORREF 是 0x00BBGGRR。
    pub fn bg_colorref(&self) -> u32 {
        let (r, g, b) = self.bg_rgb();
        (b as u32) << 16 | (g as u32) << 8 | r as u32
    }
}

impl UiPrefs {
    pub fn load() -> Self {
        let raw = std::fs::read_to_string(prefs_path()).ok();
        let Some(raw) = raw else {
            return Self::default();
        };
        let parsed: RawPrefs = serde_json::from_str(&raw).unwrap_or_default();
        Self {
            theme: valid_theme(parsed.theme.as_deref())
                .unwrap_or("dark")
                .into(),
            palette: valid_palette(parsed.palette.as_deref())
                .unwrap_or("caramel")
                .into(),
        }
    }

    pub fn resolved_theme(&self) -> ResolvedTheme {
        match self.theme.as_str() {
            "light" => ResolvedTheme::Light,
            "system" => {
                if system_uses_light() {
                    ResolvedTheme::Light
                } else {
                    ResolvedTheme::Dark
                }
            }
            _ => ResolvedTheme::Dark,
        }
    }

    pub fn palette(&self) -> Palette {
        match self.palette.as_str() {
            "mono" => Palette::Mono,
            "forest" => Palette::Forest,
            _ => Palette::Caramel,
        }
    }

    pub fn colors(&self) -> SplashColors {
        let theme = self.resolved_theme();
        let palette = self.palette();

        // 与 index.html 启动层的 :root / html.dark / data-palette 完全一致
        let (bg, fg, muted, line) = match theme {
            ResolvedTheme::Dark => (0xff0a0a0a, 0xfff2f2f2, 0xff949494, 0x17ffffff),
            ResolvedTheme::Light => (0xffffffff, 0xff111111, 0xff6b6b6b, 0x1c000000),
        };
        let (accent, accent_bright) = match (theme, palette) {
            (ResolvedTheme::Dark, Palette::Caramel) => (0xffec6238, 0xffec6238),
            (ResolvedTheme::Light, Palette::Caramel) => (0xffb5371a, 0xffc2401f),
            (ResolvedTheme::Dark, Palette::Mono) => (0xffe8e8e8, 0xffe8e8e8),
            (ResolvedTheme::Light, Palette::Mono) => (0xff1a1a1a, 0xff1a1a1a),
            (ResolvedTheme::Dark, Palette::Forest) => (0xff2f7d57, 0xff2f7d57),
            (ResolvedTheme::Light, Palette::Forest) => (0xff226f4a, 0xff226f4a),
        };

        SplashColors {
            bg,
            fg,
            muted,
            line,
            accent,
            accent_bright,
        }
    }
}

#[derive(Debug, Default, Deserialize, Serialize)]
struct RawPrefs {
    theme: Option<String>,
    palette: Option<String>,
}

fn prefs_path() -> PathBuf {
    crate::paths::data_root().join("ui-prefs.json")
}

fn valid_theme(value: Option<&str>) -> Option<&'static str> {
    match value {
        Some("dark") => Some("dark"),
        Some("light") => Some("light"),
        Some("system") => Some("system"),
        _ => None,
    }
}

fn valid_palette(value: Option<&str>) -> Option<&'static str> {
    match value {
        Some("caramel") => Some("caramel"),
        Some("mono") => Some("mono"),
        Some("forest") => Some("forest"),
        _ => None,
    }
}

/// 写入 ui-prefs（ThemeProvider 主题/配色变化时调用）。
pub fn save(theme: &str, palette: &str) -> Result<(), String> {
    let theme = valid_theme(Some(theme)).ok_or_else(|| format!("非法主题：{theme}"))?;
    let palette = valid_palette(Some(palette)).ok_or_else(|| format!("非法配色：{palette}"))?;

    let path = prefs_path();
    let payload = serde_json::json!({ "theme": theme, "palette": palette }).to_string();
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, payload).map_err(|error| format!("写入启动主题失败：{error}"))?;
    if let Err(first) = std::fs::rename(&tmp, &path) {
        // Windows 某些文件系统上目标已存在时 rename 会失败：删除后重试一次
        let _ = std::fs::remove_file(&path);
        std::fs::rename(&tmp, &path)
            .map_err(|error| format!("替换启动主题失败：{first} / {error}"))?;
    }
    Ok(())
}

/// 系统「应用使用浅色主题」：HKCU\...\Themes\Personalize\AppsUseLightTheme
fn system_uses_light() -> bool {
    #[cfg(windows)]
    {
        use windows::core::w;
        use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};

        let mut value: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
                w!("AppsUseLightTheme"),
                RRF_RT_REG_DWORD,
                None,
                Some(&mut value as *mut u32 as *mut std::ffi::c_void),
                Some(&mut size),
            )
        };
        if status.is_ok() {
            return value != 0;
        }
        false
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_dark_caramel() {
        let prefs = UiPrefs::default();
        assert_eq!(prefs.resolved_theme(), ResolvedTheme::Dark);
        assert_eq!(prefs.palette(), Palette::Caramel);
        assert_eq!(prefs.colors().bg, 0xff0a0a0a);
    }

    #[test]
    fn colors_follow_theme_and_palette() {
        let light = UiPrefs {
            theme: "light".into(),
            palette: "forest".into(),
        };
        assert_eq!(light.resolved_theme(), ResolvedTheme::Light);
        assert_eq!(light.palette(), Palette::Forest);
        assert_eq!(light.colors().bg, 0xffffffff);
        assert_eq!(light.colors().accent, 0xff226f4a);

        let mono = UiPrefs {
            theme: "dark".into(),
            palette: "mono".into(),
        };
        assert_eq!(mono.colors().accent, 0xffe8e8e8);
    }

    #[test]
    fn invalid_values_fall_back() {
        let parsed: RawPrefs =
            serde_json::from_str(r#"{"theme":"neon","palette":"rainbow"}"#).unwrap();
        assert_eq!(valid_theme(parsed.theme.as_deref()), None);
        assert_eq!(valid_palette(parsed.palette.as_deref()), None);
    }

    #[test]
    fn colorref_is_bgr() {
        let prefs = UiPrefs::default();
        assert_eq!(prefs.colors().bg_colorref(), 0x000a0a0a);
    }
}
