use super::{
    dto::{
        CreateProjectRequest, DeleteImageResponse, Project, ProjectsResponse, RevisionQuery,
        UpdateImageRequest, UpdateProjectRequest, UploadImageQuery, UploadImageResponse,
    },
    error::VisionError,
    image::MAX_IMAGE_BYTES,
    validate::{revision_conflict, validate_id},
    VisionState,
};
use crate::error::{ApiJson, ApiQuery};
use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{DefaultBodyLimit, FromRef, FromRequestParts, Path, State},
    http::{
        header::{CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS},
        request::Parts,
        HeaderMap, HeaderValue, StatusCode,
    },
    response::Response,
    routing::{get, post},
    Json, Router,
};
use meridian_core::models::AccessScope;
use serde_json::Value;

const MAX_INFER_JSON_BYTES: usize = 12 * 1024 * 1024;

pub(crate) fn router<S>() -> Router<S>
where
    S: Clone + Send + Sync + 'static,
    VisionState: FromRef<S>,
{
    Router::new()
        .route(
            "/api/vision/projects",
            get(list_projects).post(create_project),
        )
        .route(
            "/api/vision/projects/{id}",
            get(get_project).put(update_project).delete(delete_project),
        )
        .route(
            "/api/vision/projects/{id}/images",
            post(upload_image).layer(DefaultBodyLimit::max(MAX_IMAGE_BYTES + 1)),
        )
        .route(
            "/api/vision/projects/{id}/images/{image_id}",
            get(get_image).put(update_image).delete(delete_image),
        )
        .route("/api/vision/projects/{id}/dataset", get(download_dataset))
        .route(
            "/api/vision/projects/{id}/train",
            get(list_jobs).post(start_train),
        )
        .route(
            "/api/vision/projects/{id}/train/{job_id}/cancel",
            post(cancel_job),
        )
        .route(
            "/api/vision/projects/{id}/train/{job_id}/model",
            get(download_model),
        )
        .route(
            "/api/vision/projects/{id}/infer",
            post(infer).layer(DefaultBodyLimit::max(MAX_INFER_JSON_BYTES)),
        )
        .route("/api/vision/projects/{id}/infer/frame", post(infer_frame))
        .route(
            "/api/vision/projects/{id}/warmup",
            post(warmup).layer(DefaultBodyLimit::max(2048)),
        )
        .route("/api/vision/runtime", post(runtime))
        .route("/api/vision/jev", post(jev_decide))
}

struct LocalOnly;

impl<S> FromRequestParts<S> for LocalOnly
where
    S: Send + Sync,
{
    type Rejection = VisionError;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let scope = parts
            .extensions
            .get::<AccessScope>()
            .copied()
            .unwrap_or(AccessScope::Remote);
        if scope == AccessScope::Local {
            Ok(Self)
        } else {
            Err(VisionError::forbidden("视觉功能仅限本机访问"))
        }
    }
}

async fn list_projects(
    State(state): State<VisionState>,
    _local: LocalOnly,
) -> Result<Json<ProjectsResponse>, VisionError> {
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let projects = tokio::task::spawn_blocking(move || store.list_projects())
        .await
        .map_err(join_error)??;
    Ok(Json(ProjectsResponse {
        projects,
        binary_frames: true,
        backends: super::jobs::backends(),
        python_configured: super::jobs::python_configured(),
        jev_configured: super::jev::configured(),
    }))
}

async fn create_project(
    State(state): State<VisionState>,
    _local: LocalOnly,
    ApiJson(body): ApiJson<CreateProjectRequest>,
) -> Result<Json<Project>, VisionError> {
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let project =
        tokio::task::spawn_blocking(move || store.create_project(body.name, body.classes))
            .await
            .map_err(join_error)??;
    Ok(Json(project))
}

async fn get_project(
    State(state): State<VisionState>,
    Path(id): Path<String>,
    _local: LocalOnly,
) -> Result<Json<Project>, VisionError> {
    validate_id(&id)?;
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let load_id = id.clone();
    let (dir, project) = tokio::task::spawn_blocking(move || store.load_project_with_dir(&load_id))
        .await
        .map_err(join_error)??;
    state.vision.remember_project(&id, dir, &project);
    Ok(Json(project))
}

