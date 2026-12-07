//! Automatic local backups only run while the desktop application is alive.
//!
//! `claim_due` acquires an owned guard before a snapshot is queued. The caller MUST
//! pass its `destination()` to the existing database worker's `Job::Backup`, then
//! call `complete` in a blocking task. No live SQLite file is copied here and no
//! scheduler, cache, remote credentials, or OS scheduled task is part of a backup.
use crate::{
    attachments::{open_regular, valid_name},
    backup,
    paths::{ensure_not_production, is_reparse, within, DesktopError, Result},
};
use chrono::{DateTime, Duration, FixedOffset, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use uuid::Uuid;

const STATE_FILE: &str = "automatic-backup-settings.json";
const STATE_FORMAT: &str = "engineering-workbench-automatic-backup-state";
const MARKER_FILE: &str = "automatic-backup.json";
const MARKER_FORMAT: &str = "engineering-workbench-automatic-backup";
const PREFIX: &str = "automatic-backup-";
const MAX_JSON: u64 = 256 * 1024;
const MAX_MANIFEST: u64 = 16 * 1024 * 1024;
const RETRY_MINUTES: i64 = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Schedule {
    Daily,
    Interval,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AutomaticBackupSettings {
    pub enabled: bool,
    pub schedule: Schedule,
    pub interval_hours: u16,
    pub retention_count: u16,
}
impl Default for AutomaticBackupSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            schedule: Schedule::Daily,
            interval_hours: 6,
            retention_count: 7,
        }
    }
}
impl AutomaticBackupSettings {
    fn validate(&self) -> Result<()> {
        if !(1..=168).contains(&self.interval_hours) {
            return Err(DesktopError::new(
                400,
                "自动备份间隔必须为 1–168 小时的整数",
            ));
        }
        if !(1..=100).contains(&self.retention_count) {
            return Err(DesktopError::new(
                400,
                "自动备份保留数量必须为 1–100 份的整数",
            ));
        }
        Ok(())
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    id: String,
    started_at: String,
    completed_at: Option<String>,
    local_date: String,
    status: String,
    path: String,
    message: String,
    warning: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    format: String,
    version: u8,
    ledger_id: String,
    settings: AutomaticBackupSettings,
    last_run: Option<Record>,
    last_success: Option<Record>,
    last_failure: Option<Record>,
}
impl Default for Stored {
    fn default() -> Self {
        Self {
            format: STATE_FORMAT.into(),
            version: 1,
            ledger_id: Uuid::new_v4().to_string(),
            settings: AutomaticBackupSettings::default(),
            last_run: None,
            last_success: None,
            last_failure: None,
        }
    }
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Marker {
    format: String,
    version: u8,
    ledger_id: String,
    run_id: String,
    verified_at: String,
    manifest_sha256: String,
}
struct Inner {
    data: PathBuf,
    directory: PathBuf,
    busy: AtomicBool,
    shutdown: AtomicBool,
    stored: Mutex<Option<Stored>>,
}
#[derive(Clone)]
pub(crate) struct AutomaticBackups(Arc<Inner>);
struct BusyGuard(Arc<Inner>);
impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.busy.store(false, Ordering::Release);
    }
}

