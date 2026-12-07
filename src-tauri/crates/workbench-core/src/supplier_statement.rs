use crate::{
    dates::real_date,
    validation::{safe_amount, stored_amount, Query},
    Core, CoreError, Result,
};
use rusqlite::types::Value as SqlValue;
use serde_json::{json, Value};

const MAX_ROWS: usize = 100_000;
const SCOPE_NOTE: &str = "合同欠款口径：采购按采购合同签订日期及合同总额计入；实际支出计付款、实际收入计退款。流水优先使用明确登记的材料商，否则沿用合同材料商。期初为开始日期前余额，期末=期初+本期采购-本期付款+本期退款；负数表示预付。材料报价、合同付款节点到期金额不计入本表。本表反映当前账本记录，不保留合同金额修改前的历史版本。";

struct Event {
    id: i64,
    date: String,
    kind: &'static str,
    amount: i128,
    project: String,
    number: String,
    contract: String,
    description: String,
    contract_id: Option<i64>,
    transaction_id: Option<i64>,
}
impl Event {
    fn delta(&self) -> i128 {
        if self.kind == "payment" {
            -self.amount
        } else {
            self.amount
        }
    }
}
fn text(row: &Value, key: &str) -> String {
    row[key].as_str().unwrap_or("").to_owned()
}

impl Core {
    pub(crate) fn supplier_statement(&self, id: i64, query: &Query) -> Result<Value> {
        let supplier = self.require("suppliers", id, false)?;
        let start = query
            .get("start_date")
            .and_then(Value::as_str)
            .ok_or_else(|| CoreError::new(400, "请选择对账开始日期"))?;
        let end = query
            .get("end_date")
            .and_then(Value::as_str)
            .ok_or_else(|| CoreError::new(400, "请选择对账结束日期"))?;
        if !real_date(start) || !real_date(end) || start > end {
            return Err(CoreError::new(
                400,
                "对账日期必须真实且开始日期不能晚于结束日期",
            ));
        }
        let project_id = query.get("project_id").and_then(Value::as_i64);
        let project_name = match project_id {
            Some(id) => text(&self.require("projects", id, false)?, "name"),
            None => "全部项目".into(),
        };
        let mut opening = 0i128;
        let mut events = Vec::new();
        let mut collect = |row: Value, purchase: bool| -> Result<()> {
            let date = text(&row, "event_date");
            if !real_date(&date) {
                return Err(CoreError::new(500, "数据库包含无效的对账日期"));
            }
            let amount = stored_amount(&row["amount"])?;
            if amount <= 0 {
                return Err(CoreError::new(500, "数据库包含非正整数金额"));
            }
            let kind = if purchase {
                "purchase"
            } else {
                match row["type"].as_str() {
                    Some("expense") => "payment",
                    Some("income") => "refund",
                    _ => return Err(CoreError::new(500, "数据库包含无效的流水类型")),
                }
            };
            let event = Event {
                id: row["id"]
                    .as_i64()
                    .ok_or_else(|| CoreError::new(500, "数据库包含无效的记录编号"))?,
                date,
                kind,
                amount,
                project: text(&row, "project_name"),
                number: text(&row, "contract_number"),
                contract: text(&row, "contract_name"),
                description: if purchase {
                    "采购合同签订".into()
                } else {
                    text(&row, "description")
                },
                contract_id: if purchase {
                    row["id"].as_i64()
                } else {
                    row["contract_id"].as_i64()
                },
                transaction_id: if purchase { None } else { row["id"].as_i64() },
            };
            if event.date.as_str() < start {
                opening += event.delta();
            } else {
                if events.len() >= MAX_ROWS {
                    return Err(CoreError::new(
                        413,
                        "对账明细超过十万条，请缩短日期范围或选择项目",
                    ));
                }
                events.push(event);
            }
            Ok(())
        };
        let mut params: Vec<SqlValue> = vec![id.into(), end.to_owned().into()];
        let project_clause = if let Some(id) = project_id {
            params.push(id.into());
            " AND c.project_id=?"
        } else {
            ""
        };
        self.for_each_row(&format!("SELECT c.id,c.amount,c.sign_date AS event_date,c.number AS contract_number,c.name AS contract_name,p.name AS project_name FROM contracts c JOIN projects p ON p.id=c.project_id WHERE c.supplier_id=? AND c.type='procurement' AND c.sign_date<=?{project_clause}"), &params, |row| collect(row, true))?;
        let mut params: Vec<SqlValue> = vec![id.into(), end.to_owned().into()];
        let project_clause = if let Some(id) = project_id {
            params.push(id.into());
            " AND t.project_id=?"
        } else {
            ""
        };
        self.for_each_row(&format!("SELECT t.id,t.amount,t.type,t.date AS event_date,t.note AS description,t.contract_id,c.number AS contract_number,c.name AS contract_name,p.name AS project_name FROM transactions t JOIN projects p ON p.id=t.project_id LEFT JOIN contracts c ON c.id=t.contract_id WHERE COALESCE(t.supplier_id,c.supplier_id)=? AND t.date<=?{project_clause}"), &params, |row| collect(row, false))?;
        events.sort_by(|a, b| {
            a.date
                .cmp(&b.date)
                .then_with(|| (a.kind != "purchase").cmp(&(b.kind != "purchase")))
                .then(a.id.cmp(&b.id))
        });
        let mut balance = opening;
        let (mut purchases, mut payments, mut refunds) = (0i128, 0i128, 0i128);
        let mut rows = Vec::with_capacity(events.len());
        for event in events {
            let (purchase, payment, refund) = match event.kind {
                "purchase" => {
                    purchases += event.amount;
                    (event.amount, 0, 0)
                }
                "payment" => {
                    payments += event.amount;
                    (0, event.amount, 0)
                }
                _ => {
                    refunds += event.amount;
                    (0, 0, event.amount)
                }
            };
            balance += event.delta();
            rows.push(json!({"id":event.id,"event_type":event.kind,"date":event.date,
                "project_name":event.project,"contract_number":event.number,"contract_name":event.contract,
                "description":event.description,"contract_id":event.contract_id,"transaction_id":event.transaction_id,
                "purchase_amount":safe_amount(purchase)?,"payment_amount":safe_amount(payment)?,
                "refund_amount":safe_amount(refund)?,"balance":safe_amount(balance)?}));
        }
        Ok(
            json!({"supplier":{"id":id,"name":supplier["name"],"contact":supplier["contact"],"phone":supplier["phone"]},
            "filters":{"start_date":start,"end_date":end,"project_id":project_id,"project_name":project_name},
            "summary":{"opening_balance":safe_amount(opening)?,"purchase_total":safe_amount(purchases)?,
                "payment_total":safe_amount(payments)?,"refund_total":safe_amount(refunds)?,"closing_balance":safe_amount(balance)?},
            "rows":rows,"scope_note":SCOPE_NOTE}),
        )
    }
}
