use serde_json::{json, Value};
use tempfile::TempDir;
use workbench_core::Core;

const MAX_SAFE: i64 = 9_007_199_254_740_991;

fn setup() -> (TempDir, Core) {
    let directory = tempfile::tempdir().unwrap();
    let core = Core::open(
        ":memory:",
        directory.path().join("uploads"),
        Some("2026-12-07".into()),
    )
    .unwrap();
    core.connection().execute_batch(
        "INSERT INTO projects(id,name) VALUES(1,'隔离甲项目'),(2,'隔离乙项目');
         INSERT INTO suppliers(id,name) VALUES(1,'隔离材料商');
         INSERT INTO contracts(id,number,name,type,counterparty,amount,sign_date,start_date,end_date,project_id,supplier_id) VALUES
             (1,'A','甲合同','procurement','甲方',5000,'2026-01-01','2026-01-01','2027-01-01',1,1),
             (2,'B','乙合同','procurement','乙方',5000,'2026-01-01','2026-01-01','2027-01-01',2,NULL);"
    ).unwrap();
    (directory, core)
}

fn get(core: &mut Core, path: &str) -> Value {
    core.request("GET", path, None).unwrap()
}

#[test]
fn streaming_totals_cover_all_matches_independently_of_page_and_supplier_fallback() {
    let (_directory, mut core) = setup();
    core.connection().execute_batch(
        "INSERT INTO transactions(id,date,type,amount,category,project_id,contract_id,supplier_id) VALUES
             (1,'2026-12-01','income',100,'其他',1,1,NULL),
             (2,'2026-12-02','expense',40,'材料款',1,1,NULL),
             (3,'2026-12-03','expense',10,'材料款',1,NULL,1),
             (4,'2026-11-30','income',7,'其他',1,1,NULL),
             (5,'2026-12-04','expense',30,'人工费',2,2,NULL);"
    ).unwrap();
    let path = "/transactions?supplier_id=1&month=2026-12&page_size=1";
    let first = get(&mut core, path);
    assert_eq!(first["total"], 3);
    assert_eq!(first["summary"], json!({"income":100,"expense":50,"balance":50}));
    assert_eq!(first["items"][0]["id"], 3);
    let second = get(&mut core, &format!("{path}&page=2"));
    assert_eq!(second["items"][0]["id"], 2);
    assert_eq!(second["summary"], first["summary"]);
    let empty_page = get(&mut core, &format!("{path}&page=8"));
    assert_eq!(empty_page["items"], json!([]));
    assert_eq!(empty_page["total"], 3);
    assert_eq!(empty_page["summary"], first["summary"]);
    assert_eq!(get(&mut core, "/dashboard")["summary"], json!({"income":100,"expense":80,"balance":20}));
    assert_eq!(get(&mut core, "/transactions?project_id=999")["summary"], json!({"income":0,"expense":0,"balance":0}));
}

#[test]
fn invalid_amounts_outside_the_page_still_fail_but_excluded_rows_do_not() {
    for invalid in ["1.5", "9007199254740992", "'not money'"] {
        let (_directory, mut core) = setup();
        core.connection().execute_batch(&format!(
            "PRAGMA ignore_check_constraints=ON;
             INSERT INTO transactions(date,type,amount,category,project_id) VALUES
                 ('2026-12-01','expense',{invalid},'其他',1),
                 ('2026-12-07','expense',1,'其他',2);"
        )).unwrap();
        let error = core.request("GET", "/transactions?page_size=1", None).unwrap_err();
        assert_eq!(error.status, 500);
        assert_eq!(error.error, "数据库包含非安全整数金额");
        let selected = get(&mut core, "/transactions?project_id=2");
        assert_eq!(selected["total"], 1);
        assert_eq!(selected["summary"]["expense"], 1);
    }
}

#[test]
fn transaction_aggregation_keeps_the_exact_safe_integer_boundary() {
    let (_directory, mut core) = setup();
    core.connection().execute_batch(
        "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1001)
         INSERT INTO transactions(date,type,amount,category,project_id)
         SELECT '2026-12-07','income',CASE WHEN x=1001 THEN 7199254740991 ELSE 9000000000000 END,'其他',1 FROM n;"
    ).unwrap();
    let list = get(&mut core, "/transactions?page_size=1");
    assert_eq!(list["total"], 1001);
    assert_eq!(list["summary"]["income"], MAX_SAFE);
    assert_eq!(list["summary"]["balance"], MAX_SAFE);
    assert_eq!(get(&mut core, "/dashboard")["summary"], list["summary"]);
    core.connection().execute_batch(
        "INSERT INTO transactions(date,type,amount,category,project_id) VALUES('2026-12-07','income',1,'其他',1);"
    ).unwrap();
    for path in ["/transactions?page_size=1", "/dashboard"] {
        let error = core.request("GET", path, None).unwrap_err();
        assert_eq!(error.status, 409);
        assert!(error.error.contains("安全整数"));
    }
}

