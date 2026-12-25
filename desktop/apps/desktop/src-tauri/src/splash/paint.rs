//! 原生启动窗的 GDI+ 绘制。
//!
//! 只负责「把某一帧画到窗口上」：阶段状态由 `timeline` 计算，窗口生命周期由
//! `mod.rs` 管理。绘制全部发生在主线程的 WM_PAINT 里；16ms 定时器只负责
//! 让窗口失效，不直接碰 DC。内存 DC + 32bpp DIB 做双缓冲，只重绘内容区。

use std::ffi::c_void;
use std::ptr::null_mut;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{COLORREF, HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, CreateSolidBrush, DeleteDC, DeleteObject,
    FillRect, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HBRUSH,
    HDC, HGDIOBJ, SRCCOPY,
};
use windows::Win32::Graphics::GdiPlus::*;
use windows::Win32::UI::HiDpi::GetDpiForWindow;

use super::theme::SplashColors;
use super::timeline::{self, Phase};

/// 内容逻辑尺寸：方印 64 + 14 + 字标 22 + 14 + 进度 2 + 14 + 状态 18 = 148
const CONTENT_W: f32 = 360.0;
const CONTENT_H: f32 = 156.0;
const MARK: f32 = 64.0;
const GAP: f32 = 14.0;
const WORD_LINE: f32 = 22.0;
const PROGRESS_H: f32 = 2.0;
const STATUS_LINE: f32 = 18.0;
const PROGRESS_W: f32 = 120.0;
const COLUMN_H: f32 = MARK + GAP + WORD_LINE + GAP + PROGRESS_H + GAP + STATUS_LINE;

pub struct PaintEngine {
    token: usize,
    colors: SplashColors,
    mem_dc: HDC,
    dib: HBITMAP,
    old_bitmap: HGDIOBJ,
    bits: *mut c_void,
    buf_w: i32,
    buf_h: i32,
    bg_brush: HBRUSH,
}

impl PaintEngine {
    pub fn new(colors: SplashColors) -> Option<Self> {
        let mut token = 0usize;
        let input = GdiplusStartupInput {
            GdiplusVersion: 1,
            DebugEventCallback: 0,
            SuppressBackgroundThread: false.into(),
            SuppressExternalCodecs: false.into(),
        };
        let status = unsafe { GdiplusStartup(&mut token, &input, null_mut()) };
        if status.0 != 0 {
            eprintln!("[splash] GDI+ 初始化失败：{}", status.0);
            return None;
        }

        let mem_dc = unsafe { CreateCompatibleDC(None) };
        if mem_dc.is_invalid() {
            unsafe { GdiplusShutdown(token) };
            return None;
        }
        let bg_brush = unsafe { CreateSolidBrush(COLORREF(colors.bg_colorref())) };
        if bg_brush.is_invalid() {
            unsafe {
                let _ = DeleteDC(mem_dc);
                GdiplusShutdown(token);
            }
            return None;
        }

        Some(Self {
            token,
            colors,
            mem_dc,
            dib: HBITMAP(std::ptr::null_mut()),
            old_bitmap: HGDIOBJ(std::ptr::null_mut()),
            bits: null_mut(),
            buf_w: 0,
            buf_h: 0,
            bg_brush,
        })
    }

    /// 返回内容区在窗口客户区内的矩形（物理像素），供 WM_PAINT 只失效这一块。
    pub fn content_rect(&self, hwnd: HWND) -> RECT {
        let scale = dpi_scale(hwnd);
        let width = (CONTENT_W * scale).ceil() as i32;
        let height = (CONTENT_H * scale).ceil() as i32;
        let mut client = RECT::default();
        unsafe {
            let _ = windows::Win32::UI::WindowsAndMessaging::GetClientRect(hwnd, &mut client);
        }
        let x = (client.right - client.left - width) / 2;
        let y = (client.bottom - client.top - height) / 2;
        RECT {
            left: x,
            top: y,
            right: x + width,
            bottom: y + height,
        }
    }

