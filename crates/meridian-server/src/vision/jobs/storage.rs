use meridian_core::CoreError;
use serde_json::{json, Map, Value};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

use super::model::{JobStatus, StoredJob, Trainer};
use super::validate::{is_server_id, TrainOptions, TrainPlan};

const MAX_JOB_RECORD_BYTES: u64 = 1024 * 1024;

pub(super) fn is_link_like(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

pub(super) fn require_project_dir(dir: &Path) -> Result<(), CoreError> {
    if !dir.is_absolute() {
        return Err(CoreError::forbidden("Vision 项目目录必须是绝对路径"));
    }
    let metadata = fs::symlink_metadata(dir).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            CoreError::not_found("Vision 项目目录不存在")
        } else {
            CoreError::Io(error)
        }
    })?;
    if is_link_like(&metadata) || !metadata.is_dir() {
        return Err(CoreError::forbidden("Vision 项目路径不能是链接"));
    }
    Ok(())
}

fn ensure_private_dir(parent: &Path, name: &str) -> Result<PathBuf, CoreError> {
    let path = parent.join(name);
    match fs::symlink_metadata(&path) {
        Ok(metadata) => {
            if is_link_like(&metadata) || !metadata.is_dir() {
                return Err(CoreError::forbidden(format!(
                    "Vision 目录 {name} 不能是链接"
                )));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            create_private_dir(&path)?;
        }
        Err(error) => return Err(CoreError::Io(error)),
    }
    let canonical_parent = fs::canonicalize(parent).map_err(CoreError::Io)?;
    let canonical_path = fs::canonicalize(&path).map_err(CoreError::Io)?;
    if !canonical_path.starts_with(&canonical_parent) {
        return Err(CoreError::forbidden("Vision 目录越界"));
    }
    Ok(path)
}

pub(super) fn ensure_runs_root(dir: &Path) -> Result<PathBuf, CoreError> {
    require_project_dir(dir)?;
    ensure_private_dir(dir, "runs")
}

/// GPU tuning is per machine and engine version, not per training dataset.
/// Keep it outside any run that is deleted after training and outside exports.
pub(super) fn burn_cache(run: &Path) -> Result<PathBuf, CoreError> {
    let invalid = || CoreError::forbidden("无效的 Burn 训练目录");
    let runs = run
        .parent()
        .filter(|p| p.ends_with("runs"))
        .ok_or_else(invalid)?;
    let project = runs.parent().ok_or_else(invalid)?;
    let namespace = project.parent().ok_or_else(invalid)?;
    let id = run
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(invalid)?;
    if !project
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(is_server_id)
        || checked_run_dir(project, id)? != run
    {
        return Err(invalid());
    }
    require_project_dir(namespace)?;
    ensure_private_dir(namespace, ".burn-cache-v1")
}

fn existing_runs_root(dir: &Path) -> Result<Option<PathBuf>, CoreError> {
    require_project_dir(dir)?;
    let path = dir.join("runs");
    match fs::symlink_metadata(&path) {
        Ok(metadata) => {
            if is_link_like(&metadata) || !metadata.is_dir() {
                return Err(CoreError::forbidden("Vision runs 路径不能是链接"));
            }
            let canonical_project = fs::canonicalize(dir).map_err(CoreError::Io)?;
            let canonical_runs = fs::canonicalize(&path).map_err(CoreError::Io)?;
            if !canonical_runs.starts_with(&canonical_project) {
                return Err(CoreError::forbidden("Vision runs 路径越界"));
            }
            Ok(Some(path))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(CoreError::Io(error)),
    }
}

fn create_private_dir(path: &Path) -> Result<(), CoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        DirBuilder::new()
            .mode(0o700)
            .create(path)
            .map_err(CoreError::Io)
    }
    #[cfg(not(unix))]
    {
        DirBuilder::new().create(path).map_err(CoreError::Io)
    }
}

fn set_private_file_mode(file: &File) -> Result<(), CoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(CoreError::Io)?;
    }
    #[cfg(not(unix))]
    {
        let _ = file;
    }
    Ok(())
}

