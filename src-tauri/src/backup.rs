use crate::{
    attachments::{attachment_path, copy_uploads, open_regular},
    paths::{ensure_not_production, within, DesktopError, Paths, Result},
};
use chrono::Utc;
use rusqlite::{Connection, DatabaseName, OpenFlags};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::Path,
};
use uuid::Uuid;
use workbench_core::{Core, SUPPORTED_SCHEMA_VERSION};

pub(crate) fn assert_supported_schema(connection: &Connection) -> Result<()> {
    let schema: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if schema > SUPPORTED_SCHEMA_VERSION {
        return Err(DesktopError::new(
            409,
            format!("数据库版本高于当前程序支持的 schema {SUPPORTED_SCHEMA_VERSION}，请使用更新版本程序"),
        ));
    }
    Ok(())
}

pub(crate) fn read_snapshot(path: &Path) -> Result<Connection> {
    let mut uri =
        tauri::Url::from_file_path(path).map_err(|_| DesktopError::new(400, "备份路径无效"))?;
    uri.set_query(Some("immutable=1"));
    Ok(Connection::open_with_flags(
        uri.as_str(),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
    )?)
}
pub(crate) fn assert_snapshot(connection: &Connection, uploads: &Path) -> Result<()> {
    assert_supported_schema(connection)?;
    let integrity: String = connection.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if integrity != "ok" {
        return Err(DesktopError::new(409, "账本完整性检查未通过"));
    }
    let mut foreign_keys = connection.prepare("PRAGMA foreign_key_check")?;
    if foreign_keys.query([])?.next()?.is_some() {
        return Err(DesktopError::new(409, "账本含有无效关联，不能导入或备份"));
    }
    for (table, column) in [
        ("transactions", "voucher_url"),
        ("contracts", "attachment_url"),
    ] {
        let mut statement = connection.prepare(&format!(
            "SELECT {column} FROM {table} WHERE {column} IS NOT NULL"
        ))?;
        let references = statement.query_map([], |row| row.get::<_, String>(0))?;
        for url in references {
            attachment_path(uploads, &url?)?;
        }
    }
    Ok(())
}
fn digest_file(path: &Path) -> Result<Value> {
    let mut file = open_regular(path)?;
    let mut digest = Sha256::new();
    let mut bytes = 0u64;
    let mut buffer = [0u8; 65536];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
        bytes += read as u64;
    }
    Ok(json!({"bytes":bytes,"sha256":format!("{:X}",digest.finalize())}))
}
fn write_json(path: &Path, value: &Value) -> Result<()> {
    let bytes =
        serde_json::to_vec_pretty(value).map_err(|_| DesktopError::new(500, "备份记录生成失败"))?;
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(&bytes)?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    Ok(())
}

