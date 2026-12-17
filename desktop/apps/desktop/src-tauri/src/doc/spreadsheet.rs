//! 电子表格解析（calamine）：xlsx / xls / ods → 具名 sheet 行数据。
//!
//! 单元格投影为字符串的口径：整数值浮点去 `.0`；日期时间经 ExcelDateTime 转
//! `yyyy-MM-dd`（零时刻）或 `yyyy-MM-dd HH:mm:ss`；错误/空 → 空串。
//! 行列规模在 `MAX_SHEET_ROWS × MAX_SHEET_COLS` 钳制并标注 truncated。

use std::path::Path;

use calamine::{open_workbook_auto, Data, ExcelDateTime, Reader};

use super::{DocContent, DocMeta, MAX_SHEET_COLS, MAX_SHEET_ROWS, MAX_SHEETS, Sheet};
use crate::error::{AppError, AppResult};

/// 打开表格文件 → sheets（多 sheet 保序）
pub fn parse_spreadsheet(path: &Path) -> AppResult<DocContent> {
    let mut workbook = open_workbook_auto(path)
        .map_err(|error| AppError::msg(format!("表格文件打开失败：{error}")))?;
    let names: Vec<String> = workbook.sheet_names().to_vec();

    let mut sheets: Vec<Sheet> = Vec::new();
    let mut truncated = false;
    for name in names.into_iter().take(MAX_SHEETS) {
        let Ok(range) = workbook.worksheet_range(&name) else {
            continue;
        };
        let width = range.width();
        let height = range.height();
        let sheet_truncated = width > MAX_SHEET_COLS || height > MAX_SHEET_ROWS;
        truncated |= sheet_truncated;
        let rows: Vec<Vec<String>> = range
            .rows()
            .take(MAX_SHEET_ROWS)
            .map(|row| row.iter().take(MAX_SHEET_COLS).map(cell_text).collect())
            .collect();
        if rows.is_empty() {
            continue;
        }
        sheets.push(Sheet { name, rows, truncated: sheet_truncated });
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

/// Markdown 投影（摄入用）：每 sheet 一节（# 名称 + 管道表）。
/// 全空行（整行单元格都是空串）过滤——xlsx 模板常有几十行空单元格，
/// 输出 `|  |  |  |` 会把语义文本淹没在噪声里
pub fn sheets_to_markdown(sheets: &[Sheet]) -> String {
    let mut out = String::new();
    for sheet in sheets {
        out.push_str(&format!("# {}\n\n", sheet.name));
        let non_empty_rows: Vec<&Vec<String>> = sheet
            .rows
            .iter()
            .filter(|row| row.iter().any(|cell| !cell.trim().is_empty()))
            .collect();
        let mut rows = non_empty_rows.into_iter();
        if let Some(header) = rows.next() {
            out.push_str(&format!("| {} |\n", header.join(" | ")));
            out.push_str(&format!(
                "| {} |\n",
                (0..header.len()).map(|_| "---").collect::<Vec<_>>().join(" | ")
            ));
            for row in rows {
                out.push_str(&format!("| {} |\n", row.join(" | ")));
            }
            out.push('\n');
        }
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
        assert!(md.contains("| 标题 |  |"), "{md}");
        assert!(md.contains("| 密级：A |  |"), "{md}");
        // 全空行不得输出（避免几十行 |  |  | 噪声淹没文本）
        let empty_rows = md.lines().filter(|l| l.trim() == "|  |  |").count();
        assert_eq!(empty_rows, 0, "{md}");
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
