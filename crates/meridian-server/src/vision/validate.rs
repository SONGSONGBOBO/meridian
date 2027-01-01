use super::{
    dto::{BoxLabel, Project},
    error::VisionError,
    image::{MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS},
};
use std::collections::HashSet;

pub(super) const MAX_IMAGES: usize = 2000;
pub(super) const MAX_BOXES_PER_IMAGE: usize = 200;
const MAX_CLASSES: usize = 200;
const EDGE_EPSILON: f64 = 1e-9;

pub(super) fn validate_id(id: &str) -> Result<(), VisionError> {
    if id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        Ok(())
    } else {
        Err(VisionError::bad_request(
            "ID 必须是 32 位小写十六进制字符串",
        ))
    }
}

pub(super) fn normalize_project_name(raw: &str) -> Result<String, VisionError> {
    normalize_text(raw, 100, 1024, "项目名称")
}

pub(super) fn normalize_image_name(raw: &str) -> Result<String, VisionError> {
    normalize_text(raw, 255, 2048, "图片名称")
}

pub(super) fn normalize_group(raw: &str, image_id: &str) -> Result<String, VisionError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(image_id.to_string());
    }
    normalize_text(trimmed, 128, 1024, "分组标识")
}

pub(super) fn normalize_classes(raw: &[String]) -> Result<Vec<String>, VisionError> {
    if raw.is_empty() {
        return Err(VisionError::bad_request("至少需要保留一个类别"));
    }
    if raw.len() > MAX_CLASSES {
        return Err(VisionError::bad_request(format!(
            "类别数量不能超过 {MAX_CLASSES}"
        )));
    }
    let mut classes = Vec::with_capacity(raw.len());
    let mut seen = HashSet::new();
    for class in raw {
        let normalized = normalize_text(class, 64, 512, "类别名称")?;
        if !seen.insert(normalized.clone()) {
            return Err(VisionError::bad_request(format!(
                "类别名称重复：{normalized}"
            )));
        }
        classes.push(normalized);
    }
    Ok(classes)
}

pub(super) fn validate_boxes_request(
    boxes: &[BoxLabel],
    classes_len: usize,
) -> Result<(), VisionError> {
    check_boxes(boxes, classes_len).map_err(VisionError::bad_request)
}

pub(super) fn validate_project_integrity(
    project: &Project,
    expected_id: Option<&str>,
) -> Result<(), VisionError> {
    let invalid = || VisionError::internal("项目数据损坏");
    if validate_id(&project.id).is_err()
        || expected_id.is_some_and(|expected| expected != project.id)
    {
        return Err(invalid());
    }
    if !text_is_stored(&project.name, 100, 1024) {
        return Err(invalid());
    }
    if project.classes.is_empty() || project.classes.len() > MAX_CLASSES {
        return Err(invalid());
    }
    let mut classes = HashSet::new();
    for class in &project.classes {
        if !text_is_stored(class, 64, 512) || !classes.insert(class) {
            return Err(invalid());
        }
    }
    if project.images.len() > MAX_IMAGES {
        return Err(invalid());
    }
    let mut image_ids = HashSet::new();
    for image in &project.images {
        if validate_id(&image.id).is_err()
            || !image_ids.insert(&image.id)
            || !text_is_stored(&image.name, 255, 2048)
            || !text_is_stored(&image.group, 128, 1024)
            || image.width == 0
            || image.height == 0
            || image.width > MAX_IMAGE_DIMENSION
            || image.height > MAX_IMAGE_DIMENSION
            || u64::from(image.width) * u64::from(image.height) > MAX_IMAGE_PIXELS
        {
            return Err(invalid());
        }
        check_boxes(&image.boxes, project.classes.len()).map_err(|_| invalid())?;
    }
    Ok(())
}

pub(super) fn next_revision(current: u64) -> Result<u64, VisionError> {
    current
        .checked_add(1)
        .ok_or_else(|| VisionError::internal("项目版本号已耗尽"))
}

pub(super) fn revision_conflict(current: u64) -> VisionError {
    VisionError::conflict(
        "revision_conflict",
        format!("项目版本已变化（当前 {current}），请刷新后重试"),
    )
}

fn normalize_text(
    raw: &str,
    max_chars: usize,
    max_bytes: usize,
    label: &str,
) -> Result<String, VisionError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(VisionError::bad_request(format!("{label}不能为空")));
    }
    if trimmed.chars().count() > max_chars || trimmed.len() > max_bytes {
        return Err(VisionError::bad_request(format!("{label}过长")));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(VisionError::bad_request(format!("{label}不能包含控制字符")));
    }
    Ok(trimmed.to_string())
}

fn check_boxes(boxes: &[BoxLabel], classes_len: usize) -> Result<(), String> {
    if boxes.len() > MAX_BOXES_PER_IMAGE {
        return Err(format!("单张图片最多标注 {MAX_BOXES_PER_IMAGE} 个框"));
    }
    for (index, label) in boxes.iter().enumerate() {
        let number = index + 1;
        let class_id = usize::try_from(label.class_id)
            .map_err(|_| format!("第 {number} 个框的类别编号无效"))?;
        if class_id >= classes_len {
            return Err(format!("第 {number} 个框的类别编号超出范围"));
        }
        if !label.x.is_finite()
            || !label.y.is_finite()
            || !label.w.is_finite()
            || !label.h.is_finite()
        {
            return Err(format!("第 {number} 个框的坐标必须是有限数值"));
        }
        if !(0.0..=1.0).contains(&label.x)
            || !(0.0..=1.0).contains(&label.y)
            || label.w <= 0.0
            || label.w > 1.0
            || label.h <= 0.0
            || label.h > 1.0
        {
            return Err(format!("第 {number} 个框的坐标必须位于 0..1"));
        }
        if label.x - label.w / 2.0 < -EDGE_EPSILON
            || label.x + label.w / 2.0 > 1.0 + EDGE_EPSILON
            || label.y - label.h / 2.0 < -EDGE_EPSILON
            || label.y + label.h / 2.0 > 1.0 + EDGE_EPSILON
        {
            return Err(format!("第 {number} 个框超出图片范围"));
        }
    }
    Ok(())
}

fn text_is_stored(value: &str, max_chars: usize, max_bytes: usize) -> bool {
    !value.is_empty()
        && value == value.trim()
        && value.chars().count() <= max_chars
        && value.len() <= max_bytes
        && !value.chars().any(char::is_control)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validation_rejects_boxes_outside_image_and_bad_classes() {
        assert!(check_boxes(
            &[BoxLabel {
                class_id: 0,
                x: 0.5,
                y: 0.5,
                w: 0.2,
                h: 0.2,
            }],
            1
        )
        .is_ok());
        assert!(check_boxes(
            &[BoxLabel {
                class_id: 0,
                x: 0.95,
                y: 0.5,
                w: 0.2,
                h: 0.2,
            }],
            1
        )
        .is_err());
        assert!(check_boxes(
            &[BoxLabel {
                class_id: 1,
                x: 0.5,
                y: 0.5,
                w: 0.2,
                h: 0.2,
            }],
            1
        )
        .is_err());
    }
}
