use super::{
    error::VisionError,
    storage_fs::{
        checked_existing_dir, is_reparse_point, open_private_new, read_file_checked,
        sync_parent_dir,
    },
    validate::validate_id,
};
use std::ffi::OsStr;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use uuid::Uuid;

pub(super) const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
pub(super) const MAX_IMAGE_DIMENSION: u32 = 8192;
pub(super) const MAX_IMAGE_PIXELS: u64 = 33_554_432;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ImageFormat {
    Jpeg,
    Png,
}

impl ImageFormat {
    pub(super) fn extension(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
        }
    }

    pub(super) fn mime(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct ImageInfo {
    pub(super) format: ImageFormat,
    pub(super) width: u32,
    pub(super) height: u32,
}

pub(super) fn inspect_image(bytes: &[u8]) -> Result<ImageInfo, VisionError> {
    if bytes.is_empty() {
        return Err(VisionError::bad_request("图片内容为空"));
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(VisionError::payload_too_large("图片不能超过 8 MiB"));
    }
    let (format, width, height) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let (width, height) = png_dimensions(bytes)
            .ok_or_else(|| VisionError::bad_request("PNG 图片数据损坏或不完整"))?;
        (ImageFormat::Png, width, height)
    } else if bytes.starts_with(&[0xff, 0xd8]) {
        let (width, height) = jpeg_dimensions(bytes)
            .ok_or_else(|| VisionError::bad_request("JPEG 图片数据损坏或不完整"))?;
        (ImageFormat::Jpeg, width, height)
    } else {
        return Err(VisionError::bad_request("仅支持 JPEG 或 PNG 图片"));
    };
    if width == 0 || height == 0 {
        return Err(VisionError::bad_request("图片尺寸无效"));
    }
    if width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION {
        return Err(VisionError::bad_request(format!(
            "图片边长不能超过 {MAX_IMAGE_DIMENSION} 像素"
        )));
    }
    if u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
        return Err(VisionError::bad_request(format!(
            "图片像素总数不能超过 {MAX_IMAGE_PIXELS}"
        )));
    }
    Ok(ImageInfo {
        format,
        width,
        height,
    })
}

pub(super) fn write_new_image(
    images_dir: &Path,
    image_id: &str,
    format: ImageFormat,
    bytes: &[u8],
) -> Result<PathBuf, VisionError> {
    let target = images_dir.join(format!("{image_id}.{}", format.extension()));
    match fs::symlink_metadata(&target) {
        Ok(_) => return Err(VisionError::internal("图片文件已存在")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let temp = images_dir.join(format!(".{image_id}.{}.tmp", Uuid::new_v4().simple()));
    let mut file = open_private_new(&temp)?;
    let result = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        file.flush()?;
        file.sync_all()
    })();
    drop(file);
    if let Err(error) = result {
        let _ = fs::remove_file(&temp);
        return Err(error.into());
    }
    if let Err(error) = fs::rename(&temp, &target) {
        let _ = fs::remove_file(&temp);
        return Err(error.into());
    }
    sync_parent_dir(images_dir);
    Ok(target)
}

pub(super) fn read_image_path(
    path: &Path,
    format: ImageFormat,
) -> Result<(Vec<u8>, ImageInfo), VisionError> {
    let parent = path
        .parent()
        .ok_or_else(|| VisionError::internal("图片存储状态异常"))?;
    let filename = path
        .file_name()
        .and_then(OsStr::to_str)
        .ok_or_else(|| VisionError::internal("图片存储状态异常"))?;
    if !filename.ends_with(&format!(".{}", format.extension())) {
        return Err(VisionError::internal("图片扩展名异常"));
    }
    let bytes =
        read_file_checked(parent, filename, MAX_IMAGE_BYTES as u64).map_err(
            |error| match error {
                VisionError::Core(meridian_core::CoreError::NotFound(_)) => {
                    VisionError::internal("图片文件缺失")
                }
                other => other,
            },
        )?;
    let info = inspect_image(&bytes).map_err(|_| VisionError::internal("图片文件损坏"))?;
    if info.format != format {
        return Err(VisionError::internal("图片格式与扩展名不一致"));
    }
    Ok((bytes, info))
}

