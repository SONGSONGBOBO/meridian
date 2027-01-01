//! Checksums are verified on a cold load and on export. Hot requests only stat the files.
use super::model::{JobStatus, Trainer};
use super::storage;
use crate::vision::{dto::Project, storage_fs::root_identity, STANDALONE_ROOT};
use meridian_core::CoreError;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

#[derive(Debug, PartialEq)]
struct Stamp(u64, SystemTime);

fn stamp(path: &Path) -> Result<Stamp, CoreError> {
    let meta = fs::symlink_metadata(path)?;
    if storage::is_link_like(&meta)
        || !meta.is_file()
        || meta.len() == 0
        || meta.len() > 512 * 1024 * 1024
    {
        return Err(CoreError::forbidden("模型文件不符合要求"));
    }
    Ok(Stamp(meta.len(), meta.modified()?))
}

#[derive(Debug, PartialEq)]
pub(super) struct Identity {
    pub(super) path: PathBuf,
    source: Option<Stamp>,
    onnx: Stamp,
    manifest: Stamp,
    classes: Vec<String>,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema: u32,
    format: String,
    imgsz: u32,
    opset: u32,
    classes: Vec<String>,
    sha256: String,
    source_sha256: String,
}

fn digest(path: &Path) -> Result<String, CoreError> {
    let mut sha = Sha256::new();
    let mut reader = fs::File::open(path)?.take(512 * 1024 * 1024 + 1);
    std::io::copy(&mut reader, &mut sha)?;
    Ok(format!("{:x}", sha.finalize()))
}

impl Identity {
    pub(super) fn new(model: &Path, classes: &[String]) -> Result<Self, CoreError> {
        let path = model.with_file_name("best.onnx");
        let manifest_path = model.with_file_name("best.onnx.json");
        let missing = |error| match error {
            CoreError::Io(ref e) if e.kind() == std::io::ErrorKind::NotFound => {
                CoreError::ToolUnavailable("当前模型尚未导出 ONNX".into())
            }
            other => other,
        };
        let onnx = stamp(&path).map_err(missing)?;
        let manifest = stamp(&manifest_path).map_err(missing)?;
        if manifest.0 > 1024 * 1024 {
            return Err(CoreError::conflict("ONNX 清单过大"));
        }
        // Inference-only deployments may deliberately omit the Python weights.
        let source = match stamp(&path.with_file_name("best.pt")) {
            Ok(source) => Some(source),
            Err(CoreError::Io(ref e))
                if e.kind() == std::io::ErrorKind::NotFound && model == path =>
            {
                None
            }
            Err(error) => return Err(error),
        };
        Ok(Self {
            path,
            source,
            onnx,
            manifest,
            classes: classes.to_vec(),
        })
    }

    #[cfg(any(feature = "vision-onnx", test))]
    pub(super) fn verify(&self) -> Result<u32, CoreError> {
        Ok(self.verified_manifest()?.imgsz)
    }

    fn verified_manifest(&self) -> Result<Manifest, CoreError> {
        let mut bytes = Vec::new();
        fs::File::open(self.path.with_file_name("best.onnx.json"))?
            .take(1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        let meta: Manifest =
            serde_json::from_slice(&bytes).map_err(|_| CoreError::conflict("ONNX 清单已损坏"))?;
        if meta.schema != 1
            || meta.format != "yolo-detect-v1"
            || meta.opset != 17
            || !(128..=1280).contains(&meta.imgsz)
            || !meta.imgsz.is_multiple_of(32)
            || meta.classes != self.classes
            || self.classes.is_empty()
            || self.classes.len() > 200
            || meta.source_sha256.len() != 64
            || !meta.source_sha256.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err(CoreError::conflict("ONNX 模型规格或类别与训练记录不匹配"));
        }
        if digest(&self.path)? != meta.sha256
            || (self.source.is_some()
                && digest(&self.path.with_file_name("best.pt"))? != meta.source_sha256)
        {
            return Err(CoreError::conflict("ONNX 文件校验失败，请重新导出当前模型"));
        }
        Ok(meta)
    }
}

pub(super) fn verified_onnx(
    dir: &Path,
    job_id: &str,
    classes: &[String],
) -> Result<PathBuf, CoreError> {
    let path = storage::artifact(dir, job_id, "best.onnx")?;
    Identity::new(&path, classes)?.verified_manifest()?;
    Ok(path)
}

