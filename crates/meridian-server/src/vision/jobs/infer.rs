use meridian_core::CoreError;
use serde_json::{json, Map, Value};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::OwnedMutexGuard;
use tokio_util::sync::CancellationToken;

use super::super::dto::Project;
use super::model::{CachedModel, JobKey, JobStatus, JobsInner, ServeSlot, Trainer};
use super::process::{ServeExchangeError, ServeProcess, ServeResponse};
use super::storage;
use super::validate;
use super::validate::InferBackend;

pub(super) const SERVE_IDLE_TIMEOUT: Duration = Duration::from_secs(180);
pub(super) const INFER_TIMEOUT: Duration = Duration::from_secs(60);
const MODEL_CACHE_TTL: Duration = Duration::from_secs(5);
const MODEL_CACHE_LIMIT: usize = 16;

#[derive(Clone)]
pub(super) enum PreparedImage {
    Path(PathBuf),
    Frame(axum::body::Bytes),
}

enum ExchangeOutcome {
    Json(Value),
    WorkerError(String),
    Shutdown,
    Timeout,
    Closed,
    Protocol,
    Io,
}

enum ReaperAction {
    Wait(Duration),
    Stop(Option<Box<ServeProcess>>),
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Warmup {
    model_id: Option<String>,
    ocr: bool,
}

pub(super) async fn warmup(
    inner: &Arc<JobsInner>,
    dir: &Path,
    project: &Project,
    body: Value,
    shutdown: CancellationToken,
) -> Result<Value, CoreError> {
    let started = Instant::now();
    let request: Warmup = serde_json::from_value(body)
        .map_err(|_| CoreError::bad_request("预热仅接受可选 modelId 和 ocr 开关"))?;
    if request.model_id.is_none() && !request.ocr {
        return Err(CoreError::bad_request("请选择模型或启用 OCR"));
    }
    let (model, classes, _) =
        resolve_model(inner, dir, project, request.model_id.as_deref()).await?;
    if model.as_ref().is_some_and(|m| m.ends_with("best.bpk")) {
        let mut result = json!({"backend":"burn","provider":"wgpu"});
        if request.ocr {
            let mut text = run_native(
                inner,
                NativeRequest {
                    model: None,
                    classes: Vec::new(),
                    image: None,
                    ocr: true,
                    roi: None,
                    confidence: 0.3,
                },
                started,
                &shutdown,
            )
            .await?;
            result["ocrProvider"] = text["provider"].take();
        }
        let payload =
            json!({"model":model,"classes":classes,"confidence":0.3,"ocr":false,"warmup":true});
        call_serve(
            inner,
            Trainer::Burn,
            payload,
            &classes,
            true,
            started,
            &shutdown,
        )
        .await?;
        result["latencyMs"] = json!(started.elapsed().as_millis() as u64);
        return Ok(result);
    }
    let warmup = NativeRequest {
        model,
        classes,
        image: None,
        ocr: request.ocr,
        roi: None,
        confidence: 0.3,
    };
    run_native(inner, warmup, started, &shutdown).await
}

// A backend receives a validated, server-owned model and image only. Never trust a
// path or a list of classes supplied by the HTTP client.
#[cfg_attr(not(feature = "vision-onnx"), allow(dead_code))]
pub(super) struct NativeRequest {
    pub(super) model: Option<PathBuf>,
    pub(super) classes: Vec<String>,
    pub(super) image: Option<PreparedImage>,
    pub(super) ocr: bool,
    pub(super) roi: Option<[f64; 4]>,
    pub(super) confidence: f64,
}

async fn run_native(
    inner: &JobsInner,
    request: NativeRequest,
    started: Instant,
    shutdown: &CancellationToken,
) -> Result<Value, CoreError> {
    #[cfg(feature = "vision-onnx")]
    {
        inner.native.run(request, started, shutdown).await
    }
    #[cfg(not(feature = "vision-onnx"))]
    {
        let _ = (inner, request, started, shutdown);
        Err(CoreError::ToolUnavailable(
            "当前版本未包含 Rust ONNX 推理".into(),
        ))
    }
}

fn choose_backend(
    request: InferBackend,
    model: Option<&Path>,
    native_enabled: bool,
) -> Result<InferBackend, CoreError> {
    let burn = model.is_some_and(|path| path.ends_with("best.bpk"));
    let onnx_only = model.is_some_and(|path| path.ends_with("best.onnx"));
    match request {
        InferBackend::Auto if burn => Ok(InferBackend::Burn),
        InferBackend::Auto if onnx_only || native_enabled => Ok(InferBackend::Onnx),
        InferBackend::Auto => Ok(InferBackend::Python),
        InferBackend::Burn if !burn => Err(CoreError::bad_request("Burn 推理需要选择 .bpk 模型")),
        InferBackend::Python if burn || onnx_only => {
            Err(CoreError::bad_request("Python 推理需要 .pt 模型"))
        }
        InferBackend::Onnx if burn => Err(CoreError::bad_request("Burn 模型需要使用 Burn 后端")),
        selected => Ok(selected),
    }
}

pub(super) async fn infer(
    inner: &Arc<JobsInner>,
    dir: &Path,
    project: &Project,
    body: Value,
    frame: Option<axum::body::Bytes>,
    shutdown: CancellationToken,
) -> Result<Value, CoreError> {
    if shutdown.is_cancelled() {
        return Err(CoreError::conflict("服务正在关闭"));
    }
    let started = Instant::now();
    let mut request = if frame.is_some() {
        validate::parse_frame_options(body, project)?
    } else {
        validate::parse_infer_body(body, project)?
    };
    let (model_path, classes, has_model) =
        resolve_model(inner, dir, project, request.model_id.as_deref()).await?;

    let selected = choose_backend(
        request.backend,
        model_path.as_deref(),
        cfg!(feature = "vision-onnx"),
    )?;
    let (prepared, encoded) = if let Some(bytes) = frame {
        (PreparedImage::Frame(bytes), None)
    } else if let Some(image_id) = request.image_id.take() {
        let dir = dir.to_path_buf();
        let path = tokio::task::spawn_blocking(move || {
            storage::image_source(&dir, &image_id).map(|(_, path)| path)
        })
        .await
        .map_err(|error| {
            CoreError::ToolUnavailable(format!("准备推理图像时任务异常：{error}"))
        })??;
        (PreparedImage::Path(path), None)
    } else {
        let encoded = request
            .frame
            .take()
            .ok_or_else(|| CoreError::bad_request("缺少图像帧"))?;
        let (bytes, encoded) = tokio::task::spawn_blocking(move || {
            let bytes = validate::decode_jpeg_frame(&encoded)?;
            Ok::<_, CoreError>((bytes, encoded))
        })
        .await
        .map_err(|error| {
            CoreError::ToolUnavailable(format!("校验实时图像帧时任务异常：{error}"))
        })??;
        (PreparedImage::Frame(bytes.into()), Some(encoded))
    };
    let native_request = |detect| NativeRequest {
        model: if detect { model_path.clone() } else { None },
        classes: if detect { classes.clone() } else { Vec::new() },
        image: Some(prepared.clone()),
        ocr: request.ocr,
        roi: request.roi.as_ref().map(|r| [r.x, r.y, r.w, r.h]),
        confidence: request.confidence,
    };
    let mut fallback_reason = None;
    let worker = if selected == InferBackend::Burn {
        Trainer::Burn
    } else {
        if selected == InferBackend::Onnx {
            match run_native(inner, native_request(true), started, &shutdown).await {
                // Only an unavailable execution engine can trigger compatibility mode.
                // Validation errors, cancellation and blocked observations are final.
                Err(CoreError::ToolUnavailable(reason))
                    if request.backend == InferBackend::Auto
                        && !model_path
                            .as_ref()
                            .is_some_and(|p| p.ends_with("best.onnx"))
                        && super::python_configured() =>
                {
                    fallback_reason = Some(reason);
                }
                other => return other,
            }
        }
        Trainer::Python
    };
    let burn_ocr = (worker == Trainer::Burn && request.ocr).then(|| native_request(false));
    let mut payload = Map::new();
    if let Some(model_path) = model_path {
        let model_path = model_path
            .to_str()
            .ok_or_else(|| CoreError::bad_request("模型路径不是有效 UTF-8"))?;
        payload.insert("model".to_string(), Value::String(model_path.to_string()));
    }
    match prepared {
        PreparedImage::Path(path) => {
            let image_path = path
                .to_str()
                .ok_or_else(|| CoreError::bad_request("图像路径不是有效 UTF-8"))?;
            payload.insert("image".to_string(), Value::String(image_path.to_string()));
        }
        PreparedImage::Frame(data) => {
            use base64::{engine::general_purpose::STANDARD, Engine as _};
            let encoded = match encoded {
                Some(value) => value,
                None => tokio::task::spawn_blocking(move || STANDARD.encode(data))
                    .await
                    .map_err(|_| CoreError::ToolUnavailable("实时帧编码失败".into()))?,
            };
            payload.insert("frame".to_string(), Value::String(encoded));
        }
    }
    payload.insert("classes".to_string(), json!(classes));
    payload.insert(
        "ocr".to_string(),
        Value::Bool(request.ocr && worker == Trainer::Python),
    );
    payload.insert("confidence".to_string(), json!(request.confidence));
    if let Some(roi) = request.roi.as_ref() {
        payload.insert("roi".to_string(), roi.to_json());
    }

    let mut observation = call_serve(
        inner,
        worker,
        Value::Object(payload),
        &classes,
        has_model,
        started,
        &shutdown,
    )
    .await?;
    if let Some(ocr) = burn_ocr.filter(|_| observation["blocked"] == false) {
        let mut result = run_native(inner, ocr, started, &shutdown).await?;
        let provider = result["provider"].take();
        if result["blocked"] == true {
            observation = result;
        } else {
            observation["texts"] = result["texts"].take();
            observation["latencyMs"] = result["latencyMs"].take();
        }
        observation["ocrProvider"] = provider;
    }
    observation["backend"] = json!(worker);
    if worker == Trainer::Burn {
        observation["provider"] = json!("wgpu");
    }
    if let Some(reason) = fallback_reason {
        observation["fallbackReason"] = Value::String(validate::sanitize_message(&reason));
    }
    Ok(observation)
}

async fn resolve_model(
    inner: &Arc<JobsInner>,
    dir: &Path,
    project: &Project,
    model_id: Option<&str>,
) -> Result<(Option<PathBuf>, Vec<String>, bool), CoreError> {
    let Some(model_id) = model_id else {
        return Ok((None, Vec::new(), false));
    };
    let key = JobKey {
        dir: dir.to_path_buf(),
        job_id: model_id.to_string(),
    };
    if let Some((model_path, classes)) = cached_model_if_valid(inner, &key, &project.id) {
        return Ok((Some(model_path), classes, true));
    }

    let _guard = inner.io_lock.lock().await;
    if let Some((model_path, classes)) = cached_model_if_valid(inner, &key, &project.id) {
        return Ok((Some(model_path), classes, true));
    }
    let dir_owned = dir.to_path_buf();
    let project_id = project.id.clone();
    let model_id = model_id.to_string();
    let resolved = tokio::task::spawn_blocking(move || {
        let record = storage::read_job(&dir_owned, &model_id)?;
        if record.project_id != project_id {
            return Err(CoreError::conflict("模型版本不属于当前项目"));
        }
        if record.status != JobStatus::Succeeded {
            return Err(CoreError::conflict("只能使用已成功完成训练的模型"));
        }
        let model_path = match storage::model_file(&dir_owned, &record) {
            Err(CoreError::NotFound(_))
                if record.backend == Trainer::Python
                    && storage::has_onnx(&dir_owned, &model_id) =>
            {
                storage::artifact(&dir_owned, &model_id, "best.onnx")?
            }
            other => other?,
        };
        let metadata = fs::symlink_metadata(&model_path).map_err(CoreError::Io)?;
        if storage::is_link_like(&metadata) || !metadata.is_file() || metadata.len() == 0 {
            return Err(CoreError::forbidden("模型文件无效"));
        }
        Ok::<_, CoreError>((
            job_stamp(&model_path),
            model_path,
            record.classes,
            metadata.len(),
            metadata.modified().ok(),
        ))
    })
    .await
    .map_err(|error| {
        CoreError::Io(std::io::Error::other(format!(
            "检查模型文件任务异常：{error}"
        )))
    })??;
    let (record_stamp, model_path, classes, file_len, modified) = resolved;
    let mut cache = inner
        .model_cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if cache.len() >= MODEL_CACHE_LIMIT {
        if let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, entry)| entry.verified_at)
            .map(|(key, _)| key.clone())
        {
            cache.remove(&oldest);
        }
    }
    cache.insert(
        key,
        CachedModel {
            record_stamp,
            project_id: project.id.clone(),
            model_path: model_path.clone(),
            classes: classes.clone(),
            file_len,
            modified,
            verified_at: Instant::now(),
        },
    );
    Ok((Some(model_path), classes, true))
}