/// Called on the same worker as all ledger and attachment writes. A backup therefore
/// captures one consistent boundary, including committed WAL pages and all referenced uploads.
pub fn create_backup(core: &Core, paths: &Paths, destination: &Path) -> Result<Value> {
    assert_supported_schema(core.connection())?;
    let selected = destination.canonicalize()?;
    ensure_not_production(&selected)?;
    if !selected.is_dir() || within(&paths.data, &selected) {
        return Err(DesktopError::new(400, "备份必须保存到数据目录以外的文件夹"));
    }
    let name = format!(
        "工程工作台备份-{}-{}",
        Utc::now().format("%Y%m%d-%H%M%S"),
        &Uuid::new_v4().to_string()[..8]
    );
    let backup = selected.join(&name);
    fs::create_dir(&backup)?;
    let result = (|| {
        core.connection()
            .backup(DatabaseName::Main, backup.join("workbench.sqlite"), None)?;
        {
            let normalized = Connection::open(backup.join("workbench.sqlite"))?;
            normalized.pragma_update(None, "journal_mode", "DELETE")?;
        }
        let count = copy_uploads(&paths.uploads, &backup.join("uploads"))?;
        let snapshot = read_snapshot(&backup.join("workbench.sqlite"))?;
        assert_snapshot(&snapshot, &backup.join("uploads"))?;
        let mut files = serde_json::Map::new();
        files.insert(
            "workbench.sqlite".into(),
            digest_file(&backup.join("workbench.sqlite"))?,
        );
        for entry in fs::read_dir(backup.join("uploads"))? {
            let entry = entry?;
            files.insert(
                format!("uploads/{}", entry.file_name().to_string_lossy()),
                digest_file(&entry.path())?,
            );
        }
        let schema: i64 = snapshot.pragma_query_value(None, "user_version", |row| row.get(0))?;
        write_json(
            &backup.join("backup-manifest.json"),
            &json!({"format":"engineering-workbench-backup","formatVersion":1,"appVersion":env!("CARGO_PKG_VERSION"),"schemaVersion":schema,"createdAt":Utc::now().to_rfc3339(),"attachments":count,"files":files}),
        )?;
        Ok(json!({"cancelled":false,"path":backup.to_string_lossy()}))
    })();
    if result.is_err()
        && backup.parent() == Some(selected.as_path())
        && backup
            .file_name()
            .map(|v| v.to_string_lossy().starts_with("工程工作台备份-"))
            .unwrap_or(false)
    {
        // Only the directory created above belongs to this operation.
        let _ = fs::remove_dir_all(&backup);
    }
    result
}
fn empty_ledger(core: &Core, paths: &Paths) -> Result<()> {
    for table in [
        "projects",
        "suppliers",
        "transactions",
        "transaction_trash",
        "transaction_trash_events",
        "contracts",
        "contract_payments",
        "material_prices",
        "memos",
    ] {
        let count: i64 =
            core.connection()
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })?;
        if count != 0 {
            return Err(DesktopError::new(
                409,
                "只能将旧版备份导入空账本；当前已有业务数据，请先备份并使用新的独立账本目录。",
            ));
        }
    }
    if fs::read_dir(&paths.uploads)?.next().is_some() {
        return Err(DesktopError::new(409, "当前账本已有附件，不能覆盖导入。"));
    }
    Ok(())
}
fn verify_manifest(source: &Path) -> Result<()> {
    let manifest_path = source.join("backup-manifest.json");
    if !manifest_path.exists() {
        return Ok(());
    } // Existing Electron backups predate manifests.
    let manifest: Value = serde_json::from_reader(open_regular(&manifest_path)?)
        .map_err(|_| DesktopError::new(400, "备份校验记录无效"))?;
    if manifest["format"] != "engineering-workbench-backup" || manifest["formatVersion"] != 1 {
        return Err(DesktopError::new(400, "不支持该备份格式"));
    }
    let files = manifest["files"]
        .as_object()
        .ok_or_else(|| DesktopError::new(400, "备份缺少文件校验记录"))?;
    for (name, expected) in files {
        let path = if name == "workbench.sqlite" {
            source.join(name)
        } else if let Some(name) = name.strip_prefix("uploads/") {
            if !crate::attachments::valid_name(name) {
                return Err(DesktopError::new(400, "备份文件名无效"));
            }
            source.join("uploads").join(name)
        } else {
            return Err(DesktopError::new(400, "备份含有非标准路径"));
        };
        if digest_file(&path)? != *expected {
            return Err(DesktopError::new(409, format!("备份文件校验失败：{name}")));
        }
    }
    if !files.contains_key("workbench.sqlite") {
        return Err(DesktopError::new(400, "备份缺少账本校验记录"));
    }
    let mut actual = std::collections::BTreeSet::from(["workbench.sqlite".to_string()]);
    let uploads = source.join("uploads");
    if uploads.exists() {
        let metadata = fs::symlink_metadata(&uploads)?;
        if !metadata.is_dir() || crate::paths::is_reparse(&metadata) {
            return Err(DesktopError::new(400, "备份附件目录无效"));
        }
        for entry in fs::read_dir(uploads)? {
            let entry = entry?;
            let name = entry
                .file_name()
                .to_str()
                .ok_or_else(|| DesktopError::new(400, "备份附件文件名无效"))?
                .to_string();
            if !crate::attachments::valid_name(&name) {
                return Err(DesktopError::new(400, "备份附件文件名无效"));
            }
            actual.insert(format!("uploads/{name}"));
        }
    }
    let expected: std::collections::BTreeSet<String> = files.keys().cloned().collect();
    if actual != expected || manifest["attachments"].as_u64() != Some((actual.len() - 1) as u64) {
        return Err(DesktopError::new(409, "备份附件数量或文件清单不一致"));
    }
    Ok(())
}

