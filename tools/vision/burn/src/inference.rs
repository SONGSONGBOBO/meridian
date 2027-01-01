use std::{
    io::{self, BufRead, Read},
    path::{Path, PathBuf},
    time::{Instant, SystemTime},
};

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageFormat, Rgb, RgbImage};
use montgomery::{
    Detection, ModelId, ModelTask, PredictOptions, Predictor, default_wgpu_device,
    training::data::{
        VisionSample,
        augmentation::{AugSample, letterbox},
    },
};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;

use crate::contract::{
    MAX_FRAME_BASE64_CHARS, MAX_IMAGE_BYTES, NormalizedBox, decode_image, model_metadata,
    parse_object, read_file, validate_classes,
};
use crate::{emit, emit_error, gpu};

const MAX_REQUEST_BYTES: usize = MAX_FRAME_BASE64_CHARS + 64 * 1024;
const MAX_DETECTIONS: usize = 300;
const SAFETY_CONFIDENCE: f64 = 0.1;
const BLOCK_REASON: &str = "检测到验证挑战，已暂停并交由人工处理";

#[derive(Deserialize)]
struct Request {
    model: PathBuf,
    classes: Vec<String>,
    #[serde(default, deserialize_with = "present_field")]
    image: Option<Option<PathBuf>>,
    #[serde(default, deserialize_with = "present_field")]
    frame: Option<Option<String>>,
    ocr: bool,
    confidence: f64,
    #[serde(default, deserialize_with = "present_field")]
    roi: Option<Option<NormalizedBox>>,
    #[serde(default)]
    warmup: bool,
}

// A null image, frame, or ROI is still a supplied field in a warmup request.
fn present_field<'de, D, T>(deserializer: D) -> std::result::Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(PartialEq)]
struct CacheKey {
    path: PathBuf,
    bytes: u64,
    modified: SystemTime,
    created: Option<SystemTime>,
}

