mod dataset;
pub(super) mod dto;
mod error;
mod image;
mod jev;
mod jobs;
mod routes;
mod storage_fs;
mod store;
mod validate;

pub(crate) use routes::router;

const STANDALONE_ROOT: &str = "meridian-vision-standalone-v1";

use dto::Project;
use error::VisionError;
use meridian_core::AppService;
use std::collections::HashMap;
#[cfg(feature = "vision-standalone")]
use std::path::Path;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Instant;
use tokio::sync::{Mutex, OwnedMutexGuard};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub(crate) struct Vision {
    pub(super) jobs: jobs::Jobs,
    pub(super) jev: jev::Jev,
    inner: Arc<VisionInner>,
}

struct VisionInner {
    store: store::Store,
    inference: Arc<tokio::sync::Semaphore>,
    lock: Arc<Mutex<()>>,
    projects: RwLock<HashMap<String, CachedProject>>,
}

// A project can hold hundreds of thousands of annotated boxes. Keep only the
// most recently used projects and pin in-flight snapshots until revision check.
const PROJECT_CACHE_LIMIT: usize = 4;

#[derive(Clone)]
pub(super) struct CachedProject {
    pub(super) dir: PathBuf,
    pub(super) project: Arc<Project>,
    last_used: Instant,
}

#[derive(Clone)]
pub(crate) struct VisionState {
    vision: Vision,
    shutdown: CancellationToken,
}

impl VisionState {
    pub(crate) fn new(vision: Vision, shutdown: CancellationToken) -> Self {
        Self { vision, shutdown }
    }

    fn shutdown(&self) -> CancellationToken {
        self.shutdown.clone()
    }
}

impl Vision {
    pub(crate) fn new(service: &AppService) -> Self {
        Self::with_store(store::Store::new(service.data_dir(), service.root()))
    }

    #[cfg(feature = "vision-standalone")]
    pub(crate) fn for_standalone(data_dir: &Path) -> Self {
        Self::with_store(store::Store::new(data_dir, Path::new(STANDALONE_ROOT)))
    }

    fn with_store(store: store::Store) -> Self {
        Self {
            jobs: jobs::Jobs::default(),
            jev: jev::Jev::default(),
            inner: Arc::new(VisionInner {
                store,
                // Bound memory before extracting a potentially large request body.
                // Allow a new request to follow a warmup or one outstanding frame.
                inference: Arc::new(tokio::sync::Semaphore::new(2)),
                lock: Arc::new(Mutex::new(())),
                projects: RwLock::new(HashMap::new()),
            }),
        }
    }

    fn store(&self) -> &store::Store {
        &self.inner.store
    }

    async fn lock(&self) -> OwnedMutexGuard<()> {
        self.inner.lock.clone().lock_owned().await
    }

    fn cached_project(&self, id: &str) -> Option<CachedProject> {
        let mut projects = self
            .inner
            .projects
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let entry = projects.get_mut(id)?;
        entry.last_used = Instant::now();
        Some(entry.clone())
    }

    fn remember_project(&self, id: &str, dir: PathBuf, project: &Project) {
        self.remember_shared_project(id, dir, Arc::new(project.clone()));
    }

    fn remember_shared_project(&self, id: &str, dir: PathBuf, project: Arc<Project>) {
        let mut projects = self
            .inner
            .projects
            .write()
            .unwrap_or_else(|error| error.into_inner());
        projects.insert(
            id.to_string(),
            CachedProject {
                dir,
                project,
                last_used: Instant::now(),
            },
        );
        if projects.len() > PROJECT_CACHE_LIMIT {
            let oldest = projects
                .iter()
                .filter(|(key, value)| key.as_str() != id && Arc::strong_count(&value.project) == 1)
                .min_by_key(|(_, value)| value.last_used)
                .map(|(key, _)| key.clone());
            if let Some(key) = oldest {
                let evicted = projects.remove(&key);
                drop(projects);
                drop(evicted);
            }
        }
    }

    fn refresh_cached_project(&self, id: &str, project: &Project) {
        let mut projects = self
            .inner
            .projects
            .write()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(cached) = projects.get_mut(id) {
            cached.project = Arc::new(project.clone());
        }
    }

    fn mutate_cached_project(&self, id: &str, mutate: impl FnOnce(&mut Project)) {
        let mut projects = self
            .inner
            .projects
            .write()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(cached) = projects.get_mut(id) {
            mutate(Arc::make_mut(&mut cached.project));
        }
    }

