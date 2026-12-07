use crate::{
    dates::{real_date, real_month},
    CoreError,
};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

pub const MAX_AMOUNT: i64 = 9_000_000_000_000;
pub const MAX_SAFE: i64 = 9_007_199_254_740_991;
pub(crate) type Object = Map<String, Value>;
pub(crate) type Query = BTreeMap<String, Value>;
const CONTRACT_TYPES: &[&str] = &["construction", "procurement", "subcontract", "lease"];
const CATEGORIES: &[&str] = &["工程款", "材料款", "人工费", "办公费", "其他"];
const TAX: &[&str] = &["included", "excluded", "unspecified"];

fn trim(value: &str) -> &str {
    value.trim_matches(|c:char|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}
fn integer(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64() {
        return Some(n);
    }
    let n = value.as_f64()?;
    if n.is_finite() && n.fract() == 0.0 && n >= -(MAX_SAFE as f64) && n <= MAX_SAFE as f64 {
        Some(n as i64)
    } else {
        None
    }
}
fn received(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::String(_)) => "string",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
        Some(Value::Number(_)) => "number",
    }
}
struct Validator<'a> {
    input: &'a Object,
    result: Object,
    issues: Vec<Value>,
    keys: Vec<&'static str>,
}
impl<'a> Validator<'a> {
    fn new(input: &'a Object) -> Self {
        Self {
            input,
            result: Object::new(),
            issues: vec![],
            keys: vec![],
        }
    }
    fn issue(&mut self, key: &str, message: impl Into<String>) {
        self.issues
            .push(json!({"path":key,"message":message.into()}));
    }
    fn text(
        &mut self,
        key: &'static str,
        min: usize,
        max: usize,
        default: Option<&str>,
        trim_input: bool,
    ) {
        self.keys.push(key);
        let text = match self.input.get(key) {
            None if default.is_some() => default.unwrap(),
            Some(Value::String(s)) => s,
            value => {
                self.issue(
                    key,
                    format!(
                        "Invalid input: expected string, received {}",
                        received(value)
                    ),
                );
                return;
            }
        };
        let text = if trim_input { trim(text) } else { text };
        let length = text.encode_utf16().count();
        if length < min {
            self.issue(
                key,
                format!("Too small: expected string to have >={min} characters"),
            );
        }
        if length > max {
            self.issue(
                key,
                format!("Too big: expected string to have <={max} characters"),
            );
        }
        self.result.insert(key.into(), json!(text));
    }
    fn enumeration(&mut self, key: &'static str, choices: &[&str], default: Option<&str>) {
        self.keys.push(key);
        let text = self.input.get(key).and_then(Value::as_str).or_else(|| {
            if self.input.contains_key(key) {
                None
            } else {
                default
            }
        });
        if let Some(text) = text.filter(|text| choices.contains(text)) {
            self.result.insert(key.into(), json!(text));
        } else {
            self.issue(
                key,
                format!(
                    "Invalid option: expected one of {}",
                    choices
                        .iter()
                        .map(|s| format!("\"{s}\""))
                        .collect::<Vec<_>>()
                        .join("|")
                ),
            );
        }
    }
    fn number(&mut self, key: &'static str, max: i64, nullish: bool) {
        self.keys.push(key);
        let value = self.input.get(key);
        if nullish && value.is_none_or(Value::is_null) {
            self.result.insert(key.into(), Value::Null);
            return;
        }
        let Some(number) = value.and_then(Value::as_f64) else {
            self.issue(
                key,
                format!(
                    "Invalid input: expected number, received {}",
                    received(value)
                ),
            );
            return;
        };
        if number.fract() != 0.0 {
            self.issue(key, "Invalid input: expected int, received number");
            return;
        }
        if number.abs() > MAX_SAFE as f64 {
            self.issue(
                key,
                if number < 0.0 {
                    "Too small: expected int to be >=-9007199254740991"
                } else {
                    "Too big: expected int to be <=9007199254740991"
                },
            );
        }
        if number < 1.0 {
            self.issue(key, "Too small: expected number to be >=1");
        } else if number > max as f64 {
            self.issue(key, format!("Too big: expected number to be <={max}"));
        } else {
            self.result.insert(
                key.into(),
                json!(integer(value.unwrap()).expect("safe integral number")),
            );
        }
    }
    fn date(&mut self, key: &'static str, trimmed: bool) {
        self.text(key, 0, usize::MAX, None, trimmed);
        if self
            .result
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|s| !real_date(s))
        {
            self.issue(key, "日期必须为真实的 YYYY-MM-DD 日期");
        }
    }
    fn upload(&mut self, key: &'static str) {
        self.keys.push(key);
        match self.input.get(key) {
            None | Some(Value::Null) => {
                self.result.insert(key.into(), Value::Null);
            }
            Some(Value::String(s)) if crate::uploads::generated_url(s) => {
                self.result.insert(key.into(), json!(s));
            }
            Some(Value::String(_)) => self.issue(key, "附件必须使用本服务生成的上传地址"),
            value => self.issue(
                key,
                format!(
                    "Invalid input: expected string, received {}",
                    received(value)
                ),
            ),
        }
    }
    fn finish(mut self) -> Result<Object, CoreError> {
        let unknown = self
            .input
            .keys()
            .filter(|k| !self.keys.contains(&k.as_str()))
            .map(|s| format!("\"{s}\""))
            .collect::<Vec<_>>();
        if !unknown.is_empty() {
            self.issue(
                "",
                format!(
                    "Unrecognized key{}: {}",
                    if unknown.len() == 1 { "" } else { "s" },
                    unknown.join(", ")
                ),
            );
        }
        if self.issues.is_empty() {
            Ok(self.result)
        } else {
            Err(CoreError::validation(self.issues))
        }
    }
}
pub(crate) fn body(kind: &str, value: Option<Value>) -> Result<Object, CoreError> {
    let original_type = received(value.as_ref());
    let value = value.unwrap_or(Value::Null);
    let input = value.as_object().ok_or_else(|| {
        CoreError::field(
            "",
            format!("Invalid input: expected object, received {original_type}"),
        )
    })?;
    let mut v = Validator::new(input);
    match kind {
        "projects" => {
            v.text("name", 1, 120, None, true);
            v.text("location", 0, 500, Some(""), true);
            v.enumeration("status", &["active", "completed"], Some("active"));
            v.text("note", 0, 10000, Some(""), true);
        }
        "suppliers" => {
            v.text("name", 1, 120, None, true);
            v.text("category", 0, 500, Some(""), true);
            for (key, max) in [
                ("contact", 120),
                ("phone", 80),
                ("address", 500),
                ("tax_no", 120),
                ("bank_account", 200),
            ] {
                v.text(key, 0, max, Some(""), true);
            }
            v.enumeration("status", &["active", "paused"], Some("active"));
            v.text("note", 0, 10000, Some(""), true);
            v.keys.push("is_favorite");
            let favorite = input.get("is_favorite").cloned().unwrap_or(json!(1));
            if integer(&favorite).is_some_and(|n| n == 0 || n == 1) {
                v.result
                    .insert("is_favorite".into(), json!(integer(&favorite).unwrap()));
            } else {
                v.issue("is_favorite", "Invalid input");
            }
            if let Some(Value::String(s)) = v.result.get("category") {
                let mut unique = vec![];
                for item in s.split(',').map(trim).filter(|s| !s.is_empty()) {
                    if !unique.contains(&item) {
                        unique.push(item);
                    }
                }
                v.result.insert("category".into(), json!(unique.join(",")));
            }
        }
        "contracts" => {
            v.text("number", 1, 80, None, true);
            v.text("name", 1, 160, None, true);
            v.enumeration("type", CONTRACT_TYPES, None);
            v.text("counterparty", 1, 200, None, true);
            v.text("party_a", 0, 200, Some(""), true);
            v.text("party_b", 0, 200, Some(""), true);
            v.number("amount", MAX_AMOUNT, false);
            v.date("sign_date", false);
            v.date("start_date", false);
            v.date("end_date", false);
            v.enumeration(
                "status",
                &["active", "completed", "terminated"],
                Some("active"),
            );
            v.number("project_id", MAX_SAFE, false);
            v.number("supplier_id", MAX_SAFE, true);
            v.upload("attachment_url");
            v.text("note", 0, 10000, Some(""), true);
            if let (Some(start), Some(end)) = (
                v.result.get("start_date").and_then(Value::as_str),
                v.result.get("end_date").and_then(Value::as_str),
            ) {
                if end < start {
                    v.issue("end_date", "合同结束日期不能早于开始日期");
                }
            }
        }
        "contract_payments" => {
            v.text("name", 0, 160, Some(""), true);
            v.enumeration("direction", &["receivable", "payable"], None);
            v.number("amount", MAX_AMOUNT, false);
            v.date("planned_date", false);
        }
        "transactions" => {
            v.date("date", false);
            v.enumeration("type", &["income", "expense"], None);
            v.number("amount", MAX_AMOUNT, false);
            v.enumeration("category", CATEGORIES, None);
            v.number("project_id", MAX_SAFE, false);
            for key in ["contract_id", "supplier_id", "payment_id"] {
                v.number(key, MAX_SAFE, true);
            }
            v.text("counterparty", 0, 200, Some(""), true);
            v.text("note", 0, 10000, Some(""), true);
            v.upload("voucher_url");
        }
        "memos" => {
            v.text("title", 1, 120, None, true);
            v.text("content", 0, 10000, Some(""), true);
            v.number("project_id", MAX_SAFE, true);
        }
        "material_prices" => {
            v.number("supplier_id", MAX_SAFE, false);
            v.text("material_name", 1, 160, None, true);
            v.text("category", 0, 120, Some(""), true);
            v.text("specification", 0, 160, Some(""), true);
            v.text("brand", 0, 120, Some(""), true);
            v.text("unit", 1, 40, None, true);
            v.number("unit_price", MAX_AMOUNT, false);
            v.date("quote_date", true);
            v.enumeration("tax_status", TAX, Some("unspecified"));
            v.text("notes", 0, 10000, Some(""), true);
        }
        _ => return Err(CoreError::new(404, "接口不存在")),
    }
    v.finish()
}
pub(crate) fn path_id(value: &str) -> Result<i64, CoreError> {
    checked_query_integer(value, false, MAX_SAFE, None)
        .map_err(|message| CoreError::field("", message))
}
fn checked_query_integer(
    value: &str,
    zero: bool,
    max: i64,
    bound_message: Option<&str>,
) -> std::result::Result<i64, String> {
    if value.is_empty()
        || !value.bytes().all(|b| b.is_ascii_digit())
        || (value.len() > 1 && value.starts_with('0'))
        || (!zero && value == "0")
    {
        return Err(if zero {
            "Invalid string: must match pattern /^(?:0|[1-9]\\d*)$/"
        } else {
            "Invalid string: must match pattern /^[1-9]\\d*$/"
        }
        .into());
    }
    let number = value
        .parse::<i64>()
        .ok()
        .filter(|n| *n <= MAX_SAFE)
        .ok_or_else(|| {
            if zero {
                "必须为安全范围内的整数".to_owned()
            } else {
                "必须为安全的正整数".to_owned()
            }
        })?;
    if number > max {
        return Err(bound_message.unwrap_or("必须为安全范围内的整数").into());
    }
    Ok(number)
}
pub(crate) fn query(kind: &str, raw: &str) -> Result<Query, CoreError> {
    let mut q = Query::new();
    let mut issues = vec![];
    let allowed: &[&str] = match kind {
        "supplier_statement" => &["start_date", "end_date", "project_id"],
        "transaction_trash" => &["page", "page_size"],
        "transactions" => &[
            "project_id",
            "contract_id",
            "supplier_id",
            "payment_id",
            "category",
            "month",
            "type",
            "page",
            "page_size",
        ],
        "ledger" => &["month", "category", "page", "page_size"],
        "contracts" => &["q", "type", "status", "project_id", "supplier_id"],
        "suppliers" => &["q", "category", "status", "favorite"],
        "dashboard" => &["today"],
        "memos" => &["q", "project_id", "page", "page_size"],
        "material_prices" => &[
            "q",
            "supplier_id",
            "category",
            "specification",
            "brand",
            "unit",
            "tax_status",
            "date_from",
            "date_to",
            "price_min",
            "price_max",
            "latest",
            "sort",
            "limit",
            "offset",
        ],
        _ => &[],
    };
    let material = kind == "material_prices";
    let mut unknown = vec![];
    let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (key, value) in form_urlencoded::parse(raw.as_bytes()) {
        let key = key.into_owned();
        if !allowed.contains(&key.as_str()) {
            let label = format!("\"{key}\"");
            if !unknown.contains(&label) {
                unknown.push(label);
            }
            continue;
        }
        grouped.entry(key).or_default().push(value.into_owned());
    }
    for &key in allowed {
        let Some(values) = grouped.remove(key) else {
            continue;
        };
        let key = key.to_owned();
        if values.len() > 1 {
            issues.push(
                json!({"path":key,"message":"Invalid input: expected string, received array"}),
            );
            continue;
        }
        let value = values.into_iter().next().unwrap();
        let mut error = None;
        let parsed = if key.ends_with("_id")
            || matches!(
                key.as_str(),
                "page" | "page_size" | "limit" | "offset" | "price_min" | "price_max"
            ) {
            let zero = matches!(key.as_str(), "offset" | "price_min" | "price_max");
            let max = match key.as_str() {
                "page_size" => 100,
                "limit" => 200,
                "price_min" | "price_max" => MAX_AMOUNT,
                _ => MAX_SAFE,
            };
            let bound_message = match key.as_str() {
                "page_size" => Some("每页最多 100 条"),
                "limit" => Some("每页最多 200 条"),
                "price_min" | "price_max" => Some("价格超出允许范围"),
                _ => None,
            };
            match checked_query_integer(&value, zero, max, bound_message) {
                Ok(n) => json!(n),
                Err(message) => {
                    if let Some(bound) = bound_message.filter(|_| {
                        matches!(
                            message.as_str(),
                            "必须为安全的正整数" | "必须为安全范围内的整数"
                        )
                    }) {
                        issues.push(json!({"path":key,"message":message}));
                        error = Some(bound.to_owned());
                    } else {
                        error = Some(message);
                    }
                    Value::Null
                }
            }
        } else if key == "today"
            || key == "date_from"
            || key == "date_to"
            || key == "start_date"
            || key == "end_date"
        {
            let date = if material { trim(&value) } else { &value };
            if !real_date(date) {
                error = Some("日期必须为真实的 YYYY-MM-DD 日期".into());
            }
            json!(date)
        } else if key == "month" {
            if !real_month(&value) {
                error = Some("月份必须为 YYYY-MM".into());
            }
            json!(value)
        } else {
            let enums: Option<&[&str]> = match key.as_str() {
                "type" => Some(if kind == "contracts" {
                    CONTRACT_TYPES
                } else {
                    &["income", "expense"]
                }),
                "category" if !material && kind != "suppliers" => Some(CATEGORIES),
                "status" => Some(if kind == "suppliers" {
                    &["active", "paused"]
                } else {
                    &["active", "completed", "terminated"]
                }),
                "favorite" => Some(&["0", "1"]),
                "tax_status" => Some(TAX),
                "latest" => Some(&["1"]),
                "sort" => Some(&["quote_date_desc", "price_asc", "price_desc", "material_asc"]),
                _ => None,
            };
            if let Some(choices) = enums {
                if !choices.contains(&value.as_str()) {
                    error = Some(if key == "latest" {
                        "Invalid input: expected \"1\"".into()
                    } else {
                        format!(
                            "Invalid option: expected one of {}",
                            choices
                                .iter()
                                .map(|s| format!("\"{s}\""))
                                .collect::<Vec<_>>()
                                .join("|")
                        )
                    });
                }
                json!(value)
            } else {
                let text = trim(&value);
                let max = match key.as_str() {
                    "q" if kind == "memos" => 100,
                    "q" => 200,
                    "category" if kind == "suppliers" => 500,
                    "category" | "brand" => 120,
                    "specification" => 160,
                    "unit" => 40,
                    _ => 200,
                };
                let min = if key == "q" { 0 } else { 1 };
                let length = text.encode_utf16().count();
                if length < min {
                    error = Some(format!(
                        "Too small: expected string to have >={min} characters"
                    ));
                }
                if length > max {
                    error = Some(format!(
                        "Too big: expected string to have <={max} characters"
                    ));
                }
                json!(text)
            }
        };
        if let Some(message) = error {
            issues.push(json!({"path":key,"message":message}));
        }
        q.insert(key, parsed);
    }
    if !unknown.is_empty() {
        issues.push(json!({"path":"","message":format!("Unrecognized key{}: {}",if unknown.len()==1{""}else{"s"},unknown.join(", "))}));
    }
    for (a, b, message) in [
        ("date_from", "date_to", "报价起始日期不能晚于结束日期"),
        ("price_min", "price_max", "最低价格不能高于最高价格"),
    ] {
        if let (Some(a_value), Some(b_value)) = (q.get(a), q.get(b)) {
            let reversed = if a == "price_min" {
                matches!((a_value.as_i64(),b_value.as_i64()),(Some(a),Some(b)) if a>b)
            } else {
                matches!((a_value.as_str(),b_value.as_str()),(Some(a),Some(b)) if a>b)
            };
            if reversed {
                issues.push(json!({"path":a,"message":message}));
            }
        }
    }
    if !issues.is_empty() {
        return Err(CoreError::validation(issues));
    }
    if matches!(kind, "transactions" | "ledger" | "memos") {
        q.entry("page".into()).or_insert(json!(1));
        q.entry("page_size".into())
            .or_insert(json!(if kind == "memos" { 20 } else { 50 }));
    }
    if material {
        q.entry("sort".into()).or_insert(json!("quote_date_desc"));
        q.entry("limit".into()).or_insert(json!(50));
        q.entry("offset".into()).or_insert(json!(0));
    }
    Ok(q)
}
pub(crate) fn safe_amount(value: i128) -> Result<Value, CoreError> {
    if value > MAX_SAFE as i128 || value < -(MAX_SAFE as i128) {
        Err(CoreError::new(
            409,
            "汇总金额超出安全整数范围，请缩小查询范围",
        ))
    } else {
        Ok(json!(value as i64))
    }
}
pub(crate) fn stored_amount(value: &Value) -> Result<i128, CoreError> {
    value
        .as_i64()
        .filter(|n| (-MAX_SAFE..=MAX_SAFE).contains(n))
        .map(i128::from)
        .ok_or_else(|| CoreError::new(500, "数据库包含非安全整数金额"))
}
