use crate::{attachments, backup, paths::Paths};
use rusqlite::Connection;
use serde_json::json;
use std::{
    fs,
    path::{Path, PathBuf},
};
use tempfile::TempDir;
use workbench_core::{Core, SUPPORTED_SCHEMA_VERSION};

fn ledger(root: &Path, name: &str) -> (Paths, Option<Core>) {
    let data = root.join(name);
    let uploads = data.join("uploads");
    fs::create_dir_all(&uploads).unwrap();
    let paths = Paths {
        data: data.clone(),
        uploads: uploads.clone(),
        cache: root.join(format!(".{name}-cache")),
        portable: false,
        data_override: true,
        migration_sources: Vec::new(),
    };
    let core = Core::open(
        data.join("workbench.sqlite"),
        uploads,
        Some("2026-12-05".into()),
    )
    .unwrap();
    (paths, Some(core))
}
fn add_project(core: &mut Option<Core>) {
    core.as_mut()
        .unwrap()
        .request(
            "POST",
            "/projects",
            Some(json!({"name":"中文工程：备份验收"})),
        )
        .unwrap();
}
fn snapshot(core: &Option<Core>, paths: &Paths, root: &Path) -> PathBuf {
    let destination = root.join("备份保存位置");
    fs::create_dir_all(&destination).unwrap();
    let result = backup::create_backup(core.as_ref().unwrap(), paths, &destination).unwrap();
    PathBuf::from(result["path"].as_str().unwrap())
}
fn count(core: &Option<Core>) -> i64 {
    core.as_ref()
        .unwrap()
        .connection()
        .query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))
        .unwrap()
}
fn legacy(root: &Path) -> PathBuf {
    let (paths, mut core) = ledger(root, "旧版源账本");
    add_project(&mut core);
    let source = snapshot(&core, &paths, root);
    fs::remove_file(source.join("backup-manifest.json")).unwrap();
    source
}
#[test]
fn backup_captures_committed_wal_and_unicode_attachments() {
    let root = TempDir::new().unwrap();
    let (paths, mut core) = ledger(root.path(), "中文运行账本");
    core.as_ref()
        .unwrap()
        .connection()
        .pragma_update(None, "wal_autocheckpoint", 0)
        .unwrap();
    add_project(&mut core);
    let upload = attachments::save_upload(
        &paths.uploads,
        "voucher",
        "%E5%87%AD%E8%AF%81.png",
        &[137, 80, 78, 71, 13, 10, 26, 10],
    )
    .unwrap();
    core.as_mut().unwrap().request("POST","/transactions",Some(json!({"date":"2026-12-05","type":"expense","amount":12345,"category":"材料款","project_id":1,"voucher_url":upload["url"]}))).unwrap();
    let memo = core
        .as_mut()
        .unwrap()
        .request(
            "POST",
            "/memos",
            Some(json!({"title":"快照备忘","content":"保留完整正文\n第二行","project_id":1})),
        )
        .unwrap();
    assert!(
        paths
            .data
            .join("workbench.sqlite-wal")
            .metadata()
            .unwrap()
            .len()
            > 0
    );
    let source = snapshot(&core, &paths, root.path());
    let connection = Connection::open(source.join("workbench.sqlite")).unwrap();
    assert_eq!(
        connection
            .query_row("SELECT amount FROM transactions", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        12345
    );
    drop(connection);
    assert!(!source.join("workbench.sqlite-wal").exists());
    assert!(!source.join("workbench.sqlite-shm").exists());
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(source.join("backup-manifest.json")).unwrap()).unwrap();
    assert_eq!(manifest["attachments"], 1);
    assert_eq!(manifest["schemaVersion"], SUPPORTED_SCHEMA_VERSION);
    let source_hash = fs::read(source.join("workbench.sqlite")).unwrap();
    let (target, mut imported) = ledger(root.path(), "导入目标");
    backup::import_backup(&mut imported, &target, &source).unwrap();
    assert_eq!(count(&imported), 1);
    assert_eq!(
        imported
            .as_mut()
            .unwrap()
            .request("GET", "/memos/1", None)
            .unwrap(),
        memo
    );
    assert_eq!(
        fs::read(source.join("workbench.sqlite")).unwrap(),
        source_hash
    );
    assert!(!source.join("workbench.sqlite-wal").exists());
    assert!(target
        .uploads
        .join(
            upload["url"]
                .as_str()
                .unwrap()
                .strip_prefix("/uploads/")
                .unwrap()
        )
        .is_file());
}
#[test]
fn manifest_tampering_and_unlisted_files_leave_target_empty() {
    let root = TempDir::new().unwrap();
    let (paths, mut core) = ledger(root.path(), "源");
    add_project(&mut core);
    let source = snapshot(&core, &paths, root.path());
    let (target, mut imported) = ledger(root.path(), "目标");
    let database = source.join("workbench.sqlite");
    let original = fs::read(&database).unwrap();
    fs::write(&database, b"tampered database").unwrap();
    assert_eq!(
        backup::import_backup(&mut imported, &target, &source)
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(count(&imported), 0);
    fs::write(&database, &original).unwrap();
    fs::write(
        source.join("uploads/12345678-1234-4234-8234-123456789abc.png"),
        [137, 80, 78, 71, 13, 10, 26, 10],
    )
    .unwrap();
    assert_eq!(
        backup::import_backup(&mut imported, &target, &source)
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(count(&imported), 0);
}
#[test]
fn legacy_backup_import_is_explicit_and_nonempty_target_is_preserved() {
    let root = TempDir::new().unwrap();
    let source = legacy(root.path());
    let original = fs::read(source.join("workbench.sqlite")).unwrap();
    let (target, mut imported) = ledger(root.path(), "空白目标");
    backup::import_backup(&mut imported, &target, &source).unwrap();
    assert_eq!(count(&imported), 1);
    assert_eq!(
        backup::import_backup(&mut imported, &target, &source)
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(count(&imported), 1);
    assert_eq!(fs::read(source.join("workbench.sqlite")).unwrap(), original);
}
#[test]
fn future_schema_and_live_wal_sources_are_rejected_without_mutating_either_ledger() {
    let root = TempDir::new().unwrap();
    let source = legacy(root.path());
    let connection = Connection::open(source.join("workbench.sqlite")).unwrap();
    connection
        .pragma_update(None, "user_version", SUPPORTED_SCHEMA_VERSION + 1)
        .unwrap();
    drop(connection);
    let before = fs::read(source.join("workbench.sqlite")).unwrap();
    let (target, mut imported) = ledger(root.path(), "目标");
    assert_eq!(
        backup::import_backup(&mut imported, &target, &source)
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(count(&imported), 0);
    assert_eq!(fs::read(source.join("workbench.sqlite")).unwrap(), before);
    fs::write(source.join("workbench.sqlite-wal"), []).unwrap();
    assert_eq!(
        backup::import_backup(&mut imported, &target, &source)
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(count(&imported), 0);
}
#[test]
fn invalid_database_and_oversized_attachment_leave_existing_empty_ledger_usable() {
    let root = TempDir::new().unwrap();
    let source = legacy(root.path());
    let database = source.join("workbench.sqlite");
    let original = fs::read(&database).unwrap();
    let (target, mut imported) = ledger(root.path(), "目标");
    fs::write(&database, b"invalid sqlite").unwrap();
    assert!(backup::import_backup(&mut imported, &target, &source).is_err());
    assert_eq!(count(&imported), 0);
    fs::write(&database, &original).unwrap();
    let large =
        fs::File::create(source.join("uploads/12345678-1234-4234-8234-123456789abc.png")).unwrap();
    large
        .set_len((attachments::MAX_UPLOAD_BYTES + 1) as u64)
        .unwrap();
    drop(large);
    assert_eq!(
        backup::import_backup(&mut imported, &target, &source)
            .unwrap_err()
            .status,
        413
    );
    assert_eq!(count(&imported), 0);
    assert!(!fs::read_dir(root.path()).unwrap().any(|p| p
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".rust-import-")));
    add_project(&mut imported);
    assert_eq!(count(&imported), 1);
}
#[test]
fn memo_only_target_is_not_an_empty_ledger_and_cannot_be_overwritten() {
    let root = TempDir::new().unwrap();
    let source = legacy(root.path());
    let (target, mut imported) = ledger(root.path(), "仅备忘录的目标");
    let memo = imported
        .as_mut()
        .unwrap()
        .request(
            "POST",
            "/memos",
            Some(json!({"title":"绝不能覆盖","content":"目标只有这一条备忘录"})),
        )
        .unwrap();
    let error = backup::import_backup(&mut imported, &target, &source).unwrap_err();
    assert_eq!(error.status, 409);
    assert_eq!(count(&imported), 0);
    assert_eq!(
        imported
            .as_mut()
            .unwrap()
            .request("GET", "/memos/1", None)
            .unwrap(),
        memo
    );
    assert_eq!(
        imported
            .as_mut()
            .unwrap()
            .request("GET", "/memos", None)
            .unwrap()["total"],
        1
    );
}

#[test]
fn trash_only_target_is_not_an_empty_ledger_and_its_archive_is_preserved() {
    let root = TempDir::new().unwrap();
    let source = legacy(root.path());
    let (target, mut imported) = ledger(root.path(), "仅回收站的目标");
    let snapshot = json!({"id":77,"date":"2026-12-05","type":"expense","amount":12345,"category":"其他","project_id":9,"note":"项目已删除，档案不能覆盖"}).to_string();
    let references = json!({"project":{"id":9,"created_at":"2026-12-01T00:00:00Z"},"contract":null,"supplier":null,"payment":null,"voucher":null,"effective_supplier_id":null}).to_string();
    let database = imported.as_ref().unwrap().connection();
    database.execute(
        "INSERT INTO transaction_trash(id,transaction_id,snapshot_json,references_json,deleted_at) VALUES (1,77,?1,?2,'2026-12-05T12:00:00.000Z')",
        rusqlite::params![snapshot, references],
    ).unwrap();
    database.execute(
        "INSERT INTO transaction_trash_events(id,trash_id,transaction_id,event,occurred_at) VALUES (1,1,77,'deleted','2026-12-05T12:00:00.000Z')",
        [],
    ).unwrap();
    for table in [
        "projects",
        "suppliers",
        "transactions",
        "contracts",
        "contract_payments",
        "material_prices",
        "memos",
    ] {
        assert_eq!(
            database
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row
                    .get::<_, i64>(0),)
                .unwrap(),
            0,
            "fixture must contain no active data in {table}"
        );
    }
    assert!(fs::read_dir(&target.uploads).unwrap().next().is_none());
    let archive_state = |core: &Option<Core>| {
        [
            "SELECT json_group_array(json_object('id',id,'transaction_id',transaction_id,'snapshot_json',snapshot_json,'references_json',references_json,'deleted_at',deleted_at,'restored_at',restored_at,'restored_transaction_id',restored_transaction_id)) FROM (SELECT * FROM transaction_trash ORDER BY id)",
            "SELECT json_group_array(json_object('id',id,'trash_id',trash_id,'transaction_id',transaction_id,'event',event,'occurred_at',occurred_at)) FROM (SELECT * FROM transaction_trash_events ORDER BY id)",
        ].map(|sql| core.as_ref().unwrap().connection().query_row(sql, [], |row| row.get::<_, String>(0)).unwrap())
    };
    let before = archive_state(&imported);
    let error = backup::import_backup(&mut imported, &target, &source).unwrap_err();
    assert_eq!(error.status, 409);
    assert!(error.error.contains("空账本"));
    assert_eq!(archive_state(&imported), before);
    assert_eq!(count(&imported), 0);
    assert!(!fs::read_dir(root.path()).unwrap().any(|entry| {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        name.starts_with(".rust-import-") || name.starts_with(".empty-before-import-")
    }));
}

#[test]
fn version_one_and_two_snapshots_import_additively_without_modifying_sources() {
    for version in [1, 2] {
        let root = TempDir::new().unwrap();
        let (paths, mut core) = ledger(root.path(), "旧schema源");
        add_project(&mut core);
        core.as_mut().unwrap().request("POST", "/transactions", Some(json!({"date":"2026-12-05","type":"expense","amount":4567,"category":"其他","project_id":1}))).unwrap();
        let db = core.as_ref().unwrap().connection();
        db.execute_batch("DROP TABLE memos;").unwrap();
        if version == 1 {
            db.execute_batch("DROP TABLE material_prices;").unwrap();
        }
        db.pragma_update(None, "user_version", version).unwrap();
        let source = snapshot(&core, &paths, root.path());
        let original = fs::read(source.join("workbench.sqlite")).unwrap();
        let (target, mut imported) = ledger(root.path(), "升级导入目标");
        backup::import_backup(&mut imported, &target, &source).unwrap();
        assert_eq!(count(&imported), 1);
        assert_eq!(
            imported
                .as_ref()
                .unwrap()
                .connection()
                .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            SUPPORTED_SCHEMA_VERSION
        );
        let opened = imported.as_mut().unwrap();
        assert_eq!(
            opened.request("GET", "/transactions", None).unwrap()["summary"]["expense"],
            4567
        );
        assert_eq!(
            opened.request("GET", "/memos", None).unwrap(),
            json!({"items":[],"total":0})
        );
        let memo = opened
            .request(
                "POST",
                "/memos",
                Some(json!({"title":"升级后可用","project_id":1})),
            )
            .unwrap();
        assert_eq!(memo["project_name"], "中文工程：备份验收");
        assert_eq!(fs::read(source.join("workbench.sqlite")).unwrap(), original);
    }
}

#[test]
fn future_schema_backup_is_rejected_before_writing_a_snapshot() {
    let root = TempDir::new().unwrap();
    let (paths, core) = ledger(root.path(), "future-source");
    core.as_ref()
        .unwrap()
        .connection()
        .pragma_update(None, "user_version", SUPPORTED_SCHEMA_VERSION + 1)
        .unwrap();
    let destination = root.path().join("destination");
    fs::create_dir(&destination).unwrap();
    let error = backup::create_backup(core.as_ref().unwrap(), &paths, &destination).unwrap_err();
    assert_eq!(error.status, 409);
    assert!(error
        .error
        .contains(&format!("schema {SUPPORTED_SCHEMA_VERSION}")));
    assert!(fs::read_dir(&destination).unwrap().next().is_none());
}

#[cfg(windows)]
#[test]
fn windows_directory_swap_failure_reopens_original_ledger() {
    use std::os::windows::fs::OpenOptionsExt;
    let root = TempDir::new().unwrap();
    let source = legacy(root.path());
    let (target, mut imported) = ledger(root.path(), "目录锁定目标");
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .custom_flags(0x0200_0000)
        .open(&target.data)
        .unwrap();
    assert!(backup::import_backup(&mut imported, &target, &source).is_err());
    assert_eq!(count(&imported), 0);
    drop(held);
    add_project(&mut imported);
    assert_eq!(count(&imported), 1);
    assert!(!fs::read_dir(root.path()).unwrap().any(|p| p
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".rust-import-")));
}
