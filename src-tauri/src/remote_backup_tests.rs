use super::*;
use crate::{
    attachments,
    worker::{Job, Worker},
};
use std::{
    collections::HashMap,
    fs::File,
    io::{BufRead, BufReader},
    net::{TcpListener, TcpStream},
    sync::mpsc,
    thread,
    time::Instant,
};
use workbench_core::SUPPORTED_SCHEMA_VERSION;

fn dav(endpoint: &str) -> RemoteBackupSettings {
    let mut settings = RemoteBackupSettings::default();
    settings.webdav.endpoint = endpoint.into();
    settings.webdav.username = "fixture-user".into();
    settings.webdav.password = "never-return-fixture-password".into();
    settings
}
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
        Some("2026-12-06".into()),
    )
    .unwrap();
    (paths, Some(core))
}
fn input(settings: &RemoteBackupSettings) -> Value {
    serde_json::to_value(settings).unwrap()
}

#[test]
fn endpoint_and_prefix_validation_rejects_credential_and_path_bypasses() {
    for endpoint in [
        "http://example.com",
        "https://user:password@example.com",
        "https://@example.com",
        "https://example.com?",
        "https://example.com/#",
        "https://example.com\\evil",
        "https://example.com/a/../b",
        "https://example.com/a/%2E%2e/b",
        "https://example.com/a%2fb",
        "https://example.com/a%255cb",
        "https://example.com/a\nb",
    ] {
        assert!(
            normalize_endpoint(endpoint).is_err(),
            "accepted endpoint: {endpoint}"
        );
    }
    for endpoint in [
        "http://127.0.0.1:1234/dav",
        "http://[::1]:1234/dav",
        "http://localhost:1234",
        "https://example.com/中文 资料",
    ] {
        assert!(
            normalize_endpoint(endpoint).is_ok(),
            "rejected endpoint: {endpoint}"
        );
    }
    for prefix in [
        "..", "a/../b", "a\\b", "a%2fb", "a%252fb", "/a", "a/", "a//b", "a/.", "a?x", "a#b", "a\0b",
    ] {
        assert!(
            normalize_prefix(prefix).is_err(),
            "accepted prefix: {prefix}"
        );
    }
    assert_eq!(
        normalize_prefix("中文目录/归档 2026").unwrap(),
        "中文目录/归档 2026"
    );
    let normalized = normalize_endpoint("https://EXAMPLE.com:443/中文%20资料/").unwrap();
    assert_eq!(
        normalized,
        "https://example.com/%E4%B8%AD%E6%96%87%20%E8%B5%84%E6%96%99"
    );
}
#[test]
fn blank_secret_retention_is_bound_to_target_account_not_prefix_or_has_flag() {
    let stored = normalize_settings(dav("https://dav.example.com/root"), None).unwrap();
    let mut submitted = stored.redacted();
    submitted.webdav.prefix = "new-prefix".into();
    submitted.webdav.has_password = false;
    assert_eq!(
        normalize_settings(submitted.clone(), Some(&stored))
            .unwrap()
            .webdav
            .password,
        stored.webdav.password
    );
    submitted.webdav.endpoint = "https://other.example.com".into();
    let error = normalize_settings(submitted, Some(&stored)).err().unwrap();
    assert_eq!(error.status, 400);
    let mut submitted = stored.redacted();
    submitted.webdav.username = "other-account".into();
    assert!(normalize_settings(submitted, Some(&stored)).is_err());
    // Default empty unused S3 profile is valid and its defaults match the wire contract.
    assert!(stored.s3.endpoint.is_empty());
    assert_eq!(stored.s3.region, "us-east-1");
    assert!(stored.s3.force_path_style);
    let mut s3 = stored.clone();
    s3.provider = Provider::S3;
    s3.s3.endpoint = "https://s3.example.com".into();
    s3.s3.bucket = "fixture-bucket".into();
    s3.s3.access_key_id = "ACCESSKEY".into();
    s3.s3.secret_access_key = "s3-private-secret".into();
    let s3 = normalize_settings(s3, None).unwrap();
    let mut blank = s3.redacted();
    blank.s3.prefix = "other/prefix".into();
    assert_eq!(
        normalize_settings(blank.clone(), Some(&s3))
            .unwrap()
            .s3
            .secret_access_key,
        "s3-private-secret"
    );
    for change in 0..5 {
        let mut changed = blank.clone();
        match change {
            0 => changed.s3.endpoint = "https://other.example.com".into(),
            1 => changed.s3.bucket = "other-bucket".into(),
            2 => changed.s3.region = "eu-west-1".into(),
            3 => changed.s3.access_key_id = "OTHERKEY".into(),
            _ => changed.s3.force_path_style = false,
        }
        assert!(normalize_settings(changed, Some(&s3)).is_err());
    }
    let mut s3_only = s3;
    s3_only.webdav = WebDavProfile::default();
    assert!(normalize_settings(s3_only.clone(), None).is_ok());
    s3_only.s3.endpoint = "http://localhost:19235".into();
    s3_only.s3.force_path_style = false;
    assert_eq!(
        normalize_settings(s3_only.clone(), None)
            .err()
            .unwrap()
            .status,
        400
    );
    s3_only.s3.endpoint = "https://s3.example.com".into();
    let virtual_host = Target::from_settings(&normalize_settings(s3_only, None).unwrap()).unwrap();
    assert_eq!(
        virtual_host.url(Some("backup.zip"), 1).unwrap().host_str(),
        Some("fixture-bucket.s3.example.com")
    );
}