/// No borrowed lock crosses the caller's database-worker await.
pub(crate) struct AutomaticBackupRun {
    manager: AutomaticBackups,
    _guard: BusyGuard,
    record: Record,
    ledger_id: String,
    retention_count: usize,
    finished: bool,
}
impl AutomaticBackups {
    /// Lazy loading keeps a corrupt backup setting from blocking the ledger itself.
    pub fn new(data: PathBuf) -> Self {
        let directory = data.with_file_name("automatic-backups");
        Self(Arc::new(Inner {
            data,
            directory,
            busy: AtomicBool::new(false),
            shutdown: AtomicBool::new(false),
            stored: Mutex::new(None),
        }))
    }
    fn load(&self) -> Result<()> {
        let mut cache = self.0.stored.lock().map_err(lock_error)?;
        if cache.is_some() {
            return Ok(());
        }
        let mut stored: Stored = match read_optional(&self.0.data.join(STATE_FILE), MAX_JSON)? {
            None => Stored::default(),
            Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| {
                DesktopError::new(409, "自动备份设置或记录无效，请保留原文件后检查")
            })?,
        };
        if stored.format != STATE_FORMAT
            || stored.version != 1
            || Uuid::parse_str(&stored.ledger_id).is_err()
        {
            return Err(DesktopError::new(409, "自动备份设置格式不受支持"));
        }
        stored.settings.validate()?;
        if let Some(record) = stored.last_run.as_mut().filter(|r| r.status == "running") {
            record.status = "failed".into();
            record.completed_at = Some(completion_time(record));
            record.message = "上次自动备份未完成，已有成功备份已保留；程序运行时会重试。".into();
            stored.last_failure = Some(record.clone());
            atomic_state(&self.0.data, &stored)?;
        }
        *cache = Some(stored);
        Ok(())
    }
    pub fn state(&self) -> Result<Value> {
        self.load()?;
        let cache = self.0.stored.lock().map_err(lock_error)?;
        let stored = cache.as_ref().unwrap();
        Ok(json!({
            "settings": stored.settings,
            "busy": self.0.busy.load(Ordering::Acquire),
            "directory": self.0.directory.to_string_lossy(),
            "lastRun": stored.last_run,
            "lastSuccess": stored.last_success,
            "lastFailure": stored.last_failure,
        }))
    }
    pub fn save(&self, body: Value) -> Result<Value> {
        let settings: AutomaticBackupSettings = serde_json::from_value(body)
            .map_err(|_| DesktopError::new(400, "自动备份设置格式无效"))?;
        settings.validate()?;
        self.load()?;
        let guard = self
            .acquire()?
            .ok_or_else(|| DesktopError::new(409, "自动备份正在进行，请完成后再保存设置"))?;
        let mut cache = self.0.stored.lock().map_err(lock_error)?;
        let mut candidate = cache.as_ref().unwrap().clone();
        candidate.settings = settings;
        atomic_state(&self.0.data, &candidate)?;
        *cache = Some(candidate);
        drop(cache);
        drop(guard);
        self.state()
    }
    fn acquire(&self) -> Result<Option<BusyGuard>> {
        if self.0.shutdown.load(Ordering::Acquire) {
            return Err(DesktopError::new(503, "自动备份服务已经关闭"));
        }
        Ok(self
            .0
            .busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| BusyGuard(self.0.clone())))
    }
    /// Use `chrono::Local::now().fixed_offset()` so daily means the computer's
    /// current local calendar date. Failed attempts retry at most every five minutes.
    pub fn claim_due(&self, now: DateTime<FixedOffset>) -> Result<Option<AutomaticBackupRun>> {
        if self.0.shutdown.load(Ordering::Acquire) {
            return Ok(None);
        }
        self.load()?;
        let Some(guard) = self.acquire()? else {
            return Ok(None);
        };
        let mut cache = self.0.stored.lock().map_err(lock_error)?;
        let mut candidate = cache.as_ref().unwrap().clone();
        if !is_due(&candidate, now) {
            return Ok(None);
        }
        let record = Record {
            id: Uuid::new_v4().to_string(),
            started_at: now.to_rfc3339(),
            completed_at: None,
            local_date: now.format("%Y-%m-%d").to_string(),
            status: "running".into(),
            path: String::new(),
            message: "正在创建并校验本地备份。".into(),
            warning: String::new(),
        };
        candidate.last_run = Some(record.clone());
        atomic_state(&self.0.data, &candidate)?;
        *cache = Some(candidate.clone());
        drop(cache);
        let run = AutomaticBackupRun {
            manager: self.clone(),
            _guard: guard,
            record,
            ledger_id: candidate.ledger_id,
            retention_count: candidate.settings.retention_count as usize,
            finished: false,
        };
        if let Err(error) = self.prepare_directory() {
            let _ = run.complete(Err(error.clone()));
            return Err(error);
        }
        Ok(Some(run))
    }
    fn prepare_directory(&self) -> Result<()> {
        reject_directory_chain(&self.0.data)?;
        let parent = self
            .0
            .directory
            .parent()
            .ok_or_else(|| DesktopError::new(400, "无法确定自动备份目录"))?;
        reject_directory_chain(parent)?;
        ensure_not_production(&self.0.directory)?;
        if within(&self.0.data, &self.0.directory) || within(&self.0.directory, &self.0.data) {
            return Err(DesktopError::new(400, "自动备份目录必须独立于账本目录"));
        }
        match fs::create_dir(&self.0.directory) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
        reject_directory_chain(&self.0.directory)
    }
    /// Stop future claims before stopping the database worker during application exit.
    pub fn shutdown(&self) {
        self.0.shutdown.store(true, Ordering::Release);
    }
    pub fn is_shutdown(&self) -> bool {
        self.0.shutdown.load(Ordering::Acquire)
    }
    fn persist_record(&self, record: &Record) -> Result<()> {
        let mut cache = self.0.stored.lock().map_err(lock_error)?;
        let mut candidate = cache.as_ref().unwrap().clone();
        candidate.last_run = Some(record.clone());
        if record.status == "success" {
            candidate.last_success = Some(record.clone());
        } else if record.status == "failed" {
            candidate.last_failure = Some(record.clone());
        }
        atomic_state(&self.0.data, &candidate)?;
        *cache = Some(candidate);
        Ok(())
    }
}
impl AutomaticBackupRun {
    pub fn destination(&self) -> &Path {
        &self.manager.0.directory
    }
    pub fn complete(mut self, snapshot: Result<Value>) -> Result<Value> {
        let result = snapshot.and_then(|value| self.accept_snapshot(value));
        self.record.completed_at = Some(completion_time(&self.record));
        match &result {
            Ok(path) => {
                self.record.status = "success".into();
                self.record.path = path.to_string_lossy().into();
                self.record.message = "本地自动备份已完成，数据库、附件与清单校验通过。".into();
            }
            Err(error) => {
                self.record.status = "failed".into();
                self.record.message = error.error.clone();
            }
        }
        // A successful, verified replacement must be durably recorded BEFORE retention.
        self.manager.persist_record(&self.record)?;
        self.finished = true;
        if result.is_ok() {
            match prune(
                &self.manager.0.directory,
                &self.ledger_id,
                self.retention_count,
                &self.record.id,
            ) {
                Ok(()) => {}
                Err(error) => {
                    self.record.warning =
                        format!("备份已保留，但旧副本清理未完成：{}", error.error);
                    self.manager.persist_record(&self.record)?;
                }
            }
        }
        result?;
        serde_json::to_value(&self.record)
            .map_err(|_| DesktopError::new(500, "自动备份记录生成失败"))
    }
    fn accept_snapshot(&self, value: Value) -> Result<PathBuf> {
        let source = value
            .get("path")
            .and_then(Value::as_str)
            .filter(|_| value.get("cancelled").and_then(Value::as_bool) == Some(false))
            .map(PathBuf::from)
            .ok_or_else(|| DesktopError::new(409, "自动备份未返回完整快照"))?;
        reject_directory_chain(&source)?;
        let source = source.canonicalize()?;
        let root = self.manager.0.directory.canonicalize()?;
        if source.parent() != Some(root.as_path())
            || !source
                .file_name()
                .is_some_and(|v| v.to_string_lossy().starts_with("工程工作台备份-"))
        {
            return Err(DesktopError::new(409, "自动备份快照不属于本次保存目录"));
        }
        let manifest_sha256 = verify_snapshot(&source, false)?;
        let destination = root.join(format!("{PREFIX}{}", self.record.id));
        // Both paths are verified siblings; only this newly returned snapshot is renamed.
        fs::rename(&source, &destination)?;
        let marker = Marker {
            format: MARKER_FORMAT.into(),
            version: 1,
            ledger_id: self.ledger_id.clone(),
            run_id: self.record.id.clone(),
            verified_at: Utc::now().to_rfc3339(),
            manifest_sha256,
        };
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(destination.join(MARKER_FILE))?;
        serde_json::to_writer_pretty(&mut output, &marker)
            .map_err(|_| DesktopError::new(500, "自动备份归属记录写入失败"))?;
        output.write_all(b"\n")?;
        output.sync_all()?;
        Ok(destination)
    }
}
impl Drop for AutomaticBackupRun {
    fn drop(&mut self) {
        if !self.finished {
            self.record.status = "failed".into();
            self.record.completed_at = Some(completion_time(&self.record));
            self.record.message = "自动备份未完成，已有成功备份已保留；程序运行时会重试。".into();
            let _ = self.manager.persist_record(&self.record);
        }
    }
}
fn completion_time(record: &Record) -> String {
    // A wall-clock adjustment must not put completion before the recorded start.
    let now = Utc::now();
    DateTime::parse_from_rfc3339(&record.started_at)
        .map(|started| now.max(started.with_timezone(&Utc)))
        .unwrap_or(now)
        .to_rfc3339()
}
fn is_due(stored: &Stored, now: DateTime<FixedOffset>) -> bool {
    if !stored.settings.enabled {
        return false;
    }
    if let Some(last) = stored.last_run.as_ref().filter(|r| r.status == "failed") {
        let retry_from = last.completed_at.as_ref().unwrap_or(&last.started_at);
        if let Ok(finished) = DateTime::parse_from_rfc3339(retry_from) {
            if now.signed_duration_since(finished) < Duration::minutes(RETRY_MINUTES) {
                return false;
            }
        }
    }
    let Some(success) = &stored.last_success else {
        return true;
    };
    match stored.settings.schedule {
        Schedule::Daily => success.local_date != now.format("%Y-%m-%d").to_string(),
        Schedule::Interval => DateTime::parse_from_rfc3339(&success.started_at)
            .map(|started| {
                now.signed_duration_since(started)
                    >= Duration::hours(stored.settings.interval_hours.into())
            })
            .unwrap_or(true),
    }
}
fn verify_snapshot(directory: &Path, has_marker: bool) -> Result<String> {
    reject_directory_chain(directory)?;
    reject_directory_chain(&directory.join("uploads"))?;
    let expected_top: BTreeSet<String> = ["workbench.sqlite", "backup-manifest.json", "uploads"]
        .into_iter()
        .chain(has_marker.then_some(MARKER_FILE))
        .map(String::from)
        .collect();
    let actual_top: BTreeSet<String> = fs::read_dir(directory)?
        .map(|entry| entry.map(|v| v.file_name().to_string_lossy().into_owned()))
        .collect::<std::io::Result<_>>()?;
    if actual_top != expected_top {
        return Err(DesktopError::new(
            409,
            "自动备份目录含有非标准文件，已保留该目录",
        ));
    }
    let bytes = read_optional(&directory.join("backup-manifest.json"), MAX_MANIFEST)?
        .ok_or_else(|| DesktopError::new(409, "自动备份缺少校验清单"))?;
    let manifest: Value = serde_json::from_slice(&bytes)
        .map_err(|_| DesktopError::new(409, "自动备份校验清单无效"))?;
    if manifest["format"] != "engineering-workbench-backup" || manifest["formatVersion"] != 1 {
        return Err(DesktopError::new(409, "自动备份清单格式不受支持"));
    }
    let files = manifest["files"]
        .as_object()
        .ok_or_else(|| DesktopError::new(409, "自动备份缺少文件校验记录"))?;
    let mut actual = BTreeSet::from(["workbench.sqlite".to_string()]);
    for entry in fs::read_dir(directory.join("uploads"))? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !valid_name(&name) {
            return Err(DesktopError::new(409, "自动备份附件名称无效"));
        }
        actual.insert(format!("uploads/{name}"));
    }
    let expected: BTreeSet<String> = files.keys().cloned().collect();
    if actual != expected || manifest["attachments"].as_u64() != Some((actual.len() - 1) as u64) {
        return Err(DesktopError::new(409, "自动备份附件数量或清单不一致"));
    }
    for name in &actual {
        let mut input = open_regular(&directory.join(name))?;
        let mut digest = Sha256::new();
        let bytes = std::io::copy(&mut input, &mut digest)?;
        let expected = json!({"bytes":bytes,"sha256":format!("{:X}", digest.finalize())});
        if files[name] != expected {
            return Err(DesktopError::new(
                409,
                format!("自动备份文件校验失败：{name}"),
            ));
        }
    }
    let database = backup::read_snapshot(&directory.join("workbench.sqlite"))?;
    backup::assert_snapshot(&database, &directory.join("uploads"))?;
    Ok(format!("{:X}", Sha256::digest(&bytes)))
}
fn owned_marker(directory: &Path, owner: &str) -> Result<Marker> {
    reject_directory_chain(directory)?;
    let bytes = read_optional(&directory.join(MARKER_FILE), MAX_JSON)?
        .ok_or_else(|| DesktopError::new(409, "目录没有自动备份归属记录"))?;
    let marker: Marker = serde_json::from_slice(&bytes)
        .map_err(|_| DesktopError::new(409, "自动备份归属记录无效"))?;
    let name = format!("{PREFIX}{}", marker.run_id);
    if marker.format != MARKER_FORMAT
        || marker.version != 1
        || marker.ledger_id != owner
        || Uuid::parse_str(&marker.run_id).is_err()
        || directory.file_name() != Some(std::ffi::OsStr::new(&name))
        || DateTime::parse_from_rfc3339(&marker.verified_at).is_err()
        || verify_snapshot(directory, true)? != marker.manifest_sha256
    {
        return Err(DesktopError::new(
            409,
            "自动备份归属或校验不匹配，已保留该目录",
        ));
    }
    Ok(marker)
}
fn prune(root: &Path, owner: &str, retain: usize, current_id: &str) -> Result<()> {
    reject_directory_chain(root)?;
    let root = root.canonicalize()?;
    let mut candidates = BTreeMap::new();
    for entry in fs::read_dir(&root)? {
        let entry = entry?;
        if !entry.file_name().to_string_lossy().starts_with(PREFIX) {
            continue;
        }
        // Unmarked, corrupt, foreign, modified, and incomplete backups are never deleted.
        if let Ok(marker) = owned_marker(&entry.path(), owner) {
            candidates.insert((marker.verified_at, marker.run_id), entry.path());
        }
    }
    let remove_count = candidates.len().saturating_sub(retain);
    let oldest: Vec<_> = candidates
        .into_iter()
        .filter(|((_, id), _)| id != current_id)
        .take(remove_count)
        .collect();
    for (_, path) in oldest {
        reject_directory_chain(&root)?;
        if path.parent() != Some(root.as_path()) {
            return Err(DesktopError::new(409, "旧自动备份路径不属于保存目录"));
        }
        owned_marker(&path, owner)?;
        // Reverified absolute child of the managed root; no unknown files/reparse points.
        fs::remove_dir_all(&path)?;
    }
    Ok(())
}
fn reject_directory_chain(directory: &Path) -> Result<()> {
    for ancestor in directory.ancestors() {
        let metadata = fs::symlink_metadata(ancestor)?;
        if !metadata.is_dir() || is_reparse(&metadata) {
            return Err(DesktopError::new(
                409,
                "自动备份目录不能是链接、重解析点或特殊文件",
            ));
        }
    }
    Ok(())
}
fn read_optional(path: &Path, limit: u64) -> Result<Option<Vec<u8>>> {
    if let Some(parent) = path.parent() {
        reject_directory_chain(parent)?;
    }
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(metadata) if metadata.is_file() && !is_reparse(&metadata) => {}
        _ => return Err(DesktopError::new(409, "自动备份记录必须是普通文件")),
    }
    let mut bytes = Vec::new();
    open_regular(path)?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(DesktopError::new(413, "自动备份记录文件过大"));
    }
    Ok(Some(bytes))
}
fn atomic_state(data: &Path, stored: &Stored) -> Result<()> {
    reject_directory_chain(data)?;
    let destination = data.join(STATE_FILE);
    let _ = read_optional(&destination, MAX_JSON)?;
    let temporary = data.join(format!(".{STATE_FILE}.{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        serde_json::to_writer_pretty(&mut output, stored)
            .map_err(|_| DesktopError::new(500, "自动备份设置或记录写入失败"))?;
        output.write_all(b"\n")?;
        output.sync_all()?;
        drop(output);
        reject_directory_chain(data)?;
        let _ = read_optional(&destination, MAX_JSON)?;
        replace_file(&temporary, &destination)
    })();
    if result.is_err() {
        // Unique create_new temporary file belonging only to this write.
        let _ = fs::remove_file(&temporary);
    }
    result
}
#[cfg(windows)]
fn replace_file(source: &Path, destination: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(source: *const u16, destination: *const u16, flags: u32) -> i32;
    }
    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    if unsafe { MoveFileExW(source.as_ptr(), destination.as_ptr(), 0x1 | 0x8) } == 0 {
        return Err(DesktopError::new(
            500,
            "自动备份设置原子保存失败，原文件已保留",
        ));
    }
    Ok(())
}
#[cfg(not(windows))]
fn replace_file(source: &Path, destination: &Path) -> Result<()> {
    fs::rename(source, destination)?;
    Ok(())
}
fn lock_error<T>(_: T) -> DesktopError {
    DesktopError::new(500, "自动备份状态不可用，请重新打开程序")
}
