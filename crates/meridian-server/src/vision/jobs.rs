mod artifacts;
mod infer;
mod model;
#[cfg(feature = "vision-onnx")]
mod native;
mod process;
mod storage;
mod train;
mod validate;

#[cfg(test)]
mod tests;

use futures_util::FutureExt;
use meridian_core::CoreError;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::dto::{validation_groups, Project};
use model::{
    active_job, busy_dir, now_ms, remove_active, ActiveJob, JobKey, JobStatus, JobsInner,
    StoredJob, Trainer,
};

pub(super) use model::Jobs;

const CANCEL_WAIT: Duration = Duration::from_secs(30);
const MAX_ACTIVE_JOBS: usize = 6;

pub(super) fn python_configured() -> bool {
    process::python_configured()
}

pub(super) fn profile() -> &'static str {
    option_env!("MERIDIAN_VISION_PROFILE")
        .filter(|p| !p.is_empty())
        .unwrap_or("legacy")
}

pub(super) fn backends() -> Value {
    #[cfg(feature = "vision-onnx")]
    let (onnx, ocr) = (native::configured(), native::ocr_configured());
    #[cfg(not(feature = "vision-onnx"))]
    let (onnx, ocr) = (false, false);
    let burn = process::configured_burn().is_some();
    json!({
        "python": python_configured(),
        "onnx": onnx,
        "ocr": ocr,
        "burn": burn,
        "burnPretrained": burn && process::configured_weights(Trainer::Burn).is_some(),
        "profile": profile()
    })
}

