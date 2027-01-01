use super::*;
use image::Rgb;

fn decoder(anchors: usize, classes: &[&str]) -> Decoder {
    let classes: Vec<String> = classes.iter().map(ToString::to_string).collect();
    let layout = ModelLayout::from_shapes(
        &[1, 3, 128, 128],
        &[1, 4 + classes.len() as i64, anchors as i64],
        128,
        classes.len(),
    )
    .unwrap();
    Decoder::new(layout, &classes)
}

fn head<const CHANNELS: usize>(rows: &[[f32; CHANNELS]]) -> Vec<f32> {
    (0..CHANNELS)
        .flat_map(|channel| rows.iter().map(move |row| row[channel]))
        .collect()
}

#[test]
fn validates_static_channel_first_yolo_shapes() {
    let input = [1, 3, 128, 128];
    assert!(ModelLayout::from_shapes(&input, &[1, 6, 336], 128, 2).is_ok());
    assert!(ModelLayout::from_shapes(&[1, 3, -1, 128], &[1, 6, 336], 128, 2).is_err());
    for shape in [
        [2, 6, 336],
        [1, 336, 6],
        [1, 7, 336],
        [1, 6, -1],
        [1, 6, 0],
        [1, 6, 337],
    ] {
        assert!(ModelLayout::from_shapes(&input, &shape, 128, 2).is_err());
    }
}

#[test]
fn letterbox_produces_rgb_planes_with_bilinear_resampling_and_reusable_padding() {
    let image = RgbImage::from_raw(2, 1, vec![255, 32, 1, 0, 64, 2]).unwrap();
    let mut preprocessor = Preprocessor::new(4);
    let (layout, pixels) = preprocessor.prepare(&image).unwrap();
    let address = pixels.as_ptr();
    let padding = 114.0 / 255.0;
    assert_eq!(&pixels[0..4], &[padding; 4]);
    assert_eq!(&pixels[4..8], &[1.0, 191.0 / 255.0, 64.0 / 255.0, 0.0]);
    assert_eq!(
        &pixels[20..24],
        &[32.0 / 255.0, 40.0 / 255.0, 56.0 / 255.0, 64.0 / 255.0]
    );
    assert_eq!(
        &pixels[36..40],
        &[1.0 / 255.0, 1.0 / 255.0, 2.0 / 255.0, 2.0 / 255.0]
    );
    assert_eq!(layout.unpad(2.0, 2.0), (0.5, 0.5));

    let (_, pixels) = preprocessor
        .prepare(&RgbImage::from_pixel(4, 4, Rgb([0, 0, 0])))
        .unwrap();
    assert!(pixels.iter().all(|&value| value == 0.0));
    let (_, pixels) = preprocessor.prepare(&image).unwrap();
    assert_eq!(pixels.as_ptr(), address);
    assert_eq!(&pixels[12..16], &[padding; 4]);
}

#[test]
fn downsampling_rounds_half_intensities_up_like_opencv() {
    let image = RgbImage::from_fn(4, 4, |x, _| {
        if x % 2 == 0 {
            Rgb([0, 1, 2])
        } else {
            Rgb([1, 2, 3])
        }
    });
    let mut preprocessor = Preprocessor::new(2);
    let (_, pixels) = preprocessor.prepare(&image).unwrap();
    assert_eq!(&pixels[..4], &[1.0 / 255.0; 4]);
    assert_eq!(&pixels[4..8], &[2.0 / 255.0; 4]);
    assert_eq!(&pixels[8..], &[3.0 / 255.0; 4]);
}

#[test]
fn reverses_rounded_resize_and_rejects_invalid_source_dimensions() {
    let layout = Letterbox::new((1, 3), 4).unwrap();
    assert_eq!(layout.unpad(1.5, 2.0), (0.5, 0.5));
    assert_eq!(layout.unpad(2.0, 4.0), (1.0, 1.0));
    let thin = Letterbox::new((8192, 1), 128).unwrap();
    assert_eq!(thin.unpad(64.0, 63.5), (0.5, 0.5));
    assert!(Letterbox::new((0, 1), 128).is_err());
    assert!(Letterbox::new((8193, 1), 128).is_err());
    assert!(Letterbox::new((8192, 8192), 128).is_err());
}

