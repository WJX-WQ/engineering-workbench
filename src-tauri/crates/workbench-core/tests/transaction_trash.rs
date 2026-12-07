use rusqlite::Connection;
use serde_json::{json, Value};
use std::sync::{Arc, Barrier};
use tempfile::TempDir;
use workbench_core::{Core, CoreError, SUPPORTED_SCHEMA_VERSION};

const TODAY: &str = "2026-12-07";
const SEED: &str = "
INSERT INTO projects(id,name) VALUES(1,'原项目'),(2,'另一个项目');
INSERT INTO suppliers(id,name) VALUES(1,'原材料商'),(2,'另一个材料商');
INSERT INTO contracts(id,number,name,type,counterparty,amount,sign_date,start_date,end_date,project_id,supplier_id)
VALUES(1,'C1','原采购合同','procurement','原材料商',100000,'2026-01-01','2026-01-01','2027-12-31',1,1),
      (2,'C2','另一个合同','procurement','另一个材料商',200000,'2026-01-01','2026-01-01','2027-12-31',2,2);
INSERT INTO contract_payments(id,contract_id,name,direction,amount,planned_date)
VALUES(1,1,'原付款节点','payable',10000,'2027-01-01');";

fn setup() -> (TempDir, Core) {
    let root = tempfile::tempdir().unwrap();
    let core = Core::open(":memory:", root.path().join("uploads"), Some(TODAY.into())).unwrap();
    core.connection().execute_batch(SEED).unwrap();
    (root, core)
}
fn call(core: &mut Core, method: &str, path: &str, body: Option<Value>) -> Value {
    core.request(method, path, body)
        .unwrap_or_else(|error| panic!("{method} {path}: {error:?}"))
}
fn get(core: &mut Core, path: &str) -> Value {
    call(core, "GET", path, None)
}
fn create(core: &mut Core, extra: Value) -> Value {
    let mut input = json!({"date":TODAY,"type":"expense","amount":10000,"category":"材料款","project_id":1,"contract_id":1,"supplier_id":1,"payment_id":1,"counterparty":"原单位","note":"第一行\n第二行"});
    for (key, value) in extra.as_object().unwrap() {
        input[key] = value.clone();
    }
    call(core, "POST", "/transactions", Some(input))
}
fn delete(core: &mut Core, id: i64) -> Value {
    assert_eq!(
        call(core, "DELETE", &format!("/transactions/{id}"), None),
        Value::Null
    );
    let archive = get(core, "/transaction-trash?page=1&page_size=20")["items"][0].clone();
    assert_eq!(archive["transaction_id"], id);
    archive
}
fn restore(core: &mut Core, id: i64) -> Value {
    call(
        core,
        "POST",
        &format!("/transaction-trash/{id}/restore"),
        Some(json!({})),
    )
}
fn failed_restore(core: &mut Core, id: i64) -> CoreError {
    let error = core
        .request("POST", &format!("/transaction-trash/{id}/restore"), None)
        .unwrap_err();
    assert_eq!(error.status, 409, "{error:?}");
    assert_eq!(get(core, "/transaction-trash")["total"], 1);
    assert_eq!(get(core, "/transactions")["total"], 0);
    assert!(core.connection().is_autocommit());
    error
}
fn scalar(core: &Core, sql: &str) -> i64 {
    core.connection()
        .query_row(sql, [], |row| row.get(0))
        .unwrap()
}

