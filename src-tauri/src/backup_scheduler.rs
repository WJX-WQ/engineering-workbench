use crate::{
    automatic_backup::AutomaticBackups,
    paths::{DesktopError, Result},
    worker::{Job, Worker},
};
use std::{
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};

/// Lives with the desktop process; all SQLite access stays on its serialized worker.
pub struct AutomaticBackupScheduler {
    stop: mpsc::Sender<()>,
    handle: Mutex<Option<thread::JoinHandle<()>>>,
    backups: AutomaticBackups,
}
impl AutomaticBackupScheduler {
    pub fn start(worker: Arc<Worker>, backups: AutomaticBackups) -> Result<Self> {
        let (stop, receiver) = mpsc::channel();
        let automatic = backups.clone();
        let handle = thread::Builder::new()
            .name("workbench-automatic-backup".into())
            .spawn(move || loop {
                if automatic.is_shutdown() {
                    break;
                }
                match automatic.claim_due(chrono::Local::now().fixed_offset()) {
                    Ok(Some(run)) => {
                        let destination = run.destination().to_path_buf();
                        let result = tauri::async_runtime::block_on(
                            worker.call(|reply| Job::Backup { destination, reply }),
                        );
                        if let Err(error) = run.complete(result) {
                            eprintln!("自动备份未完成：{}", error.error);
                        }
                    }
                    Ok(None) => {}
                    Err(error) => eprintln!("自动备份调度失败：{}", error.error),
                }
                match receiver.recv_timeout(Duration::from_secs(60)) {
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    _ => break,
                }
            })
            .map_err(|error| DesktopError::new(500, format!("自动备份调度未能启动：{error}")))?;
        Ok(Self {
            stop,
            handle: Mutex::new(Some(handle)),
            backups,
        })
    }
    pub fn stop(&self) {
        self.backups.shutdown();
        let _ = self.stop.send(());
        if let Ok(mut handle) = self.handle.lock() {
            if let Some(handle) = handle.take() {
                let _ = handle.join();
            }
        }
    }
}
impl Drop for AutomaticBackupScheduler {
    fn drop(&mut self) {
        self.stop();
    }
}
