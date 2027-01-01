use image::RgbImage;
use ort::session::Session;

use super::geometry::Quad;
use super::{output, run, write_bgr_chw};

pub(super) const BATCH_SIZE: usize = 6;
const HEIGHT: usize = 48;
const CLASSIFIER_WIDTH: usize = 192;
const CLASSIFIER_THRESHOLD: f32 = 0.9;
const RECOGNIZER_MIN_WIDTH: usize = 320;
const RECOGNIZER_MAX_WIDTH: usize = 1920;

pub(super) struct Recognition {
    classifier: Session,
    recognizer: Session,
    dictionary: Vec<String>,
}

impl Recognition {
    pub(super) fn new(classifier: Session, recognizer: Session) -> Result<Self, String> {
        let dictionary = {
            let metadata = recognizer
                .metadata()
                .map_err(|err| format!("OCR 无法读取识别模型元数据：{err}"))?;
            let characters = metadata
                .custom("character")
                .ok_or("OCR 识别模型缺少 character 字典元数据")?;
            let shape = recognizer.outputs()[0]
                .dtype()
                .tensor_shape()
                .ok_or("OCR 识别模型输出必须是张量")?;
            let &[_, _, classes] = &shape[..] else {
                return Err(format!("OCR 识别模型输出必须是 [N, T, C]：{shape:?}"));
            };
            parse_dictionary(&characters, classes)?
        };
        Ok(Self {
            classifier,
            recognizer,
            dictionary,
        })
    }

    pub(super) fn read_batch(
        &mut self,
        image: &RgbImage,
        regions: &mut [Quad],
    ) -> Result<Vec<(String, f64)>, String> {
        self.classify(image, regions)?;

        const STAGE: &str = "文字识别";
        let width = regions
            .iter()
            .map(|&quad| line_width(quad))
            .max()
            .unwrap_or(RECOGNIZER_MIN_WIDTH)
            .max(RECOGNIZER_MIN_WIDTH);
        let tensor = batch_input(image, regions, width);
        let outputs = run(
            &mut self.recognizer,
            [regions.len(), 3, HEIGHT, width],
            tensor,
            STAGE,
        )?;
        let (shape, data) = output(&outputs, STAGE)?;
        let &[batch, time, classes] = shape else {
            return Err(format!("OCR 文字识别输出必须是 [N, T, C]：{shape:?}"));
        };
        let classes_expected = self.dictionary.len() + 1;
        if batch != regions.len() as i64
            || classes != classes_expected as i64
            || !(1..=width as i64).contains(&time)
            || data.len() != regions.len() * time as usize * classes_expected
        {
            return Err(format!("OCR 文字识别输出形状无效：{shape:?}"));
        }
        data.chunks_exact(time as usize * classes_expected)
            .map(|steps| decode(steps, &self.dictionary))
            .collect()
    }

    fn classify(&mut self, image: &RgbImage, regions: &mut [Quad]) -> Result<(), String> {
        const STAGE: &str = "方向分类";
        let tensor = batch_input(image, regions, CLASSIFIER_WIDTH);
        let outputs = run(
            &mut self.classifier,
            [regions.len(), 3, HEIGHT, CLASSIFIER_WIDTH],
            tensor,
            STAGE,
        )?;
        let (shape, scores) = output(&outputs, STAGE)?;
        if shape != [regions.len() as i64, 2] || scores.len() != regions.len() * 2 {
            return Err(format!("OCR 方向分类输出形状无效：{shape:?}"));
        }
        apply_directions(regions, scores)
    }
}

pub(super) fn line_width(quad: Quad) -> usize {
    let (width, height) = quad.size();
    ((width / height * HEIGHT as f64).ceil() as usize).clamp(1, RECOGNIZER_MAX_WIDTH)
}

fn batch_input(image: &RgbImage, regions: &[Quad], width: usize) -> Vec<f32> {
    let mut tensor = vec![0.0; regions.len() * 3 * HEIGHT * width];
    for (&quad, input) in regions
        .iter()
        .zip(tensor.chunks_exact_mut(3 * HEIGHT * width))
    {
        let crop = quad.resample(image, line_width(quad).min(width) as u32, HEIGHT as u32);
        write_bgr_chw(&crop, width, input);
    }
    tensor
}