#[test]
fn delete_and_restore_preserve_all_fields_and_recompute_refund_node_and_ledger() {
    let (_root, mut core) = setup();
    let original = create(&mut core, json!({}));
    let id = original["id"].as_i64().unwrap();
    let refund = create(
        &mut core,
        json!({"type":"income","amount":500,"payment_id":null,"note":"退款"}),
    );
    assert_eq!(get(&mut core, "/suppliers/1")["paid_total"], 9500);
    let archive = delete(&mut core, id);
    assert_eq!(archive["transaction"], original);
    assert!(archive["deleted_at"].as_str().unwrap().ends_with('Z'));
    let archive_id = archive["id"].as_i64().unwrap();
    assert_eq!(
        get(&mut core, &format!("/transaction-trash/{archive_id}")),
        archive
    );
    assert_eq!(get(&mut core, "/suppliers/1")["paid_total"], -500);
    assert_eq!(
        get(&mut core, "/projects/1/ledger")["summary"]["balance"],
        500
    );
    let payment = &get(&mut core, "/contracts/1")["payments"][0];
    assert_eq!(payment["settled_amount"], 0);
    assert_eq!(payment["remaining_amount"], 10000);
    assert_eq!(payment["status"], "pending");
    assert!(payment["actual_date"].is_null());
    assert_eq!(restore(&mut core, archive_id), original);
    assert_eq!(get(&mut core, "/transaction-trash")["total"], 0);
    assert_eq!(get(&mut core, "/suppliers/1")["paid_total"], 9500);
    assert_eq!(
        get(&mut core, "/projects/1/ledger")["summary"]["balance"],
        -9500
    );
    let payment = &get(&mut core, "/contracts/1")["payments"][0];
    assert_eq!(payment["settled_amount"], 10000);
    assert_eq!(payment["remaining_amount"], 0);
    assert_eq!(payment["status"], "paid");
    assert_eq!(payment["actual_date"], TODAY);
    let refund_archive = delete(&mut core, refund["id"].as_i64().unwrap());
    assert_eq!(get(&mut core, "/suppliers/1")["paid_total"], 10000);
    restore(&mut core, refund_archive["id"].as_i64().unwrap());
    assert_eq!(get(&mut core, "/suppliers/1")["paid_total"], 9500);
    assert_eq!(
        scalar(&core, "SELECT COUNT(*) FROM transaction_trash_events"),
        4
    );
}

