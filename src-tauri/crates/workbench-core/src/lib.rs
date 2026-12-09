//! Standalone, synchronous business core. Call from one serialized worker.
mod dates;
mod error;
mod material_prices;
mod memos;
mod project_analysis;
mod repository;
mod supplier_statement;
mod transaction_trash;
mod uploads;
mod validation;
pub use error::CoreError;
use rusqlite::{
    params_from_iter,
    types::{Value as SqlValue, ValueRef},
    Connection, Row,
};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
pub use uploads::{is_generated_file_name, MAX_UPLOAD_BYTES};
use validation::{Object, Query, MAX_SAFE};
type Result<T> = std::result::Result<T, CoreError>;
pub const SUPPORTED_SCHEMA_VERSION: i64 = 4;

fn decode_row(row: &Row<'_>, names: &[String]) -> Result<Value> {
    let mut object = Object::new();
    for (index, name) in names.iter().enumerate() {
        let value = match row.get_ref(index)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(n) => {
                if !(-MAX_SAFE..=MAX_SAFE).contains(&n) {
                    return Err(CoreError::new(500, "数据库包含非安全整数金额"));
                }
                json!(n)
            }
            ValueRef::Real(_) => return Err(CoreError::new(500, "数据库包含非安全整数金额")),
            ValueRef::Text(text) => json!(std::str::from_utf8(text)
                .map_err(|_| CoreError::new(500, "服务器内部错误"))?),
            ValueRef::Blob(_) => return Err(CoreError::new(500, "服务器内部错误")),
        };
        object.insert(name.clone(), value);
    }
    Ok(Value::Object(object))
}