    pub fn fill_background(&self, hdc: HDC, rect: &RECT) {
        unsafe {
            FillRect(hdc, rect, self.bg_brush);
        }
    }

    /// 画一帧。`failed` 只影响状态文案；淡出由窗口 alpha 完成。
    pub fn draw(&mut self, hwnd: HWND, hdc: HDC, phase: Phase, failed: bool, reduced: bool) {
        let scale = dpi_scale(hwnd);
        let width = (CONTENT_W * scale).ceil() as i32;
        let height = (CONTENT_H * scale).ceil() as i32;
        if !self.ensure_buffer(width, height) {
            return;
        }

        let buffer = RECT {
            left: 0,
            top: 0,
            right: width,
            bottom: height,
        };
        unsafe {
            FillRect(self.mem_dc, &buffer, self.bg_brush);
        }

        let mut graphics: *mut GpGraphics = null_mut();
        if unsafe { GdipCreateFromHDC(self.mem_dc, &mut graphics) }.0 != 0 {
            return;
        }
        unsafe {
            GdipSetSmoothingMode(graphics, SmoothingModeAntiAlias);
            GdipSetTextRenderingHint(graphics, TextRenderingHintAntiAlias);
        }

        let visual = build_visual(phase, failed, reduced);
        self.draw_column(graphics, width as f32, height as f32, scale, &visual);

        unsafe {
            GdipDeleteGraphics(graphics);
        }

        let mut client = RECT::default();
        unsafe {
            let _ = windows::Win32::UI::WindowsAndMessaging::GetClientRect(hwnd, &mut client);
        }
        let x = (client.right - client.left - width) / 2;
        let y = (client.bottom - client.top - height) / 2;
        unsafe {
            let _ = BitBlt(hdc, x, y, width, height, Some(self.mem_dc), 0, 0, SRCCOPY);
        }
    }

    fn ensure_buffer(&mut self, width: i32, height: i32) -> bool {
        if width <= 0 || height <= 0 {
            return false;
        }
        if width == self.buf_w && height == self.buf_h && !self.dib.is_invalid() {
            return true;
        }

        unsafe {
            if !self.old_bitmap.is_invalid() {
                let _ = SelectObject(self.mem_dc, self.old_bitmap);
            }
            if !self.dib.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(self.dib.0));
            }
        }
        self.dib = HBITMAP(std::ptr::null_mut());
        self.old_bitmap = HGDIOBJ(std::ptr::null_mut());
        self.bits = null_mut();
        self.buf_w = 0;
        self.buf_h = 0;

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                // 负高度 = top-down，GDI+ 坐标与窗口一致
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut c_void = null_mut();
        let dib = match unsafe {
            CreateDIBSection(Some(self.mem_dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0)
        } {
            std::result::Result::Ok(dib) => dib,
            std::result::Result::Err(_) => return false,
        };
        let old = unsafe { SelectObject(self.mem_dc, HGDIOBJ(dib.0)) };
        if old.is_invalid() {
            unsafe {
                let _ = DeleteObject(HGDIOBJ(dib.0));
            }
            return false;
        }

        self.dib = dib;
        self.old_bitmap = old;
        self.bits = bits;
        self.buf_w = width;
        self.buf_h = height;
        true
    }

    fn draw_column(
        &self,
        g: *mut GpGraphics,
        content_w: f32,
        content_h: f32,
        scale: f32,
        visual: &Visual,
    ) {
        let cx = content_w / 2.0;
        let top = (content_h - COLUMN_H * scale) / 2.0;
        let mark_x = cx - (MARK * scale) / 2.0;
        let mark_y = top;

        draw_mark(g, self.colors, mark_x, mark_y, scale, visual);

        let word_y = mark_y + (MARK + GAP) * scale;
        draw_text(
            g,
            "方寸阁",
            15.0 * scale,
            with_alpha(self.colors.fg, visual.word),
            RectF {
                X: cx - 160.0 * scale,
                Y: word_y + (1.0 - visual.word) * 4.0 * scale,
                Width: 320.0 * scale,
                Height: WORD_LINE * scale,
            },
        );

        let progress_y = word_y + (WORD_LINE + GAP) * scale;
        draw_progress(
            g,
            self.colors,
            cx,
            progress_y,
            scale,
            visual.meta,
            visual.sweep,
            visual.fill,
        );

        let status_y = progress_y + (PROGRESS_H + GAP) * scale;
        draw_text(
            g,
            visual.status,
            12.0 * scale,
            with_alpha(self.colors.muted, visual.meta * visual.status_alpha),
            RectF {
                X: cx - (CONTENT_W * scale) / 2.0 + 6.0 * scale,
                Y: status_y,
                Width: (CONTENT_W - 12.0) * scale,
                Height: STATUS_LINE * scale,
            },
        );
    }
}

