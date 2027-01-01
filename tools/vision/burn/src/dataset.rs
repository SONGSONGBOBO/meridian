use std::{
    collections::HashSet,
    fmt::Write as _,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail, ensure};
use image::ImageFormat;
use serde::{Deserialize, Serialize};

use crate::contract::{
    MAX_IMAGE_BYTES, NormalizedBox, decode_image, parse_object, read_file, require_directory,
    validate_classes, validate_dimensions,
};

const MAX_INPUT_BYTES: usize = 64 * 1024 * 1024;
const MAX_SAMPLES: usize = 2000;
const MAX_BOXES_PER_SAMPLE: usize = 5000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrainingInput {
    project: Project,
    val_groups: Vec<String>,
    pub options: TrainOptions,
    pub previous: Option<PathBuf>,
}

#[derive(Deserialize)]
struct Project {
    classes: Vec<String>,
    images: Vec<Sample>,
}

#[derive(Deserialize)]
struct Sample {
    id: String,
    width: u32,
    height: u32,
    group: String,
    reviewed: bool,
    boxes: Vec<Label>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Label {
    class_id: usize,
    #[serde(flatten)]
    bounds: NormalizedBox,
}

#[derive(Deserialize)]
pub struct TrainOptions {
    pub epochs: usize,
    pub imgsz: usize,
    pub batch: usize,
    device: String,
    pub base: Base,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Base {
    Scratch,
    Previous,
    Pretrained,
}

impl TrainingInput {
    pub fn load(run_dir: &Path) -> Result<Self> {
        let input: Self = parse_object(&read_file(&run_dir.join("input.json"), MAX_INPUT_BYTES)?)
            .context("无法读取训练快照 input.json")?;
        input.options.validate()?;
        validate_classes(&input.project.classes)?;
        Ok(input)
    }
}

impl TrainOptions {
    fn validate(&self) -> Result<()> {
        ensure!((1..=500).contains(&self.epochs), "epochs 必须在 1..500");
        ensure!((1..=32).contains(&self.batch), "batch 必须在 1..32");
        ensure!(
            (128..=1280).contains(&self.imgsz) && self.imgsz.is_multiple_of(32),
            "imgsz 必须在 128..1280 且为 32 的倍数"
        );
        ensure!(self.device == "auto", "Burn worker 的 device 必须是 auto");
        Ok(())
    }
}

#[derive(Serialize)]
struct DataManifest<'a> {
    path: &'static str,
    train: &'static str,
    val: &'static str,
    nc: usize,
    names: &'a [String],
}

pub fn prepare(input: &TrainingInput, run_dir: &Path, workspace: &Path) -> Result<PathBuf> {
    let samples = &input.project.images;
    ensure!(
        (1..=MAX_SAMPLES).contains(&samples.len()),
        "训练样本数量超出限制"
    );
    let val_groups: HashSet<_> = input.val_groups.iter().map(String::as_str).collect();
    ensure!(
        !val_groups.is_empty() && val_groups.len() == input.val_groups.len(),
        "valGroups 不能为空或包含重复分组"
    );
    let mut seen_ids = HashSet::with_capacity(samples.len());
    let mut seen_val_groups = HashSet::with_capacity(val_groups.len());
    let mut has_train_labels = false;
    for sample in samples {
        sample.validate()?;
        ensure!(
            seen_ids.insert(sample.id.to_ascii_lowercase()),
            "重复样本: {}",
            sample.id
        );
        if val_groups.contains(sample.group.as_str()) {
            seen_val_groups.insert(sample.group.as_str());
        } else {
            has_train_labels |= !sample.boxes.is_empty();
        }
    }
    ensure!(
        seen_val_groups == val_groups,
        "valGroups 含有未出现在快照中的分组"
    );
    ensure!(has_train_labels, "训练集至少需要一个目标框");

    let sources = run_dir.join("images");
    require_directory(&sources)?;
    for split in ["train", "val"] {
        fs::create_dir_all(workspace.join(split).join("images"))?;
        fs::create_dir_all(workspace.join(split).join("labels"))?;
    }
    for sample in samples {
        let split = if val_groups.contains(sample.group.as_str()) {
            "val"
        } else {
            "train"
        };
        write_sample(
            sample,
            &sources,
            &workspace.join(split),
            input.project.classes.len(),
        )
        .with_context(|| format!("转换训练样本 {} 失败", sample.id))?;
    }

    let classes = &input.project.classes;
    let manifest = DataManifest {
        path: ".",
        train: "train/images",
        val: "val/images",
        nc: classes.len(),
        names: classes,
    };
    let path = workspace.join("data.yaml");
    fs::write(&path, serde_yaml::to_string(&manifest)?)?;
    Ok(path)
}

impl Sample {
    fn validate(&self) -> Result<()> {
        let id = self.id.as_bytes();
        ensure!(
            (1..=128).contains(&id.len())
                && id[0].is_ascii_alphanumeric()
                && id
                    .iter()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
            "样本 id 不合法"
        );
        ensure!(self.reviewed, "样本 {} 未审核", self.id);
        ensure!(
            !self.group.trim().is_empty()
                && self.group.chars().count() <= 256
                && !self
                    .group
                    .chars()
                    .any(|character| character.is_ascii_control()),
            "样本 {} 分组不合法",
            self.id
        );
        validate_dimensions(self.width, self.height)
            .with_context(|| format!("样本 {} 尺寸无效", self.id))?;
        ensure!(
            self.boxes.len() <= MAX_BOXES_PER_SAMPLE,
            "样本 {} 目标框过多",
            self.id
        );
        Ok(())
    }
}

fn write_sample(sample: &Sample, sources: &Path, split: &Path, class_count: usize) -> Result<()> {
    let mut labels = String::new();
    for label in &sample.boxes {
        ensure!(label.class_id < class_count, "classId 超出 classes 范围");
        let NormalizedBox { x, y, w, h } = label.bounds.checked()?;
        writeln!(labels, "{} {x} {y} {w} {h}", label.class_id)?;
    }

    let jpeg = sources.join(format!("{}.jpg", sample.id));
    let png = sources.join(format!("{}.png", sample.id));
    let (path, format) = match (exists(&jpeg)?, exists(&png)?) {
        (true, false) => (jpeg, ImageFormat::Jpeg),
        (false, true) => (png, ImageFormat::Png),
        (true, true) => bail!("同一训练样本同时有 JPG 与 PNG"),
        (false, false) => bail!("训练样本图片不存在"),
    };
    let bytes = read_file(&path, MAX_IMAGE_BYTES)?;
    decode_image(&bytes, format, Some((sample.width, sample.height)))?;
    let image_name = path.file_name().context("图片文件名无效")?;
    fs::write(split.join("images").join(image_name), bytes)?;
    fs::write(
        split.join("labels").join(format!("{}.txt", sample.id)),
        labels,
    )?;
    Ok(())
}

fn exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use montgomery::{
        dataset::manifest::DatasetManifest, training::data::loader::load_yolo_sample,
    };
    use serde_json::json;

