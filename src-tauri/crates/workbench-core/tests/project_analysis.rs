use serde_json::{json, Value};
use tempfile::TempDir;
use workbench_core::Core;

const TODAY: &str = "2026-12-06";
const MAX_SAFE: i64 = 9_007_199_254_740_991;

fn setup() -> (TempDir, Core) {
    let directory = tempfile::tempdir().unwrap();
    let core = Core::open(
        ":memory:",
        directory.path().join("uploads"),
        Some(TODAY.into()),
    )
    .unwrap();
    (directory, core)
}
fn call(core: &mut Core, method: &str, path: &str, body: Value) -> Value {
    core.request(method, path, (!body.is_null()).then_some(body))
        .unwrap_or_else(|error| panic!("{method} {path}: {error:?}"))
}
fn project(core: &mut Core, name: &str) -> Value {
    call(
        core,
        "POST",
        "/projects",
        json!({"name": name, "location": "测试工地"}),
    )
}
fn contract(
    core: &mut Core,
    project: i64,
    supplier: Option<i64>,
    name: &str,
    status: &str,
) -> Value {
    call(
        core,
        "POST",
        "/contracts",
        json!({
            "number": name, "name": name, "type": "procurement", "counterparty": "材料商",
            "amount": 10000, "sign_date": TODAY, "start_date": TODAY, "end_date": "2027-01-01",
            "project_id": project, "supplier_id": supplier, "status": status,
        }),
    )
}
fn payment(core: &mut Core, contract: i64, direction: &str, amount: i64, date: &str) -> i64 {
    call(
        core,
        "POST",
        &format!("/contracts/{contract}/payments"),
        json!({
            "name": "分期节点", "direction": direction, "amount": amount, "planned_date": date,
        }),
    )["id"]
        .as_i64()
        .unwrap()
}
fn tx(project: i64, direction: &str, amount: i64, category: &str, date: &str) -> Value {
    json!({"project_id": project, "type": direction, "amount": amount, "category": category, "date": date})
}
fn linked_tx(
    project: i64,
    contract: i64,
    payment: Option<i64>,
    direction: &str,
    amount: i64,
) -> Value {
    let mut input = tx(project, direction, amount, "材料款", TODAY);
    input["contract_id"] = json!(contract);
    input["payment_id"] = json!(payment);
    input
}
fn analysis(core: &mut Core, project: i64) -> Value {
    call(
        core,
        "GET",
        &format!("/projects/{project}/analysis"),
        Value::Null,
    )
}
fn assert_status(core: &mut Core, method: &str, path: &str, status: u16) {
    let error = core.request(method, path, None).unwrap_err();
    assert_eq!(error.status, status, "{method} {path}: {error:?}");
}
fn zero_pending() -> Value {
    json!({"receivable": 0, "payable": 0, "overdue_receivable": 0, "overdue_payable": 0,
        "receivable_count": 0, "payable_count": 0, "unscheduled_contracts": 0, "unallocated_transactions": 0})
}

#[test]
fn empty_project_has_exact_complete_shape_and_route_is_strict() {
    let (_directory, mut core) = setup();
    assert_status(&mut core, "GET", "/projects/1/analysis", 404);
    let p = project(&mut core, "空项目");
    let id = p["id"].as_i64().unwrap();
    assert_eq!(
        analysis(&mut core, id),
        json!({
            "project": p,
            "summary": {"income": 0, "expense": 0, "balance": 0}, "transaction_count": 0,
            "expense_categories": [
                {"category": "工程款", "amount": 0, "count": 0},
                {"category": "材料款", "amount": 0, "count": 0},
                {"category": "人工费", "amount": 0, "count": 0},
                {"category": "办公费", "amount": 0, "count": 0},
                {"category": "其他", "amount": 0, "count": 0}
            ], "monthly": [], "pending": zero_pending(), "contracts": []
        })
    );
    for query in [
        "page=1",
        "page_size=20",
        "month=2026-12",
        "category=材料款",
        "project_id=1",
        "today=2026-12-06",
        "unexpected=",
        "x=1&x=2",
        "=1",
    ] {
        assert_status(
            &mut core,
            "GET",
            &format!("/projects/{id}/analysis?{query}"),
            400,
        );
    }
    for path in [
        "/projects/0/analysis",
        "/projects/01/analysis",
        "/projects/9007199254740992/analysis",
        "/projects/abc/analysis",
    ] {
        assert_status(&mut core, "GET", path, 400);
    }
    for method in ["POST", "PUT", "DELETE"] {
        assert_status(&mut core, method, &format!("/projects/{id}/analysis"), 404);
    }
    assert_status(
        &mut core,
        "GET",
        &format!("/projects/{id}/analysis/extra"),
        404,
    );
    assert_status(&mut core, "GET", "/projects/9999/analysis", 404);
}

