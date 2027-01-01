use super::geometry::Point;
use super::*;

fn rect(left: f64, top: f64, right: f64, bottom: f64) -> Quad {
    Quad([
        Point::new(left, top),
        Point::new(right, top),
        Point::new(right, bottom),
        Point::new(left, bottom),
    ])
}

#[test]
fn maps_downscaled_roi_and_clips_to_source_coordinates() {
    let image = RgbImage::new(2304, 1152);
    let frame = Frame::prepare(&image, Some([0.5, 0.5, 0.75, 0.5]))
        .unwrap()
        .unwrap();
    assert_eq!(frame.image.dimensions(), (960, 320));
    let expected = [0.3125, 0.5, 0.375, 0.25];
    let actual = frame
        .normalized_box(rect(-5.0, 80.0, 480.0, 240.0))
        .unwrap();
    for (actual, expected) in actual.into_iter().zip(expected) {
        assert!((actual - expected).abs() < 1e-10);
    }
    assert!(frame.normalized_box(rect(-6.0, 1.0, -1.0, 3.0)).is_none());
}

#[test]
fn rejects_invalid_roi_and_skips_tiny_valid_input() {
    let image = RgbImage::new(120, 80);
    assert!(Frame::prepare(&image, Some([f64::NAN, 0.5, 0.2, 0.2])).is_err());
    assert!(Frame::prepare(&image, Some([0.0, 0.0, 0.5, 0.5])).is_err());
    assert!(Frame::prepare(&image, Some([0.5, 0.5, 0.01, 0.2]))
        .unwrap()
        .is_none());
    assert_eq!(
        roi_pixels(120, 80, Some([0.25, 0.5, 0.5001, 0.5])).unwrap(),
        [0, 20, 61, 60]
    );
}

#[test]
fn applies_safety_before_display_threshold_and_checks_joint_text() {
    let image = RgbImage::new(32, 32);
    let frame = Frame::prepare(&image, None).unwrap().unwrap();
    let boxes = [rect(0.0, 0.0, 12.0, 12.0), rect(16.0, 0.0, 28.0, 12.0)];

    let mut observation = TextObservation::new(2, 0.8);
    assert!(!observation.observe(0, "Meridian", 0.96, false));
    assert!(!observation.observe(1, "请完成验证", 0.29, false));
    assert!(observation.observe(1, "请完成验证", 0.30, false));

    let mut observation = TextObservation::new(2, 0.8);
    assert!(!observation.observe(1, "check", 0.32, false));
    assert!(!observation.observe(0, "Security", 0.31, false));
    assert_eq!(observation.finish(&frame, &boxes), (Vec::new(), true));

    let mut observation = TextObservation::new(2, 0.8);
    assert!(!observation.observe(0, "check", 0.32, true));
    assert!(!observation.observe(1, "Security", 0.31, true));
    assert_eq!(observation.finish(&frame, &boxes), (Vec::new(), true));

    let mut low_threshold = TextObservation::new(1, 0.2);
    assert!(low_threshold.observe(0, "Security check", 0.21, false));
}

#[test]
fn filters_and_normalizes_regular_lines() {
    let image = RgbImage::new(32, 32);
    let frame = Frame::prepare(&image, None).unwrap().unwrap();
    let boxes = [rect(0.0, 0.0, 16.0, 8.0), rect(16.0, 0.0, 28.0, 12.0)];
    let mut observation = TextObservation::new(2, 0.75);
    assert!(!observation.observe(0, " 中英\u{0000} \tMeridian ", 0.9, false));
    assert!(!observation.observe(1, "Below the display threshold", 0.6, false));
    let (lines, blocked) = observation.finish(&frame, &boxes);
    assert!(!blocked);
    assert_eq!(
        lines,
        [
            json!({"text": "中英 Meridian", "x": 0.25, "y": 0.125, "w": 0.5, "h": 0.25, "confidence": 0.9})
        ]
    );
}

#[test]
fn tensor_is_bgr_chw_with_neutral_right_padding() {
    let image = RgbImage::from_pixel(1, 1, image::Rgb([255, 0, 0]));
    let mut data = [0.0; 6];
    write_bgr_chw(&image, 2, &mut data);
    assert_eq!(data, [-1.0, 0.0, -1.0, 0.0, 1.0, 0.0]);
}

#[test]
#[ignore = "requires local PP-OCR models and a sample image"]
fn native_ocr_smoke() {
    let path =
        std::env::var_os("MERIDIAN_VISION_OCR_SMOKE_IMAGE").expect("set the OCR sample image");
    let image = image::open(path).unwrap().into_rgb8();
    assert!(configured());
    let mut ocr = Ocr::load().unwrap();
    let (lines, blocked) = ocr.recognize(&image, None, 0.5).unwrap();
    assert!(!blocked);
    assert!(!lines.is_empty());
    if let Ok(expected) = std::env::var("MERIDIAN_VISION_OCR_SMOKE_EXPECT") {
        assert!(
            lines.iter().any(|line| {
                line["text"]
                    .as_str()
                    .is_some_and(|text| text.contains(&expected))
            }),
            "{lines:?}"
        );
    }
}
