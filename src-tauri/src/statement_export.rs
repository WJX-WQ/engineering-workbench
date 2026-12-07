//! In-memory, formula-free supplier statements in the Office Open XML format.
//! The caller owns the save dialog and filesystem publication.

use crate::paths::{DesktopError, Result};
use chrono::{Datelike, NaiveDate};
use serde_json::{Map, Value};
use std::io::{self, Cursor, Write};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const MAX_SAFE: i64 = 9_007_199_254_740_991;
const EXCEL_NUMERIC_CENTS: u64 = 999_999_999_999_999;
const PRECISION_NOTICE: &str = "；超出 Excel 精度的金额以文本保存，避免分值变化。";
const EXCEL_ROWS: usize = 1_048_576;
const HEADER_ROW: usize = 10;
const MAX_CELL_UNITS: usize = 32_767;
const XML_DECL: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>";

struct Statement<'a> {
    supplier_id: i64,
    name: &'a str,
    contact: &'a str,
    phone: &'a str,
    start: &'a str,
    end: &'a str,
    project: Option<i64>,
    project_name: Option<&'a str>,
    opening: i64,
    purchase: i64,
    payment: i64,
    refund: i64,
    closing: i64,
    note: &'a str,
    rows: Vec<Row<'a>>,
}

struct Row<'a> {
    id: String,
    event_type: &'a str,
    date: &'a str,
    project: &'a str,
    contract_number: &'a str,
    contract_name: &'a str,
    description: &'a str,
    purchase: i64,
    payment: i64,
    refund: i64,
    balance: i64,
    transaction_id: Option<i64>,
    contract_id: Option<i64>,
}

fn invalid(message: impl Into<String>) -> DesktopError {
    DesktopError::new(400, format!("对账单数据无效：{}", message.into()))
}

fn object<'a>(value: &'a Value, path: &str, fields: &[&str]) -> Result<&'a Map<String, Value>> {
    let object = value
        .as_object()
        .ok_or_else(|| invalid(format!("{path} 必须是对象")))?;
    if object.len() != fields.len() || fields.iter().any(|field| !object.contains_key(*field)) {
        return Err(invalid(format!("{path} 字段不符合对账单契约")));
    }
    Ok(object)
}

fn xml_character(ch: char) -> bool {
    matches!(ch, '\t' | '\n' | '\r' | '\u{20}'..='\u{d7ff}' | '\u{e000}'..='\u{fffd}' | '\u{10000}'..='\u{10ffff}')
}

fn check_text(text: &str, path: &str) -> Result<()> {
    let units: usize = text
        .chars()
        .filter(|ch| xml_character(*ch))
        .map(char::len_utf16)
        .sum();
    if units > MAX_CELL_UNITS {
        return Err(invalid(format!(
            "{path} 超过 Excel 单元格的 32767 字符限制"
        )));
    }
    Ok(())
}

fn text<'a>(object: &'a Map<String, Value>, field: &str, path: &str) -> Result<&'a str> {
    let value = object[field]
        .as_str()
        .ok_or_else(|| invalid(format!("{path}.{field} 必须是文本")))?;
    check_text(value, &format!("{path}.{field}"))?;
    Ok(value)
}

fn nonempty(text: &str, path: &str) -> Result<()> {
    if !text
        .chars()
        .any(|ch| xml_character(ch) && !ch.is_whitespace())
    {
        return Err(invalid(format!("{path} 不能为空")));
    }
    Ok(())
}

fn integer(value: &Value, path: &str) -> Result<i64> {
    let number = value
        .as_i64()
        .filter(|number| (-MAX_SAFE..=MAX_SAFE).contains(number))
        .ok_or_else(|| invalid(format!("{path} 必须是安全范围内的整数")))?;
    Ok(number)
}

fn identifier(value: &Value, path: &str, nullable: bool) -> Result<Option<i64>> {
    if nullable && value.is_null() {
        return Ok(None);
    }
    let number = integer(value, path)?;
    if number <= 0 {
        return Err(invalid(format!("{path} 必须是正整数")));
    }
    Ok(Some(number))
}

fn amount(object: &Map<String, Value>, field: &str, path: &str, signed: bool) -> Result<i64> {
    let number = integer(&object[field], &format!("{path}.{field}"))?;
    if !signed && number < 0 {
        return Err(invalid(format!("{path}.{field} 不能为负数")));
    }
    Ok(number)
}