#[test]
fn all_actuals_and_occupied_months_are_included_beyond_a_ledger_page() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "跨年项目")["id"].as_i64().unwrap();
    let other = project(&mut core, "隔离项目")["id"].as_i64().unwrap();
    for index in 0..25 {
        let date = format!("{}-{:02}-15", 2024 + index / 12, index % 12 + 1);
        call(
            &mut core,
            "POST",
            "/transactions",
            tx(p, "income", 100, "材料款", &date),
        );
        call(
            &mut core,
            "POST",
            "/transactions",
            tx(p, "expense", 40, "材料款", &date),
        );
    }
    for (category, amount) in [("工程款", 7), ("人工费", 11), ("办公费", 13), ("其他", 17)]
    {
        call(
            &mut core,
            "POST",
            "/transactions",
            tx(p, "expense", amount, category, "2026-01-31"),
        );
    }
    call(
        &mut core,
        "POST",
        "/transactions",
        tx(other, "expense", 9999, "其他", TODAY),
    );
    let ledger = call(
        &mut core,
        "GET",
        &format!("/projects/{p}/ledger?page=2&page_size=20&month=2026-01"),
        Value::Null,
    );
    assert_eq!(ledger["items"].as_array().unwrap().len(), 0);
    let result = analysis(&mut core, p);
    assert_eq!(result["transaction_count"], 54);
    assert_eq!(
        result["summary"],
        json!({"income": 2500, "expense": 1048, "balance": 1452})
    );
    assert_eq!(
        result["expense_categories"],
        json!([
            {"category": "工程款", "amount": 7, "count": 1},
            {"category": "材料款", "amount": 1000, "count": 25},
            {"category": "人工费", "amount": 11, "count": 1},
            {"category": "办公费", "amount": 13, "count": 1},
            {"category": "其他", "amount": 17, "count": 1}
        ])
    );
    let months = result["monthly"].as_array().unwrap();
    assert_eq!(months.len(), 25);
    assert_eq!(
        months[0],
        json!({"month": "2026-01", "income": 100, "expense": 88, "balance": 12, "count": 6})
    );
    assert_eq!(
        months[24],
        json!({"month": "2024-01", "income": 100, "expense": 40, "balance": 60, "count": 2})
    );
    assert!(months
        .windows(2)
        .all(|pair| pair[0]["month"].as_str() > pair[1]["month"].as_str()));
    assert_eq!(result["pending"], zero_pending());
}

#[test]
fn pending_uses_actual_node_links_and_recomputes_after_edit_move_and_delete() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "分期项目")["id"].as_i64().unwrap();
    let c = contract(&mut core, p, None, "分期合同", "active")["id"]
        .as_i64()
        .unwrap();
    let receivable = payment(&mut core, c, "receivable", 1000, "2026-12-05");
    let due_today = payment(&mut core, c, "payable", 500, TODAY);
    let future = payment(&mut core, c, "payable", 800, "2026-12-07");
    let settled_past = payment(&mut core, c, "payable", 200, "2026-12-05");
    let receipt = call(
        &mut core,
        "POST",
        "/transactions",
        linked_tx(p, c, Some(receivable), "income", 400),
    );
    let partial = call(
        &mut core,
        "POST",
        "/transactions",
        linked_tx(p, c, Some(due_today), "expense", 100),
    );
    call(
        &mut core,
        "POST",
        "/transactions",
        linked_tx(p, c, Some(settled_past), "expense", 200),
    );
    call(
        &mut core,
        "POST",
        "/transactions",
        linked_tx(p, c, None, "income", 900),
    );
    call(
        &mut core,
        "POST",
        "/transactions",
        linked_tx(p, c, None, "expense", 700),
    );
    // Cached states/actual dates never settle nodes: only actual linked transactions do.
    core.connection()
        .execute(
            "UPDATE contract_payments SET status='received',actual_date='2026-12-01'",
            [],
        )
        .unwrap();
    let result = analysis(&mut core, p);
    assert_eq!(
        result["summary"],
        json!({"income": 1300, "expense": 1000, "balance": 300})
    );
    assert_eq!(
        result["pending"],
        json!({"receivable": 600, "payable": 1200,
        "overdue_receivable": 600, "overdue_payable": 0, "receivable_count": 1, "payable_count": 2,
        "unscheduled_contracts": 0, "unallocated_transactions": 2})
    );
    assert_eq!(result["contracts"][0]["received"], 1300);
    assert_eq!(result["contracts"][0]["paid"], 1000);
    assert_eq!(result["contracts"][0]["payment_count"], 4);
    assert_eq!(result["contracts"][0]["unallocated_count"], 2);
    call(
        &mut core,
        "PUT",
        &format!("/transactions/{}", receipt["id"]),
        linked_tx(p, c, Some(receivable), "income", 1000),
    );
    call(
        &mut core,
        "PUT",
        &format!("/transactions/{}", partial["id"]),
        linked_tx(p, c, Some(future), "expense", 250),
    );
    let result = analysis(&mut core, p);
    assert_eq!(result["pending"]["receivable"], 0);
    assert_eq!(result["pending"]["receivable_count"], 0);
    assert_eq!(result["pending"]["overdue_receivable"], 0);
    assert_eq!(result["pending"]["payable"], 1050);
    assert_eq!(result["contracts"][0]["paid"], 1150);
    call(
        &mut core,
        "DELETE",
        &format!("/transactions/{}", receipt["id"]),
        Value::Null,
    );
    call(
        &mut core,
        "DELETE",
        &format!("/transactions/{}", partial["id"]),
        Value::Null,
    );
    let result = analysis(&mut core, p);
    assert_eq!(result["pending"]["receivable"], 1000);
    assert_eq!(result["pending"]["overdue_receivable"], 1000);
    assert_eq!(result["pending"]["payable"], 1300);
    assert_eq!(result["pending"]["payable_count"], 2);
    assert_eq!(result["transaction_count"], 3);
    assert_eq!(result["contracts"][0]["received"], 900);
    assert_eq!(result["contracts"][0]["paid"], 900);
}

