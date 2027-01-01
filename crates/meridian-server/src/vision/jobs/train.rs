use meridian_core::CoreError;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

use super::model::{remove_active, ActiveJob, JobKey, JobStatus, JobsInner, StoredJob};
use super::process::{self, ExitWait, WorkerMode};
use super::storage;
use super::validate::{self, sanitize_message};

const TRAIN_HARD_TIMEOUT: Duration = Duration::from_secs(12 * 60 * 60);
const TRAIN_STALL_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);
const PROCESS_EXIT_GRACE: Duration = Duration::from_secs(90);
const FAILED_EXIT_GRACE: Duration = Duration::from_secs(3);

struct DoneEvent {
    epoch: u32,
    metrics: BTreeMap<String, f64>,
    message: String,
}

enum TrainEvent {
    Progress {
        epoch: u32,
        metrics: BTreeMap<String, f64>,
        message: String,
    },
    Done(DoneEvent),
}

pub(super) async fn run(
    inner: Arc<JobsInner>,
    key: JobKey,
    active: Arc<ActiveJob>,
    record: StoredJob,
    device: String,
) {
    let terminal = run_inner(&inner, &key, &active, record, &device).await;
    finalize(&inner, &key, &active, terminal).await;
}

async fn run_inner(
    inner: &Arc<JobsInner>,
    key: &JobKey,
    active: &Arc<ActiveJob>,
    mut record: StoredJob,
    device: &str,
) -> StoredJob {
    if active.token.is_cancelled() {
        return cancelled(record);
    }

    let permit = tokio::select! {
        _ = active.token.cancelled() => return cancelled(record),
        permit = inner.train_permits.clone().acquire_owned() => match permit {
            Ok(permit) => permit,
            Err(_) => return failed(record, "训练队列已关闭"),
        },
    };
    if active.token.is_cancelled() {
        drop(permit);
        return cancelled(record);
    }

    record.status = JobStatus::Running;
    record.message = "正在启动训练进程".to_string();
    if let Err(error) = save_job_in(inner, Path::new(&key.dir), &record).await {
        drop(permit);
        return failed(record, format!("无法保存训练状态：{error}"));
    }

    let run_dir = match storage::run_dir(Path::new(&key.dir), &record.id) {
        Ok(path) => path,
        Err(error) => {
            drop(permit);
            return failed(record, error.to_string());
        }
    };
    let spawned = process::spawn_worker(
        WorkerMode::Train(record.backend),
        Some(&run_dir),
        false,
        Some(device),
    )
    .await;
    let process::WorkerSpawn {
        mut process,
        mut stdout,
        ..
    } = match spawned {
        Ok(spawned) => spawned,
        Err(error) => {
            drop(permit);
            return failed(record, error.to_string());
        }
    };

    let hard_deadline = Instant::now() + TRAIN_HARD_TIMEOUT;
    let mut stall_deadline = Instant::now() + TRAIN_STALL_TIMEOUT;
    let mut done_event: Option<DoneEvent> = None;

    loop {
        if active.token.is_cancelled() {
            process.stop().await;
            drop(permit);
            return cancelled(record);
        }
        let now = Instant::now();
        if now >= hard_deadline {
            process.stop().await;
            drop(permit);
            return failed(record, "训练超过最长执行时间，已终止");
        }
        if now >= stall_deadline {
            process.stop().await;
            drop(permit);
            return failed(record, "训练长时间没有进度输出，已终止");
        }
        let wait = hard_deadline
            .min(stall_deadline)
            .saturating_duration_since(now);
        let line = tokio::select! {
            _ = active.token.cancelled() => {
                process.stop().await;
                drop(permit);
                return cancelled(record);
            }
            result = tokio::time::timeout(
                wait,
                process::read_bounded_line(&mut stdout, process::MAX_STDOUT_LINE_BYTES),
            ) => result,
        };
        let line = match line {
            Err(_) => {
                process.stop().await;
                drop(permit);
                let message = if Instant::now() >= hard_deadline {
                    "训练超过最长执行时间，已终止"
                } else {
                    "训练长时间没有进度输出，已终止"
                };
                return failed(record, message);
            }
            Ok(Err(_)) => {
                process.stop().await;
                drop(permit);
                return failed(record, "训练进程输出异常：单行超过限制或读取失败");
            }
            Ok(Ok(None)) => break,
            Ok(Ok(Some(line))) => line,
        };
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let value = match process::parse_json_line(&line) {
            Ok(value) => value,
            Err(_) => {
                process.stop().await;
                drop(permit);
                return failed(record, "训练进程输出了非 JSON 协议内容");
            }
        };
        if let Some(error) = process::worker_error(&value) {
            process.stop().await;
            drop(permit);
            return failed(record, error);
        }
        let event = match parse_train_event(value, record.epochs) {
            Ok(event) => event,
            Err(message) => {
                process.stop().await;
                drop(permit);
                return failed(record, format!("训练进程协议错误：{message}"));
            }
        };
        match event {
            TrainEvent::Progress {
                epoch,
                metrics,
                message,
            } => {
                record.status = JobStatus::Running;
                record.epoch = epoch;
                merge_metrics(&mut record.metrics, metrics);
                record.message = if message.is_empty() {
                    format!("正在训练：第 {epoch} / {} 轮", record.epochs)
                } else {
                    message
                };
                stall_deadline = Instant::now() + TRAIN_STALL_TIMEOUT;
                if let Err(error) = save_job_in(inner, Path::new(&key.dir), &record).await {
                    process.stop().await;
                    drop(permit);
                    return failed(record, format!("无法保存训练进度：{error}"));
                }
            }
            TrainEvent::Done(done) => {
                done_event = Some(done);
                break;
            }
        }
    }

    let Some(done) = done_event else {
        let wait = process
            .wait_exit_or_cancel(FAILED_EXIT_GRACE, &active.token)
            .await;
        if matches!(&wait, Ok(ExitWait::Cancelled)) {
            process.stop().await;
            drop(permit);
            return cancelled(record);
        }
        let status = match wait {
            Ok(ExitWait::Exited(status)) => Some(status),
            _ => None,
        };
        process.stop().await;
        drop(permit);
        let message = match status.and_then(|status| status.code()) {
            Some(code) => format!("训练进程异常结束，未返回完成事件（退出码 {code}）"),
            None => "训练进程异常结束，未返回完成事件".to_string(),
        };
        return failed(record, message);
    };

    let DoneEvent {
        epoch,
        metrics,
        message: done_message,
    } = done;
    record.status = JobStatus::Running;
    record.epoch = epoch;
    merge_metrics(&mut record.metrics, metrics);
    record.message = "训练进程已完成，正在收尾并等待资源释放".to_string();
    if let Err(error) = save_job_in(inner, Path::new(&key.dir), &record).await {
        process.stop().await;
        drop(permit);
        return failed(record, format!("无法保存训练收尾状态：{error}"));
    }

    let exit_wait = process
        .wait_exit_or_cancel(PROCESS_EXIT_GRACE, &active.token)
        .await;
    let exit_status = match exit_wait {
        Ok(ExitWait::Exited(status)) => status,
        Ok(ExitWait::Cancelled) => {
            process.stop().await;
            drop(permit);
            return cancelled(record);
        }
        Ok(ExitWait::TimedOut) => {
            process.stop().await;
            drop(permit);
            return failed(
                record,
                format!(
                    "训练进程在完成后 {} 秒内仍未退出，已终止",
                    PROCESS_EXIT_GRACE.as_secs()
                ),
            );
        }
        Err(error) => {
            process.stop().await;
            drop(permit);
            return failed(record, format!("无法确认训练进程退出状态：{error}"));
        }
    };
    process.stop().await;
    drop(permit);
    if active.token.is_cancelled() {
        return cancelled(record);
    }
    if !exit_status.success() {
        let message = match exit_status.code() {
            Some(code) => format!("训练进程失败退出（退出码 {code}）"),
            None => "训练进程被异常终止".to_string(),
        };
        return failed(record, message);
    }
    match storage::model_file(Path::new(&key.dir), &record) {
        Ok(_) => {}
        Err(error) => {
            return failed(record, format!("训练完成但模型文件无效：{error}"));
        }
    }

    record.status = JobStatus::Succeeded;
    record.message = if done_message.is_empty() {
        "训练完成".to_string()
    } else {
        done_message
    };
    record
}

