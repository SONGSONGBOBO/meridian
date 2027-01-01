mod detector;
mod geometry;
mod recognition;

use std::borrow::Cow;
use std::path::{Path, PathBuf};

use image::{imageops, RgbImage};
use ort::{session::Session, session::SessionOutputs, value::Tensor};
use serde_json::{json, Value};

use super::super::validate::is_ocr_challenge;
use super::runtime;
use geometry::Quad;
use recognition::{Recognition, BATCH_SIZE};

const MODEL_FILES: [&str; 3] = [
    "ch_PP-OCRv4_det_infer.onnx",
    "ch_ppocr_mobile_v2.0_cls_infer.onnx",
    "ch_PP-OCRv4_rec_infer.onnx",
];
const MAX_SIDE: u32 = 960;
const MIN_ROI_SIDE: u32 = 4;
const MAX_TEXTS: usize = 300;
const MAX_TEXT_CHARS: usize = 512;
const SAFETY_FLOOR: f64 = 0.3;

pub(crate) fn configured() -> bool {
    model_paths().is_ok()
}

fn model_paths() -> Result<[PathBuf; 3], String> {
    let directory = if let Some(directory) = std::env::var_os("MERIDIAN_VISION_OCR_DIR") {
        let directory = PathBuf::from(directory);
        if !directory.is_absolute() {
            return Err("MERIDIAN_VISION_OCR_DIR 必须是绝对目录".into());
        }
        directory
    } else {
        let exe =
            std::env::current_exe().map_err(|err| format!("OCR 无法确定当前程序路径：{err}"))?;
        exe.with_file_name("vision-runtime").join("ocr")
    };
    let paths = MODEL_FILES.map(|name| directory.join(name));
    for path in &paths {
        if !std::fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() > 0) {
            return Err(format!("OCR 模型文件缺失或为空：{}", path.display()));
        }
    }
    Ok(paths)
}

pub(crate) struct Ocr {
    detector: Session,
    recognition: Recognition,
}

impl Ocr {
    pub(crate) fn load() -> Result<Self, String> {
        let [detector, classifier, recognizer] = model_paths()?;
        Ok(Self {
            detector: open(&detector)?,
            recognition: Recognition::new(open(&classifier)?, open(&recognizer)?)?,
        })
    }

    pub(super) fn warmup(&mut self, blank: &RgbImage) -> Result<(), String> {
        use geometry::Point;
        // A blank frame doesn't produce text boxes. Exercise both downstream
        // graphs explicitly, including common single-line and two-line batches.
        detector::detect(&mut self.detector, blank)?;
        let region = Quad([
            Point::new(0.0, 0.0),
            Point::new(192.0, 0.0),
            Point::new(192.0, 48.0),
            Point::new(0.0, 48.0),
        ]);
        self.recognition.read_batch(blank, &mut [region])?;
        self.recognition.read_batch(blank, &mut [region; 2])?;
        Ok(())
    }

    pub(crate) fn recognize(
        &mut self,
        image: &RgbImage,
        roi: Option<[f64; 4]>,
        confidence: f64,
    ) -> Result<(Vec<Value>, bool), String> {
        if !(0.0..=1.0).contains(&confidence) {
            return Err("OCR 置信度阈值必须位于 0..1".into());
        }
        let Some(frame) = Frame::prepare(image, roi)? else {
            return Ok((Vec::new(), false));
        };
        let boxes = detector::detect(&mut self.detector, &frame.image)?;
        let crops: Vec<_> = boxes.iter().map(|quad| quad.orient_line()).collect();
        let mut indices: Vec<_> = (0..boxes.len()).collect();
        indices.sort_by_key(|&index| recognition::line_width(crops[index]));

        let mut observation = TextObservation::new(boxes.len(), confidence);
        for batch in indices.chunks(BATCH_SIZE) {
            let mut regions: Vec<_> = batch.iter().map(|&index| crops[index]).collect();
            let lines = self.recognition.read_batch(&frame.image, &mut regions)?;
            for ((&index, region), (text, score)) in batch.iter().zip(regions).zip(lines) {
                if observation.observe(index, &text, score, region.reads_backwards()) {
                    return Ok((Vec::new(), true));
                }
            }
        }
        Ok(observation.finish(&frame, &boxes))
    }
}