#[cfg(windows)]
#[test]
fn dpapi_current_user_roundtrip_envelope_atomic_replacement_and_redaction() {
    let root = TempDir::new().unwrap();
    let manager = RemoteBackups::new(root.path().into());
    let before = manager.state().unwrap();
    assert_eq!(before["settings"]["webdav"]["hasPassword"], false);
    assert_eq!(before["credentialStorage"], STORAGE);
    let settings = dav("https://fixture.example.com/remote");
    let state = manager.save(input(&settings)).unwrap();
    assert_eq!(state["settings"]["webdav"]["password"], "");
    assert_eq!(state["settings"]["webdav"]["hasPassword"], true);
    assert!(!state["busy"].as_bool().unwrap());
    let bytes = fs::read(root.path().join(CONFIG_FILE)).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains(&settings.webdav.password));
    let envelope: EncryptedConfig = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(envelope.format, CONFIG_FORMAT);
    assert_eq!(envelope.version, 1);
    let decrypted = dpapi_unprotect(&BASE64.decode(envelope.protected).unwrap()).unwrap();
    let internal: RemoteBackupSettings = serde_json::from_slice(&decrypted).unwrap();
    assert_eq!(internal.webdav.password, settings.webdav.password);
    // New manager simulates process restart; blank secret preserves the stored identity.
    let restarted = RemoteBackups::new(root.path().into());
    let mut blank: RemoteBackupSettings =
        serde_json::from_value(restarted.state().unwrap()["settings"].clone()).unwrap();
    blank.webdav.prefix = "changed-prefix".into();
    restarted.save(input(&blank)).unwrap();
    assert_eq!(
        read_settings(root.path()).unwrap().webdav.password,
        settings.webdav.password
    );
    assert_eq!(
        fs::read_dir(root.path()).unwrap().count(),
        1,
        "no temporary files left behind"
    );
    let mut changed = blank;
    changed.webdav.endpoint = "https://different.example.com".into();
    assert!(restarted.save(input(&changed)).is_err());
    assert_eq!(
        read_settings(root.path()).unwrap().webdav.endpoint,
        settings.webdav.endpoint
    );
    let plaintext = serde_json::to_vec(&settings).unwrap();
    fs::write(root.path().join(CONFIG_FILE), plaintext).unwrap();
    assert!(
        read_settings(root.path()).is_err(),
        "plaintext fallback must not be accepted"
    );
}