fn checked_run_dir(dir: &Path, job_id: &str) -> Result<PathBuf, CoreError> {
    if !is_server_id(job_id) {
        return Err(CoreError::bad_request("无效的训练任务编号"));
    }
    let runs = existing_runs_root(dir)?.ok_or_else(|| CoreError::not_found("训练任务不存在"))?;
    let run = runs.join(job_id);
    let metadata = fs::symlink_metadata(&run).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            CoreError::not_found("训练任务不存在")
        } else {
            CoreError::Io(error)
        }
    })?;
    if is_link_like(&metadata) || !metadata.is_dir() {
        return Err(CoreError::forbidden("训练任务目录不能是链接"));
    }
    let canonical = fs::canonicalize(&run).map_err(CoreError::Io)?;
    let canonical_runs = fs::canonicalize(&runs).map_err(CoreError::Io)?;
    if canonical.parent() != Some(canonical_runs.as_path()) {
        return Err(CoreError::forbidden("训练任务目录越界"));
    }
    Ok(run)
}

pub(super) fn run_dir(dir: &Path, job_id: &str) -> Result<PathBuf, CoreError> {
    checked_run_dir(dir, job_id)
}

pub(super) fn read_job(dir: &Path, job_id: &str) -> Result<StoredJob, CoreError> {
    let run = checked_run_dir(dir, job_id)?;
    let record_path = run.join("job.json");
    let metadata = fs::symlink_metadata(&record_path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            CoreError::not_found("训练任务记录不存在")
        } else {
            CoreError::Io(error)
        }
    })?;
    if is_link_like(&metadata) || !metadata.is_file() {
        return Err(CoreError::forbidden("训练任务记录不能是链接"));
    }
    if metadata.len() > MAX_JOB_RECORD_BYTES {
        return Err(CoreError::conflict("训练任务记录已损坏"));
    }
    let mut bytes = Vec::new();
    File::open(&record_path)
        .and_then(|file| file.take(MAX_JOB_RECORD_BYTES + 1).read_to_end(&mut bytes))
        .map_err(CoreError::Io)?;
    if bytes.len() as u64 > MAX_JOB_RECORD_BYTES {
        return Err(CoreError::conflict("训练任务记录已损坏"));
    }
    let record: StoredJob =
        serde_json::from_slice(&bytes).map_err(|_| CoreError::conflict("训练任务记录已损坏"))?;
    if record.id != job_id {
        return Err(CoreError::conflict("训练任务记录编号不匹配"));
    }
    Ok(record)
}

pub(super) fn scan_jobs(dir: &Path) -> Result<Vec<StoredJob>, CoreError> {
    let Some(runs) = existing_runs_root(dir)? else {
        return Ok(Vec::new());
    };
    let mut jobs = Vec::new();
    for entry in fs::read_dir(&runs).map_err(CoreError::Io)? {
        let Ok(entry) = entry else {
            continue;
        };
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(_) => continue,
        };
        if !file_type.is_dir() {
            continue;
        }
        let metadata = match fs::symlink_metadata(entry.path()) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if is_link_like(&metadata) {
            continue;
        }
        let Some(job_id) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !is_server_id(&job_id) {
            continue;
        }
        if let Ok(record) = read_job(dir, &job_id) {
            jobs.push(record);
        }
    }
    jobs.sort_by(|left, right| {
        right
            .created_at
            .cmp(&left.created_at)
            .then_with(|| right.id.cmp(&left.id))
    });
    Ok(jobs)
}

pub(super) fn write_job(dir: &Path, record: &StoredJob) -> Result<(), CoreError> {
    let run = checked_run_dir(dir, &record.id)?;
    let bytes = serde_json::to_vec(record)?;
    atomic_replace(&run, "job.json", &bytes)
}