    fn forget_project(&self, id: &str) {
        self.jobs.forget_project(id);
        self.inner
            .projects
            .write()
            .unwrap_or_else(|error| error.into_inner())
            .remove(id);
    }

    fn ensure_inference_current(
        &self,
        id: &str,
        revision: u64,
        image_id: Option<&str>,
    ) -> Result<(), VisionError> {
        let projects = self
            .inner
            .projects
            .read()
            .unwrap_or_else(|error| error.into_inner());
        let Some(cached) = projects.get(id) else {
            return Err(VisionError::conflict(
                "project_removed",
                "项目已被删除，推理结果已丢弃",
            ));
        };
        if let Some(image_id) = image_id {
            if !cached
                .project
                .images
                .iter()
                .any(|sample| sample.id == image_id)
            {
                return Err(VisionError::conflict(
                    "image_removed",
                    "图像已被删除或失效，推理结果已丢弃",
                ));
            }
        }
        if cached.project.revision != revision {
            return Err(VisionError::conflict(
                "inference_stale",
                "项目在推理期间已更新，推理结果已丢弃，请重试",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vision::dto::Sample;
    use std::path::Path;

    fn sample(id: &str) -> Sample {
        Sample {
            id: id.to_string(),
            name: "frame.png".to_string(),
            group: "take".to_string(),
            width: 64,
            height: 64,
            reviewed: false,
            boxes: Vec::new(),
        }
    }

    #[test]
    fn active_snapshot_survives_project_cache_eviction() {
        let vision = Vision::with_store(store::Store::new(Path::new("data"), Path::new("root")));
        let add = |i: usize| {
            let id = format!("{i:032x}");
            let project = Project {
                id: id.clone(),
                name: "Preview".into(),
                revision: 1,
                classes: vec!["player".into()],
                images: vec![],
            };
            vision.remember_project(&id, PathBuf::from("project"), &project);
            id
        };
        let first = add(1);
        let held = vision.cached_project(&first).unwrap();
        let second = add(2);
        for i in 3..32 {
            add(i);
        }
        assert!(vision
            .ensure_inference_current(&first, held.project.revision, None)
            .is_ok());
        assert!(vision.cached_project(&second).is_none());
        assert_eq!(
            vision.inner.projects.read().unwrap().len(),
            PROJECT_CACHE_LIMIT
        );
    }

    #[test]
    fn project_cache_supports_incremental_mutation_and_removal() {
        let vision = Vision::with_store(store::Store::new(Path::new("data"), Path::new("root")));
        let id = "a".repeat(32);
        let image_id = "b".repeat(32);
        let project = Project {
            id: id.clone(),
            name: "Demo".to_string(),
            revision: 1,
            classes: vec!["player".to_string()],
            images: Vec::new(),
        };
        vision.remember_project(&id, PathBuf::from("project"), &project);
        vision.mutate_cached_project(&id, |cached| {
            cached.revision = 2;
            cached.images.push(sample(&image_id));
        });
        let cached = vision.cached_project(&id).unwrap();
        assert_eq!(cached.project.revision, 2);
        assert_eq!(cached.project.images.len(), 1);
        assert!(vision
            .ensure_inference_current(&id, 2, Some(&image_id))
            .is_ok());
        vision.refresh_cached_project(
            &id,
            &Project {
                revision: 3,
                classes: vec!["player".to_string(), "enemy".to_string()],
                images: vec![sample(&image_id)],
                ..project
            },
        );
        let cached = vision.cached_project(&id).unwrap();
        assert_eq!(cached.project.revision, 3);
        assert_eq!(cached.project.classes.len(), 2);
        assert!(matches!(
            vision.ensure_inference_current(&id, 2, Some(&image_id)),
            Err(VisionError::Http {
                code: "inference_stale",
                ..
            })
        ));
        vision.mutate_cached_project(&id, |cached| cached.images.clear());
        assert!(matches!(
            vision.ensure_inference_current(&id, 3, Some(&image_id)),
            Err(VisionError::Http {
                code: "image_removed",
                ..
            })
        ));
        vision.forget_project(&id);
        assert!(vision.cached_project(&id).is_none());
        assert!(matches!(
            vision.ensure_inference_current(&id, 3, None),
            Err(VisionError::Http {
                code: "project_removed",
                ..
            })
        ));
    }
}
