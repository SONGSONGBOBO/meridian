use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use meridian_core::CoreError;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};

use super::super::dto::Project;
use super::model::Trainer;

pub(super) const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_OBSERVATION_ITEMS: usize = 1000;
const MAX_TEXT_CHARS: usize = 4096;
const MAX_MESSAGE_CHARS: usize = 1000;
const BOX_EPSILON: f64 = 1e-6;

#[derive(Clone, Debug)]
pub(super) struct TrainOptions {
    pub(super) backend: Trainer,
    pub(super) epochs: u32,
    pub(super) imgsz: u32,
    pub(super) batch: u32,
    pub(super) device: String,
    pub(super) base: String,
}

impl TrainOptions {
    pub(super) fn to_json(&self) -> Value {
        json!({
            "epochs": self.epochs,
            "imgsz": self.imgsz,
            "batch": self.batch,
            "device": self.device,
            "base": self.base,
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrainBody {
    #[serde(default)]
    backend: Trainer,
    revision: u64,
    epochs: u32,
    imgsz: u32,
    batch: u32,
    device: String,
    base: String,
}

#[derive(Clone, Debug)]
pub(super) struct TrainPlan {
    pub(super) project_id: String,
    pub(super) revision: u64,
    pub(super) classes: Vec<String>,
    pub(super) val_groups: Vec<String>,
    pub(super) train_count: u32,
    pub(super) val_count: u32,
    pub(super) reviewed_project: Value,
}

#[derive(Clone, Debug)]
pub(super) struct Roi {
    pub(super) x: f64,
    pub(super) y: f64,
    pub(super) w: f64,
    pub(super) h: f64,
}

impl Roi {
    pub(super) fn to_json(&self) -> Value {
        json!({"x": self.x, "y": self.y, "w": self.w, "h": self.h})
    }
}

#[derive(Clone, Debug)]
pub(super) struct InferRequest {
    pub(super) backend: InferBackend,
    pub(super) model_id: Option<String>,
    pub(super) image_id: Option<String>,
    pub(super) frame: Option<String>,
    pub(super) ocr: bool,
    pub(super) confidence: f64,
    pub(super) roi: Option<Roi>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum InferBackend {
    #[default]
    Auto,
    Python,
    Onnx,
    Burn,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InferBody {
    #[serde(default)]
    backend: InferBackend,
    #[serde(default)]
    model_id: Option<String>,
    #[serde(default)]
    image_id: Option<String>,
    #[serde(default)]
    frame: Option<String>,
    ocr: bool,
    confidence: f64,
    #[serde(default)]
    roi: Option<RoiBody>,
}

#[derive(Debug, Deserialize)]
struct RoiBody {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[derive(Clone, Debug)]
struct ParsedDetection {
    class_id: u32,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    confidence: f64,
}

#[derive(Clone, Debug)]
struct ParsedText {
    text: String,
    confidence: f64,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

pub(super) fn is_server_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(super) fn parse_train_body(
    body: Value,
    project: &Project,
) -> Result<(u64, TrainOptions), CoreError> {
    let body: TrainBody = serde_json::from_value(body)
        .map_err(|error| CoreError::bad_request(format!("训练参数无效：{error}")))?;
    if body.revision == 0 {
        return Err(CoreError::bad_request("项目版本无效"));
    }
    if !(1..=500).contains(&body.epochs) {
        return Err(CoreError::bad_request("训练轮数必须在 1 到 500 之间"));
    }
    if !(128..=1280).contains(&body.imgsz) || !body.imgsz.is_multiple_of(32) {
        return Err(CoreError::bad_request(
            "训练图像尺寸必须在 128 到 1280 之间且为 32 的倍数",
        ));
    }
    if !(1..=32).contains(&body.batch) {
        return Err(CoreError::bad_request("批大小必须在 1 到 32 之间"));
    }
    if !matches!(body.device.as_str(), "auto" | "cpu" | "0") {
        return Err(CoreError::bad_request("训练设备只能是 auto、cpu 或 0"));
    }
    if body.backend == Trainer::Burn && body.device != "auto" {
        return Err(CoreError::bad_request("Burn 训练只支持 auto 设备（WGPU）"));
    }
    if !matches!(body.base.as_str(), "scratch" | "pretrained" | "previous") {
        return Err(CoreError::bad_request(
            "训练基座只能是 scratch、pretrained 或 previous",
        ));
    }

    if body.revision != project.revision {
        return Err(CoreError::conflict("项目版本已变更，请刷新后重试"));
    }

    Ok((
        body.revision,
        TrainOptions {
            backend: body.backend,
            epochs: body.epochs,
            imgsz: body.imgsz,
            batch: body.batch,
            device: body.device,
            base: body.base,
        },
    ))
}

pub(super) fn build_train_plan(
    project: &Project,
    val_groups: Vec<String>,
) -> Result<TrainPlan, CoreError> {
    let mut raw = serde_json::to_value(project)
        .map_err(|error| CoreError::bad_request(format!("项目数据无法序列化：{error}")))?;
    let root = raw
        .as_object_mut()
        .ok_or_else(|| CoreError::bad_request("项目数据格式无效"))?;

    let project_id = root
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| is_server_id(id))
        .ok_or_else(|| CoreError::bad_request("项目编号无效"))?
        .to_string();
    let revision = root
        .get("revision")
        .and_then(Value::as_u64)
        .filter(|revision| *revision > 0)
        .ok_or_else(|| CoreError::bad_request("项目版本无效"))?;
    let classes = root
        .get("classes")
        .and_then(Value::as_array)
        .ok_or_else(|| CoreError::bad_request("项目类别列表无效"))?
        .iter()
        .map(|value| {
            value
                .as_str()
                .filter(|name| !name.trim().is_empty())
                .map(str::to_owned)
                .ok_or_else(|| CoreError::bad_request("项目包含无效类别名称"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut unique_classes = HashSet::new();
    if classes
        .iter()
        .any(|name| !unique_classes.insert(name.as_str()))
    {
        return Err(CoreError::bad_request("项目类别名称不能重复"));
    }

    let images = root
        .get_mut("images")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| CoreError::bad_request("项目图像列表无效"))?;

    let mut reviewed_groups = HashSet::new();
    let mut seen_sample_ids = HashSet::new();
    let mut train_images = 0u32;
    let mut val_images = 0u32;
    let mut train_targets = 0usize;
    let mut reviewed_count = 0usize;
    let mut retained_images = Vec::new();

    for image in images.iter() {
        let sample = image
            .as_object()
            .ok_or_else(|| CoreError::bad_request("样本数据格式无效"))?;
        let reviewed = sample
            .get("reviewed")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !reviewed {
            continue;
        }
        let sample_id = sample
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| is_server_id(id))
            .ok_or_else(|| CoreError::bad_request("样本编号无效"))?;
        if !seen_sample_ids.insert(sample_id.to_string()) {
            return Err(CoreError::bad_request("项目包含重复样本编号"));
        }
        let group = sample
            .get("group")
            .and_then(Value::as_str)
            .filter(|group| !group.trim().is_empty())
            .ok_or_else(|| CoreError::bad_request("已审样本缺少分组"))?
            .to_string();
        let boxes = sample
            .get("boxes")
            .and_then(Value::as_array)
            .ok_or_else(|| CoreError::bad_request("样本标注列表无效"))?;
        for label in boxes {
            validate_label(label, classes.len())?;
        }

        let is_val = val_groups.iter().any(|item| item == &group);
        if is_val {
            val_images = val_images
                .checked_add(1)
                .ok_or_else(|| CoreError::bad_request("样本数量过多"))?;
        } else {
            train_images = train_images
                .checked_add(1)
                .ok_or_else(|| CoreError::bad_request("样本数量过多"))?;
            train_targets = train_targets.saturating_add(boxes.len());
        }
        reviewed_groups.insert(group);
        reviewed_count += 1;
        retained_images.push(image.clone());
    }

    if reviewed_groups.len() < 2 {
        return Err(CoreError::bad_request("训练至少需要两个不同分组的已审样本"));
    }
    if val_groups.is_empty()
        || val_groups
            .iter()
            .any(|group| !reviewed_groups.contains(group))
        || val_groups.iter().collect::<HashSet<_>>().len() != val_groups.len()
    {
        return Err(CoreError::bad_request("验证集分组与已审样本不一致"));
    }
    if train_images == 0 || val_images == 0 {
        return Err(CoreError::bad_request(
            "按分组划分后训练集和验证集都必须包含样本",
        ));
    }
    if train_targets == 0 {
        return Err(CoreError::bad_request("训练集至少需要一个已审目标框"));
    }
    if reviewed_count > 2000 {
        return Err(CoreError::bad_request("项目已审样本数量过多"));
    }

    root.insert("images".to_string(), Value::Array(retained_images));

    Ok(TrainPlan {
        project_id,
        revision,
        classes,
        val_groups,
        train_count: train_images,
        val_count: val_images,
        reviewed_project: raw,
    })
}

fn validate_label(label: &Value, class_count: usize) -> Result<(), CoreError> {
    let label = label
        .as_object()
        .ok_or_else(|| CoreError::bad_request("标注数据格式无效"))?;
    let class_id = label
        .get("classId")
        .and_then(Value::as_u64)
        .ok_or_else(|| CoreError::bad_request("标注类别编号无效"))?;
    if class_id >= class_count as u64 {
        return Err(CoreError::bad_request("标注类别编号超出项目类别范围"));
    }
    let x = number_field(label, "x")?;
    let y = number_field(label, "y")?;
    let w = number_field(label, "w")?;
    let h = number_field(label, "h")?;
    validate_box(x, y, w, h)
        .map_err(|message| CoreError::bad_request(format!("标注框无效：{message}")))
}

fn number_field(object: &Map<String, Value>, key: &str) -> Result<f64, CoreError> {
    object
        .get(key)
        .and_then(Value::as_f64)
        .ok_or_else(|| CoreError::bad_request(format!("标注字段 {key} 无效")))
}

pub(super) fn parse_infer_body(body: Value, project: &Project) -> Result<InferRequest, CoreError> {
    parse_infer(body, project, false)
}

pub(super) fn parse_frame_options(
    body: Value,
    project: &Project,
) -> Result<InferRequest, CoreError> {
    parse_infer(body, project, true)
}

fn parse_infer(body: Value, project: &Project, binary: bool) -> Result<InferRequest, CoreError> {
    let body: InferBody = serde_json::from_value(body)
        .map_err(|error| CoreError::bad_request(format!("推理参数无效：{error}")))?;

    let model_id = normalize_optional_string(body.model_id);
    if let Some(id) = model_id.as_deref() {
        if !is_server_id(id) {
            return Err(CoreError::bad_request("模型编号无效"));
        }
    }
    let image_id = normalize_optional_string(body.image_id);
    if let Some(id) = image_id.as_deref() {
        if !is_server_id(id) {
            return Err(CoreError::bad_request("图像编号无效"));
        }
        if !project.images.iter().any(|image| image.id == id) {
            return Err(CoreError::not_found("图像不存在或项目已更新"));
        }
    }
    let frame = normalize_optional_string(body.frame);
    if let Some(encoded) = frame.as_deref() {
        validate_frame_encoding(encoded)?;
    }
    if usize::from(image_id.is_some()) + usize::from(frame.is_some()) + usize::from(binary) != 1 {
        return Err(CoreError::bad_request(
            "imageId 与 frame 必须且只能提供一个",
        ));
    }
    if model_id.is_none() && !body.ocr {
        return Err(CoreError::bad_request("未选择模型时必须启用 OCR"));
    }
    if !body.confidence.is_finite() || !(0.0..=1.0).contains(&body.confidence) {
        return Err(CoreError::bad_request("置信度必须在 0 到 1 之间"));
    }
    let roi = body.roi.map(|roi| Roi {
        x: roi.x,
        y: roi.y,
        w: roi.w,
        h: roi.h,
    });
    if let Some(roi) = roi.as_ref() {
        validate_box(roi.x, roi.y, roi.w, roi.h)
            .map_err(|message| CoreError::bad_request(format!("OCR 选区无效：{message}")))?;
    }

    Ok(InferRequest {
        backend: body.backend,
        model_id,
        image_id,
        frame,
        ocr: body.ocr,
        confidence: body.confidence,
        roi,
    })
}

fn normalize_optional_string(value: Option<String>) -> Option<String> {
    value.and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(if trimmed.len() == value.len() {
                value
            } else {
                trimmed.to_string()
            })
        }
    })
}

fn validate_frame_encoding(encoded: &str) -> Result<(), CoreError> {
    let max_encoded = MAX_IMAGE_BYTES.div_ceil(3) * 4;
    if encoded.is_empty() {
        return Err(CoreError::bad_request("图像帧不能为空"));
    }
    if encoded.len() > max_encoded {
        return Err(CoreError::bad_request("图像帧不能超过 8 MiB"));
    }
    if !encoded.is_ascii()
        || encoded
            .bytes()
            .any(|byte| !(byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'=')))
    {
        return Err(CoreError::bad_request("图像帧必须是纯 JPEG base64"));
    }
    Ok(())
}

pub(super) fn decode_jpeg_frame(encoded: &str) -> Result<Vec<u8>, CoreError> {
    validate_frame_encoding(encoded)?;
    let decoded = STANDARD
        .decode(encoded)
        .map_err(|_| CoreError::bad_request("图像帧不是有效的 base64"))?;
    if decoded.is_empty() || decoded.len() > MAX_IMAGE_BYTES {
        return Err(CoreError::bad_request("图像帧不能超过 8 MiB"));
    }
    if decoded.len() < 3 || decoded[0..3] != [0xFF, 0xD8, 0xFF] {
        return Err(CoreError::bad_request("图像帧不是有效的 JPEG"));
    }
    Ok(decoded)
}

pub(super) fn validate_box(x: f64, y: f64, w: f64, h: f64) -> Result<(), &'static str> {
    if ![x, y, w, h].iter().all(|value| value.is_finite()) {
        return Err("坐标必须是有限数值");
    }
    if !(0.0..=1.0).contains(&w) || !(0.0..=1.0).contains(&h) || w <= 0.0 || h <= 0.0 {
        return Err("宽高必须在 0 到 1 之间");
    }
    if !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
        return Err("中心坐标必须在 0 到 1 之间");
    }
    if x - w / 2.0 < -BOX_EPSILON
        || x + w / 2.0 > 1.0 + BOX_EPSILON
        || y - h / 2.0 < -BOX_EPSILON
        || y + h / 2.0 > 1.0 + BOX_EPSILON
    {
        return Err("框超出图像边界");
    }
    Ok(())
}

pub(super) fn sanitize_metrics(value: Option<&Value>) -> Result<BTreeMap<String, f64>, String> {
    let Some(value) = value else {
        return Ok(BTreeMap::new());
    };
    let object = value
        .as_object()
        .ok_or_else(|| "metrics 必须是对象".to_string())?;
    if object.len() > 64 {
        return Err("metrics 字段过多".to_string());
    }
    let mut metrics = BTreeMap::new();
    for (key, value) in object {
        if key.is_empty() || key.chars().count() > 80 || key.chars().any(char::is_control) {
            return Err("metrics 包含无效字段名".to_string());
        }
        let number = value
            .as_f64()
            .filter(|number| number.is_finite())
            .ok_or_else(|| format!("metrics.{key} 必须是有限数值"))?;
        metrics.insert(key.clone(), number);
    }
    Ok(metrics)
}

pub(super) fn sanitize_message(value: &str) -> String {
    let cleaned = value
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>();
    cleaned.trim().chars().take(MAX_MESSAGE_CHARS).collect()
}

pub(super) fn parse_observation(
    raw: Value,
    classes: &[String],
    has_model: bool,
    latency_ms: u64,
) -> Result<Value, CoreError> {
    let object = raw
        .as_object()
        .ok_or_else(|| protocol_error("响应必须是 JSON 对象"))?;
    let worker_blocked = match object.get("blocked") {
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(protocol_error("blocked 必须是布尔值")),
        None => false,
    };
    let worker_reason = match object.get("reason") {
        Some(Value::String(reason)) => sanitize_message(reason),
        Some(Value::Null) | None => String::new(),
        Some(_) => return Err(protocol_error("reason 必须是字符串")),
    };
    let raw_detections = object
        .get("detections")
        .and_then(Value::as_array)
        .ok_or_else(|| protocol_error("缺少 detections 数组"))?;
    let raw_texts = object
        .get("texts")
        .and_then(Value::as_array)
        .ok_or_else(|| protocol_error("缺少 texts 数组"))?;
    if raw_detections.len() > MAX_OBSERVATION_ITEMS || raw_texts.len() > MAX_OBSERVATION_ITEMS {
        return Err(protocol_error("识别结果数量超过限制"));
    }
    if !has_model && !raw_detections.is_empty() {
        return Err(protocol_error("未提供模型却返回了检测结果"));
    }

    let mut detections = Vec::with_capacity(raw_detections.len());
    for value in raw_detections {
        let detection = parse_detection(value, classes.len())?;
        detections.push(detection);
    }
    let mut texts = Vec::with_capacity(raw_texts.len());
    for value in raw_texts {
        texts.push(parse_text(value)?);
    }

    let class_requires_human = detections.iter().any(|detection| {
        classes
            .get(detection.class_id as usize)
            .is_some_and(|name| name.eq_ignore_ascii_case("verification_required"))
    });
    let ocr_requires_human = texts.iter().any(|text| is_ocr_challenge(&text.text))
        || is_ocr_challenge(
            &texts
                .iter()
                .map(|text| text.text.as_str())
                .collect::<Vec<_>>()
                .join(" "),
        );
    let blocked = worker_blocked || class_requires_human || ocr_requires_human;

    if blocked {
        let reason = if !worker_reason.is_empty() {
            worker_reason
        } else {
            "检测到验证或安全挑战，已暂停并交由人工处理".to_string()
        };
        return Ok(json!({
            "detections": [],
            "texts": [],
            "latencyMs": latency_ms,
            "blocked": true,
            "reason": reason,
        }));
    }

    let detections = detections
        .into_iter()
        .map(|detection| {
            json!({
                "classId": detection.class_id,
                "x": detection.x,
                "y": detection.y,
                "w": detection.w,
                "h": detection.h,
                "confidence": detection.confidence,
            })
        })
        .collect::<Vec<_>>();
    let texts = texts
        .into_iter()
        .map(|text| {
            json!({
                "text": text.text,
                "confidence": text.confidence,
                "x": text.x,
                "y": text.y,
                "w": text.w,
                "h": text.h,
            })
        })
        .collect::<Vec<_>>();

    Ok(json!({
        "detections": detections,
        "texts": texts,
        "latencyMs": latency_ms,
        "blocked": false,
    }))
}

fn protocol_error(message: &str) -> CoreError {
    CoreError::ToolUnavailable(format!("推理进程返回了无效结果：{message}"))
}

fn parse_detection(value: &Value, class_count: usize) -> Result<ParsedDetection, CoreError> {
    let object = value
        .as_object()
        .ok_or_else(|| protocol_error("检测结果必须是对象"))?;
    let class_id = object
        .get("classId")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or_else(|| protocol_error("检测结果 classId 无效"))?;
    if class_id as usize >= class_count {
        return Err(protocol_error("检测结果 classId 超出模型类别范围"));
    }
    let (x, y, w, h) = parse_center_box(object)?;
    let confidence = parse_confidence(object, "confidence")?;
    Ok(ParsedDetection {
        class_id,
        x,
        y,
        w,
        h,
        confidence,
    })
}

fn parse_text(value: &Value) -> Result<ParsedText, CoreError> {
    let object = value
        .as_object()
        .ok_or_else(|| protocol_error("OCR 结果必须是对象"))?;
    let text = object
        .get("text")
        .and_then(Value::as_str)
        .filter(|text| !text.chars().any(char::is_control))
        .map(str::to_owned)
        .ok_or_else(|| protocol_error("OCR text 无效"))?;
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(protocol_error("OCR 文本过长"));
    }
    let (x, y, w, h) = parse_center_box(object)?;
    let confidence = parse_confidence(object, "confidence")?;
    Ok(ParsedText {
        text,
        confidence,
        x,
        y,
        w,
        h,
    })
}

fn parse_confidence(object: &Map<String, Value>, key: &str) -> Result<f64, CoreError> {
    let confidence = object
        .get(key)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && (0.0..=1.0).contains(value))
        .ok_or_else(|| protocol_error("confidence 必须在 0 到 1 之间"))?;
    Ok(confidence)
}

fn parse_center_box(object: &Map<String, Value>) -> Result<(f64, f64, f64, f64), CoreError> {
    let field = |key: &str| {
        object
            .get(key)
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite())
            .ok_or_else(|| protocol_error("坐标字段无效"))
    };
    let x = field("x")?;
    let y = field("y")?;
    let w = field("w")?;
    let h = field("h")?;
    validate_box(x, y, w, h).map_err(|_| protocol_error("坐标框超出 0 到 1 范围"))?;

