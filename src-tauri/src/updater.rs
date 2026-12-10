use crate::{paths::{DesktopError, Result}, trusted, worker::Job, AppState};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{io::Read, sync::{atomic::{AtomicBool, Ordering}, Mutex}, time::{Duration, Instant}};
use tauri::{Emitter, Manager, State, WebviewWindow};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};

const REPOSITORY: &str = "https://github.com/WJX-WQ/engineering-workbench";
const RELEASES_API: &str = "https://api.github.com/repos/WJX-WQ/engineering-workbench/releases?per_page=100";
const MAX_RELEASE_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseInfo {
    version: String,
    notes: String,
    published_at: Option<String>,
    can_install: bool,
    portable_available: bool,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    phase: String,
    downloaded: u64,
    total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    current_version: String,
    portable: bool,
    checked_at: Option<String>,
    release: Option<ReleaseInfo>,
    progress: Option<Progress>,
}
#[derive(Deserialize)]
struct Asset { name: String, browser_download_url: String }
#[derive(Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)] draft: bool,
    #[serde(default)] prerelease: bool,
    body: Option<String>,
    published_at: Option<String>,
    #[serde(default)] assets: Vec<Asset>,
}
#[derive(Clone)]
struct Candidate {
    info: ReleaseInfo,
    manifest: Option<tauri::Url>,
    installer: Option<tauri::Url>,
    portable: Option<tauri::Url>,
}
#[derive(Default)]
struct Stored {
    checked_at: Option<String>,
    candidate: Option<Candidate>,
    update: Option<Update>,
    progress: Option<Progress>,
}
#[derive(Default)]
pub struct UpdateState {
    inner: Mutex<Stored>,
    busy: AtomicBool,
    shutting_down: AtomicBool,
    stopped: AtomicBool,
    restart_required: AtomicBool,
}
pub(crate) struct Busy<'a>(&'a AtomicBool);
impl Drop for Busy<'_> { fn drop(&mut self) { self.0.store(false, Ordering::Release); } }
impl UpdateState {
    fn begin(&self) -> Result<Busy<'_>> {
        self.busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| DesktopError::new(409, "已有更新或文件导出操作正在进行，请稍后重试"))?;
        Ok(Busy(&self.busy))
    }
    pub(crate) fn reserve_export(&self) -> Result<Busy<'_>> {
        self.ensure_running()?;
        self.begin()
    }
    pub fn preparing_install(&self) -> bool {
        self.shutting_down.load(Ordering::Acquire) && !self.restart_required.load(Ordering::Acquire)
    }
    fn mark_services_stopped(&self) {
        self.stopped.store(true, Ordering::Release);
    }
    fn recover_before_shutdown(&self) {
        if self.stopped.load(Ordering::Acquire) {
            self.restart_required.store(true, Ordering::Release);
        } else {
            self.shutting_down.store(false, Ordering::Release);
        }
    }
    pub fn ensure_running(&self) -> Result<()> {
        if self.stopped.load(Ordering::Acquire) {
            Err(DesktopError::new(503, "本地业务服务已为更新关闭，请退出并重新打开程序"))
        } else if self.shutting_down.load(Ordering::Acquire) {
            Err(DesktopError::new(503, "程序正在准备更新，请等待安装完成后重新打开"))
        } else { Ok(()) }
    }
    fn info(&self, portable: bool) -> Result<UpdateInfo> {
        let stored = self.inner.lock().map_err(|_| DesktopError::new(503, "更新状态暂不可用，请重启程序"))?;
        Ok(UpdateInfo {
            current_version: env!("CARGO_PKG_VERSION").into(), portable,
            checked_at: stored.checked_at.clone(),
            release: stored.candidate.as_ref().map(|candidate| candidate.info.clone()),
            progress: stored.progress.clone(),
        })
    }
    fn emit(&self, app: &tauri::AppHandle, progress: Progress) {
        if let Ok(mut stored) = self.inner.lock() { stored.progress = Some(progress.clone()); }
        let _ = app.emit("workbench-update", progress);
    }
}
fn update_error(context: &str, error: impl std::fmt::Display) -> DesktopError {
    DesktopError::new(502, format!("{context}：{error}。请检查网络后重试，或前往 GitHub 版本页下载。"))
}
fn asset_url(release: &Release, version: &Version, name: &str) -> Option<tauri::Url> {
    let expected = format!("{REPOSITORY}/releases/download/v{version}/{name}");
    release.assets.iter().find(|asset| asset.name == name && asset.browser_download_url == expected)
        .and_then(|asset| tauri::Url::parse(&asset.browser_download_url).ok())
}
fn eligible_version(release: &Release, current: &Version) -> Option<Version> {
    if release.draft { return None; }
    let version = Version::parse(release.tag_name.strip_prefix('v')?).ok()?;
    if version <= *current || !version.build.is_empty() { return None; }
    if current.pre.is_empty() && (release.prerelease || !version.pre.is_empty()) { return None; }
    // A beta client follows beta and stable releases; alpha/nightly builds are not upgrades.
    if !version.pre.is_empty() && !(version.pre.as_str().starts_with("beta.") && !current.pre.is_empty()) { return None; }
    Some(version)
}
fn choose_release(releases: Vec<Release>, current: &Version) -> Option<Candidate> {
    releases.into_iter().filter_map(|release| eligible_version(&release, current).map(|version| (version, release)))
        .max_by(|(left, _), (right, _)| left.cmp(right))
        .map(|(version, release)| {
            let stem = format!("engineering-workbench-rust-{version}-windows-x64");
            let installer = asset_url(&release, &version, &format!("{stem}-setup.exe"));
            let signature = asset_url(&release, &version, &format!("{stem}-setup.exe.sig"));
            let manifest = asset_url(&release, &version, "latest.json");
            let portable = asset_url(&release, &version, &format!("{stem}-portable.zip"));
            Candidate { info: ReleaseInfo {
                version: version.to_string(), notes: release.body.unwrap_or_default().chars().take(12000).collect(),
                published_at: release.published_at,
                can_install: installer.is_some() && signature.is_some() && manifest.is_some(),
                portable_available: portable.is_some(),
            }, manifest, installer, portable }
        })
}
fn discover() -> Result<Option<Candidate>> {
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::limited(3))
        .user_agent(concat!("EngineeringWorkbench/", env!("CARGO_PKG_VERSION")))
        .build().map_err(|error| update_error("无法创建更新连接", error))?;
    let response = client.get(RELEASES_API).header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28").send()
        .map_err(|error| update_error("无法连接 GitHub", error))?;
    if response.status().as_u16() == 403 || response.status().as_u16() == 429 {
        return Err(DesktopError::new(429, "GitHub 请求次数已达上限，请稍后再检查，或前往版本页下载"));
    }
    let response = response.error_for_status().map_err(|error| update_error("GitHub 版本查询失败", error))?;
    let mut bytes = Vec::new();
    response.take(MAX_RELEASE_BYTES + 1).read_to_end(&mut bytes)
        .map_err(|error| update_error("版本信息下载未完成", error))?;
    if bytes.len() as u64 > MAX_RELEASE_BYTES { return Err(DesktopError::new(502, "GitHub 版本信息过大，请前往版本页下载")); }
    let releases: Vec<Release> = serde_json::from_slice(&bytes).map_err(|error| update_error("GitHub 返回了无效的版本信息", error))?;
    let current = Version::parse(env!("CARGO_PKG_VERSION")).map_err(|_| DesktopError::new(500, "当前程序版本无效"))?;
    Ok(choose_release(releases, &current))
}
fn download_verified(update: &Update, mut progress: impl FnMut(u64, Option<u64>)) -> Result<Vec<u8>> {
    const LIMIT: u64 = 256 * 1024 * 1024;
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(300))
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent(concat!("EngineeringWorkbench/", env!("CARGO_PKG_VERSION")))
        .build().map_err(|error| update_error("无法创建下载连接", error))?;
    let mut response = client.get(update.download_url.clone()).send()
        .and_then(reqwest::blocking::Response::error_for_status)
        .map_err(|error| update_error("安装包下载失败", error))?;
    let total = response.content_length();
    if total.is_some_and(|size| size > LIMIT) { return Err(DesktopError::new(502, "安装包超过 256 MB，已停止下载，请打开 GitHub 版本页确认")); }
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut last_event = Instant::now();
    loop {
        let count = response.read(&mut buffer).map_err(|error| update_error("安装包下载中断", error))?;
        if count == 0 { break; }
        if bytes.len() as u64 + count as u64 > LIMIT { return Err(DesktopError::new(502, "安装包超过 256 MB，已停止下载，请打开 GitHub 版本页确认")); }
        bytes.extend_from_slice(&buffer[..count]);
        if last_event.elapsed() >= Duration::from_millis(150) {
            progress(bytes.len() as u64, total); last_event = Instant::now();
        }
    }
    progress(bytes.len() as u64, total);
    update.verify(&bytes).map_err(|error| update_error("安装包签名校验失败，已停止更新", error))?;
    Ok(bytes)
}
#[tauri::command]
pub fn update_state(window: WebviewWindow, state: State<'_, AppState>) -> Result<UpdateInfo> {
    trusted(&window)?;
    state.updates.info(state.paths.portable)
}
#[tauri::command]
pub async fn check_for_update(window: WebviewWindow, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<UpdateInfo> {
    trusted(&window)?;
    state.updates.ensure_running()?;
    let _busy = state.updates.begin()?;
    let candidate = tauri::async_runtime::spawn_blocking(discover).await
        .map_err(|_| DesktopError::new(500, "更新检查任务未完成，请重试"))??;
    let mut update = None;
    if !state.paths.portable {
        if let Some(candidate) = candidate.as_ref().filter(|candidate| candidate.info.can_install) {
            let shutdown = app.clone();
            let updater = app.updater_builder().target("windows-x86_64")
                .endpoints(vec![candidate.manifest.clone().ok_or_else(|| DesktopError::new(502, "缺少更新清单"))?])
                .map_err(|error| update_error("更新地址无效", error))?
                .timeout(Duration::from_secs(120))
                .on_before_exit(move || {
                    let state = shutdown.state::<AppState>();
                    // Windows updater calls process::exit. Flush the scheduler, uploads and SQLite explicitly.
                    state.updates.mark_services_stopped();
                    state.backup_scheduler.stop();
                    state.worker.stop();
                }).build().map_err(|error| update_error("无法初始化更新校验", error))?;
            let checked = updater.check().await.map_err(|error| update_error("更新清单检查失败", error))?
                .ok_or_else(|| DesktopError::new(502, "版本清单与 GitHub 版本不一致，请稍后重试"))?;
            if checked.version != candidate.info.version || Some(&checked.download_url) != candidate.installer.as_ref() || checked.signature.trim().is_empty() {
                return Err(DesktopError::new(502, "更新清单与 GitHub 安装包不匹配，已停止更新"));
            }
            update = Some(checked);
        }
    }
    {
        let mut stored = state.updates.inner.lock().map_err(|_| DesktopError::new(503, "更新状态不可用"))?;
        stored.candidate = candidate;
        stored.update = update;
        stored.checked_at = Some(chrono::Local::now().to_rfc3339());
        stored.progress = None;
    }
    state.updates.info(state.paths.portable)
}
#[tauri::command]
pub async fn install_update(window: WebviewWindow, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<()> {
    trusted(&window)?;
    state.updates.ensure_running()?;
    if state.paths.portable { return Err(DesktopError::new(400, "便携版请下载 ZIP，退出程序后替换程序文件并保留 data 文件夹")); }
    // Test ledgers must never trigger an installer against an existing installation.
    if state.paths.data_override { return Err(DesktopError::new(409, "隔离测试模式不允许启动真实安装器")); }
    let _busy = state.updates.begin()?;
    let update = state.updates.inner.lock().map_err(|_| DesktopError::new(503, "更新状态不可用"))?
        .update.clone().ok_or_else(|| DesktopError::new(409, "请先检查更新并确认存在可安装版本"))?;
    let outcome: Result<()> = async {
        state.updates.emit(&app, Progress { phase: "downloading".into(), downloaded: 0, total: None, message: None });
        let download_app = app.clone();
        let download_update = update.clone();
        let bytes = tauri::async_runtime::spawn_blocking(move || download_verified(&download_update, |downloaded, total| {
            download_app.state::<AppState>().updates.emit(&download_app, Progress { phase: "downloading".into(), downloaded, total, message: None });
        })).await.map_err(|_| DesktopError::new(500, "更新下载任务未完成，请重试"))??;
        let downloaded = bytes.len() as u64;
        // No shutdown until the complete payload has passed the embedded public key check.
        state.updates.shutting_down.store(true, Ordering::Release);
        let _remote_pause = state.remote_backups.pause_for_update()
            .map_err(|_| DesktopError::new(409, "远程备份正在执行，请等待完成后再安装更新"))?;
        state.updates.emit(&app, Progress { phase: "backing-up".into(), downloaded, total: Some(downloaded), message: None });
        let destination = state.paths.data.with_file_name("update-backups");
        std::fs::create_dir_all(&destination)?;
        state.worker.call(|reply| Job::Backup { destination, reply }).await?;
        state.updates.emit(&app, Progress { phase: "installing".into(), downloaded, total: Some(downloaded), message: None });
        // Extracting and launching the installer performs blocking filesystem / shell work.
        tauri::async_runtime::spawn_blocking(move || update.install(bytes)).await
            .map_err(|_| DesktopError::new(500, "启动安装器任务未完成，请重启程序后重试"))?
            .map_err(|error| update_error("安装器启动失败，请重启程序后重试", error))?;
        Ok(())
    }.await;
    if let Err(error) = &outcome {
        state.updates.recover_before_shutdown();
        let stopped = state.updates.stopped.load(Ordering::Acquire);
        state.updates.emit(&app, Progress {
            phase: if stopped { "restart-required" } else { "error" }.into(), downloaded: 0, total: None,
            message: Some(if stopped { format!("{} 本地业务服务已关闭，请退出并重新打开程序。", error.error) } else { error.error.clone() }),
        });
    }
    outcome
}
#[tauri::command]
pub fn open_update_release(window: WebviewWindow, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<()> {
    trusted(&window)?;
    let stored = state.updates.inner.lock().map_err(|_| DesktopError::new(503, "更新状态不可用"))?;
    let url = stored.candidate.as_ref().map(|candidate| format!("{REPOSITORY}/releases/tag/v{}", candidate.info.version))
        .unwrap_or_else(|| format!("{REPOSITORY}/releases"));
    app.opener().open_url(url, None::<&str>).map_err(|error| update_error("无法打开 GitHub 版本页", error))
}
#[tauri::command]
pub fn open_portable_update(window: WebviewWindow, state: State<'_, AppState>, app: tauri::AppHandle) -> Result<()> {
    trusted(&window)?;
    let stored = state.updates.inner.lock().map_err(|_| DesktopError::new(503, "更新状态不可用"))?;
    let url = stored.candidate.as_ref().and_then(|candidate| candidate.portable.as_ref())
        .ok_or_else(|| DesktopError::new(409, "请先检查更新，确认存在便携版 ZIP"))?;
    app.opener().open_url(url.as_str(), None::<&str>).map_err(|error| update_error("无法打开便携版下载", error))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn release(version: &str) -> Release {
        Release { tag_name: format!("v{version}"), draft: false, prerelease: version.contains('-'), body: Some("release notes".into()), published_at: None, assets: vec![] }
    }
    #[test]
    fn beta_versions_are_semantic_and_stable_is_newer() {
        let current = Version::parse("2.0.0-beta.9").unwrap();
        let selected = choose_release(vec![release("2.0.0-beta.8"), release("2.0.0-beta.10"), release("2.0.0-beta.9")], &current).unwrap();
        assert_eq!(selected.info.version, "2.0.0-beta.10");
        assert_eq!(choose_release(vec![release("2.0.0-beta.10"), release("2.0.0")], &current).unwrap().info.version, "2.0.0");
        assert!(choose_release(vec![release("2.0.0-beta.9")], &current).is_none());
    }
    #[test]
    fn stable_clients_skip_prereleases_and_beta_skips_drafts_and_other_channels() {
        assert!(choose_release(vec![release("3.0.0-beta.1")], &Version::parse("2.0.0").unwrap()).is_none());
        let current = Version::parse("2.0.0-beta.9").unwrap();
        let mut draft = release("9.0.0"); draft.draft = true;
        assert!(choose_release(vec![draft, release("3.0.0-alpha.1"), release("3.0.0-nightly.1")], &current).is_none());
    }
    #[test]
    fn only_exact_repository_assets_can_be_installed_or_opened() {
        let mut valid = release("2.0.0-beta.10");
        let stem = "engineering-workbench-rust-2.0.0-beta.10-windows-x64";
        for name in [format!("{stem}-setup.exe"), format!("{stem}-setup.exe.sig"), format!("{stem}-portable.zip"), "latest.json".into()] {
            valid.assets.push(Asset { browser_download_url: format!("{REPOSITORY}/releases/download/v2.0.0-beta.10/{name}"), name });
        }
        let current = Version::parse("2.0.0-beta.9").unwrap();
        let candidate = choose_release(vec![valid], &current).unwrap();
        assert!(candidate.info.can_install && candidate.info.portable_available);
        let mut hostile = release("2.0.0-beta.10");
        hostile.assets.push(Asset { name: format!("{stem}-setup.exe"), browser_download_url: format!("https://example.org/{stem}-setup.exe") });
        assert!(!choose_release(vec![hostile], &current).unwrap().info.can_install);
    }
    #[test]
    fn latest_incomplete_release_is_visible_without_downgrading() {
        let current = Version::parse("2.0.0-beta.9").unwrap();
        let candidate = choose_release(vec![release("2.0.0-beta.10"), release("2.0.0-beta.11")], &current).unwrap();
        assert_eq!(candidate.info.version, "2.0.0-beta.11");
        assert!(!candidate.info.can_install);
    }
    #[test]
    fn launch_failure_keeps_services_blocked_but_window_closable() {
        let state = UpdateState::default();
        state.shutting_down.store(true, Ordering::Release);
        assert!(state.preparing_install());
        state.recover_before_shutdown();
        assert!(state.ensure_running().is_ok());
        state.shutting_down.store(true, Ordering::Release);
        state.mark_services_stopped();
        assert!(state.preparing_install());
        state.recover_before_shutdown();
        assert!(state.ensure_running().is_err());
        assert!(!state.preparing_install());
    }
    #[test]
    fn operation_lock_releases_and_shutdown_blocks_mutations() {
        let state = UpdateState::default();
        let busy = state.begin().unwrap();
        assert!(state.begin().is_err());
        assert!(state.reserve_export().is_err());
        drop(busy);
        let export = state.reserve_export().unwrap();
        assert!(state.begin().is_err());
        drop(export);
        assert!(state.begin().is_ok()); assert!(state.ensure_running().is_ok());
        state.shutting_down.store(true, Ordering::Release);
        assert!(state.ensure_running().is_err());
        assert!(state.reserve_export().is_err());
    }
}