#[test]
fn batch_payments_keep_legacy_settlement_ownership_and_contract_transaction_identity() {
    let (_directory, mut core) = setup();
    core.connection().execute_batch(
        "INSERT INTO contract_payments(id,contract_id,name,direction,amount,planned_date) VALUES
             (1,1,'已付','payable',1000,'2026-12-05'),
             (2,1,'将收','receivable',200,'2026-12-10'),
             (3,1,'逾期','payable',900,'2026-12-06'),
             (4,2,'已收','receivable',100,'2026-12-01');
         INSERT INTO transactions(id,date,type,amount,category,project_id,contract_id,payment_id) VALUES
             (1,'2026-12-05','expense',400,'材料款',1,1,1),
             (2,'2026-12-07','expense',500,'材料款',2,2,1),
             (3,'2026-12-06','expense',100,'材料款',1,NULL,1),
             (4,'2026-12-07','income',50,'其他',1,1,NULL),
             (5,'2026-12-04','income',100,'其他',2,2,4);"
    ).unwrap();
    let detail = get(&mut core, "/contracts/1");
    let payments = detail["payments"].as_array().unwrap();
    assert_eq!(payments.iter().map(|p| p["id"].as_i64().unwrap()).collect::<Vec<_>>(), [1,3,2]);
    assert_eq!(payments[0]["settled_amount"], 1000);
    assert_eq!(payments[0]["remaining_amount"], 0);
    assert_eq!(payments[0]["status"], "paid");
    assert_eq!(payments[0]["actual_date"], "2026-12-07");
    assert_eq!(payments[1]["settled_amount"], 0);
    assert_eq!(payments[1]["status"], "overdue");
    assert!(payments[1]["actual_date"].is_null());
    assert_eq!(payments[2]["status"], "pending");
    assert_eq!(detail["transactions"].as_array().unwrap().iter().map(|t| t["id"].as_i64().unwrap()).collect::<Vec<_>>(), [4,1]);
    assert_eq!(detail["summary"], json!({"received":50,"paid":400,"receivable_total":200,"payable_total":1900,"receivable_balance":150,"payable_balance":1500}));
    let dashboard = get(&mut core, "/dashboard");
    assert_eq!(dashboard["reminders"]["payable"].as_array().unwrap().len(), 1);
    assert_eq!(dashboard["reminders"]["payable"][0]["payment_id"], 3);
    assert_eq!(dashboard["reminders"]["payable"][0]["amount"], 900);
    assert_eq!(dashboard["reminders"]["payable"][0]["status"], "overdue");
    assert_eq!(dashboard["reminders"]["receivable"].as_array().unwrap().len(), 1);
    assert_eq!(dashboard["reminders"]["receivable"][0]["payment_id"], 2);
    assert_eq!(get(&mut core, "/contracts/2")["payments"][0]["actual_date"], "2026-12-04");
}

#[test]
fn dashboard_settlement_over_i64_is_rejected_by_safe_amount_in_rust() {
    let (_directory, mut core) = setup();
    core.connection().execute_batch(&format!(
        "INSERT INTO contract_payments(id,contract_id,direction,amount,planned_date) VALUES(1,2,'payable',1000,'2026-12-07');
         PRAGMA ignore_check_constraints=ON;
         WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1030)
         INSERT INTO transactions(date,type,amount,category,project_id,contract_id,payment_id)
         SELECT '2026-11-30','expense',{MAX_SAFE},'其他',2,2,1 FROM n;"
    )).unwrap();
    let error = core.request("GET", "/dashboard", None).unwrap_err();
    assert_eq!(error.status, 409);
    assert!(error.error.contains("安全整数"));
}

#[test]
fn reminders_validate_only_due_active_payment_settlements() {
    let (_directory, mut core) = setup();
    core.connection().execute_batch(
        "UPDATE contracts SET status='completed' WHERE id=2;
         INSERT INTO contract_payments(id,contract_id,direction,amount,planned_date) VALUES
             (1,1,'payable',1000,'2027-01-01'),
             (2,2,'payable',1000,'2026-12-07');
         INSERT INTO transactions(date,type,amount,category,project_id,contract_id,payment_id) VALUES
             ('2026-11-01','expense',1,'其他',1,1,1),
             ('2026-11-01','expense',1,'其他',2,2,2);
         WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<5)
         INSERT INTO transactions(date,type,amount,category,project_id) SELECT '2026-12-07','income',1,'其他',1 FROM n;
         PRAGMA ignore_check_constraints=ON;
         UPDATE transactions SET amount=1.5 WHERE payment_id IS NOT NULL;"
    ).unwrap();
    // Exclude these legacy rows from unrelated supplier aggregation too.
    core.connection().execute_batch("UPDATE transactions SET supplier_id=NULL,contract_id=NULL WHERE payment_id IS NOT NULL;").unwrap();
    let dashboard = get(&mut core, "/dashboard");
    assert_eq!(dashboard["reminders"]["payable"], json!([]));
    core.connection().execute_batch("UPDATE contract_payments SET planned_date='2026-12-07' WHERE id=1;").unwrap();
    let error = core.request("GET", "/dashboard", None).unwrap_err();
    assert_eq!(error.status, 500);
    assert_eq!(error.error, "数据库包含非安全整数金额");
}