async fn update_project(
    State(state): State<VisionState>,
    Path(id): Path<String>,
    _local: LocalOnly,
    ApiJson(body): ApiJson<UpdateProjectRequest>,
) -> Result<Json<Project>, VisionError> {
    validate_id(&id)?;
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let update_id = id.clone();
    let project = tokio::task::spawn_blocking(move || {
        store.update_project(&update_id, body.revision, body.name, body.classes)
    })
    .await
    .map_err(join_error)??;
    state.vision.refresh_cached_project(&id, &project);
    Ok(Json(project))
}

async fn delete_project(
    State(state): State<VisionState>,
    Path(id): Path<String>,
    _local: LocalOnly,
    ApiQuery(query): ApiQuery<RevisionQuery>,
) -> Result<StatusCode, VisionError> {
    validate_id(&id)?;
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let load_store = store.clone();
    let load_id = id.clone();
    let (dir, project) =
        tokio::task::spawn_blocking(move || load_store.load_project_with_dir(&load_id))
            .await
            .map_err(join_error)??;
    if project.revision != query.revision {
        return Err(revision_conflict(project.revision));
    }
    if state.vision.jobs.busy(&dir).await {
        return Err(VisionError::conflict(
            "training_active",
            "项目正在训练，停止训练后才能删除",
        ));
    }
    let remove_id = id.clone();
    tokio::task::spawn_blocking(move || store.remove_project_dir(&remove_id))
        .await
        .map_err(join_error)??;
    state.vision.forget_project(&id);
    Ok(StatusCode::NO_CONTENT)
}

async fn upload_image(
    State(state): State<VisionState>,
    Path(id): Path<String>,
    _local: LocalOnly,
    ApiQuery(query): ApiQuery<UploadImageQuery>,
    body: Body,
) -> Result<Json<UploadImageResponse>, VisionError> {
    validate_id(&id)?;
    let bytes = to_bytes(body, MAX_IMAGE_BYTES)
        .await
        .map_err(|_| VisionError::payload_too_large("图片不能超过 8 MiB"))?;
    let bytes = bytes.to_vec();
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let project_id = id.clone();
    let (revision, image) = tokio::task::spawn_blocking(move || {
        store.add_image(&project_id, query.revision, query.name, query.group, bytes)
    })
    .await
    .map_err(join_error)??;
    state.vision.mutate_cached_project(&id, |project| {
        project.revision = revision;
        project.images.push(image.clone());
    });
    Ok(Json(UploadImageResponse { revision, image }))
}

async fn get_image(
    State(state): State<VisionState>,
    Path((id, image_id)): Path<(String, String)>,
    _local: LocalOnly,
) -> Result<Response, VisionError> {
    validate_id(&id)?;
    validate_id(&image_id)?;
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let (bytes, format) = tokio::task::spawn_blocking(move || store.image_bytes(&id, &image_id))
        .await
        .map_err(join_error)??;
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, format.mime())
        .header(CONTENT_LENGTH, bytes.len().to_string())
        .header(CACHE_CONTROL, "private, no-store")
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(bytes))
        .map_err(|_| VisionError::internal("构建图片响应失败"))
}

async fn update_image(
    State(state): State<VisionState>,
    Path((id, image_id)): Path<(String, String)>,
    _local: LocalOnly,
    ApiJson(body): ApiJson<UpdateImageRequest>,
) -> Result<Json<UploadImageResponse>, VisionError> {
    validate_id(&id)?;
    validate_id(&image_id)?;
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let project_id = id.clone();
    let (revision, image) = tokio::task::spawn_blocking(move || {
        store.update_image(
            &project_id,
            &image_id,
            body.revision,
            body.boxes,
            body.reviewed,
        )
    })
    .await
    .map_err(join_error)??;
    state.vision.mutate_cached_project(&id, |project| {
        project.revision = revision;
        if let Some(sample) = project
            .images
            .iter_mut()
            .find(|sample| sample.id == image.id)
        {
            *sample = image.clone();
        }
    });
    Ok(Json(UploadImageResponse { revision, image }))
}