#[test]
fn all_contract_statuses_join_names_count_unscheduled_and_never_infer_from_contract_amount() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "所有合同项目")["id"].as_i64().unwrap();
    let other = project(&mut core, "其他项目")["id"].as_i64().unwrap();
    let supplier = call(&mut core, "POST", "/suppliers", json!({"name": "甲材料商"}))["id"]
        .as_i64()
        .unwrap();
    let unscheduled = contract(&mut core, p, Some(supplier), "未排节点合同", "active");
    let completed = contract(&mut core, p, None, "已完成合同", "completed");
    let terminated = contract(&mut core, p, None, "已终止合同", "terminated");
    let other_c = contract(&mut core, other, None, "其他合同", "active")["id"]
        .as_i64()
        .unwrap();
    payment(&mut core, other_c, "payable", 9999, "2026-01-01");
    let completed_id = completed["id"].as_i64().unwrap();
    let terminated_id = terminated["id"].as_i64().unwrap();
    payment(&mut core, completed_id, "receivable", 450, "2026-12-05");
    payment(&mut core, terminated_id, "payable", 650, "2026-12-05");
    let unscheduled_id = unscheduled["id"].as_i64().unwrap();
    call(
        &mut core,
        "POST",
        "/transactions",
        linked_tx(p, unscheduled_id, None, "expense", 300),
    );
    call(
        &mut core,
        "POST",
        "/transactions",
        linked_tx(p, unscheduled_id, None, "income", 50),
    );
    call(
        &mut core,
        "POST",
        "/transactions",
        tx(p, "expense", 90, "人工费", TODAY),
    );
    let result = analysis(&mut core, p);
    let mut expected_unscheduled = unscheduled;
    for (key, value) in [
        ("received", 50),
        ("paid", 300),
        ("pending_receivable", 0),
        ("pending_payable", 0),
        ("payment_count", 0),
        ("unallocated_count", 2),
    ] {
        expected_unscheduled[key] = json!(value);
    }
    assert_eq!(result["contracts"][2], expected_unscheduled);
    assert_eq!(result["contracts"][2]["supplier_name"], "甲材料商");
    assert_eq!(result["contracts"][2]["project_name"], "所有合同项目");
    assert!(result["contracts"][0]["supplier_name"].is_null());
    assert_eq!(result["contracts"][0]["id"], terminated_id);
    assert_eq!(result["contracts"][0]["status"], "terminated");
    assert_eq!(result["contracts"][1]["id"], completed_id);
    assert_eq!(result["contracts"][1]["status"], "completed");
    assert_eq!(result["contracts"].as_array().unwrap().len(), 3);
    assert_eq!(
        result["pending"],
        json!({"receivable": 450, "payable": 650,
        "overdue_receivable": 450, "overdue_payable": 650, "receivable_count": 1, "payable_count": 1,
        "unscheduled_contracts": 1, "unallocated_transactions": 2})
    );
    assert_eq!(
        result["summary"],
        json!({"income": 50, "expense": 390, "balance": -340})
    );
}