    #[test]
    fn prepares_frozen_splits_and_keeps_negative_samples() -> Result<()> {
        let root = tempfile::tempdir()?;
        let sources = root.path().join("images");
        fs::create_dir(&sources)?;
        for id in ["positive", "negative", "holdout"] {
            image::RgbImage::new(64, 32).save(sources.join(format!("{id}.png")))?;
        }
        let input = json!({
            "project": {
                "classes": ["标记", "verification_required"],
                "images": [
                    {"id":"positive", "width":64, "height":32, "group":"z", "reviewed":true,
                     "boxes":[{"classId":1,"x":0.5,"y":0.5,"w":0.5,"h":0.5}]},
                    {"id":"negative", "width":64, "height":32, "group":"z", "reviewed":true, "boxes":[]},
                    {"id":"holdout", "width":64, "height":32, "group":"a", "reviewed":true, "boxes":[]}
                ]
            },
            "valGroups": ["a"],
            "options": {"backend":"burn", "epochs":1, "imgsz":128, "batch":1, "device":"auto", "base":"scratch"}
        });
        fs::write(root.path().join("input.json"), serde_json::to_vec(&input)?)?;
        let input = TrainingInput::load(root.path())?;
        let workspace = root.path().join("training");
        let manifest = DatasetManifest::load(prepare(&input, root.path(), &workspace)?)?;
        assert_eq!(manifest.class_names, ["标记", "verification_required"]);
        assert_eq!(manifest.train_images.len(), 2);
        assert_eq!(manifest.val_images.len(), 1);
        assert!(manifest.val_images[0].ends_with("holdout.png"));
        assert!(
            load_yolo_sample(&manifest, &manifest.val_images[0])?
                .targets
                .is_empty()
        );
        assert_eq!(
            fs::read_to_string(workspace.join("train/labels/negative.txt"))?,
            ""
        );
        assert_eq!(
            fs::read_to_string(workspace.join("train/labels/positive.txt"))?,
            "1 0.5 0.5 0.5 0.5\n"
        );
        Ok(())
    }
}