fn parse_train_event(value: Value, epochs: u32) -> Result<TrainEvent, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "事件必须是对象".to_string())?;
    let event = object
        .get("event")
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少 event 字段".to_string())?;
    let epoch = object
        .get("epoch")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .filter(|epoch| (1..=epochs).contains(epoch))
        .ok_or_else(|| "epoch 超出请求范围".to_string())?;
    let metrics = validate::sanitize_metrics(object.get("metrics"))?;
    let message = match object.get("message") {
        Some(Value::String(message)) => sanitize_message(message),
        Some(Value::Null) | None => String::new(),
        Some(_) => return Err("message 必须是字符串".to_string()),
    };
    match event {
        "progress" => Ok(TrainEvent::Progress {
            epoch,
            metrics,
            message,
        }),
        "done" => Ok(TrainEvent::Done(DoneEvent {
            epoch,
            metrics,
            message,
        })),
        _ => Err("未知 event 类型".to_string()),
    }
}

fn merge_metrics(target: &mut BTreeMap<String, f64>, source: BTreeMap<String, f64>) {
    target.extend(source);
}

fn cancelled(mut record: StoredJob) -> StoredJob {
    record.status = JobStatus::Cancelled;
    record.message = "训练已取消".to_string();
    record
}

fn failed(mut record: StoredJob, message: impl Into<String>) -> StoredJob {
    let message = sanitize_message(&message.into());
    record.status = JobStatus::Failed;
    record.message = if message.is_empty() {
        "训练失败".to_string()
    } else {
        message
    };
    record
}

