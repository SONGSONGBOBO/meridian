use super::super::dto::{validation_groups, BoxLabel, Project, Sample};
use super::model::{now_ms, ActiveJob, JobKey, JobStatus, Jobs, StoredJob};
use super::process;
use super::storage;
use super::validate;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use meridian_core::CoreError;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use tokio::io::BufReader;
use tokio_util::sync::CancellationToken;

fn id(number: u32) -> String {
    format!("{number:032x}")
}

fn sample(number: u32, group: &str, reviewed: bool, boxes: Vec<BoxLabel>) -> Sample {
    Sample {
        id: id(number),
        name: format!("image-{number}.jpg"),
        group: group.to_string(),
        width: 640,
        height: 360,
        reviewed,
        boxes,
    }
}

fn label(class_id: u32) -> BoxLabel {
    BoxLabel {
        class_id,
        x: 0.5,
        y: 0.5,
        w: 0.25,
        h: 0.25,
    }
}

fn project(images: Vec<Sample>) -> Project {
    Project {
        id: id(900),
        name: "fixture".to_string(),
        revision: 3,
        classes: vec![
            "player".to_string(),
            "enemy".to_string(),
            "verification_required".to_string(),
        ],
        images,
    }
}

fn train_body(revision: u64) -> Value {
    json!({
        "revision": revision,
        "epochs": 5,
        "imgsz": 640,
        "batch": 4,
        "device": "cpu",
        "base": "scratch",
    })
}

fn options(base: &str) -> validate::TrainOptions {
    validate::TrainOptions {
        backend: super::model::Trainer::Python,
        epochs: 5,
        imgsz: 640,
        batch: 4,
        device: "cpu".to_string(),
        base: base.to_string(),
    }
}

fn training_fixture(root: &Path) -> Project {
    let dir = root.join("project");
    fs::create_dir_all(dir.join("images")).unwrap();
    let jpeg = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x01];
    fs::write(dir.join("images").join(format!("{}.jpg", id(1))), jpeg).unwrap();
    fs::write(dir.join("images").join(format!("{}.jpg", id(2))), jpeg).unwrap();
    fs::write(dir.join("images").join(format!("{}.jpg", id(3))), jpeg).unwrap();
    project(vec![
        sample(1, "alpha", true, vec![label(0)]),
        sample(2, "beta", true, vec![]),
        sample(3, "gamma", false, vec![label(1)]),
    ])
}

fn stored_job(project: &Project, epochs: u32) -> StoredJob {
    StoredJob {
        backend: super::model::Trainer::Python,
        id: id(500),
        project_id: project.id.clone(),
        revision: project.revision,
        status: JobStatus::Queued,
        epoch: 0,
        epochs,
        train_count: 1,
        val_count: 1,
        created_at: now_ms(),
        message: String::new(),
        metrics: BTreeMap::new(),
        classes: project.classes.clone(),
    }
}

#[test]
fn train_request_enforces_ranges_and_revision() {
    let project = project(Vec::new());
    assert!(validate::parse_train_body(train_body(3), &project).is_ok());
    assert!(matches!(
        validate::parse_train_body(train_body(2), &project),
        Err(CoreError::Conflict(_))
    ));

    for (field, value) in [
        ("epochs", json!(0)),
        ("epochs", json!(501)),
        ("imgsz", json!(96)),
        ("imgsz", json!(650)),
        ("batch", json!(0)),
        ("batch", json!(33)),
        ("device", json!("1")),
        ("base", json!("download")),
        ("backend", json!("shell")),
        ("backend", json!("burn")), // CPU is not supported by this trainer.
    ] {
        let mut body = train_body(3);
        body[field] = value;
        assert!(
            matches!(
                validate::parse_train_body(body, &project),
                Err(CoreError::BadRequest(_))
            ),
            "field {field} should be rejected"
        );
    }
}