fn date<'a>(object: &'a Map<String, Value>, field: &str, path: &str) -> Result<&'a str> {
    let value = text(object, field, path)?;
    let parsed = NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .map_err(|_| invalid(format!("{path}.{field} 必须是有效的 YYYY-MM-DD 日期")))?;
    if parsed.year() < 1 || value.len() != 10 || parsed.format("%Y-%m-%d").to_string() != value {
        return Err(invalid(format!(
            "{path}.{field} 必须是有效的 YYYY-MM-DD 日期"
        )));
    }
    Ok(value)
}

fn row_count(count: usize) -> Result<()> {
    if count > EXCEL_ROWS - HEADER_ROW {
        return Err(invalid("明细超过 Excel 工作表行数限制（最多 1048566 笔）"));
    }
    Ok(())
}

fn validate(value: &Value) -> Result<Statement<'_>> {
    let root = object(
        value,
        "statement",
        &["supplier", "filters", "summary", "rows", "scope_note"],
    )?;
    let supplier = object(
        &root["supplier"],
        "supplier",
        &["id", "name", "contact", "phone"],
    )?;
    let supplier_id = identifier(&supplier["id"], "supplier.id", false)?.unwrap();
    let name = text(supplier, "name", "supplier")?;
    nonempty(name, "supplier.name")?;
    let contact = text(supplier, "contact", "supplier")?;
    let phone = text(supplier, "phone", "supplier")?;
    let filters_value = &root["filters"];
    let filter_fields: &[&str] = if filters_value.get("project_name").is_some() {
        &["start_date", "end_date", "project_id", "project_name"]
    } else {
        &["start_date", "end_date", "project_id"]
    };
    let filters = object(filters_value, "filters", filter_fields)?;
    let project_name = if filters.contains_key("project_name") {
        let name = text(filters, "project_name", "filters")?;
        nonempty(name, "filters.project_name")?;
        Some(name)
    } else {
        None
    };
    let start = date(filters, "start_date", "filters")?;
    let end = date(filters, "end_date", "filters")?;
    if start > end {
        return Err(invalid("开始日期不能晚于结束日期"));
    }
    let project = identifier(&filters["project_id"], "filters.project_id", true)?;
    let summary = object(
        &root["summary"],
        "summary",
        &[
            "opening_balance",
            "purchase_total",
            "payment_total",
            "refund_total",
            "closing_balance",
        ],
    )?;
    let opening = amount(summary, "opening_balance", "summary", true)?;
    let purchase = amount(summary, "purchase_total", "summary", false)?;
    let payment = amount(summary, "payment_total", "summary", false)?;
    let refund = amount(summary, "refund_total", "summary", false)?;
    let closing = amount(summary, "closing_balance", "summary", true)?;
    if i128::from(opening) + i128::from(purchase) - i128::from(payment) + i128::from(refund)
        != i128::from(closing)
    {
        return Err(invalid("期初、本期发生额与期末余额不一致"));
    }
    let note = text(root, "scope_note", "statement")?;
    let input_rows = root["rows"]
        .as_array()
        .ok_or_else(|| invalid("rows 必须是数组"))?;
    row_count(input_rows.len())?;
    let mut rows = Vec::with_capacity(input_rows.len());
    let mut running = i128::from(opening);
    let (mut purchases, mut payments, mut refunds) = (0_i128, 0_i128, 0_i128);
    for (index, input) in input_rows.iter().enumerate() {
        let path = format!("rows[{}]", index);
        let item = object(
            input,
            &path,
            &[
                "id",
                "event_type",
                "date",
                "project_name",
                "contract_number",
                "contract_name",
                "description",
                "purchase_amount",
                "payment_amount",
                "refund_amount",
                "balance",
                "transaction_id",
                "contract_id",
            ],
        )?;
        let id = match &item["id"] {
            Value::String(value) => {
                check_text(value, &format!("{path}.id"))?;
                nonempty(value, &format!("{path}.id"))?;
                value.clone()
            }
            value => identifier(value, &format!("{path}.id"), false)?
                .unwrap()
                .to_string(),
        };
        let event_type = text(item, "event_type", &path)?;
        if !matches!(event_type, "purchase" | "payment" | "refund") {
            return Err(invalid(format!(
                "{path}.event_type 必须是 purchase、payment 或 refund"
            )));
        }
        let row_date = date(item, "date", &path)?;
        if row_date < start || row_date > end {
            return Err(invalid(format!("{path}.date 超出对账期间")));
        }
        let row = Row {
            id,
            event_type,
            date: row_date,
            project: text(item, "project_name", &path)?,
            contract_number: text(item, "contract_number", &path)?,
            contract_name: text(item, "contract_name", &path)?,
            description: text(item, "description", &path)?,
            purchase: amount(item, "purchase_amount", &path, false)?,
            payment: amount(item, "payment_amount", &path, false)?,
            refund: amount(item, "refund_amount", &path, false)?,
            balance: amount(item, "balance", &path, true)?,
            transaction_id: identifier(
                &item["transaction_id"],
                &format!("{path}.transaction_id"),
                true,
            )?,
            contract_id: identifier(&item["contract_id"], &format!("{path}.contract_id"), true)?,
        };
        if (event_type != "purchase" && row.purchase != 0)
            || (event_type != "payment" && row.payment != 0)
            || (event_type != "refund" && row.refund != 0)
        {
            return Err(invalid(format!("{path} 事件类型与金额列不一致")));
        }
        purchases += i128::from(row.purchase);
        payments += i128::from(row.payment);
        refunds += i128::from(row.refund);
        running += i128::from(row.purchase) - i128::from(row.payment) + i128::from(row.refund);
        if running != i128::from(row.balance) {
            return Err(invalid(format!("{path}.balance 与逐笔余额不一致")));
        }
        rows.push(row);
    }
    if purchases != i128::from(purchase)
        || payments != i128::from(payment)
        || refunds != i128::from(refund)
        || running != i128::from(closing)
    {
        return Err(invalid("明细发生额与汇总不一致"));
    }
    // Check composed metadata too: their prefixes also consume Excel's cell limit.
    for value in [
        format!("材料商：{name}（编号：{supplier_id}）"),
        format!("联系人：{contact}    电话：{phone}"),
        format!("口径说明：{note}{PRECISION_NOTICE}"),
        match project {
            Some(id) => format!(
                "项目范围：{}（编号：{id}）",
                project_name.unwrap_or("指定项目")
            ),
            None => "项目范围：全部项目".to_string(),
        },
    ] {
        check_text(&value, "抬头或口径说明")?;
    }
    Ok(Statement {
        supplier_id,
        name,
        contact,
        phone,
        start,
        end,
        project,
        project_name,
        opening,
        purchase,
        payment,
        refund,
        closing,
        note,
        rows,
    })
}