fn job_stamp(model_path: &Path) -> Option<(u64, std::time::SystemTime)> {
    let metadata = fs::symlink_metadata(model_path.with_file_name("job.json")).ok()?;
    if storage::is_link_like(&metadata) || !metadata.is_file() {
        return None;
    }
    Some((metadata.len(), metadata.modified().ok()?))
}

fn cached_model_if_valid(
    inner: &JobsInner,
    key: &JobKey,
    project_id: &str,
) -> Option<(PathBuf, Vec<String>)> {
    let mut cache = inner
        .model_cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let valid = match cache.get_mut(key) {
        Some(cached) => {
            let expired = cached.verified_at.elapsed() > MODEL_CACHE_TTL;
            if cached.project_id != project_id
                || (expired
                    && (cached.record_stamp.is_none()
                        || cached.record_stamp != job_stamp(&cached.model_path)
                        || storage::run_dir(&key.dir, &key.job_id).is_err()))
            {
                false
            } else {
                if expired {
                    cached.verified_at = Instant::now();
                }
                matches!(
                    fs::symlink_metadata(&cached.model_path),
                    Ok(metadata)
                        if !storage::is_link_like(&metadata)
                            && metadata.is_file()
                            && metadata.len() > 0
                            && metadata.len() == cached.file_len
                            && cached
                                .modified
                                .map(|modified| metadata.modified().ok() == Some(modified))
                                .unwrap_or(true)
                )
            }
        }
        None => false,
    };
    if !valid {
        cache.remove(key);
        return None;
    }
    let cached = cache.get(key)?;
    Some((cached.model_path.clone(), cached.classes.clone()))
}

