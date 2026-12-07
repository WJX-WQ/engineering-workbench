use crate::{
    attachments::copy_uploads,
    backup::{assert_snapshot, assert_supported_schema, read_snapshot},
    paths::{canonicalize_parent, ensure_not_production, is_reparse, DesktopError, Result},
};
use rusqlite::{Connection, DatabaseName, OpenFlags};
use std::{
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

const DATABASE_FILE: &str = "workbench.sqlite";
const RETAINED_MANIFEST: &str = "workbench-retained.ini";
const RETAINED_FORMAT: &str = "engineering-workbench-rust-retained-v1";
const BUNDLE_ID: &str = "cn.engineering.workbench.rust.beta";

#[cfg(test)]
static TEST_MIGRATION_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

struct SourceCandidate {
    directory: PathBuf,
    database: PathBuf,
    retained: bool,
}

fn has_retained_manifest(directory: &Path) -> bool {
    let Ok(manifest) = fs::read_to_string(directory.join(RETAINED_MANIFEST)) else {
        return false;
    };
    let mut section = false;
    let mut format = false;
    let mut identity = false;
    for line in manifest.lines().map(str::trim) {
        if line == "[retained]" {
            section = true;
        } else if section && line == format!("format={RETAINED_FORMAT}") {
            format = true;
        } else if section && line == format!("identity={BUNDLE_ID}") {
            identity = true;
        }
    }
    format && identity
}

/// Restore installed Rust Beta data into the executable's sibling `data` directory.
/// The source is never removed: the live SQLite database is snapshotted through
/// SQLite's backup API, and attachments are copied and verified before an atomic
/// directory rename publishes the new data directory.
pub(crate) fn restore_installed_data(destination: &Path, sources: &[PathBuf]) -> Result<()> {
    #[cfg(test)]
    let _test_guard = TEST_MIGRATION_MUTEX.lock().unwrap();

    let destination = canonicalize_parent(destination)?;
    ensure_not_production(&destination)?;
    if existing_database(&destination)? {
        return Ok(());
    }

    let _guard = MigrationGuard::acquire()?;
    if existing_database(&destination)? {
        return Ok(());
    }

    let mut candidates = Vec::new();
    for source in sources {
        let metadata = match fs::symlink_metadata(source) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if !metadata.is_dir() || is_reparse(&metadata) {
            return Err(DesktopError::new(
                409,
                "待恢复的数据目录不是普通文件夹；没有修改任何旧数据。",
            ));
        }
        let source = source.canonicalize()?;
        if source == destination {
            continue;
        }
        ensure_not_production(&source)?;
        let source_database = source.join(DATABASE_FILE);
        let database_metadata = match fs::symlink_metadata(&source_database) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if fs::read_dir(&source)?.next().is_some() {
                    return Err(DesktopError::new(
                        409,
                        format!(
                            "发现旧数据目录但缺少 {DATABASE_FILE}；为避免丢弃其中的文件，程序已停止迁移。原目录仍保留。"
                        ),
                    ));
                }
                continue;
            }
            Err(error) => return Err(error.into()),
        };
        if !database_metadata.is_file() || is_reparse(&database_metadata) {
            return Err(DesktopError::new(
                409,
                "旧账本数据库不是普通文件；原数据未改动。",
            ));
        }
        candidates.push(SourceCandidate {
            retained: has_retained_manifest(&source),
            directory: source,
            database: source_database,
        });
    }

    let retained = candidates
        .iter()
        .filter(|candidate| candidate.retained)
        .count();
    let candidate = if retained == 1 {
        candidates.into_iter().find(|candidate| candidate.retained)
    } else if retained > 1 || candidates.len() > 1 {
        return Err(DesktopError::new(
            409,
            "发现多个独立的旧账本，无法安全判断应恢复哪一份。所有原数据均已保留；请先将需要的账本整理到一个恢复目录后再启动。",
        ));
    } else {
        candidates.pop()
    };
    let Some(candidate) = candidate else {
        return Ok(());
    };

    if another_workbench_process_running()? {
        return Err(DesktopError::new(
            409,
            "检测到另一个工程工作台仍在运行。请先退出所有 Rust Beta 窗口，再重新启动，以免迁移到旧账本的中途快照。",
        ));
    }

    // A future schema is rejected before creating/removing any destination directories.
    let source_connection =
        Connection::open_with_flags(&candidate.database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    source_connection.busy_timeout(std::time::Duration::from_secs(10))?;
    assert_supported_schema(&source_connection)?;

    let parent = destination
        .parent()
        .ok_or_else(|| DesktopError::new(500, "无法确定程序数据目录的上级目录"))?;
    fs::create_dir_all(parent)?;
    let parent = parent.canonicalize()?;
    ensure_not_production(&parent)?;
    let destination = parent.join(
        destination
            .file_name()
            .ok_or_else(|| DesktopError::new(500, "无法确定程序数据目录名称"))?,
    );
    if destination.exists() {
        let metadata = fs::symlink_metadata(&destination)?;
        if !metadata.is_dir() || is_reparse(&metadata) {
            return Err(DesktopError::new(
                409,
                "程序目录中的 data 不是普通文件夹，旧账本未迁移；请保留原数据并检查安装目录权限。",
            ));
        }
        if fs::read_dir(&destination)?.next().is_some() {
            return Err(DesktopError::new(
                409,
                "程序目录中的 data 已有文件但没有 workbench.sqlite。为避免覆盖账本，旧数据未迁移；请先备份或移走该文件夹。",
            ));
        }
        fs::remove_dir(&destination)?;
    }

    let stage = parent.join(format!(".workbench-data-migration-{}", Uuid::new_v4()));
    fs::create_dir(&stage)?;
    let staged_database = stage.join(DATABASE_FILE);
    let outcome = (|| -> Result<()> {
        source_connection.backup(DatabaseName::Main, &staged_database, None)?;
        drop(source_connection);

        let staged_uploads = stage.join("uploads");
        copy_uploads(&candidate.directory.join("uploads"), &staged_uploads)?;

        // Open through the production core before publication: this rejects future
        // schemas and performs supported schema upgrades only in the disposable stage.
        drop(workbench_core::Core::open(
            &staged_database,
            &staged_uploads,
            None,
        )?);
        {
            let normalized = Connection::open(&staged_database)?;
            normalized.pragma_update(None, "journal_mode", "DELETE")?;
        }
        let snapshot = read_snapshot(&staged_database)?;
        assert_snapshot(&snapshot, &staged_uploads)?;
        drop(snapshot);
        Ok(())
    })();

    if let Err(error) = outcome {
        let _ = fs::remove_dir_all(&stage);
        return Err(DesktopError::new(
            error.status,
            format!("旧账本迁移校验失败；原数据未改动。{0}", error.error),
        ));
    }

    if let Err(error) = fs::rename(&stage, &destination) {
        let _ = fs::remove_dir_all(&stage);
        return Err(DesktopError::new(
            500,
            format!("已完成旧账本副本校验，但无法发布到程序目录；旧数据仍保留。{error}"),
        ));
    }
    Ok(())
}

