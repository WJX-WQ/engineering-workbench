//! Remote backups are deliberately separate from the SQLite worker. Only the creation of
//! an already validated local snapshot runs on that worker; compression, DPAPI, and every
//! HTTP request run in `spawn_blocking` tasks. No provider ever receives a live ledger.
use crate::{
    attachments::{open_regular, valid_name},
    backup,
    paths::{is_reparse, DesktopError, Paths, Result},
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use chrono::Utc;
use hmac::{Hmac, Mac};
use percent_encoding::percent_decode_str;
use reqwest::{
    blocking::{Body, Client, Response},
    header::{
        HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, HOST, IF_NONE_MATCH,
    },
    Method, StatusCode, Url,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{Read, Write},
    net::IpAddr,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, RwLock,
    },
    time::Duration,
};
use tempfile::TempDir;
use uuid::Uuid;
use workbench_core::Core;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const CONFIG_FILE: &str = "remote-backup-settings.json";
const HISTORY_FILE: &str = "remote-backup-history.json";
const STORAGE: &str = "Windows 用户加密（DPAPI）";
const CONFIG_FORMAT: &str = "engineering-workbench-remote-config";
const MAX_JSON: u64 = 256 * 1024;
pub(crate) const MAX_BACKUP_BYTES: u64 = 256 * 1024 * 1024;
const MAX_HISTORY: usize = 20;

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Provider {
    #[default]
    Webdav,
    S3,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct WebDavProfile {
    pub endpoint: String,
    pub prefix: String,
    pub username: String,
    pub password: String,
    pub has_password: bool,
}
impl Default for WebDavProfile {
    fn default() -> Self {
        Self {
            endpoint: String::new(),
            prefix: "engineering-workbench".into(),
            username: String::new(),
            password: String::new(),
            has_password: false,
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct S3Profile {
    pub endpoint: String,
    pub prefix: String,
    pub bucket: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub has_secret_access_key: bool,
    pub force_path_style: bool,
}
impl Default for S3Profile {
    fn default() -> Self {
        Self {
            endpoint: String::new(),
            prefix: "engineering-workbench".into(),
            bucket: String::new(),
            region: "us-east-1".into(),
            access_key_id: String::new(),
            secret_access_key: String::new(),
            has_secret_access_key: false,
            force_path_style: true,
        }
    }
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct RemoteBackupSettings {
    pub provider: Provider,
    pub webdav: WebDavProfile,
    pub s3: S3Profile,
}
impl RemoteBackupSettings {
    fn redacted(&self) -> Self {
        let mut settings = self.clone();
        settings.webdav.has_password = !settings.webdav.password.is_empty();
        settings.webdav.password.clear();
        settings.s3.has_secret_access_key = !settings.s3.secret_access_key.is_empty();
        settings.s3.secret_access_key.clear();
        settings
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteBackupRecord {
    pub id: String,
    pub provider: Provider,
    pub started_at: String,
    pub completed_at: String,
    pub status: String,
    pub file_name: String,
    pub remote_path: String,
    pub bytes: u64,
    pub sha256: String,
    pub message: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct EncryptedConfig {
    format: String,
    version: u8,
    protected: String,
}
#[derive(Default)]
struct Cache {
    loaded: bool,
    settings: RemoteBackupSettings,
    history: Vec<RemoteBackupRecord>,
}
struct Inner {
    data: PathBuf,
    busy: AtomicBool,
    cache: RwLock<Cache>,
}
#[derive(Clone)]
pub(crate) struct RemoteBackups(Arc<Inner>);

/// An owned (Send) guard, never a mutex guard held across await or network IO.
/// GET observes an atomic flag rather than waiting on an ongoing remote operation.
pub(crate) struct OperationGuard(Arc<Inner>);
impl Drop for OperationGuard {
    fn drop(&mut self) {
        self.0.busy.store(false, Ordering::Release);
    }
}
impl RemoteBackups {
    pub fn new(data: PathBuf) -> Self {
        Self(Arc::new(Inner {
            data,
            busy: AtomicBool::new(false),
            cache: RwLock::new(Cache::default()),
        }))
    }
    fn begin(&self) -> Result<OperationGuard> {
        self.0
            .busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| DesktopError::new(409, "已有远程备份操作正在进行，请稍后重试"))?;
        Ok(OperationGuard(self.0.clone()))
    }
    fn load(&self) -> Result<()> {
        if self.0.cache.read().map_err(lock_error)?.loaded {
            return Ok(());
        }
        let mut cache = self.0.cache.write().map_err(lock_error)?;
        if !cache.loaded {
            // No network operation holds this lock. The initial local files are small,
            // bounded, and atomically replaced, and are deliberately loaded lazily so
            // a corrupt remote configuration never prevents opening the local ledger.
            let settings = read_settings(&self.0.data)?;
            let history = read_history(&self.0.data)?;
            cache.settings = settings;
            cache.history = history;
            cache.loaded = true;
        }
        Ok(())
    }
    pub fn pause_for_update(&self) -> Result<OperationGuard> {
        self.begin()
    }
    pub fn state(&self) -> Result<Value> {
        self.load()?;
        let cache = self.0.cache.read().map_err(lock_error)?;
        Ok(json!({
            "settings": cache.settings.redacted(),
            "history": cache.history,
            "busy": self.0.busy.load(Ordering::Acquire),
            "credentialStorage": STORAGE,
        }))
    }
    pub fn save(&self, body: Value) -> Result<Value> {
        let guard = self.begin()?;
        let settings = self.candidate(body)?;
        let mut plaintext = serde_json::to_vec(&settings)
            .map_err(|_| DesktopError::new(500, "远程备份配置序列化失败"))?;
        let encrypted = dpapi_protect(&plaintext);
        plaintext.fill(0);
        let envelope = EncryptedConfig {
            format: CONFIG_FORMAT.into(),
            version: 1,
            protected: BASE64.encode(encrypted?),
        };
        atomic_json(&self.0.data, CONFIG_FILE, &envelope)?;
        self.0.cache.write().map_err(lock_error)?.settings = settings;
        drop(guard);
        self.state()
    }
    fn candidate(&self, body: Value) -> Result<RemoteBackupSettings> {
        self.load()?;
        if !body.is_object() {
            return Err(DesktopError::new(400, "远程备份设置必须是 JSON 对象"));
        }
        let input: RemoteBackupSettings = serde_json::from_value(body)
            .map_err(|_| DesktopError::new(400, "远程备份设置格式无效"))?;
        let stored = self.0.cache.read().map_err(lock_error)?.settings.clone();
        normalize_settings(input, Some(&stored))
    }
    pub fn test(&self, body: Value) -> Result<Value> {
        let _guard = self.begin()?;
        let settings = self.candidate(body)?;
        let target = Target::from_settings(&settings)?;
        target.test_connection()?;
        Ok(
            json!({"ok":true,"message":"连接成功，已验证上传、长度校验及删除探针权限", "checkedAt":now()}),
        )
    }
    pub fn begin_run(&self) -> Result<RemoteRun> {
        let guard = self.begin()?;
        self.load()?;
        let settings = self.0.cache.read().map_err(lock_error)?.settings.clone();
        let id = Uuid::new_v4().to_string();
        let file_name = format!("workbench-{}-{id}.zip", Utc::now().format("%Y%m%dT%H%M%SZ"));
        let target = normalize_settings(settings.clone(), None)
            .and_then(|settings| Target::from_settings(&settings));
        let remote_path = target
            .as_ref()
            .map(|target| target.display_path(&file_name))
            .unwrap_or_default();
        Ok(RemoteRun {
            manager: self.clone(),
            _guard: guard,
            target,
            record: RemoteBackupRecord {
                id,
                provider: settings.provider,
                started_at: now(),
                completed_at: String::new(),
                status: "failed".into(),
                file_name,
                remote_path,
                bytes: 0,
                sha256: String::new(),
                message: String::new(),
            },
        })
    }
    fn record(&self, record: &RemoteBackupRecord) -> Result<()> {
        let mut history = self.0.cache.read().map_err(lock_error)?.history.clone();
        history.insert(0, record.clone());
        history.truncate(MAX_HISTORY);
        atomic_json(&self.0.data, HISTORY_FILE, &history)?;
        self.0.cache.write().map_err(lock_error)?.history = history;
        Ok(())
    }
}
fn lock_error<T>(_: std::sync::PoisonError<T>) -> DesktopError {
    DesktopError::new(500, "远程备份状态不可用，请重启后重试")
}
fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Owns only a unique OS-temp directory created by this request. Drop never removes
/// any selected directory, the live data directory, or an arbitrary caller path.
pub(crate) struct RemoteSnapshot {
    _root: TempDir,
    directory: PathBuf,
}
pub(crate) fn snapshot_on_worker(core: &Core, paths: &Paths) -> Result<RemoteSnapshot> {
    preflight_size(core, paths)?;
    let root = tempfile::Builder::new()
        .prefix("workbench-remote-")
        .tempdir()?;
    let result = backup::create_backup(core, paths, root.path())?;
    let directory = PathBuf::from(
        result["path"]
            .as_str()
            .ok_or_else(|| DesktopError::new(500, "无法创建远程备份快照"))?,
    );
    if directory.parent() != Some(root.path().canonicalize()?.as_path()) {
        return Err(DesktopError::new(500, "远程备份快照目录无效"));
    }
    Ok(RemoteSnapshot {
        _root: root,
        directory,
    })
}
fn preflight_size(core: &Core, paths: &Paths) -> Result<()> {
    backup::assert_supported_schema(core.connection())?;
    reject_directory_chain(&paths.uploads)?;
    let pages: u64 = core
        .connection()
        .query_row("PRAGMA page_count", [], |row| row.get(0))?;
    let page_size: u64 = core
        .connection()
        .query_row("PRAGMA page_size", [], |row| row.get(0))?;
    let mut total = pages.checked_mul(page_size).ok_or_else(size_error)?;
    if total > MAX_BACKUP_BYTES {
        return Err(size_error());
    }
    for entry in fs::read_dir(&paths.uploads)? {
        let entry = entry?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| DesktopError::new(409, "备份附件文件名无效"))?;
        let metadata = fs::symlink_metadata(entry.path())?;
        if !valid_name(&name) || !metadata.is_file() || is_reparse(&metadata) {
            return Err(DesktopError::new(
                409,
                "远程备份附件必须是标准普通文件，不能含链接或重解析点",
            ));
        }
        total = total.checked_add(metadata.len()).ok_or_else(size_error)?;
        if total > MAX_BACKUP_BYTES {
            return Err(size_error());
        }
    }
    Ok(())
}

pub(crate) struct RemoteRun {
    manager: RemoteBackups,
    _guard: OperationGuard,
    target: Result<Target>,
    record: RemoteBackupRecord,
}
impl RemoteRun {
    pub fn needs_snapshot(&self) -> bool {
        self.target.is_ok()
    }
    /// Runs on a separate blocking task after the worker has released its snapshot.
    /// Failed runs are records too; no error message ever includes reqwest errors,
    /// response bodies, credentials, Authorization headers, or signed URLs.
    pub fn complete(mut self, snapshot: Result<RemoteSnapshot>) -> Result<Value> {
        let outcome: Result<()> = (|| {
            let target = self.target.as_ref().map_err(Clone::clone)?;
            let snapshot = snapshot?;
            let archive = package_snapshot(&snapshot)?;
            self.record.bytes = archive.bytes;
            self.record.sha256 = archive.sha256.to_ascii_uppercase();
            target.upload_backup(&self.record.file_name, &archive)?;
            Ok(())
        })();
        self.record.completed_at = now();
        let failure = match outcome {
            Ok(()) => {
                self.record.status = "success".into();
                self.record.message = "远程备份成功，已验证远程文件长度".into();
                None
            }
            Err(error) => {
                self.record.message = error.error.clone();
                Some(error)
            }
        };
        self.manager.record(&self.record)?;
        if let Some(error) = failure {
            return Err(error);
        }
        serde_json::to_value(&self.record)
            .map_err(|_| DesktopError::new(500, "远程备份记录生成失败"))
    }
}
struct Archive {
    path: PathBuf,
    bytes: u64,
    sha256: String,
}
fn package_snapshot(snapshot: &RemoteSnapshot) -> Result<Archive> {
    reject_directory_chain(&snapshot.directory)?;
    reject_directory_chain(&snapshot.directory.join("uploads"))?;
    let mut files = vec![
        "workbench.sqlite".to_string(),
        "backup-manifest.json".to_string(),
    ];
    for entry in fs::read_dir(snapshot.directory.join("uploads"))? {
        let entry = entry?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| DesktopError::new(409, "备份附件文件名无效"))?;
        if !valid_name(&name) {
            return Err(DesktopError::new(409, "备份中存在非标准附件文件"));
        }
        files.push(format!("uploads/{name}"));
    }
    files.sort();
    let mut total = 0u64;
    for name in &files {
        let size = open_regular(&snapshot.directory.join(name))?
            .metadata()?
            .len();
        total = total.checked_add(size).ok_or_else(size_error)?;
        if total > MAX_BACKUP_BYTES {
            return Err(size_error());
        }
    }
    let path = snapshot._root.path().join("remote-backup.zip");
    let output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)?;
    let mut zip = ZipWriter::new(output);
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .unix_permissions(0o600);
    zip.add_directory(
        "uploads/",
        SimpleFileOptions::default().unix_permissions(0o700),
    )
    .map_err(zip_error)?;
    let mut copied = 0u64;
    for name in &files {
        let mut input = open_regular(&snapshot.directory.join(name))?;
        let expected = input.metadata()?.len();
        zip.start_file(name, options).map_err(zip_error)?;
        let count = std::io::copy(
            &mut (&mut input).take(MAX_BACKUP_BYTES - copied + 1),
            &mut zip,
        )?;
        copied += count;
        if copied > MAX_BACKUP_BYTES || count != expected {
            return Err(size_error());
        }
    }
    let output = zip.finish().map_err(zip_error)?;
    output.sync_all()?;
    let bytes = output.metadata()?.len();
    if bytes > MAX_BACKUP_BYTES {
        return Err(size_error());
    }
    drop(output);
    let sha256 = hash_file(&path)?;
    Ok(Archive {
        path,
        bytes,
        sha256,
    })
}
fn zip_error(_: zip::result::ZipError) -> DesktopError {
    DesktopError::new(500, "远程备份 ZIP 生成失败")
}
fn size_error() -> DesktopError {
    DesktopError::new(413, "远程备份的文件总和及 ZIP 均不能超过 256 MiB")
}
fn hash_file(path: &Path) -> Result<String> {
    let mut input = open_regular(path)?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn normalize_settings(
    mut input: RemoteBackupSettings,
    stored: Option<&RemoteBackupSettings>,
) -> Result<RemoteBackupSettings> {
    input.webdav.endpoint = normalize_endpoint(&input.webdav.endpoint)?;
    input.s3.endpoint = normalize_endpoint(&input.s3.endpoint)?;
    input.webdav.prefix = normalize_prefix(&input.webdav.prefix)?;
    input.s3.prefix = normalize_prefix(&input.s3.prefix)?;
    input.webdav.username = input.webdav.username.trim().to_string();
    input.s3.bucket = input.s3.bucket.trim().to_string();
    input.s3.region = input.s3.region.trim().to_string();
    if input.s3.region.is_empty() {
        input.s3.region = "us-east-1".into();
    }
    input.s3.access_key_id = input.s3.access_key_id.trim().to_string();
    if input.webdav.username.len() > 256
        || input.webdav.username.chars().any(char::is_control)
        || input.webdav.password.len() > 4096
        || input.s3.secret_access_key.len() > 4096
    {
        return Err(DesktopError::new(400, "远程备份凭据格式无效"));
    }
    if let Some(stored) = stored {
        if input.webdav.password.is_empty()
            && input.webdav.endpoint == stored.webdav.endpoint
            && input.webdav.username == stored.webdav.username
        {
            input.webdav.password = stored.webdav.password.clone();
        }
        if input.s3.secret_access_key.is_empty()
            && input.s3.endpoint == stored.s3.endpoint
            && input.s3.bucket == stored.s3.bucket
            && input.s3.region == stored.s3.region
            && input.s3.access_key_id == stored.s3.access_key_id
            && input.s3.force_path_style == stored.s3.force_path_style
        {
            input.s3.secret_access_key = stored.s3.secret_access_key.clone();
        }
    }
    input.webdav.has_password = !input.webdav.password.is_empty();
    input.s3.has_secret_access_key = !input.s3.secret_access_key.is_empty();
    // An unused, unconfigured profile is intentionally valid. This lets a WebDAV
    // user save without entering a fictitious S3 bucket or credentials (and vice versa).
    if input.provider == Provider::Webdav || !input.webdav.endpoint.is_empty() {
        if input.webdav.endpoint.is_empty() {
            return Err(DesktopError::new(400, "请填写 WebDAV 服务地址"));
        }
        if !input.webdav.username.is_empty() && input.webdav.password.is_empty() {
            return Err(DesktopError::new(400, "请为当前 WebDAV 地址和用户填写密码"));
        }
    }
    if input.provider == Provider::S3 || !input.s3.endpoint.is_empty() {
        if input.s3.endpoint.is_empty() {
            return Err(DesktopError::new(400, "请填写 S3 服务地址"));
        }
        if !valid_bucket(&input.s3.bucket) {
            return Err(DesktopError::new(400, "S3 存储桶名称无效"));
        }
        if input.s3.region.len() > 64
            || !input
                .s3
                .region
                .bytes()
                .all(|v| v.is_ascii_alphanumeric() || v == b'-')
        {
            return Err(DesktopError::new(400, "S3 区域名称无效"));
        }
        if input.s3.access_key_id.is_empty()
            || input.s3.access_key_id.len() > 256
            || !input
                .s3
                .access_key_id
                .bytes()
                .all(|v| v.is_ascii_graphic() && !matches!(v, b',' | b'/' | b'='))
            || input.s3.secret_access_key.is_empty()
        {
            return Err(DesktopError::new(
                400,
                "请为当前 S3 地址、存储桶和账户填写访问密钥",
            ));
        }
        if !input.s3.force_path_style {
            let url = Url::parse(&input.s3.endpoint).map_err(|_| bad_endpoint())?;
            if url.scheme() == "http" {
                return Err(DesktopError::new(
                    400,
                    "本机 HTTP 测试的 S3 服务必须启用路径风格访问",
                ));
            }
            if url
                .host_str()
                .is_none_or(|host| host.trim_matches(['[', ']']).parse::<IpAddr>().is_ok())
            {
                return Err(DesktopError::new(
                    400,
                    "IP 地址的 S3 服务请启用路径风格访问",
                ));
            }
        }
    }
    Ok(input)
}
fn valid_bucket(bucket: &str) -> bool {
    (3..=63).contains(&bucket.len())
        && bucket
            .bytes()
            .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || matches!(v, b'-' | b'.'))
        && bucket
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && bucket
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
        && !bucket.contains("..")
        && !bucket.contains(".-")
        && !bucket.contains("-.")
        && bucket.parse::<IpAddr>().is_err()
}
fn bad_endpoint() -> DesktopError {
    DesktopError::new(
        400,
        "远程地址无效：仅支持 HTTPS（本机回环测试可用 HTTP），且不能包含用户信息、查询参数或片段",
    )
}
fn normalize_endpoint(raw: &str) -> Result<String> {
    if raw.chars().any(char::is_control) || raw.len() > 2048 || raw.contains(['\\', '?', '#']) {
        return Err(bad_endpoint());
    }
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(String::new());
    }
    let authority = raw
        .split_once("://")
        .map(|(_, tail)| tail.split('/').next().unwrap_or(""));
    if authority.is_none() || authority.is_some_and(|s| s.contains('@')) {
        return Err(bad_endpoint());
    }
    let mut url = Url::parse(raw).map_err(|_| bad_endpoint())?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.host_str().is_none()
        || url.cannot_be_a_base()
        || !(url.scheme() == "https" || (url.scheme() == "http" && loopback(&url)))
    {
        return Err(bad_endpoint());
    }
    // Check the raw path too: URL parsers otherwise silently remove encoded or
    // literal dot segments before we can reject them.
    let path = raw
        .split_once("://")
        .unwrap()
        .1
        .find('/')
        .map(|i| &raw.split_once("://").unwrap().1[i..])
        .unwrap_or("/");
    let segments = decode_path(path)?;
    url.set_path(&format!(
        "/{}",
        segments
            .iter()
            .map(|s| encode_segment(s))
            .collect::<Vec<_>>()
            .join("/")
    ));
    Ok(url.as_str().trim_end_matches('/').to_string())
}
fn loopback(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("");
    host.eq_ignore_ascii_case("localhost")
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}
fn decode_path(path: &str) -> Result<Vec<String>> {
    let mut out = Vec::new();
    for segment in path.trim_matches('/').split('/') {
        if segment.is_empty() {
            continue;
        }
        let decoded = percent_decode_str(segment)
            .decode_utf8()
            .map_err(|_| bad_endpoint())?
            .into_owned();
        if decoded == "."
            || decoded == ".."
            || decoded.contains(['/', '\\', '%'])
            || decoded.chars().any(char::is_control)
        {
            return Err(bad_endpoint());
        }
        out.push(decoded);
    }
    Ok(out)
}
fn normalize_prefix(prefix: &str) -> Result<String> {
    let prefix = prefix.trim();
    if prefix.len() > 1024
        || prefix.starts_with('/')
        || prefix.ends_with('/')
        || prefix.contains(['\\', '%', '?', '#'])
        || prefix.chars().any(char::is_control)
        || (!prefix.is_empty()
            && prefix
                .split('/')
                .any(|p| p.is_empty() || p == "." || p.contains("..")))
    {
        return Err(DesktopError::new(
            400,
            "远程备份前缀无效，不能含路径回退、编码分隔符或空路径段",
        ));
    }
    Ok(prefix.to_string())
}
fn encode_segment(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

struct Target {
    endpoint: Url,
    prefix: Vec<String>,
    auth: Auth,
}
enum Auth {
    WebDav {
        username: String,
        password: String,
    },
    S3 {
        bucket: String,
        region: String,
        access_key_id: String,
        secret_access_key: String,
        force_path_style: bool,
    },
}
impl Target {
    fn from_settings(settings: &RemoteBackupSettings) -> Result<Self> {
        let (endpoint, prefix, auth) = match settings.provider {
            Provider::Webdav => (
                &settings.webdav.endpoint,
                &settings.webdav.prefix,
                Auth::WebDav {
                    username: settings.webdav.username.clone(),
                    password: settings.webdav.password.clone(),
                },
            ),
            Provider::S3 => (
                &settings.s3.endpoint,
                &settings.s3.prefix,
                Auth::S3 {
                    bucket: settings.s3.bucket.clone(),
                    region: settings.s3.region.clone(),
                    access_key_id: settings.s3.access_key_id.clone(),
                    secret_access_key: settings.s3.secret_access_key.clone(),
                    force_path_style: settings.s3.force_path_style,
                },
            ),
        };
        Ok(Self {
            endpoint: Url::parse(endpoint).map_err(|_| bad_endpoint())?,
            prefix: prefix
                .split('/')
                .filter(|v| !v.is_empty())
                .map(str::to_string)
                .collect(),
            auth,
        })
    }
    fn client(&self) -> Result<Client> {
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(120))
            .no_proxy()
            .user_agent("EngineeringWorkbench-RemoteBackup/1")
            .build()
            .map_err(network_error)
    }
    fn url(&self, file: Option<&str>, prefix_len: usize) -> Result<Url> {
        let mut url = self.endpoint.clone();
        let mut segments = decode_path(self.endpoint.path())?;
        if let Auth::S3 {
            bucket,
            force_path_style,
            ..
        } = &self.auth
        {
            if *force_path_style {
                segments.push(bucket.clone());
            } else {
                let host = format!(
                    "{bucket}.{}",
                    self.endpoint.host_str().ok_or_else(bad_endpoint)?
                );
                url.set_host(Some(&host)).map_err(|_| bad_endpoint())?;
            }
        }
        segments.extend(self.prefix.iter().take(prefix_len).cloned());
        if let Some(file) = file {
            segments.push(file.to_string());
        }
        url.set_path(&format!(
            "/{}",
            segments
                .iter()
                .map(|v| encode_segment(v))
                .collect::<Vec<_>>()
                .join("/")
        ));
        Ok(url)
    }
    fn display_path(&self, file: &str) -> String {
        let mut path = self.prefix.clone();
        if let Auth::S3 { bucket, .. } = &self.auth {
            path.insert(0, bucket.clone());
        }
        path.push(file.to_string());
        path.join("/")
    }
    fn request(
        &self,
        client: &Client,
        method: Method,
        url: Url,
        payload: Option<Payload<'_>>,
        unique: bool,
    ) -> Result<Response> {
        let sha256 = payload
            .as_ref()
            .map(|p| p.sha256())
            .unwrap_or_else(|| sha256_hex(&[]));
        let mut request = client.request(method.clone(), url.clone());
        if unique {
            request = request.header(IF_NONE_MATCH, "*");
        }
        match &self.auth {
            Auth::WebDav { username, password } => {
                if !username.is_empty() || !password.is_empty() {
                    request = request.basic_auth(username, Some(password));
                }
            }
            Auth::S3 {
                region,
                access_key_id,
                secret_access_key,
                ..
            } => {
                let signed = sign_s3(
                    &method,
                    &url,
                    &sha256,
                    &Utc::now().format("%Y%m%dT%H%M%SZ").to_string(),
                    region,
                    access_key_id,
                    secret_access_key,
                    &[],
                )?;
                request = request.headers(signed);
            }
        }
        if let Some(payload) = payload {
            request = request
                .header(CONTENT_LENGTH, payload.len())
                .header(CONTENT_TYPE, payload.content_type());
            request = match payload {
                Payload::Bytes(bytes) => request.body(bytes.to_vec()),
                Payload::Zip(archive) => request.body(Body::new(open_regular(&archive.path)?)),
            };
        }
        request.send().map_err(network_error)
    }
    fn prepare_prefix(&self, client: &Client) -> Result<()> {
        if matches!(self.auth, Auth::WebDav { .. }) {
            for i in 1..=self.prefix.len() {
                let response = self.request(
                    client,
                    Method::from_bytes(b"MKCOL").unwrap(),
                    self.url(None, i)?,
                    None,
                    false,
                )?;
                if !response.status().is_success()
                    && response.status() != StatusCode::METHOD_NOT_ALLOWED
                {
                    return Err(status_error(response.status()));
                }
            }
        }
        Ok(())
    }
    fn verify_length(&self, client: &Client, url: Url, expected: u64) -> Result<()> {
        let response = self.request(client, Method::HEAD, url, None, false)?;
        require_success(&response)?;
        let actual = response
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok());
        if actual != Some(expected) {
            return Err(DesktopError::new(
                502,
                "远程文件长度校验失败，不能确认上传成功",
            ));
        }
        Ok(())
    }
    fn test_connection(&self) -> Result<()> {
        let client = self.client()?;
        self.prepare_prefix(&client)?;
        let name = format!(".workbench-probe-{}.tmp", Uuid::new_v4());
        let bytes = format!("engineering-workbench-probe:{}\n", Uuid::new_v4()).into_bytes();
        let url = self.url(Some(&name), self.prefix.len())?;
        let put = self.request(
            &client,
            Method::PUT,
            url.clone(),
            Some(Payload::Bytes(&bytes)),
            true,
        );
        // A 412 object belongs to somebody else; never delete it. For a request
        // that lost its response, our unguessable probe may have been created,
        // so attempt cleanup of this operation's unique probe only.
        let may_own = match &put {
            Ok(r) => r.status().is_success(),
            Err(_) => true,
        };
        let result = put.and_then(|response| {
            require_success(&response)?;
            self.verify_length(&client, url.clone(), bytes.len() as u64)
        });
        let cleanup = if may_own {
            self.request(&client, Method::DELETE, url, None, false)
                .and_then(|response| {
                    if response.status() == StatusCode::NOT_FOUND {
                        Ok(())
                    } else {
                        require_success(&response)
                    }
                })
        } else {
            Ok(())
        };
        result?;
        cleanup.map_err(|_| {
            DesktopError::new(
                502,
                "探针上传校验已完成，但删除探针失败，请检查删除权限后重试",
            )
        })
    }
    fn upload_backup(&self, name: &str, archive: &Archive) -> Result<()> {
        let client = self.client()?;
        self.prepare_prefix(&client)?;
        let url = self.url(Some(name), self.prefix.len())?;
        let exists = self.request(&client, Method::HEAD, url.clone(), None, false)?;
        if exists.status().is_success() {
            return Err(DesktopError::new(409, "远程目标已存在，未覆盖任何备份"));
        }
        if exists.status() != StatusCode::NOT_FOUND {
            return Err(status_error(exists.status()));
        }
        let response = self.request(
            &client,
            Method::PUT,
            url.clone(),
            Some(Payload::Zip(archive)),
            true,
        )?;
        require_success(&response)?;
        self.verify_length(&client, url, archive.bytes)
    }
}
enum Payload<'a> {
    Bytes(&'a [u8]),
    Zip(&'a Archive),
}
impl Payload<'_> {
    fn len(&self) -> u64 {
        match self {
            Self::Bytes(v) => v.len() as u64,
            Self::Zip(v) => v.bytes,
        }
    }
    fn sha256(&self) -> String {
        match self {
            Self::Bytes(v) => sha256_hex(v),
            Self::Zip(v) => v.sha256.clone(),
        }
    }
    fn content_type(&self) -> &'static str {
        match self {
            Self::Bytes(_) => "application/octet-stream",
            Self::Zip(_) => "application/zip",
        }
    }
}
fn network_error(error: reqwest::Error) -> DesktopError {
    if error.is_timeout() {
        DesktopError::new(504, "远程连接超时，请检查地址和网络后重试")
    } else {
        DesktopError::new(502, "远程连接失败，请检查地址、网络和 HTTPS 证书")
    }
}
fn require_success(response: &Response) -> Result<()> {
    if response.status().is_success() {
        Ok(())
    } else {
        Err(status_error(response.status()))
    }
}
fn status_error(status: StatusCode) -> DesktopError {
    match status.as_u16() {
        401 | 403 => DesktopError::new(
            status.as_u16(),
            "远程认证失败，请检查用户名、密码或访问密钥及权限",
        ),
        409 | 412 => DesktopError::new(409, "远程目标冲突或已存在，未覆盖任何备份"),
        300..=399 => {
            DesktopError::new(502, "远程服务返回了跳转；为保护凭据，请填写最终 HTTPS 地址")
        }
        _ => DesktopError::new(
            502,
            format!(
                "远程服务请求失败（HTTP {}），请检查地址和权限",
                status.as_u16()
            ),
        ),
    }
}
fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key size");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}
fn authority(url: &Url) -> Result<String> {
    let host = url.host_str().ok_or_else(bad_endpoint)?;
    Ok(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    })
}
/// SigV4 uses the already RFC3986-encoded S3 path, not form encoding or URL
/// normalization, and includes a non-default port in the signed Host header.
fn sign_s3(
    method: &Method,
    url: &Url,
    payload_hash: &str,
    date: &str,
    region: &str,
    access_key: &str,
    secret: &str,
    extra: &[(&str, &str)],
) -> Result<HeaderMap> {
    if date.len() != 16 || !date.is_ascii() {
        return Err(DesktopError::new(500, "S3 签名时间无效"));
    }
    let host = authority(url)?;
    let mut canonical = BTreeMap::from([
        ("host".to_string(), host.clone()),
        ("x-amz-content-sha256".to_string(), payload_hash.to_string()),
        ("x-amz-date".to_string(), date.to_string()),
    ]);
    for (name, value) in extra {
        canonical.insert(
            name.to_ascii_lowercase(),
            value.split_whitespace().collect::<Vec<_>>().join(" "),
        );
    }
    let signed_headers = canonical.keys().cloned().collect::<Vec<_>>().join(";");
    let canonical_headers = canonical
        .iter()
        .map(|(key, value)| format!("{key}:{value}\n"))
        .collect::<String>();
    let canonical_request = format!(
        "{}\n{}\n\n{}\n{}\n{}",
        method.as_str(),
        url.path(),
        canonical_headers,
        signed_headers,
        payload_hash
    );
    let scope = format!("{}/{region}/s3/aws4_request", &date[..8]);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );
    let date_key = hmac(format!("AWS4{secret}").as_bytes(), date[..8].as_bytes());
    let region_key = hmac(&date_key, region.as_bytes());
    let service_key = hmac(&region_key, b"s3");
    let signing_key = hmac(&service_key, b"aws4_request");
    let signature = hmac(&signing_key, string_to_sign.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let authorization = format!("AWS4-HMAC-SHA256 Credential={access_key}/{scope}, SignedHeaders={signed_headers}, Signature={signature}");
    let mut headers = HeaderMap::new();
    for (name, value) in [(HOST, host), (AUTHORIZATION, authorization)] {
        headers.insert(
            name,
            HeaderValue::from_str(&value)
                .map_err(|_| DesktopError::new(400, "S3 访问密钥格式无效"))?,
        );
    }
    for (name, value) in [("x-amz-date", date), ("x-amz-content-sha256", payload_hash)] {
        headers.insert(
            name,
            HeaderValue::from_str(value).map_err(|_| DesktopError::new(500, "S3 签名生成失败"))?,
        );
    }
    for (name, value) in extra {
        let name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| DesktopError::new(500, "S3 签名头无效"))?;
        headers.insert(
            name,
            HeaderValue::from_str(value).map_err(|_| DesktopError::new(500, "S3 签名头无效"))?,
        );
    }
    Ok(headers)
}

