#[cfg(feature = "library")]
mod batch;
#[cfg(feature = "library")]
mod path;
#[cfg(feature = "library")]
mod runtime;
#[cfg(feature = "library")]
mod schedule;

use super::ActiveIndex;
use crate::service::AppService;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

pub(crate) struct Guard {
    cancel: CancellationToken,
    task: JoinHandle<()>,
    watching: Arc<AtomicBool>,
    error: Arc<Mutex<Option<String>>>,
}

impl Guard {
    pub(crate) fn watching(&self) -> bool {
        self.watching.load(Ordering::Acquire)
    }

    pub(crate) fn error(&self) -> Option<String> {
        self.error
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.task.abort();
        self.watching.store(false, Ordering::Release);
    }
}

pub(crate) fn start(service: &AppService, active: ActiveIndex) -> Result<Guard, String> {
    #[cfg(not(feature = "library"))]
    {
        let _ = (service, active);
        Err("当前构建未启用文件监听".into())
    }

    #[cfg(feature = "library")]
    {
        let data_dir = service.inner.config.data_dir.clone();
        path::validate_root_hint(&active.canonical, &data_dir)?;
        let watching = Arc::new(AtomicBool::new(false));
        let error = Arc::new(Mutex::new(None));
        let cancel = CancellationToken::new();
        let task = tokio::spawn(runtime::run(
            Arc::downgrade(&service.inner),
            service.inner.shutdown.clone(),
            active,
            data_dir,
            cancel.clone(),
            Arc::clone(&watching),
            Arc::clone(&error),
        ));
        Ok(Guard {
            cancel,
            task,
            watching,
            error,
        })
    }
}
