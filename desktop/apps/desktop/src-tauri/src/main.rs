// 防止 release 构建在 Windows 上弹出附加控制台
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    sanctum_desktop_lib::run()
}