/// Format integer cents without any floating-point conversion, including negatives.
fn decimal(cents: i64) -> String {
    let magnitude = cents.unsigned_abs();
    format!(
        "{}{}.{:02}",
        if cents < 0 { "-" } else { "" },
        magnitude / 100,
        magnitude % 100
    )
}

fn escaped(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    for ch in text.chars().filter(|ch| xml_character(*ch)) {
        match ch {
            '&' => result.push_str("&amp;"),
            '<' => result.push_str("&lt;"),
            '>' => result.push_str("&gt;"),
            '"' => result.push_str("&quot;"),
            '\'' => result.push_str("&apos;"),
            '\r' => result.push_str("&#13;"),
            value => result.push(value),
        }
    }
    result
}

fn text_cell(writer: &mut impl Write, reference: &str, value: &str, style: u8) -> io::Result<()> {
    write!(writer, "<c r=\"{reference}\" s=\"{style}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t></is></c>", escaped(value))
}

fn money_cell(writer: &mut impl Write, reference: &str, value: i64, style: u8) -> io::Result<()> {
    if value.unsigned_abs() > EXCEL_NUMERIC_CENTS {
        return text_cell(writer, reference, &decimal(value), style);
    }
    write!(
        writer,
        "<c r=\"{reference}\" s=\"{style}\" t=\"n\"><v>{}</v></c>",
        decimal(value)
    )
}