struct CachedModel {
    key: CacheKey,
    predictor: Predictor,
    challenge_classes: Vec<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NormalizedDetection {
    class_id: usize,
    #[serde(flatten)]
    bounds: NormalizedBox,
    confidence: f64,
}

#[derive(Clone, Copy)]
struct FrameGeometry {
    offset: [f64; 2],
    extent: [f64; 2],
}

impl FrameGeometry {
    fn source(size: [u32; 2]) -> Self {
        Self {
            offset: [0.0, 0.0],
            extent: size.map(f64::from),
        }
    }
}

pub fn serve() -> Result<()> {
    gpu::configure_inference()?;
    let mut input = io::stdin().lock();
    let mut line = Vec::new();
    let mut cache = None;
    loop {
        line.clear();
        if (&mut input)
            .take(MAX_REQUEST_BYTES as u64 + 1)
            .read_until(b'\n', &mut line)?
            == 0
        {
            return Ok(());
        }
        if line.len() > MAX_REQUEST_BYTES {
            if emit_error("单次推理请求超过大小上限").is_err() {
                return Ok(());
            }
            if !line.ends_with(b"\n") {
                input.skip_until(b'\n')?;
            }
            continue;
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let result = match infer(&line, &mut cache) {
            Ok(response) => emit(&response),
            Err(error) => emit_error(&format!("{error:#}")),
        };
        if result.is_err() {
            return Ok(());
        }
    }
}

fn infer(line: &[u8], cache: &mut Option<CachedModel>) -> Result<Value> {
    let started = Instant::now();
    let request: Request = parse_object(line)?;
    request.validate()?;
    let metadata = model_metadata(&request.model)?;
    let image = (!request.warmup)
        .then(|| request.load_image())
        .transpose()?;
    let floor = request.confidence.min(SAFETY_CONFIDENCE) as f32;
    let key = CacheKey {
        path: request.model,
        bytes: metadata.len(),
        modified: metadata.modified()?,
        created: metadata.created().ok(),
    };
    if cache
        .as_ref()
        .is_none_or(|entry| entry.key != key || entry.predictor.options().confidence > floor)
    {
        *cache = Some(CachedModel::load(key, &request.classes, floor)?);
    }
    let model = cache.as_ref().context("模型缓存未初始化")?;
    ensure!(
        model.predictor.class_names() == request.classes,
        "classes 必须和 Burnpack 的类别名称及顺序一致"
    );

    let side = model.predictor.input_size();
    let Some(image) = image else {
        let solid = DynamicImage::ImageRgb8(RgbImage::from_pixel(
            side as u32,
            side as u32,
            Rgb([114; 3]),
        ));
        drop(model.predictor.predict(&solid));
        return Ok(response(Vec::new(), started, None));
    };
    let square_side = (model.predictor.model_id() == ModelId::Yolo11N).then_some(side);
    let (image, geometry) = prepare_frame(image, square_side)?;
    let detections = model.predictor.predict(&image);
    observation(
        &detections,
        &request.classes,
        &model.challenge_classes,
        geometry,
        request.confidence,
        started,
    )
}

impl Request {
    fn validate(&self) -> Result<()> {
        ensure!(!self.ocr, "Burn worker 要求 ocr=false");
        ensure!(
            (0.0..=1.0).contains(&self.confidence),
            "confidence 必须在 0..1"
        );
        validate_classes(&self.classes)?;
        if self.warmup {
            ensure!(
                self.image.is_none() && self.frame.is_none() && self.roi.is_none(),
                "warmup 请求不能包含 image、frame 或 roi"
            );
        }
        if let Some(roi) = self.roi.flatten() {
            roi.checked().context("roi 无效")?;
        }
        Ok(())
    }

    fn load_image(&self) -> Result<DynamicImage> {
        let image = self.image.as_ref().and_then(Option::as_ref);
        let frame = self.frame.as_ref().and_then(Option::as_deref);
        match (image, frame) {
            (Some(path), None) => {
                ensure!(path.is_absolute(), "image 必须是绝对路径");
                let format = image_format(path)?;
                decode_image(&read_file(path, MAX_IMAGE_BYTES)?, format, None)
            }
            (None, Some(frame)) => {
                ensure!(
                    !frame.is_empty() && frame.len() <= MAX_FRAME_BASE64_CHARS,
                    "frame 为空或超过大小限制"
                );
                let bytes = STANDARD
                    .decode(frame)
                    .context("frame 必须是纯 base64 JPEG")?;
                ensure!(
                    !bytes.is_empty() && bytes.len() <= MAX_IMAGE_BYTES,
                    "frame 大小无效"
                );
                decode_image(&bytes, ImageFormat::Jpeg, None)
            }
            _ => bail!("image 与 frame 必须二选一"),
        }
    }
}

fn prepare_frame(
    image: DynamicImage,
    square_side: Option<usize>,
) -> Result<(DynamicImage, FrameGeometry)> {
    let source_size = [image.width(), image.height()];
    let Some(side) = square_side else {
        return Ok((image, FrameGeometry::source(source_size)));
    };
    // Use the same resize, rounding and square padding as native YOLO11n validation.
    let sample = AugSample::from_vision(
        VisionSample {
            image,
            targets: Vec::new(),
            image_id: String::new(),
            source_size,
        },
        0,
        side,
        false,
    )?;
    let sample = letterbox::apply(sample, letterbox::LetterBoxParams::validation(side))?;
    let mut pixels = sample.image.data().to_vec();
    for pixel in pixels.chunks_exact_mut(3) {
        pixel.swap(0, 2);
    }
    let image = RgbImage::from_raw(side as u32, side as u32, pixels)
        .context("验证预处理生成了无效的 RGB 图像")?;
    let [sx, sy] = sample.geometry.ratio.map(f64::from);
    let [width, height] = source_size.map(f64::from);
    let geometry = FrameGeometry {
        offset: sample.geometry.pad.map(f64::from),
        extent: [width * sx, height * sy],
    };
    Ok((DynamicImage::ImageRgb8(image), geometry))
}

fn image_format(path: &Path) -> Result<ImageFormat> {
    let suffix = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    match suffix.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => Ok(ImageFormat::Jpeg),
        "png" => Ok(ImageFormat::Png),
        _ => bail!("image 后缀必须是 .jpg、.jpeg 或 .png"),
    }
}

impl CachedModel {
    fn load(key: CacheKey, classes: &[String], floor: f32) -> Result<Self> {
        let id = ModelId::from_burnpack(&key.path)
            .map_err(anyhow::Error::from_boxed)
            .context("无法读取 Burnpack 模型类型")?;
        ensure!(
            id.task() == ModelTask::Detection,
            "Burnpack 必须是目标检测模型"
        );
        let options = PredictOptions {
            confidence: floor,
            ..Default::default()
        };
        let predictor =
            Predictor::with_options_on_device(&key.path, default_wgpu_device().0, options)
                .map_err(anyhow::Error::from_boxed)
                .context("无法加载 Burnpack 权重")?;
        ensure!(predictor.model_id() == id, "模型在加载时发生变更");
        ensure!(
            predictor.class_names() == classes,
            "classes 必须和 Burnpack 的类别名称及顺序一致"
        );
        let size = predictor.input_size();
        ensure!(
            (32..=1280).contains(&size) && size.is_multiple_of(32),
            "Burnpack 输入尺寸无效"
        );
        let challenge_classes = classes
            .iter()
            .map(|name| is_verification_class(name))
            .collect();
        Ok(Self {
            key,
            predictor,
            challenge_classes,
        })
    }
}

fn is_verification_class(name: &str) -> bool {
    let compact: String = name
        .nfkc()
        .flat_map(char::to_lowercase)
        .filter(|c| c.is_alphanumeric())
        .collect();
    compact.contains("验证")
        || compact.contains("captcha")
        || matches!(
            compact.as_str(),
            "verificationrequired"
                | "verificationchallenge"
                | "verification"
                | "verify"
                | "humanverification"
                | "securityverification"
                | "securitychallenge"
                | "botcheck"
                | "robotcheck"
                | "antibot"
        )
        || compact.contains("verification")
            && ["required", "challenge", "human", "security", "bot"]
                .into_iter()
                .any(|word| compact.contains(word))
}

fn observation(
    candidates: &[Detection],
    classes: &[String],
    challenge_classes: &[bool],
    geometry: FrameGeometry,
    confidence: f64,
    started: Instant,
) -> Result<Value> {
    let floor = confidence.min(SAFETY_CONFIDENCE);
    for candidate in candidates {
        let class = classes
            .get(candidate.class_id)
            .context("模型返回了未知类别")?;
        ensure!(
            class == &candidate.class_name,
            "模型返回的类别名称与类别编号不一致"
        );
        let score = f64::from(candidate.confidence);
        ensure!((0.0..=1.0).contains(&score), "模型返回的置信度无效");
        if score >= floor && challenge_classes[candidate.class_id] {
            return Ok(response(Vec::new(), started, Some(BLOCK_REASON)));
        }
    }

    let mut detections = Vec::new();
    let [left, top] = geometry.offset;
    let [width, height] = geometry.extent;
    for candidate in candidates {
        let score = f64::from(candidate.confidence);
        if score < confidence {
            continue;
        }
        let edges = [
            (f64::from(candidate.xmin) - left) / width,
            (f64::from(candidate.ymin) - top) / height,
            (f64::from(candidate.xmax) - left) / width,
            (f64::from(candidate.ymax) - top) / height,
        ];
        ensure!(
            edges.iter().all(|edge| edge.is_finite()),
            "模型返回的检测框无效"
        );
        let Some(NormalizedBox { x, y, w, h }) = NormalizedBox::from_edges(edges) else {
            continue;
        };
        detections.push(NormalizedDetection {
            class_id: candidate.class_id,
            bounds: NormalizedBox { x, y, w, h },
            confidence: score,
        });
        if detections.len() == MAX_DETECTIONS {
            break;
        }
    }
    Ok(response(detections, started, None))
}

fn response(detections: Vec<NormalizedDetection>, started: Instant, reason: Option<&str>) -> Value {
    let mut output = json!({
        "detections": detections,
        "texts": [],
        "latencyMs": started.elapsed().as_millis(),
        "blocked": reason.is_some()
    });
    if let Some(reason) = reason {
        output["reason"] = json!(reason);
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detection(class_id: usize, class_name: &str, confidence: f32) -> Detection {
        Detection {
            class_id,
            class_name: class_name.into(),
            confidence,
            xmin: 16.0,
            ymin: 8.0,
            xmax: 80.0,
            ymax: 24.0,
        }
    }

    #[test]
    fn challenge_below_display_threshold_clears_all_results() -> Result<()> {
        let class = "Ｖｅｒｉｆｉｃａｔｉｏｎ_Required";
        assert!(is_verification_class(class));
        assert!(is_verification_class("人机验证"));
        assert!(!is_verification_class("player"));
        let classes = ["player".to_owned(), class.to_owned()];
        let ordinary = detection(0, "player", 0.95);
        for (request_floor, challenge_score) in [(0.8, 0.12), (0.03, 0.05)] {
            let result = observation(
                &[ordinary.clone(), detection(1, class, challenge_score)],
                &classes,
                &[false, true],
                FrameGeometry::source([64, 32]),
                request_floor,
                Instant::now(),
            )?;
            assert_eq!(result["blocked"], true);
            assert_eq!(result["detections"], json!([]));
            assert_eq!(result["texts"], json!([]));
        }
        let result = observation(
            &[ordinary, detection(1, class, 0.08)],
            &classes,
            &[false, true],
            FrameGeometry::source([64, 32]),
            0.8,
            Instant::now(),
        )?;
        assert_eq!(result["blocked"], false);
        assert_eq!(result["detections"][0]["x"], 0.625);
        assert_eq!(result["detections"][0]["w"], 0.75);
        assert_eq!(result["detections"][0]["classId"], 0);
        Ok(())
    }

    #[test]
    fn warmup_rejects_any_frame_image_or_roi_field() -> Result<()> {
        let warmup = json!({
            "warmup": true, "model": "model.bpk", "classes": ["player"],
            "confidence": 0.3, "ocr": false
        });
        let request: Request = parse_object(&serde_json::to_vec(&warmup)?)?;
        request.validate()?;
        for field in ["frame", "image", "roi"] {
            let mut mixed = warmup.clone();
            mixed[field] = Value::Null;
            let request: Request = parse_object(&serde_json::to_vec(&mixed)?)?;
            assert!(request.validate().is_err());
        }
        let result = response(Vec::new(), Instant::now(), None);
        assert_eq!(result["blocked"], false);
        assert_eq!(result["detections"], json!([]));
        assert_eq!(result["texts"], json!([]));
        assert!(result["latencyMs"].is_u64());
        Ok(())
    }

    #[test]
    fn yolo11n_square_validation_canvas_projects_back_to_source_image() -> Result<()> {
        let image = DynamicImage::ImageRgb8(RgbImage::from_pixel(640, 360, Rgb([21, 65, 93])));
        let (square, geometry) = prepare_frame(image, Some(320))?;
        assert_eq!([square.width(), square.height()], [320, 320]);
        assert_eq!(geometry.offset, [0.0, 70.0]);
        assert_eq!(geometry.extent, [320.0, 180.0]);
        assert_eq!(square.as_rgb8().unwrap().get_pixel(0, 69), &Rgb([114; 3]));
        assert_eq!(
            square.as_rgb8().unwrap().get_pixel(0, 70),
            &Rgb([21, 65, 93])
        );
        let raw = Detection {
            xmin: 80.0,
            ymin: 115.0,
            xmax: 240.0,
            ymax: 205.0,
            ..detection(0, "player", 0.9)
        };
        let result = observation(
            &[raw],
            &["player".to_owned()],
            &[false],
            geometry,
            0.3,
            Instant::now(),
        )?;
        for key in ["x", "y", "w", "h"] {
            assert_eq!(result["detections"][0][key], 0.5);
        }
        Ok(())
    }
}