impl Drop for PaintEngine {
    fn drop(&mut self) {
        unsafe {
            if !self.old_bitmap.is_invalid() {
                let _ = SelectObject(self.mem_dc, self.old_bitmap);
            }
            if !self.dib.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(self.dib.0));
            }
            if !self.bg_brush.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(self.bg_brush.0));
            }
            if !self.mem_dc.is_invalid() {
                let _ = DeleteDC(self.mem_dc);
            }
            GdiplusShutdown(self.token);
        }
    }
}

struct Visual {
    mark_alpha: f32,
    seal: f32,
    spark: f32,
    spark_scale: f32,
    word: f32,
    meta: f32,
    breathe: f32,
    settle: f32,
    sweep: Option<f32>,
    fill: Option<f32>,
    status: &'static str,
    status_alpha: f32,
}

fn build_visual(phase: Phase, failed: bool, reduced: bool) -> Visual {
    let mut visual = Visual {
        mark_alpha: 1.0,
        seal: 1.0,
        spark: 1.0,
        spark_scale: 1.0,
        word: 1.0,
        meta: 1.0,
        breathe: 1.0,
        settle: 1.0,
        sweep: None,
        fill: None,
        status: "正在装载工作台…",
        status_alpha: 1.0,
    };

    match phase {
        Phase::Stage1 {
            elapsed_ms: elapsed,
        } => {
            if reduced {
                return visual;
            }
            let t = elapsed as f32;
            visual.mark_alpha = ease_out_cubic(clamp01(t / 220.0));
            visual.seal = clamp01((t - 120.0) / 700.0);
            let spark = clamp01((t - 380.0) / 420.0);
            visual.spark = spark;
            visual.spark_scale = 0.6 + 0.4 * ease_out_back(spark);
            visual.word = ease_out_cubic(clamp01((t - 520.0) / 300.0));
            visual.meta = clamp01((t - 700.0) / 300.0);
            visual.sweep = Some((t % 1200.0) / 1200.0);
        }
        Phase::Idle {
            elapsed_ms: elapsed,
        } => {
            visual.status = timeline::status(elapsed);
            visual.sweep = if reduced {
                None
            } else {
                Some((elapsed as f32 % 1200.0) / 1200.0)
            };
            if reduced {
                return visual;
            }
            visual.breathe = breathe(elapsed);
        }
        Phase::Stage2 { progress } => {
            let p = if reduced {
                1.0
            } else {
                ease_out_cubic(clamp01(progress))
            };
            visual.fill = Some(p);
            visual.settle = if reduced {
                1.0
            } else {
                1.0 + 0.05 * (std::f32::consts::PI * clamp01(progress)).sin()
            };
            visual.status = "装载完成，正在进入…";
        }
        Phase::Hold => {
            visual.fill = Some(1.0);
            visual.status = "装载完成，正在进入…";
        }
        Phase::Fading { .. } => {
            visual.fill = Some(1.0);
            visual.status = if failed {
                "启动失败，正在退出…"
            } else {
                "装载完成，正在进入…"
            };
        }
        Phase::Finished => {
            visual.fill = Some(1.0);
            visual.status = "装载完成，正在进入…";
        }
    }
    visual
}

