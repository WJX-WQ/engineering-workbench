//! Isolated integration harness: compiles the new module before main.rs wiring.
//! Every ledger, attachment, backup, and configuration below belongs to TempDir.
#![allow(dead_code)]
#[path = "../src/attachments.rs"]
mod attachments;
#[path = "../src/automatic_backup.rs"]
mod automatic_backup;
#[path = "../src/backup.rs"]
mod backup;
#[path = "../src/migration.rs"]
mod migration;
#[path = "../src/paths.rs"]
mod paths;

use automatic_backup::AutomaticBackups;
use chrono::{DateTime, Duration, FixedOffset};
use paths::{DesktopError, Paths};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};
use tempfile::TempDir;
use workbench_core::Core;

fn ledger(root: &Path, name: &str) -> (Paths, Core, AutomaticBackups) {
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
        Some("2026-12-07".into()),
    )
    .unwrap();
    let manager = AutomaticBackups::new(data);
    (paths, core, manager)
}
fn base_time() -> DateTime<FixedOffset> {
    // The scheduler clock stays ahead of real completion, including future CI runs.
    DateTime::parse_from_rfc3339("2099-12-07T23:58:00+08:00").unwrap()
}
fn settings(schedule: &str, retain: u16) -> Value {
    json!({"enabled":true,"schedule":schedule,"intervalHours":6,"retentionCount":retain})
}
fn run(
    manager: &AutomaticBackups,
    core: &Core,
    paths: &Paths,
    at: DateTime<FixedOffset>,
) -> PathBuf {
    let operation = manager.claim_due(at).unwrap().expect("backup due");
    let snapshot = backup::create_backup(core, paths, operation.destination());
    let record = operation.complete(snapshot).unwrap();
    assert_eq!(record["status"], "success");
    PathBuf::from(record["path"].as_str().unwrap())
}
fn stored(paths: &Paths) -> Value {
    serde_json::from_slice(&fs::read(paths.data.join("automatic-backup-settings.json")).unwrap())
        .unwrap()
}

#[test]
fn automatic_defaults_are_disabled_and_do_not_create_backups() {
    let root = TempDir::new().unwrap();
    let (paths, _core, manager) = ledger(root.path(), "账本");
    let state = manager.state().unwrap();
    assert_eq!(
        state["settings"],
        json!({"enabled":false,"schedule":"daily","intervalHours":6,"retentionCount":7})
    );
    assert_eq!(state["busy"], false);
    assert!(state["lastSuccess"].is_null());
    assert!(manager.claim_due(base_time()).unwrap().is_none());
    assert!(!root.path().join("automatic-backups").exists());
    assert!(!paths.data.join("automatic-backup-settings.json").exists());
}

#[test]
fn automatic_settings_validate_and_persist_without_changing_invalid_requests() {
    let root = TempDir::new().unwrap();
    let (paths, _core, manager) = ledger(root.path(), "账本");
    let candidate = settings("interval", 12);
    manager.save(candidate.clone()).unwrap();
    let original = fs::read(paths.data.join("automatic-backup-settings.json")).unwrap();
    for bad in [
        Value::Null,
        json!({"enabled":true}),
        json!({"enabled":"yes","schedule":"daily","intervalHours":6,"retentionCount":7}),
        json!({"enabled":true,"schedule":"weekly","intervalHours":6,"retentionCount":7}),
        json!({"enabled":true,"schedule":"daily","intervalHours":0,"retentionCount":7}),
        json!({"enabled":true,"schedule":"daily","intervalHours":169,"retentionCount":7}),
        json!({"enabled":true,"schedule":"daily","intervalHours":1.5,"retentionCount":7}),
        json!({"enabled":true,"schedule":"daily","intervalHours":6,"retentionCount":0}),
        json!({"enabled":true,"schedule":"daily","intervalHours":6,"retentionCount":101}),
        json!({"enabled":true,"schedule":"daily","intervalHours":6,"retentionCount":7,"directory":"C:\\other"}),
    ] {
        assert_eq!(manager.save(bad).unwrap_err().status, 400);
        assert_eq!(
            fs::read(paths.data.join("automatic-backup-settings.json")).unwrap(),
            original
        );
    }
    let restarted = AutomaticBackups::new(paths.data.clone());
    assert_eq!(restarted.state().unwrap()["settings"], candidate);
    assert!(uuid::Uuid::parse_str(stored(&paths)["ledgerId"].as_str().unwrap()).is_ok());
    assert!(!root.path().join("automatic-backups").exists());
}