fn open(path: &Path) -> Result<Session, String> {
    let session = runtime::text_session(path)
        .map_err(|err| format!("OCR 模型加载失败（{}）：{err}", path.display()))?;
    if session.inputs().len() != 1 || session.outputs().len() != 1 {
        return Err(format!(
            "OCR 模型必须有一个输入和一个输出：{}",
            path.display()
        ));
    }
    Ok(session)
}

fn run<'a>(
    session: &'a mut Session,
    shape: [usize; 4],
    pixels: Vec<f32>,
    stage: &str,
) -> Result<SessionOutputs<'a>, String> {
    let tensor =
        Tensor::from_array((shape, pixels)).map_err(|err| format!("OCR {stage}输入无效：{err}"))?;
    session
        .run(ort::inputs![tensor])
        .map_err(|err| format!("OCR {stage}推理失败：{err}"))
}

fn output<'a>(
    outputs: &'a SessionOutputs<'_>,
    stage: &str,
) -> Result<(&'a [i64], &'a [f32]), String> {
    let (shape, data) = outputs[0]
        .try_extract_tensor::<f32>()
        .map_err(|err| format!("OCR {stage}输出无效：{err}"))?;
    Ok((shape, data))
}

fn write_bgr_chw(image: &RgbImage, padded_width: usize, data: &mut [f32]) {
    let width = image.width() as usize;
    let plane = padded_width * image.height() as usize;
    let (blue, data) = data.split_at_mut(plane);
    let (green, red) = data.split_at_mut(plane);
    for (y, row) in image.as_raw().chunks_exact(width * 3).enumerate() {
        for (x, pixel) in row.as_chunks::<3>().0.iter().enumerate() {
            let index = y * padded_width + x;
            blue[index] = f32::from(pixel[2]) * (2.0 / 255.0) - 1.0;
            green[index] = f32::from(pixel[1]) * (2.0 / 255.0) - 1.0;
            red[index] = f32::from(pixel[0]) * (2.0 / 255.0) - 1.0;
        }
    }
}

struct Frame<'a> {
    image: Cow<'a, RgbImage>,
    source_size: (u32, u32),
    roi: [u32; 4],
}

impl<'a> Frame<'a> {
    fn prepare(source: &'a RgbImage, roi: Option<[f64; 4]>) -> Result<Option<Self>, String> {
        let (width, height) = source.dimensions();
        if width == 0 || height == 0 {
            return Err("OCR 图像尺寸无效".into());
        }
        let roi = roi_pixels(width, height, roi)?;
        let [left, top, right, bottom] = roi;
        let (crop_width, crop_height) = (right - left, bottom - top);
        if crop_width < MIN_ROI_SIDE || crop_height < MIN_ROI_SIDE {
            return Ok(None);
        }
        let scale = (f64::from(MAX_SIDE) / f64::from(crop_width.max(crop_height))).min(1.0);
        let scaled = |side| (f64::from(side) * scale).round().max(1.0) as u32;
        let roi_view = imageops::crop_imm(source, left, top, crop_width, crop_height);
        let image = if scale < 1.0 {
            Cow::Owned(imageops::resize(
                &*roi_view,
                scaled(crop_width),
                scaled(crop_height),
                imageops::FilterType::Triangle,
            ))
        } else if roi == [0, 0, width, height] {
            Cow::Borrowed(source)
        } else {
            Cow::Owned(roi_view.to_image())
        };
        Ok(Some(Self {
            image,
            source_size: (width, height),
            roi,
        }))
    }

