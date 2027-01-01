use super::{
    dataset,
    dto::{Project, ProjectSummary, Sample, DEFAULT_CLASSES},
    error::VisionError,
    image::{self, inspect_image, read_image_path, write_new_image, ImageFormat},
    storage_fs::{
        checked_existing_dir, create_private_dir, ensure_child_dir, is_hash_hex, is_reparse_point,
        read_file_checked, remove_tree_no_follow, root_identity, sha256_hex, write_json_file,
    },
    validate::{
        next_revision, normalize_classes, normalize_group, normalize_image_name,
        normalize_project_name, revision_conflict, validate_boxes_request, validate_id,
        validate_project_integrity, MAX_IMAGES,
    },
};
use meridian_core::CoreError;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::path::{Component, Path, PathBuf};
use uuid::Uuid;

const MAX_PROJECT_JSON_BYTES: u64 = 64 * 1024 * 1024;
const MAX_HASH_INDEX_BYTES: u64 = 1024 * 1024;

#[derive(Clone)]
pub(super) struct Store {
    data_dir: PathBuf,
    root_identity: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct HashIndex {
    #[serde(default)]
    hashes: BTreeMap<String, String>,
}

impl Store {
    pub(super) fn new(data_dir: &Path, root: &Path) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            root_identity: root_identity(root),
        }
    }

    pub(super) fn list_projects(&self) -> Result<Vec<ProjectSummary>, VisionError> {
        let Some(root) = self.vision_root(false)? else {
            return Ok(Vec::new());
        };
        let mut projects = Vec::new();
        for entry in fs::read_dir(&root)? {
            let Ok(entry) = entry else {
                continue;
            };
            let Some(id) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if validate_id(&id).is_err() {
                continue;
            }
            let Ok(metadata) = fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if is_reparse_point(&metadata) || !metadata.is_dir() {
                continue;
            }
            match self.load_project_in_dir(&id, &entry.path()) {
                Ok(project) => projects.push(ProjectSummary {
                    id: project.id,
                    name: project.name,
                    revision: project.revision,
                    count: project.images.len() as u64,
                    reviewed: project.images.iter().filter(|image| image.reviewed).count() as u64,
                }),
                Err(_) => {
                    tracing::warn!(project_id = %id, "skipping unreadable vision project");
                }
            }
        }
        projects.sort_by(|left, right| {
            left.name
                .to_lowercase()
                .cmp(&right.name.to_lowercase())
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(projects)
    }

    pub(super) fn create_project(
        &self,
        name: String,
        classes: Option<Vec<String>>,
    ) -> Result<Project, VisionError> {
        let name = normalize_project_name(&name)?;
        let classes = match classes {
            Some(classes) => normalize_classes(&classes)?,
            None => DEFAULT_CLASSES
                .iter()
                .map(|class| (*class).to_string())
                .collect(),
        };
        let root = self
            .vision_root(true)?
            .ok_or_else(|| VisionError::internal("无法创建视觉项目目录"))?;
        let (id, dir) = self.create_unique_project_dir(&root)?;
        let result = (|| -> Result<Project, VisionError> {
            ensure_child_dir(&dir.join("images"))?;
            let project = Project {
                id: id.clone(),
                name,
                revision: 1,
                classes,
                images: Vec::new(),
            };
            validate_project_integrity(&project, Some(&id))?;
            write_json_file(&dir, "project.json", &project)?;
            write_json_file(
                &dir,
                "hashes.json",
                &HashIndex {
                    hashes: BTreeMap::new(),
                },
            )?;
            Ok(project)
        })();
        if result.is_err() {
            let _ = remove_tree_no_follow(&dir);
        }
        result
    }

    pub(super) fn load_project_with_dir(
        &self,
        id: &str,
    ) -> Result<(PathBuf, Project), VisionError> {
        let dir = self.existing_project_dir(id)?;
        let project = self.load_project_in_dir(id, &dir)?;
        Ok((dir, project))
    }

    pub(super) fn project_dir(&self, id: &str) -> Result<PathBuf, VisionError> {
        let dir = self.existing_project_dir(id)?;
        let metadata = fs::symlink_metadata(dir.join("project.json")).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                VisionError::not_found("项目不存在")
            } else {
                VisionError::from(error)
            }
        })?;
        if is_reparse_point(&metadata) {
            return Err(VisionError::forbidden("项目文件不能是链接或重解析点"));
        }
        if !metadata.is_file() {
            return Err(VisionError::internal("项目数据损坏"));
        }
        Ok(dir)
    }

    pub(super) fn update_project(
        &self,
        id: &str,
        revision: u64,
        name: String,
        classes: Vec<String>,
    ) -> Result<Project, VisionError> {
        let (dir, mut project) = self.load_project_with_dir(id)?;
        if project.revision != revision {
            return Err(revision_conflict(project.revision));
        }
        let name = normalize_project_name(&name)?;
        let classes = normalize_classes(&classes)?;
        if classes.len() < project.classes.len()
            || classes[..project.classes.len()] != project.classes[..]
        {
            return Err(VisionError::bad_request(
                "已有类别只能追加，不能删除、修改或重排",
            ));
        }
        project.name = name;
        project.classes = classes;
        project.revision = next_revision(project.revision)?;
        validate_project_integrity(&project, Some(id))?;
        write_json_file(&dir, "project.json", &project)?;
        Ok(project)
    }

    pub(super) fn remove_project_dir(&self, id: &str) -> Result<(), VisionError> {
        let dir = self.existing_project_dir(id)?;
        let metadata = fs::symlink_metadata(&dir)?;
        if is_reparse_point(&metadata) || !metadata.is_dir() {
            return Err(VisionError::forbidden("项目目录不能是链接或别名目录"));
        }
        remove_tree_no_follow(&dir)?;
        Ok(())
    }

    pub(super) fn add_image(
        &self,
        project_id: &str,
        revision: u64,
        name: String,
        group: Option<String>,
        bytes: Vec<u8>,
    ) -> Result<(u64, Sample), VisionError> {
        let info = inspect_image(&bytes)?;
        let name = normalize_image_name(&name)?;
        let (dir, mut project) = self.load_project_with_dir(project_id)?;
        if project.revision != revision {
            return Err(revision_conflict(project.revision));
        }
        let hash = sha256_hex(&bytes);
        let mut hashes = self.load_hashes(&dir, &project)?;
        if let Some((existing_id, _)) = hashes
            .iter()
            .find(|(_, existing_hash)| existing_hash.as_str() == hash)
        {
            let existing_name = project
                .images
                .iter()
                .find(|image| image.id == *existing_id)
                .map(|image| image.name.as_str())
                .unwrap_or("已有样本");
            return Err(VisionError::conflict(
                "duplicate_image",
                format!("图片内容与已有样本「{existing_name}」重复（{existing_id}）"),
            ));
        }
        if project.images.len() >= MAX_IMAGES {
            return Err(VisionError::conflict(
                "project_image_limit",
                format!("每个项目最多保存 {MAX_IMAGES} 张图片"),
            ));
        }
        let image_id = self.allocate_image_id(&dir, &project)?;
        let group = match group {
            Some(group) => normalize_group(&group, &image_id)?,
            None => image_id.clone(),
        };
        let sample = Sample {
            id: image_id.clone(),
            name,
            group,
            width: info.width,
            height: info.height,
            reviewed: false,
            boxes: Vec::new(),
        };
        let images_dir = image::images_dir(&dir)?;
        let next = next_revision(project.revision)?;
        project.images.push(sample.clone());
        project.revision = next;
        validate_project_integrity(&project, Some(project_id))?;
        let image_path = write_new_image(&images_dir, &image_id, info.format, &bytes)?;
        hashes.insert(image_id, hash);
        if let Err(error) = write_json_file(&dir, "project.json", &project) {
            let _ = fs::remove_file(&image_path);
            return Err(error);
        }
        if let Err(error) = write_json_file(&dir, "hashes.json", &HashIndex { hashes }) {
            tracing::warn!("failed to update vision image hash index");
            let _ = error;
        }
        Ok((project.revision, sample))
    }

    pub(super) fn image_bytes(
        &self,
        project_id: &str,
        image_id: &str,
    ) -> Result<(Vec<u8>, ImageFormat), VisionError> {
        validate_id(image_id)?;
        let dir = self.existing_project_dir(project_id)?;
        let (path, format) = image::find_image_file(&dir, image_id)?
            .ok_or_else(|| VisionError::not_found("图片不存在"))?;
        let (bytes, _info) = read_image_path(&path, format)?;
        Ok((bytes, format))
    }

    pub(super) fn update_image(
        &self,
        project_id: &str,
        image_id: &str,
        revision: u64,
        boxes: Vec<super::dto::BoxLabel>,
        reviewed: bool,
    ) -> Result<(u64, Sample), VisionError> {
        validate_id(image_id)?;
        let (dir, mut project) = self.load_project_with_dir(project_id)?;
        if project.revision != revision {
            return Err(revision_conflict(project.revision));
        }
        validate_boxes_request(&boxes, project.classes.len())?;
        let sample = project
            .images
            .iter_mut()
            .find(|image| image.id == image_id)
            .ok_or_else(|| VisionError::not_found("图片不存在"))?;
        sample.boxes = boxes;
        sample.reviewed = reviewed;
        let sample = sample.clone();
        project.revision = next_revision(project.revision)?;
        validate_project_integrity(&project, Some(project_id))?;
        write_json_file(&dir, "project.json", &project)?;
        Ok((project.revision, sample))
    }

    pub(super) fn delete_image(
        &self,
        project_id: &str,
        image_id: &str,
        revision: u64,
    ) -> Result<u64, VisionError> {
        validate_id(image_id)?;
        let (dir, mut project) = self.load_project_with_dir(project_id)?;
        if project.revision != revision {
            return Err(revision_conflict(project.revision));
        }
        let index = project
            .images
            .iter()
            .position(|image| image.id == image_id)
            .ok_or_else(|| VisionError::not_found("图片不存在"))?;
        let existing_file = image::find_image_file(&dir, image_id)?;
        let mut hashes = self.load_hashes(&dir, &project)?;
        project.images.remove(index);
        project.revision = next_revision(project.revision)?;
        validate_project_integrity(&project, Some(project_id))?;
        write_json_file(&dir, "project.json", &project)?;
        if let Some((path, _)) = existing_file {
            if let Err(error) = fs::remove_file(&path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!("failed to remove deleted vision image file");
                }
            }
        }
        hashes.remove(image_id);
        if let Err(error) = write_json_file(&dir, "hashes.json", &HashIndex { hashes }) {
            tracing::warn!("failed to update vision image hash index");
            let _ = error;
        }
        Ok(project.revision)
    }

    pub(super) fn build_dataset_zip(&self, project_id: &str) -> Result<(File, u64), VisionError> {
        let (dir, project) = self.load_project_with_dir(project_id)?;
        dataset::build_dataset_zip(&dir, &project)
    }

    pub(super) fn open_model_file(
        &self,
        project_id: &str,
        candidate: &Path,
    ) -> Result<File, VisionError> {
        let dir = self.existing_project_dir(project_id)?;
        let name = candidate.file_name().and_then(OsStr::to_str);
        if !matches!(name, Some("best.pt" | "best.bpk" | "best.onnx")) {
            return Err(VisionError::forbidden("模型文件路径无效"));
        }
        let relative = candidate
            .strip_prefix(&dir)
            .map_err(|_| VisionError::forbidden("模型文件路径越出项目目录"))?;
        let components: Vec<_> = relative.components().collect();
        if components.is_empty() {
            return Err(VisionError::forbidden("模型文件路径无效"));
        }
        let mut current = dir.clone();
        for (index, component) in components.iter().enumerate() {
            let Component::Normal(part) = component else {
                return Err(VisionError::forbidden("模型文件路径无效"));
            };
            current.push(part);
            let metadata = fs::symlink_metadata(&current).map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    VisionError::not_found("模型文件不存在")
                } else {
                    VisionError::from(error)
                }
            })?;
            if is_reparse_point(&metadata) {
                return Err(VisionError::forbidden("模型路径不能包含链接或别名目录"));
            }
            if index + 1 == components.len() {
                if !metadata.is_file() {
                    return Err(VisionError::not_found("模型文件不存在"));
                }
            } else if !metadata.is_dir() {
                return Err(VisionError::forbidden("模型文件路径无效"));
            }
        }
        let canonical_dir = fs::canonicalize(&dir)?;
        let canonical = fs::canonicalize(&current)?;
        if !canonical.starts_with(&canonical_dir)
            || canonical.file_name().and_then(OsStr::to_str) != name
        {
            return Err(VisionError::forbidden("模型文件路径越出项目目录"));
        }
        let file = File::open(&canonical)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(VisionError::not_found("模型文件不存在"));
        }
        if metadata.len() == 0 {
            return Err(VisionError::internal("模型文件为空"));
        }
        Ok(file)
    }

    fn load_project_in_dir(&self, id: &str, dir: &Path) -> Result<Project, VisionError> {
        let bytes = match read_file_checked(dir, "project.json", MAX_PROJECT_JSON_BYTES) {
            Ok(bytes) => bytes,
            Err(VisionError::Core(CoreError::NotFound(_))) => {
                return Err(VisionError::not_found("项目不存在"));
            }
            Err(error) => return Err(error),
        };
        let project: Project = serde_json::from_slice(&bytes)?;
        validate_project_integrity(&project, Some(id))?;
        Ok(project)
    }

    fn allocate_image_id(&self, dir: &Path, project: &Project) -> Result<String, VisionError> {
        for _ in 0..8 {
            let id = Uuid::new_v4().simple().to_string();
            if project.images.iter().any(|image| image.id == id) {
                continue;
            }
            if image::find_image_file(dir, &id)?.is_none() {
                return Ok(id);
            }
        }
        Err(VisionError::internal("无法分配唯一图片 ID"))
    }

    fn load_hashes(
        &self,
        dir: &Path,
        project: &Project,
    ) -> Result<BTreeMap<String, String>, VisionError> {
        let index_path = dir.join("hashes.json");
        let mut hashes = match fs::symlink_metadata(&index_path) {
            Ok(metadata) => {
                if is_reparse_point(&metadata) || !metadata.is_file() {
                    return Err(VisionError::forbidden("图片索引文件不能是链接"));
                }
                if metadata.len() > MAX_HASH_INDEX_BYTES {
                    BTreeMap::new()
                } else {
                    let bytes = read_file_checked(dir, "hashes.json", MAX_HASH_INDEX_BYTES)?;
                    match serde_json::from_slice::<HashIndex>(&bytes) {
                        Ok(index) => index.hashes,
                        Err(_) => BTreeMap::new(),
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => return Err(error.into()),
        };
        let project_ids: HashSet<&str> = project
            .images
            .iter()
            .map(|image| image.id.as_str())
            .collect();
        hashes.retain(|id, hash| project_ids.contains(id.as_str()) && is_hash_hex(hash));
        for sample in &project.images {
            if hashes.contains_key(&sample.id) {
                continue;
            }
            let (path, format) = image::find_image_file(dir, &sample.id)?
                .ok_or_else(|| VisionError::internal("图片文件缺失"))?;
            let (bytes, _info) = read_image_path(&path, format)?;
            hashes.insert(sample.id.clone(), sha256_hex(&bytes));
        }
        Ok(hashes)
    }

    fn existing_project_dir(&self, id: &str) -> Result<PathBuf, VisionError> {
        validate_id(id)?;
        let root = self
            .vision_root(false)?
            .ok_or_else(|| VisionError::not_found("项目不存在"))?;
        let dir = root.join(id);
        let metadata = fs::symlink_metadata(&dir).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                VisionError::not_found("项目不存在")
            } else {
                VisionError::from(error)
            }
        })?;
        if is_reparse_point(&metadata) {
            return Err(VisionError::forbidden("项目目录不能是链接或别名目录"));
        }
        if !metadata.is_dir() {
            return Err(VisionError::internal("项目目录损坏"));
        }
        let canonical = fs::canonicalize(&dir)?;
        if canonical.parent() != Some(root.as_path()) || !canonical.starts_with(&root) {
            return Err(VisionError::forbidden("项目目录越界"));
        }
        Ok(canonical)
    }

    fn create_unique_project_dir(&self, root: &Path) -> Result<(String, PathBuf), VisionError> {
        for _ in 0..8 {
            let id = Uuid::new_v4().simple().to_string();
            let dir = root.join(&id);
            match fs::symlink_metadata(&dir) {
                Ok(metadata) => {
                    if is_reparse_point(&metadata) {
                        return Err(VisionError::forbidden("项目目录不能是链接或别名目录"));
                    }
                    continue;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            match create_private_dir(&dir) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error.into()),
            }
            let metadata = fs::symlink_metadata(&dir)?;
            if is_reparse_point(&metadata) || !metadata.is_dir() {
                return Err(VisionError::forbidden("项目目录不能是链接或别名目录"));
            }
            let canonical = fs::canonicalize(&dir)?;
            if canonical.parent() != Some(root) || !canonical.starts_with(root) {
                return Err(VisionError::forbidden("项目目录越界"));
            }
            return Ok((id, canonical));
        }
        Err(VisionError::internal("无法分配唯一项目 ID"))
    }

    fn vision_root(&self, create: bool) -> Result<Option<PathBuf>, VisionError> {
        let base = checked_existing_dir(&self.data_dir)?;
        let mut current = base.clone();
        for part in ["vision-v1", self.root_identity.as_str()] {
            current.push(part);
            match fs::symlink_metadata(&current) {
                Ok(metadata) => {
                    if is_reparse_point(&metadata) {
                        return Err(VisionError::forbidden("视觉数据目录不能是链接或别名目录"));
                    }
                    if !metadata.is_dir() {
                        return Err(VisionError::internal("视觉数据目录损坏"));
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound && create => {
                    match create_private_dir(&current) {
                        Ok(()) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                        Err(error) => return Err(error.into()),
                    }
                    let metadata = fs::symlink_metadata(&current)?;
                    if is_reparse_point(&metadata) || !metadata.is_dir() {
                        return Err(VisionError::forbidden("视觉数据目录不能是链接或别名目录"));
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error.into()),
            }
        }
        let canonical = fs::canonicalize(&current)?;
        if !canonical.starts_with(&base) {
            return Err(VisionError::forbidden("视觉数据目录越界"));
        }
        Ok(Some(canonical))
    }
}