impl Jobs {
    pub(super) fn forget_project(&self, project_id: &str) {
        self.inner
            .model_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, entry| entry.project_id != project_id);
    }

    pub(super) async fn start(
        &self,
        dir: &Path,
        project: &Project,
        body: Value,
        shutdown: CancellationToken,
    ) -> Result<Value, CoreError> {
        if shutdown.is_cancelled() {
            return Err(CoreError::conflict("服务正在关闭"));
        }
        storage::require_project_dir(dir)?;
        ensure_queue_capacity(&self.inner)?;
        let (revision, options) = validate::parse_train_body(body, project)?;
        let val_groups = validation_groups(project);
        let plan = validate::build_train_plan(project, val_groups)?;
        if plan.revision != revision {
            return Err(CoreError::conflict("项目版本已变更，请刷新后重试"));
        }
        match options.backend {
            Trainer::Burn if process::configured_burn().is_none() => {
                return Err(CoreError::ToolUnavailable(
                    "Burn 训练未配置，请检查独立训练组件".into(),
                ))
            }
            Trainer::Python if !python_configured() => {
                return Err(CoreError::ToolUnavailable(
                    "尚未配置有效的 MERIDIAN_VISION_PYTHON 绝对解释器路径".into(),
                ))
            }
            _ => {}
        }
        if options.base == "pretrained" && process::configured_weights(options.backend).is_none() {
            return Err(CoreError::ToolUnavailable(
                match options.backend {
                    Trainer::Python => {
                        "pretrained 基座需要有效的本机 MERIDIAN_VISION_WEIGHTS（.pt）路径"
                    }
                    Trainer::Burn => {
                        "pretrained 基座需要有效的本机 MERIDIAN_VISION_BURN_WEIGHTS（.bpk）路径"
                    }
                }
                .into(),
            ));
        }

        let job_id = Uuid::new_v4().simple().to_string();
        let record = StoredJob {
            backend: options.backend,
            id: job_id.clone(),
            project_id: plan.project_id.clone(),
            revision: plan.revision,
            status: JobStatus::Queued,
            epoch: 0,
            epochs: options.epochs,
            train_count: plan.train_count,
            val_count: plan.val_count,
            created_at: now_ms(),
            message: "正在准备训练快照".to_string(),
            metrics: Default::default(),
            classes: plan.classes.clone(),
        };
        let key = JobKey {
            dir: dir.to_path_buf(),
            job_id,
        };
        let active = Arc::new(ActiveJob::new(shutdown.child_token()));
        if active.token.is_cancelled() {
            return Err(CoreError::conflict("服务正在关闭"));
        }
        {
            let mut active_jobs = self
                .inner
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if active_jobs.len() >= MAX_ACTIVE_JOBS {
                return Err(queue_full_error());
            }
            if active_jobs.contains_key(&key) {
                return Err(CoreError::conflict("训练任务编号冲突"));
            }
            active_jobs.insert(key.clone(), active.clone());
        }
        let mut registration = RegistrationGuard {
            inner: self.inner.clone(),
            key: key.clone(),
            active: active.clone(),
            armed: true,
        };

        let prepare_dir = dir.to_path_buf();
        let prepare_plan = plan;
        let prepare_options = options.clone();
        let prepare_record = record.clone();
        let prepared = tokio::task::spawn_blocking(move || {
            storage::prepare_training_run(
                &prepare_dir,
                &prepare_plan,
                &prepare_options,
                prepare_record,
            )
        })
        .await
        .map_err(|error| blocking_error("训练快照任务异常中止", error))?;
        let record = match prepared {
            Ok(prepared) => prepared,
            Err(error) => return Err(error),
        };
        if shutdown.is_cancelled() {
            let cleanup_dir = dir.to_path_buf();
            let cleanup_id = record.id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                storage::remove_owned_run(&cleanup_dir, &cleanup_id)
            })
            .await;
            return Err(CoreError::conflict("服务正在关闭"));
        }

        let response = serde_json::to_value(record.view(dir))?;
        registration.armed = false;

        let inner = self.inner.clone();
        let train_key = key;
        let train_active = active;
        let train_record = record;
        let device = options.device;
        tokio::spawn(async move {
            let panic_inner = inner.clone();
            let panic_key = train_key.clone();
            let panic_active = train_active.clone();
            let panic_record = train_record.clone();
            let future = AssertUnwindSafe(train::run(
                inner,
                train_key,
                train_active,
                train_record,
                device,
            ));
            if future.catch_unwind().await.is_err() {
                train::mark_after_panic(&panic_inner, &panic_key, &panic_active, panic_record)
                    .await;
            }
        });
        Ok(response)
    }

    pub(super) async fn list(&self, dir: &Path) -> Result<Value, CoreError> {
        storage::require_project_dir(dir)?;
        let _guard = self.inner.io_lock.lock().await;
        let dir_owned = dir.to_path_buf();
        let inner = self.inner.clone();
        let views = tokio::task::spawn_blocking(move || {
            let mut records = storage::scan_jobs(&dir_owned)?;
            let active = inner
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let active_keys = active
                .keys()
                .filter(|key| key.dir == dir_owned)
                .map(|key| key.job_id.clone())
                .collect::<HashSet<_>>();
            drop(active);
            let mut views = Vec::with_capacity(records.len());
            for record in &mut records {
                let key = JobKey {
                    dir: dir_owned.clone(),
                    job_id: record.id.clone(),
                };
                if record.status.is_active() && !active_keys.contains(&key.job_id) {
                    record.status = JobStatus::Failed;
                    record.message = "服务重启，训练任务已中断，请重新开始".to_string();
                    storage::write_job(&dir_owned, record)?;
                    let _ = storage::cleanup_terminal_run(&dir_owned, &record.id, false);
                }
                views.push(record.view(&dir_owned));
            }
            Ok::<_, CoreError>(views)
        })
        .await
        .map_err(|error| blocking_error("读取训练历史任务异常中止", error))??;
        Ok(json!({"jobs": views}))
    }

    pub(super) async fn cancel(&self, dir: &Path, job_id: &str) -> Result<Value, CoreError> {
        storage::require_project_dir(dir)?;
        if !validate::is_server_id(job_id) {
            return Err(CoreError::bad_request("无效的训练任务编号"));
        }
        let key = JobKey {
            dir: dir.to_path_buf(),
            job_id: job_id.to_string(),
        };
        if let Some(active) = active_job(&self.inner, &key) {
            active.token.cancel();
            if !active.wait_finished(CANCEL_WAIT).await {
                return Err(CoreError::conflict(
                    "取消请求已发送，但训练进程未能在限定时间内退出",
                ));
            }
            return read_job_value(&self.inner, dir, job_id).await;
        }

        let _guard = self.inner.io_lock.lock().await;
        let dir_owned = dir.to_path_buf();
        let job_id_owned = job_id.to_string();
        tokio::task::spawn_blocking(move || {
            let mut record = storage::read_job(&dir_owned, &job_id_owned)?;
            if record.status.is_active() {
                record.status = JobStatus::Cancelled;
                record.message = "训练已取消".to_string();
                storage::write_job(&dir_owned, &record)?;
                let _ = storage::cleanup_terminal_run(&dir_owned, &record.id, false);
            }
            Ok::<_, CoreError>(record.view(&dir_owned))
        })
        .await
        .map_err(|error| blocking_error("取消训练任务异常中止", error))?
        .map(serde_json::to_value)?
        .map_err(CoreError::from)
    }

    pub(super) async fn busy(&self, dir: &Path) -> bool {
        busy_dir(&self.inner, dir)
    }

    pub(super) async fn model(
        &self,
        dir: &Path,
        job_id: &str,
        onnx: bool,
    ) -> Result<PathBuf, CoreError> {
        storage::require_project_dir(dir)?;
        if !validate::is_server_id(job_id) {
            return Err(CoreError::bad_request("无效的训练任务编号"));
        }
        let _guard = self.inner.io_lock.lock().await;
        let dir_owned = dir.to_path_buf();
        let job_id_owned = job_id.to_string();
        tokio::task::spawn_blocking(move || {
            let record = storage::read_job(&dir_owned, &job_id_owned)?;
            if record.status != JobStatus::Succeeded {
                return Err(CoreError::conflict("只能下载成功完成训练的模型"));
            }
            if onnx {
                if record.backend != Trainer::Python
                    || !storage::has_onnx(&dir_owned, &job_id_owned)
                {
                    return Err(CoreError::not_found("此模型没有 ONNX 导出文件"));
                }
                artifacts::verified_onnx(&dir_owned, &job_id_owned, &record.classes)
            } else {
                storage::model_file(&dir_owned, &record)
            }
        })
        .await
        .map_err(|error| blocking_error("读取模型文件异常中止", error))?
    }

    pub(super) async fn infer(
        &self,
        dir: &Path,
        project: &Project,
        body: Value,
        frame: Option<axum::body::Bytes>,
        shutdown: CancellationToken,
    ) -> Result<Value, CoreError> {
        infer::infer(&self.inner, dir, project, body, frame, shutdown).await
    }

    pub(super) async fn deployment(
        &self,
        dir: PathBuf,
        project_id: String,
        job_id: String,
    ) -> Result<std::fs::File, CoreError> {
        tokio::task::spawn_blocking(move || artifacts::deployment(&dir, &project_id, &job_id))
            .await
            .map_err(|error| blocking_error("生成部署包失败", error))?
    }

    pub(super) async fn runtime(&self, shutdown: CancellationToken) -> Result<Value, CoreError> {
        let mut info = process::runtime_probe(&shutdown).await?;
        info["backends"] = backends();
        Ok(info)
    }

    pub(super) async fn warmup(
        &self,
        dir: &Path,
        project: &Project,
        body: Value,
        shutdown: CancellationToken,
    ) -> Result<Value, CoreError> {
        infer::warmup(&self.inner, dir, project, body, shutdown).await
    }
}