fn draw_mark(
    g: *mut GpGraphics,
    colors: SplashColors,
    mark_x: f32,
    mark_y: f32,
    scale: f32,
    visual: &Visual,
) {
    let alpha = visual.mark_alpha * visual.breathe;
    if alpha <= 0.0 {
        return;
    }
    let size = MARK * scale;
    let unit = size / 24.0;
    let cx = mark_x + size / 2.0;
    let cy = mark_y + size / 2.0;

    // 收束段方印以中心为原点轻脉冲
    let use_settle = (visual.settle - 1.0).abs() > f32::EPSILON;
    if use_settle {
        let mut matrix: *mut Matrix = null_mut();
        if unsafe { GdipCreateMatrix(&mut matrix) }.0 == 0 {
            unsafe {
                GdipTranslateMatrix(matrix, cx, cy, MatrixOrderAppend);
                GdipScaleMatrix(matrix, visual.settle, visual.settle, MatrixOrderAppend);
                GdipTranslateMatrix(matrix, -cx, -cy, MatrixOrderAppend);
                GdipSetWorldTransform(g, matrix);
            }
            draw_seal(g, colors, mark_x, mark_y, unit, alpha, visual.seal);
            draw_spark(
                g,
                colors,
                mark_x,
                mark_y,
                unit,
                alpha,
                visual.spark,
                visual.spark_scale,
            );
            unsafe {
                GdipResetWorldTransform(g);
                GdipDeleteMatrix(matrix);
            }
            return;
        }
    }

    draw_seal(g, colors, mark_x, mark_y, unit, alpha, visual.seal);
    draw_spark(
        g,
        colors,
        mark_x,
        mark_y,
        unit,
        alpha,
        visual.spark,
        visual.spark_scale,
    );
}

fn draw_seal(
    g: *mut GpGraphics,
    colors: SplashColors,
    mark_x: f32,
    mark_y: f32,
    unit: f32,
    alpha: f32,
    progress: f32,
) {
    if progress <= 0.0 {
        return;
    }
    let x = mark_x + 3.8 * unit;
    let y = mark_y + 3.8 * unit;
    let w = 16.4 * unit;
    let h = 16.4 * unit;
    let r = 4.2 * unit;

    let mut path: *mut GpPath = null_mut();
    if unsafe { GdipCreatePath(FillModeAlternate, &mut path) }.0 != 0 {
        return;
    }
    add_rounded_rect_part(path, x, y, w, h, r, clamp01(progress));

    let mut pen: *mut GpPen = null_mut();
    if unsafe {
        GdipCreatePen1(
            with_alpha(colors.accent, alpha),
            1.7 * unit,
            UnitPixel,
            &mut pen,
        )
    }
    .0 == 0
    {
        unsafe {
            GdipSetPenLineJoin(pen, LineJoinRound);
            GdipDrawPath(g, pen, path);
            GdipDeletePen(pen);
        }
    }
    unsafe {
        GdipDeletePath(path);
    }
}