// Real TCP HTTP fixture: verifies reqwest's actual wire method/path/headers/body.
// Independent listeners and ledgers make these tests safe under cargo's parallel runner.
#[derive(Clone)]
struct Reply {
    status: u16,
    length: u64,
    body: Vec<u8>,
    location: Option<String>,
}
impl Reply {
    fn new(status: u16, length: u64) -> Self {
        Self {
            status,
            length,
            body: Vec::new(),
            location: None,
        }
    }
}
#[derive(Clone)]
struct Captured {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}
struct Fixture {
    endpoint: String,
    requests: mpsc::Receiver<Captured>,
    handle: Option<thread::JoinHandle<()>>,
}
impl Fixture {
    fn start(script: Vec<Reply>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let (send, requests) = mpsc::channel();
        let handle = thread::spawn(move || {
            for reply in script {
                let deadline = Instant::now() + Duration::from_secs(10);
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(e)
                            if e.kind() == std::io::ErrorKind::WouldBlock
                                && Instant::now() < deadline =>
                        {
                            thread::sleep(Duration::from_millis(5))
                        }
                        Err(_) => return,
                    }
                };
                // Accepted sockets inherit nonblocking mode on Windows.
                stream
                    .set_nonblocking(false)
                    .expect("fixture connection must use blocking request reads");
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let request = capture(&mut stream);
                let mut response = format!(
                    "HTTP/1.1 {} Fixture\r\nContent-Length: {}\r\nConnection: close\r\n",
                    reply.status, reply.length
                );
                if let Some(location) = reply.location {
                    response.push_str(&format!("Location: {location}\r\n"));
                }
                response.push_str("\r\n");
                stream.write_all(response.as_bytes()).unwrap();
                if request.method != "HEAD" {
                    stream.write_all(&reply.body).unwrap();
                }
                let _ = send.send(request);
            }
        });
        Self {
            endpoint,
            requests,
            handle: Some(handle),
        }
    }
    fn next(&self) -> Captured {
        self.requests.recv_timeout(Duration::from_secs(10)).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            let result = handle.join();
            if !thread::panicking() {
                result.expect("remote backup fixture thread panicked");
            }
        }
    }
}
fn capture(stream: &mut TcpStream) -> Captured {
    let mut input = BufReader::new(stream);
    let mut line = String::new();
    input.read_line(&mut line).unwrap();
    let first = line.split_whitespace().collect::<Vec<_>>();
    let method = first[0].to_string();
    let path = first[1].to_string();
    let mut headers = HashMap::new();
    loop {
        line.clear();
        input.read_line(&mut line).unwrap();
        if line == "\r\n" {
            break;
        }
        let (name, value) = line.split_once(':').unwrap();
        headers.insert(name.to_ascii_lowercase(), value.trim().to_string());
    }
    let length = headers
        .get("content-length")
        .map(|v| v.parse::<usize>().unwrap())
        .unwrap_or(0);
    let mut body = vec![0; length];
    input.read_exact(&mut body).unwrap();
    Captured {
        method,
        path,
        headers,
        body,
    }
}
#[test]
fn webdav_connection_probe_encodes_paths_authenticates_verifies_and_deletes_only_probe() {
    let probe_len = "engineering-workbench-probe:".len() as u64 + 36 + 1;
    let fixture = Fixture::start(vec![
        Reply::new(201, 0),
        Reply::new(201, 0),
        Reply::new(201, 0),
        Reply::new(200, probe_len),
        Reply::new(204, 0),
    ]);
    let mut settings = dav(&format!("{}/dav", fixture.endpoint));
    settings.webdav.prefix = "中文 资料/备份".into();
    let target = Target::from_settings(&normalize_settings(settings, None).unwrap()).unwrap();
    target.test_connection().unwrap();
    let first = fixture.next();
    let second = fixture.next();
    let put = fixture.next();
    let head = fixture.next();
    let delete = fixture.next();
    assert_eq!(first.method, "MKCOL");
    assert_eq!(second.method, "MKCOL");
    assert_eq!(first.path, "/dav/%E4%B8%AD%E6%96%87%20%E8%B5%84%E6%96%99");
    assert_eq!(put.method, "PUT");
    assert_eq!(head.method, "HEAD");
    assert_eq!(delete.method, "DELETE");
    assert_eq!(put.path, head.path);
    assert_eq!(put.path, delete.path);
    assert!(put.path.contains("/.workbench-probe-"));
    assert_eq!(put.headers["if-none-match"], "*");
    assert_eq!(put.body.len() as u64, probe_len);
    let expected = format!(
        "Basic {}",
        BASE64.encode("fixture-user:never-return-fixture-password")
    );
    assert_eq!(put.headers["authorization"], expected);
}
#[test]
fn webdav_401_and_redirect_are_sanitized_and_wrong_length_still_cleans_probe() {
    let mut unauthorized = Reply::new(401, 0);
    unauthorized.body = Vec::new();
    let fixture = Fixture::start(vec![unauthorized]);
    let target =
        Target::from_settings(&normalize_settings(dav(&fixture.endpoint), None).unwrap()).unwrap();
    let error = target.test_connection().unwrap_err();
    assert_eq!(error.status, 401);
    assert!(error.error.contains("认证失败"));
    assert!(!serde_json::to_string(&error)
        .unwrap()
        .contains("never-return"));
    let _ = fixture.next();
    let mut redirect = Reply::new(302, 0);
    redirect.location = Some("https://elsewhere.example.com?secret=DO-NOT-LEAK".into());
    let fixture = Fixture::start(vec![redirect]);
    let target =
        Target::from_settings(&normalize_settings(dav(&fixture.endpoint), None).unwrap()).unwrap();
    let error = target.test_connection().unwrap_err();
    assert!(error.error.contains("跳转"));
    assert!(!error.error.contains("DO-NOT-LEAK"));
    let fixture = Fixture::start(vec![
        Reply::new(405, 0),
        Reply::new(201, 0),
        Reply::new(200, 1),
        Reply::new(204, 0),
    ]);
    let target =
        Target::from_settings(&normalize_settings(dav(&fixture.endpoint), None).unwrap()).unwrap();
    assert!(target
        .test_connection()
        .unwrap_err()
        .error
        .contains("长度校验失败"));
    let requests = (0..4).map(|_| fixture.next()).collect::<Vec<_>>();
    assert_eq!(requests.last().unwrap().method, "DELETE");
    assert_eq!(requests[1].path, requests[3].path);
}
#[test]
fn existing_remote_target_is_not_put_or_deleted() {
    let fixture = Fixture::start(vec![Reply::new(405, 0), Reply::new(200, 12)]);
    let target =
        Target::from_settings(&normalize_settings(dav(&fixture.endpoint), None).unwrap()).unwrap();
    let archive = Archive {
        path: PathBuf::from("this-path-must-never-be-opened.zip"),
        bytes: 12,
        sha256: "0".repeat(64),
    };
    assert_eq!(
        target
            .upload_backup("unique.zip", &archive)
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(fixture.next().method, "MKCOL");
    assert_eq!(fixture.next().method, "HEAD");
}

// Reference calculation constructs the full canonical request independently of
// production's header map / URL building code. The expected published AWS fixture
// request is a GET /test.txt with Range, dated 2013-05-24, region us-east-1.
#[test]
fn sigv4_matches_aws_s3_reference_canonical_request_and_port_encoded_path() {
    let url = Url::parse("https://examplebucket.s3.amazonaws.com/test.txt").unwrap();
    let empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    let secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    let headers = sign_s3(
        &Method::GET,
        &url,
        empty,
        "20130524T000000Z",
        "us-east-1",
        "AKIAIOSFODNN7EXAMPLE",
        secret,
        &[("range", "bytes=0-9")],
    )
    .unwrap();
    let canonical = concat!(
        "GET\n/test.txt\n\n",
        "host:examplebucket.s3.amazonaws.com\n",
        "range:bytes=0-9\n",
        "x-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n",
        "x-amz-date:20130524T000000Z\n\n",
        "host;range;x-amz-content-sha256;x-amz-date\n",
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    let canonical_hash = format!("{:x}", Sha256::digest(canonical.as_bytes()));
    assert_eq!(
        canonical_hash,
        "7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972"
    );
    let reference = reference_signature(secret, "20130524", "us-east-1", &format!("AWS4-HMAC-SHA256\n20130524T000000Z\n20130524/us-east-1/s3/aws4_request\n{canonical_hash}"));
    assert!(headers[AUTHORIZATION]
        .to_str()
        .unwrap()
        .ends_with(&reference));
    let mut settings = RemoteBackupSettings::default();
    settings.provider = Provider::S3;
    settings.s3.endpoint = "http://127.0.0.1:19235/base".into();
    settings.s3.bucket = "fixture-bucket".into();
    settings.s3.access_key_id = "ACCESS".into();
    settings.s3.secret_access_key = secret.into();
    settings.s3.prefix = "中文 空格/a+b".into();
    let target = Target::from_settings(&normalize_settings(settings, None).unwrap()).unwrap();
    let url = target.url(Some("workbench.zip"), 2).unwrap();
    assert_eq!(
        url.path(),
        "/base/fixture-bucket/%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC/a%2Bb/workbench.zip"
    );
    let headers = sign_s3(
        &Method::PUT,
        &url,
        empty,
        "20261206T000000Z",
        "us-east-1",
        "ACCESS",
        secret,
        &[],
    )
    .unwrap();
    assert_eq!(headers[HOST], "127.0.0.1:19235");
    let canonical = format!("PUT\n{}\n\nhost:127.0.0.1:19235\nx-amz-content-sha256:{empty}\nx-amz-date:20261206T000000Z\n\nhost;x-amz-content-sha256;x-amz-date\n{empty}", url.path());
    let reference = reference_signature(
        secret,
        "20261206",
        "us-east-1",
        &format!(
            "AWS4-HMAC-SHA256\n20261206T000000Z\n20261206/us-east-1/s3/aws4_request\n{:x}",
            Sha256::digest(canonical.as_bytes())
        ),
    );
    assert!(headers[AUTHORIZATION]
        .to_str()
        .unwrap()
        .ends_with(&reference));
}
fn reference_signature(secret: &str, date: &str, region: &str, text: &str) -> String {
    let mut key = format!("AWS4{secret}").into_bytes();
    for component in [date, region, "s3", "aws4_request", text] {
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&key).unwrap();
        mac.update(component.as_bytes());
        key = mac.finalize().into_bytes().to_vec();
    }
    key.iter().map(|v| format!("{v:02x}")).collect()
}
#[test]
fn remote_zip_restores_through_existing_import_with_wal_manifest_and_attachments() {
    let root = TempDir::new().unwrap();
    let (paths, mut core) = ledger(root.path(), "source");
    let core_ref = core.as_mut().unwrap();
    core_ref
        .connection()
        .pragma_update(None, "wal_autocheckpoint", 0)
        .unwrap();
    core_ref
        .request("POST", "/projects", Some(json!({"name":"远程快照工程"})))
        .unwrap();
    let upload = attachments::save_upload(
        &paths.uploads,
        "voucher",
        "proof.png",
        &[137, 80, 78, 71, 13, 10, 26, 10],
    )
    .unwrap();
    core_ref.request("POST", "/transactions", Some(json!({"date":"2026-12-06","type":"expense","amount":9876,"category":"材料款","project_id":1,"voucher_url":upload["url"]}))).unwrap();
    core_ref
        .request(
            "POST",
            "/memos",
            Some(json!({"title":"远程快照备忘","content":"远程压缩前的正文","project_id":1})),
        )
        .unwrap();
    let snapshot = snapshot_on_worker(core_ref, &paths).unwrap();
    // Live CRUD after snapshot must not change what gets compressed/uploaded.
    core_ref
        .request(
            "PUT",
            "/memos/1",
            Some(json!({"title":"快照之后已更改","content":"不能进入原快照"})),
        )
        .unwrap();
    core_ref
        .request("POST", "/projects", Some(json!({"name":"快照后工程"})))
        .unwrap();
    let archive = package_snapshot(&snapshot).unwrap();
    assert_eq!(archive.bytes, archive.path.metadata().unwrap().len());
    assert_eq!(archive.sha256, hash_file(&archive.path).unwrap());
    let extract = root.path().join("extracted");
    fs::create_dir(&extract).unwrap();
    let mut zip = zip::ZipArchive::new(File::open(&archive.path).unwrap()).unwrap();
    assert!(zip.by_name("uploads/").unwrap().is_dir());
    zip.extract(&extract).unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(extract.join("backup-manifest.json")).unwrap()).unwrap();
    assert_eq!(manifest["attachments"], 1);
    assert_eq!(manifest["schemaVersion"], SUPPORTED_SCHEMA_VERSION);
    let manifest_text = serde_json::to_string(&manifest).unwrap();
    assert!(manifest_text.contains(
        &hash_file(&extract.join("workbench.sqlite"))
            .unwrap()
            .to_ascii_uppercase()
    ));
    let (target, mut imported) = ledger(root.path(), "destination");
    backup::import_backup(&mut imported, &target, &extract).unwrap();
    let count: i64 = imported
        .as_ref()
        .unwrap()
        .connection()
        .query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);
    let amount: i64 = imported
        .as_ref()
        .unwrap()
        .connection()
        .query_row("SELECT amount FROM transactions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(amount, 9876);
    let memo = imported
        .as_mut()
        .unwrap()
        .request("GET", "/memos/1", None)
        .unwrap();
    assert_eq!(memo["title"], "远程快照备忘");
    assert_eq!(memo["content"], "远程压缩前的正文");
    assert_eq!(memo["project_id"], 1);
    assert_eq!(memo["project_name"], "远程快照工程");
    let file = upload["url"]
        .as_str()
        .unwrap()
        .strip_prefix("/uploads/")
        .unwrap();
    assert_eq!(
        fs::read(target.uploads.join(file)).unwrap(),
        fs::read(paths.uploads.join(file)).unwrap()
    );
}
#[test]
fn remote_snapshot_rejects_future_schema_before_creating_an_archive() {
    let root = TempDir::new().unwrap();
    let (paths, core) = ledger(root.path(), "future-source");
    core.as_ref()
        .unwrap()
        .connection()
        .pragma_update(None, "user_version", SUPPORTED_SCHEMA_VERSION + 1)
        .unwrap();
    assert_eq!(
        preflight_size(core.as_ref().unwrap(), &paths)
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(
        snapshot_on_worker(core.as_ref().unwrap(), &paths)
            .err()
            .unwrap()
            .status,
        409
    );
}

#[test]
fn empty_upload_directory_is_present_and_oversized_ledgers_are_rejected_before_copy() {
    let root = TempDir::new().unwrap();
    let (paths, core) = ledger(root.path(), "source");
    let snapshot = snapshot_on_worker(core.as_ref().unwrap(), &paths).unwrap();
    let archive = package_snapshot(&snapshot).unwrap();
    let mut zip = zip::ZipArchive::new(File::open(&archive.path).unwrap()).unwrap();
    assert!(zip.by_name("uploads/").unwrap().is_dir());
    let oversized = paths.uploads.join(format!("{}.png", Uuid::new_v4()));
    let file = File::create(&oversized).unwrap();
    file.set_len(MAX_BACKUP_BYTES + 1).unwrap();
    drop(file);
    assert_eq!(
        preflight_size(core.as_ref().unwrap(), &paths)
            .unwrap_err()
            .status,
        413
    );
    fs::remove_file(&oversized).unwrap();
    let (outside, _) = ledger(root.path(), "unused");
    let _ = outside;
    fs::write(paths.uploads.join("not-a-valid-upload.txt"), b"bad").unwrap();
    assert_eq!(
        preflight_size(core.as_ref().unwrap(), &paths)
            .unwrap_err()
            .status,
        409
    );
}
#[test]
fn failed_run_records_history_releases_busy_and_limits_history_to_twenty() {
    let root = TempDir::new().unwrap();
    let manager = RemoteBackups::new(root.path().into());
    let operation = manager.begin_run().unwrap();
    assert!(manager.state().unwrap()["busy"].as_bool().unwrap());
    assert_eq!(manager.begin().err().unwrap().status, 409);
    let error = operation
        .complete(Err(DesktopError::new(503, "fixture snapshot failure")))
        .unwrap_err();
    // Unconfigured provider is the original run failure, and it is durably recorded.
    assert_eq!(error.status, 400);
    assert!(!manager.state().unwrap()["busy"].as_bool().unwrap());
    let history = read_history(root.path()).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].status, "failed");
    for _ in 0..23 {
        let run = manager.begin_run().unwrap();
        let _ = run.complete(Err(DesktopError::new(503, "fixture snapshot failure")));
    }
    assert_eq!(read_history(root.path()).unwrap().len(), 20);
    let history = fs::read_to_string(root.path().join(HISTORY_FILE)).unwrap();
    assert!(!history.contains("password"));
}
#[test]
fn wrong_uploaded_length_is_failed_history_without_mutating_ledger_or_keeping_busy() {
    let fixture = Fixture::start(vec![
        Reply::new(405, 0),
        Reply::new(404, 0),
        Reply::new(201, 0),
        Reply::new(200, 1),
    ]);
    let root = TempDir::new().unwrap();
    let (paths, mut core) = ledger(root.path(), "source");
    core.as_mut()
        .unwrap()
        .request(
            "POST",
            "/projects",
            Some(json!({"name":"上传失败仍保留账本"})),
        )
        .unwrap();
    let manager = RemoteBackups::new(paths.data.clone());
    manager.load().unwrap();
    manager.0.cache.write().unwrap().settings =
        normalize_settings(dav(&fixture.endpoint), None).unwrap();
    let run = manager.begin_run().unwrap();
    let before = Instant::now();
    assert!(manager.state().unwrap()["busy"].as_bool().unwrap());
    assert!(before.elapsed() < Duration::from_millis(500));
    assert_eq!(
        manager
            .save(input(&dav(&fixture.endpoint)))
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(
        manager
            .test(input(&dav(&fixture.endpoint)))
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(manager.begin_run().err().unwrap().status, 409);
    let snapshot = snapshot_on_worker(core.as_ref().unwrap(), &paths).unwrap();
    let error = run.complete(Ok(snapshot)).unwrap_err();
    assert_eq!(error.status, 502);
    assert!(error.error.contains("长度校验失败"));
    let state = manager.state().unwrap();
    assert_eq!(state["busy"], false);
    assert_eq!(state["history"][0]["status"], "failed");
    assert!(state["history"][0]["bytes"].as_u64().unwrap() > 0);
    assert_eq!(state["history"][0]["sha256"].as_str().unwrap().len(), 64);
    assert_eq!(read_history(&paths.data).unwrap().len(), 1);
    assert_eq!(
        core.as_ref()
            .unwrap()
            .connection()
            .query_row("SELECT COUNT(*) FROM projects", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
    let requests = (0..4).map(|_| fixture.next()).collect::<Vec<_>>();
    assert_eq!(
        requests
            .iter()
            .map(|r| r.method.as_str())
            .collect::<Vec<_>>(),
        ["MKCOL", "HEAD", "PUT", "HEAD"]
    );
    assert_eq!(requests[1].path, requests[2].path);
    assert_eq!(requests[2].headers["if-none-match"], "*");
    assert!(requests[2].body.starts_with(b"PK"));
}

#[test]
fn worker_releases_snapshot_before_remote_io_so_crud_can_continue() {
    let root = TempDir::new().unwrap();
    let (paths, core) = ledger(root.path(), "worker");
    drop(core);
    let worker = Worker::start(paths.clone()).unwrap();
    let runtime = tauri::async_runtime::handle();
    let snapshot = runtime.block_on(worker.remote_snapshot()).unwrap();
    let reply = runtime
        .block_on(worker.call(|reply| Job::Api {
            method: "POST".into(),
            path: "/projects".into(),
            body: Some(json!({"name":"网络等待期间可记账"})),
            reply,
        }))
        .unwrap();
    assert!(reply["id"].as_i64().is_some());
    let connection = backup::read_snapshot(&snapshot.directory.join("workbench.sqlite")).unwrap();
    let count: i64 = connection
        .query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 0);
    worker.stop();
}