fn sheet(writer: &mut impl Write, statement: &Statement<'_>) -> io::Result<()> {
    let last = (HEADER_ROW + statement.rows.len()).max(HEADER_ROW + 1);
    write!(writer, "{XML_DECL}<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetPr><pageSetUpPr fitToPage=\"1\"/></sheetPr><dimension ref=\"A1:N{last}\"/><sheetViews><sheetView workbookViewId=\"0\"><pane ySplit=\"10\" topLeftCell=\"A11\" activePane=\"bottomLeft\" state=\"frozen\"/><selection pane=\"bottomLeft\" activeCell=\"A11\" sqref=\"A11\"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight=\"24\"/><cols>")?;
    for (index, width) in [7, 13, 11, 20, 20, 25, 45, 18, 18, 18, 18, 18, 18, 24]
        .iter()
        .enumerate()
    {
        let column = index + 1;
        write!(
            writer,
            "<col min=\"{column}\" max=\"{column}\" width=\"{width}\" customWidth=\"1\"/>"
        )?;
    }
    write!(
        writer,
        "</cols><sheetData><row r=\"1\" ht=\"36\" customHeight=\"1\">"
    )?;
    text_cell(writer, "A1", "材料商对账单", 1)?;
    write!(writer, "</row><row r=\"2\">")?;
    text_cell(
        writer,
        "A2",
        &format!(
            "材料商：{}（编号：{}）",
            statement.name, statement.supplier_id
        ),
        2,
    )?;
    write!(writer, "</row><row r=\"3\">")?;
    text_cell(
        writer,
        "A3",
        &format!("联系人：{}    电话：{}", statement.contact, statement.phone),
        2,
    )?;
    let project = statement.project.map_or_else(
        || "全部项目".to_string(),
        |id| {
            format!(
                "{}（编号：{id}）",
                statement.project_name.unwrap_or("指定项目")
            )
        },
    );
    text_cell(writer, "H3", &format!("项目范围：{project}"), 2)?;
    write!(writer, "</row><row r=\"4\">")?;
    text_cell(
        writer,
        "A4",
        &format!(
            "对账期间：{} 至 {}（含起止日期）",
            statement.start, statement.end
        ),
        2,
    )?;
    write!(writer, "</row><row r=\"5\" ht=\"48\" customHeight=\"1\">")?;
    text_cell(
        writer,
        "A5",
        &format!("口径说明：{}{PRECISION_NOTICE}", statement.note),
        2,
    )?;
    write!(writer, "</row><row r=\"6\">")?;
    for (cell, label) in [
        ("A6", "期初欠款"),
        ("D6", "本期采购"),
        ("G6", "本期付款"),
        ("J6", "本期退款"),
        ("M6", "期末欠款"),
    ] {
        text_cell(writer, cell, label, 3)?;
    }
    write!(writer, "</row><row r=\"7\" ht=\"30\" customHeight=\"1\">")?;
    for (cell, value) in [
        ("A7", statement.opening),
        ("D7", statement.purchase),
        ("G7", statement.payment),
        ("J7", statement.refund),
        ("M7", statement.closing),
    ] {
        money_cell(writer, cell, value, 5)?;
    }
    write!(writer, "</row><row r=\"8\" ht=\"32\" customHeight=\"1\">")?;
    text_cell(writer, "A8", "金额单位：元（两位小数）；余额 = 期初 + 采购 − 付款 + 退款。采购按合同登记事件列示，付款和退款按实际流水列示。", 2)?;
    write!(writer, "</row><row r=\"9\" ht=\"8\" customHeight=\"1\"/><row r=\"10\" ht=\"30\" customHeight=\"1\">")?;
    let headers = [
        "序号",
        "日期",
        "事件类型",
        "项目",
        "合同编号",
        "合同名称",
        "摘要 / 说明",
        "采购（元）",
        "付款（元）",
        "退款（元）",
        "余额（元）",
        "流水 ID",
        "合同 ID",
        "事件 ID",
    ];
    for (index, label) in headers.iter().enumerate() {
        let column = char::from(b'A' + index as u8);
        text_cell(writer, &format!("{column}10"), label, 3)?;
    }
    write!(writer, "</row>")?;
    for (index, row) in statement.rows.iter().enumerate() {
        let number = HEADER_ROW + index + 1;
        write!(writer, "<row r=\"{number}\">")?;
        // Identifiers are text as well, preserving every digit and preventing formula injection.
        for (column, value) in [
            ('A', (index + 1).to_string()),
            ('B', row.date.to_string()),
            (
                'C',
                match row.event_type {
                    "purchase" => "采购",
                    "payment" => "付款",
                    _ => "退款",
                }
                .to_string(),
            ),
            ('D', row.project.to_string()),
            ('E', row.contract_number.to_string()),
            ('F', row.contract_name.to_string()),
            ('G', row.description.to_string()),
        ] {
            text_cell(writer, &format!("{column}{number}"), &value, 6)?;
        }
        for (column, value) in [
            ('H', row.purchase),
            ('I', row.payment),
            ('J', row.refund),
            ('K', row.balance),
        ] {
            money_cell(writer, &format!("{column}{number}"), value, 4)?;
        }
        for (column, value) in [
            (
                'L',
                row.transaction_id
                    .map(|id| id.to_string())
                    .unwrap_or_default(),
            ),
            (
                'M',
                row.contract_id.map(|id| id.to_string()).unwrap_or_default(),
            ),
            ('N', row.id.clone()),
        ] {
            text_cell(writer, &format!("{column}{number}"), &value, 6)?;
        }
        write!(writer, "</row>")?;
    }
    if statement.rows.is_empty() {
        write!(writer, "<row r=\"11\" ht=\"32\" customHeight=\"1\">")?;
        text_cell(
            writer,
            "A11",
            "本期间暂无采购、付款或退款事件；期初与期末余额见上方。",
            2,
        )?;
        write!(writer, "</row>")?;
    }
    let filter_last = HEADER_ROW + statement.rows.len();
    write!(
        writer,
        "</sheetData><autoFilter ref=\"A10:N{filter_last}\"/><mergeCells count=\"{}\">",
        if statement.rows.is_empty() { 18 } else { 17 }
    )?;
    for range in [
        "A1:N1", "A2:N2", "A3:G3", "H3:N3", "A4:N4", "A5:N5", "A6:C6", "D6:F6", "G6:I6", "J6:L6",
        "M6:N6", "A7:C7", "D7:F7", "G7:I7", "J7:L7", "M7:N7", "A8:N8",
    ] {
        write!(writer, "<mergeCell ref=\"{range}\"/>")?;
    }
    if statement.rows.is_empty() {
        write!(writer, "<mergeCell ref=\"A11:N11\"/>")?;
    }
    write!(writer, "</mergeCells><printOptions horizontalCentered=\"0\"/><pageMargins left=\"0.3\" right=\"0.3\" top=\"0.45\" bottom=\"0.45\" header=\"0.2\" footer=\"0.2\"/><pageSetup paperSize=\"9\" orientation=\"landscape\" fitToWidth=\"1\" fitToHeight=\"0\"/><headerFooter><oddFooter>&amp;C第 &amp;P 页 / 共 &amp;N 页</oddFooter></headerFooter></worksheet>")
}