/// Import is explicit, accepts a backup rather than a live production directory,
/// and never merges into an existing ledger. Swaps happen only after validation.
pub fn import_backup(core: &mut Option<Core>, paths: &Paths, source: &Path) -> Result<Value> {
    let source = source.canonicalize()?;
    ensure_not_production(&source)?;
    if within(&paths.data, &source) || within(&source, &paths.data) {
        return Err(DesktopError::new(400, "不能从当前数据目录导入"));
    }
    empty_ledger(
        core.as_ref()
            .ok_or_else(|| DesktopError::new(503, "账本未就绪"))?,
        paths,
    )?;
    for suffix in ["workbench.sqlite-wal", "workbench.sqlite-shm"] {
        if source.join(suffix).exists() {
            return Err(DesktopError::new(
                409,
                "请选择旧版“立即备份”生成的备份文件夹，不要选择正在使用的账本目录。",
            ));
        }
    }
    open_regular(&source.join("workbench.sqlite"))?;
    verify_manifest(&source)?;
    // Reject unsupported snapshots before creating a stage or touching the target.
    let input = read_snapshot(&source.join("workbench.sqlite"))?;
    assert_supported_schema(&input)?;
    let parent = paths
        .data
        .parent()
        .ok_or_else(|| DesktopError::new(400, "数据目录无效"))?;
    let stage = parent.join(format!(".rust-import-{}", Uuid::new_v4()));
    let previous = parent.join(format!(".empty-before-import-{}", Uuid::new_v4()));
    fs::create_dir(&stage)?;
    let preparation = (|| {
        input.backup(DatabaseName::Main, stage.join("workbench.sqlite"), None)?;
        copy_uploads(&source.join("uploads"), &stage.join("uploads"))?;
        let staged = Core::open(stage.join("workbench.sqlite"), stage.join("uploads"), None)?;
        assert_snapshot(staged.connection(), &stage.join("uploads"))?;
        drop(staged);
        Ok(())
    })();
    if let Err(error) = preparation {
        if stage.parent() == Some(parent)
            && stage
                .file_name()
                .map(|v| v.to_string_lossy().starts_with(".rust-import-"))
                .unwrap_or(false)
        {
            let _ = fs::remove_dir_all(&stage);
        }
        return Err(error);
    }
    drop(core.take());
    if let Err(error) = fs::rename(&paths.data, &previous) {
        let _ = fs::remove_dir_all(&stage);
        *core = Some(Core::open(
            paths.data.join("workbench.sqlite"),
            &paths.uploads,
            None,
        )?);
        return Err(error.into());
    }
    if let Err(error) = fs::rename(&stage, &paths.data) {
        fs::rename(&previous, &paths.data)?;
        let _ = fs::remove_dir_all(&stage);
        *core = Some(Core::open(
            paths.data.join("workbench.sqlite"),
            &paths.uploads,
            None,
        )?);
        return Err(error.into());
    }
    match Core::open(paths.data.join("workbench.sqlite"), &paths.uploads, None) {
        Ok(opened) => {
            *core = Some(opened);
            Ok(json!({"cancelled":false,"source":source.to_string_lossy()}))
        }
        Err(error) => {
            let failed = parent.join(format!(".failed-import-{}", Uuid::new_v4()));
            fs::rename(&paths.data, &failed)?;
            fs::rename(&previous, &paths.data)?;
            *core = Some(Core::open(
                paths.data.join("workbench.sqlite"),
                &paths.uploads,
                None,
            )?);
            Err(error.into())
        }
    }
}
