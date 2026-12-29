//! 电子表格解析（calamine）：xlsx / xls / ods → 具名 sheet 行数据。
//!
//! 单元格投影为字符串的口径：整数值浮点去 `.0`；日期时间经 ExcelDateTime 转
//! `yyyy-MM-dd`（零时刻）或 `yyyy-MM-dd HH:mm:ss`；错误/空 → 空串。
//! 行列规模在 `MAX_SHEET_ROWS × MAX_SHEET_COLS` 钳制并标注 truncated。

use std::path::Path;

use calamine::{
    open_workbook_auto, Data, Dimensions, ExcelDateTime, Range, Reader, Xls, Xlsx,
};

use super::{DocContent, DocMeta, MAX_SHEET_COLS, MAX_SHEET_ROWS, MAX_SHEETS, Sheet};
use crate::error::{AppError, AppResult};

/// 打开表格文件 → sheets（多 sheet 保序）。
/// xlsx/xls 手动按类型打开并读取合并区填充（A-23：calamine 只在合并区左上
/// 给值，纵向合并的分类列后续行为空、横向合并列错位）；ods 无合并区 API，
/// 走 open_workbook_auto 降级现状。
pub fn parse_spreadsheet(path: &Path) -> AppResult<DocContent> {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mut sheets: Vec<Sheet> = Vec::new();
    let mut truncated = false;
    match extension.as_str() {
        "xlsx" => {
            let file = std::fs::File::open(path)
                .map_err(|error| AppError::msg(format!("表格文件打开失败：{error}")))?;
            let mut workbook = Xlsx::new(file)
                .map_err(|error| AppError::msg(format!("表格文件打开失败：{error}")))?;
            for name in workbook.sheet_names().to_vec() {
                let Ok(range) = workbook.worksheet_range(&name) else {
                    continue;
                };
                let merges = workbook
                    .merge_cells_by_sheet_name(&name)
                    .unwrap_or_default();
                if let Some(sheet) = collect_sheet(&name, &range, Some(&merges), &mut truncated) {
                    sheets.push(sheet);
                }
            }
        }
        "xls" => {
            let file = std::fs::File::open(path)
                .map_err(|error| AppError::msg(format!("表格文件打开失败：{error}")))?;
            let mut workbook = Xls::new(file)
                .map_err(|error| AppError::msg(format!("表格文件打开失败：{error}")))?;
            for name in workbook.sheet_names().to_vec() {
                let Ok(range) = workbook.worksheet_range(&name) else {
                    continue;
                };
                let merges = workbook
                    .merge_cells_by_sheet_name(&name)
                    .unwrap_or_default();
                if let Some(sheet) = collect_sheet(&name, &range, Some(&merges), &mut truncated) {
                    sheets.push(sheet);
                }
            }
        }
        _ => {
            let mut workbook = open_workbook_auto(path)
                .map_err(|error| AppError::msg(format!("表格文件打开失败：{error}")))?;
            let names: Vec<String> = workbook.sheet_names().to_vec();
            for name in names.into_iter().take(MAX_SHEETS) {
                let Ok(range) = workbook.worksheet_range(&name) else {
                    continue;
                };
                if let Some(sheet) = collect_sheet(&name, &range, None, &mut truncated) {
                    sheets.push(sheet);
                }
            }
        }
    }
    Ok(DocContent {
        kind: "xlsx",
        blocks: Vec::new(),
        sheets,
        slides: Vec::new(),
        data_url: None,
        meta: DocMeta { pages: None, truncated },
    })
}

/// range → 字符串矩阵 + 合并区填充 + 规模钳制；空 sheet 返回 None
fn collect_sheet(
    name: &str,
    range: &Range<Data>,
    merges: Option<&[Dimensions]>,
    truncated: &mut bool,
) -> Option<Sheet> {
    let width = range.width();
    let height = range.height();
    let sheet_truncated = width > MAX_SHEET_COLS || height > MAX_SHEET_ROWS;
    *truncated |= sheet_truncated;
    let mut rows: Vec<Vec<String>> = range
        .rows()
        .take(MAX_SHEET_ROWS)
        .map(|row| row.iter().take(MAX_SHEET_COLS).map(cell_text).collect())
        .collect();
    if let Some(merges) = merges {
        fill_merged(&mut rows, merges);
    }
    if rows.is_empty() {
        return None;
    }
    Some(Sheet { name: name.to_string(), rows, truncated: sheet_truncated })
}

