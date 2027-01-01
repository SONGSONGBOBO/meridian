use crate::vision::image::{MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS};
use image::RgbImage;

const PADDING: f32 = 114.0 / 255.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Letterbox {
    source: (u32, u32),
    width: usize,
    height: usize,
    left: usize,
    top: usize,
}

impl Letterbox {
    pub(super) fn new(source: (u32, u32), side: usize) -> Result<Self, String> {
        let (width, height) = source;
        if width == 0
            || height == 0
            || width.max(height) > MAX_IMAGE_DIMENSION
            || u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS
        {
            return Err("ONNX YOLO 原始图片尺寸超出 Vision 限制".to_owned());
        }
        let gain = side as f64 / f64::from(width.max(height));
        let width = (f64::from(width) * gain).round_ties_even().max(1.0) as usize;
        let height = (f64::from(height) * gain).round_ties_even().max(1.0) as usize;
        let left = (side - width) / 2;
        let top = (side - height) / 2;
        Ok(Self {
            source,
            width,
            height,
            left,
            top,
        })
    }

    pub(super) fn unpad(self, x: f64, y: f64) -> (f64, f64) {
        (
            ((x - self.left as f64) / self.width as f64).clamp(0.0, 1.0),
            ((y - self.top as f64) / self.height as f64).clamp(0.0, 1.0),
        )
    }
}

pub(super) struct Preprocessor {
    side: usize,
    tensor: Vec<f32>,
    letterbox: Option<Letterbox>,
    columns: Vec<Sample>,
    rows: Vec<Sample>,
}

impl Preprocessor {
    pub(super) fn new(side: usize) -> Self {
        Self {
            side,
            tensor: vec![PADDING; 3 * side * side],
            letterbox: None,
            columns: Vec::new(),
            rows: Vec::new(),
        }
    }

    pub(super) fn pixels(&self) -> &[f32] {
        &self.tensor
    }

    pub(super) fn prepare(&mut self, image: &RgbImage) -> Result<(Letterbox, &[f32]), String> {
        let layout = Letterbox::new(image.dimensions(), self.side)?;
        if self.letterbox != Some(layout) {
            self.tensor.fill(PADDING);
            prepare_axis(&mut self.columns, layout.source.0 as usize, layout.width);
            prepare_axis(&mut self.rows, layout.source.1 as usize, layout.height);
            self.letterbox = Some(layout);
        }

        let row_bytes = layout.source.0 as usize * 3;
        let pixels = image.as_raw();
        let plane_len = self.side * self.side;
        let (red, remaining) = self.tensor.split_at_mut(plane_len);
        let (green, blue) = remaining.split_at_mut(plane_len);
        for (y, row) in self.rows.iter().enumerate() {
            let top = &pixels[row.first * row_bytes..][..row_bytes];
            let bottom = &pixels[row.second * row_bytes..][..row_bytes];
            let offset = (layout.top + y) * self.side + layout.left;
            for (x, column) in self.columns.iter().enumerate() {
                let first = column.first * 3;
                let second = column.second * 3;
                let sample = |channel| {
                    let top = lerp(
                        f32::from(top[first + channel]),
                        f32::from(top[second + channel]),
                        column.weight,
                    );
                    let bottom = lerp(
                        f32::from(bottom[first + channel]),
                        f32::from(bottom[second + channel]),
                        column.weight,
                    );
                    lerp(top, bottom, row.weight).round() / 255.0
                };
                red[offset + x] = sample(0);
                green[offset + x] = sample(1);
                blue[offset + x] = sample(2);
            }
        }
        Ok((layout, &self.tensor))
    }
}

struct Sample {
    first: usize,
    second: usize,
    weight: f32,
}

fn prepare_axis(samples: &mut Vec<Sample>, input: usize, output: usize) {
    let scale = input as f64 / output as f64;
    let last = input - 1;
    samples.clear();
    samples.extend((0..output).map(|index| {
        // OpenCV INTER_LINEAR maps the destination pixel centre to the source.
        let centre = ((index as f64 + 0.5) * scale - 0.5).clamp(0.0, last as f64);
        let first = centre.floor() as usize;
        Sample {
            first,
            second: (first + 1).min(last),
            weight: (centre - first as f64) as f32,
        }
    }));
}

fn lerp(first: f32, second: f32, weight: f32) -> f32 {
    first + (second - first) * weight
}
