//! Deleted transactions only. All changes use a savepoint, including when
//! called inside Core::request's BEGIN IMMEDIATE transaction.
use crate::{
    optional_id,
    validation::{self, Object, Query, MAX_SAFE},
    Core, CoreError, Result,
};
use rusqlite::params;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;

const BUSINESS_FIELDS: &[&str] = &[
    "date",
    "type",
    "amount",
    "category",
    "project_id",
    "contract_id",
    "supplier_id",
    "payment_id",
    "counterparty",
    "note",
    "voucher_url",
];

fn archive_error(message: impl Into<String>) -> CoreError {
    CoreError::new(409, message)
}
fn restore_error(prefix: &str, error: CoreError) -> CoreError {
    let issues = error
        .details
        .as_ref()
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|issue| {
                    let message = issue["message"].as_str()?;
                    let field = match issue["path"].as_str().unwrap_or("") {
                        "amount" => "金额",
                        "date" => "记账日期",
                        "category" => "类别",
                        "voucher_url" => "凭证",
                        other => other,
                    };
                    Some(format!("{field}：{message}"))
                })
                .collect::<Vec<_>>()
                .join("；")
        })
        .filter(|message| !message.is_empty());
    CoreError {
        status: 409,
        error: format!("{prefix}：{}", issues.unwrap_or(error.error)),
        details: error.details,
    }
}
fn parse_json(row: &Value, key: &str) -> Result<Value> {
    row[key]
        .as_str()
        .and_then(|text| serde_json::from_str(text).ok())
        .ok_or_else(|| CoreError::new(500, "回收站记录损坏，未恢复任何流水"))
}
fn entry(row: Value) -> Result<Value> {
    Ok(json!({
        "id":row["id"], "transaction_id":row["transaction_id"],
        "deleted_at":row["deleted_at"], "transaction":parse_json(&row,"snapshot_json")?
    }))
}

impl Core {
    fn trash_savepoint<T>(&self, operation: impl FnOnce() -> Result<T>) -> Result<T> {
        self.db
            .execute_batch("SAVEPOINT transaction_trash_change")?;
        match operation() {
            Ok(value) => {
                match self.db.execute_batch("RELEASE transaction_trash_change") {
                    Ok(()) => Ok(value),
                    Err(error) => {
                        let _ = self.db.execute_batch("ROLLBACK TO transaction_trash_change; RELEASE transaction_trash_change");
                        Err(error.into())
                    }
                }
            }
            Err(error) => {
                self.db.execute_batch(
                    "ROLLBACK TO transaction_trash_change; RELEASE transaction_trash_change",
                )?;
                Err(error)
            }
        }
    }

    /// Only pending deletions are exposed; restored archives remain as evidence.
    pub(crate) fn transaction_trash(&self, query: &Query) -> Result<Value> {
        let page = query.get("page").and_then(Value::as_i64).unwrap_or(1);
        let size = query.get("page_size").and_then(Value::as_i64).unwrap_or(20);
        let offset = (page as i128 - 1) * size as i128;
        if page < 1 || !(1..=100).contains(&size) || offset > MAX_SAFE as i128 {
            return Err(CoreError::new(400, "回收站分页范围无效"));
        }
        let total = self
            .one(
                "SELECT COUNT(*) AS total FROM transaction_trash WHERE restored_at IS NULL",
                &[],
            )?
            .unwrap()["total"]
            .clone();
        let items = self.all(
            "SELECT * FROM transaction_trash WHERE restored_at IS NULL ORDER BY deleted_at DESC,id DESC LIMIT ? OFFSET ?",
            &[size.into(), (offset as i64).into()],
        )?.into_iter().map(entry).collect::<Result<Vec<_>>>()?;
        Ok(json!({"items":items,"total":total}))
    }

    pub(crate) fn trashed_transaction(&self, id: i64) -> Result<Value> {
        let row = self
            .one(
                "SELECT * FROM transaction_trash WHERE id=? AND restored_at IS NULL",
                &[id.into()],
            )?
            .ok_or_else(|| CoreError::new(404, "这条流水不在回收站中，可能已恢复"))?;
        entry(row)
    }

    fn trash_identity(&self, table: &str, id: i64, extra: &[&str]) -> Result<Value> {
        let source = self.require(table, id, true)?;
        let mut identity = Object::new();
        for key in ["id", "created_at"].iter().chain(extra.iter()) {
            identity.insert((*key).into(), source[*key].clone());
        }
        Ok(Value::Object(identity))
    }

    fn trash_voucher_fingerprint(&self, url: Option<&str>) -> Result<Value> {
        let Some(url) = url else {
            return Ok(Value::Null);
        };
        self.check_upload_reference(Some(url), "voucher")?;
        let bytes = fs::read(self.upload_directory.join(&url["/uploads/".len()..]))
            .map_err(|_| archive_error("凭证无法读取，未更改流水"))?;
        Ok(json!({"url":url,"sha256":format!("{:x}",Sha256::digest(&bytes))}))
    }

