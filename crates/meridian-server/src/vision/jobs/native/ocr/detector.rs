use image::{imageops, RgbImage};
use ort::session::Session;

use super::geometry::{minimum_area_rect, Point, Quad};
use super::{output, run, write_bgr_chw, MAX_SIDE};

const STAGE: &str = "文字检测";
const PIXEL_THRESHOLD: f32 = 0.3;
const BOX_THRESHOLD: f64 = 0.5;
const MIN_BOX_SIDE: f64 = 3.0;
const UNCLIP_RATIO: f64 = 1.6;
const MAX_BOXES: usize = 1000;

pub(super) fn detect(session: &mut Session, image: &RgbImage) -> Result<Vec<Quad>, String> {
    let (width, height) = image.dimensions();
    let padded_width = width.max(32);
    let padded_height = if height <= 30 || width > 8 * height {
        2 * (width / 8).max(30)
    } else {
        height
    };
    let (left, top) = ((padded_width - width) / 2, (padded_height - height) / 2);
    let padded = if (padded_width, padded_height) != (width, height) {
        let mut padded = RgbImage::new(padded_width, padded_height);
        imageops::replace(&mut padded, image, i64::from(left), i64::from(top));
        Some(padded)
    } else {
        None
    };
    let image = padded.as_ref().unwrap_or(image);
    let align = |side: u32| ((side + 16) / 32 * 32).max(32);
    let (det_width, det_height) = (align(padded_width), align(padded_height));
    let resized = (image.dimensions() != (det_width, det_height))
        .then(|| imageops::resize(image, det_width, det_height, imageops::FilterType::Triangle));
    let (tensor_width, tensor_height) = (det_width as usize, det_height as usize);
    let mut tensor = vec![0.0; 3 * tensor_width * tensor_height];
    write_bgr_chw(resized.as_ref().unwrap_or(image), tensor_width, &mut tensor);
    let outputs = run(session, [1, 3, tensor_height, tensor_width], tensor, STAGE)?;
    let (shape, probabilities) = output(&outputs, STAGE)?;
    let &[1, 1, map_height, map_width] = shape else {
        return Err(format!("OCR 检测图必须是 [1, 1, H, W]：{shape:?}"));
    };
    if !(1..=i64::from(MAX_SIDE)).contains(&map_width)
        || !(1..=i64::from(MAX_SIDE)).contains(&map_height)
    {
        return Err(format!("OCR 检测图尺寸无效：{shape:?}"));
    }
    let mut boxes = postprocess(probabilities, map_width as usize, map_height as usize)?;
    let x_scale = f64::from(padded_width) / map_width as f64;
    let y_scale = f64::from(padded_height) / map_height as f64;
    for quad in &mut boxes {
        for point in &mut quad.0 {
            point.x = point.x * x_scale - f64::from(left);
            point.y = point.y * y_scale - f64::from(top);
        }
    }
    boxes.retain(|quad| {
        let [x0, y0, x1, y1] = quad.bounds();
        x1.min(f64::from(width)) - x0.max(0.0) > MIN_BOX_SIDE
            && y1.min(f64::from(height)) - y0.max(0.0) > MIN_BOX_SIDE
    });
    reading_order(&mut boxes);
    Ok(boxes)
}

fn reading_order(boxes: &mut [Quad]) {
    boxes.sort_by(|a, b| {
        a.0[0]
            .y
            .total_cmp(&b.0[0].y)
            .then(a.0[0].x.total_cmp(&b.0[0].x))
    });
    let mut start = 0;
    while let Some(first) = boxes.get(start) {
        let end = start + boxes[start..].partition_point(|quad| quad.0[0].y < first.0[0].y + 10.0);
        boxes[start..end].sort_by(|a, b| a.0[0].x.total_cmp(&b.0[0].x));
        start = end;
    }
}

fn postprocess(probabilities: &[f32], width: usize, height: usize) -> Result<Vec<Quad>, String> {
    let (mut foreground, scores) = HeatMap::new(probabilities, width, height)?;
    let mut rows = vec![(usize::MAX, 0); height];
    let mut queue = Vec::new();
    let mut boundary = Vec::new();
    let mut boxes = Vec::new();
    for seed in 0..foreground.len() {
        if !std::mem::take(&mut foreground[seed]) {
            continue;
        }
        queue.clear();
        queue.push(seed);
        let mut cursor = 0;
        let first_row = seed / width;
        let mut last_row = first_row;
        while cursor < queue.len() {
            let pixel = queue[cursor];
            cursor += 1;
            let (x, y) = (pixel % width, pixel / width);
            rows[y].0 = rows[y].0.min(x);
            rows[y].1 = rows[y].1.max(x);
            last_row = last_row.max(y);
            for ny in y.saturating_sub(1)..=(y + 1).min(height - 1) {
                for nx in x.saturating_sub(1)..=(x + 1).min(width - 1) {
                    let neighbor = ny * width + nx;
                    if std::mem::take(&mut foreground[neighbor]) {
                        queue.push(neighbor);
                    }
                }
            }
        }

        // Row extrema retain the full component's convex hull.
        boundary.clear();
        for (offset, row) in rows[first_row..=last_row].iter_mut().enumerate() {
            let (left, right) = std::mem::replace(row, (usize::MAX, 0));
            let y = (first_row + offset) as f64;
            boundary.push(Point::new(left as f64, y));
            if left != right {
                boundary.push(Point::new(right as f64, y));
            }
        }
        let Some(rect) = minimum_area_rect(&mut boundary) else {
            continue;
        };
        let (w, h) = rect.size();
        if w.min(h) < MIN_BOX_SIDE || scores.score(rect.quad(0.0)) < BOX_THRESHOLD {
            continue;
        }
        let margin = w * h * UNCLIP_RATIO / (2.0 * (w + h));
        if w.min(h) + 2.0 * margin < MIN_BOX_SIDE + 2.0 {
            continue;
        }
        if boxes.len() == MAX_BOXES {
            return Err("OCR 候选区域超出单帧处理上限".into());
        }
        boxes.push(rect.quad(margin));
    }
    Ok(boxes)
}

