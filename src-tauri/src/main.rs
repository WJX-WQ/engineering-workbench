#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod attachments;
mod automatic_backup;
mod backup;
mod backup_scheduler;
#[cfg(test)]
mod backup_tests;
mod migration;
mod paths;
mod remote_backup;
mod statement_export;
mod updater;
mod worker;

use paths::{DesktopError, Paths, Result};
use serde_json::{json, Value};
use tauri::{
    ipc::{InvokeBody, Request},
    Manager, State, WebviewWindow,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use worker::{Job, Worker};

struct AppState {
    paths: Paths,
    worker: std::sync::Arc<Worker>,
    automatic_backups: automatic_backup::AutomaticBackups,
    backup_scheduler: backup_scheduler::AutomaticBackupScheduler,
    remote_backups: remote_backup::RemoteBackups,
    updates: updater::UpdateState,
}
fn trusted(window: &WebviewWindow) -> Result<()> {
    if window.label() != "main" {
        return Err(DesktopError::new(403, "该窗口不能使用本地业务功能"));
    }
    Ok(())
}
fn native_error(error: impl std::fmt::Display) -> DesktopError {
    DesktopError::new(500, format!("桌面操作失败：{error}"))
}

#[tauri::command]
async fn api_request(
    window: WebviewWindow,
    state: State<'_, AppState>,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Value> {
    trusted(&window)?;
    state.updates.ensure_running()?;
    if path.len() > 8192
        || body
            .as_ref()
            .map(|v| v.to_string().len() > 1024 * 1024)
            .unwrap_or(false)
    {
        return Err(DesktopError::new(413, "请求数据过大"));
    }
    // Native callers use paths without /api; tolerate the HTTP spelling too.
    // These routes must never enter the database worker with a network request.
    let remote_path = path.strip_prefix("/api").unwrap_or(&path);
    if remote_path == "/automatic-backup" || remote_path.starts_with("/automatic-backup/") {
        let automatic = state.automatic_backups.clone();
        let method = method.to_ascii_uppercase();
        let task = match (method.as_str(), remote_path) {
            ("GET", "/automatic-backup") => {
                tauri::async_runtime::spawn_blocking(move || automatic.state())
            }
            ("PUT", "/automatic-backup/config") => {
                let body = body.unwrap_or(Value::Null);
                tauri::async_runtime::spawn_blocking(move || automatic.save(body))
            }
            (_, "/automatic-backup" | "/automatic-backup/config") => {
                return Err(DesktopError::new(405, "不支持该自动备份请求方式"))
            }
            _ => return Err(DesktopError::new(404, "自动备份接口不存在")),
        };
        return task
            .await
            .map_err(|_| DesktopError::new(500, "自动备份操作未完成"))?;
    }
    if remote_path == "/remote-backup" || remote_path.starts_with("/remote-backup/") {
        let remote = state.remote_backups.clone();
        let method = method.to_ascii_uppercase();
        let blocking = match (method.as_str(), remote_path) {
            ("GET", "/remote-backup") => {
                tauri::async_runtime::spawn_blocking(move || remote.state())
            }
            ("PUT", "/remote-backup/config") => {
                let body = body.unwrap_or(Value::Null);
                tauri::async_runtime::spawn_blocking(move || remote.save(body))
            }
            ("POST", "/remote-backup/test") => {
                let body = body.unwrap_or(Value::Null);
                tauri::async_runtime::spawn_blocking(move || remote.test(body))
            }
            ("POST", "/remote-backup/run") => {
                if body.as_ref().is_some_and(|body| {
                    !body.is_object() || body.as_object().is_some_and(|v| !v.is_empty())
                }) {
                    return Err(DesktopError::new(400, "远程备份运行请求必须为空对象"));
                }
                // Acquire the shared busy flag before queueing a serialized snapshot.
                let operation = tauri::async_runtime::spawn_blocking(move || remote.begin_run())
                    .await
                    .map_err(|_| DesktopError::new(500, "远程备份初始化未完成"))??;
                let snapshot = if operation.needs_snapshot() {
                    state.worker.remote_snapshot().await
                } else {
                    Err(DesktopError::new(400, "请先配置远程备份"))
                };
                tauri::async_runtime::spawn_blocking(move || operation.complete(snapshot))
            }
            (
                _,
                "/remote-backup"
                | "/remote-backup/config"
                | "/remote-backup/test"
                | "/remote-backup/run",
            ) => {
                return Err(DesktopError::new(405, "不支持该远程备份请求方式"));
            }
            _ => return Err(DesktopError::new(404, "远程备份接口不存在")),
        };
        return blocking
            .await
            .map_err(|_| DesktopError::new(500, "远程备份后台任务未完成"))?;
    }
    state
        .worker
        .call(|reply| Job::Api {
            method,
            path,
            body,
            reply,
        })
        .await
}
#[tauri::command]
async fn upload_attachment(
    window: WebviewWindow,
    state: State<'_, AppState>,
    request: Request<'_>,
) -> Result<Value> {
    trusted(&window)?;
    state.updates.ensure_running()?;
    let kind = request
        .headers()
        .get("x-workbench-kind")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| DesktopError::new(400, "附件用途无效"))?
        .to_string();
    let name = request
        .headers()
        .get("x-workbench-name")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| DesktopError::new(400, "附件文件名无效"))?
        .to_string();
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) if bytes.len() <= attachments::MAX_UPLOAD_BYTES => bytes.clone(),
        InvokeBody::Raw(_) => return Err(DesktopError::new(413, "单个文件不能超过 10 MB")),
        _ => return Err(DesktopError::new(400, "附件必须通过二进制方式上传")),
    };
    state.worker.upload(kind, name, bytes).await
}
#[tauri::command]
fn desktop_info(
    window: WebviewWindow,
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Value> {
    trusted(&window)?;
    Ok(
        json!({"version":app.package_info().version.to_string(),"dataDirectory":state.paths.data.to_string_lossy(),"platform":"win32","runtime":"tauri","portable":state.paths.portable}),
    )
}
#[tauri::command]
fn open_data_directory(
    window: WebviewWindow,
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<()> {
    trusted(&window)?;
    app.opener()
        .open_path(state.paths.data.to_string_lossy(), None::<&str>)
        .map_err(native_error)
}
#[tauri::command]
fn open_attachment(
    window: WebviewWindow,
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    relative_url: String,
) -> Result<()> {
    trusted(&window)?;
    let path = attachments::attachment_path(&state.paths.uploads, &relative_url)?;
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(native_error)
}
#[tauri::command]
async fn create_backup(
    window: WebviewWindow,
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Value> {
    trusted(&window)?;
    state.updates.ensure_running()?;
    let selected = app
        .dialog()
        .file()
        .set_title("选择备份保存位置")
        .blocking_pick_folder();
    let Some(selected) = selected else {
        return Ok(json!({"cancelled":true}));
    };
    let destination = selected.into_path().map_err(native_error)?;
    state.updates.ensure_running()?;
    state
        .worker
        .call(|reply| Job::Backup { destination, reply })
        .await
}
#[tauri::command]
async fn export_supplier_statement(
    window: WebviewWindow,
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    supplier_id: i64,
    start_date: String,
    end_date: String,
    project_id: Option<i64>,
) -> Result<Value> {
    trusted(&window)?;
    state.updates.ensure_running()?;
    let mut path = format!(
        "/suppliers/{supplier_id}/statement?start_date={}&end_date={}",
        percent_encoding::utf8_percent_encode(&start_date, percent_encoding::NON_ALPHANUMERIC),
        percent_encoding::utf8_percent_encode(&end_date, percent_encoding::NON_ALPHANUMERIC)
    );
    if let Some(id) = project_id {
        path.push_str(&format!("&project_id={id}"));
    }
    let statement = state
        .worker
        .call(|reply| Job::Api {
            method: "GET".into(),
            path,
            body: None,
            reply,
        })
        .await?;
    // Use only validated dates returned by the core in the suggested file name.
    let filename = format!(
        "材料商对账单-{}-{}-{}.xlsx",
        supplier_id,
        statement["filters"]["start_date"].as_str().unwrap_or(""),
        statement["filters"]["end_date"].as_str().unwrap_or("")
    );
    let selected = app
        .dialog()
        .file()
        .set_title("导出材料商对账单")
        .add_filter("Excel 工作簿", &["xlsx"])
        .set_file_name(filename)
        .blocking_save_file();
    let Some(selected) = selected else {
        return Ok(json!({"cancelled":true}));
    };
    let destination = selected.into_path().map_err(native_error)?;
    if !destination
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("xlsx"))
    {
        return Err(DesktopError::new(400, "请使用 .xlsx 扩展名保存对账单"));
    }
    // A file chosen before an update must not start an export during shutdown.
    // Share the updater admission lock until the blocking writer has completed.
    let _export = state.updates.reserve_export()?;
    tauri::async_runtime::spawn_blocking(move || -> Result<Value> {
        use std::io::Write;
        let bytes = statement_export::workbook(&statement)?;
        let parent = destination.parent().ok_or_else(|| DesktopError::new(400, "导出目录无效"))?;
        let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(native_error)?;
        temporary.write_all(&bytes).map_err(native_error)?;
        temporary.as_file_mut().sync_all().map_err(native_error)?;
        temporary.persist(&destination).map_err(native_error)?;
        Ok(json!({"cancelled":false,"path":destination.to_string_lossy(),"rowCount":statement["rows"].as_array().map_or(0, Vec::len)}))
    }).await.map_err(|_| DesktopError::new(500, "对账单导出未完成"))?
}
#[tauri::command]
async fn import_backup(
    window: WebviewWindow,
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Value> {
    trusted(&window)?;
    state.updates.ensure_running()?;
    let selected = app
        .dialog()
        .file()
        .set_title("选择旧版“立即备份”生成的备份文件夹（仅导入空账本）")
        .blocking_pick_folder();
    let Some(selected) = selected else {
        return Ok(json!({"cancelled":true}));
    };
    let source = selected.into_path().map_err(native_error)?;
    state.updates.ensure_running()?;
    state
        .worker
        .call(|reply| Job::Import { source, reply })
        .await
}
#[tauri::command]
fn window_minimize(window: WebviewWindow) -> Result<()> {
    trusted(&window)?;
    window.minimize().map_err(native_error)
}
#[tauri::command]
fn window_toggle_maximize(window: WebviewWindow) -> Result<()> {
    trusted(&window)?;
    if window.is_maximized().map_err(native_error)? {
        window.unmaximize().map_err(native_error)
    } else {
        window.maximize().map_err(native_error)
    }
}
#[tauri::command]
fn window_close(window: WebviewWindow) -> Result<()> {
    trusted(&window)?;
    window.close().map_err(native_error)
}
#[tauri::command]
fn window_start_dragging(window: WebviewWindow) -> Result<()> {
    trusted(&window)?;
    window.start_dragging().map_err(native_error)
}

fn main() {
    let result = run();
    if let Err(error) = result {
        // A startup failure must remain visible even in a release without a console.
        #[cfg(windows)]
        show_startup_error(&error.to_string());
        eprintln!("{error}");
        std::process::exit(1);
    }
}
#[cfg(windows)]
fn show_startup_error(error: &str) {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            window: *mut std::ffi::c_void,
            text: *const u16,
            title: *const u16,
            flags: u32,
        ) -> i32;
    }
    let title: Vec<u16> = "工程工作台 Rust Beta"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let message: Vec<u16> = format!("程序启动失败：{error}\n\n正式版账本未被迁移或覆盖。")
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        MessageBoxW(std::ptr::null_mut(), message.as_ptr(), title.as_ptr(), 0x10);
    }
}
fn run() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let paths = Paths::resolve().map_err(|error| std::io::Error::other(error.error))?;
    // WebView2 cache stays separate from the business backup and portable data.
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &paths.cache);
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(
            |app, _arguments, _directory| {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            },
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol("workbench-upload", |context, request| {
            let response = if !matches!(request.method().as_str(), "GET" | "HEAD") {
                Err(DesktopError::new(405, "不支持该请求方式"))
            } else {
                let name = request.uri().path().strip_prefix('/').unwrap_or("");
                let state = context.app_handle().state::<AppState>();
                attachments::read_attachment(&state.paths.uploads, name)
            };
            match response {
                Ok((bytes, mime)) => tauri::http::Response::builder()
                    .status(200)
                    .header("Content-Type", mime)
                    .header("X-Content-Type-Options", "nosniff")
                    .header("Cache-Control", "private, max-age=31536000, immutable")
                    .header("Access-Control-Allow-Origin", "http://tauri.localhost")
                    .body(if request.method() == "HEAD" {
                        Vec::new()
                    } else {
                        bytes
                    })
                    .unwrap(),
                Err(error) => tauri::http::Response::builder()
                    .status(error.status)
                    .header("Content-Type", "text/plain; charset=utf-8")
                    .header("X-Content-Type-Options", "nosniff")
                    .body(error.error.into_bytes())
                    .unwrap(),
            }
        })
        .invoke_handler(tauri::generate_handler![
            api_request,
            upload_attachment,
            desktop_info,
            updater::update_state,
            updater::check_for_update,
            updater::install_update,
            updater::open_update_release,
            updater::open_portable_update,
            open_data_directory,
            open_attachment,
            create_backup,
            export_supplier_statement,
            import_backup,
            window_minimize,
            window_toggle_maximize,
            window_close,
            window_start_dragging
        ])
        .setup(move |app| {
            paths
                .initialize()
                .map_err(|error| std::io::Error::other(error.error))?;
            let worker = std::sync::Arc::new(Worker::start(paths.clone()).map_err(|error| std::io::Error::other(error.error))?);
            let automatic_backups = automatic_backup::AutomaticBackups::new(paths.data.clone());
            let backup_scheduler = backup_scheduler::AutomaticBackupScheduler::start(worker.clone(), automatic_backups.clone()).map_err(|error| std::io::Error::other(error.error))?;
            app.manage(AppState {
                paths: paths.clone(),
                worker,
                automatic_backups,
                backup_scheduler,
                remote_backups: remote_backup::RemoteBackups::new(paths.data.clone()),
                updates: updater::UpdateState::default(),
            });
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .ok_or("缺少主窗口配置")?
                .clone();
            let mut window = tauri::WebviewWindowBuilder::from_config(app, &config)?
                .data_directory(paths.cache.clone());
            // The installed WebView2 loader does not forward its environment
            // argument override here. Enable a local CDP listener explicitly
            // only for an isolated test ledger and an opt-in port.
            if std::env::var_os("WORKBENCH_DATA_DIR").is_some() {
                if let Ok(port) = std::env::var("WORKBENCH_TEST_CDP_PORT") {
                    let port: u16 = port.parse().map_err(|_| "隔离验收调试端口无效")?;
                    if port == 0 {
                        return Err("隔离验收调试端口不能为零".into());
                    }
                    window = window.additional_browser_args(&format!(
                        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required --remote-debugging-address=127.0.0.1 --remote-debugging-port={port}"
                    ));
                }
            }
            window
                .on_navigation(|url| {
                    url.port().is_none()
                        && url.username().is_empty()
                        && url.password().is_none()
                        && ((url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                            || (url.scheme() == "http"
                                && url.host_str() == Some("tauri.localhost")))
                })
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())?;
    app.run(|app, event| {
        if let tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::CloseRequested { api, .. }, .. } = &event {
            if let Some(state) = app.try_state::<AppState>() {
                if state.updates.preparing_install() { api.prevent_close(); }
            }
        }
        if let tauri::RunEvent::Exit = event {
            if let Some(state) = app.try_state::<AppState>() {
                state.backup_scheduler.stop();
                state.worker.stop();
            }
        }
    });
    Ok(())
}