pub struct Core {
    db: Connection,
    upload_directory: PathBuf,
    today_override: Option<String>,
}
impl Core {
    pub fn open(
        db_path: impl AsRef<Path>,
        upload_dir: impl AsRef<Path>,
        today_override: Option<String>,
    ) -> Result<Self> {
        if today_override
            .as_deref()
            .is_some_and(|day| !dates::real_date(day))
        {
            return Err(CoreError::new(400, "today 必须返回真实的 YYYY-MM-DD 日期"));
        }
        let path = db_path.as_ref();
        if path != Path::new(":memory:") {
            if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                fs::create_dir_all(parent)?;
            }
        }
        let db = Connection::open(path)?;
        // Read the version before any schema, WAL, or other persistent PRAGMA changes.
        let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if version > SUPPORTED_SCHEMA_VERSION {
            return Err(CoreError::new(
                409,
                format!("数据库版本高于当前程序支持的 schema {SUPPORTED_SCHEMA_VERSION}，请使用更新版本程序"),
            ));
        }
        db.busy_timeout(Duration::from_millis(5000))?;
        db.execute_batch(include_str!("schema.sql"))?;
        db.execute_batch(include_str!("transaction_trash.sql"))?;
        if version < SUPPORTED_SCHEMA_VERSION {
            db.pragma_update(None, "user_version", SUPPORTED_SCHEMA_VERSION)?;
        }
        fs::create_dir_all(upload_dir.as_ref())?;
        Ok(Self {
            db,
            upload_directory: upload_dir.as_ref().to_path_buf(),
            today_override,
        })
    }
    pub fn connection(&self) -> &Connection {
        &self.db
    }
    pub fn upload_dir(&self) -> &Path {
        &self.upload_directory
    }
    fn today(&self) -> String {
        self.today_override.clone().unwrap_or_else(dates::today)
    }

    /// A fixed route allowlist; paths contain no /api prefix. Successful deletes return null.
    pub fn request(&mut self, method: &str, path: &str, body: Option<Value>) -> Result<Value> {
        if !matches!(method, "GET" | "POST" | "PUT" | "DELETE") {
            return Err(CoreError::new(404, "接口不存在"));
        }
        if !path.starts_with('/') || path.starts_with("//") || path.contains('#') {
            return Err(CoreError::new(400, "请求格式无效"));
        }
        let (raw_path, raw_query) = path.split_once('?').unwrap_or((path, ""));
        let raw_path = raw_path.strip_suffix('/').unwrap_or(raw_path);
        let mut segments = Vec::new();
        for segment in raw_path.split('/').skip(1) {
            let bytes = segment.as_bytes();
            for (i, b) in bytes.iter().enumerate() {
                if *b == b'%'
                    && (i + 2 >= bytes.len()
                        || !bytes[i + 1].is_ascii_hexdigit()
                        || !bytes[i + 2].is_ascii_hexdigit())
                {
                    return Err(CoreError::new(400, "请求格式无效"));
                }
            }
            let decoded = percent_encoding::percent_decode_str(segment)
                .decode_utf8()
                .map_err(|_| CoreError::new(400, "请求格式无效"))?;
            if decoded.contains('/') || decoded.contains('\\') {
                return Err(CoreError::new(404, "接口不存在"));
            }
            segments.push(decoded.to_ascii_lowercase());
        }
        let parts = segments.iter().map(String::as_str).collect::<Vec<_>>();
        let (query_kind, body_kind) = match (method, parts.as_slice()) {
            ("GET", ["health"] | ["projects"]) => ("empty", None),
            ("GET", ["dashboard"]) => ("dashboard", None),
            ("GET", ["projects", _, "ledger"]) => ("ledger", None),
            ("GET", ["projects", _, "analysis"]) => ("empty", None),
            ("GET", ["transactions"]) => ("transactions", None),
            ("GET", ["transaction-trash"]) => ("transaction_trash", None),
            ("GET", ["transaction-trash", _]) | ("POST", ["transaction-trash", _, "restore"]) => {
                ("empty", None)
            }
            ("GET", ["suppliers", _, "statement"]) => ("supplier_statement", None),
            ("GET", ["contracts"]) => ("contracts", None),
            ("GET", ["suppliers"]) => ("suppliers", None),
            ("GET", ["material-prices"]) => ("material_prices", None),
            ("GET", ["memos"]) => ("memos", None),
            (
                "GET",
                ["transactions", _]
                | ["contracts", _]
                | ["suppliers", _]
                | ["memos", _]
                | ["material-prices", _, "history"],
            ) => ("empty", None),
            ("POST", ["projects"]) | ("PUT", ["projects", _]) => ("empty", Some("projects")),
            ("POST", ["suppliers"]) | ("PUT", ["suppliers", _]) => ("empty", Some("suppliers")),
            ("POST", ["transactions"]) | ("PUT", ["transactions", _]) => {
                ("empty", Some("transactions"))
            }
            ("POST", ["contracts"]) | ("PUT", ["contracts", _]) => ("empty", Some("contracts")),
            ("POST", ["contracts", _, "payments"]) | ("PUT", ["payments", _]) => {
                ("empty", Some("contract_payments"))
            }
            ("POST", ["material-prices"]) | ("PUT", ["material-prices", _]) => {
                ("empty", Some("material_prices"))
            }
            ("POST", ["memos"]) | ("PUT", ["memos", _]) => ("empty", Some("memos")),
            (
                "DELETE",
                ["projects", _]
                | ["suppliers", _]
                | ["transactions", _]
                | ["contracts", _]
                | ["payments", _]
                | ["memos", _]
                | ["material-prices", _],
            ) => ("empty", None),
            _ => return Err(CoreError::new(404, "接口不存在")),
        };
        let query = validation::query(query_kind, raw_query)?;
        if let Some(value) = body.as_ref() {
            if serde_json::to_vec(value)
                .map_err(|_| CoreError::new(400, "请求格式无效"))?
                .len()
                > 1024 * 1024
            {
                return Err(CoreError::new(413, "JSON 请求体过大"));
            }
        }
        let input = body_kind
            .map(|kind| validation::body(kind, body))
            .transpose()?;
        if let Some(input) = input.as_ref() {
            if let Some(value) = input.get("voucher_url") {
                self.check_upload_reference(value.as_str(), "voucher")?;
            }
            if let Some(value) = input.get("attachment_url") {
                self.check_upload_reference(value.as_str(), "contract")?;
            }
        }
        if method == "GET" {
            return self.dispatch(method, &parts, &query, input);
        }
        self.db.execute_batch("BEGIN IMMEDIATE")?;
        match self.dispatch(method, &parts, &query, input) {
            Ok(value) => {
                if let Err(error) = self.db.execute_batch("COMMIT") {
                    let _ = self.db.execute_batch("ROLLBACK");
                    Err(error.into())
                } else {
                    Ok(value)
                }
            }
            Err(error) => {
                let _ = self.db.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }
    fn dispatch(
        &self,
        method: &str,
        parts: &[&str],
        query: &Query,
        input: Option<Object>,
    ) -> Result<Value> {
        let id = || validation::path_id(parts[1]);
        let input = || input.clone().expect("allowlist requires a validated body");
        match (method, parts) {
            ("GET", ["health"]) => Ok(json!({"ok":true})),
            ("GET", ["projects"]) => {
                let items = self.all("SELECT * FROM projects ORDER BY id DESC", &[])?;
                Ok(json!({"total":items.len(),"items":items}))
            }
            ("POST", ["projects"]) => {
                let id = self.insert("projects", &input())?;
                self.require("projects", id, false)
            }
            ("PUT", ["projects", _]) => {
                let id = id()?;
                self.require("projects", id, false)?;
                self.update("projects", id, &input())?;
                self.require("projects", id, false)
            }
            ("DELETE", ["projects", _]) => {
                self.delete_project(id()?)?;
                Ok(Value::Null)
            }
            ("GET", ["projects", _, "ledger"]) => {
                let id = id()?;
                let project = self.require("projects", id, false)?;
                let mut query = query.clone();
                query.insert("project_id".into(), json!(id));
                let mut ledger = self.transactions(&query)?;
                ledger["project"] = project;
                Ok(ledger)
            }
            ("GET", ["projects", _, "analysis"]) => self.project_analysis(id()?),
            ("GET", ["suppliers", _, "statement"]) => self.supplier_statement(id()?, query),
            ("GET", ["transaction-trash"]) => self.transaction_trash(query),
            ("GET", ["transaction-trash", _]) => self.trashed_transaction(id()?),
            ("POST", ["transaction-trash", _, "restore"]) => self.restore_transaction(id()?),
            ("GET", ["transactions"]) => self.transactions(query),
            ("GET", ["transactions", _]) => self.transaction(id()?),
            ("POST", ["transactions"]) => self.create_transaction(input()),
            ("PUT", ["transactions", _]) => self.update_transaction(id()?, input()),
            ("DELETE", ["transactions", _]) => {
                self.delete_transaction(id()?)?;
                Ok(Value::Null)
            }
            ("GET", ["contracts"]) => self.contracts(query),
            ("GET", ["contracts", _]) => self.contract_detail(id()?),
            ("POST", ["contracts"]) => self.create_contract(input()),
            ("PUT", ["contracts", _]) => self.update_contract(id()?, input()),
            ("DELETE", ["contracts", _]) => {
                self.delete_contract(id()?)?;
                Ok(Value::Null)
            }
            ("POST", ["contracts", _, "payments"]) => self.create_payment(id()?, input()),
            ("PUT", ["payments", _]) => self.update_payment(id()?, input()),
            ("DELETE", ["payments", _]) => {
                self.delete_payment(id()?)?;
                Ok(Value::Null)
            }
            ("GET", ["suppliers"]) => self.suppliers(query),
            ("GET", ["suppliers", _]) => self.supplier_detail(id()?),
            ("POST", ["suppliers"]) => {
                let id = self.insert("suppliers", &input())?;
                self.supplier(id)
            }
            ("PUT", ["suppliers", _]) => {
                let id = id()?;
                self.require("suppliers", id, false)?;
                self.update("suppliers", id, &input())?;
                self.supplier(id)
            }
            ("DELETE", ["suppliers", _]) => {
                self.delete_supplier(id()?)?;
                Ok(Value::Null)
            }
            ("GET", ["dashboard"]) => self.dashboard(query.get("today").and_then(Value::as_str)),
            ("GET", ["memos"]) => self.memos(query),
            ("GET", ["memos", _]) => self.memo(id()?),
            ("POST", ["memos"]) => self.create_memo(input()),
            ("PUT", ["memos", _]) => self.update_memo(id()?, input()),
            ("DELETE", ["memos", _]) => {
                let id = id()?;
                self.memo(id)?;
                self.remove("memos", id)?;
                Ok(Value::Null)
            }
            ("GET", ["material-prices"]) => self.material_prices(query),
            ("GET", ["material-prices", _, "history"]) => self.material_history(id()?),
            ("POST", ["material-prices"]) => self.create_material_price(input()),
            ("PUT", ["material-prices", _]) => self.update_material_price(id()?, input()),
            ("DELETE", ["material-prices", _]) => {
                let id = id()?;
                self.material_price(id)?;
                self.remove("material_prices", id)?;
                Ok(Value::Null)
            }
            _ => Err(CoreError::new(404, "接口不存在")),
        }
    }
    fn all(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<Value>> {
        let mut result = Vec::new();
        self.for_each_row(sql, params, |row| {
            result.push(row);
            Ok(())
        })?;
        Ok(result)
    }
    fn for_each_row(
        &self,
        sql: &str,
        params: &[SqlValue],
        mut visit: impl FnMut(Value) -> Result<()>,
    ) -> Result<()> {
        let mut statement = self.db.prepare_cached(sql)?;
        let names = statement
            .column_names()
            .into_iter()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let mut cursor = statement.query(params_from_iter(params.iter()))?;
        while let Some(row) = cursor.next()? {
            visit(decode_row(row, &names)?)?;
        }
        Ok(())
    }
    fn one(&self, sql: &str, params: &[SqlValue]) -> Result<Option<Value>> {
        let mut statement = self.db.prepare_cached(sql)?;
        let names = statement
            .column_names()
            .into_iter()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let mut cursor = statement.query(params_from_iter(params.iter()))?;
        cursor
            .next()?
            .map(|row| decode_row(row, &names))
            .transpose()
    }
    pub(crate) fn transaction_totals(
        &self,
        sql: &str,
        params: &[SqlValue],
    ) -> Result<(i64, Value)> {
        let mut statement = self.db.prepare_cached(sql)?;
        let mut cursor = statement.query(params_from_iter(params.iter()))?;
        let (mut income, mut expense, mut total) = (0i128, 0i128, 0i64);
        while let Some(row) = cursor.next()? {
            let kind = match row.get_ref(0)? {
                ValueRef::Text(value) => std::str::from_utf8(value)
                    .map_err(|_| CoreError::new(500, "服务器内部错误"))?,
                _ => return Err(CoreError::new(500, "数据库包含无效流水类型")),
            };
            let amount = match row.get_ref(1)? {
                ValueRef::Integer(value) if (-MAX_SAFE..=MAX_SAFE).contains(&value) => value,
                _ => return Err(CoreError::new(500, "数据库包含非安全整数金额")),
            };
            if kind == "income" {
                income += i128::from(amount);
            } else {
                expense += i128::from(amount);
            }
            total = total
                .checked_add(1)
                .filter(|&count| count <= MAX_SAFE)
                .ok_or_else(|| CoreError::new(500, "流水数量超出安全范围"))?;
        }
        Ok((
            total,
            json!({
                "income": validation::safe_amount(income)?,
                "expense": validation::safe_amount(expense)?,
                "balance": validation::safe_amount(income - expense)?
            }),
        ))
    }
    fn require(&self, table: &str, id: i64, related: bool) -> Result<Value> {
        self.one(&format!("SELECT * FROM {table} WHERE id=?"), &[id.into()])?
            .ok_or_else(|| {
                CoreError::new(
                    if related { 400 } else { 404 },
                    if related {
                        "关联记录不存在"
                    } else {
                        "记录不存在"
                    },
                )
            })
    }
    fn exists(&self, sql: &str, params: &[SqlValue]) -> Result<bool> {
        Ok(self.one(sql, params)?.is_some())
    }
    fn execute(&self, sql: &str, params: &[SqlValue]) -> Result<()> {
        self.db.execute(sql, params_from_iter(params.iter()))?;
        Ok(())
    }
    fn insert(&self, table: &str, input: &Object) -> Result<i64> {
        let keys = input.keys().map(String::as_str).collect::<Vec<_>>();
        let params = input.values().map(sql_value).collect::<Result<Vec<_>>>()?;
        self.execute(
            &format!(
                "INSERT INTO {table} ({}) VALUES ({})",
                keys.join(","),
                vec!["?"; keys.len()].join(",")
            ),
            &params,
        )?;
        let id = self.db.last_insert_rowid();
        if id > MAX_SAFE {
            return Err(CoreError::new(409, "记录编号超出安全整数范围"));
        }
        Ok(id)
    }
    fn update(&self, table: &str, id: i64, input: &Object) -> Result<()> {
        let columns = input
            .keys()
            .map(|key| format!("{key}=?"))
            .collect::<Vec<_>>();
        let mut params = input.values().map(sql_value).collect::<Result<Vec<_>>>()?;
        params.push(id.into());
        self.execute(
            &format!("UPDATE {table} SET {} WHERE id=?", columns.join(",")),
            &params,
        )
    }
    fn remove(&self, table: &str, id: i64) -> Result<()> {
        self.execute(&format!("DELETE FROM {table} WHERE id=?"), &[id.into()])
    }
}
fn sql_value(value: &Value) -> Result<SqlValue> {
    match value {
        Value::Null => Ok(SqlValue::Null),
        Value::String(s) => Ok(s.clone().into()),
        Value::Number(n) => n
            .as_i64()
            .map(SqlValue::Integer)
            .ok_or_else(|| CoreError::new(400, "请求参数无效")),
        _ => Err(CoreError::new(400, "请求参数无效")),
    }
}
fn number(value: &Value, key: &str) -> i64 {
    value[key].as_i64().expect("validated integer field")
}
fn optional_id(value: &Value, key: &str) -> Option<i64> {
    value[key].as_i64()
}
fn object_number(value: &Object, key: &str) -> i64 {
    value[key].as_i64().expect("validated integer field")
}
fn object_id(value: &Object, key: &str) -> Option<i64> {
    value[key].as_i64()
}