fn reject_directory_chain(directory: &Path) -> Result<()> {
    for ancestor in directory.ancestors() {
        let metadata = fs::symlink_metadata(ancestor)
            .map_err(|_| DesktopError::new(409, "远程备份存储目录不可用"))?;
        if !metadata.is_dir() || is_reparse(&metadata) {
            return Err(DesktopError::new(
                409,
                "远程备份存储目录不能是链接或重解析点",
            ));
        }
    }
    Ok(())
}
fn local_bytes(data: &Path, name: &str) -> Result<Option<Vec<u8>>> {
    reject_directory_chain(data)?;
    let path = data.join(name);
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(metadata) if metadata.is_file() && !is_reparse(&metadata) => {}
        _ => return Err(DesktopError::new(409, "远程备份配置或历史不是普通文件")),
    }
    let mut bytes = Vec::new();
    open_regular(&path)?
        .take(MAX_JSON + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_JSON {
        return Err(DesktopError::new(413, "远程备份配置或历史文件过大"));
    }
    Ok(Some(bytes))
}
fn read_settings(data: &Path) -> Result<RemoteBackupSettings> {
    let Some(bytes) = local_bytes(data, CONFIG_FILE)? else {
        return Ok(RemoteBackupSettings::default());
    };
    let envelope: EncryptedConfig = serde_json::from_slice(&bytes)
        .map_err(|_| DesktopError::new(409, "远程备份配置无效；不支持明文凭据存储"))?;
    if envelope.format != CONFIG_FORMAT || envelope.version != 1 {
        return Err(DesktopError::new(
            409,
            "远程备份配置格式不受支持；不支持明文凭据存储",
        ));
    }
    let encrypted = BASE64
        .decode(&envelope.protected)
        .map_err(|_| DesktopError::new(409, "远程备份加密配置无效"))?;
    let mut plaintext = dpapi_unprotect(&encrypted)?;
    let settings = serde_json::from_slice(&plaintext)
        .map_err(|_| DesktopError::new(409, "远程备份加密配置内容无效"));
    plaintext.fill(0);
    settings
}
fn read_history(data: &Path) -> Result<Vec<RemoteBackupRecord>> {
    let Some(bytes) = local_bytes(data, HISTORY_FILE)? else {
        return Ok(Vec::new());
    };
    let mut history: Vec<RemoteBackupRecord> = serde_json::from_slice(&bytes)
        .map_err(|_| DesktopError::new(409, "远程备份历史文件无效"))?;
    history.truncate(MAX_HISTORY);
    Ok(history)
}
fn atomic_json(data: &Path, name: &str, value: &impl Serialize) -> Result<()> {
    reject_directory_chain(data)?;
    let destination = data.join(name);
    assert_regular_or_absent(&destination)?;
    let temporary = data.join(format!(".{name}.{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x0020_0000);
        }
        let mut output = options.open(&temporary)?;
        serde_json::to_writer_pretty(&mut output, value)
            .map_err(|_| DesktopError::new(500, "远程备份配置或历史写入失败"))?;
        output.write_all(b"\n")?;
        output.sync_all()?;
        drop(output);
        reject_directory_chain(data)?;
        assert_regular_or_absent(&destination)?;
        replace_file(&temporary, &destination)
    })();
    if result.is_err() {
        // This is the single unique create_new file owned by this invocation.
        let _ = fs::remove_file(&temporary);
    }
    result
}
fn assert_regular_or_absent(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Ok(metadata) if metadata.is_file() && !is_reparse(&metadata) => Ok(()),
        _ => Err(DesktopError::new(
            409,
            "远程备份配置或历史不能是链接、重解析点或目录",
        )),
    }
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
            "远程备份配置或历史原子替换失败，原文件仍保留",
        ));
    }
    Ok(())
}
#[cfg(not(windows))]
fn replace_file(source: &Path, destination: &Path) -> Result<()> {
    fs::rename(source, destination)?;
    Ok(())
}