async fn delete_image(
    State(state): State<VisionState>,
    Path((id, image_id)): Path<(String, String)>,
    _local: LocalOnly,
    ApiQuery(query): ApiQuery<RevisionQuery>,
) -> Result<Json<DeleteImageResponse>, VisionError> {
    validate_id(&id)?;
    validate_id(&image_id)?;
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let project_id = id.clone();
    let deleted_id = image_id.clone();
    let revision = tokio::task::spawn_blocking(move || {
        store.delete_image(&project_id, &image_id, query.revision)
    })
    .await
    .map_err(join_error)??;
    state.vision.mutate_cached_project(&id, |project| {
        project.revision = revision;
        project.images.retain(|sample| sample.id != deleted_id);
    });
    Ok(Json(DeleteImageResponse { revision }))
}

async fn download_dataset(
    State(state): State<VisionState>,
    Path(id): Path<String>,
    _local: LocalOnly,
    headers: HeaderMap,
) -> Result<Response, VisionError> {
    validate_id(&id)?;
    let file = {
        let _guard = state.vision.lock().await;
        let store = state.vision.store().clone();
        let project_id = id.clone();
        let (file, _length) =
            tokio::task::spawn_blocking(move || store.build_dataset_zip(&project_id))
                .await
                .map_err(join_error)??;
        file
    };
    let file = tokio::fs::File::from_std(file);
    let mut response = crate::routes::files::stream_open_file(
        file,
        format!("vision-{id}-dataset.zip"),
        "application/zip",
        false,
        headers,
    )
    .await
    .map_err(VisionError::from)?;
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    Ok(response)
}

async fn start_train(
    State(state): State<VisionState>,
    Path(id): Path<String>,
    _local: LocalOnly,
    ApiJson(body): ApiJson<Value>,
) -> Result<Json<Value>, VisionError> {
    validate_id(&id)?;
    let revision = body
        .get("revision")
        .and_then(Value::as_u64)
        .ok_or_else(|| VisionError::bad_request("缺少有效的 revision"))?;
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let load_id = id.clone();
    let (dir, project) = tokio::task::spawn_blocking(move || store.load_project_with_dir(&load_id))
        .await
        .map_err(join_error)??;
    if project.revision != revision {
        return Err(revision_conflict(project.revision));
    }
    state.vision.remember_project(&id, dir.clone(), &project);
    let shutdown = state.shutdown();
    let job = state
        .vision
        .jobs
        .start(&dir, &project, body, shutdown)
        .await?;
    Ok(Json(job))
}

async fn list_jobs(
    State(state): State<VisionState>,
    Path(id): Path<String>,
    _local: LocalOnly,
) -> Result<Json<Value>, VisionError> {
    validate_id(&id)?;
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let dir = tokio::task::spawn_blocking(move || store.project_dir(&id))
        .await
        .map_err(join_error)??;
    let jobs = state.vision.jobs.list(&dir).await?;
    Ok(Json(jobs))
}

async fn cancel_job(
    State(state): State<VisionState>,
    Path((id, job_id)): Path<(String, String)>,
    _local: LocalOnly,
) -> Result<Json<Value>, VisionError> {
    validate_id(&id)?;
    validate_id(&job_id)?;
    let _guard = state.vision.lock().await;
    let store = state.vision.store().clone();
    let dir = tokio::task::spawn_blocking(move || store.project_dir(&id))
        .await
        .map_err(join_error)??;
    let job = state.vision.jobs.cancel(&dir, &job_id).await?;
    Ok(Json(job))
}

#[derive(serde::Deserialize)]
struct ModelQuery {
    format: Option<String>,
}