fn atomic_replace(parent: &Path, file_name: &str, bytes: &[u8]) -> Result<(), CoreError> {
    let destination = parent.join(file_name);
    if let Ok(metadata) = fs::symlink_metadata(&destination) {
        if is_link_like(&metadata) || !metadata.is_file() {
            return Err(CoreError::forbidden("Vision 状态文件不能是链接"));
        }
    }
    let temporary = parent.join(format!(".{file_name}.{}.tmp", Uuid::new_v4().simple()));
    let result = (|| -> Result<(), CoreError> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(CoreError::Io)?;
        set_private_file_mode(&file)?;
        file.write_all(bytes).map_err(CoreError::Io)?;
        file.sync_all().map_err(CoreError::Io)?;
        drop(file);
        fs::rename(&temporary, &destination).map_err(CoreError::Io)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub(super) fn model_file(dir: &Path, record: &StoredJob) -> Result<PathBuf, CoreError> {
    artifact(dir, &record.id, record.backend.filename())
}

pub(super) fn artifact(dir: &Path, job_id: &str, filename: &str) -> Result<PathBuf, CoreError> {
    if !matches!(
        filename,
        "best.pt" | "best.onnx" | "best.onnx.json" | "best.bpk"
    ) {
        return Err(CoreError::bad_request("不支持的模型文件"));
    }
    let run = checked_run_dir(dir, job_id)?;
    let model = run.join(filename);
    let metadata = fs::symlink_metadata(&model).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            CoreError::not_found("模型文件不存在")
        } else {
            CoreError::Io(error)
        }
    })?;
    if is_link_like(&metadata) || !metadata.is_file() {
        return Err(CoreError::forbidden("模型文件不能是链接"));
    }
    let max_size = if filename == "best.onnx.json" {
        MAX_JOB_RECORD_BYTES
    } else {
        512 * 1024 * 1024
    };
    if metadata.len() == 0 || metadata.len() > max_size {
        return Err(CoreError::conflict("模型文件为空或超过大小限制"));
    }
    let canonical_run = fs::canonicalize(&run).map_err(CoreError::Io)?;
    let canonical_model = fs::canonicalize(&model).map_err(CoreError::Io)?;
    if !canonical_model.starts_with(&canonical_run) {
        return Err(CoreError::forbidden("模型文件越界"));
    }
    Ok(model)
}

pub(super) fn has_onnx(dir: &Path, job_id: &str) -> bool {
    artifact(dir, job_id, "best.onnx").is_ok() && artifact(dir, job_id, "best.onnx.json").is_ok()
}

pub(super) fn image_source(dir: &Path, image_id: &str) -> Result<(String, PathBuf), CoreError> {
    if !is_server_id(image_id) {
        return Err(CoreError::forbidden("无效的图像编号"));
    }
    require_project_dir(dir)?;
    let images_dir = dir.join("images");
    let metadata = fs::symlink_metadata(&images_dir).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            CoreError::not_found("项目图像目录不存在")
        } else {
            CoreError::Io(error)
        }
    })?;
    if is_link_like(&metadata) || !metadata.is_dir() {
        return Err(CoreError::forbidden("项目图像目录不能是链接"));
    }

    let mut matches = Vec::new();
    for extension in ["jpg", "png"] {
        let candidate = images_dir.join(format!("{image_id}.{extension}"));
        match fs::symlink_metadata(&candidate) {
            Ok(metadata) => {
                if is_link_like(&metadata) || !metadata.is_file() {
                    return Err(CoreError::forbidden("项目图像文件不能是链接"));
                }
                matches.push((extension.to_string(), candidate));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(CoreError::Io(error)),
        }
    }
    if matches.is_empty() {
        return Err(CoreError::not_found("项目图像文件不存在"));
    }
    if matches.len() > 1 {
        return Err(CoreError::conflict("项目图像存在多个后缀文件"));
    }
    let canonical_images = fs::canonicalize(&images_dir).map_err(CoreError::Io)?;
    let (extension, path) = matches.pop().expect("checked one image");
    let canonical = fs::canonicalize(&path).map_err(CoreError::Io)?;
    if !canonical.starts_with(canonical_images) {
        return Err(CoreError::forbidden("项目图像文件越界"));
    }
    Ok((extension, path))
}