/// 合并区左上值填充区格全部单元（A-23）：纵向合并 → 分类列每行自包含；
/// 横向合并 → 修正列错位，且标题行呈现「全列同值」特征供投影识别。
/// 钳制范围外的区格自然跳过（get_mut 越界返回 None）；左上为空不填。纯函数。
pub(crate) fn fill_merged(rows: &mut [Vec<String>], merges: &[Dimensions]) {
    for region in merges {
        let (start_row, start_col) = region.start;
        let (end_row, end_col) = region.end;
        if start_row == end_row && start_col == end_col {
            continue;
        }
        let value = rows
            .get(start_row as usize)
            .and_then(|row| row.get(start_col as usize))
            .cloned()
            .unwrap_or_default();
        if value.trim().is_empty() {
            continue;
        }
        for row_index in start_row..=end_row {
            for col_index in start_col..=end_col {
                if let Some(cell) = rows
                    .get_mut(row_index as usize)
                    .and_then(|row| row.get_mut(col_index as usize))
                {
                    *cell = value.clone();
                }
            }
        }
    }
}

/// 单元格 → 展示字符串
pub(crate) fn cell_text(data: &Data) -> String {
    match data {
        Data::String(s) => s.clone(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => float_text(*f),
        Data::Bool(b) => (if *b { "TRUE" } else { "FALSE" }).to_string(),
        Data::DateTime(dt) => datetime_text(&dt.clone()),
        Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::Error(_) | Data::Empty => String::new(),
    }
}

fn float_text(f: f64) -> String {
    if !f.is_finite() {
        return String::new();
    }
    if f.fract() == 0.0 && f.abs() < 1e15 {
        return (f as i64).to_string();
    }
    // Rust Display 给最短可回环表示（3.5 → "3.5"，无 3.5000000000000004 噪声）
    format!("{f}")
}

fn datetime_text(dt: &ExcelDateTime) -> String {
    if let Some(naive) = dt.as_datetime() {
        let display = format!("{naive}");
        // 纯日期（时刻为零）只留 yyyy-MM-dd
        if display.ends_with(" 00:00:00") {
            return display.chars().take(10).collect();
        }
        return display;
    }
    float_text(dt.as_f64())
}

/// Markdown 投影：每 sheet 一节（# 名称 + 管道表）。
/// 表格投影走全格式共享的 rows_to_markdown_table（A-23：标题拆出、
/// 多级表头识别、分隔行置于表头块后——xlsx/docx/pptx 单一事实源）。
/// 摄入路径（ingest::extract_text Xlsx）为挂载图片 token 内联了同一投影；
/// 本函数保留为投影口径的参照与测试基线。
#[allow(dead_code)]
pub fn sheets_to_markdown(sheets: &[Sheet]) -> String {
    let mut out = String::new();
    for sheet in sheets {
        out.push_str(&format!("# {}\n\n", sheet.name));
        let table = super::rows_to_markdown_table(&sheet.rows);
        if table.is_empty() {
            continue;
        }
        out.push_str(table.trim_end());
        out.push_str("\n\n");
    }
    while out.ends_with("\n\n") {
        out.pop();
    }
    out
}

/// 提取 xlsx 内嵌文本框 / 形状文本（xl/drawings/drawingN.xml 的 `<a:t>`）。
/// Excel 模板常把「设计说明 / 填写说明」写在文本框里，calamine 只读单元格
/// 拿不到这些内容——摄入时补读 zip 内 drawing XML，否则这类文档切出来
/// 只有一张空表（语义丢失，检索查不到）。
pub fn xlsx_drawing_text(path: &Path) -> String {
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(_) => return String::new(),
    };
    let mut archive = match zip::ZipArchive::new(file) {
        Ok(archive) => archive,
        Err(_) => return String::new(),
    };
    let drawing_names: Vec<String> = archive
        .file_names()
        // zip2：fallible 迭代器，解码失败的条目名跳过
        .filter_map(Result::ok)
        .filter(|name| {
            name.starts_with("xl/drawings/") && name.ends_with(".xml") && !name.contains("_rels")
        })
        .map(|name| name.into_owned())
        .collect();
    let mut paragraphs: Vec<String> = Vec::new();
    for name in drawing_names {
        let mut text = String::new();
        if let Ok(mut entry) = archive.by_name(&name) {
            use std::io::Read;
            let _ = entry.read_to_string(&mut text);
        }
        // 每个 <a:p> 段落内多个 <a:t> 拼接；段间换行
        for paragraph in text.split("</a:p>") {
            let concatenated: String = paragraph
                .split("<a:t")
                .skip(1)
                .filter_map(|fragment| fragment.find('>').map(|end| &fragment[end + 1..]))
                .map(|rest| rest.split("</a:t>").next().unwrap_or(""))
                .collect();
            let trimmed = concatenated.trim();
            if !trimmed.is_empty() {
                paragraphs.push(trimmed.to_string());
            }
        }
    }
    if paragraphs.is_empty() {
        return String::new();
    }
    // 文本框里的连续条目合并为段落（原文的说明条目已按句号 / 序号分隔）
    format!("## 表单说明（文本框）\n\n{}", paragraphs.join("\n\n"))
}