async fn download_model(
    State(state): State<VisionState>,
    Path((id, job_id)): Path<(String, String)>,
    _local: LocalOnly,
    ApiQuery(query): ApiQuery<ModelQuery>,
    headers: HeaderMap,
) -> Result<Response, VisionError> {
    validate_id(&id)?;
    validate_id(&job_id)?;
    let onnx = match query.format.as_deref() {
        Some("onnx") => true,
        Some("runtime") | None => false,
        _ => return Err(VisionError::bad_request("不支持的模型格式")),
    };
    let (file, filename) = {
        let _guard = state.vision.lock().await;
        let store = state.vision.store().clone();
        let load_id = id.clone();
        let load_store = store.clone();
        let dir = tokio::task::spawn_blocking(move || load_store.project_dir(&load_id))
            .await
            .map_err(join_error)??;
        if query.format.as_deref() == Some("runtime") {
            drop(_guard);
            let archive = state.vision.jobs.deployment(dir, id, job_id).await?;
            (archive, "vision-model.zip".to_owned())
        } else {
            let candidate = state.vision.jobs.model(&dir, &job_id, onnx).await?;
            let filename = candidate
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| VisionError::bad_request("模型文件名无效"))?
                .to_owned();
            let project_id = id.clone();
            let file =
                tokio::task::spawn_blocking(move || store.open_model_file(&project_id, &candidate))
                    .await
                    .map_err(join_error)??;
            (file, filename)
        }
    };
    let file = tokio::fs::File::from_std(file);
    let mut response = crate::routes::files::stream_open_file(
        file,
        filename,
        if query.format.as_deref() == Some("runtime") {
            "application/zip"
        } else {
            "application/octet-stream"
        },
        false,
        headers,
    )
    .await
    .map_err(VisionError::from)?;
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    Ok(response)
}