    let left = x - w / 2.0;
    let right = x + w / 2.0;
    let top = y - h / 2.0;
    let bottom = y + h / 2.0;
    if left >= 0.0 && right <= 1.0 && top >= 0.0 && bottom <= 1.0 {
        return Ok((x, y, w, h));
    }
    let left = left.clamp(0.0, 1.0);
    let right = right.clamp(0.0, 1.0);
    let top = top.clamp(0.0, 1.0);
    let bottom = bottom.clamp(0.0, 1.0);
    let w = right - left;
    let h = bottom - top;
    if w <= f64::EPSILON || h <= f64::EPSILON {
        return Err(protocol_error("坐标框裁剪后为空"));
    }
    Ok(((left + right) / 2.0, (top + bottom) / 2.0, w, h))
}

pub(super) fn is_ocr_challenge(text: &str) -> bool {
    #[cfg(feature = "vision-onnx")]
    let normalized = {
        use unicode_normalization::UnicodeNormalization;
        text.nfkc().collect::<String>()
    };
    #[cfg(feature = "vision-onnx")]
    let text = &normalized;
    let lowercase = text.to_lowercase();
    let compact = lowercase
        .chars()
        .filter(|ch| ch.is_alphanumeric())
        .collect::<String>();
    const PATTERNS: &[&str] = &[
        "验证",
        "人机",
        "校验码",
        "拖动滑块",
        "防机器人",
        "安全挑战",
        "我不是机器人",
        "captcha",
        "verification",
        "verify",
        "verified",
        "imnotarobot",
        "iamnotarobot",
        "notarobot",
        "securitycheck",
        "securitychallenge",
        "areyouarobot",
        "areyouhuman",
        "proveyouarehuman",
        "proveyourehuman",
        "completethechallenge",
        "challengerequired",
        "botcheck",
        "entercharacters",
        "typecharacters",
        "selectallimages",
        "selectallsquares",
        "clickallimages",
        "slidethepuzzle",
        "rotateimage",
        "rotatetheimage",
        "humancheck",
        "slider",
    ];
    PATTERNS.iter().any(|pattern| compact.contains(pattern))
}