trait ServeConnection: Send + 'static {
    fn exchange<'a>(
        &'a mut self,
        request: &'a Value,
    ) -> Pin<Box<dyn Future<Output = Result<ServeResponse, ServeExchangeError>> + Send + 'a>>;

    fn stop_connection(self: Box<Self>) -> Pin<Box<dyn Future<Output = ()> + Send>>;
}

impl ServeConnection for ServeProcess {
    fn exchange<'a>(
        &'a mut self,
        request: &'a Value,
    ) -> Pin<Box<dyn Future<Output = Result<ServeResponse, ServeExchangeError>> + Send + 'a>> {
        Box::pin(async move { ServeProcess::exchange(self, request).await })
    }

    fn stop_connection(self: Box<Self>) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(async move { (*self).stop().await })
    }
}

async fn execute_leased_call<C: ServeConnection>(
    mut slot: OwnedMutexGuard<ServeSlot<C>>,
    mut process: C,
    payload: Value,
    classes: &[String],
    has_model: bool,
    started: Instant,
    shutdown: &CancellationToken,
) -> Result<Value, CoreError> {
    // Compiling shaders for a new WGPU device can take longer than the
    // inference deadline. Only explicit preheating receives the larger budget.
    let timeout = if payload.get("warmup") == Some(&Value::Bool(true)) {
        Duration::from_secs(180)
    } else {
        INFER_TIMEOUT
    };
    let exchange = tokio::select! {
        _ = shutdown.cancelled() => ExchangeOutcome::Shutdown,
        result = tokio::time::timeout(timeout, process.exchange(&payload)) => {
            match result {
                Err(_) => ExchangeOutcome::Timeout,
                Ok(Ok(ServeResponse::Json(value))) => ExchangeOutcome::Json(value),
                Ok(Ok(ServeResponse::WorkerError(error))) => ExchangeOutcome::WorkerError(error),
                Ok(Err(ServeExchangeError::Closed)) => ExchangeOutcome::Closed,
                Ok(Err(ServeExchangeError::Protocol)) => ExchangeOutcome::Protocol,
                Ok(Err(ServeExchangeError::Io)) => ExchangeOutcome::Io,
            }
        }
    };

    match exchange {
        ExchangeOutcome::WorkerError(error) => {
            slot.last_used = Instant::now();
            slot.process = Some(process);
            Err(CoreError::ToolUnavailable(format!("推理失败：{error}")))
        }
        ExchangeOutcome::Json(raw) => {
            let latency_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
            match validate::parse_observation(raw, classes, has_model, latency_ms) {
                Ok(value) => {
                    slot.last_used = Instant::now();
                    slot.process = Some(process);
                    Ok(value)
                }
                Err(error) => {
                    Box::new(process).stop_connection().await;
                    Err(error)
                }
            }
        }
        ExchangeOutcome::Shutdown => {
            Box::new(process).stop_connection().await;
            Err(CoreError::conflict("服务正在关闭"))
        }
        ExchangeOutcome::Timeout => {
            Box::new(process).stop_connection().await;
            Err(CoreError::ToolUnavailable(
                "单次推理超时，已结束推理进程".to_string(),
            ))
        }
        ExchangeOutcome::Closed => {
            Box::new(process).stop_connection().await;
            Err(CoreError::ToolUnavailable(
                "推理进程意外退出，已清理并等待下次请求重启".to_string(),
            ))
        }
        ExchangeOutcome::Protocol => {
            Box::new(process).stop_connection().await;
            Err(CoreError::ToolUnavailable(
                "推理进程返回了不符合协议的结果，已结束该进程".to_string(),
            ))
        }
        ExchangeOutcome::Io => {
            Box::new(process).stop_connection().await;
            Err(CoreError::ToolUnavailable(
                "无法与推理进程通信，已结束该进程".to_string(),
            ))
        }
    }
}

