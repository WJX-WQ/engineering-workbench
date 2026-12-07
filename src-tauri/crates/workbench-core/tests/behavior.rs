use serde_json::{json, Value};
use tempfile::TempDir;
use workbench_core::{Core, CoreError, MAX_UPLOAD_BYTES, SUPPORTED_SCHEMA_VERSION};
const TODAY: &str = "2026-12-02";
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
    core.request(method, path, if body.is_null() { None } else { Some(body) })
        .unwrap_or_else(|error| panic!("{method} {path}: {error:?}"))
}
fn project(core: &mut Core, name: &str) -> i64 {
    call(core, "POST", "/projects", json!({"name":name}))["id"]
        .as_i64()
        .unwrap()
}
fn supplier(core: &mut Core, name: &str) -> i64 {
    call(
        core,
        "POST",
        "/suppliers",
        json!({"name":name,"category":" 钢材 , 水泥 ,钢材, "}),
    )["id"]
        .as_i64()
        .unwrap()
}
fn contract_input(project: i64, supplier: Option<i64>, number: &str) -> Value {
    json!({"number":number,"name":"采购合同","type":"procurement","counterparty":"材料商","amount":10000,"sign_date":TODAY,"start_date":TODAY,"end_date":"2027-01-01","project_id":project,"supplier_id":supplier})
}
fn contract(core: &mut Core, project: i64, supplier: Option<i64>, number: &str) -> i64 {
    call(
        core,
        "POST",
        "/contracts",
        contract_input(project, supplier, number),
    )["id"]
        .as_i64()
        .unwrap()
}
fn payment(core: &mut Core, contract: i64, amount: i64, direction: &str, date: &str) -> i64 {
    call(
        core,
        "POST",
        &format!("/contracts/{contract}/payments"),
        json!({"name":"节点","direction":direction,"amount":amount,"planned_date":date}),
    )["id"]
        .as_i64()
        .unwrap()
}
fn transaction(project: i64, contract: i64, payment: Option<i64>, amount: i64) -> Value {
    json!({"date":TODAY,"type":"expense","amount":amount,"category":"材料款","project_id":project,"contract_id":contract,"payment_id":payment})
}
fn quote(supplier: i64, date: &str, price: i64, category: &str) -> Value {
    json!({"supplier_id":supplier,"material_name":"螺纹钢","category":category,"specification":"HRB400","brand":"甲","unit":"吨","unit_price":price,"quote_date":date,"tax_status":"included"})
}
fn error(core: &mut Core, method: &str, path: &str, body: Value, status: u16) -> CoreError {
    let error = core
        .request(method, path, if body.is_null() { None } else { Some(body) })
        .unwrap_err();
    assert_eq!(error.status, status, "{method} {path}: {error:?}");
    error
}

