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
    core.connection()
        .execute_batch(
            "INSERT INTO projects(id,name) VALUES(1,'隔离项目');
            INSERT INTO suppliers(id,name,category,status,is_favorite) VALUES
                (1,'甲钢材','钢材,水泥','active',1),
                (2,'乙木材','木材','paused',1),
                (3,'丙钢材','钢材','active',0),
                (4,'丁空商','钢材','active',1);
            INSERT INTO contracts(id,number,name,type,counterparty,amount,sign_date,start_date,end_date,project_id,supplier_id) VALUES
                (1,'A1','采购甲','procurement','甲',1000,'2026-01-01','2026-01-01','2027-12-31',1,1),
                (2,'A2','租赁甲','lease','甲',5000,'2026-01-01','2026-01-01','2027-12-31',1,1),
                (3,'B1','采购乙','procurement','乙',2000,'2026-01-01','2026-01-01','2027-12-31',1,2);
            INSERT INTO transactions(date,type,amount,category,project_id,contract_id,supplier_id) VALUES
                ('2026-12-07','expense',100,'材料款',1,NULL,1),
                ('2026-12-07','expense',200,'材料款',1,1,NULL),
                ('2026-12-07','expense',300,'材料款',1,3,1),
                ('2026-12-07','income',50,'其他',1,NULL,1),
                ('2026-12-07','income',75,'其他',1,3,NULL),
                ('2026-12-07','expense',25,'材料款',1,2,NULL),
                ('2026-12-07','expense',999,'其他',1,NULL,NULL);",
        )
        .unwrap();
    (directory, core)
}

fn get(core: &mut Core, path: &str) -> Value {
    core.request("GET", path, None).unwrap()
}