pub(super) fn verify_image_file(
    path: &Path,
    format: ImageFormat,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, VisionError> {
    let (bytes, info) = read_image_path(path, format)?;
    if info.format != format || info.width != width || info.height != height {
        return Err(VisionError::internal("图片文件与项目记录不一致"));
    }
    Ok(bytes)
}

pub(super) fn find_image_file(
    project_dir: &Path,
    image_id: &str,
) -> Result<Option<(PathBuf, ImageFormat)>, VisionError> {
    validate_id(image_id)?;
    let images_dir = images_dir(project_dir)?;
    let mut found = Vec::new();
    for format in [ImageFormat::Jpeg, ImageFormat::Png] {
        let path = images_dir.join(format!("{image_id}.{}", format.extension()));
        match fs::symlink_metadata(&path) {
            Ok(metadata) => {
                if is_reparse_point(&metadata) {
                    return Err(VisionError::forbidden("图片不能是链接或重解析点"));
                }
                if !metadata.is_file() {
                    return Err(VisionError::internal("图片存储状态异常"));
                }
                let canonical = fs::canonicalize(&path)?;
                if canonical.parent() != Some(images_dir.as_path()) {
                    return Err(VisionError::forbidden("图片路径越出项目目录"));
                }
                found.push((path, format));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    if found.len() > 1 {
        return Err(VisionError::internal("同一图片存在多个格式文件"));
    }
    Ok(found.pop())
}

pub(super) fn images_dir(project_dir: &Path) -> Result<PathBuf, VisionError> {
    let images = project_dir.join("images");
    let metadata = fs::symlink_metadata(&images).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            VisionError::internal("项目图片目录缺失")
        } else {
            VisionError::from(error)
        }
    })?;
    if is_reparse_point(&metadata) {
        return Err(VisionError::forbidden("项目图片目录不能是链接或别名目录"));
    }
    if !metadata.is_dir() {
        return Err(VisionError::internal("项目图片目录损坏"));
    }
    let canonical_dir = checked_existing_dir(project_dir)?;
    let canonical_images = fs::canonicalize(&images)?;
    if canonical_images.parent() != Some(canonical_dir.as_path())
        || !canonical_images.starts_with(&canonical_dir)
    {
        return Err(VisionError::forbidden("项目图片目录越界"));
    }
    Ok(canonical_images)
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 33 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return None;
    }
    let mut offset = 8usize;
    let mut dimensions = None;
    let mut saw_idat = false;
    let mut saw_idat_data = false;
    let mut zlib_header = [0u8; 2];
    let mut zlib_header_len = 0usize;
    let mut saw_iend = false;
    let mut chunk_index = 0usize;
    while offset < bytes.len() {
        if bytes.len().saturating_sub(offset) < 12 {
            return None;
        }
        let data_len = u32::from_be_bytes(bytes[offset..offset + 4].try_into().ok()?) as usize;
        let chunk_len = 12usize.checked_add(data_len)?;
        if chunk_len > bytes.len().saturating_sub(offset) {
            return None;
        }
        let kind = &bytes[offset + 4..offset + 8];
        let data = &bytes[offset + 8..offset + 8 + data_len];
        let stored_crc = u32::from_be_bytes(
            bytes[offset + 8 + data_len..offset + 12 + data_len]
                .try_into()
                .ok()?,
        );
        if crc32(&bytes[offset + 4..offset + 8 + data_len]) != stored_crc {
            return None;
        }
        if chunk_index == 0 {
            if kind != b"IHDR" || data_len != 13 {
                return None;
            }
            let width = u32::from_be_bytes(data[0..4].try_into().ok()?);
            let height = u32::from_be_bytes(data[4..8].try_into().ok()?);
            let bit_depth = data[8];
            let color_type = data[9];
            let valid_depth = match color_type {
                0 => matches!(bit_depth, 1 | 2 | 4 | 8 | 16),
                2 | 4 | 6 => matches!(bit_depth, 8 | 16),
                3 => matches!(bit_depth, 1 | 2 | 4 | 8),
                _ => false,
            };
            if !valid_depth || data[10] != 0 || data[11] != 0 || !matches!(data[12], 0 | 1) {
                return None;
            }
            dimensions = Some((width, height));
        } else {
            if kind == b"IHDR" {
                return None;
            }
            if kind == b"IDAT" {
                saw_idat = true;
                if !saw_idat_data {
                    for &byte in data {
                        if zlib_header_len < 2 {
                            zlib_header[zlib_header_len] = byte;
                            zlib_header_len += 1;
                        }
                        if zlib_header_len == 2 {
                            let cmf = zlib_header[0];
                            let flg = zlib_header[1];
                            let valid_zlib = (cmf & 0x0f) == 8
                                && (cmf >> 4) <= 7
                                && (flg & 0x20) == 0
                                && (u16::from_be_bytes([cmf, flg]) % 31) == 0;
                            if !valid_zlib {
                                return None;
                            }
                            saw_idat_data = true;
                            break;
                        }
                    }
                }
            } else if kind == b"IEND" {
                if data_len != 0 || !saw_idat || !saw_idat_data {
                    return None;
                }
                saw_iend = true;
                offset = offset.checked_add(chunk_len)?;
                if offset != bytes.len() {
                    return None;
                }
                break;
            }
        }
        offset = offset.checked_add(chunk_len)?;
        chunk_index += 1;
    }
    if saw_iend && saw_idat && saw_idat_data {
        dimensions
    } else {
        None
    }
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 4 || bytes[0] != 0xff || bytes[1] != 0xd8 {
        return None;
    }
    let mut offset = 2usize;
    let mut dimensions = None;
    let mut saw_sos = false;
    loop {
        if offset >= bytes.len() || bytes[offset] != 0xff {
            return None;
        }
        while offset < bytes.len() && bytes[offset] == 0xff {
            offset += 1;
        }
        let marker = *bytes.get(offset)?;
        offset += 1;
        match marker {
            0x00 | 0xd8 => return None,
            0xd9 => {
                return if saw_sos && dimensions.is_some() && offset == bytes.len() {
                    dimensions
                } else {
                    None
                };
            }
            0x01 | 0xd0..=0xd7 => continue,
            _ => {}
        }
        let length_bytes = bytes.get(offset..offset + 2)?;
        let segment_length = usize::from(u16::from_be_bytes([length_bytes[0], length_bytes[1]]));
        if segment_length < 2 || offset.checked_add(segment_length)? > bytes.len() {
            return None;
        }
        if is_sof(marker) {
            if saw_sos || segment_length < 8 {
                return None;
            }
            let precision = bytes[offset + 2];
            let height = u32::from(u16::from_be_bytes([bytes[offset + 3], bytes[offset + 4]]));
            let width = u32::from(u16::from_be_bytes([bytes[offset + 5], bytes[offset + 6]]));
            let components = bytes[offset + 7];
            if precision == 0 || components == 0 {
                return None;
            }
            dimensions = Some((width, height));
        }
        let is_sos = marker == 0xda;
        if is_sos && (dimensions.is_none() || segment_length < 8) {
            return None;
        }
        offset += segment_length;
        if is_sos {
            saw_sos = true;
            loop {
                if offset >= bytes.len() {
                    return None;
                }
                if bytes[offset] != 0xff {
                    offset += 1;
                    continue;
                }
                let marker_start = offset;
                let mut next = offset + 1;
                while next < bytes.len() && bytes[next] == 0xff {
                    next += 1;
                }
                if next >= bytes.len() {
                    return None;
                }
                match bytes[next] {
                    0x00 | 0x01 | 0xd0..=0xd7 => offset = next + 1,
                    _ => {
                        offset = marker_start;
                        break;
                    }
                }
            }
        }
    }
}