#[test]
fn linked_actuals_use_their_explicit_relation_and_over_settlement_is_clamped() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "主项目")["id"].as_i64().unwrap();
    let other = project(&mut core, "历史归属项目")["id"].as_i64().unwrap();
    let c = contract(&mut core, p, None, "主合同", "active")["id"]
        .as_i64()
        .unwrap();
    let node = payment(&mut core, c, "payable", 100, "2026-12-05");
    // A legacy inconsistent row still settles the linked node and contributes to
    // its explicit contract, without changing the project's actual cash flow.
    core.connection().execute(
        "INSERT INTO transactions(date,type,amount,category,project_id,contract_id,payment_id) VALUES(?1,'expense',150,'材料款',?2,?3,?4)",
        rusqlite::params![TODAY, other, c, node],
    ).unwrap();
    let result = analysis(&mut core, p);
    assert_eq!(
        result["summary"],
        json!({"income": 0, "expense": 0, "balance": 0})
    );
    assert_eq!(result["transaction_count"], 0);
    assert_eq!(result["monthly"], json!([]));
    assert_eq!(result["pending"], zero_pending());
    assert_eq!(result["contracts"][0]["paid"], 150);
    assert_eq!(result["contracts"][0]["pending_payable"], 0);
    assert_eq!(result["contracts"][0]["payment_count"], 1);
}

#[test]
fn exact_safe_boundary_is_preserved_and_unsafe_actual_and_pending_totals_fail() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "安全边界项目")["id"].as_i64().unwrap();
    // Seed safe integer cents directly to avoid a 1001-request fixture. One-cent
    // changes distinguish the last safe integer total from the first unsafe one.
    core.connection()
        .execute_batch("PRAGMA ignore_check_constraints=ON")
        .unwrap();
    core.connection().execute(
        "INSERT INTO transactions(date,type,amount,category,project_id) VALUES(?1,'income',?2,'工程款',?3)",
        rusqlite::params![TODAY, MAX_SAFE - 1, p],
    ).unwrap();
    let one = call(
        &mut core,
        "POST",
        "/transactions",
        tx(p, "income", 1, "工程款", TODAY),
    );
    let result = analysis(&mut core, p);
    assert_eq!(result["summary"]["income"].as_i64(), Some(MAX_SAFE));
    assert_eq!(result["monthly"][0]["balance"].as_i64(), Some(MAX_SAFE));
    call(
        &mut core,
        "POST",
        "/transactions",
        tx(p, "income", 1, "工程款", TODAY),
    );
    assert_status(&mut core, "GET", &format!("/projects/{p}/analysis"), 409);
    core.connection()
        .execute(
            "DELETE FROM transactions WHERE id<>?1",
            [one["id"].as_i64().unwrap()],
        )
        .unwrap();
    let c = contract(&mut core, p, None, "待付边界合同", "active")["id"]
        .as_i64()
        .unwrap();
    core.connection().execute(
        "INSERT INTO contract_payments(contract_id,direction,amount,planned_date) VALUES(?1,'payable',?2,'2026-12-05')",
        rusqlite::params![c, MAX_SAFE],
    ).unwrap();
    assert_eq!(
        analysis(&mut core, p)["pending"]["payable"].as_i64(),
        Some(MAX_SAFE)
    );
    let extra_node = payment(&mut core, c, "payable", 1, TODAY);
    assert_status(&mut core, "GET", &format!("/projects/{p}/analysis"), 409);
    let c2 = contract(&mut core, p, None, "第二待付合同", "completed")["id"]
        .as_i64()
        .unwrap();
    core.connection()
        .execute(
            "UPDATE contract_payments SET contract_id=?1 WHERE id=?2",
            rusqlite::params![c2, extra_node],
        )
        .unwrap();
    // Each contract is safe independently, but the project's combined pending is not.
    assert_status(&mut core, "GET", &format!("/projects/{p}/analysis"), 409);
    // Failed read aggregation rolls its read transaction back and remains usable.
    core.connection()
        .execute("DELETE FROM contract_payments WHERE amount=1", [])
        .unwrap();
    assert_eq!(
        analysis(&mut core, p)["pending"]["payable"].as_i64(),
        Some(MAX_SAFE)
    );
}

#[test]
fn unsafe_stored_values_are_rejected_without_floating_point_rounding() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "损坏值项目")["id"].as_i64().unwrap();
    core.connection()
        .execute_batch("PRAGMA ignore_check_constraints=ON")
        .unwrap();
    for amount in [
        rusqlite::types::Value::Integer(MAX_SAFE + 1),
        rusqlite::types::Value::Real(1.5),
    ] {
        core.connection()
            .execute("DELETE FROM transactions", [])
            .unwrap();
        core.connection().execute(
            "INSERT INTO transactions(date,type,amount,category,project_id) VALUES(?1,'expense',?2,'其他',?3)",
            rusqlite::params![TODAY, amount, p],
        ).unwrap();
        assert_status(&mut core, "GET", &format!("/projects/{p}/analysis"), 500);
    }
}