fn ids(list: &Value) -> Vec<i64> {
    list["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_i64().unwrap())
        .collect()
}

#[test]
fn list_preserves_balances_historical_ownership_refunds_and_order() {
    let (_directory, mut core) = setup();
    let list = get(&mut core, "/suppliers");
    assert_eq!(list["total"], 4);
    assert_eq!(ids(&list), [4, 2, 1, 3]);
    let expected = [
        (4, 0, 0, 0),
        (2, 2000, -75, 2075),
        (1, 1000, 575, 425),
        (3, 0, 0, 0),
    ];
    for (row, (id, purchase, paid, balance)) in
        list["items"].as_array().unwrap().iter().zip(expected)
    {
        assert_eq!(row["purchase_total"], purchase);
        assert_eq!(row["paid_total"], paid);
        assert_eq!(row["payable_balance"], balance);
        let detail = get(&mut core, &format!("/suppliers/{id}"));
        for (key, value) in row.as_object().unwrap() {
            assert_eq!(&detail[key], value, "supplier {id}, field {key}");
        }
    }
    assert_eq!(get(&mut core, "/dashboard")["suppliers"], list["items"]);
}

#[test]
fn filters_apply_to_both_selected_suppliers_and_their_amounts() {
    let (_directory, mut core) = setup();
    for (path, expected) in [
        (
            "/suppliers?q=甲&category=钢材&status=active&favorite=1",
            vec![1],
        ),
        ("/suppliers?category=钢材&status=active", vec![4, 1, 3]),
        ("/suppliers?status=paused", vec![2]),
        ("/suppliers?favorite=0", vec![3]),
        ("/suppliers?q=木材", vec![2]),
        ("/suppliers?category=钢", vec![]),
        ("/suppliers?q=不存在", vec![]),
    ] {
        let result = get(&mut core, path);
        assert_eq!(ids(&result), expected, "{path}");
        assert_eq!(result["total"], json!(expected.len()));
        for row in result["items"].as_array().unwrap() {
            let detail = get(&mut core, &format!("/suppliers/{}", row["id"]));
            for key in ["purchase_total", "paid_total", "payable_balance"] {
                assert_eq!(row[key], detail[key], "{path}: {key}");
            }
        }
    }
}

#[test]
fn invalid_stored_amounts_only_fail_queries_that_select_their_supplier() {
    for invalid in ["1.5", "9007199254740992"] {
        for table in ["transactions", "contracts"] {
            let (_directory, mut core) = setup();
            core.connection()
                .execute_batch(&format!(
                    "PRAGMA ignore_check_constraints=ON;
                    UPDATE {table} SET amount={invalid} WHERE id=3;"
                ))
                .unwrap();
            // Transaction 3 explicitly belongs to supplier 1, even though its contract is supplier 2.
            let (good, bad) = if table == "transactions" {
                ("乙", "甲")
            } else {
                ("甲", "乙")
            };
            assert_eq!(get(&mut core, &format!("/suppliers?q={good}"))["total"], 1);
            assert_eq!(get(&mut core, "/suppliers?q=不存在")["total"], 0);
            let error = core
                .request("GET", &format!("/suppliers?q={bad}"), None)
                .unwrap_err();
            assert_eq!(error.status, 500);
            assert_eq!(error.error, "数据库包含非安全整数金额");
        }
    }
}

#[test]
fn exact_safe_integer_limit_is_preserved_and_overflow_is_rejected() {
    for table in ["contracts", "transactions"] {
        let (_directory, mut core) = setup();
        core.connection()
            .execute_batch("DELETE FROM transactions; DELETE FROM contracts;")
            .unwrap();
        let prefix = if table == "contracts" {
            "INSERT INTO contracts(number,name,type,counterparty,amount,sign_date,start_date,end_date,project_id,supplier_id) SELECT printf('MAX-%d',x),'边界','procurement','甲',"
        } else {
            "INSERT INTO transactions(date,type,category,project_id,supplier_id,amount) SELECT '2026-12-07','expense','材料款',1,1,"
        };
        // Every stored amount is legal; their exact i128 sum reaches MAX_SAFE.
        let amount = "CASE WHEN x=1001 THEN 7199254740991 ELSE 9000000000000 END";
        let suffix = if table == "contracts" {
            ", '2026-01-01','2026-01-01','2027-12-31',1,1 FROM n"
        } else {
            " FROM n"
        };
        core.connection().execute_batch(&format!(
            "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1001) {prefix}{amount}{suffix};"
        )).unwrap();
        let result = get(&mut core, "/suppliers?q=甲");
        let field = if table == "contracts" {
            "purchase_total"
        } else {
            "paid_total"
        };
        assert_eq!(result["items"][0][field], MAX_SAFE);
        if table == "contracts" {
            core.connection().execute_batch(
                "INSERT INTO transactions(date,type,amount,category,project_id,supplier_id) VALUES('2026-12-07','income',1,'其他',1,1);"
            ).unwrap();
            let error = core.request("GET", "/suppliers?q=甲", None).unwrap_err();
            assert_eq!(error.status, 409, "payable balance alone exceeds MAX_SAFE");
            core.connection()
                .execute_batch("DELETE FROM transactions;")
                .unwrap();
        }
        core.connection()
            .execute_batch(&format!(
                "UPDATE {table} SET amount=amount+1 WHERE amount=7199254740991;"
            ))
            .unwrap();
        let error = core.request("GET", "/suppliers?q=甲", None).unwrap_err();
        assert_eq!(error.status, 409);
        assert!(error.error.contains("安全整数"));
        assert_eq!(get(&mut core, "/suppliers?q=丁")["items"][0][field], 0);
    }
}

#[test]
fn refunds_can_cancel_an_intermediate_sum_above_the_safe_integer_limit() {
    let (_directory, mut core) = setup();
    core.connection()
        .execute_batch(
            "DELETE FROM transactions;
        WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<2002)
        INSERT INTO transactions(date,type,amount,category,project_id,supplier_id)
        SELECT '2026-12-07',CASE WHEN x<=1001 THEN 'expense' ELSE 'income' END,
            9000000000000,'其他',1,1 FROM n;",
        )
        .unwrap();
    let supplier = &get(&mut core, "/suppliers?q=甲")["items"][0];
    assert_eq!(supplier["purchase_total"], 1000);
    assert_eq!(supplier["paid_total"], 0);
    assert_eq!(supplier["payable_balance"], 1000);
    let detail = get(&mut core, "/suppliers/1");
    assert_eq!(detail["paid_total"], supplier["paid_total"]);
}
