use crate::{
    number, optional_id,
    repository::CONTRACT_SELECT,
    validation::{safe_amount, stored_amount},
    Core, CoreError, Result,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

const CATEGORIES: [&str; 5] = ["工程款", "材料款", "人工费", "办公费", "其他"];

fn overflow() -> CoreError {
    CoreError::new(409, "汇总金额超出安全整数范围，请缩小查询范围")
}
fn add(total: &mut i128, amount: i128) -> Result<()> {
    *total = total.checked_add(amount).ok_or_else(overflow)?;
    Ok(())
}
fn difference(left: i128, right: i128) -> Result<i128> {
    left.checked_sub(right).ok_or_else(overflow)
}

#[derive(Default)]
struct Actual {
    income: i128,
    expense: i128,
    count: i128,
}
impl Actual {
    fn record(&mut self, income: bool, amount: i128) -> Result<()> {
        add(
            if income {
                &mut self.income
            } else {
                &mut self.expense
            },
            amount,
        )?;
        add(&mut self.count, 1)
    }
    fn summary(&self) -> Result<Value> {
        Ok(json!({
            "income": safe_amount(self.income)?,
            "expense": safe_amount(self.expense)?,
            "balance": safe_amount(difference(self.income, self.expense)?)?,
        }))
    }
}

#[derive(Default)]
struct ContractAnalysis {
    actual: Actual,
    pending_receivable: i128,
    pending_payable: i128,
    payment_count: i128,
    unallocated_count: i128,
}

#[derive(Default)]
struct Pending {
    receivable: i128,
    payable: i128,
    overdue_receivable: i128,
    overdue_payable: i128,
    receivable_count: i128,
    payable_count: i128,
    unscheduled_contracts: i128,
    unallocated_transactions: i128,
}
impl Pending {
    fn json(&self) -> Result<Value> {
        Ok(json!({
            "receivable": safe_amount(self.receivable)?,
            "payable": safe_amount(self.payable)?,
            "overdue_receivable": safe_amount(self.overdue_receivable)?,
            "overdue_payable": safe_amount(self.overdue_payable)?,
            "receivable_count": safe_amount(self.receivable_count)?,
            "payable_count": safe_amount(self.payable_count)?,
            "unscheduled_contracts": safe_amount(self.unscheduled_contracts)?,
            "unallocated_transactions": safe_amount(self.unallocated_transactions)?,
        }))
    }
}

impl Core {
    pub(crate) fn project_analysis(&self, id: i64) -> Result<Value> {
        // Four bounded reads share one snapshot. Neither SQL SUM nor per-contract
        // queries are used: cents remain checked wide integers until JSON output.
        let snapshot = self.db.unchecked_transaction()?;
        let project = self.require("projects", id, false)?;
        let mut contracts = self.all(
            &format!("{CONTRACT_SELECT} WHERE c.project_id=? ORDER BY c.id DESC"),
            &[id.into()],
        )?;
        let payments = self.all(
            "SELECT cp.id,cp.contract_id,cp.direction,cp.amount,cp.planned_date FROM contract_payments cp JOIN contracts c ON c.id=cp.contract_id WHERE c.project_id=?",
            &[id.into()],
        )?;
        // Include historical linked rows even if their project/contract ownership
        // disagrees. Each projection below still uses its own explicit relation.
        let transactions = self.all(
            "SELECT t.date,t.type,t.amount,t.category,t.project_id,t.contract_id,t.payment_id FROM transactions t WHERE t.project_id=? OR t.contract_id IN (SELECT id FROM contracts WHERE project_id=?) OR t.payment_id IN (SELECT cp.id FROM contract_payments cp JOIN contracts c ON c.id=cp.contract_id WHERE c.project_id=?)",
            &[id.into(), id.into(), id.into()],
        )?;
        let mut contract_totals: HashMap<i64, ContractAnalysis> = contracts
            .iter()
            .map(|contract| (number(contract, "id"), ContractAnalysis::default()))
            .collect();
        let mut settled: HashMap<i64, i128> = payments
            .iter()
            .map(|payment| (number(payment, "id"), 0))
            .collect();
        let mut actual = Actual::default();
        let mut categories = [(0i128, 0i128); 5];
        let mut monthly: BTreeMap<&str, Actual> = BTreeMap::new();
        let mut pending = Pending::default();
        for transaction in &transactions {
            let amount = stored_amount(&transaction["amount"])?;
            let income = transaction["type"] == "income";
            let contract_id = optional_id(transaction, "contract_id");
            let payment_id = optional_id(transaction, "payment_id");
            if number(transaction, "project_id") == id {
                actual.record(income, amount)?;
                let month = transaction["date"]
                    .as_str()
                    .and_then(|date| date.get(..7))
                    .filter(|month| crate::dates::real_month(month))
                    .ok_or_else(|| CoreError::new(500, "数据库包含无效日期"))?;
                monthly.entry(month).or_default().record(income, amount)?;
                if !income {
                    let category = CATEGORIES
                        .iter()
                        .position(|category| transaction["category"] == *category)
                        .ok_or_else(|| CoreError::new(500, "数据库包含无效收支类别"))?;
                    add(&mut categories[category].0, amount)?;
                    add(&mut categories[category].1, 1)?;
                }
                if contract_id.is_some() && payment_id.is_none() {
                    add(&mut pending.unallocated_transactions, 1)?;
                }
            }
            if let Some(contract) = contract_id.and_then(|id| contract_totals.get_mut(&id)) {
                contract.actual.record(income, amount)?;
                if payment_id.is_none() {
                    add(&mut contract.unallocated_count, 1)?;
                }
            }
            if let Some(total) = payment_id.and_then(|id| settled.get_mut(&id)) {
                add(total, amount)?;
            }
        }
        let today = self.today();
        for payment in &payments {
            let amount = stored_amount(&payment["amount"])?;
            let remaining = difference(amount, settled[&number(payment, "id")])?.max(0);
            let contract = contract_totals
                .get_mut(&number(payment, "contract_id"))
                .expect("payment query only selects project contracts");
            add(&mut contract.payment_count, 1)?;
            if remaining == 0 {
                continue;
            }
            let overdue = payment["planned_date"].as_str().unwrap_or("") < today.as_str();
            if payment["direction"] == "receivable" {
                add(&mut contract.pending_receivable, remaining)?;
                add(&mut pending.receivable, remaining)?;
                add(&mut pending.receivable_count, 1)?;
                if overdue {
                    add(&mut pending.overdue_receivable, remaining)?;
                }
            } else {
                add(&mut contract.pending_payable, remaining)?;
                add(&mut pending.payable, remaining)?;
                add(&mut pending.payable_count, 1)?;
                if overdue {
                    add(&mut pending.overdue_payable, remaining)?;
                }
            }
        }
        for contract in &mut contracts {
            let totals = &contract_totals[&number(contract, "id")];
            if totals.payment_count == 0 {
                add(&mut pending.unscheduled_contracts, 1)?;
            }
            contract["received"] = safe_amount(totals.actual.income)?;
            contract["paid"] = safe_amount(totals.actual.expense)?;
            contract["pending_receivable"] = safe_amount(totals.pending_receivable)?;
            contract["pending_payable"] = safe_amount(totals.pending_payable)?;
            contract["payment_count"] = safe_amount(totals.payment_count)?;
            contract["unallocated_count"] = safe_amount(totals.unallocated_count)?;
        }
        let expense_categories = CATEGORIES
            .iter()
            .zip(categories)
            .map(|(category, (amount, count))| {
                Ok(json!({"category": category, "amount": safe_amount(amount)?, "count": safe_amount(count)?}))
            })
            .collect::<Result<Vec<_>>>()?;
        let monthly = monthly
            .iter()
            .rev()
            .map(|(month, actual)| {
                let mut row = actual.summary()?;
                row["month"] = json!(month);
                row["count"] = safe_amount(actual.count)?;
                Ok(row)
            })
            .collect::<Result<Vec<_>>>()?;
        let response = json!({
            "project": project,
            "summary": actual.summary()?,
            "transaction_count": safe_amount(actual.count)?,
            "expense_categories": expense_categories,
            "monthly": monthly,
            "pending": pending.json()?,
            "contracts": contracts,
        });
        snapshot.commit()?;
        Ok(response)
    }
}