async fn run_detached_call<C: ServeConnection>(
    slot: OwnedMutexGuard<ServeSlot<C>>,
    process: C,
    payload: Value,
    classes: Vec<String>,
    has_model: bool,
    started: Instant,
    shutdown: CancellationToken,
) -> Result<Value, CoreError> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let result = execute_leased_call(
            slot, process, payload, &classes, has_model, started, &shutdown,
        )
        .await;
        let _ = sender.send(result);
    });
    receiver
        .await
        .map_err(|_| CoreError::ToolUnavailable("推理任务异常中止".to_string()))?
}

async fn call_serve(
    inner: &Arc<JobsInner>,
    backend: Trainer,
    payload: Value,
    classes: &[String],
    has_model: bool,
    started: Instant,
    shutdown: &CancellationToken,
) -> Result<Value, CoreError> {
    if shutdown.is_cancelled() {
        return Err(CoreError::conflict("服务正在关闭"));
    }

    let worker = backend.serve(inner, has_model).clone();
    let mut slot = worker.clone().lock_owned().await;
    if shutdown.is_cancelled() {
        return Err(CoreError::conflict("服务正在关闭"));
    }
    if slot.process.is_some() && slot.last_used.elapsed() >= SERVE_IDLE_TIMEOUT {
        if let Some(stale) = slot.process.take() {
            stale.stop().await;
        }
        if shutdown.is_cancelled() {
            return Err(CoreError::conflict("服务正在关闭"));
        }
    }
    if slot.process.is_none() {
        let run_dir = payload
            .get("model")
            .and_then(Value::as_str)
            .and_then(|p| Path::new(p).parent());
        match ServeProcess::spawn(backend, run_dir).await {
            Ok(process) => {
                slot.process = Some(process);
                slot.last_used = Instant::now();
            }
            Err(error) => return Err(error),
        }
        if !slot.reaper_running {
            slot.reaper_running = true;
            tokio::spawn(serve_reaper(worker, shutdown.clone()));
        }
    }
    let process = slot
        .process
        .take()
        .ok_or_else(|| CoreError::ToolUnavailable("推理进程不可用".to_string()))?;
    run_detached_call(
        slot,
        process,
        payload,
        classes.to_vec(),
        has_model,
        started,
        shutdown.clone(),
    )
    .await
}

