mod letterbox;

#[cfg(test)]
mod tests;

use super::runtime;
use image::RgbImage;
use letterbox::{Letterbox, Preprocessor};
use ort::{
    session::{Session, SessionOutputs},
    value::{Outlet, TensorElementType, TensorRef, ValueType},
};
use serde_json::{json, Value};
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

const MAX_CLASSES: usize = 200;
const MAX_DETECTIONS: usize = 300;
const NMS_IOU: f64 = 0.7;
const SAFETY_FLOOR: f64 = 0.1;

pub(crate) struct Detector {
    session: Session,
    preprocessor: Preprocessor,
    decoder: Decoder,
}

impl Detector {
    pub(crate) fn load(path: &Path, classes: &[String], imgsz: u32) -> Result<Self, String> {
        if !(128..=1280).contains(&imgsz) || !imgsz.is_multiple_of(32) {
            return Err("ONNX YOLO 输入尺寸必须为 128 到 1280 之间的 32 倍数".to_owned());
        }
        if !(1..=MAX_CLASSES).contains(&classes.len()) {
            return Err(format!("ONNX YOLO 类别数量必须为 1 到 {MAX_CLASSES}"));
        }

        let mut session = runtime::session(path)?;
        let layout = ModelLayout::from_session(&session, imgsz as usize, classes.len())?;
        let preprocessor = Preprocessor::new(layout.side);
        if runtime::provider() != "cpu" {
            run(&mut session, preprocessor.pixels(), layout)
                .and_then(|output| layout.output_values(&output).map(|_| ()))
                .map_err(|error| format!("预热 Vision ONNX YOLO 失败：{error}"))?;
        }
        let decoder = Decoder::new(layout, classes);
        Ok(Self {
            session,
            preprocessor,
            decoder,
        })
    }

    pub(crate) fn detect(
        &mut self,
        image: &RgbImage,
        confidence: f64,
    ) -> Result<(Vec<Value>, bool), String> {
        if !(0.0..=1.0).contains(&confidence) {
            return Err("ONNX YOLO 置信度必须是 0 到 1 之间的有限数值".to_owned());
        }
        let (letterbox, input) = self.preprocessor.prepare(image)?;
        let layout = self.decoder.layout;
        let output = run(&mut self.session, input, layout)?;
        self.decoder
            .decode(layout.output_values(&output)?, letterbox, confidence)
    }
}

fn run<'s>(
    session: &'s mut Session,
    pixels: &[f32],
    layout: ModelLayout,
) -> Result<SessionOutputs<'s>, String> {
    let input = TensorRef::from_array_view(([1, 3, layout.side, layout.side], pixels))
        .map_err(|error| format!("构造 ONNX YOLO 输入失败：{error}"))?;
    session
        .run(ort::inputs![input])
        .map_err(|error| format!("ONNX YOLO 推理失败：{error}"))
}

#[derive(Clone, Copy)]
struct ModelLayout {
    side: usize,
    classes: usize,
    anchors: usize,
}

impl ModelLayout {
    fn from_session(session: &Session, side: usize, classes: usize) -> Result<Self, String> {
        let ([input], [output]) = (session.inputs(), session.outputs()) else {
            return Err("ONNX YOLO 模型必须有且仅有一个输入和一个输出".to_owned());
        };
        let (Some(input), Some(output)) = (fp32_shape(input), fp32_shape(output)) else {
            return Err("ONNX YOLO 输入和输出必须是 FP32 张量".to_owned());
        };
        Self::from_shapes(input, output, side, classes)
    }

    fn from_shapes(
        input: &[i64],
        output: &[i64],
        side: usize,
        classes: usize,
    ) -> Result<Self, String> {
        if input != [1, 3, side as i64, side as i64] {
            return Err(format!(
                "ONNX YOLO 输入应为静态 [1, 3, {side}, {side}]，实际为 {input:?}"
            ));
        }
        let channels = 4 + classes;
        let max_anchors = [8, 16, 32]
            .into_iter()
            .map(|stride| (side / stride).pow(2))
            .sum::<usize>();
        if let [1, output_channels, anchors] = output {
            if *output_channels == channels as i64 && (1..=max_anchors as i64).contains(anchors) {
                return Ok(Self {
                    side,
                    classes,
                    anchors: *anchors as usize,
                });
            }
        }
        Err(format!("ONNX YOLO 无 NMS 输出应为静态 [1, {channels}, N]，N 范围为 1 到 {max_anchors}，实际为 {output:?}"))
    }

    fn output_values<'a>(self, output: &'a SessionOutputs<'_>) -> Result<&'a [f32], String> {
        let value = output
            .keys()
            .next()
            .and_then(|name| output.get(name))
            .ok_or("ONNX YOLO 推理未返回输出")?;
        let (shape, values) = value
            .try_extract_tensor::<f32>()
            .map_err(|error| format!("读取 ONNX YOLO FP32 输出失败：{error}"))?;
        let expected = [1, (4 + self.classes) as i64, self.anchors as i64];
        if **shape != expected || values.len() != (4 + self.classes) * self.anchors {
            return Err(format!(
                "ONNX YOLO 推理输出形状异常，应为 {expected:?}，实际为 {shape:?}"
            ));
        }
        Ok(values)
    }
}

fn fp32_shape(outlet: &Outlet) -> Option<&[i64]> {
    match outlet.dtype() {
        ValueType::Tensor {
            ty: TensorElementType::Float32,
            shape,
            ..
        } => Some(shape),
        _ => None,
    }
}