    fn trash_references(&self, transaction: &Value) -> Result<Value> {
        let project_id = transaction["project_id"]
            .as_i64()
            .ok_or_else(|| CoreError::new(500, "流水项目编号损坏"))?;
        let mut references = json!({
            "project":self.trash_identity("projects",project_id,&[])?,
            "contract":null,"supplier":null,"payment":null,
            "voucher":null,"effective_supplier_id":transaction["supplier_id"]
        });
        if let Some(id) = optional_id(transaction, "contract_id") {
            let identity = self.trash_identity("contracts", id, &["project_id", "supplier_id"])?;
            if references["effective_supplier_id"].is_null() {
                references["effective_supplier_id"] = identity["supplier_id"].clone();
            }
            references["contract"] = identity;
        }
        if let Some(id) = references["effective_supplier_id"].as_i64() {
            references["supplier"] = self.trash_identity("suppliers", id, &[])?;
        }
        if let Some(id) = optional_id(transaction, "payment_id") {
            references["payment"] =
                self.trash_identity("contract_payments", id, &["contract_id", "direction"])?;
        }
        // An already missing attachment must not make a corrupted historical
        // transaction impossible to delete. Preserve this fact and fail closed
        // on restore rather than silently restoring without its voucher.
        references["voucher"] =
            match self.trash_voucher_fingerprint(transaction["voucher_url"].as_str()) {
                Ok(value) => value,
                Err(_) => json!({"url":transaction["voucher_url"],"unavailable_at_deletion":true}),
            };
        Ok(references)
    }

    pub(crate) fn trash_transaction(&self, id: i64) -> Result<()> {
        self.trash_savepoint(|| {
            let snapshot = self.transaction(id)?;
            let references = self.trash_references(&snapshot)?;
            let archive_id = self.insert("transaction_trash", &json!({
                "transaction_id":id,
                "snapshot_json":serde_json::to_string(&snapshot).map_err(|_| CoreError::new(500,"流水存档失败"))?,
                "references_json":serde_json::to_string(&references).map_err(|_| CoreError::new(500,"流水关联存档失败"))?
            }).as_object().unwrap().clone())?;
            let removed = self.db.execute("DELETE FROM transactions WHERE id=?", [id])?;
            if removed != 1 { return Err(archive_error("流水已发生变化，请刷新后重试")); }
            if let Some(payment) = optional_id(&snapshot,"payment_id") {
                self.sync_payment(payment)?;
            }
            self.db.execute(
                "INSERT INTO transaction_trash_events(trash_id,transaction_id,event) VALUES(?,?,'deleted')",
                params![archive_id,id],
            )?;
            Ok(())
        })
    }

    fn check_trash_references(&self, snapshot: &Value, references: &Value) -> Result<()> {
        // A partial or mismatched archive must never bypass identity validation.
        // Snapshot fields alone cannot prove that a recreated relation is original.
        let original_supplier = if snapshot["supplier_id"].is_null() {
            references["contract"]["supplier_id"].clone()
        } else {
            snapshot["supplier_id"].clone()
        };
        if references.get("effective_supplier_id") != Some(&original_supplier) {
            return Err(archive_error("回收站材料商关联信息损坏，未恢复流水"));
        }
        for (key, original_id, fields) in [
            (
                "project",
                snapshot["project_id"].clone(),
                &["id", "created_at"][..],
            ),
            (
                "contract",
                snapshot["contract_id"].clone(),
                &["id", "created_at", "project_id", "supplier_id"][..],
            ),
            ("supplier", original_supplier, &["id", "created_at"][..]),
            (
                "payment",
                snapshot["payment_id"].clone(),
                &["id", "created_at", "contract_id", "direction"][..],
            ),
        ] {
            let Some(identity) = references.get(key) else {
                return Err(archive_error("回收站关联信息不完整，未恢复流水"));
            };
            if original_id.is_null() {
                if !identity.is_null() {
                    return Err(archive_error("回收站关联与原流水不一致，未恢复流水"));
                }
                continue;
            }
            if original_id
                .as_i64()
                .is_none_or(|id| id < 1 || id > MAX_SAFE)
                || identity["id"] != original_id
                || fields.iter().any(|field| identity.get(*field).is_none())
                || identity["created_at"].as_str().is_none_or(str::is_empty)
            {
                return Err(archive_error("回收站关联身份信息损坏，未恢复流水"));
            }
        }
        let voucher = references
            .get("voucher")
            .ok_or_else(|| archive_error("回收站凭证信息不完整，未恢复流水"))?;
        if (snapshot["voucher_url"].is_null() && !voucher.is_null())
            || (!snapshot["voucher_url"].is_null() && voucher["url"] != snapshot["voucher_url"])
        {
            return Err(archive_error("回收站凭证与原流水不一致，未恢复流水"));
        }
        for (key, table) in [
            ("project", "projects"),
            ("contract", "contracts"),
            ("supplier", "suppliers"),
            ("payment", "contract_payments"),
        ] {
            let expected = &references[key];
            if expected.is_null() {
                continue;
            }
            let identity = expected
                .as_object()
                .ok_or_else(|| archive_error("回收站关联信息损坏"))?;
            let id = expected["id"]
                .as_i64()
                .ok_or_else(|| archive_error("回收站关联编号损坏"))?;
            let actual = self
                .one(&format!("SELECT * FROM {table} WHERE id=?"), &[id.into()])?
                .ok_or_else(|| {
                    archive_error(match key {
                        "project" => "原项目已不存在，无法恢复；请从完整备份中核对原始资料",
                        "contract" => "原合同已不存在，无法恢复；请从完整备份中核对原始资料",
                        "supplier" => "原材料商已不存在，无法恢复；请从完整备份中核对原始资料",
                        _ => "原收付款节点已不存在，无法恢复；请从完整备份中核对原始资料",
                    })
                })?;
            for (field, value) in identity {
                if actual[field] != *value {
                    return Err(archive_error(
                        "原项目、合同、材料商或节点的归属已变化，无法恢复；未自动改写关联",
                    ));
                }
            }
        }
        let voucher = &references["voucher"];
        if !voucher.is_null() {
            if voucher["unavailable_at_deletion"] == true {
                return Err(archive_error(
                    "删除时凭证已缺失或无效，无法安全恢复；请核对完整备份",
                ));
            }
            let url = voucher["url"]
                .as_str()
                .ok_or_else(|| archive_error("原凭证引用损坏"))?;
            let current = self
                .trash_voucher_fingerprint(Some(url))
                .map_err(|_| archive_error("原凭证缺失或无法读取，未恢复流水；请先找回原凭证"))?;
            if current != *voucher {
                return Err(archive_error(
                    "原凭证内容已变化，未恢复流水；请先找回原凭证",
                ));
            }
        }
        Ok(())
    }