#[test]
fn voucher_reference_bytes_and_original_creation_timestamp_survive_restore() {
    let (root, mut core) = setup();
    let uploaded = core
        .save_upload(
            "voucher",
            "voucher.png",
            "image/png",
            &[137, 80, 78, 71, 13, 10, 26, 10],
        )
        .unwrap();
    let url = uploaded["url"].as_str().unwrap();
    let original = create(&mut core, json!({"voucher_url":url}));
    let path = root
        .path()
        .join("uploads")
        .join(url.trim_start_matches("/uploads/"));
    let before = std::fs::read(&path).unwrap();
    let archive = delete(&mut core, original["id"].as_i64().unwrap());
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(archive["transaction"]["voucher_url"], url);
    assert_eq!(
        restore(&mut core, archive["id"].as_i64().unwrap()),
        original
    );
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn missing_or_replaced_voucher_refuses_restore_without_changing_archive() {
    for missing in [true, false] {
        let (root, mut core) = setup();
        let bytes = [137, 80, 78, 71, 13, 10, 26, 10];
        let uploaded = core
            .save_upload("voucher", "voucher.png", "image/png", &bytes)
            .unwrap();
        let url = uploaded["url"].as_str().unwrap();
        let row = create(&mut core, json!({"voucher_url":url}));
        let archive = delete(&mut core, row["id"].as_i64().unwrap());
        let archive_id = archive["id"].as_i64().unwrap();
        let path = root
            .path()
            .join("uploads")
            .join(url.trim_start_matches("/uploads/"));
        assert!(path.is_absolute() && path.starts_with(root.path()));
        if missing {
            std::fs::remove_file(&path).unwrap();
        } else {
            std::fs::write(&path, b"replacement").unwrap();
        }
        let error = failed_restore(&mut core, archive_id);
        assert!(error.error.contains("凭证"));
        assert_eq!(
            scalar(&core, "SELECT COUNT(*) FROM transaction_trash_events"),
            1
        );
        std::fs::write(&path, bytes).unwrap();
        assert_eq!(restore(&mut core, archive_id), row);
    }
}

#[test]
fn absent_voucher_at_deletion_is_recorded_and_never_silently_removed() {
    let (_root, mut core) = setup();
    let row = create(&mut core, json!({}));
    core.connection().execute("UPDATE transactions SET voucher_url='/uploads/00000000-0000-4000-8000-000000000000.png' WHERE id=?",[row["id"].as_i64().unwrap()]).unwrap();
    let archive = delete(&mut core, row["id"].as_i64().unwrap());
    let error = failed_restore(&mut core, archive["id"].as_i64().unwrap());
    assert!(error.error.contains("删除时凭证"));
}

#[test]
fn missing_project_contract_supplier_or_payment_blocks_restore() {
    for sql in [
        "DELETE FROM contract_payments WHERE id=1; DELETE FROM contracts WHERE id=1; DELETE FROM projects WHERE id=1",
        "DELETE FROM contract_payments WHERE id=1; DELETE FROM contracts WHERE id=1",
        "UPDATE contracts SET supplier_id=NULL WHERE id=1; DELETE FROM suppliers WHERE id=1",
        "DELETE FROM contract_payments WHERE id=1",
    ] {
        let (_root,mut core) = setup();
        let row = create(&mut core,json!({}));
        let archive = delete(&mut core,row["id"].as_i64().unwrap());
        core.connection().execute_batch(sql).unwrap();
        failed_restore(&mut core,archive["id"].as_i64().unwrap());
        assert_eq!(scalar(&core,"SELECT COUNT(*) FROM transaction_trash_events"),1);
    }
}

#[test]
fn contract_and_payment_ownership_or_identity_drift_blocks_restore() {
    for sql in [
        "UPDATE contracts SET project_id=2 WHERE id=1",
        "UPDATE contracts SET supplier_id=2 WHERE id=1",
        "UPDATE contract_payments SET contract_id=2 WHERE id=1",
        "UPDATE contract_payments SET direction='receivable' WHERE id=1",
        "UPDATE projects SET created_at='2000-01-01T00:00:00.000Z' WHERE id=1",
        "UPDATE suppliers SET created_at='2000-01-01T00:00:00.000Z' WHERE id=1",
    ] {
        let (_root, mut core) = setup();
        let row = create(&mut core, json!({}));
        let archive = delete(&mut core, row["id"].as_i64().unwrap());
        core.connection().execute_batch(sql).unwrap();
        assert!(failed_restore(&mut core, archive["id"].as_i64().unwrap())
            .error
            .contains("归属"));
    }
}

#[test]
fn harmless_names_can_change_and_legacy_inherited_supplier_remains_nullable() {
    let (_root, mut core) = setup();
    let row = create(&mut core, json!({}));
    core.connection()
        .execute(
            "UPDATE transactions SET supplier_id=NULL WHERE id=?",
            [row["id"].as_i64().unwrap()],
        )
        .unwrap();
    let archive = delete(&mut core, row["id"].as_i64().unwrap());
    assert_eq!(archive["transaction"]["supplier_name"], "原材料商");
    core.connection().execute_batch("UPDATE projects SET name='项目新名称' WHERE id=1; UPDATE suppliers SET name='材料商新名称' WHERE id=1; UPDATE contracts SET name='合同新名称' WHERE id=1; UPDATE contract_payments SET name='节点新名称' WHERE id=1").unwrap();
    let restored = restore(&mut core, archive["id"].as_i64().unwrap());
    assert!(restored["supplier_id"].is_null());
    assert_eq!(restored["supplier_name"], "材料商新名称");
    assert_eq!(restored["project_name"], "项目新名称");
    assert_eq!(get(&mut core, "/suppliers/1")["paid_total"], 10000);
}

#[test]
fn insufficient_current_payment_capacity_or_changed_amount_rolls_back() {
    let (_root, mut core) = setup();
    let row = create(&mut core, json!({}));
    let archive = delete(&mut core, row["id"].as_i64().unwrap());
    let other = create(&mut core, json!({"amount":1000}));
    let error = core
        .request(
            "POST",
            &format!("/transaction-trash/{}/restore", archive["id"]),
            None,
        )
        .unwrap_err();
    assert_eq!(error.status, 409);
    assert!(error.error.contains("剩余金额不足"));
    assert_eq!(get(&mut core, "/transactions")["total"], 1);
    assert_eq!(get(&mut core, "/transaction-trash")["total"], 1);
    call(
        &mut core,
        "DELETE",
        &format!("/transactions/{}", other["id"]),
        None,
    );
    core.connection()
        .execute_batch("UPDATE contract_payments SET amount=5000 WHERE id=1")
        .unwrap();
    assert!(core
        .request(
            "POST",
            &format!("/transaction-trash/{}/restore", archive["id"]),
            None
        )
        .is_err());
    core.connection()
        .execute_batch("UPDATE contract_payments SET amount=10000 WHERE id=1")
        .unwrap();
    assert_eq!(restore(&mut core, archive["id"].as_i64().unwrap()), row);
}

#[test]
fn duplicate_restore_and_redelete_have_one_event_per_archive() {
    let (_root, mut core) = setup();
    let row = create(&mut core, json!({}));
    let first = delete(&mut core, row["id"].as_i64().unwrap());
    let first_id = first["id"].as_i64().unwrap();
    restore(&mut core, first_id);
    let error = core
        .request(
            "POST",
            &format!("/transaction-trash/{first_id}/restore"),
            None,
        )
        .unwrap_err();
    assert_eq!(error.status, 409);
    assert!(error.error.contains("已经恢复"));
    assert_eq!(get(&mut core, "/transactions")["total"], 1);
    assert_eq!(
        core.request("GET", &format!("/transaction-trash/{first_id}"), None)
            .unwrap_err()
            .status,
        404
    );
    let second = delete(&mut core, row["id"].as_i64().unwrap());
    assert_ne!(second["id"], first["id"]);
    assert_eq!(get(&mut core, "/transaction-trash")["total"], 1);
    restore(&mut core, second["id"].as_i64().unwrap());
    assert_eq!(
        scalar(&core, "SELECT COUNT(*) FROM transaction_trash_events"),
        4
    );
}

#[test]
fn original_id_conflict_never_overwrites_live_transaction() {
    let (_root, mut core) = setup();
    let row = create(&mut core, json!({}));
    let archive = delete(&mut core, row["id"].as_i64().unwrap());
    let id = row["id"].as_i64().unwrap();
    core.connection().execute("INSERT INTO transactions(id,date,type,amount,category,project_id,note) VALUES(?,'2026-12-07','income',999,'其他',2,'existing')",[id]).unwrap();
    let error = core
        .request(
            "POST",
            &format!("/transaction-trash/{}/restore", archive["id"]),
            None,
        )
        .unwrap_err();
    assert_eq!(error.status, 409);
    assert!(error.error.contains("编号已被使用"));
    assert_eq!(
        get(&mut core, &format!("/transactions/{id}"))["note"],
        "existing"
    );
    assert_eq!(get(&mut core, "/transaction-trash")["total"], 1);
}

#[test]
fn invalid_archived_money_or_date_fails_revalidation() {
    for (key, value) in [
        ("amount", json!(0)),
        ("amount", json!(9000000000001i64)),
        ("amount", json!(1.5)),
        ("date", json!("2026-02-29")),
        ("date", json!("not-a-date")),
    ] {
        let (_root, mut core) = setup();
        let row = create(&mut core, json!({}));
        let archive = delete(&mut core, row["id"].as_i64().unwrap());
        let mut snapshot = archive["transaction"].clone();
        snapshot[key] = value;
        core.connection()
            .execute(
                "UPDATE transaction_trash SET snapshot_json=? WHERE id=?",
                rusqlite::params![snapshot.to_string(), archive["id"].as_i64().unwrap()],
            )
            .unwrap();
        assert!(failed_restore(&mut core, archive["id"].as_i64().unwrap())
            .error
            .contains("校验"));
    }
}

#[test]
fn incomplete_or_mismatched_archived_references_never_skip_identity_checks() {
    for change in 0..5 {
        let (_root, mut core) = setup();
        let row = create(&mut core, json!({}));
        let archive = delete(&mut core, row["id"].as_i64().unwrap());
        let archive_id = archive["id"].as_i64().unwrap();
        let text: String = core
            .connection()
            .query_row(
                "SELECT references_json FROM transaction_trash WHERE id=?",
                [archive_id],
                |row| row.get(0),
            )
            .unwrap();
        let mut references: Value = serde_json::from_str(&text).unwrap();
        match change {
            0 => {
                references["project"] = Value::Null;
            }
            1 => {
                references["contract"]["id"] = json!(2);
            }
            2 => {
                references["supplier"]
                    .as_object_mut()
                    .unwrap()
                    .remove("created_at");
            }
            3 => {
                references["effective_supplier_id"] = Value::Null;
            }
            _ => {
                references["voucher"] = json!({"url":"/uploads/different.png"});
            }
        }
        core.connection()
            .execute(
                "UPDATE transaction_trash SET references_json=? WHERE id=?",
                rusqlite::params![references.to_string(), archive_id],
            )
            .unwrap();
        failed_restore(&mut core, archive_id);
        assert_eq!(
            scalar(&core, "SELECT COUNT(*) FROM transaction_trash_events"),
            1
        );
    }
}

#[test]
fn failed_delete_event_rolls_back_archive_live_row_and_payment_status() {
    let (_root, mut core) = setup();
    let row = create(&mut core, json!({}));
    core.connection().execute_batch("CREATE TRIGGER reject_delete_event BEFORE INSERT ON transaction_trash_events WHEN NEW.event='deleted' BEGIN SELECT RAISE(ABORT,'forced delete failure'); END").unwrap();
    assert!(core
        .request("DELETE", &format!("/transactions/{}", row["id"]), None)
        .is_err());
    assert_eq!(get(&mut core, "/transaction-trash")["total"], 0);
    assert_eq!(get(&mut core, "/transactions")["total"], 1);
    assert_eq!(
        get(&mut core, "/contracts/1")["payments"][0]["status"],
        "paid"
    );
    assert_eq!(
        scalar(&core, "SELECT COUNT(*) FROM transaction_trash_events"),
        0
    );
    assert!(core.connection().is_autocommit());
}

#[test]
fn failed_restore_event_rolls_back_row_archive_marker_and_payment_status() {
    let (_root, mut core) = setup();
    let row = create(&mut core, json!({}));
    let archive = delete(&mut core, row["id"].as_i64().unwrap());
    core.connection().execute_batch("CREATE TRIGGER reject_restore_event BEFORE INSERT ON transaction_trash_events WHEN NEW.event='restored' BEGIN SELECT RAISE(ABORT,'forced restore failure'); END").unwrap();
    assert!(core
        .request(
            "POST",
            &format!("/transaction-trash/{}/restore", archive["id"]),
            None
        )
        .is_err());
    assert_eq!(get(&mut core, "/transaction-trash")["total"], 1);
    assert_eq!(get(&mut core, "/transactions")["total"], 0);
    assert_eq!(
        get(&mut core, "/contracts/1")["payments"][0]["status"],
        "pending"
    );
    assert_eq!(
        scalar(&core, "SELECT COUNT(*) FROM transaction_trash_events"),
        1
    );
    core.connection()
        .execute_batch("DROP TRIGGER reject_restore_event")
        .unwrap();
    assert_eq!(restore(&mut core, archive["id"].as_i64().unwrap()), row);
}

#[test]
fn pagination_excludes_restored_entries_orders_deletions_and_rejects_bad_ranges() {
    let (_root, mut core) = setup();
    let mut archive_ids = vec![];
    for amount in 1..=5 {
        let row = create(&mut core, json!({"payment_id":null,"amount":amount}));
        archive_ids.push(
            delete(&mut core, row["id"].as_i64().unwrap())["id"]
                .as_i64()
                .unwrap(),
        );
    }
    restore(&mut core, archive_ids[2]);
    let page = get(&mut core, "/transaction-trash?page=1&page_size=2");
    assert_eq!(page["total"], 4);
    assert_eq!(page["items"][0]["id"], archive_ids[4]);
    assert_eq!(page["items"][1]["id"], archive_ids[3]);
    let page = get(&mut core, "/transaction-trash?page=2&page_size=2");
    assert_eq!(page["items"][0]["id"], archive_ids[1]);
    assert_eq!(page["items"][1]["id"], archive_ids[0]);
    assert_eq!(
        get(&mut core, "/transaction-trash?page=3&page_size=2")["items"],
        json!([])
    );
    for path in [
        "/transaction-trash?page=0",
        "/transaction-trash?page_size=101",
        "/transaction-trash?page=9007199254740991&page_size=100",
    ] {
        assert_eq!(
            core.request("GET", path, None).unwrap_err().status,
            400,
            "{path}"
        );
    }
}

#[test]
fn schema_three_migrates_additively_and_archive_survives_reopen() {
    let root = tempfile::tempdir().unwrap();
    let database = root.path().join("old.sqlite");
    let uploads = root.path().join("uploads");
    let old = Connection::open(&database).unwrap();
    old.execute_batch(include_str!("../src/schema.sql"))
        .unwrap();
    old.execute_batch(SEED).unwrap();
    old.pragma_update(None, "user_version", 3).unwrap();
    drop(old);
    let mut core = Core::open(&database, &uploads, Some(TODAY.into())).unwrap();
    assert_eq!(SUPPORTED_SCHEMA_VERSION, 4);
    assert_eq!(scalar(&core, "PRAGMA user_version"), 4);
    assert_eq!(get(&mut core, "/transaction-trash")["total"], 0);
    assert_eq!(scalar(&core, "SELECT COUNT(*) FROM projects"), 2);
    let original = create(&mut core, json!({}));
    let archive = delete(&mut core, original["id"].as_i64().unwrap());
    drop(core);
    let mut reopened = Core::open(&database, &uploads, Some(TODAY.into())).unwrap();
    assert_eq!(
        get(&mut reopened, "/transaction-trash")["items"][0],
        archive
    );
    assert_eq!(
        restore(&mut reopened, archive["id"].as_i64().unwrap()),
        original
    );
    let newer = create(&mut reopened, json!({"payment_id":null,"amount":1}));
    assert!(newer["id"].as_i64().unwrap() > original["id"].as_i64().unwrap());
    drop(reopened);
    let mut reopened = Core::open(&database, &uploads, Some(TODAY.into())).unwrap();
    assert_eq!(get(&mut reopened, "/transaction-trash")["total"], 0);
    assert_eq!(
        scalar(&reopened, "SELECT COUNT(*) FROM transaction_trash_events"),
        2
    );
}

#[test]
fn concurrent_restores_from_two_connections_book_once() {
    let root = tempfile::tempdir().unwrap();
    let database = root.path().join("concurrent.sqlite");
    let uploads = root.path().join("uploads");
    let mut core = Core::open(&database, &uploads, Some(TODAY.into())).unwrap();
    core.connection().execute_batch(SEED).unwrap();
    let row = create(&mut core, json!({}));
    let archive = delete(&mut core, row["id"].as_i64().unwrap());
    let archive_id = archive["id"].as_i64().unwrap();
    let other = Core::open(&database, &uploads, Some(TODAY.into())).unwrap();
    let start = Arc::new(Barrier::new(2));
    let workers: Vec<_> = [core, other]
        .into_iter()
        .map(|mut connection| {
            let start = start.clone();
            std::thread::spawn(move || {
                start.wait();
                connection.request(
                    "POST",
                    &format!("/transaction-trash/{archive_id}/restore"),
                    None,
                )
            })
        })
        .collect();
    let results: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    let error = results.into_iter().find_map(Result::err).unwrap();
    assert_eq!(error.status, 409, "{error:?}");
    let core = Core::open(&database, &uploads, Some(TODAY.into())).unwrap();
    assert_eq!(scalar(&core, "SELECT COUNT(*) FROM transactions"), 1);
    assert_eq!(
        scalar(
            &core,
            "SELECT COUNT(*) FROM transaction_trash WHERE restored_at IS NULL"
        ),
        0
    );
    assert_eq!(
        scalar(
            &core,
            "SELECT COUNT(*) FROM transaction_trash_events WHERE event='restored'"
        ),
        1
    );
}
