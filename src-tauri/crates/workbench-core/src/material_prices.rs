use crate::{
    object_number, sql_value,
    validation::{Object, Query},
    Core, CoreError, Result,
};
use rusqlite::types::Value as SqlValue;
use serde_json::{json, Value};
const PUBLIC_COLUMNS:&str="id,supplier_id,supplier_name,material_name,category,specification,brand,unit,unit_price,quote_date,tax_status,notes,created_at,updated_at";
const JOINED_COLUMNS:&str="mp.id,mp.supplier_id,s.name AS supplier_name,mp.material_name,mp.category,mp.specification,mp.brand,mp.unit,mp.unit_price,mp.quote_date,mp.tax_status,mp.notes,mp.created_at,mp.updated_at";
impl Core {
    fn require_material_supplier(&self, id: i64) -> Result<()> {
        if !self.exists("SELECT 1 FROM suppliers WHERE id=?", &[id.into()])? {
            return Err(CoreError::new(400, "指定的材料商不存在"));
        }
        Ok(())
    }
    pub(crate) fn material_price(&self, id: i64) -> Result<Value> {
        self.one(&format!("SELECT {JOINED_COLUMNS} FROM material_prices mp JOIN suppliers s ON s.id=mp.supplier_id WHERE mp.id=?"),&[id.into()])?.ok_or_else(||CoreError::new(404,"材料报价不存在"))
    }
    pub(crate) fn material_prices(&self, query: &Query) -> Result<Value> {
        let mut clauses = Vec::new();
        let mut params: Vec<SqlValue> = Vec::new();
        for key in [
            "supplier_id",
            "category",
            "specification",
            "brand",
            "unit",
            "tax_status",
        ] {
            if let Some(value) = query.get(key) {
                clauses.push(format!("mp.{key}=?"));
                params.push(sql_value(value)?);
            }
        }
        for (key, column, operator) in [
            ("date_from", "quote_date", ">="),
            ("date_to", "quote_date", "<="),
            ("price_min", "unit_price", ">="),
            ("price_max", "unit_price", "<="),
        ] {
            if let Some(value) = query.get(key) {
                clauses.push(format!("mp.{column}{operator}?"));
                params.push(sql_value(value)?);
            }
        }
        if let Some(q) = query
            .get("q")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            clauses.push("(instr(lower(mp.material_name),lower(?))>0 OR instr(lower(mp.category),lower(?))>0 OR instr(lower(mp.specification),lower(?))>0 OR instr(lower(mp.brand),lower(?))>0 OR instr(lower(mp.notes),lower(?))>0 OR instr(lower(s.name),lower(?))>0 OR instr(lower(s.contact),lower(?))>0)".into());
            for _ in 0..7 {
                params.push(q.to_owned().into());
            }
        }
        // All signature dimensions are ranked BEFORE any requested filters are applied.
        let source = if query.get("latest").and_then(Value::as_str) == Some("1") {
            "(SELECT ranked.* FROM (SELECT all_prices.*,ROW_NUMBER() OVER (PARTITION BY supplier_id,material_name,specification,brand,unit,tax_status ORDER BY quote_date DESC,id DESC) AS latest_rank FROM material_prices all_prices) ranked WHERE latest_rank=1) mp"
        } else {
            "material_prices mp"
        };
        let clause = if clauses.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", clauses.join(" AND "))
        };
        let cte=format!("WITH filtered_prices AS (SELECT mp.*,s.name AS supplier_name FROM {source} JOIN suppliers s ON s.id=mp.supplier_id{clause})");
        let summary=self.one(&format!("{cte} SELECT COUNT(*) AS total,COUNT(DISTINCT supplier_id) AS supplier_count,(SELECT COUNT(*) FROM (SELECT DISTINCT material_name,specification,brand,unit FROM filtered_prices)) AS material_count FROM filtered_prices"),&params)?.unwrap();
        let order = match query
            .get("sort")
            .and_then(Value::as_str)
            .unwrap_or("quote_date_desc")
        {
            "price_asc" => "unit_price ASC,quote_date DESC,id DESC",
            "price_desc" => "unit_price DESC,quote_date DESC,id DESC",
            "material_asc" => "material_name COLLATE NOCASE ASC,quote_date DESC,id DESC",
            _ => "quote_date DESC,id DESC",
        };
        params.push(
            query
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(50)
                .into(),
        );
        params.push(
            query
                .get("offset")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .into(),
        );
        let items=self.all(&format!("{cte} SELECT {PUBLIC_COLUMNS} FROM filtered_prices ORDER BY {order} LIMIT ? OFFSET ?"),&params)?;
        Ok(
            json!({"items":items,"total":summary["total"],"summary":{"supplier_count":summary["supplier_count"],"material_count":summary["material_count"]}}),
        )
    }
    pub(crate) fn material_history(&self, id: i64) -> Result<Value> {
        let current = self.material_price(id)?;
        let params = [
            "supplier_id",
            "material_name",
            "specification",
            "brand",
            "unit",
            "tax_status",
        ]
        .iter()
        .map(|key| sql_value(&current[*key]))
        .collect::<Result<Vec<_>>>()?;
        let clause="mp.supplier_id=? AND mp.material_name=? AND mp.specification=? AND mp.brand=? AND mp.unit=? AND mp.tax_status=?";
        let total = self
            .one(
                &format!("SELECT COUNT(*) AS total FROM material_prices mp WHERE {clause}"),
                &params,
            )?
            .unwrap()["total"]
            .clone();
        let items=self.all(&format!("SELECT {JOINED_COLUMNS} FROM material_prices mp JOIN suppliers s ON s.id=mp.supplier_id WHERE {clause} ORDER BY mp.quote_date DESC,mp.id DESC"),&params)?;
        Ok(json!({"items":items,"total":total}))
    }
    pub(crate) fn create_material_price(&self, input: Object) -> Result<Value> {
        self.require_material_supplier(object_number(&input, "supplier_id"))?;
        let id = self.insert("material_prices", &input)?;
        self.material_price(id)
    }
    pub(crate) fn update_material_price(&self, id: i64, input: Object) -> Result<Value> {
        self.material_price(id)?;
        self.require_material_supplier(object_number(&input, "supplier_id"))?;
        self.update("material_prices", id, &input)?;
        self.execute(
            "UPDATE material_prices SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",
            &[id.into()],
        )?;
        self.material_price(id)
    }
}
