use std::{
    env,
    fs::{self, File},
    io::{self, BufRead, BufReader, ErrorKind, Seek, SeekFrom},
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use montgomery::{
    ModelId,
    training::{
        automatic_worker_count,
        runtime::{TrainingInitialization, TrainingRequest, train},
    },
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    contract::{ensure_directory, model_metadata},
    dataset::{self, Base, TrainingInput},
    emit, gpu,
};

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Metrics {
    #[serde(rename(deserialize = "map_50"))]
    map50: f64,
    #[serde(rename(deserialize = "map_50_95"))]
    map5095: f64,
    precision: f64,
    recall: f64,
}

#[derive(Deserialize)]
struct ValidationEvent {
    epoch: usize,
    metrics: DetectionValidation,
}

#[derive(Deserialize)]
struct DetectionValidation {
    box_metrics: Metrics,
}

#[derive(Deserialize)]
struct RunSummary {
    epochs_completed: usize,
    best_epoch: usize,
}

struct Progress {
    offset: u64,
    metrics: Vec<Metrics>,
    epochs: usize,
}

pub fn run() -> Result<()> {
    let cwd = env::current_dir()?.canonicalize()?;
    let input = TrainingInput::load(&cwd)?;
    let initialization = initialization(&input)?;
    let training_dir = cwd.join("training");
    ensure_directory(&training_dir)?;
    let workspace = tempfile::Builder::new()
        .prefix("burn-")
        .tempdir_in(&training_dir)?;
    let manifest = dataset::prepare(&input, &cwd, workspace.path())?;
    gpu::configure_training(workspace.path())?;
    let workspace = workspace.keep();
    let run_root = workspace.join("runs");
    let options = input.options;
    let request = TrainingRequest {
        initialization,
        data: Some(manifest),
        epochs: options.epochs,
        learning_rate: None,
        batch_size: options.batch,
        accumulation: 1,
        workers: automatic_worker_count(),
        prefetch: 2,
        image_size: Some(options.imgsz),
        point_stride: None,
        train_backbone: None,
        seed: 0,
        run_root: run_root.clone(),
        name: "meridian".into(),
        dry_run: false,
        val_confidence: None,
        val_iou: None,
        point_radius: None,
        max_detections: None,
        validation_enabled: true,
        export_artifacts: true,
        checkpoint_interval: 10,
    };
    let mut progress = Progress {
        offset: 0,
        metrics: Vec::new(),
        epochs: options.epochs,
    };
    let run = thread::scope(|scope| {
        let worker = scope.spawn(move || train(request));
        let mut log = None;
        while !worker.is_finished() {
            if let Err(error) = progress.poll(&run_root, &mut log) {
                eprintln!("读取训练实时进度失败: {error:#}");
                break;
            }
            thread::sleep(Duration::from_millis(250));
        }
        worker
            .join()
            .map_err(|_| anyhow::anyhow!("Montgomery 训练线程异常终止"))?
            .map_err(anyhow::Error::from_boxed)
            .context("Montgomery WGPU 训练失败")
    })?;

    progress.read_new(&run.join("validation.jsonl"))?;
    let summary: RunSummary = serde_json::from_reader(File::open(run.join("summary.json"))?)?;
    ensure!(
        summary.epochs_completed == progress.metrics.len()
            && (1..=summary.epochs_completed).contains(&summary.best_epoch),
        "训练摘要与验证轮数不一致"
    );
    let metrics = progress.metrics[summary.best_epoch - 1];
    publish(
        &run.join("exports/best.bpk"),
        &workspace,
        &cwd.join("best.bpk"),
    )?;
    emit(&json!({
        "event": "done",
        "epoch": summary.epochs_completed,
        "metrics": metrics,
        "message": format!(
            "训练完成，共 {} 轮，已保存第 {} 轮的最佳模型",
            summary.epochs_completed, summary.best_epoch
        )
    }))
}

fn initialization(input: &TrainingInput) -> Result<TrainingInitialization> {
    let weights = match input.options.base {
        Base::Scratch => return Ok(TrainingInitialization::Scratch(ModelId::Yolo11N)),
        Base::Previous => input
            .previous
            .clone()
            .context("previous 模式缺少 previous 权重路径")?,
        Base::Pretrained => env::var_os("MERIDIAN_VISION_BURN_WEIGHTS")
            .map(PathBuf::from)
            .context("pretrained 模式需要 MERIDIAN_VISION_BURN_WEIGHTS")?,
    };
    model_metadata(&weights)?;
    let model_id = ModelId::from_burnpack(&weights)
        .map_err(anyhow::Error::from_boxed)
        .context("无法读取训练基座的 Burnpack 类型")?;
    ensure!(
        model_id == ModelId::Yolo11N,
        "训练基座必须是 YOLO11n 检测模型"
    );
    Ok(TrainingInitialization::Pretrained(weights))
}

impl Progress {
    fn poll(&mut self, run_root: &Path, log: &mut Option<PathBuf>) -> Result<()> {
        if log.is_none() {
            match fs::read_dir(run_root.join("detect")) {
                Ok(mut entries) => {
                    if let Some(entry) = entries.next().transpose()? {
                        *log = Some(entry.path().join("validation.jsonl"));
                    }
                }
                Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
                Err(error) => return Err(error.into()),
            }
        }
        if let Some(path) = log {
            self.read_new(path)?;
        }
        Ok(())
    }

    fn read_new(&mut self, path: &Path) -> Result<()> {
        let mut file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        file.seek(SeekFrom::Start(self.offset))?;
        let mut reader = BufReader::new(file);
        let mut line = Vec::new();
        loop {
            line.clear();
            let bytes = reader.read_until(b'\n', &mut line)?;
            // The trainer writes and flushes the newline after serializing the event.
            if bytes == 0 || !line.ends_with(b"\n") {
                return Ok(());
            }
            let event: ValidationEvent = serde_json::from_slice(&line)?;
            ensure!(
                event.epoch == self.metrics.len() + 1 && event.epoch <= self.epochs,
                "训练验证轮数不连续"
            );
            let metrics = event.metrics.box_metrics;
            ensure!(
                [
                    metrics.map50,
                    metrics.map5095,
                    metrics.precision,
                    metrics.recall
                ]
                .into_iter()
                .all(|value| (0.0..=1.0).contains(&value)),
                "训练验证指标超出范围"
            );
            emit(&json!({
                "event": "progress",
                "epoch": event.epoch,
                "metrics": metrics,
                "message": format!("第 {}/{} 轮完成", event.epoch, self.epochs)
            }))?;
            self.metrics.push(metrics);
            self.offset += bytes as u64;
        }
    }
}

fn publish(source: &Path, workspace: &Path, destination: &Path) -> Result<()> {
    let metadata = model_metadata(source)?;
    let id = ModelId::from_burnpack(source).map_err(anyhow::Error::from_boxed)?;
    ensure!(
        id == ModelId::Yolo11N,
        "训练产物不是有效的 YOLO11n Burnpack"
    );
    let mut temporary = tempfile::NamedTempFile::new_in(workspace)?;
    let copied = io::copy(&mut File::open(source)?, temporary.as_file_mut())?;
    ensure!(copied == metadata.len(), "复制 best.bpk 时大小不一致");
    temporary.as_file().sync_all()?;
    temporary
        .persist(destination)
        .context("无法原子发布 best.bpk")?;
    Ok(())
}