    fn normalized_box(&self, quad: Quad) -> Option<[f64; 4]> {
        let [left, top, right, bottom] = self.roi.map(f64::from);
        let width = f64::from(self.image.width());
        let height = f64::from(self.image.height());
        let [x0, y0, x1, y1] = quad.bounds();
        let x = |px: f64| {
            (left + px.clamp(0.0, width) * (right - left) / width) / f64::from(self.source_size.0)
        };
        let y = |py: f64| {
            (top + py.clamp(0.0, height) * (bottom - top) / height) / f64::from(self.source_size.1)
        };
        let (x0, y0, x1, y1) = (x(x0), y(y0), x(x1), y(y1));
        (x1 > x0 && y1 > y0).then_some([(x0 + x1) * 0.5, (y0 + y1) * 0.5, x1 - x0, y1 - y0])
    }
}

fn roi_pixels(width: u32, height: u32, roi: Option<[f64; 4]>) -> Result<[u32; 4], String> {
    let Some([x, y, w, h]) = roi else {
        return Ok([0, 0, width, height]);
    };
    let [left, top, right, bottom] = [x - w / 2.0, y - h / 2.0, x + w / 2.0, y + h / 2.0];
    if w <= 0.0
        || h <= 0.0
        || left >= right
        || top >= bottom
        || [left, top, right, bottom]
            .iter()
            .any(|side| !(-1e-4..=1.0 + 1e-4).contains(side))
    {
        return Err("OCR 选区必须是图像 0..1 范围内的非空坐标框".into());
    }
    let lower = |side: f64, size| (side.clamp(0.0, 1.0) * f64::from(size)).floor() as u32;
    let upper = |side: f64, size| (side.clamp(0.0, 1.0) * f64::from(size)).ceil() as u32;
    if left.max(0.0) >= right.min(1.0) || top.max(0.0) >= bottom.min(1.0) {
        return Err("OCR 选区裁剪后为空".into());
    }
    Ok([
        lower(left, width),
        lower(top, height),
        upper(right, width),
        upper(bottom, height),
    ])
}

#[derive(Clone)]
struct TextLine {
    text: String,
    score: f64,
    reads_backwards: bool,
}

struct TextObservation {
    lines: Vec<Option<TextLine>>,
    confidence: f64,
}

impl TextObservation {
    fn new(count: usize, confidence: f64) -> Self {
        Self {
            lines: vec![None; count],
            confidence,
        }
    }

    fn observe(&mut self, index: usize, raw_text: &str, score: f64, reads_backwards: bool) -> bool {
        if score < self.confidence.min(SAFETY_FLOOR) {
            return false;
        }
        let text = raw_text
            .split(|ch: char| ch.is_whitespace() || ch.is_control())
            .filter(|word| !word.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        if is_ocr_challenge(&text) {
            return true;
        }
        if !text.is_empty() {
            self.lines[index] = Some(TextLine {
                text,
                score,
                reads_backwards,
            });
        }
        false
    }

    fn finish(self, frame: &Frame<'_>, boxes: &[Quad]) -> (Vec<Value>, bool) {
        let lines: Vec<_> = self.lines.iter().flatten().collect();
        if joined_challenge(lines.iter().copied())
            || lines
                .chunk_by(|a, b| a.reads_backwards == b.reads_backwards)
                .any(|group| {
                    group[0].reads_backwards
                        && group.len() > 1
                        && joined_challenge(group.iter().rev().copied())
                })
        {
            return (Vec::new(), true);
        }
        let texts = self
            .lines
            .into_iter()
            .zip(boxes)
            .filter_map(|(line, &quad)| {
                let line = line.filter(|line| line.score >= self.confidence)?;
                let [x, y, w, h] = frame.normalized_box(quad)?;
                let text = line.text.chars().take(MAX_TEXT_CHARS).collect::<String>();
                Some(
                    json!({"text": text, "x": x, "y": y, "w": w, "h": h, "confidence": line.score}),
                )
            })
            .take(MAX_TEXTS)
            .collect();
        (texts, false)
    }
}

fn joined_challenge<'a>(lines: impl Iterator<Item = &'a TextLine>) -> bool {
    let text = lines
        .map(|line| line.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    is_ocr_challenge(&text)
}

#[cfg(test)]
mod tests;
