use crate::{
    attachments, backup,
    paths::{DesktopError, Paths, Result},
    remote_backup::{self, RemoteSnapshot},
};
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    thread,
};
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};
use workbench_core::Core;

type Reply = oneshot::Sender<Result<Value>>;
const MAX_PENDING_UPLOADS: usize = 4;

// File publication, snapshots, and directory swaps share this lock. Ordinary
// SQLite requests do not wait for upload validation, writing, or sync_all.
fn with_upload_directory<T>(access: &Mutex<()>, operation: impl FnOnce() -> Result<T>) -> Result<T> {
    let _guard = access
        .lock()
        .map_err(|_| DesktopError::new(503, "附件目录未就绪"))?;
    operation()
}

pub enum Job {
    Api {
        method: String,
        path: String,
        body: Option<Value>,
        reply: Reply,
    },
    Backup {
        destination: PathBuf,
        reply: Reply,
    },
    RemoteSnapshot {
        reply: oneshot::Sender<Result<RemoteSnapshot>>,
    },
    Import {
        source: PathBuf,
        reply: Reply,
    },
    Stop,
}

enum UploadJob {
    Save {
        kind: String,
        name: String,
        bytes: Vec<u8>,
        reply: Reply,
        _permit: OwnedSemaphorePermit,
    },
    Stop,
}
struct UploadWorker {
    sender: mpsc::SyncSender<UploadJob>,
    slots: Arc<Semaphore>,
    handle: Mutex<Option<thread::JoinHandle<()>>>,
}
impl UploadWorker {
    fn start(directory: PathBuf, access: Arc<Mutex<()>>) -> Result<Self> {
        let (sender, receiver) = mpsc::sync_channel(MAX_PENDING_UPLOADS);
        let handle = thread::Builder::new()
            .name("workbench-uploads".into())
            .spawn(move || {
                while let Ok(job) = receiver.recv() {
                    match job {
                        UploadJob::Save { kind, name, bytes, reply, _permit } => {
                            let result = with_upload_directory(&access, || {
                                attachments::save_upload(&directory, &kind, &name, &bytes)
                            });
                            let _ = reply.send(result);
                        }
                        UploadJob::Stop => break,
                    }
                }
            })?;
        Ok(Self {
            sender,
            slots: Arc::new(Semaphore::new(MAX_PENDING_UPLOADS)),
            handle: Mutex::new(Some(handle)),
        })
    }
    async fn save(&self, kind: String, name: String, bytes: Vec<u8>) -> Result<Value> {
        if bytes.len() > attachments::MAX_UPLOAD_BYTES {
            return Err(DesktopError::new(413, "单个文件不能超过 10 MB"));
        }
        // Reserve capacity before copying the borrowed IPC body. Both queued and
        // running uploads count towards the four-body memory bound.
        let permit = self.slots.clone().try_acquire_owned().map_err(|error| {
            match error {
                tokio::sync::TryAcquireError::Closed => DesktopError::new(503, "附件服务已经关闭"),
                tokio::sync::TryAcquireError::NoPermits => DesktopError::new(503, "上传任务较多，请稍后重试"),
            }
        })?;
        let (reply, receive) = oneshot::channel();
        self.sender
            .try_send(UploadJob::Save {
                kind,
                name,
                bytes,
                reply,
                _permit: permit,
            })
            .map_err(|_| DesktopError::new(503, "附件服务暂不可用，请稍后重试"))?;
        receive.await.map_err(|_| DesktopError::new(503, "附件上传未完成"))?
    }
    fn stop(&self) {
        if let Ok(mut handle) = self.handle.lock() {
            if let Some(handle) = handle.take() {
                self.slots.close();
                let _ = self.sender.send(UploadJob::Stop);
                let _ = handle.join();
            }
        }
    }
}
impl Drop for UploadWorker {
    fn drop(&mut self) {
        self.stop();
    }
}