#[cfg(windows)]
fn dpapi_transform(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>> {
    use std::{ffi::c_void, ptr::null_mut};
    #[repr(C)]
    struct Blob {
        len: u32,
        data: *mut u8,
    }
    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            input: *const Blob,
            description: *const u16,
            entropy: *const Blob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
        fn CryptUnprotectData(
            input: *const Blob,
            description: *mut *mut u16,
            entropy: *const Blob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(memory: *mut c_void) -> *mut c_void;
    }
    let input = Blob {
        len: u32::try_from(bytes.len()).map_err(|_| DesktopError::new(413, "远程备份凭据过大"))?,
        data: bytes.as_ptr() as *mut u8,
    };
    let mut output = Blob {
        len: 0,
        data: null_mut(),
    };
    // No entropy and no LOCAL_MACHINE flag: interoperates with the Node edition,
    // and only the same Windows CurrentUser can decrypt. UI is always forbidden.
    let success = unsafe {
        if encrypt {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                null_mut(),
                null_mut(),
                1,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                std::ptr::null(),
                null_mut(),
                null_mut(),
                1,
                &mut output,
            )
        }
    };
    if success == 0 {
        return Err(DesktopError::new(
            500,
            "Windows 用户加密（DPAPI）不可用或凭据不属于当前用户；不会回退为明文存储",
        ));
    }
    let result = unsafe {
        let view = std::slice::from_raw_parts_mut(output.data, output.len as usize);
        let result = view.to_vec();
        view.fill(0);
        LocalFree(output.data as *mut c_void);
        result
    };
    Ok(result)
}
#[cfg(windows)]
fn dpapi_protect(bytes: &[u8]) -> Result<Vec<u8>> {
    dpapi_transform(bytes, true)
}
#[cfg(windows)]
fn dpapi_unprotect(bytes: &[u8]) -> Result<Vec<u8>> {
    dpapi_transform(bytes, false)
}
#[cfg(not(windows))]
fn dpapi_protect(_: &[u8]) -> Result<Vec<u8>> {
    Err(DesktopError::new(
        501,
        "远程备份凭据仅支持 Windows 用户加密（DPAPI），不支持明文存储",
    ))
}
#[cfg(not(windows))]
fn dpapi_unprotect(bytes: &[u8]) -> Result<Vec<u8>> {
    dpapi_protect(bytes)
}

#[cfg(test)]
#[path = "remote_backup_tests.rs"]
mod tests;