#[test]
fn class_aware_nms_preserves_other_classes_and_clips_to_original_frame() {
    let values = head(&[
        [64.0, 64.0, 64.0, 32.0, 0.90, 0.05],
        [65.0, 64.0, 64.0, 32.0, 0.80, 0.05],
        [64.0, 64.0, 64.0, 32.0, 0.05, 0.85],
        [0.0, 33.0, 16.0, 10.0, 0.71, 0.01],
        [64.0, 16.0, 10.0, 8.0, 0.95, 0.05],
        [100.0, 50.0, 10.0, 8.0, 0.49, 0.05],
    ]);
    let layout = Letterbox::new((256, 128), 128).unwrap();
    let (detections, blocked) = decoder(6, &["player", "target"])
        .decode(&values, layout, 0.5)
        .unwrap();
    assert!(!blocked);
    assert_eq!(
        detections,
        vec![
            json!({"classId": 0, "x": 0.5, "y": 0.5, "w": 0.5, "h": 0.5, "confidence": 0.9}),
            json!({"classId": 1, "x": 0.5, "y": 0.5, "w": 0.5, "h": 0.5, "confidence": 0.85}),
            json!({"classId": 0, "x": 0.03125, "y": 0.046875, "w": 0.0625, "h": 0.09375, "confidence": 0.71}),
        ]
    );
}

#[test]
fn safety_scores_block_before_argmax_nms_and_coordinate_checks() {
    let layout = Letterbox::new((256, 128), 128).unwrap();
    let mut decoder = decoder(
        2,
        &[
            "player",
            "ＶＥＲＩＦＩＣＡＴＩＯＮ_\u{200b}ＲＥＱＵＩＲＥＤ",
        ],
    );
    let mut rows = [
        [64.0, 64.0, 30.0, 20.0, 0.99, 0.0],
        [64.0, 64.0, 30.0, 20.0, 0.98, 0.1],
    ];
    let (detections, blocked) = decoder.decode(&head(&rows), layout, 0.8).unwrap();
    assert!(blocked);
    assert!(detections.is_empty());

    rows[1][5] = 0.05;
    let (detections, blocked) = decoder.decode(&head(&rows), layout, 0.8).unwrap();
    assert!(!blocked);
    assert_eq!(detections.len(), 1);

    rows[1][0] = f32::NAN;
    let (detections, blocked) = decoder.decode(&head(&rows), layout, 0.04).unwrap();
    assert!(blocked);
    assert!(detections.is_empty());
}

#[test]
fn recognizes_verification_class_names() {
    for name in [
        "verification_required",
        "ReCaptcha prompt",
        "安全验证",
        "人機驗證",
        "Security Challenge",
        "Anti Bot",
    ] {
        assert!(is_verification_class(name), "{name}");
    }
    for name in ["player", "team_marker", "准星", "verify_later"] {
        assert!(!is_verification_class(name), "{name}");
    }
}

#[test]
fn rejects_non_finite_coordinates_and_invalid_probabilities() {
    let layout = Letterbox::new((128, 128), 128).unwrap();
    let mut decoder = decoder(1, &["player", "target"]);
    let valid = [64.0, 64.0, 30.0, 20.0, 0.75, 0.0];
    for (index, bad) in [
        (0, f32::INFINITY),
        (2, f32::NAN),
        (5, f32::NAN),
        (5, 1.01),
        (5, -0.01),
    ] {
        let mut row = valid;
        row[index] = bad;
        assert!(decoder.decode(&head(&[row]), layout, 0.5).is_err());
    }
    let mut row = valid;
    row[2] = 0.0;
    let (detections, blocked) = decoder.decode(&head(&[row]), layout, 0.5).unwrap();
    assert!(detections.is_empty());
    assert!(!blocked);
}

#[test]
fn caps_nms_results_and_breaks_score_ties_in_anchor_order() {
    let rows: Vec<[f32; 5]> = (0..336)
        .map(|index| {
            [
                f32::from((index % 24 + 1) as u16),
                f32::from((index / 24 + 1) as u16),
                0.25,
                0.25,
                0.75,
            ]
        })
        .collect();
    let layout = Letterbox::new((128, 128), 128).unwrap();
    let (detections, blocked) = decoder(rows.len(), &["player"])
        .decode(&head(&rows), layout, 0.5)
        .unwrap();
    assert!(!blocked);
    assert_eq!(detections.len(), MAX_DETECTIONS);
    assert_eq!(detections[0]["x"], json!(0.007812));
    assert_eq!(detections[0]["y"], json!(0.007812));
    assert_eq!(detections[299]["x"], json!(0.09375));
    assert_eq!(detections[299]["y"], json!(0.101562));
}