fn existing_database(destination: &Path) -> Result<bool> {
    let directory = match fs::symlink_metadata(destination) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    if !directory.is_dir() || is_reparse(&directory) {
        return Err(DesktopError::new(
            409,
            "程序目录中的 data 不是普通文件夹；为保护其他账本，旧数据没有迁移。",
        ));
    }
    let database = destination.join(DATABASE_FILE);
    let metadata = match fs::symlink_metadata(&database) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_file() || is_reparse(&metadata) {
        return Err(DesktopError::new(
            409,
            "程序目录中的 workbench.sqlite 不是普通文件；为保护其他账本，未打开或覆盖它。",
        ));
    }
    Ok(true)
}

#[cfg(windows)]
struct MigrationGuard(*mut std::ffi::c_void);

#[cfg(windows)]
impl MigrationGuard {
    fn acquire() -> Result<Self> {
        use std::os::windows::ffi::OsStrExt;
        use std::ptr::null_mut;
        const ERROR_ALREADY_EXISTS: u32 = 183;
        #[link(name = "kernel32")]
        extern "system" {
            fn CreateMutexW(
                attributes: *mut std::ffi::c_void,
                initial_owner: i32,
                name: *const u16,
            ) -> *mut std::ffi::c_void;
            fn GetLastError() -> u32;
            fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
        }
        let name: Vec<u16> =
            std::ffi::OsStr::new("Local\\EngineeringWorkbenchRustBetaDataMigration")
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
        let handle = unsafe { CreateMutexW(null_mut(), 1, name.as_ptr()) };
        if handle.is_null() {
            return Err(DesktopError::new(500, "无法锁定账本迁移任务。"));
        }
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            unsafe { CloseHandle(handle) };
            return Err(DesktopError::new(
                409,
                "另一程序实例正在迁移账本。请稍候再启动工程工作台。",
            ));
        }
        Ok(Self(handle))
    }
}