/// Generate a standalone data directory with fresh IDs. No uploaded samples,
/// local paths, run logs or Python checkpoints are copied into the archive.
pub(super) fn deployment(
    dir: &Path,
    project_id: &str,
    job_id: &str,
) -> Result<fs::File, CoreError> {
    let mut record = storage::read_job(dir, job_id)?;
    if record.project_id != project_id || record.status != JobStatus::Succeeded {
        return Err(CoreError::conflict("只能部署当前项目已成功的训练版本"));
    }
    let (model, manifest) = match record.backend {
        Trainer::Python => {
            let path = storage::artifact(dir, job_id, "best.onnx")?;
            let meta = Identity::new(&path, &record.classes)?.verified_manifest()?;
            (path, Some(meta))
        }
        Trainer::Burn => (storage::model_file(dir, &record)?, None),
    };
    let id = uuid::Uuid::new_v4().simple().to_string();
    let project = Project {
        id: id.clone(),
        revision: 1,
        name: format!("部署模型 {}", &job_id[..8]),
        classes: record.classes.clone(),
        images: Vec::new(),
    };
    record.project_id = id.clone();
    record.revision = 1;
    record.message = "独立部署的模型".into();
    record.metrics.clear();
    let prefix = format!(
        "vision-v1/{}/{id}",
        root_identity(Path::new(STANDALONE_ROOT))
    );
    let run = format!("{prefix}/runs/{job_id}");
    let mut out = tempfile::tempfile_in(dir)?;
    let zip_error = |err| CoreError::Io(std::io::Error::other(err));
    let mut zip = zip::ZipWriter::new(&mut out);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored)
        .unix_permissions(0o600);
    zip.add_directory(
        format!("{prefix}/images/"),
        zip::write::SimpleFileOptions::default().unix_permissions(0o700),
    )
    .map_err(zip_error)?;
    zip.start_file(format!("{prefix}/project.json"), options)
        .map_err(zip_error)?;
    zip.write_all(&serde_json::to_vec(&project)?)?;
    zip.start_file(format!("{run}/job.json"), options)
        .map_err(zip_error)?;
    zip.write_all(&serde_json::to_vec(&record)?)?;
    let filename = if let Some(meta) = manifest {
        zip.start_file(format!("{run}/best.onnx.json"), options)
            .map_err(zip_error)?;
        zip.write_all(&serde_json::to_vec(&meta)?)?;
        "best.onnx"
    } else {
        "best.bpk"
    };
    zip.start_file(format!("{run}/{filename}"), options)
        .map_err(zip_error)?;
    let len = stamp(&model)?.0;
    if std::io::copy(&mut fs::File::open(model)?.take(len + 1), &mut zip)? != len {
        return Err(CoreError::conflict("导出过程中模型发生变化"));
    }
    zip.finish().map_err(zip_error)?;
    out.rewind()?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn manifest_binds_weights_shape_class_order_and_standalone_model() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("best.onnx");
        let source = temp.path().join("best.pt");
        let manifest = temp.path().join("best.onnx.json");
        fs::write(&source, b"weights").unwrap();
        fs::write(&path, b"onnx").unwrap();
        let classes = vec!["player".to_owned(), "enemy".to_owned()];
        let mut meta = json!({"schema":1,"format":"yolo-detect-v1","opset":17,"imgsz":320,
            "classes":classes, "sourceSha256":digest(&source).unwrap(),"sha256":digest(&path).unwrap()});
        fs::write(&manifest, meta.to_string()).unwrap();
        let id = Identity::new(&source, &classes).unwrap();
        assert_eq!(id.verify().unwrap(), 320);
        assert!(
            Identity::new(&source, &["enemy".to_owned(), "player".to_owned()])
                .unwrap()
                .verify()
                .is_err()
        );
        fs::write(&source, b"changed").unwrap();
        assert!(id.verify().is_err());
        fs::remove_file(&source).unwrap();
        assert!(Identity::new(&source, &classes).is_err());
        let id = Identity::new(&path, &classes).unwrap();
        assert_eq!(id.verify().unwrap(), 320);
        meta["imgsz"] = json!(133);
        fs::write(&manifest, meta.to_string()).unwrap();
        assert!(id.verify().is_err());
        meta["imgsz"] = json!(320);
        fs::write(&manifest, meta.to_string()).unwrap();
        fs::write(path, b"corrupt").unwrap();
        assert!(id.verify().is_err());
    }
}