#[test]
fn automatic_daily_uses_local_calendar_and_survives_restart() {
    let root = TempDir::new().unwrap();
    let (paths, core, manager) = ledger(root.path(), "账本");
    manager.save(settings("daily", 7)).unwrap();
    let first = run(&manager, &core, &paths, base_time());
    assert!(first.join("backup-manifest.json").is_file());
    assert!(manager
        .claim_due(base_time() + Duration::minutes(1))
        .unwrap()
        .is_none());
    let restarted = AutomaticBackups::new(paths.data.clone());
    assert!(restarted
        .claim_due(base_time() + Duration::minutes(1))
        .unwrap()
        .is_none());
    let second = run(
        &restarted,
        &core,
        &paths,
        base_time() + Duration::minutes(2),
    );
    assert_ne!(first, second);
    assert_eq!(
        restarted.state().unwrap()["lastSuccess"]["localDate"],
        "2099-12-08"
    );
}

#[test]
fn automatic_interval_waits_for_elapsed_hours_across_restart() {
    let root = TempDir::new().unwrap();
    let (paths, core, manager) = ledger(root.path(), "账本");
    manager.save(settings("interval", 7)).unwrap();
    run(&manager, &core, &paths, base_time());
    let restarted = AutomaticBackups::new(paths.data.clone());
    assert!(restarted
        .claim_due(base_time() + Duration::hours(6) - Duration::seconds(1))
        .unwrap()
        .is_none());
    run(&restarted, &core, &paths, base_time() + Duration::hours(6));
    assert!(restarted
        .claim_due(base_time() + Duration::hours(7))
        .unwrap()
        .is_none());
}

#[test]
fn automatic_failure_preserves_success_and_retries_after_five_minutes() {
    let root = TempDir::new().unwrap();
    let (paths, core, manager) = ledger(root.path(), "账本");
    manager.save(settings("daily", 1)).unwrap();
    let good = run(&manager, &core, &paths, base_time());
    let failed_at = base_time() + Duration::days(1);
    let operation = manager.claim_due(failed_at).unwrap().unwrap();
    assert_eq!(
        operation
            .complete(Err(DesktopError::new(503, "fixture snapshot failed")))
            .unwrap_err()
            .status,
        503
    );
    let state = manager.state().unwrap();
    assert_eq!(state["lastRun"]["status"], "failed");
    assert_eq!(state["lastFailure"]["message"], "fixture snapshot failed");
    assert_eq!(
        state["lastSuccess"]["path"],
        good.to_string_lossy().as_ref()
    );
    assert!(good.exists());
    let restarted = AutomaticBackups::new(paths.data.clone());
    assert!(restarted
        .claim_due(failed_at + Duration::minutes(5) - Duration::seconds(1))
        .unwrap()
        .is_none());
    let recovered = run(&restarted, &core, &paths, failed_at + Duration::minutes(5));
    assert!(recovered.exists());
    assert!(!good.exists());
    assert_eq!(
        restarted.state().unwrap()["lastFailure"]["message"],
        "fixture snapshot failed"
    );
}