pub(super) fn latest_successful_model(
    dir: &Path,
    backend: Trainer,
    project_id: &str,
) -> Result<PathBuf, CoreError> {
    let jobs = scan_jobs(dir)?;
    for job in jobs {
        if job.status == JobStatus::Succeeded
            && job.backend == backend
            && job.project_id == project_id
        {
            if let Ok(model) = model_file(dir, &job) {
                return Ok(model);
            }
        }
    }
    Err(CoreError::bad_request(
        "所选训练后端没有可用于微调的成功模型版本",
    ))
}

pub(super) fn prepare_training_run(
    dir: &Path,
    plan: &TrainPlan,
    options: &TrainOptions,
    mut record: StoredJob,
) -> Result<StoredJob, CoreError> {
    require_project_dir(dir)?;
    let previous = if options.base == "previous" {
        Some(latest_successful_model(
            dir,
            options.backend,
            &plan.project_id,
        )?)
    } else {
        None
    };

    let runs = ensure_runs_root(dir)?;
    let run_dir = runs.join(&record.id);
    if fs::symlink_metadata(&run_dir).is_ok() {
        return Err(CoreError::conflict("训练版本编号已存在"));
    }
    create_private_dir(&run_dir)?;
    let cleanup = RunCleanup {
        dir: dir.to_path_buf(),
        job_id: record.id.clone(),
        armed: true,
    };
    let images_dir = run_dir.join("images");
    create_private_dir(&images_dir)?;

    let reviewed_images = plan
        .reviewed_project
        .get("images")
        .and_then(Value::as_array)
        .ok_or_else(|| CoreError::bad_request("冻结项目缺少图像列表"))?;
    for image in reviewed_images {
        let image_id = image
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| CoreError::bad_request("冻结项目包含无效图像编号"))?;
        let (extension, source) = image_source(dir, image_id)?;
        let target = images_dir.join(format!("{image_id}.{extension}"));
        if fs::hard_link(&source, &target).is_err() {
            fs::copy(&source, &target).map_err(CoreError::Io)?;
            set_existing_private_file_mode(&target)?;
        }
        let metadata = fs::symlink_metadata(&target).map_err(CoreError::Io)?;
        if is_link_like(&metadata) || !metadata.is_file() {
            return Err(CoreError::forbidden("冻结图像文件无效"));
        }
    }

    let mut input = Map::new();
    input.insert("project".to_string(), plan.reviewed_project.clone());
    input.insert("valGroups".to_string(), json!(plan.val_groups));
    input.insert("options".to_string(), options.to_json());
    if let Some(previous) = previous {
        let previous = previous
            .to_str()
            .ok_or_else(|| CoreError::bad_request("训练基座路径不是有效 UTF-8"))?;
        input.insert("previous".to_string(), Value::String(previous.to_string()));
    }
    let input_bytes = serde_json::to_vec(&Value::Object(input))?;
    write_new_private_file(&run_dir.join("input.json"), &input_bytes)?;

    record.status = JobStatus::Queued;
    record.epoch = 0;
    record.message = "训练任务已排队".to_string();
    record.metrics.clear();
    write_job(dir, &record)?;
    cleanup.disarm();
    Ok(record)
}

fn set_existing_private_file_mode(path: &Path) -> Result<(), CoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(CoreError::Io)?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn write_new_private_file(path: &Path, bytes: &[u8]) -> Result<(), CoreError> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(CoreError::Io)?;
    set_private_file_mode(&file)?;
    file.write_all(bytes).map_err(CoreError::Io)?;
    file.sync_all().map_err(CoreError::Io)?;
    Ok(())
}

