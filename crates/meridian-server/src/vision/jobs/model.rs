use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{watch, Mutex, Semaphore};
use tokio_util::sync::CancellationToken;

use super::process::ServeProcess;

pub(super) const TRAIN_CONCURRENCY: usize = 1;

#[derive(Clone)]
pub(crate) struct Jobs {
    pub(super) inner: Arc<JobsInner>,
}

impl Default for Jobs {
    fn default() -> Self {
        Self {
            inner: Arc::new(JobsInner {
                active: StdMutex::new(HashMap::new()),
                train_permits: Arc::new(Semaphore::new(TRAIN_CONCURRENCY)),
                serve: Arc::new(Mutex::new(ServeSlot::default())),
                python_ocr: Arc::new(Mutex::new(ServeSlot::default())),
                burn_serve: Arc::new(Mutex::new(ServeSlot::default())),
                #[cfg(feature = "vision-onnx")]
                native: Default::default(),
                io_lock: Mutex::new(()),
                model_cache: StdMutex::new(HashMap::new()),
            }),
        }
    }
}

pub(super) struct JobsInner {
    pub(super) active: StdMutex<HashMap<JobKey, Arc<ActiveJob>>>,
    pub(super) train_permits: Arc<Semaphore>,
    pub(super) serve: Arc<Mutex<ServeSlot>>,
    pub(super) python_ocr: Arc<Mutex<ServeSlot>>,
    pub(super) burn_serve: Arc<Mutex<ServeSlot>>,
    #[cfg(feature = "vision-onnx")]
    pub(super) native: super::native::Pool,
    pub(super) io_lock: Mutex<()>,
    pub(super) model_cache: StdMutex<HashMap<JobKey, CachedModel>>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Trainer {
    #[default]
    Python,
    Burn,
}

impl Trainer {
    pub(super) fn filename(self) -> &'static str {
        match self {
            Self::Python => "best.pt",
            Self::Burn => "best.bpk",
        }
    }

    pub(super) fn serve(self, inner: &JobsInner, has_model: bool) -> &Arc<Mutex<ServeSlot>> {
        match self {
            // The line protocol is serial. A text-only call must not hold the
            // detector's worker while RapidOCR is running or being unloaded.
            Self::Python if !has_model => &inner.python_ocr,
            Self::Python => &inner.serve,
            Self::Burn => &inner.burn_serve,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct JobKey {
    pub(super) dir: PathBuf,
    pub(super) job_id: String,
}

pub(super) struct CachedModel {
    pub(super) project_id: String,
    pub(super) model_path: PathBuf,
    pub(super) classes: Vec<String>,
    pub(super) file_len: u64,
    pub(super) modified: Option<SystemTime>,
    pub(super) record_stamp: Option<(u64, SystemTime)>,
    pub(super) verified_at: Instant,
}

pub(super) struct ActiveJob {
    pub(super) token: CancellationToken,
    done: watch::Sender<bool>,
}

impl ActiveJob {
    pub(super) fn new(token: CancellationToken) -> Self {
        let (done, _) = watch::channel(false);
        Self { token, done }
    }

    pub(super) fn finish(&self) {
        self.done.send_replace(true);
    }

    pub(super) async fn wait_finished(&self, timeout: Duration) -> bool {
        let mut receiver = self.done.subscribe();
        if *receiver.borrow() {
            return true;
        }
        tokio::time::timeout(timeout, receiver.wait_for(|done| *done))
            .await
            .is_ok_and(|result| result.is_ok())
    }
}

pub(super) struct ServeSlot<C = ServeProcess> {
    pub(super) process: Option<C>,
    pub(super) last_used: std::time::Instant,
    pub(super) reaper_running: bool,
}

impl<C> Default for ServeSlot<C> {
    fn default() -> Self {
        Self {
            process: None,
            last_used: std::time::Instant::now(),
            reaper_running: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum JobStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl JobStatus {
    pub(super) fn is_active(self) -> bool {
        matches!(self, Self::Queued | Self::Running)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StoredJob {
    #[serde(default)]
    pub(super) backend: Trainer,
    pub(super) id: String,
    pub(super) project_id: String,
    pub(super) revision: u64,
    pub(super) status: JobStatus,
    pub(super) epoch: u32,
    pub(super) epochs: u32,
    pub(super) train_count: u32,
    pub(super) val_count: u32,
    pub(super) created_at: u64,
    pub(super) message: String,
    pub(super) metrics: BTreeMap<String, f64>,
    #[serde(default)]
    pub(super) classes: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct JobView {
    pub(super) backend: Trainer,
    pub(super) has_onnx: bool,
    pub(super) id: String,
    pub(super) project_id: String,
    pub(super) revision: u64,
    pub(super) status: JobStatus,
    pub(super) epoch: u32,
    pub(super) epochs: u32,
    pub(super) train_count: u32,
    pub(super) val_count: u32,
    pub(super) created_at: u64,
    pub(super) message: String,
    pub(super) metrics: BTreeMap<String, f64>,
    pub(super) has_model: bool,
}

impl StoredJob {
    pub(super) fn view(&self, dir: &std::path::Path) -> JobView {
        let succeeded = self.status == JobStatus::Succeeded;
        JobView {
            backend: self.backend,
            has_onnx: succeeded
                && self.backend == Trainer::Python
                && super::storage::has_onnx(dir, &self.id),
            id: self.id.clone(),
            project_id: self.project_id.clone(),
            revision: self.revision,
            status: self.status,
            epoch: self.epoch,
            epochs: self.epochs,
            train_count: self.train_count,
            val_count: self.val_count,
            created_at: self.created_at,
            message: self.message.clone(),
            metrics: self.metrics.clone(),
            has_model: succeeded && super::storage::model_file(dir, self).is_ok(),
        }
    }
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64
}

pub(super) fn active_job(inner: &JobsInner, key: &JobKey) -> Option<Arc<ActiveJob>> {
    inner
        .active
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(key)
        .cloned()
}

pub(super) fn remove_active(inner: &JobsInner, key: &JobKey, active: &Arc<ActiveJob>) {
    let mut active_jobs = inner
        .active
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if active_jobs
        .get(key)
        .is_some_and(|current| Arc::ptr_eq(current, active))
    {
        active_jobs.remove(key);
    }
}

pub(super) fn busy_dir(inner: &JobsInner, dir: &std::path::Path) -> bool {
    inner
        .active
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .keys()
        .any(|key| key.dir == dir)
}