fn draw_spark(
    g: *mut GpGraphics,
    colors: SplashColors,
    mark_x: f32,
    mark_y: f32,
    unit: f32,
    alpha: f32,
    progress: f32,
    spark_scale: f32,
) {
    if progress <= 0.0 {
        return;
    }
    let size = 24.0 * unit;
    let cx = mark_x + size / 2.0;
    let cy = mark_y + size / 2.0;
    let map = |x: f32, y: f32| {
        (
            cx + (x - 12.0) * unit * spark_scale,
            cy + (y - 12.0) * unit * spark_scale,
        )
    };

    let mut path: *mut GpPath = null_mut();
    if unsafe { GdipCreatePath(FillModeAlternate, &mut path) }.0 != 0 {
        return;
    }
    let (x1, y1) = map(12.0, 7.0);
    let (c1x, c1y) = map(12.3, 10.0);
    let (c2x, c2y) = map(13.8, 11.5);
    let (x2, y2) = map(17.0, 12.0);
    let (c3x, c3y) = map(13.8, 12.5);
    let (c4x, c4y) = map(12.3, 14.0);
    let (x3, y3) = map(12.0, 17.0);
    let (c5x, c5y) = map(11.7, 14.0);
    let (c6x, c6y) = map(10.2, 12.5);
    let (x4, y4) = map(7.0, 12.0);
    let (c7x, c7y) = map(10.2, 11.5);
    let (c8x, c8y) = map(11.7, 10.0);
    unsafe {
        GdipAddPathBezier(path, x1, y1, c1x, c1y, c2x, c2y, x2, y2);
        GdipAddPathBezier(path, x2, y2, c3x, c3y, c4x, c4y, x3, y3);
        GdipAddPathBezier(path, x3, y3, c5x, c5y, c6x, c6y, x4, y4);
        GdipAddPathBezier(path, x4, y4, c7x, c7y, c8x, c8y, x1, y1);
        let _ = GdipClosePathFigure(path);
    }

    let mut brush: *mut GpSolidFill = null_mut();
    if unsafe { GdipCreateSolidFill(with_alpha(colors.accent, alpha * progress), &mut brush) }.0
        == 0
    {
        unsafe {
            GdipFillPath(g, brush as *mut GpBrush, path);
            GdipDeleteBrush(brush as *mut GpBrush);
        }
    }
    unsafe {
        GdipDeletePath(path);
    }
}

/// 圆角矩形「按周长比例」绘制部分描边，对应 CSS 的 stroke-dashoffset 动画。
fn add_rounded_rect_part(path: *mut GpPath, x: f32, y: f32, w: f32, h: f32, r: f32, progress: f32) {
    let arc_len = std::f32::consts::FRAC_PI_2 * r;
    #[derive(Clone, Copy)]
    enum Seg {
        Line {
            x1: f32,
            y1: f32,
            x2: f32,
            y2: f32,
            len: f32,
        },
        Arc {
            x: f32,
            y: f32,
            w: f32,
            h: f32,
            start: f32,
            sweep: f32,
            len: f32,
        },
    }
    impl Seg {
        fn len(&self) -> f32 {
            match self {
                Seg::Line { len, .. } | Seg::Arc { len, .. } => *len,
            }
        }
    }
    let segments = [
        // 从左上圆角结束点开始，顺时针一圈
        Seg::Line {
            x1: x + r,
            y1: y,
            x2: x + w - r,
            y2: y,
            len: w - 2.0 * r,
        },
        Seg::Arc {
            x: x + w - 2.0 * r,
            y,
            w: 2.0 * r,
            h: 2.0 * r,
            start: -90.0,
            sweep: 90.0,
            len: arc_len,
        },
        Seg::Line {
            x1: x + w,
            y1: y + r,
            x2: x + w,
            y2: y + h - r,
            len: h - 2.0 * r,
        },
        Seg::Arc {
            x: x + w - 2.0 * r,
            y: y + h - 2.0 * r,
            w: 2.0 * r,
            h: 2.0 * r,
            start: 0.0,
            sweep: 90.0,
            len: arc_len,
        },
        Seg::Line {
            x1: x + w - r,
            y1: y + h,
            x2: x + r,
            y2: y + h,
            len: w - 2.0 * r,
        },
        Seg::Arc {
            x,
            y: y + h - 2.0 * r,
            w: 2.0 * r,
            h: 2.0 * r,
            start: 90.0,
            sweep: 90.0,
            len: arc_len,
        },
        Seg::Line {
            x1: x,
            y1: y + h - r,
            x2: x,
            y2: y + r,
            len: h - 2.0 * r,
        },
        Seg::Arc {
            x,
            y,
            w: 2.0 * r,
            h: 2.0 * r,
            start: 180.0,
            sweep: 90.0,
            len: arc_len,
        },
    ];

    let total: f32 = segments.iter().map(|seg| seg.len()).sum();
    let mut remaining = total * progress;

    for seg in segments {
        if remaining <= 0.0 {
            break;
        }
        match seg {
            Seg::Line {
                x1,
                y1,
                x2,
                y2,
                len,
            } => {
                let take = remaining.min(len);
                let t = if len > 0.0 { take / len } else { 0.0 };
                let ex = x1 + (x2 - x1) * t;
                let ey = y1 + (y2 - y1) * t;
                unsafe {
                    GdipAddPathLine(path, x1, y1, ex, ey);
                }
                remaining -= take;
            }
            Seg::Arc {
                x,
                y,
                w,
                h,
                start,
                sweep,
                len,
            } => {
                let take = remaining.min(len);
                let part = if len > 0.0 { take / len } else { 0.0 };
                unsafe {
                    GdipAddPathArc(path, x, y, w, h, start, sweep * part);
                }
                remaining -= take;
            }
        }
    }
}