#[test]
fn automatic_claim_prevents_reentry_and_drop_releases_guard() {
    let root = TempDir::new().unwrap();
    let (_paths, _core, manager) = ledger(root.path(), "账本");
    manager.save(settings("daily", 7)).unwrap();
    let operation = manager.claim_due(base_time()).unwrap().unwrap();
    assert_eq!(manager.state().unwrap()["busy"], true);
    let cloned = manager.clone();
    assert!(cloned.claim_due(base_time()).unwrap().is_none());
    assert_eq!(
        cloned.save(settings("interval", 3)).unwrap_err().status,
        409
    );
    drop(operation);
    assert_eq!(manager.state().unwrap()["busy"], false);
    assert_eq!(manager.state().unwrap()["lastRun"]["status"], "failed");
    assert!(cloned
        .claim_due(base_time() + Duration::minutes(5))
        .unwrap()
        .is_some());
}

#[test]
fn automatic_retention_preserves_manual_foreign_modified_and_incomplete_directories() {
    let root = TempDir::new().unwrap();
    let (paths_a, core_a, manager_a) = ledger(root.path(), "账本甲");
    let (paths_b, core_b, manager_b) = ledger(root.path(), "账本乙");
    manager_a.save(settings("daily", 2)).unwrap();
    manager_b.save(settings("daily", 1)).unwrap();
    let modified = run(&manager_a, &core_a, &paths_a, base_time());
    let old_valid = run(
        &manager_a,
        &core_a,
        &paths_a,
        base_time() + Duration::days(1),
    );
    let foreign = run(&manager_b, &core_b, &paths_b, base_time());
    assert_ne!(stored(&paths_a)["ledgerId"], stored(&paths_b)["ledgerId"]);
    let destination = root.path().join("automatic-backups");
    let manual = backup::create_backup(&core_a, &paths_a, &destination).unwrap();
    let manual = PathBuf::from(manual["path"].as_str().unwrap());
    let incomplete = destination.join(format!("automatic-backup-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&incomplete).unwrap();
    fs::write(incomplete.join("unfinished.txt"), b"not a completed backup").unwrap();
    fs::write(
        modified.join("private-note.txt"),
        b"a user file must not be removed",
    )
    .unwrap();
    manager_a.save(settings("daily", 1)).unwrap();
    let latest = run(
        &manager_a,
        &core_a,
        &paths_a,
        base_time() + Duration::days(2),
    );
    assert!(!old_valid.exists());
    assert!(latest.exists());
    assert!(modified.join("private-note.txt").is_file());
    assert!(manual.join("workbench.sqlite").is_file());
    assert!(foreign.join("workbench.sqlite").is_file());
    assert!(incomplete.join("unfinished.txt").is_file());
}

#[test]
fn automatic_retention_reverifies_hashes_and_keeps_tampered_backups() {
    let root = TempDir::new().unwrap();
    let (paths, core, manager) = ledger(root.path(), "账本");
    manager.save(settings("daily", 1)).unwrap();
    let old = run(&manager, &core, &paths, base_time());
    let original_manifest = fs::read(old.join("backup-manifest.json")).unwrap();
    fs::write(
        old.join("workbench.sqlite"),
        b"changed after successful verification",
    )
    .unwrap();
    let latest = run(&manager, &core, &paths, base_time() + Duration::days(1));
    assert!(latest.exists());
    assert_eq!(
        fs::read(old.join("workbench.sqlite")).unwrap(),
        b"changed after successful verification"
    );
    assert_eq!(
        fs::read(old.join("backup-manifest.json")).unwrap(),
        original_manifest
    );
}

#[test]
fn automatic_new_snapshot_must_pass_manifest_before_success_or_pruning() {
    let root = TempDir::new().unwrap();
    let (paths, core, manager) = ledger(root.path(), "账本");
    manager.save(settings("daily", 1)).unwrap();
    let old = run(&manager, &core, &paths, base_time());
    let operation = manager
        .claim_due(base_time() + Duration::days(1))
        .unwrap()
        .unwrap();
    let snapshot = backup::create_backup(&core, &paths, operation.destination()).unwrap();
    let failed_path = PathBuf::from(snapshot["path"].as_str().unwrap());
    fs::write(failed_path.join("workbench.sqlite"), b"corrupt fixture").unwrap();
    assert_eq!(operation.complete(Ok(snapshot)).unwrap_err().status, 409);
    assert!(old.exists());
    assert!(failed_path.exists());
    assert!(!failed_path.join("automatic-backup.json").exists());
    assert_eq!(
        manager.state().unwrap()["lastSuccess"]["path"],
        old.to_string_lossy().as_ref()
    );
}

#[test]
fn automatic_backup_captures_wal_attachments_and_excludes_cache() {
    let root = TempDir::new().unwrap();
    let (paths, mut core, manager) = ledger(root.path(), "中文账本");
    core.connection()
        .pragma_update(None, "wal_autocheckpoint", 0)
        .unwrap();
    core.request("POST", "/projects", Some(json!({"name":"自动备份一致性"})))
        .unwrap();
    let upload = attachments::save_upload(
        &paths.uploads,
        "voucher",
        "凭证.png",
        &[137, 80, 78, 71, 13, 10, 26, 10],
    )
    .unwrap();
    core.request("POST", "/transactions", Some(json!({"date":"2026-12-07","type":"expense","amount":12567,"category":"材料款","project_id":1,"voucher_url":upload["url"]}))).unwrap();
    fs::create_dir_all(&paths.cache).unwrap();
    fs::write(
        paths.cache.join("cache-secret.bin"),
        b"cache is not ledger data",
    )
    .unwrap();
    manager.save(settings("daily", 7)).unwrap();
    let path = run(&manager, &core, &paths, base_time());
    let database = backup::read_snapshot(&path.join("workbench.sqlite")).unwrap();
    let amount: i64 = database
        .query_row("SELECT amount FROM transactions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(amount, 12567);
    assert!(path
        .join(upload["url"].as_str().unwrap().trim_start_matches('/'))
        .is_file());
    assert!(!path.join("cache-secret.bin").exists());
    let mut restored = None;
    drop(database);
    let (restore_paths, restore_core, _restore_manager) = ledger(root.path(), "恢复空账本");
    restored.replace(restore_core);
    backup::import_backup(&mut restored, &restore_paths, &path).unwrap();
    assert_eq!(
        restored
            .as_ref()
            .unwrap()
            .connection()
            .query_row("SELECT amount FROM transactions", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        12567
    );
}

#[test]
fn automatic_existing_file_at_backup_root_records_failure_without_touching_file() {
    let root = TempDir::new().unwrap();
    let (_paths, _core, manager) = ledger(root.path(), "账本");
    let target = root.path().join("automatic-backups");
    fs::write(&target, b"existing unrelated file").unwrap();
    manager.save(settings("daily", 1)).unwrap();
    assert!(manager.claim_due(base_time()).is_err());
    assert_eq!(fs::read(&target).unwrap(), b"existing unrelated file");
    assert_eq!(manager.state().unwrap()["lastRun"]["status"], "failed");
    assert_eq!(manager.state().unwrap()["busy"], false);
}

#[test]
fn automatic_restart_recovers_interrupted_attempt_and_retains_last_success() {
    let root = TempDir::new().unwrap();
    let (paths, core, manager) = ledger(root.path(), "账本");
    manager.save(settings("daily", 1)).unwrap();
    let good = run(&manager, &core, &paths, base_time());
    let pending = manager
        .claim_due(base_time() + Duration::days(1))
        .unwrap()
        .unwrap();
    let pending_file = fs::read(paths.data.join("automatic-backup-settings.json")).unwrap();
    drop(pending);
    fs::write(
        paths.data.join("automatic-backup-settings.json"),
        pending_file,
    )
    .unwrap();
    let restarted = AutomaticBackups::new(paths.data.clone());
    let state = restarted.state().unwrap();
    assert_eq!(state["lastRun"]["status"], "failed");
    assert_eq!(state["lastFailure"]["status"], "failed");
    assert_eq!(
        state["lastSuccess"]["path"],
        good.to_string_lossy().as_ref()
    );
    assert_eq!(stored(&paths)["lastRun"]["status"], "failed");
    assert!(good.exists());
}

#[test]
fn automatic_corrupt_settings_never_reenable_or_touch_ledger() {
    let root = TempDir::new().unwrap();
    let (paths, mut core, _manager) = ledger(root.path(), "账本");
    let invalid = b"{ broken automatic configuration";
    fs::write(paths.data.join("automatic-backup-settings.json"), invalid).unwrap();
    let restarted = AutomaticBackups::new(paths.data.clone());
    assert_eq!(restarted.state().unwrap_err().status, 409);
    assert!(restarted.claim_due(base_time()).is_err());
    core.request("POST", "/projects", Some(json!({"name":"仍可记账"})))
        .unwrap();
    assert_eq!(
        fs::read(paths.data.join("automatic-backup-settings.json")).unwrap(),
        invalid
    );
    assert!(!root.path().join("automatic-backups").exists());
}

#[test]
fn automatic_rejects_snapshot_path_outside_managed_directory() {
    let root = TempDir::new().unwrap();
    let (paths, core, manager) = ledger(root.path(), "账本");
    manager.save(settings("daily", 1)).unwrap();
    let operation = manager.claim_due(base_time()).unwrap().unwrap();
    let result = operation.complete(Ok(
        json!({"cancelled":false,"path":paths.data.to_string_lossy()}),
    ));
    assert_eq!(result.unwrap_err().status, 409);
    assert!(paths.data.join("workbench.sqlite").is_file());
    assert!(
        core.connection()
            .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
            .unwrap()
            == "ok"
    );
}

#[test]
fn automatic_shutdown_stops_future_claims_and_disable_preserves_backups() {
    let root = TempDir::new().unwrap();
    let (paths, core, manager) = ledger(root.path(), "账本");
    manager.save(settings("daily", 1)).unwrap();
    let good = run(&manager, &core, &paths, base_time());
    manager
        .save(json!({"enabled":false,"schedule":"daily","intervalHours":6,"retentionCount":1}))
        .unwrap();
    assert!(manager
        .claim_due(base_time() + Duration::days(1))
        .unwrap()
        .is_none());
    assert!(good.exists());
    manager.shutdown();
    assert!(manager.is_shutdown());
    assert!(manager
        .claim_due(base_time() + Duration::days(2))
        .unwrap()
        .is_none());
    assert_eq!(manager.save(settings("daily", 1)).unwrap_err().status, 503);
    assert!(good.exists());
}

#[cfg(windows)]
#[test]
fn automatic_rejects_junction_backup_root_and_preserves_target() {
    let root = TempDir::new().unwrap();
    let (_paths, _core, manager) = ledger(root.path(), "账本");
    let target = root.path().join("外部目录");
    fs::create_dir(&target).unwrap();
    fs::write(target.join("keep.txt"), b"keep external content").unwrap();
    let junction = root.path().join("automatic-backups");
    let status = std::process::Command::new("cmd.exe")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(&junction)
        .arg(&target)
        .stdout(std::process::Stdio::null())
        .status()
        .unwrap();
    assert!(
        status.success(),
        "isolated fixture junction creation failed"
    );
    manager.save(settings("daily", 1)).unwrap();
    let rejected = manager.claim_due(base_time()).is_err();
    // Remove only the exact fixture junction; never traverse its external target.
    assert_eq!(junction.parent(), Some(root.path()));
    fs::remove_dir(&junction).unwrap();
    assert!(rejected);
    assert_eq!(
        fs::read(target.join("keep.txt")).unwrap(),
        b"keep external content"
    );
    assert_eq!(fs::read_dir(&target).unwrap().count(), 1);
}