struct HeatMap {
    width: usize,
    height: usize,
    row_sums: Vec<f64>,
}

impl HeatMap {
    fn new(values: &[f32], width: usize, height: usize) -> Result<(Vec<bool>, Self), String> {
        if values.len() != width * height {
            return Err("OCR 检测图数据长度无效".into());
        }
        let mut foreground = vec![false; values.len()];
        let stride = width + 1;
        let mut row_sums = vec![0.0; stride * height];
        for (y, row) in values.chunks_exact(width).enumerate() {
            let mut sum = 0.0;
            for (x, &probability) in row.iter().enumerate() {
                if !probability.is_finite() {
                    return Err("OCR 检测图包含非有限数值".into());
                }
                sum += f64::from(probability);
                row_sums[y * stride + x + 1] = sum;
                if probability > PIXEL_THRESHOLD {
                    // DB's 2x2 dilation with its default bottom-right anchor.
                    let end_y = (y + 1).min(height - 1);
                    let end_x = (x + 1).min(width - 1);
                    for ny in y..=end_y {
                        foreground[ny * width + x..=ny * width + end_x].fill(true);
                    }
                }
            }
        }
        Ok((
            foreground,
            Self {
                width,
                height,
                row_sums,
            },
        ))
    }

    fn score(&self, quad: Quad) -> f64 {
        let [_, top, _, bottom] = quad.bounds();
        let start_y = top.ceil().max(0.0) as usize;
        let end_y = (bottom.floor() as usize + 1).min(self.height);
        let mut sum = 0.0;
        let mut count = 0;
        for y in start_y..end_y {
            let Some((left, right)) = horizontal_span(quad, y as f64) else {
                continue;
            };
            let first = left.ceil().max(0.0) as usize;
            let last = (right.floor() as usize + 1).min(self.width);
            if last > first {
                let offset = y * (self.width + 1);
                sum += self.row_sums[offset + last] - self.row_sums[offset + first];
                count += last - first;
            }
        }
        if count == 0 {
            0.0
        } else {
            sum / count as f64
        }
    }
}

fn horizontal_span(quad: Quad, y: f64) -> Option<(f64, f64)> {
    let mut left = f64::INFINITY;
    let mut right = f64::NEG_INFINITY;
    for (&a, &b) in quad.0.iter().zip(quad.0.iter().cycle().skip(1)) {
        if y < a.y.min(b.y) || y > a.y.max(b.y) {
            continue;
        }
        if a.y == b.y {
            left = left.min(a.x.min(b.x));
            right = right.max(a.x.max(b.x));
        } else {
            let x = a.x + (b.x - a.x) * ((y - a.y) / (b.y - a.y));
            left = left.min(x);
            right = right.max(x);
        }
    }
    (left <= right && right >= 0.0).then_some((left, right))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn db_keeps_a_slanted_line_and_rejects_weak_and_tiny_regions() {
        let (width, height) = (80, 56);
        let mut heat = vec![0.02; width * height];
        for x in 12..60 {
            let y = 6 + x / 4;
            for row in y..y + 8 {
                heat[row * width + x] = 0.93;
            }
        }
        for y in 34..42 {
            heat[y * width + 14..y * width + 44].fill(0.42);
        }
        heat[48 * width + 7] = 0.99;
        let boxes = postprocess(&heat, width, height).unwrap();
        assert_eq!(boxes.len(), 1);
        let [a, b, _, _] = boxes[0].0;
        assert!(b.x - a.x > 47.0 && b.y - a.y > 10.0);
        assert!(boxes[0].size().1 > 8.0);
    }

    #[test]
    fn db_rejects_nonfinite_scores_and_excess_regions() {
        assert!(postprocess(&[0.0, f32::NAN], 2, 1).is_err());
        let side = 320;
        let mut heat = vec![0.0; side * side];
        for y in (0..side - 4).step_by(9) {
            for x in (0..side - 4).step_by(9) {
                for row in y..y + 4 {
                    heat[row * side + x..row * side + x + 4].fill(1.0);
                }
            }
        }
        assert!(postprocess(&heat, side, side).is_err());
    }
}
