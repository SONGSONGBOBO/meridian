use std::{
    collections::HashSet,
    fs::{self, File, Metadata},
    io::{Cursor, ErrorKind, Read},
    path::Path,
};

use anyhow::{Context, Result, ensure};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

pub const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_FRAME_BASE64_CHARS: usize = MAX_IMAGE_BYTES.div_ceil(3) * 4;
const MAX_MODEL_BYTES: usize = 512 * 1024 * 1024;
const MAX_IMAGE_SIDE: u32 = 16_384;
const MAX_IMAGE_PIXELS: u64 = 32_000_000;
const BOX_TOLERANCE: f64 = 1e-4;

pub fn parse_object<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    ensure!(
        bytes.iter().find(|byte| !byte.is_ascii_whitespace()) == Some(&b'{'),
        "请求必须是 UTF-8 JSON 对象"
    );
    serde_json::from_slice(bytes).context("请求 JSON 无效")
}

pub fn validate_classes(classes: &[String]) -> Result<()> {
    ensure!(
        !classes.is_empty() && classes.len() <= 1000,
        "classes 数量必须在 1..1000"
    );
    let mut names = HashSet::with_capacity(classes.len());
    for (index, name) in classes.iter().enumerate() {
        ensure!(
            !name.trim().is_empty()
                && name.chars().count() <= 256
                && !name.chars().any(|character| character.is_ascii_control()),
            "classes[{index}] 必须是有效的非空类别名"
        );
        ensure!(names.insert(name), "classes 包含重复的类别名: {name}");
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct NormalizedBox {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl NormalizedBox {
    pub fn checked(self) -> Result<Self> {
        let edges = [
            self.x - self.w / 2.0,
            self.y - self.h / 2.0,
            self.x + self.w / 2.0,
            self.y + self.h / 2.0,
        ];
        ensure!(
            self.w > 0.0
                && self.h > 0.0
                && edges
                    .iter()
                    .all(|edge| (-BOX_TOLERANCE..=1.0 + BOX_TOLERANCE).contains(edge)),
            "框必须有正面积且位于归一化图像范围"
        );
        Self::from_edges(edges).context("裁剪后的框面积无效")
    }

    pub fn from_edges(edges: [f64; 4]) -> Option<Self> {
        let [left, top, right, bottom] = edges.map(|edge| edge.clamp(0.0, 1.0));
        (right > left && bottom > top).then_some(Self {
            x: (left + right) / 2.0,
            y: (top + bottom) / 2.0,
            w: right - left,
            h: bottom - top,
        })
    }
}

pub fn is_link_like(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

pub fn require_directory(path: &Path) -> Result<()> {
    let metadata =
        fs::symlink_metadata(path).with_context(|| format!("无法访问目录 {}", path.display()))?;
    ensure!(
        metadata.is_dir() && !is_link_like(&metadata),
        "{} 必须是普通目录",
        path.display()
    );
    Ok(())
}

pub fn ensure_directory(path: &Path) -> Result<()> {
    match fs::create_dir(path) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
        Err(error) => {
            return Err(error).with_context(|| format!("无法创建目录 {}", path.display()));
        }
    }
    require_directory(path)
}

pub fn file_metadata(path: &Path, limit: usize) -> Result<Metadata> {
    let metadata =
        fs::symlink_metadata(path).with_context(|| format!("无法访问文件 {}", path.display()))?;
    ensure!(
        metadata.is_file() && !is_link_like(&metadata),
        "{} 必须是普通文件",
        path.display()
    );
    ensure!(
        (1..=limit as u64).contains(&metadata.len()),
        "{} 的文件大小超出限制",
        path.display()
    );
    Ok(metadata)
}

pub fn model_metadata(path: &Path) -> Result<Metadata> {
    ensure!(
        path.is_absolute() && path.extension().is_some_and(|extension| extension == "bpk"),
        "模型必须是绝对路径的 .bpk 文件"
    );
    file_metadata(path, MAX_MODEL_BYTES)
}

pub fn read_file(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let metadata = file_metadata(path, limit)?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        !bytes.is_empty() && bytes.len() <= limit,
        "文件读取大小超出限制"
    );
    Ok(bytes)
}

pub fn validate_dimensions(width: u32, height: u32) -> Result<()> {
    ensure!(
        (1..=MAX_IMAGE_SIDE).contains(&width)
            && (1..=MAX_IMAGE_SIDE).contains(&height)
            && u64::from(width) * u64::from(height) <= MAX_IMAGE_PIXELS,
        "图像尺寸或像素数量超出限制"
    );
    Ok(())
}

pub fn decode_image(
    bytes: &[u8],
    format: ImageFormat,
    size: Option<(u32, u32)>,
) -> Result<DynamicImage> {
    ensure!(
        image::guess_format(bytes).ok() == Some(format),
        "图像内容与期望的 {format:?} 格式不符"
    );
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_SIDE);
    limits.max_image_height = Some(MAX_IMAGE_SIDE);
    limits.max_alloc = Some(MAX_IMAGE_PIXELS * 8);
    reader.limits(limits);

    let decoder = reader.into_decoder().context("无法读取图像头")?;
    let (width, height) = decoder.dimensions();
    validate_dimensions(width, height)?;
    if let Some(size) = size {
        ensure!((width, height) == size, "图像真实尺寸与项目记录不一致");
    }
    DynamicImage::from_decoder(decoder).context("图像无法解码或已损坏")
}