pub(super) fn remove_owned_run(dir: &Path, job_id: &str) -> Result<(), CoreError> {
    if !is_server_id(job_id) {
        return Err(CoreError::forbidden("无效的训练任务编号"));
    }
    let Some(runs) = existing_runs_root(dir)? else {
        return Ok(());
    };
    let run = runs.join(job_id);
    match fs::symlink_metadata(&run) {
        Ok(metadata) => {
            if is_link_like(&metadata) || !metadata.is_dir() {
                return Err(CoreError::forbidden("拒绝清理链接目录"));
            }
            let canonical = fs::canonicalize(&run).map_err(CoreError::Io)?;
            let canonical_runs = fs::canonicalize(&runs).map_err(CoreError::Io)?;
            if canonical.parent() != Some(canonical_runs.as_path()) {
                return Err(CoreError::forbidden("拒绝清理越界目录"));
            }
            fs::remove_dir_all(&run).map_err(CoreError::Io)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(CoreError::Io(error)),
    }
}

pub(super) fn cleanup_terminal_run(
    dir: &Path,
    job_id: &str,
    keep_model: bool,
) -> Result<(), CoreError> {
    let run = checked_run_dir(dir, job_id)?;
    let mut first_error = None;
    for name in ["images", "train", "val", "training", ".ultralytics-config"] {
        if let Err(error) = remove_owned_child_dir(&run, name) {
            first_error.get_or_insert(error);
        }
    }
    if let Err(error) = remove_owned_file(&run, "data.yaml") {
        first_error.get_or_insert(error);
    }
    if !keep_model {
        for file in ["best.pt", "best.bpk", "best.onnx", "best.onnx.json"] {
            if let Err(error) = remove_owned_file(&run, file) {
                first_error.get_or_insert(error);
            }
        }
    }
    if let Err(error) = remove_internal_temp_files(&run) {
        first_error.get_or_insert(error);
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

fn remove_owned_child_dir(run: &Path, name: &str) -> Result<(), CoreError> {
    let path = run.join(name);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if is_link_like(&metadata) || !metadata.is_dir() {
        return Err(CoreError::forbidden(format!("拒绝清理非普通目录：{name}")));
    }
    let canonical_run = fs::canonicalize(run).map_err(CoreError::Io)?;
    let canonical_path = fs::canonicalize(&path).map_err(CoreError::Io)?;
    if canonical_path.parent() != Some(canonical_run.as_path()) {
        return Err(CoreError::forbidden("拒绝清理越界的训练临时目录"));
    }
    fs::remove_dir_all(&path).map_err(CoreError::Io)
}

fn remove_owned_file(run: &Path, name: &str) -> Result<(), CoreError> {
    let path = run.join(name);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if is_link_like(&metadata) || !metadata.is_file() {
        return Err(CoreError::forbidden(format!("拒绝清理非普通文件：{name}")));
    }
    let canonical_run = fs::canonicalize(run).map_err(CoreError::Io)?;
    let canonical_path = fs::canonicalize(&path).map_err(CoreError::Io)?;
    if canonical_path.parent() != Some(canonical_run.as_path()) {
        return Err(CoreError::forbidden("拒绝清理越界的训练临时文件"));
    }
    fs::remove_file(&path).map_err(CoreError::Io)
}

fn remove_internal_temp_files(run: &Path) -> Result<(), CoreError> {
    let entries = fs::read_dir(run).map_err(CoreError::Io)?;
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        // An interrupted ONNX conversion can leave a staged copy of the
        // checkpoint. Only remove names emitted by this run's exporter.
        if name
            .strip_prefix(".onnx-export-")
            .and_then(|value| value.strip_suffix(".tmp"))
            .and_then(|value| value.split_once('.'))
            .is_some_and(|(pid, nonce)| pid.parse::<u32>().is_ok() && is_server_id(nonce))
        {
            remove_owned_child_dir(run, &name)?;
            continue;
        }
        let is_internal_temp = name.ends_with(".tmp")
            && (name.starts_with(".job.json.")
                || name.starts_with(".data.yaml.")
                || name.starts_with(".best."));
        if !is_internal_temp {
            continue;
        }
        let metadata = match fs::symlink_metadata(entry.path()) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(CoreError::Io(error)),
        };
        if is_link_like(&metadata) || !metadata.is_file() {
            return Err(CoreError::forbidden("拒绝清理非普通训练临时文件"));
        }
        fs::remove_file(entry.path()).map_err(CoreError::Io)?;
    }
    Ok(())
}

struct RunCleanup {
    dir: PathBuf,
    job_id: String,
    armed: bool,
}

impl RunCleanup {
    fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for RunCleanup {
    fn drop(&mut self) {
        if self.armed {
            let _ = remove_owned_run(&self.dir, &self.job_id);
        }
    }
}