async fn serve_reaper(worker: Arc<tokio::sync::Mutex<ServeSlot>>, shutdown: CancellationToken) {
    loop {
        let action = {
            let mut slot = worker.lock().await;
            if slot.process.is_none() {
                slot.reaper_running = false;
                ReaperAction::Stop(None)
            } else if shutdown.is_cancelled() {
                slot.reaper_running = false;
                ReaperAction::Stop(slot.process.take().map(Box::new))
            } else {
                let elapsed = slot.last_used.elapsed();
                if elapsed >= SERVE_IDLE_TIMEOUT {
                    slot.reaper_running = false;
                    ReaperAction::Stop(slot.process.take().map(Box::new))
                } else {
                    ReaperAction::Wait(SERVE_IDLE_TIMEOUT - elapsed)
                }
            }
        };
        match action {
            ReaperAction::Stop(Some(process)) => {
                (*process).stop().await;
                return;
            }
            ReaperAction::Stop(None) => return,
            ReaperAction::Wait(wait) => {
                tokio::select! {
                    _ = tokio::time::sleep(wait) => {}
                    _ = shutdown.cancelled() => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::model::{JobStatus, StoredJob};
    use super::super::storage;
    use super::super::Jobs;
    use super::*;
    use crate::vision::dto::Project;
    use std::collections::BTreeMap;
    use std::fs;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use tokio::sync::Notify;

    #[test]
    fn text_only_python_requests_have_their_own_bounded_worker() {
        let jobs = Jobs::default();
        let slot = |backend: Trainer, model| backend.serve(&jobs.inner, model);
        assert!(!Arc::ptr_eq(
            slot(Trainer::Python, true),
            slot(Trainer::Python, false)
        ));
        assert!(Arc::ptr_eq(
            slot(Trainer::Python, false),
            slot(Trainer::Python, false)
        ));
        assert!(!Arc::ptr_eq(
            slot(Trainer::Burn, true),
            slot(Trainer::Python, false)
        ));
    }

    #[test]
    fn backend_selection_preserves_explicit_choices_and_formats() {
        use InferBackend::*;
        let pt = Some(Path::new("best.pt"));
        let bpk = Some(Path::new("best.bpk"));
        let onnx = Some(Path::new("best.onnx"));
        assert_eq!(choose_backend(Auto, pt, false).unwrap(), Python);
        assert_eq!(choose_backend(Auto, pt, true).unwrap(), Onnx);
        assert_eq!(choose_backend(Auto, bpk, true).unwrap(), Burn);
        assert_eq!(choose_backend(Auto, onnx, false).unwrap(), Onnx);
        assert_eq!(choose_backend(Python, pt, true).unwrap(), Python);
        assert_eq!(choose_backend(Onnx, None, true).unwrap(), Onnx);
        assert!(choose_backend(Python, bpk, true).is_err());
        assert!(choose_backend(Python, onnx, true).is_err());
        assert!(choose_backend(Onnx, bpk, true).is_err());
        assert!(choose_backend(Burn, pt, true).is_err());
        assert!(choose_backend(Burn, None, true).is_err());
        assert!(serde_json::from_value::<Warmup>(json!({"ocr":true,"imageId":"x"})).is_err());
    }

    #[derive(Clone)]
    enum FakeMode {
        Delayed {
            entered: Arc<Notify>,
            delay: Duration,
            response: Value,
        },
        Immediate(Value),
    }

    struct FakeConnection {
        id: u8,
        mode: FakeMode,
        dropped: Arc<AtomicBool>,
    }

    impl Drop for FakeConnection {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::SeqCst);
        }
    }

    impl ServeConnection for FakeConnection {
        fn exchange<'a>(
            &'a mut self,
            _request: &'a Value,
        ) -> Pin<Box<dyn Future<Output = Result<ServeResponse, ServeExchangeError>> + Send + 'a>>
        {
            let mode = self.mode.clone();
            Box::pin(async move {
                match mode {
                    FakeMode::Delayed {
                        entered,
                        delay,
                        response,
                    } => {
                        entered.notify_one();
                        tokio::time::sleep(delay).await;
                        Ok(ServeResponse::Json(response))
                    }
                    FakeMode::Immediate(response) => Ok(ServeResponse::Json(response)),
                }
            })
        }

        fn stop_connection(self: Box<Self>) -> Pin<Box<dyn Future<Output = ()> + Send>> {
            Box::pin(async move { drop(self) })
        }
    }

    fn fake_observation(text: &str) -> Value {
        json!({
            "detections": [],
            "texts": [{
                "text": text,
                "confidence": 0.9,
                "x": 0.5,
                "y": 0.5,
                "w": 0.2,
                "h": 0.1
            }],
            "latencyMs": 1,
            "blocked": false
        })
    }

    async fn take_and_call(
        slot: Arc<tokio::sync::Mutex<ServeSlot<FakeConnection>>>,
        shutdown: CancellationToken,
    ) -> Result<Value, CoreError> {
        let mut guard = slot.clone().lock_owned().await;
        let process = guard.process.take().expect("fake process available");
        let classes = Vec::new();
        execute_leased_call(
            guard,
            process,
            json!({}),
            &classes,
            false,
            Instant::now(),
            &shutdown,
        )
        .await
    }

    async fn take_and_detached_call(
        slot: Arc<tokio::sync::Mutex<ServeSlot<FakeConnection>>>,
        shutdown: CancellationToken,
    ) -> Result<Value, CoreError> {
        let mut guard = slot.clone().lock_owned().await;
        let process = guard.process.take().expect("fake process available");
        run_detached_call(
            guard,
            process,
            json!({}),
            Vec::new(),
            false,
            Instant::now(),
            shutdown,
        )
        .await
    }

    #[tokio::test]
    async fn interrupted_call_discards_worker_before_next_request() {
        let entered = Arc::new(Notify::new());
        let first_dropped = Arc::new(AtomicBool::new(false));
        let slot = Arc::new(tokio::sync::Mutex::new(ServeSlot {
            process: Some(FakeConnection {
                id: 1,
                mode: FakeMode::Delayed {
                    entered: entered.clone(),
                    delay: Duration::from_millis(150),
                    response: fake_observation("stale-a"),
                },
                dropped: first_dropped.clone(),
            }),
            last_used: Instant::now(),
            reaper_running: false,
        }));
        let shutdown = CancellationToken::new();
        let mut first = Box::pin(take_and_call(slot.clone(), shutdown.clone()));
        tokio::select! {
            result = &mut first => panic!("pending call unexpectedly finished: {result:?}"),
            _ = entered.notified() => {}
        }
        assert!(
            slot.try_lock().is_err(),
            "serve slot must stay exclusively leased"
        );
        drop(first);
        assert!(
            first_dropped.load(Ordering::SeqCst),
            "aborted call must discard its worker"
        );

        let mut guard = tokio::time::timeout(Duration::from_secs(1), slot.clone().lock_owned())
            .await
            .expect("aborted lease must release the serve slot");
        assert!(guard.process.is_none());
        let second_dropped = Arc::new(AtomicBool::new(false));
        guard.process = Some(FakeConnection {
            id: 2,
            mode: FakeMode::Immediate(fake_observation("fresh-b")),
            dropped: second_dropped.clone(),
        });
        drop(guard);

        let result = take_and_call(slot.clone(), shutdown)
            .await
            .expect("fresh request should succeed");
        assert_eq!(result["texts"][0]["text"], "fresh-b");
        let guard = slot.lock().await;
        assert_eq!(guard.process.as_ref().map(|process| process.id), Some(2));
        assert!(!second_dropped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn client_cancellation_keeps_warm_worker_for_next_request() {
        let entered = Arc::new(Notify::new());
        let first_dropped = Arc::new(AtomicBool::new(false));
        let slot = Arc::new(tokio::sync::Mutex::new(ServeSlot {
            process: Some(FakeConnection {
                id: 1,
                mode: FakeMode::Delayed {
                    entered: entered.clone(),
                    delay: Duration::from_millis(120),
                    response: fake_observation("discarded-a"),
                },
                dropped: first_dropped.clone(),
            }),
            last_used: Instant::now(),
            reaper_running: false,
        }));
        let shutdown = CancellationToken::new();
        let mut first = Box::pin(take_and_detached_call(slot.clone(), shutdown.clone()));
        tokio::select! {
            result = &mut first => panic!("pending call unexpectedly finished: {result:?}"),
            _ = entered.notified() => {}
        }
        assert!(
            slot.try_lock().is_err(),
            "detached call must keep the serve slot leased"
        );
        drop(first);

        let guard = tokio::time::timeout(Duration::from_secs(1), slot.clone().lock_owned())
            .await
            .expect("detached call must finish and release the serve slot");
        assert_eq!(
            guard.process.as_ref().map(|process| process.id),
            Some(1),
            "client cancellation must keep a healthy warm worker"
        );
        assert!(
            !first_dropped.load(Ordering::SeqCst),
            "detached call must drain the response instead of killing the worker"
        );
        drop(guard);

        let result = take_and_detached_call(slot.clone(), shutdown)
            .await
            .expect("next request should reuse the warm worker");
        assert_eq!(result["texts"][0]["text"], "discarded-a");
        let guard = slot.lock().await;
        assert_eq!(guard.process.as_ref().map(|process| process.id), Some(1));
        assert!(!first_dropped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn model_metadata_cache_skips_job_json_and_detects_model_revocation() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("project");
        let job_id = "a".repeat(32);
        let project_id = "b".repeat(32);
        let run_dir = dir.join("runs").join(&job_id);
        fs::create_dir_all(&run_dir).unwrap();
        let model_path = run_dir.join("best.pt");
        fs::write(&model_path, b"model").unwrap();
        let record = StoredJob {
            backend: Trainer::Python,
            id: job_id.clone(),
            project_id: project_id.clone(),
            revision: 1,
            status: JobStatus::Succeeded,
            epoch: 1,
            epochs: 1,
            train_count: 1,
            val_count: 1,
            created_at: 1,
            message: "done".to_string(),
            metrics: BTreeMap::new(),
            classes: vec!["player".to_string()],
        };
        storage::write_job(&dir, &record).unwrap();
        let project = Project {
            id: project_id,
            name: "fixture".to_string(),
            revision: 1,
            classes: vec!["player".to_string()],
            images: Vec::new(),
        };
        let jobs = Jobs::default();

        let (first_model, first_classes, has_model) =
            resolve_model(&jobs.inner, &dir, &project, Some(job_id.as_str()))
                .await
                .unwrap();
        assert_eq!(first_model.as_deref(), Some(model_path.as_path()));
        assert_eq!(first_classes, vec!["player"]);
        assert!(has_model);

        let age_metadata = || {
            let mut cache = jobs.inner.model_cache.lock().unwrap();
            cache.values_mut().next().unwrap().verified_at =
                Instant::now() - MODEL_CACHE_TTL - Duration::from_millis(1);
        };
        age_metadata();
        resolve_model(&jobs.inner, &dir, &project, Some(&job_id))
            .await
            .unwrap();
        // A change in status must invalidate the cached model on recheck.
        let mut revoked = record.clone();
        revoked.status = JobStatus::Failed;
        revoked.message = "model disabled".to_owned();
        storage::write_job(&dir, &revoked).unwrap();
        age_metadata();
        assert!(resolve_model(&jobs.inner, &dir, &project, Some(&job_id))
            .await
            .is_err());
        storage::write_job(&dir, &record).unwrap();
        resolve_model(&jobs.inner, &dir, &project, Some(&job_id))
            .await
            .unwrap();

        fs::remove_file(run_dir.join("job.json")).unwrap();
        let (cached_model, _, _) =
            resolve_model(&jobs.inner, &dir, &project, Some(job_id.as_str()))
                .await
                .unwrap();
        assert_eq!(cached_model.as_deref(), Some(model_path.as_path()));

        fs::remove_file(&model_path).unwrap();
        assert!(
            resolve_model(&jobs.inner, &dir, &project, Some(job_id.as_str()))
                .await
                .is_err()
        );
        assert!(jobs
            .inner
            .model_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty());
    }
}
