use serde_json::Value;
use workbench_core::Core;

fn setup() -> (tempfile::TempDir, Core) {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(
        ":memory:",
        temp.path().join("uploads"),
        Some("2026-12-07".into()),
    )
    .unwrap();
    core.connection().execute_batch("INSERT INTO projects(id,name) VALUES(1,'甲项目'),(2,'乙项目');
        INSERT INTO suppliers(id,name) VALUES(1,'甲材料商'),(2,'乙材料商'),(3,'空材料商');
        INSERT INTO contracts(id,number,name,type,counterparty,amount,sign_date,start_date,end_date,project_id,supplier_id) VALUES
        (1,'C1','期初采购','procurement','甲',10000,'2026-11-01','2026-11-01','2027-12-31',1,1),
        (2,'C2','本期采购','procurement','甲',20000,'2026-12-02','2026-12-01','2027-12-31',1,1),
        (3,'C3','另一项目','procurement','甲',30000,'2026-12-02','2026-12-01','2027-12-31',2,1),
        (4,'C4','租赁不计采购','lease','甲',40000,'2026-12-02','2026-12-01','2027-12-31',1,1),
        (5,'C5','未来采购','procurement','甲',50000,'2027-01-01','2027-01-01','2027-12-31',1,1),
        (6,'C6','乙商采购','procurement','乙',60000,'2026-12-02','2026-12-01','2027-12-31',1,2);
        INSERT INTO transactions(id,date,type,amount,category,project_id,contract_id,supplier_id,note) VALUES
        (1,'2026-11-10','expense',2000,'材料款',1,1,NULL,'期初付款'),
        (2,'2026-12-02','expense',5000,'材料款',1,2,NULL,'本期付款'),
        (3,'2026-12-03','income',1000,'其他',1,2,NULL,'本期退款'),
        (4,'2026-12-03','expense',3000,'材料款',2,3,NULL,'乙项目付款'),
        (5,'2026-12-04','expense',400,'其他',1,4,NULL,'租赁付款仍计入材料商已付'),
        (6,'2026-12-04','expense',600,'材料款',1,6,1,'明确材料商优先'),
        (7,'2026-12-04','expense',700,'材料款',1,2,2,'明确乙商优先'),
        (8,'2027-01-02','expense',800,'材料款',1,1,NULL,'未来付款'),
        (9,'2026-12-04','expense',900,'其他',1,NULL,NULL,'无材料商不计');").unwrap();
    (temp, core)
}
fn get(core: &mut Core, path: &str) -> Value {
    core.request("GET", path, None).unwrap()
}
const REPORT: &str = "/suppliers/1/statement?start_date=2026-12-01&end_date=2026-12-31";

#[test]
fn reconciles_opening_period_refunds_ownership_and_deterministic_running_balances() {
    let (_tmp, mut core) = setup();
    let result = get(&mut core, REPORT);
    let s = &result["summary"];
    assert_eq!(s["opening_balance"], 8000);
    assert_eq!(s["purchase_total"], 50000);
    assert_eq!(s["payment_total"], 9000);
    assert_eq!(s["refund_total"], 1000);
    assert_eq!(s["closing_balance"], 50000);
    let rows = result["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 7);
    assert_eq!(rows[0]["event_type"], "purchase");
    assert_eq!(rows[1]["event_type"], "purchase");
    assert_eq!(rows[2]["event_type"], "payment");
    assert_eq!(rows.last().unwrap()["description"], "明确材料商优先");
    let mut balance = 8000;
    for row in rows {
        balance += row["purchase_amount"].as_i64().unwrap()
            - row["payment_amount"].as_i64().unwrap()
            + row["refund_amount"].as_i64().unwrap();
        assert_eq!(row["balance"], balance);
    }
}
#[test]
fn project_scope_applies_to_both_opening_and_period_and_asof_matches_supplier_balance() {
    let (_tmp, mut core) = setup();
    let report = get(&mut core, &format!("{REPORT}&project_id=1"));
    assert_eq!(report["filters"]["project_name"], "甲项目");
    assert_eq!(report["summary"]["opening_balance"], 8000);
    assert_eq!(report["summary"]["purchase_total"], 20000);
    assert_eq!(report["summary"]["payment_total"], 6000);
    assert_eq!(report["summary"]["closing_balance"], 23000);
    let report = get(
        &mut core,
        "/suppliers/1/statement?start_date=0001-01-01&end_date=9999-12-31",
    );
    let supplier = get(&mut core, "/suppliers/1");
    assert_eq!(
        report["summary"]["closing_balance"],
        supplier["payable_balance"]
    );
    assert_eq!(
        report["summary"]["purchase_total"],
        supplier["purchase_total"]
    );
}
#[test]
fn empty_period_keeps_opening_and_prepaid_balance_is_negative() {
    let (_tmp, mut core) = setup();
    let empty = get(
        &mut core,
        "/suppliers/3/statement?start_date=2026-12-01&end_date=2026-12-31",
    );
    assert!(empty["rows"].as_array().unwrap().is_empty());
    assert_eq!(empty["summary"]["closing_balance"], 0);
    let previous = get(
        &mut core,
        "/suppliers/1/statement?start_date=2026-11-11&end_date=2026-11-30",
    );
    assert!(previous["rows"].as_array().unwrap().is_empty());
    assert_eq!(previous["summary"]["closing_balance"], 8000);
    core.connection().execute_batch("INSERT INTO transactions(date,type,amount,category,project_id,supplier_id) VALUES('2026-12-01','expense',123,'材料款',1,3)").unwrap();
    let prepaid = get(
        &mut core,
        "/suppliers/3/statement?start_date=2026-12-01&end_date=2026-12-31",
    );
    assert_eq!(prepaid["summary"]["closing_balance"], -123);
}
#[test]
fn rejects_invalid_filters_and_missing_objects() {
    let (_tmp, mut core) = setup();
    for suffix in [
        "",
        "?start_date=2026-02-30&end_date=2026-12-31",
        "?start_date=2026-12-31&end_date=2026-12-01",
        "?start_date=2026-12-01&end_date=2026-12-31&project_id=0",
        "?start_date=2026-12-01&end_date=2026-12-31&extra=1",
        "?start_date=2026-12-01&start_date=2026-12-01&end_date=2026-12-31",
    ] {
        assert_eq!(
            core.request("GET", &format!("/suppliers/1/statement{suffix}"), None)
                .unwrap_err()
                .status,
            400
        );
    }
    assert_eq!(
        core.request("GET", &format!("{REPORT}&project_id=99"), None)
            .unwrap_err()
            .status,
        404
    );
    assert_eq!(
        core.request(
            "GET",
            "/suppliers/99/statement?start_date=2026-12-01&end_date=2026-12-31",
            None
        )
        .unwrap_err()
        .status,
        404
    );
}
#[test]
fn rejects_unsafe_stored_amount_and_aggregate_overflow_without_rounding() {
    let (_tmp, mut core) = setup();
    core.connection().execute_batch("PRAGMA ignore_check_constraints=ON; UPDATE contracts SET amount=9007199254740992 WHERE id=2").unwrap();
    assert_eq!(core.request("GET", REPORT, None).unwrap_err().status, 500);
    core.connection()
        .execute_batch("UPDATE contracts SET amount=9007199254740991 WHERE id=1 OR id=2")
        .unwrap();
    assert_eq!(core.request("GET", REPORT, None).unwrap_err().status, 409);
}