fn draw_progress(
    g: *mut GpGraphics,
    colors: SplashColors,
    cx: f32,
    y: f32,
    scale: f32,
    alpha: f32,
    sweep: Option<f32>,
    fill: Option<f32>,
) {
    if alpha <= 0.0 {
        return;
    }
    let track_w = PROGRESS_W * scale;
    let track_h = PROGRESS_H * scale;
    let x = cx - track_w / 2.0;

    // 轨道
    fill_rect(g, with_alpha(colors.line, alpha), x, y, track_w, track_h);

    if let Some(fill) = fill {
        if fill <= 0.0 {
            return;
        }
        unsafe {
            GdipSetClipRect(g, x, y, track_w, track_h, CombineModeReplace);
        }
        fill_gradient(
            g,
            x,
            y,
            track_w * clamp01(fill),
            track_h,
            with_alpha(colors.accent, alpha),
            with_alpha(colors.accent_bright, alpha),
        );
        unsafe {
            GdipResetClip(g);
        }
        return;
    }

    if let Some(sweep) = sweep {
        let span_w = track_w * 0.4;
        let span_x = x - span_w + (track_w + span_w) * clamp01(sweep);
        unsafe {
            GdipSetClipRect(g, x, y, track_w, track_h, CombineModeReplace);
        }
        fill_gradient(
            g,
            span_x,
            y,
            span_w,
            track_h,
            with_alpha(colors.accent, 0.0),
            with_alpha(colors.accent_bright, alpha),
        );
        unsafe {
            GdipResetClip(g);
        }
    }
}

fn fill_rect(g: *mut GpGraphics, color: u32, x: f32, y: f32, w: f32, h: f32) {
    if w <= 0.0 || h <= 0.0 {
        return;
    }
    let mut brush: *mut GpSolidFill = null_mut();
    if unsafe { GdipCreateSolidFill(color, &mut brush) }.0 == 0 {
        unsafe {
            GdipFillRectangle(g, brush as *mut GpBrush, x, y, w, h);
            GdipDeleteBrush(brush as *mut GpBrush);
        }
    }
}

fn fill_gradient(g: *mut GpGraphics, x: f32, y: f32, w: f32, h: f32, from: u32, to: u32) {
    if w <= 0.0 || h <= 0.0 {
        return;
    }
    let p1 = PointF { X: x, Y: y };
    let p2 = PointF { X: x + w, Y: y };
    let mut gradient: *mut GpLineGradient = null_mut();
    if unsafe { GdipCreateLineBrush(&p1, &p2, from, to, WrapModeTile, &mut gradient) }.0 == 0 {
        unsafe {
            GdipFillRectangle(g, gradient as *mut GpBrush, x, y, w, h);
            GdipDeleteBrush(gradient as *mut GpBrush);
        }
    }
}

