use crate::{
    object_id, sql_value,
    validation::{Object, Query, MAX_SAFE},
    Core, CoreError, Result,
};
use rusqlite::types::Value as SqlValue;
use serde_json::{json, Value};

const MEMO_SELECT: &str = "SELECT m.id,m.title,m.content,m.project_id,p.name AS project_name,m.created_at,m.updated_at FROM memos m LEFT JOIN projects p ON p.id=m.project_id";

impl Core {
    fn require_memo_project(&self, input: &Object) -> Result<()> {
        if let Some(id) = object_id(input, "project_id") {
            if !self.exists("SELECT 1 FROM projects WHERE id=?", &[id.into()])? {
                return Err(CoreError::new(400, "指定的项目不存在"));
            }
        }
        Ok(())
    }

    pub(crate) fn memo(&self, id: i64) -> Result<Value> {
        self.one(&format!("{MEMO_SELECT} WHERE m.id=?"), &[id.into()])?
            .ok_or_else(|| CoreError::new(404, "备忘录不存在"))
    }

    pub(crate) fn memos(&self, query: &Query) -> Result<Value> {
        let mut clauses = Vec::new();
        let mut params: Vec<SqlValue> = Vec::new();
        if let Some(id) = query.get("project_id") {
            clauses.push("m.project_id=?");
            params.push(sql_value(id)?);
        }
        if let Some(q) = query
            .get("q")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            // instr keeps %, _, and escape characters literal rather than SQL LIKE patterns.
            clauses.push("(instr(lower(m.title),lower(?))>0 OR instr(lower(m.content),lower(?))>0 OR instr(lower(p.name),lower(?))>0)");
            for _ in 0..3 {
                params.push(q.to_owned().into());
            }
        }
        let clause = if clauses.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", clauses.join(" AND "))
        };
        let total = self
            .one(
                &format!("SELECT COUNT(*) AS total FROM memos m LEFT JOIN projects p ON p.id=m.project_id{clause}"),
                &params,
            )?
            .unwrap()["total"]
            .clone();
        let page = query.get("page").and_then(Value::as_i64).unwrap_or(1);
        let page_size = query.get("page_size").and_then(Value::as_i64).unwrap_or(20);
        let offset = (page as i128 - 1) * page_size as i128;
        if offset > MAX_SAFE as i128 {
            return Err(CoreError::new(400, "分页范围超出安全整数"));
        }
        params.push(page_size.into());
        params.push((offset as i64).into());
        let items = self.all(
            &format!("{MEMO_SELECT}{clause} ORDER BY m.updated_at DESC,m.id DESC LIMIT ? OFFSET ?"),
            &params,
        )?;
        Ok(json!({"items":items,"total":total}))
    }

    pub(crate) fn create_memo(&self, input: Object) -> Result<Value> {
        self.require_memo_project(&input)?;
        let id = self.insert("memos", &input)?;
        self.memo(id)
    }

    pub(crate) fn update_memo(&self, id: i64, input: Object) -> Result<Value> {
        self.memo(id)?;
        self.require_memo_project(&input)?;
        self.update("memos", id, &input)?;
        self.execute(
            "UPDATE memos SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",
            &[id.into()],
        )?;
        self.memo(id)
    }
}