async fn save_job_in(inner: &JobsInner, dir: &Path, record: &StoredJob) -> Result<(), CoreError> {
    let _guard = inner.io_lock.lock().await;
    let dir = dir.to_path_buf();
    let record = record.clone();
    tokio::task::spawn_blocking(move || storage::write_job(&dir, &record))
        .await
        .map_err(|error| {
            CoreError::Io(std::io::Error::other(format!(
                "训练状态保存任务异常中止：{error}"
            )))
        })?
}

async fn finalize(inner: &JobsInner, key: &JobKey, active: &Arc<ActiveJob>, terminal: StoredJob) {
    match save_job_in(inner, Path::new(&key.dir), &terminal).await {
        Ok(()) => {
            let dir = key.dir.clone();
            let job_id = terminal.id.clone();
            let keep_model = terminal.status == JobStatus::Succeeded;
            match tokio::task::spawn_blocking(move || {
                storage::cleanup_terminal_run(&dir, &job_id, keep_model)
            })
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    tracing::warn!(%error, "无法清理 Vision 训练临时文件");
                }
                Err(error) => {
                    tracing::warn!(%error, "Vision 训练临时文件清理任务异常中止");
                }
            }
        }
        Err(error) => {
            tracing::warn!(%error, "无法保存 Vision 训练任务终态");
        }
    }
    remove_active(inner, key, active);
    active.finish();
}

pub(super) async fn mark_after_panic(
    inner: &JobsInner,
    key: &JobKey,
    active: &Arc<ActiveJob>,
    mut record: StoredJob,
) {
    record.status = JobStatus::Failed;
    record.message = "训练进程内部异常中止".to_string();
    finalize(inner, key, active, record).await;
}