struct Decoder {
    layout: ModelLayout,
    verification_classes: Vec<usize>,
    candidates: Vec<Candidate>,
    kept: Vec<Candidate>,
}

impl Decoder {
    fn new(layout: ModelLayout, classes: &[String]) -> Self {
        let verification_classes = classes
            .iter()
            .enumerate()
            .filter_map(|(id, name)| is_verification_class(name).then_some(id))
            .collect();
        Self {
            layout,
            verification_classes,
            candidates: Vec::with_capacity(MAX_DETECTIONS.min(layout.anchors)),
            kept: Vec::with_capacity(MAX_DETECTIONS.min(layout.anchors)),
        }
    }

    fn decode(
        &mut self,
        values: &[f32],
        letterbox: Letterbox,
        confidence: f64,
    ) -> Result<(Vec<Value>, bool), String> {
        let anchors = self.layout.anchors;
        let (boxes, scores) = values.split_at(4 * anchors);
        self.candidates.clear();
        self.kept.clear();

        // A challenge score must survive other classes' scores, NMS, and the output limit.
        let safety_threshold = confidence.min(SAFETY_FLOOR);
        if self.verification_classes.iter().any(|&id| {
            scores[id * anchors..(id + 1) * anchors]
                .iter()
                .any(|&score| score > 0.0 && score <= 1.0 && f64::from(score) >= safety_threshold)
        }) {
            return Ok((Vec::new(), true));
        }

        if boxes.iter().any(|value| !value.is_finite()) {
            return Err("ONNX YOLO 检测框包含非有限数值".to_owned());
        }
        for anchor in 0..anchors {
            let mut best = (0, 0.0_f32);
            for (class_id, class_scores) in scores.chunks_exact(anchors).enumerate() {
                let score = class_scores[anchor];
                if !(0.0..=1.0).contains(&score) {
                    return Err("ONNX YOLO 类别分数必须是 0 到 1 之间的有限数值".to_owned());
                }
                if score > best.1 {
                    best = (class_id, score);
                }
            }
            let (class_id, score) = best;
            if score == 0.0 || f64::from(score) < confidence {
                continue;
            }
            let width = f64::from(boxes[2 * anchors + anchor]);
            let height = f64::from(boxes[3 * anchors + anchor]);
            if width <= 0.0 || height <= 0.0 {
                continue;
            }
            let x = f64::from(boxes[anchor]);
            let y = f64::from(boxes[anchors + anchor]);
            self.candidates.push(Candidate {
                class_id,
                anchor,
                score,
                bounds: Bounds {
                    left: x - width / 2.0,
                    top: y - height / 2.0,
                    right: x + width / 2.0,
                    bottom: y + height / 2.0,
                },
            });
        }

        self.candidates.sort_unstable_by(|left, right| {
            right
                .score
                .total_cmp(&left.score)
                .then_with(|| left.anchor.cmp(&right.anchor))
        });
        for candidate in &self.candidates {
            if self.kept.iter().any(|kept| {
                candidate.class_id == kept.class_id && candidate.bounds.iou(kept.bounds) > NMS_IOU
            }) {
                continue;
            }
            self.kept.push(*candidate);
            if self.kept.len() == MAX_DETECTIONS {
                break;
            }
        }

        let detections = self
            .kept
            .iter()
            .filter_map(|candidate| candidate.to_json(letterbox))
            .collect();
        Ok((detections, false))
    }
}

#[derive(Clone, Copy)]
struct Candidate {
    class_id: usize,
    anchor: usize,
    score: f32,
    bounds: Bounds,
}

impl Candidate {
    fn to_json(self, letterbox: Letterbox) -> Option<Value> {
        let (left, top) = letterbox.unpad(self.bounds.left, self.bounds.top);
        let (right, bottom) = letterbox.unpad(self.bounds.right, self.bounds.bottom);
        let w = round_detection(right - left);
        let h = round_detection(bottom - top);
        if w <= 0.0 || h <= 0.0 {
            return None;
        }
        Some(json!({
            "classId": self.class_id,
            "x": round_detection((left + right) / 2.0),
            "y": round_detection((top + bottom) / 2.0),
            "w": w,
            "h": h,
            "confidence": round_detection(f64::from(self.score)),
        }))
    }
}

fn round_detection(value: f64) -> f64 {
    (value * 1_000_000.0).round_ties_even() / 1_000_000.0
}

#[derive(Clone, Copy)]
struct Bounds {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

impl Bounds {
    fn area(self) -> f64 {
        (self.right - self.left) * (self.bottom - self.top)
    }

    fn iou(self, other: Self) -> f64 {
        let width = (self.right.min(other.right) - self.left.max(other.left)).max(0.0);
        let height = (self.bottom.min(other.bottom) - self.top.max(other.top)).max(0.0);
        let intersection = width * height;
        if intersection == 0.0 {
            return 0.0;
        }
        intersection / (self.area() + other.area() - intersection)
    }
}

fn is_verification_class(name: &str) -> bool {
    let compact: String = name
        .nfkc()
        .flat_map(char::to_lowercase)
        .filter(|ch| ch.is_alphanumeric())
        .collect();
    compact.contains("验证")
        || compact.contains("驗證")
        || compact.contains("captcha")
        || matches!(
            compact.as_str(),
            "verification"
                | "verify"
                | "securitychallenge"
                | "securitycheck"
                | "botcheck"
                | "robotcheck"
                | "antibot"
                | "安全挑战"
                | "人机校验"
                | "校验码"
        )
        || (compact.contains("verification")
            && ["required", "challenge", "human", "security", "bot"]
                .iter()
                .any(|term| compact.contains(term)))
}