// Keep the permit alive across body extraction, inference and revision checks.
struct InferenceSlot {
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl<S> FromRequestParts<S> for InferenceSlot
where
    S: Send + Sync,
    VisionState: FromRef<S>,
{
    type Rejection = VisionError;

    async fn from_request_parts(_parts: &mut Parts, state: &S) -> Result<Self, VisionError> {
        let vision = VisionState::from_ref(state).vision;
        let permit = vision
            .inner
            .inference
            .clone()
            .try_acquire_owned()
            .map_err(|_| VisionError::Http {
                status: StatusCode::TOO_MANY_REQUESTS,
                code: "inference_busy",
                message: "已有识别请求在处理，请稍后再试".to_owned(),
            })?;
        Ok(Self { _permit: permit })
    }
}

enum InferenceMode {
    Warmup,
    Standard,
    Jpeg(Bytes),
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct FrameQuery {
    options: String,
}

async fn infer_frame(
    State(state): State<VisionState>,
    Path(id): Path<String>,
    _local: LocalOnly,
    _slot: InferenceSlot,
    ApiQuery(query): ApiQuery<FrameQuery>,
    headers: HeaderMap,
    body: Body,
) -> Result<Json<Value>, VisionError> {
    validate_id(&id)?;
    if !headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("image/jpeg"))
    {
        return Err(VisionError::bad_request("实时帧必须为 image/jpeg"));
    }
    if query.options.len() > 2048 {
        return Err(VisionError::bad_request("推理参数过长"));
    }
    let options: Value = serde_json::from_str(&query.options)
        .map_err(|_| VisionError::bad_request("推理参数无效"))?;
    if !options.as_object().is_some_and(|o| {
        o.keys().all(|k| {
            matches!(
                k.as_str(),
                "modelId" | "backend" | "ocr" | "confidence" | "roi"
            )
        })
    }) {
        return Err(VisionError::bad_request("实时帧不能指定图片或文件路径"));
    }
    let frame = to_bytes(body, MAX_IMAGE_BYTES)
        .await
        .map_err(|_| VisionError::payload_too_large("实时帧不能超过 8 MiB"))?;
    if !frame.starts_with(&[0xff, 0xd8, 0xff]) {
        return Err(VisionError::bad_request("实时帧不是有效的 JPEG"));
    }
    run_inference(state, id, options, InferenceMode::Jpeg(frame)).await
}

async fn infer(
    State(state): State<VisionState>,
    Path(id): Path<String>,
    _local: LocalOnly,
    _slot: InferenceSlot,
    ApiJson(body): ApiJson<Value>,
) -> Result<Json<Value>, VisionError> {
    run_inference(state, id, body, InferenceMode::Standard).await
}

async fn warmup(
    State(state): State<VisionState>,
    Path(id): Path<String>,
    _local: LocalOnly,
    _slot: InferenceSlot,
    ApiJson(body): ApiJson<Value>,
) -> Result<Json<Value>, VisionError> {
    run_inference(state, id, body, InferenceMode::Warmup).await
}

async fn run_inference(
    state: VisionState,
    id: String,
    body: Value,
    mode: InferenceMode,
) -> Result<Json<Value>, VisionError> {
    validate_id(&id)?;
    validate_optional_id(&body, "modelId")?;
    validate_optional_id(&body, "imageId")?;
    let image_id = body
        .get("imageId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let (dir, project) = {
        let _guard = state.vision.lock().await;
        match state.vision.cached_project(&id) {
            Some(cached) => (cached.dir, cached.project),
            None => {
                let store = state.vision.store().clone();
                let load_id = id.clone();
                let (dir, project) =
                    tokio::task::spawn_blocking(move || store.load_project_with_dir(&load_id))
                        .await
                        .map_err(join_error)??;
                let project = std::sync::Arc::new(project);
                state
                    .vision
                    .remember_shared_project(&id, dir.clone(), project.clone());
                (dir, project)
            }
        }
    };
    let snapshot_revision = project.revision;
    let tracked_image = image_id
        .as_deref()
        .filter(|image_id| project.images.iter().any(|sample| sample.id == *image_id))
        .map(str::to_owned);
    let shutdown = state.shutdown();
    let inference = match mode {
        InferenceMode::Warmup => {
            state
                .vision
                .jobs
                .warmup(&dir, &project, body, shutdown)
                .await
        }
        mode => {
            let frame = if let InferenceMode::Jpeg(bytes) = mode {
                Some(bytes)
            } else {
                None
            };
            state
                .vision
                .jobs
                .infer(&dir, &project, body, frame, shutdown)
                .await
        }
    };
    let _guard = state.vision.lock().await;
    state
        .vision
        .ensure_inference_current(&id, snapshot_revision, tracked_image.as_deref())?;
    drop(project);
    let observation = inference?;
    Ok(Json(observation))
}

async fn runtime(
    State(state): State<VisionState>,
    _local: LocalOnly,
) -> Result<Json<Value>, VisionError> {
    let shutdown = state.shutdown();
    let runtime = state.vision.jobs.runtime(shutdown).await?;
    Ok(Json(runtime))
}

async fn jev_decide(
    State(state): State<VisionState>,
    _local: LocalOnly,
    ApiJson(body): ApiJson<Value>,
) -> Result<Json<Value>, VisionError> {
    let choice = state.vision.jev.decide(body).await?;
    Ok(Json(choice))
}

fn validate_optional_id(body: &Value, field: &str) -> Result<(), VisionError> {
    match body.get(field) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(value)) => validate_id(value),
        Some(_) => Err(VisionError::bad_request(format!("{field} 必须是字符串"))),
    }
}

fn join_error(_error: tokio::task::JoinError) -> VisionError {
    VisionError::internal("后台文件操作失败")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vision::{store, Vision};
    use std::path::Path;

    #[tokio::test]
    async fn inference_capacity_is_claimed_before_the_body_and_released_on_drop() {
        let state = VisionState::new(
            Vision::with_store(store::Store::new(Path::new("data"), Path::new("root"))),
            Default::default(),
        );
        let (mut parts, _) = axum::http::Request::new(()).into_parts();
        let first = InferenceSlot::from_request_parts(&mut parts, &state)
            .await
            .unwrap();
        let _second = InferenceSlot::from_request_parts(&mut parts, &state)
            .await
            .unwrap();
        assert!(matches!(
            InferenceSlot::from_request_parts(&mut parts, &state).await,
            Err(VisionError::Http {
                code: "inference_busy",
                status: StatusCode::TOO_MANY_REQUESTS,
                ..
            })
        ));
        drop(first);
        assert!(InferenceSlot::from_request_parts(&mut parts, &state)
            .await
            .is_ok());
    }
}