#[test]
fn legacy_records_and_native_training_are_distinct() {
    use super::model::Trainer;
    let project = project(Vec::new());
    let mut old = serde_json::to_value(stored_job(&project, 2)).unwrap();
    old.as_object_mut().unwrap().remove("backend");
    let record: StoredJob = serde_json::from_value(old).unwrap();
    assert_eq!(record.backend, Trainer::Python);
    let mut body = train_body(project.revision);
    body["backend"] = json!("burn");
    body["device"] = json!("auto");
    assert_eq!(
        validate::parse_train_body(body, &project)
            .unwrap()
            .1
            .backend,
        Trainer::Burn
    );
    let invalid = json!({"frame":"abcd","confidence":0.2,"ocr":true,"backend":"shell"});
    assert!(validate::parse_infer_body(invalid, &project).is_err());
}

#[test]
fn burn_tuning_cache_is_scoped_to_the_current_namespace() {
    let tmp = tempfile::tempdir().unwrap();
    let ns = tmp.path().join(id(8));
    let run = ns.join(id(1)).join("runs").join(id(20));
    let other = ns.join(id(2)).join("runs").join(id(21));
    fs::create_dir_all(&run).unwrap();
    fs::create_dir_all(&other).unwrap();
    let cache = storage::burn_cache(&run).unwrap();
    assert_eq!(cache, ns.join(".burn-cache-v1"));
    assert_eq!(cache, storage::burn_cache(&other).unwrap());
    assert!(storage::burn_cache(&cache).is_err());
    assert!(storage::burn_cache(&run.join("images")).is_err());
}

#[tokio::test]
async fn separate_model_formats_never_mix_finetuning_inputs_or_download_paths() {
    use super::model::Trainer;
    let tmp = tempfile::tempdir().unwrap();
    let project = training_fixture(tmp.path());
    let dir = tmp.path().join("project");
    let plan = validate::build_train_plan(&project, validation_groups(&project)).unwrap();
    let mut python = stored_job(&project, 5);
    python.status = JobStatus::Succeeded;
    let runs = storage::ensure_runs_root(&dir).unwrap();
    let run = runs.join(&python.id);
    fs::create_dir(&run).unwrap();
    fs::write(run.join("best.pt"), b"pt").unwrap();
    fs::write(run.join("best.onnx"), b"model").unwrap();
    storage::write_job(&dir, &python).unwrap();
    assert!(!python.view(&dir).has_onnx);
    assert!(storage::latest_successful_model(&dir, Trainer::Burn, &project.id).is_err());
    fs::write(run.join("best.onnx.json"), b"{}").unwrap();
    let mut burn = python.clone();
    burn.id = id(501);
    burn.backend = Trainer::Burn;
    burn.created_at += 1;
    let native_run = runs.join(&burn.id);
    fs::create_dir(&native_run).unwrap();
    fs::write(native_run.join("best.bpk"), b"burn").unwrap();
    storage::write_job(&dir, &burn).unwrap();
    let jobs = Jobs::default();
    let list = jobs.list(&dir).await.unwrap();
    assert_eq!(list["jobs"][0]["backend"], "burn");
    assert_eq!(list["jobs"][1]["hasOnnx"], true);
    assert_eq!(
        jobs.model(&dir, &burn.id, false).await.unwrap(),
        native_run.join("best.bpk")
    );
    assert!(jobs.model(&dir, &burn.id, true).await.is_err());
    let archive = jobs
        .deployment(dir.clone(), project.id.clone(), burn.id.clone())
        .await
        .unwrap();
    let mut zip = zip::ZipArchive::new(archive).unwrap();
    let files = zip.file_names().map(str::to_string).collect::<Vec<_>>();
    assert_eq!(files.len(), 4);
    assert!(files.iter().all(|name| !name.contains(&project.id)
        && !name.ends_with("input.json")
        && !name.ends_with(".jpg")));
    let metadata = files
        .iter()
        .find(|name| name.ends_with("/project.json"))
        .unwrap();
    let deployed: Project = serde_json::from_reader(zip.by_name(metadata).unwrap()).unwrap();
    assert_ne!(deployed.id, project.id);
    assert_eq!(deployed.classes, burn.classes);
    assert!(deployed.images.is_empty());
    let job = files
        .iter()
        .find(|name| name.ends_with("/job.json"))
        .unwrap();
    let deployed_job: StoredJob = serde_json::from_reader(zip.by_name(job).unwrap()).unwrap();
    assert_eq!(deployed.id, deployed_job.project_id);
    assert_eq!(deployed_job.backend, Trainer::Burn);
    // Existence is reported without hashing every model at list time. Download
    // and inference must reject the invalid manifest.
    assert!(jobs.model(&dir, &python.id, true).await.is_err());
    assert!(jobs
        .deployment(dir.clone(), project.id.clone(), python.id.clone())
        .await
        .is_err());
    assert!(jobs
        .deployment(dir.clone(), id(908), burn.id.clone())
        .await
        .is_err());
    assert_eq!(
        storage::latest_successful_model(&dir, Trainer::Python, &project.id).unwrap(),
        run.join("best.pt")
    );
    let mut opts = options("previous");
    opts.backend = Trainer::Burn;
    let mut next = burn.clone();
    next.id = id(502);
    let next = storage::prepare_training_run(&dir, &plan, &opts, next).unwrap();
    let input: Value =
        serde_json::from_slice(&fs::read(runs.join(next.id).join("input.json")).unwrap()).unwrap();
    assert_eq!(
        Path::new(input["previous"].as_str().unwrap()),
        native_run.join("best.bpk")
    );
    storage::cleanup_terminal_run(&dir, &burn.id, false).unwrap();
    assert!(!native_run.join("best.bpk").exists());
    storage::cleanup_terminal_run(&dir, &python.id, false).unwrap();
    assert!(!run.join("best.onnx").exists() && !run.join("best.onnx.json").exists());
}