async fn read_job_value(
    inner: &Arc<JobsInner>,
    dir: &Path,
    job_id: &str,
) -> Result<Value, CoreError> {
    let _guard = inner.io_lock.lock().await;
    let dir_owned = dir.to_path_buf();
    let job_id_owned = job_id.to_string();
    let view = tokio::task::spawn_blocking(move || {
        let record = storage::read_job(&dir_owned, &job_id_owned)?;
        Ok::<_, CoreError>(record.view(&dir_owned))
    })
    .await
    .map_err(|error| blocking_error("读取训练任务异常中止", error))??;
    Ok(serde_json::to_value(view)?)
}

fn blocking_error(context: &str, error: tokio::task::JoinError) -> CoreError {
    CoreError::Io(std::io::Error::other(format!("{context}：{error}")))
}

fn ensure_queue_capacity(inner: &JobsInner) -> Result<(), CoreError> {
    let count = inner
        .active
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .len();
    if count >= MAX_ACTIVE_JOBS {
        Err(queue_full_error())
    } else {
        Ok(())
    }
}

fn queue_full_error() -> CoreError {
    CoreError::conflict(format!(
        "训练队列已满（最多保留 {MAX_ACTIVE_JOBS} 个排队或运行中的任务），请等待现有任务结束后再试"
    ))
}

struct RegistrationGuard {
    inner: Arc<JobsInner>,
    key: JobKey,
    active: Arc<ActiveJob>,
    armed: bool,
}

impl Drop for RegistrationGuard {
    fn drop(&mut self) {
        if self.armed {
            remove_active(&self.inner, &self.key, &self.active);
            self.active.finish();
        }
    }
}
