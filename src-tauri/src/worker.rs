use crate::{
    attachments, backup,
    paths::{DesktopError, Paths, Result},
    remote_backup::{self, RemoteSnapshot},
};
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{mpsc, Mutex},
    thread,
};
use tokio::sync::oneshot;
use workbench_core::Core;

type Reply = oneshot::Sender<Result<Value>>;
pub enum Job {
    Api {
        method: String,
        path: String,
        body: Option<Value>,
        reply: Reply,
    },
    Upload {
        kind: String,
        name: String,
        bytes: Vec<u8>,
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
pub struct Worker {
    sender: mpsc::SyncSender<Job>,
    handle: Mutex<Option<thread::JoinHandle<()>>>,
}
impl Worker {
    pub fn start(paths: Paths) -> Result<Self> {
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
                        Job::Api {
                            method,
                            path,
                            body,
                            reply,
                        } => {
                            let result = match core.as_mut() {
                                Some(core) => core
                                    .request(&method, &path, body)
                                    .map_err(DesktopError::from),
                                None => Err(DesktopError::new(503, "账本未就绪")),
                            };
                            let _ = reply.send(result);
                        }
                        Job::Upload {
                            kind,
                            name,
                            bytes,
                            reply,
                        } => {
                            let _ = reply.send(attachments::save_upload(
                                &paths.uploads,
                                &kind,
                                &name,
                                &bytes,
                            ));
                        }
                        Job::Backup { destination, reply } => {
                            let result = match core.as_ref() {
                                Some(core) => backup::create_backup(core, &paths, &destination),
                                None => Err(DesktopError::new(503, "账本未就绪")),
                            };
                            let _ = reply.send(result);
                        }
                        Job::RemoteSnapshot { reply } => {
                            let result = match core.as_ref() {
                                Some(core) => remote_backup::snapshot_on_worker(core, &paths),
                                None => Err(DesktopError::new(503, "账本未就绪")),
                            };
                            let _ = reply.send(result);
                        }
                        Job::Import { source, reply } => {
                            let _ = reply.send(backup::import_backup(&mut core, &paths, &source));
                        }
                        Job::Stop => break,
                    }
                }
                drop(core);
            })?;
        ready
            .recv()
            .map_err(|_| DesktopError::new(500, "数据库工作线程未能启动"))??;
        Ok(Self {
            sender,
            handle: Mutex::new(Some(handle)),
        })
    }
    pub async fn call(&self, make: impl FnOnce(Reply) -> Job) -> Result<Value> {
        let (reply, receive) = oneshot::channel();
        self.sender
            .try_send(make(reply))
            .map_err(|error| match error {
                mpsc::TrySendError::Full(_) => DesktopError::new(503, "本地任务较多，请稍后重试"),
                mpsc::TrySendError::Disconnected(_) => {
                    DesktopError::new(503, "本地业务服务已经关闭")
                }
            })?;
        receive
            .await
            .map_err(|_| DesktopError::new(503, "本地任务未完成"))?
    }
    pub async fn remote_snapshot(&self) -> Result<RemoteSnapshot> {
        let (reply, receive) = oneshot::channel();
        self.sender
            .try_send(Job::RemoteSnapshot { reply })
            .map_err(|error| match error {
                mpsc::TrySendError::Full(_) => DesktopError::new(503, "本地任务较多，请稍后重试"),
                mpsc::TrySendError::Disconnected(_) => {
                    DesktopError::new(503, "本地业务服务已经关闭")
                }
            })?;
        receive
            .await
            .map_err(|_| DesktopError::new(503, "远程备份快照未完成"))?
    }
    pub fn stop(&self) {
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