#[test]
fn train_plan_filters_unreviewed_and_requires_train_targets() {
    let fixture = project(vec![
        sample(1, "alpha", true, vec![label(0)]),
        sample(2, "beta", true, vec![]),
        sample(3, "gamma", false, vec![label(1)]),
    ]);
    let val_groups = validation_groups(&fixture);
    assert_eq!(val_groups, vec!["beta"]);
    let plan = validate::build_train_plan(&fixture, val_groups).unwrap();
    assert_eq!(plan.train_count, 1);
    assert_eq!(plan.val_count, 1);
    assert_eq!(plan.reviewed_project["images"].as_array().unwrap().len(), 2);

    let one_group = project(vec![
        sample(1, "same", true, vec![label(0)]),
        sample(2, "same", true, vec![label(0)]),
    ]);
    assert!(validate::build_train_plan(&one_group, Vec::new()).is_err());

    let no_train_target = project(vec![
        sample(1, "alpha", true, vec![]),
        sample(2, "beta", true, vec![label(0)]),
    ]);
    assert!(validate::build_train_plan(&no_train_target, vec!["beta".to_string()]).is_err());
}

#[test]
fn storage_freezes_only_reviewed_images_and_writes_input() {
    let temp = tempfile::tempdir().unwrap();
    let project = training_fixture(temp.path());
    let dir = temp.path().join("project");
    let val_groups = validation_groups(&project);
    let plan = validate::build_train_plan(&project, val_groups).unwrap();
    let record =
        storage::prepare_training_run(&dir, &plan, &options("scratch"), stored_job(&project, 5))
            .unwrap();

    assert_eq!(record.status, JobStatus::Queued);
    let run_dir = storage::run_dir(&dir, &record.id).unwrap();
    let mut names = fs::read_dir(run_dir.join("images"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
        .collect::<Vec<_>>();
    names.sort();
    assert_eq!(
        names,
        vec![format!("{}.jpg", id(1)), format!("{}.jpg", id(2))]
    );

    let input: Value =
        serde_json::from_slice(&fs::read(run_dir.join("input.json")).unwrap()).unwrap();
    assert_eq!(input["project"]["images"].as_array().unwrap().len(), 2);
    assert_eq!(input["valGroups"], json!(["beta"]));
    assert_eq!(input["options"]["base"], "scratch");
    assert!(input.get("previous").is_none());

    let view = serde_json::to_value(record.view(&dir)).unwrap();
    assert!(view.get("classes").is_none());
    assert_eq!(view["trainCount"], 1);
    assert_eq!(view["valCount"], 1);
    assert_eq!(view["hasModel"], false);
}

#[test]
fn previous_base_uses_latest_successful_model_only() {
    let temp = tempfile::tempdir().unwrap();
    let project = training_fixture(temp.path());
    let dir = temp.path().join("project");
    let val_groups = validation_groups(&project);
    let plan = validate::build_train_plan(&project, val_groups).unwrap();
    let mut record =
        storage::prepare_training_run(&dir, &plan, &options("scratch"), stored_job(&project, 5))
            .unwrap();
    let run_dir = storage::run_dir(&dir, &record.id).unwrap();
    fs::write(run_dir.join("best.pt"), b"fake-model").unwrap();

    record.status = JobStatus::Succeeded;
    storage::write_job(&dir, &record).unwrap();
    let latest = storage::latest_successful_model(&dir, record.backend, &project.id).unwrap();
    assert!(latest.ends_with(Path::new("runs").join(&record.id).join("best.pt")));

    let mut next = stored_job(&project, 5);
    next.id = id(501);
    let next_record =
        storage::prepare_training_run(&dir, &plan, &options("previous"), next).unwrap();
    let next_dir = storage::run_dir(&dir, &next_record.id).unwrap();
    let input: Value =
        serde_json::from_slice(&fs::read(next_dir.join("input.json")).unwrap()).unwrap();
    assert_eq!(
        Path::new(input["previous"].as_str().unwrap()),
        latest.as_path()
    );
}

#[test]
fn image_source_rejects_ids_that_look_like_paths() {
    let temp = tempfile::tempdir().unwrap();
    let project = training_fixture(temp.path());
    let dir = temp.path().join("project");
    assert!(storage::image_source(&dir, "../project/images").is_err());
    assert!(storage::image_source(&dir, &project.images[0].id).is_ok());
}

#[test]
fn frame_must_be_strict_base64_jpeg() {
    let bytes = [0xFF, 0xD8, 0xFF, 0xE0, 0x12, 0x34];
    let encoded = STANDARD.encode(bytes);
    assert_eq!(validate::decode_jpeg_frame(&encoded).unwrap(), bytes);
    assert!(validate::decode_jpeg_frame("not base64").is_err());
    assert!(validate::decode_jpeg_frame(&STANDARD.encode([0x89, b'P', b'N', b'G'])).is_err());

    let project = project(vec![sample(1, "alpha", true, Vec::new())]);
    let mut body = json!({
        "modelId": id(500),
        "imageId": id(1),
        "ocr": true,
        "confidence": 0.4,
        "roi": {"x": 0.5, "y": 0.5, "w": 0.2, "h": 0.2},
    });
    assert!(validate::parse_infer_body(body.clone(), &project).is_ok());
    body["frame"] = json!(encoded);
    assert!(validate::parse_infer_body(body.clone(), &project).is_err());
    body.as_object_mut().unwrap().remove("imageId");
    assert!(validate::parse_infer_body(body, &project).is_ok());

    let no_task = json!({"ocr": false, "confidence": 0.5, "frame": encoded});
    assert!(validate::parse_infer_body(no_task, &project).is_err());
    let bad_roi = json!({
        "ocr": true,
        "confidence": 0.5,
        "frame": encoded,
        "roi": {"x": 0.1, "y": 0.5, "w": 0.4, "h": 0.2},
    });
    assert!(validate::parse_infer_body(bad_roi, &project).is_err());
}

#[test]
fn observation_second_pass_blocks_verification_and_bad_coordinates() {
    let classes = vec!["player".to_string(), "verification_required".to_string()];
    let normal = json!({
        "detections": [{
            "classId": 0, "x": 0.5, "y": 0.5, "w": 0.2, "h": 0.3, "confidence": 0.9
        }],
        "texts": [],
        "latencyMs": 12,
        "blocked": false,
    });
    let parsed = validate::parse_observation(normal, &classes, true, 15).unwrap();
    assert_eq!(parsed["latencyMs"], 15);
    assert_eq!(parsed["blocked"], false);
    assert_eq!(parsed["detections"].as_array().unwrap().len(), 1);

    let verification = json!({
        "detections": [{
            "classId": 1, "x": 0.5, "y": 0.5, "w": 0.2, "h": 0.3, "confidence": 0.9
        }],
        "texts": [],
        "blocked": false,
    });
    let blocked = validate::parse_observation(verification, &classes, true, 10).unwrap();
    assert_eq!(blocked["blocked"], true);
    assert!(blocked["detections"].as_array().unwrap().is_empty());
    assert!(blocked["texts"].as_array().unwrap().is_empty());

    let captcha = json!({
        "detections": [],
        "texts": [{
            "text": "请输入验证码", "confidence": 0.9,
            "x": 0.5, "y": 0.5, "w": 0.3, "h": 0.1
        }],
        "blocked": false,
    });
    let blocked = validate::parse_observation(captcha, &[], false, 8).unwrap();
    assert_eq!(blocked["blocked"], true);
    assert!(blocked["texts"].as_array().unwrap().is_empty());

    let bad_box = json!({
        "detections": [{
            "classId": 0, "x": 0.99, "y": 0.5, "w": 0.3, "h": 0.2, "confidence": 0.9
        }],
        "texts": [],
        "blocked": false,
    });
    assert!(validate::parse_observation(bad_box, &classes, true, 1).is_err());
}

#[tokio::test]
async fn bounded_line_reader_enforces_limit() {
    let input = b"one\n\nthree\r\n";
    let mut reader = BufReader::new(&input[..]);
    assert_eq!(
        process::read_bounded_line(&mut reader, 8).await.unwrap(),
        Some(b"one".to_vec())
    );
    assert_eq!(
        process::read_bounded_line(&mut reader, 8).await.unwrap(),
        Some(Vec::new())
    );
    assert_eq!(
        process::read_first_nonempty_line(&mut reader, 8)
            .await
            .unwrap(),
        Some(b"three".to_vec())
    );

    let oversized = [b'x'; 16];
    let mut reader = BufReader::new(&oversized[..]);
    let error = process::read_bounded_line(&mut reader, 8)
        .await
        .unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
}

#[tokio::test]
async fn list_recovers_stale_active_job_and_model_requires_success() {
    let temp = tempfile::tempdir().unwrap();
    let project = training_fixture(temp.path());
    let dir = temp.path().join("project");
    let plan = validate::build_train_plan(&project, validation_groups(&project)).unwrap();
    let record =
        storage::prepare_training_run(&dir, &plan, &options("scratch"), stored_job(&project, 5))
            .unwrap();
    let jobs = Jobs::default();
    assert!(!jobs.busy(&dir).await);

    let listed = jobs.list(&dir).await.unwrap();
    assert_eq!(listed["jobs"][0]["id"], record.id);
    assert_eq!(listed["jobs"][0]["status"], "failed");
    assert!(listed["jobs"][0]["message"]
        .as_str()
        .unwrap()
        .contains("服务重启"));
    assert!(!storage::run_dir(&dir, &record.id)
        .unwrap()
        .join("images")
        .exists());

    let mut succeeded = record.clone();
    succeeded.status = JobStatus::Succeeded;
    storage::write_job(&dir, &succeeded).unwrap();
    assert!(matches!(
        jobs.model(&dir, &record.id, false).await,
        Err(CoreError::NotFound(_))
    ));
    let model_path = storage::run_dir(&dir, &record.id).unwrap().join("best.pt");
    fs::write(&model_path, b"model").unwrap();
    assert_eq!(
        jobs.model(&dir, &record.id, false).await.unwrap(),
        model_path
    );

    let cancelled = jobs.cancel(&dir, &record.id).await.unwrap();
    assert_eq!(cancelled["status"], "succeeded");
    assert_eq!(cancelled["hasModel"], true);
}

#[tokio::test]
async fn cancel_marks_inactive_queued_job_cancelled() {
    let temp = tempfile::tempdir().unwrap();
    let project = training_fixture(temp.path());
    let dir = temp.path().join("project");
    let plan = validate::build_train_plan(&project, validation_groups(&project)).unwrap();
    let record =
        storage::prepare_training_run(&dir, &plan, &options("scratch"), stored_job(&project, 5))
            .unwrap();
    let jobs = Jobs::default();
    let cancelled = jobs.cancel(&dir, &record.id).await.unwrap();
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(cancelled["hasModel"], false);
    assert!(!storage::run_dir(&dir, &record.id)
        .unwrap()
        .join("images")
        .exists());
}

#[test]
fn terminal_cleanup_keeps_only_small_result_artifacts() {
    let temp = tempfile::tempdir().unwrap();
    let project = training_fixture(temp.path());
    let dir = temp.path().join("project");
    let plan = validate::build_train_plan(&project, validation_groups(&project)).unwrap();
    let record =
        storage::prepare_training_run(&dir, &plan, &options("scratch"), stored_job(&project, 5))
            .unwrap();
    let run_dir = storage::run_dir(&dir, &record.id).unwrap();
    fs::write(run_dir.join("best.pt"), b"model").unwrap();
    fs::write(run_dir.join("data.yaml"), b"data").unwrap();
    fs::write(run_dir.join("metrics.json"), b"{}").unwrap();
    fs::write(run_dir.join(".data.yaml.1.tmp"), b"tmp").unwrap();
    let staging = run_dir.join(format!(".onnx-export-179.{}.tmp", id(3)));
    fs::create_dir(&staging).unwrap();
    fs::write(staging.join("best.pt"), b"staged weights").unwrap();
    fs::create_dir_all(run_dir.join("train").join("images")).unwrap();
    fs::create_dir_all(run_dir.join("val").join("labels")).unwrap();
    fs::create_dir_all(run_dir.join("training").join("run").join("weights")).unwrap();
    fs::write(
        run_dir
            .join("training")
            .join("run")
            .join("weights")
            .join("last.pt"),
        b"checkpoint",
    )
    .unwrap();
    fs::create_dir_all(run_dir.join(".ultralytics-config")).unwrap();

    storage::cleanup_terminal_run(&dir, &record.id, true).unwrap();
    let mut remaining = fs::read_dir(&run_dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
        .collect::<Vec<_>>();
    remaining.sort();
    assert_eq!(
        remaining,
        vec!["best.pt", "input.json", "job.json", "metrics.json"]
    );

    fs::create_dir_all(run_dir.join("train")).unwrap();
    fs::write(run_dir.join("best.pt"), b"model").unwrap();
    storage::cleanup_terminal_run(&dir, &record.id, false).unwrap();
    let mut remaining = fs::read_dir(&run_dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
        .collect::<Vec<_>>();
    remaining.sort();
    assert_eq!(remaining, vec!["input.json", "job.json", "metrics.json"]);
}

#[tokio::test]
async fn full_queue_rejects_before_preparing_snapshot() {
    let temp = tempfile::tempdir().unwrap();
    let project = training_fixture(temp.path());
    let dir = temp.path().join("project");
    let jobs = Jobs::default();
    {
        let mut active = jobs
            .inner
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for index in 0..super::MAX_ACTIVE_JOBS {
            active.insert(
                JobKey {
                    dir: dir.clone(),
                    job_id: id(1000 + index as u32),
                },
                std::sync::Arc::new(ActiveJob::new(CancellationToken::new())),
            );
        }
    }
    let result = jobs
        .start(
            &dir,
            &project,
            train_body(project.revision),
            CancellationToken::new(),
        )
        .await;
    assert!(matches!(result, Err(CoreError::Conflict(_))));
    assert!(!dir.join("runs").exists());
}