/// 幻灯片投影（摄入用）：每页一节（# 第 N 页 + 标题 + 段落）
pub fn slides_to_markdown(content: &DocContent) -> String {
    let mut out = String::new();
    for (index, slide) in content.slides.iter().enumerate() {
        out.push_str(&format!("# 第 {} 页\n\n", index + 1));
        if !slide.title.is_empty() {
            out.push_str(&format!("{}\n\n", slide.title));
        }
        for paragraph in &slide.paragraphs {
            out.push_str(paragraph);
            out.push_str("\n\n");
        }
    }
    while out.ends_with("\n\n") {
        out.pop();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minimal_xlsx() -> Vec<(&'static str, &'static str)> {
        vec![
            (
                "[Content_Types].xml",
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
 <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
 <Default Extension="xml" ContentType="application/xml"/>
 <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
 <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
 <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>"#,
            ),
            (
                "_rels/.rels",
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
 <sheets><sheet name="库存" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
 <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>"#,
            ),
            (
                "xl/sharedStrings.xml",
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">
 <si><t>名称</t></si><si><t>方寸阁</t></si>
</sst>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
 <sheetData>
  <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c></row>
  <row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>3.5</v></c></row>
 </sheetData>
</worksheet>"#,
            ),
        ]
    }

    fn write_zip(name: &str, files: &[(&str, &str)]) -> std::path::PathBuf {
        use std::io::{Cursor, Write};
        use std::sync::atomic::{AtomicU32, Ordering};
        static SEQ: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "sanctum-sheet-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (entry, content) in files {
            writer.start_file(*entry, options).unwrap();
            writer.write_all(content.as_bytes()).unwrap();
        }
        std::fs::write(&path, writer.finish().unwrap().into_inner()).unwrap();
        path
    }

    #[test]
    fn xlsx_fixture_sheets_and_cells() {
        let path = write_zip("minimal.xlsx", &minimal_xlsx());
        let doc = parse_spreadsheet(&path).expect("最小 xlsx 应可解析");
        assert_eq!(doc.kind, "xlsx");
        assert_eq!(doc.sheets.len(), 1);
        let sheet = &doc.sheets[0];
        assert_eq!(sheet.name, "库存");
        assert_eq!(sheet.rows[0], vec!["名称".to_string(), "42".to_string()]);
        assert_eq!(sheet.rows[1], vec!["方寸阁".to_string(), "3.5".to_string()]);
        // markdown 投影（摄入路径）
        let md = sheets_to_markdown(&doc.sheets);
        assert!(md.starts_with("# 库存"));
        assert!(md.contains("| 名称 | 42 |"));
        assert!(md.contains("| 方寸阁 | 3.5 |"));
    }

    #[test]
    fn sheets_to_markdown_filters_empty_rows() {
        let sheets = vec![Sheet {
            name: "记录表单".into(),
            rows: vec![
                vec!["标题".into(), "".into()],
                vec!["".into(), "".into()],
                vec!["".into(), "".into()],
                vec!["密级：A".into(), "".into()],
            ],
            truncated: false,
        }];
        let md = sheets_to_markdown(&sheets);
        // 单一值行拆为粗体标题文本（A-23），不再输出成噪声管道表
        assert!(md.contains("**标题**"), "{md}");
        assert!(md.contains("**密级：A**"), "{md}");
        // 全空行不得输出（避免几十行 |  |  | 噪声淹没文本）
        let empty_rows = md.lines().filter(|l| l.trim() == "|  |  |").count();
        assert_eq!(empty_rows, 0, "{md}");
    }

    #[test]
    fn fill_merged_spreads_region_values() {
        use calamine::Dimensions;
        let mut rows = vec![
            vec!["订单跟踪表".to_string(), String::new(), String::new()],
            vec!["箱体".to_string(), "CB001".to_string(), "100kg".to_string()],
            vec![String::new(), "CB002".to_string(), "125kg".to_string()],
        ];
        fill_merged(
            &mut rows,
            &[
                Dimensions::new((0, 0), (0, 2)), // 横向合并标题
                Dimensions::new((1, 0), (2, 0)), // 纵向合并分类列
            ],
        );
        assert_eq!(
            rows[0],
            vec!["订单跟踪表".to_string(), "订单跟踪表".to_string(), "订单跟踪表".to_string()]
        );
        assert_eq!(rows[2][0], "箱体", "纵向合并分类列后续行应自包含");
    }

    #[test]
    fn fill_merged_skips_empty_and_out_of_range() {
        use calamine::Dimensions;
        let mut rows = vec![vec![String::new(), String::new()], vec!["x".to_string()]];
        fill_merged(
            &mut rows,
            &[
                Dimensions::new((0, 0), (1, 1)), // 左上为空 → 不填
                Dimensions::new((5, 5), (6, 6)), // 钳制范围外 → 跳过
            ],
        );
        assert_eq!(rows[0][0], "");
        assert_eq!(rows[0][1], "");
    }

    #[test]
    fn xlsx_drawing_text_extracts_textbox_content() {
        let drawing = r#"<?xml version="1.0"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
 <xdr:sp><xdr:txBody>
  <a:p><a:r><a:t>设计说明：</a:t></a:r></a:p>
  <a:p><a:r><a:t>总标题：黑体 20 号字</a:t></a:r></a:p>
  <a:p><a:r><a:t>填写说明：判定方式允许设置是/否</a:t></a:r></a:p>
 </xdr:txBody></xdr:sp>
</xdr:wsDr>"#;
        let files = vec![("xl/drawings/drawing1.xml", drawing)];
        let path = write_zip("drawing.xlsx", &files);
        let text = xlsx_drawing_text(&path);
        assert!(text.contains("设计说明"), "{text}");
        assert!(text.contains("总标题：黑体 20 号字"), "{text}");
        assert!(text.contains("填写说明"), "{text}");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn cell_text_projection() {
        assert_eq!(cell_text(&Data::String("甲".into())), "甲");
        assert_eq!(cell_text(&Data::Int(-7)), "-7");
        assert_eq!(cell_text(&Data::Float(42.0)), "42");
        assert_eq!(cell_text(&Data::Float(3.25)), "3.25");
        assert_eq!(cell_text(&Data::Bool(true)), "TRUE");
        assert_eq!(cell_text(&Data::Empty), "");
        assert_eq!(cell_text(&Data::Error(calamine::CellErrorType::Div0)), "");
        // 日期序列 45292 = 2024-01-01（1900 历）零时刻 → 纯日期
        use calamine::ExcelDateTimeType;
        let dt = ExcelDateTime::new(45292.0, ExcelDateTimeType::DateTime, false);
        assert_eq!(datetime_text(&dt), "2024-01-01");
    }
}