#[cfg(windows)]
impl Drop for MigrationGuard {
    fn drop(&mut self) {
        #[link(name = "kernel32")]
        extern "system" {
            fn ReleaseMutex(handle: *mut std::ffi::c_void) -> i32;
            fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
        }
        unsafe {
            ReleaseMutex(self.0);
            CloseHandle(self.0);
        }
    }
}

#[cfg(not(windows))]
struct MigrationGuard;

#[cfg(not(windows))]
impl MigrationGuard {
    fn acquire() -> Result<Self> {
        Ok(Self)
    }
}

#[cfg(windows)]
fn another_workbench_process_running() -> Result<bool> {
    use std::{ffi::c_void, mem::size_of};
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;
    #[repr(C)]
    struct ProcessEntry32W {
        size: u32,
        usage: u32,
        process_id: u32,
        default_heap_id: usize,
        module_id: u32,
        threads: u32,
        parent_process_id: u32,
        priority_class_base: i32,
        flags: u32,
        executable_name: [u16; 260],
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, process_id: u32) -> *mut c_void;
        fn Process32FirstW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        fn GetCurrentProcessId() -> u32;
        fn GetLastError() -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    struct Snapshot(*mut c_void);
    impl Drop for Snapshot {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    let handle = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if handle == INVALID_HANDLE_VALUE {
        return Err(DesktopError::new(
            500,
            "无法检查旧版工程工作台是否仍在运行。",
        ));
    }
    let snapshot = Snapshot(handle);
    let current_process_id = unsafe { GetCurrentProcessId() };
    let mut entry: ProcessEntry32W = unsafe { std::mem::zeroed() };
    entry.size = size_of::<ProcessEntry32W>() as u32;
    let mut found = unsafe { Process32FirstW(snapshot.0, &mut entry) } != 0;
    while found {
        if entry.process_id != current_process_id {
            let name = String::from_utf16_lossy(&entry.executable_name)
                .trim_end_matches('\0')
                .to_ascii_lowercase();
            if name == "engineering-workbench.exe" || name == "工程工作台-rust.exe" {
                return Ok(true);
            }
        }
        found = unsafe { Process32NextW(snapshot.0, &mut entry) } != 0;
    }
    let error = unsafe { GetLastError() };
    if error != 18 {
        return Err(DesktopError::new(
            500,
            format!("无法完整检查工程工作台运行状态（Windows 错误 {error}）。"),
        ));
    }
    Ok(false)
}

#[cfg(not(windows))]
fn another_workbench_process_running() -> Result<bool> {
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use tempfile::TempDir;
    use workbench_core::{Core, SUPPORTED_SCHEMA_VERSION};

    fn seed(directory: &Path, marker: &str) -> PathBuf {
        fs::create_dir_all(directory).unwrap();
        let database = directory.join(DATABASE_FILE);
        let core = Core::open(&database, directory.join("uploads"), None).unwrap();
        core.connection()
            .execute_batch("CREATE TABLE migration_test (value TEXT NOT NULL);")
            .unwrap();
        core.connection()
            .execute(
                "INSERT INTO migration_test(value) VALUES (?1)",
                params![marker],
            )
            .unwrap();
        core.connection()
            .execute(
                "INSERT INTO memos(title,content) VALUES ('迁移保留备忘',?1)",
                params![marker],
            )
            .unwrap();
        drop(core);
        fs::write(
            directory.join("uploads/00000000-0000-4000-8000-000000000001.pdf"),
            b"test attachment",
        )
        .unwrap();
        database
    }

    #[test]
    fn restores_a_snapshot_and_all_uploads_without_mutating_source() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("legacy");
        let destination = temp.path().join("install/data");
        let source_database = seed(&source, "kept");

        restore_installed_data(&destination, std::slice::from_ref(&source)).unwrap();

        let restored = Connection::open(destination.join(DATABASE_FILE)).unwrap();
        let marker: String = restored
            .query_row("SELECT value FROM migration_test", [], |row| row.get(0))
            .unwrap();
        assert_eq!(marker, "kept");
        assert_eq!(
            restored
                .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            SUPPORTED_SCHEMA_VERSION
        );
        assert_eq!(
            restored
                .query_row(
                    "SELECT content FROM memos WHERE title='迁移保留备忘'",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            "kept"
        );
        assert!(destination
            .join("uploads/00000000-0000-4000-8000-000000000001.pdf")
            .is_file());
        assert!(source_database.is_file());
        assert!(source
            .join("uploads/00000000-0000-4000-8000-000000000001.pdf")
            .is_file());
    }

    #[test]
    fn refuses_conflicting_valid_ledgers_without_a_retained_manifest() {
        let temp = TempDir::new().unwrap();
        let first = temp.path().join("saved-data");
        let second = temp.path().join("legacy-data");
        let destination = temp.path().join("install/data");
        seed(&first, "first");
        seed(&second, "second");

        let error =
            restore_installed_data(&destination, &[first.clone(), second.clone()]).unwrap_err();

        assert!(error.error.contains("多个独立的旧账本"));
        assert!(first.join(DATABASE_FILE).is_file());
        assert!(second.join(DATABASE_FILE).is_file());
        assert!(!destination.exists());
    }

    #[test]
    fn retained_manifest_selects_the_explicitly_kept_ledger() {
        let temp = TempDir::new().unwrap();
        let legacy = temp.path().join("legacy-data");
        let retained = temp.path().join("saved-data");
        let destination = temp.path().join("install/data");
        seed(&legacy, "legacy");
        seed(&retained, "retained");
        fs::write(
            retained.join(RETAINED_MANIFEST),
            format!("[retained]\nformat={RETAINED_FORMAT}\nidentity={BUNDLE_ID}\n"),
        )
        .unwrap();

        restore_installed_data(&destination, &[legacy, retained]).unwrap();

        let restored = Connection::open(destination.join(DATABASE_FILE)).unwrap();
        let marker: String = restored
            .query_row("SELECT value FROM migration_test", [], |row| row.get(0))
            .unwrap();
        assert_eq!(marker, "retained");
    }

    #[test]
    fn future_schema_is_rejected_before_publication() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("legacy");
        let destination = temp.path().join("install/data");
        let database = seed(&source, "future");
        Connection::open(&database)
            .unwrap()
            .pragma_update(None, "user_version", SUPPORTED_SCHEMA_VERSION + 1)
            .unwrap();
        let original = fs::read(&database).unwrap();

        let error =
            restore_installed_data(&destination, std::slice::from_ref(&source)).unwrap_err();
        assert_eq!(error.status, 409);
        assert!(source.join(DATABASE_FILE).is_file());
        assert_eq!(fs::read(&database).unwrap(), original);
        assert!(!destination.parent().unwrap().exists());
        assert!(!destination.exists());
    }

    #[test]
    fn never_overwrites_an_existing_program_ledger() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("legacy");
        let destination = temp.path().join("install/data");
        seed(&source, "legacy");
        seed(&destination, "installed");

        restore_installed_data(&destination, std::slice::from_ref(&source)).unwrap();

        let target = Connection::open(destination.join(DATABASE_FILE)).unwrap();
        let marker: String = target
            .query_row("SELECT value FROM migration_test", [], |row| row.get(0))
            .unwrap();
        assert_eq!(marker, "installed");
    }

    #[test]
    fn refuses_a_nonempty_destination_without_a_database() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("legacy");
        let destination = temp.path().join("install/data");
        seed(&source, "kept");
        fs::create_dir_all(&destination).unwrap();
        fs::write(destination.join("notes.txt"), "keep me").unwrap();

        assert!(restore_installed_data(&destination, std::slice::from_ref(&source)).is_err());
        assert_eq!(
            fs::read_to_string(destination.join("notes.txt")).unwrap(),
            "keep me"
        );
        assert!(source.join(DATABASE_FILE).is_file());
    }
}