fn draw_text(g: *mut GpGraphics, text: &str, size: f32, color: u32, rect: RectF) {
    let Some(font) = create_font(size) else {
        return;
    };
    let mut format: *mut GpStringFormat = null_mut();
    if unsafe { GdipCreateStringFormat(0, 0, &mut format) }.0 != 0 {
        unsafe {
            GdipDeleteFont(font);
        }
        return;
    }
    unsafe {
        GdipSetStringFormatAlign(format, StringAlignmentCenter);
        GdipSetStringFormatLineAlign(format, StringAlignmentCenter);
    }

    let mut brush: *mut GpSolidFill = null_mut();
    if unsafe { GdipCreateSolidFill(color, &mut brush) }.0 == 0 {
        let wide: Vec<u16> = text.encode_utf16().collect();
        unsafe {
            let _ = GdipDrawString(
                g,
                PCWSTR(wide.as_ptr()),
                wide.len() as i32,
                font,
                &rect,
                format,
                brush as *mut GpBrush,
            );
            GdipDeleteBrush(brush as *mut GpBrush);
        }
    }
    unsafe {
        GdipDeleteStringFormat(format);
        GdipDeleteFont(font);
    }
}

fn create_font(size: f32) -> Option<*mut GpFont> {
    for name in ["Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI"] {
        let mut wide: Vec<u16> = name.encode_utf16().collect();
        wide.push(0);
        let mut family: *mut GpFontFamily = null_mut();
        if unsafe { GdipCreateFontFamilyFromName(PCWSTR(wide.as_ptr()), null_mut(), &mut family) }.0
            != 0
        {
            continue;
        }
        let mut font: *mut GpFont = null_mut();
        let status = unsafe {
            GdipCreateFont(
                family,
                size.max(8.0),
                FontStyleRegular.0,
                UnitPixel,
                &mut font,
            )
        };
        unsafe {
            GdipDeleteFontFamily(family);
        }
        if status.0 == 0 {
            return Some(font);
        }
    }
    None
}

fn dpi_scale(hwnd: HWND) -> f32 {
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    if dpi == 0 {
        1.0
    } else {
        dpi as f32 / 96.0
    }
}

fn breathe(elapsed_ms: u64) -> f32 {
    if elapsed_ms < 1_400 {
        return 1.0;
    }
    let phase = (elapsed_ms - 1_400) as f32 / 1_800.0;
    0.91 + 0.09 * (std::f32::consts::TAU * phase).cos()
}

/// 叠乘动态 alpha，而不是覆盖颜色自带的 alpha：进度轨道 `line` 本身就是
/// 9% / 11% 白，直接替换成 255 会让轨道变成一整条纯白（空闲扫光也看不见）。
fn with_alpha(color: u32, alpha: f32) -> u32 {
    let base = ((color >> 24) & 0xff) as f32 / 255.0;
    let a = (clamp01(alpha) * base * 255.0).round() as u32;
    (a << 24) | (color & 0x00ff_ffff)
}

fn clamp01(value: f32) -> f32 {
    value.clamp(0.0, 1.0)
}

fn ease_out_cubic(p: f32) -> f32 {
    1.0 - (1.0 - p).powi(3)
}

fn ease_out_back(p: f32) -> f32 {
    let c1 = 1.70158_f32;
    let c3 = c1 + 1.0;
    1.0 + c3 * (p - 1.0).powi(3) + c1 * (p - 1.0).powi(2)
}

#[cfg(test)]
mod tests {
    use super::with_alpha;

    #[test]
    fn with_alpha_multiplies_baked_alpha() {
        // 进度轨道是 9% 白：动态 alpha=1 时仍应是 9%，不能被替换成不透明
        assert_eq!(with_alpha(0x17ff_ffff, 1.0) >> 24, 0x17);
        assert_eq!(with_alpha(0x17ff_ffff, 0.5) >> 24, 12);
        // 不透明颜色只受动态 alpha 影响
        assert_eq!(with_alpha(0xffe8_e8e8, 1.0) >> 24, 0xff);
        assert_eq!(with_alpha(0xffe8_e8e8, 0.0) >> 24, 0x00);
    }
}
