use super::{
    dto::{validation_groups, BoxLabel, Project, Sample},
    error::VisionError,
    image::{find_image_file, verify_image_file},
};
use meridian_core::CoreError;
use std::collections::HashSet;
use std::fs::File;
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;

pub(super) fn build_dataset_zip(
    project_dir: &Path,
    project: &Project,
) -> Result<(File, u64), VisionError> {
    let mut reviewed: Vec<&Sample> = project
        .images
        .iter()
        .filter(|image| image.reviewed)
        .collect();
    if reviewed.is_empty() {
        return Err(VisionError::conflict(
            "dataset_empty",
            "没有已审核样本可导出",
        ));
    }
    reviewed.sort_by(|left, right| {
        left.group
            .cmp(&right.group)
            .then_with(|| left.id.cmp(&right.id))
    });
    let val_groups: HashSet<String> = validation_groups(project).into_iter().collect();
    let has_val = !val_groups.is_empty();
    let yaml = dataset_yaml(project, has_val);

    let mut file = tempfile::tempfile_in(project_dir)?;
    {
        let mut archive = zip::ZipWriter::new(&mut file);
        let text_options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .unix_permissions(0o644);
        let image_options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored)
            .unix_permissions(0o644);
        archive
            .start_file("data.yaml", text_options)
            .map_err(zip_error)?;
        archive.write_all(yaml.as_bytes())?;

        for sample in reviewed {
            let split = if val_groups.contains(&sample.group) {
                "val"
            } else {
                "train"
            };
            let (path, format) = find_image_file(project_dir, &sample.id)?
                .ok_or_else(|| VisionError::internal("图片文件缺失"))?;
            let bytes = verify_image_file(&path, format, sample.width, sample.height)?;
            let image_name = format!("images/{split}/{}.{}", sample.id, format.extension());
            archive
                .start_file(image_name, image_options)
                .map_err(zip_error)?;
            archive.write_all(&bytes)?;

            let label_name = format!("labels/{split}/{}.txt", sample.id);
            archive
                .start_file(label_name, text_options)
                .map_err(zip_error)?;
            archive.write_all(labels_text(&sample.boxes).as_bytes())?;
        }
        archive.finish().map_err(zip_error)?;
    }
    file.seek(SeekFrom::Start(0))?;
    let length = file.metadata()?.len();
    Ok((file, length))
}

fn labels_text(boxes: &[BoxLabel]) -> String {
    let mut output = String::new();
    for label in boxes {
        let x = clean_zero(label.x);
        let y = clean_zero(label.y);
        let w = clean_zero(label.w);
        let h = clean_zero(label.h);
        output.push_str(&format!("{} {x} {y} {w} {h}\n", label.class_id));
    }
    output
}

fn clean_zero(value: f64) -> f64 {
    if value == 0.0 {
        0.0
    } else {
        value
    }
}

fn dataset_yaml(project: &Project, has_val: bool) -> String {
    let mut yaml = String::new();
    yaml.push_str("path: .\n");
    yaml.push_str("train: images/train\n");
    if has_val {
        yaml.push_str("val: images/val\n");
    }
    yaml.push_str(&format!("nc: {}\n", project.classes.len()));
    yaml.push_str("names:\n");
    for class in &project.classes {
        let quoted = serde_json::to_string(class).unwrap_or_else(|_| "\"\"".to_string());
        yaml.push_str("  - ");
        yaml.push_str(&quoted);
        yaml.push('\n');
    }
    yaml
}

fn zip_error(error: zip::result::ZipError) -> VisionError {
    VisionError::Core(CoreError::Io(std::io::Error::other(error.to_string())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_keep_yolo_center_coordinates_and_empty_negative_samples() {
        assert_eq!(labels_text(&[]), "");
        assert_eq!(
            labels_text(&[BoxLabel {
                class_id: 2,
                x: 0.5,
                y: 0.25,
                w: 0.2,
                h: 0.1,
            }]),
            "2 0.5 0.25 0.2 0.1\n"
        );
    }
}