#[test]
fn payments_move_recompute_and_failed_writes_roll_back() {
    let (_directory, mut core) = setup();
    let project = project(&mut core, "甲项目");
    let supplier = supplier(&mut core, "甲材料商");
    let contract = contract(&mut core, project, Some(supplier), "C1");
    let first = payment(&mut core, contract, 1000, "payable", TODAY);
    let second = payment(&mut core, contract, 500, "payable", TODAY);
    let moved = call(
        &mut core,
        "POST",
        "/transactions",
        transaction(project, contract, Some(first), 400),
    );
    call(
        &mut core,
        "POST",
        "/transactions",
        transaction(project, contract, Some(first), 600),
    );
    let detail = call(
        &mut core,
        "GET",
        &format!("/contracts/{contract}"),
        Value::Null,
    );
    assert_eq!(detail["payments"][0]["status"], "paid");
    assert_eq!(detail["payments"][0]["actual_date"], TODAY);
    error(
        &mut core,
        "POST",
        "/transactions",
        transaction(project, contract, Some(first), 1),
        400,
    );
    call(
        &mut core,
        "PUT",
        &format!("/transactions/{}", moved["id"]),
        transaction(project, contract, Some(second), 450),
    );
    let detail = call(
        &mut core,
        "GET",
        &format!("/contracts/{contract}"),
        Value::Null,
    );
    assert_eq!(detail["payments"][0]["settled_amount"], 600);
    assert_eq!(detail["payments"][0]["remaining_amount"], 400);
    assert!(detail["payments"][0]["actual_date"].is_null());
    let final_part = call(
        &mut core,
        "POST",
        "/transactions",
        transaction(project, contract, Some(second), 50),
    );
    assert_eq!(
        call(&mut core, "GET", "/transactions", Value::Null)["summary"]["expense"],
        1100
    );
    error(
        &mut core,
        "PUT",
        &format!("/payments/{second}"),
        json!({"direction":"payable","amount":449,"planned_date":TODAY}),
        400,
    );
    error(
        &mut core,
        "PUT",
        &format!("/payments/{second}"),
        json!({"direction":"receivable","amount":500,"planned_date":TODAY}),
        400,
    );
    error(
        &mut core,
        "DELETE",
        &format!("/payments/{second}"),
        Value::Null,
        409,
    );
    assert!(call(
        &mut core,
        "DELETE",
        &format!("/transactions/{}", final_part["id"]),
        Value::Null
    )
    .is_null());
    let detail = call(
        &mut core,
        "GET",
        &format!("/contracts/{contract}"),
        Value::Null,
    );
    assert_eq!(detail["payments"][1]["remaining_amount"], 50);
    assert_eq!(detail["payments"][1]["status"], "pending");
    let persisted: String = core
        .connection()
        .query_row(
            "SELECT status FROM contract_payments WHERE id=?",
            [second],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(persisted, "pending");
}
#[test]
fn refunds_supplier_projection_and_historical_ownership_are_preserved() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "甲项目");
    let other = project(&mut core, "乙项目");
    let s = supplier(&mut core, "甲材料商");
    let c = contract(&mut core, p, Some(s), "C1");
    let node = payment(&mut core, c, 5000, "payable", TODAY);
    let expense = call(
        &mut core,
        "POST",
        "/transactions",
        transaction(p, c, Some(node), 4000),
    );
    assert_eq!(expense["supplier_id"], s);
    let mut refund = transaction(p, c, None, 500);
    refund["type"] = json!("income");
    refund["category"] = json!("其他");
    call(&mut core, "POST", "/transactions", refund);
    let detail = call(&mut core, "GET", &format!("/suppliers/{s}"), Value::Null);
    assert_eq!(
        detail["summary"],
        json!({"purchase_total":10000,"paid_total":3500,"payable_balance":6500})
    );
    assert_eq!(detail["transactions"].as_array().unwrap().len(), 2);
    assert_eq!(detail["category"], "钢材,水泥");
    error(
        &mut core,
        "PUT",
        &format!("/contracts/{c}"),
        contract_input(other, Some(s), "C1"),
        400,
    );
    error(
        &mut core,
        "DELETE",
        &format!("/suppliers/{s}"),
        Value::Null,
        409,
    );
    error(
        &mut core,
        "DELETE",
        &format!("/contracts/{c}"),
        Value::Null,
        409,
    );
    error(
        &mut core,
        "DELETE",
        &format!("/projects/{p}"),
        Value::Null,
        409,
    );
    assert_eq!(
        call(
            &mut core,
            "GET",
            &format!("/transactions?supplier_id={s}"),
            Value::Null
        )["total"],
        2
    );
    assert_eq!(
        call(
            &mut core,
            "GET",
            &format!("/projects/{p}/ledger"),
            Value::Null
        )["summary"]["balance"],
        -3500
    );
}
#[test]
fn latest_prices_rank_all_signature_dimensions_before_filters() {
    let (_directory, mut core) = setup();
    let s = supplier(&mut core, "建材商");
    let first = call(
        &mut core,
        "POST",
        "/material-prices",
        quote(s, "2026-12-01", 100, "旧分类"),
    );
    call(
        &mut core,
        "POST",
        "/material-prices",
        quote(s, TODAY, 200, "中分类"),
    );
    let latest = call(
        &mut core,
        "POST",
        "/material-prices",
        quote(s, TODAY, 300, "新分类"),
    );
    let mut excluded = quote(s, TODAY, 400, "新分类");
    excluded["tax_status"] = json!("excluded");
    call(&mut core, "POST", "/material-prices", excluded);
    let result = call(&mut core, "GET", "/material-prices?latest=1", Value::Null);
    assert_eq!(result["total"], 2);
    assert_eq!(
        result["summary"],
        json!({"supplier_count":1,"material_count":1})
    );
    assert_eq!(
        call(
            &mut core,
            "GET",
            "/material-prices?latest=1&category=旧分类",
            Value::Null
        )["total"],
        0
    );
    assert_eq!(
        call(
            &mut core,
            "GET",
            "/material-prices?latest=1&price_max=150",
            Value::Null
        )["total"],
        0
    );
    assert_eq!(
        call(
            &mut core,
            "GET",
            "/material-prices?latest=1&date_to=2026-12-01",
            Value::Null
        )["total"],
        0
    );
    let history = call(
        &mut core,
        "GET",
        &format!("/material-prices/{}/history", first["id"]),
        Value::Null,
    );
    assert_eq!(history["total"], 3);
    assert_eq!(history["items"][0]["id"], latest["id"]);
    let paged = call(
        &mut core,
        "GET",
        "/material-prices?sort=price_desc&limit=1&offset=1",
        Value::Null,
    );
    assert_eq!(paged["total"], 4);
    assert_eq!(paged["items"][0]["unit_price"], 300);
    assert_eq!(paged["summary"]["supplier_count"], 1);
    call(
        &mut core,
        "PUT",
        &format!("/suppliers/{s}"),
        json!({"name":"新材料商","contact":"李师傅"}),
    );
    assert_eq!(
        call(&mut core, "GET", "/material-prices?q=李师傅", Value::Null)["total"],
        4
    );
    error(
        &mut core,
        "DELETE",
        &format!("/suppliers/{s}"),
        Value::Null,
        409,
    );
    assert_eq!(
        call(&mut core, "GET", "/transactions", Value::Null)["summary"],
        json!({"income":0,"expense":0,"balance":0})
    );
}
#[test]
fn reminders_include_boundaries_overdue_and_override_without_persisting_status() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "项目");
    let c = contract(&mut core, p, None, "C1");
    payment(&mut core, c, 700, "payable", TODAY);
    payment(&mut core, c, 800, "receivable", "2026-12-09");
    payment(&mut core, c, 900, "payable", "2026-12-10");
    payment(&mut core, c, 1000, "receivable", "2026-11-30");
    let dashboard = call(&mut core, "GET", "/dashboard", Value::Null);
    assert_eq!(
        dashboard["reminders"]["expiring"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        dashboard["reminders"]["payable"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        dashboard["reminders"]["receivable"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(dashboard["reminders"]["receivable"][0]["status"], "overdue");
    let future = call(&mut core, "GET", "/dashboard?today=9999-12-31", Value::Null);
    assert_eq!(future["today"], "9999-12-31");
    assert_eq!(future["reminders"]["payable"].as_array().unwrap().len(), 2);
    let status: String = core
        .connection()
        .query_row(
            "SELECT status FROM contract_payments WHERE planned_date=?",
            [TODAY],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(status, "pending");
}
#[test]
fn strict_validation_dates_canonical_paging_and_route_allowlist() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "项目");
    for amount in [
        json!(0),
        json!(-1),
        json!(1.5),
        json!("100"),
        json!(9_000_000_000_001i64),
        Value::Null,
    ] {
        let mut body =
            json!({"date":TODAY,"type":"expense","amount":amount,"category":"其他","project_id":p});
        error(&mut core, "POST", "/transactions", body.clone(), 400);
        body["amount"] = json!(1);
        body["date"] = json!("2026-02-30");
        error(&mut core, "POST", "/transactions", body, 400);
    }
    for path in [
        "/projects?unexpected=1",
        "/transactions?page=0",
        "/transactions?page=01",
        "/transactions?page=9007199254740992",
        "/transactions?page_size=101",
        "/transactions?page=1&page=2",
        "/transactions?page=9007199254740991&page_size=100",
        "/transactions?project_id=1%20OR%201=1",
        "/dashboard?today=0000-01-01",
        "/dashboard?today=2026-02-30",
        "/projects/0/ledger",
        "/material-prices?price_min=2&price_max=1",
        "/material-prices?limit=201",
    ] {
        error(&mut core, "GET", path, Value::Null, 400);
    }
    for path in [
        "/projects/1",
        "/api/projects",
        "/projects/1/../suppliers",
        "/arbitrary-sql",
    ] {
        error(&mut core, "GET", path, Value::Null, 404);
    }
    error(
        &mut core,
        "POST",
        "/projects",
        json!({"name":"新项目","unexpected":true}),
        400,
    );
    assert_eq!(call(&mut core, "GET", "/projects", Value::Null)["total"], 1);
    assert_eq!(
        call(
            &mut core,
            "POST",
            "/transactions",
            json!({"date":"2024-02-29","type":"income","amount":1.0,"category":"其他","project_id":p})
        )["amount"],
        1
    );
}
#[test]
fn uploads_validate_signatures_names_size_and_references() {
    let (_directory, mut core) = setup();
    let png = [137, 80, 78, 71, 13, 10, 26, 10, 0];
    assert_eq!(
        core.save_upload("voucher", "a.png", "image/jpeg", &png)
            .unwrap_err()
            .status,
        415
    );
    assert_eq!(
        core.save_upload("voucher", "a.png", "image/png", b"<html>")
            .unwrap_err()
            .status,
        415
    );
    assert_eq!(
        core.save_upload("voucher", "a.pdf", "application/pdf", b"%PDF-1.7\n")
            .unwrap_err()
            .status,
        415
    );
    assert_eq!(
        core.save_upload(
            "voucher",
            "a.png",
            "image/png",
            &vec![0; MAX_UPLOAD_BYTES + 1]
        )
        .unwrap_err()
        .status,
        413
    );
    let saved = core
        .save_upload("voucher", "C:\\fakepath\\凭证.PNG", "image/png", &png)
        .unwrap();
    assert_eq!(saved["original_name"], "凭证.PNG");
    core.check_upload_reference(saved["url"].as_str(), "voucher")
        .unwrap();
    let mojibake = "凭证.png"
        .as_bytes()
        .iter()
        .map(|byte| char::from(*byte))
        .collect::<String>();
    let repaired = core
        .save_upload("voucher", &mojibake, "image/png", &png)
        .unwrap();
    assert_eq!(repaired["original_name"], "凭证.png");
    assert_eq!(
        core.check_upload_reference(Some("/uploads/../evil.png"), "voucher")
            .unwrap_err()
            .status,
        400
    );
    let p = project(&mut core, "项目");
    let mut body = json!({"date":TODAY,"type":"expense","amount":1,"category":"其他","project_id":p,"voucher_url":saved["url"]});
    call(&mut core, "POST", "/transactions", body.clone());
    body["voucher_url"] = json!("/uploads/00000000-0000-4000-8000-000000000000.png");
    error(&mut core, "POST", "/transactions", body, 400);
}
#[test]
fn migration_preserves_financial_rows_and_future_schema_is_rejected_without_mutation() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("isolated.sqlite");
    let uploads = directory.path().join("uploads");
    {
        let mut core = Core::open(&path, &uploads, Some(TODAY.into())).unwrap();
        let p = project(&mut core, "旧项目");
        call(
            &mut core,
            "POST",
            "/transactions",
            json!({"date":TODAY,"type":"expense","amount":3000,"category":"其他","project_id":p}),
        );
        core.connection()
            .execute_batch("DROP TABLE memos; DROP TABLE material_prices; PRAGMA user_version=1;")
            .unwrap();
    }
    {
        let mut core = Core::open(&path, &uploads, Some(TODAY.into())).unwrap();
        assert_eq!(
            core.connection()
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            SUPPORTED_SCHEMA_VERSION
        );
        assert_eq!(
            call(&mut core, "GET", "/transactions", Value::Null)["summary"]["expense"],
            3000
        );
        assert_eq!(
            call(&mut core, "GET", "/material-prices", Value::Null)["total"],
            0
        );
        core.connection()
            .execute_batch(&format!("PRAGMA user_version={};", SUPPORTED_SCHEMA_VERSION + 1))
            .unwrap();
    }
    let bytes_before = std::fs::read(&path).unwrap();
    let result = Core::open(&path, &uploads, Some(TODAY.into()));
    assert_eq!(result.err().unwrap().status, 409);
    assert_eq!(std::fs::read(&path).unwrap(), bytes_before);
    let db = rusqlite::Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        SUPPORTED_SCHEMA_VERSION + 1
    );
}
#[test]
fn safe_integer_totals_never_round_and_write_error_rolls_back() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "项目");
    core.connection().execute_batch(&format!("WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1001) INSERT INTO transactions(date,type,amount,category,project_id) SELECT '{TODAY}','expense',9000000000000,'其他',{p} FROM n")).unwrap();
    let result = error(&mut core, "GET", "/transactions", Value::Null, 409);
    assert!(result.error.contains("安全整数"));
    let page = call(&mut core, "GET", "/transactions?month=2026-11", Value::Null);
    assert_eq!(page["summary"]["expense"], 0);
    core.connection()
        .execute_batch(
            "PRAGMA ignore_check_constraints=ON; UPDATE transactions SET amount=1.5 WHERE id=1;",
        )
        .unwrap();
    assert_eq!(
        error(&mut core, "GET", "/transactions", Value::Null, 500).error,
        "数据库包含非安全整数金额"
    );
}
#[test]
fn failed_recalculation_rolls_back_a_delete_already_executed() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "项目");
    let c = contract(&mut core, p, None, "C1");
    let node = payment(&mut core, c, 1000, "payable", TODAY);
    let first = call(
        &mut core,
        "POST",
        "/transactions",
        transaction(p, c, Some(node), 100),
    );
    let second = call(
        &mut core,
        "POST",
        "/transactions",
        transaction(p, c, Some(node), 200),
    );
    core.connection()
        .execute_batch("PRAGMA ignore_check_constraints=ON;")
        .unwrap();
    core.connection()
        .execute(
            "UPDATE transactions SET amount=1.5 WHERE id=?",
            [second["id"].as_i64().unwrap()],
        )
        .unwrap();
    error(
        &mut core,
        "DELETE",
        &format!("/transactions/{}", first["id"]),
        Value::Null,
        500,
    );
    let count: i64 = core
        .connection()
        .query_row(
            "SELECT COUNT(*) FROM transactions WHERE id=?",
            [first["id"].as_i64().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
    assert!(core.connection().is_autocommit());
}
#[test]
fn receipt_summary_and_plan_changes_match_settlements() {
    let (_directory, mut core) = setup();
    let p = project(&mut core, "项目");
    let mut input = contract_input(p, None, "C1");
    input["type"] = json!("construction");
    input["amount"] = json!(20000);
    let c = call(&mut core, "POST", "/contracts", input)["id"]
        .as_i64()
        .unwrap();
    assert_eq!(
        call(&mut core, "GET", &format!("/contracts/{c}"), Value::Null)["summary"]
            ["receivable_total"],
        20000
    );
    let receipt = payment(&mut core, c, 5000, "receivable", TODAY);
    let mut incoming = transaction(p, c, Some(receipt), 2000);
    incoming["type"] = json!("income");
    incoming["category"] = json!("工程款");
    call(&mut core, "POST", "/transactions", incoming);
    error(
        &mut core,
        "PUT",
        &format!("/payments/{receipt}"),
        json!({"direction":"receivable","amount":1999,"planned_date":TODAY}),
        400,
    );
    call(
        &mut core,
        "PUT",
        &format!("/payments/{receipt}"),
        json!({"direction":"receivable","amount":6000,"planned_date":"2026-12-05"}),
    );
    let detail = call(&mut core, "GET", &format!("/contracts/{c}"), Value::Null);
    assert_eq!(
        detail["summary"],
        json!({"received":2000,"paid":0,"receivable_total":6000,"payable_total":0,"receivable_balance":4000,"payable_balance":0})
    );
}
