//! One resident detector and one OCR pipeline per Vision instance. No work is
//! started by querying capabilities. In particular, enumeration never loads ORT.
mod lifecycle;
mod ocr;
mod runtime;
mod yolo;

use super::artifacts::Identity;
use super::infer::{NativeRequest, PreparedImage};
use super::validate;
use crate::vision::image::{self as input, ImageFormat, ImageInfo};
use image::RgbImage;
use lifecycle::{Engine, Resident};
use meridian_core::CoreError;
use serde_json::{json, Value};
use std::time::Instant;
use tokio_util::sync::CancellationToken;

pub(super) fn configured() -> bool {
    runtime::configured()
}

pub(super) fn ocr_configured() -> bool {
    configured() && ocr::configured()
}

#[derive(Default)]
pub(super) struct Pool {
    detector: Engine<Detection>,
    ocr: Engine<ocr::Ocr>,
}

struct Detection {
    identity: Identity,
    detector: yolo::Detector,
}

/// A combined still-image request decodes only once. Its detector lease ends
/// before it waits for OCR, and a blocked result never reaches the text model.
enum Input {
    Source(Option<PreparedImage>),
    Pixels(RgbImage),
}

impl Input {
    fn pixels(self) -> Result<RgbImage, CoreError> {
        match self {
            Self::Source(Some(image)) => decode(image),
            Self::Source(None) => Ok(RgbImage::from_pixel(640, 360, image::Rgb([114; 3]))),
            Self::Pixels(image) => Ok(image),
        }
    }
}

impl Pool {
    pub(super) async fn run(
        &self,
        request: NativeRequest,
        started: Instant,
        shutdown: &CancellationToken,
    ) -> Result<Value, CoreError> {
        // One budget across both leases, including waiting for another request.
        tokio::time::timeout(
            super::infer::INFER_TIMEOUT,
            self.execute(request, started, shutdown),
        )
        .await
        .map_err(|_| CoreError::conflict("ONNX 推理超时，已丢弃结果"))?
    }

    async fn execute(
        &self,
        request: NativeRequest,
        started: Instant,
        shutdown: &CancellationToken,
    ) -> Result<Value, CoreError> {
        let NativeRequest {
            model,
            classes,
            image,
            ocr,
            roi,
            confidence,
        } = request;
        let warmup = image.is_none();
        let has_model = model.is_some();
        let source = Input::Source(image);
        let (source, classes, detections, mut blocked) = if let Some(path) = model {
            self.detector
                .run(shutdown, move |slot| {
                    if slot.is_none() {
                        check_runtime()?;
                        if ocr {
                            check_ocr()?;
                        }
                    }
                    let image = source.pixels()?;
                    let identity = Identity::new(&path, &classes)?;
                    if slot
                        .as_ref()
                        .is_none_or(|cached| cached.engine.identity != identity)
                    {
                        if slot.is_some() {
                            check_runtime()?;
                            if ocr {
                                check_ocr()?;
                            }
                        }
                        let imgsz = identity.verify()?;
                        drop(slot.take());
                        let detector = yolo::Detector::load(&identity.path, &classes, imgsz)
                            .map_err(CoreError::ToolUnavailable)?;
                        if Identity::new(&path, &classes)? != identity {
                            return Err(CoreError::conflict("加载过程中模型发生变化"));
                        }
                        *slot = Some(Resident::new(Detection { identity, detector }));
                    }
                    let (detections, blocked) = slot
                        .as_mut()
                        .expect("just initialized")
                        .use_engine(|entry| entry.detector.detect(&image, confidence))
                        .map_err(CoreError::ToolUnavailable)?;
                    Ok((Input::Pixels(image), classes, detections, blocked))
                })
                .await?
        } else {
            (source, classes, Vec::new(), false)
        };

        let mut texts = Vec::new();
        let read_text = ocr && (warmup || !blocked);
        if read_text {
            (texts, blocked) = self
                .ocr
                .run(shutdown, move |slot| {
                    if slot.is_none() {
                        check_runtime()?;
                        check_ocr()?;
                    }
                    let image = source.pixels()?;
                    if slot.is_none() {
                        *slot = Some(Resident::new(
                            ocr::Ocr::load().map_err(CoreError::ToolUnavailable)?,
                        ));
                    }
                    slot.as_mut()
                        .expect("just initialized")
                        .use_engine(|engine| {
                            if warmup {
                                engine.warmup(&image).map(|()| (Vec::new(), false))
                            } else {
                                engine.recognize(&image, roi, confidence)
                            }
                        })
                        .map_err(CoreError::ToolUnavailable)
                })
                .await?;
        }
        let elapsed = started.elapsed().as_millis() as u64;
        let mut result = if warmup {
            json!({"latencyMs":elapsed})
        } else {
            let raw = Value::Object(
                [
                    ("detections".into(), Value::Array(detections)),
                    ("texts".into(), Value::Array(texts)),
                    ("blocked".into(), Value::Bool(blocked)),
                ]
                .into_iter()
                .collect(),
            );
            validate::parse_observation(raw, &classes, has_model, elapsed)?
        };
        result["backend"] = json!("onnx");
        result["provider"] = Value::String(if has_model {
            runtime::provider()
        } else {
            runtime::text_provider()
        });
        if has_model && read_text {
            result["ocrProvider"] = Value::String(runtime::text_provider());
        }
        Ok(result)
    }
}

fn invalid_image() -> CoreError {
    CoreError::bad_request("图像损坏或尺寸超过限制")
}

fn decode(image: PreparedImage) -> Result<RgbImage, CoreError> {
    match image {
        PreparedImage::Frame(bytes) => {
            let info = input::inspect_image(&bytes).map_err(|_| invalid_image())?;
            decode_bytes(&bytes, info)
        }
        PreparedImage::Path(path) => {
            let expected = if path.extension().is_some_and(|e| e == "png") {
                ImageFormat::Png
            } else {
                ImageFormat::Jpeg
            };
            let (bytes, info) =
                input::read_image_path(&path, expected).map_err(|_| invalid_image())?;
            decode_bytes(&bytes, info)
        }
    }
}

fn decode_bytes(bytes: &[u8], info: ImageInfo) -> Result<RgbImage, CoreError> {
    let format = match info.format {
        ImageFormat::Png => image::ImageFormat::Png,
        ImageFormat::Jpeg => image::ImageFormat::Jpeg,
    };
    let mut reader = image::ImageReader::with_format(std::io::Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(info.width);
    limits.max_image_height = Some(info.height);
    limits.max_alloc = Some(192 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().map_err(|_| invalid_image())?;
    if image.width() != info.width || image.height() != info.height {
        return Err(invalid_image());
    }
    Ok(image.into_rgb8())
}

fn check_runtime() -> Result<(), CoreError> {
    if configured() {
        Ok(())
    } else {
        Err(CoreError::ToolUnavailable(
            "未配置 ONNX Runtime 动态库".into(),
        ))
    }
}

fn check_ocr() -> Result<(), CoreError> {
    if ocr::configured() {
        Ok(())
    } else {
        Err(CoreError::ToolUnavailable(
            "未配置 Rust OCR 模型目录".into(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_images_and_obfuscated_challenges_are_rejected() {
        assert!(decode(PreparedImage::Frame(vec![0xff, 0xd8, 0xff].into())).is_err());
        for text in [
            "ｖｅｒｉｆｙ",
            "安 全 挑 战",
            "ＣＡＰＴＣＨＡ",
            "human-verification",
            "拖动滑块",
        ] {
            assert!(validate::is_ocr_challenge(text));
        }
    }
}
