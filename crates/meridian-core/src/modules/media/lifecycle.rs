//! Exclusive ownership of recovery and scheduling, including desktop handoff.
use crate::{AppService, CoreError};
use std::{fs::File, sync::atomic::Ordering};
use tokio::task::JoinHandle;

pub(crate) struct Workers {
    lease: File,
    tasks: Vec<JoinHandle<()>>,
}

impl AppService {
    pub(crate) fn ensure_running(&self) -> Result<(), CoreError> {
        if self.inner.shutdown.is_cancelled() {
            Err(CoreError::conflict("工作区已切换，请刷新页面"))
        } else {
            Ok(())
        }
    }

    fn launch_workers(&self, lease: File) -> Workers {
        let tasks = vec![
            tokio::spawn(self.clone().upload_cleanup_loop()),
            #[cfg(feature = "books")]
            tokio::spawn(self.clone().follow_books_loop()),
            #[cfg(feature = "downloads")]
            tokio::spawn(self.clone().parse_scheduler_loop()),
            #[cfg(feature = "downloads")]
            tokio::spawn(self.clone().download_scheduler_loop()),
            #[cfg(feature = "library")]
            tokio::spawn(self.clone().media_watch_loop()),
        ];
        self.publish("refresh");
        Workers { lease, tasks }
    }

    pub async fn start_background(&self) -> Result<(), CoreError> {
        let mut owner = self.inner.workers.lock().await;
        self.ensure_running()?;
        if owner.is_some() {
            return Ok(());
        }
        let lease = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.inner.config.data_dir.join("scheduler.lock"))?;
        lease.try_lock().map_err(|e| match e {
            std::fs::TryLockError::WouldBlock => {
                CoreError::conflict("该数据目录已有运行中的 Meridian 服务")
            }
            std::fs::TryLockError::Error(err) => CoreError::Io(err),
        })?;
        self.repair_file_operations().await?;
        #[cfg(feature = "downloads")]
        self.recover_interrupted().await?;
        *owner = Some(self.launch_workers(lease));
        Ok(())
    }

    /// The caller prepares the replacement listener first. Do not run restart
    /// recovery against a live database, even when saving the new root fails.
    pub async fn handoff_idle(
        &self,
        next: &Self,
        persist: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        if !std::sync::Arc::ptr_eq(&self.inner, &next.inner)
            && self.inner.config.data_dir == next.inner.config.data_dir
        {
            #[cfg(feature = "downloads")]
            let _parse = self.inner.enqueue_lock.lock().await;
            #[cfg(feature = "downloads")]
            let _download = self.inner.start_lock.lock().await;
            let _settings = self.inner.settings_lock.lock().await;
            let _files = self.inner.file_mutations.lock().await;
            let mut old = self.inner.workers.lock().await;
            let mut new = next.inner.workers.lock().await;
            if old.is_none() || new.is_some() || next.inner.shutdown.is_cancelled() {
                return Err("无法移交后台任务".into());
            }
            #[cfg(feature = "downloads")]
            let control = self.inner.download_control.lock().await;
            #[cfg(feature = "downloads")]
            let busy:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM download_jobs WHERE (transfer_root IS NULL OR transfer_root=(SELECT id FROM active_root)) AND status NOT IN ('paused','interrupted','restart_required'))
                OR EXISTS(SELECT 1 FROM parse_items WHERE archived_at IS NULL AND status IN ('queued','parsing','retry_wait'))")
                .fetch_one(&self.inner.pool).await.map_err(|e|e.to_string())?;
            #[cfg(feature = "downloads")]
            if busy {
                return Err("请先等待解析和下载完成，或取消任务后再切换共享目录".into());
            }
            // The candidate was prepared before taking the old settings lock.
            // Never hand off an authorization snapshot that predates a revocation.
            let current = crate::modules::files::access::load_remote_roots(
                &next.inner.pool,
                &next.inner.config.data_dir,
                &next.inner.root,
            )
            .await
            .map_err(|e| e.to_string())?;
            *next
                .inner
                .remote_roots
                .write()
                .unwrap_or_else(|e| e.into_inner()) = current;
            #[cfg(feature = "clipboard")]
            {
                *next.inner.clipboard_config.write().await = None;
            }
            *next
                .inner
                .parse_settings
                .write()
                .unwrap_or_else(|e| e.into_inner()) = self.parser_options();
            next.inner.library_dirty.store(true, Ordering::Release);
            next.repair_file_operations()
                .await
                .map_err(|e| e.to_string())?;
            #[cfg(feature = "downloads")]
            {
                next.inner.queue_seq.fetch_max(
                    self.inner.queue_seq.load(Ordering::SeqCst),
                    Ordering::SeqCst,
                );
                next.inner.download_queue_seq.fetch_max(
                    self.inner.download_queue_seq.load(Ordering::SeqCst),
                    Ordering::SeqCst,
                );
                next.recover_transfers().await.map_err(|e| e.to_string())?;
            }
            persist()?;
            self.inner.shutdown.cancel();
            #[cfg(feature = "downloads")]
            drop(control);
            #[cfg(feature = "library")]
            self.drain_library_scan().await;
            let workers = old.take().expect("checked while locked");
            for task in workers.tasks {
                let _ = task.await;
            }
            *new = Some(next.launch_workers(workers.lease));
            Ok(())
        } else {
            Err("工作区必须使用同一个数据目录和不同服务实例".into())
        }
    }

    pub async fn shutdown(&self) {
        let mut owner = self.inner.workers.lock().await;
        self.inner.shutdown.cancel();
        #[cfg(feature = "library")]
        self.drain_library_scan().await;
        #[cfg(feature = "downloads")]
        for token in self.inner.parse_cancels.lock().await.values() {
            token.cancel();
        }
        #[cfg(feature = "downloads")]
        for token in self.inner.download_cancels.lock().await.values() {
            token.cancel();
        }
        if let Some(workers) = owner.take() {
            for task in workers.tasks {
                let _ = task.await;
            }
        }
    }
}