pub struct Worker {
    sender: mpsc::SyncSender<Job>,
    handle: Mutex<Option<thread::JoinHandle<()>>>,
    uploads: UploadWorker,
}
impl Worker {
    pub fn start(paths: Paths) -> Result<Self> {
        Self::start_with_upload_directory(paths, Arc::new(Mutex::new(())))
    }
    fn start_with_upload_directory(paths: Paths, access: Arc<Mutex<()>>) -> Result<Self> {
        let uploads = UploadWorker::start(paths.uploads.clone(), access.clone())?;
        let (sender, receiver) = mpsc::sync_channel::<Job>(64);
        let (initialized, ready) = mpsc::sync_channel(1);
        let handle = thread::Builder::new()
            .name("workbench-database".into())
            .spawn(move || {
                let mut core = match Core::open(
                    paths.data.join("workbench.sqlite"),
                    &paths.uploads,
                    std::env::var("WORKBENCH_TODAY").ok(),
                ) {
                    Ok(core) => Some(core),
                    Err(error) => {
                        let _ = initialized.send(Err(DesktopError::from(error)));
                        return;
                    }
                };
                let _ = initialized.send(Ok(()));
                while let Ok(job) = receiver.recv() {
                    match job {
                        Job::Api { method, path, body, reply } => {
                            let result = match core.as_mut() {
                                Some(core) => core.request(&method, &path, body).map_err(DesktopError::from),
                                None => Err(DesktopError::new(503, "账本未就绪")),
                            };
                            let _ = reply.send(result);
                        }
                        Job::Backup { destination, reply } => {
                            let result = with_upload_directory(&access, || match core.as_ref() {
                                Some(core) => backup::create_backup(core, &paths, &destination),
                                None => Err(DesktopError::new(503, "账本未就绪")),
                            });
                            let _ = reply.send(result);
                        }
                        Job::RemoteSnapshot { reply } => {
                            let result = with_upload_directory(&access, || match core.as_ref() {
                                Some(core) => remote_backup::snapshot_on_worker(core, &paths),
                                None => Err(DesktopError::new(503, "账本未就绪")),
                            });
                            let _ = reply.send(result);
                        }
                        Job::Import { source, reply } => {
                            let result = with_upload_directory(&access, || {
                                backup::import_backup(&mut core, &paths, &source)
                            });
                            let _ = reply.send(result);
                        }
                        Job::Stop => break,
                    }
                }
                drop(core);
            })?;
        ready.recv().map_err(|_| DesktopError::new(500, "数据库工作线程未能启动"))??;
        Ok(Self {
            sender,
            handle: Mutex::new(Some(handle)),
            uploads,
        })
    }
    pub async fn upload(&self, kind: String, name: String, bytes: Vec<u8>) -> Result<Value> {
        self.uploads.save(kind, name, bytes).await
    }
    pub async fn call(&self, make: impl FnOnce(Reply) -> Job) -> Result<Value> {
        let (reply, receive) = oneshot::channel();
        self.sender.try_send(make(reply)).map_err(|error| match error {
            mpsc::TrySendError::Full(_) => DesktopError::new(503, "本地任务较多，请稍后重试"),
            mpsc::TrySendError::Disconnected(_) => DesktopError::new(503, "本地业务服务已经关闭"),
        })?;
        receive.await.map_err(|_| DesktopError::new(503, "本地任务未完成"))?
    }
    pub async fn remote_snapshot(&self) -> Result<RemoteSnapshot> {
        let (reply, receive) = oneshot::channel();
        self.sender.try_send(Job::RemoteSnapshot { reply }).map_err(|error| match error {
            mpsc::TrySendError::Full(_) => DesktopError::new(503, "本地任务较多，请稍后重试"),
            mpsc::TrySendError::Disconnected(_) => DesktopError::new(503, "本地业务服务已经关闭"),
        })?;
        receive.await.map_err(|_| DesktopError::new(503, "远程备份快照未完成"))?
    }
    pub fn stop(&self) {
        // Finish accepted file writes before closing the serialized ledger worker.
        self.uploads.stop();
        if let Ok(mut handle) = self.handle.lock() {
            if let Some(handle) = handle.take() {
                let _ = self.sender.send(Job::Stop);
                let _ = handle.join();
            }
        }
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.stop();
    }
}