fn is_sof(marker: u8) -> bool {
    matches!(
        marker,
        0xc0 | 0xc1 | 0xc2 | 0xc3 | 0xc5 | 0xc6 | 0xc7 | 0xc9 | 0xca | 0xcb | 0xcd | 0xce | 0xcf
    )
}

fn crc32(bytes: &[u8]) -> u32 {
    static TABLE: OnceLock<[u32; 256]> = OnceLock::new();
    let table = TABLE.get_or_init(|| {
        let mut table = [0u32; 256];
        for (index, slot) in table.iter_mut().enumerate() {
            let mut value = index as u32;
            for _ in 0..8 {
                value = if value & 1 != 0 {
                    0xedb8_8320 ^ (value >> 1)
                } else {
                    value >> 1
                };
            }
            *slot = value;
        }
        table
    });
    let mut crc = 0xffff_ffffu32;
    for &byte in bytes {
        crc = table[((crc ^ u32::from(byte)) & 0xff) as usize] ^ (crc >> 8);
    }
    !crc
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png_chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut chunk = Vec::new();
        chunk.extend_from_slice(&(data.len() as u32).to_be_bytes());
        chunk.extend_from_slice(kind);
        chunk.extend_from_slice(data);
        let mut crc_input = kind.to_vec();
        crc_input.extend_from_slice(data);
        chunk.extend_from_slice(&crc32(&crc_input).to_be_bytes());
        chunk
    }

    fn png_file(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
        bytes.extend_from_slice(&png_chunk(b"IHDR", &ihdr));
        bytes.extend_from_slice(&png_chunk(b"IDAT", &[0x78, 0x9c, 0x00]));
        bytes.extend_from_slice(&png_chunk(b"IEND", &[]));
        bytes
    }

    fn jpeg_file(width: u16, height: u16) -> Vec<u8> {
        let mut bytes = vec![0xff, 0xd8];
        bytes.extend_from_slice(&[0xff, 0xc0, 0x00, 0x0b, 8]);
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&[1, 1, 0x11, 0]);
        bytes.extend_from_slice(&[0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0]);
        bytes.extend_from_slice(&[0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd9]);
        bytes
    }

    #[test]
    fn image_inspection_accepts_structurally_complete_jpeg_and_png() {
        let png = inspect_image(&png_file(64, 48)).unwrap();
        assert_eq!(png.format, ImageFormat::Png);
        assert_eq!((png.width, png.height), (64, 48));
        let jpeg = inspect_image(&jpeg_file(32, 24)).unwrap();
        assert_eq!(jpeg.format, ImageFormat::Jpeg);
        assert_eq!((jpeg.width, jpeg.height), (32, 24));
    }

    #[test]
    fn image_inspection_rejects_forged_headers_and_truncated_files() {
        let png = png_file(64, 48);
        assert!(inspect_image(&png[..33]).is_err());
        let no_iend = &png[..png.len() - 12];
        assert!(inspect_image(no_iend).is_err());
        let mut corrupted_idat = png.clone();
        let idat_offset = 8 + 25 + 10;
        corrupted_idat[idat_offset] ^= 0xff;
        assert!(inspect_image(&corrupted_idat).is_err());

        let jpeg = jpeg_file(32, 24);
        let sof_only = &jpeg[..jpeg.len() - 12];
        assert!(inspect_image(sof_only).is_err());
        assert!(inspect_image(&jpeg[..jpeg.len() - 2]).is_err());
        let mut no_sos = vec![
            0xff, 0xd8, 0xff, 0xc0, 0x00, 0x08, 8, 0, 24, 0, 32, 1, 0xff, 0xd9,
        ];
        assert!(inspect_image(&no_sos).is_err());
        no_sos.push(0);
        assert!(inspect_image(&no_sos).is_err());
    }

    #[test]
    fn image_inspection_rejects_oversized_dimensions_and_pixels() {
        assert!(inspect_image(&png_file(MAX_IMAGE_DIMENSION + 1, 1)).is_err());
        assert!(inspect_image(&png_file(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION)).is_err());
    }
}
