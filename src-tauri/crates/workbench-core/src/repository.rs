use crate::{
    dates::add_days,
    number, object_id, object_number, optional_id, sql_value,
    validation::{safe_amount, stored_amount, Object, Query, MAX_SAFE},
    Core, CoreError, Result,
};
use rusqlite::types::Value as SqlValue;
use serde_json::{json, Value};
use std::collections::HashMap;

pub(crate) const TRANSACTION_SELECT:&str="SELECT t.*, p.name AS project_name, c.name AS contract_name, s.name AS supplier_name, cp.name AS payment_name FROM transactions t JOIN projects p ON p.id=t.project_id LEFT JOIN contracts c ON c.id=t.contract_id LEFT JOIN suppliers s ON s.id=COALESCE(t.supplier_id,c.supplier_id) LEFT JOIN contract_payments cp ON cp.id=t.payment_id";
pub(crate) const CONTRACT_SELECT:&str="SELECT c.*, p.name AS project_name, s.name AS supplier_name FROM contracts c JOIN projects p ON p.id=c.project_id LEFT JOIN suppliers s ON s.id=c.supplier_id";
fn sum(rows: &[Value]) -> Result<i128> {
    rows.iter().try_fold(0i128, |total, row| {
        Ok(total + stored_amount(&row["amount"])?)
    })
}
fn where_transactions(query: &Query) -> Result<(String, Vec<SqlValue>)> {
    let mut clauses = vec![];
    let mut params = vec![];
    for key in [
        "project_id",
        "contract_id",
        "payment_id",
        "category",
        "type",
    ] {
        if let Some(value) = query.get(key) {
            clauses.push(format!("t.{key}=?"));
            params.push(sql_value(value)?);
        }
    }
    if let Some(value) = query.get("supplier_id") {
        clauses.push("COALESCE(t.supplier_id,c.supplier_id)=?".into());
        params.push(sql_value(value)?);
    }
    if let Some(month) = query.get("month").and_then(Value::as_str) {
        clauses.push("t.date>=? AND t.date<=?".into());
        params.push(format!("{month}-01").into());
        params.push(format!("{month}-31").into());
    }
    Ok((
        if clauses.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", clauses.join(" AND "))
        },
        params,
    ))
}
impl Core {
    pub(crate) fn delete_project(&self, id: i64) -> Result<()> {
        self.require("projects", id, false)?;
        if self.exists("SELECT 1 FROM contracts WHERE project_id=? UNION ALL SELECT 1 FROM transactions WHERE project_id=? LIMIT 1",&[id.into(),id.into()])?{return Err(CoreError::new(409,"项目已被合同或流水引用，无法删除"));}
        self.remove("projects", id)
    }
    pub(crate) fn transactions(&self, query: &Query) -> Result<Value> {
        let (clause, mut params) = where_transactions(query)?;
        let (total, summary) = self.transaction_totals(
            &format!("SELECT t.type,t.amount FROM transactions t LEFT JOIN contracts c ON c.id=t.contract_id{clause}"),
            &params,
        )?;
        let page = query.get("page").and_then(Value::as_i64).unwrap_or(1);
        let page_size = query.get("page_size").and_then(Value::as_i64).unwrap_or(50);
        let offset = (page as i128 - 1) * page_size as i128;
        if offset > MAX_SAFE as i128 {
            return Err(CoreError::new(400, "分页范围超出安全整数"));
        }
        params.push(page_size.into());
        params.push((offset as i64).into());
        let items = self.all(
            &format!(
                "{TRANSACTION_SELECT}{clause} ORDER BY t.date DESC,t.id DESC LIMIT ? OFFSET ?"
            ),
            &params,
        )?;
        Ok(json!({"items":items,"total":total,"summary":summary}))
    }
    pub(crate) fn transaction(&self, id: i64) -> Result<Value> {
        self.one(&format!("{TRANSACTION_SELECT} WHERE t.id=?"), &[id.into()])?
            .ok_or_else(|| CoreError::new(404, "流水不存在"))
    }
    pub(crate) fn normalize_transaction(
        &self,
        mut input: Object,
        excluding: Option<i64>,
    ) -> Result<Object> {
        self.require("projects", object_number(&input, "project_id"), true)?;
        if let Some(payment_id) = object_id(&input, "payment_id") {
            let payment = self.require("contract_payments", payment_id, true)?;
            let contract_id = number(&payment, "contract_id");
            if object_id(&input, "contract_id").is_some_and(|id| id != contract_id) {
                return Err(CoreError::new(400, "节点不属于指定合同"));
            }
            input.insert("contract_id".into(), json!(contract_id));
            let direction = if input["type"] == "income" {
                "receivable"
            } else {
                "payable"
            };
            if payment["direction"] != direction {
                return Err(CoreError::new(400, "节点收付方向与流水不符"));
            }
            let rows = self.all(
                "SELECT amount FROM transactions WHERE payment_id=? AND id<>?",
                &[payment_id.into(), excluding.unwrap_or(-1).into()],
            )?;
            if sum(&rows)? + object_number(&input, "amount") as i128
                > number(&payment, "amount") as i128
            {
                return Err(CoreError::new(400, "该付款节点剩余金额不足"));
            }
        }
        if let Some(contract_id) = object_id(&input, "contract_id") {
            let contract = self.require("contracts", contract_id, true)?;
            if object_number(&input, "project_id") != number(&contract, "project_id") {
                return Err(CoreError::new(400, "流水项目必须与合同项目一致"));
            }
            if let Some(supplier) = optional_id(&contract, "supplier_id") {
                if object_id(&input, "supplier_id").is_some_and(|id| id != supplier) {
                    return Err(CoreError::new(400, "流水材料商必须与合同材料商一致"));
                }
                input.insert("supplier_id".into(), json!(supplier));
            }
        }
        if let Some(id) = object_id(&input, "supplier_id") {
            self.require("suppliers", id, true)?;
        }
        Ok(input)
    }
    pub(crate) fn create_transaction(&self, input: Object) -> Result<Value> {
        let input = self.normalize_transaction(input, None)?;
        let id = self.insert("transactions", &input)?;
        if let Some(payment) = object_id(&input, "payment_id") {
            self.sync_payment(payment)?;
        }
        self.transaction(id)
    }
    pub(crate) fn update_transaction(&self, id: i64, input: Object) -> Result<Value> {
        let previous = self.require("transactions", id, false)?;
        let input = self.normalize_transaction(input, Some(id))?;
        self.update("transactions", id, &input)?;
        let old = optional_id(&previous, "payment_id");
        let new = object_id(&input, "payment_id");
        if let Some(payment) = old {
            self.sync_payment(payment)?;
        }
        if new != old {
            if let Some(payment) = new {
                self.sync_payment(payment)?;
            }
        }
        self.transaction(id)
    }
    pub(crate) fn delete_transaction(&self, id: i64) -> Result<()> {
        self.trash_transaction(id)
    }
    fn payment(&self, id: i64, day: Option<&str>) -> Result<Value> {
        let row = self.require("contract_payments", id, false)?;
        let rows = self.all(
            "SELECT amount,date FROM transactions WHERE payment_id=? ORDER BY date DESC,id DESC",
            &[id.into()],
        )?;
        let settled = sum(&rows)?;
        let actual_date = rows
            .first()
            .map(|row| row["date"].clone())
            .unwrap_or(Value::Null);
        self.payment_with_totals(row, settled, actual_date, day)
    }
    // The caller supplies date/id descending order, matching payment().
    fn payment_settlements(
        &self,
        sql: &str,
        params: &[SqlValue],
    ) -> Result<HashMap<i64, (i128, Value)>> {
        let mut settlements = HashMap::<i64, (i128, Value)>::new();
        self.for_each_row(sql, params, |row| {
            let entry = settlements
                .entry(number(&row, "payment_id"))
                .or_insert((0, row["date"].clone()));
            entry.0 += stored_amount(&row["amount"])?;
            Ok(())
        })?;
        Ok(settlements)
    }
    fn payment_with_totals(
        &self,
        mut row: Value,
        settled: i128,
        actual_date: Value,
        day: Option<&str>,
    ) -> Result<Value> {
        let remaining = stored_amount(&row["amount"])? - settled;
        let complete = remaining <= 0;
        let today = day.map(str::to_owned).unwrap_or_else(|| self.today());
        let status = if complete {
            if row["direction"] == "payable" {
                "paid"
            } else {
                "received"
            }
        } else if row["planned_date"].as_str().unwrap() < today.as_str() {
            "overdue"
        } else {
            "pending"
        };
        row["settled_amount"] = safe_amount(settled)?;
        row["remaining_amount"] = safe_amount(remaining)?;
        row["actual_date"] = if complete { actual_date } else { Value::Null };
        row["status"] = json!(status);
        Ok(row)
    }
    pub(crate) fn sync_payment(&self, id: i64) -> Result<()> {
        let payment = self.payment(id, None)?;
        self.execute(
            "UPDATE contract_payments SET status=?,actual_date=? WHERE id=?",
            &[
                sql_value(&payment["status"])?,
                sql_value(&payment["actual_date"])?,
                id.into(),
            ],
        )
    }
    fn contract_references(&self, input: &Object) -> Result<()> {
        self.require("projects", object_number(input, "project_id"), true)?;
        if let Some(id) = object_id(input, "supplier_id") {
            self.require("suppliers", id, true)?;
        }
        Ok(())
    }
    pub(crate) fn contracts(&self, query: &Query) -> Result<Value> {
        let mut clauses = vec![];
        let mut params = vec![];
        if let Some(q) = query
            .get("q")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            clauses.push(
                "(instr(c.name,?)>0 OR instr(c.number,?)>0 OR instr(c.counterparty,?)>0)"
                    .to_string(),
            );
            for _ in 0..3 {
                params.push(q.to_string().into());
            }
        }
        for key in ["type", "status", "project_id", "supplier_id"] {
            if let Some(value) = query.get(key) {
                clauses.push(format!("c.{key}=?"));
                params.push(sql_value(value)?);
            }
        }
        let clause = if clauses.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", clauses.join(" AND "))
        };
        let items = self.all(
            &format!("{CONTRACT_SELECT}{clause} ORDER BY c.id DESC"),
            &params,
        )?;
        Ok(json!({"total":items.len(),"items":items}))
    }
    fn contract(&self, id: i64) -> Result<Value> {
        self.one(&format!("{CONTRACT_SELECT} WHERE c.id=?"), &[id.into()])?
            .ok_or_else(|| CoreError::new(404, "合同不存在"))
    }
    pub(crate) fn contract_detail(&self, id: i64) -> Result<Value> {
        let mut contract = self.contract(id)?;
        let payment_rows = self.all(
            "SELECT * FROM contract_payments WHERE contract_id=? ORDER BY planned_date,id",
            &[id.into()],
        )?;
        let transactions = self.all(
            &format!("{TRANSACTION_SELECT} WHERE t.contract_id=? ORDER BY t.date DESC,t.id DESC"),
            &[id.into()],
        )?;
        // Legacy ledgers can link a payment without matching its contract_id.
        // Keep settlement based on payment_id, independently of the displayed transactions.
        let mut settlements = self.payment_settlements(
            "SELECT t.payment_id,t.amount,t.date FROM transactions t
             WHERE t.payment_id IN (SELECT id FROM contract_payments WHERE contract_id=?)
             ORDER BY t.date DESC,t.id DESC",
            &[id.into()],
        )?;
        let payments = payment_rows
            .into_iter()
            .map(|row| {
                let payment_id = number(&row, "id");
                let (settled, actual_date) = settlements
                    .remove(&payment_id)
                    .unwrap_or((0, Value::Null));
                self.payment_with_totals(row, settled, actual_date, None)
            })
            .collect::<Result<Vec<_>>>()?;
        let (mut received, mut paid, mut receivable, mut payable) = (0i128, 0i128, 0i128, 0i128);
        for transaction in &transactions {
            let amount = stored_amount(&transaction["amount"])?;
            if transaction["type"] == "income" {
                received += amount;
            } else {
                paid += amount;
            }
        }
        for payment in &payments {
            let amount = stored_amount(&payment["amount"])?;
            if payment["direction"] == "receivable" {
                receivable += amount;
            } else {
                payable += amount;
            }
        }
        if payments.is_empty() {
            if contract["type"] == "construction" {
                receivable = stored_amount(&contract["amount"])?;
            } else {
                payable = stored_amount(&contract["amount"])?;
            }
        }
        contract["summary"] = json!({"received":safe_amount(received)?,"paid":safe_amount(paid)?,"receivable_total":safe_amount(receivable)?,"payable_total":safe_amount(payable)?,"receivable_balance":safe_amount(receivable-received)?,"payable_balance":safe_amount(payable-paid)?});
        contract["payments"] = json!(payments);
        contract["transactions"] = json!(transactions);
        Ok(contract)
    }
    pub(crate) fn create_contract(&self, input: Object) -> Result<Value> {
        self.contract_references(&input)?;
        let id = self.insert("contracts", &input)?;
        self.contract(id)
    }
    pub(crate) fn update_contract(&self, id: i64, input: Object) -> Result<Value> {
        let previous = self.require("contracts", id, false)?;
        self.contract_references(&input)?;
        if (previous["project_id"]!=input["project_id"] || previous["supplier_id"]!=input["supplier_id"]) && self.exists("SELECT 1 FROM transactions WHERE contract_id=? OR payment_id IN (SELECT id FROM contract_payments WHERE contract_id=?) LIMIT 1",&[id.into(),id.into()])?{return Err(CoreError::new(400,"合同已有流水，不能修改项目或材料商；请先修正流水归属"));}
        self.update("contracts", id, &input)?;
        self.contract(id)
    }
    pub(crate) fn delete_contract(&self, id: i64) -> Result<()> {
        self.require("contracts", id, false)?;
        if self.exists("SELECT 1 FROM transactions WHERE contract_id=? OR payment_id IN (SELECT id FROM contract_payments WHERE contract_id=?) LIMIT 1",&[id.into(),id.into()])?{return Err(CoreError::new(409,"合同已有流水，无法删除"));}
        self.execute(
            "DELETE FROM contract_payments WHERE contract_id=?",
            &[id.into()],
        )?;
        self.remove("contracts", id)
    }
    pub(crate) fn create_payment(&self, contract_id: i64, mut input: Object) -> Result<Value> {
        self.require("contracts", contract_id, false)?;
        input.insert("contract_id".into(), json!(contract_id));
        let id = self.insert("contract_payments", &input)?;
        self.sync_payment(id)?;
        self.payment(id, None)
    }
    pub(crate) fn update_payment(&self, id: i64, input: Object) -> Result<Value> {
        let previous = self.require("contract_payments", id, false)?;
        let transactions = self.all(
            "SELECT amount FROM transactions WHERE payment_id=?",
            &[id.into()],
        )?;
        if !transactions.is_empty() && input["direction"] != previous["direction"] {
            return Err(CoreError::new(400, "节点已有流水，不能修改收付方向"));
        }
        if (object_number(&input, "amount") as i128) < sum(&transactions)? {
            return Err(CoreError::new(400, "计划金额不能小于已入账金额"));
        }
        self.update("contract_payments", id, &input)?;
        self.sync_payment(id)?;
        self.payment(id, None)
    }
    pub(crate) fn delete_payment(&self, id: i64) -> Result<()> {
        self.require("contract_payments", id, false)?;
        if self.exists(
            "SELECT 1 FROM transactions WHERE payment_id=? LIMIT 1",
            &[id.into()],
        )? {
            return Err(CoreError::new(409, "节点已有流水，无法删除"));
        }
        self.remove("contract_payments", id)
    }
    fn supplier_amounts(&self, id: i64) -> Result<Value> {
        let contracts = self.all(
            "SELECT amount FROM contracts WHERE supplier_id=? AND type='procurement'",
            &[id.into()],
        )?;
        let transactions=self.all("SELECT t.type,t.amount FROM transactions t LEFT JOIN contracts c ON c.id=t.contract_id WHERE COALESCE(t.supplier_id,c.supplier_id)=?",&[id.into()])?;
        let purchase = sum(&contracts)?;
        let mut paid = 0i128;
        for transaction in transactions {
            let amount = stored_amount(&transaction["amount"])?;
            paid += if transaction["type"] == "expense" {
                amount
            } else {
                -amount
            };
        }
        Ok(
            json!({"purchase_total":safe_amount(purchase)?,"paid_total":safe_amount(paid)?,"payable_balance":safe_amount(purchase-paid)?}),
        )
    }
    pub(crate) fn suppliers(&self, query: &Query) -> Result<Value> {
        let mut clauses = vec![];
        let mut params = vec![];
        if let Some(q) = query
            .get("q")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            clauses.push("(instr(s.name,?)>0 OR instr(s.category,?)>0)".to_string());
            params.push(q.to_string().into());
            params.push(q.to_string().into());
        }
        if let Some(category) = query.get("category") {
            clauses.push("instr(',' || s.category || ',', ',' || ? || ',')>0".into());
            params.push(sql_value(category)?);
        }
        if let Some(status) = query.get("status") {
            clauses.push("s.status=?".into());
            params.push(sql_value(status)?);
        }
        if let Some(favorite) = query.get("favorite") {
            clauses.push("s.is_favorite=?".into());
            params.push(favorite.as_str().unwrap().parse::<i64>().unwrap().into());
        }
        let clause = if clauses.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", clauses.join(" AND "))
        };
        let mut items = self.all(
            &format!("SELECT s.* FROM suppliers s{clause} ORDER BY s.is_favorite DESC,s.id DESC"),
            &params,
        )?;
        if items.is_empty() {
            return Ok(json!({"total":0,"items":items}));
        }
        // Filter before decoding amounts: corrupt data for an unselected supplier
        // must not prevent a narrower search. Stream rows and accumulate in i128
        // rather than keeping the ledger in memory or risking SQLite SUM overflow.
        let selected = format!("WITH selected_suppliers AS (SELECT s.id FROM suppliers s{clause})");
        let mut amounts = HashMap::<i64, (i128, i128)>::with_capacity(items.len());
        self.for_each_row(
            &format!("{selected} SELECT c.supplier_id,c.amount FROM contracts c WHERE c.type='procurement' AND c.supplier_id IN (SELECT id FROM selected_suppliers)"),
            &params,
            |row| {
                amounts.entry(number(&row, "supplier_id")).or_default().0 +=
                    stored_amount(&row["amount"])?;
                Ok(())
            },
        )?;
        self.for_each_row(
            &format!("{selected} SELECT COALESCE(t.supplier_id,c.supplier_id) AS supplier_id,t.type,t.amount FROM transactions t LEFT JOIN contracts c ON c.id=t.contract_id WHERE COALESCE(t.supplier_id,c.supplier_id) IN (SELECT id FROM selected_suppliers)"),
            &params,
            |row| {
                let amount = stored_amount(&row["amount"])?;
                amounts.entry(number(&row, "supplier_id")).or_default().1 +=
                    if row["type"] == "expense" { amount } else { -amount };
                Ok(())
            },
        )?;
        for item in &mut items {
            let (purchase, paid) = amounts
                .get(&number(item, "id"))
                .copied()
                .unwrap_or_default();
            let totals = json!({"purchase_total":safe_amount(purchase)?,"paid_total":safe_amount(paid)?,"payable_balance":safe_amount(purchase-paid)?});
            item.as_object_mut()
                .unwrap()
                .extend(totals.as_object().unwrap().clone());
        }
        Ok(json!({"total":items.len(),"items":items}))
    }
    pub(crate) fn supplier(&self, id: i64) -> Result<Value> {
        let mut row = self.require("suppliers", id, false)?;
        row.as_object_mut()
            .unwrap()
            .extend(self.supplier_amounts(id)?.as_object().unwrap().clone());
        Ok(row)
    }
    pub(crate) fn supplier_detail(&self, id: i64) -> Result<Value> {
        let mut supplier = self.supplier(id)?;
        let mut query = Query::new();
        query.insert("supplier_id".into(), json!(id));
        supplier["contracts"] = self.contracts(&query)?["items"].clone();
        supplier["transactions"]=json!(self.all(&format!("{TRANSACTION_SELECT} WHERE COALESCE(t.supplier_id,c.supplier_id)=? ORDER BY t.date DESC,t.id DESC"),&[id.into()])?);
        supplier["summary"] = json!({"purchase_total":supplier["purchase_total"],"paid_total":supplier["paid_total"],"payable_balance":supplier["payable_balance"]});
        Ok(supplier)
    }
    pub(crate) fn delete_supplier(&self, id: i64) -> Result<()> {
        self.require("suppliers", id, false)?;
        if self.exists(
            "SELECT 1 FROM material_prices WHERE supplier_id=? LIMIT 1",
            &[id.into()],
        )? {
            return Err(CoreError::new(409, "材料商已有报价记录，无法删除"));
        }
        if self.exists("SELECT 1 FROM contracts WHERE supplier_id=? UNION ALL SELECT 1 FROM transactions WHERE supplier_id=? LIMIT 1",&[id.into(),id.into()])?{return Err(CoreError::new(409,"材料商已被合同或流水引用，无法删除"));}
        self.remove("suppliers", id)
    }
    pub(crate) fn dashboard(&self, override_day: Option<&str>) -> Result<Value> {
        let day = override_day
            .map(str::to_owned)
            .unwrap_or_else(|| self.today());
        let month = &day[..7];
        let mut query = Query::new();
        query.insert("month".into(), json!(month));
        let (clause, params) = where_transactions(&query)?;
        let (_, month_summary) = self.transaction_totals(
            &format!("SELECT t.type,t.amount FROM transactions t LEFT JOIN contracts c ON c.id=t.contract_id{clause}"),
            &params,
        )?;
        let recent = self.all(
            &format!("{TRANSACTION_SELECT} ORDER BY t.date DESC,t.id DESC LIMIT 5"),
            &[],
        )?;
        let contracts=self.all("SELECT * FROM contracts WHERE status='active' AND end_date>=? AND end_date<=? ORDER BY end_date,id",&[day.clone().into(),add_days(&day,30).into()])?;
        let expiring=contracts.iter().map(|c|json!({"contract_id":c["id"],"contract_name":c["name"],"counterparty":c["counterparty"],"amount":c["amount"],"date":c["end_date"],"status":c["status"]})).collect::<Vec<_>>();
        let rows = self.all(
            "SELECT p.*,c.name AS contract_name,c.counterparty,c.project_id,c.supplier_id
             FROM contract_payments p
             JOIN contracts c ON c.id=p.contract_id
             WHERE c.status='active' AND p.planned_date<=?
             ORDER BY p.planned_date,p.id",
            &[add_days(&day, 7).into()],
        )?;
        let mut settlements = self.payment_settlements(
            "SELECT t.payment_id,t.amount,t.date
             FROM transactions t
             JOIN contract_payments p ON p.id=t.payment_id
             JOIN contracts c ON c.id=p.contract_id
             WHERE c.status='active' AND p.planned_date<=?
             ORDER BY t.date DESC,t.id DESC",
            &[add_days(&day, 7).into()],
        )?;
        let (mut payable, mut receivable) = (vec![], vec![]);
        for row in rows {
            let payment_id = number(&row, "id");
            let (settled, actual_date) = settlements
                .remove(&payment_id)
                .unwrap_or((0, Value::Null));
            let payment = self.payment_with_totals(row.clone(), settled, actual_date, Some(&day))?;
            if number(&payment, "remaining_amount") <= 0 {
                continue;
            }
            let reminder = json!({"contract_id":row["contract_id"],"contract_name":row["contract_name"],"counterparty":row["counterparty"],"amount":payment["remaining_amount"],"date":payment["planned_date"],"status":payment["status"],"payment_id":row["id"],"project_id":row["project_id"],"supplier_id":row["supplier_id"],"direction":row["direction"]});
            if row["direction"] == "payable" {
                payable.push(reminder);
            } else {
                receivable.push(reminder);
            }
        }
        Ok(
            json!({"today":day,"month":month,"summary":month_summary,"recent_transactions":recent,"reminders":{"expiring":expiring,"payable":payable,"receivable":receivable},"suppliers":self.suppliers(&Query::new())?["items"]}),
        )
    }
}