fn apply_directions(regions: &mut [Quad], scores: &[f32]) -> Result<(), String> {
    if scores.iter().any(|score| !score.is_finite()) {
        return Err("OCR 方向分类包含非有限数值".into());
    }
    for (region, scores) in regions.iter_mut().zip(scores.as_chunks::<2>().0) {
        let (upright, upside_down) = (scores[0], scores[1]);
        if upside_down > upright && upside_down > CLASSIFIER_THRESHOLD {
            region.0.rotate_left(2);
        }
    }
    Ok(())
}

fn parse_dictionary(metadata: &str, classes: i64) -> Result<Vec<String>, String> {
    let characters: Vec<_> = metadata.lines().collect();
    if classes != characters.len() as i64 + 2
        || characters.is_empty()
        || characters.iter().any(|line| line.is_empty())
    {
        return Err(format!(
            "OCR 字典的 {} 项与 {classes} 个识别类别不匹配",
            characters.len()
        ));
    }
    // CTC index zero is blank and PP-OCR appends a space after the metadata entries.
    Ok(characters
        .into_iter()
        .chain([" "])
        .map(str::to_owned)
        .collect())
}

fn decode(data: &[f32], dictionary: &[String]) -> Result<(String, f64), String> {
    let mut text = String::new();
    let mut previous = 0;
    let mut count = 0;
    let mut total = 0.0;
    for step in data.chunks_exact(dictionary.len() + 1) {
        let mut index = 0;
        let mut score = f32::NEG_INFINITY;
        for (candidate, &probability) in step.iter().enumerate() {
            if !probability.is_finite() {
                return Err("OCR 文字识别包含非有限数值".into());
            }
            if probability > score {
                index = candidate;
                score = probability;
            }
        }
        if index != 0 && index != previous {
            text.push_str(&dictionary[index - 1]);
            total += f64::from(score);
            count += 1;
        }
        previous = index;
    }
    let score = if count == 0 {
        0.0
    } else {
        (total / f64::from(count)).clamp(0.0, 1.0)
    };
    Ok((text, score))
}

#[cfg(test)]
mod tests {
    use super::super::geometry::Point;
    use super::*;

    #[test]
    fn ctc_resets_duplicates_on_blank_and_preserves_dictionary_order() {
        let dictionary = parse_dictionary("中\r\nA\n", 4).unwrap();
        let mut steps = Vec::new();
        for (index, score) in [(1, 0.6), (1, 0.7), (0, 1.0), (1, 0.8), (3, 0.9), (2, 0.5)] {
            let mut row = [0.0; 4];
            row[index] = score;
            steps.extend(row);
        }
        let (text, score) = decode(&steps, &dictionary).unwrap();
        assert_eq!(text, "中中 A");
        assert!((score - 0.7).abs() < 1e-7);
        assert_eq!(
            decode(&[1.0, 0.0, 0.0, 0.0], &dictionary).unwrap(),
            (String::new(), 0.0)
        );
        assert!(decode(&[f32::NAN, 0.0, 0.0, 0.0], &dictionary).is_err());
        assert!(parse_dictionary("中\nA", 5).is_err());
    }

    #[test]
    fn crop_orients_vertical_text_and_applies_confident_half_turns() {
        let region = Quad([
            Point::new(0.0, 0.0),
            Point::new(4.0, 0.0),
            Point::new(4.0, 12.0),
            Point::new(0.0, 12.0),
        ])
        .orient_line();
        assert_eq!(region.size(), (12.0, 4.0));
        assert_eq!((region.0[0].x, region.0[0].y), (4.0, 0.0));
        let mut regions = [region; 2];
        apply_directions(&mut regions, &[0.15, 0.85, 0.04, 0.96]).unwrap();
        assert_eq!((regions[0].0[0].x, regions[0].0[0].y), (4.0, 0.0));
        assert_eq!((regions[1].0[0].x, regions[1].0[0].y), (0.0, 12.0));
        assert!(!regions[0].reads_backwards());
        assert!(regions[1].reads_backwards());
    }
}
