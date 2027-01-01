use image::{Rgb, RgbImage};

#[derive(Clone, Copy, Debug)]
pub(super) struct Point {
    pub(super) x: f64,
    pub(super) y: f64,
}

impl Point {
    pub(super) fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }

    fn delta(self, start: Self) -> Self {
        Self::new(self.x - start.x, self.y - start.y)
    }

    fn dot(self, other: Self) -> f64 {
        self.x * other.x + self.y * other.y
    }

    fn length(self) -> f64 {
        self.x.hypot(self.y)
    }
}

// Points run clockwise from the top-left in the crop's local orientation.
#[derive(Clone, Copy, Debug)]
pub(super) struct Quad(pub(super) [Point; 4]);

impl Quad {
    pub(super) fn bounds(self) -> [f64; 4] {
        let [first, rest @ ..] = self.0;
        let mut bounds = [first.x, first.y, first.x, first.y];
        for point in rest {
            bounds[0] = bounds[0].min(point.x);
            bounds[1] = bounds[1].min(point.y);
            bounds[2] = bounds[2].max(point.x);
            bounds[3] = bounds[3].max(point.y);
        }
        bounds
    }

    pub(super) fn size(self) -> (f64, f64) {
        let [origin, right, _, bottom] = self.0;
        (right.delta(origin).length(), bottom.delta(origin).length())
    }

    pub(super) fn orient_line(mut self) -> Self {
        let (width, height) = self.size();
        if height >= width * 1.5 {
            self.0.rotate_left(1);
        }
        self
    }

    pub(super) fn reads_backwards(self) -> bool {
        let edge = self.0[1].delta(self.0[0]);
        if edge.x.abs() >= edge.y.abs() {
            edge.x < 0.0
        } else {
            edge.y < 0.0
        }
    }

    pub(super) fn resample(self, image: &RgbImage, width: u32, height: u32) -> RgbImage {
        let [origin, right, _, bottom] = self.0;
        let horizontal = right.delta(origin);
        let vertical = bottom.delta(origin);
        // The detector's rotated rectangles stay parallelograms after resize.
        RgbImage::from_fn(width, height, |x, y| {
            let u = (f64::from(x) + 0.5) / f64::from(width);
            let v = (f64::from(y) + 0.5) / f64::from(height);
            let x = origin.x + horizontal.x * u + vertical.x * v;
            let y = origin.y + horizontal.y * u + vertical.y * v;
            bilinear(image, x, y)
        })
    }
}

fn bilinear(image: &RgbImage, x: f64, y: f64) -> Rgb<u8> {
    let x = x.clamp(0.0, f64::from(image.width() - 1));
    let y = y.clamp(0.0, f64::from(image.height() - 1));
    let x0 = x as u32;
    let y0 = y as u32;
    let x1 = (x0 + 1).min(image.width() - 1);
    let y1 = (y0 + 1).min(image.height() - 1);
    let dx = x - f64::from(x0);
    let dy = y - f64::from(y0);
    let top_left = image.get_pixel(x0, y0);
    let top_right = image.get_pixel(x1, y0);
    let bottom_left = image.get_pixel(x0, y1);
    let bottom_right = image.get_pixel(x1, y1);
    Rgb(std::array::from_fn(|channel| {
        let top = f64::from(top_left[channel]) * (1.0 - dx) + f64::from(top_right[channel]) * dx;
        let bottom =
            f64::from(bottom_left[channel]) * (1.0 - dx) + f64::from(bottom_right[channel]) * dx;
        (top * (1.0 - dy) + bottom * dy).round() as u8
    }))
}

#[derive(Clone, Copy)]
pub(super) struct RotatedRect {
    horizontal: Point,
    vertical: Point,
    bounds: [f64; 4],
}

impl RotatedRect {
    pub(super) fn size(self) -> (f64, f64) {
        let [left, top, right, bottom] = self.bounds;
        (right - left, bottom - top)
    }

    pub(super) fn quad(self, margin: f64) -> Quad {
        let [left, top, right, bottom] = self.bounds;
        let point = |x, y| {
            Point::new(
                x * self.horizontal.x + y * self.vertical.x,
                x * self.horizontal.y + y * self.vertical.y,
            )
        };
        Quad([
            point(left - margin, top - margin),
            point(right + margin, top - margin),
            point(right + margin, bottom + margin),
            point(left - margin, bottom + margin),
        ])
    }
}

pub(super) fn minimum_area_rect(points: &mut [Point]) -> Option<RotatedRect> {
    let hull = convex_hull(points);
    let mut best = None;
    let mut min_area = f64::INFINITY;
    for (&start, &end) in hull.iter().zip(hull.iter().cycle().skip(1)) {
        let edge = end.delta(start);
        let mut axis = if edge.x.abs() >= edge.y.abs() {
            edge
        } else {
            Point::new(edge.y, -edge.x)
        };
        let length = axis.length().copysign(axis.x);
        if length == 0.0 {
            continue;
        }
        axis = Point::new(axis.x / length, axis.y / length);
        let vertical = Point::new(-axis.y, axis.x);
        let mut bounds = [
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        ];
        for &point in &hull {
            let x = point.dot(axis);
            let y = point.dot(vertical);
            bounds[0] = bounds[0].min(x);
            bounds[1] = bounds[1].min(y);
            bounds[2] = bounds[2].max(x);
            bounds[3] = bounds[3].max(y);
        }
        let rect = RotatedRect {
            horizontal: axis,
            vertical,
            bounds,
        };
        let (width, height) = rect.size();
        let area = width * height;
        if area < min_area {
            best = Some(rect);
            min_area = area;
        }
    }
    best
}

fn convex_hull(points: &mut [Point]) -> Vec<Point> {
    points.sort_unstable_by(|a, b| a.x.total_cmp(&b.x).then(a.y.total_cmp(&b.y)));
    if points.len() < 3 {
        return points.to_vec();
    }
    let mut hull = Vec::with_capacity(points.len());
    for &point in points.iter() {
        push_corner(&mut hull, point, 1);
    }
    let lower = hull.len();
    for &point in points[..points.len() - 1].iter().rev() {
        push_corner(&mut hull, point, lower);
    }
    hull.pop();
    hull
}

fn push_corner(hull: &mut Vec<Point>, point: Point, min_length: usize) {
    while hull.len() > min_length {
        let a = hull[hull.len() - 2];
        let b = hull[hull.len() - 1].delta(a);
        let c = point.delta(a);
        if b.x * c.y - b.y * c.x > 0.0 {
            break;
        }
        hull.pop();
    }
    hull.push(point);
}