    pub(crate) fn restore_transaction(&self, archive_id: i64) -> Result<Value> {
        self.trash_savepoint(|| {
            let archive = self.one("SELECT * FROM transaction_trash WHERE id=?", &[archive_id.into()])?
                .ok_or_else(|| CoreError::new(404,"回收站记录不存在"))?;
            if !archive["restored_at"].is_null() {
                return Err(archive_error("这条流水已经恢复，请刷新列表；未重复入账"));
            }
            let snapshot = parse_json(&archive,"snapshot_json")?;
            let references = parse_json(&archive,"references_json")?;
            let id = archive["transaction_id"].as_i64()
                .filter(|id| *id > 0 && *id <= MAX_SAFE && snapshot["id"].as_i64() == Some(*id))
                .ok_or_else(|| archive_error("原流水编号损坏，未恢复任何流水"))?;
            if self.exists("SELECT 1 FROM transactions WHERE id=?", &[id.into()])? {
                return Err(archive_error("原流水编号已被使用，未覆盖已有流水"));
            }
            self.check_trash_references(&snapshot, &references)?;
            let mut input = Object::new();
            for key in BUSINESS_FIELDS {
                input.insert((*key).into(), snapshot[*key].clone());
            }
            let validated = validation::body("transactions", Some(Value::Object(input.clone())))
                .map_err(|error| restore_error("原流水未通过当前校验",error))?;
            if validated != input {
                return Err(archive_error("原流水字段不符合当前规则，未自动改写原始内容"));
            }
            let normalized = self.normalize_transaction(validated, None)
                .map_err(|error| restore_error("无法恢复流水",error))?;
            for key in ["project_id","contract_id","payment_id"] {
                if normalized[key] != input[key] {
                    return Err(archive_error("恢复会改变原流水归属，已停止恢复"));
                }
            }
            // Legacy rows may inherit their supplier from their contract. Check
            // the effective identity, then reinsert the original nullable field.
            if normalized["supplier_id"] != references["effective_supplier_id"] {
                return Err(archive_error("恢复会改变原材料商归属，已停止恢复"));
            }
            let created = snapshot["created_at"].as_str().filter(|s| !s.is_empty())
                .ok_or_else(|| archive_error("原流水创建时间损坏，未恢复流水"))?;
            input.insert("id".into(),json!(id));
            input.insert("created_at".into(),json!(created));
            let changed = self.db.execute(
                "UPDATE transaction_trash SET restored_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),restored_transaction_id=transaction_id WHERE id=? AND restored_at IS NULL",
                [archive_id],
            )?;
            if changed != 1 { return Err(archive_error("这条流水已恢复，未重复入账")); }
            self.insert("transactions",&input)?;
            if let Some(payment) = optional_id(&snapshot,"payment_id") {
                self.sync_payment(payment)?;
            }
            self.db.execute(
                "INSERT INTO transaction_trash_events(trash_id,transaction_id,event) VALUES(?,?,'restored')",
                params![archive_id,id],
            )?;
            self.transaction(id)
        })
    }
}