const CONTENT_TYPES: &str = r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>"#;
const ROOT_RELS: &str = r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>"#;
const WORKBOOK: &str = r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets><sheet name="材料商对账单" sheetId="1" r:id="rId1"/></sheets></workbook>"#;
const WORKBOOK_RELS: &str = r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>"#;
const CORE: &str = r#"<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>材料商对账单</dc:title><dc:creator>工程工作台 Rust</dc:creator></cp:coreProperties>"#;
const APP: &str = r#"<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>工程工作台 Rust</Application><AppVersion>2.0</AppVersion></Properties>"#;
const STYLES: &str = r##"<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00;-#,##0.00;0.00"/></numFmts><fonts count="4"><font><sz val="10"/><color rgb="FF1F2937"/><name val="微软雅黑"/></font><font><b/><sz val="18"/><color rgb="FF1F2937"/><name val="微软雅黑"/></font><font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="微软雅黑"/></font><font><b/><sz val="12"/><color rgb="FF1F2937"/><name val="微软雅黑"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF334155"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"><color rgb="FFE2E8F0"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="7"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="164" fontId="3" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>"##;

/// Create a standard, self-contained `.xlsx` supplier statement.
///
/// All text is stored as inline strings (never formulas or hyperlinks). All monetary
/// values are validated safe-integer cents and written as fixed decimal yuan without
/// floating point. Amounts requiring over 15 significant decimal digits are inline
/// strings with the same right-aligned money style, preserving exact cents in Excel.
/// This function performs no filesystem, network, database or UI operations.
pub fn workbook(statement: &Value) -> Result<Vec<u8>> {
    let statement = validate(statement)?;
    let failure = |error: &dyn std::fmt::Display| {
        DesktopError::new(500, format!("生成材料商对账单失败：{error}"))
    };
    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for (name, xml) in [
        ("[Content_Types].xml", CONTENT_TYPES),
        ("_rels/.rels", ROOT_RELS),
        ("docProps/core.xml", CORE),
        ("docProps/app.xml", APP),
        ("xl/workbook.xml", WORKBOOK),
        ("xl/_rels/workbook.xml.rels", WORKBOOK_RELS),
        ("xl/styles.xml", STYLES),
    ] {
        archive
            .start_file(name, options)
            .map_err(|error| failure(&error))?;
        write!(archive, "{XML_DECL}{xml}").map_err(|error| failure(&error))?;
    }
    archive
        .start_file("xl/worksheets/sheet1.xml", options)
        .map_err(|error| failure(&error))?;
    sheet(&mut archive, &statement).map_err(|error| failure(&error))?;
    let output = archive.finish().map_err(|error| failure(&error))?;
    Ok(output.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{collections::BTreeSet, io::Read};
    use zip::ZipArchive;

    fn fixture() -> Value {
        json!({
            "supplier": {"id": 7, "name": "华南材料商", "contact": "张师傅", "phone": "13800000000"},
            "filters": {"start_date": "2026-01-01", "end_date": "2026-12-31", "project_id": null},
            "summary": {"opening_balance": 0, "purchase_total": 12345, "payment_total": 345, "refund_total": 50, "closing_balance": 12050},
            "rows": [
                {"id": "purchase:20", "event_type": "purchase", "date": "2026-01-02", "project_name": "中文工程😀", "contract_number": "CG-2026-01", "contract_name": "材料采购", "description": "合同采购登记", "purchase_amount": 12345, "payment_amount": 0, "refund_amount": 0, "balance": 12345, "transaction_id": null, "contract_id": 20},
                {"id": 21, "event_type": "payment", "date": "2026-01-03", "project_name": "中文工程😀", "contract_number": "CG-2026-01", "contract_name": "材料采购", "description": "支付材料款", "purchase_amount": 0, "payment_amount": 345, "refund_amount": 0, "balance": 12000, "transaction_id": 21, "contract_id": 20},
                {"id": "refund:22", "event_type": "refund", "date": "2026-01-04", "project_name": "中文工程😀", "contract_number": "CG-2026-01", "contract_name": "材料采购", "description": "退回材料款", "purchase_amount": 0, "payment_amount": 0, "refund_amount": 50, "balance": 12050, "transaction_id": 22, "contract_id": 20}
            ],
            "scope_note": "期初由起始日前事件计算；本期包含起止日期。\n退款单独列示。"
        })
    }

    fn empty() -> Value {
        let mut value = fixture();
        value["rows"] = json!([]);
        value["summary"] = json!({"opening_balance": 0, "purchase_total": 0, "payment_total": 0, "refund_total": 0, "closing_balance": 0});
        value
    }

    fn part(bytes: &[u8], name: &str) -> String {
        let mut archive = ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut result = String::new();
        archive
            .by_name(name)
            .unwrap()
            .read_to_string(&mut result)
            .unwrap();
        result
    }

    #[test]
    fn zip_has_required_opc_parts_and_internal_relationships() {
        let bytes = workbook(&fixture()).unwrap();
        assert!(bytes.starts_with(b"PK\x03\x04"));
        let mut archive = ZipArchive::new(Cursor::new(&bytes)).unwrap();
        let names: BTreeSet<_> = archive.file_names().map(str::to_owned).collect();
        let expected: BTreeSet<_> = [
            "[Content_Types].xml",
            "_rels/.rels",
            "docProps/core.xml",
            "docProps/app.xml",
            "xl/workbook.xml",
            "xl/_rels/workbook.xml.rels",
            "xl/styles.xml",
            "xl/worksheets/sheet1.xml",
        ]
        .map(str::to_owned)
        .into_iter()
        .collect();
        assert_eq!(names, expected);
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            assert_eq!(entry.compression(), CompressionMethod::Deflated);
            let mut xml = String::new();
            entry.read_to_string(&mut xml).unwrap();
            assert!(xml.starts_with(XML_DECL));
            assert!(!xml.contains("TargetMode=\"External\""));
            assert!(!xml.contains("<f>") && !xml.contains("<f "));
        }
        assert!(part(&bytes, "_rels/.rels").contains("Target=\"xl/workbook.xml\""));
        let relationships = part(&bytes, "xl/_rels/workbook.xml.rels");
        assert!(relationships.contains("Target=\"worksheets/sheet1.xml\""));
        assert!(relationships.contains("Target=\"styles.xml\""));
        let types = part(&bytes, "[Content_Types].xml");
        assert!(types.contains("spreadsheetml.sheet.main+xml"));
        assert!(types.contains("spreadsheetml.worksheet+xml"));
    }

    #[test]
    fn integer_cents_are_fixed_decimal_numbers_with_money_styles() {
        for (input, expected) in [
            (0, "0.00"),
            (1, "0.01"),
            (-1, "-0.01"),
            (100, "1.00"),
            (-101, "-1.01"),
            (10001, "100.01"),
            (MAX_SAFE, "90071992547409.91"),
            (-MAX_SAFE, "-90071992547409.91"),
        ] {
            assert_eq!(decimal(input), expected);
        }
        let bytes = workbook(&fixture()).unwrap();
        let xml = part(&bytes, "xl/worksheets/sheet1.xml");
        for expected in [
            "<c r=\"H11\" s=\"4\" t=\"n\"><v>123.45</v></c>",
            "<c r=\"I12\" s=\"4\" t=\"n\"><v>3.45</v></c>",
            "<c r=\"J13\" s=\"4\" t=\"n\"><v>0.50</v></c>",
            "<c r=\"M7\" s=\"5\" t=\"n\"><v>120.50</v></c>",
        ] {
            assert!(xml.contains(expected), "missing {expected}");
        }
        let styles = part(&bytes, "xl/styles.xml");
        assert!(styles.contains("numFmtId=\"164\""));
        assert!(styles.contains("horizontal=\"right\""));
        for boundary in [-MAX_SAFE, MAX_SAFE] {
            let mut value = empty();
            value["summary"]["opening_balance"] = json!(boundary);
            value["summary"]["closing_balance"] = json!(boundary);
            let xml = part(&workbook(&value).unwrap(), "xl/worksheets/sheet1.xml");
            assert!(xml.contains(&format!(
                "<c r=\"A7\" s=\"5\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t>",
                decimal(boundary)
            )));
            assert!(xml.contains("超出 Excel 精度的金额以文本保存"));
        }
    }

    #[test]
    fn excel_precision_boundary_and_project_scope_are_preserved() {
        for (cents, expected_type) in [
            (999_999_999_999_999_i64, "n"),
            (-999_999_999_999_999_i64, "n"),
            (1_000_000_000_000_000_i64, "inlineStr"),
            (-1_000_000_000_000_000_i64, "inlineStr"),
        ] {
            let mut output = Vec::new();
            money_cell(&mut output, "A1", cents, 4).unwrap();
            let xml = String::from_utf8(output).unwrap();
            assert!(xml.contains(&format!("t=\"{expected_type}\"")));
            assert!(xml.contains(&decimal(cents)));
        }
        let mut selected = fixture();
        selected["filters"]["project_id"] = json!(42);
        selected["filters"]["project_name"] = json!("实际项目<&😀");
        let xml = part(&workbook(&selected).unwrap(), "xl/worksheets/sheet1.xml");
        assert!(xml.contains("项目范围：实际项目&lt;&amp;😀（编号：42）"));
        selected["filters"]["project_id"] = Value::Null;
        assert!(
            part(&workbook(&selected).unwrap(), "xl/worksheets/sheet1.xml")
                .contains("项目范围：全部项目")
        );
        selected["filters"]["project_name"] = Value::Null;
        assert_eq!(workbook(&selected).unwrap_err().status, 400);
    }

    #[test]
    fn malicious_text_stays_inline_and_xml_controls_are_filtered() {
        let mut value = fixture();
        value["supplier"]["name"] =
            json!("=HYPERLINK(\"https://evil.invalid\",\"点击\")<&\u{0}\u{7}材料😀");
        value["supplier"]["contact"] = json!("+SUM(1,2)");
        value["supplier"]["phone"] = json!("-1+1");
        value["rows"][0]["project_name"] = json!("@DDE\n下一行\r\n末行");
        value["rows"][0]["description"] = json!("</t></is></c><f>CMD</f>\u{b}\u{fffe}安全😀");
        value["rows"][0]["id"] = json!("=1+1");
        let xml = part(&workbook(&value).unwrap(), "xl/worksheets/sheet1.xml");
        assert!(xml.contains(
            "=HYPERLINK(&quot;https://evil.invalid&quot;,&quot;点击&quot;)&lt;&amp;材料😀"
        ));
        assert!(xml.contains("@DDE\n下一行&#13;\n末行"));
        assert!(xml.contains("&lt;f&gt;CMD&lt;/f&gt;安全😀"));
        assert!(xml.contains("t=\"inlineStr\"><is><t xml:space=\"preserve\">=1+1</t>"));
        assert!(!xml.contains("<f>") && !xml.contains("<hyperlink"));
        assert!(!xml.chars().any(|ch| !xml_character(ch)));
    }

    #[test]
    fn empty_statement_has_summary_freeze_filter_and_message() {
        let xml = part(&workbook(&empty()).unwrap(), "xl/worksheets/sheet1.xml");
        assert!(xml.contains("dimension ref=\"A1:N11\""));
        assert!(xml.contains("ySplit=\"10\" topLeftCell=\"A11\""));
        assert!(xml.contains("<autoFilter ref=\"A10:N10\"/>"));
        assert!(xml.contains("mergeCell ref=\"A11:N11\""));
        assert!(xml.contains("本期间暂无采购、付款或退款事件"));
        assert!(xml.contains("项目范围：全部项目"));
    }

    #[test]
    fn rejects_bad_shapes_types_dates_amounts_and_inconsistent_totals() {
        let mut invalid_values = vec![Value::Null, json!({})];
        for (pointer, replacement) in [
            ("/supplier/id", json!(0)),
            ("/supplier/name", json!("\u{0} \n")),
            ("/supplier/contact", Value::Null),
            ("/filters/project_id", json!(1.5)),
            ("/filters/start_date", json!("2026-1-01")),
            ("/filters/start_date", json!("2027-01-01")),
            ("/filters/end_date", json!("2026-02-30")),
            ("/filters/start_date", json!("0000-01-01")),
            ("/summary/purchase_total", json!(1.0)),
            ("/summary/purchase_total", json!(-1)),
            ("/summary/closing_balance", json!(MAX_SAFE + 1)),
            ("/summary/closing_balance", json!(12051)),
            ("/rows", json!({})),
            ("/rows/0/event_type", json!("income")),
            ("/rows/0/date", json!("2025-12-31")),
            ("/rows/0/balance", json!(12344)),
            ("/rows/0/purchase_amount", json!(12346)),
            ("/rows/0/payment_amount", json!(1)),
            ("/rows/0/contract_id", json!(-1)),
            ("/rows/0/transaction_id", json!("21")),
            ("/rows/0/id", json!("")),
            ("/scope_note", json!("😀".repeat(16_384))),
        ] {
            let mut value = fixture();
            *value.pointer_mut(pointer).unwrap() = replacement;
            invalid_values.push(value);
        }
        let mut missing = fixture();
        missing["rows"][0]
            .as_object_mut()
            .unwrap()
            .remove("description");
        invalid_values.push(missing);
        let mut extra = fixture();
        extra["unexpected"] = json!(true);
        invalid_values.push(extra);
        let mut missing_rows = fixture();
        missing_rows["rows"] = json!([]);
        invalid_values.push(missing_rows);
        for value in invalid_values {
            let error = workbook(&value).unwrap_err();
            assert_eq!(error.status, 400, "unexpected error: {error:?}");
            assert!(error.error.starts_with("对账单数据无效："));
        }
    }

    #[test]
    fn excel_row_and_cell_limits_account_for_header_and_utf16() {
        assert!(row_count(EXCEL_ROWS - HEADER_ROW).is_ok());
        assert_eq!(
            row_count(EXCEL_ROWS - HEADER_ROW + 1).unwrap_err().status,
            400
        );
        assert_eq!(row_count(usize::MAX).unwrap_err().status, 400);
        assert!(check_text(&"a".repeat(MAX_CELL_UNITS), "test").is_ok());
        assert_eq!(
            check_text(&"a".repeat(MAX_CELL_UNITS + 1), "test")
                .unwrap_err()
                .status,
            400
        );
        assert_eq!(
            check_text(&"😀".repeat(16_384), "test").unwrap_err().status,
            400
        );
        let mut value = empty();
        value["supplier"]["name"] = json!("a".repeat(MAX_CELL_UNITS));
        assert_eq!(workbook(&value).unwrap_err().status, 400);
    }

    #[test]
    fn row_limit_is_checked_before_individual_row_validation() {
        let mut value = empty();
        value["rows"] = Value::Array(vec![Value::Null; EXCEL_ROWS - HEADER_ROW + 1]);
        let error = workbook(&value).unwrap_err();
        assert_eq!(error.status, 400);
        assert!(error.error.contains("行数限制"));
    }

    #[test]
    #[ignore = "writes only new fixtures beneath ignored test-results for independent openpyxl validation"]
    fn write_openpyxl_fixtures() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("test-results/rust-statement-xlsx");
        std::fs::create_dir_all(&root).unwrap();
        let directory = tempfile::Builder::new()
            .prefix("run-")
            .tempdir_in(&root)
            .unwrap()
            .keep();
        let mut malicious = fixture();
        malicious["supplier"]["name"] =
            json!("=HYPERLINK(\"https://evil.invalid\",\"点击\")<&\u{0}材料😀");
        malicious["supplier"]["contact"] = json!("+SUM(1,2)");
        malicious["supplier"]["phone"] = json!("-1+1");
        malicious["rows"][0]["project_name"] = json!("@DDE\n下一行\r\n末行");
        malicious["rows"][0]["description"] = json!("</t><f>CMD</f>\u{b}\u{fffe}安全😀");
        malicious["rows"][0]["id"] = json!("=1+1");
        let mut boundary = empty();
        boundary["summary"]["opening_balance"] = json!(-MAX_SAFE);
        boundary["summary"]["closing_balance"] = json!(-MAX_SAFE);
        let mut selected = fixture();
        selected["filters"]["project_id"] = json!(9007199254740991_i64);
        selected["filters"]["project_name"] = json!("指定工程<&😀");
        for (name, value) in [
            ("normal", fixture()),
            ("malicious", malicious),
            ("empty", empty()),
            ("boundary", boundary),
            ("selected", selected),
        ] {
            std::fs::write(
                directory.join(format!("{name}.xlsx")),
                workbook(&value).unwrap(),
            )
            .unwrap();
            std::fs::write(
                directory.join(format!("{name}.json")),
                serde_json::to_vec_pretty(&value).unwrap(),
            )
            .unwrap();
        }
        println!("STATEMENT_XLSX_FIXTURES={}", directory.display());
    }
}
